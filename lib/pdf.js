// ============================================================
// ImageToolkit – PDF writer
// A minimal PDF 1.4 file with one JPEG image per page and, optionally, the page's links as
// clickable areas. No library: the JPEG bytes go into the file as they are (DCTDecode).
// Paper: A4 or Letter (portrait or landscape), the capture as wide as the paper and carried
// over as many pages as it needs; or the whole image, each part on one tall page.
// ============================================================

(function (root) {
  'use strict';

  const PAPER = { a4: [595.28, 841.89], letter: [612, 792] }; // points
  // Most PDF readers refuse pages beyond 200 inches; a taller image goes on to the next page.
  const MAX_PAGE = 14400;
  const MAX_LINKS_PER_PAGE = 500;

  // Only web and mail links, printable ASCII (a URL as the browser serializes it), not too long.
  function linkTarget(url) {
    const s = String(url || '');
    if (s.length > 2000 || !/^(https?:|mailto:)/i.test(s) || /[^\x21-\x7e]/.test(s)) return '';
    return s;
  }
  const pdfString = (s) => `(${s.replace(/[\\()]/g, (c) => `\\${c}`)})`;
  const num = (n) => +n.toFixed(2);

  // pages: [{ bytes: Uint8Array (a JPEG), width, height (image pixels), pageWidth, pageHeight,
  // imageWidth, imageHeight (points; the image sits at the top left), links: [{ rect, url }] }]
  // → Blob (application/pdf). Without page sizes, a page is as wide as A4 and as tall as its image.
  function build(pages) {
    const encoder = new TextEncoder();
    const chunks = [];
    const offsets = [];
    let offset = 0;
    const push = (data) => {
      const bytes = typeof data === 'string' ? encoder.encode(data) : data;
      chunks.push(bytes);
      offset += bytes.length;
    };
    const object = (n, write) => {
      offsets[n] = offset;
      push(`${n} 0 obj\n`);
      write();
      push('\nendobj\n');
    };

    // 1: catalog, 2: page tree, then each page: page, content, image, then its links.
    let next = 3;
    const layout = pages.map((page) => {
      const iw = num(page.imageWidth ?? PAPER.a4[0]);
      const ih = num(page.imageHeight ?? PAPER.a4[0] * page.height / page.width);
      const ids = { page: next, content: next + 1, image: next + 2 };
      next += 3;
      const links = (page.links || []).filter((link) => linkTarget(link.url)).slice(0, MAX_LINKS_PER_PAGE)
        .map((link) => ({ ...link, id: next++ }));
      return { ...page, iw, ih, pw: num(page.pageWidth ?? iw), ph: num(page.pageHeight ?? ih), ids, links };
    });

    push('%PDF-1.4\n');
    push(new Uint8Array([37, 226, 227, 207, 211, 10])); // binary marker line: "%âãÏÓ"
    object(1, () => push('<< /Type /Catalog /Pages 2 0 R >>'));
    object(2, () => push(`<< /Type /Pages /Kids [${layout.map((p) => `${p.ids.page} 0 R`).join(' ')}] /Count ${layout.length} >>`));
    layout.forEach((page, i) => {
      const annots = page.links.length ? ` /Annots [${page.links.map((l) => `${l.id} 0 R`).join(' ')}]` : '';
      object(page.ids.page, () => push(`<< /Type /Page /Parent 2 0 R /MediaBox [0 0 ${page.pw} ${page.ph}] /Resources << /XObject << /Im${i} ${page.ids.image} 0 R >> >> /Contents ${page.ids.content} 0 R${annots} >>`));
      // White paper under the image (a short last page), the image at the top.
      const content = `1 g 0 0 ${page.pw} ${page.ph} re f q ${page.iw} 0 0 ${page.ih} 0 ${num(page.ph - page.ih)} cm /Im${i} Do Q`;
      object(page.ids.content, () => push(`<< /Length ${content.length} >>\nstream\n${content}\nendstream`));
      object(page.ids.image, () => {
        push(`<< /Type /XObject /Subtype /Image /Width ${page.width} /Height ${page.height} /ColorSpace /DeviceRGB /BitsPerComponent 8 /Filter /DCTDecode /Length ${page.bytes.length} >>\nstream\n`);
        push(page.bytes);
        push('\nendstream');
      });
      for (const link of page.links) {
        object(link.id, () => push(`<< /Type /Annot /Subtype /Link /Rect [${link.rect.map(num).join(' ')}] /Border [0 0 0] /A << /Type /Action /S /URI /URI ${pdfString(linkTarget(link.url))} >> >>`));
      }
    });
    const xref = offset;
    push(`xref\n0 ${next}\n0000000000 65535 f \n`);
    for (let n = 1; n < next; n++) push(`${String(offsets[n]).padStart(10, '0')} 00000 n \n`);
    push(`trailer\n<< /Size ${next} /Root 1 0 R >>\nstartxref\n${xref}\n%%EOF\n`);
    return new Blob(chunks, { type: 'application/pdf' });
  }

  // The page geometry for an image `width` pixels wide: points per pixel, the page size (no
  // height: as tall as the image) and how many image rows fit on one page.
  function geometry(width, { paper = 'a4', landscape = false, pixelRatio = 1 } = {}) {
    if (paper === 'image') {
      // The capture at its size on screen (96 CSS px = 72 pt), unless wider than a page may be.
      const scale = Math.min(0.75 / Math.max(0.1, pixelRatio || 1), MAX_PAGE / width);
      return { scale, pageWidth: width * scale, pageHeight: null, rows: Math.max(1, Math.floor(MAX_PAGE / scale)) };
    }
    let [w, h] = PAPER[paper] || PAPER.a4;
    if (landscape) [w, h] = [h, w];
    const scale = w / width;
    return { scale, pageWidth: w, pageHeight: h, rows: Math.max(1, Math.floor(h / scale)) };
  }

  // Cuts images (Blobs, read in order) into pages, so a long capture reads like a document.
  // links: [{ part, x, y, w, h, url }] in pixels of each image. At most `maxPages` pages.
  async function fromImages(images, { quality = 0.9, maxPages = 300, paper = 'a4', landscape = false, pixelRatio = 1, links = [] } = {}) {
    const pages = [];
    const canvas = document.createElement('canvas');
    const ctx = canvas.getContext('2d');
    try {
      for (let part = 0; part < images.length && pages.length < maxPages; part++) {
        const bitmap = await createImageBitmap(images[part]);
        const g = geometry(bitmap.width, { paper, landscape, pixelRatio });
        const own = links.filter((l) => l.part === part);
        for (let y = 0; y < bitmap.height && pages.length < maxPages; y += g.rows) {
          const h = Math.min(g.rows, bitmap.height - y);
          canvas.width = bitmap.width;
          canvas.height = h;
          ctx.fillStyle = '#ffffff'; // JPEG has no transparency
          ctx.fillRect(0, 0, canvas.width, canvas.height);
          ctx.drawImage(bitmap, 0, y, bitmap.width, h, 0, 0, bitmap.width, h);
          const jpeg = await new Promise((resolve, reject) => canvas.toBlob((b) => (b ? resolve(b) : reject(new Error('PDF page failed'))), 'image/jpeg', quality));
          const imageHeight = h * g.scale;
          const pageHeight = g.pageHeight ?? imageHeight;
          // A link cut by the page break is clickable on both pages.
          const pageLinks = [];
          for (const l of own) {
            const top = Math.max(l.y, y), bottom = Math.min(l.y + l.h, y + h);
            const left = Math.max(0, l.x), right = Math.min(bitmap.width, l.x + l.w);
            if (bottom - top < 1 || right - left < 1) continue;
            pageLinks.push({
              url: l.url,
              rect: [left * g.scale, pageHeight - (bottom - y) * g.scale, right * g.scale, pageHeight - (top - y) * g.scale],
            });
          }
          pages.push({
            bytes: new Uint8Array(await jpeg.arrayBuffer()), width: bitmap.width, height: h,
            pageWidth: g.pageWidth, pageHeight, imageWidth: g.pageWidth, imageHeight, links: pageLinks,
          });
        }
        bitmap.close();
      }
    } finally {
      canvas.width = canvas.height = 0;
    }
    return build(pages);
  }

  root.ITK = Object.assign(root.ITK || {}, { pdf: { build, fromImages, geometry, linkTarget } });
})(typeof globalThis !== 'undefined' ? globalThis : self);
