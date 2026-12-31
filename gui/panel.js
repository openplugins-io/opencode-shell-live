// Commands panel: session shell command list plus live/history output viewer.

const ui = require("@opencode/ui")
const { labels, summaryText } = require("./copy")
const { sessionKeyOf, rowOutputForDisplay, panelRowMeta, liveElapsed, formatElapsed } = require("./state")

const MUTED_SMALL = Object.freeze({ size: 11, color: "text-muted" })
const MUTED_BODY = Object.freeze({ size: 12, color: "text-muted" })

function createPanel(env) {
  function emptyBox(message) {
    return ui.col(
      { key: "commands-empty", w: "full", h: "full", align: "center", justify: "center", gap: 6, pad: 16 },
      [
        ui.icon("terminal", { key: "empty-icon", size: 20, color: "text-muted" }),
        ui.text(message, { key: "empty-text", size: 12, color: "text-muted", wrap: true }),
      ],
    )
  }

  function emptyState() {
    return ui.col(
      { key: "commands-empty-state", w: "full", grow: 1, align: "center", justify: "center", gap: 6, pad: 16 },
      [
        ui.icon("terminal", { key: "empty-icon", size: 20, color: "text-muted" }),
        ui.text(labels.emptyTitle, { key: "empty-title", size: 13, weight: "semibold", color: "text-strong" }),
        ui.text(labels.emptyBody, { key: "empty-body", size: 12, color: "text-muted", wrap: true }),
      ],
    )
  }

  function glyphFor(row, view) {
    switch (row.state) {
      case "running":
        return ui.icon("clock", { key: "glyph", size: 12, color: "text-muted", spin: !view.reducedMotion })
      case "success":
        return ui.icon("circle-check", { key: "glyph", size: 12, color: "status-success" })
      case "failed":
      case "error":
        return ui.icon("circle-x", { key: "glyph", size: 12, color: "status-danger" })
      case "timeout":
        return ui.icon("clock", { key: "glyph", size: 12, color: "status-warning" })
      case "killed":
        return ui.icon("circle-ban-sign", { key: "glyph", size: 12, color: "text-muted" })
      default:
        return ui.icon("status", { key: "glyph", size: 12, color: "text-muted" })
    }
  }

  function metaFor(row, now) {
    if (row.state === "running") {
      if (row.live) return formatElapsed(liveElapsed(row.live, now))
      if (row.elapsedFrom != null) return formatElapsed(Math.max(0, now - row.elapsedFrom))
      return ""
    }
    return panelRowMeta(row)
  }

  function dangerMeta(row) {
    return row.state === "failed" || row.state === "error"
  }

  function buildRow(view, key, row, rows, now) {
    const meta = metaFor(row, now)
    const children = [
      glyphFor(row, view),
      ui.text(row.command, {
        key: "cmd",
        mono: true,
        size: 12,
        color: "text-strong",
        truncate: true,
        grow: 1,
      }),
    ]
    if (meta) {
      children.push(
        ui.text(meta, {
          key: "meta",
          mono: true,
          size: 12,
          color: dangerMeta(row) ? "status-danger" : "text-muted",
        }),
      )
    }
    return ui.row(
      {
        key: "row-" + row.key,
        w: "full",
        px: 8,
        py: 6,
        radius: 6,
        gap: 6,
        align: "center",
        cursor: "pointer",
        fill: row.key === rows.selectedKey ? "surface-2" : undefined,
        hover: "surface-1",
        onPress: view.Handler(() => env.store.select(key, row.key)),
      },
      children,
    )
  }

  function buildOlderRow(view, key, status) {
    if (status.loadingOlder) {
      return ui.text(labels.loadingOlder, {
        key: "load-older-loading",
        size: 12,
        color: "text-muted",
        px: 8,
        py: 6,
      })
    }
    if (status.errorMode === "older") {
      return ui.row(
        { key: "load-older-error", w: "full", gap: 6, align: "center", px: 8, py: 4 },
        [
          ui.text(labels.loadOlderFailed, { key: "load-older-error-text", size: 12, color: "text-muted", grow: 1 }),
          ui.button({
            key: "load-older-retry",
            text: labels.retry,
            size: "small",
            variant: "neutral",
            onPress: view.Handler(() => {
              void env.store.retryHistory(key)
            }),
          }),
        ],
      )
    }
    if (status.hasMore) {
      return ui.box(
        {
          key: "load-older",
          w: "full",
          px: 8,
          py: 6,
          radius: 6,
          cursor: "pointer",
          hover: "surface-1",
          onPress: view.Handler(() => {
            void env.store.loadOlder(key)
          }),
        },
        [ui.text(labels.loadOlder, { key: "load-older-text", size: 12, color: "text-muted" })],
      )
    }
    return null
  }

  function buildList(view, key, rows, status, now, height) {
    const children = []
    for (const row of rows.running) children.push(buildRow(view, key, row, rows, now))
    for (const row of rows.finished) children.push(buildRow(view, key, row, rows, now))
    const older = buildOlderRow(view, key, status)
    if (older) children.push(older)
    return ui.col(
      {
        key: "commands-list",
        w: "full",
        h: Math.min(220, Math.max(96, Math.floor(height * 0.45))),
        gap: 2,
        scrollY: true,
        shrink: false,
      },
      children,
    )
  }

  function buildFirstLoadStatus(view, key, status) {
    if (status.loaded) return null
    if (status.error) {
      return ui.row(
        { key: "history-error", w: "full", gap: 6, align: "center" },
        [
          ui.text(labels.historyFailed, { key: "history-error-text", size: 12, color: "text-muted", grow: 1 }),
          ui.button({
            key: "history-retry",
            text: labels.retry,
            size: "small",
            variant: "neutral",
            onPress: view.Handler(() => {
              void env.store.retryHistory(key)
            }),
          }),
        ],
      )
    }
    return ui.text(labels.loadingHistory, { key: "history-loading", size: 12, color: "text-muted" })
  }

  function buildOutput(view, selected, now) {
    const meta = metaFor(selected, now)
    const head = [
      ui.text(labels.outputTitle, { key: "output-title", size: 11, weight: "semibold", color: "text-weak", grow: 1 }),
    ]
    if (meta) {
      head.push(
        ui.text(meta, {
          key: "output-meta",
          mono: true,
          size: 11,
          color: dangerMeta(selected) ? "status-danger" : "text-muted",
        }),
      )
    }
    head.push(
      ui.button({
        key: "output-copy",
        text: labels.copy,
        size: "small",
        variant: "ghost",
        icon: "copy",
        onPress: view.Handler(() => {
          env.System.CopyText(selected.output)
          env.Toast.Success(labels.copied)
        }),
      }),
    )

    const display = rowOutputForDisplay(selected)
    const content = []
    if (display.text === "") {
      content.push(
        ui.text(selected.state === "running" ? labels.waitingOutput : labels.noOutput, {
          key: "output-empty",
          w: "full",
          size: 12,
          color: "text-muted",
        }),
      )
    } else {
      if (display.hiddenEarlier) {
        content.push(ui.text(labels.earlierHidden, { key: "output-earlier", w: "full", ...MUTED_SMALL }))
      }
      if (selected.shortened) {
        content.push(ui.text(labels.shortenedOutput, { key: "output-shortened", w: "full", ...MUTED_SMALL }))
      }
      content.push(
        ui.text(display.text, {
          key: "output-text",
          w: "full",
          mono: true,
          size: 12,
          lineHeight: 18,
          color: "text-base",
          selectable: true,
          wrap: true,
        }),
      )
    }

    return ui.col(
      { key: "commands-output", w: "full", grow: 1, minH: 120, shrink: true, gap: 4 },
      [
        ui.row({ key: "output-head", w: "full", gap: 8, align: "center" }, head),
        ui.col(
          {
            key: "commands-output-" + selected.key,
            w: "full",
            grow: 1,
            minH: 0,
            shrink: true,
            pad: 8,
            radius: 8,
            fill: "surface-1",
            border: "border-weak",
            borderWidth: 1,
            clip: true,
            scrollY: true,
            stickBottom: selected.state === "running",
            gap: 2,
          },
          content,
        ),
      ],
    )
  }

  function buildPanel(view, props, key) {
    const now = env.System.Now()
    const rows = env.store.commandsFor(key)
    const status = env.store.historyStatus(key)
    const allRows = [...rows.running, ...rows.finished]
    const selected = allRows.find((row) => row.key === rows.selectedKey)
    const children = [
      ui.col({ key: "commands-header", gap: 2 }, [
        ui.text(labels.panelTitle, { key: "title", size: 14, weight: "semibold", color: "text-strong" }),
        ui.text(summaryText(rows.running.length, rows.finished.length), {
          key: "summary",
          size: 12,
          color: "text-muted",
        }),
      ]),
    ]

    const firstLoad = buildFirstLoadStatus(view, key, status)
    if (firstLoad) children.push(firstLoad)

    if (allRows.length > 0) {
      children.push(buildList(view, key, rows, status, now, props.height || 400))
    } else if (status.loaded) {
      children.push(emptyState())
    }

    if (selected) children.push(buildOutput(view, selected, now))

    return ui.col(
      { key: "commands-root", w: "full", h: "full", gap: 8, pad: 12, fill: "bg-base" },
      children,
    )
  }

  let observedKey = null

  function render(view, props) {
    const ref = env.sessionRef(props.sessionId)
    if (!ref) {
      return view.Memo("commands-panel", "missing:" + props.sessionId, () => emptyBox(labels.sessionUnavailable))
    }
    const key = sessionKeyOf(ref.server, ref.sessionID)
    if (observedKey && observedKey !== key) env.store.unobservePanel(observedKey)
    observedKey = key
    env.store.observePanel(key)
    void env.store.ensureHistory(key)
    return view.Memo(
      `commands-panel-${key}`,
      `${env.changed.Version()}:${props.width}:${props.height}:${props.active ? 1 : 0}`,
      () => buildPanel(view, props, key),
    )
  }

  function onClose() {
    const key = observedKey
    observedKey = null
    if (key) env.store.unobservePanel(key)
  }

  return { render, onClose }
}

module.exports = { createPanel }
