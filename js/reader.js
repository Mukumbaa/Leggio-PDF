import {
  clampHalfPageSplit,
  escapeHtml,
  getActivePageRotation,
  getHalfPageSplitRatio,
  getPageRotation,
  isFullCropRect,
  isIPadOS,
  parseCropRect,
  setHalfPageSplitRatio,
  state
} from './state.js';
import { dbPut, dbGet } from './db.js';
import { markBackupDirty, showToast, refreshIosStatusBarStrip } from './ui.js';
import { autoSyncDirectoryIfConnected, flushCloudSyncIfDirty } from './backup.js';
import {
  redrawAnnotations,
  hideSelectionFloatingBar,
  resetAnnotationInteractionState,
  syncHideAnnotationsButtonUI
} from './annotations.js';
import { getJumpPinKey, getJumpPinStatus, getStrokesForPane } from './annotations/geometry.js';
import {
  executeJumpPinNavigation,
  getJumpPinVisiblePoint,
  hideJumpReturnBadge,
  isJumpPinEligibleInNextHalfSplit,
  resolveDestinationResolution
} from './annotations/jump-pins.js';
import { focusReaderPedalInput, triggerPedalBadge } from './pedal.js';
import {
  clearPageRenderCache,
  evictScoreFromPageRenderCache,
  getCurrentLayoutSignature,
  getCurrentPageContext,
  getPageContextAt,
  hasRightPageInView,
  isCoverOffsetActive,
  isHalfPageEnabledForPage,
  isHalfPageModeEnabled,
  isHalfPageSplitActive,
  loadPdfDocumentForScore,
  normalizePageForSpread,
  renderPageToCache,
  schedulePreloadNeighbors
} from './reader/pdf-cache.js';
import { initBookmarks, renderBookmarksPopoverList } from './reader/bookmarks.js';
import { exitBrowserFullscreenIfActive, initReaderGestures, setStageMode } from './reader/gestures.js';
import { initCropEditor } from './reader/crop-editor.js';

export {
  evictScoreFromPageRenderCache,
  clearPageRenderCache,
  loadPdfDocumentForScore,
  getPageContextAt,
  getCurrentPageContext,
  exitBrowserFullscreenIfActive,
  setStageMode
};

let refreshLibraryDataFn = null;
let openSetlistEditorFn = null;
let lastOpenedDocumentId = null;
let currentSplitComposite = null;
let closeQuickJumpPopoverFn = null;
let activeDividerDrag = null;
let readerOpenSeq = 0;

function clearReaderStageSurface(loadingTitle = '') {
  const titleEl = document.getElementById('reader-doc-title');
  const folderBadge = document.getElementById('reader-folder-badge');
  const folderDot = document.getElementById('reader-folder-dot');
  const pageInfo = document.getElementById('reader-page-info');
  const dividerEl = document.getElementById('half-page-divider');
  const paneRight = document.getElementById('sheet-pane-right');
  const pinsLeft = document.getElementById('jump-pins-left');
  const pinsRight = document.getElementById('jump-pins-right');

  if (titleEl) titleEl.textContent = loadingTitle;
  if (folderBadge) folderBadge.style.display = 'none';
  if (folderDot) folderDot.style.display = 'none';
  if (pageInfo) pageInfo.textContent = loadingTitle ? 'Loading…' : '';
  if (dividerEl) dividerEl.style.display = 'none';
  if (paneRight) paneRight.style.display = 'none';
  if (pinsLeft) {
    pinsLeft.innerHTML = '';
    pinsLeft.dataset.pinsSig = '';
  }
  if (pinsRight) {
    pinsRight.innerHTML = '';
    pinsRight.dataset.pinsSig = '';
  }

  ['pdf-canvas', 'draw-canvas', 'pdf-canvas-right', 'draw-canvas-right'].forEach((id) => {
    const cv = document.getElementById(id);
    if (cv) {
      const c2d = cv.getContext('2d');
      if (c2d) c2d.clearRect(0, 0, cv.width, cv.height);
    }
  });

  hideSelectionFloatingBar();
  hideJumpReturnBadge();
}

function resetPedalJumpSession() {
  state.jumpPassCounts.clear();
  state.pedalJumpHistory = [];
  hideJumpReturnBadge();
}

function closeQuickJumpPopover(restoreFocus = false) {
  if (closeQuickJumpPopoverFn) {
    closeQuickJumpPopoverFn(restoreFocus);
    return;
  }
  const pop = document.getElementById('popover-quick-jump');
  if (pop && pop.style.display !== 'none') {
    pop.style.display = 'none';
    if (restoreFocus) focusReaderPedalInput();
  }
}

export function syncHalfPageDividerUI(previewPct = null, overrideRatio = null) {
  const dividerEl = document.getElementById('half-page-divider');
  const dividerLabelEl = document.getElementById('half-page-divider-label');
  if (!dividerEl || !dividerLabelEl) return;

  if (!isHalfPageSplitActive()) {
    dividerEl.style.display = 'none';
    return;
  }

  const ctx = getPageContextAt(state.pageNum);
  const splitRatio =
    overrideRatio !== null
      ? overrideRatio
      : activeDividerDrag && activeDividerDrag.ratio !== null
        ? activeDividerDrag.ratio
        : getHalfPageSplitRatio(ctx?.score, ctx?.realPage);
  dividerEl.style.display = 'block';
  dividerEl.style.top = `${(splitRatio * 100).toFixed(3)}%`;

  const locked = !!state.stageMode;
  dividerLabelEl.classList.toggle('divider-locked', locked);
  dividerLabelEl.style.pointerEvents = locked ? 'none' : 'auto';
  dividerLabelEl.style.cursor = locked ? 'default' : 'ns-resize';
  dividerLabelEl.style.touchAction = locked ? 'auto' : 'none';

  const pctPrefix = previewPct !== null ? `${previewPct}% · ` : '';
  const iconPrefix = locked ? '' : '⇅ ';
  dividerLabelEl.textContent = `${iconPrefix}${pctPrefix}p.${state.pageNum + 1} ↑ · p.${state.pageNum} ↓`;
}

function syncHalfPageButtonUI() {
  const btn = document.getElementById('btn-half-page-toggle');
  if (!btn) return;
  const ctx = getPageContextAt(state.pageNum);
  const enabled = isHalfPageEnabledForPage(ctx);
  const allMode = !!(ctx?.score?.halfPageMode && !state.twoPageMode);
  btn.classList.toggle('mono-btn-solid', enabled);
  btn.classList.toggle('mono-btn', !enabled);
  btn.textContent = allMode ? '½P*' : '½P';
}

function syncTwoPageButtonUI() {
  const btnTwoPage = document.getElementById('btn-two-page-toggle');
  const labelTwoPage = document.getElementById('label-two-page');
  if (!btnTwoPage || !labelTwoPage) return;
  const coverOff = isCoverOffsetActive();
  btnTwoPage.classList.toggle('mono-btn-solid', !!state.twoPageMode);
  btnTwoPage.classList.toggle('mono-btn', !state.twoPageMode);
  labelTwoPage.textContent = state.twoPageMode ? (coverOff ? '2P*' : '2P') : '1P';
}

function syncWarmPaperUI() {
  const level = Number(state.warmPaper) || 0;
  const btn = document.getElementById('btn-warm-paper-toggle');
  if (btn) {
    btn.classList.toggle('mono-btn-solid', level > 0);
    btn.classList.toggle('mono-btn', level === 0);
    btn.textContent = level > 0 ? `Warm ${level}` : 'Warm';
  }
  const wrapper = document.getElementById('sheet-wrapper');
  if (wrapper) {
    wrapper.classList.remove('warm-paper', 'warm-paper-1', 'warm-paper-2', 'warm-paper-3');
    if (level >= 1 && level <= 3) {
      wrapper.classList.add(`warm-paper-${level}`);
    }
  }
}

function syncCropButtonUI() {
  const btn = document.getElementById('btn-crop-toggle');
  if (!btn) return;
  const ctx = getPageContextAt(state.pageNum);
  const sc = ctx?.score;
  const active = sc ? (sc.cropActive !== undefined ? !!sc.cropActive : !!sc.autoCrop) : false;
  const manual = sc?.manualCrops ? parseCropRect(sc.manualCrops[ctx.realPage]) : null;
  const rot = sc ? getPageRotation(sc, ctx.realPage) : 0;
  const hasActiveManual = !!(active && manual && !isFullCropRect(manual));
  const hasActiveRot = !!(active && rot !== 0);
  const hasActiveAuto = !!(active && sc?.autoCrop && !manual);
  const isLit = hasActiveManual || hasActiveRot || hasActiveAuto;

  btn.classList.toggle('mono-btn-solid', isLit);
  btn.classList.toggle('mono-btn', !isLit);
  btn.textContent = hasActiveManual || hasActiveRot ? 'Crop*' : 'Crop';
}

function syncPedalJumpToggleUI() {
  const btn = document.getElementById('btn-pedal-jump-toggle');
  if (btn) {
    btn.classList.toggle('mono-btn-solid', !!state.pedalJumpsEnabled);
    btn.classList.toggle('mono-btn', !state.pedalJumpsEnabled);
  }
  const resetBtn = document.getElementById('btn-reset-jump-passes');
  if (resetBtn) {
    const hasHistory = state.jumpPassCounts.size > 0 || state.pedalJumpHistory.length > 0;
    resetBtn.style.display = state.pedalJumpsEnabled && hasHistory ? 'inline-flex' : 'none';
  }
}

