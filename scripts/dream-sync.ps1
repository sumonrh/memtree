param(
  [string]$HomeDir = "$env:USERPROFILE\.memtree",
  [string]$MemTreeBin = (Join-Path (Split-Path $PSScriptRoot -Parent) "dist\memtree.exe"),
  [switch]$PushGit
)

$ErrorActionPreference = "Stop"

# PowerShell 5.1 treats any stderr output from native executables (including normal git progress
# like `From ...`, `To ...`, or `CONFLICT`) as a terminating NativeCommandError when
# $ErrorActionPreference is "Stop". Wrap native calls with Continue + explicit $LASTEXITCODE checks.
function Invoke-Native {
  param(
    [Parameter(Mandatory = $true)][string]$Command,
    [string[]]$Arguments = @(),
    [switch]$CaptureOnly
  )
  $prevEap = $ErrorActionPreference
  $ErrorActionPreference = "Continue"
  try {
    $raw = & $Command @Arguments 2>&1
    $rc = $LASTEXITCODE
  } finally {
    $ErrorActionPreference = $prevEap
  }
  $lines = @()
  foreach ($item in @($raw)) {
    if ($null -ne $item) {
      $text = $item.ToString()
      $lines += $text
      if (-not $CaptureOnly -and $text -ne "") {
        Write-Host $text
      }
    }
  }
  return [pscustomobject]@{ ExitCode = $rc; Lines = $lines }
}

