/** @jsxImportSource preact */
import { afterAll, expect, test } from "bun:test";
import { GlobalRegistrator } from "../helpers/dom.tsx";
const registered = !GlobalRegistrator.isRegistered;
if (registered) GlobalRegistrator.register({ url: "http://127.0.0.1:10001/" });
const { render } = await import("preact");
const { act } = await import("preact/test-utils");
const { ConfigurationForm, ConfigurationRecovery, SettingsPage } = await import("../../console/ui/src/configuration.tsx");
const { ProviderAuthControl } = await import("../../console/ui/src/provider-auth.tsx");
afterAll(async () => { if (registered) await GlobalRegistrator.unregister(); });
const until = async (check: () => boolean) => { const end = Date.now() + 3000; while (!check() && Date.now() < end) await Bun.sleep(10); expect(check()).toBe(true); };
const button = (root: Element, text: string) => [...root.querySelectorAll("button")].find(value => value.textContent === text)!;
const options = (root: Element) => [...root.querySelectorAll('[role="option"]')] as HTMLElement[];

test("内置与自定义模型都有全局上下文、最大输出和思考强度，修改后提交原值且可清空限制", async () => {
  const previous = globalThis.fetch, root = document.createElement("div"); document.body.append(root);
  try {
    for (const custom of [false, true]) {
      const calls: any[] = [];
      const form = { kind: "models", provider: "fixture", model: "m1", thinking: "high", providers: [{ id: "fixture", custom, hasKey: true, api: "openai-completions", baseUrl: "https://fixture.invalid/v1",
        models: custom ? [{ id: "m1", contextWindow: 128000, maxTokens: 8000 }, { id: "m2", contextWindow: 32000, maxTokens: 1000 }] : [],
        overrides: custom ? [] : [{ id: "m1", contextWindow: 128000, maxTokens: 8000 }, { id: "m2", contextWindow: 32000, maxTokens: 1000 }] }] };
      globalThis.fetch = (async (url: string, init?: RequestInit) => {
        if (url.endsWith("/catalog")) return Response.json({ providers: [{ id: "fixture" }], apis: ["openai-completions"], models: [] });
        if (url.endsWith("/plans")) return Response.json({ id: "plan-global", summary: ["应用配置"], expiresAt: Date.now() + 60000 });
        if (url.endsWith("/edit")) calls.push(JSON.parse(String(init?.body)).patch);
        return Response.json({ id: "config-global", revision: 0, validated: url.endsWith("/check"), summary: [], form });
      }) as typeof fetch;
      await act(() => render(<ConfigurationForm kind="models" />, root)); button(root, "编辑配置").click();
      const context = () => root.querySelector<HTMLInputElement>('[aria-label="全局上下文上限（token）"]')!;
      await until(() => !!context() && !root.querySelector("fieldset")!.disabled);
      expect(context().value).toBe("128000");
      const output = root.querySelector<HTMLInputElement>('[aria-label="全局最大输出（token）"]')!, thinking = root.querySelector<HTMLSelectElement>('[aria-label="全局思考强度"]')!;
      expect(thinking.value).toBe("high");
      const selected = root.querySelector<HTMLInputElement>(`[aria-label="${custom ? "模型 ID" : "模型"}"]`)!;
      await act(() => { selected.value = "m2"; selected.dispatchEvent(new Event("input", { bubbles: true })); });
      expect(context().value).toBe("32000"); expect(output.value).toBe("1000");
      await act(() => { selected.value = "m1"; selected.dispatchEvent(new Event("input", { bubbles: true })); });
      expect(context().value).toBe("128000"); expect(output.value).toBe("8000");
      await act(() => { context().value = "64000"; context().dispatchEvent(new Event("input", { bubbles: true })); });
      await act(() => { output.value = ""; output.dispatchEvent(new Event("input", { bubbles: true })); });
      await act(() => { thinking.value = "max"; thinking.dispatchEvent(new Event("change", { bubbles: true })); });
      button(root, "校验并预览应用").click(); await until(() => calls.length === 1);
      expect(calls[0].modelLimits).toEqual({ contextWindow: 64000 }); expect(calls[0].thinking).toBe("max");
      await until(() => !!button(root, "预览应用配置") && !!root.querySelector('[role="dialog"]'));
      await act(() => render(null, root));
    }
  } finally { await act(() => render(null, root)); root.remove(); globalThis.fetch = previous; }
});

test("自定义服务商只手填且不会切回内置；换密钥后重新读取，旧请求迟到不覆盖新列表", async () => {
  const previous = globalThis.fetch, root = document.createElement("div"); document.body.append(root);
  const pending = Promise.withResolvers<Response>(), calls: any[] = [];
  const form = { kind: "models", provider: "openai", model: "", providers: [], catalogModels: [] };
  globalThis.fetch = (async (url: string, init?: RequestInit) => {
    const body = init?.body ? JSON.parse(String(init.body)) : null;
    if (url.endsWith("/catalog")) return Response.json({ providers: [{ id: "openai", name: "OpenAI" }, { id: "deepseek", name: "DeepSeek" }],
      apis: ["openai-completions"], listable: ["openai-completions"], models: [] });
    if (url.endsWith("/models")) { calls.push(body); return calls.length === 1 ? pending.promise : Response.json({ models: [{ id: "new-key-model" }] }); }
    return Response.json({ id: "config-auto", revision: 0, validated: false, summary: [], form });
  }) as typeof fetch;
  const field = (name: string) => root.querySelector<HTMLInputElement>(`[aria-label="${name}"]`)!;
  const type = async (input: HTMLInputElement, value: string) => act(() => { input.value = value; input.dispatchEvent(new Event("input", { bubbles: true })); });
  try {
    await act(() => render(<ConfigurationForm kind="models" />, root)); button(root, "编辑配置").click();
    await until(() => !!field("服务商 ID") && !root.querySelector("fieldset")!.disabled);
    expect(field("服务商 ID").getAttribute("role")).toBe("combobox");
    field("服务商 ID").dispatchEvent(new FocusEvent("focus")); await until(() => options(root).length === 2);
    await type(field("服务商 ID"), "deep"); await until(() => options(root).length === 1);
    options(root)[0]!.click(); await until(() => field("服务商 ID").value === "deepseek");
    await act(() => root.querySelector<HTMLButtonElement>('[data-value="custom"]')!.click());
    expect(field("服务商 ID").getAttribute("role")).toBeNull(); expect(field("服务商 ID").hasAttribute("list")).toBe(false);
    await type(field("服务商 ID"), "my-gateway");
    expect(root.querySelector('[data-value="custom"]')!.getAttribute("aria-checked")).toBe("true");
    const endpoint = root.querySelector<HTMLInputElement>('[placeholder="服务商的 API 地址，以 https 或 http 开头"]')!;
    await type(endpoint, "https://gateway.test/v1");
    field("模型 ID").dispatchEvent(new FocusEvent("focus")); expect(calls).toHaveLength(0);
    await type(field("模型 API 密钥"), "first-private-key");
    field("模型 ID").dispatchEvent(new FocusEvent("focus")); await until(() => calls.length === 1);
    expect(button(root, "校验并预览应用").disabled).toBe(true);
    await type(field("模型 API 密钥"), "second-private-key");
    field("模型 ID").dispatchEvent(new FocusEvent("focus")); await until(() => calls.length === 2 && root.textContent!.includes("new-key-model"));
    pending.resolve(Response.json({ models: [{ id: "stale-model" }] })); await act(async () => { await pending.promise; });
    expect(root.textContent).not.toContain("stale-model"); expect(root.textContent).toContain("new-key-model");
    expect(calls.map(value => value.patch.key.value)).toEqual(["first-private-key", "second-private-key"]);
    expect(calls.every(value => value.patch.mode === "custom" && value.patch.provider === "my-gateway")).toBe(true);
  } finally { pending.resolve(Response.json({ models: [] })); await act(() => render(null, root)); root.remove(); globalThis.fetch = previous; }
});

