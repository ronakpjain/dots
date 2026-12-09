#!/usr/bin/env python3
"""Local event hooks for the Desktop 10 agent.

Two queues make integration one-way and unambiguous:

  inbox/   external systems -> agent
  outbox/  agent -> external systems

Events are individual JSON files, claimed by moving them to processed/, so a
crashed consumer cannot lose an event. This is a local bus only; it never talks
to the network and never executes commands from event data.
"""

from __future__ import annotations

import argparse
import json
import os
import re
import subprocess
import sys
import uuid
from datetime import datetime, timezone
from pathlib import Path

STATE = Path(
    os.environ.get(
        "OPENCODE_DESKTOP10_STATE", Path.home() / ".local/share/opencode/desktop10"
    )
)
HOOKS = STATE / "hooks"
TOPIC_RE = re.compile(r"^[a-z0-9][a-z0-9._-]{0,63}$")
MAX_BYTES = 64 * 1024
OPENCODE = "/opt/homebrew/bin/opencode"


def queue_dir(queue: str) -> Path:
    return HOOKS / queue


def ensure_dirs(queue: str) -> None:
    queue_dir(queue).mkdir(parents=True, exist_ok=True)


def read_data(value: str | None) -> object:
    if value is None:
        return {}
    if value in ("-", "@-"):
        raw = sys.stdin.read()
    elif value.startswith("@"):
        raw = Path(value[1:]).expanduser().read_text()
    else:
        raw = value
    try:
        return json.loads(raw)
    except json.JSONDecodeError as error:
        raise SystemExit(f"hook: --data is not valid JSON: {error}") from error


def emit(args: argparse.Namespace) -> int:
    if not TOPIC_RE.fullmatch(args.topic):
        raise SystemExit(
            "hook: topic must match [a-z0-9][a-z0-9._-]{0,63} (lowercase)"
        )
    data = read_data(args.data)
    event = {
        "id": f"{datetime.now(timezone.utc):%Y%m%dT%H%M%S%fZ}-{uuid.uuid4().hex[:8]}",
        "time": datetime.now(timezone.utc).isoformat(timespec="seconds").replace("+00:00", "Z"),
        "source": args.source,
        "topic": args.topic,
        "data": data,
    }
    encoded = json.dumps(event, separators=(",", ":"), ensure_ascii=False)
    if len(encoded.encode()) > MAX_BYTES:
        raise SystemExit(f"hook: event exceeds {MAX_BYTES} bytes")

    ensure_dirs(args.queue)
    target = queue_dir(args.queue) / f"{event['id']}.json"
    temp = target.with_suffix(".tmp")
    temp.write_text(encoded + "\n")
    os.replace(temp, target)
    print(encoded)

    if args.queue == "inbox" and not args.no_prompt:
        prompt_session(args.topic)
    return 0


def prompt_session(topic: str) -> None:
    session = STATE / "session-id"
    if not session.is_file():
        print("hook: session-id missing; event stored without prompt", file=sys.stderr)
        return
    body = json.dumps(
        {
            "text": (
                f"Hook event `{topic}` queued. Run "
                "`opencode-desktop10 hook drain` and handle pending events."
            ),
            "delivery": "queue",
        }
    )
    result = subprocess.run(
        [OPENCODE, "api", "post", f"/api/session/{session.read_text().strip()}/prompt",
         "--data", body],
        capture_output=True,
        text=True,
    )
    if result.returncode != 0:
        print(
            "hook: event stored, but prompting the session failed: "
            + (result.stderr.strip() or f"exit {result.returncode}"),
            file=sys.stderr,
        )


def drain(args: argparse.Namespace) -> int:
    source = queue_dir(args.queue)
    if not source.is_dir():
        return 0
    files = sorted(p for p in source.iterdir() if p.suffix == ".json")
    if args.limit:
        files = files[: args.limit]
    processed = HOOKS / "processed" / args.queue
    failed = HOOKS / "failed" / args.queue
    processed.mkdir(parents=True, exist_ok=True)
    events = []
    for path in files:
        try:
            event = json.loads(path.read_text())
        except (OSError, json.JSONDecodeError) as error:
            failed.mkdir(parents=True, exist_ok=True)
            os.replace(path, failed / path.name)
            print(f"hook: moved unreadable {path.name} to failed/: {error}", file=sys.stderr)
            continue
        os.replace(path, processed / path.name)
        events.append(event)

    if args.json:
        print(json.dumps(events, indent=2, ensure_ascii=False))
    else:
        for event in events:
            print(json.dumps(event, separators=(",", ":"), ensure_ascii=False))
    return 0


def list_events(args: argparse.Namespace) -> int:
    summary = {}
    for queue in ("inbox", "outbox"):
        directory = queue_dir(queue)
        pending = sorted(p.name for p in directory.glob("*.json")) if directory.is_dir() else []
        processed = HOOKS / "processed" / queue
        done = len(list(processed.glob("*.json"))) if processed.is_dir() else 0
        summary[queue] = {"pending": len(pending), "processed": done, "newest": pending[-1:] or []}
    print(json.dumps(summary, indent=2))
    pending = []
    directory = queue_dir("inbox")
    if directory.is_dir():
        for path in sorted(directory.glob("*.json"))[: args.limit]:
            try:
                pending.append(json.loads(path.read_text()))
            except (OSError, json.JSONDecodeError):
                continue
    if pending:
        print("\nPending inbox events:")
        for event in pending:
            print(f"- {event.get('time', '?')}  {event.get('topic', '?')}  ({event.get('source', '?')})")
    return 0


def main() -> int:
    parser = argparse.ArgumentParser(prog="opencode-desktop10 hook")
    sub = parser.add_subparsers(dest="command", required=True)

    emit_parser = sub.add_parser("emit", help="queue an event")
    emit_parser.add_argument("topic")
    emit_parser.add_argument("--data", help="JSON string, @file, or @- for stdin")
    emit_parser.add_argument("--source", default=os.environ.get("USER", "cli"))
    emit_parser.add_argument("--queue", choices=("inbox", "outbox"), default="inbox")
    emit_parser.add_argument("--no-prompt", action="store_true")
    emit_parser.set_defaults(func=emit)

    drain_parser = sub.add_parser("drain", help="claim and print pending events")
    drain_parser.add_argument("--queue", choices=("inbox", "outbox"), default="inbox")
    drain_parser.add_argument("--limit", type=int)
    drain_parser.add_argument("--json", action="store_true", help="print one JSON array")
    drain_parser.set_defaults(func=drain)

    list_parser = sub.add_parser("list", help="show queue counts and pending inbox events")
    list_parser.add_argument("--limit", type=int, default=10)
    list_parser.set_defaults(func=list_events)

    args = parser.parse_args()
    return args.func(args)


if __name__ == "__main__":
    raise SystemExit(main())
