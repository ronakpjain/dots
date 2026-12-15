import datetime as dt
import fcntl
import json
import os
import platform
import runpy
import subprocess
import sys
import time
from pathlib import Path


YABAI = "/opt/homebrew/bin/yabai"
BROWSE = Path.home() / ".local/bin/browse"
ANCHOR_TITLE = "OpenCode Desktop 10 Window Anchor"
ANCHOR_TAB = "opencode-desktop-10-anchor"
GROUP = "OpenCode Desktop 10"
BROWSER = "helium-hera"
TARGET_DESKTOP = 10
STATE = Path.home() / ".local/share/opencode/desktop10/browser-window.json"


def yabai(*args):
    return subprocess.check_output((YABAI, "-m", *args), text=True, timeout=5)


def browse(command, **args):
    result = subprocess.check_output(
        (BROWSE, command, "--json", json.dumps(args)), text=True, timeout=15
    )
    if command == "snapshot":
        return result
    try:
        return json.loads(result)
    except json.JSONDecodeError as error:
        raise RuntimeError(f"Browse {command} returned an invalid response.") from error


def write_state(payload):
    STATE.parent.mkdir(parents=True, exist_ok=True)
    tmp = STATE.with_name(f".{STATE.name}.{os.getpid()}.tmp")
    tmp.write_text(json.dumps(payload))
    os.replace(tmp, STATE)


def anchor_window_id(anchor):
    if STATE.exists():
        try:
            state = json.loads(STATE.read_text())
            if state["tab"] == anchor["tab"] and state["window"] == anchor["window"]:
                return state["native"], True
        except (OSError, ValueError, KeyError, TypeError):
            STATE.unlink(missing_ok=True)

    for attempt in range(10):
        windows = json.loads(yabai("query", "--windows"))
        matches = [
            window for window in windows
            if window["app"] == "Helium" and (
                window["title"] == ANCHOR_TITLE
                or window["title"].startswith(ANCHOR_TITLE + " - ")
            )
        ]
        if len(matches) == 1:
            native_id = matches[0]["id"]
            write_state({
                "tab": anchor["tab"], "window": anchor["window"], "native": native_id,
            })
            return native_id, False
        if len(matches) > 1:
            break
        time.sleep(0.05)
    raise RuntimeError(f"Expected one dedicated Helium window; found {len(matches)}.")


def verify_desktop(native_id):
    window_id = str(native_id)
    desktop = str(TARGET_DESKTOP)
    target = json.loads(yabai("query", "--spaces", "--space", desktop))
    if native_id not in target["windows"]:
        yabai("window", window_id, "--space", desktop)
        version = subprocess.check_output((YABAI, "--version"), text=True).strip()
        if platform.mac_ver()[0].split(".")[:2] == ["27", "3"] and version == "yabai-v7.1.25":
            # Reuse the user's window-move workaround without following focus.
            config = os.environ.get("XDG_CONFIG_HOME", os.path.expanduser("~/.config"))
            support = runpy.run_path(os.path.join(config, "skhd", "send-to-space.py"))
            if support["window_space"](window_id) != TARGET_DESKTOP:
                support["move_with_scripting_addition"](window_id, target["id"])
                support["window_reached_space"](window_id, TARGET_DESKTOP)

        target = json.loads(yabai("query", "--spaces", "--space", desktop))
        if native_id not in target["windows"]:
            raise RuntimeError(f"Helium window {window_id} did not reach Desktop {desktop}.")


def find_anchor():
    tabs = browse("tabs", action="list", group=GROUP)["tabs"]
    return next((tab for tab in tabs if tab.get("id") == ANCHOR_TAB), None)


def current_desktop():
    return json.loads(yabai("query", "--spaces", "--space"))


