"use strict";

// Pet-chat renderer: paints history + live stream events from the controller.
// Structure-only DOM building; all styling lives in chat.html's skin CSS.

(function petChatRenderer() {
  const api = window.petChatAPI;
  const win = document.getElementById("win");
  const msgs = document.getElementById("msgs");
  const input = document.getElementById("input");
  const sendBtn = document.getElementById("send");
  const modelSelect = document.getElementById("modelSelect");
  const statusText = document.getElementById("statusText");
  const sdot = document.getElementById("sdot");
  const connectPane = document.getElementById("connect");
  const connectError = document.getElementById("connectError");
  const pasteInput = document.getElementById("pasteInput");

  let T = {}; // i18n translations
  let running = false;
  // live-turn render state
  let liveBlocks = new Map(); // stream block index → element
  const toolCards = new Map(); // tool_use id → card element
  const approvalCards = new Map(); // approval id → card element

  function t(key, fallback) {
    return T[key] || fallback || key;
  }

  function el(tag, className, text) {
    const node = document.createElement(tag);
    if (className) node.className = className;
    if (text != null) node.textContent = text;
    return node;
  }

  function scrollToBottom() {
    msgs.scrollTop = msgs.scrollHeight;
  }

  function setRunning(next) {
    running = next;
    sendBtn.textContent = running ? "■" : "↑";
    sendBtn.classList.toggle("stop", running);
    sdot.classList.toggle("busy", running);
    statusText.textContent = running ? t("petChatWorking", "…") : "";
  }

  // ── message building ──

  function addUserMessage(text) {
    msgs.appendChild(el("div", "msg user", text));
    scrollToBottom();
  }

  function addAssistantText(text) {
    const node = el("div", "msg asst", text);
    msgs.appendChild(node);
    scrollToBottom();
    return node;
  }

  function addThinking(text, open) {
    const details = el("details", "think");
    const summary = el("summary");
    summary.appendChild(el("span", "chev", "▸"));
    summary.appendChild(document.createTextNode(` ${t("petChatThinking", "思考…")}`));
    const body = el("div", "tbody", text || "");
    details.appendChild(summary);
    details.appendChild(body);
    if (open) details.open = true;
    msgs.appendChild(details);
    scrollToBottom();
    return details;
  }

  function toolLabelFor(name, inputObj) {
    if (name === "get_work_status") return t("petChatToolWorkStatus", "查看工作状态");
    if (name === "read_file") return String((inputObj && inputObj.path) || "");
    return "";
  }

  function addToolCard({ id, name, input: inputObj, status, result }) {
    const details = el("details", "tool");
    details.dataset.status = status || "running";
    const summary = el("summary");
    summary.appendChild(el("span", "dot"));
    summary.appendChild(el("span", "tname", name));
    summary.appendChild(el("span", "tlabel", toolLabelFor(name, inputObj)));
    details.appendChild(summary);
    const body = el("div", "tbody", result || "");
    if (!result) body.style.display = "none";
    details.appendChild(body);
    msgs.appendChild(details);
    if (id) toolCards.set(id, details);
    scrollToBottom();
    return details;
  }

  function updateToolCard(id, { status, result }) {
    const card = toolCards.get(id);
    if (!card) return;
    if (status) card.dataset.status = status;
    if (result != null) {
      const body = card.querySelector(".tbody");
      body.textContent = result;
      body.style.display = "";
    }
    scrollToBottom();
  }

  function addApprovalCard({ id, label }) {
    const card = el("div", "appr");
    card.appendChild(el("div", "q", t("petChatApprovalTitle", "🐾 想读取文件")));
    card.appendChild(el("div", "path", label || ""));
    const btns = el("div", "btns");
    const allow = el("button", "allow", t("petChatAllow", "允许"));
    const deny = el("button", null, t("petChatDeny", "拒绝"));
    allow.addEventListener("click", () => api.approve(id, "allow"));
    deny.addEventListener("click", () => api.approve(id, "deny"));
    btns.appendChild(allow);
    btns.appendChild(deny);
    card.appendChild(btns);
    msgs.appendChild(card);
    approvalCards.set(id, card);
    scrollToBottom();
    return card;
  }

  function resolveApprovalCard(id, decision) {
    const card = approvalCards.get(id);
    if (!card) return;
    card.classList.add("resolved");
    card.appendChild(el("div", "outcome",
      decision === "allow" ? t("petChatApprovedNote", "已允许") : t("petChatDeniedNote", "已拒绝")));
    approvalCards.delete(id);
    scrollToBottom();
  }

  function addSystemLine(text, isError) {
    msgs.appendChild(el("div", `sysline${isError ? " error" : ""}`, text));
    scrollToBottom();
  }

  // ── history rendering (API-shaped messages from main) ──

  function renderHistory(messages) {
    msgs.textContent = "";
    toolCards.clear();
    approvalCards.clear();
    liveBlocks = new Map();
    const toolResults = new Map();
    for (const msg of messages) {
      if (msg.role === "user" && Array.isArray(msg.content)) {
        for (const block of msg.content) {
          if (block.type === "tool_result") {
            toolResults.set(block.tool_use_id, block);
          }
        }
      }
    }
    for (const msg of messages) {
      if (!Array.isArray(msg.content)) continue;
      for (const block of msg.content) {
        if (msg.role === "user" && block.type === "text") addUserMessage(block.text);
        else if (msg.role === "assistant" && block.type === "text") addAssistantText(block.text);
        else if (msg.role === "assistant" && block.type === "thinking") addThinking(block.thinking, false);
        else if (msg.role === "assistant" && block.type === "tool_use") {
          const result = toolResults.get(block.id);
          addToolCard({
            id: block.id,
            name: block.name,
            input: block.input,
            status: result ? (result.is_error ? "error" : "success") : "error",
            result: result ? String(result.content).slice(0, 2000) : "",
          });
        }
      }
    }
    scrollToBottom();
  }

  // ── stream events ──

  function handleEvent({ name, payload }) {
    switch (name) {
      case "turn-start":
        setRunning(true);
        liveBlocks = new Map();
        break;
      case "block-start":
        if (payload.type === "text") liveBlocks.set(payload.index, addAssistantText(""));
        else if (payload.type === "thinking") liveBlocks.set(payload.index, addThinking("", true));
        break;
      case "text-delta": {
        const node = liveBlocks.get(payload.index);
        if (node) { node.textContent += payload.text; scrollToBottom(); }
        break;
      }
      case "thinking-delta": {
        const node = liveBlocks.get(payload.index);
        if (node) { node.querySelector(".tbody").textContent += payload.text; scrollToBottom(); }
        break;
      }
      case "block-stop": {
        const node = liveBlocks.get(payload.index);
        if (node && node.classList && node.classList.contains("think")) node.open = false;
        break;
      }
      case "tool-start":
        // tool cards start a fresh block map for the follow-up API round
        liveBlocks = new Map();
        addToolCard({ id: payload.id, name: payload.name, input: payload.input, status: "running" });
        break;
      case "tool-update":
        updateToolCard(payload.id, payload);
        break;
      case "approval-request":
        addApprovalCard(payload);
        break;
      case "approval-resolved":
        resolveApprovalCard(payload.id, payload.decision);
        break;
      case "turn-done":
        setRunning(false);
        break;
      case "turn-aborted":
        setRunning(false);
        addSystemLine(t("petChatAborted", "已停止"), false);
        break;
      case "turn-error":
        setRunning(false);
        addSystemLine(`${t("petChatError", "出错了")}: ${payload.message}`, true);
        break;
      case "oauth-started":
        connectPane.classList.add("pasting");
        connectError.textContent = "";
        pasteInput.focus();
        break;
      case "oauth-done":
        if (!payload.ok) connectError.textContent = payload.message || "";
        else connectPane.classList.remove("pasting");
        break;
      default:
        break;
    }
  }

  // ── state / i18n ──

  function applyState(state) {
    T = (state.i18n && state.i18n.translations) || {};
    document.getElementById("title").textContent = t("petChatTitle", "🐾 聊天");
    document.getElementById("connectHint").textContent = t("petChatConnectHint",
      "用你的 Claude 订阅登录,就可以和宠物聊天了");
    document.getElementById("btnConnect").textContent = t("petChatConnect", "连接 Claude");
    document.getElementById("pasteHint").textContent = t("petChatPasteHint",
      "浏览器完成授权后,把页面上的代码粘贴到这里");
    pasteInput.placeholder = "code#state";
    document.getElementById("btnPasteDone").textContent = t("petChatConnectDone", "完成连接");
    document.getElementById("btnDisconnect").textContent = t("petChatDisconnect", "断开");
    document.getElementById("tgtKanban").title = t("petChatKanbanSoon", "看板联动即将支持");
    input.placeholder = t("petChatInputPlaceholder", "说点什么…");

    modelSelect.textContent = "";
    for (const m of state.models || []) {
      const option = document.createElement("option");
      option.value = m.id;
      option.textContent = m.label;
      if (m.id === state.model) option.selected = true;
      modelSelect.appendChild(option);
    }

    win.dataset.view = state.connected ? "chat" : "connect";
    if (state.connected) {
      renderHistory(state.messages || []);
      setRunning(Boolean(state.running));
      input.focus();
    }
  }

  // ── wiring ──

  function submit() {
    if (running) { api.stop(); return; }
    const text = input.value.trim();
    if (!text) return;
    input.value = "";
    autoGrow();
    addUserMessage(text);
    api.send(text);
  }

  function autoGrow() {
    input.style.height = "auto";
    input.style.height = `${Math.min(input.scrollHeight, 92)}px`;
  }

  sendBtn.addEventListener("click", submit);
  input.addEventListener("keydown", (ev) => {
    if (ev.key === "Enter" && !ev.shiftKey && !ev.isComposing) {
      ev.preventDefault();
      submit();
    }
  });
  input.addEventListener("input", autoGrow);
  document.getElementById("btnClose").addEventListener("click", () => api.close());
  document.getElementById("btnClear").addEventListener("click", () => api.clear());
  document.getElementById("btnConnect").addEventListener("click", () => api.oauthStart());
  document.getElementById("btnPasteDone").addEventListener("click", () => {
    api.oauthComplete(pasteInput.value);
    pasteInput.value = "";
  });
  pasteInput.addEventListener("keydown", (ev) => {
    if (ev.key === "Enter") {
      ev.preventDefault();
      api.oauthComplete(pasteInput.value);
      pasteInput.value = "";
    }
  });
  document.getElementById("btnDisconnect").addEventListener("click", () => api.disconnect());
  modelSelect.addEventListener("change", () => api.setModel(modelSelect.value));

  api.onState(applyState);
  api.onEvent(handleEvent);
  api.init();
})();
