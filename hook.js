// ============================================================
// ImageToolkit – right-click position
// Remembers where the page was last right-clicked, so the context menu can find the image
// under the pointer when the page covers it (a transparent overlay, a CSS background) and
// Chrome does not see an image there. Nothing is read, stored or sent until a menu item of
// ImageToolkit is chosen; the position stays in this page.
// ============================================================
addEventListener('contextmenu', (e) => {
  globalThis.__imagetoolkitPointer = { x: e.clientX, y: e.clientY, at: Date.now() };
}, { capture: true, passive: true });
