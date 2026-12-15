import { state, isIPadOS, isStandalonePWA } from './state.js';
import { dbPut, dbGet } from './db.js';
import { refreshIosStatusBarStrip, markBackupDirty, showToast } from './ui.js';
import { autoSyncDirectoryIfConnected } from './backup.js';
import { redrawAnnotations, hideSelectionFloatingBar, tryTriggerJumpPinAtClientPoint } from './annotations.js';
import { focusReaderPedalInput, triggerPedalBadge } from './pedal.js';

const MAX_CACHED_RENDERED_PAGES = 12;
let refreshLibraryDataFn = null;
let openSetlistEditorFn = null;
let lastOpenedDocumentId = null;
let editingBookmarkPage = null;

function evictPageCacheEntry(entry) {
  if (entry && entry.canvas) {
    entry.canvas.width = 0;
    entry.canvas.height = 0;
  }
}

export function evictScoreFromPageRenderCache(scoreId) {
  for (const [key, entry] of state.pageRenderCache.entries()) {
    if (key.startsWith(`${scoreId}_p`)) {
      evictPageCacheEntry(entry);
      state.pageRenderCache.delete(key);
    }
  }
}

export function clearPageRenderCache() {
  for (const entry of state.pageRenderCache.values()) evictPageCacheEntry(entry);
  state.pageRenderCache.clear();
}

function isSpreadActive() {
  return !!(state.twoPageMode && state.totalPages > 1);
}

function isHalfPageModeEnabled() {
  if (state.twoPageMode || state.totalPages <= 1) return false;
  const ctx = getPageContextAt(state.pageNum);
  return !!(ctx && ctx.score && ctx.score.halfPageMode);
}

function isHalfPageSplitActive() {
  return !!(isHalfPageModeEnabled() && state.halfPageOffset && state.pageNum < state.totalPages);
}

function syncHalfPageButtonUI() {
  const btn = document.getElementById('btn-half-page-toggle');
  if (!btn) return;
  const enabled = isHalfPageModeEnabled();
  btn.classList.toggle('mono-btn-solid', enabled);
  btn.classList.toggle('mono-btn', !enabled);
}

function syncTwoPageButtonUI() {
  const btnTwoPage = document.getElementById('btn-two-page-toggle');
  const labelTwoPage = document.getElementById('label-two-page');
  if (!btnTwoPage || !labelTwoPage) return;
  btnTwoPage.classList.toggle('mono-btn-solid', !!state.twoPageMode);
  btnTwoPage.classList.toggle('mono-btn', !state.twoPageMode);
  labelTwoPage.textContent = state.twoPageMode ? '2P' : '1P';
}

function getStageInnerDimensions() {
  const stageViewport = document.getElementById('stage-viewport');
  const style = window.getComputedStyle(stageViewport);
  const padX = (parseFloat(style.paddingLeft) || 0) + (parseFloat(style.paddingRight) || 0);
  const padY = (parseFloat(style.paddingTop) || 0) + (parseFloat(style.paddingBottom) || 0);
  const innerW = Math.max(200, stageViewport.clientWidth - padX);
  const innerH = Math.max(200, stageViewport.clientHeight - padY);
  return { innerW, innerH };
}

function getCurrentLayoutSignature() {
  const { innerW, innerH } = getStageInnerDimensions();
  const dpr = Math.min(window.devicePixelRatio || 1, 2.5);
  const ratio = state.zoomMode === 'custom' ? (state.zoomRatio || 1).toFixed(3) : '1.000';
  const scaleKey = `${state.zoomMode}_${ratio}`;
  const modeKey = isSpreadActive() ? '2p' : '1p';
  return `${innerW}x${innerH}_${scaleKey}_${modeKey}_dpr${dpr}`;
}

