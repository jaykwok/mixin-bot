// Compaction thresholds (src/durable/compaction.ts) and context-preserving `CompactionHooks` (`mixin.compaction`).
import { afterAll, describe, expect, test } from "bun:test";
import { join } from "node:path";
import { BACKGROUND_CONTEXT as context } from "@earendil-works/chord/context";
import { fauxAssistantMessage, fauxToolCall } from "@earendil-works/pi-ai/providers/faux";
import { CompactionEntry, UsageDoc } from "@earendil-works/pi-durable";
import { BACKGROUND_MAX, collectPreservedContext, compactionExtension, compactionPolicy } from "../../src/durable/compaction.ts";
import { memberConversation } from "../../src/durable/identity.ts";
import { InboxDoc } from "../../src/durable/inbox.ts";
import { OPERATOR_NOTE_KIND, OPERATOR_NOTE_LABEL } from "../../src/durable/operator-note.ts";
import { recordsOf } from "../../src/durable/records.ts";
import { fauxModels, openGroupHarness } from "../helpers/durable.ts";
import { scopeOf } from "../helpers/layout.ts";
import { tempFixture } from "../helpers/temp.ts";

const fixture = await tempFixture("durable-compaction-");
afterAll(() => fixture.cleanup());
let seq = 0;

const PI = { enabled: true, reserveTokens: 16384, keepRecentTokens: 20000 };

describe("compaction policy from the model window", () => {
  test("background compaction an eighth of the window below the blocking threshold, at most Durable's 32768", () => {
    expect(compactionPolicy(PI, 128000)).toEqual({ ...PI, backgroundTokens: 16000 });
    expect(compactionPolicy(PI, 1_000_000)).toEqual({ ...PI, backgroundTokens: BACKGROUND_MAX });
    expect(BACKGROUND_MAX).toBe(32768);
  });

  test("off when the background threshold would leave less than two keep-recent budgets, or without a window", () => {
    expect(compactionPolicy(PI, 64000).backgroundTokens).toBe(0);
    expect(compactionPolicy(PI, 65536).backgroundTokens).toBe(8192);
    expect(compactionPolicy(PI, 0).backgroundTokens).toBe(0);
    expect(compactionPolicy(PI, 10000).backgroundTokens).toBe(0);
  });

  test("Pi's enabled switch and budgets pass through unchanged", () => {
    const off = { enabled: false, reserveTokens: 1024, keepRecentTokens: 2048 };
    expect(compactionPolicy(off, 32000)).toEqual({ ...off, backgroundTokens: 4000 });
  });
});

