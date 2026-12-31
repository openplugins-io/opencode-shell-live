# Changelog

## 0.1.0 — 2026-12-31

### Added

- Commands side tab: per-session list of running and finished shell commands with live elapsed, full output, history from older messages, `Load older commands` paging, and Copy.
- Floating overlay pinned bottom-right: appears after a command has run for 1.5 s, streams output in a fixed-height scroll area, collapses to a success chip that hides after 6 s or a failure chip that stays until dismissed, with Open Commands and Dismiss buttons.
- Live tracking from `session.tool` events with output polling from `GET /api/shell/{id}/output` and detached background-shell completion from `GET /api/shell/{id}`.
- GUI-only plugin (`shell-live`, contract 1.22) with no capabilities and no network access beyond the local/active OpenCode server.