test("外链上限以 MB 显示、编辑和提交，保存后不换算成字节", async () => {
  const previous = globalThis.fetch, root = document.createElement("div"); document.body.append(root);
  let saved: Record<string, unknown> | undefined;
  const draft = { id: "config-mb", revision: 0, validated: false, summary: [], expiresAt: Date.now() + 60000,
    form: { kind: "relay", enabled: true, maxMB: 2048, expireHours: 2, cleanupGraceMinutes: 30 } };
  globalThis.fetch = (async (url: string, init?: RequestInit) => {
    if (String(url).endsWith("/open")) return Response.json(draft);
    if (String(url).endsWith("/edit")) {
      saved = JSON.parse(String(init?.body)).patch;
      return Response.json({ ...draft, revision: 1, form: { ...draft.form, maxMB: saved!.maxMB } });
    }
    if (String(url).endsWith("/check")) return Response.json({ ...draft, revision: 1, validated: true });
    if (String(url).endsWith("/plans")) return Response.json({ id: "plan-mb", summary: ["应用外链"], expiresAt: Date.now() + 60000 });
    return Response.json({});
  }) as typeof fetch;
  try {
    render(<ConfigurationForm kind="relay" />, root); button(root, "编辑配置").click();
    await until(() => !!root.querySelector('[aria-label="文件上限（MB）"]'));
    const input = root.querySelector<HTMLInputElement>('[aria-label="文件上限（MB）"]')!;
    expect(input.value).toBe("2048"); input.value = "30.5"; input.dispatchEvent(new Event("input", { bubbles: true }));
    await Bun.sleep(10); button(root, "校验并预览应用").click(); await until(() => !!root.querySelector('[role="dialog"]'));
    button(root, "返回").click();
    expect(saved?.maxMB).toBe(30.5); expect(saved).not.toHaveProperty("maxBytes");
    expect(root.querySelector<HTMLInputElement>('[aria-label="文件上限（MB）"]')!.value).toBe("30.5");
    button(root, "取消草稿").click(); await until(() => !root.querySelector("fieldset"));
  } finally { await act(() => render(null, root)); root.remove(); globalThis.fetch = previous; }
});

test("配置恢复先收尾宿主维护，发布前中断也可见；运行参数显示正确名称，状态读取失败隐藏动作", async () => {
  const previous = globalThis.fetch, root = document.createElement("div"); document.body.append(root);
  const calls: any[] = []; let state: unknown, broken = false;
  globalThis.fetch = (async (url: string, options?: RequestInit) => {
    if (String(url).endsWith("/state")) return broken ? Response.json({ message: "状态不可读取" }, { status: 409 }) : Response.json(state);
    calls.push(JSON.parse(String(options?.body)));
    return Response.json({ id: "plan-test", summary: ["恢复"], expiresAt: Date.now() + 60000 });
  }) as typeof fetch;
  try {
    const transaction = { id: "config-test", phase: "ready", kind: "runtime" };
    for (const current of [null, transaction]) {
      render(null, root); calls.length = 0; state = { transaction: current, maintenancePending: true };
      render(<ConfigurationRecovery />, root); await until(() => !!button(root, "预览恢复中断的维护"));
      expect(button(root, "预览恢复原配置")).toBeUndefined();
      if (current) expect(root.textContent).toContain("高级运行参数");
      button(root, "预览恢复中断的维护").click(); await until(() => !!root.querySelector('[role="dialog"]'));
      expect(calls).toEqual([{ operation: "maintenance-recover", params: {} }]);
    }
    render(null, root); state = { transaction, maintenancePending: false }; calls.length = 0;
    render(<ConfigurationRecovery />, root); await until(() => !!button(root, "预览恢复原配置"));
    expect(root.textContent).toContain("高级运行参数");
    button(root, "预览恢复原配置").click(); await until(() => !!root.querySelector('[role="dialog"]'));
    expect(calls).toEqual([{ operation: "configuration-restore", params: { draft: "config-test" } }]);
    button(root, "返回").click(); broken = true; button(root, "检查配置事务").click();
    await until(() => !!root.querySelector('[role="alert"]'));
    expect(button(root, "预览恢复原配置")).toBeUndefined();
    expect(button(root, "预览恢复中断的维护")).toBeUndefined();
  } finally { await act(() => render(null, root)); root.remove(); globalThis.fetch = previous; }
});