function findArmedPedalJumpHint() {
  if (!state.pedalJumpsEnabled) return null;
  const splitActive = isHalfPageSplitActive();
  const leftCtx = getPageContextAt(state.pageNum);
  const splitRatio = splitActive ? getHalfPageSplitRatio(leftCtx?.score, leftCtx?.realPage) : 0.5;
  const panes = [
    { ctx: leftCtx, strokes: state.strokes || [], isNextHalf: false }
  ];
  if (splitActive && state.pageNum + 1 <= state.totalPages) {
    panes.push({
      ctx: getPageContextAt(state.pageNum + 1),
      strokes: state.strokesNextHalf || [],
      isNextHalf: true
    });
  } else if (hasRightPageInView(state.pageNum)) {
    panes.push({
      ctx: getPageContextAt(state.pageNum + 1),
      strokes: getStrokesForPane('right'),
      isNextHalf: false
    });
  }

  for (const { ctx, strokes, isNextHalf } of panes) {
    if (!ctx?.score) continue;
    const sortedJumps = strokes
      .filter((it) => {
        if (!it || it.type !== 'jump' || !it.pedalEnabled) return false;
        if (isNextHalf) return isJumpPinEligibleInNextHalfSplit(it, ctx.score, ctx.realPage, splitRatio);
        if (splitActive) return getJumpPinVisiblePoint(it, ctx.score, ctx.realPage).y >= splitRatio;
        return true;
      })
      .slice()
      .sort((a, b) => (a.y || 0) - (b.y || 0) || (a.x || 0) - (b.x || 0));

    for (const item of sortedJumps) {
      const key = getJumpPinKey(ctx.score.id, ctx.realPage, item);
      const status = getJumpPinStatus(item, key);
      if (status.armedNow) return { item, status, score: ctx.score };
    }
  }
  return null;
}

function updateStageNextHint() {
  const hintEl = document.getElementById('stage-next-hint');
  if (!hintEl) return;

  const parts = [];
  const armed = findArmedPedalJumpHint();
  if (!armed && isHalfPageModeEnabled() && !state.halfPageOffset && state.pageNum < state.totalPages) {
    parts.push('½P');
  }
  if (armed) {
    const { item, status, score } = armed;
    const res = resolveDestinationResolution(item, score);
    const lbl = item.text ? `${item.text} · ` : '';
    const targetLabel =
      state.activeSetlist && res.found && res.readerPage !== item.targetPage
        ? `p.${item.targetPage} (sl p.${res.readerPage})`
        : `p.${item.targetPage}`;
    const suffix =
      status.maxTriggers === 0
        ? ' (∞)'
        : status.maxTriggers > 1
          ? ` (${status.nextStep}/${status.maxTriggers})`
          : '';
    parts.push(`↷ ${lbl}${targetLabel}${suffix}`);
  }

  if (parts.length > 0) {
    hintEl.textContent = parts.join('  •  ');
    hintEl.style.display = 'block';
  } else {
    hintEl.style.display = 'none';
  }
  syncPedalJumpToggleUI();
}

function updateZoomControlsUI() {
  const pctEl = document.getElementById('btn-zoom-100');
  const fitBtn = document.getElementById('btn-zoom-fit');
  const displayPct = Math.round((state.zoomRatio || 1) * 100);
  if (pctEl) pctEl.textContent = `${displayPct}%`;
  if (fitBtn) {
    if (state.zoomMode === 'custom') {
      fitBtn.textContent = 'Fit';
      fitBtn.classList.add('mono-btn-solid');
      fitBtn.classList.remove('mono-btn');
    } else {
      fitBtn.textContent = state.zoomMode === 'fit-width' ? 'Width' : 'Page';
      fitBtn.classList.remove('mono-btn-solid');
      fitBtn.classList.add('mono-btn');
    }
  }
}

export function beginReaderDocumentOpen(loadingTitle = '') {
  const openToken = ++readerOpenSeq;
  state.isRendering = false;
  state.pendingPage = null;
  currentSplitComposite = null;
  activeDividerDrag = null;
  state.isDraggingDivider = false;
  lastOpenedDocumentId = null;
  state.halfSplitTopBox = null;

  clearReaderStageSurface(loadingTitle);
  resetAnnotationInteractionState({ exitDrawMode: true });

  const viewLibrary = document.getElementById('view-library');
  const viewReader = document.getElementById('view-reader');
  if (viewLibrary) viewLibrary.style.display = 'none';
  if (viewReader) viewReader.style.display = 'flex';
  refreshIosStatusBarStrip();
  focusReaderPedalInput();
  return openToken;
}

export function isReaderOpenTokenCurrent(openToken) {
  return openToken === readerOpenSeq;
}

export function abortReaderDocumentOpen(openToken, errorToast = null) {
  if (openToken !== readerOpenSeq) return;
  state.isRendering = false;
  state.pendingPage = null;
  const viewLibrary = document.getElementById('view-library');
  const viewReader = document.getElementById('view-reader');
  if (viewReader) viewReader.style.display = 'none';
  if (viewLibrary) viewLibrary.style.display = 'flex';
  refreshIosStatusBarStrip();
  if (errorToast) showToast(errorToast);
}

export async function openScoreInReader(scoreId, initialPage) {
  const score = state.scores.find((s) => s.id === scoreId);
  if (!score) return;

  const openToken = beginReaderDocumentOpen(score.title || '');

  await new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)));
  if (!isReaderOpenTokenCurrent(openToken)) return;

  try {
    const pdf = await loadPdfDocumentForScore(score);
    if (!isReaderOpenTokenCurrent(openToken)) return;

    score.lastOpenedAt = Date.now();
    dbPut('scores', score).catch(() => {});

    state.activeSetlist = null;
    state.virtualPages = [];
    state.currentScore = score;
    state.setlistCoverOffset = false;
    state.pdfDoc = pdf;
    state.totalPages = pdf.numPages;

    if ((score.halfPageMode || (score.halfPages && score.halfPages.length > 0)) && state.twoPageMode) {
      state.twoPageMode = false;
    }

    state.pageNum = normalizePageForSpread(initialPage || score.lastPage || 1);
    state.halfPageOffset = false;
    state.strokes = [];
    state.strokesRight = [];
    state.strokesNextHalf = [];
    state.hideAnnotations = false;
    syncHideAnnotationsButtonUI();
    syncTwoPageButtonUI();
    resetPedalJumpSession();

    state.zoomMode = 'fit-page';
    state.zoomRatio = 1.0;
    state.customScale = 1.0;
    state.lastRenderedPageKey = null;
    lastOpenedDocumentId = `sc_${score.id}`;
    clearPageRenderCache();
    await renderCurrentPage();
  } catch (err) {
    console.error('Error opening PDF:', err);
    abortReaderDocumentOpen(openToken, 'Unable to open this PDF');
  }
}

function computeHalfSplitTopBox(w, h, nw, nh, splitRatio) {
  const splitH = Math.max(1, Math.min(h - 1, Math.floor(h * splitRatio)));
  const splitNh = Math.max(1, Math.min(nh - 1, Math.floor(nh * splitRatio)));
  if (nw === w && nh === h) {
    return { dx: 0, dw: w, drawSplitH: splitH, fullDh: h, splitH, splitNh, isDefault: true };
  }
  const fitScale = Math.min(w / Math.max(1, nw), splitH / Math.max(1, splitNh));
  const dw = Math.max(1, Math.min(w, Math.round(nw * fitScale)));
  const drawSplitH = Math.max(1, Math.min(splitH, Math.round(splitNh * fitScale)));
  const fullDh = Math.max(1, Math.round(nh * fitScale));
  const dx = Math.floor((w - dw) / 2);
  return {
    dx,
    dw,
    drawSplitH,
    fullDh,
    splitH,
    splitNh,
    xRatio: dx / w,
    wRatio: dw / w,
    hRatio: fullDh / h,
    isDefault: dx === 0 && dw === w && fullDh === h
  };
}

