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
    { id: entry.shellID, status: "running", command: entry.command, cwd: entry.workdir ?? "", time: { started: startedAt } },
    receivedAt,
  )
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
}
