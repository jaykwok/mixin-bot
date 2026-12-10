// Host-safe form projection and edits. Pi remains the authority for model configuration validity.
// Never return a raw configuration object to the browser: unknown fields can contain credentials too.
import { createHash } from "node:crypto";
import { lstatSync, readFileSync } from "node:fs";
import { dirname, join, relative, resolve } from "node:path";
import { applicationBinding, readDataVersion, VERSION_FILE } from "../../src/core/data-version.ts";
import { parseAppBotConfig } from "../../src/integrations/open-platform/config.ts";
import { validateRelayConfig, DEFAULT_RELAY_MAX_MB, DEFAULT_RELAY_EXPIRE_HOURS, DEFAULT_RELAY_CLEANUP_GRACE_MINUTES } from "../../src/integrations/relay-s3.ts";
import { normalizeRelayUrlInput } from "./relay-url.ts";

export const CONFIGURATION_KINDS = ["models", "app", "relay"] as const;
export type ConfigurationKind = typeof CONFIGURATION_KINDS[number];
/** Internal runtime publication uses the same storage transaction, without adding another public configuration form. */
export type StoredConfigurationKind = ConfigurationKind | "runtime";
export const CONFIGURATION_FILES = {
  models: "data/config/models.json", settings: "data/runtime/pi/settings.json", catalog: "data/runtime/models-store.json",
  app: "data/config/app-bot.json", relay: "data/config/relay.json", runtime: "data/config/runtime.json",
} as const;
export type ConfigurationFile = keyof typeof CONFIGURATION_FILES;
export const configurationFiles = (kind: StoredConfigurationKind): ConfigurationFile[] => kind === "models" ? ["models", "settings", "catalog"] : [kind];
export type ConfigurationSnapshot<K extends StoredConfigurationKind = ConfigurationKind> = { kind: K; files: Partial<Record<ConfigurationFile, string | null>>; binding: string | null };
type ObjectValue = Record<string, unknown>;

export function configurationHash(value: string | null): string | null { return value === null ? null : createHash("sha256").update(value).digest("hex"); }
export function configurationKind(value: unknown): ConfigurationKind {
  if (!CONFIGURATION_KINDS.includes(value as ConfigurationKind)) throw new Error("配置类型无效");
  return value as ConfigurationKind;
}
export function configurationObject(value: unknown): ObjectValue {
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error("配置表单应为对象");
  return value as ObjectValue;
}
function only(value: ObjectValue, keys: string[]): void {
  if (Object.keys(value).some(key => !keys.includes(key))) throw new Error("配置表单含未允许的字段");
}
function text(value: unknown): string {
  if (typeof value !== "string" || !value.trim() || value.length > 4096 || /[\x00-\x1f\x7f]/.test(value)) throw new Error("配置字段应为非空文本，且不能含控制字符");
  return value.trim();
}
const json = (value: unknown) => JSON.stringify(value, null, 2) + "\n";
function parsed(raw: string | null | undefined): ObjectValue {
  if (raw == null) return {};
  try { return configurationObject(JSON.parse(raw.replace(/^\uFEFF/, ""))); }
  catch { throw new Error("现有配置不是有效 JSON 对象，请先修复文件再打开表单"); }
}

/** Refuse symlinked ancestors, non-files and oversized config files before reading any contents. */
export function readConfigurationFile(project: string, key: ConfigurationFile): string | null {
  const path = resolve(project, CONFIGURATION_FILES[key]), rel = relative(resolve(project), path);
  if (rel.startsWith("..")) throw new Error("配置路径越界");
  for (let parent = dirname(path); parent !== resolve(project); parent = dirname(parent)) {
    try { const stat = lstatSync(parent); if (stat.isSymbolicLink() || !stat.isDirectory()) throw new Error("配置目录不能是链接或文件"); }
    catch (error) { if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error; }
  }
  try {
    const stat = lstatSync(path);
    if (!stat.isFile() || stat.isSymbolicLink() || stat.size > 8 * 1024 * 1024) throw new Error("配置文件类型或大小不受支持");
    return readFileSync(path, "utf8");
  } catch (error) { if ((error as NodeJS.ErrnoException).code === "ENOENT") return null; throw error; }
}

