#requires -Version 5.1
# 05-Cleanup（Invoke-Verify.ps1 の finally で必ず実行）：
#  1. ego-browser の TaskSpace をこの run の名前で探して finish({ keep: [] })（残っていれば）
#  2. Live：Hub が起動した専用 Edge（KMSI プロファイル＋この run の CDP ポート）を CDP Browser.close で正常終了（強制終了は最後の手段）
#  3. Hub（記録済み PID＋CreationDate 一致の runtime\node.exe と start.cmd の cmd.exe）を停止
#  4. runToken を CommandLine／ExecutablePath に含む残留プロセスを精密回収 → 1 件でもあれば exit 50（リーク）
#  5. ログをマスクして .verify-evidence\<run>\ へ移し、%TEMP%\<runToken>\ を削除
param($Run)
$ErrorActionPreference = 'Stop'
$leaks = [Collections.Generic.List[int]]::new()
$utf8 = [Text.UTF8Encoding]::new($false)
$pattern = '(?<![A-Za-z0-9_-])' + [regex]::Escape($Run.token) + '(?![A-Za-z0-9_-])'

function Get-Proc([int]$Id) { Get-CimInstance Win32_Process -Filter "ProcessId=$Id" -ErrorAction SilentlyContinue }
function Stop-Exact([int]$Id, $Created) {
    $p = Get-Proc $Id
    if ($p -and (!$Created -or $p.CreationDate -eq $Created)) { Stop-Process -Id $Id -Force -ErrorAction SilentlyContinue; return $true }
    return $false
}

# 0. Drive スクリプトの自己ガードへ停止を伝える（ego 常駐側で動き続けないように）
if (Test-Path -LiteralPath $Run.driveDir) {
    [IO.File]::WriteAllText((Join-Path $Run.driveDir 'stop'), 'stop')
    Start-Sleep -Milliseconds 1500
}

# 1. TaskSpace（drive.mjs が finish 済みなら何もしない）
if ($Run.spaceName -and $Run.ego) {
    $finish = Join-Path $Run.driveDir 'finish.mjs'
    $name = $Run.spaceName | ConvertTo-Json
    $script = "const name = $name;`nconst entry = (await listTaskSpaces()).find((s) => s.name === name);`nif (entry && entry.ownership !== 'user') { const t = await taskSpace(entry.id); await t.finish({ keep: [] }); console.log('finished', entry.id); } else { console.log('no open space'); }`n"
    [IO.File]::WriteAllText($finish, $script, $utf8)
    $url = ([Uri]$finish).AbsoluteUri
    $global:LASTEXITCODE = 0
    & (Join-Path $Run.shared 'Invoke-WatchdogProcess.ps1') -FilePath $Run.ego -ArgumentList @('nodejs', '-e', "await import('$url')") `
        -WorkingDirectory $Run.driveDir -LogDirectory $Run.logs -StepName 'cleanup-space' -RunToken $Run.token `
        -StepTimeoutSec 45 -StallTimeoutSec 40 -DetectModalDialogs $false | Out-Null
    & $Run.mark 'space_cleanup' @{ exit_code = $LASTEXITCODE }
}

