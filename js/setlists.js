import { state, escapeHtml, getActivePageRotation } from './state.js';
import { dbPut } from './db.js';
import { markBackupDirty, openModal, closeAllModals, openConfirmModal, showToast } from './ui.js';
import { autoSyncDirectoryIfConnected } from './backup.js';
import {
  abortReaderDocumentOpen,
  beginReaderDocumentOpen,
  isReaderOpenTokenCurrent,
  loadPdfDocumentForScore,
  renderCurrentPage
} from './reader.js';

let editingSetlistId = null;
let editingSetlistItems = [];
let editingItemIndex = -1;
let refreshLibraryDataFn = null;
let renderLibraryUIFn = null;
let setMobileSidebarOpenFn = null;

// Visual page picker state
let pickerScore = null;
let pickerPdf = null;
let pickerTotalPages = 0;
let pickerSelectionStep = 'start'; // 'start' | 'end'
let pickerRenderToken = 0;
let pickerObserver = null;
let pickerRenderQueue = [];
let pickerQueueRunning = false;
let zoomPreviewPage = 1;
let pendingBatchItems = [];
let activeSlDrag = null;

export function countSetlistVirtualPages(setlist) {
  let total = 0;
  for (const it of setlist.items || []) {
    if (!state.scores.some((s) => s.id === it.scoreId)) continue;
    const from = Math.max(1, parseInt(it.fromPage, 10) || 1);
    const to = Math.max(from, parseInt(it.toPage, 10) || from);
    total += to - from + 1;
  }
  return total;
}

export async function buildSetlistVirtualPages(setlist) {
  const virtualPages = [];
  const items = setlist.items || [];
  for (let idx = 0; idx < items.length; idx++) {
    const it = items[idx];
    const score = state.scores.find((s) => s.id === it.scoreId);
    if (!score) continue;
    const pdf = await loadPdfDocumentForScore(score);
    const from = Math.min(Math.max(1, parseInt(it.fromPage, 10) || 1), pdf.numPages);
    const to = Math.min(Math.max(from, parseInt(it.toPage, 10) || from), pdf.numPages);
    for (let p = from; p <= to; p++) {
      virtualPages.push({
        scoreId: score.id,
        score,
        realPage: p,
        pieceTitle: it.pieceTitle || score.title,
        itemId: it.id || `item_${idx}`,
        itemIndex: idx
      });
    }
  }
  return virtualPages;
}

function makeDuplicateSetlistName(baseName) {
  const cleanBase = String(baseName || 'Setlist').trim() || 'Setlist';
  const existing = new Set(state.setlists.map((s) => String(s.name || '').toLowerCase()));
  const firstTry = `${cleanBase} (Copy)`;
  if (!existing.has(firstTry.toLowerCase())) return firstTry;
  let n = 2;
  while (existing.has(`${cleanBase} (Copy ${n})`.toLowerCase())) n++;
  return `${cleanBase} (Copy ${n})`;
}

async function duplicateSetlist(sl, openDetail = false) {
  if (!sl) return;
  const now = Date.now();
  const clonedItems = (sl.items || []).map((it, idx) => ({
    id: `item_${now}_${idx}_${Math.random().toString(36).slice(2, 6)}`,
    scoreId: it.scoreId,
    fromPage: it.fromPage || 1,
    toPage: it.toPage || it.fromPage || 1,
    pieceTitle: it.pieceTitle || ''
  }));
  const copyObj = {
    id: `setlist_${now}_${Math.random().toString(36).slice(2, 6)}`,
    name: makeDuplicateSetlistName(sl.name),
    items: clonedItems,
    updatedAt: now
  };
  await dbPut('setlists', copyObj);
  markBackupDirty(true);
  await autoSyncDirectoryIfConnected();
  if (openDetail) state.activeFilter = `setlist:${copyObj.id}`;
  if (refreshLibraryDataFn) await refreshLibraryDataFn();
  showToast(`Duplicated "${copyObj.name}"`);
}

function syncItemFormHeaderUI() {
  const heading = document.getElementById('sl-form-heading');
  const addBtn = document.getElementById('btn-sl-add-item');
  const cancelBtn = document.getElementById('btn-sl-cancel-edit-item');
  if (editingItemIndex >= 0 && editingSetlistItems[editingItemIndex]) {
    if (heading) heading.textContent = `Edit Piece #${editingItemIndex + 1}`;
    if (addBtn) addBtn.textContent = 'Save Piece';
    if (cancelBtn) cancelBtn.style.display = 'inline-flex';
  } else {
    editingItemIndex = -1;
    if (heading) heading.textContent = 'Add Score or Page Range';
    if (addBtn) addBtn.textContent = '+ Add Pages';
    if (cancelBtn) cancelBtn.style.display = 'none';
  }
}

function resetItemEditorMode() {
  editingItemIndex = -1;
  syncItemFormHeaderUI();
}

function cleanupVisualPicker() {
  pickerRenderToken++;
  pickerRenderQueue = [];
  pickerQueueRunning = false;
  if (pickerObserver) {
    pickerObserver.disconnect();
    pickerObserver = null;
  }
  const zoomOverlay = document.getElementById('sl-page-zoom-overlay');
  if (zoomOverlay) zoomOverlay.style.display = 'none';
  const zoomCanvas = document.getElementById('sl-zoom-canvas');
  if (zoomCanvas) {
    zoomCanvas.width = 0;
    zoomCanvas.height = 0;
  }
}

function hideVisualPicker() {
  cleanupVisualPicker();
  pickerScore = null;
  pickerPdf = null;
  pickerTotalPages = 0;
  const wrap = document.getElementById('sl-visual-picker-wrap');
  const grid = document.getElementById('sl-thumb-grid');
  const bmBar = document.getElementById('sl-bookmarks-bar');
  if (wrap) wrap.style.display = 'none';
  if (grid) {
    grid.querySelectorAll('canvas').forEach((cv) => {
      cv.width = 0;
      cv.height = 0;
    });
    grid.innerHTML = '';
  }
  if (bmBar) {
    bmBar.innerHTML = '';
    bmBar.style.display = 'none';
  }
}

function getValidatedPickerRange() {
  const maxP = Math.max(1, pickerTotalPages || 9999);
  const fromEl = document.getElementById('sl-add-from-page');
  const toEl = document.getElementById('sl-add-to-page');
  const from = Math.min(Math.max(1, parseInt(fromEl.value, 10) || 1), maxP);
  const to = Math.min(Math.max(from, parseInt(toEl.value, 10) || from), maxP);
  return { from, to };
}