/** Non-secret projection of Pi's official data/runtime/pi/auth.json (`providerId -> "api_key" | "oauth"`). */
export function readAuthSummary(project: string): Record<string, "api_key" | "oauth"> {
  const root = resolve(project), path = resolve(root, "data/runtime/pi/auth.json"), rel = relative(root, path);
  if (rel.startsWith("..")) throw new Error("凭据路径越界");
  for (let parent = dirname(path); parent !== root; parent = dirname(parent)) {
    try { const stat = lstatSync(parent); if (stat.isSymbolicLink() || !stat.isDirectory()) throw new Error("凭据目录不能是链接或文件"); }
    catch (error) { if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error; }
  }
  let raw: string;
  try {
    const stat = lstatSync(path);
    if (!stat.isFile() || stat.isSymbolicLink() || stat.size > 8 * 1024 * 1024) throw new Error("凭据文件类型或大小不受支持");
    raw = readFileSync(path, "utf8");
  } catch (error) { if ((error as NodeJS.ErrnoException).code === "ENOENT") return {}; throw error; }
  let doc: ObjectValue;
  try { doc = configurationObject(JSON.parse(raw.replace(/^\uFEFF/, ""))); }
  catch { throw new Error("data/runtime/pi/auth.json 不是有效 JSON 对象，请先修复或重新登录"); }
  const summary: Record<string, "api_key" | "oauth"> = {};
  for (const [id, entry] of Object.entries(doc)) {
    if (!entry || typeof entry !== "object" || Array.isArray(entry)) continue;
    const value = entry as ObjectValue;
    const envObj = value.env && typeof value.env === "object" && !Array.isArray(value.env) ? Object.values(value.env) : null;
    const validEnv = value.env === undefined || (envObj !== null && envObj.every(item => typeof item === "string"));
    const hasEnv = envObj !== null && envObj.some(item => typeof item === "string" && item.trim().length > 0);
    const hasKey = typeof value.key === "string" && value.key.trim().length > 0;
    if (value.type === "api_key" && validEnv && (value.key === undefined ? hasEnv : hasKey)) {
      summary[id] = "api_key";
    } else if (value.type === "oauth" && typeof value.access === "string" && value.access.trim().length > 0
      && typeof value.refresh === "string" && typeof value.expires === "number" && Number.isFinite(value.expires)) {
      summary[id] = "oauth";
    }
  }
  return summary;
}
export function configurationSnapshot<K extends StoredConfigurationKind>(project: string, kind: K): ConfigurationSnapshot<K> {
  const files: ConfigurationSnapshot["files"] = {};
  for (const key of configurationFiles(kind)) files[key] = readConfigurationFile(project, key);
  const record = readDataVersion(join(project, "data/state", VERSION_FILE));
  return { kind, files, binding: record?.application ?? null };
}
export function assertConfigurationBase(project: string, base: ConfigurationSnapshot<StoredConfigurationKind>): void {
  const current = configurationSnapshot(project, base.kind);
  if (current.binding !== base.binding || configurationFiles(base.kind).some(key => configurationHash(current.files[key]!) !== configurationHash(base.files[key]!))) {
    throw new Error("配置或应用身份已被其他操作修改，请重新读取；本次没有覆盖");
  }
}
function publicUrl(value: unknown): string | undefined {
  if (typeof value !== "string") return;
  try { const url = new URL(value); if (["http:", "https:"].includes(url.protocol) && !url.username && !url.password && !url.search && !url.hash) return value; } catch {}
}
function publicModel(value: unknown): ObjectValue {
  const model = configurationObject(value), result: ObjectValue = {};
  for (const key of ["id", "name", "contextWindow", "maxTokens", "reasoning"] as const) {
    const val = model[key]; if (["string", "number", "boolean"].includes(typeof val)) result[key] = val;
  }
  if (Array.isArray(model.input)) result.input = model.input.filter(value => value === "text" || value === "image");
  if (model.cost && typeof model.cost === "object") result.cost = Object.fromEntries(["input", "output", "cacheRead", "cacheWrite"].flatMap(key => {
    const value = (model.cost as ObjectValue)[key]; return typeof value === "number" ? [[key, value]] : [];
  }));
  return result;
}

