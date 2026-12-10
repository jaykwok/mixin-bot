// Live run progress watching, total/response/idle timeout enforcement, heartbeats, failure diagnosis and /status formatting.
import type { Context } from "@earendil-works/chord/context";
import type { AssistantMessage } from "@earendil-works/pi-ai";
import {
  AssistantEntry, type Conversation, type ConversationId, type Harness, LiveDoc, type LiveState,
  type Observation, type SettledSubmissionRecord, type Submission, type ToolSlot,
} from "@earendil-works/pi-durable";
import { modelRequestError, RequestStopped } from "../agent/failure.ts";
import { redactSecrets } from "../lib/redact.ts";
import { scopeLabel, type Scope } from "../core/layout.ts";
import { unconsumed } from "./attachments.ts";
import { MemberDirectory } from "./identity.ts";
import { type ControlWatermark, InboxDoc, type InboxItem, maxWatermark, pendingControls, receivedBefore, type StoredControl } from "./inbox.ts";
import { memberRecords } from "./records.ts";

export type AbortReason = {
  kind: "task_timeout" | "model_idle" | "model_response_timeout";
  error: RequestStopped;
};

/** Log labels of the watchdog's aborts, as the task log extraction (scripts/task-logs.*) looks for them. */
const ABORT_LABELS: Record<AbortReason["kind"], string> = {
  task_timeout: "任务总时限到达",
  model_idle: "模型无有效进展超时",
  model_response_timeout: "单次模型响应超时",
};

/**
 * The task number of a message: the first 8 hex digits of its request id. Logs write it as `任务: <number>`, the form
 * the log extraction scripts (scripts/task-logs.*) and the console's log search use; /status and failure details show it.
 */
export function taskNumber(requestId: string): string {
  return requestId.replace(/^(?:msg|ctl):/, "").slice(0, 8);
}

export function taskText(member: { readonly scope: Scope; readonly phone: string }, requestId: string): string {
  return `${scopeLabel(member.scope)}, 用户: ${member.phone}, 任务: ${taskNumber(requestId)}`;
}

/** Tracks active ordinary requests and bounds concurrent member head runs across spaces. */
export class RunCapacity {
  readonly #limit: number;
  readonly #closingSignal: AbortSignal;
  readonly #requests = new Map<string, { key: string; retired: boolean }>();
  readonly #memberRequests = new Map<string, number>();
  readonly #running = new Set<string>();
  readonly #waiters = new Set<() => void>();

  constructor(limit: number, closingSignal: AbortSignal) {
    this.#limit = limit;
    this.#closingSignal = closingSignal;
  }

