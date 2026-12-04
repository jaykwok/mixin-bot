// Compaction policy, cost, and context-preservation hook (`mixin.compaction`).
//
// Thresholds. The blocking threshold follows Pi's `contextWindow - reserveTokens`, with
// Pi's reserve and keep-recent budgets for the selected model (settings.ts). Background compaction starts earlier, so
// a long conversation is usually summarised before a request has to wait for it: `backgroundTokens` below the blocking
// threshold, an eighth of the window and at most 32768 tokens (Durable's default). It stays off when the background
// threshold would leave less than two keep-recent budgets: the summary would then cover less than it keeps, and the
// blocking compaction comes soon anyway. Examples with Pi's defaults (reserve 16384, keep 20000): a 128k window starts
// background compaction at 95616 tokens and blocks at 111616; a 64k window has blocking compaction only.
//
// Usage. Durable adds a summarize response's usage to `pi.usage` under the model's key, together with the conversation's
// generations; statistics count it there and do not separate compactions. Summarize requests reach the provider through
// the request door (door.ts), found by the conversation's provider session like a generation.
import { basename } from "node:path";
import type { Context } from "@earendil-works/chord/context";
import { copyJson } from "@earendil-works/chord/json";
import type { AssistantMessage, Message } from "@earendil-works/pi-ai";
import {
  AgentDoc, type Agent, type CompactionHooks, type CompactionPolicy, CompactionTask, defineExtension, type EntryRecord,
  type Extension, hook, type HookApi, ProviderDoc, type Settings, type Tx, UsageDoc,
} from "@earendil-works/pi-durable";
import { slotVersions } from "../agent/deliverables.ts";
import { activeRequest } from "./closeout.ts";
import { OPERATOR_NOTE_KIND, OPERATOR_NOTE_LABEL } from "./operator-note.ts";
import { fileSendOutcome, type Deliverable, type RequestRecord } from "./records.ts";
import { combineUsage } from "./usage.ts";

/** Upper bound of the background margin (Durable's default `backgroundTokens`). @internal */
export const BACKGROUND_MAX = 32768;

/** Durable's compaction policy for a model window from Pi's settings for that model. */
export function compactionPolicy(compaction: { enabled: boolean; reserveTokens: number; keepRecentTokens: number },
  contextWindow: number): CompactionPolicy {
  const blocking = contextWindow - compaction.reserveTokens;
  const margin = Math.min(BACKGROUND_MAX, Math.floor(contextWindow / 8));
  const backgroundTokens = contextWindow > 0 && blocking - margin >= 2 * compaction.keepRecentTokens ? margin : 0;
  return { enabled: compaction.enabled, reserveTokens: compaction.reserveTokens, keepRecentTokens: compaction.keepRecentTokens, backgroundTokens };
}

const TOOL_RESULT_MAX_CHARS = 2000;
const MAX_OPERATOR_NOTES = 8;
const MAX_DELIVERABLE_SLOTS = 6;
const MAX_CITATIONS = 16;
const MAX_ITEM_CHARS = 360;

const SUMMARIZATION_SYSTEM_PROMPT = `You are a context summarization assistant. Your task is to read a conversation between a user and an AI assistant, then produce a structured summary following the exact format specified.

Do NOT continue the conversation. Do NOT respond to any questions in the conversation. ONLY output the structured summary.`;

const SUMMARIZATION_PROMPT = `The messages above are a conversation to summarize. Create a structured context checkpoint summary that another LLM will use to continue the work. If the conversation starts with an earlier summary, preserve its information and fold the newer messages into it.

Use this EXACT format:

## Goal
[What is the user trying to accomplish? Can be multiple items if the session covers different tasks.]

## Constraints & Preferences
- [Any constraints, preferences, or requirements mentioned by user]
- [Or "(none)" if none were mentioned]

## Progress
### Done
- [x] [Completed tasks/changes]

### In Progress
- [ ] [Current work]

### Blocked
- [Issues preventing progress, if any]

## Key Decisions
- **[Decision]**: [Brief rationale]

## Next Steps
1. [Ordered list of what should happen next]

## Critical Context
- [Any data, examples, or references needed to continue]
- [Or "(none)" if not applicable]

Keep each section concise. Preserve exact file paths, function names, and error messages.`;

interface PreservedContext {
  operatorReplies: string[];
  deliverables: string[];
  citations: string[];
}

function contentText(content: Message["content"]): string {
  if (typeof content === "string") return content;
  return content.flatMap(block => block.type === "text" && typeof block.text === "string" ? [block.text] : []).join("\n");
}

