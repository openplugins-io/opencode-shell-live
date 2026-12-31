// Pure logic for Shell Live: event normalization, output buffer, history, rows, overlay state.

const copy = require("./copy")

const LIVE_STATUSES = new Set(["running", "exited", "timeout", "killed"])

function pad2(value) {
  return String(value).padStart(2, "0")
}

function stripAnsi(text) {
  return String(text ?? "")
    .replace(/\u001b\][^\u0007\u001b]*(?:\u0007|\u001b\\)/g, "")
    .replace(/\u001b\[[0-?]*[ -/]*[@-~]/g, "")
}

function formatDuration(ms) {
  const total = Math.max(0, Number(ms) || 0) / 1000
  if (total < 60) return (Math.round(total * 10) / 10).toFixed(1) + "s"
  if (total < 3600) {
    return Math.floor(total / 60) + ":" + pad2(Math.floor(total % 60))
  }
  const h = Math.floor(total / 3600)
  const m = Math.floor((total % 3600) / 60)
  const s = Math.floor(total % 60)
  return h + ":" + pad2(m) + ":" + pad2(s)
}

function formatElapsed(ms) {
  const total = Math.max(0, Number(ms) || 0) / 1000
  if (total < 3600) {
    return Math.floor(total / 60) + ":" + pad2(Math.floor(total % 60))
  }
  const h = Math.floor(total / 3600)
  const m = Math.floor((total % 3600) / 60)
  const s = Math.floor(total % 60)
  return h + ":" + pad2(m) + ":" + pad2(s)
}

function sessionKeyOf(server, sessionID) {
  return server + "\0" + sessionID
}

function parseSessionKey(key) {
  const text = String(key ?? "")
  const index = text.indexOf("\0")
  if (index < 0) return { server: "", sessionID: text }
  return { server: text.slice(0, index), sessionID: text.slice(index + 1) }
}

function unwrapEventData(payload) {
  let current = payload
  for (let depth = 0; depth < 3; depth++) {
    if (current === null || typeof current !== "object") break
    if (current.sessionID != null) break
    if (current.data === null || typeof current.data !== "object") break
    current = current.data
  }
  return current
}

function validStartedShell(shell) {
  return (
    !!shell &&
    typeof shell === "object" &&
    typeof shell.id === "string" &&
    shell.id !== "" &&
    typeof shell.command === "string" &&
    shell.command !== "" &&
    !!shell.time &&
    typeof shell.time === "object" &&
    Number.isFinite(shell.time.started)
  )
}

function normalizeEndedOutput(output) {
  if (!output || typeof output !== "object") return undefined
  if (typeof output.output !== "string") return undefined
  if (!Number.isFinite(output.cursor) || !Number.isFinite(output.size)) return undefined
  if (typeof output.truncated !== "boolean") return undefined
  return { output: output.output, cursor: output.cursor, size: output.size, truncated: output.truncated }
}

function normalizeShellStarted(payload) {
  const data = unwrapEventData(payload)
  if (!data || typeof data !== "object") return null
  if (typeof data.sessionID !== "string" || data.sessionID === "") return null
  if (!validStartedShell(data.shell)) return null
  return { sessionID: data.sessionID, shell: data.shell }
}

function normalizeShellEnded(payload) {
  const data = unwrapEventData(payload)
  if (!data || typeof data !== "object") return null
  if (typeof data.sessionID !== "string" || data.sessionID === "") return null
  const shell = data.shell
  if (!shell || typeof shell !== "object" || typeof shell.id !== "string" || shell.id === "") return null
  return { sessionID: data.sessionID, shell, output: normalizeEndedOutput(data.output) }
}

function createLiveEntry(server, sessionID, shell, receivedAt) {
  const status = LIVE_STATUSES.has(shell.status) ? shell.status : "running"
  const startedAt = Number.isFinite(shell.time?.started) ? shell.time.started : receivedAt
  const completedAt = Number.isFinite(shell.time?.completed) ? shell.time.completed : undefined
  return {
    kind: "live",
    key: "shell:" + shell.id,
    server,
    sessionID,
    shellID: shell.id,
    command: shell.command,
    cwd: typeof shell.cwd === "string" ? shell.cwd : "",
    toolCallID: typeof shell.toolCallID === "string" ? shell.toolCallID : undefined,
    startedAt,
    receivedAt,
    completedAt,
    observedEndAt: status === "running" ? undefined : receivedAt,
    status,
    exit: typeof shell.exit === "number" ? shell.exit : undefined,
    signal: typeof shell.signal === "string" ? shell.signal : undefined,
    output: "",
    trimmed: false,
    cursor: 0,
    size: 0,
    outputState: "idle",
    endedOutput: undefined,
    retryAt: undefined,
  }
}

