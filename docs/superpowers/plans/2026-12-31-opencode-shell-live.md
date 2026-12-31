# Shell Live Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Ship `opencode-shell-live` — an OpenCode Desktop GUI plugin that shows model-run shell commands live in a per-session **Commands** side tab and a floating overlay for longer-running commands.

**Architecture:** One GUI-only CommonJS package under `gui/`. Pure logic lives in `gui/state.js` (event normalization, history extraction, live/history linking, overlay state machine, buffer capping, formatting). `gui/store.js` is a window-scoped store built on `state.js` with injected adapters (`now`, `request`, `resolveDirectory`, `emit`, `constants`) so polling and history logic are unit-tested. `gui/init.js` wires the window half (services, events, task loop, `AddPanel`, `AddSlot`, `AddCommand`, `AddMenuItem`); `gui/panel.js` and `gui/overlay.js` render with `ui.*` nodes. No server part, no RPC, no capabilities.

**Tech Stack:** JavaScript (CommonJS in `gui/`, ESM tests under `test/` via `createRequire`), `@opencode/plugin` 2.6.4 GUI types (`@opencode/plugin/gui-experimental`), `@opencode/ui` runtime module, vitest 5, TypeScript `checkJs` for `gui/`.

**Spec:** `docs/superpowers/specs/2026-12-31-opencode-shell-live-design.md`

## Global Constraints

- Package name `opencode-shell-live`; plugin id `shell-live`; display name `Shell Live`; `gui/plugin.toml` has `contract = "1.22"`, `entry = "init.js"`, and **no** `capabilities`.
- GUI-only package: `package.json` `exports` is `{ "./gui-experimental": "./gui/plugin.toml" }`; no server or TUI export.
- `gui/*.js` are CommonJS (`.js` + `gui/package.json` `{ "private": true, "type": "commonjs" }`); root `package.json` is `"type": "module"`; tests use `createRequire(import.meta.url)` to load `gui/` modules.
- Every server read goes through the window's `Server.RequestAsync(method, path, null, { server, directory })` (wrapped by the `request` adapter). Never read shell capture files or local paths; never write to the server or session.
- Request paths: `/api/shell/{id}/output?cursor=<bytes>&limit=<bytes>`, `/api/session/{sessionID}/message?limit=<n>[&cursor=<token>]`.
- Constants live only in `gui/copy.js` with the spec's values: `POLL_SECONDS 0.5`, `POLL_LIMIT 65536`, `OUTPUT_BUFFER_CHARS 131072`, `DISPLAY_MAX_CHARS 32768`, `OVERLAY_DELAY_MS 1500`, `OVERLAY_OUTPUT_MAX_H 112`, `RESULT_LINGER_MS 6000`, `HISTORY_PAGE_LIMIT 50`, `HISTORY_FIRST_PAGES 4`, `HISTORY_OLDER_PAGES 4`, `HISTORY_MAX_PAGES 40`, `HISTORY_SESSIONS_MAX 8`, `HISTORY_REFRESH_DEBOUNCE_MS 600`, `LIVE_FINISHED_MAX 500`, `BUFFERED_COMMANDS_PER_SESSION 20`, `RETRY_BACKOFF_MS 2000`.
- All UI strings come from `gui/copy.js`; colors use theme tokens only (`surface-1`, `border-weak`, `text-strong`, `text-weak`, `text-muted`, `status-success`, `status-danger`, `status-warning`, `bg-base`), never hex.
- No settings page; no synthetic messages; no console logging of command text or output.
- `npm run check` = `npm run typecheck` (`tsc --noEmit -p gui/tsconfig.json`) + `npm test` (`vitest run`) must pass at the end of every task.
- Error copy in the UI uses the exact labels in `copy.js`: `Earlier output hidden`, `Shortened output`, `Waiting for output…`, `No output.`, `Load older commands`, `Loading older commands…`, `Couldn't load older commands`, `Loading earlier commands…`, `Couldn't load earlier commands`, `Retry`, `Copied`, `No shell commands yet`, `Commands the agent runs in this session will stream here.`

## Shared data shapes (`gui/state.js` contracts)

```js
// LiveEntry — created/updated by state.js, held in store.js maps under key "shell:<shellID>"
{ kind: "live", key, server, sessionID, shellID, command, cwd,
  startedAt, receivedAt, completedAt?, observedEndAt?, status: "running"|"exited"|"timeout"|"killed",
  exit?, signal?, output, trimmed, cursor, size, outputState: "idle"|"streaming"|"complete"|"unavailable",
  endedOutput?, retryAt? }

// HistoryEntry — extracted from stored message tool parts, key "tool:<toolCallID>"
{ kind: "history", key, server, sessionID, toolCallID, command, workdir?, background,
  startedAt?, completedAt?, status: "running"|"completed"|"error"|"unknown", exit?, truncated,
  output, shellID? }

// Row — derived by commandsForSession for the panel
{ key,                       // live.key when a live entry is linked or standalone, else history.key
  live?, history?, server, sessionID, command,
  state: "running"|"success"|"failed"|"error"|"timeout"|"killed"|"unknown",
  exit?, startedAt?, completedAt?, durationMs?, elapsedFrom?,
  output, outputSource: "live"|"history"|"none", trimmed, shortened, outputState? }

// historyStatus(sessionKey) —
{ loaded, loading, loadingOlder, error, errorMode: "first"|"older"|undefined, exhausted,
  pagesLoaded, nextCursor, hasMore, dirty }
```

## Review Focus

1. Output with no newline or one very long line — `trimToTail` must cut hard at the limit and never return an empty string for non-empty text (tested in Task 2).
2. ANSI colors, OSC hyperlinks, and malformed escape fragments — `stripAnsi` removes complete sequences and leaves incomplete ones untouched without throwing (tested in Task 2).
3. Server/desktop clock skew and missing timestamps — running elapsed never negative and measured from `receivedAt`; success-chip linger uses local `observedEndAt` (tested in Task 4).
4. Duplicate, reordered, or stale events/pages — repeated `started` keeps the buffer, `ended` before `started` creates a finished entry, stale cursors neither duplicate nor shrink output (tested in Tasks 2, 5, 6).
5. Malformed payloads and unexpected API JSON — non-shell/malformed message parts skipped, bad response bodies backed off, 404s settle to unavailable with at most the ended fallback (tested in Tasks 2, 3, 6).

---

### Task 1: Package scaffolding, constants, and test harness

**Files:**
- Create: `package.json`, `vitest.config.js`, `.gitignore`, `LICENSE`, `gui/plugin.toml`, `gui/package.json`, `gui/tsconfig.json`, `gui/copy.js`, `test/copy.test.js`
- Commit `package-lock.json` after `npm install`.

**Interfaces:**
- Produces: `gui/copy.js` → `{ labels, constants, summaryText(runningCount, finishedCount), moreRunningText(count) }`.

- [ ] **Step 1: Create the package files**

`package.json`:
```json
{
  "name": "opencode-shell-live",
  "version": "0.1.0",
  "private": true,
  "type": "module",
  "description": "Live output for the shell commands the agent runs, in an OpenCode Desktop side tab and floating overlay",
  "author": "Danish Hakim",
  "license": "MIT",
  "keywords": ["opencode", "plugin", "shell", "opencode-desktop"],
  "exports": {
    "./gui-experimental": "./gui/plugin.toml"
  },
  "files": ["gui", "README.md", "LICENSE"],
  "scripts": {
    "test": "vitest run",
    "typecheck": "npm run typecheck:gui",
    "typecheck:gui": "tsc --noEmit -p gui/tsconfig.json",
    "check": "npm run typecheck && npm test"
  },
  "dependencies": {
    "@opencode/plugin": "2.6.4"
  },
  "devDependencies": {
    "@types/node": "^22.10.0",
    "typescript": "^5.7.0",
    "vitest": "^5.0.5"
  }
}
```

`gui/plugin.toml`:
```toml
#:schema ../node_modules/@opencode/plugin/gui-experimental/plugin.schema.json
id = "shell-live"
name = "Shell Live"
version = "0.1.0"
contract = "1.22"
description = "Live output for the shell commands the agent runs: a Commands side tab and a floating overlay"
entry = "init.js"
```

`gui/package.json`: `{ "private": true, "type": "commonjs" }`

`gui/tsconfig.json`:
```json
{
  "extends": "@opencode/plugin/gui-experimental/tsconfig.json",
  "compilerOptions": { "checkJs": true, "strict": false },
  "include": ["./*.js"]
}
```

`vitest.config.js`:
```js
import { defineConfig } from "vitest/config"

export default defineConfig({ test: { environment: "node" } })
```

`.gitignore`: `node_modules/`, `.DS_Store`, `coverage/`.
`LICENSE`: MIT license text with `Copyright (c) 2026 Danish Hakim` (copy the text from `../opencode-usage/LICENSE`).

- [ ] **Step 2: Write `gui/copy.js`**

```js
// Shell Live UI strings and tunable constants.

const labels = Object.freeze({
  panelTitle: "Commands",
  panelDescription: "Shell commands the agent ran in this session, with live output",
  menuTitle: "Commands",
  commandTitle: "Shell Live: Open Commands",
  commandGroup: "Shell Live",
  emptyTitle: "No shell commands yet",
  emptyBody: "Commands the agent runs in this session will stream here.",
  sessionUnavailable: "Session unavailable",
  outputTitle: "Output",
  copy: "Copy",
  copied: "Copied",
  waitingOutput: "Waiting for output…",
  noOutput: "No output.",
  earlierHidden: "Earlier output hidden",
  shortenedOutput: "Shortened output",
  loadOlder: "Load older commands",
  loadingOlder: "Loading older commands…",
  loadOlderFailed: "Couldn't load older commands",
  loadingHistory: "Loading earlier commands…",
  historyFailed: "Couldn't load earlier commands",
  retry: "Retry",
  openPanel: "Open Commands",
  dismiss: "Dismiss",
  runningLabel: "running",
  failedLabel: "failed",
})

const constants = Object.freeze({
  POLL_SECONDS: 0.5,
  POLL_LIMIT: 65536,
  OUTPUT_BUFFER_CHARS: 131072,
  DISPLAY_MAX_CHARS: 32768,
  OVERLAY_DELAY_MS: 1500,
  OVERLAY_OUTPUT_MAX_H: 112,
  RESULT_LINGER_MS: 6000,
  HISTORY_PAGE_LIMIT: 50,
  HISTORY_FIRST_PAGES: 4,
  HISTORY_OLDER_PAGES: 4,
  HISTORY_MAX_PAGES: 40,
  HISTORY_SESSIONS_MAX: 8,
  HISTORY_REFRESH_DEBOUNCE_MS: 600,
  LIVE_FINISHED_MAX: 500,
  BUFFERED_COMMANDS_PER_SESSION: 20,
  RETRY_BACKOFF_MS: 2000,
})

function summaryText(runningCount, finishedCount) {
  if (runningCount > 0) return `${runningCount} running · ${finishedCount} finished`
  return `${finishedCount} finished`
}

function moreRunningText(count) {
  return `+${count} running`
}

module.exports = { labels, constants, summaryText, moreRunningText }
```

- [ ] **Step 3: Write `test/copy.test.js`**

```js
import { createRequire } from "node:module"
import { describe, expect, it } from "vitest"

const requireGui = createRequire(import.meta.url)
const { constants, labels, summaryText, moreRunningText } = requireGui("../gui/copy.js")

describe("copy", () => {
  it("pins the design constants", () => {
    expect(constants).toMatchObject({
      POLL_SECONDS: 0.5,
      POLL_LIMIT: 65536,
      OUTPUT_BUFFER_CHARS: 131072,
      DISPLAY_MAX_CHARS: 32768,
      OVERLAY_DELAY_MS: 1500,
      OVERLAY_OUTPUT_MAX_H: 112,
      RESULT_LINGER_MS: 6000,
      HISTORY_PAGE_LIMIT: 50,
      HISTORY_FIRST_PAGES: 4,
      HISTORY_OLDER_PAGES: 4,
      HISTORY_MAX_PAGES: 40,
      HISTORY_SESSIONS_MAX: 8,
      HISTORY_REFRESH_DEBOUNCE_MS: 600,
      LIVE_FINISHED_MAX: 500,
      BUFFERED_COMMANDS_PER_SESSION: 20,
      RETRY_BACKOFF_MS: 2000,
    })
  })

  it("formats counts", () => {
    expect(summaryText(0, 0)).toBe("0 finished")
    expect(summaryText(2, 3)).toBe("2 running · 3 finished")
    expect(moreRunningText(2)).toBe("+2 running")
  })

  it("uses the spec labels", () => {
    expect(labels.panelTitle).toBe("Commands")
    expect(labels.earlierHidden).toBe("Earlier output hidden")
    expect(labels.loadOlder).toBe("Load older commands")
  })
})
```

- [ ] **Step 4: Install, run checks, commit**

Run: `npm install && npm run check`
Expected: both scripts pass. Then:
```bash
git add package.json package-lock.json vitest.config.js .gitignore LICENSE gui/plugin.toml gui/package.json gui/tsconfig.json gui/copy.js test/copy.test.js
git commit -m "chore: scaffold shell-live plugin package"
```

