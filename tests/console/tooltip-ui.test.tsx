/** @jsxImportSource preact */
import { afterAll, afterEach, expect, jest, test } from "bun:test";
import { GlobalRegistrator } from "../helpers/dom.tsx";
const registered = !GlobalRegistrator.isRegistered;
if (registered) GlobalRegistrator.register({ url: "http://127.0.0.1:10001/" });
const { render } = await import("preact");
const { useState } = await import("preact/hooks");
const { act } = await import("preact/test-utils");
const { TooltipLayer } = await import("../../console/ui/src/tooltip.tsx");
afterAll(async () => { if (registered) await GlobalRegistrator.unregister(); });

const tip = () => document.querySelector<HTMLElement>('[role="tooltip"]');
const pointer = (type: string, target: Element, pointerType = "mouse") =>
  target.dispatchEvent(new PointerEvent(type, { bubbles: true, cancelable: true, pointerType, clientX: 40, clientY: 20 }));
const hover = (target: Element, pointerType?: string) => pointer("pointerover", target, pointerType);
const key = (name: string) => document.dispatchEvent(new KeyboardEvent("keydown", { key: name, bubbles: true }));

let change: { text(value: string): void; shown(value: boolean): void } | undefined;
function Page() {
  const [text, setText] = useState("主机上的完整路径"), [shown, setShown] = useState(true);
  change = { text: setText, shown: setShown };
  return <div>
    <button type="button" class="refresh" aria-label="刷新统计" data-tip="刷新"><span class="icon">↻</span></button>
    <span class="pill" data-tip="机器人状态">运行中</span>
    <p class="plain">普通文字</p>
    <button type="button" class="logout" aria-label="退出登录" data-tip="退出登录"><span class="icon">⎋</span></button>
    {shown && <input aria-describedby="note" data-tip={text} />}
    <span id="note">说明</span>
    <TooltipLayer />
  </div>;
}

const root = document.createElement("div");
document.body.append(root);
afterEach(() => { render(null, root); change = undefined; jest.useRealTimers(); });
const at = (selector: string) => root.querySelector<HTMLElement>(selector)!;

test("悬停提示：停留片刻后显示，在相邻控件间移动时立即切换；移开、按下或 Esc 后隐藏，按过的控件要移开后才再显示", async () => {
  jest.useFakeTimers();
  await act(() => { render(<Page />, root); });
  const refresh = at(".refresh");
  await act(() => { hover(refresh.querySelector(".icon")!); });
  await act(() => { jest.advanceTimersByTime(499); });
  expect(tip()).toBeNull();
  await act(() => { jest.advanceTimersByTime(1); });
  expect(tip()?.textContent).toBe("刷新");
  // The hint describes the control; the hint of a control named by it is not read twice.
  expect(refresh.getAttribute("aria-describedby")).toBe(tip()!.id);
  await act(() => { hover(at(".pill")); });
  expect(tip()?.textContent).toBe("机器人状态");
  expect(refresh.hasAttribute("aria-describedby")).toBe(false);
  expect(at(".pill").getAttribute("aria-describedby")).toBe(tip()!.id);
  await act(() => { hover(at(".plain")); });
  expect(tip()).toBeNull();
  expect(at(".pill").hasAttribute("aria-describedby")).toBe(false);
  await act(() => { hover(at(".logout")); });
  expect(tip()?.textContent).toBe("退出登录");
  expect(at(".logout").hasAttribute("aria-describedby")).toBe(false);

  // A press hides the hint; moving within the pressed control does not bring it back, leaving and coming back does.
  await act(() => { pointer("pointerdown", at(".logout .icon")); });
  expect(tip()).toBeNull();
  await act(() => { hover(at(".logout")); });
  await act(() => { jest.advanceTimersByTime(650); });
  expect(tip()).toBeNull();
  await act(() => { hover(at(".plain")); hover(at(".logout .icon")); });
  await act(() => { jest.advanceTimersByTime(500); });
  expect(tip()?.textContent).toBe("退出登录");
  await act(() => { key("Escape"); });
  expect(tip()).toBeNull();
  await act(() => { hover(at(".logout")); });
  await act(() => { jest.advanceTimersByTime(650); });
  expect(tip()).toBeNull();

  // Touch has no hover: a tap shows nothing.
  await act(() => { hover(at(".plain")); hover(at(".pill"), "touch"); });
  await act(() => { jest.advanceTimersByTime(650); });
  expect(tip()).toBeNull();
});

test("键盘移到控件上立即显示提示，点击得到的焦点不显示；提示随文字更新，控件移除时消失；保留控件原有的描述", async () => {
  jest.useFakeTimers();
  await act(() => { render(<Page />, root); });
  const input = () => root.querySelector("input")!;
  await act(() => { pointer("pointerdown", input()); input().focus(); });
  await act(() => { jest.advanceTimersByTime(650); });
  expect(tip()).toBeNull();
  await act(() => { input().blur(); });

  await act(() => { key("Tab"); input().focus(); });
  expect(tip()?.textContent).toBe("主机上的完整路径");
  expect(input().getAttribute("aria-describedby")).toBe(`note ${tip()!.id}`);
  await act(() => { change!.text("新的说明"); });
  await act(async () => { await Promise.resolve(); });
  expect(tip()?.textContent).toBe("新的说明");
  // The pointer passing over plain text leaves the keyboard's hint.
  await act(() => { hover(at(".plain")); jest.advanceTimersByTime(30); });
  expect(tip()?.textContent).toBe("新的说明");
  await act(() => { input().blur(); });
  expect(tip()).toBeNull();
  expect(input().getAttribute("aria-describedby")).toBe("note");

  await act(() => { hover(at(".pill")); jest.advanceTimersByTime(500); });
  expect(tip()?.textContent).toBe("机器人状态");
  await act(() => { key("Tab"); input().focus(); });
  expect(tip()?.textContent).toBe("新的说明");
  await act(() => { change!.shown(false); });
  await act(async () => { await Promise.resolve(); });
  expect(tip()).toBeNull();
});
