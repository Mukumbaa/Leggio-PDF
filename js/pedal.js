import { state } from './state.js';
import { openModal } from './ui.js';

let pedalFlashTimer = null;
let lastPedalTurnTime = 0;
let nextPageFn = null;
let prevPageFn = null;
let setStageModeFn = null;

const PEDAL_NEXT_KEYS = new Set([
  'ArrowRight', 'ArrowDown', 'PageDown', ' ', 'Enter', 'e', 'E',
  'UIKeyInputRightArrow', 'UIKeyInputDownArrow', 'UIKeyInputPageDown'
]);
const PEDAL_PREV_KEYS = new Set([
  'ArrowLeft', 'ArrowUp', 'PageUp', 'Backspace', 'q', 'Q',
  'UIKeyInputLeftArrow', 'UIKeyInputUpArrow', 'UIKeyInputPageUp'
]);
const PEDAL_NEXT_CODES = new Set(['ArrowRight', 'ArrowDown', 'PageDown', 'Space', 'Enter', 'NumpadEnter', 'KeyE']);
const PEDAL_PREV_CODES = new Set(['ArrowLeft', 'ArrowUp', 'PageUp', 'Backspace', 'KeyQ']);
const PEDAL_NEXT_KEYCODES = new Set([39, 40, 34, 32, 13, 69]);
const PEDAL_PREV_KEYCODES = new Set([37, 38, 33, 8, 81]);

function classifyPedalEvent(e) {
  if (PEDAL_NEXT_KEYS.has(e.key) || PEDAL_NEXT_CODES.has(e.code) || PEDAL_NEXT_KEYCODES.has(e.keyCode)) return 'next';
  if (PEDAL_PREV_KEYS.has(e.key) || PEDAL_PREV_CODES.has(e.code) || PEDAL_PREV_KEYCODES.has(e.keyCode)) return 'prev';
  return null;
}

export function focusReaderPedalInput() {
  const viewReader = document.getElementById('view-reader');
  const modalBackdrop = document.getElementById('modal-backdrop');
  if (viewReader.style.display === 'none') return;
  if (modalBackdrop && modalBackdrop.style.display === 'block') return;
  const rpi = document.getElementById('reader-pedal-input');
  if (rpi) {
    rpi.value = '';
    rpi.focus({ preventScroll: true });
  } else {
    viewReader.focus({ preventScroll: true });
  }
}

export function triggerPedalBadge(label) {
  const badge = document.getElementById('pedal-flash-badge');
  document.getElementById('pedal-flash-text').textContent = label;
  badge.classList.remove('pedal-flash-active');
  void badge.offsetWidth;
  badge.classList.add('pedal-flash-active');
  clearTimeout(pedalFlashTimer);
  pedalFlashTimer = setTimeout(() => badge.classList.remove('pedal-flash-active'), 700);
}

function triggerPedalAction(action) {
  const now = Date.now();
  if (now - lastPedalTurnTime < 160) return;
  lastPedalTurnTime = now;
  if (action === 'next' && nextPageFn) nextPageFn(true);
  else if (action === 'prev' && prevPageFn) prevPageFn(true);
}

function isReaderOverlayOpen() {
  const backdrop = document.getElementById('modal-backdrop');
  if (backdrop && backdrop.style.display === 'block') return true;
  const exportZoom = document.getElementById('export-page-zoom-overlay');
  if (exportZoom && exportZoom.style.display === 'flex') return true;
  const cropModal = document.getElementById('crop-editor-modal');
  if (cropModal && cropModal.style.display === 'flex') return true;
  const importOverlay = document.getElementById('import-progress-overlay');
  if (importOverlay && importOverlay.style.display === 'flex') return true;
  const qjPop = document.getElementById('popover-quick-jump');
  if (qjPop && qjPop.style.display === 'block') return true;
  const bmPop = document.getElementById('popover-bookmarks');
  if (bmPop && bmPop.style.display === 'block') return true;
  return false;
}

