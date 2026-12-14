import { state, escapeHtml } from './state.js';
import { dbPut, dbDelete } from './db.js';
import { markBackupDirty, openModal, closeAllModals, openConfirmModal, showToast } from './ui.js';
import { autoSyncDirectoryIfConnected } from './backup.js';
import { loadPdfDocumentForScore, renderCurrentPage } from './reader.js';
import { focusReaderPedalInput } from './pedal.js';

let refreshLibraryDataFn = null;
let renderLibraryUIFn = null;
let setMobileSidebarOpenFn = null;

export function countSetlistVirtualPages(sl) {
  let total = 0;
  for (const it of sl.items || []) {
    const from = Math.max(1, parseInt(it.fromPage, 10) || 1);
    const to = Math.max(from, parseInt(it.toPage, 10) || from);
    total += to - from + 1;
  }
  return total;
}

export function renderSetlistsOverview(container) {
  if (!state.setlists.length) {
    container.innerHTML = `<div class="rounded-2xl border p-8 text-center mono-surface"><div class="text-sm font-bold">Nessuna Scaletta Concerto</div><p class="text-xs mt-1.5 max-w-md mx-auto" style="color: var(--text-muted)">Crea una scaletta per unire pagine specifiche prese da più libri PDF diversi in un unico flusso continuo.</p><button type="button" id="btn-empty-create-setlist" class="mt-4 mono-btn-solid px-4 py-2 rounded-lg text-xs font-semibold">+ Crea la prima Scaletta</button></div>`;
    const emptyBtn = document.getElementById('btn-empty-create-setlist');
    if (emptyBtn) emptyBtn.addEventListener('click', () => openSetlistEditor(null));
    return;
  }

  container.innerHTML = `<div class="grid grid-cols-1 md:grid-cols-2 gap-4">${state.setlists
    .map(
      (sl) => `
    <article class="rounded-xl border p-4 flex flex-col justify-between gap-3 mono-surface">
      <div>
        <div class="flex items-start justify-between gap-2"><h3 class="text-base font-bold">${escapeHtml(sl.name)}</h3><span class="text-xs font-bold px-2 py-0.5 rounded-full mono-subtle">${countSetlistVirtualPages(sl)} pag.</span></div>
        <p class="text-xs mt-1" style="color: var(--text-muted)">${(sl.items || []).length} brani / sezioni collegate</p>
      </div>
      <div class="pt-3 border-t flex flex-wrap items-center justify-end gap-2" style="border-color: var(--border-line)">
        <button type="button" data-delete-sl="${sl.id}" class="mono-btn px-2.5 py-1.5 rounded-lg text-xs font-medium">Elimina</button>
        <button type="button" data-edit-sl="${sl.id}" class="mono-btn px-3 py-1.5 rounded-lg text-xs font-semibold">Modifica</button>
        <button type="button" data-play-sl="${sl.id}" class="mono-btn-solid px-3.5 py-1.5 rounded-lg text-xs font-semibold">Suona Scaletta</button>
      </div>
    </article>`
    )
    .join('')}</div>`;

  container.querySelectorAll('[data-play-sl]').forEach((b) => {
    b.addEventListener('click', () => openSetlistInReader(b.dataset.playSl, 1));
  });
  container.querySelectorAll('[data-edit-sl]').forEach((b) => {
    b.addEventListener('click', () => openSetlistEditor(b.dataset.editSl));
  });
  container.querySelectorAll('[data-delete-sl]').forEach((b) => {
    b.addEventListener('click', () => {
      const sl = state.setlists.find((x) => x.id === b.dataset.deleteSl);
      if (!sl) return;
      openConfirmModal(
        `Elimina "${sl.name}"`,
        'Vuoi eliminare questa scaletta? I PDF originali non verranno toccati.',
        async () => {
          await dbDelete('setlists', sl.id);
          if (state.activeSetlist && state.activeSetlist.id === sl.id) {
            state.activeSetlist = null;
            state.virtualPages = [];
          }
          markBackupDirty(true);
          await autoSyncDirectoryIfConnected();
          if (refreshLibraryDataFn) await refreshLibraryDataFn();
          showToast('Scaletta eliminata');
        }
      );
    });
  });
}

