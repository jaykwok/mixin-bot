// 事件 Stream：一个应用同时只有一条服务连接。应答 stream.validate，消息事件同步交给回调，断线指数退避重连。
import { log } from "../../core/log.ts";
import type { PlatformClient } from "./client.ts";

/** 帧解析后的事件；`sentAt` 来自 X-CTQ-Timestamp（毫秒），缺失或无效时为 undefined。 */
export interface StreamEvent {
  readonly payload: Record<string, unknown>;
  readonly sentAt: number | undefined;
  readonly receivedAt: number;
}

export interface StreamStatus {
  readonly connected: boolean;
  /** 当前连接建立时间。 */
  readonly connectedAt?: number;
  /** 最近一次断开（或连接失败）的时间与原因。 */
  readonly lastDisconnect?: { readonly at: number; readonly reason: string };
  /** 从启动到现在断开后重新连上的次数。 */
  readonly reconnects: number;
  /** 当前断开开始的时间；连接正常时为 undefined。 */
  readonly disconnectedSince?: number;
  /** Set from the first disconnect (or the start) until a connection has stayed open for `stableAfterMs`. */
  readonly unstableSince?: number;
  readonly lastEventAt?: number;
}

export interface StreamOptions {
  /** 同步处理消息事件。抛错只记日志，不影响连接。 */
  readonly onEvent: (event: StreamEvent) => void;
  readonly initialBackoffMs?: number;
  readonly maxBackoffMs?: number;
  /** 断开超过这个时长写告警日志。 */
  readonly warnAfterMs?: number;
  /** 存活检查：每隔这么久发一次 ping。 */
  readonly pingIntervalMs?: number;
  /** A connection open this long is stable: only then does the backoff start over. */
  readonly stableAfterMs?: number;
}

const DEFAULT_WARN_AFTER_MS = 60_000;
const DEFAULT_PING_INTERVAL_MS = 30_000;
const DEFAULT_STABLE_AFTER_MS = 30_000;
const NOT_CONNECTED = "尚未连接";

