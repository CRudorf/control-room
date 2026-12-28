# Windows: installs this checkout's last commit apart from it (ADR 0005) and runs one project's control room.
#   powershell -File bin/run.ps1 -Project <name>          install and start, replacing the one running
#   powershell -File bin/run.ps1 -Project <name> -Stop    stop it
param([Parameter(Mandatory = $true)][string]$Project, [switch]$Stop)
$ErrorActionPreference = 'Stop'
$repo = Split-Path $PSScriptRoot -Parent
$support = Join-Path $HOME 'Library\Application Support\control-room'
$app = Join-Path $support 'app'
$logs = Join-Path $HOME "Library\Logs\control-room-$Project"
$pidFile = Join-Path $support "$Project.pid"
$map = Get-Content -Raw (Join-Path $HOME '.config\control-room\projects.json') | ConvertFrom-Json
$conf = $map.projects.$Project
if (-not $conf) { throw "no project named $Project in projects.json" }
$port = if ($conf.port) { $conf.port } else { 4777 }
$bun = (Get-Command bun -ErrorAction SilentlyContinue).Source
if (-not $bun) { throw 'bun is not on PATH' }

# Only the server this script started: its pid, and still a control room.
if (Test-Path $pidFile) {
  $old = Get-CimInstance Win32_Process -Filter "ProcessId = $([int](Get-Content $pidFile))"
  if ($old -and $old.CommandLine -match 'src[\\/]server[\\/]main\.ts') { Stop-Process -Id $old.ProcessId -Force; Wait-Process -Id $old.ProcessId -ErrorAction SilentlyContinue }
  Remove-Item $pidFile
}
if ($Stop) { "stopped $Project"; return }
$taken = Get-NetTCPConnection -State Listen -LocalPort $port -ErrorAction SilentlyContinue
if ($taken) { throw "port $port is in use by process $($taken[0].OwningProcess)" }

function Invoke-Git { & git @args; if ($LASTEXITCODE) { throw "git $($args -join ' ') failed" } }
New-Item -ItemType Directory -Force $support, $logs | Out-Null
$commit = (Invoke-Git -C $repo rev-parse HEAD)
if (-not (Test-Path (Join-Path $app '.git'))) { Invoke-Git clone -q --no-checkout $repo $app }
Invoke-Git -C $app fetch -q $repo HEAD
Invoke-Git -C $app reset -q --hard $commit
& $bun install --cwd $app --frozen-lockfile --silent
if ($LASTEXITCODE) { throw 'bun install failed' }

$env:CR_PROJECT = $Project
$env:CR_DEV = $null
$p = Start-Process $bun -ArgumentList 'src/server/main.ts' -WorkingDirectory $app -WindowStyle Hidden -PassThru `
  -RedirectStandardOutput (Join-Path $logs 'server.log') -RedirectStandardError (Join-Path $logs 'error.log')
Set-Content $pidFile $p.Id
for ($i = 0; $i -lt 60; $i++) {
  if ($p.HasExited) { throw "it stopped while starting. See $logs\error.log" }
  if (Get-NetTCPConnection -State Listen -LocalPort $port -ErrorAction SilentlyContinue) { "running $Project from $($commit.Substring(0, 7)): http://127.0.0.1:$port  (logs: $logs)"; return }
  Start-Sleep -Milliseconds 500
}
throw "it isn't answering on port $port yet. See $logs"
