// The administrator's MCP tools as per-server Durable extensions, named and shaped the way pi-mcp names and shapes them
// for models and code mode scripts: `mcp__<server>__<tool>` in extension `mixin.mcp.<server>` with namespace
// `mcp__<server>`, object input schemas, and model-facing text cut in the middle beyond pi-mcp's limit with the full
// text saved among the member's results.
import { mkdir } from "node:fs/promises";
import { defineExtension, type Extension, type ToolRegistration } from "@earendil-works/pi-durable";
import { createMcpResultSchema, createMcpToolName, isMcpInputSchemaDeclarable, limitMcpContent, mcpNamespace, mcpServerSummary, normalizeMcpInputSchema, toMcpModelContent } from "@earendil-works/pi-mcp";
import type { McpCatalogueTool, McpTools } from "../integrations/mcp.ts";
import type { RequestDoor } from "./door.ts";
import { memberTool, type BaseToolsOptions } from "./tools.ts";
import { ResultFiles, resultsDirName } from "./results/files.ts";
import { resultRegistration } from "./results/ownership.ts";

const IMAGES_MAX = 4;
const RESOURCES_MAX = 8;
const SERVER_SUMMARY_MAX = 200;

function resourceExtension(extension: string | undefined): string {
  return extension && /^\.[A-Za-z0-9]{1,8}$/.test(extension) && extension.toLowerCase() !== ".tmp" ? extension : ".bin";
}

/**
 * The model-facing name of each catalogue tool. Two tools whose names come out alike (`a-b` and `a_b` of one server) both
 * get pi-mcp's hash suffix, so a name does not depend on the order the server lists its tools in.
  * @internal
 */
export function mcpToolNames(catalogue: readonly McpCatalogueTool[]): string[] {
  const plain = catalogue.map(entry => createMcpToolName(entry.server.name, entry.tool.name));
  const shared = new Set(plain.filter((name, at) => plain.indexOf(name) !== at));
  return catalogue.map((entry, at) => shared.has(plain[at]!) ? createMcpToolName(entry.server.name, entry.tool.name, () => true) : plain[at]!);
}

function serverDescription(description: string | undefined, instructions: string | undefined): string {
  const approved = "管理员批准的外部工具";
  const summary = mcpServerSummary(description, instructions).slice(0, SERVER_SUMMARY_MAX).trim();
  return summary ? `${summary}（${approved}）` : approved;
}

/** One Durable extension per configured MCP server with allowed tools, so each server keeps its own code-mode namespace. */
export function mcpExtensions(options: BaseToolsOptions, manager: McpTools, door: RequestDoor): Extension[] {
  const names = mcpToolNames(manager.catalogue);
  const byServer = new Map<string, { server: McpCatalogueTool["server"]; tools: ToolRegistration[] }>();
  for (let at = 0; at < manager.catalogue.length; at++) {
    const entry = manager.catalogue[at]!;
    let group = byServer.get(entry.server.name);
    if (!group) { group = { server: entry.server, tools: [] }; byServer.set(entry.server.name, group); }
    const parameters = normalizeMcpInputSchema(entry.tool.inputSchema);
    group.tools.push(memberTool({
      name: names[at]!, description: entry.tool.description ?? `Call ${entry.tool.name} on ${entry.server.name}.`,
      parameters,
      structuredOutputSchema: createMcpResultSchema(entry.tool.outputSchema),
      // Property names outside strict provider rules (e.g. `$vectorSearch`) stay script-only so tool_search cannot break a request.
      callers: isMcpInputSchemaDeclarable(parameters) ? ["model", "tools"] : ["tools"], deferred: true,
      async run(args, { phone, places }, call) {
        if (!call.signal) throw new Error("MCP 工具需要可取消的任务");
        const resultsBase = places.artifactsDir ?? places.tempDir;
        await mkdir(places.tempDir, { recursive: true, mode: 0o700 });
        if (resultsBase !== places.tempDir) await mkdir(resultsBase, { recursive: true, mode: 0o700 });
        const result = await manager.call(entry, { scope: options.scope, phone, workspaceDir: places.workspaceDir, tempDir: places.requestDir ?? places.tempDir },
          args as Record<string, unknown>, call.signal, (dispatch, signal) => door.external(call.api, call.context, dispatch, signal));
        call.signal.throwIfAborted();
        if (entry.tool.outputSchema && !result.isError && result.structuredContent === undefined) {
          throw new Error(`MCP 工具 ${entry.server.name}/${entry.tool.name} 声明了输出 schema，但成功响应缺少 structuredContent`);
        }
        const directoryName = resultsDirName(call.api.taskId as number, `mcp-${call.callId}`);
        const files = new ResultFiles(resultsBase, directoryName, resultRegistration(call.api, call.context, phone, directoryName));
        try {
          let resourceCount = 0;
          const saveErrors: string[] = [];
          const saveBinary = async (data: string | Uint8Array, extension?: string) => {
            try {
              if (++resourceCount > RESOURCES_MAX) throw new Error("MCP 返回二进制资源超限");
              const bytes = typeof data === "string" ? Buffer.from(data, "utf8") : data;
              return await files.saveOutput(`resource-${resourceCount}${resourceExtension(extension)}`, bytes);
            } catch (error) {
              saveErrors.push(error instanceof Error ? error.message : String(error));
              throw error;
            }
          };
          const content = await toMcpModelContent(entry.server.name, result, { saveOutput: saveBinary });
          if (result.isError && !content.some(block => block.type === "text" && block.text.trim() !== "")) {
            content.push({ type: "text", text: `MCP tool ${entry.server.name}/${entry.tool.name} returned an error` });
          }
          // Images stay in the answer and are saved as well, so a later step can send or open them by path.
          const saved: string[] = [];
          for (const item of content) if (item.type === "image") {
            if (saved.length >= IMAGES_MAX) throw new Error("MCP 返回图片超限");
            saved.push(await files.saveOutputImage(saved.length + 1, Buffer.from(item.data, "base64"), item.mimeType));
          }
          const saveText = async (data: string | Uint8Array) => {
            try {
              return await files.saveOutputText(typeof data === "string" ? data : Buffer.from(data).toString("utf8"));
            } catch (error) {
              saveErrors.push(error instanceof Error ? error.message : String(error));
              throw error;
            }
          };
          const limited = await limitMcpContent(content, saveText);
          if ((await files.recheck()).size) throw new Error("MCP 结果目录变化，结果路径已撤回");
          const output = [...limited.content, ...saved.map(path => ({ type: "text" as const, text: `Image saved to ${path}` }))];
          const isError = result.isError === true || saveErrors.length > 0;
          return {
            output,
            structuredOutput: {
              content: output,
              ...(result.structuredContent !== undefined ? { structuredContent: result.structuredContent } : {}),
              ...(isError ? { isError: true } : {}),
              ...(saveErrors.length > 0 ? { saveErrors } : {}),
            },
            details: { server: entry.server.name, tool: entry.tool.name, ...(saveErrors.length > 0 ? { saveErrors } : {}) },
            ...(saveErrors.length > 0 ? { diagnostics: saveErrors.map(message => ({ severity: "error" as const, code: "save_failed", message })) } : {}),
            ...(isError ? { isError: true } : {}),
          };
        } finally { await files.release(); }
      },
    }, options));
  }
  return [...byServer.values()].map(({ server, tools }) => defineExtension({
    name: `mixin.mcp.${server.name}`,
    namespace: { name: mcpNamespace(server.name), description: serverDescription(server.description, manager.serverInstructions(server.name)) },
    tools,
  }));
}
