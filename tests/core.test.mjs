// Unit tests for lib/core.js (pure helpers shared by every extension context).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const core = require('../lib/core.js');

const bytes = (...parts) => new Uint8Array(parts.flatMap((p) => (typeof p === 'string' ? [...p].map((c) => c.charCodeAt(0)) : [p])));

test('sniffImageType recognises common signatures', () => {
  assert.equal(core.sniffImageType(bytes(0x89, 'PNG', 0x0d, 0x0a)), 'png');
  assert.equal(core.sniffImageType(bytes(0xff, 0xd8, 0xff, 0xe0)), 'jpg');
  assert.equal(core.sniffImageType(bytes('GIF89a')), 'gif');
  assert.equal(core.sniffImageType(bytes('RIFF', 0, 0, 0, 0, 'WEBP')), 'webp');
  assert.equal(core.sniffImageType(bytes(0, 0, 0, 0x20, 'ftypavif')), 'avif');
  assert.equal(core.sniffImageType(bytes('BM', 0, 0)), 'bmp');
  assert.equal(core.sniffImageType(bytes('II*', 0)), 'tiff');
  assert.equal(core.sniffImageType(bytes(0, 0, 1, 0)), 'ico');
  assert.equal(core.sniffImageType(bytes('<svg')), null);
  assert.equal(core.sniffImageType(bytes('<!DOCTYPE html>')), null);
});

test('type detection from MIME, extension and data URLs', () => {
  assert.equal(core.mimeToType('image/jpeg; charset=binary'), 'jpg');
  assert.equal(core.mimeToType('text/html'), null);
  assert.equal(core.extensionToType('https://a.test/x/photo.JPEG?w=10'), 'jpg');
  assert.equal(core.extensionToType('https://a.test/x/photo'), null);
  assert.equal(core.detectType('data:image/svg+xml;base64,AAAA'), 'svg');
  assert.equal(core.detectType('data:image/webp,AAAA'), 'webp');
  assert.equal(core.detectType('https://a.test/img'), 'other');
});

test('output formats map to real MIME types and labels', () => {
  assert.equal(core.outputMime('jpeg'), 'image/jpeg');
  assert.equal(core.outputMime('avif'), 'image/avif');
  assert.equal(core.outputMime('gif'), 'image/png');
  assert.equal(core.formatFromMime('image/webp'), 'webp');
  assert.equal(core.extensionFor('jpeg'), 'jpg');
  assert.equal(core.formatLabel('jpeg'), 'JPG');
  assert.equal(core.formatLabel('webp'), 'WebP');
  assert.equal(core.formatLabel('avif'), 'AVIF');
});

test('isAllowedImageSrc only accepts fetchable schemes', () => {
  assert.ok(core.isAllowedImageSrc('https://a.test/x.png'));
  assert.ok(core.isAllowedImageSrc('data:image/png;base64,AAAA'));
  assert.ok(!core.isAllowedImageSrc('javascript:alert(1)//x.png'));
  assert.ok(!core.isAllowedImageSrc('file:///etc/passwd'));
  assert.ok(!core.isAllowedImageSrc('blob:https://a.test/uuid'));
  assert.ok(!core.isAllowedImageSrc('data:text/html,<b>x</b>'));
});

test('isFetchableImageSrc adds only blob: URLs of web pages', () => {
  assert.ok(core.isFetchableImageSrc('https://a.test/x.png'));
  assert.ok(core.isFetchableImageSrc('data:image/png;base64,AAAA'));
  assert.ok(core.isFetchableImageSrc('blob:https://a.test/0b1c'));
  assert.ok(core.isFetchableImageSrc('BLOB:http://127.0.0.1:8080/0b1c'));
  for (const bad of ['blob:chrome-extension://abc/0b1c', 'blob:null/0b1c', 'blob:file:///x', 'file:///etc/passwd',
    'javascript:alert(1)//x.png', 'chrome://settings', 'chrome-extension://abc/x.png', 'data:text/html,<b>x</b>', '', ' blob:https://a.test/x']) {
    assert.ok(!core.isFetchableImageSrc(bad), bad);
  }
});

