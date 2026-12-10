import { expect, test } from "bun:test";
import { join } from "node:path";
import { mkdir, readdir, readFile, writeFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { checkConfiguration, configurationCatalog, listProviderModels } from "../../ops/config/configuration-check.ts";
import { LISTABLE_APIS } from "../../ops/config/model-list.ts";
import type { ConfigurationSnapshot } from "../../ops/config/configuration-form.ts";
import { tempFixture } from "../helpers/temp.ts";

const source = fileURLToPath(new URL("../../ops/config/configuration-check.ts", import.meta.url));
const snapshot = (): ConfigurationSnapshot => ({ kind: "models", binding: null, files: {
  models: JSON.stringify({ providers: { fixture: { api: "openai-completions", baseUrl: "http://127.0.0.1:1/v1", apiKey: "fixture-private-key",
    models: [{ id: "fixture", name: "合成模型", contextWindow: 8192, maxTokens: 1024, reasoning: false, input: ["text"] }] } } }),
  settings: JSON.stringify({ defaultProvider: "fixture", defaultModel: "fixture", defaultThinkingLevel: "low" }), catalog: null,
} });

test("内置目录在未选择模型时刷新并保留可校验的缓存，只访问所选目录且不把密钥交给目录站点", async () => {
  const f = await tempFixture("configuration-builtin-list-"), previous = globalThis.fetch, seen: string[] = [];
  const model = { id: "fresh-fixture", name: "Fresh fixture", api: "openai-completions", provider: "deepseek", baseUrl: "https://api.deepseek.com",
    contextWindow: 32000, maxTokens: 4000, input: ["text"], reasoning: false, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 } };
  globalThis.fetch = (async (url: string | URL, init?: RequestInit) => {
    seen.push(String(url)); expect(String(url)).toContain("/api/models/providers/deepseek");
    expect(new Headers(init?.headers).has("authorization")).toBe(false);
    return Response.json([model], { headers: { "last-modified": "Thu, 01 Jan 2099 00:00:00 GMT" } });
  }) as typeof fetch;
  try {
    const result = await listProviderModels({ provider: "deepseek", config: { apiKey: "fixture-private-key" }, catalog: "{}" }, { temporaryRoot: f.root });
    expect(seen).toHaveLength(1); expect(result.models.some(value => value.id === model.id)).toBe(true);
    expect(result.catalog).toBeDefined(); expect(JSON.stringify(result)).not.toContain("fixture-private-key");
    const ready = await checkConfiguration({ kind: "models", binding: null, files: { catalog: result.catalog!,
      models: JSON.stringify({ providers: { deepseek: { apiKey: "fixture-private-key" } } }),
      settings: JSON.stringify({ defaultProvider: "deepseek", defaultModel: model.id }) } }, { root: f.root, temporaryRoot: f.root });
    expect(ready.success).toBe(true); expect(seen).toHaveLength(1);
    expect(await readdir(f.root)).toEqual([]);
  } finally { globalThis.fetch = previous; await f.cleanup(); }
});

test("配置校验使用真实 Pi 启动路径，私有草稿目录无论成败均移除，不执行模型请求", async () => {
  const f = await tempFixture("configuration-check-");
  try {
    const temporaryRoot = join(f.root, "private-tmp");
    const valid = snapshot(), result = await checkConfiguration(valid, { root: f.root, temporaryRoot });
    expect(result.success).toBe(true); expect(result.summary.join()).toContain("fixture/fixture"); expect(JSON.stringify(result)).not.toContain("fixture-private-key");
    const invalid = snapshot(); invalid.files.settings = JSON.stringify({ defaultProvider: "fixture", defaultModel: "missing" });
    await expect(checkConfiguration(invalid, { root: f.root, temporaryRoot })).rejects.toThrow("Pi 校验");
    expect(await readdir(temporaryRoot)).toEqual([]);
    await expect(readFile(join(f.root, "data/config/models.json"))).rejects.toThrow();
  } finally { await f.cleanup(); }
});

test("模型配置让 auxiliary.json 的引用落空时，停机前就拒绝并指明引用；不带出凭据", async () => {
  const f = await tempFixture("configuration-check-auxiliary-");
  try {
    const temporaryRoot = join(f.root, "private-tmp");
    await mkdir(join(f.root, "data/config"), { recursive: true });
    await writeFile(join(f.root, "data/config/auxiliary.json"), JSON.stringify({ format: 1, classifier: { provider: "other-gw", modelId: "house-classifier" } }));
    const error = await checkConfiguration(snapshot(), { root: f.root, temporaryRoot }).then(() => null, (reason: Error) => reason);
    expect(error?.message).toContain("auxiliary.json 引用的 classifier 模型 other-gw/house-classifier");
    expect(error?.message).not.toContain("fixture-private-key");
    expect(await readdir(temporaryRoot)).toEqual([]);
  } finally { await f.cleanup(); }
});

