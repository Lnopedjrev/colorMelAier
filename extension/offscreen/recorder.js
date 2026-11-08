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
    { mimeType: "video/mp4;codecs=avc1.42E01E", extension: "mp4" },
    { mimeType: "video/mp4;codecs=avc1", extension: "mp4" },
    { mimeType: "video/mp4", extension: "mp4" },
  ];
  const format = formats.find(({ mimeType }) =>
    MediaRecorder.isTypeSupported?.(mimeType),
  );
  if (!format) {
    throw new Error("This Chrome version cannot encode MP4 recordings.");
  }
  return format;
}

function mp4BoxType(bytes, offset) {
  return String.fromCharCode(
    bytes[offset],
    bytes[offset + 1],
    bytes[offset + 2],
    bytes[offset + 3],
  );
}

function mp4Boxes(bytes, start = 0, end = bytes.length) {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const boxes = [];
  let offset = start;
  while (offset + 8 <= end) {
    let size = view.getUint32(offset, false);
    const type = mp4BoxType(bytes, offset + 4);
    let headerSize = 8;
    if (size === 1) {
      if (offset + 16 > end) break;
      const extendedSize = view.getBigUint64(offset + 8, false);
      if (extendedSize > BigInt(Number.MAX_SAFE_INTEGER)) break;
      size = Number(extendedSize);
      headerSize = 16;
    } else if (size === 0) {
      size = end - offset;
    }
    if (size < headerSize || offset + size > end) break;
    boxes.push({
      type,
      start: offset,
      dataStart: offset + headerSize,
      end: offset + size,
    });
    offset += size;
  }
  return boxes;
}

function mp4TimedHeader(bytes, box) {
  if (!box || box.dataStart + 20 > box.end) return null;
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const version = bytes[box.dataStart];
  const timescaleOffset = box.dataStart + (version === 1 ? 20 : 12);
  const durationOffset = box.dataStart + (version === 1 ? 24 : 16);
  const durationSize = version === 1 ? 8 : 4;
  if (durationOffset + durationSize > box.end) return null;
  const timescale = view.getUint32(timescaleOffset, false);
  return timescale ? { timescale, durationOffset, durationSize } : null;
}

function writeMp4Duration(bytes, offset, size, value) {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const duration = Math.max(1, Math.round(value));
  if (size === 8) {
    view.setBigUint64(offset, BigInt(duration), false);
  } else {
    view.setUint32(offset, Math.min(0xffffffff, duration), false);
  }
}

function patchTimedHeader(bytes, box, durationMs) {
  const header = mp4TimedHeader(bytes, box);
  if (!header) return null;
  writeMp4Duration(
    bytes,
    header.durationOffset,
    header.durationSize,
    durationMs * header.timescale / 1000,
  );
  return header.timescale;
}

function patchTrackHeader(bytes, box, movieTimescale, durationMs) {
  if (!box || !movieTimescale) return;
  const version = bytes[box.dataStart];
  const durationOffset = box.dataStart + (version === 1 ? 28 : 20);
  const durationSize = version === 1 ? 8 : 4;
  if (durationOffset + durationSize > box.end) return;
  writeMp4Duration(
    bytes,
    durationOffset,
    durationSize,
    durationMs * movieTimescale / 1000,
  );
}

function patchMovieExtendsHeader(bytes, box, movieTimescale, durationMs) {
  if (!box || !movieTimescale) return;
  const version = bytes[box.dataStart];
  const durationOffset = box.dataStart + 4;
  const durationSize = version === 1 ? 8 : 4;
  if (durationOffset + durationSize > box.end) return;
  writeMp4Duration(
    bytes,
    durationOffset,
    durationSize,
    durationMs * movieTimescale / 1000,
  );
}