export function renderSetlistDetailView(container, sl) {
  const itemsHtml = (sl.items || [])
    .map((it, idx) => {
      const sc = state.scores.find((s) => s.id === it.scoreId);
      return `<div class="p-3.5 rounded-xl border flex items-center justify-between gap-3 mono-surface">
      <div class="min-w-0"><div class="text-xs font-bold truncate">${idx + 1}. ${escapeHtml(it.pieceTitle || (sc ? sc.title : 'PDF non trovato'))}</div><div class="text-[11px] mt-0.5 truncate" style="color: var(--text-muted)">${escapeHtml(sc ? `${sc.title} — Pagine ${it.fromPage}–${it.toPage}` : 'File PDF mancante')}</div></div>
      <span class="text-xs font-semibold px-2.5 py-1 rounded-lg mono-subtle shrink-0">${Math.max(1, it.toPage - it.fromPage + 1)} pag.</span>
    </div>`;
    })
    .join('');

  container.innerHTML = `<div class="flex flex-wrap items-center gap-2 mb-4">
    <button type="button" id="btn-detail-play-sl" class="mono-btn-solid px-4 py-2.5 rounded-lg text-xs sm:text-sm font-semibold">Suona Scaletta</button>
    <button type="button" id="btn-detail-edit-sl" class="mono-btn px-3.5 py-2.5 rounded-lg text-xs font-semibold">Modifica Brani e Pagine</button>
    <button type="button" id="btn-detail-del-sl" class="mono-btn px-3.5 py-2.5 rounded-lg text-xs font-medium">Elimina Scaletta</button>
  </div><div class="space-y-2.5">${itemsHtml}</div>`;

  document.getElementById('btn-detail-play-sl').addEventListener('click', () => openSetlistInReader(sl.id, 1));
  document.getElementById('btn-detail-edit-sl').addEventListener('click', () => openSetlistEditor(sl.id));
  document.getElementById('btn-detail-del-sl').addEventListener('click', () => {
    openConfirmModal(`Elimina "${sl.name}"`, 'Vuoi eliminare questa scaletta?', async () => {
      await dbDelete('setlists', sl.id);
      state.activeFilter = 'setlists';
      markBackupDirty(true);
      await autoSyncDirectoryIfConnected();
      if (refreshLibraryDataFn) await refreshLibraryDataFn();
    });
  });
}

function renderSetlistEditorItems() {
  const listEl = document.getElementById('setlist-editor-items');
  let totalPages = 0;
  for (const it of state.draftSetlistItems) totalPages += Math.max(1, it.toPage - it.fromPage + 1);
  document.getElementById('setlist-total-virtual-pages').textContent = `${totalPages} pagine totali`;

  if (!state.draftSetlistItems.length) {
    listEl.innerHTML = `<div class="p-4 rounded-xl border text-center text-xs mono-subtle" style="color: var(--text-muted)">Nessuna pagina aggiunta. Scegli un PDF qui sopra e premi "+ Aggiungi Pagine".</div>`;
    return;
  }

  listEl.innerHTML = state.draftSetlistItems
    .map((it, idx) => {
      const sc = state.scores.find((s) => s.id === it.scoreId);
      return `<div class="p-2.5 rounded-xl border flex items-center justify-between gap-2 mono-surface">
      <div class="min-w-0 flex-1"><div class="text-xs font-bold truncate">${idx + 1}. ${escapeHtml(it.pieceTitle || (sc ? sc.title : 'PDF'))}</div><div class="text-[11px] truncate" style="color: var(--text-muted)">${escapeHtml(sc ? sc.title : '')} &bull; Pag. ${it.fromPage}–${it.toPage}</div></div>
      <div class="flex items-center gap-1 shrink-0">
        <button type="button" data-sl-up="${idx}" ${idx === 0 ? 'disabled' : ''} class="mono-btn px-2 py-1 rounded text-xs font-bold">&uarr;</button>
        <button type="button" data-sl-down="${idx}" ${idx === state.draftSetlistItems.length - 1 ? 'disabled' : ''} class="mono-btn px-2 py-1 rounded text-xs font-bold">&darr;</button>
        <button type="button" data-sl-rem="${idx}" class="mono-btn px-2 py-1 rounded text-xs font-bold">&times;</button>
      </div>
    </div>`;
    })
    .join('');

  listEl.querySelectorAll('[data-sl-up]').forEach((b) =>
    b.addEventListener('click', () => {
      const i = parseInt(b.dataset.slUp, 10);
      if (i <= 0) return;
      [state.draftSetlistItems[i - 1], state.draftSetlistItems[i]] = [
        state.draftSetlistItems[i],
        state.draftSetlistItems[i - 1]
      ];
      renderSetlistEditorItems();
    })
  );

  listEl.querySelectorAll('[data-sl-down]').forEach((b) =>
    b.addEventListener('click', () => {
      const i = parseInt(b.dataset.slDown, 10);
      if (i >= state.draftSetlistItems.length - 1) return;
      [state.draftSetlistItems[i + 1], state.draftSetlistItems[i]] = [
        state.draftSetlistItems[i],
        state.draftSetlistItems[i + 1]
      ];
      renderSetlistEditorItems();
    })
  );

  listEl.querySelectorAll('[data-sl-rem]').forEach((b) =>
    b.addEventListener('click', () => {
      state.draftSetlistItems.splice(parseInt(b.dataset.slRem, 10), 1);
      renderSetlistEditorItems();
    })
  );
}

