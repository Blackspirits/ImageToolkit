<h1 align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="docs/brand/lockup-dark.svg">
    <img src="docs/brand/lockup-light.svg" alt="ImageToolkit" width="440">
  </picture>
</h1>

> **The browser extension to find, save, convert, capture, record, crop and optimize images — 100% local, zero tracking.**

[![Release](https://img.shields.io/github/v/release/Blackspirits/ImageToolkit?style=flat-square&labelColor=313244)](https://github.com/Blackspirits/ImageToolkit/releases/latest)
[![License: MIT](https://img.shields.io/badge/License-MIT-blue.svg?style=flat-square&labelColor=313244)](LICENSE)
[![Manifest V3](https://img.shields.io/badge/Manifest-V3-green?style=flat-square&labelColor=313244)](https://developer.chrome.com/docs/extensions/mv3/)
[![Chrome 116+](https://img.shields.io/badge/Chrome-116%2B-4285F4?style=flat-square&logo=googlechrome&logoColor=white&labelColor=313244)](#-installation)
[![CI](https://github.com/BlackSpirits/ImageToolkit/actions/workflows/ci.yml/badge.svg)](https://github.com/BlackSpirits/ImageToolkit/actions/workflows/ci.yml)

---

## ⚡ At a glance

- **Find** every image on a page, in its iframes or in every tab of the window, and filter out logos, icons and ads
- **Save** them as they are or converted to PNG, JPG or WebP, one by one or as a ZIP, with file names you choose
- **Capture** an area, an element, the visible part or the full page, then save it as an image or a PDF with clickable links
- **Record** the tab, or just an area of it, as an animated GIF or a WebM video, and cut its start and end
- **Edit**: crop, resize with presets, and annotate or redact before sharing
- **Private**: everything runs in your browser; nothing is sent to the author

## 📸 Screenshots

<p align="center">
  <img src="docs/store/en/01-find.png" alt="Find every image on the page in the side panel" width="860">
</p>
<p align="center">
  <img src="docs/store/en/02-filter.png" alt="Filter by type, size, layout and domain, then select" width="425">
  <img src="docs/store/en/03-editor.png" alt="Editor: crop and resize with presets" width="425">
</p>
<p align="center">
  <img src="docs/store/en/04-capture.png" alt="Full-page capture in its own tab, then redact before sharing" width="425">
  <img src="docs/store/en/05-privacy.png" alt="Settings and privacy" width="425">
</p>

The characters in the demo gallery are fictional. `npm run store:shots` renders these images from the real extension in all 18 languages, plus the store's promo tiles — see [`docs/store`](docs/store/README.md).

## ✨ Features

### 🔄 Format Conversion
Right-click any image and save it as **PNG**, **JPG** or **WebP** — even one the page hides under a transparent layer or shows as a CSS background, where Chrome's own menu sees no image. Transparent images get a white background when converting to JPG — no more black artifacts. AVIF images are listed, downloaded as they are and converted to any of those formats; **AVIF as an output** appears by itself on browsers that can write it (Chrome cannot yet), so a format offered always produces exactly that format.

### 📥 True "Original" Downloads
**Original** keeps the exact source bytes — GIF animation, SVG vectors and JPEG quality are preserved, and the file extension comes from the real content type, even when the URL has none.

### 🖼️ Image Grid
Browse every image on the current page — **iframes included** — or on **every tab of the window at once**, in a fast grid, compact grid or list, with dimensions, file size and type. Search by URL, file name or alt text, and filter by **format**, **size range**, **shape**, **domain** or **tab**. **Only relevant images** hides logos, icons, avatars, ad banners, tracking pixels and spacers in one click. Hotlink-protected thumbnails are fetched through the extension so they still show, and transparent images can be checked on a checkerboard or on a white, grey or black background. Inline SVG icons are listed at the size the page shows them, with the page's colours. In the side panel, the grid follows the active tab and page loads automatically.

While the panel is open, new images are announced as they appear: `<img>`, `<picture>` sources, inline SVG and inline-style backgrounds. Images added only through stylesheet classes show up on the next refresh. `blob:` URLs are not listed.

**Load all images** scrolls the page (or the scrolling area of app-like pages) to the end, wakes lazy images, waits for infinite scroll and collects images at every step — so feeds that unload what leaves the screen lose nothing — then puts you back where you were. It has a progress bar and can be stopped.

### ⌨️ Keyboard & Selection
- Shift-click selects a range, Ctrl/⌘-click toggles a single image
- Arrow keys move between images, **Enter** opens the preview, **Space** selects
- **/** focuses the search, **Ctrl/⌘ + A** selects everything visible, **Esc** clears
- In the preview, ← / → browse through the filtered images

### 📸 Screen Capture
Capture an **area**, the **visible page** (both with an optional 3/5/10-second delay) or the **full page**.

An **area** belongs to the page: scroll while drawing (or drag against the top or bottom edge) to take more than one screen, its top staying where you started. Once drawn, move it or pull its handles, then **Capture**, **Copy** it straight to the clipboard, or **Cancel** (Enter, Ctrl+C and Esc do the same).

The result opens in a **new tab next to the page**, whole and at the page's own width. Scroll through it or fit all of it in the window (a click on the image switches), then:
- **Save** it as PNG, JPG or WebP, or **Copy** it
- Save it as a **PDF**: A4 or Letter pages, portrait or landscape, or the whole image on tall pages, with the page's **links still clickable**
- **Print** it
- **Crop** or **Annotate** it in the same tab, and come back with **Back to screenshot**

**Full-page captures** are stitched locally at full resolution. Fixed headers and chat buttons appear once instead of on every slice, and the scrollbar is left out. A very long page is split into parts (saved together as a ZIP) instead of being scaled down. Progress shows on the toolbar icon, and **Esc** cancels.

**Capture an element** (a post, a table, a chart) by pointing at it: the wheel or ↑/↓ picks a larger or smaller one, and one taller than the window is captured whole.

Start any capture from the panel, by right-clicking the toolbar icon, or with a shortcut: `Alt+Shift+S` for an area and `Alt+Shift+I` to open the panel. The others can be set in `chrome://extensions/shortcuts`.

**Record the tab** as a **GIF** (up to a minute, about 10 frames a second) or a **WebM** video (up to five minutes, 30 frames a second, much smaller), the **whole tab** or just an **area** you drag over the page. The time shows on the toolbar icon and the panel has a **Stop** button. Started from the toolbar icon or a shortcut, the tab's own video is recorded; otherwise it is made of screenshots, about two a second. The recording is encoded locally as it is made and opens in the viewer, where it plays, can be **cut** at the start and end (exact to the frame, with a live preview) and is saved as it is.

**Recent captures**: the last 30 captures and recordings stay on this computer for 30 days, listed with a preview in the Tools tab to open again; they can be deleted one by one or all at once, or not kept at all (Settings).

### ✂️ Editor
The editor opens in a tab next to the page it came from. Crop, rotate and flip with presets for aspect ratios, common resolutions, social networks (Instagram, Facebook, YouTube, X, LinkedIn, Pinterest), TMDB and TheTVDB. Pick the output size and format, then **Save** (`Ctrl/⌘ + S`) or **Copy** (`Ctrl/⌘ + C`) the result.

**Annotate** to redact or mark up before saving: **redact** with opaque colour (the sure way to hide data), **pixelate** (true block averages) and **blur** as softer effects, draw **boxes**, **ellipses**, **arrows**, **lines**, freehand with the **pen**, **text** (outlined so it reads on any background), **numbered steps** (1, 2, 3… renumbered after an undo) and **highlights**, in six colours and three thicknesses, with undo/redo and one-key shortcuts (X P B R E A L D T N H). Marks scale with the image, and nothing changes until you press Apply (Ctrl+Enter).

### 📋 Copy & Paste
Copy any image to the clipboard as PNG, ready to paste into Slack, Discord, Figma or any app, or copy its link. Paste an image (or an image URL) anywhere in the panel with **Ctrl/⌘ + V** to open it in Tools, or drag one in from a web page.

### 🧠 Format Advisor
Load an image in Tools and see how large it would be as PNG, JPG and WebP next to the original — with a recommendation that respects transparency.

### 🔁 Duplicate Detection
Duplicate detection flags the same image address listed more than once, ignoring only the host's case, the order of parameters and tracking tags (`utm_*`, `fbclid`…), so different pictures are never merged. Duplicates can be hidden with one click. It is URL-based, not pixel-based.

### 📦 Batch Download
Select images and download them one by one (never one Save As dialog per image) or as a single ZIP, in their original format or converted. Files are named after the picture even when its URL holds only a hash: the name the server gives it, the one in the URL of image services (`/_next/image?url=…`), or its alt text. A file already in the format asked for, at its size, is saved as is, not re-encoded. ZIP entries follow your file name settings and never collide. Copy all selected URLs in one click.

### ⚙️ Settings
- Default quality and format, resize behavior (center crop or fit/letterbox)
- Save As dialog, notifications, side panel or popup
- Subfolder, file name pattern (original, system, custom prefix or a **template** with `{name}` `{site}` `{domain}` `{title}` `{index}` `{width}` `{height}` `{format}` `{date}` `{time}` and `/` for folders, with a live preview), convert-on-download (optionally only some source types, e.g. WebP and AVIF), ZIP by default
- Keep recent captures, or turn them off and delete them
- Editor presets: show or hide each group (aspect ratios, social media, common sizes, TMDB, TheTVDB) and add up to 24 sizes of your own
- Optional, off-by-default reverse image search with Google Lens, Bing, Yandex, TinEye or SauceNAO (one opens at once; several get a menu)
- Auto / light / dark theme (auto follows the system; the panel button switches between light and dark) and 18 interface languages

### 🌍 Multilingual
18 languages, all fully translated (see [TRANSLATION_AUDIT.md](TRANSLATION_AUDIT.md)), with right-to-left layout for Arabic. The interface language can be overridden in Settings.

---

## 🔒 Privacy

- **Nothing goes to the author** — no servers, no account; images and screenshots are processed locally in your browser
- **No analytics, no tracking, no remote scripts** — everything is bundled
- **No cookies on automatic requests** — thumbnails and size checks go only to the image addresses found in the page, without your cookies
- **`host_permissions: <all_urls>`** — needed to scan pages and to fetch cross-origin images for conversion. Optional actions such as reverse image search only run when enabled and clicked. A one-line script (`hook.js`) remembers where each page was last right-clicked, so the context menu can find an image under a layer; it reads nothing else and sends nothing.

- **Tab recording only when you start it** — `tabCapture` is used for five minutes at most (one for a GIF), without sound, and the GIF or WebM is encoded locally
- **Recent captures stay on this computer** — kept for 30 days at most, never synced, and they can be deleted or turned off

See [PRIVACY.md](PRIVACY.md) for the full privacy policy.

---

## 🚀 Installation

Requires Chrome 116 or later (or another Chromium-based browser, such as Edge or Brave).

### From Chrome Web Store
*(Coming soon)*

### From a release (Developer Mode)
1. Download `ImageToolkit-vX.Y.Z-webstore.zip` from the [latest release](https://github.com/Blackspirits/ImageToolkit/releases/latest) and unzip it
2. Open `chrome://extensions/`
3. Enable **Developer mode**
4. Click **Load unpacked**
5. Select the unzipped folder

To try the latest code instead, clone this repository and select the project folder in step 5.

---

## 🏗️ Architecture

```
ImageToolkit/
├── manifest.json          MV3 manifest
├── background.js          Service worker: menus, commands, routing, downloads, capture, recording, probing
├── offscreen.html/js      Canvas engine: conversion, resize, crop, full-page stitching, GIF/WebM recording (+ clipboard fallback)
├── content.js             Image scanner (injected on demand)
├── capture.js             Area-selection overlay (injected on demand)
├── pick.js                Element picker for element capture (injected on demand)
├── hook.js                Remembers the right-click position (for the image under the pointer)
├── popup.html/css/js      Panel UI: Images, Tools, Settings (popup and side panel)
├── resize.html/css/js     Editor tab (Cropper.js)
├── view.html/css/js       Capture viewer tab: save, copy, crop, annotate; plays and cuts recordings
├── lib/
│   ├── core.js            Pure helpers shared by every context (and unit-tested)
│   ├── i18n.js            chrome.i18n-compatible language override
│   ├── ui.js / ui.css     Design tokens and shared UI components
│   ├── handoff.js         IndexedDB handoff of images between contexts
│   ├── annotate.js        Editor annotations: redact, pixelate, blur, shapes, pen, text, steps
│   ├── pdf.js             Minimal PDF writer (JPEG pages, clickable links) for the capture viewer
│   ├── gif.js             Animated GIF encoder (per-frame palettes, changed areas only) for recordings
│   ├── webm.js            WebM writer and reader (EBML) for video recordings
│   ├── recording.js       WebCodecs setup and frame-exact cutting of GIF and WebM recordings
│   ├── history.js         Recent captures, kept in IndexedDB on this computer
│   └── jszip / cropper    Bundled third-party libraries (MIT)
├── _locales/              18 language packs
├── tests/                 Unit (node:test) and end-to-end (Playwright) tests
└── scripts/               Validation and Web Store bundle build
```

### Design Decisions

- **Offscreen document** for canvas work — no code is injected into pages to convert images
- **On-demand scripts** — the scanner, the capture overlay and the element picker are only injected when you use them, and the live observer stops after a few idle minutes; the only script always present is `hook.js`, which keeps the last right-click position
- **Least trust between contexts** — the service worker only accepts privileged messages from extension pages; content scripts can report captures and new images, nothing else
- **Real formats** — output names follow the format actually produced, and "Original" keeps the source bytes
- **Clipboard where there is focus** — the panel and editor write to the clipboard directly; context-menu copies are written from the page you right-clicked
- **Bounded work** — image size, canvas area, the scan's message size, probe requests and bytes, preview downloads and ZIP size are all capped, per item and in total
- **No frameworks** — plain JS/CSS, system fonts, one SVG icon sprite

### 🎨 Brand

The mark is a single continuous image frame that opens into an export arrow: find an image, work on it, take it with you. It sits on a sapphire → blue → mauve tile from the Catppuccin palette, which the interface also uses: Latte in the light theme, Mocha in the dark one.

- Vector sources and usage rules live in [`docs/brand`](docs/brand): three cuts of the mark (Master for 64 px and up, Compact for 32/48 px, Micro for 16 px) and the light/dark wordmark.
- `npm run build:icons` renders every PNG in `icons/` from those sources, including the 128 px store icon with the 16 px padding the Chrome Web Store asks for.

---

## 🧪 Development

```bash
npm run check      # validate + check:contrast + test, the fast checks to run before a commit
npm run validate   # manifest, file references, JS syntax, i18n parity/placeholders/usage
npm run check:contrast # WCAG AA for every text/background token pair, both themes
npm test           # unit tests (node:test, no dependencies)
npm run build      # dist/imagetoolkit-<version>.zip with runtime files only
npm run build:icons # re-render icons/*.png from docs/brand (needs Playwright Chromium)
npm run store:shots # Web Store slides in docs/store/<locale> from the demo page (needs Playwright Chromium)

npm ci && npx playwright install chromium
npm run test:e2e   # loads the extension in Chromium and drives real flows
```

CI runs all of the above on every pull request.

---

## 🤝 Contributing

Contributions are welcome! Please feel free to submit a Pull Request.

1. Fork the repository
2. Create your feature branch (`git checkout -b feature/amazing-feature`)
3. Run `npm run check` (and `npm run test:e2e` for UI changes)
4. Commit your changes and open a Pull Request

---

## 📄 License

This project is licensed under the **MIT License** — see [LICENSE](LICENSE) for details.

---

## 💖 Support

If you find this extension useful, consider supporting development (the ♥ button in the extension lists the same options):

[![Ko-fi](https://img.shields.io/badge/Ko--fi-Support-FF5E5B?style=flat-square&logo=ko-fi&logoColor=white&labelColor=313244)](https://ko-fi.com/blackspirits)
[![PayPal](https://img.shields.io/badge/PayPal-Donate-00457C?style=flat-square&logo=paypal&logoColor=white&labelColor=313244)](https://www.paypal.com/paypalme/filipemota)
[![Buy Me a Coffee](https://img.shields.io/badge/Buy%20Me%20a%20Coffee-Support-FFDD00?style=flat-square&logo=buymeacoffee&logoColor=black&labelColor=313244)](https://buymeacoffee.com/blackspirits28)

Free ways to help: star the repository, [report a bug or suggest an idea](https://github.com/Blackspirits/ImageToolkit/issues/new/choose), or improve a translation in [`_locales`](_locales).

---

<p align="center">
  Made with ❤️ by <a href="https://blackspirits.github.io">BlackSpirits</a>
</p>
