// Permanent reclamation of member tmp entries: preview saves the exact list, apply deletes only listed entries.
// Per item: protected references → fresh evidence → saved intent (`started`) → journaled removal → saved outcome; the
// member's removed owners are then settled in its source transaction. Offline reclamation runs under `withMaintenance`
// while the service and all supervised child processes are stopped and `service.lock` is held.
import { randomUUID } from "node:crypto";
import { lstat, mkdir, realpath, rm, rmdir, unlink } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { publishJson } from "../lib/atomic-file.ts";
import { scanTmp, type UserTmp } from "../lib/tmp-scan.ts";
import type { GroupSelection } from "../lib/group-data.ts";
import {
  decodeOfflineJournal, decodeReclaimPlan, decodeReclaimProgress, DIGEST_PATTERN, finishedEarlier, ID_PATTERN,
  journalRecordsDeletion, memberTmpDir, planDigest, RESULT_NAME,
  type OfflineJournal, type ReclaimItem as Item, type ReclaimOutcome as Outcome, type ReclaimProgress as Progress,
  type ReclamationPlan, type ResultOwnership, type TreeEvidence,
} from "../contracts/maintenance.ts";
import type { RootlessTasks } from "../core/rootless-tasks.ts";
import { sameIdentity } from "../core/reclamation.ts";
import { reclamationEvidence } from "../core/reclamation-files.ts";
import { taskOwner } from "../core/task-owner.ts";
import { memberInventory } from "./member-inventory.ts";
import { directoryEntity, exists, memberIndexes, readPlanFile } from "./plans.ts";
import type { MemberScope, MemberView } from "./scope.ts";

export interface ReclamationOptions {
  root: string;
  state: string;
  directory: string;
  scope: MemberScope;
  backend?: Pick<RootlessTasks, "inventory" | "reclaim">;
  recordedRoot?: string;
}

const identity = (path: string) => directoryEntity(path, "回收根不是普通目录");
const readPrivate = (path: string) => readPlanFile(path, { private: true, message: "回收清单/进度不是当前身份的私有普通文件，或超过 32 MiB" });

/** Whether an offline deletion journal already recorded a deletion intent for this exact path and evidence. */
export async function hasDeletionJournal(journalDir: string, operation: string, targetPath: string, proof: TreeEvidence): Promise<boolean> {
  try {
    const saved = await readPlanFile(join(journalDir, `${operation}.json`), { private: false, message: "离线回收事务不是有界普通文件" });
    return journalRecordsDeletion(saved, targetPath, proof);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return false;
    throw error;
  }
}

/**
 * Cross-platform offline deletion with a JSON intent/completion journal (`{ version: 1, path, proof, phase }`).
 * Refuses symlinks along the parent path, verifies `dev`/`ino`/`fingerprint` before starting, and unlinks links as
 * themselves without following them.
 */
export async function removeJournaled(targetPath: string, proof: TreeEvidence, journalDir: string, operation: string): Promise<void> {
  if (!/^[a-f\d-]{36}-\d+$/.test(operation)) throw new Error("离线回收操作无效");
  const journalPath = join(journalDir, `${operation}.json`);
  let journal: OfflineJournal | undefined;
  try {
    const saved = await readPlanFile(journalPath, { private: false, message: "离线回收事务不是有界普通文件" });
    journal = decodeOfflineJournal(saved, targetPath, proof);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
  }
  if (journal?.phase === "removed") return;

  const parentDir = dirname(targetPath);
  const parentInfo = await lstat(parentDir);
  if (parentInfo.isSymbolicLink() || !parentInfo.isDirectory() || await realpath(parentDir) !== resolve(parentDir)) {
    throw new Error("离线回收父目录不是普通目录或经过链接");
  }

  const expected = { dev: BigInt(proof.dev), ino: BigInt(proof.ino) };
  const statEntry = () => lstat(targetPath, { bigint: true }).catch((error: NodeJS.ErrnoException) => {
    if (error.code === "ENOENT") return undefined;
    throw error;
  });

  const entry = await statEntry();
  if (!journal) {
    if (!entry || !sameIdentity(entry, expected)) throw new Error("离线回收对象已不是预览时的实体，保留待核对");
    const current = await reclamationEvidence(targetPath);
    if (current.fingerprint !== proof.fingerprint || current.dev !== proof.dev || current.ino !== proof.ino) {
      throw new Error("离线回收内容在预览后改变");
    }
    const rechecked = await statEntry();
    if (!rechecked || !sameIdentity(rechecked, expected)) throw new Error("离线回收对象在删除前被替换，保留待核对");
    journal = { version: 1, path: targetPath, proof, phase: "deleting" };
    await publishJson(journalPath, journal);
  } else if (entry && !sameIdentity(entry, expected)) {
    throw new Error("离线回收对象已不是预览时的实体，保留待核对");
  }

  const latest = await statEntry();
  if (latest) {
    if (!sameIdentity(latest, expected)) throw new Error("离线回收对象在删除前被替换，保留待核对");
    if (latest.isSymbolicLink()) {
      await unlink(targetPath).catch(async (error: NodeJS.ErrnoException) => {
        if (process.platform === "win32" && (error.code === "EPERM" || error.code === "EISDIR")) await rmdir(targetPath);
        else throw error;
      });
    } else if (latest.isDirectory()) {
      await rm(targetPath, { recursive: true, force: true });
    } else {
      await unlink(targetPath);
    }
  }
  await publishJson(journalPath, { ...journal, phase: "removed" });
}

