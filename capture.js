// ============================================================
// ImageToolkit – Capture Selection Overlay
// Injected into the page when the user starts an area capture.
// The area belongs to the page (document coordinates): scrolling while drawing, or dragging
// against the top or bottom edge, extends it beyond the screen, and its top stays where it was
// drawn. Once drawn it can be moved and resized, then captured, copied or cancelled.
// For a recording, the area is chosen the same way but stays inside the window (a recording
// films the screen, not the page), and Record replaces Capture and Copy.
// ============================================================

(() => {
  'use strict';

  // Prevent double injection
  if (document.getElementById('imagetoolkit-capture-overlay')) return;

  // Catppuccin Mocha, like the extension: mauve accent, crust and text.
  const ACCENT = '#cba6f7', ON_ACCENT = '#11111b', CRUST = 'rgba(17,17,27,0.92)', TEXT = '#cdd6f4';
  const FONT = '600 12.5px/1.3 system-ui, -apple-system, "Segoe UI", sans-serif';
  const EDGE = 36;      // px from the top or bottom of the window where dragging scrolls the page
  const MIN_SIZE = 10;  // smaller areas are not an area: the hint comes back
  const strings = Object.assign({
    hint: 'Drag to select · scroll to go further · Esc to cancel',
    capture: 'Capture', copy: 'Copy', cancel: 'Cancel', copied: 'Copied', copyFailed: 'Could not copy',
    recordHint: 'Drag to choose the area to record · Esc to cancel', record: 'Record',
  }, window.__imagetoolkit_strings || {});
  const RECORD = window.__imagetoolkit_capture_mode === 'record';
  delete window.__imagetoolkit_capture_mode;

  const root = document.scrollingElement || document.documentElement;
  const pageWidth = () => Math.max(root.scrollWidth, document.body?.scrollWidth || 0);
  const pageHeight = () => Math.max(root.scrollHeight, document.body?.scrollHeight || 0);

  // ---------- Elements (fixed to the window; drawn from document coordinates) ----------
  const css = (el, style) => Object.assign(el.style, style);
  const overlay = document.createElement('div');
  overlay.id = 'imagetoolkit-capture-overlay';
  css(overlay, {
    position: 'fixed', inset: '0', zIndex: '2147483647', background: 'rgba(17,17,27,0.45)',
    cursor: 'crosshair', userSelect: 'none', WebkitUserSelect: 'none', touchAction: 'none',
  });

  // The selection "cuts a hole" in the dimmed page with a huge box-shadow.
  const box = document.createElement('div');
  css(box, {
    position: 'fixed', display: 'none', boxSizing: 'border-box', cursor: 'move',
    border: `1.5px solid ${ACCENT}`, borderRadius: '2px', boxShadow: '0 0 0 100vmax rgba(17,17,27,0.45)',
  });

  const HANDLES = ['nw', 'n', 'ne', 'e', 'se', 's', 'sw', 'w'];
  const handles = HANDLES.map((dir) => {
    const h = document.createElement('div');
    h.dataset.dir = dir;
    css(h, {
      position: 'absolute', width: '10px', height: '10px', margin: '-5px 0 0 -5px', borderRadius: '50%',
      background: '#fff', border: `2px solid ${ACCENT}`, boxSizing: 'border-box', cursor: `${dir}-resize`,
      left: dir.includes('w') ? '0' : dir.includes('e') ? '100%' : '50%',
      top: dir.includes('n') ? '0' : dir.includes('s') ? '100%' : '50%', display: 'none',
    });
    box.append(h);
    return h;
  });

  const label = document.createElement('div');
  css(label, {
    position: 'fixed', display: 'none', pointerEvents: 'none', whiteSpace: 'nowrap', background: ACCENT,
    color: ON_ACCENT, padding: '3px 8px', borderRadius: '6px', font: FONT, fontVariantNumeric: 'tabular-nums',
    boxShadow: '0 4px 14px rgba(0,0,0,.3)',
  });

  const pill = (text) => {
    const el = document.createElement('div');
    css(el, {
      position: 'fixed', top: '20px', left: '50%', transform: 'translateX(-50%)', background: CRUST,
      width: 'max-content', maxWidth: 'calc(100vw - 32px)', textAlign: 'center', boxSizing: 'border-box',
      color: TEXT, padding: '10px 18px', borderRadius: '999px', font: FONT, pointerEvents: 'none',
      boxShadow: '0 8px 30px rgba(0,0,0,.35)', border: '1px solid rgba(255,255,255,.12)', backdropFilter: 'blur(8px)',
    });
    el.textContent = text;
    return el;
  };
  const hint = pill(RECORD ? strings.recordHint : strings.hint);

  const bar = document.createElement('div');
  css(bar, {
    position: 'fixed', display: 'none', gap: '6px', padding: '6px', borderRadius: '12px', cursor: 'default',
    background: CRUST, border: '1px solid rgba(205,214,244,.16)', boxShadow: '0 10px 30px rgba(0,0,0,.4)',
  });
  const button = (text, primary) => {
    const b = document.createElement('button');
    b.type = 'button';
    b.textContent = text;
    css(b, {
      font: FONT, padding: '7px 14px', borderRadius: '8px', cursor: 'pointer', color: primary ? ON_ACCENT : TEXT,
      border: primary ? '0' : '1px solid rgba(205,214,244,.25)', background: primary ? ACCENT : 'transparent',
    });
    return b;
  };
  const cancelBtn = button(strings.cancel, false);
  const copyBtn = button(strings.copy, false);
  const captureBtn = button(RECORD ? strings.record : strings.capture, true);
  if (RECORD) copyBtn.style.display = 'none';
  cancelBtn.dataset.act = 'cancel'; copyBtn.dataset.act = 'copy'; captureBtn.dataset.act = 'capture';
  bar.append(cancelBtn, copyBtn, captureBtn);

  overlay.append(box, label, hint, bar);
  // On <html>: a <body> with a transform or filter would turn `fixed` into its own frame.
  document.documentElement.appendChild(overlay);

  // ---------- State ----------
  // sel: the area in document coordinates. mode: 'idle' (nothing drawn), 'draw', 'move',
  // 'resize' (a pointer is down) or 'adjust' (drawn, waiting for a button).
  let sel = null;
  let mode = 'idle';
  let drag = null;        // { dir, startX, startY (document), orig: sel }
  let pointer = null;     // last pointer position in the window, to follow scrolling
  let autoScroll = 0;

  const toDoc = (clientX, clientY) => ({ x: clientX + scrollX, y: clientY + scrollY });
  const clamp = (v, lo, hi) => Math.min(hi, Math.max(lo, v));

  // The page, or for a recording the part of it in the window.
  const bounds = () => (RECORD
    ? { left: scrollX, top: scrollY, right: scrollX + innerWidth, bottom: scrollY + innerHeight }
    : { left: 0, top: 0, right: pageWidth(), bottom: pageHeight() });

  function normalize(a, b) {
    const { left, top, right, bottom } = bounds();
    const x1 = clamp(Math.min(a.x, b.x), left, right), x2 = clamp(Math.max(a.x, b.x), left, right);
    const y1 = clamp(Math.min(a.y, b.y), top, bottom), y2 = clamp(Math.max(a.y, b.y), top, bottom);
    return { x: x1, y: y1, width: x2 - x1, height: y2 - y1 };
  }

  function render() {
    if (!sel) {
      box.style.display = label.style.display = bar.style.display = 'none';
      overlay.style.background = 'rgba(17,17,27,0.45)';
      return;
    }
    overlay.style.background = 'transparent'; // the box-shadow now does the dimming
    const left = sel.x - scrollX, top = sel.y - scrollY;
    css(box, { display: 'block', left: `${left}px`, top: `${top}px`, width: `${sel.width}px`, height: `${sel.height}px` });
    label.textContent = `${Math.round(sel.width)} × ${Math.round(sel.height)}`;
    const labelTop = clamp(top > 30 ? top - 28 : top + 8, 4, innerHeight - 28);
    css(label, { display: 'block', left: `${clamp(left, 4, innerWidth - 120)}px`, top: `${labelTop}px` });
    const adjusting = mode === 'adjust';
    handles.forEach((h) => { h.style.display = adjusting ? 'block' : 'none'; });
    bar.style.display = adjusting ? 'flex' : 'none';
    if (adjusting) {
      // Under the area, or above it, or inside its bottom edge; always on screen.
      const bw = bar.offsetWidth || 260, bh = bar.offsetHeight || 44;
      const bottom = top + sel.height;
      let barTop = bottom + 10;
      if (barTop + bh > innerHeight - 8) barTop = top - bh - 10;
      if (barTop < 8) barTop = clamp(bottom - bh - 10, 8, innerHeight - bh - 8);
      css(bar, { left: `${clamp(left + sel.width - bw, 8, innerWidth - bw - 8)}px`, top: `${barTop}px` });
    }
  }

  function update() {
    if (!drag || !pointer) return;
    const p = toDoc(pointer.x, pointer.y);
    if (mode === 'draw') {
      sel = normalize({ x: drag.startX, y: drag.startY }, p);
    } else if (mode === 'move') {
      const o = drag.orig, b = bounds();
      sel = {
        ...o,
        x: clamp(o.x + p.x - drag.startX, b.left, b.right - o.width),
        y: clamp(o.y + p.y - drag.startY, b.top, b.bottom - o.height),
      };
    } else if (mode === 'resize') {
      // By how far the pointer moved since it took the handle: the edge never jumps to it.
      const o = drag.orig, dx = p.x - drag.startX, dy = p.y - drag.startY;
      let x1 = o.x, y1 = o.y, x2 = o.x + o.width, y2 = o.y + o.height;
      if (drag.dir.includes('w')) x1 += dx;
      if (drag.dir.includes('e')) x2 += dx;
      if (drag.dir.includes('n')) y1 += dy;
      if (drag.dir.includes('s')) y2 += dy;
      sel = normalize({ x: x1, y: y1 }, { x: x2, y: y2 });
    }
    render();
  }

  // Dragging against the top or bottom edge scrolls the page, and the area follows.
  function stepAutoScroll() {
    autoScroll = 0;
    if (!drag || !pointer || RECORD) return;
    const dy = pointer.y < EDGE ? -Math.ceil((EDGE - pointer.y) / 2) : pointer.y > innerHeight - EDGE ? Math.ceil((pointer.y - innerHeight + EDGE) / 2) : 0;
    if (!dy) return;
    scrollBy(0, dy);
    update();
    autoScroll = requestAnimationFrame(stepAutoScroll);
  }

  overlay.addEventListener('pointerdown', (e) => {
    if (e.button !== 0 || bar.contains(e.target)) return;
    e.preventDefault();
    overlay.setPointerCapture(e.pointerId); // keep tracking outside the window
    pointer = { x: e.clientX, y: e.clientY };
    const p = toDoc(e.clientX, e.clientY);
    const dir = e.target.dataset?.dir;
    if (mode === 'adjust' && dir) {
      mode = 'resize';
      drag = { dir, startX: p.x, startY: p.y, orig: sel };
    } else if (mode === 'adjust' && e.target === box) {
      mode = 'move';
      drag = { startX: p.x, startY: p.y, orig: sel };
    } else {
      mode = 'draw';
      sel = null;
      drag = { startX: p.x, startY: p.y };
    }
    hint.style.display = 'none';
    render();
  });

  overlay.addEventListener('pointermove', (e) => {
    if (!drag) return;
    pointer = { x: e.clientX, y: e.clientY };
    update();
    if (!autoScroll) autoScroll = requestAnimationFrame(stepAutoScroll);
  });

  const endDrag = () => {
    if (!drag) return;
    drag = null;
    cancelAnimationFrame(autoScroll);
    autoScroll = 0;
    if (!sel || sel.width < MIN_SIZE || sel.height < MIN_SIZE) {
      sel = null;
      mode = 'idle';
      hint.style.display = '';
    } else {
      mode = 'adjust';
    }
    render();
  };
  overlay.addEventListener('pointerup', endDrag);
  overlay.addEventListener('pointercancel', endDrag);

  // Scrolling (wheel, keys) moves the page under the overlay; while drawing, the area grows
  // with it, and its top stays where it was started.
  const onScroll = () => { if (drag) update(); else render(); };
  addEventListener('scroll', onScroll, { passive: true });
  addEventListener('resize', render);

  // ---------- Actions ----------
  function cleanup() {
    cancelAnimationFrame(autoScroll);
    overlay.remove();
    document.removeEventListener('keydown', onKey, true);
    removeEventListener('scroll', onScroll);
    removeEventListener('resize', render);
  }

  function toast(text, error = false) {
    const el = pill(text);
    css(el, { top: 'auto', bottom: '28px', zIndex: '2147483647', background: error ? '#f38ba8' : CRUST, color: error ? ON_ACCENT : TEXT });
    (document.body || document.documentElement).appendChild(el);
    setTimeout(() => el.remove(), 1800);
  }

  function finish(copy) {
    if (mode !== 'adjust' || !sel) return;
    if (RECORD) { record(); return; }
    const message = {
      action: 'captureSelection', copy,
      rect: { x: sel.x, y: sel.y, width: sel.width, height: sel.height },
      view: { scrollX, scrollY, width: innerWidth, height: innerHeight },
    };
    cleanup();
    // Wait two frames so the overlay removal is painted before the tab is captured
    requestAnimationFrame(() => requestAnimationFrame(async () => {
      if (!copy) { chrome.runtime.sendMessage(message).catch(() => {}); return; }
      try {
        const res = await chrome.runtime.sendMessage(message);
        if (!res?.dataUrl) {
          if (res?.viewer) return; // too big for the clipboard: it opened in the viewer instead
          throw new Error(res?.error || 'Capture failed');
        }
        const blob = await (await fetch(res.dataUrl)).blob();
        await navigator.clipboard.write([new ClipboardItem({ [blob.type || 'image/png']: blob })]);
        toast(strings.copied);
      } catch {
        toast(strings.copyFailed, true);
      }
    }));
  }

  // The area in the window (the page may have scrolled since it was drawn), as the screen shows it.
  function record() {
    const x1 = clamp(sel.x - scrollX, 0, innerWidth), y1 = clamp(sel.y - scrollY, 0, innerHeight);
    const x2 = clamp(sel.x + sel.width - scrollX, 0, innerWidth), y2 = clamp(sel.y + sel.height - scrollY, 0, innerHeight);
    cleanup();
    if (x2 - x1 < MIN_SIZE || y2 - y1 < MIN_SIZE) return;
    const message = {
      action: 'recordSelection',
      rect: { x: x1, y: y1, width: x2 - x1, height: y2 - y1 },
      view: { width: innerWidth, height: innerHeight },
    };
    // Two frames, so the overlay is gone from the screen before the recording starts.
    requestAnimationFrame(() => requestAnimationFrame(() => chrome.runtime.sendMessage(message).catch(() => {})));
  }

  cancelBtn.addEventListener('click', cleanup);
  copyBtn.addEventListener('click', () => finish(true));
  captureBtn.addEventListener('click', () => finish(false));
  box.addEventListener('dblclick', () => finish(false));

  function onKey(e) {
    if (e.key === 'Escape') {
      e.preventDefault();
      e.stopPropagation();
      cleanup();
    } else if (e.key === 'Enter' && mode === 'adjust') {
      e.preventDefault();
      e.stopPropagation();
      finish(false);
    } else if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'c' && mode === 'adjust' && !RECORD) {
      e.preventDefault();
      e.stopPropagation();
      finish(true);
    }
  }
  document.addEventListener('keydown', onKey, true);
})();
