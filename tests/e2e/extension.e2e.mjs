// End-to-end tests: loads the unpacked extension in Chromium (Playwright) and drives
// the real service worker, offscreen document, content script and pages.
// Run with: npm run test:e2e   (needs `npm install` and `npx playwright install chromium`)

import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import zlib from 'node:zlib';
import { fileURLToPath } from 'node:url';
import { chromium } from 'playwright';

const EXT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');

// ---------- Fixtures ----------
function crc32(buf) {
  let c, crc = 0xffffffff;
  for (const byte of buf) {
    c = (crc ^ byte) & 0xff;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    crc = (crc >>> 8) ^ c;
  }
  return (crc ^ 0xffffffff) >>> 0;
}

function png(width, height, rgba = [255, 0, 0, 255]) {
  const chunk = (type, data) => {
    const len = Buffer.alloc(4); len.writeUInt32BE(data.length);
    const body = Buffer.concat([Buffer.from(type), data]);
    const crc = Buffer.alloc(4); crc.writeUInt32BE(crc32(body));
    return Buffer.concat([len, body, crc]);
  };
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0); ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8; ihdr[9] = 6;
  const row = Buffer.concat([Buffer.from([0]), Buffer.from(Array(width).fill(rgba).flat())]);
  const raw = Buffer.concat(Array(height).fill(row));
  return Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), chunk('IHDR', ihdr), chunk('IDAT', zlib.deflateSync(raw)), chunk('IEND', Buffer.alloc(0))]);
}

// Opaque PNG with a small fully transparent square (an alpha detail a sampled check misses).
function pngWithHole(size, hole) {
  const chunk = (type, data) => {
    const len = Buffer.alloc(4); len.writeUInt32BE(data.length);
    const body = Buffer.concat([Buffer.from(type), data]);
    const crc = Buffer.alloc(4); crc.writeUInt32BE(crc32(body));
    return Buffer.concat([len, body, crc]);
  };
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(size, 0); ihdr.writeUInt32BE(size, 4);
  ihdr[8] = 8; ihdr[9] = 6;
  const stride = size * 4 + 1;
  const raw = Buffer.alloc(stride * size);
  for (let y = 0; y < size; y++) {
    for (let x = 0; x < size; x++) {
      const p = y * stride + 1 + x * 4;
      const inHole = x >= hole.x && x < hole.x + hole.size && y >= hole.y && y < hole.y + hole.size;
      raw[p] = 200; raw[p + 1] = 60; raw[p + 2] = 40; raw[p + 3] = inHole ? 0 : 255;
    }
  }
  return Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), chunk('IHDR', ihdr), chunk('IDAT', zlib.deflateSync(raw)), chunk('IEND', Buffer.alloc(0))]);
}

const MiB = 1024 * 1024;

const FIXTURES = {
  'anim.gif': Buffer.from('R0lGODlhAQABAIAAAP///wAAACH/C05FVFNDQVBFMi4wAwEAAAAh+QQJCgAAACwAAAAAAQABAAACAkQBACH5BAkKAAAALAAAAAABAAEAAAICTAEAOw==', 'base64'),
  'logo.svg': Buffer.from('<svg xmlns="http://www.w3.org/2000/svg" width="40" height="20"><rect width="40" height="20" fill="red"/></svg>'),
  'photo.png': png(30, 20),
  'wide.png': png(40, 20, [0, 128, 255, 255]),
  'noext': png(8, 8),
  // Mislabelled responses: an SVG sent as text/plain, and an HTML error page behind a .jpg URL.
  'plain.svg': Buffer.from('<?xml version="1.0"?>\n<!-- icon -->\n<svg xmlns="http://www.w3.org/2000/svg" width="8" height="8"><rect width="8" height="8"/></svg>'),
  'fake.jpg': Buffer.from('<!doctype html><title>Not found</title><p>Sorry'),
  // Icons painted by the page: currentColor (red from <body>), a CSS-class fill (green), a
  // Material-style icon whose viewBox is 960 units but which renders at 24 px, and a hidden
  // sprite sheet (not an image).
  'icons.html': Buffer.from('<!doctype html><title>i</title><style>.ic{fill:#00ff00}.mat{width:24px;height:24px}</style><body style="color:rgb(255,0,0)">'
    + '<svg viewBox="0 0 24 24" width="24" height="24"><path fill="currentColor" d="M0 0h24v24H0z"/></svg>'
    + '<svg class="ic" viewBox="0 0 24 24" width="24" height="24"><path d="M0 0h24v24H0z"/></svg>'
    + '<svg id="mat" class="mat" viewBox="0 -960 960 960"><path fill="#333" d="M0 -960h960v960H0z"/></svg>'
    + '<svg style="display:none"><symbol id="s" viewBox="0 0 10 10"><path d="M0 0h10v10H0z"/></symbol></svg></body>'),
  // Inline images built in the page: one larger than a scan item, then enough to pass the
  // scan's total budget.
  'heavy.html': Buffer.from('<!doctype html><title>h</title><body><script>'
    + 'const add=(mb,i)=>{const img=new Image();img.alt="h"+i;img.src="data:image/png;base64,"+String.fromCharCode(65+i).repeat(mb*1024*1024);document.body.append(img)};'
    + 'add(9,0);for(let i=1;i<=5;i++)add(6,i);</script></body>'),
  'holey.png': pngWithHole(2000, { x: 1000, y: 700, size: 4 }),
  'frame.html': Buffer.from('<!doctype html><title>fr</title><body><img src="anim.gif?inframe=1"><div style="width:40px;height:40px;background:url(wide.png?inframebg=1)"></div></body>'),
  // Infinite feed: reaching the end appends a batch and drops the oldest (like virtualised
  // timelines), three times. A lazy image sits far below the first screen.
  'feed.html': Buffer.from('<!doctype html><title>f</title><body style="margin:0">'
    + '<img src="photo.png?feed=0" style="display:block;height:300px">'
    + '<div style="height:3000px"></div><img loading="lazy" src="wide.png?lazy=1" style="display:block;height:50px">'
    + '<div id="list"></div><div id="end" style="height:10px"></div><script>'
    + 'let batch=0;const list=document.getElementById("list");'
    + 'new IntersectionObserver((e)=>{if(!e[0].isIntersecting||batch>=3)return;batch++;'
    + 'const box=document.createElement("div");box.className="batch";'
    + 'box.innerHTML=`<img src="photo.png?feed=${batch}a" style="display:block;height:900px"><img src="photo.png?feed=${batch}b" style="display:block;height:900px">`;'
    + 'list.append(box);[...list.children].slice(0,-1).forEach((b)=>b.querySelectorAll("img").forEach((i)=>{const d=document.createElement("div");d.style.height="900px";i.replaceWith(d);}));'
    + '}).observe(document.getElementById("end"));'
    + '</script></body>'),
  'page.html': Buffer.from('<!doctype html><title>t</title><body><img src="anim.gif"><img src="logo.svg"><img src="photo.png" srcset="photo.png 1x, wide.png 2x"><div style="position:fixed;inset:0 auto auto 0;width:50px;height:50px;background:url(wide.png)"></div><a href="javascript:alert(1)//x.png">x</a></body>'),
  // Right-click targets: every way a page can show an image the context menu may be used on.
  // The page also builds a data: and a blob: copy of a PNG with its own script.
  'mislabel.png': png(16, 16, [0, 160, 0, 255]),
  'typed': png(12, 12, [160, 0, 160, 255]),
  'menu.html': Buffer.from('<!doctype html><title>m</title><body>'
    + '<img id="png" src="wide.png"><img id="jpg" src="photo.jpg"><img id="typed" src="typed"><img id="octet" src="noext">'
    + '<img id="mislabel" src="mislabel.png"><img id="cookie" src="auth/cookie.png"><img id="referer" src="ref/guard.png">'
    + '<img id="data"><img id="blob"><script>fetch("wide.png").then((r) => r.blob()).then((b) => {'
    + 'document.getElementById("blob").src = URL.createObjectURL(b);'
    + 'const fr = new FileReader(); fr.onload = () => { document.getElementById("data").src = fr.result; }; fr.readAsDataURL(b); });</script></body>'),
};
const TYPES = { gif: 'image/gif', svg: 'image/svg+xml', png: 'image/png', jpg: 'image/jpeg', html: 'text/html' };
const TYPE_OVERRIDES = { 'plain.svg': 'text/plain', 'fake.jpg': 'text/html', 'mislabel.png': 'text/plain', typed: 'image/png' };

let server, base, ctx, sw, id, ui;
const cookieLog = [];
const hits = new Map(); // GET requests per path, to check that work is not repeated
const fetchHits = new Map(); // the same, without <img> loads (grid thumbnails): extension fetches only
let hugeBytesSent = 0;   // bytes the "huge" endpoint managed to push before the client hung up
const traffic = { nolenBytes: 0, nolenGets: 0, hotBytes: 0, hotGets: 0, overGets: 0 };

async function send(message) {
  return ui.evaluate((m) => chrome.runtime.sendMessage(m), message);
}

async function waitFor(fn, timeout = 8000) {
  const start = Date.now();
  for (;;) {
    const value = await fn();
    if (value) return value;
    if (Date.now() - start > timeout) throw new Error('waitFor timed out');
    await new Promise((r) => setTimeout(r, 100));
  }
}