export async function openSetlistEditor(setlistId, prefillScoreId, prefillPage) {
  if (!state.scores.length) {
    showToast('Carica almeno un PDF prima di creare una scaletta');
    return;
  }
  const existing = setlistId ? state.setlists.find((s) => s.id === setlistId) : null;
  state.editingSetlistId = existing ? existing.id : null;
  state.draftSetlistItems = existing ? JSON.parse(JSON.stringify(existing.items || [])) : [];

  document.getElementById('setlist-editor-heading').textContent = existing
    ? 'Modifica Scaletta Concerto'
    : 'Nuova Scaletta Concerto';
  document.getElementById('setlist-name-input').value = existing
    ? existing.name
    : `Concerto ${state.setlists.length + 1}`;

  const selectEl = document.getElementById('setlist-add-score');
  selectEl.innerHTML =
    `<option value="">Seleziona uno spartito PDF...</option>` +
    state.scores.map((s) => `<option value="${s.id}">${escapeHtml(s.title)}</option>`).join('');
  document.getElementById('setlist-selected-pdf-pages').textContent = '';
  document.getElementById('setlist-add-piece-title').value = '';

  if (prefillScoreId) {
    selectEl.value = prefillScoreId;
    const p = prefillPage || 1;
    document.getElementById('setlist-add-from').value = p;
    document.getElementById('setlist-add-to').value = p;
  } else {
    document.getElementById('setlist-add-from').value = 1;
    document.getElementById('setlist-add-to').value = 1;
  }

  renderSetlistEditorItems();
  openModal('modal-setlist-editor');
}

