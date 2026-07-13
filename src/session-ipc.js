"use strict";

function requiredDependency(value, name) {
  if (!value) throw new Error(`registerSessionIpc requires ${name}`);
  return value;
}

function registerSessionIpc(options = {}) {
  const ipcMain = requiredDependency(options.ipcMain, "ipcMain");
  const getSessionSnapshot = requiredDependency(options.getSessionSnapshot, "getSessionSnapshot");
  const getI18n = requiredDependency(options.getI18n, "getI18n");
  const focusSession = requiredDependency(options.focusSession, "focusSession");
  const hideSession = requiredDependency(options.hideSession, "hideSession");
  const setSessionAlias = requiredDependency(options.setSessionAlias, "setSessionAlias");
  const showDashboard = requiredDependency(options.showDashboard, "showDashboard");
  const setSessionHudPinned = requiredDependency(options.setSessionHudPinned, "setSessionHudPinned");
  const ackSessionCompletion = requiredDependency(options.ackSessionCompletion, "ackSessionCompletion");
  // Optional (win console injection / tmux send-keys); disabled stub elsewhere.
  const sendToSession = typeof options.sendToSession === "function" ? options.sendToSession : null;
  const isInjectSupported = typeof options.isInjectSupported === "function" ? options.isInjectSupported : () => false;
  const getSessionTranscript = typeof options.getSessionTranscript === "function" ? options.getSessionTranscript : null;
  const decideApproval = typeof options.decideApproval === "function" ? options.decideApproval : null;
  const openExternal = typeof options.openExternal === "function" ? options.openExternal : null;
  const disposers = [];

  function handle(channel, listener) {
    ipcMain.handle(channel, listener);
    disposers.push(() => ipcMain.removeHandler(channel));
  }

  function on(channel, listener) {
    ipcMain.on(channel, listener);
    disposers.push(() => ipcMain.removeListener(channel, listener));
  }

  handle("dashboard:get-snapshot", () => getSessionSnapshot());
  handle("dashboard:get-i18n", () => getI18n());
  on("dashboard:focus-session", (_event, sessionId) =>
    focusSession(sessionId, { requestSource: "dashboard" })
  );
  handle("dashboard:hide-session", (_event, sessionId) => hideSession(sessionId));
  handle("dashboard:set-session-alias", (_event, payload) => setSessionAlias(payload));

  // Send a line of text into a session's terminal (typed as the user). Returns
  // the inject module's result so the dashboard can show sent / why-not.
  handle("dashboard:inject-supported", () => {
    try {
      const caps = isInjectSupported();
      // Back-compat: a boolean-returning provider still works.
      if (typeof caps === "boolean") return { supported: caps, requiresTmux: false };
      return {
        supported: !!(caps && caps.supported),
        requiresTmux: !!(caps && caps.requiresTmux),
      };
    } catch {
      return { supported: false, requiresTmux: false };
    }
  });
  handle("dashboard:send-to-session", async (_event, payload) => {
    const sessionId = payload && typeof payload.sessionId === "string" ? payload.sessionId : "";
    const text = payload && typeof payload.text === "string" ? payload.text : "";
    if (!sessionId) return { ok: false, status: "no-session" };
    if (!text.trim()) return { ok: false, status: "empty" };
    if (!sendToSession) return { ok: false, status: "unsupported" };
    try {
      return await sendToSession(sessionId, text);
    } catch (err) {
      return { ok: false, status: "threw", message: err && err.message };
    }
  });

  // Conversation detail: transcript tail for a session (path stays in main).
  handle("dashboard:get-transcript", (_event, sessionId) => {
    if (typeof sessionId !== "string" || !sessionId) return { ok: false, status: "no-session" };
    if (!getSessionTranscript) return { ok: false, status: "unsupported" };
    try {
      return getSessionTranscript(sessionId);
    } catch (err) {
      return { ok: false, status: "threw", message: err && err.message };
    }
  });

  // Decide a dashboard-surfaced approval (permission/elicitation/plan). The
  // decision follows the shared remote-approval contract.
  handle("dashboard:decide-approval", (_event, payload) => {
    const approvalId = payload && typeof payload.approvalId === "string" ? payload.approvalId : "";
    if (!approvalId) return { ok: false, status: "no-approval" };
    if (!decideApproval) return { ok: false, status: "unsupported" };
    try {
      return decideApproval(approvalId, payload.decision);
    } catch (err) {
      return { ok: false, status: "threw", message: err && err.message };
    }
  });

  // Markdown links in the conversation pane: only http(s) leaves the app,
  // and only via the system browser.
  on("dashboard:open-external", (_event, url) => {
    const target = String(url || "");
    if (!/^https?:\/\//i.test(target)) return;
    if (openExternal) {
      try { openExternal(target); } catch {}
    }
  });

  handle("session-hud:get-i18n", () => getI18n());
  on("session-hud:focus-session", (_event, sessionId) =>
    focusSession(sessionId, { requestSource: "hud" })
  );
  on("session-hud:open-dashboard", () => showDashboard({ source: "hud" }));
  on("session-hud:set-pinned", (_event, value) => setSessionHudPinned(!!value));

  on("settings:open-dashboard", () => showDashboard({ source: "settings" }));
  on("show-dashboard", () => showDashboard());

  // Both HUD and Dashboard call into this — invoke/handle (not send) so the
  // click handlers can re-enable the Mark-read button if the ack failed.
  handle("session:ack-completion", (_event, sessionId) => {
    if (typeof sessionId !== "string" || !sessionId) {
      return { status: "error", message: "session:ack-completion requires a sessionId string" };
    }
    try {
      const acked = ackSessionCompletion(sessionId);
      if (!acked) return { status: "noop", reason: "not-pending-or-missing" };
      return { status: "ok" };
    } catch (err) {
      return { status: "error", message: err && err.message };
    }
  });

  return {
    dispose() {
      while (disposers.length) {
        const dispose = disposers.pop();
        dispose();
      }
    },
  };
}

module.exports = {
  registerSessionIpc,
};
