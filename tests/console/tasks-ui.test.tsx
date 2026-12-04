/** @jsxImportSource preact */
import { afterAll, beforeEach, expect, jest, test } from "bun:test";
import { GlobalRegistrator } from "../helpers/dom.tsx";
const registered = !GlobalRegistrator.isRegistered;
if (registered) GlobalRegistrator.register({ url: "http://127.0.0.1:10001/" });
const { render } = await import("preact");
const { act } = await import("preact/test-utils");
const { TaskAction, TasksPage, readTaskEvents, resetTasks, useFollowed, RecoveryActions, UpgradeForm, DeployForm, followTask, showTask } = await import("../../console/ui/src/tasks.tsx");
const { ActivityTray, TaskSheet } = await import("../../console/ui/src/activity.tsx");
import type { TaskView } from "../../console/ui/src/tasks.tsx";
const { DirectoryForm, RuntimeForm } = await import("../../console/ui/src/write-forms.tsx");
const { adoptServerTime } = await import("../../console/ui/src/clock.ts");
// These views mount without the login flow; earlier page tests may have adopted their fixture's server clock.
beforeEach(() => { const now = Date.now(); adoptServerTime(now, now, { login: true, receivedAt: now }); });
afterAll(async () => { if (registered) await GlobalRegistrator.unregister(); });
const until = async (check: () => boolean) => { const limit = Date.now() + 3000; while (!check() && Date.now() < limit) await Bun.sleep(10); expect(check()).toBe(true); };
const find = (root: Element, text: string) => [...root.querySelectorAll("button")].find(button => button.textContent === text)!;

test("清理历史同步移除失败任务提示与详情，保留活跃任务并重新编号，旧列表响应不会把记录加回来", async () => {
  const previous = globalThis.fetch, root = document.createElement("div"); document.body.append(root); resetTasks();
  const done: TaskView = { id: "done", operation: "start", state: "succeeded", needsRecovery: false, createdAt: 1,
    result: { message: "完成", outcome: "success", exitCode: 0, finalState: "running" } };
  const failed: TaskView = { ...done, id: "failed", operation: "restart", state: "failed", createdAt: 2, result: { ...done.result!, outcome: "failed", exitCode: 1 } };
  const recovery: TaskView = { ...failed, id: "recovery", operation: "repair", needsRecovery: true, createdAt: 3 };
  const running: TaskView = { ...done, id: "running", operation: "document-check", state: "running", result: undefined, createdAt: 4 };
  let tasks = [running, recovery, failed, done], clears = 0, delayList = false;
  let late: (() => void) | undefined;
  globalThis.fetch = (async (url: string) => {
    if (String(url) === "/api/tasks") {
      const snapshot = [...tasks];
      if (delayList) { delayList = false; return new Promise<Response>(resolve => { late = () => resolve(Response.json({ tasks: snapshot })); }); }
      return Response.json({ tasks: snapshot });
    }
    if (String(url) === "/api/tasks/clear") { clears++; tasks = [running, recovery]; return Response.json({ removed: [failed.id, done.id], retained: 2, failed: 0 }); }
    if (String(url).endsWith("/events")) return new Response("");
    const task = tasks.find(task => String(url) === `/api/tasks/${task.id}`);
    if (task) return Response.json(task);
    throw new Error("unexpected " + url);
  }) as typeof fetch;
  try {
    followTask(failed); showTask(null);
    render(<><TasksPage setup={<span />} /><ActivityTray /></>, root);
    await until(() => root.querySelectorAll(".task-list > li").length === 4 && !!root.querySelector(".activity-item"));
    expect(root.querySelector(".task-list .row-detail")!.textContent).toContain("#4");
    find(root, "清理历史记录").click(); await until(() => !!find(root, "确认清理"));
    find(root, "取消").click(); await until(() => !find(root, "确认清理")); expect(clears).toBe(0);
    delayList = true; window.dispatchEvent(new CustomEvent("console-task", { detail: failed.id })); await until(() => !!late);
    find(root, "清理历史记录").click(); await until(() => !!find(root, "确认清理"));
    find(root, "确认清理").click(); await until(() => root.querySelectorAll(".task-list > li").length === 2);
    late!(); await Bun.sleep(50);
    expect(root.querySelectorAll(".task-list > li").length).toBe(2);
    expect(root.querySelector(".activity-item")).toBeNull(); expect(root.querySelector(".task-detail")).toBeNull();
    expect(root.textContent).toContain("已清理 2 条历史记录");
    expect([...root.querySelectorAll(".task-list .row-detail")].map(row => row.textContent!.split(" · ")[0])).toEqual(["#2", "#1"]);
    expect(clears).toBe(1);
  } finally { late?.(); render(null, root); root.remove(); globalThis.fetch = previous; resetTasks(); }
});

test("清理失败可重试，全部清空后的新任务从 1 开始，只读结果页没有清理入口", async () => {
  const previous = globalThis.fetch, root = document.createElement("div"); document.body.append(root); resetTasks();
  const task: TaskView = { id: "old", operation: "stop", state: "failed", needsRecovery: false, createdAt: 1 };
  let tasks = [task], attempts = 0;
  globalThis.fetch = (async (url: string, options?: RequestInit) => {
    if (String(url) === "/api/tasks") return Response.json({ tasks });
    if (String(url) === "/api/tasks/clear") {
      expect(options?.method).toBe("POST"); expect(JSON.parse(String(options?.body))).toEqual({});
      if (++attempts === 1) return Response.json({ error: "目录权限不足", code: "input" }, { status: 409 });
      tasks = []; return Response.json({ removed: [task.id], retained: 0, failed: 0 });
    }
    if (String(url).endsWith("/events")) return new Response("");
    return Response.json(tasks[0]);
  }) as typeof fetch;
  try {
    render(<TasksPage setup={<span />} />, root); await until(() => !find(root, "清理历史记录")?.disabled);
    find(root, "清理历史记录").click(); await until(() => !!find(root, "确认清理")); find(root, "确认清理").click();
    await until(() => root.textContent!.includes("目录权限不足")); expect(root.querySelectorAll(".task-list > li")).toHaveLength(1);
    find(root, "确认清理").click(); await until(() => root.textContent!.includes("暂无任务记录"));
    expect(find(root, "清理历史记录").disabled).toBe(true);
    const next = { ...task, id: "new", state: "running", createdAt: 2 }; tasks = [next]; followTask(next); showTask(null);
    await until(() => !!root.querySelector(".task-list .row-detail"));
    expect(root.querySelector(".task-list .row-detail")!.textContent).toContain("#1 · 执行中");
    render(<TasksPage resultsOnly setup={<span />} />, root); await until(() => !find(root, "清理历史记录"));
    expect(attempts).toBe(2);
  } finally { render(null, root); root.remove(); globalThis.fetch = previous; resetTasks(); }
});