function completeLiveEntry(live, shell, output, now) {
  const status =
    shell && (shell.status === "exited" || shell.status === "timeout" || shell.status === "killed")
      ? shell.status
      : live.status
  const completedAt = Number.isFinite(shell?.time?.completed) ? shell.time.completed : now
  return {
    ...live,
    status,
    exit: typeof shell?.exit === "number" ? shell.exit : live.exit,
    signal: typeof shell?.signal === "string" ? shell.signal : live.signal,
    completedAt,
    observedEndAt: now,
    endedOutput: output && typeof output.output === "string" ? output.output : live.endedOutput,
  }
}

function trimToTail(text, maxChars) {
  if (text.length <= maxChars) return text
  const cut = text.length - maxChars
  const nl = text.indexOf("\n", cut)
  if (nl >= 0 && nl + 1 < text.length) return text.slice(nl + 1)
  return text.slice(cut)
}

function appendOutput(entry, chunk, cursor, size, maxChars = copy.constants.OUTPUT_BUFFER_CHARS) {
  if (!(cursor > entry.cursor || size > entry.size)) return { entry, changed: false }
  const text = stripAnsi(String(chunk ?? ""))
  const combined = entry.output + text
  let output = combined
  let trimmed = entry.trimmed === true
  if (combined.length > maxChars) {
    output = trimToTail(combined, maxChars)
    trimmed = true
  }
  return {
    entry: { ...entry, output, trimmed, cursor, size, outputState: "streaming", retryAt: undefined },
    changed: true,
  }
}

function settleOutput(entry, failed) {
  if (entry.output === "" && entry.endedOutput) {
    return {
      ...entry,
      output: stripAnsi(entry.endedOutput),
      trimmed: false,
      outputState: "complete",
      retryAt: undefined,
    }
  }
  return { ...entry, outputState: failed ? "unavailable" : "complete", retryAt: undefined }
}

function resetLiveOutput(entry) {
  return { ...entry, output: "", trimmed: false, cursor: 0, size: 0, outputState: "idle", retryAt: undefined }
}

const HISTORY_STATUSES = new Set(["running", "completed", "error"])

function extractShellHistory(messages, server, sessionID) {
  if (!Array.isArray(messages)) return []
  const entries = []
  for (const message of messages) {
    if (!message || typeof message !== "object" || !Array.isArray(message.content)) continue
    for (const part of message.content) {
      if (!part || typeof part !== "object" || part.type !== "tool" || part.name !== "shell") continue
      if (typeof part.id !== "string" || part.id === "") continue
      const partState = part.state && typeof part.state === "object" ? part.state : {}
      const input = partState.input && typeof partState.input === "object" ? partState.input : {}
      if (typeof input.command !== "string" || input.command === "") continue
      const metadata = partState.metadata && typeof partState.metadata === "object" ? partState.metadata : {}
      const time = part.time && typeof part.time === "object" ? part.time : {}
      const startedAt = Number.isFinite(time.ran)
        ? time.ran
        : Number.isFinite(time.created)
          ? time.created
          : undefined
      const text = Array.isArray(partState.content)
        ? partState.content
            .filter((item) => item && item.type === "text" && typeof item.text === "string")
            .map((item) => item.text)
            .join("")
        : ""
      entries.push({
        kind: "history",
        key: "tool:" + part.id,
        server,
        sessionID,
        toolCallID: part.id,
        command: input.command,
        workdir: typeof input.workdir === "string" ? input.workdir : undefined,
        background: input.background === true,
        startedAt,
        completedAt: Number.isFinite(time.completed) ? time.completed : undefined,
        status: HISTORY_STATUSES.has(partState.status) ? partState.status : "unknown",
        exit: typeof metadata.exit === "number" ? metadata.exit : undefined,
        truncated: metadata.truncated === true,
        output: stripAnsi(text),
        shellID: typeof metadata.shellID === "string" ? metadata.shellID : undefined,
      })
    }
  }
  return entries
}

function mergeHistory(existing, fetched) {
  const result = Array.isArray(existing) ? existing.slice() : []
  const indexByKey = new Map()
  result.forEach((entry, index) => indexByKey.set(entry.key, index))
  for (const entry of Array.isArray(fetched) ? fetched : []) {
    if (indexByKey.has(entry.key)) {
      result[indexByKey.get(entry.key)] = entry
    } else {
      indexByKey.set(entry.key, result.length)
      result.push(entry)
    }
  }
  return result
}

