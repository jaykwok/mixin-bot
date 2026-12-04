import { expect, test } from "bun:test";
import { chmodSync, statSync } from "node:fs";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { Auth } from "../../console/server/auth.ts";
import type { Bundle } from "../../console/server/bundle.ts";
import { guardConfig } from "../../console/server/guard.ts";
import { startServer } from "../../console/server/server.ts";
import { assertNoBotConflict, botPorts, choosePort, DEFAULT_CONSOLE_PORT, parsePort } from "../../ops/core/console-port.ts";
import { liveInstance, prepareConsoleDir, readInstance, readSavedPort, removeInstance, savePort, writeInstance } from "../../ops/core/console-state.ts";
import { transactionDirectory } from "../../ops/lib/confirmed-transaction.ts";
import { tempFixture } from "../helpers/temp.ts";

const bundle: Bundle = { index: { path: "/", type: "text/html", body: new Uint8Array() }, assets: new Map() };

test(".console 只保存端口和实例记录，保存值无效时报错而不是改用默认值", async () => {
  const fixture = await tempFixture("console-state-");
  const dir = join(fixture.root, ".console");
  try {
    prepareConsoleDir(dir);
    prepareConsoleDir(dir);
    expect(readSavedPort(dir)).toBeNull();
    savePort(dir, 12345);
    expect(await readFile(join(dir, "port"), "utf8")).toBe("12345\n");
    expect(readSavedPort(dir)).toBe(12345);
    await writeFile(join(dir, "port"), "70000");
    expect(() => readSavedPort(dir)).toThrow(/端口无效.*--port/);

    const record = { format: 1 as const, instanceId: "a", pid: 1, port: 1, startedAt: 1, version: "1.0.0" };
    writeInstance(dir, record);
    expect(readInstance(dir)).toEqual(record);
    // A newer console replaced the record: the older one must not delete it on exit.
    removeInstance(dir, "b");
    expect(readInstance(dir)).toEqual(record);
    removeInstance(dir, "a");
    expect(readInstance(dir)).toBeNull();
    await writeFile(join(dir, "instance.json"), "{broken");
    expect(readInstance(dir)).toBeNull();
  } finally { await fixture.cleanup(); }
});

test.skipIf(process.platform === "win32")("POSIX 上 .console 为 700，组/其他用户可读写时拒绝且不自动改权限", async () => {
  const fixture = await tempFixture("console-mode-");
  const dir = join(fixture.root, ".console");
  try {
    prepareConsoleDir(dir);
    expect(statSync(dir).mode & 0o777).toBe(0o700);
    savePort(dir, 10001);
    expect(statSync(join(dir, "port")).mode & 0o777).toBe(0o600);
    chmodSync(dir, 0o750);
    expect(() => prepareConsoleDir(dir)).toThrow("组或其他用户可以访问");
    expect(statSync(dir).mode & 0o777).toBe(0o750);
  } finally { chmodSync(dir, 0o700); await fixture.cleanup(); }
});

/** A port that was free a moment ago; the guard needs the real port before binding. */
async function freePort(): Promise<number> {
  const probe = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: () => new Response() });
  const port = probe.port!;
  await probe.stop(true);
  return port;
}

test("重复启动只认仍在应答且实例编号相同的控制台，陈旧记录不算", async () => {
  const fixture = await tempFixture("console-live-");
  const dir = join(fixture.root, ".console"), port = await freePort();
  const record = (instanceId: string) => ({ format: 1 as const, instanceId, pid: process.pid, port, startedAt: Date.now(), version: "1" });
  const server = startServer({ port, guard: guardConfig(port), bundle, auth: new Auth(), instanceId: "live-id", overview: async () => { throw new Error("unused"); } });
  try {
    prepareConsoleDir(dir);
    writeInstance(dir, record("live-id"));
    expect((await liveInstance(dir))?.instanceId).toBe("live-id");
    // Same port, different instance (PID reuse or another console): not ours.
    writeInstance(dir, record("old-id"));
    expect(await liveInstance(dir)).toBeNull();
    await server.stop(true);
    writeInstance(dir, record("live-id"));
    expect(await liveInstance(dir)).toBeNull();
  } finally { await server.stop(true); await fixture.cleanup(); }
});

test("端口按 --port、保存值、默认 10001 取用，非法值直接报错", () => {
  expect(choosePort(undefined, null)).toEqual({ port: DEFAULT_CONSOLE_PORT, source: "默认值" });
  expect(choosePort(undefined, 12000)).toEqual({ port: 12000, source: "保存值" });
  expect(choosePort("13000", 12000)).toEqual({ port: 13000, source: "参数" });
  expect(parsePort(" 10001\n", "x")).toBe(10001);
  for (const bad of ["0", "65536", "080", "12a", "", "-1", "1.5"]) expect(() => choosePort(bad, null), bad).toThrow("端口无效");
});

test("保护集合包含 BOT_PORT、端口记录、未完成事务的端口；没有记录时保护部署默认值", async () => {
  const fixture = await tempFixture("console-port-");
  const root = fixture.root, state = join(root, "data", "state");
  const txRecord = {
    format: "1", operation: "deploy", snapshot: "deploy-abc123", target_sha: "a".repeat(40), original_sha: "", original_branch: "",
    original_workspace_root: "", target_workspace_root: "", was_running: "1", bot_port: "2022", reconfigure_ai: "0",
  };
  const serialize = (value: Record<string, string>) => Object.entries(value).map(([key, item]) => `${key}=${item}`).join("\n") + "\n";
  try {
    await mkdir(state, { recursive: true });
    expect([...botPorts(root, {}).keys()]).toEqual([10000]);
    await writeFile(join(state, "bot-port"), "3000\n");
    expect([...botPorts(root, {}).keys()]).toEqual([3000]);
    const withEnv = botPorts(root, { BOT_PORT: " 10001 " });
    expect(withEnv.get(10001)).toEqual(["环境变量 BOT_PORT"]);
    expect(() => assertNoBotConflict(10001, root, { BOT_PORT: "10001" })).toThrow(/控制台端口 10001 与机器人端口相同（来源：环境变量 BOT_PORT）/);
    expect(() => assertNoBotConflict(3000, root, {})).toThrow("data/state/bot-port");
    expect(() => assertNoBotConflict(10001, root, {})).not.toThrow();
    expect(() => botPorts(root, { BOT_PORT: "abc" })).toThrow("环境变量 BOT_PORT 中的端口无效");
    const snapshot = join(root, transactionDirectory("deploy-abc123"));
    await mkdir(snapshot, { recursive: true });
    await writeFile(join(state, "deploy-transaction"), "deploy-abc123");
    await writeFile(join(snapshot, "transaction"), serialize(txRecord));
    expect(botPorts(root, {}).get(2022)).toEqual(["未完成事务记录"]);
    expect(() => assertNoBotConflict(2022, root, {})).toThrow("未完成事务记录");
    await writeFile(join(snapshot, "transaction"), "format=9\n");
    expect(() => botPorts(root, {})).toThrow("未完成的事务记录无法读取");
    await writeFile(join(state, "deploy-transaction"), "");
    await writeFile(join(state, "bot-port"), "not-a-port");
    expect(() => botPorts(root, {})).toThrow("data/state/bot-port 中的端口无效");
  } finally { await fixture.cleanup(); }
});