test.each(["history-clear", "stat-import", "tmp-purge", "tmp-reclaim", "tmp-discard", "configuration-apply", "configuration-restore", "runtime-configure", "backup-clean", "relay-test", "relay-purge"])("中断 %s 任务可预览恢复且不重复提交原动作；只读结果页不提供恢复写入口", async operation => {
  const previous = globalThis.fetch, root = document.createElement("div"); document.body.append(root); resetTasks();
  const requests: unknown[] = [], task = { id: "task-fixture", operation, state: "interrupted", needsRecovery: true, createdAt: Date.now() };
  globalThis.fetch = (async (url: string, options?: RequestInit) => {
    if (String(url) === "/api/tasks") return Response.json({ tasks: [task] });
    if (String(url) === "/api/tasks/task-fixture") return Response.json(task);
    if (String(url) === "/api/tasks/task-fixture/events") return new Response("");
    if (String(url) === "/api/lifecycle") return Response.json({ pending: null });
    if (String(url) === "/api/plans") { requests.push(JSON.parse(String(options?.body))); return Response.json({ id: "plan-fixture", summary: ["不重复原数据操作"], expiresAt: Date.now() + 60000 }); }
    throw new Error("unexpected " + url);
  }) as typeof fetch;
  try {
    render(<TasksPage />, root); await until(() => !!root.querySelector(".task-list button"));
    root.querySelector<HTMLButtonElement>(".task-list button")!.click(); await until(() => !!find(root, "预览恢复中断的维护"));
    find(root, "预览恢复中断的维护").click(); await until(() => !!root.querySelector('[role="dialog"]'));
    expect(requests).toEqual([{ operation: "maintenance-recover", params: {} }]); expect(root.textContent).toContain("不重复原数据操作");
    find(root, "返回").click(); render(<TasksPage resultsOnly />, root);
    await until(() => !find(root, "预览恢复中断的维护")); expect(requests).toHaveLength(1);
  } finally { render(null, root); root.remove(); globalThis.fetch = previous; resetTasks(); }
});

test("升级缺少范围时可直接选部门；取消不提交，预览只传当前树键", async () => {
  const previous = globalThis.fetch, root = document.createElement("div"); document.body.append(root);
  const requests: { url: string; body: unknown }[] = [];
  globalThis.fetch = (async (url: string, options?: RequestInit) => {
    const body = JSON.parse(String(options?.body ?? "{}")); requests.push({ url: String(url), body });
    if (String(url) === "/api/lifecycle/check-update") return Response.json({ target: "e".repeat(40), release: "v2.0.2", current: "2.0.1", available: true, hasDirectory: false });
    if (String(url) === "/api/lifecycle/directory/open") return Response.json({ view: "tree-one", children: [{ key: "opaque-one", name: "研发部" }] });
    if (String(url) === "/api/lifecycle/directory/children") return Response.json({ children: [{ key: "opaque-two", name: "测试部" }] });
    if (String(url) === "/api/plans") return Response.json({ id: "plan-one", summary: ["测试部，包含子部门"], expiresAt: Date.now() + 60000 });
    throw new Error("unexpected " + url);
  }) as typeof fetch;
  const choose = (label: string, value: string) => { const select = root.querySelector<HTMLSelectElement>(`[aria-label="${label}"]`)!; select.value = value; select.dispatchEvent(new Event("change", { bubbles: true })); };
  try {
    render(<UpgradeForm />, root); find(root, "检查更新").click(); await until(() => !!find(root, "预览升级"));
    choose("升级通讯录范围", "departments"); await until(() => !!find(root, "读取部署部门树"));
    expect(find(root, "预览升级").disabled).toBe(true); find(root, "读取部署部门树").click(); await until(() => root.textContent!.includes("研发部"));
    root.querySelector<HTMLInputElement>('.department-tree input[type="checkbox"]')!.click(); await until(() => !find(root, "预览升级").disabled);
    find(root, "取消部门选择").click(); await until(() => find(root, "预览升级").disabled);
    expect(requests.some(item => item.url === "/api/plans")).toBe(false);
    find(root, "读取部署部门树").click(); await until(() => !!find(root, "下级部门")); find(root, "下级部门").click(); await until(() => root.textContent!.includes("测试部"));
    root.querySelectorAll<HTMLInputElement>('.department-tree input[type="checkbox"]')[1]!.click(); await until(() => !find(root, "预览升级").disabled);
    find(root, "预览升级").click(); await until(() => !!root.querySelector('[role="dialog"]'));
    expect(requests.at(-1)).toEqual({ url: "/api/plans", body: { operation: "update", params: { target: "e".repeat(40), switchMain: true, directory: { view: "tree-one", selected: ["opaque-two"] } } } });
    expect(requests.some(item => item.url === "/api/directory/apply")).toBe(false);
  } finally { render(null, root); root.remove(); globalThis.fetch = previous; }
});