async function plansRoot(options: ReclamationOptions): Promise<string> {
  const directory = resolve(options.directory);
  await mkdir(directory, { recursive: true, mode: 0o700 }); await identity(directory);
  if (await realpath(directory) !== directory) throw new Error("回收清单目录不能经过链接");
  const info = await lstat(directory);
  if (process.platform !== "win32" && (info.uid !== process.getuid!() || (info.mode & 0o077) !== 0)) throw new Error("回收清单目录必须属于当前身份且权限为 0700");
  if (process.platform === "linux") taskOwner(directory);
  return directory;
}

/** The member's candidate items under one protected view: isolated tasks, result directories, then unmanaged receipts. */
async function memberItems(options: ReclamationOptions, user: UserTmp, view: MemberView, before: number, preview: boolean): Promise<Item[]> {
  const common = { space: user.space, user: user.user }, items: Item[] = [];
  const add = async (item: Item, createdAt: number) => {
    if (view.protectedPath(item.path)) { item.status = "kept"; item.reason = view.liveWork ? "群库有可恢复任务或未结算输入" : "当前上下文或待交付内容引用"; }
    else if (Number.isFinite(createdAt) && createdAt >= before) { item.status = "kept"; item.reason = "未到保留期限"; }
    try { item.evidence = await reclamationEvidence(item.path); }
    catch (error) { if (item.status !== "kept") { item.status = "deferred"; item.reason = String(error); } }
    items.push(item);
  };
  const inventory = await options.backend?.inventory(user.dir, preview);
  for (const error of inventory?.refused ?? []) items.push({ ...common, path: user.dir, task: error.id, status: "deferred", reason: error.reason });
  for (const task of inventory?.items ?? []) {
    await add({ ...common, path: task.path, task: task.id, token: task.token, status: "ready" }, task.createdAt);
  }
  for (const [name, call] of Object.entries(view.calls)) {
    if (!RESULT_NAME.test(name)) throw new Error("结果归属路径无效");
    await add({ ...common, path: join(user.dir, "codemode", name), result: name, owner: call, token: JSON.stringify([name, call.phone, call.createdAt]), status: "ready" }, call.createdAt);
  }
  for (const entry of await memberInventory(options.root, user, options.recordedRoot)) {
    await add({ ...common, ...entry, status: entry.token ? "ready" : "deferred", ...(entry.reason ? { reason: entry.reason } : {}) }, entry.createdAt);
  }
  return items;
}

/** Caller holds service/group leases. Exact digest is required again for permanent deletion. */
export async function previewReclamation(options: ReclamationOptions, days: number, user?: string, group?: string, selection: GroupSelection = "auto",
  requestedId?: string): Promise<ReclamationPlan> {
  if (requestedId !== undefined && !ID_PATTERN.test(requestedId)) throw new Error("回收清单 ID 无效");
  if (!Number.isFinite(days) || days < 0) throw new Error("回收天数必须不小于 0");
  const directory = await plansRoot(options), root = await realpath(options.root), createdAt = Date.now(), items: Item[] = [], seen = new Set<string>();
  const before = createdAt - days * 86_400_000;
  if (!Number.isFinite(before)) throw new Error("回收期限超出范围");
  for (const member of await scanTmp(root, user, group, selection)) {
    try {
      await options.scope.withMember({ ...options, root }, member, { exclusive: false, requireGroup: true }, async view => {
        for (const item of await memberItems({ ...options, root }, member, view, before, true)) if (!seen.has(item.path)) { seen.add(item.path); items.push(item); }
      });
    } catch (error) { items.push({ space: member.space, user: member.user, path: member.dir, status: "deferred", reason: String(error) }); }
  }
  const value = { version: 1 as const, id: requestedId ?? randomUUID(), root, recordedRoot: options.recordedRoot ?? root, rootIdentity: await identity(root), createdAt, before, items };
  const plan: ReclamationPlan = { ...value, digest: planDigest(value) };
  if (Buffer.byteLength(JSON.stringify(plan)) > 32 * 1024 * 1024) throw new Error("回收清单超过 32 MiB，请限定群或成员");
  if (requestedId !== undefined && await exists(join(directory, plan.id + ".json"))) throw new Error("回收清单 ID 已存在");
  await publishJson(join(directory, plan.id + ".json"), plan); return plan;
}