export class StreamConnection {
  #socket: WebSocket | undefined;
  #stopped = true;
  #attempts = 0;
  #timer: ReturnType<typeof setTimeout> | undefined;
  #warnTimer: ReturnType<typeof setTimeout> | undefined;
  #stableTimer: ReturnType<typeof setTimeout> | undefined;
  #everConnected = false;
  #forceToken = false;
  #lastToken: string | undefined;
  #status: { connected: boolean; connectedAt?: number; lastDisconnect?: { at: number; reason: string }; reconnects: number;
    disconnectedSince?: number; unstableSince?: number; lastEventAt?: number } = { connected: false, reconnects: 0 };
  readonly #initialBackoff: number;
  readonly #maxBackoff: number;
  readonly #warnAfter: number;
  readonly #pingInterval: number;
  readonly #stableAfter: number;
  #closed: Promise<void> = Promise.resolve();

  constructor(private readonly client: PlatformClient, private readonly options: StreamOptions) {
    this.#initialBackoff = options.initialBackoffMs ?? 1000;
    this.#maxBackoff = options.maxBackoffMs ?? 60_000;
    this.#warnAfter = options.warnAfterMs ?? DEFAULT_WARN_AFTER_MS;
    this.#pingInterval = options.pingIntervalMs ?? DEFAULT_PING_INTERVAL_MS;
    this.#stableAfter = options.stableAfterMs ?? DEFAULT_STABLE_AFTER_MS;
  }

  status(): StreamStatus { return { ...this.#status }; }

  start(): void {
    if (!this.#stopped) return;
    this.#stopped = false;
    this.#markDisconnected(NOT_CONNECTED);
    void this.#connect();
  }

  /** 关闭连接并停止重连；返回时套接字已关闭。 */
  async stop(): Promise<void> {
    this.#stopped = true;
    clearTimeout(this.#timer);
    clearTimeout(this.#warnTimer);
    clearTimeout(this.#stableTimer);
    const socket = this.#socket;
    this.#socket = undefined;
    if (socket && socket.readyState !== WebSocket.CLOSED) {
      socket.close(1000, "service stopping");
      // 半开连接收不到对端的关闭帧，关闭握手等不完。
      const force = setTimeout(() => socket.terminate(), 2000);
      await this.#closed;
      clearTimeout(force);
    }
    this.#status = { ...this.#status, connected: false };
  }

  #markDisconnected(reason: string): void {
    const now = this.client.now();
    this.#status = { ...this.#status, connected: false, connectedAt: undefined, lastDisconnect: { at: now, reason },
      disconnectedSince: this.#status.disconnectedSince ?? now, unstableSince: this.#status.unstableSince ?? now };
    clearTimeout(this.#stableTimer);
    if (this.#warnTimer === undefined && !this.#stopped) {
      this.#warnTimer = setTimeout(() => {
        this.#warnTimer = undefined;
        // Still without a stable connection: disconnected, or connected for the moment between two drops.
        if (this.#status.unstableSince === undefined || this.#stopped) return;
        const seconds = Math.round(this.#warnAfter / 1000), reason = this.#status.lastDisconnect?.reason ?? "未知原因";
        log.warn(this.#status.connected ? `Stream 连上后反复断开已超过 ${seconds} 秒：${reason}；同一个应用只能有一条连接，请确认没有另一个实例在使用它`
          : `Stream 已断开超过 ${seconds} 秒：${reason}`);
      }, this.#warnAfter);
      this.#warnTimer.unref?.();
    }
  }

  async #connect(): Promise<void> {
    if (this.#stopped) return;
    let token: string;
    try {
      // 上次连接未建立就断开时，作废上次用过的 token 再换新 token。
      if (this.#forceToken && this.#lastToken !== undefined) {
        this.client.appToken.invalidate(this.#lastToken);
        this.#lastToken = undefined;
      }
      token = await this.client.appToken.get(this.client.closingSignal);
      this.#lastToken = token;
    } catch (error) {
      if (this.#stopped) return;
      // The client's own errors already say what failed ("换取 token 失败：HTTP 401", "换取 token：连接失败").
      const reason = error instanceof Error ? error.message : String(error);
      this.#markDisconnected(reason.startsWith("换取 token") ? reason : `换取 token 失败：${reason}`);
      this.#schedule();
      return;
    }
    if (this.#stopped) return;
    let opened = false;
    // 半开连接（例如 NAT 超时回收）不会触发 close：定时 ping，连续一个周期既没有 pong 也没有任何帧就断开重连。
    // 只在本连接回过 pong 之后才执行，不回 pong 的服务端不会因此被反复重连。
    let answersPing = false, quiet = false;
    let pinger: ReturnType<typeof setInterval> | undefined;
    let resolveClosed!: () => void;
    this.#closed = new Promise(resolve => { resolveClosed = resolve; });
    // Bun 的 WebSocket 构造参数支持 headers 扩展。
    const socket = new WebSocket(this.client.endpoints.stream, { headers: { Authorization: `Bearer ${token}` } } as unknown as string[]);
    this.#socket = socket;
    socket.addEventListener("open", () => {
      if (this.#socket !== socket) return;
      opened = true;
      this.#forceToken = false;
      // The backoff and the disconnect warning start over only once the connection has stayed open: a connection that
      // opens and is dropped at once (another instance holds the application's one connection) keeps backing off.
      clearTimeout(this.#stableTimer);
      this.#stableTimer = setTimeout(() => {
        if (this.#socket !== socket || this.#stopped) return;
        this.#attempts = 0;
        clearTimeout(this.#warnTimer);
        this.#warnTimer = undefined;
        this.#status = { ...this.#status, unstableSince: undefined };
      }, this.#stableAfter);
      this.#stableTimer.unref?.();
      const now = this.client.now();
      const downFor = this.#status.disconnectedSince === undefined ? 0 : now - this.#status.disconnectedSince;
      if (this.#everConnected) this.#status.reconnects++;
      this.#everConnected = true;
      // start() records "not connected yet" so the warning has a reason; once connected that was never a disconnect.
      const lastDisconnect = this.#status.lastDisconnect?.reason === NOT_CONNECTED ? undefined : this.#status.lastDisconnect;
      this.#status = { ...this.#status, connected: true, connectedAt: now, disconnectedSince: undefined, lastDisconnect };
      log.info(`Stream 已连接${downFor >= 1000 ? `（断开 ${Math.round(downFor / 1000)} 秒后恢复）` : ""}`);
      pinger = setInterval(() => {
        if (this.#socket !== socket) { clearInterval(pinger); return; }
        if (quiet && answersPing) {
          clearInterval(pinger);
          log.warn(`Stream ${Math.round(this.#pingInterval / 1000)} 秒没有回应 ping，断开重连`);
          socket.terminate();
          return;
        }
        quiet = true;
        socket.ping();
      }, this.#pingInterval);
      pinger.unref?.();
    });
    socket.addEventListener("pong", () => { answersPing = true; quiet = false; });
    socket.addEventListener("message", message => {
      quiet = false;
      if (this.#socket !== socket) return;
      const raw = typeof message.data === "string" ? message.data : Buffer.from(message.data as ArrayBuffer).toString("utf8");
      this.#frame(socket, raw);
    });
    socket.addEventListener("close", event => {
      clearInterval(pinger);
      resolveClosed();
      if (this.#socket !== socket) return;
      this.#socket = undefined;
      if (this.#stopped) return;
      const reason = `${opened ? "连接断开" : "连接未建立"}（code ${event.code}${event.reason ? `，${event.reason}` : ""}）`;
      if (!opened) this.#forceToken = true;
      log.warn(`Stream ${reason}`);
      this.#markDisconnected(reason);
      this.#schedule();
    });
  }

  #schedule(): void {
    if (this.#stopped) return;
    const delay = Math.min(this.#maxBackoff, this.#initialBackoff * 2 ** Math.min(this.#attempts, 16));
    this.#attempts++;
    this.#timer = setTimeout(() => void this.#connect(), delay);
  }

  #frame(socket: WebSocket, raw: string): void {
    const receivedAt = this.client.now();
    let frame: Record<string, unknown>;
    let payload: Record<string, unknown>;
    try {
      frame = JSON.parse(raw);
      if (!frame || typeof frame !== "object" || Array.isArray(frame)) throw new Error("帧不是对象");
      if (typeof frame["X-CTQ-Signature"] === "string" && frame["X-CTQ-Signature"]) {
        // 平台开启了传输层加密；本服务不实现解密。
        log.warn("Stream 帧带签名（平台开启了传输加密），已丢弃；请在开发者后台关闭加密");
        return;
      }
      payload = typeof frame.data === "string" ? JSON.parse(frame.data) : frame;
      if (!payload || typeof payload !== "object" || Array.isArray(payload)) throw new Error("事件不是对象");
    } catch (error) {
      log.warn(`Stream 帧无法解析，已丢弃：${error instanceof Error ? error.message : String(error)}`);
      return;
    }
    if (payload.eventType === "stream.validate") {
      if (typeof payload.eventId === "string" && payload.eventId) {
        socket.send(JSON.stringify({ eventType: "stream.validate.ack", eventId: payload.eventId, success: true }));
        log.info("已应答 Stream 验证");
      }
      return;
    }
    const stamp = Number(frame["X-CTQ-Timestamp"]);
    this.#status.lastEventAt = receivedAt;
    try { this.options.onEvent({ payload, sentAt: Number.isFinite(stamp) && stamp > 0 ? stamp : undefined, receivedAt }); }
    catch (error) { log.error(`Stream 事件处理失败：${error instanceof Error ? error.message : String(error)}`); }
  }
}
