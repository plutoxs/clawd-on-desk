"use strict";

const AGENT_LABELS = {
  "claude-code": "Claude Code",
  codex: "Codex",
  "copilot-cli": "Copilot",
  "cursor-agent": "Cursor Agent",
  "gemini-cli": "Gemini",
  "antigravity-cli": "Antigravity",
  "kiro-cli": "Kiro",
  "kimi-cli": "Kimi",
  opencode: "opencode",
  codebuddy: "CodeBuddy",
  pi: "Pi",
  openclaw: "OpenClaw",
};

let snapshot = { sessions: [], groups: [], orderedIds: [] };
let i18nPayload = { lang: "en", translations: {} };
let activeEdit = null;
// Whether this platform can type into a session's terminal (Windows + koffi).
// Queried once at startup; gates the per-session "send message" control.
let injectCaps = { supported: false, requiresTmux: false, allowFocusFallback: false };

// Per-session reply capability. Windows console injection covers every local
// console session; macOS replies ride tmux send-keys (tmux sessions) or a
// System-Events keystroke fallback (any focusable terminal); Linux is tmux-only.
function canMessageSession(session) {
  if (!injectCaps.supported) return false;
  if (session.sourceType !== "local" || session.headless) return false;
  if (injectCaps.requiresTmux && session.hasTmux !== true) {
    // Linux non-tmux: no channel unless a focus fallback exists (it doesn't).
    return injectCaps.allowFocusFallback && session.canFocus === true;
  }
  if (injectCaps.allowFocusFallback) {
    // macOS: a tmux session, or a focusable terminal for the keystroke path.
    return session.hasTmux === true || session.canFocus === true;
  }
  return true; // Windows console
}

// Why a local session can't be messaged, for a discoverable hint under the pane.
function cantMessageReason(session) {
  if (session.sourceType !== "local") return "remote";
  if (session.headless) return "headless";
  if (!injectCaps.supported) return "no-channel";
  if (injectCaps.requiresTmux && session.hasTmux !== true) return "need-tmux";
  if (injectCaps.allowFocusFallback && session.hasTmux !== true && session.canFocus !== true) return "not-focusable";
  return "";
}

const titleEl = document.getElementById("title");
const countEl = document.getElementById("count");
const contentEl = document.getElementById("content");
const railEl = document.getElementById("rail");
const paneEl = document.getElementById("pane");
const quotaSummaryEl = document.getElementById("quotaSummary");

// Two-pane master-detail state: which session's conversation is shown on the
// right, and per-session composer drafts (so typing survives the 1s rebuild).
let selectedSessionId = null;
let paneBuiltFor = null;
const composerDraft = new Map();

function t(key) {
  const dict = i18nPayload && i18nPayload.translations ? i18nPayload.translations : {};
  return dict[key] || key;
}

function formatElapsed(ms) {
  const sec = Math.max(0, Math.floor(ms / 1000));
  if (sec < 5) return t("sessionJustNow");
  if (sec < 60) return t("sessionHudElapsedSec").replace("{n}", sec);
  const min = Math.floor(sec / 60);
  if (min < 60) return t("sessionMinAgo").replace("{n}", min);
  const hr = Math.floor(min / 60);
  return t("sessionHrAgo").replace("{n}", hr);
}

function formatTokenCount(value) {
  const n = Number(value);
  if (!Number.isFinite(n) || n < 0) return "";
  try {
    return new Intl.NumberFormat(i18nPayload.lang || "en").format(Math.round(n));
  } catch (_err) {
    return String(Math.round(n));
  }
}

function contextUsageText(session) {
  const usage = session && session.contextUsage;
  if (!usage || !Number.isFinite(Number(usage.used))) return "";
  const used = formatTokenCount(usage.used);
  if (Number.isFinite(Number(usage.limit))) {
    const limit = formatTokenCount(usage.limit);
    const percent = Number.isFinite(Number(usage.percent))
      ? ` (${Math.max(0, Math.min(100, Math.round(Number(usage.percent))))}%)`
      : "";
    return `${t("dashboardContextUsage")}: ${used} / ${limit}${percent}`;
  }
  return t("dashboardContextUsageUnknownLimit").replace("{used}", used);
}

// Account-wide rate-limit quota, shown once at the top of the dashboard -
// it's the same number regardless of which session reported it most
// recently, so it is not repeated per session card. Two independent
// sources, each its own section: Antigravity's own /usage (Gemini +
// Claude/GPT-via-agy, 2 rows) and Claude Code's own rate_limits (1 row).
const QUOTA_WARNING_THRESHOLD = 90;

function formatResetIn(resetAt) {
  const n = Number(resetAt);
  if (!Number.isFinite(n)) return "";
  const secondsLeft = Math.round((n - Date.now()) / 1000);
  if (secondsLeft < 0) return "";
  const totalMinutes = Math.round(secondsLeft / 60);
  const hours = Math.floor(totalMinutes / 60);
  const minutes = totalMinutes % 60;
  return hours > 0
    ? t("dashboardQuotaResetHoursMinutes").replace("{h}", hours).replace("{m}", minutes)
    : t("dashboardQuotaResetMinutes").replace("{m}", minutes);
}

// renderQuotaSummary can run once a second (see the setInterval(render, 1000)
// tick below) - cache the formatter per lang instead of constructing a new
// Intl.DateTimeFormat on every call.
let resetDateFormatterLang = null;
let resetDateFormatter = null;

function formatResetDate(resetAt) {
  const n = Number(resetAt);
  if (!Number.isFinite(n)) return "";
  const lang = (i18nPayload && i18nPayload.lang) || "en";
  try {
    if (!resetDateFormatter || resetDateFormatterLang !== lang) {
      resetDateFormatter = new Intl.DateTimeFormat(lang, { month: "short", day: "numeric" });
      resetDateFormatterLang = lang;
    }
    return resetDateFormatter.format(n);
  } catch (_err) {
    return "";
  }
}

