// Pi 原生模型接线。内置凭据与 OAuth 令牌由官方 auth.json（AuthStorage）管理，自定义网关与
// 模型覆盖来自 models.json，选型来自 Pi settings.json。只读路径使用本文件的 readOnlyCredentialStore，
// 展开环境变量引用但不执行 !command，也不在服务运行期间创建锁或争抢 OAuth refresh token 轮换。
import { existsSync, readFileSync } from "node:fs";
import { readFile } from "node:fs/promises";
import {
  clampThinkingLevel, InMemoryModelsStore,
  type Api, type Credential, type CredentialStore, type Model, type ModelsStoreEntry, type ModelThinkingLevel,
} from "@earendil-works/pi-ai";
import { ModelRuntime, SettingsManager } from "@earendil-works/pi-coding-agent";
import { MODELS_JSON_PATH, MODELS_STORE_PATH, PI_AUTH_PATH, PI_SETTINGS_PATH } from "./storage.ts";
import { validateEngineSettings } from "./engine-policy.ts";

/** 部署的实例在控制台或用 model-configure 修改模型；没有部署的本地开发运行 bun run configure。 */
export const MODEL_CONFIG_ENTRY = "控制台「模型」或 model-configure；本地开发运行 bun run configure";

// Pi 没有从包入口导出这个类型，用它自己的方法签名取，避免抄一份结构定义出来。
type PiSettingsStorage = Parameters<typeof SettingsManager.fromStorage>[0];

/** 与 Pi 的缺省值一致。服务端要在建会话前就把级别定下来并写进日志，所以显式取一次。 */
const FALLBACK_THINKING_LEVEL: ModelThinkingLevel = "medium";

interface OpenModelRuntimeOptions {
  signal?: AbortSignal;
  modelsPath?: string | null;
  authPath?: string;
  modelsStorePath?: string;
  /** 仅运行中服务和交互式登录/退出路径开启，使用带文件锁的 AuthStorage 持久化 OAuth 刷新与凭据写入。 */
  writableAuth?: boolean;
  /** 只供向导的暂存目录使用；其他调用连读取缓存都不申请磁盘锁。 */
  writableCatalog?: boolean;
  /** 登录等短命辅助动作可跳过初始目录/可用性扫描。 */
  refreshOnCreate?: boolean;
}

