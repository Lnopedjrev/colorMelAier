import { createBrowserColorAdapter } from "../shared/browser-color.js";
import { createCssParser } from "../shared/css-parser.js";
import { createCssSourceStore } from "../shared/css-sources.js";
import { createColorTweakerState } from "../shared/state.js";
import {
  MESSAGE_TYPES,
  createMessage,
  isColorTweakerMessage,
} from "../shared/messages.js";
import { initRecordingControls } from "./recording.js";

const SANDBOX_TYPES = Object.freeze({
  HOST_READY: "ct:build-preview-host-ready",
  STATE_REQUEST: "ct:build-preview-state-request",
  SOURCES_REQUEST: "ct:build-sources-request",
  CLEAR: "ct:build-preview-clear",
  READY: "ct:sandbox-ready",
  LOAD: "ct:sandbox-load-build",
  LOADED: "ct:build-loaded",
  ERROR: "ct:build-error",
  WARNING: "ct:build-warning",
  SOURCES: "ct:build-sources",
  APPLY: "ct:build-apply-updates",
  INSPECT: "ct:build-inspector",
  INSPECT_RESULT: "ct:build-inspect-result",
  HIGHLIGHT: "ct:build-color-highlight",
});

const colorAdapter = createBrowserColorAdapter(document);
const parser = createCssParser(colorAdapter);
const tabStores = new Map();
const selectedSourceIds = new Map();
const colorRows = new Map();
const panelAnimations = new WeakMap();
const reducedMotion = window.matchMedia("(prefers-reduced-motion: reduce)");
const COLOR_HIGHLIGHT_SETTING = "colorHighlightEnabled";
let autoScrollFrame = null;
let activeMode = "tab";
let activeTab = null;
let activeSession = null;
let inspectorMode = "off";
let colorHighlightKey = null;
let openColorUsagePopup = null;
let renderSequence = 0;
let applyTimer = null;
let buildPreviewSessionId = crypto.randomUUID();
let buildPreviewChannel = new BroadcastChannel(
  `ct-build-preview:${buildPreviewSessionId}`,
);
const previewReadyWaiters = new Set();
let previewReady = false;
let previewTabId = null;
let previewHostInstanceId = null;
let previewReloading = false;
let buildLoaded = false;
let buildFiles = [];
let buildName = "uploaded-build";
const buildSourceOverrides = new Map();
let buildRequestSequence = 0;
let activeBuildRequestId = null;
let recoveringBuildPreview = false;
let recoveredPreviewWasActive = false;

const elements = {
  sidepanelTop: document.getElementById("sidepanel-top"),
  quickNavButtons: document.querySelectorAll("[data-nav-direction]"),
  modeTab: document.getElementById("mode-tab"),
  modeBuild: document.getElementById("mode-build"),
  tabPanel: document.getElementById("tab-panel"),
  buildPanel: document.getElementById("build-panel"),
  recordingPanel: document.getElementById("recording-panel"),
  buildDropZone: document.getElementById("build-drop-zone"),
  buildFilesInput: document.getElementById("build-files-input"),
  buildFileSummary: document.getElementById("build-file-summary"),
  clearBuild: document.getElementById("clear-build"),
  showBuildPreview: document.getElementById("show-build-preview"),
  loadBuild: document.getElementById("load-build"),
  buildStatus: document.getElementById("build-status"),
  tabTitle: document.getElementById("tab-title"),
  tabUrl: document.getElementById("tab-url"),
  attach: document.getElementById("attach"),
  refresh: document.getElementById("refresh"),
  detach: document.getElementById("detach"),
  status: document.getElementById("status"),
  grantAccess: document.getElementById("grant-access"),
  remoteFailures: document.getElementById("remote-failures"),
  remoteFailureList: document.getElementById("remote-failure-list"),
  scanSummary: document.getElementById("scan-summary"),
  colorsPanel: document.getElementById("colors-panel"),
  colorHighlightEnabled: document.getElementById("color-highlight-enabled"),
  sourcesPanel: document.getElementById("sources-panel"),
  sourceCount: document.getElementById("source-count"),
  colorCount: document.getElementById("color-count"),
  skippedCount: document.getElementById("skipped-count"),
  inspect: document.getElementById("inspect"),
  frozenInspect: document.getElementById("frozen-inspect"),
  exportCss: document.getElementById("export-css"),
  reset: document.getElementById("reset"),
  colorList: document.getElementById("color-list"),
  sourceList: document.getElementById("source-list"),
  sourceSelect: document.getElementById("source-select"),
  sourceEditor: document.getElementById("source-editor"),
  reloadSource: document.getElementById("reload-source"),
  applySource: document.getElementById("apply-source"),
  recordTab: document.getElementById("record-tab"),
  stopRecording: document.getElementById("stop-recording"),
  recordingSettings: document.getElementById("recording-settings"),
  recordingFps: document.getElementById("recording-fps"),
  recordingEndpoint: document.getElementById("recording-endpoint"),
  saveRecordingSettings: document.getElementById("save-recording-settings"),
  recordingSettingsStatus: document.getElementById("recording-settings-status"),
  recordingStopShortcut: document.getElementById("recording-stop-shortcut"),
  recordingStatus: document.getElementById("recording-status"),
  recordingScore: document.getElementById("recording-score"),
};

function clearPanelAnimationStyles(content) {
  content.style.removeProperty("height");
  content.style.removeProperty("opacity");
  content.style.removeProperty("overflow");
}

function setPanelOpen(panel, open, animate = true) {
  const content = panel.querySelector(":scope > .collapsible-content");
  const summary = panel.querySelector(":scope > .section-summary");
  if (!content || !summary) return Promise.resolve();

  const running = panelAnimations.get(panel);
  if (running?.target === open) return running.promise;
  if (!running && panel.dataset.expanded === String(open)) {
    return Promise.resolve();
  }

  const startHeight = panel.open ? content.getBoundingClientRect().height : 0;
  running?.animation.cancel();
  running?.resolve();
  panelAnimations.delete(panel);

  if (!panel.open) panel.open = true;
  panel.dataset.expanded = String(open);
  summary.setAttribute("aria-expanded", String(open));

  if (!animate || reducedMotion.matches) {
    panel.open = open;
    clearPanelAnimationStyles(content);
    return Promise.resolve();
  }

  const endHeight = open ? content.scrollHeight : 0;
  content.style.height = `${startHeight}px`;
  content.style.overflow = "hidden";
  const animation = content.animate(
    [
      { height: `${startHeight}px`, opacity: startHeight ? 1 : 0 },
      { height: `${endHeight}px`, opacity: open ? 1 : 0 },
    ],
    {
      duration: open ? 320 : 260,
      easing: "cubic-bezier(0.22, 1, 0.36, 1)",
      fill: "forwards",
    },
  );

  let resolveAnimation;
  const promise = new Promise((resolve) => {
    resolveAnimation = resolve;
  });
  const state = {
    animation,
    promise,
    resolve: resolveAnimation,
    target: open,
  };
  panelAnimations.set(panel, state);

  animation.finished
    .then(() => {
      if (panelAnimations.get(panel) !== state) return;
      panelAnimations.delete(panel);
      animation.cancel();
      panel.open = open;
      clearPanelAnimationStyles(content);
      resolveAnimation();
    })
    .catch(() => {});
  return promise;
}

function setupCollapsiblePanel(panel) {
  const summary = panel.querySelector(":scope > .section-summary");
  if (!summary) return;
  panel.dataset.expanded = String(panel.open);
  summary.setAttribute("aria-expanded", String(panel.open));
  summary.addEventListener("click", (event) => {
    event.preventDefault();
    setPanelOpen(panel, panel.dataset.expanded !== "true");
  });
}

function cancelAutoScroll() {
  if (autoScrollFrame !== null) cancelAnimationFrame(autoScrollFrame);
  autoScrollFrame = null;
}

