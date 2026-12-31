import { createRequire } from "node:module"
import Module from "node:module"
import { describe, expect, it, vi } from "vitest"

const requireGui = createRequire(import.meta.url)
const { sessionKeyOf } = requireGui("../gui/state.js")

const fakeUI = {
  col: (props, children) => ({ tag: "col", props, children }),
  row: (props, children) => ({ tag: "row", props, children }),
  box: (props, children) => ({ tag: "box", props, children }),
  text: (text, props) => ({ tag: "text", text, props }),
  icon: (name, props) => ({ tag: "icon", name, props }),
  button: (props) => ({ tag: "button", props }),
  spacer: (props) => ({ tag: "spacer", props }),
  divider: (props) => ({ tag: "divider", props }),
  progressBar: (props) => ({ tag: "progressBar", props }),
  badge: (props) => ({ tag: "badge", props }),
  switch: (props) => ({ tag: "switch", props }),
  select: (props) => ({ tag: "select", props }),
  field: (props) => ({ tag: "field", props }),
  listbox: (props) => ({ tag: "listbox", props }),
  surface: (props) => ({ tag: "surface", props }),
}

const originalLoad = Module._load
Module._load = function (request, parent, isMain) {
  if (request === "@opencode/ui") return fakeUI
  return originalLoad.apply(this, arguments)
}
let createPanel
try {
  ;({ createPanel } = requireGui("../gui/panel.js"))
} finally {
  Module._load = originalLoad
}

const view = {
  reducedMotion: false,
  Memo: (key, version, factory) => factory(),
  Handler: (fn) => fn,
}

function makePanelEnv() {
  const calls = { observe: [], unobserve: [], ensure: [] }
  const store = {
    observePanel: (key) => { calls.observe.push(key) },
    unobservePanel: (key) => { calls.unobserve.push(key) },
    ensureHistory: async (key) => { calls.ensure.push(key) },
    commandsFor: () => ({ running: [], finished: [], selectedKey: undefined }),
    historyStatus: () => ({ loaded: true, loading: false, error: undefined, hasMore: false }),
  }
  const env = {
    changed: { Version: () => 1 },
    sessionRef: (id) => (id ? { server: "local", sessionID: id, directory: "/proj" } : null),
    store,
    System: { Now: () => 1000 },
  }
  return { env, calls }
}

const props = (sessionId) => ({ sessionId, width: 460, height: 700, active: true })

describe("Commands panel observation", () => {
  it("unobserves the previous session when the routed session changes", () => {
    const { env, calls } = makePanelEnv()
    const panel = createPanel(env)
    panel.render(view, props("ses_a"))
    expect(calls.observe).toEqual([sessionKeyOf("local", "ses_a")])
    panel.render(view, props("ses_b"))
    expect(calls.unobserve).toContain(sessionKeyOf("local", "ses_a"))
    expect(calls.observe.at(-1)).toBe(sessionKeyOf("local", "ses_b"))
    panel.render(view, props("ses_b"))
    expect(calls.unobserve.filter((key) => key === sessionKeyOf("local", "ses_a"))).toHaveLength(1)
    panel.onClose(props("ses_b"))
    expect(calls.unobserve.at(-1)).toBe(sessionKeyOf("local", "ses_b"))
  })
  it("renders the empty state without side effects on close of an unrendered panel", () => {
    const { env, calls } = makePanelEnv()
    const panel = createPanel(env)
    const node = panel.render(view, props("ses_a"))
    expect(node).toBeTruthy()
    panel.onClose(props("ses_a"))
    expect(calls.unobserve).toEqual([sessionKeyOf("local", "ses_a")])
    panel.onClose(props("ses_a"))
    expect(calls.unobserve).toEqual([sessionKeyOf("local", "ses_a")])
  })
})
