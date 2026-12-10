/** @jsxImportSource preact */
import { afterAll, expect, test } from "bun:test";
import { GlobalRegistrator } from "../helpers/dom.tsx";
const registered = !GlobalRegistrator.isRegistered;
if (registered) GlobalRegistrator.register({ url: "http://127.0.0.1:10001/" });
const { render } = await import("preact");
const { PushRecords } = await import("../../console/ui/src/push-records.tsx");
const { PushGroups } = await import("../../console/ui/src/push-groups.tsx");
const { PushSettingsForm } = await import("../../console/ui/src/push.tsx");
afterAll(async () => { if (registered) await GlobalRegistrator.unregister(); });
const until = async (check: () => boolean) => { const end = Date.now() + 3000; while (!check() && Date.now() < end) await Bun.sleep(10); expect(check()).toBe(true); };
const button = (root: Element, text: string) => [...root.querySelectorAll("button")].find(value => value.textContent === text)!;
const type = (input: HTMLInputElement | HTMLSelectElement, value: string, event = "input") => {
  input.value = value;
  input.dispatchEvent(new Event(event, { bubbles: true }));
};

const item = (id: string, state: string, extra: Record<string, unknown> = {}) => ({ id, subject: `推送${id}`, mode: "reply", state, pusher: "推送人 · 138****0009", createdAt: 1,
  confirmedAt: 2, deadline: 3, closedAt: state === "closed" ? 4 : null, closeReason: state === "closed" ? "deadline" : null, summaryState: state === "closed" ? "sent" : null,
  of: null, followUp: null, counts: { total: 2, groups: 0, delivered: 2, failed: 0, answered: 1 }, ...extra });
const recipient = (key: string, name: string, answered: boolean, handed: { forwardedBy?: string; forwardedTo?: string[] } = {}) => ({ key, name, phone: `138****000${key.slice(-1)}`, group: false, sendState: "sent", sendError: null, sentAt: 2,
  ackedAt: answered ? 2 : null, clicks: 0, choice: null, choiceAt: null, repliedAt: answered ? 3 : null, answered,
  reply: answered ? { text: "已盘点", files: [{ name: "清单.xlsx", size: 20, kind: "file" }], senders: [] } : null, forwardedBy: handed.forwardedBy ?? null, forwardedTo: handed.forwardedTo ?? [], values: [answered ? "120" : "80"] });
const detail = (id: string, state: string) => ({ view: `view-${id}`, push: { ...item(id, state), body: "请回复", options: [], defaultDeadline: true, target: ["部门 技术部（含下级）"],
  cc: [{ key: "cc1", name: "王五", phone: "138****0003" }], summaryError: null, summaryAt: state === "closed" ? 5 : null,
  files: [{ name: "notice.pdf", size: 2048 }], fields: ["target"], reminders: { recipients: true, sent: 1, next: state === "closed" ? null : 7 } },
  recipients: [recipient("r1", "张三", true, { forwardedTo: ["赵六"] }), recipient("r2", "李四", false, { forwardedBy: "孙七" })] });

