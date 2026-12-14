import { state, triggerBinaryDownload } from './state.js';
import { dbPut, dbGet, dbDelete } from './db.js';
import { markBackupDirty, openConfirmModal, showToast } from './ui.js';
import { autoSyncDirectoryIfConnected } from './backup.js';

let getCurrentPageContextFn = null;
let isStylusActive = false;

const CIRCLED_STRINGS = {
  '①': '1',
  '②': '2',
  '③': '3',
  '④': '4',
  '⑤': '5',
  '⑥': '6'
};

export function syncDrawCanvasTouchPolicy() {
  const drawCanvas = document.getElementById('draw-canvas');
  if (!state.drawMode) {
    drawCanvas.style.pointerEvents = 'none';
    drawCanvas.style.touchAction = 'auto';
  } else if (state.pencilOnly) {
    drawCanvas.style.pointerEvents = 'auto';
    drawCanvas.style.touchAction = 'pan-x pan-y';
  } else {
    drawCanvas.style.pointerEvents = 'auto';
    drawCanvas.style.touchAction = 'none';
  }
}

export function hideSelectionFloatingBar() {
  document.getElementById('selection-floating-bar').style.display = 'none';
}

export function showSelectionFloatingBar(bounds, item) {
  const selectionFloatingBar = document.getElementById('selection-floating-bar');
  const isStamp = !!(item && item.type === 'stamp');
  document.getElementById('btn-sel-smaller').style.display = isStamp ? 'inline-flex' : 'none';
  document.getElementById('btn-sel-larger').style.display = isStamp ? 'inline-flex' : 'none';

  const currentColor = ((item && item.color) || '#0A0A0A').toUpperCase();
  document.querySelectorAll('.sel-ink-btn').forEach((btn) => {
    const isMatch = (btn.dataset.selInk || '').toUpperCase() === currentColor;
    btn.style.outline = isMatch ? '2px solid var(--text-primary)' : 'none';
    btn.style.outlineOffset = '1.5px';
  });

  selectionFloatingBar.style.display = 'flex';
  selectionFloatingBar.style.left = `${Math.min(isStamp ? 40 : 54, Math.max(2, bounds.minX * 100))}%`;
  const topPct = bounds.minY > 0.12 ? (bounds.minY - 0.075) * 100 : (bounds.maxY + 0.02) * 100;
  selectionFloatingBar.style.top = `${Math.min(88, Math.max(2, topPct))}%`;
}

function getNormalizedPoint(e) {
  const drawCanvas = document.getElementById('draw-canvas');
  const rect = drawCanvas.getBoundingClientRect();
  return {
    x: Math.min(1, Math.max(0, (e.clientX - rect.left) / rect.width)),
    y: Math.min(1, Math.max(0, (e.clientY - rect.top) / rect.height))
  };
}

function getItemBounds(item) {
  if (item.type === 'stamp') {
    const sz = (item.fontSize || 16) / 16;
    const hw = Math.min(0.08, 0.022 * sz);
    const hh = Math.min(0.06, 0.017 * sz);
    return {
      minX: Math.max(0, item.x - hw),
      maxX: Math.min(1, item.x + hw),
      minY: Math.max(0, item.y - hh),
      maxY: Math.min(1, item.y + hh)
    };
  }
  let minX = 1, minY = 1, maxX = 0, maxY = 0;
  for (const pt of item.points || []) {
    if (pt.x < minX) minX = pt.x;
    if (pt.y < minY) minY = pt.y;
    if (pt.x > maxX) maxX = pt.x;
    if (pt.y > maxY) maxY = pt.y;
  }
  const pad = 0.015;
  return {
    minX: Math.max(0, minX - pad),
    minY: Math.max(0, minY - pad),
    maxX: Math.min(1, maxX + pad),
    maxY: Math.min(1, maxY + pad)
  };
}

function hitTestStroke(pt) {
  for (let i = state.strokes.length - 1; i >= 0; i--) {
    const b = getItemBounds(state.strokes[i]);
    if (pt.x >= b.minX && pt.x <= b.maxX && pt.y >= b.minY && pt.y <= b.maxY) return i;
  }
  return -1;
}

