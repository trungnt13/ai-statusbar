# Changelog

## 0.1.0 — Initial release

- Adds selected-word, Git change, instruction-file, and active-agent metrics to the VS Code status bar.
- Coalesces dirty Git refreshes, limits repository workers, cancels work while unfocused, and bounds command output.
- Supports configurable Git and agent refresh frequencies through `aiStatusbar.gitUpdateIntervalMs` and `aiStatusbar.agentUpdateIntervalMs`.
- Preserves the last successful values when a refresh fails and explains trust, workspace, and platform limits.