function scrollToElement(element, alignment = "center") {
  cancelAutoScroll();
  const scroller = document.scrollingElement;
  if (!scroller) return;
  const start = scroller.scrollTop;
  const rect = element.getBoundingClientRect();
  const maximum = Math.max(0, scroller.scrollHeight - window.innerHeight);
  const offset =
    alignment === "start"
      ? element === elements.sidepanelTop
        ? 0
        : 12
      : (window.innerHeight - rect.height) / 2;
  const target =
    element === elements.sidepanelTop
      ? 0
      : Math.min(maximum, Math.max(0, start + rect.top - offset));
  const distance = target - start;
  if (reducedMotion.matches || Math.abs(distance) < 2) {
    scroller.scrollTop = target;
    return;
  }

  const duration = Math.min(700, Math.max(380, 320 + Math.abs(distance) * 0.24));
  const startedAt = performance.now();
  const step = (now) => {
    const progress = Math.min(1, (now - startedAt) / duration);
    const eased =
      progress < 0.5
        ? 4 * progress ** 3
        : 1 - (-2 * progress + 2) ** 3 / 2;
    scroller.scrollTop = start + distance * eased;
    if (progress < 1) autoScrollFrame = requestAnimationFrame(step);
    else autoScrollFrame = null;
  };
  autoScrollFrame = requestAnimationFrame(step);
}

function navigationSections() {
  const controls = activeMode === "build" ? elements.buildPanel : elements.tabPanel;
  return [
    elements.sidepanelTop,
    controls,
    elements.recordingPanel,
    elements.colorsPanel,
    elements.sourcesPanel,
  ].filter((section) => section && !section.hidden);
}

function directionalTarget(direction) {
  const scroller = document.scrollingElement;
  if (!scroller) return null;
  const position = scroller.scrollTop;
  const maximum = Math.max(0, scroller.scrollHeight - window.innerHeight);
  if (direction === "previous" && position <= 2) return null;
  if (direction !== "previous" && position >= maximum - 2) return null;
  const sections = navigationSections().map((element) => ({
    element,
    top: position + element.getBoundingClientRect().top,
  }));
  if (direction === "previous") {
    return (
      sections.reverse().find((section) => section.top < position - 24)
        ?.element || null
    );
  }
  return sections.find((section) => section.top > position + 24)?.element || null;
}

function updateQuickNav() {
  for (const button of elements.quickNavButtons) {
    button.disabled = !directionalTarget(button.dataset.navDirection);
  }
}

async function navigateToSection(direction) {
  const target = directionalTarget(direction);
  if (!target) return;
  if (target.matches(".collapsible-panel")) {
    await setPanelOpen(target, true);
  }
  scrollToElement(target, "start");
}

let quickNavUpdateFrame = null;
function scheduleQuickNavUpdate() {
  if (quickNavUpdateFrame !== null) return;
  quickNavUpdateFrame = requestAnimationFrame(() => {
    quickNavUpdateFrame = null;
    updateQuickNav();
  });
}

window.addEventListener("wheel", cancelAutoScroll, { passive: true });
window.addEventListener("touchstart", cancelAutoScroll, { passive: true });
window.addEventListener("scroll", scheduleQuickNavUpdate, { passive: true });

function createStore(scope, tabId = null) {
  const state = createColorTweakerState({ cssMode: scope });
  const sourceStore = createCssSourceStore({
    state,
    buildColorEntries: parser.buildColorEntries,
    extractAlpha: colorAdapter.extractAlpha,
    hexToRgba: colorAdapter.hexToRgba,
  });
  return {
    scope,
    tabId,
    state,
    sourceStore,
    applyQueue: Promise.resolve(),
  };
}

const buildStore = createStore("build");

function editStorageKey(tabId) {
  return `colorTweakerEdits:${tabId}`;
}

async function createTabStore(tabId) {
  const store = createStore("tab", tabId);
  const saved = await chrome.storage.session.get(editStorageKey(tabId));
  const edits = saved[editStorageKey(tabId)] || {};
  for (const [entryId, value] of Object.entries(edits.replacements || {})) {
    store.state.replacements.set(entryId, value);
  }
  for (const [entryId, value] of Object.entries(edits.alphaOverrides || {})) {
    store.state.alphaOverrides.set(entryId, value);
  }
  return store;
}

async function storeForTab(tabId) {
  if (!tabStores.has(tabId)) tabStores.set(tabId, createTabStore(tabId));
  return tabStores.get(tabId);
}

async function activeStore() {
  if (activeMode === "build") return buildLoaded ? buildStore : null;
  return activeTab?.id ? storeForTab(activeTab.id) : null;
}

function storeKey(store) {
  return store.scope === "build" ? "build" : `tab:${store.tabId}`;
}

function storeIsEditable(store) {
  if (!store) return false;
  if (store.scope === "build") {
    return activeMode === "build" && buildLoaded && previewReady;
  }
  return (
    activeMode === "tab" &&
    activeSession?.connected &&
    activeSession.tabId === store.tabId &&
    activeTab?.id === store.tabId
  );
}

async function persistStoreEdits(store) {
  if (store.scope !== "tab") return;
  await chrome.storage.session.set({
    [editStorageKey(store.tabId)]: {
      replacements: Object.fromEntries(store.state.replacements),
      alphaOverrides: Object.fromEntries(store.state.alphaOverrides),
    },
  });
}

async function request(type, payload = {}) {
  const response = await chrome.runtime.sendMessage(createMessage(type, payload));
  if (!response?.ok) {
    throw new Error(response?.error || "ColorTweaker request failed.");
  }
  return response;
}

function setElementStatus(element, message, kind = "") {
  element.textContent = message;
  element.className = `status${kind ? ` ${kind}` : ""}`;
}

function setTabStatus(message, kind = "") {
  setElementStatus(elements.status, message, kind);
}

function setBuildStatus(message, kind = "") {
  setElementStatus(elements.buildStatus, message, kind);
}

function setStatus(message, kind = "") {
  if (activeMode === "build") setBuildStatus(message, kind);
  else setTabStatus(message, kind);
}

function setTabBusy(busy) {
  elements.attach.disabled = busy || Boolean(activeSession?.connected);
  elements.refresh.disabled = busy || !activeSession?.connected;
  elements.detach.disabled = busy || !activeSession?.desiredAttached;
}

function setEditingControls(enabled) {
  elements.inspect.disabled = !enabled;
  elements.frozenInspect.disabled = !enabled;
  elements.exportCss.disabled = !enabled;
  elements.reset.disabled = !enabled;
}

function updateInspectorButtons() {
  const inspecting = inspectorMode === "inspect";
  const frozen = inspectorMode === "frozen";
  elements.inspect.classList.toggle("active", inspecting);
  elements.inspect.setAttribute("aria-pressed", String(inspecting));
  elements.inspect.setAttribute(
    "aria-label",
    inspecting ? "Stop inspecting colors" : "Inspect a rendered element's colors",
  );
  elements.inspect.dataset.tooltip = inspecting
    ? "Stop inspecting colors"
    : "Inspect a rendered element's colors";
  elements.frozenInspect.classList.toggle("active", frozen);
  elements.frozenInspect.setAttribute("aria-pressed", String(frozen));
  elements.frozenInspect.setAttribute(
    "aria-label",
    frozen
      ? "Stop frozen inspection"
      : "Inspect without normal page interaction",
  );
  elements.frozenInspect.dataset.tooltip = frozen
    ? "Stop frozen inspection"
    : "Inspect without normal page interaction";
}

function clearInspectorUi() {
  inspectorMode = "off";
  updateInspectorButtons();
}

function postToBuildPreview(type, payload = {}) {
  if (!previewReady) throw new Error("The build preview tab is not ready.");
  buildPreviewChannel.postMessage({ type, ...payload });
}

function connectBuildPreviewSession(sessionId) {
  if (!sessionId || sessionId === buildPreviewSessionId) return;
  buildPreviewChannel.close();
  buildPreviewSessionId = sessionId;
  buildPreviewChannel = new BroadcastChannel(`ct-build-preview:${sessionId}`);
  buildPreviewChannel.addEventListener("message", handleBuildPreviewMessage);
}

async function recoverBuildPreview() {
  const previewUrl = chrome.runtime.getURL("build-preview/index.html");
  const tabs = await chrome.tabs.query({ currentWindow: true });
  const candidates = tabs
    .filter((tab) => tab.url?.startsWith(previewUrl))
    .sort(
      (left, right) =>
        Number(Boolean(right.active)) - Number(Boolean(left.active)) ||
        (right.lastAccessed || 0) - (left.lastAccessed || 0),
    );
  const tab = candidates[0];
  if (!Number.isInteger(tab?.id)) return;

  const sessionId = new URL(tab.url).searchParams.get("session");
  if (!sessionId) return;

  connectBuildPreviewSession(sessionId);
  previewTabId = tab.id;
  previewReady = false;
  recoveringBuildPreview = true;
  recoveredPreviewWasActive = Boolean(tab.active);
  buildPreviewChannel.postMessage({ type: SANDBOX_TYPES.STATE_REQUEST });
}

