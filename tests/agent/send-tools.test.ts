import { archiveFixture as rm, testTempDir as tmpdir } from "../helpers/temp.ts";
import { describe, expect, test } from "bun:test";
import { existsSync } from "node:fs";
import { mkdtemp, mkdir, writeFile } from "node:fs/promises";

import { join } from "node:path";
import { formatSize } from "@earendil-works/pi-coding-agent";
import { resolveSource, sendTools, stagedFilename, truncateUtf8Filename, type SendToolsOptions } from "../../src/agent/send-tools.ts";
import { runMemberTool, toolNamed } from "../helpers/member-tools.ts";
import { createOutboundNotes, recordingChannel } from "../helpers/outbound-notes.ts";
import { NATIVE_FILE_MAX_BYTES } from "../../src/core/config.ts";
import type { RelayConfig } from "../../src/integrations/relay.ts";
import { openRelayIndex, type RelayIndex } from "../../src/integrations/relay-index.ts";

const RELAY: RelayConfig = {
  provider: "s3", endpoint: "https://s3.example.test", region: "test-region", bucket: "test-bucket",
  accessKeyId: "bot", secretAccessKey: "secret", prefix: "relay/", forcePathStyle: false,
  maxMB: 2048, expireHours: 2, cleanupGraceMinutes: 30,
};

/** 一个刚好越过 IM 单条附件上限的文件，用来触发外链分支。 */
async function writeOversizedFile(dir: string, name: string): Promise<string> {
  const path = join(dir, name);
  await writeFile(path, Buffer.alloc(NATIVE_FILE_MAX_BYTES + 1024));
  return path;
}

async function indexFor(root: string, opened: RelayIndex[]) { const index = await openRelayIndex(join(root, "relay.sqlite")); opened.push(index); return index; }

/** send_image or send_file for one reply target, the way durable/send.ts gives each call its context. */
function sendTool(name: "send_image" | "send_file", { relay, ...context }: SendToolsOptions) {
  return toolNamed(sendTools(relay, () => context), name);
}