test("重部署表单保留显式端口和目录选择，Linux 重建修复与 Windows 本机修复参数分开", async () => {
  const previous = globalThis.fetch, root = document.createElement("div"); document.body.append(root);
  let platform = "linux"; const requests: unknown[] = [];
  globalThis.fetch = (async (url: string, options?: RequestInit) => {
    if (String(url) === "/api/lifecycle/deploy") return Response.json({ port: 12011, workspace: "/fixture/workspace", hasDirectory: true, platform });
    requests.push(JSON.parse(String(options?.body))); return Response.json({ id: "plan-deploy", summary: ["重新部署后启动"], expiresAt: Date.now() + 60000 });
  }) as typeof fetch;
  try {
    // Opening the section reads the saved settings; the Linux operation is a segmented choice.
    render(<DeployForm />, root); root.querySelector<HTMLButtonElement>(".disclosure-head")!.click(); await until(() => !!find(root, "预览重新部署"));
    // A saved directory scope is used as it is: nothing to choose.
    expect(root.querySelector('[aria-label="重部署通讯录范围"]')).toBeNull(); expect(root.textContent).not.toContain("通讯录范围");
    expect(find(root, "预览重新部署").disabled).toBe(false);
    const choose = (label: string, value: string) => { const input = root.querySelector<HTMLInputElement | HTMLSelectElement>(`[aria-label="${label}"]`)!; input.value = value;
      input.dispatchEvent(new Event(input.tagName === "SELECT" ? "change" : "input", { bubbles: true })); };
    root.querySelector<HTMLButtonElement>('[aria-label="部署操作"] [role="radio"][data-value="repair"]')!.click();
    choose("机器人端口", "2022"); choose("共享资料目录", "");
    await until(() => !!find(root, "预览重建修复") && !find(root, "预览重建修复").disabled); find(root, "预览重建修复").click();
    await until(() => !!root.querySelector('[role="dialog"]'));
    expect(requests[0]).toEqual({ operation: "repair", params: { port: 2022, workspace: "", directory: "saved" } });
    find(root, "返回").click(); platform = "windows"; find(root, "重新读取部署设置").click(); await until(() => !!find(root, "预览本机修复"));
    expect(root.querySelector('[aria-label="部署操作"]')).toBeNull(); find(root, "预览本机修复").click(); await until(() => requests.length === 2);
    expect(requests[1]).toEqual({ operation: "repair", params: {} });
  } finally { render(null, root); root.remove(); globalThis.fetch = previous; }
});

test("升级只显示版本号，执行仍绑定检查到的提交；已是最新时没有升级入口，检查失败清除旧目标", async () => {
  const previous = globalThis.fetch, root = document.createElement("div"); document.body.append(root);
  let offline = false, available = true; const requests: unknown[] = [], target = "c".repeat(40);
  globalThis.fetch = (async (url: string, options?: RequestInit) => {
    if (String(url) === "/api/lifecycle/check-update") return offline ? Response.json({ error: "网络失败", code: "input" }, { status: 409 })
      : Response.json({ ...(available ? { target } : {}), release: "v9.8.7", current: available ? "9.8.6" : "9.8.7", available, hasDirectory: true });
    requests.push(JSON.parse(String(options?.body))); return Response.json({ id: "plan-upgrade", summary: [`目标提交：${target}；当前分支 feature；允许切到 main：是`, "确认后短暂停机"], expiresAt: Date.now() + 60000 });
  }) as typeof fetch;
  try {
    render(<UpgradeForm />, root); expect(requests).toEqual([]); find(root, "检查更新").click();
    await until(() => !!find(root, "预览升级")); expect(find(root, "预览升级").disabled).toBe(false);
    expect(root.textContent).toContain("当前版本v9.8.6"); expect(root.textContent).toContain("最新正式版本v9.8.7"); expect(root.textContent).not.toContain(target);
    // Saved scope is retained; branches and execution identifiers are not version choices.
    expect(root.querySelector('[aria-label="升级通讯录范围"]')).toBeNull();
    expect(root.querySelector('input[type="checkbox"]')).toBeNull();
    await until(() => !find(root, "预览升级").disabled); find(root, "预览升级").click(); await until(() => !!root.querySelector('[role="dialog"]'));
    expect(requests).toEqual([{ operation: "update", params: { target, switchMain: true, directory: "saved" } }]);
    expect(root.querySelector('[role="dialog"]')!.textContent).toContain("升级到 v9.8.7");
    expect(root.textContent).not.toContain(target); expect(root.textContent).not.toContain("main"); expect(root.textContent).not.toContain("feature");
    find(root, "返回").click(); available = false; find(root, "检查更新").click(); await until(() => root.textContent!.includes("没有可升级的版本"));
    expect(find(root, "预览升级")).toBeUndefined(); expect(requests).toHaveLength(1);
    offline = true; find(root, "检查更新").click(); await until(() => root.textContent!.includes("网络失败"));
    expect(find(root, "预览升级")).toBeUndefined(); expect(root.textContent).not.toContain(target); expect(root.textContent).not.toContain("v9.8.7");
  } finally { render(null, root); root.remove(); globalThis.fetch = previous; }
});

test("恢复页限制已提交和已开始回滚的动作，失败读取不显示可执行按钮", async () => {
  const previous = globalThis.fetch, root = document.createElement("div"); document.body.append(root);
  let state = "committed"; const requests: unknown[] = [];
  globalThis.fetch = (async (url: string, options?: RequestInit) => {
    if (String(url) === "/api/lifecycle") return state === "corrupt" ? Response.json({ code: "input", error: "事务记录无法读取" }, { status: 409 })
      : Response.json({ pending: { subject: "合成部署", record: ["端口 2022"], committed: state === "committed", canResume: state === "committed", canRollback: state !== "committed" } });
    if (String(url) === "/api/plans") { requests.push(JSON.parse(String(options?.body))); return Response.json({ id: "p", summary: ["完成已开始的回滚"], expiresAt: Date.now() + 60000 }); }
    return Response.json({});
  }) as typeof fetch;
  try {
    render(<RecoveryActions />, root); await until(() => !!find(root, "预览回滚上次操作"));
    expect(find(root, "预览回滚上次操作").disabled).toBe(true); expect(find(root, "预览继续上次操作").disabled).toBe(false);
    state = "rolling-back"; find(root, "刷新恢复状态").click(); await until(() => root.textContent!.includes("已经开始回滚"));
    expect(find(root, "预览继续上次操作").disabled).toBe(true); find(root, "预览回滚上次操作").click();
    await until(() => !!root.querySelector('[role="dialog"]')); expect(requests).toEqual([{ operation: "rollback", params: {} }]);
    find(root, "返回").click(); state = "corrupt"; find(root, "刷新恢复状态").click(); await until(() => root.textContent!.includes("事务记录无法读取"));
    expect(find(root, "预览回滚上次操作")).toBeUndefined(); expect(find(root, "预览继续上次操作")).toBeUndefined();
  } finally { render(null, root); root.remove(); globalThis.fetch = previous; }
});

