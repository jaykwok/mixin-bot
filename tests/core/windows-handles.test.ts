import { expect, test } from "bun:test";
import { type HandleEvent, WindowsHandles } from "../../src/core/windows-handles.ts";

function fixture(failures: bigint[] = []) {
  const events: HandleEvent[] = [], closed: bigint[] = [];
  let lastError = 6;
  const native = {
    CloseHandle: (value: bigint) => { closed.push(value); lastError = 6; return failures.includes(value) ? 0 : 1; },
    GetLastError: () => lastError,
  } as unknown as WindowsHandles["native"];
  const resources = new WindowsHandles({ native, observe: event => { events.push(event); lastError = 999; } });
  return { resources, events, closed };
}

test("close-only owners need no directory native library and retain terminal failure across repeated close", () => {
  let attempts = 0, error = 6;
  const resources = new WindowsHandles({ closeNative: { CloseHandle: () => { attempts++; error = 6; return 0; }, GetLastError: () => error },
    observe: () => { error = 999; } });
  const owner = resources.own(1n, "synthetic-process", "OpenProcess");
  expect(() => owner.close()).toThrow("Windows error 6");
  expect(() => owner.close()).toThrow("Windows error 6");
  expect(attempts).toBe(1);
});

test("native close failures capture LastError before observation, close other owners, and preserve the business cause", async () => {
  const { resources, events, closed } = fixture([2n, 3n]);
  const owners = [1n, 2n, 3n].map(value => resources.own(value, `entity-${value}`, "test-open"));
  const business = new Error("original metadata failure");
  let failure: AggregateError | undefined;
  try { await resources.closeAll(owners, business); } catch (error) { failure = error as AggregateError; }
  expect(failure?.cause).toBe(business);
  expect(failure?.errors.map(error => [error.win32, error.code])).toEqual([[6, "EBADF"], [6, "EBADF"]]);
  expect(closed).toEqual([3n, 2n, 1n]);
  expect(owners).toEqual([]);
  expect(events.filter(event => event.phase === "close-result").map(event => [event.success, event.win32]))
    .toEqual([[false, 6], [false, 6], [true, undefined]]);
});

test("a numeric handle reused after closing has a new open sequence; each owner closes at most once", () => {
  const { resources, events, closed } = fixture();
  const first = resources.own(20n, "first", "test-open"); first.close(); first.close();
  expect(() => first.value).toThrow("no longer owned");
  const second = resources.own(20n, "second", "test-open"); second.close(); second.close();
  expect(first.openSequence).not.toBe(second.openSequence);
  expect(closed).toEqual([20n, 20n]);
  const opened = events.filter(event => event.phase === "owned");
  for (const event of opened) {
    expect(events.filter(item => item.phase === "close-result" && item.openSequence === event.openSequence && item.success)).toHaveLength(1);
  }
  expect(events.every((event, index) => index === 0 || event.sequence > events[index - 1]!.sequence)).toBe(true);
  expect(events.every(event => event.pid === process.pid && event.monotonicMs >= 0)).toBe(true);
});