function syncVisualPickerHighlights({ scrollToPage = null } = {}) {
  const wrap = document.getElementById('sl-visual-picker-wrap');
  if (!wrap || wrap.style.display === 'none' || !pickerTotalPages) return;

  const { from, to } = getValidatedPickerRange();
  const rangeBadge = document.getElementById('sl-picker-range-badge');
  const hintEl = document.getElementById('sl-picker-hint');

  if (rangeBadge) {
    const count = to - from + 1;
    rangeBadge.textContent =
      from === to ? `p. ${from} (1 page)` : `p. ${from}–${to} (${count} pages)`;
  }

  if (hintEl) {
    if (pickerSelectionStep === 'end') {
      hintEl.textContent = `Start: p. ${from} • Tap end page (or tap p. ${from} again for 1 page)`;
    } else {
      hintEl.textContent = `Selected p. ${from}${to > from ? `–${to}` : ''} • Tap any page to start a new selection`;
    }
  }

  const grid = document.getElementById('sl-thumb-grid');
  if (!grid) return;

  grid.querySelectorAll('[data-picker-page]').forEach((card) => {
    const p = parseInt(card.dataset.pickerPage, 10);
    const inRange = p >= from && p <= to;
    const isStart = p === from;
    const isEnd = p === to;
    const roleTag = card.querySelector('[data-role-tag]');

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
    const targetCard = grid.querySelector(`[data-picker-page="${scrollToPage}"]`);
    if (targetCard) {
      targetCard.scrollIntoView({ block: 'nearest', behavior: 'smooth' });
    }
  }
}

function applyBookmarkTitleIfPresent(pageNum) {
  if (!pickerScore || !pickerScore.bookmarkLabels) return;
  const label = pickerScore.bookmarkLabels[pageNum];
  if (label && String(label).trim()) {
    document.getElementById('sl-add-piece-title').value = String(label).trim();
  }
}

function handleThumbnailTap(pageNum) {
  if (!pickerTotalPages) return;
  const fromEl = document.getElementById('sl-add-from-page');
  const toEl = document.getElementById('sl-add-to-page');
  const currentFrom = Math.min(Math.max(1, parseInt(fromEl.value, 10) || 1), pickerTotalPages);

  if (pickerSelectionStep === 'start') {
    fromEl.value = pageNum;
    toEl.value = pageNum;
    pickerSelectionStep = 'end';
    if (editingItemIndex < 0) applyBookmarkTitleIfPresent(pageNum);
  } else if (pageNum < currentFrom) {
    fromEl.value = pageNum;
    toEl.value = pageNum;
    pickerSelectionStep = 'end';
    if (editingItemIndex < 0) applyBookmarkTitleIfPresent(pageNum);
  } else {
    fromEl.value = currentFrom;
    toEl.value = pageNum;
    pickerSelectionStep = 'start';
  }

  syncVisualPickerHighlights();
}

async function processThumbnailRenderQueue(token) {
  if (pickerQueueRunning) return;
  pickerQueueRunning = true;

  try {
    while (pickerRenderQueue.length > 0) {
      if (token !== pickerRenderToken || !pickerPdf) return;
      const { pageNum, canvas } = pickerRenderQueue.shift();
      if (!canvas || canvas.dataset.rendered === '1') continue;

      try {
        const page = await pickerPdf.getPage(pageNum);
        if (token !== pickerRenderToken) return;

        const totalRot = ((page.rotate || 0) + getActivePageRotation(pickerScore, pageNum)) % 360;
        const baseVp = page.getViewport({ scale: 1, rotation: totalRot });
        const dpr = Math.min(window.devicePixelRatio || 1, 1.5);
        const targetWidth = 140 * dpr;
        const scale = Math.max(0.15, Math.min(1.2, targetWidth / Math.max(1, baseVp.width)));
        const vp = page.getViewport({ scale, rotation: totalRot });

        canvas.width = Math.max(1, Math.floor(vp.width));
        canvas.height = Math.max(1, Math.floor(vp.height));
        const ctx = canvas.getContext('2d', { alpha: false });
        ctx.fillStyle = '#FFFFFF';
        ctx.fillRect(0, 0, canvas.width, canvas.height);

        await page.render({ canvasContext: ctx, viewport: vp }).promise;
        if (token !== pickerRenderToken) return;
        canvas.dataset.rendered = '1';
      } catch (err) {}

      await new Promise((r) => setTimeout(r, 12));
    }
  } finally {
    pickerQueueRunning = false;
  }
}

async function openZoomPreview(pageNum) {
  if (!pickerPdf || !pickerTotalPages) return;
  zoomPreviewPage = Math.min(Math.max(1, pageNum), pickerTotalPages);

  const overlay = document.getElementById('sl-page-zoom-overlay');
  const labelEl = document.getElementById('sl-zoom-page-label');
  const prevBtn = document.getElementById('btn-sl-zoom-prev');
  const nextBtn = document.getElementById('btn-sl-zoom-next');
  const canvas = document.getElementById('sl-zoom-canvas');
  const wrap = document.getElementById('sl-zoom-canvas-wrap');

  overlay.style.display = 'flex';
  labelEl.textContent = `Page ${zoomPreviewPage} of ${pickerTotalPages}`;
  prevBtn.disabled = zoomPreviewPage <= 1;
  nextBtn.disabled = zoomPreviewPage >= pickerTotalPages;

  try {
    const page = await pickerPdf.getPage(zoomPreviewPage);
    const totalRot = ((page.rotate || 0) + getActivePageRotation(pickerScore, zoomPreviewPage)) % 360;
    const baseVp = page.getViewport({ scale: 1, rotation: totalRot });
    const availW = Math.max(240, (wrap.clientWidth || 560) - 24);
    const dpr = Math.min(window.devicePixelRatio || 1, 2);
    const scale = Math.max(0.4, Math.min(2.5, (availW / Math.max(1, baseVp.width)) * dpr));
    const vp = page.getViewport({ scale, rotation: totalRot });

    canvas.width = Math.max(1, Math.floor(vp.width));
    canvas.height = Math.max(1, Math.floor(vp.height));
    canvas.style.width = `${Math.round(vp.width / dpr)}px`;
    canvas.style.height = `${Math.round(vp.height / dpr)}px`;

    const ctx = canvas.getContext('2d', { alpha: false });
    ctx.fillStyle = '#FFFFFF';
    ctx.fillRect(0, 0, canvas.width, canvas.height);
    await page.render({ canvasContext: ctx, viewport: vp }).promise;
    wrap.scrollTop = 0;
  } catch (err) {
    showToast('Unable to preview page');
  }
}

async function loadVisualPickerForScore(
  score,
  { initialFrom = 1, initialTo = null, nextStep = 'start', scrollToPage = 1 } = {}
) {
  cleanupVisualPicker();
  if (!score) {
    hideVisualPicker();
    return;
  }

  const token = pickerRenderToken;
  const wrap = document.getElementById('sl-visual-picker-wrap');
  const grid = document.getElementById('sl-thumb-grid');
  const bmBar = document.getElementById('sl-bookmarks-bar');

  wrap.style.display = 'block';
  grid.innerHTML = `<div class="col-span-full py-6 text-center text-xs" style="color: var(--text-muted)">Loading page thumbnails...</div>`;

  try {
    const pdf = await loadPdfDocumentForScore(score);
    if (token !== pickerRenderToken) return;

    pickerScore = score;
    pickerPdf = pdf;
    pickerTotalPages = pdf.numPages;

    const fromEl = document.getElementById('sl-add-from-page');
    const toEl = document.getElementById('sl-add-to-page');
    fromEl.max = pdf.numPages;
    toEl.max = pdf.numPages;

    const safeFrom = Math.min(Math.max(1, initialFrom || 1), pdf.numPages);
    const safeTo = Math.min(Math.max(safeFrom, initialTo || pdf.numPages), pdf.numPages);
    fromEl.value = safeFrom;
    toEl.value = safeTo;
    pickerSelectionStep = nextStep;

    const bookmarks = Array.isArray(score.bookmarks)
      ? [...score.bookmarks].filter((p) => p >= 1 && p <= pdf.numPages).sort((a, b) => a - b)
      : [];

    if (bookmarks.length > 0) {
      bmBar.style.display = 'flex';
      bmBar.innerHTML = bookmarks
        .map((p) => {
          const lbl = score.bookmarkLabels && score.bookmarkLabels[p] ? ` · ${escapeHtml(score.bookmarkLabels[p])}` : '';
          return `<button type="button" data-bm-jump="${p}" class="mono-btn px-2 py-1 rounded-md text-[11px] font-semibold shrink-0">&#9733; p. ${p}${lbl}</button>`;
        })
        .join('');

      bmBar.querySelectorAll('[data-bm-jump]').forEach((btn) => {
        btn.addEventListener('click', () => {
          const targetP = parseInt(btn.dataset.bmJump, 10);
          fromEl.value = targetP;
          toEl.value = targetP;
          pickerSelectionStep = 'end';
          if (editingItemIndex < 0) applyBookmarkTitleIfPresent(targetP);
          syncVisualPickerHighlights({ scrollToPage: targetP });
        });
      });
    } else {
      bmBar.innerHTML = '';
      bmBar.style.display = 'none';
    }

    const bookmarkSet = new Set(bookmarks);
    const cardsHtml = [];
    for (let p = 1; p <= pdf.numPages; p++) {
      const starBadge = bookmarkSet.has(p) ? `<span class="text-[10px] font-bold">&#9733;</span>` : '';
      cardsHtml.push(`
        <div data-picker-page="${p}" class="relative rounded-lg border p-1.5 cursor-pointer select-none flex flex-col items-center gap-1 transition-colors" style="border-color: var(--border-line); background-color: var(--bg-surface);">
          <button type="button" data-zoom-page="${p}" title="Inspect page ${p}" class="absolute top-1 right-1 z-10 w-6 h-6 rounded-md border flex items-center justify-center text-[11px] mono-surface shadow-sm">
            <svg class="w-3.5 h-3.5" fill="none" stroke="currentColor" stroke-width="2" viewBox="0 0 24 24"><path stroke-linecap="round" stroke-linejoin="round" d="M21 21l-4.35-4.35m1.85-5.15a7 7 0 11-14 0 7 7 0 0114 0z" /></svg>
          </button>
          <div class="w-full aspect-[3/4] rounded overflow-hidden border flex items-center justify-center bg-white" style="border-color: var(--border-line);">
            <canvas data-thumb-canvas="${p}" class="w-full h-full object-contain"></canvas>
          </div>
          <div class="w-full flex items-center justify-between gap-1 px-0.5">
            <span class="text-[11px] font-bold whitespace-nowrap shrink-0">p. ${p} ${starBadge}</span>
            <span data-role-tag style="display: none;" class="text-[9px] font-bold px-1.5 py-0.5 rounded mono-btn-solid whitespace-nowrap shrink-0">FROM</span>
          </div>
        </div>
      `);
    }
    grid.querySelectorAll('canvas').forEach((cv) => {
      cv.width = 0;
      cv.height = 0;
    });
    grid.innerHTML = cardsHtml.join('');

    grid.querySelectorAll('[data-picker-page]').forEach((card) => {
      const p = parseInt(card.dataset.pickerPage, 10);
      card.addEventListener('click', () => handleThumbnailTap(p));
    });
    grid.querySelectorAll('[data-zoom-page]').forEach((btn) => {
      btn.addEventListener('click', (e) => {
        e.stopPropagation();
        openZoomPreview(parseInt(btn.dataset.zoomPage, 10));
      });
    });

    pickerObserver = new IntersectionObserver(
      (entries) => {
        let added = false;
        for (const entry of entries) {
          if (!entry.isIntersecting) continue;
          const card = entry.target;
          const p = parseInt(card.dataset.pickerPage, 10);
          const canvas = card.querySelector('canvas');
          if (canvas && canvas.dataset.rendered !== '1' && !canvas.dataset.queued) {
            canvas.dataset.queued = '1';
            pickerRenderQueue.push({ pageNum: p, canvas });
            added = true;
          }
          pickerObserver.unobserve(card);
        }
        if (added) processThumbnailRenderQueue(token);
      },
      { root: grid, rootMargin: '140px' }
    );

    grid.querySelectorAll('[data-picker-page]').forEach((card) => pickerObserver.observe(card));
    syncVisualPickerHighlights({ scrollToPage });
  } catch (err) {
    grid.innerHTML = `<div class="col-span-full py-4 text-center text-xs" style="color: var(--text-muted)">Unable to render thumbnails for this PDF.</div>`;
  }
}

async function startEditingSetlistItem(idx) {
  const item = editingSetlistItems[idx];
  if (!item) return;
  editingItemIndex = idx;
  syncItemFormHeaderUI();
  renderSetlistEditorItems();

  const sel = document.getElementById('sl-add-score-select');
  const sc = state.scores.find((s) => s.id === item.scoreId);
  if (sel) sel.value = sc ? sc.id : '';
  document.getElementById('sl-add-piece-title').value = item.pieceTitle || (sc ? sc.title : '');

  if (sc) {
    await loadVisualPickerForScore(sc, {
      initialFrom: item.fromPage || 1,
      initialTo: item.toPage || item.fromPage || 1,
      nextStep: 'start',
      scrollToPage: item.fromPage || 1
    });
  } else {
    hideVisualPicker();
  }
}

function clonePendingBatchItems() {
  const now = Date.now();
  return pendingBatchItems.map((it, idx) => ({
    id: `item_${now}_${idx}_${Math.random().toString(36).slice(2, 6)}`,
    scoreId: it.scoreId,
    fromPage: it.fromPage,
    toPage: it.toPage,
    pieceTitle: it.pieceTitle
  }));
}

function applyEditorTargetSetlist(targetId) {
  const existing = targetId && targetId !== '__new__' ? state.setlists.find((s) => s.id === targetId) : null;
  editingSetlistId = existing ? existing.id : null;
  editingSetlistItems = existing ? JSON.parse(JSON.stringify(existing.items || [])) : [];
  if (pendingBatchItems.length) {
    editingSetlistItems.push(...clonePendingBatchItems());
  }
  resetItemEditorMode();

  document.getElementById('setlist-editor-heading').textContent = existing ? 'Edit Concert Setlist' : 'New Concert Setlist';
  document.getElementById('setlist-name-input').value = existing ? existing.name : '';

  const delBtn = document.getElementById('btn-sl-delete-in-modal');
  if (delBtn) delBtn.style.display = existing ? 'inline-flex' : 'none';

  renderSetlistEditorItems();
}

function confirmAndDeleteSetlist(sl) {
  if (!sl) return;
  openConfirmModal(`Delete "${sl.name}"`, 'Delete this setlist? Original PDF files will remain untouched.', async () => {
    const wasPlayingInReader =
      !!(state.activeSetlist && state.activeSetlist.id === sl.id) &&
      document.getElementById('view-reader')?.style.display !== 'none';

    await dbPut('setlists', {
      id: sl.id,
      name: sl.name || 'Setlist',
      items: [],
      deleted: true,
      updatedAt: Date.now()
    });
    if (state.activeSetlist && state.activeSetlist.id === sl.id) {
      state.activeSetlist = null;
      state.virtualPages = [];
    }
    if (state.activeFilter === `setlist:${sl.id}`) state.activeFilter = 'setlists';
    pendingBatchItems = [];
    stopActiveSetlistRowDrag();
    resetItemEditorMode();
    hideVisualPicker();
    closeAllModals();
    markBackupDirty(true);
    await autoSyncDirectoryIfConnected();
    if (wasPlayingInReader) {
      document.getElementById('btn-back-library')?.click();
    } else if (refreshLibraryDataFn) {
      await refreshLibraryDataFn();
    }
    showToast('Setlist deleted');
  });
}

export function openSetlistEditor(setlistId, preselectScoreId, preselectPage) {
  pendingBatchItems = [];
  const destWrap = document.getElementById('sl-destination-wrap');
  const destSelect = document.getElementById('sl-target-setlist-select');

  if (preselectScoreId && destWrap && destSelect) {
    destWrap.style.display = 'block';
    destSelect.innerHTML =
      `<option value="__new__">+ New Setlist</option>` +
      state.setlists.map((s) => `<option value="${s.id}">Existing: ${escapeHtml(s.name)}</option>`).join('');
    destSelect.value = '__new__';
    applyEditorTargetSetlist('__new__');
  } else {
    if (destWrap) destWrap.style.display = 'none';
    applyEditorTargetSetlist(setlistId || '__new__');
  }

  const sel = document.getElementById('sl-add-score-select');
  sel.innerHTML =
    `<option value="">Select a PDF score...</option>` +
    state.scores.map((s) => `<option value="${s.id}">${escapeHtml(s.title)}</option>`).join('');

  if (preselectScoreId) {
    sel.value = preselectScoreId;
    const sc = state.scores.find((s) => s.id === preselectScoreId);
    const startP = preselectPage || 1;
    document.getElementById('sl-add-from-page').value = startP;
    document.getElementById('sl-add-to-page').value = startP;
    const bmLabel = sc && sc.bookmarkLabels ? sc.bookmarkLabels[startP] : '';
    document.getElementById('sl-add-piece-title').value = bmLabel || (sc ? sc.title : '');
    loadVisualPickerForScore(sc, {
      initialFrom: startP,
      initialTo: startP,
      nextStep: 'end',
      scrollToPage: startP
    });
  } else {
    document.getElementById('sl-add-from-page').value = 1;
    document.getElementById('sl-add-to-page').value = 1;
    document.getElementById('sl-add-piece-title').value = '';
    hideVisualPicker();
  }

  openModal('modal-setlist-editor');
}

export async function openSetlistEditorWithBatchScores(scoresList) {
  const validScores = (scoresList || []).filter(Boolean);
  if (!validScores.length) return;

  const built = [];
  for (const sc of validScores) {
    let totalP = 1;
    try {
      const pdf = await loadPdfDocumentForScore(sc);
      totalP = Math.max(1, pdf?.numPages || 1);
    } catch (err) {}
    built.push({
      scoreId: sc.id,
      fromPage: 1,
      toPage: totalP,
      pieceTitle: sc.title
    });
  }
  pendingBatchItems = built;

  const destWrap = document.getElementById('sl-destination-wrap');
  const destSelect = document.getElementById('sl-target-setlist-select');
  if (destWrap && destSelect) {
    destWrap.style.display = 'block';
    destSelect.innerHTML =
      `<option value="__new__">+ New Setlist</option>` +
      state.setlists.map((s) => `<option value="${s.id}">Existing: ${escapeHtml(s.name)}</option>`).join('');
    destSelect.value = '__new__';
  }
  applyEditorTargetSetlist('__new__');

  const sel = document.getElementById('sl-add-score-select');
  sel.innerHTML =
    `<option value="">Select a PDF score...</option>` +
    state.scores.map((s) => `<option value="${s.id}">${escapeHtml(s.title)}</option>`).join('');
  sel.value = '';
  document.getElementById('sl-add-from-page').value = 1;
  document.getElementById('sl-add-to-page').value = 1;
  document.getElementById('sl-add-piece-title').value = '';
  hideVisualPicker();

  openModal('modal-setlist-editor');
  showToast(`Added ${built.length} ${built.length === 1 ? 'score' : 'scores'} to setlist draft`);
}

function stopActiveSetlistRowDrag() {
  if (!activeSlDrag) return;
  if (activeSlDrag.autoScrollRaf) cancelAnimationFrame(activeSlDrag.autoScrollRaf);
  window.removeEventListener('pointermove', activeSlDrag.onMove);
  window.removeEventListener('pointerup', activeSlDrag.onEnd);
  window.removeEventListener('pointercancel', activeSlDrag.onEnd);
  activeSlDrag = null;
}

function renderSetlistEditorItems() {
  stopActiveSetlistRowDrag();
  const listEl = document.getElementById('sl-editor-items-list');
  const totalPages = countSetlistVirtualPages({ items: editingSetlistItems });
  document.getElementById('sl-total-pages-badge').textContent = `${totalPages} ${totalPages === 1 ? 'page' : 'pages'}`;

  if (!editingSetlistItems.length) {
    listEl.innerHTML = `<div class="p-4 rounded-xl border text-center text-xs" style="border-color: var(--border-line); color: var(--text-muted)">No pieces added yet. Select a score above and click "+ Add Pages".</div>`;
    return;
  }

  listEl.innerHTML = editingSetlistItems
    .map((it, idx) => {
      const sc = state.scores.find((s) => s.id === it.scoreId);
      const bookName = sc ? sc.title : 'Missing PDF';
      const pageRange = it.fromPage === it.toPage ? `Page ${it.fromPage}` : `Pages ${it.fromPage}–${it.toPage}`;
      const isEditingThis = idx === editingItemIndex;
      return `<div data-sl-row-idx="${idx}" class="p-2.5 rounded-xl border flex items-center justify-between gap-2 mono-subtle" style="${
        isEditingThis ? 'border-color: var(--text-primary); border-width: 2px;' : ''
      }">
      <button type="button" data-sl-drag-handle="${idx}" class="mono-btn px-1.5 py-2 rounded text-xs font-bold shrink-0 cursor-grab active:cursor-grabbing select-none leading-none" style="touch-action: none;" title="Drag to reorder" aria-label="Drag to reorder">&#8942;&#8942;</button>
      <div class="min-w-0 flex-1">
        <div class="text-xs font-bold truncate">${idx + 1}. ${escapeHtml(it.pieceTitle || bookName)}${
        isEditingThis ? ' <span class="text-[10px] font-semibold opacity-75">(Editing)</span>' : ''
      }</div>
        <div class="text-[11px] truncate" style="color: var(--text-muted)">${escapeHtml(bookName)} &bull; ${pageRange}</div>
      </div>
      <div class="flex items-center gap-1 shrink-0">
        <button type="button" data-sl-edit="${idx}" class="mono-btn px-2 py-1 rounded text-xs font-bold" title="Edit piece">&#9998;</button>
        <button type="button" data-sl-up="${idx}" ${idx === 0 ? 'disabled' : ''} class="mono-btn px-2 py-1 rounded text-xs font-bold">&uarr;</button>
        <button type="button" data-sl-down="${idx}" ${idx === editingSetlistItems.length - 1 ? 'disabled' : ''} class="mono-btn px-2 py-1 rounded text-xs font-bold">&darr;</button>
        <button type="button" data-sl-del="${idx}" class="mono-btn px-2 py-1 rounded text-xs font-bold">&times;</button>
      </div>
    </div>`;
    })
    .join('');

  listEl.querySelectorAll('[data-sl-drag-handle]').forEach((handle) => {
    handle.addEventListener('pointerdown', (e) => {
      if (e.button !== undefined && e.button !== 0) return;
      if (editingSetlistItems.length < 2) return;
      e.preventDefault();
      e.stopPropagation();

      const fromIdx = parseInt(handle.dataset.slDragHandle, 10);
      const rows = Array.from(listEl.querySelectorAll('[data-sl-row-idx]'));
      const draggedRow = rows[fromIdx];
      if (!draggedRow) return;

      const startY = e.clientY;
      const startScrollTop = listEl.scrollTop;
      const rowMetrics = rows.map((r) => {
        const rect = r.getBoundingClientRect();
        return {
          el: r,
          top: rect.top,
          height: rect.height,
          centerY: rect.top + rect.height / 2
        };
      });
      const rowStep =
        rows.length > 1
          ? Math.max(36, rowMetrics[1].top - rowMetrics[0].top)
          : Math.max(36, rowMetrics[0].height + 6);

      let lastClientY = e.clientY;
      let targetIdx = fromIdx;

      draggedRow.style.position = 'relative';
      draggedRow.style.zIndex = '20';
      draggedRow.style.boxShadow = '0 8px 20px rgba(0, 0, 0, 0.22)';
      draggedRow.style.transition = 'none';
      rows.forEach((r, idx) => {
        if (idx !== fromIdx) r.style.transition = 'transform 0.12s ease';
      });

      const updateTransforms = () => {
        const scrollDelta = listEl.scrollTop - startScrollTop;
        const dy = lastClientY - startY + scrollDelta;
        draggedRow.style.transform = `translateY(${dy}px)`;

        const draggedCenter = rowMetrics[fromIdx].centerY + dy;
        let nextTarget = fromIdx;
        if (draggedCenter < rowMetrics[fromIdx].centerY) {
          for (let i = 0; i < fromIdx; i++) {
            if (draggedCenter < rowMetrics[i].centerY) {
              nextTarget = i;
              break;
            }
          }
        } else {
          for (let i = rows.length - 1; i > fromIdx; i--) {
            if (draggedCenter > rowMetrics[i].centerY) {
              nextTarget = i;
              break;
            }
          }
        }
        targetIdx = nextTarget;

        rows.forEach((r, i) => {
          if (i === fromIdx) return;
          if (fromIdx < targetIdx && i > fromIdx && i <= targetIdx) {
            r.style.transform = `translateY(${-rowStep}px)`;
          } else if (fromIdx > targetIdx && i >= targetIdx && i < fromIdx) {
            r.style.transform = `translateY(${rowStep}px)`;
          } else {
            r.style.transform = '';
          }
        });
      };

      const stepAutoScroll = () => {
        if (!activeSlDrag) return;
        const box = listEl.getBoundingClientRect();
        let delta = 0;
        if (lastClientY < box.top + 26) delta = -6;
        else if (lastClientY > box.bottom - 26) delta = 6;

        if (delta !== 0) {
          const prev = listEl.scrollTop;
          listEl.scrollTop += delta;
          if (listEl.scrollTop !== prev) updateTransforms();
          activeSlDrag.autoScrollRaf = requestAnimationFrame(stepAutoScroll);
        } else {
          activeSlDrag.autoScrollRaf = null;
        }
      };

      const onMove = (ev) => {
        if (!activeSlDrag || ev.pointerId !== activeSlDrag.pointerId) return;
        ev.preventDefault();
        lastClientY = ev.clientY;
        updateTransforms();
        if (!activeSlDrag.autoScrollRaf) {
          const box = listEl.getBoundingClientRect();
          if (lastClientY < box.top + 26 || lastClientY > box.bottom - 26) {
            activeSlDrag.autoScrollRaf = requestAnimationFrame(stepAutoScroll);
          }
        }
      };

      const onEnd = (ev) => {
        if (!activeSlDrag || ev.pointerId !== activeSlDrag.pointerId) return;
        const finalTarget = targetIdx;
        stopActiveSetlistRowDrag();

        if (finalTarget !== fromIdx && finalTarget >= 0 && finalTarget < editingSetlistItems.length) {
          const [moved] = editingSetlistItems.splice(fromIdx, 1);
          editingSetlistItems.splice(finalTarget, 0, moved);
          if (editingItemIndex === fromIdx) {
            editingItemIndex = finalTarget;
          } else if (fromIdx < editingItemIndex && finalTarget >= editingItemIndex) {
            editingItemIndex--;
          } else if (fromIdx > editingItemIndex && finalTarget <= editingItemIndex) {
            editingItemIndex++;
          }
          syncItemFormHeaderUI();
        }
        renderSetlistEditorItems();
      };

      activeSlDrag = {
        pointerId: e.pointerId,
        autoScrollRaf: null,
        onMove,
        onEnd
      };
      window.addEventListener('pointermove', onMove, { passive: false });
      window.addEventListener('pointerup', onEnd);
      window.addEventListener('pointercancel', onEnd);
    });
  });

  listEl.querySelectorAll('[data-sl-edit]').forEach((b) =>
    b.addEventListener('click', () => {
      startEditingSetlistItem(parseInt(b.dataset.slEdit, 10));
    })
  );
  listEl.querySelectorAll('[data-sl-up]').forEach((b) =>
    b.addEventListener('click', () => {
      const i = parseInt(b.dataset.slUp, 10);
      if (i > 0) {
        [editingSetlistItems[i - 1], editingSetlistItems[i]] = [editingSetlistItems[i], editingSetlistItems[i - 1]];
        if (editingItemIndex === i) editingItemIndex = i - 1;
        else if (editingItemIndex === i - 1) editingItemIndex = i;
        syncItemFormHeaderUI();
        renderSetlistEditorItems();
      }
    })
  );
  listEl.querySelectorAll('[data-sl-down]').forEach((b) =>
    b.addEventListener('click', () => {
      const i = parseInt(b.dataset.slDown, 10);
      if (i < editingSetlistItems.length - 1) {
        [editingSetlistItems[i], editingSetlistItems[i + 1]] = [editingSetlistItems[i + 1], editingSetlistItems[i]];
        if (editingItemIndex === i) editingItemIndex = i + 1;
        else if (editingItemIndex === i + 1) editingItemIndex = i;
        syncItemFormHeaderUI();
        renderSetlistEditorItems();
      }
    })
  );
  listEl.querySelectorAll('[data-sl-del]').forEach((b) =>
    b.addEventListener('click', () => {
      const delIdx = parseInt(b.dataset.slDel, 10);
      editingSetlistItems.splice(delIdx, 1);
      if (editingItemIndex === delIdx) resetItemEditorMode();
      else if (editingItemIndex > delIdx) {
        editingItemIndex--;
        syncItemFormHeaderUI();
      }
      renderSetlistEditorItems();
    })
  );
}

async function saveEditedSetlist(andPlay) {
  if (editingItemIndex >= 0 && editingSetlistItems[editingItemIndex]) {
    const scoreId = document.getElementById('sl-add-score-select').value;
    if (scoreId) {
      const maxP = Math.max(1, pickerTotalPages || 9999);
      const fromP = Math.min(Math.max(1, parseInt(document.getElementById('sl-add-from-page').value, 10) || 1), maxP);
      const toP = Math.min(Math.max(fromP, parseInt(document.getElementById('sl-add-to-page').value, 10) || fromP), maxP);
      const sc = state.scores.find((s) => s.id === scoreId);
      const pieceTitle = document.getElementById('sl-add-piece-title').value.trim() || (sc ? sc.title : 'Piece');
      editingSetlistItems[editingItemIndex] = {
        ...editingSetlistItems[editingItemIndex],
        scoreId,
        fromPage: fromP,
        toPage: toP,
        pieceTitle
      };
    }
    resetItemEditorMode();
  }

  const name = document.getElementById('setlist-name-input').value.trim();
  if (!name) {
    showToast('Enter a setlist name');
    return;
  }
  if (!editingSetlistItems.length) {
    showToast('Add at least one piece to the setlist');
    return;
  }

  const slObj = {
    id: editingSetlistId || 'setlist_' + Date.now(),
    name,
    items: editingSetlistItems,
    updatedAt: Date.now()
  };

  await dbPut('setlists', slObj);
  pendingBatchItems = [];
  stopActiveSetlistRowDrag();
  hideVisualPicker();
  markBackupDirty(true);
  await autoSyncDirectoryIfConnected();
  closeAllModals();
  state.activeFilter = `setlist:${slObj.id}`;
  if (refreshLibraryDataFn) await refreshLibraryDataFn();
  showToast('Setlist saved');

  if (andPlay) {
    await openSetlistInReader(slObj.id, 1);
  } else if (
    state.activeSetlist &&
    state.activeSetlist.id === slObj.id &&
    document.getElementById('view-reader')?.style.display !== 'none'
  ) {
    const currentVp = state.virtualPages[Math.max(0, (state.pageNum || 1) - 1)];
    const newVPages = await buildSetlistVirtualPages(slObj);
    if (!newVPages.length) {
      state.activeSetlist = null;
      state.virtualPages = [];
      document.getElementById('btn-back-library')?.click();
    } else {
      state.activeSetlist = slObj;
      state.virtualPages = newVPages;
      state.totalPages = newVPages.length;
      let nextPage = Math.min(state.pageNum || 1, newVPages.length);
      if (currentVp) {
        const sameIdx = newVPages.findIndex(
          (vp) => vp.scoreId === currentVp.scoreId && vp.realPage === currentVp.realPage
        );
        if (sameIdx >= 0) nextPage = sameIdx + 1;
      }
      state.pageNum = nextPage;
      await renderCurrentPage();
    }
  }
}

export function renderSetlistsOverview(container) {
  if (!state.setlists.length) {
    container.innerHTML = `<div class="rounded-2xl border p-8 text-center mono-surface">
      <div class="text-sm font-bold">No setlists created</div>
      <p class="text-xs mt-1.5 max-w-md mx-auto" style="color: var(--text-muted)">Create a setlist to chain different pieces (or specific pages of a book) without duplicating PDF files.</p>
      <button type="button" id="btn-empty-create-setlist" class="mono-btn-solid mt-4 px-4 py-2 rounded-lg text-xs font-semibold">+ New Setlist</button>
    </div>`;
    document.getElementById('btn-empty-create-setlist').addEventListener('click', () => openSetlistEditor(null));
    return;
  }

  container.innerHTML = `<div class="grid grid-cols-1 md:grid-cols-2 gap-4">${state.setlists
    .map((sl) => {
      const totalP = countSetlistVirtualPages(sl);
      return `<article class="rounded-xl border p-4 flex flex-col justify-between gap-4 mono-surface">
      <div>
        <div class="flex items-start justify-between gap-2">
          <h3 class="text-base font-bold">${escapeHtml(sl.name)}</h3>
          <span class="text-xs font-bold px-2.5 py-0.5 rounded-full mono-subtle shrink-0">${totalP} ${totalP === 1 ? 'page' : 'pages'}</span>
        </div>
        <div class="mt-2.5 space-y-1 text-xs" style="color: var(--text-secondary)">
          ${(sl.items || [])
            .slice(0, 4)
            .map((it, i) => `<div class="truncate">${i + 1}. ${escapeHtml(it.pieceTitle || 'Piece')} <span style="color: var(--text-muted)">(p. ${it.fromPage}${it.toPage > it.fromPage ? '-' + it.toPage : ''})</span></div>`)
            .join('')}
          ${(sl.items || []).length > 4 ? `<div class="text-[11px]" style="color: var(--text-muted)">+ ${(sl.items || []).length - 4} more...</div>` : ''}
        </div>
      </div>
      <div class="pt-3 border-t flex flex-wrap items-center justify-between gap-2" style="border-color: var(--border-line)">
        <div class="flex flex-wrap items-center gap-1.5">
          <button type="button" data-open-sl-detail="${sl.id}" class="mono-btn px-2.5 py-1.5 rounded-lg text-xs font-medium">Details</button>
          <button type="button" data-edit-sl="${sl.id}" class="mono-btn px-2.5 py-1.5 rounded-lg text-xs font-medium">Edit</button>
          <button type="button" data-dup-sl="${sl.id}" class="mono-btn px-2.5 py-1.5 rounded-lg text-xs font-medium">Duplicate</button>
          <button type="button" data-del-sl="${sl.id}" class="mono-btn px-2.5 py-1.5 rounded-lg text-xs font-medium">Delete</button>
        </div>
        <button type="button" data-play-sl="${sl.id}" class="mono-btn-solid px-3.5 py-1.5 rounded-lg text-xs font-semibold">Start Concert</button>
      </div>
    </article>`;
    })
    .join('')}</div>`;

  container.querySelectorAll('[data-open-sl-detail]').forEach((b) =>
    b.addEventListener('click', () => {
      state.activeFilter = `setlist:${b.dataset.openSlDetail}`;
      if (renderLibraryUIFn) renderLibraryUIFn();
    })
  );
  container.querySelectorAll('[data-edit-sl]').forEach((b) =>
    b.addEventListener('click', () => openSetlistEditor(b.dataset.editSl))
  );
  container.querySelectorAll('[data-dup-sl]').forEach((b) =>
    b.addEventListener('click', () => {
      const sl = state.setlists.find((x) => x.id === b.dataset.dupSl);
      duplicateSetlist(sl, false);
    })
  );
  container.querySelectorAll('[data-play-sl]').forEach((b) =>
    b.addEventListener('click', () => openSetlistInReader(b.dataset.playSl, 1))
  );
  container.querySelectorAll('[data-del-sl]').forEach((b) =>
    b.addEventListener('click', () => {
      const sl = state.setlists.find((x) => x.id === b.dataset.delSl);
      confirmAndDeleteSetlist(sl);
    })
  );
}

export function renderSetlistDetailView(container, sl) {
  let virtualCounter = 1;
  const rowsHtml = (sl.items || [])
    .map((it, idx) => {
      const sc = state.scores.find((s) => s.id === it.scoreId);
      const startVirtual = virtualCounter;
      const fromP = Math.max(1, parseInt(it.fromPage, 10) || 1);
      const toP = Math.max(fromP, parseInt(it.toPage, 10) || fromP);
      const count = toP - fromP + 1;
      if (sc) virtualCounter += count;
      return `<div class="p-3.5 rounded-xl border flex flex-wrap items-center justify-between gap-3 mono-surface">
      <div class="min-w-0 flex-1">
        <div class="text-sm font-bold truncate">${idx + 1}. ${escapeHtml(it.pieceTitle || (sc ? sc.title : 'Piece'))}</div>
        <div class="text-xs mt-0.5" style="color: var(--text-muted)">${escapeHtml(sc ? sc.title : 'Missing PDF')} &bull; ${
        fromP === toP ? `Page ${fromP}` : `Pages ${fromP}–${toP}`
      }</div>
      </div>
      <button type="button" ${sc ? `data-play-sl-at="${startVirtual}"` : 'disabled'} class="mono-btn-solid px-3.5 py-2 rounded-lg text-xs font-semibold">${sc ? 'Start here' : 'Missing PDF'}</button>
    </div>`;
    })
    .join('');

  container.innerHTML = `<div class="flex flex-wrap items-center gap-2 mb-4">
    <button type="button" id="btn-sl-detail-play" class="mono-btn-solid px-4 py-2 rounded-lg text-xs font-semibold">Start Concert (Page 1)</button>
    <button type="button" id="btn-sl-detail-edit" class="mono-btn px-3.5 py-2 rounded-lg text-xs font-semibold">Edit Setlist</button>
    <button type="button" id="btn-sl-detail-dup" class="mono-btn px-3.5 py-2 rounded-lg text-xs font-semibold">Duplicate</button>
    <button type="button" id="btn-sl-detail-delete" class="mono-btn px-3.5 py-2 rounded-lg text-xs font-semibold">Delete Setlist</button>
  </div>
  <div class="space-y-2.5">${rowsHtml || '<div class="text-xs" style="color: var(--text-muted)">This setlist does not contain any pieces yet.</div>'}</div>`;

  document.getElementById('btn-sl-detail-play').addEventListener('click', () => openSetlistInReader(sl.id, 1));
  document.getElementById('btn-sl-detail-edit').addEventListener('click', () => openSetlistEditor(sl.id));
  document.getElementById('btn-sl-detail-dup').addEventListener('click', () => duplicateSetlist(sl, true));
  document.getElementById('btn-sl-detail-delete').addEventListener('click', () => confirmAndDeleteSetlist(sl));
  container.querySelectorAll('[data-play-sl-at]').forEach((b) =>
    b.addEventListener('click', () => openSetlistInReader(sl.id, parseInt(b.dataset.playSlAt, 10)))
  );
}

export async function openSetlistInReader(setlistId, startVirtualPage) {
  const sl = state.setlists.find((s) => s.id === setlistId);
  if (!sl) return;

  const openToken = beginReaderDocumentOpen(sl.name || '');

  await new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)));
  if (!isReaderOpenTokenCurrent(openToken)) return;

  try {
    const vPages = await buildSetlistVirtualPages(sl);
    if (!isReaderOpenTokenCurrent(openToken)) return;
    if (!vPages.length) {
      abortReaderDocumentOpen(openToken, 'This setlist contains no valid pages');
      return;
    }

    state.activeSetlist = sl;
    state.virtualPages = vPages;
    state.currentScore = null;
    state.setlistCoverOffset = false;
    state.totalPages = vPages.length;
    state.pageNum = Math.min(Math.max(1, startVirtualPage || 1), vPages.length);
    state.halfPageOffset = false;
    state.strokes = [];
    state.strokesRight = [];
    state.strokesNextHalf = [];
    state.hideAnnotations = false;
    state.zoomMode = 'fit-page';
    state.zoomRatio = 1.0;
    state.customScale = 1.0;
    state.lastRenderedPageKey = null;

    await renderCurrentPage();
  } catch (err) {
    console.error('Error opening setlist:', err);
    abortReaderDocumentOpen(openToken, 'Unable to open this setlist');
  }
}

