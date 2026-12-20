import { isIPadOS, isStandalonePWA, state } from '../state.js';
import { refreshIosStatusBarStrip } from '../ui.js';
import { resetAnnotationInteractionState, tryTriggerJumpPinAtClientPoint } from '../annotations.js';
import { focusReaderPedalInput } from '../pedal.js';
import { clearPageRenderCache } from './pdf-cache.js';

let onRenderCurrentPageFn = null;
let onStageModeChangeFn = null;

function isBrowserFullscreen() {
  return !!(document.fullscreenElement || document.webkitFullscreenElement);
}

export function exitBrowserFullscreenIfActive() {
  if (!isBrowserFullscreen()) return;
  try {
    if (document.exitFullscreen) document.exitFullscreen();
    else if (document.webkitExitFullscreen) document.webkitExitFullscreen();
  } catch (err) {}
}

function isReaderPopoverOpen() {
  const qj = document.getElementById('popover-quick-jump');
  if (qj && qj.style.display && qj.style.display !== 'none') return true;
  const bm = document.getElementById('popover-bookmarks');
  if (bm && bm.style.display && bm.style.display !== 'none') return true;
  return false;
}

export function setStageMode(enabled) {
  const viewReader = document.getElementById('view-reader');
  state.stageMode = enabled;
  if (enabled && state.drawMode) {
    resetAnnotationInteractionState({ exitDrawMode: true });
  }
  document.body.classList.toggle('stage-mode', enabled);
  refreshIosStatusBarStrip();

  const fsBtn = document.getElementById('btn-reader-fullscreen');
  if (fsBtn) fsBtn.title = enabled || isBrowserFullscreen() ? 'Exit Full Screen' : 'Stage Full Screen';
  if (onStageModeChangeFn) onStageModeChangeFn(enabled);

  if (viewReader.style.display !== 'none') {
    clearPageRenderCache();
    requestAnimationFrame(() => {
      if (onRenderCurrentPageFn) onRenderCurrentPageFn();
    });
  }
}

