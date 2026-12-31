// Window-scoped store for Shell Live: sessions of live shell entries and history,
// observation, selection, dismissal. Network work is injected through `request`.

const copy = require("./copy")
const {
  sessionKeyOf,
  parseSessionKey,
  unwrapEventData,
  normalizeShellStarted,
  normalizeShellEnded,
  createLiveEntry,
  completeLiveEntry,
  commandsForSession,
  overlayState,
} = require("./state")

function createStore(deps) {
  const cfg = { ...copy.constants, ...(deps.constants ?? {}) }
  const sessions = new Map()
  const panelObserved = new Set()
  const selected = new Map()
  const inFlight = new Set()
  let routedKey = null
  let disposed = false

  const now = () => deps.now()
  const notify = () => {
    if (!disposed) deps.emit()
  }

  function touchSession(sessionKey) {
    let session = sessions.get(sessionKey)
    if (session) return session
    const parsed = parseSessionKey(sessionKey)
    session = {
      server: parsed.server,
      sessionID: parsed.sessionID,
      live: new Map(),
      history: {
        entries: new Map(),
        loaded: false,
        loading: false,
        loadingOlder: false,
        error: undefined,
        errorMode: undefined,
        nextCursor: undefined,
        exhausted: false,
        pagesLoaded: 0,
        lastViewedAt: 0,
      },
      dismissed: new Set(),
      dirtyAt: undefined,
    }
    sessions.set(sessionKey, session)
    return session
  }

  function markDirty(sessionKey) {
    if (disposed) return
    if (!panelObserved.has(sessionKey)) return
    const session = touchSession(sessionKey)
    session.dirtyAt = now()
  }

  function handleServerEvent(event) {
    if (disposed || !event || typeof event.type !== "string") return
    const type = event.type
    const server = event.server ?? event.serverId ?? ""
    if (type.startsWith("session.shell.")) {
      const data = unwrapEventData(event.data)
      if (!data || typeof data !== "object" || typeof data.sessionID !== "string" || data.sessionID === "") return
      const key = sessionKeyOf(server, data.sessionID)
      if (type === "session.shell.started") {
        const part = normalizeShellStarted(event.data)
        if (!part) return
        const session = touchSession(key)
        const liveKey = "shell:" + part.shell.id
        if (session.live.has(liveKey)) return
        session.live.set(liveKey, createLiveEntry(server, data.sessionID, part.shell, now()))
        notify()
        return
      }
      if (type === "session.shell.ended") {
        const part = normalizeShellEnded(event.data)
        if (!part) return
        const session = touchSession(key)
        const liveKey = "shell:" + part.shell.id
        const base =
          session.live.get(liveKey) ?? createLiveEntry(server, data.sessionID, part.shell, now())
        session.live.set(liveKey, completeLiveEntry(base, part.shell, part.output, now()))
        markDirty(key)
        notify()
      }
      return
    }
    if (type.startsWith("session.tool.")) {
      const data = unwrapEventData(event.data)
      if (data && typeof data === "object" && typeof data.sessionID === "string" && data.sessionID !== "") {
        markDirty(sessionKeyOf(server, data.sessionID))
      }
    }
  }

  function observePanel(sessionKey) {
    panelObserved.add(sessionKey)
    const session = touchSession(sessionKey)
    session.history.lastViewedAt = now()
    notify()
  }

  function unobservePanel(sessionKey) {
    panelObserved.delete(sessionKey)
  }

  function setRouted(sessionKey) {
    routedKey = sessionKey || null
    if (routedKey) touchSession(routedKey)
  }

  function isObserved(sessionKey) {
    return panelObserved.has(sessionKey) || routedKey === sessionKey
  }

  function commandsFor(sessionKey) {
    const session = sessions.get(sessionKey)
    if (!session) return { running: [], finished: [], selectedKey: undefined }
    return commandsForSession(
      { live: [...session.live.values()], history: [...session.history.entries.values()] },
      selected.get(sessionKey),
    )
  }

  function overlayFor(sessionKey) {
    const session = sessions.get(sessionKey)
    if (!session) return null
    return overlayState([...session.live.values()], session.dismissed, now(), {
      delayMs: cfg.OVERLAY_DELAY_MS,
      lingerMs: cfg.RESULT_LINGER_MS,
    })
  }

  function runningCount(sessionKey) {
    const session = sessions.get(sessionKey)
    if (!session) return 0
    let count = 0
    for (const entry of session.live.values()) if (entry.status === "running") count += 1
    return count
  }

  function historyStatus(sessionKey) {
    const session = sessions.get(sessionKey)
    const h = session ? session.history : null
    const loaded = h ? h.loaded : false
    const exhausted = h ? h.exhausted : false
    const pagesLoaded = h ? h.pagesLoaded : 0
    return {
      loaded,
      loading: h ? h.loading : false,
      loadingOlder: h ? h.loadingOlder : false,
      error: h ? h.error : undefined,
      errorMode: h ? h.errorMode : undefined,
      exhausted,
      pagesLoaded,
      nextCursor: h ? h.nextCursor : undefined,
      hasMore: loaded && !exhausted && pagesLoaded < cfg.HISTORY_MAX_PAGES,
      dirty: !!(session && session.dirtyAt != null),
    }
  }

  function select(sessionKey, commandKey) {
    if (disposed) return
    selected.set(sessionKey, commandKey)
    notify()
  }

  function dismiss(sessionKey, liveKey) {
    if (disposed) return
    touchSession(sessionKey).dismissed.add(liveKey)
    notify()
  }

  function dispose() {
    disposed = true
    inFlight.clear()
  }

  async function tick() {
    return false
  }

  return {
    handleServerEvent,
    observePanel,
    unobservePanel,
    setRouted,
    isObserved,
    commandsFor,
    overlayFor,
    runningCount,
    historyStatus,
    select,
    dismiss,
    dispose,
    tick,
  }
}

module.exports = { createStore }
