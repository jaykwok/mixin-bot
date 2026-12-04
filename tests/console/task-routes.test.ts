import { expect, spyOn, test } from "bun:test";
import { randomUUID } from "node:crypto";
import { appendFileSync, readFileSync, readdirSync, utimesSync, writeFileSync } from "node:fs";
import { basename, join } from "node:path";
import { AuditLog } from "../../console/server/audit.ts";
import { Auth } from "../../console/server/auth.ts";
import { guardConfig } from "../../console/server/guard.ts";
import { PlanStore } from "../../ops/core/plans.ts";
import { createHandler } from "../../console/server/server.ts";
import { taskRoutes } from "../../console/server/task-routes.ts";
import { TaskStore, type TaskObservers, type TaskRequest } from "../../ops/core/tasks.ts";
import { tempFixture } from "../helpers/temp.ts";

const actor = { pid: 1, startedAt: "fixture" };
async function setup(cleanup?: (request: TaskRequest) => Promise<void>) {
  const fixture = await tempFixture("console-task-http-");
  const time = { at: 1000, scope: "first", hosting: true, launches: 0, accept: true, current: true, replaceDuringHosting: false };
  const tasks = new TaskStore(join(fixture.root, ".console"), () => time.at);
  const plans = new PlanStore(join(fixture.root, ".console"), async () => ({ facts: { project: fixture.root, platform: process.platform,
    identity: "test", head: "head", protocol: 1, runState: "stopped", scope: time.scope }, summary: ["停止机器人"] }), () => time.at);
  const observers: TaskObservers = { hosting: async () => ({ state: "running", executor: actor }), needsRecovery: async () => false };
  const auth = new Auth({ exchangeMs: 60_000, idleMs: 30_000, absoluteMs: 999_999 }, () => time.at);
  const login = auth.exchange(auth.issueToken().token)!;
  const handler = createHandler({ port: 10001, guard: guardConfig(10001), auth, instanceId: "fixture", overview: async () => { throw new Error("unused"); },
    bundle: { index: { path: "/", type: "text/html", body: new Uint8Array() }, assets: new Map() },
    routes: taskRoutes({ tasks, plans, observers, audit: new AuditLog(join(fixture.root, ".console/audit")),
      current: () => time.current, cleanup,
      hosting: async () => { if (time.replaceDuringHosting) time.current = false; return time.hosting ? { ok: true, mechanism: "systemd-system", facts: [] } : { ok: false, reason: "没有 systemd", facts: [] }; },
      launch: async id => { time.launches++; if (time.accept) tasks.accept(id, actor); else { time.at += 20_000; tasks.abandon(id); } },
    }),
  });
  const request = (path: string, body?: unknown, headers: Record<string, string> = {}, signal?: AbortSignal) => handler(new Request(`http://127.0.0.1:10001${path}`, {
    method: body === undefined ? "GET" : "POST", body: body === undefined ? undefined : JSON.stringify(body), signal,
    headers: { Host: "127.0.0.1:10001", Origin: "http://127.0.0.1:10001", "X-Console-Request": "1", "Content-Type": "application/json", cookie: `${auth.cookieName}=${login.sessionId}`, ...headers },
  }));
  const plan = async () => (await (await request("/api/plans", { operation: "stop", params: {} })).json()) as { id: string };
  return { fixture, time, tasks, request, plan, auth, observers };
}

test("清理历史接口删除已结束的失败和成功记录，保留运行任务，写入审计并阻止旧提交重放", async () => {
  const h = await setup();
  try {
    const firstPlan = await h.plan();
    const first = await (await h.request("/api/tasks", { plan: firstPlan.id, key: "clear-success" })).json() as { id: string };
    const second = await (await h.request("/api/tasks", { plan: (await h.plan()).id, key: "clear-failed" })).json() as { id: string };
    const running = await (await h.request("/api/tasks", { plan: (await h.plan()).id, key: "clear-running" })).json() as { id: string };
    h.tasks.finish(first.id, { outcome: "success", exitCode: 0, finalState: "stopped", message: "done" });
    h.tasks.finish(second.id, { outcome: "failed", exitCode: 1, finalState: "stopped", message: "failed" });
    h.observers.hosting = async request => request.id === running.id ? { state: "running", executor: actor } : { state: "ended" };
    expect((await h.request("/api/tasks/clear", { id: first.id })).status).toBe(400);
    expect((await h.request("/api/tasks/clear", {}, { Origin: "http://example.invalid" })).status).toBe(403);
    expect((await h.request("/api/tasks/clear", {}, { cookie: "" })).status).toBe(401);
    const response = await h.request("/api/tasks/clear", {});
    expect(response.status).toBe(200);
    const cleared = await response.json() as { removed: string[]; retained: number; failed: number };
    expect(cleared.removed.sort()).toEqual([first.id, second.id].sort()); expect(cleared.retained).toBe(1); expect(cleared.failed).toBe(0);
    const remaining = await (await h.request("/api/tasks")).json() as { tasks: { id: string }[] };
    expect(remaining.tasks.map(task => task.id)).toEqual([running.id]);
    expect((await h.request("/api/tasks", { plan: firstPlan.id, key: "clear-success" })).status).toBe(409);
    expect((await h.request("/api/tasks", { plan: firstPlan.id, key: "clear-new-key" })).status).toBe(409);
    expect(h.time.launches).toBe(3);
    const auditDir = join(h.fixture.root, ".console/audit");
    const audit = readdirSync(auditDir).map(file => readFileSync(join(auditDir, file), "utf8")).join("");
    expect(audit).toContain('"action":"task-history-clear"');
  } finally { await h.fixture.cleanup(); }
});

