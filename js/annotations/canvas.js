import { FULL_PAGE_CROP, getActiveCropForPage, state, toVisibleCropPoint } from '../state.js';
import { dbPut } from '../db.js';
import { markBackupDirty } from '../ui.js';
import { autoSyncDirectoryIfConnected } from '../backup.js';
import {
  CIRCLED_STRINGS,
  formatJumpBadgeText,
  getBarreMinLength,
  getCurrentHalfSplitRatio,
  getItemBounds,
  getJumpPinKey,
  getJumpPinStatus,
  getSelectionHandles,
  getStrokesForPane,
  isHalfSplitActive
} from './geometry.js';
import { areJumpPinsInteractive, syncJumpPinHitButtonsForPane } from './jump-pins.js';

let getCurrentPageContextFn = null;

export function setPageContextProvider(fn) {
  getCurrentPageContextFn = fn;
}

export function syncDrawCanvasTouchPolicy() {
  const canvases = [
    document.getElementById('draw-canvas'),
    document.getElementById('draw-canvas-right')
  ];
  canvases.forEach((drawCanvas) => {
    if (!drawCanvas) return;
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
  });
}

export function hideSelectionFloatingBar() {
  document.getElementById('selection-floating-bar').style.display = 'none';
}

export function showSelectionFloatingBar(bounds, item, pane = 'left') {
  const selectionFloatingBar = document.getElementById('selection-floating-bar');
  const isScalableText = !!(
    item &&
    (item.type === 'stamp' || item.type === 'text' || item.type === 'barre')
  );
  const isLine = !!(item && item.type === 'line');
  const isHairpin = !!(item && (item.type === 'cresc' || item.type === 'dim'));
  const isBarreLine = !!(item && item.type === 'barre' && item.hasLine);
  const isEditable = !!(
    item &&
    (item.type === 'jump' || item.type === 'barre' || item.type === 'text')
  );

  document.getElementById('btn-sel-smaller').style.display = isScalableText ? 'inline-flex' : 'none';
  document.getElementById('btn-sel-larger').style.display = isScalableText ? 'inline-flex' : 'none';
  document.getElementById('btn-sel-shorter').style.display =
    isLine || isHairpin || isBarreLine ? 'inline-flex' : 'none';
  document.getElementById('btn-sel-longer').style.display =
    isLine || isHairpin || isBarreLine ? 'inline-flex' : 'none';
  document.getElementById('btn-sel-narrower').style.display = isHairpin ? 'inline-flex' : 'none';
  document.getElementById('btn-sel-wider').style.display = isHairpin ? 'inline-flex' : 'none';
  const editBtn = document.getElementById('btn-sel-edit');
  if (editBtn) editBtn.style.display = isEditable ? 'inline-flex' : 'none';

  const currentColor = ((item && item.color) || '#0A0A0A').toUpperCase();
  document.querySelectorAll('.sel-ink-btn').forEach((btn) => {
    const isMatch = (btn.dataset.selInk || '').toUpperCase() === currentColor;
    btn.style.outline = isMatch ? '2px solid var(--text-primary)' : 'none';
    btn.style.outlineOffset = '1.5px';
  });

  const ctx = getCurrentPageContextFn ? getCurrentPageContextFn(pane) : null;
  const crop = ctx?.score ? getActiveCropForPage(ctx.score, ctx.realPage) : FULL_PAGE_CROP;
  const visTL = toVisibleCropPoint({ x: bounds.minX, y: bounds.minY }, crop);
  const visBR = toVisibleCropPoint({ x: bounds.maxX, y: bounds.maxY }, crop);
  let visMinX = Math.min(1, Math.max(0, visTL.x));
  let visMinY = Math.min(1, Math.max(0, visTL.y));
  let visMaxY = Math.min(1, Math.max(0, visBR.y));

  if (pane === 'next-half' && isHalfSplitActive() && state.halfSplitTopBox && !state.halfSplitTopBox.isDefault) {
    const b = state.halfSplitTopBox;
    visMinX = Math.min(1, Math.max(0, b.xRatio + visMinX * b.wRatio));
    visMinY = Math.min(1, Math.max(0, visMinY * b.hRatio));
    visMaxY = Math.min(1, Math.max(0, visMaxY * b.hRatio));
  }

  const isSpread = !!state.twoPageMode && document.getElementById('sheet-pane-right')?.style.display !== 'none';
  let normMinX = visMinX;
  if (isSpread) {
    normMinX = pane === 'right' ? 0.5 + visMinX * 0.5 : visMinX * 0.5;
  }

  selectionFloatingBar.style.display = 'flex';
  const maxLeft = isHairpin || isBarreLine ? 32 : isScalableText || isLine ? 42 : 56;
  selectionFloatingBar.style.left = `${Math.min(maxLeft, Math.max(2, normMinX * 100))}%`;
  const topPct = visMinY > 0.12 ? (visMinY - 0.075) * 100 : (visMaxY + 0.025) * 100;
  selectionFloatingBar.style.top = `${Math.min(88, Math.max(2, topPct))}%`;
}

