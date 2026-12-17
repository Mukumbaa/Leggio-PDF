import {
  clampHalfPageSplit,
  getHalfPageSplitRatio,
  isFullCropRect,
  parseCropRect,
  setHalfPageSplitRatio,
  state
} from './state.js';
import { dbPut, dbGet } from './db.js';
import { markBackupDirty, showToast, refreshIosStatusBarStrip } from './ui.js';
import { autoSyncDirectoryIfConnected } from './backup.js';
import {
  redrawAnnotations,
  hideSelectionFloatingBar,
  syncHideAnnotationsButtonUI
} from './annotations.js';
import { getJumpPinKey, getJumpPinStatus, getStrokesForPane } from './annotations/geometry.js';
import {
  executeJumpPinNavigation,
  hideJumpReturnBadge,
  isJumpPinEligibleInNextHalfSplit,
  resolveDestinationReaderPage,
  resolveDestinationResolution
} from './annotations/jump-pins.js';
import { focusReaderPedalInput, triggerPedalBadge } from './pedal.js';
import {
  clearPageRenderCache,
  evictScoreFromPageRenderCache,
  getCurrentLayoutSignature,
  getCurrentPageContext,
  getPageContextAt,
  isHalfPageEnabledForPage,
  isHalfPageModeEnabled,
  isHalfPageSplitActive,
  loadPdfDocumentForScore,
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

function resetPedalJumpSession() {
  state.jumpPassCounts.clear();
  state.pedalJumpHistory = [];
  hideJumpReturnBadge();
}

export function syncHalfPageDividerUI(previewPct = null) {
  const dividerEl = document.getElementById('half-page-divider');
  const dividerLabelEl = document.getElementById('half-page-divider-label');
  if (!dividerEl || !dividerLabelEl) return;

  if (!isHalfPageSplitActive()) {
    dividerEl.style.display = 'none';
    return;
  }

  const ctx = getPageContextAt(state.pageNum);
  const splitRatio = getHalfPageSplitRatio(ctx?.score, ctx?.realPage);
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
  btnTwoPage.classList.toggle('mono-btn-solid', !!state.twoPageMode);
  btnTwoPage.classList.toggle('mono-btn', !state.twoPageMode);
  labelTwoPage.textContent = state.twoPageMode ? '2P' : '1P';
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
  const hasActiveManual = !!(active && manual && !isFullCropRect(manual));
  const hasActiveAuto = !!(active && sc?.autoCrop && !manual);
  const isLit = hasActiveManual || hasActiveAuto;

  btn.classList.toggle('mono-btn-solid', isLit);
  btn.classList.toggle('mono-btn', !isLit);
  btn.textContent = hasActiveManual ? 'Crop*' : 'Crop';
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
  } else if (state.twoPageMode && state.pageNum + 1 <= state.totalPages) {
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
        return isNextHalf ? isJumpPinEligibleInNextHalfSplit(it, ctx.score, ctx.realPage, splitRatio) : true;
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

export async function openScoreInReader(scoreId, initialPage) {
  const score = state.scores.find((s) => s.id === scoreId);
  if (!score) return;

  const viewLibrary = document.getElementById('view-library');
  const viewReader = document.getElementById('view-reader');
  viewLibrary.style.display = 'none';
  viewReader.style.display = 'flex';
  refreshIosStatusBarStrip();
  focusReaderPedalInput();

  await new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)));

  try {
    const pdf = await loadPdfDocumentForScore(score);
    state.activeSetlist = null;
    state.virtualPages = [];
    state.currentScore = score;
    state.pdfDoc = pdf;
    state.totalPages = pdf.numPages;
    state.pageNum = Math.min(Math.max(1, initialPage || score.lastPage || 1), state.totalPages);
    state.halfPageOffset = false;
    state.strokesNextHalf = [];
    state.hideAnnotations = false;
    syncHideAnnotationsButtonUI();
    currentSplitComposite = null;
    resetPedalJumpSession();

    if ((score.halfPageMode || (score.halfPages && score.halfPages.length > 0)) && state.twoPageMode) {
      state.twoPageMode = false;
      syncTwoPageButtonUI();
    }

    state.zoomMode = 'fit-page';
    state.zoomRatio = 1.0;
    state.customScale = 1.0;
    state.lastRenderedPageKey = null;
    lastOpenedDocumentId = `sc_${score.id}`;
    clearPageRenderCache();
    await renderCurrentPage();
  } catch (err) {
    console.error('Error opening PDF:', err);
    viewReader.style.display = 'none';
    viewLibrary.style.display = 'flex';
    showToast('Unable to open this PDF');
  }
}

