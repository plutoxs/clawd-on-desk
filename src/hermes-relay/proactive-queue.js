"use strict";

// DND backlog for Hermes proactive messages: while Do-Not-Disturb is on the
// pet stays silent and messages queue here; on DND exit the caller flushes a
// single summary bubble ("你有 N 条新消息"). Content already lives in the
// relay display history — this queue only carries what the summary needs.

const DEFAULT_MAX_ITEMS = 50;

function createProactiveQueue({ maxItems = DEFAULT_MAX_ITEMS } = {}) {
  let items = [];

  return {
    push(item) {
      items.push({
        kind: (item && item.kind) || "system",
        text: String((item && item.text) || ""),
        ts: Date.now(),
      });
      if (items.length > maxItems) items = items.slice(-maxItems);
    },

    size: () => items.length,

    // Drain the backlog into a summary descriptor (null when empty):
    // { count, latestText } — latestText is the newest message, so a single
    // queued reminder reads verbatim instead of as an opaque count.
    flush() {
      if (!items.length) return null;
      const latest = items[items.length - 1];
      const summary = { count: items.length, latestText: latest.text };
      items = [];
      return summary;
    },

    clear() {
      items = [];
    },
  };
}

module.exports = { createProactiveQueue, DEFAULT_MAX_ITEMS };