function drawRoundedPill(ctx, x, y, w, h, r) {
  const radius = Math.min(r, w / 2, h / 2);
  ctx.beginPath();
  ctx.moveTo(x + radius, y);
  ctx.lineTo(x + w - radius, y);
  ctx.quadraticCurveTo(x + w, y, x + w, y + radius);
  ctx.lineTo(x + w, y + h - radius);
  ctx.quadraticCurveTo(x + w, y + h, x + w - radius, y + h);
  ctx.lineTo(x + radius, y + h);
  ctx.quadraticCurveTo(x, y + h, x, y + h - radius);
  ctx.lineTo(x, y + radius);
  ctx.quadraticCurveTo(x, y, x + radius, y);
  ctx.closePath();
}

function drawStrokesListOnContext(drawCtx, w, h, strokesArr, selectedIdx, jumpInteractive, pageCtx = null) {
  const crop = pageCtx?.score
    ? getActiveCropForPage(pageCtx.score, pageCtx.realPage)
    : FULL_PAGE_CROP;
  const cw = Math.max(0.05, crop.right - crop.left);
  const scaleFactor = w / (800 * cw);

  strokesArr.forEach((item, idx) => {
    if (item.type === 'jump' && jumpInteractive) return;

    const pinKey =
      item.type === 'jump' && pageCtx?.score
        ? getJumpPinKey(pageCtx.score.id, pageCtx.realPage, item)
        : null;

    drawCtx.save();
    if (item.type === 'stamp') {
      const basePx = item.fontSize || 16;
      const sz = Math.max(10, Math.round(basePx * scaleFactor));
      const vis = toVisibleCropPoint({ x: item.x, y: item.y }, crop);
      const cx = vis.x * w;
      const cy = vis.y * h;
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
    } else if (item.type === 'barre') {
      const basePx = item.fontSize || 16;
      const sz = Math.max(10, Math.round(basePx * scaleFactor));
      const vis = toVisibleCropPoint({ x: item.x, y: item.y }, crop);
      const cx = vis.x * w;
      const cy = vis.y * h;
      const labelText = String(item.text || 'CI');
      const accent = item.color || '#0A0A0A';

      drawCtx.font = `bold ${sz}px Georgia, serif`;
      drawCtx.fillStyle = accent;
      drawCtx.textAlign = 'center';
      drawCtx.textBaseline = 'middle';
      drawCtx.fillText(labelText, cx, cy);

      if (item.hasLine) {
        const textW = drawCtx.measureText(labelText).width;
        const lineStartX = cx + textW / 2 + 4 * scaleFactor;
        const minLen = getBarreMinLength(item);
        const span = Math.max(minLen, item.length || 0.12);
        const visEnd = toVisibleCropPoint({ x: Math.min(0.99, item.x + span), y: item.y }, crop);
        const endX = Math.max(lineStartX + 6 * scaleFactor, visEnd.x * w);
        const lineY = cy - sz * 0.15;
        const hookH = Math.max(5, sz * 0.52);

        drawCtx.beginPath();
        drawCtx.lineCap = 'round';
        drawCtx.lineJoin = 'round';
        drawCtx.strokeStyle = accent;
        drawCtx.lineWidth = Math.max(1.3, (item.size || 2) * 0.85 * scaleFactor);
        drawCtx.moveTo(lineStartX, lineY);
        drawCtx.lineTo(endX, lineY);
        drawCtx.lineTo(endX, lineY + hookH);
        drawCtx.stroke();
      }
    } else if (item.type === 'text') {
      const basePx = item.fontSize || 15;
      const sz = Math.max(10, Math.round(basePx * scaleFactor));
      const vis = toVisibleCropPoint({ x: item.x, y: item.y }, crop);
      const cx = vis.x * w;
      const cy = vis.y * h;
      const txt = String(item.text || '');

      drawCtx.font = `600 ${sz}px Inter, -apple-system, sans-serif`;
      const textWidth = drawCtx.measureText(txt).width;
      const padX = 6 * scaleFactor;
      const padY = 4 * scaleFactor;
      const boxW = textWidth + padX * 2;
      const boxH = sz + padY * 2;

      drawCtx.fillStyle = 'rgba(255, 255, 255, 0.86)';
      drawRoundedPill(drawCtx, cx - boxW / 2, cy - boxH / 2, boxW, boxH, 4 * scaleFactor);
      drawCtx.fill();

      drawCtx.fillStyle = item.color || '#0A0A0A';
      drawCtx.textAlign = 'center';
      drawCtx.textBaseline = 'middle';
      drawCtx.fillText(txt, cx, cy + 0.5);
    } else if (item.type === 'jump') {
      const status = getJumpPinStatus(item, pinKey);
      const labelText = formatJumpBadgeText(item, pinKey);
      const fontSize = Math.max(10, Math.round(11 * scaleFactor));
      drawCtx.font = `700 ${fontSize}px Inter, sans-serif`;
      const textWidth = drawCtx.measureText(labelText).width;
      const pillW = Math.max(46 * scaleFactor, textWidth + 14 * scaleFactor);
      const pillH = Math.max(18, Math.round(21 * scaleFactor));
      const vis = toVisibleCropPoint({ x: item.x, y: item.y }, crop);
      const cx = vis.x * w;
      const cy = vis.y * h;
      const rx = cx - pillW / 2;
      const ry = cy - pillH / 2;
      const accent = item.color || '#0A0A0A';

      if (status.mode === 'done') drawCtx.globalAlpha = 0.55;
      drawCtx.fillStyle = 'rgba(255, 255, 255, 0.94)';
      drawRoundedPill(drawCtx, rx, ry, pillW, pillH, pillH / 2);
      drawCtx.fill();

      drawCtx.strokeStyle = accent;
      drawCtx.lineWidth = Math.max(1.4, (status.armedNow ? 2.1 : 1.6) * scaleFactor);
      drawRoundedPill(drawCtx, rx, ry, pillW, pillH, pillH / 2);
      drawCtx.stroke();

      drawCtx.fillStyle = accent;
      drawCtx.textAlign = 'center';
      drawCtx.textBaseline = 'middle';
      drawCtx.fillText(labelText, cx, cy + 0.5);
    } else {
      const pts = item.points || [];
      if (pts.length > 0) {
        drawCtx.beginPath();
        drawCtx.lineCap = 'round';
        drawCtx.lineJoin = 'round';
        drawCtx.strokeStyle = item.color || '#0A0A0A';
        drawCtx.globalAlpha = item.type === 'highlighter' ? 0.28 : 1.0;
        drawCtx.lineWidth = Math.max(1.5, (item.size || 2) * scaleFactor);
        const p0 = toVisibleCropPoint(pts[0], crop);
        drawCtx.moveTo(p0.x * w, p0.y * h);
        if (pts.length === 1) {
          drawCtx.lineTo(p0.x * w + 0.5, p0.y * h + 0.5);
        } else {
          for (let i = 1; i < pts.length; i++) {
            const pi = toVisibleCropPoint(pts[i], crop);
            drawCtx.lineTo(pi.x * w, pi.y * h);
          }
        }
        drawCtx.stroke();
      }
    }

    if (idx === selectedIdx) {
      const b = getItemBounds(item, pinKey);
      const bTL = toVisibleCropPoint({ x: b.minX, y: b.minY }, crop);
      const bBR = toVisibleCropPoint({ x: b.maxX, y: b.maxY }, crop);
      drawCtx.globalAlpha = 1;
      drawCtx.strokeStyle = '#0A0A0A';
      drawCtx.lineWidth = Math.max(1.5, 1.5 * scaleFactor);
      drawCtx.setLineDash([6 * scaleFactor, 4 * scaleFactor]);
      drawCtx.strokeRect(bTL.x * w, bTL.y * h, (bBR.x - bTL.x) * w, (bBR.y - bTL.y) * h);
      drawCtx.setLineDash([]);

      const handles = getSelectionHandles(item);
      for (const hnd of handles) {
        const vh = toVisibleCropPoint(hnd, crop);
        const hx = vh.x * w;
        const hy = vh.y * h;
        const hr = Math.max(5, 5.5 * scaleFactor);
        drawCtx.beginPath();
        drawCtx.arc(hx, hy, hr, 0, Math.PI * 2);
        drawCtx.fillStyle = '#FFFFFF';
        drawCtx.fill();
        drawCtx.lineWidth = Math.max(1.8, 2 * scaleFactor);
        drawCtx.strokeStyle = '#0A0A0A';
        drawCtx.stroke();
      }
    }
    drawCtx.restore();
  });
}