/** Interrupted deletion resumes only from its own durable backend intent. */
export async function applyReclamation(options: ReclamationOptions, id: string, expectedDigest: string): Promise<Progress> {
  if (!ID_PATTERN.test(id) || !DIGEST_PATTERN.test(expectedDigest)) throw new Error("回收清单 ID 或摘要无效");
  const directory = await plansRoot(options), root = await realpath(options.root);
  const canonicalOptions: ReclamationOptions = { ...options, root };
  const plan = decodeReclaimPlan(await readPrivate(join(directory, id + ".json")),
    { id, digest: expectedDigest, root, recordedRoot: options.recordedRoot ?? root });
  if (plan.rootIdentity !== await identity(root)) throw new Error("回收清单、摘要或数据目录实体已变化，拒绝执行：rootIdentity");
  const progressPath = join(directory, id + ".progress.json");
  let progress: Progress;
  try { progress = decodeReclaimProgress(await readPrivate(progressPath), plan); }
  catch (error) { if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error; progress = { version: 1, plan: expectedDigest, outcomes: {}, started: [] }; }
  const save = () => publishJson(progressPath, progress);
  const unchanged = (item: Item) => ({ status: item.status === "kept" ? "kept" as const : "deferred" as const, bytes: 0, reason: item.reason });
  for (const indexes of memberIndexes(plan.items)) {
    if (indexes.every(index => plan.items[index]!.status !== "ready")) {
      for (const index of indexes) progress.outcomes[String(index)] = unchanged(plan.items[index]!);
      await save(); continue;
    }
    const first = plan.items[indexes[0]!]!, dir = memberTmpDir(root, first.space, first.user);
    const member: UserTmp = { space: first.space, user: first.user, dir, entries: [], bytes: 0, files: 0, newest: 0 };
    await options.scope.withMember(canonicalOptions, member, { exclusive: true, requireGroup: true }, async view => {
      const fresh = new Map<string, Item>();
      for (const candidate of await memberItems(canonicalOptions, member, view, plan.before, false)) {
        const key = JSON.stringify([candidate.path, candidate.token]); if (!fresh.has(key)) fresh.set(key, candidate);
      }
      const inventory = await options.backend?.inventory(dir), receipts = new Map<string, NonNullable<typeof inventory>["items"][number]>();
      for (const task of inventory?.items ?? []) { const key = JSON.stringify([task.id, task.token]); if (!receipts.has(key)) receipts.set(key, task); }
      const owners = new Map<string, ResultOwnership>();
      for (const index of indexes) {
        const item = plan.items[index]!, key = String(index);
        if (progress.outcomes[key]?.status === "removed") {
          if (item.result && item.owner) owners.set(item.result, item.owner);
          continue;
        }
        if (item.status !== "ready" || !item.evidence || !item.token) { progress.outcomes[key] = unchanged(item); continue; }
        try {
          if (view.protectedPath(item.path)) throw new Error("当前有引用或可恢复任务，保留待核对");
          const current = fresh.get(JSON.stringify([item.path, item.token]));
          const receipt = item.task === undefined ? undefined : receipts.get(JSON.stringify([item.task, item.token])), started = progress.started.includes(key);
          const journalResume = started && !item.task ? await hasDeletionJournal(directory, `${id}-${key}`, item.path, item.evidence) : false;
          const resuming = started && (item.task ? Boolean(receipt && ["reclaiming", "removed"].includes(receipt.phase)) : journalResume);
          if (item.task && (!receipt || resolve(dir, ".isolated-work", item.task, "work") !== item.path)) throw new Error("回收任务归属或路径已变化");
          if (!resuming && (current?.status !== "ready" || current.evidence?.fingerprint !== item.evidence.fingerprint
            || current.evidence.dev !== item.evidence.dev || current.evidence.ino !== item.evidence.ino)) throw new Error("预览后归属、内容或实体已变化；请重新预览");
          if (!started) { progress.started.push(key); await save(); }
          let outcome: Outcome;
          if (item.task) {
            const result = await options.backend!.reclaim(item.task, dir);
            outcome = result.status !== "removed" ? { status: "deferred", bytes: 0, reason: result.reason }
              : result.completedEarlier ? finishedEarlier() : { status: "removed", bytes: item.evidence.bytes };
          } else {
            await removeJournaled(item.path, item.evidence, directory, `${id}-${key}`);
            outcome = { status: "removed", bytes: item.evidence.bytes };
          }
          progress.outcomes[key] = outcome; await save();
          if (outcome.status === "removed" && item.result && item.owner) owners.set(item.result, item.owner);
        } catch (error) {
          progress.outcomes[key] = { status: "failed", bytes: 0, reason: String(error) }; await save();
        }
      }
      if (owners.size) await view.settle(owners);
      await save();
    });
  }
  return progress;
}
