// ============================================================
// ImageToolkit – Capture history (IndexedDB)
// The last captures, kept on this computer only, so one can be opened again after its tab
// was closed. At most MAX_ENTRIES, none older than MAX_AGE_MS; nothing leaves the browser.
// An entry: { id, created, site, title, width, height, size, parts: [Blob], thumb: Blob, meta }.
// ============================================================

(function (root) {
  'use strict';

  const DB_NAME = 'imagetoolkit-history';
  const STORE = 'captures';
  const MAX_ENTRIES = 30;
  const MAX_AGE_MS = 30 * 24 * 60 * 60 * 1000;

  function open() {
    return new Promise((resolve, reject) => {
      const request = indexedDB.open(DB_NAME, 1);
      request.onupgradeneeded = () => request.result.createObjectStore(STORE, { keyPath: 'id' });
      request.onsuccess = () => resolve(request.result);
      request.onerror = () => reject(request.error);
    });
  }

  async function run(mode, fn) {
    const db = await open();
    try {
      return await new Promise((resolve, reject) => {
        const tx = db.transaction(STORE, mode);
        const result = fn(tx.objectStore(STORE));
        tx.oncomplete = () => resolve(result?.result);
        tx.onerror = () => reject(tx.error);
        tx.onabort = () => reject(tx.error);
      });
    } finally {
      db.close();
    }
  }

  const fresh = (entry, now = Date.now()) => entry && now - entry.created <= MAX_AGE_MS;

  // Newest first, expired ones left out (and removed).
  async function list() {
    const all = (await run('readonly', (store) => store.getAll())) || [];
    const now = Date.now();
    const old = all.filter((entry) => !fresh(entry, now));
    if (old.length) await run('readwrite', (store) => old.forEach((entry) => store.delete(entry.id))).catch(() => {});
    return all.filter((entry) => fresh(entry, now)).sort((a, b) => b.created - a.created);
  }

  async function get(id) {
    const entry = await run('readonly', (store) => store.get(String(id)));
    return fresh(entry) ? entry : null;
  }

  async function add(entry) {
    const id = crypto.randomUUID();
    await run('readwrite', (store) => store.put({ ...entry, id, created: Date.now() }));
    await prune().catch(() => {});
    return id;
  }

  // Only the newest MAX_ENTRIES are kept.
  async function prune() {
    const entries = await list();
    const extra = entries.slice(MAX_ENTRIES);
    if (extra.length) await run('readwrite', (store) => extra.forEach((entry) => store.delete(entry.id)));
  }

  const remove = (id) => run('readwrite', (store) => store.delete(String(id)));
  const clear = () => run('readwrite', (store) => store.clear());

  root.ITK = Object.assign(root.ITK || {}, { history: { list, get, add, remove, clear, prune, MAX_ENTRIES, MAX_AGE_MS } });
})(typeof globalThis !== 'undefined' ? globalThis : self);