test("应用和外链校验复用现有解析器，离线结果不声称凭据或云端已通过", async () => {
  const f = await tempFixture("configuration-parser-");
  try {
    const app: ConfigurationSnapshot = { kind: "app", binding: null, files: { app: JSON.stringify({ appId: "fixture", appSecret: "fixture-secret", environment: "production" }) } };
    const result = await checkConfiguration(app, { root: f.root }); expect(result.summary.join()).toContain("尚未在线验证"); expect(JSON.stringify(result)).not.toContain("fixture-secret");
    const off = await checkConfiguration({ kind: "relay", binding: null, files: { relay: null } }, { root: f.root });
    expect(off.summary.join()).toContain("停用"); expect(off.summary.join()).toContain("没有向云端上传");
    await expect(checkConfiguration({ kind: "relay", binding: null, files: { relay: '{"provider":"other"}' } }, { root: f.root })).rejects.toThrow("s3");
  } finally { await f.cleanup(); }
});

test("内部校验 CLI 只接受命名动作和严格协议，中文通过 stdin，错误不泄漏凭据", async () => {
  const f = await tempFixture("configuration-check-cli-");
  try {
    const run = async (args: string[], input: unknown) => {
      const child = Bun.spawn([process.execPath, source, ...args], { cwd: f.root, stdin: new Blob([JSON.stringify(input)]), stdout: "pipe", stderr: "pipe" });
      const [code, out, error] = await Promise.all([child.exited, new Response(child.stdout).text(), new Response(child.stderr).text()]); return { code, out, error };
    };
    const good = await run(["check"], { version: 1, snapshot: snapshot() }); expect(good.code).toBe(0); expect(JSON.parse(good.out).success).toBe(true);
    const bad = snapshot(); bad.files.models = JSON.stringify({ providers: { fixture: { apiKey: "secret-that-must-stay-private", models: [{ id: "fixture", contextWindow: "bad" }] } } });
    const failed = await run(["check"], { version: 1, snapshot: bad }); expect(failed.code).toBe(1); expect(failed.out).toBe(""); expect(failed.error).not.toContain("secret-that");
    expect((await run(["check", "--ignored"], {})).code).toBe(1); expect((await run(["check"], { version: 1, snapshot: snapshot(), unrecognised: true })).code).toBe(1);
  } finally { await f.cleanup(); }
});

test("模型列表的密钥由 Pi 按服务启动的方式解析（字面值、!命令、请求头）；凭据只写进随后删除的私有目录", async () => {
  const f = await tempFixture("configuration-model-list-"), seen: Record<string, string>[] = [];
  const server = Bun.serve({ port: 0, hostname: "127.0.0.1", fetch(request) {
    seen.push(Object.fromEntries(request.headers));
    return new URL(request.url).pathname === "/v1/models" ? Response.json({ data: [{ id: "listed-b" }, { id: "listed-a", context_length: 64000 }] }) : new Response("", { status: 404 });
  } });
  try {
    const temporaryRoot = join(f.root, "private-tmp"), baseUrl = `http://127.0.0.1:${server.port}/v1`;
    const listed = await listProviderModels({ provider: "gateway", config: { api: "openai-completions", baseUrl, apiKey: "sk-fixture-literal", headers: { "X-Org": "fixture-org" } } }, { temporaryRoot });
    expect(listed).toEqual({ protocol: "mixin-configuration-models", version: 1, models: [{ id: "listed-a", contextWindow: 64000 }, { id: "listed-b" }] });
    expect(seen.at(-1)).toMatchObject({ authorization: "Bearer sk-fixture-literal", "x-org": "fixture-org" });
    await listProviderModels({ provider: "gateway", config: { api: "openai-responses", baseUrl, apiKey: "!echo fixture-command-key" } }, { temporaryRoot });
    expect(seen.at(-1)!.authorization).toBe("Bearer fixture-command-key");
    expect(await readdir(temporaryRoot)).toEqual([]);

    await expect(listProviderModels({ provider: "gateway", config: { api: "bedrock-converse-stream", baseUrl, apiKey: "k" } }, { temporaryRoot })).rejects.toThrow("没有模型列表接口");
    await expect(listProviderModels({ provider: "gateway", config: { api: "openai-completions", apiKey: "k" } }, { temporaryRoot })).rejects.toThrow("API 端点");
    await expect(listProviderModels({ provider: "__proto__", config: { api: "openai-completions", baseUrl } }, { temporaryRoot })).rejects.toThrow("请求无效");
    const broken = await listProviderModels({ provider: "gateway", config: { api: "openai-completions", baseUrl, apiKey: "sk-fixture-private", models: "not-a-list" } }, { temporaryRoot })
      .then(() => null, (error: Error) => error);
    expect(broken?.message).toContain("未通过 Pi 校验"); expect(broken?.message).not.toContain("sk-fixture-private");
    expect(await readdir(temporaryRoot)).toEqual([]);

    // The internal CLI: the request on stdin, the list on stdout; a refusal names the status, not the key.
    const run = async (input: unknown) => {
      const child = Bun.spawn([process.execPath, source, "models"], { cwd: f.root, stdin: new Blob([JSON.stringify(input)]), stdout: "pipe", stderr: "pipe" });
      const [code, out, error] = await Promise.all([child.exited, new Response(child.stdout).text(), new Response(child.stderr).text()]); return { code, out, error };
    };
    const good = await run({ version: 1, provider: "gateway", config: { api: "openai-completions", baseUrl, apiKey: "sk-fixture-literal" } });
    expect(good.code).toBe(0); expect(JSON.parse(good.out).models.map((value: { id: string }) => value.id)).toEqual(["listed-a", "listed-b"]);
    const missing = await run({ version: 1, provider: "gateway", config: { api: "anthropic-messages", baseUrl, apiKey: "sk-fixture-private" } });
    expect(missing.code).toBe(1); expect(missing.out).toBe(""); expect(missing.error).toContain("HTTP 404"); expect(missing.error).not.toContain("sk-fixture-private");
    expect((await run({ version: 1, provider: "gateway", config: {}, extra: true })).code).toBe(1);
  } finally { await server.stop(true); await f.cleanup(); }
});

