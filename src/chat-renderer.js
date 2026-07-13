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
  const typingEl = document.getElementById("typing");
  const sdot = document.getElementById("sdot");
  const connectPane = document.getElementById("connect");
  const connectError = document.getElementById("connectError");
  const pasteInput = document.getElementById("pasteInput");
  const slashPop = document.getElementById("slashPop");
  const slashApi = window.ClawdHermesSlashCommands
    || { HERMES_COMMANDS: [], filterHermesCommands: () => [] };
  const markdown = window.ClawdChatMarkdown || null;
  const streamAnim = window.ClawdChatStreamAnim || null;
  const uiBlocks = window.ClawdChatUiBlocks || null;

  let T = {}; // i18n translations
  let running = false;
  let brain = "direct"; // "hermes" when the relay gateway is connected
  // live-turn render state
  let liveBlocks = new Map(); // stream block index → element
  const toolCards = new Map(); // tool_use id → step <li> element
  const approvalCards = new Map(); // approval id → card element
  const relayMsgNodes = new Map(); // relay message_id → bubble element (gateway edits by id)
  const relaySysNodes = new Map(); // relay message_id → sysline element (tool-progress edits)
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

  function setTyping(on) {
    if (typingEl) typingEl.classList.toggle("on", !!on);
    if (on) statusText.textContent = "";
  }

  function setRunning(next) {
    running = next;
    sendBtn.innerHTML = running ? STOP_SVG : SEND_SVG;
    sendBtn.title = running ? t("petChatStop", "停下") : t("petChatSend", "发送");
    sendBtn.classList.toggle("stop", running);
    sdot.classList.toggle("busy", running);
    statusText.textContent = running ? t("petChatWorking", "…") : "";
    if (!running) setTyping(false);
  }

  // ── message building ──

  // ── local media helpers ──
  const IMAGE_EXT_RE = /\.(jpe?g|png|gif|webp|bmp|heic|svg)$/i;
  const MIME_BY_EXT = {
    jpg: "image/jpeg", jpeg: "image/jpeg", png: "image/png", gif: "image/gif",
    webp: "image/webp", bmp: "image/bmp", heic: "image/heic", svg: "image/svg+xml",
    mp4: "video/mp4", mov: "video/quicktime", mkv: "video/x-matroska",
    avi: "video/x-msvideo", webm: "video/webm", m4v: "video/x-m4v",
    pdf: "application/pdf", txt: "text/plain", md: "text/markdown",
  };

  function extOf(p) {
    const m = /\.([a-z0-9]+)$/i.exec(String(p));
    return m ? m[1].toLowerCase() : "";
  }

  function baseName(p) {
    const norm = String(p).replace(/\\/g, "/");
    return norm.slice(norm.lastIndexOf("/") + 1) || norm;
  }

  function fileUrl(p) {
    let norm = String(p).replace(/\\/g, "/");
    if (!norm.startsWith("/")) norm = `/${norm}`; // Windows drive paths
    return `file://${encodeURI(norm).replace(/#/g, "%23").replace(/\?/g, "%3F")}`;
  }

  // Telegram-style in-bubble timestamp: floats bottom-right of the text, or
  // overlays media as a translucent capsule. Only rendered when the message
  // actually carries a timestamp (live sends and relay history do; the direct
  // brain's API-shaped history doesn't).
  // Sent messages carry a receipt: ✓ = handed to the brain, ✓✓ = the other
  // side demonstrably has it (first gateway/stream activity after the send).
  function timeChip(ts, sent, delivered) {
    const d = new Date(Number(ts));
    if (!ts || Number.isNaN(d.getTime())) return null;
    const label = `${String(d.getHours()).padStart(2, "0")}:${String(d.getMinutes()).padStart(2, "0")}`;
    const chip = el("span", "msg-time", label);
    if (sent) chip.appendChild(el("span", `ticks${delivered ? " dd" : ""}`, delivered ? " ✓✓" : " ✓"));
    return chip;
  }

  // Receipts still waiting on their ✓✓: flipped by the first sign of life
  // from the other side (typing / reply / tool progress). Errors and aborts
  // deliberately leave the single ✓ — the message may not have arrived.
  let pendingReceipts = [];

  function markReceiptsDelivered() {
    for (const ticks of pendingReceipts) {
      ticks.textContent = " ✓✓";
      ticks.classList.add("dd");
    }
    pendingReceipts = [];
  }

  // User bubble: image attachments render as real thumbnails, other files as
  // a compact name chip, with the typed text as the caption underneath.
  function addUserMessage(text, media, ts, delivered) {
    endTrail();
    const paths = Array.isArray(media) ? media.filter(Boolean) : [];
    const node = el("div", "msg user");
    if (paths.length) node.classList.add("has-media");
    for (const p of paths) {
      if (IMAGE_EXT_RE.test(p)) {
        const img = document.createElement("img");
        img.className = "msg-img";
        img.src = fileUrl(p);
        img.alt = baseName(p);
        node.appendChild(img);
      } else {
        node.appendChild(el("div", "msg-file", baseName(p)));
      }
    }
    const cap = text ? el("div", "msg-cap", text) : null;
    if (cap) node.appendChild(cap);
    const chip = timeChip(ts, true, delivered);
    if (chip) {
      // With a caption the chip flows after the text like any text bubble;
      // only a media-only bubble overlays it on the image (capsule style).
      (cap || node).appendChild(chip);
      if (!delivered) pendingReceipts.push(chip.querySelector(".ticks"));
    }
    msgs.appendChild(node);
    scrollToBottom();
  }

  // Assistant bubbles render markdown (agent replies are markdown-shaped).
  // The raw text rides on the node so streaming deltas can re-render the
  // accumulated message instead of appending into formatted DOM.
  function mdPaintOpts() {
    return {
      onLink: (href) => openLinkPreview(href),
      copyLabel: t("petChatCodeCopy", "复制代码"),
      // ```ui fenced blocks render as generative UI (Chart / Actions / Stack)
      // instead of code; a painter throw falls back to the plain code block.
      ...(uiBlocks ? { fencedRenderers: { ui: renderUiFence } } : {}),
    };
  }

  // Actions buttons speak back into the conversation as ordinary user
  // messages (Telegram reply-keyboard semantics) — no separate channel.
  function renderUiFence(container, text) {
    // Chart palettes are validated per surface (dataviz skill); the two light
    // skins get the light steps, everything else (incl. custom themes, which
    // fall back to the dark clawd panel) gets the dark ones.
    const surface = win.dataset.skin === "calico" || win.dataset.skin === "cloudling" ? "light" : "dark";
    uiBlocks.renderUiBlock(container, text, {
      surface,
      onAction: (actionText) => {
        if (running || !actionText) return;
        addUserMessage(actionText, [], Date.now());
        api.send(actionText);
      },
      onReminder: (payload) => api.setReminder(payload),
      onReminderCancel: (id) => api.cancelReminder(id),
      labels: {
        generating: t("petChatUiGenerating", "界面生成中…"),
        invalid: t("petChatUiInvalid", "界面数据无法渲染"),
        reminderSet: t("petChatUiReminderSet", "设置提醒"),
        reminderArmed: t("petChatUiReminderArmed", "已设置提醒"),
        reminderCancel: t("petChatUiReminderCancel", "取消提醒"),
      },
    });
  }

  function paintAssistant(node, text) {
    node._raw = text;
    if (markdown) {
      markdown.renderMarkdownInto(node, text, mdPaintOpts());
    } else {
      node.textContent = text;
    }
    // Re-append after every repaint — renderMarkdownInto clears the node.
    const chip = timeChip(node._ts, false);
    if (chip) node.appendChild(chip);
  }

  function addAssistantText(text, ts) {
    endTrail();
    const node = el("div", "msg asst md");
    node._ts = ts;
    paintAssistant(node, text || "");
    msgs.appendChild(node);
    scrollToBottom();
    return node;
  }

  // ── streaming reveal (词/字级软显 + 爪印光标) ──
  // Every paint re-renders the bubble from raw markdown, so the reveal spans
  // and the caret are transient by design: they exist only until the next
  // frame repaints, which is exactly the lifetime they need.

  // Text nodes eligible for tail animation/caret: skip code blocks (span
  // splitting there reads glitchy) and chrome like the time chip / copy button.
  function eligibleTextNodes(rootNode) {
    const out = [];
    const walker = document.createTreeWalker(rootNode, NodeFilter.SHOW_TEXT);
    let tn;
    while ((tn = walker.nextNode())) {
      if (!tn.nodeValue) continue;
      let ok = true;
      for (let p = tn.parentNode; p && p !== rootNode; p = p.parentNode) {
        if (p.tagName === "PRE"
          || (p.classList && (p.classList.contains("msg-time") || p.classList.contains("md-copy")))) {
          ok = false;
          break;
        }
      }
      if (ok) out.push(tn);
    }
    return out;
  }

  // Wrap the just-appended tail of the bubble in staggered reveal spans.
  // Rendered length ≈ raw delta length (markdown markers make it shorter);
  // covering a few extra chars only widens the fade, never breaks anything.
  function revealTail(node, delta) {
    if (!streamAnim) return;
    const nodes = eligibleTextNodes(node);
    const segments = [];
    let remaining = delta.length;
    for (let i = nodes.length - 1; i >= 0 && remaining > 0; i--) {
      const take = Math.min(nodes[i].nodeValue.length, remaining);
      segments.unshift({ tn: nodes[i], start: nodes[i].nodeValue.length - take });
      remaining -= take;
    }
    const plans = segments.map((s) => streamAnim.revealTokens(s.tn.nodeValue.slice(s.start)));
    const units = plans.reduce((sum, p) => sum + p.filter((tok) => !tok.space).length, 0);
    const step = streamAnim.revealStepMs(units);
    let unitIndex = 0;
    for (let k = 0; k < segments.length; k++) {
      const { tn, start } = segments[k];
      const frag = document.createDocumentFragment();
      const head = tn.nodeValue.slice(0, start);
      if (head) frag.appendChild(document.createTextNode(head));
      for (const tok of plans[k]) {
        if (tok.space) {
          frag.appendChild(document.createTextNode(tok.text));
        } else {
          const span = el("span", "sw", tok.text);
          span.style.animationDelay = `${Math.round(unitIndex * step)}ms`;
          unitIndex += 1;
          frag.appendChild(span);
        }
      }
      tn.parentNode.replaceChild(frag, tn);
    }
  }

  // The paw caret: a soft padding paw at the text tail while streaming, in
  // place of the gateway's terminal-style ▉ (stripped before painting).
  function setStreamCaret(node, on) {
    const existing = node.querySelector(".scaret");
    if (existing) existing.remove();
    if (!on) return;
    const caret = el("span", "scaret");
    caret.innerHTML = PAW_SVG;
    const nodes = eligibleTextNodes(node);
    const last = nodes[nodes.length - 1];
    if (last && last.parentNode) {
      last.parentNode.insertBefore(caret, last.nextSibling);
    } else {
      node.appendChild(caret);
    }
  }

  function clearStreamCarets() {
    msgs.querySelectorAll(".scaret").forEach((n) => n.remove());
  }

  // One streaming paint: repaint from raw, then soft-reveal what grew and
  // (while more is coming) keep the paw caret padding at the tail.
  function paintAssistantLive(node, raw, streaming) {
    const prev = node._raw || "";
    const delta = streamAnim ? streamAnim.appendedDelta(prev, raw) : null;
    paintAssistant(node, raw);
    if (delta && delta.trim()) revealTail(node, delta);
    setStreamCaret(node, Boolean(streaming));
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
    const label = card.classList.contains("relay")
      ? relayDecisionLabel(decision)
      : (decision === "allow" ? t("petChatApprovedNote", "已允许") : t("petChatDeniedNote", "已拒绝"));
    card.appendChild(el("div", "outcome", label));
    approvalCards.delete(id);
    scrollToBottom();
  }

  // System entries (gateway notices, Hermes tool progress, local status) are
  // ordinary assistant bubbles — same markdown pipeline, no separate visual
  // treatment. They register by mid so gateway edits (a progress bubble
  // accumulating lines) update the same bubble in place.
  function addSystemLine(text, isError, mid, ts) {
    endTrail();
    const node = el("div", `msg asst md${isError ? " error" : ""}`);
    node._ts = ts;
    paintAssistant(node, text);
    if (mid) relaySysNodes.set(mid, node);
    msgs.appendChild(node);
    scrollToBottom();
    return node;
  }

  function editSystemLine(mid, text) {
    const node = relaySysNodes.get(mid);
    if (node) { paintAssistant(node, text); scrollToBottom(); return; }
    addSystemLine(text, false, mid); // edit for a line we never saw → treat as new
  }

  // ── Hermes-relay message building ──

  // Relay text may end in the gateway's streaming cursor glyph; strip it and
  // let its presence drive our own caret + reveal instead.
  function splitRelayText(text) {
    return streamAnim ? streamAnim.splitStreamCursor(text) : { text, streaming: false };
  }

  function addRelayAssistant(mid, text, ts) {
    const { text: clean, streaming } = splitRelayText(text);
    const node = addAssistantText(clean, ts);
    if (streaming) setStreamCaret(node, true);
    if (mid) relayMsgNodes.set(mid, node);
    return node;
  }

  function editRelayAssistant(mid, text) {
    const node = relayMsgNodes.get(mid);
    if (!node) { addRelayAssistant(mid, text); return; } // edit for a message we never saw → treat as new
    const { text: clean, streaming } = splitRelayText(text);
    paintAssistantLive(node, clean, streaming);
    scrollToBottom();
  }

  function relayDecisionLabel(decision) {
    if (decision === "approve") return t("petChatRelayApprovedOnce", "已允许一次");
    if (decision === "approve-session") return t("petChatRelayApprovedSession", "本次会话已放行");
    if (decision === "approve-always") return t("petChatRelayApprovedAlways", "已永久放行");
    return t("petChatDeniedNote", "已拒绝");
  }

  // Hermes dangerous-command approval card. once/deny stay primary; the wider
  // grants hide behind a "more" disclosure so a sleepy click can't opt in
  // permanently (always writes Hermes's command_allowlist).
  function addRelayApprovalCard({ id, command, reason }) {
    endTrail();
    const card = el("div", "appr relay");
    card.appendChild(el("div", "q", t("petChatRelayApprovalTitle", "🐾 Hermes 想执行一条危险命令")));
    if (command) {
      const cmd = el("div", "cmd mono");
      cmd.textContent = command;
      card.appendChild(cmd);
    }
    if (reason) card.appendChild(el("div", "why", reason));
    const btns = el("div", "btns");
    const allowOnce = el("button", "allow", t("petChatRelayAllowOnce", "允许一次"));
    const deny = el("button", null, t("petChatDeny", "拒绝"));
    allowOnce.addEventListener("click", () => api.approve(id, "approve"));
    deny.addEventListener("click", () => api.approve(id, "deny"));
    btns.appendChild(allowOnce);
    btns.appendChild(deny);
    card.appendChild(btns);

    const more = el("details", "more");
    const moreSummary = el("summary", null, t("petChatRelayMore", "更多选项…"));
    more.appendChild(moreSummary);
    const moreBtns = el("div", "btns");
    const session = el("button", null, t("petChatRelayAllowSession", "本次会话都允许"));
    const always = el("button", "always", t("petChatRelayAllowAlways", "⚠ 永远允许这类命令"));
    session.addEventListener("click", () => api.approve(id, "approve-session"));
    always.addEventListener("click", () => api.approve(id, "approve-always"));
    moreBtns.appendChild(session);
    moreBtns.appendChild(always);
    more.appendChild(moreBtns);
    card.appendChild(more);

    msgs.appendChild(card);
    approvalCards.set(id, card);
    scrollToBottom();
    return card;
  }

  // Relay display history (role/text items persisted in main).
  function renderRelayHistory(items) {
    msgs.textContent = "";
    toolCards.clear();
    approvalCards.clear();
    relayMsgNodes.clear();
    relaySysNodes.clear();
    liveBlocks = new Map();
    pendingReceipts = [];
    endTrail();
    for (const item of items || []) {
      // Historical sends were all long since answered → straight to ✓✓.
      if (item.role === "user") addUserMessage(item.text, item.media, item.ts, true);
      else if (item.role === "asst") addRelayAssistant(item.mid, item.text, item.ts);
      else if (item.role === "sys") {
        // Approval prompts collapse to their headline; other system entries
        // (tool progress, notices) re-render in full as markdown.
        if (item.approval) {
          const headline = item.text.split("\n")[0];
          addSystemLine(headline.length > 200 ? `${headline.slice(0, 200)}…` : headline, false, null, item.ts);
        } else {
          addSystemLine(item.text, false, item.mid, item.ts);
        }
      }
    }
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
        setTyping(true); // pet is composing until the first block/token arrives
        liveBlocks = new Map();
        break;
      case "block-start":
        setTyping(false);
        markReceiptsDelivered(); // the brain is demonstrably composing
        if (payload.type === "text") {
          const node = addAssistantText("", Date.now());
          setStreamCaret(node, true); // paw pads in place until the first token
          liveBlocks.set(payload.index, node);
        } else if (payload.type === "thinking") {
          liveBlocks.set(payload.index, addThinking("", true));
        }
        break;
      case "text-delta": {
        const node = liveBlocks.get(payload.index);
        if (node) { paintAssistantLive(node, (node._raw || "") + payload.text, true); scrollToBottom(); }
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
        } else if (node) {
          setStreamCaret(node, false); // this block's tail is final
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
      case "window-appear":
        document.body.classList.remove("vanish");
        // Reflow so the entrance animation replays on a reused (hidden) window.
        void document.body.offsetWidth;
        document.body.classList.add("appear");
        setTimeout(() => document.body.classList.remove("appear"), 220);
        break;
      case "window-vanish":
        document.body.classList.remove("appear");
        document.body.classList.add("vanish");
        break;
      case "relay-status":
        // chat-window follows up with a full state resend; nothing to paint here
        break;
      case "relay-typing":
        markReceiptsDelivered(); // gateway is typing → it has the message
        setTyping(true);
        break;
      case "relay-asst":
        markReceiptsDelivered();
        setTyping(false);
        addRelayAssistant(payload.mid, payload.text, Date.now());
        wakePresence(); // a fresh reply un-fades the receded window
        break;
      case "collapse-state":
        applyCollapsedState(payload.collapsed);
        break;
      case "ghost-state":
        applyGhostState(payload.on);
        break;
      // Files dropped on the pet body (main forwards their paths): same
      // routing as drop-to-chat on the window itself.
      case "attach-paths":
        takeAttachmentPaths((payload && payload.paths) || []);
        break;
      case "relay-asst-edit":
        markReceiptsDelivered();
        setTyping(false);
        editRelayAssistant(payload.mid, payload.text);
        break;
      case "relay-sys":
        markReceiptsDelivered();
        addSystemLine(payload.text, false, payload.mid, Date.now());
        break;
      case "relay-sys-edit":
        markReceiptsDelivered();
        editSystemLine(payload.mid, payload.text);
        break;
      case "relay-approval":
        markReceiptsDelivered();
        addRelayApprovalCard(payload);
        break;
      case "turn-done":
        setRunning(false);
        break;
      case "turn-aborted":
        setRunning(false);
        clearStreamCarets(); // no further edits will repaint these bubbles
        addSystemLine(t("petChatAborted", "已停止"), false);
        break;
      case "turn-error":
        setRunning(false);
        clearStreamCarets();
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
    brain = state.brain === "hermes" ? "hermes" : "direct";
    // Skin follows the active pet theme; unknown/custom themes fall back to the
    // dark "clawd" base so the panel is always legible.
    win.dataset.skin = KNOWN_SKINS.has(state.themeId) ? state.themeId : "clawd";
    win.dataset.brain = brain;
    if (currentAgent === "clawd") {
      document.getElementById("title").textContent = t("petChatTitle", "Clawd");
    }
    document.getElementById("connectHint").textContent = t("petChatConnectHint",
      "用你的 Claude 订阅登录,就可以和宠物聊天了");
    document.getElementById("btnConnect").textContent = t("petChatConnect", "连接 Claude");
    document.getElementById("pasteHint").textContent = t("petChatPasteHint",
      "浏览器完成授权后,把页面上的代码粘贴到这里");
    pasteInput.placeholder = "code#state";
    document.getElementById("btnPasteDone").textContent = t("petChatConnectDone", "完成连接");
    document.getElementById("btnDisconnect").textContent = t("petChatDisconnect", "断开");
    input.placeholder = brain === "hermes"
      ? t("petChatInputPlaceholderHermes", "和 Hermes 说点什么…")
      : t("petChatInputPlaceholder", "说点什么…");
    document.getElementById("attach").title = t("petChatAttach", "附件");
    document.getElementById("btnCollapse").title = railCollapsed
      ? t("petChatExpand", "展开") : t("petChatCollapseRail", "收成侧栏");
    document.getElementById("btnGhost").title = ghostMode
      ? t("petChatGhostOff", "退出穿透") : t("petChatGhost", "穿透模式");
    document.getElementById("lvBack").title = t("petChatLinkBack", "返回");
    document.getElementById("lvOpenExt").title = t("petChatLinkOpenBrowser", "在浏览器打开");
    document.getElementById("lvMin").title = t("petChatLinkCollapse", "收起");
    document.getElementById("lvClose").title = t("petChatLinkClose", "关闭");
    document.getElementById("lpClose").title = t("petChatLinkClose", "关闭");
    document.getElementById("linkPill").title = t("petChatLinkExpand", "展开");
    lvSyncUaButton(); // tooltip is language-dependent
    renderAppPill(); // pinned-app hint line is language-dependent

    if (brain === "hermes") {
      // Hermes owns model choice; the footer button becomes the brain badge.
      modelLabel.textContent = t("petChatBrainHermes", "🧠 Hermes");
      closeModelPop();
    } else {
      renderModels(state.models || [], state.model, state.reasoningLevels || [], state.effort);
      closeSlashPop(); // brain switched away mid-draft: the menu vocabulary is gone
    }

    // With Hermes connected the chat is usable without the Claude OAuth login.
    const chatReady = brain === "hermes" || state.connected;
    win.dataset.view = chatReady ? "chat" : "connect";
    if (chatReady) {
      if (brain === "hermes") renderRelayHistory(state.relayMessages || []);
      else renderHistory(state.messages || []);
      setRunning(Boolean(state.running));
      input.focus();
    }
  }

  // ── wiring ──

  let sendInFlight = false; // guards double-Enter while a window capture awaits

  async function submit() {
    closeSlashPop();
    if (running) { api.stop(); return; }
    if (sendInFlight) return;
    let text = input.value.trim();
    const media = pendingAttachments.slice();
    // A pinned app window alone is a sendable message — the screenshot (added
    // below, at capture time) IS the content.
    if (!text && !media.length && !pinnedAppWindow) return;
    // Fold the staged quote in as a markdown blockquote — the wire format the
    // agent reads; the bubble renders it back as a quote block.
    if (pendingQuote) {
      const quoted = pendingQuote.raw.split("\n").map((line) => `> ${line}`).join("\n");
      text = text ? `${quoted}\n\n${text}` : quoted;
      clearQuote();
    }
    input.value = "";
    pendingAttachments = [];
    renderAttachStrip();
    autoGrow();
    // Work-with-apps: while a window is pinned, every send grabs its CURRENT
    // pixels (Codex behavior) — a stale screenshot is worse than none.
    if (pinnedAppWindow) {
      sendInFlight = true;
      let shotPath = "";
      try { shotPath = await api.captureAppWindow(pinnedAppWindow.id); } catch {}
      sendInFlight = false;
      if (shotPath) {
        media.push({ path: shotPath, mime: "image/png" });
      } else {
        // Window gone (closed / permission revoked): unpin and say so rather
        // than silently sending a message that claims to show something.
        const gone = pinnedAppWindow.name;
        unpinAppWindow();
        addSystemLine(
          t("petChatAppCaptureFailed", "没能截到「{name}」的画面，本条消息未带截图").replace("{name}", gone),
          true,
        );
      }
    }
    if (!text && !media.length) return; // screenshot-only send whose capture failed
    addUserMessage(text, media.map((m) => m.path), Date.now());
    api.send(media.length ? { text, media } : text);
  }

  // Telegram-style composer growth: expand to fit every line — no inner
  // scrollbar — and only cap (then scroll) near half the window height so the
  // conversation always keeps some room.
  function autoGrow() {
    input.style.height = "auto";
    const cap = Math.max(92, Math.round(window.innerHeight * 0.45));
    const wanted = input.scrollHeight;
    input.style.height = `${Math.min(wanted, cap)}px`;
    input.classList.toggle("capped", wanted > cap);
  }
  window.addEventListener("resize", autoGrow);

  // ── presence modes: idle fade / collapse-to-rail / ghost click-through ──

  // Idle fade: when the window is blurred and the pointer has left it for a
  // while, recede to 55% opacity; focus, hover, or fresh activity restores.
  const FADE_DELAY_MS = 8000;
  let fadeTimer = null;
  let pointerInside = false;

  function wakePresence() {
    document.body.classList.remove("idle-fade");
    armPresence();
  }

  function armPresence() {
    clearTimeout(fadeTimer);
    fadeTimer = setTimeout(() => {
      if (!document.hasFocus() && !pointerInside && win.dataset.view === "chat") {
        document.body.classList.add("idle-fade");
      }
    }, FADE_DELAY_MS);
  }

  document.addEventListener("mouseenter", () => { pointerInside = true; wakePresence(); });
  document.addEventListener("mouseleave", () => { pointerInside = false; armPresence(); });
  window.addEventListener("focus", wakePresence);
  window.addEventListener("blur", armPresence);
  armPresence();

  // Collapse-to-rail: main narrows the actual window; we just reflect state.
  const btnCollapse = document.getElementById("btnCollapse");
  let railCollapsed = false;
  btnCollapse.addEventListener("click", () => api.collapseToggle());

  function applyCollapsedState(collapsed) {
    railCollapsed = !!collapsed;
    win.dataset.collapsed = railCollapsed ? "1" : "";
    btnCollapse.title = railCollapsed
      ? t("petChatExpand", "展开")
      : t("petChatCollapseRail", "收成侧栏");
  }

  // Ghost: clicks fall through to the app underneath; while ignored, main
  // still forwards mousemove, so we flip the window solid whenever the
  // pointer crosses the titlebar / rail (the exit affordances).
  const btnGhost = document.getElementById("btnGhost");
  let ghostMode = false;
  let ghostSolid = null;
  btnGhost.addEventListener("click", () => api.setGhost(!ghostMode));

  function applyGhostState(on) {
    ghostMode = !!on;
    ghostSolid = null;
    document.body.classList.toggle("ghost", ghostMode);
    btnGhost.classList.toggle("on", ghostMode);
    btnGhost.title = ghostMode
      ? t("petChatGhostOff", "退出穿透")
      : t("petChatGhost", "穿透模式");
  }

  document.addEventListener("mousemove", (ev) => {
    if (!ghostMode) return;
    const solid = !!(ev.target && ev.target.closest && ev.target.closest(".titlebar, .agent-rail"));
    if (solid !== ghostSolid) {
      ghostSolid = solid;
      api.setGhostSolid(solid);
    }
  });

  // ── agent rail: web AI providers as sibling tabs beside the native pet
  // chat. The list is user data (localStorage), seeded with four defaults —
  // adding one is just a name + URL; right-click an avatar to remove it.
  // Each agent runs in its own persistent <webview> partition (login survives
  // restarts); views are created lazily on first visit and kept alive so
  // switching back is instant. The UA drops the Electron/app tokens — Google
  // blocks sign-in from UAs that look embedded.
  const AGENT_STORE_KEY = "clawd-web-agents";
  const DEFAULT_WEB_AGENTS = [
    { id: "chatgpt", label: "ChatGPT", url: "https://chatgpt.com/", color: "#10a37f" },
    { id: "kimi", label: "Kimi", url: "https://www.kimi.com/", color: "#5561f5" },
    { id: "gemini", label: "Gemini", url: "https://gemini.google.com/", color: "#4285f4" },
    { id: "yuanbao", label: "元宝", url: "https://yuanbao.tencent.com/", color: "#0052d9" },
  ];
  const AGENT_COLORS = ["#e0913f", "#59b07f", "#8e6bd6", "#c4574e", "#3aa3a0", "#5b6472"];
  const agentRail = document.getElementById("agentRail");
  const agentWeb = document.getElementById("agentWeb");
  const agentPop = document.getElementById("agentPop");
  const CLEAN_UA = navigator.userAgent
    .replace(/\s?Electron\/\S+/, "")
    .replace(/\s?clawd-on-desk\/\S+/, "");
  let currentAgent = "clawd";

  function validAgent(a) {
    return a && typeof a === "object"
      && /^[a-z0-9-]+$/.test(String(a.id || ""))
      && typeof a.label === "string" && a.label
      && /^https?:\/\//i.test(String(a.url || ""));
  }

  function loadWebAgents() {
    try {
      const raw = JSON.parse(localStorage.getItem(AGENT_STORE_KEY));
      if (Array.isArray(raw)) return raw.filter(validAgent);
    } catch {}
    return DEFAULT_WEB_AGENTS.slice();
  }

  let webAgents = loadWebAgents();

  function saveWebAgents() {
    try { localStorage.setItem(AGENT_STORE_KEY, JSON.stringify(webAgents)); } catch {}
  }

  function agentById(id) {
    return webAgents.find((a) => a.id === id) || null;
  }

  // Chip text: first char for CJK names, else up to 3 latin chars.
  function agentInitials(label) {
    const s = String(label).trim();
    if (/^[⺀-鿿豈-﫿]/.test(s)) return s.slice(0, 1);
    return s.replace(/[^A-Za-z0-9]/g, "").slice(0, 3) || s.slice(0, 1);
  }

  function ensureAgentView(id) {
    const agent = agentById(id);
    let view = agentWeb.querySelector(`webview[data-agent-id="${id}"]`);
    if (!view && agent) {
      view = document.createElement("webview");
      view.dataset.agentId = id;
      view.setAttribute("partition", `persist:webagent-${id}`);
      view.setAttribute("useragent", CLEAN_UA);
      // OAuth logins (claude.ai, Google) open popup windows that postMessage
      // back to their opener; main shapes and hardens them in did-attach-webview.
      view.setAttribute("allowpopups", "");
      view.setAttribute("src", agent.url);
      agentWeb.appendChild(view);
    }
    return view;
  }

  function switchAgent(id) {
    if (id !== "clawd" && !agentById(id)) return;
    if (railCollapsed) api.collapseToggle(); // picking from the rail re-expands
    currentAgent = id;
    win.dataset.agent = id;
    agentRail.querySelectorAll("[data-agent-pick]").forEach((b) => {
      b.classList.toggle("sel", b.dataset.agentPick === id);
    });
    if (id === "clawd") {
      document.getElementById("title").textContent = t("petChatTitle", "Clawd");
      input.focus();
    } else {
      ensureAgentView(id);
      document.getElementById("title").textContent = agentById(id).label;
    }
    agentWeb.querySelectorAll("webview").forEach((v) => {
      v.classList.toggle("active", v.dataset.agentId === id);
    });
  }

  function removeAgent(id) {
    const view = agentWeb.querySelector(`webview[data-agent-id="${id}"]`);
    if (view) view.remove();
    webAgents = webAgents.filter((a) => a.id !== id);
    saveWebAgents();
    renderAgentRail();
    if (currentAgent === id) switchAgent("clawd");
  }

  function openAgentMenu(agent, ev) {
    msgMenu.textContent = "";
    const del = el("button", null, `${t("petChatRemoveAgent", "删除")} ${agent.label}`);
    del.addEventListener("click", () => { closeMsgMenu(); removeAgent(agent.id); });
    msgMenu.appendChild(del);
    msgMenu.classList.add("open");
    const x = Math.max(8, Math.min(ev.clientX, window.innerWidth - msgMenu.offsetWidth - 8));
    const y = Math.max(8, Math.min(ev.clientY, window.innerHeight - msgMenu.offsetHeight - 8));
    msgMenu.style.left = `${x}px`;
    msgMenu.style.top = `${y}px`;
  }

  function closeAgentPop() {
    agentPop.classList.remove("open");
  }

  function openAgentPop(anchor) {
    const nameInput = document.getElementById("agentPopName");
    const urlInput = document.getElementById("agentPopUrl");
    nameInput.value = "";
    urlInput.value = "";
    nameInput.placeholder = t("petChatAgentName", "名称");
    urlInput.placeholder = t("petChatAgentUrl", "网址");
    document.getElementById("agentPopAdd").textContent = t("petChatAgentAdd", "添加");
    agentPop.classList.add("open");
    const r = anchor.getBoundingClientRect();
    agentPop.style.left = `${Math.min(r.right + 6, window.innerWidth - agentPop.offsetWidth - 8)}px`;
    agentPop.style.top = `${Math.max(8, Math.min(r.top, window.innerHeight - agentPop.offsetHeight - 8))}px`;
    nameInput.focus();
  }

  function submitAgentPop() {
    const label = document.getElementById("agentPopName").value.trim();
    let url = document.getElementById("agentPopUrl").value.trim();
    if (!label || !url) return;
    if (!/^https?:\/\//i.test(url)) url = `https://${url}`;
    if (!/^https?:\/\/[^\s]+\.[^\s]+/i.test(url)) return;
    const agent = {
      id: `c${Date.now().toString(36)}`,
      label,
      url,
      color: AGENT_COLORS[webAgents.length % AGENT_COLORS.length],
    };
    webAgents.push(agent);
    saveWebAgents();
    renderAgentRail();
    closeAgentPop();
    switchAgent(agent.id);
  }

  function renderAgentRail() {
    agentRail.textContent = "";
    const clawdBtn = el("button", "ra-clawd");
    clawdBtn.dataset.agentPick = "clawd";
    clawdBtn.title = "Clawd";
    clawdBtn.innerHTML = PAW_SVG;
    clawdBtn.addEventListener("click", () => switchAgent("clawd"));
    agentRail.appendChild(clawdBtn);
    for (const agent of webAgents) {
      const btn = el("button", null, agentInitials(agent.label));
      btn.dataset.agentPick = agent.id;
      btn.title = agent.label;
      btn.style.background = agent.color || AGENT_COLORS[0];
      btn.addEventListener("click", () => switchAgent(agent.id));
      btn.addEventListener("contextmenu", (ev) => {
        ev.preventDefault();
        ev.stopPropagation();
        openAgentMenu(agent, ev);
      });
      agentRail.appendChild(btn);
    }
    const addBtn = el("button", "ra-add", "+");
    addBtn.title = t("petChatAddAgent", "添加 Agent");
    addBtn.addEventListener("click", (ev) => {
      ev.stopPropagation();
      if (agentPop.classList.contains("open")) closeAgentPop();
      else openAgentPop(addBtn);
    });
    agentRail.appendChild(addBtn);
    agentRail.querySelectorAll("[data-agent-pick]").forEach((b) => {
      b.classList.toggle("sel", b.dataset.agentPick === currentAgent);
    });
  }

  document.getElementById("agentPopAdd").addEventListener("click", submitAgentPop);
  agentPop.addEventListener("keydown", (ev) => {
    if (ev.key === "Enter") { ev.preventDefault(); submitAgentPop(); }
  });
  agentPop.addEventListener("click", (ev) => ev.stopPropagation());
  renderAgentRail();

  // The composer floats over the canvas as a glass bar; keep the message list
  // inset in sync with its (variable) height so the last bubble stays visible.
  const composer = document.getElementById("composer");
  if (composer && typeof ResizeObserver === "function") {
    const syncComposerInset = () => {
      const atBottom = msgs.scrollTop + msgs.clientHeight >= msgs.scrollHeight - 40;
      msgs.style.paddingBottom = `${composer.offsetHeight + 8}px`;
      if (atBottom) scrollToBottom(); // don't yank a reader who scrolled up
    };
    new ResizeObserver(syncComposerInset).observe(composer);
    syncComposerInset();
  }

  // ── slash-command menu: typing "/" while the Hermes brain drives pops the
  // gateway command list (chat-slash-commands.js). Direct mode has no slash
  // vocabulary, so the menu never opens there. Unmatched "/xxx" drafts still
  // send verbatim — the menu is discovery, not a gate.

  let slashItems = [];
  let slashSel = 0;

  function slashOpen() {
    return slashPop.classList.contains("open");
  }

  function closeSlashPop() {
    slashPop.classList.remove("open");
    slashPop.textContent = "";
    slashItems = [];
    slashSel = 0;
  }

  // Picking a command mirrors Telegram's "/" menu: argument-less commands send
  // immediately; arg-taking ones (or a pick while a turn is running) leave the
  // draft open for the user to finish.
  function pickSlash(cmd) {
    closeSlashPop();
    if (!cmd.args && !running) {
      input.value = `/${cmd.name}`;
      submit();
      return;
    }
    input.value = `/${cmd.name} `;
    autoGrow();
    input.focus();
  }

  // Telegram-style rows: paw icon chip, then "/command [args]" over a muted
  // one-line description.
  function renderSlashPop() {
    slashPop.textContent = "";
    slashItems.forEach((cmd, i) => {
      const btn = el("button");
      if (i === slashSel) btn.classList.add("sel");
      const icon = el("span", "ci");
      icon.innerHTML = PAW_SVG;
      btn.appendChild(icon);
      const body = el("div", "cb");
      const row = el("div", "cr");
      row.appendChild(el("span", "cn", `/${cmd.name}`));
      if (cmd.args) row.appendChild(el("span", "ca", cmd.args));
      body.appendChild(row);
      body.appendChild(el("div", "cd", cmd.description));
      btn.appendChild(body);
      // mousedown (not click) so the composer never loses focus on pick
      btn.addEventListener("mousedown", (ev) => { ev.preventDefault(); pickSlash(cmd); });
      slashPop.appendChild(btn);
    });
    slashPop.classList.toggle("open", slashItems.length > 0);
  }

  function moveSlashSel(delta) {
    if (!slashItems.length) return;
    slashSel = (slashSel + delta + slashItems.length) % slashItems.length;
    renderSlashPop();
    const sel = slashPop.children[slashSel];
    if (sel && typeof sel.scrollIntoView === "function") sel.scrollIntoView({ block: "nearest" });
  }

  function updateSlashPop() {
    if (brain !== "hermes") { closeSlashPop(); return; }
    slashItems = slashApi.filterHermesCommands(input.value);
    slashSel = 0;
    renderSlashPop();
  }

  sendBtn.addEventListener("click", submit);
  input.addEventListener("keydown", (ev) => {
    if (slashOpen() && !ev.isComposing) {
      if (ev.key === "ArrowDown") { ev.preventDefault(); moveSlashSel(1); return; }
      if (ev.key === "ArrowUp") { ev.preventDefault(); moveSlashSel(-1); return; }
      if (ev.key === "Tab") {
        ev.preventDefault();
        const cmd = slashItems[slashSel];
        if (cmd) { closeSlashPop(); input.value = `/${cmd.name} `; autoGrow(); }
        return;
      }
      if (ev.key === "Enter" && !ev.shiftKey) {
        ev.preventDefault();
        const cmd = slashItems[slashSel];
        if (cmd) pickSlash(cmd);
        return;
      }
      if (ev.key === "Escape") {
        ev.preventDefault();
        ev.stopPropagation();
        closeSlashPop();
        return;
      }
    }
    if (ev.key === "Enter" && !ev.shiftKey && !ev.isComposing) {
      ev.preventDefault();
      submit();
    }
  });
  input.addEventListener("input", () => {
    autoGrow();
    updateSlashPop();
  });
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
    if (brain === "hermes") return; // badge, not a picker, while Hermes drives
    modelPop.classList.toggle("open");
  });
  document.addEventListener("click", (ev) => {
    if (!modelPop.contains(ev.target) && ev.target !== modelBtn) closeModelPop();
    if (!slashPop.contains(ev.target) && ev.target !== input) closeSlashPop();
    if (!msgMenu.contains(ev.target)) closeMsgMenu();
    if (!attachPop.contains(ev.target) && ev.target !== attachBtn) closeAttachPop();
    if (!winPick.contains(ev.target) && ev.target !== attachBtn) closeWinPick();
    if (!agentPop.contains(ev.target)) closeAgentPop();
  });
  document.addEventListener("keydown", (ev) => {
    if (ev.key === "Escape") {
      if (lightbox.classList.contains("on")) { closeLightbox(); return; }
      if (linkPreviewOpen()) { collapseLinkPreview(); return; } // Telegram: Esc minimizes, × closes
      closeModelPop(); closeMsgMenu(); closeAttachPop(); closeWinPick(); closeAgentPop(); clearQuote();
    }
  });

  // ── image lightbox: any thumbnail (bubble / attach strip / quote bar)
  // zooms into a frosted-glass overlay; click anywhere, ×, or Esc closes.
  const lightbox = document.getElementById("lightbox");
  const lightboxImg = document.getElementById("lightboxImg");

  function openLightbox(src) {
    if (!src) return;
    lightboxImg.src = src;
    lightbox.classList.add("on");
  }

  function closeLightbox() {
    lightbox.classList.remove("on");
    lightboxImg.removeAttribute("src");
  }

  lightbox.addEventListener("click", closeLightbox);
  document.getElementById("lightboxClose").addEventListener("click", closeLightbox);
  document.addEventListener("click", (ev) => {
    const img = ev.target.closest(".msg-img, .att-chip img, .quote-thumb");
    if (img && img.src) openLightbox(img.src);
  });

  // ── in-window link preview: markdown links open a Telegram-style bottom
  // sheet hosting a locked-down <webview> (policy lives in main:
  // will-attach-webview / did-attach-webview). Collapse slides the sheet
  // offscreen — the page keeps living — and leaves a pill above the composer;
  // the system browser stays one tap away via the open-external button.
  const linkview = document.getElementById("linkview");
  const lvBody = document.getElementById("lvBody");
  const lvTitle = document.getElementById("lvTitle");
  const lvHost = document.getElementById("lvHost");
  const lvBack = document.getElementById("lvBack");
  const linkPill = document.getElementById("linkPill");
  const lpTitle = document.getElementById("lpTitle");
  const lpHost = document.getElementById("lpHost");
  const lvUaBtn = document.getElementById("lvUa");
  let lvView = null; // the <webview> guest, created on first open
  let lvUrl = "";

  // Device flavor: responsive sites already follow the webview's width, but
  // UA-sniffing sites need a phone UA to serve their mobile layout. "auto"
  // picks by sheet width when a link opens; the head button forces either way
  // (recreating the guest, like a real browser's "request desktop site").
  const LV_MOBILE_MAX_WIDTH = 640;
  const LV_MOBILE_UA = "Mozilla/5.0 (iPhone; CPU iPhone OS 17_5 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.5 Mobile/15E148 Safari/604.1";
  const LV_PHONE_SVG = '<svg viewBox="0 0 24 24"><rect x="7" y="2" width="10" height="20" rx="2"/><line x1="11" y1="18" x2="13" y2="18"/></svg>';
  const LV_DESKTOP_SVG = '<svg viewBox="0 0 24 24"><rect x="2" y="3" width="20" height="14" rx="2"/><line x1="8" y1="21" x2="16" y2="21"/><line x1="12" y1="17" x2="12" y2="21"/></svg>';
  let lvUaMode = "auto"; // "auto" | "mobile" | "desktop" (manual override wins until close)
  let lvViewMobile = false; // UA flavor the live guest was created with

  function lvWantsMobile() {
    if (lvUaMode === "mobile") return true;
    if (lvUaMode === "desktop") return false;
    return window.innerWidth < LV_MOBILE_MAX_WIDTH;
  }

  // The button shows the current flavor; its tooltip names the other one.
  function lvSyncUaButton() {
    const mobile = lvView ? lvViewMobile : lvWantsMobile();
    lvUaBtn.innerHTML = mobile ? LV_PHONE_SVG : LV_DESKTOP_SVG;
    lvUaBtn.title = mobile
      ? t("petChatLinkUaDesktop", "切换到电脑版")
      : t("petChatLinkUaMobile", "切换到手机版");
  }

  function linkPreviewOpen() {
    return linkview.classList.contains("on");
  }

  function lvHostOf(url) {
    try { return new URL(url).host; } catch { return ""; }
  }

  // One source of truth for both headers (sheet head + collapsed pill).
  function lvSetMeta(title, url) {
    if (url) lvUrl = url;
    const label = title || lvUrl;
    const host = lvHostOf(lvUrl);
    lvTitle.textContent = label;
    lvHost.textContent = host;
    lpTitle.textContent = label;
    lpHost.textContent = host;
  }

  function lvSyncBack() {
    lvBack.disabled = !(lvView && typeof lvView.canGoBack === "function" && lvView.canGoBack());
  }

  function ensureLinkView(href) {
    if (lvView) return lvView;
    const view = document.createElement("webview");
    view.setAttribute("partition", "persist:linkpreview"); // must match chat-window.js
    lvViewMobile = lvWantsMobile();
    if (lvViewMobile) view.setAttribute("useragent", LV_MOBILE_UA);
    view.setAttribute("src", href);
    view.addEventListener("page-title-updated", (ev) => lvSetMeta(ev.title, null));
    view.addEventListener("did-navigate", (ev) => {
      if (ev.url && ev.url !== "about:blank") lvSetMeta("", ev.url);
      lvSyncBack();
    });
    view.addEventListener("did-navigate-in-page", lvSyncBack);
    view.addEventListener("did-start-loading", () => linkview.classList.add("loading"));
    view.addEventListener("did-stop-loading", () => {
      linkview.classList.remove("loading");
      lvSyncBack();
    });
    view.addEventListener("did-fail-load", (ev) => {
      if (ev.errorCode === -3) return; // navigation aborted (e.g. redirects)
      linkview.classList.remove("loading");
      lvSetMeta(t("petChatLinkLoadFailed", "页面加载失败"), null);
    });
    lvBody.appendChild(view);
    lvView = view;
    lvSyncUaButton();
    return view;
  }

  // Tear the guest out and rebuild it at `url` with the current UA flavor.
  // History is lost — the same trade real browsers make on "request desktop
  // site" — because a UA change only applies to fresh guests.
  function recreateLinkView(url) {
    const view = lvView;
    lvView = null;
    if (view) view.remove();
    ensureLinkView(url);
    lvSyncBack();
  }

  function openLinkPreview(href) {
    const url = String(href || "");
    if (!/^https?:\/\//i.test(url)) return; // markdown only emits http(s), but stay strict
    linkPill.classList.remove("on");
    lvSetMeta("", url);
    if (lvView && lvViewMobile !== lvWantsMobile()) {
      recreateLinkView(url); // e.g. window widened since the guest was created
    } else if (lvView) {
      try { lvView.src = url; } catch {}
    } else {
      ensureLinkView(url);
    }
    linkview.classList.add("on");
  }

  function collapseLinkPreview() {
    if (!lvView) return;
    linkview.classList.remove("on");
    linkPill.classList.add("on");
  }

  function expandLinkPreview() {
    if (!lvView) return;
    linkPill.classList.remove("on");
    linkview.classList.add("on");
  }

  function closeLinkPreview() {
    linkview.classList.remove("on", "loading");
    linkPill.classList.remove("on");
    const view = lvView;
    lvView = null;
    lvUrl = "";
    lvUaMode = "auto"; // a manual flavor override doesn't outlive the session
    lvSyncBack();
    lvSyncUaButton();
    // Let the slide-down finish before tearing the guest out of the DOM.
    if (view) setTimeout(() => view.remove(), 300);
  }

  lvBack.addEventListener("click", () => {
    if (lvView && typeof lvView.canGoBack === "function" && lvView.canGoBack()) lvView.goBack();
  });
  lvUaBtn.addEventListener("click", () => {
    const nextMobile = !(lvView ? lvViewMobile : lvWantsMobile());
    lvUaMode = nextMobile ? "mobile" : "desktop";
    lvSyncUaButton();
    if (!lvView) return;
    const url = (typeof lvView.getURL === "function" && lvView.getURL()) || lvUrl;
    if (url) recreateLinkView(url);
  });
  document.getElementById("lvOpenExt").addEventListener("click", () => {
    if (lvUrl) api.openExternal(lvUrl);
  });
  document.getElementById("lvMin").addEventListener("click", collapseLinkPreview);
  document.getElementById("lvClose").addEventListener("click", closeLinkPreview);
  document.getElementById("lpClose").addEventListener("click", (ev) => {
    ev.stopPropagation(); // the pill itself expands; × must not
    closeLinkPreview();
  });
  linkPill.addEventListener("click", expandLinkPreview);
  lvSyncUaButton(); // first paint, before any state arrives

  // ── quote-reply bar (Telegram-style): the quoted message waits as a preview
  // strip pinned above the composer — accent spine, "回复 <名字>", one-line
  // excerpt (or thumbnail + N 张照片), × to cancel — and is prepended to the
  // outgoing text as a markdown blockquote on send.
  const quoteBar = document.getElementById("quoteBar");
  const QUOTE_CAP = 600;
  let pendingQuote = null; // { raw, from, thumb, photoCount }

  function clearQuote() {
    pendingQuote = null;
    quoteBar.classList.remove("on");
    quoteBar.textContent = "";
  }

  function setQuote(target) {
    const raw = rawTextOf(target);
    const imgs = target.querySelectorAll(".msg-img");
    const from = target.classList.contains("user")
      ? t("petChatYou", "你")
      : (document.getElementById("title").textContent.replace(/^🐾\s*/, "").trim() || "Clawd");
    pendingQuote = {
      raw: raw.length > QUOTE_CAP ? `${raw.slice(0, QUOTE_CAP)}…` : raw,
      from,
      thumb: imgs.length ? imgs[0].src : null,
      photoCount: imgs.length,
    };
    quoteBar.textContent = "";
    if (pendingQuote.thumb) {
      const thumb = document.createElement("img");
      thumb.className = "quote-thumb";
      thumb.src = pendingQuote.thumb;
      thumb.alt = "";
      quoteBar.appendChild(thumb);
    }
    const body = el("div", "quote-body");
    body.appendChild(el("div", "quote-from", `${t("petChatReplyTo", "回复")} ${from}`));
    const excerpt = pendingQuote.photoCount && !raw.trim()
      ? t("petChatNPhotos", "{n} 张照片").replace("{n}", pendingQuote.photoCount)
      : (raw.split("\n").find((l) => l.trim()) || "").trim();
    body.appendChild(el("div", "quote-excerpt", excerpt));
    quoteBar.appendChild(body);
    const close = el("button", "quote-close", "×");
    close.addEventListener("click", clearQuote);
    quoteBar.appendChild(close);
    quoteBar.classList.add("on");
    input.focus();
  }

  // ── message context menu: right-click a bubble for copy / quote-reply.
  // (In-DOM menu — a native OS menu can't be themed on this frameless panel.)
  const msgMenu = document.getElementById("msgMenu");

  function closeMsgMenu() {
    msgMenu.classList.remove("open");
    msgMenu.textContent = "";
  }

  function rawTextOf(node) {
    return node._raw != null ? node._raw : node.textContent;
  }

  msgs.addEventListener("contextmenu", (ev) => {
    const target = ev.target.closest(".msg");
    if (!target) return;
    ev.preventDefault();
    msgMenu.textContent = "";

    const copyBtn = el("button", null, t("petChatCopyText", "拷贝文本"));
    copyBtn.addEventListener("click", () => {
      closeMsgMenu();
      if (navigator.clipboard) navigator.clipboard.writeText(rawTextOf(target)).catch(() => {});
    });
    msgMenu.appendChild(copyBtn);

    const quoteBtn = el("button", null, t("petChatQuoteReply", "引用回复"));
    quoteBtn.addEventListener("click", () => {
      closeMsgMenu();
      setQuote(target);
    });
    msgMenu.appendChild(quoteBtn);

    msgMenu.classList.add("open");
    const x = Math.max(8, Math.min(ev.clientX, window.innerWidth - msgMenu.offsetWidth - 8));
    const y = Math.max(8, Math.min(ev.clientY, window.innerHeight - msgMenu.offsetHeight - 8));
    msgMenu.style.left = `${x}px`;
    msgMenu.style.top = `${y}px`;
  });

  // ── drop-to-chat: dragging files onto the window quotes their paths into
  // the input, so "聊聊这个文件" is one drag away (Hermes reads local paths).
  let dragDepth = 0;
  document.addEventListener("dragover", (ev) => {
    ev.preventDefault();
    ev.dataTransfer.dropEffect = "copy";
  });
  document.addEventListener("dragenter", (ev) => {
    ev.preventDefault();
    dragDepth += 1;
    win.classList.add("dropping");
  });
  document.addEventListener("dragleave", () => {
    dragDepth = Math.max(0, dragDepth - 1);
    if (dragDepth === 0) win.classList.remove("dropping");
  });
  // Dropped-path triage: normal files keep their ORIGINAL path (no duplicate
  // storage; agent edits hit the real file). But drags from Photos-like apps
  // resolve to TCC-protected temp paths only this drop target can read, and
  // only during the drag — those get their bytes stashed into an app-owned
  // copy by the main process. The File object must be read here, while the
  // drop grant is still alive.
  async function ingestDroppedFile(file) {
    const p = api.pathForFile(file);
    try {
      if (p && await api.checkPath(p)) return p;
      const bytes = new Uint8Array(await file.arrayBuffer());
      const stashed = await api.stashFile(file.name, bytes);
      if (stashed) return stashed;
    } catch {}
    return p; // degraded: an iffy path still beats silently dropping the file
  }

  document.addEventListener("drop", async (ev) => {
    ev.preventDefault();
    dragDepth = 0;
    win.classList.remove("dropping");
    const files = Array.from((ev.dataTransfer && ev.dataTransfer.files) || []);
    if (!files.length) return;
    const paths = (await Promise.all(files.map(ingestDroppedFile))).filter(Boolean);
    if (paths.length) takeAttachmentPaths(paths);
  });

  // ── attach menu: paperclip → native file picker → paths into the composer.
  // Hermes runs on this machine, so a local path is as good as an upload;
  // this is the click-flow twin of drop-to-chat above.
  const attachBtn = document.getElementById("attach");
  const attachPop = document.getElementById("attachPop");
  const ATTACH_MEDIA_SVG = '<svg viewBox="0 0 24 24"><rect x="3" y="3" width="18" height="18" rx="2"/><circle cx="8.5" cy="8.5" r="1.5"/><path d="m21 15-5-5L5 21"/></svg>';
  const ATTACH_FILE_SVG = '<svg viewBox="0 0 24 24"><path d="M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8z"/><polyline points="14 2 14 8 20 8"/></svg>';

  function insertPathsIntoInput(paths) {
    if (!paths || !paths.length) return;
    const prefix = input.value && !input.value.endsWith("\n") ? `${input.value}\n` : input.value;
    input.value = `${prefix}${paths.join("\n")}\n`;
    autoGrow();
    input.focus();
  }

  // Staged attachments: picked/dropped files wait as thumbnails above the
  // composer and go out WITH the next send as real media (relay media_urls),
  // instead of path text. Hermes-only — the direct brain has no media channel,
  // so there the older path-into-input flow stays.
  const attachStrip = document.getElementById("attachStrip");
  let pendingAttachments = []; // [{ path, mime }]

  function renderAttachStrip() {
    attachStrip.textContent = "";
    pendingAttachments.forEach((att, index) => {
      const chip = el("div", "att-chip");
      if (IMAGE_EXT_RE.test(att.path)) {
        const img = document.createElement("img");
        img.src = fileUrl(att.path);
        img.alt = baseName(att.path);
        chip.appendChild(img);
      } else {
        chip.appendChild(el("span", "att-name", baseName(att.path)));
      }
      const remove = el("button", "att-rm", "×");
      remove.addEventListener("click", () => {
        pendingAttachments.splice(index, 1);
        renderAttachStrip();
      });
      chip.appendChild(remove);
      attachStrip.appendChild(chip);
    });
    attachStrip.classList.toggle("on", pendingAttachments.length > 0);
  }

  function stageAttachments(paths) {
    for (const p of paths || []) {
      if (!p) continue;
      pendingAttachments.push({ path: p, mime: MIME_BY_EXT[extOf(p)] || "" });
    }
    renderAttachStrip();
    input.focus();
  }

  // Attachments become real media only on the Hermes brain.
  function takeAttachmentPaths(paths) {
    if (brain === "hermes") stageAttachments(paths);
    else insertPathsIntoInput(paths);
  }

  function closeAttachPop() {
    attachPop.classList.remove("open");
    attachPop.textContent = "";
  }

  function attachMenuItem(label, iconSvg, kind) {
    const btn = el("button");
    btn.innerHTML = iconSvg; // static icon constant
    btn.appendChild(document.createTextNode(label));
    btn.addEventListener("click", async (ev) => {
      ev.stopPropagation();
      closeAttachPop();
      if (typeof api.pickFiles !== "function") return;
      let paths = [];
      try { paths = await api.pickFiles(kind); } catch {}
      paths = Array.isArray(paths) ? paths.filter(Boolean) : [];
      if (paths.length) takeAttachmentPaths(paths);
    });
    return btn;
  }

  attachBtn.addEventListener("click", (ev) => {
    ev.stopPropagation();
    if (attachPop.classList.contains("open")) { closeAttachPop(); return; }
    closeWinPick();
    attachPop.textContent = "";
    attachPop.appendChild(attachMenuItem(t("petChatAttachMedia", "照片或视频"), ATTACH_MEDIA_SVG, "media"));
    attachPop.appendChild(attachMenuItem(t("petChatAttachFile", "文档"), ATTACH_FILE_SVG, "file"));
    attachPop.appendChild(appWindowMenuItem());
    attachPop.classList.add("open");
  });

  // ── work-with-apps (Codex-style): pin another application's window to the
  // composer; every send re-captures it fresh and attaches the screenshot,
  // until the chip's × unpins it. Enumeration and capture live in main
  // (app-window-capture.js); macOS gates them behind Screen Recording.
  const winPick = document.getElementById("winPick");
  const appPill = document.getElementById("appPill");
  const apIcon = document.getElementById("apIcon");
  const apTitle = document.getElementById("apTitle");
  const apHint = document.getElementById("apHint");
  const ATTACH_APP_SVG = '<svg viewBox="0 0 24 24"><rect x="2" y="3" width="20" height="14" rx="2"/><line x1="8" y1="21" x2="16" y2="21"/><line x1="12" y1="17" x2="12" y2="21"/></svg>';
  let pinnedAppWindow = null; // { id, name, appIcon }

  function renderAppPill() {
    if (!pinnedAppWindow) { appPill.classList.remove("on"); return; }
    apIcon.textContent = "";
    if (pinnedAppWindow.appIcon) {
      const img = document.createElement("img");
      img.src = pinnedAppWindow.appIcon; // data: URL from desktopCapturer
      img.alt = "";
      apIcon.appendChild(img);
    } else {
      apIcon.innerHTML = ATTACH_APP_SVG; // static icon constant
    }
    apTitle.textContent = pinnedAppWindow.name;
    apHint.textContent = t("petChatAppPillHint", "发送时附上最新画面");
    appPill.classList.add("on");
  }

  function unpinAppWindow() {
    pinnedAppWindow = null;
    renderAppPill();
  }

  function closeWinPick() {
    winPick.classList.remove("open");
    winPick.textContent = "";
  }

  function winPickNote(text) {
    winPick.textContent = "";
    winPick.appendChild(el("div", "wp-h", t("petChatWinPickTitle", "选择要引用的窗口")));
    winPick.appendChild(el("div", "wp-note", text));
  }

  async function openWinPick() {
    winPickNote(t("petChatWinPickLoading", "正在找打开的窗口…"));
    winPick.classList.add("open");
    let result = null;
    try { result = await api.listAppWindows(); } catch {}
    if (!winPick.classList.contains("open")) return; // closed while loading
    const windows = (result && Array.isArray(result.windows)) ? result.windows : [];
    if (!windows.length) {
      // No result at all (stale main process, IPC failure) reads as a
      // permission problem, not "no windows" — that message would gaslight.
      const status = result ? result.status : "unknown";
      winPickNote(status === "granted"
        ? t("petChatWinPickEmpty", "没有可引用的窗口")
        : t("petChatWinPickPermission", "需要「屏幕录制」权限：系统设置 → 隐私与安全性 → 屏幕录制，勾选 Clawd 后重试"));
      // macOS grants Screen Recording only to a relaunched app: status can
      // read "granted" while capture still returns nothing until restart.
      if (status === "granted" && /Mac/i.test(navigator.userAgent)) {
        winPick.appendChild(el("div", "wp-note", t("petChatWinPickRestart", "如果刚授权了屏幕录制，请完全退出并重启应用")));
      }
      return;
    }
    winPick.textContent = "";
    winPick.appendChild(el("div", "wp-h", t("petChatWinPickTitle", "选择要引用的窗口")));
    const grid = el("div", "wp-grid");
    for (const w of windows) {
      const item = el("button", "wp-item");
      item.type = "button";
      item.title = w.name;
      if (w.thumbnail) {
        const thumb = document.createElement("img");
        thumb.className = "wp-thumb";
        thumb.src = w.thumbnail;
        thumb.alt = "";
        item.appendChild(thumb);
      }
      const nameRow = el("div", "wp-name");
      if (w.appIcon) {
        const icon = document.createElement("img");
        icon.src = w.appIcon;
        icon.alt = "";
        nameRow.appendChild(icon);
      }
      nameRow.appendChild(el("span", null, w.name));
      item.appendChild(nameRow);
      item.addEventListener("click", () => {
        closeWinPick();
        pinnedAppWindow = { id: w.id, name: w.name, appIcon: w.appIcon || "" };
        renderAppPill();
        input.focus();
      });
      grid.appendChild(item);
    }
    winPick.appendChild(grid);
  }

  function appWindowMenuItem() {
    const btn = el("button");
    btn.innerHTML = ATTACH_APP_SVG; // static icon constant
    btn.appendChild(document.createTextNode(t("petChatAttachAppWindow", "应用窗口")));
    btn.addEventListener("click", (ev) => {
      ev.stopPropagation();
      closeAttachPop();
      openWinPick();
    });
    return btn;
  }

  document.getElementById("apClose").addEventListener("click", unpinAppWindow);

  // ── resize grips: drag an edge/corner to resize the window. Deltas are in
  // screen coordinates so they stay correct while the window itself moves
  // (west/north grips); moves are rAF-coalesced to avoid flooding IPC.
  document.querySelectorAll(".rz").forEach((grip) => {
    const edge = grip.dataset.edge;
    let startX = 0;
    let startY = 0;
    let raf = 0;
    let dx = 0;
    let dy = 0;
    grip.addEventListener("pointerdown", (ev) => {
      if (ev.button !== 0) return;
      startX = ev.screenX;
      startY = ev.screenY;
      grip.setPointerCapture(ev.pointerId);
      api.resizeStart(edge);
    });
    grip.addEventListener("pointermove", (ev) => {
      if (!grip.hasPointerCapture(ev.pointerId)) return;
      dx = ev.screenX - startX;
      dy = ev.screenY - startY;
      if (!raf) {
        raf = requestAnimationFrame(() => {
          raf = 0;
          api.resizeMove(dx, dy);
        });
      }
    });
    const finish = (ev, withFinalMove) => {
      if (!grip.hasPointerCapture(ev.pointerId)) return;
      grip.releasePointerCapture(ev.pointerId);
      if (raf) { cancelAnimationFrame(raf); raf = 0; }
      // pointercancel carries no trustworthy coordinates — end where we are.
      if (withFinalMove) api.resizeMove(ev.screenX - startX, ev.screenY - startY);
      api.resizeEnd();
    };
    grip.addEventListener("pointerup", (ev) => finish(ev, true));
    grip.addEventListener("pointercancel", (ev) => finish(ev, false));
  });

  api.onState(applyState);
  api.onEvent(handleEvent);
  api.init();
})();