test('parseSrcset keeps commas inside URLs', () => {
  assert.deepEqual(core.parseSrcset('a.jpg 1x, b.jpg 2x'), ['a.jpg', 'b.jpg']);
  assert.deepEqual(core.parseSrcset('a.jpg 1x,b.jpg 2x'), ['a.jpg', 'b.jpg']);
  assert.deepEqual(core.parseSrcset('https://cdn.test/w_100,h_100/a.jpg 100w, https://cdn.test/w_200,h_200/a.jpg 200w'),
    ['https://cdn.test/w_100,h_100/a.jpg', 'https://cdn.test/w_200,h_200/a.jpg']);
  assert.deepEqual(core.parseSrcset(''), []);
});

test('extractBgUrls handles quotes and multiple layers', () => {
  assert.deepEqual(core.extractBgUrls('url("a.png"), linear-gradient(red, blue), url(b.jpg)'), ['a.png', 'b.jpg']);
  assert.deepEqual(core.extractBgUrls("url('it''s.png')").length, 1);
  assert.deepEqual(core.extractBgUrls('none'), []);
});

test('dedupeKey ignores tracking tags and parameter order only', () => {
  const key = core.dedupeKey;
  assert.equal(key('https://a.test/img.jpg?utm_source=x&fbclid=1'), key('https://a.test/img.jpg'));
  assert.equal(key('https://A.TEST/p.png?b=2&a=1'), key('https://a.test/p.png?a=1&b=2'));
  assert.notEqual(key('https://a.test/img.jpg?w=100'), key('https://a.test/img.jpg?w=200'));
});

test('dedupeKey never merges different pictures', () => {
  const key = core.dedupeKey;
  assert.notEqual(key('https://a.test/image?id=1'), key('https://a.test/image?id=2'));
  assert.notEqual(key('https://a.test/Photo.png'), key('https://a.test/photo.png'));
  assert.notEqual(key('https://a.test/frame.jpg?t=10'), key('https://a.test/frame.jpg?t=20'));
  assert.notEqual(key('https://a.test/frame.jpg?t=1700000000'), key('https://a.test/frame.jpg?t=1700000060'), 'a timestamp can pick a frame');
  assert.notEqual(key('https://a.test/img.jpg?rev=5f3a9c2e7b1d'), key('https://a.test/img.jpg?rev=0a1b2c3d4e5f'));
  assert.notEqual(key('https://a.test/render'), key('https://a.test/render/'), 'the exact path counts');
  assert.notEqual(key('http://host:8000/a.png'), key('http://host:8001/a.png'), 'the port is part of the origin');
  assert.notEqual(key('http://a.test/a.png'), key('https://a.test/a.png'));
  assert.notEqual(key('https://a.test/a.png?q=a%26b%3Dc'), key('https://a.test/a.png?q=a&b=c'), 'values stay encoded');
  assert.notEqual(key('https://a.test/icons.svg#red'), key('https://a.test/icons.svg#blue'), 'SVG views');
  assert.notEqual(key('https://a.test/i.svg#svgView(viewBox(0,0,24,24))'), key('https://a.test/i.svg#svgView(viewBox(24,0,24,24))'));
});

test('sanitizeFilename keeps the extension when it shortens a long name', () => {
  const cleaned = core.sanitizeFilename('a'.repeat(80) + '.png');
  assert.equal([...cleaned].length, 60);
  assert.ok(cleaned.endsWith('.png'));
});

test('sanitizeFilename strips unsafe characters and keeps Unicode', () => {
  assert.equal(core.sanitizeFilename('a<b>:c|d?.png'), 'abcd.png');
  assert.equal(core.sanitizeFilename('..'), 'image');
  assert.equal(core.sanitizeFilename('CON'), 'image');
  assert.equal(core.sanitizeFilename('../../etc', true), 'image/image/etc');
  const long = '日本語の非常に長いファイル名'.repeat(6);
  const cleaned = core.sanitizeFilename(long);
  assert.ok(cleaned.startsWith('日本語'));
  assert.ok([...cleaned].length <= 60);
});

