#requires -Version 5.1
# Drive のホスト（Invoke-WatchdogProcess.ps1 の配下で動く）。
# ego-browser CLI は出力をファイルへリダイレクトすると終了までため込むため、そのままではウォッチドッグの
# Stall 判定（ログ無更新）が長い Live で誤発火する。drive.mjs が逐次追記する進捗ファイルをここで読み、
# 1 行ずつ標準出力へ流して心拍にする。ego-browser の終了コードをそのまま返す。
param(
    [Parameter(Mandatory = $true)][string]$EgoPath,
    [Parameter(Mandatory = $true)][string]$EntryUrl,
    [Parameter(Mandatory = $true)][string]$ProgressFile
)
$ErrorActionPreference = 'Stop'
[Console]::OutputEncoding = [Text.UTF8Encoding]::new($false)
$psi = [Diagnostics.ProcessStartInfo]::new()
$psi.FileName = $EgoPath
$psi.Arguments = "nodejs -e `"await import('$EntryUrl')`""
$psi.UseShellExecute = $false
$psi.CreateNoWindow = $true
$psi.RedirectStandardOutput = $true
$psi.RedirectStandardError = $true
$psi.StandardOutputEncoding = [Text.Encoding]::UTF8
$psi.StandardErrorEncoding = [Text.Encoding]::UTF8
$ego = [Diagnostics.Process]::Start($psi)
$stdout = $ego.StandardOutput.ReadToEndAsync()
$stderr = $ego.StandardError.ReadToEndAsync()
$offset = 0L
$pump = {
    if (!(Test-Path -LiteralPath $ProgressFile)) { return }
    $fs = [IO.File]::Open($ProgressFile, 'Open', 'Read', 'ReadWrite')
    try {
        if ($fs.Length -le $script:offset) { return }
        [void]$fs.Seek($script:offset, 'Begin')
        $buffer = New-Object byte[] ($fs.Length - $script:offset)
        $read = $fs.Read($buffer, 0, $buffer.Length)
        $text = [Text.Encoding]::UTF8.GetString($buffer, 0, $read)
        $cut = $text.LastIndexOf("`n")
        if ($cut -lt 0) { return }
        $script:offset += [Text.Encoding]::UTF8.GetByteCount($text.Substring(0, $cut + 1))
        foreach ($line in $text.Substring(0, $cut).Split("`n")) { [Console]::Out.WriteLine($line.TrimEnd("`r")) }
        [Console]::Out.Flush()
    } finally { $fs.Dispose() }
}
while (!$ego.WaitForExit(500)) { & $pump }
& $pump
$ego.WaitForExit()
# ego-browser 自身の出力（進捗と重複する console.log と終了メッセージ）は接頭辞を付けて最後に残す
foreach ($pair in @(@('ego-out', $stdout.Result), @('ego-err', $stderr.Result))) {
    foreach ($line in ([string]$pair[1]).Split("`n")) { if ($line.Trim()) { [Console]::Out.WriteLine("$($pair[0])| " + $line.TrimEnd("`r")) } }
}
[Console]::Out.Flush()
exit $ego.ExitCode