export function initReaderGestures({
  onRenderCurrentPage,
  onNextPage,
  onPrevPage,
  onApplyZoomRatio,
  onStageModeChange
}) {
  onRenderCurrentPageFn = onRenderCurrentPage;
  onStageModeChangeFn = onStageModeChange || null;

  const viewReader = document.getElementById('view-reader');
  const stageViewport = document.getElementById('stage-viewport');
  const sheetWrapper = document.getElementById('sheet-wrapper');

  let resizeTimer = null;
  let lastStageW = 0;
  let lastStageH = 0;

  function handleViewportResize() {
    if (viewReader.style.display === 'none') return;
    const w = stageViewport.clientWidth;
    const h = stageViewport.clientHeight;
    if (w <= 0 || h <= 0) return;
    if (w === lastStageW && h === lastStageH) return;
    lastStageW = w;
    lastStageH = h;

    clearTimeout(resizeTimer);
    resizeTimer = setTimeout(() => {
      clearPageRenderCache();
      if (onRenderCurrentPageFn) onRenderCurrentPageFn();
    }, 80);
  }

  if (typeof ResizeObserver !== 'undefined') {
    const stageObserver = new ResizeObserver(() => handleViewportResize());
    stageObserver.observe(stageViewport);
  }
  window.addEventListener('resize', handleViewportResize);
  window.addEventListener('orientationchange', handleViewportResize);

  let fullscreenAttemptTime = 0;
  let enteredBrowserFullscreenAt = 0;
  let browserFullscreenBlocked = false;

  function toggleBrowserFullscreen() {
    const docEl = document.documentElement;
    if (!isBrowserFullscreen() && !state.stageMode) {
      if (isStandalonePWA || browserFullscreenBlocked) {
        setStageMode(true);
        focusReaderPedalInput();
        return;
      }
      fullscreenAttemptTime = Date.now();
      enteredBrowserFullscreenAt = 0;
      setStageMode(true);
      let reqPromise = null;
      try {
        if (docEl.requestFullscreen) reqPromise = docEl.requestFullscreen();
        else if (docEl.webkitRequestFullscreen) reqPromise = docEl.webkitRequestFullscreen();
      } catch (err) {
        reqPromise = null;
      }
      if (reqPromise && typeof reqPromise.then === 'function') {
        reqPromise.catch(() => {
          if (isIPadOS) browserFullscreenBlocked = true;
          focusReaderPedalInput();
        });
      }
    } else {
      fullscreenAttemptTime = 0;
      exitBrowserFullscreenIfActive();
      setStageMode(false);
      focusReaderPedalInput();
    }
  }

  function onBrowserFullscreenChange() {
    const active = isBrowserFullscreen();
    const fsBtn = document.getElementById('btn-reader-fullscreen');
    if (active) {
      enteredBrowserFullscreenAt = Date.now();
      if (fsBtn) fsBtn.title = 'Exit Full Screen';
      if (viewReader.style.display !== 'none') {
        setTimeout(() => {
          if (onRenderCurrentPageFn) onRenderCurrentPageFn();
        }, 80);
      }
      return;
    }
    const livedMs = Date.now() - (enteredBrowserFullscreenAt || fullscreenAttemptTime || 0);
    if (isIPadOS && state.stageMode && fullscreenAttemptTime > 0 && livedMs < 800) {
      browserFullscreenBlocked = true;
      if (fsBtn) fsBtn.title = 'Exit Full Screen';
      focusReaderPedalInput();
      return;
    }
    fullscreenAttemptTime = 0;
    if (fsBtn) fsBtn.title = 'Stage Full Screen';
    if (state.stageMode) setStageMode(false);
    else if (viewReader.style.display !== 'none') {
      setTimeout(() => {
        if (onRenderCurrentPageFn) onRenderCurrentPageFn();
      }, 80);
    }
  }

  document.addEventListener('fullscreenchange', onBrowserFullscreenChange);
  document.addEventListener('webkitfullscreenchange', onBrowserFullscreenChange);
  document.getElementById('btn-reader-fullscreen').addEventListener('click', () => toggleBrowserFullscreen());

  let touchSwipeStart = null;
  let touchSwipeMulti = false;
  let lastTouchEndTime = 0;
  let pinchStartDist = 0;
  let pinchStartRatio = 1;
  let pinchRatio = 1;

  function handleReaderTapZone(clientX) {
    const w = window.innerWidth;
    if (clientX < w * 0.22) onPrevPage(false);
    else if (clientX > w * 0.78) onNextPage(false);
    else setStageMode(!state.stageMode);
  }

  stageViewport.addEventListener(
    'touchstart',
    (e) => {
      if (isReaderPopoverOpen()) {
        touchSwipeMulti = true;
        touchSwipeStart = null;
        return;
      }
      if (
        e.target.closest(
          '.jump-pin-hit-btn, #jump-return-badge, #half-page-divider-label, #selection-floating-bar, button, input, select'
        )
      ) {
        return;
      }
      if (e.touches.length === 2) {
        touchSwipeMulti = true;
        touchSwipeStart = null;
        pinchStartDist = Math.hypot(
          e.touches[0].clientX - e.touches[1].clientX,
          e.touches[0].clientY - e.touches[1].clientY
        );
        pinchStartRatio = state.zoomRatio || 1.0;
        pinchRatio = 1;
        sheetWrapper.classList.add('swipe-dragging');
        sheetWrapper.style.transform = '';
        return;
      }
      if (e.touches.length > 2) {
        touchSwipeMulti = true;
        touchSwipeStart = null;
        pinchStartDist = 0;
        sheetWrapper.classList.remove('swipe-dragging');
        sheetWrapper.style.transform = '';
        return;
      }
      touchSwipeMulti = false;
      pinchStartDist = 0;
      const t = e.touches[0];
      touchSwipeStart = {
        x: t.clientX,
        y: t.clientY,
        time: Date.now(),
        canSwipeTurn: sheetWrapper.offsetWidth <= stageViewport.clientWidth + 6,
        startScrollLeft: stageViewport.scrollLeft
      };
      if (touchSwipeStart.canSwipeTurn) sheetWrapper.classList.add('swipe-dragging');
    },
    { passive: true }
  );

  stageViewport.addEventListener(
    'touchmove',
    (e) => {
      if (e.touches.length === 2 && pinchStartDist > 10) {
        e.preventDefault();
        const dist = Math.hypot(
          e.touches[0].clientX - e.touches[1].clientX,
          e.touches[0].clientY - e.touches[1].clientY
        );
        pinchRatio = Math.max(0.4 / pinchStartRatio, Math.min(4.0 / pinchStartRatio, dist / pinchStartDist));
        sheetWrapper.style.transform = `scale(${pinchRatio})`;
        return;
      }
      if (touchSwipeMulti || !touchSwipeStart || e.touches.length !== 1 || !touchSwipeStart.canSwipeTurn) return;
      if (state.drawMode && !state.pencilOnly) return;
      const dx = e.touches[0].clientX - touchSwipeStart.x;
      const dy = e.touches[0].clientY - touchSwipeStart.y;
      if (Math.abs(dx) > 12 && Math.abs(dx) > Math.abs(dy) * 1.25) {
        sheetWrapper.style.transform = `translateX(${dx * 0.35}px)`;
      }
    },
    { passive: false }
  );

  stageViewport.addEventListener(
    'touchend',
    (e) => {
      lastTouchEndTime = Date.now();
      if (pinchStartDist > 0 && e.touches.length < 2) {
        const finalRatio = pinchRatio;
        const nextRatio = Math.max(0.4, Math.min(4.0, pinchStartRatio * finalRatio));
        pinchStartDist = 0;
        pinchRatio = 1;
        sheetWrapper.classList.remove('swipe-dragging');
        sheetWrapper.style.transform = '';
        if (Math.abs(finalRatio - 1) > 0.03) onApplyZoomRatio(nextRatio);
        return;
      }
      sheetWrapper.classList.remove('swipe-dragging');
      sheetWrapper.style.transform = '';
      if (isReaderPopoverOpen() || touchSwipeMulti || !touchSwipeStart) {
        touchSwipeStart = null;
        return;
      }
      if (state.drawMode && !state.pencilOnly) {
        touchSwipeStart = null;
        return;
      }
      const t = e.changedTouches[0];
      const dx = t.clientX - touchSwipeStart.x;
      const dy = t.clientY - touchSwipeStart.y;
      const dt = Date.now() - touchSwipeStart.time;
      const canSwipeTurn =
        touchSwipeStart.canSwipeTurn && Math.abs(stageViewport.scrollLeft - touchSwipeStart.startScrollLeft) < 4;
      touchSwipeStart = null;

      if (canSwipeTurn && Math.abs(dx) > 48 && Math.abs(dx) > Math.abs(dy) * 1.3 && dt < 700) {
        if (dx < 0) onNextPage(false);
        else onPrevPage(false);
        return;
      }
      if (Math.abs(dx) < 14 && Math.abs(dy) < 14 && dt < 400) {
        if (tryTriggerJumpPinAtClientPoint(t.clientX, t.clientY)) return;
      }
      if (!state.drawMode && Math.abs(dx) < 12 && Math.abs(dy) < 12 && dt < 320) {
        handleReaderTapZone(t.clientX);
      }
    },
    { passive: true }
  );

  stageViewport.addEventListener(
    'touchcancel',
    () => {
      pinchStartDist = 0;
      pinchRatio = 1;
      touchSwipeStart = null;
      sheetWrapper.classList.remove('swipe-dragging');
      sheetWrapper.style.transform = '';
    },
    { passive: true }
  );

  stageViewport.addEventListener('click', (e) => {
    if (Date.now() - lastTouchEndTime < 600) return;
    if (Date.now() < (state._suppressStageTapUntil || 0)) return;
    if (isReaderPopoverOpen()) return;
    if (e.target.closest('#selection-floating-bar, .jump-pin-hit-btn, #half-page-divider-label, button, input, select')) return;
    if (tryTriggerJumpPinAtClientPoint(e.clientX, e.clientY)) return;
    if (state.drawMode) return;
    handleReaderTapZone(e.clientX);
  });
}
