#!/usr/bin/env bun
// Windows ops entry. scripts/ops.ps1 bootstraps Bun and forwards bound CLI parameters (--cli-base64) or console requests
// (--request-base64) here; the console on Windows invokes this file directly with Bun, skipping powershell.exe -> ops.ps1.
// Built-in and Bun modules only: runs on hosts or frozen console packages without node_modules.
import { randomUUID } from "node:crypto";
import { existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { get as httpGet } from "node:http";
import { basename, dirname, join, resolve } from "node:path";
import { matchesInstance } from "../../src/core/health.ts";
import { openOperationLog, operationError } from "../../src/lib/operation-log.ts";
import { assertConfirmedTransaction, transactionDirectory } from "../lib/confirmed-transaction.ts";
import { commandHint } from "./command-hint.ts";
import { acquireDeploymentLock, DeploymentBusy, type DeploymentLock } from "./deployment-lock.ts";
import { loadDeploymentState, type DeploymentState } from "./deployment-state.ts";
import type { DoctorReport, LocalStatus, ModelsCheck } from "./doctor.ts";
import { describePendingTransaction } from "./pending-transaction.ts";
import { latestRelease, RELEASE_FETCH, type Release } from "./releases.ts";
import type { OpsResult } from "./result.ts";
import { isWindowsAdmin } from "./windows-process.ts";
import { COM_ROOT_TASK_LOOKUP, unregisterWindowsTask } from "./windows-scheduler.ts";

const OWN_SOURCE = resolve(import.meta.dir, "../..");
const TASK_NAME = "mixin-bot";
const COLORS = { step: "\x1b[36m[*]\x1b[0m", ok: "\x1b[32m[+]\x1b[0m", warn: "\x1b[33m[!]\x1b[0m", error: "\x1b[31m[x]\x1b[0m" } as const;
const PLAIN = { step: "[*]", ok: "[+]", warn: "[!]", error: "[x]" } as const;

export const CONSOLE_REQUEST_KEYS = new Set(["Command", "Target", "Group", "User", "Days", "All", "Json", "StorageSegment",
  "Direct", "ConfirmedTransaction", "Plan", "Digest", "Expect", "ConfirmCode"]);
const CLI_REQUEST_KEYS = new Set([...CONSOLE_REQUEST_KEYS, "Repair", "Since", "Until", "Period", "GroupId", "RequestBase64"]);

/** @internal */
export const WINDOWS_WIZARDS: Record<string, [label: string, wizard: string, kind: string]> = {
  "relay-configure": ["外链配置", "configure-relay.ts", "relay"],
  "model-configure": ["模型配置", "configure.ts", "models"],
  "configure-app-bot": ["应用机器人配置", "configure-app-bot.ts", "app"],
};

const KNOWN_COMMANDS = new Set([
  "deploy", "doctor", "status", "update", "upgrade", "resume", "rollback", "repair", "restart", "stop",
  "foreground", "run-foreground", "start", "logs", "relay-configure", "configuration-apply", "configuration-restore",
  "document-check", "document-install", "document-repair", "runtime-configure", "model-configure", "configure-app-bot",
  "directory", "directory-scope", "relay-ls", "relay-test", "relay-purge", "tmp-ls", "tmp-purge", "tmp-preview",
  "tmp-reclaim", "tmp-discard", "stat", "stat-import", "history-ls", "history-clear", "history-compact",
  "maintenance-recover", "backup-scan", "backup-clean", "uninstall",
]);

/** @internal */
export interface WindowsOpsRequest {
  Command?: string;
  Target?: string;
  Repair?: boolean;
  Json?: boolean;
  Days?: number;
  All?: boolean;
  User?: string;
  Plan?: string;
  Digest?: string;
  Since?: string;
  Until?: string;
  Period?: string;
  Group?: string;
  StorageSegment?: boolean;
  GroupId?: boolean;
  Direct?: boolean;
  ConfirmCode?: string;
  ConfirmedTransaction?: string;
  Expect?: string;
}

interface DoctorHostFacts {
  taskState: string;
  taskLogon: string;
  taskResult: string;
  listeners: number[];
  botPids: number[];
}

interface ScheduledTaskFacts {
  state: string;
  workingDirectory: string;
  singleAction: boolean;
}

interface CapturedOutput {
  code: number;
  stdout: string;
  stderr: string;
}

/** @internal */
export interface WindowsEntryDeps {
  source?: string;
  project?: string;
  stdout?: (text: string) => void;
  stderr?: (text: string) => void;
  isAdmin?: () => boolean;
  isInteractive?: () => boolean;
  findBun?: (env: NodeJS.ProcessEnv) => Promise<string | null>;
  findGit?: (env: NodeJS.ProcessEnv) => Promise<string | null>;
  windowsPowerShell?: (env: NodeJS.ProcessEnv) => string;
  spawnAttached?: (argv: string[], options: { cwd: string; env: NodeJS.ProcessEnv }) => Promise<number>;
  spawnCaptured?: (argv: string[], options?: { cwd?: string; env?: NodeJS.ProcessEnv }) => Promise<CapturedOutput>;
  runDataAdmin?: (script: string, args: string[], context: EntryContext) => Promise<number>;
  invokeCore?: (args: string[], context: EntryContext, extraEnv?: Record<string, string>) => Promise<number>;
  probeLocal?: (project: string, port: number) => Promise<LocalStatus>;
  doctorFacts?: (project: string, port: number, env: NodeJS.ProcessEnv) => Promise<DoctorHostFacts>;
  validateModels?: (project: string, bunPath: string, env: NodeJS.ProcessEnv) => Promise<boolean>;
  finalRunState?: (project: string) => Promise<"running" | "stopped" | "unknown">;
  sleep?: (ms: number) => Promise<void>;
  askTransactionAction?: (hintFn: (cmd: string) => string) => "continue" | "rollback" | "";
  askYesNo?: (question: string, fallback: boolean, env: NodeJS.ProcessEnv) => boolean;
  pickStatsFile?: (initialDir: string) => Promise<string | null>;
  protectSecretPath?: (path: string) => Promise<void>;
  extractArchive?: (archivePath: string, destinationDir: string) => Promise<void>;
  inspectScheduledTask?: () => Promise<ScheduledTaskFacts | null>;
  unregisterScheduledTask?: () => Promise<void>;
  stopBot?: (project: string) => Promise<boolean>;
  getBotPids?: (project: string) => Promise<number[]>;
  acquireLock?: (project: string) => DeploymentLock;
}

interface EntryContext {
  project: string;
  source: string;
  env: NodeJS.ProcessEnv;
  inputNames: Set<string>;
  port: number;
  workspaceRoot: string;
  json: boolean;
  quiet: boolean;
  out: (text: string) => void;
  err: (text: string) => void;
  log: ReturnType<typeof openOperationLog> | null;
  stage: string;
  deps: Required<Omit<WindowsEntryDeps, "source" | "project" | "stdout" | "stderr" | "runDataAdmin" | "invokeCore">> &
    Pick<WindowsEntryDeps, "runDataAdmin" | "invokeCore">;
}

class EntryError extends Error {
  constructor(message: string, readonly code = 1) { super(message); }
}

const trimTrailingSep = (value: string) => {
  const full = resolve(value);
  return /^[A-Za-z]:\\$/.test(full) ? full : full.replace(/[\\/]+$/, "");
};

function versionAtLeast(text: string, minimum: readonly [number, number, number]): boolean {
  const match = /(\d+)\.(\d+)\.(\d+)/.exec(text.trim());
  if (!match) return false;
  const parts = [Number(match[1]), Number(match[2]), Number(match[3])] as const;
  for (let i = 0; i < 3; i++) if (parts[i] !== minimum[i]) return parts[i]! > minimum[i]!;
  return true;
}

function defaultIsAdmin(): boolean {
  try { return isWindowsAdmin(); }
  catch { return false; }
}

function defaultWindowsPowerShell(env: NodeJS.ProcessEnv = process.env): string {
  const candidate = env.SystemRoot ? join(env.SystemRoot, "System32\\WindowsPowerShell\\v1.0\\powershell.exe") : "";
  return candidate && existsSync(candidate) ? candidate : "powershell.exe";
}

async function defaultSpawnAttached(argv: string[], options: { cwd: string; env: NodeJS.ProcessEnv }): Promise<number> {
  const child = Bun.spawn(argv, {
    cwd: options.cwd, env: options.env, windowsHide: false,
    stdin: "inherit", stdout: "inherit", stderr: "inherit",
  });
  const forward = () => { try { child.kill(); } catch {} };
  process.on("SIGTERM", forward);
  const ignoreInt = () => {};
  process.on("SIGINT", ignoreInt);
  try { return await child.exited; }
  finally { process.off("SIGTERM", forward); process.off("SIGINT", ignoreInt); }
}

async function defaultSpawnCaptured(argv: string[], options: { cwd?: string; env?: NodeJS.ProcessEnv } = {}): Promise<CapturedOutput> {
  try {
    const child = Bun.spawn(argv, {
      cwd: options.cwd, env: options.env ?? process.env, windowsHide: true,
      stdin: "ignore", stdout: "pipe", stderr: "pipe",
    });
    const timer = setTimeout(() => { try { child.kill(); } catch {} }, 120_000);
    try {
      const [code, stdout, stderr] = await Promise.all([child.exited, new Response(child.stdout).text(), new Response(child.stderr).text()]);
      return { code, stdout, stderr };
    } finally { clearTimeout(timer); }
  } catch (error) {
    return { code: 127, stdout: "", stderr: error instanceof Error ? error.message : String(error) };
  }
}

async function probeExecutable(candidates: (string | null | undefined)[], accept: (text: string) => boolean,
  capture: typeof defaultSpawnCaptured): Promise<string | null> {
  const seen = new Set<string>();
  for (const raw of candidates) {
    if (!raw) continue;
    const candidate = raw.trim();
    if (!candidate || seen.has(candidate.toLowerCase()) || !existsSync(candidate)) continue;
    try { if (!statSync(candidate).isFile()) continue; } catch { continue; }
    seen.add(candidate.toLowerCase());
    const res = await capture([candidate, "--version"]);
    if (res.code === 0 && accept(`${res.stdout}\n${res.stderr}`)) return candidate;
  }
  return null;
}

async function defaultFindBun(env: NodeJS.ProcessEnv, capture = defaultSpawnCaptured): Promise<string | null> {
  if (env.MIXIN_OPS_BUN) return existsSync(env.MIXIN_OPS_BUN) ? env.MIXIN_OPS_BUN : null;
  const candidates: (string | null | undefined)[] = [
    Bun.which("bun", { PATH: env.PATH ?? env.Path }),
    basename(process.execPath).toLowerCase().startsWith("bun") ? process.execPath : null,
    env.USERPROFILE ? join(env.USERPROFILE, ".bun\\bin\\bun.exe") : null,
    env.LOCALAPPDATA ? join(env.LOCALAPPDATA, "Microsoft\\WinGet\\Links\\bun.exe") : null,
  ];
  return probeExecutable(candidates, text => versionAtLeast(text, [1, 4, 4]), capture);
}

async function defaultFindGit(env: NodeJS.ProcessEnv, capture = defaultSpawnCaptured): Promise<string | null> {
  const roots = [env.ProgramFiles, env["ProgramFiles(x86)"], env.LOCALAPPDATA, env.LOCALAPPDATA ? join(env.LOCALAPPDATA, "Programs") : undefined].filter(Boolean) as string[];
  const candidates: (string | null | undefined)[] = [
    Bun.which("git", { PATH: env.PATH ?? env.Path }),
    ...roots.flatMap(root => [join(root, "Git\\cmd\\git.exe"), join(root, "Git\\bin\\git.exe")]),
  ];
  return probeExecutable(candidates, text => /^git version\b/im.test(text), capture);
}

async function defaultProbeLocal(project: string, port: number): Promise<LocalStatus> {
  let expected: { instanceId: string; pid: number; port: number; startedAt: number };
  try {
    const path = join(project, "data/state/instance.json"), stat = lstatSync(path);
    if (!stat.isFile() || stat.isSymbolicLink() || stat.size > 16 * 1024) return 0;
    expected = JSON.parse(readFileSync(path, "utf8"));
    if (!expected || expected.port !== port) return 0;
  } catch { return 0; }
  return new Promise<LocalStatus>(done => {
    let settled = false;
    const finish = (status: LocalStatus) => { if (!settled) { settled = true; clearTimeout(timer); req.destroy(); done(status); } };
    const req = httpGet({ host: "127.0.0.1", port, path: "/health", agent: false }, res => {
      if (res.statusCode !== 200) { res.resume(); finish(0); return; }
      const chunks: Buffer[] = []; let size = 0;
      res.on("data", (chunk: Buffer) => { if ((size += chunk.length) > 64 * 1024) finish(0); else chunks.push(chunk); });
      res.once("error", () => finish(0));
      res.once("end", () => {
        try {
          const body = JSON.parse(Buffer.concat(chunks).toString("utf8")) as Record<string, unknown>;
          if (!matchesInstance(body, expected, port) || body.status !== "ready") { finish(0); return; }
          finish(body.verificationOnly ? 503 : 200);
        } catch { finish(0); }
      });
    });
    const timer = setTimeout(() => finish(0), 3000);
    req.once("error", () => finish(0));
  });
}

async function runPsJson<T>(script: string, env: Record<string, string>, capture = defaultSpawnCaptured): Promise<T> {
  const mergedEnv = { ...process.env, ...env };
  const ps = defaultWindowsPowerShell(mergedEnv);
  const full = `$ErrorActionPreference='Stop'; [Console]::OutputEncoding=[Text.UTF8Encoding]::new($false); ${script}`;
  const res = await capture([ps, "-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-Command", full], { env: mergedEnv });
  if (res.code !== 0) throw new Error(res.stderr.trim() || `PowerShell exited with code ${res.code}`);
  return JSON.parse(res.stdout.trim()) as T;
}

async function runCommonPsJson<T>(source: string, script: string, env: Record<string, string>, capture = defaultSpawnCaptured): Promise<T> {
  return runPsJson<T>(`. $env:MIXIN_COMMON_PS1; ${script}`, { ...env, MIXIN_COMMON_PS1: join(source, "scripts/lib/common.ps1") }, capture);
}

function readStateText(project: string, name: string): string | null {
  const path = join(project, "data/state", name);
  try {
    if (!existsSync(path) || !statSync(path).isFile()) return null;
    return readFileSync(path, "utf8").trim();
  } catch { return null; }
}

function readSavedWorkspaceRoot(project: string): string {
  return readStateText(project, "workspace-root") ?? "";
}

function hasPendingTransaction(project: string): boolean {
  return ["deploy-transaction", "upgrade-transaction"].some(name => existsSync(join(project, "data/state", name)));
}

/** Moves Path into ProjectRoot\backup\rm\<uuid>-<leaf> (or backup\rm\<BOT_DEPLOY_BACKUP_ID>\... during deploy), matching Move-ToProjectArchive. */
function moveToProjectArchive(targetPath: string, projectRoot: string, allowedRoot = "", env: NodeJS.ProcessEnv = process.env): void {
  if (!existsSync(targetPath)) return;
  const source = resolve(targetPath);
  const root = trimTrailingSep(allowedRoot || projectRoot);
  if (source.toLowerCase() !== root.toLowerCase() && !source.toLowerCase().startsWith(root.toLowerCase() + "\\")) {
    throw new Error(`归档路径不在指定目录内：${source}`);
  }
  let archive = resolve(projectRoot, "backup", "rm");
  if (env.BOT_DEPLOY_BACKUP_ID && /^deploy-[a-zA-Z0-9-]+$/.test(env.BOT_DEPLOY_BACKUP_ID)) {
    archive = join(archive, env.BOT_DEPLOY_BACKUP_ID);
  }
  const sourcePrefix = trimTrailingSep(source).toLowerCase();
  if (sourcePrefix === trimTrailingSep(archive).toLowerCase() || archive.toLowerCase().startsWith(sourcePrefix + "\\")) {
    throw new Error("不能将项目根目录或回收区移入其自身");
  }
  mkdirSync(archive, { recursive: true });
  const destination = join(archive, `${randomUUID().replaceAll("-", "")}-${basename(source)}`);
  renameSync(source, destination);
}

/** Removes only a verified tmp\upgrade-<32hex> export directory that contains no links or junctions. @internal */
export function removeUpgradeStage(projectRoot: string, stagePath: string): void {
  const temporaryRoot = trimTrailingSep(join(projectRoot, "tmp"));
  const target = trimTrailingSep(stagePath);
  if (trimTrailingSep(dirname(target)).toLowerCase() !== temporaryRoot.toLowerCase() || !/^upgrade-[0-9a-f]{32}$/.test(basename(target))) {
    throw new Error("升级临时目录越界");
  }
  if (!existsSync(target)) return;
  if (lstatSync(temporaryRoot).isSymbolicLink()) throw new Error("升级临时目录经过链接");
  const pending = [target];
  while (pending.length) {
    const dir = pending.pop()!;
    if (lstatSync(dir).isSymbolicLink()) throw new Error("升级临时目录含链接");
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const child = join(dir, entry.name);
      if (lstatSync(child).isSymbolicLink()) throw new Error("升级临时目录含链接");
      if (entry.isDirectory()) pending.push(child);
    }
  }
  rmSync(target, { recursive: true, force: true });
}