before(async () => {
  server = http.createServer(async (req, res) => {
    const url = new URL(req.url, 'http://x');
    const name = decodeURIComponent(url.pathname.slice(1));
    if (req.method === 'GET') hits.set(name, (hits.get(name) || 0) + 1);
    if (req.method === 'GET' && req.headers['sec-fetch-dest'] !== 'image') fetchHits.set(name, (fetchHits.get(name) || 0) + 1);

    // Endless chunked body without Content-Length: the client must stop reading at its cap.
    if (name === 'huge') {
      hugeBytesSent = 0;
      res.writeHead(200, { 'content-type': 'image/png' });
      const chunk = Buffer.alloc(256 * 1024);
      const pump = () => {
        while (!res.destroyed && hugeBytesSent < 200 * 1024 * 1024) {
          hugeBytesSent += chunk.length;
          if (!res.write(chunk)) { res.once('drain', pump); return; }
        }
        if (!res.destroyed) res.end();
      };
      res.on('close', () => res.destroy());
      pump();
      return;
    }
    // 1 MiB images whose server never says how big they are (no Content-Length, no ranges).
    if (name.startsWith('nolen/')) {
      // A 1-byte range answer whose total is unknown ("bytes 0-0/*"): no size from headers.
      if (req.headers.range) {
        res.writeHead(206, { 'content-type': 'image/png', 'content-range': 'bytes 0-0/*', 'cache-control': 'no-store' });
        res.write(Buffer.alloc(1));
        res.end();
        return;
      }
      res.writeHead(200, { 'content-type': 'image/png', 'cache-control': 'no-store' });
      if (req.method === 'HEAD') { res.end(); return; }
      traffic.nolenGets++;
      const chunk = Buffer.alloc(64 * 1024);
      let left = 16;
      const pump = () => {
        while (!res.destroyed && left > 0) {
          left--;
          traffic.nolenBytes += chunk.length;
          if (!res.write(chunk)) { res.once('drain', pump); return; }
        }
        if (!res.destroyed) res.end();
      };
      res.on('close', () => res.destroy());
      pump();
      return;
    }
    // Names only the server knows: Content-Disposition, and a redirect to the real file.
    if (name === 'dl/8f14e45fceea167a5a36dedd4bea2543') {
      res.writeHead(200, { 'content-type': 'image/png', 'cache-control': 'no-store', 'content-disposition': "inline; filename*=UTF-8''p%C3%B4r-do-sol.png; filename=\"por-do-sol.png\"" });
      res.end(FIXTURES['photo.png']);
      return;
    }
    if (name === 'download') {
      res.writeHead(302, { location: '/photos/harbour-at-night.png', 'cache-control': 'no-store' });
      res.end();
      return;
    }
    if (name === 'photos/harbour-at-night.png' || name === 'image') {
      res.writeHead(200, { 'content-type': 'image/png', 'cache-control': 'no-store' });
      res.end(FIXTURES['photo.png']);
      return;
    }
    // Hotlink-protected 1 MiB images: <img> loads are refused, extension fetches are served.
    if (name.startsWith('hot/')) {
      if (req.headers['sec-fetch-dest'] === 'image') { res.writeHead(403); res.end(); return; }
      const body = Buffer.concat([FIXTURES['wide.png'], Buffer.alloc(MiB - FIXTURES['wide.png'].length)]);
      // Only whole-body downloads count (size probes use HEAD / 1-byte ranges).
      if (req.method === 'GET' && !req.headers.range) { traffic.hotGets++; traffic.hotBytes += body.length; }
      res.writeHead(200, { 'content-type': 'image/png', 'cache-control': 'no-store', 'content-length': body.length });
      res.end(body);
      return;
    }
    // Sends the headers and a first chunk, then nothing more: only a time limit ends it.
    if (name === 'stall.png') {
      res.writeHead(200, { 'content-type': 'image/png', 'cache-control': 'no-store' });
      res.write(FIXTURES['wide.png'].subarray(0, 64));
      res.on('close', () => res.destroy());
      return;
    }
    // 9 KiB with no Content-Length: only reading tells it is too big for a small preview cap.
    if (name.startsWith('over/')) {
      traffic.overGets++;
      res.writeHead(200, { 'content-type': 'image/png', 'cache-control': 'no-store' });
      res.end(Buffer.alloc(9 * 1024));
      return;
    }
    // Records the cookies each image load carried.
    if (name.startsWith('echo/')) {
      cookieLog.push({ name, cookie: req.headers.cookie || '', dest: req.headers['sec-fetch-dest'] || '' });
      res.writeHead(200, { 'content-type': 'image/png', 'cache-control': 'no-store', 'set-cookie': 'tracker=1; Path=/' });
      res.end(FIXTURES['wide.png']);
      return;
    }
    // Needs the session cookie, like an image behind a login.
    if (name === 'auth/cookie.png') {
      if (!/(?:^|;\s*)itk=1(?:;|$)/.test(req.headers.cookie || '')) { res.writeHead(401); res.end(); return; }
      res.writeHead(200, { 'content-type': 'image/png', 'cache-control': 'no-store' });
      res.end(FIXTURES['wide.png']);
      return;
    }
    // Classic anti-hotlink rule: only requests whose Referer is this site get the image.
    if (name === 'ref/guard.png') {
      if (!(req.headers.referer || '').startsWith(base)) { res.writeHead(403); res.end(); return; }
      res.writeHead(200, { 'content-type': 'image/png', 'cache-control': 'no-store' });
      res.end(FIXTURES['wide.png']);
      return;
    }
    // Refuses <img> loads (like hotlink protection) but serves fetches.
    if (name === 'hotlink.png' && req.headers['sec-fetch-dest'] === 'image') { res.writeHead(403); res.end(); return; }

    const delay = Number(url.searchParams.get('delay')) || 0;
    if (delay) await new Promise((r) => setTimeout(r, delay));
    const body = name === 'hotlink.png' ? FIXTURES['wide.png'] : FIXTURES[name];
    if (!body) { res.writeHead(404); res.end(); return; }
    // "noext" is served without a useful type, like many CDNs do.
    res.writeHead(200, { 'content-type': TYPE_OVERRIDES[name] || TYPES[name.split('.').pop()] || 'application/octet-stream', 'cache-control': 'no-store', 'content-length': body.length });
    res.end(req.method === 'HEAD' ? undefined : body);
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  base = `http://127.0.0.1:${server.address().port}/`;

  ctx = await chromium.launchPersistentContext(fs.mkdtempSync(path.join(os.tmpdir(), 'itk-')), {
    channel: 'chromium',
    headless: true,
    // Real scrollbars, as on Windows and most Linux desktops: they take room (a horizontal one
    // shortens the visible height), which headless Chromium otherwise hides.
    ignoreDefaultArgs: ['--hide-scrollbars'],
    acceptDownloads: true,
    // itk-other.test is the same local server under another origin (cross-origin iframes).
    args: ['--screen-info={1600x1200}', `--disable-extensions-except=${EXT}`, `--load-extension=${EXT}`, '--host-resolver-rules=MAP itk-other.test 127.0.0.1'],
  });
  sw = ctx.serviceWorkers()[0] || await ctx.waitForEvent('serviceworker');
  id = new URL(sw.url()).host;
  ui = await ctx.newPage();
  await ui.goto(`chrome-extension://${id}/popup.html`);
});

after(async () => {
  await ctx?.close();
  server?.close();
});

test('"Original" keeps the exact bytes and detects the real type', async () => {
  for (const [name, type] of [['anim.gif', 'gif'], ['logo.svg', 'svg'], ['photo.png', 'png'], ['noext', 'png']]) {
    const r = await send({ action: 'processAndReturnData', imageUrl: base + name, instructions: { passthrough: true } });
    assert.equal(r.format, type, name);
    assert.ok(Buffer.from(r.dataUrl.split(',')[1], 'base64').equals(FIXTURES[name]), `${name} bytes differ`);
  }
});

test('"Original" trusts content over a wrong MIME type, but never saves HTML as an image', async () => {
  const svg = await send({ action: 'processAndReturnData', imageUrl: base + 'plain.svg', instructions: { passthrough: true } });
  assert.equal(svg.format, 'svg');
  assert.ok(Buffer.from(svg.dataUrl.split(',')[1], 'base64').equals(FIXTURES['plain.svg']));
  const html = await send({ action: 'processAndReturnData', imageUrl: base + 'fake.jpg', instructions: { passthrough: true } });
  assert.match(html.error, /Unsupported image type/);
});

test('AVIF falls back to WebP and reports it', async () => {
  const r = await send({ action: 'processAndReturnData', imageUrl: base + 'photo.png', instructions: { format: 'avif', quality: 0.8 } });
  assert.ok(['avif', 'webp'].includes(r.format));
  assert.ok(r.dataUrl.startsWith(`data:image/${r.format};`));
});

test('saved files are named after the produced format', async () => {
  const avif = await send({ action: 'processAndSave', imageUrl: base + 'photo.png', instructions: { format: 'avif', saveAs: false, silent: true } });
  assert.match(avif.filename, /^photo\.(avif|webp)$/);
  assert.equal(avif.filename.split('.').pop(), avif.format);
  const svg = await send({ action: 'processAndSave', imageUrl: base + 'logo.svg', instructions: { passthrough: true, saveAs: false, silent: true } });
  assert.equal(svg.filename, 'logo.svg');
  assert.equal(svg.dataUrl, undefined, 'save responses should not carry the image back');
});

test('the format advisor downloads the image once and reports every format', async () => {
  hits.delete('wide.png');
  const r = await send({ action: 'analyzeFormats', imageUrl: base + 'wide.png' });
  assert.deepEqual(r.results.map((x) => x.format), ['png', 'jpeg', 'webp']);
  assert.ok(r.results.every((x) => x.size > 0));
  assert.equal(r.originalSize, FIXTURES['wide.png'].length);
  assert.equal(r.hasAlpha, false);
  assert.equal(hits.get('wide.png'), 1);
});

test('fit mode letterboxes with transparency', async () => {
  const r = await send({ action: 'processAndReturnData', imageUrl: base + 'wide.png', instructions: { format: 'png', cropWidth: 20, cropHeight: 20, fitMode: true } });
  assert.equal(r.width, 20);
  const alpha = await ui.evaluate(async (src) => {
    const img = new Image(); img.src = src; await img.decode();
    const c = document.createElement('canvas'); c.width = 20; c.height = 20;
    const x = c.getContext('2d', { willReadFrequently: true }); x.drawImage(img, 0, 0);
    return [x.getImageData(10, 0, 1, 1).data[3], x.getImageData(10, 10, 1, 1).data[3]];
  }, r.dataUrl);
  assert.deepEqual(alpha, [0, 255]);
});

test('oversized outputs are rejected with a clear error', async () => {
  const r = await send({ action: 'processAndReturnData', imageUrl: base + 'photo.png', instructions: { format: 'png', width: 16000, height: 16000 } });
  assert.match(r.error, /too large/i);
});

test('unsupported URL schemes are refused', async () => {
  for (const imageUrl of ['file:///etc/hostname', `blob:chrome-extension://${id}/x`, 'javascript:alert(1)//x.png', 'chrome://version']) {
    const r = await send({ action: 'fetchAsDataUrl', imageUrl });
    assert.match(r.error, /Unsupported/, imageUrl);
  }
});

test('scanner collects images, skips unsafe schemes and survives re-injection', async () => {
  const page = await ctx.newPage();
  await page.goto(base + 'page.html');
  await page.bringToFront();
  const tabId = await sw.evaluate(async (url) => (await chrome.tabs.query({ url })).at(0).id, base + 'page.html');
  const first = await send({ action: 'collectImages', tabId });
  const srcs = first.images.map((i) => i.src);
  for (const name of ['anim.gif', 'logo.svg', 'photo.png', 'wide.png']) assert.ok(srcs.includes(base + name), name);
  assert.ok(!srcs.some((s) => s.startsWith('javascript:')));
  // Injecting again must not throw or duplicate listeners.
  await sw.evaluate((tabId) => chrome.scripting.executeScript({ target: { tabId }, files: ['lib/core.js', 'content.js'] }), tabId);
  const second = await send({ action: 'collectImages', tabId });
  assert.equal(second.images.length, first.images.length);
  await page.close();
});

test('content scripts cannot use privileged actions', async () => {
  const page = await ctx.newPage();
  await page.goto(base + 'page.html');
  const result = await sw.evaluate(async ({ url, target }) => {
    const [tab] = await chrome.tabs.query({ url });
    const [injection] = await chrome.scripting.executeScript({
      target: { tabId: tab.id },
      func: (u) => new Promise((resolve) => chrome.runtime.sendMessage({ action: 'fetchAsDataUrl', imageUrl: u }, (r) => resolve(r ?? null))),
      args: [target],
    });
    return injection.result;
  }, { url: base + 'page.html', target: base + 'photo.png' });
  assert.equal(result, null);
  await page.close();
});

test('pages that cannot be scripted report "restricted"', async () => {
  const tabId = await ui.evaluate(async () => (await chrome.tabs.getCurrent()).id);
  assert.equal((await send({ action: 'collectImages', tabId })).error, 'restricted');
  assert.equal((await send({ action: 'startCapture', tabId })).error, 'restricted');
});

test('saving a setting keeps unrelated keys', async () => {
  await ui.evaluate(() => chrome.storage.sync.get('settings').then(({ settings }) => chrome.storage.sync.set({ settings: { ...settings, savedAtLeastW: 500, savedAtLeastH: 300 } })));
  await ui.reload();
  await ui.waitForSelector('#setting-quality', { state: 'attached' });
  await ui.evaluate(() => { const q = document.getElementById('setting-quality'); q.value = '70'; q.dispatchEvent(new Event('change')); });
  const settings = await waitFor(() => ui.evaluate(() => chrome.storage.sync.get('settings').then((r) => (r.settings.defaultQuality === 70 ? r.settings : null))));
  assert.equal(settings.savedAtLeastW, 500);
  assert.equal(settings.savedAtLeastH, 300);
});

test('editor opens from a handoff, crops and saves', async () => {
  await sw.evaluate((url) => openEditor(url), base + 'wide.png');
  const editor = await waitFor(() => ctx.pages().find((p) => p.url().includes('resize.html')));
  await editor.waitForSelector('.cropper-container', { timeout: 10000 });
  const info = await waitFor(() => editor.textContent('#info-text'));
  assert.match(info, /40 × 20/);
  // Playwright renames intercepted downloads, so count PNG downloads instead of matching names.
  const countPng = () => sw.evaluate(() => chrome.downloads.search({ mime: 'image/png' }).then((d) => d.length));
  const before = await countPng();
  const toastText = await editor.evaluate(async () => {
    document.querySelector('#resize-format [data-value="png"]').click();
    await save();
    return document.getElementById('toasts').textContent;
  });
  assert.match(toastText, /PNG/);
  await waitFor(async () => (await countPng()) > before);
  await editor.close();
});

test('the panel copies images straight to the clipboard', async () => {
  // Chromium only grants clipboard-read to web origins, so read it back from a page.
  const reader = await ctx.newPage();
  await reader.goto(base + 'page.html');
  await ctx.grantPermissions(['clipboard-read', 'clipboard-write'], { origin: base.slice(0, -1) });
  await ui.bringToFront();
  await ui.evaluate((src) => copyImage(src), base + 'photo.png');
  assert.match(await ui.textContent('#toasts'), /./);
  await reader.bringToFront();
  const types = await reader.evaluate(async () => (await navigator.clipboard.read()).flatMap((item) => item.types));
  assert.ok(types.includes('image/png'), `clipboard has ${types}`);
  await reader.close();
});

test('context-menu copy writes the image from the focused page', async () => {
  const page = await ctx.newPage();
  await page.goto(base + 'page.html');
  await ctx.grantPermissions(['clipboard-read', 'clipboard-write'], { origin: base.slice(0, -1) });
  await page.bringToFront();
  await page.evaluate(() => navigator.clipboard.writeText('placeholder'));
  const result = await sw.evaluate(async ({ url, image }) => {
    const [tab] = await chrome.tabs.query({ url });
    return copyImageUrl(image, tab.id, { showNotification: false });
  }, { url: base + 'page.html', image: base + 'photo.png' });
  assert.deepEqual(result, { success: true });
  const types = await page.evaluate(async () => (await navigator.clipboard.read()).flatMap((item) => item.types));
  assert.ok(types.includes('image/png'), `clipboard has ${types}`);
  await page.close();
});

test('area capture crops the selection and opens it in the viewer', async () => {
  const page = await screenPage('page.html');
  await page.bringToFront();
  const tabId = await sw.evaluate(async (url) => (await chrome.tabs.query({ url })).at(0).id, base + 'page.html');
  assert.deepEqual(await send({ action: 'startCapture', tabId }), { success: true });
  await page.waitForSelector('#imagetoolkit-capture-overlay');
  await page.bringToFront();
  await page.mouse.move(100, 100);
  await page.mouse.down();
  await page.mouse.move(300, 250, { steps: 5 });
  await page.mouse.up();
  // The area waits to be adjusted; Capture takes it.
  await page.click('#imagetoolkit-capture-overlay button[data-act="capture"]');
  const editor = await waitFor(() => ctx.pages().find((p) => p.url().includes('view.html') && p !== page), 10000);
  await editor.waitForSelector('#app[data-ready="true"]', { timeout: 10000 });
  const info = await waitFor(() => editor.textContent('#info-text'));
  const dpr = await page.evaluate(() => devicePixelRatio);
  assert.equal(info, `${200 * dpr} × ${150 * dpr} px`);
  assert.equal(await page.$('#imagetoolkit-capture-overlay'), null);
  await editor.close();
  await page.close();
});

test('batch download from the panel saves every image without dialogs', async () => {
  await ui.bringToFront();
  await ui.evaluate(() => document.querySelector('.tab[data-tab="images"]').click());
  const countDownloads = () => sw.evaluate(() => chrome.downloads.search({}).then((d) => d.length));
  const before = await countDownloads();
  await ui.evaluate((b) => {
    setImages(['photo.png', 'wide.png', 'anim.gif'].map((n) => ({ src: b + n, width: 0, height: 0 })));
    toggleSelectAll();
    document.getElementById('action-format').value = 'png';
  }, base);
  assert.equal(await ui.textContent('#action-bar-count'), '3');
  await ui.click('#action-download');
  await waitFor(async () => /3/.test(await ui.textContent('#progress-text')) && !(await ui.isDisabled('#action-download')), 15000);
  assert.match(await ui.textContent('#progress-text'), /3\D+3/);
  await waitFor(async () => (await countDownloads()) >= before + 3);
});


// ---------- Regression tests for the second audit ----------

async function freshPanel() {
  await ui.bringToFront();
  await ui.reload();
  await ui.waitForSelector('#app[data-ready="true"]', { state: 'attached' });
}

test('preview actions follow the image, not its position, when the grid re-sorts', async () => {
  await freshPanel();
  await ui.evaluate((b) => setImages([
    { src: b + 'photo.png', width: 30, height: 20 },
    { src: b + 'wide.png', width: 40, height: 20 },
  ]), base);
  await ui.evaluate((b) => openPreview(b + 'wide.png'), base);
  // A late probe makes photo.png the largest image: the pixel sort puts it first.
  await ui.evaluate((b) => { const img = state.images.find((i) => i.src === b + 'photo.png'); img.width = 3000; img.height = 2000; updateDerived(img); applyFilters(); }, base);
  assert.equal(await ui.evaluate(() => state.filtered[0].src.split('/').pop()), 'photo.png');
  assert.equal(await ui.evaluate(() => currentPreview().src.split('/').pop()), 'wide.png');
  assert.match(await ui.textContent('#preview-meta'), /2\/2/);
  await ui.evaluate(() => closePreview());
});

test('reverse image search: off by default, then one engine opens at once and several offer a menu', async () => {
  await ui.evaluate(() => saveSettings({ enableGoogleLens: false, searchEngines: ['lens'] }));
  await freshPanel();
  const opened = () => ui.evaluate(() => window.__opened || []);
  await ui.evaluate(() => { chrome.tabs.create = (props) => { (window.__opened ||= []).push(props.url); return Promise.resolve({}); }; });
  await ui.evaluate((b) => setImages([{ src: b + 'photo.png', width: 30, height: 20 }, { src: 'data:image/png;base64,iVBORw0KGgo=', width: 1, height: 1 }]), base);
  assert.equal(await ui.evaluate(() => document.querySelector('.gcard [data-act="lens"]').hidden), true);
  // Settings: the switch shows the engines; the last one cannot be turned off.
  await ui.click('#tab-btn-settings');
  assert.equal(await ui.isVisible('#search-engines-row'), false);
  await ui.check('#setting-google-lens');
  assert.equal(await ui.isVisible('#search-engines-row'), true);
  assert.deepEqual(await ui.evaluate(() => [...document.querySelectorAll('#setting-search-engines .chip')].map((c) => `${c.textContent}:${c.getAttribute('aria-pressed')}`)),
    ['Google Lens:true', 'Bing:false', 'Yandex:false', 'TinEye:false', 'SauceNAO:false']);
  await ui.click('#setting-search-engines [data-engine="lens"]');
  assert.equal(await ui.getAttribute('#setting-search-engines [data-engine="lens"]', 'aria-pressed'), 'true');
  await ui.click('#tab-btn-images');
  // One engine: the card's button opens it directly, named in its title. Inline images cannot be searched.
  const cards = ui.locator('.gcard');
  assert.equal(await cards.nth(1).locator('[data-act="lens"]').evaluate((n) => n.hidden), true);
  const lens = cards.first().locator('[data-act="lens"]');
  assert.equal(await lens.getAttribute('title'), await ui.evaluate(() => t('menuSearchWith', ['Google Lens'])));
  await lens.evaluate((n) => n.click());
  assert.deepEqual(await opened(), [`https://lens.google.com/uploadbyurl?url=${encodeURIComponent(base + 'photo.png')}`]);
  // Several: a menu of the chosen ones, in a fixed order.
  await ui.click('#tab-btn-settings');
  await ui.click('#setting-search-engines [data-engine="tineye"]');
  await ui.click('#setting-search-engines [data-engine="bing"]');
  const stored = await waitFor(() => sw.evaluate(() => chrome.storage.sync.get('settings').then(({ settings }) => (settings.searchEngines?.length === 3 ? settings : null))));
  assert.deepEqual(stored.searchEngines, ['lens', 'bing', 'tineye']);
  await ui.click('#tab-btn-images');
  await lens.evaluate((n) => n.click());
  assert.deepEqual(await ui.evaluate(() => [...document.querySelectorAll('.menu [data-engine]')].map((n) => n.textContent)), ['Google Lens', 'Bing', 'TinEye']);
  await ui.click('.menu [data-engine="tineye"]');
  assert.equal((await opened()).pop(), `https://tineye.com/search?url=${encodeURIComponent(base + 'photo.png')}`);
  assert.equal(await ui.locator('.menu').count(), 0);
  // The preview's button offers the same menu, above the dialog.
  await ui.evaluate((b) => openPreview(b + 'photo.png'), base);
  await ui.click('#preview-lens');
  await ui.click('.menu [data-engine="bing"]');
  assert.match((await opened()).pop(), /^https:\/\/www\.bing\.com\/images\/search\?.*imgurl:http/);
  await ui.evaluate(() => closePreview());
  // The context menu is rebuilt with the engines (a submenu for several).
  assert.equal(await sw.evaluate(() => buildContextMenus().then(() => 'ok')), 'ok');
  await ui.evaluate(() => saveSettings({ enableGoogleLens: false, searchEngines: ['lens'] }));
});

test('the preview dialog keeps focus inside and makes the background inert', async () => {
  await freshPanel();
  await ui.evaluate((b) => setImages([{ src: b + 'photo.png', width: 30, height: 20 }]), base);
  await ui.evaluate((b) => openPreview(b + 'photo.png'), base);
  assert.equal(await ui.evaluate(() => document.querySelector('.views').hasAttribute('inert')), true);
  for (let i = 0; i < 12; i++) await ui.keyboard.press('Tab');
  assert.equal(await ui.evaluate(() => document.getElementById('preview-modal').contains(document.activeElement)), true);
  await ui.keyboard.press('Escape');
  assert.equal(await ui.evaluate(() => document.querySelector('.views').hasAttribute('inert')), false);
});

test('tabs follow the WAI-ARIA pattern (roving tabindex, arrow keys)', async () => {
  await freshPanel();
  await ui.focus('#tab-btn-images');
  await ui.keyboard.press('ArrowRight');
  assert.equal(await ui.evaluate(() => document.activeElement.id), 'tab-btn-tools');
  assert.equal(await ui.getAttribute('#tab-btn-tools', 'aria-selected'), 'true');
  assert.deepEqual(await ui.evaluate(() => [...document.querySelectorAll('.tab')].map((t) => t.tabIndex)), [-1, 0, -1]);
  await ui.keyboard.press('End');
  assert.equal(await ui.evaluate(() => document.activeElement.id), 'tab-btn-settings');
  await ui.keyboard.press('Home');
  assert.equal(await ui.evaluate(() => document.activeElement.id), 'tab-btn-images');
});

test('quick successive setting changes are all kept', async () => {
  await freshPanel();
  await ui.evaluate(() => Promise.all([saveSettings({ defaultQuality: 61 }), saveSettings({ theme: 'dark' }), saveSettings({ zipDefault: true })]));
  const stored = await ui.evaluate(() => chrome.storage.sync.get('settings').then((r) => r.settings));
  assert.equal(stored.defaultQuality, 61);
  assert.equal(stored.theme, 'dark');
  assert.equal(stored.zipDefault, true);
  await ui.evaluate(() => saveSettings({ theme: 'auto', zipDefault: false }));
});

test('a slow earlier source in Tools never overwrites the newer one', async () => {
  await freshPanel();
  await ui.evaluate((b) => { setToolSource(b + 'photo.png?delay=900', 'slow'); return setToolSource(b + 'wide.png', 'fast'); }, base);
  await new Promise((r) => setTimeout(r, 1500));
  assert.equal(await ui.textContent('#tool-preview-name'), 'fast');
  assert.equal(await ui.inputValue('#resize-url-w'), '40');
  assert.equal(await ui.evaluate(() => state.tool.src.split('/').pop()), 'wide.png');
});

test('local files over the size limit are refused before being read', async () => {
  await freshPanel();
  await ui.evaluate(() => loadToolFile(new File([new Uint8Array(ITK.MAX_IMAGE_BYTES + 1)], 'big.png', { type: 'image/png' })));
  assert.match(await ui.textContent('#toasts'), /40/);
  assert.equal(await ui.isHidden('#tool-preview'), true);
});

test('the format advisor in one window does not cancel another window', async () => {
  const other = await ctx.newPage();
  await other.goto(`chrome-extension://${id}/popup.html`);
  const [a, b] = await Promise.all([
    ui.evaluate((u) => chrome.runtime.sendMessage({ action: 'analyzeFormats', imageUrl: u }), base + 'photo.png?delay=300'),
    other.evaluate((u) => chrome.runtime.sendMessage({ action: 'analyzeFormats', imageUrl: u }), base + 'wide.png'),
  ]);
  assert.ok(a.results?.length === 3 && !a.superseded, JSON.stringify(a));
  assert.ok(b.results?.length === 3 && !b.superseded, JSON.stringify(b));
  await other.close();
});

test('hotlink-protected images still get their dimensions', async () => {
  await freshPanel();
  await ui.evaluate((b) => setImages([{ src: b + 'hotlink.png', width: 0, height: 0 }]), base);
  const dims = await waitFor(() => ui.evaluate(() => (state.images[0].width ? [state.images[0].width, state.images[0].height] : null)), 10000);
  assert.deepEqual(dims, [40, 20]);
});

test('a download without Content-Length stops at the size cap', async () => {
  const r = await send({ action: 'fetchAsDataUrl', imageUrl: base + 'huge' });
  assert.match(r.error, /too large/i);
  await new Promise((resolve) => setTimeout(resolve, 300));
  assert.ok(hugeBytesSent < 80 * 1024 * 1024, `server pushed ${hugeBytesSent} bytes`);
});

test('closing Save As for a ZIP ends quietly instead of reporting success', async () => {
  await freshPanel();
  await ui.evaluate((b) => {
    // Simulate the user closing the Save As dialog.
    const original = chrome.runtime.sendMessage.bind(chrome.runtime);
    chrome.runtime.sendMessage = (message, callback) => (message?.action === 'downloadBlob' ? callback({ cancelled: true }) : original(message, callback));
    setImages([{ src: b + 'photo.png', width: 30, height: 20 }]);
    toggleSelectAll();
  }, base);
  await ui.evaluate(() => batchDownload(true));
  assert.equal(await ui.textContent('#toasts'), '');
  assert.equal(await ui.isHidden('#batch-progress'), true);
});

test('Shift-click ranges use the anchor image, not a stale position', async () => {
  await freshPanel();
  await ui.evaluate((b) => {
    setImages(['anim.gif', 'logo.svg', 'photo.png', 'wide.png', 'noext'].map((n, i) => ({ src: b + n, width: 10 * (5 - i), height: 10 })));
    state.sort = 'position';
    applyFilters();
    const byName = (n) => state.images.find((i) => i.src === b + n);
    selectFromClick(byName('noext'), false);          // anchor at the end
    document.getElementById('filter-type').value = 'png';
    applyFilters();                                  // only photo.png and wide.png remain (noext is 'other')
    state.selected.clear();
    selectFromClick(byName('wide.png'), true);       // anchor is gone: acts as a plain click
  }, base);
  assert.deepEqual(await ui.evaluate(() => [...state.selected].map((s) => s.split('/').pop())), ['wide.png']);
});

test('editor: "Custom" after a fixed preset lets the output follow the crop again', async () => {
  await sw.evaluate((url) => openEditor(url), base + 'wide.png');
  const editor = await waitFor(() => ctx.pages().find((p) => p.url().includes('resize.html')));
  await editor.waitForSelector('.cropper-container', { timeout: 10000 });
  await editor.click('[data-preset="1080x1080"]');
  assert.equal(await editor.inputValue('#out-w'), '1080');
  await editor.click('[data-preset="custom"]');
  await editor.evaluate(() => editor.cropper.setData({ x: 0, y: 0, width: 32, height: 18 }));
  const out = [await editor.inputValue('#out-w'), await editor.inputValue('#out-h')].map(Number);
  assert.ok(Math.abs(out[0] / out[1] - 32 / 18) < 0.1, `output ${out} does not follow crop 32×18`);
  await editor.close();
});

test('inline SVG icons keep the colours the page paints them with', async () => {
  const page = await ctx.newPage();
  await page.goto(base + 'icons.html');
  const tabId = await sw.evaluate(async (url) => (await chrome.tabs.query({ url })).at(0).id, base + 'icons.html');
  const { images } = await send({ action: 'collectImages', tabId });
  const svgs = images.filter((i) => i.src.startsWith('data:image/svg+xml'))
    .map((i) => Buffer.from(i.src.split(',')[1], 'base64').toString('utf8'));
  assert.equal(svgs.length, 3);
  assert.ok(svgs.some((m) => /color:\s*rgb\(255, 0, 0\)/.test(m)), 'currentColor icon lost its colour');
  assert.ok(svgs.some((m) => m.includes('fill="rgb(0, 255, 0)"')), 'CSS fill was not kept');
  await page.close();
});

test('the "new images" banner counts only images the panel has not seen', async () => {
  const page = await ctx.newPage();
  await page.goto(base + 'page.html');
  const tabId = await sw.evaluate(async (url) => (await chrome.tabs.query({ url })).at(0).id, base + 'page.html');
  await ui.evaluate(() => {
    window.__newImages = 0;
    chrome.runtime.onMessage.addListener((m) => { if (m.action === 'newImagesAvailable') window.__newImages += m.count; });
  });
  await send({ action: 'collectImages', tabId });
  await page.evaluate((base) => {
    // Re-renders of known images, then one image the panel has never seen (twice).
    document.body.append(document.querySelector('img').cloneNode(true));
    document.querySelector('img[src="photo.png"]').setAttribute('src', 'photo.png');
    for (let i = 0; i < 2; i++) { const img = new Image(); img.src = base + 'noext'; document.body.append(img); }
  }, base);
  await waitFor(() => ui.evaluate(() => window.__newImages > 0));
  await new Promise((r) => setTimeout(r, 1200));
  assert.equal(await ui.evaluate(() => window.__newImages), 1);
  await page.close();
});

test('editor: crop and output sizes use the same rounding', async () => {
  await sw.evaluate((url) => openEditor(url), base + 'wide.png');
  const editor = await waitFor(() => ctx.pages().find((p) => p.url().includes('resize.html')));
  await editor.waitForSelector('.cropper-container', { timeout: 10000 });
  const [data, shown] = await editor.evaluate(async () => {
    editor.cropper.setData({ x: 0.6, y: 0.4, width: 20.8, height: 10.3 });
    await new Promise((r) => setTimeout(r, 50));
    const d = editor.cropper.getData(true);
    const v = (id) => Number(document.getElementById(id).value);
    return [[d.width, d.height], [v('crop-w'), v('crop-h'), v('out-w'), v('out-h')]];
  });
  assert.deepEqual(shown, [...data, ...data]);
  await editor.close();
});

// ---------- Release hardening ----------
const countDownloadsAll = () => sw.evaluate(() => chrome.downloads.search({}).then((d) => d.length));
const tabIdOf = (url) => sw.evaluate(async (u) => (await chrome.tabs.query({ url: u })).at(0).id, url);
// A screenshot shows what the window really displays: it must be at least as large as the
// emulated viewport, or the bottom of each screen is never visible.
async function screenPage(name, width = 800, height = 600) {
  const page = await ctx.newPage();
  await page.goto(base + name);
  // In headless Chromium the window becomes the viewport's size. It sometimes ends up smaller
  // than asked (seen in CI: a capture 461 px tall for a 600 px viewport): it is checked, and
  // sized again until it holds the whole viewport.
  for (let attempt = 0; ; attempt++) {
    const shown = await sw.evaluate(async (u) => {
      const tab = (await chrome.tabs.query({ url: u })).at(0);
      const win = await chrome.windows.update(tab.windowId, { left: 0, top: 0, width: 1200, height: 1000, state: 'normal' }).catch((e) => e.message);
      return win;
    }, base + name);
    if (typeof shown === 'string') throw new Error(shown);
    await page.setViewportSize({ width, height });
    const fits = await waitFor(() => sw.evaluate(async ({ u, w, h }) => {
      const tab = (await chrome.tabs.query({ url: u })).at(0);
      const win = await chrome.windows.get(tab.windowId);
      return win.width >= w && win.height >= h;
    }, { u: base + name, w: width, h: height }), 1000).catch(() => false);
    if (fits) return page;
    if (attempt >= 3) throw new Error(`the window for ${name} stays smaller than ${width} × ${height}`);
  }
}

test('scan payload is bounded: an oversized inline image is skipped and the total stays in budget', async () => {
  const page = await ctx.newPage();
  await page.goto(base + 'heavy.html');
  const { images, truncated } = await send({ action: 'collectImages', tabId: await tabIdOf(base + 'heavy.html') });
  const inline = images.filter((i) => i.src.startsWith('data:'));
  const limits = await ui.evaluate(() => ({ item: ITK.SCAN_MAX_ITEM_CHARS, total: ITK.SCAN_MAX_TOTAL_CHARS }));
  assert.equal(truncated, true);
  assert.ok(!inline.some((i) => i.alt === 'h0'), 'the 9 MiB image is larger than one scan item');
  assert.ok(inline.every((i) => i.src.length <= limits.item));
  assert.ok(inline.reduce((n, i) => n + i.src.length, 0) <= limits.total);
  assert.ok(inline.length >= 3 && inline.length < 5, `kept ${inline.length} of the 6 MiB images`);
  await page.close();
});

test('size probing has one byte budget for all images of a request', async () => {
  traffic.nolenBytes = 0; traffic.nolenGets = 0;
  const urls = Array.from({ length: 60 }, (_, i) => `${base}nolen/${i}.png`);
  const sizes = await send({ action: 'probeImageSizes', urls });
  // Without the budget every body would be read: 60 GETs, 60 MiB.
  assert.ok(traffic.nolenBytes < 20 * MiB, `read ${(traffic.nolenBytes / MiB).toFixed(1)} MiB`);
  assert.ok(traffic.nolenGets < 30, `${traffic.nolenGets} body downloads`);
  assert.ok(Object.values(sizes).every((v) => v === MiB), 'sizes that were measured are right');
});

test('hotlink fallback for previews and dimensions has a per-scan budget, reset by a new scan', async () => {
  // The panel's own first scan must be over, or it would reset the budget mid-test.
  await waitFor(() => ui.evaluate(() => document.getElementById('grid-loading').hidden));
  traffic.hotBytes = 0; traffic.hotGets = 0;
  await ui.evaluate((b) => {
    resetViaExtension();
    // Known file sizes: no size probes, so every whole-body GET is a preview/dimension fallback.
    setImages(Array.from({ length: 80 }, (_, i) => ({ src: `${b}hot/${i}.png`, width: 0, height: 0, fileSize: 1 })));
  }, base);
  const limits = await ui.evaluate(() => ({ ...LIMITS }));
  // Settled = the budget is spent, or nothing new for 2 s.
  let last = -1, since = Date.now();
  await waitFor(async () => {
    if (traffic.hotGets !== last) { last = traffic.hotGets; since = Date.now(); }
    return traffic.hotGets >= limits.fallbackFetches || (last > 0 && Date.now() - since > 2000);
  }, 30000);
  await new Promise((r) => setTimeout(r, 1500)); // anything over budget would arrive now
  assert.ok(traffic.hotGets <= limits.fallbackFetches, `${traffic.hotGets} fallback downloads`);
  assert.ok(traffic.hotBytes <= limits.fallbackBytes, `${(traffic.hotBytes / MiB).toFixed(1)} MiB`);
  assert.equal(await ui.evaluate(() => viaExtensionBudget.fetches <= 0 || viaExtensionBudget.bytes <= 0), true);
  await ui.evaluate(() => { resetViaExtension(); setImages([]); });
  assert.equal(await ui.evaluate(() => viaExtension.size), 0);
});

test('the preview byte budget is reserved up front: concurrent downloads never exceed it', async () => {
  await waitFor(() => ui.evaluate(() => document.getElementById('grid-loading').hidden));
  traffic.hotBytes = 0; traffic.hotGets = 0;
  // 3 MiB in total, 1 MiB per download, 1 MiB images and 4 downloads in parallel: without a
  // reservation, four start against the same untouched 3 MiB.
  await ui.evaluate((b) => {
    Object.assign(LIMITS, { fallbackBytes: 3 * 1024 * 1024, fallbackItemBytes: 1024 * 1024 });
    resetViaExtension();
    setImages(Array.from({ length: 12 }, (_, i) => ({ src: `${b}hot/r${i}.png`, width: 0, height: 0, fileSize: 1 })));
  }, base);
  let last = -1, since = Date.now();
  await waitFor(async () => {
    if (traffic.hotGets !== last) { last = traffic.hotGets; since = Date.now(); }
    return last > 0 && Date.now() - since > 2000;
  }, 30000);
  assert.ok(traffic.hotBytes <= 3 * MiB, `${(traffic.hotBytes / MiB).toFixed(1)} MiB downloaded`);
  assert.equal(traffic.hotGets, 3);
  await ui.evaluate(() => {
    Object.assign(LIMITS, { fallbackBytes: 48 * 1024 * 1024, fallbackItemBytes: 8 * 1024 * 1024 });
    resetViaExtension();
    setImages([]);
  });
});

test('ZIP refuses an oversized selection before and during the batch, with no download', async () => {
  const before = await countDownloadsAll();
  await ui.evaluate((b) => {
    LIMITS.zipBytes = 50; // smaller than the first file
    document.getElementById('toasts').replaceChildren();
    switchTab('images');
    setImages(['photo.png', 'wide.png', 'anim.gif'].map((n) => ({ src: b + n, width: 10, height: 10, fileSize: 0 })));
    state.images.forEach((i) => state.selected.add(i.src));
  }, base);
  await ui.evaluate(() => batchDownload(true));
  assert.match(await ui.textContent('#toasts'), /ZIP/);
  // Known sizes already over the limit: refused without processing anything. Grid thumbnails
  // of the same URLs may still be loading, so only the extension's own fetches count.
  const processed = fetchHits.get('photo.png') || 0;
  await ui.evaluate(() => { document.getElementById('toasts').replaceChildren(); state.images.forEach((i) => { i.fileSize = 1000; }); return batchDownload(true); });
  assert.match(await ui.textContent('#toasts'), /ZIP/);
  assert.equal(fetchHits.get('photo.png') || 0, processed);
  assert.equal(await countDownloadsAll(), before);
  await ui.evaluate(() => { LIMITS.zipBytes = 256 * 1024 * 1024; state.selected.clear(); setImages([]); });
});

test('large outputs skip the base64 message and still download completely', async () => {
  const result = await ui.evaluate(async () => {
    const small = await ITK.ui.saveBlob(new Blob([new Uint8Array(1024)], { type: 'application/zip' }), 'small-test.zip', false);
    const big = await ITK.ui.saveBlob(new Blob([new Uint8Array(37 * 1024 * 1024)], { type: 'application/zip' }), 'big-test.zip', false);
    return { small: small.via, big: big.via, id: big.downloadId };
  });
  assert.deepEqual([result.small, result.big], ['data', 'blob']);
  const item = await waitFor(() => sw.evaluate(async (id) => {
    const [d] = await chrome.downloads.search({ id });
    return d && d.state !== 'in_progress' ? d : null;
  }, result.id), 20000);
  assert.equal(item.state, 'complete');
  assert.equal(item.fileSize, 37 * MiB);
});

test('a 24 px icon with a 960-unit viewBox is 24×24, not 960×960, and is not "large"', async () => {
  const page = await ctx.newPage();
  await page.goto(base + 'icons.html');
  const { images } = await send({ action: 'collectImages', tabId: await tabIdOf(base + 'icons.html') });
  const svgs = images.filter((i) => i.src.startsWith('data:image/svg+xml'));
  assert.equal(svgs.length, 3, 'three visible icons; the hidden sprite sheet is not an image');
  assert.ok(svgs.every((i) => i.width === 24 && i.height === 24), JSON.stringify(svgs.map((i) => [i.width, i.height])));
  const material = svgs.find((i) => Buffer.from(i.src.split(',')[1], 'base64').toString().includes('-960'));
  assert.match(Buffer.from(material.src.split(',')[1], 'base64').toString(), /width="24" height="24"/);
  const inLarge = await ui.evaluate((list) => {
    setImages(list);
    document.getElementById('filter-size').value = 'large';
    applyFilters();
    const n = state.filtered.length;
    document.getElementById('filter-size').value = 'all';
    applyFilters();
    setImages([]);
    return n;
  }, svgs);
  assert.equal(inLarge, 0);
  await page.close();
});

test('sizes over the limit are refused at the privileged boundary, with zero downloads', async () => {
  const before = await countDownloadsAll();
  const saved = await send({ action: 'processAndSave', imageUrl: base + 'photo.png', instructions: { format: 'png', width: 20000, saveAs: false, silent: true } });
  assert.match(saved.error || '', /too large/);
  const cropped = await send({ action: 'processAndReturnData', imageUrl: base + 'photo.png', instructions: { format: 'png', cropWidth: 20000, cropHeight: 500 } });
  assert.match(cropped.error || '', /too large/);
  assert.equal(await countDownloadsAll(), before);
});

test('editor: a manual output size follows the crop shape and the canvas matches the fields', async () => {
  await sw.evaluate((url) => openEditor(url), base + 'wide.png');
  const editor = await waitFor(() => ctx.pages().find((p) => p.url().includes('resize.html')));
  await editor.waitForSelector('.cropper-container', { timeout: 10000 });
  const run = (steps) => editor.evaluate(async (steps) => {
    const out = [];
    for (const step of steps) {
      if (step.crop) editor.cropper.setData(step.crop);
      if (step.preset) document.querySelector(`[data-preset="${step.preset}"]`).click();
      if (step.unlock) document.getElementById('btn-lock').click();
      if (step.type) { const f = document.getElementById(step.type[0]); f.value = String(step.type[1]); f.dispatchEvent(new Event('input')); }
      await new Promise((r) => setTimeout(r, 30));
    }
    const shown = [+document.getElementById('out-w').value, +document.getElementById('out-h').value];
    const canvas = croppedCanvas('png');
    out.push(shown, [canvas.width, canvas.height]);
    return out;
  }, steps);
  // Typed width, then a square crop: the height follows, and the file is exactly that size.
  let [shown, canvas] = await run([{ crop: { x: 0, y: 0, width: 32, height: 18 } }, { type: ['out-w', 16] }, { crop: { x: 0, y: 0, width: 20, height: 20 } }]);
  assert.deepEqual(shown, [16, 16]);
  assert.deepEqual(canvas, shown);
  // Typed height keeps the height.
  [shown, canvas] = await run([{ type: ['out-h', 10] }, { crop: { x: 0, y: 0, width: 40, height: 20 } }]);
  assert.deepEqual(shown, [20, 10]);
  assert.deepEqual(canvas, shown);
  // Fixed preset, then unlock and reshape the crop: width kept, height follows, no stretch.
  [shown, canvas] = await run([{ preset: '1080x1080' }, { unlock: true }, { crop: { x: 0, y: 0, width: 40, height: 20 } }]);
  assert.deepEqual(shown, [1080, 540]);
  assert.deepEqual(canvas, shown);
  await editor.close();
});

test('area capture: a crop failure reports an error and never opens the whole screenshot', async () => {
  const page = await ctx.newPage();
  await page.goto(base + 'page.html');
  await page.bringToFront();
  const editors = () => ctx.pages().filter((p) => p.url().includes('view.html')).length;
  const before = editors();
  for (const rect of [{ x: 1e6, y: 1e6, width: 50, height: 50 }, { x: 0, y: 0, width: NaN, height: 10 }]) {
    const result = await sw.evaluate(async ({ url, rect }) => {
      const [tab] = await chrome.tabs.query({ url });
      const [injection] = await chrome.scripting.executeScript({
        target: { tabId: tab.id },
        func: (r) => new Promise((resolve) => chrome.runtime.sendMessage({ action: 'captureSelection', rect: r }, resolve)),
        args: [rect],
      });
      return injection.result;
    }, { url: base + 'page.html', rect });
    assert.ok(result?.error, JSON.stringify(result));
  }
  await new Promise((r) => setTimeout(r, 500));
  assert.equal(editors(), before);
  await page.close();
});

test('upgrade: the 2.3.5 editor hand-off key is removed, idempotently', async () => {
  const left = await sw.evaluate(async () => {
    await chrome.storage.local.set({ _resizeImageUrl: 'data:image/png;base64,AAAA', keep: 1 });
    await cleanupLegacyStorage();
    await cleanupLegacyStorage();
    const r = await chrome.storage.local.get(null);
    await chrome.storage.local.remove('keep');
    return r;
  });
  assert.equal(left._resizeImageUrl, undefined);
  assert.equal(left.keep, 1);
});

test('advisor: a new source hides the previous figures at once and the old answer never shows', async () => {
  await ui.evaluate(() => switchTab('tools'));
  await ui.evaluate((u) => setToolSource(u, 'a.png'), base + 'photo.png?delay=600');
  await waitFor(() => ui.evaluate(() => !document.getElementById('format-advisor').hidden));
  // B loads slowly, so its own analysis starts late; A must already be gone.
  ui.evaluate((u) => setToolSource(u, 'b.png'), base + 'wide.png?delay=1500');
  await new Promise((r) => setTimeout(r, 50));
  const midway = await ui.evaluate(() => ({ hidden: document.getElementById('format-advisor').hidden, bars: document.getElementById('advisor-sizes').children.length }));
  assert.deepEqual(midway, { hidden: true, bars: 0 });
  await new Promise((r) => setTimeout(r, 900)); // A's analysis would have finished by now
  assert.equal(await ui.evaluate(() => document.getElementById('advisor-sizes').children.length), 0);
  await waitFor(() => ui.evaluate(() => document.getElementById('advisor-sizes').children.length > 0), 15000);
  await ui.evaluate(() => clearToolSource());
});

test('radio groups: named, one Tab stop, arrows change the option', async () => {
  await ui.evaluate(() => switchTab('tools'));
  const info = await ui.evaluate(async () => {
    const group = document.getElementById('convert-format');
    const label = document.getElementById(group.getAttribute('aria-labelledby'))?.textContent.trim();
    const stops = () => [...group.querySelectorAll('[role="radio"]')].filter((r) => r.tabIndex === 0).map((r) => r.dataset.value);
    const before = stops();
    group.querySelector('[tabindex="0"]').focus();
    return { label, before };
  });
  assert.ok(info.label);
  assert.equal(info.before.length, 1);
  await ui.keyboard.press('ArrowRight');
  const after = await ui.evaluate(() => {
    const group = document.getElementById('convert-format');
    const checked = [...group.querySelectorAll('[aria-checked="true"]')].map((r) => r.dataset.value);
    return { checked, focused: document.activeElement.dataset.value, stops: [...group.querySelectorAll('[tabindex="0"]')].length };
  });
  assert.equal(after.checked.length, 1);
  assert.equal(after.focused, after.checked[0]);
  assert.notEqual(after.checked[0], info.before[0]);
  assert.equal(after.stops, 1);
});

test('the image grid is one Tab stop with arrow-key navigation inside it', async () => {
  await ui.evaluate((b) => { switchTab('images'); setImages(Array.from({ length: 60 }, (_, i) => ({ src: `${b}photo.png?n=${i}`, width: 30, height: 20 }))); }, base);
  const stops = await ui.evaluate(() => [...document.querySelectorAll('#image-grid [tabindex]')].filter((n) => n.tabIndex >= 0).length);
  assert.equal(stops, 1);
  await ui.evaluate(() => document.querySelector('#image-grid .gcard[tabindex="0"]').focus());
  await ui.keyboard.press('ArrowRight');
  const moved = await ui.evaluate(() => ({ idx: [...document.getElementById('image-grid').children].indexOf(document.activeElement), stops: document.querySelectorAll('#image-grid [tabindex="0"]').length }));
  assert.deepEqual(moved, { idx: 1, stops: 1 });
  await ui.keyboard.press('Tab');
  assert.equal(await ui.evaluate(() => document.getElementById('image-grid').contains(document.activeElement)), false);
  await ui.evaluate(() => setImages([]));
});

test('live observer: inline SVG, inline-style backgrounds and <picture> sources count as new', async () => {
  const page = await ctx.newPage();
  await page.goto(base + 'page.html');
  const tabId = await tabIdOf(base + 'page.html');
  await ui.evaluate(() => {
    window.__observed = 0;
    chrome.runtime.onMessage.addListener((m) => { if (m.action === 'newImagesAvailable') window.__observed += m.count; });
  });
  await send({ action: 'collectImages', tabId });
  await page.evaluate((b) => {
    document.body.insertAdjacentHTML('beforeend',
      '<svg width="20" height="20" viewBox="0 0 20 20"><circle cx="10" cy="10" r="9" fill="teal"/></svg>'
      + `<div style="width:40px;height:40px;background-image:url(${b}hotlink.png)"></div>`
      + `<picture><source srcset="${b}noext"><img src="${b}photo.png"></picture>`);
  }, base);
  await waitFor(() => ui.evaluate(() => window.__observed > 0));
  await new Promise((r) => setTimeout(r, 1200));
  assert.equal(await ui.evaluate(() => window.__observed), 3);
  await page.close();
});

test('transparency in a small area of a large image is detected', async () => {
  const holey = await send({ action: 'analyzeFormats', imageUrl: base + 'holey.png' });
  assert.equal(holey.hasAlpha, true);
  const opaque = await send({ action: 'analyzeFormats', imageUrl: base + 'photo.png' });
  assert.equal(opaque.hasAlpha, false);
});

// ---------- Context menu: "Save as PNG/JPG/WebP/AVIF" ----------
// The native menu cannot be clicked headless, so the real onClicked listener is dispatched
// with the info Chrome would pass (srcUrl = the image's current URL). Save As is turned off
// because a file dialog cannot be answered headless.
let menuPage;
async function openMenuPage() {
  if (menuPage) return menuPage;
  FIXTURES['photo.jpg'] = Buffer.from((await ui.evaluate(() => {
    const c = document.createElement('canvas'); c.width = 48; c.height = 32;
    const g = c.getContext('2d', { willReadFrequently: true }); g.fillStyle = '#0080ff'; g.fillRect(0, 0, 48, 32);
    return c.toDataURL('image/jpeg', 0.9);
  })).split(',')[1], 'base64');
  await ctx.addCookies([{ name: 'itk', value: '1', url: base }]);
  menuPage = await ctx.newPage();
  await menuPage.goto(base + 'menu.html');
  await menuPage.waitForFunction(() => [...document.images].every((im) => im.complete && im.naturalWidth > 0));
  return menuPage;
}

const MAGIC = {
  jpeg: (b) => b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff,
  png: (b) => b.subarray(0, 4).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47])),
  webp: (b) => b.toString('latin1', 0, 4) === 'RIFF' && b.toString('latin1', 8, 12) === 'WEBP',
};

