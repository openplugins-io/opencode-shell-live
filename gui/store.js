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
  appendOutput,
  settleOutput,
  resetLiveOutput,
  extractShellHistory,
  mergeHistory,
  liveFromRunningHistory,
  isSuccess,
  liveDuration,
} = require("./state")

function createStore(deps) {
  const cfg = { ...copy.constants, ...(deps.constants ?? {}) }
  const sessions = new Map()
  const panelObserved = new Set()
  const selected = new Map()
  const inFlight = new Set()
  const toolCalls = new Map()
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
      key: sessionKey,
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
      if (!data || typeof data !== "object") return
      const sessionID = typeof data.sessionID === "string" ? data.sessionID : ""
      if (sessionID === "") return
      const key = sessionKeyOf(server, sessionID)
      markDirty(key)
      const toolID = typeof data.id === "string" ? data.id : ""
      if (toolID === "") return
      const callKey = key + "\0" + toolID
      const kind = type.slice("session.tool.".length)
      if (kind === "input.started") {
        if (data.name === "shell") {
          // The shell does not start until the tool call is made (called/progress);
          // input.started is only when the model began streaming the arguments.
          toolCalls.set(callKey, { command: "", cwd: "", startedAt: undefined, shellID: undefined })
        } else {
          toolCalls.delete(callKey)
        }
        return
      }
      const call = toolCalls.get(callKey)
      if (!call) return
      if (kind === "called") {
        if (call.startedAt == null) call.startedAt = now()
        const input = data.input && typeof data.input === "object" ? data.input : {}
        if (typeof input.command === "string" && input.command !== "") call.command = input.command
        if (typeof input.workdir === "string" && input.workdir !== "") call.cwd = input.workdir
        if (call.shellID) {
          const session = touchSession(key)
          const liveKey = "shell:" + call.shellID
          const existing = session.live.get(liveKey)
          if (existing && call.command && existing.command !== call.command) {
            session.live.set(liveKey, { ...existing, command: call.command })
            notify()
          }
        }
        return
      }
      if (kind === "progress") {
        const metadata = data.metadata && typeof data.metadata === "object" ? data.metadata : null
        const shellID = metadata && typeof metadata.shellID === "string" ? metadata.shellID : ""
        if (shellID === "") return
        call.shellID = shellID
        if (call.startedAt == null) call.startedAt = now()
        const session = touchSession(key)
        const liveKey = "shell:" + shellID
        const existing = session.live.get(liveKey)
        if (existing) {
          if (call.command && existing.command !== call.command) {
            session.live.set(liveKey, { ...existing, command: call.command })
            notify()
          }
          return
        }
        session.live.set(
          liveKey,
          createLiveEntry(
            server,
            sessionID,
            {
              id: shellID,
              status: "running",
              command: call.command || "shell",
              cwd: call.cwd || "",
              toolCallID: toolID,
              time: { started: call.startedAt },
            },
            call.startedAt,
          ),
        )
        notify()
        return
      }
      if (kind === "success" || kind === "failed") {
        const metadata = data.metadata && typeof data.metadata === "object" ? data.metadata : {}
        const stillRunning = metadata.status === "running"
        if (call.shellID) {
          const session = touchSession(key)
          const liveKey = "shell:" + call.shellID
          const existing = session.live.get(liveKey)
          if (existing) {
            if (stillRunning) {
              if (existing.status === "running" && !existing.detached) {
                session.live.set(liveKey, { ...existing, detached: true })
              }
            } else if (existing.status === "running") {
              const exit = typeof metadata.exit === "number" ? metadata.exit : kind === "failed" ? 1 : 0
              const status = metadata.status === "timeout" ? "timeout" : metadata.status === "killed" ? "killed" : "exited"
              session.live.set(
                liveKey,
                completeLiveEntry(
                  existing,
                  { status, exit, time: { started: existing.startedAt, completed: now() } },
                  undefined,
                  now(),
                ),
              )
              notify()
            }
          }
        }
        toolCalls.delete(callKey)
        markDirty(key)
      }
    }
  }

  function observePanel(sessionKey) {
    const already = panelObserved.has(sessionKey)
    panelObserved.add(sessionKey)
    const session = touchSession(sessionKey)
    session.history.lastViewedAt = now()
    if (!already) notify()
  }

  function unobservePanel(sessionKey) {
    panelObserved.delete(sessionKey)
  }

  function setRouted(sessionKey) {
    const next = sessionKey || null
    const changed = next !== routedKey
    routedKey = next
    if (routedKey) touchSession(routedKey)
    if (changed) notify()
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
    toolCalls.clear()
  }

  function observedKeys() {
    const keys = new Set(panelObserved)
    if (routedKey) keys.add(routedKey)
    return keys
  }

  async function refreshShellState(session, sessionKey, liveKey, entry, directory) {
    const guard = "info:" + sessionKey + "\0" + liveKey
    if (inFlight.has(guard)) return false
    inFlight.add(guard)
    try {
      let res
      try {
        res = await deps.request("GET", "/api/shell/" + encodeURIComponent(entry.shellID), {
          server: session.server,
          directory,
        })
      } catch {
        res = undefined
      }
      if (disposed) return false
      const currentEntry = session.live.get(liveKey)
      if (!currentEntry || currentEntry.status !== "running") return false
      if (!res || res.ok !== true) {
        if (res && res.status === 404) {
          session.live.set(
            liveKey,
            completeLiveEntry(
              currentEntry,
              { status: "killed", time: { started: currentEntry.startedAt, completed: now() } },
              undefined,
              now(),
            ),
          )
          return true
        }
        return false
      }
      const raw = res.json && typeof res.json === "object" ? res.json : {}
      const info = raw.data && typeof raw.data === "object" ? raw.data : raw
      if (!info || typeof info !== "object") return false
      if (typeof info.status !== "string" || info.status === "running") return false
      const base =
        Number.isFinite(info.time?.started) && Number.isFinite(info.time?.completed)
          ? { ...currentEntry, startedAt: info.time.started }
          : currentEntry
      session.live.set(liveKey, completeLiveEntry(base, info, undefined, now()))
      return true
    } finally {
      inFlight.delete(guard)
    }
  }

  function shouldPoll(entry, selectedLiveKey, current) {
    if (entry.retryAt != null && current < entry.retryAt) return false
    if (entry.status === "running") return entry.outputState === "idle" || entry.outputState === "streaming"
    if (entry.outputState === "streaming") return true
    return entry.key === selectedLiveKey && entry.outputState === "idle"
  }

  async function pollEntry(session, sessionKey, liveKey, entry, directory, current) {
    const guard = sessionKey + "\0" + entry.key
    if (inFlight.has(guard)) return false
    inFlight.add(guard)
    let changed = false
    try {
      const path =
        "/api/shell/" +
        encodeURIComponent(entry.shellID) +
        "/output?cursor=" +
        entry.cursor +
        "&limit=" +
        cfg.POLL_LIMIT
      let res
      try {
        res = await deps.request("GET", path, { server: session.server, directory })
      } catch {
        res = undefined
      }
      if (disposed) return false
      const currentEntry = session.live.get(liveKey)
      if (!currentEntry) return false
      if (res && res.ok === true) {
        const raw = res.json && typeof res.json === "object" ? res.json : {}
        const p = raw.data && typeof raw.data === "object" ? raw.data : raw
        if (p && typeof p.output === "string" && Number.isFinite(p.cursor) && Number.isFinite(p.size)) {
          const r = appendOutput(currentEntry, p.output, p.cursor, p.size, cfg.OUTPUT_BUFFER_CHARS)
          let next = r.entry
          changed = r.changed
          if (p.cursor >= p.size && next.status !== "running") next = settleOutput(next, false)
          else if (next.outputState === "idle") next = { ...next, outputState: "streaming" }
          if (next.outputState !== currentEntry.outputState) changed = true
          session.live.set(liveKey, next)
        } else {
          session.live.set(liveKey, { ...currentEntry, retryAt: current + cfg.RETRY_BACKOFF_MS })
        }
      } else if (res && res.status === 404) {
        const next = settleOutput(currentEntry, true)
        changed = next.outputState !== currentEntry.outputState || next.output !== currentEntry.output
        session.live.set(liveKey, next)
      } else {
        session.live.set(liveKey, { ...currentEntry, retryAt: current + cfg.RETRY_BACKOFF_MS })
      }
    } finally {
      inFlight.delete(guard)
    }
    return changed
  }

  function needsReset(entry) {
    return (
      entry.output !== "" ||
      entry.cursor !== 0 ||
      entry.size !== 0 ||
      entry.outputState !== "idle" ||
      entry.trimmed === true
    )
  }

  function applyRetention() {
    let changed = false
    const observed = observedKeys()
    for (const [sessionKey, session] of sessions) {
      if (observed.has(sessionKey)) continue
      for (const [liveKey, entry] of session.live) {
        if (needsReset(entry)) {
          session.live.set(liveKey, resetLiveOutput(entry))
          changed = true
        }
      }
    }
    for (const sessionKey of observed) {
      const session = sessions.get(sessionKey)
      if (!session) continue
      const selectedKey = commandsFor(sessionKey).selectedKey
      const selectedLiveKey = selectedKey && session.live.has(selectedKey) ? selectedKey : undefined
      const finished = [...session.live.values()]
        .filter((entry) => entry.status !== "running")
        .sort(
          (a, b) =>
            (b.observedEndAt ?? b.completedAt ?? 0) - (a.observedEndAt ?? a.completedAt ?? 0) ||
            (b.completedAt ?? b.startedAt ?? 0) - (a.completedAt ?? a.startedAt ?? 0) ||
            (b.startedAt ?? 0) - (a.startedAt ?? 0),
        )
      const keep = new Set(finished.slice(0, cfg.BUFFERED_COMMANDS_PER_SESSION).map((entry) => entry.key))
      if (selectedLiveKey) keep.add(selectedLiveKey)
      for (const entry of finished) {
        if (keep.has(entry.key)) continue
        if (!needsReset(entry)) continue
        session.live.set(entry.key, resetLiveOutput(entry))
        changed = true
      }
    }
    const pool = []
    for (const [sessionKey, session] of sessions) {
      if (observed.has(sessionKey)) continue
      for (const entry of session.live.values()) {
        if (entry.status === "running") continue
        pool.push({
          sessionKey,
          key: entry.key,
          time: entry.observedEndAt ?? entry.completedAt ?? entry.startedAt ?? 0,
          serverTime: entry.completedAt ?? entry.startedAt ?? 0,
        })
      }
    }
    if (pool.length > cfg.LIVE_FINISHED_MAX) {
      pool.sort((a, b) => a.time - b.time || a.serverTime - b.serverTime)
      const excess = pool.length - cfg.LIVE_FINISHED_MAX
      for (let i = 0; i < excess; i++) {
        const item = pool[i]
        const session = sessions.get(item.sessionKey)
        if (!session) continue
        if (session.live.delete(item.key)) {
          session.dismissed.delete(item.key)
          changed = true
        }
      }
    }
    const historyKeys = []
    for (const [sessionKey, session] of sessions) {
      if (session.history.entries.size > 0 || session.history.loaded) historyKeys.push(sessionKey)
    }
    if (historyKeys.length > cfg.HISTORY_SESSIONS_MAX) {
      const candidates = historyKeys
        .filter((sessionKey) => !observed.has(sessionKey))
        .sort(
          (a, b) =>
            (sessions.get(a).history.lastViewedAt ?? 0) - (sessions.get(b).history.lastViewedAt ?? 0),
        )
      let excess = historyKeys.length - cfg.HISTORY_SESSIONS_MAX
      for (const sessionKey of candidates) {
        if (excess <= 0) break
        const session = sessions.get(sessionKey)
        const h = session.history
        h.entries = new Map()
        h.loaded = false
        h.loading = false
        h.loadingOlder = false
        h.error = undefined
        h.errorMode = undefined
        h.nextCursor = undefined
        h.exhausted = false
        h.pagesLoaded = 0
        session.dirtyAt = undefined
        selected.delete(sessionKey)
        excess -= 1
        changed = true
      }
    }
    return changed
  }

  function historyMessageError(res) {
    const detail =
      res && typeof res.error === "string" && res.error !== ""
        ? res.error
        : "HTTP " + (res && res.status != null ? res.status : 0)
    return new Error(detail)
  }

  async function fetchMessagesPage(session, cursor) {
    const path =
      "/api/session/" +
      encodeURIComponent(session.sessionID) +
      "/message?limit=" +
      cfg.HISTORY_PAGE_LIMIT +
      (cursor ? "&cursor=" + encodeURIComponent(cursor) : "")
    const directory = deps.resolveDirectory(session.server, session.sessionID)
    const res = await deps.request("GET", path, { server: session.server, directory })
    if (!res || res.ok !== true) throw historyMessageError(res)
    const json = res.json && typeof res.json === "object" ? res.json : {}
    const entries = extractShellHistory(
      Array.isArray(json.data) ? json.data : [],
      session.server,
      session.sessionID,
    )
    const next =
      json.cursor && typeof json.cursor === "object" && typeof json.cursor.next === "string" && json.cursor.next
        ? json.cursor.next
        : null
    return { entries, next }
  }

  function adoptRunning(session) {
    let adopted = false
    for (const historyEntry of session.history.entries.values()) {
      if (historyEntry.status !== "running") continue
      if (typeof historyEntry.shellID !== "string" || historyEntry.shellID === "") continue
      const liveKey = "shell:" + historyEntry.shellID
      const callKey = session.key + "\0" + historyEntry.toolCallID
      if (!toolCalls.has(callKey)) {
        toolCalls.set(callKey, {
          command: historyEntry.command,
          cwd: historyEntry.workdir ?? "",
          startedAt: historyEntry.startedAt ?? now(),
          shellID: historyEntry.shellID,
        })
      }
      if (session.live.has(liveKey)) continue
      const live = liveFromRunningHistory(historyEntry, now())
      if (!live) continue
      session.live.set(liveKey, { ...live, detached: true })
      adopted = true
    }
    return adopted
  }

  function mergeIntoHistory(session, collected) {
    if (!collected.length) return false
    const merged = mergeHistory([...session.history.entries.values()], collected)
    session.history.entries = new Map(merged.map((entry) => [entry.key, entry]))
    adoptRunning(session)
    return true
  }

  async function ensureHistory(sessionKey) {
    if (disposed) return
    const session = touchSession(sessionKey)
    const h = session.history
    if (h.loaded) {
      h.lastViewedAt = now()
      return
    }
    if (h.loading) return
    if (h.error) return
    h.loading = true
    h.error = undefined
    h.errorMode = undefined
    notify()
    const collected = []
    let pages = 0
    let next = null
    try {
      do {
        const page = await fetchMessagesPage(session, next)
        if (disposed) return
        collected.push(...page.entries)
        next = page.next
        pages += 1
      } while (next && pages < cfg.HISTORY_FIRST_PAGES)
      h.pagesLoaded += pages
      h.nextCursor = next ?? undefined
      h.exhausted = !next
      mergeIntoHistory(session, collected)
      h.loaded = true
      h.lastViewedAt = now()
    } catch (error) {
      h.error = error && error.message ? error.message : String(error)
      h.errorMode = "first"
    } finally {
      h.loading = false
    }
    notify()
  }

  async function loadOlder(sessionKey) {
    if (disposed) return
    const session = sessions.get(sessionKey)
    if (!session) return
    const h = session.history
    if (h.loading || h.loadingOlder || !h.loaded || h.exhausted || h.pagesLoaded >= cfg.HISTORY_MAX_PAGES) return
    if (!h.nextCursor) {
      h.exhausted = true
      return
    }
    h.loadingOlder = true
    h.error = undefined
    h.errorMode = undefined
    notify()
    const collected = []
    let pages = 0
    const maxPages = Math.min(cfg.HISTORY_OLDER_PAGES, cfg.HISTORY_MAX_PAGES - h.pagesLoaded)
    let next = h.nextCursor
    try {
      while (next && pages < maxPages) {
        const page = await fetchMessagesPage(session, next)
        if (disposed) return
        collected.push(...page.entries)
        next = page.next
        pages += 1
      }
      h.pagesLoaded += pages
      h.nextCursor = next ?? undefined
      h.exhausted = !next
      mergeIntoHistory(session, collected)
      h.lastViewedAt = now()
    } catch (error) {
      h.error = error && error.message ? error.message : String(error)
      h.errorMode = "older"
    } finally {
      h.loadingOlder = false
    }
    notify()
  }

  async function retryHistory(sessionKey) {
    if (disposed) return
    const session = touchSession(sessionKey)
    const h = session.history
    const mode = h.errorMode
    h.error = undefined
    h.errorMode = undefined
    if (mode === "older") await loadOlder(sessionKey)
    else await ensureHistory(sessionKey)
  }

  async function refreshHistory(session) {
    const h = session.history
    if (!h.loaded || h.loading || h.loadingOlder) return false
    const stored = new Set(h.entries.keys())
    const collected = []
    let pages = 0
    let next = null
    try {
      while (pages < cfg.HISTORY_FIRST_PAGES) {
        const page = await fetchMessagesPage(session, next)
        if (disposed) return false
        collected.push(...page.entries)
        pages += 1
        if (page.entries.some((entry) => stored.has(entry.key))) break
        next = page.next
        if (!next) break
      }
    } catch {
      return false
    }
    if (!collected.length) return false
    mergeIntoHistory(session, collected)
    return true
  }

  async function flushDirty(current) {
    let changed = false
    for (const [sessionKey, session] of [...sessions]) {
      if (session.dirtyAt == null) continue
      if (!panelObserved.has(sessionKey)) {
        session.dirtyAt = undefined
        continue
      }
      if (current - session.dirtyAt < cfg.HISTORY_REFRESH_DEBOUNCE_MS) continue
      if (!session.history.loaded || session.history.loading || session.history.loadingOlder) continue
      session.dirtyAt = undefined
      const did = await refreshHistory(session)
      if (did) changed = true
    }
    return changed
  }

  function hasOverlayTick(sessionKey, current) {
    if (runningCount(sessionKey) > 0) return true
    const session = sessions.get(sessionKey)
    if (!session) return false
    for (const entry of session.live.values()) {
      if (!isSuccess(entry) || session.dismissed.has(entry.key)) continue
      const duration = liveDuration(entry)
      if (duration == null || duration < cfg.OVERLAY_DELAY_MS) continue
      const end = entry.observedEndAt
      if (Number.isFinite(end) && current - end <= cfg.RESULT_LINGER_MS + cfg.POLL_SECONDS * 1000 + 1000) {
        return true
      }
    }
    return false
  }

  async function tick() {
    if (disposed) return false
    const current = now()
    let changed = false
    if (await flushDirty(current)) changed = true
    for (const sessionKey of observedKeys()) {
      const session = sessions.get(sessionKey)
      if (!session) continue
      let directory
      try {
        directory = deps.resolveDirectory(session.server, session.sessionID)
      } catch {
        directory = undefined
      }
      if (!directory) continue
      const selectedKey = commandsFor(sessionKey).selectedKey
      const selectedLiveKey = selectedKey && session.live.has(selectedKey) ? selectedKey : undefined
      for (const [liveKey, entry] of [...session.live]) {
        if (disposed) return false
        if (shouldPoll(entry, selectedLiveKey, current)) {
          const didChange = await pollEntry(session, sessionKey, liveKey, entry, directory, current)
          if (didChange) changed = true
        }
        const latest = session.live.get(liveKey)
        if (latest && latest.status === "running" && latest.detached) {
          if (await refreshShellState(session, sessionKey, liveKey, latest, directory)) changed = true
        }
      }
    }
    if (applyRetention()) changed = true
    if (disposed) return false
    const active = [...observedKeys()].some((key) => hasOverlayTick(key, current))
    if (changed || active) {
      notify()
      return true
    }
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
    ensureHistory,
    loadOlder,
    retryHistory,
    select,
    dismiss,
    dispose,
    tick,
  }
}

module.exports = { createStore }
