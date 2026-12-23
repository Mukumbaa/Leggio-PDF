import { state, normalizeText, escapeHtml, isIPadOS } from '../state.js';
import { dbPut, dbGetAll, dbDelete } from '../db.js';
import { markBackupDirty, openModal, closeAllModals, openPromptModal, openConfirmModal, showToast } from '../ui.js';
import { autoSyncDirectoryIfConnected } from '../backup.js';
import { openScoreInReader, evictScoreFromPageRenderCache } from '../reader.js';
import {
  countSetlistVirtualPages,
  renderSetlistsOverview,
  renderSetlistDetailView,
  openSetlistEditor,
  openSetlistEditorWithBatchScores
} from '../setlists.js';

let refreshLibraryDataFn = null;

let lastRenderedViewKey = null;

function resetLibraryScrollTop() {
  const mainEl = document.querySelector('#view-library main');
  if (!mainEl) return;
  mainEl.style.overflowY = 'hidden';
  mainEl.scrollTop = 0;
  void mainEl.offsetHeight;
  mainEl.style.overflowY = '';
  mainEl.scrollTop = 0;
  requestAnimationFrame(() => {
    mainEl.scrollTop = 0;
  });
}

let activeTagsScoreIds = [];
let draftTags = [];
let tagsModalBound = false;

let isBatchTagsMode = false;
let multiSelectMode = false;
let lastMultiSelectFilter = null;
const selectedScoreIds = new Set();
let currentVisibleScoreIds = [];
let batchBarBound = false;

function matchesScoreSearchQuery(s, q) {
  const tokens = q.split(/\s+/).filter(Boolean);
  if (!tokens.length) return true;
  const folder = state.folders.find((f) => f.id === s.folderId);
  const labelsText = Object.values(s.bookmarkLabels || {}).join(' ');
  const cleanTags = (s.tags || []).map((t) => normalizeTagLabel(t)).filter(Boolean);
  const normTags = cleanTags.map((t) => normalizeText(t));
  const fullHaystack = normalizeText(
    `${s.title} ${s.fileName || ''} ${folder ? folder.name : ''} ${labelsText} ${cleanTags.join(' ')}`
  );

  for (const tok of tokens) {
    if (tok.startsWith('#')) {
      const tagNeedle = tok.slice(1);
      if (!tagNeedle) {
        if (!normTags.length) return false;
      } else if (!normTags.some((nt) => nt.includes(tagNeedle))) {
        return false;
      }
    } else if (!fullHaystack.includes(tok)) {
      return false;
    }
  }
  return true;
}

function syncBatchBarUI() {
  const toggleBtn = document.getElementById('btn-toggle-multi-select');
  const barEl = document.getElementById('library-batch-bar');
  const countEl = document.getElementById('batch-selected-count');
  const tagBtn = document.getElementById('btn-batch-tag');
  const moveSel = document.getElementById('batch-move-select');
  const slBtn = document.getElementById('btn-batch-add-setlist');
  const delBtn = document.getElementById('btn-batch-delete');

  if (toggleBtn) {
    const canShow =
      state.activeFilter !== 'setlists' &&
      !state.activeFilter.startsWith('setlist:') &&
      (currentVisibleScoreIds.length > 0 || multiSelectMode);
    toggleBtn.style.display = canShow ? 'inline-flex' : 'none';
    toggleBtn.textContent = multiSelectMode ? 'Done' : 'Select';
    toggleBtn.classList.toggle('mono-btn-solid', multiSelectMode);
    toggleBtn.classList.toggle('mono-btn', !multiSelectMode);
  }

  if (!barEl) return;
  if (!multiSelectMode) {
    barEl.style.display = 'none';
    return;
  }

  barEl.style.display = 'flex';
  const count = selectedScoreIds.size;
  if (countEl) countEl.textContent = `${count} selected`;

  const disabled = count === 0;
  if (tagBtn) tagBtn.disabled = disabled;
  if (slBtn) slBtn.disabled = disabled;
  if (delBtn) delBtn.disabled = disabled;
  if (moveSel) {
    moveSel.disabled = disabled;
    let opts = `<option value="__prompt__" selected>Move to folder…</option><option value="">Uncategorized</option>`;
    for (const f of state.folders) {
      opts += `<option value="${f.id}">${escapeHtml(f.name)}</option>`;
    }
    moveSel.innerHTML = opts;
    moveSel.value = '__prompt__';
  }
}

