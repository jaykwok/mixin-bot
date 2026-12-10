import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { assessMaintenanceAction, readMaintenanceState } from "../../src/core/maintenance-state.ts";
import { readOpsMaintenanceRecord } from "../../src/core/ops-maintenance-state.ts";
import { acquireDeploymentLock, DeploymentBusy } from "../../ops/core/deployment-lock.ts";
import { loadPendingTransaction } from "../../ops/core/pending-transaction.ts";
import { PROJECT_DIR, SOURCE_DIR } from "../../ops/core/platform.ts";
import { runCommand, systemdRunArgv, unitName, windowsArguments, WINDOWS_REGISTER, WINDOWS_TASK_PATH } from "../../ops/core/hosting.ts";
import type { Mechanism, Runner } from "../../ops/core/hosting.ts";
import { codeDigest, pruneRuntimes } from "../../ops/core/source-runtime.ts";
import { consoleDir, writeAtomic } from "../../ops/core/console-state.ts";
import type { ExecutorIdentity, HostedState, TaskObservers, TaskRequest } from "../../ops/core/tasks.ts";
import { TaskStore } from "../../ops/core/tasks.ts";
import { redactSecrets } from "../../src/lib/redact.ts";
import { probeWindowsProcess, windowsProcessStartTicks, type WindowsProcessProbe } from "../../ops/core/windows-process.ts";
import { listWindowsTasks, unregisterWindowsTask, windowsTaskState } from "../../ops/core/windows-scheduler.ts";

/** Probes whether a Linux process incarnation is still alive (neither gone, zombie, nor PID-reused). */
function probeLinuxProcess(pid: number, expectedStartedAt?: string): WindowsProcessProbe {
  if (!Number.isSafeInteger(pid) || pid < 1) return { state: "gone" };
  try {
    const value = readFileSync(`/proc/${pid}/stat`, "utf8");
    const boot = readFileSync("/proc/sys/kernel/random/boot_id", "utf8").trim();
    // comm may contain spaces or parentheses. State is field 3 (index 0 after ") "), starttime is field 22 (index 19).
    const fields = value.slice(value.lastIndexOf(")") + 2).split(" ");
    const state = fields[0], ticks = fields[19];
    if (!state || !ticks || !/^\d+$/.test(ticks)) return { state: "unknown" };
    if (state === "Z" || state === "X" || state === "x") return { state: "gone" };
    const startedAt = `${boot}:${ticks}`;
    if (expectedStartedAt !== undefined && startedAt !== expectedStartedAt) return { state: "gone" };
    return { state: "alive", startedAt };
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === "ENOENT" || code === "ESRCH") return { state: "gone" };
    return { state: "unknown" };
  }
}

/** Stable process creation identity, including across a PID being reused. */
export async function executorIdentity(pid = process.pid): Promise<ExecutorIdentity> {
  if (!Number.isSafeInteger(pid) || pid < 1) throw new Error("执行者 PID 无效");
  let startedAt: string;
  if (process.platform === "win32") {
    startedAt = windowsProcessStartTicks(pid);
  } else {
    const probed = probeLinuxProcess(pid);
    if (probed.state !== "alive") throw new Error("无法核对执行者创建时间");
    startedAt = probed.startedAt;
  }
  if (!startedAt) throw new Error("执行者创建时间为空");
  return { pid, startedAt };
}

interface HostedTaskOptions {
  signal?: AbortSignal;
  /** Override native process probe (tests). */
  probeProcess?: (pid: number, expectedStartedAt?: string) => WindowsProcessProbe;
}