function markPreviewReady() {
  previewReady = true;
  elements.showBuildPreview.disabled = false;
  for (const resolve of previewReadyWaiters) resolve();
  previewReadyWaiters.clear();
}

function waitForPreviewReady(timeout = 10000) {
  if (previewReady) return Promise.resolve();
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      previewReadyWaiters.delete(ready);
      reject(new Error("The build preview tab did not become ready."));
    }, timeout);
    const ready = () => {
      clearTimeout(timer);
      resolve();
    };
    previewReadyWaiters.add(ready);
  });
}

async function ensureBuildPreviewTab(activate = true) {
  if (previewTabId !== null) {
    try {
      await chrome.tabs.update(previewTabId, { active: activate });
      if (previewReady) return;
    } catch {
      previewTabId = null;
      previewReady = false;
    }
  }
  if (previewTabId === null) {
    previewReady = false;
    const url = chrome.runtime.getURL(
      `build-preview/index.html?session=${encodeURIComponent(buildPreviewSessionId)}`,
    );
    const tab = await chrome.tabs.create({ url, active: activate });
    previewTabId = tab.id ?? null;
  }
  await waitForPreviewReady();
}

function stopCurrentInspector() {
  if (inspectorMode === "off") return;
  if (activeMode === "build") {
    if (previewReady) {
      postToBuildPreview(SANDBOX_TYPES.INSPECT, { mode: "off" });
    }
  } else if (Number.isInteger(activeTab?.id)) {
    request(MESSAGE_TYPES.INSPECT_STOP, { tabId: activeTab.id }).catch(() => {});
  }
  clearInspectorUi();
}

function stopInspectorForTab(tabId) {
  if (
    activeMode !== "tab" ||
    inspectorMode === "off" ||
    !Number.isInteger(tabId)
  ) {
    return;
  }
  request(MESSAGE_TYPES.INSPECT_STOP, { tabId }).catch(() => {});
  clearInspectorUi();
}

function clearColorHighlight() {
  if (!colorHighlightKey) return;
  colorHighlightKey = null;
  if (activeMode === "build") {
    if (previewReady) {
      postToBuildPreview(SANDBOX_TYPES.HIGHLIGHT, { color: null });
    }
  } else if (Number.isInteger(activeTab?.id)) {
    request(MESSAGE_TYPES.COLOR_HIGHLIGHT_CLEAR, {
      tabId: activeTab.id,
    }).catch(() => {});
  }
}

function showColorHighlight(store, entry, force = false) {
  if (!elements.colorHighlightEnabled.checked) return;
  if (!storeIsEditable(store)) return;
  const color = effectiveCanonical(entry, store.state);
  if (!color) return;
  const properties = Array.from(
    new Set(entry.occurrences.map((occurrence) => occurrence.property)),
  );
  const nextKey = `${storeKey(store)}:${entry.id}:${color}`;
  if (!force && nextKey === colorHighlightKey) return;
  colorHighlightKey = nextKey;
  if (store.scope === "build") {
    postToBuildPreview(SANDBOX_TYPES.HIGHLIGHT, { color, properties });
  } else {
    request(MESSAGE_TYPES.COLOR_HIGHLIGHT_SET, {
      color,
      properties,
    }).catch((error) => setTabStatus(error.message, "error"));
  }
}

function originPatterns(snapshot) {
  const patterns = new Set();
  const protectedResources = [
    ...(snapshot?.unreadableStylesheets || []),
    ...(snapshot?.permissionRequired || []),
    ...(snapshot?.inaccessibleFrames || []),
  ];
  for (const source of protectedResources) {
    try {
      const url = new URL(source.href || source.url);
      if (/^https?:$/.test(url.protocol)) patterns.add(`${url.origin}/*`);
    } catch {
      // Non-requestable URLs remain visible in source access errors.
    }
  }
  return Array.from(patterns);
}

function pageAccessPattern(urlString) {
  try {
    const url = new URL(urlString);
    if (/^https?:$/.test(url.protocol)) return `${url.origin}/*`;
    if (url.protocol === "file:") return "file:///*";
  } catch {
    // The background worker will report unsupported or malformed tab URLs.
  }
  return null;
}

async function requestPageAccess(urlString) {
  const pattern = pageAccessPattern(urlString);
  if (!pattern) return;
  const granted = await chrome.permissions.request({ origins: [pattern] });
  if (!granted) {
    throw new Error("Site access is required before ColorTweaker can attach to this tab.");
  }
}

function entryAlpha(entry, state) {
  if (state.alphaOverrides.has(entry.id)) {
    return state.alphaOverrides.get(entry.id);
  }
  for (const original of entry.originals) {
    const alpha = colorAdapter.extractAlpha(original);
    if (alpha !== null) return alpha;
  }
  return 1;
}

function effectiveCanonical(entry, state) {
  if (
    !state.replacements.has(entry.id) &&
    !state.alphaOverrides.has(entry.id)
  ) {
    return entry.canonical;
  }
  const hex = state.replacements.get(entry.id) || entry.hex6;
  const alpha = entryAlpha(entry, state);
  return colorAdapter.toCanonical(
    alpha < 1 ? colorAdapter.hexToRgba(hex, alpha) : hex,
  );
}

async function resetEntry(store, entryId) {
  store.state.replacements.delete(entryId);
  store.state.alphaOverrides.delete(entryId);
  await persistStoreEdits(store);
  renderColors(store);
  scheduleApply(store);
}

function cssRuleContextAt(text, offset) {
  const stack = [];
  let segmentStart = 0;
  let quote = null;
  let inComment = false;
  let escaped = false;
  const limit = Math.min(Math.max(0, offset), text.length);

  for (let index = 0; index < limit; index++) {
    const character = text[index];
    const next = text[index + 1];
    if (inComment) {
      if (character === "*" && next === "/") {
        inComment = false;
        index++;
      }
      continue;
    }
    if (quote) {
      if (escaped) escaped = false;
      else if (character === "\\") escaped = true;
      else if (character === quote) quote = null;
      continue;
    }
    if (character === "/" && next === "*") {
      inComment = true;
      index++;
    } else if (character === '"' || character === "'") {
      quote = character;
    } else if (character === "{") {
      stack.push(text.substring(segmentStart, index).trim());
      segmentStart = index + 1;
    } else if (character === "}") {
      stack.pop();
      segmentStart = index + 1;
    } else if (character === ";") {
      segmentStart = index + 1;
    }
  }
  return stack.filter(Boolean);
}

function selectorAt(source, offset) {
  if (source.kind === "attribute") return source.name || "[style]";
  const context = cssRuleContextAt(source.text, offset);
  const selector =
    context.findLast((header) => !header.trimStart().startsWith("@")) ||
    context.at(-1) ||
    "(stylesheet root)";
  return selector.replace(/\s+/g, " ").trim();
}

function propertyAt(text, offset) {
  const boundary = Math.max(
    text.lastIndexOf(";", offset),
    text.lastIndexOf("{", offset),
  );
  return text
    .substring(boundary + 1, offset)
    .match(/^\s*(--[\w-]+|[\w-]+)\s*:/)?.[1] || "custom property";
}

function readableDocumentUrl(value) {
  if (!value) return "current document";
  try {
    const url = new URL(value);
    return `${url.host}${url.pathname}`;
  } catch {
    return value;
  }
}

function sourceLocation(source, offset) {
  const line = source.text.substring(0, offset).split("\n").length;
  if (source.href) {
    return {
      label: `${source.name || source.href}:${line}`,
      title: source.href,
    };
  }
  const documentName = readableDocumentUrl(source.documentUrl);
  if (source.kind === "runtime") {
    return {
      label: `inline <style> (${source.name}) in ${documentName}:${line}`,
      title: source.documentUrl || source.name,
    };
  }
  if (source.kind === "attribute") {
    return {
      label: `style attribute on ${source.name} in ${documentName}`,
      title: source.documentUrl || source.name,
    };
  }
  if (source.kind === "adopted") {
    return {
      label: `adopted stylesheet (${source.name}) in ${documentName}:${line}`,
      title: source.documentUrl || source.name,
    };
  }
  return {
    label: `${source.name || source.id}:${line}`,
    title: source.documentUrl || source.name || source.id,
  };
}

