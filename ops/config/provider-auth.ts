#!/usr/bin/env bun
// Internal stdin/stdout JSON-Lines bridge for Pi's official ModelRuntime.login() / logout() and AuthStorage.
// The web console host stays free of npm imports; deployed Linux hosts launch this inside the bot image with only
// `data/runtime/pi` mounted read-write so credentials and proper-lockfile locks match the live service UID.
import { randomUUID } from "node:crypto";
import { existsSync, lstatSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, relative, resolve } from "node:path";
import { createInterface } from "node:readline";
import type { AuthEvent, AuthInteraction, AuthPrompt, AuthType } from "@earendil-works/pi-ai";
import { customBaseUrlProviders, openModelRuntime } from "../../src/core/model-config.ts";
import { MODELS_JSON_PATH, MODELS_STORE_PATH, PI_AUTH_PATH, PI_DEVICE_ID_PATH } from "../../src/core/storage.ts";
import { protectWindowsPrivatePath, windowsPrivateOwner } from "../../src/lib/windows-private-directory.ts";

const PROVIDER_ID = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;
const FORBIDDEN_KEYS = new Set(["__proto__", "constructor", "prototype"]);
const MAX_TEXT = 4096;
const MAX_VALUE = 8192;

/** Safe Chinese refusal suitable for forwarding directly to the console page. */
class AuthUserError extends Error {}

function isSafeProviderId(value: unknown): value is string {
  return typeof value === "string" && PROVIDER_ID.test(value) && !FORBIDDEN_KEYS.has(value);
}

function assertPrivatePath(project: string, relPath: string): string {
  const root = resolve(project), target = resolve(root, relPath), rel = relative(root, target);
  if (rel.startsWith("..")) throw new AuthUserError("凭据路径越界");
  for (let current = dirname(target); current !== root; current = dirname(current)) {
    try {
      const stat = lstatSync(current);
      if (stat.isSymbolicLink() || !stat.isDirectory()) throw new AuthUserError("凭据目录不能是链接或文件");
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    }
  }
  try {
    const stat = lstatSync(target);
    if (stat.isSymbolicLink() || !stat.isFile()) throw new AuthUserError("凭据文件不能是链接或目录");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
  }
  return target;
}

function ensureParentDir(filePath: string): void {
  const dir = dirname(filePath);
  if (process.platform === "win32") {
    if (!existsSync(dir)) {
      mkdirSync(dirname(dir), { recursive: true });
      windowsPrivateOwner(dir);
    } else {
      protectWindowsPrivatePath(dir);
    }
    return;
  }
  if (existsSync(dir)) return;
  mkdirSync(dir, { recursive: true, mode: 0o700 });
}

function tightenAuthFile(filePath: string): void {
  if (process.platform === "win32" && existsSync(filePath)) protectWindowsPrivatePath(filePath);
}

async function assertNoCustomBaseUrlConflict(project: string, providerId: string): Promise<void> {
  const customIds = await customBaseUrlProviders(resolve(project, MODELS_JSON_PATH));
  if (customIds.has(providerId)) {
    throw new AuthUserError(`data/config/models.json 中已将 ${providerId} 配置为带 baseUrl 的自定义网关；为避免官方凭据发往自定义端点，请先将该网关改名`);
  }
}

/** Stable installation identifier created lazily only when a Pi login flow requests it. */
function providerDeviceId(project: string): string {
  const path = assertPrivatePath(project, PI_DEVICE_ID_PATH);
  try {
    const existing = readFileSync(path, "utf8").trim();
    if (/^[A-Za-z0-9-]{8,128}$/.test(existing)) return existing;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
  }
  ensureParentDir(path);
  const created = randomUUID();
  writeFileSync(path, created + "\n", { encoding: "utf8", mode: 0o600 });
  return created;
}

function authPaths(project: string) {
  return {
    // Omit user models.json so custom gateway IDs cannot enter auth.json and corrupt models.json cannot block logout.
    modelsPath: null,
    authPath: assertPrivatePath(project, PI_AUTH_PATH),
    modelsStorePath: resolve(project, MODELS_STORE_PATH),
  };
}

