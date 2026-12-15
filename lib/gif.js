// ============================================================
// ImageToolkit – Animated GIF encoder
// Frames go in one at a time, as RGBA pixels, and are encoded right away (only the last
// picture shown is kept), so a long recording never holds all its frames in memory.
// Each frame after the first only carries the rectangle that changed, with the pixels that did
// not change left transparent; a frame identical to the one before is dropped and the one
// before simply stays longer on screen. Each frame has its own palette (median cut, up to 255
// colours + transparency), so flat interface colours come out exact.
// ============================================================

'use strict';

(function (root) {
  const ITK = (root.ITK = root.ITK || {});

  const MAX_COLORS = 255;  // the 256th index is the transparent one
  const TOLERANCE = 2;     // per channel: a pixel that moved less than this has not changed

  class ByteSink {
    constructor(size = 1 << 16) { this.buf = new Uint8Array(size); this.length = 0; }
    reserve(n) {
      if (this.length + n <= this.buf.length) return;
      let size = this.buf.length * 2;
      while (size < this.length + n) size *= 2;
      const next = new Uint8Array(size);
      next.set(this.buf.subarray(0, this.length));
      this.buf = next;
    }
    byte(b) { this.reserve(1); this.buf[this.length++] = b; }
    word(w) { this.reserve(2); this.buf[this.length++] = w & 0xff; this.buf[this.length++] = (w >> 8) & 0xff; }
    bytes(arr) { this.reserve(arr.length); this.buf.set(arr, this.length); this.length += arr.length; }
    ascii(s) { for (let i = 0; i < s.length; i++) this.byte(s.charCodeAt(i)); }
    take() { return this.buf.slice(0, this.length); }
  }

  // ---------- Palette: median cut over a 15-bit colour histogram ----------
  // pixels: RGBA; mask (optional): 1 for the pixels to encode. Returns { palette: Uint8Array
  // (r,g,b…), count, map: Int16Array(32768) from a 15-bit colour to its palette index }.
  function buildPalette(rgba, mask) {
    const counts = new Uint32Array(32768);
    const sums = new Float64Array(32768 * 3);
    const n = rgba.length >> 2;
    for (let p = 0; p < n; p++) {
      if (mask && !mask[p]) continue;
      const i = p << 2;
      const r = rgba[i], g = rgba[i + 1], b = rgba[i + 2];
      const bin = ((r >> 3) << 10) | ((g >> 3) << 5) | (b >> 3);
      counts[bin]++;
      sums[bin * 3] += r; sums[bin * 3 + 1] += g; sums[bin * 3 + 2] += b;
    }
    const bins = [];
    for (let bin = 0; bin < 32768; bin++) if (counts[bin]) bins.push(bin);

    const map = new Int16Array(32768).fill(-1);
    const palette = new Uint8Array(MAX_COLORS * 3);
    if (!bins.length) return { palette, count: 1, map };

    // A box of bins; it is split on its longest axis, at the median pixel.
    const channel = (bin, c) => (c === 0 ? bin >> 10 : c === 1 ? (bin >> 5) & 31 : bin & 31);
    const makeBox = (list) => {
      const min = [31, 31, 31], max = [0, 0, 0];
      let total = 0;
      for (const bin of list) {
        total += counts[bin];
        for (let c = 0; c < 3; c++) {
          const v = channel(bin, c);
          if (v < min[c]) min[c] = v;
          if (v > max[c]) max[c] = v;
        }
      }
      const ranges = [max[0] - min[0], max[1] - min[1], max[2] - min[2]];
      const axis = ranges.indexOf(Math.max(...ranges));
      return { list, total, axis, range: ranges[axis], score: total * (ranges[axis] + 1) };
    };
    const boxes = [makeBox(bins)];
    while (boxes.length < MAX_COLORS) {
      let pick = -1, best = 0;
      for (let i = 0; i < boxes.length; i++) {
        const box = boxes[i];
        if (box.list.length > 1 && box.score > best) { best = box.score; pick = i; }
      }
      if (pick < 0) break; // every box is one bin: as many colours as there are
      const box = boxes[pick];
      const axis = box.range > 0 ? box.axis : 0;
      box.list.sort((a, b) => channel(a, axis) - channel(b, axis) || a - b);
      let acc = 0, cut = 1;
      for (let i = 0; i < box.list.length - 1; i++) {
        acc += counts[box.list[i]];
        cut = i + 1;
        if (acc * 2 >= box.total) break;
      }
      boxes.splice(pick, 1, makeBox(box.list.slice(0, cut)), makeBox(box.list.slice(cut)));
    }

    boxes.forEach((box, index) => {
      let r = 0, g = 0, b = 0;
      for (const bin of box.list) {
        r += sums[bin * 3]; g += sums[bin * 3 + 1]; b += sums[bin * 3 + 2];
        map[bin] = index;
      }
      palette[index * 3] = Math.round(r / box.total);
      palette[index * 3 + 1] = Math.round(g / box.total);
      palette[index * 3 + 2] = Math.round(b / box.total);
    });
    return { palette, count: boxes.length, map };
  }

  // ---------- LZW (variable code size, as GIF wants it) ----------
  // The classic hashed encoder (compress / GIFENCOD lineage), into 255-byte sub-blocks.
  function lzw(indices, minCodeSize, out) {
    const BITS = 12, HSIZE = 5003, MAXMAX = 1 << BITS;
    const htab = new Int32Array(HSIZE).fill(-1);
    const codetab = new Int32Array(HSIZE);
    const initBits = minCodeSize + 1;
    const clearCode = 1 << minCodeSize, eofCode = clearCode + 1;
    let nBits = initBits, maxcode = (1 << nBits) - 1, freeEnt = clearCode + 2, clearFlag = false;
    let acc = 0, accBits = 0;
    const block = new Uint8Array(255);
    let blockLen = 0;
    out.byte(minCodeSize);
    const flushBlock = () => {
      if (!blockLen) return;
      out.byte(blockLen);
      out.bytes(block.subarray(0, blockLen));
      blockLen = 0;
    };
    const put = (byte) => { block[blockLen++] = byte; if (blockLen === 255) flushBlock(); };
    const output = (code) => {
      acc |= code << accBits;
      accBits += nBits;
      while (accBits >= 8) { put(acc & 0xff); acc >>>= 8; accBits -= 8; }
      if (freeEnt > maxcode || clearFlag) {
        if (clearFlag) { nBits = initBits; maxcode = (1 << nBits) - 1; clearFlag = false; }
        else { nBits++; maxcode = nBits === BITS ? MAXMAX : (1 << nBits) - 1; }
      }
      if (code === eofCode) {
        while (accBits > 0) { put(acc & 0xff); acc >>>= 8; accBits -= 8; }
        accBits = 0;
        flushBlock();
      }
    };

    let hshift = 0;
    for (let f = HSIZE; f < 65536; f *= 2) hshift++;
    hshift = 8 - hshift;

    output(clearCode);
    let ent = indices[0];
    outer: for (let p = 1; p < indices.length; p++) {
      const c = indices[p];
      const fcode = (c << BITS) + ent;
      let i = (c << hshift) ^ ent;
      if (htab[i] === fcode) { ent = codetab[i]; continue; }
      if (htab[i] >= 0) {
        const disp = i === 0 ? 1 : HSIZE - i;
        do {
          if ((i -= disp) < 0) i += HSIZE;
          if (htab[i] === fcode) { ent = codetab[i]; continue outer; }
        } while (htab[i] >= 0);
      }
      output(ent);
      ent = c;
      if (freeEnt < MAXMAX) {
        codetab[i] = freeEnt++;
        htab[i] = fcode;
      } else {
        htab.fill(-1);
        freeEnt = clearCode + 2;
        clearFlag = true;
        output(clearCode);
      }
    }
    output(ent);
    output(eofCode);
    out.byte(0); // block terminator
  }

  // ---------- Encoder ----------
  class GifEncoder {
    constructor(width, height) {
      if (!(width >= 1 && height >= 1 && width <= 65535 && height <= 65535)) throw new Error('Bad GIF size');
      this.width = width;
      this.height = height;
      this.out = new ByteSink();
      this.shown = null;   // RGBA of the picture as shown after the last frame
      this.lastAt = 0;
      this.delayAt = -1;   // where the last frame's delay sits in the output
      this.frames = 0;
      this.started = 0;
      this.out.ascii('GIF89a');
      this.out.word(width);
      this.out.word(height);
      this.out.byte(0x70);   // no global colour table, 8-bit colour resolution
      this.out.byte(0);      // background
      this.out.byte(0);      // aspect
      // Loop forever (NETSCAPE2.0).
      this.out.bytes([0x21, 0xff, 0x0b]);
      this.out.ascii('NETSCAPE2.0');
      this.out.bytes([0x03, 0x01, 0x00, 0x00, 0x00]);
    }

    // rgba: width × height × 4 bytes; at: when it was on screen, in ms. Returns false when the
    // frame was the same as the one before (it is then dropped).
    addFrame(rgba, at) {
      const { width, height } = this;
      if (rgba.length !== width * height * 4) throw new Error('Bad frame size');
      let x0 = 0, y0 = 0, x1 = width - 1, y1 = height - 1;
      let mask = null;
      if (this.shown) {
        // The rectangle around what changed.
        const shown = this.shown;
        x0 = width; y0 = height; x1 = -1; y1 = -1;
        for (let y = 0; y < height; y++) {
          let row = y * width * 4;
          for (let x = 0; x < width; x++, row += 4) {
            if (Math.abs(rgba[row] - shown[row]) > TOLERANCE || Math.abs(rgba[row + 1] - shown[row + 1]) > TOLERANCE || Math.abs(rgba[row + 2] - shown[row + 2]) > TOLERANCE) {
              if (x < x0) x0 = x;
              if (x > x1) x1 = x;
              if (y < y0) y0 = y;
              y1 = y;
            }
          }
        }
        if (x1 < 0) return false;
      }
      const w = x1 - x0 + 1, h = y1 - y0 + 1;
      const sub = new Uint8ClampedArray(w * h * 4);
      for (let y = 0; y < h; y++) sub.set(rgba.subarray(((y0 + y) * width + x0) * 4, ((y0 + y) * width + x1 + 1) * 4), y * w * 4);
      if (this.shown) {
        mask = new Uint8Array(w * h);
        const shown = this.shown;
        for (let y = 0; y < h; y++) {
          for (let x = 0; x < w; x++) {
            const s = ((y0 + y) * width + x0 + x) * 4, d = (y * w + x) * 4;
            mask[y * w + x] = Math.abs(sub[d] - shown[s]) > TOLERANCE || Math.abs(sub[d + 1] - shown[s + 1]) > TOLERANCE || Math.abs(sub[d + 2] - shown[s + 2]) > TOLERANCE ? 1 : 0;
          }
        }
      }

      const { palette, count, map } = buildPalette(sub, mask);
      const transparent = mask ? count : -1;
      const colors = count + (mask ? 1 : 0);
      let bits = 1;
      while ((1 << bits) < colors) bits++;
      const tableBits = Math.max(2, bits);

      const indices = new Uint8Array(w * h);
      const shown = this.shown || (this.shown = new Uint8ClampedArray(width * height * 4));
      for (let p = 0; p < w * h; p++) {
        if (mask && !mask[p]) { indices[p] = transparent; continue; }
        const d = p << 2;
        const bin = ((sub[d] >> 3) << 10) | ((sub[d + 1] >> 3) << 5) | (sub[d + 2] >> 3);
        const index = map[bin] < 0 ? 0 : map[bin];
        indices[p] = index;
        // Remember the source pixel (not the palette colour): a pixel that drifts slowly is
        // drawn again once it has moved away from what was last drawn for it.
        const s = ((y0 + Math.floor(p / w)) * width + x0 + (p % w)) * 4;
        shown[s] = sub[d]; shown[s + 1] = sub[d + 1]; shown[s + 2] = sub[d + 2]; shown[s + 3] = 255;
      }

      if (this.frames) this.setDelay(at - this.lastAt);
      else this.started = at;
      // Graphic control: leave the frame in place (disposal 1), maybe with transparency.
      const out = this.out;
      out.bytes([0x21, 0xf9, 0x04, (1 << 2) | (mask ? 1 : 0)]);
      this.delayAt = out.length;
      out.word(10);
      out.byte(mask ? transparent : 0);
      out.byte(0);
      // Image descriptor, local colour table.
      out.byte(0x2c);
      out.word(x0); out.word(y0); out.word(w); out.word(h);
      out.byte(0x80 | (tableBits - 1));
      const table = new Uint8Array(3 << tableBits);
      table.set(palette.subarray(0, count * 3));
      out.bytes(table);
      lzw(indices, tableBits, out);

      this.lastAt = at;
      this.frames++;
      return true;
    }

    setDelay(ms) {
      if (this.delayAt < 0) return;
      const cs = Math.max(2, Math.min(65535, Math.round(ms / 10)));
      this.out.buf[this.delayAt] = cs & 0xff;
      this.out.buf[this.delayAt + 1] = cs >> 8;
    }

    // The last frame stays until endAt, for at least minLast ms (a recording's last frame gets a
    // tenth of a second; a cut ends where it was asked to, down to the 20 ms GIF players honour).
    // Returns the file.
    finish(endAt = this.lastAt + 100, minLast = 100) {
      if (!this.frames) throw new Error('No frames');
      const last = Math.max(minLast, 20, endAt - this.lastAt);
      this.setDelay(last);
      this.out.byte(0x3b);
      const bytes = this.out.take();
      this.out = null;
      this.shown = null;
      return { bytes, frames: this.frames, duration: this.lastAt - this.started + last };
    }
  }

  ITK.gif = { GifEncoder, buildPalette };
})(typeof self !== 'undefined' ? self : globalThis);