test('buildFilename uses the real format and options', () => {
  assert.equal(core.buildFilename('https://a.test/p/photo.jpg', { format: 'webp' }), 'photo.webp');
  assert.equal(core.buildFilename('https://a.test/p/photo.jpg', { format: 'jpeg', resizeWidth: 1080 }), 'photo_1080px.jpg');
  assert.equal(core.buildFilename('https://a.test/p/photo.jpg', { format: 'png', cropWidth: 100, cropHeight: 50 }), 'photo_100x50.png');
  assert.equal(core.buildFilename('https://a.test/p/photo.jpg', { format: 'png', subfolder: 'shots/' }), 'shots/photo.png');
  assert.equal(core.buildFilename('https://a.test/p/photo.jpg', { format: 'png', filenamePattern: 'custom', filenamePrefix: 'x_' }), 'x_photo.png');
  assert.equal(core.buildFilename('https://a.test/p/photo.jpg', { format: 'png', filenamePattern: 'system' }, 42), 'imagetoolkit_42.png');
  assert.equal(core.buildFilename('data:image/png;base64,AAAA', { format: 'png' }), 'image.png');
  // Local files and page blobs have no name in their URL: the file's own name is kept.
  assert.equal(core.buildFilename('data:image/png;base64,AAAA', { format: 'webp', sourceName: 'Férias 2026.PNG' }), 'Férias 2026.webp');
  assert.equal(core.buildFilename('blob:https://a.test/3f2c9c1e-4d6b-4a59-9a5e-1c2b3d4e5f60', { format: 'jpeg' }), 'image.jpg');
  assert.equal(core.buildFilename('blob:https://a.test/3f2c9c1e-4d6b-4a59-9a5e-1c2b3d4e5f60', { format: 'png', sourceName: 'chart.svg' }), 'chart.png');
  // A URL's own name wins over sourceName.
  assert.equal(core.buildFilename('https://a.test/p/photo.jpg', { format: 'png', sourceName: 'other.png' }), 'photo.png');
  assert.equal(core.sanitizeInstructions({ sourceName: 'x'.repeat(300) }).sourceName.length, 120);
});

test('file names come from the server, the URL query or the alt text when the path says nothing', () => {
  // Content-Disposition, RFC 6266: filename* (UTF-8) wins over filename.
  assert.equal(core.parseContentDisposition('attachment; filename="IMG 2034.jpg"'), 'IMG 2034.jpg');
  assert.equal(core.parseContentDisposition("inline; filename*=UTF-8''caf%C3%A9.png; filename=\"cafe.png\""), 'café.png');
  assert.equal(core.parseContentDisposition('attachment; filename=plain.gif'), 'plain.gif');
  assert.equal(core.parseContentDisposition('inline'), '');
  // Image services carry the real name in the query.
  assert.equal(core.nameFromUrl('https://a.test/_next/image?url=%2Fphotos%2Fsunset-beach.jpg&w=1080&q=75'), 'sunset-beach');
  assert.equal(core.nameFromUrl('https://a.test/render?file=cat.png'), 'cat');
  assert.equal(core.nameFromUrl('https://a.test/photos/Sunset%20Beach.JPG'), 'Sunset Beach');
  for (const name of ['image', '8f14e45fceea167a5a36dedd4bea2543', '123456', '1080x720', 'x', '550e8400-e29b-41d4-a716-446655440000']) {
    assert.ok(core.isOpaqueName(name), name);
  }
  assert.ok(!core.isOpaqueName('kitten'));
  const hashed = 'https://a.test/img/8f14e45fceea167a5a36dedd4bea2543.jpg';
  assert.equal(core.buildFilename(hashed, { format: 'jpeg', serverName: 'IMG_2034.JPG', altText: 'Praia' }), 'IMG_2034.jpg');
  assert.equal(core.buildFilename(hashed, { format: 'jpeg', altText: 'Pôr do sol na praia' }), 'Pôr do sol na praia.jpg');
  assert.equal(core.buildFilename(hashed, { format: 'jpeg', altText: '12' }), '8f14e45fceea167a5a36dedd4bea2543.jpg');
  // A real name in the path wins over the alt text; a generic server name changes nothing.
  assert.equal(core.buildFilename('https://a.test/photos/kitten.jpg', { format: 'png', altText: 'Cute', serverName: 'image.jpg' }), 'kitten.png');
  assert.equal(core.buildFilename('data:image/png;base64,AAAA', { format: 'png', sourceName: 'scan.png', altText: 'Other' }), 'scan.png');
  assert.equal(core.buildFilename('https://a.test/x/../?', { format: 'png' }), 'image.png');
  // Fallback for systems that refuse non-ASCII names.
  assert.equal(core.asciiFilename('fotos/Pôr do sol – Março.png'), 'fotos/Por do sol _ Marco.png');
  assert.equal(core.asciiFilename('日本/写真.jpg'), 'image/image.jpg');
  assert.equal(core.asciiFilename('plain.png'), 'plain.png');
});

