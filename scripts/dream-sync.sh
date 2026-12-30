#!/usr/bin/env bash
set -euo pipefail

HOME_DIR="${MEMTREE_HOME:-$HOME/.memtree}"
SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
MEMTREE_BIN="${MEMTREE_BIN:-$SCRIPT_DIR/../dist/memtree}"
PUSH_GIT=0

while [[ $# -gt 0 ]]; do
  case "$1" in
    --home)
      HOME_DIR="$2"
      shift 2
      ;;
    --bin)
      MEMTREE_BIN="$2"
      shift 2
      ;;
    --push)
      PUSH_GIT=1
      shift
      ;;
    *)
      echo "Unknown option: $1" >&2
      exit 1
      ;;
  esac
done

is_generated_cache_path() {
  local p="$1"
  [[ "$p" == "MEMORY.md" || "$p" =~ ^projects/[^/]+/GOAL\.md$ ]]
}

assert_no_git_conflicts() {
  local repo="$1"
  for marker in rebase-merge rebase-apply MERGE_HEAD CHERRY_PICK_HEAD; do
    if [[ -e "$repo/.git/$marker" ]]; then
      echo "Error: unfinished Git operation ($marker) in $repo. Resolve manually before syncing." >&2
      exit 1
    fi
  done
  if [[ -n "$(git -C "$repo" ls-files -u)" ]]; then
    echo "Error: unmerged conflicted files in $repo. Resolve manually before syncing." >&2
    exit 1
  fi
}

assert_no_conflict_markers() {
  local repo="$1"
  while IFS= read -r -d '' f; do
    if grep -Eq '^(<{7} |={7}$|>{7} )' "$f"; then
      echo "Error: conflict markers detected in $f. Refusing to commit or push." >&2
      exit 1
    fi
  done < <(find "$repo" -path "$repo/.git" -prune -o -path "$repo/.index" -prune -o -type f -name '*.md' -print0)
}

untrack_legacy_generated_caches() {
  local repo="$1"
  local tracked
  tracked="$(git -C "$repo" -c core.quotepath=false ls-files -- 'MEMORY.md' 'projects/*/GOAL.md' 2>/dev/null || true)"
  if [[ -n "$tracked" ]]; then
    while IFS= read -r rel; do
      if [[ -n "$rel" ]] && is_generated_cache_path "$rel"; then
        git -C "$repo" rm -f -q --cached --ignore-unmatch -- "$rel"
      fi
    done <<< "$tracked"
  fi
}

try_resolve_generated_cache_only_conflicts() {
  local repo="$1"
  local step=0
  while [[ $step -lt 20 ]]; do
    step=$((step + 1))
    local unmerged
    unmerged="$(git -C "$repo" -c core.quotepath=false diff --name-only --diff-filter=U 2>/dev/null || true)"
    [[ -z "$unmerged" ]] && return 1
    while IFS= read -r f; do
      [[ -z "$f" ]] && continue
      if ! is_generated_cache_path "$f"; then
        return 1
      fi
    done <<< "$unmerged"
    # All conflicted files are generated caches (MEMORY.md / projects/*/GOAL.md) from a pre-migration vault
    while IFS= read -r f; do
      [[ -n "$f" ]] && git -C "$repo" rm -f -q --cached --ignore-unmatch -- "$f"
    done <<< "$unmerged"
    if GIT_EDITOR=true git -C "$repo" rebase --continue >/dev/null 2>&1; then
      return 0
    fi
  done
  return 1
}

IS_GIT_REPO=0
if [[ "$PUSH_GIT" -eq 1 && -d "$HOME_DIR/.git" ]]; then
  IS_GIT_REPO=1
fi

if [[ "$IS_GIT_REPO" -eq 1 ]]; then
  assert_no_git_conflicts "$HOME_DIR"
  assert_no_conflict_markers "$HOME_DIR"
fi

"$MEMTREE_BIN" --home "$HOME_DIR" dream --scan

if [[ "$IS_GIT_REPO" -eq 1 ]]; then
  assert_no_git_conflicts "$HOME_DIR"
  assert_no_conflict_markers "$HOME_DIR"

  # Migrate legacy vaults that previously tracked generated MEMORY.md / projects/*/GOAL.md in Git
  untrack_legacy_generated_caches "$HOME_DIR"

  CHANGES="$(git -C "$HOME_DIR" status --porcelain)"
  if [[ -n "$CHANGES" ]]; then
    git -C "$HOME_DIR" add -A
    untrack_legacy_generated_caches "$HOME_DIR"
    if [[ -n "$(git -C "$HOME_DIR" diff --cached --name-only)" ]]; then
      STAMP="$(date '+%Y-%m-%d %H:%M')"
      git -C "$HOME_DIR" commit -m "memtree dream sync ($STAMP)"
    fi
  fi

  if git -C "$HOME_DIR" rev-parse --abbrev-ref --symbolic-full-name '@{u}' >/dev/null 2>&1; then
    # Pull onto a clean committed tree (no --autostash); auto-migrate ONLY generated cache conflicts, abort any real conflict
    if ! git -C "$HOME_DIR" pull --rebase; then
      if ! try_resolve_generated_cache_only_conflicts "$HOME_DIR"; then
        git -C "$HOME_DIR" rebase --abort >/dev/null 2>&1 || true
        echo "Error: git pull --rebase conflicted or failed; aborted rebase cleanly. Resolve manually." >&2
        exit 1
      fi
    fi
    assert_no_git_conflicts "$HOME_DIR"
    assert_no_conflict_markers "$HOME_DIR"

    AHEAD="$(git -C "$HOME_DIR" rev-list --count '@{u}..HEAD')"
    if [[ "$AHEAD" -gt 0 ]]; then
      git -C "$HOME_DIR" push
      echo "Pushed MemTree updates to remote."
    else
      echo "No vault changes to push."
    fi
  else
    if ! git -C "$HOME_DIR" remote get-url origin >/dev/null 2>&1; then
      echo "No Git remote 'origin' configured; local vault changes saved."
    else
      BRANCH="$(git -C "$HOME_DIR" rev-parse --abbrev-ref HEAD)"
      if [[ -z "$BRANCH" || "$BRANCH" == "HEAD" ]]; then
        echo "Error: Detached HEAD with no upstream branch. Checkout a branch before pushing." >&2
        exit 1
      fi
      if [[ -n "$(git -C "$HOME_DIR" ls-remote --heads origin "$BRANCH" 2>/dev/null || true)" ]]; then
        if ! git -C "$HOME_DIR" pull --rebase origin "$BRANCH"; then
          if ! try_resolve_generated_cache_only_conflicts "$HOME_DIR"; then
            git -C "$HOME_DIR" rebase --abort >/dev/null 2>&1 || true
            echo "Error: git pull --rebase origin $BRANCH conflicted or failed; aborted rebase cleanly. Resolve manually." >&2
            exit 1
          fi
        fi
        assert_no_git_conflicts "$HOME_DIR"
        assert_no_conflict_markers "$HOME_DIR"
      fi
      git -C "$HOME_DIR" push -u origin "$BRANCH"
      echo "Pushed MemTree updates to remote."
    fi
  fi
fi