async function saveFromMenu(imageId, fmt) {
  const page = await openMenuPage();
  const srcUrl = await page.evaluate((i) => document.getElementById(i).currentSrc, imageId);
  return sw.evaluate(async ({ srcUrl, fmt, pageUrl }) => {
    const { settings = {} } = await chrome.storage.sync.get('settings');
    await chrome.storage.sync.set({ settings: { ...settings, saveAs: false, showNotification: true } });
    const create = chrome.notifications.create;
    const notes = [];
    chrome.notifications.create = (...args) => { notes.push(args.find((a) => a && typeof a === 'object').message); };
    const known = new Set((await chrome.downloads.search({})).map((d) => d.id));
    try {
      const [tab] = await chrome.tabs.query({ url: pageUrl });
      chrome.contextMenus.onClicked.dispatch({ menuItemId: `save-as-${fmt}`, srcUrl, mediaType: 'image', pageUrl, frameId: 0 }, tab);
      for (let i = 0; i < 100; i++) {
        const d = (await chrome.downloads.search({})).find((x) => !known.has(x.id) && x.state !== 'in_progress');
        if (d) return { srcUrl, notes, download: { path: d.filename, state: d.state, error: d.error || null, mime: d.mime } };
        if (notes.length && !notes.some((n) => /→/.test(n))) return { srcUrl, notes, download: null };
        await new Promise((r) => setTimeout(r, 100));
      }
      return { srcUrl, notes, download: null };
    } finally {
      chrome.notifications.create = create;
      await chrome.storage.sync.set({ settings });
    }
  }, { srcUrl, fmt, pageUrl: base + 'menu.html' });
}

async function assertSaved(imageId, fmt, produced) {
  const r = await saveFromMenu(imageId, fmt);
  assert.ok(r.download, `${imageId} → ${fmt}: no download (${r.srcUrl.slice(0, 40)}): ${JSON.stringify(r.notes)}`);
  assert.equal(r.download.state, 'complete', JSON.stringify(r.download));
  const bytes = fs.readFileSync(r.download.path);
  assert.ok(MAGIC[produced](bytes), `${imageId} → ${fmt}: the file is not ${produced}`);
  assert.ok(!r.notes.some((n) => /fail/i.test(n)), JSON.stringify(r.notes));
}

test('context menu: HTTP PNG → JPG', () => assertSaved('png', 'jpg', 'jpeg'));
test('context menu: PNG → PNG', () => assertSaved('png', 'png', 'png'));
test('context menu: PNG → WebP', () => assertSaved('png', 'webp', 'webp'));
test('context menu: PNG → AVIF falls back to a real WebP file', () => assertSaved('png', 'avif', 'webp'));
test('context menu: JPEG → PNG', () => assertSaved('jpg', 'png', 'png'));
test('context menu: data:image/png → JPG', () => assertSaved('data', 'jpg', 'jpeg'));
test('context menu: an image that needs the site cookie → JPG', () => assertSaved('cookie', 'jpg', 'jpeg'));
test('context menu: URL without extension but an image MIME → JPG', () => assertSaved('typed', 'jpg', 'jpeg'));
test('context menu: PNG served as application/octet-stream → JPG', () => assertSaved('octet', 'jpg', 'jpeg'));
test('context menu: PNG served as text/plain → JPG', () => assertSaved('mislabel', 'jpg', 'jpeg'));

