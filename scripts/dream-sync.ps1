param(
  [string]$HomeDir = "$env:USERPROFILE\.memtree",
  [string]$MemTreeBin = (Join-Path (Split-Path $PSScriptRoot -Parent) "dist\memtree.exe"),
  [switch]$PushGit
)

$ErrorActionPreference = "Stop"

function Invoke-Checked {
  param(
    [Parameter(Mandatory = $true)][string]$Command,
    [string[]]$Arguments = @()
  )
  & $Command @Arguments
  if ($LASTEXITCODE -ne 0) {
    throw "Command failed with exit code ${LASTEXITCODE}: $Command $($Arguments -join ' ')"
  }
}

$isGitRepo = $PushGit -and (Test-Path (Join-Path $HomeDir ".git"))

if ($isGitRepo) {
  Push-Location $HomeDir
  try {
    # Pull remote changes before dreaming so newly pulled cards are included cleanly
    $hasUpstream = (git rev-parse --abbrev-ref --symbolic-full-name '@{u}' 2>$null)
    if ($LASTEXITCODE -eq 0 -and $hasUpstream) {
      Invoke-Checked "git" @("pull", "--rebase", "--autostash")
    }
  } finally {
    Pop-Location
  }
}

Invoke-Checked $MemTreeBin @("--home", $HomeDir, "dream", "--scan")

if ($isGitRepo) {
  Push-Location $HomeDir
  try {
    $changes = git status --porcelain
    if ($LASTEXITCODE -ne 0) {
      throw "git status failed with exit code $LASTEXITCODE"
    }
    if ($changes) {
      Invoke-Checked "git" @("add", "-A")
      $stamp = Get-Date -Format "yyyy-MM-dd HH:mm"
      Invoke-Checked "git" @("commit", "-m", "memtree dream sync ($stamp)")
    }

    $hasUpstream = (git rev-parse --abbrev-ref --symbolic-full-name '@{u}' 2>$null)
    if ($LASTEXITCODE -eq 0 -and $hasUpstream) {
      # Pull again in case remote advanced during dream, then push only if ahead
      Invoke-Checked "git" @("pull", "--rebase", "--autostash")
      $ahead = (git rev-list --count '@{u}..HEAD').Trim()
      if ($LASTEXITCODE -ne 0) {
        throw "git rev-list failed with exit code $LASTEXITCODE"
      }
      if ([int]$ahead -gt 0) {
        Invoke-Checked "git" @("push")
        Write-Host "Pushed MemTree updates to remote."
      } else {
        Write-Host "No vault changes to push."
      }
    } elseif ($changes) {
      Invoke-Checked "git" @("push")
      Write-Host "Pushed MemTree updates to remote."
    } else {
      Write-Host "No vault changes to push."
    }
  } finally {
    Pop-Location
  }
}