test("推送记录：列表打开详情，按未答复筛选，补推送选中的人，修改抄送，下载汇总包，删除已截止的推送", async () => {
  const previous = globalThis.fetch, root = document.createElement("div"); document.body.append(root);
  const calls: [string, unknown][] = [], clicked: string[] = [];
  const click = HTMLAnchorElement.prototype.click;
  HTMLAnchorElement.prototype.click = function (this: HTMLAnchorElement) { clicked.push(this.getAttribute("href")!); };
  globalThis.fetch = (async (url: string, options?: RequestInit) => {
    // Components of earlier files in the same process may still finish; only this page's requests are answered.
    if (!String(url).startsWith("/api/push/")) return new Response("{}");
    const body = options?.body ? JSON.parse(String(options.body)) : undefined;
    calls.push([String(url), body]);
    switch (String(url)) {
      case "/api/push/list": return Response.json({ pushes: [item("aaaa2345", "open"), item("bbbb2345", "closed")], more: false,
        totals: { sent: 3, followUps: 1, live: 1, delivered: 4, acked: 3, replyDelivered: 2, replied: 1 } });
      case "/api/push/detail": case "/api/push/cc": return Response.json(detail(body.id, body.id === "aaaa2345" ? "open" : "closed"));
      case "/api/push/remind": return Response.json({ resent: body.people?.length ?? 1 });
      case "/api/push/package": return Response.json({ url: "/download/push-1", filename: "推送汇总.zip", expiresAt: Date.now() + 60_000 });
      default: return Response.json({ ok: true });
    }
  }) as typeof fetch;
  try {
    render(<PushRecords />, root);
    await until(() => root.textContent!.includes("推送aaaa2345"));
    expect(calls[0]).toEqual(["/api/push/list", { group: null }]);
    expect(root.textContent).toContain("已发出 3 条推送（含补推送 1 条，进行中 1 条）。已结束的推送按送达的人或群计：确认率 75%（3/4），回复率 50%（1/2）。");
    button(root, "查看").click();
    await until(() => root.textContent!.includes("已盘点"));
    expect(root.textContent).toContain("部门 技术部（含下级）");
    expect(root.textContent).toContain("已自动提醒 1 次，下一次进度通知和提醒 ");
    expect(root.textContent).toContain("附件notice.pdf（2.0 KB）");
    expect(root.textContent).toContain("每人内容target（每个接收人的卡片上只有自己的，见下面名单）");
    expect(root.textContent).toContain("target 120");
    // Handed on: by whom under the name, to whom after the answer.
    expect(root.textContent).toContain("李四孙七 转来");
    expect(root.textContent).toContain("；已转给 赵六");
    // Only 李四 is waiting; 补推送 the selection.
    [...root.querySelectorAll<HTMLButtonElement>('[aria-label="接收人筛选"] button')].find(each => each.textContent === "未答复")!.click();
    await until(() => !root.textContent!.includes("张三"));
    root.querySelector<HTMLInputElement>('input[aria-label="选择 李四"]')!.click();
    await until(() => !!button(root, "只给选中的 1 人"));
    button(root, "只给选中的 1 人").click();
    await until(() => !!button(root, "确认重发选中"));
    expect(calls.some(call => call[0] === "/api/push/remind")).toBe(false);
    button(root, "确认重发选中").click();
    await until(() => root.textContent!.includes("已重新发出 1 张卡片"));
    expect(calls.find(call => call[0] === "/api/push/remind")![1]).toEqual({ view: "view-aaaa2345", id: "aaaa2345", people: ["r2"] });
    // CCs: keep 王五, add one by number, reject duplicate phone.
    button(root, "修改").click();
    await until(() => !!root.querySelector('input[aria-label="抄送人手机号"]'));
    type(root.querySelector<HTMLInputElement>('input[aria-label="抄送人手机号"]')!, "139 0000 0004");
    type(root.querySelector<HTMLInputElement>('input[aria-label="抄送人姓名"]')!, "赵六");
    await until(() => !button(root, "加入").disabled);
    button(root, "加入").click();
    await until(() => root.textContent!.includes("赵六 · 13900000004"));
    type(root.querySelector<HTMLInputElement>('input[aria-label="抄送人手机号"]')!, "13900000004");
    await until(() => !button(root, "加入").disabled);
    button(root, "加入").click();
    await until(() => root.textContent!.includes("这个手机号已在抄送名单里"));
    button(root, "保存抄送").click();
    await until(() => root.textContent!.includes("抄送人已保存"));
    expect(calls.find(call => call[0] === "/api/push/cc")![1]).toEqual({ view: "view-aaaa2345", id: "aaaa2345", cc: [{ key: "cc1" }, { phone: "13900000004", name: "赵六" }] });
    button(root, "下载汇总包").click();
    await until(() => clicked.length === 1);
    expect(clicked).toEqual(["/download/push-1"]);
    expect(calls.find(call => call[0] === "/api/push/package")![1]).toEqual({ view: "view-aaaa2345", id: "aaaa2345" });
    // A live push cannot be deleted; a closed one asks once more.
    expect(button(root, "删除推送")).toBeUndefined();
    button(root, "收起").click();
    await until(() => !root.textContent!.includes("已盘点"));
    [...root.querySelectorAll("button")].filter(each => each.textContent === "查看")[1]!.click();
    await until(() => !!button(root, "删除推送"));
    button(root, "删除推送").click();
    await until(() => !!button(root, "确认删除"));
    const lists = () => calls.filter(call => call[0] === "/api/push/list").length, before = lists();
    button(root, "确认删除").click();
    await until(() => calls.some(call => call[0] === "/api/push/delete"));
    expect(calls.find(call => call[0] === "/api/push/delete")![1]).toEqual({ id: "bbbb2345" });
    // The list is read again (before the fetch stub goes).
    await until(() => lists() === before + 1);
    await until(() => !root.querySelector(".push-detail"));
  } finally { render(null, root); root.remove(); globalThis.fetch = previous; HTMLAnchorElement.prototype.click = click; }
});

