import {
  MESSAGE_TYPES,
  createMessage,
  isColorTweakerMessage,
} from "../shared/messages.js";

const SESSION_STORAGE_KEY = "colorTweakerTabSessions";
const RECORDING_STATE_KEY = "colorTweakerRecordingState";
const OFFSCREEN_RECORDER_PATH = "offscreen/recorder.html";
const PANEL_REFLOW_DELAY_MS = 450;
const MAX_RECORDING_WIDTH = 2560;
const MAX_RECORDING_HEIGHT = 1440;
const FRAME_SOURCE_ID_RE = /^frame-(\d+)-([^:]+):(.*)$/s;
const sessions = new Map();
let persistQueue = Promise.resolve();
let recordingState = { status: "idle" };
let creatingOffscreenRecorder = null;
let debuggerCapture = null;
const cancelledRecordingIds = new Set();

chrome.sidePanel
  .setPanelBehavior({ openPanelOnActionClick: false })
  .catch((error) => console.error("Unable to configure side panel", error));

const sessionsReady = chrome.storage.session
  .get(SESSION_STORAGE_KEY)
  .then((result) => {
    const stored = result[SESSION_STORAGE_KEY] || {};
    for (const [tabId, session] of Object.entries(stored)) {
      sessions.set(Number(tabId), { ...session, snapshot: null });
    }
  });

const recordingStateReady = chrome.storage.session
  .get(RECORDING_STATE_KEY)
  .then((result) => {
    recordingState = result[RECORDING_STATE_KEY] || { status: "idle" };
  })
  .then(() => syncRecordingAction(recordingState));

function recordingCanStop(state = recordingState) {
  return ["starting", "recording"].includes(state.status);
}

function assertRecordingNotCancelled(recordingId) {
  if (cancelledRecordingIds.has(recordingId)) {
    throw new Error("Recording was stopped.");
  }
}

async function syncRecordingAction(state) {
  const canStop = recordingCanStop(state);
  const stopping = state.status === "stopping";
  await Promise.all([
    chrome.action.setBadgeText({ text: canStop ? "STOP" : stopping ? "…" : "" }),
    chrome.action.setBadgeBackgroundColor({ color: canStop ? "#b4233c" : "#64566f" }),
    chrome.action.setTitle({
      title: canStop
        ? "Stop ColorTweaker recording (Ctrl+Shift+Y)"
        : stopping
          ? "Finishing ColorTweaker recording"
          : "Open ColorTweaker",
    }),
  ]);
}

chrome.action.onClicked.addListener((tab) => {
  if (recordingCanStop()) {
    stopTabRecording().catch((error) =>
      console.error("ColorTweaker action failed", error),
    );
    return;
  }
  if (recordingState.status === "stopping") return;
  if (!Number.isInteger(tab.windowId)) {
    console.error(
      "ColorTweaker action failed",
      new Error("The active browser window is unavailable."),
    );
    return;
  }
  chrome.sidePanel
    .open({ windowId: tab.windowId })
    .catch((error) => console.error("ColorTweaker action failed", error));
});

chrome.commands.onCommand.addListener((command) => {
  if (command !== "stop-recording") return;
  recordingStateReady
    .then(() => {
      if (recordingCanStop()) return stopTabRecording();
      return null;
    })
    .catch((error) => console.error("ColorTweaker recording stop failed", error));
});

function publicRecordingState() {
  return { ...recordingState };
}

async function publishRecordingState(nextState) {
  recordingState = { ...nextState };
  await chrome.storage.session.set({
    [RECORDING_STATE_KEY]: recordingState,
  });
  await syncRecordingAction(recordingState);
  chrome.runtime
    .sendMessage(
      createMessage(MESSAGE_TYPES.RECORDING_STATE, {
        state: publicRecordingState(),
      }),
    )
    .catch(() => {});
  return publicRecordingState();
}

function recordingIsBusy() {
  return ["starting", "recording", "stopping", "scoring"].includes(
    recordingState.status,
  );
}

function scoringEndpoint(value) {
  const endpoint = String(value || "").trim();
  if (!endpoint) return "";
  const url = new URL(endpoint);
  if (!/^https?:$/.test(url.protocol)) {
    throw new Error("The scoring endpoint must use HTTP or HTTPS.");
  }
  return url.href;
}

function frameRate(value) {
  const parsed = Math.round(Number(value));
  if (!Number.isFinite(parsed) || parsed < 1 || parsed > 60) {
    throw new Error("Recording FPS must be between 1 and 60.");
  }
  return parsed;
}

function delay(milliseconds) {
  return new Promise((resolve) => setTimeout(resolve, milliseconds));
}

async function closePanelBeforeRecording(tabId) {
  const tab = await chrome.tabs.get(tabId);
  let closed = false;

  if (typeof chrome.sidePanel?.close === "function") {
    try {
      await chrome.sidePanel.close({ windowId: tab.windowId });
      closed = true;
    } catch {
      // Fall through to the side panel's own close handler for older/unsupported cases.
    }
  }

  if (!closed) {
    await chrome.runtime
      .sendMessage(createMessage(MESSAGE_TYPES.RECORDING_CLOSE_PANEL))
      .catch(() => {});
  }

  // Let the captured tab expand and finish the browser's side-panel transition.
  await delay(PANEL_REFLOW_DELAY_MS);
}