def ensure_window():
    anchor = find_anchor()
    created = anchor is None
    if created:
        if current_desktop()["index"] != TARGET_DESKTOP:
            raise RuntimeError("Waiting for Desktop 10 to be opened before creating the Helium window.")
        anchor = browse(
            "tabs", action="new", browser=BROWSER, group=GROUP, id=ANCHOR_TAB,
            newWindow=True, keepOpen=True, url="about:blank",
        )
    try:
        if created or anchor.get("title") != ANCHOR_TITLE:
            browse("snapshot", tab=anchor["tab"], maxItems=1)
            browse("eval", tab=anchor["tab"], expression=(
                f"if (location.href !== 'about:blank') throw Error('Expected a blank anchor');"
                f"document.title = {json.dumps(ANCHOR_TITLE)};"
            ))
        native_id, from_cache = anchor_window_id(anchor)
        try:
            verify_desktop(native_id)
        except (OSError, RuntimeError, ValueError, KeyError, subprocess.SubprocessError):
            if from_cache:
                STATE.unlink(missing_ok=True)
            raise
    except (OSError, RuntimeError, ValueError, KeyError, subprocess.SubprocessError):
        if created:
            browse("tabs", action="close", tab=anchor["tab"])
        raise
    return anchor["tab"]


def wait_for_login_services():
    # Avoid Helium's reopen behavior when it is already running.
    if subprocess.run(("/usr/bin/pgrep", "-x", "Helium"), capture_output=True).returncode == 1:
        subprocess.run(("/usr/bin/open", "-g", "-a", "Helium"), check=True, timeout=15)
    deadline = time.monotonic() + 75
    browser_ready = False
    space_ready = False
    while time.monotonic() < deadline:
        try:
            status = json.loads(subprocess.check_output(
                (BROWSE, "status", "--json"), text=True, timeout=5
            ))
            spaces = json.loads(yabai("query", "--spaces"))
            browser_ready = any(
                browser["id"] == BROWSER
                for browser in status.get("extension", {}).get("browsers", [])
            )
            space_ready = any(space["index"] == TARGET_DESKTOP for space in spaces)
            if browser_ready and space_ready:
                return
        except (subprocess.SubprocessError, ValueError):
            pass  # The desktop service and extension start independently at login.
        time.sleep(1)
    missing = []
    if not browser_ready:
        missing.append(f"Helium Browse MCP ({BROWSER}) not connected")
    if not space_ready:
        missing.append(f"Desktop {TARGET_DESKTOP} space not present")
    raise RuntimeError("Not ready after login: " + "; ".join(missing))


def wait_for_desktop(index):
    deadline = time.monotonic() + 4
    while time.monotonic() < deadline:
        if current_desktop()["index"] == index:
            return
        time.sleep(0.1)
    raise RuntimeError(f"Desktop {index} did not become active.")


def initialize_at_login():
    original = current_desktop()
    if find_anchor() is not None or original["index"] == TARGET_DESKTOP:
        return ensure_window()

    try:
        yabai("space", "--focus", str(TARGET_DESKTOP))
        wait_for_desktop(TARGET_DESKTOP)
        return ensure_window()
    finally:
        if current_desktop()["index"] == TARGET_DESKTOP:
            spaces = json.loads(yabai("query", "--spaces"))
            previous = next((space for space in spaces if space["id"] == original["id"]), None)
            if previous is not None:
                yabai("space", "--focus", str(previous["index"]))
                wait_for_desktop(previous["index"])


def stamp():
    return dt.datetime.now(dt.UTC).strftime("%Y-%m-%dT%H:%M:%SZ")


if __name__ == "__main__":
    at_login = sys.argv[1:] == ["--at-login"]
    try:
        if at_login:
            # Fast path: a healthy anchor needs no waiting, no desktop switch,
            # and no log output on steady-state 5-minute retries.
            try:
                with STATE.with_suffix(".lock").open("a+") as lock:
                    fcntl.flock(lock, fcntl.LOCK_EX)
                    anchor = find_anchor()
                    if anchor is not None:
                        ensure_window()
                        sys.exit(0)
            except (OSError, RuntimeError, ValueError, KeyError, subprocess.SubprocessError):
                pass  # Fall through to the full login wait below.
            wait_for_login_services()
        with STATE.with_suffix(".lock").open("a+") as lock:
            fcntl.flock(lock, fcntl.LOCK_EX)
            tab = initialize_at_login() if at_login else ensure_window()
        prefix = f"[{stamp()}] " if at_login else ""
        print(f"{prefix}Verified Desktop 10 Helium anchor tab: {tab}")
    except (OSError, RuntimeError, ValueError, KeyError, subprocess.SubprocessError) as error:
        prefix = f"[{stamp()}] " if at_login else ""
        sys.exit(f"{prefix}opencode-desktop10: {error}")