function affectedColorReferences(store, entry) {
  const sources = new Map(store.state.cssSources.map((source) => [source.id, source]));
  const references = [];
  const add = (source, offset, property, kind = "declaration") => {
    if (!source) return;
    const location = sourceLocation(source, offset);
    references.push({
      selector: selectorAt(source, offset),
      property,
      source: location.label,
      sourceTitle: location.title,
      kind,
    });
  };

  if (entry.name?.startsWith("--")) {
    const escapedName = entry.name.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    const usagePattern = new RegExp(
      `var\\(\\s*${escapedName}(?=\\s*[,\\)])`,
      "gi",
    );
    for (const source of sources.values()) {
      let match;
      while ((match = usagePattern.exec(source.text))) {
        add(source, match.index, propertyAt(source.text, match.index), "usage");
      }
    }
  }

  if (!references.length) {
    for (const occurrence of entry.occurrences) {
      add(
        sources.get(occurrence.sourceId),
        occurrence.start,
        occurrence.property,
        entry.name ? "definition" : "declaration",
      );
    }
  }

  const unique = new Map();
  for (const reference of references) {
    const key = `${reference.selector}\n${reference.property}\n${reference.source}`;
    if (!unique.has(key)) unique.set(key, reference);
  }
  return Array.from(unique.values());
}

function closeColorUsagePopup() {
  if (!openColorUsagePopup) return;
  openColorUsagePopup.button.setAttribute("aria-expanded", "false");
  openColorUsagePopup.popup.remove();
  openColorUsagePopup = null;
}

function toggleColorUsagePopup(store, entry, row, button) {
  if (openColorUsagePopup?.button === button) {
    closeColorUsagePopup();
    return;
  }
  closeColorUsagePopup();
  const references = affectedColorReferences(store, entry);
  const popup = document.createElement("div");
  popup.className = "color-usage-popup";
  popup.title = "";
  popup.setAttribute("role", "dialog");
  popup.setAttribute("aria-label", "Affected CSS selectors");

  const heading = document.createElement("strong");
  heading.textContent = "Affected selectors";
  const note = document.createElement("span");
  note.className = "color-usage-note";
  note.textContent = entry.name
    ? references.some((reference) => reference.kind === "usage")
      ? "Selectors that reference this variable"
      : "Variable definition; no var() usage was found"
    : "Declarations containing this color";
  popup.append(heading, note);

  const list = document.createElement("div");
  list.className = "color-usage-list";
  for (const reference of references.slice(0, 60)) {
    const item = document.createElement("div");
    item.className = "color-usage-item";
    const selector = document.createElement("code");
    selector.textContent = reference.selector;
    const property = document.createElement("span");
    property.className = "color-usage-property";
    property.textContent = reference.property;
    const location = document.createElement("span");
    location.className = "color-usage-source";
    location.textContent = `Source: ${reference.source}`;
    location.title = reference.sourceTitle;
    item.append(selector, property, location);
    list.append(item);
  }
  if (!references.length) {
    list.textContent = "No source reference is available.";
  } else if (references.length > 60) {
    const remainder = document.createElement("span");
    remainder.className = "color-usage-note";
    remainder.textContent = `+${references.length - 60} more references`;
    list.append(remainder);
  }
  popup.append(list);
  row.append(popup);
  button.setAttribute("aria-expanded", "true");
  openColorUsagePopup = { button, popup };
}

function renderColors(store) {
  clearColorHighlight();
  closeColorUsagePopup();
  const { state } = store;
  const editable = storeIsEditable(store);
  colorRows.clear();
  elements.colorList.replaceChildren();
  elements.colorList.classList.toggle("empty", !state.colorEntries.length);
  if (!state.colorEntries.length) {
    elements.colorList.textContent = storeIsEditable(store)
      ? "No editable colors were found."
      : activeMode === "build"
        ? "Load a production build to scan its colors."
        : "Attach to a page to scan its colors.";
    return;
  }

  for (const entry of state.colorEntries) {
    const row = document.createElement("div");
    row.className = "color-row";
    row.title = Array.from(entry.originals).join(", ");
    colorRows.set(entry.id, row);

    const colorInput = document.createElement("input");
    colorInput.type = "color";
    colorInput.disabled = !editable;
    colorInput.setAttribute("aria-label", `Change ${entry.name || entry.hex6}`);
    colorInput.value = state.replacements.get(entry.id) || entry.hex6;

    const copy = document.createElement("span");
    copy.className = "color-copy";
    const title = document.createElement("strong");
    title.textContent = entry.name || Array.from(entry.originals)[0] || entry.hex6;
    const value = document.createElement("span");
    value.textContent = `${entry.canonical} · ×${entry.count}`;
    copy.append(title, value);

    const reset = document.createElement("button");
    reset.type = "button";
    reset.className = "color-reset";
    reset.textContent = "Reset";
    reset.disabled =
      !editable ||
      (!state.replacements.has(entry.id) &&
        !state.alphaOverrides.has(entry.id));

    const usage = document.createElement("button");
    usage.type = "button";
    usage.className = "color-usage-button";
    usage.textContent = "</>";
    usage.setAttribute("aria-label", "Show affected CSS selectors");
    usage.setAttribute("aria-expanded", "false");
    usage.dataset.tooltip = "Show affected selectors and source files";
    usage.addEventListener("click", () => {
      toggleColorUsagePopup(store, entry, row, usage);
    });

    const updateColorValue = () => {
      state.replacements.set(entry.id, colorInput.value);
      reset.disabled = false;
      persistStoreEdits(store).catch(() => {});
      scheduleApply(store);
      showColorHighlight(store, entry);
    };
    colorInput.addEventListener("input", updateColorValue);
    colorInput.addEventListener("change", () => {
      updateColorValue();
      clearTimeout(applyTimer);
      applyTimer = null;
      applyStore(store).catch((error) => setStatus(error.message, "error"));
    });
    reset.addEventListener("click", () => {
      resetEntry(store, entry.id).catch((error) => {
        setStatus(error.message, "error");
      });
    });

    const alpha = document.createElement("label");
    alpha.className = "alpha-control";
    const alphaLabel = document.createElement("span");
    alphaLabel.textContent = "Alpha";
    const alphaInput = document.createElement("input");
    alphaInput.type = "range";
    alphaInput.disabled = !editable;
    alphaInput.min = "0";
    alphaInput.max = "100";
    alphaInput.step = "1";
    alphaInput.value = String(Math.round(entryAlpha(entry, state) * 100));
    const alphaOutput = document.createElement("output");
    alphaOutput.textContent = `${alphaInput.value}%`;
    alphaInput.addEventListener("input", () => {
      state.alphaOverrides.set(entry.id, Number(alphaInput.value) / 100);
      if (!state.replacements.has(entry.id)) {
        state.replacements.set(entry.id, entry.hex6);
      }
      alphaOutput.textContent = `${alphaInput.value}%`;
      reset.disabled = false;
      persistStoreEdits(store).catch(() => {});
      scheduleApply(store);
      showColorHighlight(store, entry);
    });
    alpha.append(alphaLabel, alphaInput, alphaOutput);

    const beginHighlight = () => showColorHighlight(store, entry);
    const restartHighlight = () => showColorHighlight(store, entry, true);
    colorInput.addEventListener("focus", beginHighlight);
    colorInput.addEventListener("pointerdown", restartHighlight);
    alphaInput.addEventListener("focus", beginHighlight);
    alphaInput.addEventListener("pointerdown", restartHighlight);
    row.addEventListener("focusout", () => {
      setTimeout(() => {
        if (!row.contains(document.activeElement)) clearColorHighlight();
      }, 0);
    });

    row.append(colorInput, copy, usage, reset, alpha);
    elements.colorList.append(row);
  }
}

function renderRemoteFailures(snapshot) {
  const failures = snapshot?.remoteFailures || [];
  elements.remoteFailures.hidden = activeMode !== "tab" || !failures.length;
  elements.remoteFailureList.replaceChildren();
  for (const failure of failures) {
    const item = document.createElement("div");
    item.className = "remote-failure";
    const context = failure.importedBy
      ? ` (imported by ${failure.importedBy})`
      : failure.frameId > 0
        ? ` (frame ${failure.frameId})`
        : "";
    item.textContent = `${failure.href || "Frame source"}: ${failure.error}${context}`;
    elements.remoteFailureList.append(item);
  }
}

function loadSelectedSource(store) {
  const key = storeKey(store);
  const selectedId = selectedSourceIds.get(key);
  const source = store.state.cssSources.find((item) => item.id === selectedId);
  elements.sourceEditor.value = source?.text || "";
  const enabled = Boolean(source) && storeIsEditable(store);
  elements.sourceEditor.disabled = !enabled;
  elements.reloadSource.disabled = !enabled;
  elements.applySource.disabled = !enabled;
}