async function installPageRecordingShortcut(tabId) {
  try {
    await chrome.scripting.executeScript({
      target: { tabId },
      func: () => {
        globalThis.__ctRemoveRecordingShortcut?.();
        let timer = null;
        const remove = () => {
          document.removeEventListener("keydown", handleKeyDown, true);
          clearTimeout(timer);
          if (globalThis.__ctRemoveRecordingShortcut === remove) {
            delete globalThis.__ctRemoveRecordingShortcut;
          }
        };
        const handleKeyDown = (event) => {
          if (
            event.ctrlKey &&
            event.shiftKey &&
            !event.altKey &&
            event.code === "KeyY"
          ) {
            event.preventDefault();
            event.stopImmediatePropagation();
            chrome.runtime.sendMessage({ type: "ct:recording-stop" }).catch(() => {});
            remove();
          }
        };
        document.addEventListener("keydown", handleKeyDown, true);
        timer = setTimeout(remove, 10000);
        globalThis.__ctRemoveRecordingShortcut = remove;
      },
    });
  } catch {
    // Chrome's registered command and toolbar STOP action remain available.
  }
}

async function ensureOffscreenRecorder() {
  const offscreenUrl = chrome.runtime.getURL(OFFSCREEN_RECORDER_PATH);
  const contexts = await chrome.runtime.getContexts({
    contextTypes: ["OFFSCREEN_DOCUMENT"],
    documentUrls: [offscreenUrl],
  });
  if (contexts.length) return;
  if (!creatingOffscreenRecorder) {
    creatingOffscreenRecorder = chrome.offscreen
      .createDocument({
        url: OFFSCREEN_RECORDER_PATH,
        reasons: ["USER_MEDIA", "BLOBS"],
        justification:
          "Record a user-requested tab for up to five seconds and prepare the video download.",
      })
      .finally(() => {
        creatingOffscreenRecorder = null;
      });
  }
  await creatingOffscreenRecorder;
}

async function stopDebuggerCapture(recordingId, stopRecorder = false) {
  const capture = debuggerCapture;
  if (!capture || (recordingId && capture.recordingId !== recordingId)) return;
  debuggerCapture = null;
  clearTimeout(capture.startTimeout);
  try {
    await chrome.debugger.sendCommand(capture.target, "Page.stopScreencast");
  } catch {
    // The target may already have stopped or detached.
  }
  try {
    await chrome.debugger.detach(capture.target);
  } catch {
    // The debugger may already have detached with the tab.
  }
  if (stopRecorder) {
    await chrome.runtime
      .sendMessage(
        createMessage(MESSAGE_TYPES.OFFSCREEN_RECORDING_STOP, {
          recordingId: capture.recordingId,
        }),
      )
      .catch(() => {});
  }
}

async function failDebuggerCapture(capture, error) {
  if (debuggerCapture !== capture) return;
  await stopDebuggerCapture(capture.recordingId, true);
  await publishRecordingState({
    ...recordingState,
    status: "error",
    error: error?.message || "The tab screencast failed.",
    completedAt: Date.now(),
  });
}

async function forwardLatestScreencastFrame(capture) {
  if (capture.forwardingFrame) return;
  capture.forwardingFrame = true;
  try {
    while (debuggerCapture === capture && capture.pendingFrame) {
      const data = capture.pendingFrame;
      capture.pendingFrame = null;
      const response = await chrome.runtime.sendMessage(
        createMessage(MESSAGE_TYPES.OFFSCREEN_SCREENCAST_FRAME, {
          recordingId: capture.recordingId,
          data,
        }),
      );
      if (!response?.ok) {
        throw new Error(response?.error || "The screencast frame was rejected.");
      }
    }
  } catch (error) {
    await failDebuggerCapture(capture, error);
  } finally {
    capture.forwardingFrame = false;
    if (debuggerCapture === capture && capture.pendingFrame) {
      void forwardLatestScreencastFrame(capture);
    }
  }
}

chrome.debugger.onEvent.addListener((source, method, parameters) => {
  const capture = debuggerCapture;
  if (
    !capture ||
    source.tabId !== capture.tabId ||
    method !== "Page.screencastFrame"
  ) {
    return;
  }
  chrome.debugger
    .sendCommand(capture.target, "Page.screencastFrameAck", {
      sessionId: parameters.sessionId,
    })
    .catch(() => {});
  capture.pendingFrame = parameters.data;
  void forwardLatestScreencastFrame(capture);
});

chrome.debugger.onDetach.addListener((source, reason) => {
  const capture = debuggerCapture;
  if (!capture || source.tabId !== capture.tabId) return;
  debuggerCapture = null;
  chrome.runtime
    .sendMessage(
      createMessage(MESSAGE_TYPES.OFFSCREEN_RECORDING_STOP, {
        recordingId: capture.recordingId,
      }),
    )
    .catch(() => {});
  publishRecordingState({
    ...recordingState,
    status: "error",
    error: `Tab recording was detached (${reason || "unknown reason"}).`,
    completedAt: Date.now(),
  }).catch(() => {});
});