test("配置表单只提交草稿编号供预览；凭据保持/替换明确，校验成功后清空新密码，取消不调用应用", async () => {
  const previous = globalThis.fetch, root = document.createElement("div"); document.body.append(root);
  const calls: { path: string; body: any }[] = [], draft = { id: "config-test", revision: 0, validated: false, summary: [], expiresAt: Date.now() + 60000,
    form: { kind: "app", appId: "fixture", environment: "staging", hasSecret: true, bound: true } };
  globalThis.fetch = (async (url: string, options?: RequestInit) => {
    const path = String(url), body = options?.body ? JSON.parse(String(options.body)) : undefined; calls.push({ path, body });
    if (path.endsWith("/open")) return Response.json(draft);
    if (path.endsWith("/edit")) return Response.json({ ...draft, revision: 1 });
    if (path.endsWith("/check")) return Response.json({ ...draft, revision: 1, validated: true, summary: ["已校验，未联网"] });
    if (path === "/api/plans") return Response.json({ id: "plan-test", summary: ["应用配置"], expiresAt: Date.now() + 60000 });
    return Response.json({});
  }) as typeof fetch;
  try {
    render(<ConfigurationForm kind="app" />, root); button(root, "编辑配置").click(); await until(() => !!root.querySelector("select"));
    expect(root.querySelector('input[type="password"]')).toBeNull(); expect((root.querySelector("select") as HTMLSelectElement).value).toBe("staging");
    const mode = root.querySelector('[aria-label="应用密钥处理方式"]') as HTMLSelectElement;
    mode.value = "set"; mode.dispatchEvent(new Event("change", { bubbles: true })); await until(() => !!root.querySelector('input[type="password"]'));
    const input = root.querySelector('input[type="password"]') as HTMLInputElement; input.value = "new-fixture-secret"; input.dispatchEvent(new Event("input", { bubbles: true }));
    await Bun.sleep(10); button(root, "校验并预览应用").click(); await until(() => !!root.querySelector('[role="dialog"]'));
    expect(root.querySelector('input[type="password"]')).toBeNull();
    expect(calls.find(value => value.path.endsWith("/edit"))?.body.patch.secret).toEqual({ mode: "set", value: "new-fixture-secret" });
    expect(calls.find(value => value.path.endsWith("/check"))?.body).toMatchObject({ network: false, refresh: false, revision: 1 });
    expect(calls.find(value => value.path === "/api/plans")?.body).toEqual({ operation: "configuration-apply", params: { draft: "config-test" } });
    button(root, "返回").click(); button(root, "取消草稿").click(); await until(() => !root.querySelector("fieldset"));
    expect(calls.some(value => value.path === "/api/tasks")).toBe(false); expect(calls.some(value => value.path.endsWith("/discard"))).toBe(true);
  } finally { await act(() => render(null, root)); root.remove(); globalThis.fetch = previous; }
});

test("没有已设置的密钥时只能填写新值；草稿收下密钥后才可以保留", async () => {
  const previous = globalThis.fetch, root = document.createElement("div"); document.body.append(root);
  const form = (hasSecret: boolean) => ({ id: "config-test", revision: hasSecret ? 1 : 0, validated: false, summary: [], expiresAt: Date.now() + 60000,
    form: { kind: "app", appId: "", environment: "production", hasSecret } });
  globalThis.fetch = (async (url: string) => {
    const path = String(url);
    if (path.endsWith("/open")) return Response.json(form(false));
    if (path.endsWith("/edit")) return Response.json(form(true));
    if (path.endsWith("/check")) return Response.json({ ...form(true), validated: true, summary: ["应用：fixture"] });
    if (path === "/api/plans") return Response.json({ id: "plan-test", summary: ["应用配置"], expiresAt: Date.now() + 60000 });
    return Response.json({});
  }) as typeof fetch;
  const modes = () => [...(root.querySelector('[aria-label="应用密钥处理方式"]') as HTMLSelectElement).options].map(option => option.value);
  try {
    render(<ConfigurationForm kind="app" />, root); button(root, "编辑配置").click(); await until(() => !!root.querySelector('input[type="password"]'));
    expect(modes()).toEqual(["set"]);
    expect(root.textContent).not.toContain("原值不回显");
    const input = root.querySelector('input[type="password"]') as HTMLInputElement;
    await act(() => { input.value = "first-secret"; input.dispatchEvent(new Event("input", { bubbles: true })); });
    button(root, "校验并预览应用").click(); await until(() => !!root.querySelector('[role="dialog"]'));
    expect(modes()).toEqual(["keep", "set"]);
  } finally { await act(() => render(null, root)); root.remove(); globalThis.fetch = previous; }
});

test("取消后迟到的配置校验不会重新显示可应用草稿；恢复入口区分回滚和已提交收尾", async () => {
  const previous = globalThis.fetch, root = document.createElement("div"); document.body.append(root); let resolveCheck: (response: Response) => void = () => {};
  let markCheckStarted!: () => void;
  const checkStarted = new Promise<void>(resolve => { markCheckStarted = resolve; });
  const draft = { id: "config-test", revision: 1, validated: false, summary: [], form: { kind: "relay", enabled: false } };
  globalThis.fetch = (async (url: string) => {
    if (String(url).endsWith("/check")) { markCheckStarted(); return await new Promise(resolve => { resolveCheck = resolve; }); }
    if (String(url).endsWith("/state")) return Response.json({ transaction: { id: "config-test", phase: "committed", kind: "relay" } });
    return Response.json(draft);
  }) as typeof fetch;
  try {
    render(<ConfigurationForm kind="relay" />, root); button(root, "编辑配置").click(); await until(() => !!button(root, "校验并预览应用"));
    button(root, "校验并预览应用").click(); await checkStarted; button(root, "取消草稿").click();
    await act(async () => { resolveCheck(Response.json({ ...draft, validated: true })); await Promise.resolve(); });
    expect(button(root, "预览应用配置")).toBeUndefined();
    render(<ConfigurationRecovery />, root); await until(() => !!button(root, "预览完成配置收尾"));
    expect(button(root, "预览恢复原配置")).toBeUndefined();
  } finally { await act(() => render(null, root)); root.remove(); globalThis.fetch = previous; }
});

