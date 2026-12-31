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
