// Space configuration, startup preparation, idle reference collection, stats ledger projection and maintenance.
import { resolve } from "node:path";
import type { Database } from "bun:sqlite";
import type { Context } from "@earendil-works/chord/context";
import type { Models } from "@earendil-works/pi-ai";
import {
  type ConversationId, createRegistry, defineExtension, type Extension, GenerationTask,
  type Harness, type HarnessOptions, type HarnessSettings, hook, LiveDoc, type Report,
} from "@earendil-works/pi-durable";
import { refreshMaterialsIndex } from "../agent/materials-index.ts";
import type { AgentModuleDefinition } from "../agent/modules.ts";
import { recoverOfficeProfiles } from "../agent/office-profiles.ts";
import { openStatsLedger, pruneAskIds, settledAsks } from "../agent/stats-ledger.ts";
import { ensureStorageIdentities } from "../agent/storage-identity.ts";
import type { AuxiliaryConfig } from "../core/auxiliary-config.ts";
import { memberArtifacts, scopeKey, scopeLabel, userTmp, type Layout, type Scope } from "../core/layout.ts";
import { waitFor } from "../core/lifecycle.ts";
import { log } from "../core/log.ts";
import type { McpTools } from "../integrations/mcp.ts";
import { relayMaxBytes, type RelayConfig } from "../integrations/relay.ts";
import type { Attention } from "./attention.ts";
import { expireAttachments } from "./attachments.ts";
import type { AuxiliaryBudget } from "./auxiliary.ts";
import { closeoutExtension, closeoutTool, type CloseoutTiming, type RecordWriter } from "./closeout.ts";
import { conversationIds, idleSpaceReferences } from "./conversations.ts";
import type { ControlTicket, DoorOptions, RequestDoor } from "./door.ts";
import { IdentityDoc } from "./identity.ts";
import {
  type ControlCommand, ControlsDoc, type ControlWatermark, InboxDoc,
  inboxItems, maxWatermark, pendingControls,
} from "./inbox.ts";
import { spaceDoor, type ModelSelection } from "./models.ts";
import type { Outbound } from "./outbound.ts";
import { countAsk, syncMemberStats } from "./projection.ts";
import {
  type Attachment, memberRecords, pendingDeliveries, pruneReceipts,
  pruneRecords, ReceiptsDoc, recordsOf, type ReplyContext, type RequestRecord, settleInterrupted,
} from "./records.ts";
import { spaceExtensions } from "./registry.ts";
import { ResultMaintenance } from "./results/maintenance.ts";
import { resultReferences } from "./results/references.ts";
import { markRunning } from "./running-requests.ts";
import type { SpaceHarnesses, SpaceOpenStep, SpaceOpenTiming } from "./spaces.ts";
import { memberPlaces } from "./tools.ts";
import { type AbortReason, taskNumber } from "./watchdog.ts";

/** How long a model request waits for a materials index scan before it goes ahead without it. */
const MATERIALS_WAIT_MS = 3000;
/** Independent per-member startup preparation workers during space open (`prepareSpace`). */
const PREPARE_CONCURRENCY = 4;

type PreparePart = "controls" | "sessions" | "members" | "identity" | "office" | "stats" | "inbox" | "records";
/** What `prepareSpace` spent its time on, in milliseconds by part, for the open log. */
export type Preparation = { members: number; parts: Map<PreparePart, number> };

export type SpaceRuntime = {
  door: RequestDoor;
  holder: { harness?: Harness };
  epoch: number;
  prepared?: Preparation;
  optional: Map<string, Extension>;
};

const OPEN_STEPS: Record<SpaceOpenStep, string> = {
  storage: "库", recorded: "登记", harness: "Harness", claim: "认领", work: "检查待办", prepare: "准备",
};
const PREPARE_PARTS: Record<PreparePart, string> = {
  controls: "控制", sessions: "会话索引", members: "成员列表", identity: "身份目录",
  office: "Office", stats: "统计", inbox: "收件箱", records: "交付记录",
};
const seconds = (ms: number) => (ms / 1000).toFixed(1);