test('reverse image search: chosen engines in order, web images only', () => {
  assert.deepEqual(core.searchEnginesOf({}).map((e) => e.id), ['lens']);
  assert.deepEqual(core.searchEnginesOf({ searchEngines: ['tineye', 'nope', 'bing'] }).map((e) => e.id), ['bing', 'tineye']);
  assert.equal(core.searchUrl('lens', 'https://a.test/x.jpg?a=1&b=2'), 'https://lens.google.com/uploadbyurl?url=https%3A%2F%2Fa.test%2Fx.jpg%3Fa%3D1%26b%3D2');
  assert.match(core.searchUrl('bing', 'https://a.test/x.jpg'), /^https:\/\/www\.bing\.com\/images\/search\?.*imgurl:https%3A/);
  assert.equal(core.searchUrl('tineye', 'data:image/png;base64,AAAA'), null);
  assert.equal(core.searchUrl('tineye', 'blob:https://a.test/1'), null);
  assert.equal(core.searchUrl('unknown', 'https://a.test/x.jpg'), null);
});

test('calculateDimensions covers crop, fit and resize', () => {
  assert.deepEqual(core.calculateDimensions(400, 200, {}), { outWidth: 400, outHeight: 200, sx: 0, sy: 0, sw: 400, sh: 200 });
  assert.deepEqual(core.calculateDimensions(400, 200, { resizeWidth: 100 }), { outWidth: 100, outHeight: 50, sx: 0, sy: 0, sw: 400, sh: 200 });
  assert.deepEqual(core.calculateDimensions(400, 200, { width: 100, height: 100 }), { outWidth: 100, outHeight: 100, sx: 0, sy: 0, sw: 400, sh: 200 });
  const crop = core.calculateDimensions(400, 200, { cropWidth: 100, cropHeight: 100 });
  assert.deepEqual(crop, { outWidth: 100, outHeight: 100, sx: 100, sy: 0, sw: 200, sh: 200 });
  const fit = core.calculateDimensions(400, 200, { cropWidth: 100, cropHeight: 100, fitMode: true });
  assert.equal(fit.outWidth, 100);
  assert.deepEqual(core.letterboxRect(400, 200, 100, 100), { x: 0, y: 25, w: 100, h: 50 });
});

test('checkOutputSize rejects absurd canvases', () => {
  assert.doesNotThrow(() => core.checkOutputSize(1920, 1080));
  assert.throws(() => core.checkOutputSize(0, 10));
  assert.throws(() => core.checkOutputSize(20000, 10));
  assert.throws(() => core.checkOutputSize(16000, 16000));
});

test('formatMessage matches chrome.i18n semantics', () => {
  const entry = { message: 'Saved as $FORMAT$', placeholders: { FORMAT: { content: '$1' } } };
  assert.equal(core.formatMessage(entry, ['PNG']), 'Saved as PNG');
  assert.equal(core.formatMessage(entry, ['a$&b']), 'Saved as a$&b');
  assert.equal(core.formatMessage({ message: '$1 of $2 · $$5' }, ['3', '4']), '3 of 4 · $5');
  const two = { message: '$DONE$ of $TOTAL$', placeholders: { DONE: { content: '$1' }, TOTAL: { content: '$2' } } };
  assert.equal(core.formatMessage(two, ['9', '10']), '9 of 10');
  assert.equal(core.formatMessage(undefined, []), null);
  assert.equal(core.fillTokens('{format} ({size})', { format: 'WEBP', size: '$1' }), 'WEBP ($1)');
});

test('parseSizeFromHeaders reads length and range', () => {
  const headers = (h) => ({ get: (k) => h[k] ?? null });
  assert.equal(core.parseSizeFromHeaders(headers({ 'content-length': '1234' })), 1234);
  assert.equal(core.parseSizeFromHeaders(headers({ 'content-range': 'bytes 0-0/98765' })), 98765);
  assert.equal(core.parseSizeFromHeaders(headers({})), 0);
});

