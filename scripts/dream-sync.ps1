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

function Is-GeneratedCachePath {
  param([string]$RelPath)
  $norm = $RelPath.Replace('\', '/').Trim()
  return ($norm -eq "MEMORY.md") -or ($norm -match '^projects/[^/]+/GOAL\.md$')
}

function Assert-NoGitConflicts {
  param([string]$RepoDir)
  $gitDir = Join-Path $RepoDir ".git"
  foreach ($marker in @("rebase-merge", "rebase-apply", "MERGE_HEAD", "CHERRY_PICK_HEAD")) {
    if (Test-Path (Join-Path $gitDir $marker)) {
      throw "Git repository has an unfinished operation ($marker). Resolve it manually before syncing."
    }
  }
  $unmerged = git ls-files -u
  if ($LASTEXITCODE -ne 0) {
    throw "git ls-files -u failed with exit code $LASTEXITCODE"
  }
  if ($unmerged) {
    throw "Unmerged conflicted files detected in Git index. Resolve conflicts manually before syncing."
  }
}

function Assert-NoConflictMarkersInMarkdown {
  param([string]$RepoDir)
  $files = Get-ChildItem -Path $RepoDir -Recurse -File -Filter "*.md" | Where-Object {
    $_.FullName -notmatch '[\\/]\.git[\\/]' -and $_.FullName -notmatch '[\\/]\.index[\\/]'
  }
  foreach ($f in $files) {
    $hit = Select-String -Path $f.FullName -Pattern '^(<{7} |={7}$|>{7} )' -Quiet
    if ($hit) {
      throw "Conflict markers detected in $($f.FullName). Refusing to commit or push."
    }
  }
}

function Untrack-LegacyGeneratedCaches {
  $tracked = @(git ls-files -- "MEMORY.md" "projects/*/GOAL.md" 2>$null | Where-Object { $_ -and $_.Trim() -ne "" })
  if ($tracked.Count -gt 0) {
    & git rm -q --cached --ignore-unmatch -- @tracked
    if ($LASTEXITCODE -ne 0) {
      throw "Failed to untrack legacy generated caches (MEMORY.md / GOAL.md)."
    }
  }
}

function Try-ResolveGeneratedCacheOnlyConflicts {
  $maxSteps = 20
  for ($step = 0; $step -lt $maxSteps; $step++) {
    $unmerged = @(git diff --name-only --diff-filter=U 2>$null | Where-Object { $_ -and $_.Trim() -ne "" })
    if ($unmerged.Count -eq 0) {
      return $false
    }
    foreach ($f in $unmerged) {
      if (-not (Is-GeneratedCachePath $f)) {
        return $false
      }
    }
    # All conflicted files are generated caches (MEMORY.md / projects/*/GOAL.md) from a pre-migration vault
    & git rm -q --cached --ignore-unmatch -- @unmerged
    if ($LASTEXITCODE -ne 0) { return $false }
    $prevEditor = $env:GIT_EDITOR
    $env:GIT_EDITOR = "true"
    try {
      & git rebase --continue 2>$null
      $rc = $LASTEXITCODE
    } finally {
      $env:GIT_EDITOR = $prevEditor
    }
    if ($rc -eq 0) { return $true }
  }
  return $false
}

$isGitRepo = $PushGit -and (Test-Path (Join-Path $HomeDir ".git"))

if ($isGitRepo) {
  Push-Location $HomeDir
  try {
    Assert-NoGitConflicts $HomeDir
    Assert-NoConflictMarkersInMarkdown $HomeDir
  } finally {
    Pop-Location
  }
}

Invoke-Checked $MemTreeBin @("--home", $HomeDir, "dream", "--scan")

if ($isGitRepo) {
  Push-Location $HomeDir
  try {
    Assert-NoGitConflicts $HomeDir
    Assert-NoConflictMarkersInMarkdown $HomeDir

    # Migrate legacy vaults that previously tracked generated MEMORY.md / projects/*/GOAL.md in Git
    Untrack-LegacyGeneratedCaches

    $changes = git status --porcelain
    if ($LASTEXITCODE -ne 0) {
      throw "git status failed with exit code $LASTEXITCODE"
    }
    if ($changes) {
      Invoke-Checked "git" @("add", "-A")
      Untrack-LegacyGeneratedCaches
      $staged = git diff --cached --name-only
      if ($staged) {
        $stamp = Get-Date -Format "yyyy-MM-dd HH:mm"
        Invoke-Checked "git" @("commit", "-m", "memtree dream sync ($stamp)")
      }
    }

    $hasUpstream = (git rev-parse --abbrev-ref --symbolic-full-name '@{u}' 2>$null)
    if ($LASTEXITCODE -eq 0 -and $hasUpstream) {
      # Pull onto clean committed tree (no --autostash); auto-migrate ONLY generated cache conflicts, abort any real conflict!
      & git pull --rebase
      if ($LASTEXITCODE -ne 0) {
        if (-not (Try-ResolveGeneratedCacheOnlyConflicts)) {
          & git rebase --abort 2>$null
          throw "git pull --rebase conflicted or failed; aborted rebase cleanly. Resolve manually."
        }
      }
      Assert-NoGitConflicts $HomeDir
      Assert-NoConflictMarkersInMarkdown $HomeDir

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
