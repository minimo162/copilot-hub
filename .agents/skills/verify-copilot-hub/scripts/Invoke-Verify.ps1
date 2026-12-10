#requires -Version 5.1
<#
.SYNOPSIS
  verify-copilot-hub の共通入口。配布 ZIP 現物 → start.cmd 実起動 → ego-browser 実画面操作 → 証跡 manifest.json。
.PARAMETER Tier
  Fast（ローカル完結・毎回）/ Live（自宅実 M365 Copilot・Global\HomeM365CopilotVerifyLock 下で直列 1 レーン）。
.PARAMETER FeatureIds
  省略時は contract.json の requiredFeatures（Tier 別）。部分実行は不可（必須 Feature を全部回す）。
#>
[CmdletBinding()]
param(
    [ValidateSet('Fast','Live')][string]$Tier = 'Fast',
    [string[]]$FeatureIds
)
$ErrorActionPreference = 'Stop'
$start = [DateTime]::UtcNow
$repo = (Resolve-Path (Join-Path $PSScriptRoot '..\..\..\..')).Path
$skill = Split-Path -Parent $PSScriptRoot
$contract = Get-Content -LiteralPath (Join-Path $skill 'contract.json') -Raw -Encoding UTF8 | ConvertFrom-Json
$tierKey = $Tier.ToLowerInvariant()
$required = @($contract.requiredFeatures.$tierKey)
if ($FeatureIds) {
    $asked = @($FeatureIds -split ',' | ForEach-Object { $_.Trim() } | Where-Object { $_ })
    if (@(Compare-Object $required $asked).Count) {
        Write-Output "[USAGE] Tier $Tier requires all features: $($required -join ',')"
        exit 60
    }
}
$version = (Get-Content -LiteralPath (Join-Path $repo 'package.json') -Raw -Encoding UTF8 | ConvertFrom-Json).version
$artifactRel = "dist/release/copilot-hub-v$version-win-x64.zip"
$token = 'verify-run-' + [guid]::NewGuid().ToString('N').Substring(0, 10)
$evidenceBase = Join-Path $repo '.verify-evidence'
$runName = '{0}_{1}' -f (Get-Date -Format 'yyyyMMdd_HHmmss'), $tierKey
$temp = Join-Path $env:TEMP $token
$run = @{
    repo = $repo; skill = $skill; tier = $tierKey; version = $version; token = $token; start = $start
    artifactRel = $artifactRel; artifact = Join-Path $repo ($artifactRel -replace '/', '\')
    temp = $temp; logs = Join-Path $temp 'logs'; driveDir = Join-Path $temp 'drive'
    evidenceBase = $evidenceBase; runName = $runName; evidence = Join-Path $evidenceBase $runName
    shared = Join-Path $env:USERPROFILE '.agents\skills\assert-evidence\scripts'
    contract = $contract; required = $required
    features = [Collections.Generic.List[object]]::new(); orphan = @{ clean = $true; killed = @() }
    hub = $null; edgeProfile = $null; free = 0; live = $null
}
foreach ($d in $run.evidence, (Join-Path $run.evidence 'screenshots'), (Join-Path $run.evidence 'logs'), (Join-Path $run.evidence 'outputs'), $run.logs, $run.driveDir) {
    [void][IO.Directory]::CreateDirectory($d)
}
$timeline = Join-Path $run.logs 'verify-timeline.jsonl'
$run.mark = {
    param([string]$Event, [hashtable]$Data = @{})
    $line = @{ ts = [DateTime]::UtcNow.ToString('o'); source = 'invoke-verify'; event = $Event } + $Data
    [IO.File]::AppendAllText($timeline, ($line | ConvertTo-Json -Compress -Depth 5) + "`n", [Text.UTF8Encoding]::new($false))
}.GetNewClosure()

function Get-SafeText([string]$Text) {
    $Text = $Text -replace '(?i)[a-z]:[\\/]+users[\\/]+[^\\/"''\s]+', '%USERPROFILE%'
    $Text -replace 'https?://(?!127\.0\.0\.1|localhost)[^\s"''<>]+', '<url>' -replace '[A-Za-z0-9._%+-]+@[A-Za-z0-9-]+(?:\.[A-Za-z0-9-]+)*\.[A-Za-z]{2,}', '<masked-account>'
}

$mutex = $null
$held = $false
$code = 0
$defaults = @{ '01-Launch' = 20; '02-Doctor' = 10; '03-Drive' = 30 }
& $run.mark 'run_start' @{ tier = $tierKey; token = $token }
Write-Output "verify-copilot-hub tier=$tierKey token=$token evidence=.verify-evidence/$runName"
try {
    if ($tierKey -eq 'live') {
        # Live は他の自宅 M365 実機検証と直列 1 レーン（専用 Edge の KMSI プロファイルを共有するため）
        $mutex = [Threading.Mutex]::new($false, 'Global\HomeM365CopilotVerifyLock')
        try { $held = $mutex.WaitOne(0) } catch [Threading.AbandonedMutexException] { $held = $true }
        if (!$held) {
            Write-Output '[DOCTOR_BLOCKED] Global\HomeM365CopilotVerifyLock is held by another verification'
            $code = 10
        }
    }
    if (!$code) {
        foreach ($step in '01-Launch', '02-Doctor', '03-Drive') {
            $current = $step
            & $run.mark 'step_start' @{ step = $step }
            $global:LASTEXITCODE = 0
            & (Join-Path $PSScriptRoot "steps\$step.ps1") $run
            $stepCode = $LASTEXITCODE
            & $run.mark 'step_end' @{ step = $step; exit_code = $stepCode }
            if ($stepCode) { $code = $stepCode; break }
        }
    }
} catch {
    if (!$code) { $code = $defaults[$current]; if (!$code) { $code = 30 } }
    Write-Output ("[{0}] {1}" -f $current, (Get-SafeText $_.Exception.Message))
    & $run.mark 'step_error' @{ step = $current; exit_code = $code }
} finally {
    try {
        $global:LASTEXITCODE = 0
        & (Join-Path $PSScriptRoot 'steps\05-Cleanup.ps1') $run
        $cleanupCode = $LASTEXITCODE
        if (!$code -and $cleanupCode) { $code = $cleanupCode }
    } catch {
        if (!$code) { $code = 50 }
        Write-Output ('[CLEANUP_FAILED] ' + (Get-SafeText $_.Exception.Message))
    } finally {
        if ($held) { $mutex.ReleaseMutex() }
        if ($mutex) { $mutex.Dispose() }
    }
}
if (!$code) {
    try {
        $global:LASTEXITCODE = 0
        & (Join-Path $PSScriptRoot 'steps\04-Evidence.ps1') $run
        $code = $LASTEXITCODE
    } catch {
        Write-Output ('[EVIDENCE_INVALID] Manifest finalization failed: ' + (Get-SafeText $_.Exception.Message))
        $code = 60
    }
}
Write-Output "verify-copilot-hub exit=$code"
exit $code
