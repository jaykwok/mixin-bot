import { expect, test } from "bun:test";
import { cp, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { dispatchWindowsOps, type WindowsOpsRequest } from "../../ops/core/windows-entry.ts";
import { tempFixture } from "../helpers/temp.ts";

const repo = resolve(import.meta.dir, "../..");

test.skipIf(process.platform !== "linux")("真实 Shell 服务入口只转交核心 argv，未知参数不被吞掉并保留退出码", async () => {
  const f = await tempFixture("core-shell-entry-");
  try {
    const runtime = join(f.root, "bun fixture");
    await writeFile(runtime, "#!/bin/bash\nif [ \"${1:-}\" = --version ]; then printf '1.4.5\\n'; exit 0; fi\nprintf '%s\\n' \"$@\"\nexit 17\n", { mode: 0o700 });
    for (const [input, target] of [[ ["stop", "--unknown=中文 空格"], ["service", "stop", "--unknown=中文 空格"] ],
      [["history-compact", "--direct", "+123456789"], ["maintenance", "history-compact", "--direct", "+123456789"]],
      [["stat-import", "/some/中文 snapshot.sqlite", "--expect", "a".repeat(64)], ["maintenance", "stat-import", "/some/中文 snapshot.sqlite", "--expect", "a".repeat(64)]],
      [["tmp-reclaim", "--plan", "explicit", "--digest", "a".repeat(64)], ["maintenance", "tmp-reclaim", "--plan", "explicit", "--digest", "a".repeat(64)]],
      [["configuration-apply", "config-" + "a".repeat(32), "--digest", "b".repeat(64)], ["maintenance", "configuration-apply", "config-" + "a".repeat(32), "--digest", "b".repeat(64)]],
      [["configuration-restore", "config-" + "a".repeat(32), "--expect", "b".repeat(64)], ["maintenance", "configuration-restore", "config-" + "a".repeat(32), "--expect", "b".repeat(64)]],
      [["runtime-configure", ".runtime-draft-11111111-1111-1111-1111-111111111111.json", "--unknown"], ["maintenance", "runtime-configure", ".runtime-draft-11111111-1111-1111-1111-111111111111.json", "--unknown"]],
      [["backup-scan", "--unknown"], ["maintenance", "backup-scan", "--unknown"]],
      [["relay-purge", "--keyword", "--all"], ["maintenance", "relay-purge", "--keyword", "--all"]],
      [["relay-ls", "--unknown"], ["maintenance", "relay-ls", "--unknown"]],
      [["relay-test"], ["maintenance", "relay-test"]],
      [["document-check"], ["maintenance", "document-check"]],
      [["document-repair", "--unknown"], ["maintenance", "document-repair", "--unknown"]],
      [["backup-clean", "20261031T000000Z-abcdef", "--confirm", "0123456789abcdef"], ["maintenance", "backup-clean", "20261031T000000Z-abcdef", "--confirm", "0123456789abcdef"]],
      [["maintenance-recover"], ["maintenance-recover"]]]) {
    const child = Bun.spawn(["bash", join(repo, "scripts/ops.sh"), ...input!], { cwd: f.root, stdin: "ignore", stdout: "pipe", stderr: "pipe",
      env: { ...process.env, MIXIN_OPS_BUN: runtime, MIXIN_OPS_PROJECT: f.root, MIXIN_OPS_CONSOLE: "", MIXIN_OPS_TASK_ID: "" } });
    const [code, out, err] = await Promise.all([child.exited, new Response(child.stdout).text(), new Response(child.stderr).text()]);
    expect(code, err).toBe(17);
    expect(out.trim().split("\n")).toEqual(["--no-env-file", join(repo, "ops/core/cli.ts"), "--project", f.root, ...target!]);
    }
  } finally { await f.cleanup(); }
});

test.skipIf(process.platform !== "win32")("真实 PowerShell 引导与 TypeScript 入口保留核心退出码，空格与中文原样传递，额外参数拒绝", async () => {
  const f = await tempFixture("core-windows-entry-");
  try {
    const root = join(f.root, "中文 project");
    await mkdir(join(root, "ops/core"), { recursive: true });
    await writeFile(join(root, "snapshot.sqlite"), "synthetic");
    await writeFile(join(root, "ops/core/cli.ts"), "console.log(JSON.stringify(process.argv.slice(2))); process.exitCode=Number(process.env.FIXTURE_EXIT);\n");
    // End-to-end check through the real scripts/ops.ps1 bootstrap shim for a service action and a surplus-arg refusal.
    const realShim = join(f.root, "shim-check");
    await mkdir(join(realShim, "scripts"), { recursive: true });
    await cp(join(repo, "scripts/ops.ps1"), join(realShim, "scripts/ops.ps1"));
    await cp(join(repo, "package.json"), join(realShim, "package.json"));
    await cp(join(repo, "ops"), join(realShim, "ops"), { recursive: true });
    await cp(join(repo, "src"), join(realShim, "src"), { recursive: true });
    await writeFile(join(realShim, "ops/core/cli.ts"), "console.log(JSON.stringify(process.argv.slice(2))); process.exitCode=17;\n");
    const psChild = Bun.spawn(["powershell.exe", "-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-File", join(realShim, "scripts/ops.ps1"), "stop"], {
      cwd: f.root, stdin: "ignore", stdout: "pipe", stderr: "pipe", windowsHide: true,
      env: { ...process.env, MIXIN_OPS_BUN: process.execPath, MIXIN_OPS_PROJECT: root },
    });
    const [psExit, psOut] = await Promise.all([psChild.exited, new Response(psChild.stdout).text()]);
    expect(psExit).toBe(17);
    expect(JSON.parse(psOut)).toEqual(["service", "stop", "--project", root]);

    const run = async (action: string, code: number, surplus = false) => {
      const req: WindowsOpsRequest = { Command: action };
      const names = ["Command", ...(surplus ? ["Group"] : [])];
      if (action === "history-clear") { req.Direct = true; names.push("Direct"); }
      if (action === "stat-import") { req.Target = join(root, "snapshot.sqlite"); names.push("Target"); }
      if (action === "tmp-purge") { req.All = true; names.push("All"); }
      if (action === "configuration-apply") { req.Target = "config-" + "a".repeat(32); req.Digest = "b".repeat(64); names.push("Target", "Digest"); }
      if (action === "configuration-restore") { req.Target = "config-" + "a".repeat(32); req.Expect = "b".repeat(64); names.push("Target", "Expect"); }
      if (action === "runtime-configure") { req.Target = ".runtime-draft-11111111-1111-1111-1111-111111111111.json"; names.push("Target"); }
      if (action === "backup-clean") { req.Target = "20261031T000000Z-abcdef"; req.ConfirmCode = "0123456789abcdef"; names.push("Target", "ConfirmCode"); }
      if (action === "relay-purge") { req.Target = "--all"; names.push("Target"); }
      if (action === "doctor") { req.Repair = true; names.push("Repair"); }
      await writeFile(join(root, "ops/core/doctor.ts"), 'console.log("pass\\t体检\\t正常");\n');
      let out = "", err = "";
      const exit = await dispatchWindowsOps(req, names, { ...process.env, MIXIN_OPS_BUN: "", FIXTURE_EXIT: String(code) }, {
        project: root,
        source: root,
        stdout: text => { out += text; },
        stderr: text => { err += text; },
        findBun: async () => process.execPath,
        probeLocal: async () => 200,
        doctorFacts: async () => { err += "doctor\n"; return { taskState: "Running", taskLogon: "S4U", taskResult: "0", listeners: [42], botPids: [42] }; },
        validateModels: async () => true,
        spawnAttached: async (argv, opts) => {
          const child = Bun.spawn(argv, { cwd: opts.cwd, env: opts.env, stdin: "ignore", stdout: "pipe", stderr: "pipe", windowsHide: true });
          const [c, stdout, stderr] = await Promise.all([child.exited, new Response(child.stdout).text(), new Response(child.stderr).text()]);
          out += stdout; err += stderr;
          return c;
        },
      });
      return { exit, out, err };
    };

    await mkdir(join(root, "data/config"), { recursive: true });
    await writeFile(join(root, "data/config/app-bot.json"), "{}");
    await writeFile(join(root, "data/config/models.json"), "{}");
    for (const [action, code] of [["start", 0], ["stop", 17], ["restart", 130], ["repair", 9]] as const) {
      const value = await run(action, code); expect(value.exit, value.err).toBe(code);
      expect(JSON.parse(value.out)).toEqual(["service", action, "--project", root]);
    }
    // doctor -Repair: diagnose, hand the repair to the core, diagnose again; a failed repair fails the command.
    for (const code of [0, 9]) {
      const value = await run("doctor", code); expect(value.exit, value.err).toBe(code ? 1 : 0);
      expect(value.out).toContain(JSON.stringify(["service", "repair", "--project", root]));
      expect(value.err.match(/doctor/g)).toHaveLength(2);
    }
    for (const [action, target] of [["history-clear", ["maintenance", "history-clear", "--direct"]], ["maintenance-recover", ["maintenance-recover"]],
      ["stat-import", ["maintenance", "stat-import", join(root, "snapshot.sqlite")]], ["tmp-purge", ["maintenance", "tmp-purge", "--all"]],
      ["configuration-apply", ["maintenance", "configuration-apply", "config-" + "a".repeat(32), "--digest", "b".repeat(64)]],
      ["configuration-restore", ["maintenance", "configuration-restore", "config-" + "a".repeat(32), "--expect", "b".repeat(64)]],
      ["runtime-configure", ["maintenance", "runtime-configure", ".runtime-draft-11111111-1111-1111-1111-111111111111.json"]],
      ["backup-scan", ["maintenance", "backup-scan"]],
      ["relay-ls", ["maintenance", "relay-ls"]], ["relay-test", ["maintenance", "relay-test"]],
      ["document-check", ["maintenance", "document-check"]], ["document-install", ["maintenance", "document-install"]], ["document-repair", ["maintenance", "document-repair"]],
      ["relay-purge", ["maintenance", "relay-purge", "--keyword", "--all"]],
      ["backup-clean", ["maintenance", "backup-clean", "20261031T000000Z-abcdef", "--confirm", "0123456789abcdef"]]] as const) {
      const value = await run(action, 17); expect(value.exit, value.err).toBe(17);
      expect(JSON.parse(value.out)).toEqual([...target, "--project", root]);
    }
    const extra = await run("stop", 0, true);
    expect(extra.exit).toBe(1); expect(extra.out).toBe(""); expect(extra.err).toContain("不适用的参数");
    for (const action of ["backup-scan", "backup-clean", "relay-ls", "relay-test", "relay-purge"]) {
      const value = await run(action, 0, true);
      expect(value.exit).toBe(1); expect(value.out).toBe(""); expect(value.err).toContain("不适用的参数");
    }
    const bytes = await readFile(join(repo, "scripts/ops.ps1")); expect([...bytes.subarray(0, 3)]).toEqual([239, 187, 191]);
    expect(bytes.toString("utf8").replaceAll("\r\n", "")).not.toContain("\n");
  } finally { await f.cleanup(); }
}, 30_000);

test.skipIf(process.platform !== "win32")("Windows ops dispatch hands a pending deployment and its confirmation to the shared core", async () => {
  const fixture = await tempFixture("dispatch-contract-"), root = join(fixture.root, "中文 project"), opsSource = join(fixture.root, "release");
  await mkdir(join(root, "data/state"), { recursive: true });
  const run = async (action: "resume" | "rollback", token: string, env: Record<string, string> = {}) => {
    let dispatched: string | null = null, output = "";
    const request = token ? { Command: action, ConfirmedTransaction: token } : { Command: action };
    const names = token ? ["Command", "ConfirmedTransaction"] : ["Command"];
    const mergedEnv: NodeJS.ProcessEnv = { ...process.env, MIXIN_OPS_BUN: undefined, FIXTURE_CORE_EXIT: "0", ...env };
    const code = await dispatchWindowsOps(request, names, mergedEnv, {
      project: root, source: opsSource, stdout: text => { output += text; }, stderr: text => { output += text; },
      isAdmin: () => mergedEnv.FIXTURE_ADMIN !== "0",
      findBun: async e => e.MIXIN_OPS_BUN || "C:\\fixture\\bun.exe",
      findGit: async () => "C:\\fixture\\git.exe",
      spawnAttached: async argv => {
        if (argv.some(arg => arg.endsWith("upgrade.ps1"))) {
          dispatched = `update ${argv.includes("-Rollback") ? "rollback" : "continue"} ${token}`;
          return 0;
        }
        dispatched = argv.join(" ");
        return Number(mergedEnv.FIXTURE_CORE_EXIT ?? "0");
      },
    });
    return { code, output, dispatched: dispatched as string | null };
  };
  const core = `--no-env-file ${join(opsSource, "ops/core/cli.ts")} deployment deploy --project ${root}`;
  try {
    await writeFile(join(root, "data/state/deploy-transaction"), "deploy-fixture\n");
    for (const [command, action] of [["resume", "continue"], ["rollback", "rollback"]] as const) {
      const accepted = await run(command, "token-" + action);
      expect(accepted.code, accepted.output).toBe(0);
      expect(accepted.dispatched).toBe(`C:\\fixture\\bun.exe ${core}${action === "rollback" ? " --rollback" : ""} --confirmation token-${action} --git-path C:\\fixture\\git.exe`);
      const refused = await run(command, "token-" + action, { FIXTURE_CORE_EXIT: "17" });
      expect(refused.code, refused.output).toBe(17);
    }
    expect((await run("resume", "", { MIXIN_OPS_BUN: "D:\\pinned\\bun.exe" })).dispatched).toBe(`D:\\pinned\\bun.exe ${core} --git-path C:\\fixture\\git.exe`);
    const user = await run("resume", "", { FIXTURE_ADMIN: "0" });
    expect(user.code).toBe(1); expect(user.dispatched).toBeNull(); expect(user.output).toContain("管理员");
    await rm(join(root, "data/state/deploy-transaction"));
    await mkdir(join(root, "backup/snapshots/deploy-fixture"), { recursive: true });
    await writeFile(join(root, "data/state/upgrade-transaction"), "deploy-fixture\n");
    await writeFile(join(root, "backup/snapshots/deploy-fixture/transaction"), [
      "format=1", "operation=upgrade", "snapshot=deploy-fixture", `target_sha=${"a".repeat(40)}`, `original_sha=${"b".repeat(40)}`,
      "original_branch=main", "original_workspace_root=", "target_workspace_root=", "was_running=0", "bot_port=10000", "reconfigure_ai=0", "",
    ].join("\n"));
    expect((await run("rollback", "token-u")).code).toBe(1);
    await rm(join(root, "data/state/upgrade-transaction"));
    const gone = await run("resume", "token-x");
    expect(gone.code).toBe(1); expect(gone.dispatched).toBeNull(); expect(gone.output).toContain("已消失");
    const nothing = await run("resume", "");
    expect(nothing.code).toBe(0); expect(nothing.dispatched).toBeNull(); expect(nothing.output).toContain("没有未完成的部署或升级");
  } finally { await fixture.cleanup(); }
}, 60_000);
