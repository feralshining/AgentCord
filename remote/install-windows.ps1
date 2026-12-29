<#
.SYNOPSIS
  Universal Windows auto-restart installer for AgentCord Remote Node.
  Works on any Windows 10/11 PC (Home or Pro) without requiring UAC admin rights.

.DESCRIPTION
  Downloads remote-node.mjs and supervisor.mjs from the AgentCord Hub, writes
  node.env.json (without hardcoding versioned WindowsApps Codex paths so Store
  updates auto-heal), registers a persistent AtLogOn Scheduled Task (with a
  Startup-folder VBS fallback if Task Scheduler registration is restricted),
  and starts/verifies the node immediately.
#>
[CmdletBinding()]
param(
  [Parameter(Mandatory = $true)][string]$HubUrl,
  [Parameter(Mandatory = $true)][string]$Token,
  [string]$Bind = '0.0.0.0',
  [int]$Port = 4871,
  [string]$Cwd = '',
  [string]$TaskName = 'AgentCordRemoteNode'
)

$ErrorActionPreference = 'Stop'

function Resolve-NodeExe {
  $cmd = Get-Command node.exe -ErrorAction SilentlyContinue
  if ($cmd -and $cmd.Source -and (Test-Path -LiteralPath $cmd.Source -PathType Leaf)) {
    return $cmd.Source
  }
  $candidates = @(
    (Join-Path $env:ProgramFiles 'nodejs\node.exe'),
    (Join-Path ${env:ProgramFiles(x86)} 'nodejs\node.exe'),
    (Join-Path $env:LOCALAPPDATA 'Programs\nodejs\node.exe'),
    (Join-Path $env:LOCALAPPDATA 'Programs\REA\node.exe'),
    (Join-Path $env:USERPROFILE '.volta\bin\node.exe')
  )
  foreach ($c in $candidates) {
    if ($c -and (Test-Path -LiteralPath $c -PathType Leaf)) { return $c }
  }
  $nvmDir = Join-Path $env:APPDATA 'nvm'
  if (Test-Path -LiteralPath $nvmDir -PathType Container) {
    $nvmHit = Get-ChildItem -LiteralPath $nvmDir -Filter 'node.exe' -File -Recurse -ErrorAction SilentlyContinue |
      Sort-Object LastWriteTime -Descending | Select-Object -First 1
    if ($nvmHit) { return $nvmHit.FullName }
  }
  throw 'Node.js (node.exe) was not found. Install Node.js 20+ (https://nodejs.org) and re-run.'
}

function Write-Utf8NoBom([string]$Path, [string]$Content) {
  $utf8NoBom = New-Object System.Text.UTF8Encoding($false)
  [System.IO.File]::WriteAllText($Path, $Content, $utf8NoBom)
}

function Download-Atomic([string]$Url, [string]$DestPath, [hashtable]$Headers) {
  $tmp = "$DestPath.tmp-$PID"
  Invoke-WebRequest -UseBasicParsing -Headers $Headers -Uri $Url -OutFile $tmp -TimeoutSec 30
  if (-not (Test-Path -LiteralPath $tmp -PathType Leaf) -or (Get-Item -LiteralPath $tmp).Length -lt 100) {
    throw "Downloaded file appears empty or truncated: $Url"
  }
  Move-Item -LiteralPath $tmp -Destination $DestPath -Force
}

$baseUrl = $HubUrl.TrimEnd('/')
$headers = @{ Authorization = "Bearer $Token" }
$nodeExe = Resolve-NodeExe

$installDir = Join-Path $env:USERPROFILE '.agent-cord'
if (-not (Test-Path -LiteralPath $installDir -PathType Container)) {
  New-Item -ItemType Directory -Path $installDir -Force | Out-Null
}

$remoteNodePath = Join-Path $installDir 'remote-node.mjs'
$supervisorPath = Join-Path $installDir 'supervisor.mjs'
$envJsonPath = Join-Path $installDir 'node.env.json'
$startPs1Path = Join-Path $installDir 'start-node.ps1'

# 1. Download latest remote-node.mjs and supervisor.mjs atomically
Download-Atomic "$baseUrl/setup/remote-node.mjs" $remoteNodePath $headers
Download-Atomic "$baseUrl/setup/supervisor.mjs" $supervisorPath $headers

# 2. Preserve existing CWD if updating an existing install without explicit -Cwd
$effectiveCwd = $Cwd
if (-not $effectiveCwd -and (Test-Path -LiteralPath $envJsonPath -PathType Leaf)) {
  try {
    $prev = Get-Content -LiteralPath $envJsonPath -Raw -Encoding UTF8 | ConvertFrom-Json
    if ($prev.AGENT_CORD_CWD -and (Test-Path -LiteralPath $prev.AGENT_CORD_CWD -PathType Container)) {
      $effectiveCwd = [string]$prev.AGENT_CORD_CWD
    }
  } catch {}
}
if (-not $effectiveCwd) {
  $docs = Join-Path $env:USERPROFILE 'Documents'
  $effectiveCwd = if (Test-Path -LiteralPath $docs -PathType Container) { $docs } else { $env:USERPROFILE }
}

