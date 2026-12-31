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
