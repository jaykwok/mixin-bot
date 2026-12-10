// Background reclamation of expired task receipts, bounded per tick: the receipt directory is sorted and at most 128
// receipts are loaded and inspected per tick using a lightweight filename cursor per user tmp, holding zero open OS
// directory descriptors across ticks and never livelocking when many members rotate through maintenance.
import { readdir, realpath, unlink } from "node:fs/promises";
import { join, sep } from "node:path";
import { ID_PATTERN } from "../../contracts/maintenance.ts";
import type { Receipt } from "../../contracts/task-receipt.ts";
import type { DirectoryRemoval } from "../reclamation.ts";
import type { KeyedQueue } from "../lifecycle.ts";
import type { ReferenceText } from "../reference-text.ts";
import type { TaskControl } from "./control.ts";
import { retryLater } from "./phases.ts";

const BATCH_LIMIT = 128;
const MAX_MEMBER_CURSORS = 16_384;

export class ReceiptSweep {
  readonly #cursors = new Map<string, string>();

  /** Runs on the manager's own queue and control root; `reclaim` is the manager's queued reclamation. */
  constructor(private readonly control: TaskControl, private readonly queue: KeyedQueue,
    private readonly reclaim: (id: string, temp: string) => Promise<DirectoryRemoval>) {}

  async tick(tempDir: string, before: number, references: ReferenceText, excluded: ReadonlySet<string>): Promise<DirectoryRemoval[]> {
    await this.control.initialize();
    // A member who never ran a tool has no tmp yet, so nothing of theirs can be swept.
    const temp = await realpath(tempDir).catch(error => { if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error; });
    if (temp === undefined) return [];
    const results: DirectoryRemoval[] = [];
    for (const name of await this.#batch(temp)) {
      const id = name.slice(0, -5); if (!name.endsWith(".json") || !ID_PATTERN.test(id)) continue;
      if (excluded.has(id)) continue;
      let receipt: Receipt;
      try { receipt = await this.control.load(id); }
      catch (error) { results.push({ name: id, status: "refused", reason: String(error) }); continue; }
      if (receipt.temp !== temp) continue;
      // An archived receipt is the archive's ownership record: plan replay and `discardArchive` still need it.
      if (receipt.phase === "archived") continue;
      // Legacy result receipts carry external ownership with no online settlement hook; keep them intact.
      if (receipt.role === "results") continue;
      if (receipt.phase === "removed") {
        await this.queue.run(id, async () => {
          if ((await this.control.load(id)).phase !== "removed") throw new Error("回收回执状态已变化");
          await unlink(join(this.control.root, "receipts", name));
        });
        continue;
      }
      if (receipt.createdAt >= before || (receipt.reclamation?.nextAttemptAt ?? 0) > Date.now()) continue;
      if (references.includes(join(temp, ".isolated-work", id), join(temp, ".isolated-work") + sep)) continue;
      let result: DirectoryRemoval;
      try { result = await this.reclaim(id, temp); }
      catch (error) { result = { name: id, status: "refused", reason: String(error) }; }
      if (result.status !== "removed") {
        await this.queue.run(id, async () => {
          let current: Receipt;
          try { current = await this.control.load(id); }
          catch (error) { if ((error as NodeJS.ErrnoException).code === "ENOENT") return; throw error; }
          if (current.phase === "removed" || current.phase === "archived") return;
          retryLater(current, result.reason);
          await this.control.save(current);
        });
      }
      results.push(result);
    }
    return results;
  }

  /** Next bounded slice of sorted receipt filenames for `temp`; wraps cleanly at the end without holding `Dir` handles. */
  async #batch(temp: string): Promise<string[]> {
    const names = (await readdir(join(this.control.root, "receipts")).catch((error: NodeJS.ErrnoException) => {
      if (error.code === "ENOENT") return [] as string[];
      throw error;
    })).sort();
    if (!names.length) {
      this.#cursors.delete(temp);
      return [];
    }
    const last = this.#cursors.get(temp);
    this.#cursors.delete(temp);
    let start = 0;
    if (last !== undefined) {
      let lo = 0, hi = names.length;
      while (lo < hi) {
        const mid = (lo + hi) >>> 1;
        if (names[mid]! <= last) lo = mid + 1;
        else hi = mid;
      }
      start = lo < names.length ? lo : 0;
    }
    const batch = names.slice(start, start + BATCH_LIMIT);
    if (start + batch.length < names.length && batch.length > 0) {
      if (this.#cursors.size >= MAX_MEMBER_CURSORS) {
        this.#cursors.delete(this.#cursors.keys().next().value!);
      }
      this.#cursors.set(temp, batch[batch.length - 1]!);
    }
    return batch;
  }
}