test("内置模型打开时自动刷新，已有目录可先选择；外链停用保留凭据不发送新秘密", async () => {
  const previous = globalThis.fetch, root = document.createElement("div"); document.body.append(root);
  const calls: { path: string; body: any }[] = []; let kind = "models";
  const form = () => kind === "models" ? { kind, provider: "openrouter", model: "builtin", thinking: "off", providers: [{ id: "openrouter", hasKey: true, models: [] }],
    catalogModels: [{ provider: "openrouter", id: "cached", name: "缓存模型", contextWindow: 64000, maxTokens: 8000 }] }
    : { kind, enabled: true, endpoint: "https://example.test", region: "test", bucket: "fixture", prefix: "", hasSecret: true, hasAccessKey: true, hasToken: true,
      maxMB: 1000, expireHours: 1, cleanupGraceMinutes: 30 };
  globalThis.fetch = (async (url: string, options?: RequestInit) => {
    const path = String(url), body = options?.body ? JSON.parse(String(options.body)) : undefined; calls.push({ path, body });
    if (path.endsWith("/catalog")) return Response.json({ providers: [{ id: "openrouter", name: "OpenRouter" }], apis: ["openai-completions"], models: [{ provider: "openrouter", id: "builtin", contextWindow: 32000, maxTokens: 4000 }] });
    if (path.endsWith("/models")) return Response.json({ models: [{ id: "cached", name: "缓存模型", contextWindow: 64000, maxTokens: 8000 }] });
    if (path === "/api/plans") return Response.json({ id: "plan-test", summary: ["应用配置"], expiresAt: Date.now() + 60000 });
    return Response.json({ id: "config-test", revision: 1, validated: path.endsWith("/check"), summary: [], form: form() });
  }) as typeof fetch;
  try {
    render(<ConfigurationForm kind="models" />, root); button(root, "编辑配置").click();
    await until(() => !!root.querySelector('[role="combobox"][aria-label="模型"]') && root.textContent!.includes("目录中有 2 个模型"));
    const picker = root.querySelector('[role="combobox"][aria-label="模型"]') as HTMLInputElement;
    expect(picker.value).toBe("builtin");
    picker.dispatchEvent(new FocusEvent("focus")); await until(() => options(root).length === 2);
    options(root).find(value => value.textContent!.startsWith("cached"))!.click(); await until(() => picker.value === "cached");
    expect(options(root)).toEqual([]);
    button(root, "校验并预览应用").click(); await until(() => !!root.querySelector('[role="dialog"]'));
    expect(calls.find(value => value.path.endsWith("/edit"))?.body.patch).toMatchObject({ mode: "builtin", model: "cached", key: { mode: "keep" } });
    expect(calls.find(value => value.path.endsWith("/models"))?.body).toEqual({ id: "config-test", patch: { provider: "openrouter", mode: "builtin", key: { mode: "keep" } } });
    expect(calls.find(value => value.path.endsWith("/check"))?.body).toMatchObject({ network: true, refresh: false });
    render(null, root); kind = "relay"; calls.length = 0;
    render(<ConfigurationForm kind="relay" />, root); button(root, "编辑配置").click(); await until(() => !!root.querySelector('input[type="checkbox"]'));
    expect(root.querySelector('input[type="password"]')).toBeNull();
    const enabled = root.querySelector('input[type="checkbox"]') as HTMLInputElement; enabled.checked = false; enabled.dispatchEvent(new Event("change", { bubbles: true })); await Bun.sleep(10);
    button(root, "校验并预览应用").click(); await until(() => !!root.querySelector('[role="dialog"]'));
    expect(calls.find(value => value.path.endsWith("/edit"))?.body.patch).toMatchObject({ enabled: false, secret: { mode: "keep" }, accessKey: { mode: "keep" }, token: { mode: "keep" } });
    expect(calls.some(value => value.path === "/api/tasks")).toBe(false);
  } finally { await act(() => render(null, root)); root.remove(); globalThis.fetch = previous; }
});

