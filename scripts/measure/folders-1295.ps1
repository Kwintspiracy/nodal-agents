# folders-1295.ps1 — THROWAWAY (measure/1295-folders, never merged). The
# measure #1295 asks for before any code, on the CI Windows runner, with two
# ordinary accounts made for the run, as scripts/run-tests-as-standard-account.ps1
# makes them (its account, run and cleanup functions are copied from it).
#
# Each phase is scripts/measure/folders-1295.ts, run through tsx as the
# account the phase needs; every answer is a line `MEASURE 1295 ...`:
#   a. a file created BEFORE, in a folder that inherited a read entry for the
#      second account, is read by it, then refused after the helper of #1217
#      gave the folder alone its own list ("read before", "read after-open");
#   b. how long that first opening takes for 10 000 and 100 000 files;
#   c. a pass cut in the middle: icacls.exe stopped through its handle during
#      /grant:r, during /inheritance:r, and during main's one call; then the
#      folder's list, a few files' lists, the number of items still carrying
#      the entry, what the second account reads, and what the helper does at
#      the next start (main's call repeated whole, for main);
#   d. the page renderer installed in the home by the first account, given its
#      own list by the helper, then packages/page-render's real-page tests run
#      by that account against it.
# It always exits 0: the step that runs it carries continue-on-error and the
# job's last step prints the MEASURE lines.
# (no parameters)
$ErrorActionPreference = 'Continue'
$ProgressPreference = 'SilentlyContinue'

$root = (Get-Location).Path
$node = (Get-Command node).Source
$tsx = Join-Path $root 'apps\cli\node_modules\tsx\dist\cli.mjs'
$program = Join-Path $root 'scripts\measure\folders-1295.ts'
$render = Join-Path $root 'packages\page-render'
$vitest = Join-Path $render 'node_modules\vitest\vitest.mjs'
if (-not (Test-Path -LiteralPath $vitest)) { $vitest = Join-Path $root 'node_modules\vitest\vitest.mjs' }
foreach ($needed in @($tsx, $program, $vitest)) {
  if (-not (Test-Path -LiteralPath $needed)) { Write-Host "MEASURE 1295 ERROR: $needed is missing"; exit 0 }
}

# Where the accounts work: a folder Users may change.
$work = Join-Path $env:RUNNER_TEMP 'measure-1295'
New-Item -ItemType Directory -Force -Path $work -ErrorAction Stop | Out-Null
& icacls.exe $work /grant '*S-1-5-32-545:(OI)(CI)M' | Out-Null
$M = Join-Path $work 'm'
New-Item -ItemType Directory -Force -Path $M -ErrorAction Stop | Out-Null

$chars = [char[]](48..57 + 65..90 + 97..122)
function New-Account([string]$name) {
  $password = (-join (1..24 | ForEach-Object { $chars | Get-Random })) + 'Aa1!'
  & net.exe user $name $password /add /Y | Out-Null
  if ($LASTEXITCODE -ne 0) { throw "net.exe could not create the account $name (exit $LASTEXITCODE)" }
  return New-Object System.Management.Automation.PSCredential(
    $name, (ConvertTo-SecureString $password -AsPlainText -Force))
}

