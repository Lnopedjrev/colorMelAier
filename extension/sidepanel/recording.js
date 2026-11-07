import {
  MESSAGE_TYPES,
  createMessage,
  isColorTweakerMessage,
} from "../shared/messages.js";

const SETTINGS_KEY = "colorTweakerRecordingSettings";
const MAX_RECORDING_MS = 5000;
const DEFAULT_FRAME_RATE = 30;
const MIN_FRAME_RATE = 1;
const MAX_FRAME_RATE = 60;

function selectedFrameRate(input) {
  const requested = input.value.trim()
    ? Math.round(Number(input.value))
    : Number.NaN;
  const value = Number.isFinite(requested)
    ? Math.min(MAX_FRAME_RATE, Math.max(MIN_FRAME_RATE, requested))
    : DEFAULT_FRAME_RATE;
  input.value = String(value);
  return value;
}

function normalizedEndpoint(value) {
  const endpoint = String(value || "").trim();
  if (!endpoint) return "";
  const url = new URL(endpoint);
  if (!/^https?:$/.test(url.protocol)) {
    throw new Error("The scoring endpoint must use HTTP or HTTPS.");
  }
  return url.href;
}

function scoreText(score) {
  return Array.isArray(score) ? `[${score.join(", ")}]` : String(score);
}

function setOutput(output, text, state = "", title = text) {
  output.hidden = !text;
  output.textContent = text;
  output.title = title;
  output.dataset.state = state;
}

