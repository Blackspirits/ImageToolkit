// ============================================================
// ImageToolkit – Popup & Side Panel UI
// Requires lib/core.js, lib/i18n.js, lib/ui.js, lib/handoff.js and lib/jszip.min.js.
// ============================================================

'use strict';

const { i18n, ui } = ITK;
const { icon, el, debounce, toast, flashError, withBusy, send, call, blobToDataUrl } = ui;
const t = i18n.t;

// The same page is the action popup and the side panel; each gets its own layout.
const VIEW_MODE = new URLSearchParams(location.search).get('mode') === 'sidepanel' ? 'sidepanel' : 'popup';
document.body.classList.add(VIEW_MODE);

const $ = (id) => document.getElementById(id);
const UI_KEY = 'imagetoolkit-ui';

const state = {
  settings: {},
  tabId: null,
  directImages: false, // thumbnails may load straight from their URL (the no-cookie rule is in place)
  avif: false,         // the browser can write AVIF (Chrome cannot today)
  autoScrollTab: null, // the tab auto-scroll runs in (Stop goes there)
  fullPageRunning: false, // a full-page capture started from this panel (Esc cancels it)
  windowId: null,
  host: '',
  pageTitle: '',
  images: [],
  filtered: [],
  selected: new Set(),
  lastClickedSrc: '',
  hideDups: false,
  relevantOnly: false, // hide logos, icons, avatars, ads and the like (ITK.junkReason)
  layout: '2col',
  sort: 'pixels',
  previewSrc: '',
  focusSrc: '',      // the grid's single Tab stop (roving tabindex)
  newImages: 0,
  autoScrolling: false,
  scope: 'tab',      // 'tab' | 'window' (every tab of this window)
  scanInfo: '',
  checker: 'auto',
  tool: { src: '', name: '', ratio: 0, size: 0 },
  cards: new Map(),
};

// Per-scan budgets. Kept in one object so tests can lower them.
const LIMITS = {
  fallbackFetches: 40,                    // images fetched through the extension (hotlink fallback)
  fallbackBytes: 48 * 1024 * 1024,        // ...and their bytes together
  fallbackItemBytes: 8 * 1024 * 1024,     // a preview never needs more than this per image
  zipBytes: 256 * 1024 * 1024,            // all files of one ZIP together
};

function readUiState() {
  try { return JSON.parse(localStorage.getItem(UI_KEY)) || {}; } catch { return {}; }
}

function writeUiState(patch) {
  try { localStorage.setItem(UI_KEY, JSON.stringify({ ...readUiState(), ...patch })); } catch {}
}

function sizeSummary(result) {
  const { originalSize, newSize } = result || {};
  if (!(originalSize > 0 && newSize > 0) || originalSize === newSize) return '';
  const pct = Math.round((1 - newSize / originalSize) * 100);
  return ` · ${ITK.formatBytes(originalSize)} → ${ITK.formatBytes(newSize)}${pct > 0 ? ` (−${pct}%)` : ''}`;
}

// ---------- Settings ----------
async function loadSettings() {
  state.settings = (await send({ action: 'getSettings' })) || {};
  return state.settings;
}

// Writes are chained so two quick changes never read the same old value and overwrite
// each other; each write merges into what is stored so keys not shown here survive.
let settingsWrite = Promise.resolve();

function saveSettings(patch) {
  Object.assign(state.settings, patch);
  settingsWrite = settingsWrite.catch(() => {}).then(async () => {
    const { settings } = await chrome.storage.sync.get('settings');
    await chrome.storage.sync.set({ settings: { ...(settings || {}), ...patch } });
  });
  return settingsWrite;
}

// ---------- Theme ----------
function applyTheme(theme = 'auto') {
  const dark = ui.applyTheme($('app'), theme);
  // The icon shows the theme on screen, Automatic included.
  $('theme-icon').setAttribute('href', dark ? '#i-moon' : '#i-sun');
  setSegmented($('setting-theme'), theme);
}

// ---------- Segmented controls (ARIA radio groups) ----------
function setSegmented(group, value) {
  if (group) ui.setRadio(group, value);
}

function onSegmented(group, handler) {
  ui.initRadioGroup(group, handler);
}

function segmentedValue(group) {
  return group.querySelector('.seg.active')?.dataset.value;
}

// ============================================================
// Init
// ============================================================
function localize() {
  i18n.apply();
  // Names the option it depends on, in the current language, so the two never drift apart.
  $('subfolder-note').textContent = t('settingSubfolderNote', [t('settingSaveAs')]);
  if (/Mac|iPhone|iPad/.test(navigator.platform)) $('drop-hint').textContent = t('pasteHint').replace(/Ctrl\+/g, '⌘');
}

document.addEventListener('DOMContentLoaded', async () => {
  // Nothing remote is shown before the no-cookie rule for the extension's images is in place.
  const [ready, formats] = await Promise.all([send({ action: 'imagesReady' }), ITK.encodableFormats(), loadSettings()]);
  state.directImages = ready?.ok === true;
  state.avif = formats.has('avif');
  if (!state.avif) {
    // Offered nowhere as an output; a saved AVIF choice falls back to WebP, as it did in practice.
    document.querySelectorAll('[data-output-avif]').forEach((node) => node.remove());
    if (state.settings.defaultFormat === 'avif') saveSettings({ defaultFormat: 'webp' });
    if (state.settings.convertOnDl === 'avif') saveSettings({ convertOnDl: 'webp' });
  }
  await i18n.load(state.settings.locale);
  localize();
  applyTheme(state.settings.theme);
  ui.followSystemTheme($('app'), () => applyTheme('auto'));

  initHeader();
  initTabs();
  initImages();
  initTools();
  initSettings();
  initHistory();
  initRecording();
  initPresetSettings();
  initPreview();
  initSupport();
  initActionBar();
  initKeyboard();
  initPaste();
  showAbout();

  const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
  state.tabId = tab?.id ?? null;
  state.windowId = tab?.windowId ?? null;
  setHost(tab?.url, tab?.title);
  scan();

  chrome.runtime.onMessage.addListener(onRuntimeMessage);
  if (VIEW_MODE === 'sidepanel') watchTabs();
  fitTabs();
  $('app').dataset.ready = 'true'; // every control is wired (tests wait for this)
});

function onRuntimeMessage(msg) {
  if (msg?.action === 'historyChanged') { renderHistory(); return; }
  if (msg?.action === 'recordingChanged') { showRecording(msg.recording, msg.maxMs); return; }
  if (msg?.action === 'autoScrollProgressUpdate' && msg.tabId === state.autoScrollTab && state.autoScrolling) {
    setAutoScrollUI(true, msg.pct);
    return;
  }
  if (msg?.action !== 'newImagesAvailable' || !(msg.count > 0)) return;
  if (state.scope === 'window' ? msg.windowId !== state.windowId : msg.tabId !== state.tabId) return;
  state.newImages += msg.count;
  $('new-images-text').textContent = i18n.plural(state.newImages, 'newImagesOne', 'newImagesOther');
  $('new-images-banner').hidden = false;
}

// The side panel stays open across tabs: follow the active tab and page loads.
function watchTabs() {
  const rescan = debounce(() => scan(), 350);
  // Other tabs finishing a load refresh the list in place, without the loading skeleton.
  const rescanWindow = debounce(() => scan({ keepSelection: true, quiet: true }), 1200);
  chrome.tabs.onActivated.addListener(({ tabId, windowId }) => {
    if (state.windowId != null && windowId !== state.windowId) return;
    state.tabId = tabId;
    chrome.tabs.get(tabId).then((tab) => setHost(tab.url, tab.title)).catch(() => setHost(''));
    // With every tab in view, switching tabs changes nothing in the list.
    if (state.scope !== 'window') rescan();
  });
  chrome.tabs.onUpdated.addListener((tabId, info, tab) => {
    if (state.scope === 'window') {
      if (tab?.windowId === state.windowId && info.status === 'complete') rescanWindow();
      if (tabId === state.tabId && (info.url || info.title)) setHost(tab?.url, tab?.title);
      return;
    }
    if (tabId !== state.tabId) return;
    if (info.url || info.title) setHost(tab?.url, tab?.title);
    if (info.status === 'complete') { setHost(tab?.url, tab?.title); rescan(); }
  });
}

function setHost(url, title = '') {
  try { state.host = url ? new URL(url).hostname : ''; } catch { state.host = ''; }
  state.pageTitle = title || '';
  updateScanHost();
}

function updateScanHost() {
  const text = state.scope === 'window' ? state.scanInfo : state.host;
  $('scan-host').textContent = text ? `· ${text}` : '';
}

// ============================================================
// Header
// ============================================================
function initHeader() {
  // The header button flips between light and dark (from Automatic too: to the opposite of what
  // is shown now). Automatic, which follows Windows/macOS or Chrome, is chosen in Settings.
  $('btn-theme').addEventListener('click', () => {
    const next = $('app').classList.contains('dark') ? 'light' : 'dark';
    applyTheme(next);
    saveSettings({ theme: next });
  });

  $('btn-capture').addEventListener('click', async () => {
    const delay = parseInt($('capture-delay').value, 10) || 0;
    const res = await send({ action: 'startCapture', tabId: state.tabId, delay });
    if (res?.error) { toast(t('errorRestrictedPage'), 'error'); return; }
    if (delay > 0) toast(`${t('titleCapture')} · ${delay}s`, 'info');
    // The action popup would sit on top of the page; get out of the way.
    if (VIEW_MODE === 'popup') window.close();
  });

  $('btn-capture-element').addEventListener('click', async () => {
    const delay = parseInt($('capture-delay').value, 10) || 0;
    const res = await send({ action: 'captureElement', tabId: state.tabId, delay });
    if (res?.error) { toast(t('errorRestrictedPage'), 'error'); return; }
    if (delay > 0) toast(`${t('captureElement')} · ${delay}s`, 'info');
    if (VIEW_MODE === 'popup') window.close();
  });

  $('btn-capture-full').addEventListener('click', async () => {
    const pending = send({ action: 'captureFullPage', tabId: state.tabId });
    // The action popup closes so the page has the keyboard (Esc there cancels); the side panel
    // stays and cancels with Esc itself. Errors are also reported as notifications.
    if (VIEW_MODE === 'popup') { window.close(); return; }
    toast(t('captureFullRunning'), 'info');
    state.fullPageRunning = true;
    const res = await pending;
    state.fullPageRunning = false;
    if (res?.error === 'restricted') toast(t('errorRestrictedPage'), 'error');
  });

  $('btn-capture-visible').addEventListener('click', async () => {
    const delay = parseInt($('capture-delay').value, 10) || 0;
    const pending = send({ action: 'captureVisible', tabId: state.tabId, delay });
    if (delay > 0) {
      // Time to open a menu or hover something; the popup gets out of the way.
      if (VIEW_MODE === 'popup') { window.close(); return; }
      toast(`${t('captureVisible')} · ${delay}s`, 'info');
    }
    const res = await pending;
    if (res?.error === 'restricted') toast(t('errorRestrictedPage'), 'error');
  });

  // Esc in the side panel stops a full-page capture started from it.
  document.addEventListener('keydown', (e) => {
    if (e.key !== 'Escape' || !state.fullPageRunning) return;
    e.preventDefault();
    e.stopImmediatePropagation();
    send({ action: 'cancelFullPage' });
  }, true);
}

// ============================================================
// Tabs
// ============================================================
// WAI-ARIA tabs pattern: one tab in the Tab order, arrows/Home/End move between tabs.
function initTabs() {
  const tabs = [...document.querySelectorAll('.tab')];
  tabs.forEach((tab) => {
    tab.addEventListener('click', () => switchTab(tab.dataset.tab));
    tab.addEventListener('keydown', (e) => {
      const rtl = document.documentElement.dir === 'rtl';
      const i = tabs.indexOf(tab);
      const target = {
        ArrowRight: tabs[(i + (rtl ? -1 : 1) + tabs.length) % tabs.length],
        ArrowLeft: tabs[(i + (rtl ? 1 : -1) + tabs.length) % tabs.length],
        Home: tabs[0],
        End: tabs[tabs.length - 1],
      }[e.key];
      if (!target) return;
      e.preventDefault();
      switchTab(target.dataset.tab);
      target.focus();
    });
  });
  switchTab(activeTab() || 'images');
}

