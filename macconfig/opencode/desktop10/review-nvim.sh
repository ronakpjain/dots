#!/bin/sh
/opt/homebrew/bin/nvim -- "$@"
status=$?
/usr/bin/osascript -e 'tell application "Ghostty" to close front window' >/dev/null 2>&1 || true
exit "$status"