function resolveQuotaForDisplay(sessions, agentId, field) {
  let best = null;
  for (const session of sessions) {
    if (!session || session.agentId !== agentId) continue;
    const quota = session[field];
    if (!quota || typeof quota !== "object") continue;
    // Quota freshness, not lifecycle freshness: metadataUpdatedAt is when
    // this session's quota was last CONFIRMED by a statusline (it travels
    // with the quota through lifecycle rebuilds), so it outranks updatedAt
    // outright - a session carrying stale quota competes with the stale
    // stamp it inherited, not with its latest hook event. updatedAt is only
    // a fallback for quota that never came through a statusline.
    const freshness = Number(session.metadataUpdatedAt) || Number(session.updatedAt) || 0;
    if (!best || freshness > best.freshness) best = { quota, freshness };
  }
  return best ? best.quota : null;
}

function buildQuotaHalfBar(labelText, bucket, resetStyle) {
  const half = document.createElement("div");
  half.className = "quota-half";

  const labelRow = document.createElement("div");
  labelRow.className = "quota-label-row";
  labelRow.appendChild(createText("span", "quota-label", labelText));
  const percentText = `${bucket.usedPercent}%`;
  let resetText = "";
  if (Number.isFinite(bucket.resetAt)) {
    resetText = resetStyle === "date"
      ? t("dashboardQuotaResetOn").replace("{date}", formatResetDate(bucket.resetAt))
      : t("dashboardQuotaResetIn").replace("{time}", formatResetIn(bucket.resetAt));
  }
  labelRow.appendChild(createText("span", "quota-percent", resetText ? `${percentText} · ${resetText}` : percentText));
  half.appendChild(labelRow);

  const track = document.createElement("div");
  track.className = "quota-bar-track";
  const fill = document.createElement("div");
  fill.className = bucket.usedPercent >= QUOTA_WARNING_THRESHOLD ? "quota-bar-fill quota-bar-fill-warning" : "quota-bar-fill";
  fill.style.width = `${Math.max(0, Math.min(100, bucket.usedPercent))}%`;
  track.appendChild(fill);
  half.appendChild(track);

  return half;
}

function buildQuotaGroupRow(headerText, fiveHourBucket, weeklyBucket) {
  if (!fiveHourBucket && !weeklyBucket) return null;
  const row = document.createElement("div");
  row.className = "quota-group-row";
  if (headerText) row.appendChild(createText("div", "quota-group-header", headerText));
  const halves = document.createElement("div");
  halves.className = "quota-halves";
  if (fiveHourBucket) halves.appendChild(buildQuotaHalfBar(t("dashboardQuotaFiveHour"), fiveHourBucket, "countdown"));
  if (weeklyBucket) halves.appendChild(buildQuotaHalfBar(t("dashboardQuotaWeekly"), weeklyBucket, "date"));
  row.appendChild(halves);
  return row;
}

function buildQuotaSection(headerKey, rows) {
  const usableRows = rows.filter(Boolean);
  if (!usableRows.length) return null;
  const section = document.createElement("div");
  section.className = "quota-section";
  section.appendChild(createText("div", "quota-section-header", t(headerKey)));
  for (const row of usableRows) section.appendChild(row);
  return section;
}

// render() re-invokes renderQuotaSummary every second so the "resets in Xh
// Ym" countdowns stay live even between real quota updates, but that only
// needs to touch the DOM once a minute (formatResetIn's granularity) or when
// the underlying quota/lang actually changes - not on every tick. Skipping
// the rebuild otherwise avoids rebuilding the whole subtree (and re-running
// every Intl.DateTimeFormat/formatResetIn call inside it) 59 times a minute
// for nothing.
let lastQuotaSummarySignature = null;

function computeQuotaSummarySignature(antigravityQuota, claudeQuota) {
  const hasData = !!(antigravityQuota || claudeQuota);
  return JSON.stringify({
    lang: (i18nPayload && i18nPayload.lang) || "en",
    minute: hasData ? Math.floor(Date.now() / 60000) : null,
    antigravityQuota,
    claudeQuota,
  });
}

function renderQuotaSummary(sessions) {
  if (!quotaSummaryEl) return;
  const antigravityQuota = resolveQuotaForDisplay(sessions, "antigravity-cli", "antigravityQuota");
  const claudeQuota = resolveQuotaForDisplay(sessions, "claude-code", "claudeQuota");

  const signature = computeQuotaSummarySignature(antigravityQuota, claudeQuota);
  if (signature === lastQuotaSummarySignature) return;
  lastQuotaSummarySignature = signature;

  const sections = [];
  if (antigravityQuota) {
    const section = buildQuotaSection("dashboardQuotaSectionAntigravity", [
      buildQuotaGroupRow(t("dashboardQuotaGroupGemini"), antigravityQuota.geminiFiveHour, antigravityQuota.geminiWeekly),
      buildQuotaGroupRow(t("dashboardQuotaGroupThirdParty"), antigravityQuota.thirdPartyFiveHour, antigravityQuota.thirdPartyWeekly),
    ]);
    if (section) sections.push(section);
  }
  if (claudeQuota) {
    const section = buildQuotaSection("dashboardQuotaSectionClaudeCode", [
      buildQuotaGroupRow(null, claudeQuota.claudeFiveHour, claudeQuota.claudeWeekly),
    ]);
    if (section) sections.push(section);
  }

  if (!sections.length) {
    quotaSummaryEl.hidden = true;
    quotaSummaryEl.replaceChildren();
    return;
  }

  const fragment = document.createDocumentFragment();
  for (const section of sections) fragment.appendChild(section);
  quotaSummaryEl.replaceChildren(fragment);
  quotaSummaryEl.hidden = false;
}

