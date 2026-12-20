import {
  FULL_PAGE_CROP,
  escapeHtml,
  getActivePageRotation,
  getPageRotation,
  isFullCropRect,
  parseCropRect,
  state,
  triggerBinaryDownload
} from '../state.js';
import { dbGet } from '../db.js';
import { closeAllModals, openConfirmModal, openModal, showToast } from '../ui.js';
import { CIRCLED_STRINGS, getBarreMinLength, toWinAnsiSafe } from './geometry.js';
import { detectPageContentBounds, getPageContextAt, loadPdfDocumentForScore } from '../reader/pdf-cache.js';

function sanitizeExportFilename(rawName, fallback = 'score') {
  let clean = String(rawName || '')
    .replace(/\.pdf$/i, '')
    .replace(/[<>:"/\\|?*\x00-\x1f]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .replace(/[. ]+$/g, '');
  if (!clean) clean = String(fallback || 'score').replace(/\.pdf$/i, '').trim() || 'score';
  return `${clean}.pdf`;
}

function visualNormToPdfCoords(vx, vy, box, rotAngle) {
  let ux, uy;
  if (rotAngle === 90) {
    ux = vy;
    uy = vx;
  } else if (rotAngle === 180) {
    ux = 1 - vx;
    uy = vy;
  } else if (rotAngle === 270) {
    ux = 1 - vy;
    uy = 1 - vx;
  } else {
    ux = vx;
    uy = 1 - vy;
  }
  return {
    x: box.x + ux * box.width,
    y: box.y + uy * box.height
  };
}

function getCenteredTextOrigin(pos, textW, sz, angle) {
  if (angle === 90) {
    return { x: pos.x + sz * 0.34, y: pos.y - textW / 2 };
  }
  if (angle === 180) {
    return { x: pos.x + textW / 2, y: pos.y + sz * 0.34 };
  }
  if (angle === 270) {
    return { x: pos.x - sz * 0.34, y: pos.y + textW / 2 };
  }
  return { x: pos.x - textW / 2, y: pos.y - sz * 0.34 };
}

async function resolveCropForExport(score, realPage) {
  if (!score) return FULL_PAGE_CROP;
  const manual = score.manualCrops ? parseCropRect(score.manualCrops[realPage]) : null;
  if (manual) return manual;
  if (!score.autoCrop) return FULL_PAGE_CROP;

  const cacheKey = `${score.id}_p${realPage}`;
  const cached = state.cropBoxCache.get(cacheKey);
  if (cached) return cached;

  const pdf = await loadPdfDocumentForScore(score);
  const page = await pdf.getPage(realPage);
  const totalRot = ((page.rotate || 0) + getPageRotation(score, realPage)) % 360;
  const baseVp = page.getViewport({ scale: 1, rotation: totalRot });
  const detected = await detectPageContentBounds(page, baseVp);
  state.cropBoxCache.set(cacheKey, detected);
  return detected;
}

function getCurrentSetlistPieceRange() {
  if (!state.activeSetlist || !Array.isArray(state.virtualPages) || !state.virtualPages.length) {
    return { startIdx: 0, endIdx: 0, title: '' };
  }
  const idx = Math.min(Math.max(0, (state.pageNum || 1) - 1), state.virtualPages.length - 1);
  const cur = state.virtualPages[idx];
  let startIdx = idx;
  let endIdx = idx;

  if (cur.itemId !== undefined && cur.itemIndex !== undefined) {
    while (
      startIdx > 0 &&
      state.virtualPages[startIdx - 1]?.itemId === cur.itemId &&
      state.virtualPages[startIdx - 1]?.itemIndex === cur.itemIndex
    ) {
      startIdx--;
    }
    while (
      endIdx < state.virtualPages.length - 1 &&
      state.virtualPages[endIdx + 1]?.itemId === cur.itemId &&
      state.virtualPages[endIdx + 1]?.itemIndex === cur.itemIndex
    ) {
      endIdx++;
    }
  } else {
    while (
      startIdx > 0 &&
      state.virtualPages[startIdx - 1]?.scoreId === cur.scoreId &&
      state.virtualPages[startIdx - 1]?.pieceTitle === cur.pieceTitle
    ) {
      startIdx--;
    }
    while (
      endIdx < state.virtualPages.length - 1 &&
      state.virtualPages[endIdx + 1]?.scoreId === cur.scoreId &&
      state.virtualPages[endIdx + 1]?.pieceTitle === cur.pieceTitle
    ) {
      endIdx++;
    }
  }
  return { startIdx, endIdx, title: cur.pieceTitle || cur.score?.title || 'Piece' };
}

function canSharePdfFile() {
  if (typeof navigator.share !== 'function' || typeof navigator.canShare !== 'function') {
    return false;
  }
  try {
    return navigator.canShare({
      files: [new File([new Uint8Array([0x25, 0x50, 0x44, 0x46])], 'test.pdf', { type: 'application/pdf' })]
    });
  } catch (err) {
    return false;
  }
}

export function initPdfExport({ getCurrentPageContext }) {
  const btnExport = document.getElementById('btn-reader-export-pdf');
  if (!btnExport) return;

  const modalExport = document.getElementById('modal-export-pdf');
  const subtitleEl = document.getElementById('export-modal-subtitle');
  const summaryEl = document.getElementById('export-page-summary');
  const btnPieceScope = document.getElementById('btn-export-scope-piece');
  const rangeWrap = document.getElementById('export-range-wrap');
  const fromInput = document.getElementById('export-from-page');
  const toInput = document.getElementById('export-to-page');
  const pickerHintEl = document.getElementById('export-picker-hint');
  const pickerRangeBadge = document.getElementById('export-picker-range-badge');
  const quickBarEl = document.getElementById('export-quick-bar');
  const thumbGridEl = document.getElementById('export-thumb-grid');
  const zoomOverlay = document.getElementById('export-page-zoom-overlay');
  const optAnnotations = document.getElementById('export-opt-annotations');
  const optJumps = document.getElementById('export-opt-jumps');
  const optCrop = document.getElementById('export-opt-crop');
  const filenameInput = document.getElementById('export-filename-input');
  const btnShare = document.getElementById('btn-export-pdf-share');
  const btnDownload = document.getElementById('btn-export-pdf-download');

  let selectedScope = 'all';
  let activeCtx = null;
  let filenameEditedByUser = false;

  // Visual thumbnail picker state
  let pickerSelectionStep = 'start';
  let pickerRenderToken = 0;
  let pickerObserver = null;
  let pickerRenderQueue = [];
  let pickerQueueRunning = false;
  let pickerLoadedDocKey = null;
  let zoomPreviewPage = 1;

  function getDefaultExportBaseName(ctx) {
    if (!ctx) return 'score';
    if (ctx.isSetlist) {
      if (selectedScope === 'piece') {
        return getCurrentSetlistPieceRange().title || ctx.score?.title || ctx.setlist?.name || 'score';
      }
      if (selectedScope === 'current') {
        return ctx.score?.title || ctx.pieceTitle || ctx.setlist?.name || 'score';
      }
      return ctx.setlist?.name || ctx.score?.title || 'setlist';
    }
    return ctx.score?.title || 'score';
  }

  function cleanupExportThumbPicker(clearGrid = true) {
    pickerRenderToken++;
    pickerRenderQueue = [];
    pickerQueueRunning = false;
    if (pickerObserver) {
      pickerObserver.disconnect();
      pickerObserver = null;
    }
    if (zoomOverlay) zoomOverlay.style.display = 'none';
    const zoomCanvas = document.getElementById('export-zoom-canvas');
    if (zoomCanvas) {
      zoomCanvas.width = 0;
      zoomCanvas.height = 0;
    }
    if (clearGrid) {
      pickerLoadedDocKey = null;
      if (thumbGridEl) {
        thumbGridEl.querySelectorAll('canvas').forEach((cv) => {
          cv.width = 0;
          cv.height = 0;
        });
        thumbGridEl.innerHTML = '';
      }
      if (quickBarEl) {
        quickBarEl.innerHTML = '';
        quickBarEl.style.display = 'none';
      }
    }
  }

  function getValidatedExportRange() {
    const maxP = Math.max(1, state.totalPages || 1);
    const from = Math.min(Math.max(1, parseInt(fromInput?.value, 10) || 1), maxP);
    const to = Math.min(Math.max(from, parseInt(toInput?.value, 10) || from), maxP);
    return { from, to };
  }

  function syncExportThumbHighlights({ scrollToPage = null } = {}) {
    if (!thumbGridEl || selectedScope !== 'range' || !state.totalPages) return;

    const { from, to } = getValidatedExportRange();
    const count = to - from + 1;

    if (pickerRangeBadge) {
      pickerRangeBadge.textContent =
        from === to ? `p. ${from} (1 page)` : `p. ${from}–${to} (${count} pages)`;
    }

    if (pickerHintEl) {
      if (pickerSelectionStep === 'end') {
        pickerHintEl.textContent = `Start: p. ${from} • Tap end page (or tap p. ${from} again for 1 page)`;
      } else {
        pickerHintEl.textContent = `Selected p. ${from}${to > from ? `–${to}` : ''} • Tap any page to start a new selection`;
      }
    }

    thumbGridEl.querySelectorAll('[data-export-picker-page]').forEach((card) => {
      const p = parseInt(card.dataset.exportPickerPage, 10);
      const inRange = p >= from && p <= to;
      const isStart = p === from;
      const isEnd = p === to;
      const roleTag = card.querySelector('[data-export-role-tag]');

      if (inRange) {
        card.style.borderColor = 'var(--text-primary)';
        card.style.borderWidth = '2px';
        card.style.backgroundColor = 'var(--bg-subtle)';
      } else {
        card.style.borderColor = 'var(--border-line)';
        card.style.borderWidth = '1px';
        card.style.backgroundColor = 'var(--bg-surface)';
      }

      if (roleTag) {
        if (isStart && isEnd) {
          roleTag.textContent = '1 PG';
          roleTag.style.display = 'inline-block';
        } else if (isStart) {
          roleTag.textContent = 'FROM';
          roleTag.style.display = 'inline-block';
        } else if (isEnd) {
          roleTag.textContent = 'TO';
          roleTag.style.display = 'inline-block';
        } else {
          roleTag.style.display = 'none';
        }
      }
    });

    if (scrollToPage) {
      const targetCard = thumbGridEl.querySelector(`[data-export-picker-page="${scrollToPage}"]`);
      if (targetCard) {
        targetCard.scrollIntoView({ block: 'nearest', behavior: 'smooth' });
      }
    }
  }

  function handleExportThumbTap(pageNum) {
    const total = Math.max(1, state.totalPages || 1);
    const currentFrom = Math.min(Math.max(1, parseInt(fromInput.value, 10) || 1), total);

    if (pickerSelectionStep === 'start') {
      fromInput.value = pageNum;
      toInput.value = pageNum;
      pickerSelectionStep = 'end';
    } else if (pageNum < currentFrom) {
      fromInput.value = pageNum;
      toInput.value = pageNum;
      pickerSelectionStep = 'end';
    } else {
      fromInput.value = currentFrom;
      toInput.value = pageNum;
      pickerSelectionStep = 'start';
    }

    syncExportModalUI();
    syncExportThumbHighlights();
  }

  async function processExportThumbQueue(token) {
    if (pickerQueueRunning) return;
    pickerQueueRunning = true;

    try {
      while (pickerRenderQueue.length > 0) {
        if (
          token !== pickerRenderToken ||
          !modalExport ||
          modalExport.style.display === 'none' ||
          selectedScope !== 'range'
        ) {
          return;
        }
        const { pageNum, canvas } = pickerRenderQueue.shift();
        if (!canvas || canvas.dataset.rendered === '1') continue;

        try {
          const ctx = getPageContextAt(pageNum);
          if (!ctx || !ctx.score) continue;
          const pdf = await loadPdfDocumentForScore(ctx.score);
          if (token !== pickerRenderToken) return;
          const page = await pdf.getPage(ctx.realPage);
          if (token !== pickerRenderToken) return;

          const totalRot = ((page.rotate || 0) + getActivePageRotation(ctx.score, ctx.realPage)) % 360;
          const baseVp = page.getViewport({ scale: 1, rotation: totalRot });
          const dpr = Math.min(window.devicePixelRatio || 1, 1.5);
          const targetWidth = 140 * dpr;
          const scale = Math.max(0.15, Math.min(1.2, targetWidth / Math.max(1, baseVp.width)));
          const vp = page.getViewport({ scale, rotation: totalRot });

          canvas.width = Math.max(1, Math.floor(vp.width));
          canvas.height = Math.max(1, Math.floor(vp.height));
          const c2d = canvas.getContext('2d', { alpha: false });
          c2d.fillStyle = '#FFFFFF';
          c2d.fillRect(0, 0, canvas.width, canvas.height);

          await page.render({ canvasContext: c2d, viewport: vp }).promise;
          if (token !== pickerRenderToken) return;
          canvas.dataset.rendered = '1';
        } catch (err) {}

        await new Promise((r) => setTimeout(r, 12));
      }
    } finally {
      pickerQueueRunning = false;
    }
  }

  async function openExportZoomPreview(pageNum) {
    const total = Math.max(1, state.totalPages || 1);
    zoomPreviewPage = Math.min(Math.max(1, pageNum), total);
    const ctx = getPageContextAt(zoomPreviewPage);
    if (!ctx || !ctx.score) return;

    const labelEl = document.getElementById('export-zoom-page-label');
    const prevBtn = document.getElementById('btn-export-zoom-prev');
    const nextBtn = document.getElementById('btn-export-zoom-next');
    const canvas = document.getElementById('export-zoom-canvas');
    const wrap = document.getElementById('export-zoom-canvas-wrap');

    zoomOverlay.style.display = 'flex';
    labelEl.textContent = ctx.isSetlist
      ? `Page ${zoomPreviewPage} of ${total} (${ctx.pieceTitle} · p.${ctx.realPage})`
      : `Page ${zoomPreviewPage} of ${total}`;
    prevBtn.disabled = zoomPreviewPage <= 1;
    nextBtn.disabled = zoomPreviewPage >= total;

    try {
      const pdf = await loadPdfDocumentForScore(ctx.score);
      const page = await pdf.getPage(ctx.realPage);
      const totalRot = ((page.rotate || 0) + getActivePageRotation(ctx.score, ctx.realPage)) % 360;
      const baseVp = page.getViewport({ scale: 1, rotation: totalRot });
      const availW = Math.max(240, (wrap.clientWidth || 560) - 24);
      const dpr = Math.min(window.devicePixelRatio || 1, 2);
      const scale = Math.max(0.4, Math.min(2.5, (availW / Math.max(1, baseVp.width)) * dpr));
      const vp = page.getViewport({ scale, rotation: totalRot });

      canvas.width = Math.max(1, Math.floor(vp.width));
      canvas.height = Math.max(1, Math.floor(vp.height));
      canvas.style.width = `${Math.round(vp.width / dpr)}px`;
      canvas.style.height = `${Math.round(vp.height / dpr)}px`;

      const c2d = canvas.getContext('2d', { alpha: false });
      c2d.fillStyle = '#FFFFFF';
      c2d.fillRect(0, 0, canvas.width, canvas.height);
      await page.render({ canvasContext: c2d, viewport: vp }).promise;
      wrap.scrollTop = 0;
    } catch (err) {
      showToast('Unable to preview page');
    }
  }

  function ensureExportThumbGridLoaded(ctx) {
    if (!thumbGridEl || !ctx) return;
    const docKey = ctx.isSetlist
      ? `sl_${ctx.setlist.id}_${state.totalPages}`
      : `sc_${ctx.score.id}_${state.totalPages}`;

    if (pickerLoadedDocKey === docKey && thumbGridEl.childElementCount > 0) {
      syncExportThumbHighlights({ scrollToPage: getValidatedExportRange().from });
      return;
    }

    cleanupExportThumbPicker(true);
    pickerLoadedDocKey = docKey;
    const token = pickerRenderToken;
    const total = Math.max(1, state.totalPages || 1);

    if (quickBarEl) {
      if (ctx.isSetlist && Array.isArray(state.virtualPages) && state.virtualPages.length > 0) {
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

        quickBarEl.style.display = 'flex';
        quickBarEl.innerHTML = groups
          .map(
            (g, i) =>
              `<button type="button" data-exp-piece-from="${g.startVPage}" data-exp-piece-to="${g.endVPage}" class="mono-btn px-2 py-1 rounded-md text-[11px] font-semibold shrink-0">${i + 1}. ${escapeHtml(g.pieceTitle)} (p.${g.startVPage}${g.endVPage > g.startVPage ? `–${g.endVPage}` : ''})</button>`
          )
          .join('');

        quickBarEl.querySelectorAll('[data-exp-piece-from]').forEach((btn) => {
          btn.addEventListener('click', () => {
            const f = parseInt(btn.dataset.expPieceFrom, 10);
            const t = parseInt(btn.dataset.expPieceTo, 10);
            fromInput.value = f;
            toInput.value = t;
            pickerSelectionStep = 'start';
            syncExportModalUI();
            syncExportThumbHighlights({ scrollToPage: f });
          });
        });
      } else {
        const bookmarks = Array.isArray(ctx.score?.bookmarks)
          ? [...ctx.score.bookmarks].filter((p) => p >= 1 && p <= total).sort((a, b) => a - b)
          : [];
        if (bookmarks.length > 0) {
          quickBarEl.style.display = 'flex';
          quickBarEl.innerHTML = bookmarks
            .map((p) => {
              const lbl =
                ctx.score.bookmarkLabels && ctx.score.bookmarkLabels[p]
                  ? ` · ${escapeHtml(ctx.score.bookmarkLabels[p])}`
                  : '';
              return `<button type="button" data-exp-bm-jump="${p}" class="mono-btn px-2 py-1 rounded-md text-[11px] font-semibold shrink-0">&#9733; p. ${p}${lbl}</button>`;
            })
            .join('');

          quickBarEl.querySelectorAll('[data-exp-bm-jump]').forEach((btn) => {
            btn.addEventListener('click', () => {
              const targetP = parseInt(btn.dataset.expBmJump, 10);
              fromInput.value = targetP;
              toInput.value = targetP;
              pickerSelectionStep = 'end';
              syncExportModalUI();
              syncExportThumbHighlights({ scrollToPage: targetP });
            });
          });
        } else {
          quickBarEl.innerHTML = '';
          quickBarEl.style.display = 'none';
        }
      }
    }

    const bookmarkSet = new Set(!ctx.isSetlist ? ctx.score?.bookmarks || [] : []);
    const cardsHtml = [];
    for (let p = 1; p <= total; p++) {
      const vpCtx = getPageContextAt(p);
      const starBadge = bookmarkSet.has(p) ? `<span class="text-[10px] font-bold">&#9733;</span>` : '';
      const subLabel =
        ctx.isSetlist && vpCtx
          ? `<div class="w-full text-[9px] truncate px-0.5 leading-tight" style="color: var(--text-muted)">${escapeHtml(vpCtx.pieceTitle)}</div>`
          : '';
      cardsHtml.push(`
        <div data-export-picker-page="${p}" class="relative rounded-lg border p-1.5 cursor-pointer select-none flex flex-col items-center gap-1 transition-colors" style="border-color: var(--border-line); background-color: var(--bg-surface);">
          <button type="button" data-export-zoom-page="${p}" title="Inspect page ${p}" class="absolute top-1 right-1 z-10 w-6 h-6 rounded-md border flex items-center justify-center text-[11px] mono-surface shadow-sm">
            <svg class="w-3.5 h-3.5" fill="none" stroke="currentColor" stroke-width="2" viewBox="0 0 24 24"><path stroke-linecap="round" stroke-linejoin="round" d="M21 21l-4.35-4.35m1.85-5.15a7 7 0 11-14 0 7 7 0 0114 0z" /></svg>
          </button>
          <div class="w-full aspect-[3/4] rounded overflow-hidden border flex items-center justify-center bg-white" style="border-color: var(--border-line);">
            <canvas data-export-thumb-canvas="${p}" class="w-full h-full object-contain"></canvas>
          </div>
          ${subLabel}
          <div class="w-full flex items-center justify-between gap-1 px-0.5">
            <span class="text-[11px] font-bold whitespace-nowrap shrink-0">p. ${p} ${starBadge}</span>
            <span data-export-role-tag style="display: none;" class="text-[9px] font-bold px-1.5 py-0.5 rounded mono-btn-solid whitespace-nowrap shrink-0">FROM</span>
          </div>
        </div>
      `);
    }
    thumbGridEl.innerHTML = cardsHtml.join('');

    thumbGridEl.querySelectorAll('[data-export-picker-page]').forEach((card) => {
      const p = parseInt(card.dataset.exportPickerPage, 10);
      card.addEventListener('click', () => handleExportThumbTap(p));
    });
    thumbGridEl.querySelectorAll('[data-export-zoom-page]').forEach((btn) => {
      btn.addEventListener('click', (e) => {
        e.stopPropagation();
        openExportZoomPreview(parseInt(btn.dataset.exportZoomPage, 10));
      });
    });

    pickerObserver = new IntersectionObserver(
      (entries) => {
        let added = false;
        for (const entry of entries) {
          if (!entry.isIntersecting) continue;
          const card = entry.target;
          const p = parseInt(card.dataset.exportPickerPage, 10);
          const canvas = card.querySelector('canvas');
          if (canvas && canvas.dataset.rendered !== '1' && !canvas.dataset.queued) {
            canvas.dataset.queued = '1';
            pickerRenderQueue.push({ pageNum: p, canvas });
            added = true;
          }
          pickerObserver.unobserve(card);
        }
        if (added) processExportThumbQueue(token);
      },
      { root: thumbGridEl, rootMargin: '140px' }
    );

    thumbGridEl.querySelectorAll('[data-export-picker-page]').forEach((card) => pickerObserver.observe(card));
    syncExportThumbHighlights({ scrollToPage: getValidatedExportRange().from });
  }

  function syncExportModalUI() {
    if (!activeCtx) return;
    const total = Math.max(1, state.totalPages || 1);
    const isRange = selectedScope === 'range';

    if (modalExport) {
      modalExport.classList.toggle('max-w-2xl', isRange);
      modalExport.classList.toggle('max-w-md', !isRange);
    }

    document.querySelectorAll('.export-scope-btn').forEach((btn) => {
      const active = btn.dataset.exportScope === selectedScope;
      btn.classList.toggle('mono-btn-solid', active);
      btn.classList.toggle('mono-btn', !active);
    });

    if (rangeWrap) {
      rangeWrap.style.display = isRange ? 'block' : 'none';
    }

    if (!filenameEditedByUser && filenameInput) {
      filenameInput.value = getDefaultExportBaseName(activeCtx);
    }

    if (summaryEl) {
      if (selectedScope === 'all') {
        summaryEl.textContent = `${total} ${total === 1 ? 'page' : 'pages'}`;
      } else if (selectedScope === 'current') {
        summaryEl.textContent = `Page ${state.pageNum}`;
      } else if (selectedScope === 'piece' && activeCtx.isSetlist) {
        const { startIdx, endIdx, title } = getCurrentSetlistPieceRange();
        const cnt = endIdx - startIdx + 1;
        summaryEl.textContent = `${title} (${cnt} ${cnt === 1 ? 'page' : 'pages'})`;
      } else if (isRange) {
        const { from, to } = getValidatedExportRange();
        const cnt = to - from + 1;
        summaryEl.textContent = `pp. ${from}–${to} (${cnt} ${cnt === 1 ? 'page' : 'pages'})`;
      }
    }

    if (isRange) {
      ensureExportThumbGridLoaded(activeCtx);
    }
  }

  function buildExportPlan(ctx) {
    const total = Math.max(1, state.totalPages || 1);
    if (selectedScope === 'current') {
      return [{ score: ctx.score, realPage: ctx.realPage }];
    }
    if (selectedScope === 'piece' && ctx.isSetlist) {
      const { startIdx, endIdx } = getCurrentSetlistPieceRange();
      return state.virtualPages
        .slice(startIdx, endIdx + 1)
        .map((vp) => ({ score: vp.score, realPage: vp.realPage }));
    }
    if (selectedScope === 'range') {
      const { from, to } = getValidatedExportRange();
      if (ctx.isSetlist) {
        return state.virtualPages
          .slice(from - 1, to)
          .map((vp) => ({ score: vp.score, realPage: vp.realPage }));
      }
      return Array.from({ length: to - from + 1 }, (_, i) => ({
        score: ctx.score,
        realPage: from + i
      }));
    }
    return ctx.isSetlist
      ? state.virtualPages.map((vp) => ({ score: vp.score, realPage: vp.realPage }))
      : Array.from({ length: total }, (_, i) => ({ score: ctx.score, realPage: i + 1 }));
  }

  async function generateExportedPdf(mode) {
    const ctx = getCurrentPageContext ? getCurrentPageContext('left') : null;
    if (!ctx) return;
    if (!window.PDFLib) {
      showToast('PDF export library unavailable offline');
      return;
    }

    const includeAnnotations = !!(optAnnotations && optAnnotations.checked);
    const includeJumps = !!(optJumps && optJumps.checked);
    const applyCrop = !!(optCrop && optCrop.checked);
    const pagesPlan = buildExportPlan(ctx);

    if (!pagesPlan.length) {
      showToast('No pages selected to export');
      return;
    }

    const fallbackName = getDefaultExportBaseName(ctx);
    const fileName = sanitizeExportFilename(filenameInput?.value, fallbackName);

    cleanupExportThumbPicker(true);
    closeAllModals();
    showToast('Generating PDF...');

    try {
      const { PDFDocument, StandardFonts, degrees, rgb } = window.PDFLib;
      const outDoc = await PDFDocument.create();

      const uniqueScores = [];
      const seenScoreIds = new Set();
      for (const e of pagesPlan) {
        if (!seenScoreIds.has(e.score.id)) {
          seenScoreIds.add(e.score.id);
          uniqueScores.push(e.score);
        }
      }

      const uniqueAnnKeys =
        includeAnnotations || includeJumps
          ? Array.from(new Set(pagesPlan.map((e) => `${e.score.id}_p${e.realPage}`)))
          : [];

      const [stampFont, noteFont, annRecords, srcDocs] = await Promise.all([
        outDoc.embedFont(StandardFonts.TimesRomanBold),
        outDoc.embedFont(StandardFonts.HelveticaBold),
        Promise.all(uniqueAnnKeys.map((k) => dbGet('annotations', k))),
        Promise.all(uniqueScores.map((sc) => PDFDocument.load(sc.data.slice(0), { ignoreEncryption: true })))
      ]);

      const loadedSrcDocs = new Map();
      uniqueScores.forEach((sc, i) => loadedSrcDocs.set(sc.id, srcDocs[i]));

      const annMap = new Map();
      uniqueAnnKeys.forEach((k, i) => {
        if (annRecords[i] && Array.isArray(annRecords[i].strokes) && annRecords[i].strokes.length) {
          annMap.set(k, annRecords[i].strokes);
        }
      });

      for (const entry of pagesPlan) {
        const srcDoc = loadedSrcDocs.get(entry.score.id);
        const [copiedPage] = await outDoc.copyPages(srcDoc, [entry.realPage - 1]);
        outDoc.addPage(copiedPage);

        const mediaBox = copiedPage.getMediaBox();
        const rawCropBox = copiedPage.getCropBox();
        const baseBox =
          rawCropBox && rawCropBox.width > 0 && rawCropBox.height > 0 ? rawCropBox : mediaBox;
        const origAngle =
          (((copiedPage.getRotation() && copiedPage.getRotation().angle) || 0) % 360 + 360) % 360;
        const extraRot = applyCrop ? getPageRotation(entry.score, entry.realPage) : 0;
        const angle = (origAngle + extraRot) % 360;
        if (extraRot !== 0) {
          copiedPage.setRotation(degrees(angle));
        }
        const visW = angle === 90 || angle === 270 ? baseBox.height : baseBox.width;
        const visH = angle === 90 || angle === 270 ? baseBox.width : baseBox.height;
        const scale = visW / 800;

        if (applyCrop) {
          const crop = await resolveCropForExport(entry.score, entry.realPage);
          if (!isFullCropRect(crop)) {
            const pTL = visualNormToPdfCoords(crop.left, crop.top, baseBox, angle);
            const pBR = visualNormToPdfCoords(crop.right, crop.bottom, baseBox, angle);
            const cropX = Math.min(pTL.x, pBR.x);
            const cropY = Math.min(pTL.y, pBR.y);
            const cropW = Math.abs(pBR.x - pTL.x);
            const cropH = Math.abs(pBR.y - pTL.y);
            if (cropW > 20 && cropH > 20) {
              copiedPage.setCropBox(cropX, cropY, cropW, cropH);
              copiedPage.setMediaBox(cropX, cropY, cropW, cropH);
            }
          }
        }

        if (!includeAnnotations && !includeJumps) continue;

        const strokes = annMap.get(`${entry.score.id}_p${entry.realPage}`);
        if (!strokes || !strokes.length) continue;

        for (const item of strokes) {
          if (item.type === 'jump' && !includeJumps) continue;
          if (item.type !== 'jump' && !includeAnnotations) continue;

          const hex = (item.color || '#0A0A0A').replace('#', '');
          const col = rgb(
            parseInt(hex.substring(0, 2), 16) / 255 || 0,
            parseInt(hex.substring(2, 4), 16) / 255 || 0,
            parseInt(hex.substring(4, 6), 16) / 255 || 0
          );

          if (item.type === 'stamp') {
            const sz = (item.fontSize || 16) * scale;
            const pos = visualNormToPdfCoords(item.x, item.y, baseBox, angle);
            const stringDigit = CIRCLED_STRINGS[item.text];

            if (stringDigit) {
              const r = sz * 0.52;
              copiedPage.drawCircle({
                x: pos.x,
                y: pos.y,
                size: r,
                borderColor: col,
                borderWidth: Math.max(0.8, sz * 0.08)
              });
              const innerSz = sz * 0.72;
              const textW = stampFont.widthOfTextAtSize(stringDigit, innerSz);
              const origin = getCenteredTextOrigin(pos, textW, innerSz, angle);
              copiedPage.drawText(stringDigit, {
                x: origin.x,
                y: origin.y,
                size: innerSz,
                font: stampFont,
                color: col,
                ...(angle ? { rotate: degrees(angle) } : {})
              });
            } else {
              const safeTxt = toWinAnsiSafe(item.text);
              if (!safeTxt) continue;
              const textW = stampFont.widthOfTextAtSize(safeTxt, sz);
              const origin = getCenteredTextOrigin(pos, textW, sz, angle);
              copiedPage.drawText(safeTxt, {
                x: origin.x,
                y: origin.y,
                size: sz,
                font: stampFont,
                color: col,
                ...(angle ? { rotate: degrees(angle) } : {})
              });
            }
          } else if (item.type === 'barre') {
            const sz = (item.fontSize || 16) * scale;
            const safeTxt = toWinAnsiSafe(item.text || 'CI');
            if (!safeTxt) continue;
            const pos = visualNormToPdfCoords(item.x, item.y, baseBox, angle);
            const textW = stampFont.widthOfTextAtSize(safeTxt, sz);
            const origin = getCenteredTextOrigin(pos, textW, sz, angle);

            copiedPage.drawText(safeTxt, {
              x: origin.x,
              y: origin.y,
              size: sz,
              font: stampFont,
              color: col,
              ...(angle ? { rotate: degrees(angle) } : {})
            });

            if (item.hasLine) {
              const lineStartVisX = item.x + (textW / 2 + 4 * scale) / visW;
              const minLen = getBarreMinLength(item);
              const span = Math.max(minLen, item.length || 0.12);
              const endVisX = Math.max(
                lineStartVisX + (6 * scale) / visW,
                Math.min(0.99, item.x + span)
              );
              const lineVisY = item.y - (sz * 0.15) / visH;
              const hookBottomVisY = lineVisY + Math.max(4 * scale, sz * 0.52) / visH;
              const thickness = Math.max(1.0, (item.size || 2) * 0.85 * scale);

              const p1 = visualNormToPdfCoords(lineStartVisX, lineVisY, baseBox, angle);
              const p2 = visualNormToPdfCoords(endVisX, lineVisY, baseBox, angle);
              const p3 = visualNormToPdfCoords(endVisX, hookBottomVisY, baseBox, angle);

              copiedPage.drawLine({ start: p1, end: p2, thickness, color: col });
              copiedPage.drawLine({ start: p2, end: p3, thickness, color: col });
            }
          } else if (item.type === 'text') {
            const sz = (item.fontSize || 15) * scale;
            const safeTxt = toWinAnsiSafe(item.text);
            if (!safeTxt) continue;
            const textW = noteFont.widthOfTextAtSize(safeTxt, sz);
            const padX = 5 * scale;
            const padY = 3.5 * scale;
            const boxW = textW + padX * 2;
            const boxH = sz + padY * 2;
            const pos = visualNormToPdfCoords(item.x, item.y, baseBox, angle);
            const rectW = angle === 90 || angle === 270 ? boxH : boxW;
            const rectH = angle === 90 || angle === 270 ? boxW : boxH;
            const origin = getCenteredTextOrigin(pos, textW, sz, angle);
            copiedPage.drawRectangle({
              x: pos.x - rectW / 2,
              y: pos.y - rectH / 2,
              width: rectW,
              height: rectH,
              color: rgb(1, 1, 1),
              opacity: 0.86
            });
            copiedPage.drawText(safeTxt, {
              x: origin.x,
              y: origin.y,
              size: sz,
              font: noteFont,
              color: col,
              ...(angle ? { rotate: degrees(angle) } : {})
            });
          } else if (item.type === 'jump') {
            const lbl = String(item.text || '').trim();
            const pg = item.targetPage || 1;
            const badgeTxt = toWinAnsiSafe(lbl ? `${lbl} (p.${pg})` : `Jump p.${pg}`);
            if (!badgeTxt) continue;
            const fontSize = Math.max(8 * scale, 10 * scale);
            const textW = noteFont.widthOfTextAtSize(badgeTxt, fontSize);
            const padX = 7 * scale;
            const boxW = Math.max(36 * scale, textW + padX * 2);
            const boxH = fontSize + 7 * scale;
            const pos = visualNormToPdfCoords(item.x, item.y, baseBox, angle);
            const rectW = angle === 90 || angle === 270 ? boxH : boxW;
            const rectH = angle === 90 || angle === 270 ? boxW : boxH;
            const origin = getCenteredTextOrigin(pos, textW, fontSize, angle);

            copiedPage.drawRectangle({
              x: pos.x - rectW / 2,
              y: pos.y - rectH / 2,
              width: rectW,
              height: rectH,
              color: rgb(1, 1, 1),
              borderColor: col,
              borderWidth: Math.max(0.8, 1.3 * scale)
            });
            copiedPage.drawText(badgeTxt, {
              x: origin.x,
              y: origin.y,
              size: fontSize,
              font: noteFont,
              color: col,
              ...(angle ? { rotate: degrees(angle) } : {})
            });
          } else {
            const pts = item.points || [];
            const thickness = (item.size || 2) * scale;
            const opacity = item.type === 'highlighter' ? 0.28 : 1.0;
            for (let i = 1; i < pts.length; i++) {
              const pStart = visualNormToPdfCoords(pts[i - 1].x, pts[i - 1].y, baseBox, angle);
              const pEnd = visualNormToPdfCoords(pts[i].x, pts[i].y, baseBox, angle);
              copiedPage.drawLine({
                start: pStart,
                end: pEnd,
                thickness,
                color: col,
                opacity
              });
            }
          }
        }
      }

      const pdfBytes = await outDoc.save();
      const pdfBlob = new Blob([pdfBytes], { type: 'application/pdf' });

      if (mode === 'share' && canSharePdfFile()) {
        const pdfFile = new File([pdfBytes], fileName, {
          type: 'application/pdf',
          lastModified: Date.now()
        });
        try {
          await navigator.share({ files: [pdfFile] });
          return;
        } catch (shareErr) {
          if (shareErr && shareErr.name === 'AbortError') return;
          if (shareErr && shareErr.name === 'NotAllowedError') {
            openConfirmModal(
              'PDF Ready',
              `"${fileName}" is ready to share, email or print.`,
              async () => {
                try {
                  await navigator.share({ files: [pdfFile] });
                } catch (err) {
                  if (err && err.name === 'AbortError') return;
                  triggerBinaryDownload(pdfBlob, fileName);
                }
              },
              'Share / Print'
            );
            return;
          }
          throw shareErr;
        }
      }

      triggerBinaryDownload(pdfBlob, fileName);
      showToast(`Exported "${fileName}"`);
    } catch (err) {
      if (err && err.name === 'AbortError') return;
      console.error('PDF export error:', err);
      showToast('Error creating PDF');
    }
  }

  filenameInput?.addEventListener('input', () => {
    filenameEditedByUser = true;
  });
  filenameInput?.addEventListener('keydown', (e) => {
    e.stopPropagation();
  });

  document.querySelectorAll('.export-scope-btn').forEach((btn) => {
    btn.addEventListener('click', () => {
      selectedScope = btn.dataset.exportScope || 'all';
      if (selectedScope !== 'range' && zoomOverlay) {
        zoomOverlay.style.display = 'none';
      }
      syncExportModalUI();
    });
  });

  fromInput?.addEventListener('input', () => {
    const val = parseInt(fromInput.value, 10);
    if (!val) return;
    pickerSelectionStep = 'end';
    syncExportModalUI();
    syncExportThumbHighlights({ scrollToPage: val });
  });

  toInput?.addEventListener('input', () => {
    const val = parseInt(toInput.value, 10);
    if (!val) return;
    pickerSelectionStep = 'start';
    syncExportModalUI();
    syncExportThumbHighlights({ scrollToPage: val });
  });

  document.getElementById('btn-export-zoom-prev')?.addEventListener('click', () => {
    if (zoomPreviewPage > 1) openExportZoomPreview(zoomPreviewPage - 1);
  });
  document.getElementById('btn-export-zoom-next')?.addEventListener('click', () => {
    if (zoomPreviewPage < (state.totalPages || 1)) openExportZoomPreview(zoomPreviewPage + 1);
  });
  document.getElementById('btn-export-zoom-set-from')?.addEventListener('click', () => {
    fromInput.value = zoomPreviewPage;
    if ((parseInt(toInput.value, 10) || 1) < zoomPreviewPage) {
      toInput.value = zoomPreviewPage;
    }
    pickerSelectionStep = 'end';
    zoomOverlay.style.display = 'none';
    syncExportModalUI();
    syncExportThumbHighlights({ scrollToPage: zoomPreviewPage });
  });
  document.getElementById('btn-export-zoom-set-to')?.addEventListener('click', () => {
    if ((parseInt(fromInput.value, 10) || 1) > zoomPreviewPage) {
      fromInput.value = zoomPreviewPage;
    }
    toInput.value = zoomPreviewPage;
    pickerSelectionStep = 'start';
    zoomOverlay.style.display = 'none';
    syncExportModalUI();
    syncExportThumbHighlights({ scrollToPage: zoomPreviewPage });
  });
  document.getElementById('btn-export-zoom-close')?.addEventListener('click', () => {
    zoomOverlay.style.display = 'none';
  });

  document.getElementById('modal-backdrop')?.addEventListener('click', () => {
    cleanupExportThumbPicker(true);
  });
  modalExport?.querySelectorAll('.close-modals').forEach((btn) => {
    btn.addEventListener('click', () => {
      cleanupExportThumbPicker(true);
    });
  });

  btnDownload?.addEventListener('click', () => generateExportedPdf('download'));
  btnShare?.addEventListener('click', () => generateExportedPdf('share'));

  btnExport.addEventListener('click', () => {
    const ctx = getCurrentPageContext ? getCurrentPageContext('left') : null;
    if (!ctx) return;
    activeCtx = ctx;
    cleanupExportThumbPicker(true);

    const total = Math.max(1, state.totalPages || 1);
    selectedScope = 'all';
    pickerSelectionStep = 'start';
    filenameEditedByUser = false;

    if (subtitleEl) {
      subtitleEl.textContent = ctx.isSetlist ? `${ctx.setlist.name} (${total} pages)` : ctx.score.title;
    }
    if (btnPieceScope) {
      btnPieceScope.style.display = ctx.isSetlist ? 'inline-flex' : 'none';
    }
    if (fromInput && toInput) {
      fromInput.min = 1;
      fromInput.max = total;
      toInput.min = 1;
      toInput.max = total;
      fromInput.value = String(state.pageNum || 1);
      toInput.value = String(total);
    }
    if (optAnnotations) optAnnotations.checked = true;
    if (optJumps) optJumps.checked = false;
    if (optCrop) {
      const hasCropActive = ctx.score
        ? ctx.score.cropActive !== undefined
          ? !!ctx.score.cropActive
          : !!ctx.score.autoCrop
        : false;
      optCrop.checked = hasCropActive;
    }
    if (btnShare) {
      btnShare.style.display = canSharePdfFile() ? 'inline-flex' : 'none';
    }

    syncExportModalUI();
    openModal('modal-export-pdf');
  });
}
