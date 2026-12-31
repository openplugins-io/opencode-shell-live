// Floating live overlay: appears for commands running at least OVERLAY_DELAY_MS,
// streams their output, and collapses to a result chip.

const ui = require("@opencode/ui")
const { labels, constants, moreRunningText } = require("./copy")
const {
  sessionKeyOf,
  liveElapsed,
  formatElapsed,
  liveResultText,
  rowOutputForDisplay,
  isSuccess,
} = require("./state")

const MUTED_SMALL = Object.freeze({ size: 11, color: "text-muted" })

function createOverlay(env) {
  function openPanel(key, sessionId, entry) {
    env.store.select(key, entry.key)
    env.Layout.OpenPanel("commands", { sessionId })
  }

  /** @returns {{ name: any, color: any }} */
  function resultIcon(entry) {
    if (entry.status === "exited" && entry.exit === 0) return { name: "circle-check", color: "status-success" }
    if (entry.status === "timeout") return { name: "clock", color: "status-warning" }
    if (entry.status === "killed") return { name: "circle-ban-sign", color: "text-muted" }
    if (entry.status === "exited") return { name: "circle-x", color: "status-danger" }
    return { name: "circle-x", color: "text-muted" }
  }

  function actionButtons(view, key, sessionId, entry) {
    return [
      ui.button({
        key: "overlay-open",
        icon: "expand",
        variant: "ghost",
        size: "small",
        label: labels.openPanel,
        help: labels.openPanel,
        onPress: view.Handler(() => openPanel(key, sessionId, entry)),
      }),
      ui.button({
        key: "overlay-dismiss",
        icon: "xmark-small",
        variant: "ghost",
        size: "small",
        label: labels.dismiss,
        help: labels.dismiss,
        onPress: view.Handler(() => env.store.dismiss(key, entry.key)),
      }),
    ]
  }

  function commandText(view, key, sessionId, entry, props) {
    return ui.text(entry.command, {
      key: "overlay-command",
      mono: true,
      size: 12,
      weight: "semibold",
      color: "text-strong",
      truncate: true,
      grow: 1,
      cursor: "pointer",
      onPress: view.Handler(() => openPanel(key, sessionId, entry)),
      ...props,
    })
  }

  function buildRunning(view, key, sessionId, state, bodyMax, cardWidth) {
    const entry = state.entry
    const now = env.System.Now()
    const display = rowOutputForDisplay(entry)
    const header = [
      ui.icon("clock", { key: "overlay-glyph", spin: !view.reducedMotion, size: 12, color: "text-muted" }),
      commandText(view, key, sessionId, entry),
    ]
    if (state.runningCount > 1) {
      header.push(
        ui.text(moreRunningText(state.runningCount - 1), {
          key: "overlay-more",
          size: 11,
          color: "text-muted",
        }),
      )
    }
    header.push(
      ui.text(formatElapsed(liveElapsed(entry, now)), {
        key: "overlay-elapsed",
        mono: true,
        size: 12,
        color: "text-muted",
      }),
    )
    header.push(...actionButtons(view, key, sessionId, entry))

    const children = [ui.row({ key: "overlay-head", w: "full", gap: 6, align: "center" }, header)]

    const body = []
    if (entry.output === "") {
      body.push(
        ui.text(labels.waitingOutput, {
          key: "overlay-waiting",
          w: "full",
          mono: true,
          size: 11,
          lineHeight: 16,
          color: "text-muted",
          wrap: true,
        }),
      )
    } else {
      if (display.hiddenEarlier) {
        body.push(ui.text(labels.earlierHidden, { key: "overlay-earlier", w: "full", ...MUTED_SMALL }))
      }
      body.push(
        ui.text(display.text, {
          key: "overlay-output",
          w: "full",
          mono: true,
          size: 11,
          lineHeight: 16,
          color: "text-base",
          wrap: true,
          selectable: true,
        }),
      )
    }
    // Fixed body height keeps the card (and its header buttons) still while lines
    // stream in: the card is pinned to the bottom, so a content-sized body would
    // make the header climb a line every time output arrives.
    children.push(
      ui.col(
        { key: "overlay-body", w: "full", h: bodyMax, scrollY: true, stickBottom: true, gap: 2 },
        body,
      ),
    )

    return ui.col(
      {
        key: "overlay-card",
        pin: { right: 20, bottom: 20 },
        w: cardWidth,
        gap: 6,
        pad: 10,
        radius: 12,
        fill: "surface-1",
        border: "border-weak",
        borderWidth: 1,
        shadow: "floating",
        clip: true,
      },
      children,
    )
  }

  function buildResult(view, key, sessionId, state, cardWidth) {
    const entry = state.entry
    const icon = resultIcon(entry)
    return ui.box(
      {
        key: "overlay-card",
        pin: { right: 20, bottom: 20 },
        w: cardWidth,
        gap: 6,
        pad: 10,
        radius: 12,
        fill: "surface-1",
        border: "border-weak",
        borderWidth: 1,
        shadow: "floating",
        clip: true,
      },
      [
        ui.row({ key: "overlay-row", w: "full", gap: 6, align: "center" }, [
          ui.icon(icon.name, { key: "overlay-glyph", size: 12, color: icon.color }),
          commandText(view, key, sessionId, entry),
          ui.text(liveResultText(entry), {
            key: "overlay-result",
            mono: true,
            size: 12,
            color: isSuccess(entry) ? "text-muted" : "status-danger",
          }),
          ...actionButtons(view, key, sessionId, entry),
        ]),
      ],
    )
  }

  function render(view, props) {
    let sessionId = props && typeof props.sessionId === "string" ? props.sessionId : ""
    if (!sessionId) {
      try {
        const routed = env.Sessions.Routed()
        sessionId = routed && routed.id ? routed.id : ""
      } catch {
        sessionId = ""
      }
    }
    if (!sessionId) return null
    const ref = env.sessionRef(sessionId)
    // Slot props carry the window's server key ("sidecar"); session records and
    // server events use the session's own serverId ("local"), so prefer the ref.
    const server = (ref && ref.server) || (props && props.server) || ""
    if (!server) return null
    const key = sessionKeyOf(server, sessionId)
    const state = env.store.overlayFor(key)
    if (!state) return null

    const width = typeof props.width === "number" && props.width > 0 ? props.width : 0
    if (width > 0 && width < 360) return null
    const cardWidth = width > 0 ? Math.min(420, width - 40) : 420
    const height = typeof props.height === "number" && props.height > 0 ? props.height : 0
    const bodyMax =
      height > 0
        ? Math.min(constants.OVERLAY_OUTPUT_MAX_H, Math.max(60, Math.floor(height * 0.3)))
        : constants.OVERLAY_OUTPUT_MAX_H

    return view.Memo(
      "shell-live-overlay",
      `${env.changed.Version()}:${cardWidth}:${bodyMax}:${(props && props.server) || ""}`,
      () => {
        return state.mode === "running"
          ? buildRunning(view, key, sessionId, state, bodyMax, cardWidth)
          : buildResult(view, key, sessionId, state, cardWidth)
      },
    )
  }

  return { render }
}

module.exports = { createOverlay }
