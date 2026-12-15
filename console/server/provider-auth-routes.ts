// Interactive console routes bridging Pi's official ModelRuntime.login() / logout() helper (ops/config/provider-auth.ts).
// Keeps the console host free of npm imports. Prompt replies (including OAuth codes and API keys) are forwarded directly
// over stdin and never buffered, returned to the browser or written to audit logs.
import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { createInterface } from "node:readline";
import type { Readable, Writable } from "node:stream";
import type { WireAuthEvent, WireAuthPrompt } from "../../ops/config/provider-auth.ts";
import { readAuthSummary } from "../../ops/config/configuration-form.ts";
import { fields } from "../../ops/core/operations.ts";
import type { AuditLog } from "./audit.ts";
import { capture } from "./query.ts";
import { ApiProblem, redactText, type Route } from "./routes.ts";
import { localHost, runtimeCommand, type QueryHost } from "./runtime-query.ts";

const PROVIDER_ID = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;
const FORBIDDEN_KEYS = new Set(["__proto__", "constructor", "prototype"]);
const LOGIN_ID = /^auth-[a-f0-9]{32}$/;
const AUTH_TIMEOUT_MS = 5 * 60_000;
const QUICK_TIMEOUT_MS = 30_000;
const FINISHED_TTL_MS = 60_000;
const KEEPALIVE_MS = 10_000;
const MAX_ACTIVE_SESSIONS = 8;
const MAX_BUFFERED_FRAMES = 200;
const MAX_KEY_CHARS = 4096;
const MAX_REPLY_CHARS = 8192;

type AuthStreamFrame =
  | { type: "event"; event: WireAuthEvent }
  | { type: "prompt"; id: number; prompt: WireAuthPrompt }
  | { type: "prompt_cleared"; id: number }
  | { type: "done"; provider: string; authType: "oauth" | "api_key"; label: string; credentials?: Record<string, "api_key" | "oauth"> }
  | { type: "error"; message: string };

/** Minimal child-process handle returned by the auth helper launcher (injectable for tests). @internal */
export interface AuthHelperProcess {
  stdin: Writable;
  stdout: Readable;
  kill(signal?: NodeJS.Signals): void;
  onExit(listener: (code: number | null) => void): void;
}

type SpawnAuthHelper = (action: "login" | "logout", signal?: AbortSignal) => Promise<AuthHelperProcess>;

function defaultSpawner(project: string, host: QueryHost = localHost): SpawnAuthHelper {
  return async (action, signal) => {
    const target = await runtimeCommand(project, "provider-auth", action, signal, capture, host, { writablePiDir: true });
    const child = spawn(target.command, target.args, {
      env: target.env ? { ...process.env, ...target.env } : process.env,
      stdio: ["pipe", "pipe", "pipe"],
      windowsHide: true,
    });
    child.stderr.resume();
    child.stdin.on("error", () => {});
    let exitCode: number | null | undefined;
    const listeners = new Set<(code: number | null) => void>();
    const finish = (code: number | null) => {
      if (exitCode !== undefined) return;
      exitCode = code;
      for (const listener of listeners) listener(code);
      listeners.clear();
    };
    child.once("error", () => finish(1));
    child.once("close", code => finish(code));
    return {
      stdin: child.stdin,
      stdout: child.stdout,
      kill: sig => {
        try { child.kill(sig); } catch {}
        if (sig === "SIGKILL" && target.containerName) {
          const rm = spawn("docker", ["rm", "-f", target.containerName], { stdio: "ignore", windowsHide: true });
          rm.on("error", () => {});
          rm.unref();
        }
      },
      onExit: listener => {
        if (exitCode !== undefined) { listener(exitCode); return; }
        listeners.add(listener);
      },
    };
  };
}

function checkFields(params: Record<string, unknown>, allowed: string[]): void {
  try { fields(params, allowed); }
  catch (error) { throw new ApiProblem(400, "input", error instanceof Error ? error.message : "请求含有未允许的参数"); }
}

function providerId(value: unknown): string {
  if (typeof value !== "string" || !PROVIDER_ID.test(value) || FORBIDDEN_KEYS.has(value)) {
    throw new ApiProblem(400, "input", "服务商 ID 无效");
  }
  return value;
}