function Start-AsAccount($credential, [string]$label, [string]$file, [string[]]$argList, [string]$dir) {
  Write-Host "---- $label (as $($credential.UserName)), started"
  $out = Join-Path $work ("$label.out.txt" -replace '[^A-Za-z0-9.]', '-')
  $err = "$out.err"
  $p = Start-Process -FilePath $file -ArgumentList $argList -Credential $credential -LoadUserProfile `
    -WorkingDirectory $dir -RedirectStandardOutput $out -RedirectStandardError $err -PassThru -ErrorAction Stop
  return @{ p = $p; label = $label; out = $out; err = $err; watch = [Diagnostics.Stopwatch]::StartNew() }
}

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
}

function Invoke-AsAccount($credential, [string]$label, [string]$file, [string[]]$argList, [string]$dir, [int]$seconds) {
  $run = Start-AsAccount $credential $label $file $argList $dir
  Wait-AsAccount $run ((Get-Date).AddSeconds($seconds))
}

$first = 'nodalm1'
$second = 'nodalm2'
$group = 'nodalm2readers'
$created = @()
$one = $null
$started = Get-Date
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
    Invoke-AsAccount $who "whoami-$($who.UserName)" 'cmd.exe' @(
      '/c', 'whoami /user /fo csv /nh & whoami /groups /fo csv /nh') $work 120
  }

  $envFile = Join-Path $work 'measure.env'
  Set-Content -LiteralPath $envFile -Encoding ASCII -ErrorAction Stop -Value @(
    "NODAL_1295_DIR=$M", "NODAL_1295_GROUP=$groupSid", "NODAL_1295_GROUP_NAME=$group",
    "NODALAI_RENDERER_DIR=$(Join-Path $M 'home\renderer')")
  $tsxRun = @("--env-file=$envFile", $tsx, $program)

  # a, b: the trees, read, opened, read again.
  Invoke-AsAccount $one 'prepare' $node ($tsxRun + @('prepare')) $root 1800
  Invoke-AsAccount $two 'read-before' $node ($tsxRun + @('read', 'before', 'a', 'b10k', 'b100k', 'cut-grant', 'cut-inherit', 'cut-main')) $root 300
  Invoke-AsAccount $one 'open' $node ($tsxRun + @('open', 'a', 'b10k', 'b100k')) $root 900
  Invoke-AsAccount $two 'read-after-open' $node ($tsxRun + @('read', 'after-open', 'a', 'b10k', 'b100k')) $root 300

  # c: the cut passes, what the second account reads, the next start.
  Invoke-AsAccount $one 'cut-grant' $node ($tsxRun + @('cut', 'cut-grant', 'grant')) $root 900
  Invoke-AsAccount $one 'cut-inherit' $node ($tsxRun + @('cut', 'cut-inherit', 'inherit')) $root 900
  Invoke-AsAccount $one 'cut-main' $node ($tsxRun + @('cut', 'cut-main', 'main')) $root 900
  Invoke-AsAccount $two 'read-after-cut' $node ($tsxRun + @('read', 'after-cut', 'cut-grant', 'cut-inherit', 'cut-main')) $root 300
  Invoke-AsAccount $one 'next' $node ($tsxRun + @('next', 'cut-grant', 'cut-inherit')) $root 900
  Invoke-AsAccount $one 'repeat-main' $node ($tsxRun + @('repeat-main', 'cut-main')) $root 900
  Invoke-AsAccount $two 'read-after-next' $node ($tsxRun + @('read', 'after-next', 'cut-grant', 'cut-inherit', 'cut-main')) $root 300

  # d: the renderer in the home, under its own list, rendering real pages.
  Invoke-AsAccount $one 'renderer-install' $node @("--env-file=$envFile", $tsx, 'src/index.ts', 'renderer', 'install') (Join-Path $root 'apps\cli') 900
  Invoke-AsAccount $one 'renderer-open' $node ($tsxRun + @('open', 'renderer')) $root 900
  Invoke-AsAccount $two 'read-renderer' $node ($tsxRun + @('read', 'after-open', 'renderer')) $root 300
  Invoke-AsAccount $one 'render-real-pages' $node @("--env-file=$envFile", $vitest, 'run', 'src/tests/render.test.ts', '--reporter=default') $render 1200
  Invoke-AsAccount $one 'renderer-show' $node ($tsxRun + @('show', 'renderer')) $root 300
} catch {
  Write-Host "MEASURE 1295 ERROR: $($_.Exception.Message)"
} finally {
  if ($null -ne $one -and (Test-Path -LiteralPath $M)) {
    try {
      Invoke-AsAccount $one 'cleanup' 'cmd.exe' @('/c', "rmdir /s /q `"$M`"") $work 1200
    } catch {
      Write-Host "MEASURE 1295 ERROR: the first account did not finish removing ${M}: $($_.Exception.Message)"
    }
  }
  if (Test-Path -LiteralPath $work) { Remove-Item -LiteralPath $work -Recurse -Force -ErrorAction SilentlyContinue }
  if (Test-Path -LiteralPath $work) { Write-Host "MEASURE 1295 ERROR: $work could not be removed" }
  foreach ($thing in $created) {
    & net.exe $thing[0] $thing[1] /delete 2>&1 | Out-Null
    if ($LASTEXITCODE -ne 0) { Write-Host "MEASURE 1295 ERROR: net.exe could not remove the $($thing[0]) $($thing[1]) (exit $LASTEXITCODE)" }
  }
  Write-Host "MEASURE 1295 the measure took $([int]((Get-Date) - $started).TotalSeconds) s"
}
exit 0