/** Pi 的目录缓存是 provider ID 到 ModelsStoreEntry 的映射；恢复到它自己的内存 store。 */
async function modelCatalogSnapshot(path: string): Promise<InMemoryModelsStore> {
  const store = new InMemoryModelsStore();
  let content: string;
  try {
    content = await readFile(path, "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return store;
    throw error;
  }
  const entries = JSON.parse(content.replace(/^\uFEFF/, "")) as Record<string, ModelsStoreEntry>;
  for (const [providerId, entry] of Object.entries(entries)) await store.write(providerId, entry);
  return store;
}

const ENV_VAR_NAME = /^[A-Za-z_][A-Za-z0-9_]*$/;
const ENV_VAR_PREFIX = /^[A-Za-z_][A-Za-z0-9_]*/;

/** 匹配 Pi resolve-config-value.js 的纯环境变量模板展开；不执行 !command，也不把 !command 原文作为出站密钥返回。 */
function resolveReadOnlyConfigValue(config: string, env?: Record<string, string>): string | undefined {
  if (config.startsWith("!")) return undefined;
  let resolved = "";
  for (let index = 0; index < config.length; ) {
    const dollar = config.indexOf("$", index);
    if (dollar < 0) return resolved + config.slice(index);
    resolved += config.slice(index, dollar);
    const next = config[dollar + 1];
    if (next === "$" || next === "!") {
      resolved += next;
      index = dollar + 2;
    } else if (next === "{") {
      const end = config.indexOf("}", dollar + 2);
      if (end < 0) { resolved += "$"; index = dollar + 1; continue; }
      const name = config.slice(dollar + 2, end);
      if (ENV_VAR_NAME.test(name)) {
        const value = env?.[name] || process.env[name] || undefined;
        if (value === undefined) return undefined;
        resolved += value;
      } else {
        resolved += config.slice(dollar, end + 1);
      }
      index = end + 1;
    } else {
      const match = ENV_VAR_PREFIX.exec(config.slice(dollar + 1));
      if (match) {
        const value = env?.[match[0]] || process.env[match[0]] || undefined;
        if (value === undefined) return undefined;
        resolved += value;
        index = dollar + 1 + match[0].length;
      } else {
        resolved += "$";
        index = dollar + 1;
      }
    }
  }
  return resolved;
}

/** 一次性读取并校验 Pi 官方 auth.json；缺失（ENOENT）视为空表，格式损坏时直接报错。 */
async function loadAuthEntries(path: string): Promise<Map<string, Credential>> {
  let content: string | undefined;
  try {
    content = await readFile(path, "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
  }
  const entries = new Map<string, Credential>();
  if (content !== undefined) {
    const parsed = JSON.parse(content.replace(/^\uFEFF/, "")) as unknown;
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      throw new Error(`${path}: 无效的 auth.json（应为 JSON 对象）`);
    }
    for (const [id, raw] of Object.entries(parsed)) {
      if (!raw || typeof raw !== "object" || Array.isArray(raw)) throw new Error(`${path}: 服务商 ${id} 的凭据无效`);
      const value = raw as Record<string, unknown>;
      const validApiKey = value.type === "api_key" && (value.key === undefined || typeof value.key === "string")
        && (value.env === undefined || (!!value.env && typeof value.env === "object" && !Array.isArray(value.env)
          && Object.values(value.env).every(item => typeof item === "string")));
      const validOAuth = value.type === "oauth" && typeof value.access === "string"
        && typeof value.refresh === "string" && typeof value.expires === "number" && Number.isFinite(value.expires);
      if (!validApiKey && !validOAuth) throw new Error(`${path}: 服务商 ${id} 的凭据无效`);
      entries.set(id, structuredClone(raw as Credential));
    }
  }
  return entries;
}

/** 只读凭据视图：不申请文件锁，不允许写回或触发 OAuth 令牌轮换，仅展开纯环境变量模板。 */
function readOnlyCredentialStore(entries: ReadonlyMap<string, Credential>): CredentialStore {
  return {
    async read(providerId, options) {
      options?.signal?.throwIfAborted();
      const credential = entries.get(providerId);
      if (!credential) return undefined;
      const cloned = structuredClone(credential);
      if (cloned.type === "api_key" && cloned.key !== undefined) {
        return { ...cloned, key: resolveReadOnlyConfigValue(cloned.key, cloned.env) };
      }
      return cloned;
    },
    async list(options) { options?.signal?.throwIfAborted(); return [...entries].map(([providerId, item]) => ({ providerId, type: item.type })); },
    async modify() { throw new Error("只读模型运行时不能修改 auth.json"); },
    async delete() { throw new Error("只读模型运行时不能修改 auth.json"); },
  };
}

const commandAuthProviders = new WeakMap<ModelRuntime, ReadonlySet<string>>();

/** 读取 models.json 中显式声明了 baseUrl 的服务商 ID（文件缺失或格式无效时返回空集，交由 Pi 统一报错）。 */
export async function customBaseUrlProviders(modelsPath = MODELS_JSON_PATH): Promise<Set<string>> {
  let content: string;
  try { content = await readFile(modelsPath, "utf8"); }
  catch { return new Set(); }
  try {
    const parsed = JSON.parse(content.replace(/^\uFEFF/, "")) as { providers?: unknown };
    if (!parsed?.providers || typeof parsed.providers !== "object" || Array.isArray(parsed.providers)) return new Set();
    return new Set(Object.entries(parsed.providers as Record<string, unknown>)
      .filter(([, entry]) => entry && typeof entry === "object" && !Array.isArray(entry) && (entry as Record<string, unknown>).baseUrl !== undefined)
      .map(([id]) => id));
  } catch { return new Set(); }
}

/** 返回 Pi 随包注册的内置服务商 ID 集合（不加载 models.json 或 auth.json）。 */
export async function builtinProviderIds(signal?: AbortSignal): Promise<Set<string>> {
  const runtime = await ModelRuntime.create({
    modelsPath: null,
    credentials: readOnlyCredentialStore(new Map()),
    modelsStore: new InMemoryModelsStore(),
    allowModelNetwork: false,
    refreshOnCreate: false,
    signal,
  });
  return new Set(runtime.getProviders().map(provider => provider.id));
}

export async function openModelRuntime(options: OpenModelRuntimeOptions = {}): Promise<ModelRuntime> {
  const modelsPath = options.modelsPath === undefined ? MODELS_JSON_PATH : options.modelsPath;
  const authPath = options.authPath ?? PI_AUTH_PATH;
  const modelsStorePath = options.modelsStorePath ?? MODELS_STORE_PATH;
  // 无论只读还是可写都先校验现有 auth.json，防止 Pi DefaultAuthStorage.reload() 的静默 catch 掩盖损坏文件。
  const entries = await loadAuthEntries(authPath);
  if (modelsPath !== null && entries.size > 0) {
    const customIds = await customBaseUrlProviders(modelsPath);
    const overlap = [...customIds].filter(id => entries.has(id));
    if (overlap.length > 0) {
      const builtins = await builtinProviderIds(options.signal);
      const conflict = overlap.find(id => builtins.has(id));
      if (conflict) {
        throw new Error(`${modelsPath}: 自定义服务商 ${conflict} 与 Pi 内置服务商重名且 auth.json 中已有官方凭据，为避免官方凭据发往自定义端点，请先在 models.json 中将该服务商改名`);
      }
    }
  }
  const runtime = await ModelRuntime.create({
    modelsPath,
    authPath,
    modelsStorePath,
    modelsStore: options.writableCatalog ? undefined : await modelCatalogSnapshot(modelsStorePath),
    // writableAuth 留空以复用 ModelRuntime 内置的默认 AuthStorage（带跨进程 proper-lockfile 锁）。
    ...(options.writableAuth ? {} : { credentials: readOnlyCredentialStore(entries) }),
    allowModelNetwork: false,
    ...(options.refreshOnCreate === undefined ? {} : { refreshOnCreate: options.refreshOnCreate }),
    signal: options.signal,
  });
  // Pi 把 models.json 的读取、JSON 和 schema 错误收在 getError() 里，不抛异常。
  const error = runtime.getError();
  if (error) throw new Error(`${modelsPath ?? "models.json"}: ${error}`);
  if (!options.writableAuth) {
    const deferred = new Set<string>();
    for (const [id, entry] of entries) {
      if (entry.type === "api_key" && typeof entry.key === "string" && entry.key.startsWith("!") && entry.key.slice(1).trim().length > 0) {
        deferred.add(id);
      }
    }
    if (deferred.size > 0) commandAuthProviders.set(runtime, deferred);
  }
  return runtime;
}

/**
 * 只读的全局设置后端，不访问群工作区，也不创建 proper-lockfile 锁文件。
 */
function readOnlySettingsStorage(readGlobal: () => string | undefined): PiSettingsStorage {
  return {
    withLock(scope, read) {
      // 返回值的含义是「把这段内容写回去」，只读视图直接丢掉。
      read(scope === "global" ? readGlobal() : undefined);
    },
  };
}

/**
 * Pi 原生设置管理器，全局作用域读项目私有 agent 目录下的 settings.json。
 *
 * 项目作用域必须关掉：agent 的 cwd 是应用共享资料区，内容来自外部同步源，同步源里只要放一个
 * .pi/settings.json 就能改模型和运行策略。
 */
export function openSettings(path = PI_SETTINGS_PATH): SettingsManager {
  const raw = existsSync(path) ? readFileSync(path, "utf8").replace(/^\uFEFF/, "") : undefined;
  if (raw !== undefined) {
    try { validateEngineSettings(JSON.parse(raw)); }
    catch (error) { throw new Error(`${path}: ${(error as Error).message}`, { cause: error }); }
  }
  const settings = SettingsManager.fromStorage(readOnlySettingsStorage(() => raw), { projectTrusted: false });
  const failures = settings.drainErrors();
  // 设置文件坏了就是选型信息坏了，不能退回默认模型继续跑。
  if (failures.length) {
    throw new Error(`${path}: ${failures.map((failure) => failure.error.message).join("; ")}`);
  }
  const configured = settings.getGlobalSettings();
  validateEngineSettings(configured);
  const snapshot = JSON.stringify(configured);
  return SettingsManager.fromStorage(readOnlySettingsStorage(() => snapshot), { projectTrusted: false });
}

interface ModelSelection {
  model: Model<Api>;
  thinkingLevel: ModelThinkingLevel;
}

/**
 * 解析本实例固定使用的那一个模型。
 *
 * 不做「取第一个可用模型」的兜底：配置缺失、模型不存在或凭证缺失都必须在启动时报出
 * 来，而不是换一个管理员没选过的模型去回群消息。
 */
export async function resolveModelSelection(
  runtime: ModelRuntime, settings: SettingsManager, options: { signal?: AbortSignal } = {}
): Promise<ModelSelection> {
  const providerId = settings.getDefaultProvider();
  const modelId = settings.getDefaultModel();
  if (!providerId || !modelId) {
    throw new Error(`${PI_SETTINGS_PATH} 未记录 defaultProvider/defaultModel，请重新配置模型（${MODEL_CONFIG_ENTRY}）`);
  }
  const model = runtime.getModel(providerId, modelId);
  if (!model) {
    throw new Error(`Pi 未提供 ${providerId}/${modelId}，请重新选择模型（${MODEL_CONFIG_ENTRY}）`);
  }
  if (model.api !== ("pi-virtual" as string) && (!Number.isSafeInteger(model.contextWindow) || model.contextWindow < 1 || !Number.isSafeInteger(model.maxTokens) || model.maxTokens < 1 || model.maxTokens > model.contextWindow))
    throw new Error("所选模型的上下文或输出上限无效，请重新配置");
  if (providerId === "kimi-coding" && (model.api !== "openai-completions" || !/\/v1\/?$/.test(new URL(model.baseUrl).pathname)))
    throw new Error("kimi-coding 需要 openai-completions 协议和以 /v1 结尾的 baseUrl，请重新配置");
  const auth = await runtime.checkAuth(providerId, { signal: options.signal });
  if (!auth && !commandAuthProviders.get(runtime)?.has(providerId)) {
    throw new Error(`provider ${providerId} 未配置可用凭证，请重新配置模型（${MODEL_CONFIG_ENTRY}）`);
  }
  const configured = settings.getModelThinkingLevel(providerId, modelId)
    ?? settings.getDefaultThinkingLevel()
    ?? FALLBACK_THINKING_LEVEL;
  return { model, thinkingLevel: clampThinkingLevel(model, configured) };
}
