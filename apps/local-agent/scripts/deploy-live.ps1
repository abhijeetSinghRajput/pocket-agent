# Moves THIS PC's live Pocket Agent from the current install to a new package, safely, from
# outside any Pocket Agent chat. NOT run automatically: started (after approval) through WMI, so it
# is not a child of the agent it replaces:
#
#   Invoke-CimMethod Win32_Process -MethodName Create -Arguments @{ CommandLine =
#     'powershell.exe -NoProfile -ExecutionPolicy Bypass -File <this> -Tgz <package.tgz>' }
#
# Safety:
# - a one-shot recovery task (runs recover-live.ps1 at +N and +2N minutes) is registered and
#   checked BEFORE anything changes; if it can't be, nothing changes;
# - the live install is moved aside intact (…\pocket-agent.previous), never overwritten;
# - any failure puts the previous install, its sign-in entry and the agent back at once.
# Everything is logged to <AgentHome>\deploy.log.
#
# The defaults are this PC's live install; the others exist to rehearse it on an isolated copy.
param(
  [Parameter(Mandatory = $true)][string]$Tgz,
  [string]$Expect = '3.16.0',
  [string]$AgentHome = (Join-Path $env:APPDATA 'PocketAgent'),
  [string]$Prefix = (Join-Path $env:APPDATA 'npm'),
  [string]$RunName = 'PocketAgent',
  [string]$NetTask = 'Pocket Agent recovery',
  [int]$NetMinutes = 10,
  # The installed version is supervised (3.16.0 and later): its own `pocket-agent update` does the
  # update (pauses the supervisor, keeps the install aside, checks it, rolls back on failure).
  [switch]$ViaUpdate
)
# Native tools write warnings to stderr; that must never abort a step half-way. Steps check results.
$ErrorActionPreference = 'Continue'
$liveHome = Join-Path $env:APPDATA 'PocketAgent'
if ([IO.Path]::GetFullPath($AgentHome).ToLower() -ne [IO.Path]::GetFullPath($liveHome).ToLower()) {
  $env:POCKET_AGENT_HOME = $AgentHome
}
$env:npm_config_prefix = $Prefix
New-Item -ItemType Directory -Force -Path $AgentHome | Out-Null
$log = Join-Path $AgentHome 'deploy.log'
# Appends one line to the log. Not Add-Content: Windows PowerShell 5.1's Add-Content shares the file
# badly with readers and, on a short sharing conflict (seen after writes, also with a reader such as
# the Guardian's diagnostics or a rehearsal), drops the line without stopping the script: deploys
# that worked left logs without their "ONLINE" and "done" lines (1 Jan 2027). Shared append, retried.
function Log($m) {
  $bytes = [Text.Encoding]::UTF8.GetBytes("$(Get-Date -Format o) $m`r`n")
  for ($i = 1; $i -le 40; $i++) {
    try {
      $fs = New-Object IO.FileStream($log, [IO.FileMode]::Append, [IO.FileAccess]::Write, ([IO.FileShare]::ReadWrite -bor [IO.FileShare]::Delete))
      try { $fs.Write($bytes, 0, $bytes.Length) } finally { $fs.Dispose() }
      return
    } catch { Start-Sleep -Milliseconds 50 }
  }
  Write-Warning "could not write to $log for 2 s: $m"
}
$node = (Get-Command node.exe).Source
# A task's name as the agent derives it (src/scheduled-task.ts taskName, src/guardian/paths.ts
# guardianTaskName): Node's path.resolve, lower case, SHA-256. Not .NET's GetFullPath, which expands
# 8.3 short names of existing paths (RUNNER~1 -> runneradmin): the names then differed, so a deploy
# in such a home did not find the supervisor task the agent had just made, put the old version back,
# and left that task behind (CI, 1 Jan 2027). The default home has the plain name.
function TaskName([string]$base, [string]$forHome) {
  $js = "const p=require('path'),c=require('crypto'),n=s=>p.resolve(s).toLowerCase(),[h,d]=process.argv.slice(1);process.stdout.write(n(h)===n(d)?'':' '+c.createHash('sha256').update(n(h)).digest('hex').slice(0,8))"
  $suffix = (& $node -e $js $forHome (Join-Path $env:APPDATA 'PocketAgent') | Out-String).Trim()
  if ($LASTEXITCODE -ne 0) { throw "could not derive the task name for $forHome" }
  if ($suffix) { return "$base $suffix" } else { return $base }
}
$supTask = TaskName 'Pocket Agent' $AgentHome
$npmCli = Join-Path (Split-Path $node) 'node_modules\npm\bin\npm-cli.js'
$pkg = Join-Path $Prefix 'node_modules\@mrcodium\pocket-agent'
$prev = "$pkg.previous"
$cli = Join-Path $pkg 'dist\cli.js'
$runKey = 'HKCU:\Software\Microsoft\Windows\CurrentVersion\Run'
$recover = Join-Path $PSScriptRoot 'recover-live.ps1'
# npm's command shims for the package: moved aside with it (npm refuses to replace shims whose
# package is gone: EEXIST, 25 Dec 2026), put back with it.
$shims = @('pocket-agent', 'pocket-agent.cmd', 'pocket-agent.ps1') | ForEach-Object { Join-Path $Prefix $_ }
function ShimsAside { foreach ($f in $shims) { if (Test-Path $f) { Move-Item -Force $f "$f.previous" -ErrorAction Stop } } }
function ShimsBack {
  foreach ($f in $shims) {
    if (Test-Path "$f.previous") { if (Test-Path $f) { Remove-Item -Force $f }; Move-Item -Force "$f.previous" $f -ErrorAction Stop }
  }
}