export async function loadPdfDocumentForScore(score) {
  if (state.pdfCache.has(score.id)) return state.pdfCache.get(score.id);
  if (!window.pdfjsLib) throw new Error('PDF.js not loaded');
  const pdf = await window.pdfjsLib.getDocument({ data: score.data.slice(0) }).promise;
  state.pdfCache.set(score.id, pdf);
  return pdf;
}

export function getPageContextAt(targetPageNum) {
  if (state.activeSetlist) {
    const vp = state.virtualPages[targetPageNum - 1];
    if (!vp) return null;
    return {
      isSetlist: true,
      setlist: state.activeSetlist,
      score: vp.score,
      realPage: vp.realPage,
      pieceTitle: vp.pieceTitle
    };
  }
  if (state.currentScore) {
    return {
      isSetlist: false,
      score: state.currentScore,
      realPage: targetPageNum,
      pieceTitle: state.currentScore.title
    };
  }
  return null;
}

export function getCurrentPageContext(pane = 'left') {
  const leftCtx = getPageContextAt(state.pageNum);
  if (!leftCtx) return null;

  if (pane === 'next-half') {
    if (state.pageNum + 1 > state.totalPages) return null;
    return getPageContextAt(state.pageNum + 1);
  }

  const rightCtx =
    state.twoPageMode && state.pageNum + 1 <= state.totalPages
      ? getPageContextAt(state.pageNum + 1)
      : null;

  if (pane === 'right') {
    if (!rightCtx) return null;
    return {
      ...rightCtx,
      rightScore: rightCtx.score,
      rightRealPage: rightCtx.realPage
    };
  }

  return {
    ...leftCtx,
    rightScore: rightCtx ? rightCtx.score : null,
    rightRealPage: rightCtx ? rightCtx.realPage : null
  };
}

