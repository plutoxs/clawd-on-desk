"use strict";

// Codex-style "work with apps" for the pet chat: enumerate other
// applications' windows through desktopCapturer, and re-grab a pinned
// window's pixels fresh at every send. List thumbnails stay small (picker
// UI); captures go out near-native so text in the shot stays readable.
// macOS gates all of this behind the Screen Recording permission.

const { desktopCapturer, systemPreferences } = require("electron");

const LIST_THUMB_SIZE = { width: 320, height: 200 };
const CAPTURE_SIZE = { width: 2400, height: 1500 };

// Pure: drop our own windows (the chat panel picking itself is never what the
// user means) and unnamed sources the picker couldn't label anyway.
function filterWindowSources(sources, ownTitles) {
  const own = new Set((ownTitles || []).filter(Boolean));
  return (sources || []).filter((s) => s
    && s.id
    && String(s.name || "").trim()
    && !own.has(s.name));
}

// Pure: macOS is the only platform that gates window capture; elsewhere the
// permission is implicitly granted.
function screenAccessStatusFor(platform, getMediaAccessStatus) {
  if (platform !== "darwin") return "granted";
  try { return getMediaAccessStatus("screen"); } catch { return "unknown"; }
}

function screenAccessStatus() {
  return screenAccessStatusFor(
    process.platform,
    (kind) => systemPreferences.getMediaAccessStatus(kind),
  );
}

function dataUrlOf(image) {
  try {
    if (image && !image.isEmpty()) return image.toDataURL();
  } catch {}
  return "";
}

// → { status, windows: [{ id, name, thumbnail, appIcon }] } — plain
// serializable objects, ready to cross the IPC boundary.
async function listAppWindows({ ownTitles } = {}) {
  const status = screenAccessStatus();
  let sources = [];
  try {
    sources = await desktopCapturer.getSources({
      types: ["window"],
      thumbnailSize: LIST_THUMB_SIZE,
      fetchWindowIcons: true,
    });
  } catch {
    return { status, windows: [] };
  }
  const windows = filterWindowSources(sources, ownTitles).map((s) => ({
    id: s.id,
    name: s.name,
    thumbnail: dataUrlOf(s.thumbnail),
    appIcon: dataUrlOf(s.appIcon),
  }));
  return { status, windows };
}

// Fresh high-res grab of one window; null when it is gone (closed/minimized
// beyond reach) so the caller can tell the user instead of sending nothing.
async function captureAppWindow(sourceId) {
  if (!sourceId) return null;
  let sources = [];
  try {
    sources = await desktopCapturer.getSources({
      types: ["window"],
      thumbnailSize: CAPTURE_SIZE,
    });
  } catch {
    return null;
  }
  const source = sources.find((s) => s && s.id === sourceId);
  if (!source || !source.thumbnail || source.thumbnail.isEmpty()) return null;
  try {
    return { name: source.name || "window", png: source.thumbnail.toPNG() };
  } catch {
    return null;
  }
}

module.exports = {
  listAppWindows,
  captureAppWindow,
  screenAccessStatus,
  __test: { filterWindowSources, screenAccessStatusFor, LIST_THUMB_SIZE, CAPTURE_SIZE },
};