test("推送记录里的群：按群名列出，号码一栏写“群”，确认写首次时间和点击次数，人数和补推送按人和群分开说", async () => {
  const previous = globalThis.fetch, root = document.createElement("div"); document.body.append(root);
  const counts = { total: 2, groups: 1, delivered: 2, failed: 0, answered: 1 };
  const group = { ...recipient("r2", "销售一部", false), phone: "群", group: true };
  const acked = { ...group, key: "r3", name: "客服", ackedAt: new Date(2026, 10, 3, 9, 30).getTime(), clicks: 3, answered: true };
  globalThis.fetch = (async (url: string) => {
    if (!String(url).startsWith("/api/push/")) return new Response("{}");
    if (String(url) === "/api/push/list") return Response.json({ pushes: [item("cccc2345", "open", { mode: "ack", counts })], more: false,
      totals: { sent: 1, followUps: 0, live: 1, delivered: 0, acked: 0, replyDelivered: 0, replied: 0 } });
    return Response.json({ view: "view-c", push: { ...item("cccc2345", "open", { mode: "ack", counts }), body: "请确认", options: [], defaultDeadline: false,
      target: ["个人 张三 · 138****0001", "群 销售一部、客服"], cc: [], summaryError: null, summaryAt: null, files: [], fields: [], reminders: { recipients: true, sent: 0, next: null } },
      recipients: [{ ...recipient("r1", "张三", true), ackedAt: 2 }, group, acked] });
  }) as typeof fetch;
  try {
    render(<PushRecords />, root);
    await until(() => root.textContent!.includes("推送cccc2345"));
    // Nothing closed yet: no rates.
    expect(root.textContent).toContain("已发出 1 条推送（进行中 1 条）。");
    expect(root.textContent).not.toContain("确认率");
    button(root, "查看").click();
    await until(() => root.textContent!.includes("销售一部"));
    expect(root.textContent).toContain("群 销售一部、客服");
    expect(root.textContent).toContain("共 1 人、1 个群");
    expect([...root.querySelectorAll(".push-recipients th")].map(th => th.textContent)[1]).toBe("姓名或群");
    const rows = [...root.querySelectorAll(".push-recipients tbody tr")].map(row => [...row.querySelectorAll("td")].slice(1, 3).map(td => td.textContent));
    expect(rows).toEqual([["张三", "138****0001"], ["销售一部", "群"], ["客服", "群"]]);
    expect(root.textContent).toMatch(/已确认（首次 [^）]*09:30[^）]*，共点击 3 次）/);
    expect(button(root, "给没有答复的 1 个群重发卡片")).toBeDefined();
  } finally { render(null, root); root.remove(); globalThis.fetch = previous; }
});

test("推送记录翻页：「更早的推送」带上本页最后一条推送的创建时间和编号", async () => {
  const previous = globalThis.fetch, root = document.createElement("div"); document.body.append(root);
  const calls: unknown[] = [];
  globalThis.fetch = (async (url: string, options?: RequestInit) => {
    if (String(url) !== "/api/push/list") return new Response("{}");
    const body = JSON.parse(String(options!.body)) as { before?: unknown };
    calls.push(body);
    return Response.json({ pushes: body.before ? [item("eeee2345", "closed", { createdAt: 5 })] : [item("dddd2345", "open", { createdAt: 7 }), item("ffff2345", "open", { createdAt: 7 })],
      more: !body.before, totals: { sent: 3, followUps: 0, live: 2, delivered: 0, acked: 0, replyDelivered: 0, replied: 0 } });
  }) as typeof fetch;
  try {
    render(<PushRecords />, root);
    await until(() => root.textContent!.includes("推送ffff2345"));
    button(root, "更早的推送").click();
    await until(() => root.textContent!.includes("推送eeee2345"));
    expect(calls).toEqual([{ group: null }, { group: null, before: { createdAt: 7, id: "ffff2345" } }]);
    expect(button(root, "更早的推送")).toBeUndefined();
  } finally { render(null, root); root.remove(); globalThis.fetch = previous; }
});

