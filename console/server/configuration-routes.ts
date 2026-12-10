import { capture } from "./query.ts";
import type { ConfigurationDrafts } from "../../ops/core/configuration-drafts.ts";
import { configurationKind } from "../../ops/config/configuration-form.ts";
import type { ConfigurationCheckResult } from "../../ops/config/configuration-check.ts";
import type { ListedModel } from "../../ops/config/model-list.ts";
import { fields, textParam } from "../../ops/core/operations.ts";
import { ApiProblem, redactText, wrapRoute, type Route } from "./routes.ts";
import { readConfigurationState } from "../../src/core/configuration-state.ts";
import { readOpsMaintenanceRecord } from "../../src/core/ops-maintenance-state.ts";
import { SOURCE_DIR } from "../../ops/core/platform.ts";
import { localHost, runtimeQuery } from "./runtime-query.ts";

export type ConfigurationQuery = (action: "check" | "catalog" | "models", input: unknown, signal?: AbortSignal) => Promise<unknown>;
const PROTOCOLS = { check: "mixin-configuration", catalog: "mixin-configuration-catalog", models: "mixin-configuration-models" } as const;

const UNCHANGED = "正式配置未修改";
/**
 * The project's own refusals are short Chinese sentences that name fields, never their values (the models check already
 * replaces Pi's text). Library, runtime and system errors are English and may quote input: those stay generic.
 */
function configurationReason(text: string, unchanged = true): string | undefined {
  const line = text.trim().split(/\r?\n/).at(-1)?.trim() ?? "";
  if (!line || line.length > 400 || !/[㐀-鿿]/.test(line)) return undefined;
  const clean = redactText(line);
  return !unchanged || /未修改|尚未写入|没有覆盖/.test(clean) ? clean : `${clean}；${UNCHANGED}`;
}
const ownReason = (error: unknown) => error instanceof Error && error.constructor === Error && !("code" in error) ? configurationReason(error.message) : undefined;

/** Same installed runtime and service identity on Docker hosts, without stopping the service or mounting the console. @internal */
export function configurationQuery(project: string, query = capture, host = localHost): ConfigurationQuery {
  let cachedCatalog: { key: string; value: unknown } | undefined;
  const catalogKey = async (signal?: AbortSignal): Promise<string> => {
    const base = `${project}\0${SOURCE_DIR}`;
    if (host.platform !== "linux") return base;
    const inspected = await query("docker", ["inspect", "--format", "{{.Image}}", "mixin-bot"], { timeout: 5_000, signal }).catch(() => null);
    return `${base}\0${inspected?.code === 0 ? inspected.stdout.trim() : "host"}`;
  };
  return async (action, input, signal) => {
    const key = action === "catalog" ? await catalogKey(signal) : undefined;
    if (key !== undefined && cachedCatalog?.key === key) return cachedCatalog.value;
    const result = await runtimeQuery(project, "configuration-check", action, action === "catalog" ? undefined : input, signal, query, host);
    // A model list changes nothing: its refusals are not about the saved configuration.
    const listing = action === "models";
    if (result.timedOut) throw new ApiProblem(504, "timeout", listing ? "获取模型列表超时，请检查 API 地址和网络" : `配置校验超时，请检查网络和镜像依赖；${UNCHANGED}`);
    if (result.code !== 0) throw new ApiProblem(409, "input", configurationReason(result.stderr, !listing)
      ?? (listing ? "获取模型列表未完成，请检查 API 地址、协议、密钥和网络" : `配置校验未完成，请检查字段、凭据引用、镜像依赖和网络；${UNCHANGED}`));
    try {
      const value = JSON.parse(result.stdout);
      if (value.version !== 1 || value.protocol !== PROTOCOLS[action] || (action === "check" && value.success !== true)) throw new Error();
      if (listing && value.catalog !== undefined && (typeof value.catalog !== "string" || Buffer.byteLength(value.catalog) > 8 * 1024 * 1024)) throw new Error();
      const parsed = listing ? { models: listedModels(value.models), ...value.catalog === undefined ? {} : { catalog: value.catalog } } : value;
      if (key !== undefined) cachedCatalog = { key, value: parsed };
      return parsed;
    } catch { throw new Error("配置校验返回了不完整或不支持的结果"); }
  };
}

