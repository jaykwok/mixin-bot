import { spawn } from "node:child_process";
import { expect, test } from "bun:test";
import { mkdir, readdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { PassThrough } from "node:stream";
import { fileURLToPath } from "node:url";
import { getBuiltinModels } from "@earendil-works/pi-ai/providers/all";
import { SOURCE_DIR } from "../../ops/core/platform.ts";
import { checkConfiguration } from "../../ops/config/configuration-check.ts";
import { editConfiguration, readAuthSummary } from "../../ops/config/configuration-form.ts";
import { logoutProvider, saveBuiltinApiKey } from "../../ops/config/provider-auth.ts";
import { AuditLog, AuditUnavailable } from "../../console/server/audit.ts";
import { ProviderAuthSessions, type AuthHelperProcess } from "../../console/server/provider-auth-routes.ts";
import { ApiProblem, type RouteContext } from "../../console/server/routes.ts";
import { runtimeCommand, type QueryHost } from "../../console/server/runtime-query.ts";
import { windowsPrivateOwner } from "../../src/lib/windows-private-directory.ts";
import { realpathSync } from "node:fs";
import { tempFixture } from "../helpers/temp.ts";

function fakeHelper() {
  const stdin = new PassThrough(), stdout = new PassThrough();
  const sent: Record<string, unknown>[] = [];
  let buffer = "", killed: string | undefined;
  const exitListeners: ((code: number | null) => void)[] = [];
  stdin.on("data", chunk => {
    buffer += String(chunk);
    let nl: number;
    while ((nl = buffer.indexOf("\n")) >= 0) {
      const line = buffer.slice(0, nl).trim();
      buffer = buffer.slice(nl + 1);
      if (line) sent.push(JSON.parse(line));
    }
  });
  const handle: AuthHelperProcess = {
    stdin, stdout,
    kill: sig => { killed = sig ?? "SIGTERM"; },
    onExit: listener => { exitListeners.push(listener); },
  };
  return {
    handle, sent,
    killed: () => killed,
    push: (frame: Record<string, unknown>) => stdout.write(JSON.stringify(frame) + "\n"),
    exit: (code: number | null) => { stdout.end(); for (const listener of exitListeners) listener(code); },
  };
}

const ctx = (body: unknown, session = "one", params?: Record<string, string>, signal = new AbortController().signal): RouteContext =>
  ({ body, session: { label: session, createdAt: 1, idleExpiresAt: 2, expiresAt: 3 }, params, signal });

test("Linux 已部署宿主机运行 provider-auth 时仅叠加 data/runtime/pi 为读写，目录缺失时拒绝", async () => {
  const f = await tempFixture("provider-auth-docker-");
  try {
    await mkdir(join(f.root, "data"), { recursive: true });
    const mount = { Type: "bind", RW: true, Destination: "/app/data", Source: realpathSync(join(f.root, "data")) };
    const inspect = async () => ({ code: 0, stdout: JSON.stringify([{ Image: "sha256:" + "a".repeat(64), Config: { User: "1001:1001" }, Mounts: [mount] }]), stderr: "", timedOut: false });
    const linux: QueryHost = { platform: "linux", undeployed: () => false, operator: async () => null };
    await expect(runtimeCommand(f.root, "provider-auth", "login", undefined, inspect, linux, { writablePiDir: true })).rejects.toThrow("data/runtime");
    await mkdir(join(f.root, "data/runtime"), { recursive: true });
    await expect(runtimeCommand(f.root, "provider-auth", "login", undefined, inspect, linux, { writablePiDir: true })).rejects.toThrow("data/runtime/pi");
    await writeFile(join(f.root, "data/runtime/pi"), "not-a-dir");
    await expect(runtimeCommand(f.root, "provider-auth", "login", undefined, inspect, linux, { writablePiDir: true })).rejects.toThrow("不是普通目录");
    const f2 = await tempFixture("provider-auth-docker-ok-");
    try {
      await mkdir(join(f2.root, "data/runtime/pi"), { recursive: true });
      const mount2 = { Type: "bind", RW: true, Destination: "/app/data", Source: realpathSync(join(f2.root, "data")) };
      const inspect2 = async () => ({ code: 0, stdout: JSON.stringify([{ Image: "sha256:" + "a".repeat(64), Config: { User: "1001:1001" }, Mounts: [mount2] }]), stderr: "", timedOut: false });
      const cmd = await runtimeCommand(f2.root, "provider-auth", "login", undefined, inspect2, linux, { writablePiDir: true });
      expect(cmd.command).toBe("docker");
      expect(cmd.args).toContain("--init");
      expect(cmd.containerName).toMatch(/^mixin-bot-auth-[a-f0-9-]{12}$/);
      expect(cmd.args).toContain(cmd.containerName!);
      expect(cmd.args).toContain("--read-only");
      expect(cmd.args).toContain(`${join(f2.root, "data")}:/app/data:ro`);
      expect(cmd.args).toContain(`${join(f2.root, "data/runtime/pi")}:/app/data/runtime/pi:rw`);
      expect(cmd.args).toContain(`${join(SOURCE_DIR, "ops")}:/app/ops:ro`);
      expect(cmd.args.slice(-5)).toEqual(["bun", "run", "ops/config/provider-auth.ts", "login", "/app"]);
    } finally { await f2.cleanup(); }
  } finally { await f.cleanup(); }
});

test("saveBuiltinApiKey / logoutProvider 直接读写官方 auth.json；checkConfiguration 只读复用且编辑内置表单不留重复 apiKey", async () => {
  const f = await tempFixture("provider-auth-store-");
  try {
    await expect(saveBuiltinApiKey(f.root, "custom-gw", "sk-secret")).rejects.toThrow("内置服务商");
    await expect(saveBuiltinApiKey(f.root, "google-ai-ultra", "sk-secret")).rejects.toThrow("不支持 API 密钥");
    await saveBuiltinApiKey(f.root, "openai", "sk-fixture-official");
    expect(readAuthSummary(f.root)).toEqual({ openai: "api_key" });
    const raw = JSON.parse(await readFile(join(f.root, "data/runtime/pi/auth.json"), "utf8"));
    expect(raw.openai).toEqual({ type: "api_key", key: "sk-fixture-official" });

    const modelId = getBuiltinModels("openai")[0]!.id;
    const edited = editConfiguration(
      { kind: "models", binding: null, files: { models: JSON.stringify({ providers: { openai: { apiKey: "legacy-key" } } }), settings: "{}", catalog: null } },
      { provider: "openai", mode: "builtin", key: { mode: "clear" }, model: modelId, thinking: "medium" },
    );
    expect(JSON.parse(edited.files.models!)).toEqual({ providers: {} });
    const tempDir = join(f.root, "tmp-check");
    const checked = await checkConfiguration(edited, { root: f.root, temporaryRoot: tempDir });
    expect(checked.success).toBe(true);
    expect(await readdir(tempDir)).toEqual([]);

    await logoutProvider(f.root, "openai");
    expect(readAuthSummary(f.root)).toEqual({});
  } finally { await f.cleanup(); }
});

test("控制台认证路由：API 密钥即时落盘且脱敏审计，OAuth 缓冲回放 SSE、转发人工输入、隔离会话并支持取消", async () => {
  const f = await tempFixture("provider-auth-routes-");
  try {
    const audit = new AuditLog(join(f.root, "audit"));
    const helpers: ReturnType<typeof fakeHelper>[] = [];
    const sessions = new ProviderAuthSessions(f.root, audit, async action => {
      const next = fakeHelper();
      helpers.push(next);
      if (action === "login") {
        next.handle.stdin.once("data", () => {
          const req = next.sent[0];
          if (req?.key) {
            void mkdir(join(f.root, "data/runtime/pi"), { recursive: true })
              .then(() => writeFile(join(f.root, "data/runtime/pi/auth.json"), JSON.stringify({ openai: { type: "api_key", key: req.key } })))
              .then(() => { next.push({ type: "done", provider: "openai", authType: "api_key", label: "API 密钥已保存" }); next.exit(0); });
          }
        });
      } else {
        next.handle.stdin.once("data", () => {
          void writeFile(join(f.root, "data/runtime/pi/auth.json"), "{}")
            .then(() => { next.push({ protocol: "mixin-provider-auth", version: 1, ok: true }); next.exit(0); });
        });
      }
      return next.handle;
    });
    const routes = sessions.routes();

    const saved = await routes["POST /api/configuration/auth/start"]!.run(ctx({ provider: "openai", type: "api_key", key: "sk-super-secret" })) as Record<string, unknown>;
    expect(saved).toMatchObject({ status: "done", provider: "openai", authType: "api_key", credentials: { openai: "api_key" } });
    expect(JSON.stringify(saved)).not.toContain("sk-super-secret");

    // Interactive OAuth emits before the SSE subscriber attaches; replay buffer delivers every frame in order.
    const started = await routes["POST /api/configuration/auth/start"]!.run(ctx({ provider: "anthropic", type: "oauth" })) as { id: string; status: string };
    expect(started.status).toBe("pending");
    const oauthHelper = helpers[1]!;
    oauthHelper.push({ type: "event", event: { type: "auth_url", url: "https://auth.example.invalid/authorize" } });
    oauthHelper.push({ type: "prompt", id: 1, prompt: { type: "manual_code", message: "Paste URL" } });

    // Different session is refused.
    await expect(routes["POST /api/configuration/auth/respond"]!.run(ctx({ id: started.id, promptId: 1, value: "x" }, "two"))).rejects.toThrow();

    const response = await routes["GET /api/configuration/auth/:id/events"]!.run(ctx(undefined, "one", { id: started.id })) as Response;
    expect(response.headers.get("content-type")).toContain("text/event-stream");
    const streamText = response.text();
    await routes["POST /api/configuration/auth/respond"]!.run(ctx({ id: started.id, promptId: 1, value: "https://127.0.0.1:9999/cb?code=secret-code" }));
    await Bun.sleep(10);
    expect(oauthHelper.sent.at(-1)).toEqual({ type: "response", id: 1, value: "https://127.0.0.1:9999/cb?code=secret-code" });
    oauthHelper.push({ type: "prompt_cleared", id: 1 });
    await writeFile(join(f.root, "data/runtime/pi/auth.json"), JSON.stringify({ anthropic: { type: "oauth", access: "a", refresh: "r", expires: 9e12 } }));
    oauthHelper.push({ type: "done", provider: "anthropic", authType: "oauth", label: "Connected" });
    oauthHelper.exit(0);

    const body = await streamText;
    expect(body).toContain("auth.example.invalid");
    expect(body).toContain("prompt_cleared");
    expect(body).toContain('"label":"Connected"');
    expect(body).not.toContain("secret-code");

    // Cancel on session end forwards cancel frame to child.
    const second = await routes["POST /api/configuration/auth/start"]!.run(ctx({ provider: "openai", type: "oauth" })) as { id: string };
    expect(second.id).not.toBe(started.id);
    sessions.end("one");
    await Bun.sleep(10);
    expect(helpers[2]!.sent.at(-1)).toEqual({ type: "cancel" });
    helpers[2]!.exit(0);

    const out = await routes["POST /api/configuration/auth/logout"]!.run(ctx({ provider: "anthropic" }));
    expect(out).toEqual({ ok: true, credentials: {} });

    // Saving an API key, logging out, or starting a new interactive login for the same provider cancels stale OAuth flows.
    await routes["POST /api/configuration/auth/start"]!.run(ctx({ provider: "openai", type: "oauth" }, "one"));
    const staleForKey = helpers.at(-1)!;
    await routes["POST /api/configuration/auth/start"]!.run(ctx({ provider: "openai", type: "api_key", key: "sk-replace" }, "one"));
    await Bun.sleep(10);
    expect(staleForKey.sent.at(-1)).toEqual({ type: "cancel" });
    staleForKey.exit(0);

    await routes["POST /api/configuration/auth/start"]!.run(ctx({ provider: "anthropic", type: "oauth" }, "one"));
    const staleForLogout = helpers.at(-1)!;
    await routes["POST /api/configuration/auth/logout"]!.run(ctx({ provider: "anthropic" }, "one"));
    await Bun.sleep(10);
    expect(staleForLogout.sent.at(-1)).toEqual({ type: "cancel" });
    staleForLogout.exit(0);

    await routes["POST /api/configuration/auth/start"]!.run(ctx({ provider: "openai", type: "oauth" }, "one"));
    const staleForPeer = helpers.at(-1)!;
    await routes["POST /api/configuration/auth/start"]!.run(ctx({ provider: "openai", type: "oauth" }, "two"));
    await Bun.sleep(10);
    expect(staleForPeer.sent.at(-1)).toEqual({ type: "cancel" });
    staleForPeer.exit(0);
    sessions.endAll();
    helpers.at(-1)!.exit(0);

    const auditLogs = (await Promise.all((await readdir(audit.dir)).map(name => readFile(join(audit.dir, name), "utf8")))).join("\n");
    expect(auditLogs).toContain('"action":"provider-auth-save"');
    expect(auditLogs).toContain('"action":"provider-auth-logout"');
    expect(auditLogs).not.toContain("sk-super-secret");
    expect(auditLogs).not.toContain("secret-code");
  } finally { await f.cleanup(); }
});

const PROVIDER_AUTH_CLI = fileURLToPath(new URL("../../ops/config/provider-auth.ts", import.meta.url));

function runAuthSubprocess(action: "login" | "logout", project: string, payload: Record<string, unknown>) {
  return new Promise<{ code: number | null; stdout: string; stderr: string }>((resolve, reject) => {
    const child = spawn(process.execPath, [PROVIDER_AUTH_CLI, action, project], { stdio: ["pipe", "pipe", "pipe"], windowsHide: true });
    let stdout = "", stderr = "";
    child.stdout.on("data", chunk => { stdout += String(chunk); });
    child.stderr.on("data", chunk => { stderr += String(chunk); });
    child.once("error", reject);
    child.once("close", code => resolve({ code, stdout, stderr }));
    child.stdin.write(JSON.stringify(payload) + "\n");
    child.stdin.end();
  });
}

test("provider-auth 子进程在 stdin.end() 立即关闭时仍可完成一次性保存与退出，退出失败输出 stdout JSON 且不受损坏 models.json 阻塞", async () => {
  const f = await tempFixture("provider-auth-subproc-");
  try {
    await mkdir(join(f.root, "data/config"), { recursive: true });
    await writeFile(join(f.root, "data/config/models.json"), "{ broken json");
    const saved = await runAuthSubprocess("login", f.root, { version: 1, provider: "openai", type: "api_key", key: "sk-subproc-fixture" });
    expect({ code: saved.code, stderr: saved.stderr }).toEqual({ code: 0, stderr: "" });
    expect(JSON.parse(saved.stdout.trim())).toEqual({ type: "done", provider: "openai", authType: "api_key", label: "API 密钥已保存" });
    expect(readAuthSummary(f.root)).toEqual({ openai: "api_key" });

    const out = await runAuthSubprocess("logout", f.root, { version: 1, provider: "openai" });
    expect({ code: out.code, stderr: out.stderr }).toEqual({ code: 0, stderr: "" });
    expect(JSON.parse(out.stdout.trim())).toEqual({ protocol: "mixin-provider-auth", version: 1, ok: true });
    expect(readAuthSummary(f.root)).toEqual({});

    await writeFile(join(f.root, "data/runtime/pi/auth.json"), "{ broken auth");
    const failed = await runAuthSubprocess("logout", f.root, { version: 1, provider: "openai" });
    expect(failed.code).toBe(1);
    expect(failed.stderr).toBe("");
    const frame = JSON.parse(failed.stdout.trim()) as { type: string; message: string };
    expect(frame.type).toBe("error");
    expect(frame.message).toContain("移除凭据");
  } finally { await f.cleanup(); }
}, 30_000);

test("provider-auth 路由健壮性：参数/启动错误转 ApiProblem、并发上限与单会话互斥、优先淘汰 progress、脱敏 label、坏 auth 不覆盖摘要、审计失败不启动子进程", async () => {
  const f = await tempFixture("provider-auth-robust-");
  try {
    // AuditUnavailable fires before spawn.
    let spawned = 0;
    const brokenAudit = { write() { throw new AuditUnavailable("审计不可用"); } } as unknown as AuditLog;
    const guarded = new ProviderAuthSessions(f.root, brokenAudit, async () => { spawned++; return fakeHelper().handle; }).routes();
    await expect(guarded["POST /api/configuration/auth/start"]!.run(ctx({ provider: "openai", type: "api_key", key: "sk-x" }))).rejects.toBeInstanceOf(AuditUnavailable);
    await expect(guarded["POST /api/configuration/auth/logout"]!.run(ctx({ provider: "openai" }))).rejects.toBeInstanceOf(AuditUnavailable);
    expect(spawned).toBe(0);

    // fields() and spawn() wrap errors into ApiProblem.
    const failing = new ProviderAuthSessions(f.root, undefined, async () => { throw new Error("boom"); }).routes();
    await expect(failing["POST /api/configuration/auth/start"]!.run(ctx({ provider: "openai", type: "oauth", extra: 1 }))).rejects.toMatchObject({ status: 400 });
    await expect(failing["POST /api/configuration/auth/start"]!.run(ctx({ provider: "openai", type: "api_key", key: "sk-x" }))).rejects.toBeInstanceOf(ApiProblem);

    // Concurrent starts for the same session keep only the latest; global cap of 8 includes in-flight spawns.
    const gates: { helper: ReturnType<typeof fakeHelper>; release: () => void }[] = [];
    const sessions = new ProviderAuthSessions(f.root, undefined, async () => {
      const helper = fakeHelper();
      await new Promise<void>(resolve => gates.push({ helper, release: resolve }));
      return helper.handle;
    });
    const routes = sessions.routes();
    const first = routes["POST /api/configuration/auth/start"]!.run(ctx({ provider: "openai", type: "oauth" }, "dup"));
    const second = routes["POST /api/configuration/auth/start"]!.run(ctx({ provider: "anthropic", type: "oauth" }, "dup"));
    for (let i = 0; i < 6; i++) void routes["POST /api/configuration/auth/start"]!.run(ctx({ provider: "openai", type: "oauth" }, `s${i}`));
    await expect(routes["POST /api/configuration/auth/start"]!.run(ctx({ provider: "openai", type: "oauth" }, "overflow"))).rejects.toMatchObject({ status: 429 });
    for (const gate of gates) gate.release();
    await expect(first).rejects.toMatchObject({ status: 409 });
    const winner = await second as { id: string };
    await Bun.sleep(10);
    expect(gates[0]!.helper.sent).toEqual([{ type: "cancel" }]);

    // Buffer evicts progress frames first, redacts done.label, and omits credentials when auth.json is unreadable.
    const winHelper = gates[1]!.helper;
    for (let i = 0; i < 199; i++) winHelper.push({ type: "event", event: { type: "progress", message: `step-${i}` } });
    winHelper.push({ type: "event", event: { type: "auth_url", url: "https://auth.example.invalid/keep" } });
    winHelper.push({ type: "prompt", id: 7, prompt: { type: "manual_code", message: "Enter code" } });
    await mkdir(join(f.root, "data/runtime/pi"), { recursive: true });
    await writeFile(join(f.root, "data/runtime/pi/auth.json"), "{ invalid");
    winHelper.push({ type: "done", provider: "anthropic", authType: "oauth", label: "Signed in 13812345678" });
    winHelper.exit(0);

    // Already-dead session closes SSE immediately.
    const dead = await routes["GET /api/configuration/auth/:id/events"]!.run({ ...ctx(undefined, "dup", { id: winner.id }), sessionAlive: () => false }) as Response;
    expect(await dead.text()).toBe("");

    const stream = await routes["GET /api/configuration/auth/:id/events"]!.run(ctx(undefined, "dup", { id: winner.id })) as Response;
    const text = await stream.text();
    expect(text).toContain("https://auth.example.invalid/keep");
    expect(text).toContain("Enter code");
    expect(text).toContain("138****5678");
    expect(text).not.toContain("13812345678");
    expect(text).not.toContain('"credentials"');
    sessions.endAll();
    for (const gate of gates) gate.helper.exit(0);
  } finally { await f.cleanup(); }
});

test("readAuthSummary 过滤残缺凭据条目，editConfiguration 清空最后一项 modelOverrides 时移除空对象", async () => {
  const f = await tempFixture("provider-auth-summary-");
  try {
    await mkdir(join(f.root, "data/runtime/pi"), { recursive: true });
    await writeFile(join(f.root, "data/runtime/pi/auth.json"), JSON.stringify({
      goodKey: { type: "api_key", key: "sk-valid" },
      goodEnv: { type: "api_key", env: { AWS_PROFILE: "prod" } },
      emptyKey: { type: "api_key", key: "   " },
      badKeyType: { type: "api_key", key: 123 },
      emptyApiKey: { type: "api_key" },
      goodOAuth: { type: "oauth", access: "tok", refresh: "", expires: 123 },
      emptyAccess: { type: "oauth", access: "", refresh: "ref", expires: 123 },
      badExpires: { type: "oauth", access: "tok", refresh: "ref", expires: "soon" },
    }));
    expect(readAuthSummary(f.root)).toEqual({ goodKey: "api_key", goodEnv: "api_key", goodOAuth: "oauth" });
    const edited = editConfiguration(
      { kind: "models", binding: null, files: { models: JSON.stringify({ providers: { openai: { modelOverrides: { "gpt-4o": { contextWindow: 64000 } } } } }), settings: "{}", catalog: null } },
      { provider: "openai", mode: "builtin", model: "gpt-4o", thinking: "medium", modelLimits: {} },
    );
    expect(JSON.parse(edited.files.models!)).toEqual({ providers: {} });
  } finally { await f.cleanup(); }
});

test("saveBuiltinApiKey 拒绝覆盖 models.json 中已配 baseUrl 的同名网关，并在 Windows 上收紧已存在的 data/runtime/pi 权限", async () => {
  const f = await tempFixture("provider-auth-conflict-acl-");
  try {
    await mkdir(join(f.root, "data/config"), { recursive: true });
    await writeFile(join(f.root, "data/config/models.json"), JSON.stringify({
      providers: { openai: { baseUrl: "https://legacy.example/v1", api: "openai-completions", apiKey: "old" } },
    }));
    await expect(saveBuiltinApiKey(f.root, "openai", "sk-official")).rejects.toThrow(/改名/);
    await writeFile(join(f.root, "data/config/models.json"), JSON.stringify({ providers: {} }));
    // Pre-create data/runtime/pi with ordinary inherited permissions (as in existing installs storing settings.json).
    await mkdir(join(f.root, "data/runtime/pi"), { recursive: true });
    await saveBuiltinApiKey(f.root, "openai", "sk-official");
    if (process.platform === "win32") {
      expect(windowsPrivateOwner(join(f.root, "data/runtime/pi"))).toMatch(/^S-1-/);
    }
  } finally { await f.cleanup(); }
});