async function startTabRecording(message) {
  await recordingStateReady;
  if (recordingIsBusy()) throw new Error("A recording is already in progress.");
  if (!Number.isInteger(message.tabId)) {
    throw new Error("A target tab is required for recording.");
  }
  const selectedFrameRate = frameRate(message.frameRate);
  const endpoint = scoringEndpoint(message.endpoint);
  const recordingId = crypto.randomUUID();
  await publishRecordingState({
    status: "starting",
    recordingId,
    tabId: message.tabId,
    frameRate: selectedFrameRate,
    maxDurationMs: 5000,
    source: "debugger",
    score: null,
    scoreError: "",
    error: "",
  });

  try {
    await ensureOffscreenRecorder();
    assertRecordingNotCancelled(recordingId);
    const targetTab = await chrome.tabs.get(message.tabId);
    const target = { tabId: message.tabId };
    await chrome.debugger.attach(target, "1.3");
    const capture = {
      recordingId,
      tabId: message.tabId,
      target,
      pendingFrame: null,
      forwardingFrame: false,
      startTimeout: null,
    };
    debuggerCapture = capture;
    capture.startTimeout = setTimeout(() => {
      failDebuggerCapture(
        capture,
        new Error("The tab did not produce a screencast frame in time."),
      );
    }, 5000);
    assertRecordingNotCancelled(recordingId);
    await chrome.debugger.sendCommand(target, "Page.enable");
    await installPageRecordingShortcut(message.tabId);
    await closePanelBeforeRecording(message.tabId);
    assertRecordingNotCancelled(recordingId);
    const metrics = await chrome.debugger.sendCommand(target, "Page.getLayoutMetrics");
    const viewport = metrics?.cssVisualViewport || metrics?.cssLayoutViewport || {};
    const cssWidth = Math.max(1, Number(viewport.clientWidth) || 1280);
    const cssHeight = Math.max(1, Number(viewport.clientHeight) || 720);
    const scaleResult = await chrome.debugger.sendCommand(target, "Runtime.evaluate", {
      expression: "window.devicePixelRatio",
      returnByValue: true,
    });
    const deviceScale = Math.min(
      1.5,
      Math.max(1, Number(scaleResult?.result?.value) || 1),
    );
    const fitScale = Math.min(
      deviceScale,
      MAX_RECORDING_WIDTH / cssWidth,
      MAX_RECORDING_HEIGHT / cssHeight,
    );
    const width = Math.max(1, Math.round(cssWidth * fitScale));
    const height = Math.max(1, Math.round(cssHeight * fitScale));
    const response = await chrome.runtime.sendMessage(
      createMessage(MESSAGE_TYPES.OFFSCREEN_RECORDING_START, {
        recordingId,
        mode: "screencast",
        frameRate: selectedFrameRate,
        endpoint,
        width,
        height,
      }),
    );
    if (!response?.ok) {
      throw new Error(response?.error || "The offscreen recorder did not start.");
    }
    assertRecordingNotCancelled(recordingId);
    await chrome.debugger.sendCommand(target, "Page.startScreencast", {
      format: "jpeg",
      quality: 92,
      maxWidth: width,
      maxHeight: height,
      everyNthFrame: 1,
    });
    return { ok: true, state: publicRecordingState() };
  } catch (error) {
    cancelledRecordingIds.delete(recordingId);
    await stopDebuggerCapture(recordingId, true);
    await publishRecordingState({ status: "idle" });
    throw error;
  }
}

async function stopTabRecording() {
  await recordingStateReady;
  if (!recordingIsBusy()) return { ok: true, state: publicRecordingState() };
  const recordingId = recordingState.recordingId;
  cancelledRecordingIds.add(recordingId);
  await publishRecordingState({ ...recordingState, status: "stopping" });
  await stopDebuggerCapture(recordingId);
  const response = await chrome.runtime.sendMessage(
    createMessage(MESSAGE_TYPES.OFFSCREEN_RECORDING_STOP, { recordingId }),
  );
  if (!response?.ok) {
    throw new Error(response?.error || "The recorder could not be stopped.");
  }
  return { ok: true, state: publicRecordingState() };
}

function isOffscreenRecorder(sender) {
  return sender.url === chrome.runtime.getURL(OFFSCREEN_RECORDER_PATH);
}

function validScore(score) {
  return (
    typeof score === "number" && Number.isFinite(score) ||
    Array.isArray(score) &&
      score.length > 0 &&
      score.every((value) => typeof value === "number" && Number.isFinite(value))
  );
}

