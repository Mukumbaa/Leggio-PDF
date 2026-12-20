import { FULL_PAGE_CROP, getActiveCropForPage, state, toStoredCropPoint } from './state.js';
import { openConfirmModal, showToast } from './ui.js';
import {
  DEFAULT_HAIRPIN_SPREAD,
  ensureHairpinMetrics,
  getBarreMinLength,
  getCurrentHalfSplitRatio,
  getItemBounds,
  getJumpPinKey,
  getNormalizedPoint,
  getRedoForPane,
  getStrokesForPane,
  hitTestSelectionHandle,
  hitTestStroke,
  isHalfSplitActive,
  setRedoForPane,
  setStrokesForPane,
  updateHairpinPoints
} from './annotations/geometry.js';
import {
  hideSelectionFloatingBar,
  redrawAnnotations,
  saveCurrentPageAnnotations,
  setPageContextProvider,
  showSelectionFloatingBar,
  syncDrawCanvasTouchPolicy
} from './annotations/canvas.js';
import {
  executeJumpPinNavigation,
  initJumpPins,
  tryTriggerJumpPinAtClientPoint
} from './annotations/jump-pins.js';
import { initTextNoteModal } from './annotations/text-modal.js';
import { initBarreModal } from './annotations/barre-modal.js';
import { initPdfExport } from './annotations/export-pdf.js';

export {
  syncDrawCanvasTouchPolicy,
  hideSelectionFloatingBar,
  showSelectionFloatingBar,
  redrawAnnotations,
  saveCurrentPageAnnotations,
  executeJumpPinNavigation,
  tryTriggerJumpPinAtClientPoint
};

let isStylusActive = false;
let activeResizeHandle = null;
let eraserDirty = false;
let lastHiddenToastAt = 0;

function notifyAnnotationsHidden() {
  const now = Date.now();
  if (now - lastHiddenToastAt > 1200) {
    lastHiddenToastAt = now;
    showToast('Annotations are hidden — turn off "Hide Notes" to edit');
  }
}

export function syncHideAnnotationsButtonUI() {
  const btn = document.getElementById('btn-toggle-hide-annotations');
  const lbl = document.getElementById('label-hide-annotations');
  if (!btn) return;
  const hidden = !!state.hideAnnotations;
  btn.classList.toggle('mono-btn-solid', hidden);
  btn.classList.toggle('mono-btn', !hidden);
  btn.querySelector('.icon-notes-visible')?.classList.toggle('hidden', hidden);
  btn.querySelector('.icon-notes-hidden')?.classList.toggle('hidden', !hidden);
  if (lbl) lbl.textContent = hidden ? 'Notes Hidden' : 'Hide Notes';
}

export function resetAnnotationInteractionState({ exitDrawMode = true } = {}) {
  const hadSelection = state.selectedIndex >= 0;
  state.isDrawing = false;
  state.isDraggingSelection = false;
  state.currentStroke = null;
  state.selectedIndex = -1;
  state.dragLastNorm = null;
  state.dragMoved = false;
  state.activePane = 'left';
  activeResizeHandle = null;
  isStylusActive = false;
  hideSelectionFloatingBar();

  if (exitDrawMode && state.drawMode) {
    state.drawMode = false;
    const annotationPalette = document.getElementById('annotation-palette');
    const btnReaderDraw = document.getElementById('btn-reader-draw');
    if (annotationPalette) annotationPalette.style.display = 'none';
    if (btnReaderDraw) {
      btnReaderDraw.classList.remove('mono-btn-solid');
      btnReaderDraw.classList.add('mono-btn');
    }
  }
  syncDrawCanvasTouchPolicy();
  if (hadSelection && document.getElementById('view-reader')?.style.display !== 'none') {
    redrawAnnotations();
  }
}