/** The open log line: steps, the preparation by part, and the database's SQL meanwhile, in seconds. No phone numbers. */
export function openTimingText(scope: Scope, { kept, total, steps, sql }: SpaceOpenTiming, prepared?: Preparation): string {
  const parts = prepared ? `；准备 ${prepared.members} 位成员（秒）：${[...prepared.parts].map(([part, ms]) => `${PREPARE_PARTS[part]} ${seconds(ms)}`).join("，")}` : "";
  return `会话空间${kept ? "打开" : "检查（没有待办，已关闭）"}用时 - ${scopeLabel(scope)}, 共 ${seconds(total)} 秒；分步（秒）：`
    + steps.map(({ step, ms }) => `${OPEN_STEPS[step]} ${seconds(ms)}`).join("，") + parts
    + `；SQL ${sql.requests} 次（秒）：库内排队 ${seconds(sql.queued)}，线程排队 ${seconds(sql.waited)}，执行 ${seconds(sql.exec)}，事务 ${sql.transactions} 个占用 ${seconds(sql.held)}`;
}

/** Refresh the application's materials index before a model request; bounded wait so slow scans never stall generation. */
function materialsExtension(layout: Layout): Extension {
  return defineExtension({
    name: "mixin.materials",
    hooks: [hook(GenerationTask, {
      async beforeRequest(_request, _api, context: Context) {
        const refresh = refreshMaterialsIndex(
          { workspaceDir: resolve(layout.workspace), indexPath: resolve(layout.materialsIndex), ignorePath: resolve(layout.materialsIgnore) },
          !layout.externalWorkspace,
        );
        let timer: ReturnType<typeof setTimeout> | undefined;
        try {
          await waitFor(Promise.race([refresh, new Promise<void>(resolve => { timer = setTimeout(resolve, MATERIALS_WAIT_MS); timer.unref?.(); })]), context.abortSignal);
        } finally { clearTimeout(timer); }
        return undefined;
      },
    })],
  });
}

/** Format Durable's own reports and update `/health` attention counters. */
function formatDurableReport(scope: Scope, report: Report, attention: Attention): Error {
  const task = "task" in report && report.task !== undefined ? `，任务 ${report.task.kind}#${report.task.id}，会话 ${report.task.conversationId}` : "";
  const extension = "extension" in report && report.extension !== undefined ? `，扩展 ${report.extension}` : "";
  const interrupted = report.kind !== "task_interrupted" ? ""
    : report.reason === "restart_limit" ? `；连续 ${report.restarts} 次被异常中断，已结束该任务` : "；服务在模型回答途中停止的次数超过重试次数，本次运行已结束";
  if (report.kind === "task_interrupted") attention.note("interrupted", scope);
  else if (report.kind === "task_faulted" || report.kind === "storage_failed" || report.kind === "migration_failed") attention.note("faulted", scope);
  const { error } = report;
  return new Error(
    `Durable 报告 ${report.kind}（${scopeLabel(scope)}${task}${extension}）：${error instanceof Error ? error.message : String(error)}${interrupted}`,
    { cause: error },
  );
}

