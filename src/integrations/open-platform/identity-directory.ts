// 通讯录映射：平台成员标识 union_id（及群 @ 提醒用的 IM userId）→ 手机号与姓名。
// 消息路径只同步读本地表，不调外部接口。表由目录扫描（以及未知 union_id 的受限单点查询）维护。
// 每次扫描直接完整分页遍历范围内的部门和成员（/open/v2/dept/users/list 原生返回 phone、union_id、name）：
//   - 应用新范围：保存的范围（directory-scope.ts）与生效范围不同。新名单在内存里备齐，遍历完整且没有冲突时，在一个事务里
//     整表换成新名单并记下生效范围，不受撤销人数的限制。否则（或被更新的范围取代）一行不改，旧范围继续生效。
//   - 日常同步（含还没有生效记录时）：表里没有的号码在遍历中一出现就写入（union_id 已属于别的号码的那些等遍历完再定，遍历后发现
//     冲突的撤回）；完整且无冲突的一轮撤销缺席的手机号。一次缺席超过有效映射 10% 且多于 20 条时先不撤销，过一段时间再完整同步
//     一轮复核，两轮都缺席的才撤销。
// 映射表是通讯录副本，与凭据同等敏感：日志只写计数，不写手机号、姓名和 ID。
import type { Database, Statement } from "bun:sqlite";
import { AsyncSemaphore } from "../../core/async-semaphore.ts";
import { PHONE_PATTERN } from "../../core/config.ts";
import { log } from "../../core/log.ts";
import { DepartmentTree, emptyWalk, type TreeWalk } from "./department-tree.ts";
import type { DirectoryClient, DirectoryMember, Page } from "./directory.ts";
import { type DirectoryScope, parseScopeRecord, ROOT_DEPARTMENT, sameScope, scopeDepartments, scopeRecord } from "./directory-scope.ts";

export interface DirectoryIdentity {
  readonly phone: string;
  readonly unionId: string;
  readonly name: string;
  readonly rawImUserId?: string;
}

/** initial：还没有生效记录时启动；scope：保存了新范围（或启动时继续未完成的应用）；recheck：大批缺席后的复核；retry：上一轮没成。 */
export type ScanTrigger = "initial" | "daily" | "unknown" | "scope" | "recheck" | "retry";
/** apply：应用新范围（临时名单，一次切换）；routine：日常同步。 */
type ScanMode = "apply" | "routine";

export interface ScanSummary {
  readonly id: number;
  readonly trigger: ScanTrigger;
  readonly mode?: ScanMode;
  readonly scope?: DirectoryScope;
  readonly startedAt: number;
  finishedAt?: number;
  /** 全部分页、验签和解密都成功，每名成员都有手机号和 union_id。 */
  complete: boolean;
  /** 被更新的范围取代而中止：不算失败。 */
  superseded?: true;
  departments: number;
  members: number;
  added: number;
  renamed: number;
  replaced: number;
  revoked: number;
  /** 一次缺席太多、等复核的条数。 */
  suspected: number;
  conflicts: number;
  failures: number;
  error?: string;
}

/**
 * effective：名单按保存的范围建成；applying：正在按它同步，之前的名单仍然生效；failed：上一次没成，之前的名单仍然生效，等重试；
 * unset：没有保存的范围，不同步。
 */
type ScopeState = "applying" | "effective" | "failed" | "unset";

export interface DirectoryStatus {
  readonly mappings: number;
  /** 保存的范围；未设置时没有。 */
  readonly scope?: DirectoryScope;
  readonly state: ScopeState;
  /** 名单按哪个范围建成、何时生效；还没有完成过首次同步时没有。 */
  readonly effective?: { readonly scope: DirectoryScope; readonly since: number };
  /** 上一轮没成的原因（没有扫描在进行时）。 */
  readonly failure?: string;
  /** 下一次自动重试的时间。 */
  readonly retryAt?: number;
  /** 一次缺席太多、等复核的人数和复核时间。 */
  readonly recheck?: { readonly count: number; readonly at: number };
  readonly lastScan?: ScanSummary;
  readonly lastCompleteAt?: number;
  readonly running?: { readonly trigger: ScanTrigger; readonly mode: ScanMode; readonly startedAt: number; readonly phase: string;
    readonly departments: number; readonly members: number; readonly resolved: number };
}

export interface DirectoryOptions {
  readonly concurrency?: number;
  /** 未知 ID 触发扫描的冷却时间。 */
  readonly unknownCooldownMs?: number;
  /** 保存的范围（data/config/directory.json）；undefined 为未设置：不扫描，已有映射照常查询。 */
  readonly scope: DirectoryScope | undefined;
  /** 大批缺席到复核的间隔。 */
  readonly recheckDelayMs?: number;
  /** 连续失败后的重试间隔，用完后一直用最后一个。 */
  readonly retryDelaysMs?: readonly number[];
  readonly now?: () => number;
}