function badgeLabel(badge) {
  const key = {
    running: "sessionBadgeRunning",
    done: "sessionBadgeDone",
    interrupted: "sessionBadgeInterrupted",
    idle: "sessionBadgeIdle",
  }[badge] || "sessionBadgeIdle";
  return t(key);
}

function agentLabel(agentId) {
  return AGENT_LABELS[agentId] || agentId || t("dashboardUnknownAgent");
}

function agentFallback(agentId) {
  const label = agentLabel(agentId).trim();
  return label ? label.slice(0, 2).toUpperCase() : "?";
}

function createText(tag, className, text) {
  const el = document.createElement(tag);
  if (className) el.className = className;
  el.textContent = text || "";
  return el;
}

function sessionTitleText(session) {
  return session.displayTitle || session.sessionTitle || session.id || "";
}

function snapshotHasSession(currentSnapshot, sessionId) {
  const sessions = Array.isArray(currentSnapshot && currentSnapshot.sessions)
    ? currentSnapshot.sessions
    : [];
  return sessions.some((session) => session && session.id === sessionId);
}

function beginTitleEdit(session) {
  if (!session || !session.id) return;
  activeEdit = {
    sessionId: session.id,
    agentId: session.agentId || null,
    host: session.host || null,
    cwd: session.cwd || "",
    initialDraft: sessionTitleText(session),
    draft: sessionTitleText(session),
    committing: false,
  };
  render({ force: true });
}

function cancelTitleEdit() {
  if (!activeEdit) return;
  activeEdit = null;
  render({ force: true });
}

async function commitTitleEdit() {
  if (!activeEdit || activeEdit.committing) return;
  const edit = activeEdit;
  if (edit.draft === edit.initialDraft) {
    activeEdit = null;
    render({ force: true });
    return;
  }
  edit.committing = true;
  try {
    const result = await window.dashboardAPI.setSessionAlias({
      host: edit.host,
      agentId: edit.agentId,
      sessionId: edit.sessionId,
      cwd: edit.cwd,
      alias: edit.draft,
    });
    if (!result || result.status !== "ok") {
      edit.committing = false;
      console.warn("session alias update failed:", result && result.message);
      render({ force: true });
      return;
    }
    if (activeEdit === edit) activeEdit = null;
    render({ force: true });
  } catch (err) {
    if (activeEdit === edit) {
      edit.committing = false;
      render({ force: true });
    }
    console.warn("session alias update threw:", err);
  }
}

function createTitle(session) {
  const text = sessionTitleText(session);
  if (activeEdit && activeEdit.sessionId === session.id) {
    const input = document.createElement("input");
    input.className = "session-title-input";
    input.type = "text";
    input.value = activeEdit.draft;
    input.addEventListener("input", () => {
      if (activeEdit && activeEdit.sessionId === session.id) {
        activeEdit.draft = input.value;
      }
    });
    input.addEventListener("keydown", (event) => {
      if (event.key === "Enter") {
        event.preventDefault();
        commitTitleEdit();
      } else if (event.key === "Escape") {
        event.preventDefault();
        cancelTitleEdit();
      }
    });
    input.addEventListener("blur", () => {
      commitTitleEdit();
    });
    requestAnimationFrame(() => {
      if (activeEdit && activeEdit.sessionId === session.id && document.contains(input)) {
        input.focus();
        input.select();
      }
    });
    return input;
  }

  const title = createText("div", "session-title", text);
  title.title = text;
  title.addEventListener("dblclick", (event) => {
    event.stopPropagation();
    beginTitleEdit(session);
  });
  return title;
}

function appendMeta(main, session, now) {
  const meta = createText("div", "meta", "");
  const badge = document.createElement("span");
  badge.className = `badge badge-${session.badge || "idle"}`;
  const dot = document.createElement("span");
  dot.className = "dot";
  badge.appendChild(dot);
  badge.appendChild(document.createTextNode(badgeLabel(session.badge)));

  meta.appendChild(document.createTextNode(agentLabel(session.agentId)));
  meta.appendChild(document.createTextNode(" · "));
  meta.appendChild(badge);
  meta.appendChild(document.createTextNode(` · ${formatElapsed(now - session.updatedAt)}`));
  if (session.headless) {
    meta.appendChild(document.createTextNode(` · ${t("dashboardHeadless")}`));
  }
  // Source badge: show where this session runs (WSL, SSH)
  if (session.sourceType && session.sourceType !== "local") {
    meta.appendChild(document.createTextNode(" · "));
    const sourceBadge = document.createElement("span");
    sourceBadge.className = `source-badge source-${session.sourceType}`;
    sourceBadge.title = session.sourceDisplayLabel || session.sourceLabel || "";
    sourceBadge.textContent = session.sourceDisplayLabel || session.sourceLabel;
    meta.appendChild(sourceBadge);
  }
  main.appendChild(meta);
}

function appendPath(main, session) {
  const pathText = session.cwd || t("dashboardNoPath");
  const pathEl = createText("div", "path", pathText);
  if (session.cwd) pathEl.title = session.cwd;
  main.appendChild(pathEl);
}

function appendEvent(main, session, now) {
  if (!session.lastEvent) return;
  const eventLabel = session.lastEvent.labelKey
    ? t(session.lastEvent.labelKey)
    : (session.lastEvent.rawEvent || "");
  if (!eventLabel) return;
  const eventAt = Number(session.lastEvent.at) || session.updatedAt;
  main.appendChild(createText(
    "div",
    "event-row",
    `${t("dashboardLastEventPrefix")}: ${eventLabel} · ${formatElapsed(now - eventAt)}`
  ));
}

function appendContextUsage(main, session) {
  const text = contextUsageText(session);
  if (!text) return;
  main.appendChild(createText("div", "context-usage-row", text));
}

function createIcon(session) {
  if (session.iconUrl) {
    const img = document.createElement("img");
    img.className = "agent-icon";
    img.alt = "";
    img.src = session.iconUrl;
    img.addEventListener("error", () => {
      const fallback = createText("span", "agent-fallback", agentFallback(session.agentId));
      img.replaceWith(fallback);
    }, { once: true });
    return img;
  }
  return createText("span", "agent-fallback", agentFallback(session.agentId));
}

