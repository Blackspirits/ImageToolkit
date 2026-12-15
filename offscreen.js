// ============================================================
// ImageToolkit – Offscreen Engine
// Canvas-based conversion · Resize · Crop · Clipboard fallback
// Requires lib/core.js, lib/handoff.js, lib/history.js, lib/gif.js, lib/webm.js and lib/recording.js.
// ============================================================

'use strict';

// Only this extension's service worker drives this document.
const EXTENSION_ORIGIN = chrome.runtime.getURL('');
const SERVICE_WORKER_URL = chrome.runtime.getURL('background.js');

const OFFSCREEN_HANDLERS = {
  'offscreen-process': (message) => handleProcess(message),
  'offscreen-analyze': (message) => handleAnalyze(message),
  'offscreen-copy': (message) => handleCopy(message).then(() => ({ copied: true })),
  'offscreen-copy-text': (message) => handleCopyText(message).then(() => ({ copied: true })),
  'offscreen-crop': (message) => handleCrop(message).then((dataUrl) => ({ dataUrl })),
  'offscreen-object-url': (message) => objectUrlFromHandoff(message.key),
  'image-size': async (message) => { const img = await loadImage(message.dataUrl); return { width: img.naturalWidth, height: img.naturalHeight }; },
  'fullpage-begin': async (message) => fullPageBegin(message),
  'fullpage-draw': (message) => fullPageDraw(message),
  'fullpage-end': (message) => fullPageEnd(message),
  'history-save': (message) => historySave(message),
  'record-start': (message) => recordStart(message),
  'record-frame': (message) => recordFrame(message),
  'record-stop': (message) => recordStop(message),
  'fullpage-cancel': async (message) => { dropFullPage(message.session); return { success: true }; },
  'offscreen-revoke': async (message) => { revokeObjectUrl(message.url); return { success: true }; },
};

// Each request is answered on its own message channel (sendResponse), so an answer can never
// be matched to another request, not even one made after the service worker restarted.
chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
  if (!ITK.isExtensionSender(sender, chrome.runtime.id, EXTENSION_ORIGIN) || sender.url !== SERVICE_WORKER_URL) return false;
  const handler = Object.prototype.hasOwnProperty.call(OFFSCREEN_HANDLERS, message?.action) ? OFFSCREEN_HANDLERS[message.action] : null;
  if (!handler) return false;

  Promise.resolve()
    .then(() => handler(message))
    .then((result) => sendResponse(result ?? { success: true }))
    .catch((err) => sendResponse({ error: err?.message || 'Processing failed' }));
  return true;
});

// ---------- Main Processing Pipeline ----------
async function handleProcess(message) {
  const { imageDataUrl, instructions = {} } = message;
  const img = await loadImage(imageDataUrl);
  const naturalWidth = img.naturalWidth || 0;
  const naturalHeight = img.naturalHeight || 0;
  if (!naturalWidth || !naturalHeight) throw new Error('Image has no intrinsic size');

  const hasAlpha = detectAlpha(img);
  const dims = ITK.calculateDimensions(naturalWidth, naturalHeight, instructions);
  ITK.checkOutputSize(dims.outWidth, dims.outHeight);

  const canvas = document.createElement('canvas');
  canvas.width = dims.outWidth;
  canvas.height = dims.outHeight;
  const ctx = canvas.getContext('2d');
  ctx.imageSmoothingEnabled = true;
  ctx.imageSmoothingQuality = 'high';

  const format = instructions.format || 'png';
  const isJpeg = format === 'jpeg' || format === 'jpg';
  // JPEG has no alpha channel: paint the background instead of letting it turn black.
  if (isJpeg) {
    ctx.fillStyle = instructions.jpgBackground || '#FFFFFF';
    ctx.fillRect(0, 0, canvas.width, canvas.height);
  }

  if (instructions.fitMode && instructions.cropWidth) {
    const box = ITK.letterboxRect(naturalWidth, naturalHeight, dims.outWidth, dims.outHeight);
    ctx.drawImage(img, box.x, box.y, box.w, box.h);
  } else {
    ctx.drawImage(img, dims.sx, dims.sy, dims.sw, dims.sh, 0, 0, dims.outWidth, dims.outHeight);
  }

  const quality = format === 'png' ? undefined : (instructions.quality || 0.85);
  let blob = await canvasToBlob(canvas, ITK.outputMime(format), quality);

  // Chrome cannot encode AVIF from a canvas and silently returns PNG instead.
  // Fall back to WebP (closest in size/quality) and report the real format.
  if (format === 'avif' && blob.type !== 'image/avif') {
    blob = await canvasToBlob(canvas, 'image/webp', quality);
  }

  // The result travels back as base64 in one message; refuse what cannot fit.
  if (blob.size > ITK.MAX_IMAGE_BYTES) {
    throw new Error(`Encoded image too large (${ITK.formatBytes(blob.size)})`);
  }

  return {
    dataUrl: await blobToDataUrl(blob),
    newSize: blob.size,
    width: dims.outWidth,
    height: dims.outHeight,
    format: ITK.formatFromMime(blob.type) || format,
    hasAlpha,
  };
}