test("群名单：读取后按群名登记、改名、停用和重新启用，没写群名不能登记；服务的拒绝原样显示", async () => {
  const previous = globalThis.fetch, root = document.createElement("div"); document.body.append(root);
  const sent: unknown[] = [];
  const group = (key: string, name: string | null, state: string, extra: Record<string, unknown> = {}) => ({ key, name, state, firstSeenAt: 1, lastSeenAt: 2,
    registeredAt: state === "seen" ? null : 3, registeredBy: state === "seen" ? null : "张三 · 138****0001", ...extra });
  let groups = [group("g1", "销售一部", "registered"), group("g2", null, "seen"), group("g3", "旧群", "disabled")];
  globalThis.fetch = (async (url: string, options?: RequestInit) => {
    if (String(url) === "/api/push/groups") return Response.json({ view: "v1", groups, steps: "登记方法：在群里发送“@机器人 /登记群 群名”" });
    if (String(url) !== "/api/push/group") return new Response("{}");
    const body = JSON.parse(String(options!.body));
    sent.push(body);
    if (body.name === "销售一部") return Response.json({ code: "input", error: "群名「销售一部」已经用于另一个群，请换一个" }, { status: 409 });
    groups = groups.map(each => each.key !== body.key ? each : { ...each, state: body.state, ...(body.name ? { name: body.name } : {}) });
    return Response.json({ view: "v2", groups, steps: "登记方法：在群里发送“@机器人 /登记群 群名”" });
  }) as typeof fetch;
  try {
    render(<PushGroups />, root);
    const names = () => [...root.querySelectorAll<HTMLInputElement>('input[aria-label="群名"]')];
    await until(() => names().length === 3);
    expect(names().map(input => input.value)).toEqual(["销售一部", "", "旧群"]);
    expect(root.textContent).toContain("登记方法：在群里发送");
    expect([...root.querySelectorAll(".chip")].map(chip => chip.textContent)).toEqual(["已登记", "未登记", "已停用"]);
    expect(root.textContent).toContain("张三 · 138****0001");
    expect(button(root, "登记").disabled).toBe(true);
    type(names()[1]!, "销售一部");
    await until(() => !button(root, "登记").disabled);
    button(root, "登记").click();
    await until(() => root.textContent!.includes("已经用于另一个群"));
    type(names()[1]!, " 客服 ");
    await until(() => !button(root, "登记").disabled);
    button(root, "登记").click();
    await until(() => root.textContent!.includes("已登记为 客服"));
    expect(sent.at(-1)).toEqual({ view: "v1", key: "g2", state: "registered", name: "客服" });
    expect(button(root, "保存群名")).toBeUndefined();
    type(names()[0]!, "销售1部");
    await until(() => !!button(root, "保存群名"));
    button(root, "保存群名").click();
    await until(() => root.textContent!.includes("群名已改为 销售1部"));
    expect(sent.at(-1)).toEqual({ view: "v2", key: "g1", state: "registered", name: "销售1部" });
    [...root.querySelectorAll("button")].find(each => each.textContent === "停用")!.click();
    await until(() => root.textContent!.includes("已停用：不能再推送到这个群"));
    expect(sent.at(-1)).toEqual({ view: "v2", key: "g1", state: "disabled" });
    [...root.querySelectorAll("button")].filter(each => each.textContent === "重新启用").at(-1)!.click();
    await until(() => root.textContent!.includes("已重新启用"));
    expect(sent.at(-1)).toEqual({ view: "v2", key: "g3", state: "registered" });
  } finally { render(null, root); root.remove(); globalThis.fetch = previous; }
});

