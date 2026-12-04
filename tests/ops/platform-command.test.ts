import { expect, test } from "bun:test";
import { copyFile, mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { opsCommand, PROJECT_DIR } from "../../ops/core/platform.ts";
import { main as windowsEntryMain } from "../../ops/core/windows-entry.ts";
import { QueryPool } from "../../console/server/exec-client.ts";
import { tempFixture } from "../helpers/temp.ts";

void windowsEntryMain;

const windowsTest = process.platform === "win32" ? test : test.skip;

test("manual compaction selects the same member on both ops platforms", () => {
  const args = ["history-compact", "synthetic", "member", "--storage-segment"];
  const windows = opsCommand("windows", args);
  const request = JSON.parse(Buffer.from(windows.args.at(-1)!, "base64").toString("utf8"));
  expect(request).toEqual({ Command: "history-compact", Target: "synthetic", User: "member", StorageSegment: true });
  expect(opsCommand("linux", args).args.slice(1)).toEqual(args);
  const consoleWin = opsCommand("windows", args, PROJECT_DIR, PROJECT_DIR, "console");
  expect(consoleWin.command).toBe(process.execPath);
  expect(JSON.parse(Buffer.from(consoleWin.args.at(-1)!, "base64").toString("utf8"))).toEqual(request);
});

test("清空所有群在两个运维平台都只以 --all / -All 传递，不带群号", () => {
  const args = ["history-clear", "--all"];
  const request = JSON.parse(Buffer.from(opsCommand("windows", args).args.at(-1)!, "base64").toString("utf8"));
  expect(request).toEqual({ Command: "history-clear", All: true });
  expect(opsCommand("linux", args).args.slice(1)).toEqual(args);
});

test("导入旧统计把所选文件作为路径交给两个平台的运维入口", () => {
  const file = "D:\\old deployment\\data\\groups\\stats.sqlite";
  const request = JSON.parse(Buffer.from(opsCommand("windows", ["stat-import", file]).args.at(-1)!, "base64").toString("utf8"));
  expect(request).toEqual({ Command: "stat-import", Target: file });
  expect(opsCommand("linux", ["stat-import", "/srv/old/data/groups/stats.sqlite"]).args.slice(1)).toEqual(["stat-import", "/srv/old/data/groups/stats.sqlite"]);
});

async function fixtureWrapper() {
  const fixture = await tempFixture("platform-command-");
  await mkdir(join(fixture.root, "scripts"), { recursive: true });
  await mkdir(join(fixture.root, "ops", "core"), { recursive: true });
  await copyFile(join(PROJECT_DIR, "scripts", "ops.ps1"), join(fixture.root, "scripts", "ops.ps1"));

  const realEntryUrl = pathToFileURL(join(PROJECT_DIR, "ops/core/windows-entry.ts")).href;
  await writeFile(join(fixture.root, "ops", "core", "windows-entry.ts"), [
    `import { main } from ${JSON.stringify(realEntryUrl)};`,
    `const health = process.env.OPS_TEST_HEALTH ?? "pass";`,
    `const code = await main(process.argv.slice(2), process.env, {`,
    `  project: ${JSON.stringify(fixture.root)},`,
    `  source: process.env.OPS_TEST_SOURCE || ${JSON.stringify(PROJECT_DIR)},`,
    `  findBun: async () => process.env.OPS_TEST_NO_BUN === "1" ? null : (process.env.OPS_TEST_BUN || process.execPath),`,
    `  probeLocal: async () => health === "fail" ? 0 : health === "verification" ? 503 : 200,`,
    `  doctorFacts: async () => ({`,
    `    taskState: "", taskLogon: "", taskResult: "",`,
    `    listeners: health !== "fail" ? [42] : [],`,
    `    botPids: health !== "fail" ? [42] : [],`,
    `  }),`,
    `  validateModels: async (proj) => {`,
    `    const child = Bun.spawnSync([process.env.OPS_TEST_BUN || process.execPath, process.env.OPS_TEST_VALIDATOR!, proj], { stdout: "ignore", stderr: "ignore", windowsHide: true });`,
    `    return child.exitCode === 0;`,
    `  },`,
    `  pickStatsFile: async () => process.env.OPS_TEST_PICK || null,`,
    `  runDataAdmin: async (script, argv) => {`,
    `    console.log(JSON.stringify({ script, argv }));`,
    `    return 0;`,
    `  },`,
    `  invokeCore: async (coreArgs) => {`,
    `    if (coreArgs[0] === "maintenance") {`,
    `      console.log(JSON.stringify({ script: "ops-core", argv: coreArgs.slice(1) }));`,
    `      return 0;`,
    `    }`,
    `    if (coreArgs[0] === "service") {`,
    `      process.stdout.write("[*] " + (process.env.OPS_TEST_PROGRESS ?? "") + "\\n");`,
    `      process.stderr.write((process.env.OPS_TEST_DIAGNOSTIC ?? "") + "\\n");`,
    `      process.stdout.write("机器人运行中（实例身份与就绪检查通过）\\n");`,
    `      return 0;`,
    `    }`,
    `    throw new Error("wrong core entry: " + coreArgs.join(" "));`,
    `  },`,
    `});`,
    `process.exitCode = code;`,
  ].join("\n"));

  await mkdir(join(fixture.root, "data", "config"), { recursive: true });
  await mkdir(join(fixture.root, "data", "state"), { recursive: true });
  await mkdir(join(fixture.root, "data", "runtime", "pi"), { recursive: true });
  await writeFile(join(fixture.root, "data", "state", "bot-port"), "1011\n");
  await writeFile(join(fixture.root, "data", "config", "models.json"), '{"providers":{"zai-coding-cn":{"apiKey":"test-only"}}}');
  await writeFile(join(fixture.root, "data", "runtime", "pi", "settings.json"), '{"defaultProvider":"zai-coding-cn","defaultModel":"glm-5.3-flash"}');
  await writeFile(join(fixture.root, "data", "config", "app-bot.json"), '{"appId":"test-app","appSecret":"test-only-secret"}');

  const spawn = async (argv: string[], health: string, env: Record<string, string>) => {
    const child = Bun.spawn(argv, {
      cwd: fixture.root,
      stdin: "ignore", stdout: "pipe", stderr: "pipe", windowsHide: true,
      env: {
        ...process.env,
        MIXIN_OPS_PROJECT: fixture.root,
        MIXIN_OPS_BUN: env.OPS_TEST_NO_BUN === "1" ? join(fixture.root, "missing-bun.exe") : process.execPath,
        OPS_TEST_HEALTH: health,
        OPS_TEST_BUN: process.execPath,
        OPS_TEST_VALIDATOR: join(PROJECT_DIR, "ops/config/validate-models.ts"),
        OPS_TEST_SOURCE: PROJECT_DIR,
        OPS_TEST_PROGRESS: "正在启动机器人",
        OPS_TEST_DIAGNOSTIC: "测试诊断：Stream 信息",
        ...env,
      },
    });
    const [stdout, stderr, code] = await Promise.all([
      new Response(child.stdout).text(), new Response(child.stderr).text(), child.exited,
    ]);
    return { stdout, stderr, code };
  };

  return {
    ...fixture,
    /** The console/encoded call: decoded by ops.ps1 (cli) or windows-entry.ts directly (console). */
    run(args: string[], health = "pass", env: Record<string, string> = {}) {
      const ui = env.MIXIN_OPS_UI === "console" ? "console" : "cli";
      const command = opsCommand("windows", args, fixture.root, fixture.root, ui);
      return spawn([command.command, ...command.args], health, { ...command.env, ...env });
    },
    /** A command-line call through the real scripts/ops.ps1 with its native PowerShell parameters. */
    native(args: string[], health = "pass", env: Record<string, string> = {}) {
      return spawn(["powershell", "-NoProfile", "-ExecutionPolicy", "Bypass", "-File", join(fixture.root, "scripts", "ops.ps1"), ...args], health, env);
    },
  };
}

test("Windows 规范化参数保留群名中的空格，Linux 把取值并入参数；控制台不发的参数一律拒绝", () => {
  const decode = (args: string[]) => {
    const command = opsCommand("windows", args);
    expect(command.args[5]).toBe("-RequestBase64");
    return JSON.parse(Buffer.from(command.args[6]!, "base64").toString());
  };
  const preview = ["tmp-preview", "--plan", "a-plan", "--all", "--user", "13812345678", "--group", "技术 支持群", "--storage-segment"];
  expect(decode(preview)).toEqual({ Command: "tmp-preview", Plan: "a-plan", All: true, User: "13812345678", Group: "技术 支持群", StorageSegment: true });
  expect(opsCommand("linux", preview).args.slice(1)).toEqual(["tmp-preview", "--plan=a-plan", "--all", "--user=13812345678", "--group=技术 支持群", "--storage-segment"]);
  for (const args of [["stat", "support"], ["directory-scope", "all"], ["doctor", "--repair"], ["tmp-preview", "--group-id"], ["history-clear", "g", "--period", "last-month"]]) {
    expect(() => opsCommand("windows", args), args.join(" ")).toThrow();
  }
});

windowsTest("Windows doctor/status -Json 只输出 JSON，真实失败返回非零，修复不会混入只读接口；核心不可用时仍是同一结构", async () => {
  const fixture = await fixtureWrapper();
  try {
    for (const command of ["doctor", "status"]) {
      for (const state of ["pass", "fail", "verification"]) {
        const result = await fixture.run([command, "--json"], state);
        expect(result.stderr).toBe("");
        expect(result.stdout.trim().split(/\r?\n/)).toHaveLength(1);
        const payload = JSON.parse(result.stdout);
        expect(payload.checks.some((check: { name: string }) => check.name === "本地机器人健康")).toBe(true);
        expect(result.code).toBe(state === "pass" ? 0 : 1);
        expect(payload.fail > 0).toBe(state !== "pass");
        if (state === "verification") {
          const health = payload.checks.find((check: { name: string }) => check.name === "本地机器人健康");
          expect(health.detail).toContain("只验证");
          expect(health.fix).toContain("scripts\\ops.ps1 resume");
        }
        for (const check of payload.checks) expect(typeof check.fix).toBe("string");
        const names = payload.checks.map((check: { name: string }) => check.name);
        expect(names).toContain("data/config/app-bot.json");
        expect(names.includes("事件 Stream")).toBe(state === "pass");
        expect(Object.keys(payload)).toEqual(["pass", "warn", "fail", "port", "checks"]);
        expect(payload.port).toBe(1011);
        const row = (name: string) => payload.checks.find((check: { name: string }) => check.name === name);
        expect(row("计划任务")).toMatchObject(state === "pass" ? { status: "warn", detail: "未安装；机器人当前以前台方式运行" } : { status: "fail", detail: "缺少，且没有健康的前台机器人" });
        expect(row("机器人监听 :1011")).toMatchObject(state === "fail" ? { status: "fail", detail: "没有监听" } : { status: "pass", detail: "pid 42（mixin-bot）" });
        expect(row("模型配置（models.json + Pi 设置）")).toMatchObject({ status: "pass", detail: "有效" });
        expect(row("共享资料目录")).toMatchObject({ status: "pass", detail: `${join(fixture.root, "workspace")}（默认）` });
        if (state === "pass") expect(row("事件 Stream")).toMatchObject({ status: "warn", detail: "无法读取服务状态" });
      }
    }
    const repair = await fixture.native(["doctor", "-Json", "-Repair"]);
    expect(repair.code).toBe(2);
    expect(repair.stdout).toBe("");
    // Without Bun (through ops.ps1 directly), or when the core is missing, the same structure reports that single failure.
    for (const [env, expectedName] of [
      [{ OPS_TEST_NO_BUN: "1" }, "宿主机 Bun"],
      [{ OPS_TEST_SOURCE: join(fixture.root, "absent") }, "体检"],
    ] as [Record<string, string>, string][]) {
      const broken = await fixture.native(["doctor", "-Json"], "pass", env);
      expect(broken.code).toBe(1);
      const payload = JSON.parse(broken.stdout);
      expect(Object.keys(payload)).toEqual(["pass", "warn", "fail", "port", "checks"]);
      expect(payload).toMatchObject({ pass: 0, warn: 0, fail: 1, port: 1011 });
      expect(payload.checks).toEqual([{ name: expectedName, status: "fail", detail: expect.stringContaining("未体检"), fix: expect.any(String) }]);
      const printed = await fixture.native(["doctor"], "pass", env);
      expect(printed.code).toBe(1);
      expect(printed.stdout).toContain("未体检");
    }
  } finally { await fixture.cleanup(); }
}, 120000);

windowsTest("Windows 管理入口调用部署脚本并保留失败退出码", async () => {
  const fixture = await fixtureWrapper();
  try {
    await mkdir(join(fixture.root, "scripts/lib"), { recursive: true });
    for (const code of [0, 17]) {
      await writeFile(join(fixture.root, "scripts/lib/deploy.ps1"), '\ufeffWrite-Output "DEPLOY_FIXTURE"\nWrite-Output "UI=$env:MIXIN_OPS_UI"\nexit ' + code + '\n');
      const result = await fixture.run(["deploy"]);
      expect(result.stdout).toContain("DEPLOY_FIXTURE"); expect(result.code, result.stderr).toBe(code);
      expect(result.stdout).toContain("UI=cli");
    }
  } finally { await fixture.cleanup(); }
}, 15000);

windowsTest("控制台体检与修复输出使用控制台页面，直接调用仍给命令行建议", async () => {
  const fixture = await fixtureWrapper();
  try {
    await Bun.file(join(fixture.root, "data", "config", "app-bot.json")).delete();
    for (const ui of ["console", "cli"]) {
      const web = ui === "console", env = { MIXIN_OPS_UI: ui };
      const passing = JSON.parse((await fixture.run(["doctor", "--json"], "pass", env)).stdout);
      expect(passing.checks.find((check: { name: string }) => check.name === "事件 Stream").fix)
        .toContain(web ? "「日志」" : "scripts\\ops.ps1 logs");
      const result = await fixture.run(["doctor", "--json"], "fail", env);
      expect(result.code, result.stderr).toBe(1);
      const health = JSON.parse(result.stdout);
      const fixes = health.checks.map((check: { fix: string }) => check.fix).join("\n");
      expect(fixes).toContain(web ? "应用机器人 → 编辑配置" : "scripts\\ops.ps1 configure-app-bot");
      expect(fixes).toContain(web ? "维护 → 重新部署" : "scripts\\ops.ps1 deploy");
      expect(fixes).toContain(web ? "「日志」" : "scripts\\ops.ps1 logs");
      if (web) expect(fixes).not.toMatch(/ops\.ps1|scripts[\\/]|bun run/);
      const printed = await fixture.run(["doctor"], "fail", env);
      expect(printed.stdout).toContain(web ? "维护 → 修复部署" : "scripts\\ops.ps1 doctor -Repair");
      if (web) expect(printed.stdout).not.toMatch(/ops\.ps1|scripts[\\/]|bun run/);
    }
  } finally { await fixture.cleanup(); }
}, 90000);

windowsTest("Windows 管理入口在中文代码页下通过 UTF-8 输出普通进度、诊断和错误", async () => {
  const fixture = await fixtureWrapper();
  try {
    const result = await fixture.run(["start"]);
    expect(result.code, result.stderr).toBe(0);
    expect(result.stdout).toContain("正在启动机器人");
    expect(result.stdout).toContain("机器人运行中");
    expect(result.stderr.trim()).toBe("测试诊断：Stream 信息");
    const command = opsCommand("windows", ["start"], fixture.root, fixture.root, "console");
    const queries = new QueryPool();
    try {
      const captured = await queries.capture(command.command, command.args, {
        env: { ...command.env, OPS_TEST_PROGRESS: "正在启动机器人", OPS_TEST_DIAGNOSTIC: "测试诊断：Stream 信息" },
      });
      expect(captured.code, captured.stderr).toBe(0);
      expect(captured.stdout).toContain("正在启动机器人");
      expect(captured.stderr.trim()).toBe("测试诊断：Stream 信息");
      expect(captured.stdout + captured.stderr).not.toContain("\uFFFD");
    } finally { await queries.stop(); }
    const error = await fixture.run(["未知操作"]);
    expect(error.code).toBe(1);
    expect(error.stderr).toContain("无法识别的命令：未知操作");
  } finally { await fixture.cleanup(); }
}, 15000);

windowsTest("Windows 通讯录、外链全清和临时目录范围都到达正确 CLI", async () => {
  const fixture = await fixtureWrapper();
  try {
    const cases = [
      { input: ["directory"], argv: ["status"], script: "ops\\tools\\directory-admin.ts" },
      { input: ["relay-test"], argv: ["test"], script: "relay" },
      { input: ["relay-purge", "--all"], argv: ["purge", "--all"], script: "relay" },
      ...["-All", "-all", "-A", "--all", "--group", "含 空格与'引号"].map(keyword => ({
        input: ["relay-purge", "--keyword", keyword], argv: ["purge", "--keyword", keyword], script: "relay",
      })),
      { input: ["tmp-purge", "--all", "--group", "g1", "--user", "13812345678"], argv: ["purge", "--all", "--user=13812345678", "--group=g1"], script: "tmp" },
      { input: ["tmp-preview", "--plan", "a-plan", "--all", "--group", "-Repair", "--storage-segment"], argv: ["preview", "--all", "--plan", "a-plan", "--group=-Repair", "--storage-segment"], script: "tmp" },
      { input: ["tmp-preview", "--days", "30", "--plan", "a-plan"], argv: ["preview", "--days", "30", "--plan", "a-plan"], script: "tmp" },
      { input: ["tmp-purge", "--plan", "a-plan", "--digest", "a-digest"], argv: ["purge", "--plan", "a-plan", "--digest", "a-digest"], script: "tmp" },
      { input: ["tmp-reclaim", "--plan", "a-plan", "--digest", "a-digest"], argv: ["reclaim", "--plan", "a-plan", "--digest", "a-digest"], script: "tmp" },
      { input: ["tmp-discard", "--plan", "a-plan"], argv: ["discard", "--plan", "a-plan"], script: "tmp" },
      { input: ["tmp-discard", "--plan", "a-plan", "--digest", "a-digest"], argv: ["discard", "--plan", "a-plan", "--digest", "a-digest"], script: "tmp" },
    ];
    for (const { input, argv, script } of cases) {
      const result = await fixture.run(input, input[0] === "relay-purge" ? "fail" : "pass", { MIXIN_OPS_UI: "console" });
      expect(result.stderr).toBe("");
      expect(result.code).toBe(0);
      expect(JSON.parse(result.stdout)).toEqual(["tmp", "relay"].includes(script) ? { script: "ops-core", argv: [input[0], ...argv.slice(1)] } : { script, argv });
    }
    // Command-line calls with ops.ps1's native PowerShell parameters, which the console does not send.
    for (const { input, argv, script } of [
      { input: ["directory-scope", "all"], argv: ["scope", "all"], script: "ops\\tools\\directory-admin.ts" },
      { input: ["tmp-ls", "-Group", "support team", "-GroupId"], argv: ["tmp-ls", "--group=support team", "--group-id"], script: "ops-core" },
      { input: ["stat", "support", "-GroupId"], argv: ["--group-id", "--", "support"], script: "ops\\tools\\stats-admin.ts" },
      { input: ["stat", "support", "-Period", "last-month"], argv: ["--period", "last-month", "--", "support"], script: "ops\\tools\\stats-admin.ts" },
    ]) {
      const result = await fixture.native(input);
      expect(result.stderr).toBe("");
      expect(result.code, input.join(" ")).toBe(0);
      expect(JSON.parse(result.stdout)).toEqual({ script, argv });
    }
    for (const command of ["directory-confirm", "directory-departments"]) {
      const removed = await fixture.run([command], "pass", { MIXIN_OPS_UI: "console" });
      expect(removed.code).toBe(1);
      expect(removed.stdout + removed.stderr).toContain(`无法识别的命令：${command}`);
    }
  } finally { await fixture.cleanup(); }
}, 30000);

windowsTest("Windows 清空所有群经 -All 交给共享维护核心，同时指定群时拒绝", async () => {
  const fixture = await fixtureWrapper();
  try {
    const all = await fixture.run(["history-clear", "--all"], "fail", { MIXIN_OPS_UI: "console" });
    expect(all.code, all.stderr).toBe(0);
    expect(JSON.parse(all.stdout.trim().split(/\r?\n/).at(-1)!)).toEqual({ script: "ops-core", argv: ["history-clear", "--all"] });
    for (const input of [["history-clear", "support", "--all"], ["history-clear", "--all", "--storage-segment"]]) {
      const refused = await fixture.run(input, "fail", { MIXIN_OPS_UI: "console" });
      expect(refused.code).toBe(2);
      expect(refused.stdout).not.toContain("ops-core");
    }
  } finally { await fixture.cleanup(); }
}, 30000);

windowsTest("Windows stat-import 给了路径直接导入，不给路径时用文件选择框所选文件，取消或文件不存在时不导入", async () => {
  const fixture = await fixtureWrapper();
  try {
    const ledger = join(fixture.root, "old deployment", "stats.sqlite");
    await mkdir(join(fixture.root, "old deployment"), { recursive: true });
    await writeFile(ledger, "synthetic");
    const captured = (stdout: string) => JSON.parse(stdout.trim().split(/\r?\n/).at(-1)!);
    const given = await fixture.run(["stat-import", ledger], "fail", { MIXIN_OPS_UI: "console" });
    expect(given.code, given.stderr).toBe(0);
    expect(captured(given.stdout)).toEqual({ script: "ops-core", argv: ["stat-import", ledger] });
    const picked = await fixture.run(["stat-import"], "fail", { MIXIN_OPS_UI: "console", OPS_TEST_PICK: ledger });
    expect(picked.code, picked.stderr).toBe(0);
    expect(captured(picked.stdout)).toEqual({ script: "ops-core", argv: ["stat-import", ledger] });
    const cancelled = await fixture.run(["stat-import"], "fail", { MIXIN_OPS_UI: "console" });
    expect(cancelled.code).toBe(2);
    expect(cancelled.stdout).not.toContain("ops-core");
    const missing = await fixture.run(["stat-import", join(fixture.root, "absent.sqlite")], "fail", { MIXIN_OPS_UI: "console" });
    expect(missing.code).toBe(1);
    expect(missing.stdout).not.toContain("ops-core");
  } finally { await fixture.cleanup(); }
}, 30000);

windowsTest("Windows 备份清理入口把报告名和确认码原样交给清理工具", async () => {
  const fixture = await fixtureWrapper();
  try {
    const report = "20260928T000000Z-abcdef";
    for (const [args, argv] of [[["backup-scan"], ["scan"]], [["backup-clean", report], ["apply", report]],
      [["backup-clean", report, "-ConfirmCode", "0123456789abcdef"], ["apply", report, "--confirm", "0123456789abcdef"]]]) {
      const result = await fixture.native(args!);
      expect(result.code, result.stderr).toBe(0);
      expect(JSON.parse(result.stdout)).toEqual({ script: "ops-core", argv: [args![0], ...argv!.slice(1)] });
    }
    const missing = await fixture.native(["backup-clean"]);
    expect(missing.code).toBe(2); expect(missing.stdout).toBe("");
  } finally { await fixture.cleanup(); }
}, 30000);
