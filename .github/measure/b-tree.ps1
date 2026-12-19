# b-tree.ps1 - MEASUREMENT BRANCH ONLY (measure/1274-console).
# What a real `up --detach` left running, read from the process table: the
# pids the CLI recorded (pids/processes.json of the install home), what each
# one is, its parent, and every process of their trees (the recorded pids,
# their parents, and all their descendants), with the main window handle of
# each (0 when it has no visible window). Then one summary line. Prints only,
# and always exits 0.
param([string]$NodalHome, [string]$Label)

$ErrorActionPreference = 'Continue'
try {
  $pidsFile = Join-Path $NodalHome 'pids\processes.json'
  $recorded = @()
  if (Test-Path -LiteralPath $pidsFile) {
    $json = Get-Content -LiteralPath $pidsFile -Raw | ConvertFrom-Json
    foreach ($name in 'runner', 'web') {
      if ($null -ne $json.$name) { $recorded += [pscustomobject]@{ Service = $name; Id = [int]$json.$name } }
    }
    "$Label processes.json: $((Get-Content -LiteralPath $pidsFile -Raw).Trim())"
  } else {
    "$Label processes.json: absent"
  }

  $all = @(Get-CimInstance Win32_Process)
  $byId = @{}
  foreach ($p in $all) { $byId[[int]$p.ProcessId] = $p }
  $children = @{}
  foreach ($p in $all) {
    $parent = [int]$p.ParentProcessId
    if (-not $children.ContainsKey($parent)) { $children[$parent] = @() }
    $children[$parent] += [int]$p.ProcessId
  }

  $names = @()
  $roots = @()
  foreach ($r in $recorded) {
    $p = $byId[$r.Id]
    if ($null -eq $p) {
      "$Label RECORDED $($r.Service) $($r.Id): not in the process table"
      $names += 'gone'
      continue
    }
    $parent = $byId[[int]$p.ParentProcessId]
    $parentText = if ($null -ne $parent) { "$($parent.ProcessId) $($parent.Name)" } else { "$($p.ParentProcessId) (gone)" }
    "$Label RECORDED $($r.Service) $($r.Id): $($p.Name), parent $parentText"
    $names += $p.Name
    $roots += $r.Id
    if ($null -ne $parent) { $roots += [int]$parent.ProcessId }
  }

  # The trees: the roots and every descendant, once each.
  $seen = @{}
  $queue = New-Object System.Collections.Queue
  foreach ($id in $roots) { $queue.Enqueue($id) }
  while ($queue.Count -gt 0) {
    $id = $queue.Dequeue()
    if ($seen.ContainsKey($id)) { continue }
    $seen[$id] = $true
    if ($children.ContainsKey($id)) { foreach ($c in $children[$id]) { $queue.Enqueue($c) } }
  }
  # And whatever names the install home on its command line.
  foreach ($p in $all) {
    if (([string]$p.CommandLine).Contains($NodalHome)) { $seen[[int]$p.ProcessId] = $true }
  }

  $conhosts = 0
  $cmds = 0
  $windows = 0
  foreach ($id in ($seen.Keys | Sort-Object)) {
    $p = $byId[$id]
    if ($null -eq $p) { continue }
    $gp = Get-Process -Id $id -ErrorAction SilentlyContinue
    $hwnd = if ($null -ne $gp) { [int64]$gp.MainWindowHandle } else { 'gone' }
    if ($p.Name -eq 'conhost.exe') { $conhosts++ }
    if ($p.Name -eq 'cmd.exe') { $cmds++ }
    if ($hwnd -ne 'gone' -and $hwnd -ne 0) { $windows++ }
    $cl = [string]$p.CommandLine
    if ($cl.Length -gt 180) { $cl = $cl.Substring(0, 180) }
    "$Label   $id parent=$($p.ParentProcessId) $($p.Name) window=$hwnd $cl"
  }
  "$Label SUMMARY recorded=$($names -join ',') cmd-recorded=$(if ($names -contains 'cmd.exe') { 'yes' } else { 'no' }) processes-in-trees=$($seen.Count) cmd=$cmds conhost=$conhosts visible-windows=$windows"
} catch {
  "$Label NOT READ: $($_.Exception.Message)"
}
exit 0
