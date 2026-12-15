// Own the service lease, the app bot's event stream, the Durable message service (src/durable/service.ts) and the single
// bounded shutdown sequence.
import { mkdir, readFile, rm } from "node:fs/promises";
import { randomBytes, randomUUID } from "node:crypto";
import { join, resolve } from "node:path";
import type { CacheRetention } from "@earendil-works/pi-ai";
import { createApp } from "./http-app.ts";
import { publishJson } from "../lib/atomic-file.ts";
import { application } from "../core/lifecycle.ts";
import { acquireLease } from "../core/maintenance.ts";
import { ACKNOWLEDGE_IDLE_MS, HOST, LAYOUT, MODEL_IDLE_TIMEOUT_MS, MODEL_RESPONSE_TIMEOUT_MS, PORT, MAINTENANCE_INTERVAL_MS,
  RUN_TIMEOUT_MS, SHUTDOWN_TIMEOUT_MS, CLOSEOUT_MS, DELIVERY_RESERVE_MS, FALLBACK_SEND_MS } from "../core/config.ts";
import { APP_BOT_CONFIG_PATH, RUNTIME_DIR, STATE_DATABASE_PATH, STATE_DIR } from "../core/storage.ts";
import { log } from "../core/log.ts";
import { closeStateDatabase, stateDatabase } from "../core/state.ts";
import { closeRelayIndex, getRelayConfig, initializeRelay, sweepExpiredRelayObjects } from "../integrations/relay.ts";
import { PlatformClient } from "../integrations/open-platform/client.ts";
import { readAppBotConfig } from "../integrations/open-platform/config.ts";
import { DirectoryClient } from "../integrations/open-platform/directory.ts";
import { IdentityDirectory, type ScanTrigger } from "../integrations/open-platform/identity-directory.ts";
import { readDirectoryScope, sameScope, scopeChoiceHint, scopeDepartments } from "../integrations/open-platform/directory-scope.ts";
import { writeDirectoryScope } from "../integrations/open-platform/directory-scope-write.ts";
import { MessageSender } from "../integrations/open-platform/messages.ts";
import { StreamConnection } from "../integrations/open-platform/stream.ts";
import { platformOutbound } from "../durable/outbound.ts";
import { downloadFile } from "../integrations/open-platform/files.ts";
import { InboundRouter } from "./inbound.ts";
import { loadModuleDefinitions } from "../agent/modules.ts";
import { materialExclusions, materialFolders, parseExclusionRules, saveExclusionRules } from "../agent/materials-exclusions.ts";
import { refreshMaterialsIndex } from "../agent/materials-index.ts";
import { runtimeSetting } from "../core/runtime-config.ts";
import { RUNTIME_DEFAULTS } from "../core/runtime-schema.ts";
import { openModelSelection } from "../durable/models.ts";
import { DurableService } from "../durable/service.ts";
import { Takeover } from "../durable/takeover.ts";
import { slowSqlLog, watchSql } from "../durable/sql-timing.ts";
import { ReadChannel } from "../durable/read/client.ts";
import { codemodeWorkers } from "../durable/codemode/workers.ts";
import { readAuxiliaryConfig } from "../core/auxiliary-config.ts";
import { readMcpConfig } from "../core/mcp-config.ts";
import { McpTools } from "../integrations/mcp.ts";
import { configuredRootlessTasks } from "../core/task-backend.ts";
import { PushService } from "../push/service.ts";
import { PushStore } from "../push/store.ts";
import { pushExtensions, pushSelection } from "../push/tools.ts";

import { applicationBinding, assertDataVersion } from "../core/data-version.ts";
import { APP_BUILD, APP_VERSION, DATA_VERSION } from "../core/version.ts";
import { validateCurrentData } from "../core/data-validation.ts";
import { openOperationLog, operationError } from "../lib/operation-log.ts";

