import { focusReaderPedalInput } from '../pedal.js';
import { FULL_PAGE_CROP, getActiveCropForPage, state, toStoredCropPoint, toVisibleCropPoint } from '../state.js';
import { refreshIosStatusBarStrip, showToast } from '../ui.js';
import {
  escapeHtmlAttr,
  formatJumpBadgeText,
  getCurrentHalfSplitRatio,
  getJumpPinHalfDimensions,
  getJumpPinKey,
  getJumpPinStatus,
  getStrokesForPane,
  isHalfSplitActive,
  setRedoForPane
} from './geometry.js';

let getCurrentPageContextFn = null;
let pendingJumpPlacement = null;
let jumpReturnTimer = null;
let jumpReturnTargetPage = null;


export function getJumpPinVisiblePoint(pin, score, realPage) {
  const crop = score ? getActiveCropForPage(score, realPage) : FULL_PAGE_CROP;
  return toVisibleCropPoint({ x: pin.x, y: pin.y }, crop);
}

export function isJumpPinEligibleInNextHalfSplit(pin, score, realPage, splitRatio = 0.5) {
  if (!pin || pin.type !== 'jump' || !pin.pedalEnabled) return false;
  if (pin.pedalHalfBehavior === 'full-page') return false;
  return getJumpPinVisiblePoint(pin, score, realPage).y < splitRatio;
}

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

export function resolveDestinationResolution(pin, sourceScore = null) {
  const realTargetPage = parseInt(pin?.targetPage, 10) || 1;
  const fallbackCtx = getCurrentPageContextFn ? getCurrentPageContextFn('left') : null;
  const scoreId = (sourceScore && sourceScore.id) || pin?.targetScoreId || fallbackCtx?.score?.id || null;

  if (state.activeSetlist && Array.isArray(state.virtualPages) && state.virtualPages.length > 0 && scoreId) {
    const currentIdx = Math.min(Math.max(0, (state.pageNum || 1) - 1), state.virtualPages.length - 1);

    // 1. Search within the current contiguous excerpt of this score first
    let blockStart = currentIdx;
    while (blockStart > 0 && state.virtualPages[blockStart - 1]?.scoreId === scoreId) {
      blockStart--;
    }
    let blockEnd = currentIdx;
    while (blockEnd < state.virtualPages.length - 1 && state.virtualPages[blockEnd + 1]?.scoreId === scoreId) {
      blockEnd++;
    }
    for (let i = blockStart; i <= blockEnd; i++) {
      if (state.virtualPages[i].realPage === realTargetPage) {
        return { found: true, readerPage: i + 1, realTargetPage };
      }
    }

    // 2. Fallback: search anywhere else in the setlist for the same score + realPage
    const anyIdx = state.virtualPages.findIndex(
      (vp) => vp.scoreId === scoreId && vp.realPage === realTargetPage
    );
    if (anyIdx >= 0) {
      return { found: true, readerPage: anyIdx + 1, realTargetPage };
    }

    return { found: false, readerPage: null, realTargetPage };
  }

  const total = Math.max(1, state.totalPages || 1);
  return {
    found: true,
    readerPage: Math.min(total, Math.max(1, realTargetPage)),
    realTargetPage
  };
}

export function resolveDestinationReaderPage(pin, sourceScore = null) {
  const res = resolveDestinationResolution(pin, sourceScore);
  if (res.found) return res.readerPage;
  if (state.activeSetlist) {
    showToast(`Jump p.${res.realTargetPage} non risolto nella setlist`);
    return state.pageNum || 1;
  }
  const total = Math.max(1, state.totalPages || 1);
  return Math.min(total, Math.max(1, res.realTargetPage));
}

