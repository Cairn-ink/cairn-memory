# Tries Codex with Cairn on a real Windows 11, in an account of its own that is made for this and removed afterwards.
# try.ps1            asks once, makes the account cairn-try, runs, removes everything, and writes result.txt beside this file
# try.ps1 -Remove    only removes what an interrupted try has left
# It signs in nowhere, installs nothing, and reads nothing of the person who starts it. Model and memory service are stand-ins on this computer.
param([switch]$Remove, [switch]$Yes)
$ErrorActionPreference = 'Stop'; $name = 'cairn-try'; $mark = 'Cairn: temporary, can be removed'; $place = Join-Path $env:SystemDrive 'cairn-try'; $kit = $PSScriptRoot
# Started from PowerShell 7, this one would look for its modules in the wrong folders.
$env:PSModulePath = "$env:ProgramFiles\WindowsPowerShell\Modules;$env:SystemRoot\System32\WindowsPowerShell\v1.0\Modules"
function Say($zh) { Write-Host $zh }
$me = New-Object Security.Principal.WindowsPrincipal([Security.Principal.WindowsIdentity]::GetCurrent())
if (-not $me.IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)) { Say '請用「以系統管理員身分執行」打開 PowerShell，再貼一次同一行。現在什麼都沒有做。'; exit 2 }

# Only what this file made itself: the account with this name and this description, and the folder with this mark.
function Remove-All {
  $left = @(); $user = Get-LocalUser -Name $name -ErrorAction SilentlyContinue
  if ($user -and $user.Description -ne $mark) { Say "有一個叫 $name 的帳號不是這支程式開的，沒有動它。"; return $false }
  if ($user) {
    $sid = $user.SID.Value
    foreach ($round in 1..10) {
      $own = @(Get-Process -IncludeUserName -ErrorAction SilentlyContinue | Where-Object { $_.UserName -eq "$env:COMPUTERNAME\$name" }); if (-not $own.Count) { break }
      $own | ForEach-Object { Stop-Process -Id $_.Id -Force -ErrorAction SilentlyContinue }; Start-Sleep -Milliseconds 700
    }
    $profileOf = Get-CimInstance Win32_UserProfile | Where-Object { $_.SID -eq $sid }
    foreach ($round in 1..10) { if (-not $profileOf) { break }; try { $profileOf | Remove-CimInstance -ErrorAction Stop; $profileOf = $null } catch { Start-Sleep -Seconds 2 } }
    Remove-LocalUser -SID $user.SID
    if (Get-CimInstance Win32_UserProfile | Where-Object { $_.SID -eq $sid }) { $left += '帳號的資料夾' }
  }
  if (Get-LocalUser -Name $name -ErrorAction SilentlyContinue) { $left += "帳號 $name" }
  if (Test-Path -LiteralPath $place) {
    if (-not (Test-Path -LiteralPath (Join-Path $place 'cairn-try.txt'))) { Say "$place 不是這支程式建的，沒有動它。"; return $false }
    foreach ($round in 1..10) { try { Remove-Item -LiteralPath $place -Recurse -Force; break } catch { Start-Sleep -Seconds 1 } }
    if (Test-Path -LiteralPath $place) { $left += $place }
  }
  if ($left.Count) { Say ('還沒刪掉：' + ($left -join '、') + '。重開機以後再跑一次，後面加上 -Remove。'); return $false }
  Say '都刪掉了：暫時的帳號、它的資料夾、複製過去的檔案。'; return $true
}
if ($Remove) { if (Remove-All) { exit 0 } else { exit 1 } }

