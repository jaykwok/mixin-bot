import { existsSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { cliArgs } from "../../ops/lib/cli.ts";
import { runCore } from "../../ops/core/cli.ts";
import { coreOperationArgs, operationCommand, operationObserver, opsCommandOf } from "../../ops/core/operations.ts";
import { SOURCE_DIR } from "../../ops/core/platform.ts";
import { PlanStore } from "../../ops/core/plans.ts";
import type { PlanFacts } from "../../ops/core/plans.ts";
import { consoleDir } from "../../ops/core/console-state.ts";
import { TaskStore } from "../../ops/core/tasks.ts";
import type { ExecutorIdentity, TaskRequest, TaskResult } from "../../ops/core/tasks.ts";
import { executorIdentity, taskObservers, unregisterTask } from "./task-host.ts";
import { UploadStore } from "./uploads.ts";
import { ConfigurationDrafts, taskDrafts } from "../../ops/core/configuration-drafts.ts";
import { readOpsResult } from "../../ops/core/result.ts";
import { settleCreatedDependencies } from "./host-dependencies.ts";
/** @internal Exposed so bundle tests can exercise the bundled supervisor path directly. */
export { executeProcess } from "../../src/lib/process.ts";

interface CommandStreams {
  stdout(chunk: string | Uint8Array): void;
  stderr(chunk: string | Uint8Array): void;
}

interface ExecutorDependencies {
  identity: ExecutorIdentity;
  verify(request: TaskRequest): Promise<unknown>;
  command(request: TaskRequest): { command: string; args: string[]; env?: Record<string, string> };
  /** Optional in-process runner (executor.ts already runs in its own isolated Bun process per task). */
  execute?(request: TaskRequest): ((resultPath: string, streams: CommandStreams) => Promise<number>) | null;
  cleanup?(request: TaskRequest): Promise<void>;
  /** Asked once a task has failed: whether maintenance state is still unfinished (recorded with the result). */
  needsRecovery?(request: TaskRequest): Promise<boolean>;
}

function lineCollector(kind: "output" | "error", emit: (kind: "output" | "error", message: string) => void) {
  const decoder = new TextDecoder();
  let buffered = "", discard = false;
  const feed = (text: string) => {
    buffered += text;
    let end: number;
    while ((end = buffered.indexOf("\n")) !== -1) {
      // The ops core reports its stage progress on stderr, next to its notices; progress is not an error.
      if (!discard) emit(kind === "error" && buffered.startsWith("部署阶段：") ? "output" : kind, buffered.slice(0, end));
      buffered = buffered.slice(end + 1); discard = false;
    }
    // Unbounded lines are discarded as a whole; never split a secret across separately redacted fragments.
    if (buffered.length > 64 * 1024) { buffered = ""; discard = true; emit("error", "一行输出过长，已省略"); }
  };
  return {
    push(chunk: string | Uint8Array) { feed(typeof chunk === "string" ? chunk : decoder.decode(chunk, { stream: true })); },
    finish() { feed(decoder.decode()); if (buffered && !discard) emit(kind, buffered); buffered = ""; discard = false; },
  };
}

/** Runs ops/core/cli.ts directly inside this dedicated task process when no platform wrapper is required. */
function createInProcessCoreRunner(project: string, request: TaskRequest, facts: PlanFacts, source = SOURCE_DIR):
  ((resultPath: string, streams: CommandStreams) => Promise<number>) | null {
  const coreArgs = coreOperationArgs(project, request.operation, request.params, facts.scope);
  if (!coreArgs) return null;
  const command = operationCommand(project, request.operation, request.params, facts);
  return async (resultPath, streams) => {
    const taskEnv: NodeJS.ProcessEnv = { ...process.env, ...command.env, MIXIN_OPS_RESULT_FILE: resultPath, MIXIN_OPS_CONSOLE: "1", MIXIN_OPS_TASK_ID: request.id };
    const touched = Object.keys({ ...command.env, MIXIN_OPS_RESULT_FILE: "", MIXIN_OPS_CONSOLE: "", MIXIN_OPS_TASK_ID: "" });
    const savedEnv = new Map(touched.map(key => [key, process.env[key]]));
    const savedCwd = process.cwd();
    const savedOut = process.stdout.write.bind(process.stdout), savedErr = process.stderr.write.bind(process.stderr);
    const abort = new AbortController(), cancel = () => abort.abort(new Error("用户取消了服务操作"));
    const signals = process.platform === "win32" ? (["SIGINT", "SIGTERM"] as const) : (["SIGINT", "SIGTERM", "SIGHUP"] as const);
    for (const [key, val] of Object.entries(taskEnv)) if (touched.includes(key) && val !== undefined) process.env[key] = val;
    process.chdir(request.project);
    process.stdout.write = ((chunk: string | Uint8Array) => { streams.stdout(chunk); return true; }) as typeof process.stdout.write;
    process.stderr.write = ((chunk: string | Uint8Array) => { streams.stderr(chunk); return true; }) as typeof process.stderr.write;
    for (const sig of signals) process.on(sig, cancel);
    try {
      const { result } = await runCore(coreArgs, { source, env: taskEnv }, abort.signal);
      (result.exitCode === 0 ? streams.stdout : streams.stderr)(`${result.message}\n`);
      return result.exitCode;
    } catch (error) {
      streams.stderr(`${error instanceof Error ? error.message : "运维入口失败"}\n`);
      return 1;
    } finally {
      for (const sig of signals) process.off(sig, cancel);
      process.stdout.write = savedOut;
      process.stderr.write = savedErr;
      try { process.chdir(savedCwd); } catch {}
      for (const [key, prev] of savedEnv) if (prev === undefined) delete process.env[key]; else process.env[key] = prev;
    }
  };
}

function outcome(id: string, request: TaskRequest, exitCode: number, source: unknown): Omit<TaskResult, "version" | "id" | "finishedAt"> {
  const value = readOpsResult(source, opsCommandOf(request.operation), exitCode);
  if (!value) {
    return { outcome: "failed", exitCode: exitCode || 1, finalState: "unknown", message: `任务 ${id} 没有完整且一致的执行结果，请检查维护状态` };
  }
  return { outcome: value.outcome, exitCode, finalState: value.finalState, message: value.message };
}

/** No HTTP/session dependency: once accepted, closing a browser or the console cannot cancel this process. @internal */
export async function executeTask(store: TaskStore, id: string, dependencies: ExecutorDependencies): Promise<number> {
  const request = store.request(id);
  if (!store.accept(id, dependencies.identity)) return 1;
  let log: ReturnType<TaskStore["eventWriter"]> | undefined, persistenceFailed = false;
  const emit = (kind: "output" | "phase" | "error", message: string) => {
    try { log?.(kind, message); } catch { persistenceFailed = true; }
  };
  const beat = () => { try { store.heartbeat(id, dependencies.identity); } catch { persistenceFailed = true; } };
  let timer: ReturnType<typeof setInterval> | undefined;
  let result: Omit<TaskResult, "version" | "id" | "finishedAt">;
  try {
    log = store.eventWriter(id); beat();
    timer = setInterval(beat, 5000);
    emit("phase", "已接单，正在核对计划");
    await dependencies.verify(request);
    if (persistenceFailed) throw new Error("接单后无法写入任务记录，未执行操作");
    const resultPath = join(store.dir(id), "ops-result.json");
    const inProcess = dependencies.execute?.(request) ?? null;
    let exitCode: number;
    if (inProcess) {
      const outLines = lineCollector("output", emit), errLines = lineCollector("error", emit);
      emit("phase", "正在执行");
      try {
        exitCode = await inProcess(resultPath, { stdout: chunk => outLines.push(chunk), stderr: chunk => errLines.push(chunk) });
      } finally { outLines.finish(); errLines.finish(); }
    } else {
      const command = dependencies.command(request);
      // Child streams are drained concurrently, including after log failure, so maintenance can finish safely.
      const child = Bun.spawn([command.command, ...command.args], { cwd: request.project, windowsHide: true, stdin: "ignore", stdout: "pipe", stderr: "pipe",
        env: { ...process.env, ...command.env, MIXIN_OPS_RESULT_FILE: resultPath, MIXIN_OPS_CONSOLE: "1", MIXIN_OPS_TASK_ID: id } });
      const drain = async (stream: ReadableStream<Uint8Array>, kind: "output" | "error") => {
        const reader = stream.getReader(), lines = lineCollector(kind, emit);
        try {
          for (;;) {
            const chunk = await reader.read();
            if (chunk.value) lines.push(chunk.value);
            if (chunk.done) break;
          }
        } finally { lines.finish(); reader.releaseLock(); }
      };
      emit("phase", "正在执行");
      [exitCode] = await Promise.all([child.exited, drain(child.stdout, "output"), drain(child.stderr, "error")]);
    }
    let source: unknown;
    try { source = JSON.parse(readFileSync(resultPath, "utf8")); } catch { /* outcome refuses missing/partial JSON */ }
    result = outcome(id, request, exitCode, source);
  } catch (error) {
    result = { outcome: "failed", exitCode: 1, finalState: "unknown", message: error instanceof Error ? error.message : String(error) };
  } finally { if (timer) clearInterval(timer); }
  emit(result.outcome === "success" ? "phase" : "error", result.message);
  if (persistenceFailed) result = { ...result, outcome: "failed", exitCode: result.exitCode || 1, message: "任务日志或心跳写入失败，请核对维护状态和运维日志" };
  if (result.outcome === "failed" && dependencies.needsRecovery) {
    try { result = { ...result, leftRecovery: await dependencies.needsRecovery(request) }; }
    catch { result = { ...result, leftRecovery: true }; }
  }
  let code = 1;
  try { store.finish(id, result); code = result.outcome === "success" && result.exitCode === 0 ? 0 : result.exitCode || 1; }
  catch { /* no result = interrupted after the hosting process ends, never success */ }
  try { await dependencies.cleanup?.(request); } catch { /* retained unit is reconciled on the next console startup */ }
  return code;
}

if (import.meta.main) {
  try {
    const { values, positionals } = cliArgs(process.argv.slice(2), { project: { type: "string" }, task: { type: "string" } });
    if (positionals.length || !values.project || !values.task) throw new Error("执行器需要 --project 和 --task");
    const project = resolve(values.project), store = new TaskStore(consoleDir(project));
    const plans = new PlanStore(consoleDir(project), operationObserver(project));
    process.exitCode = await executeTask(store, values.task, { identity: await executorIdentity(),
      verify: request => plans.verify(request.planId, request),
      execute: request => createInProcessCoreRunner(project, request, plans.read(request.planId).facts),
      command: request => operationCommand(project, request.operation, request.params, plans.read(request.planId).facts),
      needsRecovery: taskObservers().needsRecovery,
      cleanup: async request => {
        try {
          if (existsSync(join(store.dir(request.id), "result.json"))) {
            if (request.params.upload !== undefined) new UploadStore(consoleDir(project)).finish(request);
            for (const { draft } of taskDrafts(request)) try { new ConfigurationDrafts(project).finish(draft, request.id); } catch { /* not bound to this task: reconciled at startup */ }
            if (request.operation === "install" && JSON.parse(readFileSync(join(store.dir(request.id), "result.json"), "utf8")).outcome === "success") settleCreatedDependencies(project);
            if (request.operation === "configuration-restore") {
              const drafts = new ConfigurationDrafts(project), id = String(request.params.draft), owner = drafts.task(id);
              if (owner) drafts.finish(id, owner);
            }
          }
        }
        finally { await unregisterTask(request); }
      } });
  } catch (error) { console.error(error instanceof Error ? error.message : String(error)); process.exitCode = 1; }
}