function bindBatchBarEvents() {
  if (batchBarBound) return;
  batchBarBound = true;

  document.getElementById('btn-toggle-multi-select')?.addEventListener('click', () => {
    multiSelectMode = !multiSelectMode;
    if (!multiSelectMode) selectedScoreIds.clear();
    renderLibraryUI();
  });

  document.getElementById('btn-batch-select-all')?.addEventListener('click', () => {
    currentVisibleScoreIds.forEach((id) => selectedScoreIds.add(id));
    renderLibraryUI();
  });

  document.getElementById('btn-batch-select-none')?.addEventListener('click', () => {
    selectedScoreIds.clear();
    renderLibraryUI();
  });

  document.getElementById('btn-batch-tag')?.addEventListener('click', () => {
    const targets = state.scores.filter((s) => selectedScoreIds.has(s.id));
    if (targets.length) openBatchTagsModal(targets);
  });

  document.getElementById('batch-move-select')?.addEventListener('change', async (e) => {
    const val = e.target.value;
    if (val === '__prompt__') return;
    const targetFolderId = val || null;
    const targets = state.scores.filter((s) => selectedScoreIds.has(s.id));
    if (!targets.length) return;

    const now = Date.now();
    let changed = 0;
    for (const sc of targets) {
      if ((sc.folderId || null) !== targetFolderId) {
        sc.folderId = targetFolderId;
        sc.updatedAt = now;
        await dbPut('scores', sc);
        changed++;
      }
    }
    multiSelectMode = false;
    selectedScoreIds.clear();
    if (changed > 0) {
      markBackupDirty(true);
      await autoSyncDirectoryIfConnected();
    }
    if (refreshLibraryDataFn) await refreshLibraryDataFn();
    else renderLibraryUI();
    showToast(`Moved ${targets.length} ${targets.length === 1 ? 'score' : 'scores'}`);
  });

  document.getElementById('btn-batch-add-setlist')?.addEventListener('click', async () => {
    const targets = state.scores.filter((s) => selectedScoreIds.has(s.id));
    if (!targets.length) return;
    multiSelectMode = false;
    selectedScoreIds.clear();
    renderLibraryUI();
    await openSetlistEditorWithBatchScores(targets);
  });

  document.getElementById('btn-batch-delete')?.addEventListener('click', () => {
    const targets = state.scores.filter((s) => selectedScoreIds.has(s.id));
    if (!targets.length) return;
    const count = targets.length;
    openConfirmModal(
      `Delete ${count} ${count === 1 ? 'Score' : 'Scores'}`,
      `Remove ${count} selected ${count === 1 ? 'score' : 'scores'} from your browser library?`,
      async () => {
        const delIds = new Set(targets.map((s) => s.id));
        const allAnns = await dbGetAll('annotations');
        for (const sc of targets) {
          await dbDelete('scores', sc.id);
          state.pdfCache.delete(sc.id);
          evictScoreFromPageRenderCache(sc.id);
          if (state.currentScore && state.currentScore.id === sc.id) {
            state.currentScore = null;
            state.pdfDoc = null;
          }
        }
        for (const ann of allAnns) {
          if (ann && delIds.has(ann.scoreId)) {
            await dbDelete('annotations', ann.key);
          }
        }
        multiSelectMode = false;
        selectedScoreIds.clear();
        markBackupDirty(true);
        await autoSyncDirectoryIfConnected();
        if (refreshLibraryDataFn) await refreshLibraryDataFn();
        showToast(`${count} ${count === 1 ? 'score' : 'scores'} deleted`);
      }
    );
  });
}