test("任务对话框呈现范围、过期和拒绝；断线后重试保留同一幂等键，双击不重复；控制台拒绝后只能重新预览", async () => {
  const previous = globalThis.fetch, root = document.createElement("div"); document.body.append(root);
  let expired = true, reply: "offline" | "refused" | "ok" = "offline", plans = 0; const submissions: Record<string, string>[] = [];
  globalThis.fetch = (async (url: string, options?: RequestInit) => {
    if (String(url) === "/api/views/close") return new Response("{}");
    if (String(url) === "/api/plans") { plans++; return Response.json({ id: "plan-fixture", operation: "stop", summary: ["范围：此机器人", "<script>合成说明</script>"], expiresAt: Date.now() + (expired ? -1 : 60_000) }); }
    submissions.push(JSON.parse(String(options?.body)));
    await Bun.sleep(20);
    if (reply === "offline") throw new TypeError("Failed to fetch");
    return reply === "refused" ? Response.json({ error: "运行状态已变化，请重新预览", code: "input" }, { status: 409 }) : Response.json({ id: "task-fixture", state: "queued" });
  }) as typeof fetch;
  try {
    render(<TaskAction operation="stop" params={{}}>停止</TaskAction>, root); find(root, "停止").click();
    await until(() => root.textContent!.includes("预览已过期"));
    expect(root.querySelector("script")).toBeNull(); expect(root.textContent).toContain("范围：此机器人");
    expired = false; find(root, "重新预览").click(); await until(() => !!find(root, "确认执行"));
    find(root, "确认执行").click(); find(root, "确认执行").click(); await until(() => root.textContent!.includes("可以用同一预览重试"));
    expect(submissions).toHaveLength(1); reply = "refused"; find(root, "确认执行").click();
    await until(() => root.textContent!.includes("这份预览不能再执行")); expect(submissions).toHaveLength(2); expect(submissions[0]).toEqual(submissions[1]);
    expect(find(root, "确认执行")).toBeUndefined(); expect(root.textContent).not.toContain("可以用同一预览重试");
    expect(root.querySelector('[role="dialog"] [role="alert"]')!.textContent).toBe("运行状态已变化。这份预览不能再执行，请重新预览。");
    reply = "ok"; find(root, "重新预览").click(); await until(() => plans === 3 && !!find(root, "确认执行"));
    expect(root.textContent).not.toContain("这份预览不能再执行"); find(root, "确认执行").click();
    await until(() => !root.querySelector('[role="dialog"]')); expect(submissions).toHaveLength(3); expect(submissions[2]!.key).not.toBe(submissions[0]!.key);
  } finally { render(null, root); root.remove(); globalThis.fetch = previous; resetTasks(); location.hash = ""; }
});

test("预览有效期按服务器时间计算：浏览器时钟快 11 分钟时，服务器还有 5 分钟的预览仍可确认执行", async () => {
  const previous = globalThis.fetch, localNow = Date.now, root = document.createElement("div"); document.body.append(root);
  const real = () => localNow.call(Date), submissions: unknown[] = [];
  globalThis.fetch = (async (url: string, options?: RequestInit) => {
    if (String(url) === "/api/plans") return Response.json({ id: "plan-fixture", operation: "stop", summary: ["停止机器人"], expiresAt: real() + 5 * 60_000 });
    submissions.push(JSON.parse(String(options?.body))); return Response.json({ id: "task-skew", operation: "stop", state: "queued" });
  }) as typeof fetch;
  try {
    Date.now = () => real() + 11 * 60_000;
    // A session answer carries the server's time.
    adoptServerTime(real(), Date.now());
    render(<TaskAction operation="stop" params={{}}>停止</TaskAction>, root); find(root, "停止").click();
    await until(() => !!root.querySelector('[role="dialog"]'));
    expect(root.textContent).not.toContain("预览已过期"); expect(root.querySelector('[aria-label="预览剩余有效时间"]')).not.toBeNull();
    find(root, "确认执行").click(); await until(() => submissions.length === 1);
  } finally { Date.now = localNow; adoptServerTime(Date.now(), Date.now()); render(null, root); root.remove(); globalThis.fetch = previous; resetTasks(); location.hash = ""; }
});

test("退出登录后才到的提交回答不再跟踪任务：任务面板和活动托盘保持清空", async () => {
  const previous = globalThis.fetch, root = document.createElement("div"), probe = document.createElement("div"); document.body.append(root, probe);
  let answer: () => void = () => {}, opened = 0;
  let markSubmitted!: () => void;
  const submitted = new Promise<void>(resolve => { markSubmitted = resolve; });
  const onTask = () => { opened++; };
  window.addEventListener("console-task", onTask);
  globalThis.fetch = (async (url: string) => {
    if (String(url) === "/api/plans") return Response.json({ id: "plan-fixture", operation: "stop", summary: ["停止机器人"], expiresAt: Date.now() + 60_000 });
    if (String(url) === "/api/tasks") { markSubmitted(); await new Promise<void>(resolve => { answer = resolve; }); return Response.json({ id: "task-late", operation: "stop", state: "queued" }); }
    return Response.json({ id: "task-late", operation: "stop", state: "queued" });
  }) as typeof fetch;
  function Followed() { const { followed, shown } = useFollowed(); return <span>{followed.length}:{shown ?? "-"}</span>; }
  try {
    render(<Followed />, probe); render(<TaskAction operation="stop" params={{}}>停止</TaskAction>, root); find(root, "停止").click();
    await until(() => !!find(root, "确认执行")); find(root, "确认执行").click(); await submitted;
    // The session ends (logout) while the submission is on its way; the page unmounts and the answer comes after.
    render(null, root); resetTasks(); answer(); await Bun.sleep(50);
    expect({ followed: probe.textContent, opened }).toEqual({ followed: "0:-", opened: 0 });
  } finally { render(null, root); render(null, probe); root.remove(); probe.remove(); globalThis.fetch = previous; window.removeEventListener("console-task", onTask); resetTasks(); }
});

test("SSE 使用来源保护请求头和 Last-Event-ID，跨分块 UTF-8 和重复事件不重复显示", async () => {
  const previous = globalThis.fetch, seen: string[] = [], controller = new AbortController();
  const wire = new TextEncoder().encode('id: 2\nevent: task\ndata: {"seq":2,"text":"旧记录","kind":"output","at":1}\n\nid: 3\nevent: task\ndata: {"seq":3,"text":"中文进度","kind":"output","at":2}\n\n');
  globalThis.fetch = (async (_url: string, options?: RequestInit) => {
    expect(options?.headers).toEqual({ "X-Console-Request": "1", "Last-Event-ID": "2" });
    return new Response(new ReadableStream({ start(stream) { for (let i = 0; i < wire.length; i += 3) stream.enqueue(wire.slice(i, i + 3)); stream.close(); } }));
  }) as typeof fetch;
  try { await readTaskEvents("task-fixture", 2, controller.signal, event => seen.push(event.text)); expect(seen).toEqual(["中文进度"]); }
  finally { globalThis.fetch = previous; controller.abort(); }
});

