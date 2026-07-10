// src/terminal-inject.js — Send a line of text into a tracked agent session's
// console by PID, as if the user typed it in that terminal.
//
// This is the write-side counterpart to focus.js: focus.js *shows* the terminal
// a session runs in; this *types into* it. Both rely on the same fact — Clawd
// records each session's process PID (source_pid) via hooks — and both reach the
// console through AttachConsole. Where focus.js only needs the console window
// handle, injection needs the console INPUT buffer, so it writes key-down/key-up
// records with WriteConsoleInputW. That API takes UTF-16 code units directly, so
// it is independent of the console's active code page on the write side.
//
// Scope (Windows console hosts only): Windows Terminal / conhost / cmd running
// a console-mode agent (Claude Code, Codex, …). VS Code integrated terminals and
// WSL do not expose an attachable Win32 console for the agent process; callers
// must detect those and fall back (focus + manual, or resume). This module
// reports `unsupported`/`no-console` rather than guessing.

"use strict";

const isWin = process.platform === "win32";

const STD_INPUT_HANDLE = -10;
const KEY_EVENT = 0x0001;
const VK_RETURN = 0x0d;
const CR = 0x0d;
const INVALID_HANDLE_VALUE = -1;
// eslint-disable-next-line no-control-regex
const CONTROL_CHARS = /[\x00-\x1f\x7f]/g;

// A console can only be attached to one process at a time, and AttachConsole
// fails if the caller already has a console. Serialize every injection so two
// concurrent calls can't interleave attach/detach on the shared main process.
let injectChain = Promise.resolve();

let koffiBinding = null;
let bindErrorLogged = false;

function loadBinding(logError) {
  if (koffiBinding) return koffiBinding;
  if (!isWin) return null;
  let koffi;
  try {
    koffi = require("koffi");
  } catch (err) {
    if (logError && !bindErrorLogged) { bindErrorLogged = true; logError(`koffi load failed: ${err && err.message}`); }
    return null;
  }
  try {
    const k32 = koffi.load("kernel32.dll");
    const KEY_EVENT_RECORD = koffi.struct("CLAWD_KEY_EVENT_RECORD", {
      bKeyDown: "int32",
      wRepeatCount: "uint16",
      wVirtualKeyCode: "uint16",
      wVirtualScanCode: "uint16",
      UnicodeChar: "uint16",
      dwControlKeyState: "uint32",
    });
    const INPUT_RECORD = koffi.struct("CLAWD_INPUT_RECORD", {
      EventType: "uint16",
      _pad: "uint16",
      Event: KEY_EVENT_RECORD,
    });
    koffiBinding = {
      INPUT_RECORD,
      AttachConsole: k32.func("int __stdcall AttachConsole(uint32 dwProcessId)"),
      FreeConsole: k32.func("int __stdcall FreeConsole()"),
      GetStdHandle: k32.func("intptr __stdcall GetStdHandle(int32 nStdHandle)"),
      GetLastError: k32.func("uint32 __stdcall GetLastError()"),
      WriteConsoleInputW: k32.func(
        "int __stdcall WriteConsoleInputW(intptr hConsoleInput, CLAWD_INPUT_RECORD *lpBuffer, uint32 nLength, _Out_ uint32 *lpNumberOfEventsWritten)"
      ),
    };
    return koffiBinding;
  } catch (err) {
    if (logError && !bindErrorLogged) { bindErrorLogged = true; logError(`koffi bind failed: ${err && err.message}`); }
    return null;
  }
}

function normalizePid(value) {
  const n = Number(value);
  return Number.isFinite(n) && n > 0 ? Math.floor(n) : null;
}

// Sanitize into a single line: drop control chars that would fire unintended
// console shortcuts (Ctrl-C = 0x03, etc.), collapse newlines to spaces (the
// Enter is appended once by the caller), and cap length so a runaway payload
// can't flood the input buffer.
function sanitizeLine(text, maxLen = 8000) {
  let s = String(text == null ? "" : text);
  s = s.replace(/\r\n?|\n/g, " ");
  s = s.replace(CONTROL_CHARS, "");
  if (s.length > maxLen) s = s.slice(0, maxLen);
  return s;
}

// Build key-down + key-up INPUT_RECORDs for one UTF-16 code unit. Injecting a
// code unit (not a code point) is correct: WriteConsoleInputW's buffer is a
// UTF-16 stream, so a surrogate pair is simply two consecutive records.
function keyRecords(codeUnit, virtualKey) {
  const make = (down) => ({
    EventType: KEY_EVENT,
    _pad: 0,
    Event: {
      bKeyDown: down ? 1 : 0,
      wRepeatCount: 1,
      wVirtualKeyCode: virtualKey || 0,
      wVirtualScanCode: 0,
      UnicodeChar: codeUnit,
      dwControlKeyState: 0,
    },
  });
  return [make(true), make(false)];
}

