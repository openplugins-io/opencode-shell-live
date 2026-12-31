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
  it("exact-links by toolCallID even when start clocks differ by more than 5 s", () => {
    const live = state.createLiveEntry(
      "local",
      "ses_1",
      { id: "sh_1", status: "exited", exit: 0, command: "npm test", cwd: "/proj", toolCallID: "call_9", time: { started: 500000, completed: 502000 } },
      502000,
    )
    const hist = histEntry({ key: "tool:call_9", toolCallID: "call_9", shellID: undefined, startedAt: 1000, completedAt: 2500 })
    const out = state.commandsForSession(session([live], [hist]))
    expect(out.finished).toHaveLength(1)
    expect(out.finished[0].key).toBe("shell:sh_1")
    expect(out.finished[0].history?.key).toBe("tool:call_9")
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
      liveEntry({ key: "shell:b", command: "npm run dev", startedAt: 2000 }),
      liveEntry({ key: "shell:a", command: "npm run dev", startedAt: 1000 }),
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
    expect(state.liveResultText({ status: "killed", startedAt: 1000, completedAt: 5000 })).toBe("killed · 4.0s")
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
    const ok = liveEntry({ status: "exited", exit: 0, startedAt: 8000, completedAt: 15000, observedEndAt: 10000 })
    expect(state.overlayState([ok], new Set(), 16000)).toMatchObject({ mode: "result" })
    expect(state.overlayState([ok], new Set(), 16001)).toBeNull()
  })
})