test("事件流按空闲计时：保活数据续期，停顿后报告没有响应", async () => {
  const previous = globalThis.fetch, controller = new AbortController(), keepalive = new TextEncoder().encode(": keepalive\n\n");
  let stalled = false, opened = 0;
  globalThis.fetch = (async (_url: string, options?: RequestInit) => new Response(new ReadableStream({ start(stream) {
    let timer: ReturnType<typeof setInterval> | undefined;
    // As in a browser, the aborted request errors the body.
    options?.signal?.addEventListener("abort", () => { clearInterval(timer); try { stream.error(options.signal!.reason); } catch {} }, { once: true });
    if (stalled) { stream.enqueue(keepalive); return; }
    let sent = 0; timer = setInterval(() => { if (++sent > 12) { clearInterval(timer); stream.close(); } else stream.enqueue(keepalive); }, 100);
  } }))) as typeof fetch;
  try {
    // 12 keepalives 100 ms apart outlast the 800 ms idle limit: only silence counts.
    await readTaskEvents("task-fixture", 0, controller.signal, () => {}, { idleMs: 800, onOpen: () => opened++ });
    stalled = true;
    await expect(readTaskEvents("task-fixture", 0, controller.signal, () => {}, { idleMs: 300, onOpen: () => opened++ })).rejects.toThrow("事件连接没有响应");
    expect(opened).toBe(2);
  } finally { globalThis.fetch = previous; controller.abort(); }
});

test("任务详情的读取失败和事件连接中断在恢复后清除提示", async () => {
  const previous = globalThis.fetch, root = document.createElement("div"); document.body.append(root); resetTasks();
  const task = { id: "task-fixture", operation: "stop", state: "succeeded", needsRecovery: false, createdAt: Date.now() };
  let detailCalls = 0, events = 0;
  globalThis.fetch = (async (url: string, options?: RequestInit) => {
    if (String(url) === "/api/tasks") return Response.json({ tasks: [task] });
    if (String(url) === "/api/tasks/task-fixture") return ++detailCalls === 1 ? Response.json({ error: "任务记录暂时无法读取" }, { status: 500 }) : Response.json(task);
    if (String(url) === "/api/tasks/task-fixture/events") {
      if (++events === 1) throw new TypeError("Failed to fetch");
      return new Response(new ReadableStream({ start(stream) {
        const timer = setInterval(() => stream.enqueue(new TextEncoder().encode(": keepalive\n\n")), 100);
        options?.signal?.addEventListener("abort", () => { clearInterval(timer); try { stream.error(options.signal!.reason); } catch {} }, { once: true });
      } }));
    }
    throw new Error("unexpected " + url);
  }) as typeof fetch;
  try {
    render(<TasksPage resultsOnly />, root); await until(() => !!root.querySelector(".task-list button"));
    root.querySelector<HTMLButtonElement>(".task-list button")!.click();
    const alerts = () => [...root.querySelectorAll('.task-detail [role="alert"]')].map(node => node.textContent);
    await until(() => alerts().length === 2);
    expect(alerts()).toEqual(["任务记录暂时无法读取", "事件连接中断，正在重连…"]);
    // The next poll and the reconnect, both 3 s later, succeed.
    const limit = Date.now() + 10_000; while (alerts().length && Date.now() < limit) await Bun.sleep(50);
    expect(alerts()).toEqual([]); expect(events).toBe(2);
  } finally { render(null, root); root.remove(); globalThis.fetch = previous; resetTasks(); }
}, 15_000);

test("通讯录表单没有手填 ID，勾选部门后保存直接应用，失败后保留选择", async () => {
  const previous = globalThis.fetch, root = document.createElement("div"); document.body.append(root); let rejected = true;
  const saves: unknown[] = [];
  globalThis.fetch = (async (url: string, options?: RequestInit) => {
    if (String(url) === "/api/views/close") return new Response("{}");
    if (String(url) === "/api/directory/selection") return Response.json({ view: "v", mode: "departments", state: "effective", selected: [], unavailable: 0, children: [{ key: "opaque", name: "技术部" }] });
    saves.push(JSON.parse(String(options?.body)));
    return rejected ? Response.json({ error: "暂未保存", code: "input" }, { status: 409 }) : Response.json({ status: "started" });
  }) as typeof fetch;
  try {
    render(<DirectoryForm />, root); find(root, "选择同步范围").click(); await until(() => !!root.querySelector('input[type="checkbox"]'));
    expect(root.querySelector('input[type="text"]')).toBeNull(); (root.querySelector('.department-tree input[type="checkbox"]') as HTMLInputElement).click();
    await until(() => !find(root, "保存并立即应用").disabled); find(root, "保存并立即应用").click();
    await until(() => root.textContent!.includes("暂未保存")); expect(root.querySelector('[role="dialog"]')).toBeNull();
    rejected = false; find(root, "保存并立即应用").click(); await until(() => root.textContent!.includes("已保存，正在应用"));
    expect(saves).toEqual([{ view: "v", mode: "departments", selected: ["opaque"] }, { view: "v", mode: "departments", selected: ["opaque"] }]);
  } finally { render(null, root); root.remove(); globalThis.fetch = previous; }
});