/** Safe, deliberately incomplete projection; omitted native fields stay in the host's draft. */
export function configurationForm(snapshot: ConfigurationSnapshot, auth: Readonly<Record<string, "api_key" | "oauth">> = {}): ObjectValue {
  if (snapshot.kind === "models") {
    const source = parsed(snapshot.files.models), settings = parsed(snapshot.files.settings), providers = configurationObject(source.providers ?? {});
    const string = (value: unknown) => typeof value === "string" ? value : undefined;
    const levels = configurationObject(settings.modelThinkingLevels ?? {});
    return { kind: snapshot.kind, provider: string(settings.defaultProvider), model: string(settings.defaultModel),
      thinking: string(levels[`${settings.defaultProvider}/${settings.defaultModel}`]) ?? string(settings.defaultThinkingLevel),
      auth: { ...auth },
      catalogModels: Object.entries(parsed(snapshot.files.catalog)).flatMap(([provider, raw]) => {
        if (!raw || typeof raw !== "object" || !Array.isArray((raw as ObjectValue).models)) return [];
        return ((raw as ObjectValue).models as unknown[]).flatMap(value => {
          if (!value || typeof value !== "object") return [];
          const model = publicModel(value);
          return typeof model.id === "string" && typeof model.contextWindow === "number" && typeof model.maxTokens === "number" ? [{ ...model, provider }] : [];
        });
      }),
      providers: Object.entries(providers).map(([id, raw]) => {
        const provider = configurationObject(raw);
        return { id, custom: typeof provider.baseUrl === "string", api: string(provider.api), baseUrl: publicUrl(provider.baseUrl),
          hasKey: provider.apiKey !== undefined, models: Array.isArray(provider.models) ? provider.models.map(publicModel) : [],
          overrides: Object.entries(configurationObject(provider.modelOverrides ?? {})).map(([id, value]) => ({ ...publicModel(value), id })) };
      }) };
  }
  if (snapshot.kind === "app") {
    const app = snapshot.files.app === null ? undefined : parseAppBotConfig(parsed(snapshot.files.app));
    return { kind: snapshot.kind, appId: app?.appId ?? "", environment: app?.environment ?? "production", hasSecret: !!app?.appSecret, bound: snapshot.binding !== null };
  }
  const source = parsed(snapshot.files.relay), config = snapshot.files.relay === null ? null : validateRelayConfig(source);
  return { kind: snapshot.kind, enabled: config !== null, ...(config ? {
    endpoint: config.endpoint, region: config.region, bucket: config.bucket, prefix: config.prefix, forcePathStyle: config.forcePathStyle,
    maxMB: config.maxMB, expireHours: config.expireHours, cleanupGraceMinutes: config.cleanupGraceMinutes,
    hasAccessKey: true, hasSecret: true, hasToken: !!config.sessionToken,
  } : { prefix: "", forcePathStyle: false, maxMB: DEFAULT_RELAY_MAX_MB, expireHours: DEFAULT_RELAY_EXPIRE_HOURS, cleanupGraceMinutes: DEFAULT_RELAY_CLEANUP_GRACE_MINUTES }) };
}

function secret(input: unknown, previous: unknown, canKeep = true, optional = false): unknown {
  const value = configurationObject(input); only(value, ["mode", "value"]);
  if (value.mode === "keep" && value.value === undefined && canKeep && previous !== undefined) return previous;
  if (value.mode === "set") return text(value.value);
  if (optional && value.mode === "clear" && value.value === undefined) return undefined;
  throw new Error("凭据不能沿用；请明确填写新值，或保留同一端点和账户");
}

