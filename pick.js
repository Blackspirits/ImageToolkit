// ============================================================
// ImageToolkit – Element Capture Picker
// Injected into the page when the user starts an element capture. The element under the
// pointer is outlined; the wheel or ↑/↓ moves to its parent or back to the child, a click
// (or Enter) captures it — beyond the screen if it is taller — and Esc cancels.
// The page itself never sees the pointer: clicks are held until the picker closes.
// ============================================================

(() => {
  'use strict';

  if (document.getElementById('imagetoolkit-pick-overlay') || document.getElementById('imagetoolkit-capture-overlay')) return;

  const ACCENT = '#cba6f7', ON_ACCENT = '#11111b', CRUST = 'rgba(17,17,27,0.92)', TEXT = '#cdd6f4';
  const FONT = '600 12.5px/1.3 system-ui, -apple-system, "Segoe UI", sans-serif';
  const MIN_SIZE = 4;
  const strings = Object.assign({
    pickHint: 'Click an element to capture it · wheel or ↑↓ for a larger or smaller one · Esc to cancel',
  }, window.__imagetoolkit_strings || {});

  const root = document.scrollingElement || document.documentElement;
  const pageWidth = () => Math.max(root.scrollWidth, document.body?.scrollWidth || 0);
  const pageHeight = () => Math.max(root.scrollHeight, document.body?.scrollHeight || 0);
  const css = (el, style) => Object.assign(el.style, style);

  // Everything drawn ignores the pointer, so elementFromPoint always sees the page.
  const overlay = document.createElement('div');
  overlay.id = 'imagetoolkit-pick-overlay';
  css(overlay, { position: 'fixed', inset: '0', zIndex: '2147483647', pointerEvents: 'none' });
  const box = document.createElement('div');
  css(box, {
    position: 'fixed', display: 'none', boxSizing: 'border-box', pointerEvents: 'none', borderRadius: '2px',
    border: `2px solid ${ACCENT}`, background: 'rgba(203,166,247,0.14)', boxShadow: '0 0 0 100vmax rgba(17,17,27,0.35)',
  });
  const label = document.createElement('div');
  css(label, {
    position: 'fixed', display: 'none', pointerEvents: 'none', whiteSpace: 'nowrap', background: ACCENT, color: ON_ACCENT,
    padding: '3px 8px', borderRadius: '6px', font: FONT, fontVariantNumeric: 'tabular-nums', maxWidth: '60vw',
    overflow: 'hidden', textOverflow: 'ellipsis', boxShadow: '0 4px 14px rgba(0,0,0,.3)',
  });
  const hint = document.createElement('div');
  css(hint, {
    position: 'fixed', top: '20px', left: '50%', transform: 'translateX(-50%)', background: CRUST, color: TEXT,
    width: 'max-content', maxWidth: 'calc(100vw - 32px)', textAlign: 'center', boxSizing: 'border-box',
    padding: '10px 18px', borderRadius: '999px', font: FONT, pointerEvents: 'none',
    boxShadow: '0 8px 30px rgba(0,0,0,.35)', border: '1px solid rgba(255,255,255,.12)',
  });
  hint.textContent = strings.pickHint;
  overlay.append(box, label, hint);
  document.documentElement.appendChild(overlay);

  // ---------- Picking ----------
  // `chain`: from the element under the pointer up to the one chosen (wheel/↑ climbs it).
  let chain = [];
  let level = 0;
  let pointer = null;
  const current = () => chain[level] || null;

  function usable(el) {
    if (!(el instanceof Element) || el === document.documentElement || overlay.contains(el)) return false;
    const r = el.getBoundingClientRect();
    return r.width >= MIN_SIZE && r.height >= MIN_SIZE;
  }

  function pickAt(x, y) {
    let el = document.elementFromPoint(x, y);
    // Into open shadow roots (web components), down to the real element.
    while (el?.shadowRoot) {
      const inner = el.shadowRoot.elementFromPoint(x, y);
      if (!inner || inner === el) break;
      el = inner;
    }
    const list = [];
    for (let node = el; node; node = node.parentElement || node.getRootNode()?.host || null) {
      if (usable(node)) list.push(node);
      if (node === document.body) break;
    }
    // Keep the level the user chose while the pointer stays on the same element.
    const same = list[0] === chain[0];
    chain = list;
    if (!same) level = 0;
    level = Math.min(level, Math.max(0, chain.length - 1));
    render();
  }

  // The element's area in the document, clipped to the page.
  function areaOf(el) {
    const r = el.getBoundingClientRect();
    const x1 = Math.max(0, r.left + scrollX), y1 = Math.max(0, r.top + scrollY);
    const x2 = Math.min(pageWidth(), r.right + scrollX), y2 = Math.min(pageHeight(), r.bottom + scrollY);
    return { x: x1, y: y1, width: Math.max(0, x2 - x1), height: Math.max(0, y2 - y1) };
  }

  function describe(el) {
    const id = el.id ? `#${el.id}` : '';
    const cls = typeof el.className === 'string' && el.className.trim() ? `.${el.className.trim().split(/\s+/).slice(0, 2).join('.')}` : '';
    return `${el.tagName.toLowerCase()}${id || cls}`;
  }

  function render() {
    const el = current();
    if (!el) { box.style.display = label.style.display = 'none'; return; }
    const r = el.getBoundingClientRect();
    css(box, { display: 'block', left: `${r.left}px`, top: `${r.top}px`, width: `${r.width}px`, height: `${r.height}px` });
    const area = areaOf(el);
    label.textContent = `${describe(el)}  ${Math.round(area.width)} × ${Math.round(area.height)}`;
    label.style.display = 'block';
    const lh = label.offsetHeight || 22;
    const top = r.top - lh - 6 >= 0 ? r.top - lh - 6 : Math.min(innerHeight - lh - 4, Math.max(4, r.top + 6));
    css(label, { left: `${Math.min(innerWidth - label.offsetWidth - 4, Math.max(4, r.left))}px`, top: `${top}px` });
  }

  // ---------- Events (all held from the page) ----------
  const hold = (e) => { e.preventDefault(); e.stopPropagation(); e.stopImmediatePropagation(); };

  function onMove(e) {
    pointer = { x: e.clientX, y: e.clientY };
    pickAt(e.clientX, e.clientY);
  }

  function climb(step) {
    if (!chain.length) return;
    level = Math.min(chain.length - 1, Math.max(0, level + step));
    render();
  }

  function onWheel(e) {
    // The wheel chooses a larger or smaller element; Shift+wheel still scrolls the page.
    if (e.shiftKey) return;
    hold(e);
    climb(e.deltaY < 0 ? 1 : -1);
  }

  function onKey(e) {
    if (e.key === 'Escape') { hold(e); cleanup(); }
    else if (e.key === 'ArrowUp') { hold(e); climb(1); }
    else if (e.key === 'ArrowDown') { hold(e); climb(-1); }
    else if (e.key === 'Enter') { hold(e); finish(); }
  }

  function onClick(e) {
    hold(e);
    if (e.type !== 'click' || e.button !== 0) return;
    if (!current()) pickAt(e.clientX, e.clientY);
    finish();
  }

  const onScroll = () => { if (pointer) pickAt(pointer.x, pointer.y); else render(); };
  const POINTER_EVENTS = ['pointerdown', 'pointerup', 'mousedown', 'mouseup', 'click', 'dblclick', 'auxclick', 'contextmenu'];

  function cleanup() {
    overlay.remove();
    document.removeEventListener('pointermove', onMove, true);
    POINTER_EVENTS.forEach((type) => document.removeEventListener(type, onClick, true));
    removeEventListener('wheel', onWheel, { capture: true });
    document.removeEventListener('keydown', onKey, true);
    removeEventListener('scroll', onScroll, true);
    removeEventListener('resize', render);
    document.documentElement.style.removeProperty('cursor');
  }

  function finish() {
    const el = current();
    if (!el) return;
    const rect = areaOf(el);
    if (rect.width < 1 || rect.height < 1) return;
    const message = { action: 'captureSelection', rect, view: { scrollX, scrollY, width: innerWidth, height: innerHeight } };
    cleanup();
    // Two frames, so the outline is gone from the screen before the tab is captured.
    requestAnimationFrame(() => requestAnimationFrame(() => { chrome.runtime.sendMessage(message).catch(() => {}); }));
  }

  document.addEventListener('pointermove', onMove, true);
  POINTER_EVENTS.forEach((type) => document.addEventListener(type, onClick, true));
  addEventListener('wheel', onWheel, { capture: true, passive: false });
  document.addEventListener('keydown', onKey, true);
  addEventListener('scroll', onScroll, true);
  addEventListener('resize', render);
  document.documentElement.style.setProperty('cursor', 'crosshair', 'important');

  // Started from the keyboard: the element under the pointer is unknown until it moves; the
  // middle of the window is a start, and Enter captures it.
  pickAt(innerWidth / 2, innerHeight / 2);
})();
