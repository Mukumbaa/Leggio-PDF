import { state, triggerBinaryDownload } from './state.js';
import { dbPut, dbGet, dbDelete } from './db.js';
import { markBackupDirty, openConfirmModal, showToast } from './ui.js';
import { autoSyncDirectoryIfConnected } from './backup.js';

let getCurrentPageContextFn = null;
let isStylusActive = false;
let pendingJumpPlacement = null;
let pendingTextPlacement = null;
let activeResizeHandle = null;
let jumpReturnTimer = null;
let jumpReturnTargetPage = null;

const DEFAULT_HAIRPIN_SPREAD = 0.0085;

const CIRCLED_STRINGS = {
  '①': '1',
  '②': '2',
  '③': '3',
  '④': '4',
  '⑤': '5',
  '⑥': '6'
};

function escapeHtmlAttr(str) {
  return String(str || '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

function toWinAnsiSafe(str) {
  return String(str || '')
    .replace(/①/g, '(1)')
    .replace(/②/g, '(2)')
    .replace(/③/g, '(3)')
    .replace(/④/g, '(4)')
    .replace(/⑤/g, '(5)')
    .replace(/⑥/g, '(6)')
    .replace(/½/g, '1/2')
    .replace(/[^\x20-\xFF]/g, '');
}

function isHalfSplitActive() {
  return !!(!state.twoPageMode && state.halfPageOffset && state.pageNum < state.totalPages);
}

function getStrokesForPane(pane) {
  if (pane === 'right') {
    if (!Array.isArray(state.strokesRight)) state.strokesRight = [];
    return state.strokesRight;
  }
  if (pane === 'next-half') {
    if (!Array.isArray(state.strokesNextHalf)) state.strokesNextHalf = [];
    return state.strokesNextHalf;
  }
  return state.strokes;
}

function setStrokesForPane(pane, arr) {
  if (pane === 'right') state.strokesRight = arr;
  else if (pane === 'next-half') state.strokesNextHalf = arr;
  else state.strokes = arr;
}

function getRedoForPane(pane) {
  if (pane === 'right') {
    if (!Array.isArray(state.redoStackRight)) state.redoStackRight = [];
    return state.redoStackRight;
  }
  return state.redoStack;
}

function setRedoForPane(pane, arr) {
  if (pane === 'right') state.redoStackRight = arr;
  else state.redoStack = arr;
}

function hideJumpReturnBadge() {
  if (jumpReturnTimer) {
    clearTimeout(jumpReturnTimer);
    jumpReturnTimer = null;
  }
  jumpReturnTargetPage = null;
  const badge = document.getElementById('jump-return-badge');
  if (badge) badge.style.display = 'none';
}

function showJumpReturnBadge(originPage) {
  const badge = document.getElementById('jump-return-badge');
  const label = document.getElementById('jump-return-text');
  if (!badge || !label) return;

  if (jumpReturnTimer) clearTimeout(jumpReturnTimer);
  jumpReturnTargetPage = originPage;
  label.textContent = `↶ Back to p.${originPage}`;
  badge.style.display = 'flex';

  jumpReturnTimer = setTimeout(() => {
    hideJumpReturnBadge();
  }, 6000);
}

function formatJumpBadgeText(item) {
  const lbl = String(item.text || '').trim();
  const pg = item.targetPage || 1;
  return lbl ? `↷ ${lbl} · p.${pg}` : `↷ p.${pg}`;
}

function getJumpPinHalfDimensions(item) {
  const txt = formatJumpBadgeText(item);
  const hw = Math.min(0.18, Math.max(0.055, (txt.length * 4.6 + 18) / 800));
  const hh = 0.025;
  return { hw, hh };
}

export function executeJumpPinNavigation(pin) {
  if (!pin || !pin.targetPage) return false;
  const originPage = state.pageNum || 1;
  let destinationPage = parseInt(pin.targetPage, 10) || 1;

  if (state.activeSetlist && pin.targetScoreId && Array.isArray(state.virtualPages)) {
    const vIdx = state.virtualPages.findIndex(
      (vp) => vp.scoreId === pin.targetScoreId && vp.realPage === destinationPage
    );
    if (vIdx >= 0) destinationPage = vIdx + 1;
  }

  const total = Math.max(1, state.totalPages || 1);
  destinationPage = Math.min(total, Math.max(1, destinationPage));

  if (destinationPage === originPage && !state.halfPageOffset) {
    showToast(`Already on Page ${destinationPage}`);
    return true;
  }

  if (typeof window.__leggioGoToPage === 'function') {
    window.__leggioGoToPage(destinationPage);
  }
  window.dispatchEvent(
    new CustomEvent('leggio:jump-page', {
      detail: { targetPage: destinationPage, originPage, label: pin.text || '' }
    })
  );
  showToast(pin.text ? `Jump (${pin.text}) → Page ${destinationPage}` : `Jump → Page ${destinationPage}`);
  showJumpReturnBadge(originPage);
  return true;
}

function areJumpPinsInteractive() {
  if (!state.drawMode) return true;
  if (state.activeStamp) return false;
  return !['select', 'eraser', 'jump', 'text'].includes(state.tool);
}

export function tryTriggerJumpPinAtClientPoint(clientX, clientY) {
  if (!areJumpPinsInteractive()) return false;

  const leftCanvas = document.getElementById('draw-canvas');
  if (leftCanvas) {
    const rect = leftCanvas.getBoundingClientRect();
    if (
      rect.width > 0 &&
      rect.height > 0 &&
      clientX >= rect.left &&
      clientX <= rect.right &&
      clientY >= rect.top &&
      clientY <= rect.bottom
    ) {
      const nx = (clientX - rect.left) / rect.width;
      const ny = (clientY - rect.top) / rect.height;

      const strokesToCheck = isHalfSplitActive()
        ? ny < 0.5
          ? (state.strokesNextHalf || []).filter((it) => it && it.type === 'jump' && it.y < 0.5)
          : (state.strokes || []).filter((it) => it && it.type === 'jump' && it.y >= 0.5)
        : (state.strokes || []).filter((it) => it && it.type === 'jump');

      for (let i = strokesToCheck.length - 1; i >= 0; i--) {
        const item = strokesToCheck[i];
        const { hw, hh } = getJumpPinHalfDimensions(item);
        if (Math.abs(nx - item.x) <= hw + 0.015 && Math.abs(ny - item.y) <= hh + 0.012) {
          return executeJumpPinNavigation(item);
        }
      }
    }
  }

  if (state.twoPageMode) {
    const rightCanvas = document.getElementById('draw-canvas-right');
    const rightStrokes = getStrokesForPane('right');
    if (rightCanvas && rightStrokes.length) {
      const rect = rightCanvas.getBoundingClientRect();
      if (
        rect.width > 0 &&
        rect.height > 0 &&
        clientX >= rect.left &&
        clientX <= rect.right &&
        clientY >= rect.top &&
        clientY <= rect.bottom
      ) {
        const nx = (clientX - rect.left) / rect.width;
        const ny = (clientY - rect.top) / rect.height;
        for (let i = rightStrokes.length - 1; i >= 0; i--) {
          const item = rightStrokes[i];
          if (!item || item.type !== 'jump') continue;
          const { hw, hh } = getJumpPinHalfDimensions(item);
          if (Math.abs(nx - item.x) <= hw + 0.015 && Math.abs(ny - item.y) <= hh + 0.012) {
            return executeJumpPinNavigation(item);
          }
        }
      }
    }
  }
  return false;
}

function ensureJumpPinContainer(pane) {
  const containerId = pane === 'right' ? 'jump-pins-right' : 'jump-pins-left';
  const paneId = pane === 'right' ? 'sheet-pane-right' : 'sheet-pane-left';
  const paneEl = document.getElementById(paneId);
  if (paneEl && window.getComputedStyle(paneEl).position === 'static') {
    paneEl.style.position = 'relative';
  }
  let container = document.getElementById(containerId);
  if (!container && paneEl) {
    container = document.createElement('div');
    container.id = containerId;
    paneEl.appendChild(container);
  }
  if (container) {
    container.style.cssText = 'position: absolute; inset: 0; pointer-events: none; z-index: 25;';
  }
  return container;
}

function syncJumpPinHitButtonsForPane(pane, strokesArr) {
  const container = ensureJumpPinContainer(pane);
  if (!container) return;

  if (!areJumpPinsInteractive()) {
    container.innerHTML = '';
    return;
  }

  let pins = [];
  if (pane === 'left' && isHalfSplitActive()) {
    const topPins = (state.strokesNextHalf || []).filter((it) => it && it.type === 'jump' && it.y < 0.49);
    const bottomPins = (state.strokes || []).filter((it) => it && it.type === 'jump' && it.y >= 0.51);
    pins = [...topPins, ...bottomPins];
  } else {
    pins = strokesArr.filter((it) => it && it.type === 'jump');
  }

  if (!pins.length) {
    container.innerHTML = '';
    return;
  }

  container.innerHTML = pins
    .map((pin, idx) => {
      const leftPct = Math.min(96, Math.max(4, pin.x * 100));
      const topPct = Math.min(97, Math.max(3, pin.y * 100));
      const accent = escapeHtmlAttr(pin.color || '#0A0A0A');
      const label = escapeHtmlAttr(formatJumpBadgeText(pin));
      return `<button type="button" class="jump-pin-hit-btn" data-jump-idx="${idx}" aria-label="${label}" title="${label}" style="position: absolute; left: ${leftPct}%; top: ${topPct}%; transform: translate(-50%, -50%); pointer-events: auto; display: inline-flex; align-items: center; justify-content: center; padding: 2px 9px; border-radius: 9999px; background: rgba(255, 255, 255, 0.96); color: ${accent}; border: 1.5px solid ${accent}; font-family: Inter, -apple-system, sans-serif; font-size: 11px; font-weight: 700; line-height: 1.2; white-space: nowrap; box-shadow: 0 2px 6px rgba(0, 0, 0, 0.16); cursor: pointer; touch-action: manipulation; -webkit-tap-highlight-color: transparent;">${label}</button>`;
    })
    .join('');

  container.querySelectorAll('.jump-pin-hit-btn').forEach((btn) => {
    let lastTriggerAt = 0;

    const fireJump = (e) => {
      e.preventDefault();
      e.stopPropagation();
      if (Date.now() - lastTriggerAt < 350) return;
      lastTriggerAt = Date.now();
      const idx = parseInt(btn.dataset.jumpIdx, 10);
      if (pins[idx]) executeJumpPinNavigation(pins[idx]);
    };

    btn.addEventListener('pointerdown', (e) => {
      e.stopPropagation();
    });

    btn.addEventListener('pointerup', (e) => {
      if (e.button !== undefined && e.button !== 0) return;
      fireJump(e);
    });

    btn.addEventListener('click', fireJump);
  });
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
  syncJumpPinHitButtonsForPane('left', state.strokes || []);
  syncJumpPinHitButtonsForPane('right', state.twoPageMode ? getStrokesForPane('right') : []);
}

export function hideSelectionFloatingBar() {
  document.getElementById('selection-floating-bar').style.display = 'none';
}

export function showSelectionFloatingBar(bounds, item, pane = 'left') {
  const selectionFloatingBar = document.getElementById('selection-floating-bar');
  const isScalableText = !!(item && (item.type === 'stamp' || item.type === 'text'));
  const isLine = !!(item && item.type === 'line');
  const isHairpin = !!(item && (item.type === 'cresc' || item.type === 'dim'));

  document.getElementById('btn-sel-smaller').style.display = isScalableText ? 'inline-flex' : 'none';
  document.getElementById('btn-sel-larger').style.display = isScalableText ? 'inline-flex' : 'none';
  document.getElementById('btn-sel-shorter').style.display = isLine || isHairpin ? 'inline-flex' : 'none';
  document.getElementById('btn-sel-longer').style.display = isLine || isHairpin ? 'inline-flex' : 'none';
  document.getElementById('btn-sel-narrower').style.display = isHairpin ? 'inline-flex' : 'none';
  document.getElementById('btn-sel-wider').style.display = isHairpin ? 'inline-flex' : 'none';

  const currentColor = ((item && item.color) || '#0A0A0A').toUpperCase();
  document.querySelectorAll('.sel-ink-btn').forEach((btn) => {
    const isMatch = (btn.dataset.selInk || '').toUpperCase() === currentColor;
    btn.style.outline = isMatch ? '2px solid var(--text-primary)' : 'none';
    btn.style.outlineOffset = '1.5px';
  });

  const isSpread = !!state.twoPageMode && document.getElementById('sheet-pane-right')?.style.display !== 'none';
  let normMinX = bounds.minX;
  if (isSpread) {
    normMinX = pane === 'right' ? 0.5 + bounds.minX * 0.5 : bounds.minX * 0.5;
  }

  selectionFloatingBar.style.display = 'flex';
  const maxLeft = isHairpin ? 32 : isScalableText || isLine ? 42 : 56;
  selectionFloatingBar.style.left = `${Math.min(maxLeft, Math.max(2, normMinX * 100))}%`;
  const topPct = bounds.minY > 0.12 ? (bounds.minY - 0.075) * 100 : (bounds.maxY + 0.025) * 100;
  selectionFloatingBar.style.top = `${Math.min(88, Math.max(2, topPct))}%`;
}

function getNormalizedPoint(e, canvasEl) {
  const rect = canvasEl.getBoundingClientRect();
  return {
    x: Math.min(1, Math.max(0, (e.clientX - rect.left) / rect.width)),
    y: Math.min(1, Math.max(0, (e.clientY - rect.top) / rect.height))
  };
}

function ensureHairpinMetrics(item) {
  if (
    typeof item.x1 === 'number' &&
    typeof item.x2 === 'number' &&
    typeof item.y === 'number' &&
    typeof item.spread === 'number'
  ) {
    return;
  }
  const pts = item.points || [];
  if (pts.length >= 3) {
    if (item.type === 'dim') {
      item.x1 = pts[0].x;
      item.x2 = pts[1].x;
      item.y = pts[1].y;
      item.spread = Math.max(0.003, Math.abs(pts[2].y - pts[0].y) / 2);
    } else {
      item.x1 = pts[1].x;
      item.x2 = pts[0].x;
      item.y = pts[1].y;
      item.spread = Math.max(0.003, Math.abs(pts[2].y - pts[0].y) / 2);
    }
  } else {
    item.x1 = 0.2;
    item.x2 = 0.4;
    item.y = 0.5;
    item.spread = DEFAULT_HAIRPIN_SPREAD;
  }
}

function updateHairpinPoints(item) {
  ensureHairpinMetrics(item);
  const { x1, x2, y, spread } = item;
  if (item.type === 'dim') {
    item.points = [
      { x: x1, y: Math.max(0.004, y - spread) },
      { x: x2, y },
      { x: x1, y: Math.min(0.996, y + spread) }
    ];
  } else {
    item.points = [
      { x: x2, y: Math.max(0.004, y - spread) },
      { x: x1, y },
      { x: x2, y: Math.min(0.996, y + spread) }
    ];
  }
}

function getSelectionHandles(item) {
  if (!item) return [];
  if (item.type === 'line' && (item.points || []).length >= 2) {
    return [
      { id: 'line-0', x: item.points[0].x, y: item.points[0].y },
      { id: 'line-1', x: item.points[1].x, y: item.points[1].y }
    ];
  }
  if (item.type === 'cresc' || item.type === 'dim') {
    ensureHairpinMetrics(item);
    const openX = item.type === 'dim' ? item.x1 : item.x2;
    return [
      { id: 'hp-left', x: item.x1, y: item.y },
      { id: 'hp-right', x: item.x2, y: item.y },
      { id: 'hp-spread', x: openX, y: Math.max(0.005, item.y - item.spread) }
    ];
  }
  return [];
}

function hitTestSelectionHandle(pt, item) {
  const handles = getSelectionHandles(item);
  let bestId = null;
  let bestDist = 0.026;
  for (const h of handles) {
    const d = Math.hypot(pt.x - h.x, pt.y - h.y);
    if (d <= bestDist) {
      bestDist = d;
      bestId = h.id;
    }
  }
  return bestId;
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
  if (item.type === 'text') {
    const basePx = item.fontSize || 15;
    const txt = String(item.text || '');
    const estWidthPx = txt.length * basePx * 0.58 + 16;
    const hw = Math.min(0.45, Math.max(0.03, (estWidthPx / 2) / 800));
    const hh = Math.min(0.12, Math.max(0.018, ((basePx + 10) / 2) / 1100));
    return {
      minX: Math.max(0, item.x - hw),
      maxX: Math.min(1, item.x + hw),
      minY: Math.max(0, item.y - hh),
      maxY: Math.min(1, item.y + hh)
    };
  }
  if (item.type === 'jump') {
    const { hw, hh } = getJumpPinHalfDimensions(item);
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

function hitTestStroke(pt, strokesArr) {
  for (let i = strokesArr.length - 1; i >= 0; i--) {
    const b = getItemBounds(strokesArr[i]);
    if (pt.x >= b.minX && pt.x <= b.maxX && pt.y >= b.minY && pt.y <= b.maxY) return i;
  }
  return -1;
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

function drawStrokesListOnContext(drawCtx, w, h, strokesArr, selectedIdx, jumpInteractive) {
  const scaleFactor = w / 800;

  strokesArr.forEach((item, idx) => {
    if (item.type === 'jump' && jumpInteractive) return;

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
    } else if (item.type === 'text') {
      const basePx = item.fontSize || 15;
      const sz = Math.max(10, Math.round(basePx * scaleFactor));
      const cx = item.x * w;
      const cy = item.y * h;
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
      const labelText = formatJumpBadgeText(item);
      const fontSize = Math.max(10, Math.round(11 * scaleFactor));
      drawCtx.font = `700 ${fontSize}px Inter, sans-serif`;
      const textWidth = drawCtx.measureText(labelText).width;
      const pillW = Math.max(46 * scaleFactor, textWidth + 14 * scaleFactor);
      const pillH = Math.max(18, Math.round(21 * scaleFactor));
      const cx = item.x * w;
      const cy = item.y * h;
      const rx = cx - pillW / 2;
      const ry = cy - pillH / 2;
      const accent = item.color || '#0A0A0A';

      drawCtx.fillStyle = 'rgba(255, 255, 255, 0.94)';
      drawRoundedPill(drawCtx, rx, ry, pillW, pillH, pillH / 2);
      drawCtx.fill();

      drawCtx.strokeStyle = accent;
      drawCtx.lineWidth = Math.max(1.4, 1.6 * scaleFactor);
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
        drawCtx.moveTo(pts[0].x * w, pts[0].y * h);
        if (pts.length === 1) {
          drawCtx.lineTo(pts[0].x * w + 0.5, pts[0].y * h + 0.5);
        } else {
          for (let i = 1; i < pts.length; i++) drawCtx.lineTo(pts[i].x * w, pts[i].y * h);
        }
        drawCtx.stroke();
      }
    }

    if (idx === selectedIdx) {
      const b = getItemBounds(item);
      drawCtx.globalAlpha = 1;
      drawCtx.strokeStyle = '#0A0A0A';
      drawCtx.lineWidth = Math.max(1.5, 1.5 * scaleFactor);
      drawCtx.setLineDash([6 * scaleFactor, 4 * scaleFactor]);
      drawCtx.strokeRect(b.minX * w, b.minY * h, (b.maxX - b.minX) * w, (b.maxY - b.minY) * h);
      drawCtx.setLineDash([]);

      const handles = getSelectionHandles(item);
      for (const hnd of handles) {
        const hx = hnd.x * w;
        const hy = hnd.y * h;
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
  const jumpInteractive = areJumpPinsInteractive();

  drawCtx.clearRect(0, 0, w, h);

  if (isPrimaryLeft && isHalfSplitActive()) {
    const activePane = state.activePane || 'left';
    const halfH = Math.floor(h / 2);

    // Top half: annotations of NEXT page (y: 0 .. 0.5)
    drawCtx.save();
    drawCtx.beginPath();
    drawCtx.rect(0, 0, w, halfH);
    drawCtx.clip();
    drawStrokesListOnContext(
      drawCtx,
      w,
      h,
      state.strokesNextHalf || [],
      activePane === 'next-half' ? state.selectedIndex : -1,
      jumpInteractive
    );
    drawCtx.restore();

    // Bottom half: annotations of CURRENT page (y: 0.5 .. 1.0)
    drawCtx.save();
    drawCtx.beginPath();
    drawCtx.rect(0, halfH, w, h - halfH);
    drawCtx.clip();
    drawStrokesListOnContext(
      drawCtx,
      w,
      h,
      strokesArr,
      activePane === 'left' ? state.selectedIndex : -1,
      jumpInteractive
    );
    drawCtx.restore();
    return;
  }

  drawStrokesListOnContext(drawCtx, w, h, strokesArr, selectedIdx, jumpInteractive);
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

  const targetScore = pane === 'right' ? (ctx.rightScore || ctx.score) : ctx.score;
  const targetPage = pane === 'right' ? (ctx.rightRealPage || (ctx.realPage + 1)) : ctx.realPage;
  const strokesArr = getStrokesForPane(pane);

  const annKey = `${targetScore.id}_p${targetPage}`;
  if (!strokesArr.length) {
    await dbDelete('annotations', annKey);
  } else {
    await dbPut('annotations', {
      key: annKey,
      scoreId: targetScore.id,
      page: targetPage,
      strokes: strokesArr,
      updatedAt: Date.now()
    });
  }
  markBackupDirty(true);
  await autoSyncDirectoryIfConnected();
}

export function initAnnotations({ getCurrentPageContext }) {
  getCurrentPageContextFn = getCurrentPageContext;
  state.activePane = state.activePane || 'left';
  state.strokesRight = state.strokesRight || [];
  state.strokesNextHalf = state.strokesNextHalf || [];
  state.redoStackRight = state.redoStackRight || [];

  const drawCanvasLeft = document.getElementById('draw-canvas');
  const drawCanvasRight = document.getElementById('draw-canvas-right');
  const annotationPalette = document.getElementById('annotation-palette');
  const btnReaderDraw = document.getElementById('btn-reader-draw');
  const btnPencilOnly = document.getElementById('btn-pencil-only');

  const modalJumpPin = document.getElementById('modal-jump-pin');
  const modalTextNote = document.getElementById('modal-text-note');
  const modalBackdrop = document.getElementById('modal-backdrop');
  const jumpPageInput = document.getElementById('jump-target-page-input');
  const jumpLabelInput = document.getElementById('jump-label-input');
  const textNoteInput = document.getElementById('text-note-input');

  document.getElementById('jump-return-badge')?.addEventListener('click', (e) => {
    e.preventDefault();
    e.stopPropagation();
    const target = jumpReturnTargetPage;
    hideJumpReturnBadge();
    if (target && typeof window.__leggioGoToPage === 'function') {
      window.__leggioGoToPage(target);
      showToast(`Returned to Page ${target}`);
    }
  });

  ['btn-prev-page', 'btn-next-page', 'reader-page-slider', 'btn-back-library'].forEach((id) => {
    document.getElementById(id)?.addEventListener('pointerdown', hideJumpReturnBadge);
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
    redrawAnnotations();
  }

  function closeJumpPinModal() {
    if (modalJumpPin) modalJumpPin.style.display = 'none';
    if (modalBackdrop) modalBackdrop.style.display = 'none';
    pendingJumpPlacement = null;
  }

  function closeTextNoteModal() {
    if (modalTextNote) modalTextNote.style.display = 'none';
    if (modalBackdrop) modalBackdrop.style.display = 'none';
    pendingTextPlacement = null;
  }

  function openTextNoteModal(pane, pt) {
    pendingTextPlacement = { pane, pt };
    if (textNoteInput) textNoteInput.value = '';
    if (modalBackdrop) modalBackdrop.style.display = 'block';
    if (modalTextNote) modalTextNote.style.display = 'block';
    textNoteInput?.focus();
  }

  document.querySelectorAll('[data-text-preset]').forEach((btn) => {
    btn.addEventListener('click', () => {
      if (!textNoteInput) return;
      const preset = btn.dataset.textPreset || '';
      textNoteInput.value = textNoteInput.value.trim()
        ? `${textNoteInput.value.trim()} · ${preset}`
        : preset;
      textNoteInput.focus();
    });
  });

  document.getElementById('btn-text-note-cancel')?.addEventListener('click', closeTextNoteModal);

  async function confirmTextNotePlacement() {
    if (!pendingTextPlacement) return;
    const { pane, pt } = pendingTextPlacement;
    const content = String(textNoteInput?.value || '').trim();
    if (!content) {
      closeTextNoteModal();
      return;
    }

    const strokesArr = getStrokesForPane(pane);
    strokesArr.push({
      type: 'text',
      text: content,
      x: pt.x,
      y: pt.y,
      color: state.strokeColor,
      fontSize: state.stampSize || 15
    });
    setRedoForPane(pane, []);
    state.activePane = pane;
    state.selectedIndex = -1;
    state.tool = 'select';
    closeTextNoteModal();
    updateToolButtonsUI();
    state.selectedIndex = strokesArr.length - 1;
    showSelectionFloatingBar(getItemBounds(strokesArr[state.selectedIndex]), strokesArr[state.selectedIndex], pane);
    redrawAnnotations();
    await saveCurrentPageAnnotations(pane);
    showToast('Text note added');
  }

  document.getElementById('btn-text-note-confirm')?.addEventListener('click', confirmTextNotePlacement);
  textNoteInput?.addEventListener('keydown', (e) => {
    if (e.key === 'Enter') {
      e.preventDefault();
      confirmTextNotePlacement();
    } else if (e.key === 'Escape') {
      closeTextNoteModal();
    }
  });

  function openJumpPinModal(pane, pt) {
    pendingJumpPlacement = { pane, pt };
    const ctx = getCurrentPageContextFn ? getCurrentPageContextFn(pane) : null;
    const total = Math.max(1, state.totalPages || 1);
    const defaultTarget = state.pageNum > 1 ? 1 : Math.min(total, 2);

    jumpPageInput.min = 1;
    jumpPageInput.max = total;
    jumpPageInput.value = defaultTarget;
    jumpLabelInput.value = 'D.S.';

    const favWrap = document.getElementById('jump-favorites-quickpick');
    const favList = document.getElementById('jump-favorites-list');
    const bms = (ctx?.score?.bookmarks || []).slice().sort((a, b) => a - b);
    const labelsMap = ctx?.score?.bookmarkLabels || {};

    if (bms.length > 0 && favWrap && favList) {
      favWrap.style.display = 'block';
      favList.innerHTML = bms
        .map((realPg) => {
          const targetReaderPage = ctx.isSetlist
            ? (state.virtualPages.findIndex((vp) => vp.scoreId === ctx.score.id && vp.realPage === realPg) + 1) || realPg
            : realPg;
          const lbl = labelsMap[realPg] || `Page ${realPg}`;
          return `<button type="button" data-fav-jump-page="${targetReaderPage}" data-fav-jump-label="${lbl.replace(/"/g, '&quot;')}" class="mono-btn px-2.5 py-1 rounded-lg text-[11px] font-semibold">&#9733; ${lbl} (p.${targetReaderPage})</button>`;
        })
        .join('');

      favList.querySelectorAll('[data-fav-jump-page]').forEach((chip) => {
        chip.addEventListener('click', () => {
          jumpPageInput.value = chip.dataset.favJumpPage;
          jumpLabelInput.value = chip.dataset.favJumpLabel;
        });
      });
    } else if (favWrap) {
      favWrap.style.display = 'none';
    }

    if (modalBackdrop) modalBackdrop.style.display = 'block';
    if (modalJumpPin) modalJumpPin.style.display = 'block';
    jumpLabelInput.focus();
    jumpLabelInput.select();
  }

  document.querySelectorAll('[data-jump-preset]').forEach((btn) => {
    btn.addEventListener('click', () => {
      jumpLabelInput.value = btn.dataset.jumpPreset || '';
      jumpPageInput.focus();
      jumpPageInput.select();
    });
  });

  document.getElementById('btn-jump-pin-cancel')?.addEventListener('click', closeJumpPinModal);

  document.getElementById('btn-jump-pin-confirm')?.addEventListener('click', async () => {
    if (!pendingJumpPlacement) return;
    const { pane, pt } = pendingJumpPlacement;
    const total = Math.max(1, state.totalPages || 1);
    const targetPage = Math.min(total, Math.max(1, parseInt(jumpPageInput.value, 10) || 1));
    const label = String(jumpLabelInput.value || '').trim();

    const strokesArr = getStrokesForPane(pane);
    strokesArr.push({
      type: 'jump',
      x: pt.x,
      y: pt.y,
      targetPage,
      text: label,
      color: state.strokeColor
    });
    setRedoForPane(pane, []);
    state.activePane = pane;
    state.selectedIndex = -1;
    state.tool = 'pen';
    closeJumpPinModal();
    updateToolButtonsUI();
    await saveCurrentPageAnnotations(pane);
    showToast(`Jump button placed → Page ${targetPage}`);
  });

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
      if (state.drawMode) {
        if (drawCanvasLeft) drawCanvasLeft.style.touchAction = 'none';
        if (drawCanvasRight) drawCanvasRight.style.touchAction = 'none';
      }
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

  function resolveEffectivePane(basePane, pt) {
    if (basePane === 'left' && isHalfSplitActive() && pt.y < 0.5) {
      return 'next-half';
    }
    return basePane;
  }

  function bindDrawCanvasEvents(canvasEl, basePane) {
    if (!canvasEl) return;

    function onTouch(e) {
      if (!state.drawMode) return;
      if (!state.pencilOnly) {
        e.preventDefault();
        e.stopPropagation();
        return;
      }
      if (hasStylusTouch(e)) {
        isStylusActive = true;
        canvasEl.style.touchAction = 'none';
        e.preventDefault();
        e.stopPropagation();
      }
    }
    canvasEl.addEventListener('touchstart', onTouch, { passive: false });
    canvasEl.addEventListener('touchmove', onTouch, { passive: false });
    canvasEl.addEventListener('touchend', resetStylusState, { passive: true });
    canvasEl.addEventListener('touchcancel', resetStylusState, { passive: true });

    canvasEl.addEventListener('pointerdown', (e) => {
      if (!state.drawMode) return;
      if (state.pencilOnly && e.pointerType === 'touch') return;
      e.preventDefault();

      const pt = getNormalizedPoint(e, canvasEl);
      const pane = resolveEffectivePane(basePane, pt);

      if (state.activePane !== pane) {
        state.selectedIndex = -1;
        activeResizeHandle = null;
        hideSelectionFloatingBar();
      }
      state.activePane = pane;

      const strokesArr = getStrokesForPane(pane);

      if (state.tool === 'jump' && !state.activeStamp) {
        openJumpPinModal(pane, pt);
        return;
      }

      if (state.tool === 'text' && !state.activeStamp) {
        openTextNoteModal(pane, pt);
        return;
      }

      canvasEl.setPointerCapture(e.pointerId);

      if (state.activeStamp) {
        strokesArr.push({
          type: 'stamp',
          text: state.activeStamp,
          x: pt.x,
          y: pt.y,
          color: state.strokeColor,
          fontSize: state.stampSize
        });
        setRedoForPane(pane, []);
        state.selectedIndex = strokesArr.length - 1;
        state.isDraggingSelection = true;
        activeResizeHandle = null;
        state.dragLastNorm = pt;
        state.dragMoved = false;
        redrawAnnotations();
        return;
      }

      if (state.tool === 'select') {
        if (state.selectedIndex >= 0 && strokesArr[state.selectedIndex]) {
          const handleId = hitTestSelectionHandle(pt, strokesArr[state.selectedIndex]);
          if (handleId) {
            activeResizeHandle = handleId;
            state.isDraggingSelection = true;
            state.dragLastNorm = pt;
            state.dragMoved = false;
            redrawAnnotations();
            return;
          }
        }

        const hit = hitTestStroke(pt, strokesArr);
        state.selectedIndex = hit;
        activeResizeHandle = null;
        if (hit >= 0) {
          state.isDraggingSelection = true;
          state.dragLastNorm = pt;
          state.dragMoved = false;
          showSelectionFloatingBar(getItemBounds(strokesArr[hit]), strokesArr[hit], pane);
        } else {
          hideSelectionFloatingBar();
        }
        redrawAnnotations();
        return;
      }

      if (state.tool === 'eraser') {
        const hit = hitTestStroke(pt, strokesArr);
        if (hit >= 0) {
          strokesArr.splice(hit, 1);
          setRedoForPane(pane, []);
          redrawAnnotations();
          saveCurrentPageAnnotations(pane);
        }
        state.isDrawing = true;
        return;
      }

      state.isDrawing = true;
      if (state.tool === 'line') {
        state.currentStroke = {
          type: 'line',
          color: state.strokeColor,
          size: state.strokeSize,
          startPt: pt,
          points: [pt, pt]
        };
      } else if (state.tool === 'cresc' || state.tool === 'dim') {
        const item = {
          type: state.tool,
          color: state.strokeColor,
          size: state.strokeSize,
          x1: pt.x,
          x2: pt.x,
          y: pt.y,
          spread: DEFAULT_HAIRPIN_SPREAD,
          points: []
        };
        updateHairpinPoints(item);
        state.currentStroke = item;
      } else {
        state.currentStroke = {
          type: state.tool,
          color: state.strokeColor,
          size: state.tool === 'highlighter' ? state.strokeSize * 5 : state.strokeSize,
          points: [pt]
        };
      }
      strokesArr.push(state.currentStroke);
      setRedoForPane(pane, []);
      redrawAnnotations();
    });

    canvasEl.addEventListener('pointermove', (e) => {
      if (!state.drawMode) return;
      const pane = state.activePane || basePane;
      if (basePane === 'right' && pane !== 'right') return;
      if (basePane === 'left' && pane === 'right') return;
      if (state.pencilOnly && e.pointerType === 'touch') return;

      const strokesArr = getStrokesForPane(pane);
      const pt = getNormalizedPoint(e, canvasEl);

      if (state.isDraggingSelection && state.selectedIndex >= 0 && state.dragLastNorm) {
        e.preventDefault();
        const item = strokesArr[state.selectedIndex];

        if (activeResizeHandle) {
          if (activeResizeHandle === 'line-0' && item.points?.[0] && item.points?.[1]) {
            const other = item.points[1];
            item.points[0] = {
              x: Math.abs(pt.x - other.x) < 0.006 ? other.x : pt.x,
              y: Math.abs(pt.y - other.y) < 0.008 ? other.y : pt.y
            };
          } else if (activeResizeHandle === 'line-1' && item.points?.[0] && item.points?.[1]) {
            const other = item.points[0];
            item.points[1] = {
              x: Math.abs(pt.x - other.x) < 0.006 ? other.x : pt.x,
              y: Math.abs(pt.y - other.y) < 0.008 ? other.y : pt.y
            };
          } else if (activeResizeHandle === 'hp-left') {
            ensureHairpinMetrics(item);
            item.x1 = Math.min(0.99, Math.max(0.01, pt.x));
            updateHairpinPoints(item);
          } else if (activeResizeHandle === 'hp-right') {
            ensureHairpinMetrics(item);
            item.x2 = Math.min(0.99, Math.max(0.01, pt.x));
            updateHairpinPoints(item);
          } else if (activeResizeHandle === 'hp-spread') {
            ensureHairpinMetrics(item);
            item.spread = Math.min(0.045, Math.max(0.003, Math.abs(pt.y - item.y)));
            updateHairpinPoints(item);
          }
          showSelectionFloatingBar(getItemBounds(item), item, pane);
          redrawAnnotations();
          return;
        }

        const dx = pt.x - state.dragLastNorm.x;
        const dy = pt.y - state.dragLastNorm.y;
        state.dragLastNorm = pt;
        state.dragMoved = true;

        if (item.type === 'stamp' || item.type === 'jump' || item.type === 'text') {
          item.x = Math.min(0.98, Math.max(0.02, item.x + dx));
          item.y = Math.min(0.98, Math.max(0.02, item.y + dy));
        } else if (item.type === 'cresc' || item.type === 'dim') {
          ensureHairpinMetrics(item);
          item.x1 = Math.min(0.99, Math.max(0.01, item.x1 + dx));
          item.x2 = Math.min(0.99, Math.max(0.01, item.x2 + dx));
          item.y = Math.min(0.98, Math.max(0.02, item.y + dy));
          updateHairpinPoints(item);
        } else {
          for (const p of item.points || []) {
            p.x = Math.min(0.99, Math.max(0.01, p.x + dx));
            p.y = Math.min(0.99, Math.max(0.01, p.y + dy));
          }
        }
        if (!state.activeStamp) showSelectionFloatingBar(getItemBounds(item), item, pane);
        redrawAnnotations();
        return;
      }

      if (!state.isDrawing) return;
      e.preventDefault();

      if (state.tool === 'eraser') {
        const hit = hitTestStroke(pt, strokesArr);
        if (hit >= 0) {
          strokesArr.splice(hit, 1);
          redrawAnnotations();
        }
        return;
      }

      if (state.currentStroke) {
        if (state.currentStroke.type === 'line') {
          const s = state.currentStroke.startPt;
          const snappedEnd = {
            x: Math.abs(pt.x - s.x) < 0.006 ? s.x : pt.x,
            y: Math.abs(pt.y - s.y) < 0.008 ? s.y : pt.y
          };
          state.currentStroke.points = [s, snappedEnd];
        } else if (state.currentStroke.type === 'cresc' || state.currentStroke.type === 'dim') {
          state.currentStroke.x2 = pt.x;
          state.currentStroke.y = (state.currentStroke.y + pt.y) * 0.5;
          updateHairpinPoints(state.currentStroke);
        } else {
          state.currentStroke.points.push(pt);
        }
        redrawAnnotations();
      }
    });

    async function finishPointerAction() {
      const pane = state.activePane || basePane;
      if (basePane === 'right' && pane !== 'right') return;
      if (basePane === 'left' && pane === 'right') return;

      if (state.isDraggingSelection) {
        state.isDraggingSelection = false;
        activeResizeHandle = null;
        state.dragLastNorm = null;
        if (state.activeStamp) {
          state.selectedIndex = -1;
          redrawAnnotations();
        }
        await saveCurrentPageAnnotations(pane);
        return;
      }
      if (state.isDrawing) {
        state.isDrawing = false;
        if (state.currentStroke && state.currentStroke.startPt) {
          delete state.currentStroke.startPt;
        }
        state.currentStroke = null;
        await saveCurrentPageAnnotations(pane);
      }
    }
    canvasEl.addEventListener('pointerup', finishPointerAction);
    canvasEl.addEventListener('pointercancel', finishPointerAction);
  }

  bindDrawCanvasEvents(drawCanvasLeft, 'left');
  bindDrawCanvasEvents(drawCanvasRight, 'right');

  btnReaderDraw.addEventListener('click', () => {
    state.drawMode = !state.drawMode;
    annotationPalette.style.display = state.drawMode ? 'flex' : 'none';
    btnReaderDraw.classList.toggle('mono-btn-solid', state.drawMode);
    btnReaderDraw.classList.toggle('mono-btn', !state.drawMode);
    if (!state.drawMode) {
      state.selectedIndex = -1;
      activeResizeHandle = null;
      hideSelectionFloatingBar();
    }
    syncDrawCanvasTouchPolicy();
    redrawAnnotations();
  });

  btnPencilOnly.addEventListener('click', () => {
    state.pencilOnly = !state.pencilOnly;
    btnPencilOnly.classList.toggle('mono-btn-solid', state.pencilOnly);
    btnPencilOnly.classList.toggle('mono-btn', !state.pencilOnly);
    document.getElementById('label-pencil-only').textContent = state.pencilOnly ? 'Pencil Only' : 'Pencil + Touch';
    syncDrawCanvasTouchPolicy();
    showToast(state.pencilOnly ? 'Apple Pencil only writes • Fingers scroll and zoom' : 'Drawing enabled with finger as well');
  });

  document.querySelectorAll('.tool-btn').forEach((btn) => {
    btn.addEventListener('click', () => {
      state.activeStamp = null;
      state.tool = btn.dataset.tool;
      if (state.tool !== 'select') {
        state.selectedIndex = -1;
        activeResizeHandle = null;
        hideSelectionFloatingBar();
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
    const pane = state.activePane || 'left';
    const strokesArr = getStrokesForPane(pane);
    if (state.selectedIndex < 0 || !strokesArr[state.selectedIndex]) return;
    const item = strokesArr[state.selectedIndex];
    item.color = color;
    showSelectionFloatingBar(getItemBounds(item), item, pane);
    redrawAnnotations();
    await saveCurrentPageAnnotations(pane);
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
      activeResizeHandle = null;
      hideSelectionFloatingBar();
      updateToolButtonsUI();
    });
  });

  async function resizeSelectedStamp(delta) {
    const pane = state.activePane || 'left';
    const strokesArr = getStrokesForPane(pane);
    if (state.selectedIndex < 0) return;
    const item = strokesArr[state.selectedIndex];
    if (!item || (item.type !== 'stamp' && item.type !== 'text')) return;
    const next = Math.max(8, Math.min(44, (item.fontSize || 16) + delta));
    item.fontSize = next;
    state.stampSize = next;
    showSelectionFloatingBar(getItemBounds(item), item, pane);
    redrawAnnotations();
    await saveCurrentPageAnnotations(pane);
  }
  document.getElementById('btn-sel-smaller').addEventListener('click', () => resizeSelectedStamp(-2));
  document.getElementById('btn-sel-larger').addEventListener('click', () => resizeSelectedStamp(2));

  async function adjustSelectedLength(delta) {
    const pane = state.activePane || 'left';
    const strokesArr = getStrokesForPane(pane);
    if (state.selectedIndex < 0) return;
    const item = strokesArr[state.selectedIndex];
    if (!item) return;

    if (item.type === 'line' && item.points?.length >= 2) {
      const p0 = item.points[0];
      const p1 = item.points[1];
      const dx = p1.x - p0.x;
      const dy = p1.y - p0.y;
      const len = Math.hypot(dx, dy) || 0.05;
      const nextLen = Math.max(0.02, len + delta);
      const scale = nextLen / len;
      item.points[1] = {
        x: Math.min(0.99, Math.max(0.01, p0.x + dx * scale)),
        y: Math.min(0.99, Math.max(0.01, p0.y + dy * scale))
      };
    } else if (item.type === 'cresc' || item.type === 'dim') {
      ensureHairpinMetrics(item);
      const dir = item.x2 >= item.x1 ? 1 : -1;
      const currLen = Math.abs(item.x2 - item.x1);
      const nextLen = Math.max(0.025, currLen + delta);
      item.x2 = Math.min(0.99, Math.max(0.01, item.x1 + dir * nextLen));
      updateHairpinPoints(item);
    } else {
      return;
    }

    showSelectionFloatingBar(getItemBounds(item), item, pane);
    redrawAnnotations();
    await saveCurrentPageAnnotations(pane);
  }

  async function adjustSelectedHairpinHeight(delta) {
    const pane = state.activePane || 'left';
    const strokesArr = getStrokesForPane(pane);
    if (state.selectedIndex < 0) return;
    const item = strokesArr[state.selectedIndex];
    if (!item || (item.type !== 'cresc' && item.type !== 'dim')) return;

    ensureHairpinMetrics(item);
    item.spread = Math.min(0.045, Math.max(0.003, item.spread + delta));
    updateHairpinPoints(item);
    showSelectionFloatingBar(getItemBounds(item), item, pane);
    redrawAnnotations();
    await saveCurrentPageAnnotations(pane);
  }

  document.getElementById('btn-sel-shorter')?.addEventListener('click', () => adjustSelectedLength(-0.025));
  document.getElementById('btn-sel-longer')?.addEventListener('click', () => adjustSelectedLength(0.025));
  document.getElementById('btn-sel-narrower')?.addEventListener('click', () => adjustSelectedHairpinHeight(-0.002));
  document.getElementById('btn-sel-wider')?.addEventListener('click', () => adjustSelectedHairpinHeight(0.002));

  document.getElementById('btn-sel-duplicate').addEventListener('click', async () => {
    const pane = state.activePane || 'left';
    const strokesArr = getStrokesForPane(pane);
    if (state.selectedIndex < 0 || !strokesArr[state.selectedIndex]) return;
    const copy = JSON.parse(JSON.stringify(strokesArr[state.selectedIndex]));
    if (copy.type === 'stamp' || copy.type === 'jump' || copy.type === 'text') {
      copy.x = Math.min(0.95, copy.x + 0.03);
      copy.y = Math.min(0.95, copy.y + 0.03);
    } else if (copy.type === 'cresc' || copy.type === 'dim') {
      ensureHairpinMetrics(copy);
      copy.x1 = Math.min(0.96, copy.x1 + 0.03);
      copy.x2 = Math.min(0.98, copy.x2 + 0.03);
      copy.y = Math.min(0.96, copy.y + 0.03);
      updateHairpinPoints(copy);
    } else {
      for (const p of copy.points || []) {
        p.x = Math.min(0.98, p.x + 0.03);
        p.y = Math.min(0.98, p.y + 0.03);
      }
    }
    strokesArr.push(copy);
    state.selectedIndex = strokesArr.length - 1;
    showSelectionFloatingBar(getItemBounds(copy), copy, pane);
    redrawAnnotations();
    await saveCurrentPageAnnotations(pane);
  });

  document.getElementById('btn-sel-delete').addEventListener('click', async () => {
    const pane = state.activePane || 'left';
    const strokesArr = getStrokesForPane(pane);
    if (state.selectedIndex < 0) return;
    strokesArr.splice(state.selectedIndex, 1);
    state.selectedIndex = -1;
    activeResizeHandle = null;
    hideSelectionFloatingBar();
    redrawAnnotations();
    await saveCurrentPageAnnotations(pane);
  });

  document.getElementById('btn-undo').addEventListener('click', async () => {
    const pane = state.activePane || 'left';
    const strokesArr = getStrokesForPane(pane);
    if (!strokesArr.length) return;
    getRedoForPane(pane).push(strokesArr.pop());
    state.selectedIndex = -1;
    activeResizeHandle = null;
    hideSelectionFloatingBar();
    redrawAnnotations();
    await saveCurrentPageAnnotations(pane);
  });

  document.getElementById('btn-clear-page').addEventListener('click', () => {
    const pane = state.activePane || 'left';
    const strokesArr = getStrokesForPane(pane);
    if (!strokesArr.length) return;
    openConfirmModal(
      'Clear Page Annotations',
      `Delete all annotations and stamps on the ${state.twoPageMode ? (pane === 'right' ? 'right' : 'left') : 'current'} page?`,
      async () => {
        setStrokesForPane(pane, []);
        setRedoForPane(pane, []);
        state.selectedIndex = -1;
        activeResizeHandle = null;
        hideSelectionFloatingBar();
        redrawAnnotations();
        await saveCurrentPageAnnotations(pane);
        showToast('Page annotations cleared');
      }
    );
  });

  document.getElementById('btn-reader-export-pdf').addEventListener('click', async () => {
    const ctx = getCurrentPageContextFn ? getCurrentPageContextFn('left') : null;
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
