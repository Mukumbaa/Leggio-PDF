import {
  FULL_PAGE_CROP,
  getPageRotation,
  parseCropRect,
  serializeCropRect,
  state
} from '../state.js';
import { dbPut } from '../db.js';
import { markBackupDirty, refreshIosStatusBarStrip, showToast } from '../ui.js';
import { autoSyncDirectoryIfConnected } from '../backup.js';
import {
  clearPageRenderCache,
  detectPageContentBounds,
  evictScoreFromPageRenderCache,
  loadPdfDocumentForScore
} from './pdf-cache.js';

const MIN_CROP_SPAN = 0.15;

export function initCropEditor({ onCropSaved }) {
  const modal = document.getElementById('crop-editor-modal');
  const stage = document.getElementById('crop-editor-stage');
  const boxLayer = document.getElementById('crop-editor-box-layer');
  const canvas = document.getElementById('crop-editor-canvas');
  const maskEl = document.getElementById('crop-editor-mask');
  const rectEl = document.getElementById('crop-editor-rect');
  const pageLabel = document.getElementById('crop-ed-page-label');
  const modeBadge = document.getElementById('crop-ed-mode-badge');

  const btnPrev = document.getElementById('btn-crop-ed-prev');
  const btnNext = document.getElementById('btn-crop-ed-next');
  const btnCopyPrev = document.getElementById('btn-crop-ed-copy-prev');

  let workingScore = null;
  let totalPdfPages = 1;
  let currentEditPage = 1;
  let currentPdfPage = null;
  let currentBaseVp = null;
  let currentRect = { ...FULL_PAGE_CROP };
  let currentRot = 0;
  let draftMap = new Map();
  let draftRotMap = new Map();
  let autoRequested = false;
  let activeDrag = null;
  let resizeTimer = null;

  function isFullRect(r) {
    return (
      Math.abs(r.left) < 0.002 &&
      Math.abs(r.top) < 0.002 &&
      Math.abs(r.right - 1) < 0.002 &&
      Math.abs(r.bottom - 1) < 0.002
    );
  }

  function applyVisualRect(r) {
    const l = (r.left * 100).toFixed(3) + '%';
    const t = (r.top * 100).toFixed(3) + '%';
    const w = ((r.right - r.left) * 100).toFixed(3) + '%';
    const h = ((r.bottom - r.top) * 100).toFixed(3) + '%';

    rectEl.style.left = l;
    rectEl.style.top = t;
    rectEl.style.width = w;
    rectEl.style.height = h;

    maskEl.style.left = l;
    maskEl.style.top = t;
    maskEl.style.width = w;
    maskEl.style.height = h;
  }

  function updateHeaderAndModeBadge() {
    pageLabel.textContent = `${workingScore?.title || 'Score'} — Page ${currentEditPage} / ${totalPdfPages}`;
    btnPrev.disabled = currentEditPage <= 1;
    btnNext.disabled = currentEditPage >= totalPdfPages;
    btnCopyPrev.disabled = currentEditPage <= 1;

    let baseMode = 'Original Full';
    if (draftMap.has(currentEditPage)) {
      const r = draftMap.get(currentEditPage);
      baseMode = isFullRect(r) ? 'No Crop (Full)' : 'Manual Custom';
    } else if (workingScore?.autoCrop || autoRequested) {
      baseMode = 'Auto-Crop';
    }
    modeBadge.textContent = currentRot ? `${baseMode} · ${currentRot}°` : baseMode;
  }

  async function renderEditorPage(pageNum) {
    if (!workingScore || modal.style.display !== 'flex') return;
    currentEditPage = Math.min(totalPdfPages, Math.max(1, pageNum));

    const pdf = await loadPdfDocumentForScore(workingScore);
    const page = await pdf.getPage(currentEditPage);
    const extraRot = draftRotMap.get(currentEditPage) || 0;
    currentRot = extraRot;
    const totalRot = ((page.rotate || 0) + extraRot) % 360;
    const baseVp = page.getViewport({ scale: 1, rotation: totalRot });
    currentPdfPage = page;
    currentBaseVp = baseVp;

    const stageStyle = window.getComputedStyle(stage);
    const padX = (parseFloat(stageStyle.paddingLeft) || 0) + (parseFloat(stageStyle.paddingRight) || 0);
    const padY = (parseFloat(stageStyle.paddingTop) || 0) + (parseFloat(stageStyle.paddingBottom) || 0);
    const availW = Math.max(180, stage.clientWidth - padX);
    const availH = Math.max(180, stage.clientHeight - padY);

    const scale = Math.min(availW / baseVp.width, availH / baseVp.height);
    const cssW = Math.max(100, Math.floor(baseVp.width * scale));
    const cssH = Math.max(100, Math.floor(baseVp.height * scale));
    const dpr = Math.min(window.devicePixelRatio || 1, 2);

    boxLayer.style.width = `${cssW}px`;
    boxLayer.style.height = `${cssH}px`;

    const renderVp = page.getViewport({ scale: scale * dpr, rotation: totalRot });
    canvas.width = Math.max(1, Math.floor(renderVp.width));
    canvas.height = Math.max(1, Math.floor(renderVp.height));

    const ctx = canvas.getContext('2d', { alpha: false });
    ctx.fillStyle = '#FFFFFF';
    ctx.fillRect(0, 0, canvas.width, canvas.height);
    await page.render({ canvasContext: ctx, viewport: renderVp }).promise;

    if (draftMap.has(currentEditPage)) {
      currentRect = { ...draftMap.get(currentEditPage) };
    } else if (workingScore.autoCrop || autoRequested) {
      const cKey = `${workingScore.id}_p${currentEditPage}`;
      const savedRot = getPageRotation(workingScore, currentEditPage);
      let autoBox = extraRot === savedRot ? state.cropBoxCache.get(cKey) : null;
      if (!autoBox) {
        autoBox = await detectPageContentBounds(page, baseVp);
        if (extraRot === savedRot) state.cropBoxCache.set(cKey, autoBox);
      }
      currentRect = { ...autoBox };
    } else {
      currentRect = { ...FULL_PAGE_CROP };
    }

    applyVisualRect(currentRect);
    updateHeaderAndModeBadge();
  }

  async function openCropEditor(score, startRealPage = 1) {
    if (!score) return;
    workingScore = score;
    const pdf = await loadPdfDocumentForScore(score);
    totalPdfPages = pdf.numPages;
    autoRequested = !!score.autoCrop;

    draftMap = new Map();
    if (score.manualCrops && typeof score.manualCrops === 'object') {
      for (const [k, raw] of Object.entries(score.manualCrops)) {
        const pg = parseInt(k, 10);
        const parsed = parseCropRect(raw);
        if (pg >= 1 && pg <= totalPdfPages && parsed) {
          draftMap.set(pg, parsed);
        }
      }
    }

    draftRotMap = new Map();
    if (score.pageRotations && typeof score.pageRotations === 'object') {
      for (const [k, raw] of Object.entries(score.pageRotations)) {
        const pg = parseInt(k, 10);
        const deg = (((parseInt(raw, 10) || 0) % 360) + 360) % 360;
        if (pg >= 1 && pg <= totalPdfPages && (deg === 90 || deg === 180 || deg === 270)) {
          draftRotMap.set(pg, deg);
        }
      }
    }

    document.body.classList.add('crop-editor-open');
    modal.style.display = 'flex';
    refreshIosStatusBarStrip();
    await new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)));
    await renderEditorPage(startRealPage);
    setTimeout(refreshIosStatusBarStrip, 50);
  }

  function closeCropEditor() {
    modal.style.display = 'none';
    document.body.classList.remove('crop-editor-open');
    activeDrag = null;
    workingScore = null;
    currentPdfPage = null;
    currentBaseVp = null;
    currentRot = 0;
    refreshIosStatusBarStrip();
  }

  boxLayer.addEventListener('pointerdown', (e) => {
    const handleEl = e.target.closest('[data-crop-handle]');
    if (!handleEl) return;
    e.preventDefault();
    e.stopPropagation();

    const mode = handleEl.dataset.cropHandle;
    const layerBox = boxLayer.getBoundingClientRect();
    handleEl.setPointerCapture?.(e.pointerId);

    activeDrag = {
      mode,
      startX: e.clientX,
      startY: e.clientY,
      startRect: { ...currentRect },
      boxW: Math.max(40, layerBox.width),
      boxH: Math.max(40, layerBox.height)
    };
  });

  window.addEventListener('pointermove', (e) => {
    if (!activeDrag || modal.style.display !== 'flex') return;
    e.preventDefault();

    const dx = (e.clientX - activeDrag.startX) / activeDrag.boxW;
    const dy = (e.clientY - activeDrag.startY) / activeDrag.boxH;
    const s = activeDrag.startRect;
    const next = { ...s };
    const m = activeDrag.mode;

    if (m === 'move') {
      const w = s.right - s.left;
      const h = s.bottom - s.top;
      next.left = Math.min(1 - w, Math.max(0, s.left + dx));
      next.top = Math.min(1 - h, Math.max(0, s.top + dy));
      next.right = next.left + w;
      next.bottom = next.top + h;
    } else {
      if (m.includes('l')) {
        next.left = Math.min(s.right - MIN_CROP_SPAN, Math.max(0, s.left + dx));
      }
      if (m.includes('r')) {
        next.right = Math.max(s.left + MIN_CROP_SPAN, Math.min(1, s.right + dx));
      }
      if (m.includes('t')) {
        next.top = Math.min(s.bottom - MIN_CROP_SPAN, Math.max(0, s.top + dy));
      }
      if (m.includes('b')) {
        next.bottom = Math.max(s.top + MIN_CROP_SPAN, Math.min(1, s.bottom + dy));
      }
    }

    currentRect = next;
    draftMap.set(currentEditPage, { ...currentRect });
    applyVisualRect(currentRect);
    updateHeaderAndModeBadge();
  });

  function stopDrag() {
    activeDrag = null;
  }
  window.addEventListener('pointerup', stopDrag);
  window.addEventListener('pointercancel', stopDrag);

  btnPrev.addEventListener('click', () => {
    if (currentEditPage > 1) renderEditorPage(currentEditPage - 1);
  });
  btnNext.addEventListener('click', () => {
    if (currentEditPage < totalPdfPages) renderEditorPage(currentEditPage + 1);
  });

  document.getElementById('btn-crop-ed-full').addEventListener('click', () => {
    currentRect = { ...FULL_PAGE_CROP };
    if (workingScore?.autoCrop || autoRequested) {
      draftMap.set(currentEditPage, { ...FULL_PAGE_CROP });
    } else {
      draftMap.delete(currentEditPage);
    }
    applyVisualRect(currentRect);
    updateHeaderAndModeBadge();
  });

  document.getElementById('btn-crop-ed-auto').addEventListener('click', async () => {
    if (!currentPdfPage || !currentBaseVp || !workingScore) return;
    autoRequested = true;
    draftMap.delete(currentEditPage);
    const cKey = `${workingScore.id}_p${currentEditPage}`;
    const savedRot = getPageRotation(workingScore, currentEditPage);
    let autoBox = currentRot === savedRot ? state.cropBoxCache.get(cKey) : null;
    if (!autoBox) {
      autoBox = await detectPageContentBounds(currentPdfPage, currentBaseVp);
      if (currentRot === savedRot) state.cropBoxCache.set(cKey, autoBox);
    }
    currentRect = { ...autoBox };
    applyVisualRect(currentRect);
    updateHeaderAndModeBadge();
    showToast(`Page ${currentEditPage} set to Auto-Crop`);
  });

  document.getElementById('btn-crop-ed-rotate')?.addEventListener('click', async () => {
    if (!workingScore) return;
    const prevRot = draftRotMap.get(currentEditPage) || 0;
    const nextRot = (prevRot + 90) % 360;
    if (nextRot === 0) draftRotMap.delete(currentEditPage);
    else draftRotMap.set(currentEditPage, nextRot);

    if (draftMap.has(currentEditPage)) {
      const r = draftMap.get(currentEditPage);
      if (!isFullRect(r)) {
        draftMap.set(currentEditPage, {
          left: Math.max(0, 1 - r.bottom),
          top: Math.max(0, r.left),
          right: Math.min(1, 1 - r.top),
          bottom: Math.min(1, r.right)
        });
      }
    }

    await renderEditorPage(currentEditPage);
    showToast(
      nextRot === 0
        ? `Page ${currentEditPage} rotation reset (0°)`
        : `Page ${currentEditPage} rotated ${nextRot}°`
    );
  });

  btnCopyPrev.addEventListener('click', async () => {
    if (currentEditPage <= 1 || !workingScore) return;
    const prevPg = currentEditPage - 1;
    const prevRot = draftRotMap.get(prevPg) || 0;
    if (prevRot === 0) draftRotMap.delete(currentEditPage);
    else draftRotMap.set(currentEditPage, prevRot);

    let prevBox = draftMap.get(prevPg);
    if (!prevBox && (workingScore.autoCrop || autoRequested)) {
      const savedRot = getPageRotation(workingScore, prevPg);
      prevBox = prevRot === savedRot ? state.cropBoxCache.get(`${workingScore.id}_p${prevPg}`) : null;
      if (!prevBox) {
        const pdf = await loadPdfDocumentForScore(workingScore);
        const pgObj = await pdf.getPage(prevPg);
        const totalRot = ((pgObj.rotate || 0) + prevRot) % 360;
        const vp = pgObj.getViewport({ scale: 1, rotation: totalRot });
        prevBox = await detectPageContentBounds(pgObj, vp);
        if (prevRot === savedRot) state.cropBoxCache.set(`${workingScore.id}_p${prevPg}`, prevBox);
      }
    }
    currentRect = { ...(prevBox || FULL_PAGE_CROP) };
    draftMap.set(currentEditPage, { ...currentRect });
    await renderEditorPage(currentEditPage);
    showToast(`Copied crop${prevRot ? ` & ${prevRot}°` : ''} from Page ${prevPg}`);
  });

  document.getElementById('btn-crop-ed-apply-all').addEventListener('click', () => {
    for (let p = 1; p <= totalPdfPages; p++) {
      draftMap.set(p, { ...currentRect });
      if (currentRot === 0) draftRotMap.delete(p);
      else draftRotMap.set(p, currentRot);
    }
    updateHeaderAndModeBadge();
    showToast(
      currentRot
        ? `Crop & ${currentRot}° rotation applied to all ${totalPdfPages} pages (tap Save)`
        : `Applied to all ${totalPdfPages} pages (tap Save)`
    );
  });

  document.getElementById('btn-crop-ed-cancel').addEventListener('click', closeCropEditor);

  document.getElementById('btn-crop-ed-save').addEventListener('click', async () => {
    if (!workingScore) return;

    const nextManual = {};
    for (const [pg, rect] of draftMap.entries()) {
      if (!autoRequested && isFullRect(rect)) continue;
      nextManual[pg] = serializeCropRect(rect);
    }

    if (Object.keys(nextManual).length > 0) {
      workingScore.manualCrops = nextManual;
    } else {
      delete workingScore.manualCrops;
    }

    const nextRotations = {};
    for (const [pg, deg] of draftRotMap.entries()) {
      const norm = (((parseInt(deg, 10) || 0) % 360) + 360) % 360;
      if (norm === 90 || norm === 180 || norm === 270) {
        nextRotations[pg] = norm;
      }
    }
    if (Object.keys(nextRotations).length > 0) {
      workingScore.pageRotations = nextRotations;
    } else {
      delete workingScore.pageRotations;
    }

    const hasAnyCrops = Object.keys(nextManual).length > 0 || !!autoRequested;
    const hasAnyRots = Object.keys(nextRotations).length > 0;
    workingScore.cropActive = hasAnyCrops || hasAnyRots;
    workingScore.autoCrop = !!autoRequested;
    workingScore.updatedAt = Date.now();

    const savedScoreId = workingScore.id;
    await dbPut('scores', workingScore);
    markBackupDirty(true);
    await autoSyncDirectoryIfConnected();

    evictScoreFromPageRenderCache(savedScoreId);
    clearPageRenderCache();
    closeCropEditor();
    if (onCropSaved) await onCropSaved();
    const hasCrops = Object.keys(nextManual).length > 0 || !!autoRequested;
    const hasRots = Object.keys(nextRotations).length > 0;
    showToast(hasRots && !hasCrops ? 'Page rotation saved' : hasRots ? 'Crop & rotation saved' : 'Manual crop saved');
  });

  window.addEventListener('resize', () => {
    if (modal.style.display !== 'flex') return;
    clearTimeout(resizeTimer);
    resizeTimer = setTimeout(() => renderEditorPage(currentEditPage), 80);
  });

  return { openCropEditor, closeCropEditor };
}