test("清理部分失败保留记录并在终端给出脱敏原因，成功的记录照常清理且允许重试", async () => {
  const phone = "447700900123", secret = "private-clear-token";
  let blocked = true;
  const h = await setup(async request => {
    if (blocked && request.params.phone === phone) throw new Error(`CIM_DENIED code=5 phone=${phone} token=${secret}`);
  });
  const logged = spyOn(console, "error").mockImplementation(() => {});
  try {
    h.observers.hosting = async () => ({ state: "ended" });
    const create = (key: string, params: Record<string, unknown>) => {
      const task = h.tasks.create({ project: h.fixture.root, mechanism: "windows-task", planId: key, operation: "stop", params }, key);
      h.tasks.accept(task.id, actor);
      h.tasks.finish(task.id, { outcome: "success", exitCode: 0, finalState: "stopped", message: "done" });
      return task.id;
    };
    const failed = create("cannot-clean", { phone }), success = create("can-clean", {});
    const response = await h.request("/api/tasks/clear", {});
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ removed: [success], retained: 0, failed: 1 });
    expect(h.tasks.request(failed).id).toBe(failed);
    expect(() => h.tasks.request(success)).toThrow();
    expect(logged).toHaveBeenCalledTimes(1);
    const text = logged.mock.calls.flat().join("\n");
    expect(text).toContain(failed); expect(text).toContain("托管项或临时资料收尾"); expect(text).toContain("CIM_DENIED code=5");
    expect(text).not.toContain(phone); expect(text).not.toContain(secret);
    blocked = false;
    expect(await (await h.request("/api/tasks/clear", {})).json()).toEqual({ removed: [failed], retained: 0, failed: 0 });
    expect(logged).toHaveBeenCalledTimes(1);
  } finally { logged.mockRestore(); await h.fixture.cleanup(); }
});

test.each(["code", "session", "cancel"])("历史清理核对期间 %s 改变时不删除记录", async change => {
  const h = await setup();
  try {
    const task = await (await h.request("/api/tasks", { plan: (await h.plan()).id, key: "clear-guarded" })).json() as { id: string };
    h.tasks.finish(task.id, { outcome: "success", exitCode: 0, finalState: "stopped", message: "done" });
    const controller = new AbortController();
    h.observers.hosting = async () => {
      if (change === "code") h.time.current = false;
      if (change === "session") h.auth.revokeAll();
      if (change === "cancel") controller.abort();
      return { state: "ended" };
    };
    expect((await h.request("/api/tasks/clear", {}, {}, controller.signal)).status).toBe(change === "session" ? 401 : 409);
    expect(h.tasks.request(task.id).id).toBe(task.id);
  } finally { await h.fixture.cleanup(); }
});

test("HTTP 双击和两个标签页同一计划只启动一次；重试在计划过期后仍返回原任务", async () => {
  const h = await setup();
  try {
    const plan = await h.plan();
    const responses = await Promise.all(["idempotent-1", "idempotent-1", "idempotent-2"].map(key => h.request("/api/tasks", { plan: plan.id, key })));
    const bodies = await Promise.all(responses.map(response => response.json() as Promise<{ id: string; state: string }>));
    expect(new Set(bodies.map(body => body.id)).size).toBe(1);
    expect(h.time.launches).toBe(1);
    const id = bodies[0]!.id;
    expect((await (await h.request(`/api/tasks/${id}`)).json() as { state: string }).state).toBe("running");
    expect(JSON.stringify(bodies)).not.toContain(h.fixture.root);
    h.time.scope = "changed";
    expect((await h.request("/api/tasks", { plan: plan.id, key: "idempotent-3" })).status).toBe(200);
    const changed = await h.plan();
    expect((await h.request("/api/tasks", { plan: changed.id, key: "idempotent-1" })).status).toBe(409);
  } finally { await h.fixture.cleanup(); }
});

