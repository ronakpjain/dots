#!/usr/bin/env python3
"""Inspect and export the durable context for the Desktop 10 agent.

The chat transcript is hot, lossy context. The files in the state directory are
the durable handoff: priorities, a small checkpoint (STATE.md), an append-only
work log, and evidence files linked from the log. This command keeps those
files visible and makes it cheap to rebuild context after compaction.
"""

import argparse
import os
import re
import sys
from pathlib import Path

STATE_DIR = Path(
    os.environ.get(
        "OPENCODE_DESKTOP10_STATE",
        Path.home() / ".local/share/opencode/desktop10",
    )
)
WORK_DIR = Path(
    os.environ.get("OPENCODE_DESKTOP10_WORK", STATE_DIR / "work")
)
PRIORITIES = WORK_DIR / "PRIORITIES.md"
CHECKPOINT = WORK_DIR / "STATE.md"
WORKLOG = WORK_DIR / "WORKLOG.md"
STATE_LINE_LIMIT = 25


def read(path):
    try:
        return path.read_text(encoding="utf-8", errors="replace")
    except FileNotFoundError:
        return ""


def approx_tokens(text):
    return max(1, len(text) // 4) if text else 0


def worklog_sections(text):
    """Return the '## ' sections of the work log, newest last."""
    parts = re.split(r"(?m)^(?=## )", text)
    return [part.rstrip() for part in parts[1:] if part.strip()]


def evidence_files():
    if not WORK_DIR.is_dir():
        return []
    known = {PRIORITIES.name, CHECKPOINT.name, WORKLOG.name}
    return sorted(
        path for path in WORK_DIR.glob("*.md") if path.name not in known
    )


def clip(text, limit):
    if len(text) <= limit:
        return text
    return text[:limit].rstrip() + "\n\n[truncated; see WORKLOG.md]"


def status():
    priorities = read(PRIORITIES)
    checkpoint = read(CHECKPOINT)
    worklog = read(WORKLOG)
    sections = worklog_sections(worklog)
    evidence = evidence_files()

    print(f"Desktop 10 context: {WORK_DIR}")
    print()
    for label, path, text in (
        ("PRIORITIES.md", PRIORITIES, priorities),
        ("STATE.md", CHECKPOINT, checkpoint),
        ("WORKLOG.md", WORKLOG, worklog),
    ):
        state = "missing" if not path.exists() else f"{len(text):,} chars"
        print(f"{label:<15} {state:<18} ~{approx_tokens(text):,} tokens")

    lines = len(checkpoint.splitlines())
    print(f"{'STATE lines':<15} {lines}/{STATE_LINE_LIMIT}")
    print(f"{'Work log entries':<15} {len(sections)}")
    if sections:
        print(f"{'Latest entry':<15} {sections[-1].splitlines()[0].lstrip('# ')}")

    if evidence:
        size = sum(path.stat().st_size for path in evidence)
        print(f"{'Evidence':<15} {len(evidence)} files, {size:,} bytes")
        for path in evidence:
            print(f"  - {path.name}")
    else:
        print(f"{'Evidence':<15} none")

    warnings = []
    if not PRIORITIES.exists():
        warnings.append("PRIORITIES.md is missing")
    if not CHECKPOINT.exists():
        warnings.append("STATE.md is missing")
    elif lines > STATE_LINE_LIMIT:
        warnings.append(f"STATE.md is {lines} lines; keep it under {STATE_LINE_LIMIT}")
    if not WORKLOG.exists():
        warnings.append("WORKLOG.md is missing")
    elif not sections:
        warnings.append("WORKLOG.md has no '## ' entries")

    if warnings:
        print()
        for warning in warnings:
            print(f"warning: {warning}")
        return 1
    return 0


def brief(entries, max_chars):
    priorities = read(PRIORITIES).strip()
    checkpoint = read(CHECKPOINT).strip()
    sections = worklog_sections(read(WORKLOG))

    parts = [
        "# Desktop 10 context brief",
        "",
        "Reload this after compaction or at the start of a fresh session.",
        "",
        "## Priorities",
        "",
        priorities or "(missing)",
        "",
        "## Current state",
        "",
        checkpoint or "(missing)",
    ]
    selected = sections[-entries:] if entries else []
    if selected:
        parts += ["", "## Recent work log", "", "\n\n".join(selected)]
    evidence = evidence_files()
    if evidence:
        parts += ["", "## Evidence files"]
        parts += [f"- {path.name}" for path in evidence]

    output = "\n".join(parts).rstrip() + "\n"
    print(clip(output, max_chars), end="")
    return 0


def check():
    errors = []
    if not PRIORITIES.exists():
        errors.append("PRIORITIES.md is missing")
    if not CHECKPOINT.exists():
        errors.append("STATE.md is missing")
    else:
        checkpoint = read(CHECKPOINT)
        lines = len(checkpoint.splitlines())
        if lines > STATE_LINE_LIMIT:
            errors.append(f"STATE.md is {lines} lines (limit {STATE_LINE_LIMIT})")
        if "next" not in checkpoint.lower():
            errors.append("STATE.md has no Next action")

    worklog = read(WORKLOG)
    if not worklog:
        errors.append("WORKLOG.md is missing or empty")
    elif not worklog_sections(worklog):
        errors.append("WORKLOG.md has no '## ' entries")

    if errors:
        for error in errors:
            print(f"error: {error}", file=sys.stderr)
        return 1
    print("context check: ok")
    return 0


def main(argv=None):
    parser = argparse.ArgumentParser(
        prog="opencode-desktop10 context",
        description="Inspect or export the Desktop 10 durable context.",
    )
    sub = parser.add_subparsers(dest="command")
    sub.add_parser("status", help="show sizes and checkpoint health")
    brief_parser = sub.add_parser("brief", help="print a compact reload brief")
    brief_parser.add_argument(
        "--entries", type=int, default=2, help="work log entries to include (default 2)"
    )
    brief_parser.add_argument(
        "--max-chars", type=int, default=12000, help="output limit (default 12000)"
    )
    sub.add_parser("check", help="fail when the durable files are unhealthy")

    args = parser.parse_args(argv)
    command = args.command or "status"
    if command == "status":
        return status()
    if command == "brief":
        return brief(max(0, args.entries), max(1, args.max_chars))
    if command == "check":
        return check()
    parser.error(f"unknown command: {command}")
    return 2


if __name__ == "__main__":
    sys.exit(main())
