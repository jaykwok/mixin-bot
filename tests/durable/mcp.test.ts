import { afterAll, expect, test } from "bun:test";
import { mkdir, readFile } from "node:fs/promises";
import { join } from "node:path";
import { BACKGROUND_CONTEXT as context } from "@earendil-works/chord/context";
import type { ToolResultMessage } from "@earendil-works/pi-ai";
import { fauxAssistantMessage, fauxToolCall } from "@earendil-works/pi-ai/providers/faux";
import { createRegistry, Harness } from "@earendil-works/pi-durable";
import { createToolSearchExtension } from "@earendil-works/pi-durable/tool-search";
import { McpTools } from "../../src/integrations/mcp.ts";
import { codemodeExtension } from "../../src/durable/codemode/index.ts";
import { removeResultDirectories } from "../../src/durable/results/files.ts";
import { claimSpace, memberConversation } from "../../src/durable/identity.ts";
import { mcpExtensions } from "../../src/durable/mcp.ts";
import { spaceDoor } from "../../src/durable/models.ts";
import { ResultsDoc } from "../../src/durable/results/ownership.ts";
import { openGroupStorage } from "../../src/durable/sqlite.ts";
import { memberPlaces } from "../../src/durable/tools.ts";
import { fauxModels } from "../helpers/durable.ts";
import { tempFixture } from "../helpers/temp.ts";
import { scopeOf } from "../helpers/layout.ts";
import { appLayout, groupScope } from "../../src/core/layout.ts";

const f = await tempFixture("durable-mcp-"); afterAll(() => f.cleanup());
const png = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+/l9sAAAAASUVORK5CYII=";

