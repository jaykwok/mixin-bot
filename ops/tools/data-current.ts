#!/usr/bin/env bun
// Release gate of the current data format: the deployment record (data/state/data-version.json), which also binds the
// whole data directory to one application. No historical readers, resets or converters; another format is deployed
// fresh in a new directory. check and preview are read-only; the executing release supplies its installed dependencies.
// --workspace names the final workspace of the deployment (the service reads it from runtime.json only after preview).
import { existsSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { VERSION_FILE, RELEASE_FILE, applicationBinding, assertApplication, deploymentRecord, readDataVersion, readMetadata, readRelease,
  type DataVersion } from "../../src/core/data-version.ts";
import { APP_BUILD, APP_VERSION, DATA_VERSION } from "../../src/core/version.ts";
import { digest, publishJson } from "../../src/lib/atomic-file.ts";
import { openOperationLog, operationError } from "../../src/lib/operation-log.ts";
import { parseReleaseDataArgs, releaseDataResult, type ReleaseDataArgs } from "../lib/release-data-protocol.ts";

const fingerprint = (path: string) => digest(existsSync(path) ? readFileSync(path) : null);
const label = (version: string, build: string) => `v${version}${build ? `（构建 ${build.slice(0, 7)}${build.endsWith("-dirty") ? "-dirty" : ""}）` : ""}`;

/** @internal Exported for in-process testing without repeated Bun subprocess spawns. */
export async function runDataCurrent(argv: string[], options?: { cwd?: string; build?: string }): Promise<{ code: number; stdout: string; stderr: string }> {
  const out: string[] = [], err: string[] = [];
  const logOut = (line: string) => { out.push(line + "\n"); };
  const logErr = (line: string) => { err.push(line + "\n"); };
  let parsed: ReleaseDataArgs;
  try { parsed = parseReleaseDataArgs(argv); }
  catch (error) {
    logErr((error as Error).message);
    if (argv.includes("--json")) logOut(JSON.stringify(releaseDataResult(argv[0] ?? "unknown", 1)));
    return { code: 1, stdout: out.join(""), stderr: err.join("") };
  }
  const action = parsed.action, machine = parsed.json;
  const say = (text: string) => machine ? logErr(text) : logOut(text);
  const baseCwd = options?.cwd ?? process.cwd();
  const build = options?.build ?? APP_BUILD;
  const project = resolve(baseCwd, parsed.project ?? baseCwd);
  const deployment = parsed.deployment ?? "";
  const planPath = parsed.plan;
  const workspace = parsed.workspace;
  const validation = workspace === undefined ? {} : { workspace };
  const data = join(project, "data");
  const markerPath = join(data, "state", VERSION_FILE), releasePath = join(data, "state", RELEASE_FILE);
  const operation = openOperationLog(project, "deploy");
  if (operation.ownsLog && operation.name) logErr(`本次操作日志：${operation.name}`);

  /** New install or upgrade (see deploymentRecord): data without a valid record is refused, never initialised over. */
  const inspect = (): { record: DataVersion | null; marker: string | null } =>
    ({ record: deploymentRecord(project), marker: fingerprint(markerPath) });
  const describe = (record: DataVersion | null): string => {
    const target = `程序 ${label(APP_VERSION, build)}，数据格式 ${DATA_VERSION}`;
    return record ? `${target}：已部署 ${label(record.appVersion, record.build)}，数据格式一致` : `${target}：全新安装`;
  };
  async function withLease<T>(work: () => Promise<T>): Promise<T> {
    const { acquireLease } = await import("../../src/core/maintenance.ts");
    const release = await acquireLease("current-data", join(data, "state/service"));
    try { return await work(); } finally { await release(); }
  }

  let code = 0;
  try {
    operation.event("info", "current-data", `action=${action}`);
    if (action === "check") {
      const { record } = inspect();
      const { readAppBotConfig } = await import("../../src/integrations/open-platform/config.ts");
      const app = readAppBotConfig(join(data, "config/app-bot.json"));
      if (app) assertApplication(record, app);
      if (workspace !== undefined) (await import("../../src/core/layout.ts")).checkProjectLayout(project, workspace);
      say(describe(record));
    } else if (action === "preview") {
      const state = inspect();
      if (parsed.upgrade && !state.record) throw new Error("目录没有部署记录，不能升级；请先用部署命令全新安装（现场已保留）");
      const { validateConfiguration } = await import("../../src/core/data-validation.ts");
      await validateConfiguration(project, validation);
      if (planPath) await publishJson(resolve(baseCwd, planPath), { format: 1, dataVersion: DATA_VERSION, marker: state.marker });
      say(describe(state.record));
    } else if (action === "validate") {
      inspect();
      const { validateCurrentData } = await import("../../src/core/data-validation.ts");
      await validateCurrentData(project, validation);
    } else {
      if (!/^deploy-[A-Za-z0-9]+$/.test(deployment)) throw new Error("数据准备需要本次发布事务 ID");
      await withLease(async () => {
        const release = readRelease(project);
        if (action === "rollback") {
          if (release?.deployment !== deployment) return;
          if (release.phase === "committed") { code = 42; return; }
          if (readDataVersion(markerPath)?.transaction === deployment) {
            if (release.previous) await publishJson(markerPath, release.previous);
            else await (await import("node:fs/promises")).unlink(markerPath);
          }
          await (await import("node:fs/promises")).unlink(releasePath);
          return;
        }
        if (action === "apply") {
          const state = inspect();
          if (release?.phase === "prepared" && release.deployment !== deployment) throw new Error("另一次发布尚未完成，请先继续或回滚该事务");
          if (release?.deployment === deployment) return;
          if (planPath) {
            const plan = readMetadata(resolve(baseCwd, planPath)) as { format?: number; dataVersion?: number; marker?: unknown } | null | undefined;
            if (!plan || typeof plan !== "object" || plan.format !== 1 || plan.dataVersion !== DATA_VERSION || plan.marker !== state.marker)
              throw new Error("版本标记已变化，请重新预检；尚未写入运行数据");
          }
          await publishJson(releasePath, { format: 1, deployment, phase: "prepared", previous: state.record });
          return;
        }
        if (action === "commit") {
          if (release?.deployment !== deployment) throw new Error("没有本次发布的数据准备记录");
          if (release.phase === "committed") return;
          const current = readDataVersion(markerPath);
          if (current?.transaction !== deployment) inspect();
          const { validateCurrentData } = await import("../../src/core/data-validation.ts");
          await validateCurrentData(project, { ...validation, intent: "release" });
          const { readAppBotConfig } = await import("../../src/integrations/open-platform/config.ts");
          const app = readAppBotConfig(join(data, "config/app-bot.json"))!;
          await publishJson(markerPath, { dataVersion: DATA_VERSION, appVersion: APP_VERSION, build, transaction: deployment,
            application: applicationBinding(app) } satisfies DataVersion);
          await publishJson(releasePath, { ...release, phase: "committed" });
          return;
        }
        throw new Error("usage: data-current.ts check|preview|apply|validate|commit|rollback --project PATH [--deployment ID] [--plan PATH] [--workspace PATH] [--upgrade]");
      });
    }
  } catch (error) {
    operation.event("error", "current-data", operationError(error));
    logErr((error as Error).message);
    code = 1;
  } finally {
    operation.event("info", "current-data", `data-finished: exit=${code}`);
    if (code && operation.ownsLog && operation.name) logErr(`本次操作日志：${operation.name}`);
    if (machine) logOut(JSON.stringify(releaseDataResult(action, code)));
  }
  return { code, stdout: out.join(""), stderr: err.join("") };
}

if (import.meta.main) {
  const result = await runDataCurrent(process.argv.slice(2));
  if (result.stdout) process.stdout.write(result.stdout);
  if (result.stderr) process.stderr.write(result.stderr);
  process.exitCode = result.code;
}
