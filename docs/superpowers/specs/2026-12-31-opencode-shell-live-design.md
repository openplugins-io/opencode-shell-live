# Shell Live — design

Date: 2026-12-31
Status: approved

## Intent

OpenCode Desktop collapses every shell call the model makes into a single truncated row in the timeline
(`Shell cd "/Users/…"`). While the command runs — and after it finishes — the user cannot see what it is printing, how
long it has been running, or whether it is stuck, without digging into the tool call. Models run shell constantly, so
the timeline shows a lot of motion with almost no visible output.

Shell Live is an OpenCode Desktop GUI plugin that makes model-run shell commands visible to the person watching:

- a **Commands** side tab in each session (alongside Computer and other panels) listing every shell command in that
  session with its status, timing, exit code, and full output, updating live for running commands;
- a **floating overlay** pinned to the bottom-right corner of the window that appears by itself when a command keeps
  running (after 1.5 s), streams the latest output and elapsed time, and collapses to a compact result chip when the
  command finishes.

The user picked "Commands tab + floating overlay from one shared store" from the three surfaces sketched during
brainstorming (tab only, overlay only, inline transcript block).

## Goals

- Show live, auto-updating output and elapsed time for a shell command while the model's shell call is still running,
  without the user opening or clicking anything.
- Keep a persistent per-session **Commands** tab: running commands first, then finished ones newest-first; select a
  command to read its output; copy output.
- Floating overlay that needs no setup: appears for a command that has been running for 1.5 s; shows status, command,
  elapsed time and the tail of its output; has open-panel and dismiss actions; after completion shrinks to a ✓/✗ result
  chip (`exit`, duration); a successful chip hides itself after 6 s; a failed/timed-out/killed chip stays until
  dismissed or until another command qualifies.
- Show the command's real captured output (stdout + stderr) for commands the plugin observed live, and the
  model-visible output for older commands that only exist in the session's message history.
- Work for sessions on the window's active server and on other connected servers: every read goes through the server
  API scoped by the session's server and directory; no local file reads, no assumptions about where the capture file
  lives.
- Never change what the model sees: no server part, no synthetic messages, no tool or permission changes.

## Non-goals (v1)

- A TUI plugin. Desktop only.
- Changing or replacing the timeline's tool-call rows (the GUI API has no slot for them) or injecting synthetic
  messages into the conversation.
- Showing commands from other sessions in the overlay; other sessions are visible only in their own Commands tab.
- A settings page or persisted preferences. Delay, linger and buffer sizes are constants in `gui/copy.js` (see
  Constants).
- Notifications, sounds, OS alerts.
- Interactive terminal behavior: no pty, no stdin, no kill/interrupt, no ANSI rendering (escape sequences are stripped
  for display).
- Search/filter in the panel, or output for commands whose shell record no longer exists on the server beyond the
  message-history text.
- Dynamic tab title counts unless `tabTitle` proves reactive in the host (see Risks).

## Constraints and facts

- OpenCode Desktop 2.7.0 on this machine; GUI plugin contract `1.22`. Sibling plugins typecheck against
  `@opencode/plugin` 2.6.4 and load as GUI-only packages (`exports["./gui-experimental"]` → `gui/plugin.toml`,
  `entry = "init.js"`, CommonJS `.js` files under `gui/`, `<? extends @opencode/plugin/gui-experimental/tsconfig.json>`).
- The timeline shows shell calls as collapsed one-line rows; there is no exposed way to render inside a tool row.
- Server shell model (observed from `@opencode/schema` and `@opencode/client` 2.6.4, server 2.7.0):
  - `Shell.Info` = `{ id, status, command, cwd, shell, file, pid?, exit?, signal?, metadata, time: { started, completed? } }`;
    `status` is `"running" | "exited" | "timeout" | "killed"`.
  - Session events, both durable and forwarded on the public event stream:
    - `session.shell.started` → `data: { sessionID, shell: Shell.Info }`
    - `session.shell.ended` → `data: { sessionID, shell: Shell.Info, output: { output, cursor, size, truncated } }`
  - Shell output endpoint: `GET /api/shell/{id}/output?cursor=<byte offset>&limit=<bytes>` →
    `{ location, data: { output, cursor, size, truncated } }`. `cursor` is the absolute byte offset after the returned
    page; `size` is bytes captured so far; a consumer has more to read while `cursor < size`. Valid while the shell
    record exists (it survives exit; `shell.deleted` removes it).
  - Stored message content for a shell tool call (from `GET /api/session/{sessionID}/message`):
    `{ type: "tool", id, name: "shell", state: { status: "running" | "completed" | "error", input: { command, workdir?, timeout?, background? }, content: [{ type: "text", text }], metadata: { status, truncated, exit?, pid?, shellID? } }, time: { created, ran?, completed? } }`.
    - While the command is running, `metadata.shellID` and `metadata.pid` are present.
    - After completion, `metadata` has `status`, `truncated`, `exit` — **no `shellID`**. Output is
      `state.content[0].text` (what the model saw; may be shortened when `truncated` is true).
