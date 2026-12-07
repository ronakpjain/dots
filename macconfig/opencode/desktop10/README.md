# OpenCode on Desktop 10

`setup-mac.sh` links the `opencode-desktop10` command. If the background
session and timer are already registered on this Mac, it also loads the
login job. The job opens Helium if needed, creates the dedicated Browse MCP
window on Desktop 10, and returns to the previous desktop. If the window
is already open, the job leaves the current desktop alone.

```sh
opencode-desktop10 open
opencode-desktop10 prompt "Look into this"
opencode-desktop10 status
opencode-desktop10 pause  # Resume with opencode-desktop10 resume.
opencode-desktop10 compact
```

This setup expects ten macOS desktops, yabai, and a paired Helium Browse MCP
browser (`helium-hera` on this Mac). The OpenCode session and timer are stored
by OpenCode. Their local IDs, the window cache, work notes, and login log live
in `~/.local/share/opencode/desktop10/`, outside this repository.
