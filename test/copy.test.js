import { createRequire } from "node:module"
import { describe, expect, it } from "vitest"

const requireGui = createRequire(import.meta.url)
const { constants, labels, summaryText, moreRunningText } = requireGui("../gui/copy.js")

describe("copy", () => {
  it("pins the design constants", () => {
    expect(constants).toMatchObject({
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
  })

  it("formats counts", () => {
    expect(summaryText(0, 0)).toBe("0 finished")
    expect(summaryText(2, 3)).toBe("2 running · 3 finished")
    expect(moreRunningText(2)).toBe("+2 running")
  })

  it("uses the spec labels", () => {
    expect(labels.panelTitle).toBe("Commands")
    expect(labels.earlierHidden).toBe("Earlier output hidden")
    expect(labels.loadOlder).toBe("Load older commands")
  })
})