function switchTab(name) {
  document.querySelectorAll('.tab').forEach((tab) => {
    const on = tab.dataset.tab === name;
    tab.classList.toggle('active', on);
    tab.setAttribute('aria-selected', String(on));
    tab.tabIndex = on ? 0 : -1;
  });
  document.querySelectorAll('.view').forEach((view) => view.classList.toggle('active', view.id === `tab-${name}`));
  updateActionBar();
}

function activeTab() {
  return document.querySelector('.tab.active')?.dataset.tab;
}

// ============================================================
// Images: scan, filter, render
// ============================================================
let scanToken = 0;

function initImages() {
  const ui = readUiState();
  setLayout(ui.layout || '2col', false);
  setChecker(ui.checker || 'auto', false);
  setFiltersOpen(!!ui.filtersOpen);

  ['filter-type', 'filter-layout', 'filter-domain', 'filter-tab'].forEach((id) => $(id).addEventListener('change', applyFilters));
  onSegmented($('scan-scope'), (value) => setScope(value));
  setScope(ui.scope, false);
  $('filter-size').addEventListener('change', () => {
    $('atleast-row').hidden = $('filter-size').value !== 'atleast';
    applyFilters();
  });
  $('sort-order').addEventListener('change', (e) => { state.sort = e.target.value; applyFilters(); });
  $('filter-url').addEventListener('input', debounce(applyFilters, 150));
  $('atleast-w').addEventListener('input', debounce(applyFilters, 250));
  $('atleast-h').addEventListener('input', debounce(applyFilters, 250));
  if (state.settings.savedAtLeastW) $('atleast-w').value = state.settings.savedAtLeastW;
  if (state.settings.savedAtLeastH) $('atleast-h').value = state.settings.savedAtLeastH;

  $('btn-save-size').addEventListener('click', async () => {
    await saveSettings({
      savedAtLeastW: parseInt($('atleast-w').value, 10) || 0,
      savedAtLeastH: parseInt($('atleast-h').value, 10) || 0,
    });
    toast(t('notifSaved'));
  });

  $('btn-filters').addEventListener('click', () => setFiltersOpen($('filters-panel').hidden));
  $('btn-reset-filters').addEventListener('click', resetFilters);
  $('btn-refresh').addEventListener('click', () => scan());
  $('btn-autoscroll').addEventListener('click', toggleAutoScroll);
  $('btn-autoscroll-stop').addEventListener('click', toggleAutoScroll);
  $('btn-retry').addEventListener('click', () => scan());
  $('new-images-banner').addEventListener('click', () => scan({ keepSelection: true }));

  setRelevantOnly(!!ui.relevantOnly, false);
  $('btn-relevant').addEventListener('click', () => {
    setRelevantOnly(!state.relevantOnly);
    applyFilters();
  });

  $('btn-hide-dupes').addEventListener('click', () => {
    state.hideDups = !state.hideDups;
    $('btn-hide-dupes').setAttribute('aria-pressed', String(state.hideDups));
    applyFilters();
  });

  $('btn-select-all').addEventListener('click', toggleSelectAll);

  $('btn-checker').addEventListener('click', () => {
    const order = Object.keys(CHECKER_MODES);
    setChecker(order[(order.indexOf(state.checker) + 1) % order.length]);
  });

  document.querySelectorAll('[data-layout]').forEach((btn) => btn.addEventListener('click', () => setLayout(btn.dataset.layout)));

  const grid = $('image-grid');
  grid.addEventListener('click', onGridClick);
  grid.addEventListener('keydown', onGridKeydown);
  grid.addEventListener('focusin', (e) => { if (e.target.classList?.contains('gcard')) setRovingCard(e.target); });
}

function setFiltersOpen(open) {
  $('filters-panel').hidden = !open;
  $('btn-filters').setAttribute('aria-expanded', String(open));
  writeUiState({ filtersOpen: open });
}

function resetFilters() {
  ['filter-type', 'filter-size', 'filter-layout', 'filter-domain', 'filter-tab'].forEach((id) => { $(id).value = 'all'; });
  $('filter-url').value = '';
  $('atleast-row').hidden = true;
  state.hideDups = false;
  $('btn-hide-dupes').setAttribute('aria-pressed', 'false');
  setRelevantOnly(false);
  applyFilters();
}

// "Only relevant images": hides logos, icons, avatars, ads, spacers and the like. Remembered.
function setRelevantOnly(on, persist = true) {
  state.relevantOnly = on;
  $('btn-relevant').setAttribute('aria-pressed', String(on));
  if (persist) writeUiState({ relevantOnly: on });
}

function setLayout(layout, persist = true) {
  state.layout = ['2col', 'compact', 'list'].includes(layout) ? layout : '2col';
  document.querySelectorAll('[data-layout]').forEach((btn) => {
    const on = btn.dataset.layout === state.layout;
    btn.classList.toggle('active', on);
    btn.setAttribute('aria-pressed', String(on));
  });
  const grid = $('image-grid');
  grid.classList.remove('grid-2col', 'grid-compact', 'grid-list');
  grid.classList.add(`grid-${state.layout}`);
  if (persist) writeUiState({ layout: state.layout });
}

// Behind transparent images: a checkerboard that follows the theme (shows what is transparent),
// or plain white, grey or black, to judge a logo on the background it will be used on.
const CHECKER_MODES = { auto: null, white: '#ffffff', gray: '#808080', black: '#000000' };

function setChecker(mode, persist = true) {
  state.checker = mode in CHECKER_MODES ? mode : 'auto';
  const app = document.querySelector('.app');
  if (state.checker === 'auto') delete app.dataset.checker;
  else app.dataset.checker = state.checker;
  // Literal keys, so the i18n check sees every one in use.
  const label = t('titleTransparency', [{ auto: t('bgChecker'), white: t('bgWhite'), gray: t('bgGray'), black: t('bgBlack') }[state.checker]]);
  const btn = $('btn-checker');
  // The button shows the background in use: the usual icon for the checkerboard, else a swatch.
  const colour = CHECKER_MODES[state.checker];
  btn.replaceChildren(colour ? el('span', { class: 'bg-swatch', style: `--swatch:${colour}` }) : icon('contrast'));
  btn.title = label;
  btn.setAttribute('aria-label', label);
  btn.setAttribute('aria-pressed', String(state.checker !== 'auto'));
  if (persist) writeUiState({ checker: state.checker });
}

function showSkeleton() {
  const skeleton = $('grid-loading');
  skeleton.replaceChildren(...Array.from({ length: 4 }, () =>
    el('div', { class: 'skeleton' }, [el('div', { class: 'skeleton-thumb' }), el('div', { class: 'skeleton-line' }), el('div', { class: 'skeleton-line' })])));
  skeleton.hidden = false;
  $('image-grid').hidden = true;
  $('grid-empty').hidden = true;
}

// ---------- Auto-scroll ----------
// Scrolls the page to its end (images collected on the way), then shows everything found.
// A second click, or Stop, ends it early with what was found so far.
async function toggleAutoScroll() {
  // Stop goes to the tab being scrolled, even if another tab is now the active one.
  if (state.autoScrolling) {
    send({ action: 'stopAutoScroll', tabId: state.autoScrollTab });
    return;
  }
  const tabId = state.tabId;
  state.autoScrollTab = tabId;
  const before = new Set(state.images.map((i) => i.src));
  const token = ++scanToken;
  state.autoScrolling = true;
  setAutoScrollUI(true, 0);
  const res = await send({ action: 'autoScroll', tabId });
  state.autoScrolling = false;
  setAutoScrollUI(false);
  if (token !== scanToken || tabId !== state.tabId) return;
  if (res?.error === 'busy') return; // another panel is already scrolling this page
  if (!res || res.error) {
    toast(t(res?.error === 'restricted' ? 'errorRestrictedPage' : 'errorNoImage'), 'error');
    return;
  }
  if (state.scope === 'window') {
    // The other tabs are scanned again; this one keeps everything auto-scroll gathered.
    await scan({ keepSelection: true, extra: { tabId, images: res.images || [] } });
  } else {
    setImages(res.images || []);
    if (res.truncated) toast(t('scanTruncated'), 'info');
  }
  const added = state.images.filter((i) => !before.has(i.src)).length;
  toast(added ? i18n.plural(added, 'newImagesOne', 'newImagesOther') : t('autoScrollNothing'), added ? 'success' : 'info');
}

function setAutoScrollUI(running, pct = 0) {
  $('autoscroll-status').hidden = !running;
  $('btn-autoscroll').setAttribute('aria-pressed', String(running));
  $('btn-autoscroll').querySelector('use').setAttribute('href', running ? '#i-stop' : '#i-scroll-down');
  if (running) {
    $('autoscroll-text').textContent = t('autoScrollRunning', [String(pct)]);
    $('autoscroll-fill').style.width = `${Math.max(4, pct)}%`;
  }
}

async function scan({ keepSelection = false, quiet = false, extra = null } = {}) {
  const token = ++scanToken;
  if (!quiet) showSkeleton();
  $('new-images-banner').hidden = true;
  state.newImages = 0;

  const windowScope = state.scope === 'window';
  const res = windowScope
    ? await send({ action: 'collectWindowImages', windowId: state.windowId, extra })
    : await send({ action: 'collectImages', tabId: state.tabId });
  if (token !== scanToken) return;
  if (!keepSelection) state.selected.clear();
  resetViaExtension();
  state.scanInfo = windowScope ? i18n.plural(res?.tabs || 0, 'tabsOne', 'tabsOther') : '';
  updateScanHost();
  setImages(res?.images || [], res?.error);
  if (res?.truncated) toast(t('scanTruncated'), 'info');
  if (windowScope && res?.skipped > 0) toast(t('tabsSkipped', [String(res.skipped)]), 'info');
}

function setScope(scope, rescan = true) {
  state.scope = scope === 'window' ? 'window' : 'tab';
  setSegmented($('scan-scope'), state.scope);
  $('filter-tab-field').hidden = state.scope !== 'window';
  $('filter-tab').value = 'all';
  writeUiState({ scope: state.scope });
  updateScanHost();
  if (rescan) scan();
}

function setImages(list, error) {
  const seen = new Set();
  state.images = list.map((img, index) => {
    const key = ITK.dedupeKey(img.src);
    const isDuplicate = seen.has(key);
    seen.add(key);
    const item = {
      src: img.src,
      alt: img.alt || '',
      hint: typeof img.hint === 'string' ? img.hint.slice(0, 12) : '',
      width: img.width || 0,
      height: img.height || 0,
      fileSize: img.fileSize || 0,
      type: ITK.detectType(img.src),
      name: ITK.displayName(img.src),
      domain: ITK.domainOf(img.src),
      isDuplicate,
      index,
      thumb: '',
      tabId: img.tabId ?? null,
      pageHost: img.pageHost || '',
      pageTitle: img.pageTitle || '',
      pages: Array.isArray(img.pages) ? img.pages : img.tabId != null ? [{ tabId: img.tabId, pageHost: img.pageHost || '', pageTitle: img.pageTitle || '' }] : [],
    };
    updateDerived(item);
    return item;
  });
  for (const src of [...state.selected]) if (!state.images.some((i) => i.src === src)) state.selected.delete(src);

  state.cards.clear();
  $('image-grid').replaceChildren();
  $('grid-loading').hidden = true;
  $('tab-count').textContent = state.images.length ? String(state.images.length) : '';
  fitTabs();
  $('dup-count').textContent = String(state.images.filter((i) => i.isDuplicate).length);

  if (!state.images.length) {
    state.filtered = []; // otherwise the count and "Select all" still act on the previous page
    $('image-grid').hidden = true;
    $('grid-empty').hidden = false;
    $('empty-title').textContent = error === 'restricted' ? t('errorRestrictedPage') : t('noImagesFound');
    $('empty-hint').hidden = error === 'restricted';
    updateSelectionUI();
    return;
  }

  $('grid-empty').hidden = true;
  $('image-grid').hidden = false;
  populateDomains();
  populateTabs();
  applyFilters({ animate: true });
  probeTypes();
  probeFileSizes();
  probeMissingDimensions();
}