/** Build `HarnessOptions` and register the space's `RequestDoor` and tool extensions. */
export function buildSpaceHarnessOptions(params: {
  scope: Scope;
  layout: Layout;
  venvDir: string;
  selection: ModelSelection;
  modules: readonly AgentModuleDefinition[];
  relay: RelayConfig | null;
  outbound: Outbound;
  closeout?: CloseoutTiming;
  runTimeoutMs: number;
  materials?: boolean;
  auxiliary?: AuxiliaryConfig;
  auxiliaryBudget: AuxiliaryBudget;
  mcp?: McpTools;
  extensions?: (scope: Scope) => readonly Extension[];
  memberExtensions?: { install(scope: Scope): readonly Extension[] };
  context: Context;
  attention: Attention;
  runtimes: Map<string, SpaceRuntime>;
  receipts: Iterable<{ scope: Scope; phone: string; requestId: string; ticket?: ControlTicket }>;
  waitForRun: (phone: string, signal: AbortSignal) => Promise<void>;
  dispatchError: (phone: string) => Error | undefined;
  report: (error: unknown) => void;
}): HarnessOptions {
  const { scope, selection } = params;
  const holder: { harness?: Harness } = {};
  const door = spaceDoor(holder, {
    onReport: params.report,
    onNotSent: () => params.attention.note("notSent", scope),
    ...(params.closeout ? { prepareTool: (name, args, api, context) => closeoutTool(name, args, api, context, params.closeout!, params.runTimeoutMs) } satisfies Partial<DoorOptions> : {}),
    beforeDispatch: params.waitForRun,
    dispatchError: params.dispatchError,
  });
  for (const receipt of params.receipts) {
    if (scopeKey(receipt.scope) === scopeKey(scope)) receipt.ticket = door.controlReceived(receipt.phone, receipt.requestId);
  }
  const runtime: SpaceRuntime = { door, holder, epoch: 0, optional: new Map() };
  params.runtimes.set(scopeKey(scope), runtime);
  const write: RecordWriter = async (phone, requestId, change) => {
    const harness = holder.harness;
    if (harness === undefined) throw new Error("会话库未打开，不能写任务记录");
    await harness.commit(async tx => {
      const record = (await recordsOf(tx, phone)).requests[requestId];
      if (record !== undefined && record.closedAt === undefined) change(record);
    }, params.context);
  };
  const placesOpts = { layout: params.layout, venvDir: params.venvDir };
  const registry = createRegistry();
  const install = (extension: Extension) => registry.install(door.wrapTools(extension));
  if (params.closeout) {
    install(closeoutExtension(
      write,
      params.closeout,
      params.runTimeoutMs,
      (phone, requestId) => memberPlaces(placesOpts, scope, phone, requestId),
      params.relay ? relayMaxBytes(params.relay) : undefined,
    ));
  }
  if (params.materials !== false) install(materialsExtension(params.layout));
  for (const extension of spaceExtensions({
    ...placesOpts, scope,
    modules: params.modules, relay: params.relay, outbound: params.outbound,
    closeout: params.closeout !== undefined,
    ...(params.auxiliary ? { auxiliary: { config: params.auxiliary, budget: params.auxiliaryBudget, door } } : {}),
    ...(params.mcp ? { mcp: { manager: params.mcp, door } } : {}),
  })) install(extension);
  for (const extension of params.memberExtensions?.install(scope) ?? []) {
    const wrapped = door.wrapTools(extension);
    registry.install(wrapped);
    runtime.optional.set(wrapped.name, wrapped);
  }
  for (const extension of params.extensions?.(scope) ?? []) install(extension);
  const settings: HarnessSettings = runtime.optional.size === 0 ? selection.harnessSettings
    : Object.defineProperty({ ...selection.harnessSettings }, "extensions", {
      enumerable: true,
      get: () => registry.snapshot().installed().filter(extension => !runtime.optional.has(extension.name)),
    });
  return {
    models: door.wrap(selection.runtime as unknown as Models),
    registry,
    settings,
    onReport: (report) => params.report(formatDurableReport(scope, report, params.attention)),
  };
}

/** Held while maintenance reclaims a group's results. A waiting message or command sets `yield`. */
type ReclamationGate = { promise: Promise<void>; resolve: () => void; yield: boolean };

type MaintenanceMember = {
  readonly key: string;
  readonly scope: Scope;
  readonly phone: string;
  conversationId?: number;
  cancelBefore?: ControlWatermark;
  clearBefore?: ControlWatermark;
  worker?: Promise<void>;
  gate?: Promise<void>;
  starting?: Promise<void>;
  replaying?: Promise<void>;
  current?: { requestId: string; startedAt: number; deadlineError?: AbortReason };
  uses: number;
};