function clip(value: string, maxChars = MAX_ITEM_CHARS): string {
  const single = value.replace(/\s+/g, " ").trim();
  return single.length <= maxChars ? single : `${single.slice(0, maxChars - 1)}…`;
}

function truncateText(text: string, maxChars: number): string {
  return text.length <= maxChars ? text : `${text.slice(0, maxChars)}\n\n[... ${text.length - maxChars} more characters truncated]`;
}

function serializeConversation(messages: readonly Message[]): string {
  const parts: string[] = [];
  for (const message of messages) {
    if (message.role === "user") {
      const text = contentText(message.content);
      if (text.length > 0) parts.push(`[User]: ${text}`);
    } else if (message.role === "assistant") {
      const text = message.content.flatMap(block => block.type === "text" ? [block.text] : []);
      const calls = message.content.flatMap(block => block.type === "toolCall"
        ? [`${block.name}(${Object.entries(block.arguments).map(([k, v]) => `${k}=${JSON.stringify(v)}`).join(", ")})`]
        : []);
      if (text.length > 0) parts.push(`[Assistant]: ${text.join("\n")}`);
      if (calls.length > 0) parts.push(`[Assistant tool calls]: ${calls.join("; ")}`);
    } else if (message.role === "toolResult") {
      const text = contentText(message.content);
      if (text.length > 0) parts.push(`[Tool result]: ${truncateText(text, TOOL_RESULT_MAX_CHARS)}`);
    }
  }
  return parts.join("\n\n");
}

function extractPriorSummaryBlock(messages: readonly Message[], heading: string): string[] {
  const first = messages[0];
  if (!first || first.role !== "user") return [];
  const text = contentText(first.content);
  const summaryMatch = /<summary>\s*([\s\S]*?)\s*<\/summary>/i.exec(text);
  if (!summaryMatch) return [];
  const body = summaryMatch[1]!;
  const marker = `### ${heading}`;
  const at = body.indexOf(marker);
  if (at === -1) return [];
  const lines = body.slice(at + marker.length).split(/\r?\n/);
  const items: string[] = [];
  for (const raw of lines) {
    const line = raw.trim();
    if (!line) continue;
    if (line.startsWith("#")) break;
    if (line.startsWith("- ")) items.push(line.slice(2).trim());
  }
  return items;
}

function pushUnique(target: string[], item: string, maxItems: number): void {
  const cleaned = clip(item);
  if (!cleaned || target.includes(cleaned)) return;
  if (target.length >= maxItems) target.shift();
  target.push(cleaned);
}

function formatActiveDeliverables(record: Readonly<RequestRecord>): string[] {
  if (!record.deliverables.length) return [];
  const bestBySlot = new Map(slotVersions(record).map(versions => [versions[0]!.slot, versions[0]!] as const));
  const sentHashes = new Set(record.files.filter(f => fileSendOutcome(f) !== undefined).map(f => f.sha256));
  const out: string[] = [];
  for (const slot of new Set(record.deliverables.map(d => d.slot))) {
    const allInSlot = record.deliverables.filter(d => d.slot === slot);
    const chosen: Deliverable = bestBySlot.get(slot) ?? allInSlot.at(-1)!;
    const sent = allInSlot.some(d => sentHashes.has(d.sha256));
    const status = !chosen.complete ? "incomplete" : chosen.auto ? "auto-draft" : chosen.status;
    const issues = chosen.issues.length ? `，问题：${chosen.issues.join("；")}` : "";
    pushUnique(out, `${slot}（《${chosen.name}》，状态：${status}，${sent ? "已发送" : "未发送"}${issues}）`, MAX_DELIVERABLE_SLOTS);
  }
  return out;
}

function parseJsonObject(text: string): Record<string, unknown> | undefined {
  const trimmed = text.trim();
  if (!trimmed.startsWith("{") || !trimmed.endsWith("}")) return undefined;
  try {
    const parsed = JSON.parse(trimmed);
    return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? parsed as Record<string, unknown> : undefined;
  } catch { return undefined; }
}

