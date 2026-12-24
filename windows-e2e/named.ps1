# Runs the whole end-to-end check as a real account of this computer whose name has other letters. Plain ASCII: the name comes in E2E_NAME.
param($node, $tgz, $earlier, $bin, $native, $python, $scripts)
$ErrorActionPreference = 'Stop'; $name = $env:E2E_NAME; $users = '*S-1-5-32-545'
$password = 'Aa1!' + [guid]::NewGuid().ToString('N'); $secure = ConvertTo-SecureString $password -AsPlainText -Force
New-LocalUser -Name $name -Password $secure | Out-Null; Add-LocalGroupMember -SID 'S-1-5-32-545' -Member $name -ErrorAction SilentlyContinue
$who = New-Object Management.Automation.PSCredential((".\" + $name), $secure)
$place = Join-Path $env:PUBLIC 'e2e-named'; New-Item -ItemType Directory -Force $place | Out-Null; icacls $place /grant ($users + ':(OI)(CI)M') | Out-Null
Copy-Item -LiteralPath $tgz -Destination (Join-Path $place 'new.tgz'); Copy-Item -LiteralPath $earlier -Destination (Join-Path $place 'old.tgz'); Copy-Item -LiteralPath $scripts -Destination (Join-Path $place 'scripts') -Recurse
foreach ($folder in @((Split-Path $node), $bin, (Split-Path $python))) { icacls $folder /grant ($users + ':(OI)(CI)RX') /T /Q /C | Out-Null }
$child = @'
param($node, $bin, $native, $python)
$place = Split-Path $PSCommandPath
$env:USERPROFILE = [Environment]::GetFolderPath('UserProfile'); $env:PROBE_REAL_HOME = '1'; $env:TEMP = Join-Path $env:USERPROFILE 'AppData\Local\Temp'; $env:TMP = $env:TEMP
$p = Start-Process -FilePath $node -ArgumentList '--no-warnings', "$place\scripts\run.mjs", "$place\new.tgz", "$place\old.tgz", $bin, $native, $python -WorkingDirectory $env:USERPROFILE -NoNewWindow -PassThru -RedirectStandardOutput "$place\out.txt" -RedirectStandardError "$place\err.txt"
$null = $p.Handle; $p.WaitForExit(); Set-Content -LiteralPath "$place\code.txt" -Value $p.ExitCode -Encoding ASCII
'@
Set-Content -LiteralPath (Join-Path $place 'child.ps1') -Value $child -Encoding ASCII
$p = Start-Process -FilePath "$env:SystemRoot\System32\WindowsPowerShell\v1.0\powershell.exe" -Credential $who -LoadUserProfile -WorkingDirectory $place -PassThru -WindowStyle Hidden -ArgumentList '-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', (Join-Path $place 'child.ps1'), $node, $bin, $native, $python
$ended = $p.WaitForExit(45 * 60000); $code = Join-Path $place 'code.txt'
[Console]::OutputEncoding = [Text.Encoding]::UTF8
foreach ($file in 'out.txt', 'err.txt') { $path = Join-Path $place $file; if (Test-Path -LiteralPath $path) { [IO.File]::ReadAllText($path, [Text.Encoding]::UTF8) } }
if (-not $ended) { 'NAMED did not end'; exit 1 }
if (-not (Test-Path -LiteralPath $code)) { "NAMED no result, exit $($p.ExitCode)"; exit 1 }
exit [int](Get-Content -LiteralPath $code)
