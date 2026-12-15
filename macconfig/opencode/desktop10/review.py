#!/usr/bin/env python3
"""Keep the Desktop 10 review queue in sync with edits to its Markdown files.

The user edits status fields; this script reads those edits. `done` stays in
INDEX, `archive` (and its aliases) moves the item out, and other statuses are
reflected back into INDEX.md. The launchd job runs it on folder changes; `review` and `review list`
run it before doing anything else.
"""

from __future__ import annotations

import datetime as dt
import fcntl
import os
import re
import subprocess
import sys
from pathlib import Path

REVIEW = Path(
    os.environ.get(
        "OPENCODE_REVIEW_DIR",
        Path.home() / ".local/share/opencode/desktop10/review",
    )
)
INDEX = REVIEW / "INDEX.md"
ITEMS = REVIEW / "items"
ARCHIVE = REVIEW / "archive"
ROW = re.compile(
    r"^\|\s*([^|]+?)\s*\|\s*([^|]+?)\s*\|\s*\[([^\]]+)\]\(([^)]+)\)\s*\|(?:\s*([^|]*?)\s*\|)?"
)
STATUS = re.compile(r"\*\*Status:\*\*\s*(.+)")
ARCHIVE_STATUSES = {"archive", "archived", "queued for deletion", "deleted"}


def entries():
    if not INDEX.exists():
        raise SystemExit(f"review: missing {INDEX}")
    out = []
    for number, line in enumerate(INDEX.read_text().splitlines()):
        match = ROW.match(line)
        if not match:
            continue
        status, date, title, path, ask = match.groups()[:5]
        if status.lower() in {"status", "---"}:
            continue
        out.append({
            "line": number,
            "status": status.strip(),
            "date": date.strip(),
            "title": title.strip(),
            "path": path.strip(),
            "ask": (ask or "").strip(),
        })
    return out


def item_status(entry):
    source = (REVIEW / entry["path"]).resolve()
    if not source.is_file():
        return None
    match = STATUS.search(source.read_text())
    return match.group(1).strip() if match else None


def set_index_status(line, status):
    return re.sub(
        r"^(\|\s*)[^|]+?(\s*\|)",
        lambda match: f"{match.group(1)}{status}{match.group(2)}",
        line,
        count=1,
    )


def archive(entry):
    source = (REVIEW / entry["path"]).resolve()
    root = REVIEW.resolve()
    if not source.is_relative_to(root):
        raise SystemExit(f"review: refusing path outside review folder: {entry['path']}")
    if not source.is_file():
        return None
    ARCHIVE.mkdir(exist_ok=True)
    target = ARCHIVE / source.name
    text = source.read_text()
    if STATUS.search(text):
        text = STATUS.sub("**Status:** archived", text, count=1)
    else:
        text = "**Status:** archived\n\n" + text
    if target.exists():
        if target.read_text() == text:
            source.unlink()
            return target
        stamp = dt.datetime.now().strftime("%Y-%m-%d-%H%M%S")
        target = ARCHIVE / f"{source.stem}-{stamp}{source.suffix}"
    _write_atomic(target, text)
    source.unlink()
    return target


def _write_atomic(path: Path, text: str) -> None:
    """Write via a temp file so the WatchPaths sync job never reads a partial file."""
    tmp = path.with_name(path.name + ".tmp")
    tmp.write_text(text)
    os.replace(tmp, path)


def sync():
    if not INDEX.exists():
        raise SystemExit(f"review: missing {INDEX}")
    lines = INDEX.read_text().splitlines()
    active = entries()
    selected = []
    changed = False

    for entry in active:
        file_status = item_status(entry)
        index_status = entry["status"]
        if (
            index_status.lower() in ARCHIVE_STATUSES
            or (file_status is not None and file_status.lower() in ARCHIVE_STATUSES)
        ):
            selected.append(entry)
            continue

        if file_status and file_status.lower() != index_status.lower():
            # Prefer the non-open status; otherwise the file is authoritative.
            if file_status.lower() == "open" and index_status.lower() != "open":
                source = (REVIEW / entry["path"]).resolve()
                if source.is_file():
                    text = source.read_text()
                    text = STATUS.sub(f"**Status:** {index_status}", text, count=1)
                    _write_atomic(source, text)
            else:
                lines[entry["line"]] = set_index_status(lines[entry["line"]], file_status)
                changed = True
        elif file_status is None and index_status:
            source = (REVIEW / entry["path"]).resolve()
            if source.is_file():
                text = f"**Status:** {index_status}\n\n" + source.read_text()
                _write_atomic(source, text)

    indexed = {entry["path"] for entry in active}
    orphans = []
    if ITEMS.is_dir():
        for file in sorted(ITEMS.glob("*.md")):
            path = file.relative_to(REVIEW).as_posix()
            if path in indexed:
                continue
            status = item_status({"path": path})
            if status and status.lower() in ARCHIVE_STATUSES:
                orphans.append({"title": file.stem, "path": path})

    for entry in selected + orphans:
        target = archive(entry)
        if target:
            print(f"archived: {entry['title']} -> {target.relative_to(REVIEW)}")

    if selected:
        indices = {entry["line"] for entry in selected}
        lines = [line for number, line in enumerate(lines) if number not in indices]
        changed = True

    if changed:
        _write_atomic(INDEX, "\n".join(lines) + "\n")
    return len(selected) + len(orphans), changed


def open_index():
    wrapper = Path(__file__).with_name("review-nvim.sh")
    script = f"""
on run argv
    set targetPath to item 1 of argv
    tell application "Ghostty"
        activate
        set cfg to new surface configuration
        set command of cfg to "{wrapper} " & quoted form of targetPath
        new window with configuration cfg
    end tell
end run
"""
    subprocess.run(["osascript", "-e", script, "--", str(INDEX)], check=True)


def list_items():
    active = entries()
    if not active:
        print("review: queue is empty")
    for entry in active:
        print(f"{entry['status']:<19} {entry['title']}  ({entry['path']})")


def main(argv=None):
    args = list(sys.argv[1:] if argv is None else argv)
    command = args.pop(0) if args else "open"
    # Keep the lock file outside REVIEW so WatchPaths does not re-trigger on
    # lock creation/removal, and never unlink an active flock file.
    lock_path = REVIEW.parent / ".review-sync.lock"
    lock_path.parent.mkdir(parents=True, exist_ok=True)
    with lock_path.open("a+") as lock:
        fcntl.flock(lock, fcntl.LOCK_EX)
        return _main_locked(command, args)


def _main_locked(command, args):
    if command in {"open", "list"}:
        count, _ = sync()
        if command == "open":
            open_index()
        else:
            list_items()
        return 0
    if command == "sync":
        quiet = "--quiet" in args
        count, _ = sync()
        if count == 0 and not quiet:
            print("review: no changes")
        return 0
    raise SystemExit(f"review: unknown command {command!r} (open, list, sync)")


if __name__ == "__main__":
    raise SystemExit(main())