function writeOpsResult(result: Omit<OpsResult, "protocol" | "version">, context: Pick<EntryContext, "env" | "err">): boolean {
  const path = context.env.MIXIN_OPS_RESULT_FILE;
  if (!path) return true;
  const temporary = `${path}.${process.pid}.tmp`;
  try {
    writeFileSync(temporary, JSON.stringify({ protocol: "mixin-ops", version: 1, ...result }) + "\n", "utf8");
    renameSync(temporary, path);
    return true;
  } catch {
    try { rmSync(temporary, { force: true }); } catch {}
    context.err(`[x] 无法写入结构化结果：${path}\n`);
    return false;
  }
}

const consoleLifecycle = (env: NodeJS.ProcessEnv = process.env): "install" | "deploy" =>
  env.MIXIN_OPS_CONSOLE === "1" && env.MIXIN_OPS_LIFECYCLE === "install" ? "install" : "deploy";

function assertConsoleLifecycle(operation: "deploy" | "install" | "update", project: string, branch = "main", env: NodeJS.ProcessEnv = process.env): void {
  if (env.MIXIN_OPS_CONSOLE !== "1") return;
  if (env.MIXIN_OPS_LIFECYCLE !== operation || !env.MIXIN_OPS_TASK_ID) {
    throw new EntryError("控制台部署缺少明确选择或任务记录；服务尚未停止");
  }
  if (!["0", "1"].includes(env.MIXIN_OPS_SWITCH_MAIN ?? "")) throw new EntryError("必须明确选择是否允许切换分支；服务尚未停止");
  if (operation === "update" && branch !== "main" && env.MIXIN_OPS_SWITCH_MAIN !== "1") throw new EntryError("未允许切换到 main；服务尚未停止");
  const saved = existsSync(join(project, "data/config/directory.json"));
  switch (env.MIXIN_OPS_DIRECTORY) {
    case "saved": if (!saved || env.BOT_DIRECTORY_SCOPE) throw new EntryError("已保存的通讯录范围与确认不符；服务尚未停止"); break;
    case "all": if (saved || env.BOT_DIRECTORY_SCOPE !== "all") throw new EntryError("首次通讯录范围与确认不符；服务尚未停止"); break;
    case "selected": if (saved || env.BOT_DIRECTORY_SCOPE || !env.MIXIN_OPS_DIRECTORY_INPUT || !env.MIXIN_OPS_DIRECTORY_APP) throw new EntryError("部门选择与确认不符；服务尚未停止"); break;
    default: throw new EntryError("必须明确选择通讯录范围；服务尚未停止");
  }
  if (operation === "install") {
    if (env.MIXIN_OPS_DIRECTORY === "saved" || !env.MIXIN_OPS_APP_DRAFT || !env.MIXIN_OPS_MODELS_DRAFT) {
      throw new EntryError("首次部署缺少已确认的配置草稿或通讯录范围；服务尚未停止");
    }
    return;
  }
  if (env.MIXIN_OPS_APP_DRAFT || env.MIXIN_OPS_MODELS_DRAFT) throw new EntryError("只有首次部署使用网页配置草稿；服务尚未停止");
  if (env.MIXIN_OPS_REPLACE_SERVICE) throw new EntryError("只有首次部署可以移除本机已有的机器人服务；服务尚未停止");
  for (const required of ["data/config/models.json", "data/config/app-bot.json", "data/runtime/pi/settings.json"]) {
    if (!existsSync(join(project, required))) throw new EntryError("缺少已有配置，请先完成首次部署；服务尚未停止");
  }
}

function say(context: EntryContext, level: keyof typeof PLAIN, text: string): void {
  if (context.quiet) return;
  const useErr = level === "error";
  const tty = useErr ? process.stderr.isTTY : process.stdout.isTTY;
  const prefix = (tty ? COLORS : PLAIN)[level];
  (useErr ? context.err : context.out)(`${prefix} ${text}\n`);
  context.log?.event(level === "error" ? "error" : level === "warn" ? "warn" : "info", context.stage, text);
}
const step = (ctx: EntryContext, m: string) => say(ctx, "step", m);
const ok = (ctx: EntryContext, m: string) => say(ctx, "ok", m);
const warn = (ctx: EntryContext, m: string) => say(ctx, "warn", m);
const fail = (ctx: EntryContext, m: string) => say(ctx, "error", m);
const hint = (ctx: Pick<EntryContext, "env">, cmd: string) => commandHint("windows", cmd, ctx.env);