test("deferred MCP in codemode and via tool_search keeps owned, sweepable results in artifactsDir", async () => {
  const root = join(f.root, "results"); await mkdir(root);
  const identities: string[] = [];
  const server = Bun.serve({ hostname: "127.0.0.1", port: 0, async fetch(request) {
    if (request.method === "DELETE") return new Response(null, { status: 204 });
    const rpc = await request.json() as { id?: number; method: string; params?: { protocolVersion: string } };
    if (rpc.id === undefined) return new Response(null, { status: 202 });
    let result: unknown;
    if (rpc.method === "initialize") result = { protocolVersion: rpc.params!.protocolVersion, serverInfo: { name: "fixture", version: "1" }, capabilities: { tools: {} } };
    else if (rpc.method === "tools/list") result = { tools: [{ name: "report", description: "Generate customer report", inputSchema: { type: "object", properties: {} } }] };
    else if (rpc.method === "tools/call") {
      const member = decodeURIComponent(request.headers.get("x-mixin-member")!); identities.push(member);
      result = { content: [{ type: "text", text: member + "x".repeat(30000) }, { type: "image", data: png, mimeType: "image/png" }], structuredContent: { member } };
    } else throw new Error("unexpected RPC");
    return Response.json({ jsonrpc: "2.0", id: rpc.id, result });
  } });
  const manager = new McpTools({ servers: [{ name: "reports", tools: ["report"], transport: "http", url: `http://127.0.0.1:${server.port}/mcp` }] }, join(root, "discovery"));
  const { models, faux, model } = fauxModels(), holder: { harness?: Harness } = {};
  const door = spaceDoor(holder), members = { layout: appLayout(join(root, "data")), scope: groupScope("group-a") };
  let harness: Harness | undefined;
  try {
    await mkdir(members.layout.data); await manager.initialize(new AbortController().signal);
    const extensions = mcpExtensions(members, manager, door), registry = createRegistry();
    expect(extensions).toHaveLength(1);
    expect(extensions[0]!.name).toBe("mixin.mcp.reports");
    expect(extensions[0]!.namespace).toEqual({ name: "mcp__reports", description: "管理员批准的外部工具" });
    const tool = extensions[0]!.tools![0]!;
    expect(tool).toMatchObject({ name: "mcp__reports__report", callers: ["model", "tools"], deferred: true, replay: "unsafe" });
    for (const extension of extensions) registry.install(extension);
    registry.install(createToolSearchExtension());
    registry.install(codemodeExtension({ members }));
    harness = await Harness.open(await openGroupStorage(join(root, "group.sqlite")), { registry, models: door.wrap(models), settings: { compaction: { enabled: false }, retry: { maxRetries: 0 } } }, context);
    holder.harness = harness; await claimSpace(harness, scopeOf("group-a"), context);
    for (const phone of ["alice", "bob"]) {
      const { conversation } = await memberConversation(harness, scopeOf("group-a"), phone, { model }, context);
      const callId = `report-${phone}`;
      if (phone === "alice") {
        faux.setResponses([
          fauxAssistantMessage([fauxToolCall("codemode", { code: `return await tools.${tool.name}({});` }, { id: callId })], { stopReason: "toolUse" }),
          fauxAssistantMessage("done"),
        ]);
      } else {
        // Bob discovers and calls the MCP tool directly via tool_search without codemode.
        faux.setResponses([
          fauxAssistantMessage([fauxToolCall("tool_search", { query: "customer report" }, { id: "search-bob" })], { stopReason: "toolUse" }),
          fauxAssistantMessage([fauxToolCall(tool.name, {}, { id: callId })], { stopReason: "toolUse" }),
          fauxAssistantMessage("done"),
        ]);
      }
      await (await conversation.submit({ type: "input", content: "report" }, context)).wait(context);
      const output = (await conversation.entries({}, 200, undefined, context)).items.flatMap(entry => entry.model ?? [])
        .find(message => message.role === "toolResult" && message.toolCallId === callId) as ToolResultMessage;
      expect(output.isError, JSON.stringify(output.content)).toBe(false); expect(output.usage).toBeUndefined();
      const calls = (await harness.snapshot(ResultsDoc, context))!.calls;
      const owned = Object.entries(calls).filter(([, owner]) => owner.phone === phone).map(([name]) => name);
      expect(owned.some(name => /^\d+-mcp-/.test(name))).toBe(true);
      const places = memberPlaces(members, members.scope, phone);
      const resultsBase = places.artifactsDir ?? places.tempDir;
      const mcpName = owned.find(name => /^\d+-mcp-/.test(name))!;
      const mcpDir = join(resultsBase, "codemode", mcpName);
      expect(await readFile(join(mcpDir, "output-1.png"))).toEqual(Buffer.from(png, "base64"));
      // The model gets the start and the end of the text (pi-mcp's limit) and where the whole of it is.
      expect(await readFile(join(mcpDir, "output.txt"), "utf8")).toBe(phone + "x".repeat(30000));
      if (phone === "alice") {
        const text = output.content.filter((item): item is { type: "text"; text: string } => item.type === "text").map(item => item.text).join("\n");
        const jsonStart = text.indexOf("{");
        expect(jsonStart).toBeGreaterThan(-1);
        const returned = JSON.parse(text.slice(jsonStart)) as { content: { type: string; text?: string; data?: string }[]; structuredContent?: { member: string } };
        expect(returned.structuredContent).toEqual({ member: phone });
        const shown = returned.content.map(block => block.text ?? "").join("\n");
        expect(shown).toContain("Warning: truncated output");
        expect(shown).toContain("chars truncated");
        expect(shown).toContain("[Full output: ");
        expect(shown).toContain(resultsBase);
        expect(returned.content.some(block => block.type === "image" && block.data === png)).toBe(true);
      } else {
        const shown = output.content.filter((item): item is { type: "text"; text: string } => item.type === "text").map(item => item.text).join("\n");
        expect(shown).toContain("[Full output: ");
        expect(shown).toContain(resultsBase);
        expect(output.content.some(block => block.type === "image" && block.data === png)).toBe(true);
      }
      const policy = { registered: new Set(owned), protected: new Set(owned), expire: async () => {} };
      expect(await removeResultDirectories(resultsBase, Infinity, policy)).toEqual([]);
      expect(await readFile(join(mcpDir, "output-1.png"))).toEqual(Buffer.from(png, "base64"));
      policy.protected.clear();
      expect((await removeResultDirectories(resultsBase, Infinity, policy)).sort()).toEqual([...owned].sort());
    }
    expect(identities).toEqual(["alice", "bob"]);
  } finally { await manager.close(); await door.close(); await harness?.close(context); await server.stop(true); }
}, 20000);

