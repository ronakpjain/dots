#!/usr/bin/env python3
"""List, archive, and open items in the Desktop 10 review queue."""

from __future__ import annotations

import datetime as dt
import os
import re
import shutil
import subprocess
import sys
from pathlib import Path
from typing import Optional

REVIEW = Path(
    os.environ.get(
        "OPENCODE_REVIEW_DIR",
        Path.home() / "Documents/OpenCode Review",
    )
)
INDEX = REVIEW / "INDEX.md"
ARCHIVE = REVIEW / "archive"
ROW = re.compile(r"^\|\s*([^|]+?)\s*\|\s*([^|]+?)\s*\|\s*\[([^\]]+)\]\(([^)]+)\)\s*\|")
STATUS = re.compile(r"\*\*Status:\*\*\s*\w+")


def entries():
    if not INDEX.exists():
        raise SystemExit(f"review: missing {INDEX}")
    out = []
    for number, line in enumerate(INDEX.read_text().splitlines()):
        match = ROW.match(line)
        if not match:
            continue
        status, date, title, path = match.groups()[:4]
        if status.lower() in {"status", "---"}:
            continue
        out.append({
            "line": number,
            "status": status.strip(),
            "date": date.strip(),
            "title": title.strip(),
            "path": path.strip(),
        })
    return out


def archive(entry):
    source = (REVIEW / entry["path"]).resolve()
    root = REVIEW.resolve()
    if not source.is_relative_to(root):
        raise SystemExit(f"review: refusing path outside review folder: {entry['path']}")
    if not source.is_file():
        raise SystemExit(f"review: missing item file: {entry['path']}")
    ARCHIVE.mkdir(exist_ok=True)
    target = ARCHIVE / source.name
    if target.exists():
        stamp = dt.datetime.now().strftime("%Y-%m-%d-%H%M%S")
        target = ARCHIVE / f"{source.stem}-{stamp}{source.suffix}"
    text = source.read_text()
    if STATUS.search(text):
        text = STATUS.sub("**Status:** archived", text, count=1)
    else:
        text = text.rstrip() + "\n\n**Status:** archived\n"
    target.write_text(text)
    source.unlink()
    return target


def remove_rows(lines, selected):
    indices = {entry["line"] for entry in selected}
    return [line for number, line in enumerate(lines) if number not in indices]


def set_status(entry, status):
    status = status.strip()
    if not status or "|" in status or "\n" in status or "\r" in status:
        raise SystemExit("review: invalid status")
    source = (REVIEW / entry["path"]).resolve()
    if not source.is_file():
        raise SystemExit(f"review: missing item file: {entry['path']}")
    text = source.read_text()
    if STATUS.search(text):
        text = STATUS.sub(f"**Status:** {status}", text, count=1)
    else:
        text = f"**Status:** {status}\n\n" + text
    source.write_text(text)

    lines = INDEX.read_text().splitlines()
    line = lines[entry["line"]]
    lines[entry["line"]] = re.sub(
        r"^(\|\s*)[^|]+?(\s*\|)",
        lambda match: f"{match.group(1)}{status}{match.group(2)}",
        line,
        count=1,
    )
    INDEX.write_text("\n".join(lines) + "\n")
    print(f"status: {entry['title']} -> {status}")


def queued_for_deletion():
    return [entry for entry in entries() if entry["status"].lower() == "queued for deletion"]


def finish(selected):
    lines = INDEX.read_text().splitlines()
    for entry in selected:
        target = archive(entry)
        print(f"archived: {entry['title']} -> {target.relative_to(REVIEW)}")
    INDEX.write_text("\n".join(remove_rows(lines, selected)) + "\n")


def find(query):
    needle = query.lower()
    matches = [
        entry for entry in entries()
        if needle in entry["title"].lower() or needle in entry["path"].lower()
    ]
    if not matches:
        raise SystemExit(f"review: no match for {query!r}")
    if len(matches) > 1:
        print("review: ambiguous; matches:", file=sys.stderr)
        for entry in matches:
            print(f"  {entry['title']} ({entry['path']})", file=sys.stderr)
        raise SystemExit(2)
    return matches[0]


def clean():
    active = entries()
    if not active:
        print("review: nothing to clean")
        return
    lines = [f"{entry['title']}\t{entry['path']}" for entry in active]
    try:
        result = subprocess.run(
            ["fzf", "--multi", "--prompt=Archive review item> ", "--with-nth=1"],
            input="\n".join(lines) + "\n",
            text=True,
            capture_output=True,
            check=False,
        )
    except FileNotFoundError:
        raise SystemExit("review: fzf is not installed")
    if result.returncode != 0:
        print("review: cancelled")
        return
    chosen = {line.split("\t", 1)[1] for line in result.stdout.splitlines() if "\t" in line}
    selected = [entry for entry in active if entry["path"] in chosen]
    if not selected:
        print("review: nothing selected")
        return
    finish(selected)


def main(argv=None):
    args = list(sys.argv[1:] if argv is None else argv)
    command = args.pop(0) if args else "list"
    if command == "list":
        active = entries()
        if not active:
            print("review: queue is empty")
        for entry in active:
            print(f"{entry['status']:<9} {entry['title']}  ({entry['path']})")
        return 0
    if command == "done":
        if not args:
            raise SystemExit("review: done needs a title or filename fragment")
        finish([find(" ".join(args))])
        return 0
    if command == "clean":
        clean()
        return 0
    if command == "status":
        if len(args) < 2:
            raise SystemExit("review: status needs STATUS and a title or filename fragment")
        set_status(find(" ".join(args[1:])), args[0])
        return 0
    if command == "queue":
        if not args:
            raise SystemExit("review: queue needs a title or filename fragment")
        set_status(find(" ".join(args)), "queued for deletion")
        return 0
    if command == "purge":
        selected = queued_for_deletion()
        if not selected:
            print("review: nothing queued for deletion")
            return 0
        finish(selected)
        return 0
    if command == "open":
        subprocess.run(["/usr/bin/open", str(INDEX)], check=True)
        return 0
    raise SystemExit(f"review: unknown command {command!r} (open, list, done, clean, status, queue, purge)")


if __name__ == "__main__":
    raise SystemExit(main())
