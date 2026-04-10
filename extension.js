"use strict";

const cp = require("node:child_process");
const fs = require("node:fs");
const path = require("node:path");
const os = require("node:os");
const vscode = require("vscode");

let activeCapture = null;
let outputChannel = null;
let statusBarItem = null;
let stopStatusBarItem = null;

function activate(context) {
  outputChannel = vscode.window.createOutputChannel("Codex Voice");
  statusBarItem = vscode.window.createStatusBarItem(vscode.StatusBarAlignment.Right, 1000);
  statusBarItem.name = "Codex Voice";
  stopStatusBarItem = vscode.window.createStatusBarItem(vscode.StatusBarAlignment.Right, 1001);
  stopStatusBarItem.name = "Codex Voice Stop";
  stopStatusBarItem.text = "$(debug-stop) Stop Voice";
  stopStatusBarItem.tooltip = "Stop recording and start transcription";
  stopStatusBarItem.command = "codexVoice.stopCapture";
  context.subscriptions.push(statusBarItem, stopStatusBarItem);

  const startDisposable = vscode.commands.registerCommand("codexVoice.captureToTerminal", async () => {
    if (activeCapture) {
      vscode.window.showWarningMessage("Codex Voice is already recording or transcribing.");
      return;
    }

    const terminal = vscode.window.activeTerminal;
    if (!terminal) {
      vscode.window.showErrorMessage("Codex Voice needs an active integrated terminal.");
      return;
    }

    const config = vscode.workspace.getConfiguration();
    const pythonPath = config.get("codexVoice.pythonPath", "");
    const configuredBridge = config.get("codexVoice.bridgeScript", "");
    const bridgeScript = configuredBridge || path.join(context.extensionPath, "voice_bridge.py");

    const args = [
      bridgeScript,
      "--silence-ms",
      String(config.get("codexVoice.silenceMs", 700)),
      "--max-duration-ms",
      String(config.get("codexVoice.maxDurationMs", 30000)),
      "--min-speech-ms",
      String(config.get("codexVoice.minSpeechMs", 250)),
      "--rms-threshold",
      String(config.get("codexVoice.rmsThreshold", 0.015))
    ];

    const language = (config.get("codexVoice.language", "") || "").trim();
    const model = (config.get("codexVoice.model", "") || "").trim();
    if (language) {
      args.push("--language", language);
    }
    if (model) {
      args.push("--model", model);
    }

    const stopFile = path.join(os.tmpdir(), `codex-voice-stop-${process.pid}-${Date.now()}`);
    args.push("--stop-file", stopFile);

    outputChannel.clear();
    outputChannel.appendLine(`Launching bridge: ${pythonPath} ${args.join(" ")}`);

    const session = {
      promise: null,
      requestStop: null
    };
    activeCapture = session;

    session.promise = new Promise((resolve) => {
      let phase = "starting";
      const startedAt = Date.now();
      const spinnerFrames = ["$(sync~spin)", "$(loading~spin)", "$(gear~spin)"];
      let spinnerIndex = 0;
      const refreshStatus = () => {
        const seconds = Math.floor((Date.now() - startedAt) / 1000);
        const minutes = String(Math.floor(seconds / 60)).padStart(2, "0");
        const remainder = String(seconds % 60).padStart(2, "0");
        const phaseLabel =
          phase === "listening" ? "Listening" :
          phase === "transcribing" ? "Transcribing" :
          phase === "finishing" ? "Inserting" :
          "Starting";
        statusBarItem.text = `${spinnerFrames[spinnerIndex % spinnerFrames.length]} Codex Voice: ${phaseLabel} ${minutes}:${remainder}`;
        statusBarItem.tooltip = "Voice capture for the active terminal";
        if (phase === "listening") {
          statusBarItem.backgroundColor = new vscode.ThemeColor("statusBarItem.errorBackground");
          statusBarItem.color = new vscode.ThemeColor("statusBarItem.errorForeground");
          stopStatusBarItem.backgroundColor = new vscode.ThemeColor("statusBarItem.errorBackground");
          stopStatusBarItem.color = new vscode.ThemeColor("statusBarItem.errorForeground");
          stopStatusBarItem.show();
        } else {
          statusBarItem.backgroundColor = undefined;
          statusBarItem.color = undefined;
          stopStatusBarItem.hide();
          stopStatusBarItem.backgroundColor = undefined;
          stopStatusBarItem.color = undefined;
        }
        statusBarItem.show();
        spinnerIndex += 1;
      };
      refreshStatus();
      const statusTimer = setInterval(refreshStatus, 250);

      const finish = () => {
        clearInterval(statusTimer);
        statusBarItem.hide();
        stopStatusBarItem.hide();
        statusBarItem.backgroundColor = undefined;
        statusBarItem.color = undefined;
        activeCapture = null;
        try {
          fs.rmSync(stopFile, { force: true });
        } catch {}
        resolve();
      };

      const child = cp.spawn(pythonPath, args, {
        cwd: context.extensionPath,
        env: process.env
      });

      let stdout = "";
      let stderr = "";

      child.stdout.on("data", (chunk) => {
        stdout += chunk.toString("utf8");
      });

      child.stderr.on("data", (chunk) => {
        const text = chunk.toString("utf8");
        stderr += text;
        outputChannel.append(text);
        const lower = text.toLowerCase();
        if (lower.includes("listening")) {
          phase = "listening";
        } else if (lower.includes("transcribing")) {
          phase = "transcribing";
        }
      });

      child.on("error", (error) => {
        outputChannel.appendLine(`Failed to start bridge: ${error.message}`);
        outputChannel.show(true);
        vscode.window.showErrorMessage(`Codex Voice failed to start: ${error.message}`);
        finish();
      });

      child.on("close", (code) => {
        try {
          if (code !== 0) {
            const message = lastNonEmptyLine(stderr) || `Bridge exited with code ${code}`;
            outputChannel.show(true);
            vscode.window.showErrorMessage(`Codex Voice failed: ${message}`);
            return;
          }

          let transcript = stdout.trim();
          if (!transcript) {
            vscode.window.showWarningMessage("Codex Voice finished, but no speech was detected.");
            return;
          }

          if (config.get("codexVoice.normalizeNewlines", true)) {
            transcript = transcript.replace(/\s*\r?\n\s*/g, " ");
          }

          phase = "finishing";
          terminal.sendText(transcript, false);
          terminal.show(true);
          vscode.window.setStatusBarMessage("Codex Voice: transcript inserted", 3000);
        } finally {
          finish();
        }
      });

      session.requestStop = () => {
        if (phase !== "listening") {
          return false;
        }
        try {
          fs.writeFileSync(stopFile, "stop\n");
          phase = "transcribing";
          vscode.window.setStatusBarMessage("Codex Voice: stopping recording...", 1500);
          return true;
        } catch (error) {
          outputChannel.appendLine(`Failed to request stop: ${error.message}`);
          return false;
        }
      };
    });

    await session.promise;
  });

  const stopDisposable = vscode.commands.registerCommand("codexVoice.stopCapture", async () => {
    if (!activeCapture || typeof activeCapture.requestStop !== "function") {
      vscode.window.showWarningMessage("Codex Voice is not recording right now.");
      return;
    }
    if (!activeCapture.requestStop()) {
      vscode.window.showWarningMessage("Codex Voice can only be stopped manually while it is recording.");
    }
  });

  context.subscriptions.push(startDisposable, stopDisposable, outputChannel);
}

function deactivate() {}

function lastNonEmptyLine(value) {
  return value
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean)
    .at(-1);
}

module.exports = {
  activate,
  deactivate
};
