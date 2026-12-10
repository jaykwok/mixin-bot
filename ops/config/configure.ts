#!/usr/bin/env bun
// AI 配置向导。两种接入方式：Pi 内置服务商，和自定义服务商。
//
// 内置服务商通过 provider-auth.ts 调用 Pi 官方 ModelRuntime.login()（支持多步 API 密钥参数与 OAuth），
// 凭据立即写入 data/runtime/pi/auth.json；自定义服务商（含地址、协议、Key 和模型定义）与可选覆盖保存在
// data/config/models.json，选中的模型与推理级别保存在 data/runtime/pi/settings.json。格式、解析和校验都归 Pi。
//
// 内置方式的地址、协议、工具兼容和模型资料全部用 Pi 随包目录与缓存。自定义方式填地址和 Key，向导按端点
// 返回的清单列出模型；选中的 id 如果在 Pi 目录里有资料，就用它预填上下文、能力和价格，管理员核对后落盘。
//
// models.json 里向导没问过的官方字段（headers、compat、authHeader、modelOverrides）在重新配置时原样保留
// （自定义服务商换端点或协议时除外）。部署和运维的 model-configure 以 --stage <暂存目录> 运行（服务照常运行）：
// 内置服务商凭据会立即写入 auth.json，models.json / settings.json 写进暂存目录并在停止服务后由部署或运维核心写入；
// 没有部署的本地开发（bun run configure）在维护租约下直接写入。
// 还没有应用机器人配置时（首次部署、升级重置），先填应用机器人凭据，再配模型。
import {
  cancel,
  confirm,
  intro,
  isCancel,
  log,
  note,
  outro,
  password,
  select,
  text,
} from "@clack/prompts";
import { existsSync } from "node:fs";
import { readFile, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import {
  clampThinkingLevel,
  getSupportedThinkingLevels,
  type Api,
  type AuthInteraction,
  type Model,
  type ModelThinkingLevel,
} from "@earendil-works/pi-ai";
import { getApiProviders } from "@earendil-works/pi-ai/compat";
import { SettingsManager, type ModelRuntime } from "@earendil-works/pi-coding-agent";
import { builtinProviderIds, openModelRuntime, openSettings, resolveModelSelection } from "../../src/core/model-config.ts";
import { APP_BOT_CONFIG_PATH, MODELS_JSON_PATH, PI_AUTH_PATH, PI_SETTINGS_PATH } from "../../src/core/storage.ts";
import { withMaintenance } from "../../src/core/maintenance.ts";
import { assertLocalConfigurationWrite } from "../../src/core/maintenance-state.ts";
import { withModelConfigurationDraft, withStagedModelConfiguration, type ModelConfigurationDraft } from "./model-config-draft.ts";
import { configureAppBot, stageAppBot } from "./configure-app-bot.ts";
import { readAuthSummary } from "./configuration-form.ts";
import { stageName } from "./configuration-stage.ts";
import { isListableApi, listModels, type ListedModel } from "./model-list.ts";
import { runProviderLogin } from "./provider-auth.ts";


type JsonObject = Record<string, unknown>;
/** 列模型清单的等待上限；失败就退回手填 id，不阻塞配置。 */
const DISCOVERY_TIMEOUT_MS = 15_000;

// @clack/prompts 取消即退出。
function bail<T>(v: T | symbol): T {
  if (isCancel(v)) {
    cancel("已取消");
    throw new DOMException("配置已取消", "AbortError");
  }
  return v as T;
}

function requireText(value: string | undefined): string | undefined {
  return value?.trim() ? undefined : "不能为空";
}

function requireHttpUrl(value: string | undefined): string | undefined {
  try {
    const protocol = new URL(value ?? "").protocol;
    return protocol === "http:" || protocol === "https:" ? undefined : "仅支持 http:// 或 https://";
  } catch {
    return "请输入有效 URL";
  }
}

function positiveInteger(value: string | undefined): string | undefined {
  if (!value || !/^[1-9]\d*$/.test(value) || !Number.isSafeInteger(Number(value))) return "需为正安全整数";
  return undefined;
}

async function askText(message: string, previous: string | undefined, validate: (value: string | undefined) => string | undefined): Promise<string> {
  return bail<string>(await text({
    message, defaultValue: previous ?? "", initialValue: previous ?? "", validate,
  })).trim();
}

async function askApiKey(): Promise<string> {
  // ASCII mask: clack's default ▪ is outside the GBK console code page and shows as "?" on Windows.
  const key = bail<string>(await password({ message: "API Key", mask: "*", validate: requireText })).trim();
  log.info("Key 会写进 models.json。也可以改填 $ENV_VAR 或 !command，由 Pi 在启动时解析。");
  return key;
}

/**
 * 让端点自己报出可用模型，复用统一的有界、禁重定向、分页模型清单实现（model-list.ts）。
 * 不支持模型列表接口的协议直接返回空数组，调用方退回手填 id。
  * @internal
 */
export async function discoverModels(api: string, baseUrl: string, apiKey: string): Promise<ListedModel[]> {
  if (!isListableApi(api)) return [];
  return listModels(api, baseUrl, { apiKey }, { signal: AbortSignal.timeout(DISCOVERY_TIMEOUT_MS) });
}

/** 自定义端点的模型 id：优先让端点自己列，列不出来就手填。 */
async function askCustomModelId(api: string, baseUrl: string, apiKey: string, previous?: string): Promise<{ id: string; listed?: ListedModel }> {
  let listed: ListedModel[] = [];
  if (isListableApi(api)) {
    try {
      listed = await discoverModels(api, baseUrl, apiKey);
      if (listed.length === 0) log.warn("端点返回的模型清单为空，请手动填写模型 id。");
    } catch (error) {
      log.warn(`未能从端点获取模型清单（${error instanceof Error ? error.message : String(error)}），请手动填写模型 id。`);
    }
  }
  if (listed.length === 0) return { id: await askText("模型 id", previous, requireText) };
  const MANUAL = "\u0000manual";
  const byId = new Map(listed.map((item) => [item.id, item]));
  const picked = bail<string>(await select({
    message: "模型（来自端点返回的清单）",
    initialValue: previous && byId.has(previous) ? previous : listed[0]!.id,
    options: [
      ...listed.map((item) => ({ value: item.id, label: item.name ? `${item.id}（${item.name}）` : item.id })),
      { value: MANUAL, label: "手动填写其他 id" },
    ],
  }));
  if (picked === MANUAL) return { id: await askText("模型 id", previous, requireText) };
  return { id: picked, listed: byId.get(picked) };
}

/**
 * 在 Pi 已知的模型里按 id 精确找同名的，用来预填自定义端点的模型资料。
 *
 * 只认精确 id：靠子串猜会把价格和上下文填错，比留空更糟。不排除正在配置的 provider——
 * 自定义 id 取成内置 id（中转某家厂商时很常见）时，那份官方资料正是最该拿来预填的。
  * @internal
 */
export function catalogMatches(runtime: ModelRuntime, modelId: string): Model<Api>[] {
  return runtime.getModels()
    .filter((item) => item.id === modelId)
    .sort((a, b) => a.provider.localeCompare(b.provider));
}

/** 只复制模型资料。provider/api/baseUrl/headers/compat 属于原服务商，不能带到中转站。 @internal */
export function catalogDefaults(source: Model<Api>): JsonObject {
  return {
    contextWindow: source.contextWindow,
    maxTokens: source.maxTokens,
    input: [...source.input],
    reasoning: source.reasoning,
    cost: { ...source.cost }, // Pi 原生单位：美元/百万 token。
  };
}

/** 手填模型资料。每个字段都是 models.json 的官方字段，向导不替 Pi 猜任何一个。 */
async function describeCustomModel(
  runtime: ModelRuntime, modelId: string, previous: JsonObject | undefined, listed?: ListedModel
): Promise<JsonObject> {
  let defaults: JsonObject = previous?.id === modelId ? { ...previous } : {
    ...(listed?.name ? { name: listed.name } : {}),
    ...(listed?.contextWindow !== undefined ? { contextWindow: listed.contextWindow } : {}),
    ...(listed?.maxTokens !== undefined ? { maxTokens: listed.maxTokens } : {}),
    ...(listed?.input ? { input: [...listed.input] } : {}),
  };
  const matches = catalogMatches(runtime, modelId);
  if (matches.length > 0) {
    const KEEP = -1;
    const chosen = bail<number>(await select({
      message: "模型资料来源（中转站的价格和能力可能不同，请核对）",
      initialValue: Object.keys(defaults).length > 0 ? KEEP : 0,
      options: [
        { value: KEEP, label: Object.keys(defaults).length > 0 ? "保留已有资料（下方可改）" : "全部手动填写" },
        ...matches.map((match, index) => ({
          value: index,
          label: `Pi: ${match.provider}/${match.id}（context=${match.contextWindow}, maxOut=${match.maxTokens}, $in/M=${match.cost.input}, $out/M=${match.cost.output}）`,
        })),
      ],
    }));
    if (chosen !== KEEP) defaults = { ...defaults, ...catalogDefaults(matches[chosen]!) };
  } else if (Object.keys(defaults).length === 0) {
    log.warn("Pi 目录里没有这个 id，下面的上下文、能力和价格请按服务商文档填写。");
  }

  const contextWindow = await askText("contextWindow", String(defaults.contextWindow ?? 128000), positiveInteger);
  const maxTokens = await askText("maxTokens", String(defaults.maxTokens ?? 16384),
    (value) => positiveInteger(value) ?? (Number(value) <= Number(contextWindow) ? undefined : "不能大于 contextWindow"));
  const vision = bail<boolean>(await confirm({
    message: "模型支持图片输入？",
    initialValue: Array.isArray(defaults.input) && (defaults.input as string[]).includes("image"),
  }));
  const reasoning = bail<boolean>(await confirm({
    message: "模型支持思考模式？", initialValue: defaults.reasoning === true,
  }));
  const previousCost = (defaults.cost ?? {}) as JsonObject;
  const cost: JsonObject = {};
  for (const [key, label] of [
    ["input", "输入"], ["output", "输出"], ["cacheRead", "缓存读取"], ["cacheWrite", "缓存写入"],
  ] as const) {
    const value = String(previousCost[key] ?? 0);
    cost[key] = Number(await askText(`${label}价格（美元/百万 token，0 表示免费或尚未填写）`, value,
      (raw) => raw?.trim() && Number.isFinite(Number(raw)) && Number(raw) >= 0 ? undefined : "需为非负有限数"));
  }
  const ratesChanged = Object.keys(cost).some((key) => cost[key] !== previousCost[key]);
  if (!ratesChanged && previousCost.tiers) cost.tiers = previousCost.tiers;
  else if (ratesChanged && previousCost.tiers) log.warn("基础价格已修改，原有阶梯价格已移除；需要时请在 models.json 的 cost.tiers 中填写。");
  if (Object.values(cost).every((value) => value === 0)) log.warn("价格全部为 0，费用统计将始终为零；请确认这是实际价格。");
  return {
    // defaults 只会继承同一端点、同一模型的原条目；保留向导未询问的原生字段。
    ...defaults,
    id: modelId, name: defaults.name ?? modelId,
    contextWindow: Number(contextWindow), maxTokens: Number(maxTokens),
    input: vision ? ["text", "image"] : ["text"],
    reasoning,
    cost,
  };
}

async function selectBuiltinModel(runtime: ModelRuntime, providerId: string, previousId?: string): Promise<string> {
  const models = runtime.getModels(providerId);
  if (models.length === 0) {
    throw new Error(`${providerId} 当前没有可用模型。动态目录服务商需要有效凭证并联网刷新，请检查 Key 与网络后重试。`);
  }
  return bail<string>(await select({
    message: "模型",
    initialValue: models.find((item) => item.id === previousId)?.id ?? models[0]!.id,
    options: models.map((item) => ({
      value: item.id,
      label: `${item.id}（context=${item.contextWindow}, maxOut=${item.maxTokens}, $in/M=${item.cost.input}, $out/M=${item.cost.output}）`,
    })),
  }));
}

async function selectThinkingLevel(model: Model<Api>, previous?: ModelThinkingLevel): Promise<ModelThinkingLevel> {
  const levels = getSupportedThinkingLevels(model);
  const initial = clampThinkingLevel(model, previous ?? "medium");
  if (levels.length <= 1) return initial;
  return bail<ModelThinkingLevel>(await select({
    message: "thinkingLevel", initialValue: initial,
    options: levels.map((value) => ({ value, label: value })),
  }));
}

/**
 * 让刚写入的 models.json 生效：Pi 的 refresh() 会重新读一遍配置并重组这个 provider。
 * 联网与否听 Pi 自己的 PI_OFFLINE 开关；离线时退回随包目录和本地缓存。
 */
async function reloadProvider(runtime: ModelRuntime, providerId: string): Promise<void> {
  const allowNetwork = process.env.PI_OFFLINE === undefined;
  const { errors } = await runtime.refresh({ providers: [providerId], allowNetwork, force: allowNetwork });
  const configError = runtime.getError();
  if (configError) throw new Error(configError);
  const failure = errors.get(providerId);
  if (failure) log.warn(`模型目录刷新失败，改用随包目录和本地缓存：${failure.message}`);
}

/** The providers of models.json, and its editor schema reference (kept when the file is written again). */
async function loadProviders(path: string): Promise<{ providers: Record<string, JsonObject>; schema?: string }> {
  try {
    const parsed = JSON.parse(await readFile(path, "utf8")) as { $schema?: unknown; providers?: Record<string, JsonObject> };
    return { providers: parsed.providers ?? {}, ...(typeof parsed.$schema === "string" ? { schema: parsed.$schema } : {}) };
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return { providers: {} };
    throw new Error(`${MODELS_JSON_PATH} 无法读取或不是有效 JSON`, { cause: error });
  }
}

/** Bridge Pi's official AuthInteraction prompts onto @clack/prompts for terminal sign-in. */
function terminalAuthInteraction(): AuthInteraction {
  return {
    notify(event) {
      if (event.type === "auth_url") log.step(`请在浏览器打开授权链接：${event.url}${event.instructions ? `\n${event.instructions}` : ""}`);
      else if (event.type === "device_code") log.step(`请访问 ${event.verificationUri} 并输入验证码：${event.userCode}`);
      else if (event.type === "info") {
        const links = event.links?.length ? "\n" + event.links.map(link => `${link.label ?? link.url}: ${link.url}`).join("\n") : "";
        log.info(event.message + links);
      } else log.info(event.message);
    },
    async prompt(prompt) {
      if (prompt.signal?.aborted) throw new DOMException("提示已取消", "AbortError");
      const opts = { message: prompt.message, ...(prompt.signal ? { signal: prompt.signal } : {}) };
      const raw = prompt.type === "select"
        ? await select({
          ...opts,
          options: prompt.options.map(option => ({ value: option.id, label: option.label, ...(option.description ? { hint: option.description } : {}) })),
        })
        : prompt.type === "secret"
          // ASCII mask: clack's default ▪ is outside the GBK console code page and shows as "?" on Windows.
          ? await password({ ...opts, mask: "*" })
          : await text({ ...opts, placeholder: prompt.placeholder });
      if (prompt.signal?.aborted) throw new DOMException("提示已取消", "AbortError");
      return bail<string>(raw).trim();
    },
  };
}

/** `stage`: a deployment's pre-stop run, which writes its answers to that directory and leaves the project's files alone. */
async function main(draft: ModelConfigurationDraft, stage?: string): Promise<void> {
  // No emoji in console output: Windows Server consoles render them as "??".
  const target = stage ? "停止服务后写入" : "写入";
  if (!existsSync(APP_BOT_CONFIG_PATH) && !(stage && existsSync(join(stage, stageName("app"))))) {
    intro(`应用机器人配置（${target} ${APP_BOT_CONFIG_PATH}）`);
    if (stage) await stageAppBot(".", stage); else await configureAppBot();
  }
  intro(stage
    ? `AI 配置（内置凭据立即写入 ${PI_AUTH_PATH}；${MODELS_JSON_PATH} 与 ${PI_SETTINGS_PATH} 停止服务后写入）`
    : `AI 配置（写入 ${MODELS_JSON_PATH} 与 ${PI_SETTINGS_PATH}）`);

  const authPath = resolve(".", PI_AUTH_PATH);
  const savedAuth = readAuthSummary(".");
  // 先离线建运行时：随包目录足够列出内置服务商，选定之后只刷新那一个。
  const runtime = await openModelRuntime({ ...draft, authPath, writableCatalog: true });
  const settings = SettingsManager.create(".", draft.agentDir, { projectTrusted: false });
  const initialErrors = settings.drainErrors();
  if (initialErrors.length) throw new Error(`${PI_SETTINGS_PATH}: ${initialErrors.map((item) => item.error.message).join("; ")}`);
  const { providers: previousProviders, schema } = await loadProviders(draft.modelsPath);
  const previousProviderId = settings.getDefaultProvider() ?? Object.keys(previousProviders)[0];
  const previousModelId = settings.getDefaultModel();

  const mode = bail<string>(await select({
    message: "模型接入方式",
    initialValue: previousProviders[previousProviderId ?? ""]?.baseUrl ? "custom" : "builtin",
    options: [
      { value: "builtin", label: "Pi 内置服务商", hint: "API 密钥或 OAuth 登录（写入 auth.json）；地址、协议和模型资料用 Pi 内置" },
      { value: "custom", label: "自定义服务商", hint: "填地址和 Key，按端点返回的清单选模型" },
    ],
  }));

  // 自定义方式在写盘前就定下了模型 id；内置方式要等目录刷新后才从清单里选。
  let providerId: string;
  let declaredModelId: string | undefined;
  // Other providers (an auxiliary model's, say) stay as they are; only the chosen one is rewritten.
  const providers: Record<string, JsonObject> = { ...previousProviders };
  if (mode === "builtin") {
    const candidates = runtime.getProviders()
      .filter((provider) => previousProviders[provider.id]?.baseUrl === undefined && (provider.auth.apiKey || provider.auth.oauth))
      .sort((a, b) => a.id.localeCompare(b.id));
    providerId = bail<string>(await select({
      message: "Pi 内置服务商",
      initialValue: candidates.find((item) => item.id === previousProviderId)?.id ?? "openai",
      options: candidates.map((item) => ({
        value: item.id,
        label: `${item.name} (${item.id})`,
        hint: item.auth.oauth ? (item.auth.apiKey ? "API 密钥 / OAuth" : "仅 OAuth") : undefined,
      })),
    }));
    const chosen = candidates.find((item) => item.id === providerId)!;
    const savedType = Object.hasOwn(savedAuth, providerId) ? savedAuth[providerId] : undefined;
    const hasLegacyKey = typeof previousProviders[providerId]?.apiKey === "string" && (previousProviders[providerId]!.apiKey as string).trim().length > 0;
    const authOptions: { value: "keep" | "keep_legacy" | "api_key" | "oauth"; label: string; hint?: string }[] = [];
    if (savedType) {
      authOptions.push({ value: "keep", label: savedType === "oauth" ? "保留已登录的 OAuth 凭据" : "保留已保存的 API 密钥", hint: PI_AUTH_PATH });
    }
    if (chosen.auth.apiKey) authOptions.push({ value: "api_key", label: savedType === "api_key" ? "重新配置 API 密钥" : "API 密钥", hint: `立即写入 ${PI_AUTH_PATH}` });
    if (chosen.auth.oauth) authOptions.push({ value: "oauth", label: chosen.auth.oauth.loginLabel ?? chosen.auth.oauth.name, hint: `立即登录并写入 ${PI_AUTH_PATH}` });
    if (!savedType && hasLegacyKey) authOptions.push({ value: "keep_legacy", label: `保留 ${MODELS_JSON_PATH} 中的旧 API Key`, hint: "不迁移到 auth.json" });
    const authChoice = authOptions.length > 1
      ? bail<"keep" | "keep_legacy" | "api_key" | "oauth">(await select({
        message: "凭据方式",
        initialValue: savedType ? "keep" : (chosen.auth.apiKey ? "api_key" : "oauth"),
        options: authOptions,
      }))
      : authOptions[0]!.value;
    if (authChoice === "oauth" || authChoice === "api_key") {
      const result = await runProviderLogin(".", providerId, authChoice, terminalAuthInteraction());
      log.success(result.label);
    }
    if (authChoice !== "keep_legacy" && providers[providerId]) {
      // Built-in credentials live in Pi's official auth.json; drop only apiKey and keep non-credential overrides.
      const rest = { ...providers[providerId] };
      delete rest.apiKey;
      if (Object.keys(rest).length > 0) providers[providerId] = rest;
      else delete providers[providerId];
    }
  } else {
    const builtinIds = await builtinProviderIds();
    providerId = await askText("自定义 provider id（如 custom-gateway）", previousProviderId, (value) => {
      const missing = requireText(value);
      if (missing) return missing;
      return builtinIds.has(value!.trim()) ? "不能与 Pi 内置服务商重名，请使用其他 ID" : undefined;
    });
    const previousEntry = previousProviders[providerId];
    const apis = getApiProviders().map((item) => item.api);
    const api = bail<string>(await select({
      message: "服务协议（Pi 已注册的 api 实现）",
      initialValue: apis.find((value) => value === previousEntry?.api) ?? "openai-completions",
      options: apis.map((value) => ({ value, label: value })),
    }));
    const baseUrl = await askText("baseUrl（对应所选协议的服务地址）",
      (previousEntry?.baseUrl as string) ?? (api === "anthropic-messages" ? "https://api.anthropic.com" : "https://api.openai.com/v1"),
      requireHttpUrl);
    const apiKey = await askApiKey();
    // 换了端点就不能沿用旧模型资料：同名模型在不同服务上的上下文、能力和价格都可能不同。
    const sameEndpoint = previousEntry?.baseUrl === baseUrl && previousEntry?.api === api;
    const previousModels = sameEndpoint ? (previousEntry?.models as JsonObject[] | undefined) ?? [] : [];
    const previousId = providerId === previousProviderId ? previousModelId : undefined;
    const picked = await askCustomModelId(api, baseUrl, apiKey, previousId ?? previousModels[0]?.id as string | undefined);
    declaredModelId = picked.id;
    const previousModel = previousModels.find((item) => item.id === declaredModelId);
    const model = await describeCustomModel(runtime, declaredModelId, previousModel, picked.listed);
    // The same endpoint keeps the whole entry and its other models; native fields (headers may hold credentials) never
    // follow the provider to another endpoint.
    if (previousEntry && !sameEndpoint) log.warn("服务地址或协议已变，原有的 headers、compat、authHeader、modelOverrides 等字段不带到新端点；需要时请重新添加。");
    providers[providerId] = { ...(sameEndpoint ? previousEntry : {}), api, baseUrl, apiKey,
      models: previousModel ? previousModels.map((item) => item === previousModel ? model : item) : [...previousModels, model] };
  }

  await writeFile(draft.modelsPath, JSON.stringify({ ...(schema === undefined ? {} : { $schema: schema }), providers }, null, 2) + "\n", { encoding: "utf8", mode: 0o600 });
  const freshRuntime = await openModelRuntime({ ...draft, authPath, writableCatalog: true });
  await reloadProvider(freshRuntime, providerId);
  const modelId = declaredModelId ?? await selectBuiltinModel(freshRuntime, providerId, previousModelId);

  const model = freshRuntime.getModel(providerId, modelId);
  if (!model) throw new Error(`Pi 未提供 ${providerId}/${modelId}，请检查 ${MODELS_JSON_PATH}`);
  const thinkingLevel = await selectThinkingLevel(model,
    settings.getModelThinkingLevel(providerId, model.id) ?? settings.getDefaultThinkingLevel());

  settings.setDefaultModelAndProvider(providerId, model.id);
  settings.setDefaultThinkingLevel(thinkingLevel);
  settings.removeModelThinkingLevel(providerId, model.id);
  await settings.flush();
  const failures = settings.drainErrors();
  if (failures.length) throw new Error(`${PI_SETTINGS_PATH} 写入失败：${failures.map((item) => item.error.message).join("; ")}`);
  // 从草稿文件重新走服务端的只读启动路径，确认落盘结果与选择一致，再一起提交。
  await resolveModelSelection(await openModelRuntime({ ...draft, authPath }), openSettings(join(draft.agentDir, "settings.json")));
  await draft.commit();

  note(
    `provider=${providerId}\n模型=${model.id}\nthinkingLevel=${thinkingLevel}\n` +
    `地址=${model.baseUrl}\n协议=${model.api}\n上下文=${model.contextWindow}\n输出上限=${model.maxTokens}`,
    "完成"
  );
  log.info(`需要更细的服务商设置时，可按 Pi 的 models.json 格式手工添加 headers、compat、authHeader 或 modelOverrides。重新运行本向导时其他服务商原样保留；自定义服务商在同一地址和协议下整条保留，内置服务商凭据保存在 ${PI_AUTH_PATH} 并保留非凭据覆盖。`);
  outro(stage ? `AI 配置已暂存（内置凭据已立即写入 ${PI_AUTH_PATH}），模型选择将在停止服务后写入。` : "AI 配置完成。");
}

/** 严格参数：没有参数（本地开发直接写入），或 `--stage <暂存目录>`（部署和 model-configure）。 */
function parseConfigureArgs(argv: readonly string[]): { stage?: string } {
  if (argv.length === 0) return {};
  if (argv.length === 2 && argv[0] === "--stage" && argv[1] && !argv[1].startsWith("--")) return { stage: argv[1] };
  throw new Error("用法：configure.ts [--stage <暂存目录>]");
}

if (import.meta.main) {
  Promise.resolve().then(() => {
    const { stage } = parseConfigureArgs(process.argv.slice(2));
    // Writing in place: refused while a deployment, an ops task, a configuration transaction or a revision cleanup is unfinished.
    if (stage === undefined) return withMaintenance(() => { assertLocalConfigurationWrite("."); return withModelConfigurationDraft(draft => main(draft)); });
    const directory = resolve(stage);
    return withStagedModelConfiguration(".", directory, draft => main(draft, directory));
  }).catch((e) => {
    if (e instanceof Error && e.name === "AbortError") return;
    console.error(e instanceof Error ? e.message : e);
    process.exitCode = 1;
  });
}
