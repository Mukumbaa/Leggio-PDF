import { state, triggerBinaryDownload } from '../state.js';
import { dbGet } from '../db.js';
import { showToast } from '../ui.js';
import { CIRCLED_STRINGS, toWinAnsiSafe } from './geometry.js';

export function initPdfExport({ getCurrentPageContext }) {
  const btnExport = document.getElementById('btn-reader-export-pdf');
  if (!btnExport) return;

  btnExport.addEventListener('click', async () => {
    const ctx = getCurrentPageContext ? getCurrentPageContext('left') : null;
    if (!ctx) return;
    if (!window.PDFLib) {
      showToast('PDF export library unavailable offline');
      return;
    }
    showToast('Generating annotated PDF...');
    try {
      const { PDFDocument, StandardFonts, rgb } = window.PDFLib;
      const outDoc = await PDFDocument.create();
      const stampFont = await outDoc.embedFont(StandardFonts.TimesRomanBold);
      const noteFont = await outDoc.embedFont(StandardFonts.HelveticaBold);
      const pagesPlan = ctx.isSetlist
        ? state.virtualPages.map((vp) => ({ score: vp.score, realPage: vp.realPage }))
        : Array.from({ length: state.totalPages }, (_, i) => ({ score: ctx.score, realPage: i + 1 }));

      const loadedSrcDocs = new Map();
      for (const entry of pagesPlan) {
        let srcDoc = loadedSrcDocs.get(entry.score.id);
        if (!srcDoc) {
          srcDoc = await PDFDocument.load(entry.score.data.slice(0));
          loadedSrcDocs.set(entry.score.id, srcDoc);
        }
        const [copiedPage] = await outDoc.copyPages(srcDoc, [entry.realPage - 1]);
        outDoc.addPage(copiedPage);

        const ann = await dbGet('annotations', `${entry.score.id}_p${entry.realPage}`);
        const strokes = ann && Array.isArray(ann.strokes) ? ann.strokes : [];
        if (!strokes.length) continue;

        const { width, height } = copiedPage.getSize();
        for (const item of strokes) {
          if (item.type === 'jump') continue;

          const hex = (item.color || '#0A0A0A').replace('#', '');
          const col = rgb(
            parseInt(hex.substring(0, 2), 16) / 255 || 0,
            parseInt(hex.substring(2, 4), 16) / 255 || 0,
            parseInt(hex.substring(4, 6), 16) / 255 || 0
          );
          if (item.type === 'stamp') {
            const sz = (item.fontSize || 16) * (width / 800);
            const cx = item.x * width;
            const cy = height - item.y * height;
            const stringDigit = CIRCLED_STRINGS[item.text];

            if (stringDigit) {
              const r = sz * 0.52;
              copiedPage.drawCircle({
                x: cx,
                y: cy,
                size: r,
                borderColor: col,
                borderWidth: Math.max(0.8, sz * 0.08)
              });
              const innerSz = sz * 0.72;
              const textW = stampFont.widthOfTextAtSize(stringDigit, innerSz);
              copiedPage.drawText(stringDigit, {
                x: cx - textW / 2,
                y: cy - innerSz * 0.35,
                size: innerSz,
                font: stampFont,
                color: col
              });
            } else {
              copiedPage.drawText(toWinAnsiSafe(item.text), {
                x: cx - sz * 0.3,
                y: cy - sz * 0.3,
                size: sz,
                font: stampFont,
                color: col
              });
            }
          } else if (item.type === 'text') {
            const sz = (item.fontSize || 15) * (width / 800);
            const safeTxt = toWinAnsiSafe(item.text);
            if (!safeTxt) continue;
            const textW = noteFont.widthOfTextAtSize(safeTxt, sz);
            const cx = item.x * width;
            const cy = height - item.y * height;
            copiedPage.drawText(safeTxt, {
              x: cx - textW / 2,
              y: cy - sz * 0.35,
              size: sz,
              font: noteFont,
              color: col
            });
          } else {
            const pts = item.points || [];
            const thickness = (item.size || 2) * (width / 800);
            const opacity = item.type === 'highlighter' ? 0.28 : 1.0;
            for (let i = 1; i < pts.length; i++) {
              copiedPage.drawLine({
                start: { x: pts[i - 1].x * width, y: height - pts[i - 1].y * height },
                end: { x: pts[i].x * width, y: height - pts[i].y * height },
                thickness,
                color: col,
                opacity
              });
            }
          }
        }
      }

      const baseName = ctx.isSetlist ? ctx.setlist.name : ctx.score.title;
      const fileName = `${baseName.replace(/[^\w\s-]/g, '').trim() || 'score'}-annotated.pdf`;
      triggerBinaryDownload(new Blob([await outDoc.save()], { type: 'application/pdf' }), fileName);
      showToast(`Exported "${fileName}"`);
    } catch (err) {
      console.error('PDF export error:', err);
      showToast('Error creating PDF');
    }
  });
}