export function initPedal({ nextPage, prevPage, setStageMode }) {
  nextPageFn = nextPage;
  prevPageFn = prevPage;
  setStageModeFn = setStageMode;

  const viewReader = document.getElementById('view-reader');
  const stageViewport = document.getElementById('stage-viewport');
  const readerPedalInput = document.getElementById('reader-pedal-input');

  if (readerPedalInput) {
    readerPedalInput.addEventListener('beforeinput', (e) => {
      if (viewReader.style.display === 'none' || isReaderOverlayOpen()) return;
      if (e.inputType === 'insertLineBreak' || e.data === ' ') {
        e.preventDefault();
        triggerPedalAction('next');
      }
    });
    readerPedalInput.addEventListener('input', () => {
      const val = readerPedalInput.value;
      readerPedalInput.value = '';
      if (!val || viewReader.style.display === 'none' || isReaderOverlayOpen()) return;
      const lower = val.trim().toLowerCase();
      if (lower === 'e') triggerPedalAction('next');
      else if (lower === 'q') triggerPedalAction('prev');
    });
  }

  viewReader.addEventListener('click', (e) => {
    if (e.target.closest('#btn-reader-pedal, #btn-reader-fullscreen, #btn-back-library, #btn-reader-add-to-setlist, input, select, textarea')) return;
    focusReaderPedalInput();
  });

  stageViewport.addEventListener('touchend', () => {
    if (!state.drawMode) focusReaderPedalInput();
  }, { passive: true });

  document.getElementById('btn-reader-pedal').addEventListener('click', () => {
    document.getElementById('pedal-test-key').textContent = 'Waiting for pedal press...';
    document.getElementById('pedal-test-result').textContent = '';
    const trap = document.getElementById('pedal-focus-trap');
    openModal('modal-pedal');
    if (trap) {
      trap.value = '';
      trap.focus({ preventScroll: true });
    }
  });

  const pedalTrapInput = document.getElementById('pedal-focus-trap');
  if (pedalTrapInput) {
    pedalTrapInput.addEventListener('beforeinput', (e) => {
      if (e.inputType === 'insertLineBreak') {
        e.preventDefault();
        document.getElementById('pedal-test-key').textContent = 'Signal (beforeinput): "Enter"';
        document.getElementById('pedal-test-result').textContent = 'Mapped action: Next Page';
      } else if (e.data === ' ') {
        e.preventDefault();
        document.getElementById('pedal-test-key').textContent = 'Signal (beforeinput): "Space"';
        document.getElementById('pedal-test-result').textContent = 'Mapped action: Next Page';
      }
    });
    pedalTrapInput.addEventListener('input', () => {
      const val = pedalTrapInput.value;
      pedalTrapInput.value = '';
      if (!val) return;
      document.getElementById('pedal-test-key').textContent = `Text received (input): "${val}"`;
      const lower = val.trim().toLowerCase();
      if (lower === 'e') document.getElementById('pedal-test-result').textContent = 'Mapped action: Next Page';
      else if (lower === 'q') document.getElementById('pedal-test-result').textContent = 'Mapped action: Previous Page';
      else document.getElementById('pedal-test-result').textContent = 'Character detected from pedal';
    });
  }

  const modalPedalEl = document.getElementById('modal-pedal');
  if (modalPedalEl) {
    modalPedalEl.addEventListener('contextmenu', (e) => {
      e.preventDefault();
      document.getElementById('pedal-test-key').textContent = 'Signal received: Mouse Right-Click';
      document.getElementById('pedal-test-result').textContent = 'You are in Red Mode 4 (Mouse): switch to Red Mode 1, 2 or 3.';
    });
  }

  window.addEventListener('wheel', () => {
    const modalPedal = document.getElementById('modal-pedal');
    if (!modalPedal || modalPedal.style.display !== 'block') return;
    document.getElementById('pedal-test-key').textContent = 'Signal received: Mouse Scroll / Wheel';
    document.getElementById('pedal-test-result').textContent = 'Pedal is in Mouse/Scroll mode: use Red Mode 1, 2 or 3.';
  }, { passive: true });

  const activePedalKeys = new Set();
  const suppressedPedalKeys = new Set();
  window.addEventListener('blur', () => {
    activePedalKeys.clear();
    suppressedPedalKeys.clear();
  });

  function handlePedalKeyEvent(e) {
    if (e.ctrlKey || e.metaKey || e.altKey) return;
    const isTrapInput = e.target && (e.target.id === 'pedal-focus-trap' || e.target.id === 'reader-pedal-input');
    const tag = (e.target && e.target.tagName) || '';
    const sig = `${e.key || ''}|${e.code || ''}|${e.keyCode || 0}`;

    const modalPedal = document.getElementById('modal-pedal');
    const isPedalTesterOpen = !!(modalPedal && modalPedal.style.display === 'block');

    if (
      !isPedalTesterOpen &&
      (((tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT') && !isTrapInput) ||
        isReaderOverlayOpen())
    ) {
      if (e.type === 'keydown') suppressedPedalKeys.add(sig);
      else if (e.type === 'keyup') suppressedPedalKeys.delete(sig);
      return;
    }

    if (e.type === 'keydown') {
      suppressedPedalKeys.delete(sig);
      if (e.repeat || activePedalKeys.has(sig)) return;
      activePedalKeys.add(sig);
    } else if (e.type === 'keyup') {
      if (suppressedPedalKeys.has(sig)) {
        suppressedPedalKeys.delete(sig);
        return;
      }
      if (activePedalKeys.has(sig)) {
        activePedalKeys.delete(sig);
        return;
      }
    }

    const action = classifyPedalEvent(e);
    if (isPedalTesterOpen) {
      e.preventDefault();
      e.stopPropagation();
      if (isTrapInput) e.target.value = '';
      const keyLabel = e.key === ' ' ? 'Space' : (e.key || e.code || `keyCode ${e.keyCode}`);
      document.getElementById('pedal-test-key').textContent =
        `Signal (${e.type}): "${keyLabel}"` + (e.code ? ` [${e.code}]` : '');
      if (action === 'next') document.getElementById('pedal-test-result').textContent = 'Mapped action: Next Page';
      else if (action === 'prev') document.getElementById('pedal-test-result').textContent = 'Mapped action: Previous Page';
      else document.getElementById('pedal-test-result').textContent = 'Key detected (not mapped to page turn)';
      return;
    }

    if (viewReader.style.display === 'none') return;
    if (e.key === 'Escape' || e.key === 'UIKeyInputEscape') {
      if (state.stageMode && setStageModeFn) setStageModeFn(false);
      return;
    }
    if (action === 'next') {
      e.preventDefault();
      triggerPedalAction('next');
    } else if (action === 'prev') {
      e.preventDefault();
      triggerPedalAction('prev');
    }
  }

  window.addEventListener('keydown', handlePedalKeyEvent, true);
  window.addEventListener('keyup', handlePedalKeyEvent, true);
}