test("推送设置的授权：全员勾选，部门可选不能/任意/指定，指定时按路径挑部门、至少一个；非推送人不带授权", async () => {
  const previous = globalThis.fetch, root = document.createElement("div"); document.body.append(root);
  const SETTINGS = {
    view: "v1",
    departments: [{ key: "d1", path: "技术部" }, { key: "d2", path: "技术部/研发组" }, { key: "d9", path: "已不在同步范围的部门", gone: true }],
    roles: [{ key: "p1", name: "张三", phone: "138****0001", admin: false, pusher: true, dailyLimit: null, grants: { all: false, group: true, department: ["d1", "d9"] }, updatedAt: 1 }],
  };
  const saved: unknown[] = [];
  globalThis.fetch = (async (url: string, options?: RequestInit) => {
    if (!String(url).startsWith("/api/push/settings")) return new Response("{}");
    if (options?.method === "POST") saved.push(JSON.parse(String(options.body)));
    return Response.json(SETTINGS);
  }) as typeof fetch;
  try {
    render(<PushSettingsForm />, root);
    await until(() => root.textContent!.includes("张三"));
    const chips = () => [...root.querySelectorAll(".push-grant .chip")].map(chip => [chip.textContent!.replace("×", ""), chip.classList.contains("warn")]);
    expect(chips()).toEqual([["技术部", false], ["已不在同步范围的部门", true]]);
    root.querySelector<HTMLButtonElement>('.push-grant .chip button[aria-label="移除部门"]')!.click();
    await until(() => chips().length === 1);
    const picker = () => root.querySelector<HTMLInputElement>('input[aria-label="添加部门"]')!;
    type(picker(), "研发组");
    await Bun.sleep(20);
    expect(chips()).toHaveLength(1);
    type(picker(), "技术部/研发组");
    await until(() => chips().length === 2);
    expect(picker().value).toBe("");
    root.querySelector<HTMLInputElement>('input[aria-label="全员授权"]')!.click();
    type(root.querySelector<HTMLInputElement>('input[inputmode="tel"]')!, "139 0000 0004");
    await until(() => !button(root, "加入名单").disabled);
    button(root, "加入名单").click();
    await until(() => root.querySelectorAll('select[aria-label="部门授权"]').length === 2);
    const second = () => root.querySelectorAll<HTMLSelectElement>('select[aria-label="部门授权"]')[1]!;
    type(second(), "some", "change");
    await until(() => root.textContent!.includes("至少要选一个部门"));
    expect(button(root, "保存").disabled).toBe(true);
    type(second(), "any", "change");
    root.querySelectorAll<HTMLInputElement>('input[aria-label="群授权"]')[1]!.click();
    await until(() => !button(root, "保存").disabled);
    button(root, "保存").click();
    await until(() => saved.length === 1);
    expect(saved[0]).toEqual({ view: "v1", roles: [
      { key: "p1", admin: false, pusher: true, dailyLimit: null, grants: { all: true, group: true, department: ["d9", "d2"] } },
      { phone: "13900000004", admin: false, pusher: true, dailyLimit: null, grants: { all: false, group: true, department: "any" } }] });
    await until(() => root.textContent!.includes("已保存"));
    type(root.querySelector<HTMLInputElement>('input[aria-label="频次上限"]')!, "9999");
    await until(() => button(root, "保存").disabled);
    const pusher = root.querySelector<HTMLInputElement>('input[aria-label="推送人"]')!;
    root.querySelector<HTMLInputElement>('input[aria-label="管理员"]')!.click();
    pusher.click();
    await until(() => root.querySelector<HTMLSelectElement>('select[aria-label="部门授权"]')!.disabled && !button(root, "保存").disabled);
    expect(root.querySelector<HTMLInputElement>('input[aria-label="群授权"]')!.disabled).toBe(true);
    button(root, "保存").click();
    await until(() => saved.length === 2);
    expect(saved[1]).toEqual({ view: "v1", roles: [{ key: "p1", admin: true, pusher: false, dailyLimit: null, grants: { all: false, group: false, department: "none" } }] });
  } finally { render(null, root); root.remove(); globalThis.fetch = previous; }
});
