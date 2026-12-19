# measure3.ps1 — THROWAWAY (measure/1217-secret-list, never merged).
# Measure 3 of #1217: a secret file carrying its own list, set by an ordinary
# account, in a folder that carries an entry SET on it letting a local group
# read (the shape measured on a real installation). A second ordinary account,
# member of that group, reads meanwhile. Printed; never fails. Every program
# started as an account has a time bound and is stopped, tree included, past it.
#
#   H  the second account holds a handle opened before the list is set
#   X  the file created with share mode 0, its list set while held
#   R  a rename over an existing file, a hard link: do they keep the list
#   I  an existing file corrected in place (the two calls; /reset first)
#   S  Get-Acl of a protected file passed to Set-Acl, full and constrained
#   C  the cost of a secret write, against the same write without a list
#   L  the time a -Credential start takes
$ErrorActionPreference = 'Continue'
$ProgressPreference = 'SilentlyContinue'
$ws = $env:GITHUB_WORKSPACE
$node = (Get-Command node).Source
$m3 = Join-Path $ws 'scripts\measure\m3.mjs'
$root = 'C:\m3'
$sync = Join-Path $root 'sync'
$hm = Join-Path $root 'home'

function Sddl($p) {
  try { (Get-Acl -LiteralPath $p -ErrorAction Stop).Sddl } catch { "ERROR $($_.Exception.Message)" }
}
function Show($p) { "  SDDL $(Split-Path $p -Leaf): $(Sddl $p)" }
function Content($p) {
  try { "  content of $(Split-Path $p -Leaf) (read by the runner): $(Get-Content -LiteralPath $p -Raw -ErrorAction Stop)" } catch { "  content of ${p}: ERROR $($_.Exception.Message)" }
}

New-Item -ItemType Directory -Force -Path $root, $sync | Out-Null
& icacls.exe $sync /grant '*S-1-5-32-545:(OI)(CI)M' | Out-Null

$chars = [char[]](48..57 + 65..90 + 97..122)
$creds = @{}
foreach ($name in @('nodalstd', 'nodalother')) {
  $pw = (-join (1..24 | ForEach-Object { $chars | Get-Random })) + 'Aa1!'
  & net.exe user $name $pw /add /Y | Out-Null
  "  $name created: exit $LASTEXITCODE"
  $creds[$name] = New-Object System.Management.Automation.PSCredential($name, (ConvertTo-SecureString $pw -AsPlainText -Force))
}
& net.exe localgroup nodalreaders /add | Out-Null
"  group nodalreaders created: exit $LASTEXITCODE"
& net.exe localgroup nodalreaders nodalother /add | Out-Null
"  nodalother added to it: exit $LASTEXITCODE"
$grp = (New-Object System.Security.Principal.NTAccount('nodalreaders')).Translate([System.Security.Principal.SecurityIdentifier]).Value
"  group SID: $grp"

# The folder: owned by nodalstd, its own list (nodalstd, SYSTEM,
# Administrators full control) and a read entry SET on it for the group,
# handed down to what it holds.
New-Item -ItemType Directory -Force -Path $hm | Out-Null
& icacls.exe $hm /setowner nodalstd | Out-Null
& icacls.exe $hm /grant:r 'nodalstd:(OI)(CI)F' '*S-1-5-18:(OI)(CI)F' '*S-1-5-32-544:(OI)(CI)F' "*${grp}:(OI)(CI)RX" | Out-Null
& icacls.exe $hm /inheritance:r | Out-Null
Show $hm