function renderCanvasStrokes(canvasEl, strokesArr, selectedIdx, isPrimaryLeft = false) {
  if (!canvasEl) return;
  const drawCtx = canvasEl.getContext('2d');
  const w = canvasEl.width;
  const h = canvasEl.height;

  drawCtx.clearRect(0, 0, w, h);
  if (state.hideAnnotations) return;

  const jumpInteractive = areJumpPinsInteractive();
  const leftCtx = getCurrentPageContextFn ? getCurrentPageContextFn('left') : null;

  if (isPrimaryLeft && isHalfSplitActive()) {
    const activePane = state.activePane || 'left';
    const splitRatio = getCurrentHalfSplitRatio();
    const splitH = Math.max(1, Math.min(h - 1, Math.floor(h * splitRatio)));
    const nextHalfCtx = getCurrentPageContextFn ? getCurrentPageContextFn('next-half') : null;

    drawCtx.save();
    drawCtx.beginPath();
    drawCtx.rect(0, 0, w, splitH);
    drawCtx.clip();
    const topBox = state.halfSplitTopBox;
    if (topBox && !topBox.isDefault) {
      drawCtx.translate(topBox.dx, 0);
      drawStrokesListOnContext(
        drawCtx,
        topBox.dw,
        topBox.fullDh,
        state.strokesNextHalf || [],
        activePane === 'next-half' ? state.selectedIndex : -1,
        jumpInteractive,
        nextHalfCtx
      );
    } else {
      drawStrokesListOnContext(
        drawCtx,
        w,
        h,
        state.strokesNextHalf || [],
        activePane === 'next-half' ? state.selectedIndex : -1,
        jumpInteractive,
        nextHalfCtx
      );
    }
    drawCtx.restore();

    drawCtx.save();
    drawCtx.beginPath();
    drawCtx.rect(0, splitH, w, h - splitH);
    drawCtx.clip();
    drawStrokesListOnContext(
      drawCtx,
      w,
      h,
      strokesArr,
      activePane === 'left' ? state.selectedIndex : -1,
      jumpInteractive,
      leftCtx
    );
    drawCtx.restore();
    return;
  }

  const paneCtx = isPrimaryLeft
    ? leftCtx
    : getCurrentPageContextFn
      ? getCurrentPageContextFn('right')
      : null;

  drawStrokesListOnContext(drawCtx, w, h, strokesArr, selectedIdx, jumpInteractive, paneCtx);
}