/**
 * The provider entry a models patch writes: its ID, the entry before, and the entry with the patch's protocol, endpoint and
 * credential applied (a custom provider's models are the caller's). A credential is kept only on the same endpoint.
 */
function providerEntry(source: ObjectValue, patch: ObjectValue) {
  const id = text(patch.provider); if (!/^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/.test(id) || ["__proto__", "constructor", "prototype"].includes(id)) throw new Error("服务商 ID 无效");
  if (!["builtin", "custom"].includes(String(patch.mode))) throw new Error("请选择内置或自定义服务商");
  const providers = configurationObject(source.providers ?? {});
  const previous = Object.hasOwn(providers, id) ? configurationObject(providers[id]) : {};
  const api = patch.mode === "custom" ? text(patch.api) : previous.api;
  const baseUrl = patch.mode === "custom" ? text(patch.baseUrl) : undefined;
  if (baseUrl !== undefined && publicUrl(baseUrl) !== baseUrl) throw new Error("模型端点必须是无账号、查询参数和片段的 HTTP(S) 地址");
  // A native provider may contain arbitrary authentication headers or command references. Do not silently transfer it.
  if (Object.keys(previous).length && (previous.api !== api || previous.baseUrl !== baseUrl)) throw new Error("修改服务协议或端点请使用新的服务商 ID，避免把原有凭据和原生字段带到另一端点");
  const apiKey = patch.mode === "builtin" && patch.key === undefined
    ? undefined
    : secret(patch.key, previous.apiKey, true, patch.mode === "builtin");
  const provider: ObjectValue = { ...previous, ...patch.mode === "custom" ? { api, baseUrl } : {} };
  if (apiKey === undefined) delete provider.apiKey; else provider.apiKey = apiKey;
  return { id, previous, provider, providers };
}

/**
 * What a provider's model list needs: the provider ID and its entry as this patch would write it, without its models.
 * The credential stays on the host (a kept key comes from the draft), and only goes to the runtime that resolves it.
 */
export function modelListRequest(snapshot: ConfigurationSnapshot, input: unknown): { provider: string; config: ObjectValue; catalog?: string } {
  if (snapshot.kind !== "models") throw new Error("只有模型配置可以获取模型列表");
  const patch = configurationObject(input); only(patch, ["provider", "mode", "api", "baseUrl", "key"]);
  const { id, provider: config } = providerEntry(parsed(snapshot.files.models), patch);
  delete config.models;
  return { provider: id, config, ...(patch.mode === "builtin" ? { catalog: snapshot.files.catalog ?? "{}" } : {}) };
}