# Intentionally omit AGENT_CORD_CODEX_BIN so remote-node.mjs always auto-discovers the latest Codex AppX/CLI
$envPayload = [ordered]@{
  AGENT_CORD_HUB_URL = $baseUrl
  AGENT_CORD_TOKEN   = $Token
  AGENT_CORD_BIND    = $Bind
  AGENT_CORD_PORT    = [string]$Port
  AGENT_CORD_CWD     = $effectiveCwd
} | ConvertTo-Json -Depth 4
Write-Utf8NoBom $envJsonPath $envPayload

# 3. Write hidden launcher script used by Task Scheduler / Startup fallback
$escapedNodeExe = $nodeExe.Replace("'", "''")
$startPs1 = @"
`$ErrorActionPreference = 'Continue'
`$dir = Join-Path `$env:USERPROFILE '.agent-cord'
`$nodeExe = '$escapedNodeExe'
if (-not (Test-Path -LiteralPath `$nodeExe -PathType Leaf)) {
  `$cmd = Get-Command node.exe -ErrorAction SilentlyContinue
  if (`$cmd) { `$nodeExe = `$cmd.Source }
}
`$supPath = Join-Path `$dir 'supervisor.mjs'
Start-Process -FilePath `$nodeExe -ArgumentList @(`$supPath) -WindowStyle Hidden -Wait
"@
Write-Utf8NoBom $startPs1Path $startPs1

# 4. Stop any previous supervisor / remote-node instances cleanly
$oldProcs = Get-CimInstance Win32_Process -Filter "Name='node.exe'" -ErrorAction SilentlyContinue |
  Where-Object { $_.CommandLine -like '*\.agent-cord\supervisor.mjs*' -or $_.CommandLine -like '*\.agent-cord\remote-node.mjs*' }
foreach ($p in @($oldProcs)) {
  try { Stop-Process -Id $p.ProcessId -Force -ErrorAction SilentlyContinue } catch {}
}
Start-Sleep -Milliseconds 600

# 5. Register persistent AtLogOn Scheduled Task (zero UAC required), with Startup-folder fallback
$psExe = Join-Path $env:SystemRoot 'System32\WindowsPowerShell\v1.0\powershell.exe'
if (-not (Test-Path -LiteralPath $psExe -PathType Leaf)) { $psExe = 'powershell.exe' }
$taskArgs = "-NoProfile -WindowStyle Hidden -ExecutionPolicy Bypass -File `"$startPs1Path`""
$autostartMode = 'ScheduledTask'
$startupVbsPath = Join-Path ([Environment]::GetFolderPath('Startup')) "$TaskName.vbs"

try {
  $action = New-ScheduledTaskAction -Execute $psExe -Argument $taskArgs
  $trigger = New-ScheduledTaskTrigger -AtLogOn -User "$env:USERDOMAIN\$env:USERNAME"
  $principal = New-ScheduledTaskPrincipal -UserId "$env:USERDOMAIN\$env:USERNAME" -LogonType Interactive -RunLevel Limited
  $settings = New-ScheduledTaskSettingsSet `
    -AllowStartIfOnBatteries `
    -DontStopIfGoingOnBatteries `
    -StartWhenAvailable `
    -MultipleInstances IgnoreNew `
    -ExecutionTimeLimit ([TimeSpan]::Zero) `
    -RestartCount 999 `
    -RestartInterval (New-TimeSpan -Minutes 1)

  Register-ScheduledTask -TaskName $TaskName -Action $action -Trigger $trigger -Principal $principal -Settings $settings -Force | Out-Null
  if (Test-Path -LiteralPath $startupVbsPath -PathType Leaf) {
    Remove-Item -LiteralPath $startupVbsPath -Force -ErrorAction SilentlyContinue
  }
  Start-ScheduledTask -TaskName $TaskName
} catch {
  $autostartMode = 'StartupFolderFallback'
  $vbs = "CreateObject(""WScript.Shell"").Run ""$psExe $taskArgs"", 0, False"
  Write-Utf8NoBom $startupVbsPath $vbs
  Start-Process -FilePath $psExe -ArgumentList $taskArgs -WindowStyle Hidden
}

# 6. Wait for /health and report concrete verification
$health = $null
for ($i = 0; $i -lt 30; $i++) {
  Start-Sleep -Milliseconds 500
  try {
    $resp = Invoke-RestMethod -Headers $headers -Uri "http://127.0.0.1:$Port/health" -TimeoutSec 3
    if ($resp -and $resp.ok) {
      $health = $resp
      break
    }
  } catch {}
}

$hash = (Get-FileHash -Algorithm SHA256 -LiteralPath $remoteNodePath).Hash.ToLower()
[ordered]@{
  ok             = [bool]($health -and $health.ok)
  hostname       = $env:COMPUTERNAME
  autostartMode  = $autostartMode
  taskName       = $TaskName
  nodeExe        = $nodeExe
  remoteNodeHash = $hash
  codexBin       = if ($health) { $health.codexBin } else { $null }
  codexVersion   = if ($health) { $health.codexVersion } else { $null }
  port           = $Port
  cwd            = $effectiveCwd
} | ConvertTo-Json -Depth 4
