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
#   1. creates two local accounts, members of Users only, with random
#      passwords, and a local group holding the second one only;
#   2. runs whoami.exe AS each account and stops, red, unless its token is an
#      ordinary user's (scripts/expect-standard-account.mjs);
#   3. runs the permission gate AS the first account: the test files that set
#      permissions for real, the one list in scripts/permission-gate.mjs, one
#      JSON report per package;
#   4. runs the proof with a second account: second-account.test.ts AS the
#      first account and second-account-reader.test.ts AS the second, at the
#      same time, both handed the shared folder and the group's SID by a
#      file of variables (node --env-file: a process started with -Credential
#      gets the environment of its account's profile, not this one's);
#   5. judges every run (scripts/expect-tests-ran.mjs --exit-code-file): a
#      process started with -Credential gives no exit code (measured, run
#      50441519109), so each vitest run goes through
#      scripts/run-recording-exit.mjs, which writes how it ended into a file
#      this script reads; every file passed a test, none failed, the run
#      exited 0, a missing report or exit is red, and for the second account
#      every case ran. Each report and exit file is a path that holds nothing
#      from an earlier launch: removed before the launch (Get-FreshOutput
#      here, freshRunOutputs in the gate), since a launcher cut while Node
#      loads never touches its file and a vitest killed the same way never
#      writes its report;
#   6. whatever happened: the first account removes what the tests made in
#      the shared folder (lists it set, some of which let nobody else in,
#      Administrators included), then this script removes its working folder
#      (no later step of the job reads it), the accounts and the group. Each
#      removal that fails is said, and the verdict is 1: an account, a group or
#      a folder left behind is not a green run.
#
# Usage (from the checkout's root):
#   powershell.exe -NoProfile -ExecutionPolicy Bypass -File scripts/run-tests-as-standard-account.ps1
param([int]$Minutes = 20)
# Continue, not Stop: Windows PowerShell 5.1 turns what a native program
# writes on stderr into errors, and Stop would end the script on them. Every
# native call's exit code is checked instead, and each cmdlet that matters
# says -ErrorAction Stop.
$ErrorActionPreference = 'Continue'
$ProgressPreference = 'SilentlyContinue'

$root = (Get-Location).Path
$node = (Get-Command node).Source
$shared = Join-Path $root 'packages\shared'
$vitest = Join-Path $shared 'node_modules\vitest\vitest.mjs'
if (-not (Test-Path -LiteralPath $vitest)) { $vitest = Join-Path $root 'node_modules\vitest\vitest.mjs' }
if (-not (Test-Path -LiteralPath $vitest)) { throw "vitest is not installed under $shared nor $root" }
$gate = Join-Path $root 'scripts\permission-gate.mjs'
$recorder = Join-Path $root 'scripts\run-recording-exit.mjs'
$writerFile = 'src/tests/second-account.test.ts'
$readerFile = 'src/tests/second-account-reader.test.ts'

# Where the accounts write what the job reads: a folder Users may change.
$work = Join-Path $env:RUNNER_TEMP 'standard-account'
New-Item -ItemType Directory -Force -Path $work -ErrorAction Stop | Out-Null
& icacls.exe $work /grant '*S-1-5-32-545:(OI)(CI)M' | Out-Null
if ($LASTEXITCODE -ne 0) { throw "icacls.exe could not let Users write in $work (exit $LASTEXITCODE)" }

# A path a launch writes, cleared of what an earlier launch left there; the
# launch takes its path from here, so it cannot have it uncleared. One that
# cannot be removed stops the script.
function Get-FreshOutput([string]$name) {
  $path = Join-Path $work $name
  if (Test-Path -LiteralPath $path) { Remove-Item -LiteralPath $path -Force -ErrorAction Stop }
  if (Test-Path -LiteralPath $path) { throw "$path is left from an earlier launch and is still there" }
  return $path
}

$chars = [char[]](48..57 + 65..90 + 97..122)
function New-Account([string]$name) {
  $password = (-join (1..24 | ForEach-Object { $chars | Get-Random })) + 'Aa1!'
  & net.exe user $name $password /add /Y | Out-Null
  if ($LASTEXITCODE -ne 0) { throw "net.exe could not create the account $name (exit $LASTEXITCODE)" }
  return New-Object System.Management.Automation.PSCredential(
    $name, (ConvertTo-SecureString $password -AsPlainText -Force))
}