- Session messages endpoint: `GET /api/session/{sessionID}/message?limit=&cursor=` returns the newest page first
  (`cursor.previous` is empty at the head, `cursor.next` pages older; pass the token as `cursor` with `limit`).
- GUI window-half APIs available (installed `opencode.d.ts`, contract 1.22):
  - `Server.OnEvent(prefix, { allServers: true })` → `Signal<[ServerEvent]>`; `ServerEvent` =
    `{ type, data, serverId, server?, directory? }`, delivered for event types that start with `prefix`.
  - `Server.RequestAsync(method, path, body, { server, directory, headers?, timeout? })` → `{ ok, status, json, text, error? }`.
  - `Sessions.Get(id, server?)`, `Sessions.List({ server: "*" })`, `Sessions.Routed()`; `Session` has `serverId`, `directory`, `messagesVersion`, `version`.
  - `Layout.OpenPanel("commands", { sessionId })`; `System.Now()`, `System.CopyText(text)`; `Toast`; `ctx.CreateSignal()`;
    `task.spawn / task.wait / task.delay / task.cancel`; `ctx.Disposing`.
  - `ctx.AddPanel({ id, title, description?, icon?, width?, mobile?, tabTitle?, render(view, props), onClose? })` with
    `props = { sessionId, directory, active, placement, width, height, ... }`; `AddPanel` registers a session side tab.
  - `ctx.AddSlot({ id, at: "window.overlay", render(view, props) })` with
    `props = { server?, directory?, sessionId?, width?, height? }`; `ui.*` layout prop `pin: { left?, top?, right?, bottom? }`
    positions an out-of-flow node; `scrollY` + `stickBottom` gives auto-following scroll; `ui.icon(..., { spin: true })`;
    `view.Memo(key, version, build)`, `view.Handler(fn)`; icons `terminal`, `circle-check`, `circle-x`, `clock`,
    `copy`, `expand`, `xmark-small`, etc.
  - `ctx.AddCommand({ id, title, description?, group?, run })`, `ctx.AddMenuItem({ menu: "session.panel", id, title, ... })`.
- Capabilities: none needed. `Server.RequestAsync` read requests, events, panels, slots, `System.CopyText` take no
  capability; the plugin declares no `capabilities` in `plugin.toml`.

## Approaches considered

1. **Commands side tab only.** A session side tab like Computer: full history and output, but the user must open the
   tab to notice anything. Does not fix "I had no idea what the command was doing" while watching the chat.
2. **Floating overlay only.** Auto-appears; zero effort to notice. Transient, no history, no full output for finished
   commands once the chip is gone.
3. **Inline transcript block** (via `session.message.footer`). Lives in the conversation with no overlay, but it is
   per-turn (not per-command), renders at the bottom of the turn where it can be below the fold, and cannot attach to
   the specific tool row.
4. Technical: read the shell capture file from disk vs. page `/api/shell/{id}/output`. Paging was picked: it has
   cursor semantics built for consumers, and works for remote servers where the capture file is on another machine.