async function applyRenderedPageEntryToStage(
  ctx,
  entry,
  rightCtx = null,
  rightEntry = null,
  nextHalfCtx = null,
  nextHalfEntry = null
) {
  const stageViewport = document.getElementById('stage-viewport');
  const sheetWrapper = document.getElementById('sheet-wrapper');
  const paneLeft = document.getElementById('sheet-pane-left');
  const paneRight = document.getElementById('sheet-pane-right');
  const pdfCanvas = document.getElementById('pdf-canvas');
  const pdfCtx = pdfCanvas.getContext('2d', { alpha: false });
  const drawCanvas = document.getElementById('draw-canvas');

  const savedAnn = await dbGet('annotations', `${ctx.score.id}_p${ctx.realPage}`);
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

  const hasRight = !!(state.twoPageMode && rightCtx && rightEntry && paneRight);
  const isHalfSplit = !!(!hasRight && nextHalfCtx && nextHalfEntry && isHalfPageSplitActive());

  if (isHalfSplit) {
    currentSplitComposite = { ctx, nextHalfCtx, entry, nextHalfEntry };
    const splitRatio = getHalfPageSplitRatio(ctx.score, ctx.realPage);
    const nw = nextHalfEntry.canvas.width;
    const nh = nextHalfEntry.canvas.height;
    const splitH = Math.max(1, Math.min(h - 1, Math.floor(h * splitRatio)));
    const splitNh = Math.max(1, Math.min(nh - 1, Math.floor(nh * splitRatio)));

    pdfCtx.drawImage(nextHalfEntry.canvas, 0, 0, nw, splitNh, 0, 0, w, splitH);
    pdfCtx.drawImage(entry.canvas, 0, splitH, w, h - splitH, 0, splitH, w, h - splitH);

    const savedAnnNext = await dbGet('annotations', `${nextHalfCtx.score.id}_p${nextHalfCtx.realPage}`);
    state.strokesNextHalf = savedAnnNext && Array.isArray(savedAnnNext.strokes) ? savedAnnNext.strokes : [];
  } else {
    currentSplitComposite = null;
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

    const savedAnnRight = await dbGet('annotations', `${rightCtx.score.id}_p${rightCtx.realPage}`);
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
      syncTwoPageButtonUI();
    }
    state.zoomMode = 'fit-page';
    state.zoomRatio = 1.0;
    state.customScale = 1.0;
    state.lastRenderedPageKey = null;
    clearPageRenderCache();
  }

  if (!isHalfPageModeEnabled() || state.pageNum >= state.totalPages) {
    state.halfPageOffset = false;
  }

  const rightCtx =
    state.twoPageMode && state.pageNum + 1 <= state.totalPages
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

  const leftReady = cachedEntry && cachedEntry.layoutSignature === layoutSignature;
  const rightReady = !rightCtx || (cachedRightEntry && cachedRightEntry.layoutSignature === layoutSignature);
  const nextHalfReady = !nextHalfCtx || (cachedNextHalfEntry && cachedNextHalfEntry.layoutSignature === layoutSignature);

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
      cachedNextHalfEntry
    );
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
    const rightEntry = rightCtx ? await renderPageToCache(rightCtx, layoutSignature) : null;
    const nextHalfEntry = nextHalfCtx ? await renderPageToCache(nextHalfCtx, layoutSignature) : null;
    await applyRenderedPageEntryToStage(ctx, entry, rightCtx, rightEntry, nextHalfCtx, nextHalfEntry);
    schedulePreloadNeighbors(state.pageNum, sessionId);
  } catch (err) {
    console.error('Page render error:', err);
  } finally {
    state.isRendering = false;
    if (state.pendingPage !== null) {
      const next = state.pendingPage;
      state.pendingPage = null;
      state.pageNum = next;
      await renderCurrentPage();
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
  const clamped = Math.min(Math.max(1, target), state.totalPages);
  if (clamped === state.pageNum && !state.halfPageOffset) return;
  state.halfPageOffset = false;
  state.pageNum = clamped;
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
  } else if (state.twoPageMode && state.pageNum + 1 <= state.totalPages) {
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
        return isNextHalf ? isJumpPinEligibleInNextHalfSplit(it, ctx.score, ctx.realPage, splitRatio) : true;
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

  const lastVisible = state.twoPageMode ? Math.min(state.totalPages, state.pageNum + 1) : state.pageNum;
  if (lastVisible < state.totalPages) {
    const step = state.twoPageMode ? 2 : 1;
    goToPage(Math.min(state.totalPages, state.pageNum + step));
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
    }
    const step = state.twoPageMode ? 2 : 1;
    goToPage(Math.max(1, state.pageNum - step));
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
    setStageMode(false);
    exitBrowserFullscreenIfActive();
    hideSelectionFloatingBar();
    state.halfPageOffset = false;
    state.strokesNextHalf = [];
    state.hideAnnotations = false;
    syncHideAnnotationsButtonUI();
    currentSplitComposite = null;
    resetPedalJumpSession();
    lastOpenedDocumentId = null;
    const rpi = document.getElementById('reader-pedal-input');
    if (rpi) rpi.blur();
    viewReader.style.display = 'none';
    viewLibrary.style.display = 'flex';
    if (refreshLibraryDataFn) refreshLibraryDataFn();
    refreshIosStatusBarStrip();
  });

  document.getElementById('btn-reader-add-to-setlist').addEventListener('click', () => {
    const ctx = getCurrentPageContext('left');
    if (!ctx) return;
    setStageMode(false);
    exitBrowserFullscreenIfActive();
    lastOpenedDocumentId = null;
    viewReader.style.display = 'none';
    viewLibrary.style.display = 'flex';
    if (openSetlistEditorFn) {
      openSetlistEditorFn(state.setlists.length === 1 ? state.setlists[0].id : null, ctx.score.id, ctx.realPage);
    }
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
    let dividerDrag = null;

    dividerLabelEl.addEventListener(
      'touchstart',
      (e) => {
        if (!state.stageMode && isHalfPageSplitActive()) e.stopPropagation();
      },
      { passive: true }
    );
    dividerLabelEl.addEventListener(
      'touchmove',
      (e) => {
        if (!state.stageMode && isHalfPageSplitActive() && dividerDrag) {
          e.preventDefault();
          e.stopPropagation();
        }
      },
      { passive: false }
    );
    dividerLabelEl.addEventListener(
      'touchend',
      (e) => {
        if (!state.stageMode && isHalfPageSplitActive()) e.stopPropagation();
      },
      { passive: true }
    );

    dividerLabelEl.addEventListener('pointerdown', (e) => {
      if (state.stageMode || !isHalfPageSplitActive() || !currentSplitComposite) return;
      e.preventDefault();
      e.stopPropagation();

      state.selectedIndex = -1;
      hideSelectionFloatingBar();

      dividerLabelEl.setPointerCapture?.(e.pointerId);
      dividerDrag = {
        pointerId: e.pointerId,
        moved: false
      };
    });

    const applyDividerRatioFromClientY = (clientY) => {
      if (!dividerDrag || !currentSplitComposite || state.stageMode) return;
      const { ctx, entry, nextHalfEntry } = currentSplitComposite;
      const rect = sheetWrapper.getBoundingClientRect();
      if (rect.height <= 0) return;

      const raw = (clientY - rect.top) / rect.height;
      const nextRatio = clampHalfPageSplit(raw, true);
      setHalfPageSplitRatio(ctx.score, ctx.realPage, nextRatio);

      const pdfCanvas = document.getElementById('pdf-canvas');
      const pdfCtx = pdfCanvas.getContext('2d', { alpha: false });
      const w = entry.canvas.width;
      const h = entry.canvas.height;
      const nw = nextHalfEntry.canvas.width;
      const nh = nextHalfEntry.canvas.height;
      const splitH = Math.max(1, Math.min(h - 1, Math.floor(h * nextRatio)));
      const splitNh = Math.max(1, Math.min(nh - 1, Math.floor(nh * nextRatio)));

      pdfCtx.drawImage(nextHalfEntry.canvas, 0, 0, nw, splitNh, 0, 0, w, splitH);
      pdfCtx.drawImage(entry.canvas, 0, splitH, w, h - splitH, 0, splitH, w, h - splitH);

      syncHalfPageDividerUI(Math.round(nextRatio * 100));
      redrawAnnotations();
    };

    window.addEventListener('pointermove', (e) => {
      if (!dividerDrag || e.pointerId !== dividerDrag.pointerId || state.stageMode) return;
      e.preventDefault();
      dividerDrag.moved = true;
      applyDividerRatioFromClientY(e.clientY);
    });

    const finishDividerDrag = async (e) => {
      if (!dividerDrag || e.pointerId !== dividerDrag.pointerId) return;
      const wasMoved = dividerDrag.moved;
      const comp = currentSplitComposite;
      dividerDrag = null;
      syncHalfPageDividerUI(null);
      if (wasMoved && comp?.ctx?.score) {
        const sc = comp.ctx.score;
        sc.updatedAt = Date.now();
        await dbPut('scores', sc);
        markBackupDirty(true);
        await autoSyncDirectoryIfConnected();
        updateStageNextHint();
        updateReaderHeaderAndControls(comp.ctx, null, true);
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
      const pageIsCurrentlyCropped = !!(
        active &&
        ((manual && !isFullCropRect(manual)) || (!manual && sc.autoCrop))
      );

      if (pageIsCurrentlyCropped) {
        sc.cropActive = false;
        showToast(`Crop OFF for "${sc.title}"`);
      } else {
        sc.cropActive = true;
        if (manual && !isFullCropRect(manual)) {
          showToast(`Crop ON (manual crop on Page ${ctx.realPage})`);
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
      const rightCtx =
        state.twoPageMode && state.pageNum + 1 <= state.totalPages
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
      const rightCtx =
        state.twoPageMode && state.pageNum + 1 <= state.totalPages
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

  document.getElementById('btn-two-page-toggle')?.addEventListener('click', async () => {
    state.twoPageMode = !state.twoPageMode;
    localStorage.setItem('leggio_two_page_mode', String(state.twoPageMode));

    if (state.twoPageMode) {
      state.halfPageOffset = false;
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
    showToast(state.twoPageMode ? 'Two-page spread (2P)' : 'Single page (1P)');
  });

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
      const rightCtx =
        state.twoPageMode && state.pageNum + 1 <= state.totalPages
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
    onStageModeChange: () => syncHalfPageDividerUI()
  });

  window.addEventListener('leggio:jump-page', (e) => {
    const targetPage = e.detail?.targetPage;
    const label = e.detail?.label;
    if (!targetPage) return;
    goToPage(targetPage);
    showToast(label ? `Jump (${label}) → Page ${targetPage}` : `Jump → Page ${targetPage}`);
  });
}