export function redrawAnnotations() {
  const drawCanvas = document.getElementById('draw-canvas');
  const drawCtx = drawCanvas.getContext('2d');
  const w = drawCanvas.width;
  const h = drawCanvas.height;
  const scaleFactor = w / 800;

  drawCtx.clearRect(0, 0, w, h);

  state.strokes.forEach((item, idx) => {
    drawCtx.save();
    if (item.type === 'stamp') {
      const basePx = item.fontSize || 16;
      const sz = Math.max(10, Math.round(basePx * scaleFactor));
      const cx = item.x * w;
      const cy = item.y * h;
      const stringDigit = CIRCLED_STRINGS[item.text];

      if (stringDigit) {
        const r = sz * 0.52;
        drawCtx.strokeStyle = item.color || '#0A0A0A';
        drawCtx.lineWidth = Math.max(1.2, sz * 0.09);
        drawCtx.beginPath();
        drawCtx.arc(cx, cy, r, 0, Math.PI * 2);
        drawCtx.stroke();

        drawCtx.font = `bold ${Math.max(8, Math.round(sz * 0.72))}px Inter, sans-serif`;
        drawCtx.fillStyle = item.color || '#0A0A0A';
        drawCtx.textAlign = 'center';
        drawCtx.textBaseline = 'middle';
        drawCtx.fillText(stringDigit, cx, cy + 0.5);
      } else {
        drawCtx.font = `bold ${sz}px Georgia, serif`;
        drawCtx.fillStyle = item.color || '#0A0A0A';
        drawCtx.textAlign = 'center';
        drawCtx.textBaseline = 'middle';
        drawCtx.fillText(item.text, cx, cy);
      }
    } else {
      const pts = item.points || [];
      if (pts.length > 0) {
        drawCtx.beginPath();
        drawCtx.lineCap = 'round';
        drawCtx.lineJoin = 'round';
        drawCtx.strokeStyle = item.color || '#0A0A0A';
        drawCtx.globalAlpha = item.type === 'highlighter' ? 0.28 : 1.0;
        drawCtx.lineWidth = Math.max(1.5, (item.size || 2) * scaleFactor);
        drawCtx.moveTo(pts[0].x * w, pts[0].y * h);
        if (pts.length === 1) {
          drawCtx.lineTo(pts[0].x * w + 0.5, pts[0].y * h + 0.5);
        } else {
          for (let i = 1; i < pts.length; i++) drawCtx.lineTo(pts[i].x * w, pts[i].y * h);
        }
        drawCtx.stroke();
      }
    }

    if (idx === state.selectedIndex) {
      const b = getItemBounds(item);
      drawCtx.globalAlpha = 1;
      drawCtx.strokeStyle = '#0A0A0A';
      drawCtx.lineWidth = Math.max(1.5, 1.5 * scaleFactor);
      drawCtx.setLineDash([6 * scaleFactor, 4 * scaleFactor]);
      drawCtx.strokeRect(b.minX * w, b.minY * h, (b.maxX - b.minX) * w, (b.maxY - b.minY) * h);
    }
    drawCtx.restore();
  });
}

export async function saveCurrentPageAnnotations() {
  const ctx = getCurrentPageContextFn ? getCurrentPageContextFn() : null;
  if (!ctx) return;

  const annKey = `${ctx.score.id}_p${ctx.realPage}`;
  if (!state.strokes.length) {
    await dbDelete('annotations', annKey);
  } else {
    await dbPut('annotations', {
      key: annKey,
      scoreId: ctx.score.id,
      page: ctx.realPage,
      strokes: state.strokes,
      updatedAt: Date.now()
    });
  }
  markBackupDirty(true);
  await autoSyncDirectoryIfConnected();
}