async function handleRecordingMessage(message, sender) {
  await recordingStateReady;
  if (message.type === MESSAGE_TYPES.RECORDING_GET_STATE) {
    await ensureOffscreenRecorder();
    return { ok: true, state: publicRecordingState() };
  }
  if (message.type === MESSAGE_TYPES.RECORDING_START) {
    return startTabRecording(message);
  }
  if (message.type === MESSAGE_TYPES.RECORDING_STOP) {
    return stopTabRecording();
  }

  if (!isOffscreenRecorder(sender)) return null;
  if (message.recordingId !== recordingState.recordingId) {
    return { ok: false, error: "This recording is no longer active." };
  }
  if (message.type === MESSAGE_TYPES.OFFSCREEN_RECORDING_STARTED) {
    if (debuggerCapture?.recordingId === message.recordingId) {
      clearTimeout(debuggerCapture.startTimeout);
      debuggerCapture.startTimeout = null;
    }
    return {
      ok: true,
      state: await publishRecordingState({
        ...recordingState,
        status: "recording",
        startedAt: message.startedAt || Date.now(),
      }),
    };
  }
  if (message.type === MESSAGE_TYPES.OFFSCREEN_RECORDING_CAPTURED) {
    cancelledRecordingIds.delete(message.recordingId);
    await stopDebuggerCapture(message.recordingId);
    const filename = String(message.filename || "color-tweaker-recording.mp4")
      .replace(/[\\/:*?"<>|]+/g, "-")
      .replace(/^\.+/, "");
    const downloadId = await chrome.downloads.download({
      url: message.objectUrl,
      filename,
      saveAs: false,
    });
    return {
      ok: true,
      downloadId,
      state: await publishRecordingState({
        ...recordingState,
        status: message.scoring ? "scoring" : "complete",
        filename,
        downloadId,
        completedAt: Date.now(),
      }),
    };
  }
  if (message.type === MESSAGE_TYPES.OFFSCREEN_RECORDING_SCORE) {
    cancelledRecordingIds.delete(message.recordingId);
    if (!message.error && !validScore(message.score)) {
      throw new Error("The recorder returned an invalid score.");
    }
    return {
      ok: true,
      state: await publishRecordingState({
        ...recordingState,
        status: "complete",
        score: message.error ? null : message.score,
        scoreError: message.error || "",
        completedAt: Date.now(),
      }),
    };
  }
  if (message.type === MESSAGE_TYPES.OFFSCREEN_RECORDING_ERROR) {
    cancelledRecordingIds.delete(message.recordingId);
    await stopDebuggerCapture(message.recordingId);
    return {
      ok: true,
      state: await publishRecordingState({
        ...recordingState,
        status: "error",
        error: message.error || "Recording failed.",
        completedAt: Date.now(),
      }),
    };
  }
  return null;
}

function sessionSummary(session) {
  return {
    tabId: session.tabId,
    title: session.title || "",
    url: session.url || "",
    desiredAttached: Boolean(session.desiredAttached),
    connected: Boolean(session.connected),
    needsReattach: Boolean(session.needsReattach),
    error: session.error || "",
    sourceCount:
      session.snapshot?.sources?.length ?? session.sourceCount ?? 0,
    skipped: session.snapshot?.skipped ?? session.skipped ?? 0,
  };
}

function persistSessions() {
  const stored = Object.fromEntries(
    Array.from(sessions, ([tabId, session]) => [tabId, sessionSummary(session)]),
  );
  persistQueue = persistQueue
    .catch(() => {})
    .then(() => chrome.storage.session.set({ [SESSION_STORAGE_KEY]: stored }));
  return persistQueue;
}

function publicSession(session) {
  return session
    ? {
        ...sessionSummary(session),
        snapshot: session.snapshot || null,
      }
    : null;
}

function broadcastSession(session) {
  chrome.runtime
    .sendMessage(
      createMessage(MESSAGE_TYPES.SESSION_STATE, {
        session: publicSession(session),
      }),
    )
    .catch(() => {});
}

function supportedPage(urlString) {
  let url;
  try {
    url = new URL(urlString);
  } catch {
    return { supported: false, reason: "This tab does not have a valid URL." };
  }
  if (!["http:", "https:", "file:"].includes(url.protocol)) {
    return {
      supported: false,
      reason: `ColorTweaker cannot run on ${url.protocol} pages.`,
    };
  }
  if (
    url.hostname === "chromewebstore.google.com" ||
    url.hostname === "chrome.google.com" && url.pathname.startsWith("/webstore")
  ) {
    return {
      supported: false,
      reason: "Chrome does not allow extensions to inspect the Chrome Web Store.",
    };
  }
  return { supported: true };
}

async function activeTab() {
  const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
  if (!tab?.id) throw new Error("No active tab is available.");
  return tab;
}

function originPattern(urlString) {
  try {
    const url = new URL(urlString);
    if (!/^https?:$/.test(url.protocol)) return null;
    return `${url.origin}/*`;
  } catch {
    return null;
  }
}

function externalSourceId(frameId, documentId, sourceId) {
  return `frame-${frameId}-${documentId || "current"}:${sourceId}`;
}

function sourceDocumentId(frameId, documentId) {
  return frameId === 0 ? "top" : documentId || "current";
}

function localSourceIdentity(sourceId) {
  const match = FRAME_SOURCE_ID_RE.exec(String(sourceId));
  return match
    ? {
        frameId: Number(match[1]),
        documentId: match[2],
        sourceId: match[3],
      }
    : null;
}

function remoteFailure(error, href, extra = {}) {
  const status = Number.isInteger(error?.status) ? error.status : null;
  let kind = "network";
  if (status === 401 || status === 403) kind = "authentication";
  else if (status !== null) kind = "http";
  return {
    href,
    error: error?.message || "The stylesheet could not be loaded.",
    kind,
    status,
    ...extra,
  };
}

async function hasFetchAccess(resourceUrl, pageUrl) {
  try {
    if (new URL(resourceUrl).origin === new URL(pageUrl).origin) return true;
  } catch {
    return false;
  }
  const pattern = originPattern(resourceUrl);
  return pattern
    ? chrome.permissions.contains({ origins: [pattern] })
    : false;
}

function absolutizeCssUrls(css, stylesheetUrl) {
  return css.replace(
    /url\(\s*(["']?)([^"')]+)\1\s*\)/gi,
    (match, quote, value) => {
      const reference = value.trim();
      if (/^(?:data:|blob:|https?:|#)/i.test(reference)) return match;
      try {
        const absolute = new URL(reference, stylesheetUrl).href;
        return `url("${absolute}")`;
      } catch {
        return match;
      }
    },
  );
}

function closingParen(text, openIndex) {
  let depth = 0;
  for (let index = openIndex; index < text.length; index++) {
    if (text[index] === "(") depth++;
    else if (text[index] === ")" && --depth === 0) return index;
  }
  return -1;
}

function wrapImportedCss(css, condition) {
  let rest = condition;
  let layer = null;
  let supports = null;
  const layerMatch = rest.match(/\blayer(?:\(([^)]*)\))?/i);
  if (layerMatch) {
    layer = layerMatch[1]?.trim() || "";
    rest = rest.replace(layerMatch[0], " ");
  }
  const supportsMatch = /\bsupports\s*\(/i.exec(rest);
  if (supportsMatch) {
    const open = rest.indexOf("(", supportsMatch.index);
    const close = closingParen(rest, open);
    if (close >= 0) {
      supports = rest.substring(open + 1, close).trim();
      rest = rest.substring(0, supportsMatch.index) + rest.substring(close + 1);
    }
  }

  let wrapped = css;
  const media = rest.trim();
  if (media) wrapped = `@media ${media}{\n${wrapped}\n}`;
  if (supports) {
    const supportsCondition =
      supports.startsWith("(") ||
      /^(?:selector|font-tech|font-format)\(/i.test(supports)
        ? supports
        : `(${supports})`;
    wrapped = `@supports ${supportsCondition}{\n${wrapped}\n}`;
  }
  if (layer !== null) {
    wrapped = `@layer${layer ? ` ${layer}` : ""}{\n${wrapped}\n}`;
  }
  return wrapped;
}

async function fetchStylesheet(
  url,
  pageUrl,
  visited = new Set(),
  diagnostics = { failures: [], permissionRequired: [] },
) {
  const normalized = new URL(url).href;
  if (visited.has(normalized)) return "";
  visited.add(normalized);

  const response = await fetch(normalized, { credentials: "include" });
  if (!response.ok) {
    const error = new Error(
      `Stylesheet request failed with HTTP ${response.status}.`,
    );
    error.status = response.status;
    throw error;
  }
  const css = await response.text();
  const importRe = /@import\s+(?:url\(\s*)?["']?([^"'\)\s]+)["']?\s*\)?\s*([^;]*);/gi;
  let expanded = "";
  let cursor = 0;
  let match;

  while ((match = importRe.exec(css))) {
    expanded += css.substring(cursor, match.index);
    cursor = importRe.lastIndex;
    let importedUrl;
    try {
      importedUrl = new URL(match[1], normalized).href;
    } catch {
      expanded += match[0];
      continue;
    }
    if (!(await hasFetchAccess(importedUrl, pageUrl))) {
      diagnostics.permissionRequired.push({
        href: importedUrl,
        importedBy: normalized,
      });
      expanded += `@import url("${importedUrl}") ${match[2] || ""};`;
      continue;
    }
    try {
      const imported = await fetchStylesheet(
        importedUrl,
        pageUrl,
        visited,
        diagnostics,
      );
      const condition = (match[2] || "").trim();
      expanded += condition ? wrapImportedCss(imported, condition) : imported;
    } catch (error) {
      diagnostics.failures.push(
        remoteFailure(error, importedUrl, { importedBy: normalized }),
      );
      expanded += `@import url("${importedUrl}") ${match[2] || ""};`;
    }
  }
  expanded += css.substring(cursor);
  return absolutizeCssUrls(expanded, normalized);
}

async function enrichFrameSnapshot(tab, frame, currentSnapshot) {
  let nextSnapshot = currentSnapshot;
  const loaded = [];
  const failures = [];
  const permissionRequired = [];
  for (const source of currentSnapshot?.unreadableStylesheets || []) {
    if (!(await hasFetchAccess(source.href, frame.url || tab.url))) continue;
    try {
      const diagnostics = { failures: [], permissionRequired: [] };
      loaded.push({
        id: source.id,
        href: source.href,
        text: await fetchStylesheet(
          source.href,
          frame.url || tab.url,
          new Set(),
          diagnostics,
        ),
      });
      failures.push(
        ...diagnostics.failures.map((failure) => ({
          ...failure,
          sourceId: source.id,
        })),
      );
      permissionRequired.push(...diagnostics.permissionRequired);
    } catch (error) {
      failures.push(
        remoteFailure(error, source.href, { sourceId: source.id }),
      );
    }
  }
  if (loaded.length) {
    const response = await chrome.tabs.sendMessage(
      tab.id,
      createMessage(MESSAGE_TYPES.REGISTER_REMOTE_SOURCES, {
        sources: loaded,
      }),
      { frameId: frame.frameId },
    );
    if (response?.ok && response.snapshot) nextSnapshot = response.snapshot;
  }
  return {
    frameId: frame.frameId,
    documentId: sourceDocumentId(frame.frameId, frame.documentId),
    url: frame.url || tab.url || "",
    snapshot: nextSnapshot,
    remoteFailures: failures,
    permissionRequired,
  };
}

function namespaceFrameSnapshot(frameData, order) {
  const frameId = frameData.frameId;
  const documentId = frameData.documentId || "current";
  const frameName = frameId === 0 ? "" : `[frame ${frameId}] `;
  return {
    sources: (frameData.snapshot?.sources || []).map((source) => ({
      ...source,
      id: externalSourceId(frameId, documentId, source.id),
      name: `${frameName}${source.name}`,
      documentUrl: frameData.url || "",
      order: order.value++,
    })),
    unreadableStylesheets: (
      frameData.snapshot?.unreadableStylesheets || []
    ).map((source) => ({
      ...source,
      id: externalSourceId(frameId, documentId, source.id),
      name: `${frameName}${source.name}`,
      frameId,
      frameUrl: frameData.url,
    })),
    permissionRequired: (frameData.permissionRequired || []).map((item) => ({
      ...item,
      frameId,
      frameUrl: frameData.url,
    })),
    remoteFailures: (frameData.remoteFailures || []).map((failure) => ({
      ...failure,
      id: failure.sourceId
        ? externalSourceId(frameId, documentId, failure.sourceId)
        : null,
      frameId,
      frameUrl: frameData.url,
    })),
  };
}

function aggregateFrameSnapshots(frameSnapshots, inaccessibleFrames = []) {
  const result = {
    sources: [],
    skipped: 0,
    unreadableStylesheets: [],
    permissionRequired: [],
    inaccessibleFrames,
    remoteFailures: inaccessibleFrames.map((frame) => ({
      href: frame.url,
      error: frame.error,
      kind: "frame-access",
      frameId: frame.frameId,
      frameUrl: frame.url,
    })),
  };
  const order = { value: 0 };
  for (const frameData of Array.from(frameSnapshots.values()).sort(
    (left, right) => left.frameId - right.frameId,
  )) {
    const namespaced = namespaceFrameSnapshot(frameData, order);
    result.sources.push(...namespaced.sources);
    result.unreadableStylesheets.push(...namespaced.unreadableStylesheets);
    result.permissionRequired.push(...namespaced.permissionRequired);
    result.remoteFailures.push(...namespaced.remoteFailures);
    result.skipped += frameData.snapshot?.skipped || 0;
  }
  return result;
}

async function scanFrame(tab, frame) {
  const response = await chrome.tabs.sendMessage(
    tab.id,
    createMessage(MESSAGE_TYPES.SCAN_REQUEST),
    { frameId: frame.frameId },
  );
  if (!response?.ok || !response.snapshot) {
    throw new Error(response?.error || "The page controller did not return CSS sources.");
  }
  return enrichFrameSnapshot(tab, frame, response.snapshot);
}

async function injectController(tabId, frameId) {
  const target = { tabId, frameIds: [frameId] };
  await chrome.scripting.executeScript({
    target,
    world: "MAIN",
    files: ["content/page-hooks.js"],
  });
  await chrome.scripting.executeScript({
    target,
    files: ["content/controller.js"],
  });
}

async function tabFrames(tab) {
  if (!chrome.webNavigation?.getAllFrames) {
    return [{ frameId: 0, parentFrameId: -1, url: tab.url || "" }];
  }
  const frames = await chrome.webNavigation.getAllFrames({ tabId: tab.id });
  return frames?.length
    ? frames
    : [{ frameId: 0, parentFrameId: -1, url: tab.url || "" }];
}

async function scanTab(tab) {
  const frameSnapshots = new Map();
  const inaccessibleFrames = [];
  const frames = await tabFrames(tab);
  for (const frame of frames) {
    try {
      await injectController(tab.id, frame.frameId);
      frameSnapshots.set(frame.frameId, await scanFrame(tab, frame));
    } catch (error) {
      if (frame.frameId === 0) throw error;
      inaccessibleFrames.push({
        frameId: frame.frameId,
        url: frame.url || "",
        error:
          error.message ||
          "Chrome did not allow ColorTweaker to inspect this frame.",
      });
    }
  }
  return {
    frameSnapshots,
    inaccessibleFrames,
    snapshot: aggregateFrameSnapshots(frameSnapshots, inaccessibleFrames),
  };
}

async function connectTab(tab, desiredAttached = true) {
  const support = supportedPage(tab.url || "");
  if (!support.supported) throw new Error(support.reason);
  try {
    const scan = await scanTab(tab);
    const session = {
      tabId: tab.id,
      title: tab.title || "",
      url: tab.url || "",
      desiredAttached,
      connected: true,
      needsReattach: false,
      error: "",
      snapshot: scan.snapshot,
      frameSnapshots: scan.frameSnapshots,
      inaccessibleFrames: scan.inaccessibleFrames,
    };
    sessions.set(tab.id, session);
    await persistSessions();
    broadcastSession(session);
    return session;
  } catch (error) {
    const session = {
      ...(sessions.get(tab.id) || {}),
      tabId: tab.id,
      title: tab.title || "",
      url: tab.url || "",
      desiredAttached,
      connected: false,
      needsReattach: true,
      error:
        error.message ||
        "Chrome refused access to this page. Check the extension's site access.",
      snapshot: null,
    };
    sessions.set(tab.id, session);
    await persistSessions();
    broadcastSession(session);
    throw new Error(session.error);
  }
}

async function reconcileTabSession(tab) {
  let session = sessions.get(tab.id);
  if (!session?.desiredAttached) return session || null;
  try {
    const response = await chrome.tabs.sendMessage(
      tab.id,
      createMessage(MESSAGE_TYPES.PING),
      { frameId: 0 },
    );
    if (response?.ok) {
      const scan = await scanTab(tab);
      session = {
        ...session,
        title: tab.title || "",
        url: tab.url || "",
        connected: true,
        needsReattach: false,
        error: "",
        snapshot: scan.snapshot,
        frameSnapshots: scan.frameSnapshots,
        inaccessibleFrames: scan.inaccessibleFrames,
      };
      sessions.set(tab.id, session);
    }
  } catch {
    session = {
      ...session,
      title: tab.title || "",
      url: tab.url || "",
      connected: false,
      needsReattach: true,
      error: "The page was reloaded or navigated. Attach ColorTweaker again.",
      snapshot: null,
    };
    sessions.set(tab.id, session);
  }
  await persistSessions();
  return session;
}

async function getActiveSession() {
  await sessionsReady;
  const tab = await activeTab();
  const session = await reconcileTabSession(tab);
  return {
    tab: { id: tab.id, title: tab.title || "", url: tab.url || "" },
    session: publicSession(session),
  };
}

async function detachTab(tabId) {
  const session = sessions.get(tabId);
  const frameIds = session?.frameSnapshots?.size
    ? Array.from(session.frameSnapshots.keys())
    : [0];
  await Promise.allSettled(
    frameIds.map((frameId) =>
      chrome.tabs.sendMessage(
        tabId,
        createMessage(MESSAGE_TYPES.DETACH_REQUEST),
        { frameId },
      ),
    ),
  );
  sessions.delete(tabId);
  await chrome.storage.session.remove(`colorTweakerEdits:${tabId}`);
  await persistSessions();
  broadcastSession(null);
}

async function applyUpdatesToFrames(tab, session, updates) {
  if (!(session.frameSnapshots instanceof Map)) {
    const scan = await scanTab(tab);
    session.frameSnapshots = scan.frameSnapshots;
    session.inaccessibleFrames = scan.inaccessibleFrames;
    session.snapshot = scan.snapshot;
  }

  const updatesByFrame = new Map();
  for (const update of updates || []) {
    const identity = localSourceIdentity(update?.id);
    if (!identity) continue;
    const currentDocumentId =
      session.frameSnapshots?.get(identity.frameId)?.documentId || "current";
    if (identity.documentId !== currentDocumentId) continue;
    if (!updatesByFrame.has(identity.frameId)) {
      updatesByFrame.set(identity.frameId, []);
    }
    updatesByFrame.get(identity.frameId).push({
      ...update,
      id: identity.sourceId,
    });
  }

  for (const [frameId, frameUpdates] of updatesByFrame) {
    const response = await chrome.tabs.sendMessage(
      tab.id,
      createMessage(MESSAGE_TYPES.APPLY_SOURCE_UPDATES, {
        updates: frameUpdates,
      }),
      { frameId },
    );
    if (!response?.ok || !response.snapshot) {
      throw new Error(response?.error || `CSS update failed in frame ${frameId}.`);
    }
    const previous = session.frameSnapshots?.get(frameId);
    if (previous) {
      session.frameSnapshots.set(frameId, {
        ...previous,
        snapshot: response.snapshot,
      });
    }
  }

  session.snapshot = aggregateFrameSnapshots(
    session.frameSnapshots || new Map(),
    session.inaccessibleFrames || [],
  );
  return session.snapshot;
}

async function sendToSessionFrames(tabId, session, message) {
  const frameIds = session.frameSnapshots?.size
    ? Array.from(session.frameSnapshots.keys())
    : [0];
  const results = await Promise.allSettled(
    frameIds.map((frameId) =>
      chrome.tabs.sendMessage(tabId, message, { frameId }),
    ),
  );
  const topFrameIndex = frameIds.indexOf(0);
  const topFrameResult = results[topFrameIndex >= 0 ? topFrameIndex : 0];
  if (topFrameResult?.status === "rejected") throw topFrameResult.reason;
  if (topFrameResult?.value && !topFrameResult.value.ok) {
    throw new Error(topFrameResult.value.error || "Page update failed.");
  }
}

async function handlePanelMessage(message, sender) {
  const recordingResponse = await handleRecordingMessage(message, sender);
  if (recordingResponse) return recordingResponse;
  await sessionsReady;
  if (message.type === MESSAGE_TYPES.GET_ACTIVE_SESSION) {
    return { ok: true, ...(await getActiveSession()) };
  }
  if (message.type === MESSAGE_TYPES.ATTACH_REQUEST) {
    const tab = await activeTab();
    return { ok: true, session: publicSession(await connectTab(tab)) };
  }
  if (message.type === MESSAGE_TYPES.SCAN_REQUEST) {
    const tab = await activeTab();
    const session = sessions.get(tab.id);
    if (!session?.desiredAttached) throw new Error("This tab is not attached.");
    const scan = await scanTab(tab);
    const next = {
      ...session,
      title: tab.title || "",
      url: tab.url || "",
      connected: true,
      needsReattach: false,
      error: "",
      snapshot: scan.snapshot,
      frameSnapshots: scan.frameSnapshots,
      inaccessibleFrames: scan.inaccessibleFrames,
    };
    sessions.set(tab.id, next);
    await persistSessions();
    broadcastSession(next);
    return { ok: true, session: publicSession(next) };
  }
  if (message.type === MESSAGE_TYPES.APPLY_SOURCE_UPDATES) {
    const tab = await activeTab();
    const session = sessions.get(tab.id);
    if (!session?.connected) throw new Error("This tab is not connected.");
    const nextSnapshot = await applyUpdatesToFrames(
      tab,
      session,
      message.updates,
    );
    sessions.set(tab.id, session);
    return { ok: true, snapshot: nextSnapshot };
  }
  if (
    message.type === MESSAGE_TYPES.INSPECT_START ||
    message.type === MESSAGE_TYPES.INSPECT_STOP
  ) {
    const tab =
      message.type === MESSAGE_TYPES.INSPECT_STOP &&
      Number.isInteger(message.tabId)
        ? await chrome.tabs.get(message.tabId)
        : await activeTab();
    const session = sessions.get(tab.id);
    if (!session?.connected) throw new Error("This tab is not connected.");
    await sendToSessionFrames(tab.id, session, message);
    return { ok: true };
  }
  if (
    message.type === MESSAGE_TYPES.COLOR_HIGHLIGHT_SET ||
    message.type === MESSAGE_TYPES.COLOR_HIGHLIGHT_CLEAR
  ) {
    const tab =
      message.type === MESSAGE_TYPES.COLOR_HIGHLIGHT_CLEAR &&
      Number.isInteger(message.tabId)
        ? await chrome.tabs.get(message.tabId)
        : await activeTab();
    const session = sessions.get(tab.id);
    if (!session?.connected) throw new Error("This tab is not connected.");
    await sendToSessionFrames(tab.id, session, message);
    return { ok: true };
  }
  if (message.type === MESSAGE_TYPES.DETACH_REQUEST) {
    const tab = await activeTab();
    await detachTab(tab.id);
    return { ok: true };
  }
  return null;
}

chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
  if (!isColorTweakerMessage(message)) return false;

  let task;
  if (sender.tab?.id && message.type === MESSAGE_TYPES.SOURCES_CHANGED) {
    task = (async () => {
        await sessionsReady;
        const session = sessions.get(sender.tab.id);
        if (!session?.desiredAttached) return { ok: false };
        if (message.rescanFrames || !(session.frameSnapshots instanceof Map)) {
          const scan = await scanTab(sender.tab);
          session.frameSnapshots = scan.frameSnapshots;
          session.inaccessibleFrames = scan.inaccessibleFrames;
          session.snapshot = scan.snapshot;
        } else {
          const frameId = sender.frameId ?? 0;
          const frameData = await enrichFrameSnapshot(
            sender.tab,
            {
              frameId,
              documentId: sender.documentId || "current",
              url: sender.url || sender.tab.url || "",
            },
            message.snapshot,
          );
          session.frameSnapshots.set(frameId, frameData);
          session.inaccessibleFrames = (
            session.inaccessibleFrames || []
          ).filter((frame) => frame.frameId !== frameId);
          session.snapshot = aggregateFrameSnapshots(
            session.frameSnapshots,
            session.inaccessibleFrames,
          );
        }
        const next = {
          ...session,
          title: sender.tab.title || session.title,
          url: sender.tab.url || session.url,
          connected: true,
          error: "",
        };
        sessions.set(sender.tab.id, next);
        await persistSessions();
        broadcastSession(next);
        return { ok: true };
      })();
  } else if (sender.tab?.id && message.type === MESSAGE_TYPES.INSPECT_RESULT) {
    task = chrome.runtime
      .sendMessage(
        createMessage(MESSAGE_TYPES.INSPECT_RESULT, {
          tabId: sender.tab.id,
          candidates: Array.isArray(message.candidates)
            ? message.candidates
            : [],
        }),
      )
      .then(() => ({ ok: true }));
  } else {
    task = handlePanelMessage(message, sender);
  }

  if (!task) return false;
  Promise.resolve(task)
    .then((response) => sendResponse(response))
    .catch((error) =>
      sendResponse({
        ok: false,
        error: error.message,
      }),
    );
  return true;
});

chrome.tabs.onActivated.addListener(async ({ tabId }) => {
  await sessionsReady;
  let session = sessions.get(tabId) || null;
  if (!session?.desiredAttached || session.snapshot) {
    broadcastSession(session);
    return;
  }
  try {
    session = await reconcileTabSession(await chrome.tabs.get(tabId));
    broadcastSession(session);
  } catch {
    broadcastSession(session);
  }
});

async function prepareCommittedFrame(details) {
  if (details.frameId === 0) return;
  await sessionsReady;
  const session = sessions.get(details.tabId);
  if (!session?.desiredAttached) return;
  session.frameSnapshots?.delete(details.frameId);
  session.inaccessibleFrames = (session.inaccessibleFrames || []).filter(
    (frame) => frame.frameId !== details.frameId,
  );
  try {
    await injectController(details.tabId, details.frameId);
  } catch (error) {
    session.inaccessibleFrames.push({
      frameId: details.frameId,
      url: details.url || "",
      error:
        error.message ||
        "Chrome did not allow ColorTweaker to inspect this frame.",
    });
  }
  session.snapshot = aggregateFrameSnapshots(
    session.frameSnapshots || new Map(),
    session.inaccessibleFrames,
  );
  sessions.set(details.tabId, session);
}

async function scanCommittedFrame(details) {
  if (details.frameId === 0) return;
  await sessionsReady;
  const session = sessions.get(details.tabId);
  if (!session?.desiredAttached) return;
  try {
    const tab = await chrome.tabs.get(details.tabId);
    await injectController(details.tabId, details.frameId);
    if (!(session.frameSnapshots instanceof Map)) session.frameSnapshots = new Map();
    session.frameSnapshots.set(
      details.frameId,
      await scanFrame(tab, {
        frameId: details.frameId,
        documentId: details.documentId || "current",
        url: details.url || "",
      }),
    );
    session.inaccessibleFrames = (session.inaccessibleFrames || []).filter(
      (frame) => frame.frameId !== details.frameId,
    );
  } catch (error) {
    session.frameSnapshots?.delete(details.frameId);
    session.inaccessibleFrames = (session.inaccessibleFrames || []).filter(
      (frame) => frame.frameId !== details.frameId,
    );
    session.inaccessibleFrames.push({
      frameId: details.frameId,
      url: details.url || "",
      error:
        error.message ||
        "Chrome did not allow ColorTweaker to inspect this frame.",
    });
  }
  session.snapshot = aggregateFrameSnapshots(
    session.frameSnapshots || new Map(),
    session.inaccessibleFrames,
  );
  sessions.set(details.tabId, session);
  await persistSessions();
  broadcastSession(session);
}

if (chrome.webNavigation?.onCommitted && chrome.webNavigation?.onDOMContentLoaded) {
  chrome.webNavigation.onCommitted.addListener((details) => {
    prepareCommittedFrame(details).catch(() => {});
  });

  chrome.webNavigation.onDOMContentLoaded.addListener((details) => {
    scanCommittedFrame(details).catch(() => {});
  });
}

chrome.tabs.onUpdated.addListener(async (tabId, changeInfo, tab) => {
  await sessionsReady;
  const session = sessions.get(tabId);
  if (!session?.desiredAttached) return;

  if (changeInfo.status === "loading") {
    const nextUrl = changeInfo.url || tab.url || session.url;
    let sameOrigin = false;
    try {
      sameOrigin = new URL(nextUrl).origin === new URL(session.url).origin;
    } catch {
      // Unsupported URLs are handled when the tab finishes loading.
    }
    sessions.set(tabId, {
      ...session,
      title: tab.title || session.title,
      url: nextUrl,
      connected: false,
      needsReattach: !sameOrigin,
      error: sameOrigin
        ? "Page is reloading…"
        : "Navigation requires reattachment from the extension icon.",
      snapshot: null,
    });
    await persistSessions();
    broadcastSession(sessions.get(tabId));
    return;
  }

  if (changeInfo.status === "complete") {
    const current = sessions.get(tabId);
    if (current.needsReattach) {
      current.title = tab.title || current.title;
      current.url = tab.url || current.url;
      current.error =
        "Click the extension icon on this page, then click Reattach.";
      sessions.set(tabId, current);
      await persistSessions();
      broadcastSession(current);
      return;
    }
    try {
      await connectTab(tab, true);
    } catch {
      // connectTab records and broadcasts the actionable error.
    }
  }
});

chrome.tabs.onRemoved.addListener(async (tabId) => {
  await sessionsReady;
  sessions.delete(tabId);
  await chrome.storage.session.remove(`colorTweakerEdits:${tabId}`);
  await persistSessions();
});
