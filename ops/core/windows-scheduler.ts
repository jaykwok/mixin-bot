// Windows Task Scheduler 2.0 queries and cleanup via native COM (Schedule.Service).
// Bypasses the ScheduledTasks CDXML/CIM module and WmiPrvSE.exe, eliminating WMI concurrency stalls while
// keeping locale-independent enum names and structured HRESULT not-found vs access-denied distinction.
import { runCommand, type RunOptions, type Runner } from "./hosting.ts";

interface WindowsScheduledTaskAction {
  Execute?: string | null;
  Arguments?: string | null;
  WorkingDirectory?: string | null;
}

interface WindowsScheduledTaskPrincipal {
  UserId?: string | null;
  GroupId?: string | null;
  LogonType?: string;
  RunLevel?: string;
}

interface WindowsScheduledTaskRecord {
  State?: string;
  Path?: string;
  Principal?: WindowsScheduledTaskPrincipal;
  Actions?: WindowsScheduledTaskAction[];
}

/** Shared COM prelude: UTF-8 stdout, exact HRESULT not-found check (ERROR_FILE_NOT_FOUND / ERROR_PATH_NOT_FOUND), enum maps. */
const COM_PRELUDE = [
  "$ErrorActionPreference='Stop'",
  "[Console]::OutputEncoding=[Text.UTF8Encoding]::new($false)",
  "function Test-ComNotFound($ex){for($e=$ex;$null -ne $e;$e=$e.InnerException){$u=[int64]$e.HResult -band [int64]4294967295;if($u -eq [int64]2147942402 -or $u -eq [int64]2147942403){return $true}};return $false}",
  "function Format-ComFolder([string]$p){$t=$p.TrimEnd('\\');if(-not $t){'\\'}else{$t}}",
  "$stateMap=@{0='Unknown';1='Disabled';2='Queued';3='Ready';4='Running'}",
  "$logonMap=@{0='None';1='Password';2='S4U';3='Interactive';4='Group';5='ServiceAccount';6='InteractiveOrPassword'}",
  "$runLevelMap=@{0='Limited';1='Highest'}",
].join("; ");

const FIND_TASK_SCRIPT = [
  COM_PRELUDE,
  "$name=$env:MIXIN_SCHED_TASK",
  "$s=New-Object -ComObject Schedule.Service; $s.Connect()",
  "$q=[Collections.Generic.Queue[object]]::new(); $q.Enqueue($s.GetFolder('\\'))",
  "$found=@()",
  "while($q.Count -gt 0){$f=$q.Dequeue();try{$tasks=$f.GetTasks(1);$subs=$f.GetFolders(0)}catch{if($f.Path -ne '\\' -and (Test-ComNotFound $_.Exception)){continue};throw};foreach($t in $tasks){if($t.Name -ceq $name){$fp=if($f.Path -eq '\\'){'\\'}else{$f.Path+'\\'};$found+=@([pscustomobject]@{Task=$t;Path=$fp})}};foreach($sub in $subs){$q.Enqueue($sub)}}",
  "if($found.Count -eq 0){'null'} elseif($found.Count -gt 1){throw ($name + ' 计划任务不唯一')} else{$t=$found[0].Task;$p=$t.Definition.Principal;$acts=@();foreach($a in $t.Definition.Actions){if($a.Type -eq 0){$acts+=[ordered]@{Execute=$a.Path;Arguments=$a.Arguments;WorkingDirectory=$a.WorkingDirectory}}else{$acts+=[ordered]@{Execute=$null;Arguments=$null;WorkingDirectory=$null}}};$st=[int]$t.State;$lt=[int]$p.LogonType;$rl=[int]$p.RunLevel;[ordered]@{State=$(if($stateMap.ContainsKey($st)){$stateMap[$st]}else{[string]$st});Path=$found[0].Path;Principal=[ordered]@{UserId=$p.UserId;GroupId=$p.GroupId;LogonType=$(if($logonMap.ContainsKey($lt)){$logonMap[$lt]}else{[string]$lt});RunLevel=$(if($runLevelMap.ContainsKey($rl)){$runLevelMap[$rl]}else{[string]$rl})};Actions=@($acts)}|ConvertTo-Json -Depth 6 -Compress}",
].join("; ");

const TASK_STATE_SCRIPT = [
  COM_PRELUDE,
  "$s=New-Object -ComObject Schedule.Service; $s.Connect()",
  "try{$f=$s.GetFolder((Format-ComFolder $env:MIXIN_SCHED_PATH));$t=$f.GetTask($env:MIXIN_SCHED_TASK);$st=[int]$t.State;if($stateMap.ContainsKey($st)){$stateMap[$st]}else{[string]$st}} catch{if(Test-ComNotFound $_.Exception){'absent'}else{throw}}",
].join("; ");