---

### Task 2: Event normalization, output buffer, and formatting helpers (`gui/state.js` part 1)

**Files:**
- Create: `gui/state.js`
- Create: `test/state.test.js`

**Interfaces:**
- Consumes: `constants.OUTPUT_BUFFER_CHARS` from `gui/copy.js`.
- Produces (exported from `gui/state.js`): `stripAnsi(text)`, `formatDuration(ms)`, `formatElapsed(ms)`, `sessionKeyOf(server, sessionID)`, `parseSessionKey(key)`, `unwrapEventData(payload)`, `normalizeShellStarted(payload)`, `normalizeShellEnded(payload)`, `createLiveEntry(server, sessionID, shell, receivedAt)`, `completeLiveEntry(live, shell, output, now)`, `trimToTail(text, maxChars)`, `appendOutput(entry, chunk, cursor, size, maxChars)`, `settleOutput(entry, failed)`, `resetLiveOutput(entry)`.

- [ ] **Step 1: Write failing tests in `test/state.test.js`**

```js
import { createRequire } from "node:module"
import { describe, expect, it } from "vitest"

const requireGui = createRequire(import.meta.url)
const state = requireGui("../gui/state.js")

const shell = (over = {}) => ({
  id: "sh_1",
  status: "running",
  command: "npm test",
  cwd: "/proj",
  shell: "/bin/zsh",
  file: "/tmp/sh_1.out",
  metadata: {},
  time: { started: 1000 },
  ...over,
})

describe("stripAnsi", () => {
  it("removes CSI and OSC sequences", () => {
    expect(state.stripAnsi("\u001b[31mred\u001b[0m plain")).toBe("red plain")
    expect(state.stripAnsi("\u001b]8;;https://x.test\u0007link\u001b]8;;\u0007")).toBe("link")
  })
  it("leaves incomplete escapes untouched and never throws", () => {
    expect(state.stripAnsi("50% \u001b[")).toBe("50% \u001b[")
  })
})

describe("formatting", () => {
  it("formats durations", () => {
    expect(state.formatDuration(0)).toBe("0.0s")
    expect(state.formatDuration(400)).toBe("0.4s")
    expect(state.formatDuration(12400)).toBe("12.4s")
    expect(state.formatDuration(72000)).toBe("1:12")
    expect(state.formatDuration(3723000)).toBe("1:02:03")
  })
  it("formats elapsed m:ss / h:mm:ss", () => {
    expect(state.formatElapsed(0)).toBe("0:00")
    expect(state.formatElapsed(4000)).toBe("0:04")
    expect(state.formatElapsed(72000)).toBe("1:12")
    expect(state.formatElapsed(3723000)).toBe("1:02:03")
  })
})

describe("trimToTail", () => {
  it("hard-cuts when there is no newline", () => {
    expect(state.trimToTail("abcdef", 4)).toBe("cdef")
  })
  it("cuts after the first newline past the limit", () => {
    expect(state.trimToTail("line1\nline2\nline3", 12)).toBe("line2\nline3")
  })
  it("returns text unchanged when it fits and never returns empty for 1+ chars", () => {
    expect(state.trimToTail("1234567890", 10)).toBe("1234567890")
    expect(state.trimToTail("abc\n", 1)).not.toBe("")
  })
})

describe("session keys", () => {
  it("round-trips server and session id", () => {
    const key = state.sessionKeyOf("local", "ses_1")
    expect(key).toBe("local\0ses_1")
    expect(state.parseSessionKey(key)).toEqual({ server: "local", sessionID: "ses_1" })
  })
})

describe("event normalization", () => {
  it("accepts direct and nested payloads", () => {
    expect(state.normalizeShellStarted({ sessionID: "ses_1", shell: shell() }).shell.id).toBe("sh_1")
    expect(state.normalizeShellStarted({ data: { sessionID: "ses_1", shell: shell() } }).sessionID).toBe("ses_1")
  })
  it("rejects payloads without sessionID or a valid shell", () => {
    expect(state.normalizeShellStarted({ shell: shell() })).toBeNull()
    expect(state.normalizeShellStarted({ sessionID: "ses_1", shell: { id: "sh_1" } })).toBeNull()
    expect(state.normalizeShellEnded("nope")).toBeNull()
  })
  it("keeps a valid ended output page and drops malformed ones", () => {
    const ended = state.normalizeShellEnded({
      sessionID: "ses_1",
      shell: shell({ status: "exited", exit: 0 }),
      output: { output: "ok\n", cursor: 3, size: 3, truncated: false },
    })
    expect(ended.output).toEqual({ output: "ok\n", cursor: 3, size: 3, truncated: false })
    expect(state.normalizeShellEnded({ sessionID: "ses_1", shell: shell(), output: "junk" }).output).toBeUndefined()
  })
})

describe("live entries", () => {
  it("creates a running entry with output state", () => {
    const live = state.createLiveEntry("local", "ses_1", shell(), 1500)
    expect(live).toMatchObject({
      kind: "live", key: "shell:sh_1", server: "local", sessionID: "ses_1", shellID: "sh_1",
      command: "npm test", cwd: "/proj", startedAt: 1000, receivedAt: 1500, status: "running",
      output: "", trimmed: false, cursor: 0, size: 0, outputState: "idle",
    })
  })
  it("completes an entry without losing collected output", () => {
    const live = state.createLiveEntry("local", "ses_1", shell(), 1500)
    const withOutput = { ...live, output: "partial", cursor: 4, size: 4, outputState: "streaming" }
    const done = state.completeLiveEntry(
      withOutput,
      shell({ status: "exited", exit: 3, time: { started: 1000, completed: 4200 } }),
      { output: "boom\n", cursor: 5, size: 5, truncated: false },
      5000,
    )
    expect(done).toMatchObject({
      status: "exited", exit: 3, completedAt: 4200, observedEndAt: 5000,
      endedOutput: "boom\n", output: "partial", cursor: 4, outputState: "streaming",
    })
  })
})

describe("output buffer", () => {
  it("appends, strips ANSI, advances the cursor, and ignores stale pages", () => {
    const live = state.createLiveEntry("local", "ses_1", shell(), 1500)
    const r = state.appendOutput(live, "\u001b[32mhello\u001b[0m\n", 6, 6)
    expect(r.changed).toBe(true)
    expect(r.entry).toMatchObject({ output: "hello\n", cursor: 6, size: 6, outputState: "streaming" })
    const stale = state.appendOutput(r.entry, "xyz", 6, 6)
    expect(stale.changed).toBe(false)
    expect(stale.entry.output).toBe("hello\n")
  })
  it("caps the tail at a line boundary and marks trimmed", () => {
    let e = state.createLiveEntry("local", "ses_1", shell(), 1500)
    for (let i = 0; i < 6; i++) e = state.appendOutput(e, `line${i}\n`, e.cursor + 6, e.size + 6, 12).entry
    expect(e.trimmed).toBe(true)
    expect(e.output).toBe("line4\nline5\n")
    expect(e.cursor).toBe(36)
  })
  it("settles with ended fallback only when the buffer is empty", () => {
    const empty = state.completeLiveEntry(
      state.createLiveEntry("local", "ses_1", shell(), 1500),
      shell({ status: "exited", exit: 0, time: { started: 1000, completed: 2000 } }),
      { output: "oops\n", cursor: 5, size: 5, truncated: false },
      3000,
    )
    expect(state.settleOutput(empty, true)).toMatchObject({ output: "oops\n", outputState: "complete" })
    const withText = { ...empty, output: "kept", cursor: 4 }
    expect(state.settleOutput(withText, true)).toMatchObject({ output: "kept", outputState: "unavailable" })
    expect(state.settleOutput({ ...withText, cursor: 4, size: 4 }, false).outputState).toBe("complete")
  })
  it("resets a buffer for on-demand refetch", () => {
    const e = { ...state.createLiveEntry("local", "ses_1", shell(), 1500), output: "abc", cursor: 3, size: 3, outputState: "streaming", trimmed: true }
    expect(state.resetLiveOutput(e)).toMatchObject({ output: "", trimmed: false, cursor: 0, size: 0, outputState: "idle" })
  })
})
```

- [ ] **Step 2: Run the test to verify it fails**

Run: `npx vitest run test/state.test.js`
Expected: FAIL — `Cannot find module '../gui/state.js'`.

- [ ] **Step 3: Implement `gui/state.js` (part 1)**

Start the file with `const copy = require("./copy")`. Required behavior (JSDoc optional; `checkJs` is on with `strict: false`):
- `stripAnsi`: remove OSC `\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)` then CSI `\x1b\[[0-?]*[ -/]*[@-~]`; leave anything else untouched; never throw.
- `formatDuration(ms)`: ms < 60000 → one decimal seconds `${rounded}s` (e.g. `0.4s`, `12.4s`); < 3600000 → `m:ss`; else `h:mm:ss` (zero-padded seconds/minutes).
- `formatElapsed(ms)`: always `m:ss` under an hour, else `h:mm:ss`.
- `sessionKeyOf(server, sessionID)` → `${server}\0${sessionID}`; `parseSessionKey(key)` splits at the first `\0`.
- `unwrapEventData(payload)`: while `payload` is an object, has no `sessionID` property (null/undefined), and `payload.data` is an object, descend into `.data`, at most 3 times; return the result.
- `normalizeShellStarted(payload)`: `unwrapEventData`, then require a string `sessionID` and a `shell` object with string `id`, non-empty string `command`, and finite `time.started`; return `{ sessionID, shell }` else `null`.
- `normalizeShellEnded(payload)`: same validation (a string `sessionID` and a valid `shell` object with string `id`); `output` is kept as `{ output: string, cursor: number, size: number, truncated: boolean }` when all four fields have the right types, else `undefined`. Return `{ sessionID, shell, output }` or `null`.
- `createLiveEntry(server, sessionID, shell, receivedAt)`: returns the LiveEntry shape with `status` from `shell.status` when it is one of running/exited/timeout/killed (else `"running"`), `startedAt = shell.time.started` (finite) else `receivedAt`, `exit`/`signal` when present, `completedAt` from finite `shell.time.completed`, `observedEndAt = receivedAt` when `status !== "running"`, `key = "shell:" + shell.id`, `cwd = typeof shell.cwd === "string" ? shell.cwd : ""`.
- `completeLiveEntry(live, shell, output, now)`: returns a new entry keeping output/cursor/size/outputState/trimmed; sets `status` from `shell.status` if it is exited/timeout/killed; `exit`/`signal` when present; `completedAt = finite shell.time.completed ?? now`; `observedEndAt = now`; `endedOutput = output && typeof output.output === "string" ? output.output : live.endedOutput`.
- `trimToTail(text, maxChars)`: if `text.length <= maxChars` return `text`; `cut = text.length - maxChars`; find `nl = text.indexOf("\n", cut)`; if `nl >= 0 && nl + 1 < text.length` return `text.slice(nl + 1)`; else return `text.slice(cut)`.
- `appendOutput(entry, chunk, cursor, size, maxChars = copy.constants.OUTPUT_BUFFER_CHARS)`: if `!(cursor > entry.cursor || size > entry.size)` return `{ entry, changed: false }`; `combined = entry.output + stripAnsi(String(chunk ?? ""))`; if longer than `maxChars`, `output = trimToTail(combined, maxChars)` and `trimmed = true`; set `cursor`, `size`, `outputState: "streaming"`, clear `retryAt`; return `{ entry: next, changed: true }`.
- `settleOutput(entry, failed)`: if `entry.output === "" && entry.endedOutput` → `{ ...entry, output: stripAnsi(entry.endedOutput), trimmed: false, outputState: "complete", retryAt: undefined }`; else `{ ...entry, outputState: failed ? "unavailable" : "complete", retryAt: undefined }`.
- `resetLiveOutput(entry)`: `{ ...entry, output: "", trimmed: false, cursor: 0, size: 0, outputState: "idle", retryAt: undefined }`.

Export all functions in `module.exports`.

- [ ] **Step 4: Run the tests and typecheck**

Run: `npx vitest run test/state.test.js && npm run typecheck:gui`
Expected: all tests pass, no type errors.

- [ ] **Step 5: Commit**

```bash
git add gui/state.js test/state.test.js
git commit -m "feat: add shell event and output-buffer helpers"
```

---

### Task 3: History extraction, merge, and running-history adoption (`gui/state.js` part 2)

**Files:**
- Modify: `gui/state.js`
- Modify: `test/state.test.js`

**Interfaces:**
- Consumes: `stripAnsi`, `createLiveEntry` from Task 2.
- Produces: `extractShellHistory(messages, server, sessionID)`, `mergeHistory(existing, fetched)`, `liveFromRunningHistory(entry, receivedAt)`.

- [ ] **Step 1: Append failing tests to `test/state.test.js`**

