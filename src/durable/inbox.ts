// The service's own durable state in a space database: each member's inbox, control stream, admissions and control execution.
import type { Context } from "@earendil-works/chord/context";
import { CompactionEntry, type Conversation, type ConversationId, defineDoc, type Harness, InboxDoc as PiInboxDoc } from "@earendil-works/pi-durable";
import type { Scope } from "../core/layout.ts";
import { waitFor } from "../core/lifecycle.ts";
import { arrivedBefore, type AttachmentLimits, bindAttachments, newAttachmentId, unconsumed, voidWhere, type AttachmentEvent } from "./attachments.ts";
import { checkpointDue } from "./checkpoint.ts";
import type { RequestDoor } from "./door.ts";
import { MemberDirectory } from "./identity.ts";
import { queueManualCompaction } from "./manual-compaction.ts";
import {
  type Attachment, type Delivery, pruneRecords, ReceiptsDoc, recordsOf,
  type ReplyContext, type RequestRecord, undelivered,
} from "./records.ts";
import { requestMemberExpiry } from "./results/ownership.ts";

export type InboxItem = {
  requestId: string;
  content: string;
  receivedAt: number;
  /** The space's control epoch when it was admitted (every admission records it; readers take a missing one as 0). */
  epoch?: number;
  /** When the worker first submitted it (the total deadline counts from here, across restarts). */
  startedAt?: number;
  /** A /stop or /clear dropped it: never submitted again; a running submission was aborted. */
  cancelled?: boolean;
};

/** Monotonic `(epoch, receivedAt)` cancellation watermark. */
export type ControlWatermark = { epoch: number; receivedAt: number };

export type InboxState = {
  items: InboxItem[];
  /** Highest admitted /stop or /clear boundary for this conversation. */
  cancelBefore?: ControlWatermark;
  /** Highest admitted /clear boundary for this conversation (also voids unbound attachments). */
  clearBefore?: ControlWatermark;
};

export const InboxDoc = defineDoc<InboxState>({
  kind: "mixin.inbox",
  version: 1,
  checkpointWhen: checkpointDue,
  scope: "conversation",
  history: "latest",
  fork: "initial",
  initial: () => ({ items: [] }),
});

export type ControlCommand = "/stop" | "/clear";
export type StoredControl = {
  phone: string; requestId: string; seq: number; command: ControlCommand; receivedAt: number; epoch?: number; resetDone?: true;
  /** The command message's own reply context: its receipt and retry notices go there. None for an operator's offline clear. */
  reply?: ReplyContext;
};

export const ControlsDoc = defineDoc<{ seq: number; epoch?: number; pending: StoredControl[] }>({
  kind: "mixin.controls",
  version: 1,
  checkpointWhen: checkpointDue,
  scope: "session",
  initial: () => ({ seq: 0, epoch: 0, pending: [] }),
});

/** Wall time may move backwards across restarts. Within one process, receivedAt is strictly increasing. */
export function receivedBefore(
  item: { epoch?: number; receivedAt: number },
  boundary: { epoch?: number; receivedAt: number } | undefined,
): boolean {
  if (boundary === undefined) return false;
  const itemEpoch = item.epoch ?? 0, boundaryEpoch = boundary.epoch ?? 0;
  return itemEpoch < boundaryEpoch || (itemEpoch === boundaryEpoch && item.receivedAt <= boundary.receivedAt);
}

export function maxWatermark(current: ControlWatermark | undefined, next: ControlWatermark): ControlWatermark;
export function maxWatermark(current: ControlWatermark | undefined, next: ControlWatermark | undefined): ControlWatermark | undefined;
export function maxWatermark(current: ControlWatermark | undefined, next: ControlWatermark | undefined): ControlWatermark | undefined {
  if (current === undefined) return next;
  if (next === undefined) return current;
  return receivedBefore(next, current) ? current : next;
}