test('formatBytes and mapLimit', async () => {
  assert.equal(core.formatBytes(512), '512 B');
  assert.equal(core.formatBytes(2048), '2.0 KB');
  assert.equal(core.formatBytes(3 * 1048576), '3.00 MB');
  let active = 0, peak = 0;
  const seen = [];
  await core.mapLimit([1, 2, 3, 4, 5, 6], 2, async (n) => {
    active++; peak = Math.max(peak, active);
    await new Promise((r) => setTimeout(r, 5));
    seen.push(n); active--;
  });
  assert.equal(peak, 2);
  assert.deepEqual(seen.sort(), [1, 2, 3, 4, 5, 6]);
});

test('isExtensionSender trusts only this extension, even without sender.url', () => {
  const id = 'abc', origin = 'chrome-extension://abc/';
  assert.ok(core.isExtensionSender({ id, url: 'chrome-extension://abc/popup.html' }, id, origin));
  assert.ok(core.isExtensionSender({ id, origin: 'chrome-extension://abc' }, id, origin));
  assert.ok(core.isExtensionSender({ id }, id, origin), 'service worker without url');
  assert.ok(!core.isExtensionSender({ id, url: 'https://evil.test/', tab: { id: 1 } }, id, origin), 'content script');
  assert.ok(!core.isExtensionSender({ id, tab: { id: 1 } }, id, origin), 'unprovable sender in a tab');
  assert.ok(!core.isExtensionSender({ id, url: 'chrome-extension://abcd/x.html' }, id, origin), 'prefix of another id');
  assert.ok(!core.isExtensionSender({ id: 'other', url: 'chrome-extension://abc/popup.html' }, id, origin));
  assert.ok(!core.isExtensionSender(undefined, id, origin));
});

test('looksLikeSvg recognises SVG text regardless of the declared type', () => {
  assert.ok(core.looksLikeSvg('<svg xmlns="http://www.w3.org/2000/svg"/>'));
  assert.ok(core.looksLikeSvg('﻿<?xml version="1.0"?>\n<!-- c -->\n<!DOCTYPE svg PUBLIC "-//W3C//DTD SVG 1.1//EN" "x">\n<svg>'));
  assert.ok(!core.looksLikeSvg('<!doctype html><svg></svg>'));
  assert.ok(!core.looksLikeSvg('<html><body><svg></svg>'));
  assert.ok(!core.looksLikeSvg('<svgfoo>'));
  assert.ok(!core.looksLikeSvg(''));
});

test('parseSrcset follows the HTML spec: a comma without whitespace stays inside the URL', () => {
  // Chromium requests "/a.jpg,b.jpg" for srcset="a.jpg,b.jpg" (verified), so this is one candidate.
  assert.deepEqual(core.parseSrcset('a.jpg,b.jpg'), ['a.jpg,b.jpg']);
  assert.deepEqual(core.parseSrcset('a.jpg, b.jpg'), ['a.jpg', 'b.jpg']);
  assert.deepEqual(core.parseSrcset('a.jpg,, b.jpg 2x'), ['a.jpg', 'b.jpg']);
});

test('stageSize keeps the image proportions, even for extreme panoramas', () => {
  const pano = core.stageSize(4000, 100, 1000, 700);
  assert.equal(pano.width, 1000);
  assert.equal(pano.height, 25);
  const tiny = core.stageSize(40, 20, 1000, 700);
  assert.deepEqual(tiny, { width: 240, height: 120 });
  const tall = core.stageSize(1000, 3000, 1000, 700);
  assert.ok(Math.abs(tall.width / tall.height - 1 / 3) < 0.01);
  assert.ok(tall.height <= 700);
});

test('message budget: base64 of the largest image fits one message; fitsInMessage marks the boundary', () => {
  const MiB = 1024 * 1024;
  assert.ok(core.MAX_MESSAGE_CHARS < 64 * MiB);
  // An image at the per-image cap still fits one 64 MiB message once base64-encoded.
  assert.ok(4 * Math.ceil(core.MAX_IMAGE_BYTES / 3) + 1024 < 64 * MiB);
  // Largest blob whose data URL stays within MAX_MESSAGE_CHARS (≈ 36 MiB).
  const limit = Math.floor((core.MAX_MESSAGE_CHARS - 128) / 4) * 3;
  assert.ok(core.fitsInMessage(limit));
  assert.ok(!core.fitsInMessage(limit + 3));
  assert.ok(!core.fitsInMessage(48 * MiB), 'the old 48 MiB threshold would overflow a message');
  assert.ok(core.SCAN_MAX_ITEM_CHARS <= core.SCAN_MAX_TOTAL_CHARS && core.SCAN_MAX_TOTAL_CHARS <= core.MAX_MESSAGE_CHARS);
});