function updateDerived(img) {
  const w = img.width || 0, h = img.height || 0;
  img.pixels = w * h;
  img.shape = 'square';
  if (w && h) {
    if (w >= 1.2 * h) img.shape = 'wide';
    else if (h >= 1.2 * w) img.shape = 'tall';
  }
  img.junk = ITK.junkReason(img);
}

function populateDomains() {
  const select = $('filter-domain');
  const current = select.value;
  const counts = new Map();
  state.images.forEach((img) => counts.set(img.domain, (counts.get(img.domain) || 0) + 1));
  const options = [el('option', { value: 'all', text: t('filterAny') })];
  [...counts.entries()].sort((a, b) => b[1] - a[1]).forEach(([domain, n]) => {
    const label = domain.length > 26 ? domain.slice(0, 24) + '…' : domain;
    options.push(el('option', { value: domain, text: `${label} (${n})` }));
  });
  select.replaceChildren(...options);
  select.value = counts.has(current) ? current : 'all';
}

// The page an image is named after: the tab the list is filtered on, else the first one.
function pageOf(img) {
  const pages = img?.pages || [];
  const tab = $('filter-tab')?.value || 'all';
  return pages.find((p) => String(p.tabId) === tab) || pages[0] || img;
}

// Tab filter (all-tabs scope): one entry per tab, named after its page, in tab order.
function populateTabs() {
  const select = $('filter-tab');
  const current = select.value;
  const tabs = new Map();
  for (const img of state.images) {
    for (const page of img.pages) {
      const entry = tabs.get(page.tabId) || { label: page.pageTitle || page.pageHost || String(page.tabId), n: 0 };
      entry.n++;
      tabs.set(page.tabId, entry);
    }
  }
  const options = [el('option', { value: 'all', text: t('filterAny') })];
  for (const [tabId, { label, n }] of tabs) {
    const short = label.length > 34 ? label.slice(0, 32) + '…' : label;
    options.push(el('option', { value: String(tabId), text: `${short} (${n})` }));
  }
  select.replaceChildren(...options);
  select.value = tabs.has(Number(current)) ? current : 'all';
}

function activeFilterCount() {
  let n = 0;
  for (const id of ['filter-type', 'filter-size', 'filter-layout', 'filter-domain', 'filter-tab']) if ($(id).value !== 'all') n++;
  return n;
}

function matchesFilters(img) {
  const type = $('filter-type').value;
  const size = $('filter-size').value;
  const shape = $('filter-layout').value;
  const domain = $('filter-domain').value;
  const tab = $('filter-tab').value;
  const query = $('filter-url').value.trim().toLowerCase();

  if (state.hideDups && img.isDuplicate) return false;
  if (state.relevantOnly && img.junk) return false;
  if (type !== 'all') {
    if (type === 'other' ? ITK.KNOWN_TYPES.includes(img.type) : img.type !== type) return false;
  }
  if (size !== 'all') {
    const dim = Math.max(img.width || 0, img.height || 0);
    if (size === 'small' && dim >= 200) return false;
    if (size === 'medium' && (dim < 200 || dim >= 500)) return false;
    if (size === 'large' && (dim < 500 || dim >= 1200)) return false;
    if (size === 'xlarge' && dim < 1200) return false;
    if (size === 'atleast') {
      const minW = parseInt($('atleast-w').value, 10) || 0;
      const minH = parseInt($('atleast-h').value, 10) || 0;
      if (minW > 0 && (img.width || 0) < minW) return false;
      if (minH > 0 && (img.height || 0) < minH) return false;
    }
  }
  if (shape !== 'all' && img.shape !== shape) return false;
  if (domain !== 'all' && img.domain !== domain) return false;
  if (tab !== 'all' && !img.pages.some((p) => String(p.tabId) === tab)) return false;
  if (query && !img.src.toLowerCase().includes(query) && !img.name.toLowerCase().includes(query) && !img.alt.toLowerCase().includes(query)) return false;
  return true;
}

// How many images the "only relevant" switch hides (sizes found later can change it).
function updateJunkCount() {
  const n = state.images.filter((i) => i.junk).length;
  $('junk-count').textContent = String(n);
  $('btn-relevant').title = t('titleRelevantOnly', [String(n)]);
  $('btn-relevant').setAttribute('aria-label', t('titleRelevantOnly', [String(n)]));
}

function applyFilters({ animate = false } = {}) {
  updateJunkCount();
  state.filtered = state.images.filter(matchesFilters);
  if (state.sort === 'pixels') state.filtered.sort((a, b) => b.pixels - a.pixels || a.index - b.index);
  else state.filtered.sort((a, b) => a.index - b.index);
  $('filters-dot').hidden = activeFilterCount() === 0;
  renderGrid(animate);
  updateSelectionUI();
  if (!$('preview-modal').hidden) refreshPreviewMeta();
}

const queueRefresh = debounce(() => applyFilters(), 150);

// Cards are created once per image and reused, so thumbnails never reload or flicker.
function renderGrid(animate) {
  const grid = $('image-grid');
  grid.classList.toggle('grid-animate', animate);
  const nodes = state.filtered.map((img) => {
    let card = state.cards.get(img.src);
    if (!card) {
      card = createCard(img);
      state.cards.set(img.src, card);
    }
    updateCard(card, img);
    return card;
  });
  grid.replaceChildren(...nodes);
  if (animate) nodes.slice(0, 24).forEach((node, i) => { node.style.animationDelay = `${i * 18}ms`; });
  // Roving tabindex: the grid is one Tab stop, arrows move inside it.
  const current = nodes.find((n) => n.dataset.src === state.focusSrc) || nodes[0];
  nodes.forEach((n) => { n.tabIndex = n === current ? 0 : -1; });
}

function setRovingCard(card) {
  if (!card) return;
  if (state.focusSrc !== card.dataset.src) {
    $('image-grid').querySelectorAll('.gcard[tabindex="0"]').forEach((n) => { if (n !== card) n.tabIndex = -1; });
  }
  card.tabIndex = 0;
  state.focusSrc = card.dataset.src;
}

function createCard(img) {
  const pic = el('img', { alt: img.alt || '', loading: 'lazy', decoding: 'async', draggable: 'false' });
  pic.addEventListener('load', () => {
    if ((!img.width || !img.height) && pic.naturalWidth && pic.naturalHeight) {
      img.width = pic.naturalWidth;
      img.height = pic.naturalHeight;
      updateDerived(img);
      queueRefresh();
    }
  });
  if (state.directImages || img.src.startsWith('data:')) {
    pic.addEventListener('error', () => thumbFallback(img, pic), { once: true });
    pic.src = img.src;
  } else {
    thumbFallback(img, pic); // cookie-less fetch only
  }

  const thumb = el('div', { class: 'gthumb' }, pic);
  const check = el('button', { class: 'gcheck', 'data-act': 'select', tabindex: '-1', role: 'checkbox', 'aria-checked': 'false', 'aria-label': img.name }, icon('check'));
  const badges = el('div', { class: 'gbadges' });

  const acts = el('div', { class: 'gacts' }, [
    // Pointer shortcuts only: the keyboard reaches the same actions in the preview (Enter),
    // so each card stays a single Tab stop instead of five.
    el('button', { class: 'gact', 'data-act': 'copy', tabindex: '-1', title: t('copyImage'), 'aria-label': t('copyImage') }, icon('copy')),
    el('button', { class: 'gact', 'data-act': 'download', tabindex: '-1', title: t('titleDownloadAs'), 'aria-label': t('titleDownloadAs') }, icon('download')),
    el('button', { class: 'gact gact-extra', 'data-act': 'open', tabindex: '-1', title: t('titleOpenTab'), 'aria-label': t('titleOpenTab') }, icon('external')),
    // Only web addresses can be shared as a link (an inline image's data: URL is the whole file).
    /^https?:/i.test(img.src) && el('button', { class: 'gact gact-extra', 'data-act': 'link', tabindex: '-1', title: t('copyLink'), 'aria-label': t('copyLink') }, icon('link')),
    el('button', { class: 'gact gact-extra', 'data-act': 'lens', tabindex: '-1', title: searchTitle(), 'aria-label': searchTitle() }, icon('lens')),
  ]);

  const info = el('div', { class: 'ginfo' }, [el('div', { class: 'gname' }), el('div', { class: 'gmeta' })]);
  return el('div', { class: 'gcard', role: 'listitem', tabindex: '-1', 'data-src': img.src }, [thumb, check, badges, acts, info]);
}

function updateCard(card, img) {
  const selected = state.selected.has(img.src);
  card.classList.toggle('selected', selected);
  card.classList.toggle('is-dup', img.isDuplicate);
  card.querySelector('.gcheck').setAttribute('aria-checked', String(selected));
  const lens = card.querySelector('[data-act="lens"]');
  lens.hidden = !canSearch(img.src);
  if (lens.title !== searchTitle()) { lens.title = searchTitle(); lens.setAttribute('aria-label', lens.title); }

  const name = card.querySelector('.gname');
  name.textContent = img.name;
  name.title = img.src;

  const badges = [el('span', { class: 'gbadge', text: img.type === 'other' ? '?' : ITK.formatLabel(img.type) })];
  if (img.isDuplicate) badges.push(el('span', { class: 'gbadge gbadge-dup', text: 'DUP' }));
  card.querySelector('.gbadges').replaceChildren(...badges);

  const meta = [el('span', { class: 'gmeta-type', text: img.type === 'other' ? '?' : ITK.formatLabel(img.type) }), el('span', { class: 'sep' })];
  meta.push(img.width && img.height ? el('span', { text: `${img.width} × ${img.height}` }) : el('span', { class: 'pending' }));
  meta.push(el('span', { class: 'sep' }));
  meta.push(img.fileSize > 0 ? el('span', { text: ITK.formatBytes(img.fileSize) }) : el('span', { class: 'pending' }));
  card.querySelector('.gmeta').replaceChildren(...meta);
  card.setAttribute('aria-label', `${img.name} ${img.width && img.height ? `${img.width}×${img.height}` : ''}`.trim());
}

// Hotlink-protected images fail inside the extension page; fetch them through the
// service worker (with the site's cookies), a few at a time and at most once per URL.
// Thumbnails and dimension probing share the same result.
// The cache and its budget belong to one scan: a new scan (another page or tab) starts
// empty, so the side panel never accumulates previews across a browsing session.
let viaExtension = new Map();
let viaExtensionQueue = [];
let viaExtensionActive = 0;
let viaExtensionBudget = { fetches: LIMITS.fallbackFetches, bytes: LIMITS.fallbackBytes };

function resetViaExtension() {
  viaExtensionQueue.forEach(({ resolve }) => resolve(null));
  viaExtension = new Map();
  viaExtensionQueue = [];
  viaExtensionBudget = { fetches: LIMITS.fallbackFetches, bytes: LIMITS.fallbackBytes };
}

function fetchViaExtension(src) {
  if (src.startsWith('data:')) return Promise.resolve(src);
  if (!viaExtension.has(src)) {
    viaExtension.set(src, new Promise((resolve) => {
      viaExtensionQueue.push({ src, resolve });
      pumpViaExtension();
    }));
  }
  return viaExtension.get(src);
}

