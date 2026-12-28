param(
  [string]$HomeDir = "$env:USERPROFILE\.memtree",
  [string]$MemTreeBin = (Join-Path (Split-Path $PSScriptRoot -Parent) "dist\memtree.exe"),
  [switch]$PushGit
)

$ErrorActionPreference = "Stop"

& $MemTreeBin --home $HomeDir dream --scan

if ($PushGit -and (Test-Path (Join-Path $HomeDir ".git"))) {
  Push-Location $HomeDir
  try {
    $changes = git status --porcelain
    if ($changes) {
      git add -A
      $stamp = Get-Date -Format "yyyy-MM-dd HH:mm"
      git commit -m "memtree dream sync ($stamp)" | Out-Null
      git push | Out-Null
      Write-Host "Pushed MemTree updates to remote."
    } else {
      Write-Host "No vault changes to push."
    }
  } finally {
    Pop-Location
  }
}
