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
