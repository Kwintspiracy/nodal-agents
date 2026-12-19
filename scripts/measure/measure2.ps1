# measure2.ps1 — THROWAWAY (measure/1217-std-token, never merged).
# Can the permission gate run under a standard account: vitest started as that
# account on the gate's test files (reads the checkout, writes its temp and
# vite's cache), how long they take, and the current reader under that account
# in constrained language. Also the lists of real drive roots. Never fails: it
# prints. Every program it starts as the account has a time bound and is
# stopped, tree included, past it.
$ErrorActionPreference = 'Continue'
$ProgressPreference = 'SilentlyContinue'
$ws = $env:GITHUB_WORKSPACE
$root = 'C:\m2'
New-Item -ItemType Directory -Force -Path $root | Out-Null
& icacls.exe $root /grant '*S-1-5-32-545:(OI)(CI)M' | Out-Null
$node = (Get-Command node).Source

function Sddl($p) {
  try { (Get-Acl -LiteralPath $p -ErrorAction Stop).Sddl } catch { "ERROR $($_.Exception.Message)" }
}

'== machine'
"  checkout: $ws"
"  node: $node"
foreach ($d in Get-PSDrive -PSProvider FileSystem) {
  $fs = try { (Get-Volume -DriveLetter $d.Name -ErrorAction Stop).FileSystem } catch { '?' }
  "  drive $($d.Name): $fs, root $($d.Root)"
}
'== lists of real drive roots, and of what the gate reads'
foreach ($p in @('C:\', 'D:\', $ws, "$ws\node_modules", "$ws\packages\shared", "$ws\packages\shared\node_modules", (Split-Path $node), $env:RUNNER_TEMP)) {
  if ($p -and (Test-Path -LiteralPath $p)) { "  $p : $(Sddl $p)" } else { "  $p : (absent)" }
}

$chars = [char[]](48..57 + 65..90 + 97..122)
$pw = (-join (1..24 | ForEach-Object { $chars | Get-Random })) + 'Aa1!'
& net.exe user nodalstd $pw /add /Y | Out-Null
"  nodalstd created: exit $LASTEXITCODE"
$cred = New-Object System.Management.Automation.PSCredential('nodalstd', (ConvertTo-SecureString $pw -AsPlainText -Force))

# Run $file with $argList as nodalstd, in $cwd, bounded; print its output.
function RunAs([string]$label, [string]$file, [string[]]$argList, [string]$cwd, [int]$seconds, [int]$tail = 60) {
  "---- $label"
  $out = Join-Path $root ("out-" + ($label -replace '[^A-Za-z0-9]', '_') + '.txt')
  $err = "$out.err"
  $sw = [Diagnostics.Stopwatch]::StartNew()
  try {
    $p = Start-Process -FilePath $file -ArgumentList $argList -Credential $cred -LoadUserProfile -WorkingDirectory $cwd `
      -RedirectStandardOutput $out -RedirectStandardError $err -PassThru
    if (-not $p.WaitForExit($seconds * 1000)) {
      & taskkill.exe /T /F /PID $p.Id | Out-Null
      "  STOPPED after $seconds s (bound)"
    } else {
      "  exit $($p.ExitCode), $([int]$sw.Elapsed.TotalSeconds) s"
    }
  } catch { "  ERROR $($_.Exception.Message)" }
  if (Test-Path -LiteralPath $out) { Get-Content -LiteralPath $out -Tail $tail | ForEach-Object { "  | $_" } }
  if (Test-Path -LiteralPath $err) { Get-Content -LiteralPath $err -Tail 25 | ForEach-Object { "  ! $_" } }
}

'#################### the account: the premise of the gate'
RunAs 'premise' 'cmd.exe' @('/c', 'whoami /user /fo csv /nh & whoami /groups /fo csv /nh & whoami /priv /fo csv /nh') $root 60 200
$premise = Get-Content -LiteralPath (Join-Path $root 'out-premise.txt') -Raw -ErrorAction SilentlyContinue
$privs = @('SeRestorePrivilege', 'SeBackupPrivilege', 'SeSecurityPrivilege') | Where-Object { $premise -match $_ }
$admins = $premise -match '"S-1-5-32-544"[^\r\n]*Enabled group'
"  premise: forbidden privileges present: $(if ($privs) { $privs -join ', ' } else { 'none' }); Administrators enabled: $admins"
RunAs 'environment' 'cmd.exe' @('/c', 'echo USERPROFILE=%USERPROFILE% & echo TEMP=%TEMP% & echo PATH=%PATH%') $root 30 10

'#################### vitest as the account, on the gate files (FullLanguage)'
$runs = @(
  @{ dir = 'packages\shared'; files = @('src/tests/state-files.test.ts', 'src/tests/nodal-instances.test.ts', 'src/tests/nodal-config-file.test.ts', 'src/tests/windows-powershell.test.ts', 'src/tests/nodal-home.test.ts') },
  @{ dir = 'packages\secrets'; files = @('src/tests/index.test.ts', 'src/tests/nodal-home.test.ts') },
  @{ dir = 'packages\db'; files = @('src/tests/master-key-guard.test.ts') },
  @{ dir = 'apps\cli'; files = @('src/tests/config.test.ts') }
)
foreach ($r in $runs) {
  $cwd = Join-Path $ws $r.dir
  $vitest = Join-Path $cwd 'node_modules\vitest\vitest.mjs'
  if (-not (Test-Path -LiteralPath $vitest)) { $vitest = Join-Path $ws 'node_modules\vitest\vitest.mjs' }
  RunAs "vitest $($r.dir)" $node (@($vitest, 'run') + $r.files + @('--reporter=default', '--maxWorkers=2')) $cwd 600 80
}
'== what vitest wrote: its cache folders, their owner'
foreach ($p in @("$ws\node_modules\.vite", "$ws\packages\shared\node_modules\.vite", "$ws\packages\secrets\node_modules\.vite", "$ws\packages\db\node_modules\.vite", "$ws\apps\cli\node_modules\.vite")) {
  if (Test-Path -LiteralPath $p) {
    Get-ChildItem -LiteralPath $p -Recurse -Force -ErrorAction SilentlyContinue | Select-Object -First 6 | ForEach-Object {
      "  $($_.FullName) owner=$((Get-Acl -LiteralPath $_.FullName).Owner) $($_.LastWriteTime.ToString('HH:mm:ss'))"
    }
  } else { "  $p : (absent)" }
}

$tsx = Join-Path $ws 'apps\cli\node_modules\tsx\dist\cli.mjs'
$probe = Join-Path $ws 'packages\shared\src\measure-reader-probe.ts'
$probeArgs = @($tsx, $probe, 'C:\Users\nodalstd', $root, 'C:\', 'D:\')
'#################### the current reader as the account, FullLanguage'
RunAs 'reader full' $node $probeArgs (Join-Path $ws 'packages\shared') 120 20

'#################### the current reader as the account, constrained language'
& reg.exe add 'HKLM\SYSTEM\CurrentControlSet\Control\Session Manager\Environment' /v __PSLockdownPolicy /t REG_SZ /d 4 /f | Out-Null
"  constrained language set: exit $LASTEXITCODE"
RunAs 'language' 'powershell.exe' @('-NoProfile', '-Command', '$ExecutionContext.SessionState.LanguageMode') $root 60 5
RunAs 'reader constrained' $node $probeArgs (Join-Path $ws 'packages\shared') 120 20
& reg.exe delete 'HKLM\SYSTEM\CurrentControlSet\Control\Session Manager\Environment' /v __PSLockdownPolicy /f | Out-Null
"  constrained language taken out: exit $LASTEXITCODE"
'== end'