// Images a page builds with its own script have a blob: URL; the extension can read it.
test('context menu: a blob: image created by the page → JPG', async () => {
  const page = await openMenuPage();
  assert.match(await page.evaluate(() => document.getElementById('blob').currentSrc), /^blob:http:\/\//);
  await assertSaved('blob', 'jpg', 'jpeg');
});

test('blob: images also copy and open in the editor (same fetch path)', async () => {
  const page = await openMenuPage();
  const blobUrl = await page.evaluate(() => document.getElementById('blob').currentSrc);
  await ctx.grantPermissions(['clipboard-read', 'clipboard-write'], { origin: base.slice(0, -1) });
  await page.bringToFront();
  const copied = await sw.evaluate(async ({ url, image }) => {
    const [tab] = await chrome.tabs.query({ url });
    return copyImageUrl(image, tab.id, { showNotification: false });
  }, { url: base + 'menu.html', image: blobUrl });
  assert.deepEqual(copied, { success: true });
  const types = await page.evaluate(async () => (await navigator.clipboard.read()).flatMap((item) => item.types));
  assert.ok(types.includes('image/png'), `clipboard has ${types}`);
  // The editor loads its source through this message.
  const r = await send({ action: 'fetchAsDataUrl', imageUrl: blobUrl });
  assert.match(r.dataUrl || '', /^data:image\/png;base64,/, JSON.stringify(r).slice(0, 120));
  assert.equal(r.size, FIXTURES['wide.png'].length);
});

// Known limitation (same in 2.3.5): the extension's request carries no Referer, so a
// Referer-based hotlink rule refuses it. It must fail clearly and save nothing.
test('context menu: a Referer-protected image fails with a clear error and no file', async () => {
  const r = await saveFromMenu('referer', 'jpg');
  assert.equal(r.download, null);
  assert.ok(r.notes.some((n) => /HTTP 403/.test(n)), JSON.stringify(r.notes));
});

// ---------- 2.4.1 ----------

test('page outlines follow the panel: gone when it moves to another tab or closes', async () => {
  const page = await ctx.newPage();
  await page.goto(base + 'page.html');
  const tabId = await tabIdOf(base + 'page.html');
  const outlined = () => page.evaluate(() => document.querySelectorAll('[data-imagetoolkit-selected]').length);
  const styled = () => page.evaluate(() => !!document.getElementById('imagetoolkit-highlight-style'));

  const panel = await ctx.newPage();
  await panel.goto(`chrome-extension://${id}/popup.html`);
  await panel.waitForSelector('#app[data-ready="true"]', { state: 'attached' });
  const select = () => panel.evaluate(async ({ tabId, src }) => {
    state.tabId = tabId;
    await scan();
    state.selected.add(src);
    updateSelectionUI();
  }, { tabId, src: base + 'photo.png' });

  await select();
  await waitFor(async () => (await outlined()) === 1);
  // The panel follows another tab: the page it left is cleaned up.
  await panel.evaluate(() => { state.tabId = -1; updateSelectionUI(); });
  await waitFor(async () => (await outlined()) === 0 && !(await styled()));

  await select();
  await waitFor(async () => (await outlined()) === 1);
  await panel.close();
  await waitFor(async () => (await outlined()) === 0 && !(await styled()));
  await page.close();
});

test('closing the editor tab forgets the handed-off image', async () => {
  const known = new Set(ctx.pages());
  await sw.evaluate((url) => openEditor(url), base + 'wide.png');
  const editor = await waitFor(() => ctx.pages().find((p) => !known.has(p) && p.url().includes('resize.html')));
  await editor.waitForSelector('.cropper-container', { timeout: 10000 });
  const key = new URL(editor.url()).searchParams.get('key');
  assert.equal(await sw.evaluate((k) => ITK.handoff.get(k), key), base + 'wide.png');
  await editor.close();
  await waitFor(() => sw.evaluate((k) => ITK.handoff.get(k).then((v) => v == null), key));
});

test('a large download completes even when the page that started it closes at once', async () => {
  const page = await ctx.newPage();
  await page.goto(`chrome-extension://${id}/popup.html`);
  await page.waitForSelector('#app[data-ready="true"]', { state: 'attached' });
  const res = await page.evaluate(() => ITK.ui.saveBlob(new Blob([new Uint8Array(37 * 1024 * 1024)], { type: 'application/zip' }), 'closing-test.zip', false));
  assert.equal(res.via, 'blob');
  await page.close();
  const item = await waitFor(() => sw.evaluate(async (downloadId) => {
    const [d] = await chrome.downloads.search({ id: downloadId });
    return d && d.state !== 'in_progress' ? d : null;
  }, res.downloadId), 20000);
  assert.equal(item.state, 'complete');
  assert.equal(item.fileSize, 37 * MiB);
  // The file was taken out of the handoff store once the offscreen document picked it up.
  assert.equal(await sw.evaluate(() => new Promise((resolve) => {
    const req = indexedDB.open('imagetoolkit');
    req.onsuccess = () => {
      const all = req.result.transaction('handoff').objectStore('handoff').getAll();
      all.onsuccess = () => { resolve(all.result.filter((e) => e.value instanceof Blob).length); req.result.close(); };
    };
  })), 0);
});

test('a page with no images resets the count and "Select all" acts on nothing', async () => {
  await freshPanel();
  await ui.evaluate((b) => setImages([{ src: b + 'photo.png', width: 30, height: 20 }, { src: b + 'wide.png', width: 40, height: 20 }]), base);
  await ui.evaluate(() => setImages([], 'restricted'));
  assert.match(await ui.textContent('#grid-count'), /^0\b/);
  await ui.evaluate(() => toggleSelectAll());
  assert.equal(await ui.evaluate(() => state.selected.size), 0);
  assert.equal(await ui.isHidden('#action-bar'), true);
});

test('files without a name in their URL keep their own name when saved from Tools', async () => {
  const res = await ui.evaluate(async (b) => {
    const blob = await (await fetch(b + 'photo.png')).blob();
    const dataUrl = await ITK.ui.blobToDataUrl(blob);
    return chrome.runtime.sendMessage({ action: 'processAndSave', imageUrl: dataUrl, instructions: { format: 'png', saveAs: false, silent: true, sourceName: 'holiday.photo.png' } });
  }, base);
  assert.equal(res.filename, 'holiday.photo.png');
});

test('editor presets: groups can be hidden and your own sizes added, used and removed', async () => {
  await freshPanel();
  await ui.evaluate(() => switchTab('settings'));
  // Hide two groups and add a preset from the Settings card.
  await ui.click('#preset-group-tmdb');
  await ui.click('#preset-group-social');
  await ui.fill('#preset-name', 'Blog cover');
  await ui.fill('#preset-w', '1200');
  await ui.fill('#preset-h', '630');
  await ui.click('#preset-form button[type="submit"]');
  // Invalid input is refused, nothing is added.
  await ui.fill('#preset-name', 'Broken');
  await ui.fill('#preset-w', '0');
  await ui.fill('#preset-h', '10');
  await ui.click('#preset-form button[type="submit"]');
  const saved = await waitFor(() => ui.evaluate(() => chrome.storage.sync.get('settings').then(({ settings }) =>
    settings.customPresets?.length && settings.presetGroups?.social === false ? settings : null)));
  assert.deepEqual(saved.customPresets, [{ name: 'Blog cover', w: 1200, h: 630 }]);
  assert.equal(saved.presetGroups.tmdb, false);
  assert.equal(await ui.locator('#custom-presets .preset-item').count(), 1);

  const known = new Set(ctx.pages());
  await sw.evaluate((url) => openEditor(url), base + 'wide.png');
  const editor = await waitFor(() => ctx.pages().find((p) => !known.has(p) && p.url().includes('resize.html')));
  await editor.waitForSelector('.cropper-container', { timeout: 10000 });
  const visible = await editor.evaluate(() => [...document.querySelectorAll('details.panel')].filter((d) => !d.hidden).map((d) => d.dataset.group || d.id));
  assert.deepEqual(visible, ['custom-presets-panel', 'ratio', 'common', 'tvdb']);
  await editor.click('#custom-presets [data-preset="1200x630"]');
  assert.deepEqual([await editor.inputValue('#out-w'), await editor.inputValue('#out-h')], ['1200', '630']);
  await editor.close();

  // Remove it again and restore the groups.
  await ui.click('#custom-presets .preset-item button');
  await ui.click('#preset-group-tmdb');
  await ui.click('#preset-group-social');
  const restored = await waitFor(() => ui.evaluate(() => chrome.storage.sync.get('settings').then(({ settings }) =>
    !settings.customPresets?.length && settings.presetGroups?.social === true && settings.presetGroups?.tmdb === true ? settings : null)));
  assert.ok(restored);
  assert.equal(await ui.isVisible('#custom-presets-empty'), true);
});

test('files are named after the name the server gives, the URL query or the alt text when the URL has only a hash', async () => {
  const save = (imageUrl, extra = {}) => send({ action: 'processAndSave', imageUrl, instructions: { format: 'png', saveAs: false, silent: true, filenamePattern: 'original', subfolder: '', ...extra } });
  const disposition = await save(base + 'dl/8f14e45fceea167a5a36dedd4bea2543', { altText: 'Praia' });
  // Saved as named; without accents only where the system refuses them (no UTF-8 locale).
  assert.match(disposition.filename, /^p[oô]r-do-sol\.png$/, JSON.stringify(disposition));
  assert.equal(await sw.evaluate(() => ITK.buildFilename('https://a.test/dl/8f14e45fceea167a5a36dedd4bea2543', { format: 'png', serverName: 'pôr-do-sol.png' })), 'pôr-do-sol.png');
  assert.equal((await save(base + 'download?id=5', { format: 'jpeg' })).filename, 'harbour-at-night.jpg');
  assert.equal((await save(base + 'image?url=%2Fphotos%2Fsunset-beach.png&w=640')).filename, 'sunset-beach.png');
  assert.equal((await save(base + 'wide.png?v=1', { altText: 'Ignored' })).filename, 'wide.png');
  // The panel passes the alt text; the 'icon'/'meta' source markers are never names.
  await freshPanel();
  assert.equal(await ui.evaluate(() => buildInstructions('png', { src: 'x', alt: 'Pôr do sol' }).altText), 'Pôr do sol');
  assert.equal(await ui.evaluate(() => buildInstructions('png', { src: 'x', alt: 'icon' }).altText), undefined);
});

test('filename template: chips insert variables, preview matches, downloads and ZIP use it', async () => {
  await freshPanel();
  await ui.evaluate(() => switchTab('settings'));
  await ui.selectOption('#setting-filename', 'template');
  assert.equal(await ui.isVisible('#template-row'), true);
  await ui.fill('#setting-template', 'shots/');
  await ui.click('#template-tokens .token:has-text("{name}")');
  await ui.click('#template-tokens .token:has-text("{index}")');
  assert.equal(await ui.inputValue('#setting-template'), 'shots/{name}{index}');
  await ui.fill('#setting-template', 'shots/{name}_{width}x{height}_{index}');
  await ui.dispatchEvent('#setting-template', 'change');
  assert.match(await ui.textContent('#template-preview'), /shots\/sunset_1920x1080_001\.\w+/);
  await waitFor(() => ui.evaluate(() => chrome.storage.sync.get('settings').then(({ settings }) => settings.filenameTemplate === 'shots/{name}_{width}x{height}_{index}')));

  // A single download: real size of the produced image, no index outside a batch.
  const single = await send({ action: 'processAndSave', imageUrl: base + 'wide.png', instructions: { format: 'png', saveAs: false, silent: true } });
  assert.equal(single.filename, 'shots/wide_40x20.png');

  // ZIP entries follow the template and never collide.
  const names = await ui.evaluate((b) => {
    state.settings.filenamePattern = 'template';
    state.settings.filenameTemplate = '{name}';
    const used = new Set();
    const img = { src: b + 'wide.png', width: 40, height: 20 };
    return [1, 2].map((i) => zipEntryName(img, buildInstructions('png', img, i), { format: 'png', width: 40, height: 20 }, i, used));
  }, base);
  assert.deepEqual(names, ['wide.png', 'wide (2).png']);

  await ui.selectOption('#setting-filename', 'original');
  await waitFor(() => ui.evaluate(() => chrome.storage.sync.get('settings').then(({ settings }) => settings.filenamePattern === 'original')));
});

test('auto-scroll loads lazy and infinite-scroll images, keeps the ones a feed unloads, and returns', async () => {
  const page = await screenPage('feed.html');
  await page.evaluate(() => window.scrollTo(0, 120));
  const tabId = await tabIdOf(base + 'feed.html');
  const before = await send({ action: 'collectImages', tabId });
  assert.ok(!before.images.some((i) => i.src.includes('feed=1a')));
  const res = await send({ action: 'autoScroll', tabId });
  const srcs = res.images.map((i) => new URL(i.src).search);
  for (const q of ['?feed=0', '?lazy=1', '?feed=1a', '?feed=1b', '?feed=2a', '?feed=3b']) assert.ok(srcs.includes(q), `missing ${q}: ${srcs}`);
  // The page itself only holds the last batch's images now: the others were collected on the way.
  assert.equal(await page.locator('#list img').count(), 2);
  assert.equal(await page.evaluate(() => scrollY), 120);
  assert.equal(res.stopped, false);
  await page.close();
});

test('auto-scroll can be stopped from the panel', async () => {
  const page = await screenPage('feed.html');
  const tabId = await tabIdOf(base + 'feed.html');
  const running = send({ action: 'autoScroll', tabId });
  await new Promise((r) => setTimeout(r, 400));
  await send({ action: 'stopAutoScroll', tabId });
  const res = await running;
  assert.equal(res.stopped, true);
  assert.equal(await page.evaluate(() => scrollY), 0);
  await page.close();
});

test('images inside iframes are listed, same-origin and cross-origin, and outlined there too', async () => {
  const port = new URL(base).port;
  FIXTURES['frames.html'] = Buffer.from('<!doctype html><title>frames</title><body><img src="photo.png?top=1">'
    + `<iframe src="frame.html" width="200" height="120"></iframe><iframe src="http://itk-other.test:${port}/frame.html?x=1" width="200" height="120"></iframe></body>`);
  const page = await ctx.newPage();
  await page.goto(base + 'frames.html');
  await page.waitForTimeout(300);
  const tabId = await tabIdOf(base + 'frames.html');
  const { images } = await send({ action: 'collectImages', tabId });
  const srcs = images.map((i) => i.src);
  assert.equal(srcs[0], base + 'photo.png?top=1', 'the page itself comes first');
  assert.ok(srcs.includes(base + 'anim.gif?inframe=1'), srcs.join(' '));
  assert.ok(srcs.includes(base + 'wide.png?inframebg=1'));
  assert.ok(srcs.includes(`http://itk-other.test:${port}/anim.gif?inframe=1`), 'cross-origin frame');
  // A second scan does not inject again or duplicate anything.
  assert.equal((await send({ action: 'collectImages', tabId })).images.length, images.length);

  // Outlines reach the frames through the same port.
  const panel = await ctx.newPage();
  await panel.goto(`chrome-extension://${id}/popup.html`);
  await panel.waitForSelector('#app[data-ready="true"]', { state: 'attached' });
  await panel.evaluate(async ({ tabId, src }) => { state.tabId = tabId; await scan(); state.selected.add(src); updateSelectionUI(); }, { tabId, src: `http://itk-other.test:${port}/anim.gif?inframe=1` });
  const frame = page.frames().find((f) => f.url().startsWith('http://itk-other.test'));
  await waitFor(() => frame.evaluate(() => document.querySelectorAll('[data-imagetoolkit-selected]').length === 1));
  await panel.close();
  await waitFor(() => frame.evaluate(() => document.querySelectorAll('[data-imagetoolkit-selected]').length === 0));
  await page.close();
});

test('all tabs of a window: merged, tagged with their page, browser pages skipped, tab filter', async () => {
  const win = await sw.evaluate(async (urls) => {
    const w = await chrome.windows.create({ url: urls, focused: false });
    return { id: w.id, tabs: w.tabs.map((t) => t.id) };
  }, [base + 'page.html', base + 'frames.html', base + 'feed.html', 'chrome://version']);
  await waitFor(() => sw.evaluate(async (id) => (await chrome.tabs.query({ windowId: id })).every((t) => t.status === 'complete'), win.id), 10000);

  const res = await send({ action: 'collectWindowImages', windowId: win.id });
  assert.equal(res.tabs, 3);
  assert.equal(res.skipped, 1);
  const bySrc = new Map(res.images.map((i) => [i.src, i]));
  assert.ok(bySrc.has(base + 'anim.gif'), 'page.html');
  assert.ok(bySrc.has(base + 'photo.png?top=1'), 'frames.html');
  assert.ok(bySrc.has(base + 'photo.png?feed=0'), 'feed.html');
  assert.equal(bySrc.get(base + 'photo.png?top=1').pageTitle, 'frames');
  assert.equal(bySrc.get(base + 'photo.png?top=1').pageHost, '127.0.0.1');
  assert.equal(new Set(res.images.map((i) => i.src)).size, res.images.length, 'no duplicates across tabs');

  // The panel: switch scope, then filter one tab.
  await freshPanel();
  await ui.evaluate(async (windowId) => { state.windowId = windowId; setScope('window', false); await scan(); }, win.id);
  assert.equal(await ui.isVisible('#filter-tab-field', { strict: false }) || await ui.evaluate(() => !document.getElementById('filter-tab-field').hidden), true);
  assert.equal(await ui.locator('#filter-tab option').count(), 4); // Any + 3 tabs
  const feedTab = await ui.evaluate(() => [...document.querySelectorAll('#filter-tab option')].find((o) => o.textContent.startsWith('f ('))?.value);
  await ui.evaluate((v) => { const s = document.getElementById('filter-tab'); s.value = v; s.dispatchEvent(new Event('change')); }, feedTab);
  assert.ok(await ui.evaluate(() => state.filtered.length > 0 && state.filtered.every((i) => i.pages.some((p) => p.pageTitle === 'f'))));
  assert.match(await ui.textContent('#scan-host'), /3/);
  await ui.evaluate(() => setScope('tab', false));
  await sw.evaluate((id) => chrome.windows.remove(id), win.id);
});

test('all tabs: an image on two pages belongs to both, for the filter and for file names', async () => {
  FIXTURES['shareA.html'] = Buffer.from('<!doctype html><title>Alpha</title><img src="photo.png?shared=1"><img src="wide.png?onlyA=1">');
  FIXTURES['shareB.html'] = Buffer.from('<!doctype html><title>Beta</title><img src="photo.png?shared=1">');
  const win = await sw.evaluate(async (urls) => {
    const w = await chrome.windows.create({ url: urls, focused: false });
    return { id: w.id, tabs: w.tabs.map((t) => t.id) };
  }, [base + 'shareA.html', base + 'shareB.html']);
  await waitFor(() => sw.evaluate(async (id) => (await chrome.tabs.query({ windowId: id })).every((t) => t.status === 'complete'), win.id), 10000);
  await freshPanel();
  await ui.evaluate(async (windowId) => { state.windowId = windowId; setScope('window', false); await scan(); }, win.id);
  const betaTab = await ui.evaluate(() => [...document.querySelectorAll('#filter-tab option')].find((o) => o.textContent.startsWith('Beta ('))?.value);
  assert.ok(betaTab, 'the page with only shared images is in the filter');
  await ui.evaluate((v) => { const s = document.getElementById('filter-tab'); s.value = v; s.dispatchEvent(new Event('change')); }, betaTab);
  const shown = await ui.evaluate(() => state.filtered.map((i) => i.src));
  assert.deepEqual(shown, [base + 'photo.png?shared=1']);
  const title = await ui.evaluate(() => buildInstructions('png', state.filtered[0], 1).pageTitle);
  assert.equal(title, 'Beta');
  await ui.evaluate(() => setScope('tab', false));
  await sw.evaluate((id) => chrome.windows.remove(id), win.id);
});

test('scanner: inline images with the same length and ending are both listed', async () => {
  const svg = (color) => `<svg xmlns="http://www.w3.org/2000/svg" width="40" height="40"><rect width="40" height="40" fill="#${color}"/><!--${'x'.repeat(120)}--></svg>`;
  const src = (color) => 'data:image/svg+xml;base64,' + Buffer.from(svg(color)).toString('base64');
  FIXTURES['inline2.html'] = Buffer.from(`<!doctype html><title>inline</title><img src="${src('ff0000')}"><img src="${src('8b4513')}">`);
  const page = await ctx.newPage();
  await page.goto(base + 'inline2.html');
  const { images } = await send({ action: 'collectImages', tabId: await tabIdOf(base + 'inline2.html') });
  assert.equal(images.filter((i) => i.src.startsWith('data:image/svg+xml')).length, 2);
  await page.close();
});

test('full-page capture: slices in order, fixed header only once, scrollbar off, position restored', async () => {
  FIXTURES['long.html'] = Buffer.from('<!doctype html><title>long</title><style>body{margin:0}div.b{height:600px}</style><body>'
    + '<header style="position:fixed;top:0;left:0;right:0;height:40px;background:#000"></header>'
    + ['#ff0000', '#00ff00', '#0000ff', '#ffff00', '#ff00ff'].map((c) => `<div class="b" style="background:${c}"></div>`).join('') + '</body>');
  const page = await screenPage('long.html');
  await page.evaluate(() => window.scrollTo(0, 250));
  await page.bringToFront();
  const tabId = await tabIdOf(base + 'long.html');
  const known = new Set(ctx.pages());
  const res = await send({ action: 'captureFullPage', tabId });
  assert.equal(res.success, true, JSON.stringify(res));
  const editor = await waitFor(() => ctx.pages().find((p) => !known.has(p) && p.url().includes('view.html')), 15000);
  await editor.waitForSelector('#app[data-ready="true"]', { timeout: 15000 });
  const { dpr, clientWidth } = await page.evaluate(() => ({ dpr: devicePixelRatio, clientWidth: document.documentElement.clientWidth }));
  const probe = await editor.evaluate(async (dpr) => {
    const img = document.getElementById('shot');
    const c = document.createElement('canvas'); c.width = img.naturalWidth; c.height = img.naturalHeight;
    const x = c.getContext('2d', { willReadFrequently: true }); x.drawImage(img, 0, 0);
    const at = (y) => [...x.getImageData(Math.round(400 * dpr), Math.round(y * dpr), 1, 1).data.slice(0, 3)].join(',');
    return { w: img.naturalWidth, h: img.naturalHeight, src: img.src.slice(0, 5), header: at(20), band1: at(300), seam: at(615), band2: at(900), band3: at(1500), band4: at(2100), band5: at(2990) };
  }, dpr);
  assert.equal(probe.src, 'blob:');
  assert.equal(probe.w, Math.round(clientWidth * dpr));
  assert.equal(probe.h, Math.round(3000 * dpr));
  assert.deepEqual([probe.header, probe.band1, probe.seam, probe.band2, probe.band3, probe.band4, probe.band5],
    ['0,0,0', '255,0,0', '0,255,0', '0,255,0', '0,0,255', '255,255,0', '255,0,255']);
  assert.equal(await page.evaluate(() => scrollY), 250);
  assert.equal(await page.evaluate(() => !!document.getElementById('imagetoolkit-fullpage-style')), false);
  assert.equal(await page.evaluate(() => getComputedStyle(document.querySelector('header')).visibility), 'visible');
  await editor.close();
  await page.close();
});

test('annotate: pixelate hides detail, box and text draw, undo/redo, applies on a rotated image', async () => {
  // 200×100: a fine black/white checker on the left half, plain red on the right.
  const dataUrl = await ui.evaluate(() => {
    const c = document.createElement('canvas'); c.width = 200; c.height = 100;
    const x = c.getContext('2d', { willReadFrequently: true });
    x.fillStyle = '#ff0000'; x.fillRect(100, 0, 100, 100);
    for (let i = 0; i < 100; i += 2) for (let j = 0; j < 100; j += 2) { x.fillStyle = (i + j) % 4 ? '#000' : '#fff'; x.fillRect(i, j, 2, 2); }
    return c.toDataURL('image/png');
  });
  const known = new Set(ctx.pages());
  await sw.evaluate((url) => openEditor(url), dataUrl);
  const editor = await waitFor(() => ctx.pages().find((p) => !known.has(p) && p.url().includes('resize.html')));
  await editor.setViewportSize({ width: 1200, height: 800 });
  await editor.waitForSelector('.cropper-container', { timeout: 10000 });
  await editor.click('#btn-rotate-left'); // annotations work on the image as it is now oriented
  await editor.click('#btn-annotate');
  await editor.waitForSelector('.annot-layer');
  const canvasSize = await editor.evaluate(() => { const c = document.querySelector('.annot-canvas'); return [c.width, c.height]; });
  assert.deepEqual(canvasSize, [100, 200]);

  // Drag helper in image pixels.
  const drag = async (x1, y1, x2, y2) => {
    const box = await editor.locator('.annot-overlay').boundingBox();
    const at = (x, y) => [box.x + (x / 100) * box.width, box.y + (y / 200) * box.height];
    await editor.mouse.move(...at(x1, y1));
    await editor.mouse.down();
    await editor.mouse.move(...at(x2, y2), { steps: 4 });
    await editor.mouse.up();
  };
  const pixel = (x, y) => editor.evaluate(([x, y]) => [...document.querySelector('.annot-canvas').getContext('2d', { willReadFrequently: true }).getImageData(x, y, 1, 1).data.slice(0, 3)], [x, y]);
  // After rotating left, the checker (formerly the left half) is the bottom half.
  const variance = () => editor.evaluate(() => {
    const d = document.querySelector('.annot-canvas').getContext('2d', { willReadFrequently: true }).getImageData(20, 120, 40, 40).data;
    let min = 255, max = 0;
    for (let i = 0; i < d.length; i += 4) { min = Math.min(min, d[i]); max = Math.max(max, d[i]); }
    return max - min;
  });
  assert.equal(await variance(), 255);
  await editor.keyboard.press('p');
  await editor.waitForSelector('.annot-tool[data-tool="pixelate"].active');
  await drag(10, 110, 90, 190);
  assert.ok(await variance() < 60, 'the checker is pixelated');
  await editor.keyboard.press('r');
  await editor.waitForSelector('.annot-tool[data-tool="box"].active');
  await editor.click('.annot-color[data-color="#3b82f6"]');
  await drag(10, 10, 90, 90);
  const edge = await pixel(10, 50);
  assert.ok(edge[2] > 180 && edge[0] < 120, `box edge is blue: ${edge}`);
  await editor.keyboard.press('Control+z');
  assert.deepEqual(await pixel(10, 50), [255, 0, 0]);
  await editor.keyboard.press('Control+y');
  assert.ok((await pixel(10, 50))[2] > 180);
  // Text: click, type, Enter.
  await editor.keyboard.press('t');
  await editor.waitForSelector('.annot-tool[data-tool="text"].active');
  const box = await editor.locator('.annot-overlay').boundingBox();
  await editor.mouse.click(box.x + box.width * 0.3, box.y + box.height * 0.3);
  await editor.locator('.annot-text').fill('Hi');
  await editor.keyboard.press('Enter');
  assert.equal(await editor.locator('.annot-text').count(), 0);

  await editor.click('.annot-bar .btn-primary'); // Apply
  await editor.waitForSelector('.annot-layer', { state: 'detached' });
  await waitFor(() => editor.evaluate(() => document.getElementById('cropper-img').src.startsWith('blob:')));
  const result = await waitFor(() => editor.evaluate(() => {
    const img = document.getElementById('cropper-img');
    return img.naturalWidth === 100 && editor.cropper.ready ? { w: img.naturalWidth, h: img.naturalHeight, rotate: editor.cropper.getData().rotate } : null;
  }));
  assert.deepEqual(result, { w: 100, h: 200, rotate: 0 });
  assert.match(await editor.textContent('#info-text'), /100 × 200/);
  // Saving still works on the annotated image.
  const countPng = () => sw.evaluate(() => chrome.downloads.search({ mime: 'image/png' }).then((d) => d.length));
  const before = await countPng();
  await editor.evaluate(async () => { document.querySelector('#resize-format [data-value="png"]').click(); await save(); });
  await waitFor(async () => (await countPng()) > before);
  await editor.close();
});

// ---------- Review of 2.5.0 ----------

test('a scanner left in the page by an older version does not block the new one', async () => {
  const page = await ctx.newPage();
  await page.goto(base + 'page.html');
  const tabId = await tabIdOf(base + 'page.html');
  // 2.4.x marked its scanner with this flag and had no scan function.
  await sw.evaluate((tabId) => chrome.scripting.executeScript({ target: { tabId }, func: () => { window.__imagetoolkitScanner = true; } }), tabId);
  const { images, error } = await send({ action: 'collectImages', tabId });
  assert.equal(error, undefined);
  assert.ok(images.some((i) => i.src === base + 'photo.png'));
  await page.close();
});

test('full-page capture keeps sticky content where it belongs and never repeats it', async () => {
  FIXTURES['sticky.html'] = Buffer.from('<!doctype html><title>sticky</title><style>body{margin:0}section{height:1200px;background:#00ff00}h2{position:sticky;top:0;margin:0;height:60px;background:#ff0000}</style><body>'
    + '<section></section><section><h2></h2></section><section style="background:#0000ff"></section></body>');
  const page = await screenPage('sticky.html');
  await page.bringToFront();
  const known = new Set(ctx.pages());
  assert.equal((await send({ action: 'captureFullPage', tabId: await tabIdOf(base + 'sticky.html') })).success, true);
  const editor = await waitFor(() => ctx.pages().find((p) => !known.has(p) && p.url().includes('view.html')), 15000);
  await editor.waitForSelector('#app[data-ready="true"]', { timeout: 15000 });
  const dpr = await page.evaluate(() => devicePixelRatio);
  const px = await editor.evaluate((dpr) => {
    const img = document.getElementById('shot');
    const c = document.createElement('canvas'); c.width = img.naturalWidth; c.height = img.naturalHeight;
    const x = c.getContext('2d', { willReadFrequently: true }); x.drawImage(img, 0, 0);
    const at = (y) => [...x.getImageData(Math.round(400 * dpr), Math.round(y * dpr), 1, 1).data.slice(0, 3)].join(',');
    return { heading: at(1230), afterHeading: at(1300), slice3top: at(1805), blue: at(3000) };
  }, dpr);
  // The heading sits at the top of its section (y 1200–1260), once; nowhere else is red.
  assert.deepEqual(px, { heading: '255,0,0', afterHeading: '0,255,0', slice3top: '0,255,0', blue: '0,0,255' });
  assert.equal(await page.evaluate(() => getComputedStyle(document.querySelector('h2')).position), 'sticky');
  await editor.close();
  await page.close();
});

test('full-page capture of an app-like layout follows its inner scrolling area', async () => {
  FIXTURES['app.html'] = Buffer.from('<!doctype html><title>app</title><style>html,body{margin:0;height:100%;overflow:hidden}'
    + 'header{height:50px;background:#000}main{height:calc(100% - 50px);overflow:auto}main div{height:600px}</style><body><header></header><main>'
    + ['#ff0000', '#00ff00', '#0000ff'].map((c) => `<div style="background:${c}"></div>`).join('') + '</main></body>');
  const page = await screenPage('app.html');
  await page.evaluate(() => { document.querySelector('main').scrollTop = 120; });
  await page.bringToFront();
  const known = new Set(ctx.pages());
  const res = await send({ action: 'captureFullPage', tabId: await tabIdOf(base + 'app.html') });
  assert.equal(res.success, true, JSON.stringify(res));
  const editor = await waitFor(() => ctx.pages().find((p) => !known.has(p) && p.url().includes('view.html')), 15000);
  await editor.waitForSelector('#app[data-ready="true"]', { timeout: 15000 });
  const dpr = await page.evaluate(() => devicePixelRatio);
  const probe = await editor.evaluate((dpr) => {
    const img = document.getElementById('shot');
    const c = document.createElement('canvas'); c.width = img.naturalWidth; c.height = img.naturalHeight;
    const x = c.getContext('2d', { willReadFrequently: true }); x.drawImage(img, 0, 0);
    const at = (y) => [...x.getImageData(Math.round(400 * dpr), Math.round(y * dpr), 1, 1).data.slice(0, 3)].join(',');
    return { h: img.naturalHeight, top: at(5), red: at(300), green: at(900), blue: at(1500), end: at(1795) };
  }, dpr);
  // The whole scrolling area (3 × 600 px), not one screen of it; the header is not part of it.
  assert.equal(probe.h, Math.round(1800 * dpr));
  assert.deepEqual([probe.top, probe.red, probe.green, probe.blue, probe.end], ['255,0,0', '255,0,0', '0,255,0', '0,0,255', '0,0,255']);
  assert.equal(await page.evaluate(() => document.querySelector('main').scrollTop), 120);
  await editor.close();
  await page.close();
});

test('full-page capture ends on a page that refuses to scroll, and says it may be incomplete', async () => {
  FIXTURES['stuck.html'] = Buffer.from('<!doctype html><title>stuck</title><style>body{margin:0}div{height:4000px;background:#ff0000}</style><body><div></div>'
    + '<script>addEventListener("scroll", () => scrollTo(0, 0));</script></body>');
  const page = await screenPage('stuck.html');
  await page.bringToFront();
  const known = new Set(ctx.pages());
  const started = Date.now();
  const res = await send({ action: 'captureFullPage', tabId: await tabIdOf(base + 'stuck.html') });
  assert.equal(res.success, true, JSON.stringify(res));
  assert.equal(res.truncated, true);
  assert.ok(Date.now() - started < 20000, 'ends at once instead of looping');
  const editor = await waitFor(() => ctx.pages().find((p) => !known.has(p) && p.url().includes('view.html')), 15000);
  await editor.close();
  assert.equal(await page.evaluate(() => !!document.getElementById('imagetoolkit-fullpage-style')), false);
  await page.close();
});

test('full-page capture of a page that jumps while scrolling (chats) has no holes: it stops at the jump and is trimmed', async () => {
  FIXTURES['jumpy.html'] = Buffer.from('<!doctype html><title>jumpy</title><style>body{margin:0}div{height:600px}</style><body>'
    + ['#ff0000', '#00ff00', '#0000ff', '#ffff00', '#ff00ff', '#00ffff', '#000000'].map((c) => `<div style="background:${c}"></div>`).join('')
    + '<script>addEventListener("scroll", () => { if (scrollY > 900 && scrollY < 2500) scrollTo(0, 3000); });</script></body>');
  const page = await screenPage('jumpy.html');
  await page.bringToFront();
  const known = new Set(ctx.pages());
  const res = await send({ action: 'captureFullPage', tabId: await tabIdOf(base + 'jumpy.html') });
  assert.equal(res.success, true, JSON.stringify(res));
  assert.equal(res.truncated, true);
  const editor = await waitFor(() => ctx.pages().find((p) => !known.has(p) && p.url().includes('view.html')), 15000);
  await editor.waitForSelector('#app[data-ready="true"]', { timeout: 15000 });
  const dpr = await page.evaluate(() => devicePixelRatio);
  const probe = await editor.evaluate((dpr) => {
    const img = document.getElementById('shot');
    const c = document.createElement('canvas'); c.width = img.naturalWidth; c.height = img.naturalHeight;
    const x = c.getContext('2d', { willReadFrequently: true }); x.drawImage(img, 0, 0);
    const rows = [];
    for (let y = 50; y < img.naturalHeight / dpr; y += 100) rows.push(x.getImageData(Math.round(400 * dpr), Math.round(y * dpr), 1, 1).data[3]);
    return { h: Math.round(img.naturalHeight / dpr), transparentRows: rows.filter((a) => a < 255).length };
  }, dpr);
  assert.ok(probe.h <= 1200 && probe.h >= 600, `trimmed to what was captured: ${probe.h}`);
  assert.equal(probe.transparentRows, 0, 'no empty band anywhere');
  await editor.close();
  await page.close();
});

test('Esc in the panel cancels a full-page capture; the page is restored and no editor opens', async () => {
  FIXTURES['esc.html'] = Buffer.from('<!doctype html><title>esc</title><style>body{margin:0}div{height:8000px;background:linear-gradient(#f00,#00f)}</style><body><div></div></body>');
  const page = await screenPage('esc.html');
  await page.bringToFront();
  const known = new Set(ctx.pages());
  const tabId = await tabIdOf(base + 'esc.html');
  // The side panel keeps the focus after its button is clicked: Esc there must cancel.
  const panel = await ctx.newPage();
  await panel.goto(`chrome-extension://${id}/popup.html?mode=sidepanel`);
  await panel.waitForSelector('#app[data-ready="true"]', { state: 'attached' });
  await page.bringToFront();
  await panel.evaluate((id) => { state.tabId = id; document.getElementById('btn-capture-full').click(); }, tabId);
  await new Promise((r) => setTimeout(r, 1200));
  await panel.evaluate(() => document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true })));
  await waitFor(() => panel.evaluate(() => !state.fullPageRunning), 15000);
  await new Promise((r) => setTimeout(r, 500));
  known.add(panel);
  assert.equal(ctx.pages().some((p) => !known.has(p) && p.url().includes('resize.html')), false);
  assert.equal(await page.evaluate(() => !!document.getElementById('imagetoolkit-fullpage-style')), false);
  assert.equal(await page.evaluate(() => scrollY), 0);
  await panel.close();
  await page.close();
});

test('full-page capture stops when another tab comes to the front, and restores the page', async () => {
  FIXTURES['tall.html'] = Buffer.from('<!doctype html><title>tall</title><style>body{margin:0}div{height:6000px;background:linear-gradient(#f00,#00f)}</style><body><div></div></body>');
  const page = await screenPage('tall.html');
  FIXTURES['other.html'] = Buffer.from('<!doctype html><title>other</title><body>other</body>');
  const other = await ctx.newPage();
  await other.goto(base + 'other.html');
  await page.bringToFront();
  const known = new Set(ctx.pages());
  const pending = send({ action: 'captureFullPage', tabId: await tabIdOf(base + 'tall.html') });
  await new Promise((r) => setTimeout(r, 1200));
  await other.bringToFront();
  const res = await pending;
  assert.equal(res.error, 'tabChanged', JSON.stringify(res));
  await new Promise((r) => setTimeout(r, 500));
  assert.equal(ctx.pages().some((p) => !known.has(p) && p.url().includes('view.html')), false, 'no editor with a mixed capture');
  assert.equal(await page.evaluate(() => !!document.getElementById('imagetoolkit-fullpage-style')), false);
  assert.equal(await page.evaluate(() => scrollY), 0);
  await other.close();
  await page.close();
});

test('automatic preview fetches never send cookies; a fetch the user asks for does', async () => {
  await ctx.addCookies([{ name: 'itk', value: '1', url: base }]);
  const automatic = await send({ action: 'fetchAsDataUrl', imageUrl: base + 'auth/cookie.png', automatic: true });
  assert.ok(!automatic?.dataUrl, JSON.stringify(automatic).slice(0, 120));
  const asked = await send({ action: 'fetchAsDataUrl', imageUrl: base + 'auth/cookie.png' });
  assert.ok(asked?.dataUrl?.startsWith('data:image/png'), 'the editor and downloads still reach images behind a login');
});

test('a download that stalls ends with a time-out instead of hanging', async () => {
  const started = Date.now();
  const message = await sw.evaluate((url) => fetchImageBlob(url, { totalMs: 1500 }).then(() => 'resolved', (err) => err.message), base + 'stall.png');
  assert.equal(message, 'Download timed out');
  assert.ok(Date.now() - started < 8000);
});

test('auto-scroll: Stop goes to the tab being scrolled, not the one now active', async () => {
  await freshPanel();
  const calls = await ui.evaluate(async () => {
    const calls = [];
    const original = chrome.runtime.sendMessage;
    chrome.runtime.sendMessage = (message) => { calls.push(message); return Promise.resolve({}); };
    try {
      Object.assign(state, { autoScrolling: true, autoScrollTab: 111, tabId: 222 });
      await toggleAutoScroll();
    } finally {
      chrome.runtime.sendMessage = original;
      state.autoScrolling = false;
    }
    return calls;
  });
  assert.deepEqual(calls.map((m) => [m.action, m.tabId]), [['stopAutoScroll', 111]]);
});

test('the panel loads thumbnails directly only once the no-cookie rule is confirmed', async () => {
  await ctx.addCookies([{ name: 'itk', value: '1', url: base }]);
  await freshPanel();
  assert.deepEqual(await send({ action: 'imagesReady' }), { ok: true });
  assert.equal(await ui.evaluate(() => state.directImages), true);
  // Without the rule (Chrome refused it): no direct load at all, only the cookie-less download.
  cookieLog.length = 0;
  await ui.evaluate((b) => { state.directImages = false; setImages([{ src: b + 'echo/norule.png', width: 0, height: 0 }]); }, base);
  await waitFor(() => cookieLog.length > 0, 10000);
  await waitFor(() => ui.evaluate(() => document.querySelector('.gthumb img')?.src.startsWith('data:')), 10000);
  await new Promise((r) => setTimeout(r, 300));
  assert.ok(cookieLog.every((e) => e.dest !== 'image' && !/itk=1/.test(e.cookie)), JSON.stringify(cookieLog));
});

test('thumbnails and previews the panel loads by itself carry no cookies and cannot set any', async () => {
  await ctx.addCookies([{ name: 'itk', value: '1', url: base }]);
  await freshPanel();
  cookieLog.length = 0;
  await ui.evaluate((b) => setImages([{ src: b + 'echo/thumb.png', width: 0, height: 0 }]), base);
  await waitFor(() => cookieLog.length > 0, 10000);
  await new Promise((r) => setTimeout(r, 500));
  assert.ok(cookieLog.every((entry) => !/itk=1/.test(entry.cookie)), JSON.stringify(cookieLog));
  assert.equal((await ctx.cookies(base)).some((c) => c.name === 'tracker'), false, 'no cookie set through a thumbnail');
  // The page itself still sends its cookies: only the extension's own loads are changed.
  cookieLog.length = 0;
  FIXTURES['echo.html'] = Buffer.from('<!doctype html><title>echo</title><img src="echo/page.png">');
  const page = await ctx.newPage();
  await page.goto(base + 'echo.html');
  await waitFor(() => cookieLog.some((e) => e.name === 'echo/page.png'), 10000);
  assert.ok(cookieLog.find((e) => e.name === 'echo/page.png').cookie.includes('itk=1'));
  await page.close();
});

test('capture watch: a tab that leaves and comes back, or reloads the same URL, stays marked', async () => {
  FIXTURES['w1.html'] = Buffer.from('<!doctype html><title>w1</title>');
  FIXTURES['w2.html'] = Buffer.from('<!doctype html><title>w2</title>');
  const a = await ctx.newPage(); await a.goto(base + 'w1.html');
  const b = await ctx.newPage(); await b.goto(base + 'w2.html');
  await a.bringToFront();
  const ids = { a: await tabIdOf(base + 'w1.html'), b: await tabIdOf(base + 'w2.html') };
  const awayAndBack = await sw.evaluate(async ({ a, b }) => {
    const tab = await chrome.tabs.get(a);
    const watch = watchTab(a, tab.windowId);
    await chrome.tabs.update(b, { active: true });
    await chrome.tabs.update(a, { active: true });
    await new Promise((r) => setTimeout(r, 200));
    watch.stop();
    return { changed: watch.changed, front: (await chrome.tabs.get(a)).active };
  }, ids);
  assert.deepEqual(awayAndBack, { changed: true, front: true });
  const quiet = await sw.evaluate(async ({ a }) => {
    const tab = await chrome.tabs.get(a);
    const watch = watchTab(a, tab.windowId);
    await new Promise((r) => setTimeout(r, 300));
    watch.stop();
    return watch.changed;
  }, ids);
  assert.equal(quiet, false);
  const reloaded = await sw.evaluate(async ({ a }) => {
    const tab = await chrome.tabs.get(a);
    const watch = watchTab(a, tab.windowId);
    await chrome.tabs.reload(a);
    await new Promise((r) => setTimeout(r, 500));
    watch.stop();
    return watch.changed;
  }, ids);
  assert.equal(reloaded, true);
  await a.close(); await b.close();
});

