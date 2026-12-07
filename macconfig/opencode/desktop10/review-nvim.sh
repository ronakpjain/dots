#!/bin/sh
/opt/homebrew/bin/nvim -- "$@"
status=$?
target_tty=$(tty 2>/dev/null || true)
if [ -n "$target_tty" ]; then
    /usr/bin/osascript - "$target_tty" <<'APPLESCRIPT' >/dev/null 2>&1 || true
on run argv
    set targetTty to item 1 of argv
    tell application "Ghostty"
        repeat with w in windows
            repeat with t in terminals of w
                if tty of t is targetTty then
                    close t
                    return
                end if
            end repeat
        end repeat
    end tell
end run
APPLESCRIPT
fi
exit "$status"