function pumpViaExtension() {
  while (viaExtensionActive < 4 && viaExtensionQueue.length) {
    const { src, resolve } = viaExtensionQueue.shift();
    const budget = viaExtensionBudget;
    if (budget.fetches <= 0 || budget.bytes <= 0) { resolve(null); continue; }
    // Reserve the most this download may use before it starts, so concurrent downloads can
    // never spend the same bytes twice; what it did not use goes back when it ends.
    const maxBytes = Math.min(LIMITS.fallbackItemBytes, budget.bytes);
    budget.fetches--;
    budget.bytes -= maxBytes;
    viaExtensionActive++;
    send({ action: 'fetchAsDataUrl', imageUrl: src, maxBytes, automatic: true })
      .then((res) => {
        // Only bytes that were never downloaded go back; when that is unknown, nothing does.
        const used = res?.dataUrl ? res.size || 0 : Number.isFinite(res?.bytesRead) ? res.bytesRead : maxBytes;
        budget.bytes += maxBytes - Math.min(maxBytes, used);
        resolve(res?.dataUrl || null);
      }, () => resolve(null))
      .finally(() => { viaExtensionActive--; pumpViaExtension(); });
  }
}

async function thumbFallback(img, pic) {
  const dataUrl = img.src.startsWith('data:') ? null : await fetchViaExtension(img.src);
  if (!dataUrl) { markBroken(pic); return; }
  img.thumb = dataUrl;
  pic.addEventListener('error', () => markBroken(pic), { once: true });
  pic.src = dataUrl;
}

// Direct load first; hotlink-protected images fall back to the extension fetch.
async function loadDimensionsWithFallback(img) {
  const direct = state.directImages || img.thumb || img.src.startsWith('data:') ? await loadDimensions(img.thumb || img.src).catch(() => null) : null;
  if (direct?.width > 0) return direct;
  const dataUrl = await fetchViaExtension(img.src);
  if (!dataUrl) return null;
  img.thumb = dataUrl;
  return loadDimensions(dataUrl).catch(() => null);
}

function markBroken(pic) {
  const thumb = pic.parentElement;
  pic.remove();
  thumb?.classList.add('gthumb-broken');
  thumb?.replaceChildren(icon('image', 'i'));
}

// ---------- Grid interaction ----------
function onGridClick(e) {
  const card = e.target.closest('.gcard');
  if (!card) return;
  const img = state.images.find((i) => i.src === card.dataset.src);
  if (!img) return;
  const action = e.target.closest('[data-act]')?.dataset.act;

  if (action === 'select' || e.ctrlKey || e.metaKey || e.shiftKey) {
    e.stopPropagation();
    selectFromClick(img, e.shiftKey);
    return;
  }
  if (action === 'copy') { copyImage(img.src); return; }
  if (action === 'download') { openDownloadMenu(e.target.closest('[data-act]'), img); return; }
  if (action === 'open') { chrome.tabs.create({ url: img.src, active: false }); return; }
  if (action === 'link') { copyLink(img.src); return; }
  if (action === 'lens') { searchImage(e.target.closest('[data-act]'), img.src); return; }
  openPreview(img.src);
}

// The range anchor is the image itself, so filtering or re-sorting never turns an old
// position into a different image.
function selectFromClick(img, range) {
  const index = state.filtered.indexOf(img);
  const anchor = state.filtered.findIndex((i) => i.src === state.lastClickedSrc);
  if (range && anchor >= 0 && index >= 0) {
    const [from, to] = [Math.min(anchor, index), Math.max(anchor, index)];
    state.filtered.slice(from, to + 1).forEach((i) => state.selected.add(i.src));
  } else if (state.selected.has(img.src)) {
    state.selected.delete(img.src);
  } else {
    state.selected.add(img.src);
  }
  state.lastClickedSrc = img.src;
  updateSelectionUI();
}

function onGridKeydown(e) {
  const card = e.target.closest('.gcard');
  if (!card || e.target !== card) return;
  const cards = [...$('image-grid').children];
  const index = cards.indexOf(card);
  const img = state.images.find((i) => i.src === card.dataset.src);

  if (e.key === 'Enter') { e.preventDefault(); openPreview(img.src); return; }
  if (e.key === ' ') { e.preventDefault(); selectFromClick(img, e.shiftKey); return; }

  const columns = Math.max(1, cards.filter((c) => c.offsetTop === cards[0].offsetTop).length);
  const rtl = document.documentElement.dir === 'rtl';
  const moves = { ArrowRight: rtl ? -1 : 1, ArrowLeft: rtl ? 1 : -1, ArrowDown: columns, ArrowUp: -columns, Home: -index, End: cards.length - 1 - index };
  if (e.key in moves) {
    e.preventDefault();
    const next = cards[Math.max(0, Math.min(cards.length - 1, index + moves[e.key]))];
    next?.focus();
    next?.scrollIntoView({ block: 'nearest' });
  }
}

// ---------- Selection ----------
function toggleSelectAll() {
  const allSelected = state.filtered.length > 0 && state.filtered.every((i) => state.selected.has(i.src));
  state.filtered.forEach((i) => (allSelected ? state.selected.delete(i.src) : state.selected.add(i.src)));
  updateSelectionUI();
}

function updateSelectionUI() {
  for (const [src, card] of state.cards) {
    const on = state.selected.has(src);
    card.classList.toggle('selected', on);
    card.querySelector('.gcheck')?.setAttribute('aria-checked', String(on));
  }
  const n = state.selected.size;
  const allSelected = state.filtered.length > 0 && state.filtered.every((i) => state.selected.has(i.src));
  $('image-grid').classList.toggle('has-selection', n > 0);
  $('btn-select-all').setAttribute('aria-pressed', String(allSelected));
  $('btn-select-all').setAttribute('aria-label', t('titleSelectAll'));
  $('btn-select-all').title = t('titleSelectAll');
  const shown = state.filtered.length, total = state.images.length;
  $('grid-count').textContent = i18n.plural(shown, 'imagesFoundOne', 'imagesFoundOther') + (shown < total ? ` / ${total}` : '');
  $('action-bar-count').textContent = String(n);
  updateActionBar();
  syncHighlights();
}

// The page outlines the selected images only while this port is open. Chrome disconnects it
// when the panel closes, and moving to another tab disconnects it on purpose, so a page never
// keeps outlines from a panel that is gone.
let highlightPort = null;

const syncHighlights = debounce(() => {
  const urls = [...state.selected];
  if (highlightPort && highlightPort.tabId !== state.tabId) {
    highlightPort.port.disconnect();
    highlightPort = null;
  }
  if (!highlightPort) {
    // A real web tab only (no tab, or TAB_ID_NONE = -1, makes tabs.connect throw).
    if (!urls.length || !Number.isInteger(state.tabId) || state.tabId < 0) return;
    const port = chrome.tabs.connect(state.tabId, { name: 'imagetoolkit-highlight' });
    port.onDisconnect.addListener(() => {
      void chrome.runtime.lastError; // no scanner in that tab (yet), or the page navigated away
      if (highlightPort?.port === port) highlightPort = null;
    });
    highlightPort = { tabId: state.tabId, port };
  }
  try {
    highlightPort.port.postMessage({ urls });
  } catch {
    highlightPort = null;
  }
}, 120);

// ---------- Download menu ----------
let openMenu = null;

function closeMenu() {
  openMenu?.remove();
  openMenu = null;
}

function openDownloadMenu(anchor, img) {
  closeMenu();
  const typeLabel = img.type === 'other' ? '?' : ITK.formatLabel(img.type);
  const items = [['original', t('originalFormat'), typeLabel], ['png', 'PNG'], ['jpeg', 'JPG'], ['webp', 'WebP'], ...(state.avif ? [['avif', 'AVIF']] : [])];
  const menu = el('div', { class: 'menu', role: 'menu' }, items.map(([value, label, hint]) =>
    el('button', { class: 'menu-item', role: 'menuitem', onclick: () => { closeMenu(); downloadOne(img, value); } },
      [el('span', { text: label }), hint ? el('small', { text: hint }) : null])));
  showMenu(anchor, menu);
}

// Below the button, or above it when there is no room; never outside the window.
function showMenu(anchor, menu) {
  document.body.append(menu);
  const rect = anchor.getBoundingClientRect();
  const width = menu.offsetWidth, height = menu.offsetHeight;
  const left = Math.min(window.innerWidth - width - 8, Math.max(8, rect.right - width));
  const top = rect.bottom + height + 6 < window.innerHeight ? rect.bottom + 6 : rect.top - height - 6;
  Object.assign(menu.style, { left: `${left}px`, top: `${Math.max(8, top)}px` });
  openMenu = menu;
  menu.querySelector('.menu-item')?.focus();
}

document.addEventListener('pointerdown', (e) => { if (openMenu && !openMenu.contains(e.target)) closeMenu(); });

// ---------- Reverse image search ----------
// Off by default. On, the image's address (never the file) opens with one engine directly, or a
// menu of the engines chosen in Settings.
const canSearch = (src) => !!state.settings.enableGoogleLens && /^https?:/i.test(src);
function searchTitle() {
  const engines = ITK.searchEnginesOf(state.settings);
  return engines.length === 1 ? t('menuSearchWith', [engines[0].name]) : t('menuSearchImage');
}

function searchImage(anchor, src) {
  if (!state.settings.enableGoogleLens) { toast(t('reverseSearchDisabled'), 'info'); return; }
  if (!/^https?:/i.test(src)) { toast(t('reverseSearchNeedsUrl'), 'info'); return; }
  const open = (id) => chrome.tabs.create({ url: ITK.searchUrl(id, src), active: true });
  const engines = ITK.searchEnginesOf(state.settings);
  if (engines.length === 1) { open(engines[0].id); return; }
  closeMenu();
  showMenu(anchor, el('div', { class: 'menu', role: 'menu', 'aria-label': t('menuSearchImage') }, engines.map((engine) =>
    el('button', { class: 'menu-item', role: 'menuitem', 'data-engine': engine.id, onclick: () => { closeMenu(); open(engine.id); } }, [el('span', { text: engine.name })]))));
}

// The engines offered; at least one stays chosen.
function initSearchEngines() {
  const group = $('setting-search-engines');
  group.replaceChildren(...ITK.SEARCH_ENGINES.map((engine) => el('button', { class: 'chip', 'data-engine': engine.id, text: engine.name })));
  const paint = () => {
    const on = ITK.searchEnginesOf(state.settings).map((engine) => engine.id);
    group.querySelectorAll('.chip').forEach((chip) => chip.setAttribute('aria-pressed', String(on.includes(chip.dataset.engine))));
    $('search-engines-row').hidden = !$('setting-google-lens').checked;
  };
  group.addEventListener('click', (e) => {
    const chip = e.target.closest('.chip');
    if (!chip) return;
    const on = new Set(ITK.searchEnginesOf(state.settings).map((engine) => engine.id));
    if (on.has(chip.dataset.engine)) on.delete(chip.dataset.engine); else on.add(chip.dataset.engine);
    if (!on.size) return;
    state.settings.searchEngines = ITK.SEARCH_ENGINES.filter((engine) => on.has(engine.id)).map((engine) => engine.id);
    saveSettings({ searchEngines: state.settings.searchEngines });
    paint();
    renderGrid(false);
  });
  $('setting-google-lens').addEventListener('change', paint);
  paint();
}

// "Convert on download" for some source types only (WebP and AVIF to JPG, say): the rest keep
// their bytes. All pressed (the default) converts everything; the last one cannot be unpressed.
const CONVERT_TYPES = ['jpg', 'png', 'webp', 'avif', 'gif', 'svg', 'other'];
function convertFromSetting(settings = state.settings) {
  const list = Array.isArray(settings.convertOnDlFrom) ? settings.convertOnDlFrom.filter((t) => CONVERT_TYPES.includes(t)) : [];
  return list.length && list.length < CONVERT_TYPES.length ? list : null;
}

