# measure-inner.ps1 — THROWAWAY (measure/1217-std-token, never merged).
# Run under one token (the runner's, a standard account's, an administrator's
# limited one): prints what that token is, then what icacls and the readers do
# with it. Never fails: every section prints its errors and goes on.
param([string]$Base, [string]$NodeExe = '')

$ErrorActionPreference = 'Continue'
if ($NodeExe -eq '' -and (Test-Path -LiteralPath (Join-Path $PSScriptRoot 'node.txt'))) {
  $NodeExe = (Get-Content -LiteralPath (Join-Path $PSScriptRoot 'node.txt') -Raw).Trim()
}
$ProgressPreference = 'SilentlyContinue'
$icacls = Join-Path $env:SystemRoot 'System32\icacls.exe'

function Sddl([string]$p) {
  try { (Get-Acl -LiteralPath $p).Sddl } catch { "READ-ERROR: $($_.Exception.Message)" }
}
function Dacl([string]$p) {
  $s = Sddl $p
  if ($s -match '(D:[A-Z_]*(\([^)]*\))*)') { $Matches[1] } else { $s }
}
function Ic {
  $out = & $icacls @args 2>&1
  $code = $LASTEXITCODE
  "  icacls $($args -join ' ') -> exit $code : $((($out | Out-String).Trim()) -replace '\s+', ' ')"
}
function Section([string]$name, [scriptblock]$body) {
  "== $name"
  try { & $body } catch { "  SECTION ERROR: $($_.Exception.Message)" }
}
function Rules([string]$p) {
  "  [GetAccessRules/SecurityIdentifier]"
  try {
    (Get-Acl -LiteralPath $p).GetAccessRules($true, $true, [System.Security.Principal.SecurityIdentifier]) |
      ForEach-Object { "    $($_.IdentityReference.Value) $($_.AccessControlType) inherited=$($_.IsInherited) $($_.FileSystemRights) $($_.InheritanceFlags)/$($_.PropagationFlags)" }
  } catch { "    ERROR: $($_.Exception.Message)" }
  "  [Win32_LogicalFileSecuritySetting.GetSecurityDescriptor]"
  try {
    $setting = Get-CimInstance -ClassName Win32_LogicalFileSecuritySetting -Filter ("Path='" + ($p -replace '\\', '\\') + "'")
    $sd = Invoke-CimMethod -InputObject $setting -MethodName GetSecurityDescriptor
    "    return=$($sd.ReturnValue)"
    foreach ($ace in $sd.Descriptor.DACL) { "    $($ace.Trustee.SIDString) type=$($ace.AceType) flags=$($ace.AceFlags) mask=$($ace.AccessMask)" }
  } catch { "    ERROR: $($_.Exception.Message)" }
}

Section 'token' {
  "  language: $($ExecutionContext.SessionState.LanguageMode); PowerShell $($PSVersionTable.PSVersion)"
  "  user: $(whoami /user /fo csv /nh)"
  "  groups (Administrators, integrity):"
  whoami /groups /fo csv /nh | Where-Object { $_ -match 'S-1-5-32-544|S-1-16-' } | ForEach-Object { "    $_" }
  "  privileges:"
  whoami /priv /fo csv /nh | ForEach-Object { "    $_" }
}
$me = ((whoami /user /fo csv /nh) -split '","')[1].Trim('"')
New-Item -ItemType Directory -Force -Path $Base | Out-Null
"  base $Base : $(Dacl $Base)"

Section 'A. icacls /restore of the private list, on a new folder' {
  $a = Join-Path $Base 'A'
  New-Item -ItemType Directory -Path $a | Out-Null
  $list = Join-Path $Base 'a-list.txt'
  Set-Content -LiteralPath $list -Value @('.', "D:PAI(A;OICI;FA;;;$me)(A;OICI;FA;;;SY)(A;OICI;FA;;;BA)") -Encoding Unicode
  Ic $a '/restore' $list
  "  after: $(Dacl $a)"
}