function hasDisallowedInput(ctx: EntryContext, allowed: readonly string[]): boolean {
  const set = new Set(allowed);
  for (const name of ctx.inputNames) if (!set.has(name)) return true;
  return false;
}

async function invokeCore(ctx: EntryContext, coreArgs: string[], extraEnv: Record<string, string> = {}): Promise<number> {
  if (ctx.deps.invokeCore) return ctx.deps.invokeCore(coreArgs, ctx, extraEnv);
  const bunPath = await ctx.deps.findBun(ctx.env);
  if (!bunPath) { fail(ctx, "找不到 Bun 1.4.4 或更高版本"); return 1; }
  const argv = ["--no-env-file", join(ctx.source, "ops/core/cli.ts"), ...coreArgs, "--project", ctx.project, ...(ctx.json ? ["--json"] : [])];
  return ctx.deps.spawnAttached([bunPath, ...argv], { cwd: ctx.project, env: { ...ctx.env, ...extraEnv } });
}

async function runServiceCommand(ctx: EntryContext, action: "start" | "stop" | "restart" | "repair"): Promise<number> {
  const allowed = ["Command", "RequestBase64", "Json", ...(action === "repair" ? ["Repair"] : [])];
  if (hasDisallowedInput(ctx, allowed)) { fail(ctx, "启停命令含有不适用的参数，未执行操作"); return 1; }
  return invokeCore(ctx, ["service", action]);
}

async function runDataAdmin(ctx: EntryContext, script: string, args: string[]): Promise<number> {
  if (ctx.deps.runDataAdmin) return ctx.deps.runDataAdmin(script, args, ctx);
  const bunPath = await ctx.deps.findBun(ctx.env);
  if (!bunPath) { fail(ctx, "找不到可用的 bun；请安装 Bun：https://bun.sh"); return 1; }
  const code = await ctx.deps.spawnAttached([bunPath, "--no-env-file", "run", script, ...args], { cwd: ctx.project, env: ctx.env });
  return code === 0 ? 0 : 1;
}

function doctorUnavailableReport(port: number, name: string, detail: string, fix: string): DoctorReport {
  return { pass: 0, warn: 0, fail: 1, port, checks: [{ name, status: "fail", detail, fix }] };
}

async function showDoctor(ctx: EntryContext, asJson: boolean): Promise<{ ok: boolean; code: number; json?: string }> {
  const bunPath = await ctx.deps.findBun(ctx.env);
  const doctorEntry = join(ctx.source, "ops/core/doctor.ts");
  if (!bunPath) {
    const detail = "没有可用的 Bun 1.4.4 或更高版本，未体检";
    const fix = "安装 Bun 1.4.4 或更高版本（https://bun.sh/docs/installation）后重试。";
    if (asJson) return { ok: false, code: 1, json: JSON.stringify(doctorUnavailableReport(ctx.port, "宿主机 Bun", detail, fix)) };
    ctx.out(`[x] 宿主机 Bun：${detail}\n    ${fix}\n`);
    return { ok: false, code: 1 };
  }
  if (!existsSync(doctorEntry)) {
    const detail = "体检核心没有给出结果（退出码 1），未体检";
    const fix = `确认代码目录完整后重试；${hint(ctx, "deploy")} 可重建部署。`;
    if (asJson) return { ok: false, code: 1, json: JSON.stringify(doctorUnavailableReport(ctx.port, "体检", detail, fix)) };
    ctx.out(`[x] ${detail}\n    ${fix}\n`);
    return { ok: false, code: 1 };
  }
  let local: LocalStatus, facts: DoctorHostFacts;
  try {
    [local, facts] = await Promise.all([
      ctx.deps.probeLocal(ctx.project, ctx.port),
      ctx.deps.doctorFacts(ctx.project, ctx.port, ctx.env),
    ]);
  } catch (error) {
    const detail = `无法获取宿主机服务状态（${error instanceof Error ? error.message : String(error)}），未体检`;
    const fix = `确认 Windows 计划任务和进程查询权限正常后重试；${hint(ctx, "doctor")} 可重新检查。`;
    if (asJson) return { ok: false, code: 1, json: JSON.stringify(doctorUnavailableReport(ctx.port, "体检", detail, fix)) };
    ctx.out(`[x] ${detail}\n    ${fix}\n`);
    return { ok: false, code: 1 };
  }
  const modelsFile = join(ctx.project, "data/config/models.json");
  const models: ModelsCheck = !existsSync(modelsFile) ? "missing"
    : hasPendingTransaction(ctx.project) ? "busy"
    : await ctx.deps.validateModels(ctx.project, bunPath, ctx.env) ? "valid" : "invalid";
  const doctorEnv: NodeJS.ProcessEnv = {
    ...ctx.env,
    MIXIN_DOCTOR_PORT: String(ctx.port),
    MIXIN_DOCTOR_WORKSPACE: ctx.workspaceRoot,
    MIXIN_DOCTOR_LOCAL: String(local),
    MIXIN_DOCTOR_MODELS: models,
    ...(facts.taskState ? { MIXIN_DOCTOR_TASK: facts.taskState } : {}),
    ...(facts.taskLogon ? { MIXIN_DOCTOR_TASK_LOGON: facts.taskLogon } : {}),
    ...(facts.taskResult ? { MIXIN_DOCTOR_TASK_RESULT: facts.taskResult } : {}),
    ...(facts.listeners.length ? { MIXIN_DOCTOR_LISTENERS: facts.listeners.join(",") } : {}),
    ...(facts.botPids.length ? { MIXIN_DOCTOR_BOT_PIDS: facts.botPids.join(",") } : {}),
  };
  const res = await ctx.deps.spawnCaptured(
    [bunPath, "--no-env-file", doctorEntry, "--platform", "windows", "--project", ctx.project, "--format", asJson ? "json" : "lines"],
    { cwd: ctx.project, env: doctorEnv },
  );
  const code = res.code, text = res.stdout;
  if (!text.trim() || (code !== 0 && code !== 1)) {
    const detail = `体检核心没有给出结果（退出码 ${code}），未体检`;
    const fix = `确认代码目录完整后重试；${hint(ctx, "deploy")} 可重建部署。`;
    if (asJson) return { ok: false, code: 1, json: JSON.stringify(doctorUnavailableReport(ctx.port, "体检", detail, fix)) };
    ctx.out(`[x] ${detail}\n    ${fix}\n`);
    return { ok: false, code: 1 };
  }
  if (asJson) return { ok: code === 0, code, json: text.trim() };
  for (const line of text.trimEnd().split(/\r?\n/)) {
    const tab = line.indexOf("\t");
    const level = tab >= 0 ? line.slice(0, tab) : "plain";
    const body = tab >= 0 ? line.slice(tab + 1) : line;
    if (level === "step") step(ctx, body);
    else if (level === "pass") ok(ctx, body);
    else if (level === "warn") warn(ctx, body);
    else if (level === "fail") ctx.out(`${process.stdout.isTTY ? COLORS.error : PLAIN.error} ${body}\n`);
    else ctx.out(`${body}\n`);
  }
  return { ok: code === 0, code };
}

async function waitLocalReady(ctx: EntryContext, port: number): Promise<LocalStatus> {
  let last: LocalStatus = 0;
  for (let attempt = 1; attempt <= 10; attempt++) {
    last = await ctx.deps.probeLocal(ctx.project, port);
    if (last === 200) return 200;
    if (attempt < 10) await ctx.deps.sleep(1000);
  }
  return last;
}

/** Lifecycle result wrapper for console deploy, update, resume and rollback. */
async function runLifecycleOperation(ctx: EntryContext, command: string, work: () => Promise<number>): Promise<number> {
  const resultFile = ctx.env.MIXIN_OPS_RESULT_FILE;
  if (!resultFile) return work();
  const wasRunning = await ctx.deps.finalRunState(ctx.project) === "running";
  let actionCode = 1;
  let message = "操作未完成，请查看任务日志和恢复状态";
  try {
    actionCode = await work();
  } catch (error) {
    message = error instanceof Error ? error.message : String(error);
    fail(ctx, message);
    actionCode = error instanceof EntryError ? error.code : 1;
  }
  if (existsSync(resultFile)) return actionCode;
  let code = actionCode === 0 ? 0 : 1;
  let state: OpsResult["finalState"] = await ctx.deps.finalRunState(ctx.project);
  if (state === "running") {
    try {
      const saved = readStateText(ctx.project, "bot-port");
      const rawPort = saved === null ? "10000" : saved;
      const port = /^\d{1,5}$/.test(rawPort) ? Number(rawPort) : NaN;
      if (!(port >= 1 && port <= 65535)) throw new Error("invalid port");
      if (await waitLocalReady(ctx, port) !== 200) { state = "start-requested"; if (code === 0) code = 1; }
    } catch { state = "unknown"; if (code === 0) code = 1; }
  } else if (state === "unknown" && code === 0) {
    code = 1;
  }
  let outcome: OpsResult["outcome"] = "failed";
  if (hasPendingTransaction(ctx.project)) {
    if (code === 0) code = 1;
    message = "事务尚未结束，请刷新维护页后继续或回滚";
  } else if (code === 0) {
    outcome = "success";
    message = "操作完成";
  }
  const written = writeOpsResult({ command, outcome, wasRunning, finalState: state, exitCode: code, message }, ctx);
  return code === 0 && !written ? 1 : code;
}

function pinnedCorePath(project: string, pending: DeploymentState): string | null {
  const digest = pending.confirmation.text(`${transactionDirectory(pending.snapshot)}/host-runtime`)?.trim();
  const path = digest && /^[a-f0-9]{64}$/.test(digest) ? join(project, ".console/runtime", `source-${digest}`, "ops/core/cli.ts") : "";
  return path && existsSync(path) && !lstatSync(path).isSymbolicLink() ? path : null;
}