# 2. Live の専用 Edge（KMSI 保護：プロファイル内のファイルは一切消さない。正常終了させてセッションを書き戻す）
if ($Run.tier -eq 'live' -and $Run.live -and $Run.edgeProfile) {
    $profileFull = [IO.Path]::GetFullPath($Run.edgeProfile).TrimEnd('\')
    $portFlag = "--remote-debugging-port=$($Run.live.cdpPort)"
    $getEdge = {
        @(Get-CimInstance Win32_Process -Filter "Name='msedge.exe'" | Where-Object {
            $_.CommandLine -and $_.CommandLine.Contains($portFlag) -and
            ([regex]::Match($_.CommandLine, '(?i)--user-data-dir=(?:"([^"]+)"|([^"\s]+))') | ForEach-Object {
                $_.Success -and ([IO.Path]::GetFullPath(($_.Groups[1].Value + $_.Groups[2].Value)).TrimEnd('\') -eq $profileFull) })
        })
    }
    # PS 5.1 はスクリプトブロックの出力が1件だと CimInstance 単体になり、.Count が空になる。
    # 呼び出し側でも配列に固定し、最後の1件も正常終了するまで既定の猶予を使う。
    if (@(& $getEdge).Count -gt 0) {
        try {
            $version = Invoke-RestMethod -Uri "http://127.0.0.1:$($Run.live.cdpPort)/json/version" -TimeoutSec 3 -UseBasicParsing
            $ws = [Net.WebSockets.ClientWebSocket]::new()
            $cts = [Threading.CancellationTokenSource]::new(5000)
            [void]$ws.ConnectAsync([Uri]$version.webSocketDebuggerUrl, $cts.Token).GetAwaiter().GetResult()
            $bytes = [Text.Encoding]::UTF8.GetBytes('{"id":1,"method":"Browser.close"}')
            [void]$ws.SendAsync([ArraySegment[byte]]::new($bytes), [Net.WebSockets.WebSocketMessageType]::Text, $true, $cts.Token).GetAwaiter().GetResult()
            $ws.Dispose()
        } catch { & $Run.mark 'edge_close_error' @{ type = $_.Exception.GetType().Name } }
        $until = [DateTime]::UtcNow.AddSeconds(20)
        $left = @(& $getEdge)
        while ($left.Count -gt 0 -and [DateTime]::UtcNow -lt $until) {
            Start-Sleep -Milliseconds 500
            $left = @(& $getEdge)
        }
        foreach ($p in $left) {
            if (Stop-Exact ([int]$p.ProcessId) $p.CreationDate) { $leaks.Add([int]$p.ProcessId) }
        }
        & $Run.mark 'edge_closed' @{ graceful = ($left.Count -eq 0) }
    }
}

# 3. Hub サーバー（意図した停止。リークではない）
if ($Run.hub) {
    if ($Run.hub.nodePid) { [void](Stop-Exact $Run.hub.nodePid $Run.hub.nodeStart) }
    $until = [DateTime]::UtcNow.AddSeconds(8)
    while ((Get-Proc $Run.hub.cmdPid) -and [DateTime]::UtcNow -lt $until) { Start-Sleep -Milliseconds 300 }
    if (Get-Proc $Run.hub.cmdPid) {
        # start.cmd が node 終了後も残る（pause 待ちなど）＝実入口のハング。強制回収してリーク扱い
        Stop-Process -Id $Run.hub.cmdPid -Force -ErrorAction SilentlyContinue
        $leaks.Add([int]$Run.hub.cmdPid)
    }
    & $Run.mark 'hub_stopped' @{}
}

# 4. runToken を持つ残留プロセス（自分と親は除く）
Start-Sleep -Milliseconds 500
$self = @($PID)
$parent = (Get-Proc $PID).ParentProcessId
if ($parent) { $self += [int]$parent }
$strays = @(Get-CimInstance Win32_Process | Where-Object {
    $_.ProcessId -notin $self -and (($_.CommandLine -and $_.CommandLine -match $pattern) -or ($_.ExecutablePath -and $_.ExecutablePath -match $pattern))
})
foreach ($p in $strays) {
    if (Stop-Exact ([int]$p.ProcessId) $p.CreationDate) { $leaks.Add([int]$p.ProcessId) }
}
$Run.orphan = @{ clean = ($leaks.Count -eq 0); killed = @($leaks) }
& $Run.mark 'orphan_check' @{ clean = ($leaks.Count -eq 0); killed = @($leaks) }

# 5. ログをマスクして証跡へ（個人パス・メール・テナント・起動トークン・承認外 URL）
function Protect-Text([string]$Content) {
    foreach ($key in 'TEMP', 'LOCALAPPDATA', 'USERPROFILE') {
        $value = [Environment]::GetEnvironmentVariable($key)
        if (!$value) { continue }
        foreach ($form in $value.Replace('\', '\\'), $value, $value.Replace('\', '/')) {
            $Content = [regex]::Replace($Content, [regex]::Escape($form), "%$key%", 'IgnoreCase')
        }
    }
    if ($Run.live -and $Run.live.account) { $Content = $Content.Replace($Run.live.account, '<masked-account>') }
    $tenant = '(?i)\b[\w.-]+\.(?:sharepoint|' + 'on' + 'microsoft' + ')\.com\b'
    $Content = $Content -replace '(?i)[a-z]:[\\/]+users[\\/]+[^\\/"''\s]+', '%USERPROFILE%' -replace $tenant, '<home-tenant>'
    $Content = $Content -replace '#token=[A-Za-z0-9_-]+', '#token=<masked>' -replace '[A-Za-z0-9._%+-]+@[A-Za-z0-9-]+(?:\.[A-Za-z0-9-]+)*\.[A-Za-z]{2,}', '<masked-account>'
    [regex]::Replace($Content, '(?i)https?://([^\s"''<>\\/:]+)[^\s"''<>]*', {
        param($m)
        $h = $m.Groups[1].Value.ToLowerInvariant()
        if ($h -in '127.0.0.1', 'localhost', 'copilot.cloud.microsoft', 'm365.cloud.microsoft', 'login.microsoftonline.com', 'graph.microsoft.com' -or $h -match '(^|\.)example\.(com|org|net|co\.jp)$') { $m.Value } else { '<url>' }
    })
}
$logsOut = Join-Path $Run.evidence 'logs'
[void][IO.Directory]::CreateDirectory($logsOut)
& $Run.mark 'cleanup_end' @{ leaks = $leaks.Count }
if (Test-Path -LiteralPath $Run.logs) {
    foreach ($f in Get-ChildItem -LiteralPath $Run.logs -File) {
        if ($f.Name -in 'step-timeline.jsonl', 'verify-timeline.jsonl' -or $f.Length -eq 0) { continue }
        $text = Protect-Text ([IO.File]::ReadAllText($f.FullName, [Text.Encoding]::UTF8))
        [IO.File]::WriteAllText((Join-Path $logsOut $f.Name), $text, $utf8)
    }
    # ego-browser の console.log は stderr 側に出る：Drive の実行ログを 1 本（drive.log）にまとめる
    $driveLog = foreach ($n in 'drive.out.log', 'drive.err.log') {
        $p = Join-Path $Run.logs $n
        if ((Test-Path -LiteralPath $p) -and (Get-Item -LiteralPath $p).Length) { [IO.File]::ReadAllText($p, [Text.Encoding]::UTF8) }
    }
    if ($driveLog) { [IO.File]::WriteAllText((Join-Path $logsOut 'drive.log'), (Protect-Text ($driveLog -join "`n")), $utf8) }
    # ステップと心拍の時系列（Invoke-Verify とウォッチドッグを時刻順に 1 本へ）
    $lines = foreach ($n in 'verify-timeline.jsonl', 'step-timeline.jsonl') {
        $p = Join-Path $Run.logs $n
        if (Test-Path -LiteralPath $p) { [IO.File]::ReadAllLines($p, [Text.Encoding]::UTF8) | Where-Object { $_.Trim() } }
    }
    $sorted = $lines | Sort-Object { try { $j = $_ | ConvertFrom-Json; if ($j.ts) { $j.ts } else { $j.timestamp_utc } } catch { '' } }
    [IO.File]::WriteAllText((Join-Path $Run.evidence 'step-timeline.jsonl'), (Protect-Text (($sorted -join "`n") + "`n")), $utf8)
}
$result = Join-Path $Run.driveDir 'result.json'
if (Test-Path -LiteralPath $result) {
    [IO.File]::WriteAllText((Join-Path $Run.evidence 'drive-result.json'), (Protect-Text ([IO.File]::ReadAllText($result, [Text.Encoding]::UTF8))), $utf8)
}

# 一時展開の削除（%TEMP%\<runToken> 以外は消さない）
if (Test-Path -LiteralPath $Run.temp) {
    $expected = Join-Path ([IO.Path]::GetFullPath($env:TEMP).TrimEnd('\')) $Run.token
    if ([IO.Path]::GetFullPath($Run.temp).TrimEnd('\') -ne $expected) { throw 'Unexpected work directory' }
    for ($i = 0; $i -lt 10; $i++) {
        try { [IO.Directory]::Delete($Run.temp, $true); break }
        catch { if ($i -eq 9) { throw }; Start-Sleep -Milliseconds 500 }
    }
}
if ($leaks.Count) { Write-Output "[CLEANUP_ORPHAN_LEAK] killed $($leaks.Count) leaked process(es)"; exit 50 }
Write-Output 'CLEANUP-OK orphan_check=clean'
exit 0