function renderSources(store) {
  const sources = store.state.cssSources;
  const key = storeKey(store);
  elements.sourceList.replaceChildren();
  elements.sourceSelect.replaceChildren();

  for (const source of sources) {
    const row = document.createElement("div");
    row.className = "source-row";
    const kind = document.createElement("span");
    kind.className = "source-kind";
    kind.textContent = source.kind;
    const name = document.createElement("span");
    name.className = "source-name";
    name.textContent = source.name;
    name.title = source.href || source.name;
    row.append(kind, name);
    elements.sourceList.append(row);

    const option = document.createElement("option");
    option.value = source.id;
    option.textContent = `${source.kind}: ${source.name}`;
    elements.sourceSelect.append(option);
  }

  let selectedId = selectedSourceIds.get(key);
  if (!sources.some((source) => source.id === selectedId)) {
    selectedId = sources[0]?.id || null;
    if (selectedId) selectedSourceIds.set(key, selectedId);
    else selectedSourceIds.delete(key);
  }
  elements.sourceSelect.disabled = !sources.length || !storeIsEditable(store);
  if (selectedId) elements.sourceSelect.value = selectedId;
  loadSelectedSource(store);
}

function clearEditor(message) {
  clearColorHighlight();
  colorRows.clear();
  elements.sourceList.replaceChildren();
  elements.sourceSelect.replaceChildren();
  elements.sourceSelect.disabled = true;
  elements.sourceEditor.value = "";
  elements.sourceEditor.disabled = true;
  elements.reloadSource.disabled = true;
  elements.applySource.disabled = true;
  elements.colorList.className = "color-list empty";
  elements.colorList.textContent = message;
  elements.sourceCount.textContent = "0";
  elements.colorCount.textContent = "0";
  elements.skippedCount.textContent = "0";
  setEditingControls(false);
  setResultsVisibility();
}

function setResultsVisibility(store = null, skipped = 0) {
  const sourceCount = store?.state.cssSources.length || 0;
  const colorCount = store?.state.colorEntries.length || 0;
  elements.scanSummary.hidden = sourceCount === 0 && colorCount === 0 && skipped === 0;
  elements.colorsPanel.hidden = colorCount === 0;
  elements.sourcesPanel.hidden = sourceCount === 0;
  updateQuickNav();
}

async function applyStoreNow(store) {
  if (!storeIsEditable(store)) return;
  try {
    const updates = store.sourceStore.getCssSourceUpdates();
    if (!updates.length) return;
    if (store.scope === "build") {
      postToBuildPreview(SANDBOX_TYPES.APPLY, { updates });
      store.sourceStore.markUpdatesApplied(updates);
      setBuildStatus("Changes applied to the uploaded build.", "success");
      return;
    }
    const response = await request(MESSAGE_TYPES.APPLY_SOURCE_UPDATES, {
      updates,
    });
    if (response.snapshot) {
      activeSession = {
        ...activeSession,
        snapshot: {
          ...response.snapshot,
          remoteFailures: activeSession.snapshot?.remoteFailures || [],
        },
      };
    }
    store.sourceStore.markUpdatesApplied(updates);
    setTabStatus("Changes applied to the current tab.", "success");
  } catch (error) {
    setStatus(error.message, "error");
  }
}

function applyStore(store) {
  store.applyQueue = store.applyQueue
    .catch(() => {})
    .then(() => applyStoreNow(store));
  return store.applyQueue;
}

function scheduleApply(store) {
  clearTimeout(applyTimer);
  applyTimer = setTimeout(() => applyStore(store), 60);
}

async function reconcileSnapshot(tabId, snapshot, render = true) {
  const store = await storeForTab(tabId);
  store.state.cssSources = [];
  for (const source of snapshot?.sources || []) {
    store.sourceStore.registerCssSource(source);
  }
  store.sourceStore.rebuildColorEntries();
  if (render && activeMode === "tab") {
    renderColors(store);
    renderSources(store);
    renderRemoteFailures(snapshot);
    elements.colorCount.textContent = String(store.state.colorEntries.length);
  }
  if (store.state.replacements.size && activeMode === "tab") scheduleApply(store);
  return store;
}

function reconcileBuildSources(sources) {
  buildStore.state.cssSources = [];
  for (const source of sources || []) {
    const registered = buildStore.sourceStore.registerCssSource(source);
    if (buildSourceOverrides.has(registered.id)) {
      registered.text = buildSourceOverrides.get(registered.id);
    }
  }
  buildStore.sourceStore.rebuildColorEntries();
  buildLoaded = true;
  if (activeMode === "build") renderBuildState();
  if (buildStore.state.replacements.size) scheduleApply(buildStore);
}

async function renderSession(session, tab = null) {
  const sequence = ++renderSequence;
  const incomingTabId = tab?.id || session?.tabId || null;
  if (
    activeMode === "tab" &&
    activeTab?.id &&
    incomingTabId &&
    activeTab.id !== incomingTabId
  ) {
    clearColorHighlight();
    stopInspectorForTab(activeTab.id);
  }
  if (tab) activeTab = tab;
  if (session?.tabId && (!activeTab || activeTab.id !== session.tabId)) {
    activeTab = {
      id: session.tabId,
      title: session.title,
      url: session.url,
    };
  }
  activeSession = session;

  elements.tabTitle.textContent = activeTab?.title || session?.title || "Active tab";
  elements.tabUrl.textContent = activeTab?.url || session?.url || "";
  elements.attach.textContent = session?.needsReattach ? "Reattach" : "Attach";
  elements.attach.disabled = Boolean(session?.connected);
  elements.refresh.disabled = !session?.connected;
  elements.detach.disabled = !session?.desiredAttached;

  const snapshot = session?.snapshot;
  let store = null;
  if (session?.tabId && snapshot) {
    store = await reconcileSnapshot(session.tabId, snapshot, activeMode === "tab");
  }
  if (sequence !== renderSequence || activeMode !== "tab") return;

  setResultsVisibility(store, snapshot?.skipped || 0);

  if (!session?.connected) clearInspectorUi();
  setEditingControls(Boolean(session?.connected));
  elements.sourceCount.textContent = String(
    snapshot?.sources?.length ?? session?.sourceCount ?? 0,
  );
  elements.skippedCount.textContent = String(
    snapshot?.skipped ?? session?.skipped ?? 0,
  );

  if (session?.connected) {
    setTabStatus("Attached. Runtime stylesheet changes are being watched.", "success");
  } else if (session?.error) {
    setTabStatus(session.error, "error");
  } else {
    setTabStatus("Not attached.");
  }

  const patterns = originPatterns(snapshot);
  elements.grantAccess.hidden = !patterns.length;
  elements.grantAccess.dataset.origins = JSON.stringify(patterns);
  elements.grantAccess.textContent = patterns.length
    ? `Allow access to ${patterns.length} source origin${patterns.length === 1 ? "" : "s"}`
    : "";

  if (!session?.tabId || !snapshot) {
    renderRemoteFailures(null);
    clearEditor(
      session?.desiredAttached
        ? "Waiting for the page to reconnect."
        : "Attach to a page to scan its colors.",
    );
  }
}

function renderBuildState() {
  elements.remoteFailures.hidden = true;
  elements.grantAccess.hidden = true;
  if (!buildLoaded) {
    clearEditor("Load a production build to scan its colors.");
    return;
  }
  setEditingControls(previewReady);
  renderColors(buildStore);
  renderSources(buildStore);
  elements.sourceCount.textContent = String(buildStore.state.cssSources.length);
  elements.colorCount.textContent = String(buildStore.state.colorEntries.length);
  elements.skippedCount.textContent = "0";
  setResultsVisibility(buildStore);
}

async function loadActiveSession() {
  try {
    const response = await request(MESSAGE_TYPES.GET_ACTIVE_SESSION);
    await renderSession(response.session, response.tab);
  } catch (error) {
    setTabStatus(error.message, "error");
  }
}

async function setMode(mode) {
  if (mode === activeMode) return;
  clearColorHighlight();
  stopCurrentInspector();
  activeMode = mode;
  elements.modeTab.classList.toggle("active", mode === "tab");
  elements.modeTab.setAttribute("aria-pressed", String(mode === "tab"));
  elements.modeBuild.classList.toggle("active", mode === "build");
  elements.modeBuild.setAttribute("aria-pressed", String(mode === "build"));
  elements.tabPanel.hidden = mode !== "tab";
  elements.buildPanel.hidden = mode !== "build";
  if (mode === "build") renderBuildState();
  else await renderSession(activeSession, activeTab);
}

