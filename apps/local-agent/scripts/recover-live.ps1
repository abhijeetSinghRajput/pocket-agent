# Safety net for deploy-live.ps1, run by the one-shot "Pocket Agent recovery" tasks. If an agent is
# running, it does nothing. Otherwise it puts the previous install back (if the new one doesn't
# run), restores the sign-in entry, and starts the agent.
param(
  [string]$AgentHome = (Join-Path $env:APPDATA 'PocketAgent'),
  [string]$Prefix = (Join-Path $env:APPDATA 'npm'),
  [string]$RunName = 'PocketAgent'
)
$home_ = $AgentHome
if ($AgentHome -ne (Join-Path $env:APPDATA 'PocketAgent')) { $env:POCKET_AGENT_HOME = $AgentHome }
$log = Join-Path $home_ 'deploy.log'
# Appends one line to the log. Not Add-Content: Windows PowerShell 5.1's Add-Content shares the file
# badly with readers and, on a short sharing conflict (seen after writes, also with a reader such as
# the Guardian's diagnostics or a rehearsal), drops the line without stopping the script: deploys
# that worked left logs without their "ONLINE" and "done" lines (1 Jan 2027). Shared append, retried.
function Log($m) {
  $bytes = [Text.Encoding]::UTF8.GetBytes("$(Get-Date -Format o) recover: $m`r`n")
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
$pkg = Join-Path $Prefix 'node_modules\@mrcodium\pocket-agent'
$prev = "$pkg.previous"
$cli = Join-Path $pkg 'dist\cli.js'
# A runtime older than 3.17.0 doesn't record the user's choices the Guardian acts on: when one is
# put back, the Guardian is turned off (task removed, process stopped, choice recorded).
function DisableGuardianIfOld {
  $ver = (& $node $cli --version 2>$null | Out-String).Trim()
  if (-not $ver) { return }
  $p = @((($ver -split '-')[0]).Split('.') | ForEach-Object { [int]$_ })
  if ($p[0] -gt 3 -or ($p[0] -eq 3 -and $p[1] -ge 17)) { return }
  $gTask = TaskName 'Pocket Agent Guardian' $home_
  $had = [bool](Get-ScheduledTask -TaskName $gTask -ErrorAction SilentlyContinue)
  Unregister-ScheduledTask -TaskName $gTask -Confirm:$false -ErrorAction SilentlyContinue
  Get-CimInstance Win32_Process -Filter "Name='node.exe'" |
    Where-Object { $_.CommandLine -and $_.CommandLine -match 'guardian\.js' -and $_.CommandLine.Contains($home_) } |
    ForEach-Object { Stop-Process -Id $_.ProcessId -Force -ErrorAction SilentlyContinue }
  $intentFile = Join-Path $home_ 'intent.json'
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
$running = Get-CimInstance Win32_Process -Filter "Name='node.exe'" |
  Where-Object { $_.CommandLine -and $_.CommandLine.Contains($cli) -and $_.CommandLine -match 'cli\.js"?\s+start(\s|$)' -and $_.CommandLine -notmatch '--background' }
if ($running) { Log "agent running (PID $($running[0].ProcessId)); nothing to do"; exit 0 }
# Never override what the user chose, or a recovery already under way.
$desiredFile = Join-Path $home_ 'desired-state.json'
if (Test-Path $desiredFile) {
  try {
    $ds = Get-Content -Raw $desiredFile | ConvertFrom-Json
    # 'stopped-keep-chats': a stop from the app that keeps chats running (3.18.2 on): stopped too.
    if ($ds.state -eq 'stopped' -or $ds.state -eq 'stopped-keep-chats') { Log "Pocket Agent is stopped on purpose ($($ds.state), $($ds.reason)); nothing to do"; exit 0 }
  } catch {}
}
if (Test-Path (Join-Path $home_ 'guardian\state\recovery.json')) { Log 'a Guardian rollback is in progress; nothing to do'; exit 0 }
$intentFile0 = Join-Path $home_ 'intent.json'
$supervisionOff = $false
if (Test-Path $intentFile0) { try { $supervisionOff = ((Get-Content -Raw $intentFile0 | ConvertFrom-Json).supervision -eq 'off') } catch {} }
$v = $null
if (Test-Path $cli) { $v = & $node $cli --version 2>$null }
if (-not $v -and (Test-Path $prev)) {
  Log 'installed version does not run: putting the previous install back'
  if (Test-Path $pkg) { Remove-Item -Recurse -Force $pkg }
  Rename-Item $prev (Split-Path $pkg -Leaf)
  foreach ($n in @('pocket-agent', 'pocket-agent.cmd', 'pocket-agent.ps1')) {
    $f = Join-Path $Prefix $n
    if (Test-Path "$f.previous") { if (Test-Path $f) { Remove-Item -Force $f }; Move-Item -Force "$f.previous" $f }
  }
}
# An update that was cut short leaves automatic starts paused: lift that, the supervisor starts it.
$desired = Join-Path $home_ 'desired-state.json'
if (Test-Path $desired) {
  try {
    $d = Get-Content -Raw $desired | ConvertFrom-Json
    if ($d.PSObject.Properties.Name -contains 'pauseUntil') {
      $d.PSObject.Properties.Remove('pauseUntil')
      [IO.File]::WriteAllText($desired, ($d | ConvertTo-Json), (New-Object Text.UTF8Encoding $false))
      Log 'lifted the update pause'
    }
  } catch {}
}
DisableGuardianIfOld
$runKey = 'HKCU:\Software\Microsoft\Windows\CurrentVersion\Run'
$conhost = Join-Path $env:SystemRoot 'System32\conhost.exe'
# The sign-in entry only where there is no supervisor task (deploy-live removes it on purpose when there is one).
$supTaskName = if ([IO.Path]::GetFullPath($home_).ToLower() -eq [IO.Path]::GetFullPath((Join-Path $env:APPDATA 'PocketAgent')).ToLower()) { 'Pocket Agent' } else { $null }
$hasTask = $supTaskName -and (Get-ScheduledTask -TaskName $supTaskName -ErrorAction SilentlyContinue)
if (-not $hasTask -and -not $supervisionOff) { Set-ItemProperty -Path $runKey -Name $RunName -Value "`"$conhost`" --headless `"$node`" `"$cli`" start --background" }
Start-Process -FilePath $node -ArgumentList "`"$cli`" start --background" -WindowStyle Hidden
Log "started the agent ($(& $node $cli --version 2>$null))"