export async function openSetlistInReader(setlistId, startVirtualPage) {
  const sl = state.setlists.find((s) => s.id === setlistId);
  if (!sl) return;

  const viewLibrary = document.getElementById('view-library');
  const viewReader = document.getElementById('view-reader');
  viewLibrary.style.display = 'none';
  viewReader.style.display = 'flex';
  focusReaderPedalInput();

  try {
    const vPages = [];
    for (const it of sl.items || []) {
      const sc = state.scores.find((s) => s.id === it.scoreId);
      if (!sc) continue;
      const pdf = await loadPdfDocumentForScore(sc);
      const from = Math.min(Math.max(1, it.fromPage || 1), pdf.numPages);
      const to = Math.min(Math.max(from, it.toPage || from), pdf.numPages);
      for (let p = from; p <= to; p++) {
        vPages.push({ scoreId: sc.id, score: sc, realPage: p, pieceTitle: it.pieceTitle || sc.title });
      }
    }
    if (!vPages.length) {
      viewReader.style.display = 'none';
      viewLibrary.style.display = 'flex';
      showToast('Nessuna pagina valida nella scaletta');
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
    await renderCurrentPage();
  } catch (err) {
    console.error('Errore apertura scaletta:', err);
    viewReader.style.display = 'none';
    viewLibrary.style.display = 'flex';
    showToast('Impossibile aprire la scaletta');
  }
}

export function initSetlists({ refreshLibraryData, renderLibraryUI, setMobileSidebarOpen }) {
  refreshLibraryDataFn = refreshLibraryData;
  renderLibraryUIFn = renderLibraryUI;
  setMobileSidebarOpenFn = setMobileSidebarOpen;

  document.getElementById('btn-nav-setlists').addEventListener('click', () => {
    state.activeFilter = 'setlists';
    if (renderLibraryUIFn) renderLibraryUIFn();
  });

  document.getElementById('btn-new-setlist-sidebar').addEventListener('click', () => {
    if (setMobileSidebarOpenFn) setMobileSidebarOpenFn(false);
    openSetlistEditor(null);
  });

  document.getElementById('btn-new-setlist-main').addEventListener('click', () => openSetlistEditor(null));

  document.getElementById('setlist-add-score').addEventListener('change', async (e) => {
    const sc = state.scores.find((s) => s.id === e.target.value);
    const infoEl = document.getElementById('setlist-selected-pdf-pages');
    if (!sc) {
      infoEl.textContent = '';
      return;
    }
    try {
      const pdf = await loadPdfDocumentForScore(sc);
      infoEl.textContent = `${pdf.numPages} pagine nel PDF`;
      document.getElementById('setlist-add-from').max = pdf.numPages;
      document.getElementById('setlist-add-to').max = pdf.numPages;
      document.getElementById('setlist-add-from').value = 1;
      document.getElementById('setlist-add-to').value = pdf.numPages;
    } catch (err) {
      infoEl.textContent = '';
    }
  });

  document.getElementById('btn-setlist-add-item').addEventListener('click', () => {
    const sc = state.scores.find((s) => s.id === document.getElementById('setlist-add-score').value);
    if (!sc) {
      showToast('Seleziona prima uno spartito PDF');
      return;
    }
    const fromPage = Math.max(1, parseInt(document.getElementById('setlist-add-from').value, 10) || 1);
    const toPage = Math.max(fromPage, parseInt(document.getElementById('setlist-add-to').value, 10) || fromPage);
    state.draftSetlistItems.push({
      id: 'sli_' + Date.now() + '_' + Math.random().toString(36).slice(2, 6),
      scoreId: sc.id,
      fromPage,
      toPage,
      pieceTitle: document.getElementById('setlist-add-piece-title').value.trim()
    });
    document.getElementById('setlist-add-piece-title').value = '';
    renderSetlistEditorItems();
  });

  async function persistDraftSetlist() {
    const name = document.getElementById('setlist-name-input').value.trim() || 'Scaletta Concerto';
    if (!state.draftSetlistItems.length) {
      showToast('Aggiungi almeno un brano alla scaletta');
      return null;
    }
    const slObj = {
      id: state.editingSetlistId || 'setlist_' + Date.now(),
      name,
      items: state.draftSetlistItems,
      updatedAt: Date.now()
    };
    await dbPut('setlists', slObj);
    markBackupDirty(true);
    await autoSyncDirectoryIfConnected();
    if (refreshLibraryDataFn) await refreshLibraryDataFn();
    return slObj;
  }

  document.getElementById('btn-setlist-save').addEventListener('click', async () => {
    const saved = await persistDraftSetlist();
    if (!saved) return;
    closeAllModals();
    state.activeFilter = `setlist:${saved.id}`;
    if (renderLibraryUIFn) renderLibraryUIFn();
    showToast(`Scaletta "${saved.name}" salvata`);
  });

  document.getElementById('btn-setlist-save-play').addEventListener('click', async () => {
    const saved = await persistDraftSetlist();
    if (!saved) return;
    closeAllModals();
    await openSetlistInReader(saved.id, 1);
  });
}
