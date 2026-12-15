// The message lifecycle on the Durable engine: admission, member workers, controls, replies, watchdog and maintenance.
import { randomUUID } from "node:crypto";
import { lstat } from "node:fs/promises";
import { resolve } from "node:path";
import type { Database } from "bun:sqlite";
import type { Context } from "@earendil-works/chord/context";
import { BACKGROUND_CONTEXT, withCancel } from "@earendil-works/chord/context";
import type { Conversation, ConversationId, EntryDraft, Extension, Harness } from "@earendil-works/pi-durable";
import { canonicalCommand, HELP_TEXT, unknownCommandText } from "../agent/commands.ts";
import type { AgentModuleDefinition } from "../agent/modules.ts";
import { ensureStorageIdentity } from "../agent/storage-identity.ts";
import { AsyncSemaphore } from "../core/async-semaphore.ts";
import type { AuxiliaryConfig } from "../core/auxiliary-config.ts";
import { MAX_ACTIVE_REQUESTS, MEMBER_IDLE_MS } from "../core/config.ts";
import { memberArtifacts, scopeKey, spaceDatabase, type Layout, type Scope } from "../core/layout.ts";
import { waitFor } from "../core/lifecycle.ts";
import type { McpTools } from "../integrations/mcp.ts";
import type { RelayConfig } from "../integrations/relay.ts";
import {
  ATTACHMENT_LIMITS, AttachmentDownloads, type AttachmentEvent, type AttachmentLimits, type AttachmentSource,
  attachmentLabel, type HeldDecision, removeAttachmentFiles, type SettledAttachment, settleHeld,
} from "./attachments.ts";
import { Attention, type AttentionStatus } from "./attention.ts";
import { AuxiliaryBudget } from "./auxiliary.ts";
import { validateCloseout, type CloseoutTiming } from "./closeout.ts";
import { OutboxDelivery } from "./delivery-runner.ts";
import type { ControlTicket } from "./door.ts";
import { memberConversation, MemberDirectory } from "./identity.ts";
import {
  commitAttachmentRegistration, commitCloseInboxItem, commitControlAdmission, commitInboxAdmission,
  commitManualCompactionAdmission, type ControlCommand, controlReceiptText, type ControlWatermark,
  executeStoredControlOnce, inboxItems, maxWatermark, pendingControls, settleManualCompaction,
} from "./inbox.ts";
import { awaitBoundAttachments, buildRequestContent } from "./inline-images.ts";
import type { ModelSelection } from "./models.ts";
import type { Outbound } from "./outbound.ts";
import {
  type Attachment, type Delivery, DELIVERY_RETRY_DELAYS_MS, DELIVERY_WINDOW_MS,
  type MemberRecords, memberRecords, recordsOf, type ReplyContext,
} from "./records.ts";
import { clearRunning } from "./running-requests.ts";
import { buildSpaceHarnessOptions, openTimingText, SpaceMaintainer, type SpaceRuntime } from "./space-maintainer.ts";
import { SpaceHarnesses } from "./spaces.ts";
import type { DurableStorageFailure } from "./storage-failure.ts";
import { memberPlaces } from "./tools.ts";
import { type AbortReason, RunCapacity, RunWatchdog, taskNumber } from "./watchdog.ts";

const queueFull = (limit: number) => `你已经有 ${limit} 条消息在排队，这条没有收下，请过一会儿再发。`;
const ACKNOWLEDGED = "收到，正在处理。等得久的话可以发 /status 看进度。";
const SLOW_NOTICE = "正在处理，请稍候（可发 /status 查看进度，或 /stop 取消）。";
const COMPACTING_NOTICE = "📦 正在整理上下文，完成后会通知你。";
const CAPACITY_FULL = "⚠️ 现在处理不过来，这条消息没有收下，也不会自动处理，请过一会儿再发。";
const SEEN_LIMIT = 20_000;

export interface ServiceLimits {
  activeRequests: number; runTimeoutMs: number; modelIdleMs: number; modelResponseMs: number;
  queue: number; heartbeatMs: number; resultRetentionMs: number; memberIdleMs: number;
  deliveryRetryMs: readonly number[]; deliveryWindowMs: number; slowOpenMs: number;
}

export interface DurableServiceOptions {
  layout: Layout; selection: ModelSelection; modules: readonly AgentModuleDefinition[]; relay: RelayConfig | null;
  outbound: Outbound;
  attachments?: { source: AttachmentSource; limits?: Partial<AttachmentLimits> };
  auxiliary?: AuxiliaryConfig; mcp?: McpTools; venvDir?: string;
  limits: Omit<ServiceLimits, "activeRequests" | "queue" | "heartbeatMs" | "resultRetentionMs" | "memberIdleMs" | "deliveryRetryMs" | "deliveryWindowMs" | "slowOpenMs"> & Partial<ServiceLimits>;
  closeout?: CloseoutTiming; acknowledge?: { idleMs: number }; slowNoticeMs?: number; stateDb?: Database;
  extensions?: (scope: Scope) => readonly Extension[];
  memberExtensions?: { install(scope: Scope): readonly Extension[]; selected(scope: Scope, phone: string): readonly string[] };
  unanswered?: (request: { scope: Scope; phone: string; message: { msgUid: string; text: string; receivedAt: number } }) => Promise<string | undefined>;
  materials?: boolean; maxIdleSpaces?: number; context?: Context;
  onReport?: (error: unknown) => void; onFatal?: (error: DurableStorageFailure) => void; onLog?: (line: string) => void;
}

