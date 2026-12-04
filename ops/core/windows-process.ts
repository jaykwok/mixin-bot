// Windows native process and privilege probes via bun:ffi (kernel32.dll / shell32.dll).
// Built-in modules only and lazily loaded: safe to import on Linux and in hosts without node_modules.
import { dlopen, FFIType, ptr } from "bun:ffi";

/** Offset between Win32 FILETIME (1601-01-01) and .NET DateTime.Ticks (0001-01-01), in 100 ns intervals. */
const FILETIME_EPOCH_TICKS = 504_911_232_000_000_000n;
const PROCESS_QUERY_LIMITED_INFORMATION = 0x1000;
const SYNCHRONIZE = 0x0010_0000;
const WAIT_OBJECT_0 = 0;
const WAIT_TIMEOUT = 258;
const ERROR_INVALID_PARAMETER = 87;

function loadKernel32() {
  return dlopen("kernel32.dll", {
    OpenProcess: { args: [FFIType.u32, FFIType.i32, FFIType.u32], returns: FFIType.ptr },
    GetCurrentProcess: { args: [], returns: FFIType.ptr },
    GetProcessTimes: { args: [FFIType.ptr, FFIType.ptr, FFIType.ptr, FFIType.ptr, FFIType.ptr], returns: FFIType.i32 },
    WaitForSingleObject: { args: [FFIType.ptr, FFIType.u32], returns: FFIType.u32 },
    CloseHandle: { args: [FFIType.ptr], returns: FFIType.i32 },
    GetLastError: { args: [], returns: FFIType.u32 },
  }).symbols;
}

function loadShell32() {
  return dlopen("shell32.dll", {
    IsUserAnAdmin: { args: [], returns: FFIType.i32 },
  }).symbols;
}

let kernel32: ReturnType<typeof loadKernel32> | undefined;
let shell32: ReturnType<typeof loadShell32> | undefined;

const winKernel = () => kernel32 ??= loadKernel32();

export type WindowsProcessProbe =
  | { state: "alive"; startedAt: string }
  | { state: "gone" }
  | { state: "unknown" };

/** Whether the current Windows token has Administrator privileges (no PowerShell spawn). */
export function isWindowsAdmin(): boolean {
  if (process.platform !== "win32") return false;
  return (shell32 ??= loadShell32()).IsUserAnAdmin() !== 0;
}

/**
 * UTC creation time as .NET DateTime.Ticks (matching `(Get-Process).StartTime.ToUniversalTime().Ticks`),
 * without spawning PowerShell. Throws when the process is absent, already exited, or unreadable.
 */
export function windowsProcessStartTicks(pid = process.pid): string {
  if (process.platform !== "win32") throw new Error("仅 Windows 支持 Win32 进程时间查询");
  if (!Number.isSafeInteger(pid) || pid < 1 || pid > 0xffff_ffff) throw new Error("执行者 PID 无效");
  const k32 = winKernel();
  const times = new BigUint64Array(4);
  if (pid === process.pid) {
    if (!k32.GetProcessTimes(k32.GetCurrentProcess(), ptr(times), ptr(times, 8), ptr(times, 16), ptr(times, 24))) {
      throw new Error(`无法核对执行者创建时间 (${k32.GetLastError()})`);
    }
    return (times[0]! + FILETIME_EPOCH_TICKS).toString();
  }
  const handle = k32.OpenProcess(SYNCHRONIZE | PROCESS_QUERY_LIMITED_INFORMATION, 0, pid);
  if (!handle) throw new Error(`无法核对执行者创建时间 (${k32.GetLastError()})`);
  try {
    // An exited process whose handle is still held elsewhere can still be opened; reject it as not live.
    if (k32.WaitForSingleObject(handle, 0) !== WAIT_TIMEOUT) throw new Error("执行者进程已退出");
    if (!k32.GetProcessTimes(handle, ptr(times), ptr(times, 8), ptr(times, 16), ptr(times, 24))) {
      throw new Error(`无法核对执行者创建时间 (${k32.GetLastError()})`);
    }
    return (times[0]! + FILETIME_EPOCH_TICKS).toString();
  } finally {
    k32.CloseHandle(handle);
  }
}

/**
 * Probes whether a Windows process incarnation is still running, without spawning PowerShell or touching WMI.
 * `expectedStartedAt`: when provided, a different process reusing the same PID is reported as `"gone"`.
 * Permission or unexpected Win32 failures return `"unknown"` (never `"gone"`).
 */
export function probeWindowsProcess(pid: number, expectedStartedAt?: string): WindowsProcessProbe {
  if (process.platform !== "win32") return { state: "unknown" };
  if (!Number.isSafeInteger(pid) || pid < 1 || pid > 0xffff_ffff) return { state: "gone" };
  const k32 = winKernel();
  const handle = k32.OpenProcess(SYNCHRONIZE | PROCESS_QUERY_LIMITED_INFORMATION, 0, pid);
  if (!handle) {
    return k32.GetLastError() === ERROR_INVALID_PARAMETER ? { state: "gone" } : { state: "unknown" };
  }
  try {
    const wait = k32.WaitForSingleObject(handle, 0);
    if (wait === WAIT_OBJECT_0) return { state: "gone" };
    if (wait !== WAIT_TIMEOUT) return { state: "unknown" };
    const times = new BigUint64Array(4);
    if (!k32.GetProcessTimes(handle, ptr(times), ptr(times, 8), ptr(times, 16), ptr(times, 24))) {
      return { state: "unknown" };
    }
    const startedAt = (times[0]! + FILETIME_EPOCH_TICKS).toString();
    if (expectedStartedAt !== undefined && startedAt !== expectedStartedAt) return { state: "gone" };
    return { state: "alive", startedAt };
  } finally {
    k32.CloseHandle(handle);
  }
}
