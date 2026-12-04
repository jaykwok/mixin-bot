// Shared OS process-tree supervision primitives for dedicated helper processes (process-supervisor.ts, exec-host.ts).
// Built-in modules only: this runs in the service image and on console hosts that have no node_modules.
import { dlopen, FFIType, ptr, read as ffiRead } from "bun:ffi";
import { readdir, readFile } from "node:fs/promises";

export interface WindowsSelfJob {
  /** Number of active processes currently in this job (including the calling helper process). */
  activeProcesses(failureMessage?: string): number;
  /** Terminates every process in the job with `code`. */
  terminate(code: number, strict?: boolean): void;
}

export interface LinuxSubreaper {
  /** Sends SIGKILL to every direct child across all threads and reaps non-blocking; true once waitpid proves ECHILD. */
  reapOnce(): Promise<boolean>;
  /** Repeats `reapOnce` at 10 ms intervals until ECHILD or `maxRounds` is exhausted. */
  reapAll(maxRounds?: number): Promise<boolean>;
}

function loadWindows() {
  return dlopen("kernel32.dll", {
    CreateJobObjectW: { args: [FFIType.ptr, FFIType.ptr], returns: FFIType.ptr },
    SetInformationJobObject: { args: [FFIType.ptr, FFIType.i32, FFIType.ptr, FFIType.u32], returns: FFIType.i32 },
    AssignProcessToJobObject: { args: [FFIType.ptr, FFIType.ptr], returns: FFIType.i32 },
    QueryInformationJobObject: { args: [FFIType.ptr, FFIType.i32, FFIType.ptr, FFIType.u32, FFIType.ptr], returns: FFIType.i32 },
    GetCurrentProcess: { args: [], returns: FFIType.ptr },
    GetProcessTimes: { args: [FFIType.ptr, FFIType.ptr, FFIType.ptr, FFIType.ptr, FFIType.ptr], returns: FFIType.i32 },
    GetLastError: { args: [], returns: FFIType.u32 },
    TerminateJobObject: { args: [FFIType.ptr, FFIType.u32], returns: FFIType.i32 },
  }).symbols;
}

function loadLinux() {
  return dlopen("libc.so.6", {
    prctl: { args: [FFIType.i32, FFIType.u64, FFIType.u64, FFIType.u64, FFIType.u64], returns: FFIType.i32 },
    waitpid: { args: [FFIType.i32, FFIType.ptr, FFIType.i32], returns: FFIType.i32 },
    __errno_location: { args: [], returns: FFIType.ptr },
  }).symbols;
}

let windows: ReturnType<typeof loadWindows> | undefined;
let linux: ReturnType<typeof loadLinux> | undefined;

/** Creation FILETIME tick string of the current Windows process, for PID-reuse-safe ownership checks. */
export function currentProcessBirth(failureLabel = "无法读取查询进程身份"): string {
  const win = windows ??= loadWindows();
  const times = new BigUint64Array(4);
  if (!win.GetProcessTimes(win.GetCurrentProcess(), ptr(times), ptr(times, 8), ptr(times, 16), ptr(times, 24))) {
    throw new Error(`${failureLabel} (${win.GetLastError()})`);
  }
  return String(times[0]);
}

/**
 * Places the current Windows process in a non-inheritable KILL_ON_JOB_CLOSE Job Object with no breakaway.
 * Even a forced helper kill closes the last handle and terminates the entire descendant tree.
 */
export function enterWindowsJob(options: { name?: string; failureLabel?: string } = {}): WindowsSelfJob {
  const win = windows ??= loadWindows();
  const wide = options.name !== undefined ? Buffer.from(options.name + "\0", "utf16le") : null;
  const job = win.CreateJobObjectW(null, wide ? ptr(wide) : null);
  const limits = new Uint8Array(144); // JOBOBJECT_EXTENDED_LIMIT_INFORMATION on x64/arm64.
  new DataView(limits.buffer).setUint32(16, 0x2000, true); // KILL_ON_JOB_CLOSE; no breakaway.
  if (!job || !win.SetInformationJobObject(job, 9, ptr(limits), limits.byteLength) ||
      !win.AssignProcessToJobObject(job, win.GetCurrentProcess())) {
    throw new Error(`${options.failureLabel ?? "无法启用 Windows 进程作业监督"} (${win.GetLastError()})`);
  }
  return {
    activeProcesses(failureMessage = "无法读取查询进程状态"): number {
      const info = new Uint8Array(48); // JOBOBJECT_BASIC_ACCOUNTING_INFORMATION
      if (!win.QueryInformationJobObject(job, 1, ptr(info), info.byteLength, null)) throw new Error(failureMessage);
      return new DataView(info.buffer).getUint32(40, true);
    },
    terminate(code: number, strict = true): void {
      if (!win.TerminateJobObject(job, code) && strict) throw new Error(`TerminateJobObject failed (${win.GetLastError()})`);
    },
  };
}

/**
 * Marks the current Linux process as a child subreaper (`PR_SET_CHILD_SUBREAPER`) with `PR_SET_PDEATHSIG = SIGTERM`.
 * Detached grandchildren are adopted here as their parents exit, allowing iterative `SIGKILL` + `waitpid` reaping.
 */
export function enterLinuxSubreaper(failureMessage = "无法启用 Linux 子进程回收监督"): LinuxSubreaper {
  const libc = linux ??= loadLinux();
  if (libc.prctl(36, 1, 0, 0, 0) !== 0 || libc.prctl(1, 15, 0, 0, 0) !== 0) {
    throw new Error(failureMessage);
  }
  const reapOnce = async (): Promise<boolean> => {
    // Bun may spawn from a worker thread. Each /proc task lists only its own
    // children, so reading the main thread alone can miss live descendants.
    const tids = await readdir("/proc/self/task");
    const lists = await Promise.all(tids.map(async tid => {
      try { return await readFile(`/proc/self/task/${tid}/children`, "utf8"); }
      catch (error) { if ((error as NodeJS.ErrnoException).code === "ENOENT") return ""; throw error; }
    }));
    const children = new Set(lists.flatMap(list => list.trim().split(/\s+/).filter(Boolean)));
    for (const child of children) {
      try { process.kill(Number(child), "SIGKILL"); } catch {}
    }
    let status: number;
    do { status = libc.waitpid(-1, null, 1); } while (status > 0);
    // A /proc snapshot can omit children during exit/adoption. Only ECHILD (10)
    // proves there is nothing left; 0 means a child is still running.
    return status === -1 && ffiRead.i32(libc.__errno_location()!) === 10;
  };
  return {
    reapOnce,
    async reapAll(maxRounds = Number.POSITIVE_INFINITY): Promise<boolean> {
      for (let round = 0; round < maxRounds; round++) {
        if (await reapOnce()) return true;
        await Bun.sleep(10);
      }
      return false;
    },
  };
}
