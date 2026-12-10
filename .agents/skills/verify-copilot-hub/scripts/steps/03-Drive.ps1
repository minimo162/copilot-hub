#requires -Version 5.1
# 03-Drive：ego-browser の独立 TaskSpace で実画面を操作する（scripts\drive\drive.mjs）。
# ego-browser は Invoke-WatchdogProcess.ps1 経由で起動（stdout/stderr はファイル直結・stdin は空パイプ・Job Object 追跡）。
# 終了コード：0 合格 / 30 操作・検査失敗 / 40 ハング（Step Hard Cap・Stall・モーダル）/ 50 子孫プロセス残留 / 10 環境ブロック。
param($Run)
$ErrorActionPreference = 'Stop'
$watchdog = Join-Path $Run.shared 'Invoke-WatchdogProcess.ps1'
$tierCfg = $Run.contract.tiers.($Run.tier)
$driveScript = Join-Path $Run.skill 'scripts\drive\drive.mjs'
$resultPath = Join-Path $Run.driveDir 'result.json'
$outputs = Join-Path $Run.evidence 'outputs'
$config = [ordered]@{
    tier = $Run.tier; version = $Run.version; runToken = $Run.token
    spaceName = "copilot-hub verify $($Run.token)"; launchUrl = $Run.hub.launchUrl
    dataDir = $Run.hub.dataDir; fixture = $Run.fixture
    screenshotDir = (Join-Path $Run.evidence 'screenshots'); outputDir = $outputs; resultPath = $resultPath
    stopFile = (Join-Path $Run.driveDir 'stop'); progressFile = (Join-Path $Run.driveDir 'progress.log')
    deadlineEpochMs = [DateTimeOffset]::UtcNow.AddSeconds([int]$Run.contract.stepTimeoutSec.'03-Drive'.($Run.tier) + 15).ToUnixTimeMilliseconds()
}
if ($Run.tier -eq 'live') {
    $request = [IO.File]::ReadAllText((Join-Path $Run.skill 'fixtures\live-request.txt'), [Text.Encoding]::UTF8).Trim()
    $config.live = @{ account = $Run.live.account; cdpPort = $Run.live.cdpPort; request = $request.Replace('{RUN_TAG}', $Run.token) }
}
$utf8 = [Text.UTF8Encoding]::new($false)
$configPath = Join-Path $Run.driveDir 'config.json'
[IO.File]::WriteAllText($configPath, ($config | ConvertTo-Json -Depth 6), $utf8)
$toUrl = { param($p) ([Uri]([IO.Path]::GetFullPath($p))).AbsoluteUri }
$entry = Join-Path $Run.driveDir 'entry.mjs'
$entryText = @"
const fs = await import("node:fs/promises");
const cfg = JSON.parse(await fs.readFile(new URL("$(& $toUrl $configPath)"), "utf8"));
const drive = await import("$(& $toUrl $driveScript)");
await drive.main(cfg);
"@
[IO.File]::WriteAllText($entry, $entryText, $utf8)
$Run.spaceName = $config.spaceName

