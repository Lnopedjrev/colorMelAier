(() => {
  "use strict";

  if (globalThis.__COLOR_TWEAKER_CONTROLLER__) return;
  const runtime = globalThis.chrome?.runtime;
  if (
    typeof runtime?.sendMessage !== "function" ||
    typeof runtime?.onMessage?.addListener !== "function"
  ) {
    return;
  }

  const TYPES = {
    PING: "ct:ping",
    DETACH_REQUEST: "ct:detach-request",
    SCAN_REQUEST: "ct:scan-request",
    SOURCES_CHANGED: "ct:sources-changed",
    REGISTER_REMOTE_SOURCES: "ct:register-remote-sources",
    APPLY_SOURCE_UPDATES: "ct:apply-source-updates",
    INSPECT_START: "ct:inspect-start",
    INSPECT_STOP: "ct:inspect-stop",
    INSPECT_RESULT: "ct:inspect-result",
    COLOR_HIGHLIGHT_SET: "ct:color-highlight-set",
    COLOR_HIGHLIGHT_CLEAR: "ct:color-highlight-clear",
  };
  const INSPECTED_COLOR_PROPERTIES = [
    "color",
    "background-color",
    "border-top-color",
    "border-right-color",
    "border-bottom-color",
    "border-left-color",
    "outline-color",
    "text-decoration-color",
    "column-rule-color",
    "caret-color",
    "fill",
    "stroke",
    "-webkit-text-fill-color",
    "-webkit-text-stroke-color",
  ];
  const COMPLEX_COLOR_PROPERTIES = [
    "background-image",
    "box-shadow",
    "text-shadow",
    "filter",
  ];
  const MAX_COLOR_HIGHLIGHTS = 180;
  const PAGE_HOOK_START_EVENT = "ct:page-hooks-start";
  const PAGE_HOOK_STOP_EVENT = "ct:page-hooks-stop";
  const PAGE_SOURCES_CHANGED_EVENT = "ct:page-sources-changed";
  const records = new Map();
  const ownerIds = new WeakMap();
  const sheetIds = new WeakMap();
  const watchedLinkHrefs = new WeakMap();
  let sequence = 0;
  let observer = null;
  let observedRoots = [];
  let mutationTimer = null;
  let pendingFullScan = false;
  let pendingFrameTopologyScan = false;
  const pendingOwners = new Set();
  let applyingUpdates = false;
  let lastSkipped = 0;
  let inspectorMode = "off";
  let inspectorStyle = null;
  let frozenOverlay = null;
  let colorHighlight = null;
  let colorHighlightLayer = null;
  let colorHighlightTimer = null;
  let colorHighlightExpiry = null;
  let colorCanvasContext = null;

  function sendRuntimeMessage(message) {
    try {
      const pending = runtime.sendMessage(message);
      pending?.catch?.(() => {});
    } catch {
      // An already-injected controller can outlive an extension reload. Its
      // runtime API is then invalid, so mutation notifications are discarded.
    }
  }

  function sourceId(owner, prefix, idMap = ownerIds) {
    let id = idMap.get(owner);
    if (!id) {
      id = `${prefix}-${++sequence}`;
      idMap.set(owner, id);
    }
    return id;
  }

  function absolutizeCssUrls(css, baseUrl) {
    if (!baseUrl) return css;
    return css.replace(
      /url\(\s*(["']?)([^"')]+)\1\s*\)/gi,
      (match, quote, value) => {
        const reference = value.trim();
        if (/^(?:data:|blob:|https?:|#|\/\/)/i.test(reference)) return match;
        try {
          return `url("${new URL(reference, baseUrl).href}")`;
        } catch {
          return match;
        }
      },
    );
  }

  function serializeStyleSheet(sheet, visited = new Set()) {
    if (!sheet || visited.has(sheet)) {
      return { text: "", skipped: 0, readable: Boolean(sheet) };
    }
    visited.add(sheet);
    const chunks = [];
    let skipped = 0;
    try {
      for (const rule of Array.from(sheet.cssRules)) {
        if (rule.type === CSSRule.IMPORT_RULE && rule.styleSheet) {
          const imported = serializeStyleSheet(rule.styleSheet, visited);
          let text = imported.text;
          if (rule.supportsText) {
            text = `@supports ${rule.supportsText}{\n${text}\n}`;
          }
          if (rule.media?.mediaText && rule.media.mediaText !== "all") {
            text = `@media ${rule.media.mediaText}{\n${text}\n}`;
          }
          if (rule.layerName !== undefined && rule.layerName !== null) {
            text = `@layer${rule.layerName ? ` ${rule.layerName}` : ""}{\n${text}\n}`;
          }
          chunks.push(text);
          skipped += imported.skipped;
        } else {
          chunks.push(rule.cssText);
        }
      }
    } catch {
      return { text: "", skipped: skipped + 1, readable: false };
    }
    return {
      text: absolutizeCssUrls(
        chunks.filter(Boolean).join("\n"),
        sheet.href,
      ),
      skipped,
      readable: true,
    };
  }

  function watchStylesheetLoad(link) {
    const href = linkedStylesheetHref(link);
    if (watchedLinkHrefs.get(link) === href) return;
    watchedLinkHrefs.set(link, href);
    link.addEventListener(
      "load",
      () => {
        if (watchedLinkHrefs.get(link) === href) scheduleFullScan();
      },
      { once: true },
    );
  }

  function linkedStylesheetHref(link) {
    return link.sheet?.href || link.href;
  }

  function restoreRecord(record) {
    const { owner, kind, baseText } = record;
    if (kind === "linked") {
      record.patch?.remove();
      record.patch = null;
      if (owner?.isConnected) owner.disabled = record.originalDisabled;
    } else if (kind === "attribute") {
      if (!owner?.isConnected) return;
      if (baseText === null) owner.removeAttribute("style");
      else owner.setAttribute("style", baseText);
    } else if (kind === "adopted") {
      if (typeof owner?.replaceSync === "function") owner.replaceSync(baseText);
    } else if (owner?.isConnected) {
      owner.textContent = baseText;
    }
    record.modified = false;
    record.lastAppliedText = null;
  }

  function discardRecord(record) {
    if (record.kind === "linked") {
      record.patch?.remove();
      if (record.owner?.isConnected) {
        record.owner.disabled = record.originalDisabled;
      }
    }
  }

  function sourceFromRecord(record) {
    return {
      id: record.id,
      name: record.name,
      kind: record.kind,
      text: record.baseText || "",
      order: record.order,
      href: record.href || null,
    };
  }

  function snapshot(skipped = lastSkipped) {
    const ordered = Array.from(records.values()).sort(
      (left, right) => left.order - right.order,
    );
    const resolvedInaccessible = ordered.filter(
      (record) => record.inaccessible && record.remoteText,
    ).length;
    return {
      sources: ordered.map(sourceFromRecord),
      skipped: Math.max(0, skipped - resolvedInaccessible),
      unreadableStylesheets: ordered
        .filter(
          (record) =>
            record.kind === "linked" &&
            record.inaccessible &&
            !record.remoteText,
        )
        .map((record) => ({
          id: record.id,
          href: record.href,
          name: record.name,
        })),
    };
  }

  function mergeRecord(source, owner, discoveredText, extra = {}) {
    let previous = records.get(source.id);
    if (previous && previous.owner !== owner) discardRecord(previous);

    if (
      source.kind === "linked" &&
      previous?.owner === owner &&
      previous.href !== source.href
    ) {
      discardRecord(previous);
      previous = null;
    }

    const sameOwner = previous?.owner === owner;
    const observedOwnUpdate =
      sameOwner &&
      previous.modified &&
      previous.lastAppliedText === discoveredText;
    let baseText = observedOwnUpdate ? previous.baseText : discoveredText;

    if (source.kind === "linked" && sameOwner) {
      if (previous.remoteText && extra.inaccessible) {
        baseText = previous.remoteText;
      } else if (previous.modified) {
        baseText = previous.baseText;
      }
    }

    const record = {
      ...previous,
      ...source,
      ...extra,
      owner,
      baseText: baseText ?? "",
      modified:
        sameOwner && previous?.modified &&
        (source.kind === "linked" || observedOwnUpdate),
      lastAppliedText:
        sameOwner && previous?.modified ? previous.lastAppliedText : null,
      originalDisabled:
        source.kind === "linked"
          ? previous?.originalDisabled ?? owner.disabled
          : undefined,
    };
    records.set(source.id, record);
    return record;
  }

  function isTrackableStyle(element) {
    return (
      element?.nodeType === Node.ELEMENT_NODE &&
      element.tagName === "STYLE" &&
      element.type !== "importmap" &&
      element.dataset.ctManaged !== "true"
    );
  }

  function isStylesheetLink(element) {
    return (
      element?.nodeType === Node.ELEMENT_NODE &&
      element.tagName === "LINK" &&
      element.relList?.contains("stylesheet")
    );
  }

  function scanRoot(root, context) {
    context.roots.push(root);
    const query = (selector) => Array.from(root.querySelectorAll(selector));

    for (const style of query("style")) {
      if (!isTrackableStyle(style)) continue;
      const id = sourceId(style, "style");
      const serialized = /@import\b/i.test(style.textContent || "")
        ? serializeStyleSheet(style.sheet)
        : null;
      context.skipped += serialized?.skipped || 0;
      mergeRecord(
        {
          id,
          name: style.dataset.ctName || id,
          kind: "runtime",
          order: context.order++,
          href: null,
        },
        style,
        serialized?.text || style.textContent || "",
      );
      context.seen.add(id);
    }

    for (const link of query('link[rel~="stylesheet"]')) {
      const id = sourceId(link, "linked");
      const serialized = serializeStyleSheet(link.sheet);
      const inaccessible = !serialized.readable;
      const href = linkedStylesheetHref(link);
      context.skipped += serialized.skipped;
      const previous = records.get(id);
      mergeRecord(
        {
          id,
          name: link.getAttribute("href") || id,
          kind: "linked",
          order: context.order++,
          href,
        },
        link,
        inaccessible ? previous?.remoteText || "" : serialized.text,
        { inaccessible },
      );
      context.seen.add(id);
      if (inaccessible) watchStylesheetLoad(link);
    }

    for (const element of query("[style]")) {
      if (element.dataset.ctManaged === "true") continue;
      const id = sourceId(element, "attribute");
      mergeRecord(
        {
          id,
          name: `${element.tagName.toLowerCase()}[style]`,
          kind: "attribute",
          order: context.order++,
          href: null,
        },
        element,
        element.getAttribute("style"),
      );
      context.seen.add(id);
    }

    for (const sheet of root.adoptedStyleSheets || []) {
      const id = sourceId(sheet, "adopted", sheetIds);
      const serialized = serializeStyleSheet(sheet);
      context.skipped += serialized.skipped;
      if (!serialized.text) continue;
      mergeRecord(
        {
          id,
          name: id,
          kind: "adopted",
          order: context.order++,
          href: null,
        },
        sheet,
        serialized.text,
      );
      context.seen.add(id);
    }

    for (const element of query("*")) {
      if (element.shadowRoot) scanRoot(element.shadowRoot, context);
    }
  }

  function installObserver(roots) {
    observer?.disconnect();
    observedRoots = roots;
    observer = new MutationObserver(queueMutations);
    for (const root of roots) {
      const target = root === document ? document.documentElement : root;
      if (!target) continue;
      observer.observe(target, {
        childList: true,
        characterData: true,
        subtree: true,
        attributes: true,
        attributeFilter: ["style", "href"],
      });
    }
  }

  function scanAll() {
    observer?.disconnect();
    const context = {
      order: 0,
      roots: [],
      seen: new Set(),
      skipped: 0,
    };
    scanRoot(document, context);
    lastSkipped = context.skipped;
    for (const [id, record] of records) {
      if (context.seen.has(id)) continue;
      discardRecord(record);
      records.delete(id);
    }
    installObserver(context.roots);
    return snapshot(context.skipped);
  }

  function subtreeContainsSource(node) {
    if (node?.nodeType !== Node.ELEMENT_NODE) return false;
    if (node.dataset.ctManaged === "true") return false;
    if (
      isTrackableStyle(node) ||
      isStylesheetLink(node) ||
      node.hasAttribute("style") ||
      node.shadowRoot
    ) {
      return true;
    }
    if (node.querySelector('style, link[rel~="stylesheet"], [style]')) {
      return true;
    }
    return Array.from(node.querySelectorAll("*")).some(
      (element) => element.shadowRoot,
    );
  }

  function queueMutations(mutations) {
    if (applyingUpdates) return;
    if (colorHighlight) scheduleColorHighlight(100);
    for (const mutation of mutations) {
      if (
        mutation.target?.nodeType === Node.ELEMENT_NODE &&
        mutation.target.dataset?.ctManaged === "true"
      ) {
        continue;
      }
      if (mutation.type === "attributes") {
        if (mutation.attributeName === "href") pendingFullScan = true;
        else pendingOwners.add(mutation.target);
        continue;
      }
      if (mutation.type === "characterData") {
        const style = mutation.target.parentElement;
        if (isTrackableStyle(style)) pendingOwners.add(style);
        continue;
      }
      if (isTrackableStyle(mutation.target)) {
        pendingOwners.add(mutation.target);
      } else {
        const changedNodes = [...mutation.addedNodes, ...mutation.removedNodes];
        if (changedNodes.some(containsFrame)) {
          pendingFrameTopologyScan = true;
          pendingFullScan = true;
        } else if (changedNodes.some(subtreeContainsSource)) {
          pendingFullScan = true;
        }
      }
    }
    if (!pendingFullScan && !pendingOwners.size) return;
    clearTimeout(mutationTimer);
    mutationTimer = setTimeout(flushMutations, 400);
  }

  function refreshOwner(owner) {
    const id = ownerIds.get(owner);
    const record = id && records.get(id);
    if (!record || !owner.isConnected) return false;
    let text;
    if (record.kind === "attribute") {
      if (!owner.hasAttribute("style")) {
        records.delete(id);
        return true;
      }
      text = owner.getAttribute("style");
    } else if (record.kind === "runtime") {
      const serialized = /@import\b/i.test(owner.textContent || "")
        ? serializeStyleSheet(owner.sheet)
        : null;
      text = serialized?.text || owner.textContent || "";
    } else {
      return false;
    }
    if (text === record.lastAppliedText || text === record.baseText) return false;
    record.baseText = text;
    record.modified = false;
    record.lastAppliedText = null;
    return true;
  }

  function sendSourcesChanged(nextSnapshot, rescanFrames = false) {
    sendRuntimeMessage({
      type: TYPES.SOURCES_CHANGED,
      snapshot: nextSnapshot,
      rescanFrames,
    });
  }

  function flushMutations() {
    mutationTimer = null;
    const fullScan = pendingFullScan;
    const rescanFrames = pendingFrameTopologyScan;
    const owners = Array.from(pendingOwners);
    pendingFullScan = false;
    pendingFrameTopologyScan = false;
    pendingOwners.clear();
    if (fullScan) {
      sendSourcesChanged(scanAll(), rescanFrames);
      return;
    }
    let changed = false;
    for (const owner of owners) changed = refreshOwner(owner) || changed;
    if (changed) sendSourcesChanged(snapshot());
  }

  function scheduleFullScan() {
    pendingFullScan = true;
    clearTimeout(mutationTimer);
    mutationTimer = setTimeout(flushMutations, 100);
  }

  function containsFrame(node) {
    return (
      node?.nodeType === Node.ELEMENT_NODE &&
      (node.matches("iframe, frame") || Boolean(node.querySelector("iframe, frame")))
    );
  }

  function handlePageSourceChange() {
    if (!applyingUpdates) scheduleFullScan();
  }

  function linkedPatchNonce(owner) {
    if (owner?.nonce) return owner.nonce;
    const root = owner?.getRootNode?.() || document;
    const local = root.querySelector?.("style[nonce], link[nonce]");
    if (local?.nonce) return local.nonce;
    const documentSource = document.querySelector("style[nonce], link[nonce]");
    return documentSource?.nonce || "";
  }

  function prepareLinkedPatch(record) {
    const patch = document.createElement("style");
    patch.dataset.ctManaged = "true";
    patch.media = record.owner.media || "";
    patch.title = record.owner.title || "";
    const nonce = linkedPatchNonce(record.owner);
    if (nonce) patch.nonce = nonce;
    return patch;
  }

  function assertCurrentSource(record, update) {
    if (
      typeof update.expectedText === "string" &&
      update.expectedText !== record.baseText
    ) {
      throw new Error(
        `CSS source ${record.name} changed after it was scanned. Rescan before applying the edit.`,
      );
    }
  }

  function applyUpdate(record, update) {
    if (
      typeof update.sourceText === "string" &&
      update.sourceText !== record.baseText
    ) {
      record.baseText = update.sourceText;
      if (record.kind === "linked") record.sourcePatched = true;
    }
    const nextText = update.text;
    if (nextText === record.baseText && !record.sourcePatched) {
      restoreRecord(record);
      return;
    }

    if (
      record.kind !== "adopted" &&
      (!record.owner || !record.owner.isConnected)
    ) {
      throw new Error(
        `CSS source ${record.name} is no longer attached to the page. Rescan before applying the edit.`,
      );
    }

    if (record.kind === "attribute") {
      record.owner.setAttribute("style", nextText);
      record.lastAppliedText = record.owner?.getAttribute("style") || nextText;
    } else if (record.kind === "adopted") {
      if (typeof record.owner?.replaceSync !== "function") {
        throw new Error(`Adopted stylesheet ${record.name} is no longer editable.`);
      }
      record.owner.replaceSync(nextText);
      record.lastAppliedText = serializeStyleSheet(record.owner).text;
    } else if (record.kind === "linked") {
      if (!record.patch) {
        record.patch = prepareLinkedPatch(record);
        record.owner.after(record.patch);
      }
      record.patch.media = record.owner.media || "";
      record.patch.textContent = nextText;
      if (!record.patch.sheet) {
        record.patch.remove();
        record.patch = null;
        record.owner.disabled = record.originalDisabled;
        throw new Error(
          `The page blocked the edited stylesheet ${record.name}. The original stylesheet was left unchanged.`,
        );
      }
      record.patch.sheet.disabled = Boolean(record.originalDisabled);
      record.owner.disabled = true;
      record.lastAppliedText = record.patch.textContent;
    } else {
      record.owner.textContent = nextText;
      record.lastAppliedText = record.owner.textContent || "";
    }
    record.modified = true;
  }

  function applyUpdates(updates) {
    applyingUpdates = true;
    observer?.disconnect();
    try {
      for (const update of updates || []) {
        const record = records.get(update.id);
        if (!record || typeof update.text !== "string") continue;
        assertCurrentSource(record, update);
      }
      for (const update of updates || []) {
        const record = records.get(update.id);
        if (!record || typeof update.text !== "string") continue;
        applyUpdate(record, update);
      }
    } finally {
      applyingUpdates = false;
      installObserver(observedRoots);
      if (colorHighlight) scheduleColorHighlight(0);
    }
    return snapshot();
  }

  function registerRemoteSources(sources) {
    for (const source of sources || []) {
      const record = records.get(source.id);
      if (
        !record ||
        record.kind !== "linked" ||
        record.href !== source.href ||
        typeof source.text !== "string"
      ) {
        continue;
      }
      record.remoteText = source.text;
      record.baseText = source.text;
    }
    return snapshot();
  }

  function canonicalColor(value) {
    const color = String(value || "").trim();
    if (!color || color === "none" || color === "transparent") return null;
    colorCanvasContext ||= document
      .createElement("canvas")
      .getContext("2d", { willReadFrequently: true });
    if (!colorCanvasContext) return null;
    colorCanvasContext.fillStyle = "#010203";
    colorCanvasContext.fillStyle = color;
    const first = colorCanvasContext.fillStyle;
    colorCanvasContext.fillStyle = "#040506";
    colorCanvasContext.fillStyle = color;
    if (first !== colorCanvasContext.fillStyle) return null;
    colorCanvasContext.clearRect(0, 0, 1, 1);
    colorCanvasContext.fillStyle = first;
    colorCanvasContext.fillRect(0, 0, 1, 1);
    const [red, green, blue, alpha] = colorCanvasContext.getImageData(0, 0, 1, 1).data;
    if (alpha === 0) {
      const transparent = first.match(
        /rgba?\(\s*(\d+)\D+(\d+)\D+(\d+)\D+0(?:\.0+)?\s*\)/,
      );
      return transparent
        ? `rgba(${transparent[1]}, ${transparent[2]}, ${transparent[3]}, 0)`
        : null;
    }
    if (alpha < 255) {
      return `rgba(${red}, ${green}, ${blue}, ${Math.round(alpha / 255 * 1000) / 1000})`;
    }
    return `#${[red, green, blue]
      .map((channel) => channel.toString(16).padStart(2, "0"))
      .join("")}`;
  }

  function closingColorParenthesis(text, openIndex) {
    let depth = 0;
    for (let index = openIndex; index < text.length; index++) {
      if (text[index] === "(") depth++;
      else if (text[index] === ")" && --depth === 0) return index;
    }
    return -1;
  }

  function valueContainsColor(value, target) {
    if (canonicalColor(value) === target) return true;
    const tokenPattern = /#[\da-f]{3,8}\b|\b(?:rgba?|hsla?|hwb|lab|lch|oklab|oklch|color)\s*\(/gi;
    let match;
    while ((match = tokenPattern.exec(value))) {
      let candidate = match[0];
      if (!candidate.startsWith("#")) {
        const open = value.indexOf("(", match.index);
        const close = closingColorParenthesis(value, open);
        if (close < 0) continue;
        candidate = value.substring(match.index, close + 1);
        tokenPattern.lastIndex = close + 1;
      }
      if (canonicalColor(candidate) === target) return true;
    }
    return false;
  }

  function colorsInComputedValue(value) {
    const colors = [];
    const seen = new Set();
    const tokenPattern = /#[\da-f]{3,8}\b|\b(?:rgba?|hsla?|hwb|lab|lch|oklab|oklch|color)\s*\(/gi;
    let match;
    while ((match = tokenPattern.exec(value))) {
      let candidate = match[0];
      if (!candidate.startsWith("#")) {
        const open = value.indexOf("(", match.index);
        const close = closingColorParenthesis(value, open);
        if (close < 0) continue;
        candidate = value.substring(match.index, close + 1);
        tokenPattern.lastIndex = close + 1;
      }
      const canonical = canonicalColor(candidate);
      if (!canonical || seen.has(canonical)) continue;
      seen.add(canonical);
      colors.push(candidate);
    }
    return colors;
  }

  function computedPropertiesForHighlight(sourceProperties) {
    const all = [...INSPECTED_COLOR_PROPERTIES, ...COMPLEX_COLOR_PROPERTIES];
    if (
      !sourceProperties?.length ||
      sourceProperties.some((property) => String(property).startsWith("--"))
    ) {
      return all;
    }
    const properties = new Set();
    const addBorders = () => {
      for (const side of ["top", "right", "bottom", "left"]) {
        properties.add(`border-${side}-color`);
      }
    };
    for (const rawProperty of sourceProperties) {
      const property = String(rawProperty).toLowerCase();
      if (property === "background") {
        properties.add("background-color");
        properties.add("background-image");
      } else if (property === "border" || property === "border-color") {
        addBorders();
      } else if (/^border-(top|right|bottom|left)$/.test(property)) {
        properties.add(`${property}-color`);
      } else if (property === "outline") {
        properties.add("outline-color");
      } else if (property === "text-decoration") {
        properties.add("text-decoration-color");
      } else if (property === "column-rule") {
        properties.add("column-rule-color");
      } else {
        properties.add(property);
      }
    }
    return properties.size ? Array.from(properties) : all;
  }

  function elementHasOwnText(element) {
    if (element.matches("input, textarea, button, select, option")) return true;
    return Array.from(element.childNodes).some(
      (node) => node.nodeType === Node.TEXT_NODE && node.textContent.trim(),
    );
  }

  function visibleHighlightRect(element, computed, rect) {
    if (
      computed.display === "none" ||
      computed.visibility === "hidden" ||
      Number(computed.opacity) === 0
    ) {
      return null;
    }
    const left = Math.max(0, rect.left);
    const top = Math.max(0, rect.top);
    const right = Math.min(window.innerWidth, rect.right);
    const bottom = Math.min(window.innerHeight, rect.bottom);
    if (right - left < 1 || bottom - top < 1) return null;
    return { left, top, width: right - left, height: bottom - top };
  }

  function collectHighlightElements(root, output) {
    for (const element of root.querySelectorAll("*")) {
      if (element.dataset?.ctManaged === "true") continue;
      output.push(element);
      if (element.shadowRoot) collectHighlightElements(element.shadowRoot, output);
    }
  }

  function renderColorHighlight() {
    clearTimeout(colorHighlightTimer);
    colorHighlightTimer = null;
    colorHighlightLayer?.remove();
    colorHighlightLayer = null;
    if (!colorHighlight || !document.documentElement) return;

    const elements = [];
    collectHighlightElements(document, elements);
    const rectangles = [];
    const seenRectangles = new Set();
    for (const element of elements) {
      const rawRect = element.getBoundingClientRect();
      if (
        rawRect.width < 1 ||
        rawRect.height < 1 ||
        rawRect.right < 0 ||
        rawRect.bottom < 0 ||
        rawRect.left > window.innerWidth ||
        rawRect.top > window.innerHeight
      ) {
        continue;
      }
      const computed = getComputedStyle(element);
      const rect = visibleHighlightRect(element, computed, rawRect);
      if (!rect) continue;
      let matches = false;
      for (const property of colorHighlight.properties) {
        if (property === "color" && !elementHasOwnText(element)) continue;
        const value = computed.getPropertyValue(property).trim();
        if (value && valueContainsColor(value, colorHighlight.color)) {
          matches = true;
          break;
        }
      }
      if (!matches) continue;
      const key = [rect.left, rect.top, rect.width, rect.height]
        .map((value) => Math.round(value))
        .join(":");
      if (seenRectangles.has(key)) continue;
      seenRectangles.add(key);
      rectangles.push(rect);
      if (rectangles.length >= MAX_COLOR_HIGHLIGHTS) break;
    }

    if (!rectangles.length) return;

    const layer = document.createElement("div");
    layer.dataset.ctManaged = "true";
    layer.setAttribute("aria-hidden", "true");
    layer.style.cssText = [
      "position:fixed",
      "inset:0",
      "z-index:2147483646",
      "pointer-events:none",
      "overflow:hidden",
      "contain:strict",
    ].join(";");
    const fragment = document.createDocumentFragment();
    for (const rect of rectangles) {
      const marker = document.createElement("div");
      marker.style.cssText = [
        "position:absolute",
        `left:${rect.left}px`,
        `top:${rect.top}px`,
        `width:${rect.width}px`,
        `height:${rect.height}px`,
        "box-sizing:border-box",
        "border:2px solid #b7ff68",
        "border-radius:3px",
        "background:rgba(183,255,104,.13)",
        "box-shadow:0 0 0 1px rgba(26,18,39,.7),0 0 12px rgba(183,255,104,.55)",
      ].join(";");
      fragment.appendChild(marker);
    }
    layer.appendChild(fragment);
    document.documentElement.appendChild(layer);
    colorHighlightLayer = layer;
  }

  function scheduleColorHighlight(delay = 40) {
    if (!colorHighlight) return;
    clearTimeout(colorHighlightTimer);
    const wait = typeof delay === "number" ? delay : 40;
    colorHighlightTimer = setTimeout(renderColorHighlight, wait);
  }

  function clearColorHighlight() {
    clearTimeout(colorHighlightTimer);
    clearTimeout(colorHighlightExpiry);
    colorHighlightTimer = null;
    colorHighlightExpiry = null;
    colorHighlight = null;
    colorHighlightLayer?.remove();
    colorHighlightLayer = null;
    window.removeEventListener("scroll", scheduleColorHighlight, true);
    window.removeEventListener("resize", scheduleColorHighlight);
  }

  function setColorHighlight(message) {
    clearColorHighlight();
    const color = canonicalColor(message.color);
    if (!color) return;
    colorHighlight = {
      color,
      properties: computedPropertiesForHighlight(message.properties),
    };
    window.addEventListener("scroll", scheduleColorHighlight, true);
    window.addEventListener("resize", scheduleColorHighlight);
    colorHighlightExpiry = setTimeout(clearColorHighlight, 60000);
    renderColorHighlight();
  }

  function pointHitsText(element, clientX, clientY) {
    let node = null;
    let offset = 0;
    if (document.caretPositionFromPoint) {
      const position = document.caretPositionFromPoint(clientX, clientY);
      node = position?.offsetNode;
      offset = position?.offset ?? 0;
    } else if (document.caretRangeFromPoint) {
      const range = document.caretRangeFromPoint(clientX, clientY);
      node = range?.startContainer;
      offset = range?.startOffset ?? 0;
    }
    if (node?.nodeType === Node.TEXT_NODE && element.contains(node)) {
      const text = node.textContent || "";
      for (const index of [offset, offset - 1]) {
        if (index < 0 || index >= text.length || !text[index].trim()) continue;
        const range = document.createRange();
        range.setStart(node, index);
        range.setEnd(node, index + 1);
        if (
          Array.from(range.getClientRects()).some(
            (rect) =>
              clientX >= rect.left &&
              clientX <= rect.right &&
              clientY >= rect.top &&
              clientY <= rect.bottom,
          )
        ) {
          return true;
        }
      }
    }

    const walker = document.createTreeWalker(
      element,
      NodeFilter.SHOW_TEXT,
      {
        acceptNode(textNode) {
          return textNode.textContent?.trim()
            ? NodeFilter.FILTER_ACCEPT
            : NodeFilter.FILTER_REJECT;
        },
      },
    );
    const range = document.createRange();
    let checked = 0;
    let textNode;
    while ((textNode = walker.nextNode()) && checked++ < 300) {
      range.selectNodeContents(textNode);
      if (
        Array.from(range.getClientRects()).some(
          (rect) =>
            clientX >= rect.left &&
            clientX <= rect.right &&
            clientY >= rect.top &&
            clientY <= rect.bottom,
        )
      ) {
        return true;
      }
    }
    return false;
  }

  function borderPropertiesAtPoint(element, computed, clientX, clientY) {
    const rect = element.getBoundingClientRect();
    const sides = [
      ["border-top-color", "border-top-width", "border-top-style", clientY - rect.top],
      ["border-right-color", "border-right-width", "border-right-style", rect.right - clientX],
      ["border-bottom-color", "border-bottom-width", "border-bottom-style", rect.bottom - clientY],
      ["border-left-color", "border-left-width", "border-left-style", clientX - rect.left],
    ];
    return sides
      .filter(([, widthProperty, styleProperty, distance]) => {
        const width = parseFloat(computed.getPropertyValue(widthProperty));
        const style = computed.getPropertyValue(styleProperty);
        return (
          width > 0 &&
          style !== "none" &&
          style !== "hidden" &&
          distance >= 0 &&
          distance <= width
        );
      })
      .sort((left, right) => left[3] - right[3])
      .map(([property]) => property);
  }

  function isRenderedColorProperty(element, computed, property) {
    if (property.startsWith("border-") && property.endsWith("-color")) {
      const side = property.slice(7, -6);
      return (
        parseFloat(computed.getPropertyValue(`border-${side}-width`)) > 0 &&
        !["none", "hidden"].includes(
          computed.getPropertyValue(`border-${side}-style`),
        )
      );
    }
    if (property === "outline-color") {
      return (
        parseFloat(computed.getPropertyValue("outline-width")) > 0 &&
        computed.getPropertyValue("outline-style") !== "none"
      );
    }
    if (property === "text-decoration-color") {
      return computed.getPropertyValue("text-decoration-line") !== "none";
    }
    if (property === "column-rule-color") {
      return (
        parseFloat(computed.getPropertyValue("column-rule-width")) > 0 &&
        computed.getPropertyValue("column-rule-style") !== "none"
      );
    }
    if (property === "caret-color") {
      return element.matches("input, textarea, [contenteditable]");
    }
    if (property === "fill" || property === "stroke") {
      return element.namespaceURI === "http://www.w3.org/2000/svg";
    }
    return true;
  }

  function collectElementColors(element, clientX, clientY) {
    const computed = getComputedStyle(element);
    const computedStyles = new WeakMap([[element, computed]]);
    const getComputed = (owner) => {
      if (!computedStyles.has(owner)) {
        computedStyles.set(owner, getComputedStyle(owner));
      }
      return computedStyles.get(owner);
    };
    const candidates = [];
    const candidatesByKey = new Map();
    const variableCache = new WeakMap();
    const matchingVariables = (owner, canonical) => {
      let ownerCache = variableCache.get(owner);
      if (!ownerCache) {
        ownerCache = new Map();
        variableCache.set(owner, ownerCache);
      }
      if (ownerCache.has(canonical)) return ownerCache.get(canonical);
      const style = getComputed(owner);
      const variables = [];
      for (let index = 0; index < style.length; index++) {
        const name = style[index];
        if (!name?.startsWith("--")) continue;
        const value = style.getPropertyValue(name).trim();
        if (value && valueContainsColor(value, canonical)) variables.push(name);
      }
      ownerCache.set(canonical, variables);
      return variables;
    };
    const addColorCandidate = (owner, property, color, priority) => {
      const canonical = canonicalColor(color);
      if (!canonical || canonical.endsWith(", 0)")) return false;
      const key = `${property}:${canonical}`;
      const variables = matchingVariables(owner, canonical);
      const existing = candidatesByKey.get(key);
      if (existing) {
        existing.variables = Array.from(
          new Set([...existing.variables, ...variables]),
        );
        existing.priority = Math.max(existing.priority, priority);
        return true;
      }
      const candidate = { property, color, priority, variables };
      candidatesByKey.set(key, candidate);
      candidates.push(candidate);
      return true;
    };
    const addCandidate = (owner, property, priority) => {
      const ownerComputed = getComputed(owner);
      if (!isRenderedColorProperty(owner, ownerComputed, property)) return false;
      const color = ownerComputed.getPropertyValue(property).trim();
      if (
        !color ||
        color === "none" ||
        color === "transparent" ||
        color === "rgba(0, 0, 0, 0)"
      ) {
        return false;
      }
      return addColorCandidate(owner, property, color, priority);
    };
    const addComplexCandidates = (owner, property, priority) => {
      const value = getComputed(owner).getPropertyValue(property).trim();
      let added = false;
      for (const color of colorsInComputedValue(value)) {
        added = addColorCandidate(owner, property, color, priority) || added;
      }
      return added;
    };

    for (const property of borderPropertiesAtPoint(
      element,
      computed,
      clientX,
      clientY,
    )) {
      addCandidate(element, property, 100);
    }
    if (element.namespaceURI === "http://www.w3.org/2000/svg") {
      addCandidate(element, "fill", 96);
      addCandidate(element, "stroke", 95);
    }

    const textHit = pointHitsText(element, clientX, clientY);
    if (textHit) {
      const textFill = computed
        .getPropertyValue("-webkit-text-fill-color")
        .trim();
      const textColor = computed.getPropertyValue("color").trim();
      const fillCanonical = canonicalColor(textFill);
      const textCanonical = canonicalColor(textColor);
      if (fillCanonical?.endsWith(", 0)")) {
        addComplexCandidates(element, "background-image", 100);
      } else if (fillCanonical && fillCanonical !== textCanonical) {
        addCandidate(element, "-webkit-text-fill-color", 100);
      } else {
        addCandidate(element, "color", 100);
      }
      if (
        parseFloat(computed.getPropertyValue("-webkit-text-stroke-width")) > 0
      ) {
        addCandidate(element, "-webkit-text-stroke-color", 99);
      }
      addCandidate(element, "text-decoration-color", 96);
      addComplexCandidates(element, "text-shadow", 92);
    }

    let backgroundOwner = element;
    let backgroundDepth = 0;
    while (backgroundOwner) {
      addComplexCandidates(
        backgroundOwner,
        "background-image",
        90 - backgroundDepth,
      );
      if (
        addCandidate(
          backgroundOwner,
          "background-color",
          86 - backgroundDepth,
        )
      ) {
        break;
      }
      const root = backgroundOwner.getRootNode();
      backgroundOwner = backgroundOwner.parentElement || root.host || null;
      backgroundDepth++;
    }

    addComplexCandidates(element, "box-shadow", 82);
    addComplexCandidates(element, "filter", 80);
    if (isRenderedColorProperty(element, computed, "outline-color")) {
      addCandidate(element, "outline-color", 72);
    }
    return candidates.sort((left, right) => right.priority - left.priority);
  }

  function sendInspectResult(element, clientX, clientY) {
    const candidates = element
      ? collectElementColors(element, clientX, clientY)
      : [];
    clearInspector();
    sendRuntimeMessage({
      type: TYPES.INSPECT_RESULT,
      candidates,
    });
  }

  function deepestElementFromPoint(clientX, clientY) {
    let element = document.elementFromPoint(clientX, clientY);
    while (element?.shadowRoot?.elementFromPoint) {
      const nested = element.shadowRoot.elementFromPoint(clientX, clientY);
      if (!nested || nested === element) break;
      element = nested;
    }
    return element;
  }

  function handleInspectedClick(event) {
    if (inspectorMode !== "inspect") return;
    event.preventDefault();
    event.stopImmediatePropagation();
    const target = event
      .composedPath()
      .find((node) => node?.nodeType === Node.ELEMENT_NODE);
    sendInspectResult(target, event.clientX, event.clientY);
  }

  function handleFrozenClick(event) {
    if (inspectorMode !== "frozen") return;
    event.preventDefault();
    event.stopImmediatePropagation();
    frozenOverlay.style.pointerEvents = "none";
    const element = deepestElementFromPoint(event.clientX, event.clientY);
    frozenOverlay.style.pointerEvents = "auto";
    sendInspectResult(element, event.clientX, event.clientY);
  }

  function clearInspector() {
    document.removeEventListener("click", handleInspectedClick, true);
    inspectorStyle?.remove();
    frozenOverlay?.remove();
    inspectorStyle = null;
    frozenOverlay = null;
    inspectorMode = "off";
  }

  function setInspector(mode) {
    clearInspector();
    if (mode !== "inspect" && mode !== "frozen") return;
    inspectorMode = mode;

    inspectorStyle = document.createElement("style");
    inspectorStyle.dataset.ctManaged = "true";
    inspectorStyle.textContent = "*{cursor:crosshair!important}";
    (document.head || document.documentElement).appendChild(inspectorStyle);

    if (mode === "inspect") {
      document.addEventListener("click", handleInspectedClick, true);
      return;
    }

    frozenOverlay = document.createElement("div");
    frozenOverlay.dataset.ctManaged = "true";
    frozenOverlay.setAttribute("aria-hidden", "true");
    frozenOverlay.style.cssText = [
      "position:fixed",
      "inset:0",
      "z-index:2147483647",
      "background:transparent",
      "cursor:crosshair",
      "pointer-events:auto",
    ].join(";");
    frozenOverlay.addEventListener("click", handleFrozenClick, true);
    document.documentElement.appendChild(frozenOverlay);
  }

  function detach() {
    clearTimeout(mutationTimer);
    observer?.disconnect();
    document.removeEventListener(
      PAGE_SOURCES_CHANGED_EVENT,
      handlePageSourceChange,
    );
    document.dispatchEvent(new Event(PAGE_HOOK_STOP_EVENT));
    clearInspector();
    clearColorHighlight();
    applyingUpdates = true;
    try {
      for (const record of records.values()) {
        if (record.modified || record.patch) restoreRecord(record);
      }
    } finally {
      applyingUpdates = false;
    }
    records.clear();
    try {
      runtime.onMessage.removeListener(handleMessage);
    } catch {
      // The extension may have been reloaded while this controller was active.
    }
    delete globalThis.__COLOR_TWEAKER_CONTROLLER__;
  }

  function handleMessage(message, sender, sendResponse) {
    try {
      if (message?.type === TYPES.PING) {
        sendResponse({ ok: true });
      } else if (message?.type === TYPES.SCAN_REQUEST) {
        sendResponse({ ok: true, snapshot: scanAll() });
      } else if (message?.type === TYPES.REGISTER_REMOTE_SOURCES) {
        sendResponse({
          ok: true,
          snapshot: registerRemoteSources(message.sources),
        });
      } else if (message?.type === TYPES.APPLY_SOURCE_UPDATES) {
        sendResponse({ ok: true, snapshot: applyUpdates(message.updates) });
      } else if (message?.type === TYPES.INSPECT_START) {
        setInspector(message.mode);
        sendResponse({ ok: true });
      } else if (message?.type === TYPES.INSPECT_STOP) {
        clearInspector();
        sendResponse({ ok: true });
      } else if (message?.type === TYPES.COLOR_HIGHLIGHT_SET) {
        setColorHighlight(message);
        sendResponse({ ok: true });
      } else if (message?.type === TYPES.COLOR_HIGHLIGHT_CLEAR) {
        clearColorHighlight();
        sendResponse({ ok: true });
      } else if (message?.type === TYPES.DETACH_REQUEST) {
        sendResponse({ ok: true });
        detach();
      }
    } catch (error) {
      sendResponse({ ok: false, error: error.message });
    }
  }

  document.addEventListener(PAGE_SOURCES_CHANGED_EVENT, handlePageSourceChange);
  document.dispatchEvent(new Event(PAGE_HOOK_START_EVENT));
  runtime.onMessage.addListener(handleMessage);
  globalThis.__COLOR_TWEAKER_CONTROLLER__ = { detach };
})();