test("自定义服务商：填写协议、端点和密钥后获取模型列表，关键词筛选、键盘或点击选择，选中的模型带上已知上限；换端点后列表作废", async () => {
  const previous = globalThis.fetch, root = document.createElement("div"); document.body.append(root);
  const calls: { path: string; body: any }[] = []; let listed: Response | (() => Response) = () => Response.json({ models: [{ id: "gpt-x" }, { id: "other-model", contextWindow: 32000 }] });
  const form = { kind: "models", provider: "gw", model: "saved", thinking: "off", catalogModels: [],
    providers: [{ id: "gw", custom: true, api: "openai-completions", baseUrl: "https://gw.test/v1", hasKey: true, models: [{ id: "saved", name: "已保存", contextWindow: 1000, maxTokens: 100 }] }] };
  globalThis.fetch = (async (url: string, options?: RequestInit) => {
    const path = String(url), body = options?.body ? JSON.parse(String(options.body)) : undefined; calls.push({ path, body });
    if (path.endsWith("/catalog")) return Response.json({ providers: [], apis: ["openai-completions", "bedrock-converse-stream", "anthropic-messages"], listable: ["openai-completions", "anthropic-messages"],
      models: [{ provider: "openai", id: "gpt-x", name: "GPT X", contextWindow: 400000, maxTokens: 128000, reasoning: true, input: ["text", "image"] }] });
    if (path.endsWith("/models")) return typeof listed === "function" ? listed() : listed;
    if (path === "/api/plans") return Response.json({ id: "plan-test", summary: ["应用配置"], expiresAt: Date.now() + 60000 });
    return Response.json({ id: "config-test", revision: 1, validated: path.endsWith("/check"), summary: [], form });
  }) as typeof fetch;
  const picker = () => root.querySelector('[role="combobox"][aria-label="模型 ID"]') as HTMLInputElement;
  const type = (input: HTMLInputElement, value: string) => { input.value = value; input.dispatchEvent(new Event("input", { bubbles: true })); };
  const key = (input: HTMLInputElement, name: string) => input.dispatchEvent(new KeyboardEvent("keydown", { key: name, bubbles: true }));
  try {
    render(<ConfigurationForm kind="models" />, root); button(root, "编辑配置").click();
    await until(() => !!picker() && !root.querySelector("fieldset")!.disabled);
    // Protocols carry their documented names; the endpoint field says where the base URL ends.
    const protocol = [...root.querySelectorAll("select")].find(value => [...value.options].some(option => option.value === "anthropic-messages"))!;
    expect([...protocol.options].map(option => option.textContent)).toEqual(["OpenAI Chat Completions（openai-completions）", "Anthropic Messages（anthropic-messages）",
      "Amazon Bedrock Converse（bedrock-converse-stream）"]);
    expect(root.textContent).toContain("请求发到 <端点>/chat/completions");
    expect(calls.some(value => value.path.endsWith("/models"))).toBe(false);
    expect(root.textContent).not.toContain("允许刷新模型目录"); expect(root.textContent).not.toContain("本次刷新模型目录");
    // Focusing the picker refreshes once; the open list receives the new models immediately.
    picker().dispatchEvent(new FocusEvent("focus")); await until(() => root.textContent!.includes("已获取 2 个模型"));
    expect(calls.find(value => value.path === "/api/configuration/models")?.body).toEqual({ id: "config-test",
      patch: { provider: "gw", mode: "custom", api: "openai-completions", baseUrl: "https://gw.test/v1", key: { mode: "keep" } } });
    picker().dispatchEvent(new FocusEvent("focus")); await until(() => options(root).length === 3);
    expect(calls.filter(value => value.path.endsWith("/models"))).toHaveLength(1);
    expect(options(root).map(value => value.querySelector(".model-picker-id")!.textContent)).toEqual(["saved", "gpt-x", "other-model"]);
    // Every word must match: an ID typed so far is also the value, so one that is not listed can be kept.
    type(picker(), "other mod"); await until(() => options(root).length === 1);
    expect(options(root)[0]!.textContent).toContain("上下文 32000");
    type(picker(), "nothing-like-it"); await until(() => root.textContent!.includes("没有匹配的模型"));
    type(picker(), "gpt"); await until(() => options(root).length === 1);
    key(picker(), "Enter"); await until(() => picker().value === "gpt-x" && options(root).length === 0);
    button(root, "校验并预览应用").click(); await until(() => calls.some(value => value.path.endsWith("/edit")));
    // A listed model with no limits of its own takes the bundled catalogue's; a saved one keeps its own definition.
    expect(calls.find(value => value.path.endsWith("/edit"))?.body.patch.model).toMatchObject({ id: "gpt-x", name: "GPT X", contextWindow: 400000,
      maxTokens: 128000, input: ["text", "image"], reasoning: true });
    await until(() => !!root.querySelector('[role="dialog"]'));
    button(root, "返回").click();

    // Another endpoint invalidates the list; a protocol without a list endpoint cannot fetch; a refusal is shown.
    const endpoint = [...root.querySelectorAll('input[type="text"]')].find(value => (value as HTMLInputElement).value === "https://gw.test/v1") as HTMLInputElement;
    type(endpoint, "https://gw.test/v2"); await until(() => !root.textContent!.includes("已获取 2 个模型"));
    protocol.value = "bedrock-converse-stream"; protocol.dispatchEvent(new Event("change", { bubbles: true }));
    await until(() => root.textContent!.includes("这个协议没有模型列表接口"));
    picker().dispatchEvent(new FocusEvent("focus")); expect(calls.filter(value => value.path.endsWith("/models"))).toHaveLength(1);
    protocol.value = "anthropic-messages"; protocol.dispatchEvent(new Event("change", { bubbles: true }));
    await until(() => root.textContent!.includes("不含 /v1"));
    listed = Response.json({ error: "模型端点拒绝了请求（HTTP 401）：请检查 API 密钥及其权限", code: "input" }, { status: 409 });
    picker().dispatchEvent(new FocusEvent("focus")); await until(() => !!root.querySelector('.form-error[role="alert"]'));
    expect(root.querySelector('.form-error[role="alert"]')!.textContent).toContain("HTTP 401");
    listed = () => Response.json({ models: [{ id: "retry-ok" }] });
    button(root, "重试刷新").click(); await until(() => root.textContent!.includes("已获取 1 个模型"));
    expect(root.querySelector('.form-error[role="alert"]')).toBeNull();
  } finally { await act(() => render(null, root)); root.remove(); globalThis.fetch = previous; }
});

test("内置服务商凭据控件支持即时保存 API 密钥、OAuth 弹窗双轨授权与退出登录", async () => {
  const previous = globalThis.fetch, root = document.createElement("div"); document.body.append(root);
  const requests: { url: string; body: any }[] = [];
  let pushSse = (_frame: Record<string, unknown>) => {}, closeSse = () => {};
  const encoder = new TextEncoder();
  const form = { kind: "models", provider: "openai", model: "gpt-5.6-sol", thinking: "medium", providers: [], auth: {}, catalogModels: [] };
  globalThis.fetch = (async (url: string, init?: RequestInit) => {
    const body = init?.body ? JSON.parse(String(init.body)) : undefined;
    requests.push({ url, body });
    if (url.endsWith("/catalog")) {
      return Response.json({
        providers: [{ id: "openai", name: "OpenAI", apiKey: true, apiKeyLogin: true, oauth: { name: "OpenAI (ChatGPT subscription)", loginLabel: "使用 ChatGPT 订阅登录" } }],
        apis: ["openai-responses"], models: [{ provider: "openai", id: "gpt-5.6-sol" }],
      });
    }
    if (url.endsWith("/auth/start") && body?.type === "api_key") {
      return Response.json({ status: "done", provider: "openai", authType: "api_key", label: "API 密钥已保存", credentials: { openai: "api_key" } });
    }
    if (url.endsWith("/auth/start") && body?.type === "oauth") {
      return Response.json({ status: "pending", id: "auth-" + "1".repeat(32), provider: "openai", authType: "oauth" });
    }
    if (url.includes("/auth/") && url.endsWith("/events")) {
      const stream = new ReadableStream<Uint8Array>({
        start(controller) {
          pushSse = frame => controller.enqueue(encoder.encode(`event: auth\ndata: ${JSON.stringify(frame)}\n\n`));
          closeSse = () => controller.close();
          pushSse({ type: "event", event: { type: "auth_url", url: "https://auth.example.invalid/start" } });
          pushSse({ type: "event", event: { type: "info", message: "Official terms", links: [{ label: "Terms", url: "https://terms.example.invalid/" }] } });
          pushSse({ type: "prompt", id: 1, prompt: { type: "manual_code", message: "Paste redirect URL" } });
        },
      });
      return new Response(stream, { headers: { "Content-Type": "text/event-stream; charset=utf-8" } });
    }
    if (url.endsWith("/auth/respond")) {
      pushSse({ type: "done", provider: "openai", authType: "oauth", label: "ChatGPT connected", credentials: { openai: "oauth" } });
      closeSse();
      return Response.json({ ok: true });
    }
    if (url.endsWith("/auth/logout")) return Response.json({ ok: true, credentials: {} });
    return Response.json({ id: "config-auth-ui", revision: 0, validated: false, summary: [], form });
  }) as typeof fetch;
  try {
    await act(() => render(<ConfigurationForm kind="models" />, root));
    button(root, "编辑配置").click();
    await until(() => !!root.querySelector('[aria-label="模型 API 密钥"]') && !!root.querySelector('[data-value="oauth"]'));
    const keyInput = root.querySelector<HTMLInputElement>('[aria-label="模型 API 密钥"]')!;
    await act(() => { keyInput.value = "sk-ui-fixture"; keyInput.dispatchEvent(new Event("input", { bubbles: true })); });
    button(root, "立即保存密钥").click();
    await until(() => root.textContent!.includes("已保存 API 密钥") && keyInput.value === "");
    expect(requests.find(item => item.url.endsWith("/auth/start"))?.body).toEqual({ provider: "openai", type: "api_key", key: "sk-ui-fixture" });

    await act(() => root.querySelector<HTMLButtonElement>('[data-value="oauth"]')!.click());
    await until(() => !!button(root, "登录账号"));
    button(root, "登录账号").click();
    await until(() => !!root.querySelector('[role="dialog"]') && !!root.querySelector('a[href="https://auth.example.invalid/start"]'));
    expect(root.textContent).toContain("Official terms");
    const reply = root.querySelector<HTMLInputElement>("#auth-prompt-1")!;
    await act(() => { reply.value = "https://127.0.0.1:1455/cb?code=ok"; reply.dispatchEvent(new Event("input", { bubbles: true })); });
    button(root, "提交").click();
    await until(() => root.textContent!.includes("ChatGPT connected"));
    button(root, "完成").click();
    await until(() => !root.querySelector('[role="dialog"]') && root.textContent!.includes("已登录（OAuth）"));

    button(root, "退出登录").click();
    await until(() => root.textContent!.includes("未配置凭据"));
    expect(requests.some(item => item.url.endsWith("/auth/logout") && item.body?.provider === "openai")).toBe(true);
    // Built-in credentials panel lives outside draft fieldsets.
    expect(root.querySelector(".auth-panel")!.closest("fieldset")).toBeNull();
  } finally { await act(() => render(null, root)); root.remove(); globalThis.fetch = previous; }
});

