#!/usr/bin/env python3
"""Undo Helium focus steals caused by browse MCP opening a tab."""

import fcntl
import json
import os
import subprocess
import time
from datetime import datetime, timezone
from pathlib import Path


YABAI = "/opt/homebrew/bin/yabai"
RELAY_LOG = Path.home() / ".local/state/browse/logs/relay.log"
STATE = Path.home() / ".local/state/browse/focus-guard.json"
LOCK = STATE.with_suffix(".lock")
LOG = Path.home() / ".local/state/browse/focus-guard.log"
STEAL_WINDOW_SECONDS = 2.0


def yabai(*args):
    return subprocess.check_output((YABAI, "-m", *args), text=True, timeout=5)


def focused_window():
    try:
        return json.loads(yabai("query", "--windows", "--window"))
    except (OSError, subprocess.SubprocessError, ValueError):
        return None


def recent_browse_tab(now):
    try:
        with RELAY_LOG.open("rb") as handle:
            handle.seek(0, os.SEEK_END)
            handle.seek(max(0, handle.tell() - 8192))
            lines = handle.read().decode("utf-8", "replace").splitlines()
    except OSError:
        return False
    for line in reversed(lines):
        parts = line.split()
        if len(parts) < 2:
            continue
        try:
            stamp = datetime.fromisoformat(parts[0].replace("Z", "+00:00"))
        except ValueError:
            continue
        if (now - stamp).total_seconds() > STEAL_WINDOW_SECONDS:
            return False
        if parts[1] in ("tab.created", "tab.opened"):
            return True
    return False


def write_state(window):
    tmp = STATE.with_name(f".{STATE.name}.{os.getpid()}.tmp")
    tmp.write_text(json.dumps({
        "id": window["id"],
        "app": window.get("app"),
        "space": window.get("space"),
    }))
    os.replace(tmp, STATE)


def restore(target):
    current = focused_window() or {}
    if target["space"] != current.get("space"):
        try:
            yabai("space", "--focus", str(target["space"]))
        except (OSError, subprocess.SubprocessError):
            pass
        deadline = time.monotonic() + 0.5
        while time.monotonic() < deadline:
            try:
                space = json.loads(yabai("query", "--spaces", "--space"))
                if space.get("index") == target["space"]:
                    break
            except (OSError, subprocess.SubprocessError, ValueError):
                pass
            time.sleep(0.02)
    yabai("window", "--focus", str(target["id"]))


def log(message):
    try:
        LOG.parent.mkdir(parents=True, exist_ok=True)
        with LOG.open("a") as handle:
            handle.write(f"{datetime.now(timezone.utc).isoformat()} {message}\n")
    except OSError:
        pass


def main():
    with LOCK.open("a+") as lock:
        fcntl.flock(lock, fcntl.LOCK_EX)
        window = focused_window()
        if not window:
            return
        if window.get("app") != "Helium":
            write_state(window)
            return
        try:
            previous = json.loads(STATE.read_text())
        except (OSError, ValueError):
            previous = {}
        if previous.get("app") and previous.get("app") != "Helium":
            try:
                windows = json.loads(yabai("query", "--windows"))
            except (OSError, subprocess.SubprocessError, ValueError):
                windows = []
            target = next((w for w in windows if w["id"] == previous.get("id")), None)
            if target and recent_browse_tab(datetime.now(timezone.utc)):
                try:
                    restore(target)
                except (OSError, subprocess.SubprocessError, ValueError) as error:
                    log(f"restore failed: {error}")
                write_state(target)
                log(f"restored {target.get('app')} {target['id']} on space {target.get('space')}")
                return
        write_state(window)


if __name__ == "__main__":
    main()