async function applyRenderedPageEntryToStage(
  ctx,
  entry,
  rightCtx = null,
  rightEntry = null,
  nextHalfCtx = null,
  nextHalfEntry = null,
  expectedOpenToken = readerOpenSeq
) {
  const stageViewport = document.getElementById('stage-viewport');
  const sheetWrapper = document.getElementById('sheet-wrapper');
  const paneLeft = document.getElementById('sheet-pane-left');
  const paneRight = document.getElementById('sheet-pane-right');
  const pdfCanvas = document.getElementById('pdf-canvas');
  const pdfCtx = pdfCanvas.getContext('2d', { alpha: false });
  const drawCanvas = document.getElementById('draw-canvas');

  const savedAnn = await dbGet('annotations', `${ctx.score.id}_p${ctx.realPage}`);
  if (expectedOpenToken !== readerOpenSeq) return;

  const hasRight = !!(state.twoPageMode && rightCtx && rightEntry && paneRight);
  const isHalfSplit = !!(!hasRight && nextHalfCtx && nextHalfEntry && isHalfPageSplitActive());

  let savedAnnNext = null;
  if (isHalfSplit) {
    savedAnnNext = await dbGet('annotations', `${nextHalfCtx.score.id}_p${nextHalfCtx.realPage}`);
    if (expectedOpenToken !== readerOpenSeq) return;
  }

  let savedAnnRight = null;
  if (hasRight) {
    savedAnnRight = await dbGet('annotations', `${rightCtx.score.id}_p${rightCtx.realPage}`);
    if (expectedOpenToken !== readerOpenSeq) return;
  }

  state.customScale = entry.scale;
  state.zoomRatio = entry.zoomRatio || 1.0;

  if (paneLeft) {
    paneLeft.style.width = `${Math.floor(entry.cssWidth)}px`;
    paneLeft.style.height = `${Math.floor(entry.cssHeight)}px`;
  }

  const w = entry.canvas.width;
  const h = entry.canvas.height;
  pdfCanvas.width = w;
  pdfCanvas.height = h;
  drawCanvas.width = w;
  drawCanvas.height = h;

  state.strokes = savedAnn && Array.isArray(savedAnn.strokes) ? savedAnn.strokes : [];
  state.redoStack = [];

  if (isHalfSplit) {
    currentSplitComposite = { ctx, nextHalfCtx, entry, nextHalfEntry };
    const splitRatio = getHalfPageSplitRatio(ctx.score, ctx.realPage);
    const nw = nextHalfEntry.canvas.width;
    const nh = nextHalfEntry.canvas.height;
    const topBox = computeHalfSplitTopBox(w, h, nw, nh, splitRatio);
    state.halfSplitTopBox = topBox.isDefault ? null : topBox;

    pdfCtx.fillStyle = '#FFFFFF';
    pdfCtx.fillRect(0, 0, w, h);
    pdfCtx.drawImage(
      nextHalfEntry.canvas,
      0, 0, nw, topBox.splitNh,
      topBox.dx, 0, topBox.dw, topBox.drawSplitH
    );
    pdfCtx.drawImage(
      entry.canvas,
      0, topBox.splitH, w, h - topBox.splitH,
      0, topBox.splitH, w, h - topBox.splitH
    );

    state.strokesNextHalf = savedAnnNext && Array.isArray(savedAnnNext.strokes) ? savedAnnNext.strokes : [];
  } else {
    currentSplitComposite = null;
    state.halfSplitTopBox = null;
    pdfCtx.drawImage(entry.canvas, 0, 0);
    state.strokesNextHalf = [];
  }
  syncHalfPageDividerUI();

  sheetWrapper.classList.toggle('two-page-spread', hasRight);

  if (hasRight) {
    paneRight.style.display = 'block';
    paneRight.style.width = `${Math.floor(rightEntry.cssWidth)}px`;
    paneRight.style.height = `${Math.floor(rightEntry.cssHeight)}px`;

    const pdfCanvasRight = document.getElementById('pdf-canvas-right');
    const pdfCtxRight = pdfCanvasRight.getContext('2d', { alpha: false });
    const drawCanvasRight = document.getElementById('draw-canvas-right');

    pdfCanvasRight.width = rightEntry.canvas.width;
    pdfCanvasRight.height = rightEntry.canvas.height;
    pdfCtxRight.drawImage(rightEntry.canvas, 0, 0);
    drawCanvasRight.width = rightEntry.canvas.width;
    drawCanvasRight.height = rightEntry.canvas.height;

    state.strokesRight = savedAnnRight && Array.isArray(savedAnnRight.strokes) ? savedAnnRight.strokes : [];
    state.redoStackRight = [];

    const totalW = Math.floor(entry.cssWidth + rightEntry.cssWidth + 12);
    const maxH = Math.floor(Math.max(entry.cssHeight, rightEntry.cssHeight));
    sheetWrapper.style.width = `${totalW}px`;
    sheetWrapper.style.height = `${maxH}px`;
    state.lastRenderViewport = { width: totalW, height: maxH };
  } else {
    if (paneRight) paneRight.style.display = 'none';
    state.strokesRight = [];
    state.redoStackRight = [];

    sheetWrapper.style.width = `${Math.floor(entry.cssWidth)}px`;
    sheetWrapper.style.height = `${Math.floor(entry.cssHeight)}px`;
    state.lastRenderViewport = { width: entry.cssWidth, height: entry.cssHeight };
  }

  state.selectedIndex = -1;
  state.activePane = 'left';
  hideSelectionFloatingBar();
  redrawAnnotations();
  updateReaderHeaderAndControls(ctx, hasRight ? rightCtx : null, isHalfSplit);
  updateZoomControlsUI();
  syncTwoPageButtonUI();
  syncHalfPageButtonUI();
  syncCropButtonUI();
  syncWarmPaperUI();
  updateStageNextHint();

  const pageKey = `${ctx.isSetlist ? 'sl' : 'sc'}_${state.pageNum}_${isHalfSplit ? 'half' : 'full'}_${ctx.score.id}_${ctx.realPage}_${hasRight ? '2p' : '1p'}`;
  if (state.lastRenderedPageKey !== pageKey) {
    state.lastRenderedPageKey = pageKey;
    stageViewport.scrollTop = 0;
    stageViewport.scrollLeft = 0;
  }

  if (!ctx.isSetlist && ctx.score.lastPage !== ctx.realPage) {
    ctx.score.lastPage = ctx.realPage;
    await dbPut('scores', ctx.score);
  }
}

export async function renderCurrentPage() {
  const ctx = getPageContextAt(state.pageNum);
  if (!ctx) return;

  const renderToken = readerOpenSeq;

  const docId = state.activeSetlist
    ? `sl_${state.activeSetlist.id}`
    : state.currentScore
      ? `sc_${state.currentScore.id}`
      : null;
  if (docId && docId !== lastOpenedDocumentId) {
    lastOpenedDocumentId = docId;
    state.halfPageOffset = false;
    state.strokesNextHalf = [];
    state.hideAnnotations = false;
    syncHideAnnotationsButtonUI();
    currentSplitComposite = null;
    resetPedalJumpSession();
    if ((ctx.score?.halfPageMode || (ctx.score?.halfPages?.length > 0)) && state.twoPageMode) {
      state.twoPageMode = false;
    }
    syncTwoPageButtonUI();
    state.pageNum = normalizePageForSpread(state.pageNum);
    state.zoomMode = 'fit-page';
    state.zoomRatio = 1.0;
    state.customScale = 1.0;
    state.lastRenderedPageKey = null;
    clearPageRenderCache();
  }

  if (!isHalfPageModeEnabled() || state.pageNum >= state.totalPages) {
    state.halfPageOffset = false;
  }

  const rightCtx = hasRightPageInView(state.pageNum)
    ? getPageContextAt(state.pageNum + 1)
    : null;

  const splitActive = isHalfPageSplitActive();
  const nextHalfCtx = splitActive ? getPageContextAt(state.pageNum + 1) : null;

  const sessionId = ++state.preloadSessionId;
  const layoutSignature = getCurrentLayoutSignature();
  const cacheKey = `${ctx.score.id}_p${ctx.realPage}`;
  const cachedEntry = state.pageRenderCache.get(cacheKey);

  const rightCacheKey = rightCtx ? `${rightCtx.score.id}_p${rightCtx.realPage}` : null;
  const cachedRightEntry = rightCacheKey ? state.pageRenderCache.get(rightCacheKey) : null;

  const nextHalfCacheKey = nextHalfCtx ? `${nextHalfCtx.score.id}_p${nextHalfCtx.realPage}` : null;
  const cachedNextHalfEntry = nextHalfCacheKey ? state.pageRenderCache.get(nextHalfCacheKey) : null;

  const leftReady =
    cachedEntry &&
    cachedEntry.layoutSignature === layoutSignature &&
    cachedEntry.rotation === getActivePageRotation(ctx.score, ctx.realPage);
  const rightReady =
    !rightCtx ||
    (cachedRightEntry &&
      cachedRightEntry.layoutSignature === layoutSignature &&
      cachedRightEntry.rotation === getActivePageRotation(rightCtx.score, rightCtx.realPage));
  const nextHalfReady =
    !nextHalfCtx ||
    (cachedNextHalfEntry &&
      cachedNextHalfEntry.layoutSignature === layoutSignature &&
      cachedNextHalfEntry.rotation === getActivePageRotation(nextHalfCtx.score, nextHalfCtx.realPage));

  if (leftReady && rightReady && nextHalfReady && !state.isRendering) {
    state.pageRenderCache.delete(cacheKey);
    state.pageRenderCache.set(cacheKey, cachedEntry);
    if (rightCacheKey && cachedRightEntry) {
      state.pageRenderCache.delete(rightCacheKey);
      state.pageRenderCache.set(rightCacheKey, cachedRightEntry);
    }
    if (nextHalfCacheKey && cachedNextHalfEntry) {
      state.pageRenderCache.delete(nextHalfCacheKey);
      state.pageRenderCache.set(nextHalfCacheKey, cachedNextHalfEntry);
    }
    await applyRenderedPageEntryToStage(
      ctx,
      cachedEntry,
      rightCtx,
      cachedRightEntry,
      nextHalfCtx,
      cachedNextHalfEntry,
      renderToken
    );
    if (renderToken !== readerOpenSeq) return;
    schedulePreloadNeighbors(state.pageNum, sessionId);
    return;
  }

  if (state.isRendering) {
    state.pendingPage = state.pageNum;
    return;
  }

  state.isRendering = true;
  try {
    const entry = await renderPageToCache(ctx, layoutSignature);
    if (renderToken !== readerOpenSeq) return;
    const rightEntry = rightCtx ? await renderPageToCache(rightCtx, layoutSignature) : null;
    if (renderToken !== readerOpenSeq) return;
    const nextHalfEntry = nextHalfCtx ? await renderPageToCache(nextHalfCtx, layoutSignature) : null;
    if (renderToken !== readerOpenSeq) return;
    await applyRenderedPageEntryToStage(
      ctx,
      entry,
      rightCtx,
      rightEntry,
      nextHalfCtx,
      nextHalfEntry,
      renderToken
    );
    if (renderToken !== readerOpenSeq) return;
    schedulePreloadNeighbors(state.pageNum, sessionId);
  } catch (err) {
    console.error('Page render error:', err);
  } finally {
    if (renderToken === readerOpenSeq) {
      state.isRendering = false;
      if (state.pendingPage !== null) {
        const next = state.pendingPage;
        state.pendingPage = null;
        state.pageNum = normalizePageForSpread(next);
        await renderCurrentPage();
      }
    }
  }
}

