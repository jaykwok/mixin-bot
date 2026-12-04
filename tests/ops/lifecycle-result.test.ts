import { expect, test } from "bun:test";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { dispatchWindowsOps } from "../../ops/core/windows-entry.ts";
import { opsShellFunctions } from "../helpers/ops-shell.ts";
import { tempFixture } from "../helpers/temp.ts";

const bash = process.platform === "win32" ? "C:/Program Files/Git/bin/bash.exe" : Bun.which("bash");
const posix = (s: string) => s.replaceAll("\\", "/").replace(/^([A-Za-z]):/, (_, d: string) => "/" + d.toLowerCase());
const cases = [
  { name: "success-running", action: 0, state: "running" as const, ready: true, expected: 0, final: "running" },
  { name: "delayed-ready", action: 0, state: "running" as const, ready: true, readyAfter: 3, expected: 0, final: "running" },
  { name: "success-stopped", action: 0, state: "stopped" as const, ready: true, expected: 0, final: "stopped" },
  { name: "failed-restored", action: 1, state: "running" as const, ready: true, expected: 1, final: "running" },
  { name: "failed-restored-delayed", action: 1, state: "running" as const, ready: true, readyAfter: 3, expected: 1, final: "running" },
  { name: "not-ready", action: 0, state: "running" as const, ready: false, expected: 1, final: "start-requested" },
  { name: "pending", action: 0, state: "stopped" as const, ready: true, pending: true, expected: 1, final: "stopped" },
  { name: "unknown", action: 0, state: "unknown" as const, ready: true, expected: 1, final: "unknown" },
  { name: "result-unwritable", action: 0, state: "stopped" as const, ready: true, unwritable: true, expected: 1, final: "stopped" },
];

for (const platform of ["linux", "windows"] as const) test.skipIf(platform === "windows" ? process.platform !== "win32" : !bash || !existsSync(bash))(
  `${platform} 生命周期结果同时要求成功退出、事务已收尾和就绪；报告失败不擅自启停`, async () => {
    const functions = platform === "linux" ? await opsShellFunctions("core_reported", "finish_lifecycle_result", "finish_update", "wait_for_local", "ops_result", "json_escape") : "";
    for (const scenario of cases) {
      const f = await tempFixture("lifecycle-result-" + scenario.name + "-");
      try {
        const stateDir = join(f.root, "data/state");
        mkdirSync(stateDir, { recursive: true });
        writeFileSync(join(stateDir, "bot-port"), "2022\n");
        if (scenario.pending) writeFileSync(join(stateDir, "deploy-transaction"), "fixture");
        const output = join(f.root, scenario.unwritable ? "missing/result.json" : "result.json");
        let code: number, out = "", err = "";
        if (platform === "linux") {
          const script = join(f.root, "run.sh");
          writeFileSync(script, ["set -uo pipefail", functions, 'STATE_DIR="$FIXTURE_ROOT/data/state"; OPS_COMMAND=resume; UPDATE_WAS_RUNNING=1',
            'ER() { printf "%s\\n" "$1" >&2; }', 'final_run_state() { printf "%s\\n" "$FIXTURE_STATE"; }',
            'load_saved_settings() { PORT=2022; }', 'probe_count=0; sleep() { :; }',
            'bot_local_ready() { probe_count=$((probe_count + 1)); printf "%s" "$probe_count" > "$FIXTURE_ROOT/probes"; [ "$1" = 2022 ] && [ "$FIXTURE_READY_AFTER" -gt 0 ] && [ "$probe_count" -ge "$FIXTURE_READY_AFTER" ]; }',
            'remove_upgrade_stage() { :; }', 'operation_finish() { printf "finished=%s\\n" "$1"; }',
            'trap finish_update EXIT', 'exit "$FIXTURE_ACTION"',
          ].join("\n"));
          const child = Bun.spawn([bash!, posix(script)], { cwd: f.root, stdin: "ignore", stdout: "pipe", stderr: "pipe", windowsHide: true,
            env: { ...process.env, FIXTURE_ROOT: posix(f.root), FIXTURE_STATE: scenario.state,
              FIXTURE_ACTION: String(scenario.action), FIXTURE_READY_AFTER: String(scenario.ready ? scenario.readyAfter ?? 1 : 0), MIXIN_OPS_RESULT_FILE: posix(output) } });
          [code, out, err] = await Promise.all([child.exited, new Response(child.stdout).text(), new Response(child.stderr).text()]);
        } else {
          let probeCount = 0;
          const readyAfter = scenario.ready ? scenario.readyAfter ?? 1 : 0;
          // Run resume with a synthetic deploy-transaction during the action, then clear it unless scenario.pending is true.
          writeFileSync(join(stateDir, "deploy-transaction"), "fixture");
          code = await dispatchWindowsOps({ Command: "resume" }, ["Command"], { ...process.env, MIXIN_OPS_RESULT_FILE: output }, {
            project: f.root,
            stdout: text => { out += text; },
            stderr: text => { err += text; },
            isAdmin: () => true,
            findBun: async () => process.execPath,
            findGit: async () => null,
            sleep: async () => {},
            finalRunState: async () => scenario.state,
            probeLocal: async (_proj, port) => {
              probeCount++;
              writeFileSync(join(f.root, "probes"), String(probeCount));
              if (port !== 2022) throw new Error("stale port");
              return readyAfter > 0 && probeCount >= readyAfter ? 200 : 0;
            },
            spawnAttached: async () => {
              if (!scenario.pending) rmSyncSafe(join(stateDir, "deploy-transaction"));
              return scenario.action;
            },
          });
        }
        expect(code, scenario.name + out + err).toBe(scenario.expected);
        if (scenario.state === "running") expect(Number(readFileSync(join(f.root, "probes"), "utf8")), scenario.name).toBe(scenario.ready ? scenario.readyAfter ?? 1 : 10);
        else expect(existsSync(join(f.root, "probes")), scenario.name).toBe(false);
        if (scenario.unwritable) expect(existsSync(output)).toBe(false);
        else expect(JSON.parse(readFileSync(output, "utf8"))).toMatchObject({ protocol: "mixin-ops", version: 1, command: "resume",
          outcome: code === 0 ? "success" : "failed", exitCode: code, finalState: scenario.final });
      } finally { await f.cleanup(); }
    }
  }, 120_000);

