"use strict";

const { describe, it } = require("node:test");
const assert = require("node:assert");

const { parseInline, parseBlocks } = require("../src/chat-markdown");

describe("parseInline", () => {
  it("passes plain text through", () => {
    assert.deepStrictEqual(parseInline("hello"), [{ type: "text", text: "hello" }]);
  });

  it("parses bold, italic and inline code", () => {
    const nodes = parseInline("a **b** *c* `d`");
    assert.deepStrictEqual(nodes.map((n) => n.type), ["text", "strong", "text", "em", "text", "code"]);
    assert.deepStrictEqual(nodes[1].children, [{ type: "text", text: "b" }]);
    assert.strictEqual(nodes[5].text, "d");
  });

  it("nests inline code inside bold", () => {
    const nodes = parseInline("**bold `code`**");
    assert.strictEqual(nodes[0].type, "strong");
    assert.deepStrictEqual(nodes[0].children.map((n) => n.type), ["text", "code"]);
  });

  it("parses markdown links and bare URLs", () => {
    const nodes = parseInline("see [docs](https://x.dev/a) or https://y.dev/b");
    const links = nodes.filter((n) => n.type === "link");
    assert.deepStrictEqual(links, [
      { type: "link", text: "docs", href: "https://x.dev/a" },
      { type: "link", text: "https://y.dev/b", href: "https://y.dev/b" },
    ]);
  });

  it("leaves unbalanced markers as text", () => {
    assert.deepStrictEqual(parseInline("2 * 3 = 6"), [{ type: "text", text: "2 * 3 = 6" }]);
    assert.deepStrictEqual(parseInline("a ** b"), [{ type: "text", text: "a ** b" }]);
  });
});

describe("parseBlocks", () => {
  it("splits headings, paragraphs and hr", () => {
    const blocks = parseBlocks("## 一句话重点\n\n今天最值得关注\n\n---\n\ntail");
    assert.deepStrictEqual(blocks.map((b) => b.type), ["heading", "para", "hr", "para"]);
    assert.strictEqual(blocks[0].level, 2);
  });

  it("keeps single newlines inside one paragraph as separate lines", () => {
    const blocks = parseBlocks("line1\nline2");
    assert.strictEqual(blocks.length, 1);
    assert.strictEqual(blocks[0].lines.length, 2);
  });

  it("groups list items and distinguishes ordered lists", () => {
    const blocks = parseBlocks("- a\n- b\n\n1. x\n2. y");
    assert.deepStrictEqual(blocks.map((b) => [b.type, b.ordered]), [["list", false], ["list", true]]);
    assert.strictEqual(blocks[0].items.length, 2);
    assert.strictEqual(blocks[1].items.length, 2);
  });

  it("captures fenced code verbatim (no inline parsing)", () => {
    const blocks = parseBlocks("```js\nconst a = \"**not bold**\";\n```");
    assert.deepStrictEqual(blocks, [{ type: "code", lang: "js", text: 'const a = "**not bold**";' }]);
  });

  it("survives an unterminated fence", () => {
    const blocks = parseBlocks("```\nabc");
    assert.deepStrictEqual(blocks, [{ type: "code", lang: "", text: "abc" }]);
  });

  it("groups quote lines", () => {
    const blocks = parseBlocks("> a\n> b");
    assert.strictEqual(blocks.length, 1);
    assert.strictEqual(blocks[0].type, "quote");
    assert.strictEqual(blocks[0].lines.length, 2);
  });

  it("handles the report shape from the screenshots", () => {
    const blocks = parseBlocks("**今天 AI 圈** (整理)\n\n## 1. 标题\n\n**核心：** 内容");
    assert.deepStrictEqual(blocks.map((b) => b.type), ["para", "heading", "para"]);
    assert.strictEqual(blocks[1].inline[0].text, "1. 标题");
  });
});