// ---------- Format Advisor ----------
// Decodes once and encodes the same pixels in every requested format; only sizes go back.
async function handleAnalyze(message) {
  const img = await loadImage(message.imageDataUrl);
  const width = img.naturalWidth || 0, height = img.naturalHeight || 0;
  if (!width || !height) throw new Error('Image has no intrinsic size');
  ITK.checkOutputSize(width, height);

  const canvas = document.createElement('canvas');
  canvas.width = width;
  canvas.height = height;
  const ctx = canvas.getContext('2d');
  const quality = message.quality || 0.85;
  const results = [];
  for (const format of message.formats || []) {
    ctx.clearRect(0, 0, width, height);
    if (format === 'jpeg') {
      ctx.fillStyle = '#FFFFFF';
      ctx.fillRect(0, 0, width, height);
    }
    ctx.drawImage(img, 0, 0);
    const blob = await canvasToBlob(canvas, ITK.outputMime(format), format === 'png' ? undefined : quality);
    results.push({ format: ITK.formatFromMime(blob.type) || format, size: blob.size });
  }
  return { results, hasAlpha: detectAlpha(img), width, height };
}

// ---------- Clipboard fallback ----------
// Only used when the page cannot be scripted; the offscreen document has no focus,
// so this can fail and the caller reports the error.
async function handleCopy(message) {
  const blob = await dataUrlToBlob(message.imageDataUrl);
  const pngBlob = blob.type === 'image/png' ? blob : await convertBlobToPng(blob);
  if (self.ClipboardItem && navigator.clipboard?.write) {
    await navigator.clipboard.write([new ClipboardItem({ 'image/png': pngBlob })]);
    return;
  }
  throw new Error('Clipboard API unavailable');
}

async function handleCopyText(message) {
  const text = String(message.text || '');
  try {
    await navigator.clipboard.writeText(text);
    return;
  } catch {}

  // execCommand works without focus in an offscreen document with the CLIPBOARD reason.
  const ta = document.createElement('textarea');
  ta.value = text;
  document.body.appendChild(ta);
  ta.select();
  const ok = document.execCommand('copy');
  ta.remove();
  if (!ok) throw new Error('Clipboard write failed');
}

// ---------- Helpers ----------
function makeCanvas(width, height) {
  const canvas = document.createElement('canvas');
  canvas.width = width;
  canvas.height = height;
  return canvas;
}

function detectAlpha(img) {
  try {
    return ITK.hasTransparency(img, img.naturalWidth, img.naturalHeight, makeCanvas);
  } catch {
    return false;
  }
}

function loadImage(dataUrl) {
  return new Promise((resolve, reject) => {
    const img = new Image();
    img.onload = () => resolve(img);
    img.onerror = () => reject(new Error('Failed to decode image'));
    img.src = dataUrl;
  });
}

function canvasToBlob(canvas, mimeType, quality) {
  return new Promise((resolve, reject) => {
    canvas.toBlob((blob) => (blob ? resolve(blob) : reject(new Error('Canvas toBlob failed'))), mimeType, quality);
  });
}