test('full-page capture stops when the page reloads the same URL midway', async () => {
  FIXTURES['reload.html'] = Buffer.from('<!doctype html><title>reload</title><style>body{margin:0}div{height:6000px;background:linear-gradient(#0f0,#f0f)}</style><body><div></div></body>');
  const page = await screenPage('reload.html');
  await page.bringToFront();
  await page.evaluate(() => scrollTo(0, 280));
  const known = new Set(ctx.pages());
  const tabId = await tabIdOf(base + 'reload.html');
  const pending = send({ action: 'captureFullPage', tabId });
  await waitFor(() => page.evaluate(() => scrollY > 600)); // the capture has moved down the page
  await sw.evaluate((id) => chrome.tabs.reload(id), tabId);
  const res = await pending;
  assert.ok(res.error || res.cancelled, JSON.stringify(res)); // stopped, however early the reload came
  await new Promise((r) => setTimeout(r, 500));
  assert.equal(ctx.pages().some((p) => !known.has(p) && p.url().includes('view.html')), false);
  // The reloaded page opens where the user was, not where the capture had got to.
  await page.waitForLoadState('load');
  await new Promise((r) => setTimeout(r, 300));
  assert.equal(await page.evaluate(() => Math.round(scrollY)), 280);
  await page.close();
});

test('full-page capture ignores a hidden off-screen scrolling panel', async () => {
  FIXTURES['panel.html'] = Buffer.from('<!doctype html><title>panel</title><style>html,body{margin:0;height:100%;overflow:hidden;background:#00ff00}'
    + 'aside{position:fixed;top:900px;left:0;width:700px;height:700px;overflow:auto;visibility:hidden;background:#f00}aside div{height:5000px}</style>'
    + '<body><aside><div></div></aside></body>');
  const page = await screenPage('panel.html');
  await page.bringToFront();
  const known = new Set(ctx.pages());
  const res = await send({ action: 'captureFullPage', tabId: await tabIdOf(base + 'panel.html') });
  assert.equal(res.success, true, JSON.stringify(res));
  const editor = await waitFor(() => ctx.pages().find((p) => !known.has(p) && p.url().includes('view.html')), 15000);
  await editor.waitForSelector('#app[data-ready="true"]', { timeout: 15000 });
  const dpr = await page.evaluate(() => devicePixelRatio);
  const probe = await editor.evaluate((dpr) => {
    const img = document.getElementById('shot');
    const c = document.createElement('canvas'); c.width = img.naturalWidth; c.height = img.naturalHeight;
    const x = c.getContext('2d', { willReadFrequently: true }); x.drawImage(img, 0, 0);
    return { h: img.naturalHeight, mid: [...x.getImageData(Math.round(400 * dpr), Math.round(300 * dpr), 1, 1).data.slice(0, 3)].join(',') };
  }, dpr);
  assert.equal(probe.h, Math.round(600 * dpr), 'the visible page, not the hidden panel');
  assert.equal(probe.mid, '0,255,0');
  await editor.close();
  await page.close();
});

test('offscreen: at most two stitching sessions live at once; a slice outside the screenshot is an error', async () => {
  const result = await sw.evaluate(async () => {
    const begin = () => offscreenRequest({ action: 'fullpage-begin', width: 10, height: 10 }).then((r) => r.session);
    const s1 = await begin(); const s2 = await begin(); const s3 = await begin();
    const tiny = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR4nGNgYPj/HwADAgH/eL9GtQAAAABJRU5ErkJggg==';
    const draw = (session, crop) => offscreenRequest({ action: 'fullpage-draw', session, dataUrl: tiny, crop, y: 0, scale: 1 }).then(() => 'ok', (e) => e.message);
    const out = {
      oldest: await draw(s1, { x: 0, y: 0, width: 1, height: 1 }),
      newest: await draw(s3, { x: 0, y: 0, width: 1, height: 1 }),
      outside: await draw(s3, { x: 0, y: 5, width: 1, height: 1 }),
    };
    for (const session of [s2, s3]) await offscreenRequest({ action: 'fullpage-cancel', session });
    return out;
  });
  assert.deepEqual(result, { oldest: 'Capture expired', newest: 'ok', outside: 'Capture area is outside the screenshot' });
});

test('the header theme button flips light/dark; Automatic is only chosen in Settings', async () => {
  await freshPanel();
  await ui.evaluate(() => applyTheme('auto'));
  const shownDark = await ui.evaluate(() => document.getElementById('app').classList.contains('dark'));
  const seen = [];
  for (let i = 0; i < 3; i++) {
    await ui.click('#btn-theme');
    seen.push(await ui.evaluate(() => ({ theme: document.getElementById('app').dataset.theme, icon: document.getElementById('theme-icon').getAttribute('href') })));
  }
  const first = shownDark ? 'light' : 'dark';
  const second = shownDark ? 'dark' : 'light';
  const icon = (t) => (t === 'dark' ? '#i-moon' : '#i-sun');
  assert.deepEqual(seen, [first, second, first].map((theme) => ({ theme, icon: icon(theme) })));
  await waitFor(async () => (await sw.evaluate(async () => (await chrome.storage.sync.get('settings')).settings.theme)) === first);
  await ui.evaluate(() => { applyTheme('auto'); saveSettings({ theme: 'auto' }); });
});

test('primary buttons are painted with the theme gradient in light and dark', async () => {
  await freshPanel();
  for (const theme of ['light', 'dark']) {
    await ui.evaluate((t) => applyTheme(t), theme);
    const { image, color } = await ui.evaluate(() => {
      const style = getComputedStyle(document.getElementById('btn-convert-url'));
      return { image: style.backgroundImage, color: style.color };
    });
    // A var() that cannot resolve leaves the button with no background at all.
    assert.match(image, /^linear-gradient\(/, `${theme}: ${image}`);
    assert.equal(color, theme === 'dark' ? 'rgb(17, 17, 27)' : 'rgb(255, 255, 255)', theme);
  }
  await ui.evaluate(() => applyTheme('auto'));
});

test('transparency background: checkerboard, white, grey, black, shown on the button', async () => {
  await freshPanel();
  await ui.evaluate(() => setChecker('auto', false));
  const seen = [];
  for (let i = 0; i < 4; i++) {
    await ui.click('#btn-checker');
    seen.push(await ui.evaluate(() => ({
      mode: document.querySelector('.app').dataset.checker || 'auto',
      bg: getComputedStyle(document.querySelector('.app')).getPropertyValue('--checker').trim(),
      swatch: !!document.querySelector('#btn-checker .bg-swatch'),
    })));
  }
  assert.deepEqual(seen.map((s) => [s.mode, s.swatch]), [['white', true], ['gray', true], ['black', true], ['auto', false]]);
  assert.deepEqual(seen.slice(0, 3).map((s) => s.bg), ['#ffffff', '#808080', '#000000']);
  assert.match(await ui.getAttribute('#btn-checker', 'title'), /:/);
});

test('the editor starts with the whole image selected, so saving never trims a capture', async () => {
  const known = new Set(ctx.pages());
  await sw.evaluate((url) => openEditor(url), base + 'wide.png');
  const editor = await waitFor(() => ctx.pages().find((p) => !known.has(p) && p.url().includes('resize.html')));
  await editor.waitForSelector('.cropper-container', { timeout: 10000 });
  const r = await waitFor(() => editor.evaluate(() => {
    if (!editor.cropper?.ready) return null;
    const img = document.getElementById('cropper-img');
    const d = editor.cropper.getData(true);
    return { x: d.x, y: d.y, w: d.width, h: d.height, nw: img.naturalWidth, nh: img.naturalHeight };
  }));
  assert.deepEqual([r.x, r.y, r.w, r.h], [0, 0, r.nw, r.nh]);
  await editor.close();
});

test('copy link: one image address from the card or the preview; never for inline images', async () => {
  await freshPanel();
  await ui.evaluate(() => {
    window.__copied = [];
    window.copyText = async (text) => { window.__copied.push(text); };
    setImages([{ src: 'https://example.com/a.png', width: 10, height: 10 }, { src: 'data:image/svg+xml;base64,' + btoa('<svg xmlns="http://www.w3.org/2000/svg" width="9" height="9"><!--' + 'x'.repeat(120) + '--></svg>'), width: 9, height: 9 }]);
  });
  const cards = ui.locator('.gcard');
  assert.equal(await cards.nth(0).locator('[data-act="link"]').count(), 1);
  assert.equal(await cards.nth(1).locator('[data-act="link"]').count(), 0, 'no link for an inline image');
  await ui.evaluate(() => document.querySelector('.gcard [data-act="link"]').click());
  await ui.evaluate(() => openPreview('https://example.com/a.png'));
  assert.equal(await ui.isHidden('#preview-link'), false);
  await ui.click('#preview-link');
  assert.deepEqual(await ui.evaluate(() => window.__copied), ['https://example.com/a.png', 'https://example.com/a.png']);
  await ui.evaluate(() => closePreview());
});

test('AVIF is offered as an output only if the browser can write it; reading AVIF is unaffected', async () => {
  const canWrite = await sw.evaluate(async () => (await ITK.encodableFormats()).has('avif'));
  await freshPanel();
  const panel = await ui.evaluate(() => ({
    convert: !!document.querySelector('#convert-format [data-value="avif"]'),
    defaultFormat: !!document.querySelector('#setting-default-format [data-value="avif"]'),
    selection: !!document.querySelector('#action-format option[value="avif"]'),
    preview: !!document.querySelector('#preview-format option[value="avif"]'),
    typeFilter: !!document.querySelector('#filter-type option[value="avif"]'), // finding AVIF images stays
  }));
  assert.deepEqual(panel, { convert: canWrite, defaultFormat: canWrite, selection: canWrite, preview: canWrite, typeFilter: true });
  await ui.evaluate((b) => { setImages([{ src: b + 'photo.png', width: 10, height: 10 }]); document.querySelector('.gcard [data-act="download"]').click(); }, base);
  const menu = await ui.evaluate(() => [...document.querySelectorAll('.menu .menu-item span')].map((s) => s.textContent));
  assert.equal(menu.includes('AVIF'), canWrite);
  await ui.evaluate(() => closeMenu());
  const menuItem = await sw.evaluate(() => new Promise((resolve) => chrome.contextMenus.update('save-as-avif', {}, () => resolve(!chrome.runtime.lastError))));
  assert.equal(menuItem, canWrite, 'right-click menu');
  const known = new Set(ctx.pages());
  await sw.evaluate((url) => openEditor(url), base + 'wide.png');
  const editor = await waitFor(() => ctx.pages().find((p) => !known.has(p) && p.url().includes('resize.html')));
  await editor.waitForSelector('.cropper-container', { timeout: 10000 });
  assert.equal(await editor.evaluate(() => !!document.querySelector('#resize-format [data-value="avif"]')), canWrite);
  await editor.close();
});

test('annotate: nothing behind the layer can be reached by keyboard, and Save/Copy wait for Apply', async () => {
  const known = new Set(ctx.pages());
  await sw.evaluate((url) => openEditor(url), base + 'wide.png');
  const editor = await waitFor(() => ctx.pages().find((p) => !known.has(p) && p.url().includes('resize.html')));
  await editor.waitForSelector('.cropper-container', { timeout: 10000 });
  await editor.click('#btn-annotate');
  await editor.waitForSelector('.annot-layer');
  assert.equal(await editor.evaluate(() => document.querySelector('.sidebar').inert && document.querySelector('.topbar').inert), true);
  const reached = new Set();
  for (let i = 0; i < 40; i++) {
    await editor.keyboard.press('Tab');
    reached.add(await editor.evaluate(() => {
      const a = document.activeElement;
      return a?.closest('.annot-layer') ? 'layer' : a?.closest('.sidebar') ? 'sidebar' : a?.closest('.topbar') ? 'topbar' : a === document.body ? 'body' : 'other';
    }));
  }
  assert.ok(!reached.has('sidebar') && !reached.has('topbar') && !reached.has('other'), [...reached].join());
  const count = () => sw.evaluate(() => chrome.downloads.search({}).then((d) => d.length));
  const before = await count();
  await editor.evaluate(async () => { await save(); await copy(); });
  await new Promise((r) => setTimeout(r, 800));
  assert.equal(await count(), before, 'no export while the marks are not applied');
  await editor.click('.annot-bar .btn-ghost'); // Cancel
  assert.equal(await editor.evaluate(() => document.querySelector('.sidebar').inert), false);
  await editor.close();
});

test('all tabs + load all images keeps what a feed unloaded while scrolling', async () => {
  FIXTURES['unload.html'] = Buffer.from('<!doctype html><title>unload</title><body style="margin:0"><img id="first" src="photo.png?first=1" width="50" height="50"><div style="height:2600px"></div>'
    + '<img src="photo.png?last=1" width="50" height="50"><script>addEventListener("scroll", () => { if (scrollY > 300) document.getElementById("first")?.remove(); });</script></body>');
  const page = await screenPage('unload.html');
  await page.bringToFront();
  const tabId = await tabIdOf(base + 'unload.html');
  const windowId = await sw.evaluate((id) => chrome.tabs.get(id).then((t) => t.windowId), tabId);
  await freshPanel();
  await ui.evaluate(async ({ tabId, windowId }) => { state.tabId = tabId; state.windowId = windowId; setScope('window', false); await toggleAutoScroll(); }, { tabId, windowId });
  const srcs = await ui.evaluate(() => state.images.map((i) => i.src));
  assert.ok(srcs.includes(base + 'photo.png?first=1'), 'the unloaded image is kept');
  assert.ok(srcs.includes(base + 'photo.png?last=1'));
  const first = await ui.evaluate((src) => state.images.find((i) => i.src === src)?.pages?.map((p) => p.pageTitle), base + 'photo.png?first=1');
  assert.deepEqual(first, ['unload'], 'and still belongs to its tab');
  await ui.evaluate(() => setScope('tab', false));
  await page.close();
});

test('failed previews are charged for the bytes they downloaded: the preview budget really caps traffic', async () => {
  await freshPanel();
  traffic.overGets = 0;
  const left = await ui.evaluate(async (b) => {
    LIMITS.fallbackFetches = 8; LIMITS.fallbackItemBytes = 8 * 1024; LIMITS.fallbackBytes = 16 * 1024;
    resetViaExtension();
    await Promise.all(Array.from({ length: 8 }, (_, i) => fetchViaExtension(`${b}over/${i}.png`)));
    const out = viaExtensionBudget.bytes;
    LIMITS.fallbackFetches = 40; LIMITS.fallbackItemBytes = 8 * 1024 * 1024; LIMITS.fallbackBytes = 48 * 1024 * 1024;
    resetViaExtension();
    return out;
  }, base);
  assert.ok(traffic.overGets <= 2, `downloads started: ${traffic.overGets}`);
  assert.ok(left < 16 * 1024, `budget left: ${left}`);
});

test('editor: PNG keeps the quality row in place, disabled and labelled lossless', async () => {
  const known = new Set(ctx.pages());
  await sw.evaluate((url) => openEditor(url), base + 'wide.png');
  const editor = await waitFor(() => ctx.pages().find((p) => !known.has(p) && p.url().includes('resize.html')));
  await editor.waitForSelector('.cropper-container', { timeout: 10000 });
  const state = async () => editor.evaluate(() => ({
    hidden: document.getElementById('quality-row').hidden,
    disabled: document.getElementById('resize-quality').disabled,
    label: document.getElementById('resize-quality-value').textContent,
    footTop: Math.round(document.getElementById('btn-save').getBoundingClientRect().top),
    fill: document.getElementById('resize-quality').style.getPropertyValue('--pct'),
    value: document.getElementById('resize-quality').value,
  }));
  await editor.click('#resize-format [data-value="webp"]');
  const webp = await state();
  await editor.click('#resize-format [data-value="png"]');
  const png = await state();
  assert.deepEqual([webp.hidden, webp.disabled, webp.label.endsWith('%')], [false, false, true]);
  assert.deepEqual([png.hidden, png.disabled, png.label.endsWith('%')], [false, true, false]);
  assert.equal(png.footTop, webp.footTop, 'the buttons below do not move');
  assert.equal(png.fill, '100%', 'lossless reads as full quality');
  await editor.click('#resize-format [data-value="webp"]');
  const back = await state();
  assert.deepEqual([back.value, back.label, back.fill], [webp.value, webp.label, webp.fill], 'the chosen quality comes back');
  await editor.close();
});

test('scanner: a wiki file page (Ficheiro:, File:) is not an image; real image links still are', async () => {
  FIXTURES['wiki.html'] = Buffer.from('<!doctype html><title>wiki</title>'
    + '<a href="/wiki/Ficheiro:Bandeira_de_Portugal.svg" class="mw-file-description"><img src="photo.png?wiki=1"></a>'
    + '<a href="/wiki/File:Some%20Picture.JPG">file page</a><a href="https://commons.example/wiki/Datei:Karte.png">Datei</a>'
    + '<a href="full/photo.png">full size</a>');
  const page = await ctx.newPage();
  await page.goto(base + 'wiki.html');
  const { images } = await send({ action: 'collectImages', tabId: await tabIdOf(base + 'wiki.html') });
  const srcs = images.map((i) => i.src);
  assert.ok(srcs.includes(base + 'photo.png?wiki=1'));
  assert.ok(srcs.includes(base + 'full/photo.png'), 'a link to an image file is kept');
  assert.equal(srcs.filter((s) => /\/wiki\//.test(s)).length, 0, srcs.join());
  await page.close();
});

test('automatic downloads stop at once on a web page that only looked like an image', async () => {
  FIXTURES['looks-like.png.html'] = Buffer.from('<!doctype html><title>not an image</title>' + 'x'.repeat(50000));
  const res = await send({ action: 'fetchAsDataUrl', imageUrl: base + 'looks-like.png.html', automatic: true });
  assert.equal(res.error, 'Not an image');
  assert.equal(res.bytesRead, 0);
});

test('the editor opens in a tab right next to the page, in the same window', async () => {
  const page = await screenPage('page.html');
  await page.bringToFront();
  const opener = await sw.evaluate((u) => chrome.tabs.query({ url: u }).then((t) => t[0]), base + 'page.html');
  const known = new Set(ctx.pages());
  await sw.evaluate(({ url, opener }) => openEditor(url, { opener }), { url: base + 'wide.png', opener });
  const editor = await waitFor(() => ctx.pages().find((p) => !known.has(p) && p.url().includes('resize.html')));
  const tab = await editor.evaluate(() => chrome.tabs.getCurrent());
  const win = await sw.evaluate((id) => chrome.windows.get(id), tab.windowId);
  assert.equal(win.type, 'normal');
  assert.equal(tab.windowId, opener.windowId);
  assert.equal(tab.index, opener.index + 1);
  assert.equal(tab.active, true);
  await editor.close();
  await page.close();
});

test('capture viewer: whole capture, exact PNG, other formats, Crop and Annotate in the same tab', async () => {
  // A tall capture made of four bands: red, green, blue, yellow (400×1600 device pixels).
  const dataUrl = await ui.evaluate(() => {
    const c = document.createElement('canvas'); c.width = 400; c.height = 1600;
    const x = c.getContext('2d');
    ['#ff0000', '#00ff00', '#0000ff', '#ffff00'].forEach((col, i) => { x.fillStyle = col; x.fillRect(0, i * 400, 400, 400); });
    return c.toDataURL('image/png');
  });
  const known = new Set(ctx.pages());
  await sw.evaluate((url) => openViewer(url, { site: 'example.org', title: 'Long page' }), dataUrl);
  const viewer = await waitFor(() => ctx.pages().find((p) => !known.has(p) && p.url().includes('view.html')));
  await viewer.setViewportSize({ width: 1000, height: 700 });
  await viewer.waitForSelector('#app[data-ready="true"]');
  assert.equal(await viewer.textContent('#info-text'), '400 × 1600 px');
  // Fit: as wide as the page it came from (never enlarged), scrolling down.
  const layout = await viewer.evaluate(() => {
    const stage = document.getElementById('stage');
    return { scrolls: stage.scrollHeight > stage.clientHeight, width: Math.round(document.getElementById('shot').getBoundingClientRect().width), dpr: devicePixelRatio };
  });
  assert.equal(layout.scrolls, true);
  assert.equal(layout.width, Math.round(400 / layout.dpr));
  // Fit to window: the whole capture in view, an overview (it differs even when the page size
  // is close to the tab's width); a click on the image switches back.
  const shotBox = () => viewer.evaluate(() => {
    const r = document.getElementById('shot').getBoundingClientRect(), s = document.getElementById('stage').getBoundingClientRect();
    return { inside: r.top >= s.top - 1 && r.bottom <= s.bottom + 1, height: Math.round(r.height) };
  });
  assert.equal(await viewer.isDisabled('#btn-zoom'), false);
  await viewer.click('#btn-zoom');
  const whole = await shotBox();
  assert.equal(whole.inside, true, 'all of it in the window');
  assert.equal(await viewer.getAttribute('#btn-zoom', 'aria-pressed'), 'true');
  await viewer.click('#shot');
  assert.ok((await shotBox()).height > whole.height * 1.5, 'back at page size');
  // PNG keeps the exact bytes of the capture; JPG and WebP are encoded from it.
  await sw.evaluate(async () => { const { settings } = await chrome.storage.sync.get('settings'); await chrome.storage.sync.set({ settings: { ...settings, saveAs: false } }); });
  await viewer.reload();
  await viewer.waitForSelector('#app[data-ready="true"]');
  const bytes = async (format) => {
    const before = await sw.evaluate(() => chrome.downloads.search({}).then((d) => d.length));
    await viewer.click(`#view-format [data-value="${format}"]`);
    await viewer.click('#btn-save');
    const item = await waitFor(() => sw.evaluate((n) => chrome.downloads.search({ orderBy: ['-startTime'] }).then((d) => (d.length > n && d[0].state === 'complete' ? d[0] : null)), before), 15000);
    return { name: item.filename.split(/[\\/]/).pop(), mime: item.mime, size: item.fileSize };
  };
  const png = await bytes('png');
  assert.equal(png.mime, 'image/png');
  // The viewer says what happened (its toast host used to be missing: saves were silent).
  await viewer.waitForSelector('#toasts .toast', { timeout: 5000 });
  assert.equal(png.size, Buffer.from(dataUrl.split(',')[1], 'base64').length, 'the exact PNG bytes');
  const jpg = await bytes('jpeg');
  assert.equal(jpg.mime, 'image/jpeg');
  // Crop: the editor takes over in the same tab, with the same image and page details.
  const key = new URL(viewer.url()).searchParams.get('key');
  await viewer.click('#btn-crop');
  await viewer.waitForURL(/resize\.html/);
  await viewer.waitForSelector('.cropper-container', { timeout: 10000 });
  const url = new URL(viewer.url());
  assert.deepEqual([url.searchParams.get('key'), url.searchParams.get('site'), url.searchParams.get('capture')], [key, 'example.org', '1']);
  assert.match(await viewer.textContent('#info-text'), /400 × 1600/);
  // The editor's Back button returns to the viewer, in the same tab.
  assert.equal(await viewer.isVisible('#btn-back'), true);
  await viewer.click('#btn-back');
  await viewer.waitForURL(/view\.html/);
  await viewer.waitForSelector('#app[data-ready="true"]');
  assert.equal(new URL(viewer.url()).searchParams.get('key'), key);
  // Annotate: straight into the annotate layer.
  await viewer.click('#btn-annotate');
  await viewer.waitForSelector('.annot-layer', { timeout: 10000 });
  await viewer.close();
  await waitFor(() => sw.evaluate((k) => ITK.handoff.get(k).then((v) => v == null), key));
  await sw.evaluate(async () => { const { settings } = await chrome.storage.sync.get('settings'); await chrome.storage.sync.set({ settings: { ...settings, saveAs: true } }); });
});

test('leaving the viewer for another site forgets the capture', async () => {
  const known = new Set(ctx.pages());
  await sw.evaluate((url) => openViewer(url), base + 'wide.png');
  const viewer = await waitFor(() => ctx.pages().find((p) => !known.has(p) && p.url().includes('view.html')));
  await viewer.waitForSelector('#app[data-ready="true"]');
  const key = new URL(viewer.url()).searchParams.get('key');
  await viewer.goto(base + 'page.html');
  await waitFor(() => sw.evaluate((k) => ITK.handoff.get(k).then((v) => v == null), key));
  await viewer.close();
});

test('auto-scroll runs once per page: a second request gets "busy"', async () => {
  const page = await screenPage('feed.html');
  const tabId = await tabIdOf(base + 'feed.html');
  const first = send({ action: 'autoScroll', tabId });
  await new Promise((r) => setTimeout(r, 300));
  const second = await send({ action: 'autoScroll', tabId });
  assert.equal(second.error, 'busy');
  assert.ok((await first).images.length > 0);
  await page.close();
});

test('annotate: Redact is opaque, a click confirms text, only Ctrl+Enter applies, the stage takes the new shape', async () => {
  const dataUrl = await ui.evaluate(() => {
    const c = document.createElement('canvas'); c.width = 400; c.height = 100;
    const x = c.getContext('2d', { willReadFrequently: true });
    x.fillStyle = '#fff'; x.fillRect(0, 0, 400, 100);
    x.fillStyle = '#000'; x.font = '700 70px sans-serif'; x.textBaseline = 'top'; x.fillText('SECRET', 10, 15);
    return c.toDataURL('image/png');
  });
  const known = new Set(ctx.pages());
  await sw.evaluate((url) => openEditor(url), dataUrl);
  const editor = await waitFor(() => ctx.pages().find((p) => !known.has(p) && p.url().includes('resize.html')));
  await editor.setViewportSize({ width: 1200, height: 800 });
  await editor.waitForSelector('.cropper-container', { timeout: 10000 });
  await editor.click('#btn-rotate-left'); // 400×100 becomes 100×400
  await editor.click('#btn-annotate');
  await editor.waitForSelector('.annot-layer');
  // Positions are read at every step, from the board as it is now (it is fitted after opening).
  const at = async (x, y) => {
    const box = await editor.locator('.annot-overlay').boundingBox();
    return [box.x + (x / 100) * box.width, box.y + (y / 400) * box.height];
  };
  const drag = async (x1, y1, x2, y2) => {
    await editor.mouse.move(...await at(x1, y1)); await editor.mouse.down();
    await editor.mouse.move(...await at(x2, y2), { steps: 4 }); await editor.mouse.up();
  };
  // Tools are picked with their button and confirmed active before anything is drawn.
  const pick = async (tool) => {
    await editor.click(`.annot-tool[data-tool="${tool}"]`);
    await editor.waitForSelector(`.annot-tool[data-tool="${tool}"].active`);
  };
  await editor.evaluate(() => new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r))));
  const region = (x, y, w, h) => editor.evaluate(([x, y, w, h]) => {
    const d = document.querySelector('.annot-canvas').getContext('2d', { willReadFrequently: true }).getImageData(x, y, w, h).data;
    const colours = new Set();
    for (let i = 0; i < d.length; i += 4) colours.add(`${d[i]},${d[i + 1]},${d[i + 2]},${d[i + 3]}`);
    return [...colours];
  }, [x, y, w, h]);

  await pick('redact');
  await editor.click('.annot-color[data-color="#111111"]');
  await drag(5, 5, 95, 395);
  assert.deepEqual(await region(10, 10, 80, 380), ['17,17,17,255'], 'nothing of the text is left');

  // Text: a click outside the open field confirms it and does not open another one.
  await pick('text');
  await editor.mouse.click(...await at(50, 100));
  await editor.locator('.annot-text').fill('Hi');
  await editor.mouse.click(...await at(50, 300));
  assert.equal(await editor.locator('.annot-text').count(), 0);

  await editor.keyboard.press('x'); // the shortcut picks the tool too
  await editor.waitForSelector('.annot-tool[data-tool="redact"].active');
  await editor.keyboard.press('Enter');
  assert.equal(await editor.locator('.annot-layer').count(), 1, 'Enter alone does not apply');
  await editor.keyboard.press('Control+Enter');
  await editor.waitForSelector('.annot-layer', { state: 'detached' });
  await waitFor(() => editor.evaluate(() => editor.cropper.ready && document.getElementById('cropper-img').naturalWidth === 100));
  const ratio = await editor.evaluate(() => { const r = document.querySelector('.crop-inner').getBoundingClientRect(); return r.width / r.height; });
  assert.ok(Math.abs(ratio - 0.25) < 0.02, `the stage is shaped like the new image: ${ratio}`);
  await editor.close();
});

