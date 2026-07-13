"use strict";

// Generative UI blocks for chat surfaces: the model emits a ```ui fenced
// block containing a json-render-style flat spec ({ root, elements }), and
// this module validates it against a whitelist catalog (Chart / Actions /
// Stack) and renders it as DOM/SVG — never HTML, never code, so a hostile
// or confused model can't inject anything. Parsing/validation is pure
// (node-testable); painting works off the container's ownerDocument, same
// split as chat-markdown.js. Wire format follows vercel-labs/json-render so
// the vocabulary can later ride real json-render renderers or MCP Apps.

(function (root) {
  const SVG_NS = "http://www.w3.org/2000/svg";

  const MAX_ELEMENTS = 32;
  const MAX_DEPTH = 4;
  const MAX_SERIES = 6;
  const MAX_POINTS = 120;
  const MAX_BUTTONS = 8;
  const MAX_TEXT = 400;
  const MAX_TODO_ITEMS = 20;
  const MAX_REMINDER_MINUTES = 30 * 24 * 60; // 30 days out, tops

  // Categorical palettes from the dataviz reference instance (first 6 slots),
  // validated per surface with its six-checks script — dark against the clawd
  // chart well #10131c (all pass; CVD 10.3 sits in the floor band, covered by
  // the always-on legend + 2px bar gaps as secondary encoding), light against
  // calico #f1e8d8 / cloudling #e3eaf4 (all pass; aqua/yellow contrast WARN →
  // relief rule, covered by the legend and per-mark tooltips). Slot ORDER is
  // the CVD-safety mechanism — never reorder or restyle single slots without
  // re-running the validator. Skin accents are deliberately NOT used for
  // series: cloudling's accent collides with slot 1 outright.
  const PALETTES = {
    light: ["#2a78d6", "#1baf7a", "#eda100", "#008300", "#4a3aa7", "#e34948"],
    dark: ["#3987e5", "#199e70", "#c98500", "#008300", "#9085e9", "#e66767"],
  };

  // Injected into system prompts so both brains speak the same vocabulary.
  const UI_PROMPT = [
    "需要展示数据图表、待办清单、定时提醒或给用户可点的操作按钮时,输出一个 ```ui 围栏代码块,内容是一个 JSON(块内不要有任何解释文字):",
    '{"root":"<元素id>","elements":{"<元素id>":{"type":"Chart|Actions|Todo|Reminder|Stack","props":{...},"children":[]}}}',
    'Chart 的 props: {"kind":"line"或"bar","title":"可选标题","labels":["x轴刻度",...],"series":[{"label":"系列名","data":[数字,...]}]}',
    'Actions 的 props: {"buttons":[{"label":"按钮文字","value":"点击后替用户发送的消息(可选,缺省发送label)"}]}',
    'Todo 的 props: {"title":"可选标题","items":[{"text":"事项","done":false},...]} — 渲染成可勾选的清单。',
    'Reminder 的 props: {"label":"提醒内容","minutes":分钟数} 或 {"label":"提醒内容","at":"HH:MM"} — 渲染成一张提醒卡,用户点「设置提醒」后应用会到点提醒;时间到 HH:MM 已过就顺延到明天。',
    "Stack 没有 props,children 数组里放子元素 id,用于把多个组件组合在一个块里。",
    "只在确实有数据要展示、有清单/提醒要立、或需要用户从几个选项里选择时使用;普通聊天不要用。",
  ].join("\n");

  // ── validation (pure) ──

  function isPlainObject(v) {
    return Boolean(v) && typeof v === "object" && !Array.isArray(v);
  }

  function isShortString(v, max) {
    return typeof v === "string" && v.length <= max;
  }

  function validateChart(props) {
    if (props.kind != null && props.kind !== "line" && props.kind !== "bar") return "Chart.kind must be line|bar";
    if (props.title != null && !isShortString(props.title, MAX_TEXT)) return "bad Chart.title";
    if (!Array.isArray(props.series) || !props.series.length || props.series.length > MAX_SERIES) {
      return "Chart.series must be 1.." + MAX_SERIES + " series";
    }
    for (const s of props.series) {
      if (!isPlainObject(s)) return "bad series entry";
      if (s.label != null && !isShortString(s.label, MAX_TEXT)) return "bad series label";
      if (!Array.isArray(s.data) || !s.data.length || s.data.length > MAX_POINTS) {
        return "series.data must be 1.." + MAX_POINTS + " numbers";
      }
      for (const v of s.data) {
        if (typeof v !== "number" || !Number.isFinite(v)) return "series.data must be finite numbers";
      }
    }
    if (props.labels != null) {
      if (!Array.isArray(props.labels) || props.labels.length > MAX_POINTS) return "bad Chart.labels";
      for (const l of props.labels) {
        if (!isShortString(l, MAX_TEXT)) return "bad Chart.labels";
      }
    }
    return "";
  }

  function validateTodo(props) {
    if (props.title != null && !isShortString(props.title, MAX_TEXT)) return "bad Todo.title";
    if (!Array.isArray(props.items) || !props.items.length || props.items.length > MAX_TODO_ITEMS) {
      return "Todo.items must be 1.." + MAX_TODO_ITEMS + " items";
    }
    for (const item of props.items) {
      if (!isPlainObject(item)) return "bad todo item";
      if (typeof item.text !== "string" || !item.text.trim() || item.text.length > MAX_TEXT) return "bad todo item text";
      if (item.done != null && typeof item.done !== "boolean") return "bad todo done flag";
    }
    return "";
  }

  const REMINDER_AT_RE = /^([01]?\d|2[0-3]):[0-5]\d$/;

  function validateReminder(props) {
    if (typeof props.label !== "string" || !props.label.trim() || props.label.length > MAX_TEXT) {
      return "bad Reminder.label";
    }
    const hasMinutes = props.minutes != null;
    const hasAt = props.at != null;
    if (!hasMinutes && !hasAt) return "Reminder needs minutes or at";
    if (hasMinutes && (!Number.isInteger(props.minutes) || props.minutes < 1 || props.minutes > MAX_REMINDER_MINUTES)) {
      return "bad Reminder.minutes";
    }
    if (hasAt && !(typeof props.at === "string" && REMINDER_AT_RE.test(props.at))) return "bad Reminder.at (HH:MM)";
    return "";
  }

  function validateActions(props) {
    if (!Array.isArray(props.buttons) || !props.buttons.length || props.buttons.length > MAX_BUTTONS) {
      return "Actions.buttons must be 1.." + MAX_BUTTONS + " buttons";
    }
    for (const b of props.buttons) {
      if (!isPlainObject(b)) return "bad button entry";
      if (typeof b.label !== "string" || !b.label.trim() || b.label.length > 60) return "bad button label";
      if (b.value != null && !isShortString(b.value, MAX_TEXT)) return "bad button value";
    }
    return "";
  }

  // → { ok: true, spec } | { ok: false, error, partial? }
  // partial=true means the JSON itself doesn't parse yet — during streaming
  // that's the normal mid-flight state, so callers show a placeholder.
  function parseUiSpec(text) {
    let raw;
    try {
      raw = JSON.parse(String(text == null ? "" : text));
    } catch {
      return { ok: false, partial: true, error: "incomplete JSON" };
    }
    if (!isPlainObject(raw)) return { ok: false, error: "spec must be an object" };
    const elements = raw.elements;
    if (typeof raw.root !== "string" || !raw.root || !isPlainObject(elements)) {
      return { ok: false, error: "spec needs root + elements" };
    }
    if (Object.keys(elements).length > MAX_ELEMENTS) return { ok: false, error: "too many elements" };

    const seen = new Set(); // shared nodes and cycles both rejected
    function validateElement(id, depth) {
      if (depth > MAX_DEPTH) return "nesting too deep";
      if (seen.has(id)) return "cycle or shared element: " + id;
      seen.add(id);
      const el = elements[id];
      if (!isPlainObject(el)) return "missing element: " + id;
      const props = el.props == null ? {} : el.props;
      if (!isPlainObject(props)) return "bad props on: " + id;
      if (el.type === "Chart") return validateChart(props);
      if (el.type === "Actions") return validateActions(props);
      if (el.type === "Todo") return validateTodo(props);
      if (el.type === "Reminder") return validateReminder(props);
      if (el.type === "Stack") {
        const children = el.children;
        if (!Array.isArray(children) || !children.length) return "Stack needs children: " + id;
        for (const child of children) {
          if (typeof child !== "string") return "bad child ref in: " + id;
          const err = validateElement(child, depth + 1);
          if (err) return err;
        }
        return "";
      }
      return "unknown component: " + String(el.type);
    }

    const error = validateElement(raw.root, 1);
    return error ? { ok: false, error } : { ok: true, spec: { root: raw.root, elements } };
  }

  // ── chart painting helpers (pure math) ──

  function fmtNum(v) {
    const abs = Math.abs(v);
    if (abs >= 1e6) return trimZeros(v / 1e6) + "M";
    if (abs >= 1e3) return trimZeros(v / 1e3) + "k";
    return trimZeros(v);
  }

  function trimZeros(v) {
    return String(Math.round(v * 100) / 100);
  }

  // y-domain across all series; bars are anchored at 0 so include it.
  function chartDomain(series, kind) {
    let min = Infinity;
    let max = -Infinity;
    for (const s of series) {
      for (const v of s.data) {
        if (v < min) min = v;
        if (v > max) max = v;
      }
    }
    if (kind === "bar") {
      min = Math.min(min, 0);
      max = Math.max(max, 0);
    }
    if (min === max) { min -= 1; max += 1; }
    return { min, max };
  }

  // ── painting ──

  function svgEl(doc, tag, attrs) {
    const node = doc.createElementNS(SVG_NS, tag);
    for (const key of Object.keys(attrs || {})) node.setAttribute(key, attrs[key]);
    return node;
  }

  function seriesColor(index, surface) {
    const palette = PALETTES[surface === "light" ? "light" : "dark"];
    return palette[index % palette.length];
  }

  // Bar with only the DATA end rounded (baseline end stays square) — the
  // dataviz mark spec; a plain rect's rx would round the baseline too.
  function barPath(x, w, top, bottom, dataEndIsTop) {
    const r = Math.min(3, w / 2, Math.max(0.5, bottom - top));
    if (dataEndIsTop) {
      return `M${x},${bottom} L${x},${top + r} Q${x},${top} ${x + r},${top} L${x + w - r},${top} Q${x + w},${top} ${x + w},${top + r} L${x + w},${bottom} Z`;
    }
    return `M${x},${top} L${x + w},${top} L${x + w},${bottom - r} Q${x + w},${bottom} ${x + w - r},${bottom} L${x + r},${bottom} Q${x},${bottom} ${x},${bottom - r} Z`;
  }

  // Native SVG tooltip — the hover layer for these micro-charts.
  function markTitle(doc, mark, text) {
    const title = doc.createElementNS(SVG_NS, "title");
    title.textContent = text;
    mark.appendChild(title);
  }

  function pointLabel(props, seriesEntry, index, value) {
    const parts = [];
    if (seriesEntry.label) parts.push(seriesEntry.label);
    if (Array.isArray(props.labels) && props.labels[index] != null) parts.push(props.labels[index]);
    parts.push(String(value));
    return parts.join(" · ");
  }

  // Sample ≤ n indices evenly, always keeping first and last.
  function sampleIndices(length, n) {
    if (length <= n) return Array.from({ length }, (_, i) => i);
    const out = [];
    for (let i = 0; i < n; i++) out.push(Math.round((i * (length - 1)) / (n - 1)));
    return [...new Set(out)];
  }

  function renderChart(doc, container, props, opts) {
    const surface = (opts && opts.surface) === "light" ? "light" : "dark";
    const kind = props.kind === "bar" ? "bar" : "line";
    const figure = doc.createElement("figure");
    figure.className = "uib-chart";
    if (props.title) {
      const title = doc.createElement("div");
      title.className = "uib-title";
      title.textContent = props.title;
      figure.appendChild(title);
    }

    const W = 320;
    const H = 170;
    const x0 = 36;
    const x1 = W - 8;
    const y0 = 8;
    const y1 = H - 18;
    const { min, max } = chartDomain(props.series, kind);
    const yFor = (v) => y1 - ((v - min) / (max - min)) * (y1 - y0);
    const svg = svgEl(doc, "svg", { viewBox: `0 0 ${W} ${H}`, role: "img" });

    // gridlines + y tick labels (5 lines)
    for (let tick = 0; tick <= 4; tick++) {
      const v = min + ((max - min) * tick) / 4;
      const y = yFor(v);
      const line = svgEl(doc, "line", { x1: x0, x2: x1, y1: y, y2: y, "stroke-width": 1 });
      line.style.stroke = "var(--w-line)";
      svg.appendChild(line);
      const label = svgEl(doc, "text", { x: x0 - 4, y: y + 2.5, "text-anchor": "end", "font-size": 8 });
      label.style.fill = "var(--w-mut)";
      label.textContent = fmtNum(v);
      svg.appendChild(label);
    }

    const n = Math.max(...props.series.map((s) => s.data.length));
    if (kind === "line") {
      const xFor = (i) => (n === 1 ? (x0 + x1) / 2 : x0 + ((x1 - x0) * i) / (n - 1));
      props.series.forEach((s, si) => {
        const points = s.data.map((v, i) => `${xFor(i)},${yFor(v)}`).join(" ");
        const path = svgEl(doc, "polyline", {
          points, fill: "none", "stroke-width": 2,
          "stroke-linejoin": "round", "stroke-linecap": "round",
        });
        path.style.stroke = seriesColor(si, surface);
        if (s.label) markTitle(doc, path, s.label);
        svg.appendChild(path);
        if (s.data.length <= 12) {
          s.data.forEach((v, i) => {
            const dot = svgEl(doc, "circle", { cx: xFor(i), cy: yFor(v), r: 2.2 });
            dot.style.fill = seriesColor(si, surface);
            markTitle(doc, dot, pointLabel(props, s, i, v));
            svg.appendChild(dot);
          });
        }
      });
      if (Array.isArray(props.labels) && props.labels.length) {
        for (const i of sampleIndices(Math.min(n, props.labels.length), 6)) {
          const label = svgEl(doc, "text", { x: xFor(i), y: H - 5, "text-anchor": "middle", "font-size": 8 });
          label.style.fill = "var(--w-mut)";
          label.textContent = props.labels[i];
          svg.appendChild(label);
        }
      }
    } else {
      const groupW = (x1 - x0) / n;
      const barW = Math.min(16, (groupW * 0.72) / props.series.length);
      const zeroY = yFor(Math.max(min, Math.min(max, 0)));
      props.series.forEach((s, si) => {
        s.data.forEach((v, i) => {
          const cx = x0 + groupW * (i + 0.5);
          const x = cx - (barW * props.series.length) / 2 + si * barW;
          const vy = yFor(v);
          const top = Math.min(vy, zeroY);
          const bottom = Math.max(vy, zeroY, top + 1);
          // 2px surface gap between adjacent bars; data end rounded, baseline square
          const bar = svgEl(doc, "path", {
            d: barPath(x, Math.max(1, barW - 2), top, bottom, v >= 0),
          });
          bar.style.fill = seriesColor(si, surface);
          markTitle(doc, bar, pointLabel(props, s, i, v));
          svg.appendChild(bar);
        });
      });
      if (Array.isArray(props.labels) && props.labels.length) {
        for (const i of sampleIndices(Math.min(n, props.labels.length), 8)) {
          const label = svgEl(doc, "text", {
            x: x0 + groupW * (i + 0.5), y: H - 5, "text-anchor": "middle", "font-size": 8,
          });
          label.style.fill = "var(--w-mut)";
          label.textContent = props.labels[i];
          svg.appendChild(label);
        }
      }
    }
    figure.appendChild(svg);

    // Legend rule (dataviz): ≥2 series ALWAYS get a legend (identity must
    // never be color-alone); a single series needs none — the title names it.
    if (props.series.length >= 2) {
      const legend = doc.createElement("div");
      legend.className = "uib-legend";
      props.series.forEach((s, si) => {
        const item = doc.createElement("span");
        item.className = "lg";
        const swatch = doc.createElement("span");
        swatch.className = "sw";
        swatch.style.background = seriesColor(si, surface);
        item.appendChild(swatch);
        item.appendChild(doc.createTextNode(s.label || `#${si + 1}`));
        legend.appendChild(item);
      });
      figure.appendChild(legend);
    }
    container.appendChild(figure);
  }

  // Local tick state only: the checklist lives in the conversation, and a
  // repaint (history re-render) resets it to the spec's done flags. Real
  // task tracking is the Reminder/agent side's job, not this widget's.
  function renderTodo(doc, container, props) {
    const card = doc.createElement("div");
    card.className = "uib-todo";
    if (props.title) {
      const title = doc.createElement("div");
      title.className = "uib-title";
      title.textContent = props.title;
      card.appendChild(title);
    }
    const list = doc.createElement("ul");
    for (const item of props.items) {
      const li = doc.createElement("li");
      if (item.done) li.classList.add("done");
      const tick = doc.createElement("button");
      tick.type = "button";
      tick.className = "tick";
      li.appendChild(tick);
      const text = doc.createElement("span");
      text.className = "tx";
      text.textContent = item.text;
      li.appendChild(text);
      li.addEventListener("click", () => li.classList.toggle("done"));
      list.appendChild(li);
    }
    card.appendChild(list);
    container.appendChild(card);
  }

  // When the reminder should fire, from the card's props. "at" in the past
  // rolls to tomorrow (alarm-clock semantics). Pure for tests.
  function computeFireAt(props, now) {
    if (props.minutes != null) return now + props.minutes * 60000;
    const [h, m] = props.at.split(":").map(Number);
    const d = new Date(now);
    d.setHours(h, m, 0, 0);
    let t = d.getTime();
    if (t <= now) t += 86400000;
    return t;
  }

  function clockLabel(ts) {
    const d = new Date(ts);
    return `${String(d.getHours()).padStart(2, "0")}:${String(d.getMinutes()).padStart(2, "0")}`;
  }

  // Stable per-card id so re-clicking after a repaint replaces the same
  // reminder in main instead of stacking duplicates.
  function specHash(value) {
    const str = JSON.stringify(value);
    let hash = 5381;
    for (let i = 0; i < str.length; i++) hash = ((hash << 5) + hash + str.charCodeAt(i)) >>> 0;
    return hash.toString(36);
  }

  const CLOCK_SVG = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><circle cx="12" cy="12" r="9"/><polyline points="12 7 12 12 15.5 14"/></svg>';

  // The card renders the ASK; scheduling only happens on the user's tap
  // (opts.onReminder → main-process reminder service), and the same tap spot
  // becomes the cancel affordance while armed.
  function renderReminder(doc, container, props, opts) {
    const labels = (opts && opts.labels) || {};
    const card = doc.createElement("div");
    card.className = "uib-reminder";
    const icon = doc.createElement("span");
    icon.className = "ri";
    icon.innerHTML = CLOCK_SVG; // static icon constant
    card.appendChild(icon);
    const body = doc.createElement("div");
    body.className = "rb";
    const label = doc.createElement("div");
    label.className = "rl";
    label.textContent = props.label;
    body.appendChild(label);
    const time = doc.createElement("div");
    time.className = "rt";
    time.textContent = clockLabel(computeFireAt(props, Date.now()));
    body.appendChild(time);
    card.appendChild(body);

    if (opts && typeof opts.onReminder === "function") {
      const id = `uibr-${specHash(props)}`;
      const btn = doc.createElement("button");
      btn.type = "button";
      btn.textContent = labels.reminderSet || "设置提醒";
      btn.addEventListener("click", async () => {
        if (btn.disabled) return;
        if (card.classList.contains("armed")) {
          if (typeof opts.onReminderCancel === "function") {
            try { await opts.onReminderCancel(id); } catch {}
          }
          card.classList.remove("armed");
          btn.textContent = labels.reminderSet || "设置提醒";
          return;
        }
        btn.disabled = true;
        const fireAt = computeFireAt(props, Date.now());
        let result = null;
        try { result = await opts.onReminder({ id, label: props.label, fireAt }); } catch {}
        btn.disabled = false;
        if (result && result.ok) {
          card.classList.add("armed");
          time.textContent = `${labels.reminderArmed || "已设置提醒"} · ${clockLabel(fireAt)}`;
          btn.textContent = labels.reminderCancel || "取消提醒";
        }
      });
      card.appendChild(btn);
    }
    container.appendChild(card);
  }

  function renderActions(doc, container, props, opts) {
    const row = doc.createElement("div");
    row.className = "uib-actions";
    for (const b of props.buttons) {
      const btn = doc.createElement("button");
      btn.type = "button";
      btn.textContent = b.label;
      btn.addEventListener("click", () => {
        btn.classList.add("sent");
        if (opts && typeof opts.onAction === "function") opts.onAction(b.value || b.label);
      });
      row.appendChild(btn);
    }
    container.appendChild(row);
  }

  function renderElement(doc, container, spec, id, opts) {
    const el = spec.elements[id];
    const props = el.props == null ? {} : el.props;
    if (el.type === "Chart") renderChart(doc, container, props, opts);
    else if (el.type === "Actions") renderActions(doc, container, props, opts);
    else if (el.type === "Todo") renderTodo(doc, container, props);
    else if (el.type === "Reminder") renderReminder(doc, container, props, opts);
    else if (el.type === "Stack") {
      const stack = doc.createElement("div");
      stack.className = "uib-stack";
      for (const child of el.children) renderElement(doc, stack, spec, child, opts);
      container.appendChild(stack);
    }
  }

  function note(doc, container, className, text) {
    const box = doc.createElement("div");
    box.className = className;
    box.textContent = text;
    container.appendChild(box);
  }

  // Parse + render a ```ui fenced block's text into container. While the
  // JSON is still streaming in, paints a quiet placeholder (each delta
  // repaints the whole bubble, so the finished spec replaces it).
  function renderUiBlock(container, text, opts) {
    const doc = container.ownerDocument;
    const labels = (opts && opts.labels) || {};
    const result = parseUiSpec(text);
    if (result.ok) {
      renderElement(doc, container, result.spec, result.spec.root, opts);
      return;
    }
    if (result.partial) {
      note(doc, container, "uib-pending", labels.generating || "界面生成中…");
      return;
    }
    note(doc, container, "uib-error", `${labels.invalid || "界面数据无法渲染"} (${result.error})`);
  }

  const api = {
    parseUiSpec,
    renderUiBlock,
    UI_PROMPT,
    __test: {
      fmtNum, chartDomain, sampleIndices, validateChart, validateActions,
      validateTodo, validateReminder, computeFireAt, specHash, barPath, PALETTES,
    },
  };

  if (typeof module === "object" && module.exports) {
    module.exports = api;
  } else if (root && typeof root === "object") {
    root.ClawdChatUiBlocks = api;
  }
})(typeof window !== "undefined" ? window : (typeof self !== "undefined" ? self : globalThis));