export async function inboxItems(harness: Harness, conversationId: number, context: Context): Promise<readonly InboxItem[]> {
  return (await harness.snapshot(InboxDoc, conversationId as ConversationId, context))?.items ?? [];
}

export async function pendingControls(harness: Harness, context: Context): Promise<readonly StoredControl[]> {
  return (await harness.snapshot(ControlsDoc, context))?.pending ?? [];
}

export function controlReceiptText(scope: Scope, command: ControlCommand): string {
  const here = scope.kind === "direct" ? "单聊" : "本群";
  return command === "/stop"
    ? `⏹ 已经停下：你在${here}正在处理的任务和排队的消息都取消了。已经发出去的内容收不回来。`
    : `🧹 好，你在${here}的对话从下一条消息起重新开始。之前的聊天记录还留着，别人的对话不受影响。`;
}

/** Commit one message admission into `ReceiptsDoc`, `InboxDoc`, and `MemberRecords`. */
export async function commitInboxAdmission(params: {
  harness: Harness;
  conversation: Conversation;
  scope: Scope;
  phone: string;
  requestId: string;
  content: string;
  reply: ReplyContext;
  receivedAt: number;
  resolveEpoch: (fallback: number) => number;
  memberWatermarks: { cancelBefore?: ControlWatermark; clearBefore?: ControlWatermark };
  isOverCapacity: () => boolean;
  queueLimit: number;
  acknowledge?: { idleMs: number };
  context: Context;
}): Promise<
  | { status: "duplicate" }
  | { status: "queue-full" }
  | { status: "capacity-full" }
  | { status: "added"; cancelled: boolean; voided: Attachment[]; createdAt: number; idle: boolean }
> {
  const { harness, conversation, scope, phone, requestId, content, reply, receivedAt, memberWatermarks, context } = params;
  return harness.commit(async (tx) => {
    const receipts = await tx.doc(ReceiptsDoc);
    if (receipts.items[reply.msgUid]) return { status: "duplicate" as const };
    if (params.isOverCapacity()) return { status: "capacity-full" as const };
    const inbox = await tx.doc(InboxDoc, conversation.id);
    if (inbox.items.filter((item) => item.cancelled !== true).length > params.queueLimit) return { status: "queue-full" as const };
    const now = Date.now();
    const controls = await tx.doc(ControlsDoc);
    const epoch = params.resolveEpoch(controls.epoch ?? 0);
    const point: ControlWatermark = { epoch, receivedAt };
    if (memberWatermarks.cancelBefore) inbox.cancelBefore = maxWatermark(inbox.cancelBefore, memberWatermarks.cancelBefore);
    if (memberWatermarks.clearBefore) inbox.clearBefore = maxWatermark(inbox.clearBefore, memberWatermarks.clearBefore);
    const cancelBoundary = maxWatermark(inbox.cancelBefore, memberWatermarks.cancelBefore);
    const cancelled = receivedBefore(point, cancelBoundary)
      || controls.pending.some((control) => control.phone === phone && receivedBefore(point, control));
    inbox.items.push({ requestId, content, receivedAt, epoch, ...(cancelled ? { cancelled: true } : {}) });
    const records = await recordsOf(tx, phone);
    let idle = false;
    if (params.acknowledge && !cancelled) {
      if (scope.kind === "group") {
        idle = !Object.values(receipts.items).some(receipt => receipt.acknowledged && now - receipt.at < params.acknowledge!.idleMs);
      } else {
        const previous = Object.values(records.requests);
        idle = previous.every(record => record.closedAt !== undefined)
          && previous.every(record => now - Math.max(record.createdAt, record.closedAt ?? 0) >= params.acknowledge!.idleMs);
      }
    }
    records.requests[requestId] = { requestId, reply: structuredClone(reply), createdAt: now, notes: [], deliverables: [], files: [], events: {} };
    receipts.items[reply.msgUid] = { at: now, phone, request: requestId, ...(idle ? { acknowledged: true as const } : {}) };
    const voided = bindAttachments(records, requestId, point, cancelled, now);
    return { status: "added" as const, cancelled, voided, createdAt: now, idle };
  }, context);
}

