#!/usr/bin/env bash
# open-diff.sh BEFORE FILE OUT: write the diff from BEFORE to FILE into OUT, then open OUT
# with open-file.sh. Prints the opener used, or "same" when FILE still equals BEFORE.
set -euo pipefail
before=$1 f=$2 out=$3
mkdir -p "$(dirname "$out")"
status=0
# -N: a file deleted since shows as all lines removed.
diff -uN --label "$f (before Claude's first change)" --label "$f (now)" "$before" "$f" >"$out" || status=$?
case $status in
  0) echo same ;;
  1) exec "$(dirname "$0")/open-file.sh" "$out" ;;
  *) echo "diff failed with exit $status" >&2; exit 1 ;;
esac