**Pick:** 1 + 2 from one shared store (the user's choice from the sketch). The tab is the permanent home for history
and full output; the overlay is what makes progress visible without opening anything.

## Architecture

One GUI-only package, id `shell-live`, display name "Shell Live", package name `opencode-shell-live`, installed from a
local directory or the OpenPlugins marketplace. No server part, no RPC, no TUI part.

```
opencode-shell-live/
  package.json            name, exports { "./gui-experimental": "./gui/plugin.toml" }, files ["gui"], scripts
  README.md  LICENSE  .gitignore
  docs/superpowers/specs/2026-12-31-opencode-shell-live-design.md
  gui/
    plugin.toml           id="shell-live", contract="1.22", entry="init.js", no capabilities
    package.json          { "private": true, "type": "commonjs" }
    tsconfig.json         extends @opencode/plugin/gui-experimental/tsconfig.json, checkJs true
    copy.js               UI strings + constants (delays, sizes, limits)
    state.js              pure logic: event normalization, history extraction, merge, selectors, formatting, ANSI strip,
                          output buffer append/cap, overlay state machine
    store.js              window-scoped store: service adapters, event ingestion, history loader, output poller,
                          timers, dismissal/selection; built on state.js
    panel.js              Commands panel render
    overlay.js            floating overlay render
    init.js               defineWindow: services, store, subscriptions, AddPanel, AddSlot, AddCommand, AddMenuItem
  test/
    state.test.js  store.test.js     vitest (node), pure logic and store behavior with fake adapters
  tsconfig.json  vitest.config.js
```

`init.js` creates the environment object (services, `changed = ctx.CreateSignal()`, store) the way sibling plugins do;
`ctx.Disposing` tears everything down (cancel tasks, mark disposed).

### State model

Two kinds of command rows, both keyed per session (`sessionKey = server + "\0" + sessionID`):

**Live entry** (one per shell id observed from events, or adopted from a running history part):

```
{
  kind: "live", key: "shell:" + shellID,
  server, sessionID, shellID,
  command, cwd,
  startedAt,          // shell.time.started from the server (ms)
  receivedAt,         // System.Now() when the plugin saw the start; used for running elapsed (clock-skew safe)
  completedAt?,       // shell.time.completed when ended
  status: "running" | "exited" | "timeout" | "killed",
  exit?, signal?,
  output,             // display buffer: ANSI-stripped text, tail-capped to OUTPUT_BUFFER_CHARS
  trimmed,            // true once the front of the buffer was dropped
  cursor, size,       // server byte cursor already consumed / total bytes captured
  outputState: "idle" | "streaming" | "complete" | "unavailable",
  endedOutput?        // fallback text from the session.shell.ended payload until final pages are read
}
```

**History entry** (one per shell tool part in the session's stored messages):

```
{
  kind: "history", key: "tool:" + toolCallID,
  server, sessionID, toolCallID,
  command, workdir?, background?,
  startedAt?, completedAt?,        // part.time.created / part.time.completed
  status: "running" | "completed" | "error" | "unknown",
  exit?, truncated?,
  output,                          // state.content text, ANSI-stripped
  shellID?                         // metadata.shellID while the part is still running
}
```

### Store (window-scoped, `store.js`)

Built with injected adapters so the polling and loading logic is unit-testable with fakes:
`createStore({ now, request, emit, schedule })` where `request(method, path, options)` wraps
`Server.RequestAsync` and `emit()` fires the window signal. State per window:

- `sessions: Map<sessionKey, { live: Map<shellID, LiveEntry>, history: { entries: Map<toolCallID, HistoryEntry>, loaded: boolean,
  loading: boolean, error?: string, nextCursor?: string, exhausted: boolean, lastLoadedAt?: number }, refreshPending?: boolean }>`
- `selected: Map<sessionKey, string>` (selected command key), `dismissed: Set<sessionKey + "\0" + shellID>`
- `observed: Set<sessionKey>` (registered by an open Commands panel and, for the overlay, the routed session)
- `inFlight: Set<shellID>` so a tick never double-fetches one command

**Retention and memory bounds:**

- Live metadata entries arrive for every session on every connected server (they are small: command, cwd, times,
  status, exit). Running entries are never evicted. Finished entries whose session is not observed are capped at
  `LIVE_FINISHED_MAX` (500) per window, oldest evicted first.
- Output buffers (`output` text, up to `OUTPUT_BUFFER_CHARS`) are only held for **observed** sessions, and within an
  observed session only for its running entries plus the `BUFFERED_COMMANDS_PER_SESSION` (20) most recent finished
  entries. When an entry loses its buffer, its `cursor` resets to 0 and `outputState` back to `"idle"`, so selecting or
  re-observing it later re-fetches from the start of the shell record when it still exists (a 404 falls back to
  history text). Leaving the observed set drops the finished entries' buffers; a command still running while
  unobserved is re-fetched from cursor 0 when the session is observed again.
- History (entries for a session whose panel was opened) is kept for at most `HISTORY_SESSIONS_MAX` (8) sessions in LRU
  order of last panel open/view; older histories are dropped whole and re-loaded on demand.
- Dismissal entries are dropped when their live entry is evicted; selection is dropped when its history is dropped.

**Event ingestion** (`init.js` subscribes once per window, `Server.OnEvent("session.shell", { allServers: true })`):

- `session.shell.started`: resolve `server = event.server ?? event.serverId`, `data = unwrap(event.data)`; upsert the live
  entry with `receivedAt = now()`. Never resets an existing output buffer if the event repeats.
- `session.shell.ended`: upsert/complete the live entry: `status`, `exit`, `signal`, `completedAt`, store the payload
  output as fallback; keep the entry after completion so the panel, overlay chip and selection still see it.
- `Server.OnEvent("session.tool", { allServers: true })`: if the event's session has an open Commands panel, mark
  history dirty for a debounced refresh (600 ms). (`session.tool.input.started` carries `name`; success/failure events
  carry `sessionID`.) This catches new shell tool parts and their updated metadata/output.
- Event payloads may be wrapped; normalize defensively (as sibling `unwrapEventPayload` does) and ignore malformed ones.

**Output polling** (one task loop per window, `task.spawn` + `task.wait(POLL_SECONDS)`, defaults in Constants):

- On each tick, for every **observed** session:
  - for each live entry that is `running`, or is finished with `outputState` not yet `complete`/`unavailable`:
    if not in `inFlight`, call `GET /api/shell/{shellID}/output?cursor=<cursor>&limit=<POLL_LIMIT>` with
    `{ server, directory }` (directory resolved from `Sessions.Get(sessionID, server)?.directory`, falling back to
    `event.directory`).
  - Response handling (tolerate `json.data` or bare json):
    - append `data.output` through `appendOutput(entry, text, data.cursor, data.size)` — strips ANSI, caps the buffer at
      `OUTPUT_BUFFER_CHARS` dropping from the front at a line boundary, sets `trimmed`;
    - `cursor = data.cursor`, `size = data.size`; `outputState = "streaming"`.
    - When `cursor >= size`: if `status === "running"`, wait for more; else `outputState = "complete"`.
    - 404 → `outputState = "unavailable"` (keep what was collected; history fallback may fill the text).
    - Other failures → leave state for the next tick with a small backoff (e.g. retry at most every 2 s per command).
  - When a live entry ends and its output is incomplete, keep fetching until `cursor >= size`; if the requests fail, apply
    `endedOutput` once (append only what extends the buffer) and mark complete.
  - The ended event's `output` page semantics are not relied on: final pages from the output endpoint are authoritative.
- If anything changed, or there is an observed running command (elapsed time ticks), `emit()` at most once per tick.
  When nothing is running in an observed session and there is no pending chip or refresh, the tick does no work and
  does not emit.
- A live entry adopted from a running history part (see below) starts with `cursor = 0`, `size = 0`, `outputState = "idle"`
  and is polled like any other.

**History loading** (in `store.js`, for a session whose Commands panel opens):

- `loadHistory(server, sessionID, { pages })` lists `GET /api/session/{sessionID}/message?limit=50` and follows
  `cursor.next` to older pages; collects only `content` items with `type === "tool"` and `name === "shell"`. The store
  keeps the session's `nextCursor` (token for the next older page) and `exhausted` flag.
- First open walks `HISTORY_FIRST_PAGES` (4 pages, up to 200 messages) or until exhausted. A refresh (dirty or on
  re-open) walks from page 1 only until it reaches the oldest already-stored toolCallID, or `HISTORY_FIRST_PAGES`.
- **Load older:** while `!exhausted` and fewer than `HISTORY_MAX_PAGES` (40) pages have been loaded for the session,
  the panel shows a `Load older commands` row at the end of the command list; activating it loads
  `HISTORY_OLDER_PAGES` (4) more pages from `nextCursor`, merges, and keeps the selection. At `HISTORY_MAX_PAGES` or
  exhaustion the row disappears. Loading shows `Loading older commands…` on the row; failure shows `Couldn't load
  older commands` with Retry. The finished count in the panel header reflects commands loaded so far.
- `extractShellHistory(messages)` (pure) produces HistoryEntry rows; `mergeHistory(existing, fetched)` replaces entries
  by `toolCallID` and adds new ones.
- When a history entry is `status: "running"` and carries `shellID` with no live entry for that id, adopt it into the
  live map (`startedAt = part.time.created`, `receivedAt = now()`, `cwd = workdir ?? session.directory`) and start
  polling. This recovers commands that were already running when the plugin loaded or reloaded.
- History errors are shown in the panel as a muted line with a Retry action; they never block live commands.

**Merging live and history for display** (`commandsForSession`, pure in `state.js`):

1. Start with history entries.
2. Link each live entry to a history entry: exact match by `shellID`; otherwise (after completion, when metadata lost the
   id) the closest unlinked history entry with the same `command` whose `startedAt` is within 5 s of the live entry's
   `startedAt`.
3. A linked pair renders as one row: live timing/status/exit/output win; history output is the fallback when the live
   buffer is empty or unavailable. An unlinked live entry renders as its own row (covers the moment before the message
   part appears, and shells not represented by a tool part).
4. Partition: running rows first by `startedAt` ascending; finished rows after by `completedAt ?? startedAt` descending.
5. Selected row: `selected[sessionKey]` if it still exists, else the first running row, else the newest finished row.

### Commands panel (`panel.js`)

Registered with `ctx.AddPanel({ id: "commands", title: "Commands", description: "Shell commands the agent ran in this
session, with live output", icon: "terminal", width: 460, mobile: { title: "Commands", order: 44, kind: "menu", icon:
"terminal", cached: true }, render: ... })`, plus `onClose` to unregister the panel from the observed set. An
`AddCommand` ("Shell Live: Open Commands") and a `session.panel` menu item open it via
`Layout.OpenPanel("commands", { sessionId })`. `tabTitle` returns `Commands · N` while N commands run only if it proves
reactive in the host; otherwise the title stays "Commands" (Risks).

Layout (top to bottom, fills the tab, padded 12, gap 8):

```
┌ Commands ────────────────────────────────┐
│ 1 running · 12 finished                  │
│ ┌──────────────────────────────────────┐ │
│ │ ◌ npm test            running  1:12  │ │  ← selected row highlighted
│ │ ✓ git status          exit 0   0.4s  │ │
│ │ ✗ flutter build       exit 1  42.0s  │ │
│ └──────────────────────────────────────┘ │
│ Output                            Copy   │
│ ┌──────────────────────────────────────┐ │
│ │ > vitest run                         │ │
│ │  FAIL src/foo.test.ts:14             │ │
│ │  … auto-follows while running        │ │
│ └──────────────────────────────────────┘ │
└──────────────────────────────────────────┘
```

- Header: `Commands` (14 semibold) + summary line (12 muted): `"{n} running · {m} finished"` (or just finished count).
- Command list: bounded-height scrollable column (`scrollY`, about 45% up to a 220 px cap, minimum 96 px). Each row is
  clickable (pointer cursor, hover fill); selecting sets `selected[sessionKey]`, emits, and the output pane updates.
  After the last row, while more history exists (`!exhausted` and pages loaded < `HISTORY_MAX_PAGES`), a muted
  `Load older commands` row sits at the bottom of the list (states as in History loading: loading / error + Retry).
  - Glyph: running → spinning `refresh`/clock icon (static when `view.reducedMotion`); exited 0 → `circle-check`
    (`status-success`); nonzero exit, error → `circle-x` (`status-danger`); timeout → `clock` (`status-warning`);
    killed → `circle-ban-sign` (`text-muted`).
  - Command: mono 12, single line, truncated; full command available in the output header/tooltip.
  - Meta on the right: running → elapsed `m:ss` (ticks every second from the store tick); finished → duration (using
    server timestamps) and, when non-zero, `exit N` in danger; `timeout`/`killed` label instead of exit.
  - Rows with live streaming output show a subtle "live" cue only through the spinner and moving output; no other
    animation.
- Output pane: grows to fill remaining height (`grow: 1`, `minH: 120`), bordered card:
  - Header row: `Output` label (11 semibold, weak) + status summary for the selected row (duration/exit) + `Copy`
    icon button (`System.CopyText` of the selected row's full buffered output, brief `Copied`/toast feedback).
  - Body: scrollable mono text (`size 12`, `lineHeight 18`, `selectable: true`, `wrap: true`) showing the selected
    row's output, capped to the last `DISPLAY_MAX_CHARS` of the buffer. When `trimmed` (or the display cap drops text),
    a muted first line says `Earlier output hidden`. While the selected command is running, `scrollY` + `stickBottom`
    auto-follows; finished commands open at the top. Empty output: muted `Waiting for output…` while running, `No
    output.` when finished. When `truncated` is true on a history-only command, a muted caption says `Shortened output`.
- Empty state (no rows): centered muted `terminal` icon, `No shell commands yet` (13 semibold), and `Commands the agent
  runs in this session will stream here.` (12 muted). History-loading state shows a muted `Loading earlier commands…`
  line above/inside the list until the first page returns; load errors show `Couldn't load earlier commands` + Retry.
- The panel calls `ensureHistory` on first render for that session, registers the session in `observed`, and refreshes
  history when dirty. All rendering is wrapped in `view.Memo` keyed by the store signal version, session key,
  `width`, `height`, and the selected key.

### Floating overlay (`overlay.js`)

Registered with `ctx.AddSlot({ id: "overlay", at: "window.overlay", render })`. The render reads the routed session
from the slot props (`props.sessionId`, falling back to `Sessions.Routed()?.id`), resolves its server
(`Sessions.Get(...)?.serverId` / `props.server`) and renders either nothing or a card pinned
`pin: { right: 20, bottom: 20 }`, `~`theme colors: `surface-1` fill, `border-weak` border, radius 12,
`shadow: "floating"`, clip.

Card width follows the window: `cardWidth = min(420, props.width - 40)` when `props.width` is known (and 420
otherwise). If the reported width is below 360 the overlay renders nothing — narrow/mobile layouts rely on the
Commands panel's mobile view instead. The output body height clamps to
`min(OVERLAY_OUTPUT_MAX_H, max(60, floor(props.height * 0.3)))` when `props.height` is known. `props.width` and
`props.height` are part of the overlay memo version.

**Visibility state machine** (`overlayState(store, sessionKey, now)`, pure, tested):

- A live entry **qualifies** when it is not dismissed and has been running for at least `OVERLAY_DELAY_MS` (1500 ms,
  measured from `receivedAt`), or it finished and its own duration (`completedAt - startedAt`, or `receivedAt`-based
  when server times are missing) is at least `OVERLAY_DELAY_MS`.
- If any qualifying entry is running → **running mode** for the oldest qualifying running entry (sticky while others
  start). Header notes `+N running` when more than one qualifies.
- Else if the most recently completed qualifying entry is visible → **result mode**:
  - successful (`status === "exited" && exit === 0`): shown until `completedAt + RESULT_LINGER_MS` (6000 ms, compared
    against local completion-observed time to avoid clock skew), then hidden;
  - any other completion (non-zero exit, timeout, killed, signal): stays until dismissed or until a new command
    qualifies.
- Dismissing (×) adds the entry to `dismissed`, hiding it in both modes permanently for this window.
- A command that finishes before reaching the delay never shows the overlay (it is still listed in the Commands tab).

**Running mode card:**

```
┌ ◌ npm test                       1:12   ⤢  × ┐
│ > vitest run                                 │
│  FAIL src/foo.test.ts:14                     │
│  … tail of output, auto-follow               │
└──────────────────────────────────────────────┘
```

- Header row: spinner glyph (`ui.icon(..., { spin: true })`), command in mono 12 semibold one line truncated (`grow: 1`),
  elapsed `m:ss` in mono 12 muted, `+N running` muted when applicable, an open-panel icon button (`expand`, tooltip
  "Open Commands") and a dismiss icon button (`xmark-small`, tooltip "Dismiss").
- Body (only while output exists or the command is running): the tail of the output in mono 11–12, wrapped, max height
  `OVERLAY_OUTPUT_MAX_H` (~112 px), `scrollY` + `stickBottom`, with a leading muted `Waiting for output…` line until
  the first bytes arrive. `Earlier output hidden` muted line when trimmed.
- Height shrinks to fit when there is no output yet (header only).

**Result mode card** (single row, no body):

```
┌ ✓ npm test · exit 0 · 12.4s              ⤢  × ┐
┌ ✗ flutter build · exit 1 · 42.0s         ⤢  × ┐
```

- `circle-check` in `status-success` or `circle-x` in `status-danger` (timeout `clock` warning, killed
  `circle-ban-sign` muted), command mono truncated, then `exit N` (only when non-zero; muted on success as `exit 0`) and
  duration; open/dismiss buttons as above.

**Interactions:** clicking the command text or the open button selects that command in the store and calls
`Layout.OpenPanel("commands", { sessionId })`. Dismiss does not open the panel. Buttons stop propagation (no nested
press handlers that both fire). The card only renders inside a routed session (`props.sessionId`), and only for that
session's server.

### Constants (initial values, in `gui/copy.js`)

| Name | Value | Meaning |
| --- | --- | --- |
| `POLL_SECONDS` | `0.5` | tick and output-paging period while an observed command is active |
| `POLL_LIMIT` | `65536` | bytes requested per output page |
| `OUTPUT_BUFFER_CHARS` | `131072` | in-memory tail cap per command after ANSI stripping |
| `DISPLAY_MAX_CHARS` | `32768` | tail of the buffer rendered in the panel output pane |
| `OVERLAY_DELAY_MS` | `1500` | a command must run this long to qualify for the overlay |
| `OVERLAY_OUTPUT_MAX_H` | `112` | max height of the overlay's output body in points |
| `RESULT_LINGER_MS` | `6000` | success chip auto-hide time |
| `HISTORY_PAGE_LIMIT` | `50` | messages per history page |
| `HISTORY_FIRST_PAGES` | `4` | pages loaded on first open and on a dirty refresh |
| `HISTORY_OLDER_PAGES` | `4` | pages loaded per "Load older commands" activation |
| `HISTORY_MAX_PAGES` | `40` | hard cap of history pages loaded per session (2000 messages) |
| `HISTORY_SESSIONS_MAX` | `8` | sessions whose loaded history is kept, LRU by last panel view |
| `HISTORY_REFRESH_DEBOUNCE_MS` | `600` | debounce for dirty refreshes |
| `LIVE_FINISHED_MAX` | `500` | finished live entries kept per window, oldest evicted first |
| `BUFFERED_COMMANDS_PER_SESSION` | `20` | finished entries per observed session whose output buffer is kept |

### Pure helpers in `state.js` (all unit-tested)

- `normalizeShellStarted(eventData)`, `normalizeShellEnded(eventData)` — tolerate wrapped payloads, validate required
  fields, return `null` for malformed events.
- `createLiveEntry(info, receivedAt)`, `completeLiveEntry(live, info, endedOutput, now)`.
- `appendOutput(live, chunk, cursor, size)` — strip ANSI, append, cap tail at a line boundary, mark trimmed; never
  shrinks cursor/size; ignores pages that do not advance the cursor.
- `stripAnsi(text)` — removes CSI/SGR/OSC escape sequences.
- `extractShellHistory(messages)` / `mergeHistory(entries, fetched)`.
- `commandsForSession({ live, history }, selectedKey)` — link, merge, partition, default selection (see above).
- `overlayState(liveEntries, dismissed, sessionKey, now)` — qualification, running focus, result linger.
- `formatDuration(ms)` (`0.4s`, `12.4s`, `1:12`, `1:02:03`), `formatElapsed(ms)` (`m:ss`), `formatExit(row)`.
- `sessionKeyOf(server, sessionID)`, `rowOutputForDisplay(row, maxChars)` (cap + `Earlier output hidden` flag).
- `isSuccess(row)`, `qualifies(row, now)`.

### Store behaviors to test in `store.test.js` (with fake request/now)

- A started event creates a live entry; a tick pages output from cursor 0 to size and appends pages in order; a second
  tick sends `cursor = previous cursor`; `emit` is called at most once per tick.
- 404 from the output endpoint marks the entry unavailable and stops polling it; other failures retry with backoff.
- End event marks status/exit/completedAt; final pages are fetched until `cursor >= size`; ended payload text is used
  only as a fallback.
- History load pages through `cursor.next`, extracts only shell tool parts, stops after `HISTORY_FIRST_PAGES`, and
  "load older" continues from `nextCursor` in `HISTORY_OLDER_PAGES` chunks until `HISTORY_MAX_PAGES`, exhaustion, or a
  failure (retry keeps the cursor); a running part with `shellID` is adopted into the live map and polled.
- Retention: finished live entries beyond `LIVE_FINISHED_MAX` are evicted oldest-first; running entries are never
  evicted; leaving the observed set drops buffers and resets cursor to 0 so re-observing re-fetches from the start;
  only the newest `BUFFERED_COMMANDS_PER_SESSION` finished entries of an observed session keep buffers; history LRU
  keeps at most `HISTORY_SESSIONS_MAX` sessions.
- Unobserved sessions are never polled; observing a session starts polling its running entries; unobserving with a
  command still running stops the requests and resumes from the saved cursor later.
- Dismiss and selection memory; disposal cancels tasks and never calls `emit` afterwards.

## Errors and edge cases

- **Silent commands / no output:** overlay still shows header + elapsed (body shows `Waiting for output…`); panel row
  shows spinner/elapsed, detail shows `Waiting for output…` then `No output.`
- **Fast commands (< 1.5 s):** no overlay; visible in Commands tab; output may never have been paged live, so selecting
  it triggers paging while the shell record exists, otherwise the history text is shown.
- **Shell record gone (404 `output`):** keep the collected buffer, mark unavailable, fall back to history text if the
  live buffer is empty; no repeated requests.
- **Multiple running commands in one session:** panel lists all running (oldest first); overlay shows the oldest
  qualifying one and `+N running`.
- **Background shells (`background: true`):** same handling; a shell running for minutes keeps the overlay visible
  until dismissed or finished.
- **Subagent sessions:** their shell events arrive with their own session ids and are stored under their own session
  keys; the overlay ignores them unless that subagent session is routed; their Commands tab works when the session is
  opened.
- **Remote server / clock skew:** running elapsed uses `receivedAt` (local clock); completed duration uses the server's
  own started/completed timestamps; requests carry `{ server, directory }`.
- **Session without a resolved directory:** retry resolution at request time from `Sessions.Get`; if still unknown,
  skip requests until resolved (never guess a directory).
- **Plugin or window reload mid-command:** live map is empty; opening the Commands tab adopts the running tool part
  (via `metadata.shellID`) and relinks completed ones from history; the overlay repopulates when the next
  `session.shell.started` arrives (a command already running before reload cannot be timed from `receivedAt`, so it
  qualifies only after another 1.5 s of observation — acceptable).
- **Very large output:** buffer tail-capped; panel renders only the last `DISPLAY_MAX_CHARS`; full output remains
  available through the shell record while it exists.
- **Malformed or duplicate events:** normalized/ignored; upserts never wipe collected output or cursor.
- **Disposal:** `ctx.Disposing` marks disposed, cancels the task loop, clears timers, and suppresses further `emit`.

## Testing and verification

- `npm test` — vitest (node environment) covering `state.js` exhaustively (event normalization, ANSI stripping, buffer
  cap/trim, history extraction/merge, live/history linking including ambiguous duplicates, partition/order/default
  selection, overlay state machine incl. delay boundary, linger boundary, failure persistence, dismissal, clock skew)
  and `store.js` with fake adapters (paging loop, backoff/404, history pages, adoption, observation gating, disposal).
- `npm run typecheck:gui` — `tsc --noEmit -p gui/tsconfig.json` (checkJs) with `@opencode/plugin` 2.6.4 installed;
  root `npm run typecheck` is a no-op/alias since there is no server TS.
- Manual check in OpenCode Desktop 2.7.0 (the real acceptance test):
  1. Add the local plugin directory to `~/.config/opencode/opencode.jsonc` plugins (or a project `opencode.json`),
     approve the plugin in the app.
  2. In a session, have the model run a shell command that prints lines over ~5 s (`for i in 1 2 3 4 5; do echo line $i;
     sleep 1; done`): overlay appears after ~1.5 s with elapsed and streamed lines; on success it shows a `✓ … exit 0`
     chip and hides after ~6 s; the Commands tab shows the command and its full output.
  3. Failing command (`echo oops; exit 3` after 2 s): chip shows `✗ … exit 3`, stays; dismiss hides it; a new long
     command replaces it.
  4. Fast silent command (`true`): no overlay; row in Commands tab shows duration and `No output.`
  5. Overlay dismissal while running stays hidden through completion; switching sessions swaps the overlay; clicking
     open focuses the Commands tab with the command selected; Copy copies output.
  6. Open Commands on a session with older history (including after plugin reload): earlier shell commands and
     model-visible outputs appear; running command after reload is adopted and streams.
  7. Overlay does not block clicks on the timeline/composer outside the card; narrow panel/mobile layout renders the
     list and output without overflow, and the overlay is hidden below 360 pt of window width (clamped to the window
     width above that).

## Risks and things to verify early

- **`window.overlay` slot behavior:** confirm it spans the window content and `pin` positions the card relative to the
  window's bottom-right; confirm clicks outside the card pass through and buttons inside receive presses. If the slot
  cannot host an out-of-flow card, fall back to `window.right`/`window.bottom` placement or report back before
  choosing a heavier surface (`AddWindow`).
- **Event delivery:** confirm `session.shell.started/ended` arrive through `Server.OnEvent("session.shell", {
  allServers: true })` in the window half, and the actual nesting of `event.data` (unwrap accordingly).
- **Output endpoint envelope and post-exit availability:** confirm `GET /api/shell/{id}/output` returns `{ data: {...} }`
  (not bare), works after exit, and `cursor`/`size` behave as byte offsets; confirm `ended.output` is not needed for
  normal completion.
- **Rendering volume:** `ui.text` with up to 32 KiB wrapped mono text inside `scrollY` + `stickBottom` must stay
  responsive; if not, slice display to a smaller tail (e.g. 8 KiB) or render lines individually.
- **`tabTitle` reactivity:** if the strip does not re-evaluate `tabTitle` on the store signal, keep the static title
  `Commands` (running count remains in the panel header and overlay).
- **`task.wait` / loop lifetime:** confirm the loop task is cancelled on reload/dispose as sibling panels do.
- **Messages endpoint cursor:** confirm the `cursor.next` token works as `?cursor=<token>&limit=50` across pages and
  that the newest page is enough for dirty refreshes.

## Build order

1. Scaffold the package (package.json, gui/plugin.toml, gui/package.json, tsconfigs, vitest config, copy.js).
2. Write `state.js` tests first, then `state.js`.
3. Write `store.js` tests with fake adapters, then `store.js`.
4. Wire `init.js` (services, store, event subscriptions, AddPanel, AddSlot, AddCommand, AddMenuItem); verify the
   overlay slot / event facts from the Risks list early with a minimal render.
5. Build `panel.js`, then `overlay.js`.
6. README, manual verification in Desktop, polish.
