import { state, escapeHtml } from './state.js';
import { dbPut, dbDelete } from './db.js';
import { markBackupDirty, openModal, closeAllModals, openConfirmModal, showToast } from './ui.js';
import { autoSyncDirectoryIfConnected } from './backup.js';
import { loadPdfDocumentForScore, renderCurrentPage } from './reader.js';
import { focusReaderPedalInput } from './pedal.js';

let editingSetlistId = null;
let editingSetlistItems = [];
let refreshLibraryDataFn = null;
let renderLibraryUIFn = null;
let setMobileSidebarOpenFn = null;

export function countSetlistVirtualPages(setlist) {
  let total = 0;
  for (const it of setlist.items || []) {
    const from = Math.max(1, parseInt(it.fromPage, 10) || 1);
    const to = Math.max(from, parseInt(it.toPage, 10) || from);
    total += to - from + 1;
  }
  return total;
}

export async function buildSetlistVirtualPages(setlist) {
  const virtualPages = [];
  for (const it of setlist.items || []) {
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
        pieceTitle: it.pieceTitle || score.title
      });
    }
  }
  return virtualPages;
}

export function openSetlistEditor(setlistId, preselectScoreId, preselectPage) {
  editingSetlistId = setlistId || null;
  const existing = setlistId ? state.setlists.find((s) => s.id === setlistId) : null;

  document.getElementById('setlist-editor-heading').textContent = existing ? 'Edit Concert Setlist' : 'New Concert Setlist';
  document.getElementById('setlist-name-input').value = existing ? existing.name : '';
  editingSetlistItems = existing ? JSON.parse(JSON.stringify(existing.items || [])) : [];

  const sel = document.getElementById('sl-add-score-select');
  sel.innerHTML =
    `<option value="">Select a PDF score...</option>` +
    state.scores.map((s) => `<option value="${s.id}">${escapeHtml(s.title)}</option>`).join('');

  if (preselectScoreId) {
    sel.value = preselectScoreId;
    const sc = state.scores.find((s) => s.id === preselectScoreId);
    document.getElementById('sl-add-from-page').value = preselectPage || 1;
    document.getElementById('sl-add-to-page').value = preselectPage || 1;
    document.getElementById('sl-add-piece-title').value = sc ? sc.title : '';
  } else {
    document.getElementById('sl-add-from-page').value = 1;
    document.getElementById('sl-add-to-page').value = 1;
    document.getElementById('sl-add-piece-title').value = '';
  }

  renderSetlistEditorItems();
  openModal('modal-setlist-editor');
}

function renderSetlistEditorItems() {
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
      return `<div class="p-2.5 rounded-xl border flex items-center justify-between gap-2 mono-subtle">
      <div class="min-w-0 flex-1">
        <div class="text-xs font-bold truncate">${idx + 1}. ${escapeHtml(it.pieceTitle || bookName)}</div>
        <div class="text-[11px] truncate" style="color: var(--text-muted)">${escapeHtml(bookName)} &bull; ${pageRange}</div>
      </div>
      <div class="flex items-center gap-1 shrink-0">
        <button type="button" data-sl-up="${idx}" ${idx === 0 ? 'disabled' : ''} class="mono-btn px-2 py-1 rounded text-xs font-bold">&uarr;</button>
        <button type="button" data-sl-down="${idx}" ${idx === editingSetlistItems.length - 1 ? 'disabled' : ''} class="mono-btn px-2 py-1 rounded text-xs font-bold">&darr;</button>
        <button type="button" data-sl-del="${idx}" class="mono-btn px-2 py-1 rounded text-xs font-bold">&times;</button>
      </div>
    </div>`;
    })
    .join('');

  listEl.querySelectorAll('[data-sl-up]').forEach((b) =>
    b.addEventListener('click', () => {
      const i = parseInt(b.dataset.slUp, 10);
      if (i > 0) {
        [editingSetlistItems[i - 1], editingSetlistItems[i]] = [editingSetlistItems[i], editingSetlistItems[i - 1]];
        renderSetlistEditorItems();
      }
    })
  );
  listEl.querySelectorAll('[data-sl-down]').forEach((b) =>
    b.addEventListener('click', () => {
      const i = parseInt(b.dataset.slDown, 10);
      if (i < editingSetlistItems.length - 1) {
        [editingSetlistItems[i], editingSetlistItems[i + 1]] = [editingSetlistItems[i + 1], editingSetlistItems[i]];
        renderSetlistEditorItems();
      }
    })
  );
  listEl.querySelectorAll('[data-sl-del]').forEach((b) =>
    b.addEventListener('click', () => {
      editingSetlistItems.splice(parseInt(b.dataset.slDel, 10), 1);
      renderSetlistEditorItems();
    })
  );
}

