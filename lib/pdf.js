// ============================================================
// ImageToolkit – PDF writer
// A minimal PDF 1.4 file with one JPEG image per page, each page as wide as A4 and as tall as
// its image needs. No library: the JPEG bytes go into the file as they are (DCTDecode).
// ============================================================

(function (root) {
  'use strict';

  const A4_WIDTH = 595.28; // points
  const A4_RATIO = 841.89 / 595.28;

  // pages: [{ bytes: Uint8Array (a JPEG), width, height }] → Blob (application/pdf)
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

    push('%PDF-1.4\n');
    push(new Uint8Array([37, 226, 227, 207, 211, 10])); // binary marker line: "%âãÏÓ"
    // 1: catalog, 2: page tree, then for page i: 3+3i page, 4+3i content, 5+3i image.
    const kids = pages.map((_, i) => `${3 + 3 * i} 0 R`).join(' ');
    object(1, () => push('<< /Type /Catalog /Pages 2 0 R >>'));
    object(2, () => push(`<< /Type /Pages /Kids [${kids}] /Count ${pages.length} >>`));
    pages.forEach((page, i) => {
      const w = A4_WIDTH, h = +(A4_WIDTH * page.height / page.width).toFixed(2);
      object(3 + 3 * i, () => push(`<< /Type /Page /Parent 2 0 R /MediaBox [0 0 ${w} ${h}] /Resources << /XObject << /Im${i} ${5 + 3 * i} 0 R >> >> /Contents ${4 + 3 * i} 0 R >>`));
      const content = `q ${w} 0 0 ${h} 0 0 cm /Im${i} Do Q`;
      object(4 + 3 * i, () => push(`<< /Length ${content.length} >>\nstream\n${content}\nendstream`));
      object(5 + 3 * i, () => {
        push(`<< /Type /XObject /Subtype /Image /Width ${page.width} /Height ${page.height} /ColorSpace /DeviceRGB /BitsPerComponent 8 /Filter /DCTDecode /Length ${page.bytes.length} >>\nstream\n`);
        push(page.bytes);
        push('\nendstream');
      });
    });
    const xref = offset;
    const count = 3 + 3 * pages.length;
    push(`xref\n0 ${count}\n0000000000 65535 f \n`);
    for (let n = 1; n < count; n++) push(`${String(offsets[n]).padStart(10, '0')} 00000 n \n`);
    push(`trailer\n<< /Size ${count} /Root 1 0 R >>\nstartxref\n${xref}\n%%EOF\n`);
    return new Blob(chunks, { type: 'application/pdf' });
  }

  // Cuts images (Blobs, read in order) into pages of A4 proportions, so a long capture reads
  // like a document instead of one endless strip. At most `maxPages`.
  async function fromImages(images, { quality = 0.9, maxPages = 300 } = {}) {
    const pages = [];
    const canvas = document.createElement('canvas');
    const ctx = canvas.getContext('2d');
    try {
      for (const image of images) {
        const bitmap = await createImageBitmap(image);
        const pageHeight = Math.max(1, Math.round(bitmap.width * A4_RATIO));
        for (let y = 0; y < bitmap.height && pages.length < maxPages; y += pageHeight) {
          const h = Math.min(pageHeight, bitmap.height - y);
          canvas.width = bitmap.width;
          canvas.height = h;
          ctx.fillStyle = '#ffffff'; // JPEG has no transparency
          ctx.fillRect(0, 0, canvas.width, canvas.height);
          ctx.drawImage(bitmap, 0, y, bitmap.width, h, 0, 0, bitmap.width, h);
          const jpeg = await new Promise((resolve, reject) => canvas.toBlob((b) => (b ? resolve(b) : reject(new Error('PDF page failed'))), 'image/jpeg', quality));
          pages.push({ bytes: new Uint8Array(await jpeg.arrayBuffer()), width: bitmap.width, height: h });
        }
        bitmap.close();
      }
    } finally {
      canvas.width = canvas.height = 0;
    }
    return build(pages);
  }

  root.ITK = Object.assign(root.ITK || {}, { pdf: { build, fromImages } });
})(typeof globalThis !== 'undefined' ? globalThis : self);
