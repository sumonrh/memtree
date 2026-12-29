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

IS_GIT_REPO=0
if [[ "$PUSH_GIT" -eq 1 && -d "$HOME_DIR/.git" ]]; then
  IS_GIT_REPO=1
fi

if [[ "$IS_GIT_REPO" -eq 1 ]]; then
  if git -C "$HOME_DIR" rev-parse --abbrev-ref --symbolic-full-name '@{u}' >/dev/null 2>&1; then
    git -C "$HOME_DIR" pull --rebase --autostash
  fi
fi

"$MEMTREE_BIN" --home "$HOME_DIR" dream --scan

if [[ "$IS_GIT_REPO" -eq 1 ]]; then
  CHANGES="$(git -C "$HOME_DIR" status --porcelain)"
  if [[ -n "$CHANGES" ]]; then
    git -C "$HOME_DIR" add -A
    STAMP="$(date '+%Y-%m-%d %H:%M')"
    git -C "$HOME_DIR" commit -m "memtree dream sync ($STAMP)"
  fi

  if git -C "$HOME_DIR" rev-parse --abbrev-ref --symbolic-full-name '@{u}' >/dev/null 2>&1; then
    git -C "$HOME_DIR" pull --rebase --autostash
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