let stopping = false;
let server: ReturnType<typeof Bun.serve> | undefined;
let releaseLease: (() => Promise<void>) | undefined;
let timer: ReturnType<typeof setInterval> | undefined;
let maintenance: Promise<unknown> | undefined;
let relayMaintenance: Promise<void> | undefined;
let messages: DurableService | undefined;
let modelRuntime: { settleCredentialWrites(): Promise<void> } | undefined;
let mcp: McpTools | undefined;
let platform: PlatformClient | undefined;
let identityDirectory: IdentityDirectory | undefined;
let stream: StreamConnection | undefined;
let reads: ReadChannel | undefined;
let router: InboundRouter | undefined;
let push: PushService | undefined;
let takeover: Takeover | undefined;
let dailyScan: ReturnType<typeof setTimeout> | undefined;
let startupTimer: ReturnType<typeof setTimeout> | undefined;
const STARTUP_BACKGROUND_DELAY_MS = 15_000;
const instanceFile = join(STATE_DIR, "instance.json");
const adminToken = randomBytes(32).toString("hex");
const instanceId = randomUUID();
const startedAt = Math.round(Date.now() - process.uptime() * 1000);

/**
 * Only this process's own record. It names a live process and carries the admin token: nothing to keep once it stops,
 * and archiving it put one more file into backup/rm at every stop.
 */
async function removeInstanceFile(): Promise<void> {
  let ours = false;
  try { ours = JSON.parse(await readFile(instanceFile, "utf8"))?.instanceId === instanceId; }
  catch (error) { if ((error as NodeJS.ErrnoException).code === "ENOENT") return; if (!(error instanceof SyntaxError)) throw error; }
  if (ours) await rm(instanceFile, { force: true });
}

async function shutdown(reason: string, code = 0): Promise<void> {
  if (stopping) return;
  stopping = true;
  codemodeWorkers.stop();
  if (timer) clearInterval(timer);
  clearTimeout(dailyScan);
  clearTimeout(startupTimer);
  // No new events: the stream closes before anything else stops.
  const streamStopped = stream?.stop();
  application.abort();
  // Sends waiting for the rate limit or in flight end now, so the service can close in time.
  platform?.close();
  // Includes filesystem/lease cleanup; none of the awaited operations may extend this deadline.
  const force = setTimeout(() => {
    log.error("关机超过总期限，强制退出；进程监督器将回收工具后代");
    void server?.stop(true);
    process.exit(1);
  }, SHUTDOWN_TIMEOUT_MS);
  try {
    const results = await Promise.allSettled([
      server?.stop(), streamStopped, router?.drain(), push?.close(), messages?.close(), mcp?.close(), reads?.close(), application.drain(),
    ]);
    for (const result of results) {
      if (result.status === "rejected") {
        log.error("关机步骤失败: " + String(result.reason));
        code = 1;
      }
    }
    await identityDirectory?.drain();
    await codemodeWorkers.drain();
    // Flush any in-flight OAuth refresh write after message runs have drained so rotated refresh tokens are not lost.
    await modelRuntime?.settleCredentialWrites().catch((error) => log.warn("等待模型凭据落盘失败: " + String(error)));
    await closeRelayIndex().catch(() => {});
    closeStateDatabase();
    if (releaseLease) {
      await removeInstanceFile();
      await releaseLease();
    }
  } catch (error) {
    log.error("关机清理失败: " + String(error));
    code = 1;
  }
  clearTimeout(force);
  log.info("收到 " + reason + "，服务关闭完成");
  process.exit(code);
}
process.once("SIGINT", () => void shutdown("SIGINT"));
process.once("SIGTERM", () => void shutdown("SIGTERM"));

