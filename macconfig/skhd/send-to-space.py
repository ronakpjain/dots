import json
import os
import platform
import pwd
import socket
import struct
import subprocess
import sys
import time


def yabai(*args):
    return subprocess.check_output(("yabai", "-m", *args), text=True)


def window_space(window_id):
    return json.loads(yabai("query", "--windows", "--window", window_id))["space"]


def window_reached_space(window_id, space_index):
    deadline = time.monotonic() + 0.4
    while True:
        if window_space(window_id) == space_index:
            return True
        if time.monotonic() >= deadline:
            return False
        time.sleep(0.05)


def move_with_scripting_addition(window_id, space_id):
    # yabai v7.1.25 SA protocol: payload length, WINDOW_TO_SPACE, space ID, window ID.
    message = struct.pack("<HBQI", 13, 0x13, space_id, int(window_id))
    username = pwd.getpwuid(os.getuid()).pw_name
    with socket.socket(socket.AF_UNIX, socket.SOCK_STREAM) as connection:
        connection.settimeout(1)
        connection.connect(f"/tmp/yabai-sa_{username}.socket")
        connection.sendall(message)
        connection.recv(1)


def send_to_space(target):
    # macOS 27.3 rejects the bridged move, but yabai v7.1.25 still returns success.
    # https://github.com/asmvik/yabai/issues/2853
    if (
        platform.mac_ver()[0].split(".")[:2] != ["27", "3"]
        or subprocess.check_output(("yabai", "--version"), text=True).strip()
        != "yabai-v7.1.25"
    ):
        yabai("window", "--space", target)
        yabai("space", "--focus", target)
        return

    window = json.loads(yabai("query", "--windows", "--window"))
    space = json.loads(yabai("query", "--spaces", "--space", target))
    if space["has-focus"] and window["space"] == space["index"]:
        return

    window_id = str(window["id"])
    # Let yabai validate the move and update its tiling state before the fallback.
    yabai("window", window_id, "--space", target)
    # On the affected version, don't wait for the rejected move to finish.
    if window_space(window_id) != space["index"]:
        move_with_scripting_addition(window_id, space["id"])
        if not window_reached_space(window_id, space["index"]):
            raise RuntimeError(f"window {window_id} did not move to Space {target}")
    if not json.loads(yabai("query", "--spaces", "--space", target))["has-focus"]:
        yabai("space", "--focus", target)


if __name__ == "__main__":
    try:
        send_to_space(sys.argv[1])
    except subprocess.CalledProcessError as error:
        sys.exit(error.returncode)
    except (OSError, RuntimeError) as error:
        sys.exit(f"send-to-space: {error}")