async function invokePendingDeployment(ctx: EntryContext, action: "continue" | "rollback", confirmation = ""): Promise<number> {
  const bunPath = await ctx.deps.findBun(ctx.env);
  if (!bunPath) { fail(ctx, "找不到 Bun 1.4.4 或更高版本"); return 1; }
  let coreFile = join(ctx.source, "ops/core/cli.ts");
  try {
    const pending = loadDeploymentState(ctx.project);
    const pinned = pending ? pinnedCorePath(ctx.project, pending) : null;
    if (pinned) coreFile = pinned;
  } catch { /* core validates and reports damaged records itself */ }
  const gitPath = await ctx.deps.findGit(ctx.env);
  const args = ["--no-env-file", coreFile, "deployment", "deploy", "--project", ctx.project,
    ...(action === "rollback" ? ["--rollback"] : []),
    ...(confirmation ? ["--confirmation", confirmation] : []),
    ...(gitPath ? ["--git-path", gitPath] : [])];
  if (ctx.deps.invokeCore && coreFile === join(ctx.source, "ops/core/cli.ts")) {
    return ctx.deps.invokeCore(args.slice(2), ctx);
  }
  return ctx.deps.spawnAttached([bunPath, ...args], { cwd: ctx.project, env: ctx.env });
}

async function invokeDeployCommand(ctx: EntryContext): Promise<number> {
  const ps = ctx.deps.windowsPowerShell(ctx.env);
  if (ctx.env.MIXIN_OPS_CONSOLE === "1") {
    return runLifecycleOperation(ctx, "deploy", async () => {
      assertConsoleLifecycle(consoleLifecycle(ctx.env), ctx.project, "main", ctx.env);
      return ctx.deps.spawnAttached([ps, "-NoProfile", "-ExecutionPolicy", "Bypass", "-File", join(ctx.source, "scripts\\lib\\deploy.ps1")],
        { cwd: ctx.project, env: { ...ctx.env, MIXIN_OPS_PROJECT: ctx.project } });
    });
  }
  return ctx.deps.spawnAttached([ps, "-NoProfile", "-ExecutionPolicy", "Bypass", "-File", join(ctx.project, "scripts\\lib\\deploy.ps1")],
    { cwd: ctx.project, env: ctx.env });
}

async function gitCapture(ctx: EntryContext, gitPath: string, args: string[]): Promise<{ code: number; stdout: string; stderr: string; text: string }> {
  const res = await ctx.deps.spawnCaptured([gitPath, "-C", ctx.project, ...args],
    { cwd: ctx.project, env: { ...ctx.env, GIT_TERMINAL_PROMPT: "0" } });
  const stdout = res.stdout.replace(/\r\n/g, "\n").trimEnd();
  const stderr = res.stderr.replace(/\r\n/g, "\n").trimEnd();
  const combined = [stdout, stderr].filter(Boolean).join("\n");
  ctx.log?.event("info", ctx.stage, `git ${args[0]}; exit=${res.code}\n${combined}`);
  return { code: res.code, stdout, stderr, text: combined };
}

function formatWindowsTransaction(record: DeploymentState["record"]): string {
  const kind = record.operation === "upgrade" ? "升级" : "部署";
  const state = record.was_running === "1" ? "运行" : "停止";
  const sha = record.target_sha ? record.target_sha.slice(0, 7) : "（非 git 部署）";
  return `未完成的${kind}：目标提交 ${sha}；共享资料目录 ${record.target_workspace_root || "workspace"}（原 ${record.original_workspace_root || "workspace"}）；本机端口 ${record.bot_port}；原运行状态：${state}`;
}

async function invokeUpdate(ctx: EntryContext, action: "" | "continue" | "rollback" = "", confirmedTarget = "", confirmation = ""): Promise<number> {
  const log = openOperationLog(ctx.project, "upgrade", ctx.env.BOT_OPERATION_LOG);
  const childEnv: NodeJS.ProcessEnv = { ...ctx.env, ...(log.name ? { BOT_OPERATION_LOG: log.name } : {}) };
  const scoped: EntryContext = { ...ctx, env: childEnv, log, stage: "upgrade-preflight" };
  log.event("info", "upgrade-preflight", "begin");
  let exitCode = 1;
  try {
    if (confirmedTarget && !/^[0-9a-f]{40}$/.test(confirmedTarget)) { fail(scoped, "已确认的升级目标必须是完整提交 SHA；请重新检查版本"); return 1; }
    if (!scoped.deps.isAdmin()) { fail(scoped, "update 需要管理员 PowerShell"); return 1; }
    const [gitPath, bunPath] = await Promise.all([scoped.deps.findGit(childEnv), scoped.deps.findBun(childEnv)]);
    if (!gitPath || !bunPath) { fail(scoped, "需要 Git 和 Bun"); return 1; }
    const pendingDeploy = existsSync(join(scoped.project, "data/state/deploy-transaction"));
    const pendingUpgrade = existsSync(join(scoped.project, "data/state/upgrade-transaction"));
    if (confirmedTarget && (pendingUpgrade || pendingDeploy)) { fail(scoped, "预览后出现未完成的事务，请刷新后继续或回滚"); return 1; }
    if (confirmation) {
      try { assertConfirmedTransaction(scoped.project, action || "continue", confirmation); }
      catch (error) { fail(scoped, error instanceof Error ? error.message : "事务确认无效"); return 1; }
    }
    if (!pendingUpgrade && pendingDeploy) {
      let chosen = action;
      if (!chosen) {
        try {
          const pending = loadDeploymentState(scoped.project);
          if (pending) warn(scoped, [describePendingTransaction(pending).subject, ...describePendingTransaction(pending).record].join("；"));
        } catch (error) {
          fail(scoped, `未完成事务的记录无法读取：${(error as Error).message}；保持现状，请人工检查 backup\\snapshots`);
          return 1;
        }
        warn(scoped, "发现未完成的部署，需先继续或回滚，再升级。");
        chosen = scoped.deps.askTransactionAction(cmd => hint(scoped, cmd));
        if (!chosen) { warn(scoped, "未处理上次操作，服务保持当前状态。"); return 1; }
      }
      exitCode = await invokePendingDeployment(scoped, chosen, confirmation);
      return exitCode;
    }

    let target = "";
    let chosenAction: "" | "continue" | "rollback" = action;
    if (pendingUpgrade) {
      let pending: DeploymentState | null;
      try { pending = loadDeploymentState(scoped.project); }
      catch (error) { fail(scoped, `未完成事务的记录无法读取：${(error as Error).message}；保持现状，请人工检查 backup\\snapshots`); return 1; }
      if (!pending || pending.operation !== "upgrade" || !/^[0-9a-f]{40}$/.test(pending.record.target_sha)) {
        fail(scoped, "中断事务目标无效"); return 1;
      }
      target = pending.record.target_sha;
      warn(scoped, formatWindowsTransaction(pending.record));
      if (!chosenAction) {
        chosenAction = scoped.deps.askTransactionAction(cmd => hint(scoped, cmd));
        if (!chosenAction) { warn(scoped, "未处理上次操作，服务保持当前状态。"); return 1; }
      }
      // If the recorded target commit is missing locally, continue cannot proceed; rollback uses the pinned runtime when HEAD is still original_sha.
      if ((await gitCapture(scoped, gitPath, ["cat-file", "-e", `${target}^{commit}`])).code !== 0) {
        if (chosenAction === "continue") {
          fail(scoped, `事务记录的目标提交 ${target.slice(0, 7)} 在本地不存在，无法继续；请使用 ${hint(scoped, "rollback")} 回滚`);
          return 1;
        }
        const head = (await gitCapture(scoped, gitPath, ["rev-parse", "HEAD"])).stdout.trim();
        if (head !== pending.record.original_sha) {
          fail(scoped, `目标提交 ${target.slice(0, 7)} 在本地不存在，当前代码也不是升级前的 ${pending.record.original_sha.slice(0, 7)}；请人工检查 git 状态`);
          return 1;
        }
        const pinned = pinnedCorePath(scoped.project, pending);
        if (!pinned) {
          fail(scoped, `目标提交 ${target.slice(0, 7)} 在本地不存在，且此事务不是由运维核心开始的（缺少固定的运维运行包），无法回滚；请取回该提交（git fetch）后重试`);
          return 1;
        }
        warn(scoped, `目标提交 ${target.slice(0, 7)} 在本地不存在；由事务固定的运维运行包回滚`);
        exitCode = await scoped.deps.spawnAttached([bunPath, "--no-env-file", pinned, "deployment", "upgrade", "--project", scoped.project,
          "--original", pending.record.original_sha, "--target", target, "--branch", pending.record.original_branch, "--rollback",
          ...(confirmation ? ["--confirmation", confirmation] : []), "--git-path", gitPath], { cwd: scoped.project, env: childEnv });
        return exitCode;
      }
    } else if (chosenAction) {
      if (confirmation) { fail(scoped, "确认后的事务已消失，请刷新预览"); return 1; }
      ok(scoped, "没有未完成的部署或升级");
      exitCode = 0;
      return 0;
    }

    const dirty = await gitCapture(scoped, gitPath, ["status", "--porcelain", "--untracked-files=no"]);
    if (dirty.code !== 0 || dirty.stdout.trim()) { fail(scoped, "已跟踪文件有未提交的改动，请先处理"); return 1; }
    const branch = (await gitCapture(scoped, gitPath, ["rev-parse", "--abbrev-ref", "HEAD"])).stdout.trim();
    const original = (await gitCapture(scoped, gitPath, ["rev-parse", "HEAD"])).stdout.trim();

    if (!pendingUpgrade) {
      if (childEnv.MIXIN_OPS_CONSOLE === "1" && !confirmedTarget) { fail(scoped, "控制台升级缺少已确认目标，未拉取或停止服务"); return 1; }
      if (confirmedTarget) {
        const resolved = await gitCapture(scoped, gitPath, ["rev-parse", "--verify", `${confirmedTarget}^{commit}`]);
        if (resolved.code !== 0 || resolved.stdout.trim() !== confirmedTarget) { fail(scoped, "已确认的提交在本地不存在，请重新检查版本"); return 1; }
        target = confirmedTarget;
      } else {
        step(scoped, "拉取发布标签...");
        scoped.stage = "fetch";
        log.event("info", "fetch", "begin");
        const fetched = await gitCapture(scoped, gitPath, RELEASE_FETCH);
        if (fetched.code !== 0) { fail(scoped, fetched.text || "git fetch 失败"); return 1; }
        let release: Release;
        try {
          release = await latestRelease(async args => {
            const out = await gitCapture(scoped, gitPath, args);
            return { code: out.code, stdout: out.stdout };
          });
        } catch (error) {
          fail(scoped, (error as Error).message);
          return 1;
        }
        if (release.behind) {
          ok(scoped, `本地 main 已包含最新发布 ${release.tag}，没有可升级的版本`);
          exitCode = 0;
          return 0;
        }
        step(scoped, `最新发布：${release.tag}（${release.commit.slice(0, 7)}）`);
        target = release.commit;
      }
    }

    log.event("info", scoped.stage, `original=${original} target=${target} action=${chosenAction}`);
    if (!/^[0-9a-f]{40}$/.test(original) || !/^[0-9a-f]{40}$/.test(target)) { fail(scoped, "无法识别提交"); return 1; }

    const stage = join(scoped.project, "tmp", `upgrade-${randomUUID().replaceAll("-", "")}`);
    scoped.stage = "export-target-upgrader";
    log.event("info", scoped.stage, "begin");
    mkdirSync(stage, { recursive: true });
    try {
      const archive = join(stage, "target.zip");
      const exported = await gitCapture(scoped, gitPath, ["archive", "--format=zip", `--output=${archive}`, target]);
      if (exported.code !== 0) { fail(scoped, exported.text || "无法从目标提交导出升级器"); return 1; }
      await scoped.deps.extractArchive(archive, stage);
      const shell = scoped.deps.windowsPowerShell(childEnv);
      const args = ["-NoProfile", "-ExecutionPolicy", "Bypass", "-File", join(stage, "scripts\\upgrade.ps1"),
        "-Project", scoped.project, "-OriginalSha", original, "-TargetSha", target, "-OriginalBranch", branch,
        "-BunPath", bunPath, "-GitPath", gitPath,
        ...(chosenAction === "rollback" ? ["-Rollback"] : []),
        ...(confirmation ? ["-ConfirmedTransaction", confirmation] : [])];
      scoped.stage = "target-upgrader";
      log.event("info", scoped.stage, "begin");
      exitCode = await scoped.deps.spawnAttached([shell, ...args], { cwd: scoped.project, env: childEnv });
      if (exitCode !== 0 && existsSync(join(scoped.project, "data/state/upgrade-transaction"))) {
        warn(scoped, `升级未完成，事务已保留；处理上方原因后，可用 ${hint(scoped, "resume")} 继续，或 ${hint(scoped, "rollback")} 回滚（数据已提交时只能继续）。`);
      }
      return exitCode;
    } finally {
      try { removeUpgradeStage(scoped.project, stage); }
      catch (error) { warn(scoped, `升级导出目录清理失败，保留 ${stage}：${(error as Error).message}`); }
    }
  } catch (error) {
    log.event("error", scoped.stage, operationError(error));
    throw error;
  } finally {
    log.event(exitCode === 0 ? "info" : "error", scoped.stage, `finished exit=${exitCode}`);
  }
}