test('sanitizeInstructions rejects sizes it cannot honour instead of dropping them', () => {
  assert.deepEqual(core.sanitizeInstructions({ format: 'jpg', width: '800', quality: 0.7 }), { format: 'jpeg', width: 800, quality: 0.7 });
  assert.deepEqual(core.sanitizeInstructions({ width: '', height: null }), { format: 'png' });
  assert.throws(() => core.sanitizeInstructions({ width: 20000 }), /too large/);
  assert.throws(() => core.sanitizeInstructions({ cropWidth: 20000, cropHeight: 500 }), /too large/);
  assert.throws(() => core.sanitizeInstructions({ resizeWidth: 0 }), /Invalid/);
  assert.throws(() => core.sanitizeInstructions({ height: 'abc' }), /Invalid/);
  assert.equal(core.sanitizeInstructions({ width: core.MAX_SIDE }).width, core.MAX_SIDE);
  // Unknown fields and formats never get through.
  assert.deepEqual(core.sanitizeInstructions({ format: 'exe', evil: 1 }), { format: 'png' });
});

test('inline SVG size comes from the rendering or absolute attributes, never the viewBox', () => {
  assert.deepEqual(core.svgPixelSize({ renderedWidth: 24, renderedHeight: 24, width: '960', height: '960' }), { width: 24, height: 24 });
  assert.deepEqual(core.svgPixelSize({ width: '48px', height: '32' }), { width: 48, height: 32 });
  assert.equal(core.svgPixelSize({ width: '100%', height: '1em' }), null);
  assert.equal(core.svgPixelSize({}), null);
  assert.equal(core.svgLength(' 12.5px '), 12.5);
  assert.equal(core.svgLength('2em'), 0);
});

test('parseSizeFromHeaders reads the full size of a ranged answer, not the slice', () => {
  const h = (o) => new Map(Object.entries(o));
  assert.equal(core.parseSizeFromHeaders(h({ 'content-length': '1', 'content-range': 'bytes 0-0/12345' })), 12345);
  assert.equal(core.parseSizeFromHeaders(h({ 'content-length': '1', 'content-range': 'bytes 0-0/*' })), 0);
  assert.equal(core.parseSizeFromHeaders(h({ 'content-length': '2048' })), 2048);
  assert.equal(core.parseSizeFromHeaders(h({})), 0);
});

test('editor presets: groups default to on, custom presets are validated and capped', () => {
  assert.equal(core.presetGroupEnabled({}, 'tmdb'), true);
  assert.equal(core.presetGroupEnabled({ presetGroups: { tmdb: false } }, 'tmdb'), false);
  assert.equal(core.presetGroupEnabled({ presetGroups: { tmdb: false } }, 'social'), true);
  assert.deepEqual(core.sanitizeCustomPresets(null), []);
  assert.deepEqual(core.sanitizeCustomPresets([
    { name: '  Blog  ', w: 1200, h: '630' },
    { name: '', w: 10, h: 10 },
    { name: 'Too big', w: 20000, h: 10 },
    { name: 'Zero', w: 0, h: 10 },
    { name: 'x'.repeat(40), w: 1, h: 1 },
    'junk',
  ]), [{ name: 'Blog', w: 1200, h: 630 }, { name: 'x'.repeat(24), w: 1, h: 1 }]);
  const many = Array.from({ length: 40 }, (_, i) => ({ name: `P${i}`, w: 10, h: 10 }));
  assert.equal(core.sanitizeCustomPresets(many).length, core.MAX_CUSTOM_PRESETS);
});