export function initAnnotations({ getCurrentPageContext }) {
  getCurrentPageContextFn = getCurrentPageContext;

  const drawCanvas = document.getElementById('draw-canvas');
  const annotationPalette = document.getElementById('annotation-palette');
  const btnReaderDraw = document.getElementById('btn-reader-draw');
  const btnPencilOnly = document.getElementById('btn-pencil-only');

  function hasStylusTouch(e) {
    if (isStylusActive) return true;
    for (const list of [e.touches, e.changedTouches]) {
      if (!list) continue;
      for (let i = 0; i < list.length; i++) {
        if (list[i].touchType === 'stylus') return true;
      }
    }
    return false;
  }

  window.addEventListener('pointerdown', (e) => {
    if (e.pointerType === 'pen') {
      isStylusActive = true;
      if (state.drawMode) drawCanvas.style.touchAction = 'none';
    }
  }, true);

  function resetStylusState(e) {
    if (!e || e.pointerType === 'pen' || !hasStylusTouch(e)) {
      isStylusActive = false;
      syncDrawCanvasTouchPolicy();
    }
  }
  window.addEventListener('pointerup', resetStylusState, true);
  window.addEventListener('pointercancel', resetStylusState, true);

  function onDrawCanvasTouch(e) {
    if (!state.drawMode) return;
    if (!state.pencilOnly) {
      e.preventDefault();
      e.stopPropagation();
      return;
    }
    if (hasStylusTouch(e)) {
      isStylusActive = true;
      drawCanvas.style.touchAction = 'none';
      e.preventDefault();
      e.stopPropagation();
    }
  }
  drawCanvas.addEventListener('touchstart', onDrawCanvasTouch, { passive: false });
  drawCanvas.addEventListener('touchmove', onDrawCanvasTouch, { passive: false });
  drawCanvas.addEventListener('touchend', resetStylusState, { passive: true });
  drawCanvas.addEventListener('touchcancel', resetStylusState, { passive: true });

  btnReaderDraw.addEventListener('click', () => {
    state.drawMode = !state.drawMode;
    annotationPalette.style.display = state.drawMode ? 'flex' : 'none';
    btnReaderDraw.classList.toggle('mono-btn-solid', state.drawMode);
    btnReaderDraw.classList.toggle('mono-btn', !state.drawMode);
    syncDrawCanvasTouchPolicy();
    if (!state.drawMode) {
      state.selectedIndex = -1;
      hideSelectionFloatingBar();
      redrawAnnotations();
    }
  });

  btnPencilOnly.addEventListener('click', () => {
    state.pencilOnly = !state.pencilOnly;
    btnPencilOnly.classList.toggle('mono-btn-solid', state.pencilOnly);
    btnPencilOnly.classList.toggle('mono-btn', !state.pencilOnly);
    document.getElementById('label-pencil-only').textContent = state.pencilOnly ? 'Pencil Only' : 'Pencil + Touch';
    syncDrawCanvasTouchPolicy();
    showToast(state.pencilOnly ? 'Apple Pencil only writes • Fingers scroll and zoom' : 'Drawing enabled with finger as well');
  });

  function updateToolButtonsUI() {
    document.querySelectorAll('.tool-btn').forEach((btn) => {
      const active = !state.activeStamp && btn.dataset.tool === state.tool;
      btn.classList.toggle('mono-btn-solid', active);
      btn.classList.toggle('mono-btn', !active);
    });
    document.querySelectorAll('.stamp-btn').forEach((btn) => {
      const active = state.activeStamp === btn.dataset.stamp;
      btn.classList.toggle('mono-btn-solid', active);
      btn.classList.toggle('mono-btn', !active);
    });
  }

  document.querySelectorAll('.tool-btn').forEach((btn) => {
    btn.addEventListener('click', () => {
      state.activeStamp = null;
      state.tool = btn.dataset.tool;
      if (state.tool !== 'select') {
        state.selectedIndex = -1;
        hideSelectionFloatingBar();
        redrawAnnotations();
      }
      updateToolButtonsUI();
    });
  });

  document.querySelectorAll('.size-btn').forEach((btn) => {
    btn.addEventListener('click', () => {
      state.strokeSize = parseInt(btn.dataset.size, 10) || 2;
      document.querySelectorAll('.size-btn').forEach((b) => {
        b.classList.toggle('mono-btn-solid', b === btn);
        b.classList.toggle('mono-btn', b !== btn);
      });
    });
  });

  async function applyColorToSelection(color) {
    if (state.selectedIndex < 0 || !state.strokes[state.selectedIndex]) return;
    const item = state.strokes[state.selectedIndex];
    item.color = color;
    showSelectionFloatingBar(getItemBounds(item), item);
    redrawAnnotations();
    await saveCurrentPageAnnotations();
  }

  document.querySelectorAll('.sel-ink-btn').forEach((btn) => {
    btn.addEventListener('click', () => applyColorToSelection(btn.dataset.selInk));
  });

  document.querySelectorAll('.ink-btn').forEach((btn) => {
    btn.addEventListener('click', async () => {
      state.strokeColor = btn.dataset.ink;
      document.querySelectorAll('.ink-btn').forEach((b) => {
        b.style.outline = b === btn ? '2px solid var(--text-primary)' : 'none';
        b.style.outlineOffset = '2px';
      });
      await applyColorToSelection(btn.dataset.ink);
    });
  });

  document.querySelectorAll('.stamp-btn').forEach((btn) => {
    btn.addEventListener('click', () => {
      state.activeStamp = state.activeStamp === btn.dataset.stamp ? null : btn.dataset.stamp;
      state.selectedIndex = -1;
      hideSelectionFloatingBar();
      redrawAnnotations();
      updateToolButtonsUI();
    });
  });

  drawCanvas.addEventListener('pointerdown', (e) => {
    if (!state.drawMode) return;
    if (state.pencilOnly && e.pointerType === 'touch') return;
    e.preventDefault();
    drawCanvas.setPointerCapture(e.pointerId);
    const pt = getNormalizedPoint(e);

    if (state.activeStamp) {
      state.strokes.push({
        type: 'stamp',
        text: state.activeStamp,
        x: pt.x,
        y: pt.y,
        color: state.strokeColor,
        fontSize: state.stampSize
      });
      state.redoStack = [];
      state.selectedIndex = state.strokes.length - 1;
      state.isDraggingSelection = true;
      state.dragLastNorm = pt;
      state.dragMoved = false;
      redrawAnnotations();
      return;
    }

    if (state.tool === 'select') {
      const hit = hitTestStroke(pt);
      state.selectedIndex = hit;
      if (hit >= 0) {
        state.isDraggingSelection = true;
        state.dragLastNorm = pt;
        state.dragMoved = false;
        showSelectionFloatingBar(getItemBounds(state.strokes[hit]), state.strokes[hit]);
      } else {
        hideSelectionFloatingBar();
      }
      redrawAnnotations();
      return;
    }

    if (state.tool === 'eraser') {
      const hit = hitTestStroke(pt);
      if (hit >= 0) {
        state.strokes.splice(hit, 1);
        state.redoStack = [];
        redrawAnnotations();
        saveCurrentPageAnnotations();
      }
      state.isDrawing = true;
      return;
    }

    state.isDrawing = true;
    state.currentStroke = {
      type: state.tool,
      color: state.strokeColor,
      size: state.tool === 'highlighter' ? state.strokeSize * 5 : state.strokeSize,
      points: [pt]
    };
    state.strokes.push(state.currentStroke);
    state.redoStack = [];
    redrawAnnotations();
  });

  drawCanvas.addEventListener('pointermove', (e) => {
    if (!state.drawMode) return;
    if (state.pencilOnly && e.pointerType === 'touch') return;
    const pt = getNormalizedPoint(e);

    if (state.isDraggingSelection && state.selectedIndex >= 0 && state.dragLastNorm) {
      e.preventDefault();
      const dx = pt.x - state.dragLastNorm.x;
      const dy = pt.y - state.dragLastNorm.y;
      state.dragLastNorm = pt;
      state.dragMoved = true;

      const item = state.strokes[state.selectedIndex];
      if (item.type === 'stamp') {
        item.x = Math.min(0.98, Math.max(0.02, item.x + dx));
        item.y = Math.min(0.98, Math.max(0.02, item.y + dy));
      } else {
        for (const p of item.points || []) {
          p.x = Math.min(0.99, Math.max(0.01, p.x + dx));
          p.y = Math.min(0.99, Math.max(0.01, p.y + dy));
        }
      }
      if (!state.activeStamp) showSelectionFloatingBar(getItemBounds(item), item);
      redrawAnnotations();
      return;
    }

    if (!state.isDrawing) return;
    e.preventDefault();

    if (state.tool === 'eraser') {
      const hit = hitTestStroke(pt);
      if (hit >= 0) {
        state.strokes.splice(hit, 1);
        redrawAnnotations();
      }
      return;
    }

    if (state.currentStroke) {
      state.currentStroke.points.push(pt);
      redrawAnnotations();
    }
  });

  async function finishPointerAction() {
    if (state.isDraggingSelection) {
      state.isDraggingSelection = false;
      state.dragLastNorm = null;
      if (state.activeStamp) {
        state.selectedIndex = -1;
        redrawAnnotations();
      }
      await saveCurrentPageAnnotations();
      return;
    }
    if (state.isDrawing) {
      state.isDrawing = false;
      state.currentStroke = null;
      await saveCurrentPageAnnotations();
    }
  }
  drawCanvas.addEventListener('pointerup', finishPointerAction);
  drawCanvas.addEventListener('pointercancel', finishPointerAction);

  async function resizeSelectedStamp(delta) {
    if (state.selectedIndex < 0) return;
    const item = state.strokes[state.selectedIndex];
    if (!item || item.type !== 'stamp') return;
    const next = Math.max(8, Math.min(44, (item.fontSize || 16) + delta));
    item.fontSize = next;
    state.stampSize = next;
    showSelectionFloatingBar(getItemBounds(item), item);
    redrawAnnotations();
    await saveCurrentPageAnnotations();
  }
  document.getElementById('btn-sel-smaller').addEventListener('click', () => resizeSelectedStamp(-2));
  document.getElementById('btn-sel-larger').addEventListener('click', () => resizeSelectedStamp(2));

  document.getElementById('btn-sel-duplicate').addEventListener('click', async () => {
    if (state.selectedIndex < 0 || !state.strokes[state.selectedIndex]) return;
    const copy = JSON.parse(JSON.stringify(state.strokes[state.selectedIndex]));
    if (copy.type === 'stamp') {
      copy.x = Math.min(0.95, copy.x + 0.03);
      copy.y = Math.min(0.95, copy.y + 0.03);
    } else {
      for (const p of copy.points || []) {
        p.x = Math.min(0.98, p.x + 0.03);
        p.y = Math.min(0.98, p.y + 0.03);
      }
    }
    state.strokes.push(copy);
    state.selectedIndex = state.strokes.length - 1;
    showSelectionFloatingBar(getItemBounds(copy), copy);
    redrawAnnotations();
    await saveCurrentPageAnnotations();
  });

  document.getElementById('btn-sel-delete').addEventListener('click', async () => {
    if (state.selectedIndex < 0) return;
    state.strokes.splice(state.selectedIndex, 1);
    state.selectedIndex = -1;
    hideSelectionFloatingBar();
    redrawAnnotations();
    await saveCurrentPageAnnotations();
  });

  document.getElementById('btn-undo').addEventListener('click', async () => {
    if (!state.strokes.length) return;
    state.redoStack.push(state.strokes.pop());
    state.selectedIndex = -1;
    hideSelectionFloatingBar();
    redrawAnnotations();
    await saveCurrentPageAnnotations();
  });

  document.getElementById('btn-clear-page').addEventListener('click', () => {
    if (!state.strokes.length) return;
    openConfirmModal(
      'Clear Page Annotations',
      'Delete all annotations and stamps on this page?',
      async () => {
        state.strokes = [];
        state.redoStack = [];
        state.selectedIndex = -1;
        hideSelectionFloatingBar();
        redrawAnnotations();
        await saveCurrentPageAnnotations();
        showToast('Page annotations cleared');
      }
    );
  });

  document.getElementById('btn-reader-export-pdf').addEventListener('click', async () => {
    const ctx = getCurrentPageContextFn ? getCurrentPageContextFn() : null;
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
              copiedPage.drawText(item.text, {
                x: cx - sz * 0.3,
                y: cy - sz * 0.3,
                size: sz,
                font: stampFont,
                color: col
              });
            }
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