const SCHEMA = `
CREATE TABLE IF NOT EXISTS directory_members (
  phone TEXT PRIMARY KEY,
  union_id TEXT NOT NULL UNIQUE,
  name TEXT NOT NULL,
  raw_im_user_id TEXT,
  updated_at INTEGER NOT NULL
) STRICT;
CREATE INDEX IF NOT EXISTS idx_directory_members_raw_im ON directory_members(raw_im_user_id) WHERE raw_im_user_id IS NOT NULL;
CREATE TABLE IF NOT EXISTS directory_binding (singleton INTEGER PRIMARY KEY CHECK (singleton = 1), app TEXT NOT NULL) STRICT;
CREATE TABLE IF NOT EXISTS directory_scans (
  id INTEGER PRIMARY KEY AUTOINCREMENT, trigger TEXT NOT NULL, started_at INTEGER NOT NULL, finished_at INTEGER,
  complete INTEGER NOT NULL DEFAULT 0, summary TEXT NOT NULL
) STRICT;
CREATE TABLE IF NOT EXISTS directory_effective (singleton INTEGER PRIMARY KEY CHECK (singleton = 1), scope TEXT NOT NULL, since INTEGER NOT NULL) STRICT;
`;

const KEEP_SCANS = 50;
const REVOKE_RATIO = 0.1;
const REVOKE_MIN = 20;
const RECHECK_DELAY_MS = 10 * 60_000;
const RETRY_DELAYS_MS = [5 * 60_000, 15 * 60_000, 60 * 60_000];
const UNION_LOOKUP_COOLDOWN_MS = 60_000;
const UNION_LOOKUP_CONCURRENCY = 2;

type MemberRow = { phone: string; unionId: string; name: string; rawImUserId: string | null; updatedAt: number };
type Running = { trigger: ScanTrigger; mode: ScanMode; target: DirectoryScope; startedAt: number; phase: string; departments: number; members: number;
  resolved: number; controller: AbortController; done: Promise<ScanSummary> };
type Round = { state: Running; summary: ScanSummary; client: DirectoryClient; slots: AsyncSemaphore; signal: AbortSignal };
type SeenMember = { unionId: string; name: string };
type Walk = {
  seen: Map<string, SeenMember>;
  conflictedPhones: Set<string>;
  unionOwners: Map<string, Set<string>>;
  tree: TreeWalk;
};
type FollowUp = { kind: "retry" | "recheck"; at: number; timer: ReturnType<typeof setTimeout> };

const SCOPE_CHANGED = "通讯录范围已变更，已重新开始同步";
const SCOPE_UNSET = "还没有设置通讯录同步范围，不同步";

function toIdentity(row: Pick<MemberRow, "phone" | "unionId" | "name" | "rawImUserId">): DirectoryIdentity {
  return {
    phone: row.phone,
    unionId: row.unionId,
    name: row.name,
    ...(row.rawImUserId ? { rawImUserId: row.rawImUserId } : {}),
  };
}

export class IdentityDirectory {
  readonly #db: Database;
  /** 同步范围内的部门树（推送用）。 */
  readonly departments: DepartmentTree;
  readonly #byUnion: Statement<MemberRow, [string]>;
  readonly #byPhoneStmt: Statement<MemberRow, [string]>;
  readonly #concurrency: number;
  readonly #cooldown: number;
  readonly #recheckDelay: number;
  readonly #retryDelays: readonly number[];
  readonly #now: () => number;
  readonly #userLookups = new AsyncSemaphore(UNION_LOOKUP_CONCURRENCY);
  readonly #resolvingUnion = new Map<string, Promise<DirectoryIdentity | undefined>>();
  readonly #unionCooldown = new Map<string, number>();
  #running: Running | undefined;
  #requested: DirectoryScope | undefined;
  #effective: { scope: DirectoryScope; since: number } | undefined;
  /** 日常同步发现的大批缺席：这些号码，发现的时间。只在内存里，重启后由下一轮日常同步重新发现。 */
  #suspect: { phones: Set<string>; at: number } | undefined;
  #followUp: FollowUp | undefined;
  #retries = 0;
  #changing: Promise<void> = Promise.resolve();
  #closed = false;
  #lastUnknownScan = -Infinity;
  /** 本次启动以来遍历读到的选定部门路径：正在应用的范围还不在部门树里时，显示范围用它。 */
  readonly #chosenPaths = new Map<string, string>();

