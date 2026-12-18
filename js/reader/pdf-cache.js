import { FULL_PAGE_CROP, getActivePageRotation, parseCropRect, state } from '../state.js';

const MAX_CACHED_RENDERED_PAGES = 12;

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
  for (const key of state.cropBoxCache.keys()) {
    if (key.startsWith(`${scoreId}_p`)) {
      state.cropBoxCache.delete(key);
    }
  }
}

export function clearPageRenderCache() {
  for (const entry of state.pageRenderCache.values()) evictPageCacheEntry(entry);
  state.pageRenderCache.clear();
}

export function isSpreadActive() {
  return !!(state.twoPageMode && state.totalPages > 1);
}

export function isCoverOffsetActive() {
  if (!state.twoPageMode || state.totalPages <= 1) return false;
  if (state.activeSetlist) return !!state.setlistCoverOffset;
  return !!state.currentScore?.twoPageCoverOffset;
}

export function hasRightPageInView(pageNum = state.pageNum) {
  if (!state.twoPageMode || pageNum >= state.totalPages) return false;
  if (isCoverOffsetActive() && pageNum === 1) return false;
  return true;
}

export function normalizePageForSpread(targetPage) {
  const total = Math.max(1, state.totalPages || 1);
  const clamped = Math.min(Math.max(1, parseInt(targetPage, 10) || 1), total);
  if (!state.twoPageMode) return clamped;
  if (isCoverOffsetActive()) {
    if (clamped === 1) return 1;
    return clamped % 2 === 1 ? clamped - 1 : clamped;
  }
  return clamped % 2 === 0 ? clamped - 1 : clamped;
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
      pieceTitle: vp.pieceTitle,
      itemId: vp.itemId,
      itemIndex: vp.itemIndex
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

  const rightCtx = hasRightPageInView(state.pageNum)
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

export function isHalfPageEnabledForPage(ctx) {
  if (state.twoPageMode || state.totalPages <= 1 || !ctx || !ctx.score) return false;
  if (ctx.score.halfPageMode) return true;
  return Array.isArray(ctx.score.halfPages) && ctx.score.halfPages.includes(ctx.realPage);
}

export function isHalfPageModeEnabled() {
  const ctx = getPageContextAt(state.pageNum);
  return isHalfPageEnabledForPage(ctx);
}

export function isHalfPageSplitActive() {
  return !!(isHalfPageModeEnabled() && state.halfPageOffset && state.pageNum < state.totalPages);
}

export function getStageInnerDimensions() {
  const stageViewport = document.getElementById('stage-viewport');
  const style = window.getComputedStyle(stageViewport);
  const padX = (parseFloat(style.paddingLeft) || 0) + (parseFloat(style.paddingRight) || 0);
  const padY = (parseFloat(style.paddingTop) || 0) + (parseFloat(style.paddingBottom) || 0);
  const innerW = Math.max(200, stageViewport.clientWidth - padX);
  const innerH = Math.max(200, stageViewport.clientHeight - padY);
  return { innerW, innerH };
}

export function getCurrentLayoutSignature() {
  const { innerW, innerH } = getStageInnerDimensions();
  const dpr = Math.min(window.devicePixelRatio || 1, 2.5);
  const ratio = state.zoomMode === 'custom' ? (state.zoomRatio || 1).toFixed(3) : '1.000';
  const scaleKey = `${state.zoomMode}_${ratio}`;
  const modeKey = isSpreadActive() ? '2p' : '1p';
  const ctx = getPageContextAt(state.pageNum);
  const cropActive = ctx?.score
    ? ctx.score.cropActive !== undefined
      ? !!ctx.score.cropActive
      : !!ctx.score.autoCrop
    : false;
  const cropKey = cropActive ? 'crop' : 'full';
  return `${innerW}x${innerH}_${scaleKey}_${modeKey}_${cropKey}_dpr${dpr}`;
}

export async function loadPdfDocumentForScore(score) {
  if (state.pdfCache.has(score.id)) return state.pdfCache.get(score.id);
  if (!window.pdfjsLib) throw new Error('PDF.js not loaded');
  const pdf = await window.pdfjsLib.getDocument({ data: score.data.slice(0) }).promise;
  state.pdfCache.set(score.id, pdf);
  return pdf;
}

export async function detectPageContentBounds(page, baseViewport) {
  const probeScale = Math.min(0.5, Math.max(0.15, 280 / Math.max(1, baseViewport.width)));
  const probeVp = page.getViewport({ scale: probeScale, rotation: baseViewport.rotation });
  const pw = Math.max(20, Math.floor(probeVp.width));
  const ph = Math.max(20, Math.floor(probeVp.height));

  const probeCanvas = document.createElement('canvas');
  probeCanvas.width = pw;
  probeCanvas.height = ph;
  const probeCtx = probeCanvas.getContext('2d', { alpha: false, willReadFrequently: true });
  probeCtx.fillStyle = '#FFFFFF';
  probeCtx.fillRect(0, 0, pw, ph);
  await page.render({ canvasContext: probeCtx, viewport: probeVp }).promise;

  const data = probeCtx.getImageData(0, 0, pw, ph).data;
  probeCanvas.width = 0;
  probeCanvas.height = 0;

  const borderGuard = 2;
  const rowCounts = new Uint16Array(ph);
  const colCounts = new Uint16Array(pw);

  for (let y = borderGuard; y < ph - borderGuard; y++) {
    const rowOff = y * pw * 4;
    for (let x = borderGuard; x < pw - borderGuard; x++) {
      const i = rowOff + x * 4;
      if (data[i] < 238 || data[i + 1] < 238 || data[i + 2] < 238) {
        rowCounts[y]++;
        colCounts[x]++;
      }
    }
  }

  const rowMin = Math.max(2, Math.floor(pw * 0.005));
  const colMin = Math.max(2, Math.floor(ph * 0.005));

  let minY = ph;
  let maxY = -1;
  for (let y = borderGuard; y < ph - borderGuard; y++) {
    if (rowCounts[y] >= rowMin) {
      if (y < minY) minY = y;
      if (y > maxY) maxY = y;
    }
  }

  let minX = pw;
  let maxX = -1;
  for (let x = borderGuard; x < pw - borderGuard; x++) {
    if (colCounts[x] >= colMin) {
      if (x < minX) minX = x;
      if (x > maxX) maxX = x;
    }
  }

  if (minX > maxX || minY > maxY) return FULL_PAGE_CROP;

  const pad = 0.02;
  const left = Math.max(0, minX / pw - pad);
  const right = Math.min(1, (maxX + 1) / pw + pad);
  const top = Math.max(0, minY / ph - pad);
  const bottom = Math.min(1, (maxY + 1) / ph + pad);

  if (right - left < 0.22 || bottom - top < 0.22) return FULL_PAGE_CROP;
  if (right - left > 0.94 && bottom - top > 0.94) return FULL_PAGE_CROP;

  return { left, top, right, bottom };
}

export async function renderPageToCache(ctx, layoutSignature) {
  const cacheKey = `${ctx.score.id}_p${ctx.realPage}`;
  const extraRot = getActivePageRotation(ctx.score, ctx.realPage);
  const existing = state.pageRenderCache.get(cacheKey);
  if (existing && existing.layoutSignature === layoutSignature && existing.rotation === extraRot) {
    state.pageRenderCache.delete(cacheKey);
    state.pageRenderCache.set(cacheKey, existing);
    return existing;
  }

  const pdf = await loadPdfDocumentForScore(ctx.score);
  const page = await pdf.getPage(ctx.realPage);
  const totalRot = ((page.rotate || 0) + extraRot) % 360;
  const baseViewport = page.getViewport({ scale: 1, rotation: totalRot });

  let crop = FULL_PAGE_CROP;
  const cropActive = ctx.score.cropActive !== undefined ? !!ctx.score.cropActive : !!ctx.score.autoCrop;
  if (cropActive) {
    const manual = ctx.score.manualCrops ? parseCropRect(ctx.score.manualCrops[ctx.realPage]) : null;
    if (manual) {
      crop = manual;
    } else if (ctx.score.autoCrop) {
      crop = state.cropBoxCache.get(cacheKey);
      if (!crop) {
        crop = await detectPageContentBounds(page, baseViewport);
        state.cropBoxCache.set(cacheKey, crop);
      }
    }
  }
  const cropW = Math.max(10, (crop.right - crop.left) * baseViewport.width);
  const cropH = Math.max(10, (crop.bottom - crop.top) * baseViewport.height);

  const { innerW, innerH } = getStageInnerDimensions();
  const availW = isSpreadActive() ? Math.max(100, (innerW - 12) / 2) : innerW;
  const availH = innerH;

  const baseFitScale = Math.min(availW / cropW, availH / cropH);
  const widthFitScale = availW / cropW;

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

  const cssWidth = cropW * scale;
  const cssHeight = cropH * scale;
  const rawDpr = Math.min(window.devicePixelRatio || 1, 2.5);
  const maxCanvasDim = 2400;
  const maxCssSide = Math.max(cssWidth, cssHeight);
  const safeDpr = maxCssSide * rawDpr > maxCanvasDim ? Math.max(1, maxCanvasDim / maxCssSide) : rawDpr;
  const totalScale = scale * safeDpr;

  const renderViewport = page.getViewport({
    scale: totalScale,
    rotation: totalRot,
    offsetX: -crop.left * baseViewport.width * totalScale,
    offsetY: -crop.top * baseViewport.height * totalScale
  });

  const offCanvas = document.createElement('canvas');
  offCanvas.width = Math.max(1, Math.floor(cropW * totalScale));
  offCanvas.height = Math.max(1, Math.floor(cropH * totalScale));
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
    cssWidth,
    cssHeight,
    scale,
    zoomRatio,
    cropBox: crop,
    rotation: extraRot,
    layoutSignature
  };
  state.pageRenderCache.set(cacheKey, entry);
  return entry;
}

export function schedulePreloadNeighbors(centerPageNum, sessionId) {
  const viewReader = document.getElementById('view-reader');
  if (!state.totalPages || state.totalPages <= 1) return;
  const offsets = state.twoPageMode ? [2, 3, -2, -1, 4, 5, 1] : [1, 2, -1, 3, -2];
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
      const extraRot = getActivePageRotation(targetCtx.score, targetCtx.realPage);
      if (cached && cached.layoutSignature === layoutSignature && cached.rotation === extraRot) continue;
      try {
        await renderPageToCache(targetCtx, layoutSignature);
      } catch (err) {}
      await new Promise((r) => setTimeout(r, 25));
    }
  }, 45);
}