export function initRecordingControls({ elements, resolveTargetTab, beforeRecording }) {
  let savedEndpoint = "";
  let countdownTimer = null;

  function clearCountdown() {
    clearInterval(countdownTimer);
    countdownTimer = null;
  }

  function renderState(state = { status: "idle" }) {
    clearCountdown();
    const status = state.status || "idle";
    const busy = ["starting", "recording", "stopping", "scoring"].includes(status);
    elements.record.disabled = busy;
    elements.stop.hidden = !["starting", "recording", "stopping"].includes(status);
    elements.settings.open = false;
    elements.status.className = `recording-status${status === "error" ? " error" : ""}`;
    elements.status.hidden = status === "idle";
    setOutput(elements.score, "");

    if (status === "idle") {
      elements.status.textContent = "";
    } else if (status === "starting") {
      elements.status.textContent = "Preparing tab capture…";
    } else if (status === "recording") {
      const updateCountdown = () => {
        const elapsed = Date.now() - (state.startedAt || Date.now());
        const seconds = Math.max(0, (MAX_RECORDING_MS - elapsed) / 1000);
        elements.status.textContent = `Recording… ${seconds.toFixed(1)}s remaining.`;
      };
      updateCountdown();
      countdownTimer = setInterval(updateCountdown, 100);
    } else if (status === "stopping") {
      elements.status.textContent = "Finishing the recording…";
    } else if (status === "scoring") {
      elements.status.textContent = `Saved ${state.filename || "recording"}. Requesting score…`;
      setOutput(elements.score, "Scoring…", "pending");
    } else if (status === "complete") {
      elements.status.textContent = `Saved ${state.filename || "recording"}.`;
      if (state.scoreError) {
        setOutput(elements.score, "Scoring failed", "error", state.scoreError);
      } else if (state.score !== null && state.score !== undefined) {
        const full = `Score: ${scoreText(state.score)}`;
        const short = full.length > 76 ? `${full.slice(0, 73)}…` : full;
        setOutput(elements.score, short, "success", full);
      }
    } else if (status === "error") {
      elements.status.textContent = state.error || "Recording failed.";
    }
  }

  async function saveSettings(requestPermission = true) {
    const frameRate = selectedFrameRate(elements.fps);
    const endpoint = normalizedEndpoint(elements.endpoint.value);
    if (endpoint && requestPermission) {
      const url = new URL(endpoint);
      const granted = await chrome.permissions.request({
        origins: [`${url.origin}/*`],
      });
      if (!granted) throw new Error("Access to the scoring endpoint was not granted.");
    }
    await chrome.storage.sync.set({
      [SETTINGS_KEY]: { frameRate, endpoint },
    });
    savedEndpoint = endpoint;
    elements.endpoint.value = endpoint;
    elements.settingsStatus.textContent = endpoint
      ? "Settings saved. Recordings will be downloaded and scored."
      : "Settings saved. Scoring is disabled; recordings will still download.";
    return { frameRate, endpoint };
  }

  elements.saveSettings.addEventListener("click", async () => {
    elements.saveSettings.disabled = true;
    elements.settingsStatus.textContent = "Saving…";
    try {
      await saveSettings(true);
    } catch (error) {
      elements.settingsStatus.textContent = error.message || "Settings could not be saved.";
    } finally {
      elements.saveSettings.disabled = false;
    }
  });

  elements.fps.addEventListener("change", () => {
    const frameRate = selectedFrameRate(elements.fps);
    chrome.storage.sync
      .get(SETTINGS_KEY)
      .then((result) =>
        chrome.storage.sync.set({
          [SETTINGS_KEY]: {
            ...(result[SETTINGS_KEY] || {}),
            frameRate,
          },
        }),
      )
      .catch(() => {});
  });

  elements.record.addEventListener("click", async () => {
    elements.record.disabled = true;
    elements.settings.open = false;
    setOutput(elements.score, "");
    try {
      beforeRecording?.();
      const tabId = await resolveTargetTab();
      const frameRate = selectedFrameRate(elements.fps);
      const response = await chrome.runtime.sendMessage(
        createMessage(MESSAGE_TYPES.RECORDING_START, {
          tabId,
          frameRate,
          endpoint: savedEndpoint,
        }),
      );
      if (response?.ok) {
        renderState(response.state);
        return;
      }
      throw new Error(response?.error || "Recording could not be started.");
    } catch (error) {
      renderState({ status: "error", error: error.message || "Recording failed." });
    } finally {
      elements.record.disabled = false;
    }
  });

  elements.stop.addEventListener("click", async () => {
    elements.stop.disabled = true;
    try {
      const response = await chrome.runtime.sendMessage(
        createMessage(MESSAGE_TYPES.RECORDING_STOP),
      );
      if (!response?.ok) throw new Error(response?.error || "Recording could not be stopped.");
      renderState(response.state);
    } catch (error) {
      renderState({ status: "error", error: error.message || "Recording failed." });
    } finally {
      elements.stop.disabled = false;
    }
  });

  chrome.runtime.onMessage.addListener((message) => {
    if (isColorTweakerMessage(message, MESSAGE_TYPES.RECORDING_CLOSE_PANEL)) {
      window.close();
      return;
    }
    if (!isColorTweakerMessage(message, MESSAGE_TYPES.RECORDING_STATE)) return;
    renderState(message.state);
  });

  chrome.storage.sync
    .get(SETTINGS_KEY)
    .then((result) => {
      const settings = result[SETTINGS_KEY] || {};
      elements.fps.value = String(settings.frameRate || DEFAULT_FRAME_RATE);
      selectedFrameRate(elements.fps);
      savedEndpoint = settings.endpoint || "";
      elements.endpoint.value = savedEndpoint;
    })
    .catch(() => {});

  chrome.commands
    .getAll()
    .then((commands) => {
      const command = commands.find((item) => item.name === "stop-recording");
      const shortcut = command?.shortcut || "Ctrl+Shift+Y";
      elements.shortcut.textContent = shortcut;
      elements.shortcut.title = command?.shortcut
        ? `Stop recording with ${shortcut}`
        : "Chrome did not assign the shortcut. Use the toolbar STOP badge or configure it at chrome://extensions/shortcuts.";
    })
    .catch(() => {});

  chrome.runtime
    .sendMessage(createMessage(MESSAGE_TYPES.RECORDING_GET_STATE))
    .then((response) => {
      if (response?.ok) renderState(response.state);
    })
    .catch(() => renderState());
}