```js
const part = (over = {}) => ({
  type: "tool",
  id: "call_1",
  name: "shell",
  state: {
    status: "completed",
    input: { command: "npm test" },
    content: [{ type: "text", text: "ok\n" }],
    metadata: { status: "completed", truncated: false, exit: 0 },
  },
  time: { created: 900, ran: 1000, completed: 2500 },
  ...over,
})
const message = (id, content) => ({ id, content })

describe("extractShellHistory", () => {
  it("extracts shell tool parts and ignores other content", () => {
    const entries = state.extractShellHistory(
      [message("m1", [part(), { type: "tool", id: "call_2", name: "read", state: {} }, { type: "text", text: "hi" }])],
      "local",
      "ses_1",
    )
    expect(entries).toEqual([
      {
        kind: "history", key: "tool:call_1", server: "local", sessionID: "ses_1", toolCallID: "call_1",
        command: "npm test", workdir: undefined, background: false, startedAt: 1000, completedAt: 2500,
        status: "completed", exit: 0, truncated: false, output: "ok\n", shellID: undefined,
      },
    ])
  })
  it("keeps the running shellID and drops malformed parts", () => {
    const running = part({
      id: "call_3",
      time: { created: 900, ran: 1000 },
      state: {
        status: "running",
        input: { command: "sleep 9", workdir: "/tmp", background: true },
        content: [],
        metadata: { status: "running", shellID: "sh_9", truncated: false },
      },
    })
    const malformed = part({ id: "call_4", state: { status: "completed", input: {}, content: [] } })
    const entries = state.extractShellHistory([message("m2", [running, malformed]), { id: "m3" }], "local", "ses_1")
    expect(entries).toHaveLength(1)
    expect(entries[0]).toMatchObject({
      key: "tool:call_3", status: "running", shellID: "sh_9", workdir: "/tmp", background: true,
      completedAt: undefined, output: "",
    })
  })
  it("maps error parts, concatenates text parts, and strips ANSI", () => {
    const errored = part({
      id: "call_5",
      state: {
        status: "error",
        input: { command: "false" },
        content: [{ type: "text", text: "a\u001b[31m\n" }, { type: "text", text: "b" }],
        metadata: { status: "error", truncated: true },
      },
    })
    const [entry] = state.extractShellHistory([message("m4", [errored])], "local", "ses_1")
    expect(entry).toMatchObject({ status: "error", exit: undefined, truncated: true, output: "a\nb" })
  })
  it("returns [] for non-array input", () => {
    expect(state.extractShellHistory(null, "local", "ses_1")).toEqual([])
  })
})

describe("mergeHistory", () => {
  it("replaces by key, keeps order, and appends new entries", () => {
    const a = { kind: "history", key: "tool:a", toolCallID: "a", command: "a", output: "old" }
    const b = { kind: "history", key: "tool:b", toolCallID: "b", command: "b", output: "b" }
    const a2 = { ...a, output: "new" }
    const c = { kind: "history", key: "tool:c", toolCallID: "c", command: "c", output: "c" }
    expect(state.mergeHistory([a, b], [a2, c])).toEqual([a2, b, c])
  })
})

describe("liveFromRunningHistory", () => {
  it("builds a live entry for a running part with a shellID", () => {
    const h = { kind: "history", key: "tool:x", server: "local", sessionID: "ses_1", command: "sleep 9", workdir: "/tmp", startedAt: 1000, status: "running", shellID: "sh_9", output: "" }
    expect(state.liveFromRunningHistory(h, 5000)).toMatchObject({
      kind: "live", key: "shell:sh_9", shellID: "sh_9", command: "sleep 9", cwd: "/tmp",
      startedAt: 1000, receivedAt: 5000, status: "running", output: "", cursor: 0, size: 0, outputState: "idle",
    })
    expect(state.liveFromRunningHistory({ ...h, status: "completed" }, 5000)).toBeNull()
    expect(state.liveFromRunningHistory({ ...h, shellID: undefined }, 5000)).toBeNull()
  })
})
```

- [ ] **Step 2: Run the tests to verify they fail**

Run: `npx vitest run test/state.test.js`
Expected: FAIL — `state.extractShellHistory is not a function`.

- [ ] **Step 3: Implement in `gui/state.js`**

- `extractShellHistory(messages, server, sessionID)`: if `!Array.isArray(messages)` return `[]`. For each message, iterate `message.content` when it is an array; consider parts with `part.type === "tool" && part.name === "shell"` and a non-empty string `part.state?.input?.command`. Map: `toolCallID = part.id`; `status` = `part.state?.status` when one of running/completed/error else `"unknown"`; `exit` = number `metadata.exit`; `truncated = metadata.truncated === true`; `shellID` = string `metadata.shellID`; `startedAt = finite time.ran ?? time.created`; `completedAt = finite time.completed`; `workdir = input.workdir` string else undefined; `background = input.background === true`; `output = stripAnsi(all text parts of state.content joined with "")`. Return HistoryEntry rows (skip the whole part when `toolCallID` is not a string).
- `mergeHistory(existing, fetched)`: keyed by `.key`; entries from `fetched` replace matching keys in place; new ones append in fetched order; return a new array.
- `liveFromRunningHistory(entry, receivedAt)`: `null` unless `entry.status === "running"` and string `entry.shellID`; otherwise `createLiveEntry(entry.server, entry.sessionID, { id: entry.shellID, status: "running", command: entry.command, cwd: entry.workdir ?? "", time: { started: entry.startedAt ?? receivedAt } }, receivedAt)`.

- [ ] **Step 4: Run tests and typecheck**

Run: `npx vitest run test/state.test.js && npm run typecheck:gui`
Expected: PASS.

- [ ] **Step 5: Commit**

```bash
git add gui/state.js test/state.test.js
git commit -m "feat: add shell history extraction helpers"
```

---

### Task 4: Rows, linking, selection, and overlay state (`gui/state.js` part 3)

**Files:**
- Modify: `gui/state.js`
- Modify: `test/state.test.js`

**Interfaces:**
- Consumes: `constants` from `gui/copy.js`; LiveEntry/HistoryEntry from Tasks 2–3.
- Produces: `commandsForSession({ live, history }, selectedKey)`, `rowOutputForDisplay(row, maxChars)`, `liveDuration(entry)`, `liveElapsed(entry, now)`, `overlayState(liveEntries, dismissedKeys, now, options)`, `panelRowMeta(row)`, `liveResultText(entry)`, `isSuccess(entry)`.

- [ ] **Step 1: Append failing tests to `test/state.test.js`**

```js
const liveEntry = (over = {}) => ({
  kind: "live", key: "shell:sh_1", server: "local", sessionID: "ses_1", shellID: "sh_1",
  command: "npm test", cwd: "/proj", startedAt: 1000, receivedAt: 1200, status: "running",
  output: "", trimmed: false, cursor: 0, size: 0, outputState: "idle", ...over,
})
const histEntry = (over = {}) => ({
  kind: "history", key: "tool:call_1", server: "local", sessionID: "ses_1", toolCallID: "call_1",
  command: "npm test", background: false, startedAt: 1000, completedAt: 2500, status: "completed",
  exit: 0, truncated: false, output: "history out", ...over,
})
const session = (live, history) => ({ live, history })

describe("commandsForSession", () => {
  it("links live to history exactly by shellID and falls back to history output", () => {
    const rows = state.commandsForSession(session([liveEntry()], [histEntry({ shellID: "sh_1" })]))
    expect(rows.running).toHaveLength(1)
    expect(rows.finished).toHaveLength(0)
    const row = rows.running[0]
    expect(row).toMatchObject({ key: "shell:sh_1", state: "running", output: "history out", outputSource: "history", shortened: false })
    expect(row.live && row.history).toBeTruthy()
  })
  it("prefers live output and only reports shortened history text", () => {
    const row = state.commandsForSession(session([liveEntry({ output: "live out" })], [histEntry({ shellID: "sh_1", truncated: true })])).running[0]
    expect(row).toMatchObject({ output: "live out", outputSource: "live", shortened: false })
    const onlyHist = state.commandsForSession(session([], [histEntry({ status: "completed", truncated: true })])).finished[0]
    expect(onlyHist).toMatchObject({ outputSource: "history", shortened: true })
  })
  it("fuzzy-links completed live entries within 5 s and picks the closest candidate", () => {
    const live = liveEntry({ status: "exited", exit: 0, completedAt: 3000, observedEndAt: 3000 })
    const near = histEntry({ key: "tool:near", toolCallID: "near", startedAt: 1500 })
    const far = histEntry({ key: "tool:far", toolCallID: "far", startedAt: 8000 })
    const linked = state.commandsForSession(session([live], [far, near]))
    expect(linked.finished).toHaveLength(2)
    expect(linked.finished.find((r) => r.key === "shell:sh_1").history.key).toBe("tool:near")
    const boundary = state.commandsForSession(session([live], [histEntry({ startedAt: 6001, key: "tool:b", toolCallID: "b" })]))
    expect(boundary.finished).toHaveLength(2)
  })
  it("maps every status", () => {
    const states = [
      [liveEntry({ status: "exited", exit: 0 }), "success"],
      [liveEntry({ status: "exited", exit: 2 }), "failed"],
      [liveEntry({ status: "timeout" }), "timeout"],
      [liveEntry({ status: "killed" }), "killed"],
    ]
    for (const [entry, expected] of states) {
      expect(state.commandsForSession(session([entry], [])).finished[0].state).toBe(expected)
    }
    const h = (status, exit) => state.commandsForSession(session([], [histEntry({ status, exit })])).finished[0].state
    expect(h("completed", 0)).toBe("success")
    expect(h("completed", 7)).toBe("failed")
    expect(h("completed", undefined)).toBe("success")
    expect(h("error", undefined)).toBe("error")
    expect(h("unknown", undefined)).toBe("unknown")
  })
  it("orders running by start ascending and finished by completion descending", () => {
    const running = [
      liveEntry({ key: "shell:b", startedAt: 2000 }),
      liveEntry({ key: "shell:a", startedAt: 1000 }),
    ]
    const finished = [
      histEntry({ key: "tool:old", toolCallID: "old", completedAt: 1000 }),
      histEntry({ key: "tool:new", toolCallID: "new", completedAt: 5000 }),
    ]
    const out = state.commandsForSession(session(running, finished), "tool:old")
    expect(out.running.map((r) => r.key)).toEqual(["shell:a", "shell:b"])
    expect(out.finished.map((r) => r.key)).toEqual(["tool:new", "tool:old"])
    expect(out.selectedKey).toBe("tool:old")
  })
  it("defaults the selection to the first running row, then the newest finished, then undefined", () => {
    expect(state.commandsForSession(session([liveEntry({ key: "shell:b", startedAt: 2000 }), liveEntry({ key: "shell:a", startedAt: 1000 })], [])).selectedKey).toBe("shell:a")
    expect(state.commandsForSession(session([], [histEntry({ completedAt: 5000 }), histEntry({ key: "tool:x", toolCallID: "x", completedAt: 1000 })])).selectedKey).toBe("tool:call_1")
    expect(state.commandsForSession(session([], [])).selectedKey).toBeUndefined()
    expect(state.commandsForSession(session([], [histEntry()]), "tool:gone").selectedKey).toBe("tool:call_1")
  })
})

describe("row display helpers", () => {
  it("caps displayed output and reports hidden earlier text", () => {
    const row = { output: "0123456789", trimmed: false }
    expect(state.rowOutputForDisplay(row, 4)).toEqual({ text: "6789", hiddenEarlier: true })
    expect(state.rowOutputForDisplay({ output: "hi", trimmed: true }, 10)).toEqual({ text: "hi", hiddenEarlier: true })
    expect(state.rowOutputForDisplay({ output: "", trimmed: false }, 10)).toEqual({ text: "", hiddenEarlier: false })
  })
  it("formats panel meta and overlay result text", () => {
    expect(state.panelRowMeta({ state: "running" })).toBe("")
    expect(state.panelRowMeta({ state: "success", durationMs: 12400 })).toBe("12.4s")
    expect(state.panelRowMeta({ state: "failed", durationMs: 2000, exit: 3 })).toBe("2.0s · exit 3")
    expect(state.panelRowMeta({ state: "timeout", durationMs: 120000 })).toBe("2:00 · timeout")
    expect(state.liveResultText({ status: "exited", exit: 0, startedAt: 1000, completedAt: 13400 })).toBe("exit 0 · 12.4s")
    expect(state.liveResultText({ status: "exited", exit: 3, startedAt: 1000, completedAt: 3000 })).toBe("exit 3 · 2.0s")
    expect(state.liveResultText({ status: "timeout", startedAt: 1000, completedAt: 121000 })).toBe("timeout · 2:00")
    expect(state.liveResultText({ status: "killed", startedAt: 1000, completedAt: 5000 })).toBe("killed · 0:04")
    expect(state.liveResultText({ status: "exited", exit: undefined, signal: "SIGKILL", startedAt: 1000, completedAt: 3000 })).toBe("failed · 2.0s")
    expect(state.isSuccess({ status: "exited", exit: 0 })).toBe(true)
    expect(state.isSuccess({ status: "exited", exit: 2 })).toBe(false)
    expect(state.isSuccess({ status: "timeout", exit: 0 })).toBe(false)
  })
})

describe("elapsed and duration", () => {
  it("measures running elapsed from receivedAt and clamps at zero", () => {
    expect(state.liveElapsed(liveEntry({ receivedAt: 1200, startedAt: 999999 }), 4200)).toBe(3000)
    expect(state.liveElapsed(liveEntry({ receivedAt: 9999 }), 1000)).toBe(0)
  })
  it("measures completed duration from server timestamps with an observed fallback", () => {
    expect(state.liveDuration({ startedAt: 1000, completedAt: 4200, receivedAt: 1500 })).toBe(3200)
    expect(state.liveDuration({ receivedAt: 1000, observedEndAt: 3500 })).toBe(2500)
    expect(state.liveDuration({ startedAt: 1000 })).toBeUndefined()
  })
})

describe("overlayState", () => {
  it("qualifies a running entry only at the delay boundary", () => {
    const e = liveEntry({ receivedAt: 1000 })
    expect(state.overlayState([e], new Set(), 2499)).toBeNull()
    expect(state.overlayState([e], new Set(), 2500)).toMatchObject({ mode: "running", runningCount: 1 })
  })
  it("keeps the oldest qualifying running entry and counts the rest", () => {
    const older = liveEntry({ key: "shell:a", shellID: "a", startedAt: 1000, receivedAt: 1000 })
    const newer = liveEntry({ key: "shell:b", shellID: "b", startedAt: 1100, receivedAt: 1100 })
    const out = state.overlayState([newer, older], new Set(), 5000)
    expect(out).toMatchObject({ mode: "running", runningCount: 2 })
    expect(out.entry.key).toBe("shell:a")
  })
  it("shows a successful result chip until linger and a failed one indefinitely", () => {
    const ok = liveEntry({ status: "exited", exit: 0, startedAt: 1000, completedAt: 4000, observedEndAt: 5000 })
    expect(state.overlayState([ok], new Set(), 11000)).toMatchObject({ mode: "result" })
    expect(state.overlayState([ok], new Set(), 11001)).toBeNull()
    const bad = liveEntry({ status: "exited", exit: 2, startedAt: 1000, completedAt: 4000, observedEndAt: 5000 })
    expect(state.overlayState([bad], new Set(), 99000)).toMatchObject({ mode: "result" })
  })
  it("never shows fast commands or dismissed entries, and prefers a running entry over a chip", () => {
    const fast = liveEntry({ status: "exited", exit: 0, startedAt: 1000, completedAt: 1500, observedEndAt: 1600 })
    expect(state.overlayState([fast], new Set(), 5000)).toBeNull()
    const running = liveEntry({ receivedAt: 1000 })
    expect(state.overlayState([running], new Set([running.key]), 5000)).toBeNull()
    const ok = liveEntry({ key: "shell:old", shellID: "old", status: "exited", exit: 0, startedAt: 1000, completedAt: 4000, observedEndAt: 4000 })
    expect(state.overlayState([ok, running], new Set(), 5000)).toMatchObject({ mode: "running" })
  })
  it("uses observedEndAt for linger under clock skew", () => {
    const ok = liveEntry({ status: "exited", exit: 0, startedAt: 1000, completedAt: 1500, observedEndAt: 10000 })
    expect(state.overlayState([ok], new Set(), 16000)).toMatchObject({ mode: "result" })
    expect(state.overlayState([ok], new Set(), 16001)).toBeNull()
  })
})
```

