# Privacy

Touch Grass runs locally and makes no network requests. It does not read or store prompt text, transcripts, source files, keystrokes, click history, screen contents, window titles, tool arguments, or tool results.

On macOS, the native companion checks whether Codex or Claude Desktop is currently in front and asks the operating system how many seconds have passed since any keyboard or mouse input. The apps are recognized by exact application bundle identifiers; no foreground-app name or history is written to disk. That activity check does not receive the key, button, location, text, or application history. No global event tap or keylogger is installed.

While an automatically opened Treat Shop is visible, the companion checks whether the pointer is inside the shop so it can stay open while you hover. Pointer coordinates are used only for this check and are never saved.

Optional agent lifecycle hooks let Touch Grass recognize Codex CLI, Claude Code CLI, and supported editor sessions. Those hooks keep only an opaque, hashed session lease alive without storing the original agent session ID. Desktop-app timing does not require those hooks.

The private temporary bridge stores only optional session availability and an aggregate presence snapshot: random helper/stretch identifiers, cumulative engaged milliseconds, sample time, and whether the user is currently engaged. Preferences and reminder timing state live in the user's Touch Grass data directory:

- macOS and Linux: `~/.touch-grass`
- Windows: `%APPDATA%\\touch-grass`
- Development override: `TOUCH_GRASS_HOME=/path/to/folder`

There is no settings server or hosted control panel. On macOS, the local scheduler writes one reminder request to a user-private directory under the system temporary folder. The native companion consumes that request and displays bundled UI files plus the selected local cat animation. Personal cat files never leave the computer. Optional session leases expire, and a longer period without engagement starts a new aggregate coding stretch.

The treat shop stores your coin totals, purchased item counts, and a small buffer of random action IDs in the same local data directory. The scheduler also keeps one short-lived ID for the current coin offer. These IDs prevent duplicate awards and purchases. The wallet keeps no reminder history, response times, or companion history. Dismissing a reminder or answering No does not write to the wallet.
