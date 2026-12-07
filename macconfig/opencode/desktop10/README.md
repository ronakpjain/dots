# OpenCode on Desktop 10

`setup-mac.sh` links the `opencode-desktop10` command and its Python helpers.
If the background session and timer are already registered on this Mac, it also
loads the login job. The job opens Helium if needed, creates the dedicated
Browse MCP window on Desktop 10, and returns to the previous desktop. If the
window is already open, the job leaves the current desktop alone.

```sh
opencode-desktop10 open
opencode-desktop10 prompt "Look into this"
opencode-desktop10 status
opencode-desktop10 pause  # Resume with opencode-desktop10 resume.
opencode-desktop10 compact
```

## Context management

The chat transcript is hot, lossy context. The durable handoff is a small set
of files in `~/.local/share/opencode/desktop10/work/`:

- `PRIORITIES.md` — what the session should work on.
- `STATE.md` — current goal, method, decisions, blockers, and next action.
  Kept under 25 lines.
- `WORKLOG.md` — append-only results with source links.
- other `*.md` files — cold evidence and drafts linked from the work log.

This follows the useful parts of OpenClaw and Hermes: keep memory small and
curated, separate durable notes from the model window, checkpoint with exact
identifiers before compaction, and start new sessions at natural boundaries.
See [CONTEXT.md](CONTEXT.md) for the research and rules.

```sh
opencode-desktop10 context status   # sizes, line count, latest entry
opencode-desktop10 context brief    # bounded reload block after compaction
opencode-desktop10 context check    # fail if the handoff is unhealthy
```

Run `context check` before `compact`, and `context brief` after compaction or
when starting a fresh session.

## Review queue

Non-blocking findings and drafts that need your attention go in
`~/Documents/OpenCode Review/`. Start with `INDEX.md`; each item has a summary,
why it matters, the requested action, and sources. The agent adds a queue entry
and sends a notification with a link when something new is waiting.

## Notifications

The `notify` MCP server in `~/coding/projects/macos-notify-mcp` sends macOS
banners through `terminal-notifier`, with an `osascript` fallback. It supports
click targets, scheduling, list/remove, and an optional `ask` tool for blocking
approval buttons or a reply field with a hard timeout. Tools: `notify`, `ask`,
`manage_notifications`, and `notification_status`. Send a notification whenever
the user must act—login, 2FA, permission, approval, missing information, or a
blocked task—and include the action needed. Also use it for finished long tasks
and time-sensitive findings, not every scan. See
[NOTIFICATIONS.md](NOTIFICATIONS.md) for the comparison and permission caveats.

## Memory updates

Durable memory updates are part of normal work. The agent writes `STATE.md` and
`WORKLOG.md` immediately when a decision, blocker, exact identifier, or next
action appears, and verifies the write instead of claiming it. See the memory
policy in [CONTEXT.md](CONTEXT.md).

## Runtime

This setup expects ten macOS desktops, yabai, and a paired Helium Browse MCP
browser (`helium-hera` on this Mac). The OpenCode session and timer are stored
by OpenCode. Their local IDs, the window cache, work notes, and login log live
in `~/.local/share/opencode/desktop10/`, outside this repository.