- [ ] **Step 2: Run the tests to verify they fail**

Run: `npx vitest run test/state.test.js`
Expected: FAIL — `state.commandsForSession is not a function`.

- [ ] **Step 3: Implement in `gui/state.js`**

- `liveDuration(entry)`: `undefined` unless `completedAt` is finite; `completedAt - startedAt` clamped ≥ 0 when `startedAt` finite, else `observedEndAt - receivedAt` clamped ≥ 0 when finite, else `undefined`.
- `liveElapsed(entry, now)`: running → `max(0, now - receivedAt)`; otherwise `liveDuration(entry) ?? 0`.
- `commandsForSession(sessionInput, selectedKey)`:
  1. Link live→history: exact when `history.shellID` equals `live.shellID` (one-to-one, first unlinked); then fuzzy for each unlinked live over unlinked history with equal `command` and `|history.startedAt - live.startedAt| <= 5000`, choosing the smallest difference.
  2. Build rows: live-linked rows (key = `live.key`, `live` and `history` set), live-only rows (key = `live.key`), history-only rows (key = `history.key`). `command = live?.command ?? history.command`.
  3. `state`: live present → running→`"running"`, timeout→`"timeout"`, killed→`"killed"`, exited→ `exit === 0` ? `"success"` : `exit` number ? `"failed"` : `live.signal` ? `"failed"` : `"success"`; history-only → running→`"running"`, completed→ (`exit` number and `exit !== 0` ? `"failed"` : `"success"`), error→`"error"`, unknown→`"unknown"`.
  4. `output = live && live.output !== "" ? live.output : history ? history.output : (live?.output ?? "")`; `outputSource = live && live.output !== "" ? "live" : history && history.output !== "" ? "history" : live ? "live" : "none"`; `shortened = outputSource === "history" && history?.truncated === true`; `trimmed = live?.trimmed === true`; `outputState = live?.outputState`; `exit = live ? live.exit : history.exit`; `startedAt = live ? live.startedAt : history.startedAt`; `completedAt = live ? live.completedAt : history.completedAt`; `elapsedFrom = state === "running" ? (live ? live.receivedAt : history?.startedAt) : undefined`; `durationMs = state !== "running" && completedAt != null && startedAt != null ? Math.max(0, completedAt - startedAt) : undefined`.
  5. Partition: `running` rows (`state === "running"`) sorted by `startedAt ?? 0` ascending; `finished` rows sorted by `(completedAt ?? startedAt ?? 0)` descending.
  6. Resolve `selectedKey`: the provided key if a row has it, else `running[0]?.key`, else `finished[0]?.key`, else `undefined`. Return `{ running, finished, selectedKey }`.
- `rowOutputForDisplay(row, maxChars = copy.constants.DISPLAY_MAX_CHARS)`: `{ text, hiddenEarlier }`; if `row.output.length > maxChars`, `text = trimToTail(row.output, maxChars)` and `hiddenEarlier = true`, else `text = row.output`; `hiddenEarlier = hiddenEarlier || row.trimmed === true`.
- `panelRowMeta(row)`: running → `""`; else base `formatDuration(row.durationMs ?? 0)` plus suffix: `exit ${row.exit}` when `typeof row.exit === "number" && row.state !== "success"`, else ` · failed` for failed without exit/signal… concretely: failed with numeric exit → ` · exit N`; failed without numeric exit → ` · failed`; timeout → ` · timeout`; killed → ` · killed`; error → ` · error`; success/unknown → no suffix; also append ` · exit N` for success only when exit is a non-zero number (not reachable). Examples in the tests are the contract.
- `liveResultText(entry)`: `duration = formatDuration(liveDuration(entry) ?? 0)`; prefix: exited+exit 0 → `exit 0`; exited+number exit → `exit N`; exited+signal/undefined → `failed`; timeout → `timeout`; killed → `killed`; anything else → `failed`; return `${prefix} · ${duration}`.
- `isSuccess(entry)`: `entry.status === "exited" && entry.exit === 0`.
- `overlayState(liveEntries, dismissedKeys, now, options)`: `delayMs = options?.delayMs ?? copy.constants.OVERLAY_DELAY_MS`, `lingerMs = options?.lingerMs ?? copy.constants.RESULT_LINGER_MS`. Ignore entries whose `key` is in `dismissedKeys`. Running qualifies when `now - receivedAt >= delayMs`; finished qualifies when `liveDuration(entry) >= delayMs`. If qualifying running entries exist → pick the one with smallest `startedAt` (tie: smallest `receivedAt`), return `{ mode: "running", entry, runningCount: qualifyingRunning.length }`. Else take the qualifying finished entry with the largest `observedEndAt ?? completedAt ?? 0`; if it is a success (`status === "exited" && exit === 0`) and `now - observedEndAt > lingerMs` (or `observedEndAt` missing) return `null`; otherwise `{ mode: "result", entry }`.

Export the new functions.

- [ ] **Step 4: Run tests and typecheck**

Run: `npx vitest run test/state.test.js && npm run typecheck:gui`
Expected: PASS.

- [ ] **Step 5: Commit**

```bash
git add gui/state.js test/state.test.js
git commit -m "feat: add command rows and overlay state selectors"
```

---

### Task 5: Store core — sessions, event ingestion, observation, selection, dismissal

**Files:**
- Create: `gui/store.js`
- Create: `test/store.test.js`

**Interfaces:**
- Consumes: everything exported from `gui/state.js`, `constants` from `gui/copy.js`.
- Produces: `createStore({ now, request, resolveDirectory, emit, constants })` returning a store object with: `handleServerEvent(event)`, `observePanel(sessionKey)`, `unobservePanel(sessionKey)`, `setRouted(sessionKey | null)`, `isObserved(sessionKey)`, `commandsFor(sessionKey)`, `overlayFor(sessionKey)`, `runningCount(sessionKey)`, `historyStatus(sessionKey)`, `select(sessionKey, key)`, `dismiss(sessionKey, liveKey)`, `dispose()`. (`tick`, `ensureHistory`, `loadOlder`, `retryHistory` arrive in Tasks 6–7.)

- [ ] **Step 1: Write failing tests in `test/store.test.js`**

```js
import { createRequire } from "node:module"
import { describe, expect, it } from "vitest"

const requireGui = createRequire(import.meta.url)
const { createStore } = requireGui("../gui/store.js")
const { sessionKeyOf } = requireGui("../gui/state.js")

const KEY = sessionKeyOf("local", "ses_1")
const shellInfo = (over = {}) => ({
  id: "sh_1", status: "running", command: "npm test", cwd: "C:/proj", shell: "zsh",
  file: "C:/tmp/sh_1.out", metadata: {}, time: { started: 1000 }, ...over,
})
const startEvent = (shell = shellInfo(), sessionID = "ses_1") => ({
  type: "session.shell.started", serverId: "local", data: { sessionID, shell },
})
const endEvent = (shell = shellInfo({ status: "exited", exit: 0, time: { started: 1000, completed: 2500 } }), sessionID = "ses_1", output) => ({
  type: "session.shell.ended", serverId: "local", data: { sessionID, shell, output },
})

function makeStore({ constants = {}, directory = "C:/proj" } = {}) {
  const calls = []
  let now = 1000
  let emitted = 0
  const store = createStore({
    now: () => now,
    request: async (method, path, options) => {
      calls.push({ method, path, options })
      return { ok: false, status: 404, text: "not found" }
    },
    resolveDirectory: () => directory,
    emit: () => { emitted++ },
    constants,
  })
  return {
    store, calls,
    setNow: (v) => { now = v },
    advance: (ms) => { now += ms },
    emitted: () => emitted,
  }
}

describe("store event ingestion", () => {
  it("creates a running entry and emits", () => {
    const t = makeStore()
    t.store.handleServerEvent(startEvent())
    expect(t.emitted()).toBe(1)
    const rows = t.store.commandsFor(KEY)
    expect(rows.running).toHaveLength(1)
    expect(rows.running[0]).toMatchObject({ key: "shell:sh_1", command: "npm test", state: "running" })
    expect(t.store.runningCount(KEY)).toBe(1)
  })
  it("keeps one entry for a repeated started event", () => {
    const t = makeStore()
    t.store.handleServerEvent(startEvent())
    t.store.handleServerEvent(startEvent())
    expect(t.store.commandsFor(KEY).running).toHaveLength(1)
  })
  it("completes an entry on ended and moves it to finished", () => {
    const t = makeStore()
    t.store.handleServerEvent(startEvent())
    t.store.handleServerEvent(endEvent())
    const rows = t.store.commandsFor(KEY)
    expect(rows.running).toHaveLength(0)
    expect(rows.finished[0]).toMatchObject({ key: "shell:sh_1", state: "success", exit: 0 })
    expect(t.store.runningCount(KEY)).toBe(0)
  })
  it("creates a finished entry when ended arrives without started", () => {
    const t = makeStore()
    t.store.handleServerEvent(endEvent())
    expect(t.store.commandsFor(KEY).finished[0]).toMatchObject({ state: "success", exit: 0 })
  })
  it("ignores malformed events and unrelated tool events for unknown sessions", () => {
    const t = makeStore()
    t.store.handleServerEvent({ type: "session.shell.started", serverId: "local", data: { shell: shellInfo() } })
    t.store.handleServerEvent({ type: "session.tool.success", serverId: "local", data: { sessionID: "ses_other" } })
    expect(t.emitted()).toBe(0)
    expect(t.store.commandsFor(KEY).running).toHaveLength(0)
  })
})

describe("observation", () => {
  it("tracks panel observation and the routed session", () => {
    const t = makeStore()
    expect(t.store.isObserved(KEY)).toBe(false)
    t.store.observePanel(KEY)
    expect(t.store.isObserved(KEY)).toBe(true)
    t.store.unobservePanel(KEY)
    expect(t.store.isObserved(KEY)).toBe(false)
    t.store.setRouted(KEY)
    expect(t.store.isObserved(KEY)).toBe(true)
    t.store.setRouted(null)
    expect(t.store.isObserved(KEY)).toBe(false)
  })
})

describe("selection and dismissal", () => {
  it("selects, falls back when the key is missing, and dismisses per session", () => {
    const t = makeStore()
    t.store.handleServerEvent(startEvent())
    t.store.advance(2000)
    t.store.select(KEY, "shell:sh_1")
    expect(t.store.commandsFor(KEY).selectedKey).toBe("shell:sh_1")
    expect(t.store.overlayFor(KEY)).toMatchObject({ mode: "running" })
    t.store.dismiss(KEY, "shell:sh_1")
    expect(t.store.overlayFor(KEY)).toBeNull()
    expect(t.store.commandsFor(KEY).running).toHaveLength(1)
    expect(t.store.commandsFor(sessionKeyOf("local", "ses_2"))).toEqual({ running: [], finished: [], selectedKey: undefined })
  })
})

describe("dispose", () => {
  it("stops ingesting and emitting", () => {
    const t = makeStore()
    t.store.handleServerEvent(startEvent())
    t.store.dispose()
    const before = t.emitted()
    t.store.handleServerEvent(endEvent())
    expect(t.emitted()).toBe(before)
    expect(t.store.commandsFor(KEY).running).toHaveLength(1)
  })
})
```