function buildRecords(line, { submit }) {
  const records = [];
  for (let i = 0; i < line.length; i++) records.push(...keyRecords(line.charCodeAt(i), 0));
  if (submit) records.push(...keyRecords(CR, VK_RETURN));
  return records;
}

// Attach to `pid`'s console, write the records, detach. Returns a result object
// rather than throwing so the caller can branch on `.status` for UX. The
// caller's own console (if any) is detached during the attach window and NOT
// restored — the Electron main process is not a console app, so it has none.
function writeToConsole(binding, pid, records) {
  // A stale attach from a crashed prior call would make AttachConsole fail with
  // ERROR_ACCESS_DENIED (5). Detach first defensively; ignore its result.
  binding.FreeConsole();
  if (!binding.AttachConsole(pid)) {
    const code = binding.GetLastError();
    // 5 = ACCESS_DENIED (already attached elsewhere), 6 = INVALID_HANDLE,
    // 87 = INVALID_PARAMETER (pid has no console — e.g. GUI/WSL host).
    return { ok: false, status: code === 87 ? "no-console" : "attach-failed", errorCode: code };
  }
  try {
    const handle = binding.GetStdHandle(STD_INPUT_HANDLE);
    if (handle === 0 || handle === INVALID_HANDLE_VALUE) {
      return { ok: false, status: "no-input-handle", errorCode: binding.GetLastError() };
    }
    const written = [0];
    if (!binding.WriteConsoleInputW(handle, records, records.length, written)) {
      return { ok: false, status: "write-failed", errorCode: binding.GetLastError() };
    }
    return { ok: true, status: "sent", written: written[0], expected: records.length };
  } finally {
    binding.FreeConsole();
  }
}

module.exports = function initTerminalInject(ctx = {}) {
  const logError = typeof ctx.logError === "function" ? ctx.logError : null;

  // Resolve the PIDs whose console we should try, nearest first. A console-mode
  // agent (claude.exe/node.exe) shares its parent terminal's console, so the
  // agent PID itself is attachable. If it has exited (turn ended, new REPL child
  // spawned) the caller can pass a pidChain to fall back through. Pure.
  function resolveCandidatePids(request) {
    const out = [];
    const push = (p) => { const n = normalizePid(p); if (n && !out.includes(n)) out.push(n); };
    push(request.sourcePid ?? request.source_pid ?? request.pid);
    const chain = request.pidChain || request.pid_chain;
    if (Array.isArray(chain)) chain.forEach(push);
    return out;
  }

  function injectNow(request) {
    if (!isWin) return { ok: false, status: "unsupported-platform" };
    const binding = loadBinding(logError);
    if (!binding) return { ok: false, status: "binding-unavailable" };

    const candidates = resolveCandidatePids(request || {});
    if (!candidates.length) return { ok: false, status: "no-pid" };

    const line = sanitizeLine(request.text, request.maxLen);
    if (!line) return { ok: false, status: "empty" };
    const submit = request.submit !== false; // default: press Enter
    const records = buildRecords(line, { submit });

    let last = { ok: false, status: "no-pid" };
    for (const pid of candidates) {
      last = writeToConsole(binding, pid, records);
      if (last.ok) { last.pid = pid; break; }
      // Only keep trying the chain when the failure means "this PID has no
      // console" — an actual write failure on an attached console won't get
      // better on the next candidate.
      if (last.status !== "no-console" && last.status !== "attach-failed") break;
    }
    if (logError && !last.ok) {
      logError(`inject failed status=${last.status} code=${last.errorCode ?? "-"} pids=[${candidates.join(">")}]`);
    }
    return last;
  }

  return {
    // Queue an injection; resolves with the result object. Serialized so
    // concurrent calls don't corrupt the shared attach state.
    inject(request) {
      const run = () => {
        try { return injectNow(request); }
        catch (err) {
          if (logError) logError(`inject threw: ${err && err.message}`);
          return { ok: false, status: "threw", message: err && err.message };
        }
      };
      const result = injectChain.then(run);
      // Keep the chain alive regardless of individual outcomes.
      injectChain = result.then(() => {}, () => {});
      return result;
    },
    // Whether injection is even possible in this environment (Windows + koffi).
    isSupported() {
      return isWin && Boolean(loadBinding(logError));
    },
  };
};

// Exposed for unit tests without standing up the Electron context.
module.exports.__test = { sanitizeLine, keyRecords, buildRecords, normalizePid };
