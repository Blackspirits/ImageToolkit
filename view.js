// ============================================================
// ImageToolkit – Capture viewer
// Shows a screenshot whole, at the tab's width with the page's own scroll, ready to save, copy,
// print or turn into a PDF; Crop and Annotate continue in the editor, in the same tab.
// A very long page arrives in parts (each at full resolution): they are shown one under the
// other, saved together as a ZIP, and cut into A4 pages for the PDF.
// Requires lib/core.js, lib/i18n.js, lib/ui.js, lib/handoff.js, lib/pdf.js and lib/jszip.min.js.
// ============================================================

'use strict';

const { i18n, ui, handoff } = ITK;
const { toast, send, withBusy } = ui;
const t = i18n.t;
const $ = (id) => document.getElementById(id);

const view = {
  settings: {},
  params: new URLSearchParams(location.search),
  parts: [],     // Blobs, one per image (a single capture has one)
  urls: [],
  images: [],
  width: 0,      // device pixels (of the first part; all parts share it)
  height: 0,     // device pixels, all parts together
  whole: false,  // the whole capture in the window (an overview) instead of at the page's size
  capture: null, // { links, sizes, pixelRatio } recorded with the screenshot (for the PDF)
  animated: false, // a recording (animated GIF): shown and saved as it is, no editing
};

document.addEventListener('DOMContentLoaded', async () => {
  view.settings = (await send({ action: 'getSettings' })) || {};
  const app = $('app');
  ui.applyTheme(app, view.settings.theme);
  ui.followSystemTheme(app, () => ui.applyTheme(app, 'auto'));
  await i18n.load(view.settings.locale);
  i18n.apply();
  initControls();

  const source = await handoff.get(view.params.get('key')).catch(() => null);
  view.capture = await handoff.getMeta(view.params.get('key')).catch(() => null);
  try {
    if (!source) throw new Error('none');
    const list = Array.isArray(source) ? source : [source];
    view.parts = await Promise.all(list.map(async (item) => (item instanceof Blob ? item : (await fetch(item)).blob())));
    if (!view.parts.length) throw new Error('none');
  } catch {
    showStatus(t('errorNoImage'), true);
    return;
  }
  view.urls = view.parts.map((blob) => URL.createObjectURL(blob));
  const shots = $('shots');
  view.images = view.urls.map((url, i) => {
    const img = document.createElement('img');
    img.className = 'shot';
    img.alt = '';
    if (i === 0) img.id = 'shot';
    img.src = url;
    return img;
  });
  try {
    await Promise.all(view.images.map((img) => img.decode()));
  } catch {
    showStatus(t('errorNoImage'), true);
    return;
  }
  shots.replaceChildren(...view.images);
  view.width = view.images[0].naturalWidth;
  view.height = view.images.reduce((sum, img) => sum + img.naturalHeight, 0);
  const many = view.parts.length > 1;
  view.animated = !many && view.parts[0].type === 'image/gif';
  $('info-text').textContent = `${view.width} × ${view.height} px`;
  $('parts-text').textContent = many ? t('partsCount', [String(view.parts.length)]) : '';
  if (view.animated) showAnimated();
  shots.hidden = false;
  layout();
  new ResizeObserver(() => layout()).observe($('stage'));
  showStatus('');
  $('stage').focus({ preventScroll: true });
  app.dataset.ready = 'true';
});

// Kept while the page may come back from the back/forward cache (Back from the editor).
addEventListener('pagehide', (e) => { if (!e.persisted) view.urls.forEach((url) => URL.revokeObjectURL(url)); });
// Back from the editor: the image may have been annotated there since; show it as it is now.
addEventListener('pageshow', (e) => { if (e.persisted) location.reload(); });

// A recording: the GIF plays as it is. Its frames cannot be cropped, annotated, converted or
// copied (the clipboard takes still images only), so those tools go; Save keeps the file.
function showAnimated() {
  $('app').dataset.animated = 'true';
  for (const id of ['btn-crop', 'btn-annotate', 'view-format', 'btn-copy', 'btn-pdf', 'btn-print']) $(id).hidden = true;
  document.querySelectorAll('.topbar-actions .tool-sep').forEach((sep) => { sep.hidden = true; });
  $('viewer-heading').textContent = t('viewerRecording');
  document.title = t('viewerRecording');
  const animation = view.capture?.animation;
  const facts = [];
  if (animation?.frames > 0) facts.push(t('framesCount', [String(animation.frames)]));
  if (animation?.duration > 0) facts.push(`${(animation.duration / 1000).toFixed(1)} s`);
  facts.push(ITK.formatBytes(view.parts[0].size));
  $('parts-text').textContent = facts.join(' · ');
}