function updateReaderHeaderAndControls(ctx, rightCtx = null, isHalfSplit = false) {
  const titleEl = document.getElementById('reader-doc-title');
  const folderBadge = document.getElementById('reader-folder-badge');
  const folderDot = document.getElementById('reader-folder-dot');

  if (ctx.isSetlist) {
    if (rightCtx && rightCtx.pieceTitle !== ctx.pieceTitle) {
      titleEl.textContent = `${ctx.setlist.name} — ${ctx.pieceTitle} / ${rightCtx.pieceTitle}`;
    } else {
      titleEl.textContent = `${ctx.setlist.name} — ${ctx.pieceTitle}`;
    }
    folderBadge.style.display = 'inline';
    if (rightCtx) {
      folderBadge.textContent =
        rightCtx.score.id === ctx.score.id
          ? `${ctx.score.title} (pp. ${ctx.realPage}–${rightCtx.realPage})`
          : `${ctx.score.title} (p.${ctx.realPage}) • ${rightCtx.score.title} (p.${rightCtx.realPage})`;
    } else {
      folderBadge.textContent = `${ctx.score.title} (Page ${ctx.realPage})`;
    }
    folderDot.style.display = 'inline';
  } else {
    titleEl.textContent = ctx.score.title;
    const folder = state.folders.find((f) => f.id === ctx.score.folderId);
    if (folder) {
      folderBadge.style.display = 'inline';
      folderBadge.textContent = folder.name;
      folderDot.style.display = 'inline';
    } else {
      folderBadge.style.display = 'none';
      folderDot.style.display = 'none';
    }
  }

  const currentLabel = ctx.score.bookmarkLabels?.[ctx.realPage];
  const labelSuffix = currentLabel ? ` — ★ ${currentLabel}` : '';

  if (rightCtx) {
    document.getElementById('reader-page-info').textContent =
      `Pages ${state.pageNum}–${state.pageNum + 1} / ${state.totalPages}${labelSuffix}`;
  } else if (isHalfSplit) {
    document.getElementById('reader-page-info').textContent =
      `Page ${state.pageNum}½ / ${state.totalPages} (p.${state.pageNum + 1} ↑ / p.${state.pageNum} ↓)${labelSuffix}`;
  } else {
    document.getElementById('reader-page-info').textContent =
      `Page ${state.pageNum} / ${state.totalPages}${labelSuffix}`;
  }

  const slider = document.getElementById('reader-page-slider');
  slider.min = 1;
  slider.max = Math.max(1, state.totalPages);
  slider.value = state.pageNum;

  const lastVisible = rightCtx ? state.pageNum + 1 : state.pageNum;
  const canUndoPedalJump =
    state.pedalJumpsEnabled &&
    state.pedalJumpHistory.length > 0 &&
    state.pedalJumpHistory[state.pedalJumpHistory.length - 1].toPage === state.pageNum &&
    !state.halfPageOffset;

  document.getElementById('btn-prev-page').disabled = state.pageNum <= 1 && !state.halfPageOffset && !canUndoPedalJump;
  document.getElementById('btn-next-page').disabled =
    lastVisible >= state.totalPages && !state.halfPageOffset && !findArmedPedalJumpHint();

  const isStarred = (ctx.score.bookmarks || []).includes(ctx.realPage);
  const starBtn = document.getElementById('btn-reader-star');
  starBtn.innerHTML = isStarred ? '&#9733;' : '&#9734;';
  starBtn.classList.toggle('mono-btn-solid', isStarred);
  starBtn.classList.toggle('mono-btn', !isStarred);

  const bms = (ctx.score.bookmarks || []).slice().sort((a, b) => a - b);
  document.getElementById('reader-bm-count').textContent = bms.length;
  renderBookmarksPopoverList(ctx, bms);
}

export function goToPage(target) {
  if (!state.totalPages) return;
  const aligned = normalizePageForSpread(target);
  if (aligned === state.pageNum && !state.halfPageOffset) {
    const slider = document.getElementById('reader-page-slider');
    if (slider) slider.value = state.pageNum;
    return;
  }
  state.halfPageOffset = false;
  state.pageNum = aligned;
  renderCurrentPage();
}

function tryHandlePedalJumpOnExit(fromPedal) {
  if (!state.pedalJumpsEnabled) return false;

  const splitActive = isHalfPageSplitActive();
  const leftCtx = getPageContextAt(state.pageNum);
  const splitRatio = splitActive ? getHalfPageSplitRatio(leftCtx?.score, leftCtx?.realPage) : 0.5;
  const panes = [
    { ctx: leftCtx, strokes: state.strokes || [], isNextHalf: false }
  ];
  if (splitActive && state.pageNum + 1 <= state.totalPages) {
    panes.push({
      ctx: getPageContextAt(state.pageNum + 1),
      strokes: state.strokesNextHalf || [],
      isNextHalf: true
    });
  } else if (hasRightPageInView(state.pageNum)) {
    panes.push({
      ctx: getPageContextAt(state.pageNum + 1),
      strokes: getStrokesForPane('right'),
      isNextHalf: false
    });
  }

  const increments = [];
  let triggeredPin = null;
  let triggeredScore = null;

  outer: for (const { ctx, strokes, isNextHalf } of panes) {
    if (!ctx?.score) continue;
    const sortedJumps = strokes
      .filter((it) => {
        if (!it || it.type !== 'jump' || !it.pedalEnabled) return false;
        if (isNextHalf) return isJumpPinEligibleInNextHalfSplit(it, ctx.score, ctx.realPage, splitRatio);
        if (splitActive) return getJumpPinVisiblePoint(it, ctx.score, ctx.realPage).y >= splitRatio;
        return true;
      })
      .slice()
      .sort((a, b) => (a.y || 0) - (b.y || 0) || (a.x || 0) - (b.x || 0));

    for (const item of sortedJumps) {
      const key = getJumpPinKey(ctx.score.id, ctx.realPage, item);
      const status = getJumpPinStatus(item, key);
      if (status.usedUp) continue;

      if (isNextHalf && !status.armedNow) continue;

      const nextCount = status.usedCount + 1;
      increments.push([key, status.usedCount]);
      state.jumpPassCounts.set(key, nextCount);

      if (nextCount >= status.startPass && (status.maxTriggers === 0 || nextCount <= status.endPass)) {
        triggeredPin = item;
        triggeredScore = ctx.score;
        break outer;
      }
    }
  }

  if (!triggeredPin) {
    if (increments.length > 0) syncPedalJumpToggleUI();
    return false;
  }

  const resolution = resolveDestinationResolution(triggeredPin, triggeredScore);
  if (!resolution.found) {
    for (const [key, prevCount] of increments) {
      if (prevCount <= 0) state.jumpPassCounts.delete(key);
      else state.jumpPassCounts.set(key, prevCount);
    }
    syncPedalJumpToggleUI();
    showToast(`Jump target p.${resolution.realTargetPage} is not included in this setlist`);
    return true;
  }

  const originPage = state.pageNum;
  const originHalf = state.halfPageOffset;
  const destinationPage = resolution.readerPage;

  state.pedalJumpHistory.push({
    fromPage: originPage,
    fromHalfOffset: originHalf,
    toPage: destinationPage,
    increments,
    label: triggeredPin.text || ''
  });

  executeJumpPinNavigation(triggeredPin, { silentToast: fromPedal, sourceScore: triggeredScore });
  if (fromPedal) {
    const destText =
      state.activeSetlist && destinationPage !== resolution.realTargetPage
        ? `p.${resolution.realTargetPage} (setlist p.${destinationPage})`
        : `p.${destinationPage}`;
    const lbl = triggeredPin.text ? `${triggeredPin.text} → ${destText}` : `Jump → ${destText}`;
    triggerPedalBadge(`Pedal Jump: ${lbl}`);
  }
  syncPedalJumpToggleUI();
  return true;
}

export function nextPage(fromPedal) {
  if (
    isHalfPageModeEnabled() &&
    !state.halfPageOffset &&
    state.pageNum < state.totalPages &&
    !findArmedPedalJumpHint()
  ) {
    state.halfPageOffset = true;
    renderCurrentPage();
    if (fromPedal) triggerPedalBadge('Pedal: Half Page');
    return;
  }

  if (tryHandlePedalJumpOnExit(fromPedal)) {
    return;
  }

  if (state.halfPageOffset && state.pageNum < state.totalPages) {
    state.halfPageOffset = false;
    state.pageNum = Math.min(state.totalPages, state.pageNum + 1);
    renderCurrentPage();
    if (fromPedal) triggerPedalBadge('Pedal: Next');
    return;
  }

  if (state.twoPageMode) {
    if (isCoverOffsetActive() && state.pageNum === 1) {
      if (state.totalPages >= 2) {
        goToPage(2);
        if (fromPedal) triggerPedalBadge('Pedal: Next');
      } else if (fromPedal) {
        triggerPedalBadge('End of score');
      }
      return;
    }

    const lastVisible = hasRightPageInView(state.pageNum) ? state.pageNum + 1 : state.pageNum;
    if (lastVisible < state.totalPages) {
      goToPage(Math.min(state.totalPages, state.pageNum + 2));
      if (fromPedal) triggerPedalBadge('Pedal: Next');
    } else if (fromPedal) {
      triggerPedalBadge('End of score');
    }
    return;
  }

  if (state.pageNum < state.totalPages) {
    goToPage(Math.min(state.totalPages, state.pageNum + 1));
    if (fromPedal) triggerPedalBadge('Pedal: Next');
  } else if (fromPedal) {
    triggerPedalBadge('End of score');
  }
}

