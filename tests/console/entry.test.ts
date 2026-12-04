// bun run console as a real process, from a copy of the sources (no node_modules, no data, no .env).
import { expect, test } from "bun:test";
import { cp, mkdir, readdir, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { tempFixture } from "../helpers/temp.ts";
import { prepareConsoleDir } from "../../ops/core/console-state.ts";

const project = resolve(import.meta.dir, "../..");

/** A port that was free a moment ago. */
async function freePort(): Promise<number> {
  const probe = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: () => new Response() });
  const port = probe.port!;
  await probe.stop(true);
  return port;
}

test("绑定端口后保存端口失败：关闭端口、不打印登录链接、不留实例记录、以非零状态退出", async () => {
  const fixture = await tempFixture("console-entry-");
  try {
    await Promise.all(["console", "ops", "scripts", "src", "package.json"].map(name => cp(join(project, name), join(fixture.root, name), { recursive: true })));
    // A directory where the port file goes: the port is saved only after the bind succeeded, so this fails after it.
    // Apply the same initial security descriptor as a real startup (0700 / protected Windows DACL).
    prepareConsoleDir(join(fixture.root, ".console"));
    await mkdir(join(fixture.root, ".console", "port"));
    const port = await freePort();
    const child = Bun.spawn([process.execPath, join(fixture.root, "console/server/start.ts"), "--port", String(port), "--no-open"], {
      cwd: fixture.root, stdin: "ignore", stdout: "pipe", stderr: "pipe", windowsHide: true, env: { ...process.env, BOT_PORT: "1011" },
    });
    const [stdout, stderr] = [new Response(child.stdout).text(), new Response(child.stderr).text()];
    // Before the fix the listener kept the process alive and serving: it never exited on its own.
    let watchdog: ReturnType<typeof setTimeout> | undefined;
    const code = await Promise.race([
      child.exited,
      new Promise<"still running">(resolve => { watchdog = setTimeout(() => resolve("still running"), 30_000); }),
    ]).finally(() => clearTimeout(watchdog));
    if (code === "still running") { child.kill(); await child.exited; }
    expect(code, await stderr).toBe(1);
    expect(await stderr).toContain(`控制台未能完成启动，已关闭端口 ${port}`);
    expect(await stdout).not.toContain("#login=");
    // Runtime/tasks are prepared before binding; no instance record or temporary files survive the failed startup.
    expect((await readdir(join(fixture.root, ".console"))).sort()).toEqual(process.platform === "win32"
      ? ["config-drafts", "owner.json", "port", "runtime", "tasks", "uploads"] : ["config-drafts", "port", "runtime", "tasks", "uploads"]);
    const rebind = Bun.serve({ hostname: "127.0.0.1", port, fetch: () => new Response() });
    await rebind.stop(true);
  } finally { await fixture.cleanup(); }
}, 60_000);

test("真实控制台进程固定页面和后端：替换源文件后继续显示任务，拒绝旧适配器与管理写入", async () => {
  const fixture = await tempFixture("console-replaced-");
  let child: ReturnType<typeof Bun.spawn> | undefined;
  try {
    await Promise.all(["console", "ops", "scripts", "src", "package.json"].map(name => cp(join(project, name), join(fixture.root, name), { recursive: true })));
    const port = await freePort(), origin = "http://127.0.0.1:" + port;
    child = Bun.spawn([process.execPath, "--no-env-file", join(fixture.root, "console/server/start.ts"), "--port", String(port), "--no-open"], {
      cwd: fixture.root, stdin: "ignore", stdout: "pipe", stderr: "pipe", windowsHide: true, env: { ...process.env, BOT_PORT: "1011" },
    });
    const errors = new Response(child.stderr as ReadableStream<Uint8Array>).text(), reader = (child.stdout as ReadableStream<Uint8Array>).getReader();
    let log = "", token: string | undefined, timer: ReturnType<typeof setTimeout> | undefined;
    try {
      await Promise.race([(async () => {
        for (;;) {
          const chunk = await reader.read(); if (chunk.done) throw new Error("控制台在登录前退出：" + await errors);
          log += new TextDecoder().decode(chunk.value); token = /#login=([A-Za-z0-9_-]{43})/.exec(log)?.[1]; if (token) break;
        }
      })(), new Promise<never>((_, reject) => { timer = setTimeout(() => reject(new Error("控制台没有就绪")), 20000); })]);
    } finally { clearTimeout(timer); reader.releaseLock(); }
    const headers = { Origin: origin, "X-Console-Request": "1", "Content-Type": "application/json" };
    const login = await fetch(origin + "/api/session/exchange", { method: "POST", headers, body: JSON.stringify({ token }) });
    expect(login.status).toBe(200);
    const cookie = login.headers.get("set-cookie")!.split(";")[0]!, page = await (await fetch(origin)).text();
    const call = (path: string, body?: unknown) => fetch(origin + path, { headers: { ...headers, cookie }, method: body === undefined ? "GET" : "POST", body: body === undefined ? undefined : JSON.stringify(body) });
    expect(await (await call("/api/runtime")).json()).toEqual({ current: true });
    await writeFile(join(fixture.root, "src/core/version.ts"), "/* synthetic code replacement */");
    expect(await (await call("/api/runtime")).json()).toEqual({ current: false });
    expect(await (await fetch(origin)).text()).toBe(page);
    expect((await call("/api/overview")).status).toBe(409);
    expect((await call("/api/plans", { operation: "stop", params: {} })).status).toBe(409);
    expect(await (await call("/api/tasks")).json()).toEqual({ tasks: [] });
    expect((await call("/api/session")).status).toBe(200);
  } finally {
    if (child) { child.kill(); await child.exited; }
    await fixture.cleanup();
  }
}, 45_000);