function initConvertFrom() {
  const group = $('setting-convert-from');
  const paint = () => {
    const on = convertFromSetting() || CONVERT_TYPES;
    group.querySelectorAll('.chip').forEach((chip) => chip.setAttribute('aria-pressed', String(on.includes(chip.dataset.type))));
    $('convert-from-row').hidden = $('setting-convert-dl').value === 'none';
  };
  group.addEventListener('click', (e) => {
    const chip = e.target.closest('.chip');
    if (!chip) return;
    const on = new Set(convertFromSetting() || CONVERT_TYPES);
    if (on.has(chip.dataset.type)) on.delete(chip.dataset.type); else on.add(chip.dataset.type);
    if (!on.size) return;
    const list = CONVERT_TYPES.filter((t) => on.has(t));
    saveSettings({ convertOnDlFrom: list.length === CONVERT_TYPES.length ? null : list });
    state.settings.convertOnDlFrom = list.length === CONVERT_TYPES.length ? null : list;
    paint();
  });
  $('setting-convert-dl').addEventListener('change', paint);
  paint();
}

// ============================================================
// Downloads
// ============================================================
// `img` and `index` only feed the file name ({width}, {index}…); they never change the image.
function buildInstructions(format, img = null, index = 0) {
  const s = state.settings;
  let fmt = format;
  // "Convert on download" only applies when the user asked for the original format.
  const converting = fmt === 'original' && s.convertOnDl && s.convertOnDl !== 'none';
  if (converting) fmt = s.convertOnDl;
  // "Original" keeps the exact bytes; the background picks the extension from the real content type.
  const ins = fmt === 'original' ? { passthrough: true } : { format: fmt === 'jpg' ? 'jpeg' : fmt, quality: s.defaultQuality / 100 };
  // Only some source types converted: the background checks the real type of each file.
  if (converting && convertFromSetting(s)) ins.convertFrom = convertFromSetting(s);
  ins.silent = true;
  const page = pageOf(img);
  Object.assign(ins, {
    pageHost: page?.pageHost || state.host,
    pageTitle: page?.pageTitle || state.pageTitle,
    knownWidth: img?.width || 0,
    knownHeight: img?.height || 0,
    index,
  });
  // A name for files whose URL has none (a hash, /image?id=5). 'icon'/'meta' only mark the source.
  if (img?.alt && !['icon', 'meta'].includes(img.alt)) ins.altText = img.alt;
  return ins;
}

async function downloadOne(img, format) {
  try {
    const r = await call({ action: 'processAndSave', imageUrl: img.src, instructions: buildInstructions(format, img) });
    if (r.cancelled) return;
    toast(t('notifSavedAs', [ITK.formatLabel(r.format)]) + sizeSummary(r));
  } catch (err) {
    toast(`${t('errorSaveFailed')}: ${err.message}`, 'error');
  }
}

// ============================================================
// Clipboard & external actions
// ============================================================
function dataUrlToBlob(dataUrl) {
  return fetch(dataUrl).then((r) => r.blob());
}

// This page has focus, so it can write to the clipboard directly. Passing a promise to
// ClipboardItem keeps the user gesture valid while the PNG is being produced.
async function copyImage(src) {
  const png = call({ action: 'processAndReturnData', imageUrl: src, instructions: { format: 'png' } })
    .then((r) => dataUrlToBlob(r.dataUrl));
  png.catch(() => {});
  try {
    try {
      await navigator.clipboard.write([new ClipboardItem({ 'image/png': png })]);
    } catch {
      const blob = await png; // surfaces processing errors
      await call({ action: 'copyDataUrlToClipboard', dataUrl: await blobToDataUrl(blob) });
    }
    toast(t('notifCopied'));
  } catch (err) {
    toast(`${t('errorCopyFailed')}: ${err.message}`, 'error');
  }
}

async function copyLink(src) {
  try {
    await copyText(src);
    toast(t('linkCopied'));
  } catch (err) {
    toast(`${t('errorCopyFailed')}: ${err.message}`, 'error');
  }
}

async function copyText(text) {
  try {
    await navigator.clipboard.writeText(text);
  } catch {
    await call({ action: 'copyTextToClipboard', text });
  }
}

function openEditor(src, img) {
  const page = img ? pageOf(img) : null;
  send({ action: 'openEditor', imageUrl: src, site: page?.pageHost || state.host || '', title: page?.pageTitle || state.pageTitle || '' });
}

// ============================================================
// Action bar & batch
// ============================================================
function initActionBar() {
  $('action-download').addEventListener('click', () => batchDownload(!!state.settings.zipDefault));
  $('action-zip').addEventListener('click', () => batchDownload(true));
  $('action-clear').addEventListener('click', () => { state.selected.clear(); updateSelectionUI(); });
  $('action-copy-urls').addEventListener('click', async () => {
    const urls = [...state.selected].filter((u) => !u.startsWith('data:'));
    try {
      await copyText(urls.join('\n'));
      toast(t('urlsCopied', [String(urls.length)]));
    } catch (err) {
      toast(`${t('errorCopyFailed')}: ${err.message}`, 'error');
    }
  });
}

function updateActionBar() {
  const show = state.selected.size > 0 && activeTab() === 'images';
  $('action-bar').hidden = !show && $('batch-progress').hidden;
  $('app').classList.toggle('has-action-bar', !$('action-bar').hidden);
  fitActionBar();
}

// Labels are longer in some languages (Herunterladen, Налаштування, ダウンロード) than the widths
// the layout was drawn for: while `inner` overflows, apply the classes in `steps` to `box` one at a
// time, and refit whenever the box changes size.
const fitObservers = new WeakSet();
function fitBox(box, steps, inner = box) {
  if (!fitObservers.has(box)) {
    fitObservers.add(box);
    new ResizeObserver(() => fitBox(box, steps, inner)).observe(box);
  }
  box.classList.remove(...steps);
  if (box.hidden) return;
  for (const step of steps) {
    if (inner.scrollWidth <= inner.clientWidth) break;
    box.classList.add(step);
  }
}
// The action bar drops the word "selected", then the Download label (it stays the accessible name).
const fitActionBar = () => fitBox($('action-bar'), ['fit-count', 'fit-download'], $('action-bar').querySelector('.action-bar-inner'));
// The tabs drop their icons, then shorten their labels.
const fitTabs = () => fitBox(document.querySelector('.tabs'), ['fit-icons', 'fit-shrink']);

let batchRunning = false;

async function batchDownload(zip) {
  const items = state.images.filter((i) => state.selected.has(i.src));
  if (!items.length || batchRunning) return;
  // Sizes already known from the page are enough to refuse an oversized ZIP up front.
  const zipTooLarge = () => toast(t('errorZipTooLarge', [ITK.formatBytes(LIMITS.zipBytes)]), 'error');
  if (zip && items.reduce((sum, i) => sum + (i.fileSize || 0), 0) > LIMITS.zipBytes) { zipTooLarge(); return; }
  batchRunning = true;

  const format = $('action-format').value;
  const progress = $('batch-progress'), fill = $('progress-fill'), label = $('progress-text'), count = $('progress-count');
  progress.hidden = false;
  fill.className = 'progress-fill';
  fill.style.width = '0%';
  const buttons = [$('action-download'), $('action-zip')];
  buttons.forEach((b) => { b.disabled = true; });

  const files = [];
  const zipNames = new Set();
  let failed = 0;
  let zipBytes = 0;
  let overLimit = false;
  for (let i = 0; i < items.length; i++) {
    count.textContent = `${i + 1}/${items.length}`;
    label.textContent = zip ? t('preparingZip') : t('processing');
    const ins = buildInstructions(format, items[i], i + 1);
    // One file per image: never open a Save As dialog or a notification for each one.
    ins.saveAs = false;
    try {
      const r = await call({ action: zip ? 'processAndReturnData' : 'processAndSave', imageUrl: items[i].src, instructions: ins });
      if (zip) {
        // Keep bytes, not base64 (a third smaller), and stop before the archive gets too big.
        const bytes = new Uint8Array(await (await fetch(r.dataUrl)).arrayBuffer());
        zipBytes += bytes.byteLength;
        if (zipBytes > LIMITS.zipBytes) { overLimit = true; break; }
        files.push({ name: zipEntryName(items[i], ins, r, i + 1, zipNames), bytes });
      }
    } catch {
      failed++;
    }
    fill.style.width = `${Math.round(((i + 1) / items.length) * 100)}%`;
  }

  if (overLimit) {
    files.length = 0;
    zipTooLarge();
    buttons.forEach((b) => { b.disabled = false; });
    batchRunning = false;
    progress.hidden = true;
    updateActionBar();
    return;
  }

  if (zip && files.length) {
    label.textContent = t('creatingZip');
    let result = null;
    try { result = await downloadZip(files); } catch { failed = items.length; }
    // Closing the Save As dialog is a choice, not a failure: end quietly, nothing saved.
    if (result?.cancelled) {
      buttons.forEach((b) => { b.disabled = false; });
      batchRunning = false;
      progress.hidden = true;
      updateActionBar();
      return;
    }
  }

  const ok = items.length - failed;
  fill.classList.add(failed ? 'partial' : 'done');
  label.textContent = t('batchResult', [String(ok), String(items.length)]);
  toast(t('batchResult', [String(ok), String(items.length)]), failed ? 'error' : 'success');
  buttons.forEach((b) => { b.disabled = false; });
  batchRunning = false;
  setTimeout(() => { progress.hidden = true; updateActionBar(); }, 2200);
}

// Entries follow the same naming settings as single downloads (a template may create folders
// inside the archive). Other patterns keep the selection order visible with a 001_ prefix.
// A ZIP cannot hold two entries with one name, so later duplicates are numbered.
function zipEntryName(img, ins, result, index, used) {
  const s = state.settings;
  let name = ITK.buildFilename(img.src, {
    ...ins,
    filenamePattern: s.filenamePattern,
    filenamePrefix: s.filenamePrefix,
    filenameTemplate: s.filenameTemplate,
    subfolder: '',
    serverName: result.serverName,
    format: result.format,
    knownWidth: result.width || img.width,
    knownHeight: result.height || img.height,
  });
  if (s.filenamePattern !== 'template') name = `${String(index).padStart(3, '0')}_${name}`;
  const dot = name.lastIndexOf('.');
  let candidate = name;
  for (let n = 2; used.has(candidate.toLowerCase()); n++) candidate = `${name.slice(0, dot)} (${n})${name.slice(dot)}`;
  used.add(candidate.toLowerCase());
  return candidate;
}

async function downloadZip(files) {
  const zip = new JSZip();
  for (const f of files) zip.file(f.name, f.bytes);
  const blob = await zip.generateAsync({ type: 'blob', mimeType: 'application/zip' });
  files.length = 0; // the archive holds the bytes now
  return ui.saveBlob(blob, `imagetoolkit-${Date.now()}.zip`, true);
}

// ============================================================
// Preview
// ============================================================
let previewReturnFocus = null;
// Everything behind the dialogs; inert while any of them is open.
const BACKGROUND_REGIONS = ['.header', '.tabs', '.views', '#action-bar'];
function syncInert() {
  const open = !$('preview-modal').hidden || !$('support-modal').hidden;
  BACKGROUND_REGIONS.forEach((sel) => document.querySelector(sel)?.toggleAttribute('inert', open));
}

