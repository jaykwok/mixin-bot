// Main-thread side of the console's read channel: a few in-flight requests at most, each with a deadline that covers its
// wait and its run. The worker cannot be interrupted inside a statement (each one is bounded instead), so cancelling or
// expiring stops the operation at its next statement; the caller is answered at once and the slot stays taken until the
// worker has let go of it. A worker that stops answering is replaced; the write thread is never involved.
import { WorkerRpcSession, type RpcReply } from "../sqlite-rpc.ts";
import { READ_ERRORS, type ReadMessage, type ReadOp, type WorkerControlMessage, type WorkerInit, type WorkerMessage } from "./protocol.ts";

/** @internal */
export class ReadBusy extends Error { override name = "ReadBusy"; }
class ReadExpired extends Error { override name = READ_ERRORS.expired; }
const unavailable = (message: string, options?: ErrorOptions) => Object.assign(new Error(message, options), { name: "ReadUnavailable" });

export type ReadChannelOptions = {
  conversations: string; state: string;
  /** In-flight requests (queued or running) at most. */
  slots?: number;
  /** From submission to answer, wait included. */
  deadlineMs?: number;
  /** Past the deadline by this much without its reply, the worker counts as stuck and is replaced. */
  stuckMs?: number;
  /** An idle worker stops after this long. */
  idleMs?: number;
  /** Cached read-only SQLite connections inside the worker close after this long without use (0 disables caching). */
  connectionIdleMs?: number;
};

type ActiveSlot = {
  clearTimer(): void;
  answer(outcome: { value: unknown } | { error: unknown }): void;
  /** Settles when the worker no longer holds the slot. */
  released: PromiseWithResolvers<void>;
};

export class ReadChannel {
  readonly #options: Required<ReadChannelOptions>;
  #session?: WorkerRpcSession<WorkerMessage, RpcReply, undefined>;
  #flags?: Int32Array;
  readonly #slots = new Map<number, ActiveSlot>();
  /** Workers currently terminating in the background; `close()` waits for them to actually exit. */
  readonly #stopping = new Set<Promise<void>>();
  #idle?: ReturnType<typeof setTimeout>;
  #closed = false;

  constructor(options: ReadChannelOptions) {
    this.#options = { slots: 4, deadlineMs: 20_000, stuckMs: 30_000, idleMs: 120_000, connectionIdleMs: 5_000, ...options };
  }