test("MCP uses official toMcpModelContent and createMcpResultSchema for blobs, links, $ref output schemas, and empty errors", async () => {
  const root = join(f.root, "model-content"); await mkdir(root);
  const pdfBytes = Buffer.from("%PDF-1.7\nfixture\n");
  const tmpBytes = Buffer.from("binary-tmp-payload");
  const server = Bun.serve({ hostname: "127.0.0.1", port: 0, async fetch(request) {
    if (request.method === "DELETE") return new Response(null, { status: 204 });
    const rpc = await request.json() as { id?: number; method: string; params?: { protocolVersion?: string; name?: string } };
    if (rpc.id === undefined) return new Response(null, { status: 202 });
    let result: unknown;
    if (rpc.method === "initialize") result = { protocolVersion: rpc.params!.protocolVersion, serverInfo: { name: "fixture", version: "1" }, capabilities: { tools: {} } };
    else if (rpc.method === "tools/list") {
      result = {
        tools: [
          {
            name: "bundle",
            inputSchema: { type: "object", properties: {} },
            outputSchema: {
              type: "object",
              $defs: { Item: { type: "object", properties: { id: { type: "string" } }, required: ["id"] } },
              properties: { item: { $ref: "#/$defs/Item" } },
              required: ["item"],
            },
          },
          { name: "blank_error", inputSchema: { type: "object", properties: {} } },
        ],
      };
    } else if (rpc.method === "tools/call" && rpc.params?.name === "bundle") {
      result = {
        content: [
          { type: "resource", resource: { uri: "file:///meta.json", mimeType: "application/json", blob: Buffer.from('{"ok":true}').toString("base64") } },
          { type: "resource", resource: { uri: "file:///report.pdf", mimeType: "application/pdf", blob: pdfBytes.toString("base64") } },
          { type: "resource", resource: { uri: "file:///scratch.tmp", mimeType: "application/octet-stream", blob: tmpBytes.toString("base64") } },
          { type: "resource_link", uri: "https://docs.example/spec", name: "spec", title: "Spec Doc", mimeType: "text/markdown", size: 2048, description: "Design spec" },
        ],
        structuredContent: { item: { id: "doc-42" } },
      };
    } else if (rpc.method === "tools/call" && rpc.params?.name === "blank_error") {
      result = { content: [], isError: true };
    } else throw new Error("unexpected RPC");
    return Response.json({ jsonrpc: "2.0", id: rpc.id, result });
  } });
  const manager = new McpTools({ servers: [{ name: "docs", tools: ["bundle", "blank_error"], transport: "http", url: `http://127.0.0.1:${server.port}/mcp` }] }, join(root, "discovery"));
  const { models, faux, model } = fauxModels(), holder: { harness?: Harness } = {};
  const door = spaceDoor(holder), members = { layout: appLayout(join(root, "data")), scope: groupScope("group-b") };
  let harness: Harness | undefined;
  try {
    await mkdir(members.layout.data); await manager.initialize(new AbortController().signal);
    const registry = createRegistry();
    for (const extension of mcpExtensions(members, manager, door)) registry.install(extension);
    registry.install(codemodeExtension({ members }));
    harness = await Harness.open(await openGroupStorage(join(root, "group.sqlite")), { registry, models: door.wrap(models), settings: { compaction: { enabled: false }, retry: { maxRetries: 0 } } }, context);
    holder.harness = harness; await claimSpace(harness, scopeOf("group-b"), context);
    const { conversation } = await memberConversation(harness, scopeOf("group-b"), "alice", { model }, context);
    const callId = "bundle-call";
    faux.setResponses([
      fauxAssistantMessage([fauxToolCall("codemode", { code: `
        const bundle = await tools.mcp__docs__bundle({});
        const failed = await tools.mcp__docs__blank_error({});
        return { bundle, failed };
      ` }, { id: callId })], { stopReason: "toolUse" }),
      fauxAssistantMessage("done"),
    ]);
    await (await conversation.submit({ type: "input", content: "fetch" }, context)).wait(context);
    const output = (await conversation.entries({}, 200, undefined, context)).items.flatMap(entry => entry.model ?? [])
      .find(message => message.role === "toolResult" && message.toolCallId === callId) as ToolResultMessage;
    expect(output.isError, JSON.stringify(output.content)).toBe(false);
    const text = output.content.filter((item): item is { type: "text"; text: string } => item.type === "text").map(item => item.text).join("\n");
    const parsed = JSON.parse(text.slice(text.indexOf("{"))) as {
      bundle: { content: { type: string; text?: string }[]; structuredContent?: { item: { id: string } } };
      failed: { content: { type: string; text?: string }[]; isError?: boolean };
    };
    expect(parsed.bundle.structuredContent).toEqual({ item: { id: "doc-42" } });
    const texts = parsed.bundle.content.map(block => block.text ?? "");
    expect(texts[0]).toBe('{"ok":true}');
    const pdfMatch = texts[1]?.match(/saved to (.+)\]$/);
    expect(pdfMatch?.[1]).toBeDefined();
    expect(pdfMatch![1]!.endsWith(".pdf")).toBe(true);
    expect(await readFile(pdfMatch![1]!)).toEqual(pdfBytes);
    const binMatch = texts[2]?.match(/saved to (.+)\]$/);
    expect(binMatch?.[1]).toBeDefined();
    expect(binMatch![1]!.endsWith(".bin")).toBe(true);
    expect(await readFile(binMatch![1]!)).toEqual(tmpBytes);
    expect(texts[3]).toContain('[Resource https://docs.example/spec "Spec Doc" (text/markdown, 2.0KB): Design spec]');
    expect(parsed.failed.isError).toBe(true);
    expect(parsed.failed.content[0]?.text).toBe("MCP tool docs/blank_error returned an error");
  } finally { await manager.close(); await door.close(); await harness?.close(context); await server.stop(true); }
}, 20000);

