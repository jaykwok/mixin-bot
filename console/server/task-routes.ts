import { ApiProblem, problemOf, redactText, type Route, type RouteContext } from "./routes.ts";
import type { HostingCheck } from "../../ops/core/hosting.ts";
import type { PlanStore } from "../../ops/core/plans.ts";
import type { TaskStore, TaskView, TaskObservers, TaskRequest } from "../../ops/core/tasks.ts";
import type { AuditLog } from "./audit.ts";

interface TaskApi {
  tasks: TaskStore; plans: PlanStore; observers: TaskObservers; audit: AuditLog;
  hosting(): Promise<HostingCheck>;
  current?(): boolean;
  launch(id: string): Promise<void>;
  prepare?(operation: string, params: Record<string, unknown>, session: string): Promise<Record<string, unknown>>;
  created?(request: TaskRequest): void;
  cleanup?(request: TaskRequest): Promise<void>;
}
const problem = (error: unknown): never => {
  const mapped = problemOf(error);
  if (mapped instanceof ApiProblem) throw mapped;
  throw new ApiProblem(409, "input", redactText(error instanceof Error ? error.message : "管理请求被拒绝"));
};
const record = (body: unknown, allowed: string[]): Record<string, unknown> => {
  if (!body || typeof body !== "object" || Array.isArray(body) || Object.keys(body).some(key => !allowed.includes(key))) throw new ApiProblem(400, "input", "请求参数无效");
  return body as Record<string, unknown>;
};
/** Raw argv, paths and parameters may carry member identities. Only deliberate display fields leave the host. */
const display = (view: TaskView) => ({ id: view.id, state: view.state, needsRecovery: view.needsRecovery,
  operation: view.request?.operation, createdAt: view.request?.createdAt, result: view.result, reason: view.reason });

/** The page keeps the latest this many events (console/ui/src/tasks.tsx): a connection never sends more at once. */
const EVENT_WINDOW = 2000;

/**
 * A task's events as server-sent events: first the latest window after the browser's cursor, then each second what was
 * appended (read on from where the last read stopped), all of it at once; a keepalive when nothing was.
 */
function events(tasks: TaskStore, id: string, context: RouteContext): Response {
  const header = context.request?.headers.get("last-event-id") ?? "0";
  if (!/^\d{1,10}$/.test(header)) throw new ApiProblem(400, "input", "事件序号无效");
  const read = tasks.eventReader(id, Number(header), EVENT_WINDOW);
  let timer: ReturnType<typeof setInterval> | undefined, stopped = false;
  const encoder = new TextEncoder();
  let stop = () => {};
  const stream = new ReadableStream<Uint8Array>({
    start(controller) {
      stop = () => {
        if (stopped) return;
        stopped = true; clearInterval(timer); context.signal.removeEventListener("abort", stop);
        try { controller.close(); } catch {}
      };
      const pump = () => {
        if (stopped) return;
        if (context.signal.aborted || !context.sessionAlive?.()) { stop(); return; }
        if ((controller.desiredSize ?? 0) <= 0) return;
        let batch;
        try { batch = read(); }
        catch {
          try { controller.enqueue(encoder.encode('event: error\ndata: {"message":"事件记录无法读取"}\n\n')); } catch {}
          stop();
          return;
        }
        try {
          controller.enqueue(encoder.encode(batch.length ? batch.map(event => `id: ${event.seq}\nevent: task\ndata: ${JSON.stringify(event)}\n\n`).join("") : ": keepalive\n\n"));
        } catch { stop(); }
      };
      if (context.signal.aborted || !context.sessionAlive?.()) { stop(); return; }
      context.signal.addEventListener("abort", stop, { once: true });
      timer = setInterval(pump, 1000);
      timer.unref?.();
      pump();
    }, cancel() { stop(); },
  });
  return new Response(stream, { headers: { "Content-Type": "text/event-stream; charset=utf-8", "Cache-Control": "no-store", "X-Accel-Buffering": "no" } });
}

