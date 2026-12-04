// Live conversation reads through the running bot's local admin port (src/server/http-app.ts `/_admin/read`). The bot's
// admin token stays in this process: it is read from the bot's instance record for each request and never reaches the
// page, a URL, an error message, a log line or the audit. Before the first request to an instance, and again every few
// seconds, /health must name the recorded instance, so a restarted bot or another program on the port is never trusted.
import { readFile } from "node:fs/promises";
import { matchesInstance } from "../../src/core/health.ts";
import type { ReadOp } from "../../src/durable/read/protocol.ts";
import type { OperatorAttachment } from "../../src/contracts/takeover-upload.ts";

/** The bot is not running, is stopping, or is not the recorded instance. */
export class BotOffline extends Error { override name = "BotOffline"; }

/** The bot answered with a refusal; `code` is the bot's error name (SpaceChanged, ReadBusy, ReadLimit…). */
export class BotReadError extends Error {
  override name = "BotReadError";
  constructor(message: string, readonly status: number, readonly code: string) { super(message); }
}

export interface BotReader {
  read<T>(op: ReadOp, signal?: AbortSignal): Promise<T>;
}

/** What the operator's message came to (src/durable/takeover.ts SayResult). */
export type { SayResult } from "../../src/durable/takeover.ts";
import type { SayResult } from "../../src/durable/takeover.ts";

/** Taking a conversation over (the bot's `/_admin/conversation/*`): a refusal is a BotReadError with the code TakeoverRefused. */
export interface BotTakeover {
  stop(member: { space: string; phone: string }): Promise<void>;
  say(member: { space: string; phone: string }, text: string, attachment?: OperatorAttachment): Promise<SayResult>;
}

/** A stop waits for the member's run and its tools to end (the bot allows 120 s). */
const TAKEOVER_MS = 130_000;

type Instance = { port: number; token: string; instanceId: string; pid: number; startedAt: number };

export interface BotLinkOptions {
  /** The bot's `data/state/instance.json`. */
  instanceFile: string;
  /** Requests in flight at once; the bot's read channel takes four, one stays free for others. */
  concurrency?: number;
  /** How long a /health check stays good for the same instance. */
  verifyMs?: number;
  /** Per request; above the bot's own read deadline (20 s) so its answer arrives first. */
  timeoutMs?: number;
  now?: () => number;
}

const signalWith = (timeoutMs: number, signal?: AbortSignal) =>
  signal ? AbortSignal.any([signal, AbortSignal.timeout(timeoutMs)]) : AbortSignal.timeout(timeoutMs);

export class BotLink implements BotReader, BotTakeover {
  readonly #options: Required<BotLinkOptions>;
  #verified: { key: string; at: number } | undefined;
  #active = 0;
  readonly #waiting: (() => void)[] = [];

  constructor(options: BotLinkOptions) {
    this.#options = { concurrency: 3, verifyMs: 10_000, timeoutMs: 30_000, now: Date.now, ...options };
  }

  async read<T>(op: ReadOp, signal?: AbortSignal): Promise<T> {
    await this.#acquire(signal);
    try {
      // A bare 404 (not the route's own JSON answer, which uses 404 for a missing space) means the token no longer
      // matches: the bot restarted between reading its record and the request.
      for (let attempt = 0; ; attempt++) {
        const instance = await this.#verify(signal);
        const response = await this.#post(instance, "/_admin/read", op, this.#options.timeoutMs, signal);
        const body = response.body as { status?: unknown; result?: unknown; code?: unknown; message?: unknown } | null;
        const refused = response.status === 404 && body?.status !== "error";
        if (refused && attempt === 0) { this.#verified = undefined; continue; }
        if (refused) throw new BotOffline("机器人拒绝了读取请求（实例口令不符），它可能刚刚重启，请稍后重试");
        if (response.status === 200 && body?.status === "ok") return body.result as T;
        throw new BotReadError(typeof body?.message === "string" ? body.message : `机器人读取失败（HTTP ${response.status}）`, response.status,
          typeof body?.code === "string" ? body.code : "unknown");
      }
    } finally {
      this.#release();
    }
  }

  stop(member: { space: string; phone: string }): Promise<void> {
    return this.#takeover("stop", member).then(() => {});
  }

  async say(member: { space: string; phone: string }, text: string, attachment?: OperatorAttachment): Promise<SayResult> {
    let payload: Record<string, unknown> | FormData = { ...member, text };
    if (attachment) { payload = new FormData(); payload.set("message", JSON.stringify({ ...member, text, kind: attachment.kind })); payload.set("file", attachment.file, attachment.file.name); }
    const body = await this.#takeover(attachment ? "attachment" : "say", payload);
    return { sent: body.sent as SayResult["sent"], recorded: body.recorded === true, ...(body.segments ? { segments: body.segments as { sent: number; total: number } } : {}),
      ...(body.attachment ? { attachment: body.attachment as SayResult["attachment"] } : {}) };
  }

  /**
   * Not counted against the read slots (a stop may wait long), and never repeated: after a refused token the operator
   * sends again. The page going away does not end it either, so the stop and the message stay one step.
   */
  async #takeover(name: "stop" | "say" | "attachment", body: Record<string, unknown> | FormData): Promise<Record<string, unknown>> {
    const instance = await this.#verify();
    const response = await this.#post(instance, `/_admin/conversation/${name}`, body, name === "attachment" ? 310_000 : TAKEOVER_MS);
    const reply = response.body as Record<string, unknown> | null;
    if (response.status === 200 && reply?.status === "ok") return reply;
    if (response.status === 404 && reply?.status !== "error") {
      this.#verified = undefined;
      throw new BotOffline("机器人拒绝了请求（实例口令不符，或运行中的版本还不支持接管），它可能刚刚重启，请稍后重试");
    }
    throw new BotReadError(typeof reply?.message === "string" ? reply.message : `机器人没有完成这次操作（HTTP ${response.status}）`, response.status,
      typeof reply?.code === "string" ? reply.code : "unknown");
  }