export function initAnnotations({ getCurrentPageContext }) {
  setPageContextProvider(getCurrentPageContext);
  function getCropForPane(pane) {
    const ctx = getCurrentPageContext ? getCurrentPageContext(pane) : null;
    return ctx?.score ? getActiveCropForPage(ctx.score, ctx.realPage) : FULL_PAGE_CROP;
  }
  function mapRawPointForPane(rawPt, pane) {
    if (pane === 'next-half' && isHalfSplitActive() && state.halfSplitTopBox && !state.halfSplitTopBox.isDefault) {
      const b = state.halfSplitTopBox;
      return {
        x: Math.min(1, Math.max(0, (rawPt.x - b.xRatio) / b.wRatio)),
        y: Math.min(1, Math.max(0, rawPt.y / b.hRatio))
      };
    }
    return rawPt;
  }
  function getPinKeyForItem(pane, item) {
    if (!item || item.type !== 'jump') return null;
    const ctxPage = getCurrentPageContext ? getCurrentPageContext(pane) : null;
    return ctxPage?.score ? getJumpPinKey(ctxPage.score.id, ctxPage.realPage, item) : null;
  }
  state.activePane = state.activePane || 'left';
  state.strokesRight = state.strokesRight || [];
  state.strokesNextHalf = state.strokesNextHalf || [];
  state.redoStackRight = state.redoStackRight || [];

  const drawCanvasLeft = document.getElementById('draw-canvas');
  const drawCanvasRight = document.getElementById('draw-canvas-right');
  const annotationPalette = document.getElementById('annotation-palette');
  const btnReaderDraw = document.getElementById('btn-reader-draw');
  const btnPencilOnly = document.getElementById('btn-pencil-only');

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

  const { openJumpPinModal, openEditJumpPinModal } = initJumpPins({
    getCurrentPageContext,
    onPinPlaced: async (pane) => {
      updateToolButtonsUI();
      await saveCurrentPageAnnotations(pane);
    }
  });

  const { openTextNoteModal, openEditTextNoteModal } = initTextNoteModal({
    onTextAdded: async (pane, newIndex, newItem) => {
      updateToolButtonsUI();
      state.selectedIndex = newIndex;
      showSelectionFloatingBar(getItemBounds(newItem), newItem, pane);
      redrawAnnotations();
      await saveCurrentPageAnnotations(pane);
    }
  });

  const { openBarreModal, openEditBarreModal } = initBarreModal({
    onBarreSaved: async (pane, targetIndex, targetItem) => {
      updateToolButtonsUI();
      state.selectedIndex = targetIndex;
      showSelectionFloatingBar(getItemBounds(targetItem), targetItem, pane);
      redrawAnnotations();
      await saveCurrentPageAnnotations(pane);
    }
  });

  initPdfExport({ getCurrentPageContext });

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
    if (!isStylusActive) return;
    if (!e || e.pointerType === 'pen' || !hasStylusTouch(e)) {
      isStylusActive = false;
      requestAnimationFrame(() => syncDrawCanvasTouchPolicy());
    }
  }
  window.addEventListener('pointerup', resetStylusState, true);
  window.addEventListener('pointercancel', resetStylusState, true);

  function resolveEffectivePane(basePane, pt) {
    if (basePane === 'left' && isHalfSplitActive() && pt.y < getCurrentHalfSplitRatio()) {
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
      if (state.hideAnnotations) {
        e.preventDefault();
        notifyAnnotationsHidden();
        return;
      }
      e.preventDefault();

      const rawPt = getNormalizedPoint(e, canvasEl); 
      const pane = resolveEffectivePane(basePane, rawPt);
      const pt = toStoredCropPoint(mapRawPointForPane(rawPt, pane), getCropForPane(pane));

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

      if (state.tool === 'barre' && !state.activeStamp) {
        openBarreModal(pane, pt);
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

        const ctxPage = getCurrentPageContext ? getCurrentPageContext(pane) : null;
        const hit = hitTestStroke(pt, strokesArr, ctxPage?.score?.id, ctxPage?.realPage);
        state.selectedIndex = hit;
        activeResizeHandle = null;
        if (hit >= 0) {
          state.isDraggingSelection = true;
          state.dragLastNorm = pt;
          state.dragMoved = false;
          const hitItem = strokesArr[hit];
          const pinKey =
            hitItem.type === 'jump' && ctxPage?.score
              ? getJumpPinKey(ctxPage.score.id, ctxPage.realPage, hitItem)
              : null;
          showSelectionFloatingBar(getItemBounds(hitItem, pinKey), hitItem, pane);
        } else {
          hideSelectionFloatingBar();
        }
        redrawAnnotations();
        return;
      }

      if (state.tool === 'eraser') {
        const ctxPage = getCurrentPageContext ? getCurrentPageContext(pane) : null;
        const hit = hitTestStroke(pt, strokesArr, ctxPage?.score?.id, ctxPage?.realPage);
        eraserDirty = hit >= 0;
        if (hit >= 0) {
          eraserDirty = true;
          strokesArr.splice(hit, 1);
          setRedoForPane(pane, []);
          redrawAnnotations();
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
      if (!state.drawMode || state.hideAnnotations) return;
      const pane = state.activePane || basePane;
      if (basePane === 'right' && pane !== 'right') return;
      if (basePane === 'left' && pane === 'right') return;
      if (state.pencilOnly && e.pointerType === 'touch') return;

      const strokesArr = getStrokesForPane(pane);
      const pt = getNormalizedPoint(e, canvasEl, getCropForPane(pane));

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
          } else if (activeResizeHandle === 'barre-end' && item.type === 'barre') {
            const minLen = getBarreMinLength(item);
            item.length = Math.max(0.03, Math.min(0.99 - item.x, Math.max(minLen, pt.x - item.x)));
          }
          showSelectionFloatingBar(getPinKeyForItem(pane, item), item, pane);
          redrawAnnotations();
          return;
        }

        const dx = pt.x - state.dragLastNorm.x;
        const dy = pt.y - state.dragLastNorm.y;
        state.dragLastNorm = pt;
        state.dragMoved = true;

        if (item.type === 'stamp' || item.type === 'jump' || item.type === 'text' || item.type === 'barre') {
          item.x = Math.min(0.98, Math.max(0.02, item.x + dx));
          item.y = Math.min(0.98, Math.max(0.02, item.y + dy));
          if (item.type === 'barre' && item.hasLine) {
            item.length = Math.max(0.03, Math.min(0.99 - item.x, item.length || 0.12));
          }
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
        if (!state.activeStamp) showSelectionFloatingBar(getPinKeyForItem(pane, item), item, pane);
        redrawAnnotations();
        return;
      }

      if (!state.isDrawing) return;
      e.preventDefault();

      if (state.tool === 'eraser') {
        const ctxPage = getCurrentPageContext ? getCurrentPageContext(pane) : null;
        const hit = hitTestStroke(pt, strokesArr, ctxPage?.score?.id, ctxPage?.realPage);
        if (hit >= 0) {
          strokesArr.splice(hit, 1);
          setRedoForPane(pane, []);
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
        const shouldSave = state.tool !== 'eraser' || eraserDirty;
        eraserDirty = false;
        if (state.currentStroke && state.currentStroke.startPt) {
          delete state.currentStroke.startPt;
        }
        state.currentStroke = null;
        if (shouldSave) {
          await saveCurrentPageAnnotations(pane);
        }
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

  document.getElementById('btn-toggle-hide-annotations')?.addEventListener('click', () => {
    state.hideAnnotations = !state.hideAnnotations;
    if (state.hideAnnotations) {
      state.selectedIndex = -1;
      activeResizeHandle = null;
      state.isDrawing = false;
      state.isDraggingSelection = false;
      state.currentStroke = null;
      hideSelectionFloatingBar();
    }
    syncHideAnnotationsButtonUI();
    redrawAnnotations();
    showToast(
      state.hideAnnotations
        ? 'Annotations hidden (not saved • pedal jumps active)'
        : 'Annotations visible'
    );
  });
  syncHideAnnotationsButtonUI();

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
    showSelectionFloatingBar(getItemBounds(item, getPinKeyForItem(pane, item)), item, pane);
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
    if (!item || (item.type !== 'stamp' && item.type !== 'text' && item.type !== 'barre')) return;
    const next = Math.max(8, Math.min(44, (item.fontSize || 16) + delta));
    item.fontSize = next;
    state.stampSize = next;
    if (item.type === 'barre' && item.hasLine) {
      item.length = Math.min(0.99 - item.x, Math.max(getBarreMinLength(item), item.length || 0.12));
    }
    showSelectionFloatingBar(getItemBounds(item, getPinKeyForItem(pane, item)), item, pane);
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
    } else if (item.type === 'barre' && item.hasLine) {
      const minLen = getBarreMinLength(item);
      const currLen = Math.max(minLen, item.length || 0.12);
      item.length = Math.max(0.03, Math.min(0.99 - item.x, Math.max(minLen, currLen + delta)));
    } else {
      return;
    }

    showSelectionFloatingBar(getItemBounds(item, getPinKeyForItem(pane, item)), item, pane);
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
    showSelectionFloatingBar(getItemBounds(item, getPinKeyForItem(pane, item)), item, pane);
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
    if (copy.type === 'stamp' || copy.type === 'jump' || copy.type === 'text' || copy.type === 'barre') {
      copy.x = Math.min(0.95, copy.x + 0.03);
      copy.y = Math.min(0.95, copy.y + 0.03);
      if (copy.type === 'jump') {
        copy.id = 'jp_' + Date.now() + '_' + Math.random().toString(36).slice(2, 6);
      } else if (copy.type === 'barre' && copy.hasLine) {
        copy.length = Math.max(0.03, Math.min(0.99 - copy.x, copy.length || 0.12));
      }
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
    showSelectionFloatingBar(getPinKeyForItem(pane, copy), copy, pane);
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

  document.getElementById('btn-sel-edit')?.addEventListener('click', () => {
    const pane = state.activePane || 'left';
    const strokesArr = getStrokesForPane(pane);
    if (state.selectedIndex < 0) return;
    const item = strokesArr[state.selectedIndex];
    if (!item) return;
    if (item.type === 'jump') {
      openEditJumpPinModal(pane, state.selectedIndex);
    } else if (item.type === 'barre') {
      openEditBarreModal(pane, state.selectedIndex);
    } else if (item.type === 'text') {
      openEditTextNoteModal(pane, state.selectedIndex);
    }
  });

  document.getElementById('btn-undo').addEventListener('click', async () => {
    if (state.hideAnnotations) {
      notifyAnnotationsHidden();
      return;
    }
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
    if (state.hideAnnotations) {
      notifyAnnotationsHidden();
      return;
    }
    const pane = state.activePane || 'left';
    const strokesArr = getStrokesForPane(pane);
    if (!strokesArr.length) return;
    const paneLabel = state.twoPageMode
      ? (pane === 'right' ? 'right' : 'left')
      : pane === 'next-half'
        ? 'top half (next)'
        : 'current';
    openConfirmModal(
      'Clear Page Annotations',
      `Delete all annotations and stamps on the ${paneLabel} page?`,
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
}
