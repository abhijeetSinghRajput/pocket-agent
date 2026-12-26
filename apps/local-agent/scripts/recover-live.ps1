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
function Log($m) { "$(Get-Date -Format o) recover: $m" | Add-Content -Path $log -Encoding utf8 }
$node = (Get-Command node.exe).Source
$pkg = Join-Path $Prefix 'node_modules\@mrcodium\pocket-agent'
$prev = "$pkg.previous"
$cli = Join-Path $pkg 'dist\cli.js'
$running = Get-CimInstance Win32_Process -Filter "Name='node.exe'" |
  Where-Object { $_.CommandLine -and $_.CommandLine.Contains($cli) -and $_.CommandLine -match 'cli\.js"?\s+start(\s|$)' -and $_.CommandLine -notmatch '--background' }
if ($running) { Log "agent running (PID $($running[0].ProcessId)); nothing to do"; exit 0 }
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
$runKey = 'HKCU:\Software\Microsoft\Windows\CurrentVersion\Run'
$conhost = Join-Path $env:SystemRoot 'System32\conhost.exe'
Set-ItemProperty -Path $runKey -Name $RunName -Value "`"$conhost`" --headless `"$node`" `"$cli`" start --background"
Start-Process -FilePath $node -ArgumentList "`"$cli`" start --background" -WindowStyle Hidden
Log "started the agent ($(& $node $cli --version 2>$null))"
