// ============================================================
// ImageToolkit – WebM writer and reader (recordings)
// Writes the video track that WebCodecs encodes (VP9 or VP8) into a WebM file with a duration
// and cues, so it plays and seeks anywhere; reads such a file back into its frames, so a
// recording can be cut. Only what these files need: one video track, SimpleBlocks, no lacing.
// ============================================================

(function (root) {
  'use strict';

  const ID = {
    EBML: 0x1A45DFA3, EBMLVersion: 0x4286, EBMLReadVersion: 0x42F7, EBMLMaxIDLength: 0x42F2,
    EBMLMaxSizeLength: 0x42F3, DocType: 0x4282, DocTypeVersion: 0x4287, DocTypeReadVersion: 0x4285,
    Segment: 0x18538067, SeekHead: 0x114D9B74, Seek: 0x4DBB, SeekID: 0x53AB, SeekPosition: 0x53AC,
    Info: 0x1549A966, TimestampScale: 0x2AD7B1, Duration: 0x4489, MuxingApp: 0x4D80, WritingApp: 0x5741,
    Tracks: 0x1654AE6B, TrackEntry: 0xAE, TrackNumber: 0xD7, TrackUID: 0x73C5, TrackType: 0x83,
    FlagLacing: 0x9C, CodecID: 0x86, Video: 0xE0, PixelWidth: 0xB0, PixelHeight: 0xBA,
    Cluster: 0x1F43B675, Timestamp: 0xE7, SimpleBlock: 0xA3, BlockGroup: 0xA0, Block: 0xA1,
    Cues: 0x1C53BB6B, CuePoint: 0xBB, CueTime: 0xB3, CueTrackPositions: 0xB7, CueTrack: 0xF7,
    CueClusterPosition: 0xF1,
  };
  const CODEC_IDS = { vp9: 'V_VP9', vp8: 'V_VP8', av1: 'V_AV1' };
  const CLUSTER_MAX_MS = 30000; // a block's time is 16 bits relative to its cluster

  // ---------- Writing ----------
  const encoder = new TextEncoder();

  function idBytes(id) {
    const out = [];
    for (let v = id; v > 0; v = Math.floor(v / 256)) out.unshift(v & 0xff);
    return out;
  }

  // EBML variable-size integer for an element's data size.
  function sizeBytes(size) {
    for (let length = 1; length <= 8; length++) {
      if (size < 2 ** (7 * length) - 1) {
        const out = new Array(length);
        let v = size;
        for (let i = length - 1; i >= 0; i--) { out[i] = v % 256; v = Math.floor(v / 256); }
        out[0] |= 0x80 >> (length - 1);
        return out;
      }
    }
    throw new Error('Element too large');
  }

  function uintBytes(value, width = 0) {
    const out = [];
    for (let v = value; v > 0; v = Math.floor(v / 256)) out.unshift(v % 256);
    if (!out.length) out.push(0);
    while (out.length < width) out.unshift(0);
    return out;
  }

  // An element: id, then its data (bytes, or child elements already written).
  function element(id, data) {
    const body = data instanceof Uint8Array ? data : concat(data);
    return concat([new Uint8Array(idBytes(id)), new Uint8Array(sizeBytes(body.length)), body]);
  }
  const uint = (id, value, width) => element(id, new Uint8Array(uintBytes(value, width)));
  const text = (id, value) => element(id, encoder.encode(value));
  function float(id, value) {
    const bytes = new Uint8Array(8);
    new DataView(bytes.buffer).setFloat64(0, value);
    return element(id, bytes);
  }

  function concat(parts) {
    const length = parts.reduce((sum, part) => sum + part.length, 0);
    const out = new Uint8Array(length);
    let at = 0;
    for (const part of parts) { out.set(part, at); at += part.length; }
    return out;
  }

  // frames: [{ data: Uint8Array, time: ms from the start, key: boolean }], in order, the first a
  // key frame. duration: ms. Returns the file's bytes.
  function write({ codec, width, height, frames, duration }) {
    const codecId = CODEC_IDS[codec];
    if (!codecId) throw new Error(`Unsupported codec: ${codec}`);
    if (!frames.length || !frames[0].key) throw new Error('The first frame must be a key frame');

    const ebml = element(ID.EBML, [
      uint(ID.EBMLVersion, 1), uint(ID.EBMLReadVersion, 1), uint(ID.EBMLMaxIDLength, 4),
      uint(ID.EBMLMaxSizeLength, 8), text(ID.DocType, 'webm'), uint(ID.DocTypeVersion, 4),
      uint(ID.DocTypeReadVersion, 2),
    ]);
    const info = element(ID.Info, [
      uint(ID.TimestampScale, 1000000),
      float(ID.Duration, Math.max(duration, frames[frames.length - 1].time + 1)),
      text(ID.MuxingApp, 'ImageToolkit'), text(ID.WritingApp, 'ImageToolkit'),
    ]);
    const tracks = element(ID.Tracks, [element(ID.TrackEntry, [
      uint(ID.TrackNumber, 1), uint(ID.TrackUID, 1), uint(ID.TrackType, 1), uint(ID.FlagLacing, 0),
      text(ID.CodecID, codecId),
      element(ID.Video, [uint(ID.PixelWidth, width), uint(ID.PixelHeight, height)]),
    ])]);

    // A cluster starts at every key frame (and at least every 30 s), so every cue is a key frame.
    const clusters = [];
    let current = null;
    for (const frame of frames) {
      const time = Math.max(0, Math.round(frame.time));
      if (!current || frame.key || time - current.time > CLUSTER_MAX_MS) {
        if (!frame.key && !current) continue;
        current = { time, key: frame.key, blocks: [] };
        clusters.push(current);
      }
      const head = new Uint8Array(4);
      head[0] = 0x81; // track 1
      new DataView(head.buffer).setInt16(1, time - current.time);
      head[3] = frame.key ? 0x80 : 0;
      current.blocks.push(element(ID.SimpleBlock, concat([head, frame.data])));
    }
    const clusterBytes = clusters.map((c) => element(ID.Cluster, [uint(ID.Timestamp, c.time), ...c.blocks]));

    // Positions are counted from the start of the segment's data; fixed 8-byte numbers keep
    // every size known before the positions are.
    const seekHead = (positions) => element(ID.SeekHead, positions.map(([id, position]) => element(ID.Seek, [
      element(ID.SeekID, new Uint8Array(idBytes(id))), uint(ID.SeekPosition, position, 8),
    ])));
    const seekSize = seekHead([[ID.Info, 0], [ID.Tracks, 0], [ID.Cues, 0]]).length;
    const infoAt = seekSize;
    const tracksAt = infoAt + info.length;
    let at = tracksAt + tracks.length;
    const cuePoints = [];
    clusters.forEach((cluster, i) => {
      if (cluster.key) {
        cuePoints.push(element(ID.CuePoint, [
          uint(ID.CueTime, cluster.time),
          element(ID.CueTrackPositions, [uint(ID.CueTrack, 1), uint(ID.CueClusterPosition, at, 8)]),
        ]));
      }
      at += clusterBytes[i].length;
    });
    const cues = element(ID.Cues, cuePoints);
    const body = concat([seekHead([[ID.Info, infoAt], [ID.Tracks, tracksAt], [ID.Cues, at]]), info, tracks, ...clusterBytes, cues]);
    return concat([ebml, element(ID.Segment, body)]);
  }

  // ---------- Reading ----------
  function readVint(bytes, at, keepMarker) {
    const first = bytes[at];
    if (first === undefined) throw new Error('Truncated WebM');
    let length = 1;
    while (length <= 8 && !(first & (0x80 >> (length - 1)))) length++;
    if (length > 8) throw new Error('Invalid WebM');
    let value = keepMarker ? first : first & (0xff >> length);
    let unknown = value === (0xff >> length);
    for (let i = 1; i < length; i++) {
      const byte = bytes[at + i];
      if (byte === undefined) throw new Error('Truncated WebM');
      if (byte !== 0xff) unknown = false;
      value = value * 256 + byte;
    }
    return { value, length, unknown: !keepMarker && unknown };
  }

  function readUint(bytes, start, end) {
    let value = 0;
    for (let i = start; i < end; i++) value = value * 256 + bytes[i];
    return value;
  }

  // Calls visit(id, start, end) for every element between start and end; elements of unknown
  // size (live recorders write them) run to the end of their parent.
  function each(bytes, start, end, visit) {
    let at = start;
    while (at < end) {
      const id = readVint(bytes, at, true);
      const size = readVint(bytes, at + id.length, false);
      const dataStart = at + id.length + size.length;
      const dataEnd = size.unknown ? end : Math.min(end, dataStart + size.value);
      visit(id.value, dataStart, dataEnd);
      at = dataEnd;
    }
  }

  // Returns { codec, width, height, duration, frames: [{ data, time, key }] }.
  function read(input) {
    const bytes = input instanceof Uint8Array ? input : new Uint8Array(input);
    const out = { codec: '', width: 0, height: 0, duration: 0, frames: [] };
    let scale = 1000000;
    each(bytes, 0, bytes.length, (id, start, end) => {
      if (id !== ID.Segment) return;
      each(bytes, start, end, (sid, s, e) => {
        if (sid === ID.Info) {
          each(bytes, s, e, (iid, a, b) => {
            if (iid === ID.TimestampScale) scale = readUint(bytes, a, b);
            else if (iid === ID.Duration) {
              const view = new DataView(bytes.buffer, bytes.byteOffset + a, b - a);
              out.duration = b - a === 8 ? view.getFloat64(0) : view.getFloat32(0);
            }
          });
        } else if (sid === ID.Tracks) {
          each(bytes, s, e, (tid, a, b) => {
            if (tid !== ID.TrackEntry || out.codec) return;
            each(bytes, a, b, (fid, c, d) => {
              if (fid === ID.CodecID) {
                const name = new TextDecoder().decode(bytes.subarray(c, d));
                out.codec = Object.keys(CODEC_IDS).find((key) => CODEC_IDS[key] === name) || name;
              } else if (fid === ID.Video) {
                each(bytes, c, d, (vid, x, y) => {
                  if (vid === ID.PixelWidth) out.width = readUint(bytes, x, y);
                  else if (vid === ID.PixelHeight) out.height = readUint(bytes, x, y);
                });
              }
            });
          });
        } else if (sid === ID.Cluster) {
          let clusterTime = 0;
          each(bytes, s, e, (cid, a, b) => {
            if (cid === ID.Timestamp) clusterTime = readUint(bytes, a, b);
            else if (cid === ID.SimpleBlock) out.frames.push(block(bytes, a, b, clusterTime, null));
            else if (cid === ID.BlockGroup) {
              each(bytes, a, b, (gid, c, d) => { if (gid === ID.Block) out.frames.push(block(bytes, c, d, clusterTime, false)); });
            }
          });
        }
      });
    });
    const factor = scale / 1000000;
    out.duration *= factor;
    for (const frame of out.frames) frame.time *= factor;
    // A group block carries no key flag: only the first frame is known to be one.
    if (out.frames.length && out.frames.every((f) => !f.key)) out.frames[0].key = true;
    return out;
  }

  function block(bytes, start, end, clusterTime, key) {
    const track = readVint(bytes, start, false);
    const at = start + track.length;
    const time = clusterTime + new DataView(bytes.buffer, bytes.byteOffset + at, 2).getInt16(0);
    const flags = bytes[at + 2];
    return { data: bytes.slice(at + 3, end), time, key: key ?? !!(flags & 0x80) };
  }

  root.ITK = Object.assign(root.ITK || {}, { webm: { write, read } });
})(typeof self !== 'undefined' ? self : globalThis);
