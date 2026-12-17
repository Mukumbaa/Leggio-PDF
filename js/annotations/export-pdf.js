import { state, triggerBinaryDownload } from '../state.js';
import { dbGet } from '../db.js';
import { showToast } from '../ui.js';
import { CIRCLED_STRINGS, getBarreMinLength, toWinAnsiSafe } from './geometry.js';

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
        const scale = width / 800;

        for (const item of strokes) {
          if (item.type === 'jump') continue;

          const hex = (item.color || '#0A0A0A').replace('#', '');
          const col = rgb(
            parseInt(hex.substring(0, 2), 16) / 255 || 0,
            parseInt(hex.substring(2, 4), 16) / 255 || 0,
            parseInt(hex.substring(4, 6), 16) / 255 || 0
          );
          if (item.type === 'stamp') {
            const sz = (item.fontSize || 16) * scale;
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
          } else if (item.type === 'barre') {
            const sz = (item.fontSize || 16) * scale;
            const safeTxt = toWinAnsiSafe(item.text || 'CI');
            if (!safeTxt) continue;
            const cx = item.x * width;
            const cy = height - item.y * height;
            const textW = stampFont.widthOfTextAtSize(safeTxt, sz);

            copiedPage.drawText(safeTxt, {
              x: cx - textW / 2,
              y: cy - sz * 0.32,
              size: sz,
              font: stampFont,
              color: col
            });

            if (item.hasLine) {
              const lineStartX = cx + textW / 2 + 4 * scale;
              const minLen = getBarreMinLength(item);
              const span = Math.max(minLen, item.length || 0.12);
              const endX = Math.max(lineStartX + 6 * scale, Math.min(0.99, item.x + span) * width);
              const lineY = cy + sz * 0.15;
              const hookH = Math.max(4 * scale, sz * 0.52);
              const thickness = Math.max(1.0, (item.size || 2) * 0.85 * scale);

              copiedPage.drawLine({
                start: { x: lineStartX, y: lineY },
                end: { x: endX, y: lineY },
                thickness,
                color: col
              });
              copiedPage.drawLine({
                start: { x: endX, y: lineY },
                end: { x: endX, y: lineY - hookH },
                thickness,
                color: col
              });
            }
          } else if (item.type === 'text') {
            const sz = (item.fontSize || 15) * scale;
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
            const thickness = (item.size || 2) * scale;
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