async function invokeTransactionCommand(ctx: EntryContext, action: "continue" | "rollback", confirmation = ""): Promise<number> {
  if (existsSync(join(ctx.project, "data/state/upgrade-transaction"))) return invokeUpdate(ctx, action, "", confirmation);
  if (existsSync(join(ctx.project, "data/state/deploy-transaction"))) {
    if (!ctx.deps.isAdmin()) { fail(ctx, `${action} 需要管理员 PowerShell`); return 1; }
    return invokePendingDeployment(ctx, action, confirmation);
  }
  if (confirmation) { fail(ctx, "确认后的事务已消失，请刷新预览"); return 1; }
  ok(ctx, "没有未完成的部署或升级");
  return 0;
}

async function invokeConfigureWizard(ctx: EntryContext, command: string): Promise<number> {
  const entry = WINDOWS_WIZARDS[command]!;
  const [label, wizard, kind] = entry;
  const bunPath = await ctx.deps.findBun(ctx.env);
  if (!bunPath) { fail(ctx, "找不到可用的 bun；请安装 Bun：https://bun.sh"); return 1; }
  if (!ctx.deps.isInteractive()) { fail(ctx, `${label}需要在终端里运行向导；配置和服务保持原状`); return 1; }
  if (hasPendingTransaction(ctx.project)) {
    fail(ctx, `有未完成的部署或升级；请先用 ${hint(ctx, "resume")} 继续，或 ${hint(ctx, "rollback")} 回滚`);
    return 1;
  }
  const stage = join(ctx.project, "tmp", `configure-stage-${randomUUID().replaceAll("-", "").slice(0, 8)}`);
  mkdirSync(stage, { recursive: true });
  try {
    await ctx.deps.protectSecretPath(stage);
    const code = await ctx.deps.spawnAttached([bunPath, "--no-env-file", "run", join(ctx.project, "ops\\config", wizard), "--stage", stage],
      { cwd: ctx.project, env: ctx.env });
    const staged = join(stage, `configuration-${kind}.json`);
    if (!existsSync(staged)) {
      if (code === 0 || code === 2) { warn(ctx, `${label}已取消；配置和服务保持原状`); return 0; }
      fail(ctx, `${label}未完成（原因见上方）；配置和服务保持原状`);
      return 1;
    }
    return await invokeCore(ctx, ["maintenance", "configuration-apply", "--stage", staged]);
  } finally {
    rmSync(stage, { recursive: true, force: true });
  }
}

async function runForeground(ctx: EntryContext): Promise<number> {
  const launcher = join(ctx.project, "data\\runtime\\bot-launcher.ps1");
  if (!existsSync(launcher)) { fail(ctx, `找不到前台 launcher；请先使用 ${hint(ctx, "deploy")}`); return 1; }
  const task = await ctx.deps.inspectScheduledTask();
  if (task?.state === "Running") { fail(ctx, `计划任务正在运行；请先使用 ${hint(ctx, "stop")}，再切换到前台模式`); return 1; }
  const running = await ctx.deps.getBotPids(ctx.project);
  if (running.length > 0) { fail(ctx, `机器人已经在运行（pid ${running.join(", ")}）；请先使用 ${hint(ctx, "stop")}`); return 1; }
  step(ctx, "以前台方式运行机器人（Ctrl+C 停止）...");
  const ps = ctx.deps.windowsPowerShell(ctx.env);
  const code = await ctx.deps.spawnAttached([ps, "-NoProfile", "-ExecutionPolicy", "Bypass", "-File", launcher], { cwd: ctx.project, env: ctx.env });
  return code === 0 || code === 130 ? 0 : 1;
}

async function showLogs(ctx: EntryContext): Promise<number> {
  const logPath = join(ctx.project, "logs\\mixin-bot.log");
  if (!existsSync(logPath)) { warn(ctx, `找不到日志文件 ${logPath}（机器人可能从未启动）`); return 1; }
  step(ctx, `持续查看 ${logPath}（Ctrl+C 退出）`);
  const ps = ctx.deps.windowsPowerShell(ctx.env);
  const code = await ctx.deps.spawnAttached([ps, "-NoProfile", "-ExecutionPolicy", "Bypass", "-Command",
    "Get-Content -LiteralPath $env:MIXIN_LOG_FILE -Tail 50 -Wait -Encoding UTF8"], { cwd: ctx.project, env: { ...ctx.env, MIXIN_LOG_FILE: logPath } });
  return code === 0 || code === 130 ? 0 : code;
}

async function uninstallBot(ctx: EntryContext): Promise<{ ok: boolean; refusal?: string }> {
  step(ctx, "卸载 mixin-bot");
  if (!ctx.deps.isAdmin()) warn(ctx, "当前不是管理员，任务/服务删除可能失败；如失败请以管理员身份重跑。");
  const dataDir = join(ctx.project, "data"), runtimeDir = join(dataDir, "runtime");
  let lock: DeploymentLock | undefined;
  try {
    lock = ctx.deps.acquireLock(ctx.project);
  } catch (error) {
    if (error instanceof DeploymentBusy) {
      fail(ctx, "部署、升级或另一个维护操作正在进行；卸载未开始");
      return { ok: false, refusal: "部署、升级或另一个维护操作正在进行；未执行操作" };
    }
    const reason = error instanceof Error ? error.message : String(error);
    fail(ctx, `部署锁文件无法打开：${reason}；卸载未开始`);
    return { ok: false, refusal: `部署锁文件 data\\state\\deploy.lock 无法打开（${reason}）；未执行操作` };
  }
  try {
    const checked = await invokeCore(ctx, ["uninstall-check"], { BOT_DEPLOY_LOCK_HELD: lock.path });
    if (checked !== 0) {
      fail(ctx, "卸载未开始（原因见上方）");
      return { ok: false, refusal: "卸载前检查未通过（原因见任务输出），未执行操作" };
    }
    const existing = await ctx.deps.inspectScheduledTask();
    if (existing) {
      const dir = existing.singleAction && existing.workingDirectory ? trimTrailingSep(existing.workingDirectory) : "";
      if (dir.toLowerCase() !== trimTrailingSep(ctx.project).toLowerCase()) {
        fail(ctx, `计划任务 ${TASK_NAME} 的工作目录（${dir || "未知"}）不是本目录：它属于另一个目录的部署，请在那个目录卸载；卸载未开始`);
        return { ok: false, refusal: `计划任务 ${TASK_NAME} 属于另一个目录的部署，未执行操作` };
      }
    }
    const deployedWorkspace = readSavedWorkspaceRoot(ctx.project);
    if (!await ctx.deps.stopBot(ctx.project)) { fail(ctx, "停止机器人失败，卸载已停止。"); return { ok: false }; }
    const remaining = await ctx.deps.getBotPids(ctx.project);
    if (remaining.length > 0) {
      fail(ctx, `机器人进程仍在运行（pid ${remaining.join(", ")}）；为避免删除仍在使用的数据，卸载已停止。`);
      return { ok: false };
    }
    const task = await ctx.deps.inspectScheduledTask();
    if (task && !ctx.deps.isAdmin()) {
      fail(ctx, "检测到计划任务，但当前权限无法可靠注销；为避免留下指向已删除文件的孤立任务，卸载已停止。");
      warn(ctx, `请以管理员身份使用 ${hint(ctx, "uninstall")}。`);
      return { ok: false };
    }
    if (task) {
      try { await ctx.deps.unregisterScheduledTask(); ok(ctx, "计划任务已注销"); }
      catch (error) { fail(ctx, `注销计划任务失败：${(error as Error).message}`); return { ok: false }; }
    } else {
      warn(ctx, "没有可删除的计划任务");
    }
    const launcher = join(runtimeDir, "bot-launcher.ps1");
    if (existsSync(launcher)) { moveToProjectArchive(launcher, ctx.project, "", ctx.env); ok(ctx, "机器人 launcher 已删除"); }
    if (existsSync(runtimeDir) && readdirSync(runtimeDir).length === 0) {
      moveToProjectArchive(runtimeDir, ctx.project, "", ctx.env);
      ok(ctx, "空的 data\\runtime 目录已删除");
    }
    const archiveData = ctx.env.MIXIN_OPS_CONSOLE === "1" ? ctx.env.MIXIN_OPS_UNINSTALL_DATA === "1"
      : ctx.deps.askYesNo("是否把 data/（配置、部署状态、runtime、会话、临时文件和统计）和 logs/ 移入 backup/rm 归档？[y/N] ", false, ctx.env);
    if (archiveData) {
      const logsDir = join(ctx.project, "logs");
      lock.close();
      lock = undefined;
      try {
        if (existsSync(logsDir)) moveToProjectArchive(logsDir, ctx.project, "", ctx.env);
        if (existsSync(dataDir)) moveToProjectArchive(dataDir, ctx.project, "", ctx.env);
        if (existsSync(dataDir) || existsSync(logsDir)) throw new Error("目录仍然存在");
        ok(ctx, "data/ 和 logs/ 已移入 backup\\rm");
      } catch (error) {
        fail(ctx, `data/ 或 logs/ 删除不完整：${(error as Error).message}`);
        return { ok: false };
      }
    } else {
      ok(ctx, "已保留 data/ 和 logs/（配置、状态、资料、会话与统计保留）");
    }
    if (deployedWorkspace) warn(ctx, `外置共享资料目录不属于本项目，未删除：${deployedWorkspace}`);
    ok(ctx, "卸载流程完成；如上方有警告，请按提示补充清理。");
    return { ok: true };
  } finally {
    lock?.close();
  }
}