function createHideButton(session) {
  const button = document.createElement("button");
  button.type = "button";
  button.className = "hide-session-button";
  button.textContent = "\u00d7";
  button.title = t("dashboardHideSessionTitle");
  button.setAttribute("aria-label", t("dashboardHideSessionTitle"));
  button.addEventListener("click", async (event) => {
    event.stopPropagation();
    if (!session || !session.id || !window.dashboardAPI.hideSession) return;
    button.disabled = true;
    try {
      const result = await window.dashboardAPI.hideSession(session.id);
      if (!result || (result.status !== "ok" && result.status !== "not-found")) {
        button.disabled = false;
        console.warn("hide session failed:", result && result.message);
      }
    } catch (err) {
      button.disabled = false;
      console.warn("hide session threw:", err);
    }
  });
  return button;
}

function createSendComposer(session) {
  const box = document.createElement("div");
  box.className = "send-composer";

  const input = document.createElement("input");
  input.type = "text";
  input.placeholder = t("dashboardSendPlaceholder");
  input.setAttribute("aria-label", t("dashboardSendPlaceholder"));
  // Preserve the draft across the per-tick pane rebuild for this session.
  input.value = composerDraft.get(session.id) || "";
  input.addEventListener("input", () => composerDraft.set(session.id, input.value));

  const sendBtn = document.createElement("button");
  sendBtn.type = "button";
  sendBtn.textContent = t("dashboardSendAction");

  const status = document.createElement("div");
  status.className = "send-status";

  async function submit() {
    const text = input.value.trim();
    if (!text) return;
    sendBtn.disabled = true;
    input.disabled = true;
    status.textContent = t("dashboardSendSending");
    status.className = "send-status";
    let result;
    try {
      result = await window.dashboardAPI.sendToSession(session.id, text);
    } catch (err) {
      result = { ok: false, status: "threw", message: err && err.message };
    }
    if (result && result.ok) {
      status.textContent = t("dashboardSendSent");
      status.className = "send-status ok";
      input.value = "";
      composerDraft.delete(session.id);
      input.disabled = false;
      sendBtn.disabled = false;
      input.focus();
    } else {
      status.textContent = sendFailureText(result && result.status);
      status.className = "send-status err";
      input.disabled = false;
      sendBtn.disabled = false;
    }
  }

  sendBtn.addEventListener("click", submit);
  input.addEventListener("keydown", (event) => {
    if (event.key === "Enter") { event.preventDefault(); submit(); }
    else if (event.key === "Escape") { box.remove(); }
  });

  const row = document.createElement("div");
  row.className = "send-row";
  row.appendChild(input);
  row.appendChild(sendBtn);
  box.appendChild(row);
  box.appendChild(status);
  return box;
}

// ── conversation detail ──
//
// The dashboard rebuilds every card each render tick (contentEl.replaceChildren),
// detailCache holds the last transcript per session so the pane paints
// instantly (no loading flash) while a fresh read lands.
const detailCache = new Map(); // sessionId → { entries, status }
const detailInFlight = new Set();

// Read the transcript into the cache, then repaint the pane if this session is
// the one currently shown.
async function refreshTranscript(sessionId) {
  if (detailInFlight.has(sessionId)) return;
  if (!window.dashboardAPI || typeof window.dashboardAPI.getTranscript !== "function") return;
  detailInFlight.add(sessionId);
  try {
    const result = await window.dashboardAPI.getTranscript(sessionId);
    if (result && result.ok) detailCache.set(sessionId, { entries: result.entries || [], status: "ok" });
    else detailCache.set(sessionId, { entries: [], status: (result && result.status) || "error" });
  } catch {
    detailCache.set(sessionId, { entries: [], status: "error" });
  } finally {
    detailInFlight.delete(sessionId);
    if (sessionId === selectedSessionId) {
      const scroll = paneEl.querySelector(".pane-convo .detail-scroll");
      if (scroll) fillDetailScroll(scroll, sessionId);
    }
  }
}

// Fill a detail-scroll element from the cache. Operates on the passed element
// directly (no document lookup) so it works on a card that hasn't been
// attached to the document yet — the per-tick rebuild appends the card as a
// detached fragment, so a document.querySelector here would find nothing.
function fillDetailScroll(scroll, sessionId) {
  const cached = detailCache.get(sessionId);
  const atBottom = scroll.scrollTop + scroll.clientHeight >= scroll.scrollHeight - 24;
  scroll.textContent = "";
  if (!cached) {
    scroll.appendChild(createText("div", "detail-loading", t("dashboardConversationLoading")));
    return;
  }
  if (cached.status !== "ok") {
    scroll.appendChild(createText("div", "detail-empty", t("dashboardConversationUnavailable")));
    return;
  }
  if (!cached.entries.length) {
    scroll.appendChild(createText("div", "detail-empty", t("dashboardConversationEmpty")));
    return;
  }
  for (const entry of cached.entries) {
    const roleClass = entry.meta ? "meta" : (entry.role === "user" ? "user" : "assistant");
    const msg = createText("div", `detail-msg ${roleClass}`);
    if (entry.text) {
      // Assistant turns are markdown-shaped; user prompts stay verbatim.
      const md = window.ClawdChatMarkdown;
      if (entry.role !== "user" && md) {
        const body = document.createElement("div");
        body.className = "md";
        md.renderMarkdownInto(body, entry.text, {
          copyLabel: t("dashboardCodeCopy"),
          onLink: (href) => {
            if (window.dashboardAPI && typeof window.dashboardAPI.openExternal === "function") {
              window.dashboardAPI.openExternal(href);
            }
          },
        });
        msg.appendChild(body);
      } else {
        msg.appendChild(document.createTextNode(entry.text));
      }
    }
    if (Array.isArray(entry.images) && entry.images.length) {
      for (const imagePath of entry.images) {
        if (typeof imagePath !== "string" || !imagePath) continue;
        const img = document.createElement("img");
        img.className = "detail-img";
        // Local transcript image-cache paths; escape each segment so spaces
        // and CJK survive, keeping the slashes as URL separators.
        const normalized = imagePath.replace(/\\/g, "/");
        img.src = `file://${normalized.startsWith("/") ? "" : "/"}${normalized.split("/").map(encodeURIComponent).join("/")}`;
        img.addEventListener("error", () => img.remove());
        msg.appendChild(img);
      }
    }
    if (Array.isArray(entry.tools) && entry.tools.length) {
      const tools = document.createElement("div");
      tools.className = "detail-tools";
      for (const tool of entry.tools) {
        const row = document.createElement("div");
        row.className = "detail-tool";
        row.appendChild(createText("span", "tn", tool.name));
        if (tool.detail) row.appendChild(document.createTextNode(` ${tool.detail}`));
        tools.appendChild(row);
      }
      msg.appendChild(tools);
    }
    scroll.appendChild(msg);
  }
  if (atBottom) scroll.scrollTop = scroll.scrollHeight;
}