function writeLine(stream: Writable, payload: Record<string, unknown>): void {
  if (stream.destroyed || !stream.writable) return;
  try { stream.write(JSON.stringify(payload) + "\n"); } catch {}
}

function stopHelper(child: AuthHelperProcess, sendCancel: boolean): void {
  if (sendCancel) writeLine(child.stdin, { type: "cancel" });
  try { child.stdin.end(); } catch {}
  const timer = setTimeout(() => child.kill("SIGKILL"), 1500);
  timer.unref();
  child.onExit(() => clearTimeout(timer));
}

function parseFrame(line: string): Record<string, unknown> | null {
  try {
    const value = JSON.parse(line);
    return value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : null;
  } catch { return null; }
}

const safeMessage = (value: unknown, fallback: string) =>
  typeof value === "string" && value.trim() && value.length <= 400 && /[\u3400-\u9fff]/.test(value) ? value.trim() : fallback;

interface ActiveLogin {
  readonly id: string;
  readonly session: string;
  readonly provider: string;
  readonly authType: "oauth" | "api_key";
  readonly child: AuthHelperProcess;
  readonly buffer: AuthStreamFrame[];
  readonly listeners: Set<(frame: AuthStreamFrame) => void>;
  readonly timeout: ReturnType<typeof setTimeout>;
  done: boolean;
  cancelled: boolean;
  finishedAt?: number;
}

export class ProviderAuthSessions {
  readonly #sessions = new Map<string, ActiveLogin>();
  readonly #starting = new Map<string, symbol>();
  readonly #spawn: SpawnAuthHelper;
  #inFlight = 0;

  constructor(readonly project: string, readonly audit?: AuditLog, spawner?: SpawnAuthHelper, readonly now = Date.now) {
    this.#spawn = spawner ?? defaultSpawner(project);
  }