export interface Inbound { scope: Scope; phone: string; content: string; reply: ReplyContext }
export type InboundAttachment = Omit<Inbound, "content"> & { attachment: AttachmentEvent; ask?: string };
export type AttachResult = { status: "accepted"; attachment: string } | { status: "duplicate" } | { status: "full"; message: string };
export type AdmitResult = { status: "accepted" } | { status: "duplicate" } | { status: "full"; message: string; reason?: "capacity" };

type ArrivalPoint = { knownEpoch: number | undefined; receivedAt: number };
type RetryInfo = { attempt: number; nextAt: number; message: string };
type ControlReceipt = { scope: Scope; phone: string; requestId: string; ticket?: ControlTicket };
type ControlSource = { msgUid: string; reply?: ReplyContext; waiting?: string[] };

type MemberState = {
  readonly key: string; readonly scope: Scope; readonly phone: string;
  conversationId?: number; worker?: Promise<void>; again: boolean;
  cancelBefore?: ControlWatermark; clearBefore?: ControlWatermark;
  gate?: Promise<void>; deciding: Set<Promise<void>>; starting?: Promise<void>;
  controls: Promise<unknown>; admission: AsyncSemaphore; admitting: Map<string, ArrivalPoint>;
  replaying?: Promise<void>; workProgress: number; workerRetry?: RetryInfo; controlRetry?: RetryInfo;
  current?: { requestId: string; startedAt: number; deadlineError?: AbortReason };
  aborted: Map<string, AbortReason>; withdrawals: number; delivery: AsyncSemaphore;
  attachmentWaiters: Set<() => void>; uses: number; lastUsed: number;
};

/** The message service of the process (src/server/app.ts creates one). */
export class DurableService {
  readonly #options: DurableServiceOptions;
  readonly #auxiliaryBudget: AuxiliaryBudget;
  readonly #limits: ServiceLimits;
  readonly #outbound: Outbound;
  readonly #context: Context;
  readonly #cancel: (reason?: unknown) => void;
  readonly #closing = new AbortController();
  readonly #members = new Map<string, MemberState>();
  readonly #runtimes = new Map<string, SpaceRuntime>();
  readonly #spaceEpochs = new Map<string, number>();
  readonly #firstEpochs = new Map<string, number>();
  readonly #preparingSpaces = new Set<string>();
  readonly #receipts = new Map<string, ControlReceipt>();
  readonly #spaces: SpaceHarnesses;
  readonly #background = new Set<Promise<unknown>>();
  readonly #capacity: RunCapacity;
  readonly #seen = new Set<string>();
  readonly #slowNotified = new Set<string>();
  readonly #downloads?: AttachmentDownloads;
  readonly #attachmentWaits = new Map<string, number>();
  readonly #attention = new Attention();
  readonly #watchdog: RunWatchdog;
  readonly #delivery: OutboxDelivery<MemberState>;
  readonly #maintainer: SpaceMaintainer<MemberState>;
  #lastArrival = 0;
  #fatalError?: DurableStorageFailure;