test('the editor knows the page an image or screenshot came from', async () => {
  const known = new Set(ctx.pages());
  await sw.evaluate((url) => openEditor(url, { site: 'example.org', title: 'My page' }), base + 'wide.png');
  const editor = await waitFor(() => ctx.pages().find((p) => !known.has(p) && p.url().includes('resize.html')));
  await editor.waitForSelector('.cropper-container', { timeout: 10000 });
  assert.deepEqual(await editor.evaluate(() => editor.page), { host: 'example.org', title: 'My page' });
  await editor.close();
});

test('annotate: Esc drops a shape in progress but never the marks already made', async () => {
  const known = new Set(ctx.pages());
  await sw.evaluate((url) => openEditor(url), base + 'wide.png');
  const editor = await waitFor(() => ctx.pages().find((p) => !known.has(p) && p.url().includes('resize.html')));
  await editor.setViewportSize({ width: 1000, height: 700 });
  await editor.waitForSelector('.cropper-container', { timeout: 10000 });
  await editor.click('#btn-annotate');
  await editor.waitForSelector('.annot-layer');
  const box = await editor.locator('.annot-overlay').boundingBox();
  await editor.mouse.move(box.x + 5, box.y + 5);
  await editor.mouse.down();
  await editor.mouse.move(box.x + box.width - 5, box.y + box.height - 5, { steps: 3 });
  await editor.mouse.up();
  await editor.keyboard.press('Escape');
  assert.equal(await editor.locator('.annot-layer').count(), 1, 'still annotating');
  await editor.click('.annot-bar .btn-ghost'); // Cancel
  assert.equal(await editor.locator('.annot-layer').count(), 0);
  // With nothing drawn, Esc simply leaves.
  await editor.click('#btn-annotate');
  await editor.waitForSelector('.annot-layer');
  await editor.keyboard.press('Escape');
  assert.equal(await editor.locator('.annot-layer').count(), 0);
  await editor.close();
});

test('right-to-left: bringing a control into view never shifts the whole panel sideways', async () => {
  const setLocale = (locale) => sw.evaluate(async (locale) => { const { settings } = await chrome.storage.sync.get('settings'); await chrome.storage.sync.set({ settings: { ...settings, locale } }); }, locale);
  await setLocale('ar');
  const panel = await ctx.newPage();
  try {
    await panel.setViewportSize({ width: 400, height: 640 });
    await panel.goto(`chrome-extension://${id}/popup.html?mode=sidepanel`);
    await panel.waitForSelector('#app[data-ready="true"]', { state: 'attached' });
    assert.equal(await panel.evaluate(() => document.documentElement.dir), 'rtl');
    await panel.evaluate(() => document.querySelector('.tab[data-tab="settings"]').click());
    // The header glow reaches past the edges: a scrollable .app moved 80px when asked to show something.
    const scrollLeft = await panel.evaluate(() => {
      document.querySelector('#setting-theme .seg[data-value="light"]').scrollIntoView({ block: 'center', inline: 'center' });
      return document.getElementById('app').scrollLeft;
    });
    assert.equal(scrollLeft, 0);
  } finally {
    await panel.close();
    await setLocale('auto');
  }
});

test('right-to-left: annotation text ends at the click, on screen and in the saved image', async () => {
  const setLocale = (locale) => sw.evaluate(async (locale) => { const { settings } = await chrome.storage.sync.get('settings'); await chrome.storage.sync.set({ settings: { ...settings, locale } }); }, locale);
  await setLocale('ar');
  const known = new Set(ctx.pages());
  try {
    const dataUrl = await ui.evaluate(() => {
      const c = document.createElement('canvas'); c.width = 400; c.height = 200;
      const x = c.getContext('2d'); x.fillStyle = '#fff'; x.fillRect(0, 0, 400, 200);
      return c.toDataURL('image/png');
    });
    await sw.evaluate((url) => openEditor(url), dataUrl);
    const editor = await waitFor(() => ctx.pages().find((p) => !known.has(p) && p.url().includes('resize.html')));
    await editor.setViewportSize({ width: 1200, height: 800 });
    await editor.waitForSelector('.cropper-container', { timeout: 10000 });
    assert.equal(await editor.evaluate(() => document.documentElement.dir), 'rtl');
    await editor.click('#btn-annotate');
    await editor.waitForSelector('.annot-layer');
    await editor.evaluate(() => new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r))));
    await editor.click('.annot-tool[data-tool="text"]');
    await editor.waitForSelector('.annot-tool[data-tool="text"].active');
    const box = await editor.locator('.annot-overlay').boundingBox();
    const clickX = box.x + box.width * 0.75;
    await editor.mouse.click(clickX, box.y + box.height * 0.5); // (300, 100)
    await editor.waitForFunction(() => document.activeElement?.classList.contains('annot-text'));
    await editor.keyboard.type('Hi');
    // The field ends at the click too, so the text lands where it was typed.
    const field = await editor.locator('.annot-text').boundingBox();
    assert.ok(Math.abs(field.x + field.width - clickX) <= 3, `field ends at the click: ${field.x + field.width} vs ${clickX}`);
    await editor.keyboard.press('Enter');
    // Horizontal extent of everything that is not white in rows 100–140 of a 400×200 drawing.
    const extent = (source) => editor.evaluate((source) => {
      const c = document.createElement('canvas'); c.width = 400; c.height = 200;
      const x = c.getContext('2d', { willReadFrequently: true });
      x.fillStyle = '#fff'; x.fillRect(0, 0, 400, 200);
      x.drawImage(document.querySelector(source), 0, 0, 400, 200);
      const d = x.getImageData(0, 100, 400, 40).data;
      let min = 400, max = -1;
      for (let i = 0; i < d.length; i += 4) if (d[i] + d[i + 1] + d[i + 2] < 700) { const px = (i / 4) % 400; min = Math.min(min, px); max = Math.max(max, px); }
      return [min, max];
    }, source);
    const onScreen = await extent('.annot-canvas');
    assert.ok(onScreen[1] >= 0, 'the text is drawn');
    assert.ok(onScreen[1] <= 304 && onScreen[0] < 290, `the text ends at the click: ${onScreen}`);
    await editor.keyboard.press('Control+Enter');
    await editor.waitForSelector('.annot-layer', { state: 'detached' });
    await waitFor(() => editor.evaluate(() => editor.cropper.ready && document.getElementById('cropper-img').complete));
    const saved = await extent('#cropper-img');
    assert.ok(Math.abs(saved[0] - onScreen[0]) <= 2 && Math.abs(saved[1] - onScreen[1]) <= 2, `same place in the image: ${saved} vs ${onScreen}`);
    await editor.close();
  } finally {
    await setLocale('auto');
  }
});

test('long labels (Ukrainian, Russian) never push a control out of the panel or the editor', async () => {
  const setLocale = (locale) => sw.evaluate(async (locale) => { const { settings } = await chrome.storage.sync.get('settings'); await chrome.storage.sync.set({ settings: { ...settings, locale } }); }, locale);
  const inside = (page) => page.evaluate(() => {
    const W = document.documentElement.clientWidth;
    return [...document.querySelectorAll('button, select, .tab')]
      .filter((el) => el.checkVisibility() && el.getBoundingClientRect().width)
      .filter((el) => { const r = el.getBoundingClientRect(); return r.right > W + 1 || r.left < -1; })
      .map((el) => el.id || el.textContent.trim());
  });
  try {
    await setLocale('uk');
    const panel = await ctx.newPage();
    await panel.setViewportSize({ width: 360, height: 640 });
    await panel.goto(`chrome-extension://${id}/popup.html?mode=sidepanel`);
    await panel.waitForSelector('#app[data-ready="true"]', { state: 'attached' });
    await panel.evaluate((b) => setImages([{ src: b + 'photo.png', width: 30, height: 20 }, { src: b + 'wide.png', width: 40, height: 20 }]), base);
    await panel.evaluate(() => document.querySelectorAll('.gcard .gcheck').forEach((b) => b.click()));
    await panel.waitForSelector('#action-bar:not([hidden])');
    await panel.evaluate(() => new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r))));
    assert.deepEqual(await inside(panel), []);
    assert.equal(await panel.evaluate(() => { const t = document.querySelector('.tabs'); return t.scrollWidth <= t.clientWidth; }), true, 'the tabs fit');
    assert.equal(await panel.evaluate(() => { const i = document.querySelector('.action-bar-inner'); return i.scrollWidth <= i.clientWidth; }), true, 'the action bar fits');
    await panel.close();

    await setLocale('ru');
    const known = new Set(ctx.pages());
    await sw.evaluate((url) => openEditor(url), base + 'wide.png');
    const editor = await waitFor(() => ctx.pages().find((p) => !known.has(p) && p.url().includes('resize.html')));
    await editor.setViewportSize({ width: 1024, height: 700 });
    await editor.waitForSelector('.cropper-container', { timeout: 10000 });
    assert.deepEqual(await inside(editor), []);
    await editor.close();
  } finally {
    await setLocale('auto');
  }
});

test('support: the heart opens a dialog with every way to help; Esc closes it and gives the focus back', async () => {
  await freshPanel();
  await ui.click('#btn-support');
  await ui.waitForSelector('#support-modal:not([hidden])');
  assert.equal(await ui.evaluate(() => document.activeElement.id), 'support-close');
  const links = await ui.$$eval('#support-modal a.support-row:not([hidden])', (as) => as.map((a) => [a.textContent.trim(), a.href, a.target]));
  // Labels in the interface language, whatever the browser's is.
  const free = await ui.evaluate(() => ['supportStar', 'supportIssue', 'supportTranslate'].map((k) => ITK.i18n.t(k)));
  assert.deepEqual(links.map(([text]) => text), ['Ko-fi', 'PayPal', 'Buy Me a Coffee', ...free]);
  assert.ok(links.every(([, href, target]) => href.startsWith('https://') && target === '_blank'), 'every link opens a new tab on https');
  // Rating needs a Web Store install: hidden for an unpacked copy.
  assert.equal(await ui.isHidden('#support-rate'), true);
  // Behind the dialog nothing takes the focus or the keys.
  assert.equal(await ui.evaluate(() => document.querySelector('.views').inert), true);
  await ui.keyboard.press('Escape');
  await ui.waitForSelector('#support-modal', { state: 'hidden' });
  assert.equal(await ui.evaluate(() => document.activeElement.id), 'btn-support');
  // The About button opens the same dialog.
  await ui.evaluate(() => document.querySelector('.tab[data-tab="settings"]').click());
  await ui.click('#btn-support-about');
  await ui.waitForSelector('#support-modal:not([hidden])');
  await ui.click('#support-backdrop', { position: { x: 5, y: 5 } });
  await ui.waitForSelector('#support-modal', { state: 'hidden' });
  await ui.evaluate(() => document.querySelector('.tab[data-tab="images"]').click());
});

test('capture viewer: annotations applied in the editor are there after Back and after a reload', async () => {
  const dataUrl = await ui.evaluate(() => {
    const c = document.createElement('canvas'); c.width = 400; c.height = 300;
    const x = c.getContext('2d'); x.fillStyle = '#ffffff'; x.fillRect(0, 0, 400, 300);
    return c.toDataURL('image/png');
  });
  const known = new Set(ctx.pages());
  await sw.evaluate((url) => openViewer(url, { site: 'example.org', title: 'Page' }), dataUrl);
  const tab = await waitFor(() => ctx.pages().find((p) => !known.has(p) && p.url().includes('view.html')));
  await tab.setViewportSize({ width: 1100, height: 760 });
  await tab.waitForSelector('#app[data-ready="true"]');
  const centre = () => tab.evaluate(async () => {
    const img = document.getElementById('shot');
    const c = document.createElement('canvas'); c.width = img.naturalWidth; c.height = img.naturalHeight;
    const x = c.getContext('2d', { willReadFrequently: true }); x.drawImage(img, 0, 0);
    return [...x.getImageData(c.width / 2, c.height / 2, 1, 1).data.slice(0, 3)];
  });
  assert.deepEqual(await centre(), [255, 255, 255]);

  await tab.click('#btn-annotate');
  await tab.waitForSelector('.annot-layer', { timeout: 10000 });
  assert.equal(new URL(tab.url()).searchParams.has('annotate'), false, 'opened once: a reload will not reopen the layer');
  await tab.evaluate(() => new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r))));
  await tab.click('.annot-tool[data-tool="redact"]');
  await tab.waitForSelector('.annot-tool[data-tool="redact"].active');
  await tab.click('.annot-color[data-color="#111111"]');
  // Positions read at every step, from the board as it is now (it is fitted after opening).
  const at = async (fx, fy) => { const b = await tab.locator('.annot-overlay').boundingBox(); return [b.x + b.width * fx, b.y + b.height * fy]; };
  await tab.mouse.move(...await at(0.25, 0.25)); await tab.mouse.down();
  await tab.mouse.move(...await at(0.75, 0.75), { steps: 4 }); await tab.mouse.up();
  const marked = await tab.evaluate(() => {
    const c = document.querySelector('.annot-canvas');
    return [...c.getContext('2d', { willReadFrequently: true }).getImageData(c.width / 2, c.height / 2, 1, 1).data.slice(0, 3)];
  });
  assert.deepEqual(marked, [17, 17, 17], 'the mark is drawn');
  await tab.keyboard.press('Control+Enter');
  await tab.waitForSelector('.annot-layer', { state: 'detached' });

  // A reload keeps the marks, and no annotate layer comes back.
  await tab.reload();
  await tab.waitForSelector('.cropper-container', { timeout: 10000 });
  await new Promise((r) => setTimeout(r, 500));
  assert.equal(await tab.locator('.annot-layer').count(), 0);

  // Back to the viewer: the capture is the annotated one, ready to save or copy.
  await tab.click('#btn-back');
  await tab.waitForURL(/view\.html/);
  await tab.waitForSelector('#app[data-ready="true"]');
  assert.deepEqual(await centre(), [17, 17, 17]);
  await tab.close();
});

test('panel dialogs: one at a time, and the panel behind stays inert until the last one closes', async () => {
  await freshPanel();
  await ui.evaluate((b) => setImages([{ src: b + 'photo.png', width: 30, height: 20 }]), base);
  await ui.evaluate((b) => openPreview(b + 'photo.png'), base);
  await ui.evaluate(() => openSupport());
  assert.equal(await ui.isHidden('#preview-modal'), true, 'opening one closes the other');
  assert.equal(await ui.evaluate(() => document.querySelector('.views').inert), true);
  await ui.evaluate(() => closeSupport());
  assert.equal(await ui.evaluate(() => document.querySelector('.views').inert), false);
});

test('editor: an annotated web image keeps its own file name after a reload', async () => {
  await sw.evaluate(async () => { const { settings } = await chrome.storage.sync.get('settings'); await chrome.storage.sync.set({ settings: { ...settings, saveAs: false, filenamePattern: 'original', subfolder: '' } }); });
  const known = new Set(ctx.pages());
  await sw.evaluate((url) => openEditor(url), base + 'wide.png');
  const editor = await waitFor(() => ctx.pages().find((p) => !known.has(p) && p.url().includes('resize.html')));
  await editor.setViewportSize({ width: 1200, height: 800 });
  await editor.waitForSelector('.cropper-container', { timeout: 10000 });
  await editor.click('#btn-annotate');
  await editor.waitForSelector('.annot-layer');
  await editor.evaluate(() => new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r))));
  await editor.click('.annot-tool[data-tool="box"]');
  await editor.waitForSelector('.annot-tool[data-tool="box"].active');
  const at = async (fx, fy) => { const b = await editor.locator('.annot-overlay').boundingBox(); return [b.x + b.width * fx, b.y + b.height * fy]; };
  await editor.mouse.move(...await at(0.2, 0.2)); await editor.mouse.down();
  await editor.mouse.move(...await at(0.8, 0.8), { steps: 4 }); await editor.mouse.up();
  await editor.keyboard.press('Control+Enter');
  await editor.waitForSelector('.annot-layer', { state: 'detached' });
  await editor.reload();
  await editor.waitForSelector('.cropper-container', { timeout: 10000 });
  // The name the editor asks for (the test browser stores downloads under random names).
  const name = await editor.evaluate(() => new Promise((resolve) => {
    const real = ITK.ui.saveBlob;
    ITK.ui.saveBlob = (blob, filename) => { ITK.ui.saveBlob = real; resolve(filename); return Promise.resolve({ cancelled: true }); };
    document.getElementById('btn-save').click();
  }));
  assert.match(name.split('/').pop(), /^wide[._]/);
  await editor.close();
  await sw.evaluate(async () => { const { settings } = await chrome.storage.sync.get('settings'); await chrome.storage.sync.set({ settings: { ...settings, saveAs: true } }); });
});

test('annotate: ellipse, line, pen and numbered steps draw where they are placed', async () => {
  const dataUrl = await ui.evaluate(() => {
    const c = document.createElement('canvas'); c.width = 800; c.height = 400;
    const x = c.getContext('2d'); x.fillStyle = '#ffffff'; x.fillRect(0, 0, 800, 400);
    return c.toDataURL('image/png');
  });
  const known = new Set(ctx.pages());
  await sw.evaluate((url) => openEditor(url), dataUrl);
  const editor = await waitFor(() => ctx.pages().find((p) => !known.has(p) && p.url().includes('resize.html')));
  await editor.setViewportSize({ width: 1300, height: 900 });
  await editor.waitForSelector('.cropper-container', { timeout: 10000 });
  await editor.click('#btn-annotate');
  await editor.waitForSelector('.annot-layer');
  await editor.evaluate(() => new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r))));
  const at = async (x, y) => { const b = await editor.locator('.annot-overlay').boundingBox(); return [b.x + (x / 800) * b.width, b.y + (y / 400) * b.height]; };
  const pick = async (tool) => { await editor.click(`.annot-tool[data-tool="${tool}"]`); await editor.waitForSelector(`.annot-tool[data-tool="${tool}"].active`); };
  const drag = async (points) => {
    await editor.mouse.move(...await at(...points[0])); await editor.mouse.down();
    for (const p of points.slice(1)) await editor.mouse.move(...await at(...p), { steps: 3 });
    await editor.mouse.up();
  };
  const pixel = (x, y) => editor.evaluate(([x, y]) => [...document.querySelector('.annot-canvas').getContext('2d', { willReadFrequently: true }).getImageData(x, y, 1, 1).data.slice(0, 3)], [x, y]);
  const marked = async (x, y) => { const [r, g, b] = await pixel(x, y); return r + g + b < 700; };
  await editor.click('.annot-color[data-color="#ef4444"]');

  await pick('ellipse');
  await drag([[40, 40], [240, 160]]);
  assert.equal(await marked(140, 41), true, 'the ellipse touches the top of its box');
  assert.equal(await marked(140, 100), false, 'and is hollow');
  await pick('line');
  await drag([[300, 50], [500, 50]]);
  assert.equal(await marked(400, 50), true, 'the line');
  await pick('pen');
  await drag([[300, 200], [350, 260], [420, 210], [480, 280]]);
  assert.equal(await marked(350, 260), true, 'the pen follows the pointer');
  await pick('step');
  await editor.mouse.click(...await at(600, 100));
  await editor.mouse.click(...await at(700, 300));
  assert.deepEqual(await pixel(592, 100), [239, 68, 68], 'a red disc where the step was placed');
  assert.equal(await marked(692, 300), true, 'the second step');
  // Undo takes off the last step only.
  await editor.keyboard.press('Control+z');
  assert.equal(await marked(692, 300), false);
  assert.equal(await marked(592, 100), true);
  // Shortcuts pick the new tools too.
  for (const [key, tool] of [['e', 'ellipse'], ['l', 'line'], ['d', 'pen'], ['n', 'step']]) {
    await editor.keyboard.press(key);
    await editor.waitForSelector(`.annot-tool[data-tool="${tool}"].active`);
  }
  await editor.close();
});

// A tall page of 20 coloured bands (200 px each): every row of a capture tells where it came from.
const BAND_COLOURS = Array.from({ length: 20 }, (_, b) => [(b * 53) % 256, (b * 97 + 40) % 256, (b * 31 + 80) % 256]);
FIXTURES['bands.html'] = Buffer.from('<!doctype html><title>bands</title><style>body{margin:0}div{height:200px}</style><body>'
  + BAND_COLOURS.map((c) => `<div style="background:rgb(${c.join(',')})"></div>`).join('') + '</body>');

async function areaPage() {
  const page = await screenPage('bands.html');
  await page.bringToFront();
  const tabId = await tabIdOf(base + 'bands.html');
  assert.deepEqual(await send({ action: 'startCapture', tabId }), { success: true });
  await page.waitForSelector('#imagetoolkit-capture-overlay');
  await page.bringToFront();
  return page;
}

// The band of each row down the middle of the capture shown in the viewer.
async function viewerBands(viewer) {
  return viewer.evaluate((colours) => {
    const img = document.querySelector('#shots img') || document.getElementById('shot');
    const c = document.createElement('canvas'); c.width = img.naturalWidth; c.height = img.naturalHeight;
    const x = c.getContext('2d', { willReadFrequently: true }); x.drawImage(img, 0, 0);
    const d = x.getImageData(Math.floor(c.width / 2), 0, 1, c.height).data;
    const runs = [];
    for (let r = 0; r < c.height; r++) {
      let best = -1, dist = 1e9;
      colours.forEach((col, b) => { const k = Math.abs(col[0] - d[r * 4]) + Math.abs(col[1] - d[r * 4 + 1]) + Math.abs(col[2] - d[r * 4 + 2]); if (k < dist) { dist = k; best = b; } });
      if (dist > 12) continue;
      const last = runs.at(-1);
      if (last && last.b === best) last.n++; else runs.push({ b: best, n: 1 });
    }
    return { w: c.width, h: c.height, runs };
  }, BAND_COLOURS);
}

test('area capture: the area is held by the page — scrolling while drawing extends it, its top stays put', async () => {
  const page = await areaPage();
  const known = new Set(ctx.pages());
  // Start inside band 0 (at 100 px), scroll down 1500 px while drawing, release at window y 300.
  await page.mouse.move(150, 100);
  await page.mouse.down();
  await page.mouse.move(200, 300, { steps: 3 });
  await page.mouse.wheel(0, 1500);
  await waitFor(() => page.evaluate(() => scrollY >= 1400));
  await page.mouse.move(250, 300, { steps: 3 });
  await page.mouse.up();
  const sel = await page.evaluate(() => { const b = document.querySelector('#imagetoolkit-capture-overlay > div'); const r = b.getBoundingClientRect(); return { top: r.top + scrollY, h: r.height }; });
  assert.ok(Math.abs(sel.top - 100) <= 2, `top stays where it was drawn: ${sel.top}`);
  assert.ok(sel.h > 1500, `the area grew with the scroll: ${sel.h}`);
  await page.click('#imagetoolkit-capture-overlay button[data-act="capture"]');
  const viewer = await waitFor(() => ctx.pages().find((p) => !known.has(p) && p.url().includes('view.html')), 20000);
  await viewer.waitForSelector('#app[data-ready="true"]', { timeout: 20000 });
  const dpr = await page.evaluate(() => devicePixelRatio);
  const { h, runs } = await viewerBands(viewer);
  assert.ok(Math.abs(h - Math.round(sel.h * dpr)) <= 2 * dpr, `as tall as the area: ${h} vs ${sel.h * dpr}`);
  // From band 0 (its lower half) to band 8, each once and in order: no gap, no repeat.
  assert.deepEqual(runs.map((r) => r.b), [0, 1, 2, 3, 4, 5, 6, 7, 8]);
  for (const r of runs.slice(1, -1)) assert.ok(Math.abs(r.n - 200 * dpr) <= 2, `band ${r.b}: ${r.n} rows`);
  await viewer.close();
  await page.close();
});

test('area capture: handles resize the area, a tiny drag is not an area, Esc cancels', async () => {
  const page = await areaPage();
  const known = new Set(ctx.pages());
  // A 4 px drag is no area: the hint comes back and nothing is captured.
  await page.mouse.move(100, 100); await page.mouse.down(); await page.mouse.move(104, 103); await page.mouse.up();
  assert.equal(await page.isVisible('#imagetoolkit-capture-overlay button[data-act="capture"]'), false);
  await page.mouse.move(100, 100); await page.mouse.down(); await page.mouse.move(300, 200, { steps: 4 }); await page.mouse.up();
  // Pull the bottom-right handle 100 px further each way.
  const handle = await page.locator('#imagetoolkit-capture-overlay [data-dir="se"]').boundingBox();
  await page.mouse.move(handle.x + 5, handle.y + 5); await page.mouse.down();
  await page.mouse.move(handle.x + 105, handle.y + 105, { steps: 4 }); await page.mouse.up();
  assert.equal(await page.textContent('#imagetoolkit-capture-overlay > div:nth-child(2)'), '300 × 200');
  await page.keyboard.press('Enter'); // Enter captures, like the button
  const viewer = await waitFor(() => ctx.pages().find((p) => !known.has(p) && p.url().includes('view.html')), 10000);
  await viewer.waitForSelector('#app[data-ready="true"]');
  const dpr = await page.evaluate(() => devicePixelRatio);
  assert.equal(await viewer.textContent('#info-text'), `${300 * dpr} × ${200 * dpr} px`);
  await viewer.close();
  // Esc leaves without capturing.
  await send({ action: 'startCapture', tabId: await tabIdOf(base + 'bands.html') });
  await page.waitForSelector('#imagetoolkit-capture-overlay');
  await page.keyboard.press('Escape');
  await page.waitForSelector('#imagetoolkit-capture-overlay', { state: 'detached' });
  await page.close();
});

// A card with a paragraph inside, a click counter, and a section taller than the window.
FIXTURES['elements.html'] = Buffer.from('<!doctype html><title>elements</title><style>body{margin:0}'
  + '.card{position:absolute;left:40px;top:60px;width:300px;height:200px;background:rgb(30,120,200)}.card p{margin:20px;height:60px;background:rgb(250,200,40)}'
  + '#tall{position:absolute;left:0;top:400px;width:500px}#tall div{height:200px}</style><body>'
  + '<div class="card" onclick="window.clicks=(window.clicks||0)+1"><p onclick="window.clicks=(window.clicks||0)+1">text</p></div><section id="tall">'
  + BAND_COLOURS.slice(0, 8).map((c) => `<div style="background:rgb(${c.join(',')})"></div>`).join('') + '</section></body>');

