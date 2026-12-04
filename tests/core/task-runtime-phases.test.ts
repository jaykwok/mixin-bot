import { expect, test } from "bun:test";
import type { Receipt } from "../../src/contracts/task-receipt.ts";
import type { IsolatedTask, RootlessTasks } from "../../src/core/rootless-tasks.ts";
import { finishTask } from "../../src/core/task-backend.ts";
import { TaskPaths, type TaskDeployment } from "../../src/core/task-deployment.ts";
import * as phases from "../../src/core/task-runtime/phases.ts";
import { expectAsync } from "../helpers/async-expect.ts";

const evidence = { dev: "1", ino: "2", uid: 0, fingerprint: "f".repeat(64), bytes: 0, files: 1, newest: 0 };
const base = { version: 1 as const, id: "00000000-0000-4000-8000-000000000000", nonce: "n".repeat(64), manager: "m", daemon: "d", image: "i",
  temp: "/t", createdAt: 1, pid: 2, ownerEpoch: "e" };
const fresh = (): Receipt => phases.reserved(base, "results", "1-result");
const active = () => {
  const receipt = fresh();
  phases.entityRegistered(receipt, { dev: 1n, ino: 2n }, { dev: 1n, ino: 3n });
  phases.allocationStep(receipt, "marker-written"); phases.allocationStep(receipt, "work-created"); phases.activated(receipt);
  return receipt;
};

test("a reserved receipt keeps the saved payload's field order", () => {
  expect(Object.keys(fresh())).toEqual(["version", "id", "nonce", "manager", "daemon", "image", "temp", "createdAt", "pid", "ownerEpoch",
    "phase", "allocation", "containers", "pendingNames", "mounts", "role", "resultName"]);
  expect(Object.keys(phases.reserved(base, "worker"))).not.toContain("resultName");
});

test("allocation steps run in order and a worker may start only after work exists", () => {
  const receipt = fresh();
  expect(() => phases.activated(receipt)).toThrow("启动");
  expect(() => phases.allocationStep(receipt, "marker-written")).toThrow("分配步骤 marker-written");
  phases.entityRegistered(receipt, { dev: 1n, ino: 2n }, { dev: 1n, ino: 3n });
  expect([receipt.parentIdentity, receipt.identity, receipt.allocation]).toEqual([{ dev: "1", ino: "2" }, { dev: "1", ino: "3" }, { step: "entity-registered" }]);
  expect(() => phases.allocationStep(receipt, "work-created")).toThrow("分配步骤 work-created");
  phases.allocationStep(receipt, "marker-written"); phases.allocationStep(receipt, "work-created"); phases.activated(receipt);
  expect(receipt.phase).toBe("active");
  expect(() => phases.allocationStep(receipt, "work-created")).toThrow();
});

test("an allocation failure is recorded from allocating or an unsaved activation only", () => {
  const allocating = fresh();
  phases.allocationFailed(allocating, new Error("x".repeat(5000)));
  expect([allocating.phase, allocating.allocation!.error!.length]).toEqual(["allocation-failed", 4096]);
  const activating = active();
  phases.allocationFailed(activating, "active-save");
  expect(activating.phase).toBe("allocation-failed");
  const stopped = active(); phases.stopping(stopped);
  expect(() => phases.allocationFailed(stopped, "late")).toThrow("记录分配失败");
});

test("writer retirement never downgrades a saved deletion or archive intent", () => {
  const receipt = active();
  expect(() => phases.reclaiming(receipt)).toThrow("开始回收");
  phases.stopping(receipt); expect(receipt.phase).toBe("stopping");
  expect(() => phases.reclaiming(receipt)).toThrow("开始回收");
  phases.writersReaped(receipt); phases.reclaiming(receipt);
  phases.stopping(receipt); phases.writersReaped(receipt);
  expect(receipt.phase).toBe("reclaiming");
  phases.reclaiming(receipt); phases.removed(receipt);
  expect(() => phases.removed(receipt)).toThrow("确认回收");

  const archive = active();
  phases.stopping(archive); phases.writersReaped(archive);
  expect(() => phases.archived(archive)).toThrow("确认归档");
  phases.archiving(archive, "/a", evidence);
  expect(() => phases.archiving(archive, "/b", evidence)).toThrow("开始归档");
  phases.stopping(archive); phases.writersReaped(archive);
  expect([archive.phase, archive.archive]).toEqual(["archiving", { destination: "/a", evidence }]);
  expect(() => phases.reclaiming(archive)).toThrow("开始回收");
  phases.archived(archive);
  expect(archive.phase).toBe("archived");
});

