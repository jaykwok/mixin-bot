import { expect, test } from "bun:test";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { hostedTask, unregisterTask } from "../../console/server/task-host.ts";
import { runCommand, type Runner } from "../../ops/core/hosting.ts";
import { TaskStore, type TaskObservers } from "../../ops/core/tasks.ts";
import { findWindowsTask, listWindowsTasks } from "../../ops/core/windows-scheduler.ts";
import { tempFixture } from "../helpers/temp.ts";

// Execute the production -Command in real Windows PowerShell 5.1, overriding only
// `New-Object -ComObject Schedule.Service` so COM HRESULT handling (0x80070002/0x80070003
// vs 0x80070005 / 0x80041315) and folder traversal run end-to-end without touching real tasks.
const harness = `
$global:fixtureMode = $env:FIXTURE_MODE
function Throw-FixtureComError([string]$mode) {
    switch ($mode) {
        'absent' { throw [System.IO.FileNotFoundException]::new('missing task') }
        'vanished' { throw [System.IO.FileNotFoundException]::new('task vanished') }
        'absent-path' { throw [System.IO.DirectoryNotFoundException]::new('missing folder') }
        'absent-name' {
            $inner = [System.IO.FileNotFoundException]::new('missing task name')
            throw [System.Management.Automation.MethodInvocationException]::new('wrapped not found', $inner)
        }
        'denied' { throw [System.UnauthorizedAccessException]::new('access denied') }
        'unregister-denied' { throw [System.UnauthorizedAccessException]::new('unregister denied') }
        'com-error' { throw [System.Runtime.InteropServices.COMException]::new('scheduler rpc error', [int]-2147216619) }
        'wrapped-denied' {
            $inner = [System.UnauthorizedAccessException]::new('wrapped denied')
            throw [System.Management.Automation.MethodInvocationException]::new('wrapped access denied', $inner)
        }
    }
}
function New-FixtureTask([string]$name, [int]$state, [string]$workDir, [bool]$withNonExec = $false) {
    $actions = @([pscustomobject]@{ Type = 0; Path = 'powershell.exe'; Arguments = '-File launcher.ps1'; WorkingDirectory = $workDir })
    if ($withNonExec) { $actions += [pscustomobject]@{ Type = 5 } }
    [pscustomobject]@{
        Name = $name
        State = $state
        LastTaskResult = 0
        Definition = [pscustomobject]@{
            Principal = [pscustomobject]@{ UserId = 'SYSTEM'; GroupId = $null; LogonType = 5; RunLevel = 1 }
            Actions = $actions
        }
    }
}
function New-FixtureFolder([string]$folderPath) {
    $folder = [pscustomobject]@{ Path = $folderPath }
    $folder | Add-Member -MemberType ScriptMethod -Name GetTasks -Value {
        param([int]$flags)
        [IO.File]::AppendAllText($env:FIXTURE_CALLS, "list $($this.Path)\n")
        if ($global:fixtureMode -eq 'find-unique') {
            if ($this.Path -eq '\\') { return @(New-FixtureTask 'mixin-bot' 4 'D:\\Projects\\mixin-bot') }
            return @()
        }
        if ($global:fixtureMode -eq 'find-duplicate') {
            return @(New-FixtureTask 'mixin-bot' 3 'D:\\a')
        }
        if ($global:fixtureMode -eq 'find-subfolder') {
            if ($this.Path -eq '\\Custom') { return @(New-FixtureTask 'mixin-bot' 3 'D:\\old' $true) }
            if ($this.Path -eq '\\') { return @(New-FixtureTask 'Mixin-Bot' 3 'D:\\case-mismatch') }
            return @()
        }
        if ($global:fixtureMode -eq 'list-console') {
            return @([pscustomobject]@{ Name = 'mixin-console-task-1' }, [pscustomobject]@{ Name = 'mixin-console-task-2' })
        }
        return @()
    }
    $folder | Add-Member -MemberType ScriptMethod -Name GetFolders -Value {
        param([int]$flags)
        if ($this.Path -eq '\\' -and $global:fixtureMode -in @('find-duplicate', 'find-subfolder')) {
            return @(New-FixtureFolder '\\Custom')
        }
        return @()
    }
    $folder | Add-Member -MemberType ScriptMethod -Name GetTask -Value {
        param([string]$name)
        [IO.File]::AppendAllText($env:FIXTURE_CALLS, "get $($this.Path)\\$name\n")
        if ($global:fixtureMode -in @('present', 'unregister-denied')) { return [pscustomobject]@{ State = 3 } }
        if ($global:fixtureMode -eq 'vanished') { return [pscustomobject]@{ State = 3 } }
        Throw-FixtureComError $global:fixtureMode
    }
    $folder | Add-Member -MemberType ScriptMethod -Name DeleteTask -Value {
        param([string]$name, [int]$flags)
        [IO.File]::AppendAllText($env:FIXTURE_CALLS, "unregister $($this.Path)\\$name\n")
        if ($global:fixtureMode -eq 'present') { return }
        Throw-FixtureComError $global:fixtureMode
    }
    return $folder
}
function New-Object {
    param([string]$ComObject, [string]$TypeName, [object[]]$ArgumentList)
    if ($ComObject -ceq 'Schedule.Service') {
        $svc = [pscustomobject]@{}
        $svc | Add-Member -MemberType ScriptMethod -Name Connect -Value { }
        $svc | Add-Member -MemberType ScriptMethod -Name GetFolder -Value {
            param([string]$path)
            if ($global:fixtureMode -eq 'absent-path') { Throw-FixtureComError 'absent-path' }
            if ($global:fixtureMode -in @('denied', 'com-error', 'wrapped-denied') -and $path -eq '\\MixinConsole') {
                Throw-FixtureComError $global:fixtureMode
            }
            return New-FixtureFolder $path
        }
        return $svc
    }
    Microsoft.PowerShell.Utility\\New-Object @PSBoundParameters
}
`;