export function prevPage(fromPedal) {
  if (state.pedalJumpsEnabled && state.pedalJumpHistory.length > 0) {
    const lastJump = state.pedalJumpHistory[state.pedalJumpHistory.length - 1];
    if (lastJump.toPage === state.pageNum && !state.halfPageOffset) {
      state.pedalJumpHistory.pop();
      for (const [key, prevCount] of lastJump.increments || []) {
        if (prevCount <= 0) state.jumpPassCounts.delete(key);
        else state.jumpPassCounts.set(key, prevCount);
      }
      hideJumpReturnBadge();
      state.pageNum = lastJump.fromPage;
      state.halfPageOffset = !!lastJump.fromHalfOffset;
      renderCurrentPage();
      if (fromPedal) triggerPedalBadge(`Pedal: Back to p.${lastJump.fromPage}`);
      return;
    }
  }

  if (state.halfPageOffset) {
    state.halfPageOffset = false;
    renderCurrentPage();
    if (fromPedal) triggerPedalBadge('Pedal: Previous Half');
    return;
  }

  if (state.pageNum > 1) {
    if (!state.twoPageMode) {
      const prevPageNum = state.pageNum - 1;
      const prevCtx = getPageContextAt(prevPageNum);
      if (isHalfPageEnabledForPage(prevCtx)) {
        state.pageNum = prevPageNum;
        state.halfPageOffset = true;
        renderCurrentPage();
        if (fromPedal) triggerPedalBadge('Pedal: Previous Half');
        return;
      }
      goToPage(Math.max(1, state.pageNum - 1));
      if (fromPedal) triggerPedalBadge('Pedal: Previous');
      return;
    }

    if (isCoverOffsetActive()) {
      const target = state.pageNum <= 3 ? 1 : state.pageNum - 2;
      goToPage(target);
      if (fromPedal) triggerPedalBadge('Pedal: Previous');
      return;
    }

    goToPage(Math.max(1, state.pageNum - 2));
    if (fromPedal) triggerPedalBadge('Pedal: Previous');
  } else if (fromPedal) {
    triggerPedalBadge('Start of score');
  }
}