async function toggleInspector(mode) {
  const store = await activeStore();
  if (!storeIsEditable(store)) return;
  try {
    clearColorHighlight();
    const nextMode = inspectorMode === mode ? "off" : mode;
    if (nextMode !== "off") {
      if (applyTimer) {
        clearTimeout(applyTimer);
        applyTimer = null;
        await applyStore(store);
      } else {
        await store.applyQueue.catch(() => {});
      }
    }
    if (activeMode === "build") {
      postToBuildPreview(SANDBOX_TYPES.INSPECT, { mode: nextMode });
    } else if (nextMode === "off") {
      await request(MESSAGE_TYPES.INSPECT_STOP);
    } else {
      await request(MESSAGE_TYPES.INSPECT_START, { mode: nextMode });
    }
    inspectorMode = nextMode;
    updateInspectorButtons();
    setStatus(
      nextMode === "off"
        ? "Inspector stopped."
        : nextMode === "frozen"
          ? "Frozen inspector active. Click the preview without triggering it."
          : "Inspector active. Click a rendered color in the preview.",
      nextMode === "off" ? "" : "success",
    );
  } catch (error) {
    clearInspectorUi();
    setStatus(error.message, "error");
  }
}

async function selectInspectedColor(candidates) {
  const store = await activeStore();
  if (!store || !Array.isArray(candidates)) return;
  try {
    let selection = null;
    const candidatePriorities = candidates.map((candidate, index) =>
      Number.isFinite(candidate.priority)
        ? candidate.priority
        : Math.max(0, 70 - index),
    );
    const highestPriority = Math.max(...candidatePriorities, 0);
    const propertyCache = new Map();
    for (let candidateIndex = 0; candidateIndex < candidates.length; candidateIndex++) {
      const candidate = candidates[candidateIndex];
      const priority = candidatePriorities[candidateIndex];
      if (priority < highestPriority - 5) continue;
      const canonical = colorAdapter.toCanonical(candidate.color);
      if (!canonical) continue;
      for (const entry of store.state.colorEntries) {
        const colorRank = inspectedColorRank(entry, store.state, canonical);
        if (!colorRank) continue;
        const propertyRank = inspectedPropertyRank(
          entry,
          candidate.property,
          store,
          propertyCache,
        );
        const modified =
          store.state.replacements.has(entry.id) ||
          store.state.alphaOverrides.has(entry.id);
        const candidateVariables = Array.isArray(candidate.variables)
          ? candidate.variables
          : [];
        const variableMatch =
          entry.name && candidateVariables.includes(entry.name) ? 1 : 0;
        const direct =
          candidateVariables.length === 0 && entry.type !== "variable" ? 1 : 0;
        const score =
          priority * 100000 +
          propertyRank * 10000 +
          variableMatch * 1000 +
          colorRank * 100 +
          Number(modified) * 10 +
          direct;
        if (!selection || score > selection.score) {
          selection = { entry, candidate, score };
        }
      }
    }

    const selected = selection?.entry || null;
    const selectedCandidate = selection?.candidate || null;

    for (const row of colorRows.values()) {
      row.classList.remove("inspected", "inspect-arrival");
    }
    clearInspectorUi();
    if (!selected) {
      setStatus(
        candidates.length
          ? "The clicked paint comes from a browser default, image, or CSS source that is not editable."
          : "No editable painted color was found at that point. Try clicking directly on text, a fill, border, shadow, or background.",
        "error",
      );
      return;
    }
    await setPanelOpen(elements.colorsPanel, true);
    const row = colorRows.get(selected.id);
    if (row) {
      row.classList.add("inspected");
      void row.offsetWidth;
      row.classList.add("inspect-arrival");
      row.addEventListener(
        "animationend",
        () => row.classList.remove("inspect-arrival"),
        { once: true },
      );
      requestAnimationFrame(() => scrollToElement(row));
    }
    setStatus(
      `Selected ${selectedCandidate.property}: ${selectedCandidate.color}`,
      "success",
    );
  } catch (error) {
    clearInspectorUi();
    setStatus(error.message, "error");
  }
}

function canonicalRgba(canonical) {
  if (canonical?.startsWith("#") && canonical.length === 7) {
    return [
      parseInt(canonical.slice(1, 3), 16),
      parseInt(canonical.slice(3, 5), 16),
      parseInt(canonical.slice(5, 7), 16),
      1,
    ];
  }
  const match = canonical?.match(
    /^rgba?\(\s*(\d+)\s*,\s*(\d+)\s*,\s*(\d+)(?:\s*,\s*([\d.]+))?\s*\)$/,
  );
  return match
    ? [Number(match[1]), Number(match[2]), Number(match[3]), Number(match[4] ?? 1)]
    : null;
}

function canonicalColorsClose(left, right) {
  if (left === right) return true;
  const leftRgba = canonicalRgba(left);
  const rightRgba = canonicalRgba(right);
  if (!leftRgba || !rightRgba) return false;
  return (
    Math.max(
      Math.abs(leftRgba[0] - rightRgba[0]),
      Math.abs(leftRgba[1] - rightRgba[1]),
      Math.abs(leftRgba[2] - rightRgba[2]),
    ) <= 1 &&
    Math.abs(leftRgba[3] - rightRgba[3]) <= 0.005
  );
}

function inspectedColorRank(entry, state, renderedCanonical) {
  const effective = effectiveCanonical(entry, state);
  if (effective === renderedCanonical) return 4;
  if (canonicalColorsClose(effective, renderedCanonical)) return 3;
  if (entry.canonical === renderedCanonical) return 2;
  if (canonicalColorsClose(entry.canonical, renderedCanonical)) return 1;
  return 0;
}

function inspectedPropertyRank(entry, renderedProperty, store, propertyCache) {
  const relatedProperties = {
    "background-color": ["background"],
    "background-image": ["background"],
    "-webkit-text-fill-color": ["color"],
    "-webkit-text-stroke-color": ["-webkit-text-stroke"],
    "border-top-color": ["border", "border-color", "border-top"],
    "border-right-color": ["border", "border-color", "border-right"],
    "border-bottom-color": ["border", "border-color", "border-bottom"],
    "border-left-color": ["border", "border-color", "border-left"],
    "outline-color": ["outline"],
    "text-decoration-color": ["text-decoration"],
    "column-rule-color": ["column-rule"],
  };
  let rank = 0;
  let properties = propertyCache.get(entry.id);
  if (!properties) {
    properties = entry.name
      ? affectedColorReferences(store, entry).map((reference) => reference.property)
      : entry.occurrences.map((occurrence) => occurrence.property);
    propertyCache.set(entry.id, properties);
  }
  for (const property of properties) {
    if (property === renderedProperty) return 2;
    if (relatedProperties[renderedProperty]?.includes(property)) {
      rank = 1;
    }
  }
  return rank;
}

function normalizeSelectedFiles(records) {
  const normalized = records
    .map(({ file, path }) => ({
      file,
      path: String(path || file.webkitRelativePath || file.name).replace(/\\/g, "/"),
    }))
    .filter(({ path }) => path && !path.endsWith("/"));
  const firstSegments = normalized.map(({ path }) => path.split("/")[0]);
  const commonRoot =
    firstSegments.length && firstSegments.every((segment) => segment === firstSegments[0])
      ? firstSegments[0]
      : "";
  buildName = commonRoot || "uploaded-build";
  return normalized.map(({ file, path }) => ({
    file,
    path: commonRoot && path.includes("/") ? path.substring(commonRoot.length + 1) : path,
  }));
}

function setBuildFiles(records) {
  buildFiles = normalizeSelectedFiles(records);
  const htmlCount = buildFiles.filter(({ path }) => /\.html?$/i.test(path)).length;
  elements.buildFileSummary.textContent = buildFiles.length
    ? `${buildFiles.length} files selected · ${htmlCount} HTML entr${htmlCount === 1 ? "y" : "ies"}`
    : "No build selected.";
  elements.loadBuild.disabled = !buildFiles.length;
  elements.clearBuild.disabled = !buildFiles.length && !buildLoaded;
  elements.showBuildPreview.disabled =
    previewTabId === null && (!buildLoaded || !buildFiles.length);
}

