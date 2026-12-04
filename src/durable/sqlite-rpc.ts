// Shared worker-thread RPC framing, lifecycle management, and direct main-thread SQLite adapter.
import type { Database } from "bun:sqlite";
import { Worker, type WorkerOptions } from "node:worker_threads";
import type { SqliteDatabase, SqliteExecutor, SqliteValue } from "@earendil-works/pi-durable/storage/sqlite";
import { decodeError, encodeError, type RemoteError } from "./sqlite-protocol.ts";

type RpcOutcome = { ok: true; value: unknown } | { ok: false; error: RemoteError };
export type RpcReply = { request: number } & RpcOutcome;

export const encodeRpcError = encodeError;

export interface WorkerRpcHandlers<TReply extends RpcReply, TMeta> {
  onReply?: (meta: TMeta, reply: TReply) => void;
  onUnexpectedReply?: (reply: TReply) => void;
  onError?: (error: unknown) => void;
  onExit?: (code: number) => void;
  unref?: boolean;
}

/**
 * Manages one worker thread's request-id allocation, in-flight call map, remote error reconstruction, and termination.
 * Write (`SqliteClient`) and read (`ReadChannel`) workers remain independent threads with separate failure boundaries.
 */
export class WorkerRpcSession<TRequest extends { request: number }, TReply extends RpcReply = RpcReply, TMeta = undefined> {
  readonly worker: Worker;
  readonly exited: Promise<number>;
  readonly #pending = new Map<number, { resolve(value: unknown): void; reject(error: unknown): void; meta: TMeta }>();
  #nextRequest = 0;
  #closed = false;
  #termination?: Promise<number>;

  constructor(url: URL, workerOptions: WorkerOptions | undefined, handlers: WorkerRpcHandlers<TReply, TMeta> = {}) {
    this.worker = new Worker(url, workerOptions);
    if (handlers.unref) this.worker.unref();
    const exited = Promise.withResolvers<number>();
    this.exited = exited.promise;
    this.worker.on("message", (reply: TReply) => {
      if (this.#closed) return;
      const waiting = this.#pending.get(reply.request);
      if (!waiting) {
        handlers.onUnexpectedReply?.(reply);
        return;
      }
      this.#pending.delete(reply.request);
      handlers.onReply?.(waiting.meta, reply);
      if (reply.ok) waiting.resolve(reply.value);
      else waiting.reject(decodeError(reply.error));
    });
    this.worker.on("error", (error) => {
      if (!this.#closed) handlers.onError?.(error);
    });
    this.worker.on("exit", (code) => {
      exited.resolve(code);
      if (!this.#closed) handlers.onExit?.(code);
    });
  }

  get pendingCount(): number {
    return this.#pending.size;
  }

  call<T>(build: (request: number) => TRequest, meta: TMeta, onPostError?: (error: unknown) => void): Promise<T> {
    const request = ++this.#nextRequest;
    const result = Promise.withResolvers<unknown>();
    this.#pending.set(request, { ...result, meta });
    try {
      this.worker.postMessage(build(request));
    } catch (error) {
      if (onPostError) {
        onPostError(error);
      } else {
        this.#pending.delete(request);
        result.reject(error);
      }
    }
    return result.promise as Promise<T>;
  }

  rejectAll(error: unknown): void {
    this.#closed = true;
    for (const waiting of this.#pending.values()) waiting.reject(error);
    this.#pending.clear();
  }

  terminate(): Promise<number> {
    return this.#termination ??= this.worker.terminate();
  }
}

/**
 * Serialized `SqliteDatabase` adapter over an already-opened local `bun:sqlite` handle (used by disposable diagnostic
 * snapshots and nested `SAVEPOINT` offline settlement). When `nestedSavepoint` is set, transactions run inside that
 * savepoint and `close()` leaves the underlying `Database` open for the outer transaction owner.
 */
export function createDirectSqliteDatabase(
  database: Database,
  options?: { nestedSavepoint?: string },
): SqliteDatabase {
  const savepoint = options?.nestedSavepoint;
  if (savepoint !== undefined && !/^[A-Za-z_][A-Za-z0-9_]*$/.test(savepoint)) {
    throw new Error(`Invalid SQLite savepoint identifier: ${savepoint}`);
  }
  let line: Promise<unknown> = Promise.resolve();
  const queue = <R>(work: () => Promise<R>): Promise<R> => {
    const result = line.then(work);
    line = result.catch(() => {});
    return result;
  };
  const executor: SqliteExecutor = {
    exec: async (sql) => { database.exec(sql); },
    run: async (sql, ...params) => { database.query(sql).run(...params); },
    runCounted: async (sql, ...params) => database.query(sql).run(...params).changes,
    get: async <R extends object>(sql: string, ...params: SqliteValue[]) =>
      (database.query(sql).get(...params) ?? undefined) as R | undefined,
    all: async <R extends object>(sql: string, ...params: SqliteValue[]) =>
      database.query(sql).all(...params) as R[],
  };
  return {
    exec: (sql) => queue(() => executor.exec(sql)),
    run: (sql, ...params) => queue(() => executor.run(sql, ...params)),
    runCounted: (sql, ...params) => queue(() => executor.runCounted(sql, ...params)),
    get: <R extends object>(sql: string, ...params: SqliteValue[]) => queue(() => executor.get<R>(sql, ...params)),
    all: <R extends object>(sql: string, ...params: SqliteValue[]) => queue(() => executor.all<R>(sql, ...params)),
    transaction: (work) => queue(async () => {
      database.exec(savepoint ? `SAVEPOINT ${savepoint}` : "BEGIN");
      try {
        const result = await work(executor);
        database.exec(savepoint ? `RELEASE ${savepoint}` : "COMMIT");
        return result;
      } catch (error) {
        database.exec(savepoint ? `ROLLBACK TO ${savepoint}; RELEASE ${savepoint}` : "ROLLBACK");
        throw error;
      }
    }),
    close: () => queue(async () => {
      if (!savepoint) database.close(true);
    }),
  };
}
