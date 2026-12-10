# mixin-bot 运维工具（Windows Server）。
# 一站式运维：诊断/修复、服务安装与卸载、前台运行、日志和完整清理。
# 本脚本只做参数绑定、Bun 引导与无 Bun 环境兜底；运维策略与实现统一在 ops\core\windows-entry.ts。
param(
    [Parameter(Position = 0)]
    [string]$Command = "",
    # relay-purge 的关键字、stat/history-clear 的群号、backup-clean 的报告名，
    # 或 directory-scope 的 all（部门在控制台的通讯录页勾选）。
    [Parameter(Position = 1)]
    [string]$Target = "",
    [switch]$Repair,
    # doctor 以单行 JSON 输出逐项结果，供控制台读取；人类可读的输出保持原样。
    [switch]$Json,
    # tmp-purge 的范围。PowerShell 会把 --days 这种 token 当参数名去绑定，所以这里用原生开关。
    [int]$Days = -1,
    [switch]$All,
    [string]$User = "",
    [string]$Plan = "",
    [string]$Digest = "",
    # stat 的统计区间（YYYY-MM-DD）。
    [string]$Since = "",
    [string]$Until = "",
    [string]$Period = "",
    # stat/history 的群；也可用于限定 tmp-ls/tmp-purge 的群（-Group direct 为单聊空间）。
    [string]$Group = "",
    [switch]$StorageSegment,
    [switch]$GroupId,
    # history-clear / history-compact 选择单聊空间而不是某个群。
    [switch]$Direct,
    # backup-clean 的确认码（预演时给出）；不用 -Confirm，那是 PowerShell 的通用参数名。
    [string]$ConfirmCode = "",
    [string]$ConfirmedTransaction = "",
    [string]$Expect = "",
    [string]$RequestBase64 = ""
)

$ErrorActionPreference = "Stop"
$Utf8NoBom = [Text.UTF8Encoding]::new($false)

if ($RequestBase64) {
    [Console]::OutputEncoding = $Utf8NoBom
    $OutputEncoding = $Utf8NoBom
    $decoded = $Utf8NoBom.GetString([Convert]::FromBase64String($RequestBase64)) | ConvertFrom-Json
    $allowedConsoleKeys = @('Command', 'Target', 'Group', 'User', 'Days', 'All', 'Json', 'StorageSegment', 'Direct', 'ConfirmedTransaction', 'Plan', 'Digest', 'Expect', 'ConfirmCode')
    foreach ($property in $decoded.PSObject.Properties) {
        if ($property.Name -cnotin $allowedConsoleKeys) { throw "无效的运维请求字段" }
        Set-Variable -Name $property.Name -Value $property.Value
    }
}
if ($StorageSegment -and $GroupId) { throw "群目录选择参数互斥" }

$OpsSource = (Resolve-Path (Join-Path $PSScriptRoot "..")).Path
$Project = if ($env:MIXIN_OPS_PROJECT) { [IO.Path]::GetFullPath($env:MIXIN_OPS_PROJECT) } else { $OpsSource }

function Find-OpsBun {
    if ($env:MIXIN_OPS_BUN) {
        if (Test-Path -LiteralPath $env:MIXIN_OPS_BUN -PathType Leaf) { return $env:MIXIN_OPS_BUN }
        return $null
    }
    $candidates = @()
    foreach ($cmd in @(Get-Command "bun" -All -CommandType Application -ErrorAction SilentlyContinue)) {
        foreach ($p in @($cmd.Path)) {
            if ($p -and (Test-Path -LiteralPath $p -PathType Leaf) -and $candidates -notcontains $p) { $candidates += [string]$p }
        }
    }
    foreach ($extra in @(
        $(if ($env:USERPROFILE) { Join-Path $env:USERPROFILE ".bun\bin\bun.exe" }),
        $(if ($env:LOCALAPPDATA) { Join-Path $env:LOCALAPPDATA "Microsoft\WinGet\Links\bun.exe" })
    )) {
        if ($extra -and (Test-Path -LiteralPath $extra -PathType Leaf) -and $candidates -notcontains $extra) { $candidates += $extra }
    }
    foreach ($candidate in $candidates) {
        try {
            $ver = [string](& $candidate --version 2>$null | Select-Object -First 1)
            if ($LASTEXITCODE -eq 0 -and $ver.Trim() -match '^(\d+)\.(\d+)\.(\d+)') {
                $parsed = [version]::new([int]$Matches[1], [int]$Matches[2], [int]$Matches[3])
                if ($parsed -ge [version]"1.4.5") { return $candidate }
            }
        } catch { continue }
    }
    return $null
}

function Get-SavedPortNumber {
    $portFile = Join-Path $Project "data\state\bot-port"
    $saved = if (Test-Path -LiteralPath $portFile -PathType Leaf) { "$(Get-Content -LiteralPath $portFile -Raw)".Trim() } else { $null }
    $raw = if ($env:BOT_PORT) { $env:BOT_PORT } elseif ($null -ne $saved) { $saved } else { "10000" }
    $num = 0
    if (-not [int]::TryParse($raw.Trim(), [ref]$num) -or $num -lt 1 -or $num -gt 65535) {
        throw "BOT_PORT/data/state/bot-port 中的端口无效：$raw"
    }
    return $num
}

