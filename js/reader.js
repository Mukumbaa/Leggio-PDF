import { state, isIPadOS, isStandalonePWA } from './state.js';
import { dbPut, dbGet } from './db.js';
import { refreshIosStatusBarStrip, markBackupDirty, showToast } from './ui.js';
import { autoSyncDirectoryIfConnected } from './backup.js';
import { redrawAnnotations, hideSelectionFloatingBar } from './annotations.js';
import { focusReaderPedalInput, triggerPedalBadge } from './pedal.js';

const MAX_CACHED_RENDERED_PAGES = 10;
let refreshLibraryDataFn = null;
let openSetlistEditorFn = null;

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

function getCurrentLayoutSignature() {
  const stageViewport = document.getElementById('stage-viewport');
  const availW = Math.max(280, stageViewport.clientWidth - (state.stageMode ? 12 : 32));
  const availH = Math.max(320, stageViewport.clientHeight - 16);
  const dpr = Math.min(window.devicePixelRatio || 1, 2.5);
  const scaleKey = state.zoomMode === 'custom' ? state.customScale.toFixed(3) : state.zoomMode;
  return `${availW}x${availH}_${scaleKey}_dpr${dpr}`;
}

export async function loadPdfDocumentForScore(score) {
  if (state.pdfCache.has(score.id)) return state.pdfCache.get(score.id);
  if (!window.pdfjsLib) throw new Error('PDF.js non caricato');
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

export function getCurrentPageContext() {
  return getPageContextAt(state.pageNum);
}

export async function openScoreInReader(scoreId, initialPage) {
  const score = state.scores.find((s) => s.id === scoreId);
  if (!score) return;

  const viewLibrary = document.getElementById('view-library');
  const viewReader = document.getElementById('view-reader');
  viewLibrary.style.display = 'none';
  viewReader.style.display = 'flex';
  focusReaderPedalInput();

  try {
    const pdf = await loadPdfDocumentForScore(score);
    state.activeSetlist = null;
    state.virtualPages = [];
    state.currentScore = score;
    state.pdfDoc = pdf;
    state.totalPages = pdf.numPages;
    state.pageNum = Math.min(Math.max(1, initialPage || score.lastPage || 1), state.totalPages);
    state.zoomMode = 'fit-page';
    state.customScale = 1.0;
    state.lastRenderedPageKey = null;
    await renderCurrentPage();
  } catch (err) {
    console.error('Errore apertura PDF:', err);
    viewReader.style.display = 'none';
    viewLibrary.style.display = 'flex';
    showToast('Impossibile aprire questo PDF');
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

  const stageViewport = document.getElementById('stage-viewport');
  const pdf = await loadPdfDocumentForScore(ctx.score);
  const page = await pdf.getPage(ctx.realPage);
  const baseViewport = page.getViewport({ scale: 1 });
  const availW = Math.max(280, stageViewport.clientWidth - (state.stageMode ? 12 : 32));
  const availH = Math.max(320, stageViewport.clientHeight - 16);

  let scale = state.customScale;
  if (state.zoomMode === 'fit-page') scale = Math.min(availW / baseViewport.width, availH / baseViewport.height);
  else if (state.zoomMode === 'fit-width') scale = availW / baseViewport.width;
  scale = Math.max(0.3, Math.min(4.0, scale));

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
    layoutSignature
  };
  state.pageRenderCache.set(cacheKey, entry);
  return entry;
}

function updateZoomControlsUI() {
  const pctEl = document.getElementById('btn-zoom-100');
  const fitBtn = document.getElementById('btn-zoom-fit');
  if (pctEl) pctEl.textContent = `${Math.round((state.customScale || 1) * 100)}%`;
  if (fitBtn) {
    if (state.zoomMode === 'custom') {
      fitBtn.textContent = 'Adatta';
      fitBtn.classList.add('mono-btn-solid');
      fitBtn.classList.remove('mono-btn');
    } else {
      fitBtn.textContent = state.zoomMode === 'fit-width' ? 'Largh.' : 'Pag.';
      fitBtn.classList.remove('mono-btn-solid');
      fitBtn.classList.add('mono-btn');
    }
  }
}

async function applyRenderedPageEntryToStage(ctx, entry) {
  const stageViewport = document.getElementById('stage-viewport');
  const sheetWrapper = document.getElementById('sheet-wrapper');
  const pdfCanvas = document.getElementById('pdf-canvas');
  const pdfCtx = pdfCanvas.getContext('2d', { alpha: false });
  const drawCanvas = document.getElementById('draw-canvas');

  const savedAnn = await dbGet('annotations', `${ctx.score.id}_p${ctx.realPage}`);
  if (state.zoomMode !== 'custom') state.customScale = entry.scale;

  sheetWrapper.style.width = `${Math.floor(entry.cssWidth)}px`;
  sheetWrapper.style.height = `${Math.floor(entry.cssHeight)}px`;
  pdfCanvas.width = entry.canvas.width;
  pdfCanvas.height = entry.canvas.height;
  pdfCtx.drawImage(entry.canvas, 0, 0);
  drawCanvas.width = entry.canvas.width;
  drawCanvas.height = entry.canvas.height;

  state.lastRenderViewport = { width: entry.cssWidth, height: entry.cssHeight };
  state.strokes = savedAnn && Array.isArray(savedAnn.strokes) ? savedAnn.strokes : [];
  state.redoStack = [];
  state.selectedIndex = -1;
  hideSelectionFloatingBar();
  redrawAnnotations();
  updateReaderHeaderAndControls(ctx);
  updateZoomControlsUI();

  const pageKey = `${ctx.isSetlist ? 'sl' : 'sc'}_${state.pageNum}_${ctx.score.id}_${ctx.realPage}`;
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
  const targets = [1, 2, -1, 3, -2]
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
  const ctx = getCurrentPageContext();
  if (!ctx) return;

  const sessionId = ++state.preloadSessionId;
  const layoutSignature = getCurrentLayoutSignature();
  const cacheKey = `${ctx.score.id}_p${ctx.realPage}`;
  const cachedEntry = state.pageRenderCache.get(cacheKey);

  if (cachedEntry && cachedEntry.layoutSignature === layoutSignature && !state.isRendering) {
    state.pageRenderCache.delete(cacheKey);
    state.pageRenderCache.set(cacheKey, cachedEntry);
    await applyRenderedPageEntryToStage(ctx, cachedEntry);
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
    await applyRenderedPageEntryToStage(ctx, entry);
    schedulePreloadNeighbors(state.pageNum, sessionId);
  } catch (err) {
    console.error('Errore rendering pagina:', err);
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

function updateReaderHeaderAndControls(ctx) {
  const titleEl = document.getElementById('reader-doc-title');
  const folderBadge = document.getElementById('reader-folder-badge');
  const folderDot = document.getElementById('reader-folder-dot');

  if (ctx.isSetlist) {
    titleEl.textContent = `${ctx.setlist.name} — ${ctx.pieceTitle}`;
    folderBadge.style.display = 'inline';
    folderBadge.textContent = `${ctx.score.title} (Pag. ${ctx.realPage})`;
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

  document.getElementById('reader-page-info').textContent = `Pagina ${state.pageNum} / ${state.totalPages}`;
  const slider = document.getElementById('reader-page-slider');
  slider.min = 1;
  slider.max = Math.max(1, state.totalPages);
  slider.value = state.pageNum;

  document.getElementById('btn-prev-page').disabled = state.pageNum <= 1;
  document.getElementById('btn-next-page').disabled = state.pageNum >= state.totalPages;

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
    listEl.innerHTML = `<div class="px-2.5 py-2 text-xs" style="color: var(--text-muted)">Nessuna pagina preferita in questo brano. Tocca &#9734; per aggiungerla.</div>`;
    return;
  }
  listEl.innerHTML = bms
    .map(
      (p) =>
        `<button type="button" data-jump-real-page="${p}" class="w-full px-2.5 py-2 rounded-lg text-xs font-semibold flex items-center justify-between mono-btn"><span>&#9733; Pagina ${p}</span><span style="color: var(--text-muted)">Vai &rarr;</span></button>`
    )
    .join('');

  listEl.querySelectorAll('[data-jump-real-page]').forEach((btn) => {
    btn.addEventListener('click', () => {
      const targetReal = parseInt(btn.dataset.jumpRealPage, 10);
      document.getElementById('popover-bookmarks').style.display = 'none';
      if (ctx.isSetlist) {
        const vIdx = state.virtualPages.findIndex((vp) => vp.scoreId === ctx.score.id && vp.realPage === targetReal);
        if (vIdx >= 0) goToPage(vIdx + 1);
      } else {
        goToPage(targetReal);
      }
    });
  });
}

export function goToPage(target) {
  if (!state.totalPages) return;
  const clamped = Math.min(Math.max(1, target), state.totalPages);
  if (clamped === state.pageNum) return;
  state.pageNum = clamped;
  renderCurrentPage();
}

export function nextPage(fromPedal) {
  if (state.pageNum < state.totalPages) {
    goToPage(state.pageNum + 1);
    if (fromPedal) triggerPedalBadge('Pedale: Avanti');
  } else if (fromPedal) {
    triggerPedalBadge('Fine brano');
  }
}

export function prevPage(fromPedal) {
  if (state.pageNum > 1) {
    goToPage(state.pageNum - 1);
    if (fromPedal) triggerPedalBadge('Pedale: Indietro');
  } else if (fromPedal) {
    triggerPedalBadge('Inizio brano');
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
  if (labelEl) labelEl.textContent = enabled || isBrowserFullscreen() ? 'Esci Full Screen' : 'Schermo Intero';

  if (viewReader.style.display !== 'none') {
    clearPageRenderCache();
    requestAnimationFrame(() => renderCurrentPage());
  }
}

export function initReader({ refreshLibraryData, openSetlistEditor }) {
  refreshLibraryDataFn = refreshLibraryData;
  openSetlistEditorFn = openSetlistEditor;

  const viewLibrary = document.getElementById('view-library');
  const viewReader = document.getElementById('view-reader');
  const stageViewport = document.getElementById('stage-viewport');
  const sheetWrapper = document.getElementById('sheet-wrapper');

  document.getElementById('btn-back-library').addEventListener('click', () => {
    setStageMode(false);
    exitBrowserFullscreenIfActive();
    hideSelectionFloatingBar();
    const rpi = document.getElementById('reader-pedal-input');
    if (rpi) rpi.blur();
    viewReader.style.display = 'none';
    viewLibrary.style.display = 'flex';
    if (refreshLibraryDataFn) refreshLibraryDataFn();
  });

  document.getElementById('btn-reader-add-to-setlist').addEventListener('click', () => {
    const ctx = getCurrentPageContext();
    if (!ctx) return;
    setStageMode(false);
    exitBrowserFullscreenIfActive();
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

  async function applyZoomWithCenterPreserved(newScale) {
    const prevW = sheetWrapper.offsetWidth || 1;
    const prevH = sheetWrapper.offsetHeight || 1;
    const relX = (stageViewport.scrollLeft + stageViewport.clientWidth / 2) / prevW;
    const relY = (stageViewport.scrollTop + stageViewport.clientHeight / 2) / prevH;

    state.zoomMode = 'custom';
    state.customScale = Math.max(0.35, Math.min(4.0, newScale));
    await renderCurrentPage();

    const nextW = sheetWrapper.offsetWidth || 1;
    const nextH = sheetWrapper.offsetHeight || 1;
    stageViewport.scrollLeft = Math.max(0, relX * nextW - stageViewport.clientWidth / 2);
    stageViewport.scrollTop = Math.max(0, relY * nextH - stageViewport.clientHeight / 2);
  }

  async function resetZoomToDefaultFit() {
    state.zoomMode = 'fit-page';
    await renderCurrentPage();
    stageViewport.scrollTop = 0;
    stageViewport.scrollLeft = 0;
    showToast('Spartito adattato alla pagina');
  }

  document.getElementById('btn-zoom-in').addEventListener('click', () => {
    applyZoomWithCenterPreserved((state.customScale || 1) + 0.25);
  });
  document.getElementById('btn-zoom-out').addEventListener('click', () => {
    applyZoomWithCenterPreserved((state.customScale || 1) - 0.25);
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
    showToast(state.zoomMode === 'fit-width' ? 'Adattato alla larghezza' : 'Adattato alla pagina intera');
  });

  document.getElementById('btn-reader-star').addEventListener('click', async () => {
    const ctx = getCurrentPageContext();
    if (!ctx) return;
    const bms = new Set(ctx.score.bookmarks || []);
    if (bms.has(ctx.realPage)) {
      bms.delete(ctx.realPage);
      showToast(`Pagina ${ctx.realPage} rimossa dalle preferite`);
    } else {
      bms.add(ctx.realPage);
      showToast(`Pagina ${ctx.realPage} aggiunta alle preferite`);
    }
    ctx.score.bookmarks = Array.from(bms).sort((a, b) => a - b);
    ctx.score.updatedAt = Date.now();
    await dbPut('scores', ctx.score);
    markBackupDirty(true);
    await autoSyncDirectoryIfConnected();
    updateReaderHeaderAndControls(ctx);
  });

  const popoverBookmarks = document.getElementById('popover-bookmarks');
  document.getElementById('btn-reader-bookmarks').addEventListener('click', (e) => {
    e.stopPropagation();
    popoverBookmarks.style.display = popoverBookmarks.style.display === 'block' ? 'none' : 'block';
  });
  document.addEventListener('click', (e) => {
    if (
      popoverBookmarks.style.display === 'block' &&
      !popoverBookmarks.contains(e.target) &&
      !e.target.closest('#btn-reader-bookmarks')
    ) {
      popoverBookmarks.style.display = 'none';
    }
  });

  let resizeTimer = null;
  window.addEventListener('resize', () => {
    if (viewReader.style.display === 'none') return;
    clearTimeout(resizeTimer);
    resizeTimer = setTimeout(() => {
      clearPageRenderCache();
      renderCurrentPage();
    }, 120);
  });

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
      if (labelEl) labelEl.textContent = 'Esci Full Screen';
      if (viewReader.style.display !== 'none') setTimeout(() => renderCurrentPage(), 80);
      return;
    }
    const livedMs = Date.now() - (enteredBrowserFullscreenAt || fullscreenAttemptTime || 0);
    if (isIPadOS && state.stageMode && fullscreenAttemptTime > 0 && livedMs < 800) {
      browserFullscreenBlocked = true;
      const labelEl = document.getElementById('label-reader-fullscreen');
      if (labelEl) labelEl.textContent = 'Esci Full Screen';
      focusReaderPedalInput();
      return;
    }
    fullscreenAttemptTime = 0;
    const labelEl = document.getElementById('label-reader-fullscreen');
    if (labelEl) labelEl.textContent = 'Schermo Intero';
    if (state.stageMode) setStageMode(false);
    else if (viewReader.style.display !== 'none') setTimeout(() => renderCurrentPage(), 80);
  }

  document.addEventListener('fullscreenchange', onBrowserFullscreenChange);
  document.addEventListener('webkitfullscreenchange', onBrowserFullscreenChange);
  document.getElementById('btn-reader-fullscreen').addEventListener('click', () => toggleBrowserFullscreen());

  // Gesture Touch: Pinch-to-zoom, Swipe giro pagina, Tap zone laterali/centrale
  let touchSwipeStart = null;
  let touchSwipeMulti = false;
  let lastTouchEndTime = 0;
  let pinchStartDist = 0;
  let pinchStartScale = 1;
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
      if (e.touches.length === 2) {
        touchSwipeMulti = true;
        touchSwipeStart = null;
        pinchStartDist = Math.hypot(
          e.touches[0].clientX - e.touches[1].clientX,
          e.touches[0].clientY - e.touches[1].clientY
        );
        pinchStartScale = state.customScale || 1.0;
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
        pinchRatio = Math.max(0.35 / pinchStartScale, Math.min(4.0 / pinchStartScale, dist / pinchStartDist));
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
        const nextScale = Math.max(0.35, Math.min(4.0, pinchStartScale * finalRatio));
        pinchStartDist = 0;
        pinchRatio = 1;
        sheetWrapper.classList.remove('swipe-dragging');
        sheetWrapper.style.transform = '';
        if (Math.abs(finalRatio - 1) > 0.03) applyZoomWithCenterPreserved(nextScale);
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
    if (Date.now() - lastTouchEndTime < 600 || state.drawMode) return;
    if (e.target.closest('#selection-floating-bar, button, input, select')) return;
    handleReaderTapZone(e.clientX);
  });
}