// ── approval cards ──
//
// The dashboard is a local approval consumer (like the desktop bubble): it
// reads pending approvals off the snapshot and decides over IPC, reusing the
// shared decision contract. A decision removes the entry from the snapshot, so
// the card vanishes on the next render tick with no manual teardown; we just
// disable the buttons meanwhile. Multi-step state (elicitation selections,
// plan feedback drafts) survives the per-tick rebuild via module maps.
const elicitationState = new Map(); // approvalId → { answers: Map, otherText: Map, activeOther: number|null }
const planDraft = new Map(); // approvalId → feedback string
const decidingApprovals = new Set(); // approvalId currently awaiting IPC

async function decide(approvalId, decision, card) {
  if (decidingApprovals.has(approvalId)) return;
  decidingApprovals.add(approvalId);
  card.classList.add("deciding");
  card.querySelectorAll("button, input, textarea").forEach((el) => { el.disabled = true; });
  try {
    await window.dashboardAPI.decideApproval(approvalId, decision);
  } catch (err) {
    console.warn("decide approval threw:", err);
  } finally {
    elicitationState.delete(approvalId);
    planDraft.delete(approvalId);
    // The forced snapshot after resolution drops this card; if it somehow
    // survives (decision no-op), re-enable so the user isn't stuck.
    decidingApprovals.delete(approvalId);
  }
}

function createApprovalCard(approval) {
  if (approval.kind === "elicitation") return createElicitationCard(approval);
  if (approval.kind === "plan") return createPlanCard(approval);
  return createPermissionCard(approval);
}

function approvalShell(approval, extraClass) {
  const card = document.createElement("div");
  card.className = `approval-card${extraClass ? " " + extraClass : ""}`;
  card.dataset.approval = approval.approvalId;
  if (approval.title) card.appendChild(createText("div", "approval-title", approval.title));
  return card;
}

function createPermissionCard(approval) {
  const card = approvalShell(approval, approval.irreversible ? "danger" : "");
  if (approval.irreversible) {
    const badge = createText("div", "approval-danger", "⚠ " + t("dashboardApprovalIrreversible"));
    if (approval.irreversible.tag) badge.title = approval.irreversible.tag;
    card.appendChild(badge);
  }
  if (approval.detail) card.appendChild(createText("div", "approval-detail", approval.detail));
  // Dashboard's edge over Telegram: show the real command inline.
  if (approval.command) {
    const cmd = createText("div", "approval-command mono", approval.command);
    card.appendChild(cmd);
  }
  const btns = document.createElement("div");
  btns.className = "approval-btns";
  const allow = createText("button", "approval-allow", t("dashboardApprovalAllow"));
  allow.addEventListener("click", () => decide(approval.approvalId, "allow", card));
  const deny = createText("button", "approval-deny", t("dashboardApprovalDeny"));
  deny.addEventListener("click", () => decide(approval.approvalId, "deny", card));
  btns.appendChild(allow);
  btns.appendChild(deny);
  card.appendChild(btns);
  // Suggestion buttons (always-allow / plan-mode / etc.), one per row.
  if (Array.isArray(approval.suggestions) && approval.suggestions.length) {
    const sug = document.createElement("div");
    sug.className = "approval-suggestions";
    for (const s of approval.suggestions) {
      if (!s || typeof s.index !== "number" || !s.label) continue;
      const btn = createText("button", "approval-suggestion", s.label);
      btn.addEventListener("click", () => decide(approval.approvalId, `suggestion:${s.index}`, card));
      sug.appendChild(btn);
    }
    card.appendChild(sug);
  }
  return card;
}

function createPlanCard(approval) {
  const card = approvalShell(approval, "plan");
  if (approval.plan) card.appendChild(createText("div", "approval-plan", approval.plan));
  const feedback = document.createElement("textarea");
  feedback.className = "approval-feedback";
  feedback.placeholder = t("dashboardApprovalPlanFeedbackPlaceholder");
  feedback.rows = 2;
  feedback.value = planDraft.get(approval.approvalId) || "";
  feedback.addEventListener("input", () => planDraft.set(approval.approvalId, feedback.value));
  card.appendChild(feedback);
  const btns = document.createElement("div");
  btns.className = "approval-btns";
  const approve = createText("button", "approval-allow", t("dashboardApprovalApprove"));
  approve.addEventListener("click", () => decide(approval.approvalId, "allow", card));
  const revise = createText("button", "approval-deny", t("dashboardApprovalRevise"));
  revise.addEventListener("click", () => {
    const fb = feedback.value.trim();
    decide(approval.approvalId, fb ? { type: "plan-feedback", feedback: fb } : "deny", card);
  });
  btns.appendChild(approve);
  btns.appendChild(revise);
  card.appendChild(btns);
  return card;
}