export async function openScoreInReader(scoreId, initialPage) {
  const score = state.scores.find((s) => s.id === scoreId);
  if (!score) return;

  const viewLibrary = document.getElementById('view-library');
  const viewReader = document.getElementById('view-reader');
  viewLibrary.style.display = 'none';
  viewReader.style.display = 'flex';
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

    if (score.halfPageMode && state.twoPageMode) {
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

async function renderPageToCache(ctx, layoutSignature) {
  const cacheKey = `${ctx.score.id}_p${ctx.realPage}`;
  const existing = state.pageRenderCache.get(cacheKey);
  if (existing && existing.layoutSignature === layoutSignature) {
    state.pageRenderCache.delete(cacheKey);
    state.pageRenderCache.set(cacheKey, existing);
    return existing;
  }

  const pdf = await loadPdfDocumentForScore(ctx.score);
  const page = await pdf.getPage(ctx.realPage);
  const baseViewport = page.getViewport({ scale: 1 });
  const { innerW, innerH } = getStageInnerDimensions();
  const availW = isSpreadActive() ? Math.max(100, (innerW - 12) / 2) : innerW;
  const availH = innerH;

  const baseFitScale = Math.min(availW / baseViewport.width, availH / baseViewport.height);
  const widthFitScale = availW / baseViewport.width;

  let scale = baseFitScale;
  let zoomRatio = 1.0;

  if (state.zoomMode === 'fit-width') {
    scale = widthFitScale;
    zoomRatio = baseFitScale > 0 ? widthFitScale / baseFitScale : 1.0;
  } else if (state.zoomMode === 'custom') {
    zoomRatio = Math.max(0.4, Math.min(4.0, state.zoomRatio || 1.0));
    scale = baseFitScale * zoomRatio;
  }

  scale = Math.max(0.1, Math.min(5.0, scale));

  const cssViewport = page.getViewport({ scale });
  const rawDpr = Math.min(window.devicePixelRatio || 1, 2.5);
  const maxCanvasDim = 2400;
  const maxCssSide = Math.max(cssViewport.width, cssViewport.height);
  const safeDpr = maxCssSide * rawDpr > maxCanvasDim ? Math.max(1, maxCanvasDim / maxCssSide) : rawDpr;
  const renderViewport = page.getViewport({ scale: scale * safeDpr });

  const offCanvas = document.createElement('canvas');
  offCanvas.width = Math.floor(renderViewport.width);
  offCanvas.height = Math.floor(renderViewport.height);
  const offCtx = offCanvas.getContext('2d', { alpha: false });
  offCtx.fillStyle = '#FFFFFF';
  offCtx.fillRect(0, 0, offCanvas.width, offCanvas.height);
  await page.render({ canvasContext: offCtx, viewport: renderViewport }).promise;

  if (existing) {
    evictPageCacheEntry(existing);
    state.pageRenderCache.delete(cacheKey);
  }
  while (state.pageRenderCache.size >= MAX_CACHED_RENDERED_PAGES) {
    const oldestKey = state.pageRenderCache.keys().next().value;
    evictPageCacheEntry(state.pageRenderCache.get(oldestKey));
    state.pageRenderCache.delete(oldestKey);
  }

  const entry = {
    canvas: offCanvas,
    cssWidth: cssViewport.width,
    cssHeight: cssViewport.height,
    scale,
    zoomRatio,
    layoutSignature
  };
  state.pageRenderCache.set(cacheKey, entry);
  return entry;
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
  const dividerEl = document.getElementById('half-page-divider');
  const dividerLabelEl = document.getElementById('half-page-divider-label');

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
    const nw = nextHalfEntry.canvas.width;
    const nh = nextHalfEntry.canvas.height;
    const halfH = Math.floor(h / 2);
    const halfNh = Math.floor(nh / 2);

    // Top half of viewport shows the top half of the NEXT page
    pdfCtx.drawImage(nextHalfEntry.canvas, 0, 0, nw, halfNh, 0, 0, w, halfH);
    // Bottom half of viewport shows the bottom half of the CURRENT page
    pdfCtx.drawImage(entry.canvas, 0, Math.floor(h / 2), w, h - halfH, 0, halfH, w, h - halfH);

    const savedAnnNext = await dbGet('annotations', `${nextHalfCtx.score.id}_p${nextHalfCtx.realPage}`);
    state.strokesNextHalf = savedAnnNext && Array.isArray(savedAnnNext.strokes) ? savedAnnNext.strokes : [];

    if (dividerEl) {
      dividerEl.style.display = 'block';
      if (dividerLabelEl) {
        dividerLabelEl.textContent = `p.${state.pageNum + 1} ↑ · p.${state.pageNum} ↓`;
      }
    }
  } else {
    pdfCtx.drawImage(entry.canvas, 0, 0);
    state.strokesNextHalf = [];
    if (dividerEl) dividerEl.style.display = 'none';
  }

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

function schedulePreloadNeighbors(centerPageNum, sessionId) {
  const viewReader = document.getElementById('view-reader');
  if (!state.totalPages || state.totalPages <= 1) return;
  const offsets = state.twoPageMode ? [2, 3, -2, -1, 4, 5] : [1, 2, -1, 3, -2];
  const targets = offsets
    .map((off) => centerPageNum + off)
    .filter((p) => p >= 1 && p <= state.totalPages);

  setTimeout(async () => {
    const layoutSignature = getCurrentLayoutSignature();
    for (const targetPage of targets) {
      if (state.preloadSessionId !== sessionId || viewReader.style.display === 'none' || state.isRendering) return;
      const targetCtx = getPageContextAt(targetPage);
      if (!targetCtx) continue;
      const cached = state.pageRenderCache.get(`${targetCtx.score.id}_p${targetCtx.realPage}`);
      if (cached && cached.layoutSignature === layoutSignature) continue;
      try {
        await renderPageToCache(targetCtx, layoutSignature);
      } catch (err) {}
      await new Promise((r) => setTimeout(r, 25));
    }
  }, 45);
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
    if (ctx.score?.halfPageMode && state.twoPageMode) {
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

function escapeHtml(str) {
  return String(str || '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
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
  document.getElementById('btn-prev-page').disabled = state.pageNum <= 1 && !state.halfPageOffset;
  document.getElementById('btn-next-page').disabled = lastVisible >= state.totalPages && !state.halfPageOffset;

  const isStarred = (ctx.score.bookmarks || []).includes(ctx.realPage);
  const starBtn = document.getElementById('btn-reader-star');
  starBtn.innerHTML = isStarred ? '&#9733;' : '&#9734;';
  starBtn.classList.toggle('mono-btn-solid', isStarred);
  starBtn.classList.toggle('mono-btn', !isStarred);

  const bms = (ctx.score.bookmarks || []).slice().sort((a, b) => a - b);
  document.getElementById('reader-bm-count').textContent = bms.length;
  renderBookmarksPopoverList(ctx, bms);
}

function renderBookmarksPopoverList(ctx, bms) {
  const listEl = document.getElementById('reader-bookmarks-list');
  if (!bms.length) {
    listEl.innerHTML = `<div class="px-2.5 py-2 text-xs" style="color: var(--text-muted)">No favorite pages in this score yet. Tap &#9734; to add one.</div>`;
    return;
  }

  const labelsMap = ctx.score.bookmarkLabels || {};

  listEl.innerHTML = bms
    .map((p) => {
      const label = labelsMap[p] || '';
      if (editingBookmarkPage === p) {
        return `
          <div class="p-2 rounded-lg border space-y-1.5 mono-subtle" style="border-color: var(--border-line);" data-bm-edit-box="${p}">
            <div class="text-[11px] font-bold">&#9733; Page ${p}</div>
            <input type="text" data-bm-label-input="${p}" value="${escapeHtml(label)}" placeholder="Label (e.g. Tempo I, Cadenza)..." class="w-full px-2 py-1.5 rounded text-xs border focus:outline-none" style="background-color: var(--bg-surface); border-color: var(--border-line); color: var(--text-primary);" />
            <div class="flex justify-end gap-1.5">
              <button type="button" data-bm-cancel="${p}" class="mono-btn px-2 py-1 rounded text-[11px] font-semibold">Cancel</button>
              <button type="button" data-bm-save="${p}" class="mono-btn-solid px-2.5 py-1 rounded text-[11px] font-semibold">Save</button>
            </div>
          </div>`;
      }
      return `
        <div class="flex items-center gap-1">
          <button type="button" data-jump-real-page="${p}" class="flex-1 min-w-0 px-2.5 py-2 rounded-lg text-xs font-semibold flex items-center justify-between gap-2 mono-btn">
            <span class="truncate">&#9733; Page ${p}${label ? ` <span class="font-normal opacity-80">— ${escapeHtml(label)}</span>` : ''}</span>
            <span class="shrink-0" style="color: var(--text-muted)">Go &rarr;</span>
          </button>
          <button type="button" data-edit-bm-label="${p}" class="mono-btn px-2 py-2 rounded-lg text-xs shrink-0" title="Edit section label">&#9998;</button>
        </div>`;
    })
    .join('');

  listEl.querySelectorAll('[data-jump-real-page]').forEach((btn) => {
    btn.addEventListener('click', () => {
      const targetReal = parseInt(btn.dataset.jumpRealPage, 10);
      editingBookmarkPage = null;
      document.getElementById('popover-bookmarks').style.display = 'none';
      focusReaderPedalInput();
      if (ctx.isSetlist) {
        const vIdx = state.virtualPages.findIndex((vp) => vp.scoreId === ctx.score.id && vp.realPage === targetReal);
        if (vIdx >= 0) goToPage(vIdx + 1);
      } else {
        goToPage(targetReal);
      }
    });
  });

  listEl.querySelectorAll('[data-edit-bm-label]').forEach((btn) => {
    btn.addEventListener('click', (e) => {
      e.stopPropagation();
      editingBookmarkPage = parseInt(btn.dataset.editBmLabel, 10);
      renderBookmarksPopoverList(ctx, bms);
      const inp = listEl.querySelector(`[data-bm-label-input="${editingBookmarkPage}"]`);
      if (inp) {
        inp.focus();
        inp.select();
      }
    });
  });

  listEl.querySelectorAll('[data-bm-edit-box]').forEach((box) => {
    box.addEventListener('click', (e) => e.stopPropagation());
  });

  async function saveLabelForPage(pageNum, rawValue) {
    const trimmed = String(rawValue || '').trim();
    if (!ctx.score.bookmarkLabels) ctx.score.bookmarkLabels = {};
    if (trimmed) ctx.score.bookmarkLabels[pageNum] = trimmed;
    else delete ctx.score.bookmarkLabels[pageNum];

    ctx.score.updatedAt = Date.now();
    await dbPut('scores', ctx.score);
    markBackupDirty(true);
    await autoSyncDirectoryIfConnected();

    editingBookmarkPage = null;
    const rightCtx =
      state.twoPageMode && state.pageNum + 1 <= state.totalPages
        ? getPageContextAt(state.pageNum + 1)
        : null;
    updateReaderHeaderAndControls(ctx, rightCtx, isHalfPageSplitActive());
    focusReaderPedalInput();
    showToast(trimmed ? `Label saved: "${trimmed}"` : 'Label removed');
  }

  listEl.querySelectorAll('[data-bm-label-input]').forEach((inp) => {
    inp.addEventListener('keydown', (e) => {
      e.stopPropagation();
      const p = parseInt(inp.dataset.bmLabelInput, 10);
      if (e.key === 'Enter') {
        e.preventDefault();
        saveLabelForPage(p, inp.value);
      } else if (e.key === 'Escape') {
        e.preventDefault();
        editingBookmarkPage = null;
        renderBookmarksPopoverList(ctx, bms);
        focusReaderPedalInput();
      }
    });
  });

  listEl.querySelectorAll('[data-bm-save]').forEach((btn) => {
    btn.addEventListener('click', (e) => {
      e.stopPropagation();
      const p = parseInt(btn.dataset.bmSave, 10);
      const inp = listEl.querySelector(`[data-bm-label-input="${p}"]`);
      saveLabelForPage(p, inp ? inp.value : '');
    });
  });

  listEl.querySelectorAll('[data-bm-cancel]').forEach((btn) => {
    btn.addEventListener('click', (e) => {
      e.stopPropagation();
      editingBookmarkPage = null;
      renderBookmarksPopoverList(ctx, bms);
      focusReaderPedalInput();
    });
  });
}

export function goToPage(target) {
  if (!state.totalPages) return;
  const clamped = Math.min(Math.max(1, target), state.totalPages);
  if (clamped === state.pageNum && !state.halfPageOffset) return;
  state.halfPageOffset = false;
  state.pageNum = clamped;
  renderCurrentPage();
}

export function nextPage(fromPedal) {
  if (isHalfPageModeEnabled()) {
    if (!state.halfPageOffset && state.pageNum < state.totalPages) {
      state.halfPageOffset = true;
      renderCurrentPage();
      if (fromPedal) triggerPedalBadge('Pedal: Half Page');
      return;
    }
    if (state.halfPageOffset && state.pageNum < state.totalPages) {
      state.halfPageOffset = false;
      state.pageNum = Math.min(state.totalPages, state.pageNum + 1);
      renderCurrentPage();
      if (fromPedal) triggerPedalBadge('Pedal: Next');
      return;
    }
    if (fromPedal) triggerPedalBadge('End of score');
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
  if (isHalfPageModeEnabled()) {
    if (state.halfPageOffset) {
      state.halfPageOffset = false;
      renderCurrentPage();
      if (fromPedal) triggerPedalBadge('Pedal: Previous Half');
      return;
    }
    if (state.pageNum > 1) {
      state.pageNum = Math.max(1, state.pageNum - 1);
      state.halfPageOffset = true;
      renderCurrentPage();
      if (fromPedal) triggerPedalBadge('Pedal: Previous Half');
      return;
    }
    if (fromPedal) triggerPedalBadge('Start of score');
    return;
  }

  if (state.pageNum > 1) {
    const step = state.twoPageMode ? 2 : 1;
    goToPage(Math.max(1, state.pageNum - step));
    if (fromPedal) triggerPedalBadge('Pedal: Previous');
  } else if (fromPedal) {
    triggerPedalBadge('Start of score');
  }
}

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

export function setStageMode(enabled) {
  const viewReader = document.getElementById('view-reader');
  state.stageMode = enabled;
  document.body.classList.toggle('stage-mode', enabled);
  refreshIosStatusBarStrip();

  const labelEl = document.getElementById('label-reader-fullscreen');
  if (labelEl) labelEl.textContent = enabled || isBrowserFullscreen() ? 'Exit Full Screen' : 'Full Screen';

  if (viewReader.style.display !== 'none') {
    clearPageRenderCache();
    requestAnimationFrame(() => renderCurrentPage());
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
    lastOpenedDocumentId = null;
    const rpi = document.getElementById('reader-pedal-input');
    if (rpi) rpi.blur();
    viewReader.style.display = 'none';
    viewLibrary.style.display = 'flex';
    if (refreshLibraryDataFn) refreshLibraryDataFn();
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

  document.getElementById('btn-half-page-toggle')?.addEventListener('click', async () => {
    const ctx = getCurrentPageContext('left');
    if (!ctx || !ctx.score) return;

    const nextEnabled = !ctx.score.halfPageMode;
    ctx.score.halfPageMode = nextEnabled;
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

    await dbPut('scores', ctx.score);
    markBackupDirty(true);
    await autoSyncDirectoryIfConnected();

    clearPageRenderCache();
    await renderCurrentPage();
    showToast(
      nextEnabled
        ? `Half-page turn (½P) enabled for "${ctx.score.title}"`
        : `Half-page turn disabled for "${ctx.score.title}"`
    );
  });

  document.getElementById('btn-two-page-toggle')?.addEventListener('click', async () => {
    state.twoPageMode = !state.twoPageMode;
    localStorage.setItem('leggio_two_page_mode', String(state.twoPageMode));

    if (state.twoPageMode) {
      state.halfPageOffset = false;
      const ctx = getCurrentPageContext('left');
      if (ctx?.score?.halfPageMode) {
        ctx.score.halfPageMode = false;
        ctx.score.updatedAt = Date.now();
        await dbPut('scores', ctx.score);
        markBackupDirty(true);
        await autoSyncDirectoryIfConnected();
      }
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

  const popoverBookmarks = document.getElementById('popover-bookmarks');

  document.getElementById('btn-reader-star').addEventListener('click', async (e) => {
    e.stopPropagation();
    const ctx = getCurrentPageContext('left');
    if (!ctx) return;
    const bms = new Set(ctx.score.bookmarks || []);
    let addedNew = false;

    if (bms.has(ctx.realPage)) {
      bms.delete(ctx.realPage);
      if (ctx.score.bookmarkLabels) delete ctx.score.bookmarkLabels[ctx.realPage];
      if (editingBookmarkPage === ctx.realPage) editingBookmarkPage = null;
      showToast(`Page ${ctx.realPage} removed from favorites`);
    } else {
      bms.add(ctx.realPage);
      editingBookmarkPage = ctx.realPage;
      addedNew = true;
      showToast(`Page ${ctx.realPage} added — enter an optional label`);
    }

    ctx.score.bookmarks = Array.from(bms).sort((a, b) => a - b);
    ctx.score.updatedAt = Date.now();
    await dbPut('scores', ctx.score);
    markBackupDirty(true);
    await autoSyncDirectoryIfConnected();

    const rightCtx =
      state.twoPageMode && state.pageNum + 1 <= state.totalPages
        ? getPageContextAt(state.pageNum + 1)
        : null;
    updateReaderHeaderAndControls(ctx, rightCtx, isHalfPageSplitActive());

    if (addedNew) {
      popoverBookmarks.style.display = 'block';
      const inp = document.querySelector(`[data-bm-label-input="${ctx.realPage}"]`);
      if (inp) inp.focus();
    }
  });

  document.getElementById('btn-reader-bookmarks').addEventListener('click', (e) => {
    e.stopPropagation();
    editingBookmarkPage = null;
    const willOpen = popoverBookmarks.style.display !== 'block';
    popoverBookmarks.style.display = willOpen ? 'block' : 'none';
    if (!willOpen) focusReaderPedalInput();
  });

  document.addEventListener('click', (e) => {
    if (
      popoverBookmarks.style.display === 'block' &&
      !popoverBookmarks.contains(e.target) &&
      !e.target.closest('#btn-reader-bookmarks') &&
      !e.target.closest('#btn-reader-star')
    ) {
      editingBookmarkPage = null;
      popoverBookmarks.style.display = 'none';
      focusReaderPedalInput();
    }
  });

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
      renderCurrentPage();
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
    if (active) {
      enteredBrowserFullscreenAt = Date.now();
      const labelEl = document.getElementById('label-reader-fullscreen');
      if (labelEl) labelEl.textContent = 'Exit Full Screen';
      if (viewReader.style.display !== 'none') setTimeout(() => renderCurrentPage(), 80);
      return;
    }
    const livedMs = Date.now() - (enteredBrowserFullscreenAt || fullscreenAttemptTime || 0);
    if (isIPadOS && state.stageMode && fullscreenAttemptTime > 0 && livedMs < 800) {
      browserFullscreenBlocked = true;
      const labelEl = document.getElementById('label-reader-fullscreen');
      if (labelEl) labelEl.textContent = 'Exit Full Screen';
      focusReaderPedalInput();
      return;
    }
    fullscreenAttemptTime = 0;
    const labelEl = document.getElementById('label-reader-fullscreen');
    if (labelEl) labelEl.textContent = 'Full Screen';
    if (state.stageMode) setStageMode(false);
    else if (viewReader.style.display !== 'none') setTimeout(() => renderCurrentPage(), 80);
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
    if (clientX < w * 0.22) prevPage(false);
    else if (clientX > w * 0.78) nextPage(false);
    else setStageMode(!state.stageMode);
  }

  stageViewport.addEventListener(
    'touchstart',
    (e) => {
      if (e.target.closest('.jump-pin-hit-btn')) return;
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
        if (Math.abs(finalRatio - 1) > 0.03) applyZoomRatioWithCenterPreserved(nextRatio);
        return;
      }
      sheetWrapper.classList.remove('swipe-dragging');
      sheetWrapper.style.transform = '';
      if (touchSwipeMulti || !touchSwipeStart) {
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
        if (dx < 0) nextPage(false);
        else prevPage(false);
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
    if (e.target.closest('#selection-floating-bar, .jump-pin-hit-btn, button, input, select')) return;
    if (tryTriggerJumpPinAtClientPoint(e.clientX, e.clientY)) return;
    if (state.drawMode) return;
    handleReaderTapZone(e.clientX);
  });

  window.addEventListener('leggio:jump-page', (e) => {
    const targetPage = e.detail?.targetPage;
    const label = e.detail?.label;
    if (!targetPage) return;
    goToPage(targetPage);
    showToast(label ? `Jump (${label}) → Page ${targetPage}` : `Jump → Page ${targetPage}`);
  });
}