async function invokeConsoleUninstall(ctx: EntryContext): Promise<number> {
  const wasRunning = await ctx.deps.finalRunState(ctx.project) === "running";
  let code = 1;
  let outcome: OpsResult["outcome"] = "failed";
  let message = "卸载未完成，请查看任务日志";
  try {
    const res = await uninstallBot(ctx);
    if (res.refusal) { outcome = "refused"; message = res.refusal; }
    else if (res.ok) { code = 0; outcome = "success"; message = "卸载完成"; }
  } catch (error) {
    message = error instanceof Error ? error.message : String(error);
    fail(ctx, message);
  }
  const written = writeOpsResult({ command: "uninstall", outcome, wasRunning, finalState: await ctx.deps.finalRunState(ctx.project), exitCode: code, message }, ctx);
  return code === 0 && !written ? 1 : code;
}

function printHelp(ctx: Pick<EntryContext, "out">): void {
  ctx.out([
    "mixin-bot 运维工具（Windows Server）",
    "用法：powershell -ExecutionPolicy Bypass -File scripts\\ops.ps1 <命令> [-Repair]",
    "运维控制台：在项目根目录运行 bun run console，在浏览器中打开。",
    "",
    "  doctor          只读诊断（含共享资料目录与运行版本）；-Json 输出 JSON；-Repair 自动修复",
    "  deploy          配置并部署当前代码；已有部署可重建，失败自动回滚",
    "  update          升级到最新发布（最高的 vX.Y.Z 标签），停机前检查部署记录与配置，停机后切换并验证；提交前失败回滚",
    "                  沿用现有端口、共享资料目录、应用凭据和 AI 配置；改配置请用 deploy",
    "  resume          按事务记录继续中断的部署或升级（不重新提问）",
    "  rollback        回滚中断的部署或升级；数据已提交时只能继续",
    "  restart         停止并重新启动机器人",
    "  stop            停止计划任务和 Bun 进程",
    "  start           启动机器人计划任务",
    "  foreground      以前台方式运行 launcher（Ctrl+C 停止）",
    "  logs            持续查看 logs\\mixin-bot.log",
    "  relay-configure 交互配置可选的大文件外链；填写期间机器人照常运行，确认后短暂停机应用并恢复原运行状态",
    "  model-configure 运行模型配置向导；填写期间机器人照常运行，确认后短暂停机应用并恢复原运行状态，失败时恢复原配置",
    "  runtime-configure <草稿名> 应用控制台「运行参数」或「资料与文档」中已确认的参数",
    "  document-check | document-install | document-repair  检查、安装或修复文档依赖",
    "  configure-app-bot 填写应用机器人 AppID/AppSecret 并验证；之后与 model-configure 相同地应用",
    "  directory       查看事件 Stream 与通讯录同步状态（同步范围及是否生效、映射数、最近同步、待复核的缺席）",
    "  directory-scope all",
    "                  把同步范围设为整个通讯录并应用；只同步部分部门请在控制台的「通讯录」中逐层勾选。",
    "                  完整同步成功后一次切换，之前的名单在此前仍然生效",
    "  relay-ls        列出已发出、仍在册的大文件外链",
    "  relay-test      上传并删除一个随机测试文件，验收外链签名、私有访问和删除权限",
    "  relay-purge <关键字>|-All",
    "                  删除匹配的外链对象并清掉索引记录",
    "  tmp-ls [-User <手机号>] [-Group <群号>|direct]",
    "                  列出各用户临时目录的占用（缓存、中间产物、截断日志）；direct 为单聊空间",
    "  tmp-preview -Days <天数> | -All  核对引用并保存清单（服务照常运行）",
    "  tmp-purge -Plan <ID> -Digest <摘要>  停机执行或继续归档清单，再恢复原状态",
    "  tmp-reclaim -Days <天数> | -All  预览物理回收，再用 -Plan/-Digest 确认",
    "  tmp-discard     预览可永久删除的归档，再用 -Plan/-Digest 确认，释放磁盘空间",
    "  tmp-purge -Days <天数> | -All [-User <手机号>] [-Group <群号>]",
    "                  清理用户临时目录；-Days 只删这些天没改动过的条目",
    "  stat [群号] [-Period today|yesterday|week|last-week|month|last-month|7d|30d|all]",
    "              或 [-Since <日期>] [-Until <日期>]",
    "                  使用统计：多少人用过、提问多少次、模型用了多少 token；日期格式 YYYY-MM-DD",
    "  stat-import [账本]  把已保存的统计账本恢复到空账本；不给路径时弹出文件选择框；停机导入后恢复原运行状态",
    "  history-ls      列出单聊空间和各群的会话历史（会话库的占用、最后活动）",
    "  history-clear <群号>|-Direct  清空该群（或单聊空间）全部成员的上下文；自动停机、清理，再恢复原运行或停止状态",
    "  history-compact <群号>|-Direct -User <成员号码>  停机登记压缩并恢复原运行状态（产生模型用量）",
    "                  群选择可加 -GroupId（原始群号）或 -StorageSegment（目录段）",
    "  history-clear -All  清空所有会话空间全部成员的上下文；一次停机完成，某个空间失败时其余照常清空",
    "  maintenance-recover 回收中断的维护写入者，恢复原运行状态，不重复数据动作",
    "  backup-scan     只读扫描 backup\\rm 和 snapshots，分类后在 tmp\\backup-cleanup 生成清单，不删除",
    "  backup-clean <报告名> [-ConfirmCode <确认码>]",
    "                  不带确认码时预演并给出确认码；带确认码时按清单的精确路径删除，不可撤销",
    "  uninstall       清理任务/进程/launcher，可选清理 data 和 logs",
  ].join("\n") + "\n");
}

