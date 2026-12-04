// Result ownership of codemode calls across restarts, /clear, reference protection and maintenance under service-owned
// `artifactsDir`.
import { afterAll, expect, test } from "bun:test";
import { existsSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { BACKGROUND_CONTEXT as context } from "@earendil-works/chord/context";
import { fauxAssistantMessage, fauxToolCall } from "@earendil-works/pi-ai/providers/faux";
import {
  type Conversation, defineExtension, type JsonObject, type TaskDocToken, type ToolExecutionApi, type ToolRegistration,
} from "@earendil-works/pi-durable";
import { codemodeExtension } from "../../src/durable/codemode/index.ts";
import { memberConversation } from "../../src/durable/identity.ts";
import { resultsRoot } from "../../src/durable/results/files.ts";
import { ResultMaintenance } from "../../src/durable/results/maintenance.ts";
import { registerResult, ResultsDoc } from "../../src/durable/results/ownership.ts";
import { referencedResults, resultReferences } from "../../src/durable/results/references.ts";
import { memberPlaces } from "../../src/durable/tools.ts";
import { fauxModels, type GroupHarness, openGroupHarness } from "../helpers/durable.ts";
import { appLayout, groupScope } from "../../src/core/layout.ts";
import { tempFixture } from "../helpers/temp.ts";
import { scopeOf } from "../helpers/layout.ts";

const fixture = await tempFixture("durable-codemode-ownership-");
afterAll(() => fixture.cleanup());
const GROUP = "group-a";
const PHONE = "+8613800000001";
const OUTPUT = 100_000;

type Point = "registered" | "written" | "decided";
/**
 * Where the next attempt stops until the Harness closes: after the commit that registers the result's ownership, after
 * the result file was written (before the outcome commit), or after the outcome commit.
 */
const pause: { at?: Point; reached?: PromiseWithResolvers<void>; written?: boolean; runDoc?: TaskDocToken<JsonObject>; taskId?: number } = {};
const pausing = defineExtension({
  name: "fixture.pause",
  wraps: [{
    kind: "tool",
    tool: "codemode",
    wrap: (tool: ToolRegistration) => ({
      ...tool,
      execute: (args: unknown, api: ToolExecutionApi, ctx: typeof context) => {
        const hold = async () => {
          delete pause.at;
          pause.reached!.resolve();
          await new Promise<void>((resolve) => ctx.abortSignal?.addEventListener("abort", () => resolve(), { once: true }));
          ctx.abortSignal?.throwIfAborted();
        };
        return tool.execute(args as never, new Proxy(api, {
          get(target, property) {
            if (property === "commit") {
              return async (change: (tx: unknown) => unknown, callContext: typeof context) => {
                if (pause.at === "written" && pause.written) {
                  pause.written = false;
                  await hold();
                }
                let registers = false;
                const value = await target.commit((tx) => change(new Proxy(tx, {
                  get(inner, key) {
                    if (key === "doc") {
                      return (token: TaskDocToken<JsonObject> & { definition?: { kind?: string } }, ...rest: unknown[]) => {
                        if (token.definition?.kind === ResultsDoc.definition.kind) registers = true;
                        if (token.definition?.kind === "pi.codemode.run") { pause.runDoc = token; pause.taskId = target.taskId as number; }
                        return (inner.doc as (...each: unknown[]) => unknown).call(inner, token, ...rest);
                      };
                    }
                    const each = Reflect.get(inner, key, inner);
                    return typeof each === "function" ? each.bind(inner) : each;
                  },
                })) as never, callContext);
                if (registers && pause.at === "registered") await hold();
                if (registers && pause.at === "written") pause.written = true;
                if (pause.at === "decided" && typeof value === "object" && value !== null && "output" in value) await hold();
                return value;
              };
            }
            const value = Reflect.get(target, property, target);
            return typeof value === "function" ? value.bind(target) : value;
          },
        }), ctx);
      },
    }),
  }],
});

type Run = {
  group: GroupHarness; conversation: Conversation; tempDir: string; artifactsDir: string; name: string;
  result: { details?: { fullOutputPath?: string } }; outputDirs: (string | undefined)[];
};

let databases = 0;
/** A codemode call writing a full output file, stopped at each of `points` in turn (a restart after each). */
async function run(points: Point[]): Promise<Run> {
  const { models, faux, model } = fauxModels();
  const root = join(fixture.root, `run-${++databases}`);
  const members = { layout: appLayout(join(root, "data")), scope: groupScope(GROUP) };
  const open = () => openGroupHarness(join(root, "db.sqlite"), models, { extensions: [pausing, codemodeExtension({ members })] });
  let group = await open();
  const { conversation } = await memberConversation(group.harness, scopeOf(GROUP), PHONE, { model }, context);
  const id = "cm-files";
  faux.setResponses([fauxAssistantMessage([fauxToolCall("codemode", { code: `text("x".repeat(${OUTPUT}));` }, { id })], { stopReason: "toolUse" })]);
  const outputDirs: (string | undefined)[] = [];
  for (const [index, point] of points.entries()) {
    pause.at = point;
    pause.written = false;
    pause.reached = Promise.withResolvers<void>();
    if (index === 0) await conversation.submit({ type: "input", content: "运行脚本" }, context);
    await pause.reached.promise;
    outputDirs.push((await group.harness.snapshot(pause.runDoc!, pause.taskId as never, context) as { outputDir?: string } | undefined)?.outputDir);
    await group.close();
    group = await open();
    group.harness.resume();
  }
  faux.setResponses([fauxAssistantMessage("好的")]);
  const again = (await group.harness.conversation(conversation.id, context))!;
  await again.waitForIdle(context);
  const entry = (await again.entries({}, 1000, undefined, context)).items
    .find((each) => each.kind === "pi.tool-result" && (each.model?.[0] as { toolCallId?: string })?.toolCallId === id);
  const result = entry?.model?.[0] as Run["result"];
  const places = memberPlaces(members, members.scope, PHONE);
  return {
    group,
    conversation: again,
    tempDir: places.tempDir,
    artifactsDir: places.artifactsDir!,
    name: Object.keys((await group.harness.snapshot(ResultsDoc, context))!.calls)[0]!,
    result,
    outputDirs,
  };
}

for (const point of ["registered", "written", "decided"] as const) {
  test(`stopped at ${point}: result files live under service-owned artifactsDir, stay registered, and clean up once unreferenced`, async () => {
    const ran = await run([point]);
    const { group, tempDir, artifactsDir, name, result } = ran;
    try {
      const record = (await group.harness.snapshot(ResultsDoc, context))!.calls[name]!;
      expect(record.phone).toBe(PHONE);
      const path = result.details!.fullOutputPath!;
      expect(dirname(path)).toBe(join(resultsRoot(artifactsDir), name));
      expect((await readFile(path, "utf8")).length).toBe(OUTPUT);
      expect([...referencedResults(artifactsDir, [name], resultReferences([result]))]).toEqual([name]);

      const warnings: string[] = [];
      const maintenance = new ResultMaintenance({ context, signal: new AbortController().signal, warn: (line) => warnings.push(line) });
      await maintenance.member(group.harness, PHONE, tempDir, Date.now() + 1_000, resultReferences([result]), artifactsDir);
      expect(existsSync(path)).toBe(true);
      expect((await group.harness.snapshot(ResultsDoc, context))!.calls[name]!.expiredAt).toBeUndefined();

      await maintenance.member(group.harness, PHONE, tempDir, Date.now() + 1_000, resultReferences([]), artifactsDir);
      expect(existsSync(dirname(path))).toBe(false);
      expect((await group.harness.snapshot(ResultsDoc, context))!.calls[name]!.expiredAt).toBeNumber();
      expect(warnings).toEqual([]);
    } finally { await group.close(); }
  }, 60_000);
}

test("result ownership records are idempotent for the owner and refuse another member", async () => {
  const { models } = fauxModels();
  const group = await openGroupHarness(join(fixture.root, "records.sqlite"), models, {});
  try {
    const register = (name: string, phone: string) => group.harness.commit((tx) => registerResult(tx, name, phone), context);
    const record = async (name: string) => (await group.harness.snapshot(ResultsDoc, context))!.calls[name];
    await register("1-cm", PHONE);
    const registered = await record("1-cm");
    await register("1-cm", PHONE);
    expect(await record("1-cm")).toEqual(registered);
    await expect(register("1-cm", "+8613800000002")).rejects.toThrow("结果归属记录属于另一成员");
  } finally { await group.close(); }
});