/** @internal */
export async function hostedTask(
  request: TaskRequest,
  accepted: ExecutorIdentity,
  run: Runner = runCommand,
  options: HostedTaskOptions = {},
): Promise<HostedState> {
  if (request.mechanism === "windows-task") {
    // Fast path: if the accepted Windows executor incarnation is still live, avoid spawning PowerShell or touching Task Scheduler.
    let processState: WindowsProcessProbe | undefined;
    if (accepted.startedAt !== "reconcile" && (options.probeProcess || process.platform === "win32")) {
      const probe = options.probeProcess ?? probeWindowsProcess;
      processState = probe(accepted.pid, accepted.startedAt);
      if (processState.state === "alive") return { state: "running", executor: { pid: accepted.pid, startedAt: processState.startedAt } };
    }
    const state = await windowsTaskState(unitName(request.id), WINDOWS_TASK_PATH, run, { signal: options.signal });
    if (state === null) return { state: "unknown" };
    if (["Ready", "Disabled", "absent"].includes(state)) return { state: "ended" };
    if (state !== "Running") return { state: "unknown" };
    // Task Scheduler reports Running, but the accepted process already exited or could not be opened: never report running for an unverified executor.
    if (processState) return { state: "unknown" };
    try { return { state: "running", executor: await executorIdentity(accepted.pid) }; }
    catch { return { state: "unknown" }; }
  }
  // Linux systemd-system / systemd-user: fast path via /proc avoids spawning systemctl on every poll while the executor is alive.
  if (accepted.startedAt !== "reconcile" && (options.probeProcess || process.platform === "linux")) {
    const probe = options.probeProcess ?? probeLinuxProcess;
    const processState = probe(accepted.pid, accepted.startedAt);
    if (processState.state === "alive") return { state: "running", executor: { pid: accepted.pid, startedAt: processState.startedAt } };
  }
  const found = await run(
    ["systemctl", ...(request.mechanism === "systemd-user" ? ["--user"] : []), "show", "-p", "ActiveState", "-p", "MainPID", `${unitName(request.id)}.service`],
    undefined,
    { signal: options.signal },
  );
  if (found.code !== 0) return { state: "unknown" };
  const values = Object.fromEntries(found.stdout.trim().split("\n").map(line => line.split("=")));
  if (["inactive", "failed"].includes(values.ActiveState ?? "")) return { state: "ended" };
  if (!["active", "activating", "deactivating"].includes(values.ActiveState ?? "")) return { state: "unknown" };
  const pid = Number(values.MainPID);
  if (!Number.isSafeInteger(pid) || pid < 1) return { state: "unknown" };
  try { return { state: "running", executor: await executorIdentity(pid) }; }
  catch { return { state: "unknown" }; }
}

export function taskObservers(run: Runner = runCommand): TaskObservers {
  const inflight = new Map<string, Promise<HostedState>>();
  return {
    // Coalesce concurrent polls of the same task+executor into one live probe; cleared on settle so later checks stay fresh.
    hosting: (request, executor) => {
      const key = `${request.id}:${executor.pid}:${executor.startedAt}`;
      const existing = inflight.get(key);
      if (existing) return existing;
      const pending = hostedTask(request, executor, run).finally(() => {
        if (inflight.get(key) === pending) inflight.delete(key);
      });
      inflight.set(key, pending);
      return pending;
    },
    needsRecovery: async request => {
      const state = readMaintenanceState(request.project);
      return !!loadPendingTransaction(request.project) || state.configuration?.status === "present"
        || state.orchestration?.status === "present" && state.orchestration.pending || !assessMaintenanceAction(state, "service").allowed;
    },
  };
}

export async function unregisterTask(request: TaskRequest, run: Runner = runCommand): Promise<void> {
  if (request.mechanism !== "windows-task") return; // transient services use --collect
  // The executor normally unregisters itself before history is cleared. A missing
  // task or folder (including one removed concurrently) is already clean; access/COM errors fail.
  const result = await unregisterWindowsTask(unitName(request.id), WINDOWS_TASK_PATH, run);
  if (result.code !== 0) {
    const detail = redactSecrets(result.stderr.trim()).slice(0, 2000);
    throw new Error(`任务已结束，但托管项尚未清除（退出码 ${result.code}）${detail ? `：${detail}` : ""}`);
  }
}

export interface ExecutorBundle { path: string; digest: string }
const SUPERVISOR_FILE = "process-supervisor.js";
const digest = (bytes: Uint8Array) => createHash("sha256").update(bytes).digest("hex");
const bundleDigest = (executor: Uint8Array, supervisor: Uint8Array) =>
  digest(Buffer.from(`${digest(executor)}\n${digest(supervisor)}\n`));

