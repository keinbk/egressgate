# tools/gate_install.ps1 — turn on enforcement: run the gate under a separate account.
#
#   powershell -ExecutionPolicy Bypass -File tools\gate_install.ps1            show the plan
#   powershell -ExecutionPolicy Bypass -File tools\gate_install.ps1 -Apply     do it
#
# What it does (only with -Apply, as administrator):
#   1. creates local user egressgate-svc (no interactive logon);
#   2. moves gate data to C:\ProgramData\EgressGate (keys, state, certificates);
#   3. sets rights: administrators and the service have full access, the agent has none;
#   4. registers "EgressGate" scheduled task: gate_server.js under egressgate-svc at boot;
#   5. on the agent side only its own key and data\gate.json remain.
#
# Why: signing and state must be out of reach of whoever asks for release. While the
# system key is readable by the agent process, every signature is its own signature.
#
# Keep this file ASCII-only: Windows PowerShell 5.1 reads UTF-8 without BOM as ANSI.
param(
  [switch]$Apply,
  [string]$ServiceUser = 'egressgate-svc',
  [string]$DataDir = 'C:\ProgramData\EgressGate',
  [int]$Port = 8098,
  [string]$AgentUser = "$env:USERDOMAIN\$env:USERNAME"
)

$ErrorActionPreference = 'Stop'
$Root = Split-Path -Parent $PSScriptRoot
$SrcData = Join-Path $Root 'data'
$SrcCerts = Join-Path $Root 'certs'

function Show-Plan {
  Write-Host 'Enforcement plan:' -ForegroundColor Cyan
  Write-Host "  1. service account: $ServiceUser (no interactive logon)"
  Write-Host "  2. gate data:       $DataDir\data  (copy from $SrcData)"
  Write-Host "     certificates:    $DataDir\certs (copy from $SrcCerts)"
  Write-Host "  3. rights:          $ServiceUser + Administrators full; $AgentUser no access to $DataDir"
  Write-Host "  4. task:            at startup: node tools\gate_server.js --port $Port"
  Write-Host "  5. agent side:      data\gate.json {url, id}; release only via gate_client.js"
  Write-Host ''
  Write-Host 'Nothing changed. Run with -Apply to do it.' -ForegroundColor Yellow
}

if (-not $Apply) { Show-Plan; exit 0 }

$principalCtx = [Security.Principal.WindowsPrincipal][Security.Principal.WindowsIdentity]::GetCurrent()
if (-not $principalCtx.IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)) {
  Write-Host 'Administrator rights are required.' -ForegroundColor Red
  exit 5
}

# 1. service account
if (-not (Get-LocalUser -Name $ServiceUser -ErrorAction SilentlyContinue)) {
  $chars = (48..57) + (65..90) + (97..122)
  $plain = -join ($chars | Get-Random -Count 32 | ForEach-Object { [char]$_ })
  $secure = ConvertTo-SecureString $plain -AsPlainText -Force
  New-LocalUser -Name $ServiceUser -Password $secure -PasswordNeverExpires -UserMayNotChangePassword `
    -Description 'EgressGate release gate' -AccountNeverExpires | Out-Null
  Write-Host "created user $ServiceUser (password is not stored: the task keeps the credential)"
} else {
  Write-Host "user $ServiceUser already exists"
}

# 2. directories and data copy
foreach ($d in @($DataDir, (Join-Path $DataDir 'data'), (Join-Path $DataDir 'certs'))) {
  New-Item -ItemType Directory -Force -Path $d | Out-Null
}
if (Test-Path $SrcData) {
  Copy-Item -Path (Join-Path $SrcData '*') -Destination (Join-Path $DataDir 'data') -Recurse -Force -ErrorAction SilentlyContinue
}
if (Test-Path $SrcCerts) {
  Copy-Item -Path (Join-Path $SrcCerts '*') -Destination (Join-Path $DataDir 'certs') -Recurse -Force -ErrorAction SilentlyContinue
}
Write-Host "data copied to $DataDir"

# 3. rights: the agent must not read keys or write state
$svc = New-Object System.Security.Principal.NTAccount($ServiceUser)
$adm = New-Object System.Security.Principal.NTAccount('BUILTIN\Administrators')
$acl = New-Object System.Security.AccessControl.DirectorySecurity
$acl.SetAccessRuleProtection($true, $false)
foreach ($id in @($adm, $svc)) {
  $rule = New-Object System.Security.AccessControl.FileSystemAccessRule($id, 'FullControl', 'ContainerInherit,ObjectInherit', 'None', 'Allow')
  $acl.AddAccessRule($rule)
}
Set-Acl -Path $DataDir -AclObject $acl

$agent = New-Object System.Security.Principal.NTAccount($AgentUser)
$deny = New-Object System.Security.AccessControl.FileSystemAccessRule($agent, 'FullControl', 'ContainerInherit,ObjectInherit', 'None', 'Deny')
foreach ($sub in @((Join-Path $DataDir 'data'), (Join-Path $DataDir 'certs'))) {
  $a = Get-Acl $sub
  $a.AddAccessRule($deny)
  Set-Acl -Path $sub -AclObject $a
}
$rootAcl = Get-Acl $DataDir
$rootAcl.AddAccessRule((New-Object System.Security.AccessControl.FileSystemAccessRule($agent, 'ReadAndExecute', 'Allow')))
Set-Acl -Path $DataDir -AclObject $rootAcl
Write-Host "rights set: $AgentUser has no access to gate data"

# 4. scheduled task: the gate starts at boot without a logged-in user
$node = (Get-Command node).Source
$script = Join-Path $Root 'tools\gate_server.js'
$action = New-ScheduledTaskAction -Execute $node -Argument ('"{0}" --port {1}' -f $script, $Port) -WorkingDirectory $Root
$trigger = New-ScheduledTaskTrigger -AtStartup
$taskPrincipal = New-ScheduledTaskPrincipal -UserId $ServiceUser -LogonType Password -RunLevel Limited
$settings = New-ScheduledTaskSettingsSet -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries -RestartCount 3 -RestartInterval (New-TimeSpan -Minutes 1)
try {
  Register-ScheduledTask -TaskName 'EgressGate' -Action $action -Trigger $trigger -Principal $taskPrincipal -Settings $settings -Force | Out-Null
  Write-Host 'scheduled task EgressGate registered (starts at boot)'
} catch {
  Write-Host "could not register the task with a service password: $($_.Exception.Message)" -ForegroundColor Yellow
  Write-Host "start it manually as $ServiceUser (for example via Task Scheduler)" -ForegroundColor Yellow
}

# 5. agent side configuration
$agentGate = Join-Path $SrcData 'gate.json'
if (-not (Test-Path $agentGate)) {
  New-Item -ItemType Directory -Force -Path $SrcData | Out-Null
  $obj = @{ url = "http://127.0.0.1:$Port"; id = '' }
  [System.IO.File]::WriteAllText($agentGate, ($obj | ConvertTo-Json), (New-Object System.Text.UTF8Encoding($false)))
}
Write-Host ''
Write-Host 'Next:' -ForegroundColor Cyan
Write-Host "  - put the agent id into $agentGate (issue identity on the service side, copy the .key to the agent)"
Write-Host '  - release via tools\gate_client.js, not firewall.js'
Write-Host '  - check: node tools\gate_client.js status'
