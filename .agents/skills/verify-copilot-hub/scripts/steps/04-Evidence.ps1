#requires -Version 5.1
# 04-Evidence：Cleanup 後に manifest.json を確定し、Test-VerifyEvidence.ps1 で自己検査してから latest.json を更新する。
# manifest はこのステップだけが書く（手書き・流用は偽造）。失敗は exit 60。
param($Run)
$ErrorActionPreference = 'Stop'
$utf8 = [Text.UTF8Encoding]::new($false)
if (!$Run.orphan.clean) { Write-Output '[EVIDENCE_INVALID] orphan check not clean'; exit 60 }
$web = $Run.web
$webSummary = Join-Path $Run.evidence 'web-checks.json'
[IO.File]::WriteAllText($webSummary, (@{
    console_errors = @($web.consoleErrors).Count; page_errors = @($web.pageErrors).Count
    http_4xx_5xx = @($web.httpErrors).Count; failed_requests = @($web.failedRequests).Count
    csp_violations = @($web.cspViolations).Count; cls = $web.cls
    viewports = @('1280x900', '390x844')
} | ConvertTo-Json -Depth 6), $utf8)
foreach ($f in $Run.features) { $f.evidence_files = @($f.evidence_files) + 'web-checks.json' }

$excluded = '[\\/](?:\.git|\.verify-evidence|node_modules)[\\/]'
$latestSource = Get-ChildItem -LiteralPath $Run.repo -Force -File -Recurse -ErrorAction SilentlyContinue |
    Where-Object { $_.FullName -notmatch $excluded } |
    Sort-Object LastWriteTimeUtc -Descending | Select-Object -First 1
$gitHead = (& git -C $Run.repo rev-parse --short HEAD).Trim()
$gitDirty = [bool](& git -C $Run.repo status --porcelain)
$manifest = [ordered]@{
    schema_version = 1
    app = 'copilot-hub'
    version = $Run.version
    tier = $Run.tier
    git_head = $gitHead
    git_dirty = $gitDirty
    latest_source_mtime_utc = $latestSource.LastWriteTimeUtc.ToString('yyyy-MM-ddTHH:mm:ss.fffffffZ')
    started_at_utc = $Run.start.ToString('yyyy-MM-ddTHH:mm:ss.fffffffZ')
    finished_at_utc = [DateTime]::UtcNow.ToString('yyyy-MM-ddTHH:mm:ss.fffffffZ')
    entrypoint = [ordered]@{
        path = "%TEMP%/$($Run.token)/配布 テスト (1)/copilot-hub/start.cmd"
        motw_zone_id = 3
        from_distribution_artifact = $Run.artifactRel
        artifact_sha256 = $Run.artifactSha
    }
    doctor = [ordered]@{ status = 'ok'; free_disk_gb = [double]$Run.free; home_m365_kmsi = ($Run.tier -eq 'live') }
    features_verified = @($Run.features.ToArray())
    orphan_check = [ordered]@{ clean = $true; killed_leaked_pids = @() }
    unverified_boundaries_ack = @('UB-A1', 'UB-A2', 'UB-A3')
    overall_exit_code = 0
}
$path = Join-Path $Run.evidence 'manifest.json'
[IO.File]::WriteAllText($path, ($manifest | ConvertTo-Json -Depth 10), $utf8)

$global:LASTEXITCODE = 0
$gate = & (Join-Path $Run.shared 'Test-VerifyEvidence.ps1') -ManifestPath $path -RepoRoot $Run.repo -RequiredTier $Run.tier `
    -RequiredFeatureIds ($Run.required -join ',') -ScanPaths (Join-Path $Run.skill 'fixtures')
$gateCode = $LASTEXITCODE
$gate | ForEach-Object { Write-Output "  gate: $_" }
if ($gateCode -ne 0) { exit $gateCode }

# latest.json（Tier 別ポインタ）を原子的に更新
$mutex = [Threading.Mutex]::new($false, 'Local\CopilotHubVerifyEvidencePointer')
$held = $false
try {
    try { $held = $mutex.WaitOne(5000) } catch [Threading.AbandonedMutexException] { $held = $true }
    if (!$held) { throw 'Evidence pointer busy' }
    $latest = Join-Path $Run.evidenceBase 'latest.json'
    $tiers = [ordered]@{}
    if (Test-Path -LiteralPath $latest) {
        $current = Get-Content -LiteralPath $latest -Raw -Encoding UTF8 | ConvertFrom-Json
        foreach ($key in 'fast', 'live') { if ($current.$key) { $tiers[$key] = [string]$current.$key } }
    }
    $tiers[$Run.tier] = "$($Run.runName)/manifest.json"
    $next = Join-Path $Run.evidenceBase 'latest.next'
    [IO.File]::WriteAllText($next, ($tiers | ConvertTo-Json), $utf8)
    if (Test-Path -LiteralPath $latest) { [IO.File]::Replace($next, $latest, [NullString]::Value) } else { [IO.File]::Move($next, $latest) }
} finally {
    if ($held) { $mutex.ReleaseMutex() }
    $mutex.Dispose()
}
Write-Output "EVIDENCE-OK manifest=.verify-evidence/$($Run.runName)/manifest.json"
exit 0
