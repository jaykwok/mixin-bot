// Secrets stay in the already protected .console tree. Browser DTOs are explicit projections only.
import { closeSync, fsyncSync, linkSync, lstatSync, mkdirSync, openSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { randomUUID } from "node:crypto";
import { configurationForm, configurationSnapshot, assertConfigurationBase,
  editConfiguration, modelListRequest, readAuthSummary, type ConfigurationKind, type ConfigurationSnapshot } from "../config/configuration-form.ts";
import { writeAtomic } from "./console-state.ts";
import { configurationDigest, parseConfigurationDraft, type ConfigurationDraft } from "../config/configuration-draft.ts";
import { readConfigurationState } from "../../src/core/configuration-state.ts";
import type { TaskObservers, TaskRequest, TaskStore, TaskView } from "./tasks.ts";

const ID = /^config-[a-f0-9]{32}$/;
const TTL = 30 * 60_000;
/** The drafts a task consumes, each with the digest it was confirmed with: one for applying a configuration, two for a first deployment. */
export function taskDrafts(request: Pick<TaskRequest, "operation" | "params">): { draft: string; digest: string }[] {
  const ref = (value: unknown) => {
    const item = value as { draft?: unknown; digest?: unknown } | null;
    return item && typeof item === "object" && typeof item.draft === "string" && typeof item.digest === "string" ? [{ draft: item.draft, digest: item.digest }] : [];
  };
  if (request.operation === "configuration-apply") return ref(request.params);
  if (request.operation === "install") return [...ref(request.params.app), ...ref(request.params.models)];
  return [];
}
export class ConfigurationDrafts {
  readonly root: string;
  constructor(readonly project: string, readonly now = Date.now) {
    this.root = join(project, ".console/config-drafts"); mkdirSync(this.root, { recursive: true, mode: 0o700 });
    const stat = lstatSync(this.root);
    if (!stat.isDirectory() || stat.isSymbolicLink() || (process.platform !== "win32" && (stat.mode & 0o077))) throw new Error("配置草稿目录不私有或不是普通目录");
  }
  path(id: string): string { if (!ID.test(id)) throw new Error("配置草稿编号无效"); return join(this.root, id + ".json"); }
  /** Every write is a use: an unbound draft lives TTL after it was last used (the session's own idle limit ends it sooner). */
  private write(draft: ConfigurationDraft): void {
    draft.expiresAt = this.now() + TTL;
    const text = JSON.stringify(draft) + "\n";
    if (Buffer.byteLength(text) > 40 * 1024 * 1024) throw new Error("配置草稿过大，请检查模型目录缓存");
    writeAtomic(this.path(draft.id), text);
  }
  read(id: string): ConfigurationDraft {
    const path = this.path(id);
    let stat;
    // An expired draft is deleted (prune): say so, not the file system's error with this host's path.
    try { stat = lstatSync(path); }
    catch (error) { if ((error as NodeJS.ErrnoException).code === "ENOENT") throw new Error("配置草稿已过期（最后一次使用后 30 分钟）或已结束，请重新填写并校验"); throw error; }
    if (!stat.isFile() || stat.isSymbolicLink() || stat.size > 40 * 1024 * 1024) throw new Error("配置草稿损坏，已保留现场");
    return parseConfigurationDraft(readFileSync(path, "utf8"), id);
  }
  task(id: string): string | undefined {
    try {
      const path = this.path(id) + ".task", stat = lstatSync(path);
      if (!stat.isFile() || stat.isSymbolicLink() || stat.size > 128) throw new Error("配置草稿接单记录无效");
      const value = readFileSync(path, "utf8"); if (!/^task-[a-f0-9]{32}$/.test(value)) throw new Error("配置草稿接单记录无效"); return value;
    } catch (error) { if ((error as NodeJS.ErrnoException).code === "ENOENT") return; throw error; }
  }
  private owned(id: string, session: string, revision?: number): ConfigurationDraft {
    const value = this.read(id);
    if (value.session !== session || value.expiresAt <= this.now()) throw new Error("配置草稿已过期，请重新打开");
    if (this.task(id)) throw new Error("草稿已交接任务，请在任务页查看结果");
    if (revision !== undefined && revision !== value.revision) throw new Error("草稿已变化，请重新读取");
    return value;
  }
  view(id: string, session: string) {
    const draft = this.owned(id, session);
    const auth = draft.next.kind === "models" ? readAuthSummary(this.project) : undefined;
    return { id, revision: draft.revision, expiresAt: draft.expiresAt, form: configurationForm(draft.next, auth),
      validated: draft.validated?.digest === configurationDigest(draft), summary: draft.validated?.summary ?? [] };
  }
  private readIfPresent(id: string): ConfigurationDraft | undefined {
    const path = this.path(id);
    let stat;
    try { stat = lstatSync(path); }
    catch (error) { if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined; throw error; }
    if (!stat.isFile() || stat.isSymbolicLink() || stat.size > 40 * 1024 * 1024) throw new Error("配置草稿损坏，已保留现场");
    try { return parseConfigurationDraft(readFileSync(path, "utf8"), id); }
    catch (error) { if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined; throw error; }
  }
  create(kind: ConfigurationKind, session: string) {
    this.prune();
    const own = readdirSync(this.root).filter(name => /^config-[a-f0-9]{32}\.json$/.test(name))
      .map(name => this.readIfPresent(name.slice(0, -5)))
      .filter((value): value is ConfigurationDraft => value !== undefined && value.session === session && !this.task(value.id));
    if (own.length >= 4) throw new Error("未完成的配置草稿过多，请先关闭不需要的表单");
    const id = "config-" + randomUUID().replaceAll("-", ""), base = configurationSnapshot(this.project, kind), now = this.now();
    this.write({ version: 1, id, session, createdAt: now, expiresAt: now + TTL, revision: 0, base, next: structuredClone(base) });
    return this.view(id, session);
  }
  edit(id: string, session: string, revision: number, patch: unknown) {
    const draft = this.owned(id, session, revision); assertConfigurationBase(this.project, draft.base);
    draft.next = editConfiguration(draft.next, patch); draft.revision++; delete draft.validated;
    this.write(draft); return this.view(id, session);
  }
  /** Resolve the edited provider's credential on the host; no model selection is required. */
  modelListInput(id: string, session: string, patch: unknown) {
    const draft = this.owned(id, session); assertConfigurationBase(this.project, draft.base);
    return modelListRequest(draft.next, patch);
  }
  /** A refreshed built-in catalogue belongs to the same unchanged draft; the edited selection is not validated by it. */
  modelCatalog(id: string, session: string, revision: number, digest: string, catalog: string) {
    const draft = this.owned(id, session, revision); assertConfigurationBase(this.project, draft.base);
    if (draft.next.kind !== "models" || configurationDigest(draft) !== digest) throw new Error("读取模型目录期间草稿已变化，请重新获取");
    if (typeof catalog !== "string" || Buffer.byteLength(catalog) > 8 * 1024 * 1024) throw new Error("模型目录缓存无效");
    JSON.parse(catalog);
    if (draft.next.files.catalog !== catalog) { draft.next.files.catalog = catalog; draft.revision++; delete draft.validated; }
    this.write(draft); return this.view(id, session);
  }
  validationInput(id: string, session: string, revision: number): { digest: string; snapshot: ConfigurationSnapshot } {
    const draft = this.owned(id, session, revision); assertConfigurationBase(this.project, draft.base);
    return { digest: configurationDigest(draft), snapshot: draft.next };
  }
  validated(id: string, session: string, revision: number, digest: string, summary: string[], catalog?: string, network = false) {
    const draft = this.owned(id, session, revision); assertConfigurationBase(this.project, draft.base);
    if (configurationDigest(draft) !== digest || !Array.isArray(summary) || summary.some(value => typeof value !== "string" || value.length > 4096)) throw new Error("校验期间草稿已变化，请重新校验");
    if (catalog !== undefined) {
      if (draft.next.kind !== "models" || typeof catalog !== "string" || Buffer.byteLength(catalog) > 8 * 1024 * 1024) throw new Error("模型目录缓存无效");
      JSON.parse(catalog); draft.next.files.catalog = catalog; draft.revision++;
    }
    draft.validated = { digest: configurationDigest(draft), summary, at: this.now(), ...network ? { network: true } : {} }; this.write(draft); return this.view(id, session);
  }
  /**
   * A first deployment's draft of one kind: complete, checked online (against the platform or the model provider) and still
   * current; `digest`, when given, is the one the deployment was confirmed with. Not session-bound: the task re-reads it.
   */
  deploymentDraft(id: string, kind: "app" | "models", digest?: string): ConfigurationDraft {
    const draft = this.read(id); assertConfigurationBase(this.project, draft.base);
    const label = kind === "app" ? "应用机器人凭据" : "模型配置", files = draft.next.files;
    if (draft.next.kind !== kind || (kind === "app" ? typeof files.app !== "string" : typeof files.models !== "string" || typeof files.settings !== "string"))
      throw new Error(`请先填写${label}`);
    const current = configurationDigest(draft);
    if (draft.validated?.digest !== current || draft.validated.network !== true || (digest !== undefined && digest !== current)) throw new Error(`请先在线校验${label}`);
    return draft;
  }
  /** A first deployment's application text; department queries before that deployment use it for app-bot.json. A use of the draft. */
  appText(id: string, session: string): string {
    this.owned(id, session);
    const draft = this.deploymentDraft(id, "app"); this.write(draft);
    return draft.next.files.app!;
  }
  /** The browser's draft as a first deployment confirms it. A use of the draft. */
  deploymentReference(id: string, session: string, kind: "app" | "models"): { draft: string; digest: string } {
    this.owned(id, session);
    const draft = this.deploymentDraft(id, kind); this.write(draft);
    return { draft: id, digest: configurationDigest(draft) };
  }
  prepare(id: string, session: string): { draft: string; digest: string } {
    const draft = this.owned(id, session); assertConfigurationBase(this.project, draft.base);
    const digest = configurationDigest(draft);
    if (draft.validated?.digest !== digest) throw new Error("请先校验当前配置草稿");
    return { draft: id, digest };
  }
  bind(id: string, digest: string, task: string): void {
    if (!/^task-[a-f0-9]{32}$/.test(task)) throw new Error("任务编号无效");
    if (this.task(id) === task) return;
    const draft = this.read(id); assertConfigurationBase(this.project, draft.base);
    if (draft.expiresAt <= this.now() || draft.validated?.digest !== digest || configurationDigest(draft) !== digest) throw new Error("配置草稿过期或变化");
    const target = this.path(id) + ".task", temporary = `${target}.${randomUUID()}.tmp`;
    try {
      const fd = openSync(temporary, "wx", 0o600);
      try { writeFileSync(fd, task); fsyncSync(fd); } finally { closeSync(fd); }
      linkSync(temporary, target);
    } finally {
      rmSync(temporary, { force: true });
    }
  }
  discard(id: string, session: string): void { this.owned(id, session); rmSync(this.path(id), { force: true }); }
  finish(id: string, task: string): void {
    if (this.task(id) !== task) throw new Error("配置草稿不属于这个任务");
    if (readConfigurationState(this.project)?.id === id) return; // keep private material until explicit recovery finishes
    rmSync(this.path(id), { force: true }); rmSync(this.path(id) + ".task", { force: true });
  }
  end(session: string): void {
    for (const name of readdirSync(this.root)) {
      if (!/^config-[a-f0-9]{32}\.json$/.test(name)) continue;
      const draft = this.readIfPresent(name.slice(0, -5)); if (draft && draft.session === session && !this.task(draft.id)) rmSync(this.path(draft.id), { force: true });
    }
  }
  prune(): void {
    for (const name of readdirSync(this.root)) {
      if (!/^config-[a-f0-9]{32}\.json$/.test(name)) continue;
      const draft = this.readIfPresent(name.slice(0, -5)); if (draft && draft.expiresAt <= this.now() && !this.task(draft.id)) rmSync(this.path(draft.id), { force: true });
    }
  }
  async reconcile(tasks: TaskStore, observers: TaskObservers): Promise<void> {
    this.prune();
    // Multiple drafts (e.g. first-deploy app + models) bind the same task: view each owner at most once per pass.
    const views = new Map<string, TaskView>();
    for (const name of readdirSync(this.root)) {
      if (!/^config-[a-f0-9]{32}\.json$/.test(name)) continue;
      try {
        const id = name.slice(0, -5), owner = this.task(id); if (!owner) continue;
        const request = tasks.request(owner);
        let view = views.get(owner);
        if (!view) { view = await tasks.view(owner, observers); views.set(owner, view); }
        if (taskDrafts(request).some(ref => ref.draft === id) && ["succeeded", "failed", "not-accepted"].includes(view.state)) this.finish(id, owner);
      } catch { /* Unknown/corrupt task or maintenance state is retained; a heartbeat timeout is not proof of termination. */ }
    }
  }
}