test('element capture: the element under the pointer, a larger one with the wheel, the whole of a tall one; the page sees no click', async () => {
  // A freshly sized window for each capture (closing a viewer tab can resize it).
  let page, tabId, dpr;
  const fresh = async () => {
    await page?.close();
    page = await screenPage('elements.html');
    await page.bringToFront();
    tabId = await tabIdOf(base + 'elements.html');
    dpr = await page.evaluate(() => devicePixelRatio);
  };
  await fresh();
  const pick = async () => {
    assert.deepEqual(await send({ action: 'captureElement', tabId }), { success: true });
    await page.waitForSelector('#imagetoolkit-pick-overlay');
    await page.bringToFront();
  };
  const label = () => page.evaluate(() => document.querySelector('#imagetoolkit-pick-overlay > div:nth-child(2)').textContent);
  // mouse.wheel() returns before the page has handled the event: wait for the label to follow.
  const labelAfterWheel = async (re) => {
    await waitFor(async () => re.test(await label()), 3000).catch(() => {});
    return label();
  };
  const viewerOf = async (known) => {
    const viewer = await waitFor(() => ctx.pages().find((p) => !known.has(p) && p.url().includes('view.html')), 20000);
    await viewer.waitForSelector('#app[data-ready="true"]', { timeout: 20000 });
    return viewer;
  };

  // The paragraph under the pointer, then its card with the wheel (and back with ↓, up with ↑).
  await pick();
  await page.mouse.move(100, 100);
  assert.match(await label(), /^p {2}260 × 60$/);
  await page.mouse.wheel(0, -100);
  assert.match(await labelAfterWheel(/^div\.card {2}300 × 200$/), /^div\.card {2}300 × 200$/);
  await page.keyboard.press('ArrowDown');
  assert.match(await label(), /^p /);
  await page.keyboard.press('ArrowUp');
  let known = new Set(ctx.pages());
  await page.mouse.click(100, 100);
  let viewer = await viewerOf(known);
  assert.equal(await viewer.textContent('#info-text'), `${300 * dpr} × ${200 * dpr} px`);
  await viewer.close();
  assert.equal(await page.evaluate(() => window.clicks || 0), 0);
  assert.equal(await page.$('#imagetoolkit-pick-overlay'), null);

  // Taller than the window: captured whole, band after band.
  await fresh();
  await pick();
  await page.mouse.move(250, 500);
  await page.mouse.wheel(0, -100);
  assert.match(await labelAfterWheel(/^section#tall {2}500 × 1600$/), /^section#tall {2}500 × 1600$/);
  known = new Set(ctx.pages());
  await page.keyboard.press('Enter');
  viewer = await viewerOf(known);
  const { w, h, runs } = await viewerBands(viewer);
  assert.equal(w, 500 * dpr);
  assert.ok(Math.abs(h - 1600 * dpr) <= 2 * dpr, `as tall as the element: ${h}`);
  assert.deepEqual(runs.map((r) => r.b), [0, 1, 2, 3, 4, 5, 6, 7]);
  await viewer.close();

  // Esc leaves without capturing, and the page's clicks work again.
  await fresh();
  await pick();
  await page.keyboard.press('Escape');
  await page.waitForSelector('#imagetoolkit-pick-overlay', { state: 'detached' });
  await page.mouse.click(100, 100);
  assert.equal(await page.evaluate(() => window.clicks || 0), 2); // the paragraph's and its card's
  await page.close();
});

// A picture under a transparent layer, a CSS background, and plain text.
FIXTURES['covered.html'] = Buffer.from('<!doctype html><title>covered</title><style>body{margin:0;font:16px sans-serif}'
  + '.post{position:absolute;left:20px;top:20px;width:200px;height:150px}.post img{width:100%;height:100%}.post i{position:absolute;inset:0}'
  + '.hero{position:absolute;left:260px;top:20px;width:200px;height:150px;background:url(wide.png) center/cover}p{position:absolute;left:20px;top:300px}</style><body>'
  + '<div class="post"><img src="photo.png" alt=""><i></i></div><div class="hero"></div><p>Just text</p></body>');

test('context menu: the image under the pointer is found under a transparent layer and in a CSS background', async () => {
  const page = await ctx.newPage();
  await page.goto(base + 'covered.html');
  await page.bringToFront();
  const tab = await sw.evaluate((u) => chrome.tabs.query({ url: u }).then((t) => t[0]), base + 'covered.html');
  const at = async (x, y) => {
    await page.mouse.click(x, y, { button: 'right' });
    return sw.evaluate((t) => imageAtPointer(t, 0), tab);
  };
  assert.equal(await at(100, 80), base + 'photo.png');   // covered by an empty <i>
  assert.equal(await at(350, 80), base + 'wide.png');    // a background
  assert.equal(await at(40, 305), null);                 // text: nothing
  // Choosing "Save as PNG" there saves the picture under the layer.
  await page.mouse.click(100, 80, { button: 'right' });
  const saved = await sw.evaluate(async (t) => {
    const { settings } = await chrome.storage.sync.get('settings');
    await chrome.storage.sync.set({ settings: { ...settings, saveAs: false, showNotification: false, filenamePattern: 'original', subfolder: '' } });
    return onMenuClick({ menuItemId: 'save-as-png', frameId: 0, pageUrl: t.url }, t);
  }, tab);
  assert.equal(saved.filename, 'photo.png', JSON.stringify(saved));
  await page.close();
});

test('shortcuts: open the panel and every capture can have one; About lists those set and links to change them', async () => {
  const commands = await sw.evaluate(() => chrome.commands.getAll());
  assert.deepEqual(commands.map((c) => c.name).filter((n) => !n.startsWith('_')).sort(), ['capture-area', 'capture-element', 'capture-full-page', 'capture-visible', 'open-panel', 'record-area', 'record-tab']);
  await freshPanel();
  await ui.click('#tab-btn-settings');
  const listed = await ui.evaluate(() => [...document.querySelectorAll('#shortcut-list [data-command]')].map((p) => `${p.dataset.command}=${p.querySelector('kbd').textContent}`));
  const set = commands.filter((c) => c.shortcut).map((c) => `${c.name}=${c.shortcut}`);
  assert.deepEqual(listed.sort(), set.filter((x) => !x.startsWith('_')).sort());
  assert.ok(listed.some((x) => x.startsWith('capture-area=')), listed.join());
  assert.equal(await ui.isVisible('#btn-shortcuts'), true);
  // The panel's own button picks an element too.
  assert.equal(await ui.getAttribute('#btn-capture-element', 'title'), await ui.evaluate(() => t('captureElement')));
  await ui.click('#tab-btn-images');
});

test('capture history: each capture is kept with a preview, opens again after its tab closed, and can be deleted', async () => {
  await sw.evaluate(async () => { await ITK.history.clear(); const { settings } = await chrome.storage.sync.get('settings'); await chrome.storage.sync.set({ settings: { ...settings, keepHistory: true } }); });
  const page = await screenPage('elements.html');
  await page.bringToFront();
  const tabId = await tabIdOf(base + 'elements.html');
  const dpr = await page.evaluate(() => devicePixelRatio);
  let known = new Set(ctx.pages());
  await send({ action: 'captureVisible', tabId });
  let viewer = await waitFor(() => ctx.pages().find((p) => !known.has(p) && p.url().includes('view.html')), 20000);
  await viewer.waitForSelector('#app[data-ready="true"]');
  const shown = await viewer.textContent('#info-text');
  const entry = await waitFor(() => sw.evaluate(() => ITK.history.list().then((l) => l[0] && { site: l[0].site, title: l[0].title, w: l[0].width, h: l[0].height, parts: l[0].parts.length, thumb: l[0].thumb?.type })));
  assert.deepEqual(entry, { site: new URL(base).hostname, title: 'elements', w: 800 * dpr, h: 600 * dpr, parts: 1, thumb: 'image/jpeg' });
  assert.equal(shown, `${entry.w} × ${entry.h} px`);
  await viewer.close();
  await page.close();

  // The panel lists it; a click opens it again in a viewer tab, the same size.
  await freshPanel();
  await ui.click('#tab-btn-tools');
  await ui.waitForSelector('#history-list .hist');
  assert.equal(await ui.isVisible('#history-empty'), false);
  assert.match(await ui.textContent('#history-list .hist-site'), /127\.0\.0\.1|localhost/);
  known = new Set(ctx.pages());
  await ui.evaluate(() => { window.close = () => { window.__closed = true; }; }); // the popup closes itself; the test needs it
  await ui.click('#history-list .hist-open');
  viewer = await waitFor(() => ctx.pages().find((p) => !known.has(p) && p.url().includes('view.html')), 20000);
  await viewer.waitForSelector('#app[data-ready="true"]');
  assert.equal(await viewer.textContent('#info-text'), shown);
  await viewer.close();
  assert.equal(await ui.evaluate(() => window.__closed), true);
  // Opening it again did not add a copy.
  assert.equal(await sw.evaluate(() => ITK.history.list().then((l) => l.length)), 1);

  // Deleting one; Clear asks for a second click; turning the setting off deletes everything.
  await sw.evaluate(async () => { const [e] = await ITK.history.list(); await ITK.history.add({ ...e }); await ITK.history.add({ ...e }); });
  await ui.evaluate(() => renderHistory());
  await waitFor(() => ui.evaluate(() => document.querySelectorAll('#history-list .hist').length === 3));
  await ui.locator('#history-list .hist').first().hover();
  await ui.click('#history-list .hist-del');
  await waitFor(() => ui.evaluate(() => document.querySelectorAll('#history-list .hist').length === 2));
  await ui.click('#btn-history-clear');
  assert.equal(await ui.textContent('#btn-history-clear'), await ui.evaluate(() => t('historyClearConfirm')));
  assert.equal(await sw.evaluate(() => ITK.history.list().then((l) => l.length)), 2);
  await ui.click('#btn-history-clear');
  await waitFor(() => ui.evaluate(() => document.querySelectorAll('#history-list .hist').length === 0));
  assert.equal(await ui.isVisible('#history-empty'), true);
  await sw.evaluate(() => ITK.history.add({ site: 'x', title: 'x', width: 1, height: 1, size: 1, parts: [new Blob(['x'])], thumb: null, meta: null }));
  await ui.click('#tab-btn-settings');
  await ui.uncheck('#setting-keep-history');
  await waitFor(() => sw.evaluate(() => ITK.history.list().then((l) => l.length === 0)));
  // Off: new captures are not kept.
  const off = await screenPage('elements.html');
  known = new Set(ctx.pages());
  await send({ action: 'captureVisible', tabId: await tabIdOf(base + 'elements.html') });
  viewer = await waitFor(() => ctx.pages().find((p) => !known.has(p) && p.url().includes('view.html')), 20000);
  await viewer.waitForSelector('#app[data-ready="true"]');
  await new Promise((r) => setTimeout(r, 1500));
  assert.equal(await sw.evaluate(() => ITK.history.list().then((l) => l.length)), 0);
  await viewer.close();
  await off.close();
  await ui.check('#setting-keep-history');
  await ui.click('#tab-btn-images');
});

test('GIF encoder: interface colours come back exact, unchanged frames are dropped and timing is kept', async () => {
  await freshPanel();
  await ui.addScriptTag({ url: `chrome-extension://${id}/lib/gif.js` });
  const r = await ui.evaluate(async () => {
    const W = 64, H = 48;
    const flat = (rgb) => { const f = new Uint8ClampedArray(W * H * 4); for (let i = 0; i < f.length; i += 4) f.set([...rgb, 255], i); return f; };
    const box = (base, x0, rgb) => { const f = new Uint8ClampedArray(base); for (let y = 8; y < 24; y++) for (let x = x0; x < x0 + 16; x++) f.set([...rgb, 255], (y * W + x) * 4); return f; };
    const bg = flat([30, 30, 46]);
    const seq = [bg, box(bg, 4, [243, 139, 168]), box(bg, 4, [243, 139, 168]), box(bg, 30, [166, 227, 161]), box(box(bg, 30, [166, 227, 161]), 40, [137, 180, 250])];
    const enc = new ITK.gif.GifEncoder(W, H);
    const kept = seq.map((f, i) => enc.addFrame(f, 1000 + i * 150));
    const { bytes, frames, duration } = enc.finish(1000 + 5 * 150);
    const dec = new ImageDecoder({ data: bytes, type: 'image/gif' });
    await dec.tracks.ready;
    await dec.completed;
    const count = dec.tracks.selectedTrack.frameCount;
    const ctx = new OffscreenCanvas(W, H).getContext('2d');
    const want = seq.filter((_, i) => kept[i]);
    const diffs = [], delays = [];
    for (let i = 0; i < count; i++) {
      const { image } = await dec.decode({ frameIndex: i });
      delays.push(Math.round(image.duration / 1000));
      ctx.drawImage(image, 0, 0);
      image.close();
      const got = ctx.getImageData(0, 0, W, H).data;
      let worst = 0;
      for (let k = 0; k < got.length; k++) worst = Math.max(worst, Math.abs(got[k] - want[i][k]));
      diffs.push(worst);
    }
    return { kept, frames, duration, count, diffs, delays };
  });
  assert.deepEqual(r.kept, [true, true, false, true, true]);
  assert.equal(r.frames, 4);
  assert.equal(r.count, 4);
  assert.deepEqual(r.diffs, [0, 0, 0, 0], 'flat colours exact');
  assert.deepEqual(r.delays, [150, 300, 150, 150], 'the repeated frame lengthens the one before');
  assert.equal(r.duration, 750);
});

// A page that changes all the time: a box moves and changes colour every 120 ms.
FIXTURES['anim.html'] = Buffer.from('<!doctype html><title>anim</title><body style="margin:0;background:#eff1f5">'
  + '<div id="b" style="position:absolute;top:40px;width:80px;height:80px"></div><script>let n=0;const b=document.getElementById("b");'
  + 'setInterval(()=>{n++;b.style.left=(n*17%600)+"px";b.style.background=`hsl(${n*47%360} 70% 50%)`;},120);</script></body>');

test('recording the tab: a GIF that plays in the viewer, saved as it is and kept in the history', async () => {
  await sw.evaluate(async () => { await ITK.history.clear(); const { settings } = await chrome.storage.sync.get('settings'); await chrome.storage.sync.set({ settings: { ...settings, keepHistory: true, saveAs: false } }); });
  const page = await screenPage('anim.html');
  await page.bringToFront();
  const tabId = await tabIdOf(base + 'anim.html');
  const started = await send({ action: 'startRecording', tabId });
  assert.equal(started.success, true, JSON.stringify(started));
  // No click on the toolbar icon here: no tab capture, screenshots instead.
  assert.equal(started.mode, 'shots');
  assert.equal((await send({ action: 'startRecording', tabId })).error, 'busy');
  const state = await send({ action: 'getRecording' });
  assert.equal(state.recording.tabId, tabId);
  assert.equal(state.maxMs, 60000);
  await new Promise((r) => setTimeout(r, 2200));
  assert.match(await sw.evaluate(() => chrome.action.getBadgeText({})), /^0:0[1-3]$/);

  // The panel shows it and stops it.
  await freshPanel();
  await ui.waitForSelector('#record-bar:not([hidden])');
  assert.match(await ui.textContent('#record-time'), /^0:0\d \/ 1:00$/);
  assert.equal(await ui.getAttribute('#btn-record', 'aria-pressed'), 'true');
  await page.bringToFront();
  await new Promise((r) => setTimeout(r, 1200));
  const known = new Set(ctx.pages());
  await ui.evaluate(() => { window.close = () => { window.__closed = true; }; });
  await ui.click('#btn-record-stop');
  const viewer = await waitFor(() => ctx.pages().find((p) => !known.has(p) && p.url().includes('view.html')), 30000);
  await viewer.waitForSelector('#app[data-ready="true"]');
  assert.equal(await ui.isVisible('#record-bar'), false);
  assert.equal(await sw.evaluate(() => chrome.action.getBadgeText({})), '');
  assert.equal((await send({ action: 'getRecording' })).recording, null);

  // An animation, at the page's size (screenshots are in device pixels, scaled to 960 at most).
  assert.equal(await viewer.getAttribute('#app', 'data-animated'), 'true');
  for (const sel of ['#btn-crop', '#btn-annotate', '#view-format', '#btn-copy', '#btn-pdf', '#btn-print']) assert.equal(await viewer.isVisible(sel), false, sel);
  const gif = await viewer.evaluate(async () => {
    const blob = await (await fetch(document.getElementById('shot').src)).blob();
    const dec = new ImageDecoder({ data: await blob.arrayBuffer(), type: 'image/gif' });
    await dec.tracks.ready;
    await dec.completed;
    const img = document.getElementById('shot');
    return { type: blob.type, frames: dec.tracks.selectedTrack.frameCount, w: img.naturalWidth, h: img.naturalHeight, heading: document.getElementById('viewer-heading').textContent };
  });
  const dpr = await page.evaluate(() => devicePixelRatio);
  const scale = Math.min(1, 960 / (800 * dpr));
  assert.equal(gif.type, 'image/gif');
  assert.ok(gif.frames >= 3, `frames: ${gif.frames}`);
  assert.equal(gif.w, Math.round(800 * dpr * scale));
  assert.equal(gif.h, Math.round(600 * dpr * scale));
  assert.equal(gif.heading, await viewer.evaluate(() => ITK.i18n.t('viewerRecording')));
  assert.match(await viewer.textContent('#parts-text'), new RegExp(`^GIF · ${gif.frames} \\S+ · \\d+\\.\\d s · `));

  // Save keeps the GIF itself.
  const before = await sw.evaluate(() => chrome.downloads.search({}).then((d) => d.length));
  await viewer.click('#btn-save');
  const item = await waitFor(() => sw.evaluate((n) => chrome.downloads.search({ orderBy: ['-startTime'] }).then((d) => (d.length > n && d[0].state === 'complete' ? d[0] : null)), before), 15000);
  assert.equal(item.mime, 'image/gif');
  assert.equal(item.fileSize, await viewer.evaluate(async () => (await (await fetch(document.getElementById('shot').src)).blob()).size), 'the GIF itself');

  // Cutting shows the frame at the slider in place of the animation; Esc leaves it as it was.
  await viewer.click('#btn-trim');
  await viewer.waitForSelector('#trim-bar:not([hidden])');
  await viewer.evaluate(() => { const input = document.getElementById('trim-start'); input.value = '500'; input.dispatchEvent(new Event('input', { bubbles: true })); });
  await viewer.waitForSelector('#trim-preview');
  assert.equal(await viewer.isVisible('#shot'), false);
  assert.equal(await viewer.textContent('#trim-start-time'), '0.5 s');
  await viewer.keyboard.press('Escape');
  await viewer.waitForSelector('#trim-bar[hidden]', { state: 'attached' });
  assert.equal(await viewer.$('#trim-preview'), null);
  assert.equal(await viewer.isVisible('#shot'), true);

  // Kept in the history, marked as a GIF; it opens again as an animation.
  const entry = await waitFor(() => sw.evaluate(() => ITK.history.list().then((l) => l[0] && { type: l[0].parts[0].type, animation: l[0].meta?.animation })));
  assert.equal(entry.type, 'image/gif');
  assert.equal(entry.animation.frames, gif.frames);
  await viewer.close();
  await ui.click('#tab-btn-tools');
  await ui.evaluate(() => renderHistory());
  await ui.waitForSelector('#history-list .hist-gif');
  await ui.click('#tab-btn-images');

  // After a delay (counted down on that tab's icon), the tab's icon shows the recording's clock.
  // Closing the recorded tab ends the recording (the GIF opens anyway).
  assert.deepEqual(await send({ action: 'startRecording', tabId, delay: 1 }), { success: true, delay: 1 });
  await waitFor(() => send({ action: 'getRecording' }).then((r) => r.recording), 8000);
  await new Promise((r) => setTimeout(r, 1500));
  assert.match(await sw.evaluate((t) => chrome.action.getBadgeText({ tabId: t }), tabId), /^0:0\d$/);
  const known2 = new Set(ctx.pages());
  await page.close();
  const second = await waitFor(() => ctx.pages().find((p) => !known2.has(p) && p.url().includes('view.html')), 30000);
  await second.waitForSelector('#app[data-ready="true"]');
  assert.equal(await second.getAttribute('#app', 'data-animated'), 'true');
  await second.close();
  assert.equal((await send({ action: 'getRecording' })).recording, null);

  // Pages that cannot be captured are refused.
  const restricted = await ctx.newPage();
  await restricted.goto('chrome://version').catch(() => {});
  await restricted.bringToFront();
  const rid = await sw.evaluate(async () => (await chrome.tabs.query({ active: true, lastFocusedWindow: true })).at(0)?.id);
  assert.ok(Number.isInteger(rid));
  assert.equal((await send({ action: 'startRecording', tabId: rid })).error, 'restricted');
  assert.equal((await send({ action: 'startRecording', tabId: rid, area: true })).error, 'restricted');
  await restricted.close();
});

test('recording an area as WebM: chosen on the page, outlined while it records, plays, is cut to the frame and kept', async () => {
  await sw.evaluate(async () => { await ITK.history.clear(); const { settings } = await chrome.storage.sync.get('settings'); await chrome.storage.sync.set({ settings: { ...settings, keepHistory: true, saveAs: false, recordFormat: 'gif' } }); });
  const page = await screenPage('anim.html');
  const tabId = await tabIdOf(base + 'anim.html');
  const dpr = await page.evaluate(() => devicePixelRatio);

  // The record button opens the choices: GIF or WebM (remembered), the whole tab or an area.
  await freshPanel();
  await ui.evaluate((id) => { state.tabId = id; window.close = () => { window.__closed = true; }; }, tabId);
  await ui.click('#btn-record');
  await ui.waitForSelector('#record-menu:popover-open');
  assert.equal(await ui.getAttribute('#btn-record', 'aria-expanded'), 'true');
  assert.equal(await ui.getAttribute('#record-format .seg.active', 'data-value'), 'gif');
  assert.equal(await ui.textContent('#record-format-hint'), await ui.evaluate(() => t('recordGifHint')));
  await ui.click('#record-format [data-value="webm"]');
  assert.equal(await ui.textContent('#record-format-hint'), await ui.evaluate(() => t('recordWebmHint')));
  await waitFor(() => sw.evaluate(() => chrome.storage.sync.get('settings').then(({ settings }) => settings.recordFormat === 'webm')));
  await ui.click('#btn-record-area');
  // The area being chosen is kept in session storage, so a worker stopped meanwhile still knows it.
  assert.equal(await sw.evaluate((id) => chrome.storage.session.get(`pendingAreaRecord:${id}`).then((o) => o[`pendingAreaRecord:${id}`]?.format), tabId), 'webm');
  assert.equal(await ui.evaluate(() => document.getElementById('record-menu').matches(':popover-open')), false);

  // The area is drawn on the page, inside the window; Record starts on it.
  await page.waitForSelector('#imagetoolkit-capture-overlay');
  await page.bringToFront();
  assert.equal(await page.isVisible('#imagetoolkit-capture-overlay button[data-act="copy"]'), false);
  await page.mouse.move(100, 30); await page.mouse.down(); await page.mouse.move(500, 230, { steps: 4 }); await page.mouse.up();
  assert.equal(await page.textContent('#imagetoolkit-capture-overlay button[data-act="capture"]'), await ui.evaluate(() => t('recordAction')));
  await page.click('#imagetoolkit-capture-overlay button[data-act="capture"]');
  const rec = await waitFor(() => send({ action: 'getRecording' }).then((r) => r.recording && r), 8000);
  assert.equal(rec.recording.format, 'webm');
  assert.equal(rec.maxMs, 5 * 60 * 1000);
  assert.deepEqual(rec.recording.rect, { x: 100, y: 30, width: 400, height: 200 });
  assert.equal(await page.isVisible('#imagetoolkit-capture-overlay'), false);
  // Outlined just outside the area, so the outline is never in the recording.
  const outline = await page.evaluate(() => { const r = document.getElementById('imagetoolkit-record-frame')?.getBoundingClientRect(); return r && [r.x, r.y, r.width, r.height]; });
  assert.deepEqual(outline, [96, 26, 408, 208]);
  // The selection was used up: a second Record from the page starts nothing.
  assert.equal(await sw.evaluate((id) => chrome.storage.session.get(`pendingAreaRecord:${id}`).then((o) => o[`pendingAreaRecord:${id}`] ?? null), tabId), null);
  // No second selection while recording, nor a selection nobody asked for.
  assert.equal((await send({ action: 'startRecording', tabId, area: true })).error, 'busy');
  await new Promise((r) => setTimeout(r, 3200));
  const known = new Set(ctx.pages());
  assert.equal((await send({ action: 'stopRecording' })).success, true);
  const viewer = await waitFor(() => ctx.pages().find((p) => !known.has(p) && p.url().includes('view.html')), 30000);
  await viewer.waitForSelector('#app[data-ready="true"]');
  assert.equal(await page.$('#imagetoolkit-record-frame'), null);

  // A video of the area, at its own size.
  const even = (n) => Math.max(2, Math.round(n / 2) * 2);
  const video = await viewer.evaluate(async () => {
    const v = document.getElementById('shot');
    const blob = await (await fetch(v.src)).blob();
    return { tag: v.tagName, type: blob.type, size: blob.size, w: v.videoWidth, h: v.videoHeight, duration: v.duration, frames: ITK.webm.read(new Uint8Array(await blob.arrayBuffer())).frames.length };
  });
  assert.equal(video.tag, 'VIDEO');
  assert.equal(video.type, 'video/webm');
  assert.equal(video.w, even(Math.round(400 * dpr)));
  assert.equal(video.h, even(Math.round(200 * dpr)));
  assert.ok(video.duration > 2.5 && video.duration < 6, `duration ${video.duration}`);
  assert.ok(video.frames >= 3, `frames ${video.frames}`);
  assert.match(await viewer.textContent('#parts-text'), /^WebM · \d+ \S+ · \d+\.\d s · /);
  assert.equal(await viewer.isVisible('#btn-trim'), true);
  for (const sel of ['#btn-crop', '#btn-annotate', '#view-format', '#btn-copy', '#btn-pdf']) assert.equal(await viewer.isVisible(sel), false, sel);

  // Cut: keep from 1.0 s to 2.0 s.
  await viewer.click('#btn-trim');
  await viewer.waitForSelector('#trim-bar:not([hidden])');
  assert.equal(await viewer.evaluate(() => document.getElementById('trim-end').value), await viewer.evaluate(() => document.getElementById('trim-end').max));
  await viewer.evaluate(() => {
    for (const [id, value] of [['trim-start', 1000], ['trim-end', 2000]]) {
      const input = document.getElementById(id);
      input.value = String(value);
      input.dispatchEvent(new Event('input', { bubbles: true }));
    }
  });
  assert.equal(await viewer.textContent('#trim-length'), '1.0 s');
  await viewer.click('#trim-apply');
  await viewer.waitForSelector('#trim-bar[hidden]', { state: 'attached' });
  const cut = await waitFor(() => viewer.evaluate(async () => {
    const v = document.getElementById('shot');
    if (v.readyState < 1) return null;
    const blob = await (await fetch(v.src)).blob();
    return { type: blob.type, size: blob.size, duration: v.duration, w: v.videoWidth };
  }), 15000);
  assert.equal(cut.type, 'video/webm');
  assert.ok(Math.abs(cut.duration - 1) < 0.15, `cut duration ${cut.duration}`);
  assert.equal(cut.w, video.w);
  assert.match(await viewer.textContent('#parts-text'), /^WebM · \d+ \S+ · 1\.0 s · /);

  // Save keeps the cut video as it is.
  const before = await sw.evaluate(() => chrome.downloads.search({}).then((d) => d.length));
  await viewer.click('#btn-save');
  const item = await waitFor(() => sw.evaluate((n) => chrome.downloads.search({ orderBy: ['-startTime'] }).then((d) => (d.length > n && d[0].state === 'complete' ? d[0] : null)), before), 15000);
  assert.equal(item.mime, 'video/webm');
  // (Playwright names downloads itself; the name asked for ends in .webm.)
  assert.match(await viewer.evaluate(() => ITK.buildFilename('data:,', { format: 'webm', sourceName: 'recording' })), /\.webm$/);
  assert.equal(item.fileSize, cut.size);

  // The recent captures keep the recording as it was, with a picture of its first frame.
  const entry = await waitFor(() => sw.evaluate(() => ITK.history.list().then((l) => l[0] && { type: l[0].parts[0].type, size: l[0].size, video: l[0].meta?.video, thumb: l[0].thumb?.size, w: l[0].width })));
  assert.equal(entry.type, 'video/webm');
  assert.equal(entry.size, video.size);
  assert.equal(entry.w, video.w);
  assert.ok(entry.thumb > 0 && entry.video.frames > 0);
  await viewer.close();
  await ui.click('#tab-btn-tools');
  await ui.evaluate(() => renderHistory());
  await ui.waitForSelector('#history-list .hist-gif');
  assert.equal(await ui.textContent('#history-list .hist-gif'), 'WebM');
  await ui.click('#tab-btn-images');
  await sw.evaluate(async () => { const { settings } = await chrome.storage.sync.get('settings'); await chrome.storage.sync.set({ settings: { ...settings, recordFormat: 'gif' } }); });
  await page.close();
});

test('recording an area: when the window is resized, the recording keeps to the outlined part of the page', async () => {
  const key = await sw.evaluate(async () => {
    // The page as screenshots: red up to x=100, blue to x=200, green beyond (only once the
    // window is wider). The area is the middle half of the first, 200 px wide, window.
    const shot = async (width) => {
      const c = new OffscreenCanvas(width, 100), x = c.getContext('2d');
      x.fillStyle = '#ff0000'; x.fillRect(0, 0, 100, 100);
      x.fillStyle = '#0000ff'; x.fillRect(100, 0, 100, 100);
      x.fillStyle = '#00ff00'; x.fillRect(200, 0, Math.max(0, width - 200), 100);
      return blobToDataUrl(await c.convertToBlob({ type: 'image/png' }));
    };
    await offscreenRequest({ action: 'record-start', format: 'gif', maxWidth: 960, maxHeight: 960, fps: 10, crop: { x: 0.25, y: 0, width: 0.5, height: 1 } });
    await offscreenRequest({ action: 'record-frame', dataUrl: await shot(200), at: 1000 });
    await offscreenRequest({ action: 'record-frame', dataUrl: await shot(400), at: 1100 });
    const res = await offscreenRequest({ action: 'record-stop' }, 30000);
    return res.key;
  });
  const pixels = await ui.evaluate(async (k) => {
    const blob = await ITK.handoff.get(k);
    await ITK.handoff.remove(k).catch(() => {});
    const dec = new ImageDecoder({ data: blob.stream(), type: 'image/gif' });
    await dec.tracks.ready;
    await dec.completed;
    const { image } = await dec.decode({ frameIndex: dec.tracks.selectedTrack.frameCount - 1 });
    const c = new OffscreenCanvas(image.displayWidth, image.displayHeight).getContext('2d');
    c.drawImage(image, 0, 0);
    const at = (x) => [...c.getImageData(x, 50, 1, 1).data].slice(0, 3);
    const out = { width: image.displayWidth, left: at(25), right: at(75) };
    image.close(); dec.close();
    return out;
  }, key);
  assert.deepEqual(pixels, { width: 100, left: [255, 0, 0], right: [0, 0, 255] });
});

test('recordings are cut exactly: a GIF keeps its colours and timing, a WebM its frames, between the two times', async () => {
  await ui.evaluate(async () => {
    for (const src of ['lib/gif.js', 'lib/webm.js', 'lib/recording.js']) {
      if (src === 'lib/webm.js' && ITK.webm) continue;
      if (src === 'lib/recording.js' && ITK.recording) continue;
      if (src === 'lib/gif.js' && ITK.gif) continue;
      await new Promise((resolve, reject) => { const s = document.createElement('script'); s.src = src; s.onload = resolve; s.onerror = reject; document.head.append(s); });
    }
  });
  const res = await ui.evaluate(async () => {
    const W = 64, H = 48, R = ITK.recording;
    const canvas = new OffscreenCanvas(W, H);
    const ctx = canvas.getContext('2d', { willReadFrequently: true });
    const colour = (i) => [(i * 37) % 256, (i * 91) % 256, 200];
    const gif = new ITK.gif.GifEncoder(W, H);
    const codec = await R.pickCodec(W, H, 10);
    const out = R.collector();
    const enc = new VideoEncoder({ output: (c) => out.output(c), error: () => {} });
    enc.configure(R.videoConfig(codec, W, H, 10));
    for (let i = 0; i < 30; i++) {
      ctx.fillStyle = `rgb(${colour(i)})`;
      ctx.fillRect(0, 0, W, H);
      gif.addFrame(ctx.getImageData(0, 0, W, H).data, i * 100);
      const f = new VideoFrame(canvas, { timestamp: i * 100000 });
      enc.encode(f, { keyFrame: i % 20 === 0 });
      f.close();
    }
    await enc.flush();
    const g = gif.finish(3000);
    const gifBlob = new Blob([g.bytes], { type: 'image/gif' });
    const webm = new Blob([ITK.webm.write({ codec, width: W, height: H, frames: out.frames, duration: 3000 })], { type: 'video/webm' });
    const tg = await R.trim(gifBlob, 1250, 2000);
    const short = await R.trim(gifBlob, 1250, 1950);
    const shortLine = await R.timeline(short.blob);
    const tw = await R.trim(webm, 1250, 2000);
    const lg = await R.timeline(tg.blob), lw = await R.timeline(tw.blob);
    const dec = new ImageDecoder({ data: tg.blob.stream(), type: 'image/gif' });
    await dec.tracks.ready;
    const { image } = await dec.decode({ frameIndex: 0 });
    const c2 = new OffscreenCanvas(W, H).getContext('2d');
    c2.drawImage(image, 0, 0);
    image.close();
    const back = ITK.webm.read(new Uint8Array(await webm.arrayBuffer()));
    return {
      codec, gif: { times: lg.times, duration: lg.duration, first: [...c2.getImageData(1, 1, 1, 1).data].slice(0, 3) },
      webm: { times: lw.times, duration: lw.duration, keys: back.frames.filter((f) => f.key).map((f) => f.time), n: back.frames.length },
      expect: colour(12),
      short: { duration: short.duration, timeline: shortLine.duration, times: shortLine.times },
    };
  });
  assert.ok(['vp9', 'vp8'].includes(res.codec), res.codec);
  // The frame on screen at 1.25 s (the 12th, shown from 1.2 s) starts the cut; then every 100 ms.
  assert.deepEqual(res.gif.times, [0, 50, 150, 250, 350, 450, 550, 650]);
  assert.equal(res.gif.duration, 750);
  // A cut ending 50 ms into the last frame ends there, not a tenth of a second later.
  assert.deepEqual(res.short, { duration: 700, timeline: 700, times: [0, 50, 150, 250, 350, 450, 550, 650] });
  assert.deepEqual(res.gif.first, res.expect);
  assert.deepEqual(res.webm.times, [0, 50, 150, 250, 350, 450, 550, 650]);
  assert.equal(res.webm.duration, 750);
  // The writer keeps every frame and the encoder's key frames, so a cut decodes from the right one.
  assert.equal(res.webm.n, 30);
  assert.deepEqual(res.webm.keys, [0, 2000]);
});

test('area capture: Copy puts the area on the clipboard without opening the viewer', async () => {
  await ctx.grantPermissions(['clipboard-read', 'clipboard-write'], { origin: base.slice(0, -1) });
  const page = await areaPage();
  const known = new Set(ctx.pages());
  const dpr = await page.evaluate(() => devicePixelRatio);
  await page.evaluate(() => navigator.clipboard.writeText('').catch(() => {})); // no image left by an earlier test
  await page.mouse.move(50, 50); await page.mouse.down(); await page.mouse.move(250, 150, { steps: 4 }); await page.mouse.up();
  await page.click('#imagetoolkit-capture-overlay button[data-act="copy"]');
  const size = await waitFor(() => page.evaluate(async (want) => {
    try {
      const [item] = await navigator.clipboard.read();
      const bmp = await createImageBitmap(await item.getType('image/png'));
      const got = `${bmp.width}x${bmp.height}`;
      return got === want ? got : null;
    } catch { return null; }
  }, `${200 * dpr}x${100 * dpr}`), 10000);
  assert.equal(size, `${200 * dpr}x${100 * dpr}`);
  await new Promise((r) => setTimeout(r, 400));
  assert.equal(ctx.pages().some((p) => !known.has(p) && p.url().includes('view.html')), false);
  await page.close();
});

// 40 bands of 1000 px: 40 000 px, more than one image may hold (16 384 device px).
const LONG_COLOURS = Array.from({ length: 40 }, (_, b) => [(b * 61) % 256, (b * 113 + 30) % 256, (b * 37 + 90) % 256]);
FIXTURES['very-long.html'] = Buffer.from('<!doctype html><title>very long</title><style>body{margin:0}div{height:1000px}</style><body>'
  + LONG_COLOURS.map((c) => `<div style="background:rgb(${c.join(',')})"></div>`).join('') + '</body>');

test('full-page capture of a very long page: split into parts at full resolution, nothing cut or repeated', async () => {
  const page = await screenPage('very-long.html', 800, 900);
  await page.bringToFront();
  const known = new Set(ctx.pages());
  const res = await send({ action: 'captureFullPage', tabId: await tabIdOf(base + 'very-long.html') });
  assert.equal(res.success, true, JSON.stringify(res));
  assert.equal(res.truncated, false);
  const dpr = await page.evaluate(() => devicePixelRatio);
  assert.equal(res.parts, Math.ceil((40000 * dpr) / 16384), JSON.stringify({ res, dpr, page: await page.evaluate(() => [innerWidth, innerHeight, document.documentElement.scrollHeight, scrollY]) }));
  const viewer = await waitFor(() => ctx.pages().find((p) => !known.has(p) && p.url().includes('view.html')), 10000);
  await viewer.setViewportSize({ width: 1100, height: 800 });
  await viewer.waitForSelector('#app[data-ready="true"]');
  // Every band once, in order, across the parts; each part as wide as the page, at full scale.
  const seen = await viewer.evaluate((colours) => {
    const runs = [];
    const sizes = [];
    for (const img of document.querySelectorAll('#shots img')) {
      sizes.push([img.naturalWidth, img.naturalHeight]);
      const c = document.createElement('canvas'); c.width = img.naturalWidth; c.height = img.naturalHeight;
      const x = c.getContext('2d', { willReadFrequently: true }); x.drawImage(img, 0, 0);
      const d = x.getImageData(Math.floor(c.width / 2), 0, 1, c.height).data;
      for (let r = 0; r < c.height; r++) {
        let best = -1, dist = 1e9;
        colours.forEach((col, b) => { const k = Math.abs(col[0] - d[r * 4]) + Math.abs(col[1] - d[r * 4 + 1]) + Math.abs(col[2] - d[r * 4 + 2]); if (k < dist) { dist = k; best = b; } });
        if (dist > 12) continue;
        const last = runs.at(-1);
        if (last && last.b === best) last.n++; else runs.push({ b: best, n: 1 });
      }
    }
    return { runs, sizes };
  }, LONG_COLOURS);
  assert.equal(seen.sizes.length, res.parts);
  assert.equal(seen.sizes.reduce((s, [, h]) => s + h, 0), 40000 * dpr, 'the whole page, not scaled down');
  assert.ok(seen.sizes.every(([w]) => w === seen.sizes[0][0]));
  assert.deepEqual(seen.runs.map((r) => r.b), LONG_COLOURS.map((_, b) => b));
  assert.match(await viewer.textContent('#parts-text'), new RegExp(String(res.parts)));

  // Save: one ZIP with every part. PDF: the parts cut into A4 pages. The names and files the
  // viewer hands over are read before they reach the downloads.
  const handed = (button) => viewer.evaluate((id) => new Promise((resolve) => {
    const real = ITK.ui.saveBlob;
    ITK.ui.saveBlob = async (blob, filename) => {
      ITK.ui.saveBlob = real;
      const bytes = new Uint8Array(await blob.arrayBuffer());
      let text = '';
      for (let i = 0; i < bytes.length; i++) text += String.fromCharCode(bytes[i]);
      resolve({ filename, type: blob.type, size: blob.size, text: id === 'btn-pdf' ? text : text.slice(0, 4) });
      return { cancelled: true };
    };
    document.getElementById(id).click();
    // The PDF button opens its options; their Save makes the file.
    if (id === 'btn-pdf') document.getElementById('pdf-save').click();
  }), button);
  const zip = await handed('btn-save');
  assert.match(zip.filename, /\.zip$/);
  assert.equal(zip.text.slice(0, 2), 'PK');
  const pdf = await handed('btn-pdf');
  assert.match(pdf.filename, /\.pdf$/);
  assert.ok(pdf.text.startsWith('%PDF-1.4') && pdf.text.trimEnd().endsWith('%%EOF'));
  const pages = seen.sizes.reduce((n, [w, h]) => n + Math.ceil(h / Math.floor(w * 841.89 / 595.28)), 0);
  assert.equal(Number(pdf.text.match(/\/Count (\d+)/)[1]), pages);
  // Every cross-reference points at its object.
  const xref = Number(pdf.text.match(/startxref\n(\d+)/)[1]);
  const entries = pdf.text.slice(xref).split('\n').slice(3, 3 + 2 + 3 * pages);
  entries.forEach((line, i) => assert.ok(pdf.text.startsWith(`${i + 1} 0 obj`, Number(line.slice(0, 10))), `object ${i + 1}`));

  // Crop works on the part on screen: the last one, scrolled to.
  await viewer.evaluate(() => { const s = document.getElementById('stage'); s.scrollTop = s.scrollHeight; });
  await viewer.click('#btn-crop');
  await viewer.waitForSelector('.cropper-container', { timeout: 10000 });
  const last = seen.sizes.at(-1);
  assert.equal(await viewer.textContent('#info-text'), `${last[0]} × ${last[1]} px`);
  await viewer.close();
  await page.close();
});

// Links at known places on a page two screens tall; the second sits below the first screen.
FIXTURES['links.html'] = Buffer.from('<!doctype html><title>links</title><style>body{margin:0;height:2400px;font:20px sans-serif}'
  + 'a{position:absolute;display:block;width:200px;height:40px}</style><body>'
  + '<a id="one" href="https://example.com/one" style="left:100px;top:120px">one</a>'
  + '<a id="two" href="https://example.com/two?a=(b)" style="left:300px;top:1500px">two</a>'
  + '<a id="js" href="javascript:alert(1)" style="left:100px;top:300px">js</a>'
  + '<a id="hidden" href="https://example.com/hidden" style="left:100px;top:400px;visibility:hidden">hidden</a></body>');

test('PDF of a full-page capture: paper, orientation, whole image, and the page\'s links clickable', async () => {
  const page = await screenPage('links.html', 800, 900);
  await page.bringToFront();
  const known = new Set(ctx.pages());
  const res = await send({ action: 'captureFullPage', tabId: await tabIdOf(base + 'links.html') });
  assert.equal(res.success, true, JSON.stringify(res));
  const viewer = await waitFor(() => ctx.pages().find((p) => !known.has(p) && p.url().includes('view.html')), 10000);
  await viewer.waitForSelector('#app[data-ready="true"]');
  const dpr = await page.evaluate(() => devicePixelRatio);
  const width = await viewer.evaluate(() => document.getElementById('shot').naturalWidth);

  const pdfWith = (options) => viewer.evaluate(async ({ paper, orientation, links }) => {
    document.getElementById('btn-pdf').click();
    const panel = document.getElementById('pdf-panel');
    if (!panel.matches(':popover-open')) throw new Error('panel closed');
    const hint = document.getElementById('pdf-links-hint').textContent;
    document.querySelector(`#pdf-paper [data-value="${paper}"]`).click();
    if (orientation) document.querySelector(`#pdf-orientation [data-value="${orientation}"]`).click();
    const box = document.getElementById('pdf-links');
    if (box.checked !== links) box.click();
    const orientationShown = !document.getElementById('pdf-orientation-row').hidden;
    return new Promise((resolve) => {
      const real = ITK.ui.saveBlob;
      ITK.ui.saveBlob = async (blob) => {
        ITK.ui.saveBlob = real;
        const bytes = new Uint8Array(await blob.arrayBuffer());
        let text = '';
        for (let i = 0; i < bytes.length; i++) text += String.fromCharCode(bytes[i]);
        resolve({ text, hint, orientationShown });
        return { cancelled: true };
      };
      document.getElementById('pdf-save').click();
    });
  }, options);
  const boxes = (text) => [...text.matchAll(/\/MediaBox \[0 0 ([\d.]+) ([\d.]+)\]/g)].map((m) => [Number(m[1]), Number(m[2])]);
  const annots = (text) => [...text.matchAll(/\/Rect \[([\d. -]+)\] \/Border \[0 0 0\] \/A << \/Type \/Action \/S \/URI \/URI \((.*?)\) >>/g)]
    .map((m) => ({ rect: m[1].split(' ').map(Number), url: m[2] }));

  // A4 portrait: the capture as wide as the paper; both visible web links, and only those.
  const a4 = await pdfWith({ paper: 'a4', orientation: 'portrait', links: true });
  assert.match(a4.hint, /2/);
  assert.ok(a4.orientationShown);
  assert.ok(boxes(a4.text).every(([w, h]) => w === 595.28 && h === 841.89));
  const found = annots(a4.text);
  assert.deepEqual(found.map((a) => a.url).sort(), ['https://example.com/one', 'https://example.com/two?a=\\(b\\)']);
  // "one": 100 CSS px from the left, 200 wide, 120 from the top of the first page.
  const scale = 595.28 / width;
  const one = found.find((a) => a.url.endsWith('one')).rect;
  assert.ok(Math.abs(one[0] - 100 * dpr * scale) < 1.5 && Math.abs(one[2] - 300 * dpr * scale) < 1.5, JSON.stringify(one));
  assert.ok(Math.abs(one[3] - (841.89 - 120 * dpr * scale)) < 1.5, JSON.stringify(one));

  // Letter landscape, no links.
  const letter = await pdfWith({ paper: 'letter', orientation: 'landscape', links: false });
  assert.ok(boxes(letter.text).every(([w, h]) => w === 792 && h === 612));
  assert.equal(annots(letter.text).length, 0);
  assert.equal(Number(letter.text.match(/\/Count (\d+)/)[1]), Math.ceil((2400 * dpr) / Math.floor(612 / (792 / width))));

  // The whole image: one page, the capture at its size on screen (96 px = 72 pt).
  const whole = await pdfWith({ paper: 'image', links: true });
  assert.equal(whole.orientationShown, false);
  assert.deepEqual(boxes(whole.text), [[+(width / dpr * 0.75).toFixed(2), +(2400 * 0.75).toFixed(2)]]);
  assert.equal(annots(whole.text).length, 2);
  // The choices are remembered.
  assert.equal((await sw.evaluate(async () => (await chrome.storage.sync.get('settings')).settings)).pdfPaper, 'image');
  await sw.evaluate(async () => { const { settings } = await chrome.storage.sync.get('settings'); await chrome.storage.sync.set({ settings: { ...settings, pdfPaper: 'a4', pdfLandscape: false, pdfLinks: true } }); });
  await viewer.close();
  await page.close();
});

test('capture viewer: printing shows the capture alone, as wide as the paper', async () => {
  const dataUrl = await ui.evaluate(() => { const c = document.createElement('canvas'); c.width = 300; c.height = 200; return c.toDataURL('image/png'); });
  const known = new Set(ctx.pages());
  await sw.evaluate((url) => openViewer(url, {}), dataUrl);
  const viewer = await waitFor(() => ctx.pages().find((p) => !known.has(p) && p.url().includes('view.html')));
  await viewer.waitForSelector('#app[data-ready="true"]');
  await viewer.emulateMedia({ media: 'print' });
  const printed = await viewer.evaluate(() => ({
    bar: getComputedStyle(document.querySelector('.topbar')).display,
    width: Math.round(document.getElementById('shot').getBoundingClientRect().width),
    page: Math.round(document.getElementById('stage').getBoundingClientRect().width),
  }));
  assert.equal(printed.bar, 'none');
  assert.equal(printed.width, printed.page);
  await viewer.close();
});

// A page as a reader sees it: two photos among a logo, an avatar, an ad, a social icon and a spacer.
FIXTURES['photos/sunset.png'] = png(900, 600, [240, 120, 40, 255]);
FIXTURES['photos/harbour.png'] = png(800, 800, [40, 120, 240, 255]);
FIXTURES['assets/logo.png'] = png(180, 48, [20, 20, 20, 255]);
FIXTURES['u/42.png'] = png(160, 160, [200, 200, 200, 255]);
FIXTURES['b/300x250.png'] = png(300, 250, [255, 255, 0, 255]);
FIXTURES['icons/share-facebook.png'] = png(32, 32, [0, 0, 255, 255]);
FIXTURES['spacer.png'] = png(1, 1, [0, 0, 0, 0]);
FIXTURES['relevant.html'] = Buffer.from('<!doctype html><title>relevant</title><body>'
  + '<header class="site-header"><a class="site-logo" href="/"><img src="assets/logo.png" alt="Site"></a></header>'
  + '<article><img src="photos/sunset.png" alt="Sunset"><p>Text</p><img src="photos/harbour.png" alt="Harbour">'
  + '<div class="byline"><img class="author-avatar" src="u/42.png" width="40" height="40" alt=""></div></article>'
  + '<aside><div class="ad-slot"><img src="b/300x250.png" alt=""></div>'
  + '<a href="https://facebook.com/share"><img src="icons/share-facebook.png" alt="Share"></a>'
  + '<img src="spacer.png" width="1" height="1" alt=""></aside></body>');

test('only relevant images: logos, avatars, ads, social icons and spacers hidden; the photos stay', async () => {
  const page = await ctx.newPage();
  await page.goto(base + 'relevant.html');
  await page.waitForFunction(() => [...document.images].every((i) => i.complete));
  const tabId = await tabIdOf(base + 'relevant.html');
  const { images } = await send({ action: 'collectImages', tabId });
  const hint = (name) => images.find((i) => i.src.endsWith(name))?.hint;
  assert.equal(hint('assets/logo.png'), 'logo');
  assert.equal(hint('u/42.png'), 'avatar');
  assert.equal(hint('b/300x250.png'), 'ad');
  assert.equal(hint('photos/sunset.png'), '');

  await freshPanel();
  await ui.evaluate((list) => { setRelevantOnly(false, false); setImages(list); }, images);
  const shown = () => ui.evaluate(() => [...document.querySelectorAll('#image-grid .gcard')].map((c) => c.dataset.src.split('/').slice(-2).join('/')).sort());
  assert.equal((await shown()).length, images.length);
  await ui.click('#btn-relevant');
  assert.equal(await ui.getAttribute('#btn-relevant', 'aria-pressed'), 'true');
  assert.deepEqual(await shown(), ['photos/harbour.png', 'photos/sunset.png']);
  assert.equal(await ui.textContent('#junk-count'), String(images.length - 2));
  // Remembered with the panel; Reset filters turns it off.
  await freshPanel();
  assert.equal(await ui.getAttribute('#btn-relevant', 'aria-pressed'), 'true');
  await ui.evaluate((list) => setImages(list), images);
  assert.deepEqual(await shown(), ['photos/harbour.png', 'photos/sunset.png']);
  await ui.evaluate(() => resetFilters());
  assert.equal(await ui.getAttribute('#btn-relevant', 'aria-pressed'), 'false');
  assert.equal((await shown()).length, images.length);
  await page.close();
});

test('a file already in the format asked for, at its size, keeps its bytes; "Convert on download" can skip types', async () => {
  const bytesOf = (r) => Buffer.from(r.dataUrl.split(',')[1], 'base64');
  // PNG asked as PNG: the original file, not a re-encoded copy.
  const same = await send({ action: 'processAndReturnData', imageUrl: base + 'photo.png', instructions: { format: 'png' } });
  assert.equal(same.format, 'png');
  assert.ok(bytesOf(same).equals(FIXTURES['photo.png']));
  // Resized: encoded.
  const resized = await send({ action: 'processAndReturnData', imageUrl: base + 'photo.png', instructions: { format: 'png', width: 10, height: 10 } });
  assert.equal(resized.width, 10);
  assert.ok(!bytesOf(resized).equals(FIXTURES['photo.png']));
  // Converting only WebP and AVIF: a PNG stays a PNG; converting PNG makes a JPG.
  const skipped = await send({ action: 'processAndReturnData', imageUrl: base + 'photo.png', instructions: { format: 'jpeg', convertFrom: ['webp', 'avif'] } });
  assert.equal(skipped.format, 'png');
  assert.ok(bytesOf(skipped).equals(FIXTURES['photo.png']));
  const converted = await send({ action: 'processAndReturnData', imageUrl: base + 'photo.png', instructions: { format: 'jpeg', convertFrom: ['png'] } });
  assert.equal(converted.format, 'jpeg');
  assert.deepEqual([...bytesOf(converted).subarray(0, 3)], [0xff, 0xd8, 0xff]);

  // The panel sends the types chosen in Settings, only for "Original" downloads.
  await freshPanel();
  await ui.evaluate(() => { state.settings.convertOnDl = 'jpeg'; state.settings.convertOnDlFrom = ['webp', 'avif']; });
  assert.deepEqual(await ui.evaluate(() => buildInstructions('original').convertFrom), ['webp', 'avif']);
  assert.equal(await ui.evaluate(() => buildInstructions('png').convertFrom), undefined);
  await ui.evaluate(() => { state.settings.convertOnDlFrom = null; });
  assert.equal(await ui.evaluate(() => buildInstructions('original').convertFrom), undefined);
  // Settings: the chips show while a conversion is chosen; the last one cannot be turned off.
  await ui.evaluate(() => saveSettings({ convertOnDl: 'jpeg', convertOnDlFrom: null }));
  await freshPanel();
  await ui.click('#tab-btn-settings');
  assert.equal(await ui.isVisible('#convert-from-row'), true);
  for (const type of ['jpg', 'png', 'gif', 'svg', 'other']) await ui.click(`#setting-convert-from [data-type="${type}"]`);
  await ui.click('#setting-convert-from [data-type="webp"]');
  await ui.click('#setting-convert-from [data-type="avif"]');
  assert.equal(await ui.getAttribute('#setting-convert-from [data-type="avif"]', 'aria-pressed'), 'true');
  const stored = await waitFor(async () => {
    const s = (await sw.evaluate(async () => (await chrome.storage.sync.get('settings')).settings));
    return JSON.stringify(s.convertOnDlFrom) === '["avif"]' ? s : null;
  });
  assert.deepEqual(stored.convertOnDlFrom, ['avif']);
  await ui.selectOption('#setting-convert-dl', 'none');
  assert.equal(await ui.isVisible('#convert-from-row'), false);
  await ui.evaluate(() => saveSettings({ convertOnDl: 'none', convertOnDlFrom: null }));
  await ui.click('#tab-btn-images');
});