# A runtime older than 3.17.0 doesn't record the user's choices the Guardian acts on: when one is
# put back, the Guardian is turned off (task removed, process stopped, choice recorded).
function DisableGuardianIfOld {
  $ver = (& $node $cli --version 2>$null | Out-String).Trim()
  if (-not $ver) { return }
  $p = @((($ver -split '-')[0]).Split('.') | ForEach-Object { [int]$_ })
  if ($p[0] -gt 3 -or ($p[0] -eq 3 -and $p[1] -ge 17)) { return }
  $gTask = TaskName 'Pocket Agent Guardian' $AgentHome
  $had = [bool](Get-ScheduledTask -TaskName $gTask -ErrorAction SilentlyContinue)
  Unregister-ScheduledTask -TaskName $gTask -Confirm:$false -ErrorAction SilentlyContinue
  Get-CimInstance Win32_Process -Filter "Name='node.exe'" |
    Where-Object { $_.CommandLine -and $_.CommandLine -match 'guardian\.js' -and $_.CommandLine.Contains($AgentHome) } |
    ForEach-Object { Stop-Process -Id $_.ProcessId -Force -ErrorAction SilentlyContinue }
  $intentFile = Join-Path $AgentHome 'intent.json'
  $i = @{}
  if (Test-Path $intentFile) {
    try { (Get-Content -Raw $intentFile | ConvertFrom-Json).PSObject.Properties | ForEach-Object { $i[$_.Name] = $_.Value } } catch {}
  }
  if ($had -or $i['guardian'] -eq 'on') {
    $i['guardian'] = 'off'
    $i['updatedAt'] = (Get-Date).ToUniversalTime().ToString('o')
    [IO.File]::WriteAllText($intentFile, ($i | ConvertTo-Json), (New-Object Text.UTF8Encoding $false))
    Log "$ver predates the Guardian: Guardian task removed, Guardian stopped, recorded as off"
  }
}

