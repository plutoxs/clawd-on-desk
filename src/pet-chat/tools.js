"use strict";

// Built-in pet-chat tools. Two for MVP:
// - get_work_status: read-only view over Clawd's own session snapshot; no approval.
// - read_file: reads a local text file; ALWAYS gated by a per-call user approval
//   card in the chat window (requestApproval resolves 'allow' | 'deny').

const fsDefault = require("fs");

const READ_FILE_MAX_BYTES = 64 * 1024;
const BINARY_EXTENSIONS = /\.(png|jpe?g|gif|webp|bmp|ico|pdf|zip|gz|tar|7z|rar|exe|dll|so|dylib|xlsx?|docx?|pptx?|mp[34]|mov|avi|woff2?|ttf)$/i;

const TOOL_DEFINITIONS = [
  {
    name: "get_work_status",
    description:
      "查看当前桌面上各 AI coding agent 会话的工作状态(agent 名称、运行状态、标题、最近输出)。用户问“在忙什么/有什么在跑/干完了吗”这类问题时使用。",
    input_schema: { type: "object", properties: {}, additionalProperties: false },
  },
  {
    name: "read_file",
    description:
      "读取用户本机的一个文本文件(绝对路径)。每次调用都需要用户在气泡里确认。二进制文件不支持。",
    input_schema: {
      type: "object",
      properties: {
        path: { type: "string", description: "文件的绝对路径" },
      },
      required: ["path"],
      additionalProperties: false,
    },
  },
];

// Compact, prompt-friendly summary of the session snapshot entries
// (state-session-snapshot.js shape: agentId, state, badge, displayTitle, ...).
function summarizeWorkStatus(entries) {
  const list = Array.isArray(entries) ? entries.filter((e) => e && !e.headless) : [];
  if (!list.length) return "当前没有正在跟踪的 agent 会话。";
  const lines = list.slice(0, 12).map((e) => {
    const title = e.displayTitle || e.sessionTitle || e.cwd || e.id || "(untitled)";
    const badge = e.badge || e.state || "unknown";
    const last = e.assistantLastOutput
      ? ` · 最近输出: ${String(e.assistantLastOutput).replace(/\s+/g, " ").slice(0, 80)}`
      : "";
    return `- [${e.agentId || "agent"}] ${title} — ${badge}${last}`;
  });
  const extra = list.length > 12 ? `\n(另有 ${list.length - 12} 个会话省略)` : "";
  return `共 ${list.length} 个会话:\n${lines.join("\n")}${extra}`;
}

function looksBinary(buf) {
  const sample = buf.subarray(0, Math.min(buf.length, 1024));
  let suspicious = 0;
  for (const byte of sample) {
    if (byte === 0) return true;
    if (byte < 7 || (byte > 14 && byte < 32 && byte !== 27)) suspicious += 1;
  }
  return sample.length > 0 && suspicious / sample.length > 0.1;
}

function readTextFile(rawPath, { fs = fsDefault, maxBytes = READ_FILE_MAX_BYTES } = {}) {
  const filePath = String(rawPath || "").trim();
  if (!filePath) return { ok: false, error: "路径为空" };
  if (BINARY_EXTENSIONS.test(filePath)) {
    return { ok: false, error: "这是二进制/文档格式文件,当前只支持读取文本文件" };
  }
  let stat;
  try { stat = fs.statSync(filePath); } catch {
    return { ok: false, error: "文件不存在或无法访问" };
  }
  if (!stat.isFile()) return { ok: false, error: "路径不是一个文件" };
  let fd = null;
  try {
    fd = fs.openSync(filePath, "r");
    const size = Math.min(stat.size, maxBytes);
    const buf = Buffer.alloc(size);
    fs.readSync(fd, buf, 0, size, 0);
    if (looksBinary(buf)) return { ok: false, error: "内容看起来是二进制,不读取" };
    const truncated = stat.size > maxBytes;
    return {
      ok: true,
      text: buf.toString("utf8") + (truncated ? `\n\n[文件共 ${stat.size} 字节,已截断到前 ${maxBytes} 字节]` : ""),
    };
  } catch (err) {
    return { ok: false, error: `读取失败: ${err && err.message ? err.message : String(err)}` };
  } finally {
    if (fd !== null) { try { fs.closeSync(fd); } catch {} }
  }
}

// Executor: returns { content, isError } for the tool_result block.
// `requestApproval({ id, name, input, label })` → Promise<'allow'|'deny'>.
function createToolExecutor({ getSessionSnapshot, requestApproval, fs = fsDefault } = {}) {
  return async function executeTool({ id, name, input }) {
    if (name === "get_work_status") {
      const entries = typeof getSessionSnapshot === "function" ? getSessionSnapshot() : [];
      return { content: summarizeWorkStatus(entries), isError: false };
    }

    if (name === "read_file") {
      const filePath = input && input.path;
      if (typeof requestApproval !== "function") {
        return { content: "内部错误: 审批通道不可用", isError: true };
      }
      const decision = await requestApproval({
        id,
        name,
        input,
        label: String(filePath || ""),
      });
      if (decision !== "allow") {
        return { content: "用户拒绝了这次文件读取。", isError: true };
      }
      const result = readTextFile(filePath, { fs });
      if (!result.ok) return { content: result.error, isError: true };
      return { content: result.text, isError: false };
    }

    return { content: `未知工具: ${name}`, isError: true };
  };
}

module.exports = {
  TOOL_DEFINITIONS,
  READ_FILE_MAX_BYTES,
  summarizeWorkStatus,
  readTextFile,
  looksBinary,
  createToolExecutor,
};