function safeHttpsUrl(value: unknown): string | undefined {
  if (typeof value !== "string" || value.length > MAX_TEXT) return undefined;
  try {
    const parsed = new URL(value);
    return parsed.protocol === "https:" ? parsed.href : undefined;
  } catch { return undefined; }
}

const clip = (value: unknown, max = MAX_TEXT): string =>
  typeof value === "string" ? value.replace(/[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/g, "").slice(0, max) : "";

export type WireAuthEvent =
  | { type: "auth_url"; url: string; instructions?: string }
  | { type: "device_code"; userCode: string; verificationUri: string; expiresInSeconds?: number; intervalSeconds?: number }
  | { type: "info"; message: string; links?: { url: string; label?: string }[] }
  | { type: "progress"; message: string };

export type WireAuthPrompt =
  | { type: "text" | "secret" | "manual_code"; message: string; placeholder?: string }
  | { type: "select"; message: string; options: { id: string; label: string; description?: string }[] };

function serializeEvent(event: AuthEvent): WireAuthEvent | null {
  if (event.type === "auth_url") {
    const url = safeHttpsUrl(event.url);
    if (!url) return null;
    const instructions = clip(event.instructions);
    return { type: "auth_url", url, ...(instructions ? { instructions } : {}) };
  }
  if (event.type === "device_code") {
    const verificationUri = safeHttpsUrl(event.verificationUri);
    const userCode = clip(event.userCode, 128).trim();
    if (!verificationUri || !userCode) return null;
    return {
      type: "device_code", userCode, verificationUri,
      ...(typeof event.expiresInSeconds === "number" && Number.isFinite(event.expiresInSeconds) && event.expiresInSeconds > 0
        ? { expiresInSeconds: Math.round(event.expiresInSeconds) } : {}),
      ...(typeof event.intervalSeconds === "number" && Number.isFinite(event.intervalSeconds) && event.intervalSeconds > 0
        ? { intervalSeconds: Math.round(event.intervalSeconds) } : {}),
    };
  }
  if (event.type === "info") {
    const message = clip(event.message);
    const links = (event.links ?? []).flatMap(link => {
      const url = safeHttpsUrl(link.url);
      if (!url) return [];
      const label = clip(link.label, 256);
      return [{ url, ...(label ? { label } : {}) }];
    });
    return message ? { type: "info", message, ...(links.length ? { links } : {}) } : null;
  }
  const message = clip(event.message);
  return message ? { type: "progress", message } : null;
}

function serializePrompt(prompt: AuthPrompt): WireAuthPrompt {
  const message = clip(prompt.message);
  if (prompt.type === "select") {
    return {
      type: "select",
      message,
      options: prompt.options.map(option => {
        const description = clip(option.description, 512);
        return { id: clip(option.id, 256), label: clip(option.label, 256), ...(description ? { description } : {}) };
      }),
    };
  }
  const placeholder = clip(prompt.placeholder, 512);
  return { type: prompt.type, message, ...(placeholder ? { placeholder } : {}) };
}

function mapAuthError(error: unknown, action: string): string {
  if (error instanceof AuthUserError) return error.message;
  const isLogout = action === "logout";
  if (error instanceof Error && error.name === "AbortError") return isLogout ? "已取消移除凭据" : "已取消登录";
  if (isLogout) return "移除凭据未完成，请检查目录权限或 auth.json 格式后重试";
  const text = error instanceof Error ? error.message : "";
  if (/state mismatch/i.test(text)) return "授权状态不匹配，请重新发起登录";
  if (/access_denied|denied by user|cancelled|canceled/i.test(text)) return "授权已取消或被拒绝";
  if (/timed?\s*out|expired/i.test(text)) return "登录等待已超时，请重新发起";
  return "登录未完成，请检查网络连接、授权码或账号权限后重试";
}

/** Save a built-in provider API key (literal, $ENV_VAR, or !command) through Pi's official ModelRuntime.login(). @internal */
export async function saveBuiltinApiKey(project: string, providerId: string, rawKey: string, signal?: AbortSignal): Promise<void> {
  if (!isSafeProviderId(providerId)) throw new AuthUserError("服务商 ID 无效");
  const key = rawKey.trim();
  if (!key || key.length > MAX_TEXT || /[\x00-\x1f\x7f]/.test(key)) throw new AuthUserError("API 密钥应为非空文本，且不能含控制字符");
  await assertNoCustomBaseUrlConflict(project, providerId);
  const paths = authPaths(project);
  // Create or tighten the private directory before DefaultAuthStorage.create() touches auth.json on Windows.
  ensureParentDir(paths.authPath);
  const runtime = await openModelRuntime({ ...paths, writableAuth: true, refreshOnCreate: false, signal });
  try {
    const provider = runtime.getProvider(providerId);
    if (!provider) throw new AuthUserError("只支持为 Pi 内置服务商写入 auth.json；自定义服务商请在表单中保存密钥");
    if (!provider.auth.apiKey?.login) throw new AuthUserError("该服务商不支持 API 密钥，请使用账号登录");
    let answered = false;
    await runtime.login(providerId, "api_key", {
      signal,
      notify() {},
      async prompt(prompt) {
        if (answered || prompt.type !== "secret") {
          throw new AuthUserError("该服务商需要多步认证参数，请点击「官方向导」完成配置");
        }
        answered = true;
        return key;
      },
    }, { agentName: "mixin-bot", getDeviceId: () => providerDeviceId(project) });
  } finally {
    await runtime.settleCredentialWrites().catch(() => {});
    tightenAuthFile(paths.authPath);
  }
}

/** Remove one provider's stored credential through Pi's official ModelRuntime.logout(). @internal */
export async function logoutProvider(project: string, providerId: string, signal?: AbortSignal): Promise<void> {
  if (!isSafeProviderId(providerId)) throw new AuthUserError("服务商 ID 无效");
  const paths = authPaths(project);
  if (!existsSync(paths.authPath)) return;
  const runtime = await openModelRuntime({ ...paths, writableAuth: true, refreshOnCreate: false, signal });
  try {
    await runtime.logout(providerId, { signal });
  } finally {
    await runtime.settleCredentialWrites().catch(() => {});
  }
}

/** Run Pi's official ModelRuntime.login() flow and persist directly to data/runtime/pi/auth.json. */
export async function runProviderLogin(
  project: string,
  providerId: string,
  type: AuthType,
  interaction: AuthInteraction,
): Promise<{ label: string }> {
  if (!isSafeProviderId(providerId)) throw new AuthUserError("服务商 ID 无效");
  await assertNoCustomBaseUrlConflict(project, providerId);
  const paths = authPaths(project);
  ensureParentDir(paths.authPath);
  const runtime = await openModelRuntime({ ...paths, writableAuth: true, refreshOnCreate: false, signal: interaction.signal });
  try {
    const provider = runtime.getProvider(providerId);
    if (!provider) throw new AuthUserError("未找到对应的 Pi 内置服务商");
    const method = type === "oauth" ? provider.auth.oauth : provider.auth.apiKey;
    if (!method?.login) throw new AuthUserError(type === "oauth" ? "该服务商不支持官方账号登录" : "该服务商不支持 API 密钥交互配置");
    await runtime.login(providerId, type, interaction, { agentName: "mixin-bot", getDeviceId: () => providerDeviceId(project) });
    const label = type === "oauth"
      ? clip(provider.auth.oauth?.signedInLabel ?? `已登录 ${provider.name}`, 256)
      : `已保存 ${provider.name} 凭据`;
    return { label };
  } finally {
    await runtime.settleCredentialWrites().catch(() => {});
    tightenAuthFile(paths.authPath);
  }
}

function send(frame: Record<string, unknown>): void {
  process.stdout.write(JSON.stringify(frame) + "\n");
}

async function runCli(argv: readonly string[]): Promise<void> {
  const [action, project, extra] = argv;
  if (extra !== undefined || !project || project.startsWith("-") || !["login", "logout"].includes(action ?? "")) {
    throw new AuthUserError("认证操作参数无效");
  }
  const rl = createInterface({ input: process.stdin, crlfDelay: Infinity });
  const controller = new AbortController();
  const pending = new Map<number, { resolve: (value: string) => void; reject: (error: Error) => void; cleanup: () => void }>();
  const abortAll = () => {
    const reason = Object.assign(new Error("已取消登录"), { name: "AbortError" });
    if (!controller.signal.aborted) controller.abort(reason);
    for (const [id, entry] of pending) { pending.delete(id); entry.cleanup(); entry.reject(reason); }
  };
  let resolveFirst: ((line: string) => void) | undefined;
  let rejectFirst: ((error: Error) => void) | undefined;
  const firstLine = new Promise<string>((res, rej) => { resolveFirst = res; rejectFirst = rej; });
  rl.on("line", line => {
    if (resolveFirst) {
      const done = resolveFirst; resolveFirst = undefined; rejectFirst = undefined; done(line);
      return;
    }
    let message: { type?: unknown; id?: unknown; value?: unknown };
    try { message = JSON.parse(line); } catch { return; }
    if (message.type === "cancel") { abortAll(); return; }
    if (message.type === "response" && typeof message.id === "number" && typeof message.value === "string") {
      if (message.value.length > MAX_VALUE || /[\x00\r\n]/.test(message.value)) return;
      const entry = pending.get(message.id);
      if (!entry) return;
      pending.delete(message.id);
      entry.cleanup();
      entry.resolve(message.value);
    }
  });
  let interactive = false;
  let stdinClosed = false;
  rl.on("close", () => {
    stdinClosed = true;
    rejectFirst?.(new AuthUserError("缺少认证请求"));
    if (interactive) abortAll();
  });
  for (const sig of ["SIGINT", "SIGTERM"] as const) process.once(sig, abortAll);

  try {
    const raw = await firstLine;
    if (Buffer.byteLength(raw) > 16 * 1024) throw new AuthUserError("认证请求过大");
    let request: Record<string, unknown>;
    try { request = JSON.parse(raw) as Record<string, unknown>; }
    catch { throw new AuthUserError("认证请求协议无效"); }
    if (!request || typeof request !== "object" || Array.isArray(request) || request.version !== 1) {
      throw new AuthUserError("认证请求协议无效");
    }
    if (action === "logout") {
      if (Object.keys(request).some(key => !["version", "provider"].includes(key))) throw new AuthUserError("退出登录请求无效");
      await logoutProvider(project, String(request.provider ?? ""), controller.signal);
      send({ protocol: "mixin-provider-auth", version: 1, ok: true });
      return;
    }
    if (Object.keys(request).some(key => !["version", "provider", "type", "key"].includes(key))) throw new AuthUserError("登录请求无效");
    const provider = request.provider, type = request.type;
    if (!isSafeProviderId(provider) || (type !== "oauth" && type !== "api_key")) throw new AuthUserError("服务商或登录方式无效");
    if (type === "api_key" && request.key !== undefined) {
      if (typeof request.key !== "string") throw new AuthUserError("API 密钥应为文本");
      await saveBuiltinApiKey(project, provider, request.key, controller.signal);
      send({ type: "done", provider, authType: "api_key", label: "API 密钥已保存" });
      return;
    }
    let nextId = 1;
    const interaction: AuthInteraction = {
      signal: controller.signal,
      notify(event) {
        const wire = serializeEvent(event);
        if (wire) send({ type: "event", event: wire });
      },
      prompt(prompt) {
        if (controller.signal.aborted || prompt.signal?.aborted) {
          return Promise.reject(Object.assign(new Error("已取消"), { name: "AbortError" }));
        }
        const id = nextId++;
        send({ type: "prompt", id, prompt: serializePrompt(prompt) });
        return new Promise<string>((res, rej) => {
          const onAbort = () => {
            if (!pending.delete(id)) return;
            send({ type: "prompt_cleared", id });
            rej(Object.assign(new Error("提示已取消"), { name: "AbortError" }));
          };
          prompt.signal?.addEventListener("abort", onAbort, { once: true });
          pending.set(id, {
            resolve: res,
            reject: rej,
            cleanup: () => prompt.signal?.removeEventListener("abort", onAbort),
          });
        });
      },
    };
    interactive = true;
    if (stdinClosed) abortAll();
    const { label } = await runProviderLogin(project, provider, type, interaction);
    send({ type: "done", provider, authType: type, label });
  } finally {
    rl.close();
  }
}

if (import.meta.main) {
  runCli(process.argv.slice(2)).catch(error => {
    send({ type: "error", message: mapAuthError(error, process.argv[2] ?? "") });
    process.exitCode = 1;
  });
}