- [ ] **Step 2: Run to verify failure**

Run: `npx vitest run test/store.test.js`
Expected: FAIL — cannot find `../gui/store.js`.

- [ ] **Step 3: Implement `gui/store.js` core**

Structure: `createStore(deps)` merges `const cfg = { ...copy.constants, ...(deps.constants ?? {}) }`; keeps `const sessions = new Map()` (session record: `{ server, sessionID, live: Map<liveKey, LiveEntry>, history: { entries: Map<entryKey, HistoryEntry>, loaded: false, loading: false, loadingOlder: false, error: undefined, errorMode: undefined, nextCursor: undefined, exhausted: false, pagesLoaded: 0, lastViewedAt: 0 }, dismissed: new Set(), dirtyAt: undefined }`), `panelObserved = new Set()`, `routedKey = null`, `selected = new Map()`, `inFlight = new Set()`, `disposed = false`, `let currentDirty = null` is NOT needed. Helpers: `touchSession(sessionKey)` creates the record from `parseSessionKey(sessionKey)`; `notify()` calls `deps.emit()` only when not disposed.

- `handleServerEvent(event)`: if disposed or `!event || typeof event.type !== "string"` return. `server = event.server ?? event.serverId ?? ""`. If `type` starts with `"session.shell."`: `data = unwrapEventData(event.data)`; require string `data?.sessionID`; `key = sessionKeyOf(server, data.sessionID)`; `session = touchSession(key)`.
  - `session.shell.started`: `p = normalizeShellStarted(event.data)`; if null return; `live = session.live.get("shell:" + p.shell.id) ?? createLiveEntry(server, data.sessionID, p.shell, now())`; set it only when new; `notify()`.
  - `session.shell.ended`: `p = normalizeShellEnded(event.data)`; if null return; `liveKey = "shell:" + p.shell.id`; `base = session.live.get(liveKey) ?? createLiveEntry(server, data.sessionID, p.shell, now())`; `session.live.set(liveKey, completeLiveEntry(base, p.shell, p.output, now()))`; `markDirty(key)`; `notify()`.
  - If `type` starts with `"session.tool."`: `data = unwrapEventData(event.data)`; if `typeof data?.sessionID === "string"` → `markDirty(sessionKeyOf(server, data.sessionID))`; no notify.
- `markDirty(key)`: only when `panelObserved.has(key)` → `session = touchSession(key)`; `session.dirtyAt = now()`.
- `observePanel(key)`: `panelObserved.add(key)`; `touchSession(key)`; `session.history.lastViewedAt = now()`; `notify()`.
- `unobservePanel(key)`: `panelObserved.delete(key)`.
- `setRouted(key)`: `routedKey = key || null`; if `routedKey` `touchSession(routedKey)`.
- `isObserved(key)`: `panelObserved.has(key) || routedKey === key`.
- `commandsFor(key)`: session = `sessions.get(key)`; if none return `{ running: [], finished: [], selectedKey: undefined }`; `commandsForSession({ live: [...session.live.values()], history: [...session.history.entries.values()] }, selected.get(key))`.
- `overlayFor(key)`: session = `sessions.get(key)`; if none `null`; `overlayState([...session.live.values()], session.dismissed, now(), { delayMs: cfg.OVERLAY_DELAY_MS, lingerMs: cfg.RESULT_LINGER_MS })`.
- `runningCount(key)`: count live entries with `status === "running"`.
- `historyStatus(key)`: build the documented shape from `session.history` (zeros/false when no session): `hasMore = loaded && !exhausted && pagesLoaded < cfg.HISTORY_MAX_PAGES`, `dirty = session?.dirtyAt != null`.
- `select(key, commandKey)`: `selected.set(key, commandKey)`; `notify()`.
- `dismiss(key, liveKey)`: `touchSession(key).dismissed.add(liveKey)`; `notify()`.
- `dispose()`: `disposed = true`; `inFlight.clear()`.
- Export `{ createStore }`. Stub `async tick() { return false }` in this task so later tasks can extend it; export it on the store now.

- [ ] **Step 4: Run tests and typecheck**

Run: `npx vitest run test/store.test.js && npm run check`
Expected: PASS (copy + state + store tests).

- [ ] **Step 5: Commit**

```bash
git add gui/store.js test/store.test.js
git commit -m "feat: add window store for shell commands"
```

---

### Task 6: Store output polling and retention

**Files:**
- Modify: `gui/store.js`
- Modify: `test/store.test.js`

**Interfaces:**
- Consumes: `appendOutput`, `settleOutput`, `resetLiveOutput`, `liveElapsed` etc. from `gui/state.js`.
- Produces: `store.tick()` → `Promise<boolean>` (true when it emitted), plus retention behavior. `tick` order: history refresh flush (Task 7 adds) → output polling → retention → emit once when `changed || anyObservedRunning`.

- [ ] **Step 1: Add failing tests to `test/store.test.js`**

Add a `responses` queue variant of `makeStore`:
```js
const page = (output, cursor, size) => ({ ok: true, status: 200, json: { location: {}, data: { output, cursor, size, truncated: false } } })
function makePollStore({ constants = {}, responses = [], directory = "C:/proj" } = {}) {
  const calls = []
  let now = 1000
  let emitted = 0
  const store = createStore({
    now: () => now,
    request: async (method, path, options) => {
      calls.push({ method, path, options })
      const next = responses.shift()
      return typeof next === "function" ? next(method, path, options) : next ?? { ok: false, status: 404, text: "missing" }
    },
    resolveDirectory: () => directory,
    emit: () => { emitted++ },
    constants,
  })
  return { store, calls, setNow: (v) => { now = v }, advance: (ms) => { now += ms }, emitted: () => emitted }
}
```

```js
describe("output polling", () => {
  it("only polls observed sessions, from cursor 0, and appends pages", async () => {
    const t = makePollStore({ constants: { POLL_LIMIT: 16 }, responses: [page("hello\n", 6, 6), page(" world", 12, 12)] })
    t.store.handleServerEvent(startEvent())
    expect(await t.store.tick()).toBe(false)
    expect(t.calls).toHaveLength(0)
    t.store.observePanel(KEY)
    const before = t.emitted()
    expect(await t.store.tick()).toBe(true)
    expect(t.calls[0]).toMatchObject({ method: "GET", options: { server: "local", directory: "C:/proj" } })
    expect(t.calls[0].path).toBe("/api/shell/sh_1/output?cursor=0&limit=16")
    expect(t.emitted()).toBe(before + 1)
    const row = t.store.commandsFor(KEY).running[0]
    expect(row).toMatchObject({ output: "hello\n", outputState: "streaming" })
    t.advance(500)
    await t.store.tick()
    expect(t.calls[1].path).toBe("/api/shell/sh_1/output?cursor=6&limit=16")
    expect(t.store.commandsFor(KEY).running[0].output).toBe("hello\n world")
  })
  it("keeps the buffer on a repeated started event", async () => {
    const t = makePollStore({ responses: [page("hello\n", 6, 6)] })
    t.store.observePanel(KEY)
    t.store.handleServerEvent(startEvent())
    await t.store.tick()
    t.store.handleServerEvent(startEvent())
    expect(t.store.commandsFor(KEY).running[0].output).toBe("hello\n")
  })
  it("settles to unavailable on 404 and stops requesting", async () => {
    const t = makePollStore({ responses: [page("part", 4, 4), { ok: false, status: 404, text: "gone" }] })
    t.store.observePanel(KEY)
    t.store.handleServerEvent(startEvent())
    await t.store.tick()
    t.store.handleServerEvent(endEvent())
    await t.store.tick()
    const row = t.store.commandsFor(KEY).finished[0]
    expect(row).toMatchObject({ output: "part", outputState: "unavailable" })
    const count = t.calls.length
    await t.store.tick()
    expect(t.calls.length).toBe(count)
  })
  it("backs off after transient failures", async () => {
    const t = makePollStore({ constants: { RETRY_BACKOFF_MS: 2000 }, responses: [{ ok: false, status: 500, error: "boom" }, page("x", 1, 1)] })
    t.store.observePanel(KEY)
    t.store.handleServerEvent(startEvent())
    await t.store.tick()
    await t.store.tick()
    expect(t.calls).toHaveLength(1)
    t.advance(2000)
    await t.store.tick()
    expect(t.calls).toHaveLength(2)
    expect(t.store.commandsFor(KEY).running[0].output).toBe("x")
  })
  it("finishes on ended, reads remaining pages, then stops", async () => {
    const t = makePollStore({ responses: [page("a", 1, 2), page("b", 2, 2)] })
    t.store.observePanel(KEY)
    t.store.handleServerEvent(startEvent())
    await t.store.tick()
    t.store.handleServerEvent(endEvent())
    await t.store.tick()
    expect(t.store.commandsFor(KEY).finished[0]).toMatchObject({ output: "ab", outputState: "complete" })
    const emitted = t.emitted()
    expect(await t.store.tick()).toBe(false)
    expect(t.emitted()).toBe(emitted)
    expect(t.calls).toHaveLength(2)
  })
  it("uses the ended output as fallback when the fetch 404s", async () => {
    const t = makePollStore({ responses: [{ ok: false, status: 404, text: "gone" }] })
    t.store.handleServerEvent(endEvent(shellInfo({ status: "exited", exit: 0, time: { started: 1000, completed: 2500 } }), "ses_1", { output: "oops\n", cursor: 5, size: 5, truncated: false }))
    t.store.observePanel(KEY)
    await t.store.tick()
    expect(t.store.commandsFor(KEY).finished[0]).toMatchObject({ output: "oops\n", outputState: "complete" })
  })
  it("backs off on unexpected page JSON", async () => {
    const t = makePollStore({ constants: { RETRY_BACKOFF_MS: 2000 }, responses: [{ ok: true, status: 200, json: { nope: true } }, page("ok\n", 3, 3)] })
    t.store.observePanel(KEY)
    t.store.handleServerEvent(startEvent())
    await t.store.tick()
    await t.store.tick()
    expect(t.calls).toHaveLength(1)
    t.advance(2000)
    await t.store.tick()
    expect(t.store.commandsFor(KEY).running[0].output).toBe("ok\n")
  })
  it("polls finished bufferless entries on demand only when selected", async () => {
    const t = makePollStore({
      constants: { BUFFERED_COMMANDS_PER_SESSION: 1 },
      responses: [page("one", 3, 3), page("", 3, 3), page("two", 3, 3), page("", 3, 3), page("one-again", 9, 9)],
    })
    t.store.observePanel(KEY)
    t.store.handleServerEvent(startEvent(shellInfo({ id: "sh_1", time: { started: 1000 } })))
    await t.store.tick() // sh_1 output "one"
    t.store.handleServerEvent(endEvent(shellInfo({ id: "sh_1", status: "exited", exit: 0, time: { started: 1000, completed: 2000 } })))
    await t.store.tick() // final empty page settles sh_1 as complete
    t.store.handleServerEvent(startEvent(shellInfo({ id: "sh_2", time: { started: 3000 } })))
    await t.store.tick() // sh_2 output "two"
    t.store.handleServerEvent(endEvent(shellInfo({ id: "sh_2", status: "exited", exit: 0, time: { started: 3000, completed: 4000 } })))
    await t.store.tick() // settles sh_2, retention drops sh_1's buffer (cap 1)
    const finished = t.store.commandsFor(KEY).finished
    expect(finished.map((r) => r.key)).toEqual(["shell:sh_2", "shell:sh_1"])
    expect(finished[1].output).toBe("")
    const callsBefore = t.calls.length
    t.store.select(KEY, "shell:sh_1")
    await t.store.tick()
    expect(t.calls.length).toBe(callsBefore + 1)
    expect(t.calls.at(-1).path).toContain("/api/shell/sh_1/output?cursor=0")
    expect(t.store.commandsFor(KEY).finished.find((r) => r.key === "shell:sh_1").output).toBe("one-again")
  })
  it("resets buffers for unobserved sessions and refetches when observed again", async () => {
    const t = makePollStore({ responses: [page("hello\n", 6, 6), page("hello\n", 6, 6)] })
    t.store.observePanel(KEY)
    t.store.handleServerEvent(startEvent())
    await t.store.tick()
    t.store.unobservePanel(KEY)
    await t.store.tick()
    expect(t.store.commandsFor(KEY).running[0].output).toBe("")
    t.store.observePanel(KEY)
    await t.store.tick()
    expect(t.calls.at(-1).path).toBe("/api/shell/sh_1/output?cursor=0&limit=65536")
    expect(t.store.commandsFor(KEY).running[0].output).toBe("hello\n")
  })
  it("evicts the oldest finished live entries beyond LIVE_FINISHED_MAX in unobserved sessions", async () => {
    const t = makePollStore({ constants: { LIVE_FINISHED_MAX: 2 } })
    for (const [id, sessionID, start, end] of [["sh_1", "ses_1", 1000, 1500], ["sh_2", "ses_2", 2000, 2500], ["sh_3", "ses_3", 3000, 3500]]) {
      t.store.handleServerEvent(startEvent(shellInfo({ id, time: { started: start } }), sessionID))
      t.store.handleServerEvent(endEvent(shellInfo({ id, status: "exited", exit: 0, time: { started: start, completed: end } }), sessionID))
    }
    await t.store.tick()
    expect(t.store.commandsFor(sessionKeyOf("local", "ses_1")).finished).toHaveLength(0)
    expect(t.store.commandsFor(sessionKeyOf("local", "ses_2")).finished).toHaveLength(1)
    expect(t.store.commandsFor(sessionKeyOf("local", "ses_3")).finished).toHaveLength(1)
  })
  it("emits at most once per tick and is silent when idle", async () => {
    const t = makePollStore({ responses: [page("a", 1, 1), page("ab", 2, 2)] })
    t.store.handleServerEvent(startEvent())
    let before = t.emitted()
    await t.store.tick()
    expect(t.emitted()).toBe(before)
    t.store.observePanel(KEY)
    before = t.emitted()
    await t.store.tick()
    expect(t.emitted()).toBe(before + 1)
    t.store.handleServerEvent(endEvent())
    await t.store.tick()
    before = t.emitted()
    expect(await t.store.tick()).toBe(false)
    expect(t.emitted()).toBe(before)
  })
})
```