async function withMp4Duration(blob, durationMs) {
  if (!blob.type.includes("mp4")) return blob;
  const bytes = new Uint8Array(await blob.arrayBuffer());
  const movie = mp4Boxes(bytes).find((box) => box.type === "moov");
  if (!movie) return blob;
  const movieChildren = mp4Boxes(bytes, movie.dataStart, movie.end);
  const movieTimescale = patchTimedHeader(
    bytes,
    movieChildren.find((box) => box.type === "mvhd"),
    durationMs,
  );
  for (const track of movieChildren.filter((box) => box.type === "trak")) {
    const trackChildren = mp4Boxes(bytes, track.dataStart, track.end);
    patchTrackHeader(
      bytes,
      trackChildren.find((box) => box.type === "tkhd"),
      movieTimescale,
      durationMs,
    );
    const media = trackChildren.find((box) => box.type === "mdia");
    if (media) {
      patchTimedHeader(
        bytes,
        mp4Boxes(bytes, media.dataStart, media.end).find(
          (box) => box.type === "mdhd",
        ),
        durationMs,
      );
    }
  }
  const movieExtends = movieChildren.find((box) => box.type === "mvex");
  if (movieExtends) {
    patchMovieExtendsHeader(
      bytes,
      mp4Boxes(bytes, movieExtends.dataStart, movieExtends.end).find(
        (box) => box.type === "mehd",
      ),
      movieTimescale,
      durationMs,
    );
  }
  return new Blob([bytes], { type: blob.type });
}

function recordingFilename(extension) {
  return `color-tweaker-${new Date()
    .toISOString()
    .replace(/[:.]/g, "-")}.${extension}`;
}

function recordingBitrate(width, height, frameRate) {
  const pixelsPerSecond = width * height * frameRate;
  return Math.round(
    Math.min(30000000, Math.max(6000000, pixelsPerSecond * 0.18)),
  );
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
  const recording = activeRecording;
  if (!recording) return;
  clearInterval(recording.frameTimer);
  recording.frameTimer = null;
  if (recording.recorder.state !== "inactive") {
    recording.stoppedAt ??= performance.now();
    if (recording.recorder.state === "recording") {
      recording.recorder.requestData();
    }
    recording.recorder.stop();
    return;
  }
  recording.stream.getTracks().forEach((track) => track.stop());
  activeRecording = null;
  send(MESSAGE_TYPES.OFFSCREEN_RECORDING_ERROR, {
    recordingId: recording.id,
    error: "Recording stopped before the first frame arrived.",
  }).catch(() => {});
}