function blobToDataUrl(blob) {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(reader.result);
    reader.onerror = () => reject(new Error('Failed to read blob'));
    reader.readAsDataURL(blob);
  });
}

async function dataUrlToBlob(dataUrl) {
  const res = await fetch(dataUrl);
  return res.blob();
}

async function convertBlobToPng(blob) {
  const img = await loadImage(await blobToDataUrl(blob));
  const canvas = document.createElement('canvas');
  canvas.width = img.naturalWidth;
  canvas.height = img.naturalHeight;
  canvas.getContext('2d').drawImage(img, 0, 0);
  return canvasToBlob(canvas, 'image/png');
}

// ---------- Full-page capture ----------
// Slices are drawn as they arrive, so no message ever carries more than one screen. A page
// taller than one image may be (`partHeight`) is split into parts at full resolution, each
// finished as a PNG as soon as the next one starts, so only one part is held as pixels at a time.
// The finished image (or list of parts) goes straight to the handoff store for the viewer.
const fullPages = new Map();

// A capture whose service worker stopped midway is never finished: each session frees its own
// pixels after five minutes without a slice, and at most two exist at once.
const FULLPAGE_IDLE_MS = 5 * 60 * 1000;
const FULLPAGE_MAX_SESSIONS = 2;
const FULLPAGE_MAX_PART = 16384;

function dropFullPage(session) {
  const entry = fullPages.get(session);
  if (!entry) return;
  clearTimeout(entry.timer);
  if (entry.current) entry.current.canvas.width = entry.current.canvas.height = 0;
  fullPages.delete(session);
}

function touchFullPage(session) {
  const entry = fullPages.get(session);
  if (!entry) return null;
  clearTimeout(entry.timer);
  entry.timer = setTimeout(() => dropFullPage(session), FULLPAGE_IDLE_MS);
  return entry;
}

function fullPageBegin({ width, height, partHeight = height }) {
  partHeight = Math.min(Math.round(partHeight), FULLPAGE_MAX_PART);
  if (!(width >= 1 && height >= 1 && partHeight >= 1) || width > 16384 || width * partHeight > ITK.MAX_AREA) throw new Error('Invalid capture size');
  // Oldest first (a Map keeps insertion order).
  while (fullPages.size >= FULLPAGE_MAX_SESSIONS) dropFullPage(fullPages.keys().next().value);
  const session = crypto.randomUUID();
  fullPages.set(session, { width, height, partHeight, parts: [], current: null, timer: null });
  touchFullPage(session);
  return { session };
}

// The part's PNG, trimmed to `rows` when the capture ended inside it.
async function finishPart(entry, rows = entry.current.canvas.height) {
  let canvas = entry.current.canvas;
  entry.current = null;
  if (rows < 1) { canvas.width = canvas.height = 0; return; }
  if (rows < canvas.height) {
    const trimmed = document.createElement('canvas');
    trimmed.width = canvas.width;
    trimmed.height = rows;
    trimmed.getContext('2d').drawImage(canvas, 0, 0);
    canvas.width = canvas.height = 0;
    canvas = trimmed;
  }
  entry.parts.push(await canvasToBlob(canvas, 'image/png'));
  canvas.width = canvas.height = 0; // free the pixels now
}

async function partCanvas(entry, index) {
  if (entry.current?.index === index) return entry.current.canvas;
  if (entry.current) await finishPart(entry);
  const canvas = document.createElement('canvas');
  canvas.width = entry.width;
  canvas.height = Math.min(entry.partHeight, entry.height - index * entry.partHeight);
  entry.current = { index, canvas };
  return canvas;
}