function executorSourceKey(project: string): string | null {
  try {
    return digest(Buffer.from(`${codeDigest(project)}\n${PROJECT_DIR}\n${resolve(project)}\n`));
  } catch {
    return null;
  }
}

export async function buildExecutor(consoleDir: string, project = SOURCE_DIR): Promise<ExecutorBundle> {
  const sourceKey = executorSourceKey(project);
  const cachePath = join(consoleDir, "runtime", "executor-cache.json");
  if (sourceKey && existsSync(cachePath)) {
    try {
      const cached = JSON.parse(readFileSync(cachePath, "utf8")) as { key?: string; digest?: string };
      if (cached.key === sourceKey && typeof cached.digest === "string" && /^[a-f0-9]{64}$/.test(cached.digest)) {
        const bundle = { path: join(consoleDir, "runtime", cached.digest, "executor.js"), digest: cached.digest };
        verifyExecutor(bundle);
        return bundle;
      }
    } catch { /* Rebuild when cache is absent, stale, or fails integrity verification. */ }
  }
  const [execResult, supResult] = await Promise.all([
    Bun.build({
      entrypoints: [join(project, "console/server/executor.ts")], target: "bun", format: "esm",
      define: { "process.env.MIXIN_CONSOLE_PROJECT_ROOT": JSON.stringify(PROJECT_DIR), "process.env.MIXIN_CONSOLE_SOURCE_ROOT": JSON.stringify(project) },
      splitting: false, sourcemap: "none",
    }),
    Bun.build({
      entrypoints: [join(project, "src/lib/process-supervisor.ts")], target: "bun", format: "esm",
      splitting: false, sourcemap: "none",
    }),
  ]);
  if (!execResult.success || execResult.outputs.length !== 1) throw new Error(`任务执行器构建失败：${execResult.logs.map(String).join("\n")}`);
  if (!supResult.success || supResult.outputs.length !== 1) throw new Error(`进程监督器构建失败：${supResult.logs.map(String).join("\n")}`);
  const execBytes = new Uint8Array(await execResult.outputs[0]!.arrayBuffer());
  const supBytes = new Uint8Array(await supResult.outputs[0]!.arrayBuffer());
  const sha = bundleDigest(execBytes, supBytes);
  const dir = join(consoleDir, "runtime", sha);
  const path = join(dir, "executor.js");
  const supPath = join(dir, SUPERVISOR_FILE);
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  if (!existsSync(path)) writeAtomic(path, new TextDecoder().decode(execBytes));
  if (!existsSync(supPath)) writeAtomic(supPath, new TextDecoder().decode(supBytes));
  const bundle = { path, digest: sha };
  verifyExecutor(bundle);
  if (sourceKey) {
    try { writeAtomic(cachePath, JSON.stringify({ key: sourceKey, digest: sha })); } catch { /* Best-effort cache write. */ }
  }
  return bundle;
}

/** @internal */
export function verifyExecutor(bundle: ExecutorBundle): void {
  const supPath = join(dirname(bundle.path), SUPERVISOR_FILE);
  if (
    !/^[a-f0-9]{64}$/.test(bundle.digest)
    || !existsSync(bundle.path) || !existsSync(supPath)
    || bundleDigest(readFileSync(bundle.path), readFileSync(supPath)) !== bundle.digest
  ) {
    throw new Error("固定版本执行器摘要不符，拒绝启动任务");
  }
}