function buildContext(request: WindowsOpsRequest, inputNames: Iterable<string>, env: NodeJS.ProcessEnv, overrides: WindowsEntryDeps = {}): EntryContext {
  const source = resolve(overrides.source ?? OWN_SOURCE);
  const project = resolve(overrides.project ?? (env.MIXIN_OPS_PROJECT ? resolve(env.MIXIN_OPS_PROJECT) : source));
  const capture = overrides.spawnCaptured ?? defaultSpawnCaptured;
  const deps: EntryContext["deps"] = {
    isAdmin: overrides.isAdmin ?? defaultIsAdmin,
    isInteractive: overrides.isInteractive ?? (() => Boolean(process.stdin.isTTY && process.stdout.isTTY)),
    findBun: overrides.findBun ?? (e => defaultFindBun(e, capture)),
    findGit: overrides.findGit ?? (e => defaultFindGit(e, capture)),
    windowsPowerShell: overrides.windowsPowerShell ?? defaultWindowsPowerShell,
    spawnAttached: overrides.spawnAttached ?? defaultSpawnAttached,
    spawnCaptured: capture,
    probeLocal: overrides.probeLocal ?? defaultProbeLocal,
    doctorFacts: overrides.doctorFacts ?? (async (proj, port, e) => runCommonPsJson<DoctorHostFacts>(source,
      `${COM_ROOT_TASK_LOOKUP}; $task = try { Get-ComRootTask '${TASK_NAME}' } catch { $null }; ` +
      `$st = if ($task) { $k = [int]$task.State; if ($__schedStateMap.ContainsKey($k)) { $__schedStateMap[$k] } else { "$k" } } else { '' }; ` +
      `$lg = if ($task -and $task.Definition -and $task.Definition.Principal) { $k = [int]$task.Definition.Principal.LogonType; if ($__schedLogonMap.ContainsKey($k)) { $__schedLogonMap[$k] } else { "$k" } } else { '' }; ` +
      `$lr = if ($task) { "$([int64]$task.LastTaskResult)" } else { '' }; ` +
      `$listeners = @(Get-NetTCPConnection -LocalPort ([int]$env:MIXIN_PROBE_PORT) -State Listen -ErrorAction SilentlyContinue | Select-Object -ExpandProperty OwningProcess -Unique | ForEach-Object { [int]$_ }); ` +
      `$pids = @(Get-ProjectBotPids $env:MIXIN_PROBE_PROJECT | ForEach-Object { [int]$_ }); ` +
      `[ordered]@{ taskState = $st; taskLogon = $lg; taskResult = $lr; listeners = $listeners; botPids = $pids } | ConvertTo-Json -Compress`,
      { ...(e as Record<string, string>), MIXIN_PROBE_PROJECT: proj, MIXIN_PROBE_PORT: String(port) }, capture)),
    validateModels: overrides.validateModels ?? (async (proj, bun, e) => {
      const res = await capture([bun, "--no-env-file", "run", join(proj, "ops/config/validate-models.ts"), proj], { cwd: proj, env: e });
      return res.code === 0;
    }),
    finalRunState: overrides.finalRunState ?? (async proj => {
      try {
        const state = await runCommonPsJson<{ running: boolean }>(source,
          `${COM_ROOT_TASK_LOOKUP}; $task = Get-ComRootTask '${TASK_NAME}'; ` +
          `$running = [bool]($task -and [int]$task.State -eq 4) -or @(Get-ProjectBotPids $env:MIXIN_PROBE_PROJECT).Count -gt 0; ` +
          `@{ running = $running } | ConvertTo-Json -Compress`,
          { MIXIN_PROBE_PROJECT: proj }, capture);
        return state.running ? "running" : "stopped";
      } catch { return "unknown"; }
    }),
    sleep: overrides.sleep ?? (ms => Bun.sleep(ms)),
    askTransactionAction: overrides.askTransactionAction ?? (hintFn => {
      if (!process.stdin.isTTY) throw new EntryError(`发现未完成的部署或升级；请使用 ${hintFn("resume")} 继续，或 ${hintFn("rollback")} 回滚`);
      for (;;) {
        const answer = (prompt("1 继续上次操作  2 回滚到操作前  0 退出 [默认 0]：") ?? "0").trim();
        if (answer === "1") return "continue";
        if (answer === "2") return "rollback";
        if (!answer || answer === "0") return "";
        process.stderr.write("[!] 请输入 1、2 或 0\n");
      }
    }),
    askYesNo: overrides.askYesNo ?? ((question, fallback, e) => {
      if (e.MIXIN_OPS_CONSOLE === "1") throw new EntryError("控制台操作遇到未提供的交互选择，请重新预览；未自动采用默认值");
      for (;;) {
        const raw = prompt(question);
        if (raw === null) return false;
        const answer = raw.trim().toLowerCase();
        if (!answer) return fallback;
        if (["y", "yes", "是"].includes(answer)) return true;
        if (["n", "no", "否"].includes(answer)) return false;
        process.stderr.write("[!] 请输入 y 或 n（也可直接回车采用默认值）\n");
      }
    }),
    pickStatsFile: overrides.pickStatsFile ?? (async initialDir => {
      if (!process.stdin.isTTY || !process.stdout.isTTY) return null;
      const ps = defaultWindowsPowerShell(env);
      const script = [
        "$ErrorActionPreference='Stop'; [Console]::OutputEncoding=[Text.UTF8Encoding]::new($false)",
        "Add-Type -AssemblyName System.Windows.Forms",
        "$dialog = New-Object System.Windows.Forms.OpenFileDialog",
        "$dialog.Title = '选择统计账本（stats.sqlite）'",
        "$dialog.Filter = 'SQLite 数据库 (*.sqlite;*.sqlite3;*.db)|*.sqlite;*.sqlite3;*.db|所有文件 (*.*)|*.*'",
        "$dialog.CheckFileExists = $true",
        "if ($env:MIXIN_START_DIR -and (Test-Path -LiteralPath $env:MIXIN_START_DIR -PathType Container)) { $dialog.InitialDirectory = $env:MIXIN_START_DIR }",
        "$owner = New-Object System.Windows.Forms.Form -Property @{ TopMost = $true; ShowInTaskbar = $false }",
        "try { if ($dialog.ShowDialog($owner) -eq [System.Windows.Forms.DialogResult]::OK) { [Console]::Out.WriteLine($dialog.FileName) } }",
        "finally { $owner.Dispose(); $dialog.Dispose() }",
      ].join("; ");
      const res = await capture([ps, "-NoProfile", "-Sta", "-ExecutionPolicy", "Bypass", "-Command", script],
        { env: { ...env, MIXIN_START_DIR: initialDir } });
      return res.code === 0 && res.stdout.trim() ? res.stdout.trim().split(/\r?\n/)[0]! : null;
    }),
    protectSecretPath: overrides.protectSecretPath ?? (async secretPath => {
      await runCommonPsJson<boolean>(source, `Protect-ProjectSecretPath $env:MIXIN_SECRET_PATH; $true | ConvertTo-Json`,
        { MIXIN_SECRET_PATH: secretPath }, capture);
    }),
    extractArchive: overrides.extractArchive ?? (async (archivePath, destinationDir) => {
      const ps = defaultWindowsPowerShell(env);
      const res = await capture([ps, "-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-Command",
        "$ErrorActionPreference='Stop'; Add-Type -AssemblyName System.IO.Compression.FileSystem; [IO.Compression.ZipFile]::ExtractToDirectory($env:MIXIN_ZIP, $env:MIXIN_DEST); Remove-Item -LiteralPath $env:MIXIN_ZIP -Force -ErrorAction SilentlyContinue"],
        { env: { ...env, MIXIN_ZIP: archivePath, MIXIN_DEST: destinationDir } });
      if (res.code !== 0) throw new Error(res.stderr.trim() || "无法解压升级器归档");
    }),
    inspectScheduledTask: overrides.inspectScheduledTask ?? (async () => runPsJson<ScheduledTaskFacts | null>(
      `${COM_ROOT_TASK_LOOKUP}; $task = Get-ComRootTask '${TASK_NAME}'; ` +
      `if (-not $task) { 'null' } else { $acts = @(); foreach ($a in $task.Definition.Actions) { $acts += if ($a.Type -eq 0) { $a.WorkingDirectory } else { '' } }; ` +
      `$k = [int]$task.State; $st = if ($__schedStateMap.ContainsKey($k)) { $__schedStateMap[$k] } else { "$k" }; ` +
      `[ordered]@{ state = $st; singleAction = ($acts.Count -eq 1); workingDirectory = $(if ($acts.Count -eq 1 -and $acts[0]) { [string]$acts[0] } else { '' }) } | ConvertTo-Json -Compress }`,
      {}, capture)),
    unregisterScheduledTask: overrides.unregisterScheduledTask ?? (async () => {
      const mergedEnv = { ...process.env, ...env };
      const ps = defaultWindowsPowerShell(mergedEnv);
      const res = await unregisterWindowsTask(TASK_NAME, "\\", (args, extra) =>
        capture([ps, ...args.slice(1)], { env: { ...mergedEnv, ...extra } }));
      if (res.code !== 0) throw new Error(res.stderr.trim() || `PowerShell exited with code ${res.code}`);
    }),
    stopBot: overrides.stopBot ?? (async proj => {
      try {
        return await runCommonPsJson<boolean>(source,
          `[bool](Stop-ProjectBot $env:MIXIN_PROBE_PROJECT '${TASK_NAME}' 3>$null | Where-Object { $_ -is [bool] } | Select-Object -Last 1) | ConvertTo-Json`,
          { MIXIN_PROBE_PROJECT: proj }, capture);
      } catch { return false; }
    }),
    getBotPids: overrides.getBotPids ?? (async proj => {
      const result = await runCommonPsJson<{ pids: number[] }>(source,
        `@{ pids = @(Get-ProjectBotPids $env:MIXIN_PROBE_PROJECT | ForEach-Object { [int]$_ }) } | ConvertTo-Json -Compress`,
        { MIXIN_PROBE_PROJECT: proj }, capture);
      return result.pids;
    }),
    acquireLock: overrides.acquireLock ?? acquireDeploymentLock,
    ...(overrides.runDataAdmin ? { runDataAdmin: overrides.runDataAdmin } : {}),
    ...(overrides.invokeCore ? { invokeCore: overrides.invokeCore } : {}),
  };

  const command = request.Command ?? "";
  const pending = hasPendingTransaction(project);
  const recovering = ["resume", "rollback", "maintenance-recover"].includes(command) || (pending && ["update", "upgrade"].includes(command));
  let port = 10000;
  let workspaceRoot = "";
  if (!recovering) {
    const savedPort = readStateText(project, "bot-port");
    const rawPort = env.BOT_PORT ? env.BOT_PORT : savedPort !== null ? savedPort : "10000";
    workspaceRoot = readSavedWorkspaceRoot(project);
    if (command !== "deploy") {
      const trimmed = rawPort.trim();
      const parsed = /^\d{1,5}$/.test(trimmed) ? Number(trimmed) : NaN;
      if (!(parsed >= 1 && parsed <= 65535)) throw new EntryError(`BOT_PORT/data/state/bot-port 中的端口无效：${rawPort}`);
      port = parsed;
    }
  }
  return {
    project, source, env, inputNames: new Set(inputNames), port, workspaceRoot,
    json: Boolean(request.Json), quiet: false,
    out: overrides.stdout ?? (text => { process.stdout.write(text); }),
    err: overrides.stderr ?? (text => { process.stderr.write(text); }),
    log: null, stage: "operation", deps,
  };
}

