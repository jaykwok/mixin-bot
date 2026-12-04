// Reply plan creation, fallback deliverable selection, segmented outbox sending, retries and snapshot cleanup.
import type { Context } from "@earendil-works/chord/context";
import type { AssistantMessage } from "@earendil-works/pi-ai";
import { AssistantEntry, type Conversation, type ConversationId, type Harness, type SettledSubmissionRecord, type UserInput } from "@earendil-works/pi-durable";
import { deleteSnapshots, fallbackSlots, fileDigest, releasableSnapshots } from "../agent/deliverables.ts";
import { describeRequestFailure, RequestStopped } from "../agent/failure.ts";
import { SendNotConfirmed, transferFile } from "../agent/send-tools.ts";
import type { AsyncSemaphore } from "../core/async-semaphore.ts";
import { memberArtifacts, userTmp, type Layout, type Scope } from "../core/layout.ts";
import { waitFor } from "../core/lifecycle.ts";
import { type Send, type SendOutcome, splitText, textMessage } from "../integrations/open-platform/messages.ts";
import { LinkUnavailable, type RelayConfig } from "../integrations/relay.ts";
import type { Attention } from "./attention.ts";
import type { CloseoutTiming } from "./closeout.ts";
import { type ControlWatermark, InboxDoc, type InboxItem, receivedBefore } from "./inbox.ts";
import { lateMinutes, type Outbound, replyMessage, replySegments, sendNotice, targetOf } from "./outbound.ts";
import {
  type Delivery, deliveryEnd, type DeliveryPart, deliveryRetryDelay, fileSendOutcome,
  type MemberRecords, memberRecords, openPart, recordsOf, type ReplyContext, type RequestRecord, undelivered,
} from "./records.ts";
import { clearRunning, markRunning } from "./running-requests.ts";
import { sendChannel } from "./send.ts";
import type { SpaceHarnesses } from "./spaces.ts";
import { type AbortReason, type RunWatchdog, taskNumber, taskText } from "./watchdog.ts";

const lateNotice = (minutes: number) => `这条消息是大约 ${minutes} 分钟前发的，服务刚维护完才收到，现在开始处理。`;

/** A final reply: its segments (the first one leads), then one text part per link note. */
function replyDelivery(reply: ReplyContext, body: string, notes: readonly unknown[], now: number): Delivery {
  const parts: DeliveryPart[] = replySegments(reply, body).map((segment, index) => ({
    id: `m${index}`, kind: "markdown", body: segment, ...(index === 0 ? { lead: true as const } : {}), state: "pending", attempts: 0,
  }));
  notes.forEach((_, note) => parts.push({ id: `l${note}`, kind: "links", note, state: "pending", attempts: 0 }));
  return { kind: "reply", createdAt: now, parts };
}

/** A terminal error is delivered like a reply: it leads (with the @ in a group) and keeps the run's link notes. */
const failureDelivery = replyDelivery;

const textOf = (message: AssistantMessage | undefined) =>
  (message?.content ?? []).filter((part): part is { type: "text"; text: string } => part.type === "text").map((part) => part.text).join("").trim();

type DeliveryMember = {
  readonly key: string;
  readonly scope: Scope;
  readonly phone: string;
  cancelBefore?: ControlWatermark;
  deciding: Set<Promise<void>>;
  current?: { requestId: string; startedAt: number; deadlineError?: AbortReason };
  readonly aborted: Map<string, AbortReason>;
  withdrawals: number;
  readonly delivery: AsyncSemaphore;
  uses: number;
};

export class OutboxDelivery<TMember extends DeliveryMember = DeliveryMember> {
  readonly #layout: Layout;
  readonly #outbound: Outbound;
  readonly #relay: RelayConfig | null;
  readonly #limits: { readonly deliveryRetryMs: readonly number[]; readonly deliveryWindowMs: number };
  readonly #context: Context;
  readonly #closingSignal: AbortSignal;
  readonly #spaces: SpaceHarnesses;
  readonly #attention: Attention;
  readonly #track: (work: Promise<unknown>) => void;
  readonly #report: (error: unknown) => void;
  readonly #acquireMember: (scope: Scope, phone: string) => TMember;
  readonly #pruneMember: (member: TMember) => void;
  readonly #timers = new Map<string, ReturnType<typeof setTimeout>>();

