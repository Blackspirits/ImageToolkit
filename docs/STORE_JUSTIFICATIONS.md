# Chrome Web Store — permission justifications

Ready to paste into the *Privacy practices* tab of the developer dashboard.

## Single purpose

ImageToolkit finds, converts, edits and saves the images of the pages you visit: it lists a page's images, converts and resizes them locally, captures the screen (or records the tab, or an area of it, as a GIF or WebM video), and lets you crop and annotate the result before saving.

## Permission justifications

**`<all_urls>` (host permission)**
The user can use ImageToolkit on any website: it lists the images of the page the user opens it on (or, when the user picks the "All tabs" scope, of every web page open in that window), and fetches an image the user asks to save, convert, copy or edit, wherever it is hosted (images are often on CDNs other than the page's own domain). It also captures the visible tab for screenshots. Narrowing it to `activeTab` would break the side panel (which follows tab changes), the "All tabs" scope, images inside cross-origin iframes and downloads from image CDNs. Nothing is sent to the author (no servers, no analytics): images are processed locally. The only requests are to the image addresses found in the pages the user scans (to show, size and save them; automatic ones without cookies), as described in the privacy policy.

**`scripting`**
Injects, on demand only, the image scanner into the page (and its frames) when the panel is opened, the area-selection overlay when a capture starts, and the scrolling helper for "Load all images" and full-page capture. No remote code: every injected script ships in the package.

**`downloads`**
Saves converted images, edited images and ZIP files to the user's Downloads folder.

**`contextMenus`**
Adds the "Save image as…" right-click menu on images and the capture actions on the toolbar icon.

**`storage`**
Saves the user's preferences (`chrome.storage.sync`) and short-lived state (`chrome.storage.session`).

**`offscreen`**
Runs the Canvas API in the background for conversion, stitching full-page captures, encoding tab recordings as GIF or WebM and writing to the clipboard from a service worker.

**`declarativeNetRequestWithHostAccess`**
One rule, limited to image requests made by the extension's own pages (`initiatorDomains` = the extension's id): it removes the `Cookie` request header and `Set-Cookie` response header, so the thumbnails and previews the panel loads by itself never carry the user's cookies. It does not read, block or redirect any request, and never touches the requests of web pages.

**`clipboardWrite`**
Copies an image or a list of image URLs when the user asks.

**`notifications`**
Confirms saves and copies started from the right-click menu, and reports errors (can be turned off in Settings).

**`sidePanel`**
Shows the extension as a docked side panel.

**`tabCapture`**
Records the tab, or an area of it the user drags, as an animated GIF or a WebM video, only when the user starts a recording (the record button, the toolbar-icon menu or a keyboard shortcut), for one minute (GIF) or five minutes (WebM) at most. Chrome shows its recording indicator on the tab while it lasts. No sound is captured. The frames are encoded into a GIF or WebM file locally, in the extension's offscreen document, and are never sent anywhere; the recording opens in the extension's capture viewer and is written to the user's files only if they save it.

## Remote code

No. All JavaScript is included in the package; nothing is loaded from the network.

## Data usage

ImageToolkit sends nothing to its author (no servers, no analytics). It does handle **website content** locally: the images and screenshots of the pages the user works on, which can contain personal information. To keep the dashboard consistent with PRIVACY.md, tick **Website content** and explain it is processed locally and never transmitted. Screenshots and images opened in the editor are stored temporarily in the extension's local storage: deleted when their tab closes or leaves for another page; an entry left behind (e.g. the browser was closed abruptly) stops being used after 12 hours and is deleted at the next cleanup (startup or next editor use). Recent captures (the last 30 captures and recordings, for 30 days at most) are kept in the extension's own IndexedDB on this computer, never synced; the user can delete them one by one or all at once, and turning the setting off deletes them. Certify: not sold, not used for unrelated purposes, not used for creditworthiness.
