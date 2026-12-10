// The group registry (src/durable/registry.ts): the system prompt's pieces, the tool catalogue, progressive disclosure via tool_search,
// what scripts may call, module selection, and the send and document tools run for the calling member.
// Faux models and a recording outbound; no network, no Python.
import { afterAll, describe, expect, test } from "bun:test";
import { mkdir, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { deflateSync } from "node:zlib";
import { BACKGROUND_CONTEXT as context } from "@earendil-works/chord/context";
import {
  createModels, fauxAssistantMessage, fauxProvider, fauxToolCall, getCurrentSystemPrompt,
  type Message,
} from "@earendil-works/pi-ai";
import { getCurrentTools } from "@earendil-works/pi-ai/utils/transcript";
import type { Conversation, Extension } from "@earendil-works/pi-durable";
import { type AgentModuleDefinition, loadModuleDefinitions } from "../../src/agent/modules.ts";
import { buildChatContext } from "../../src/agent/prompt.ts";
import { recordingOutbound } from "../helpers/recording-outbound.ts";
import { memberConversation } from "../../src/durable/identity.ts";
import { InboxDoc } from "../../src/durable/inbox.ts";
import { recordsOf } from "../../src/durable/records.ts";
import { spaceExtensions } from "../../src/durable/registry.ts";
import { memberPlaces } from "../../src/durable/tools.ts";
import type { McpTools } from "../../src/integrations/mcp.ts";
import type { RelayConfig } from "../../src/integrations/relay.ts";
import { spaceDoor } from "../../src/durable/models.ts";
import { type GroupHarness, openGroupHarness } from "../helpers/durable.ts";
import { tempFixture } from "../helpers/temp.ts";
import { scopeOf } from "../helpers/layout.ts";
import { appLayout, groupScope } from "../../src/core/layout.ts";

const fixture = await tempFixture("durable-registry-");
afterAll(() => fixture.cleanup());
const GROUP = "group-a";
const ALICE = "+8613800000001";
const BOB = "+8613800000002";
const RELAY: RelayConfig = {
  provider: "s3", endpoint: "https://s3.example.test", region: "test-region", bucket: "test-bucket",
  accessKeyId: "bot", secretAccessKey: "secret", prefix: "relay/", forcePathStyle: false,
  maxMB: 2048, expireHours: 2, cleanupGraceMinutes: 30,
};

const [documentWork] = await loadModuleDefinitions({ documentWorkEnabled: true }) as [AgentModuleDefinition];
let counter = 0;

type Group = {
  opened: GroupHarness;
  faux: ReturnType<typeof fauxProvider>;
  model: { provider: string; modelId: string };
  root: string;
  extensions: Extension[];
  out: ReturnType<typeof recordingOutbound>;
};

async function openGroup(options: { modules?: readonly AgentModuleDefinition[]; relay?: RelayConfig | null; mcp?: McpTools } = {}): Promise<Group> {
  const n = ++counter;
  const faux = fauxProvider({ tokenSize: { min: 50, max: 50 } });
  const models = createModels();
  models.setProvider(faux.provider);
  const model = faux.getModel();
  const root = join(fixture.root, `群数据-${n}`);
  const out = recordingOutbound();
  const holder: { harness?: GroupHarness["harness"] } = {};
  const door = spaceDoor(holder);
  const extensions = spaceExtensions({
    layout: appLayout(root),
    scope: groupScope(GROUP),
    modules: options.modules ?? [documentWork],
    relay: options.relay ?? null,
    outbound: out.outbound,
    ...(options.mcp ? { mcp: { manager: options.mcp, door } } : {}),
  });
  const opened = await openGroupHarness(join(fixture.root, `db-${n}.sqlite`), models, {
    group: GROUP, extensions, settings: { retry: { baseDelayMs: 5, maxAgentDelayMs: 20 } },
  });
  holder.harness = opened.harness;
  const origClose = opened.close.bind(opened);
  opened.close = async () => { await door.close(); await origClose(); };
  return { opened, faux, model: { provider: model.provider, modelId: model.id }, root, extensions, out };
}

async function member(group: Group, phone = ALICE): Promise<Conversation> {
  return (await memberConversation(group.opened.harness, scopeOf(GROUP), phone, { model: group.model }, context)).conversation;
}

/** Put a started request with its run record at the head of the member's inbox, as the service's worker would. */
async function activate(group: Group, conversation: Conversation, phone: string): Promise<string> {
  const { reply } = group.out.message(GROUP, phone, "发文件");
  const requestId = `msg:${crypto.randomUUID()}`, now = Date.now();
  await group.opened.harness.commit(async tx => {
    (await tx.doc(InboxDoc, conversation.id)).items = [{ requestId, content: "发文件", receivedAt: now, startedAt: now }];
    (await recordsOf(tx, phone)).requests[requestId] = { requestId, reply, createdAt: now, notes: [], deliverables: [], files: [], events: {} };
  }, context);
  return reply.msgUid;
}

/** `prompt` without the official codemode section (pi-durable/codemode), which `section` holds. */
type Seen = { prompt: string; section: string; tools: string[]; descriptions: Record<string, string> };
const seen = (messages: readonly Message[]): Seen => {
  const tools = getCurrentTools(messages as Message[]);
  const full = getCurrentSystemPrompt(messages as Message[]) ?? "", at = full.indexOf("\n\n<codemode>\n");
  return {
    prompt: at < 0 ? full : full.slice(0, at), section: at < 0 ? "" : full.slice(at + 2),
    tools: tools.map((tool) => tool.name),
    descriptions: Object.fromEntries(tools.map((tool) => [tool.name, tool.description])),
  };
};

/** One answered turn; what the model saw. */
async function turn(group: Group, conversation: Conversation, content = "你好"): Promise<Seen> {
  let request: Seen | undefined;
  group.faux.setResponses([(transcript) => { request = seen(transcript.messages); return fauxAssistantMessage("好的"); }]);
  await (await conversation.submit({ type: "input", content }, context)).wait(context);
  if (request === undefined) throw new Error("no request");
  return request;
}

type ToolTurn = { text: string; isError: boolean; nextSeen?: Seen };
/** The model calls `name` once, then answers; the call's result and what the follow-up turn saw. */
async function call(group: Group, conversation: Conversation, name: string, args: Record<string, unknown>): Promise<ToolTurn> {
  const id = `call-${++counter}`;
  let result: ToolTurn | undefined;
  group.faux.setResponses([
    fauxAssistantMessage([fauxToolCall(name, args as never, { id })], { stopReason: "toolUse" }),
    (transcript) => {
      const message = transcript.messages.findLast((each) => each.role === "toolResult" && each.toolCallId === id);
      if (message?.role === "toolResult") {
        result = {
          text: message.content.map((item) => item.type === "text" ? item.text : "").join(""),
          isError: message.isError,
          nextSeen: seen(transcript.messages),
        };
      }
      return fauxAssistantMessage("好的");
    },
  ]);
  await (await conversation.submit({ type: "input", content: `调用 ${name}` }, context)).wait(context);
  if (result === undefined) throw new Error(`no result for ${name}`);
  return result;
}

describe("Durable group registry", () => {
  for (const [label, modules, relay] of [
    ["document module on, no relay", [documentWork], null],
    ["document module off, relay configured", [], RELAY],
  ] as const) {
    test(`the system prompt is the project prompt, the module's skills and the workspace (${label})`, async () => {
      const group = await openGroup({ modules, relay });
      try {
        expect(group.extensions.map(e => e.name)).toContain("mixin.compaction");
        expect(group.extensions.map(e => e.name)).toContain("tool-search");
        const durable = await turn(group, await member(group));
        expect(durable.prompt.startsWith(buildChatContext({ relayEnabled: relay !== null, ...(modules.length ? { modulePrompt: documentWork.prompt } : {}) }))).toBe(true);
        expect(durable.prompt.includes("<skills>")).toBe(modules.length > 0);
        expect(durable.prompt.endsWith(`<cwd>\n${resolve(appLayout(group.root).workspace).replace(/\\/g, "/")}\n</cwd>`)).toBe(true);
        expect(durable.prompt).not.toContain("Guidelines:");
        expect(durable.prompt).not.toContain("expert coding assistant");
        // The Durable engine appends the official codemode section: non-text return shapes for offered tools + declared namespaces, never send tools.
        expect(durable.section.startsWith("<codemode>\n")).toBe(true); expect(durable.section.endsWith("</codemode>")).toBe(true);
        expect(durable.section).toContain("`tools.read()`"); expect(durable.section).not.toContain("### `read`");
        expect(durable.section).not.toContain("send_file");
        expect(durable.section.includes("- document_work:")).toBe(modules.length > 0);
        // Deferred document_* tools are discovered on demand, not inlined upfront.
        expect(durable.section).not.toContain("### `document_inspect`");
      } finally { await group.opened.close(); }
    });
  }

  test("declares eager tools in registry order with tool_search; deferred document_* and MCP tools load via tool_search", async () => {
    const fakeMcp = {
      catalogue: [{
        server: { name: "crm", description: "客户系统" },
        tool: { name: "lookup_customer", description: "Query CRM customer pricing record", inputSchema: { type: "object", properties: { name: { type: "string" } } } },
      }],
      serverInstructions: () => undefined,
      call: async (_entry: unknown, _caller: unknown, args: Record<string, unknown>) => ({
        content: [{ type: "text" as const, text: `CRM:${String(args.name ?? "")}` }],
      }),
    } as unknown as McpTools;
    const group = await openGroup({ mcp: fakeMcp });
    try {
      const alice = await member(group);
      const seenBy = await turn(group, alice);
      expect(seenBy.tools).toEqual([
        "read", "bash", "edit", "write", "document_extract",
        "materials_find", "materials_grep", "send_image", "send_file",
        "tool_search", "codemode",
      ]);
      expect(seenBy.tools).not.toContain("document_environment");
      for (const name of ["read", "bash", "document_extract", "materials_find", "materials_grep"]) {
        expect(seenBy.section).toContain(`\`tools.${name}()\``);
        expect(seenBy.section).not.toContain(`### \`${name}\``);
      }
      expect(seenBy.section).toContain("- document_work:");
      expect(seenBy.section).toContain("- mcp__crm:");
      expect(seenBy.section).not.toContain("send_image");
      expect(seenBy.section).not.toContain("send_file");
      expect(seenBy.section).not.toContain("tool_search");
      expect(seenBy.descriptions.codemode).not.toContain("send_file");

      // Progressive disclosure: model discovers deferred document_* and MCP tools via tool_search, and they become directly callable.
      const loadedDoc = await call(group, alice, "tool_search", { query: "document_build" });
      expect(loadedDoc.isError, loadedDoc.text).toBe(false);
      expect(loadedDoc.text).toContain("document_build");
      expect(loadedDoc.nextSeen!.tools).toContain("document_build");

      const loadedMcp = await call(group, alice, "tool_search", { query: "lookup_customer" });
      expect(loadedMcp.isError, loadedMcp.text).toBe(false);
      expect(loadedMcp.nextSeen!.tools).toContain("mcp__crm__lookup_customer");
      const mcpResult = await call(group, alice, "mcp__crm__lookup_customer", { name: "华东客户" });
      expect(mcpResult).toMatchObject({ isError: false, text: "CRM:华东客户" });
    } finally { await group.opened.close(); }
  });

  test("scripts reach document_extract and the selected module's deferred tools via ALL_TOOLS/searchTools, never send_file or tool_search; deselecting removes the module", async () => {
    const group = await openGroup();
    try {
      const alice = await member(group);
      const code = "const found = await searchTools('document_build'); return { names: ALL_TOOLS.map((tool) => tool.name), found: found.map((t) => t.name), send: 'send_file' in tools, search: 'tool_search' in tools };";
      const before = await call(group, alice, "codemode", { code });
      expect(before.isError, before.text).toBe(false);
      const parsedBefore = JSON.parse(before.text.slice(before.text.indexOf("{"))) as {
        send: boolean; search: boolean; names: string[]; found: string[];
      };
      expect(parsedBefore.send).toBe(false);
      expect(parsedBefore.search).toBe(false);
      expect(parsedBefore.names).toEqual([
        "read", "bash", "edit", "write", "document_extract",
        "materials_find", "materials_grep",
        "document_inspect", "document_patch", "document_compose", "document_build", "document_render", "document_images",
      ]);
      expect(parsedBefore.found).toContain("document_build");

      const moduleExtension = group.extensions.find((extension) => extension.name === "mixin.document-work")!;
      await alice.configure({ extensions: { remove: [moduleExtension] } }, context);
      const after = await call(group, alice, "codemode", { code: "return { names: ALL_TOOLS.map((tool) => tool.name), send: 'send_file' in tools };" });
      expect(after.isError, after.text).toBe(false);
      expect(JSON.parse(after.text.slice(after.text.indexOf("{")))).toEqual({
        send: false,
        names: ["read", "bash", "edit", "write", "document_extract", "materials_find", "materials_grep"],
      });
      const prompt = await turn(group, alice);
      expect(prompt.prompt).not.toContain(documentWork.prompt);
      expect(prompt.prompt).not.toContain("<skills>");
      expect(prompt.section).toContain("`tools.document_extract()`");
      expect(prompt.section).not.toContain("- document_work:");
    } finally { await group.opened.close(); }
  });

  test("send_file sends from the caller's tmp or artifactsDir to the caller's own request and refuses another member's tmp", async () => {
    const group = await openGroup();
    try {
      const [alice, bob] = [await member(group, ALICE), await member(group, BOB)];
      const own = memberPlaces({ layout: appLayout(group.root) }, groupScope(GROUP), ALICE), other = memberPlaces({ layout: appLayout(group.root) }, groupScope(GROUP), BOB);
      await mkdir(other.tempDir, { recursive: true });
      await writeFile(join(other.tempDir, "bob.txt"), "Bob 的草稿");
      // Alice's places exist once her first call resolved her member.
      await call(group, alice, "read", { path: join(own.workspaceDir, "absent.txt") });
      await writeFile(join(own.tempDir, "报告.txt"), "Alice 的报告");
      await writeFile(join(own.artifactsDir!, "导出.txt"), "Alice 的生成产物");
      const aliceMessage = await activate(group, alice, ALICE);
      const sent = await call(group, alice, "send_file", { source: join(own.tempDir, "报告.txt") });
      expect(sent).toMatchObject({ isError: false, text: "已发送文件: 报告.txt" });
      const sentArtifact = await call(group, alice, "send_file", { source: join(own.artifactsDir!, "导出.txt") });
      expect(sentArtifact).toMatchObject({ isError: false, text: "已发送文件: 导出.txt" });
      expect(group.out.sent.map(({ kind, text, phone, space, msgUid }) => ({ kind, text, phone, space, msgUid })))
        .toEqual([
          { kind: "file", text: "报告.txt", phone: ALICE, space: GROUP, msgUid: aliceMessage },
          { kind: "file", text: "导出.txt", phone: ALICE, space: GROUP, msgUid: aliceMessage },
        ]);
      group.out.sent.length = 0;
      const refused = await call(group, alice, "send_file", { source: join(other.tempDir, "bob.txt") });
      expect(refused).toMatchObject({ isError: true, text: "只能发送共享资料 workspace 或当前调用用户 tmp 目录内的文件" });
      expect(group.out.sent).toEqual([]);
      // Bob's file goes to Bob's own request.
      const bobMessage = await activate(group, bob, BOB);
      const bobs = await call(group, bob, "send_file", { source: join(other.tempDir, "bob.txt") });
      expect(bobs.isError).toBe(false);
      expect(group.out.sent.map(item => [item.phone, item.msgUid])).toEqual([[BOB, bobMessage]]);
    } finally {
      await group.opened.close();
    }
  });

  test("document_extract runs for the calling member", async () => {
    const group = await openGroup();
    try {
      const alice = await member(group, ALICE);
      const other = memberPlaces({ layout: appLayout(group.root) }, groupScope(GROUP), BOB);
      await mkdir(other.tempDir, { recursive: true });
      await writeFile(join(other.tempDir, "bob.docx"), "not a real document");
      const refused = await call(group, alice, "document_extract", { source: join(other.tempDir, "bob.docx") });
      expect(refused).toMatchObject({ isError: true, text: "只能解析共享资料 workspace 或当前用户 tmp 中的文档" });
      const own = memberPlaces({ layout: appLayout(group.root) }, groupScope(GROUP), ALICE);
      await writeFile(join(own.tempDir, "notes.txt"), "plain");
      const unsupported = await call(group, alice, "document_extract", { source: join(own.tempDir, "notes.txt") });
      expect(unsupported).toMatchObject({ isError: true, text: "仅支持 PDF、DOCX、PPTX、XLSX；扫描件需要 OCR" });
    } finally { await group.opened.close(); }
  });

  test("fit-images shrinks oversized images returned by non-read tools before committing them to the transcript", async () => {
    const chunk = (type: string, data: Uint8Array) => {
      const body = Buffer.concat([Buffer.from(type, "ascii"), Buffer.from(data)]);
      let crc = ~0;
      for (const byte of body) { crc ^= byte; for (let k = 0; k < 8; k++) crc = (crc >>> 1) ^ (0xedb88320 & -(crc & 1)); }
      const out = Buffer.alloc(8 + data.length + 4);
      out.writeUInt32BE(data.length, 0);
      body.copy(out, 4);
      out.writeUInt32BE(~crc >>> 0, 8 + data.length);
      return out;
    };
    const widePng = (width: number, height: number) => {
      const header = Buffer.alloc(13);
      header.writeUInt32BE(width, 0);
      header.writeUInt32BE(height, 4);
      header.set([8, 2, 0, 0, 0], 8);
      const rows = Buffer.alloc((width * 3 + 1) * height, 120);
      for (let y = 0; y < height; y++) rows[y * (width * 3 + 1)] = 0;
      return Buffer.concat([Buffer.from("89504e470d0a1a0a", "hex"), chunk("IHDR", header), chunk("IDAT", deflateSync(rows)), chunk("IEND", new Uint8Array())]);
    };
    const group = await openGroup();
    try {
      const alice = await member(group, ALICE);
      const raw = widePng(3000, 1000).toString("base64");
      const id = `fit-${++counter}`;
      let committedImage: { mimeType: string; data: string } | undefined;
      group.faux.setResponses([
        fauxAssistantMessage([fauxToolCall("codemode", { code: `image({ type: "image", mimeType: "image/png", data: ${JSON.stringify(raw)} });` }, { id })], { stopReason: "toolUse" }),
        (transcript) => {
          const result = transcript.messages.findLast((each) => each.role === "toolResult" && each.toolCallId === id);
          if (result?.role === "toolResult") {
            const img = result.content.find((item) => item.type === "image");
            if (img?.type === "image") committedImage = { mimeType: img.mimeType, data: img.data };
          }
          return fauxAssistantMessage("好的");
        },
      ]);
      await (await alice.submit({ type: "input", content: "生成大图" }, context)).wait(context);
      expect(committedImage).toBeDefined();
      const bytes = Buffer.from(committedImage!.data, "base64");
      expect(bytes.readUInt32BE(16)).toBeLessThan(3000);
      expect(bytes.readUInt32BE(20)).toBeLessThan(1000);
    } finally { await group.opened.close(); }
  }, 30_000);
});