/** Await an actual receipt, not just successful task registration. A late launcher loses to abandonment. */
export async function launchTask(store: TaskStore, id: string, bundle: ExecutorBundle, run: Runner = runCommand): Promise<void> {
  const request = store.request(id);
  verifyExecutor(bundle);
  const argv = [process.execPath, bundle.path, "--project", request.project, "--task", id];
  let result;
  if (request.mechanism === "windows-task") {
    result = await run(["powershell", "-NoProfile", "-NonInteractive", "-Command", WINDOWS_REGISTER], {
      MIXIN_CONSOLE_TASK: unitName(id), MIXIN_CONSOLE_TASK_PATH: WINDOWS_TASK_PATH,
      MIXIN_CONSOLE_TASK_EXECUTE: argv[0]!, MIXIN_CONSOLE_TASK_ARGUMENTS: windowsArguments(argv.slice(1)), MIXIN_CONSOLE_TASK_CWD: request.project,
    });
  } else {
    const env: Record<string, string> = {};
    // The executor must reach the daemon the preview saw: the same endpoint, context and context store.
    for (const name of ["DOCKER_HOST", "DOCKER_CONTEXT", "DOCKER_CONFIG", "XDG_RUNTIME_DIR", "DBUS_SESSION_BUS_ADDRESS"]) if (process.env[name]) env[name] = process.env[name]!;
    result = await run(systemdRunArgv(request.mechanism, unitName(id), request.project, argv, env));
  }
  if (result.code !== 0) throw new Error("任务托管启动失败；接单期限结束前仍在等待回执，请查看任务状态");
  while (store.now() < request.acceptBy && !existsSync(join(store.dir(id), "claim"))) await Bun.sleep(100);
  store.abandon(id);
}

/** Unknown names and missing records are retained for inspection. Never remove another project's unit. */
export async function reconcileTasks(store: TaskStore, mechanism: Mechanism, run: Runner = runCommand): Promise<string[]> {
  let lines: string[];
  if (mechanism === "windows-task") {
    const listed = await listWindowsTasks(WINDOWS_TASK_PATH, run);
    if (!listed) return [];
    lines = listed;
  } else {
    const list = await run(["systemctl", ...(mechanism === "systemd-user" ? ["--user"] : []), "list-units", "--all", "--no-legend", "--plain", "mixin-console-task-*.service"]);
    if (list.code !== 0) return [];
    lines = list.stdout.split("\n");
  }
  const removed: string[] = [];
  for (const line of lines) {
    const id = /^mixin-console-(task-[a-f0-9]{32})(?:\.service)?(?:\s|$)/.exec(line.trim())?.[1];
    if (!id) continue;
    const view = await store.view(id, taskObservers(run));
    if (!view.request || view.request.mechanism !== mechanism || resolve(view.request.project, ".console", "tasks") !== store.root) continue;
    if (!["succeeded", "failed", "not-accepted"].includes(view.state)) continue;
    // A final record may precede the process exit. Never stop a still-running unit while reconciling.
    const state = await hostedTask(view.request, { pid: 1, startedAt: "reconcile" }, run);
    if (state.state !== "ended") continue;
    if (mechanism === "windows-task") await unregisterTask(view.request, run);
    else {
      const reset = await run(["systemctl", ...(mechanism === "systemd-user" ? ["--user"] : []), "reset-failed", `${unitName(id)}.service`]);
      if (reset.code !== 0) continue;
    }
    removed.push(id);
  }
  return removed;
}

/**
 * Frozen versions under .console/runtime build up with each code change. At console start the old ones go, but only when
 * nothing can still name them: every task final, deploy.lock free (and held meanwhile), no open transaction and no
 * unfinished maintenance. A busy lock removes nothing; an unreadable record throws and removes nothing.
 */
export async function pruneUnusedRuntimes(project: string, store: TaskStore, observers: TaskObservers, keep: Iterable<string>): Promise<string[]> {
  for (const view of await store.list(observers)) if (view.needsRecovery || !["succeeded", "failed", "not-accepted"].includes(view.state)) return [];
  // Nothing deployed (no data/state): no transaction or maintenance can name a version; avoid creating data/state before first deploy.
  if (!existsSync(join(project, "data", "state"))) return pruneRuntimes(consoleDir(project), new Set(keep));
  let lock;
  try { lock = acquireDeploymentLock(project); }
  catch (error) { if (error instanceof DeploymentBusy) return []; throw error; }
  try {
    const maintenance = readOpsMaintenanceRecord(project);
    if (loadPendingTransaction(project) || maintenance && !maintenance.result) return [];
    return pruneRuntimes(consoleDir(project), new Set(keep));
  } finally { lock.close(); }
}
