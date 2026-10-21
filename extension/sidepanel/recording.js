import {
  MESSAGE_TYPES,
  createMessage,
  isColorTweakerMessage,
} from "../shared/messages.js";

const SETTINGS_KEY = "colorTweakerRecordingSettings";
const MAX_RECORDING_MS = 5000;
const SCORE_TIMEOUT_MS = 30000;
const DEFAULT_FRAME_RATE = 30;
const MIN_FRAME_RATE = 1;
const MAX_FRAME_RATE = 60;

function delay(milliseconds) {
  return new Promise((resolve) => setTimeout(resolve, milliseconds));
}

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

function recordingFormat() {
  const formats = [
    { mimeType: "video/webm;codecs=vp9", extension: "webm" },
    { mimeType: "video/webm;codecs=vp8", extension: "webm" },
    { mimeType: "video/webm", extension: "webm" },
    { mimeType: "video/mp4", extension: "mp4" },
  ];
  if (typeof MediaRecorder.isTypeSupported !== "function") {
    return { mimeType: "", extension: "webm" };
  }
  return (
    formats.find(({ mimeType }) => MediaRecorder.isTypeSupported(mimeType)) ||
    { mimeType: "", extension: "webm" }
  );
}

function recordingFilename(extension) {
  return `color-tweaker-${new Date()
    .toISOString()
    .replace(/[:.]/g, "-")}.${extension}`;
}

function scoreFromPayload(payload) {
  let score = payload;
  if (payload && typeof payload === "object" && !Array.isArray(payload)) {
    if ("score" in payload) score = payload.score;
    else if ("vector" in payload) score = payload.vector;
  }
  if (typeof score === "number" && Number.isFinite(score)) return score;
  if (
    Array.isArray(score) &&
    score.length > 0 &&
    score.every((value) => typeof value === "number" && Number.isFinite(value))
  ) {
    return score;
  }
  throw new TypeError(
    "The scoring endpoint must return a JSON number, numeric array, score, or vector.",
  );
}

async function requestVideoScore(endpoint, blob, filename, frameRate) {
  const body = new FormData();
  body.append("video", blob, filename);
  body.append("fps", String(frameRate));
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), SCORE_TIMEOUT_MS);
  try {
    const response = await fetch(endpoint, {
      method: "POST",
      body,
      signal: controller.signal,
    });
    if (!response.ok) {
      throw new Error(`Scoring endpoint returned HTTP ${response.status}.`);
    }
    return scoreFromPayload(await response.json());
  } catch (error) {
    if (error.name === "AbortError") {
      throw new Error("Scoring timed out after 30 seconds.");
    }
    throw error;
  } finally {
    clearTimeout(timeout);
  }
}