function getElicitationState(approval) {
  let state = elicitationState.get(approval.approvalId);
  if (!state) {
    state = { answers: new Map(), otherText: new Map(), activeOther: null };
    elicitationState.set(approval.approvalId, state);
  }
  return state;
}

function elicitationComplete(approval, state) {
  const questions = approval.questions || [];
  for (let i = 0; i < questions.length; i++) {
    const picked = state.answers.get(i);
    const otherActive = state.otherText.has(i);
    const hasPick = picked && (Array.isArray(picked) ? picked.length : picked !== undefined);
    const hasOther = otherActive && String(state.otherText.get(i) || "").trim();
    if (!hasPick && !hasOther) return false;
  }
  return questions.length > 0;
}

function createElicitationCard(approval) {
  const card = approvalShell(approval, "elicitation");
  if (approval.detail) card.appendChild(createText("div", "approval-detail", approval.detail));
  const state = getElicitationState(approval);
  const questions = approval.questions || [];

  questions.forEach((question, qi) => {
    if (!question || typeof question !== "object") return;
    const qEl = document.createElement("div");
    qEl.className = "approval-question";
    qEl.appendChild(createText("div", "approval-qtext", question.question || `Q${qi + 1}`));
    const multi = question.multiSelect === true;
    const options = Array.isArray(question.options) ? question.options : [];
    options.forEach((option, oi) => {
      const label = option && typeof option === "object" ? option.label : String(option);
      if (!label) return;
      const opt = document.createElement("label");
      opt.className = "approval-option";
      const box = document.createElement("input");
      box.type = multi ? "checkbox" : "radio";
      box.name = `${approval.approvalId}-q${qi}`;
      const current = state.answers.get(qi);
      box.checked = multi
        ? Array.isArray(current) && current.includes(label)
        : current === label;
      box.addEventListener("change", () => {
        if (multi) {
          const set = new Set(Array.isArray(state.answers.get(qi)) ? state.answers.get(qi) : []);
          if (box.checked) set.add(label); else set.delete(label);
          state.answers.set(qi, [...set]);
        } else {
          state.answers.set(qi, label);
          state.otherText.delete(qi);
        }
        refreshElicitationSubmit(approval, card, state);
      });
      opt.appendChild(box);
      opt.appendChild(createText("span", null, label));
      qEl.appendChild(opt);
    });
    // Other free-text
    const otherWrap = document.createElement("div");
    otherWrap.className = "approval-other";
    const otherInput = document.createElement("input");
    otherInput.type = "text";
    otherInput.placeholder = t("dashboardApprovalOther");
    otherInput.value = state.otherText.get(qi) || "";
    otherInput.addEventListener("input", () => {
      if (otherInput.value) {
        state.otherText.set(qi, otherInput.value);
        if (!multi) { state.answers.delete(qi); qEl.querySelectorAll("input[type=radio]").forEach((r) => { r.checked = false; }); }
      } else {
        state.otherText.delete(qi);
      }
      refreshElicitationSubmit(approval, card, state);
    });
    otherWrap.appendChild(otherInput);
    qEl.appendChild(otherWrap);
    card.appendChild(qEl);
  });

  const btns = document.createElement("div");
  btns.className = "approval-btns";
  const submit = createText("button", "approval-allow approval-submit", t("dashboardApprovalSubmit"));
  submit.disabled = !elicitationComplete(approval, state);
  submit.addEventListener("click", () => {
    const answers = buildElicitationAnswers(approval, state);
    decide(approval.approvalId, { type: "elicitation-submit", answers }, card);
  });
  const cancel = createText("button", "approval-deny", t("dashboardApprovalCancel"));
  cancel.addEventListener("click", () => decide(approval.approvalId, "deny", card));
  btns.appendChild(submit);
  btns.appendChild(cancel);
  card.appendChild(btns);
  return card;
}

function refreshElicitationSubmit(approval, card, state) {
  const submit = card.querySelector(".approval-submit");
  if (submit) submit.disabled = !elicitationComplete(approval, state);
}

// Build the answers object the elicitation-submit contract expects: keyed by
// question header (or index), value is the picked label(s) or the Other text.
function buildElicitationAnswers(approval, state) {
  const answers = {};
  (approval.questions || []).forEach((question, qi) => {
    const key = (question && question.header) ? question.header : String(qi);
    const other = state.otherText.has(qi) ? String(state.otherText.get(qi) || "").trim() : "";
    const picked = state.answers.get(qi);
    if (other) {
      answers[key] = Array.isArray(picked) && picked.length ? [...picked, other].join(", ") : other;
    } else if (Array.isArray(picked)) {
      answers[key] = picked.join(", ");
    } else if (picked !== undefined) {
      answers[key] = picked;
    }
  });
  return answers;
}

// Map an inject result status to a human reason. "no-console" is the common one
// (VS Code integrated terminals / WSL have no attachable Win32 console).
function sendFailureText(statusCode) {
  switch (statusCode) {
    case "no-console":
    case "attach-failed":
      return t("dashboardSendNoConsole");
    case "no-pid":
    case "no-pid-chain":
      return t("dashboardSendNoPid");
    case "no-tmux":
    case "not-tmux":
    case "no-tmux-pane":
    case "list-panes-failed":
      return t("dashboardSendNoTmux");
    case "no-accessibility":
      return t("dashboardSendNoAccessibility");
    case "remote":
      return t("dashboardSendRemote");
    default:
      return t("dashboardSendFailed");
  }
}