test("首次部署重试时内置模型不写入无值 secret；onAuthMutated 触发设置摘要刷新且无草稿可直接管理凭据；清空数字字段传 undefined 并提示不支持思考", async () => {
  const previous = globalThis.fetch, root = document.createElement("div"); document.body.append(root);
  const edits: Record<string, unknown>[] = [];
  let mutated = 0, round = 0, authSource = "环境变量或外部凭据", readCalls = 0;
  const form = { kind: "models", provider: "openai", model: "gpt-plain", thinking: "medium", providers: [], auth: {}, catalogModels: [] };
  globalThis.fetch = (async (url: string, init?: RequestInit) => {
    const body = init?.body ? JSON.parse(String(init.body)) : undefined;
    if (url === "/api/configuration/state") return Response.json({ transaction: null, maintenancePending: false });
    if (url === "/api/read/settings") {
      readCalls++;
      return Response.json({ checkedAt: Date.now(), columns: [], note: "", rows: [["模型", "openai/gpt-plain"], ["模型 · 凭据", authSource]] });
    }
    if (url === "/api/configuration/auth") return Response.json({ credentials: authSource.includes("auth.json") ? { openai: "api_key" } : {} });
    if (url.endsWith("/catalog")) {
      return Response.json({
        providers: [{ id: "openai", name: "OpenAI", apiKey: true, apiKeyLogin: true }],
        apis: ["openai-completions"],
        models: [{ provider: "openai", id: "gpt-plain", reasoning: false, thinking: ["off"] }],
      });
    }
    if (url.endsWith("/auth/start")) {
      authSource = "API 密钥（auth.json）";
      return Response.json({ status: "done", provider: "openai", authType: "api_key", label: "已保存", credentials: { openai: "api_key" } });
    }
    if (url.endsWith("/edit")) edits.push(body.patch);
    if (url === "/api/plans") return Response.json({ id: "plan-1", summary: ["应用"], expiresAt: Date.now() + 60000 });
    return Response.json({ id: "config-retry", revision: 0, validated: url.endsWith("/check"), summary: [], form: { ...form, auth: authSource.includes("auth.json") ? { openai: "api_key" } : {} } });
  }) as typeof fetch;
  try {
    await act(() => render(<ConfigurationForm kind="models" deploy={{ title: "3. 模型", onReady: () => {}, round }} onAuthMutated={() => { mutated++; }} />, root));
    button(root, "填写").click();
    await until(() => !!root.querySelector('[aria-label="模型 API 密钥"]') && root.textContent!.includes("目录未标注支持思考"));
    const keyInput = root.querySelector<HTMLInputElement>('[aria-label="模型 API 密钥"]')!;
    await act(() => { keyInput.value = "sk-first"; keyInput.dispatchEvent(new Event("input", { bubbles: true })); });
    button(root, "立即保存密钥").click();
    await until(() => mutated === 1);
    button(root, "保存草稿并校验").click();
    await until(() => edits.length === 1);
    expect(edits[0]).not.toHaveProperty("key");

    // Advance deploy round and reopen: built-in retry must not carry { mode: "set" }.
    round = 1;
    await act(() => render(<ConfigurationForm kind="models" deploy={{ title: "3. 模型", onReady: () => {}, round }} onAuthMutated={() => { mutated++; }} />, root));
    await until(() => !!button(root, "填写"));
    button(root, "填写").click();
    await until(() => !!button(root, "保存草稿并校验") && !root.querySelector("fieldset")!.disabled);
    button(root, "保存草稿并校验").click();
    await until(() => edits.length === 2);
    expect(edits[1]).not.toHaveProperty("key");

    // Standalone credentials panel works on SettingsPage without clicking 编辑配置.
    authSource = "环境变量或外部凭据";
    await act(() => render(<SettingsPage page="models" />, root));
    await until(() => root.textContent!.includes("服务商凭据（立即生效）") && !!root.querySelector('[aria-label="模型 API 密钥"]'));
    expect(root.querySelector("fieldset")).toBeNull();
    const beforeReads = readCalls;
    const standaloneKey = root.querySelector<HTMLInputElement>('[aria-label="模型 API 密钥"]')!;
    await act(() => { standaloneKey.value = "sk-direct"; standaloneKey.dispatchEvent(new Event("input", { bubbles: true })); });
    button(root, "立即保存密钥").click();
    await until(() => readCalls > beforeReads && root.textContent!.includes("API 密钥（auth.json）"));

    // Clearing numeric relay fields and custom model cost inputs writes undefined rather than 0.
    await act(() => render(<ConfigurationForm kind="relay" />, root));
    const relayDraft = { id: "config-r", revision: 0, validated: false, summary: [], form: { kind: "relay", enabled: true, maxMB: 100, expireHours: 4, cleanupGraceMinutes: 15 } };
    let relayPatch: Record<string, unknown> | undefined;
    globalThis.fetch = (async (url: string, init?: RequestInit) => {
      if (url.endsWith("/edit")) { relayPatch = JSON.parse(String(init?.body)).patch; return Response.json(relayDraft); }
      return Response.json(url.endsWith("/check") ? { ...relayDraft, validated: false } : relayDraft);
    }) as typeof fetch;
    button(root, "编辑配置").click();
    await until(() => root.querySelectorAll('input[type="number"]').length === 3);
    const numbers = [...root.querySelectorAll<HTMLInputElement>('input[type="number"]')];
    await act(() => {
      numbers[1]!.value = ""; numbers[1]!.dispatchEvent(new Event("input", { bubbles: true }));
      numbers[2]!.value = ""; numbers[2]!.dispatchEvent(new Event("input", { bubbles: true }));
    });
    button(root, "校验并预览应用").click();
    await until(() => !!relayPatch);
    expect(relayPatch!.expireHours).toBeUndefined();
    expect(relayPatch!.cleanupGraceMinutes).toBeUndefined();

    await act(() => render(null, root));
    const customDraft = { id: "config-c", revision: 0, validated: false, summary: [], form: { kind: "models", provider: "gw", model: "m1", thinking: "off",
      providers: [{ id: "gw", custom: true, api: "openai-completions", baseUrl: "https://gw.test/v1", hasKey: true, models: [{ id: "m1", cost: { input: 2 } }] }] } };
    let customPatch: any;
    globalThis.fetch = (async (url: string, init?: RequestInit) => {
      if (url.endsWith("/catalog")) return Response.json({ providers: [], apis: ["openai-completions"], models: [] });
      if (url.endsWith("/edit")) { customPatch = JSON.parse(String(init?.body)).patch; return Response.json(customDraft); }
      return Response.json(url.endsWith("/check") ? { ...customDraft, validated: false } : customDraft);
    }) as typeof fetch;
    await act(() => render(<ConfigurationForm kind="models" />, root));
    button(root, "编辑配置").click();
    await until(() => !!root.querySelector('[aria-label="输入单价"]'));
    const costInput = root.querySelector<HTMLInputElement>('[aria-label="输入单价"]')!;
    expect(costInput.value).toBe("2");
    await act(() => { costInput.value = ""; costInput.dispatchEvent(new Event("input", { bubbles: true })); });
    button(root, "校验并预览应用").click();
    await until(() => !!customPatch);
    expect(customPatch.model.cost).toBeUndefined();
  } finally { await act(() => render(null, root)); root.remove(); globalThis.fetch = previous; }
});