export function taskRoutes(api: TaskApi): Record<string, Route> {
  const { tasks, plans, observers, audit } = api;
  // A first deployment being submitted (between reading the task list and creating its task).
  let installing = false;
  let clearing = false;
  const writable = () => { if (api.current && !api.current()) throw new Error("代码已变化；若升级或回滚仍在进行，请先等待任务结束，再退出并重新运行 bun run console"); };
  const get = async (id: string | undefined) => {
    if (!id || !/^task-[a-f0-9]{32}$/.test(id)) throw new ApiProblem(400, "input", "任务编号无效");
    const view = await tasks.view(id, observers);
    if (!view.request) throw new ApiProblem(404, "not-found", "任务不存在或记录不可读");
    return view;
  };
  /** Validates task ID and local request.json without querying host process/scheduler state (for SSE and log export). */
  const requireTask = (id: string | undefined) => {
    if (!id || !/^task-[a-f0-9]{32}$/.test(id)) throw new ApiProblem(400, "input", "任务编号无效");
    try { return tasks.request(id); }
    catch { throw new ApiProblem(404, "not-found", "任务不存在或记录不可读"); }
  };
  return {
    "POST /api/plans": { slow: true, run: async ({ body, session }) => {
      const value = record(body, ["operation", "params"]);
      if (typeof value.operation !== "string" || !value.params || typeof value.params !== "object" || Array.isArray(value.params)) throw new ApiProblem(400, "input", "操作参数无效");
      try {
        writable();
        const params = api.prepare ? await api.prepare(value.operation, value.params as Record<string, unknown>, session.label) : value.params as Record<string, unknown>;
        writable();
        const plan = await plans.create(value.operation, params);
        audit.write({ action: "plan", scope: plan.operation, session: session.label, mode: "default" });
        return { id: plan.id, operation: plan.operation, summary: plan.summary, expiresAt: plan.expiresAt };
      } catch (error) { return problem(error); }
    } },
    "POST /api/tasks": { slow: true, run: async ({ body, session }) => {
      const value = record(body, ["plan", "key"]);
      if (typeof value.plan !== "string" || typeof value.key !== "string" || !/^[A-Za-z0-9_-]{8,128}$/.test(value.key)) throw new ApiProblem(400, "input", "计划或幂等键无效");
      try {
        writable();
        const existing = tasks.lookupSubmission(value.key);
        if (existing) {
          const request = tasks.request(existing);
          if (request.planId !== value.plan) throw new Error("幂等键已用于其他计划");
          return display(await tasks.view(existing, observers));
        }
        const priorPlan = tasks.lookupPlan(value.plan);
        if (priorPlan) {
          tasks.bindKey(value.key, priorPlan);
          return display(await tasks.view(priorPlan, observers));
        }
        const check = await api.hosting();
        if (!check.ok) throw new Error(check.reason);
        const plan = await plans.verify(value.plan);
        writable();
        // One first deployment at a time: its entry creates the service, account and directories before the core's lock.
        if (plan.operation === "install") {
          if (installing) throw new Error("另一个首次部署正在提交");
          installing = true;
        }
        try {
          if (plan.operation === "install" && (await tasks.list(observers)).some(view => view.request?.operation === "install" && ["queued", "running"].includes(view.state)))
            throw new Error("已有首次部署任务正在进行，请等它结束");
          audit.write({ action: "task-submit", scope: plan.operation, session: session.label, mode: "default" });
          const task = tasks.create({ planId: plan.id, operation: plan.operation, params: plan.params,
            project: plan.facts.project, mechanism: check.mechanism }, `plan:${plan.id}`);
          tasks.bindKey(value.key, task.id);
          // Only the creator launches. Browser cancellation never propagates into this handoff.
          if (task.created) {
            api.created?.(tasks.request(task.id));
            try { await api.launch(task.id); } catch { /* return the durable task; expiration arbitrates a late launcher */ }
          }
          const view = display(await tasks.view(task.id, observers));
          return new Response(JSON.stringify(view), { status: 202, headers: { "Content-Type": "application/json" } });
        } finally { if (plan.operation === "install") installing = false; }
      } catch (error) { return problem(error); }
    } },
    "POST /api/tasks/clear": { slow: true, run: async context => {
      record(context.body, []);
      const check = () => {
        writable();
        if (context.signal.aborted || context.sessionAlive?.() === false) throw new Error("登录已失效或清理已取消，请重新查看任务记录");
      };
      try { check(); } catch (error) { return problem(error); }
      if (clearing) throw new ApiProblem(409, "input", "正在清理任务历史，请稍后查看结果");
      audit.write({ action: "task-history-clear", scope: "tasks", session: context.session.label, mode: "default" });
      clearing = true;
      try { return await tasks.clearHistory(observers, { check, cleanup: api.cleanup, onFailure: (request, stage, error) => {
        let detail = error instanceof Error ? error.message : "未知错误";
        const phone = request.params.phone;
        if (typeof phone === "string" && phone.length >= 5) detail = detail.replaceAll(phone, `${phone.slice(0, 3)}****${phone.slice(-2)}`);
        console.error(`任务历史清理失败 [${request.id}] ${stage === "cleanup" ? "托管项或临时资料收尾" : "删除记录目录"}：${redactText(detail).slice(0, 4000)}`);
      } }); }
      catch (error) { return problem(error); }
      finally { clearing = false; }
    } },
    "GET /api/tasks": { run: async () => ({ tasks: (await tasks.list(observers)).map(display) }) },
    "GET /api/tasks/:id": { run: async context => display(await get(context.params?.id)) },
    "GET /api/tasks/:id/events": { slow: true, run: async context => {
      const request = requireTask(context.params?.id);
      return events(tasks, request.id, context);
    } },
    "POST /api/tasks/:id/log": { run: async context => {
      const request = requireTask(context.params?.id);
      audit.write({ action: "log-export", session: context.session.label, scope: request.id, mode: "default" });
      try {
        return { filename: `${request.id}.log`, content: tasks.events(request.id, 0).map(event => `${new Date(event.at).toISOString()} [${event.kind}] ${event.text}`).join("\n") + "\n" };
      } catch (error) { return problem(error); }
    } },
  };
}