Say ''
Say '這會做三件事：'
Say "  1. 開一個暫時的 Windows 帳號（$name），密碼隨機，不會顯示。"
Say '  2. 用那個帳號試裝 Cairn、跑 Codex。AI 和記憶服務都是假的，不上網，不登入任何東西。'
Say '  3. 跑完把帳號和檔案整個刪掉。'
Say '你自己的檔案、Codex 和 Cairn 都不會動到。大約 10 分鐘，可以繼續用電腦，請不要關機或登出。'
if (-not $Yes) { if ((Read-Host '開始嗎？(y/N)') -notmatch '^(y|yes)$') { Say '沒有做任何事。'; exit 0 } }
if ((Get-LocalUser -Name $name -ErrorAction SilentlyContinue) -or (Test-Path -LiteralPath $place)) { Say '先清掉上一次沒跑完的。'; if (-not (Remove-All)) { exit 1 } }
$code = 1; $result = Join-Path $kit 'result.txt'; $users = '*S-1-5-32-545'
try {
  New-Item -ItemType Directory -Path $place | Out-Null; Set-Content -LiteralPath (Join-Path $place 'cairn-try.txt') -Value $mark -Encoding ASCII
  Say '複製檔案…'
  foreach ($part in 'node', 'npm', 'python', 'scripts', 'new.tgz', 'old.tgz') { Copy-Item -LiteralPath (Join-Path $kit $part) -Destination $place -Recurse }
  New-Item -ItemType Directory -Path (Join-Path $place 'out') | Out-Null
  $password = 'Aa1!' + [guid]::NewGuid().ToString('N'); $secure = ConvertTo-SecureString $password -AsPlainText -Force; $password = $null
  $user = New-LocalUser -Name $name -Password $secure -Description $mark -AccountNeverExpires; Add-LocalGroupMember -SID 'S-1-5-32-545' -Member $user -ErrorAction SilentlyContinue
  icacls $place /inheritance:r /grant '*S-1-5-32-544:(OI)(CI)F' '*S-1-5-18:(OI)(CI)F' ('*' + $user.SID.Value + ':(OI)(CI)RX') /Q | Out-Null
  icacls (Join-Path $place 'out') /grant ('*' + $user.SID.Value + ':(OI)(CI)M') /Q | Out-Null
  $who = New-Object Management.Automation.PSCredential((".\" + $name), $secure)
  $child = @'
$place = Split-Path $PSCommandPath; $out = Join-Path $place 'out'
$env:USERPROFILE = [Environment]::GetFolderPath('UserProfile'); $env:PROBE_REAL_HOME = '1'; $env:PROBE_GATE = '1'; $env:PROBE_TIME = $null; $env:TEMP = Join-Path $env:USERPROFILE 'AppData\Local\Temp'; $env:TMP = $env:TEMP
$native = (Get-ChildItem -LiteralPath "$place\npm" -Recurse -Filter codex.exe | Select-Object -First 1).FullName
$p = Start-Process -FilePath "$place\node\node.exe" -ArgumentList '--no-warnings', "$place\scripts\run.mjs", "$place\new.tgz", "$place\old.tgz", "$place\npm", $native, "$place\python\python.exe" -WorkingDirectory $env:USERPROFILE -NoNewWindow -PassThru -RedirectStandardOutput "$out\out.txt" -RedirectStandardError "$out\err.txt"
$null = $p.Handle; $p.WaitForExit(); Set-Content -LiteralPath "$out\code.txt" -Value $p.ExitCode -Encoding ASCII
'@
  Set-Content -LiteralPath (Join-Path $place 'child.ps1') -Value $child -Encoding ASCII
  $shell = "$env:SystemRoot\System32\WindowsPowerShell\v1.0\powershell.exe"
  $p = Start-Process -FilePath $shell -Credential $who -LoadUserProfile -WorkingDirectory $place -PassThru -WindowStyle Hidden -ArgumentList '-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', "$place\child.ps1"
  $null = $p.Handle; $began = Get-Date; $shown = 0; $log = Join-Path $place 'out\out.txt'
  while (-not $p.WaitForExit(5000)) {
    $lines = @(); try { $stream = [IO.File]::Open($log, 'Open', 'Read', 'ReadWrite'); $reader = New-Object IO.StreamReader($stream, [Text.Encoding]::UTF8); $lines = @($reader.ReadToEnd() -split "`n" | Where-Object { $_ -match '^CASE (ok|DIFF)' }); $reader.Dispose() } catch { }
    if ($lines.Count -gt $shown) { $shown = $lines.Count; Say ("  跑了 {0} 分鐘，試完 {1} 項" -f [int]((Get-Date) - $began).TotalMinutes, $shown) }
    if (((Get-Date) - $began).TotalMinutes -gt 40) { Say '超過 40 分鐘，先停下來。'; break }
  }
  $system = Get-CimInstance Win32_OperatingSystem; $guard = try { (Get-MpComputerStatus -ErrorAction Stop).RealTimeProtectionEnabled } catch { 'unknown' }
  $about = "SYSTEM $($system.Caption) $($system.Version) $env:PROCESSOR_ARCHITECTURE | language $((Get-Culture).Name) | letters $([Text.Encoding]::Default.CodePage) $((Get-ItemProperty 'HKLM:\SYSTEM\CurrentControlSet\Control\Nls\CodePage').OEMCP) | Defender $guard | PowerShell 7 $(Test-Path "$env:ProgramFiles\PowerShell\7\pwsh.exe") | minutes $([int]((Get-Date) - $began).TotalMinutes)"
  $text = $about; foreach ($file in 'out.txt', 'err.txt') { $path = Join-Path $place "out\$file"; if (Test-Path -LiteralPath $path) { $text += "`n" + [IO.File]::ReadAllText($path, [Text.Encoding]::UTF8) } }
  try { [IO.File]::WriteAllText($result, $text, (New-Object Text.UTF8Encoding($false))) } catch { $result = Join-Path ([Environment]::GetFolderPath('Desktop')) 'cairn-try-result.txt'; [IO.File]::WriteAllText($result, $text, (New-Object Text.UTF8Encoding($false))) }
  $ended = Join-Path $place 'out\code.txt'; if (Test-Path -LiteralPath $ended) { $code = [int](Get-Content -LiteralPath $ended) }
  $right = ([regex]::Matches($text, '(?m)^CASE ok')).Count; $wrong = ([regex]::Matches($text, '(?m)^CASE DIFF')).Count
  Say ''; if ($code -eq 0) { Say "結果：$right 項都對。" } else { Say "結果：$right 項對，$wrong 項不對，或是沒有跑完。" }; Say "寫在 $result"
} catch { Say ('中間停下來了：' + $_.Exception.Message) }
finally { Say '刪除暫時的帳號和檔案…'; if (-not (Remove-All)) { $code = 1 } }
exit $code