// `crop`: the rows and columns of this screenshot that belong to the image; `y`: where they go
// in the whole image (across parts).
async function fullPageDraw({ session, dataUrl, crop, y, scale = 1 }) {
  const entry = touchFullPage(session);
  if (!entry) throw new Error('Capture expired');
  const img = await loadImage(dataUrl);
  const x0 = Math.max(0, Math.round(crop.x) || 0), y0 = Math.max(0, Math.round(crop.y) || 0);
  const w = Math.min(crop.width, img.naturalWidth - x0), h = Math.min(crop.height, img.naturalHeight - y0);
  // A slice that lies outside the screenshot is an error, never an empty success.
  if (!(w >= 1 && h >= 1)) throw new Error('Capture area is outside the screenshot');
  const dw = Math.round(w * scale), dh = Math.round(h * scale);
  const first = Math.floor(y / entry.partHeight), last = Math.floor((Math.min(y + dh, entry.height) - 1) / entry.partHeight);
  for (let index = first; index <= last; index++) {
    // Parts already finished keep what they have (a slice joined a pixel higher overlaps them).
    if (entry.current && index < entry.current.index) continue;
    if (!entry.current && index < entry.parts.length) continue;
    const canvas = await partCanvas(entry, index);
    canvas.getContext('2d').drawImage(img, x0, y0, w, h, 0, y - index * entry.partHeight, dw, dh);
  }
  return { success: true };
}

// `height`: how much of the image was really filled (a capture that stopped early is trimmed,
// so the image never ends in an empty band). One part is stored as a Blob, several as a list.
async function fullPageEnd({ session, height }) {
  const entry = fullPages.get(session);
  if (!entry) throw new Error('Capture expired');
  clearTimeout(entry.timer);
  fullPages.delete(session);
  const used = Math.min(entry.height, Math.round(Number(height)) || entry.height);
  if (entry.current) await finishPart(entry, used - entry.current.index * entry.partHeight);
  if (!entry.parts.length) throw new Error('Nothing was captured');
  const value = entry.parts.length === 1 ? entry.parts[0] : entry.parts;
  return { key: await ITK.handoff.put(value, { maxAge: ITK.handoff.EDITOR_MAX_AGE_MS }), parts: entry.parts.length };
}

// ---------- Capture history ----------
// A copy of the capture a viewer tab was opened with (its handoff entry), with a small preview
// of its top, kept in the history store.
const THUMB_WIDTH = 240, THUMB_MAX_HEIGHT = 180;
async function historySave({ key, site = '', title = '' }) {
  const value = await ITK.handoff.get(key);
  if (!value) throw new Error('Capture not found');
  const meta = await ITK.handoff.getMeta(key).catch(() => null);
  const list = Array.isArray(value) ? value : [value];
  const parts = await Promise.all(list.map(async (item) => (item instanceof Blob ? item : (await fetch(item)).blob())));
  // A video has no picture to decode here: its first frame was kept as a poster.
  const video = meta?.video && meta.poster instanceof Blob ? meta.video : null;
  const first = await createImageBitmap(video ? meta.poster : parts[0]);
  const width = video ? video.width : first.width;
  const sizes = Array.isArray(meta?.sizes) && meta.sizes.length === parts.length ? meta.sizes : null;
  let height = video ? video.height : first.height;
  if (parts.length > 1) {
    height = 0;
    for (let i = 0; i < parts.length; i++) {
      if (sizes) { height += sizes[i][1]; continue; }
      const bitmap = i ? await createImageBitmap(parts[i]) : first;
      height += bitmap.height;
      if (i) bitmap.close();
    }
  }
  // The top of the capture, at most 4:3 tall.
  const scale = Math.min(1, THUMB_WIDTH / first.width);
  const w = Math.max(1, Math.round(first.width * scale));
  const h = Math.max(1, Math.min(THUMB_MAX_HEIGHT, Math.round(first.height * scale)));
  const canvas = new OffscreenCanvas(w, h);
  const ctx = canvas.getContext('2d');
  ctx.fillStyle = '#fff';
  ctx.fillRect(0, 0, w, h);
  ctx.drawImage(first, 0, 0, first.width, h / scale, 0, 0, w, h);
  first.close();
  const thumb = await canvas.convertToBlob({ type: 'image/jpeg', quality: 0.8 });
  const id = await ITK.history.add({
    site: String(site).slice(0, 253), title: String(title).slice(0, 200), width, height,
    size: parts.reduce((sum, blob) => sum + blob.size, 0), parts, thumb, meta: meta || null,
  });
  return { id };
}