Section 'B. every kind of entry, then the three steps (each its own call)' {
  $p = Join-Path $Base 'P'
  New-Item -ItemType Directory -Path $p | Out-Null
  Ic $p '/grant' '*S-1-5-32-545:(OI)(CI)M'
  $b = Join-Path $p 'B'
  New-Item -ItemType Directory -Path $b | Out-Null
  Ic $b '/grant' '*S-1-5-11:(OI)(CI)R'
  Ic $b '/deny' '*S-1-5-32-546:(OI)(CI)R'
  Ic $b '/grant' '*S-1-3-0:(OI)(CI)(IO)F'
  Ic $b '/grant' "*${me}:(R)"
  Ic $b '/grant' '*S-1-5-21-1-2-3-4242:(R)'
  Ic $b '/grant' '*S-1-5-32-545:(R)'
  "  before: $(Dacl $b)"
  Rules $b
  "  -- step 1: the three set"
  Ic $b '/grant:r' "*${me}:(OI)(CI)F" '*S-1-5-18:(OI)(CI)F' '*S-1-5-32-544:(OI)(CI)F'
  "  after 1: $(Dacl $b)"
  "  -- step 2: the explicit allows of the not-admitted, by SID"
  Ic $b '/remove:g' '*S-1-5-11' '*S-1-5-21-1-2-3-4242' '*S-1-5-32-545'
  "  after 2: $(Dacl $b)"
  "  -- step 3: inheritance cut"
  Ic $b '/inheritance:r'
  "  after 3: $(Dacl $b)"
  Rules $b
}

Section 'B2. /remove:g by an SDDL alias (*AU, *BU), on a twin' {
  $b2 = Join-Path $Base 'B2'
  New-Item -ItemType Directory -Path $b2 | Out-Null
  Ic $b2 '/grant' '*S-1-5-11:(OI)(CI)R' '*S-1-5-32-545:(OI)(CI)R'
  "  before: $(Dacl $b2)"
  Ic $b2 '/remove:g' '*AU' '*BU'
  "  after: $(Dacl $b2)"
}

Section 'C. OWNER RIGHTS (full control) on a folder' {
  $c = Join-Path $Base 'C'
  New-Item -ItemType Directory -Path $c | Out-Null
  Ic $c '/grant' '*S-1-3-4:(OI)(CI)F' '*S-1-5-32-545:(OI)(CI)R'
  "  before: $(Dacl $c)"
  Rules $c
}

Section 'D. a deny on the account itself' {
  $d = Join-Path $Base 'D'
  New-Item -ItemType Directory -Path $d | Out-Null
  Ic $d '/deny' "*${me}:(OI)(CI)(W)"
  "  after: $(Dacl $d)"
  try { Set-Content -LiteralPath (Join-Path $d 'x.txt') -Value 'x'; '  write inside: ok' } catch { "  write inside: $($_.Exception.Message)" }
}

Section 'E. /reset of a secret file in a private folder' {
  $e = Join-Path $Base 'E'
  New-Item -ItemType Directory -Path $e | Out-Null
  Ic $e '/inheritance:r' '/grant:r' "*${me}:(OI)(CI)F" '*S-1-5-18:(OI)(CI)F' '*S-1-5-32-544:(OI)(CI)F'
  $f = Join-Path $e 'config.json'
  Set-Content -LiteralPath $f -Value '{}'
  Ic $f '/grant' '*S-1-5-32-545:(R)'
  "  before: $(Dacl $f)"
  Ic $f '/reset'
  "  after: $(Dacl $f)"
}

