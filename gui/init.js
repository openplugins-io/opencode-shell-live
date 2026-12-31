// Shell Live GUI window half (OpenCode Desktop GUI plugin API, contract 1.22).
// Live output for model-run shell commands: Commands side tab + floating overlay.

const plugin = require("@opencode/plugin")
const { labels, constants } = require("./copy")
const { createStore } = require("./store")
const { sessionKeyOf } = require("./state")
const { createPanel } = require("./panel")
const { createOverlay } = require("./overlay")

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
    ctx,
    changed: ctx.CreateSignal(),
    disposed: false,
    Sessions,
    Layout,
    System,
    Toast,
    sessionRef,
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
    emit: () => {
      if (!env.disposed) env.changed.Fire()
    },
    constants,
  })

  // The window half receives session.tool events (not session.shell); the store derives shell runs from them.
  Server.OnEvent("session.tool", { allServers: true }).Connect((event) => env.store.handleServerEvent(event))

  const routed = () => {
    try {
      return Sessions.Routed() ?? null
    } catch {
      return null
    }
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
      try {
        await env.store.tick()
      } catch {}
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

  const overlay = createOverlay(env)
  ctx.AddSlot({ id: "overlay", at: "window.overlay", render: overlay.render })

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
