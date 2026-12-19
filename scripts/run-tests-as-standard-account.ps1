# run-tests-as-standard-account.ps1 — runs vitest test files as a standard
# Windows account created for the run, and judges the run (#1217).
#
# The CI Windows runner runs as the built-in Administrator, elevated. Every
# test of the permission writer passed there for months with privileges an
# ordinary account does not hold, and the writer used one of them: under a
# standard account icacls.exe `/restore` failed with 1300 (measured on CI
# Windows, run 50441519109). Nodal runs under ordinary accounts: these tests
# must run under one too.
#
# What it does, each step bounded and stopped past its bound, tree included:
#   1. creates a local account, member of Users only, with a random password;
#   2. runs whoami.exe AS that account and stops, red, unless the token is an
#      ordinary user's (scripts/expect-standard-account.mjs);
#   3. runs vitest AS that account on the files named, with a JSON report;
#   4. judges the run on that report (scripts/expect-tests-ran.mjs): a
#      process started with -Credential gives no exit code (measured, same
#      run), so the report is the verdict: every file passed a test, none
#      failed, and a missing report is red;
#   5. removes the account, whatever happened.
#
# Usage (from the checkout's root):
#   powershell.exe -NoProfile -ExecutionPolicy Bypass -File scripts/run-tests-as-standard-account.ps1 `
#     -Package packages/shared -Files "src/tests/a.test.ts,src/tests/b.test.ts"
param(
  [Parameter(Mandatory = $true)][string]$Package,
  # Comma-separated: powershell.exe -File passes each argument as one string.
  [Parameter(Mandatory = $true)][string]$Files,
  [int]$Minutes = 15
)
# Continue, not Stop: Windows PowerShell 5.1 turns what a native program
# writes on stderr into errors, and Stop would end the script on them. Every
# native call's exit code is checked instead, and each cmdlet that matters
# says -ErrorAction Stop.
$ErrorActionPreference = 'Continue'
$ProgressPreference = 'SilentlyContinue'
$testFiles = @($Files -split ',' | ForEach-Object { $_.Trim() } | Where-Object { $_ })

$root = (Get-Location).Path
$cwd = Join-Path $root $Package
$node = (Get-Command node).Source
$vitest = Join-Path $cwd 'node_modules\vitest\vitest.mjs'
if (-not (Test-Path -LiteralPath $vitest)) { $vitest = Join-Path $root 'node_modules\vitest\vitest.mjs' }
if (-not (Test-Path -LiteralPath $vitest)) { throw "vitest is not installed under $cwd nor $root" }

# Where the account writes what the job reads: a folder it may change.
$work = Join-Path $env:RUNNER_TEMP 'standard-account'
New-Item -ItemType Directory -Force -Path $work -ErrorAction Stop | Out-Null
& icacls.exe $work /grant '*S-1-5-32-545:(OI)(CI)M' | Out-Null
if ($LASTEXITCODE -ne 0) { throw "icacls.exe could not let Users write in $work (exit $LASTEXITCODE)" }

$account = 'nodalstd'
$chars = [char[]](48..57 + 65..90 + 97..122)
$password = (-join (1..24 | ForEach-Object { $chars | Get-Random })) + 'Aa1!'
& net.exe user $account $password /add /Y | Out-Null
if ($LASTEXITCODE -ne 0) { throw "net.exe could not create the account $account (exit $LASTEXITCODE)" }
$credential = New-Object System.Management.Automation.PSCredential(
  $account, (ConvertTo-SecureString $password -AsPlainText -Force))

# Run $file as the account, in $dir, bounded; print what it wrote (to the
# host: the function's only output is the path of what it wrote). Past the
# bound the process tree is stopped and the script fails.
function Invoke-AsAccount([string]$label, [string]$file, [string[]]$argList, [string]$dir, [int]$seconds) {
  Write-Host "---- $label (as $account)"
  $out = Join-Path $work ("$label.out.txt" -replace '[^A-Za-z0-9.]', '-')
  $err = "$out.err"
  $watch = [Diagnostics.Stopwatch]::StartNew()
  $p = Start-Process -FilePath $file -ArgumentList $argList -Credential $credential -LoadUserProfile `
    -WorkingDirectory $dir -RedirectStandardOutput $out -RedirectStandardError $err -PassThru -ErrorAction Stop
  $done = $p.WaitForExit($seconds * 1000)
  if (-not $done) { & taskkill.exe /T /F /PID $p.Id | Out-Null }
  foreach ($f in @($out, $err)) {
    if (Test-Path -LiteralPath $f) { Get-Content -LiteralPath $f | ForEach-Object { Write-Host $_ } }
  }
  if (-not $done) { throw "${label} did not end within ${seconds} s and was stopped" }
  Write-Host "---- $label ended in $([int]$watch.Elapsed.TotalSeconds) s"
  return $out
}

# Run one of the job's checks (a node script), as this process's account:
# its exit code is readable then. Its output is printed; returns the code.
function Invoke-Check([string]$label, [string[]]$argList) {
  $out = Join-Path $work ("check-$label.out.txt" -replace '[^A-Za-z0-9.]', '-')
  $err = "$out.err"
  $p = Start-Process -FilePath $node -ArgumentList ($argList | ForEach-Object { '"' + $_ + '"' }) `
    -NoNewWindow -Wait -PassThru -RedirectStandardOutput $out -RedirectStandardError $err -ErrorAction Stop
  foreach ($f in @($out, $err)) {
    if (Test-Path -LiteralPath $f) { Get-Content -LiteralPath $f | ForEach-Object { Write-Host $_ } }
  }
  return $p.ExitCode
}

$verdict = 1
try {
  $premise = Invoke-AsAccount 'whoami' 'cmd.exe' @(
    '/c', 'whoami /user /fo csv /nh & whoami /groups /fo csv /nh & whoami /priv /fo csv /nh') $work 120
  $code = Invoke-Check 'premise' @((Join-Path $root 'scripts\expect-standard-account.mjs'), $premise)
  if ($code -ne 0) { throw "the account is not an ordinary user (exit $code): no test was run" }

  $report = Join-Path $work 'vitest-report.json'
  $vitestArgs = @($vitest, 'run') + $testFiles + @(
    '--reporter=default', '--reporter=json', "--outputFile=$report", '--maxWorkers=2')
  Invoke-AsAccount 'vitest' $node $vitestArgs $cwd ($Minutes * 60) | Out-Null
  if (-not (Test-Path -LiteralPath $report)) { throw "vitest wrote no report at ${report}, so there is no verdict" }
  $verdict = Invoke-Check 'report' (@((Join-Path $root 'scripts\expect-tests-ran.mjs'), $report) + $testFiles)
  if ($null -eq $verdict) { throw 'the check of the report gave no exit code' }
} catch {
  Write-Host "ERROR: $($_.Exception.Message)"
  $verdict = 1
} finally {
  & net.exe user $account /delete | Out-Null
}
exit $verdict