test("通讯录表单重新读取部门树时保留未保存的勾选；保存后跟踪应用进度，结束时说明结果并通知刷新状态", async () => {
  const previous = globalThis.fetch, root = document.createElement("div"); document.body.append(root);
  const departments = { tech: { key: "tech", name: "技术部" }, sales: { key: "sales", name: "销售部" } };
  let saved = [departments.tech], directory: Record<string, unknown> = { mappings: 3, scope: "", state: "applying", stateText: "", running: "应用新范围：遍历部门" };
  const overviews: number[] = [];
  let hold: PromiseWithResolvers<void> | undefined;
  globalThis.fetch = (async (url: string) => {
    if (String(url) === "/api/views/close") return new Response("{}");
    if (String(url) === "/api/directory/selection") { await hold?.promise; return Response.json({ view: "v", mode: "departments", state: "effective", unavailable: 0, selected: saved,
      children: Object.values(departments) }); }
    if (String(url) === "/api/directory/apply") return Response.json({ status: "started" });
    if (String(url) === "/api/overview") { overviews.push(Date.now()); return Response.json({ service: { state: "ready", attention: [], directory } }); }
    throw new Error("unexpected " + url);
  }) as typeof fetch;
  const box = (name: string) => [...root.querySelectorAll("label")].find(label => label.textContent!.startsWith(name))!.querySelector("input") as HTMLInputElement;
  const slowly = async (check: () => boolean) => { const limit = Date.now() + 8000; while (!check() && Date.now() < limit) await Bun.sleep(20); expect(check()).toBe(true); };
  // Held until the button reads 正在读取…, then until the tree is back.
  const reread = async () => {
    hold = Promise.withResolvers<void>(); find(root, "重新读取部门树").click();
    await until(() => root.textContent!.includes("正在读取…"));
    hold.resolve(); hold = undefined;
    await until(() => find(root, "重新读取部门树")?.disabled === false);
  };
  let settled = 0;
  try {
    render(<DirectoryForm onSettled={() => settled++} />, root); find(root, "选择同步范围").click();
    await until(() => root.textContent!.includes("已选 1 个部门。"));
    // Nothing changed here: reading again takes what the service has saved now.
    saved = [departments.sales];
    await reread(); expect(root.textContent).toContain("已选 1 个部门。");
    // Ticked but not saved: reading again keeps the ticks.
    box("技术部").click(); await until(() => root.textContent!.includes("已选 2 个部门。"));
    await reread(); expect(root.textContent).toContain("已选 2 个部门。");
    find(root, "保存并立即应用").click();
    await slowly(() => root.textContent!.includes("已保存，正在应用新范围（应用新范围：遍历部门）"));
    expect(settled).toBe(0);
    directory = { mappings: 7, scope: "", state: "effective", stateText: "已生效" };
    await slowly(() => root.textContent!.includes("新范围已生效：在册成员 7 名。"));
    expect(settled).toBe(1);
    // Followed no further once it has ended.
    const polls = overviews.length; await Bun.sleep(2500); expect(overviews).toHaveLength(polls);
  } finally { render(null, root); root.remove(); globalThis.fetch = previous; }
}, 30_000);

// Rules carried over from the retired terminal picker (W5): a department includes its subdepartments, mixed selections across branches, at most 200.
test("通讯录表单跨分支混选；已选部门之下标出已包含，选上级时并入已单独勾选的下级；最多 200 个部门", async () => {
  const { MAX_DEPARTMENTS } = await import("../../console/ui/src/write-forms.tsx");
  const { MAX_SCOPE_DEPARTMENTS } = await import("../../src/integrations/open-platform/directory-scope.ts");
  expect(MAX_DEPARTMENTS).toBe(MAX_SCOPE_DEPARTMENTS);
  const previous = globalThis.fetch, root = document.createElement("div"); document.body.append(root);
  const saves: unknown[] = [];
  const children: Record<string, { key: string; name: string }[]> = { tech: [{ key: "dev", name: "研发组" }, { key: "ops", name: "运维组" }], dev: [{ key: "web", name: "前端" }] };
  let many = false;
  globalThis.fetch = (async (url: string, options?: RequestInit) => {
    if (String(url) === "/api/views/close") return new Response("{}");
    if (String(url) === "/api/directory/selection") return Response.json({ view: "v", mode: "departments", state: "effective", unavailable: 0,
      selected: many ? Array.from({ length: 201 }, (_, i) => ({ key: `d${i}`, name: `部门${i}` })) : [],
      children: [{ key: "tech", name: "技术部" }, { key: "sales", name: "销售部" }] });
    const body = JSON.parse(String(options?.body));
    if (String(url) === "/api/directory/children") return Response.json({ children: children[body.parent] ?? [] });
    saves.push(body);
    return Response.json({ status: "started" });
  }) as typeof fetch;
  const box = (name: string) => [...root.querySelectorAll("label")].find(label => label.textContent!.startsWith(name))!.querySelector("input") as HTMLInputElement;
  const expand = async (index: number, name: string) => {
    ([...root.querySelectorAll("button")].filter(button => button.textContent === "下级部门")[index] as HTMLButtonElement).click();
    await until(() => [...root.querySelectorAll("label")].some(label => label.textContent!.startsWith(name)));
  };
  try {
    render(<DirectoryForm />, root); find(root, "选择同步范围").click(); await until(() => !!root.querySelector('input[type="checkbox"]'));
    await expand(0, "研发组"); await expand(1, "前端");
    // Across branches: a subdepartment of one and another top-level department.
    box("前端").click(); box("销售部").click();
    await until(() => root.textContent!.includes("已选 2 个部门。"));
    // Selecting 研发组 takes in 前端 chosen on its own; below it the box is shown as included and cannot be changed.
    box("研发组").click();
    await until(() => root.textContent!.includes("（已包含在「研发组」中）"));
    expect(box("前端").checked).toBe(true); expect(box("前端").disabled).toBe(true);
    expect(root.textContent).toContain("（已包含在「研发组」中）");
    expect(box("运维组").disabled).toBe(false);
    find(root, "保存并立即应用").click(); await until(() => saves.length === 1);
    expect(saves[0]).toEqual({ view: "v", mode: "departments", selected: ["sales", "dev"] });
    render(null, root);
    many = true;
    render(<DirectoryForm />, root); find(root, "选择同步范围").click(); await until(() => root.textContent!.includes("最多选 200 个部门"));
    expect(find(root, "保存并立即应用").disabled).toBe(true);
  } finally { render(null, root); root.remove(); globalThis.fetch = previous; }
});