async function saveEditedSetlist(andPlay) {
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
  markBackupDirty(true);
  await autoSyncDirectoryIfConnected();
  closeAllModals();
  state.activeFilter = `setlist:${slObj.id}`;
  if (refreshLibraryDataFn) await refreshLibraryDataFn();
  showToast('Setlist saved');
  if (andPlay) await openSetlistInReader(slObj.id, 1);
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
      <div class="pt-3 border-t flex items-center justify-between gap-2" style="border-color: var(--border-line)">
        <div class="flex items-center gap-1.5">
          <button type="button" data-open-sl-detail="${sl.id}" class="mono-btn px-2.5 py-1.5 rounded-lg text-xs font-medium">Details</button>
          <button type="button" data-edit-sl="${sl.id}" class="mono-btn px-2.5 py-1.5 rounded-lg text-xs font-medium">Edit</button>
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
  container.querySelectorAll('[data-play-sl]').forEach((b) =>
    b.addEventListener('click', () => openSetlistInReader(b.dataset.playSl, 1))
  );
  container.querySelectorAll('[data-del-sl]').forEach((b) =>
    b.addEventListener('click', () => {
      const sl = state.setlists.find((x) => x.id === b.dataset.delSl);
      if (!sl) return;
      openConfirmModal(`Delete "${sl.name}"`, 'Delete this setlist? Original PDF files will remain untouched.', async () => {
        await dbDelete('setlists', sl.id);
        if (state.activeSetlist && state.activeSetlist.id === sl.id) state.activeSetlist = null;
        markBackupDirty(true);
        await autoSyncDirectoryIfConnected();
        if (refreshLibraryDataFn) await refreshLibraryDataFn();
        showToast('Setlist deleted');
      });
    })
  );
}

export function renderSetlistDetailView(container, sl) {
  let virtualCounter = 1;
  const rowsHtml = (sl.items || [])
    .map((it, idx) => {
      const sc = state.scores.find((s) => s.id === it.scoreId);
      const startVirtual = virtualCounter;
      const count = Math.max(1, (it.toPage || it.fromPage) - it.fromPage + 1);
      virtualCounter += count;
      return `<div class="p-3.5 rounded-xl border flex flex-wrap items-center justify-between gap-3 mono-surface">
      <div class="min-w-0 flex-1">
        <div class="text-sm font-bold truncate">${idx + 1}. ${escapeHtml(it.pieceTitle || (sc ? sc.title : 'Piece'))}</div>
        <div class="text-xs mt-0.5" style="color: var(--text-muted)">${escapeHtml(sc ? sc.title : 'Missing PDF')} &bull; ${
        it.fromPage === it.toPage ? `Page ${it.fromPage}` : `Pages ${it.fromPage}–${it.toPage}`
      }</div>
      </div>
      <button type="button" data-play-sl-at="${startVirtual}" class="mono-btn-solid px-3.5 py-2 rounded-lg text-xs font-semibold">Start here</button>
    </div>`;
    })
    .join('');

  container.innerHTML = `<div class="flex flex-wrap items-center gap-2 mb-4">
    <button type="button" id="btn-sl-detail-play" class="mono-btn-solid px-4 py-2 rounded-lg text-xs font-semibold">Start Concert (Page 1)</button>
    <button type="button" id="btn-sl-detail-edit" class="mono-btn px-3.5 py-2 rounded-lg text-xs font-semibold">Edit Setlist</button>
  </div>
  <div class="space-y-2.5">${rowsHtml || '<div class="text-xs" style="color: var(--text-muted)">This setlist does not contain any pieces yet.</div>'}</div>`;

  document.getElementById('btn-sl-detail-play').addEventListener('click', () => openSetlistInReader(sl.id, 1));
  document.getElementById('btn-sl-detail-edit').addEventListener('click', () => openSetlistEditor(sl.id));
  container.querySelectorAll('[data-play-sl-at]').forEach((b) =>
    b.addEventListener('click', () => openSetlistInReader(sl.id, parseInt(b.dataset.playSlAt, 10)))
  );
}

export async function openSetlistInReader(setlistId, startVirtualPage) {
  const sl = state.setlists.find((s) => s.id === setlistId);
  if (!sl) return;
  const vPages = await buildSetlistVirtualPages(sl);
  if (!vPages.length) {
    showToast('This setlist contains no valid pages');
    return;
  }

  state.activeSetlist = sl;
  state.virtualPages = vPages;
  state.currentScore = null;
  state.totalPages = vPages.length;
  state.pageNum = Math.min(Math.max(1, startVirtualPage || 1), vPages.length);
  state.zoomMode = 'fit-page';
  state.customScale = 1.0;
  state.lastRenderedPageKey = null;

  document.getElementById('view-library').style.display = 'none';
  document.getElementById('view-reader').style.display = 'flex';
  focusReaderPedalInput();
  await renderCurrentPage();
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

  document.getElementById('sl-add-score-select').addEventListener('change', async (e) => {
    const sc = state.scores.find((s) => s.id === e.target.value);
    if (!sc) return;
    document.getElementById('sl-add-piece-title').value = sc.title;
    try {
      const pdf = await loadPdfDocumentForScore(sc);
      document.getElementById('sl-add-from-page').value = 1;
      document.getElementById('sl-add-to-page').value = pdf.numPages;
    } catch (err) {}
  });

  document.getElementById('btn-sl-add-item').addEventListener('click', () => {
    const scoreId = document.getElementById('sl-add-score-select').value;
    if (!scoreId) {
      showToast('Select a PDF score first');
      return;
    }
    const fromP = Math.max(1, parseInt(document.getElementById('sl-add-from-page').value, 10) || 1);
    const toP = Math.max(fromP, parseInt(document.getElementById('sl-add-to-page').value, 10) || fromP);
    const sc = state.scores.find((s) => s.id === scoreId);
    const pieceTitle = document.getElementById('sl-add-piece-title').value.trim() || (sc ? sc.title : 'Piece');

    editingSetlistItems.push({
      id: 'item_' + Date.now() + '_' + Math.random().toString(36).slice(2, 6),
      scoreId,
      fromPage: fromP,
      toPage: toP,
      pieceTitle
    });
    renderSetlistEditorItems();
  });

  document.getElementById('btn-sl-save-only').addEventListener('click', () => saveEditedSetlist(false));
  document.getElementById('btn-sl-save-and-play').addEventListener('click', () => saveEditedSetlist(true));
}
