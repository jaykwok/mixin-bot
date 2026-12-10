// The extensions of a space's registry, in install order, after the service's own `mixin.clock` and `mixin.materials`
// (./space-maintainer.ts). The request door wraps the models and every extension's tools (./door.ts); it installs none.
//
// - `mixin.prompt`: the system prompt sections (./prompt.ts);
// - `mixin.compaction`: context preservation across compactions (./compaction.ts);
// - `mixin.base`: read, bash, edit, write, document_extract (./tools.ts);
// - `mixin.materials-search`: materials_find, materials_grep (src/agent/materials-search.ts);
// - `mixin.send`: send_image, send_file and, with the closeout, deliverable_register, model-only (./send.ts, ./closeout.ts);
// - `mixin.auxiliary`: configured classifier and image tools (./auxiliary.ts);
// - `mixin.mcp.<server>`: configured MCP tools per server, deferred: declarable tools load for models via `tool_search`, scripts via `api()` (./mcp.ts);
// - `mixin.<module>` for each enabled module: its tools, deferred for model (`tool_search`) and callable from scripts;
//   selecting it turns the module on for the conversation: its tools, prompt text and skills appear;
// - `tool-search`: official `tool_search` tool for loading deferred tools on demand;
// - `mixin.codemode`: the codemode tool over all callable tools (./codemode/index.ts);
// - `fit-images`: official afterTool image fitter so images returned by any tool (generate_image, MCP, codemode `image()`)
//   conform to the conversation model's limits before entering the transcript.
//
// Every tool is registered with who may call it (`callers`, `deferred`): the model sees the ones it may call, in that
// order; scripts call the others through `executeTool()`, so the request door's wraps and the Harness's checks apply to
// both. Every own tool runs through `memberTool` (./tools.ts): the conversation's identity decides the member and the
// member's places. The relay setting is fixed per registry (it shapes send_file's description and the prompt); the
// relay configuration is read once at service start (src/integrations/relay.ts), so a change needs a restart anyway.
import { resolve } from "node:path";
import { defineExtension, type Extension } from "@earendil-works/pi-durable";
import { createFitImagesExtension } from "@earendil-works/pi-durable/images/fit";
import { createToolSearchExtension } from "@earendil-works/pi-durable/tool-search";
import type { AgentModuleDefinition } from "../agent/modules.ts";
import type { AuxiliaryConfig } from "../core/auxiliary-config.ts";
import { AUXILIARY_NAMESPACE, auxiliaryMemberTools, type AuxiliaryBudget } from "./auxiliary.ts";
import { nodeImages } from "./base-tools.ts";
import { compactionExtension } from "./compaction.ts";
import type { RequestDoor } from "./door.ts";
import type { McpTools } from "../integrations/mcp.ts";
import { mcpExtensions } from "./mcp.ts";
import { relayMaxBytes, type RelayConfig } from "../integrations/relay.ts";
import { codemodeExtension } from "./codemode/index.ts";
import { moduleExtensionName, promptExtension } from "./prompt.ts";
import { sendMemberTools } from "./send.ts";
import type { Outbound } from "./outbound.ts";
import { baseExtension, documentMemberTools, memberTool } from "./tools.ts";
import { deliverableTool } from "./closeout.ts";
import { materialsTools } from "../agent/materials-search.ts";
import type { Layout, Scope } from "../core/layout.ts";
import { configuredRootlessTasks } from "../core/task-backend.ts";

export interface SpaceRegistryOptions {
  layout: Layout;
  scope: Scope;
  /** Document environment (`BOT_DOCUMENT_ENV`); default the layout's shared one. */
  venvDir?: string;
  /** The enabled modules (src/agent/modules.ts `loadModuleDefinitions`). */
  modules: readonly AgentModuleDefinition[];
  relay: RelayConfig | null;
  /** Where the send tools send: the reply context of the calling request. */
  outbound: Outbound;
  /** Register deliverables for the closeout fallback (deliverable_register). */
  closeout?: boolean;
  auxiliary?: { config: AuxiliaryConfig; budget: AuxiliaryBudget; door: RequestDoor };
  mcp?: { manager: McpTools; door: RequestDoor };
}

/**
 * The registry's extensions for one space, in install order (after the service's own).
 */
export function spaceExtensions(options: SpaceRegistryOptions): Extension[] {
  const members = {
    layout: options.layout, scope: options.scope,
    ...(options.venvDir === undefined ? {} : { venvDir: options.venvDir }),
    resourceReadDirs: options.modules.flatMap((module) => module.readOnlyDirs),
  };
  const documents = documentMemberTools(members);
  const searchTools = materialsTools(resolve(options.layout.materialsIgnore)).map((spec) => memberTool(spec, members));
  const send = sendMemberTools({ ...members, relay: options.relay, outbound: options.outbound });
  if (options.closeout) send.push(deliverableTool(members, options.relay ? relayMaxBytes(options.relay) : undefined));
  const auxiliary = options.auxiliary ? auxiliaryMemberTools(members, options.auxiliary.door, options.auxiliary.config, options.auxiliary.budget) : [];
  const mcp = options.mcp ? mcpExtensions(members, options.mcp.manager, options.mcp.door) : [];
  const modules = options.modules.map((module) => ({ module, tools: module.tools.map((spec) => memberTool(spec, members)) }));
  return [
    promptExtension({ layout: options.layout, modules: options.modules, relayEnabled: options.relay !== null,
      isolatedTasks: configuredRootlessTasks() !== undefined }),
    compactionExtension(),
    baseExtension(members, documents),
    defineExtension({ name: "mixin.materials-search", tools: searchTools }),
    defineExtension({ name: "mixin.send", tools: send }),
    ...(auxiliary.length ? [defineExtension({ name: "mixin.auxiliary", namespace: AUXILIARY_NAMESPACE, tools: auxiliary })] : []),
    ...mcp,
    ...modules.map(({ module, tools }) => defineExtension({
      name: moduleExtensionName(module),
      ...(module.namespace ? { namespace: module.namespace } : {}),
      tools,
    })),
    createToolSearchExtension(),
    codemodeExtension({ members }),
    createFitImagesExtension(nodeImages),
  ];
}