/** The list as the page gets it: ids, names and limits that look like what they are, nothing else the helper may have added. */
function listedModels(value: unknown): ListedModel[] {
  if (!Array.isArray(value) || value.length > 5000) throw new Error("模型列表无效");
  const text = (item: unknown) => typeof item === "string" && item.trim() && item.length <= 256 && !/[\x00-\x1f\x7f]/.test(item) ? item : undefined;
  const count = (item: unknown) => typeof item === "number" && Number.isSafeInteger(item) && item > 0 ? item : undefined;
  const seen = new Set<string>();
  return value.flatMap(raw => {
    const item = raw && typeof raw === "object" ? raw as Record<string, unknown> : {}, id = text(item.id);
    if (!id || seen.has(id)) return [];
    seen.add(id);
    const name = text(item.name), contextWindow = count(item.contextWindow), maxTokens = count(item.maxTokens);
    const input: ListedModel["input"] = Array.isArray(item.input) && item.input.includes("image") ? ["text", "image"] : undefined;
    return [{ id, ...name ? { name } : {}, ...contextWindow ? { contextWindow } : {}, ...maxTokens ? { maxTokens } : {}, ...input ? { input } : {} }];
  });
}

export function configurationRoutes(drafts: ConfigurationDrafts, query = configurationQuery(drafts.project)): Record<string, Route> {
  const wrap = (run: Route["run"]): Route =>
    wrapRoute(run, error => ownReason(error) ?? `配置请求未完成：请检查字段、草稿期限、凭据及校验环境，必要时重新读取。${UNCHANGED}`);
  const revision = (value: unknown) => { if (!Number.isSafeInteger(value) || Number(value) < 0) throw new Error("草稿版本无效"); return Number(value); };
  return {
    "GET /api/configuration/state": { run: async () => {
      try {
        const state = readConfigurationState(drafts.project), maintenance = readOpsMaintenanceRecord(drafts.project);
        return { transaction: state ? { id: state.id, phase: state.phase, kind: state.kind } : null,
          maintenancePending: !!maintenance && !maintenance.result };
      } catch { throw new ApiProblem(409, "input", "恢复状态无法读取或格式不支持；请保留记录并检查运维日志，不能据此判断配置是否已修改"); }
    } },
    "POST /api/configuration/open": wrap(async ({ body, session }) => {
      const params = body as Record<string, unknown>; fields(params, ["kind"]); return drafts.create(configurationKind(params.kind), session.label);
    }),
    "POST /api/configuration/edit": wrap(async ({ body, session }) => {
      const params = body as Record<string, unknown>; fields(params, ["id", "revision", "patch"]);
      return drafts.edit(textParam(params.id), session.label, revision(params.revision), params.patch);
    }),
    "POST /api/configuration/check": wrap(async ({ body, session, signal }) => {
      const params = body as Record<string, unknown>; fields(params, ["id", "revision", "network", "refresh"]);
      if (typeof params.network !== "boolean" || typeof params.refresh !== "boolean" || (params.refresh && !params.network)) throw new Error("请明确选择校验方式");
      const id = textParam(params.id), rev = revision(params.revision), input = drafts.validationInput(id, session.label, rev);
      const result = await query("check", { version: 1, snapshot: input.snapshot, network: params.network, refresh: params.refresh }, signal) as ConfigurationCheckResult;
      signal.throwIfAborted();
      if (result?.protocol !== "mixin-configuration" || result.version !== 1 || result.success !== true) throw new Error("校验结果无效");
      return drafts.validated(id, session.label, rev, input.digest, result.summary, result.catalog, params.network === true);
    }),
    "POST /api/configuration/discard": wrap(async ({ body, session }) => {
      const params = body as Record<string, unknown>; fields(params, ["id"]); drafts.discard(textParam(params.id), session.label); return { discarded: true };
    }),
    "GET /api/configuration/catalog": wrap(async ({ signal }) => query("catalog", undefined, signal)),
    // The provider fields being edited, a newly typed key included; a kept key is read from the draft on the host.
    "POST /api/configuration/models": wrap(async ({ body, session, signal }) => {
      const params = body as Record<string, unknown>; fields(params, ["id", "patch"]);
      const id = textParam(params.id), before = drafts.view(id, session.label), input = drafts.validationInput(id, session.label, before.revision);
      const result = await query("models", { version: 1, ...drafts.modelListInput(id, session.label, params.patch) }, signal) as { models: ListedModel[]; catalog?: string };
      signal.throwIfAborted();
      return { models: result.models, ...result.catalog === undefined ? {} : { draft: drafts.modelCatalog(id, session.label, before.revision, input.digest, result.catalog) } };
    }),
  };
}
