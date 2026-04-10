# Codex Voice VS Code Extension

Local VS Code extension that captures microphone input with the installed `hns`
package and inserts the transcript into the active integrated terminal without
sending it.

## Install locally

1. Copy this folder into `~/.vscode/extensions/local.codex-voice-vscode-0.0.1`.
2. Reload VS Code.
3. Bind `ctrl+m` to `codexVoice.captureToTerminal` when `terminalFocus`.

## Notes

- This extension expects the `hns` package to stay installed at:
  `/home/positron/.local/share/uv/tools/hns/bin/python`
- The helper script uses silence detection instead of the stock `hns` CLI
  `input()` stop behavior.
