# m844-reuse.ps1 — MEASUREMENT BRANCH ONLY (measure/844-parent-rule, #844).
#
# Makes on purpose the case #844 is about, then reads it twice:
#   1. a parent P (node) starts a durable child C, outside its own job so C
#      outlives it, writes C's pid and exits;
#   2. once P's last handle is closed, durable processes (ping.exe, hidden)
#      are started until one of OURS receives P's number, or until the bounds
#      (attempts, seconds). A number taken by a process that is not ours is
#      said, never signalled;
#   3. with a bearer B of ours: (b) the product's walk from B, by parent pid
#      alone and by the candidate rule (m844-walk.mts); (a) `taskkill /T /F
#      /PID B`, then whether C is still alive, read through the handle held
#      on C.
# Everything started here is held by its handle and ended here, by that
# handle. Never stops on an error, always exits 0.

param(
  [string]$Label = 'R',
  [int]$MaxAttempts = 3000,
  [int]$Seconds = 420,
  [int]$PoolSize = 60
)

$ErrorActionPreference = 'Continue'
$out = New-Object System.Collections.Generic.List[string]
function Say([string]$line) { Write-Output $line; $out.Add($line) | Out-Null }

$held = New-Object System.Collections.Generic.List[System.Diagnostics.Process]
$oldChild = $null
$bearer = $null
$verdict = [ordered]@{
  round = $Label; parent = 'none'; 'old-child' = 'none'; 'parent-of-old-child' = 'unread';
  attempts = 0; 'got-number' = 'no'; bearer = 'none'; seconds = 0;
  'walk-by-ppid-has-old-child' = 'not-run'; 'walk-with-rule-has-old-child' = 'not-run';
  'taskkill-exit' = 'not-run'; 'taskkill-T-killed-old-child' = 'not-run'; 'error-line' = 'none'
}

function End-Held([System.Diagnostics.Process]$target) {
  if ($null -eq $target) { return }
  try { if (-not $target.HasExited) { $target.Kill(); $null = $target.WaitForExit(10000) } } catch { }
  try { $target.Dispose() } catch { }
}

$began = Get-Date
try {
  $tmp = Join-Path $env:RUNNER_TEMP "m844-$Label"
  New-Item -ItemType Directory -Force $tmp | Out-Null
  $node = (Get-Command node -ErrorAction SilentlyContinue).Source
  $ping = Join-Path $env:SystemRoot 'System32\PING.EXE'

  # 1. P starts C detached (outside P's job: libuv adds no detached child to
  #    it), writes C's pid, and exits.
  $cidFile = Join-Path $tmp 'child.pid'
  $script = Join-Path $tmp 'parent.cjs'
  @"
const { spawn } = require('node:child_process');
const { writeFileSync } = require('node:fs');
const c = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1e9)'], { detached: true, stdio: 'ignore', windowsHide: true });
writeFileSync(process.argv[2], String(c.pid));
c.unref();
"@ | Set-Content -Path $script -Encoding ascii
  $parent = Start-Process -FilePath $node -ArgumentList @("`"$script`"", "`"$cidFile`"") -WindowStyle Hidden -PassThru
  $pPid = $parent.Id
  $verdict.parent = $pPid
  if (-not $parent.WaitForExit(30000)) { Say "M844 $Label the parent did not exit within 30 s"; End-Held $parent; throw 'parent-stuck' }
  $cid = [int](Get-Content $cidFile -ErrorAction Stop)
  $oldChild = [System.Diagnostics.Process]::GetProcessById($cid)
  $null = $oldChild.Handle
  $verdict.'old-child' = $cid
  $row = Get-CimInstance Win32_Process -Filter "ProcessId=$cid" -ErrorAction SilentlyContinue
  if ($row) { $verdict.'parent-of-old-child' = [int]$row.ParentProcessId }
  # P's last handle closed: its number is free.
  $parent.Dispose()

  # 2. Durable processes of ours until one gets P's number.
  $deadline = $began.AddSeconds($Seconds)
  $strangerSaid = $false
  for ($i = 1; $i -le $MaxAttempts -and (Get-Date) -lt $deadline; $i++) {
    $verdict.attempts = $i
    $proc = Start-Process -FilePath $ping -ArgumentList '-n', '100000', '127.0.0.1' -WindowStyle Hidden -PassThru
    $null = $proc.Handle
    if ($proc.Id -eq $pPid) { $bearer = $proc; $verdict.'got-number' = 'yes'; $verdict.bearer = $proc.Id; break }
    $held.Add($proc) | Out-Null
    if ($held.Count -ge $PoolSize) {
      foreach ($q in $held.GetRange(0, [int]($PoolSize / 2))) { End-Held $q }
      $held.RemoveRange(0, [int]($PoolSize / 2))
    }
    if (-not $strangerSaid -and ($i % 50 -eq 0)) {
      $other = Get-CimInstance Win32_Process -Filter "ProcessId=$pPid" -ErrorAction SilentlyContinue
      if ($other) {
        $strangerSaid = $true
        $verdict.'got-number' = "stranger:$($other.Name)"
        Say "M844 $Label the number $pPid is held by a process that is not ours: $($other.Name), parent $($other.ParentProcessId); it is never signalled"
      }
    }
  }
  $verdict.seconds = [int]((Get-Date) - $began).TotalSeconds

  if ($null -ne $bearer) {
    # (b) the product's walk from B, before anything is signalled.
    Push-Location (Join-Path $env:GITHUB_WORKSPACE 'apps/cli')
    $walk = & node --import tsx ../../.github/measure/m844-walk.mts $bearer.Id $cid $pPid 2>&1 | ForEach-Object { "$_" }
    Pop-Location
    foreach ($l in $walk) { if ($l -match '^WALK') { Say "M844 $Label $l" } }
    $w = $walk | Where-Object { $_ -match '^WALK table=\d+ ' } | Select-Object -First 1
    if ($w -match 'by-ppid-has-old-child=(\w+)') { $verdict.'walk-by-ppid-has-old-child' = $Matches[1] }
    if ($w -match 'with-rule-has-old-child=(\w+)') { $verdict.'walk-with-rule-has-old-child' = $Matches[1] }

    # (a) taskkill /T on B, then C read through its handle.
    $tk = & taskkill /T /F /PID $bearer.Id 2>&1 | ForEach-Object { "$_" }
    $verdict.'taskkill-exit' = $LASTEXITCODE
    foreach ($l in $tk) { Say "M844 $Label taskkill: $l" }
    Start-Sleep -Seconds 3
    $oldChild.Refresh()
    $verdict.'taskkill-T-killed-old-child' = if ($oldChild.HasExited) { 'yes' } else { 'no' }
  }
} catch {
  $verdict.'error-line' = $_.InvocationInfo.ScriptLineNumber
  Say "M844 $Label error at line $($_.InvocationInfo.ScriptLineNumber): $($_.Exception.Message)"
} finally {
  End-Held $bearer
  End-Held $oldChild
  foreach ($q in $held) { End-Held $q }
  $verdict.seconds = [int]((Get-Date) - $began).TotalSeconds
  Say ('REUSE ' + (($verdict.GetEnumerator() | ForEach-Object { "$($_.Key)=$($_.Value)" }) -join ' '))
  $out | Add-Content -Path (Join-Path $env:RUNNER_TEMP 'measure-summary.txt')
}
exit 0