function initPreview() {
  $('preview-backdrop').addEventListener('click', closePreview);
  $('preview-close').addEventListener('click', closePreview);
  $('preview-prev').addEventListener('click', () => stepPreview(-1));
  $('preview-next').addEventListener('click', () => stepPreview(1));
  // Actions resolve the image when clicked, by identity, so a re-sort underneath the
  // dialog can never redirect them to another image.
  const withImage = (fn) => () => { const img = currentPreview(); if (img) fn(img); };
  $('preview-download').addEventListener('click', withImage((img) => withBusy($('preview-download'), () => downloadOne(img, $('preview-format').value))));
  $('preview-copy').addEventListener('click', withImage((img) => copyImage(img.src)));
  $('preview-link').addEventListener('click', withImage((img) => copyLink(img.src)));
  $('preview-resize').addEventListener('click', withImage((img) => { openEditor(img.src, img); closePreview(); }));
  $('preview-open').addEventListener('click', withImage((img) => chrome.tabs.create({ url: img.src, active: false })));
  $('preview-lens').addEventListener('click', withImage((img) => searchImage($('preview-lens'), img.src)));
  $('preview-modal').addEventListener('keydown', trapFocus);
}

// ============================================================
// Support: donations and free ways to help, in a small dialog (the links open in new tabs)
// ============================================================
let supportReturnFocus = null;

function initSupport() {
  for (const id of ['btn-support', 'btn-support-about']) $(id).addEventListener('click', openSupport);
  $('support-backdrop').addEventListener('click', closeSupport);
  $('support-close').addEventListener('click', closeSupport);
  $('support-modal').addEventListener('keydown', trapFocus);
  // Rating only makes sense for a copy installed from the Chrome Web Store.
  chrome.management.getSelf().then((self) => {
    if (self.installType !== 'normal' || !/clients2\.google\.com/.test(self.updateUrl || '')) return;
    $('support-rate').href = `https://chromewebstore.google.com/detail/${chrome.runtime.id}/reviews`;
    $('support-rate').hidden = false;
  }).catch(() => {});
}

function openSupport() {
  if (!$('support-modal').hidden) return;
  closePreview(); // one dialog at a time
  supportReturnFocus = document.activeElement;
  $('support-modal').hidden = false;
  syncInert();
  $('support-close').focus();
}

function closeSupport() {
  if ($('support-modal').hidden) return;
  $('support-modal').hidden = true;
  syncInert();
  supportReturnFocus?.focus?.();
}

function currentPreview() {
  return state.previewSrc ? state.images.find((i) => i.src === state.previewSrc) : null;
}

let previewErrorWatch = null;

function openPreview(src) {
  const img = state.images.find((i) => i.src === src);
  if (!img) return;
  if ($('preview-modal').hidden) previewReturnFocus = document.activeElement;
  state.previewSrc = src;
  const stage = $('preview-img');
  const direct = state.directImages || img.src.startsWith('data:');
  const viaCopy = () => fetchViaExtension(img.src).then((dataUrl) => { if (dataUrl && state.previewSrc === src) stage.src = dataUrl; });
  previewErrorWatch?.abort(); // one listener for the image shown, never one per image browsed
  previewErrorWatch = new AbortController();
  if (img.thumb || direct) {
    stage.src = img.thumb || img.src;
    // A host that refuses direct loads (hotlink protection) still shows through the copy.
    if (!img.thumb && /^https?:/i.test(img.src)) stage.addEventListener('error', () => { if (state.previewSrc === src) viaCopy(); }, { once: true, signal: previewErrorWatch.signal });
  } else {
    stage.removeAttribute('src'); // empty until the cookie-less copy arrives (src='' would load the page itself)
    viaCopy();
  }
  stage.alt = img.alt || img.name;
  $('preview-filename').textContent = img.name;
  $('preview-filename').title = img.src;
  $('preview-lens').hidden = !canSearch(img.src);
  $('preview-lens').title = searchTitle();
  $('preview-lens').setAttribute('aria-label', searchTitle());
  $('preview-link').hidden = !/^https?:/i.test(img.src);
  refreshPreviewMeta();
  if ($('preview-modal').hidden) {
    closeSupport(); // one dialog at a time
    $('preview-modal').hidden = false;
    syncInert();
    $('preview-close').focus();
  }
}

// Position and metadata follow the image through filtering, sorting and late probes.
function refreshPreviewMeta() {
  const img = currentPreview();
  if (!img) return;
  const index = state.filtered.findIndex((i) => i.src === img.src);
  const meta = [img.type === 'other' ? '' : ITK.formatLabel(img.type)];
  if (img.width && img.height) meta.push(`${img.width} × ${img.height}`);
  if (img.fileSize > 0) meta.push(ITK.formatBytes(img.fileSize));
  if (index >= 0) meta.push(`${index + 1}/${state.filtered.length}`);
  $('preview-meta').textContent = meta.filter(Boolean).join(' · ');
  $('preview-prev').disabled = index <= 0;
  $('preview-next').disabled = index < 0 || index >= state.filtered.length - 1;
}

function stepPreview(delta) {
  const index = state.filtered.findIndex((i) => i.src === state.previewSrc);
  const next = state.filtered[index + delta];
  if (index >= 0 && next) openPreview(next.src);
}

function closePreview() {
  if ($('preview-modal').hidden) return;
  $('preview-modal').hidden = true;
  syncInert();
  state.previewSrc = '';
  previewReturnFocus?.focus?.();
}

// Keep Tab and Shift+Tab inside the dialog.
function trapFocus(e) {
  if (e.key !== 'Tab') return;
  const focusable = [...e.currentTarget.querySelectorAll('button, select, a[href], [tabindex]:not([tabindex="-1"])')]
    .filter((node) => !node.disabled && !node.hidden && node.offsetParent !== null);
  if (!focusable.length) return;
  const first = focusable[0], last = focusable[focusable.length - 1];
  if (e.shiftKey && document.activeElement === first) { e.preventDefault(); last.focus(); }
  else if (!e.shiftKey && document.activeElement === last) { e.preventDefault(); first.focus(); }
}

// ============================================================
// Keyboard
// ============================================================
function isTyping(target) {
  return target instanceof HTMLElement && (target.isContentEditable || /^(INPUT|TEXTAREA|SELECT)$/.test(target.tagName));
}

function initKeyboard() {
  document.addEventListener('keydown', (e) => {
    if (e.key === 'Escape') {
      if (openMenu) { closeMenu(); return; }
      if (!$('preview-modal').hidden) { closePreview(); return; }
      if (!$('support-modal').hidden) { closeSupport(); return; }
      if (state.selected.size && !isTyping(e.target)) { state.selected.clear(); updateSelectionUI(); }
      return;
    }
    if (!$('support-modal').hidden) return; // nothing behind the dialog reacts to keys
    if (!$('preview-modal').hidden) {
      const rtl = document.documentElement.dir === 'rtl';
      if (e.key === 'ArrowRight') { e.preventDefault(); stepPreview(rtl ? -1 : 1); }
      if (e.key === 'ArrowLeft') { e.preventDefault(); stepPreview(rtl ? 1 : -1); }
      return;
    }
    if (isTyping(e.target)) return;
    if (e.key === '/' && activeTab() === 'images') { e.preventDefault(); $('filter-url').focus(); return; }
    if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'a' && activeTab() === 'images') { e.preventDefault(); toggleSelectAll(); }
  });
}

// ============================================================
// Tools
// ============================================================
let advisorToken = 0;
// Every new source bumps this; async steps of an older source stop touching the UI.
let toolToken = 0;
let toolReader = null;

function initPaste() {
  document.addEventListener('paste', (e) => {
    const items = [...(e.clipboardData?.items || [])];
    const file = items.find((i) => i.kind === 'file' && i.type.startsWith('image/'))?.getAsFile();
    if (file) {
      e.preventDefault();
      switchTab('tools');
      loadToolFile(file);
      return;
    }
    if (isTyping(e.target)) return;
    const text = e.clipboardData?.getData('text/plain')?.trim();
    if (text && /^https?:\/\//i.test(text)) {
      e.preventDefault();
      switchTab('tools');
      setToolSource(text, ITK.displayName(text));
    }
  });
}

// ============================================================
// Capture history (kept on this computer: lib/history.js)
// ============================================================
let historyUrls = [];
async function renderHistory() {
  const list = $('history-list');
  const entries = state.settings.keepHistory === false ? [] : await ITK.history.list().catch(() => []);
  historyUrls.forEach((url) => URL.revokeObjectURL(url));
  historyUrls = [];
  const lang = document.documentElement.lang || undefined;
  const when = (time) => { try { return new Date(time).toLocaleString(lang, { dateStyle: 'short', timeStyle: 'short' }); } catch { return new Date(time).toLocaleString(); } };
  list.replaceChildren(...entries.map((entry) => {
    const src = entry.thumb instanceof Blob ? URL.createObjectURL(entry.thumb) : '';
    if (src) historyUrls.push(src);
    const name = entry.site || entry.title || t('viewerTitle');
    const size = `${entry.width} × ${entry.height}`;
    return el('div', { class: 'hist', role: 'listitem', 'data-id': entry.id }, [
      el('button', { class: 'hist-open', title: [entry.title, size, ITK.formatBytes(entry.size)].filter(Boolean).join(' · '), onclick: () => reopenCapture(entry.id) }, [
        el('img', { src, alt: '', loading: 'lazy', decoding: 'async' }),
        ...(entry.meta?.animation ? [el('span', { class: 'hist-gif', text: 'GIF' })] : entry.meta?.video ? [el('span', { class: 'hist-gif', text: 'WebM' })] : []),
        el('span', { class: 'hist-meta' }, [el('span', { class: 'hist-site', text: name }), el('span', { class: 'hist-when', text: `${when(entry.created)} · ${size}` })]),
      ]),
      el('button', { class: 'icon-btn hist-del', title: t('historyDelete'), 'aria-label': `${t('historyDelete')}: ${name}`, onclick: async () => {
        await ITK.history.remove(entry.id).catch(() => {});
        renderHistory();
      } }, icon('x')),
    ]);
  }));
  $('history-empty').hidden = entries.length > 0;
  $('btn-history-clear').hidden = entries.length === 0;
}

// ============================================================
// Recording the tab (GIF or WebM)
// ============================================================
let recordTimer = null;

function initRecording() {
  const menu = $('record-menu'), button = $('btn-record');
  const format = $('record-format');
  ui.setRadio(format, state.settings.recordFormat === 'webm' ? 'webm' : 'gif');
  const hint = () => {
    const webm = currentRecordFormat() === 'webm';
    $('record-format-hint').textContent = webm ? t('recordWebmHint') : t('recordGifHint');
  };
  ui.initRadioGroup(format, () => {
    hint();
    state.settings.recordFormat = currentRecordFormat();
    saveSettings({ recordFormat: state.settings.recordFormat });
  });
  hint();

  // A click stops a recording; otherwise it opens the choices (format, whole tab or an area).
  button.addEventListener('click', () => {
    if (button.classList.contains('recording')) { stopRecording(); return; }
    menu.togglePopover();
  });
  menu.addEventListener('beforetoggle', (e) => {
    if (e.newState !== 'open') return;
    const r = button.getBoundingClientRect();
    const width = Math.min(260, innerWidth - 24);
    const left = document.dir === 'rtl' ? r.left : r.right - width;
    menu.style.left = `${Math.round(Math.max(12, Math.min(innerWidth - width - 12, left)))}px`;
    menu.style.top = `${Math.round(r.bottom + 6)}px`;
  });
  menu.addEventListener('toggle', (e) => {
    const open = e.newState === 'open';
    button.setAttribute('aria-expanded', String(open));
    if (open) format.querySelector('.seg.active')?.focus();
    else if (menu.contains(document.activeElement) || document.activeElement === document.body) button.focus();
  });
  $('btn-record-tab').addEventListener('click', () => beginRecording(false));
  $('btn-record-area').addEventListener('click', () => beginRecording(true));
  $('btn-record-stop').addEventListener('click', stopRecording);
  send({ action: 'getRecording' }).then((res) => showRecording(res?.recording, res?.maxMs)).catch(() => {});
}

const currentRecordFormat = () => ($('record-format').querySelector('.seg.active')?.dataset.value === 'webm' ? 'webm' : 'gif');