async function fixture() {
  const f = await tempFixture("windows-task-cleanup-");
  const script = join(f.root, "scheduler.ps1"), callsFile = join(f.root, "calls.txt");
  writeFileSync(script, "\ufeff" + harness);
  writeFileSync(callsFile, "");
  let mode = "absent";
  const run: Runner = async (argv, env) => {
    expect(argv.slice(0, -1)).toEqual(["powershell", "-NoProfile", "-NonInteractive", "-Command"]);
    // Set Stop before loading the fixture: a blocked/missing script must never
    // fall through to real Task Scheduler COM calls.
    const command = "$ErrorActionPreference='Stop'; $ProgressPreference='SilentlyContinue'; . $env:FIXTURE_SCRIPT; "
      + "if ((Get-Command New-Object).CommandType -ne 'Function') { throw 'Scheduler COM fixture not loaded' }; " + argv.at(-1);
    return runCommand([argv[0]!, "-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-Command", command], {
      ...env, FIXTURE_SCRIPT: script, FIXTURE_CALLS: callsFile, FIXTURE_MODE: mode,
    });
  };
  const store = new TaskStore(join(f.root, ".console"), () => 1000);
  const observers: TaskObservers = { hosting: (request, actor) => hostedTask(request, actor, run), needsRecovery: async () => false };
  const create = (key: string, failed = false) => {
    const { id } = store.create({ project: f.root, mechanism: "windows-task", planId: key, operation: "stop", params: {} }, key);
    store.bindKey(key, id);
    store.accept(id, { pid: 1, startedAt: "fixture" });
    store.finish(id, { outcome: failed ? "failed" : "success", exitCode: failed ? 1 : 0, finalState: "stopped", message: "done" });
    return store.request(id);
  };
  return { ...f, store, observers, run, create, mode: (value: string) => { mode = value; },
    calls: () => readFileSync(callsFile, "utf8").trim().split("\n").filter(Boolean),
    clear: () => store.clearHistory(observers, { cleanup: request => unregisterTask(request, run) }),
  };
}

test.skipIf(process.platform !== "win32")("Windows 已注销的托管任务不阻止成功和失败历史清理，防重放键继续保留", async () => {
  const f = await fixture();
  try {
    const success = f.create("success"), failed = f.create("failed", true);
    const cleared = await f.clear();
    expect({ ...cleared, removed: cleared.removed.sort() }).toEqual({ removed: [success.id, failed.id].sort(), retained: 0, failed: 0 });
    for (const request of [success, failed]) {
      expect(existsSync(f.store.dir(request.id))).toBe(false);
      expect(f.store.lookupSubmission(request.planId)).toBe(request.id);
      expect(f.calls()).toContain(`unregister \\MixinConsole\\mixin-console-${request.id}`);
    }
  } finally { await f.cleanup(); }
}, 60_000);

