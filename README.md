# opencode-shell-live

Live output for the shell commands the agent runs, inside OpenCode Desktop: a **Commands** side tab and a floating overlay pinned to the bottom-right of the window.

The overlay appears on its own when a shell command keeps running past 1.5 s and streams its output until it finishes. The Commands tab lists every command in the session, running first, with its full output.

```
Commands tab                          overlay (bottom-right)
1 running · 12 finished               ✓ for i in 1 2 3 4 5; do ...   exit 0 · 5.2 s
• for i in 1 2 3 4 5; do ...  0:03
✓ npm test                   1.8s     running:
✓ git status                 0.1s     • for i in 1 2 3 4 5; do ...  0:03
                                      line 1
Output                          Copy  line 2
line 1                                line 3
line 2
```

## Behavior

- **Commands side tab** — opens from the session panel menu, the command palette (`Shell Live: Open Commands`), or the overlay's expand button. It shows a running count and finished count, running commands oldest first, then the model-visible output for each row. Selecting a row shows its output; Copy copies it to the clipboard.
- **History** — earlier shell commands load from the session's messages, so old commands and the output the model saw are listed even after a reload. Commands that were still running when the plugin loaded are adopted and keep streaming. `Load older commands` pages further back.
- **Floating overlay** — appears after a command has run for 1.5 s, showing the command, elapsed time, and the latest output (up to 112 pt tall, scrolled to the bottom while streaming). If several commands run at once it follows the oldest and shows a `+N running` count.
- **Result chip** — on success the overlay collapses to `✓ command  exit 0 · duration` and hides after 6 s. A failed, timed-out, or killed command leaves its chip on screen until dismissed. A command that finishes before 1.5 s never shows the overlay (it is still in the Commands tab).
- **Dismiss and open** — the overlay's buttons dismiss the current command or open the Commands tab with that command selected. Dismissing a running command keeps the overlay hidden through its completion.
- **Background shells** — shells started with `background: true` stay visible while they run and complete when the shell exits.
- **Routing** — the overlay follows the routed session and hides when you switch to a session without running commands. Clicks outside the card pass through to the timeline and composer. The overlay is hidden below 360 pt of window width; the card width clamps to the window above that.
- **One session, one view** — subagent sessions have their own Commands tab; their commands do not appear in the overlay unless that session is routed.

## Requirements

- OpenCode Desktop (GUI plugin contract 1.22; verified on 2.7.0).
- No server plugin or RPC, no extra dependencies at runtime.

## Install from OpenPlugins

Install the OpenPlugins Marketplace plugin in OpenCode Desktop:

```sh
opencode plugin add github:openplugins-io/opencode-marketplace
```

Then open **Settings → Marketplace** and install **Shell Live** from the seeded `openplugins-io/marketplace` source.

## Install

Add the absolute checkout path to the `plugins` array in `~/.config/opencode/opencode.jsonc`:

```jsonc
{
  "plugins": [
    // ...existing plugins...
    "/Users/you/Documents/Default Project/opencode-shell-live"
  ]
}
```

Reload OpenCode Desktop (or let the config watcher pick up the change). On first load Desktop asks you to approve the plugin; approve **Shell Live** once. Edits to the plugin files ask again.

The plugin is listed under **Settings › Extensions › Plugins**. Turn it off there to hide it without removing the config entry.

## Uninstall

Remove the entry from `plugins` in `~/.config/opencode/opencode.jsonc`. `opencode plugin remove` is for published package entries, not local directories.

## Privacy

- The plugin is GUI-only (`gui/plugin.toml`, id `shell-live`). It requests **no capabilities**.
- It sends nothing off the machine. All reads go through the OpenCode server's `Server.RequestAsync` for the session's server and directory: session messages (`GET /api/session/{id}/message`), shell output (`GET /api/shell/{id}/output`), and shell status (`GET /api/shell/{id}`).
- It never reads capture files or writes files, and displays only command text, working directory, status, timing, and shell output.

## Development

```sh
npm install
npm run check
```

`npm run check` runs `tsc --noEmit -p gui/tsconfig.json` and `vitest run`. The plugin lives in `gui/` as plain CommonJS modules loaded directly by OpenCode Desktop; there is no build step:

- `gui/plugin.toml` — manifest (`id = "shell-live"`, contract 1.22, no capabilities).
- `gui/init.js` — window half wiring: host services, `session.tool` event subscription, polling loop, Commands panel, overlay slot, command, and session panel menu item.
- `gui/state.js` — pure state: shell event normalization, ANSI stripping, output buffer, history extraction/merging, live/history linking, row ordering, overlay state machine, and formatting.
- `gui/store.js` — per-session store: live command tracking from `session.tool` events, output polling with backoff, detached background shells, history paging, observation, selection, and overlay requests.
- `gui/panel.js`, `gui/overlay.js` — declarative `@opencode/ui` views using semantic theme tokens.
- `gui/copy.js` — all user-visible strings and tunable constants.
- `test/` — vitest suites for state, store, and copy.

## Compatibility

OpenCode Desktop 2.6.4+ with the Psychoscript GUI plugin API (`@opencode/plugin` 2.6.4, contract 1.22; developed against Desktop 2.7.0).