$n = 0
# Run, as $who, bounded; print what it wrote and how long it took.
function RunAs([string]$who, [string]$file, [string[]]$argList, [int]$seconds = 120) {
  $script:n += 1
  $out = Join-Path $root "out-$script:n.txt"
  $err = "$out.err"
  $sw = [Diagnostics.Stopwatch]::StartNew()
  try {
    $p = Start-Process -FilePath $file -ArgumentList $argList -Credential $creds[$who] -LoadUserProfile -WorkingDirectory $root `
      -RedirectStandardOutput $out -RedirectStandardError $err -PassThru -ErrorAction Stop
    if (-not $p.WaitForExit($seconds * 1000)) {
      & taskkill.exe /T /F /PID $p.Id | Out-Null
      "  ($who) STOPPED after $seconds s (bound)"
    }
  } catch { "  ($who) ERROR $($_.Exception.Message)" }
  foreach ($f in @($out, $err)) { if (Test-Path -LiteralPath $f) { Get-Content -LiteralPath $f | ForEach-Object { "  ($who) $_" } } }
  "  ($who) took $([int]$sw.Elapsed.TotalMilliseconds) ms"
}
function M3([string]$who, [string[]]$m3args, [int]$seconds = 120) {
  RunAs $who $node (@($m3) + ($m3args | ForEach-Object { '"' + $_ + '"' })) $seconds
}
# Start, as $who, in the background; Finish waits (bounded) and prints.
function StartAs([string]$who, [string[]]$m3args) {
  $script:n += 1
  $out = Join-Path $root "out-$script:n.txt"
  $p = Start-Process -FilePath $node -ArgumentList (@($m3) + ($m3args | ForEach-Object { '"' + $_ + '"' })) -Credential $creds[$who] `
    -LoadUserProfile -WorkingDirectory $root -RedirectStandardOutput $out -RedirectStandardError "$out.err" -PassThru
  return @{ p = $p; out = $out; who = $who }
}
function Finish($bg, [int]$seconds = 120) {
  if (-not $bg.p.WaitForExit($seconds * 1000)) {
    & taskkill.exe /T /F /PID $bg.p.Id | Out-Null
    "  ($($bg.who)) STOPPED after $seconds s (bound)"
  }
  foreach ($f in @($bg.out, "$($bg.out).err")) { if (Test-Path -LiteralPath $f) { Get-Content -LiteralPath $f | ForEach-Object { "  ($($bg.who)) $_" } } }
}
function WaitMarker([string]$name, [int]$seconds = 120) {
  $end = (Get-Date).AddSeconds($seconds)
  while ((Get-Date) -lt $end) { if (Test-Path -LiteralPath (Join-Path $sync $name)) { return $true }; Start-Sleep -Milliseconds 100 }
  Write-Host "  marker $name did not appear within $seconds s"
  return $false
}

'#################### L  first starts (profile creation included), then three more'
M3 'nodalstd' @('whoami')
M3 'nodalother' @('whoami')
foreach ($i in 1..3) { RunAs 'nodalother' 'cmd.exe' @('/c', 'exit 0') 60 }

'#################### H  the second account holds a handle opened before the list is set'
$h = Join-Path $hm 'h.tmp'
M3 'nodalstd' @('wide', $h, '')
Show $h
$bg = StartAs 'nodalother' @('hold', $h, $sync)
$null = WaitMarker 'h-opened'
M3 'nodalstd' @('protect', $h)
M3 'nodalstd' @('write', $h, 'SECRET-H')
Show $h
New-Item -ItemType File -Path (Join-Path $sync 'h-go') | Out-Null
Finish $bg

'#################### X  created with share mode 0, its list set while held'
$x = Join-Path $hm 'x.tmp'
$bg = StartAs 'nodalstd' @('exclusive', $x, $sync)
$null = WaitMarker 'x-created'
"  while held, the runner's Get-Acl:"
Show $x
"  while held, the second account:"
M3 'nodalother' @('try', $x)
New-Item -ItemType File -Path (Join-Path $sync 'x-go') | Out-Null
Finish $bg
Show $x
M3 'nodalother' @('try', $x)
Content $x

'#################### R  a rename over an existing file, and a hard link'
$cfg = Join-Path $hm 'config.json'
M3 'nodalstd' @('wide', $cfg, 'OLD')
Show $cfg
M3 'nodalstd' @('rename', (Join-Path $hm 'r.tmp'), $cfg, (Join-Path $hm 'config-link.json'))
Show $cfg
Show (Join-Path $hm 'config-link.json')
M3 'nodalother' @('try', $cfg, (Join-Path $hm 'config-link.json'))

'#################### I  existing files corrected in place'
$iInh = Join-Path $hm 'i-inh.json'; $iSet = Join-Path $hm 'i-set.json'; $iReset = Join-Path $hm 'i-reset.json'
M3 'nodalstd' @('wide', $iInh, 'INPLACE-INH')
M3 'nodalstd' @('wide', $iSet, 'INPLACE-SET')
M3 'nodalstd' @('wide', $iReset, 'INPLACE-RESET')
& icacls.exe $iSet /grant "*${grp}:R" | Out-Null
& icacls.exe $iReset /grant "*${grp}:R" | Out-Null
foreach ($f in @($iInh, $iSet, $iReset)) { Show $f }
M3 'nodalother' @('try', $iInh, $iSet, $iReset)
"  -- the two calls on the inherited-only file, and on a file with a set entry"
M3 'nodalstd' @('inplace', $iInh)
M3 'nodalstd' @('inplace', $iSet)
"  -- /reset first, then the two calls"
M3 'nodalstd' @('inplace', $iReset, 'reset')
foreach ($f in @($iInh, $iSet, $iReset)) { Show $f; Content $f }
M3 'nodalother' @('try', $iInh, $iSet, $iReset)

'#################### S  Get-Acl of a protected file passed to Set-Acl'
$tpl = Join-Path $hm 'template.acl'
M3 'nodalstd' @('wide', $tpl, '')
M3 'nodalstd' @('protect', $tpl)
Show $tpl
$setacl = Join-Path $sync 'setacl.ps1'
@'
$a = Get-Acl -LiteralPath $args[0]
"  language: $($ExecutionContext.SessionState.LanguageMode)"
foreach ($t in $args[1..($args.Count - 1)]) {
  try { Set-Acl -LiteralPath $t -AclObject $a -ErrorAction Stop; "  Set-Acl $t : done" }
  catch { "  Set-Acl $t : FAILED $($_.Exception.Message)" }
}
'@ | Set-Content -LiteralPath $setacl -Encoding ASCII
foreach ($mode in @('full', 'constrained')) {
  "  ---- $mode language"
  $tInh = Join-Path $hm "s-$mode-inh.json"; $tSet = Join-Path $hm "s-$mode-set.json"; $tAdm = Join-Path $hm "s-$mode-adminowned.json"
  M3 'nodalstd' @('wide', $tInh, "S-$mode-INH")
  M3 'nodalstd' @('wide', $tSet, "S-$mode-SET")
  & icacls.exe $tSet /grant "*${grp}:R" | Out-Null
  Set-Content -LiteralPath $tAdm -Value "S-$mode-ADM" -NoNewline
  foreach ($f in @($tInh, $tSet, $tAdm)) { Show $f }
  if ($mode -eq 'constrained') {
    & reg.exe add 'HKLM\SYSTEM\CurrentControlSet\Control\Session Manager\Environment' /v __PSLockdownPolicy /t REG_SZ /d 4 /f | Out-Null
    "  constrained language set: exit $LASTEXITCODE"
  }
  RunAs 'nodalstd' 'powershell.exe' @('-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', $setacl, $tpl, $tInh, $tSet, $tAdm)
  if ($mode -eq 'constrained') {
    & reg.exe delete 'HKLM\SYSTEM\CurrentControlSet\Control\Session Manager\Environment' /v __PSLockdownPolicy /f | Out-Null
    "  constrained language taken out: exit $LASTEXITCODE"
  }
  foreach ($f in @($tInh, $tSet, $tAdm)) { Show $f; Content $f }
  M3 'nodalother' @('try', $tInh, $tSet, $tAdm)
}

'#################### C  the cost of a secret write (20 each)'
$costDir = Join-Path $hm 'cost'
New-Item -ItemType Directory -Force -Path $costDir | Out-Null
M3 'nodalstd' @('cost', $costDir, '20') 300
Show (Join-Path $costDir 'full.json')
Show (Join-Path $costDir 'plain.json')
M3 'nodalother' @('try', (Join-Path $costDir 'full.json'), (Join-Path $costDir 'plain.json'))

'#################### the end'
& net.exe user nodalstd /delete | Out-Null
& net.exe user nodalother /delete | Out-Null
& net.exe localgroup nodalreaders /delete | Out-Null
'  accounts and group removed'
