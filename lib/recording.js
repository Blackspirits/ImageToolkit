// ============================================================
// ImageToolkit – Recordings: video settings, timeline and cutting
// A recording is an animated GIF or a WebM video. Cutting keeps the part between two times:
// the GIF's frames are decoded (ImageDecoder gives each one whole) and encoded again; the
// WebM's frames are decoded from the key frame before the start and encoded again, so the cut
// is exact to the frame. Everything stays in the browser.
// Requires lib/gif.js and lib/webm.js.
// ============================================================

(function (root) {
  'use strict';

  const ITK = (root.ITK = root.ITK || {});
  const KEY_FRAME_MS = 2000;
  // WebCodecs names; VP9 compresses screen content far better, VP8 is the fallback.
  const CODECS = [['vp9', 'vp09.00.10.08'], ['vp8', 'vp8']];
  const codecString = (name) => (CODECS.find(([n]) => n === name) || [])[1] || name;

  // VP8 and VP9 (4:2:0) need even sizes.
  const even = (n) => Math.max(2, Math.round(n / 2) * 2);

  // Enough for crisp text at the size recorded; screen content changes little between frames.
  function bitrate(width, height, fps) {
    return Math.round(Math.min(8e6, Math.max(8e5, width * height * Math.min(fps, 30) * 0.09)));
  }

  function videoConfig(codec, width, height, fps) {
    return {
      codec: codecString(codec), width, height, framerate: fps,
      bitrate: bitrate(width, height, fps), bitrateMode: 'variable', latencyMode: 'realtime',
    };
  }

  // The first codec this browser can encode at this size, or '' when none.
  async function pickCodec(width = 1280, height = 720, fps = 30) {
    if (typeof VideoEncoder === 'undefined') return '';
    for (const [name] of CODECS) {
      try {
        if ((await VideoEncoder.isConfigSupported(videoConfig(name, even(width), even(height), fps))).supported) return name;
      } catch { /* next */ }
    }
    return '';
  }

  // Collects what a VideoEncoder writes, as WebM frames.
  function collector(onBytes) {
    const frames = [];
    let bytes = 0;
    return {
      frames,
      get bytes() { return bytes; },
      output(chunk) {
        const data = new Uint8Array(chunk.byteLength);
        chunk.copyTo(data);
        frames.push({ data, time: chunk.timestamp / 1000, key: chunk.type === 'key' });
        bytes += data.length;
        onBytes?.(bytes);
      },
    };
  }

  // Waits while a codec has more queued than it can take, so memory stays bounded.
  async function drain(codec, size, max) {
    while (codec[size] > max && codec.state === 'configured') {
      await new Promise((resolve) => codec.addEventListener('dequeue', resolve, { once: true }));
    }
  }

  // ---------- Timeline ----------
  // { kind: 'gif' | 'webm', duration (ms), times: [ms of each frame] }
  async function timeline(blob) {
    if (blob.type === 'video/webm') {
      const file = ITK.webm.read(new Uint8Array(await blob.arrayBuffer()));
      return { kind: 'webm', duration: file.duration, times: file.frames.map((f) => f.time) };
    }
    const decoder = new ImageDecoder({ data: blob.stream(), type: 'image/gif' });
    try {
      await decoder.tracks.ready;
      await decoder.completed;
      const count = decoder.tracks.selectedTrack.frameCount;
      const times = [];
      let duration = 0;
      for (let i = 0; i < count; i++) {
        const { image } = await decoder.decode({ frameIndex: i });
        times.push(image.timestamp / 1000);
        duration = (image.timestamp + (image.duration || 100000)) / 1000;
        image.close();
      }
      return { kind: 'gif', duration, times };
    } finally {
      decoder.close();
    }
  }

  // ---------- Cutting ----------
  // Keeps [start, end) in ms. Returns { blob, frames, duration }.
  async function trim(blob, start, end, { onProgress } = {}) {
    start = Math.max(0, start);
    if (!(end > start)) throw new Error('Nothing to keep');
    return blob.type === 'video/webm' ? trimWebm(blob, start, end, onProgress) : trimGif(blob, start, end, onProgress);
  }

  async function trimGif(blob, start, end, onProgress) {
    const decoder = new ImageDecoder({ data: blob.stream(), type: 'image/gif' });
    try {
      await decoder.tracks.ready;
      await decoder.completed;
      const count = decoder.tracks.selectedTrack.frameCount;
      let encoder = null, ctx = null, last = null;
      for (let i = 0; i < count; i++) {
        const { image } = await decoder.decode({ frameIndex: i });
        try {
          const time = image.timestamp / 1000;
          const until = time + (image.duration || 100000) / 1000;
          // A frame shown when the cut starts counts from the start.
          if (until <= start) continue;
          if (time >= end) break;
          if (!encoder) {
            const width = image.displayWidth, height = image.displayHeight;
            ctx = new OffscreenCanvas(width, height).getContext('2d', { willReadFrequently: true });
            encoder = new ITK.gif.GifEncoder(width, height);
          }
          ctx.clearRect(0, 0, ctx.canvas.width, ctx.canvas.height);
          ctx.drawImage(image, 0, 0);
          encoder.addFrame(ctx.getImageData(0, 0, ctx.canvas.width, ctx.canvas.height).data, Math.max(0, time - start));
          last = time;
        } finally {
          image.close();
        }
        onProgress?.((i + 1) / count);
      }
      if (!encoder || last === null) throw new Error('Nothing to keep');
      const { bytes, frames, duration } = encoder.finish(end - start, 0);
      return { blob: new Blob([bytes], { type: 'image/gif' }), frames, duration };
    } finally {
      decoder.close();
    }
  }

  async function trimWebm(blob, start, end, onProgress) {
    const file = ITK.webm.read(new Uint8Array(await blob.arrayBuffer()));
    if (!file.frames.length) throw new Error('Nothing to keep');
    // Decoding starts at the last key frame at or before the start.
    let first = 0;
    file.frames.forEach((f, i) => { if (f.key && f.time <= start) first = i; });
    const { width, height } = file;
    const codec = file.codec;
    const out = collector();
    let failure = null;
    const encoder = new VideoEncoder({ output: (chunk) => out.output(chunk), error: (err) => { failure ||= err; } });
    const span = file.frames.length > 1 ? (file.frames[file.frames.length - 1].time - file.frames[0].time) / (file.frames.length - 1) : 100;
    encoder.configure(videoConfig(codec, width, height, Math.max(1, Math.min(30, Math.round(1000 / Math.max(1, span))))));
    let lastKey = -Infinity, kept = 0, previous = null;
    const emit = (frame, time) => {
      const key = time - lastKey >= KEY_FRAME_MS;
      if (key) lastKey = time;
      const copy = new VideoFrame(frame, { timestamp: Math.round(time * 1000) });
      encoder.encode(copy, { keyFrame: key });
      copy.close();
      kept++;
    };
    const decoder = new VideoDecoder({
      output: (frame) => {
        try {
          const time = frame.timestamp / 1000;
          if (time >= end || failure) return;
          if (time <= start) {
            // The picture on screen when the cut starts: kept for the start.
            previous?.close();
            previous = frame.clone();
            return;
          }
          if (previous) { emit(previous, 0); previous.close(); previous = null; }
          emit(frame, time - start);
        } finally {
          frame.close();
        }
      },
      error: (err) => { failure ||= err; },
    });
    decoder.configure({ codec: codecString(codec), codedWidth: width, codedHeight: height });
    const total = file.frames.length - first;
    for (let i = first; i < file.frames.length && !failure; i++) {
      const f = file.frames[i];
      if (f.time >= end) break;
      decoder.decode(new EncodedVideoChunk({ type: f.key ? 'key' : 'delta', timestamp: Math.round(f.time * 1000), data: f.data }));
      await drain(decoder, 'decodeQueueSize', 4);
      await drain(encoder, 'encodeQueueSize', 8);
      onProgress?.((i - first + 1) / total);
    }
    await decoder.flush().catch((err) => { failure ||= err; });
    if (previous) { emit(previous, 0); previous.close(); previous = null; }
    await encoder.flush().catch((err) => { failure ||= err; });
    decoder.close();
    encoder.close();
    if (failure) throw failure;
    if (!kept || !out.frames.length) throw new Error('Nothing to keep');
    const duration = Math.min(end, file.duration || end) - start;
    const bytes = ITK.webm.write({ codec, width, height, frames: out.frames, duration });
    return { blob: new Blob([bytes], { type: 'video/webm' }), frames: kept, duration };
  }

  ITK.recording = { KEY_FRAME_MS, even, videoConfig, pickCodec, collector, drain, timeline, trim };
})(typeof self !== 'undefined' ? self : globalThis);