- [ ] **Step 2: Run to verify failure**

Run: `npx vitest run test/store.test.js`
Expected: FAIL on the new polling tests.

- [ ] **Step 3: Implement polling and retention in `gui/store.js`**

- `observedKeys()` = `new Set([...panelObserved, ...(routedKey ? [routedKey] : [])])`.
- Needs-output rule for an observed session (`shouldPoll(entry, selectedLiveKey, now)`): skip when `entry.retryAt != null && now < entry.retryAt`; fetch when `entry.status === "running"` OR `entry.outputState === "streaming"` OR (`entry.key === selectedLiveKey` && `entry.outputState === "idle"`). `selectedLiveKey` = `commandsFor(key).selectedKey` when that key is in the session's `live` map, else `undefined`.
- `pollEntry(session, entry, directory, now)`:
  - Guard `inFlight` by `sessionKey + "\0" + entry.key`; delete in `finally`.
  - `res = await deps.request("GET", "/api/shell/" + encodeURIComponent(entry.shellID) + "/output?cursor=" + entry.cursor + "&limit=" + cfg.POLL_LIMIT, { server: session.server, directory })`.
  - `res.ok === true`: `raw = res.json && typeof res.json === "object" ? res.json : {}`; `p = raw.data && typeof raw.data === "object" ? raw.data : raw`; valid when `typeof p.output === "string" && Number.isFinite(p.cursor) && Number.isFinite(p.size)`. Invalid → treat as transient failure (set `retryAt = now + cfg.RETRY_BACKOFF_MS`, not changed).
  - Valid: `r = appendOutput(entry, p.output, p.cursor, p.size, cfg.OUTPUT_BUFFER_CHARS)`; `next = r.entry`; `changed = r.changed`. Then if `p.cursor >= p.size && next.status !== "running"` → `next = settleOutput(next, false)`; else if `next.outputState === "idle"` → `next = { ...next, outputState: "streaming" }`. If `next.outputState !== entry.outputState` changed = true. Store `next` in `session.live`.
  - `res.status === 404`: `next = settleOutput(entry, true)`; store; changed when it differs (compare `outputState`/`output`).
  - Any other failure (or thrown error): set `retryAt = now + cfg.RETRY_BACKOFF_MS` without marking changed (`session.live.set(key, { ...entry, retryAt })` → but preserve any state; set changed only if previous retryAt differed? keep `changed = false`).
- `tick()`: `if (disposed) return false`; `const now = deps.now()`; `let changed = false`; flush dirty refreshes (no-op in this task, extended in Task 7); iterate `observedKeys()`: get session; `directory = deps.resolveDirectory(session.server, session.sessionID)`; if `!directory` skip polling for that session; compute `selectedKey = commandsFor(key).selectedKey`; for each `[liveKey, entry]` of `session.live`: if `!shouldPoll(entry, selectedKey, now)` continue; `await pollEntry(...)`; set `changed = true` when poll changed something; after all polling run `applyRetention(now)` (sets `changed`). Final: `const active = [...observedKeys()].some(k => runningCount(k) > 0)`; if `changed || active` `notify()` and return `true`; return `false`.
- `applyRetention(now)`:
  - `observed = observedKeys()`.
  - Unobserved sessions: for each session not in `observed`, for each live entry not already reset (`output !== "" || cursor !== 0 || size !== 0 || outputState !== "idle" || trimmed`) → replace with `resetLiveOutput(entry)`; mark changed.
  - Observed sessions: `finished = [...session.live.values()].filter(e => e.status !== "running")` sorted by `(observedEndAt ?? completedAt ?? 0)` desc then `startedAt` desc; `keep = new Set(finished.slice(0, cfg.BUFFERED_COMMANDS_PER_SESSION).map(e => e.key))`; add `selectedLiveKey` when present; for each finished entry not in `keep`, if it still has a buffer/state (`output !== "" || cursor !== 0 || size !== 0 || outputState !== "idle"`) → `resetLiveOutput`, changed. Never reset running entries of observed sessions.
  - Global eviction: collect `{ sessionKey, key, time }` for every finished live entry in unobserved sessions (`time = observedEndAt ?? completedAt ?? startedAt ?? 0`); while `length > cfg.LIVE_FINISHED_MAX` remove the smallest-time entry from its session's `live` map and `dismissed` set; changed.
  - Running entries are never evicted. (History LRU retention is added in Task 7.)

- [ ] **Step 4: Run tests and typecheck**

Run: `npx vitest run test/store.test.js && npm run check`
Expected: PASS.

- [ ] **Step 5: Commit**

```bash
git add gui/store.js test/store.test.js
git commit -m "feat: poll shell output and apply retention"
```

---

### Task 7: Store history loading, refresh, older paging, adoption, and LRU

**Files:**
- Modify: `gui/store.js`
- Modify: `test/store.test.js`

**Interfaces:**
- Consumes: `extractShellHistory`, `mergeHistory`, `liveFromRunningHistory` from `gui/state.js`.
- Produces: `store.ensureHistory(sessionKey)`, `store.loadOlder(sessionKey)`, `store.retryHistory(sessionKey)` (all `Promise<void>`); `tick()` flushes dirty refreshes; `historyStatus` populated (already stubbed in Task 5).

- [ ] **Step 1: Add failing tests to `test/store.test.js`**

```js
const toolPart = (id, over = {}) => {
  const { state: stateOver = {}, ...rest } = over
  return {
    type: "tool", id, name: "shell",
    state: {
      status: "completed",
      content: [{ type: "text", text: "out " + id }],
      metadata: { status: "completed", truncated: false, exit: 0 },
      ...stateOver,
      input: { command: "cmd " + id, ...(stateOver.input ?? {}) },
    },
    time: { created: 900, ran: 1000, completed: 2000 },
    ...rest,
  }
}
const histRes = (parts, next = null) => ({
  ok: true, status: 200,
  json: { data: parts.map((p) => ({ id: "m_" + p.id, content: [p] })), cursor: { next } },
})

describe("history loading", () => {
  it("pages the first HISTORY_FIRST_PAGES pages and records cursor state", async () => {
    const t = makePollStore({
      constants: { HISTORY_FIRST_PAGES: 2, HISTORY_OLDER_PAGES: 1, HISTORY_MAX_PAGES: 3 },
      responses: [
        histRes([toolPart("call_1")], "t1"),
        histRes([toolPart("call_2", { time: { created: 1900, ran: 2000, completed: 3000 } })], "t2"),
        histRes([toolPart("call_3")], "t3"),
      ],
    })
    await t.store.ensureHistory(KEY)
    expect(t.calls.map((c) => c.path)).toEqual([
      "/api/session/ses_1/message?limit=50",
      "/api/session/ses_1/message?limit=50&cursor=t1",
    ])
    expect(t.calls[0].options).toEqual({ server: "local", directory: "C:/proj" })
    expect(t.store.historyStatus(KEY)).toMatchObject({ loaded: true, pagesLoaded: 2, exhausted: false, nextCursor: "t2", hasMore: true })
    expect(t.store.commandsFor(KEY).finished.map((r) => r.key)).toEqual(["tool:call_2", "tool:call_1"])
    await t.store.ensureHistory(KEY)
    expect(t.calls).toHaveLength(2)
  })
  it("load older continues from nextCursor and stops at HISTORY_MAX_PAGES or exhaustion", async () => {
    const t = makePollStore({
      constants: { HISTORY_FIRST_PAGES: 1, HISTORY_OLDER_PAGES: 1, HISTORY_MAX_PAGES: 2 },
      responses: [histRes([toolPart("call_1")], "t1"), histRes([toolPart("call_2")], "t2")],
    })
    await t.store.ensureHistory(KEY)
    await t.store.loadOlder(KEY)
    expect(t.calls.at(-1).path).toBe("/api/session/ses_1/message?limit=50&cursor=t1")
    expect(t.store.historyStatus(KEY)).toMatchObject({ pagesLoaded: 2, hasMore: false })
    await t.store.loadOlder(KEY)
    expect(t.calls).toHaveLength(2)
  })
  it("surfaces load errors per mode and retries from the same place", async () => {
    const t = makePollStore({
      constants: { HISTORY_FIRST_PAGES: 1, HISTORY_OLDER_PAGES: 1, HISTORY_MAX_PAGES: 3 },
      responses: [{ ok: false, status: 500, error: "boom" }, histRes([toolPart("call_1")], "t1"), { ok: false, status: 500, error: "boom2" }, histRes([toolPart("call_2")], "t2")],
    })
    await t.store.ensureHistory(KEY)
    expect(t.store.historyStatus(KEY)).toMatchObject({ loaded: false, loading: false, errorMode: "first" })
    expect(t.store.historyStatus(KEY).error).toContain("boom")
    await t.store.retryHistory(KEY)
    expect(t.store.historyStatus(KEY)).toMatchObject({ loaded: true, error: undefined, nextCursor: "t1" })
    await t.store.loadOlder(KEY)
    expect(t.store.historyStatus(KEY)).toMatchObject({ errorMode: "older", pagesLoaded: 1, nextCursor: "t1" })
    await t.store.retryHistory(KEY)
    expect(t.store.historyStatus(KEY)).toMatchObject({ error: undefined, pagesLoaded: 2, nextCursor: "t2" })
  })
  it("adopts running history parts into live entries and polls them", async () => {
    const running = toolPart("call_9", {
      time: { created: 900, ran: 1000 },
      state: {
        status: "running",
        input: { command: "sleep 9", workdir: "/proj" },
        content: [],
        metadata: { status: "running", shellID: "sh_9", truncated: false },
      },
    })
    const t = makePollStore({ responses: [histRes([running]), page("tick\n", 5, 5)] })
    await t.store.ensureHistory(KEY)
    expect(t.store.commandsFor(KEY).running[0]).toMatchObject({ key: "shell:sh_9", state: "running" })
    t.store.observePanel(KEY)
    await t.store.tick()
    expect(t.calls.at(-1).path).toContain("/api/shell/sh_9/output?cursor=0")
    expect(t.store.commandsFor(KEY).running[0].output).toBe("tick\n")
  })
  it("refreshes on tool events after the debounce only for observed panels", async () => {
    const t = makePollStore({
      constants: { HISTORY_FIRST_PAGES: 2, HISTORY_REFRESH_DEBOUNCE_MS: 600 },
      responses: [
        histRes([toolPart("call_1")], "t1"),
        histRes([toolPart("call_2")], "t1"),
        histRes([toolPart("call_1", { state: { content: [{ type: "text", text: "final" }] } }), toolPart("call_9")], "t9"),
      ],
    })
    await t.store.ensureHistory(KEY)
    t.store.handleServerEvent({ type: "session.tool.success", serverId: "local", data: { sessionID: "ses_1" } })
    await t.store.tick()
    expect(t.calls).toHaveLength(2) // not observed yet
    t.store.observePanel(KEY)
    t.store.setNow(5000)
    t.store.handleServerEvent({ type: "session.tool.success", serverId: "local", data: { sessionID: "ses_1" } })
    t.store.advance(100)
    await t.store.tick()
    expect(t.calls).toHaveLength(2)
    t.store.advance(500)
    await t.store.tick()
    expect(t.calls).toHaveLength(3)
    expect(t.calls[2].path).toBe("/api/session/ses_1/message?limit=50")
    const rows = t.store.commandsFor(KEY).finished
    expect(rows.find((r) => r.key === "tool:call_1").output).toBe("final")
    expect(rows.some((r) => r.key === "tool:call_9")).toBe(true)
    expect(t.store.historyStatus(KEY)).toMatchObject({ pagesLoaded: 2, nextCursor: "t1" })
  })
  it("keeps loaded history for at most HISTORY_SESSIONS_MAX unobserved sessions (LRU)", async () => {
    const k1 = sessionKeyOf("local", "ses_1")
    const k2 = sessionKeyOf("local", "ses_2")
    const k3 = sessionKeyOf("local", "ses_3")
    const k4 = sessionKeyOf("local", "ses_4")
    const t = makePollStore({
      constants: { HISTORY_SESSIONS_MAX: 2, HISTORY_FIRST_PAGES: 1 },
      responses: [histRes([toolPart("a")]), histRes([toolPart("b")]), histRes([toolPart("c")]), histRes([toolPart("d")])],
    })
    await t.store.ensureHistory(k1)
    t.store.advance(1000)
    await t.store.ensureHistory(k2)
    t.store.advance(1000)
    await t.store.ensureHistory(k3)
    await t.store.tick()
    expect(t.store.historyStatus(k1)).toMatchObject({ loaded: false })
    expect(t.store.commandsFor(k1).finished).toHaveLength(0)
    expect(t.store.historyStatus(k2)).toMatchObject({ loaded: true })
    expect(t.store.historyStatus(k3)).toMatchObject({ loaded: true })
    t.store.observePanel(k2) // observed sessions are not evicted
    t.store.advance(1000)
    await t.store.ensureHistory(k4)
    await t.store.tick()
    expect(t.store.historyStatus(k2)).toMatchObject({ loaded: true })
    expect(t.store.historyStatus(k4)).toMatchObject({ loaded: true })
    expect(t.store.historyStatus(k3)).toMatchObject({ loaded: false })
  })
})
```