export function redrawAnnotations() {
  const activePane = state.activePane || 'left';
  renderCanvasStrokes(
    document.getElementById('draw-canvas'),
    state.strokes,
    activePane === 'left' ? state.selectedIndex : -1,
    true
  );
  syncJumpPinHitButtonsForPane('left', state.strokes || []);

  const rightCanvas = document.getElementById('draw-canvas-right');
  const rightStrokes = state.twoPageMode ? getStrokesForPane('right') : [];
  if (rightCanvas && state.twoPageMode) {
    renderCanvasStrokes(
      rightCanvas,
      rightStrokes,
      activePane === 'right' ? state.selectedIndex : -1,
      false
    );
  }
  syncJumpPinHitButtonsForPane('right', rightStrokes);
}

export async function saveCurrentPageAnnotations(pane = state.activePane || 'left') {
  const ctx = getCurrentPageContextFn ? getCurrentPageContextFn(pane) : null;
  if (!ctx) return;

  const targetScore = ctx.score;
  const targetPage = ctx.realPage;
  const strokesArr = getStrokesForPane(pane);

  const annKey = `${targetScore.id}_p${targetPage}`;
  await dbPut('annotations', {
    key: annKey,
    scoreId: targetScore.id,
    page: targetPage,
    strokes: strokesArr.length ? strokesArr : [],
    updatedAt: Date.now()
  });
  markBackupDirty(true);
  await autoSyncDirectoryIfConnected();
}
