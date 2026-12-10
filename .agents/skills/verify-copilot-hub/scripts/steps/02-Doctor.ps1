#requires -Version 5.1
# 02-Doctor：Read-only の即時診断。失敗は exit 10（自律リトライ禁止・即報告）。
#  Fast：Test-HomeM365VerifyEnv.ps1 -SkipLiveNetwork を run 専用 Mutex と run 専用の隔離 Edge プロファイルで呼ぶ
#        （Global\HomeM365CopilotVerifyLock と %LOCALAPPDATA%\vpack\edge\copilot には触れない）。
#  Live：Invoke-Verify.ps1 が Global\HomeM365CopilotVerifyLock を保持した状態で、KMSI /home 到達・SP 隔離サイトまで検査する。
param($Run)
$ErrorActionPreference = 'Stop'
$doctor = Join-Path $Run.shared 'Test-HomeM365VerifyEnv.ps1'
if (!(Test-Path -LiteralPath $doctor -PathType Leaf)) { Write-Output '[DOCTOR_BLOCKED] assert-evidence scripts are missing'; exit 10 }
$log = Join-Path $Run.logs 'doctor.log'
$global:LASTEXITCODE = 0
if ($Run.tier -eq 'fast') {
    $lines = & $doctor -SkipLiveNetwork -MutexName "Local\CopilotHubVerifyDoctor_$($Run.token)" -EdgeProfileDir $Run.edgeProfile 2>&1
} else {
    $lines = & $doctor 2>&1
}
$doctorCode = $LASTEXITCODE
$text = ($lines | ForEach-Object { [string]$_ }) -join "`n"
[IO.File]::AppendAllText($log, $text + "`n", [Text.UTF8Encoding]::new($false))
if ($doctorCode -ne 0) { Write-Output ($text -split "`n" | Where-Object { $_ -match 'DOCTOR' }); exit 10 }
$free = [regex]::Match($text, 'free_disk_gb=([0-9.]+)')
$tempFree = [IO.DriveInfo]::new([IO.Path]::GetPathRoot($Run.temp)).AvailableFreeSpace / 1GB
if ($tempFree -lt 15) { Write-Output '[DOCTOR_BLOCKED] %TEMP% drive free space below 15 GB'; exit 10 }
$Run.free = [Math]::Round($(if ($free.Success) { [double]$free.Groups[1].Value } else { $tempFree }), 2)

# ego-browser（ego lite）が使えること
$ego = Get-Command ego-browser -CommandType Application -ErrorAction SilentlyContinue | Select-Object -First 1
if (!$ego) { Write-Output '[DOCTOR_BLOCKED] ego-browser command not found (ego lite onboarding required)'; exit 10 }
$Run.ego = $ego.Source

# Hub のポートが実入口のサーバーで応答していること（01 で起動済み）
try { $h = Invoke-RestMethod -Uri "http://127.0.0.1:$($Run.hub.port)/api/v1/health" -TimeoutSec 5 -UseBasicParsing } catch { $h = $null }
if (!$h -or $h.ok -ne $true) { Write-Output '[DOCTOR_BLOCKED] Hub port not reachable'; exit 10 }

if ($Run.tier -eq 'live') {
    # 職場アカウントは未追跡のローカル設定か環境変数からのみ読む（リポジトリ・証跡には書かない）
    $account = $env:COPILOT_HUB_VERIFY_ACCOUNT
    $config = Join-Path $env:LOCALAPPDATA 'vpack\verify-sandbox.json'
    if (!$account -and (Test-Path -LiteralPath $config -PathType Leaf)) {
        $settings = Get-Content -LiteralPath $config -Raw -Encoding UTF8 | ConvertFrom-Json
        foreach ($key in 'copilotHubAccount', 'workAccount', 'account') { if (!$account -and $settings.$key) { $account = [string]$settings.$key } }
    }
    $source = if ($account) { 'configured' } else { '' }
    $edgeProfile = Join-Path $env:LOCALAPPDATA 'vpack\edge\copilot'
    if (!$account) {
        # 方法 B（優先）：Global\HomeM365CopilotVerifyLock 保持下で専用 Edge を画面外で一瞬開き、SP 隔離サイトの currentuser を読む。
        # Web セッション（Copilot・SharePoint）のアカウントは Edge プロファイルのサインイン（方法 A）と別のことがある（実機で確認）。
        $site = $null
        if (Test-Path -LiteralPath $config -PathType Leaf) { $site = [string](Get-Content -LiteralPath $config -Raw -Encoding UTF8 | ConvertFrom-Json).url }
        $nodeExe = Get-Command node -CommandType Application -ErrorAction SilentlyContinue | Select-Object -First 1
        if ($site -and $nodeExe) {
            $raw = & $nodeExe.Source (Join-Path $Run.skill 'scripts\drive\resolve-account.mjs') $edgeProfile $site 2>$null
            try { $reply = ($raw | Select-Object -Last 1) | ConvertFrom-Json } catch { $reply = $null }
            if ($reply -and $reply.account) { $account = [string]$reply.account; $source = 'sharepoint-currentuser' }
            elseif ($reply -and $reply.error) { [IO.File]::AppendAllText($log, "account resolve (B): $($reply.error)`n", [Text.UTF8Encoding]::new($false)) }
        }
    }
    if (!$account) {
        # 方法 A（予備）：専用 Edge プロファイルのサインイン済み職場アカウント（Entra ID）を Read-only で読む（メモリ上だけ）
        try {
            $prefs = [IO.File]::ReadAllText((Join-Path $edgeProfile 'Default\Preferences'), [Text.Encoding]::UTF8) | ConvertFrom-Json
            $work = @($prefs.account_info | Where-Object { $_.email -and $_.edge_account_type -eq 1 }) | Select-Object -First 1
            if ($work) { $account = [string]$work.email }
        } catch { $account = $null }
        if (!$account) {
            try {
                $state = [IO.File]::ReadAllText((Join-Path $edgeProfile 'Local State'), [Text.Encoding]::UTF8) | ConvertFrom-Json
                $info = $state.profile.info_cache.Default
                if ($info -and $info.edge_account_type -eq 1 -and $info.user_name -match '@') { $account = [string]$info.user_name }
            } catch { $account = $null }
        }
        if ($account) { $source = 'edge-profile' }
    }
    if (!$account) {
        Write-Output '[DOCTOR_BLOCKED] Work account for Live is not configured (COPILOT_HUB_VERIFY_ACCOUNT, verify-sandbox.json copilotHubAccount, or a signed-in work account in the dedicated Edge profile)'
        exit 10
    }
    [IO.File]::AppendAllText($log, "work account resolved: <masked-account> source=$source`n", [Text.UTF8Encoding]::new($false))
    $listener = [Net.Sockets.TcpListener]::new([Net.IPAddress]::Loopback, 0)
    $listener.Start(); $cdpPort = ([Net.IPEndPoint]$listener.LocalEndpoint).Port; $listener.Stop()
    $Run.live = @{ account = $account; cdpPort = $cdpPort; accountSource = $source }
}
& $Run.mark 'doctor_ok' @{ free_disk_gb = $Run.free; mode = $Run.tier; account_source = $(if ($Run.live) { $Run.live.accountSource } else { 'n/a' }) }
Write-Output "DOCTOR-OK tier=$($Run.tier) free_disk_gb=$($Run.free)"
exit 0