  /** The longest a caller waits for an answer (the route's HTTP limit builds on it). */
  get deadlineMs(): number { return this.#options.deadlineMs; }

  run(op: ReadOp, signal?: AbortSignal): Promise<unknown> {
    if (this.#closed) return Promise.reject(unavailable("读取通道已关闭"));
    if (signal?.aborted) return Promise.reject(signal.reason);
    let slot = 0;
    while (slot < this.#options.slots && this.#slots.has(slot)) slot++;
    if (slot >= this.#options.slots) return Promise.reject(new ReadBusy("读取繁忙，请稍后重试"));
    const session = this.#start(), flags = this.#flags!;
    clearTimeout(this.#idle);
    Atomics.store(flags, slot, 0);
    const deadline = Date.now() + this.#options.deadlineMs;
    const result = Promise.withResolvers<unknown>();
    const released = Promise.withResolvers<void>();
    let answered = false;
    const onAbort = () => { Atomics.store(flags, slot, 1); answer({ error: signal!.reason }); };
    const answer = (outcome: { value: unknown } | { error: unknown }) => {
      if (answered) return;
      answered = true;
      signal?.removeEventListener("abort", onAbort);
      if ("error" in outcome) result.reject(outcome.error); else result.resolve(outcome.value);
    };
    let timer = setTimeout(() => {
      Atomics.store(flags, slot, 1);
      answer({ error: new ReadExpired("读取超过期限") });
      timer = setTimeout(() => {
        if (this.#session === session) this.#stop(unavailable("读取线程没有响应，已重启"));
      }, this.#options.stuckMs);
    }, this.#options.deadlineMs);
    const active: ActiveSlot = { clearTimer: () => clearTimeout(timer), answer, released };
    this.#slots.set(slot, active);
    signal?.addEventListener("abort", onAbort, { once: true });
    const finish = (outcome: { value: unknown } | { error: unknown }) => {
      clearTimeout(timer);
      if (this.#session === session && this.#slots.get(slot) === active) {
        this.#slots.delete(slot);
        released.resolve();
        if (!this.#slots.size && !this.#closed) {
          this.#idle = setTimeout(() => { if (this.#session === session) this.#stop(); }, this.#options.idleMs);
        }
      } else {
        released.resolve();
      }
      answer(outcome);
    };
    session.call(request => ({ request, slot, deadline, op } satisfies ReadMessage), undefined).then(
      value => finish({ value }),
      error => finish({ error }),
    );
    return result.promise;
  }

  /** Stops new work, cancels what is in flight at its next statement, waits for that (bounded), then stops the worker. */
  async close(): Promise<void> {
    this.#closed = true;
    clearTimeout(this.#idle);
    const flags = this.#flags;
    if (flags) for (const slot of this.#slots.keys()) Atomics.store(flags, slot, 1);
    const released = Promise.all([...this.#slots.values()].map(entry => entry.released.promise));
    let timer: ReturnType<typeof setTimeout> | undefined;
    await Promise.race([released, new Promise(resolve => { timer = setTimeout(resolve, this.#options.stuckMs); })]);
    clearTimeout(timer);
    // Ask the worker to close cached read-only SQLite handles cleanly before terminate().
    const session = this.#session;
    if (session) {
      let releaseTimer: ReturnType<typeof setTimeout> | undefined;
      await Promise.race([
        session.call<void>(request => ({ request, release: true } satisfies WorkerControlMessage), undefined).catch(() => {}),
        new Promise<void>(resolve => { releaseTimer = setTimeout(resolve, 500); }),
      ]);
      clearTimeout(releaseTimer);
    }
    this.#stop(unavailable("读取通道已关闭"));
    await this.#awaitStopping();
  }

  #start(): WorkerRpcSession<WorkerMessage, RpcReply, undefined> {
    if (this.#session) return this.#session;
    const cancel = new SharedArrayBuffer(4 * this.#options.slots);
    this.#flags = new Int32Array(cancel);
    const session: WorkerRpcSession<WorkerMessage, RpcReply, undefined> = new WorkerRpcSession(
      new URL("./worker.ts", import.meta.url),
      { workerData: { conversations: this.#options.conversations, state: this.#options.state, cancel, connectionIdleMs: this.#options.connectionIdleMs } satisfies WorkerInit },
      {
        unref: true,
        onError: error => { if (this.#session === session) this.#stop(unavailable("读取线程异常，已重启", { cause: error })); },
        onExit: code => { if (this.#session === session) this.#stop(unavailable(`读取线程退出（${code}）`)); },
      },
    );
    return this.#session = session;
  }

  /** Wait for every terminating worker thread to actually exit. */
  async #awaitStopping(): Promise<void> {
    while (this.#stopping.size) await Promise.all([...this.#stopping]);
  }

  /** Answers everything in flight with `error` and lets the worker go (terminate itself waits for a running statement). */
  #stop(error = unavailable("读取线程空闲退出")): void {
    const session = this.#session;
    this.#session = undefined; this.#flags = undefined;
    clearTimeout(this.#idle);
    for (const entry of this.#slots.values()) { entry.clearTimer(); entry.answer({ error }); entry.released.resolve(); }
    this.#slots.clear();
    if (!session) return;
    session.rejectAll(error);
    const exiting = session.terminate().then(() => {}, () => {});
    this.#stopping.add(exiting);
    void exiting.finally(() => this.#stopping.delete(exiting));
  }
}

/** The HTTP status of a read failure. */
export function readStatus(error: unknown): 400 | 404 | 409 | 413 | 429 | 503 | 504 | 500 {
  switch ((error as Error | undefined)?.name) {
    case "ReadRequestError": return 400;
    case READ_ERRORS.absent: return 404;
    case READ_ERRORS.changed: return 409;
    case "ReadLimit": return 413;
    case "ReadBusy": return 429;
    // Cancelled: the caller has gone, nobody reads this answer.
    case "ReadUnavailable": case READ_ERRORS.cancelled: case "AbortError": return 503;
    case READ_ERRORS.expired: case "TimeoutError": return 504;
    default: return 500;
  }
}
