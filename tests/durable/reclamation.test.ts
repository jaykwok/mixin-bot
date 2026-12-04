import { test } from "bun:test";
import { expectAsync as expect } from "../helpers/async-expect.ts";
import { mkdir, utimes, writeFile } from "node:fs/promises";
import { existsSync } from "node:fs";
import { join } from "node:path";
import { BACKGROUND_CONTEXT as context } from "@earendil-works/chord/context";
import { createSession, type Harness } from "@earendil-works/pi-durable";
import { openGroupStorage } from "../../src/durable/sqlite.ts";
import { RESULT_CAPACITY, resultRegistration, ResultsDoc } from "../../src/durable/results/ownership.ts";
import { ResultMaintenance } from "../../src/durable/results/maintenance.ts";
import { resultReferences } from "../../src/durable/results/references.ts";
import { tempFixture } from "../helpers/temp.ts";

test("a full ownership table refuses new results until a maintenance pass frees it directly, keeping referenced results in artifactsDir", async () => {
  const f = await tempFixture("reclamation-capacity-"), session = createSession(await openGroupStorage(join(f.root, "group.sqlite")));
  const tempDir = join(f.root, "data", "tmp", "groups", "g1", "member");
  const artifactsDir = join(f.root, "data", "state", "artifacts", "groups", "g1", "member");
  const now = Date.now() - 1_000, warnings: string[] = [];
  const live = Array.from({ length: 256 }, (_, i) => `${10_000 + i}-live`);
  try {
    // Receipts beyond the kept 256 plus live records fill the table exactly.
    await session.commit(async tx => {
      const records = (await tx.doc(ResultsDoc)).calls;
      for (let i = 0; i < RESULT_CAPACITY - live.length; i++) records[`${i + 1}-old`] = { phone: "member", createdAt: 1, expiredAt: i + 2 };
      for (const name of live) records[name] = { phone: "member", createdAt: now };
    }, context);
    await mkdir(join(artifactsDir, "codemode", live[0]!, "nested"), { recursive: true });
    await mkdir(join(artifactsDir, "codemode", live[1]!, "nested"), { recursive: true });
    await mkdir(join(artifactsDir, "codemode", live[2]!, "nested"), { recursive: true });
    await expect(resultRegistration(session, context, "member", "20000-new")()).rejects.toThrow("结果归属记录已达上限");
    await resultRegistration(session, context, "member", live[0]!)(); // A repeated registration keeps its record.
    const references = resultReferences([
      { text: `see ${join(artifactsDir, "codemode", live[0]!, "nested")}` },
    ]);
    await new ResultMaintenance({ context, signal: new AbortController().signal, warn: line => warnings.push(line) })
      .member(session as unknown as Harness, "member", tempDir, now - 86_400_000, references, artifactsDir);
    const calls = (await session.snapshot(ResultsDoc, context))!.calls;
    expect(existsSync(join(artifactsDir, "codemode", live[0]!))).toBe(true);
    expect(calls[live[0]!]).toEqual({ phone: "member", createdAt: now });
    // Unreferenced directories in artifactsDir are removed directly on all platforms.
    expect(existsSync(join(artifactsDir, "codemode", live[1]!))).toBe(false);
    expect(existsSync(join(artifactsDir, "codemode", live[2]!))).toBe(false);
    expect(calls[live[1]!]!.expiredAt).toBeDefined();
    expect(calls[live[2]!]!.expiredAt).toBeDefined();
    expect(Object.values(calls).filter(call => call.expiredAt !== undefined)).toHaveLength(256);
    expect(Object.keys(calls)).toHaveLength(256 + live.length - 2);
    await resultRegistration(session, context, "member", "20000-new")();
    expect((await session.snapshot(ResultsDoc, context))!.calls["20000-new"]).toMatchObject({ phone: "member" });
    expect(warnings).toEqual([]);
  } finally { await session.close(context); await f.cleanup(); }
}, 60_000);

test("maintenance removes expired unreferenced pi-bash-*.log files while keeping referenced and recent logs", async () => {
  const f = await tempFixture("reclamation-bash-logs-"), session = createSession(await openGroupStorage(join(f.root, "group.sqlite")));
  const tempDir = join(f.root, "data", "tmp", "groups", "g1", "member");
  const artifactsDir = join(f.root, "data", "state", "artifacts", "groups", "g1", "member");
  const warnings: string[] = [];
  const now = Date.now();
  const expired = new Date(now - 3_600_000);
  const fresh = new Date(now);
  try {
    const bashLogsDir = join(artifactsDir, "bash-logs");
    await mkdir(bashLogsDir, { recursive: true });
    const expiredUnref = join(bashLogsDir, "pi-bash-deadbeef.log");
    const expiredRef = join(bashLogsDir, "pi-bash-cafebabe.log");
    const freshUnref = join(bashLogsDir, "pi-bash-12345678.log");
    const unrelated = join(bashLogsDir, "other.log");
    for (const file of [expiredUnref, expiredRef, freshUnref, unrelated]) await writeFile(file, "log output");
    await utimes(expiredUnref, expired, expired);
    await utimes(expiredRef, expired, expired);
    await utimes(unrelated, expired, expired);
    await utimes(freshUnref, fresh, fresh);

    const references = resultReferences([`Full output saved to ${expiredRef}`]);
    await new ResultMaintenance({ context, signal: new AbortController().signal, warn: line => warnings.push(line) })
      .member(session as unknown as Harness, "member", tempDir, now - 60_000, references, artifactsDir);

    expect(existsSync(expiredUnref)).toBe(false);
    expect(existsSync(expiredRef)).toBe(true);
    expect(existsSync(freshUnref)).toBe(true);
    expect(existsSync(unrelated)).toBe(true);
    expect(warnings).toEqual([]);
  } finally { await session.close(context); await f.cleanup(); }
}, 20_000);