test("通讯录表单全选勾上全部一级部门，再点清空；部门只在勾选框里取消，没有展开到的已选部门可以一并取消", async () => {
  const previous = globalThis.fetch, root = document.createElement("div"); document.body.append(root);
  const saves: unknown[] = [];
  globalThis.fetch = (async (url: string, options?: RequestInit) => {
    if (String(url) === "/api/views/close") return new Response("{}");
    if (String(url) === "/api/directory/selection") return Response.json({ view: "v", mode: "departments", state: "effective", unavailable: 0,
      selected: [{ key: "web", name: "前端" }, { key: "sales", name: "销售部" }], children: [{ key: "tech", name: "技术部" }, { key: "sales", name: "销售部" }] });
    const body = JSON.parse(String(options?.body));
    if (String(url) === "/api/directory/children") return Response.json({ children: body.parent === "tech" ? [{ key: "web", name: "前端" }] : [] });
    saves.push(body);
    return Response.json({ status: "started" });
  }) as typeof fetch;
  const box = (name: string) => [...root.querySelectorAll("label")].find(label => label.textContent!.startsWith(name))!.querySelector("input") as HTMLInputElement;
  const all = () => [box("全选").checked, box("全选").indeterminate];
  try {
    render(<DirectoryForm />, root); find(root, "选择同步范围").click(); await until(() => root.textContent!.includes("已选 2 个部门。"));
    expect([...root.querySelectorAll("button")].filter(button => button.textContent!.startsWith("移除"))).toEqual([]);
    expect(root.textContent).toContain("全选（2 个一级部门）");
    expect(all()).toEqual([false, true]);
    // 前端 is below 技术部, which is not opened: no box to untick yet.
    expect(root.textContent).toContain("其中 1 个在尚未展开的下级部门里（前端），展开到它们可以取消勾选。");
    find(root, "下级部门").click(); await until(() => [...root.querySelectorAll("label")].some(label => label.textContent!.startsWith("前端")));
    expect(root.textContent).not.toContain("尚未展开的下级部门里");
    box("前端").click(); await until(() => root.textContent!.includes("已选 1 个部门。"));
    // All: every top-level department, and nothing below them on its own.
    box("前端").click(); await until(() => root.textContent!.includes("已选 2 个部门。"));
    box("全选").click(); await until(() => root.textContent!.includes("已选 2 个部门。"));
    expect(all()).toEqual([true, false]);
    expect([box("技术部").checked, box("销售部").checked, box("前端").checked, box("前端").disabled]).toEqual([true, true, true, true]);
    box("销售部").click(); await until(() => root.textContent!.includes("已选 1 个部门。"));
    expect(all()).toEqual([false, true]);
    box("全选").click(); await until(() => root.textContent!.includes("已选 2 个部门。"));
    box("全选").click(); await until(() => root.textContent!.includes("已选 0 个部门。"));
    expect(all()).toEqual([false, false]); expect(find(root, "保存并立即应用").disabled).toBe(true);
    box("全选").click(); await until(() => !find(root, "保存并立即应用").disabled);
    find(root, "保存并立即应用").click(); await until(() => saves.length === 1);
    expect(saves[0]).toEqual({ view: "v", mode: "departments", selected: ["tech", "sales"] });
    // Read again with 前端 saved and 技术部 closed: the one without a box is dropped by its button.
    render(null, root);
    render(<DirectoryForm />, root); find(root, "选择同步范围").click(); await until(() => root.textContent!.includes("已选 2 个部门。"));
    find(root, "取消这 1 个").click(); await until(() => root.textContent!.includes("已选 1 个部门。"));
    expect(root.textContent).not.toContain("尚未展开的下级部门里");
  } finally { render(null, root); root.remove(); globalThis.fetch = previous; }
});

test("部署部门选择的全选勾上全部一级部门，再点清空", async () => {
  const { DeploymentDirectoryPicker } = await import("../../console/ui/src/deployment-directory.tsx");
  const previous = globalThis.fetch, root = document.createElement("div"); document.body.append(root);
  const changes: unknown[] = [];
  globalThis.fetch = (async (url: string) => {
    if (String(url) === "/api/lifecycle/directory/open") return Response.json({ view: "tree", children: [{ key: "a", name: "技术部" }, { key: "b", name: "销售部" }] });
    throw new Error("unexpected " + url);
  }) as typeof fetch;
  const box = (name: string) => [...root.querySelectorAll("label")].find(label => label.textContent!.startsWith(name))!.querySelector("input") as HTMLInputElement;
  try {
    render(<DeploymentDirectoryPicker onChange={value => changes.push(value)} />, root); find(root, "读取部署部门树").click();
    await until(() => root.textContent!.includes("全选（2 个一级部门）"));
    box("全选").click(); await until(() => root.textContent!.includes("已选 2 个部门。"));
    expect(changes.at(-1)).toEqual({ view: "tree", selected: ["a", "b"] });
    expect([box("技术部").checked, box("销售部").checked, box("全选").checked]).toEqual([true, true, true]);
    box("技术部").click(); await until(() => root.textContent!.includes("已选 1 个部门。"));
    expect([box("全选").checked, box("全选").indeterminate]).toEqual([false, true]);
    expect(changes.at(-1)).toEqual({ view: "tree", selected: ["b"] });
    box("全选").click(); await until(() => root.textContent!.includes("已选 2 个部门。"));
    box("全选").click(); await until(() => root.textContent!.includes("已选 0 个部门。"));
    expect(changes.at(-1)).toBeNull();
  } finally { render(null, root); root.remove(); globalThis.fetch = previous; }
});

test("运行参数表单带原始摘要和明确修改项生成预览", async () => {
  const previous = globalThis.fetch, root = document.createElement("div"); document.body.append(root); let sent: unknown;
  globalThis.fetch = (async (url: string, options?: RequestInit) => {
    if (String(url) === "/api/views/close") return new Response("{}");
    if (String(url) === "/api/forms/runtime") return Response.json({ hash: "base", values: {}, groups: [{ label: "并发", description: "合成说明", options: [{ key: "BOT_MAX_ACTIVE_REQUESTS", label: "请求并发上限", default: "32", range: [1, 1000], description: "并发" }] }] });
    sent = JSON.parse(String(options?.body)); return Response.json({ id: "p", summary: ["并发改为 16"], expiresAt: Date.now() + 60000 });
  }) as typeof fetch;
  try {
    render(<RuntimeForm />, root); await until(() => !!root.querySelector('input[type="number"]'));
    const input = root.querySelector("input")!; input.value = "16"; input.dispatchEvent(new Event("input", { bubbles: true }));
    await until(() => !find(root, "校验并预览").disabled); find(root, "校验并预览").click(); await until(() => !!root.querySelector('[role="dialog"]'));
    expect(sent).toEqual({ operation: "runtime-configure", params: { hash: "base", changes: { BOT_MAX_ACTIVE_REQUESTS: "16" } } });
  } finally { render(null, root); root.remove(); globalThis.fetch = previous; }
});