Section 'G. a junction: what Get-Acl and icacls see and change' {
  $t = Join-Path $Base 'T'
  New-Item -ItemType Directory -Path $t | Out-Null
  Ic $t '/grant' '*S-1-5-11:(OI)(CI)R'
  $j = Join-Path $Base 'J'
  cmd /c mklink /J "$j" "$t" | Out-Null
  "  Get-Acl J: $(Dacl $j)"
  "  Get-Acl T: $(Dacl $t)"
  "  Target: $((Get-Item -LiteralPath $j).Target)"
  if ($NodeExe -ne '') {
    "  node realpathSync.native(J): $(& $NodeExe -e "process.stdout.write(require('fs').realpathSync.native(process.argv[1]))" $j)"
    "  node realpathSync(J): $(& $NodeExe -e "process.stdout.write(require('fs').realpathSync(process.argv[1]))" $j)"
  }
  Ic $j '/grant:r' "*${me}:(OI)(CI)F" '*S-1-5-18:(OI)(CI)F' '*S-1-5-32-544:(OI)(CI)F'
  Ic $j '/remove:g' '*S-1-5-11'
  "  after icacls on J -> Get-Acl J: $(Dacl $j)"
  "  after icacls on J -> Get-Acl T: $(Dacl $t)"
}

Section 'H. 20,000 files: each step timed' {
  $h = Join-Path (Join-Path $Base 'P') 'H'
  New-Item -ItemType Directory -Path $h | Out-Null
  $sw = [Diagnostics.Stopwatch]::StartNew()
  for ($i = 0; $i -lt 20000; $i++) { [IO.File]::WriteAllText((Join-Path $h "f$i.txt"), 'x') }
  "  created in $($sw.ElapsedMilliseconds) ms"
  Ic $h '/grant' '*S-1-5-11:(OI)(CI)R'
  foreach ($step in @(
      @('/grant:r', "*${me}:(OI)(CI)F", '*S-1-5-18:(OI)(CI)F', '*S-1-5-32-544:(OI)(CI)F'),
      @('/remove:g', '*S-1-5-11'),
      @('/inheritance:r'))) {
    $sw = [Diagnostics.Stopwatch]::StartNew()
    $out = & $icacls $h @step /Q 2>&1
    "  $($step[0]): exit $LASTEXITCODE, $($sw.ElapsedMilliseconds) ms"
  }
  "  after: $(Dacl $h)"
  "  a file: $(Dacl (Join-Path $h 'f19999.txt'))"

  "== I. a step cut at 300 ms (the same folder, opened to Users again first)"
  Ic $h '/grant' '*S-1-5-32-545:(OI)(CI)R' '/Q'
  "  before: $(Dacl $h)"
  $proc = Start-Process -FilePath $icacls -ArgumentList @("`"$h`"", '/remove:g', '*S-1-5-32-545', '/Q') -PassThru -WindowStyle Hidden
  Start-Sleep -Milliseconds 300
  if (-not $proc.HasExited) { Stop-Process -Id $proc.Id -Force; '  cut: yes' } else { "  cut: no, it ended first (exit $($proc.ExitCode))" }
  Start-Sleep -Milliseconds 500
  "  folder after the cut: $(Dacl $h)"
  $still = 0
  for ($i = 0; $i -lt 20000; $i += 500) { if ((Dacl (Join-Path $h "f$i.txt")) -match ';;;BU\)') { $still++ } }
  "  sampled files still carrying BU: $still of 40"
}

Section 'J. the root of a drive (subst)' {
  $s = Join-Path $Base 'S'
  New-Item -ItemType Directory -Path $s | Out-Null
  Ic $s '/grant' '*S-1-5-11:(OI)(CI)R'
  subst Q: "$s"
  "  Get-Acl Q:\ before: $(Dacl 'Q:\')"
  Ic 'Q:\' '/grant:r' "*${me}:(OI)(CI)F" '*S-1-5-18:(OI)(CI)F' '*S-1-5-32-544:(OI)(CI)F'
  Ic 'Q:\' '/remove:g' '*S-1-5-11'
  Ic 'Q:\' '/inheritance:r'
  "  Get-Acl Q:\ after: $(Dacl 'Q:\')"
  "  Get-Acl of the folder: $(Dacl $s)"
  subst Q: /d
}
'== done'
