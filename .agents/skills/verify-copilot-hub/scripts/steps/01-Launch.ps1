#requires -Version 5.1
# 01-Launch：release:verify が確定した配布 ZIP（読み取り専用）を %TEMP%\<runToken>\配布 テスト (1)\ へ展開し、
# 全ファイルに Zone.Identifier（ZoneId=3）を付けてから実入口 copilot-hub\start.cmd を隔離環境変数で起動する。
# リポジトリ配下には 1 ファイルも書かない（書くのは %TEMP%\<runToken>\ と .verify-evidence\ だけ）。失敗は exit 20。
param($Run)
$ErrorActionPreference = 'Stop'
if (!(Test-Path -LiteralPath $Run.artifact -PathType Leaf)) {
    Write-Output "[LAUNCH_FAILED] Distribution ZIP missing: $($Run.artifactRel) (npm run release:verify で作る)"
    exit 20
}
$actual = (Get-FileHash -LiteralPath $Run.artifact -Algorithm SHA256).Hash.ToLowerInvariant()
$shaFile = "$($Run.artifact).sha256"
if (!(Test-Path -LiteralPath $shaFile -PathType Leaf)) {
    Write-Output '[LAUNCH_FAILED] .zip.sha256 missing: verify-zip has not accepted this ZIP'
    exit 20
}
$expected = ((Get-Content -LiteralPath $shaFile -Raw -Encoding ASCII).Trim() -split '\s+')[0].ToLowerInvariant()
if ($expected -ne $actual) {
    Write-Output '[LAUNCH_FAILED] ZIP SHA-256 does not match .zip.sha256'
    exit 20
}
$Run.artifactSha = $actual

# 展開（日本語・空白・括弧入りパス）＋ Mark-of-the-Web
Add-Type -AssemblyName System.IO.Compression.FileSystem
$target = Join-Path $Run.temp '配布 テスト (1)'
[IO.Compression.ZipFile]::ExtractToDirectory($Run.artifact, $target)
$startCmd = Join-Path $target 'copilot-hub\start.cmd'
if (!(Test-Path -LiteralPath $startCmd -PathType Leaf)) {
    Write-Output '[LAUNCH_FAILED] copilot-hub\start.cmd not found in the ZIP'
    exit 20
}
$motw = "[ZoneTransfer]`r`nZoneId=3`r`n"
$files = @(Get-ChildItem -LiteralPath $target -Recurse -File)
foreach ($file in $files) { Set-Content -LiteralPath $file.FullName -Stream Zone.Identifier -Value $motw -Encoding Ascii -NoNewline }
$zone = Get-Content -LiteralPath $startCmd -Stream Zone.Identifier -Raw
if ($zone -notmatch 'ZoneId=3') {
    Write-Output '[LAUNCH_FAILED] Zone.Identifier ZoneId=3 was not applied'
    exit 20
}
& $Run.mark 'extracted' @{ files = $files.Count; motw_zone_id = 3 }

# 合成添付（日本語・&・%・空白・括弧入りの名前）も「ダウンロードしたファイル」として MOTW 付きで置く
$fixtureDir = Join-Path $Run.temp 'fixtures'
[void][IO.Directory]::CreateDirectory($fixtureDir)
$fixture = Get-ChildItem -LiteralPath (Join-Path $Run.skill 'fixtures') -File -Filter '*.txt' |
    Where-Object { $_.Name -match '&' -and $_.Name -match '%' -and $_.Name -match '\(' } | Select-Object -First 1
if (!$fixture) { throw 'Synthetic fixture with Japanese/&/%/space/paren name is missing' }
$fixtureCopy = Join-Path $fixtureDir $fixture.Name
Copy-Item -LiteralPath $fixture.FullName -Destination $fixtureCopy
Set-Content -LiteralPath $fixtureCopy -Stream Zone.Identifier -Value $motw -Encoding Ascii -NoNewline
$Run.fixture = @{ path = $fixtureCopy; name = $fixture.Name }