# Start $file as the account of $credential, in $dir; returns what Wait-AsAccount needs.
function Start-AsAccount($credential, [string]$label, [string]$file, [string[]]$argList, [string]$dir) {
  Write-Host "---- $label (as $($credential.UserName)), started"
  $out = Join-Path $work ("$label.out.txt" -replace '[^A-Za-z0-9.]', '-')
  $err = "$out.err"
  $p = Start-Process -FilePath $file -ArgumentList $argList -Credential $credential -LoadUserProfile `
    -WorkingDirectory $dir -RedirectStandardOutput $out -RedirectStandardError $err -PassThru -ErrorAction Stop
  return @{ p = $p; label = $label; out = $out; err = $err; watch = [Diagnostics.Stopwatch]::StartNew() }
}

# Wait for a started run until $deadline; print what it wrote. Past the
# deadline its process tree is stopped and the script fails. Returns the path
# of what it wrote on stdout.
function Wait-AsAccount($run, [datetime]$deadline) {
  $left = [int][Math]::Max(0, ($deadline - (Get-Date)).TotalMilliseconds)
  $done = $run.p.WaitForExit($left)
  if (-not $done) { & taskkill.exe /T /F /PID $run.p.Id | Out-Null }
  Write-Host "---- $($run.label), what it wrote"
  foreach ($f in @($run.out, $run.err)) {
    if (Test-Path -LiteralPath $f) { Get-Content -LiteralPath $f | ForEach-Object { Write-Host $_ } }
  }
  if (-not $done) { throw "$($run.label) did not end in time and was stopped" }
  Write-Host "---- $($run.label) ended in $([int]$run.watch.Elapsed.TotalSeconds) s"
  return $run.out
}

function Invoke-AsAccount($credential, [string]$label, [string]$file, [string[]]$argList, [string]$dir, [int]$seconds) {
  $run = Start-AsAccount $credential $label $file $argList $dir
  return Wait-AsAccount $run ((Get-Date).AddSeconds($seconds))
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

$first = 'nodalstd'
$second = 'nodalstd2'
$group = 'nodalreaders'
$verdict = 1
# What this script created, in that order, each removed at the end.
$created = @()
$one = $null
try {
  $one = New-Account $first
  $created += ,@('user', $first)
  $two = New-Account $second
  $created += ,@('user', $second)
  & net.exe localgroup $group /add | Out-Null
  if ($LASTEXITCODE -ne 0) { throw "net.exe could not create the group $group (exit $LASTEXITCODE)" }
  $created += ,@('localgroup', $group)
  & net.exe localgroup $group $second /add | Out-Null
  if ($LASTEXITCODE -ne 0) { throw "net.exe could not add $second to $group (exit $LASTEXITCODE)" }
  $groupSid = (New-Object System.Security.Principal.NTAccount($group)).Translate(
    [System.Security.Principal.SecurityIdentifier]).Value

  foreach ($who in @($one, $two)) {
    $premise = Invoke-AsAccount $who "whoami-$($who.UserName)" 'cmd.exe' @(
      '/c', 'whoami /user /fo csv /nh & whoami /groups /fo csv /nh & whoami /priv /fo csv /nh') $work 120
    $code = Invoke-Check "premise-$($who.UserName)" @((Join-Path $root 'scripts\expect-standard-account.mjs'), $premise)
    if ($code -ne 0) { throw "$($who.UserName) is not an ordinary user (exit $code): no test was run" }
  }

  # The permission gate, as the first account.
  $reports = Join-Path $work 'reports'
  Invoke-AsAccount $one 'permission-gate' $node @($gate, 'run', $reports) $root ($Minutes * 60) | Out-Null
  $codes = @(Invoke-Check 'permission-gate' @($gate, 'check', $reports))

  # The proof with a second account: both halves at the same time.
  $meet = Join-Path $work 'second-account'
  New-Item -ItemType Directory -Force -Path $meet -ErrorAction Stop | Out-Null
  $envFile = Join-Path $work 'second-account.env'
  Set-Content -LiteralPath $envFile -Encoding ASCII -ErrorAction Stop -Value @(
    "NODAL_SECOND_ACCOUNT_DIR=$meet", "NODAL_SECOND_ACCOUNT_GROUP=$groupSid")
  $writerReport = Get-FreshOutput 'second-account-writer.json'
  $readerReport = Get-FreshOutput 'second-account-reader.json'
  $writerExit = Get-FreshOutput 'second-account-writer.exit'
  $readerExit = Get-FreshOutput 'second-account-reader.exit'
  $deadline = (Get-Date).AddMinutes($Minutes)
  $runs = @(
    (Start-AsAccount $one 'second-account-writer' $node @(
      $recorder, $writerExit, $node, "--env-file=$envFile", $vitest, 'run', $writerFile, '--reporter=default', '--reporter=json',
      "--outputFile=$writerReport") $shared),
    (Start-AsAccount $two 'second-account-reader' $node @(
      $recorder, $readerExit, $node, "--env-file=$envFile", $vitest, 'run', $readerFile, '--reporter=default', '--reporter=json',
      "--outputFile=$readerReport") $shared))
  foreach ($run in $runs) { Wait-AsAccount $run $deadline | Out-Null }
  foreach ($judged in @(@($writerReport, $writerFile, $writerExit), @($readerReport, $readerFile, $readerExit))) {
    if (-not (Test-Path -LiteralPath $judged[0])) { Write-Host "ERROR: no report at $($judged[0]), so no verdict"; $codes += 1; continue }
    $codes += Invoke-Check (Split-Path -Leaf $judged[0]) @(
      (Join-Path $root 'scripts\expect-tests-ran.mjs'), '--no-skip', '--exit-code-file', $judged[2], $judged[0], $judged[1])
  }
  $verdict = if (@($codes | Where-Object { $_ -ne 0 }).Count -eq 0) { 0 } else { 1 }
  Write-Host "Verdicts: $($codes -join ', ')"
} catch {
  Write-Host "ERROR: $($_.Exception.Message)"
  $verdict = 1
} finally {
  $made = Join-Path $work 'second-account'
  if ($null -ne $one -and (Test-Path -LiteralPath $made)) {
    try {
      Invoke-AsAccount $one 'cleanup' 'cmd.exe' @('/c', "rmdir /s /q `"$made`"") $work 120 | Out-Null
    } catch {
      Write-Host "ERROR: the first account did not finish removing ${made}: $($_.Exception.Message)"
    }
  }
  if (Test-Path -LiteralPath $work) { Remove-Item -LiteralPath $work -Recurse -Force -ErrorAction SilentlyContinue }
  if (Test-Path -LiteralPath $work) {
    Write-Host "ERROR: $work could not be removed"
    $verdict = 1
  }
  foreach ($thing in $created) {
    & net.exe $thing[0] $thing[1] /delete 2>&1 | Out-Null
    if ($LASTEXITCODE -ne 0) {
      Write-Host "ERROR: net.exe could not remove the $($thing[0]) $($thing[1]) (exit $LASTEXITCODE)"
      $verdict = 1
    }
  }
}
exit $verdict