function readAllDirectoryEntries(reader) {
  return new Promise((resolve, reject) => {
    const entries = [];
    const readBatch = () => {
      reader.readEntries((batch) => {
        if (!batch.length) resolve(entries);
        else {
          entries.push(...batch);
          readBatch();
        }
      }, reject);
    };
    readBatch();
  });
}

async function collectDroppedEntry(entry, prefix = "") {
  if (entry.isFile) {
    const file = await new Promise((resolve, reject) => entry.file(resolve, reject));
    return [{ file, path: `${prefix}${entry.name}` }];
  }
  if (!entry.isDirectory) return [];
  const children = await readAllDirectoryEntries(entry.createReader());
  const nested = await Promise.all(
    children.map((child) => collectDroppedEntry(child, `${prefix}${entry.name}/`)),
  );
  return nested.flat();
}

async function droppedFiles(dataTransfer) {
  const entries = Array.from(dataTransfer.items || [])
    .map((item) => item.webkitGetAsEntry?.())
    .filter(Boolean);
  if (!entries.length) {
    return Array.from(dataTransfer.files || []).map((file) => ({ file, path: file.name }));
  }
  return (await Promise.all(entries.map((entry) => collectDroppedEntry(entry)))).flat();
}

async function loadSelectedBuild({ preserveEdits = false } = {}) {
  if (!buildFiles.length) return;
  elements.loadBuild.disabled = true;
  buildLoaded = false;
  if (preserveEdits) {
    buildStore.state.cssMode = "build";
    buildStore.state.cssSources = [];
    buildStore.state.colorEntries = [];
  } else {
    buildStore.sourceStore.resetCssSources("build");
    buildSourceOverrides.clear();
  }
  selectedSourceIds.delete("build");
  renderBuildState();
  setBuildStatus("Opening the dedicated build preview tab…");
  try {
    await ensureBuildPreviewTab(true);
    setBuildStatus("Reading build files…");
    const files = await Promise.all(
      buildFiles.map(async ({ file, path }) => ({
        path,
        type: file.type,
        buffer: await file.arrayBuffer(),
      })),
    );
    const requestId = ++buildRequestSequence;
    activeBuildRequestId = requestId;
    setBuildStatus("Rewriting assets and starting the sandboxed build…");
    postToBuildPreview(SANDBOX_TYPES.LOAD, { requestId, files });
  } catch (error) {
    setBuildStatus(error.message, "error");
    elements.loadBuild.disabled = false;
  }
}

function clearBuild() {
  if (activeMode === "build") stopCurrentInspector();
  activeBuildRequestId = null;
  buildLoaded = false;
  buildFiles = [];
  buildName = "uploaded-build";
  buildStore.sourceStore.resetCssSources("build");
  buildSourceOverrides.clear();
  selectedSourceIds.delete("build");
  elements.buildFilesInput.value = "";
  elements.buildFileSummary.textContent = "No build selected.";
  elements.loadBuild.disabled = true;
  elements.clearBuild.disabled = true;
  elements.showBuildPreview.disabled = previewTabId === null;
  setBuildStatus("");
  if (previewReady) postToBuildPreview(SANDBOX_TYPES.CLEAR);
  if (activeMode === "build") renderBuildState();
}

async function showBuildPreview() {
  const reloadBuild = previewTabId === null && buildLoaded && buildFiles.length;
  try {
    await ensureBuildPreviewTab(true);
    if (reloadBuild) await loadSelectedBuild({ preserveEdits: true });
  } catch (error) {
    setBuildStatus(error.message, "error");
  }
}

elements.modeTab.addEventListener("click", () => setMode("tab"));
elements.modeBuild.addEventListener("click", () => setMode("build"));

for (const helpTip of document.querySelectorAll(".help-tip")) {
  helpTip.addEventListener("click", (event) => {
    event.preventDefault();
    event.stopPropagation();
  });
  helpTip.addEventListener("keydown", (event) => {
    if (event.key !== "Enter" && event.key !== " ") return;
    event.preventDefault();
    event.stopPropagation();
  });
}

elements.buildFilesInput.addEventListener("change", () => {
  setBuildFiles(
    Array.from(elements.buildFilesInput.files || []).map((file) => ({
      file,
      path: file.webkitRelativePath || file.name,
    })),
  );
});
elements.buildDropZone.addEventListener("dragover", (event) => {
  event.preventDefault();
  elements.buildDropZone.classList.add("over");
});
elements.buildDropZone.addEventListener("dragleave", () => {
  elements.buildDropZone.classList.remove("over");
});
elements.buildDropZone.addEventListener("drop", async (event) => {
  event.preventDefault();
  elements.buildDropZone.classList.remove("over");
  try {
    setBuildFiles(await droppedFiles(event.dataTransfer));
  } catch (error) {
    setBuildStatus(error.message, "error");
  }
});
elements.loadBuild.addEventListener("click", () => loadSelectedBuild());
elements.clearBuild.addEventListener("click", clearBuild);
elements.showBuildPreview.addEventListener("click", showBuildPreview);

elements.attach.addEventListener("click", async () => {
  setTabBusy(true);
  setTabStatus("Attaching to the current tab…");
  try {
    await requestPageAccess(activeTab?.url);
    const response = await request(MESSAGE_TYPES.ATTACH_REQUEST);
    await renderSession(response.session);
  } catch (error) {
    setTabStatus(error.message, "error");
  } finally {
    setTabBusy(false);
  }
});

elements.refresh.addEventListener("click", async () => {
  setTabBusy(true);
  setTabStatus("Scanning CSS sources…");
  try {
    const response = await request(MESSAGE_TYPES.SCAN_REQUEST);
    await renderSession(response.session);
  } catch (error) {
    setTabStatus(error.message, "error");
  } finally {
    setTabBusy(false);
  }
});

elements.detach.addEventListener("click", async () => {
  setTabBusy(true);
  clearColorHighlight();
  stopInspectorForTab(activeTab?.id);
  try {
    await request(MESSAGE_TYPES.DETACH_REQUEST);
    if (activeTab?.id) {
      tabStores.delete(activeTab.id);
      selectedSourceIds.delete(`tab:${activeTab.id}`);
    }
    await renderSession(null, activeTab);
  } catch (error) {
    setTabStatus(error.message, "error");
  } finally {
    setTabBusy(false);
  }
});

elements.inspect.addEventListener("click", () => toggleInspector("inspect"));
elements.frozenInspect.addEventListener("click", () => toggleInspector("frozen"));
elements.colorHighlightEnabled.closest("label").addEventListener("click", (event) => {
  event.stopPropagation();
});
elements.colorHighlightEnabled.addEventListener("change", () => {
  if (
    elements.colorHighlightEnabled.checked &&
    !window.confirm(
      "Color highlighting is experimental. It may select incorrect elements or slow down complex pages. Enable it anyway?",
    )
  ) {
    elements.colorHighlightEnabled.checked = false;
  }
  if (!elements.colorHighlightEnabled.checked) clearColorHighlight();
  else setStatus("Experimental color highlighting enabled.", "warning");
  chrome.storage.sync
    .set({
      [COLOR_HIGHLIGHT_SETTING]: elements.colorHighlightEnabled.checked,
    })
    .catch(() => {});
});

elements.reset.addEventListener("click", async () => {
  const store = await activeStore();
  if (!store) return;
  clearTimeout(applyTimer);
  applyTimer = null;
  store.state.replacements.clear();
  store.state.alphaOverrides.clear();
  if (store.scope === "tab") {
    await chrome.storage.session.remove(editStorageKey(store.tabId));
  }
  renderColors(store);
  await applyStore(store);
});

elements.exportCss.addEventListener("click", async () => {
  const store = await activeStore();
  if (!store) return;
  const blob = new Blob([store.sourceStore.getCombinedCss(true)], {
    type: "text/css",
  });
  const url = URL.createObjectURL(blob);
  const anchor = document.createElement("a");
  let name = buildName;
  if (store.scope === "tab") {
    name = "current-tab";
    try {
      name = new URL(activeTab.url).hostname || name;
    } catch {
      // Keep the generic current-tab filename.
    }
  }
  anchor.href = url;
  anchor.download = `colortweaker-${name}.css`;
  anchor.click();
  setTimeout(() => URL.revokeObjectURL(url), 0);
});

elements.sourceSelect.addEventListener("change", async () => {
  const store = await activeStore();
  if (!store) return;
  selectedSourceIds.set(storeKey(store), elements.sourceSelect.value);
  loadSelectedSource(store);
});