function Invoke-Checked {
  param(
    [Parameter(Mandatory = $true)][string]$Command,
    [string[]]$Arguments = @()
  )
  $res = Invoke-Native -Command $Command -Arguments $Arguments
  if ($res.ExitCode -ne 0) {
    throw "Command failed with exit code $($res.ExitCode): $Command $($Arguments -join ' ')"
  }
  return $res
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
  $res = Invoke-Native -Command "git" -Arguments @("ls-files", "-u") -CaptureOnly
  if ($res.ExitCode -ne 0) {
    throw "git ls-files -u failed with exit code $($res.ExitCode)"
  }
  $unmerged = @($res.Lines | Where-Object { $_ -and $_.Trim() -ne "" })
  if ($unmerged.Count -gt 0) {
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
  $res = Invoke-Native -Command "git" -Arguments @("-c", "core.quotepath=false", "ls-files", "--", "MEMORY.md", "projects/*/GOAL.md") -CaptureOnly
  if ($res.ExitCode -ne 0) { return }
  $tracked = @($res.Lines | Where-Object { $_ -and $_.Trim() -ne "" -and (Is-GeneratedCachePath $_) })
  if ($tracked.Count -gt 0) {
    $rmArgs = @("rm", "-f", "-q", "--cached", "--ignore-unmatch", "--") + $tracked
    $rmRes = Invoke-Native -Command "git" -Arguments $rmArgs -CaptureOnly
    if ($rmRes.ExitCode -ne 0) {
      throw "Failed to untrack legacy generated caches (MEMORY.md / GOAL.md)."
    }
  }
}

function Try-ResolveGeneratedCacheOnlyConflicts {
  $maxSteps = 20
  for ($step = 0; $step -lt $maxSteps; $step++) {
    $diffRes = Invoke-Native -Command "git" -Arguments @("-c", "core.quotepath=false", "diff", "--name-only", "--diff-filter=U") -CaptureOnly
    $unmerged = @($diffRes.Lines | Where-Object { $_ -and $_.Trim() -ne "" })
    if ($unmerged.Count -eq 0) {
      return $false
    }
    foreach ($f in $unmerged) {
      if (-not (Is-GeneratedCachePath $f)) {
        return $false
      }
    }
    # All conflicted files are generated caches (MEMORY.md / projects/*/GOAL.md) from a pre-migration vault
    $rmArgs = @("rm", "-f", "-q", "--cached", "--ignore-unmatch", "--") + $unmerged
    $rmRes = Invoke-Native -Command "git" -Arguments $rmArgs -CaptureOnly
    if ($rmRes.ExitCode -ne 0) { return $false }

    $prevEditor = $env:GIT_EDITOR
    $env:GIT_EDITOR = "true"
    try {
      $contRes = Invoke-Native -Command "git" -Arguments @("rebase", "--continue") -CaptureOnly
    } finally {
      $env:GIT_EDITOR = $prevEditor
    }
    if ($contRes.ExitCode -eq 0) { return $true }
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

[void](Invoke-Checked $MemTreeBin @("--home", $HomeDir, "dream", "--scan"))

if ($isGitRepo) {
  Push-Location $HomeDir
  try {
    Assert-NoGitConflicts $HomeDir
    Assert-NoConflictMarkersInMarkdown $HomeDir

    # Migrate legacy vaults that previously tracked generated MEMORY.md / projects/*/GOAL.md in Git
    Untrack-LegacyGeneratedCaches

    $statusRes = Invoke-Native -Command "git" -Arguments @("status", "--porcelain") -CaptureOnly
    if ($statusRes.ExitCode -ne 0) {
      throw "git status failed with exit code $($statusRes.ExitCode)"
    }
    $changes = @($statusRes.Lines | Where-Object { $_ -and $_.Trim() -ne "" })
    if ($changes.Count -gt 0) {
      [void](Invoke-Checked "git" @("add", "-A"))
      Untrack-LegacyGeneratedCaches
      $stagedRes = Invoke-Native -Command "git" -Arguments @("diff", "--cached", "--name-only") -CaptureOnly
      $staged = @($stagedRes.Lines | Where-Object { $_ -and $_.Trim() -ne "" })
      if ($staged.Count -gt 0) {
        $stamp = Get-Date -Format "yyyy-MM-dd HH:mm"
        [void](Invoke-Checked "git" @("commit", "-m", "memtree dream sync ($stamp)"))
      }
    }

    $upRes = Invoke-Native -Command "git" -Arguments @("rev-parse", "--abbrev-ref", "--symbolic-full-name", "@{u}") -CaptureOnly
    $hasUpstream = ($upRes.ExitCode -eq 0) -and ($upRes.Lines.Count -gt 0) -and ($upRes.Lines[0].Trim() -ne "")

    if ($hasUpstream) {
      # Pull onto clean committed tree (no --autostash); auto-migrate ONLY generated cache conflicts, abort any real conflict!
      $pullRes = Invoke-Native -Command "git" -Arguments @("pull", "--rebase")
      if ($pullRes.ExitCode -ne 0) {
        if (-not (Try-ResolveGeneratedCacheOnlyConflicts)) {
          [void](Invoke-Native -Command "git" -Arguments @("rebase", "--abort") -CaptureOnly)
          throw "git pull --rebase conflicted or failed; aborted rebase cleanly. Resolve manually."
        }
      }
      Assert-NoGitConflicts $HomeDir
      Assert-NoConflictMarkersInMarkdown $HomeDir

      $aheadRes = Invoke-Native -Command "git" -Arguments @("rev-list", "--count", "@{u}..HEAD") -CaptureOnly
      if ($aheadRes.ExitCode -ne 0) {
        throw "git rev-list failed with exit code $($aheadRes.ExitCode)"
      }
      $ahead = [int](($aheadRes.Lines | Select-Object -First 1).Trim())
      if ($ahead -gt 0) {
        [void](Invoke-Checked "git" @("push"))
        Write-Host "Pushed MemTree updates to remote."
      } else {
        Write-Host "No vault changes to push."
      }
    } else {
      # Branch has no upstream yet: check if origin remote exists and set upstream cleanly
      $originRes = Invoke-Native -Command "git" -Arguments @("remote", "get-url", "origin") -CaptureOnly
      if ($originRes.ExitCode -ne 0) {
        Write-Host "No Git remote 'origin' configured; local vault changes saved."
      } else {
        $branchRes = Invoke-Native -Command "git" -Arguments @("rev-parse", "--abbrev-ref", "HEAD") -CaptureOnly
        $branch = if ($branchRes.Lines.Count -gt 0) { $branchRes.Lines[0].Trim() } else { "" }
        if (-not $branch -or $branch -eq "HEAD") {
          throw "Detached HEAD with no upstream branch. Checkout a branch before pushing."
        }
        $remoteBranchRes = Invoke-Native -Command "git" -Arguments @("ls-remote", "--heads", "origin", $branch) -CaptureOnly
        $remoteExists = ($remoteBranchRes.ExitCode -eq 0) -and (@($remoteBranchRes.Lines | Where-Object { $_ -and $_.Trim() -ne "" }).Count -gt 0)
        if ($remoteExists) {
          $pullRes = Invoke-Native -Command "git" -Arguments @("pull", "--rebase", "origin", $branch)
          if ($pullRes.ExitCode -ne 0) {
            if (-not (Try-ResolveGeneratedCacheOnlyConflicts)) {
              [void](Invoke-Native -Command "git" -Arguments @("rebase", "--abort") -CaptureOnly)
              throw "git pull --rebase origin $branch conflicted or failed; aborted rebase cleanly. Resolve manually."
            }
          }
          Assert-NoGitConflicts $HomeDir
          Assert-NoConflictMarkersInMarkdown $HomeDir
        }
        [void](Invoke-Checked "git" @("push", "-u", "origin", $branch))
        Write-Host "Pushed MemTree updates to remote."
      }
    }
  } finally {
    Pop-Location
  }
}