export function executeJumpPinNavigation(pin, { silentToast = false, sourceScore = null } = {}) {
  if (!pin || !pin.targetPage) return false;
  const originPage = state.pageNum || 1;
  const resolution = resolveDestinationResolution(pin, sourceScore);

  if (!resolution.found) {
    showToast(`Page ${resolution.realTargetPage} of this score is not in the current setlist`);
    return false;
  }

  const destinationPage = resolution.readerPage;
  const destLabel =
    state.activeSetlist && destinationPage !== resolution.realTargetPage
      ? `Page ${resolution.realTargetPage} (Setlist p.${destinationPage})`
      : `Page ${destinationPage}`;

  if (destinationPage === originPage && !state.halfPageOffset) {
    if (!silentToast) showToast(`Already on ${destLabel}`);
    return true;
  }

  if (typeof window.__leggioGoToPage === 'function') {
    window.__leggioGoToPage(destinationPage);
    if (!silentToast) {
      showToast(pin.text ? `Jump (${pin.text}) → ${destLabel}` : `Jump → ${destLabel}`);
    }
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
  if (state.hideAnnotations) return false;
  if (!state.drawMode) return true;
  if (state.activeStamp) return false;
  return !['select', 'eraser', 'jump', 'text', 'barre'].includes(state.tool);
}

export function tryTriggerJumpPinAtClientPoint(clientX, clientY) {
  if (state.hideAnnotations || !areJumpPinsInteractive()) return false;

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

      const split = isHalfSplitActive();
      const splitRatio = split ? getCurrentHalfSplitRatio() : 0.5;
      const inTopHalf = split && ny < splitRatio;
      const ctxMain = getCurrentPageContextFn ? getCurrentPageContextFn(inTopHalf ? 'next-half' : 'left') : null;
      const crop = ctxMain?.score ? getActiveCropForPage(ctxMain.score, ctxMain.realPage) : FULL_PAGE_CROP;
      const cw = Math.max(0.05, crop.right - crop.left);
      const ch = Math.max(0.05, crop.bottom - crop.top);
      let mappedNx = nx;
      let mappedNy = ny;
      if (inTopHalf && state.halfSplitTopBox && !state.halfSplitTopBox.isDefault) {
        const b = state.halfSplitTopBox;
        mappedNx = Math.min(1, Math.max(0, (nx - b.xRatio) / b.wRatio));
        mappedNy = Math.min(1, Math.max(0, ny / b.hRatio));
      }
      const storedPt = toStoredCropPoint({ x: mappedNx, y: mappedNy }, crop);

      const strokesToCheck = split
        ? inTopHalf
          ? (state.strokesNextHalf || []).filter(
              (it) => it && it.type === 'jump' && toVisibleCropPoint({ x: it.x, y: it.y }, crop).y < splitRatio
            )
          : (state.strokes || []).filter(
              (it) => it && it.type === 'jump' && toVisibleCropPoint({ x: it.x, y: it.y }, crop).y >= splitRatio
            )
        : (state.strokes || []).filter((it) => it && it.type === 'jump');

      for (let i = strokesToCheck.length - 1; i >= 0; i--) {
        const item = strokesToCheck[i];
        const pinKey = ctxMain?.score ? getJumpPinKey(ctxMain.score.id, ctxMain.realPage, item) : null;
        const { hw, hh } = getJumpPinHalfDimensions(item, pinKey);
        if (
          Math.abs(storedPt.x - item.x) <= (hw + 0.015) * cw &&
          Math.abs(storedPt.y - item.y) <= (hh + 0.012) * ch
        ) {
          return executeJumpPinNavigation(item, { sourceScore: ctxMain?.score || null });
        }
      }
    }
  }

  if (state.twoPageMode) {
    const rightCanvas = document.getElementById('draw-canvas-right');
    const rightStrokes = getStrokesForPane('right');
    const rightCtx = getCurrentPageContextFn ? getCurrentPageContextFn('right') : null;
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
        const crop = rightCtx?.score ? getActiveCropForPage(rightCtx.score, rightCtx.realPage) : FULL_PAGE_CROP;
        const cw = Math.max(0.05, crop.right - crop.left);
        const ch = Math.max(0.05, crop.bottom - crop.top);
        const storedPt = toStoredCropPoint({ x: nx, y: ny }, crop);

        for (let i = rightStrokes.length - 1; i >= 0; i--) {
          const item = rightStrokes[i];
          if (!item || item.type !== 'jump') continue;
          const pinKey = rightCtx?.score ? getJumpPinKey(rightCtx.score.id, rightCtx.realPage, item) : null;
          const { hw, hh } = getJumpPinHalfDimensions(item, pinKey);
          if (
            Math.abs(storedPt.x - item.x) <= (hw + 0.015) * cw &&
            Math.abs(storedPt.y - item.y) <= (hh + 0.012) * ch
          ) {
            return executeJumpPinNavigation(item, { sourceScore: rightCtx?.score || null });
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

  if (state.hideAnnotations || !areJumpPinsInteractive()) {
    if (container.dataset.pinsSig !== '') {
      container.dataset.pinsSig = '';
      if (container.childElementCount > 0) container.innerHTML = '';
    }
    return;
  }

  let entries = [];
  if (pane === 'left' && isHalfSplitActive()) {
    const splitRatio = getCurrentHalfSplitRatio();
    const nextCtx = getCurrentPageContextFn ? getCurrentPageContextFn('next-half') : null;
    const leftCtx = getCurrentPageContextFn ? getCurrentPageContextFn('left') : null;
    const nextCrop = nextCtx?.score ? getActiveCropForPage(nextCtx.score, nextCtx.realPage) : FULL_PAGE_CROP;
    const leftCrop = leftCtx?.score ? getActiveCropForPage(leftCtx.score, leftCtx.realPage) : FULL_PAGE_CROP;
    const topPins = (state.strokesNextHalf || [])
      .filter(
        (it) =>
          it &&
          it.type === 'jump' &&
          toVisibleCropPoint({ x: it.x, y: it.y }, nextCrop).y < splitRatio
      )
      .map((pin) => ({
        pin,
        score: nextCtx?.score || null,
        pinKey: nextCtx?.score ? getJumpPinKey(nextCtx.score.id, nextCtx.realPage, pin) : null,
        crop: nextCrop,
        isTopHalf: true
      }));
    const bottomPins = (state.strokes || [])
      .filter(
        (it) =>
          it &&
          it.type === 'jump' &&
          toVisibleCropPoint({ x: it.x, y: it.y }, leftCrop).y >= splitRatio
      )
      .map((pin) => ({
        pin,
        score: leftCtx?.score || null,
        pinKey: leftCtx?.score ? getJumpPinKey(leftCtx.score.id, leftCtx.realPage, pin) : null,
        crop: leftCrop,
        isTopHalf: false
      }));
    entries = [...topPins, ...bottomPins];
  } else {
    const ctx = getCurrentPageContextFn ? getCurrentPageContextFn(pane) : null;
    entries = strokesArr
      .filter((it) => it && it.type === 'jump')
      .map((pin) => ({
        pin,
        score: ctx?.score || null,
        pinKey: ctx?.score ? getJumpPinKey(ctx.score.id, ctx.realPage, pin) : null,
        crop: ctx?.score ? getActiveCropForPage(ctx.score, ctx.realPage) : FULL_PAGE_CROP,
        isTopHalf: false
      }));
  }

  if (!entries.length) {
    if (container.dataset.pinsSig !== '') {
      container.dataset.pinsSig = '';
      if (container.childElementCount > 0) container.innerHTML = '';
    }
    return;
  }

  const enriched = entries.map(({ pin, score, pinKey, crop, isTopHalf }) => {
    let visPos = toVisibleCropPoint({ x: pin.x, y: pin.y }, crop);
    if (isTopHalf && state.halfSplitTopBox && !state.halfSplitTopBox.isDefault) {
      const b = state.halfSplitTopBox;
      visPos = {
        x: b.xRatio + visPos.x * b.wRatio,
        y: visPos.y * b.hRatio
      };
    }
    return {
      pin,
      score,
      pinKey,
      visPos,
      status: getJumpPinStatus(pin, pinKey),
      labelText: formatJumpBadgeText(pin, pinKey)
    };
  });

  const sig = enriched
    .map(
      ({ pin, visPos, status, labelText }) =>
        `${visPos.x.toFixed(4)}_${visPos.y.toFixed(4)}_${pin.color || ''}_${status.mode}_${labelText}`
    )
    .join('|');
  if (container.dataset.pinsSig === sig) return;

  container.innerHTML = enriched
    .map(({ pin, visPos, status, labelText }, idx) => {
      const leftPct = Math.min(96, Math.max(4, visPos.x * 100));
      const topPct = Math.min(97, Math.max(3, visPos.y * 100));
      const accent = escapeHtmlAttr(pin.color || '#0A0A0A');
      const label = escapeHtmlAttr(labelText);
      const borderWidth = status.armedNow ? '2px' : '1.5px';
      const opacity = status.mode === 'done' ? '0.52' : '1';
      const shadow = status.armedNow
        ? '0 2px 8px rgba(0, 0, 0, 0.24)'
        : '0 2px 6px rgba(0, 0, 0, 0.16)';

      return `<button type="button" class="jump-pin-hit-btn" data-jump-idx="${idx}" aria-label="${label}" title="${label}" style="position: absolute; left: ${leftPct}%; top: ${topPct}%; transform: translate(-50%, -50%); pointer-events: auto; display: inline-flex; align-items: center; justify-content: center; padding: 2px 9px; border-radius: 9999px; background: rgba(255, 255, 255, 0.96); color: ${accent}; border: ${borderWidth} solid ${accent}; opacity: ${opacity}; font-family: Inter, -apple-system, sans-serif; font-size: 11px; font-weight: 700; line-height: 1.2; white-space: nowrap; box-shadow: ${shadow}; cursor: pointer; touch-action: manipulation; -webkit-tap-highlight-color: transparent;">${label}</button>`;
    })
    .join('');

  container.dataset.pinsSig = sig;

  container.querySelectorAll('.jump-pin-hit-btn').forEach((btn) => {
    let lastTriggerAt = 0;
    let downPt = null;

    const fireJump = (e) => {
      e.preventDefault();
      e.stopPropagation();
      if (Date.now() - lastTriggerAt < 350) return;
      lastTriggerAt = Date.now();
      state._suppressStageTapUntil = Date.now() + 450;
      const idx = parseInt(btn.dataset.jumpIdx, 10);
      if (enriched[idx]?.pin) {
        executeJumpPinNavigation(enriched[idx].pin, { sourceScore: enriched[idx].score });
      }
    };

    btn.addEventListener('touchstart', (e) => e.stopPropagation(), { passive: true });
    btn.addEventListener('touchend', (e) => e.stopPropagation(), { passive: true });
    btn.addEventListener('pointerdown', (e) => {
      e.stopPropagation();
      downPt = { x: e.clientX, y: e.clientY };
    });
    btn.addEventListener('pointerup', (e) => {
      e.stopPropagation();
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
  getCurrentPageContextFn = getCurrentPageContext;

  const modalJumpPin = document.getElementById('modal-jump-pin');
  const modalBackdrop = document.getElementById('modal-backdrop');
  const jumpPageInput = document.getElementById('jump-target-page-input');
  const jumpLabelInput = document.getElementById('jump-label-input');
  const pedalCheckbox = document.getElementById('jump-pedal-enabled');
  const pedalPassWrap = document.getElementById('jump-pedal-pass-wrap');
  const confirmBtn = document.getElementById('btn-jump-pin-confirm');

  const pedalPassInput = document.getElementById('jump-pass-input');
  const pedalTimesInput = document.getElementById('jump-times-input');

  let selectedPedalPass = 1;
  let selectedPedalTimes = 1;
  let selectedPedalHalf = 'visible';

  function syncPedalPassUI(syncInputs = true) {
    if (pedalPassWrap) {
      pedalPassWrap.style.display = pedalCheckbox && pedalCheckbox.checked ? 'flex' : 'none';
    }
    document.querySelectorAll('.jump-pass-btn').forEach((btn) => {
      const active = Number(btn.dataset.jumpPass) === selectedPedalPass;
      btn.classList.toggle('mono-btn-solid', active);
      btn.classList.toggle('mono-btn', !active);
    });
    document.querySelectorAll('.jump-times-btn').forEach((btn) => {
      const active = Number(btn.dataset.jumpTimes) === selectedPedalTimes;
      btn.classList.toggle('mono-btn-solid', active);
      btn.classList.toggle('mono-btn', !active);
    });
    document.querySelectorAll('.jump-half-btn').forEach((btn) => {
      const active = btn.dataset.jumpHalf === selectedPedalHalf;
      btn.classList.toggle('mono-btn-solid', active);
      btn.classList.toggle('mono-btn', !active);
    });
    if (syncInputs) {
      if (pedalPassInput) pedalPassInput.value = String(selectedPedalPass);
      if (pedalTimesInput) {
        pedalTimesInput.value = selectedPedalTimes === 0 ? '' : String(selectedPedalTimes);
        pedalTimesInput.placeholder = '∞';
      }
    }
  }

  pedalCheckbox?.addEventListener('change', () => syncPedalPassUI(true));
  document.querySelectorAll('.jump-pass-btn').forEach((btn) => {
    btn.addEventListener('click', () => {
      selectedPedalPass = Number(btn.dataset.jumpPass);
      syncPedalPassUI(true);
    });
  });
  document.getElementById('btn-jump-pass-minus')?.addEventListener('click', () => {
    selectedPedalPass = Math.max(1, selectedPedalPass - 1);
    syncPedalPassUI(true);
  });
  document.getElementById('btn-jump-pass-plus')?.addEventListener('click', () => {
    selectedPedalPass = Math.min(99, selectedPedalPass + 1);
    syncPedalPassUI(true);
  });
  pedalPassInput?.addEventListener('input', () => {
    const raw = pedalPassInput.value.trim();
    if (raw === '') return;
    const n = parseInt(raw, 10);
    if (!Number.isFinite(n)) return;
    selectedPedalPass = Math.min(99, Math.max(1, n));
    syncPedalPassUI(false);
  });
  pedalPassInput?.addEventListener('change', () => {
    const n = parseInt(pedalPassInput.value.trim(), 10);
    if (Number.isFinite(n)) selectedPedalPass = Math.min(99, Math.max(1, n));
    syncPedalPassUI(true);
  });

  document.querySelectorAll('.jump-times-btn').forEach((btn) => {
    btn.addEventListener('click', () => {
      selectedPedalTimes = Number(btn.dataset.jumpTimes);
      syncPedalPassUI(true);
    });
  });
  document.getElementById('btn-jump-times-minus')?.addEventListener('click', () => {
    selectedPedalTimes = selectedPedalTimes <= 1 ? 1 : selectedPedalTimes - 1;
    syncPedalPassUI(true);
  });
  document.getElementById('btn-jump-times-plus')?.addEventListener('click', () => {
    selectedPedalTimes = selectedPedalTimes === 0 ? 1 : Math.min(99, selectedPedalTimes + 1);
    syncPedalPassUI(true);
  });
  pedalTimesInput?.addEventListener('input', () => {
    const raw = pedalTimesInput.value.trim();
    if (raw === '') return;
    const n = parseInt(raw, 10);
    if (!Number.isFinite(n)) return;
    selectedPedalTimes = n <= 0 ? 0 : Math.min(99, n);
    syncPedalPassUI(false);
  });
  pedalTimesInput?.addEventListener('change', () => {
    const raw = pedalTimesInput.value.trim();
    if (raw === '' && selectedPedalTimes === 0) {
      syncPedalPassUI(true);
      return;
    }
    const n = parseInt(raw, 10);
    if (Number.isFinite(n)) selectedPedalTimes = n <= 0 ? 0 : Math.min(99, n);
    syncPedalPassUI(true);
  });

  document.querySelectorAll('.jump-half-btn').forEach((btn) => {
    btn.addEventListener('click', () => {
      selectedPedalHalf = btn.dataset.jumpHalf === 'full-page' ? 'full-page' : 'visible';
      syncPedalPassUI(true);
    });
  });

  const returnBadge = document.getElementById('jump-return-badge');
  if (returnBadge) {
    let lastReturnAt = 0;
    let returnDownPt = null;

    const fireReturnJump = (e) => {
      e.preventDefault();
      e.stopPropagation();
      if (Date.now() - lastReturnAt < 350) return;
      lastReturnAt = Date.now();
      state._suppressStageTapUntil = Date.now() + 450;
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
    pedalPassInput?.blur();
    pedalTimesInput?.blur();
    if (modalJumpPin) modalJumpPin.style.display = 'none';
    if (modalBackdrop) modalBackdrop.style.display = 'none';
    pendingJumpPlacement = null;
    refreshIosStatusBarStrip();
    focusReaderPedalInput();
  }

  function populateFavoritesQuickPick(ctx) {
    const favWrap = document.getElementById('jump-favorites-quickpick');
    const favList = document.getElementById('jump-favorites-list');
    const bms = (ctx?.score?.bookmarks || []).slice().sort((a, b) => a - b);
    const labelsMap = ctx?.score?.bookmarkLabels || {};

    if (bms.length > 0 && favWrap && favList) {
      favWrap.style.display = 'block';
      favList.innerHTML = bms
        .map((realPg) => {
          const lbl = labelsMap[realPg] || `Page ${realPg}`;
          return `<button type="button" data-fav-jump-page="${realPg}" data-fav-jump-label="${escapeHtmlAttr(lbl)}" class="mono-btn px-2.5 py-1 rounded-lg text-[11px] font-semibold">&#9733; ${escapeHtmlAttr(lbl)} (p.${realPg})</button>`;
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
  }

  function getMaxPdfPagesForCtx(ctx) {
    if (ctx?.score && state.pdfCache && state.pdfCache.has(ctx.score.id)) {
      return Math.max(1, state.pdfCache.get(ctx.score.id).numPages || 1);
    }
    return ctx?.isSetlist ? 9999 : Math.max(1, state.totalPages || 1);
  }

  function openJumpPinModal(pane, pt, editIndex = -1) {
    const ctx = getCurrentPageContext ? getCurrentPageContext(pane) : null;
    const maxScorePages = getMaxPdfPagesForCtx(ctx);
    const strokesArr = getStrokesForPane(pane);
    const existing = editIndex >= 0 ? strokesArr[editIndex] : null;

    pendingJumpPlacement = {
      pane,
      scoreId: ctx?.score?.id || null,
      maxScorePages,
      pt: pt || (existing ? { x: existing.x, y: existing.y } : { x: 0.5, y: 0.5 }),
      editIndex
    };

    jumpPageInput.min = 1;
    jumpPageInput.max = maxScorePages;

    if (existing) {
      jumpPageInput.value = existing.targetPage || 1;
      jumpLabelInput.value = existing.text || '';
      if (pedalCheckbox) pedalCheckbox.checked = !!existing.pedalEnabled;
      const rawPass = existing.pedalOnPass === undefined ? 1 : Number(existing.pedalOnPass);
      selectedPedalPass = rawPass === 0 ? 1 : Math.min(99, Math.max(1, rawPass));
      selectedPedalTimes =
        rawPass === 0
          ? 0
          : existing.pedalMaxTriggers === undefined
            ? 1
            : Math.min(99, Math.max(0, Number(existing.pedalMaxTriggers)));
      selectedPedalHalf = existing.pedalHalfBehavior === 'full-page' ? 'full-page' : 'visible';
      if (confirmBtn) confirmBtn.textContent = 'Save Changes';
    } else {
      const currentRealPage = ctx?.realPage || state.pageNum || 1;
      const defaultTarget = currentRealPage > 1 ? 1 : Math.min(maxScorePages, 2);
      jumpPageInput.value = defaultTarget;
      jumpLabelInput.value = 'D.S.';
      if (pedalCheckbox) pedalCheckbox.checked = false;
      selectedPedalPass = 1;
      selectedPedalTimes = 1;
      selectedPedalHalf = 'visible';
      if (confirmBtn) confirmBtn.textContent = 'Place Jump Button';
    }

    syncPedalPassUI();
    populateFavoritesQuickPick(ctx);

    if (modalBackdrop) modalBackdrop.style.display = 'block';
    if (modalJumpPin) modalJumpPin.style.display = 'block';
    jumpLabelInput.focus();
    jumpLabelInput.select();
    refreshIosStatusBarStrip();
  }

  function openEditJumpPinModal(pane, pinIndex) {
    openJumpPinModal(pane, null, pinIndex);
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

  confirmBtn?.addEventListener('click', async () => {
    if (!pendingJumpPlacement) return;
    const { pane, scoreId, maxScorePages, pt, editIndex } = pendingJumpPlacement;
    const targetPage = Math.min(maxScorePages, Math.max(1, parseInt(jumpPageInput.value, 10) || 1));
    const label = String(jumpLabelInput.value || '').trim();
    const pedalEnabled = !!(pedalCheckbox && pedalCheckbox.checked);
    const pedalOnPass = pedalEnabled ? selectedPedalPass : 1;
    const pedalMaxTriggers = pedalEnabled ? selectedPedalTimes : 1;
    const pedalHalfBehavior = pedalEnabled ? selectedPedalHalf : 'visible';

    const strokesArr = getStrokesForPane(pane);
    if (editIndex >= 0 && strokesArr[editIndex]) {
      const item = strokesArr[editIndex];
      item.targetPage = targetPage;
      if (scoreId) item.targetScoreId = scoreId;
      item.text = label;
      item.pedalEnabled = pedalEnabled;
      item.pedalOnPass = pedalOnPass;
      item.pedalMaxTriggers = pedalMaxTriggers;
      item.pedalHalfBehavior = pedalHalfBehavior;
      if (!item.id) {
        item.id = 'jp_' + Date.now() + '_' + Math.random().toString(36).slice(2, 6);
      }
      state.selectedIndex = -1;
      document.getElementById('selection-floating-bar').style.display = 'none';
    } else {
      strokesArr.push({
        id: 'jp_' + Date.now() + '_' + Math.random().toString(36).slice(2, 6),
        type: 'jump',
        x: pt.x,
        y: pt.y,
        targetPage,
        targetScoreId: scoreId,
        text: label,
        color: state.strokeColor,
        pedalEnabled,
        pedalOnPass,
        pedalMaxTriggers,
        pedalHalfBehavior
      });
      setRedoForPane(pane, []);
      state.activePane = pane;
      state.selectedIndex = -1;
      state.tool = 'pen';
    }

    closeJumpPinModal();
    if (onPinPlaced) await onPinPlaced(pane);

    if (pedalEnabled && !state.pedalJumpsEnabled) {
      showToast('Jump saved — enable "↷ Jump" in bottom bar to trigger it by pedal');
    } else {
      showToast(editIndex >= 0 ? `Jump updated → Page ${targetPage}` : `Jump button placed → Page ${targetPage}`);
    }
  });

  window.addEventListener('keydown', (e) => {
    if (e.key === 'Escape' && pendingJumpPlacement) {
      closeJumpPinModal();
    }
  });

  return { openJumpPinModal, openEditJumpPinModal, closeJumpPinModal };
}