function showStatus(message, isError = false) {
  const status = $('stage-status');
  status.hidden = !message;
  status.classList.toggle('error', isError);
  if (message) status.replaceChildren(isError ? ui.icon('alert', 'i') : Object.assign(document.createElement('div'), { className: 'spinner' }), ui.el('span', { text: message }));
}

// ---------- Controls ----------
function initControls() {
  const group = $('view-format');
  const preferred = view.settings.defaultFormat;
  ui.setRadio(group, ['png', 'jpeg', 'webp'].includes(preferred) ? preferred : 'png');
  ui.initRadioGroup(group);

  $('btn-zoom').addEventListener('click', () => setWhole(!view.whole));
  // A click on the capture switches too, like an image viewer.
  $('shots').addEventListener('click', () => { if (!$('btn-zoom').disabled) setWhole(!view.whole); });
  $('btn-save').addEventListener('click', () => withBusy($('btn-save'), save));
  $('btn-copy').addEventListener('click', () => withBusy($('btn-copy'), copy));
  initPdfPanel();
  $('btn-print').addEventListener('click', () => { if (view.width && !view.animated) print(); });
  // Same tab, same image: the editor takes over (and the image stays tied to this tab).
  $('btn-crop').addEventListener('click', () => openEditor(false));
  $('btn-annotate').addEventListener('click', () => openEditor(true));

  document.addEventListener('keydown', (e) => {
    const mod = e.ctrlKey || e.metaKey;
    const key = e.key.toLowerCase();
    if (mod && key === 's') { e.preventDefault(); $('btn-save').click(); return; }
    if (mod && key === 'p') { e.preventDefault(); $('btn-print').click(); return; }
    if ($('pdf-panel').matches(':popover-open')) return; // its own keys (Esc closes it)
    if (mod && key === 'c' && !getSelection().toString()) { e.preventDefault(); $('btn-copy').click(); }
  });
}

// Page size: the capture as the page looked (screenshots are in device pixels), narrowed to the
// tab if it is wider, scrolling down. Whole: all of it in the window, as an overview. The button
// switches between them, and is off when the capture fits at page size anyway.
function stageBox() {
  const stage = $('stage');
  const cs = getComputedStyle(stage);
  return {
    width: stage.clientWidth - parseFloat(cs.paddingLeft) - parseFloat(cs.paddingRight),
    height: stage.clientHeight - parseFloat(cs.paddingTop) - parseFloat(cs.paddingBottom),
  };
}

function layout() {
  if (!view.width) return;
  const box = stageBox();
  // Screenshots are in device pixels; a recording was scaled down already and shows as it is.
  const ratio = view.animated ? 1 : devicePixelRatio;
  const pageWidth = view.width / ratio, pageHeight = view.height / ratio;
  const fitsAlready = pageWidth <= box.width + 1 && pageHeight <= box.height + 1;
  const scale = view.whole && !fitsAlready ? Math.min(1, box.width / pageWidth, box.height / pageHeight) : Math.min(1, box.width / pageWidth);
  const width = `${Math.max(1, Math.floor(pageWidth * scale))}px`;
  for (const img of view.images) img.style.width = width;
  const shots = $('shots');
  shots.classList.toggle('zoomable', !fitsAlready);
  shots.classList.toggle('whole', view.whole && !fitsAlready);
  const btn = $('btn-zoom');
  btn.disabled = fitsAlready;
  btn.setAttribute('aria-pressed', String(view.whole && !fitsAlready));
  btn.querySelector('use').setAttribute('href', view.whole ? '#i-actual' : '#i-fit');
  btn.querySelector('span').textContent = view.whole ? t('zoomActual') : t('zoomFit');
}

function setWhole(whole) {
  view.whole = whole;
  layout();
  if (!whole) $('stage').scrollTo({ top: 0 });
}

// The part shown in the middle of the window (copy and the editor work on one image).
function currentPart() {
  if (view.images.length < 2) return 0;
  const stage = $('stage').getBoundingClientRect();
  const middle = stage.top + stage.height / 2;
  const index = view.images.findIndex((img) => img.getBoundingClientRect().bottom >= middle);
  return index < 0 ? view.images.length - 1 : index;
}