test("托管条件不足、范围改变、计划过期在创建任务前拒绝；接单超时不能晚执行", async () => {
  const h = await setup();
  try {
    const plan = await h.plan();
    h.time.hosting = false;
    expect((await h.request("/api/tasks", { plan: plan.id, key: "hosting-off" })).status).toBe(409);
    h.time.hosting = true; h.time.scope = "changed";
    expect((await h.request("/api/tasks", { plan: plan.id, key: "scope-changed" })).status).toBe(409);
    const expired = await h.plan();
    // Extend browser authentication independently; this test concerns plan expiry, not session expiry.
    h.time.at += 600_000;
    const direct = new PlanStore(join(h.fixture.root, ".console"), async () => { throw new Error("must not observe expired plan"); }, () => h.time.at);
    await expect(direct.verify(expired.id)).rejects.toThrow("过期");
    h.time.at = 1001; h.time.accept = false;
    const fresh = await h.plan();
    const response = await h.request("/api/tasks", { plan: fresh.id, key: "too-late" });
    const body = await response.json() as { id: string; state: string };
    expect(body.state).toBe("not-accepted"); expect(h.tasks.accept(body.id, actor)).toBe(false);
  } finally { await h.fixture.cleanup(); }
});

test("同一时间只有一个首次部署：另一个仍在进行时拒绝新的首次部署（两个标签页各自确认），其他操作不受影响", async () => {
  const h = await setup();
  try {
    const install = async () => (await (await h.request("/api/plans", { operation: "install", params: {} })).json()) as { id: string };
    const [first, second] = [await install(), await install()];
    // Submitted together: exactly one becomes a task.
    const responses = await Promise.all([h.request("/api/tasks", { plan: first.id, key: "install-first" }), h.request("/api/tasks", { plan: second.id, key: "install-second" })]);
    expect(responses.map(response => response.status).sort()).toEqual([202, 409]);
    const refused = await responses.find(response => response.status === 409)!.json() as { error: string };
    expect(refused.error).toMatch(/首次部署/);
    expect(h.time.launches).toBe(1);
    // The running first deployment still refuses a later one; other operations are not held up.
    const third = await install();
    expect((await h.request("/api/tasks", { plan: third.id, key: "install-third" })).status).toBe(409);
    expect((await h.request("/api/tasks", { plan: (await h.plan()).id, key: "stop-meanwhile" })).status).toBe(202);
  } finally { await h.fixture.cleanup(); }
});

test("过期一小时后的计划和中断写入的临时文件在新建计划时删除；未到期和无法读取的计划保留", async () => {
  const fixture = await tempFixture("console-plan-prune-");
  try {
    const time = { at: Date.now() };
    const plans = new PlanStore(join(fixture.root, ".console"), async () => ({ facts: { project: fixture.root, platform: process.platform,
      identity: "test", head: "head", protocol: 1, runState: "stopped", scope: "s" }, summary: [] }), () => time.at);
    const old = await plans.create("stop", {}), dir = join(fixture.root, ".console", "plans");
    const broken = join(dir, `plan-${"0".repeat(32)}.json`), temporary = join(dir, `${old.id}.json.${randomUUID()}.tmp`);
    writeFileSync(broken, "{broken"); writeFileSync(temporary, "{}");
    // The temporary file ages by its mtime: pin it to the test clock (2 s ahead, so a coarse or skewed file clock cannot age it early).
    const written = new Date(time.at + 2000); utimesSync(temporary, written, written);
    time.at += 600_000 + 3_600_000 - 1;
    const kept = await plans.create("stop", {});
    expect(readdirSync(dir).sort()).toEqual([`${old.id}.json`, `${kept.id}.json`, basename(temporary), basename(broken)].sort());
    time.at += 60_000;
    plans.prune();
    expect(readdirSync(dir).sort()).toEqual([`${kept.id}.json`, basename(broken)].sort());
  } finally { await fixture.cleanup(); }
});

test("版本检查后在异步托管核对期间代码改变，也不能创建或启动新任务", async () => {
  const h = await setup();
  try {
    const plan = await h.plan(); h.time.replaceDuringHosting = true;
    const response = await h.request("/api/tasks", { plan: plan.id, key: "changed-while-hosting" });
    expect(response.status).toBe(409); expect(h.time.launches).toBe(0);
    expect(h.tasks.lookupSubmission("changed-while-hosting")).toBeUndefined();
    expect((await h.request("/api/plans", { operation: "stop", params: {} })).status).toBe(409);
  } finally { await h.fixture.cleanup(); }
});