function createMarkReadButton(session) {
  const button = document.createElement("button");
  button.type = "button";
  button.className = "mark-read-button";
  button.textContent = t("dashboardMarkRead");
  button.title = t("dashboardMarkReadTitle");
  button.setAttribute("aria-label", t("dashboardMarkReadTitle"));
  button.addEventListener("click", async (event) => {
    event.stopPropagation();
    if (!session || !session.id || !window.dashboardAPI || typeof window.dashboardAPI.ackCompletion !== "function") return;
    button.disabled = true;
    try {
      const result = await window.dashboardAPI.ackCompletion(session.id);
      if (!result || (result.status !== "ok" && result.status !== "noop")) {
        // Failure path: re-enable so the user can try again. Successful
        // ack keeps the button disabled — the next forced snapshot will
        // strip requiresCompletionAck and the button disappears on
        // re-render.
        button.disabled = false;
        console.warn("ack completion failed:", result && result.message);
      }
    } catch (err) {
      button.disabled = false;
      console.warn("ack completion threw:", err);
    }
  });
  return button;
}

function deriveGroups(currentSnapshot) {
  return Array.isArray(currentSnapshot.groups) ? currentSnapshot.groups : [];
}

// ── left rail: one row per session, grouped by host ──

function stateDotClass(session) {
  const b = session.badge || session.state || "";
  if (b === "done") return "done";
  if (b === "interrupted" || b === "error") return "interrupted";
  if (session.state && session.state !== "idle" && session.state !== "sleeping") return "running";
  return "";
}

function createRailItem(session, now) {
  const item = document.createElement("div");
  item.className = "rail-item";
  if (session.id === selectedSessionId) item.classList.add("selected");

  item.appendChild(createIcon(session));

  const mid = document.createElement("div");
  mid.className = "rail-mid";
  mid.appendChild(createText("div", "rail-title", sessionTitleText(session)));
  const sub = document.createElement("div");
  sub.className = "rail-sub";
  const badge = document.createElement("span");
  badge.className = "rail-badge";
  const dot = createText("span", `rail-dot ${stateDotClass(session)}`.trim());
  badge.appendChild(dot);
  badge.appendChild(document.createTextNode(badgeLabel(session.badge) || t("sessionStateIdle")));
  sub.appendChild(badge);
  sub.appendChild(createText("span", "rail-time", formatElapsed(now - (Number(session.updatedAt) || now))));
  mid.appendChild(sub);
  item.appendChild(mid);

  const right = document.createElement("div");
  const pending = Array.isArray(session.pendingApprovals) ? session.pendingApprovals.length : 0;
  if (pending) right.appendChild(createText("span", "rail-approval-dot", String(pending)));
  right.appendChild(createHideButton(session));
  item.appendChild(right);

  item.addEventListener("click", (event) => {
    if (event.target.closest(".hide-session-button")) return;
    selectSession(session.id);
  });
  return item;
}

function selectSession(id) {
  if (selectedSessionId === id) return;
  selectedSessionId = id;
  paneBuiltFor = null; // force a pane rebuild for the new session
  const s = (snapshot.sessions || []).find((x) => x.id === id);
  if (s && s.hasTranscript) refreshTranscript(id);
  render({ force: true });
}

function renderRail(byId, now) {
  const frag = document.createDocumentFragment();
  for (const group of deriveGroups(snapshot)) {
    const ids = Array.isArray(group.ids) ? group.ids : [];
    const groupSessions = ids.map((id) => byId.get(id)).filter(Boolean);
    if (!groupSessions.length) continue;
    const g = document.createElement("div");
    g.className = "rail-group";
    const host = group.displayHost || group.host || "";
    g.appendChild(createText("div", "rail-group-title", host || t("sessionLocal")));
    for (const session of groupSessions) g.appendChild(createRailItem(session, now));
    frag.appendChild(g);
  }
  railEl.replaceChildren(frag);
}

// ── right pane: the selected session's conversation ──

function buildPaneHead(session) {
  const head = document.createElement("div");
  head.className = "pane-head";
  head.appendChild(createIcon(session));
  const mid = document.createElement("div");
  mid.className = "pane-head-mid";
  mid.appendChild(createText("div", "pane-head-title", sessionTitleText(session)));
  const meta = document.createElement("div");
  meta.className = "pane-head-meta";
  meta.dataset.role = "meta";
  head.appendChild(mid);
  mid.appendChild(meta);

  const jump = document.createElement("button");
  jump.type = "button";
  jump.className = "pane-jump";
  const focusTargetType = session.focusTarget && session.focusTarget.type;
  jump.textContent = focusTargetType === "codex-thread"
    ? t("dashboardOpenCodexSession") : t("dashboardJumpTerminal");
  jump.disabled = session.canFocus !== true;
  jump.addEventListener("click", async () => {
    window.dashboardAPI.focusSession(session.id);
    if (window.dashboardAPI && typeof window.dashboardAPI.ackCompletion === "function") {
      try { await window.dashboardAPI.ackCompletion(session.id); } catch (err) { console.warn("ack threw:", err); }
    }
  });
  const rightWrap = document.createElement("div");
  rightWrap.style.display = "flex";
  rightWrap.style.gap = "6px";
  rightWrap.style.alignItems = "center";
  rightWrap.appendChild(jump);
  rightWrap.appendChild(createHideButton(session));
  head.appendChild(rightWrap);
  return head;
}

function paneHeadMetaText(session, now) {
  const parts = [];
  const label = badgeLabel(session.badge) || t("sessionStateIdle");
  parts.push(label);
  if (session.lastEvent) parts.push(formatElapsed(now - (Number(session.lastEvent.at) || session.updatedAt || now)));
  const ctx = contextUsageText(session);
  if (ctx) parts.push(ctx);
  if (session.cwd) parts.push(session.cwd);
  return parts.join(" · ");
}

