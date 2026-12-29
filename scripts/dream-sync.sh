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

  CHANGES="$(git -C "$HOME_DIR" status --porcelain)"
  if [[ -n "$CHANGES" ]]; then
    git -C "$HOME_DIR" add -A
    STAMP="$(date '+%Y-%m-%d %H:%M')"
    git -C "$HOME_DIR" commit -m "memtree dream sync ($STAMP)"
  fi

  if git -C "$HOME_DIR" rev-parse --abbrev-ref --symbolic-full-name '@{u}' >/dev/null 2>&1; then
    # Pull onto a clean committed tree (no --autostash) and abort cleanly on any conflict
    if ! git -C "$HOME_DIR" pull --rebase; then
      git -C "$HOME_DIR" rebase --abort >/dev/null 2>&1 || true
      echo "Error: git pull --rebase conflicted or failed; aborted rebase cleanly. Resolve manually." >&2
      exit 1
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
  elif [[ -n "$CHANGES" ]]; then
    git -C "$HOME_DIR" push
    echo "Pushed MemTree updates to remote."
  else
    echo "No vault changes to push."
  fi
fi
