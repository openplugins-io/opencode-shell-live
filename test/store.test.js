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