/** Commit one direct-chat attachment registration into `ReceiptsDoc`, `InboxDoc` watermarks, and `MemberRecords`. */
export async function commitAttachmentRegistration(params: {
  harness: Harness;
  conversation: Conversation;
  phone: string;
  reply: ReplyContext;
  event: AttachmentEvent;
  receivedAt: number;
  resolveEpoch: (fallback: number) => number;
  memberWatermarks: { cancelBefore?: ControlWatermark; clearBefore?: ControlWatermark };
  limits: AttachmentLimits;
  acceptDownloads: boolean;
  context: Context;
}): Promise<{ status: "duplicate" } | { status: "full" } | { status: "added"; attachment: Attachment }> {
  const { harness, conversation, phone, reply, event, receivedAt, memberWatermarks, limits, acceptDownloads, context } = params;
  return harness.commit(async (tx) => {
    const receipts = await tx.doc(ReceiptsDoc);
    if (receipts.items[reply.msgUid]) return { status: "duplicate" as const };
    const now = Date.now();
    receipts.items[reply.msgUid] = { at: now, phone };
    const records = await recordsOf(tx, phone);
    if (unconsumed(records).length >= limits.memberCount) return { status: "full" as const };
    const controls = await tx.doc(ControlsDoc);
    const epoch = params.resolveEpoch(controls.epoch ?? 0);
    const inbox = await tx.doc(InboxDoc, conversation.id);
    if (memberWatermarks.cancelBefore) inbox.cancelBefore = maxWatermark(inbox.cancelBefore, memberWatermarks.cancelBefore);
    if (memberWatermarks.clearBefore) inbox.clearBefore = maxWatermark(inbox.clearBefore, memberWatermarks.clearBefore);
    const clearBoundary = maxWatermark(inbox.clearBefore, memberWatermarks.clearBefore);
    const attachment: Attachment = {
      id: newAttachmentId(), msgUid: reply.msgUid, receivedAt, epoch, fileId: event.fileId, kind: event.kind,
      name: event.name, ...(event.size === undefined ? {} : { size: event.size }), ...(event.mimeType ? { mimeType: event.mimeType } : {}),
      reply: structuredClone(reply), state: "pending", at: now,
    };
    if (receivedBefore(attachment, clearBoundary)
      || controls.pending.some((control) => control.phone === phone && control.command === "/clear" && arrivedBefore(attachment, control))) {
      attachment.state = "void";
    } else if (!acceptDownloads) {
      Object.assign(attachment, { state: "rejected", error: "现在不接收附件" });
    }
    records.attachments[attachment.id] = attachment;
    return { status: "added" as const, attachment: { ...attachment, reply: { ...attachment.reply } } };
  }, context);
}

/** Commit a `/compact` receipt and enqueue the manual compaction task/submission. */
export async function commitManualCompactionAdmission(
  harness: Harness,
  conversationId: ConversationId,
  phone: string,
  msgUid: string,
  context: Context,
): Promise<Awaited<ReturnType<typeof queueManualCompaction>> | undefined> {
  return harness.commit(async (tx) => {
    const receipts = await tx.doc(ReceiptsDoc);
    if (receipts.items[msgUid]) return undefined;
    receipts.items[msgUid] = { at: Date.now(), phone };
    return queueManualCompaction(tx, conversationId);
  }, context);
}