test("ProviderAuthControl：切换服务商忽略旧保存结果，提示提交失败留在弹窗内，启动中取消会补发 cancel，支持非硬编码向导与无 credentials 的 done 帧", async () => {
  const previous = globalThis.fetch, root = document.createElement("div"); document.body.append(root);
  const saveDeferred = Promise.withResolvers<Response>(), startDeferred = Promise.withResolvers<Response>();
  const changed: unknown[] = [], responds: any[] = [];
  let pushSse = (_frame: Record<string, unknown>) => {}, closeSse = () => {}, respondFail = true;
  const encoder = new TextEncoder();
  let startCount = 0;
  globalThis.fetch = (async (url: string, init?: RequestInit) => {
    const body = init?.body ? JSON.parse(String(init.body)) : undefined;
    if (url.endsWith("/auth/start") && body?.key) return saveDeferred.promise;
    if (url.endsWith("/auth/start")) {
      startCount++;
      if (startCount === 1) return startDeferred.promise;
      return Response.json({ status: "pending", id: "auth-" + "2".repeat(32) });
    }
    if (url.includes("/events")) {
      return new Response(new ReadableStream<Uint8Array>({
        start(controller) {
          pushSse = frame => controller.enqueue(encoder.encode(`event: auth\ndata: ${JSON.stringify(frame)}\n\n`));
          closeSse = () => controller.close();
          pushSse({ type: "event", event: { type: "device_code", userCode: "ABCD-1234", verificationUri: "https://verify.example.invalid/" } });
          pushSse({ type: "prompt", id: 7, prompt: { type: "text", message: "Account ID" } });
        },
      }), { headers: { "Content-Type": "text/event-stream; charset=utf-8" } });
    }
    if (url.endsWith("/auth/respond")) {
      responds.push(body);
      if (body.cancel) return Response.json({ ok: true });
      if (respondFail) return Response.json({ error: "验证码格式不对" }, { status: 400 });
      pushSse({ type: "done", provider: "cloudflare-ai-gateway", authType: "api_key", label: "配置完成" });
      closeSse();
      return Response.json({ ok: true });
    }
    return Response.json({});
  }) as typeof fetch;
  try {
    const cfMeta = { id: "cloudflare-ai-gateway", name: "Cloudflare AI Gateway", apiKey: true, apiKeyLogin: true };
    await act(() => render(<ProviderAuthControl providerId="openai" legacyModelsKey={false} onChanged={value => changed.push(value)} />, root));
    const input = root.querySelector<HTMLInputElement>('[aria-label="模型 API 密钥"]')!;
    await act(() => { input.value = "sk-old"; input.dispatchEvent(new Event("input", { bubbles: true })); });
    button(root, "立即保存密钥").click();
    await act(() => render(<ProviderAuthControl providerId="cloudflare-ai-gateway" meta={cfMeta} legacyModelsKey={false} onChanged={value => changed.push(value)} />, root));
    saveDeferred.resolve(Response.json({ status: "done", credentials: { openai: "api_key" }, label: "ok" }));
    await act(async () => { await saveDeferred.promise; await Promise.resolve(); });
    expect(changed).toEqual([]);
    expect(button(root, "官方向导")).toBeDefined();

    // Cancelling while /auth/start is in flight sends cancel once the login id resolves.
    button(root, "官方向导").click();
    await until(() => !!button(root, "取消登录"));
    button(root, "取消登录").click();
    startDeferred.resolve(Response.json({ status: "pending", id: "auth-" + "9".repeat(32) }));
    await until(() => responds.some(item => item.id === "auth-" + "9".repeat(32) && item.cancel === true));

    // Device code link is a native anchor; prompt error stays inline; done without credentials does not call onChanged(undefined).
    button(root, "官方向导").click();
    await until(() => !!root.querySelector<HTMLInputElement>("#auth-prompt-7"));
    expect(root.querySelector('a.btn.primary[href="https://verify.example.invalid/"][target="_blank"][rel="noopener noreferrer"]')).not.toBeNull();
    const promptInput = root.querySelector<HTMLInputElement>("#auth-prompt-7")!;
    await until(() => document.activeElement === promptInput);
    await act(() => { promptInput.value = "bad"; promptInput.dispatchEvent(new Event("input", { bubbles: true })); });
    button(root, "提交").click();
    await until(() => root.textContent!.includes("验证码格式不对"));
    expect(root.querySelector("#auth-prompt-7")).not.toBeNull();

    respondFail = false;
    await act(() => { promptInput.value = "good-id"; promptInput.dispatchEvent(new Event("input", { bubbles: true })); });
    button(root, "提交").click();
    await until(() => root.textContent!.includes("配置完成"));
    expect(changed).toEqual([]);
  } finally {
    saveDeferred.resolve(Response.json({}));
    startDeferred.resolve(Response.json({}));
    await act(() => render(null, root)); root.remove(); globalThis.fetch = previous;
  }
});