/** @internal */
export async function dispatchWindowsOps(request: WindowsOpsRequest, inputNames: Iterable<string>,
  env: NodeJS.ProcessEnv = process.env, overrides: WindowsEntryDeps = {}): Promise<number> {
  if (request.StorageSegment && request.GroupId) throw new EntryError("群目录选择参数互斥");
  const command = request.Command ?? "";
  if (["", "help", "-h", "--help"].includes(command)) {
    const out = overrides.stdout ?? (text => { process.stdout.write(text); });
    printHelp({ out });
    return 0;
  }
  if (!KNOWN_COMMANDS.has(command)) {
    const out = overrides.stdout ?? (text => { process.stdout.write(text); });
    const err = overrides.stderr ?? (text => { process.stderr.write(text); });
    err(`${process.stderr.isTTY ? COLORS.error : PLAIN.error} 无法识别的命令：${command}\n`);
    printHelp({ out });
    return 1;
  }
  const ctx = buildContext(request, inputNames, env, overrides);
  const target = request.Target ?? "";
  const hasDays = ctx.inputNames.has("Days");

  if (ctx.json && (command === "doctor" || command === "status")) {
    if (request.Repair) { ctx.err(`-Json 只用于诊断；修复请使用 ${hint(ctx, "doctor -Repair")}。\n`); return 2; }
    const res = await showDoctor(ctx, true);
    ctx.out(`${res.json}\n`);
    return res.code;
  }

  switch (command) {
    case "deploy":
      return invokeDeployCommand(ctx);
    case "doctor": {
      const first = await showDoctor(ctx, false);
      if (request.Repair) {
        ctx.out("\n");
        const repairCode = await runServiceCommand(ctx, "repair");
        ctx.out("\n");
        const second = await showDoctor(ctx, false);
        return repairCode === 0 && second.ok ? 0 : 1;
      }
      return first.ok ? 0 : 1;
    }
    case "status": {
      const res = await showDoctor(ctx, false);
      return res.ok ? 0 : 1;
    }
    case "update":
    case "upgrade":
      if (hasDisallowedInput(ctx, ["Command", "RequestBase64", "Target"])) { fail(ctx, "update 含有不适用的参数"); return 2; }
      return runLifecycleOperation(ctx, command, () => invokeUpdate(ctx, "", target, ""));
    case "resume":
      if (hasDisallowedInput(ctx, ["Command", "RequestBase64", "ConfirmedTransaction"])) { fail(ctx, "事务确认参数无效"); return 1; }
      return runLifecycleOperation(ctx, command, () => invokeTransactionCommand(ctx, "continue", request.ConfirmedTransaction ?? ""));
    case "rollback":
      if (hasDisallowedInput(ctx, ["Command", "RequestBase64", "ConfirmedTransaction"])) { fail(ctx, "事务确认参数无效"); return 1; }
      return runLifecycleOperation(ctx, command, () => invokeTransactionCommand(ctx, "rollback", request.ConfirmedTransaction ?? ""));
    case "repair":
    case "restart":
    case "stop":
    case "start":
      return runServiceCommand(ctx, command);
    case "foreground":
    case "run-foreground":
      return runForeground(ctx);
    case "logs":
      return showLogs(ctx);
    case "relay-configure":
    case "model-configure":
    case "configure-app-bot":
      return invokeConfigureWizard(ctx, command);
    case "configuration-apply":
      if (hasDisallowedInput(ctx, ["Command", "RequestBase64", "Json", "Target", "Digest"])) { fail(ctx, "配置维护含有不适用的参数"); return 1; }
      return invokeCore(ctx, ["maintenance", "configuration-apply", target, "--digest", request.Digest ?? ""]);
    case "configuration-restore":
      if (hasDisallowedInput(ctx, ["Command", "RequestBase64", "Json", "Target", "Expect"])) { fail(ctx, "配置维护含有不适用的参数"); return 1; }
      return invokeCore(ctx, ["maintenance", "configuration-restore", target, ...(request.Expect ? ["--expect", request.Expect] : [])]);
    case "document-check":
    case "document-install":
    case "document-repair":
      if (hasDisallowedInput(ctx, ["Command", "RequestBase64", "Json"])) { fail(ctx, "文档环境操作不接受额外参数"); return 1; }
      return invokeCore(ctx, ["maintenance", command]);
    case "runtime-configure":
      if (hasDisallowedInput(ctx, ["Command", "RequestBase64", "Json", "Target"])) { fail(ctx, "运行参数维护含有不适用的参数"); return 1; }
      return invokeCore(ctx, ["maintenance", "runtime-configure", target]);
    case "directory":
      return runDataAdmin(ctx, "ops\\tools\\directory-admin.ts", ["status"]);
    case "directory-scope":
      return runDataAdmin(ctx, "ops\\tools\\directory-admin.ts", ["scope", target]);
    case "relay-ls":
    case "relay-test":
    case "relay-purge": {
      if (hasDisallowedInput(ctx, ["Command", "RequestBase64", "Json", "Target", "All", "Expect"])) { fail(ctx, "外链维护含有不适用的参数"); return 1; }
      const args = ["maintenance", command,
        ...(request.All ? ["--all"] : []),
        ...(target ? ["--keyword", target] : []),
        ...(request.Expect ? ["--expect", request.Expect] : [])];
      return invokeCore(ctx, args);
    }
    case "tmp-ls": {
      if (hasDisallowedInput(ctx, ["Command", "RequestBase64", "Json", "User", "Group", "StorageSegment", "GroupId"])) {
        fail(ctx, "临时文件维护含有不适用的参数"); return 1;
      }
      const args = ["maintenance", "tmp-ls",
        ...(request.User ? [`--user=${request.User}`] : []),
        ...(request.Group ? [`--group=${request.Group}`] : []),
        ...(request.StorageSegment ? ["--storage-segment"] : []),
        ...(request.GroupId ? ["--group-id"] : [])];
      return invokeCore(ctx, args);
    }
    case "tmp-purge":
    case "tmp-preview":
    case "tmp-reclaim":
    case "tmp-discard": {
      if (hasDisallowedInput(ctx, ["Command", "RequestBase64", "Json", "Days", "All", "Plan", "Digest", "User", "Group", "StorageSegment", "GroupId"])) {
        fail(ctx, "临时文件维护含有不适用的参数"); return 1;
      }
      const args = ["maintenance", command,
        ...(request.All ? ["--all"] : []),
        ...(hasDays ? ["--days", String(request.Days ?? -1)] : []),
        ...(request.Plan ? ["--plan", request.Plan] : []),
        ...(request.Digest ? ["--digest", request.Digest] : []),
        ...(request.User ? [`--user=${request.User}`] : []),
        ...(request.Group ? [`--group=${request.Group}`] : []),
        ...(request.StorageSegment ? ["--storage-segment"] : []),
        ...(request.GroupId ? ["--group-id"] : [])];
      return invokeCore(ctx, args);
    }
    case "stat": {
      const args = [
        ...(request.Since ? ["--since", request.Since] : []),
        ...(request.Until ? ["--until", request.Until] : []),
        ...(request.Period ? ["--period", request.Period] : []),
        ...(request.StorageSegment ? ["--storage-segment"] : request.GroupId ? ["--group-id"] : []),
        ...(target ? ["--", target] : []),
      ];
      return runDataAdmin(ctx, "ops\\tools\\stats-admin.ts", args);
    }
    case "stat-import": {
      if (hasDisallowedInput(ctx, ["Command", "RequestBase64", "Json", "Target", "Expect"])) { fail(ctx, "统计导入含有不适用的参数"); return 1; }
      if (ctx.json && !target) { fail(ctx, "JSON 调用需要明确指定统计文件路径"); return 1; }
      let sourcePath = target;
      if (!sourcePath) {
        step(ctx, "请在弹出的窗口中选择统计账本（stats.sqlite）");
        sourcePath = (await ctx.deps.pickStatsFile(dirname(ctx.project))) ?? "";
        if (!sourcePath) { fail(ctx, "未选择文件，未导入；也可直接给出路径：ops.ps1 stat-import <stats.sqlite>"); return 2; }
      }
      let validFile = false;
      try { validFile = existsSync(sourcePath) && statSync(sourcePath).isFile(); } catch { validFile = false; }
      if (!validFile) { fail(ctx, `找不到统计账本：${sourcePath}`); return 1; }
      const resolved = resolve(sourcePath);
      return invokeCore(ctx, ["maintenance", "stat-import", resolved, ...(request.Expect ? ["--expect", request.Expect] : [])]);
    }
    case "history-ls":
      return runDataAdmin(ctx, "ops\\tools\\history-admin.ts", ["list"]);
    case "history-clear": {
      const allowed = ["Command", "RequestBase64", "Json", "Target", "Direct", "StorageSegment", "GroupId", "Expect", "All"];
      if (request.All) {
        if (target || request.Direct || request.StorageSegment || request.GroupId) { fail(ctx, "history-clear -All 不能再指定群、-Direct 或群选择参数"); return 2; }
        if (hasDisallowedInput(ctx, allowed)) { fail(ctx, "会话维护含有不适用的参数"); return 1; }
        return invokeCore(ctx, ["maintenance", "history-clear", "--all", ...(request.Expect ? ["--expect", request.Expect] : [])]);
      }
      if (request.Direct) {
        if (target || request.StorageSegment || request.GroupId) { fail(ctx, "history-clear -Direct 不能再指定群或群选择参数"); return 2; }
        if (hasDisallowedInput(ctx, allowed)) { fail(ctx, "会话维护含有不适用的参数"); return 1; }
        return invokeCore(ctx, ["maintenance", "history-clear", "--direct", ...(request.Expect ? ["--expect", request.Expect] : [])]);
      }
      if (hasDisallowedInput(ctx, allowed)) { fail(ctx, "会话维护含有不适用的参数"); return 1; }
      if (!target) { fail(ctx, "会话维护需要明确指定空间"); return 1; }
      return invokeCore(ctx, ["maintenance", "history-clear", target,
        ...(request.StorageSegment ? ["--storage-segment"] : request.GroupId ? ["--group-id"] : []),
        ...(request.Expect ? ["--expect", request.Expect] : [])]);
    }
    case "history-compact": {
      if (!request.User) { fail(ctx, "history-compact 需要 -User <成员号码>"); return 2; }
      if (request.Direct && (target || request.StorageSegment || request.GroupId)) { fail(ctx, "history-compact -Direct 不能再指定群或群选择参数"); return 2; }
      const allowed = ["Command", "RequestBase64", "Json", "Target", "Direct", "StorageSegment", "GroupId", "Expect", "User"];
      if (hasDisallowedInput(ctx, allowed)) { fail(ctx, "会话维护含有不适用的参数"); return 1; }
      const space = request.Direct ? "--direct" : target;
      if (!space) { fail(ctx, "会话维护需要明确指定空间"); return 1; }
      return invokeCore(ctx, ["maintenance", "history-compact", space, request.User,
        ...(request.StorageSegment ? ["--storage-segment"] : request.GroupId ? ["--group-id"] : []),
        ...(request.Expect ? ["--expect", request.Expect] : [])]);
    }
    case "maintenance-recover":
      if (hasDisallowedInput(ctx, ["Command", "RequestBase64", "Json"])) { fail(ctx, "恢复命令不接受其他参数"); return 1; }
      return invokeCore(ctx, ["maintenance-recover"]);
    case "backup-scan":
    case "backup-clean":
      if (hasDisallowedInput(ctx, ["Command", "RequestBase64", "Json", "Target", "ConfirmCode"])) { fail(ctx, "备份维护含有不适用的参数"); return 1; }
      if (command === "backup-clean" && !target) { fail(ctx, "backup-clean 需要报告名（tmp\\backup-cleanup 下的目录名）"); return 2; }
      return invokeCore(ctx, ["maintenance", command, ...(target ? [target] : []), ...(request.ConfirmCode ? ["--confirm", request.ConfirmCode] : [])]);
    case "uninstall":
      if (ctx.env.MIXIN_OPS_CONSOLE === "1") return invokeConsoleUninstall(ctx);
      return (await uninstallBot(ctx)).ok ? 0 : 1;
    default:
      return 1;
  }
}

function decodeBase64Request(encoded: string, allowedKeys: ReadonlySet<string>): { request: WindowsOpsRequest; inputNames: string[] } {
  let parsed: unknown;
  try { parsed = JSON.parse(Buffer.from(encoded, "base64").toString("utf8")); }
  catch { throw new EntryError("无效的运维请求编码"); }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) throw new EntryError("无效的运维请求字段");
  const record = parsed as Record<string, unknown>;
  const names: string[] = [];
  for (const key of Object.keys(record)) {
    if (!allowedKeys.has(key)) throw new EntryError("无效的运维请求字段");
    names.push(key);
  }
  return { request: record as WindowsOpsRequest, inputNames: names };
}

/** @internal */
export async function main(argv: readonly string[], env: NodeJS.ProcessEnv = process.env, overrides: WindowsEntryDeps = {}): Promise<number> {
  const err = overrides.stderr ?? (text => { process.stderr.write(text); });
  try {
    if (argv[0] === "--request-base64" && argv.length === 2 && argv[1]) {
      const { request, inputNames } = decodeBase64Request(argv[1], CONSOLE_REQUEST_KEYS);
      return await dispatchWindowsOps(request, ["RequestBase64", ...inputNames], env, overrides);
    }
    if (argv[0] === "--cli-base64" && argv.length === 2 && argv[1]) {
      const { request, inputNames } = decodeBase64Request(argv[1], CLI_REQUEST_KEYS);
      return await dispatchWindowsOps(request, inputNames, env, overrides);
    }
    throw new EntryError("用法：windows-entry.ts --request-base64 <编码> | --cli-base64 <编码>", 2);
  } catch (error) {
    if (error instanceof EntryError) {
      err(`${process.stderr.isTTY ? COLORS.error : PLAIN.error} ${error.message}\n`);
      return error.code;
    }
    throw error;
  }
}

if (import.meta.main) process.exitCode = await main(process.argv.slice(2));