function normalizeTagLabel(raw) {
  return String(raw || '').trim().replace(/^#+/, '').replace(/\s+/g, ' ').trim();
}

function collectLibraryTags() {
  const tagMap = new Map();
  for (const sc of state.scores) {
    const seenInScore = new Set();
    for (const raw of sc.tags || []) {
      const label = normalizeTagLabel(raw);
      const norm = normalizeText(label);
      if (!label || !norm || seenInScore.has(norm)) continue;
      seenInScore.add(norm);
      const entry = tagMap.get(norm);
      if (entry) entry.count++;
      else tagMap.set(norm, { label, count: 1 });
    }
  }
  return Array.from(tagMap.entries())
    .map(([norm, info]) => ({ norm, label: info.label, count: info.count }))
    .sort((a, b) => a.label.localeCompare(b.label));
}

function addTagToDraft(raw) {
  const label = normalizeTagLabel(raw);
  const norm = normalizeText(label);
  if (!label || !norm) return false;
  if (draftTags.some((t) => normalizeText(t) === norm)) return false;
  draftTags.push(label);
  return true;
}

function renderTagsModalBody() {
  const assignedEl = document.getElementById('tags-modal-assigned');
  const suggWrapEl = document.getElementById('tags-modal-suggestions-wrap');
  const suggEl = document.getElementById('tags-modal-suggestions');
  if (!assignedEl || !suggWrapEl || !suggEl) return;

  if (!draftTags.length) {
    assignedEl.innerHTML = `<span class="text-xs" style="color: var(--text-muted)">${
      isBatchTagsMode
        ? 'Pick or type tags below to add to the selected scores.'
        : 'No tags assigned yet.'
    }</span>`;
  } else {
    assignedEl.innerHTML = draftTags
      .map(
        (t, idx) =>
          `<button type="button" data-remove-draft-tag="${idx}" class="mono-btn-solid px-2.5 py-1 rounded-full text-xs font-semibold flex items-center gap-1.5" title="Remove tag"><span>#${escapeHtml(t)}</span><span class="opacity-80">&times;</span></button>`
      )
      .join('');
    assignedEl.querySelectorAll('[data-remove-draft-tag]').forEach((btn) => {
      btn.addEventListener('click', () => {
        const idx = parseInt(btn.dataset.removeDraftTag, 10);
        if (idx >= 0 && idx < draftTags.length) {
          draftTags.splice(idx, 1);
          renderTagsModalBody();
        }
      });
    });
  }

  const draftNormSet = new Set(draftTags.map((t) => normalizeText(t)));
  const suggestions = collectLibraryTags().filter((tg) => !draftNormSet.has(tg.norm));

  if (!suggestions.length) {
    suggWrapEl.style.display = 'none';
    suggEl.innerHTML = '';
  } else {
    suggWrapEl.style.display = 'block';
    suggEl.innerHTML = suggestions
      .map(
        (tg) =>
          `<button type="button" data-add-sugg-tag="${escapeHtml(tg.label)}" class="mono-btn px-2.5 py-1 rounded-full text-xs font-semibold">+ #${escapeHtml(tg.label)} <span class="opacity-60">(${tg.count})</span></button>`
      )
      .join('');
    suggEl.querySelectorAll('[data-add-sugg-tag]').forEach((btn) => {
      btn.addEventListener('click', () => {
        if (addTagToDraft(btn.dataset.addSuggTag)) {
          renderTagsModalBody();
        }
      });
    });
  }
}

function bindTagsModalEvents() {
  if (tagsModalBound) return;
  tagsModalBound = true;

  const form = document.getElementById('tags-modal-form');
  const input = document.getElementById('tags-modal-input');
  const saveBtn = document.getElementById('btn-tags-save');
  const modal = document.getElementById('modal-tags');

  form?.addEventListener('submit', (e) => {
    e.preventDefault();
    if (!input) return;
    addTagToDraft(input.value);
    input.value = '';
    renderTagsModalBody();
    input.focus();
  });

  input?.addEventListener('keydown', (e) => {
    if (e.key === 'Escape') {
      e.preventDefault();
      closeAllModals();
    }
  });

  saveBtn?.addEventListener('click', async () => {
    const targets = state.scores.filter((s) => activeTagsScoreIds.includes(s.id));
    if (!targets.length) {
      closeAllModals();
      return;
    }
    if (input && input.value.trim()) {
      addTagToDraft(input.value);
      input.value = '';
    }

    if (isBatchTagsMode) {
      if (draftTags.length) {
        const now = Date.now();
        let changedCount = 0;
        for (const sc of targets) {
          const existing = (sc.tags || []).map((t) => normalizeTagLabel(t)).filter(Boolean);
          const seen = new Set(existing.map((t) => normalizeText(t)));
          let addedHere = false;
          for (const dt of draftTags) {
            const norm = normalizeText(dt);
            if (!seen.has(norm)) {
              seen.add(norm);
              existing.push(dt);
              addedHere = true;
            }
          }
          if (addedHere) {
            sc.tags = existing;
            sc.updatedAt = now;
            await dbPut('scores', sc);
            changedCount++;
          }
        }
        multiSelectMode = false;
        selectedScoreIds.clear();
        if (changedCount > 0) {
          markBackupDirty(true);
          await autoSyncDirectoryIfConnected();
        }
        if (refreshLibraryDataFn) await refreshLibraryDataFn();
        else renderLibraryUI();
        showToast(
          changedCount > 0
            ? `Tags added to ${changedCount} ${changedCount === 1 ? 'score' : 'scores'}`
            : 'Selected scores already have these tags'
        );
      }
      activeTagsScoreIds = [];
      isBatchTagsMode = false;
      closeAllModals();
      return;
    }

    const sc = targets[0];
    const prevNorm = JSON.stringify((sc.tags || []).map((t) => normalizeText(t)));
    const nextNorm = JSON.stringify(draftTags.map((t) => normalizeText(t)));
    const prevRaw = JSON.stringify(sc.tags || []);
    const nextRaw = JSON.stringify(draftTags);

    if (prevNorm !== nextNorm || prevRaw !== nextRaw) {
      if (draftTags.length) sc.tags = [...draftTags];
      else delete sc.tags;
      sc.updatedAt = Date.now();
      await dbPut('scores', sc);
      markBackupDirty(true);
      await autoSyncDirectoryIfConnected();
      if (refreshLibraryDataFn) await refreshLibraryDataFn();
      showToast(draftTags.length ? 'Tags saved' : 'Tags cleared');
    }

    activeTagsScoreIds = [];
    closeAllModals();
  });

  window.addEventListener('keydown', (e) => {
    if (e.key === 'Escape' && modal && modal.style.display === 'block') {
      activeTagsScoreIds = [];
      isBatchTagsMode = false;
      closeAllModals();
    }
  });
}

function openScoreTagsModal(sc) {
  if (!sc) return;
  bindTagsModalEvents();
  isBatchTagsMode = false;
  activeTagsScoreIds = [sc.id];
  draftTags = (sc.tags || []).map((t) => normalizeTagLabel(t)).filter(Boolean);

  const titleEl = document.getElementById('tags-modal-score-title');
  const saveBtn = document.getElementById('btn-tags-save');
  const input = document.getElementById('tags-modal-input');
  if (titleEl) titleEl.textContent = sc.title;
  if (saveBtn) saveBtn.textContent = 'Save';
  if (input) input.value = '';

  renderTagsModalBody();
  openModal('modal-tags');
  if (!isIPadOS && input) {
    setTimeout(() => input.focus(), 40);
  }
}

function openBatchTagsModal(scoresList) {
  if (!scoresList || !scoresList.length) return;
  bindTagsModalEvents();
  isBatchTagsMode = true;
  activeTagsScoreIds = scoresList.map((s) => s.id);
  draftTags = [];

  const titleEl = document.getElementById('tags-modal-score-title');
  const saveBtn = document.getElementById('btn-tags-save');
  const input = document.getElementById('tags-modal-input');
  if (titleEl) titleEl.textContent = `Add tags to ${scoresList.length} selected scores`;
  if (saveBtn) saveBtn.textContent = 'Add Tags';
  if (input) input.value = '';

  renderTagsModalBody();
  openModal('modal-tags');
  if (!isIPadOS && input) {
    setTimeout(() => input.focus(), 40);
  }
}

export function setLibraryRefreshProvider(fn) {
  refreshLibraryDataFn = fn;
}

export function setMobileSidebarOpen(open) {
  const librarySidebar = document.getElementById('library-sidebar');
  const sidebarBackdrop = document.getElementById('sidebar-backdrop');
  if (open) {
    librarySidebar.classList.remove('-translate-x-full');
    sidebarBackdrop.style.display = 'block';
  } else {
    librarySidebar.classList.add('-translate-x-full');
    sidebarBackdrop.style.display = 'none';
  }
}

export function renderLibraryUI() {
  const viewKey = `${state.activeFilter}::${normalizeText(state.searchQuery)}`;
  if (viewKey !== lastRenderedViewKey) {
    lastRenderedViewKey = viewKey;
    resetLibraryScrollTop();
  }

  bindBatchBarEvents();
  if (state.activeFilter !== lastMultiSelectFilter) {
    lastMultiSelectFilter = state.activeFilter;
    multiSelectMode = false;
    selectedScoreIds.clear();
  }
  const existingScoreIds = new Set(state.scores.map((s) => s.id));
  for (const sid of Array.from(selectedScoreIds)) {
    if (!existingScoreIds.has(sid)) selectedScoreIds.delete(sid);
  }

  const recentScores = state.scores
    .filter((s) => Number(s.lastOpenedAt) > 0)
    .sort((a, b) => (b.lastOpenedAt || 0) - (a.lastOpenedAt || 0))
    .slice(0, 15);

  document.getElementById('count-all').textContent = state.scores.length;
  const recentCountEl = document.getElementById('count-recent');
  if (recentCountEl) recentCountEl.textContent = recentScores.length;
  document.getElementById('count-favorites').textContent = state.scores.filter(
    (s) => (s.bookmarks || []).length > 0
  ).length;
  document.getElementById('count-uncategorized').textContent = state.scores.filter((s) => !s.folderId).length;
  document.getElementById('header-setlists-count').textContent = state.setlists.length;

  const resumeBtn = document.getElementById('btn-resume-active');
  if (state.activeSetlist || state.currentScore) {
    resumeBtn.style.display = 'block';
    resumeBtn.textContent = state.activeSetlist
      ? `Resume: ${state.activeSetlist.name}`
      : `Resume: ${state.currentScore.title}`;
  } else {
    resumeBtn.style.display = 'none';
  }

  document.querySelectorAll('.nav-folder-btn').forEach((btn) => {
    const active = btn.dataset.filter === state.activeFilter;
    btn.classList.toggle('mono-btn-solid', active);
    btn.classList.toggle('mono-btn', !active);
  });

  const setlistsSidebarEl = document.getElementById('custom-setlists-list');
  if (!state.setlists.length) {
    setlistsSidebarEl.innerHTML = `<div class="px-3 py-1.5 text-[11px]" style="color: var(--text-muted)">No setlists created</div>`;
  } else {
    setlistsSidebarEl.innerHTML = state.setlists
      .map((sl) => {
        const active = state.activeFilter === `setlist:${sl.id}`;
        return `<button type="button" data-select-setlist="${sl.id}" class="w-full px-3 py-2 rounded-lg text-xs font-medium flex items-center justify-between transition ${
          active ? 'mono-btn-solid' : 'mono-btn'
        }"><span class="truncate pr-2">${escapeHtml(sl.name)}</span><span class="text-[10px] font-bold px-1.5 py-0.5 rounded-full shrink-0">${countSetlistVirtualPages(sl)}p</span></button>`;
      })
      .join('');
    setlistsSidebarEl.querySelectorAll('[data-select-setlist]').forEach((btn) => {
      btn.addEventListener('click', () => {
        state.activeFilter = `setlist:${btn.dataset.selectSetlist}`;
        setMobileSidebarOpen(false);
        renderLibraryUI();
      });
    });
  }

  const foldersSidebarEl = document.getElementById('custom-folders-list');
  if (!state.folders.length) {
    foldersSidebarEl.innerHTML = `<div class="px-3 py-1.5 text-[11px]" style="color: var(--text-muted)">No folders</div>`;
  } else {
    foldersSidebarEl.innerHTML = state.folders
      .map((f) => {
        const active = state.activeFilter === f.id;
        const count = state.scores.filter((s) => s.folderId === f.id).length;
        return `<button type="button" data-select-folder="${f.id}" data-drop-folder="${f.id}" class="folder-drop-target w-full px-3 py-2 rounded-lg text-xs font-medium flex items-center justify-between transition ${
          active ? 'mono-btn-solid' : 'mono-btn'
        }"><span class="truncate pr-2 flex items-center gap-2"><svg class="w-3.5 h-3.5 shrink-0" fill="none" stroke="currentColor" stroke-width="2" viewBox="0 0 24 24"><path stroke-linecap="round" stroke-linejoin="round" d="M2.25 12.75V12A2.25 2.25 0 014.5 9.75h15A2.25 2.25 0 0121.75 12v.75m-8.69-6.44l-2.12-2.12a1.5 1.5 0 00-1.061-.44H4.5A2.25 2.25 0 002.25 6v12a2.25 2.25 0 002.25 2.25h15A2.25 2.25 0 0021.75 18V9a2.25 2.25 0 00-2.25-2.25h-5.379a1.5 1.5 0 01-1.06-.44z" /></svg><span class="truncate">${escapeHtml(f.name)}</span></span><span class="text-[10px] font-bold px-1.5 py-0.5 rounded-full shrink-0">${count}</span></button>`;
      })
      .join('');
    foldersSidebarEl.querySelectorAll('[data-select-folder]').forEach((btn) => {
      btn.addEventListener('click', () => {
        state.activeFilter = btn.dataset.selectFolder;
        setMobileSidebarOpen(false);
        renderLibraryUI();
      });
    });
  }
  bindFolderDropTargets();

  const allTags = collectLibraryTags();
  const tagsSectionEl = document.getElementById('sidebar-tags-section');
  const tagsListEl = document.getElementById('custom-tags-list');
  if (tagsSectionEl && tagsListEl) {
    if (!allTags.length) {
      tagsSectionEl.style.display = 'none';
      tagsListEl.innerHTML = '';
    } else {
      tagsSectionEl.style.display = 'block';
      tagsListEl.innerHTML = allTags
        .map((tg) => {
          const active = state.activeFilter === `tag:${tg.norm}`;
          return `<button type="button" data-select-tag="${escapeHtml(tg.norm)}" class="w-full px-3 py-2 rounded-lg text-xs font-medium flex items-center justify-between transition ${
            active ? 'mono-btn-solid' : 'mono-btn'
          }"><span class="truncate pr-2"># ${escapeHtml(tg.label)}</span><span class="text-[10px] font-bold px-1.5 py-0.5 rounded-full shrink-0">${tg.count}</span></button>`;
        })
        .join('');
      tagsListEl.querySelectorAll('[data-select-tag]').forEach((btn) => {
        btn.addEventListener('click', () => {
          state.activeFilter = `tag:${btn.dataset.selectTag}`;
          setMobileSidebarOpen(false);
          renderLibraryUI();
        });
      });
    }
  }

  const titleEl = document.getElementById('library-section-title');
  const subEl = document.getElementById('library-section-subtitle');
  const folderActions = document.getElementById('active-folder-actions');
  const setlistActions = document.getElementById('active-setlist-actions');
  const contentArea = document.getElementById('library-content-area');
  folderActions.style.display = 'none';
  setlistActions.style.display = 'none';

  if (state.activeFilter === 'setlists') {
    currentVisibleScoreIds = [];
    syncBatchBarUI();
    titleEl.textContent = 'Concert Setlists';
    subEl.textContent = `${state.setlists.length} saved ${state.setlists.length === 1 ? 'setlist' : 'setlists'}`;
    setlistActions.style.display = 'flex';
    renderSetlistsOverview(contentArea);
    return;
  }

  if (state.activeFilter.startsWith('setlist:')) {
    const sl = state.setlists.find((x) => x.id === state.activeFilter.slice('setlist:'.length));
    if (!sl) {
      state.activeFilter = 'setlists';
      renderLibraryUI();
      return;
    }
    currentVisibleScoreIds = [];
    syncBatchBarUI();
    titleEl.textContent = sl.name;
    subEl.textContent = `${countSetlistVirtualPages(sl)} total pages from ${(sl.items || []).length} sections`;
    renderSetlistDetailView(contentArea, sl);
    return;
  }

  const q = normalizeText(state.searchQuery);
  let filtered = state.scores.slice();

  if (state.activeFilter === 'recent') {
    titleEl.textContent = 'Recent scores';
    filtered = recentScores;
  } else if (state.activeFilter === 'favorites') {
    titleEl.textContent = 'With favorite pages';
    filtered = filtered.filter((s) => (s.bookmarks || []).length > 0);
  } else if (state.activeFilter === 'uncategorized') {
    titleEl.textContent = 'Uncategorized';
    filtered = filtered.filter((s) => !s.folderId);
  } else if (state.activeFilter.startsWith('tag:')) {
    const targetNorm = state.activeFilter.slice('tag:'.length);
    const tagMeta = allTags.find((t) => t.norm === targetNorm);
    if (!tagMeta) {
      state.activeFilter = 'all';
      titleEl.textContent = 'All scores';
    } else {
      titleEl.textContent = `# ${tagMeta.label}`;
      filtered = filtered.filter((s) =>
        (s.tags || []).some((t) => normalizeText(normalizeTagLabel(t)) === targetNorm)
      );
    }
  } else if (state.activeFilter !== 'all') {
    const folder = state.folders.find((f) => f.id === state.activeFilter);
    if (folder) {
      titleEl.textContent = folder.name;
      folderActions.style.display = 'flex';
      filtered = filtered.filter((s) => s.folderId === folder.id);
    } else {
      state.activeFilter = 'all';
      titleEl.textContent = 'All scores';
    }
  } else {
    titleEl.textContent = 'All scores';
  }

  if (q) {
    filtered = filtered.filter((s) => matchesScoreSearchQuery(s, q));
  }

  currentVisibleScoreIds = filtered.map((s) => s.id);
  syncBatchBarUI();

  subEl.textContent = `${filtered.length} ${filtered.length === 1 ? 'score' : 'scores'}`;

  if (!filtered.length) {
    contentArea.innerHTML = `<div class="rounded-2xl border p-8 text-center mono-surface"><div class="text-sm font-bold">No scores found</div><p class="text-xs mt-1.5 max-w-md mx-auto" style="color: var(--text-muted)">${
      q
        ? 'Try changing your search term.'
        : state.activeFilter === 'recent'
          ? 'Scores you open directly from the library will appear here.'
          : 'Use "Import Folder" or "Load PDF" at the top to add your sheet music.'
    }</p></div>`;
    return;
  }

  if (state.activeFilter === 'all' && !q && state.folders.length > 0) {
    let html = '';
    for (const folder of state.folders) {
      const groupScores = filtered.filter((s) => s.folderId === folder.id);
      if (!groupScores.length) continue;
      const collapsed = state.collapsedFolders.has(folder.id);
      html += `<section class="space-y-3"><button type="button" data-toggle-collapse="${folder.id}" class="w-full flex items-center justify-between py-1.5 px-2 rounded-lg hover:opacity-80 text-left"><div class="flex items-center gap-2"><span class="text-xs font-bold">${
        collapsed ? '&#9654;' : '&#9660;'
      }</span><h3 class="text-sm font-bold uppercase tracking-wider">${escapeHtml(folder.name)}</h3><span class="text-xs px-2 py-0.5 rounded-full mono-subtle">${
        groupScores.length
      }</span></div></button>${collapsed ? '' : renderScoreCardsGrid(groupScores)}</section>`;
    }
    const uncategorizedScores = filtered.filter((s) => !s.folderId);
    if (uncategorizedScores.length > 0) {
      html += `<section class="space-y-3"><div class="flex items-center gap-2 py-1.5 px-2"><h3 class="text-sm font-bold uppercase tracking-wider" style="color: var(--text-muted)">Uncategorized</h3><span class="text-xs px-2 py-0.5 rounded-full mono-subtle">${uncategorizedScores.length}</span></div>${renderScoreCardsGrid(uncategorizedScores)}</section>`;
    }
    contentArea.innerHTML = html;
    contentArea.querySelectorAll('[data-toggle-collapse]').forEach((btn) => {
      btn.addEventListener('click', () => {
        const fid = btn.dataset.toggleCollapse;
        if (state.collapsedFolders.has(fid)) state.collapsedFolders.delete(fid);
        else state.collapsedFolders.add(fid);
        renderLibraryUI();
      });
    });
  } else {
    contentArea.innerHTML = renderScoreCardsGrid(filtered);
  }

  bindScoreCardsEvents();
}

function renderScoreCardsGrid(scoresList) {
  const folderOptionsHtml = (selectedId) => {
    let opts = `<option value="" ${!selectedId ? 'selected' : ''}>Uncategorized</option>`;
    for (const f of state.folders) {
      opts += `<option value="${f.id}" ${selectedId === f.id ? 'selected' : ''}>${escapeHtml(f.name)}</option>`;
    }
    return opts;
  };

  return `<div class="grid grid-cols-1 sm:grid-cols-2 xl:grid-cols-3 gap-3.5">${scoresList
    .map((sc) => {
      const bmCount = (sc.bookmarks || []).length;
      const labelsPreview = Object.values(sc.bookmarkLabels || {}).filter(Boolean).slice(0, 2).join(', ');
      const cleanTags = (sc.tags || []).map((t) => normalizeTagLabel(t)).filter(Boolean);
      const isSelected = multiSelectMode && selectedScoreIds.has(sc.id);
      const tagsHtml = cleanTags.length
        ? `<div class="flex flex-wrap items-center gap-1 mt-2">${cleanTags
            .map((label) => {
              const norm = normalizeText(label);
              return multiSelectMode
                ? `<span class="px-2 py-0.5 rounded-full text-[10px] font-semibold mono-subtle">#${escapeHtml(label)}</span>`
                : `<button type="button" data-filter-tag="${escapeHtml(norm)}" class="px-2 py-0.5 rounded-full text-[10px] font-semibold mono-subtle hover:opacity-80 transition">#${escapeHtml(label)}</button>`;
            })
            .join('')}</div>`
        : '';

      if (multiSelectMode) {
        return `<article data-multi-card="${sc.id}" class="score-card rounded-xl border p-4 flex flex-col justify-between gap-3 cursor-pointer select-none transition" style="border-color: ${
          isSelected ? 'var(--text-primary)' : 'var(--border-line)'
        }; border-width: ${isSelected ? '2px' : '1px'}; background-color: ${
          isSelected ? 'var(--bg-subtle)' : 'var(--bg-surface)'
        };">
      <div class="flex items-start justify-between gap-2">
        <div class="flex-1 min-w-0">
          <h4 class="text-sm font-bold leading-snug line-clamp-2">${escapeHtml(sc.title)}</h4>
          <div class="flex flex-wrap items-center gap-2 mt-1.5 text-[11px]" style="color: var(--text-muted)">
            <span>Last page ${sc.lastPage || 1}</span>${bmCount > 0 ? `<span>&bull; &#9733; ${bmCount}</span>` : ''}
          </div>
          ${tagsHtml}
        </div>
        <span data-multi-check class="w-6 h-6 rounded-full border flex items-center justify-center text-xs font-bold shrink-0 ${
          isSelected ? 'mono-btn-solid' : 'mono-surface'
        }">${isSelected ? '&#10003;' : ''}</span>
      </div>
    </article>`;
      }

      return `<article draggable="true" data-drag-score="${sc.id}" class="score-card rounded-xl border p-4 flex flex-col justify-between gap-3 mono-surface transition hover:border-neutral-400">
      <div class="flex items-start justify-between gap-2">
        <div class="flex-1 min-w-0">
          <button type="button" data-open-score="${sc.id}" class="text-left w-full min-w-0 group">
            <h4 class="text-sm font-bold leading-snug line-clamp-2 group-hover:underline">${escapeHtml(sc.title)}</h4>
            <div class="flex flex-wrap items-center gap-2 mt-1.5 text-[11px]" style="color: var(--text-muted)">
              <span>Last page ${sc.lastPage || 1}</span>${bmCount > 0 ? `<span>&bull; &#9733; ${bmCount} ${bmCount === 1 ? 'favorite' : 'favorites'}${labelsPreview ? ` (${escapeHtml(labelsPreview)})` : ''}</span>` : ''}
            </div>
          </button>
          ${tagsHtml}
        </div>
        <div class="flex items-center gap-1 shrink-0">
          <button type="button" data-edit-tags="${sc.id}" class="mono-btn p-1.5 rounded-lg text-xs" title="Edit tags">
            <svg class="w-4 h-4" fill="none" stroke="currentColor" stroke-width="2" viewBox="0 0 24 24"><path stroke-linecap="round" stroke-linejoin="round" d="M9.568 3H5.25A2.25 2.25 0 003 5.25v4.318c0 .597.237 1.17.659 1.591l9.581 9.581c.699.699 1.78.872 2.607.33a18.095 18.095 0 005.223-5.223c.542-.827.369-1.908-.33-2.607L11.16 3.66A2.25 2.25 0 009.568 3z" /><path stroke-linecap="round" stroke-linejoin="round" d="M6 6h.008v.008H6V6z" /></svg>
          </button>
          <button type="button" data-rename-score="${sc.id}" class="mono-btn p-1.5 rounded-lg text-xs" title="Rename score">
            <svg class="w-4 h-4" fill="none" stroke="currentColor" stroke-width="2" viewBox="0 0 24 24"><path stroke-linecap="round" stroke-linejoin="round" d="M16.862 4.487l1.687-1.688a1.875 1.875 0 112.652 2.652L6.832 19.82a4.5 4.5 0 01-1.897 1.13l-2.685.8.8-2.685a4.5 4.5 0 011.13-1.897L16.863 4.487zm0 0L19.5 7.125" /></svg>
          </button>
          <button type="button" data-delete-score="${sc.id}" class="mono-btn p-1.5 rounded-lg text-xs" title="Delete score">
            <svg class="w-4 h-4" fill="none" stroke="currentColor" stroke-width="2" viewBox="0 0 24 24"><path stroke-linecap="round" stroke-linejoin="round" d="M14.74 9l-.346 9m-4.788 0L9.26 9m9.968-3.21c.342.052.682.107 1.022.166m-1.022-.165L18.16 19.673a2.25 2.25 0 01-2.244 2.077H8.084a2.25 2.25 0 01-2.244-2.077L4.772 5.79m14.456 0a48.108 48.108 0 00-3.478-.397m-12 .562c.34-.059.68-.114 1.022-.165m0 0a48.11 48.11 0 013.478-.397m7.5 0v-.916c0-1.18-.91-2.164-2.09-2.201a51.964 51.964 0 00-3.32 0c-1.18.037-2.09 1.022-2.09 2.201v.916m7.5 0a48.667 48.667 0 00-7.5 0" /></svg>
          </button>
        </div>
      </div>
      <div class="pt-2.5 border-t flex items-center justify-between gap-2" style="border-color: var(--border-line)">
        <select data-move-score="${sc.id}" aria-label="Move to folder" class="text-[11px] px-2 py-1.5 rounded-lg border max-w-[145px] truncate focus:outline-none" style="background-color: var(--bg-subtle); border-color: var(--border-line); color: var(--text-primary)">${folderOptionsHtml(sc.folderId)}</select>
        <div class="flex items-center gap-1.5">
          <button type="button" data-add-score-setlist="${sc.id}" class="mono-btn px-2.5 py-1.5 rounded-lg text-[11px] font-semibold" title="Add to a Setlist">+ Setlist</button>
          <button type="button" data-open-score="${sc.id}" class="mono-btn-solid px-3 py-1.5 rounded-lg text-xs font-semibold">Open</button>
        </div>
      </div>
    </article>`;
    })
    .join('')}</div>`;
}