function Get-FreePort {
    $listener = [Net.Sockets.TcpListener]::new([Net.IPAddress]::Loopback, 0)
    $listener.Start()
    try { return ([Net.IPEndPoint]$listener.LocalEndpoint).Port } finally { $listener.Stop() }
}
$port = Get-FreePort
$dataDir = Join-Path $Run.temp 'data'
if ($Run.tier -eq 'live') {
    $Run.edgeProfile = Join-Path $env:LOCALAPPDATA 'vpack\edge\copilot'
} else {
    # Fast は KMSI プロファイル（%LOCALAPPDATA%\vpack\edge\copilot）に一切触れない：run 専用の隔離プロファイルを渡す
    $Run.edgeProfile = Join-Path $Run.temp 'edge-profile'
    [void][IO.Directory]::CreateDirectory((Join-Path $Run.edgeProfile 'Default'))
    [IO.File]::WriteAllText((Join-Path $Run.edgeProfile 'Local State'), '{}', [Text.UTF8Encoding]::new($false))
}

# 実入口を起動：stdin は空ファイル（pause/Read-Host は EOF で即抜ける）、stdout/stderr はファイル直結
$stdin = Join-Path $Run.temp 'stdin-empty.txt'
[IO.File]::WriteAllText($stdin, '')
$out = Join-Path $Run.logs 'hub.out.log'
$err = Join-Path $Run.logs 'hub.err.log'
$envVars = @{
    COPILOT_HUB_DATA_DIR = $dataDir; COPILOT_HUB_PORT = [string]$port; COPILOT_HUB_NO_BROWSER = '1'
    COPILOT_HUB_PRINT_LAUNCH_URL = '1'; COPILOT_HUB_EDGE_PROFILE_DIR = $Run.edgeProfile; VERIFY_RUN_TOKEN = $Run.token
}
$saved = @{}
foreach ($k in $envVars.Keys) { $saved[$k] = [Environment]::GetEnvironmentVariable($k, 'Process'); [Environment]::SetEnvironmentVariable($k, $envVars[$k], 'Process') }
try {
    $cmd = Start-Process -FilePath $env:ComSpec -ArgumentList '/d', '/s', '/c', ('""' + $startCmd + '""') `
        -WorkingDirectory (Split-Path -Parent $startCmd) -RedirectStandardInput $stdin `
        -RedirectStandardOutput $out -RedirectStandardError $err -WindowStyle Hidden -PassThru
} finally {
    foreach ($k in $envVars.Keys) { [Environment]::SetEnvironmentVariable($k, $saved[$k], 'Process') }
}
$Run.hub = @{ cmdPid = $cmd.Id; cmdStart = $cmd.StartTime; port = $port; dataDir = $dataDir; startCmd = $startCmd; nodePid = 0; nodeStart = $null }
& $Run.mark 'hub_spawned' @{ cmd_pid = $cmd.Id; port = $port }

$deadline = [DateTime]::UtcNow.AddSeconds([int]$Run.contract.launchTimeoutSec)
$launchUrl = $null
while ([DateTime]::UtcNow -lt $deadline) {
    if ($cmd.HasExited) { break }
    if (Test-Path -LiteralPath $out) {
        $line = Get-Content -LiteralPath $out -Encoding UTF8 | Where-Object { $_ -match "^launch-url (http://127\.0\.0\.1:$port/#token=[A-Za-z0-9_-]+)\s*$" } | Select-Object -First 1
        if ($line) { $launchUrl = $Matches[1]; break }
    }
    Start-Sleep -Milliseconds 300
}
if (!$launchUrl) {
    Write-Output "[LAUNCH_FAILED] start.cmd did not print launch-url within $($Run.contract.launchTimeoutSec)s (exited=$($cmd.HasExited))"
    exit 20
}
$node = Get-CimInstance Win32_Process -Filter "ParentProcessId=$($cmd.Id) AND Name='node.exe'" | Select-Object -First 1
if (!$node -or $node.ExecutablePath -notlike "$target\*") {
    Write-Output '[LAUNCH_FAILED] Bundled runtime\node.exe under the extracted folder is not running'
    exit 20
}
$Run.hub.nodePid = [int]$node.ProcessId
$Run.hub.nodeStart = $node.CreationDate
try {
    $health = Invoke-RestMethod -Uri "http://127.0.0.1:$port/api/v1/health" -TimeoutSec 5 -UseBasicParsing
} catch {
    Write-Output '[LAUNCH_FAILED] Hub health endpoint unreachable'
    exit 20
}
if ($health.ok -ne $true) { Write-Output '[LAUNCH_FAILED] Hub health not ok'; exit 20 }
$Run.hub.launchUrl = $launchUrl
& $Run.mark 'hub_ready' @{ node_pid = $Run.hub.nodePid; port = $port }
Write-Output "LAUNCH-OK port=$port motw=3 entry=%TEMP%/$($Run.token)/配布 テスト (1)/copilot-hub/start.cmd"
exit 0