try {
  // 租约丢失说明别的进程可能已经接管数据。普通关机会入账、归档，并等待任务、维护和扩展退出，这些都要写数据，
  // 所以这里不走关机，立即退出，此后本进程不再写入；工具进程的监督进程在管道断开时回收工具及其后代。
  const onLost = (error: Error) => {
    log.error("服务租约丢失，立即退出，不再写入数据: " + String(error));
    process.exit(1);
  };
  releaseLease = await application.track(acquireLease("service", undefined, { onLost }));
  assertDataVersion(process.cwd());
  // Application binding and workspace layout included: refused before the directory, spaces or tasks open.
  await validateCurrentData(process.cwd());
  await configuredRootlessTasks()?.verify();
  application.signal.throwIfAborted();
  const appBot = readAppBotConfig();
  if (!appBot) throw new Error(`未配置应用机器人（${APP_BOT_CONFIG_PATH}），请先运行配置向导`);
  const client = platform = new PlatformClient(appBot);
  const outbound = platformOutbound(platform, new MessageSender(platform));
  const directoryClient = new DirectoryClient(platform);
  const directory = identityDirectory = new IdentityDirectory(stateDatabase(), applicationBinding(appBot), { scope: readDirectoryScope() });
  // The host console's reads: a thread and read-only connections of their own, never the service's SQL queue.
  reads = new ReadChannel({ conversations: resolve(LAYOUT.conversations), state: resolve(STATE_DATABASE_PATH) });
  const materialPaths = { workspaceDir: resolve(LAYOUT.workspace), indexPath: resolve(LAYOUT.materialsIndex), ignorePath: resolve(LAYOUT.materialsIgnore) };
  const documentEnv = runtimeSetting("BOT_DOCUMENT_ENV");
  const venvDir = documentEnv ? resolve(documentEnv) : undefined;
  const safeHealth = <T>(name: string, read: () => T): T | undefined => {
    try { return read(); }
    catch (error) { log.error(`健康状态（${name}）读取失败: ${String(error)}`); return undefined; }
  };
  const app = createApp({ isStopping: () => stopping, adminToken, instanceId, startedAt, shutdown: () => void shutdown("local control"),
    read: reads,
    health: () => ({
      stream: safeHealth("stream", () => stream?.status()),
      directory: safeHealth("directory", () => directory.status()),
      attention: safeHealth("attention", () => messages?.attention()),
    }),
    listDepartments: (parent, signal) => directoryClient.childDepartments(parent, AbortSignal.any([signal, application.signal])),
    describeDepartments: (ids, signal) => directoryClient.describe(ids, AbortSignal.any([signal, application.signal])),
    scopePaths: () => directory.scopePaths(),
    changeScope: async (scope, signal) => {
      // The saved scope again, already in effect, neither rewrites the file nor rescans.
      if (directory.settled && directory.scope && sameScope(directory.scope, scope)) return { status: "unchanged" };
      // Every department must exist and be visible to the app before anything is saved; a caller that went away saves nothing.
      const checking = AbortSignal.any([signal, application.signal]);
      const departments = scopeDepartments(scope);
      const checked = departments ? await directoryClient.verify([...departments], checking) : [];
      checking.throwIfAborted();
      const status = await directory.changeScope(scope, directoryClient, application.signal, writeDirectoryScope);
      return status === "unchanged" ? { status } : { status, departments: checked };
    },
    materials: {
      exclusions: () => materialExclusions(materialPaths.ignorePath, materialPaths.indexPath),
      save: async (rules) => {
        await saveExclusionRules(materialPaths.ignorePath, parseExclusionRules(rules));
        // The index follows at once rather than with the next conversation; a failure is the index's own to report.
        void refreshMaterialsIndex(materialPaths, !LAYOUT.externalWorkspace, { venvDir: venvDir ?? resolve(LAYOUT.documentEnv) }).catch(() => {});
        return materialExclusions(materialPaths.ignorePath, materialPaths.indexPath);
      },
      folders: path => materialFolders(materialPaths.workspaceDir, path),
    },
    // The server listens only once everything below exists.
    takeover: { stop: (space, phone) => takeover!.stop(space, phone), say: (space, phone, text, attachment) => takeover!.say(space, phone, text, attachment) },
    push: { settings: () => push!.settings(), saveSettings: roles => push!.saveSettings(roles), list: query => push!.list(query), detail: id => push!.detail(id),
      remind: (id, members) => push!.remind(id, members), setCc: (id, people) => push!.setCc(id, people), remove: id => push!.remove(id),
      package: (id, member, signal) => push!.package(id, member, signal), groups: () => push!.groups(), saveGroup: (id, change) => push!.saveGroup(id, change) } });
  // One model for the instance, checked before any message is accepted; the Pi model catalogue cache lives in data/runtime.
  await mkdir(RUNTIME_DIR, { recursive: true });
  const retention = runtimeSetting("PI_CACHE_RETENTION") as CacheRetention | undefined;
  const selection = await openModelSelection({ signal: application.signal, ...(retention ? { cacheRetention: retention } : {}) });
  modelRuntime = selection.runtime;
  // The task log extraction (scripts/task-logs.*) reports the last line starting so before a task.
  log.info(`Pi ModelRuntime 就绪（provider=${selection.model.provider}, model=${selection.model.id}, api=${selection.model.api}, ` +
    `thinkingLevel=${selection.thinkingLevel}, 资料 workspace=${resolve(LAYOUT.workspace)}）`);
  application.signal.throwIfAborted();
  // The relay configuration is read once here: the space registries shape send_file and the prompt by it.
  await initializeRelay();
  const pptxTemplate = runtimeSetting("BOT_DOCUMENT_PPTX_TEMPLATE"), docxTemplate = runtimeSetting("BOT_DOCUMENT_DOCX_TEMPLATE");
  const modules = await loadModuleDefinitions({
    documentWorkEnabled: (runtimeSetting("BOT_DOCUMENT_WORK_ENABLED") ?? RUNTIME_DEFAULTS.BOT_DOCUMENT_WORK_ENABLED) === "1",
    documentTemplates: { ...(pptxTemplate ? { pptx: pptxTemplate } : {}), ...(docxTemplate ? { docx: docxTemplate } : {}) } });
  const mcpConfig = readMcpConfig();
  if (mcpConfig?.servers.length) { mcp = new McpTools(mcpConfig); await mcp.initialize(application.signal); }
  // Slow requests of the service's SQL thread and long transactions, with where the time went (process-wide, once).
  watchSql(slowSqlLog(line => log.warn(line)));
  const pushes = push = new PushService({ store: new PushStore(stateDatabase()), directory, outbound, layout: LAYOUT, relay: getRelayConfig(),
    signal: application.signal, onReport: (error) => log.error("推送后台错误: " + String(error)) });
  messages = new DurableService({
    layout: LAYOUT, selection, modules, relay: getRelayConfig(), outbound,
    // Pushers get the tools to push; members and groups a live push reached get the ones to answer it.
    memberExtensions: {
      install: scope => pushExtensions(pushes, scope, { layout: LAYOUT, ...(venvDir ? { venvDir } : {}) }),
      selected: (scope, phone) => pushSelection(pushes, scope, phone),
    },
    // A message the model could not answer is the reply to the one push waiting for it.
    unanswered: request => pushes.failed(request),
    attachments: { source: (fileId, destination, options) => downloadFile(client, fileId, destination, options) },
    ...(venvDir ? { venvDir } : {}),
    auxiliary: readAuxiliaryConfig(),
    mcp,
    limits: { runTimeoutMs: RUN_TIMEOUT_MS, modelIdleMs: MODEL_IDLE_TIMEOUT_MS, modelResponseMs: MODEL_RESPONSE_TIMEOUT_MS },
    closeout: { closeoutMs: CLOSEOUT_MS, reserveMs: DELIVERY_RESERVE_MS, fallbackMs: FALLBACK_SEND_MS },
    ...(ACKNOWLEDGE_IDLE_MS > 0 ? { slowNoticeMs: 10_000 } : {}),
    onReport: (error) => log.error("消息服务后台错误: " + String(error)),
    onFatal: (error) => {
      log.error("会话存储发生无法确认的提交失败，立即退出，等待监督器重启: " + String(error) + "; cause: " + String(error.cause));
      process.exit(1);
    },
    onLog: (line) => log.info(line),
  });
  // Spaces with unfinished work open now: waiting controls run again and the members' workers resume their inboxes.
  const resumed = await messages.start();
  if (resumed.length) log.info(`恢复 ${resumed.length} 个空间的未完成工作`);
  application.signal.throwIfAborted();
  const service = messages;
  // The console's takeover: an operator stops the bot's work for a member and answers in its place.
  takeover = new Takeover({ host: service, outbound, directory, layout: LAYOUT, signal: application.signal,
    onReport: (error) => log.error("接管记录写入失败: " + String(error)) });
  // Card sends, reminders, deadlines, summaries and conversation notes pick up from the state database.
  pushes.bind(service);
  pushes.start();
  router = new InboundRouter({
    service, push: pushes, directory, outbound, signal: application.signal,
    onUnknown: (unionId) => {
      if (application.signal.aborted) return;
      void directory.resolveUnionId(unionId, directoryClient, application.signal).then(
        found => { if (!found && !application.signal.aborted) directory.requestScan(directoryClient, application.signal); },
        () => { if (!application.signal.aborted) directory.requestScan(directoryClient, application.signal); },
      );
    },
    onReport: (error) => log.error("入站处理失败: " + String(error)),
  });
  const inbound = router;
  // One service stream per app: this process holds it from here until shutdown.
  stream = new StreamConnection(platform, { onEvent: (event) => inbound.handle(event) });
  stream.start();
  const scan = (trigger: ScanTrigger) => application.track(directory.scan(trigger, directoryClient, application.signal))
    .catch(error => { if (!application.signal.aborted) log.error(`通讯录同步失败: ${String(error)}`); });
  // The saved scope not yet in effect (first deployment or an apply interrupted by a restart): sync now.
  const startup = directory.startupTrigger();
  if (startup) void scan(startup);
  if (directory.unset) log.warn(`还没有设置通讯录同步范围（data/config/directory.json），不同步通讯录；${scopeChoiceHint()}`);
  // The daily scan runs at 03:00 local time; none while no scope is saved.
  const scheduleDaily = () => {
    const next = new Date(); next.setHours(3, 0, 0, 0);
    if (next.getTime() <= Date.now()) next.setDate(next.getDate() + 1);
    dailyScan = setTimeout(() => { if (!directory.unset) void scan("daily"); scheduleDaily(); }, next.getTime() - Date.now());
  };
  scheduleDaily();
  server = Bun.serve({ hostname: HOST, port: PORT, idleTimeout: 15, fetch: app.fetch });
  await application.track(publishJson(instanceFile, { pid: process.pid, port: server.port, token: adminToken,
    host: HOST, cwd: process.cwd(), instanceId, startedAt }, { mode: 0o600 }));
  application.signal.throwIfAborted();
  const maintain = () => {
    if (stopping) return;
    // Object cleanup keeps its own guard: lengthy stats/session maintenance must not defer it.
    if (!relayMaintenance) {
      relayMaintenance = application.track(sweepExpiredRelayObjects());
      void relayMaintenance.catch(error => { if (!application.signal.aborted) log.error("外链清理失败: " + String(error)); })
        .finally(() => { relayMaintenance = undefined; });
    }
    if (maintenance) return;
    maintenance = application.track(Promise.allSettled([messages!.maintain()]));
    void maintenance.then((results) => {
      for (const result of results as PromiseSettledResult<unknown>[]) {
        if (result.status === "rejected") log.error("后台维护失败: " + String(result.reason));
      }
    }).finally(() => { maintenance = undefined; });
  };
  timer = setInterval(() => { try { maintain(); } catch (error) { log.error(String(error)); } }, MAINTENANCE_INTERVAL_MS);
  // Defer non-urgent startup sweeps and full workspace indexing past the post-start readiness check window so they
  // do not contend with /health probes or Stream connection; on-demand requests still refresh materials immediately.
  startupTimer = setTimeout(() => {
    startupTimer = undefined;
    if (stopping || application.signal.aborted) return;
    try { maintain(); } catch (error) { log.error(String(error)); }
    const refresh = () => {
      if (stopping || application.signal.aborted) return;
      void refreshMaterialsIndex(materialPaths, !LAYOUT.externalWorkspace, { venvDir: venvDir ?? resolve(LAYOUT.documentEnv) }).catch(() => {});
    };
    if (maintenance) void maintenance.finally(refresh);
    else refresh();
  }, STARTUP_BACKGROUND_DELAY_MS);
  startupTimer.unref?.();
  log.info(`服务启动完成，监听地址: ${HOST}:${PORT}；程序 v${APP_VERSION}${APP_BUILD ? ` 构建 ${APP_BUILD}` : ""}，数据格式 ${DATA_VERSION}`);
} catch (error) {
  log.error("服务启动失败: " + String(error));
  // As for a failure before this module loaded (index.ts): a deployment's readiness wait reports the startup log.
  openOperationLog(process.cwd(), "startup").event("error", "startup", operationError(error));
  await shutdown("startup failure", 1);
}