// ---------- Large downloads ----------
// Serves a file a page parked in the handoff store as a blob: URL owned by this document, which
// lives on after that page closes. Released when the download ends, or after 30 minutes at most.
const OBJECT_URL_MAX_AGE_MS = 30 * 60 * 1000;
const objectUrls = new Map(); // url → safety timer

async function objectUrlFromHandoff(key) {
  const blob = await ITK.handoff.get(key);
  await ITK.handoff.remove(key).catch(() => {});
  if (!(blob instanceof Blob)) throw new Error('Download source not found');
  const url = URL.createObjectURL(blob);
  objectUrls.set(url, setTimeout(() => revokeObjectUrl(url), OBJECT_URL_MAX_AGE_MS));
  return { url };
}

function revokeObjectUrl(url) {
  if (!objectUrls.has(url)) return;
  clearTimeout(objectUrls.get(url));
  objectUrls.delete(url);
  URL.revokeObjectURL(url);
}

// ---------- Screenshot Crop ----------
async function handleCrop(message) {
  const { dataUrl, rect } = message;
  const img = await loadImage(dataUrl);
  const x = Math.round(rect.x), y = Math.round(rect.y);
  if (!(x >= 0 && y >= 0 && x < img.naturalWidth && y < img.naturalHeight)) throw new Error('Selection outside the captured area');
  // Clamp the far edges to the captured bitmap (zoom/DPR rounding can overshoot by a pixel).
  const width = Math.min(img.naturalWidth - x, Math.round(rect.width));
  const height = Math.min(img.naturalHeight - y, Math.round(rect.height));
  if (!(width >= 1 && height >= 1)) throw new Error('Empty selection');

  const canvas = document.createElement('canvas');
  canvas.width = width;
  canvas.height = height;
  canvas.getContext('2d').drawImage(img, x, y, width, height, 0, 0, width, height);
  return canvas.toDataURL('image/png');
}

// ---------- Recording the tab (animated GIF or WebM video) ----------
// The tab's video (tab capture) is sampled a few times a second, scaled down and encoded as it
// comes, so only the file itself grows: into a GIF, or with WebCodecs (VP9, else VP8) into a
// WebM video. Without tab capture (no permission for that tab), the service worker sends
// screenshots instead (record-frame). An area of the tab can be recorded instead of all of it
// (crop: fractions of the tab). Every second the service worker hears how it goes
// (record-tick): it keeps the time limit and the toolbar badge.
const RECORD_MAX_BYTES = { gif: 80 * 1024 * 1024, webm: 400 * 1024 * 1024 };
let recorder = null;

// Fractions of the frame, kept inside it; null for the whole frame.
function cleanCrop(crop) {
  if (!crop) return null;
  const n = (v) => Math.min(1, Math.max(0, Number(v) || 0));
  const x = n(crop.x), y = n(crop.y);
  const width = Math.min(1 - x, n(crop.width)), height = Math.min(1 - y, n(crop.height));
  return width > 0 && height > 0 ? { x, y, width, height } : null;
}

async function recordStart({ streamId = null, format = 'gif', maxWidth = 960, maxHeight = 960, fps = 10, crop = null, tabWidth = 0, tabHeight = 0 }) {
  if (recorder) recordDiscard(recorder);
  const rec = {
    format: format === 'webm' ? 'webm' : 'gif',
    gif: null, video: null, ctx: null, width: 0, height: 0, frames: 0, lastAt: -Infinity, startAt: 0,
    interval: 1000 / Math.max(1, Math.min(30, fps)), fps, maxWidth, maxHeight, crop: cleanCrop(crop),
    stream: null, reader: null, ticker: null, ended: '', stopped: false, poster: null,
  };
  if (rec.format === 'webm') {
    rec.codec = await ITK.recording.pickCodec(Math.min(maxWidth, 1920), Math.min(maxHeight, 1080), fps);
    if (!rec.codec) throw new Error('This browser cannot encode video');
  }
  if (streamId) {
    // At the tab's own size (device pixels), so an area is cut from the sharpest picture.
    const size = tabWidth > 0 && tabHeight > 0 ? { maxWidth: Math.round(tabWidth), maxHeight: Math.round(tabHeight) } : {};
    rec.stream = await navigator.mediaDevices.getUserMedia({
      audio: false,
      video: { mandatory: { chromeMediaSource: 'tab', chromeMediaSourceId: streamId, maxFrameRate: Math.ceil(fps), ...size } },
    });
    const [track] = rec.stream.getVideoTracks();
    // The tab closed, or its capture was taken over: the recording ends here.
    track.addEventListener('ended', () => { rec.ended ||= 'ended'; recordTick(rec); });
    rec.reader = new MediaStreamTrackProcessor({ track, maxBufferSize: 2 }).readable.getReader();
  }
  recorder = rec;
  if (rec.reader) readTabFrames(rec);
  rec.ticker = setInterval(() => recordTick(rec), 1000);
  return { success: true, codec: rec.codec || 'gif' };
}

