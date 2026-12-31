// Shell Live UI strings and tunable constants.

const labels = Object.freeze({
  panelTitle: "Commands",
  panelDescription: "Shell commands the agent ran in this session, with live output",
  menuTitle: "Commands",
  commandTitle: "Shell Live: Open Commands",
  commandGroup: "Shell Live",
  emptyTitle: "No shell commands yet",
  emptyBody: "Commands the agent runs in this session will stream here.",
  sessionUnavailable: "Session unavailable",
  outputTitle: "Output",
  copy: "Copy",
  copied: "Copied",
  waitingOutput: "Waiting for output…",
  noOutput: "No output.",
  earlierHidden: "Earlier output hidden",
  shortenedOutput: "Shortened output",
  loadOlder: "Load older commands",
  loadingOlder: "Loading older commands…",
  loadOlderFailed: "Couldn't load older commands",
  loadingHistory: "Loading earlier commands…",
  historyFailed: "Couldn't load earlier commands",
  retry: "Retry",
  openPanel: "Open Commands",
  dismiss: "Dismiss",
  runningLabel: "running",
  failedLabel: "failed",
})

const constants = Object.freeze({
  POLL_SECONDS: 0.5,
  POLL_LIMIT: 65536,
  OUTPUT_BUFFER_CHARS: 131072,
  DISPLAY_MAX_CHARS: 32768,
  OVERLAY_DELAY_MS: 1500,
  OVERLAY_OUTPUT_MAX_H: 112,
  RESULT_LINGER_MS: 6000,
  HISTORY_PAGE_LIMIT: 50,
  HISTORY_FIRST_PAGES: 4,
  HISTORY_OLDER_PAGES: 4,
  HISTORY_MAX_PAGES: 40,
  HISTORY_SESSIONS_MAX: 8,
  HISTORY_REFRESH_DEBOUNCE_MS: 600,
  LIVE_FINISHED_MAX: 500,
  BUFFERED_COMMANDS_PER_SESSION: 20,
  RETRY_BACKOFF_MS: 2000,
})

function summaryText(runningCount, finishedCount) {
  if (runningCount > 0) return `${runningCount} running · ${finishedCount} finished`
  return `${finishedCount} finished`
}

function moreRunningText(count) {
  return `+${count} running`
}

module.exports = { labels, constants, summaryText, moreRunningText }