$global:LASTEXITCODE = 0
$egoHost = Join-Path $Run.skill 'scripts\drive\Invoke-EgoDrive.ps1'
& $watchdog -FilePath 'powershell.exe' -ArgumentList @('-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', $egoHost, '-EgoPath', $Run.ego, '-EntryUrl', (& $toUrl $entry), '-ProgressFile', $config.progressFile) `
    -WorkingDirectory $Run.driveDir -LogDirectory $Run.logs -StepName 'drive' -RunToken $Run.token `
    -StepTimeoutSec ([int]$Run.contract.stepTimeoutSec.'03-Drive'.($Run.tier)) -StallTimeoutSec ([int]$tierCfg.stallTimeoutSec) `
    -ScreenshotDirectory (Join-Path $Run.evidence 'screenshots') -DetectModalDialogs $true | ForEach-Object { Write-Output "  watchdog: $_" }
$driveCode = $LASTEXITCODE
& $Run.mark 'drive_exit' @{ exit_code = $driveCode }
foreach ($outLog in (Join-Path $Run.logs 'drive.out.log'), (Join-Path $Run.logs 'drive.err.log')) {
    if (!(Test-Path -LiteralPath $outLog)) { continue }
    Get-Content -LiteralPath $outLog -Encoding UTF8 | Where-Object { $_ -match '^\[[0-9.]+s\] (==|FAIL|DRIVE-)' } |
        ForEach-Object { '  ' + ($_ -replace '(?i)[a-z]:[\\/]+users[\\/]+[^\\/"''\s]+', '%USERPROFILE%') }
}
if ($driveCode -ne 0) {
    # ego 常駐側で動き続けるスクリプトを自己ガードで止める（stop ファイル）
    [IO.File]::WriteAllText($config.stopFile, 'stop')
    if ($driveCode -in 10, 40, 50) { exit $driveCode }
    exit 30
}

$result = Get-Content -LiteralPath $resultPath -Raw -Encoding UTF8 | ConvertFrom-Json
if ($result.failures.Count) { Write-Output '[DRIVE_ASSERT_FAILED] drive reported failures'; exit 30 }
foreach ($id in $Run.required) {
    $f = $result.features.$id
    if (!$f -or $f.status -ne 'PASS' -or $f.assertions -lt 1) { Write-Output "[DRIVE_ASSERT_FAILED] $id did not pass"; exit 30 }
    $shots = @($f.screenshots)
    foreach ($s in $shots) {
        if (!(Test-Path -LiteralPath (Join-Path $Run.evidence ($s -replace '/', '\')) -PathType Leaf)) { Write-Output "[DRIVE_ASSERT_FAILED] screenshot missing $s"; exit 30 }
    }
    $hashes = [ordered]@{}
    foreach ($p in $f.outputs.PSObject.Properties) { $hashes[$p.Name] = [string]$p.Value }
    $evidenceFiles = @($shots) + @('logs/drive.log', 'drive-result.json', 'step-timeline.jsonl')
    # 現物ファイルとして outputs/ に保存した出力（F-01：CONTEXT.md、F-02 Live：live-*.md・final-answer.txt）は
    # evidence_files に載せ、保存ファイルの実計算 SHA-256 と output_sha256 の完全一致を検査する
    $saved = @()
    if ($id -eq 'F-01') { $saved += 'CONTEXT.md' }
    if ($id -eq 'F-02' -and $Run.tier -eq 'live') {
        $saved += @($hashes.Keys | Where-Object { $_ -match '^live-.+\.md$' -or $_ -eq 'final-answer.txt' })
        if (!($saved -contains 'final-answer.txt') -or !@($saved | Where-Object { $_ -match '^live-.+\.md$' }).Count) {
            Write-Output '[DRIVE_ASSERT_FAILED] F-02 Live outputs (live-*.md / final-answer.txt) missing'
            exit 30
        }
    }
    foreach ($name in $saved) {
        $file = Join-Path $outputs $name
        if (!$hashes.Contains($name) -or !(Test-Path -LiteralPath $file -PathType Leaf)) {
            Write-Output "[DRIVE_ASSERT_FAILED] $id output file missing outputs/$name"
            exit 30
        }
        if ((Get-FileHash -LiteralPath $file -Algorithm SHA256).Hash.ToLowerInvariant() -ne $hashes[$name]) {
            Write-Output "[DRIVE_ASSERT_FAILED] $id outputs/$name SHA-256 mismatch with output_sha256"
            exit 30
        }
        $evidenceFiles += "outputs/$name"
    }
    $Run.features.Add([ordered]@{
        id = $id; name = [string]$f.name; status = 'PASS'; duration_ms = [long]$f.duration_ms
        assertions_passed = [int]$f.assertions; evidence_files = $evidenceFiles; output_sha256 = $hashes
    })
}
$Run.web = $result.web
Write-Output "DRIVE-OK features=$(@($Run.features | ForEach-Object { $_.id }) -join ',')"
exit 0