  constructor(options: DurableServiceOptions) {
    this.#options = options;
    this.#auxiliaryBudget = new AuxiliaryBudget(options.auxiliary?.maxConcurrent ?? 2);
    this.#limits = {
      activeRequests: MAX_ACTIVE_REQUESTS, queue: 8, heartbeatMs: 60_000, resultRetentionMs: 7 * 24 * 3600_000,
      memberIdleMs: MEMBER_IDLE_MS, deliveryRetryMs: DELIVERY_RETRY_DELAYS_MS, deliveryWindowMs: DELIVERY_WINDOW_MS, slowOpenMs: 1_000, ...options.limits,
    };
    if (!Number.isSafeInteger(this.#limits.activeRequests) || this.#limits.activeRequests < 1) throw new Error("普通请求总容量必须是正整数");
    this.#outbound = options.outbound;
    if (options.closeout) validateCloseout(options.closeout, this.#limits.runTimeoutMs);
    const cancellable = withCancel(options.context ?? BACKGROUND_CONTEXT);
    this.#context = cancellable.context;
    this.#cancel = cancellable.cancel;
    this.#capacity = new RunCapacity(this.#limits.activeRequests, this.#closing.signal);
    const attachmentLimits = options.attachments ? { ...ATTACHMENT_LIMITS, ...options.attachments.limits } : undefined;
    this.#watchdog = new RunWatchdog({
      limits: this.#limits, context: this.#context, closingSignal: this.#closing.signal,
      log: (line) => this.#log(line), report: (error) => this.#report(error),
    });
    this.#maintainer = new SpaceMaintainer<MemberState>({
      layout: options.layout, context: this.#context, closingSignal: this.#closing.signal,
      resultRetentionMs: this.#limits.resultRetentionMs, attachmentRetentionMs: attachmentLimits?.retentionMs,
      attention: this.#attention, report: (error) => this.#report(error),
      hasActiveMemberInSpace: (scope) => [...this.#members.values()].some((state) => scopeKey(state.scope) === scopeKey(scope)
        && (state.uses || state.worker || state.gate || state.starting || state.replaying || state.current)),
      acquireMaintenanceMember: (scope, phone) => this.#member(scope, phone, 0),
      holdMember: (state) => this.#hold(state, false),
      pruneMember: (state, now) => this.#pruneMember(state, now),
      pruneAllMembers: (now) => { for (const member of this.#members.values()) this.#pruneMember(member, now); },
      discardAttachments: (space, phone, voided) => this.#discard(space, phone, voided),
      placesFor: (scope, phone) => memberPlaces(this.#placesOptions(), scope, phone),
    });
    this.#spaces = new SpaceHarnesses({
      layout: options.layout,
      harnessOptions: (scope) => buildSpaceHarnessOptions({
        scope, ...this.#placesOptions(), selection: options.selection, modules: options.modules,
        relay: options.relay, outbound: this.#outbound, closeout: options.closeout, runTimeoutMs: this.#limits.runTimeoutMs,
        materials: options.materials, auxiliary: options.auxiliary, auxiliaryBudget: this.#auxiliaryBudget,
        mcp: options.mcp, extensions: options.extensions, memberExtensions: options.memberExtensions,
        context: this.#context, attention: this.#attention, runtimes: this.#runtimes, receipts: this.#receipts.values(),
        waitForRun: (phone, signal) => this.#capacity.waitForRun(memberKey(scope, phone), signal),
        dispatchError: (phone) => {
          const current = this.#members.get(memberKey(scope, phone))?.current;
          if (!current) return undefined;
          current.deadlineError ??= this.#watchdog.totalTimeout(current.requestId, current.startedAt);
          return current.deadlineError?.error;
        },
        report: (error) => this.#report(error),
      }),
      prepare: (harness, scope, context) => this.#prepare(harness, scope, context),
      pendingWork: (harness, _scope, context) => this.#maintainer.pendingWork(harness, context),
      ...(options.maxIdleSpaces === undefined ? {} : { maxIdle: options.maxIdleSpaces }),
      context: this.#context,
      onReport: (error) => this.#report(error),
      onFatal: (error) => this.#fatal(error),
      onClosed: (scope, harness) => this.#closedSpace(scope, harness),
      onOpened: (scope, timing) => {
        if (timing.total >= this.#limits.slowOpenMs) this.#log(openTimingText(scope, timing, this.#runtimes.get(scopeKey(scope))?.prepared));
      },
    });
    this.#maintainer.bindSpaces(this.#spaces);
    this.#delivery = new OutboxDelivery<MemberState>({
      layout: options.layout, outbound: this.#outbound, relay: options.relay, limits: this.#limits,
      context: this.#context, closingSignal: this.#closing.signal, spaces: this.#spaces, attention: this.#attention,
      track: (work) => this.#track(work), report: (error) => this.#report(error),
      acquireMember: (scope, phone) => this.#member(scope, phone), pruneMember: (member) => this.#pruneMember(member),
    });
    if (options.attachments) {
      this.#downloads = new AttachmentDownloads(options.attachments.source, {
        read: async (space, phone) => {
          const handle = await this.#spaces.acquire(space);
          try { return await memberRecords(handle.harness, phone, this.#context); } finally { handle.release(); }
        },
        update: async (space, phone, change) => {
          const handle = await this.#spaces.acquire(space);
          try { return await handle.harness.commit(async tx => change(await recordsOf(tx, phone)), this.#context); } finally { handle.release(); }
        },
        tempDir: (space, phone) => memberArtifacts(options.layout, space, phone),
        notify: (reply, text) => this.#track(this.#delivery.notify(reply, text)),
        report: error => this.#report(error),
      }, this.#closing.signal, attachmentLimits!);
    }
  }

  start(): Promise<Scope[]> { return this.#spaces.discover(); }
  attention(): AttentionStatus { return this.#attention.status(); }
  hasUserRequestCapacity(): boolean { return this.#capacity.hasCapacity(); }
  seen(msgUid: string): boolean { return this.#seen.has(msgUid); }
  maintain(now = Date.now()): Promise<void> { return this.#maintainer.maintain(now); }

  async records(scope: Scope, phone: string): Promise<Readonly<MemberRecords>> {
    const handle = await this.#spaces.acquire(scope);
    try { return structuredClone(await memberRecords(handle.harness, phone, this.#context)); }
    finally { handle.release(); }
  }

  async hasConversation(scope: Scope, phone: string): Promise<boolean> {
    const handle = await this.#spaces.acquire(scope);
    try { return (await handle.harness.snapshot(MemberDirectory, phone, this.#context)) !== undefined; }
    finally { handle.release(); }
  }

  /** Commit a message to the member's inbox with its receipt and run record; synchronous arrival reservation before any await. */
  async admit(message: Inbound): Promise<AdmitResult> {
    this.#assertRunning();
    const { scope, phone, content, reply } = message;
    if (this.#seen.has(reply.msgUid)) return { status: "duplicate" };
    const requestId = `msg:${randomUUID()}`, key = memberKey(scope, phone);
    if (!this.hasUserRequestCapacity()) return { status: "full", reason: "capacity", message: CAPACITY_FULL };
    this.#capacity.add(requestId, key);
    const arrival = this.#arrivalPoint(scope), member = this.#member(scope, phone);
    member.uses++;
    member.lastUsed = Date.now();
    member.admitting.set(requestId, arrival);
    const turn = member.admission.acquire(this.#closing.signal);
    let release: (() => void) | undefined, retained = false;
    try {
      release = await turn;
      await this.#maintainer.yieldToReclamation(scope);
      this.#assertRunning();
      await ensureStorageIdentity(this.#options.layout, scope, phone, this.#options.stateDb);
      const handle = await this.#spaces.acquire(scope);
      let outcome: Awaited<ReturnType<typeof commitInboxAdmission>>;
      try {
        const conversation = await this.#conversation(handle.harness, member);
        outcome = await commitInboxAdmission({
          harness: handle.harness, conversation, scope, phone, requestId, content, reply, receivedAt: arrival.receivedAt,
          resolveEpoch: (fallback) => this.#resolveEpoch(scope, arrival.knownEpoch, fallback || this.#runtimes.get(scopeKey(scope))!.epoch),
          memberWatermarks: member, isOverCapacity: () => this.#capacity.isOverCapacity(),
          queueLimit: this.#limits.queue, acknowledge: this.#options.acknowledge, context: this.#context,
        });
        retained = outcome.status === "added" && !outcome.cancelled;
      } finally { handle.release(); }
      if (outcome.status === "duplicate") { this.#remember(reply.msgUid); return { status: "duplicate" }; }
      if (outcome.status === "queue-full") return { status: "full", message: queueFull(this.#limits.queue) };
      if (outcome.status === "capacity-full") return { status: "full", reason: "capacity", message: CAPACITY_FULL };
      this.#remember(reply.msgUid);
      this.#maintainer.countAsk(scope, phone, requestId, outcome.createdAt);
      this.#discard(scope, phone, outcome.voided);
      if (outcome.idle) this.#track(this.#delivery.notify(reply, ACKNOWLEDGED));
      this.#kick(member);
      return { status: "accepted" };
    } finally {
      member.admitting.delete(requestId);
      if (!retained) this.#capacity.drop(requestId);
      member.uses--;
      release?.();
      this.#capacity.wake();
      this.#pruneMember(member);
    }
  }

  /** Register a direct-chat attachment in arrival order and start its download into `memberArtifacts`. */
  async attach(message: InboundAttachment): Promise<AttachResult> {
    this.#assertRunning();
    const { scope: space, phone, reply, attachment: event, ask } = message;
    if (this.#seen.has(reply.msgUid)) return { status: "duplicate" };
    const downloads = this.#downloads, limits = downloads?.limits ?? ATTACHMENT_LIMITS;
    const arrival = this.#arrivalPoint(space), member = this.#member(space, phone);
    member.uses++;
    member.lastUsed = Date.now();
    const turn = member.admission.acquire(this.#closing.signal);
    let release: (() => void) | undefined;
    try {
      release = await turn;
      await this.#maintainer.yieldToReclamation(space);
      this.#assertRunning();
      await ensureStorageIdentity(this.#options.layout, space, phone, this.#options.stateDb);
      const handle = await this.#spaces.acquire(space);
      let outcome: Awaited<ReturnType<typeof commitAttachmentRegistration>>;
      try {
        const conversation = await this.#conversation(handle.harness, member);
        outcome = await commitAttachmentRegistration({
          harness: handle.harness, conversation, phone, reply, event, receivedAt: arrival.receivedAt,
          resolveEpoch: (fallback) => this.#resolveEpoch(space, arrival.knownEpoch, fallback || this.#runtimes.get(scopeKey(space))!.epoch),
          memberWatermarks: member, limits, acceptDownloads: downloads !== undefined, context: this.#context,
        });
      } finally { handle.release(); }
      this.#remember(reply.msgUid);
      if (outcome.status === "duplicate") return { status: "duplicate" };
      if (outcome.status === "full") {
        return { status: "full", message: `${attachmentLabel(event)}没有收下：你之前发的 ${limits.memberCount} 个附件还没处理，请先发消息告诉我怎么处理。` };
      }
      const { attachment } = outcome;
      if (attachment.state === "pending") {
        downloads!.schedule(space, phone, attachment.id);
        this.#track(this.#delivery.notify(reply, ask === undefined ? `${attachmentLabel(attachment)}收到了，想让我怎么处理？` : `${attachmentLabel(attachment)}收到了。${ask}`));
      } else if (attachment.state === "rejected") this.#track(this.#delivery.notify(reply, `${attachmentLabel(attachment)}没有收下：${attachment.error}。`));
      return { status: "accepted", attachment: attachment.id };
    } finally {
      member.uses--;
      release?.();
      this.#pruneMember(member);
    }
  }

  async settleAttachments(scope: Scope, phone: string, decide: HeldDecision): Promise<Map<string, SettledAttachment>> {
    this.#assertRunning();
    const handle = await this.#spaces.acquire(scope);
    try { return await handle.harness.commit(async tx => settleHeld(await recordsOf(tx, phone), decide), this.#context); }
    finally { handle.release(); }
  }

  async note(scope: Scope, phone: string, requestId: string, entry: EntryDraft): Promise<void> {
    this.#assertRunning();
    const member = this.#member(scope, phone);
    member.uses++;
    member.lastUsed = Date.now();
    try {
      await this.#maintainer.yieldToReclamation(scope);
      await ensureStorageIdentity(this.#options.layout, scope, phone, this.#options.stateDb);
      const handle = await this.#spaces.acquire(scope);
      try {
        const conversation = await this.#conversation(handle.harness, member);
        await conversation.submit({ type: "write", requestId, entry }, this.#context);
      } finally { handle.release(); }
    } finally {
      member.uses--;
      this.#pruneMember(member);
    }
  }

  #discard(space: Scope, phone: string, voided: readonly Attachment[]): void {
    if (!voided.length) return;
    const ids = voided.map(attachment => attachment.id);
    this.#downloads?.cancel(ids);
    this.#track(
      removeAttachmentFiles(memberArtifacts(this.#options.layout, space, phone), ids).catch(error => this.#report(error)),
    );
  }

  async control(message: Inbound): Promise<string> {
    this.#assertRunning();
    const member = this.#member(message.scope, message.phone);
    member.uses++;
    try { return await this.#controlMessage(member, message); }
    finally { member.uses--; this.#pruneMember(member); }
  }

  async #controlMessage(member: MemberState, message: Inbound): Promise<string> {
    const { phone, scope, content, reply: context } = message;
    const command = canonicalCommand(content), arrival = this.#arrivalPoint(scope);
    member.lastUsed = Date.now();
    if (this.#seen.has(context.msgUid) && ["/stop", "/clear", "/compact"].includes(command)) return "";
    let reply: string;
    if (command === "/stop" || command === "/clear") {
      if (!await this.#stopOrClear(member, command, arrival, { msgUid: context.msgUid, reply: context })) return "";
      reply = controlReceiptText(scope, command);
    } else if (command === "/compact") {
      const admission = member.controls.then(async () => {
        await this.#maintainer.yieldToReclamation(scope);
        await ensureStorageIdentity(this.#options.layout, scope, phone, this.#options.stateDb);
        const handle = await this.#spaces.acquire(scope);
        try {
          await member.replaying;
          const conversation = await this.#conversation(handle.harness, member);
          const queued = await commitManualCompactionAdmission(handle.harness, conversation.id, phone, context.msgUid, this.#context);
          this.#remember(context.msgUid);
          return { handle, queued };
        } catch (error) { handle.release(); throw error; }
      });
      member.controls = admission.then(() => {}, () => {});
      const { handle, queued } = await admission;
      try {
        if (queued === undefined) return "";
        const compactTimer = setTimeout(() => {
          if (!this.#closing.signal.aborted) this.#track(this.#delivery.notify(context, COMPACTING_NOTICE));
        }, 800);
        compactTimer.unref?.();
        try { reply = await settleManualCompaction(handle.harness, queued, this.#context); }
        finally { clearTimeout(compactTimer); }
        await this.#maintainer.syncStats(handle.harness, member);
      } finally { handle.release(); }
    } else if (command === "/status") {
      reply = await this.#status(member);
    } else {
      reply = command === "/help" ? HELP_TEXT : unknownCommandText(content);
    }
    await this.#delivery.notify(context, reply);
    return reply;
  }

  async #stopOrClear(member: MemberState, command: ControlCommand, arrival: ArrivalPoint, source: ControlSource): Promise<boolean> {
    const { scope, phone } = member;
    const release = this.#hold(member), decision = Promise.withResolvers<void>();
    member.deciding.add(decision.promise);
    const decided = () => { member.deciding.delete(decision.promise); decision.resolve(); };
    const receipt: ControlReceipt = { scope, phone, requestId: `ctl:${randomUUID()}` };
    this.#receipts.set(receipt.requestId, receipt);
    receipt.ticket = this.#runtimes.get(scopeKey(scope))?.door.controlReceived(phone, receipt.requestId);
    const run = member.controls.then(async () => {
      await this.#maintainer.yieldToReclamation(scope);
      await ensureStorageIdentity(this.#options.layout, scope, phone, this.#options.stateDb);
      return this.#control(member, command, arrival, receipt, source, decided);
    });
    member.controls = run.catch(() => {});
    try { return await run; }
    finally {
      decided();
      this.#receipts.delete(receipt.requestId);
      if (receipt.ticket) this.#runtimes.get(scopeKey(scope))?.door.controlDropped(receipt.ticket);
      release();
    }
  }

  async halt(scope: Scope, phone: string): Promise<{ waiting: string[] }> {
    this.#assertRunning();
    const member = this.#member(scope, phone);
    member.uses++;
    try {
      const arrival = this.#arrivalPoint(scope), waiting: string[] = [];
      member.lastUsed = Date.now();
      await this.#stopOrClear(member, "/stop", arrival, { msgUid: `operator:${randomUUID()}`, waiting });
      return { waiting };
    } finally { member.uses--; this.#pruneMember(member); }
  }

  async #control(
    member: MemberState, command: ControlCommand, arrival: ArrivalPoint,
    receipt: ControlReceipt, source: ControlSource, decided: () => void,
  ): Promise<boolean> {
    const handle = await this.#spaces.acquire(member.scope);
    try {
      await member.replaying;
      this.#assertRunning();
      const { harness } = handle;
      const door = this.#runtimes.get(scopeKey(member.scope))!.door, ticket = receipt.ticket!;
      try {
        const admitted = await commitControlAdmission({
          harness, phone: member.phone, msgUid: source.msgUid, requestId: receipt.requestId,
          command, receivedAt: arrival.receivedAt, reply: source.reply,
          resolveEpoch: (fallback) => this.#resolveEpoch(member.scope, arrival.knownEpoch, fallback),
          context: this.#context,
        });
        this.#remember(source.msgUid);
        if (admitted === undefined) { decided(); return false; }
        const point: ControlWatermark = { epoch: admitted.epoch, receivedAt: arrival.receivedAt };
        member.withdrawals++;
        door.controlAdmitted(ticket, admitted.seq);
        member.cancelBefore = maxWatermark(member.cancelBefore, point);
        if (command === "/clear") member.clearBefore = maxWatermark(member.clearBefore, point);
        decided();
        for (const id of admitted.withdrawn) this.#track(this.#delivery.autoDeliver(member, id));
      } catch (error) {
        if (await door.controlUncertain(ticket, async () =>
          (await pendingControls(harness, this.#context)).find((control) => control.requestId === receipt.requestId)?.seq) === "retrying") {
          receipt.ticket = undefined;
        }
        throw error;
      }
      await this.#execute(harness, member, command, receipt.requestId, source.reply, source.waiting);
      return true;
    } finally { handle.release(); }
  }

  async #execute(
    harness: Harness, member: MemberState, command: ControlCommand,
    requestId: string, reply: ReplyContext | undefined, waiting?: string[],
  ): Promise<void> {
    try {
      for (let attempt = 0; ; attempt++) {
        try {
          await executeStoredControlOnce({
            harness, door: this.#runtimes.get(scopeKey(member.scope))!.door, member, command, requestId, waiting,
            context: this.#context, closingSignal: this.#closing.signal,
            dropUnstartedRequests: (ids) => {
              for (const id of ids) this.#capacity.drop(id);
              if (ids.length) this.#capacity.wake();
            },
            discardAttachments: (voided) => this.#discard(member.scope, member.phone, voided),
            syncStats: () => this.#maintainer.syncStats(harness, member),
          });
          member.controlRetry = undefined;
          return;
        } catch (error) {
          if (this.#closing.signal.aborted) throw error;
          const delay = retryDelay(attempt);
          member.controlRetry = { attempt: attempt + 1, nextAt: Date.now() + delay, message: String(error) };
          this.#report(error);
          if (attempt === 0 && reply) await this.#delivery.notify(reply, "这个指令还没有执行完，会自动再试；完成之前先不处理你的新消息。可以发 /status 看情况。");
          await retryWait(delay, this.#closing.signal);
        }
      }
    } finally { this.#kick(member); }
  }

  #hold(member: MemberState, resumeWork = true): () => void {
    const { promise, resolve } = Promise.withResolvers<void>();
    const previous = member.gate;
    const gate = previous === undefined ? promise : Promise.all([previous, promise]).then(() => {});
    member.gate = gate;
    for (const wake of [...member.attachmentWaiters]) wake();
    let released = false;
    return () => {
      if (released) return;
      released = true;
      resolve();
      void gate.then(() => {
        if (member.gate === gate) member.gate = undefined;
        if (resumeWork) this.#kick(member);
        this.#pruneMember(member);
      });
    };
  }

  #remember(msgUid: string): void {
    if (this.#seen.size >= SEEN_LIMIT) this.#seen.delete(this.#seen.values().next().value!);
    this.#seen.add(msgUid);
  }

  #kick(member: MemberState): void {
    if (this.#closing.signal.aborted || member.conversationId === undefined || this.#maintainer.isReclaiming(member.scope)) return;
    if (member.worker !== undefined) { member.again = true; return; }
    member.again = false;
    const worker = this.#work(member).catch((error) => { if (!this.#closing.signal.aborted) this.#report(error); })
      .finally(() => { member.worker = undefined; if (member.again) this.#kick(member); this.#pruneMember(member); });
    member.worker = worker;
    this.#track(worker);
  }

  async #work(member: MemberState): Promise<void> {
    let failures = 0;
    for (;;) {
      const progress = member.workProgress;
      try { await this.#drain(member); member.workerRetry = undefined; return; }
      catch (error) {
        if (this.#closing.signal.aborted) return;
        if (member.workProgress !== progress) failures = 0;
        const delay = retryDelay(failures++);
        member.workerRetry = { attempt: failures, nextAt: Date.now() + delay, message: String(error) };
        this.#report(error);
        try { await retryWait(delay, this.#closing.signal); } catch { return; }
      }
    }
  }

  async #drain(member: MemberState): Promise<void> {
    for (;;) {
      if (this.#closing.signal.aborted) return;
      const handle = await this.#spaces.acquire(member.scope);
      try {
        const { harness } = handle;
        const conversation = await harness.conversation(member.conversationId as ConversationId, this.#context);
        if (conversation === undefined) return;
        let head = (await inboxItems(harness, conversation.id, this.#context))[0];
        if (head === undefined) return;
        if (head.startedAt !== undefined && head.cancelled !== true && member.current?.requestId !== head.requestId) {
          member.current = { requestId: head.requestId, startedAt: head.startedAt };
        }
        if (head.cancelled !== true && member.gate !== undefined) { await waitFor(member.gate, this.#closing.signal); continue; }
        if (head.cancelled !== true && head.startedAt === undefined
          && await awaitBoundAttachments(harness, this.#context, this.#downloads, this.#attachmentWaits, member, head.requestId, this.#closing.signal)) {
          continue;
        }
        await this.#capacity.enterRun(member.key);
        try {
          const current = (await inboxItems(harness, conversation.id, this.#context))[0];
          if (current?.requestId !== head.requestId) continue;
          head = current;
          if (head.cancelled !== true && member.gate !== undefined) continue;
          const { promise: started, resolve: startedDone } = Promise.withResolvers<void>();
          member.starting = started;
          const slowMs = this.#options.slowNoticeMs;
          let slowTimer: ReturnType<typeof setTimeout> | undefined;
          let slowDone = false;
          const stopSlowNotice = () => {
            slowDone = true;
            clearTimeout(slowTimer);
            slowTimer = undefined;
          };
          const armSlowNotice = (reply: ReplyContext | undefined) => {
            if (slowTimer !== undefined || slowDone || !reply || slowMs === undefined || slowMs <= 0 || head.cancelled === true || this.#slowNotified.has(head.requestId)) return;
            slowTimer = setTimeout(() => {
              if (slowDone || this.#closing.signal.aborted || member.gate !== undefined) return;
              if (this.#slowNotified.size >= SEEN_LIMIT) this.#slowNotified.delete(this.#slowNotified.values().next().value!);
              this.#slowNotified.add(head.requestId);
              this.#track(this.#delivery.notify(reply, SLOW_NOTICE));
            }, slowMs);
            slowTimer.unref?.();
          };
          try {
            const item = head;
            await this.#delivery.processInboxItem({
              harness, conversation, member, item,
              submitted: () => { if (member.starting === started) member.starting = undefined; startedDone(); },
              watchdog: this.#watchdog, limits: this.#limits,
              contextWindow: this.#options.selection.model.contextWindow,
              closeout: this.#options.closeout, unanswered: this.#options.unanswered,
              buildInput: (records) => {
                armSlowNotice(records.requests[item.requestId]?.reply);
                return buildRequestContent({
                  layout: this.#options.layout, model: this.#options.selection.model,
                  scope: member.scope, phone: member.phone, records, item, signal: this.#closing.signal,
                });
              },
              closeItem: (conversationId, requestId, outcome) => {
                stopSlowNotice();
                return this.#close(harness, member, conversationId, requestId, outcome);
              },
              syncStats: () => this.#maintainer.syncStats(harness, member),
              log: (line) => this.#log(line),
            });
            member.workProgress++;
            member.workerRetry = undefined;
          } finally {
            stopSlowNotice();
            if (member.current?.requestId === head.requestId) member.current = undefined;
            this.#attachmentWaits.delete(head.requestId);
            clearRunning(member.scope, member.phone, taskNumber(head.requestId));
            if (member.starting === started) member.starting = undefined;
            startedDone();
            member.lastUsed = Date.now();
            this.#capacity.dropIfRetired(head.requestId);
          }
        } finally { this.#capacity.leaveRun(member.key); }
      } finally { handle.release(); }
    }
  }

  async #close(harness: Harness, member: MemberState, conversationId: number, requestId: string, outcome: { cancelled?: boolean; delivery?: Delivery }): Promise<boolean> {
    const cancelled = await commitCloseInboxItem({
      harness, phone: member.phone, conversationId, requestId,
      memberCancelBefore: member.cancelBefore, outcome, settled: this.#maintainer.settled, context: this.#context,
    });
    this.#capacity.retire(requestId);
    await this.#delivery.releaseSnapshots(harness, member, requestId);
    return cancelled;
  }

  async #status(member: MemberState): Promise<string> {
    const sk = scopeKey(member.scope);
    const resolveEpoch = (knownEpoch: number | undefined) => this.#resolveEpoch(member.scope, knownEpoch, this.#runtimes.get(sk)?.epoch ?? 0);
    const preparingHarness = this.#preparingSpaces.has(sk) ? this.#runtimes.get(sk)?.holder.harness : undefined;
    if (preparingHarness !== undefined) {
      return this.#watchdog.inspectStatus({ harness: preparingHarness, member, resolveEpoch });
    }
    let exists = false;
    try {
      const info = await lstat(spaceDatabase(this.#options.layout, member.scope));
      if (!info.isFile()) throw new Error("会话库不是普通文件");
      exists = true;
    } catch (error) { if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error; }
    if (!exists && !this.#spaces.openSpaces.includes(sk)) {
      return this.#watchdog.inspectStatus({ harness: undefined, member, resolveEpoch });
    }
    const handle = await this.#spaces.acquire(member.scope);
    try { return await this.#watchdog.inspectStatus({ harness: handle.harness, member, resolveEpoch }); }
    finally { handle.release(); }
  }

  async close(): Promise<void> {
    this.#closing.abort(new Error("服务正在关闭"));
    this.#delivery.clearTimers();
    this.#cancel(new Error("服务正在关闭"));
    await Promise.allSettled([...this.#runtimes.values()].map((runtime) => runtime.door.close()));
    await this.#downloads?.idle();
    try {
      await this.#spaces.closeAll();
    } finally {
      await Promise.allSettled([...this.#background]);
      this.#maintainer.close();
      this.#members.clear();
      this.#capacity.clear();
    }
  }

  async #prepare(harness: Harness, scope: Scope, context: Context): Promise<void> {
    const sk = scopeKey(scope), runtime = this.#runtimes.get(sk)!;
    runtime.holder.harness = harness;
    this.#preparingSpaces.add(sk);
    try {
      await this.#maintainer.prepareSpace({
        harness, scope, context, runtime, stateDb: this.#options.stateDb,
        onEpochOpened: (epoch) => {
          if (!this.#firstEpochs.has(sk)) this.#firstEpochs.set(sk, epoch);
          this.#spaceEpochs.set(sk, epoch);
        },
        acquireMember: (s, phone) => this.#member(s, phone),
        addRequest: (id, key) => this.#capacity.add(id, key),
        holdMemberResume: (member) => this.#hold(member),
        pruneMemberDefault: (member) => this.#pruneMember(member),
        replayControl: async (h, member, command, requestId, reply) => {
          await this.#execute(h, member, command, requestId, reply);
          if (reply) await this.#delivery.notify(reply, controlReceiptText(scope, command));
        },
        scheduleDownload: (s, phone, id) => this.#downloads?.schedule(s, phone, id),
        kickMember: (member) => this.#kick(member),
        autoDeliver: (member, requestId) => this.#delivery.autoDeliver(member, requestId),
        track: (work) => this.#track(work),
      });
    } finally {
      this.#preparingSpaces.delete(sk);
    }
  }

  #placesOptions(): { layout: Layout; venvDir: string } {
    return { layout: this.#options.layout, venvDir: this.#options.venvDir ?? resolve(this.#options.layout.documentEnv) };
  }

  async #conversation(harness: Harness, member: MemberState): Promise<Conversation> {
    const optional = this.#runtimes.get(scopeKey(member.scope))?.optional;
    const extensions = optional?.size
      ? this.#options.memberExtensions!.selected(member.scope, member.phone).flatMap(name => optional.get(name) ?? []) : undefined;
    const { conversation } = await memberConversation(harness, member.scope, member.phone, {
      model: this.#options.selection.ref,
      thinkingLevel: this.#options.selection.thinkingLevel,
      ...(this.#options.selection.maxTurns === undefined ? {} : { maxTurns: this.#options.selection.maxTurns }),
      ...(extensions ? { extensions } : {}),
    }, this.#context);
    member.conversationId = conversation.id;
    await this.#runtimes.get(scopeKey(member.scope))?.door.bind(conversation.id, this.#context);
    return conversation;
  }

  #member(scope: Scope, phone: string, lastUsed = Date.now()): MemberState {
    const key = memberKey(scope, phone);
    let member = this.#members.get(key);
    if (member === undefined) {
      member = {
        key, scope, phone, again: false, deciding: new Set(), controls: Promise.resolve(),
        admitting: new Map(), workProgress: 0, aborted: new Map(), withdrawals: 0,
        admission: new AsyncSemaphore(1), delivery: new AsyncSemaphore(1), attachmentWaiters: new Set(), uses: 0, lastUsed,
      };
      this.#members.set(key, member);
    }
    return member;
  }

  async #closedSpace(scope: Scope, harness?: Harness): Promise<void> {
    const runtime = this.#runtimes.get(scopeKey(scope));
    if (!runtime || (runtime.holder.harness !== undefined && runtime.holder.harness !== harness)) return;
    this.#runtimes.delete(scopeKey(scope));
    runtime.holder.harness = undefined;
    await runtime.door.close();
    for (const member of this.#members.values()) if (scopeKey(member.scope) === scopeKey(scope)) this.#pruneMember(member);
  }

  #pruneMember(member: MemberState, now = Date.now()): void {
    if (member.uses || member.worker || member.gate || member.starting || member.replaying || member.current
      || member.workerRetry || member.controlRetry || this.#capacity.hasMemberRequests(member.key)) return;
    if (this.#runtimes.has(scopeKey(member.scope)) && now - member.lastUsed < this.#limits.memberIdleMs) return;
    if (this.#members.get(member.key) === member) this.#members.delete(member.key);
  }

  #arrivalPoint(scope: Scope): ArrivalPoint {
    this.#lastArrival = Math.max(Date.now(), this.#lastArrival + 1);
    return { knownEpoch: this.#spaceEpochs.get(scopeKey(scope)), receivedAt: this.#lastArrival };
  }

  #resolveEpoch(scope: Scope, knownEpoch: number | undefined, fallbackEpoch: number): number {
    return knownEpoch ?? this.#firstEpochs.get(scopeKey(scope)) ?? fallbackEpoch;
  }

  #track(work: Promise<unknown>): void {
    this.#background.add(work);
    void work.finally(() => this.#background.delete(work)).catch(() => {});
  }

  #assertRunning(): void {
    if (this.#fatalError) throw this.#fatalError;
    if (this.#closing.signal.aborted) throw new Error("服务正在关闭");
  }

  #fatal(error: DurableStorageFailure): void {
    if (this.#closing.signal.aborted) return;
    this.#fatalError = error;
    this.#closing.abort(error);
    this.#cancel(error);
    for (const runtime of this.#runtimes.values()) void runtime.door.close();
    this.#report(error);
    try { this.#options.onFatal?.(error); } catch {}
  }

  #report(error: unknown): void { try { this.#options.onReport?.(error); } catch {} }
  #log(line: string): void { try { this.#options.onLog?.(line); } catch {} }
}

function memberKey(scope: Scope, phone: string): string {
  return JSON.stringify([scopeKey(scope), phone]);
}

const retryDelay = (attempt: number) => Math.min(100 * 2 ** Math.min(attempt, 9), 30_000);
function retryWait(ms: number, signal: AbortSignal): Promise<void> {
  signal.throwIfAborted();
  return new Promise((resolve, reject) => {
    const stop = () => { clearTimeout(timer); signal.removeEventListener("abort", stop); reject(signal.reason); };
    const timer = setTimeout(() => { signal.removeEventListener("abort", stop); resolve(); }, ms);
    signal.addEventListener("abort", stop, { once: true });
  });
}