function openEditor(annotate) {
  if (view.animated) return;
  const params = new URLSearchParams(view.params);
  if (annotate) params.set('annotate', '1');
  else params.delete('annotate');
  if (view.parts.length > 1) params.set('part', String(currentPart()));
  else params.delete('part');
  params.set('from', 'view'); // the editor offers a way back here
  location.href = `resize.html?${params}`;
}

// ---------- Save, copy, PDF ----------
const currentFormat = () => $('view-format').querySelector('.seg.active')?.dataset.value || 'png';

// A PNG capture saved as PNG keeps its exact bytes; other formats are encoded from it.
async function encode(format, index = 0) {
  const blob = view.parts[index], img = view.images[index];
  if (format === 'png' && blob.type === 'image/png') return blob;
  const canvas = document.createElement('canvas');
  canvas.width = img.naturalWidth;
  canvas.height = img.naturalHeight;
  const ctx = canvas.getContext('2d');
  if (format === 'jpeg') {
    ctx.fillStyle = view.settings.jpgBackground || '#FFFFFF';
    ctx.fillRect(0, 0, canvas.width, canvas.height);
  }
  ctx.drawImage(img, 0, 0);
  const quality = (view.settings.defaultQuality ?? 85) / 100;
  const out = await new Promise((resolve, reject) => canvas.toBlob((b) => (b ? resolve(b) : reject(new Error(t('errorSaveFailed')))), ITK.outputMime(format), quality));
  canvas.width = canvas.height = 0; // a full-page canvas can be large: free it now
  return out;
}

function fileName(format) {
  const s = view.settings;
  return ITK.buildFilename('data:,', {
    format, sourceName: 'screenshot',
    pageHost: view.params.get('site') || '', pageTitle: view.params.get('title') || '',
    subfolder: s.subfolder, filenamePattern: s.filenamePattern, filenamePrefix: s.filenamePrefix, filenameTemplate: s.filenameTemplate,
    cropWidth: view.width, cropHeight: view.height, knownWidth: view.width, knownHeight: view.height,
  });
}

// Same path and name, another extension (…/name.png → …/name.zip, name-2.png).
const withExtension = (name, ext) => name.replace(/\.[a-z0-9]+$/i, '') + ext;

async function save() {
  if (!view.width) return;
  if (view.animated) { await saveAnimated(); return; }
  try {
    const format = currentFormat();
    const name = fileName(format);
    let blob, filename;
    if (view.parts.length === 1) {
      blob = await encode(format);
      filename = name;
    } else {
      // All parts in one file, numbered in page order.
      const zip = new JSZip();
      const base = name.split('/').pop();
      const ext = base.match(/\.[a-z0-9]+$/i)?.[0] || `.${format}`;
      for (let i = 0; i < view.parts.length; i++) zip.file(withExtension(base, `-${i + 1}${ext}`), await encode(format, i));
      blob = await zip.generateAsync({ type: 'blob', compression: 'STORE' });
      filename = withExtension(name, '.zip');
    }
    const res = await ui.saveBlob(blob, filename, view.settings.saveAs !== false);
    if (res.cancelled) return;
    toast(`${t('notifSavedAs', [view.parts.length > 1 ? 'ZIP' : ITK.formatLabel(format)])} · ${view.width} × ${view.height} · ${ITK.formatBytes(blob.size)}`);
  } catch (err) {
    toast(`${t('errorSaveFailed')}: ${err.message}`, 'error');
  }
}

async function saveAnimated() {
  try {
    const blob = view.parts[0];
    const name = ITK.buildFilename('data:,', {
      format: 'gif', sourceName: 'recording',
      pageHost: view.params.get('site') || '', pageTitle: view.params.get('title') || '',
      subfolder: view.settings.subfolder, filenamePattern: view.settings.filenamePattern, filenamePrefix: view.settings.filenamePrefix, filenameTemplate: view.settings.filenameTemplate,
      cropWidth: view.width, cropHeight: view.height, knownWidth: view.width, knownHeight: view.height,
    });
    const res = await ui.saveBlob(blob, name, view.settings.saveAs !== false);
    if (res.cancelled) return;
    toast(`${t('notifSavedAs', ['GIF'])} · ${view.width} × ${view.height} · ${ITK.formatBytes(blob.size)}`);
  } catch (err) {
    toast(`${t('errorSaveFailed')}: ${err.message}`, 'error');
  }
}