  constructor(options: {
    layout: Layout;
    outbound: Outbound;
    relay: RelayConfig | null;
    limits: { readonly deliveryRetryMs: readonly number[]; readonly deliveryWindowMs: number };
    context: Context;
    closingSignal: AbortSignal;
    spaces: SpaceHarnesses;
    attention: Attention;
    track: (work: Promise<unknown>) => void;
    report: (error: unknown) => void;
    acquireMember: (scope: Scope, phone: string) => TMember;
    pruneMember: (member: TMember) => void;
  }) {
    this.#layout = options.layout;
    this.#outbound = options.outbound;
    this.#relay = options.relay;
    this.#limits = options.limits;
    this.#context = options.context;
    this.#closingSignal = options.closingSignal;
    this.#spaces = options.spaces;
    this.#attention = options.attention;
    this.#track = options.track;
    this.#report = options.report;
    this.#acquireMember = options.acquireMember;
    this.#pruneMember = options.pruneMember;
  }

  clearTimers(): void {
    for (const timer of this.#timers.values()) clearTimeout(timer);
    this.#timers.clear();
  }

  async notify(reply: ReplyContext, text: string): Promise<void> {
    const sent = await sendNotice(this.#outbound, reply, text, { signal: this.#closingSignal })
      .catch((error) => { this.#report(error); return false; });
    if (!sent && !this.#closingSignal.aborted) this.#report(new Error(`回执未送达 - 会话: ${reply.receiveId}, 消息: ${reply.msgUid}`));
  }

  async releaseSnapshots(harness: Harness, member: { readonly scope: Scope; readonly phone: string }, requestId: string): Promise<void> {
    try {
      const record = (await memberRecords(harness, member.phone, this.#context)).requests[requestId];
      if (record?.closedAt === undefined) return;
      await deleteSnapshots(
        releasableSnapshots(record),
        memberArtifacts(this.#layout, member.scope, member.phone),
      );
    } catch (error) {
      if (!this.#closingSignal.aborted) this.#report(error);
    }
  }

  /** Run one inbox item through submission, watchdog observation, settlement and delivery kickoff. */
  async processInboxItem(params: {
    harness: Harness;
    conversation: Conversation;
    member: TMember;
    item: InboxItem;
    submitted: () => void;
    watchdog: RunWatchdog;
    limits: { runTimeoutMs: number; modelIdleMs: number; modelResponseMs: number };
    contextWindow: number;
    closeout?: CloseoutTiming;
    unanswered?: (request: { scope: Scope; phone: string; message: { msgUid: string; text: string; receivedAt: number } }) => Promise<string | undefined>;
    buildInput: (records: Readonly<MemberRecords>) => Promise<UserInput>;
    closeItem: (conversationId: ConversationId, requestId: string, outcome: { cancelled?: boolean; delivery?: Delivery }) => Promise<boolean>;
    syncStats: () => Promise<void>;
    log: (line: string) => void;
  }): Promise<void> {
    const { harness, conversation, member, item, submitted, watchdog, limits } = params;
    const records = await memberRecords(harness, member.phone, this.#context);
    const record = records.requests[item.requestId];
    if (record === undefined) {
      submitted();
      await params.closeItem(conversation.id, item.requestId, { cancelled: true });
      this.#report(new Error(`任务记录缺失，已移除 - ${taskText(member, item.requestId)}`));
      return;
    }
    const settle = async (settled: SettledSubmissionRecord) => {
      const waitDecided = async () => {
        while (member.deciding.size && !receivedBefore(item, member.cancelBefore)) {
          await waitFor(Promise.race(member.deciding), this.#closingSignal);
        }
      };
      const checkCancelled = async () => {
        const state = await harness.snapshot(InboxDoc, conversation.id, this.#context);
        const current = state?.items.find(x => x.requestId === item.requestId);
        return item.cancelled === true || current?.cancelled === true
          || receivedBefore(item, member.cancelBefore) || receivedBefore(item, state?.cancelBefore);
      };
      await waitDecided();
      const cancelled = await checkCancelled();
      const submissionId = settled.id.toString(), aborted = member.aborted.get(submissionId);
      const latestRecord = (await memberRecords(harness, member.phone, this.#context)).requests[item.requestId];
      if (latestRecord === undefined) throw new Error(`任务记录缺失 - ${taskText(member, item.requestId)}`);
      const delivery = cancelled ? undefined : await this.planSettled({
        harness, member, item, record: latestRecord, settled, aborted,
        closeout: params.closeout, unanswered: params.unanswered,
        diagnoseFailure: () => watchdog.diagnoseFailure(harness, conversation, settled, item, params.contextWindow),
        canUseFallback: async () => { await waitDecided(); return !(await checkCancelled()); },
      });
      await waitDecided();
      const stopped = await params.closeItem(conversation.id, item.requestId, {
        cancelled: cancelled || receivedBefore(item, member.cancelBefore),
        ...(delivery ? { delivery } : {}),
      });
      member.aborted.delete(submissionId);
      await params.syncStats();
      params.log(`任务结束 - ${taskText(member, item.requestId)}, 结果: ${settled.status}${"reason" in settled && settled.reason ? `/${settled.reason}` : ""}`);
      if (delivery && !stopped) await this.autoDeliver(member, item.requestId);
    };

    const reply = record.reply;
    const previous = item.startedAt !== undefined || item.cancelled === true
      ? await harness.commit((tx) => tx.submissionByRequest(conversation.id, item.requestId), this.#context) : undefined;
    if (previous?.status === "done" || previous?.status === "unanswered") {
      if (member.current?.deadlineError) watchdog.markAborted(member, previous.id.toString(), member.current.deadlineError, member.current.startedAt);
      submitted();
      await settle(previous);
      return;
    }
    const expired = item.cancelled === true ? undefined : watchdog.totalTimeout(item.requestId, item.startedAt);
    if ((item.cancelled === true || expired !== undefined) && previous === undefined) {
      submitted();
      const delivery = expired === undefined ? undefined : failureDelivery(reply, describeRequestFailure(expired.error), [], Date.now());
      const stopped = await params.closeItem(conversation.id, item.requestId, { cancelled: item.cancelled === true, ...(delivery ? { delivery } : {}) });
      if (delivery && !stopped) await this.autoDeliver(member, item.requestId);
      return;
    }
    if (expired && previous) {
      watchdog.markAborted(member, previous.id.toString(), expired, item.startedAt!);
      await conversation.abort(this.#context);
    }
    const startedAt = item.startedAt ?? Date.now();
    if (item.startedAt === undefined) {
      await harness.commit(async (tx) => {
        const stored = (await tx.doc(InboxDoc, conversation.id)).items.find((each) => each.requestId === item.requestId);
        if (stored !== undefined) stored.startedAt = startedAt;
      }, this.#context);
      const late = lateMinutes(reply);
      if (late !== undefined) this.#track(sendNotice(this.#outbound, reply, lateNotice(late), { signal: this.#closingSignal }).catch(() => false));
    }
    if (member.current?.requestId !== item.requestId) member.current = { requestId: item.requestId, startedAt };
    markRunning(member.scope, member.phone, taskNumber(item.requestId));
    params.log(`任务开始 - ${taskText(member, item.requestId)}, 总时限: ${limits.runTimeoutMs / 1000}秒, `
      + `模型无进展时限: ${limits.modelIdleMs / 1000}秒, 单次模型响应时限: ${limits.modelResponseMs / 1000}秒`);
    try {
      const content = await params.buildInput(records);
      const submission = await conversation.submit({ type: "input", content, requestId: item.requestId }, this.#context);
      submitted();
      const settled = await watchdog.watch(harness, conversation, member, submission, item.cancelled === true ? undefined : startedAt);
      await settle(settled);
    } finally {
      member.current = undefined;
      clearRunning(member.scope, member.phone, taskNumber(item.requestId));
    }
  }

  /** Build the delivery plan (reply, failure, or closeout fallback) for a settled non-cancelled run. */
  async planSettled(params: {
    harness: Harness;
    member: { readonly scope: Scope; readonly phone: string };
    item: InboxItem;
    record: Readonly<RequestRecord>;
    settled: SettledSubmissionRecord;
    aborted: AbortReason | undefined;
    closeout: CloseoutTiming | undefined;
    unanswered?: (request: { scope: Scope; phone: string; message: { msgUid: string; text: string; receivedAt: number } }) => Promise<string | undefined>;
    diagnoseFailure: () => Promise<Error>;
    canUseFallback: () => Promise<boolean>;
  }): Promise<Delivery | undefined> {
    const { harness, member, item, record, settled, aborted, closeout } = params;
    const now = Date.now();
    let failure: string | undefined;
    let delivery: Delivery | undefined;
    if (aborted !== undefined) {
      failure = describeRequestFailure(aborted.error);
    } else if (settled.status === "done") {
      const answer = settled.type === "input" && settled.answer !== undefined
        ? await harness.commit(async (tx) => (await tx.entry(AssistantEntry, settled.answer!))?.model?.[0] as AssistantMessage | undefined, this.#context)
        : undefined;
      const text = textOf(answer), sent = record.files.some(file => fileSendOutcome(file) !== undefined);
      if (!text && !record.notes.length && !sent) failure = describeRequestFailure(new RequestStopped("Pi 未返回回复", "no_reply"));
      else delivery = replyDelivery(record.reply, text || (record.notes.length ? "文件的下载链接在下面。" : "文件发给你了，没收到的话跟我说一声。"), record.notes, now);
    } else if (settled.status === "unanswered") {
      failure = describeRequestFailure(await params.diagnoseFailure());
    }
    if (failure !== undefined) {
      const formatFailure = async () => {
        if (!params.unanswered || this.#closingSignal.aborted) return failure!;
        const added = await params.unanswered({
          scope: member.scope,
          phone: member.phone,
          message: { msgUid: record.reply.msgUid, text: item.content, receivedAt: record.reply.receivedAt },
        }).catch(error => { this.#report(error); return undefined; });
        return added ? `${failure!}\n\n${added}` : failure!;
      };
      if (closeout && !this.#closingSignal.aborted) {
        if (await params.canUseFallback()) {
          delivery = await this.#fallback(record, await formatFailure(), closeout.fallbackMs, now);
        }
      } else {
        delivery = failureDelivery(record.reply, await formatFailure(), record.notes, now);
      }
    }
    return delivery;
  }

  /**
   * Send what is due of a request's delivery under the member's delivery lock, then plan the next look: a failed part
   * is tried again when its wait is over, and the delivery is given up when its window ends.
   */
  async autoDeliver(member: TMember, requestId: string): Promise<void> {
    const key = `${member.key}\u0000${requestId}`;
    clearTimeout(this.#timers.get(key));
    this.#timers.delete(key);
    member.uses++;
    try {
      const release = await member.delivery.acquire(this.#closingSignal);
      try {
        const handle = await this.#spaces.acquire(member.scope);
        try {
          const next = await this.#sendDelivery(handle.harness, member, requestId);
          if (next !== undefined) this.#deliverAt(member, requestId, next);
        } finally { handle.release(); }
      } finally { release(); }
    } catch (error) {
      if (this.#closingSignal.aborted) return;
      this.#report(error);
      this.#deliverAt(member, requestId, Date.now() + deliveryRetryDelay(1, this.#limits.deliveryRetryMs));
    } finally {
      member.uses--;
      this.#pruneMember(member);
    }
  }

  /** One timer per delivery. It takes the member again when it fires: the in-memory state may be pruned meanwhile. */
  #deliverAt(member: TMember, requestId: string, at: number): void {
    if (this.#closingSignal.aborted) return;
    const key = `${member.key}\u0000${requestId}`;
    clearTimeout(this.#timers.get(key));
    const { scope, phone } = member;
    const timer = setTimeout(() => {
      this.#timers.delete(key);
      if (!this.#closingSignal.aborted) this.#track(this.autoDeliver(this.#acquireMember(scope, phone), requestId));
    }, Math.max(0, at - Date.now()));
    timer.unref?.();
    this.#timers.set(key, timer);
  }

  async #fallback(record: Readonly<RequestRecord>, failure: string, fallbackMs: number, now: number): Promise<Delivery> {
    const candidates = await this.#validCandidates(record);
    const sendOf = (sha256: string) => record.files.find(f => f.sha256 === sha256);
    const descriptions = candidates.map(x => {
      const file = sendOf(x.sha256), outcome = fileSendOutcome(file);
      const status = outcome === "uncertain" ? "可能已经发给你了" : outcome !== "sent" ? "" : file!.state === "sent" ? "刚才已经发给你了" : "下载链接在后面";
      const marks = [x.auto || x.status === "checked" ? "" : "草稿", status].filter(Boolean).join("，");
      return `· 《${x.name}》${marks ? `（${marks}）` : ""}${!x.auto && x.issues.length ? `：已知问题有${x.issues.join("、")}` : ""}`;
    });
    const rejected = record.deliverables.some(x => x.status === "rejected" || !x.complete);
    const saved = candidates.length > 0 && candidates.every(x => x.auto);
    const text = [
      failure,
      saved ? "先把已经生成的文件发给你：" : candidates.length ? "先把已经做好的版本发给你：" : record.deliverables.length ? "这次没有可以发给你的文件。" : "",
      ...descriptions,
      rejected ? "有的版本有错误或者不完整，没有发。" : "",
      saved ? "这些文件还没有检查过，用之前请自己看一遍。" : candidates.some(x => x.status === "draft") ? "其中有没检查完的草稿，用之前请自己看一遍。" : "",
    ].filter(Boolean).join("\n");
    const delivery = failureDelivery(record.reply, text, record.notes, now);
    candidates.forEach((x, index) => {
      delivery.parts.push({
        id: `f${index}`, kind: "file", file: { name: x.name, path: x.path, size: x.size, sha256: x.sha256 },
        state: fileSendOutcome(sendOf(x.sha256)) ?? "pending", attempts: 0,
      });
    });
    const files = delivery.parts.some(part => part.kind === "file" && openPart(part));
    return { ...delivery, kind: "fallback", ...(files ? { deadline: now + fallbackMs } : {}) };
  }

  /** Per slot the best version whose snapshot still matches. */
  async #validCandidates(record: Readonly<RequestRecord>): Promise<RequestRecord["deliverables"]> {
    const selected: RequestRecord["deliverables"] = [];
    for (const versions of fallbackSlots(record)) {
      for (const version of versions) {
        try { if (await fileDigest(version.path, this.#closingSignal) === version.sha256) { selected.push(version); break; } }
        catch { this.#closingSignal.throwIfAborted(); }
      }
    }
    return selected;
  }

  /**
   * Send the due parts of one delivery, part by part. Resolves to when it needs another look (a retry, or the end of its
   * window), or undefined when nothing is left to do.
   */
  async #sendDelivery(harness: Harness, member: TMember, requestId: string): Promise<number | undefined> {
    const epoch = member.withdrawals;
    const read = async () => (await memberRecords(harness, member.phone, this.#context)).requests[requestId];
    const record = await read();
    if (record === undefined) return undefined;
    if (!undelivered(record)) { await this.releaseSnapshots(harness, member, requestId); return undefined; }
    const end = deliveryEnd(record.delivery!, this.#limits.deliveryWindowMs);
    const now = Date.now();
    if (end <= now) { await this.#expire(harness, member, requestId); return undefined; }
    const signal = AbortSignal.any([this.#closingSignal, AbortSignal.timeout(end - now)]);
    const due = (part: Readonly<DeliveryPart>) =>
      part.state === "pending" || (part.state === "failed" && part.retryAt !== undefined && part.retryAt <= Date.now());
    const step = async (planned: Readonly<DeliveryPart>, send?: Send): Promise<"next" | "stop" | "abort"> => {
      if (!openPart(planned)) return "next";
      if (!due(planned)) return planned.kind === "file" ? "next" : "stop";
      if (member.withdrawals !== epoch || signal.aborted) return "abort";
      const started = await harness.commit(async tx => {
        const stored = (await recordsOf(tx, member.phone)).requests[requestId]?.delivery;
        const part = stored?.parts.find(x => x.id === planned.id);
        if (stored?.abandoned !== undefined || part === undefined || !due(part)) return false;
        part.state = "sending"; part.attempts++; part.at = Date.now(); delete part.error; delete part.retryAt;
        return true;
      }, this.#context);
      if (!started) return "abort";
      const outcome = await this.#sendPart(member, record, planned, signal, send);
      const retryAt = await harness.commit(async tx => {
        const part = (await recordsOf(tx, member.phone)).requests[requestId]?.delivery?.parts.find(x => x.id === planned.id);
        if (part === undefined) return undefined;
        const now = Date.now();
        part.state = outcome.state; part.at = now;
        if (outcome.error === undefined) delete part.error; else part.error = outcome.error;
        if (outcome.state === "failed" && outcome.final !== true) part.retryAt = now + deliveryRetryDelay(part.attempts, this.#limits.deliveryRetryMs);
        return part.retryAt;
      }, this.#context);
      if (outcome.state === "sent") return "next";
      const result = outcome.state === "uncertain" ? "结果不确定，按已发出处理" : retryAt === undefined ? "失败，不再重试" : `失败，${Math.ceil((retryAt - Date.now()) / 1000)} 秒后重试`;
      this.#report(new Error(`交付${result} - ${taskText(member, requestId)}, 分段: ${planned.id}, ${outcome.error ?? ""}`));
      return retryAt !== undefined && planned.kind !== "file" ? "stop" : "next";
    };
    const parts = record.delivery!.parts;
    for (let index = 0; index < parts.length;) {
      let verdict: "next" | "stop" | "abort";
      if (parts[index]!.kind === "markdown") {
        // Consecutive text segments hold the conversation's send order: only the first carries the summary and @.
        let last = index;
        while (last < parts.length && parts[last]!.kind === "markdown") last++;
        const run = parts.slice(index, last);
        index = last;
        verdict = await this.#outbound.sequence(targetOf(record.reply), async send => {
          for (const planned of run) {
            const each = await step(planned, send);
            if (each !== "next") return each;
          }
          return "next" as const;
        }, signal).catch(error => { if (signal.aborted) return "abort" as const; throw error; });
      } else verdict = await step(parts[index++]!);
      if (verdict !== "next") break;
    }
    if (this.#closingSignal.aborted) return undefined;
    const after = await read();
    if (after === undefined || !undelivered(after)) { await this.releaseSnapshots(harness, member, requestId); return undefined; }
    const retries = after.delivery!.parts.flatMap(part => part.state === "failed" && part.retryAt !== undefined ? [part.retryAt] : []);
    return Math.min(retries.length ? Math.min(...retries) : Date.now() + 1000, end);
  }

  /** The window of a delivery passed with parts unsent: give it up and free the snapshots it kept. */
  async #expire(harness: Harness, member: TMember, requestId: string): Promise<void> {
    const left = await harness.commit(async tx => {
      const record = (await recordsOf(tx, member.phone)).requests[requestId];
      if (record?.delivery === undefined || !undelivered(record)) return undefined;
      record.delivery.abandoned = { at: Date.now(), reason: "expired" };
      return record.delivery.parts.filter(openPart).length;
    }, this.#context);
    if (left === undefined) return;
    this.#attention.note("deliveryAbandoned", member.scope);
    this.#report(new Error(`交付超时放弃 - ${taskText(member, requestId)}, 未发出的分段: ${left}`));
    await this.releaseSnapshots(harness, member, requestId);
  }

  async #sendPart(
    member: TMember,
    record: Readonly<RequestRecord>,
    part: Readonly<DeliveryPart>,
    signal: AbortSignal,
    held?: Send,
  ): Promise<{ state: "sent" | "failed" | "uncertain"; error?: string; final?: true }> {
    const reply = record.reply, target = targetOf(reply), options = { replyMsgId: reply.msgUid, signal };
    let dispatched = false;
    const settle = (outcome: SendOutcome) => outcome.status === "sent" ? { state: "sent" as const } : { state: outcome.status, error: outcome.reason };
    try {
      if (part.kind === "markdown") {
        dispatched = true;
        const message = replyMessage(reply, part.body ?? "", part.lead === true);
        return settle(await (held ? held(message, options) : this.#outbound.send(target, message, options)));
      }
      if (part.kind === "links") {
        const note = part.note === undefined ? undefined : record.notes[part.note];
        if (!note) return { state: "failed", error: "外链说明缺失", final: true };
        const segments = splitText(await this.#outbound.links([note], signal));
        if (segments.length !== 1) return { state: "failed", error: "外链说明超过单条消息上限", final: true };
        dispatched = true;
        return settle(await this.#outbound.send(target, textMessage(segments[0]!), options));
      }
      const file = part.file!;
      let digest: string;
      try { digest = await fileDigest(file.path, signal); }
      catch (error) { if ((error as NodeJS.ErrnoException).code === "ENOENT") return { state: "failed", error: "快照文件已不存在", final: true }; throw error; }
      if (digest !== file.sha256) return { state: "failed", error: "快照摘要不一致，拒绝发送", final: true };
      const transfer = await transferFile({ kind: "local", path: file.path, size: file.size }, file.name, {
        channel: sendChannel(this.#outbound, reply), relay: this.#relay, tempDir: userTmp(this.#layout, member.scope, member.phone),
      }, signal, () => { dispatched = true; });
      if (transfer.mode === "direct") return { state: "sent" };
      dispatched = true;
      return settle(await this.#outbound.send(target, textMessage(transfer.note), options));
    } catch (error) {
      if (error instanceof LinkUnavailable) return { state: "failed", error: error.message, final: true };
      const uncertain = error instanceof SendNotConfirmed ? error.uncertain : dispatched;
      return { state: uncertain ? "uncertain" : "failed", error: String(error) };
    }
  }
}