function AgentPids {
  Get-CimInstance Win32_Process -Filter "Name='node.exe'" |
    Where-Object { $_.CommandLine -and $_.CommandLine.Contains($cli) -and $_.CommandLine -match 'cli\.js"?\s+start(\s|$)' -and $_.CommandLine -notmatch '--background' } |
    ForEach-Object { $_.ProcessId }
}
function Online {
  $out = & $node $cli status --json 2>&1
  $script:lastStatus = "exit $LASTEXITCODE`: $((($out | Out-String).Trim() -replace '\s+', ' '))"
  $json = @($out | Where-Object { $_ -is [string] }) -join "`n"
  try { return [bool]($json | ConvertFrom-Json).online } catch { return $false }
}
# Supervised by a supervisor that runs the current supervisor.js: one started after the file was
# last written. An update replaces that file; the supervisor still running the old code then exits
# and the task starts the new one at its next minute, so "supervised" from the old one right after
# an update is about to stop being true (the gap seen in CI on 1 Jan 2027).
function SupervisedByCurrentCode {
  $supJs = Join-Path $AgentHome 'supervisor\supervisor.js'
  if (-not (Test-Path $supJs)) { return $false }
  $written = (Get-Item $supJs).LastWriteTime
  $st = (& $node $cli status --json 2>$null | Out-String) | ConvertFrom-Json -ErrorAction SilentlyContinue
  if (-not ($st -and $st.supervised)) { return $false }
  $procs = @(Get-CimInstance Win32_Process -Filter "Name='node.exe'" |
    Where-Object { $_.CommandLine -and $_.CommandLine.Contains($supJs) })
  return ($procs.Count -gt 0 -and @($procs | Where-Object { $_.CreationDate -le $written }).Count -eq 0)
}
# deploy-result.json: how this deploy ended, from the state at the end (not from the log): written
# last (temp file, then rename), so a reader sees no file or a whole one. Exit codes:
#   0 deployed: $Expect installed, online, supervised by a supervisor running its supervisor.js
#   1 aborted: the safety net could not be registered; nothing was changed
#   2 restored: the previous version is back and online (safety net removed)
#   3 not recovered: not online after the restore (safety net kept: it tries again)
#   4 deployed, not supervised: $Expect online, but no supervisor running its code (safety net removed)
function Complete([string]$outcome, [int]$code, [string]$detail = '') {
  $v = (& $node $cli --version 2>$null | Out-String).Trim()
  $st = (& $node $cli status --json 2>$null | Out-String) | ConvertFrom-Json -ErrorAction SilentlyContinue
  $r = [ordered]@{
    deployId = $deployId; outcome = $outcome; exitCode = $code; detail = $detail; expect = $Expect
    installed = $v; online = [bool]($st -and $st.online); supervised = [bool]($st -and $st.supervised)
    supervisedByCurrentCode = [bool](SupervisedByCurrentCode)
    safetyNet = $(if (Get-ScheduledTask -TaskName $NetTask -ErrorAction SilentlyContinue) { 'kept' } else { 'removed' })
    startedAt = $startedAt; finishedAt = (Get-Date -Format o)
  }
  $json = $r | ConvertTo-Json
  $tmp = "$resultFile.$PID.tmp"
  for ($i = 1; $i -le 40; $i++) {
    try {
      [IO.File]::WriteAllText($tmp, $json, (New-Object Text.UTF8Encoding $false))
      if (Test-Path $resultFile) { [IO.File]::Replace($tmp, $resultFile, $null) } else { [IO.File]::Move($tmp, $resultFile) }
      break
    } catch { Start-Sleep -Milliseconds 50 }
  }
  Log "result: $outcome (exit $code)$(if ($detail) { ": $detail" })"
  exit $code
}
function Step($what, [scriptblock]$do) {
  try { & $do; Log "  ok: $what" } catch { Log "  FAILED: $what ($($_.Exception.Message))" }
}

