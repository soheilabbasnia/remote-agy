# remote-agy installer for Windows (PowerShell)
# Usage:
#   .\install.ps1          # Interactive mode
#   .\install.ps1 -Join    # Join an existing remote-agy Worker
#   .\install.ps1 -Full    # Full Cloudflare Worker setup

param(
  [switch]$Join,
  [switch]$Full
)

$ErrorActionPreference = "Stop"
$ScriptDir = Split-Path -Parent $MyInvocation.MyCommand.Path
Set-Location $ScriptDir

Write-Host ""
Write-Host "======================================================================"
Write-Host "  remote-agy Installer (Windows / PowerShell)"
Write-Host "======================================================================"
Write-Host ""

# 1. Check Node.js >= 20
$nodeCmd = Get-Command node -ErrorAction SilentlyContinue
if (-not $nodeCmd) {
  Write-Error "Node.js >= 20 is required. Install from https://nodejs.org and re-run .\install.ps1."
  exit 1
}
$nodeMajor = [int](node -p "process.versions.node.split('.')[0]")
if ($nodeMajor -lt 20) {
  Write-Error "Node.js >= 20 is required (detected v$nodeMajor)."
  exit 1
}
Write-Host "[+] Node.js $(node -v) detected"

# 2. Install & build
Write-Host "[*] Installing npm dependencies..."
npm install

Write-Host "[*] Building remote-agy packages..."
npm run build

# 3. Link `ragy` into npm global bin (immediately available in this terminal)
Write-Host "[*] Linking ``ragy`` CLI globally..."
npm link --workspace=@remote-agy/agent
if (Get-Command ragy -ErrorAction SilentlyContinue) {
  Write-Host "[+] ``ragy`` is ready in this terminal!"
} else {
  $npmPrefix = (npm prefix -g).Trim()
  $env:PATH = "$npmPrefix;$env:PATH"
  Write-Host "[+] Added $npmPrefix to current terminal PATH."
}

# 4. Run setup or join
$CliJs = Join-Path $ScriptDir "packages\agent\dist\cli.js"
if (-not $Join -and -not $Full) {
  Write-Host ""
  Write-Host "Choose setup mode:"
  Write-Host "  1) Full setup — deploy panel & auto-pair (default)"
  Write-Host "  2) Join an existing remote-agy panel (enter Worker URL)"
  $choice = Read-Host "Select [1/2] (default: 1)"
  if ($choice -eq "2") { $Join = $true } else { $Full = $true }
}

if ($Full) {
  node $CliJs setup
} else {
  node $CliJs init --bootstrap
}

Write-Host "[*] Verifying with ``ragy doctor``..."
node $CliJs doctor

# 5. Open panel URL in browser if configured
$configPath = Join-Path $HOME ".ragy\config.json"
if (Test-Path $configPath) {
  try {
    $cfg = Get-Content $configPath -Raw | ConvertFrom-Json
    if ($cfg.workerUrl) {
      Write-Host ""
      Write-Host "  Panel URL : $($cfg.workerUrl)"
      Write-Host "  Opening panel in your browser..."
      Start-Process $cfg.workerUrl
    }
  } catch {
    # ignore
  }
}

Write-Host ""
Write-Host "======================================================================"
Write-Host "  Installation complete!"
Write-Host "  ``ragy`` is ready to use in this terminal."
Write-Host "  Next: sign in with your username & password to launch the Setup Wizard."
Write-Host "======================================================================"
Write-Host ""