const HEADING_LOCATOR_RE = /^##\s*(页\s*\d+|幻灯片\s*\d+|Sheet:\s*[^\r\n]+|表格（段落位置\s*\d+）)/gm;
const INLINE_CITATION_RE = /《?([^\s《》"'()（）:：,，;；[\]]+\.(?:pdf|docx|pptx|xlsx))》?\s*[（(]?\s*(第\s*\d+\s*(?:页|张幻灯片)|页\s*\d+|幻灯片\s*\d+|Slide\s*\d+|Sheet[:：\s]*[^)）\r\n,，;；]+)[)）]?/gi;

function extractUnitHeadings(text: string): string[] {
  const units: string[] = [];
  for (const match of text.matchAll(HEADING_LOCATOR_RE)) {
    const loc = match[1]!.trim();
    if (!units.includes(loc)) units.push(loc);
  }
  return units;
}

/** Deterministic extraction of high-value context from the compacted range and active run record. @internal */
export function collectPreservedContext(
  entries: readonly EntryRecord[],
  messages: readonly Message[],
  activeRecord?: Readonly<RequestRecord>,
): PreservedContext {
  const operatorReplies: string[] = [];
  for (const prior of extractPriorSummaryBlock(messages, "人工回复")) pushUnique(operatorReplies, prior, MAX_OPERATOR_NOTES);

  for (const entry of entries) {
    if (entry.kind !== OPERATOR_NOTE_KIND) continue;
    for (const msg of entry.model ?? []) {
      const text = contentText(msg.content).trim();
      if (text) pushUnique(operatorReplies, text, MAX_OPERATOR_NOTES);
    }
  }
  for (const message of messages) {
    if (message.role !== "user") continue;
    const text = contentText(message.content).trim();
    if (text.startsWith(OPERATOR_NOTE_LABEL)) pushUnique(operatorReplies, text, MAX_OPERATOR_NOTES);
  }

  // Active deliverable slots: prefer the live running request's record; when idle between turns, preserve slots registered in the compacted segment only if unsent or explicitly tracked.
  let deliverables: string[] = activeRecord ? formatActiveDeliverables(activeRecord) : [];
  if (!activeRecord) {
    const bySlot = new Map<string, { name: string; status: string; sent: boolean; issues: string[] }>();
    for (const message of messages) {
      if (message.role !== "toolResult" || message.isError) continue;
      if (message.toolName === "deliverable_register") {
        const obj = parseJsonObject(contentText(message.content));
        if (obj && typeof obj.slot === "string" && typeof obj.name === "string" && typeof obj.status === "string") {
          const issues = Array.isArray(obj.issues) ? obj.issues.filter((x): x is string => typeof x === "string") : [];
          bySlot.set(obj.slot, { name: obj.name, status: obj.complete === false ? "incomplete" : obj.status, sent: false, issues });
        }
      } else if (message.toolName === "send_file") {
        const text = contentText(message.content);
        for (const state of bySlot.values()) {
          if (text.includes(state.name)) state.sent = true;
        }
      }
    }
    deliverables = [];
    for (const [slot, info] of bySlot) {
      const issues = info.issues.length ? `，问题：${info.issues.join("；")}` : "";
      pushUnique(deliverables, `${slot}（《${info.name}》，状态：${info.status}，${info.sent ? "已发送" : "未发送"}${issues}）`, MAX_DELIVERABLE_SLOTS);
    }
  }

  // Verified material citations (`文件名 + 页码/Sheet`).
  const citations: string[] = [];
  for (const prior of extractPriorSummaryBlock(messages, "已核实资料出处")) pushUnique(citations, prior, MAX_CITATIONS);

  const readPathsByCall = new Map<string, string>();
  const extractedSourceByPath = new Map<string, string>();
  const verifiedFiles = new Set<string>();

  for (const message of messages) {
    if (message.role === "assistant") {
      for (const block of message.content) {
        if (block.type === "toolCall" && block.name === "read" && typeof block.arguments?.path === "string") {
          readPathsByCall.set(block.id, block.arguments.path);
        }
      }
    } else if (message.role === "toolResult" && !message.isError) {
      const text = contentText(message.content);
      if (message.toolName === "document_extract") {
        const parsed = parseJsonObject(text);
        if (parsed && typeof parsed.source === "string" && typeof parsed.path === "string") {
          const name = basename(parsed.source);
          extractedSourceByPath.set(parsed.path, name);
          verifiedFiles.add(name.toLowerCase());
        }
      } else if (message.toolName === "materials_grep") {
        const parsed = parseJsonObject(text);
        const hits = Array.isArray(parsed?.hits) ? parsed.hits : [];
        for (const rawHit of hits) {
          if (!rawHit || typeof rawHit !== "object") continue;
          const hit = rawHit as Record<string, unknown>;
          if (typeof hit.path !== "string") continue;
          const fileLabel = hit.path;
          verifiedFiles.add(basename(fileLabel).toLowerCase());
          const explicitLoc = [hit.unit, hit.section, hit.heading, hit.sheet, hit.page].find((v): v is string => typeof v === "string" && v.trim() !== "");
          const snippetUnits = typeof hit.snippet === "string" ? extractUnitHeadings(hit.snippet) : [];
          const loc = explicitLoc?.trim() ?? snippetUnits[0];
          if (loc) pushUnique(citations, `${fileLabel}（${loc}）`, MAX_CITATIONS);
          else if (hit.extracted === true && typeof hit.line === "number") pushUnique(citations, `${fileLabel}（提取文本第 ${hit.line} 行）`, MAX_CITATIONS);
        }
      } else if (message.toolName === "read") {
        const readPath = readPathsByCall.get(message.toolCallId);
        const docName = (readPath && extractedSourceByPath.get(readPath))
          ?? (readPath && /\.(?:pdf|docx|pptx|xlsx|md|txt|csv)$/i.test(readPath) ? basename(readPath) : undefined);
        if (docName) {
          verifiedFiles.add(docName.toLowerCase());
          for (const unit of extractUnitHeadings(text).slice(0, 6)) {
            pushUnique(citations, `${docName}（${unit}）`, MAX_CITATIONS);
          }
        }
      }
      for (const match of text.matchAll(INLINE_CITATION_RE)) {
        const file = match[1]!, loc = match[2]!.trim();
        verifiedFiles.add(basename(file).toLowerCase());
        pushUnique(citations, `${file}（${loc}）`, MAX_CITATIONS);
      }
    }
  }

  // Assistant citations backed by verified tool reads/extractions in the same segment.
  if (verifiedFiles.size > 0) {
    for (const message of messages) {
      if (message.role !== "assistant") continue;
      const text = contentText(message.content);
      for (const match of text.matchAll(INLINE_CITATION_RE)) {
        const file = match[1]!, loc = match[2]!.trim();
        if (verifiedFiles.has(basename(file).toLowerCase())) {
          pushUnique(citations, `${file}（${loc}）`, MAX_CITATIONS);
        }
      }
    }
  }

  return { operatorReplies, deliverables, citations };
}

function buildFocusInstructions(preserved: PreservedContext, callerInstructions?: string): string {
  const parts: string[] = [];
  if (callerInstructions?.trim()) parts.push(callerInstructions.trim());
  if (preserved.operatorReplies.length) {
    parts.push("对话中包含 `[人工回复]`（管理员接管后以助手名义直接发给用户的正式回复）。若此前助手说法与 `[人工回复]` 不一致，摘要中必须以 `[人工回复]` 的口径为准，覆盖旧的冲突说法，不得继续把已纠正的旧说法当作结论。");
  }
  if (preserved.deliverables.length) {
    parts.push(`保留当前交付物槽位与状态：${preserved.deliverables.join("；")}。`);
  }
  if (preserved.citations.length) {
    parts.push(`保留已核实的资料出处（文件名 + 页码/Sheet）：${preserved.citations.join("；")}。`);
  }
  return parts.join("\n");
}

function ensurePreservedAppendix(summary: string, preserved: PreservedContext): string {
  const sections: string[] = [];
  const missingOperators = preserved.operatorReplies.filter(item => {
    const body = item.startsWith(OPERATOR_NOTE_LABEL) ? item.slice(OPERATOR_NOTE_LABEL.length).trim() : item;
    const key = body.split(/\r?\n/).at(-1)?.trim() || body;
    return !summary.includes(key);
  });
  if (missingOperators.length || (preserved.operatorReplies.length && !summary.includes("### 人工回复"))) {
    sections.push(`### 人工回复\n> 若与此前模型说法冲突，一律以以下人工回复口径为准：\n${preserved.operatorReplies.map(x => `- ${x}`).join("\n")}`);
  }
  const missingDeliverables = preserved.deliverables.filter(item => {
    const slot = item.split("（")[0]!;
    return !summary.includes(slot) || !summary.includes(item);
  });
  if (missingDeliverables.length) {
    sections.push(`### 交付物槽位\n${preserved.deliverables.map(x => `- ${x}`).join("\n")}`);
  }
  const missingCitations = preserved.citations.filter(item => !summary.includes(item));
  if (missingCitations.length) {
    sections.push(`### 已核实资料出处\n${preserved.citations.map(x => `- ${x}`).join("\n")}`);
  }
  if (!sections.length) return summary;
  return `${summary.trimEnd()}\n\n## 关键保留记录\n${sections.join("\n\n")}`;
}

function summaryText(message: AssistantMessage): string | undefined {
  if (message.stopReason !== "stop" || message.content.some(block => block.type === "toolCall")) return undefined;
  const text = message.content.flatMap(block => block.type === "text" ? [block.text] : []).join("\n").trim();
  return text.length === 0 ? undefined : text;
}

type RuntimeLike = HookApi & {
  readonly signal?: AbortSignal;
  readonly settings?: Settings;
  agent?(context: Context): Promise<Agent>;
  commit?(change: (tx: Tx) => Promise<undefined>, context: Context): Promise<void>;
};

/**
 * `mixin.compaction`: preserves `[人工回复]` overrides, active deliverable slots/status, and verified `文件名 + 页码/Sheet`
 * citations across compactions, returning `undefined` on ordinary conversations so normal compactions stay untouched.
 */
export function compactionExtension(): Extension {
  const handlers: CompactionHooks = {
    async beforeCompact(compaction, api, context) {
      const active = await activeRequest(api, context).catch(() => undefined);
      const preserved = collectPreservedContext(compaction.entries, compaction.messages, active?.record);
      if (!preserved.operatorReplies.length && !preserved.deliverables.length && !preserved.citations.length) {
        return undefined;
      }
      const runtime = api as RuntimeLike;
      const agent = typeof runtime.agent === "function"
        ? await runtime.agent(context)
        : await api.snapshot(AgentDoc, api.conversationId, context);
      const ref = agent?.model;
      const model = ref ? api.models.getModel(ref.provider, ref.modelId) : undefined;
      if (!ref || !model) return undefined;

      const modelKey = `${ref.provider}/${ref.modelId}`;
      const reserveTokens = agent?.compaction?.reserveTokens
        ?? runtime.settings?.compaction.modelOverrides?.[modelKey]?.reserveTokens
        ?? runtime.settings?.compaction.reserveTokens
        ?? 16384;
      const maxTokens = Math.min(Math.floor(0.8 * reserveTokens), model.maxTokens > 0 ? model.maxTokens : Number.POSITIVE_INFINITY);
      let sessionId = (await api.snapshot(ProviderDoc, api.conversationId, context))?.sessionId;
      if (!sessionId && typeof runtime.commit === "function") {
        await runtime.commit(async tx => {
          sessionId = (await tx.doc(ProviderDoc, api.conversationId)).sessionId;
          return undefined;
        }, context);
      }
      const focus = buildFocusInstructions(preserved, compaction.instructions);
      const now = api.now();
      const prompt = `<conversation>\n${serializeConversation(compaction.messages)}\n</conversation>\n\n${SUMMARIZATION_PROMPT}\n\nAdditional focus:\n${focus}`;
      const signal = runtime.signal ?? context.abortSignal ?? new AbortController().signal;
      const thinkingLevel = agent?.thinkingLevel ?? "off";
      const { deferred: _deferred, ...forwarded } = runtime.settings?.stream ?? {};
      const response = await api.models.completeSimple(model, {
        messages: [
          { role: "system", content: SUMMARIZATION_SYSTEM_PROMPT, timestamp: now },
          { role: "user", content: [{ type: "text", text: prompt }], timestamp: now },
        ],
      }, {
        ...forwarded,
        cacheRetention: "none",
        maxTokens,
        signal,
        telemetry: context.telemetry,
        ...(sessionId ? { sessionId } : {}),
        ...(thinkingLevel === "off" ? {} : { reasoning: thinkingLevel }),
      });
      signal.throwIfAborted();
      if (typeof runtime.commit === "function" && response.usage) {
        const key = `${response.provider}/${response.model}`;
        await runtime.commit(async tx => {
          const totals = (await tx.doc(UsageDoc, api.conversationId)).models;
          const existing = Object.hasOwn(totals, key) ? totals[key] : undefined;
          totals[key] = copyJson(existing ? combineUsage(existing, response.usage) : response.usage, { omitUndefinedProperties: true }) as unknown as typeof response.usage;
          return undefined;
        }, context);
      }
      const generated = summaryText(response);
      if (generated === undefined) return undefined;
      return { kind: "summary", summary: ensurePreservedAppendix(generated, preserved) };
    },
  };
  return defineExtension({ name: "mixin.compaction", hooks: [hook(CompactionTask, handlers)] });
}
