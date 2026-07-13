"use strict";

// Injection-safe markdown for chat surfaces (pet-chat window + dashboard
// conversation pane). Agent replies arrive as markdown-ish plain text; this
// renders the common subset — headings, bold/italic, inline & fenced code,
// lists, quotes, hr, links — by building DOM nodes, never innerHTML, so
// arbitrary reply text can't inject markup. Parsing is pure (node-testable);
// painting takes any container and works off its ownerDocument. Styling is
// left to each surface's own `.md-*` CSS.

(function (root) {
  // ── inline ──
  // `code` wins over everything inside it; **bold** and *italic* recurse so
  // "**bold `code`**" nests; [text](url) and bare http(s) URLs become links.
  const INLINE_RE = /(`+)([^`]|[^`][\s\S]*?[^`])\1(?!`)|\*\*((?:[^*]|\*(?!\*))+)\*\*|\*([^*\s](?:[^*\n]*[^*\s])?)\*|\[([^\]\n]+)\]\((https?:\/\/[^\s)]+)\)|(https?:\/\/[^\s<>"')\]]+)/g;

  // → [{ type: "text"|"code"|"link", text, href? } | { type: "strong"|"em", children }]
  function parseInline(text) {
    const src = String(text == null ? "" : text);
    const out = [];
    // Fresh regex per call: parseInline recurses for strong/em children, and a
    // shared global regex's lastIndex would be clobbered mid-iteration.
    const re = new RegExp(INLINE_RE.source, "g");
    let last = 0;
    let m;
    while ((m = re.exec(src)) !== null) {
      if (m.index > last) out.push({ type: "text", text: src.slice(last, m.index) });
      if (m[2] != null) out.push({ type: "code", text: m[2].trim() });
      else if (m[3] != null) out.push({ type: "strong", children: parseInline(m[3]) });
      else if (m[4] != null) out.push({ type: "em", children: parseInline(m[4]) });
      else if (m[5] != null) out.push({ type: "link", text: m[5], href: m[6] });
      else if (m[7] != null) out.push({ type: "link", text: m[7], href: m[7] });
      last = re.lastIndex;
    }
    if (last < src.length) out.push({ type: "text", text: src.slice(last) });
    return out;
  }

  const FENCE_RE = /^\s{0,3}```\s*(\S*)\s*$/;
  const HEADING_RE = /^(#{1,6})\s+(.*)$/;
  const HR_RE = /^\s{0,3}(?:-{3,}|\*{3,}|_{3,})\s*$/;
  const UL_RE = /^\s{0,3}[-*+]\s+(.*)$/;
  const OL_RE = /^\s{0,3}\d{1,3}[.)]\s+(.*)$/;
  const QUOTE_RE = /^\s{0,3}>\s?(.*)$/;

  // → [{ type: "heading", level, inline } | { type: "code", lang, text }
  //    | { type: "list", ordered, items: [inline] } | { type: "quote", lines: [inline] }
  //    | { type: "hr" } | { type: "para", lines: [inline] }]
  function parseBlocks(text) {
    const lines = String(text == null ? "" : text).split(/\r?\n/);
    const blocks = [];
    let para = null;

    function flushPara() {
      if (para) { blocks.push(para); para = null; }
    }

    for (let i = 0; i < lines.length; i++) {
      const line = lines[i];
      let m;
      if ((m = FENCE_RE.exec(line))) {
        flushPara();
        const lang = m[1] || "";
        const body = [];
        i++;
        while (i < lines.length && !FENCE_RE.test(lines[i])) { body.push(lines[i]); i++; }
        blocks.push({ type: "code", lang, text: body.join("\n") });
        continue; // the closing fence line (or EOF) is consumed
      }
      if (!line.trim()) { flushPara(); continue; }
      if ((m = HEADING_RE.exec(line))) {
        flushPara();
        blocks.push({ type: "heading", level: m[1].length, inline: parseInline(m[2].trim()) });
        continue;
      }
      if (HR_RE.test(line)) {
        flushPara();
        blocks.push({ type: "hr" });
        continue;
      }
      if ((m = UL_RE.exec(line)) || (m = OL_RE.exec(line))) {
        flushPara();
        const ordered = !UL_RE.test(line);
        const items = [parseInline(m[1])];
        while (i + 1 < lines.length) {
          const nm = ordered ? OL_RE.exec(lines[i + 1]) : UL_RE.exec(lines[i + 1]);
          if (!nm) break;
          items.push(parseInline(nm[1]));
          i++;
        }
        blocks.push({ type: "list", ordered, items });
        continue;
      }
      if ((m = QUOTE_RE.exec(line))) {
        flushPara();
        const qlines = [parseInline(m[1])];
        while (i + 1 < lines.length && (m = QUOTE_RE.exec(lines[i + 1]))) {
          qlines.push(parseInline(m[1]));
          i++;
        }
        blocks.push({ type: "quote", lines: qlines });
        continue;
      }
      if (!para) para = { type: "para", lines: [] };
      para.lines.push(parseInline(line));
    }
    flushPara();
    return blocks;
  }

  // ── painting ──

  function paintInline(doc, parent, nodes, onLink) {
    for (const node of nodes || []) {
      if (node.type === "text") {
        parent.appendChild(doc.createTextNode(node.text));
      } else if (node.type === "code") {
        const code = doc.createElement("code");
        code.className = "md-code";
        code.textContent = node.text;
        parent.appendChild(code);
      } else if (node.type === "strong" || node.type === "em") {
        const wrap = doc.createElement(node.type === "strong" ? "strong" : "em");
        paintInline(doc, wrap, node.children, onLink);
        parent.appendChild(wrap);
      } else if (node.type === "link") {
        const a = doc.createElement("a");
        a.className = "md-link";
        a.textContent = node.text;
        a.title = node.href;
        // No real href: navigation must never happen inside these windows.
        // The surface decides what a link click means (usually openExternal).
        if (typeof onLink === "function") {
          a.addEventListener("click", (ev) => {
            ev.preventDefault();
            onLink(node.href);
          });
        }
        parent.appendChild(a);
      }
    }
  }

  function paintLines(doc, parent, inlineLines, onLink) {
    inlineLines.forEach((inline, index) => {
      if (index > 0) parent.appendChild(doc.createElement("br"));
      paintInline(doc, parent, inline, onLink);
    });
  }

  // Static icons for the code-block copy button (constants, never user text,
  // so innerHTML is safe here).
  const COPY_ICON_SVG = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><rect x="9" y="9" width="11" height="11" rx="2.5"/><path d="M5 14.5V5.5A2.5 2.5 0 0 1 7.5 3h9"/></svg>';
  const CHECK_ICON_SVG = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.4" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><polyline points="4.5 12.5 10 18 19.5 6.5"/></svg>';

  // Telegram-style code block: one tinted container with a header band (the
  // language name on the left, a quiet icon-only copy button on the right)
  // and the <pre> body sharing the same background. Copy goes through
  // opts.onCopy when provided, else navigator.clipboard; the button swaps to
  // a check mark on success.
  function paintCodeBlock(doc, container, block, opts) {
    const wrap = doc.createElement("div");
    wrap.className = "md-preblock";

    const head = doc.createElement("div");
    head.className = "md-pre-head";
    const lang = doc.createElement("span");
    lang.className = "md-pre-lang";
    lang.textContent = block.lang || "text";
    head.appendChild(lang);

    const copyBtn = doc.createElement("button");
    copyBtn.type = "button";
    copyBtn.className = "md-copy";
    copyBtn.innerHTML = COPY_ICON_SVG;
    copyBtn.title = (opts && opts.copyLabel) || "Copy";
    copyBtn.addEventListener("click", () => {
      const flash = () => {
        copyBtn.innerHTML = CHECK_ICON_SVG;
        copyBtn.classList.add("ok");
        setTimeout(() => { copyBtn.innerHTML = COPY_ICON_SVG; copyBtn.classList.remove("ok"); }, 1200);
      };
      if (opts && typeof opts.onCopy === "function") {
        opts.onCopy(block.text);
        flash();
      } else if (typeof navigator !== "undefined" && navigator.clipboard) {
        navigator.clipboard.writeText(block.text).then(flash, () => {});
      }
    });
    head.appendChild(copyBtn);
    wrap.appendChild(head);

    const pre = doc.createElement("pre");
    pre.className = "md-pre";
    const code = doc.createElement("code");
    if (block.lang) code.dataset.lang = block.lang;
    code.textContent = block.text;
    pre.appendChild(code);
    wrap.appendChild(pre);
    container.appendChild(wrap);
  }

  // Replace container's content with the rendered markdown. opts.onLink(href)
  // makes links interactive; without it they render as inert styled text.
  // opts.copyLabel / opts.onCopy feed the code-block copy button.
  // opts.fencedRenderers maps a fence language to a custom painter
  // (container, rawText) — e.g. "ui" → generative UI blocks; a painter that
  // throws falls back to the ordinary code block so nothing is ever lost.
  function renderMarkdownInto(container, text, opts) {
    const doc = container.ownerDocument;
    const onLink = opts && opts.onLink;
    const fencedRenderers = (opts && opts.fencedRenderers) || null;
    container.textContent = "";
    for (const block of parseBlocks(text)) {
      if (block.type === "code" && fencedRenderers && typeof fencedRenderers[block.lang] === "function") {
        try {
          fencedRenderers[block.lang](container, block.text);
          continue;
        } catch {} // fall through to the plain code block
      }
      if (block.type === "heading") {
        const h = doc.createElement("div");
        h.className = `md-h md-h${Math.min(block.level, 4)}`;
        paintInline(doc, h, block.inline, onLink);
        container.appendChild(h);
      } else if (block.type === "code") {
        paintCodeBlock(doc, container, block, opts);
      } else if (block.type === "list") {
        const list = doc.createElement(block.ordered ? "ol" : "ul");
        list.className = "md-list";
        for (const item of block.items) {
          const li = doc.createElement("li");
          paintInline(doc, li, item, onLink);
          list.appendChild(li);
        }
        container.appendChild(list);
      } else if (block.type === "quote") {
        const quote = doc.createElement("blockquote");
        quote.className = "md-quote";
        paintLines(doc, quote, block.lines, onLink);
        container.appendChild(quote);
      } else if (block.type === "hr") {
        const hr = doc.createElement("div");
        hr.className = "md-hr";
        container.appendChild(hr);
      } else {
        const p = doc.createElement("div");
        p.className = "md-p";
        paintLines(doc, p, block.lines, onLink);
        container.appendChild(p);
      }
    }
  }

  const api = { parseInline, parseBlocks, renderMarkdownInto };

  if (typeof module === "object" && module.exports) {
    module.exports = api;
  } else if (root && typeof root === "object") {
    root.ClawdChatMarkdown = api;
  }
})(typeof window !== "undefined" ? window : (typeof self !== "undefined" ? self : globalThis));