const UNREGISTER_TASK_SCRIPT = [
  COM_PRELUDE,
  "$s=New-Object -ComObject Schedule.Service; $s.Connect()",
  "try{$f=$s.GetFolder((Format-ComFolder $env:MIXIN_SCHED_PATH));$f.DeleteTask($env:MIXIN_SCHED_TASK,0)} catch{if(-not (Test-ComNotFound $_.Exception)){throw}}",
  "exit 0",
].join("; ");

const LIST_TASKS_SCRIPT = [
  COM_PRELUDE,
  "$s=New-Object -ComObject Schedule.Service; $s.Connect()",
  "try{$f=$s.GetFolder((Format-ComFolder $env:MIXIN_SCHED_PATH));$f.GetTasks(1)|ForEach-Object{$_.Name}} catch{if(-not (Test-ComNotFound $_.Exception)){throw}}",
].join("; ");

/** Finds a task by exact case-sensitive name across every Task Scheduler folder; throws if listing fails or duplicates exist. */
export async function findWindowsTask(
  name: string,
  run: Runner = runCommand,
  options?: RunOptions,
): Promise<WindowsScheduledTaskRecord | null> {
  const result = await run(
    ["powershell", "-NoProfile", "-NonInteractive", "-Command", FIND_TASK_SCRIPT],
    { MIXIN_SCHED_TASK: name },
    options,
  );
  if (result.code !== 0) {
    const detail = result.stderr.trim().replace(/\s+/g, " ").slice(0, 160);
    throw new Error(detail ? `无法核对机器人计划任务（退出码 ${result.code}：${detail}）` : `无法核对机器人计划任务（退出码 ${result.code}）`);
  }
  return JSON.parse(result.stdout) as WindowsScheduledTaskRecord | null;
}

/** Reads one task's state under `taskPath` (`"\\"` or `"\\MixinConsole\\"`). Returns `null` on access/service error. */
export async function windowsTaskState(
  name: string,
  taskPath: string,
  run: Runner = runCommand,
  options?: RunOptions,
): Promise<string | null> {
  const result = await run(
    ["powershell", "-NoProfile", "-NonInteractive", "-Command", TASK_STATE_SCRIPT],
    { MIXIN_SCHED_TASK: name, MIXIN_SCHED_PATH: taskPath },
    options,
  );
  if (result.code !== 0) return null;
  return result.stdout.trim();
}

/** Unregisters one task under `taskPath`. Missing folder/task succeeds; access/service errors return non-zero. */
export async function unregisterWindowsTask(
  name: string,
  taskPath: string,
  run: Runner = runCommand,
  options?: RunOptions,
): Promise<{ code: number; stdout: string; stderr: string }> {
  return run(
    ["powershell", "-NoProfile", "-NonInteractive", "-Command", UNREGISTER_TASK_SCRIPT],
    { MIXIN_SCHED_TASK: name, MIXIN_SCHED_PATH: taskPath },
    options,
  );
}

/** Lists task names directly under `taskPath`. Returns `null` on access/service error; missing folder returns `[]`. */
export async function listWindowsTasks(
  taskPath: string,
  run: Runner = runCommand,
  options?: RunOptions,
): Promise<string[] | null> {
  const result = await run(
    ["powershell", "-NoProfile", "-NonInteractive", "-Command", LIST_TASKS_SCRIPT],
    { MIXIN_SCHED_PATH: taskPath },
    options,
  );
  if (result.code !== 0) return null;
  return result.stdout.split(/\r?\n/).map(line => line.trim()).filter(Boolean);
}

/**
 * Inline PowerShell snippet (Schedule.Service COM) that resolves a task in `\` into `$task` (`$null` when absent).
 * Used by windows-entry.ts composite probes so they avoid CIM/WMI too.
 */
export const COM_ROOT_TASK_LOOKUP = [
  "$__schedStateMap=@{0='Unknown';1='Disabled';2='Queued';3='Ready';4='Running'}",
  "$__schedLogonMap=@{0='None';1='Password';2='S4U';3='Interactive';4='Group';5='ServiceAccount';6='InteractiveOrPassword'}",
  "function Get-ComRootTask([string]$Name){$s=New-Object -ComObject Schedule.Service;$s.Connect();try{return $s.GetFolder('\\').GetTask($Name)}catch{for($e=$_.Exception;$null -ne $e;$e=$e.InnerException){$u=[int64]$e.HResult -band [int64]4294967295;if($u -eq [int64]2147942402 -or $u -eq [int64]2147942403){return $null}};throw}}",
].join("; ");
