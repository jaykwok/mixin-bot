// Private helper process. Windows jobs include descendants even after detached spawn;
// Linux subreaping lets us collect descendants which create their own process groups.
// Never import this module into the HTTP process: supervision must have its own lifetime.
import { spawn } from "node:child_process";
import { createReadStream, writeSync } from "node:fs";
import { assertReceiptDirectory, writeProcessReceipt, type ProcessReceipt } from "./process-receipt.ts";
import { enterLinuxSubreaper, enterWindowsJob } from "./process-tree-native.ts";

const startedAt = performance.now();
const stdioMode = process.argv[2] === "--stdio";
function event(phase: string, data: Record<string, unknown> = {}) {
  if (stdioMode || process.env.MIXIN_PROCESS_EVENTS !== "1") return;
  try { writeSync(3, JSON.stringify({ phase, elapsedMs: performance.now() - startedAt, ...data }) + "\n"); } catch {}
}

let terminate: (code: number) => Promise<never>;
const receipt: ProcessReceipt | undefined = !stdioMode && process.env.MIXIN_PROCESS_REAP_RECEIPT && process.env.MIXIN_PROCESS_EVENTS === "1"
  ? JSON.parse(process.env.MIXIN_PROCESS_REAP_RECEIPT) : undefined;
if (receipt) assertReceiptDirectory(receipt);
if (process.platform === "win32") {
  const job = enterWindowsJob({
    name: !stdioMode && process.env.MIXIN_PROCESS_EVENTS === "1" ? String(process.env.MIXIN_PROCESS_JOB) : undefined,
    failureLabel: "无法启用 Windows 进程作业监督",
  });
  terminate = async (code) => {
    event("reaping", { code });
    job.terminate(code, true);
    process.exit(code);
  };
} else if (process.platform === "linux") {
  const subreaper = enterLinuxSubreaper("无法启用 Linux 子进程回收监督");
  terminate = async (code) => {
    if (await subreaper.reapAll(100)) {
      if (receipt) writeProcessReceipt(receipt, "reaped");
      event("reaped", { code });
      process.exit(code);
    }
    process.stderr.write("子进程回收超过 1 秒，监督进程失败退出\n");
    process.exit(125);
  };
} else {
  throw new Error(`不支持受监督的命令执行平台: ${process.platform}`);
}

event("supervisor-ready", { pid: process.pid, detail: `jit=${process.env.BUN_JSC_jitMemoryReservationSize ?? "default"}` });
let finishing = false;
let stdioChild: ReturnType<typeof spawn> | undefined;
function finish(code: number): void {
  if (finishing) return;
  finishing = true;
  void terminate(code).catch((error) => { console.error(String(error)); process.exit(125); });
}
// Keep handlers installed throughout asynchronous reaping. A second signal must
// not restore the default termination action and strand the remaining descendants.
process.on("SIGTERM", () => finish(143));
process.on("SIGINT", () => finish(130));
process.stdin.once("end", () => {
  if (!stdioChild) return finish(143);
  // MCP EOF is graceful for a short interval; the same job/subreaper still owns every descendant.
  stdioChild.stdin?.end();
  setTimeout(() => finish(143), 500);
}); // Parent died or cancelled, including forced parent exit.
process.stdin.once("error", () => finish(143));

let input = Buffer.alloc(0);
let started = false;
process.stdin.on("data", (chunk) => {
  if (started || finishing) return;
  input = Buffer.concat([input, chunk]);
  if (input.length > 2 * 1024 * 1024) return finish(125);
  const newline = input.indexOf(10);
  if (newline < 0) return;
  started = true;
  try {
    const request = JSON.parse(input.subarray(0, newline).toString("utf8")) as {
      command: string; args: string[]; cwd: string; env: NodeJS.ProcessEnv; stdinBytes?: number;
    };
    input = Buffer.alloc(0);
    if (request.stdinBytes !== undefined && (!Number.isSafeInteger(request.stdinBytes) || request.stdinBytes < 0 || request.stdinBytes > 40 * 1024 * 1024)) {
      throw new Error("Invalid command input length");
    }
    const child = spawn(request.command, request.args, {
      cwd: request.cwd, env: request.env, shell: false, windowsHide: true,
      stdio: [request.stdinBytes === undefined ? "ignore" : "pipe", "inherit", "inherit"],
    });
    if (request.stdinBytes !== undefined) {
      // fd 0 stays responsive to parent death even while a slow command backpressures fd 4.
      const source = createReadStream("", { fd: 4, autoClose: true });
      let remaining = request.stdinBytes;
      source.on("data", chunk => {
        if (finishing) return;
        const bytes = chunk as Buffer;
        if (bytes.length > remaining) return finish(125);
        remaining -= bytes.length;
        if (!child.stdin!.write(bytes)) source.pause();
      });
      child.stdin!.on("drain", () => source.resume());
      child.stdin!.on("error", error => {
        source.destroy();
        if (!finishing && !["EPIPE", "ECONNRESET", "ERR_STREAM_DESTROYED"].includes((error as NodeJS.ErrnoException).code ?? "")) finish(125);
      });
      source.once("end", () => {
        if (remaining !== 0) return finish(125);
        child.stdin!.end();
      });
      source.once("error", () => { if (!finishing) finish(125); });
    }
    child.once("spawn", () => event("spawned", { pid: child.pid }));
    child.once("error", (error) => {
      // Our waitpid loop can reap this child before Bun's exit watcher does.
      // During cleanup, its ECHILD must not write to a dead parent's stderr:
      // the resulting EPIPE would exit us before adopted descendants are reaped.
      if (finishing) return;
      event("spawn-error", { detail: String(error), pid: child.pid });
      process.stderr.write(String(error));
      finish(127);
    });
    child.once("exit", (code, signal) => { event("command-exit", { code, signal, pid: child.pid }); finish(code ?? 1); });
  } catch (error) {
    process.stderr.write(String(error));
    finish(125);
  }
});

if (stdioMode) {
  const command = process.argv[3];
  if (!command) throw new Error("stdio supervisor needs a command");
  started = true;
  // The JIT region is this supervisor's own (SUPERVISOR_ENV): the server runs with the value its configuration gave, or Bun's default.
  const { BUN_JSC_jitMemoryReservationSize: _, MIXIN_STDIO_COMMAND_JIT: jit, ...env } = process.env;
  stdioChild = spawn(command, process.argv.slice(4), { cwd: process.cwd(), env: jit === undefined ? env : { ...env, BUN_JSC_jitMemoryReservationSize: jit },
    shell: false, windowsHide: true, stdio: ["pipe", "inherit", "inherit"] });
  stdioChild.once("error", error => { if (!finishing) { process.stderr.write(String(error)); finish(127); } });
  stdioChild.once("exit", code => finish(code ?? 1));
  stdioChild.stdin?.on("error", () => finish(143));
  process.stdin.pipe(stdioChild.stdin!);
}