test("仅支持 OAuth 且目录省略 apiKey 字段的服务商默认进入账号登录并不显示 API 密钥表单", async () => {
  const root = document.createElement("div"); document.body.append(root);
  try {
    await act(() => render(
      <ProviderAuthControl
        providerId="openai-codex"
        meta={{ id: "openai-codex", name: "ChatGPT / Codex", oauth: { name: "ChatGPT", loginLabel: "登录 ChatGPT" } }}
        legacyModelsKey={false}
        onChanged={() => {}}
      />,
      root,
    ));
    expect(root.textContent).toContain("登录 ChatGPT");
    expect(root.querySelector('input[type="password"]')).toBeNull();
  } finally {
    await act(() => render(null, root)); root.remove();
  }
});

test("ProviderAuthControl：事件流提前断开会主动取消旧登录，且 text 提示允许留空提交而 secret 仍须非空", async () => {
  const previous = globalThis.fetch, root = document.createElement("div"); document.body.append(root);
  const responds: any[] = [];
  const encoder = new TextEncoder();
  let startCount = 0;
  let pushSse = (_frame: Record<string, unknown>) => {}, closeSse = () => {};
  globalThis.fetch = (async (url: string, init?: RequestInit) => {
    const body = init?.body ? JSON.parse(String(init.body)) : undefined;
    if (url.endsWith("/auth/start")) {
      startCount++;
      return Response.json({ status: "pending", id: `auth-${String(startCount).repeat(32)}` });
    }
    if (url.includes("/events")) {
      return new Response(new ReadableStream<Uint8Array>({
        start(controller) {
          pushSse = frame => controller.enqueue(encoder.encode(`event: auth\ndata: ${JSON.stringify(frame)}\n\n`));
          closeSse = () => controller.close();
          if (startCount === 1) {
            pushSse({ type: "event", event: { type: "progress", message: "等待授权" } });
            controller.close();
          } else {
            pushSse({ type: "prompt", id: 1, prompt: { type: "text", message: "Leave empty to continue" } });
          }
        },
      }), { headers: { "Content-Type": "text/event-stream; charset=utf-8" } });
    }
    if (url.endsWith("/auth/respond")) {
      responds.push(body);
      if (body.promptId === 1) {
        pushSse({ type: "prompt", id: 2, prompt: { type: "secret", message: "Enter token" } });
      } else if (body.promptId === 2) {
        pushSse({ type: "done", provider: "amazon-bedrock", authType: "api_key", label: "已保存凭据" });
        closeSse();
      }
      return Response.json({ ok: true });
    }
    return Response.json({});
  }) as typeof fetch;
  try {
    const meta = { id: "amazon-bedrock", name: "Amazon Bedrock", apiKey: true, apiKeyLogin: true };
    await act(() => render(<ProviderAuthControl providerId="amazon-bedrock" meta={meta} legacyModelsKey={false} onChanged={() => {}} />, root));

    // 1. Premature SSE EOF actively cancels the abandoned login ID on the server.
    button(root, "官方向导").click();
    await until(() => root.textContent!.includes("登录连接提前结束"));
    await until(() => responds.some(item => item.id === `auth-${"1".repeat(32)}` && item.cancel === true));
    button(root, "关闭").click();
    await until(() => !root.querySelector('[role="dialog"]'));

    // 2. Empty submission is allowed for text prompts, while secret prompts keep the submit button disabled when empty.
    button(root, "官方向导").click();
    await until(() => !!root.querySelector<HTMLInputElement>("#auth-prompt-1"));
    const submitText = button(root, "提交") as HTMLButtonElement;
    expect(submitText.disabled).toBe(false);
    submitText.click();
    await until(() => !!root.querySelector<HTMLInputElement>("#auth-prompt-2"));
    expect(responds.find(item => item.promptId === 1)).toEqual({ id: `auth-${"2".repeat(32)}`, promptId: 1, value: "" });

    const submitSecret = button(root, "提交") as HTMLButtonElement;
    expect(submitSecret.disabled).toBe(true);
    const secretInput = root.querySelector<HTMLInputElement>("#auth-prompt-2")!;
    await act(() => { secretInput.value = "tok-1"; secretInput.dispatchEvent(new Event("input", { bubbles: true })); });
    expect((button(root, "提交") as HTMLButtonElement).disabled).toBe(false);
    button(root, "提交").click();
    await until(() => root.textContent!.includes("已保存凭据"));
  } finally {
    await act(() => render(null, root)); root.remove(); globalThis.fetch = previous;
  }
});
