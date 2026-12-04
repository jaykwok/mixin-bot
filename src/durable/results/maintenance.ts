// Online result maintenance for one idle member: the service supplies the space harness, member, reference snapshot
// and shutdown signal; this decides what expires and drives the removal, reconciliation, retirement, bash-log cleanup
// and task-sweep steps.
//
// One pass, in order:
// 1. choose the member's due results (retention deadline, /clear request, capacity pressure, retry delay);
// 2. remove unreferenced ones directly on all platforms under service-owned `artifactsDir`
//    (expiry is committed before each removal; failures record a retry delay);
// 3. reconcile a requested expiry whose directory is already gone (a crash before its receipt);
// 4. retire removed records (latest 256 expired receipts stay visible);
// 5. remove expired, unreferenced `bash-logs/pi-bash-*.log` spill files;
// 6. sweep isolated worker task receipts.
import type { Context } from "@earendil-works/chord/context";
import type { Harness } from "@earendil-works/pi-durable";
import { lstat } from "node:fs/promises";
import { join } from "node:path";
import type { ResultOwnership } from "../../contracts/maintenance.ts";
import type { DirectoryRemoval } from "../../core/reclamation.ts";
import type { ReferenceText } from "../../core/reference-text.ts";
import { configuredRootlessTasks } from "../../core/task-backend.ts";
import { removeBashLogs, removeResultDirectories } from "./files.ts";
import { RESULT_PRESSURE, ResultsDoc } from "./ownership.ts";
import { referencedResults } from "./references.ts";

/** Expired receipts kept visible after removal. */
const RECEIPTS_KEPT = 256;
const RETRY_DELAY_MS = 60_000;

/** The member's results this pass may expire, and the deadline in force. Capacity pressure moves the deadline to now
 * (the task sweep uses the same deadline); referenced results stay protected either way. */
export function dueResults(calls: Readonly<Record<string, ResultOwnership>>, phone: string, before: number) {
  if (Object.keys(calls).length >= RESULT_PRESSURE) before = Date.now();
  const names = Object.entries(calls).filter(([, call]) => call.phone === phone).map(([name]) => name);
  const eligible = names.filter(name => calls[name]!.expiredAt === undefined
    && (calls[name]!.createdAt < before || calls[name]!.expiryRequestedAt !== undefined)
    && (calls[name]!.reclamation?.nextAttemptAt ?? 0) <= Date.now());
  return { before, names, eligible };
}

/** Removed results become expired receipts; only the latest receipts stay. Live ownership is never pruned by time alone. */
function retireRemoved(records: Record<string, ResultOwnership>, removed: readonly string[]): void {
  for (const name of removed) if (records[name]) { records[name].expiredAt = Date.now(); delete records[name].reclamation; }
  const old = Object.entries(records).filter(([, call]) => call.expiredAt !== undefined)
    .sort((a, b) => a[1].expiredAt! - b[1].expiredAt!);
  for (const [name] of old.slice(0, Math.max(0, old.length - RECEIPTS_KEPT))) delete records[name];
}

/** A failed removal's retry record. */
function retryRecord(status: "deferred" | "refused", result: { reason?: string; identity?: { dev: string; ino: string } }, attemptedAt: number): NonNullable<ResultOwnership["reclamation"]> {
  return { status, ...(result.reason ? { reason: result.reason } : {}), ...(result.identity ? { identity: result.identity } : {}),
    attemptedAt, nextAttemptAt: attemptedAt + RETRY_DELAY_MS };
}

export interface ResultMaintenanceOptions {
  context: Context;
  signal: AbortSignal;
  warn(line: string): void;
}

/** The caller holds the idle-space gate and the member: no new call can start while a pass deletes. */
export class ResultMaintenance {
  constructor(private readonly options: ResultMaintenanceOptions) {}

  /** One pass over the member's results, bash spill logs, and isolated worker tasks. */
  async member(
    harness: Harness,
    phone: string,
    tempDir: string,
    deadline: number,
    references: ReferenceText,
    artifactsDir?: string,
  ): Promise<void> {
    if (this.options.signal.aborted) return;
    const primaryDir = artifactsDir ?? tempDir;
    const calls = (await harness.snapshot(ResultsDoc, this.options.context))?.calls ?? {};
    const due = dueResults(calls, phone, deadline);
    // Only what may go now is looked up: a pass with nothing due never serializes the references.
    const protectedNames = referencedResults(primaryDir, due.eligible, references);
    const removed = await this.#removeDue(harness, primaryDir, due, protectedNames);
    await this.#reconcileRemoved(calls, primaryDir, due.names, removed);
    // Only successful removals may be retired. A failed deletion remains registered for the next sweep/clear retry.
    if (removed.length) await harness.commit(async tx => retireRemoved((await tx.doc(ResultsDoc)).calls, removed), this.options.context);
    await removeBashLogs(primaryDir, due.before, references);
    await this.#sweepTasks(tempDir, due.before, references);
  }

  /** Step 2: each expiry is committed before its removal; failures record their retry delay. Returns the removed names. */
  async #removeDue(
    harness: Harness,
    primaryDir: string,
    due: ReturnType<typeof dueResults>,
    protectedNames: ReadonlySet<string>,
  ): Promise<string[]> {
    const context = this.options.context;
    const expire = async (expired: string[]) => {
      await harness.commit(async tx => {
        const records = (await tx.doc(ResultsDoc)).calls;
        for (const name of expired) if (records[name]) records[name].expiryRequestedAt ??= Date.now();
      }, context);
    };
    const record = async (results: DirectoryRemoval[]) => {
      if (results.some(item => item.status !== "removed")) {
        await harness.commit(async tx => {
          const records = (await tx.doc(ResultsDoc)).calls, attemptedAt = Date.now();
          for (const item of results) if (item.status !== "removed" && records[item.name]) records[item.name]!.reclamation = retryRecord(item.status, item, attemptedAt);
        }, context);
      }
    };
    return removeResultDirectories(primaryDir, Infinity, {
      registered: new Set(due.eligible),
      protected: protectedNames,
      expire,
      record,
    });
  }

  /** Step 3: reconcile a crash after deletion but before its completion receipt was committed (adds to `removed`). */
  async #reconcileRemoved(
    calls: Readonly<Record<string, ResultOwnership>>,
    primaryDir: string,
    names: readonly string[],
    removed: string[],
  ): Promise<void> {
    for (const name of names) {
      if (!/^\d+-[A-Za-z0-9_.-]+$/.test(name) || calls[name]!.expiryRequestedAt === undefined
        || calls[name]!.expiredAt !== undefined || removed.includes(name)) continue;
      let present = false;
      try { await lstat(join(primaryDir, "codemode", name)); present = true; }
      catch (error) { if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error; }
      if (!present) removed.push(name);
    }
  }

  /** Step 6: sweep isolated worker task receipts. */
  async #sweepTasks(tempDir: string, before: number, references: ReferenceText): Promise<void> {
    const pending = (await configuredRootlessTasks()?.sweep(tempDir, before, references))
      ?.filter(item => item.status !== "removed") ?? [];
    if (pending.length) this.options.warn(`隔离任务物理回收待办：${pending.length} 个；` + pending.map(item => `${item.name}: ${item.reason}`).join("；"));
  }
}