export class SpaceMaintainer<TMember extends MaintenanceMember = MaintenanceMember> {
  readonly #layout: Layout;
  readonly #context: Context;
  readonly #closingSignal: AbortSignal;
  readonly #resultRetentionMs: number;
  readonly #attachmentRetentionMs: number | undefined;
  readonly #attention: Attention;
  readonly #report: (error: unknown) => void;
  readonly #results: ResultMaintenance;
  readonly #reclaiming = new Map<string, ReclamationGate>();
  readonly #memberCursors = new Map<string, number>();
  readonly #host: {
    hasActiveMemberInSpace(scope: Scope): boolean;
    acquireMaintenanceMember(scope: Scope, phone: string): TMember;
    holdMember(member: TMember): () => void;
    pruneMember(member: TMember, now: number): void;
    pruneAllMembers(now: number): void;
    discardAttachments(space: Scope, phone: string, voided: readonly Attachment[]): void;
    placesFor(scope: Scope, phone: string): { tempDir: string; artifactsDir?: string };
  };
  #spaces?: SpaceHarnesses;
  #maintenanceCursor = 0;
  #statsLedger?: Database;

  constructor(options: {
    layout: Layout;
    context: Context;
    closingSignal: AbortSignal;
    resultRetentionMs: number;
    attachmentRetentionMs: number | undefined;
    attention: Attention;
    report: (error: unknown) => void;
    hasActiveMemberInSpace(scope: Scope): boolean;
    acquireMaintenanceMember(scope: Scope, phone: string): TMember;
    holdMember(member: TMember): () => void;
    pruneMember(member: TMember, now: number): void;
    pruneAllMembers(now: number): void;
    discardAttachments(space: Scope, phone: string, voided: readonly Attachment[]): void;
    placesFor(scope: Scope, phone: string): { tempDir: string; artifactsDir?: string };
  }) {
    this.#layout = options.layout;
    this.#context = options.context;
    this.#closingSignal = options.closingSignal;
    this.#resultRetentionMs = options.resultRetentionMs;
    this.#attachmentRetentionMs = options.attachmentRetentionMs;
    this.#attention = options.attention;
    this.#report = options.report;
    this.#results = new ResultMaintenance({ context: options.context, signal: options.closingSignal, warn: line => log.warn(line) });
    this.#host = {
      hasActiveMemberInSpace: options.hasActiveMemberInSpace,
      acquireMaintenanceMember: options.acquireMaintenanceMember,
      holdMember: options.holdMember,
      pruneMember: options.pruneMember,
      pruneAllMembers: options.pruneAllMembers,
      discardAttachments: options.discardAttachments,
      placesFor: options.placesFor,
    };
  }

  bindSpaces(spaces: SpaceHarnesses): void {
    this.#spaces = spaces;
  }

  close(): void {
    this.#statsLedger?.close();
    this.#statsLedger = undefined;
  }

  isReclaiming(scope: Scope): boolean {
    return this.#reclaiming.has(scopeKey(scope));
  }

  async yieldToReclamation(scope: Scope): Promise<void> {
    for (let gate; (gate = this.#reclaiming.get(scopeKey(scope)));) {
      gate.yield = true;
      await waitFor(gate.promise, this.#closingSignal);
    }
  }

  readonly settled = (candidates: readonly RequestRecord[]): ReadonlySet<string> => {
    try { return settledAsks(this.#ledger(), candidates.map(record => ({ requestId: record.requestId, at: record.createdAt }))); }
    catch { return new Set(); }
  };

  countAsk(scope: Scope, phone: string, requestId: string, at: number): void {
    try { countAsk(this.#ledger(), scope, phone, requestId, at); } catch (error) { this.#report(error); }
  }

  async syncStats(harness: Harness, member: { readonly scope: Scope; readonly phone: string; conversationId?: number }): Promise<void> {
    if (this.#closingSignal.aborted) return;
    try {
      const regressed = await syncMemberStats(
        this.#ledger(),
        harness,
        { scope: member.scope, phone: member.phone, conversationId: member.conversationId },
        this.#context,
      );
      if (regressed.length) {
        this.#attention.note("statsRegressed", member.scope);
        log.warn(`统计累计值回退（会话库被替换为较早的副本），已按当前值重设基准，本次不入账 - ${scopeLabel(member.scope)}, 用户: ${member.phone}, 项目: ${regressed.join("、")}`);
      }
    } catch (error) {
      if (!this.#closingSignal.aborted) this.#report(error);
    }
  }

  async memberList(harness: Harness): Promise<{ phone: string; conversationId: number }[]> {
    const ids = await conversationIds(harness, this.#context, true);
    const members: { phone: string; conversationId: number }[] = [];
    for (const id of ids) {
      const identity = await harness.snapshot(IdentityDoc, id as ConversationId, this.#context);
      if (identity?.phone) members.push({ phone: identity.phone, conversationId: id });
    }
    return members;
  }

  async pendingWork(harness: Harness, context: Context): Promise<boolean> {
    if ((await pendingControls(harness, context)).length) return true;
    for (const { phone, conversationId } of await this.memberList(harness)) {
      if ((await inboxItems(harness, conversationId, context)).length) return true;
      const records = await memberRecords(harness, phone, context);
      if (Object.values(records.attachments).some(attachment => attachment.state === "pending")) return true;
      if (pendingDeliveries(records).length) return true;
    }
    return false;
  }

  /** Startup gate of a space: before scheduling resumes. */
  async prepareSpace(params: {
    harness: Harness;
    scope: Scope;
    context: Context;
    runtime: SpaceRuntime;
    stateDb?: Database;
    onEpochOpened: (epoch: number) => void;
    acquireMember: (scope: Scope, phone: string) => TMember;
    addRequest: (requestId: string, key: string) => void;
    holdMemberResume: (member: TMember) => () => void;
    pruneMemberDefault: (member: TMember) => void;
    replayControl: (harness: Harness, member: TMember, command: ControlCommand, requestId: string, reply?: ReplyContext) => Promise<void>;
    scheduleDownload: (scope: Scope, phone: string, id: string) => void;
    kickMember: (member: TMember) => void;
    autoDeliver: (member: TMember, requestId: string) => Promise<void>;
    track: (work: Promise<unknown>) => void;
  }): Promise<void> {
    const { harness, scope, context, runtime } = params;
    const parts = new Map<PreparePart, number>();
    const timed = async <T>(part: PreparePart, work: () => Promise<T>): Promise<T> => {
      const started = performance.now();
      try { return await work(); } finally { parts.set(part, (parts.get(part) ?? 0) + performance.now() - started); }
    };
    const controls = await timed("controls", async () => {
      runtime.epoch = await harness.commit(async (tx) => {
        const doc = await tx.doc(ControlsDoc), epoch = doc.epoch ?? 0;
        if (!Number.isSafeInteger(epoch) || epoch < 0 || epoch >= Number.MAX_SAFE_INTEGER) throw new Error("会话库的控制世代无效");
        return doc.epoch = epoch + 1;
      }, context);
      params.onEpochOpened(runtime.epoch);
      return pendingControls(harness, context);
    });
    runtime.door.loadControls(controls.map(({ phone, requestId, seq }) => ({ phone, requestId, seq })));
    await timed("sessions", () => runtime.door.loadSessions(context));
    const kicks: TMember[] = [];
    const deliveries: { member: TMember; requestId: string }[] = [];
    const downloads: { phone: string; id: string }[] = [];
    const members = await timed("members", () => this.memberList(harness));
    if (members.length) {
      await timed("identity", () => ensureStorageIdentities(this.#layout, scope, members.map(member => member.phone), params.stateDb));
      for (const part of ["office", "stats", "inbox", "records"] as const) parts.set(part, 0);
      let cursor = 0;
      const workerCount = Math.min(PREPARE_CONCURRENCY, members.length);
      await Promise.all(Array.from({ length: workerCount }, async () => {
        while (cursor < members.length) {
          const { phone, conversationId } = members[cursor++]!;
          await timed("office", () => recoverOfficeProfiles(userTmp(this.#layout, scope, phone), deferred => log.warn(`Office 待物理回收：${deferred}`)).catch(error => this.#report(error)));
          const member = params.acquireMember(scope, phone);
          member.conversationId = conversationId;
          await timed("stats", () => this.syncStats(harness, member));
          const inboxState = await timed("inbox", () => harness.snapshot(InboxDoc, conversationId as ConversationId, context));
          member.cancelBefore = maxWatermark(inboxState?.cancelBefore, member.cancelBefore);
          member.clearBefore = maxWatermark(inboxState?.clearBefore, member.clearBefore);
          const items = inboxState?.items ?? [];
          for (const item of items) if (item.cancelled !== true) params.addRequest(item.requestId, member.key);
          const head = items[0];
          if (head?.startedAt !== undefined && head.cancelled !== true) {
            member.current = { requestId: head.requestId, startedAt: head.startedAt };
            markRunning(member.scope, member.phone, taskNumber(head.requestId));
          }
          if (head !== undefined) kicks.push(member);
          const records = await timed("records", async () => {
            let currentRecords = await memberRecords(harness, phone, context);
            if (Object.values(currentRecords.requests).some(record => record.delivery?.parts.some(part => part.state === "sending") || record.files.some(file => file.state === "sending"))) {
              await harness.commit(async tx => { settleInterrupted(await recordsOf(tx, phone)); }, context);
              currentRecords = await memberRecords(harness, phone, context);
            }
            for (const record of pendingDeliveries(currentRecords)) deliveries.push({ member, requestId: record.requestId });
            return currentRecords;
          });
          for (const attachment of Object.values(records.attachments)) if (attachment.state === "pending") downloads.push({ phone, id: attachment.id });
        }
      }));
    }
    runtime.prepared = { members: members.length, parts };
    harness.resume();
    params.track((async () => {
      for (const control of controls) {
        const member = params.acquireMember(scope, control.phone);
        const release = params.holdMemberResume(member);
        const run: Promise<void> = (member.replaying ?? Promise.resolve()).then(async () => {
          const handle = await this.#spaces!.acquire(scope);
          try { await params.replayControl(handle.harness, member, control.command, control.requestId, control.reply); } finally { handle.release(); }
        }).finally(release);
        const replaying = run.catch((error) => this.#report(error));
        member.replaying = replaying;
        void replaying.finally(() => { if (member.replaying === replaying) member.replaying = undefined; params.pruneMemberDefault(member); });
      }
      for (const { phone, id } of downloads) params.scheduleDownload(scope, phone, id);
      for (const member of kicks) params.kickMember(member);
      for (const { member, requestId } of deliveries) params.track(params.autoDeliver(member, requestId));
    })());
  }

  /** Visit a bounded rotation of known spaces, including idle spaces evicted from the connection cache. */
  async maintain(now = Date.now()): Promise<void> {
    const spaces = this.#spaces!;
    await spaces.sweep();
    try { pruneAskIds(this.#ledger(), now); } catch (error) { this.#report(error); }
    const known = spaces.knownSpaces;
    const selected = Array.from({ length: Math.min(8, known.length) }, (_, i) => known[(this.#maintenanceCursor + i) % known.length]!);
    this.#maintenanceCursor = known.length ? (this.#maintenanceCursor + selected.length) % known.length : 0;
    for (const scope of selected) {
      if (this.#closingSignal.aborted) return;
      await this.#maintainSpace(scope, now).catch(error => { if (!this.#closingSignal.aborted) this.#report(error); });
    }
    this.#host.pruneAllMembers(now);
  }

  async #maintainSpace(scope: Scope, now: number): Promise<void> {
    const handle = await this.#spaces!.acquire(scope);
    try {
      await this.#pruneSpace(scope, handle.harness, now).catch(error => this.#report(error));
      const key = scopeKey(scope);
      if (this.#reclaiming.has(key) || this.#host.hasActiveMemberInSpace(scope)) return;
      const gate: ReclamationGate = { ...Promise.withResolvers<void>(), yield: false };
      this.#reclaiming.set(key, gate);
      try {
        const yielding = () => gate.yield || this.#closingSignal.aborted;
        const values = await idleSpaceReferences(handle.harness, this.#context, yielding);
        if (!values) return;
        const members = await this.memberList(handle.harness);
        for (const member of members) {
          if (yielding()) return;
          values.push(await memberRecords(handle.harness, member.phone, this.#context));
        }
        const references = resultReferences(values);
        const start = (this.#memberCursors.get(key) ?? 0) % Math.max(1, members.length);
        let visited = 0;
        for (const member of [...members.slice(start), ...members.slice(0, start)]) {
          if (yielding()) break;
          visited++;
          const state = this.#host.acquireMaintenanceMember(scope, member.phone);
          state.uses++;
          try {
            state.conversationId = member.conversationId;
            await this.syncStats(handle.harness, state);
            const live = await handle.harness.snapshot(LiveDoc, member.conversationId as ConversationId, this.#context);
            const busy = state.worker !== undefined || state.gate !== undefined || state.current !== undefined
              || (await inboxItems(handle.harness, member.conversationId, this.#context)).length > 0
              || live?.run !== undefined || !!live?.compactions?.length;
            if (busy) continue;
            const release = this.#host.holdMember(state);
            try {
              if (state.starting || state.current || state.worker) continue;
              const places = this.#host.placesFor(scope, member.phone);
              await recoverOfficeProfiles(places.tempDir, deferred => log.warn(`Office 待物理回收：${deferred}`)).catch(error => this.#report(error));
              await this.#results.member(
                handle.harness,
                state.phone,
                places.tempDir,
                now - this.#resultRetentionMs,
                references,
                memberArtifacts(this.#layout, scope, member.phone),
              ).catch((error) => this.#report(error));
            } finally { release(); }
          } finally {
            state.uses--;
            this.#host.pruneMember(state, now);
          }
        }
        if (members.length) this.#memberCursors.set(key, (start + visited) % members.length);
        else this.#memberCursors.delete(key);
      } finally {
        this.#reclaiming.delete(key);
        gate.resolve();
      }
    } finally { handle.release(); }
  }

  async #pruneSpace(space: Scope, harness: Harness, now: number): Promise<void> {
    const phones = (await this.memberList(harness)).map(member => member.phone);
    const voided = await harness.commit(async tx => {
      const receipts = await tx.doc(ReceiptsDoc);
      const records = new Map<string, Awaited<ReturnType<typeof recordsOf>>>();
      const expired: [string, Attachment[]][] = [];
      for (const phone of new Set([...phones, ...Object.values(receipts.items).map(receipt => receipt.phone)])) {
        const own = await recordsOf(tx, phone);
        pruneRecords(own, now, this.settled);
        expired.push([phone, expireAttachments(own, now, this.#attachmentRetentionMs)]);
        records.set(phone, own);
      }
      pruneReceipts(receipts, receipt => receipt.request !== undefined && records.get(receipt.phone)?.requests[receipt.request] !== undefined, now);
      return expired;
    }, this.#context);
    for (const [phone, attachments] of voided) this.#host.discardAttachments(space, phone, attachments);
  }

  #ledger(): Database {
    return this.#statsLedger ??= openStatsLedger(this.#layout.stats);
  }
}
