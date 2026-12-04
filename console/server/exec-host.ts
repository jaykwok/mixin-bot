// Private, persistent query process. It cannot execute a command until the UI has
// acknowledged ownership. Never use this process for maintenance or browser launch.
import { currentProcessBirth, enterLinuxSubreaper, enterWindowsJob } from "../../src/lib/process-tree-native.ts";
import type { FromHost, ToHost } from "./exec-protocol.ts";

if (!import.meta.main) throw new Error("exec-host must run as a separate process");

let reap = async (): Promise<void> => {};
let hasDescendants = () => false;
let exit = () => process.exit(130);
let birth: string | undefined;
if (process.platform === "win32") {
  // FFI initialization can itself block on Windows, so it belongs in this host.
  // The handle is non-inheritable. Even a forced host kill closes the last handle
  // and kills the entire query tree, including detached grandchildren.
  birth = currentProcessBirth("无法读取查询进程身份");
  const job = enterWindowsJob({ failureLabel: "无法启用查询进程作业监督" });
  hasDescendants = () => job.activeProcesses("无法读取查询进程状态") > 1;
  exit = () => { job.terminate(130, false); process.exit(130); };
} else if (process.platform === "linux") {
  const subreaper = enterLinuxSubreaper("无法启用查询子进程回收监督");
  // PDEATHSIG is not retroactive if the parent died before prctl.
  if (process.ppid !== Number(process.argv[2])) process.exit(130);
  let reaping: Promise<void> | undefined;
  reap = () => reaping ??= subreaper.reapAll().then(() => {}).finally(() => { reaping = undefined; });
}

let closing = false;
function stop(): void {
  if (closing) return;
  closing = true;
  void reap().then(exit, error => { console.error(error); exit(); });
}
process.on("SIGTERM", stop);
process.on("SIGINT", stop);
process.on("SIGHUP", stop);
process.on("uncaughtException", stop);
process.on("unhandledRejection", stop);
process.stdin.on("end", stop);
process.stdin.on("error", stop);

// A Worker which dies between spawn and publishing the PID leaves only this idle
// host; it self-exits without ever having permission to start a query. The grant
// passes through the spawner and the reaper, either of which can be busy for
// seconds (a blocking spawn, a slow OpenProcess), so this is only a last resort.
const ownershipDeadline = setTimeout(stop, 60_000);
let owned = false;
let busy = false;
const send = (message: FromHost): void => { process.stdout.write(JSON.stringify(message) + "\n"); };
async function handle(message: ToHost): Promise<void> {
  if (closing) return;
  if (message.type === "owned") { owned = true; clearTimeout(ownershipDeadline); return; }
  if (!owned || busy) throw new Error("查询进程未取得执行许可");
  busy = true;
  const { id, command, args, env, input } = message.request;
  try {
    const child = Bun.spawn([command, ...args], {
      cwd: process.cwd(), env, windowsHide: true,
      stdin: input === undefined ? "ignore" : new TextEncoder().encode(input),
      stdout: "pipe", stderr: "pipe",
    });
    send({ type: "started", id, at: Date.now() });
    const read = async (stream: "stdout" | "stderr"): Promise<string> => {
      const decoder = new TextDecoder();
      let output = "";
      const append = (text: string) => {
        output += text;
        if (text) send({ type: "output", id, stream, text });
      };
      for await (const chunk of child[stream]) append(decoder.decode(chunk, { stream: true }));
      append(decoder.decode());
      return output;
    };
    // Attach rejection handlers immediately, while child.exited and reaping run.
    const output = Promise.all([read("stdout"), read("stderr")])
      .then(value => ({ value }), error => ({ error }));
    const code = await child.exited;
    await reap();
    const result = await output;
    if ("error" in result) throw result.error;
    const [stdout, stderr] = result.value;
    // Windows Job accounting and short-lived command helpers can lag child.exited.
    // Give them a bounded drain period before deciding a host has stray descendants.
    const deadline = Date.now() + 100;
    let remaining = hasDescendants();
    while (remaining && !closing && Date.now() < deadline) { await Bun.sleep(5); remaining = hasDescendants(); }
    if (!closing) send({ type: "result", id, retire: remaining, outcome: { result: { code, stdout, stderr, timedOut: false } } });
  } catch (error) {
    await reap();
    if (!closing) send({ type: "result", id, outcome: { error: String(error instanceof Error ? error.message : error) } });
  } finally { busy = false; }
}
let buffer = "";
process.stdin.setEncoding("utf8");
process.stdin.on("data", chunk => {
  buffer += String(chunk);
  for (let newline; (newline = buffer.indexOf("\n")) >= 0;) {
    const line = buffer.slice(0, newline);
    buffer = buffer.slice(newline + 1);
    try { void handle(JSON.parse(line) as ToHost).catch(stop); } catch { stop(); }
  }
});
send({ type: "ready", birth });