// ---------- PDF options ----------
// The PDF button opens a small panel: paper (A4, Letter or the whole image), orientation and
// clickable links; the choices are remembered.
function initPdfPanel() {
  const panel = $('pdf-panel'), button = $('btn-pdf');
  const s = view.settings;
  ui.setRadio($('pdf-paper'), ['a4', 'letter', 'image'].includes(s.pdfPaper) ? s.pdfPaper : 'a4');
  ui.setRadio($('pdf-orientation'), s.pdfLandscape ? 'landscape' : 'portrait');
  $('pdf-links').checked = s.pdfLinks !== false;
  const sync = () => { $('pdf-orientation-row').hidden = pdfOptions().paper === 'image'; };
  ui.initRadioGroup($('pdf-paper'), () => { sync(); rememberPdf(); });
  ui.initRadioGroup($('pdf-orientation'), rememberPdf);
  $('pdf-links').addEventListener('change', rememberPdf);
  sync();

  button.addEventListener('click', () => {
    if (!view.width) return;
    panel.togglePopover();
  });
  panel.addEventListener('beforetoggle', (e) => {
    if (e.newState !== 'open') return;
    // Under the button, kept inside the window (the toolbar wraps on narrow windows).
    const r = button.getBoundingClientRect();
    panel.style.top = `${Math.round(r.bottom + 8)}px`;
    const width = Math.min(300, innerWidth - 24);
    const left = document.dir === 'rtl' ? r.left : r.right - width;
    panel.style.left = `${Math.round(Math.max(12, Math.min(innerWidth - width - 12, left)))}px`;
    const count = usablePdfLinks().length;
    $('pdf-links-hint').textContent = count ? t('pdfLinksCount', [String(count)]) : t('pdfLinksNone');
    $('pdf-links').disabled = !count;
  });
  panel.addEventListener('toggle', (e) => {
    const open = e.newState === 'open';
    button.setAttribute('aria-expanded', String(open));
    if (open) panel.querySelector('.seg.active')?.focus();
    else if (panel.contains(document.activeElement) || document.activeElement === document.body) button.focus();
  });
  $('pdf-save').addEventListener('click', () => withBusy($('pdf-save'), async () => {
    panel.hidePopover();
    await withBusy(button, savePdf);
  }));
}

function pdfOptions() {
  const value = (id) => $(id).querySelector('.seg.active')?.dataset.value;
  return { paper: value('pdf-paper') || 'a4', landscape: value('pdf-orientation') === 'landscape', links: $('pdf-links').checked };
}

function rememberPdf() {
  const { paper, landscape, links } = pdfOptions();
  Object.assign(view.settings, { pdfPaper: paper, pdfLandscape: landscape, pdfLinks: links });
  chrome.storage.sync.get('settings')
    .then(({ settings }) => chrome.storage.sync.set({ settings: { ...(settings || {}), pdfPaper: paper, pdfLandscape: landscape, pdfLinks: links } }))
    .catch(() => {});
}

// Links recorded with the capture, for the parts still the size they were taken at (a part
// cropped in the editor since has lost them; annotations keep the size and the links).
function usablePdfLinks() {
  const capture = view.capture;
  if (!capture || !Array.isArray(capture.links) || !Array.isArray(capture.sizes)) return [];
  const same = view.images.map((img, i) => {
    const [w, h] = capture.sizes[i] || [];
    return Math.abs(img.naturalWidth - w) <= 2 && Math.abs(img.naturalHeight - h) <= 2;
  });
  return capture.links.filter((l) => same[l.part]);
}

async function savePdf() {
  if (!view.width || view.animated) return;
  try {
    const { paper, landscape, links } = pdfOptions();
    const blob = await ITK.pdf.fromImages(view.parts, {
      paper, landscape, links: links ? usablePdfLinks() : [],
      pixelRatio: view.capture?.pixelRatio > 0 ? view.capture.pixelRatio : devicePixelRatio,
    });
    const res = await ui.saveBlob(blob, withExtension(fileName('png'), '.pdf'), view.settings.saveAs !== false);
    if (res.cancelled) return;
    toast(`${t('notifSavedAs', ['PDF'])} · ${ITK.formatBytes(blob.size)}`);
  } catch (err) {
    toast(`${t('errorSaveFailed')}: ${err.message}`, 'error');
  }
}

async function copy() {
  if (!view.width || view.animated) return;
  const index = currentPart();
  try {
    await navigator.clipboard.write([new ClipboardItem({ 'image/png': encode('png', index) })]);
    toast(view.parts.length > 1 ? `${t('notifCopied')} (${t('partOf', [String(index + 1), String(view.parts.length)])})` : t('notifCopied'));
  } catch (err) {
    toast(`${t('errorCopyFailed')}: ${err.message}`, 'error');
  }
}
