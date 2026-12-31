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
    t.advance(2000)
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
    t.store.handleServerEvent(endEvent(shellInfo({ id: "sh_1", status: "exited", exit: 0, time: { started: 1000, completed: 1800 } })))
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
    t.store.handleServerEvent(endEvent(shellInfo({ id: "sh_1", status: "exited", exit: 0, time: { started: 1000, completed: 2000 } })))
    await t.store.tick()
    before = t.emitted()
    expect(await t.store.tick()).toBe(false)
    expect(t.emitted()).toBe(before)
  })
})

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
    const t = makePollStore({
      responses: [
        histRes([running]),
        page("tick\n", 5, 5),
        { ok: true, status: 200, json: { location: {}, data: { id: "sh_9", status: "running" } } },
      ],
    })
    await t.store.ensureHistory(KEY)
    expect(t.store.commandsFor(KEY).running[0]).toMatchObject({ key: "shell:sh_9", state: "running" })
    t.store.observePanel(KEY)
    await t.store.tick()
    expect(t.calls.some((c) => c.path.includes("/api/shell/sh_9/output?cursor=0"))).toBe(true)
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
    t.setNow(5000)
    t.store.handleServerEvent({ type: "session.tool.success", serverId: "local", data: { sessionID: "ses_1" } })
    t.advance(100)
    await t.store.tick()
    expect(t.calls).toHaveLength(2)
    t.advance(500)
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
    t.advance(1000)
    await t.store.ensureHistory(k2)
    t.advance(1000)
    await t.store.ensureHistory(k3)
    await t.store.tick()
    expect(t.store.historyStatus(k1)).toMatchObject({ loaded: false })
    expect(t.store.commandsFor(k1).finished).toHaveLength(0)
    expect(t.store.historyStatus(k2)).toMatchObject({ loaded: true })
    expect(t.store.historyStatus(k3)).toMatchObject({ loaded: true })
    t.store.observePanel(k2) // observed sessions are not evicted
    t.advance(1000)
    await t.store.ensureHistory(k4)
    await t.store.tick()
    expect(t.store.historyStatus(k2)).toMatchObject({ loaded: true })
    expect(t.store.historyStatus(k4)).toMatchObject({ loaded: true })
    expect(t.store.historyStatus(k3)).toMatchObject({ loaded: false })
  })
})

const toolEvent = (kind, data) => ({ type: "session.tool." + kind, serverId: "local", data: { sessionID: "ses_1", ...data } })

describe("shell tracking from session.tool events", () => {
  it("creates a live entry on progress and completes it on success", async () => {
    const t = makePollStore({ responses: [page("ok\n", 3, 3)] })
    t.store.handleServerEvent(toolEvent("input.started", { id: "call_1", name: "shell" }))
    t.store.handleServerEvent(toolEvent("called", { id: "call_1", input: { command: "npm test" } }))
    t.store.handleServerEvent(toolEvent("progress", { id: "call_1", metadata: { shellID: "sh_9" } }))
    let rows = t.store.commandsFor(KEY)
    expect(rows.running).toHaveLength(1)
    expect(rows.running[0]).toMatchObject({ key: "shell:sh_9", command: "npm test", state: "running" })
    t.store.observePanel(KEY)
    await t.store.tick()
    expect(t.calls.at(-1).path).toContain("/api/shell/sh_9/output?cursor=0")
    expect(t.store.commandsFor(KEY).running[0].output).toBe("ok\n")
    t.store.handleServerEvent(toolEvent("success", { id: "call_1", metadata: { exit: 0 } }))
    rows = t.store.commandsFor(KEY)
    expect(rows.running).toHaveLength(0)
    expect(rows.finished[0]).toMatchObject({ key: "shell:sh_9", state: "success", exit: 0, output: "ok\n" })
    expect(t.store.runningCount(KEY)).toBe(0)
  })
  it("marks a failed shell call without an exit code as failed", () => {
    const t = makePollStore()
    t.store.handleServerEvent(toolEvent("input.started", { id: "call_1", name: "shell" }))
    t.store.handleServerEvent(toolEvent("called", { id: "call_1", input: { command: "false" } }))
    t.store.handleServerEvent(toolEvent("progress", { id: "call_1", metadata: { shellID: "sh_1" } }))
    t.store.handleServerEvent(toolEvent("failed", { id: "call_1" }))
    expect(t.store.commandsFor(KEY).finished[0]).toMatchObject({ state: "failed", exit: 1 })
  })
  it("ignores non-shell tools and calls that never started as shell", () => {
    const t = makePollStore()
    t.store.handleServerEvent(toolEvent("input.started", { id: "call_1", name: "read" }))
    t.store.handleServerEvent(toolEvent("called", { id: "call_1", input: { command: "x" } }))
    t.store.handleServerEvent(toolEvent("progress", { id: "call_1", metadata: { shellID: "sh_1" } }))
    t.store.handleServerEvent(toolEvent("progress", { id: "call_x", metadata: { shellID: "sh_2" } }))
    expect(t.store.commandsFor(KEY).running).toHaveLength(0)
  })
  it("fills the command when called arrives after progress and never duplicates", () => {
    const t = makePollStore()
    t.store.handleServerEvent(toolEvent("input.started", { id: "call_1", name: "shell" }))
    t.store.handleServerEvent(toolEvent("progress", { id: "call_1", metadata: { shellID: "sh_1" } }))
    expect(t.store.commandsFor(KEY).running[0].command).toBe("shell")
    t.store.handleServerEvent(toolEvent("called", { id: "call_1", input: { command: "npm test" } }))
    expect(t.store.commandsFor(KEY).running[0].command).toBe("npm test")
    t.store.handleServerEvent(toolEvent("progress", { id: "call_1", metadata: { shellID: "sh_1" } }))
    expect(t.store.commandsFor(KEY).running).toHaveLength(1)
  })
})

