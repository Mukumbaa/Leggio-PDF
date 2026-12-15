import { state } from '../state.js';
import { showToast } from '../ui.js';
import {
  escapeHtmlAttr,
  formatJumpBadgeText,
  getJumpPinHalfDimensions,
  getStrokesForPane,
  isHalfSplitActive,
  setRedoForPane
} from './geometry.js';

let pendingJumpPlacement = null;
let jumpReturnTimer = null;
let jumpReturnTargetPage = null;

export function hideJumpReturnBadge() {
  if (jumpReturnTimer) {
    clearTimeout(jumpReturnTimer);
    jumpReturnTimer = null;
  }
  jumpReturnTargetPage = null;
  const badge = document.getElementById('jump-return-badge');
  if (badge) badge.style.display = 'none';
}

export function showJumpReturnBadge(originPage) {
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
    showToast(pin.text ? `Jump (${pin.text}) → Page ${destinationPage}` : `Jump → Page ${destinationPage}`);
  } else {
    window.dispatchEvent(
      new CustomEvent('leggio:jump-page', {
        detail: { targetPage: destinationPage, originPage, label: pin.text || '' }
      })
    );
  }
  showJumpReturnBadge(originPage);
  return true;
}

export function areJumpPinsInteractive() {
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
  if (container && !container.dataset.pinInit) {
    container.style.cssText = 'position: absolute; inset: 0; pointer-events: none; z-index: 25;';
    container.dataset.pinInit = '1';
  }
  return container;
}

export function syncJumpPinHitButtonsForPane(pane, strokesArr) {
  const container = ensureJumpPinContainer(pane);
  if (!container) return;

  if (!areJumpPinsInteractive()) {
    if (container.dataset.pinsSig !== '') {
      container.dataset.pinsSig = '';
      if (container.childElementCount > 0) container.innerHTML = '';
    }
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
    if (container.dataset.pinsSig !== '') {
      container.dataset.pinsSig = '';
      if (container.childElementCount > 0) container.innerHTML = '';
    }
    return;
  }

  const sig = pins
    .map((p) => `${p.x.toFixed(4)}_${p.y.toFixed(4)}_${p.targetPage}_${p.text || ''}_${p.color || ''}`)
    .join('|');
  if (container.dataset.pinsSig === sig) return;
  container.dataset.pinsSig = sig;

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
    let downPt = null;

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
      downPt = { x: e.clientX, y: e.clientY };
    });
    btn.addEventListener('pointerup', (e) => {
      if (e.button !== undefined && e.button !== 0) return;
      if (downPt && Math.hypot(e.clientX - downPt.x, e.clientY - downPt.y) > 12) {
        downPt = null;
        return;
      }
      downPt = null;
      fireJump(e);
    });
    btn.addEventListener('click', fireJump);
  });
}

export function initJumpPins({ getCurrentPageContext, onPinPlaced }) {
  const modalJumpPin = document.getElementById('modal-jump-pin');
  const modalBackdrop = document.getElementById('modal-backdrop');
  const jumpPageInput = document.getElementById('jump-target-page-input');
  const jumpLabelInput = document.getElementById('jump-label-input');

  const returnBadge = document.getElementById('jump-return-badge');
  if (returnBadge) {
    let lastReturnAt = 0;
    let returnDownPt = null;

    const fireReturnJump = (e) => {
      e.preventDefault();
      e.stopPropagation();
      if (Date.now() - lastReturnAt < 350) return;
      lastReturnAt = Date.now();
      const target = jumpReturnTargetPage;
      hideJumpReturnBadge();
      if (target && typeof window.__leggioGoToPage === 'function') {
        window.__leggioGoToPage(target);
        showToast(`Returned to Page ${target}`);
      }
    };

    returnBadge.addEventListener('touchstart', (e) => e.stopPropagation(), { passive: true });
    returnBadge.addEventListener('touchend', (e) => e.stopPropagation(), { passive: true });
    returnBadge.addEventListener('pointerdown', (e) => {
      e.stopPropagation();
      returnDownPt = { x: e.clientX, y: e.clientY };
    });
    returnBadge.addEventListener('pointerup', (e) => {
      e.stopPropagation();
      if (e.button !== undefined && e.button !== 0) return;
      if (returnDownPt && Math.hypot(e.clientX - returnDownPt.x, e.clientY - returnDownPt.y) > 12) {
        returnDownPt = null;
        return;
      }
      returnDownPt = null;
      fireReturnJump(e);
    });
    returnBadge.addEventListener('click', fireReturnJump);
  }

  ['btn-prev-page', 'btn-next-page', 'reader-page-slider', 'btn-back-library'].forEach((id) => {
    document.getElementById(id)?.addEventListener('pointerdown', hideJumpReturnBadge);
  });

  function closeJumpPinModal() {
    jumpPageInput?.blur();
    jumpLabelInput?.blur();
    if (modalJumpPin) modalJumpPin.style.display = 'none';
    if (modalBackdrop) modalBackdrop.style.display = 'none';
    pendingJumpPlacement = null;
  }

  function openJumpPinModal(pane, pt) {
    pendingJumpPlacement = { pane, pt };
    const ctx = getCurrentPageContext ? getCurrentPageContext(pane) : null;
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
          return `<button type="button" data-fav-jump-page="${targetReaderPage}" data-fav-jump-label="${escapeHtmlAttr(lbl)}" class="mono-btn px-2.5 py-1 rounded-lg text-[11px] font-semibold">&#9733; ${escapeHtmlAttr(lbl)} (p.${targetReaderPage})</button>`;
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

  modalBackdrop?.addEventListener('click', () => {
    if (pendingJumpPlacement) closeJumpPinModal();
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
    if (onPinPlaced) await onPinPlaced(pane);
    showToast(`Jump button placed → Page ${targetPage}`);
  });

  return { openJumpPinModal, closeJumpPinModal };
}