async function readTabFrames(rec) {
  while (!rec.stopped) {
    let result;
    try { result = await rec.reader.read(); } catch { break; }
    if (result.done) break;
    const frame = result.value;
    try {
      const at = Date.now();
      if (!rec.stopped && at - rec.lastAt >= rec.interval * 0.9) recordDraw(rec, frame, frame.displayWidth, frame.displayHeight, at);
    } catch (err) {
      rec.ended ||= err.message || 'error';
    } finally {
      frame.close();
    }
  }
}

async function recordFrame({ dataUrl, at }) {
  const rec = recorder;
  if (!rec) return { error: 'notRecording' };
  const bitmap = await createImageBitmap(await (await fetch(dataUrl)).blob());
  try {
    if (!rec.stopped) recordDraw(rec, bitmap, bitmap.width, bitmap.height, Number(at) || Date.now());
  } finally {
    bitmap.close();
  }
  return { success: true, frames: rec.frames };
}

// The first frame sets the size. The whole tab: a later frame of another size (the window was
// resized) is fitted in, centred. An area: it stays on the same pixels of the page, where its
// outline is, whatever the window's new size (what falls outside the window is left black).
function recordDraw(rec, source, sourceWidth, sourceHeight, at) {
  if (!(sourceWidth > 0 && sourceHeight > 0) || rec.ended) return;
  let sx = 0, sy = 0, sw = sourceWidth, sh = sourceHeight;
  if (rec.crop) {
    const c = rec.crop;
    rec.cropPx ||= { x: c.x * sourceWidth, y: c.y * sourceHeight, width: Math.max(1, c.width * sourceWidth), height: Math.max(1, c.height * sourceHeight) };
    ({ x: sx, y: sy, width: sw, height: sh } = rec.cropPx);
  }
  if (!rec.ctx) recordSetup(rec, sw, sh, at);
  // The video encoder fell behind (a slow computer): this frame is skipped, the last one stays.
  if (rec.video && rec.video.encoder.encodeQueueSize > 6) return;
  const { ctx, width, height } = rec;
  ctx.fillStyle = '#000';
  ctx.fillRect(0, 0, width, height);
  if (rec.crop) {
    const scale = width / sw;
    const vw = Math.min(sw, sourceWidth - sx), vh = Math.min(sh, sourceHeight - sy);
    if (vw > 0 && vh > 0) ctx.drawImage(source, sx, sy, vw, vh, 0, 0, vw * scale, vh * scale);
  } else {
    const scale = Math.min(width / sw, height / sh);
    const w = sw * scale, h = sh * scale;
    ctx.drawImage(source, sx, sy, sw, sh, (width - w) / 2, (height - h) / 2, w, h);
  }
  if (rec.gif) {
    if (rec.gif.addFrame(ctx.getImageData(0, 0, width, height).data, at)) rec.frames++;
    if (rec.gif.out.length > RECORD_MAX_BYTES.gif) { rec.ended = 'size'; recordTick(rec); }
  } else if (recordEncode(rec, at)) {
    rec.frames++;
  }
  if (!rec.poster) rec.poster = ctx.canvas.convertToBlob({ type: 'image/jpeg', quality: 0.85 }).catch(() => null);
  rec.lastAt = at;
}

