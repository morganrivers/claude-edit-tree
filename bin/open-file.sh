#!/usr/bin/env bash
# open-file.sh FILE: open FILE. Text (code, notes, data, diffs) opens with EDIT_TREE_TEXT_OPENER,
# any other file with EDIT_TREE_FILE_OPENER; empty means the system's default app.
# Prints the name of the opener used.
set -euo pipefail
f=$1
[ -f "$f" ] || { echo "not a file: $f" >&2; exit 1; }

system_opener() { # $1: text or file
  if command -v xdg-open >/dev/null; then echo xdg-open
  elif [ "$(uname -s)" = Darwin ]; then
    if [ "$1" = text ]; then echo "open -t"; else echo open; fi
  else
    echo "no opener: set textOpener and fileOpener in /config" >&2; exit 1
  fi
}

# `file` calls an empty file binary; it is text to edit.
if [ ! -s "$f" ] || [ "$(file -b --mime-encoding -- "$f")" != binary ]; then kind=text opener=${EDIT_TREE_TEXT_OPENER:-}
else kind=file opener=${EDIT_TREE_FILE_OPENER:-}
fi
[ -n "$opener" ] || opener=$(system_opener "$kind")
read -ra cmd <<<"$opener"
command -v "${cmd[0]}" >/dev/null || { echo "opener not found: ${cmd[0]}" >&2; exit 1; }
# Detached, so the app outlives this script and an editor that waits does not hold the pane.
if command -v setsid >/dev/null; then setsid -f "${cmd[@]}" "$f" >/dev/null 2>&1
else nohup "${cmd[@]}" "$f" >/dev/null 2>&1 &
fi
basename -- "${cmd[0]}"