/** Known-field patch, never a replacement of the raw native file. */
export function editConfiguration(base: ConfigurationSnapshot, input: unknown): ConfigurationSnapshot {
  const patch = configurationObject(input), next = structuredClone(base);
  if (base.kind === "app") {
    only(patch, ["appId", "environment", "secret"]);
    const previous = base.files.app === null ? undefined : parseAppBotConfig(parsed(base.files.app));
    const config = parseAppBotConfig({ appId: patch.appId, environment: patch.environment,
      appSecret: secret(patch.secret, previous?.appSecret, previous?.appId === patch.appId && previous?.environment === patch.environment) });
    if (base.binding !== null && base.binding !== applicationBinding(config)) throw new Error("现有数据属于另一个应用或环境；请在新目录全新部署");
    next.files.app = json(config); return next;
  }
  if (base.kind === "relay") {
    only(patch, ["enabled", "endpoint", "region", "bucket", "prefix", "forcePathStyle", "maxMB", "expireHours", "cleanupGraceMinutes", "accessKey", "secret", "token"]);
    if (patch.enabled === false) { next.files.relay = null; return next; }
    if (patch.enabled !== true) throw new Error("请明确启用或停用外链");
    const previous = parsed(base.files.relay), endpoint = normalizeRelayUrlInput(patch.endpoint as string);
    const sameEndpoint = previous.endpoint === endpoint;
    const accessKeyId = secret(patch.accessKey, previous.accessKeyId, sameEndpoint);
    const sameAccount = sameEndpoint && previous.accessKeyId === accessKeyId;
    const value: ObjectValue = { ...previous, provider: "s3", endpoint, accessKeyId,
      secretAccessKey: secret(patch.secret, previous.secretAccessKey, sameAccount),
      sessionToken: secret(patch.token, previous.sessionToken, sameAccount, true) };
    for (const key of ["region", "bucket", "prefix", "forcePathStyle", "maxMB", "expireHours", "cleanupGraceMinutes"]) value[key] = patch[key];
    next.files.relay = json({ ...value, ...validateRelayConfig(value) }); return next;
  }
  only(patch, ["provider", "mode", "api", "baseUrl", "key", "model", "thinking", "modelLimits"]);
  const source = parsed(base.files.models), { id, previous, provider, providers } = providerEntry(source, patch);
  const model = typeof patch.model === "string" ? { id: text(patch.model) } : configurationObject(patch.model);
  const modelId = text(model.id);
  const limits = patch.modelLimits === undefined ? undefined : configurationObject(patch.modelLimits);
  if (limits) {
    only(limits, ["contextWindow", "maxTokens"]);
    for (const value of Object.values(limits)) if (typeof value !== "number" || !Number.isSafeInteger(value) || value <= 0) throw new Error("全局上下文和输出上限必须为正整数，留空表示使用模型默认值");
  }
  if (patch.mode === "custom") {
    only(model, ["id", "name", "contextWindow", "maxTokens", "input", "reasoning", "cost"]);
    const models = Array.isArray(previous.models) ? previous.models.map(configurationObject) : [];
    const before = models.find(value => value.id === modelId) ?? {};
    const edited: ObjectValue = { ...before, ...model, id: modelId, name: model.name ?? before.name ?? modelId };
    if (limits) for (const key of ["contextWindow", "maxTokens"]) { delete edited[key]; if (limits[key] !== undefined) edited[key] = limits[key]; }
    if (model.cost !== undefined) {
      const cost = configurationObject(model.cost); only(cost, ["input", "output", "cacheRead", "cacheWrite"]);
      const oldCost = before.cost && typeof before.cost === "object" ? before.cost as ObjectValue : {};
      const same = Object.keys(cost).every(key => cost[key] === oldCost[key]);
      edited.cost = same ? { ...oldCost, ...cost } : { ...cost };
    }
    provider.models = [...models.filter(value => value.id !== modelId), edited];
  } else {
    if (typeof patch.model !== "string") throw new Error("内置模型只需选择模型 ID");
    if (limits) {
      const overrides = { ...configurationObject(previous.modelOverrides ?? {}) };
      const edited = { ...configurationObject(overrides[modelId] ?? {}) };
      for (const key of ["contextWindow", "maxTokens"]) { delete edited[key]; if (limits[key] !== undefined) edited[key] = limits[key]; }
      if (Object.keys(edited).length) overrides[modelId] = edited; else delete overrides[modelId];
      if (Object.keys(overrides).length) provider.modelOverrides = overrides; else delete provider.modelOverrides;
    }
  }
  const settings = parsed(base.files.settings), levels = configurationObject(settings.modelThinkingLevels ?? {});
  delete levels[`${id}/${modelId}`];
  const thinking = text(patch.thinking);
  const nextProviders: ObjectValue = { ...providers };
  if (patch.mode === "builtin" && Object.keys(provider).length === 0) delete nextProviders[id];
  else nextProviders[id] = provider;
  next.files.models = json({ ...source, providers: nextProviders });
  next.files.settings = json({ ...settings, defaultProvider: id, defaultModel: modelId, defaultThinkingLevel: thinking, modelThinkingLevels: levels });
  return next;
}
