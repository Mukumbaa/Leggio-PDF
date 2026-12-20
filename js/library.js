import { state } from './state.js';
import { dbPut, dbGetAll } from './db.js';
import { markBackupDirty, openPromptModal, openConfirmModal, showToast } from './ui.js';
import { applyLightweightDbPayload, autoSyncDirectoryIfConnected, computePdfFingerprint } from './backup.js';
import { openScoreInReader } from './reader.js';
import { openSetlistInReader } from './setlists.js';
import { deduplicateScoresInDB, ensureFolderByName, handleImportedFileList } from './library/importer.js';
import { renderLibraryUI, setLibraryRefreshProvider, setMobileSidebarOpen } from './library/renderer.js';

export { ensureFolderByName, renderLibraryUI, setMobileSidebarOpen };

export async function refreshLibraryData({ skipPendingDb = false } = {}) {
  state.folders = (await dbGetAll('folders'))
    .filter((f) => f && !f.deleted)
    .sort((a, b) => a.name.localeCompare(b.name));
  let rawScores = await dbGetAll('scores');

  for (const sc of rawScores) {
    if (!sc.contentHash && sc.data) {
      sc.contentHash = await computePdfFingerprint(sc.data);
      await dbPut('scores', sc);
    }
  }

  if (await deduplicateScoresInDB(rawScores)) rawScores = await dbGetAll('scores');
  state.scores = rawScores.sort((a, b) => a.title.localeCompare(b.title));
  state.setlists = (await dbGetAll('setlists'))
    .filter((sl) => sl && !sl.deleted)
    .sort((a, b) => (b.updatedAt || 0) - (a.updatedAt || 0));

  if (!skipPendingDb) {
    try {
      const pendingStr = localStorage.getItem('leggio_pending_db');
      if (pendingStr && state.scores.length > 0) {
        localStorage.removeItem('leggio_pending_db');
        const stats = await applyLightweightDbPayload(JSON.parse(pendingStr));
        if (stats.matchedScores > 0) {
          state.folders = (await dbGetAll('folders'))
            .filter((f) => f && !f.deleted)
            .sort((a, b) => a.name.localeCompare(b.name));
          state.scores = (await dbGetAll('scores')).sort((a, b) => a.title.localeCompare(b.title));
          state.setlists = (await dbGetAll('setlists'))
            .filter((sl) => sl && !sl.deleted)
            .sort((a, b) => (b.updatedAt || 0) - (a.updatedAt || 0));
        }
      }
    } catch (err) {}
  }

  renderLibraryUI();
}

export function initLibrary() {
  setLibraryRefreshProvider(refreshLibraryData);

  const librarySidebar = document.getElementById('library-sidebar');
  const sidebarBackdrop = document.getElementById('sidebar-backdrop');
  const viewLibrary = document.getElementById('view-library');
  const viewReader = document.getElementById('view-reader');

  document.getElementById('btn-toggle-sidebar').addEventListener('click', () => {
    setMobileSidebarOpen(librarySidebar.classList.contains('-translate-x-full'));
  });
  sidebarBackdrop.addEventListener('click', () => setMobileSidebarOpen(false));

  const searchInput = document.getElementById('library-search-input');
  const clearSearchBtn = document.getElementById('btn-clear-search');
  searchInput.addEventListener('input', () => {
    state.searchQuery = searchInput.value;
    clearSearchBtn.style.display = state.searchQuery ? 'flex' : 'none';
    renderLibraryUI();
  });
  clearSearchBtn.addEventListener('click', () => {
    searchInput.value = '';
    state.searchQuery = '';
    clearSearchBtn.style.display = 'none';
    renderLibraryUI();
    searchInput.focus();
  });

  document.getElementById('btn-new-folder').addEventListener('click', () => {
    openPromptModal(
      'New Folder',
      'Enter folder name (e.g. Bach, Tarrega, Studies, Concerts)',
      '',
      async (val) => {
        const name = String(val || '').trim();
        if (!name) return;
        state.activeFilter = await ensureFolderByName(name);
        markBackupDirty(true);
        await autoSyncDirectoryIfConnected();
        await refreshLibraryData();
        showToast(`Folder "${name}" created`);
      }
    );
  });

  document.getElementById('btn-rename-current-folder').addEventListener('click', () => {
    const folder = state.folders.find((f) => f.id === state.activeFilter);
    if (!folder) return;
    openPromptModal('Rename Folder', 'Edit folder name', folder.name, async (val) => {
      const name = String(val || '').trim();
      if (!name || name === folder.name) return;
      const now = Date.now();
      folder.name = name;
      folder.updatedAt = now;
      await dbPut('folders', folder);
      for (const sc of state.scores) {
        if (sc.folderId === folder.id) {
          sc.updatedAt = now;
          await dbPut('scores', sc);
        }
      }
      markBackupDirty(true);
      await autoSyncDirectoryIfConnected();
      await refreshLibraryData();
      showToast('Folder renamed');
    });
  });

  document.getElementById('btn-delete-current-folder').addEventListener('click', () => {
    const folder = state.folders.find((f) => f.id === state.activeFilter);
    if (!folder) return;
    openConfirmModal(
      `Delete "${folder.name}"`,
      'The folder will be removed; scores inside will move to "Uncategorized".',
      async () => {
        const now = Date.now();
        for (const sc of state.scores) {
          if (sc.folderId === folder.id) {
            sc.folderId = null;
            sc.updatedAt = now;
            await dbPut('scores', sc);
          }
        }
        await dbPut('folders', {
          id: folder.id,
          name: folder.name,
          deleted: true,
          updatedAt: now
        });
        state.activeFilter = 'all';
        markBackupDirty(true);
        await autoSyncDirectoryIfConnected();
        await refreshLibraryData();
        showToast('Folder deleted');
      }
    );
  });

  const inputImportFiles = document.getElementById('input-import-files');
  const inputImportFolder = document.getElementById('input-import-folder');
  document.getElementById('btn-trigger-import-files').addEventListener('click', () => {
    inputImportFiles.value = '';
    inputImportFiles.click();
  });
  document.getElementById('btn-trigger-import-folder').addEventListener('click', () => {
    inputImportFolder.value = '';
    inputImportFolder.click();
  });
  inputImportFiles.addEventListener('change', async (e) =>
    handleImportedFileList(e.target.files, false, { onRefreshLibrary: refreshLibraryData })
  );
  inputImportFolder.addEventListener('change', async (e) =>
    handleImportedFileList(e.target.files, true, { onRefreshLibrary: refreshLibraryData })
  );

  document.querySelectorAll('.nav-folder-btn').forEach((btn) => {
    btn.addEventListener('click', () => {
      state.activeFilter = btn.dataset.filter;
      setMobileSidebarOpen(false);
      renderLibraryUI();
    });
  });

  document.getElementById('btn-resume-active').addEventListener('click', async () => {
    if (state.activeSetlist) {
      const freshSl = state.setlists.find((s) => s.id === state.activeSetlist.id);
      if (!freshSl) {
        state.activeSetlist = null;
        state.virtualPages = [];
        renderLibraryUI();
        showToast('Setlist no longer exists');
        return;
      }
      await openSetlistInReader(freshSl.id, state.pageNum || 1);
      return;
    }
    if (state.currentScore) {
      const freshSc = state.scores.find((s) => s.id === state.currentScore.id);
      if (!freshSc) {
        state.currentScore = null;
        renderLibraryUI();
        showToast('Score no longer exists');
        return;
      }
      await openScoreInReader(freshSc.id, state.pageNum || freshSc.lastPage || 1);
    }
  });
}