async function finishRecording(recording) {
  clearTimeout(recording.stopTimer);
  recording.stream.getTracks().forEach((track) => track.stop());
  try {
    if (!recording.chunks.length) {
      throw new Error("The recorder did not produce any video data.");
    }
    const mimeType = recording.recorder.mimeType || recording.format.mimeType;
    const durationMs = Math.max(
      1,
      (recording.stoppedAt || performance.now()) - recording.startedAt,
    );
    const rawBlob = new Blob(recording.chunks, { type: mimeType });
    const blob = await withMp4Duration(rawBlob, durationMs);
    const extension = recording.format.extension;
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

function createRecording({
  id,
  endpoint,
  frameRate,
  stream,
  mode,
  canvas = null,
  context = null,
}) {
  const format = recordingFormat();
  const recorderOptions = {};
  if (format.mimeType) recorderOptions.mimeType = format.mimeType;
  if (canvas) {
    recorderOptions.videoBitsPerSecond = recordingBitrate(
      canvas.width,
      canvas.height,
      frameRate,
    );
  }
  const recorder = new MediaRecorder(stream, recorderOptions);
  const recording = {
    id,
    endpoint,
    frameRate,
    format,
    recorder,
    stream,
    mode,
    canvas,
    context,
    chunks: [],
    started: false,
    stopTimer: null,
    frameTimer: null,
    frameTrack: mode === "screencast" ? stream.getVideoTracks()[0] : null,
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
  if (mode === "tabCapture") {
    stream.getVideoTracks()[0]?.addEventListener("ended", stopActiveRecording, {
      once: true,
    });
  }
  return recording;
}

async function beginRecording(recording) {
  if (recording.started || activeRecording !== recording) return;
  recording.started = true;
  recording.startedAt = performance.now();
  recording.recorder.start(250);
  if (typeof recording.frameTrack?.requestFrame === "function") {
    recording.frameTrack.requestFrame();
    recording.frameTimer = setInterval(
      () => recording.frameTrack?.requestFrame?.(),
      1000 / recording.frameRate,
    );
  }
  recording.stopTimer = setTimeout(stopActiveRecording, MAX_RECORDING_MS);
  await send(MESSAGE_TYPES.OFFSCREEN_RECORDING_STARTED, {
    recordingId: recording.id,
    startedAt: Date.now(),
    frameRate: recording.frameRate,
  });
}

function selectedFrameRate(value) {
  return Math.min(
    MAX_FRAME_RATE,
    Math.max(MIN_FRAME_RATE, Math.round(Number(value) || 30)),
  );
}

async function startRecording(message) {
  if (activeRecording) throw new Error("A recording is already in progress.");
  const frameRate = selectedFrameRate(message.frameRate);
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
    const recording = createRecording({
      id: message.recordingId,
      endpoint: message.endpoint || "",
      frameRate,
      stream,
      mode: "tabCapture",
    });
    await beginRecording(recording);
    return { ok: true };
  } catch (error) {
    stream?.getTracks().forEach((track) => track.stop());
    activeRecording = null;
    throw error;
  }
}

function decodedImageBlob(encoded) {
  const binary = atob(encoded);
  const bytes = new Uint8Array(binary.length);
  for (let index = 0; index < binary.length; index += 1) {
    bytes[index] = binary.charCodeAt(index);
  }
  return new Blob([bytes], { type: "image/jpeg" });
}

function prepareScreencastRecording(message) {
  if (activeRecording) throw new Error("A recording is already in progress.");
  const frameRate = selectedFrameRate(message.frameRate);
  const width = Math.max(1, Math.min(8192, Math.round(Number(message.width) || 1280)));
  const height = Math.max(1, Math.min(8192, Math.round(Number(message.height) || 720)));
  const canvas = document.createElement("canvas");
  canvas.width = width;
  canvas.height = height;
  const context = canvas.getContext("2d", { alpha: false });
  if (!context) throw new Error("Unable to create the screencast canvas.");
  context.fillStyle = "#000";
  context.fillRect(0, 0, width, height);
  let stream = canvas.captureStream(0);
  if (typeof stream.getVideoTracks()[0]?.requestFrame !== "function") {
    stream.getTracks().forEach((track) => track.stop());
    stream = canvas.captureStream(frameRate);
  }
  createRecording({
    id: message.recordingId,
    endpoint: message.endpoint || "",
    frameRate,
    stream,
    mode: "screencast",
    canvas,
    context,
  });
  return { ok: true };
}

async function drawScreencastFrame(message) {
  const recording = activeRecording;
  if (
    !recording ||
    recording.mode !== "screencast" ||
    message.recordingId !== recording.id
  ) {
    return { ok: false, error: "This screencast is no longer active." };
  }
  const bitmap = await createImageBitmap(decodedImageBlob(message.data));
  try {
    recording.context.drawImage(
      bitmap,
      0,
      0,
      recording.canvas.width,
      recording.canvas.height,
    );
  } finally {
    bitmap.close();
  }
  await beginRecording(recording);
  recording.frameTrack?.requestFrame?.();
  return { ok: true };
}

chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
  if (!isColorTweakerMessage(message) || sender.id !== chrome.runtime.id) return false;
  let task = null;
  if (message.type === MESSAGE_TYPES.OFFSCREEN_RECORDING_START) {
    task = message.mode === "screencast"
      ? Promise.resolve(prepareScreencastRecording(message))
      : startRecording(message);
  } else if (message.type === MESSAGE_TYPES.OFFSCREEN_SCREENCAST_FRAME) {
    task = drawScreencastFrame(message);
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