test("a deferred sweep attempt waits one minute", () => {
  const receipt = active();
  phases.retryLater(receipt, "task-owner-live", 1000);
  expect(receipt.reclamation).toEqual({ attemptedAt: 1000, nextAttemptAt: 61_000, reason: "task-owner-live" });
});

test("finishTask seals every task, reclaims only what delivers nothing, and never reclaims when seal fails", async () => {
  const make = (sealError?: Error) => {
    const calls: string[] = [];
    const task = { id: "task-1", async seal(options?: { discardScratch: boolean }) {
      calls.push("seal:" + (options?.discardScratch ? "discard-scratch" : "keep-scratch"));
      if (sealError) throw sealError;
    } } as unknown as IsolatedTask;
    const backend = { async reclaim(id: string) { calls.push("reclaim:" + id); } } as unknown as RootlessTasks;
    return { task, backend, calls };
  };
  for (const [outcome, expected] of [
    ["keep", ["seal:keep-scratch"]],
    ["keep-outputs", ["seal:discard-scratch"]],
    ["discard", ["seal:keep-scratch", "reclaim:task-1"]],
  ] as const) {
    const { task, backend, calls } = make();
    await finishTask(backend, task, outcome);
    expect(calls).toEqual([...expected]);
  }
  const failing = make(new Error("writers still running"));
  await expectAsync(finishTask(failing.backend, failing.task, "discard")).rejects.toThrow("writers still running");
  expect(failing.calls).toEqual(["seal:keep-scratch"]);
});

test("task deployment translates registered roots, owns its snapshot and refuses unsafe mounts or mismatched images", () => {
  const image = "sha256:" + "a".repeat(64);
  const manifest = (): TaskDeployment => ({
    version: 1, image, mounts: [{ manager: "/app/data", daemon: "/srv/bot/data" }, { manager: "/app/groups", daemon: "/srv/groups" }],
    imagePaths: ["/app/src/agent/python", "/app/src/agent/modules/document-work", "/usr/local/bin/bun"],
  });
  const paths = new TaskPaths(manifest(), image);
  expect(paths.source("/app/data/groups/member/.isolated-work/id/work")).toBe("/srv/bot/data/groups/member/.isolated-work/id/work");
  expect(paths.source("/app/groups")).toBe("/srv/groups");
  for (const path of ["/app/database", "/app", "/unregistered", "/app/data/../secret", "/app/data//member", "/app/data/"]) expect(() => paths.source(path)).toThrow();
  expect(paths.suppliedByImage("/app/src/agent/python/extract_document.py")).toBe(true);
  expect(paths.suppliedByImage("/usr/local/bin/bun")).toBe(true);
  expect(paths.suppliedByImage("/app/src/agent/python-other")).toBe(false);
  expect(() => paths.source("/usr/local/bin/bun")).toThrow();
  const input = manifest(), owned = new TaskPaths(input, image);
  expect(new TaskPaths({ ...input, mounts: [...input.mounts].reverse(), imagePaths: [...input.imagePaths].reverse() }, image).identity).toBe(owned.identity);
  input.mounts[0]!.daemon = "/elsewhere";
  expect(owned.source("/app/data/owned")).toBe("/srv/bot/data/owned");
  expect(new TaskPaths(input, image).identity).not.toBe(owned.identity);
  expect(new TaskPaths({ ...manifest(), imagePaths: [] }, image).identity).not.toBe(owned.identity);
  const upgradedImage = "sha256:" + "b".repeat(64);
  expect(new TaskPaths({ ...manifest(), image: upgradedImage }, upgradedImage).identity).toBe(owned.identity);
  for (const mounts of [
    [{ manager: "/", daemon: "/srv" }], [{ manager: "/app/data", daemon: "/" }], [{ manager: "/app/data", daemon: "/srv,readonly" }],
    [{ manager: "/app/data\n", daemon: "/srv" }], [{ manager: "/app/data", daemon: "/srv/../elsewhere" }],
    [{ manager: "/app/data", daemon: "/srv/a" }, { manager: "/app/data/sub", daemon: "/srv/b" }],
    [{ manager: "/app/a", daemon: "/srv" }, { manager: "/app/b", daemon: "/srv/sub" }],
  ]) expect(() => new TaskPaths({ ...manifest(), mounts }, image)).toThrow();
  for (const imagePaths of [["/app"], ["/app/data/sub"], ["/image", "/image/sub"], ["/image", "/image"]]) expect(() => new TaskPaths({ ...manifest(), imagePaths }, image)).toThrow();
  expect(() => new TaskPaths({ ...manifest(), image: upgradedImage }, image)).toThrow();
  expect(() => new TaskPaths({ ...manifest(), mounts: [] }, image)).toThrow();
});
