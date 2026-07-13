"use strict";

// src/tmux-send.js — Reply into a tracked agent session that runs inside tmux
// (macOS / Linux), the cross-platform counterpart to terminal-inject.js
// (Windows console hosts). Same fact base as focus.js's tmux pane focus: the
// session's pidChain contains the tmux server PID, and the chain entry just
// before it is the pane's shell — `tmux list-panes -a` maps that pane PID to a
// pane id we can `send-keys` to. Text goes through `send-keys -l` (literal, no
// key-name interpretation), then a separate Enter key event submits it.

const { execFile: execFileDefault } = require("child_process");
const fsDefault = require("fs");

// eslint-disable-next-line no-control-regex
const CONTROL_CHARS = /[\x00-\x1f\x7f]/g;

const TMUX_BIN_CANDIDATES = [
  "/opt/homebrew/bin/tmux",
  "/usr/local/bin/tmux",
  "/usr/bin/tmux",
  "/bin/tmux",
];

// Same single-line contract as terminal-inject.sanitizeLine: agents treat
// Enter as submit, so newlines collapse to spaces and control chars drop.
function sanitizeLine(text, maxLen = 8000) {
  let s = String(text == null ? "" : text);
  s = s.replace(/\r\n?|\n/g, " ");
  s = s.replace(CONTROL_CHARS, "");
  if (s.length > maxLen) s = s.slice(0, maxLen);
  return s;
}

function buildTmuxSocketArgs(tmuxSocket) {
  const socket = typeof tmuxSocket === "string" ? tmuxSocket.trim() : "";
  if (!socket) return [];
  if (socket.startsWith("/")) return ["-S", socket];
  return socket !== "default" ? ["-L", socket] : [];
}

// The pane shell is the chain entry immediately before a tmux server PID
// (mirrors focus.js's scheduleTmuxPaneFocus). Pure.
function panePidCandidates(pidChain, tmuxPids) {
  const out = [];
  const chain = (Array.isArray(pidChain) ? pidChain : [])
    .map((p) => Number(p))
    .filter((p) => Number.isFinite(p) && p > 0);
  for (let i = 1; i < chain.length; i++) {
    if (tmuxPids.has(chain[i]) && !tmuxPids.has(chain[i - 1])) out.push(chain[i - 1]);
  }
  return out;
}

function parseTmuxPidsFromPs(stdout) {
  const tmuxPids = new Set();
  for (const line of String(stdout || "").trim().split("\n")) {
    const parts = line.trim().split(/\s+/);
    if (parts.length < 2) continue;
    const comm = parts[parts.length - 1].split("/").pop().toLowerCase();
    if (comm === "tmux") tmuxPids.add(parseInt(parts[0], 10));
  }
  return tmuxPids;
}

function parsePaneId(listPanesOut, panePids) {
  for (const line of String(listPanesOut || "").trim().split("\n")) {
    const parts = line.trim().split(/\s+/);
    if (parts.length < 2) continue;
    const pid = parseInt(parts[0], 10);
    if (panePids.includes(pid)) return parts[1];
  }
  return null;
}

module.exports = function initTmuxSend(ctx = {}) {
  const execFile = ctx.execFileImpl || execFileDefault;
  const fs = ctx.fsImpl || fsDefault;
  const logError = typeof ctx.logError === "function" ? ctx.logError : null;
  let resolvedBin = null;

  function run(cmd, args, timeout = 800) {
    return new Promise((resolve) => {
      try {
        execFile(cmd, args, { encoding: "utf8", timeout }, (err, stdout) => {
          resolve({ err: err || null, stdout: stdout || "" });
        });
      } catch (err) {
        resolve({ err, stdout: "" });
      }
    });
  }

  function resolveTmuxBin() {
    if (resolvedBin !== null) return resolvedBin;
    if (process.platform === "win32") { resolvedBin = ""; return ""; }
    for (const candidate of TMUX_BIN_CANDIDATES) {
      try { if (fs.statSync(candidate).isFile()) { resolvedBin = candidate; return candidate; } } catch {}
    }
    resolvedBin = "";
    return "";
  }

  // Resolve the pane id for a session's pid chain, or a status string.
  async function resolvePane({ pidChain, tmuxSocket }) {
    const bin = resolveTmuxBin();
    if (!bin) return { ok: false, status: "no-tmux" };
    const chain = (Array.isArray(pidChain) ? pidChain : [])
      .map((p) => Number(p))
      .filter((p) => Number.isFinite(p) && p > 0);
    if (chain.length < 2) return { ok: false, status: "no-pid-chain" };

    const ps = await run("ps", ["-o", "pid=,comm=", "-p", chain.slice(0, 8).join(",")]);
    if (ps.err) return { ok: false, status: "ps-failed" };
    const tmuxPids = parseTmuxPidsFromPs(ps.stdout);
    if (!tmuxPids.size) return { ok: false, status: "not-tmux" };
    const panePids = panePidCandidates(chain, tmuxPids);
    if (!panePids.length) return { ok: false, status: "no-tmux-pane" };

    const socketArgs = buildTmuxSocketArgs(tmuxSocket);
    const panes = await run(bin, [...socketArgs, "list-panes", "-a", "-F", "#{pane_pid} #{pane_id}"]);
    if (panes.err) return { ok: false, status: "list-panes-failed" };
    const paneId = parsePaneId(panes.stdout, panePids);
    if (!paneId) return { ok: false, status: "no-tmux-pane" };
    return { ok: true, bin, socketArgs, paneId };
  }

  return {
    // tmux reply is available on this machine (binary present, non-Windows).
    isAvailable() {
      return Boolean(resolveTmuxBin());
    },

    // Type a line into the session's tmux pane. Returns a result object with
    // .status for UX branching, mirroring terminal-inject.inject().
    async send({ pidChain, tmuxSocket, text, submit = true, maxLen } = {}) {
      const line = sanitizeLine(text, maxLen);
      if (!line.trim()) return { ok: false, status: "empty" };
      const pane = await resolvePane({ pidChain, tmuxSocket });
      if (!pane.ok) {
        if (logError) logError(`tmux send failed status=${pane.status}`);
        return pane;
      }
      const literal = await run(pane.bin, [...pane.socketArgs, "send-keys", "-t", pane.paneId, "-l", line]);
      if (literal.err) return { ok: false, status: "send-failed" };
      if (submit) {
        const enter = await run(pane.bin, [...pane.socketArgs, "send-keys", "-t", pane.paneId, "Enter"]);
        if (enter.err) return { ok: false, status: "send-failed" };
      }
      return { ok: true, status: "sent", paneId: pane.paneId };
    },
  };
};

// Exposed for unit tests without spawning real processes.
module.exports.__test = {
  sanitizeLine,
  buildTmuxSocketArgs,
  panePidCandidates,
  parseTmuxPidsFromPs,
  parsePaneId,
};