async function waitForCapturedFrame(stream) {
  const video = document.createElement("video");
  video.muted = true;
  video.playsInline = true;
  video.srcObject = stream;
  try {
    await Promise.race([video.play().catch(() => {}), delay(500)]);
    if (typeof video.requestVideoFrameCallback === "function") {
      await Promise.race([
        new Promise((resolve) => video.requestVideoFrameCallback(resolve)),
        delay(500),
      ]);
    } else {
      await delay(100);
    }
  } finally {
    video.pause();
    video.srcObject = null;
  }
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
  let localStop = null;
  let localRecording = false;
  let countdownTimer = null;

  function clearCountdown() {
    clearInterval(countdownTimer);
    countdownTimer = null;
  }

  function renderState(state = { status: "idle" }) {
    if (localRecording && state.source !== "displayMedia") return;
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

  async function saveFallbackRecording(blob, filename, frameRate) {
    const objectUrl = URL.createObjectURL(blob);
    try {
      await chrome.downloads.download({ url: objectUrl, filename, saveAs: false });
      if (!savedEndpoint) {
        renderState({ status: "complete", filename, source: "displayMedia" });
        return;
      }
      renderState({ status: "scoring", filename, source: "displayMedia" });
      try {
        const score = await requestVideoScore(
          savedEndpoint,
          blob,
          filename,
          frameRate,
        );
        renderState({ status: "complete", filename, score, source: "displayMedia" });
      } catch (error) {
        renderState({
          status: "complete",
          filename,
          scoreError: error.message || "Scoring failed.",
          source: "displayMedia",
        });
      }
    } finally {
      setTimeout(() => URL.revokeObjectURL(objectUrl), 60000);
    }
  }

  async function recordWithDisplayMedia(frameRate) {
    if (!navigator.mediaDevices?.getDisplayMedia || typeof MediaRecorder === "undefined") {
      throw new Error("This browser does not support display-media recording.");
    }
    let stream = null;
    let stopTimer = null;
    localRecording = true;
    renderState({ status: "starting", source: "displayMedia" });
    try {
      stream = await navigator.mediaDevices.getDisplayMedia({
        video: { frameRate: { ideal: frameRate, max: frameRate } },
        audio: false,
        preferCurrentTab: true,
      });
      await waitForCapturedFrame(stream);
      const format = recordingFormat();
      const recorder = format.mimeType
        ? new MediaRecorder(stream, { mimeType: format.mimeType })
        : new MediaRecorder(stream);
      const chunks = [];
      const stopped = new Promise((resolve, reject) => {
        recorder.addEventListener("dataavailable", (event) => {
          if (event.data.size) chunks.push(event.data);
        });
        recorder.addEventListener("stop", resolve, { once: true });
        recorder.addEventListener(
          "error",
          (event) => reject(event.error || new Error("Recording failed.")),
          { once: true },
        );
      });
      const stopRecorder = () => {
        if (recorder.state !== "inactive") recorder.stop();
      };
      localStop = stopRecorder;
      stream.getVideoTracks()[0]?.addEventListener("ended", stopRecorder, {
        once: true,
      });
      recorder.start();
      const startedAt = Date.now();
      renderState({ status: "recording", startedAt, source: "displayMedia" });
      stopTimer = setTimeout(stopRecorder, MAX_RECORDING_MS);
      await stopped;
      if (!chunks.length) throw new Error("The recorder did not produce any video data.");
      const mimeType = recorder.mimeType || format.mimeType || "video/webm";
      const extension = mimeType.includes("mp4") ? "mp4" : format.extension;
      const filename = recordingFilename(extension);
      await saveFallbackRecording(
        new Blob(chunks, { type: mimeType }),
        filename,
        frameRate,
      );
    } catch (error) {
      if (error.name === "NotAllowedError" || error.name === "AbortError") {
        renderState({
          status: "error",
          error: "Recording was canceled.",
          source: "displayMedia",
        });
      } else {
        throw error;
      }
    } finally {
      clearTimeout(stopTimer);
      clearCountdown();
      localStop = null;
      localRecording = false;
      stream?.getTracks().forEach((track) => track.stop());
      elements.record.disabled = false;
      elements.stop.hidden = true;
    }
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
      if (response?.fallbackAllowed) {
        elements.status.textContent =
          "Direct tab capture is unavailable. Choose the preview in the capture dialog.";
        await recordWithDisplayMedia(frameRate);
        return;
      }
      throw new Error(response?.error || "Recording could not be started.");
    } catch (error) {
      renderState({ status: "error", error: error.message || "Recording failed." });
    } finally {
      if (!localRecording) elements.record.disabled = false;
    }
  });

  elements.stop.addEventListener("click", async () => {
    if (localStop) {
      localStop();
      return;
    }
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
    if (!isColorTweakerMessage(message, MESSAGE_TYPES.RECORDING_STATE)) return;
    if (!localRecording) renderState(message.state);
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

  chrome.runtime
    .sendMessage(createMessage(MESSAGE_TYPES.RECORDING_GET_STATE))
    .then((response) => {
      if (response?.ok) renderState(response.state);
    })
    .catch(() => renderState());
}