export function initSetlists({ refreshLibraryData, renderLibraryUI, setMobileSidebarOpen }) {
  refreshLibraryDataFn = refreshLibraryData;
  renderLibraryUIFn = renderLibraryUI;
  setMobileSidebarOpenFn = setMobileSidebarOpen;

  document.getElementById('btn-sidebar-new-setlist').addEventListener('click', () => {
    if (setMobileSidebarOpenFn) setMobileSidebarOpenFn(false);
    openSetlistEditor(null);
  });
  document.getElementById('btn-header-new-setlist').addEventListener('click', () => openSetlistEditor(null));

  document.getElementById('sl-target-setlist-select')?.addEventListener('change', (e) => {
    applyEditorTargetSetlist(e.target.value);
  });

  document.getElementById('btn-sl-delete-in-modal')?.addEventListener('click', () => {
    if (!editingSetlistId) return;
    const sl = state.setlists.find((s) => s.id === editingSetlistId);
    confirmAndDeleteSetlist(sl);
  });

  document.getElementById('btn-sl-cancel-edit-item')?.addEventListener('click', () => {
    resetItemEditorMode();
    renderSetlistEditorItems();
  });

  document.getElementById('sl-add-score-select').addEventListener('change', async (e) => {
    const sc = state.scores.find((s) => s.id === e.target.value);
    if (!sc) {
      hideVisualPicker();
      return;
    }
    if (editingItemIndex < 0) {
      document.getElementById('sl-add-piece-title').value = sc.title;
    }
    await loadVisualPickerForScore(sc, {
      initialFrom: 1,
      initialTo: null,
      nextStep: 'start',
      scrollToPage: 1
    });
  });

  document.getElementById('sl-add-from-page').addEventListener('input', () => {
    const fromVal = parseInt(document.getElementById('sl-add-from-page').value, 10);
    if (!fromVal) return;
    pickerSelectionStep = 'end';
    syncVisualPickerHighlights({ scrollToPage: fromVal });
  });

  document.getElementById('sl-add-to-page').addEventListener('input', () => {
    const toVal = parseInt(document.getElementById('sl-add-to-page').value, 10);
    if (!toVal) return;
    pickerSelectionStep = 'start';
    syncVisualPickerHighlights({ scrollToPage: toVal });
  });

  document.getElementById('btn-sl-zoom-prev')?.addEventListener('click', () => {
    if (zoomPreviewPage > 1) openZoomPreview(zoomPreviewPage - 1);
  });
  document.getElementById('btn-sl-zoom-next')?.addEventListener('click', () => {
    if (zoomPreviewPage < pickerTotalPages) openZoomPreview(zoomPreviewPage + 1);
  });
  document.getElementById('btn-sl-zoom-set-from')?.addEventListener('click', () => {
    const fromEl = document.getElementById('sl-add-from-page');
    const toEl = document.getElementById('sl-add-to-page');
    fromEl.value = zoomPreviewPage;
    if ((parseInt(toEl.value, 10) || 1) < zoomPreviewPage) {
      toEl.value = zoomPreviewPage;
    }
    pickerSelectionStep = 'end';
    if (editingItemIndex < 0) applyBookmarkTitleIfPresent(zoomPreviewPage);
    document.getElementById('sl-page-zoom-overlay').style.display = 'none';
    syncVisualPickerHighlights({ scrollToPage: zoomPreviewPage });
  });
  document.getElementById('btn-sl-zoom-set-to')?.addEventListener('click', () => {
    const fromEl = document.getElementById('sl-add-from-page');
    const toEl = document.getElementById('sl-add-to-page');
    if ((parseInt(fromEl.value, 10) || 1) > zoomPreviewPage) {
      fromEl.value = zoomPreviewPage;
    }
    toEl.value = zoomPreviewPage;
    pickerSelectionStep = 'start';
    document.getElementById('sl-page-zoom-overlay').style.display = 'none';
    syncVisualPickerHighlights({ scrollToPage: zoomPreviewPage });
  });
  document.getElementById('btn-sl-zoom-close')?.addEventListener('click', () => {
    document.getElementById('sl-page-zoom-overlay').style.display = 'none';
  });

  document.getElementById('btn-sl-add-item').addEventListener('click', () => {
    const scoreId = document.getElementById('sl-add-score-select').value;
    if (!scoreId) {
      showToast('Select a PDF score first');
      return;
    }
    const maxP = Math.max(1, pickerTotalPages || 9999);
    const fromP = Math.min(Math.max(1, parseInt(document.getElementById('sl-add-from-page').value, 10) || 1), maxP);
    const toP = Math.min(Math.max(fromP, parseInt(document.getElementById('sl-add-to-page').value, 10) || fromP), maxP);
    const sc = state.scores.find((s) => s.id === scoreId);
    const pieceTitle = document.getElementById('sl-add-piece-title').value.trim() || (sc ? sc.title : 'Piece');

    if (editingItemIndex >= 0 && editingSetlistItems[editingItemIndex]) {
      editingSetlistItems[editingItemIndex] = {
        ...editingSetlistItems[editingItemIndex],
        scoreId,
        fromPage: fromP,
        toPage: toP,
        pieceTitle
      };
      resetItemEditorMode();
      renderSetlistEditorItems();
      pickerSelectionStep = 'start';
      syncVisualPickerHighlights();
      showToast(`Updated "${pieceTitle}" (p. ${fromP}${toP > fromP ? `–${toP}` : ''})`);
      return;
    }

    editingSetlistItems.push({
      id: 'item_' + Date.now() + '_' + Math.random().toString(36).slice(2, 6),
      scoreId,
      fromPage: fromP,
      toPage: toP,
      pieceTitle
    });
    renderSetlistEditorItems();

    pickerSelectionStep = 'start';
    syncVisualPickerHighlights();
    showToast(`Added "${pieceTitle}" (p. ${fromP}${toP > fromP ? `–${toP}` : ''})`);
  });

  document.getElementById('btn-sl-save-only').addEventListener('click', () => saveEditedSetlist(false));
  document.getElementById('btn-sl-save-and-play').addEventListener('click', () => saveEditedSetlist(true));
  const modalSetlistEditor = document.getElementById('modal-setlist-editor');
  document.getElementById('modal-backdrop')?.addEventListener('click', () => {
    pendingBatchItems = [];
    stopActiveSetlistRowDrag();
    hideVisualPicker();
    resetItemEditorMode();
  });
  modalSetlistEditor?.querySelectorAll('.close-modals').forEach((btn) => {
    btn.addEventListener('click', () => {
      pendingBatchItems = [];
      stopActiveSetlistRowDrag();
      hideVisualPicker();
      resetItemEditorMode();
    });
  });
  window.addEventListener('keydown', (e) => {
    if (e.key !== 'Escape') return;
    const zoomOverlay = document.getElementById('sl-page-zoom-overlay');
    if (zoomOverlay && zoomOverlay.style.display === 'flex') {
      zoomOverlay.style.display = 'none';
      const zoomCanvas = document.getElementById('sl-zoom-canvas');
      if (zoomCanvas) {
        zoomCanvas.width = 0;
        zoomCanvas.height = 0;
      }
      return;
    }
    if (modalSetlistEditor && modalSetlistEditor.style.display === 'flex') {
      pendingBatchItems = [];
      stopActiveSetlistRowDrag();
      hideVisualPicker();
      resetItemEditorMode();
      closeAllModals();
    }
  });
}