export function initReader({ refreshLibraryData, openSetlistEditor }) {
  refreshLibraryDataFn = refreshLibraryData;
  openSetlistEditorFn = openSetlistEditor;
  window.__leggioGoToPage = goToPage;

  const viewLibrary = document.getElementById('view-library');
  const viewReader = document.getElementById('view-reader');
  const stageViewport = document.getElementById('stage-viewport');
  const sheetWrapper = document.getElementById('sheet-wrapper');

  document.getElementById('btn-back-library').addEventListener('click', () => {
    readerOpenSeq++;
    state.isRendering = false;
    state.pendingPage = null;
    state.halfSplitTopBox = null;
    closeQuickJumpPopover(false);
    setStageMode(false);
    exitBrowserFullscreenIfActive();
    resetAnnotationInteractionState({ exitDrawMode: true });
    state.halfPageOffset = false;
    state.strokesNextHalf = [];
    state.hideAnnotations = false;
    state.setlistCoverOffset = false;
    syncHideAnnotationsButtonUI();
    currentSplitComposite = null;
    activeDividerDrag = null;
    state.isDraggingDivider = false;
    resetPedalJumpSession();
    lastOpenedDocumentId = null;
    const rpi = document.getElementById('reader-pedal-input');
    if (rpi) rpi.blur();
    viewReader.style.display = 'none';
    viewLibrary.style.display = 'flex';
    if (refreshLibraryDataFn) refreshLibraryDataFn();
    refreshIosStatusBarStrip();
    flushCloudSyncIfDirty();
  });

  document.getElementById('btn-reader-add-to-setlist').addEventListener('click', () => {
    readerOpenSeq++;
    state.isRendering = false;
    state.pendingPage = null;
    state.halfSplitTopBox = null;
    closeQuickJumpPopover(false);
    const ctx = getCurrentPageContext('left');
    if (!ctx) return;
    setStageMode(false);
    exitBrowserFullscreenIfActive();
    resetAnnotationInteractionState({ exitDrawMode: true });
    lastOpenedDocumentId = null;
    viewReader.style.display = 'none';
    viewLibrary.style.display = 'flex';
    activeDividerDrag = null;
    state.isDraggingDivider = false;
    flushCloudSyncIfDirty();
    if (openSetlistEditorFn) {
      openSetlistEditorFn(state.setlists.length === 1 ? state.setlists[0].id : null, ctx.score.id, ctx.realPage);
    }
  });

  // Quick Jump Popover (Header Title / Page Click with Thumbnails + Numeric Input)
  const quickJumpBtn = document.getElementById('btn-reader-quick-jump');
  const quickJumpPop = document.getElementById('popover-quick-jump');
  const quickJumpForm = document.getElementById('quick-jump-form');
  const quickJumpInput = document.getElementById('quick-jump-page-input');
  const quickJumpHeading = document.getElementById('quick-jump-heading');
  const quickJumpRangeLbl = document.getElementById('quick-jump-range-label');
  const quickJumpSetlistWrap = document.getElementById('quick-jump-setlist-wrap');
  const quickJumpSetlistItems = document.getElementById('quick-jump-setlist-items');
  const quickJumpFavBar = document.getElementById('quick-jump-favorites-bar');
  const quickJumpThumbGrid = document.getElementById('quick-jump-thumb-grid');

  let qjRenderToken = 0;
  let qjObserver = null;
  let qjRenderQueue = [];
  let qjQueueRunning = false;

  function cleanupQuickJumpThumbs() {
    qjRenderToken++;
    qjRenderQueue = [];
    qjQueueRunning = false;
    if (qjObserver) {
      qjObserver.disconnect();
      qjObserver = null;
    }
    if (quickJumpThumbGrid) {
      quickJumpThumbGrid.querySelectorAll('canvas').forEach((cv) => {
        cv.width = 0;
        cv.height = 0;
      });
      quickJumpThumbGrid.innerHTML = '';
    }
  }

  closeQuickJumpPopoverFn = (restoreFocus = false) => {
    cleanupQuickJumpThumbs();
    if (quickJumpPop && quickJumpPop.style.display !== 'none') {
      quickJumpPop.style.display = 'none';
      if (restoreFocus) focusReaderPedalInput();
    }
  };

  async function processQuickJumpThumbQueue(token) {
    if (qjQueueRunning) return;
    qjQueueRunning = true;

    try {
      while (qjRenderQueue.length > 0) {
        if (
          token !== qjRenderToken ||
          !quickJumpPop ||
          quickJumpPop.style.display === 'none'
        ) {
          return;
        }
        const { pageNum, canvas } = qjRenderQueue.shift();
        if (!canvas || canvas.dataset.rendered === '1') continue;

        try {
          const ctx = getPageContextAt(pageNum);
          if (!ctx || !ctx.score) continue;
          const pdf = await loadPdfDocumentForScore(ctx.score);
          if (token !== qjRenderToken) return;
          const page = await pdf.getPage(ctx.realPage);
          if (token !== qjRenderToken) return;

          const totalRot = ((page.rotate || 0) + getActivePageRotation(ctx.score, ctx.realPage)) % 360;
          const baseVp = page.getViewport({ scale: 1, rotation: totalRot });
          const dpr = Math.min(window.devicePixelRatio || 1, 1.5);
          const targetWidth = 130 * dpr;
          const scale = Math.max(0.15, Math.min(1.2, targetWidth / Math.max(1, baseVp.width)));
          const vp = page.getViewport({ scale, rotation: totalRot });

          canvas.width = Math.max(1, Math.floor(vp.width));
          canvas.height = Math.max(1, Math.floor(vp.height));
          const c2d = canvas.getContext('2d', { alpha: false });
          c2d.fillStyle = '#FFFFFF';
          c2d.fillRect(0, 0, canvas.width, canvas.height);

          await page.render({ canvasContext: c2d, viewport: vp }).promise;
          if (token !== qjRenderToken) return;
          canvas.dataset.rendered = '1';
        } catch (err) {}

        await new Promise((r) => setTimeout(r, 12));
      }
    } finally {
      qjQueueRunning = false;
    }
  }

  function renderQuickJumpPopoverContent() {
    cleanupQuickJumpThumbs();
    const token = qjRenderToken;
    const total = Math.max(1, state.totalPages || 1);

    if (quickJumpInput) {
      quickJumpInput.min = 1;
      quickJumpInput.max = total;
      quickJumpInput.value = String(state.pageNum || 1);
    }
    if (quickJumpRangeLbl) {
      quickJumpRangeLbl.textContent = `1–${total}`;
    }

    const activeCtx = getPageContextAt(state.pageNum);
    const isSetlist = !!(state.activeSetlist && Array.isArray(state.virtualPages) && state.virtualPages.length > 0);

    if (isSetlist) {
      if (quickJumpHeading) quickJumpHeading.textContent = 'Setlist Quick Jump';
      if (quickJumpFavBar) {
        quickJumpFavBar.innerHTML = '';
        quickJumpFavBar.style.display = 'none';
      }
      if (quickJumpSetlistWrap && quickJumpSetlistItems) {
        quickJumpSetlistWrap.style.display = 'block';

        const groups = [];
        state.virtualPages.forEach((vp, idx) => {
          const vPage = idx + 1;
          const prev = groups[groups.length - 1];
          const sameGroup =
            prev &&
            ((vp.itemId !== undefined &&
              prev.itemId === vp.itemId &&
              prev.itemIndex === vp.itemIndex) ||
              (vp.itemId === undefined &&
                prev.scoreId === vp.scoreId &&
                prev.pieceTitle === vp.pieceTitle));
          if (sameGroup) {
            prev.endVPage = vPage;
          } else {
            groups.push({
              itemId: vp.itemId,
              itemIndex: vp.itemIndex,
              scoreId: vp.scoreId,
              pieceTitle: vp.pieceTitle || vp.score?.title || 'Piece',
              startVPage: vPage,
              endVPage: vPage
            });
          }
        });

        quickJumpSetlistItems.innerHTML = groups
          .map((g, i) => {
            const isCurrent = state.pageNum >= g.startVPage && state.pageNum <= g.endVPage;
            const rangeStr =
              g.startVPage === g.endVPage ? `p.${g.startVPage}` : `pp.${g.startVPage}–${g.endVPage}`;
            return `<button type="button" data-quick-jump-vpage="${g.startVPage}" class="px-2.5 py-1 rounded-lg text-[11px] font-semibold flex items-center gap-1.5 ${
              isCurrent ? 'mono-btn-solid' : 'mono-btn'
            }">
              <span class="truncate max-w-[160px]">${i + 1}. ${escapeHtml(g.pieceTitle)}</span>
              <span class="font-mono opacity-80 shrink-0">${rangeStr}</span>
            </button>`;
          })
          .join('');

        quickJumpSetlistItems.querySelectorAll('[data-quick-jump-vpage]').forEach((btn) => {
          btn.addEventListener('click', (e) => {
            e.stopPropagation();
            const target = parseInt(btn.dataset.quickJumpVpage, 10);
            closeQuickJumpPopover(false);
            if (Number.isFinite(target)) goToPage(target);
            focusReaderPedalInput();
          });
        });
      }
    } else {
      if (quickJumpHeading) quickJumpHeading.textContent = 'Go to Page';
      if (quickJumpSetlistWrap) quickJumpSetlistWrap.style.display = 'none';

      const bookmarks = Array.isArray(activeCtx?.score?.bookmarks)
        ? [...activeCtx.score.bookmarks].filter((p) => p >= 1 && p <= total).sort((a, b) => a - b)
        : [];
      if (quickJumpFavBar) {
        if (bookmarks.length > 0) {
          quickJumpFavBar.style.display = 'flex';
          quickJumpFavBar.innerHTML = bookmarks
            .map((p) => {
              const lbl =
                activeCtx.score.bookmarkLabels && activeCtx.score.bookmarkLabels[p]
                  ? ` · ${escapeHtml(activeCtx.score.bookmarkLabels[p])}`
                  : '';
              return `<button type="button" data-qj-fav-page="${p}" class="mono-btn px-2 py-1 rounded-md text-[11px] font-semibold shrink-0">&#9733; p.${p}${lbl}</button>`;
            })
            .join('');

          quickJumpFavBar.querySelectorAll('[data-qj-fav-page]').forEach((btn) => {
            btn.addEventListener('click', (e) => {
              e.stopPropagation();
              const target = parseInt(btn.dataset.qjFavPage, 10);
              closeQuickJumpPopover(false);
              if (Number.isFinite(target)) goToPage(target);
              focusReaderPedalInput();
            });
          });
        } else {
          quickJumpFavBar.innerHTML = '';
          quickJumpFavBar.style.display = 'none';
        }
      }
    }

    if (quickJumpThumbGrid) {
      const rightVisible = hasRightPageInView(state.pageNum);
      const bookmarkSet = new Set(!isSetlist ? activeCtx?.score?.bookmarks || [] : []);
      const cardsHtml = [];

      for (let p = 1; p <= total; p++) {
        const vpCtx = getPageContextAt(p);
        const isCurrent = p === state.pageNum || (rightVisible && p === state.pageNum + 1);
        const starBadge = bookmarkSet.has(p) ? `<span class="text-[10px] font-bold">&#9733;</span>` : '';
        const nowBadge = isCurrent
          ? `<span class="text-[9px] font-bold px-1.5 py-0.5 rounded mono-btn-solid whitespace-nowrap shrink-0">NOW</span>`
          : '';
        const subLabel =
          isSetlist && vpCtx
            ? `<div class="w-full text-[9px] truncate px-0.5 leading-tight" style="color: var(--text-muted)">${escapeHtml(vpCtx.pieceTitle)}</div>`
            : '';

        cardsHtml.push(`
          <button type="button" data-qj-thumb-page="${p}" class="rounded-lg border p-1.5 cursor-pointer select-none flex flex-col items-center gap-1 text-left transition-colors" style="border-color: ${
          isCurrent ? 'var(--text-primary)' : 'var(--border-line)'
        }; border-width: ${isCurrent ? '2px' : '1px'}; background-color: ${
          isCurrent ? 'var(--bg-subtle)' : 'var(--bg-surface)'
        };">
            <div class="w-full aspect-[3/4] rounded overflow-hidden border flex items-center justify-center bg-white" style="border-color: var(--border-line);">
              <canvas data-qj-thumb-canvas="${p}" class="w-full h-full object-contain"></canvas>
            </div>
            ${subLabel}
            <div class="w-full flex items-center justify-between gap-1 px-0.5">
              <span class="text-[11px] font-bold whitespace-nowrap shrink-0">p. ${p} ${starBadge}</span>
              ${nowBadge}
            </div>
          </button>
        `);
      }

      quickJumpThumbGrid.innerHTML = cardsHtml.join('');

      quickJumpThumbGrid.querySelectorAll('[data-qj-thumb-page]').forEach((card) => {
        card.addEventListener('click', (e) => {
          e.stopPropagation();
          const target = parseInt(card.dataset.qjThumbPage, 10);
          closeQuickJumpPopover(false);
          if (Number.isFinite(target)) goToPage(target);
          focusReaderPedalInput();
        });
      });

      const currentCard = quickJumpThumbGrid.querySelector(`[data-qj-thumb-page="${state.pageNum}"]`);
      if (currentCard) {
        requestAnimationFrame(() => {
          currentCard.scrollIntoView({ block: 'center', behavior: 'auto' });
        });
      }

      qjObserver = new IntersectionObserver(
        (entries) => {
          let added = false;
          for (const entry of entries) {
            if (!entry.isIntersecting) continue;
            const card = entry.target;
            const p = parseInt(card.dataset.qjThumbPage, 10);
            const canvas = card.querySelector('canvas');
            if (canvas && canvas.dataset.rendered !== '1' && !canvas.dataset.queued) {
              canvas.dataset.queued = '1';
              qjRenderQueue.push({ pageNum: p, canvas });
              added = true;
            }
            qjObserver.unobserve(card);
          }
          if (added) processQuickJumpThumbQueue(token);
        },
        { root: quickJumpThumbGrid, rootMargin: '140px' }
      );

      quickJumpThumbGrid.querySelectorAll('[data-qj-thumb-page]').forEach((card) => qjObserver.observe(card));
    }
  }

  quickJumpBtn?.addEventListener('click', (e) => {
    e.stopPropagation();
    const bmPop = document.getElementById('popover-bookmarks');
    if (bmPop) bmPop.style.display = 'none';

    const willOpen = quickJumpPop && quickJumpPop.style.display !== 'block';
    if (willOpen && quickJumpPop) {
      quickJumpPop.style.display = 'block';
      renderQuickJumpPopoverContent();
      if (!isIPadOS) {
        quickJumpInput?.focus();
        quickJumpInput?.select();
      }
    } else {
      closeQuickJumpPopover(true);
    }
  });

  quickJumpPop?.addEventListener('click', (e) => e.stopPropagation());

  quickJumpInput?.addEventListener('keydown', (e) => {
    e.stopPropagation();
    if (e.key === 'Escape') {
      e.preventDefault();
      closeQuickJumpPopover(true);
    }
  });

  quickJumpForm?.addEventListener('submit', (e) => {
    e.preventDefault();
    const val = parseInt(quickJumpInput?.value || '', 10);
    closeQuickJumpPopover(false);
    if (Number.isFinite(val)) {
      goToPage(Math.min(state.totalPages, Math.max(1, val)));
    }
    focusReaderPedalInput();
  });

  document.addEventListener('click', (e) => {
    if (
      quickJumpPop &&
      quickJumpPop.style.display === 'block' &&
      !quickJumpPop.contains(e.target) &&
      !e.target.closest('#btn-reader-quick-jump')
    ) {
      closeQuickJumpPopover(true);
    }
  });

  ['btn-reader-bookmarks', 'btn-reader-star'].forEach((id) => {
    document.getElementById(id)?.addEventListener('click', () => closeQuickJumpPopover(false));
  });

  document.getElementById('btn-prev-page').addEventListener('click', () => prevPage(false));
  document.getElementById('btn-next-page').addEventListener('click', () => nextPage(false));
  document.getElementById('reader-page-slider').addEventListener('input', (e) => {
    goToPage(parseInt(e.target.value, 10));
  });

  syncTwoPageButtonUI();
  syncHalfPageButtonUI();
  syncPedalJumpToggleUI();
  syncWarmPaperUI();
  syncCropButtonUI();
  syncHalfPageDividerUI();

  // Adjustable half-page divider drag (locked in Stage Mode)
  const dividerLabelEl = document.getElementById('half-page-divider-label');
  if (dividerLabelEl) {
    dividerLabelEl.addEventListener('contextmenu', (e) => e.preventDefault());

    dividerLabelEl.addEventListener(
      'touchstart',
      (e) => {
        if (!state.stageMode && isHalfPageSplitActive()) {
          e.stopPropagation();
        }
      },
      { passive: true }
    );
    dividerLabelEl.addEventListener(
      'touchmove',
      (e) => {
        if (!state.stageMode && isHalfPageSplitActive() && activeDividerDrag) {
          e.preventDefault();
          e.stopPropagation();
        }
      },
      { passive: false }
    );
    dividerLabelEl.addEventListener(
      'touchend',
      (e) => {
        if (!state.stageMode && isHalfPageSplitActive()) {
          e.stopPropagation();
        }
      },
      { passive: true }
    );

    dividerLabelEl.addEventListener('pointerdown', (e) => {
      if (state.stageMode || !isHalfPageSplitActive() || !currentSplitComposite) return;
      e.preventDefault();
      e.stopPropagation();

      state.selectedIndex = -1;
      hideSelectionFloatingBar();

      const liveCtx = getPageContextAt(state.pageNum);
      const startRatio = getHalfPageSplitRatio(liveCtx?.score, liveCtx?.realPage);

      dividerLabelEl.setPointerCapture?.(e.pointerId);
      activeDividerDrag = {
        pointerId: e.pointerId,
        moved: false,
        ratio: startRatio
      };
      state.isDraggingDivider = true;
    });

    const applyDividerRatioFromClientY = (clientY) => {
      if (!activeDividerDrag || !currentSplitComposite || state.stageMode) return;
      const liveCtx = getPageContextAt(state.pageNum);
      if (!liveCtx?.score) return;
      const { entry, nextHalfEntry } = currentSplitComposite;
      const paneLeft = document.getElementById('sheet-pane-left');
      const rect = (paneLeft || sheetWrapper).getBoundingClientRect();
      if (rect.height <= 0) return;

      const raw = (clientY - rect.top) / rect.height;
      const nextRatio = clampHalfPageSplit(raw, true);
      activeDividerDrag.ratio = nextRatio;
      currentSplitComposite.ctx = liveCtx;
      setHalfPageSplitRatio(liveCtx.score, liveCtx.realPage, nextRatio);

      const pdfCanvas = document.getElementById('pdf-canvas');
      const pdfCtx = pdfCanvas.getContext('2d', { alpha: false });
      const w = entry.canvas.width;
      const h = entry.canvas.height;
      const nw = nextHalfEntry.canvas.width;
      const nh = nextHalfEntry.canvas.height;
      const topBox = computeHalfSplitTopBox(w, h, nw, nh, nextRatio);
      state.halfSplitTopBox = topBox.isDefault ? null : topBox;

      pdfCtx.fillStyle = '#FFFFFF';
      pdfCtx.fillRect(0, 0, w, h);
      pdfCtx.drawImage(
        nextHalfEntry.canvas,
        0, 0, nw, topBox.splitNh,
        topBox.dx, 0, topBox.dw, topBox.drawSplitH
      );
      pdfCtx.drawImage(
        entry.canvas,
        0, topBox.splitH, w, h - topBox.splitH,
        0, topBox.splitH, w, h - topBox.splitH
      );

      syncHalfPageDividerUI(Math.round(nextRatio * 100), nextRatio);
      redrawAnnotations();
    };

    window.addEventListener('pointermove', (e) => {
      if (!activeDividerDrag || e.pointerId !== activeDividerDrag.pointerId || state.stageMode) return;
      e.preventDefault();
      activeDividerDrag.moved = true;
      applyDividerRatioFromClientY(e.clientY);
    });

    const finishDividerDrag = async (e) => {
      if (!activeDividerDrag || e.pointerId !== activeDividerDrag.pointerId) return;
      const wasMoved = activeDividerDrag.moved;
      const finalRatio = activeDividerDrag.ratio;
      activeDividerDrag = null;
      state.isDraggingDivider = false;

      const liveCtx = getPageContextAt(state.pageNum);
      if (wasMoved && liveCtx?.score) {
        const appliedRatio = setHalfPageSplitRatio(liveCtx.score, liveCtx.realPage, finalRatio);
        if (currentSplitComposite) currentSplitComposite.ctx = liveCtx;
        syncHalfPageDividerUI(null, appliedRatio);
        redrawAnnotations();

        liveCtx.score.updatedAt = Date.now();
        await dbPut('scores', liveCtx.score);
        markBackupDirty(true);
        await autoSyncDirectoryIfConnected();
        updateStageNextHint();
        updateReaderHeaderAndControls(liveCtx, null, true);
      } else {
        syncHalfPageDividerUI(null);
      }
    };

    window.addEventListener('pointerup', finishDividerDrag);
    window.addEventListener('pointercancel', finishDividerDrag);
  }

  document.getElementById('btn-warm-paper-toggle')?.addEventListener('click', () => {
    state.warmPaper = ((Number(state.warmPaper) || 0) + 1) % 4;
    localStorage.setItem('leggio_warm_paper', String(state.warmPaper));
    syncWarmPaperUI();
    const labels = [
      'Warm paper OFF',
      'Warm paper: Level 1 (Light)',
      'Warm paper: Level 2 (Medium)',
      'Warm paper: Level 3 (Strong)'
    ];
    showToast(labels[state.warmPaper]);
  });

  const { openCropEditor } = initCropEditor({
    onCropSaved: async () => {
      state.selectedIndex = -1;
      hideSelectionFloatingBar();
      syncCropButtonUI();
      await renderCurrentPage();
      stageViewport.scrollTop = 0;
      stageViewport.scrollLeft = 0;
    }
  });

  const cropBtn = document.getElementById('btn-crop-toggle');
  if (cropBtn) {
    let cropLongPressTimer = null;
    let cropLongPressTriggered = false;

    function launchCropEditorForCurrent() {
      const ctx = getCurrentPageContext('left');
      if (!ctx || !ctx.score) return;
      state.selectedIndex = -1;
      hideSelectionFloatingBar();
      openCropEditor(ctx.score, ctx.realPage);
    }

    cropBtn.addEventListener('pointerdown', () => {
      cropLongPressTriggered = false;
      clearTimeout(cropLongPressTimer);
      cropLongPressTimer = setTimeout(() => {
        cropLongPressTriggered = true;
        launchCropEditorForCurrent();
      }, 550);
    });
    ['pointerup', 'pointercancel', 'pointerleave'].forEach((ev) => {
      cropBtn.addEventListener(ev, () => clearTimeout(cropLongPressTimer));
    });
    cropBtn.addEventListener('contextmenu', (e) => {
      e.preventDefault();
      clearTimeout(cropLongPressTimer);
      cropLongPressTriggered = true;
      launchCropEditorForCurrent();
    });

    cropBtn.addEventListener('click', async () => {
      if (cropLongPressTriggered) {
        cropLongPressTriggered = false;
        return;
      }
      const ctx = getCurrentPageContext('left');
      if (!ctx || !ctx.score) return;

      const sc = ctx.score;
      const active = sc.cropActive !== undefined ? !!sc.cropActive : !!sc.autoCrop;
      const manual = sc.manualCrops ? parseCropRect(sc.manualCrops[ctx.realPage]) : null;
      const rot = getPageRotation(sc, ctx.realPage);
      const hasManualBox = !!(manual && !isFullCropRect(manual));
      const hasRot = rot !== 0;
      const pageIsCurrentlyCropped = !!(
        active &&
        (hasManualBox || hasRot || (!manual && sc.autoCrop))
      );

      if (pageIsCurrentlyCropped) {
        sc.cropActive = false;
        showToast(`Crop OFF for "${sc.title}"`);
      } else {
        sc.cropActive = true;
        if (hasManualBox || hasRot) {
          const msg =
            hasManualBox && hasRot
              ? `Crop & ${rot}° rotation ON (Page ${ctx.realPage})`
              : hasRot
                ? `Rotation ${rot}° ON (Page ${ctx.realPage})`
                : `Crop ON (manual crop on Page ${ctx.realPage})`;
          showToast(msg);
        } else {
          sc.autoCrop = true;
          if (manual && isFullCropRect(manual) && sc.manualCrops) {
            delete sc.manualCrops[ctx.realPage];
          }
          showToast(`Auto-crop ON for "${sc.title}" (hold Crop to edit manually)`);
        }
      }

      sc.updatedAt = Date.now();
      state.selectedIndex = -1;
      hideSelectionFloatingBar();
      syncCropButtonUI();

      await dbPut('scores', sc);
      markBackupDirty(true);
      await autoSyncDirectoryIfConnected();

      clearPageRenderCache();
      await renderCurrentPage();
      stageViewport.scrollTop = 0;
      stageViewport.scrollLeft = 0;
    });
  }

  document.getElementById('btn-pedal-jump-toggle')?.addEventListener('click', () => {
    state.pedalJumpsEnabled = !state.pedalJumpsEnabled;
    localStorage.setItem('leggio_pedal_jumps', String(state.pedalJumpsEnabled));
    if (!state.pedalJumpsEnabled) {
      resetPedalJumpSession();
    }
    redrawAnnotations();
    updateStageNextHint();
    const ctx = getPageContextAt(state.pageNum);
    if (ctx) {
      const rightCtx = hasRightPageInView(state.pageNum)
        ? getPageContextAt(state.pageNum + 1)
        : null;
      updateReaderHeaderAndControls(ctx, rightCtx, isHalfPageSplitActive());
    }
    showToast(
      state.pedalJumpsEnabled
        ? 'Pedal Auto-Jump ON (triggers armed jumps)'
        : 'Pedal Auto-Jump OFF (normal page turns)'
    );
  });

  document.getElementById('btn-reset-jump-passes')?.addEventListener('click', () => {
    resetPedalJumpSession();
    redrawAnnotations();
    updateStageNextHint();
    const ctx = getPageContextAt(state.pageNum);
    if (ctx) {
      const rightCtx = hasRightPageInView(state.pageNum)
        ? getPageContextAt(state.pageNum + 1)
        : null;
      updateReaderHeaderAndControls(ctx, rightCtx, isHalfPageSplitActive());
    }
    showToast('Jump pass counters reset');
  });

  const halfPageBtn = document.getElementById('btn-half-page-toggle');
  if (halfPageBtn) {
    let halfLongPressTimer = null;
    let halfLongPressTriggered = false;

    async function toggleWholeScoreHalfPage() {
      const ctx = getCurrentPageContext('left');
      if (!ctx || !ctx.score) return;

      const nextAll = !ctx.score.halfPageMode;
      ctx.score.halfPageMode = nextAll;
      ctx.score.updatedAt = Date.now();

      if (nextAll && state.twoPageMode) {
        state.twoPageMode = false;
        localStorage.setItem('leggio_two_page_mode', 'false');
        syncTwoPageButtonUI();
      }

      state.halfPageOffset = false;
      state.selectedIndex = -1;
      state.activePane = 'left';
      hideSelectionFloatingBar();
      syncHalfPageButtonUI();
      updateStageNextHint();

      await dbPut('scores', ctx.score);
      markBackupDirty(true);
      await autoSyncDirectoryIfConnected();

      clearPageRenderCache();
      await renderCurrentPage();
      showToast(
        nextAll
          ? `Half-page (½P) enabled on ALL pages of "${ctx.score.title}"`
          : `Whole-score half-page disabled for "${ctx.score.title}"`
      );
    }

    halfPageBtn.addEventListener('pointerdown', () => {
      halfLongPressTriggered = false;
      clearTimeout(halfLongPressTimer);
      halfLongPressTimer = setTimeout(() => {
        halfLongPressTriggered = true;
        toggleWholeScoreHalfPage();
      }, 550);
    });
    ['pointerup', 'pointercancel', 'pointerleave'].forEach((ev) => {
      halfPageBtn.addEventListener(ev, () => clearTimeout(halfLongPressTimer));
    });
    halfPageBtn.addEventListener('contextmenu', (e) => {
      e.preventDefault();
      clearTimeout(halfLongPressTimer);
      halfLongPressTriggered = true;
      toggleWholeScoreHalfPage();
    });

    halfPageBtn.addEventListener('click', async () => {
      if (halfLongPressTriggered) {
        halfLongPressTriggered = false;
        return;
      }
      const ctx = getCurrentPageContext('left');
      if (!ctx || !ctx.score) return;

      if (ctx.score.halfPageMode) {
        ctx.score.halfPageMode = false;
        ctx.score.updatedAt = Date.now();
        state.halfPageOffset = false;
        await dbPut('scores', ctx.score);
        markBackupDirty(true);
        await autoSyncDirectoryIfConnected();
        clearPageRenderCache();
        await renderCurrentPage();
        showToast('Whole-score ½P disabled (tap again to enable on this page only)');
        return;
      }

      if (!Array.isArray(ctx.score.halfPages)) ctx.score.halfPages = [];
      const set = new Set(ctx.score.halfPages);
      const nextEnabled = !set.has(ctx.realPage);
      if (nextEnabled) set.add(ctx.realPage);
      else set.delete(ctx.realPage);
      ctx.score.halfPages = Array.from(set).sort((a, b) => a - b);
      ctx.score.updatedAt = Date.now();

      if (nextEnabled && state.twoPageMode) {
        state.twoPageMode = false;
        localStorage.setItem('leggio_two_page_mode', 'false');
        syncTwoPageButtonUI();
      }

      state.halfPageOffset = false;
      state.selectedIndex = -1;
      state.activePane = 'left';
      hideSelectionFloatingBar();
      syncHalfPageButtonUI();
      updateStageNextHint();

      await dbPut('scores', ctx.score);
      markBackupDirty(true);
      await autoSyncDirectoryIfConnected();

      clearPageRenderCache();
      await renderCurrentPage();
      showToast(
        nextEnabled
          ? `½P enabled on Page ${ctx.realPage} (hold ½P for whole score)`
          : `½P disabled on Page ${ctx.realPage}`
      );
    });
  }

  const twoPageBtn = document.getElementById('btn-two-page-toggle');
  if (twoPageBtn) {
    let twoPageLongPressTimer = null;
    let twoPageLongPressTriggered = false;

    async function toggleTwoPageCoverOffset() {
      const ctx = getCurrentPageContext('left');
      if (!ctx) return;

      let nextOffset = false;
      if (ctx.isSetlist) {
        state.setlistCoverOffset = !state.setlistCoverOffset;
        nextOffset = state.setlistCoverOffset;
      } else if (ctx.score) {
        ctx.score.twoPageCoverOffset = !ctx.score.twoPageCoverOffset;
        ctx.score.updatedAt = Date.now();
        nextOffset = ctx.score.twoPageCoverOffset;
        await dbPut('scores', ctx.score);
        markBackupDirty(true);
        await autoSyncDirectoryIfConnected();
      }

      if (nextOffset && !state.twoPageMode) {
        state.twoPageMode = true;
        localStorage.setItem('leggio_two_page_mode', 'true');
      }

      if (state.twoPageMode) {
        state.halfPageOffset = false;
        state.pageNum = normalizePageForSpread(state.pageNum);
      }

      state.zoomMode = 'fit-page';
      state.zoomRatio = 1.0;
      state.selectedIndex = -1;
      state.activePane = 'left';
      hideSelectionFloatingBar();
      syncTwoPageButtonUI();
      syncHalfPageButtonUI();
      clearPageRenderCache();
      await renderCurrentPage();
      stageViewport.scrollTop = 0;
      stageViewport.scrollLeft = 0;
      showToast(nextOffset ? 'Cover offset ON (1, 2–3, 4–5…)' : 'Cover offset OFF (1–2, 3–4…)');
    }

    twoPageBtn.addEventListener('pointerdown', () => {
      twoPageLongPressTriggered = false;
      clearTimeout(twoPageLongPressTimer);
      twoPageLongPressTimer = setTimeout(() => {
        twoPageLongPressTriggered = true;
        toggleTwoPageCoverOffset();
      }, 550);
    });
    ['pointerup', 'pointercancel', 'pointerleave'].forEach((ev) => {
      twoPageBtn.addEventListener(ev, () => clearTimeout(twoPageLongPressTimer));
    });
    twoPageBtn.addEventListener('contextmenu', (e) => {
      e.preventDefault();
      clearTimeout(twoPageLongPressTimer);
      twoPageLongPressTriggered = true;
      toggleTwoPageCoverOffset();
    });

    twoPageBtn.addEventListener('click', async () => {
      if (twoPageLongPressTriggered) {
        twoPageLongPressTriggered = false;
        return;
      }

      state.twoPageMode = !state.twoPageMode;
      localStorage.setItem('leggio_two_page_mode', String(state.twoPageMode));

      if (state.twoPageMode) {
        state.halfPageOffset = false;
        state.pageNum = normalizePageForSpread(state.pageNum);
      }

      state.zoomMode = 'fit-page';
      state.zoomRatio = 1.0;
      state.selectedIndex = -1;
      state.activePane = 'left';
      hideSelectionFloatingBar();
      syncTwoPageButtonUI();
      syncHalfPageButtonUI();
      clearPageRenderCache();
      await renderCurrentPage();
      stageViewport.scrollTop = 0;
      stageViewport.scrollLeft = 0;

      if (state.twoPageMode) {
        showToast(
          isCoverOffsetActive()
            ? 'Two-page spread (2P* cover offset)'
            : 'Two-page spread (2P • hold 2P for cover offset)'
        );
      } else {
        showToast('Single page (1P)');
      }
    });
  }

  async function applyZoomRatioWithCenterPreserved(newRatio) {
    const prevW = sheetWrapper.offsetWidth || 1;
    const prevH = sheetWrapper.offsetHeight || 1;
    const relX = (stageViewport.scrollLeft + stageViewport.clientWidth / 2) / prevW;
    const relY = (stageViewport.scrollTop + stageViewport.clientHeight / 2) / prevH;

    state.zoomMode = 'custom';
    state.zoomRatio = Math.max(0.4, Math.min(4.0, newRatio));
    await renderCurrentPage();

    const nextW = sheetWrapper.offsetWidth || 1;
    const nextH = sheetWrapper.offsetHeight || 1;
    stageViewport.scrollLeft = Math.max(0, relX * nextW - stageViewport.clientWidth / 2);
    stageViewport.scrollTop = Math.max(0, relY * nextH - stageViewport.clientHeight / 2);
  }

  async function resetZoomToDefaultFit() {
    state.zoomMode = 'fit-page';
    state.zoomRatio = 1.0;
    clearPageRenderCache();
    await renderCurrentPage();
    stageViewport.scrollTop = 0;
    stageViewport.scrollLeft = 0;
    showToast('Fit to maximum screen (100%)');
  }

  document.getElementById('btn-zoom-in').addEventListener('click', () => {
    applyZoomRatioWithCenterPreserved((state.zoomRatio || 1) + 0.25);
  });
  document.getElementById('btn-zoom-out').addEventListener('click', () => {
    applyZoomRatioWithCenterPreserved((state.zoomRatio || 1) - 0.25);
  });
  document.getElementById('btn-zoom-100').addEventListener('click', () => resetZoomToDefaultFit());
  document.getElementById('btn-zoom-fit').addEventListener('click', async () => {
    if (state.zoomMode === 'custom') {
      await resetZoomToDefaultFit();
      return;
    }
    state.zoomMode = state.zoomMode === 'fit-width' ? 'fit-page' : 'fit-width';
    await renderCurrentPage();
    stageViewport.scrollTop = 0;
    stageViewport.scrollLeft = 0;
    showToast(state.zoomMode === 'fit-width' ? 'Fit to width' : 'Fit to full page');
  });

  initBookmarks({
    onGoToPage: goToPage,
    onHeaderRefresh: (ctx) => {
      const rightCtx = hasRightPageInView(state.pageNum)
        ? getPageContextAt(state.pageNum + 1)
        : null;
      updateReaderHeaderAndControls(ctx, rightCtx, isHalfPageSplitActive());
    }
  });

  initReaderGestures({
    onRenderCurrentPage: renderCurrentPage,
    onNextPage: nextPage,
    onPrevPage: prevPage,
    onApplyZoomRatio: applyZoomRatioWithCenterPreserved,
    onStageModeChange: () => {
      closeQuickJumpPopover(false);
      syncHalfPageDividerUI();
    }
  });

  window.addEventListener('leggio:jump-page', (e) => {
    const targetPage = e.detail?.targetPage;
    const label = e.detail?.label;
    if (!targetPage) return;
    goToPage(targetPage);
    showToast(label ? `Jump (${label}) → Page ${targetPage}` : `Jump → Page ${targetPage}`);
  });
}
