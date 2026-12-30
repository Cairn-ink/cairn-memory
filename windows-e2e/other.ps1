# Makes a second account without administrator rights and lets it read one private file, and as a control one file that everybody may read.
param($private, $unused)
$ErrorActionPreference = 'Stop'
$password = 'Aa1!' + [guid]::NewGuid().ToString('N'); $secure = ConvertTo-SecureString $password -AsPlainText -Force
New-LocalUser -Name 'e2e-other' -Password $secure | Out-Null; Add-LocalGroupMember -SID 'S-1-5-32-545' -Member 'e2e-other' -ErrorAction SilentlyContinue
$who = New-Object Management.Automation.PSCredential('.\e2e-other', $secure)
$shared = Join-Path $env:PUBLIC 'e2e-everybody.txt'; Set-Content -LiteralPath $shared -Value 'synthetic' -Encoding ASCII
function Look($name, $path) {
  # The path goes through a script in the shared folder: names can have quotes.
  $script = Join-Path $env:PUBLIC ("e2e-$name.ps1"); $said = Join-Path $env:PUBLIC ("e2e-$name-said"); New-Item -ItemType Directory -Force $said | Out-Null
  icacls $said /grant '*S-1-5-32-545:(OI)(CI)M' | Out-Null
  $quoted = "'" + $path.Replace("'", "''") + "'"; $answer = "'" + (Join-Path $said 'answer.txt') + "'"
  Set-Content -LiteralPath $script -Encoding UTF8 -Value "try { [void][IO.File]::ReadAllBytes($quoted); 'read' | Set-Content $answer } catch { ('refused ' + `$_.Exception.InnerException.GetType().Name) | Set-Content $answer }"
  $p = Start-Process -FilePath "$env:SystemRoot\System32\WindowsPowerShell\v1.0\powershell.exe" -Credential $who -WorkingDirectory $env:PUBLIC -ArgumentList '-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', $script -PassThru -WindowStyle Hidden
  $p.WaitForExit(60000) | Out-Null
  $file = Join-Path $said 'answer.txt'; if (Test-Path -LiteralPath $file) { "${name}: " + (Get-Content -LiteralPath $file) } else { "${name}: no answer, exit $($p.ExitCode)" }
}
Look 'control' $shared
Look 'private' $private
"this account reads it: " + [bool][IO.File]::ReadAllBytes($private).Length
Remove-LocalUser -Name 'e2e-other'