  async #instance(): Promise<Instance> {
    let text: string;
    try { text = await readFile(this.#options.instanceFile, "utf8"); }
    catch { throw new BotOffline("机器人未运行（没有服务实例记录）"); }
    try {
      const value = JSON.parse(text) as Partial<Instance>;
      if (Number.isSafeInteger(value.port) && typeof value.token === "string" && value.token.length >= 16 && typeof value.instanceId === "string"
        && Number.isSafeInteger(value.pid) && Number.isFinite(value.startedAt)) return value as Instance;
    } catch {}
    throw new BotOffline("机器人的服务实例记录无法识别");
  }

  async #verify(signal?: AbortSignal): Promise<Instance> {
    const instance = await this.#instance();
    const key = `${instance.instanceId}:${instance.port}:${instance.pid}:${instance.startedAt}:${instance.token}`;
    const now = this.#options.now();
    if (this.#verified?.key === key && now - this.#verified.at < this.#options.verifyMs) return instance;
    this.#verified = undefined;
    let body: Record<string, unknown> | undefined;
    try {
      const response = await fetch(`http://127.0.0.1:${instance.port}/health`, { signal: signalWith(3_000, signal), redirect: "error" });
      body = await response.json() as Record<string, unknown>;
    } catch {
      signal?.throwIfAborted();
      throw new BotOffline("机器人未运行（本机端口没有应答）");
    }
    if (!matchesInstance(body, instance, instance.port)) throw new BotOffline("本机端口上的服务不是记录中的机器人实例，机器人可能未运行或正在重启");
    if (body.status !== "ready") throw new BotOffline("机器人正在停止");
    if (body.verificationOnly === true) throw new BotOffline("运行中的是不连接平台的验证实例，不提供会话读取");
    this.#verified = { key, at: now };
    return instance;
  }

  async #post(instance: Instance, path: string, body: unknown, timeoutMs: number, signal?: AbortSignal): Promise<{ status: number; body: unknown }> {
    try {
      const response = await fetch(`http://127.0.0.1:${instance.port}${path}`, {
        method: "POST", headers: { Authorization: `Bearer ${instance.token}`, ...(body instanceof FormData ? {} : { "Content-Type": "application/json" }) },
        body: body instanceof FormData ? body : JSON.stringify(body), signal: signalWith(timeoutMs, signal), redirect: "error",
      });
      const text = await response.text();
      let parsed: unknown = null;
      try { parsed = JSON.parse(text); } catch { parsed = null; }
      return { status: response.status, body: parsed };
    } catch (error) {
      signal?.throwIfAborted();
      this.#verified = undefined;
      if ((error as Error).name === "TimeoutError") throw new BotReadError(`机器人 ${Math.round(timeoutMs / 1000)} 秒内没有答复`, 504, "TimeoutError");
      throw new BotOffline("机器人没有应答，它可能已经停止");
    }
  }

  #acquire(signal?: AbortSignal): Promise<void> {
    signal?.throwIfAborted();
    if (this.#active < this.#options.concurrency) { this.#active++; return Promise.resolve(); }
    return new Promise((resolve, reject) => {
      const start = () => { signal?.removeEventListener("abort", abort); this.#active++; resolve(); };
      const abort = () => {
        const index = this.#waiting.indexOf(start);
        if (index >= 0) this.#waiting.splice(index, 1);
        reject(signal!.reason);
      };
      this.#waiting.push(start);
      signal?.addEventListener("abort", abort, { once: true });
    });
  }

  #release(): void {
    this.#active--;
    this.#waiting.shift()?.();
  }
}