test("资料和文档参数归到自己的页面，保存时只提交该页修改并保留完整配置摘要", async () => {
  const previous = globalThis.fetch, root = document.createElement("div"); document.body.append(root);
  let sent: unknown;
  globalThis.fetch = (async (url: string, options?: RequestInit) => {
    if (String(url) === "/api/forms/runtime") return Response.json({ hash: "whole-config", values: {}, groups: [
      { label: "缓存与索引", description: "索引与缓存", options: [
        { key: "BOT_INDEX_MAX_FILES", label: "索引文件上限", default: "20000" }, { key: "PI_CACHE_RETENTION", label: "模型缓存保留", default: "short" },
      ] },
      { label: "文档处理", description: "文档环境", options: [{ key: "BOT_DOCUMENT_ENV", label: "共享文档环境覆盖", default: "" }] },
    ] });
    sent = JSON.parse(String(options?.body)); return Response.json({ id: "plan-runtime", summary: ["应用参数"], expiresAt: Date.now() + 60000 });
  }) as typeof fetch;
  try {
    render(<RuntimeForm />, root); await until(() => root.textContent!.includes("模型缓存保留"));
    expect(root.textContent).not.toContain("索引文件上限"); expect(root.textContent).not.toContain("文档处理");
    render(<RuntimeForm area="materials" />, root); await until(() => root.textContent!.includes("索引文件上限"));
    expect(root.textContent).not.toContain("模型缓存保留");
    const input = root.querySelector<HTMLInputElement>("input")!; input.value = "25000"; input.dispatchEvent(new Event("input", { bubbles: true }));
    await until(() => !find(root, "校验并预览").disabled); find(root, "校验并预览").click(); await until(() => !!root.querySelector('[role="dialog"]'));
    expect(sent).toEqual({ operation: "runtime-configure", params: { hash: "whole-config", changes: { BOT_INDEX_MAX_FILES: "25000" } } });
  } finally { render(null, root); root.remove(); globalThis.fetch = previous; }
});

test("正在跟踪的任务打开 TaskSheet 时复用 followTask 的状态，不再发起重复的 /api/tasks/:id 轮询", async () => {
  const previous = globalThis.fetch, root = document.createElement("div"); document.body.append(root); resetTasks();
  const running: TaskView = { id: "task-shared-poll", operation: "install", state: "running", needsRecovery: false, createdAt: Date.now() };
  let detailCalls = 0, eventCalls = 0;
  globalThis.fetch = (async (url: string, options?: RequestInit) => {
    if (String(url) === `/api/tasks/${running.id}`) { detailCalls++; return Response.json(running); }
    if (String(url) === `/api/tasks/${running.id}/events`) {
      eventCalls++;
      return new Response(new ReadableStream({ start(stream) {
        stream.enqueue(new TextEncoder().encode(": keepalive\n\n"));
        options?.signal?.addEventListener("abort", () => { try { stream.close(); } catch {} }, { once: true });
      } }));
    }
    throw new Error("unexpected " + url);
  }) as typeof fetch;
  try {
    followTask(running);
    render(<TaskSheet />, root);
    await until(() => eventCalls === 1 && root.textContent!.includes("执行中"));
    // TaskSheet immediately displays the followed snapshot without firing an extra GET /api/tasks/:id on mount.
    await Bun.sleep(150);
    expect(detailCalls).toBe(0);
  } finally { render(null, root); root.remove(); globalThis.fetch = previous; resetTasks(); }
});

test("后台任务确认成功后逐秒倒计时关闭，打开详情期间不会被计时器关闭", async () => {
  const previous = globalThis.fetch, root = document.createElement("div"); document.body.append(root);
  const success: TaskView = { id: "activity-fixture", operation: "restart", state: "succeeded", needsRecovery: false, createdAt: 1,
    result: { message: "已完成", outcome: "success", exitCode: 0, finalState: "running" } };
  globalThis.fetch = (async (_url: string) => Response.json(success)) as typeof fetch;
  jest.useFakeTimers();
  try {
    await act(() => { followTask({ ...success, state: "running", result: undefined }); showTask(null); render(<ActivityTray />, root); });
    expect(root.textContent).toContain("执行中");
    await act(async () => { jest.advanceTimersByTime(2000); for (let i = 0; i < 4; i++) await Promise.resolve(); });
    expect(root.textContent).toContain("将于 10 秒后自动关闭");
    for (let seconds = 9; seconds >= 1; seconds--) {
      await act(() => { jest.advanceTimersByTime(1000); });
      expect(root.textContent).toContain(`将于 ${seconds} 秒后自动关闭`);
    }
    expect(root.querySelector(".activity-item") !== null).toBe(true);
    await act(() => { showTask(success.id); });
    await act(() => { jest.advanceTimersByTime(20_000); });
    await act(() => { showTask(null); });
    expect(root.textContent).toContain("已完成");
    expect(root.textContent).toContain("将于 10 秒后自动关闭");
    await act(() => { jest.advanceTimersByTime(9999); });
    expect(root.querySelector(".activity-item") !== null).toBe(true);
    expect(root.textContent).toContain("将于 1 秒后自动关闭");
    await act(() => { jest.advanceTimersByTime(1); });
    expect(root.querySelector(".activity-tray") === null).toBe(true);
  } finally { render(null, root); root.remove(); resetTasks(); jest.useRealTimers(); globalThis.fetch = previous; }
});

test("失败、中断、未知、未完成和需要恢复的后台任务不会自动收起", async () => {
  const previous = globalThis.fetch, root = document.createElement("div"); document.body.append(root);
  const success: TaskView = { id: "activity-fixture", operation: "restart", state: "succeeded", needsRecovery: false, createdAt: 1,
    result: { message: "已完成", outcome: "success", exitCode: 0, finalState: "running" } };
  let current: TaskView = success;
  globalThis.fetch = (async (_url: string) => Response.json(current)) as typeof fetch;
  jest.useFakeTimers();
  try {
    for (const patch of [
      { state: "failed" }, { state: "interrupted" }, { state: "unknown" }, { state: "not-accepted" }, { state: "running" },
      { needsRecovery: true }, { result: undefined }, { result: { ...success.result!, exitCode: 1, outcome: "failure" } },
    ]) {
      await act(() => { render(null, root); resetTasks(); current = { ...success, ...patch }; followTask(current); showTask(null); render(<ActivityTray />, root); });
      await act(async () => { jest.advanceTimersByTime(30_000); for (let i = 0; i < 4; i++) await Promise.resolve(); });
      expect(root.querySelector(".activity-item") !== null).toBe(true);
      expect(root.textContent).not.toContain("自动关闭");
    }
  } finally { render(null, root); root.remove(); resetTasks(); jest.useRealTimers(); globalThis.fetch = previous; }
});