  #credentials(): Record<string, "api_key" | "oauth"> {
    try { return readAuthSummary(this.project); }
    catch (error) { throw new ApiProblem(409, "input", error instanceof Error ? error.message : "凭据状态无法读取"); }
  }

  #audit(action: "provider-auth-save" | "provider-auth-logout", session: string, provider: string, note?: string): void {
    this.audit?.write({ action, session, scope: `model-auth:${provider}`, mode: "default", ...(note ? { note } : {}) });
  }

  #prune(): void {
    const cutoff = this.now() - FINISHED_TTL_MS;
    for (const [id, entry] of this.#sessions) {
      if (entry.done && (entry.finishedAt ?? 0) <= cutoff) this.#sessions.delete(id);
    }
  }

  #emit(entry: ActiveLogin, frame: AuthStreamFrame): void {
    if (entry.done) return;
    if (frame.type === "done" || frame.type === "error") {
      entry.done = true;
      entry.finishedAt = this.now();
      clearTimeout(entry.timeout);
    }
    if (entry.buffer.length >= MAX_BUFFERED_FRAMES && !entry.done) {
      const progressIndex = entry.buffer.findIndex(item => item.type === "event" && item.event.type === "progress");
      if (progressIndex >= 0) entry.buffer.splice(progressIndex, 1);
    }
    if (entry.buffer.length < MAX_BUFFERED_FRAMES || entry.done) entry.buffer.push(frame);
    for (const listener of entry.listeners) listener(frame);
    if (entry.done) entry.listeners.clear();
  }

  #cancel(entry: ActiveLogin, message = "已取消登录"): void {
    if (entry.done) return;
    entry.cancelled = true;
    this.#emit(entry, { type: "error", message });
    stopHelper(entry.child, true);
  }

  #cancelProvider(provider: string, message: string): void {
    for (const existing of this.#sessions.values()) {
      if (!existing.done && existing.provider === provider) this.#cancel(existing, message);
    }
  }

  #owned(id: unknown, session: string): ActiveLogin {
    this.#prune();
    if (typeof id !== "string" || !LOGIN_ID.test(id)) throw new ApiProblem(400, "input", "登录会话编号无效");
    const entry = this.#sessions.get(id);
    if (!entry || entry.session !== session) throw new ApiProblem(404, "not-found", "登录会话不存在或已结束");
    return entry;
  }

  async #runOneShot(action: "login" | "logout", payload: Record<string, unknown>, signal: AbortSignal): Promise<Record<string, unknown>> {
    let child: AuthHelperProcess;
    try {
      child = await this.#spawn(action, signal);
    } catch (error) {
      if (signal.aborted) throw error;
      throw new ApiProblem(409, "input", safeMessage(
        error instanceof Error ? error.message : "",
        action === "logout" ? "无法启动凭据移除流程，请检查部署状态" : "无法启动凭据保存流程，请检查部署状态",
      ));
    }
    child.stdin.on("error", () => {});
    if (signal.aborted) {
      stopHelper(child, true);
      throw Object.assign(new Error("请求已取消"), { name: "AbortError" });
    }
    return await new Promise<Record<string, unknown>>((resolve, reject) => {
      let settled = false, exited = false, rlClosed = false, exitCode: number | null = null;
      let last: Record<string, unknown> | null = null;
      const rl = createInterface({ input: child.stdout, crlfDelay: Infinity });
      const finish = (error?: Error, result?: Record<string, unknown>) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        signal.removeEventListener("abort", onAbort);
        rl.close();
        if (error) reject(error); else resolve(result!);
      };
      const maybeSettle = () => {
        if (!exited || !rlClosed) return;
        if (exitCode === 0 && last) { finish(undefined, last); return; }
        const fallback = action === "logout" ? "移除凭据未完成，请检查目录权限后重试" : "保存凭据未完成，请检查服务商 ID 和目录权限后重试";
        finish(new ApiProblem(409, "input", safeMessage(last?.message, fallback)));
      };
      const onAbort = () => {
        stopHelper(child, true);
        finish(Object.assign(new Error("请求已取消"), { name: "AbortError" }));
      };
      const timer = setTimeout(() => {
        stopHelper(child, true);
        finish(new ApiProblem(504, "timeout", action === "logout" ? "移除凭据超时，请重试" : "保存凭据超时，请重试"));
      }, QUICK_TIMEOUT_MS);
      timer.unref();
      signal.addEventListener("abort", onAbort, { once: true });
      rl.on("line", line => { const frame = parseFrame(line); if (frame) last = frame; });
      rl.once("close", () => { rlClosed = true; maybeSettle(); });
      child.onExit(code => { exited = true; exitCode = code; maybeSettle(); });
      writeLine(child.stdin, payload);
      try { child.stdin.end(); } catch {}
    });
  }

  async #startInteractive(session: string, provider: string, authType: "oauth" | "api_key", signal: AbortSignal): Promise<{ status: "pending"; id: string; provider: string; authType: "oauth" | "api_key" }> {
    this.#prune();
    const otherActive = [...this.#sessions.values()].filter(item => !item.done && item.session !== session).length;
    if (otherActive + this.#inFlight >= MAX_ACTIVE_SESSIONS) throw new ApiProblem(429, "busy", "当前正在进行的登录会话过多，请稍后重试");
    this.#audit("provider-auth-save", session, provider, authType);
    for (const existing of this.#sessions.values()) {
      if (!existing.done && (existing.session === session || existing.provider === provider)) {
        this.#cancel(existing, "已开始新的登录会话");
      }
    }
    const token = Symbol();
    this.#starting.set(session, token);
    this.#inFlight++;
    let child: AuthHelperProcess;
    let entry: ActiveLogin;
    const id = "auth-" + randomUUID().replaceAll("-", "");
    try {
      try {
        child = await this.#spawn("login", signal);
      } catch (error) {
        if (signal.aborted) throw error;
        throw new ApiProblem(409, "input", safeMessage(error instanceof Error ? error.message : "", "无法启动官方登录流程，请检查部署状态"));
      }
      child.stdin.on("error", () => {});
      if (signal.aborted) {
        stopHelper(child, true);
        throw Object.assign(new Error("请求已取消"), { name: "AbortError" });
      }
      if (this.#starting.get(session) !== token) {
        stopHelper(child, true);
        throw new ApiProblem(409, "input", "已开始新的登录会话");
      }
      entry = {
        id, session, provider, authType, child, buffer: [], listeners: new Set(), done: false, cancelled: false,
        timeout: setTimeout(() => this.#cancel(entry, "登录等待已超时，请重新发起"), AUTH_TIMEOUT_MS),
      };
      entry.timeout.unref();
      this.#cancelProvider(provider, "已开始新的登录会话");
      this.#starting.delete(session);
      this.#sessions.set(id, entry);
    } finally {
      this.#inFlight--;
      if (this.#starting.get(session) === token) this.#starting.delete(session);
    }
    const rl = createInterface({ input: child.stdout, crlfDelay: Infinity });
    let exited = false, rlClosed = false;
    const maybeFail = () => {
      if (!exited || !rlClosed || entry.done) return;
      this.#emit(entry, { type: "error", message: entry.cancelled ? "已取消登录" : "登录进程已退出，请重新发起" });
    };
    rl.on("line", line => {
      if (entry.done) return;
      const frame = parseFrame(line);
      if (!frame) return;
      if (frame.type === "event" && frame.event && typeof frame.event === "object") {
        this.#emit(entry, { type: "event", event: frame.event as WireAuthEvent });
      } else if (frame.type === "prompt" && typeof frame.id === "number" && frame.prompt && typeof frame.prompt === "object") {
        this.#emit(entry, { type: "prompt", id: frame.id, prompt: frame.prompt as WireAuthPrompt });
      } else if (frame.type === "prompt_cleared" && typeof frame.id === "number") {
        this.#emit(entry, { type: "prompt_cleared", id: frame.id });
      } else if (frame.type === "done") {
        let credentials: Record<string, "api_key" | "oauth"> | undefined;
        try { credentials = readAuthSummary(this.project); } catch { credentials = undefined; }
        const rawLabel = typeof frame.label === "string" && frame.label.trim() ? frame.label.trim() : "登录成功";
        const label = redactText(rawLabel).slice(0, 256) || "登录成功";
        this.#emit(entry, { type: "done", provider, authType, label, ...(credentials ? { credentials } : {}) });
        rl.close();
        stopHelper(child, false);
      } else if (frame.type === "error") {
        this.#emit(entry, { type: "error", message: safeMessage(frame.message, "登录未完成，请重试") });
        rl.close();
        stopHelper(child, false);
      }
    });
    rl.once("close", () => { rlClosed = true; maybeFail(); });
    child.onExit(() => { exited = true; maybeFail(); });
    writeLine(child.stdin, { version: 1, provider, type: authType });
    return { status: "pending", id, provider, authType };
  }

  #events(entry: ActiveLogin, signal: AbortSignal, sessionAlive?: () => boolean): Response {
    const encoder = new TextEncoder();
    const encode = (frame: AuthStreamFrame) => encoder.encode(`event: auth\ndata: ${JSON.stringify(frame)}\n\n`);
    let cleanup = () => {};
    const stream = new ReadableStream<Uint8Array>({
      start(controller) {
        let closed = false;
        const close = () => {
          if (closed) return;
          closed = true;
          cleanup();
          try { controller.close(); } catch {}
        };
        const push = (frame: AuthStreamFrame) => {
          if (closed) return;
          try { controller.enqueue(encode(frame)); } catch { close(); return; }
          if (frame.type === "done" || frame.type === "error") close();
        };
        if (signal.aborted || (sessionAlive && !sessionAlive())) { close(); return; }
        for (const frame of entry.buffer) { push(frame); if (closed) return; }
        if (entry.done) { close(); return; }
        entry.listeners.add(push);
        const timer = setInterval(() => {
          if (sessionAlive && !sessionAlive()) { close(); return; }
          try { controller.enqueue(encoder.encode(": ping\n\n")); } catch { close(); }
        }, KEEPALIVE_MS);
        timer.unref();
        const onAbort = () => close();
        signal.addEventListener("abort", onAbort, { once: true });
        cleanup = () => {
          clearInterval(timer);
          signal.removeEventListener("abort", onAbort);
          entry.listeners.delete(push);
        };
      },
      cancel() { cleanup(); },
    });
    return new Response(stream, { headers: { "Content-Type": "text/event-stream; charset=utf-8", "Cache-Control": "no-store", "X-Accel-Buffering": "no" } });
  }

  routes(): Record<string, Route> {
    return {
      "GET /api/configuration/auth": {
        run: async () => ({ credentials: this.#credentials() }),
      },
      "POST /api/configuration/auth/start": {
        slow: true,
        run: async ({ body, session, signal }) => {
          const params = body && typeof body === "object" && !Array.isArray(body) ? body as Record<string, unknown> : null;
          if (!params) throw new ApiProblem(400, "input", "登录请求应为对象");
          checkFields(params, ["provider", "type", "key"]);
          const provider = providerId(params.provider);
          const type = params.type;
          if (type !== "oauth" && type !== "api_key") throw new ApiProblem(400, "input", "登录方式应为 oauth 或 api_key");
          if (params.key !== undefined) {
            if (type !== "api_key" || typeof params.key !== "string") throw new ApiProblem(400, "input", "API 密钥参数无效");
            const trimmed = params.key.trim();
            if (!trimmed || trimmed.length > MAX_KEY_CHARS || /[\x00-\x1f\x7f]/.test(trimmed)) {
              throw new ApiProblem(400, "input", "API 密钥应为非空文本，且不能含控制字符");
            }
            this.#audit("provider-auth-save", session.label, provider, "api_key");
            this.#cancelProvider(provider, "已改为保存 API 密钥");
            const result = await this.#runOneShot("login", { version: 1, provider, type: "api_key", key: trimmed }, signal);
            if (result.type !== "done") throw new ApiProblem(409, "input", safeMessage(result.message, "保存凭据未完成"));
            const label = redactText(safeMessage(result.label, "API 密钥已保存")).slice(0, 256) || "API 密钥已保存";
            return { status: "done", provider, authType: "api_key", label, credentials: this.#credentials() };
          }
          return this.#startInteractive(session.label, provider, type, signal);
        },
      },
      "GET /api/configuration/auth/:id/events": {
        slow: 330,
        run: async ({ params, session, signal, sessionAlive }) => this.#events(this.#owned(params?.id, session.label), signal, sessionAlive),
      },
      "POST /api/configuration/auth/respond": {
        run: async ({ body, session }) => {
          const params = body && typeof body === "object" && !Array.isArray(body) ? body as Record<string, unknown> : null;
          if (!params) throw new ApiProblem(400, "input", "认证应答应为对象");
          checkFields(params, ["id", "promptId", "value", "cancel"]);
          const entry = this.#owned(params.id, session.label);
          if (params.cancel === true) { this.#cancel(entry); return { ok: true }; }
          if (entry.done) throw new ApiProblem(409, "input", "登录会话已结束");
          const promptId = params.promptId, value = params.value;
          if (typeof promptId !== "number" || !Number.isSafeInteger(promptId) || promptId <= 0 || typeof value !== "string"
            || value.length > MAX_REPLY_CHARS || /[\x00\r\n]/.test(value)) {
            throw new ApiProblem(400, "input", "输入内容无效或包含换行");
          }
          writeLine(entry.child.stdin, { type: "response", id: promptId, value });
          return { ok: true };
        },
      },
      "POST /api/configuration/auth/logout": {
        slow: true,
        run: async ({ body, session, signal }) => {
          const params = body && typeof body === "object" && !Array.isArray(body) ? body as Record<string, unknown> : null;
          if (!params) throw new ApiProblem(400, "input", "退出登录请求应为对象");
          checkFields(params, ["provider"]);
          const provider = providerId(params.provider);
          this.#audit("provider-auth-logout", session.label, provider);
          this.#cancelProvider(provider, "已退出该服务商登录");
          const result = await this.#runOneShot("logout", { version: 1, provider }, signal);
          if (result.protocol !== "mixin-provider-auth" || result.version !== 1 || result.ok !== true) {
            throw new ApiProblem(409, "input", "移除凭据未完成，请重试");
          }
          return { ok: true, credentials: this.#credentials() };
        },
      },
    };
  }

  end(session: string): void {
    this.#starting.delete(session);
    for (const [id, entry] of this.#sessions) {
      if (entry.session !== session) continue;
      this.#cancel(entry, "控制台登录已结束");
      this.#sessions.delete(id);
    }
  }

  endAll(reason = "控制台已退出"): void {
    this.#starting.clear();
    for (const entry of this.#sessions.values()) this.#cancel(entry, reason);
    this.#sessions.clear();
  }
}
