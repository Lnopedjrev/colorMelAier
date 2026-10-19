import {
  MESSAGE_TYPES,
  createMessage,
  isColorTweakerMessage,
} from "../shared/messages.js";

const MAX_RECORDING_MS = 5000;
const SCORE_TIMEOUT_MS = 30000;
const MIN_FRAME_RATE = 1;
const MAX_FRAME_RATE = 60;
let activeRecording = null;

function delay(milliseconds) {
  return new Promise((resolve) => setTimeout(resolve, milliseconds));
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

function send(type, payload = {}) {
  return chrome.runtime.sendMessage(createMessage(type, payload));
}

function stopActiveRecording() {
  const recorder = activeRecording?.recorder;
  if (recorder && recorder.state !== "inactive") recorder.stop();
}

async function finishRecording(recording) {
  clearTimeout(recording.stopTimer);
  recording.stream.getTracks().forEach((track) => track.stop());
  try {
    if (!recording.chunks.length) {
      throw new Error("The recorder did not produce any video data.");
    }
    const mimeType =
      recording.recorder.mimeType || recording.format.mimeType || "video/webm";
    const extension = mimeType.includes("mp4") ? "mp4" : recording.format.extension;
    const blob = new Blob(recording.chunks, { type: mimeType });
    const filename = recordingFilename(extension);
    const objectUrl = URL.createObjectURL(blob);
    setTimeout(() => URL.revokeObjectURL(objectUrl), 60000);

    const download = await send(MESSAGE_TYPES.OFFSCREEN_RECORDING_CAPTURED, {
      recordingId: recording.id,
      objectUrl,
      filename,
      frameRate: recording.frameRate,
      scoring: Boolean(recording.endpoint),
    });
    if (!download?.ok) {
      throw new Error(download?.error || "The recording could not be downloaded.");
    }

    if (recording.endpoint) {
      try {
        const score = await requestVideoScore(
          recording.endpoint,
          blob,
          filename,
          recording.frameRate,
        );
        await send(MESSAGE_TYPES.OFFSCREEN_RECORDING_SCORE, {
          recordingId: recording.id,
          score,
        });
      } catch (error) {
        await send(MESSAGE_TYPES.OFFSCREEN_RECORDING_SCORE, {
          recordingId: recording.id,
          error: error.message || "Scoring failed.",
        });
      }
    }
  } catch (error) {
    await send(MESSAGE_TYPES.OFFSCREEN_RECORDING_ERROR, {
      recordingId: recording.id,
      error: error.message || "Recording failed.",
    }).catch(() => {});
  } finally {
    if (activeRecording === recording) activeRecording = null;
  }
}

async function startRecording(message) {
  if (activeRecording) throw new Error("A recording is already in progress.");
  const frameRate = Math.min(
    MAX_FRAME_RATE,
    Math.max(MIN_FRAME_RATE, Math.round(Number(message.frameRate) || 30)),
  );
  let stream;
  try {
    stream = await navigator.mediaDevices.getUserMedia({
      audio: false,
      video: {
        mandatory: {
          chromeMediaSource: "tab",
          chromeMediaSourceId: message.streamId,
          maxFrameRate: frameRate,
        },
      },
    });
    await waitForCapturedFrame(stream);

    const format = recordingFormat();
    const recorder = format.mimeType
      ? new MediaRecorder(stream, { mimeType: format.mimeType })
      : new MediaRecorder(stream);
    const recording = {
      id: message.recordingId,
      endpoint: message.endpoint || "",
      frameRate,
      format,
      recorder,
      stream,
      chunks: [],
      stopTimer: null,
    };
    activeRecording = recording;

    recorder.addEventListener("dataavailable", (event) => {
      if (event.data.size) recording.chunks.push(event.data);
    });
    recorder.addEventListener("stop", () => finishRecording(recording), {
      once: true,
    });
    recorder.addEventListener(
      "error",
      (event) => {
        send(MESSAGE_TYPES.OFFSCREEN_RECORDING_ERROR, {
          recordingId: recording.id,
          error: event.error?.message || "MediaRecorder failed.",
        }).catch(() => {});
        stopActiveRecording();
      },
      { once: true },
    );
    stream.getVideoTracks()[0]?.addEventListener("ended", stopActiveRecording, {
      once: true,
    });

    recorder.start();
    recording.stopTimer = setTimeout(stopActiveRecording, MAX_RECORDING_MS);
    await send(MESSAGE_TYPES.OFFSCREEN_RECORDING_STARTED, {
      recordingId: recording.id,
      startedAt: Date.now(),
      frameRate,
    });
    return { ok: true };
  } catch (error) {
    stream?.getTracks().forEach((track) => track.stop());
    activeRecording = null;
    throw error;
  }
}

chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
  if (!isColorTweakerMessage(message) || sender.id !== chrome.runtime.id) return false;
  let task = null;
  if (message.type === MESSAGE_TYPES.OFFSCREEN_RECORDING_START) {
    task = startRecording(message);
  } else if (message.type === MESSAGE_TYPES.OFFSCREEN_RECORDING_STOP) {
    if (
      activeRecording &&
      (!message.recordingId || message.recordingId === activeRecording.id)
    ) {
      stopActiveRecording();
    }
    task = Promise.resolve({ ok: true });
  }
  if (!task) return false;
  task
    .then((response) => sendResponse(response))
    .catch((error) => sendResponse({ ok: false, error: error.message }));
  return true;
});