describe("mixin.compaction beforeCompact preservation", () => {
  test("leaves ordinary conversations untouched without adding preservation appendixes", async () => {
    const { faux, models, model } = fauxModels();
    const opened = await openGroupHarness(join(fixture.root, `db-${++seq}.sqlite`), models, {
      group: "100",
      extensions: [compactionExtension()],
      settings: { compaction: { enabled: true, keepRecentTokens: 1 } },
    });
    try {
      const { conversation } = await memberConversation(opened.harness, scopeOf("100"), "13800000001", { model }, context);
      faux.setResponses([fauxAssistantMessage("普通回答一"), fauxAssistantMessage("普通回答二"), fauxAssistantMessage("普通对话摘要")]);
      await (await conversation.submit({ type: "input", content: "普通问题一" }, context)).wait(context);
      await (await conversation.submit({ type: "input", content: "普通问题二" }, context)).wait(context);
      const taskId = await conversation.compact(undefined, context);
      const settled = await opened.harness.waitForTask(taskId, context);
      expect(settled.state.outcome.status).toBe("completed");
      if (settled.state.outcome.status === "completed" && settled.state.outcome.result.submissionId) {
        await (await opened.harness.submission(settled.state.outcome.result.submissionId, context))!.wait(context);
      }
      const view = await conversation.context(context);
      expect(CompactionEntry.is(view.head!)).toBe(true);
      const summaryMsg = JSON.stringify(view.messages[0]);
      expect(summaryMsg).toContain("普通对话摘要");
      expect(summaryMsg).not.toContain("关键保留记录");
    } finally { await opened.close(); }
  });

  test("preserves [人工回复] overrides, active deliverable slots/status, and verified 文件名 + 页码/Sheet citations across compactions", async () => {
    const { faux, models, model } = fauxModels();
    const opened = await openGroupHarness(join(fixture.root, `db-${++seq}.sqlite`), models, {
      group: "100",
      extensions: [compactionExtension()],
      settings: { compaction: { enabled: true, keepRecentTokens: 1 } },
    });
    try {
      const phone = "13800000001";
      const { conversation } = await memberConversation(opened.harness, scopeOf("100"), phone, { model }, context);

      // Seed a turn with verified material extraction + read citations in history, plus an operator [人工回复] correction.
      const grepOutput = JSON.stringify({
        hits: [{ path: "报价/2026标准报价单.xlsx", line: 12, extracted: true, snippet: "## Sheet: 企业版\n12: QKD-X100 | 180000" }],
      });
      await opened.harness.commit(async tx => {
        await tx.appendEntry(conversation.id, {
          kind: "test.user",
          model: [{ role: "user", content: [{ type: "text", text: "X100 多少钱？顺便做一份方案" }], timestamp: 1 }],
        });
        await tx.appendEntry(conversation.id, {
          kind: "test.assistant",
          model: [
            fauxAssistantMessage([fauxToolCall("materials_grep", { keywords: ["X100"] }, { id: "g1" })], { stopReason: "toolUse" }),
          ],
        });
        await tx.appendEntry(conversation.id, {
          kind: "test.tool",
          model: [{
            role: "toolResult", toolCallId: "g1", toolName: "materials_grep",
            content: [{ type: "text", text: grepOutput }], isError: false, timestamp: 2,
          }],
        });
        await tx.appendEntry(conversation.id, {
          kind: "test.assistant2",
          model: [fauxAssistantMessage("X100 报价 20 万。")],
        });
        await tx.appendEntry(conversation.id, {
          kind: OPERATOR_NOTE_KIND,
          model: [{
            role: "user",
            content: [{ type: "text", text: `${OPERATOR_NOTE_LABEL} 管理员以你的名义直接回复了这位用户，用户已经看到：\n刚才说错了，X100 企业版标准价为 18 万元（不含实施）。` }],
            timestamp: 3,
          }],
        });
        // Latest kept turn at the tail so selectCut compacts everything before it.
        await tx.appendEntry(conversation.id, {
          kind: "test.tail",
          model: [{ role: "user", content: [{ type: "text", text: "继续完善方案" }], timestamp: 4 }, fauxAssistantMessage("正在完善")],
        });

        // Active request with a deliverable slot in MemberRecordsDoc.
        const reqId = "msg:00000000-0000-4000-8000-000000000001";
        (await tx.doc(InboxDoc, conversation.id)).items = [{ requestId: reqId, content: "继续完善方案", receivedAt: 5, startedAt: 5 }];
        (await recordsOf(tx, phone)).requests[reqId] = {
          requestId: reqId,
          createdAt: 5,
          reply: { kind: "group", receiveId: "100", senderImUserId: "im-1", msgUid: "u-1", summary: "方案", receivedAt: 5 },
          notes: [],
          files: [],
          events: {},
          deliverables: [{
            id: "d1", slot: "售前方案", seq: 1, name: "售前方案.pptx",
            path: "/tmp/售前方案.pptx", size: 4096, sha256: "a".repeat(64), complete: true,
            status: "checked", checked: ["数据核对"], unchecked: [], issues: ["待补客户名称"], at: 5,
          }],
        };
      }, context);

      let promptSeen = "";
      faux.setResponses([(transcript) => {
        promptSeen = JSON.stringify(transcript.messages);
        return fauxAssistantMessage("## Goal\n整理 X100 报价与方案");
      }]);

      const usageBefore = (await opened.harness.snapshot(UsageDoc, conversation.id, context))?.models ?? {};
      expect(Object.keys(usageBefore)).toHaveLength(0);

      const taskId = await conversation.compact(undefined, context);
      const settled = await opened.harness.waitForTask(taskId, context);
      expect(settled.state.outcome.status).toBe("completed");
      if (settled.state.outcome.status === "completed" && settled.state.outcome.result.submissionId) {
        await (await opened.harness.submission(settled.state.outcome.result.submissionId, context))!.wait(context);
      }

      // Summarizer prompt received explicit override/preservation instructions, and usage was recorded.
      expect(promptSeen).toContain("以 `[人工回复]` 的口径为准");
      expect(promptSeen).toContain("售前方案");
      expect(promptSeen).toContain("报价/2026标准报价单.xlsx（Sheet: 企业版）");

      const usageAfter = (await opened.harness.snapshot(UsageDoc, conversation.id, context))?.models ?? {};
      expect(Object.values(usageAfter).reduce((sum, u) => sum + u.totalTokens, 0)).toBeGreaterThan(0);

      const view = await conversation.context(context);
      const summaryText = JSON.stringify(view.messages[0]);
      expect(summaryText).toContain("18 万元（不含实施）");
      expect(summaryText).toContain("售前方案（《售前方案.pptx》，状态：checked，未发送，问题：待补客户名称）");
      expect(summaryText).toContain("报价/2026标准报价单.xlsx（Sheet: 企业版）");

      // Carry-forward check: collectPreservedContext extracts the preserved items from an existing <summary> block too.
      const carried = collectPreservedContext([], [view.messages[0]!]);
      expect(carried.operatorReplies.some(x => x.includes("18 万元"))).toBe(true);
      expect(carried.citations).toContain("报价/2026标准报价单.xlsx（Sheet: 企业版）");
    } finally { await opened.close(); }
  });
});
