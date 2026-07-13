const { contextBridge, ipcRenderer, webUtils } = require("electron");

contextBridge.exposeInMainWorld("petChatAPI", {
  // Drop-to-chat: resolve a dragged File to its filesystem path. The pet
  // window itself can't be a drop target on macOS (screen-saver level), so
  // the chat window doubles as the drop surface on all platforms.
  pathForFile: (file) => {
    try { return webUtils.getPathForFile(file) || ""; } catch { return ""; }
  },
  init: () => ipcRenderer.send("pet-chat-init"),
  send: (text) => ipcRenderer.send("pet-chat-send", text),
  stop: () => ipcRenderer.send("pet-chat-stop"),
  approve: (id, decision) => ipcRenderer.send("pet-chat-approval", { id, decision }),
  clear: () => ipcRenderer.send("pet-chat-clear"),
  close: () => ipcRenderer.send("pet-chat-close"),
  resizeStart: (edge) => ipcRenderer.send("pet-chat-resize-start", edge),
  resizeMove: (dx, dy) => ipcRenderer.send("pet-chat-resize-move", { dx, dy }),
  resizeEnd: () => ipcRenderer.send("pet-chat-resize-end"),
  setModel: (model) => ipcRenderer.send("pet-chat-set-model", model),
  setEffort: (effort) => ipcRenderer.send("pet-chat-set-effort", effort),
  openExternal: (url) => ipcRenderer.send("pet-chat-open-external", url),
  // Presence modes: collapse-to-rail and click-through ghost.
  collapseToggle: () => ipcRenderer.send("pet-chat-collapse-toggle"),
  setGhost: (on) => ipcRenderer.send("pet-chat-ghost", !!on),
  setGhostSolid: (solid) => ipcRenderer.send("pet-chat-ghost-solid", !!solid),
  // Attach menu: native file picker; kind = "media" (images/videos) | "file".
  pickFiles: (kind) => ipcRenderer.invoke("pet-chat-pick-files", kind),
  // Drop-to-chat triage: checkPath asks main whether a dropped path is usable
  // as-is; stashFile copies the file's bytes into an app-owned path when not.
  checkPath: (p) => ipcRenderer.invoke("pet-chat-check-path", p),
  stashFile: (name, bytes) => ipcRenderer.invoke("pet-chat-stash-file", { name, bytes }),
  // Work-with-apps: list other applications' windows; capture one to a stash
  // path (called fresh at every send while a window is pinned).
  listAppWindows: () => ipcRenderer.invoke("pet-chat-list-app-windows"),
  captureAppWindow: (id) => ipcRenderer.invoke("pet-chat-capture-app-window", id),
  // Reminder UI cards → persistent main-process reminder service.
  setReminder: (payload) => ipcRenderer.invoke("pet-chat-reminder-set", payload),
  cancelReminder: (id) => ipcRenderer.invoke("pet-chat-reminder-cancel", id),
  oauthStart: () => ipcRenderer.send("pet-chat-oauth-start"),
  oauthComplete: (raw) => ipcRenderer.send("pet-chat-oauth-complete", raw),
  disconnect: () => ipcRenderer.send("pet-chat-disconnect"),
  onState: (cb) => ipcRenderer.on("pet-chat-state", (_, state) => cb(state)),
  onEvent: (cb) => ipcRenderer.on("pet-chat-event", (_, ev) => cb(ev)),
});