test("内置服务商、协议和模型目录来自 Pi，不读取部署配置", async () => {
  const result = await configurationCatalog();
  expect(result.providers.some(value => value.id === "openai")).toBe(true);
  expect(result.listable).toEqual([...LISTABLE_APIS]);
  for (const api of LISTABLE_APIS) expect(result.apis).toContain(api);
  expect(result.apis).toContain("openai-completions"); expect(result.models.length).toBeGreaterThan(0);
  expect(result.models.some(value => value.provider === "openai")).toBe(true);
});

test("自定义服务商不得复用内置服务商 ID，且列举自定义模型时不读取正式 auth.json", async () => {
  const f = await tempFixture("configuration-custom-isolation-");
  const seen: Record<string, string>[] = [];
  const server = Bun.serve({
    port: 0,
    hostname: "127.0.0.1",
    fetch(request) {
      seen.push(Object.fromEntries(request.headers));
      return Response.json({ data: [{ id: "m1" }] });
    },
  });
  try {
    const baseUrl = `http://127.0.0.1:${server.port}/v1`;
    await mkdir(join(f.root, "data/runtime/pi"), { recursive: true });
    await writeFile(join(f.root, "data/runtime/pi/auth.json"), JSON.stringify({
      openai: { type: "api_key", key: "sk-official-must-not-leak" },
      gateway: { type: "api_key", key: "sk-stored-must-not-leak" },
    }));
    await expect(listProviderModels({ provider: "openai", config: { api: "openai-completions", baseUrl, apiKey: "sk-custom" } }, { root: f.root, temporaryRoot: join(f.root, "tmp") }))
      .rejects.toThrow("内置服务商重名");
    expect(seen).toHaveLength(0);

    await listProviderModels({ provider: "gateway", config: { api: "openai-completions", baseUrl } }, { root: f.root, temporaryRoot: join(f.root, "tmp") });
    expect(seen.at(-1)?.authorization).toBeUndefined();

    const colliding: ConfigurationSnapshot = {
      kind: "models",
      binding: null,
      files: {
        models: JSON.stringify({ providers: { openai: { api: "openai-completions", baseUrl, apiKey: "sk-custom", models: [{ id: "m1", name: "m1", contextWindow: 8192, maxTokens: 1024, reasoning: false, input: ["text"] }] } } }),
        settings: JSON.stringify({ defaultProvider: "openai", defaultModel: "m1" }),
        catalog: null,
      },
    };
    await expect(checkConfiguration(colliding, { root: f.root, temporaryRoot: join(f.root, "tmp") })).rejects.toThrow("内置服务商重名");
  } finally {
    await server.stop(true);
    await f.cleanup();
  }
});