function liveFromRunningHistory(entry, receivedAt) {
  if (!entry || entry.status !== "running" || typeof entry.shellID !== "string" || entry.shellID === "") {
    return null
  }
  const startedAt = Number.isFinite(entry.startedAt) ? entry.startedAt : receivedAt
  return createLiveEntry(
    entry.server,
    entry.sessionID,
    { id: entry.shellID, status: "running", command: entry.command, cwd: entry.workdir ?? "", toolCallID: entry.toolCallID, time: { started: startedAt } },
    receivedAt,
  )
}

function liveDuration(entry) {
  if (!entry) return undefined
  if (Number.isFinite(entry.completedAt)) {
    if (Number.isFinite(entry.startedAt)) return Math.max(0, entry.completedAt - entry.startedAt)
    if (Number.isFinite(entry.observedEndAt) && Number.isFinite(entry.receivedAt)) {
      return Math.max(0, entry.observedEndAt - entry.receivedAt)
    }
    return undefined
  }
  if (Number.isFinite(entry.observedEndAt) && Number.isFinite(entry.receivedAt)) {
    return Math.max(0, entry.observedEndAt - entry.receivedAt)
  }
  return undefined
}

function liveElapsed(entry, now) {
  if (!entry) return 0
  if (entry.status === "running") return Math.max(0, now - entry.receivedAt)
  return liveDuration(entry) ?? 0
}

function isSuccess(entry) {
  return !!entry && entry.status === "exited" && entry.exit === 0
}

function panelRowMeta(row) {
  if (!row || row.state === "running") return ""
  let suffix = ""
  if (row.state === "failed") suffix = typeof row.exit === "number" ? " · exit " + row.exit : " · failed"
  else if (row.state === "timeout") suffix = " · timeout"
  else if (row.state === "killed") suffix = " · killed"
  else if (row.state === "error") suffix = " · error"
  return formatDuration(row.durationMs ?? 0) + suffix
}

function liveResultText(entry) {
  let prefix = "failed"
  if (entry.status === "exited") {
    if (entry.exit === 0) prefix = "exit 0"
    else if (typeof entry.exit === "number") prefix = "exit " + entry.exit
  } else if (entry.status === "timeout") {
    prefix = "timeout"
  } else if (entry.status === "killed") {
    prefix = "killed"
  }
  return prefix + " · " + formatDuration(liveDuration(entry) ?? 0)
}

function rowOutputForDisplay(row, maxChars = copy.constants.DISPLAY_MAX_CHARS) {
  const output = typeof row?.output === "string" ? row.output : ""
  let text = output
  let hiddenEarlier = row?.trimmed === true
  if (output.length > maxChars) {
    text = trimToTail(output, maxChars)
    hiddenEarlier = true
  }
  return { text, hiddenEarlier }
}

function rowStateForLive(live) {
  if (live.status === "running") return "running"
  if (live.status === "timeout") return "timeout"
  if (live.status === "killed") return "killed"
  if (live.status === "exited") {
    if (live.exit === 0) return "success"
    if (typeof live.exit === "number") return "failed"
    return live.signal ? "failed" : "success"
  }
  return "unknown"
}

function rowStateForHistory(entry) {
  if (entry.status === "running") return "running"
  if (entry.status === "completed") {
    return typeof entry.exit === "number" && entry.exit !== 0 ? "failed" : "success"
  }
  if (entry.status === "error") return "error"
  return "unknown"
}

function makeRow(live, history) {
  const state = live ? rowStateForLive(live) : rowStateForHistory(history)
  const output =
    live && live.output !== "" ? live.output : history ? history.output : live ? live.output : ""
  const outputSource =
    live && live.output !== "" ? "live" : history && history.output !== "" ? "history" : live ? "live" : "none"
  const startedAt = live ? live.startedAt : history.startedAt
  const completedAt = live ? live.completedAt : history.completedAt
  return {
    key: live ? live.key : history.key,
    live,
    history,
    server: live ? live.server : history.server,
    sessionID: live ? live.sessionID : history.sessionID,
    command: live ? live.command : history.command,
    state,
    exit: live ? live.exit : history.exit,
    startedAt,
    completedAt,
    durationMs:
      state !== "running" && completedAt != null && startedAt != null
        ? Math.max(0, completedAt - startedAt)
        : undefined,
    elapsedFrom: state === "running" ? (live ? live.receivedAt : history ? history.startedAt : undefined) : undefined,
    output,
    outputSource,
    trimmed: live?.trimmed === true,
    shortened: outputSource === "history" && history?.truncated === true,
    outputState: live ? live.outputState : undefined,
  }
}