function Restore($why) {
  Log "RESTORE: $why"
  # Each step on its own: one failing must not stop the others.
  Step 'remove the supervisor task' { Unregister-ScheduledTask -TaskName $supTask -Confirm:$false -ErrorAction Stop }
  Step 'stop the supervisor' {
    Get-CimInstance Win32_Process -Filter "Name='node.exe'" |
      Where-Object { $_.CommandLine -and $_.CommandLine.Contains((Join-Path $AgentHome 'supervisor\supervisor.js')) } |
      ForEach-Object { Stop-Process -Id $_.ProcessId -Force -ErrorAction Stop }
  }
  Step 'stop the new agent' { AgentPids | ForEach-Object { Stop-Process -Id $_ -Force -ErrorAction Stop }; Start-Sleep 2 }
  if (Test-Path $prev) {
    Step 'remove the new install' { if (Test-Path $pkg) { Remove-Item -Recurse -Force $pkg -ErrorAction Stop } }
    Step 'put the previous install back' { Rename-Item $prev (Split-Path $pkg -Leaf) -ErrorAction Stop }
    Step 'put its command shims back' { ShimsBack }
  }
  if ($script:oldRun) { Step 'restore the sign-in entry' { Set-ItemProperty -Path $runKey -Name $RunName -Value $script:oldRun -ErrorAction Stop } }
  Step 'start the previous version' { Start-Process -FilePath $node -ArgumentList "`"$cli`" start --background" -WindowStyle Hidden -ErrorAction Stop }
  $deadline = (Get-Date).AddSeconds(90)
  while (-not (Online) -and (Get-Date) -lt $deadline) { Start-Sleep 2 }
  Log "restored; version $(& $node $cli --version 2>$null); online: $(Online)"
}

$resultFile = Join-Path $AgentHome 'deploy-result.json'
Remove-Item -Force $resultFile -ErrorAction SilentlyContinue
$deployId = [guid]::NewGuid().ToString()
$startedAt = Get-Date -Format o
Log "=== deploy $Tgz (expect $Expect) === id $deployId"
$script:oldRun = (Get-ItemProperty -Path $runKey -Name $RunName -ErrorAction SilentlyContinue).$RunName
Log "current version: $(& $node $cli --version 2>$null); Run entry: $script:oldRun"

# 1. The safety net first, and only continue if it is really there.
try {
  $arg = "-NoProfile -ExecutionPolicy Bypass -File `"$recover`" -AgentHome `"$AgentHome`" -Prefix `"$Prefix`" -RunName `"$RunName`""
  $action = New-ScheduledTaskAction -Execute 'powershell.exe' -Argument $arg
  $triggers = @(
    (New-ScheduledTaskTrigger -Once -At (Get-Date).AddMinutes($NetMinutes)),
    (New-ScheduledTaskTrigger -Once -At (Get-Date).AddMinutes(2 * $NetMinutes))
  )
  $settings = New-ScheduledTaskSettingsSet -StartWhenAvailable -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries
  Register-ScheduledTask -TaskName $NetTask -Action $action -Trigger $triggers -Settings $settings -Force -ErrorAction Stop | Out-Null
  $t = Get-ScheduledTask -TaskName $NetTask -ErrorAction Stop
  Log "safety net '$NetTask' registered: $(($t.Triggers | ForEach-Object { $_.StartBoundary }) -join ', ')"
} catch {
  Log "ABORT: could not register the safety net ($($_.Exception.Message)); nothing was changed"
  Complete 'aborted' 1 $_.Exception.Message
}

# A stop from the app that keeps chats is recorded as 'stopped-keep-chats' (3.18.2 on). A runtime
# before that (the one installed now, whose own update runs below, or the one put back on a
# failure) reads it as running and would start the agent: record it as 3.18.x did (stopped +
# keepChats), which every version reads as stopped. See src/desired-state.ts (forOlderRuntime).
$desiredFile0 = Join-Path $AgentHome 'desired-state.json'
if (Test-Path $desiredFile0) {
  try {
    $ds0 = Get-Content -Raw $desiredFile0 | ConvertFrom-Json
    if ($ds0.state -eq 'stopped-keep-chats') {
      $ds0.state = 'stopped'
      $ds0 | Add-Member -NotePropertyName reason -NotePropertyValue 'user_stop' -Force
      $ds0 | Add-Member -NotePropertyName keepChats -NotePropertyValue $true -Force
      [IO.File]::WriteAllText($desiredFile0, ($ds0 | ConvertTo-Json), (New-Object Text.UTF8Encoding $false))
      Log 'the stop (chats kept) is recorded so that any version reads it'
    }
  } catch { Log "could not read desired-state.json: $($_.Exception.Message)" }
}

if ($ViaUpdate) {
  # 2'. The installed agent's own safe update, run here (outside any Pocket Agent chat).
  & $node $cli update --package $Tgz 2>&1 | ForEach-Object { Log "  update: $_" }
  $deadline = (Get-Date).AddSeconds(120)
  $ok = $false
  while ((Get-Date) -lt $deadline) {
    $st = (& $node $cli status --json 2>$null | Out-String) | ConvertFrom-Json -ErrorAction SilentlyContinue
    if ($st -and $st.online -and $st.version -eq $Expect) { $ok = $true; break }
    Start-Sleep 2
  }
  if ($ok) {
    Log "ONLINE with $Expect (supervised: $($st.supervised))"
    # New supervisor code: the old supervisor exits and the task starts the new one (within a
    # minute). Wait for that one, not for the old one's lock (held until the moment it exits).
    $deadline = (Get-Date).AddSeconds(150)
    $sup = SupervisedByCurrentCode
    while (-not $sup -and (Get-Date) -lt $deadline) { Start-Sleep 3; $sup = SupervisedByCurrentCode }
    Log "supervised: $sup (by a supervisor running the current supervisor.js)"
    Unregister-ScheduledTask -TaskName $NetTask -Confirm:$false -ErrorAction SilentlyContinue
    Log 'safety net removed; done'
    if ($sup) { Complete 'deployed' 0 } else { Complete 'deployed-unsupervised' 4 'no supervisor running the current supervisor.js within 150 s' }
  } else {
    $v = (& $node $cli --version 2>$null | Out-String).Trim()
    Log "not online with $Expect (installed: $v); the update put back what it could"
    DisableGuardianIfOld
    $deadline = (Get-Date).AddSeconds(120)
    $back = $false
    while ($v -ne $Expect -and -not $back -and (Get-Date) -lt $deadline) { $back = Online; if (-not $back) { Start-Sleep 3 } }
    if ($back) {
      Unregister-ScheduledTask -TaskName $NetTask -Confirm:$false -ErrorAction SilentlyContinue
      Log 'previous version online: safety net removed'
      Complete 'restored' 2 "$Expect did not come online; the update put back $v"
    } else {
      Log 'safety net kept'
      Complete 'not-recovered' 3 "not online (installed: $v; last status: $script:lastStatus)"
    }
  }
}

try {
  # 2. Stop the old agent (it has no clean-shutdown endpoint: this is what `pocket-agent stop` did).
  $old = @(AgentPids)
  foreach ($p in $old) { Log "stopping agent $p"; Stop-Process -Id $p -Force -ErrorAction Stop }
  Start-Sleep 3
  # 3. Set the live install aside, install the new one, check that it runs.
  if (Test-Path $prev) { Remove-Item -Recurse -Force $prev -ErrorAction Stop }
  foreach ($f in $shims) { if (Test-Path "$f.previous") { Remove-Item -Force "$f.previous" } }
  Rename-Item $pkg (Split-Path $prev -Leaf) -ErrorAction Stop
  ShimsAside
  Log 'live install moved aside'
  # Twice at most: a virus scanner holding a fresh file can fail the first attempt.
  for ($i = 1; $i -le 2; $i++) {
    & $node $npmCli install -g $Tgz --no-fund --no-audit --loglevel=error 2>&1 | ForEach-Object { Log "  npm: $_" }
    $v = (& $node $cli --version 2>$null | Out-String).Trim()
    if ($v -eq $Expect) { break }
    Log "  install attempt $i gave '$v'"
    Start-Sleep 5
  }
  if ($v -ne $Expect) { throw "new version answered '$v'" }
  Log "installed $v"
  # 4. Supervision (replaces the Run entry), start, wait online.
  & $node $cli autostart enable 2>&1 | ForEach-Object { Log "  $_" }
  if (-not (Get-ScheduledTask -TaskName $supTask -ErrorAction SilentlyContinue)) { throw 'supervision was not set up' }
  & $node $cli start --background 2>&1 | ForEach-Object { Log "  $_" }
  $deadline = (Get-Date).AddSeconds(120)
  while (-not (Online)) { if ((Get-Date) -gt $deadline) { throw "not online within 2 minutes (last status: $script:lastStatus)" }; Start-Sleep 2 }
  # One start mechanism, not two: the supervisor task replaces the old sign-in entry.
  Remove-ItemProperty -Path $runKey -Name $RunName -ErrorAction SilentlyContinue
  Log "ONLINE with $v; supervised by task '$supTask'"
  Unregister-ScheduledTask -TaskName $NetTask -Confirm:$false -ErrorAction SilentlyContinue
  Log 'safety net removed; done'
  $deadline = (Get-Date).AddSeconds(150)
  $sup = SupervisedByCurrentCode
  while (-not $sup -and (Get-Date) -lt $deadline) { Start-Sleep 3; $sup = SupervisedByCurrentCode }
  Log "supervised: $sup (by a supervisor running the current supervisor.js)"
  $deployed = $true
} catch {
  $why = $_.Exception.Message
  Restore $why
  # The safety net stays unless the restored version is really online.
  if (Online) {
    Unregister-ScheduledTask -TaskName $NetTask -Confirm:$false -ErrorAction SilentlyContinue
    Log 'safety net removed (restored and online)'
    Complete 'restored' 2 $why
  } else {
    Log 'safety net kept: not online after the restore'
    Complete 'not-recovered' 3 "$why; restored version not online (last status: $script:lastStatus)"
  }
}
if ($deployed) {
  if ($sup) { Complete 'deployed' 0 } else { Complete 'deployed-unsupervised' 4 'no supervisor running the current supervisor.js within 150 s' }
}
