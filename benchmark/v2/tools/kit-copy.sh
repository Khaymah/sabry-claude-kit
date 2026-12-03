#!/usr/bin/env bash
set -euo pipefail
SRC=${1:-/home/user/sabry-claude-kit/.agents/scratch/pr6}; DST=${2:-/home/user/kit-under-test}; MODE=${3:--co}
rm -rf "$DST"; mkdir -p "$DST"
git -C "$SRC" stash list >/dev/null
(cd "$SRC" && git ls-files $MODE --exclude-standard | grep -vE '^(benchmark|benchmark2|evals)/' | tar cf - -T -) | tar xf - -C "$DST"
echo "$DST"