function Exit-DoctorUnavailable([string]$CheckName, [string]$Detail, [string]$Fix) {
    [Console]::OutputEncoding = $Utf8NoBom
    if ($Json -and $Repair) {
        [Console]::Error.WriteLine("-Json 只用于诊断；修复请使用 scripts\ops.ps1 doctor -Repair。")
        exit 2
    }
    $portNum = Get-SavedPortNumber
    if ($Json) {
        $payload = [ordered]@{
            pass = 0; warn = 0; fail = 1; port = $portNum
            checks = @([ordered]@{ name = $CheckName; status = "fail"; detail = $Detail; fix = $Fix })
        } | ConvertTo-Json -Depth 4 -Compress
        [Console]::Out.WriteLine($payload)
        exit 1
    }
    Write-Host "[x] $($CheckName)：$Detail" -ForegroundColor Red
    Write-Host "    $Fix"
    exit 1
}

function Invoke-DirectProcess([string]$FilePath, [string[]]$Arguments) {
    $quoted = foreach ($arg in $Arguments) {
        if ($arg.Length -gt 0 -and $arg -notmatch '[\s"]') { $arg }
        else { '"' + ($arg -replace '(\\*)"', '$1$1\"' -replace '(\\+)$', '$1$1') + '"' }
    }
    $info = New-Object Diagnostics.ProcessStartInfo
    $info.FileName = $FilePath
    $info.Arguments = @($quoted) -join " "
    $info.UseShellExecute = $false
    $info.WorkingDirectory = (Get-Location -PSProvider FileSystem).ProviderPath
    $proc = [Diagnostics.Process]::Start($info)
    try { $proc.WaitForExit(); return $proc.ExitCode } finally { $proc.Dispose() }
}

$BunPath = Find-OpsBun
if (-not $BunPath) {
    if ($Command -ceq "deploy" -and $env:MIXIN_OPS_CONSOLE -cne "1") {
        $deployHost = Join-Path $env:SystemRoot "System32\WindowsPowerShell\v1.0\powershell.exe"
        if (-not (Test-Path -LiteralPath $deployHost -PathType Leaf)) { $deployHost = "powershell.exe" }
        $deployScript = Join-Path $Project "scripts\lib\deploy.ps1"
        & $deployHost -NoProfile -ExecutionPolicy Bypass -File $deployScript
        exit $LASTEXITCODE
    }
    if ($Command -in @("doctor", "status")) {
        Exit-DoctorUnavailable "宿主机 Bun" "没有可用的 Bun 1.4.5 或更高版本，未体检" "安装 Bun 1.4.5 或更高版本（https://bun.sh/docs/installation）后重试。"
    }
    Write-Host "[x] 找不到 Bun 1.4.5 或更高版本；请先安装 Bun（https://bun.sh/docs/installation）后重试。" -ForegroundColor Red
    exit 1
}

$EntryScript = Join-Path $OpsSource "ops\core\windows-entry.ts"
if (-not (Test-Path -LiteralPath $EntryScript -PathType Leaf)) {
    if ($Command -in @("doctor", "status")) {
        $deployHint = if ($env:MIXIN_OPS_UI -eq "console") { "「维护 → 重新部署」" } else { "scripts\ops.ps1 deploy" }
        Exit-DoctorUnavailable "体检" "体检核心没有给出结果（退出码 1），未体检" "确认代码目录完整后重试；$deployHint 可重建部署。"
    }
    [Console]::Error.WriteLine("[x] 缺少运维入口 $EntryScript；请确认代码目录完整后重试。")
    exit 1
}

if ($RequestBase64 -and $PSBoundParameters.Count -eq 1) {
    $entryArgs = @("--no-env-file", $EntryScript, "--request-base64", $RequestBase64)
} else {
    $bound = [ordered]@{}
    if ($RequestBase64) {
        foreach ($prop in $decoded.PSObject.Properties) { $bound[$prop.Name] = $prop.Value }
    }
    foreach ($key in $PSBoundParameters.Keys) {
        if ($key -ceq "RequestBase64") { continue }
        $val = $PSBoundParameters[$key]
        $bound[$key] = if ($val -is [System.Management.Automation.SwitchParameter]) { [bool]$val } else { $val }
    }
    $cliJson = if ($bound.Count -eq 0) { "{}" } else { $bound | ConvertTo-Json -Depth 4 -Compress }
    $cliBase64 = [Convert]::ToBase64String($Utf8NoBom.GetBytes($cliJson))
    $entryArgs = @("--no-env-file", $EntryScript, "--cli-base64", $cliBase64)
}

$previousEncoding = $null
try { $previousEncoding = [Console]::OutputEncoding; [Console]::OutputEncoding = $Utf8NoBom } catch { $previousEncoding = $null }
try {
    $exitCode = Invoke-DirectProcess $BunPath $entryArgs
} finally {
    if ($null -ne $previousEncoding) { try { [Console]::OutputEncoding = $previousEncoding } catch {} }
}
exit $exitCode
