"use strict";

// Pet-chat window: frameless frosted panel near the pet hosting the 轻度对话
// UI (messages / thinking / tool cards / approval cards / status bar).
// Window lifecycle mirrors update-bubble.js; unlike bubbles it is focusable
// (it has a text input) and user-resizable, and once shown it is NOT
// repositioned while open — the user owns its placement.

const { BrowserWindow, Notification, app, dialog, screen, session } = require("electron");
const path = require("path");
const { keepOutOfTaskbar } = require("./taskbar");

const oauth = require("./pet-chat/oauth");
const { createPetChatTokenStore } = require("./pet-chat/token-store");
const { createAttachmentStash } = require("./pet-chat/attachment-stash");
const { createReminderService } = require("./pet-chat/reminders");
const appWindowCapture = require("./app-window-capture");
const { createChatHistory } = require("./pet-chat/history");
const { createChatController } = require("./pet-chat/controller");
const { DEFAULT_MODEL, MODELS, DEFAULT_EFFORT, REASONING_LEVELS } = require("./pet-chat/provider");

const isLinux = process.platform === "linux";
const isMac = process.platform === "darwin";
const isWin = process.platform === "win32";
const WIN_TOPMOST_LEVEL = "pop-up-menu";

const WIDTH = 380;
const HEIGHT = 520;
const MIN_WIDTH = 320;
const MIN_HEIGHT = 380;
const EDGE_MARGIN = 12;
const GAP = 10;

function requiredDependency(value, name) {
  if (!value) throw new Error(`initPetChat requires ${name}`);
  return value;
}

// §8.4: a reply arriving while the chat window is closed pops a speech bubble
// for short replies (no window) and auto-opens the window for long ones. Pure.
function isShortReply(text) {
  const t = String(text || "").trim();
  if (!t || t.length > 120) return false;
  const sentences = t.split(/[。！？!?\n]+/).filter((s) => s.trim()).length;
  return sentences <= 2;
}

// Custom-handle resize: the frameless transparent window gets no native
// resize border, so the renderer drags a grip (edge/corner) and streams
// pointer deltas; this computes the new bounds keeping the edge opposite the
// grip anchored, clamped to min/max. Pure for tests.
const RESIZE_EDGES = new Set(["n", "s", "e", "w", "ne", "nw", "se", "sw"]);
function computeResizedBounds({ base, edge, dx, dy, minWidth = MIN_WIDTH, minHeight = MIN_HEIGHT, maxWidth = Infinity, maxHeight = Infinity }) {
  let width = base.width;
  let height = base.height;
  if (edge.includes("e")) width = base.width + dx;
  if (edge.includes("w")) width = base.width - dx;
  if (edge.includes("s")) height = base.height + dy;
  if (edge.includes("n")) height = base.height - dy;
  width = Math.round(Math.max(minWidth, Math.min(maxWidth, width)));
  height = Math.round(Math.max(minHeight, Math.min(maxHeight, height)));
  const x = edge.includes("w") ? base.x + base.width - width : base.x;
  const y = edge.includes("n") ? base.y + base.height - height : base.y;
  return { x: Math.round(x), y: Math.round(y), width, height };
}

// ── in-window link preview guest policy (pure for tests) ──
// Clicked links open in a <webview> bottom sheet inside the chat window
// (Telegram-style in-app browser). The guest is fully locked down: web URLs
// only, and never any preload/node powers regardless of what the renderer
// asked for.
const LINK_PREVIEW_PARTITION = "persist:linkpreview"; // must match chat-renderer.js
// Web-agent tabs (ChatGPT / Kimi / Gemini / 元宝) each live in their own
// persistent partition so logins survive restarts. Must match chat-renderer.js.
const WEB_AGENT_PARTITIONS = ["chatgpt", "kimi", "gemini", "yuanbao"]
  .map((id) => `persist:webagent-${id}`);

function isWebUrl(url) {
  return /^https?:\/\//i.test(String(url || ""));
}

// Login providers reject UAs that look embedded (Google blocks the Electron
// token outright), and web-agent OAuth popups inherit the session UA — so the
// session must carry a clean one. Mirrors the renderer's CLEAN_UA.
function stripEmbedderTokens(ua) {
  return String(ua || "")
    .replace(/\s?Electron\/\S+/, "")
    .replace(/\s?clawd-on-desk\/\S+/, "");
}