/** Wait for a manual `/compact` task and its placement submission, returning the user-facing receipt. */
export async function settleManualCompaction(
  harness: Harness,
  queued: Awaited<ReturnType<typeof queueManualCompaction>>,
  context: Context,
): Promise<string> {
  const outcome = queued.submissionId !== undefined
    ? { status: "completed" as const, result: { submissionId: queued.submissionId, entryId: undefined } }
    : (await harness.waitForTask(queued.taskId, context)).state.outcome;
  const done = "📦 压缩好了：之前的对话已经整理成摘要，可以接着聊；聊天记录都还留着。";
  if (outcome.status !== "completed") return "⚠️ 这次压缩没有完成，之前的对话都还在；可以发 /status 看情况。";
  if (outcome.result.entryId !== undefined) return done;
  if (outcome.result.submissionId === undefined) return "📦 这次不用压缩，还没有可以整理的对话。";
  const summary = await harness.submission(outcome.result.submissionId, context);
  if (!summary) throw new Error("压缩摘要提交不存在，无法确认已写入会话");
  const placed = await summary.wait(context);
  return placed.status === "done"
    ? done
    : "⚠️ 这次压缩没有生效（过期或者被取消了），之前的对话都还在；可以发 /status 看情况。";
}

/** Execute one persisted `/stop` or `/clear` control once and remove it from `ControlsDoc`. */
export async function executeStoredControlOnce(params: {
  harness: Harness;
  door: RequestDoor;
  member: {
    readonly scope: Scope;
    readonly phone: string;
    conversationId?: number;
    starting?: Promise<void>;
    cancelBefore?: ControlWatermark;
    clearBefore?: ControlWatermark;
  };
  command: ControlCommand;
  requestId: string;
  waiting: string[] | undefined;
  context: Context;
  closingSignal: AbortSignal;
  dropUnstartedRequests: (ids: readonly string[]) => void;
  discardAttachments: (voided: readonly Attachment[]) => void;
  syncStats: () => Promise<void>;
}): Promise<void> {
  const { harness, door, member, command, requestId, waiting, context, closingSignal } = params;
  await waitFor(member.starting ?? Promise.resolve(), closingSignal);
  const pending = (await pendingControls(harness, context)).find((control) => control.requestId === requestId);
  if (pending === undefined) { door.controlExecuted(requestId); return; }
  const point: ControlWatermark = { epoch: pending.epoch ?? 0, receivedAt: pending.receivedAt };
  member.cancelBefore = maxWatermark(member.cancelBefore, point);
  if (command === "/clear") member.clearBefore = maxWatermark(member.clearBefore, point);
  member.conversationId ??= (await harness.snapshot(MemberDirectory, member.phone, context))?.conversationId;
  const conversation = member.conversationId === undefined ? undefined
    : await harness.conversation(member.conversationId as ConversationId, context);
  if (conversation !== undefined) {
    const { voided, unstarted, unstartedIds } = await harness.commit(async (tx) => {
      const inbox = await tx.doc(InboxDoc, conversation.id);
      inbox.cancelBefore = maxWatermark(inbox.cancelBefore, point);
      if (command === "/clear") inbox.clearBefore = maxWatermark(inbox.clearBefore, point);
      const cancelled = new Set<string>(), unstarted: string[] = [], unstartedIds: string[] = [];
      for (const item of inbox.items) if (receivedBefore(item, pending)) {
        if (!item.cancelled && item.startedAt === undefined) {
          unstarted.push(item.content);
          unstartedIds.push(item.requestId);
        }
        item.cancelled = true;
        cancelled.add(item.requestId);
      }
      const voided = voidWhere(await recordsOf(tx, member.phone), attachment => attachment.heldBy !== undefined ? false
        : attachment.boundTo !== undefined ? cancelled.has(attachment.boundTo) : command === "/clear" && arrivedBefore(attachment, pending), Date.now());
      return { voided, unstarted, unstartedIds };
    }, context);
    params.dropUnstartedRequests(unstartedIds);
    waiting?.push(...unstarted);
    await conversation.abort(context, { background: true });
    params.discardAttachments(voided);
    const queued = (await harness.snapshot(PiInboxDoc, conversation.id, context))?.items ?? [];
    for (const item of queued) if (item.mode === "write" && item.entry.kind === CompactionEntry.kind) {
      const summary = await harness.submission(item.id, context);
      await summary?.abort(context);
    }
    if (command === "/clear") {
      if (pending.resetDone !== true) {
        await conversation.reset(undefined, context);
        await conversation.waitForIdle(context);
        await harness.commit(async (tx) => {
          const stored = (await tx.doc(ControlsDoc)).pending.find((control) => control.requestId === requestId);
          if (stored) stored.resetDone = true;
        }, context);
      }
      await harness.commit(tx => requestMemberExpiry(tx, member.phone), context);
      await params.syncStats();
    }
  }
  await harness.commit(async (tx) => {
    const controls = await tx.doc(ControlsDoc);
    controls.pending = controls.pending.filter((control) => control.requestId !== requestId);
  }, context);
  door.controlExecuted(requestId);
}