async function beginRecording(area) {
  $('record-menu').hidePopover();
  const delay = parseInt($('capture-delay').value, 10) || 0;
  const res = await send({ action: 'startRecording', tabId: state.tabId, delay, area, format: currentRecordFormat() }).catch((err) => ({ error: err.message }));
  if (res?.error === 'restricted') { toast(t('errorRestrictedPage'), 'error'); return; }
  if (res?.error === 'busy') return;
  if (res?.error) { toast(t('recordFailed'), 'error'); return; }
  if (delay > 0 && !area) toast(`${t('recordTab')} · ${delay}s`, 'info');
  // The popup would sit on the page being recorded (or on the area to choose); the side panel
  // stays, with a Stop button.
  if (VIEW_MODE === 'popup') window.close();
}

async function stopRecording() {
  showRecording(null);
  const res = await send({ action: 'stopRecording' }).catch((err) => ({ error: err.message }));
  if (res?.error && res.error !== 'notRecording') toast(t('recordFailed'), 'error');
  else if (res?.success && VIEW_MODE === 'popup') window.close();
}

function showRecording(recording, maxMs = 60000) {
  const on = Boolean(recording?.startedAt);
  $('record-bar').hidden = !on;
  const button = $('btn-record');
  button.classList.toggle('recording', on);
  button.title = on ? t('recordStop') : t('recordTab');
  button.setAttribute('aria-pressed', String(on));
  clearInterval(recordTimer);
  recordTimer = null;
  if (!on) return;
  const clock = (ms) => {
    const s = Math.max(0, Math.floor(ms / 1000));
    return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, '0')}`;
  };
  const tick = () => { $('record-time').textContent = `${clock(Date.now() - recording.startedAt)} / ${clock(maxMs)}`; };
  tick();
  recordTimer = setInterval(tick, 500);
}

async function reopenCapture(id) {
  const res = await send({ action: 'openFromHistory', id, tabId: state.tabId }).catch((err) => ({ error: err.message }));
  if (res?.error) { toast(t('historyGone'), 'error'); renderHistory(); return; }
  if (VIEW_MODE === 'popup') window.close();
}

function initHistory() {
  // Clearing everything takes a second click, within a few seconds.
  let armed = null;
  $('btn-history-clear').addEventListener('click', async () => {
    const button = $('btn-history-clear');
    if (!armed) {
      button.textContent = t('historyClearConfirm');
      armed = setTimeout(() => { armed = null; button.textContent = t('historyClear'); }, 4000);
      return;
    }
    clearTimeout(armed);
    armed = null;
    button.textContent = t('historyClear');
    await ITK.history.clear().catch(() => {});
    renderHistory();
  });
  $('setting-keep-history').addEventListener('change', async () => {
    state.settings.keepHistory = $('setting-keep-history').checked;
    if (!state.settings.keepHistory) await ITK.history.clear().catch(() => {});
    renderHistory();
  });
  renderHistory();
}

function initTools() {
  const dropZone = $('drop-zone'), fileInput = $('file-input'), urlInput = $('tool-url-input');

  dropZone.addEventListener('click', () => fileInput.click());
  dropZone.addEventListener('keydown', (e) => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); fileInput.click(); } });
  dropZone.addEventListener('dragover', (e) => { e.preventDefault(); dropZone.classList.add('drag-over'); });
  dropZone.addEventListener('dragleave', () => dropZone.classList.remove('drag-over'));
  dropZone.addEventListener('drop', (e) => {
    e.preventDefault();
    dropZone.classList.remove('drag-over');
    const file = [...e.dataTransfer.files].find((f) => f.type.startsWith('image/'));
    if (file) { loadToolFile(file); return; }
    // Images dragged from a web page arrive as a URL.
    const url = (e.dataTransfer.getData('text/uri-list') || e.dataTransfer.getData('text/plain') || '').split('\n')[0].trim();
    if (/^https?:\/\//i.test(url)) setToolSource(url, ITK.displayName(url));
  });
  fileInput.addEventListener('change', () => { if (fileInput.files[0]) loadToolFile(fileInput.files[0]); fileInput.value = ''; });

  const loadFromInput = () => {
    const url = urlInput.value.trim();
    if (!url || url === state.tool.src) return;
    if (/^https?:\/\//i.test(url)) setToolSource(url, ITK.displayName(url));
    else flashError(urlInput);
  };
  urlInput.addEventListener('change', loadFromInput);
  urlInput.addEventListener('keydown', (e) => { if (e.key === 'Enter') loadFromInput(); });

  $('tool-preview-clear').addEventListener('click', clearToolSource);

  setSegmented($('convert-format'), state.settings.defaultFormat || 'webp');
  onSegmented($('convert-format'), () => {});
  $('btn-convert-url').addEventListener('click', () => convertTool());

  const w = $('resize-url-w'), h = $('resize-url-h'), lock = $('resize-url-lock');
  w.addEventListener('input', () => { if (isLocked() && state.tool.ratio) h.value = Math.round((parseInt(w.value, 10) || 0) / state.tool.ratio) || ''; });
  h.addEventListener('input', () => { if (isLocked() && state.tool.ratio) w.value = Math.round((parseInt(h.value, 10) || 0) * state.tool.ratio) || ''; });
  lock.addEventListener('click', () => {
    const locked = !isLocked();
    lock.classList.toggle('active', locked);
    lock.setAttribute('aria-pressed', String(locked));
    lock.querySelector('use').setAttribute('href', locked ? '#i-lock' : '#i-unlock');
    $('resize-mode-row').hidden = locked;
    if (locked && state.tool.ratio && w.value) h.value = Math.round(parseInt(w.value, 10) / state.tool.ratio);
  });
  $('resize-mode').value = state.settings.resizeBehavior || 'crop';
  $('btn-resize-url').addEventListener('click', () => resizeTool());
  $('btn-open-crop').addEventListener('click', () => {
    if (!state.tool.src) { flashError(urlInput); return; }
    openEditor(state.tool.src);
  });
}

function isLocked() {
  return $('resize-url-lock').getAttribute('aria-pressed') === 'true';
}

function loadToolFile(file) {
  // Checked before reading: base64 would inflate it by a third in memory.
  if (file.size > ITK.MAX_IMAGE_BYTES) {
    toast(t('errorTooLarge', [ITK.formatBytes(ITK.MAX_IMAGE_BYTES)]), 'error');
    return;
  }
  const token = ++toolToken;
  toolReader?.abort();
  const reader = new FileReader();
  toolReader = reader;
  reader.onload = () => { if (token === toolToken) setToolSource(reader.result, file.name, file.size); };
  reader.readAsDataURL(file);
}

function clearToolSource() {
  resetAdvisor();
  toolToken++;
  toolReader?.abort();
  state.tool = { src: '', name: '', ratio: 0, size: 0 };
  $('tool-preview').hidden = true;
  $('tool-url-input').value = '';
  $('resize-url-w').value = '';
  $('resize-url-h').value = '';
}

function loadDimensions(src) {
  return new Promise((resolve, reject) => {
    const img = new Image();
    const timer = setTimeout(() => { img.src = ''; reject(new Error('Timeout')); }, 10000);
    img.onload = () => { clearTimeout(timer); resolve({ width: img.naturalWidth, height: img.naturalHeight }); };
    img.onerror = () => { clearTimeout(timer); reject(new Error('Failed to load image')); };
    img.src = src;
  });
}

// The advisor belongs to one source: a new source hides the old figures and cancels the old
// analysis right away, before the new one starts (which waits for dimensions and size).
function resetAdvisor() {
  advisorToken++;
  $('format-advisor').hidden = true;
  $('advisor-recommendation').textContent = '';
  $('advisor-sizes').replaceChildren();
  send({ action: 'cancelAnalysis' });
}

async function setToolSource(src, name, size = 0) {
  const token = ++toolToken;
  resetAdvisor();
  if (!src.startsWith('data:')) toolReader?.abort();
  const stale = () => token !== toolToken;
  state.tool = { src, name, ratio: 0, size };
  $('tool-url-input').value = src.startsWith('data:') ? '' : src;
  // A web address loads directly only once the no-cookie rule is confirmed (as in the grid).
  const direct = state.directImages || !/^https?:/i.test(src);
  if (direct) $('tool-preview-img').src = src;
  else $('tool-preview-img').removeAttribute('src');
  $('tool-preview-name').textContent = name;
  $('tool-preview-info').textContent = '…';
  $('tool-preview').hidden = false;

  let dims = direct ? await loadDimensions(src).catch(() => null) : null;
  if (stale()) return;
  if (!dims && !src.startsWith('data:')) {
    const dataUrl = await fetchViaExtension(src);
    if (stale()) return;
    if (dataUrl) {
      $('tool-preview-img').src = dataUrl;
      dims = await loadDimensions(dataUrl).catch(() => null);
      if (stale()) return;
    }
  }

  if (!size && !src.startsWith('data:')) {
    const sizes = await send({ action: 'probeImageSizes', urls: [src] });
    if (stale()) return;
    size = sizes?.[src] || 0;
    state.tool.size = size;
  }

  const meta = [];
  if (dims?.width) {
    state.tool.ratio = dims.width / dims.height;
    $('resize-url-w').value = dims.width;
    $('resize-url-h').value = dims.height;
    meta.push(`${dims.width} × ${dims.height}`);
  }
  if (size > 0) meta.push(ITK.formatBytes(size));
  $('tool-preview-info').textContent = meta.join(' · ') || '—';
  runAdvisor(src);
}

async function convertTool() {
  if (!state.tool.src) { flashError($('tool-url-input')); return; }
  const format = segmentedValue($('convert-format')) || 'webp';
  await withBusy($('btn-convert-url'), async () => {
    try {
      const r = await call({ action: 'processAndSave', imageUrl: state.tool.src, instructions: { format, quality: state.settings.defaultQuality / 100, silent: true, sourceName: state.tool.name } });
      if (r.cancelled) return;
      toast(t('notifSavedAs', [ITK.formatLabel(r.format)]) + sizeSummary(r));
    } catch (err) {
      toast(`${t('errorSaveFailed')}: ${err.message}`, 'error');
    }
  });
}

async function resizeTool() {
  if (!state.tool.src) { flashError($('tool-url-input')); return; }
  const width = parseInt($('resize-url-w').value, 10);
  const height = parseInt($('resize-url-h').value, 10);
  if (!(width >= 1)) { flashError($('resize-url-w')); return; }
  // Over the limit is an error, never a silent "save the original" (the background refuses it too).
  const over = [[width, 'resize-url-w'], [height, 'resize-url-h']].find(([v]) => v > ITK.MAX_SIDE);
  if (over) {
    flashError($(over[1]));
    toast(t('errorMaxSide', [String(ITK.MAX_SIDE)]), 'error');
    return;
  }

  const ins = { format: state.settings.defaultFormat || 'webp', quality: state.settings.defaultQuality / 100, silent: true, sourceName: state.tool.name };
  if (!isLocked() && height >= 1) {
    Object.assign(ins, { cropWidth: width, cropHeight: height, fitMode: $('resize-mode').value === 'fit' });
  } else {
    ins.width = width;
  }

  await withBusy($('btn-resize-url'), async () => {
    try {
      const r = await call({ action: 'processAndSave', imageUrl: state.tool.src, instructions: ins });
      if (r.cancelled) return;
      toast(t('notifSavedAs', [ITK.formatLabel(r.format)]) + ` · ${r.width} × ${r.height}`);
    } catch (err) {
      toast(`${t('errorSaveFailed')}: ${err.message}`, 'error');
    }
  });
}

async function runAdvisor(src) {
  const token = ++advisorToken;
  const card = $('format-advisor'), rec = $('advisor-recommendation'), bars = $('advisor-sizes');
  card.hidden = false;
  rec.textContent = t('analyzing');
  bars.replaceChildren();

  // One download and one decode in the background; stale answers are dropped here.
  const analysis = await send({ action: 'analyzeFormats', imageUrl: src });
  if (token !== advisorToken) return;
  if (analysis?.superseded) { card.hidden = true; return; }
  if (!analysis?.results?.length || analysis.error) { card.hidden = true; return; }
  const results = analysis.results.map((r) => ({ label: ITK.formatLabel(r.format), size: r.size, format: r.format }));

  // Formats that keep transparency when the image has it.
  const hasAlpha = !!analysis.hasAlpha;
  const candidates = hasAlpha ? results.filter((r) => r.format !== 'jpeg') : results;
  const best = candidates.reduce((a, b) => (b.size < a.size ? b : a));
  rec.textContent = hasAlpha
    ? t('advisorAlpha')
    : ITK.fillTokens(t('advisorSmallest'), { format: best.label, size: ITK.formatBytes(best.size) });

  const rows = state.tool.size > 0 ? [{ label: t('originalFormat'), size: state.tool.size }, ...results] : results;
  const max = Math.max(...rows.map((r) => r.size));
  bars.replaceChildren(...rows.map((r) => el('div', { class: 'bar' + (r === best ? ' bar-best' : '') }, [
    el('strong', { text: r.label }),
    el('div', { class: 'bar-track' }, el('div', { class: 'bar-fill', style: `width:${Math.max(3, (r.size / max) * 100)}%` })),
    el('span', { text: ITK.formatBytes(r.size) }),
  ])));
  const pick = results.find((r) => r === best);
  if (pick) setSegmented($('convert-format'), pick.format);
}

// ============================================================
// Settings
// ============================================================
function initSettings() {
  const s = state.settings;
  const quality = $('setting-quality');
  const paintQuality = () => {
    $('quality-value').textContent = `${quality.value}%`;
    quality.style.setProperty('--pct', `${((quality.value - quality.min) / (quality.max - quality.min)) * 100}%`);
  };
  quality.value = s.defaultQuality ?? 85;
  paintQuality();
  quality.addEventListener('input', paintQuality);
  quality.addEventListener('change', () => saveSettings({ defaultQuality: parseInt(quality.value, 10) }));

  setSegmented($('setting-default-format'), s.defaultFormat || 'webp');
  onSegmented($('setting-default-format'), (value) => {
    saveSettings({ defaultFormat: value });
    renderTemplatePreview();
    setSegmented($('convert-format'), value);
  });

  onSegmented($('setting-theme'), (value) => { applyTheme(value); saveSettings({ theme: value }); });

  const bind = (id, key, read, write) => {
    const node = $(id);
    write(node, s[key]);
    node.addEventListener('change', () => saveSettings({ [key]: read(node) }));
  };
  const asChecked = [(n) => n.checked, (n, v) => { n.checked = !!v; }];
  const asValue = (fallback) => [(n) => n.value, (n, v) => { n.value = v ?? fallback; }];

  bind('setting-resize-behavior', 'resizeBehavior', ...asValue('crop'));
  bind('setting-open-sidepanel', 'openAsSidePanel', ...asChecked);
  bind('setting-show-notif', 'showNotification', ...asChecked);
  bind('setting-keep-history', 'keepHistory', ...asChecked);
  bind('setting-google-lens', 'enableGoogleLens', ...asChecked);
  initSearchEngines();
  bind('setting-save-as', 'saveAs', ...asChecked);
  bind('setting-zip-default', 'zipDefault', ...asChecked);
  bind('setting-subfolder', 'subfolder', ...asValue(''));
  bind('setting-filename', 'filenamePattern', ...asValue('original'));
  bind('setting-prefix', 'filenamePrefix', ...asValue('img_'));
  bind('setting-convert-dl', 'convertOnDl', ...asValue('none'));
  initConvertFrom();

  bind('setting-template', 'filenameTemplate', ...asValue('{name}'));
  initTemplateEditor();
  const prefixRow = () => {
    $('custom-prefix-row').hidden = $('setting-filename').value !== 'custom';
    $('template-row').hidden = $('setting-filename').value !== 'template';
  };
  prefixRow();
  $('setting-filename').addEventListener('change', prefixRow);
  $('setting-filename').addEventListener('change', renderTemplatePreview);
  $('setting-resize-behavior').addEventListener('change', () => { $('resize-mode').value = $('setting-resize-behavior').value; });
  $('setting-google-lens').addEventListener('change', () => { state.settings.enableGoogleLens = $('setting-google-lens').checked; renderGrid(false); });

  const language = $('setting-language');
  language.value = s.locale || 'auto';
  language.addEventListener('change', async () => {
    await saveSettings({ locale: language.value });
    await i18n.load(language.value);
    localize();
    state.cards.clear();
    populateDomains();
    applyFilters();
    renderCustomPresets();
    renderTemplateTokens();
    renderTemplatePreview();
  });
}

// ---------- Filename template ----------
// Variables are chips that insert themselves at the cursor; the preview shows the exact
// name a download would get right now (same code as the real download).
// Literal t('…') calls so the i18n check can see every key in use.
const tokenLabel = (token) => ({
  name: t('tokName'), site: t('tokSite'), domain: t('tokDomain'), title: t('tokTitle'), index: t('tokIndex'),
  width: t('tokWidth'), height: t('tokHeight'), format: t('tokFormat'), date: t('tokDate'), time: t('tokTime'),
})[token];

function initTemplateEditor() {
  renderTemplateTokens();
  $('setting-template').addEventListener('input', renderTemplatePreview);
  $('setting-subfolder').addEventListener('input', renderTemplatePreview);
  renderTemplatePreview();
}

function renderTemplateTokens() {
  const input = $('setting-template');
  $('template-tokens').replaceChildren(...ITK.TEMPLATE_TOKENS.map((token) => el('button', {
    type: 'button', class: 'token', text: `{${token}}`, title: tokenLabel(token), 'aria-label': `{${token}} · ${tokenLabel(token)}`,
    onclick: () => {
      const start = input.selectionStart ?? input.value.length, end = input.selectionEnd ?? start;
      input.setRangeText(`{${token}}`, start, end, 'end');
      input.focus();
      input.dispatchEvent(new Event('input'));
      input.dispatchEvent(new Event('change'));
    },
  })));
}

function renderTemplatePreview() {
  const name = ITK.buildFilename('https://images.example.com/photos/sunset.jpg', {
    format: state.settings.defaultFormat || 'webp',
    filenamePattern: 'template',
    filenameTemplate: $('setting-template').value || '{name}',
    subfolder: $('setting-subfolder').value,
    pageHost: state.host || 'example.com',
    pageTitle: state.pageTitle || 'Example page',
    index: 1,
    knownWidth: 1920,
    knownHeight: 1080,
  });
  const [before, after] = t('templatePreview', ['\uE000']).split('\uE000');
  $('template-preview').replaceChildren(before || '', el('b', { text: name }), after || '');
}

// ---------- Editor presets ----------
// Which built-in groups the editor shows, and the sizes the user adds. Saved with the other
// settings (so they sync); the editor reads them when it opens.
function initPresetSettings() {
  document.querySelectorAll('[data-preset-group]').forEach((input) => {
    const group = input.dataset.presetGroup;
    input.checked = ITK.presetGroupEnabled(state.settings, group);
    input.addEventListener('change', () => {
      saveSettings({ presetGroups: { ...(state.settings.presetGroups || {}), [group]: input.checked } });
    });
  });

  $('preset-form').addEventListener('submit', (e) => {
    e.preventDefault();
    const name = $('preset-name').value.trim();
    const w = Number($('preset-w').value), h = Number($('preset-h').value);
    const validSide = (n) => Number.isInteger(n) && n >= 1 && n <= ITK.MAX_SIDE;
    if (!name) { flashError($('preset-name')); return; }
    if (!validSide(w)) { flashError($('preset-w')); return; }
    if (!validSide(h)) { flashError($('preset-h')); return; }
    const list = ITK.sanitizeCustomPresets(state.settings.customPresets);
    if (list.length >= ITK.MAX_CUSTOM_PRESETS) {
      toast(t('presetLimit', [String(ITK.MAX_CUSTOM_PRESETS)]), 'error');
      return;
    }
    saveSettings({ customPresets: [...list, { name: name.slice(0, ITK.MAX_PRESET_NAME), w, h }] });
    $('preset-form').reset();
    renderCustomPresets();
    $('preset-name').focus();
  });
  renderCustomPresets();
}

function renderCustomPresets() {
  const list = ITK.sanitizeCustomPresets(state.settings.customPresets);
  $('custom-presets-empty').hidden = list.length > 0;
  $('custom-presets').replaceChildren(...list.map((preset, index) => {
    const label = t('presetRemove', [preset.name]);
    return el('li', { class: 'preset-item' }, [
      el('span', { class: 'preset-name', text: preset.name, title: preset.name }),
      el('span', { class: 'preset-size', text: `${preset.w} × ${preset.h}` }),
      el('button', {
        type: 'button', class: 'icon-btn', title: label, 'aria-label': label,
        onclick: () => {
          saveSettings({ customPresets: list.filter((_, i) => i !== index) });
          renderCustomPresets();
        },
      }, icon('x')),
    ]);
  }));
}

function showAbout() {
  $('version-text').textContent = `v${chrome.runtime.getManifest().version}`;
  // The shortcuts set (chrome://extensions/shortcuts), and a way to change them.
  const LABELS = { 'open-panel': 'cmdOpenPanel', 'capture-area': 'titleCapture', 'capture-element': 'captureElement', 'capture-visible': 'captureVisible', 'capture-full-page': 'captureFullPage', 'record-tab': 'recordTab', 'record-area': 'recordArea' };
  chrome.commands?.getAll?.().then((commands) => {
    const rows = commands.filter((c) => c.shortcut && LABELS[c.name]).map((c) => el('p', { class: 'about-shortcut', 'data-command': c.name }, [
      icon('keyboard'), el('span', { text: t(LABELS[c.name]) }), el('kbd', { text: c.shortcut }),
    ]));
    const change = el('button', { class: 'btn btn-ghost btn-sm', id: 'btn-shortcuts', text: t('changeShortcuts'),
      onclick: () => chrome.tabs.create({ url: 'chrome://extensions/shortcuts', active: true }) });
    $('shortcut-list').replaceChildren(...rows, change);
  }).catch(() => {});
}

// ============================================================
// Probing (types, sizes, dimensions)
// ============================================================
async function probeTypes() {
  const unknown = state.images.filter((i) => i.type === 'other' && /^https?:/i.test(i.src)).slice(0, 30);
  if (!unknown.length) return;
  const types = await send({ action: 'probeImageTypes', urls: unknown.map((i) => i.src) });
  if (!types || typeof types !== 'object') return;
  let changed = false;
  for (const img of unknown) {
    if (types[img.src]) { img.type = types[img.src]; changed = true; }
  }
  if (changed) queueRefresh();
}

async function probeFileSizes() {
  const missing = state.images.filter((i) => !i.fileSize && /^https?:/i.test(i.src)).slice(0, 100);
  if (!missing.length) return;
  const sizes = await send({ action: 'probeImageSizes', urls: missing.map((i) => i.src) });
  if (!sizes || typeof sizes !== 'object') return;
  let changed = false;
  for (const img of missing) {
    if (sizes[img.src] > 0) { img.fileSize = sizes[img.src]; changed = true; }
  }
  if (changed) queueRefresh();
}

async function probeMissingDimensions() {
  const pending = state.images.filter((i) => !(i.width > 0 && i.height > 0)).slice(0, 160);
  if (!pending.length) return;
  let changed = false;
  // Four at a time: gentle with image servers that limit bursts (Wikimedia, CDNs).
  await ITK.mapLimit(pending, 4, async (img) => {
    // Without this fallback, hotlink-protected images keep 0×0 and vanish from size filters.
    const dims = await loadDimensionsWithFallback(img);
    if (dims?.width > 0 && dims?.height > 0) {
      img.width = dims.width;
      img.height = dims.height;
      updateDerived(img);
      changed = true;
    }
  });
  if (changed) queueRefresh();
}