function rmSyncSafe(path: string): void {
  try { Bun.spawnSync(["cmd.exe", "/c", "del", "/f", "/q", path]); } catch {}
}

test("运维核心写入结果后包装层不覆盖也不再探测，退出码原样返回", async () => {
  const f = await tempFixture("lifecycle-core-reported-");
  try {
    const output = join(f.root, "result.json"), reported = '{"command":"update","outcome":"refused","exitCode":9}\n';
    writeFileSync(output, reported);
    if (bash && existsSync(bash)) {
      const script = join(f.root, "run.sh");
      writeFileSync(script, ["set -uo pipefail", await opsShellFunctions("core_reported", "finish_lifecycle_result", "finish_update"),
        'final_run_state() { echo "the wrapper probed" >&2; exit 98; }', 'remove_upgrade_stage() { :; }', 'operation_finish() { printf "finished=%s\\n" "$1"; }',
        'trap finish_update EXIT', "exit 9"].join("\n"));
      const child = Bun.spawn([bash, posix(script)], { cwd: f.root, stdin: "ignore", stdout: "pipe", stderr: "pipe", windowsHide: true, env: { ...process.env, MIXIN_OPS_RESULT_FILE: posix(output) } });
      const [code, out, err] = await Promise.all([child.exited, new Response(child.stdout).text(), new Response(child.stderr).text()]);
      expect(code, out + err).toBe(9); expect(out).toContain("finished=9"); expect(readFileSync(output, "utf8")).toBe(reported);
    }
    if (process.platform === "win32") {
      mkdirSync(join(f.root, "data/state"), { recursive: true });
      writeFileSync(join(f.root, "data/state/deploy-transaction"), "fixture");
      let finalProbes = 0;
      const code = await dispatchWindowsOps({ Command: "resume" }, ["Command"], { ...process.env, MIXIN_OPS_RESULT_FILE: output }, {
        project: f.root,
        isAdmin: () => true,
        findBun: async () => process.execPath,
        findGit: async () => null,
        finalRunState: async () => { if (++finalProbes > 1) throw new Error("wrapper probed after core reported"); return "stopped"; },
        probeLocal: async () => { throw new Error("wrapper probed health after core reported"); },
        spawnAttached: async () => 9,
      });
      expect(code).toBe(9);
      expect(readFileSync(output, "utf8")).toBe(reported);
    }
  } finally { await f.cleanup(); }
}, 30_000);