test.each([false, true])("终端 Enter 换发登录链接并沿用启动时的浏览器规则（no-open=%s）", async noOpen => {
  const fixture = await tempFixture("console-enter-");
  let child: ReturnType<typeof Bun.spawn> | undefined;
  try {
    await Promise.all(["console", "ops", "scripts", "src", "package.json"].map(name => cp(join(project, name), join(fixture.root, name), { recursive: true })));
    // Only the browser launcher is replaced. The real entry, readline handler and login exchange run in the child.
    await writeFile(join(fixture.root, "console/server/open.ts"), `
      export async function openBrowser(url: string) { console.log("TEST_BROWSER_OPEN " + url); }
      export function sshForwardHint() { return { command: "fixture-forward", guessed: false }; }
    `);
    await writeFile(join(fixture.root, "terminal.ts"), `
      Object.defineProperty(process.stdin, "isTTY", { value: true });
      await import("./console/server/start.ts");
    `);
    const port = await freePort(), origin = `http://127.0.0.1:${port}`;
    child = Bun.spawn([process.execPath, "--no-env-file", join(fixture.root, "terminal.ts"), "--port", String(port), ...(noOpen ? ["--no-open"] : [])], {
      cwd: fixture.root, stdin: "pipe", stdout: "pipe", stderr: "pipe", windowsHide: true, env: { ...process.env, BOT_PORT: "1011", SSH_CONNECTION: "" },
    });
    let output = "";
    const errors = new Response(child.stderr as ReadableStream<Uint8Array>).text();
    const reading = (async () => {
      const reader = (child!.stdout as ReadableStream<Uint8Array>).getReader(), decoder = new TextDecoder();
      try { for (;;) { const chunk = await reader.read(); if (chunk.done) break; output += decoder.decode(chunk.value, { stream: true }); } }
      finally { reader.releaseLock(); }
    })();
    const until = async (check: () => boolean) => {
      const deadline = Date.now() + 20_000;
      while (!check() && Date.now() < deadline && child!.exitCode === null) await Bun.sleep(20);
      expect(check(), child!.exitCode === null ? "终端没有按时输出" : await errors).toBe(true);
    };
    await until(() => output.includes("按 Enter"));
    const first = /登录链接\s+(http:\/\/[^\s]+)/.exec(output)![1]!;
    (child.stdin as import("bun").FileSink).write("\n");
    await (child.stdin as import("bun").FileSink).flush();
    await until(() => output.includes("新登录链接"));
    const next = /新登录链接\s+(http:\/\/[^\s]+)/.exec(output)![1]!;
    expect(next).not.toBe(first);
    const autoOpen = !noOpen && process.platform === "win32";
    if (autoOpen) await until(() => output.includes(`TEST_BROWSER_OPEN ${next}`));
    expect(output.split("\n").filter(line => line.startsWith("TEST_BROWSER_OPEN ")).map(line => line.trim().slice("TEST_BROWSER_OPEN ".length)))
      .toEqual(autoOpen ? [first, next] : []);
    const exchange = (url: string) => fetch(origin + "/api/session/exchange", { method: "POST",
      headers: { Origin: origin, "X-Console-Request": "1", "Content-Type": "application/json" }, body: JSON.stringify({ token: new URL(url).hash.slice("#login=".length) }) });
    expect((await exchange(first)).status).toBe(401); expect((await exchange(next)).status).toBe(200);
    child.kill(); await child.exited; await reading;
  } finally { if (child && child.exitCode === null) { child.kill(); await child.exited; } await fixture.cleanup(); }
}, 60_000);