describe("attachment send tools", () => {
  test("honors the Pi tool abort signal before downloading", async () => {
    const opened: RelayIndex[] = [];
    const originalFetch = globalThis.fetch;
    let fetched = false;
    globalThis.fetch = (async () => {
      fetched = true;
      throw new Error("fetch should not run");
    }) as unknown as typeof fetch;

    const controller = new AbortController();
    controller.abort();
    const imageTool = sendTool("send_image", {
      channel: recordingChannel().channel,
      workspaceDir: ".",
      tempDir: ".",
      notes: createOutboundNotes(),
    });

    try {
      await expect(
        runMemberTool(imageTool, { source: "https://example.com/image.png" }, { signal: controller.signal })
      ).rejects.toThrow();
      expect(fetched).toBe(false);
    } finally {
      for (const index of opened) index.close();
      globalThis.fetch = originalFetch;
    }
  });

  test("a remote source is only fetched from a public address: loopback, private and metadata addresses are refused without a request", async () => {
    let hits = 0;
    const server = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch() { hits++; return new Response("internal"); } });
    const recording = recordingChannel();
    try {
      for (const name of ["send_image", "send_file"] as const) {
        const tool = sendTool(name, { channel: recording.channel, workspaceDir: ".", tempDir: ".", notes: createOutboundNotes() });
        for (const source of [`http://127.0.0.1:${server.port}/report.png`, `http://localhost:${server.port}/report.png`, "http://169.254.169.254/latest/meta-data/",
          "http://192.168.1.10/share/report.png", `http://[::1]:${server.port}/report.png`]) {
          await expect(runMemberTool(tool, { source }), source).rejects.toThrow("非公网");
        }
        await expect(runMemberTool(tool, { source: `http://user:secret@127.0.0.1:${server.port}/report.png` })).rejects.toThrow("不含凭据");
      }
      expect(hits).toBe(0);
    } finally { await server.stop(true); }
  });

  test("relays an oversized local file and posts the link to the group", async () => {
    const root = await mkdtemp(join(tmpdir(), "mixin-bot-relay-"));
    const workspace = join(root, "workspace");
    const userTemp = join(root, "user-tmp");
    await Promise.all([mkdir(workspace), mkdir(userTemp)]);

    const opened: RelayIndex[] = [];
    const originalFetch = globalThis.fetch;
    const requests: { url: string; method?: string; auth?: string }[] = [];
    globalThis.fetch = (async (input: Parameters<typeof fetch>[0], init?: RequestInit) => {
      const url = String(input);
      const headers = new Headers(init?.headers);
      requests.push({
        url,
        method: init?.method,
        auth: headers.get("authorization") ?? undefined,
      });
      // S3 上传后必须核验对象大小。
      if (init?.method === "PUT") return new Response(null, { status: 201 });
      if (init?.method === "HEAD") return new Response(null, { status: 200, headers: { "Content-Length": String(NATIVE_FILE_MAX_BYTES + 1024) } });
      return new Response(JSON.stringify({ ok: true, code: 200 }), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      });
    }) as unknown as typeof fetch;

    try {
      await writeOversizedFile(workspace, "report.bin");
      const notes = createOutboundNotes();
      const fileTool = sendTool("send_file", {
        channel: recordingChannel().channel,
        notes,
        workspaceDir: workspace,
        tempDir: userTemp,
        relay: RELAY,
        // 用临时索引，别把测试产物写进仓库的 data/runtime。
        relayIndex: await indexFor(root, opened),
      });

      const result = await runMemberTool(fileTool, { source: "report.bin" });

      const put = requests.find((r) => r.method === "PUT")!;
      expect(put).toBeDefined();
      expect(new URL(put.url).hostname).toBe("test-bucket.s3.example.test");
      // 对象名不可枚举，且保留原文件名便于人辨认。
      expect(put.url).toContain("report.bin");
      expect(new URL(put.url).pathname).toMatch(/^\/relay\/\d{8}-[0-9a-f-]+\/report.bin$/);
      expect(new URL(put.url).searchParams.get("X-Amz-Algorithm")).toBe("AWS4-HMAC-SHA256");
      expect(put.auth).toBeUndefined();

      const details = result.details as { url: string; mode: string };
      expect(details.mode).toBe("relay");
      expect(new URL(details.url).hostname).toBe("test-bucket.s3.example.test");

      // 链接交给运行时保存，最终回复之后作为单独一条文本发出；工具自己不发消息。
      const drained = notes.peek();
      expect(drained).toHaveLength(1);
      expect(drained[0]).toContain(details.url);
      expect(requests.some((r) => r.method === "POST")).toBe(false);
      // 附件上传端点不该被碰过——大文件根本没进 IM 的通道。
      expect(requests.some((r) => r.url.includes("upload"))).toBe(false);
      expect(drained[0]).toContain("（北京时间）前下载");
      // 工具结果里不再重复给出 URL，免得模型照抄一遍、同一条消息出现两个地址。
      const text = (result.output![0] as { text: string }).text;
      expect(text).not.toContain(details.url);
      expect(text).toContain("重复粘贴");
    } finally {
      for (const index of opened) index.close();
      globalThis.fetch = originalFetch;
      await rm(root, { recursive: true, force: true });
    }
  }, 20_000);

  test("announces a signed GET link with its expiry before it and persists only its unsigned identity", async () => {
    const root = await mkdtemp(join(tmpdir(), "mixin-bot-relay-sign-"));
    const workspace = join(root, "workspace");
    const userTemp = join(root, "user-tmp");
    await Promise.all([mkdir(workspace), mkdir(userTemp)]);

    const opened: RelayIndex[] = [];
    const originalFetch = globalThis.fetch;
    globalThis.fetch = (async (_input: Parameters<typeof fetch>[0], init?: RequestInit) => {
      if (init?.method === "PUT") {
        return new Response(null, { status: 201 });
      }
      return new Response(null, { status: 200, headers: { "Content-Length": String(NATIVE_FILE_MAX_BYTES + 1024) } });
    }) as unknown as typeof fetch;

    try {
      await writeOversizedFile(workspace, "report.bin");
      const notes = createOutboundNotes();
      const fileTool = sendTool("send_file", {
        channel: recordingChannel().channel,
        notes,
        workspaceDir: workspace,
        tempDir: userTemp,
        relay: { ...RELAY, expireHours: 8 },
        relayIndex: await indexFor(root, opened),
      });

      await runMemberTool(fileTool, { source: "report.bin" });

      // 到期时文件会被删掉，事后没有补救途径；群里必须当场看到期限。签名链接很长，
      // 客户端会折叠它后面的内容，所以期限写在链接前面、链接放最后一行。
      const announcement = notes.peek()[0]!;
      expect(announcement).toContain("X-Amz-Signature=");
      expect(announcement).toContain("（北京时间）前下载");
      expect(announcement).toContain("过期后链接失效");
      const lines = announcement.split("\n");
      expect(lines.at(-1)).toStartWith("https://");
      expect(lines.findIndex((line) => line.includes("前下载"))).toBeLessThan(lines.length - 1);
      expect(notes.references()).toHaveLength(1);
      expect(notes.references()[0]!.reference.url).not.toContain("X-Amz-");
    } finally {
      for (const index of opened) index.close();
      globalThis.fetch = originalFetch;
      await rm(root, { recursive: true, force: true });
    }
  }, 20_000);

  test("rejects an oversized local file when no relay is configured", async () => {
    const root = await mkdtemp(join(tmpdir(), "mixin-bot-norelay-"));
    const workspace = join(root, "workspace");
    const userTemp = join(root, "user-tmp");
    await Promise.all([mkdir(workspace), mkdir(userTemp)]);

    const opened: RelayIndex[] = [];
    const originalFetch = globalThis.fetch;
    let fetched = false;
    globalThis.fetch = (async () => {
      fetched = true;
      throw new Error("fetch should not run");
    }) as unknown as typeof fetch;

    try {
      await writeOversizedFile(workspace, "report.bin");
      const fileTool = sendTool("send_file", {
        channel: recordingChannel().channel,
        notes: createOutboundNotes(),
        workspaceDir: workspace,
        tempDir: userTemp,
      });

      // 未配置外链时的完整契约：报错、说人话、不发任何网络请求、不承诺做不到的事。
      const error = await runMemberTool(fileTool, { source: "report.bin" })
        .then(
          () => null,
          (e: unknown) => e as Error
        );
      expect(error).toBeInstanceOf(Error);
      // 这句话会被模型转述进群里：要有人能读的单位，不能是原始字节数。
      expect(error!.message).toContain(formatSize(NATIVE_FILE_MAX_BYTES));
      expect(error!.message).not.toContain(String(NATIVE_FILE_MAX_BYTES));
      // 工具描述不能提外链，否则模型会向用户承诺一个不存在的能力。
      expect(fileTool.description).not.toContain("外链");
      expect(fileTool.description).not.toContain("链接");
      // 特性关闭时不该留下任何痕迹。
      expect(existsSync(join(root, "relay-index.jsonl"))).toBe(false);
      expect(fetched).toBe(false);
    } finally {
      for (const index of opened) index.close();
      globalThis.fetch = originalFetch;
      await rm(root, { recursive: true, force: true });
    }
  }, 20_000);

  test("keeps the workspace boundary on the relay path", async () => {
    const root = await mkdtemp(join(tmpdir(), "mixin-bot-relay-guard-"));
    const workspace = join(root, "workspace");
    const userTemp = join(root, "user-tmp");
    const outside = join(root, "outside");
    await Promise.all([mkdir(workspace), mkdir(userTemp), mkdir(outside)]);

    const opened: RelayIndex[] = [];
    const originalFetch = globalThis.fetch;
    let fetched = false;
    globalThis.fetch = (async () => {
      fetched = true;
      throw new Error("fetch should not run");
    }) as unknown as typeof fetch;

    try {
      const outsideFile = await writeOversizedFile(outside, "secret.bin");
      const fileTool = sendTool("send_file", {
        channel: recordingChannel().channel,
        notes: createOutboundNotes(),
        workspaceDir: workspace,
        tempDir: userTemp,
        relay: RELAY,
        relayIndex: await indexFor(root, opened),
      });

      await expect(
        runMemberTool(fileTool, { source: outsideFile })
      ).rejects.toThrow("只能发送");
      expect(fetched).toBe(false);
    } finally {
      for (const index of opened) index.close();
      globalThis.fetch = originalFetch;
      await rm(root, { recursive: true, force: true });
    }
  }, 20_000);

  test("resolveSource accepts files inside extraRoots (artifactsDir) and ignores missing extraRoots", async () => {
    const root = await mkdtemp(join(tmpdir(), "mixin-bot-extraroots-"));
    const workspace = join(root, "workspace");
    const userTemp = join(root, "user-tmp");
    const artifacts = join(root, "artifacts");
    const missingExtra = join(root, "not-created-yet");
    const outside = join(root, "outside");
    await Promise.all([mkdir(workspace), mkdir(userTemp), mkdir(artifacts), mkdir(outside)]);
    try {
      const artifactFile = join(artifacts, "generated.txt");
      const outsideFile = join(outside, "secret.txt");
      await writeFile(artifactFile, "artifact payload");
      await writeFile(outsideFile, "secret");

      const resolved = await resolveSource(artifactFile, workspace, userTemp, undefined, [missingExtra, artifacts]);
      expect(resolved).toMatchObject({ kind: "local", size: 16 });
      await expect(resolveSource(outsideFile, workspace, userTemp, undefined, [missingExtra, artifacts])).rejects.toThrow("只能发送");
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  test("send_file supports 1-step check + send via registerChecked and pure prepareArguments normalization", async () => {
    const root = await mkdtemp(join(tmpdir(), "mixin-bot-onestep-"));
    const workspace = join(root, "workspace");
    const userTemp = join(root, "user-tmp");
    const artifacts = join(root, "artifacts");
    await Promise.all([mkdir(workspace), mkdir(userTemp), mkdir(artifacts)]);
    try {
      const snapshotPath = join(artifacts, "方案.docx");
      await writeFile(snapshotPath, "checked docx bytes");
      const recording = recordingChannel();
      const calls: unknown[] = [];
      const fileTool = sendTool("send_file", {
        channel: recording.channel,
        notes: createOutboundNotes(),
        workspaceDir: workspace,
        tempDir: userTemp,
        extraRoots: [artifacts],
        registerChecked: async (input) => {
          calls.push(input);
          if (input.deliverable === "incomplete") throw new Error("文件结构不完整，不能发送");
          return { path: snapshotPath, name: "方案.docx" };
        },
      });

      const frozenArgs = Object.freeze({
        deliverable: " 方案 ",
        checked: " 数据已与报价表核对 ",
        unchecked: [" 版式 "],
        filename: "   ",
      });
      const prepared = fileTool.prepareArguments!(frozenArgs);
      expect(frozenArgs.checked).toBe(" 数据已与报价表核对 ");
      expect(prepared).toEqual({
        deliverable: "方案",
        checked: ["数据已与报价表核对"],
        unchecked: ["版式"],
      });

      const sent = await runMemberTool(fileTool, prepared);
      expect(calls).toEqual([{
        deliverable: "方案",
        checked: ["数据已与报价表核对"],
        unchecked: ["版式"],
        issues: [],
      }]);
      expect(sent.details).toEqual({ name: "方案.docx" });
      expect(recording.sent).toHaveLength(1);
      expect(recording.sent[0]).toMatchObject({ kind: "file", name: "方案.docx" });

      // Incomplete file refused by registerChecked never reaches channel.file.
      await expect(runMemberTool(fileTool, { deliverable: "incomplete", checked: ["数据核对"] })).rejects.toThrow("结构不完整");
      expect(recording.sent).toHaveLength(1);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  test("truncates filenames by UTF-8 bytes preserving extensions and surrogate pairs, and stages copies with UUID names", async () => {
    const cjk = `${"量子密信产品解决方案".repeat(10)}.docx`;
    const cappedCjk = truncateUtf8Filename(cjk, 200);
    expect(Buffer.byteLength(cappedCjk, "utf8")).toBeLessThanOrEqual(200);
    expect(cappedCjk.endsWith(".docx")).toBe(true);

    const emoji = `${"😀".repeat(80)}.png`;
    const cappedEmoji = truncateUtf8Filename(emoji, 200);
    expect(Buffer.byteLength(cappedEmoji, "utf8")).toBeLessThanOrEqual(200);
    expect(cappedEmoji.endsWith(".png")).toBe(true);
    expect(Buffer.from(cappedEmoji, "utf8").toString("utf8")).toBe(cappedEmoji);

    const staged = stagedFilename(cjk);
    expect(staged).toMatch(/^[0-9a-f-]{36}\.docx$/);
    const longExtStaged = stagedFilename(`file.${"中".repeat(50)}`);
    expect(Buffer.byteLength(longExtStaged, "utf8")).toBeLessThanOrEqual(68);
    expect(Buffer.from(longExtStaged, "utf8").toString("utf8")).toBe(longExtStaged);

    const root = await mkdtemp(join(tmpdir(), "mixin-bot-utf8name-"));
    const workspace = join(root, "workspace"), userTemp = join(root, "tmp");
    await Promise.all([mkdir(workspace), mkdir(userTemp)]);
    try {
      await writeFile(join(workspace, "a.docx"), "payload");
      const recording = recordingChannel();
      const fileTool = sendTool("send_file", {
        channel: recording.channel,
        notes: createOutboundNotes(),
        workspaceDir: workspace,
        tempDir: userTemp,
      });
      await runMemberTool(fileTool, { source: "a.docx", filename: cjk });
      expect(recording.sent).toHaveLength(1);
      expect(Buffer.byteLength(recording.sent[0]!.name, "utf8")).toBeLessThanOrEqual(200);
      expect(recording.sent[0]!.name.endsWith(".docx")).toBe(true);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  test("send_file with both deliverable and existing source compares file digest rather than basename", async () => {
    const root = await mkdtemp(join(tmpdir(), "mixin-bot-both-"));
    const workspace = join(root, "workspace"), userTemp = join(root, "tmp"), artifacts = join(root, "artifacts");
    await Promise.all([mkdir(workspace), mkdir(userTemp), mkdir(artifacts)]);
    try {
      const registeredPath = join(artifacts, "方案.docx");
      const differentSameName = join(userTemp, "方案.docx");
      const identicalOtherName = join(userTemp, "副本.docx");
      await writeFile(registeredPath, "registered-bytes");
      await writeFile(differentSameName, "different-bytes!");
      await writeFile(identicalOtherName, "registered-bytes");
      const recording = recordingChannel();
      const fileTool = sendTool("send_file", {
        channel: recording.channel,
        notes: createOutboundNotes(),
        workspaceDir: workspace,
        tempDir: userTemp,
        extraRoots: [artifacts],
        deliverable: async (name) => {
          if (name.includes("方案")) return { path: registeredPath, name: "方案.docx" };
          throw new Error("missing");
        },
      });
      await expect(runMemberTool(fileTool, { deliverable: "方案", source: differentSameName })).rejects.toThrow("source 和 deliverable 填其中一个");
      await expect(runMemberTool(fileTool, { deliverable: "方案", source: "https://example.com/方案.docx" })).rejects.toThrow("source 和 deliverable 填其中一个");
      await runMemberTool(fileTool, { deliverable: "方案", source: identicalOtherName });
      expect(recording.sent).toHaveLength(1);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });
});