// Mutates the guest webPreferences to the safe baseline; returns whether the
// attach may proceed at all (http/https srcs only).
function hardenWebviewPrefs(webPreferences, params) {
  if (webPreferences && typeof webPreferences === "object") {
    delete webPreferences.preload;
    delete webPreferences.preloadURL;
    webPreferences.nodeIntegration = false;
    webPreferences.nodeIntegrationInSubFrames = false;
    webPreferences.contextIsolation = true;
    webPreferences.sandbox = true;
  }
  return isWebUrl(params && params.src);
}

// Place beside the pet: prefer the roomier horizontal side, clamp into the
// work area. Pure for tests.
function computeChatWindowBounds({ petBounds, workArea, width, height, edgeMargin = EDGE_MARGIN, gap = GAP }) {
  const petCx = petBounds.x + petBounds.width / 2;
  const spaceRight = workArea.x + workArea.width - (petBounds.x + petBounds.width);
  const spaceLeft = petBounds.x - workArea.x;
  let x = spaceRight >= spaceLeft
    ? petBounds.x + petBounds.width + gap
    : petBounds.x - gap - width;
  let y = petBounds.y + petBounds.height - height;
  x = Math.max(workArea.x + edgeMargin, Math.min(x, workArea.x + workArea.width - width - edgeMargin));
  y = Math.max(workArea.y + edgeMargin, Math.min(y, workArea.y + workArea.height - height - edgeMargin));
  void petCx;
  return { x: Math.round(x), y: Math.round(y), width, height };
}

function registerPetChatIpc({ ipcMain, petChat }) {
  requiredDependency(ipcMain, "ipcMain");
  requiredDependency(petChat, "petChat");
  const disposers = [];
  function on(channel, listener) {
    ipcMain.on(channel, listener);
    disposers.push(() => ipcMain.removeListener(channel, listener));
  }
  function handle(channel, listener) {
    ipcMain.handle(channel, listener);
    disposers.push(() => ipcMain.removeHandler(channel));
  }
  on("pet-chat-init", (event) => petChat.handleInit(event));
  on("pet-chat-send", (event, text) => petChat.handleSend(event, text));
  on("pet-chat-stop", (event) => petChat.handleStop(event));
  on("pet-chat-approval", (event, payload) => petChat.handleApproval(event, payload));
  on("pet-chat-clear", (event) => petChat.handleClear(event));
  on("pet-chat-close", (event) => petChat.handleClose(event));
  on("pet-chat-open-external", (event, url) => petChat.handleOpenExternal(event, url));
  handle("pet-chat-pick-files", (event, kind) => petChat.handlePickFiles(event, kind));
  handle("pet-chat-check-path", (event, p) => petChat.handleCheckPath(event, p));
  handle("pet-chat-stash-file", (event, payload) => petChat.handleStashFile(event, payload));
  handle("pet-chat-list-app-windows", (event) => petChat.handleListAppWindows(event));
  handle("pet-chat-capture-app-window", (event, sourceId) => petChat.handleCaptureAppWindow(event, sourceId));
  handle("pet-chat-reminder-set", (event, payload) => petChat.handleSetReminder(event, payload));
  handle("pet-chat-reminder-cancel", (event, id) => petChat.handleCancelReminder(event, id));
  on("pet-chat-collapse-toggle", (event) => petChat.handleCollapseToggle(event));
  on("pet-chat-ghost", (event, on) => petChat.handleGhost(event, on));
  on("pet-chat-ghost-solid", (event, solid) => petChat.handleGhostSolid(event, solid));
  on("pet-chat-resize-start", (event, edge) => petChat.handleResizeStart(event, edge));
  on("pet-chat-resize-move", (event, payload) => petChat.handleResizeMove(event, payload));
  on("pet-chat-resize-end", (event) => petChat.handleResizeEnd(event));
  on("pet-chat-set-model", (event, model) => petChat.handleSetModel(event, model));
  on("pet-chat-set-effort", (event, effort) => petChat.handleSetEffort(event, effort));
  on("pet-chat-oauth-start", (event) => petChat.handleOauthStart(event));
  on("pet-chat-oauth-complete", (event, raw) => petChat.handleOauthComplete(event, raw));
  on("pet-chat-disconnect", (event) => petChat.handleDisconnect(event));
  return {
    dispose() {
      while (disposers.length) disposers.pop()();
    },
  };
}