function bindScoreCardsEvents() {
  if (multiSelectMode) {
    document.querySelectorAll('[data-multi-card]').forEach((card) => {
      card.addEventListener('click', () => {
        const sid = card.dataset.multiCard;
        if (selectedScoreIds.has(sid)) selectedScoreIds.delete(sid);
        else selectedScoreIds.add(sid);

        const isSel = selectedScoreIds.has(sid);
        card.style.borderColor = isSel ? 'var(--text-primary)' : 'var(--border-line)';
        card.style.borderWidth = isSel ? '2px' : '1px';
        card.style.backgroundColor = isSel ? 'var(--bg-subtle)' : 'var(--bg-surface)';
        const checkEl = card.querySelector('[data-multi-check]');
        if (checkEl) {
          checkEl.innerHTML = isSel ? '&#10003;' : '';
          checkEl.classList.toggle('mono-btn-solid', isSel);
          checkEl.classList.toggle('mono-surface', !isSel);
        }
        syncBatchBarUI();
      });
    });
    return;
  }

  document.querySelectorAll('[data-filter-tag]').forEach((btn) =>
    btn.addEventListener('click', (e) => {
      e.stopPropagation();
      state.activeFilter = `tag:${btn.dataset.filterTag}`;
      renderLibraryUI();
    })
  );
  document.querySelectorAll('[data-edit-tags]').forEach((btn) =>
    btn.addEventListener('click', () => {
      const sc = state.scores.find((s) => s.id === btn.dataset.editTags);
      if (sc) openScoreTagsModal(sc);
    })
  );
  document.querySelectorAll('[data-open-score]').forEach((btn) =>
    btn.addEventListener('click', () => openScoreInReader(btn.dataset.openScore))
  );
  document.querySelectorAll('[data-add-score-setlist]').forEach((btn) =>
    btn.addEventListener('click', () => openSetlistEditor(null, btn.dataset.addScoreSetlist, 1))
  );
  document.querySelectorAll('[data-rename-score]').forEach((btn) => {
    btn.addEventListener('click', () => {
      const sc = state.scores.find((s) => s.id === btn.dataset.renameScore);
      if (!sc) return;
      openPromptModal('Rename Score', 'Enter a new title for this score', sc.title, async (val) => {
        const newTitle = String(val || '').replace(/\.pdf$/i, '').trim();
        if (!newTitle || newTitle === sc.title) return;

        if (!sc.originalFileName) sc.originalFileName = sc.fileName || `${sc.title}.pdf`;
        sc.title = newTitle;
        sc.fileName = `${newTitle}.pdf`;
        sc.customTitle = true;

        if (sc.relativePath && sc.relativePath.includes('/')) {
          const dirPrefix = sc.relativePath.slice(0, sc.relativePath.lastIndexOf('/') + 1);
          sc.relativePath = `${dirPrefix}${newTitle}.pdf`;
        } else {
          sc.relativePath = `${newTitle}.pdf`;
        }

        sc.updatedAt = Date.now();
        await dbPut('scores', sc);
        if (state.currentScore && state.currentScore.id === sc.id) {
          state.currentScore.title = newTitle;
        }
        markBackupDirty(true);
        await autoSyncDirectoryIfConnected();
        if (refreshLibraryDataFn) await refreshLibraryDataFn();
        showToast('Score renamed');
      });
    });
  });
  document.querySelectorAll('[data-move-score]').forEach((sel) => {
    sel.addEventListener('change', async () => {
      const sc = state.scores.find((s) => s.id === sel.dataset.moveScore);
      if (!sc) return;
      sc.folderId = sel.value || null;
      sc.updatedAt = Date.now();
      await dbPut('scores', sc);
      markBackupDirty(true);
      await autoSyncDirectoryIfConnected();
      if (refreshLibraryDataFn) await refreshLibraryDataFn();
      showToast('Score moved');
    });
  });
  document.querySelectorAll('[data-drag-score]').forEach((card) =>
    card.addEventListener('dragstart', (e) => e.dataTransfer.setData('text/plain', card.dataset.dragScore))
  );
  document.querySelectorAll('[data-delete-score]').forEach((btn) => {
    btn.addEventListener('click', () => {
      const sc = state.scores.find((s) => s.id === btn.dataset.deleteScore);
      if (!sc) return;
      openConfirmModal(`Delete "${sc.title}"`, 'Remove this score from your browser library?', async () => {
        await dbDelete('scores', sc.id);
        const allAnns = await dbGetAll('annotations');
        for (const ann of allAnns) {
          if (ann && ann.scoreId === sc.id) {
            await dbDelete('annotations', ann.key);
          }
        }
        state.pdfCache.delete(sc.id);
        evictScoreFromPageRenderCache(sc.id);
        if (state.currentScore && state.currentScore.id === sc.id) {
          state.currentScore = null;
          state.pdfDoc = null;
        }
        markBackupDirty(true);
        await autoSyncDirectoryIfConnected();
        if (refreshLibraryDataFn) await refreshLibraryDataFn();
        showToast('Score deleted');
      });
    });
  });
}

function bindFolderDropTargets() {
  document.querySelectorAll('.folder-drop-target').forEach((target) => {
    target.addEventListener('dragover', (e) => {
      e.preventDefault();
      target.classList.add('drag-over');
    });
    target.addEventListener('dragleave', () => target.classList.remove('drag-over'));
    target.addEventListener('drop', async (e) => {
      e.preventDefault();
      target.classList.remove('drag-over');
      const sc = state.scores.find((s) => s.id === e.dataTransfer.getData('text/plain'));
      if (!sc) return;
      sc.folderId = target.dataset.dropFolder || null;
      sc.updatedAt = Date.now();
      await dbPut('scores', sc);
      markBackupDirty(true);
      await autoSyncDirectoryIfConnected();
      if (refreshLibraryDataFn) await refreshLibraryDataFn();
      showToast('Score moved to folder');
    });
  });
}
