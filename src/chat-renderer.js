"use strict";

// Pet-chat renderer: paints history + live stream events from the controller.
// Structure-only DOM building; all styling lives in chat.html's skin CSS.

(function petChatRenderer() {
  const api = window.petChatAPI;
  const win = document.getElementById("win");
  const msgs = document.getElementById("msgs");
  const input = document.getElementById("input");
  const sendBtn = document.getElementById("send");
  const modelBtn = document.getElementById("modelBtn");
  const modelLabel = document.getElementById("modelLabel");
  const modelPop = document.getElementById("modelPop");
  const statusText = document.getElementById("statusText");
  const sdot = document.getElementById("sdot");
  const connectPane = document.getElementById("connect");
  const connectError = document.getElementById("connectError");
  const pasteInput = document.getElementById("pasteInput");

  let T = {}; // i18n translations
  let running = false;
  // live-turn render state
  let liveBlocks = new Map(); // stream block index → element
  const toolCards = new Map(); // tool_use id → step <li> element
  const approvalCards = new Map(); // approval id → card element
  let currentTrail = null; // open paw-trail <details>, or null between trips

  const KNOWN_SKINS = new Set(["clawd", "calico", "cloudling"]);
  // A single paw print, filled with currentColor (the step tints it by status).
  const PAW_SVG = '<svg viewBox="0 0 20 20" fill="currentColor" aria-hidden="true"><circle cx="5.5" cy="6" r="2.1"/><circle cx="10" cy="4.6" r="2.1"/><circle cx="14.5" cy="6" r="2.1"/><ellipse cx="10" cy="12.6" rx="4.7" ry="3.9"/></svg>';
  const SEND_SVG = '<svg viewBox="0 0 24 24"><line x1="12" y1="19" x2="12" y2="5"/><polyline points="5 12 12 5 19 12"/></svg>';
  const STOP_SVG = '<svg viewBox="0 0 24 24"><rect x="6" y="6" width="12" height="12" rx="1"/></svg>';

  function t(key, fallback) {
    return T[key] || fallback || key;
  }

  function el(tag, className, text) {
    const node = document.createElement(tag);
    if (className) node.className = className;
    if (text != null) node.textContent = text;
    return node;
  }

  function pawSpan() {
    const span = el("span", "paw");
    span.innerHTML = PAW_SVG;
    return span;
  }

  // Any non-tool content ends the current trip, so the next tool run starts a
  // fresh trail instead of appending to a stale one.
  function endTrail() {
    currentTrail = null;
  }

  function scrollToBottom() {
    msgs.scrollTop = msgs.scrollHeight;
  }

  function setRunning(next) {
    running = next;
    sendBtn.innerHTML = running ? STOP_SVG : SEND_SVG;
    sendBtn.title = running ? t("petChatStop", "停下") : t("petChatSend", "发送");
    sendBtn.classList.toggle("stop", running);
    sdot.classList.toggle("busy", running);
    statusText.textContent = running ? t("petChatWorking", "…") : "";
  }

  // ── message building ──

  function addUserMessage(text) {
    endTrail();
    msgs.appendChild(el("div", "msg user", text));
    scrollToBottom();
  }

  function addAssistantText(text) {
    endTrail();
    const node = el("div", "msg asst", text);
    msgs.appendChild(node);
    scrollToBottom();
    return node;
  }

  function addThinking(text, open) {
    endTrail();
    const details = el("details", "think");
    const summary = el("summary");
    summary.appendChild(el("span", "chev", "▸"));
    // Live turns start "thinking…"; once the block closes it becomes a
    // past-tense disclosure so a finished bubble doesn't look stuck mid-thought.
    summary.appendChild(el("span", "lbl", ` ${t(open ? "petChatThinking" : "petChatThought", open ? "思考…" : "思考过程")}`));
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

  // Start (or reuse) the trail for the current trip and return its <ol>.
  function ensureTrail() {
    if (currentTrail) return currentTrail;
    const details = el("details", "trail");
    details.open = true;
    const summary = el("summary");
    const lead = el("span", "lead");
    lead.innerHTML = PAW_SVG;
    summary.appendChild(lead);
    const sum = el("span", "sum");
    sum.appendChild(document.createTextNode(`${t("petChatTrailLabel", "这一趟的爪印")} · `));
    const count = el("span", "n", "0");
    sum.appendChild(count);
    summary.appendChild(sum);
    summary.appendChild(el("span", "chev", "▸"));
    details.appendChild(summary);
    details.appendChild(el("ol"));
    details._count = count;
    details._n = 0;
    msgs.appendChild(details);
    currentTrail = details;
    return details;
  }

  function trailStepCountLabel(n) {
    return `${n} ${t("petChatTrailStepUnit", "步")}`;
  }

  function addToolCard({ id, name, input: inputObj, status, result }) {
    const trail = ensureTrail();
    trail._n += 1;
    trail._count.textContent = trailStepCountLabel(trail._n);

    const li = el("li");
    li.dataset.status = status || "running";
    li.appendChild(pawSpan());
    const step = el("div", "step");
    step.appendChild(el("span", "tn", name));
    step.appendChild(el("span", "td", toolLabelFor(name, inputObj)));
    li.appendChild(step);
    const out = el("div", "out", result || "");
    li.appendChild(out);
    // Failed steps open by default so the error is visible without a click.
    if (li.dataset.status === "error" && result) li.classList.add("expand");
    step.addEventListener("click", () => {
      if (out.textContent) li.classList.toggle("expand");
    });

    trail.querySelector("ol").appendChild(li);
    if (id) toolCards.set(id, li);
    scrollToBottom();
    return li;
  }

  function updateToolCard(id, { status, result }) {
    const li = toolCards.get(id);
    if (!li) return;
    if (status) li.dataset.status = status;
    if (result != null) {
      li.querySelector(".out").textContent = result;
      if (li.dataset.status === "error") li.classList.add("expand");
    }
    scrollToBottom();
  }

  function addApprovalCard({ id, label }) {
    endTrail();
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
    endTrail();
    msgs.appendChild(el("div", `sysline${isError ? " error" : ""}`, text));
    scrollToBottom();
  }

  // ── history rendering (API-shaped messages from main) ──

  function renderHistory(messages) {
    msgs.textContent = "";
    toolCards.clear();
    approvalCards.clear();
    liveBlocks = new Map();
    endTrail();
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
        if (node && node.classList && node.classList.contains("think")) {
          node.open = false;
          const lbl = node.querySelector(".lbl");
          if (lbl) lbl.textContent = ` ${t("petChatThought", "思考过程")}`;
        }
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

  // ── model + reasoning dropdown ──

  function closeModelPop() {
    modelPop.classList.remove("open");
  }

  // One tappable row inside the popup: a tick column + label, highlighted when
  // it's the current choice. onPick fires only when switching to a new value.
  function popRow(label, isCurrent, onPick) {
    const btn = el("button");
    if (isCurrent) btn.classList.add("cur");
    btn.appendChild(el("span", "tick", isCurrent ? "✓" : ""));
    btn.appendChild(el("span", null, label));
    btn.addEventListener("click", () => {
      closeModelPop();
      if (!isCurrent) onPick();
    });
    return btn;
  }

  function popHeader(text) {
    return el("div", "pop-h", text);
  }

  // Footer button reads "Model · Effort" (effort omitted when Auto), matching a
  // combined model+reasoning picker.
  function renderModels(models, currentModelId, levels, currentEffortId) {
    const model = models.find((m) => m.id === currentModelId) || models[0];
    const level = (levels || []).find((l) => l.id === currentEffortId);
    const effortSuffix = level && level.id !== "auto" ? ` · ${level.label}` : "";
    modelLabel.textContent = (model ? model.label : "") + effortSuffix;

    modelPop.textContent = "";
    modelPop.appendChild(popHeader(t("petChatModelGroup", "模型")));
    for (const m of models) {
      modelPop.appendChild(popRow(m.label, model && m.id === model.id, () => api.setModel(m.id)));
    }
    if (levels && levels.length) {
      modelPop.appendChild(popHeader(t("petChatReasoningGroup", "推理")));
      for (const l of levels) {
        modelPop.appendChild(popRow(l.label, l.id === currentEffortId, () => api.setEffort(l.id)));
      }
    }
  }

  // ── state / i18n ──

  function applyState(state) {
    T = (state.i18n && state.i18n.translations) || {};
    // Skin follows the active pet theme; unknown/custom themes fall back to the
    // dark "clawd" base so the panel is always legible.
    win.dataset.skin = KNOWN_SKINS.has(state.themeId) ? state.themeId : "clawd";
    document.getElementById("title").textContent = t("petChatTitle", "🐾 聊天");
    document.getElementById("connectHint").textContent = t("petChatConnectHint",
      "用你的 Claude 订阅登录,就可以和宠物聊天了");
    document.getElementById("btnConnect").textContent = t("petChatConnect", "连接 Claude");
    document.getElementById("pasteHint").textContent = t("petChatPasteHint",
      "浏览器完成授权后,把页面上的代码粘贴到这里");
    pasteInput.placeholder = "code#state";
    document.getElementById("btnPasteDone").textContent = t("petChatConnectDone", "完成连接");
    document.getElementById("btnDisconnect").textContent = t("petChatDisconnect", "断开");
    input.placeholder = t("petChatInputPlaceholder", "说点什么…");

    renderModels(state.models || [], state.model, state.reasoningLevels || [], state.effort);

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
  modelBtn.addEventListener("click", (ev) => {
    ev.stopPropagation();
    modelPop.classList.toggle("open");
  });
  document.addEventListener("click", (ev) => {
    if (!modelPop.contains(ev.target) && ev.target !== modelBtn) closeModelPop();
  });
  document.addEventListener("keydown", (ev) => {
    if (ev.key === "Escape") closeModelPop();
  });

  api.onState(applyState);
  api.onEvent(handleEvent);
  api.init();
})();