test('filename templates: tokens, cleanup and safe paths', () => {
  const now = new Date(2026, 9, 20, 9, 5, 7).getTime();
  const name = (template, extra = {}) => core.buildFilename('https://cdn.example.com/a/photo.jpg', { format: 'webp', filenamePattern: 'template', filenameTemplate: template, ...extra }, now);
  assert.equal(name('{site}/{date}_{name}_{index}', { pageHost: 'news.test', index: 3 }), 'news.test/2026-10-20_photo_003.webp');
  assert.equal(name('{name}_{index}'), 'photo.webp'); // empty token: no dangling "_"
  assert.equal(name('{title} - {width}x{height}', { pageTitle: 'A/B: test?', knownWidth: 800, knownHeight: 600 }), 'A-B test - 800x600.webp');
  assert.equal(name('{domain}/{time}_{format}'), 'cdn.example.com/09-05-07_webp.webp');
  assert.equal(name('../../{name}'), 'photo.webp');        // never climbs out of Downloads
  assert.equal(name('{Name}'), 'photo.webp');              // tokens are case-insensitive
  assert.equal(name('{typo}'), '{typo}.webp');             // unknown tokens stay visible
  assert.equal(name(''), 'photo.webp');
  assert.equal(name('{index}', { subfolder: 'imgs' }), 'imgs/photo.webp');
  assert.equal(core.buildFilename('data:image/png;base64,AAAA', { format: 'png', filenamePattern: 'template', filenameTemplate: '{domain}{name}', sourceName: 'shot.png' }, now), 'shot.png');
  const ins = core.sanitizeInstructions({ index: 7, knownWidth: '640', knownHeight: -1, pageTitle: 'x'.repeat(300), filenameTemplate: '{name}' });
  assert.deepEqual([ins.index, ins.knownWidth, ins.knownHeight, ins.pageTitle.length, ins.filenameTemplate], [7, 640, undefined, 120, '{name}']);
  assert.equal(ins.width, undefined, 'naming hints never resize');
});

test('templates: a screenshot or inline image takes {domain} from its page, never a made-up host', () => {
  const name = core.buildFilename('data:,', {
    filenamePattern: 'template', filenameTemplate: '{domain}/{title}/{name}',
    sourceName: 'imagetoolkit', pageHost: 'example.org', pageTitle: 'My page', format: 'png',
  });
  assert.equal(name, 'example.org/My page/imagetoolkit.png');
  const remote = core.buildFilename('https://cdn.test/a/photo.jpg', { filenamePattern: 'template', filenameTemplate: '{domain}/{name}', pageHost: 'example.org', format: 'jpeg' });
  assert.equal(remote, 'cdn.test/photo.jpg');
});

test('junkReason: page furniture out, photos in (and size can redeem a suspicious name)', () => {
  const r = (src, width = 0, height = 0, extra = {}) => core.junkReason({ src, width, height, alt: '', hint: '', ...extra });
  assert.equal(r('https://cdn.test/photos/sunset.jpg', 1200, 800), '');
  assert.equal(r('https://cdn.test/photos/sunset.jpg'), '', 'unknown size: kept');
  assert.equal(r('https://cdn.test/news/facebook-ceo-portrait.jpg', 1600, 900), '');
  assert.equal(r('https://cdn.test/cards/iconic-photo.jpg'), '', 'a word inside another word is not a match');
  assert.equal(r('https://cdn.test/assets/logo.svg', 180, 40), 'icon');
  assert.equal(r('https://cdn.test/assets/logo-hero.jpg', 2400, 1200), '', 'large enough to be more than a logo');
  assert.equal(r('https://ad.doubleclick.net/x/y.gif', 300, 250), 'ad');
  assert.equal(r('https://cdn.test/x.jpg', 300, 250, { hint: 'ad' }), 'ad');
  assert.equal(r('https://cdn.test/t/pixel.gif?id=1'), 'tracking');
  assert.equal(r('https://cdn.test/img/avatar/u1.jpg'), 'icon');
  assert.equal(r('https://cdn.test/u/1.jpg', 200, 200, { hint: 'avatar' }), 'avatar');
  assert.equal(r('https://cdn.test/u/1.jpg', 800, 800, { hint: 'avatar' }), '');
  assert.equal(r('https://cdn.test/p.jpg', 96, 96), 'small');
  assert.equal(r('https://cdn.test/p.jpg', 0, 0, { hint: 'tiny' }), 'small');
  assert.equal(r('https://cdn.test/divider.png', 1200, 4), 'strip');
  assert.equal(r('https://cdn.test/favicon.ico'), 'icon');
  assert.equal(r('https://cdn.test/og.jpg', 0, 0, { alt: 'meta' }), '', "the page's own preview picture");
  assert.equal(r('data:image/svg+xml;base64,AAAA', 24, 24), 'small');
});
