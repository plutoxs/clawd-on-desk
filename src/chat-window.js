"use strict";

// Pet-chat window: frameless frosted panel near the pet hosting the 轻度对话
// UI (messages / thinking / tool cards / approval cards / status bar).
// Window lifecycle mirrors update-bubble.js; unlike bubbles it is focusable
// (it has a text input) and user-resizable, and once shown it is NOT
// repositioned while open — the user owns its placement.

const { BrowserWindow } = require("electron");
const path = require("path");
const { keepOutOfTaskbar } = require("./taskbar");

const oauth = require("./pet-chat/oauth");
const { createPetChatTokenStore } = require("./pet-chat/token-store");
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
  on("pet-chat-init", (event) => petChat.handleInit(event));
  on("pet-chat-send", (event, text) => petChat.handleSend(event, text));
  on("pet-chat-stop", (event) => petChat.handleStop(event));
  on("pet-chat-approval", (event, payload) => petChat.handleApproval(event, payload));
  on("pet-chat-clear", (event) => petChat.handleClear(event));
  on("pet-chat-close", (event) => petChat.handleClose(event));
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

  function emitToWindow(name, payload) {
    if (!chatWindow || chatWindow.isDestroyed()) return;
    if (!chatWindow.webContents || chatWindow.webContents.isDestroyed()) return;
    chatWindow.webContents.send("pet-chat-event", { name, payload });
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
    store.getConfig().then((cfg) => {
      if (cfg && typeof cfg.model === "string" && cfg.model) model = cfg.model;
      if (cfg && typeof cfg.effort === "string" && REASONING_LEVELS.some((l) => l.id === cfg.effort)) {
        effort = cfg.effort;
      }
    }).catch(() => {});
  }

  async function sendState() {
    if (!chatWindow || chatWindow.isDestroyed()) return;
    ensureRuntime();
    let connected = false;
    try { connected = Boolean(await store.load()); } catch {}
    const payload = {
      connected,
      model,
      models: MODELS,
      effort,
      reasoningLevels: REASONING_LEVELS.map((l) => ({ id: l.id, label: l.label })),
      running: controller.isRunning(),
      messages: history.all(),
      themeId: typeof ctx.getActiveThemeId === "function" ? ctx.getActiveThemeId() : "clawd",
      i18n: typeof ctx.getI18n === "function" ? ctx.getI18n() : { lang: "en", translations: {} },
    };
    if (!chatWindow || chatWindow.isDestroyed()) return;
    chatWindow.webContents.send("pet-chat-state", payload);
  }

  function ensureWindow() {
    if (chatWindow && !chatWindow.isDestroyed()) return chatWindow;
    chatWindow = new BrowserWindow({
      width: WIDTH,
      height: HEIGHT,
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
      },
    });
    if (isWin) chatWindow.setAlwaysOnTop(true, WIN_TOPMOST_LEVEL);
    chatWindow.loadFile(path.join(__dirname, "chat.html"));
    chatWindow.on("closed", () => { chatWindow = null; });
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
        width: current.width,
        height: current.height,
      }));
    } catch {}
  }

  function openPetChat() {
    const win = ensureWindow();
    const firstShow = !win.isVisible();
    if (firstShow) positionNearPet(win);
    win.show();
    win.focus();
    keepOutOfTaskbar(win);
    if (!win.webContents.isLoading()) sendState();
    // (when still loading, the renderer's pet-chat-init drives the first state)
  }

  function togglePetChat() {
    if (chatWindow && !chatWindow.isDestroyed() && chatWindow.isVisible()) {
      chatWindow.hide();
      return;
    }
    openPetChat();
  }

  function isOwnEvent(event) {
    return chatWindow && !chatWindow.isDestroyed()
      && BrowserWindow.fromWebContents(event.sender) === chatWindow;
  }

  return {
    openPetChat,
    togglePetChat,
    getWindow: () => chatWindow,

    handleInit(event) {
      if (!isOwnEvent(event)) return;
      sendState();
    },

    handleSend(event, text) {
      if (!isOwnEvent(event)) return;
      ensureRuntime();
      controller.sendUserMessage(String(text || "")).catch((err) => {
        emitToWindow("turn-error", { message: err && err.message ? err.message : String(err) });
      });
    },

    handleStop(event) {
      if (!isOwnEvent(event) || !controller) return;
      controller.stop();
    },

    handleApproval(event, payload) {
      if (!isOwnEvent(event) || !controller || !payload) return;
      controller.resolveApproval(String(payload.id || ""), payload.decision === "allow" ? "allow" : "deny");
    },

    handleClear(event) {
      if (!isOwnEvent(event) || !controller) return;
      if (controller.isRunning()) controller.stop();
      controller.clearHistory();
      sendState();
    },

    handleClose(event) {
      if (!isOwnEvent(event)) return;
      chatWindow.hide();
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
      if (chatWindow && !chatWindow.isDestroyed()) chatWindow.destroy();
      chatWindow = null;
    },
  };
};

module.exports.registerPetChatIpc = registerPetChatIpc;
module.exports.__test = { computeChatWindowBounds };