test.skipIf(process.platform !== "win32")("Windows COM 注销与状态查询接受正常完成、并发删除和目录/任务缺失 HRESULT", async () => {
  const f = await fixture();
  try {
    const request = f.create("variants");
    for (const mode of ["present", "vanished", "absent-path", "absent-name"]) {
      f.mode(mode);
      await expect(unregisterTask(request, f.run)).resolves.toBeUndefined();
      expect(await hostedTask(request, { pid: 1, startedAt: "fixture" }, f.run)).toEqual({ state: "ended" });
    }
  } finally { await f.cleanup(); }
}, 60_000);

test.skipIf(process.platform !== "win32")("Windows COM 权限与服务错误不能当作任务不存在，无法确认状态时不清理记录", async () => {
  const f = await fixture();
  try {
    const request = f.create("query-failure");
    for (const mode of ["denied", "com-error", "wrapped-denied"]) {
      f.mode(mode);
      const callsBefore = f.calls().length;
      expect(await f.clear()).toEqual({ removed: [], retained: 1, failed: 0 });
      expect(f.calls().slice(callsBefore).some(call => call.startsWith("unregister "))).toBe(false);
      expect(f.store.request(request.id)).toEqual(request);
      await expect(unregisterTask(request, f.run)).rejects.toThrow("托管项尚未清除");
    }
  } finally { await f.cleanup(); }
}, 60_000);

test.skipIf(process.platform !== "win32")("Windows COM 注销真正失败时保留记录，之后托管项已不存在可重试清理", async () => {
  const f = await fixture();
  try {
    const request = f.create("retry");
    f.mode("unregister-denied");
    expect(await f.clear()).toEqual({ removed: [], retained: 0, failed: 1 });
    expect(f.store.request(request.id)).toEqual(request);
    f.mode("absent");
    expect(await f.clear()).toEqual({ removed: [request.id], retained: 0, failed: 0 });
    expect(f.store.lookupSubmission("retry")).toBe(request.id);
  } finally { await f.cleanup(); }
}, 60_000);

test.skipIf(process.platform !== "win32")("Windows COM 全树查找区分大小写、保留非 Exec 动作数量、拒绝重复任务，列表支持缺失目录", async () => {
  const f = await fixture();
  try {
    f.mode("find-unique");
    expect(await findWindowsTask("mixin-bot", f.run)).toEqual({
      State: "Running",
      Path: "\\",
      Principal: { UserId: "SYSTEM", GroupId: null, LogonType: "ServiceAccount", RunLevel: "Highest" },
      Actions: [{ Execute: "powershell.exe", Arguments: "-File launcher.ps1", WorkingDirectory: "D:\\Projects\\mixin-bot" }],
    });

    f.mode("find-subfolder");
    // Ignores case-mismatched 'Mixin-Bot' in root, finds exact 'mixin-bot' under \Custom\ and keeps non-exec action count.
    expect(await findWindowsTask("mixin-bot", f.run)).toEqual({
      State: "Ready",
      Path: "\\Custom\\",
      Principal: { UserId: "SYSTEM", GroupId: null, LogonType: "ServiceAccount", RunLevel: "Highest" },
      Actions: [
        { Execute: "powershell.exe", Arguments: "-File launcher.ps1", WorkingDirectory: "D:\\old" },
        { Execute: null, Arguments: null, WorkingDirectory: null },
      ],
    });

    f.mode("find-duplicate");
    await expect(findWindowsTask("mixin-bot", f.run)).rejects.toThrow("无法核对机器人计划任务");

    f.mode("list-console");
    expect(await listWindowsTasks("\\MixinConsole\\", f.run)).toEqual(["mixin-console-task-1", "mixin-console-task-2"]);
    f.mode("absent-path");
    expect(await listWindowsTasks("\\MixinConsole\\", f.run)).toEqual([]);
    f.mode("denied");
    expect(await listWindowsTasks("\\MixinConsole\\", f.run)).toBeNull();
  } finally { await f.cleanup(); }
}, 60_000);