  hasCapacity(): boolean { return !this.#closingSignal.aborted && this.#requests.size < this.#limit; }
  isOverCapacity(): boolean { return this.#requests.size > this.#limit; }
  hasMemberRequests(key: string): boolean { return this.#memberRequests.has(key); }

  add(id: string, key: string): void {
    if (this.#requests.has(id)) return;
    this.#requests.set(id, { key, retired: false });
    this.#memberRequests.set(key, (this.#memberRequests.get(key) ?? 0) + 1);
  }

  retire(id: string): void {
    const request = this.#requests.get(id);
    if (request) request.retired = true;
  }

  dropIfRetired(id: string): void {
    if (this.#requests.get(id)?.retired) this.drop(id);
  }

  drop(id: string): void {
    const request = this.#requests.get(id);
    if (!request) return;
    this.#requests.delete(id);
    const remaining = this.#memberRequests.get(request.key)! - 1;
    if (remaining) this.#memberRequests.set(request.key, remaining);
    else this.#memberRequests.delete(request.key);
  }

  async enterRun(key: string): Promise<void> {
    while (this.#running.size >= this.#limit) await this.#changed(this.#closingSignal);
    this.#closingSignal.throwIfAborted();
    this.#running.add(key);
    this.wake();
  }

  leaveRun(key: string): void {
    this.#running.delete(key);
    this.wake();
  }

  async waitForRun(key: string, signal: AbortSignal): Promise<void> {
    while (!this.#running.has(key) && this.#memberRequests.has(key)) await this.#changed(signal);
    signal.throwIfAborted();
  }

  clear(): void {
    this.#requests.clear();
    this.#memberRequests.clear();
    this.#running.clear();
    this.wake();
  }

  wake(): void {
    for (const wake of [...this.#waiters]) wake();
  }

  #changed(signal: AbortSignal): Promise<void> {
    signal.throwIfAborted();
    return new Promise((resolve, reject) => {
      const cleanup = () => { this.#waiters.delete(wake); signal.removeEventListener("abort", abort); };
      const wake = () => { cleanup(); resolve(); };
      const abort = () => { cleanup(); reject(signal.reason); };
      this.#waiters.add(wake);
      signal.addEventListener("abort", abort, { once: true });
      if (signal.aborted) abort();
    });
  }
}

type WatchdogLimits = {
  readonly runTimeoutMs: number;
  readonly modelIdleMs: number;
  readonly modelResponseMs: number;
  readonly heartbeatMs: number;
};

type WatchedMember = {
  readonly scope: Scope;
  readonly phone: string;
  current?: { requestId: string; startedAt: number };
  readonly aborted: Map<string, AbortReason>;
};

export class RunWatchdog {
  readonly #limits: WatchdogLimits;
  readonly #context: Context;
  readonly #closingSignal: AbortSignal;
  readonly #log: (line: string) => void;
  readonly #report: (error: unknown) => void;

  constructor(options: {
    limits: WatchdogLimits;
    context: Context;
    closingSignal: AbortSignal;
    log: (line: string) => void;
    report: (error: unknown) => void;
  }) {
    this.#limits = options.limits;
    this.#context = options.context;
    this.#closingSignal = options.closingSignal;
    this.#log = options.log;
    this.#report = options.report;
  }

  totalTimeout(requestId: string, startedAt: number | undefined): AbortReason | undefined {
    if (startedAt === undefined || Date.now() - startedAt < this.#limits.runTimeoutMs) return undefined;
    return {
      kind: "task_timeout",
      error: new RequestStopped(`任务总时限 ${this.#limits.runTimeoutMs / 1000} 秒已到（任务：${taskNumber(requestId)}）`, "task_timeout"),
    };
  }

  markAborted(member: WatchedMember, id: string, reason: AbortReason, startedAt: number): void {
    if (member.aborted.has(id)) return;
    member.aborted.set(id, reason);
    this.#log(`${ABORT_LABELS[reason.kind]} - ${taskText(member, member.current?.requestId ?? "")}, 已用: ${Math.floor((Date.now() - startedAt) / 1000)}秒, 取消原因: ${reason.kind}`);
  }

  /** Wait for the submission to settle, aborting the run immediately when a deadline or idle limit expires. */
  async watch(
    harness: Harness,
    conversation: Conversation,
    member: WatchedMember,
    submission: Submission,
    startedAt: number | undefined,
  ): Promise<SettledSubmissionRecord> {
    const waiting = submission.wait(this.#context);
    const submissionId = submission.id.toString();
    const requestId = member.current?.requestId ?? "";
    const task = taskNumber(requestId);
    let finished = false;
    let sawAdvance = false;
    let latestLive: Readonly<LiveState> | undefined;
    let attempt: { key: string; since: number; progress: string; changed: number } | undefined;
    let totalTimer: ReturnType<typeof setTimeout> | undefined;
    let responseTimer: ReturnType<typeof setTimeout> | undefined;
    let idleTimer: ReturnType<typeof setTimeout> | undefined;
    let heartbeatTimer: ReturnType<typeof setInterval> | undefined;
    let observation: Observation<Readonly<LiveState>> | undefined;
    let aborting: Promise<void> | undefined;

    const clearModelTimers = () => {
      if (responseTimer !== undefined) { clearTimeout(responseTimer); responseTimer = undefined; }
      if (idleTimer !== undefined) { clearTimeout(idleTimer); idleTimer = undefined; }
    };
    const clearAllTimers = () => {
      clearModelTimers();
      if (totalTimer !== undefined) { clearTimeout(totalTimer); totalTimer = undefined; }
      if (heartbeatTimer !== undefined) { clearInterval(heartbeatTimer); heartbeatTimer = undefined; }
    };
    const triggerAbort = (reason: AbortReason) => {
      if (finished || startedAt === undefined || member.aborted.has(submissionId)) return;
      this.markAborted(member, submissionId, reason, startedAt);
      clearModelTimers();
      if (totalTimer !== undefined) { clearTimeout(totalTimer); totalTimer = undefined; }
      // Defer off observeDoc's synchronous advance callback: observers must never call Session inline.
      aborting ??= Promise.resolve().then(() => conversation.abort(this.#context)).catch(error => {
        if (!this.#closingSignal.aborted) this.#report(error);
      });
    };
    const armDeadline = (targetAt: number, assign: (timer: ReturnType<typeof setTimeout>) => void, onExpire: () => void) => {
      const schedule = () => {
        const delay = Math.max(0, targetAt - Date.now());
        const timer = setTimeout(() => {
          if (finished || member.aborted.has(submissionId)) return;
          if (Date.now() < targetAt) { schedule(); return; }
          onExpire();
        }, delay);
        timer.unref?.();
        assign(timer);
      };
      schedule();
    };
    const reconcile = (live: Readonly<LiveState> | undefined) => {
      latestLive = live;
      if (finished || startedAt === undefined || member.aborted.has(submissionId)) {
        clearModelTimers();
        return;
      }
      const now = Date.now();
      const expired = this.totalTimeout(requestId, startedAt);
      if (expired) { triggerAbort(expired); return; }
      const model = modelActivity(live);
      if (model === undefined) {
        attempt = undefined;
        clearModelTimers();
        return;
      }
      const responseReason = (): AbortReason => ({
        kind: "model_response_timeout",
        error: new RequestStopped(`单次模型响应时限 ${this.#limits.modelResponseMs / 1000} 秒已到（任务：${task}）`, "model_response_timeout"),
      });
      const idleReason = (): AbortReason => ({
        kind: "model_idle",
        error: new RequestStopped(`模型连续 ${this.#limits.modelIdleMs / 1000} 秒无有效进展（任务：${task}）`, "model_idle"),
      });
      if (attempt?.key !== model.key) {
        attempt = { key: model.key, since: now, progress: model.progress, changed: now };
      } else if (attempt.progress !== model.progress) {
        attempt.progress = model.progress;
        attempt.changed = now;
      } else {
        return;
      }
      const responseAt = attempt.since + this.#limits.modelResponseMs;
      if (now >= responseAt) { triggerAbort(responseReason()); return; }
      const idleAt = attempt.changed + this.#limits.modelIdleMs;
      if (now >= idleAt) { triggerAbort(idleReason()); return; }
      clearModelTimers();
      armDeadline(responseAt, timer => { responseTimer = timer; }, () => triggerAbort(responseReason()));
      armDeadline(idleAt, timer => { idleTimer = timer; }, () => triggerAbort(idleReason()));
    };

    if (startedAt !== undefined && !member.aborted.has(submissionId)) {
      const expired = this.totalTimeout(requestId, startedAt);
      if (expired) triggerAbort(expired);
      else armDeadline(startedAt + this.#limits.runTimeoutMs, timer => { totalTimer = timer; }, () => {
        const due = this.totalTimeout(requestId, startedAt);
        if (due) triggerAbort(due);
      });
      heartbeatTimer = setInterval(() => {
        if (finished || member.aborted.has(submissionId)) return;
        const now = Date.now();
        this.#log(`任务仍在运行 - ${taskText(member, requestId)}, 已用: ${Math.floor((now - startedAt) / 1000)}秒, 阶段: ${livePhase(latestLive)}`);
      }, this.#limits.heartbeatMs);
      heartbeatTimer.unref?.();
    }

    const observing = harness.observeDoc(LiveDoc, conversation.id, {
      advance: (call) => {
        if (finished || call.kind !== "value") return;
        sawAdvance = true;
        reconcile(call.value);
      },
      end: () => {},
    }, this.#context).then((obs) => {
      if (finished) { obs?.detach(); return; }
      observation = obs;
      if (!sawAdvance) reconcile(obs?.value);
    }).catch((error) => {
      if (!finished && !this.#closingSignal.aborted) this.#report(error);
    });

    try {
      const settled = await waiting;
      // A fast terminal response can win the race right after the deadline, before the total timer fires.
      const expired = this.totalTimeout(requestId, startedAt);
      if (expired) this.markAborted(member, submissionId, expired, startedAt!);
      return settled;
    } finally {
      finished = true;
      clearAllTimers();
      observation?.detach();
      await Promise.allSettled([observing, aborting]);
    }
  }

  /**
   * Why an unanswered input got no answer, for a member reply: Durable's run failure (`reason` and `detail`, as in
   * `pi.live.runFailure`), with the model's own error for `model_error`.
   */
  async diagnoseFailure(
    harness: Harness,
    conversation: Conversation,
    settled: SettledSubmissionRecord,
    item: { requestId: string; startedAt?: number },
    contextWindow: number,
  ): Promise<Error> {
    if ("reason" in settled && settled.reason === "aborted") {
      return this.totalTimeout(item.requestId, item.startedAt)?.error
        ?? new RequestStopped(`时限检查已中止本次运行，服务随后重启（任务：${taskNumber(item.requestId)}）`, "watchdog_restart");
    }
    const reason = "reason" in settled ? settled.reason : "unknown";
    const detail = "detail" in settled && typeof settled.detail === "string" ? settled.detail : undefined;
    if (reason === "model_error") {
      // A blocking compaction that did not complete ends the run before any model request, with "Compaction failed: …"
      // (or "… was aborted") as the detail; the live document keeps the newest failure with its task and trigger.
      if (detail?.startsWith("Compaction ")) {
        const compaction = (await harness.snapshot(LiveDoc, conversation.id, this.#context))?.compactionFailure;
        const which = compaction === undefined ? "" : `任务 ${compaction.taskId}，${compactionReasonText(compaction.trigger)}；`;
        return new Error(`模型未能回答：会话历史压缩未完成（${which}${detail}）`);
      }
      const page = await conversation.entries({}, 20, undefined, this.#context);
      const last = page.items.find((entry) => AssistantEntry.is(entry))?.model?.[0] as AssistantMessage | undefined;
      if (last?.errorMessage) return modelRequestError(last.errorMessage, [last], contextWindow);
    }
    if (reason === "turn_limit") {
      return new RequestStopped(detail === undefined ? "达到单次运行最大工具轮次上限" : `达到单次运行最大工具轮次上限（${detail}）`, "turn_limit");
    }
    const text = detail === undefined ? `模型未能回答（${reason}）` : detail;
    return reason === "interrupted" || reason === "restart_limit" ? new RequestStopped(text, reason) : new Error(text);
  }

  async inspectStatus(params: {
    harness: Harness | undefined;
    member: {
      readonly scope: Scope;
      readonly phone: string;
      conversationId?: number;
      cancelBefore?: ControlWatermark;
      gate?: Promise<void>;
      workerRetry?: { attempt: number; nextAt: number; message: string };
      controlRetry?: { attempt: number; nextAt: number; message: string };
      current?: { requestId: string; startedAt: number };
      admitting: ReadonlyMap<string, { knownEpoch: number | undefined; receivedAt: number }>;
    };
    resolveEpoch: (knownEpoch: number | undefined) => number;
  }): Promise<string> {
    const { harness, member } = params;
    let items: InboxItem[] = [];
    let live: Readonly<LiveState> | undefined;
    let waitingAttachments = 0;
    let inboxCancel: ControlWatermark | undefined;
    let memberPendingControls: StoredControl[] = [];

    if (harness !== undefined) {
      member.conversationId ??= (await harness.snapshot(MemberDirectory, member.phone, this.#context))?.conversationId;
      memberPendingControls = (await pendingControls(harness, this.#context)).filter(c => c.phone === member.phone);
      if (member.conversationId !== undefined) {
        const inboxState = await harness.snapshot(InboxDoc, member.conversationId as ConversationId, this.#context);
        inboxCancel = inboxState?.cancelBefore;
        items = [...(inboxState?.items ?? [])];
        live = await harness.snapshot(LiveDoc, member.conversationId as ConversationId, this.#context);
      }
      waitingAttachments = unconsumed(await memberRecords(harness, member.phone, this.#context)).length;
    }

    const cancelBoundary = maxWatermark(inboxCancel, member.cancelBefore);
    const isCancelled = (point: { epoch?: number; receivedAt: number; cancelled?: boolean }) =>
      point.cancelled === true
      || receivedBefore(point, cancelBoundary)
      || memberPendingControls.some((control) => receivedBefore(point, control));

    const committedIds = new Set(items.map((item) => item.requestId));
    const activeItems = items.filter((item) => !isCancelled(item));
    let inFlightWaiting = 0;
    for (const [id, pending] of member.admitting) {
      if (committedIds.has(id)) continue;
      if (!isCancelled({ epoch: params.resolveEpoch(pending.knownEpoch), receivedAt: pending.receivedAt })) inFlightWaiting++;
    }
    return this.#formatStatus({ member, items: activeItems, inFlightWaiting, live, waitingAttachments });
  }

  #formatStatus(params: {
    member: {
      gate?: Promise<void>;
      workerRetry?: { attempt: number; nextAt: number; message: string };
      controlRetry?: { attempt: number; nextAt: number; message: string };
      current?: { requestId: string; startedAt: number };
    };
    items: readonly InboxItem[];
    inFlightWaiting: number;
    live: Readonly<LiveState> | undefined;
    waitingAttachments: number;
  }): string {
    const headStarted = params.items[0]?.startedAt !== undefined
      ? { requestId: params.items[0].requestId, startedAt: params.items[0].startedAt }
      : undefined;
    const activeCandidate = params.member.current ?? headStarted;
    const activeInItems = activeCandidate !== undefined && params.items.some((item) => item.requestId === activeCandidate.requestId);
    let phase = "空闲";
    if (params.member.gate !== undefined) phase = "正在执行 /stop 或 /clear";
    else if (params.member.workerRetry !== undefined) phase = "等待自动重试";
    else if (params.live?.run !== undefined) {
      phase = params.live.tools?.some((slot) => slot.status === "running") ? "执行工具中"
        : params.live.tools?.some((slot) => slot.status === "sleeping" || slot.status === "waiting") ? "等待工具中"
          : "执行中";
    } else if (params.items.length + params.inFlightWaiting > 0) {
      phase = "准备中";
    }
    if (params.live?.compactions?.length) {
      phase = phase === "空闲" || phase === "准备中" ? "压缩会话历史" : `${phase}（后台压缩会话历史）`;
    }
    const waiting = Math.max(0, params.items.length - (activeInItems ? 1 : 0)) + params.inFlightWaiting;
    const running = runningTools(params.live);
    const tools = running.length ? running.join("、") : "暂无";
    const attachments = params.waitingAttachments ? `\n待处理附件：${params.waitingAttachments} 个（下一条消息会一并处理）` : "";
    let text = "状态：" + phase + "\n等待处理的消息：" + waiting + "\n正在运行的工具：" + tools + attachments;
    const failed = params.live?.compactionFailure;
    if (failed !== undefined) {
      text += `\n最近一次会话历史压缩失败：任务 ${failed.taskId}，${compactionReasonText(failed.trigger)}：${redactSecrets(failed.error).replace(/\s+/g, " ").trim().slice(0, 160)}`;
    }
    const retry = params.member.controlRetry ?? params.member.workerRetry;
    if (retry) {
      const reason = redactSecrets(retry.message).replace(/\s+/g, " ").trim().slice(0, 160);
      text += `\n自动重试：第 ${retry.attempt} 次，约 ${Math.max(0, Math.ceil((retry.nextAt - Date.now()) / 1000))} 秒后\n最近错误：${reason}`;
    }
    const shownCurrent = params.member.current ?? (activeInItems ? headStarted : undefined);
    if (shownCurrent !== undefined) {
      text += `\n任务编号：${taskNumber(shownCurrent.requestId)}\n已用时间：${Math.floor((Date.now() - shownCurrent.startedAt) / 1000)} 秒`
        + ` · 最长处理时间：${this.#limits.runTimeoutMs / 1000} 秒（无进展 ${this.#limits.modelIdleMs / 1000} 秒 · 单次响应 ${this.#limits.modelResponseMs / 1000} 秒）`;
    }
    return text;
  }
}

function compactionReasonText(reason: string): string {
  return reason === "overflow" ? "上下文溢出时压缩" : reason === "threshold" ? "达到阈值时压缩" : reason === "manual" ? "手动压缩" : reason;
}

function isActiveTool(status: ToolSlot["status"]): boolean {
  return status === "running" || status === "sleeping" || status === "waiting";
}

function formatToolSlot(slot: Pick<ToolSlot, "name" | "status">): string {
  return slot.status === "sleeping" ? `${slot.name}（休眠等待）` : slot.status === "waiting" ? `${slot.name}（等待事件）` : slot.name;
}

/** The active tool calls (running or parked), each with the active nested calls it runs: `codemode（read、bash）`. */
function runningTools(live: Readonly<LiveState> | undefined): string[] {
  const nested = live?.nestedTools?.filter((slot) => isActiveTool(slot.status)) ?? [];
  return (live?.tools?.filter((slot) => isActiveTool(slot.status)) ?? []).map((slot) => {
    const base = formatToolSlot(slot);
    const children = nested.filter((child) => child.parentTaskId === slot.taskId).map((child) => formatToolSlot(child));
    return children.length ? `${base}（${children.join("、")}）` : base;
  });
}

/** What a running task is doing, for the heartbeat log. */
function livePhase(live: Readonly<LiveState> | undefined): string {
  const active = live?.tools?.filter((slot) => isActiveTool(slot.status)) ?? [];
  if (active.length) {
    const label = active.some((slot) => slot.status === "running") ? "执行工具 " : "等待工具 ";
    return label + runningTools(live).join("、");
  }
  if (live?.compactions?.some((compaction) => compaction.blocking)) return "压缩会话历史";
  const generation = live?.generation;
  if (generation?.retry !== undefined) return "等待重试";
  if (generation !== undefined) return "等待或接收模型输出";
  return "准备中";
}

/** Lightweight structural size of a tool-call argument object so progress tracking never serializes giant text blocks. */
function approxValueSize(value: unknown, depth = 0): number {
  if (value === null || value === undefined) return 1;
  if (typeof value === "string") return value.length + 2;
  if (typeof value === "number" || typeof value === "boolean") return String(value).length;
  if (depth >= 8) return 1;
  if (Array.isArray(value)) {
    let total = 2;
    for (const item of value) total += approxValueSize(item, depth + 1);
    return total;
  }
  if (typeof value === "object") {
    let total = 2;
    for (const [key, item] of Object.entries(value as Record<string, unknown>)) total += key.length + approxValueSize(item, depth + 1);
    return total;
  }
  return 1;
}

/** O(blocks) progress signature of the current streamed assistant message (avoids `JSON.stringify` on large outputs). */
function modelProgress(message: AssistantMessage | undefined): string {
  if (message === undefined) return "";
  let textLen = 0, thinkingLen = 0, toolCount = 0, toolSize = 0;
  for (const part of message.content ?? []) {
    if (part.type === "text") textLen += part.text.length;
    else if (part.type === "thinking") thinkingLen += part.thinking.length;
    else if (part.type === "toolCall") {
      toolCount++;
      toolSize += part.id.length + part.name.length + approxValueSize(part.arguments);
    }
  }
  return `${message.content?.length ?? 0}:${textLen}:${thinkingLen}:${toolCount}:${toolSize}:${message.stopReason ?? ""}:${message.usage?.totalTokens ?? 0}`;
}

/** The model's current attempt when the model is what the run waits for, with its committed progress. */
function modelActivity(live: Readonly<LiveState> | undefined): { key: string; progress: string } | undefined {
  const generation = live?.generation;
  if (live?.run === undefined || generation === undefined) return undefined;
  if (generation.retry !== undefined || generation.deferred !== undefined) return undefined;
  if (live.tools !== undefined && live.tools.length > 0) return undefined;
  if (live.compactions?.some((compaction) => compaction.blocking)) return undefined;
  return { key: `${live.run.taskId}:${generation.attempt}`, progress: modelProgress(generation.message as AssistantMessage | undefined) };
}
