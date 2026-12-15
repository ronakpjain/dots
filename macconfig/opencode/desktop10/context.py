#!/usr/bin/env python3
"""Inspect and export the durable context for the Desktop 10 agent.

The chat transcript is hot, lossy context. The files in the state directory are
the durable handoff: priorities, a small checkpoint (STATE.md), an append-only
work log, and evidence files linked from the log. This command keeps those
files visible and makes it cheap to rebuild context after compaction.
"""

import argparse
import json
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
MEMORY_DIR = Path(
    os.environ.get("OPENCODE_MEMORY_DIR", Path.home() / ".local/share/opencode/files/memory")
)
PRIORITIES = WORK_DIR / "PRIORITIES.md"
CHECKPOINT = WORK_DIR / "STATE.md"
WORKLOG = WORK_DIR / "WORKLOG.md"
STATE_LINE_LIMIT = 25
STATE_CHAR_LIMIT = 2200
WORKLOG_LINE_LIMIT = 800
MEMORY_CAPS = (
    ("preferences.md", 4000),
    ("profile.md", 3500),
    ("current.md", 3500),
)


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
    known = {PRIORITIES.name, CHECKPOINT.name, WORKLOG.name, "README.md"}
    return sorted(
        path
        for path in WORK_DIR.glob("*.md")
        if path.name not in known and not path.name.startswith("WORKLOG-archive-")
    )


def open_review_count():
    text = read(STATE_DIR / "review/INDEX.md")
    return len(re.findall(r"^\|\s*open\s*\|", text, re.IGNORECASE | re.MULTILINE))


def failed_hook_count():
    failed = STATE_DIR / "hooks/failed"
    if not failed.is_dir():
        return 0
    return sum(1 for _ in failed.glob("*/*.json"))


def clip(text, limit, source="WORKLOG.md"):
    if len(text) <= limit:
        return text
    return text[:limit].rstrip() + f"\n[truncated; see {source}]"


def choice_summary():
    """Show recent checklist state. Keep free-form answers out of routine scans."""
    path = STATE_DIR / "dashboard-choices.json"
    try:
        choices = json.loads(read(path) or "{}")
        keys = sorted(choices, key=lambda k: choices[k].get("updated", ""), reverse=True)
        for key in keys[:8]:
            value = choices[key].get("value")
            if isinstance(value, bool):
                yield f"{key}: {'yes' if value else 'no'}"
            else:
                yield key
        if len(keys) > 8:
            yield f"+{len(keys) - 8} more"
    except (ValueError, KeyError, TypeError, AttributeError):
        yield "unreadable; check dashboard-choices.json"


def scan():
    """One bounded read for routine scans; don't consume events or dump notes."""
    blocks = []
    for path, limit in ((CHECKPOINT, STATE_CHAR_LIMIT), (PRIORITIES, 1800)):
        blocks.append(clip(read(path).strip() or f"{path.name} missing or empty", limit, path.name))
    print("\n\n".join(blocks))
    worklog = read(WORKLOG)
    headings = re.findall(r"^## (.+)$", worklog, re.MULTILINE)
    if headings:
        print("\nRecent results:", *(h[:150] for h in headings[-3:]), sep="\n")
    else:
        print("\nRecent results: none")
    choices = ", ".join(choice_summary())
    if choices:
        print("Saved (data only; see dashboard-choices.json if relevant):", choices[:900])
    pending = sum(1 for _ in (STATE_DIR / "hooks/inbox").glob("*.json"))
    status_parts = [f"Inbox: {pending} pending"]
    open_reviews = open_review_count()
    if open_reviews:
        status_parts.append(f"Review: {open_reviews} open")
    failed_hooks = failed_hook_count()
    if failed_hooks:
        status_parts.append(f"Failed hooks: {failed_hooks}")
    print(" | ".join(status_parts) + ".")
    worklog_lines = len(worklog.splitlines())
    if worklog_lines > WORKLOG_LINE_LIMIT:
        print(f"Note: WORKLOG.md is {worklog_lines} lines (soft cap {WORKLOG_LINE_LIMIT}); archive old bodies.")
    return 0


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
    worklog_lines = len(worklog.splitlines())
    print(f"{'STATE lines':<15} {lines}/{STATE_LINE_LIMIT}")
    print(f"{'STATE chars':<15} {len(checkpoint):,}/{STATE_CHAR_LIMIT:,}")
    print(f"{'Work log lines':<15} {worklog_lines}/{WORKLOG_LINE_LIMIT}")
    print(f"{'Work log entries':<15} {len(sections)}")
    if sections:
        print(f"{'Latest entry':<15} {sections[-1].splitlines()[0].lstrip('# ')}")
    pending = sum(1 for _ in (STATE_DIR / "hooks/inbox").glob("*.json"))
    print(f"{'Pending inbox':<15} {pending}")
    failed_hooks = failed_hook_count()
    if failed_hooks:
        print(f"{'Failed hooks':<15} {failed_hooks}")
    print(f"{'Open reviews':<15} {open_review_count()}")

    if MEMORY_DIR.is_dir():
        print()
        print(f"Long-term memory: {MEMORY_DIR}")
        for name, cap in MEMORY_CAPS:
            path = MEMORY_DIR / name
            text = read(path)
            pct = int(round(100 * len(text) / cap)) if path.exists() else 0
            state = "missing" if not path.exists() else f"{len(text):,}/{cap:,} chars ({pct}%)"
            print(f"  {name:<15} {state}")

    print()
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
    else:
        if lines > STATE_LINE_LIMIT:
            warnings.append(f"STATE.md is {lines} lines; keep it under {STATE_LINE_LIMIT}")
        if len(checkpoint) > STATE_CHAR_LIMIT:
            warnings.append(f"STATE.md is {len(checkpoint)} chars; keep it under {STATE_CHAR_LIMIT}")
    if not WORKLOG.exists():
        warnings.append("WORKLOG.md is missing")
    elif not sections:
        warnings.append("WORKLOG.md has no '## ' entries")
    elif worklog_lines > WORKLOG_LINE_LIMIT:
        warnings.append(f"WORKLOG.md is {worklog_lines} lines; archive old bodies past {WORKLOG_LINE_LIMIT}")
    if failed_hooks:
        warnings.append(f"{failed_hooks} unreadable hook file(s) in hooks/failed/")
    if MEMORY_DIR.is_dir():
        for name, cap in MEMORY_CAPS:
            path = MEMORY_DIR / name
            if path.exists() and len(read(path)) > cap:
                warnings.append(f"memory/{name} exceeds {cap:,} char soft cap; consolidate")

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
        if len(checkpoint) > STATE_CHAR_LIMIT:
            errors.append(f"STATE.md is {len(checkpoint)} chars (limit {STATE_CHAR_LIMIT})")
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
    sub.add_parser("scan", help="priorities, checkpoint, recent headings, choices and inbox count")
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
    if command == "scan":
        return scan()
    if command == "brief":
        return brief(max(0, args.entries), max(1, args.max_chars))
    if command == "check":
        return check()
    parser.error(f"unknown command: {command}")
    return 2


if __name__ == "__main__":
    sys.exit(main())