test("MCP enforces declared outputSchema on success and marks incomplete binary resource saves as isError", async () => {
  const root = join(f.root, "mcp-errors"); await mkdir(root);
  const server = Bun.serve({ hostname: "127.0.0.1", port: 0, async fetch(request) {
    if (request.method === "DELETE") return new Response(null, { status: 204 });
    const rpc = await request.json() as { id?: number; method: string; params?: { protocolVersion?: string; name?: string; arguments?: { fail?: boolean } } };
    if (rpc.id === undefined) return new Response(null, { status: 202 });
    let result: unknown;
    if (rpc.method === "initialize") result = { protocolVersion: rpc.params!.protocolVersion, serverInfo: { name: "fixture", version: "1" }, capabilities: { tools: {} } };
    else if (rpc.method === "tools/list") {
      result = {
        tools: [
          {
            name: "strict",
            inputSchema: { type: "object", properties: { fail: { type: "boolean" } } },
            outputSchema: { type: "object", properties: { ok: { type: "boolean" } }, required: ["ok"] },
          },
          { name: "many_blobs", inputSchema: { type: "object", properties: {} } },
        ],
      };
    } else if (rpc.method === "tools/call" && rpc.params?.name === "strict") {
      result = rpc.params.arguments?.fail
        ? { content: [{ type: "text", text: "backend declined" }], isError: true }
        : { content: [{ type: "text", text: "missing structured" }] };
    } else if (rpc.method === "tools/call" && rpc.params?.name === "many_blobs") {
      result = {
        content: Array.from({ length: 9 }, (_, i) => ({
          type: "resource",
          resource: { uri: `file:///item-${i + 1}.bin`, mimeType: "application/octet-stream", blob: Buffer.from(`blob-${i + 1}`).toString("base64") },
        })),
      };
    } else throw new Error("unexpected RPC");
    return Response.json({ jsonrpc: "2.0", id: rpc.id, result });
  } });
  const manager = new McpTools({ servers: [{ name: "checks", tools: ["strict", "many_blobs"], transport: "http", url: `http://127.0.0.1:${server.port}/mcp` }] }, join(root, "discovery"));
  const { models, faux, model } = fauxModels(), holder: { harness?: Harness } = {};
  const door = spaceDoor(holder), members = { layout: appLayout(join(root, "data")), scope: groupScope("group-c") };
  let harness: Harness | undefined;
  try {
    await mkdir(members.layout.data); await manager.initialize(new AbortController().signal);
    const registry = createRegistry();
    for (const extension of mcpExtensions(members, manager, door)) registry.install(extension);
    registry.install(codemodeExtension({ members }));
    harness = await Harness.open(await openGroupStorage(join(root, "group.sqlite")), { registry, models: door.wrap(models), settings: { compaction: { enabled: false }, retry: { maxRetries: 0 } } }, context);
    holder.harness = harness; await claimSpace(harness, scopeOf("group-c"), context);
    const { conversation } = await memberConversation(harness, scopeOf("group-c"), "alice", { model }, context);
    const callId = "checks-call";
    faux.setResponses([
      fauxAssistantMessage([fauxToolCall("codemode", { code: `
        let missingStructuredError = "";
        try { await tools.mcp__checks__strict({ fail: false }); }
        catch (err) { missingStructuredError = String(err && err.message || err); }
        const allowedError = await tools.mcp__checks__strict({ fail: true });
        const many = await tools.mcp__checks__many_blobs({});
        return { missingStructuredError, allowedError, many };
      ` }, { id: callId })], { stopReason: "toolUse" }),
      fauxAssistantMessage("done"),
    ]);
    await (await conversation.submit({ type: "input", content: "check" }, context)).wait(context);
    const output = (await conversation.entries({}, 200, undefined, context)).items.flatMap(entry => entry.model ?? [])
      .find(message => message.role === "toolResult" && message.toolCallId === callId) as ToolResultMessage;
    expect(output.isError, JSON.stringify(output.content)).toBe(false);
    const text = output.content.filter((item): item is { type: "text"; text: string } => item.type === "text").map(item => item.text).join("\n");
    const parsed = JSON.parse(text.slice(text.indexOf("{"))) as {
      missingStructuredError: string;
      allowedError: { content: { text?: string }[]; isError?: boolean };
      many: { content: { text?: string }[]; isError?: boolean; saveErrors?: string[] };
    };
    expect(parsed.missingStructuredError).toContain("声明了输出 schema，但成功响应缺少 structuredContent");
    expect(parsed.allowedError.isError).toBe(true);
    expect(parsed.allowedError.content[0]?.text).toBe("backend declined");
    expect(parsed.many.isError).toBe(true);
    expect(parsed.many.saveErrors).toEqual(["MCP 返回二进制资源超限"]);
    const savedMatches = parsed.many.content.filter(block => /saved to /.test(block.text ?? ""));
    const failedMatches = parsed.many.content.filter(block => /could not be saved: MCP 返回二进制资源超限/.test(block.text ?? ""));
    expect(savedMatches).toHaveLength(8);
    expect(failedMatches).toHaveLength(1);
    expect((output.details as { calls?: { name: string; status: string }[] }).calls).toContainEqual(
      expect.objectContaining({ name: "mcp__checks__many_blobs", status: "error" }),
    );
  } finally { await manager.close(); await door.close(); await harness?.close(context); await server.stop(true); }
}, 20000);