/** Commit a `/stop` or `/clear` command into `ReceiptsDoc` and `ControlsDoc`, withdrawing open deliveries. */
export async function commitControlAdmission(params: {
  harness: Harness;
  phone: string;
  msgUid: string;
  requestId: string;
  command: ControlCommand;
  receivedAt: number;
  reply: ReplyContext | undefined;
  resolveEpoch: (fallback: number) => number;
  context: Context;
}): Promise<{ seq: number; epoch: number; withdrawn: string[] } | undefined> {
  return params.harness.commit(async (tx) => {
    const receipts = await tx.doc(ReceiptsDoc);
    if (receipts.items[params.msgUid]) return undefined;
    receipts.items[params.msgUid] = { at: Date.now(), phone: params.phone };
    const controls = await tx.doc(ControlsDoc);
    const epoch = params.resolveEpoch(controls.epoch ?? 0);
    controls.seq++;
    controls.pending.push({
      phone: params.phone, requestId: params.requestId, seq: controls.seq, command: params.command,
      receivedAt: params.receivedAt, epoch, ...(params.reply ? { reply: structuredClone(params.reply) } : {}),
    });
    const now = Date.now(), withdrawn: string[] = [];
    for (const record of Object.values((await recordsOf(tx, params.phone)).requests)) {
      if (record.delivery && undelivered(record)) {
        record.delivery.abandoned = { at: now, reason: "withdrawn" };
        withdrawn.push(record.requestId);
      }
    }
    return { seq: controls.seq, epoch, withdrawn };
  }, params.context);
}

/** Remove an inbox item and close its request record (recording its delivery plan unless cancelled) in one commit. */
export async function commitCloseInboxItem(params: {
  harness: Harness;
  phone: string;
  conversationId: number;
  requestId: string;
  memberCancelBefore: ControlWatermark | undefined;
  outcome: { cancelled?: boolean; delivery?: Delivery };
  settled: (candidates: readonly RequestRecord[]) => ReadonlySet<string>;
  context: Context;
}): Promise<boolean> {
  let cancelled = params.outcome.cancelled === true;
  await params.harness.commit(async (tx) => {
    const inbox = await tx.doc(InboxDoc, params.conversationId as ConversationId);
    const stored = inbox.items.find((item) => item.requestId === params.requestId);
    const controls = (await tx.doc(ControlsDoc)).pending;
    cancelled = params.outcome.cancelled === true || stored?.cancelled === true
      || (stored !== undefined && (
        receivedBefore(stored, inbox.cancelBefore)
        || receivedBefore(stored, params.memberCancelBefore)
        || controls.some((control) => control.phone === params.phone && receivedBefore(stored, control))
      ));
    inbox.items = inbox.items.filter((item) => item.requestId !== params.requestId);
    const records = await recordsOf(tx, params.phone);
    const now = Date.now();
    const record = records.requests[params.requestId];
    if (record !== undefined && record.closedAt === undefined) {
      record.closedAt = now;
      if (cancelled) record.cancelled = true;
      else if (params.outcome.delivery) record.delivery = structuredClone(params.outcome.delivery);
    }
    pruneRecords(records, now, params.settled);
  }, params.context);
  return cancelled;
}
