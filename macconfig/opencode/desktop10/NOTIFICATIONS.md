# macOS notifications for the personal agent

The goal is a one-way alert that reaches the user's Notification Center without
focusing a browser, terminal, or other app. The background agent must never
block waiting for a reply.

## Options compared

| Method | Strengths | Limits | Fit |
| --- | --- | --- | --- |
| `osascript -e 'display notification ...'` | Built in; no install; posts through Notification Center | No actions, scheduling, or groups; weak diagnostics; attributed to the sending process | Reliable fallback |
| `terminal-notifier` | Title/subtitle/sound, groups, scheduling, actions, click targets, `-diagnose`, exit codes | Extra Homebrew package; app is not notarized (Homebrew install is not quarantined) | Preferred default |
| `alerter` | Persistent alerts, reply/action buttons, JSON output, ignores Focus, scheduling | Waits for user interaction; macOS 13+; extra install | Interactive approvals only |
| Native `UNUserNotificationCenter` | Proper app identity, permissions, actions | Requires a bundled and signed app; not practical for a CLI/MCP helper | App integrations |

Decision: the `macos-notify` MCP server uses `terminal-notifier` when it is
available and falls back to `osascript` for basic banners. Interactive approval
stays opt-in and time-bounded so an unattended scan cannot hang forever.

## What the MCP exposes

- `notify` — title, subtitle, sound, group, click target (`open_url`), and
  one-shot scheduling (`delay` or `at`). Basic banners work with AppleScript;
  click targets and scheduling require terminal-notifier.
- `ask` — 1–4 action buttons or a text reply field, with a mandatory 1–600
  second timeout. Requires terminal-notifier and blocks the tool call until the
  user responds or the timeout expires.
- `manage_notifications` — list delivered or pending notifications, remove a
  group, or remove all. Requires terminal-notifier.
- `notification_status` — available backend, supported features, and
  `terminal-notifier -diagnose` output.

## Operational caveats

- Notifications require a logged-in GUI (Aqua) session. They do not work from a
  root launchd daemon or a plain SSH session.
- The first notification may require approving the sender in System Settings →
  Notifications. An OS upgrade or migration can reset that permission.
- On a fresh Homebrew install, terminal-notifier may report "Notifications are
  not allowed for this application" before its app bundle is registered. Launch
  it once with
  `open -n "$(brew --prefix terminal-notifier)/terminal-notifier.app" --args -message "Allow notifications"`,
  approve it, then confirm with `terminal-notifier -diagnose`.
- Focus modes and Scheduled Summary suppress or defer banners silently.
- Notification Center can crash; `killall NotificationCenter` restarts it.
- `terminal-notifier -diagnose` reports authorization, alert style, sound,
  Notification Center, and Scheduled Summary state.
- Run `tccutil reset UserNotification fr.julienxx.oss.terminal-notifier` to
  make macOS ask for notification permission again. The app bundle must still be
  installed for `tccutil` to resolve the identifier.

## When to notify

- A long-running task finished and the user may not be watching.
- The agent is blocked and needs the user (login, 2FA, a decision, a missing
  credential).
- A scan found something time-sensitive.

Do not notify on every scan or every routine completion. Repeated alerts train
the user to ignore them, and every notification is an interruption.

## Sources

- terminal-notifier README and troubleshooting:
  <https://github.com/julienXX/terminal-notifier>
- Alerter README:
  <https://github.com/vjeantet/alerter>
- AppleScript notification discussion:
  <https://apple.stackexchange.com/questions/57412/how-can-i-trigger-a-notification-center-notification-from-an-applescript-or-shel>
- OpenCode MCP configuration:
  <https://opencode.ai/docs/mcp-servers>