function recordSetup(rec, sw, sh, at) {
  const scale = Math.min(1, rec.maxWidth / sw, rec.maxHeight / sh);
  let width = Math.max(1, Math.round(sw * scale)), height = Math.max(1, Math.round(sh * scale));
  if (rec.format === 'webm') { width = ITK.recording.even(width); height = ITK.recording.even(height); }
  rec.width = width;
  rec.height = height;
  rec.startAt = at;
  rec.ctx = new OffscreenCanvas(width, height).getContext('2d', { alpha: false, willReadFrequently: rec.format === 'gif' });
  rec.ctx.imageSmoothingQuality = 'high';
  if (rec.format === 'gif') {
    rec.gif = new ITK.gif.GifEncoder(width, height);
    return;
  }
  const out = ITK.recording.collector((bytes) => {
    if (bytes > RECORD_MAX_BYTES.webm && !rec.ended) { rec.ended = 'size'; recordTick(rec); }
  });
  const encoder = new VideoEncoder({
    output: (chunk) => out.output(chunk),
    error: (err) => { rec.ended ||= err.message || 'error'; recordTick(rec); },
  });
  encoder.configure(ITK.recording.videoConfig(rec.codec, width, height, rec.fps));
  rec.video = { encoder, out, lastKey: -Infinity, lastTime: -1 };
}

// Into the video, at its time since the first frame; a key frame every two seconds, so a cut
// or a seek never has far to go.
function recordEncode(rec, at) {
  const video = rec.video;
  const time = Math.max(0, at - rec.startAt);
  if (time <= video.lastTime || video.encoder.state !== 'configured') return false;
  const key = time - video.lastKey >= ITK.recording.KEY_FRAME_MS;
  if (key) video.lastKey = time;
  const frame = new VideoFrame(rec.ctx.canvas, { timestamp: Math.round(time * 1000) });
  try {
    video.encoder.encode(frame, { keyFrame: key });
  } finally {
    frame.close();
  }
  video.lastTime = time;
  return true;
}

function recordTick(rec) {
  if (recorder !== rec) return;
  chrome.runtime.sendMessage({ action: 'recordTick', frames: rec.frames, ended: rec.ended }).catch(() => {});
}

function recordDrop(rec) {
  rec.stopped = true;
  clearInterval(rec.ticker);
  rec.reader?.cancel().catch(() => {});
  rec.stream?.getTracks().forEach((track) => track.stop());
  if (recorder === rec) recorder = null;
}

function recordDiscard(rec) {
  recordDrop(rec);
  if (rec.video?.encoder.state !== 'closed') rec.video?.encoder.close();
  rec.video = rec.gif = null;
}

// The recording goes into the handoff store, for the viewer. discard: nothing is kept.
async function recordStop({ discard = false } = {}) {
  const rec = recorder;
  if (!rec) return { error: 'notRecording' };
  recordDrop(rec);
  if (discard || !rec.frames) {
    recordDiscard(rec);
    return { frames: 0 };
  }
  const endAt = Date.now();
  let blob, meta, frames, duration;
  if (rec.gif) {
    const result = rec.gif.finish(endAt);
    rec.gif = null;
    ({ frames, duration } = result);
    blob = new Blob([result.bytes], { type: 'image/gif' });
    meta = { animation: { frames, duration } };
  } else {
    const { encoder, out } = rec.video;
    // The last picture lasts until the recording stopped.
    if (endAt - rec.lastAt > 50) recordEncode(rec, endAt);
    await encoder.flush();
    encoder.close();
    rec.video = null;
    frames = rec.frames;
    duration = endAt - rec.startAt;
    const bytes = ITK.webm.write({ codec: rec.codec, width: rec.width, height: rec.height, frames: out.frames, duration });
    blob = new Blob([bytes], { type: 'video/webm' });
    meta = { video: { frames, duration, codec: rec.codec, width: rec.width, height: rec.height }, poster: await rec.poster };
  }
  const key = await ITK.handoff.put(blob, { maxAge: ITK.handoff.EDITOR_MAX_AGE_MS });
  await ITK.handoff.setMeta(key, meta).catch(() => {});
  return { key, width: rec.width, height: rec.height, frames, duration, size: blob.size, format: rec.format };
}
