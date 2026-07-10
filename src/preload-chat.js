const { contextBridge, ipcRenderer } = require("electron");

contextBridge.exposeInMainWorld("petChatAPI", {
  init: () => ipcRenderer.send("pet-chat-init"),
  send: (text) => ipcRenderer.send("pet-chat-send", text),
  stop: () => ipcRenderer.send("pet-chat-stop"),
  approve: (id, decision) => ipcRenderer.send("pet-chat-approval", { id, decision }),
  clear: () => ipcRenderer.send("pet-chat-clear"),
  close: () => ipcRenderer.send("pet-chat-close"),
  setModel: (model) => ipcRenderer.send("pet-chat-set-model", model),
  setEffort: (effort) => ipcRenderer.send("pet-chat-set-effort", effort),
  oauthStart: () => ipcRenderer.send("pet-chat-oauth-start"),
  oauthComplete: (raw) => ipcRenderer.send("pet-chat-oauth-complete", raw),
  disconnect: () => ipcRenderer.send("pet-chat-disconnect"),
  onState: (cb) => ipcRenderer.on("pet-chat-state", (_, state) => cb(state)),
  onEvent: (cb) => ipcRenderer.on("pet-chat-event", (_, ev) => cb(ev)),
});