elements.reloadSource.addEventListener("click", async () => {
  const store = await activeStore();
  if (store) loadSelectedSource(store);
});

elements.applySource.addEventListener("click", async () => {
  const store = await activeStore();
  if (!store) return;
  try {
    const source = store.state.cssSources.find(
      (item) => item.id === selectedSourceIds.get(storeKey(store)),
    );
    if (!source) return;
    source.text = elements.sourceEditor.value;
    if (store.scope === "build") {
      buildSourceOverrides.set(source.id, source.text);
    }
    store.sourceStore.rebuildColorEntries();
    renderColors(store);
    renderSources(store);
    elements.colorCount.textContent = String(store.state.colorEntries.length);
    await applyStore(store);
  } catch (error) {
    setStatus(error.message, "error");
  }
});

elements.sourceEditor.addEventListener("keydown", (event) => {
  if (event.key !== "Tab") return;
  event.preventDefault();
  elements.sourceEditor.setRangeText(
    "  ",
    elements.sourceEditor.selectionStart,
    elements.sourceEditor.selectionEnd,
    "end",
  );
});

elements.grantAccess.addEventListener("click", async () => {
  const origins = JSON.parse(elements.grantAccess.dataset.origins || "[]");
  if (!origins.length) return;
  try {
    const granted = await chrome.permissions.request({ origins });
    if (!granted) {
      setTabStatus("Source access was not granted.", "error");
      return;
    }
    const response = await request(MESSAGE_TYPES.SCAN_REQUEST);
    await renderSession(response.session);
  } catch (error) {
    setTabStatus(error.message, "error");
  }
});

function handleBuildPreviewMessage(event) {
  if (!event.data?.type) return;
  if (
    event.data.type === SANDBOX_TYPES.HOST_READY ||
    event.data.type === SANDBOX_TYPES.READY
  ) {
    if (event.data.type === SANDBOX_TYPES.HOST_READY) {
      const replacedHost =
        previewHostInstanceId !== null &&
        previewHostInstanceId !== event.data.hostInstanceId;
      previewHostInstanceId = event.data.hostInstanceId || previewHostInstanceId;
      if (Number.isInteger(event.data.tabId)) previewTabId = event.data.tabId;
      markPreviewReady();
      if (recoveringBuildPreview) {
        if (event.data.buildActive && Number.isInteger(event.data.requestId)) {
          activeBuildRequestId = event.data.requestId;
          buildRequestSequence = Math.max(buildRequestSequence, event.data.requestId);
          buildName = event.data.entryPath
            ? event.data.entryPath.split("/").pop().replace(/\.html?$/i, "") || buildName
            : buildName;
          elements.buildFileSummary.textContent =
            "Using the build already open in the preview tab.";
          elements.clearBuild.disabled = false;
          elements.showBuildPreview.disabled = false;
          setBuildStatus("Restoring build sources from the preview tab…");
          postToBuildPreview(SANDBOX_TYPES.SOURCES_REQUEST);
        } else {
          recoveringBuildPreview = false;
          recoveredPreviewWasActive = false;
        }
      }
      if (replacedHost && buildLoaded && buildFiles.length && !previewReloading) {
        previewReloading = true;
        loadSelectedBuild({ preserveEdits: true }).finally(() => {
          previewReloading = false;
        });
      }
      return;
    }
    markPreviewReady();
    return;
  }
  if (event.data.requestId !== activeBuildRequestId) return;
  if (event.data.type === SANDBOX_TYPES.LOADED) {
    setBuildStatus(
      `Started ${event.data.entryPath}. Waiting for runtime CSS sources…`,
    );
    elements.clearBuild.disabled = false;
    return;
  }
  if (event.data.type === SANDBOX_TYPES.SOURCES) {
    const openRecoveredBuild = recoveringBuildPreview && recoveredPreviewWasActive;
    reconcileBuildSources(event.data.sources);
    recoveringBuildPreview = false;
    recoveredPreviewWasActive = false;
    elements.loadBuild.disabled = !buildFiles.length;
    elements.clearBuild.disabled = false;
    setBuildStatus(
      `Build loaded. Found ${buildStore.state.colorEntries.length} editable color${buildStore.state.colorEntries.length === 1 ? "" : "s"}.`,
      "success",
    );
    if (openRecoveredBuild) setMode("build");
    return;
  }
  if (event.data.type === SANDBOX_TYPES.INSPECT_RESULT) {
    if (activeMode === "build") selectInspectedColor(event.data.candidates);
    return;
  }
  if (event.data.type === SANDBOX_TYPES.WARNING) {
    setBuildStatus(event.data.message || "The build reported a runtime error.", "error");
    return;
  }
  if (event.data.type === SANDBOX_TYPES.ERROR) {
    buildLoaded = false;
    elements.loadBuild.disabled = false;
    setBuildStatus(event.data.error || "Unable to load the build.", "error");
    if (activeMode === "build") renderBuildState();
  }
}

buildPreviewChannel.addEventListener("message", handleBuildPreviewMessage);

chrome.tabs.onRemoved.addListener((tabId) => {
  if (tabId !== previewTabId) return;
  previewReady = false;
  previewTabId = null;
  previewHostInstanceId = null;
  clearInspectorUi();
  elements.showBuildPreview.disabled = !buildLoaded || !buildFiles.length;
  setBuildStatus(
    "The build preview tab was closed. Open it again to continue editing.",
    "error",
  );
  if (activeMode === "build") renderBuildState();
});

chrome.runtime.onMessage.addListener((message) => {
  if (isColorTweakerMessage(message, MESSAGE_TYPES.INSPECT_RESULT)) {
    if (activeMode === "tab" && message.tabId === activeTab?.id) {
      selectInspectedColor(message.candidates);
    }
    return;
  }
  if (!isColorTweakerMessage(message, MESSAGE_TYPES.SESSION_STATE)) return;
  chrome.tabs
    .query({ active: true, currentWindow: true })
    .then(([tab]) => {
      if (!tab?.id) return;
      if (!message.session || message.session.tabId !== tab.id) {
        if (!activeTab || activeTab.id !== tab.id) return loadActiveSession();
        return;
      }
      return renderSession(message.session, {
        id: tab.id,
        title: tab.title || message.session.title,
        url: tab.url || message.session.url,
      });
    })
    .catch((error) => setTabStatus(error.message, "error"));
});

setupCollapsiblePanel(elements.colorsPanel);
setupCollapsiblePanel(elements.sourcesPanel);
initRecordingControls({
  elements: {
    record: elements.recordTab,
    stop: elements.stopRecording,
    settings: elements.recordingSettings,
    fps: elements.recordingFps,
    endpoint: elements.recordingEndpoint,
    saveSettings: elements.saveRecordingSettings,
    settingsStatus: elements.recordingSettingsStatus,
    shortcut: elements.recordingStopShortcut,
    status: elements.recordingStatus,
    score: elements.recordingScore,
  },
  beforeRecording: () => {
    clearColorHighlight();
    stopCurrentInspector();
  },
  resolveTargetTab: async () => {
    if (activeMode === "build") {
      if (!buildLoaded) throw new Error("Load a build before recording its preview.");
      await ensureBuildPreviewTab(true);
      if (!Number.isInteger(previewTabId)) {
        throw new Error("The build preview tab is not available.");
      }
      return previewTabId;
    }
    const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
    if (!Number.isInteger(tab?.id)) throw new Error("No active tab is available.");
    return tab.id;
  },
});
for (const button of elements.quickNavButtons) {
  button.addEventListener("click", () => {
    navigateToSection(button.dataset.navDirection);
  });
}
updateQuickNav();
updateInspectorButtons();
renderBuildState();
recoverBuildPreview().catch(() => {});
loadActiveSession();
window.addEventListener("pagehide", clearColorHighlight);
document.addEventListener("pointerdown", (event) => {
  if (
    openColorUsagePopup &&
    event.target !== openColorUsagePopup.button &&
    !openColorUsagePopup.popup.contains(event.target)
  ) {
    closeColorUsagePopup();
  }
});
document.addEventListener("keydown", (event) => {
  if (event.key === "Escape") closeColorUsagePopup();
});
chrome.storage.sync
  .get({ [COLOR_HIGHLIGHT_SETTING]: false })
  .then((settings) => {
    elements.colorHighlightEnabled.checked =
      settings[COLOR_HIGHLIGHT_SETTING] === true;
    if (!elements.colorHighlightEnabled.checked) clearColorHighlight();
  })
  .catch(() => {});