- [ ] **Step 2: Run to verify failure**

Run: `npx vitest run test/store.test.js`
Expected: FAIL — `store.ensureHistory is not a function`.

- [ ] **Step 3: Implement history in `gui/store.js`**

- Shared `fetchMessagesPage(session, cursor)` → request `GET /api/session/${encodeURIComponent(session.sessionID)}/message?limit=${cfg.HISTORY_PAGE_LIMIT}` (+ `&cursor=${encodeURIComponent(cursor)}` when cursor) with `{ server: session.server, directory: deps.resolveDirectory(session.server, session.sessionID) }`; throw `Error(res?.error || "HTTP " + res?.status)` when `!res?.ok`; return `{ entries: extractShellHistory(json.data, session.server, session.sessionID), next: typeof json.cursor?.next === "string" && json.cursor.next ? json.cursor.next : null }` (treat non-array `json.data` as empty).
- `ensureHistory(key)`:
  - Return immediately when disposed. When `h.loaded` is already true, set `h.lastViewedAt = now()` and return; when `h.loading`, return. Set `h.loading = true`, clear `h.error`/`h.errorMode`, `notify()`.
  - Loop up to `cfg.HISTORY_FIRST_PAGES` pages (stop early when `next` is null). On success: `h.pagesLoaded += pages; h.nextCursor = next ?? undefined; h.exhausted = !next; h.entries = new Map(mergeHistory([...h.entries.values()], collected).map(e => [e.key, e])); h.loaded = true; h.lastViewedAt = now(); adoptRunning(session); notify()`. On error: `h.error = message; h.errorMode = "first"; notify()` — keep collected out, `loaded` stays false.
  - Always clear `h.loading = false` before the final notify.
- `loadOlder(key)`:
  - Return when disposed, `h.loading || h.loadingOlder || !h.loaded || h.exhausted || h.pagesLoaded >= cfg.HISTORY_MAX_PAGES`. Also return when `!h.nextCursor` unless `h.errorMode === "older"` is not the case — simply `if (!h.nextCursor && !h.errorMode) { h.exhausted = true; return }`.
  - Set `loadingOlder = true`, clear error/mode, `notify()`. Fetch up to `min(cfg.HISTORY_OLDER_PAGES, cfg.HISTORY_MAX_PAGES - h.pagesLoaded)` pages from `h.nextCursor`; on success update `pagesLoaded`, `nextCursor`, `exhausted`, merge entries, `adoptRunning`, `lastViewedAt = now()`; on error set `h.error`, `h.errorMode = "older"` keeping `pagesLoaded`/`nextCursor` unchanged; always clear `loadingOlder`, `notify()`.
- `retryHistory(key)`: clear `h.error`/`h.errorMode` and call `loadOlder(key)` when the last mode was `"older"`, else `ensureHistory(key)`.
- `refreshHistory(session)` (dirty flush):
  - `h = session.history`; `stored = new Set(h.entries.keys())`; loop from page 1 up to `cfg.HISTORY_FIRST_PAGES` pages: fetch page; collect entries; stop when any collected entry key is in `stored`; else continue with `next` while token & pages left. Merge collected (only when non-empty), `adoptRunning(session)`; do not touch `pagesLoaded`/`nextCursor`/`exhausted`. Errors are swallowed (dirty cleared, no `h.error` set).
- Update `tick()`: before polling, for each session with `dirtyAt != null`: if not `panelObserved.has(key)` → clear `dirtyAt`; else if `session.history.loaded && !session.history.loading && now - dirtyAt >= cfg.HISTORY_REFRESH_DEBOUNCE_MS` → clear `dirtyAt`, `await refreshHistory(session)`, `changed = true` when it merged at least one entry; otherwise leave `dirtyAt` in place for a later tick.
- `applyRetention` addition (history LRU): count sessions with `history.entries.size > 0 || history.loaded`; while count > `cfg.HISTORY_SESSIONS_MAX`: candidates = those sessions not in `observedKeys()` sorted by `lastViewedAt` ascending; if none → break; for the oldest: reset `history.entries = new Map()`, `loaded = false`, `loading = false`, `loadingOlder = false`, `error = undefined`, `errorMode = undefined`, `nextCursor = undefined`, `exhausted = false`, `pagesLoaded = 0`, `dirtyAt = undefined`; clear `selected` for that key (only when the selected key is not a live key… simplest: delete `selected.delete(key)`); mark changed.

- [ ] **Step 4: Run tests and typecheck**

Run: `npx vitest run test/store.test.js && npm run check`
Expected: PASS.

- [ ] **Step 5: Commit**

```bash
git add gui/store.js test/store.test.js
git commit -m "feat: load and refresh shell history"
```

---

### Task 8: Window wiring and the Commands panel

**Files:**
- Create: `gui/init.js`, `gui/panel.js`

**Interfaces:**
- Consumes: `createStore`, `sessionKeyOf`, `commandsForSession` outputs, `copy.js`, GUI services (`ctx.GetService("Server" | "Sessions" | "Layout" | "System" | "Toast")`), `ctx.CreateSignal`, `ctx.AddPanel`, `ctx.AddCommand`, `ctx.AddMenuItem`, global `task`, `@opencode/ui`.
- Produces: `gui/panel.js` → `createPanel(env)` with `{ render(view, props), onClose(props) }` where `env = { store, Sessions, System, Toast, Layout, changed, sessionRef }`; `gui/init.js` → `module.exports = plugin.defineWindow((ctx) => { ... })` registering the `commands` panel, the `open` command, and the `commands` `session.panel` menu item.

- [ ] **Step 1: Write `gui/init.js`**

```js
// Shell Live GUI window half (OpenCode Desktop GUI plugin API, contract 1.22).
// Live output for model-run shell commands: Commands side tab + floating overlay.

const plugin = require("@opencode/plugin")
const { labels, constants } = require("./copy")
const { createStore } = require("./store")
const { sessionKeyOf } = require("./state")
const { createPanel } = require("./panel")

module.exports = plugin.defineWindow((ctx) => {
  const Server = ctx.GetService("Server")
  const Sessions = ctx.GetService("Sessions")
  const Layout = ctx.GetService("Layout")
  const System = ctx.GetService("System")
  const Toast = ctx.GetService("Toast")

  function sessionRef(sessionId) {
    if (!sessionId) return null
    let session = null
    try {
      session = Sessions.Get(sessionId)
      if (!session) {
        const all = Sessions.List({ server: "*" })
        session = Array.isArray(all) ? all.find((s) => s && s.id === sessionId) ?? null : null
      }
    } catch {}
    if (!session) return null
    return { server: session.serverId, sessionID: session.id, directory: session.directory }
  }

  const env = {
    ctx, changed: ctx.CreateSignal(), disposed: false,
    Sessions, Layout, System, Toast, sessionRef,
  }

  env.store = createStore({
    now: () => System.Now(),
    request: (method, path, options) => Server.RequestAsync(method, path, null, options),
    resolveDirectory: (server, sessionID) => {
      try {
        const session = Sessions.Get(sessionID, server) ?? Sessions.Get(sessionID)
        if (session && session.directory) return session.directory
      } catch {}
      return sessionRef(sessionID)?.directory
    },
    emit: () => { if (!env.disposed) env.changed.Fire() },
    constants,
  })

  Server.OnEvent("session.shell", { allServers: true }).Connect((event) => env.store.handleServerEvent(event))
  Server.OnEvent("session.tool", { allServers: true }).Connect((event) => env.store.handleServerEvent(event))

  const routed = () => {
    try { return Sessions.Routed() ?? null } catch { return null }
  }
  const syncRouted = () => {
    const s = routed()
    env.store.setRouted(s ? sessionKeyOf(s.serverId, s.id) : null)
  }
  Sessions.RoutedChanged.Connect(syncRouted)
  syncRouted()

  task.spawn(async () => {
    while (!env.disposed) {
      await task.wait(constants.POLL_SECONDS)
      if (env.disposed) break
      try { await env.store.tick() } catch {}
    }
  })

  ctx.Disposing.Connect(() => {
    env.disposed = true
    env.store.dispose()
  })

  const panel = createPanel(env)
  ctx.AddPanel({
    id: "commands",
    title: labels.panelTitle,
    description: labels.panelDescription,
    icon: "terminal",
    width: 460,
    mobile: { title: labels.panelTitle, order: 44, kind: "menu", icon: "terminal", cached: true },
    render: panel.render,
    onClose: panel.onClose,
  })

  ctx.AddCommand({
    id: "open",
    title: labels.commandTitle,
    group: labels.commandGroup,
    run: () => {
      const s = routed()
      if (s) Layout.OpenPanel("commands", { sessionId: s.id })
    },
  })

  ctx.AddMenuItem({
    menu: "session.panel",
    id: "commands",
    title: labels.menuTitle,
    description: labels.panelDescription,
    icon: "terminal",
    order: 44,
    run: (sessionId) => {
      const id = typeof sessionId === "string" && sessionId ? sessionId : routed()?.id
      if (id) Layout.OpenPanel("commands", { sessionId: id })
    },
  })
})
```

- [ ] **Step 2: Write `gui/panel.js`**

`const ui = require("@opencode/ui")`, `const { labels, constants, summaryText } = require("./copy")`, `const { sessionKeyOf, rowOutputForDisplay, panelRowMeta, liveElapsed, formatElapsed } = require("./state")`.

`createPanel(env)` returns `{ render(view, props), onClose(props) }`:

- `render(view, props)`:
  - `const ref = env.sessionRef(props.sessionId)`; if `!ref` return `view.Memo("commands-panel", "missing:" + props.sessionId, () => emptyBox(labels.sessionUnavailable))`.
  - `const key = sessionKeyOf(ref.server, ref.sessionID)`.
  - `env.store.observePanel(key)`; `void env.store.ensureHistory(key)` (the method never rejects; it records errors in state).
  - Memo key: `` `commands-panel-${key}` ``; memo version: `` `${env.changed.Version()}:${props.width}:${props.height}:${props.active ? 1 : 0}` ``. Inside the memo build:
    - `const now = env.System.Now()`; `const rows = env.store.commandsFor(key)`; `const status = env.store.historyStatus(key)`; `const allRows = [...rows.running, ...rows.finished]`; `const selected = allRows.find((r) => r.key === rows.selectedKey)`.
    - Root `ui.col({ key: "commands-root", w: "full", h: "full", gap: 8, p: 12, fill: "bg-base" }, [header, ...])`.
    - Header: `ui.col({ gap: 2 }, [ui.text(labels.panelTitle, { size: 14, weight: "semibold", color: "text-strong" }), ui.text(summaryText(rows.running.length, rows.finished.length), { size: 12, color: "text-muted" })])`.
    - List: `ui.col({ key: "commands-list", w: "full", h: Math.min(220, Math.max(96, Math.floor(props.height * 0.45))), gap: 2, scrollY: true, shrink: false }, [...])` containing the rows then optionally the `Load older commands` row (`labels.retry` button on error) when `status.hasMore || status.loadingOlder || status.errorMode === "older"`; loading text `labels.loadingOlder`; error text `labels.loadOlderFailed` + Retry.
    - Row rendering: `ui.box({ key: row.key, w: "full", px: 8, py: 6, radius: 6, gap: 6, cursor: "pointer", fill: row.key === rows.selectedKey ? "surface-2" : undefined, hover: "surface-1", onPress: view.Handler(() => env.store.select(key, row.key)) }, [glyph, command+meta])`:
      - glyph: running → `ui.icon("clock", { spin: !view.reducedMotion, size: 12, color: "text-muted" })` (or `refresh`); success → `circle-check` `status-success`; failed/error → `circle-x` `status-danger`; timeout → `clock` `status-warning`; killed → `circle-ban-sign` `text-muted`; unknown → `status` `text-muted`. Every glyph is `size: 12`.
      - command: `ui.text(row.command, { mono: true, size: 12, color: "text-strong", truncate: true, grow: 1 })`.
      - meta: running → `formatElapsed(row.live ? liveElapsed(row.live, now) : row.elapsedFrom != null ? Math.max(0, now - row.elapsedFrom) : 0)` in mono 12 `text-muted`; finished → `panelRowMeta(row)` in mono 12, color `status-danger` when `row.state === "failed" || row.state === "error"`, else `text-muted`.
    - History status lines: when `!status.loaded && status.loading` → muted `labels.loadingHistory`; when `!status.loaded && status.error` → muted error copy `labels.historyFailed` + a `Retry` button calling `env.store.retryHistory(key)`.
    - Empty state (only when `allRows.length === 0` and not loading/first-error): centered `ui.col` with `ui.icon("terminal", { size: 20, color: "text-muted" })`, `ui.text(labels.emptyTitle, { size: 13, weight: "semibold", color: "text-strong" })`, `ui.text(labels.emptyBody, { size: 12, color: "text-muted", wrap: true })`.
    - Output pane (when `selected` exists): `ui.col({ grow: 1, minH: 120, gap: 4 })`:
      - Pane header row: `ui.text(labels.outputTitle, { size: 11, weight: "semibold", color: "text-weak", grow: 1 })`, status summary (`panelRowMeta(selected)` or elapsed while running) muted, Copy button `ui.button({ text: labels.copy, size: "small", variant: "ghost", icon: "copy", onPress: view.Handler(() => { env.System.CopyText(selected.output); env.Toast.Success(labels.copied) }) })` — disabled/hidden when `selected.output === ""`? keep clickable; no-op copies "".
      - Card `ui.box({ key: "commands-output-" + selected.key, w: "full", grow: 1, minH: 0, p: 8, radius: 8, fill: "surface-1", border: "border-weak", borderWidth: 1, clip: true, scrollY: true, stickBottom: selected.state === "running" }, [content])` where content = display lines: if `display.text === ""` → muted `selected.state === "running" ? labels.waitingOutput : labels.noOutput`; else optional `labels.earlierHidden` muted line when `display.hiddenEarlier`, optional `labels.shortenedOutput` muted line when `selected.shortened`, then `ui.text(display.text, { mono: true, size: 12, lineHeight: 18, color: "text-base", selectable: true, wrap: true })`. `display = rowOutputForDisplay(selected)`.
  - `onClose(props)`: `const ref = env.sessionRef(props.sessionId); if (ref) env.store.unobservePanel(sessionKeyOf(ref.server, ref.sessionID))`.

- [ ] **Step 3: Typecheck and manual verification in Desktop**

Run: `npm run check` → PASS.
Manual (requires the user's app; ask before editing `~/.config/opencode/opencode.jsonc`):
1. Add `"/Users/danishhakim/Documents/Default Project/opencode-shell-live"` to the global `plugins` array (back it up first), approve the plugin prompt in OpenCode Desktop.
2. Open a session, run `Open Commands` from the command palette or the session panel menu; confirm the tab renders with empty state and with history rows for an old session; select a row, copy output, `Load older commands` paging works when more pages exist.
3. Have the model run `for i in 1 2 3 4 5; do echo line $i; sleep 1; done`; confirm the running row shows a spinner, ticking elapsed, and streaming output; finished row shows duration.
4. Confirm a running shell command opened in a fresh session streams without opening anything else (events arrive in the window half).

- [ ] **Step 4: Commit**

```bash
git add gui/init.js gui/panel.js
git commit -m "feat: wire GUI window and Commands panel"
```

---

### Task 9: Floating live overlay

**Files:**
- Create: `gui/overlay.js`
- Modify: `gui/init.js`

**Interfaces:**
- Consumes: `env.store.overlayFor(key)`, `env.store.select`, `env.store.dismiss`, `env.System.Now`, `env.Layout.OpenPanel`, `env.changed`, `env.sessionRef`, `@opencode/ui`, `copy.js` (`labels`, `constants`, `moreRunningText`), `state.js` (`sessionKeyOf`, `liveElapsed`, `formatElapsed`, `liveResultText`, `rowOutputForDisplay`).
- Produces: `gui/overlay.js` → `createOverlay(env)` returning `{ render(view, props) }`; `gui/init.js` adds `const overlay = createOverlay(env)` and `ctx.AddSlot({ id: "overlay", at: "window.overlay", render: overlay.render })`.

- [ ] **Step 1: Write `gui/overlay.js`**

`render(view, props)`:
- Resolve session: `props.sessionId`; if missing, `env.Sessions.Routed()?.id` (try/catch); if none → `null`.
- Resolve server/ref: `const ref = env.sessionRef(sessionId)`; server = `props.server ?? ref?.server`; if no sessionId or `!server` → `null`. Key = `sessionKeyOf(server, sessionId)`. Call `env.store.setRouted(key)`? No — `init.js` already syncs the routed session; do not mutate observation from render. Read `const state = env.store.overlayFor(key)`; if `!state` → `null`.
- Width/height: `const width = typeof props.width === "number" && props.width > 0 ? props.width : 0`; if `width > 0 && width < 360` → `null`; `const cardWidth = width > 0 ? Math.min(420, width - 40) : 420`; `const bodyMax = typeof props.height === "number" && props.height > 0 ? Math.min(constants.OVERLAY_OUTPUT_MAX_H, Math.max(60, Math.floor(props.height * 0.3))) : constants.OVERLAY_OUTPUT_MAX_H`.
- Memo: `view.Memo("shell-live-overlay", \`${env.changed.Version()}:${cardWidth}:${bodyMax}:${props.server ?? ""}\`, () => build(...))`.
- Card root: `ui.box({ key: "overlay-card", pin: { right: 20, bottom: 20 }, w: cardWidth, gap: 6, p: 10, radius: 12, fill: "surface-1", border: "border-weak", borderWidth: 1, shadow: "floating", clip: true }, [...])`.
- **Running mode** (`state.mode === "running"`, `entry = state.entry`, `now = env.System.Now()`, `const display = rowOutputForDisplay(entry)`):
  - Header row: `ui.icon("clock", { spin: !view.reducedMotion, size: 12, color: "text-muted" })`, command `ui.text(entry.command, { mono: true, size: 12, weight: "semibold", color: "text-strong", truncate: true, grow: 1, cursor: "pointer", onPress: view.Handler(() => openPanel(env, sessionId, entry)) })` (clicking the command text also selects the command and opens the panel), optional `moreRunningText(state.runningCount - 1)` muted 11 when `runningCount > 1`, elapsed `ui.text(formatElapsed(liveElapsed(entry, now)), { mono: true, size: 12, color: "text-muted" })`, open button (`ui.button({ icon: "expand", variant: "ghost", size: "small", label: labels.openPanel, help: labels.openPanel, onPress: view.Handler(() => openPanel(env, sessionId, entry)) })`), dismiss button (`icon: "xmark-small"`, `label`/`help` `labels.dismiss`, `onPress: view.Handler(() => env.store.dismiss(key, entry.key))`). Do not put a press handler on the outer card, so dismiss/open buttons cannot double-fire.
  - Body only when output exists: `ui.text(entry.output === "" ? labels.waitingOutput : display.text, { mono: true, size: 11, lineHeight: 16, color: entry.output === "" ? "text-muted" : "text-base", wrap: true, selectable: entry.output !== "" })` in a scroll container `ui.box({ w: "full", maxH: bodyMax, scrollY: true, stickBottom: true, gap: 2 }, [...])`; when `display.hiddenEarlier` prepend muted `labels.earlierHidden` 11px line. If the command is running with empty output, show only the muted `labels.waitingOutput` line (no scroll box needed).
- **Result mode** (`state.mode === "result"`, `entry`): one row:
  - `resultIcon(entry)` → `circle-check` `status-success` for exited+exit 0; `circle-x` `status-danger` for failed; `clock` `status-warning` for timeout; `circle-ban-sign` `text-muted` for killed; else `circle-x` `text-muted`.
  - `ui.text(entry.command, { mono: true, size: 12, weight: "semibold", color: "text-strong", truncate: true, grow: 1, cursor: "pointer", onPress: view.Handler(() => openPanel(env, sessionId, entry)) })`, `ui.text(liveResultText(entry), { mono: true, size: 12, color: isSuccess(entry) ? "text-muted" : "status-danger" })`, open & dismiss buttons exactly as running mode (dismiss calls `env.store.dismiss(key, entry.key)`; open calls `openPanel`).
- `openPanel(env, sessionId, entry)`: `env.store.select(sessionKeyOf(server, sessionId), entry.key)` (compute key the same way as render) then `env.Layout.OpenPanel("commands", { sessionId })`.

- [ ] **Step 2: Register the slot in `gui/init.js`**

Add `const { createOverlay } = require("./overlay")`, create `const overlay = createOverlay(env)`, and `ctx.AddSlot({ id: "overlay", at: "window.overlay", render: overlay.render })` beside the panel registration.

- [ ] **Step 3: Typecheck and manual verification in Desktop**

Run: `npm run check` → PASS.
Manual with the plugin loaded (app reloads the plugin when files change; Desktop picks up GUI plugin edits on reload):
1. Run `for i in 1 2 3 4 5; do echo line $i; sleep 1; done` via the model: overlay is absent for the first ~1.5 s, then appears bottom-right showing command, elapsed `0:0x`, and streaming lines; on success it becomes `✓ <command>` + `exit 0 · 5.x s` and disappears after ~6 s.
2. Run a failing long command (`sleep 2; echo oops; exit 3`): chip shows `exit 3`, stays; dismiss (×) hides it; a new long command shows again.
3. Fast command (`true`): no overlay appears.
4. Click open (expand) on the overlay: Commands tab opens with that row selected; dismiss does not open it.
5. While a long command runs, click timeline/composer outside the card: clicks land normally (verify `window.overlay` pointer behavior; if the overlay layer blocks clicks, report before changing surface).
6. Shrink the window below 360 pt wide: overlay hidden; at 400 pt: card width clamps to 360; rendered content has no overflow. Switch sessions: overlay follows the routed session or hides.
7. Overlay output follows the bottom while streaming; scrolling up inside it stops following.

- [ ] **Step 4: Commit**

```bash
git add gui/overlay.js gui/init.js
git commit -m "feat: add floating live overlay"
```

---

### Task 10: README and final verification

**Files:**
- Create: `README.md`

**Interfaces:** none new.

- [ ] **Step 1: Write `README.md`**

Cover: what it does (Commands side tab + floating overlay), a short behavior list matching the spec (overlay appears after 1.5 s, success chip hides after 6 s, failed chips stay, fast commands only in the tab, history shows model-visible output for older commands), install (`opencode plugin add github:openplugins-io/opencode-shell-live` or add the local directory to `plugins`), requirements (OpenCode Desktop, GUI plugin contract 1.22), and that it has no capabilities and sends nothing off the machine. Match the tone of `../opencode-usage/README.md`.

- [ ] **Step 2: Run the full automated checks**

Run: `npm run check`
Expected: typecheck clean, all vitest suites pass.

- [ ] **Step 3: Walk the spec's manual checklist**

Re-run the seven manual checks from the spec's "Testing and verification" section against OpenCode Desktop 2.7.0 (overlay timing/streaming/chip, failing command chip, fast silent command, dismiss/switch/open/Copy, history after reload, click-through and narrow layout). Fix anything that fails, re-run `npm run check`, and commit fixes.

- [ ] **Step 4: Commit**

```bash
git add README.md
git commit -m "docs: add Shell Live README"
```