module.exports = function initPetChat(ctx) {
  requiredDependency(ctx, "ctx");
  requiredDependency(ctx.userDataDir, "ctx.userDataDir");

  let chatWindow = null;
  let store = null;
  let history = null;
  let controller = null;
  let model = DEFAULT_MODEL;
  let effort = DEFAULT_EFFORT;
  let pendingVerifier = null;
  let savedSize = null; // last user-chosen window size (restored across restarts)
  let resizeSession = null; // { base, edge } while a grip drag is in flight
  let configLoaded = null; // resolves once the persisted config has been read
  // Hermes relay (optional): when the gateway is connected the pet chats
  // through Hermes; the direct Claude provider stays as the fallback brain.
  const relay = ctx.hermesRelay || null;
  const attachmentStash = createAttachmentStash({ dir: ctx.userDataDir });
  // Reminder cards in chat arm real, restart-surviving reminders; at fire
  // time the pet speaks them (speech bubble) plus an OS notification, so a
  // closed chat window doesn't swallow the alarm.
  const reminders = createReminderService({
    dir: ctx.userDataDir,
    onFire(reminder) {
      const text = `⏰ ${reminder.label}`;
      if (typeof ctx.showChatReplyBubble === "function") {
        try { ctx.showChatReplyBubble(text); } catch {}
      }
      try {
        if (Notification && Notification.isSupported()) {
          new Notification({ title: "Clawd", body: text }).show();
        }
      } catch {}
    },
  });

  // Drive the pet body animation off the chat turn lifecycle (strategies 2+3):
  // the pet "thinks" while a turn is in flight and gives a silent happy pulse
  // on each reply / completion. Fires for both the relay and direct paths.
  const petAnim = ctx.petChatAnim || null;
  function driveAnim(name) {
    if (!petAnim) return;
    try {
      if (name === "turn-start") petAnim.begin();
      else if (name === "relay-asst") petAnim.pulse();
      else if (name === "turn-done") petAnim.end({ celebrate: true });
      else if (name === "turn-error" || name === "turn-aborted") petAnim.end({ celebrate: false });
    } catch {}
  }

  function emitToWindow(name, payload) {
    driveAnim(name);
    if (!chatWindow || chatWindow.isDestroyed()) return;
    if (!chatWindow.webContents || chatWindow.webContents.isDestroyed()) return;
    chatWindow.webContents.send("pet-chat-event", { name, payload });
  }

  function relayConnected() {
    return Boolean(relay && relay.isConnected());
  }

  function isChatVisible() {
    return Boolean(chatWindow && !chatWindow.isDestroyed() && chatWindow.isVisible());
  }

  function handleReplyWhileHidden(text) {
    if (isChatVisible()) return;
    if (isShortReply(text) && typeof ctx.showChatReplyBubble === "function") {
      try { ctx.showChatReplyBubble(String(text || "")); } catch {}
    } else {
      openPetChat();
    }
  }

  if (relay) {
    relay.onUiEvent((name, payload) => {
      emitToWindow(name, payload);
      // Brain changed: refresh the full state so the badge, view and history
      // swap coherently (a full repaint is fine at connect/disconnect rate).
      if (name === "relay-status") sendState();
      if (name === "relay-asst") handleReplyWhileHidden(payload && payload.text);
    });
  }

  function ensureRuntime() {
    if (controller) return;
    store = createPetChatTokenStore({ dir: ctx.userDataDir });
    history = createChatHistory({ dir: ctx.userDataDir });
    const getAccessToken = oauth.createTokenAccessor({ store });
    controller = createChatController({
      history,
      getAccessToken,
      getModel: () => model,
      getEffort: () => effort,
      getPetState: () => (typeof ctx.getCurrentState === "function" ? ctx.getCurrentState() : ""),
      getSessionSnapshot: () => (typeof ctx.getSessionSnapshot === "function" ? ctx.getSessionSnapshot() : []),
      emit: emitToWindow,
    });
    configLoaded = store.getConfig().then((cfg) => {
      if (cfg && typeof cfg.model === "string" && cfg.model) model = cfg.model;
      if (cfg && typeof cfg.effort === "string" && REASONING_LEVELS.some((l) => l.id === cfg.effort)) {
        effort = cfg.effort;
      }
      const w = Number(cfg && cfg.winWidth);
      const h = Number(cfg && cfg.winHeight);
      if (w >= MIN_WIDTH && h >= MIN_HEIGHT) savedSize = { width: Math.round(w), height: Math.round(h) };
    }).catch(() => {});
  }

  async function sendState() {
    if (!chatWindow || chatWindow.isDestroyed()) return;
    ensureRuntime();
    let connected = false;
    try { connected = Boolean(await store.load()); } catch {}
    const brain = relayConnected() ? "hermes" : "direct";
    const payload = {
      connected,
      brain,
      model,
      models: MODELS,
      effort,
      reasoningLevels: REASONING_LEVELS.map((l) => ({ id: l.id, label: l.label })),
      running: brain === "hermes" ? relay.isRunning() : controller.isRunning(),
      messages: history.all(),
      relayMessages: relay ? relay.getHistory() : [],
      themeId: typeof ctx.getActiveThemeId === "function" ? ctx.getActiveThemeId() : "clawd",
      i18n: typeof ctx.getI18n === "function" ? ctx.getI18n() : { lang: "en", translations: {} },
    };
    if (!chatWindow || chatWindow.isDestroyed()) return;
    chatWindow.webContents.send("pet-chat-state", payload);
  }

  // Remember the user-chosen size so the window reopens where they left it
  // (mirrors the browser-extension sidebar behavior).
  function persistSize() {
    if (!chatWindow || chatWindow.isDestroyed() || !store) return;
    if (collapsedFrom) return; // rail-collapsed width is a mode, not a chosen size
    const b = chatWindow.getBounds();
    savedSize = { width: b.width, height: b.height };
    store.setConfig({ winWidth: b.width, winHeight: b.height }).catch(() => {});
  }

  // ── collapse-to-rail: shrink the window to just the agent rail so it stops
  // covering whatever is underneath; expanding restores the previous width. ──
  const COLLAPSED_WIDTH = 66; // 46px rail + 8px body gutters + 2px frame
  let collapsedFrom = null; // { width } while collapsed

  function toggleCollapsed() {
    if (!chatWindow || chatWindow.isDestroyed()) return;
    const b = chatWindow.getBounds();
    if (collapsedFrom) {
      const width = Math.max(MIN_WIDTH, collapsedFrom.width);
      collapsedFrom = null;
      chatWindow.setMinimumSize(MIN_WIDTH, MIN_HEIGHT);
      chatWindow.setBounds({ x: b.x, y: b.y, width, height: b.height });
      emitToWindow("collapse-state", { collapsed: false });
    } else {
      collapsedFrom = { width: b.width };
      chatWindow.setMinimumSize(COLLAPSED_WIDTH, MIN_HEIGHT);
      chatWindow.setBounds({ x: b.x, y: b.y, width: COLLAPSED_WIDTH, height: b.height });
      emitToWindow("collapse-state", { collapsed: true });
    }
  }

  // ── ghost mode: clicks pass through to the app underneath, except over the
  // "solid" exit zones (titlebar strip / agent rail). Solid detection is a
  // MAIN-side cursor poll, not renderer mousemove: the titlebar is a
  // -webkit-app-region drag zone, and drag zones never deliver mousemove to
  // the page — renderer-side detection can never fire there (the "can't turn
  // ghost off" trap). The renderer's mousemove report stays as a fast-path
  // complement where it does work. ──
  const GHOST_POLL_MS = 120;
  const GHOST_TITLEBAR_STRIP = 56; // 8px gutter + titlebar height
  const GHOST_RAIL_STRIP = 62; // 8px gutter + 46px rail + slack
  let ghostOn = false;
  let ghostPoll = null;
  let ghostSolid = false;

  function ghostApply(solid) {
    if (!chatWindow || chatWindow.isDestroyed()) return;
    ghostSolid = !!solid;
    chatWindow.setIgnoreMouseEvents(ghostOn && !ghostSolid, { forward: true });
  }

  function setGhost(on) {
    if (!chatWindow || chatWindow.isDestroyed()) return;
    ghostOn = !!on;
    ghostApply(false);
    emitToWindow("ghost-state", { on: ghostOn });
    if (ghostPoll) { clearInterval(ghostPoll); ghostPoll = null; }
    if (!ghostOn) return;
    ghostPoll = setInterval(() => {
      if (!ghostOn || !chatWindow || chatWindow.isDestroyed() || !chatWindow.isVisible()) {
        clearInterval(ghostPoll);
        ghostPoll = null;
        return;
      }
      let solid = false;
      try {
        const p = screen.getCursorScreenPoint();
        const b = chatWindow.getBounds();
        const inside = p.x >= b.x && p.x <= b.x + b.width && p.y >= b.y && p.y <= b.y + b.height;
        solid = inside && (p.y <= b.y + GHOST_TITLEBAR_STRIP || p.x <= b.x + GHOST_RAIL_STRIP);
      } catch {}
      if (solid !== ghostSolid) ghostApply(solid);
    }, GHOST_POLL_MS);
  }

  function ensureWindow() {
    if (chatWindow && !chatWindow.isDestroyed()) return chatWindow;
    chatWindow = new BrowserWindow({
      width: savedSize ? savedSize.width : WIDTH,
      height: savedSize ? savedSize.height : HEIGHT,
      minWidth: MIN_WIDTH,
      minHeight: MIN_HEIGHT,
      show: false,
      frame: false,
      transparent: true,
      alwaysOnTop: !isMac,
      resizable: true,
      skipTaskbar: true,
      hasShadow: false,
      ...(isLinux ? { type: "toolbar" } : {}),
      ...(isMac ? { type: "panel" } : {}),
      webPreferences: {
        preload: path.join(__dirname, "preload-chat.js"),
        nodeIntegration: false,
        contextIsolation: true,
        webviewTag: true, // in-window link preview (renderer-created <webview>)
      },
    });
    if (isWin) chatWindow.setAlwaysOnTop(true, WIN_TOPMOST_LEVEL);
    // Link previews and web-agent tabs never get to prompt for camera/mic/
    // location/notifications — Electron grants by default without a handler.
    try {
      for (const partition of [LINK_PREVIEW_PARTITION, ...WEB_AGENT_PARTITIONS]) {
        session.fromPartition(partition)
          .setPermissionRequestHandler((_wc, _permission, callback) => callback(false));
      }
    } catch {}
    chatWindow.webContents.on("will-attach-webview", (ev, webPreferences, params) => {
      if (!hardenWebviewPrefs(webPreferences, params)) { ev.preventDefault(); return; }
      // User-added agents create partitions the static list above can't know;
      // deny permission prompts on any webagent partition at attach time.
      const partition = String((params && params.partition) || "");
      if (partition.startsWith("persist:webagent-")) {
        try {
          session.fromPartition(partition)
            .setPermissionRequestHandler((_wc, _permission, callback) => callback(false));
        } catch {}
      }
    });
    chatWindow.webContents.on("did-attach-webview", (_ev, guest) => {
      if (guest.session === session.fromPartition(LINK_PREVIEW_PARTITION)) {
        // Link preview: popups collapse into in-place navigation (Telegram
        // in-app browser behavior); non-web schemes are dropped everywhere.
        guest.setWindowOpenHandler(({ url }) => {
          if (isWebUrl(url)) { try { guest.loadURL(url); } catch {} }
          return { action: "deny" };
        });
      } else {
        // Web-agent tabs: OAuth logins (claude.ai, "Sign in with Google")
        // open real popups that postMessage back to their opener — collapsing
        // them in-place breaks the login callback with the provider's generic
        // "error logging you in" page. Popups share the guest's session, so
        // scrub the session UA or providers reject the embedded browser.
        try { guest.session.setUserAgent(stripEmbedderTokens(app.userAgentFallback)); } catch {}
        guest.setWindowOpenHandler(({ url }) => (isWebUrl(url)
          ? {
            action: "allow",
            overrideBrowserWindowOptions: {
              autoHideMenuBar: true,
              webPreferences: { nodeIntegration: false, contextIsolation: true, sandbox: true },
            },
          }
          : { action: "deny" }));
        guest.on("did-create-window", (child) => {
          try { child.webContents.setUserAgent(guest.getUserAgent()); } catch {}
        });
      }
      guest.on("will-navigate", (navEv, url) => {
        if (!isWebUrl(url)) navEv.preventDefault();
      });
    });
    chatWindow.loadFile(path.join(__dirname, "chat.html"));
    chatWindow.on("closed", () => { chatWindow = null; });
    // Persist native resizes too (platforms where the OS resize border works).
    chatWindow.on("resized", persistSize);
    if (typeof ctx.guardAlwaysOnTop === "function") ctx.guardAlwaysOnTop(chatWindow);
    return chatWindow;
  }

  function positionNearPet(win) {
    if (typeof ctx.getPetWindowBounds !== "function" || typeof ctx.getNearestWorkArea !== "function") return;
    try {
      const petBounds = ctx.getPetWindowBounds();
      const wa = ctx.getNearestWorkArea(petBounds.x + petBounds.width / 2, petBounds.y + petBounds.height / 2);
      const current = win.getBounds();
      win.setBounds(computeChatWindowBounds({
        petBounds,
        workArea: wa,
        // A size restored from another display may exceed this work area.
        width: Math.min(current.width, wa.width - EDGE_MARGIN * 2),
        height: Math.min(current.height, wa.height - EDGE_MARGIN * 2),
      }));
    } catch {}
  }

  function revealChatWindow() {
    const win = ensureWindow();
    const firstShow = !win.isVisible();
    if (firstShow) positionNearPet(win);
    win.show();
    win.focus();
    keepOutOfTaskbar(win);
    if (!win.webContents.isLoading()) sendState();
    // (when still loading, the renderer's pet-chat-init drives the first state)
    if (firstShow) emitToWindow("window-appear", {}); // fade-in
  }

  function openPetChat() {
    if (chatWindow && !chatWindow.isDestroyed()) { revealChatWindow(); return; }
    // First open: wait for the persisted config (a local-file read) so the
    // window is created at the size the user last resized it to.
    ensureRuntime();
    (configLoaded || Promise.resolve()).then(revealChatWindow);
  }

  // ── drop-on-pet → chat with attachments: files dropped on the pet body
  // arrive here as absolute paths. The window may not exist / still be
  // loading, so paths queue until the renderer announces itself via
  // pet-chat-init (which fires on every load), then flush as one event. ──
  let pendingAttachPaths = [];

  function flushPendingAttachPaths() {
    if (!pendingAttachPaths.length) return;
    if (!chatWindow || chatWindow.isDestroyed()) return;
    if (!chatWindow.webContents || chatWindow.webContents.isDestroyed()) return;
    if (chatWindow.webContents.isLoading()) return; // handleInit flushes later
    const paths = pendingAttachPaths;
    pendingAttachPaths = [];
    emitToWindow("attach-paths", { paths });
  }

  function openPetChatWithPaths(paths) {
    const clean = (Array.isArray(paths) ? paths : [])
      .filter((p) => typeof p === "string" && p.length > 0);
    if (!clean.length) { openPetChat(); return; }
    pendingAttachPaths.push(...clean);
    openPetChat();
    flushPendingAttachPaths(); // already-open window: deliver immediately
  }

  // Play the exit animation, then actually hide the window.
  let hideTimer = null;
  function fadeOutAndHide() {
    if (!isChatVisible()) return;
    if (ghostOn) setGhost(false); // never hide while click-through — reopening would feel dead
    emitToWindow("window-vanish", {});
    if (hideTimer) clearTimeout(hideTimer);
    hideTimer = setTimeout(() => {
      hideTimer = null;
      if (chatWindow && !chatWindow.isDestroyed()) chatWindow.hide();
    }, 150);
    if (typeof hideTimer.unref === "function") hideTimer.unref();
  }

  function togglePetChat() {
    if (isChatVisible()) { fadeOutAndHide(); return; }
    openPetChat();
  }

  function isOwnEvent(event) {
    return chatWindow && !chatWindow.isDestroyed()
      && BrowserWindow.fromWebContents(event.sender) === chatWindow;
  }

  return {
    openPetChat,
    openPetChatWithPaths,
    togglePetChat,
    getWindow: () => chatWindow,

    handleInit(event) {
      if (!isOwnEvent(event)) return;
      // Queued drop attachments flush AFTER the state paint: the renderer
      // routes attach-paths by brain (hermes → media strip, direct → path
      // text), and brain only becomes known with the first state.
      sendState().then(flushPendingAttachPaths);
    },

    handleSend(event, payload) {
      if (!isOwnEvent(event)) return;
      ensureRuntime();
      // Legacy sends are plain strings; media sends are { text, media }.
      const raw = payload && typeof payload === "object" ? payload : { text: payload };
      const text = String(raw.text || "");
      const media = Array.isArray(raw.media) ? raw.media : [];
      // Hermes first; the direct provider is the fallback brain.
      if (relayConnected()) {
        if (relay.sendUserMessage(text, media)) return;
        // Connection dropped between the state paint and this send.
        emitToWindow("relay-status", { connected: false });
        sendState();
      }
      // The direct brain has no media channel; degrade attachments to their
      // paths so the information isn't silently dropped.
      const fallbackText = media.length
        ? [text, ...media.map((m) => m && m.path).filter(Boolean)].filter(Boolean).join("\n")
        : text;
      controller.sendUserMessage(fallbackText).catch((err) => {
        emitToWindow("turn-error", { message: err && err.message ? err.message : String(err) });
      });
    },

    handleStop(event) {
      if (!isOwnEvent(event)) return;
      if (relay && relay.isRunning()) { relay.stopTurn(); return; }
      if (controller) controller.stop();
    },

    handleApproval(event, payload) {
      if (!isOwnEvent(event) || !payload) return;
      const id = String(payload.id || "");
      const decision = String(payload.decision || "");
      // Relay approval ids (clawd-mN) and tool_use ids never collide; try the
      // relay first, then the direct controller.
      if (relay && relay.resolveApproval(id, decision)) return;
      if (controller) controller.resolveApproval(id, decision === "allow" ? "allow" : "deny");
    },

    handleClear(event) {
      if (!isOwnEvent(event)) return;
      ensureRuntime();
      if (controller.isRunning()) controller.stop();
      controller.clearHistory();
      if (relay) relay.clearHistory();
      sendState();
    },

    handleClose(event) {
      if (!isOwnEvent(event)) return;
      fadeOutAndHide();
    },

    handleCollapseToggle(event) {
      if (!isOwnEvent(event)) return;
      toggleCollapsed();
    },

    handleGhost(event, on) {
      if (!isOwnEvent(event)) return;
      setGhost(on);
    },

    // Fast-path complement to the main-side cursor poll (see setGhost).
    handleGhostSolid(event, solid) {
      if (!isOwnEvent(event) || !ghostOn) return;
      ghostApply(solid);
    },

    // Attach menu: native file picker. Returns absolute paths — Hermes runs
    // on this machine, so paths in the composer are as good as uploads.
    async handlePickFiles(event, kind) {
      if (!isOwnEvent(event)) return [];
      const options = { properties: ["openFile", "multiSelections"] };
      if (kind === "media") {
        options.filters = [{
          name: "Media",
          extensions: ["jpg", "jpeg", "png", "gif", "webp", "bmp", "heic", "svg",
            "mp4", "mov", "mkv", "avi", "webm", "m4v"],
        }];
      }
      try {
        const result = await dialog.showOpenDialog(chatWindow, options);
        if (!result || result.canceled) return [];
        return Array.isArray(result.filePaths) ? result.filePaths : [];
      } catch {
        return [];
      }
    },

    // Drop-to-chat path triage: original paths are preferred (no duplicate
    // storage; edits hit the real file). Only when a dropped path is
    // unreadable or drag-ephemeral (Photos/NSItemProvider temp dirs) does the
    // renderer fall back to handleStashFile with the file's bytes.
    handleCheckPath(event, p) {
      if (!isOwnEvent(event)) return false;
      return attachmentStash.pathUsable(p);
    },

    handleStashFile(event, payload) {
      if (!isOwnEvent(event) || !payload) return "";
      return attachmentStash.stash(payload.name, payload.bytes);
    },

    // Codex-style "work with apps": list other applications' windows for the
    // picker, then re-capture the pinned one fresh at every send. Captures
    // land in the attachment stash and ride the normal media path.
    async handleListAppWindows(event) {
      if (!isOwnEvent(event)) return { status: "denied", windows: [] };
      const ownTitles = BrowserWindow.getAllWindows().map((w) => {
        try { return w.getTitle(); } catch { return ""; }
      });
      return appWindowCapture.listAppWindows({ ownTitles });
    },

    async handleCaptureAppWindow(event, sourceId) {
      if (!isOwnEvent(event)) return "";
      const shot = await appWindowCapture.captureAppWindow(String(sourceId || ""));
      if (!shot) return "";
      return attachmentStash.stash(`${shot.name}.png`, shot.png);
    },

    // Reminder card (```ui Reminder component) → persistent reminder service.
    handleSetReminder(event, payload) {
      if (!isOwnEvent(event) || !payload) return { ok: false, error: "bad request" };
      return reminders.set({
        id: payload.id,
        label: payload.label,
        fireAt: Number(payload.fireAt),
      });
    },

    handleCancelReminder(event, id) {
      if (!isOwnEvent(event)) return false;
      return reminders.cancel(String(id || ""));
    },

    // Markdown links in chat bubbles: navigation never happens inside the
    // chat window; http(s) URLs go to the system browser, all else is dropped.
    handleOpenExternal(event, url) {
      if (!isOwnEvent(event)) return;
      const target = String(url || "");
      if (!/^https?:\/\//i.test(target)) return;
      if (typeof ctx.openExternal === "function") {
        try { ctx.openExternal(target); } catch {}
      }
    },

    // ── custom-handle resize (renderer grips → main setBounds) ──

    handleResizeStart(event, edge) {
      if (!isOwnEvent(event)) return;
      const e = String(edge || "");
      if (!RESIZE_EDGES.has(e)) return;
      resizeSession = { base: chatWindow.getBounds(), edge: e };
    },

    handleResizeMove(event, payload) {
      if (!isOwnEvent(event) || !resizeSession) return;
      const dx = Math.trunc(Number(payload && payload.dx) || 0);
      const dy = Math.trunc(Number(payload && payload.dy) || 0);
      let maxWidth = Infinity;
      let maxHeight = Infinity;
      if (typeof ctx.getNearestWorkArea === "function") {
        try {
          const b = resizeSession.base;
          const wa = ctx.getNearestWorkArea(b.x + b.width / 2, b.y + b.height / 2);
          maxWidth = wa.width - EDGE_MARGIN * 2;
          maxHeight = wa.height - EDGE_MARGIN * 2;
        } catch {}
      }
      chatWindow.setBounds(computeResizedBounds({
        base: resizeSession.base,
        edge: resizeSession.edge,
        dx,
        dy,
        maxWidth,
        maxHeight,
      }));
    },

    handleResizeEnd(event) {
      if (!isOwnEvent(event) || !resizeSession) return;
      resizeSession = null;
      persistSize();
    },

    async handleSetModel(event, nextModel) {
      if (!isOwnEvent(event)) return;
      ensureRuntime();
      const known = MODELS.some((m) => m.id === nextModel);
      if (!known) return;
      model = nextModel;
      try { await store.setConfig({ model }); } catch {}
      sendState();
    },

    async handleSetEffort(event, nextEffort) {
      if (!isOwnEvent(event)) return;
      ensureRuntime();
      if (!REASONING_LEVELS.some((l) => l.id === nextEffort)) return;
      effort = nextEffort;
      try { await store.setConfig({ effort }); } catch {}
      sendState();
    },

    async handleOauthStart(event) {
      if (!isOwnEvent(event)) return;
      const pair = oauth.generatePkcePair();
      pendingVerifier = pair.verifier;
      const url = oauth.buildAuthorizeUrl(pair);
      if (typeof ctx.openExternal === "function") {
        try { await ctx.openExternal(url); } catch {}
      }
      emitToWindow("oauth-started", {});
    },

    async handleOauthComplete(event, raw) {
      if (!isOwnEvent(event)) return;
      ensureRuntime();
      try {
        const parsed = oauth.parseCallbackInput(raw);
        if (!parsed) throw new Error("无法识别粘贴的内容,应为 code#state 或完整回调链接");
        if (!pendingVerifier) throw new Error("登录会话已过期,请重新点击连接");
        // Anthropic's flow uses state=verifier; a mismatched state means the
        // paste belongs to a different login attempt.
        if (parsed.state !== pendingVerifier) throw new Error("state 不匹配,请重新发起连接后粘贴最新的代码");
        const tokens = await oauth.exchangeCode({
          code: parsed.code,
          state: parsed.state,
          verifier: pendingVerifier,
        });
        await store.save(tokens);
        pendingVerifier = null;
        emitToWindow("oauth-done", { ok: true });
      } catch (err) {
        emitToWindow("oauth-done", { ok: false, message: err && err.message ? err.message : String(err) });
      }
      sendState();
    },

    async handleDisconnect(event) {
      if (!isOwnEvent(event)) return;
      ensureRuntime();
      if (controller.isRunning()) controller.stop();
      try { await store.clear(); } catch {}
      sendState();
    },

    sendI18n() {
      sendState();
    },

    cleanup() {
      if (controller && controller.isRunning()) controller.stop();
      reminders.dispose();
      if (chatWindow && !chatWindow.isDestroyed()) chatWindow.destroy();
      chatWindow = null;
    },
  };
};

module.exports.registerPetChatIpc = registerPetChatIpc;
module.exports.__test = { computeChatWindowBounds, computeResizedBounds, isShortReply, isWebUrl, hardenWebviewPrefs, stripEmbedderTokens };
