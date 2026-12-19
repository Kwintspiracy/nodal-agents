# measure-outer.ps1 — THROWAWAY (measure/1217-std-token, never merged).
# On the CI runner: what the machine is (UAC), then the measure of
# measure-inner.ps1 under three tokens: the runner's own (elevated), a standard
# account's, and an administrator account's limited token (a scheduled task
# with RunLevel Limited). Then, in constrained language, which reader gives a
# SID per entry. Never fails: it prints.
$ErrorActionPreference = 'Continue'
$ProgressPreference = 'SilentlyContinue'
$root = 'C:\m'
New-Item -ItemType Directory -Force -Path $root | Out-Null
Copy-Item -Path "$PSScriptRoot\measure-inner.ps1", "$PSScriptRoot\measure-clm.ps1" -Destination $root
& icacls.exe $root /grant '*S-1-5-32-545:(OI)(CI)M' | Out-Null
$node = (Get-Command node).Source
Set-Content -LiteralPath "$root\node.txt" -Value $node

'== machine'
$policies = 'HKLM:\SOFTWARE\Microsoft\Windows\CurrentVersion\Policies\System'
foreach ($name in 'EnableLUA', 'ConsentPromptBehaviorAdmin', 'FilterAdministratorToken', 'LocalAccountTokenFilterPolicy') {
  "  $name = $((Get-ItemProperty -Path $policies -Name $name -ErrorAction SilentlyContinue).$name)"
}
"  seclogon: $((Get-Service seclogon).Status), $((Get-Service seclogon).StartType)"
"  node: $node"
"  OS: $((Get-CimInstance Win32_OperatingSystem).Caption) $((Get-CimInstance Win32_OperatingSystem).Version)"

'#################### TOKEN: the runner itself'
& powershell.exe -NoProfile -ExecutionPolicy Bypass -File "$root\measure-inner.ps1" -Base "$root\w-runner"

# Two local accounts, one password generated here and never printed.
$chars = [char[]](48..57 + 65..90 + 97..122)
$pw = (-join (1..24 | ForEach-Object { $chars | Get-Random })) + 'Aa1!'
& net.exe user nodalstd $pw /add /Y | Out-Null
"  nodalstd created: exit $LASTEXITCODE"
& net.exe user nodaladm $pw /add /Y | Out-Null
"  nodaladm created: exit $LASTEXITCODE"
& net.exe localgroup Administrators nodaladm /add | Out-Null
"  nodaladm in Administrators: exit $LASTEXITCODE"

# A scheduled task with a password logs on as a batch job: give both accounts
# that logon right (a right, not a privilege: it is not in the token).
try {
  & secedit.exe /export /cfg "$root\sec.inf" /areas USER_RIGHTS | Out-Null
  $sids = foreach ($u in 'nodalstd', 'nodaladm') {
    '*' + (New-Object System.Security.Principal.NTAccount($u)).Translate([System.Security.Principal.SecurityIdentifier]).Value
  }
  $lines = Get-Content -LiteralPath "$root\sec.inf"
  $found = $false
  $lines = foreach ($l in $lines) {
    if ($l -match '^SeBatchLogonRight\s*=') { $found = $true; $l + ',' + ($sids -join ',') } else { $l }
  }
  if (-not $found) {
    $lines = foreach ($l in $lines) { $l; if ($l -eq '[Privilege Rights]') { 'SeBatchLogonRight = ' + ($sids -join ',') } }
  }
  Set-Content -LiteralPath "$root\sec2.inf" -Value $lines -Encoding Unicode
  & secedit.exe /configure /db "$root\sec.sdb" /cfg "$root\sec2.inf" /areas USER_RIGHTS | Out-Null
  "  batch logon right given: exit $LASTEXITCODE"
} catch { "  batch logon right: ERROR $($_.Exception.Message)" }

foreach ($u in 'nodalstd', 'nodaladm') {
  "#################### TOKEN: $u, scheduled task, RunLevel Limited"
  try {
    $action = New-ScheduledTaskAction -Execute 'cmd.exe' -Argument "/c powershell.exe -NoProfile -ExecutionPolicy Bypass -File $root\measure-inner.ps1 -Base $root\w-$u > $root\out-$u.txt 2>&1"
    Register-ScheduledTask -TaskName "m-$u" -Action $action -User $u -Password $pw -RunLevel Limited -Force | Out-Null
    Start-ScheduledTask -TaskName "m-$u"
    $sw = [Diagnostics.Stopwatch]::StartNew()
    Start-Sleep -Seconds 2
    while ((Get-ScheduledTask -TaskName "m-$u").State -eq 'Running' -and $sw.Elapsed.TotalMinutes -lt 12) { Start-Sleep -Seconds 2 }
    $info = Get-ScheduledTaskInfo -TaskName "m-$u"
    "  task: state $((Get-ScheduledTask -TaskName "m-$u").State), last result $($info.LastTaskResult), $([int]$sw.Elapsed.TotalSeconds) s"
    if (Test-Path -LiteralPath "$root\out-$u.txt") { Get-Content -LiteralPath "$root\out-$u.txt" } else { '  no output file' }
  } catch { "  ERROR $($_.Exception.Message)" }
}

'#################### Start-Process -Credential (nodalstd), the other way to the same token'
try {
  $cred = New-Object System.Management.Automation.PSCredential('nodalstd', (ConvertTo-SecureString $pw -AsPlainText -Force))
  Start-Process -FilePath powershell.exe -Credential $cred -WorkingDirectory $root -Wait `
    -ArgumentList '-NoProfile', '-Command', "whoami /groups /fo csv /nh | Select-String 'S-1-16-|S-1-5-32-544'; whoami /priv /fo csv /nh" `
    -RedirectStandardOutput "$root\sp.txt" -RedirectStandardError "$root\sp-err.txt"
  Get-Content -LiteralPath "$root\sp.txt", "$root\sp-err.txt"
} catch { "  ERROR $($_.Exception.Message)" }

'#################### constrained language (the machine setting, as the constrained-language job)'
& reg.exe add 'HKLM\SYSTEM\CurrentControlSet\Control\Session Manager\Environment' /v __PSLockdownPolicy /t REG_SZ /d 4 /f | Out-Null
& powershell.exe -NoProfile -ExecutionPolicy Bypass -File "$root\measure-clm.ps1" -Folder "$root\w-runner\C"
& reg.exe delete 'HKLM\SYSTEM\CurrentControlSet\Control\Session Manager\Environment' /v __PSLockdownPolicy /f | Out-Null
"  constrained language taken out: exit $LASTEXITCODE"
'== end'
exit 0