// The approval region is rebuilt each tick (cheap, and reflects new/resolved
// approvals); the composer is built once per session so typing isn't clobbered.
function buildPaneFoot(session, now) {
  const foot = document.createElement("div");
  foot.className = "pane-foot";
  const approvals = document.createElement("div");
  approvals.dataset.role = "approvals";
  foot.appendChild(approvals);
  fillApprovals(approvals, session);
  if (session.requiresCompletionAck === true) foot.appendChild(createMarkReadButton(session));
  if (canMessageSession(session)) {
    foot.appendChild(createSendComposer(session));
  } else {
    // Discoverable "why no reply box" hint instead of silent absence.
    const reason = cantMessageReason(session);
    const hintKey = {
      "need-tmux": "dashboardReplyNeedTmux",
      "not-focusable": "dashboardReplyNotFocusable",
      "no-channel": "dashboardReplyNoChannel",
    }[reason];
    if (hintKey) foot.appendChild(createText("div", "reply-hint", t(hintKey)));
  }
  return foot;
}

function fillApprovals(container, session) {
  container.replaceChildren();
  for (const approval of session.pendingApprovals || []) {
    container.appendChild(createApprovalCard(approval));
  }
}

function renderPane(session, now) {
  if (!session) {
    paneBuiltFor = null;
    paneEl.replaceChildren(createText("div", "pane-empty", t("dashboardSelectSession")));
    return;
  }

  if (paneBuiltFor !== session.id) {
    // Full rebuild for a newly selected session.
    paneEl.replaceChildren();
    paneEl.appendChild(buildPaneHead(session));
    const convo = document.createElement("div");
    convo.className = "pane-convo";
    if (session.hasTranscript === true) {
      const scroll = document.createElement("div");
      scroll.className = "detail-scroll";
      fillDetailScroll(scroll, session.id);
      convo.appendChild(scroll);
    } else {
      convo.appendChild(createText("div", "pane-empty", t("dashboardConversationNoTranscript")));
    }
    paneEl.appendChild(convo);
    paneEl.appendChild(buildPaneFoot(session, now));
    paneBuiltFor = session.id;
  }

  // Surgical per-tick updates (same session): keep header/composer stable.
  const meta = paneEl.querySelector('.pane-head-meta[data-role="meta"]');
  if (meta) meta.textContent = paneHeadMetaText(session, now);
  if (session.hasTranscript === true) {
    const scroll = paneEl.querySelector(".pane-convo .detail-scroll");
    if (scroll) fillDetailScroll(scroll, session.id);
  }
  const approvals = paneEl.querySelector('.pane-foot [data-role="approvals"]');
  if (approvals) fillApprovals(approvals, session);
}

function renderEmpty() {
  railEl.replaceChildren();
  paneEl.replaceChildren(createText("div", "pane-empty", t("dashboardEmptyHint") || t("dashboardEmpty")));
  paneBuiltFor = null;
}

function render(options = {}) {
  if (activeEdit && !options.force) return;
  const sessions = Array.isArray(snapshot.sessions) ? snapshot.sessions : [];
  const count = sessions.length;
  titleEl.textContent = t("dashboardWindowTitle");
  countEl.textContent = t("dashboardCount").replace("{n}", count);
  document.title = t("dashboardWindowTitle");
  renderQuotaSummary(sessions);

  if (count === 0) {
    selectedSessionId = null;
    renderEmpty();
    return;
  }

  const now = Date.now();
  const byId = new Map(sessions.map((session) => [session.id, session]));

  // Selection maintenance: clear a gone session, default to the first.
  if (selectedSessionId && !byId.has(selectedSessionId)) { selectedSessionId = null; paneBuiltFor = null; }
  if (!selectedSessionId) selectedSessionId = sessions[0].id;

  // Keep the selected session's transcript fresh.
  const selected = byId.get(selectedSessionId);
  if (selected && selected.hasTranscript === true) refreshTranscript(selectedSessionId);

  // Drop per-session/approval local state for sessions that have gone away.
  for (const id of [...detailCache.keys()]) if (!byId.has(id)) detailCache.delete(id);
  for (const id of [...composerDraft.keys()]) if (!byId.has(id)) composerDraft.delete(id);
  const liveApprovalIds = new Set();
  for (const session of sessions) {
    for (const approval of session.pendingApprovals || []) {
      if (approval && approval.approvalId) liveApprovalIds.add(approval.approvalId);
    }
  }
  for (const id of [...elicitationState.keys()]) if (!liveApprovalIds.has(id)) elicitationState.delete(id);
  for (const id of [...planDraft.keys()]) if (!liveApprovalIds.has(id)) planDraft.delete(id);
  for (const id of [...decidingApprovals]) if (!liveApprovalIds.has(id)) decidingApprovals.delete(id);

  renderRail(byId, now);
  renderPane(selected, now);
}

async function init() {
  window.dashboardAPI.onLangChange((payload) => {
    i18nPayload = payload || i18nPayload;
    render();
  });
  window.dashboardAPI.onSessionSnapshot((nextSnapshot) => {
    snapshot = nextSnapshot || snapshot;
    if (activeEdit && !snapshotHasSession(snapshot, activeEdit.sessionId)) {
      activeEdit = null;
      render({ force: true });
      return;
    }
    render();
  });

  const [nextI18n, nextSnapshot, canInject] = await Promise.all([
    window.dashboardAPI.getI18n(),
    window.dashboardAPI.getSnapshot(),
    typeof window.dashboardAPI.injectSupported === "function"
      ? window.dashboardAPI.injectSupported().catch(() => false)
      : Promise.resolve(false),
  ]);
  i18nPayload = nextI18n || i18nPayload;
  snapshot = nextSnapshot || snapshot;
  injectCaps = (canInject && typeof canInject === "object")
    ? { supported: !!canInject.supported, requiresTmux: !!canInject.requiresTmux, allowFocusFallback: !!canInject.allowFocusFallback }
    : { supported: !!canInject, requiresTmux: false, allowFocusFallback: false };
  render();

  setInterval(render, 1000);
}

init().catch((err) => {
  contentEl.textContent = err && err.message ? err.message : String(err);
});
