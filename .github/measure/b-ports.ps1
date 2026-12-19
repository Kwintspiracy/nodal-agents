# b-ports.ps1 — MEASUREMENT BRANCH ONLY (measure/1274-console).
# The three ports of a measure install (config.json under -NodalHome): read
# again until none is listened on, 30 s at most, then one line
# "<Label> PORTS postgres=<port>:<state> runner=… web=…", where the state is
# `free` or `listening-by-<pid>-<name>`. Never throws, always exits 0.
param(
  [Parameter(Mandatory = $true)][string]$NodalHome,
  [Parameter(Mandatory = $true)][string]$Label
)
$ErrorActionPreference = 'Continue'
try {
  $ports = (Get-Content -Raw (Join-Path $NodalHome 'config.json') | ConvertFrom-Json).ports
  $deadline = (Get-Date).AddSeconds(30)
  do {
    $states = @()
    $busy = 0
    foreach ($name in @('postgres', 'runner', 'web')) {
      $port = [int]$ports.$name
      $listen = @(Get-NetTCPConnection -State Listen -LocalPort $port -ErrorAction SilentlyContinue)
      if ($listen.Count -eq 0) {
        $states += "$name=${port}:free"
      } else {
        $busy += 1
        $owner = [int]$listen[0].OwningProcess
        $proc = Get-CimInstance Win32_Process -Filter "ProcessId = $owner" -ErrorAction SilentlyContinue
        $states += "$name=${port}:listening-by-$owner-$($proc.Name)"
      }
    }
    if ($busy -eq 0) { break }
    Start-Sleep -Milliseconds 500
  } while ((Get-Date) -lt $deadline)
  "$Label PORTS $($states -join ' ') listening=$busy"
} catch {
  "$Label PORTS NOT READ: $($_.Exception.Message)"
}
exit 0