  constructor(db: Database, binding: string, options: DirectoryOptions) {
    this.#db = db;
    this.#concurrency = options.concurrency ?? 12;
    this.#requested = options.scope;
    this.#cooldown = options.unknownCooldownMs ?? 30 * 60_000;
    this.#recheckDelay = options.recheckDelayMs ?? RECHECK_DELAY_MS;
    this.#retryDelays = options.retryDelaysMs?.length ? options.retryDelaysMs : RETRY_DELAYS_MS;
    this.#now = options.now ?? Date.now;
    db.exec(SCHEMA);
    this.departments = new DepartmentTree(db);
    db.transaction(() => {
      const current = (db.query("SELECT app FROM directory_binding WHERE singleton = 1").get() as { app: string } | null)?.app;
      if (current === binding) return;
      // 整个数据目录绑定一个应用（部署记录在启动前已核对）；这里再拒绝一次，不清空通讯录后沿用另一个应用的会话。
      if (current !== undefined) throw new Error("通讯录属于另一个应用或平台环境，拒绝启动；如需改用另一个应用，请在新目录全新部署");
      db.query("INSERT INTO directory_binding (singleton, app) VALUES (1, ?)").run(binding);
    })();
    const effective = db.query("SELECT scope, since FROM directory_effective WHERE singleton = 1").get() as { scope: string; since: number } | null;
    if (effective) {
      // 生效记录只决定下一轮怎么扫：读不懂时按没有记录处理（日常同步），完成后重写。
      try { this.#effective = { scope: parseScopeRecord(effective.scope), since: effective.since }; }
      catch (error) { log.warn(`通讯录生效范围的记录无法识别，下一轮按日常同步处理：${String(error)}`); }
    }
    const cols = "phone, union_id AS unionId, name, raw_im_user_id AS rawImUserId, updated_at AS updatedAt";
    this.#byUnion = db.query(`SELECT ${cols} FROM directory_members WHERE union_id = ?`);
    this.#byPhoneStmt = db.query(`SELECT ${cols} FROM directory_members WHERE phone = ?`);
  }

  /**
   * 同步查询：事件携带的 union_id 当前对应的成员。
   * 命中 union_id 且传入了不同的 rawImUserId 时顺带记下 raw_im_user_id（供群聊接管 @ 提醒使用）。
   */
  lookup(unionId: string, rawImUserId?: string): DirectoryIdentity | undefined {
    const byUnion = this.#byUnion.get(unionId);
    if (!byUnion) return undefined;
    const cleanRaw = rawImUserId && rawImUserId !== byUnion.unionId ? rawImUserId : undefined;
    if (cleanRaw && byUnion.rawImUserId !== cleanRaw) {
      this.#db.transaction(() => {
        this.#db.query("UPDATE directory_members SET raw_im_user_id = NULL WHERE raw_im_user_id = ? AND phone != ?").run(cleanRaw, byUnion.phone);
        this.#db.query("UPDATE directory_members SET raw_im_user_id = ? WHERE phone = ?").run(cleanRaw, byUnion.phone);
      })();
      return toIdentity({ ...byUnion, rawImUserId: cleanRaw });
    }
    return toIdentity(byUnion);
  }

  /** 同步查询：手机号当前对应的成员，即同步范围内有有效映射的人（推送和接管按它核对对象）；没有时为 undefined。 */
  byPhone(phone: string): DirectoryIdentity | undefined {
    const row = this.#byPhoneStmt.get(phone);
    return row ? toIdentity(row) : undefined;
  }

  /**
   * 未知 union_id 的按需单点解析（/open/v2/user/get）：每个 union_id 60 秒冷却，最多 2 并发。
   * 只在已设置同步范围且不越过部门边界时写入映射（全员范围直接接纳；选定部门范围须返回 user_departments 且落在当前部门树内）。
   */
  resolveUnionId(unionId: string, client: Pick<DirectoryClient, "userByUnionId">, signal?: AbortSignal): Promise<DirectoryIdentity | undefined> {
    if (!unionId || this.unset) return Promise.resolve(undefined);
    const active = this.#resolvableScope();
    if (!active) return Promise.resolve(undefined);
    const existing = this.#byUnion.get(unionId);
    if (existing) return Promise.resolve(toIdentity(existing));
    const inFlight = this.#resolvingUnion.get(unionId);
    if (inFlight) return inFlight;
    const now = this.#now(), last = this.#unionCooldown.get(unionId);
    if (last !== undefined && now - last < UNION_LOOKUP_COOLDOWN_MS) return Promise.resolve(undefined);
    if (this.#unionCooldown.size >= 10_000) this.#unionCooldown.delete(this.#unionCooldown.keys().next().value!);
    this.#unionCooldown.set(unionId, now);

    const pending = this.#userLookups.acquire(signal).then(async release => {
      try {
        const user = await client.userByUnionId(unionId, signal);
        if (!user || !PHONE_PATTERN.test(user.phone) || user.unionId !== unionId) return undefined;
        const currentScope = this.#resolvableScope();
        if (!currentScope) return undefined;
        if (currentScope.kind === "departments") {
          if (!user.departmentIds?.length || this.departments.updatedAt === undefined) return undefined;
          if (!user.departmentIds.some(deptId => this.departments.within(deptId, currentScope.departments))) return undefined;
        }
        const inserted = this.#db.transaction(() => {
          const owner = (this.#db.query("SELECT phone FROM directory_members WHERE union_id = ?").get(unionId) as { phone: string } | null)?.phone;
          if (owner !== undefined && owner !== user.phone) return false;
          const prev = this.#byPhoneStmt.get(user.phone);
          const rawImUserId = prev && prev.unionId === unionId ? prev.rawImUserId : null;
          this.#db.query(`INSERT INTO directory_members (phone, union_id, name, raw_im_user_id, updated_at) VALUES (?, ?, ?, ?, ?)
            ON CONFLICT (phone) DO UPDATE SET union_id = excluded.union_id, name = excluded.name, raw_im_user_id = excluded.raw_im_user_id, updated_at = excluded.updated_at`)
            .run(user.phone, unionId, user.name, rawImUserId, this.#now());
          if (user.departmentIds?.length) {
            const link = this.#db.query("INSERT OR IGNORE INTO directory_department_members (department, phone) SELECT id, ? FROM directory_departments WHERE id = ?");
            for (const deptId of user.departmentIds) link.run(user.phone, deptId);
          }
          return true;
        })();
        return inserted ? this.byPhone(user.phone) : undefined;
      } finally {
        release();
      }
    }).finally(() => {
      if (this.#resolvingUnion.get(unionId) === pending) this.#resolvingUnion.delete(unionId);
    });
    this.#resolvingUnion.set(unionId, pending);
    return pending;
  }

  #resolvableScope(): DirectoryScope | undefined {
    if (this.unset) return undefined;
    if (this.settled) return this.#effective!.scope;
    return !this.#effective && this.#requested?.kind === "all" ? this.#requested : undefined;
  }

  get mappings(): number {
    return (this.#db.query("SELECT count(*) AS n FROM directory_members").get() as { n: number }).n;
  }

  /** 保存的范围；未设置时为 undefined。 */
  get scope(): DirectoryScope | undefined { return this.#requested; }

  /** 没有保存的范围：不同步。 */
  get unset(): boolean { return this.#requested === undefined; }

  /** 生效的名单只含选定部门的成员（还没有生效记录时看保存的范围）。 */
  get scoped(): boolean { return (this.#effective?.scope ?? this.#requested)?.kind === "departments"; }

  /** 名单按保存的范围建成。 */
  get settled(): boolean {
    return this.#requested !== undefined && this.#effective !== undefined && sameScope(this.#effective.scope, this.#requested);
  }

  /** 保存的范围还没生效：正在应用或等重试，之前的名单仍然生效。 */
  get applying(): boolean { return this.#requested !== undefined && !this.settled; }

  /** 还没有完成过一次完整扫描（首次同步进行中或失败）。 */
  get initializing(): boolean {
    return !this.settled && this.mappings === 0;
  }

  /** 启动时要立即开始的同步：保存的范围还没生效就继续应用；已生效或未设置时为 undefined。 */
  startupTrigger(): "initial" | "scope" | undefined {
    if (this.#requested === undefined || this.settled) return undefined;
    return this.#effective ? "scope" : "initial";
  }

  status(): DirectoryStatus {
    const last = this.#db.query("SELECT summary FROM directory_scans WHERE finished_at IS NOT NULL ORDER BY id DESC LIMIT 1").get() as { summary: string } | null;
    const complete = this.#db.query("SELECT finished_at AS at FROM directory_scans WHERE complete = 1 ORDER BY id DESC LIMIT 1").get() as { at: number } | null;
    const lastScan = last ? JSON.parse(last.summary) as ScanSummary : undefined;
    const running = this.#running, followUp = this.#followUp, suspect = this.#suspect;
    const failure = !running && lastScan && !lastScan.superseded && (!lastScan.complete || lastScan.conflicts > 0)
      ? lastScan.error ?? "上一轮同步没有完成" : undefined;
    return {
      mappings: this.mappings,
      ...(this.#requested ? { scope: this.#requested } : {}),
      state: !this.#requested ? "unset" : this.settled ? "effective" : failure ? "failed" : "applying",
      ...(this.#effective ? { effective: { scope: this.#effective.scope, since: this.#effective.since } } : {}),
      ...(failure ? { failure } : {}),
      ...(followUp?.kind === "retry" ? { retryAt: followUp.at } : {}),
      ...(suspect ? { recheck: { count: suspect.phones.size, at: suspect.at + this.#recheckDelay } } : {}),
      ...(lastScan ? { lastScan } : {}),
      ...(complete ? { lastCompleteAt: complete.at } : {}),
      ...(running ? { running: { trigger: running.trigger, mode: running.mode, startedAt: running.startedAt, phase: running.phase,
        departments: running.departments, members: running.members, resolved: running.resolved } } : {}),
    };
  }

  /**
   * 保存的范围和生效范围里各部门的路径（控制台显示范围用；不调用平台）：本次启动以来遍历读到的，或部门树里的。
   * 两处都没有的部门不列出。
   */
  scopePaths(): Record<string, string> {
    const ids = [...new Set([this.#requested, this.#effective?.scope].flatMap(scope => scope ? scopeDepartments(scope) ?? [] : []))];
    const tree = this.departments.paths(ids);
    return Object.fromEntries(ids.flatMap(id => {
      const path = this.#chosenPaths.get(id) ?? tree.get(id);
      return path ? [[id, path]] : [];
    }));
  }

  /**
   * 未知或已失效的成员身份：触发一次扫描（同一时间只跑一个；未知触发有冷却；未设置范围时不扫描）。返回是否新开始了扫描。
   */
  requestScan(client: DirectoryClient, signal: AbortSignal): boolean {
    if (this.#closed || signal.aborted || this.#requested === undefined || this.#running || this.#now() - this.#lastUnknownScan < this.#cooldown) return false;
    this.#lastUnknownScan = this.#now();
    this.#start("unknown", client, signal);
    return true;
  }

  /** 取消待执行的跟进定时器，中止并等待进行中的范围变更、单点解析与目录扫描结束（关库前调用）。 */
  async drain(): Promise<void> {
    this.#closed = true;
    this.#cancelFollowUp();
    for (;;) {
      const beforeChanging = this.#changing;
      const hadWork = this.#running !== undefined || this.#resolvingUnion.size > 0;
      const pending: Promise<unknown>[] = [
        beforeChanging,
        ...this.#resolvingUnion.values(),
        ...(this.#running ? [this.#running.done] : []),
      ];
      this.#running?.controller.abort();
      await Promise.allSettled(pending);
      this.#cancelFollowUp();
      if (!hadWork && this.#changing === beforeChanging && this.#running === undefined && this.#resolvingUnion.size === 0) break;
    }
  }

  /**
   * 保存新的同步范围（部门已由调用方向平台核对）并立即开始应用。多次更换按调用顺序逐个处理，最后保存的那个生效：`persist`
   * 写范围文件，随后正在进行的扫描中止（中止的应用不改任何映射），按新范围开始扫描。与保存的范围相同时：已生效答 unchanged；
   * 正在应用则不重来，上次没成就立即重试（started）。改回当前生效的范围时取消未完成的应用，不扫描（cancelled）。
   * 从未设置改成任何范围都立即开始扫描（started）。
   */
  async changeScope(scope: DirectoryScope, client: DirectoryClient, signal: AbortSignal,
    persist: (scope: DirectoryScope) => Promise<void>): Promise<"unchanged" | "started" | "cancelled"> {
    const previous = this.#changing, turn = Promise.withResolvers<void>();
    this.#changing = turn.promise;
    await previous;
    try {
      const requested = this.#requested;
      if (requested && sameScope(scope, requested)) {
        if (this.settled) return "unchanged";
        if (!this.#running && !this.#closed && !signal.aborted) this.#start(this.#effective && !sameScope(this.#effective.scope, scope) ? "scope" : "initial", client, signal);
        return "started";
      }
      await persist(scope);
      this.#requested = scope;
      this.#suspect = undefined;
      this.#retries = 0;
      this.#cancelFollowUp();
      const running = this.#running;
      if (running) {
        running.controller.abort(new Error(SCOPE_CHANGED));
        await running.done.catch(() => undefined);
      }
      if (requested && this.settled) return "cancelled";
      // 中止与这里之间，未知成员触发的扫描已按新范围开始时，scan 交回那一次。
      if (!this.#closed && !signal.aborted) this.#start(!requested && !this.#effective ? "initial" : "scope", client, signal);
      return "started";
    } finally { turn.resolve(); }
  }

  /** 运行一次扫描；已有扫描在跑时返回那一次的结果。未设置范围时拒绝。 */
  scan(trigger: ScanTrigger, client: DirectoryClient, signal: AbortSignal): Promise<ScanSummary> {
    if (this.#running) return this.#running.done;
    const target = this.#requested;
    if (!target) return Promise.reject(new Error(SCOPE_UNSET));
    this.#cancelFollowUp();
    const mode: ScanMode = this.#effective && !sameScope(this.#effective.scope, target) ? "apply" : "routine";
    const state: Running = { trigger, mode, target, startedAt: this.#now(), phase: "遍历部门", departments: 0, members: 0, resolved: 0,
      controller: new AbortController(), done: undefined as unknown as Promise<ScanSummary> };
    this.#running = state;
    state.done = this.#scan(state, client, signal).finally(() => { if (this.#running === state) this.#running = undefined; });
    return state.done;
  }

  /** 在后台开始一次扫描；失败只记日志（服务停止时不记）。 */
  #start(trigger: ScanTrigger, client: DirectoryClient, signal: AbortSignal): void {
    void this.scan(trigger, client, signal).catch(error => { if (!signal.aborted) log.error(`通讯录同步失败：${String(error)}`); });
  }

  async #scan(state: Running, client: DirectoryClient, service: AbortSignal): Promise<ScanSummary> {
    const signal = AbortSignal.any([service, state.controller.signal]);
    const db = this.#db;
    const id = Number(db.query("INSERT INTO directory_scans (trigger, started_at, summary) VALUES (?, ?, '{}')").run(state.trigger, state.startedAt).lastInsertRowid);
    const summary: ScanSummary = { id, trigger: state.trigger, mode: state.mode, scope: state.target, startedAt: state.startedAt, complete: true,
      departments: 0, members: 0, added: 0, renamed: 0, replaced: 0, revoked: 0, suspected: 0, conflicts: 0, failures: 0 };
    const round: Round = { state, summary, client, slots: new AsyncSemaphore(this.#concurrency), signal };
    const label = state.mode === "apply" ? "应用新范围" : "日常同步";
    log.info(`通讯录同步开始（${state.trigger}，${label}）`);
    let retry = false;
    try {
      retry = state.mode === "apply" ? await this.#apply(round) : await this.#routine(round);
    } catch (error) {
      summary.complete = false;
      // 换范围中止的一轮不算失败：新一轮随即开始。
      if (!state.controller.signal.aborted || service.aborted) {
        summary.error = error instanceof Error ? error.message : String(error);
        throw error;
      }
      summary.superseded = true;
      summary.error = SCOPE_CHANGED;
    } finally {
      summary.finishedAt = this.#now();
      db.query("UPDATE directory_scans SET finished_at = ?, complete = ?, summary = ? WHERE id = ?")
        .run(summary.finishedAt, summary.complete && summary.conflicts === 0 ? 1 : 0, JSON.stringify(summary), id);
      db.query("DELETE FROM directory_scans WHERE id <= ? AND id NOT IN (SELECT id FROM directory_scans WHERE complete = 1 ORDER BY id DESC LIMIT 1)").run(id - KEEP_SCANS);
      if (!service.aborted && !summary.superseded) this.#followUpAfter(!summary.complete || summary.conflicts > 0 || retry, client, service);
      log.info(`通讯录同步结束（${state.trigger}，${label}）：${summary.complete ? "完整" : "不完整"}，部门 ${summary.departments}，成员 ${summary.members}，` +
        `新增 ${summary.added}，改名 ${summary.renamed}，替换 ${summary.replaced}，撤销 ${summary.revoked}，待复核 ${summary.suspected}，` +
        `冲突 ${summary.conflicts}，有效映射 ${this.mappings}${summary.error ? `；${summary.error}` : ""}` +
        (this.#followUp ? `；${Math.ceil((this.#followUp.at - this.#now()) / 60_000)} 分钟后${this.#followUp.kind === "retry" ? "重试" : "复核"}` : ""));
    }
    return summary;
  }

  /**
   * 应用新范围：新名单在内存里备齐，遍历完整且没有冲突时在一个事务里换上，并记下生效范围。返回是否要重试（没换上时总要）。
   */
  async #apply(round: Round): Promise<boolean> {
    const { state, summary, signal } = round, db = this.#db;
    const rows = this.#rows();
    const walk: Walk = { seen: new Map(), conflictedPhones: new Set(), unionOwners: new Map(), tree: emptyWalk() };
    await this.#walk(round, walk, () => {});
    const sharedUnionPhones = this.#sharedUnionPhones(walk);
    if (!summary.complete || summary.conflicts > 0) {
      const conflictNote = walk.conflictedPhones.size
        ? `通讯录有 ${walk.conflictedPhones.size} 个手机号对应不同姓名或平台 ID`
        : `新名单里有 ${summary.conflicts} 个平台 ID 同时对应多个手机号`;
      summary.error = `${summary.error ?? conflictNote}；新范围暂不应用，之前的名单继续生效`;
      log.warn(`通讯录同步：${summary.error}`);
      return true;
    }

    const now = this.#now();
    const list = new Map<string, MemberRow>();
    for (const [phone, { unionId, name }] of walk.seen) {
      if (walk.conflictedPhones.has(phone) || sharedUnionPhones.has(phone)) continue;
      const prev = rows.get(phone);
      const rawImUserId = prev && prev.unionId === unionId ? prev.rawImUserId : null;
      list.set(phone, { phone, unionId, name, rawImUserId, updatedAt: now });
    }

    for (const entry of list.values()) {
      const prev = rows.get(entry.phone);
      if (!prev) summary.added++;
      else {
        if (prev.unionId !== entry.unionId) summary.replaced++;
        if (prev.name !== entry.name) summary.renamed++;
      }
    }
    summary.revoked = [...rows.keys()].filter(phone => !list.has(phone)).length;

    // 一次切换：被更新的范围取代的一轮到这里已经中止。
    signal.throwIfAborted();
    state.phase = "应用新名单";
    db.transaction(() => {
      db.exec("DELETE FROM directory_members");
      const insert = db.query("INSERT INTO directory_members (phone, union_id, name, raw_im_user_id, updated_at) VALUES (?, ?, ?, ?, ?)");
      for (const entry of list.values()) insert.run(entry.phone, entry.unionId, entry.name, entry.rawImUserId, entry.updatedAt);
      this.departments.replace(walk.tree, now);
      this.#recordEffective(state.target, now);
    })();
    this.#effective = { scope: state.target, since: now };
    this.#suspect = undefined;
    return false;
  }

  /** 日常同步：边遍历边加入新成员，完整且无冲突时按复核规则撤销缺席成员。 */
  async #routine(round: Round): Promise<boolean> {
    const { state, summary } = round, db = this.#db;
    const rows = this.#rows();
    const walk: Walk = { seen: new Map(), conflictedPhones: new Set(), unionOwners: new Map(), tree: emptyWalk() };
    const early = new Set<string>();
    const deferred: DirectoryMember[] = [];

    await this.#walk(round, walk, member => {
      if (rows.has(member.phone)) return;
      if ((walk.unionOwners.get(member.unionId)?.size ?? 0) > 1) return;
      let owned = false;
      this.#assign(member.phone, member.unionId, member.name, null, () => { owned = true; return false; });
      if (owned) deferred.push(member);
      else {
        summary.added++;
        early.add(member.phone);
      }
    });

    const { seen, conflictedPhones } = walk;
    const sharedUnionPhones = this.#sharedUnionPhones(walk);
    if (summary.complete) db.transaction(() => this.departments.replace(walk.tree, this.#now()))();

    state.phase = "核对变更";
    for (const phone of new Set([...conflictedPhones, ...sharedUnionPhones])) {
      if (early.has(phone)) {
        db.query("DELETE FROM directory_members WHERE phone = ?").run(phone);
        summary.added--;
      }
    }

    // 先更新已有成员的 union_id 和姓名（如果旧号换了新 union_id，旧 union_id 就空出来给后面的新号使用）。
    const now = this.#now();
    for (const [phone, { unionId, name }] of seen) {
      if (conflictedPhones.has(phone) || sharedUnionPhones.has(phone)) continue;
      if (early.has(phone) && name !== (this.#byPhoneStmt.get(phone)?.name ?? name)) {
        db.query("UPDATE directory_members SET name = ?, updated_at = ? WHERE phone = ?").run(name, now, phone);
      }
      const row = rows.get(phone);
      if (!row) continue;
      if (row.unionId === unionId) {
        if (row.name !== name) {
          db.query("UPDATE directory_members SET name = ?, updated_at = ? WHERE phone = ?").run(name, now, phone);
          summary.renamed++;
        }
        continue;
      }
      const outcome = this.#assign(phone, unionId, name, null, owner => summary.complete && !seen.has(owner));
      if (outcome !== "conflict") {
        if (row.name !== name) summary.renamed++;
        summary.replaced++;
        continue;
      }
      // 旧 ID 已失效，新 ID 属于另一个仍在职的成员：对这个手机号保持 fail-closed。
      db.query("DELETE FROM directory_members WHERE phone = ? AND union_id = ?").run(phone, row.unionId);
      summary.conflicts++;
    }

    for (const member of deferred) {
      if (conflictedPhones.has(member.phone) || sharedUnionPhones.has(member.phone)) continue;
      const outcome = this.#assign(member.phone, member.unionId, member.name, null, owner => summary.complete && !seen.has(owner));
      if (outcome === "conflict") {
        // 如果占着这个 union_id 的旧号本轮仍在（已在 sharedUnionPhones 计过冲突），不再重复计；否则只有在未完整遍历时不替换。
        if (!summary.complete) continue;
        summary.conflicts++;
      } else if (outcome === "replaced") {
        summary.replaced++;
      } else {
        summary.added++;
      }
    }

    // 对账：只有完整且无冲突的一轮才撤销缺席的手机号。
    state.phase = "对账";
    if (!summary.complete || summary.conflicts > 0) {
      if (summary.conflicts > 0) summary.error ??= `通讯录有 ${summary.conflicts} 处身份冲突，本轮不撤销缺席成员`;
      if (summary.conflicts > 0) log.warn(`通讯录同步：${summary.error}`);
    } else this.#reconcile(round, seen);
    return false;
  }

  /**
   * 撤销完整一轮里缺席的成员。一次缺席超过有效映射 10% 且多于 20 条时先不撤销，等复核：复核时间之后的完整一轮仍缺席的才撤销
   * （新缺席的人数再按同样的规则判断）；复核时间之前的一轮不撤销，只把重新出现的人移出待复核名单。没有生效记录且没有待复核的
   * 成员时，这一轮记为生效。
   */
  #reconcile(round: Round, seen: Map<string, SeenMember>): void {
    const { state, summary } = round, db = this.#db, now = this.#now();
    const mapped = (db.query("SELECT phone FROM directory_members").all() as { phone: string }[]).map(row => row.phone);
    const absent = mapped.filter(phone => !seen.has(phone));
    const suspect = this.#suspect;
    let revoke: string[] = [], next: { phones: Set<string>; at: number } | undefined;
    if (suspect && state.startedAt < suspect.at + this.#recheckDelay) {
      const still = new Set(absent.filter(phone => suspect.phones.has(phone)));
      if (still.size) next = { phones: still, at: suspect.at };
    } else {
      const confirmed = suspect ? absent.filter(phone => suspect.phones.has(phone)) : [];
      const fresh = suspect ? absent.filter(phone => !suspect.phones.has(phone)) : absent;
      const large = fresh.length > mapped.length * REVOKE_RATIO && fresh.length > REVOKE_MIN;
      revoke = large ? confirmed : [...confirmed, ...fresh];
      if (large) {
        next = { phones: new Set(fresh), at: now };
        log.warn(`通讯录同步：${fresh.length} 个成员（有效映射 ${mapped.length} 个）本轮缺席，超过一次撤销的上限；` +
          `${Math.ceil(this.#recheckDelay / 60_000)} 分钟后再完整同步一轮复核，仍缺席的才撤销`);
      }
    }
    const record = !next && !this.#effective;
    db.transaction(() => {
      const remove = db.query("DELETE FROM directory_members WHERE phone = ?");
      for (const phone of revoke) remove.run(phone);
      if (record) this.#recordEffective(state.target, now);
    })();
    if (record) this.#effective = { scope: state.target, since: now };
    this.#suspect = next;
    summary.revoked = revoke.length;
    summary.suspected = next?.phones.size ?? 0;
  }

  /**
   * 完整遍历范围内的部门，把成员记进 walk；`fresh` 在每个号码第一次出现时同步调用。遍历不完整时 summary.complete 为 false 并写明原因。
   */
  async #walk(round: Round, walk: Walk, fresh: (member: DirectoryMember) => void): Promise<void> {
    const { state, summary, client, slots, signal } = round;
    const run = async <T>(work: () => Promise<T>): Promise<T> => {
      const release = await slots.acquire(signal);
      try { return await work(); } finally { release(); }
    };
    const chosen = scopeDepartments(state.target);
    const visited = new Set<string>(chosen ?? [ROOT_DEPARTMENT]);
    let level = [...visited];
    // The chosen departments' names and full paths; a failed lookup only leaves a placeholder name in the tree.
    if (chosen) {
      await Promise.all(chosen.map(async id => {
        try {
          const info = await run(() => client.department(id, signal));
          walk.tree.tops.set(id, { name: info.name, path: info.fullName ?? info.name });
          this.#chosenPaths.set(id, info.fullName ?? info.name);
        } catch (error) {
          signal.throwIfAborted();
          walk.tree.tops.set(id, { name: `部门 ${id}`, path: `部门 ${id}` });
          log.warn(`通讯录同步：没有读到一个同步范围部门的名称，部门树里暂用编号：${error instanceof Error ? error.message : String(error)}`);
        }
      }));
    }
    let unidentified = 0;
    const paged = async <T>(fetch: (page: number) => Promise<Page<T>>): Promise<T[]> => {
      const first = await run(() => fetch(1));
      const rest = await Promise.all(Array.from({ length: Math.max(0, first.totalPages - 1) }, (_, i) => run(() => fetch(i + 2))));
      for (const page of [first, ...rest]) unidentified += page.unidentified ?? 0;
      return [first, ...rest].flatMap(page => [...page.items]);
    };
    while (level.length) {
      const next: string[] = [];
      await Promise.all(level.map(async dept => {
        try {
          const [children, members] = await Promise.all([
            paged(page => client.departments(dept, page, signal)),
            paged(page => client.members(dept, page, signal)),
          ]);
          for (const child of children) {
            if (dept === ROOT_DEPARTMENT) { if (!chosen) walk.tree.tops.set(child.id, { name: child.name, path: child.name }); }
            else walk.tree.nodes.set(child.id, { name: child.name, parent: dept });
            if (!visited.has(child.id)) { visited.add(child.id); next.push(child.id); }
          }
          walk.tree.members.set(dept, members.map(member => member.phone));
          for (const member of members) {
            let owners = walk.unionOwners.get(member.unionId);
            if (!owners) { owners = new Set(); walk.unionOwners.set(member.unionId, owners); }
            owners.add(member.phone);

            const known = walk.seen.get(member.phone);
            if (known === undefined) {
              walk.seen.set(member.phone, { unionId: member.unionId, name: member.name });
              fresh(member);
            } else if (known.unionId !== member.unionId || (known.name !== "" && member.name !== "" && known.name !== member.name)) {
              walk.conflictedPhones.add(member.phone);
            } else if (known.name === "" && member.name !== "") {
              walk.seen.set(member.phone, { unionId: known.unionId, name: member.name });
            }
          }
          state.members = walk.seen.size;
          state.resolved = walk.seen.size;
        } catch (error) {
          signal.throwIfAborted();
          summary.complete = false;
          summary.error ??= `部门遍历失败：${error instanceof Error ? error.message : String(error)}`;
        }
        state.departments++;
      }));
      level = next;
    }
    if (unidentified) {
      summary.complete = false;
      summary.error ??= `通讯录有 ${unidentified} 名成员未返回手机号或 union_id，本轮不撤销缺席成员`;
    }
    summary.departments = visited.size;
    summary.members = walk.seen.size;
    summary.conflicts += walk.conflictedPhones.size;
    for (const owners of walk.unionOwners.values()) {
      if (owners.size > 1) summary.conflicts += owners.size - 1;
    }
  }

  #sharedUnionPhones(walk: Walk): Set<string> {
    const shared = new Set<string>();
    for (const owners of walk.unionOwners.values()) {
      if (owners.size > 1) for (const phone of owners) shared.add(phone);
    }
    return shared;
  }

  #rows(): Map<string, MemberRow> {
    const rows = this.#db.query("SELECT phone, union_id AS unionId, name, raw_im_user_id AS rawImUserId, updated_at AS updatedAt FROM directory_members").all() as MemberRow[];
    return new Map(rows.map(row => [row.phone, row]));
  }

  #recordEffective(scope: DirectoryScope, since: number): void {
    this.#db.query("INSERT INTO directory_effective (singleton, scope, since) VALUES (1, ?, ?) ON CONFLICT (singleton) DO UPDATE SET scope = excluded.scope, since = excluded.since")
      .run(scopeRecord(scope), since);
  }

  /** 一轮结束后的自动跟进：没成按退避重试；成了而有待复核的成员时，到复核时间再完整同步一轮。 */
  #followUpAfter(retry: boolean, client: DirectoryClient, signal: AbortSignal): void {
    if (retry) {
      const delay = this.#retryDelays[Math.min(this.#retries, this.#retryDelays.length - 1)]!;
      this.#retries++;
      this.#schedule("retry", delay, client, signal);
      return;
    }
    this.#retries = 0;
    if (this.#suspect) this.#schedule("recheck", Math.max(0, this.#suspect.at + this.#recheckDelay - this.#now()), client, signal);
  }

  #schedule(kind: FollowUp["kind"], delay: number, client: DirectoryClient, signal: AbortSignal): void {
    this.#cancelFollowUp();
    if (this.#closed || signal.aborted) return;
    const timer = setTimeout(() => {
      this.#followUp = undefined;
      if (!this.#closed && !signal.aborted) this.#start(kind, client, signal);
    }, delay);
    timer.unref();
    this.#followUp = { kind, at: this.#now() + delay, timer };
  }

  #cancelFollowUp(): void {
    if (this.#followUp) clearTimeout(this.#followUp.timer);
    this.#followUp = undefined;
  }

  /**
   * 在一个事务里让手机号指向 unionId。ID 已属于另一个手机号时，只有 `replaceable(旧号码)`（本轮完整目录确认旧号码已不在）
   * 才把映射移给新号码；否则不合并，记冲突。
   */
  #assign(phone: string, unionId: string, name: string, rawImUserId: string | null, replaceable: (owner: string) => boolean): "added" | "replaced" | "conflict" {
    const db = this.#db;
    return db.transaction(() => {
      const owner = (db.query("SELECT phone FROM directory_members WHERE union_id = ?").get(unionId) as { phone: string } | null)?.phone;
      if (owner !== undefined && owner !== phone) {
        if (!replaceable(owner)) return "conflict" as const;
        db.query("DELETE FROM directory_members WHERE phone = ?").run(owner);
      }
      const existing = this.#byPhoneStmt.get(phone);
      const preservedRaw = existing && existing.unionId === unionId ? existing.rawImUserId : rawImUserId;
      db.query(`INSERT INTO directory_members (phone, union_id, name, raw_im_user_id, updated_at) VALUES (?, ?, ?, ?, ?)
        ON CONFLICT (phone) DO UPDATE SET union_id = excluded.union_id, name = excluded.name, raw_im_user_id = excluded.raw_im_user_id, updated_at = excluded.updated_at`)
        .run(phone, unionId, name, preservedRaw, this.#now());
      return owner !== undefined || existing !== null ? "replaced" as const : "added" as const;
    })();
  }
}