test("SSE 续读、跨端口来源拒绝；断开和登录失效不改变已接单任务", async () => {
  const h = await setup(), controller = new AbortController();
  try {
    const plan = await h.plan(), submitted = await h.request("/api/tasks", { plan: plan.id, key: "sse-fixture" });
    const { id } = await submitted.json() as { id: string };
    const log = h.tasks.eventWriter(id); log("phase", "one"); log("phase", "two");
    expect((await h.request(`/api/tasks/${id}/events`, undefined, { Origin: "http://127.0.0.1:12345" })).status).toBe(403);
    const stream = await h.request(`/api/tasks/${id}/events`, undefined, { "Last-Event-ID": "1" }, controller.signal);
    expect(stream.headers.get("content-type")).toContain("text/event-stream");
    expect(stream.headers.get("x-content-type-options")).toBe("nosniff");
    const reader = stream.body!.getReader(), first = new TextDecoder().decode((await reader.read()).value);
    expect(first).toContain("id: 2"); expect(first).not.toContain("one");
    controller.abort(); expect((await reader.read()).done).toBe(true);
    const again = await h.request(`/api/tasks/${id}/events`, undefined, { "Last-Event-ID": "2" });
    const more = again.body!.getReader(); await more.read();
    h.auth.revokeAll(); expect((await more.read()).done).toBe(true);
    expect(h.tasks.request(id).operation).toBe("stop");
    h.tasks.finish(id, { outcome: "success", exitCode: 0, finalState: "stopped", message: "completed after disconnect" });
    expect(h.time.launches).toBe(1);
  } finally { controller.abort(); h.auth.revokeAll(); await h.fixture.cleanup(); }
}, 10_000);

test("SSE 积压一次发出：游标之后超过 2000 条时只发最近 2000 条，之后只发新追加的", async () => {
  const h = await setup(), controller = new AbortController();
  try {
    const plan = await h.plan(), submitted = await h.request("/api/tasks", { plan: plan.id, key: "sse-backlog" });
    const { id } = await submitted.json() as { id: string };
    const path = join(h.tasks.dir(id), "events.jsonl"), line = (seq: number) => JSON.stringify({ seq, at: 1, kind: "output", text: `line ${seq}` }) + "\n";
    writeFileSync(path, Array.from({ length: 5000 }, (_, index) => line(index + 1)).join(""));
    const stream = await h.request(`/api/tasks/${id}/events`, undefined, { "Last-Event-ID": "10" }, controller.signal);
    const reader = stream.body!.getReader(), decoder = new TextDecoder();
    const until = async (seq: number) => {
      let text = "";
      while (!text.includes(`id: ${seq}\n`)) {
        const chunk = await reader.read();
        if (chunk.done) throw new Error(`stream closed before id ${seq}`);
        text += decoder.decode(chunk.value, { stream: true });
      }
      return { text, ids: [...text.matchAll(/^id: (\d+)$/gm)].map(match => Number(match[1])) };
    };
    // All of the window in the first send, before any keepalive.
    const first = await until(5000);
    expect(first.ids).toEqual(Array.from({ length: 2000 }, (_, index) => 3001 + index));
    expect(first.text).not.toContain("keepalive");
    appendFileSync(path, line(5001) + line(5002));
    expect((await until(5002)).ids).toEqual([5001, 5002]);
    controller.abort();
  } finally { controller.abort(); await h.fixture.cleanup(); }
}, 10_000);

test("事件流建连和日志导出只读本地任务请求，不触发托管状态查询", async () => {
  const h = await setup(), controller = new AbortController();
  try {
    const plan = await h.plan(), submitted = await h.request("/api/tasks", { plan: plan.id, key: "sse-no-hosting" });
    const { id } = await submitted.json() as { id: string };
    h.tasks.eventWriter(id)("phase", "已接单");
    let hostingCalls = 0;
    h.observers.hosting = async () => { hostingCalls++; return { state: "running", executor: actor }; };

    const stream = await h.request(`/api/tasks/${id}/events`, undefined, { "Last-Event-ID": "0" }, controller.signal);
    expect(stream.status).toBe(200);
    const reader = stream.body!.getReader();
    expect(new TextDecoder().decode((await reader.read()).value)).toContain("已接单");
    controller.abort();
    await reader.read();

    const exported = await h.request(`/api/tasks/${id}/log`, {});
    expect(exported.status).toBe(200);
    expect((await exported.json() as { content: string }).content).toContain("已接单");
    expect(hostingCalls).toBe(0);

    // Unknown or invalid task IDs still return 404 / 400.
    expect((await h.request(`/api/tasks/task-${"0".repeat(32)}/events`)).status).toBe(404);
    expect((await h.request("/api/tasks/bad-id/events")).status).toBe(400);
  } finally { controller.abort(); await h.fixture.cleanup(); }
}, 10_000);
