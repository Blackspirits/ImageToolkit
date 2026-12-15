# Translation Audit — 2.9.0

Total keys: 317  
Audit date: 2026-12-15

## Coverage

All 18 locale packs have 317/317 keys present (0 missing). `npm run validate` enforces key parity, identical placeholders and `$TOKENS$` in every locale, and fails on keys that are defined but unused or used but undefined.

| Locale | Keys | Identical to EN |
|--------|------|-----------------|
| ar | 317 | 3 |
| de | 317 | 27 |
| en | 317 | — |
| es | 317 | 13 |
| fr | 317 | 18 |
| it | 317 | 14 |
| ja | 317 | 4 |
| ko | 317 | 4 |
| nl | 317 | 17 |
| pl | 317 | 10 |
| pt_BR | 317 | 11 |
| pt_PT | 317 | 11 |
| ru | 317 | 3 |
| tr | 317 | 11 |
| uk | 317 | 3 |
| vi | 317 | 11 |
| zh_CN | 317 | 2 |
| zh_TW | 317 | 3 |

## Why "identical to EN" ≠ "untranslated"

Strings marked identical fall into these categories:

- **Universal (brand/dimensions)**: `extShortName` ("ImageToolkit"), `placeholderHeight` ("H"), pixel dimensions
- **Legitimate linguistic matches**: words that happen to be the same in the target language (e.g. French "images" = English "images", German "Format" = English "Format", "Transparent", "Position", "Original")
- **Adopted loanwords**: tech/media terms used as-is in the target language (e.g. German uses "Social Media", "Post", "Story", "Banner", "Cover", "Header", "Poster" — these are standard German vocabulary in digital contexts)

### DE detail

German extensively adopts English terms for tech/media. The unchanged strings are mostly standard German digital vocabulary: Format, Transparent, Domain, Layout, Original, Position, Auto (System), Social Media, Post, Story, Cover, Thumb, Header, Banner, Pin, Poster, Still, Cinema, Ep HD, Ep SD.

### FR detail

French shares Latin roots with English: Transparent, Format, Original, Position, Images ("$COUNT$ images"), and uses social media loanwords such as Post, Story and Still.

## Non-i18n text (by design)

The following items in `resize.html` are **not** routed through `messages.json`:

- **Brand names**: "TMDB", "TheTVDB" (section labels — proper nouns)
- **TheTVDB artwork type names**: "ClearArt", "ClearLogo" (official platform terminology, not routed through i18n)
- **Resolution labels**: "4K", "2K", "FHD", "HD", "800×600", "512²" (universal technical notation)
- **Aspect ratios**: "1:1", "4:5", "16:9", etc. (mathematical notation)

## Changelog

- v2.9.0: 317 keys (+16). Recording as WebM (format choice and hints), recording an area (menu, hint, button, shortcut description), cutting a recording in the viewer (cut, start, end, apply, done, failed); `recordTab` no longer says "(GIF)". The cut is worded so it does not clash with crop (es Acortar, pl Skróć, ru Укоротить, uk Скоротити, ar تقصير, ko 구간 자르기, vi Cắt bớt). All translated in the 18 locales.
- v2.8.0: 301 keys (+16). Capture history (title, empty state, clear with confirmation, delete, gone, setting and hint) and recording the tab as a GIF (start, stop, recording bar, toolbar tooltip, error, viewer title, frame count, shortcut description), all translated in the 18 locales.
- v2.7.0: 285 keys (+13, −5). Reverse image search with several engines (replaces the five Google Lens strings), element capture and its hint, shortcut descriptions (open panel, element, visible part), change shortcuts, all translated in the 18 locales.
- v2.6.0: 277 keys (+13). PDF options (paper, Letter, whole image, orientation, portrait/landscape, clickable links and their count, save), "only relevant images" switch, convert-on-download source types, all translated in the 18 locales.
- v2.5.0: 264 keys (+75). Full-page capture, annotate tools (pixelate, blur, box, arrow, text, highlight, colour, thickness, undo/redo), all-tabs scan scope and tab filter, auto-scroll, file name templates and their variables, capture viewer (fit to window, crop, annotate, back to screenshot), support dialog, area capture buttons, PDF and print, parts, new annotate tools, redact tool, transparency backgrounds, copy link, lossless quality label, all translated in the 18 locales.
- v2.4.1: 189 keys (+10). Editor presets in Settings (groups, own presets). English switched to sentence case; Portuguese (Portugal) consistent "tu" form, sentence case, "Cinzento", "Esc".
- v2.4.0: 162 keys. Added 13 keys for the redesigned UI (capture visible page, copy image/URLs, paste hint, filters, batch result, restricted-page and capture errors, empty-state hint, capture shortcut) in all 18 locales. Translated the theme labels that were still in English in ru, uk and tr, and the automatic theme label in pl. Removed 10 unused keys (`cmdQuickSave`, `presets`, `presetFree`, `resize`, `errorOnSaving`, `lockRatio`, `pTransform`, `pRotate`, `pHorizontal`, `pVertical`).
- v2.3.4: 159 keys. Added Google Lens setting labels, Google Lens disabled warning, inline data URL warning, and clearer privacy/footer wording for optional external actions.
- v2.3.4: 155 keys. Documentation updated after patch release. Locale override now also applies to background notifications, capture hints, and context menus.
- v2.3.4-b4: 154 keys (+39 vs v2.0). Added preset labels (19), size filter labels (11), tooltip hints (2), transform tools (7). Removed 3 dead keys. All strings translated in all 18 locales. FR/DE polish: `imagesFound` rewritten. PT: Poster→Cartaz, Cinema→Cinemagraph. Toast dark-mode fix. Converter copy button removed. Resize sidebar compacted. Rotate/flip tools added.
- v2.3.4-b3: 118 keys. Scanner improvements, no locale changes.
- v2.3.4: Initial 18-locale release.