function commandsForSession(sessionInput, selectedKey) {
  const liveEntries = Array.isArray(sessionInput?.live) ? sessionInput.live : []
  const historyEntries = Array.isArray(sessionInput?.history) ? sessionInput.history : []
  const linked = new Map()
  const linkedHistoryKeys = new Set()
  for (const live of liveEntries) {
    if (typeof live.toolCallID !== "string" || live.toolCallID === "") continue
    for (const history of historyEntries) {
      if (linkedHistoryKeys.has(history.key)) continue
      if (history.toolCallID === live.toolCallID) {
        linked.set(live.key, history)
        linkedHistoryKeys.add(history.key)
        break
      }
    }
  }
  for (const live of liveEntries) {
    if (linked.has(live.key)) continue
    for (const history of historyEntries) {
      if (linkedHistoryKeys.has(history.key)) continue
      if (typeof history.shellID === "string" && history.shellID === live.shellID) {
        linked.set(live.key, history)
        linkedHistoryKeys.add(history.key)
        break
      }
    }
  }
  for (const live of liveEntries) {
    if (linked.has(live.key)) continue
    if (!Number.isFinite(live.startedAt)) continue
    let best = null
    let bestDiff = Infinity
    for (const history of historyEntries) {
      if (linkedHistoryKeys.has(history.key)) continue
      if (history.command !== live.command) continue
      if (!Number.isFinite(history.startedAt)) continue
      const diff = Math.abs(history.startedAt - live.startedAt)
      if (diff <= 5000 && diff < bestDiff) {
        best = history
        bestDiff = diff
      }
    }
    if (best) {
      linked.set(live.key, best)
      linkedHistoryKeys.add(best.key)
    }
  }
  const rows = []
  for (const live of liveEntries) rows.push(makeRow(live, linked.get(live.key)))
  for (const history of historyEntries) {
    if (!linkedHistoryKeys.has(history.key)) rows.push(makeRow(undefined, history))
  }
  const running = rows
    .filter((row) => row.state === "running")
    .sort((a, b) => (a.startedAt ?? 0) - (b.startedAt ?? 0))
  const finished = rows
    .filter((row) => row.state !== "running")
    .sort((a, b) => (b.completedAt ?? b.startedAt ?? 0) - (a.completedAt ?? a.startedAt ?? 0))
  let resolved = selectedKey
  if (!resolved || !rows.some((row) => row.key === resolved)) {
    resolved = running[0]?.key ?? finished[0]?.key
  }
  return { running, finished, selectedKey: resolved }
}

function overlayState(liveEntries, dismissedKeys, now, options) {
  const delayMs = options?.delayMs ?? copy.constants.OVERLAY_DELAY_MS
  const lingerMs = options?.lingerMs ?? copy.constants.RESULT_LINGER_MS
  const dismissed = dismissedKeys instanceof Set ? dismissedKeys : new Set()
  const entries = Array.isArray(liveEntries) ? liveEntries : []
  const candidates = entries.filter((entry) => entry && !dismissed.has(entry.key))
  const running = candidates.filter((entry) => entry.status === "running" && now - entry.receivedAt >= delayMs)
  if (running.length > 0) {
    const sorted = running.slice().sort((a, b) => a.startedAt - b.startedAt || a.receivedAt - b.receivedAt)
    return { mode: "running", entry: sorted[0], runningCount: running.length }
  }
  const finished = candidates.filter((entry) => {
    if (entry.status === "running") return false
    const duration = liveDuration(entry)
    return duration != null && duration >= delayMs
  })
  if (finished.length === 0) return null
  const latest = finished
    .slice()
    .sort((a, b) => (b.observedEndAt ?? b.completedAt ?? 0) - (a.observedEndAt ?? a.completedAt ?? 0))[0]
  if (isSuccess(latest)) {
    const end = latest.observedEndAt
    if (!Number.isFinite(end) || now - end > lingerMs) return null
  }
  return { mode: "result", entry: latest }
}

module.exports = {
  stripAnsi,
  formatDuration,
  formatElapsed,
  sessionKeyOf,
  parseSessionKey,
  unwrapEventData,
  normalizeShellStarted,
  normalizeShellEnded,
  createLiveEntry,
  completeLiveEntry,
  trimToTail,
  appendOutput,
  settleOutput,
  resetLiveOutput,
  extractShellHistory,
  mergeHistory,
  liveFromRunningHistory,
  liveDuration,
  liveElapsed,
  isSuccess,
  panelRowMeta,
  liveResultText,
  rowOutputForDisplay,
  commandsForSession,
  overlayState,
}