describe("detached (background) shells", () => {
  const infoRes = (status, exit) => ({
    ok: true, status: 200,
    json: { location: {}, data: { id: "sh_9", status, exit, time: { started: 1000, completed: 2500 } } },
  })

  it("keeps a background shell running when its tool call success reports status running, then completes it from shell info", async () => {
    const t = makePollStore({ responses: [page("hi\n", 3, 3), infoRes("exited", 0)] })
    t.store.observePanel(KEY)
    t.store.handleServerEvent(toolEvent("input.started", { id: "call_1", name: "shell" }))
    t.store.handleServerEvent(toolEvent("called", { id: "call_1", input: { command: "sleep 60", background: true } }))
    t.store.handleServerEvent(toolEvent("progress", { id: "call_1", metadata: { shellID: "sh_9" } }))
    t.store.handleServerEvent(toolEvent("success", { id: "call_1", metadata: { status: "running", shellID: "sh_9" } }))
    expect(t.store.commandsFor(KEY).running).toHaveLength(1)
    expect(t.store.runningCount(KEY)).toBe(1)
    await t.store.tick()
    expect(t.calls.map((c) => c.path)).toEqual([
      "/api/shell/sh_9/output?cursor=0&limit=65536",
      "/api/shell/sh_9",
    ])
    const rows = t.store.commandsFor(KEY)
    expect(rows.running).toHaveLength(0)
    expect(rows.finished[0]).toMatchObject({ key: "shell:sh_9", state: "success", exit: 0, output: "hi\n" })
  })

  it("completes an adopted running history part when its tool success event arrives", async () => {
    const running = toolPart("call_9", {
      time: { created: 900, ran: 1000 },
      state: {
        status: "running",
        input: { command: "npm test", workdir: "/proj" },
        content: [],
        metadata: { status: "running", shellID: "sh_9", truncated: false },
      },
    })
    const t = makePollStore({ responses: [histRes([running])] })
    await t.store.ensureHistory(KEY)
    expect(t.store.commandsFor(KEY).running[0]).toMatchObject({ key: "shell:sh_9", state: "running" })
    t.store.handleServerEvent(toolEvent("success", { id: "call_9", metadata: { status: "completed", exit: 2 } }))
    const rows = t.store.commandsFor(KEY)
    expect(rows.running).toHaveLength(0)
    expect(rows.finished[0]).toMatchObject({ key: "shell:sh_9", state: "failed", exit: 2 })
  })
})

describe("final review regressions", () => {
  it("does not retry a failed first history load on its own", async () => {
    const t = makePollStore({ responses: [{ ok: false, status: 500, error: "boom" }, histRes([])] })
    await t.store.ensureHistory(KEY)
    expect(t.calls).toHaveLength(1)
    expect(t.store.historyStatus(KEY)).toMatchObject({ loaded: false, errorMode: "first" })
    await t.store.ensureHistory(KEY)
    await t.store.ensureHistory(KEY)
    expect(t.calls).toHaveLength(1)
    expect(t.store.historyStatus(KEY)).toMatchObject({ loaded: false, errorMode: "first" })
    await t.store.retryHistory(KEY)
    expect(t.calls).toHaveLength(2)
    expect(t.store.historyStatus(KEY)).toMatchObject({ loaded: true })
  })

  it("anchors a live entry's start time to when the call was made, not input.started", () => {
    const t = makePollStore()
    t.setNow(1000)
    t.store.handleServerEvent(toolEvent("input.started", { id: "call_1", name: "shell" }))
    t.advance(4000)
    t.store.handleServerEvent(toolEvent("called", { id: "call_1", input: { command: "npm test" } }))
    t.store.handleServerEvent(toolEvent("progress", { id: "call_1", metadata: { shellID: "sh_9" } }))
    let row = t.store.commandsFor(KEY).running[0]
    expect(row.startedAt).toBe(5000)
    expect(row.elapsedFrom).toBe(5000)
    t.advance(1000)
    t.store.handleServerEvent(toolEvent("success", { id: "call_1", metadata: { exit: 0 } }))
    row = t.store.commandsFor(KEY).finished[0]
    expect(row.durationMs).toBe(1000)
  })

  it("finalizes an adopted running shell whose output and shell record are gone", async () => {
    const running = toolPart("call_9", {
      time: { created: 900, ran: 1000 },
      state: {
        status: "running",
        input: { command: "sleep 9", workdir: "/proj" },
        content: [],
        metadata: { status: "running", shellID: "sh_9", truncated: false },
      },
    })
    const t = makePollStore({
      responses: [histRes([running]), { ok: false, status: 404, text: "gone" }, { ok: false, status: 404, text: "gone" }],
    })
    await t.store.ensureHistory(KEY)
    t.store.observePanel(KEY)
    await t.store.tick()
    const rows = t.store.commandsFor(KEY)
    expect(rows.running).toHaveLength(0)
    expect(rows.finished[0]).toMatchObject({ key: "shell:sh_9", state: "killed" })
    const count = t.calls.length
    expect(count).toBe(3)
    await t.store.tick()
    await t.store.tick()
    expect(t.calls).toHaveLength(count)
  })
})
