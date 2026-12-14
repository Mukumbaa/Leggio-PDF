import { state, normalizeText, escapeHtml } from './state.js';
import { dbPut, dbGet, dbGetAll, dbDelete } from './db.js';
import { markBackupDirty, openPromptModal, openConfirmModal, showToast } from './ui.js';
import { applyLightweightDbPayload, autoSyncDirectoryIfConnected, computePdfFingerprint } from './backup.js';
import { openScoreInReader, renderCurrentPage, evictScoreFromPageRenderCache } from './reader.js';
import {
  countSetlistVirtualPages,
  renderSetlistsOverview,
  renderSetlistDetailView,
  openSetlistEditor
} from './setlists.js';
import { focusReaderPedalInput } from './pedal.js';

const yieldToUI = () => new Promise((resolve) => setTimeout(resolve, 0));

function updateImportProgress({ title, subtitle, pct, currentFile, counter, newCount, updCount, dbStatus }) {
  const overlay = document.getElementById('import-progress-overlay');
  if (!overlay) return;
  overlay.style.display = 'flex';

  if (title !== undefined) document.getElementById('import-progress-title').textContent = title;
  if (subtitle !== undefined) document.getElementById('import-progress-subtitle').textContent = subtitle;
  if (pct !== undefined) {
    const clamped = Math.min(100, Math.max(0, Math.round(pct)));
    document.getElementById('import-progress-pct').textContent = `${clamped}%`;
    document.getElementById('import-progress-bar').style.width = `${clamped}%`;
  }
  if (currentFile !== undefined) document.getElementById('import-progress-current-file').textContent = currentFile;
  if (counter !== undefined) document.getElementById('import-progress-counter').textContent = counter;
  if (newCount !== undefined) document.getElementById('stat-imp-new').textContent = newCount;
  if (updCount !== undefined) document.getElementById('stat-imp-upd').textContent = updCount;

  const dbWrap = document.getElementById('stat-imp-db-wrap');
  const dbSep = document.getElementById('stat-imp-db-sep');
  if (dbStatus) {
    dbWrap.style.display = 'inline';
    dbSep.style.display = 'inline';
    document.getElementById('stat-imp-db').textContent = dbStatus;
  } else if (dbStatus === null) {
    dbWrap.style.display = 'none';
    dbSep.style.display = 'none';
  }
}

function hideImportProgress() {
  const overlay = document.getElementById('import-progress-overlay');
  if (overlay) overlay.style.display = 'none';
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

export async function ensureFolderByName(name) {
  const cleanName = String(name || '').trim();
  if (!cleanName) return null;
  const norm = normalizeText(cleanName);
  const existing = state.folders.find((f) => normalizeText(f.name) === norm);
  if (existing) return existing.id;

  const newFolder = {
    id: 'folder_' + Date.now() + '_' + Math.random().toString(36).slice(2, 6),
    name: cleanName,
    createdAt: Date.now()
  };
  await dbPut('folders', newFolder);
  state.folders.push(newFolder);
  return newFolder.id;
}

async function deduplicateScoresInDB(scoresList) {
  const byIdentity = new Map();
  const toDeleteIds = [];

  for (const sc of scoresList) {
    const key = sc.contentHash || normalizeText(sc.fileName || sc.title);
    if (!key) continue;
    if (!byIdentity.has(key)) {
      byIdentity.set(key, sc);
    } else {
      const keep = byIdentity.get(key);
      keep.bookmarks = Array.from(new Set([...(keep.bookmarks || []), ...(sc.bookmarks || [])])).sort((a, b) => a - b);
      if ((sc.updatedAt || 0) > (keep.updatedAt || 0)) {
        keep.title = sc.title;
        keep.fileName = sc.fileName;
        keep.relativePath = sc.relativePath;
        if (sc.customTitle) keep.customTitle = true;
        if (sc.originalFileName) keep.originalFileName = sc.originalFileName;
        if (sc.folderId) keep.folderId = sc.folderId;
        keep.updatedAt = sc.updatedAt;
      } else if (!keep.folderId && sc.folderId) {
        keep.folderId = sc.folderId;
      }
      await dbPut('scores', keep);

      const allAnns = await dbGetAll('annotations');
      for (const ann of allAnns) {
        if (ann.scoreId === sc.id) {
          const targetKey = `${keep.id}_p${ann.page}`;
          if (!(await dbGet('annotations', targetKey))) {
            await dbPut('annotations', { ...ann, key: targetKey, scoreId: keep.id });
          }
          await dbDelete('annotations', ann.key);
        }
      }
      toDeleteIds.push(sc.id);
    }
  }

  for (const delId of toDeleteIds) await dbDelete('scores', delId);
  return toDeleteIds.length > 0;
}

export async function refreshLibraryData() {
  state.folders = (await dbGetAll('folders')).sort((a, b) => a.name.localeCompare(b.name));
  let rawScores = await dbGetAll('scores');

  for (const sc of rawScores) {
    if (!sc.contentHash && sc.data) {
      sc.contentHash = await computePdfFingerprint(sc.data);
      await dbPut('scores', sc);
    }
  }

  if (await deduplicateScoresInDB(rawScores)) rawScores = await dbGetAll('scores');
  state.scores = rawScores.sort((a, b) => a.title.localeCompare(b.title));
  state.setlists = (await dbGetAll('setlists')).sort((a, b) => (b.updatedAt || 0) - (a.updatedAt || 0));

  try {
    const pendingStr = localStorage.getItem('leggio_pending_db');
    if (pendingStr && state.scores.length > 0) {
      const stats = await applyLightweightDbPayload(JSON.parse(pendingStr));
      if (stats.matchedScores > 0) {
        state.folders = (await dbGetAll('folders')).sort((a, b) => a.name.localeCompare(b.name));
        state.scores = (await dbGetAll('scores')).sort((a, b) => a.title.localeCompare(b.title));
        state.setlists = (await dbGetAll('setlists')).sort((a, b) => (b.updatedAt || 0) - (a.updatedAt || 0));
      }
    }
  } catch (err) {}

  renderLibraryUI();
}

async function createDemoScore() {
  if (!window.PDFLib) {
    showToast('PDF library unavailable offline');
    return;
  }
  try {
    const { PDFDocument, StandardFonts, rgb } = window.PDFLib;
    const doc = await PDFDocument.create();
    const fontBold = await doc.embedFont(StandardFonts.TimesRomanBold);
    const fontItalic = await doc.embedFont(StandardFonts.TimesRomanItalic);
    const titles = [
      { title: 'Estudio en Mi Menor (Page 1)', sub: 'Francisco Tarrega — Classical Guitar Transcription' },
      { title: 'Estudio en Mi Menor (Page 2)', sub: 'Middle Section — Arpeggio p - i - m - a' }
    ];

    for (let p = 0; p < 2; p++) {
      const page = doc.addPage([595, 842]);
      page.drawText(titles[p].title, { x: 56, y: 775, size: 20, font: fontBold, color: rgb(0.05, 0.05, 0.05) });
      page.drawText(titles[p].sub, { x: 56, y: 752, size: 11, font: fontItalic, color: rgb(0.35, 0.35, 0.35) });
      for (let s = 0; s < 6; s++) {
        const topY = 695 - s * 105;
        for (let l = 0; l < 5; l++) {
          const lineY = topY - l * 7;
          page.drawLine({
            start: { x: 56, y: lineY },
            end: { x: 539, y: lineY },
            thickness: 0.7,
            color: rgb(0.15, 0.15, 0.15)
          });
        }
        [56, 217, 378, 539].forEach((bx) =>
          page.drawLine({
            start: { x: bx, y: topY },
            end: { x: bx, y: topY - 28 },
            thickness: 0.9,
            color: rgb(0.1, 0.1, 0.1)
          })
        );
      }
    }

    const bytes = await doc.save();
    const folderId = await ensureFolderByName('Sample Repertoire');
    await dbPut('scores', {
      id: 'score_demo_' + Date.now(),
      contentHash: await computePdfFingerprint(bytes.buffer),
      title: 'Estudio en Mi Menor (Demo)',
      fileName: 'Estudio-en-Mi-Menor-Demo.pdf',
      originalFileName: 'Estudio-en-Mi-Menor-Demo.pdf',
      relativePath: 'Sample Repertoire/Estudio-en-Mi-Menor-Demo.pdf',
      folderId,
      data: bytes.buffer,
      lastPage: 1,
      bookmarks: [1],
      updatedAt: Date.now()
    });
    await refreshLibraryData();
    showToast('Sample score added');
  } catch (err) {
    console.error('Error creating demo score:', err);
    showToast('Unable to create sample score');
  }
}

async function handleImportedFileList(fileList, isFolderImport) {
  const files = Array.from(fileList || []);
  if (!files.length) return;

  const pdfFiles = files.filter((f) => f.name.toLowerCase().endsWith('.pdf'));
  const jsonCandidates = files.filter(
    (f) => f.name.toLowerCase().endsWith('.json') && normalizeText(f.name).includes('leggio-db')
  );

  if (!pdfFiles.length && !jsonCandidates.length) {
    showToast('No PDFs found in selection');
    return;
  }

  let addedCount = 0;
  let updatedCount = 0;
  const hasDb = jsonCandidates.length > 0;
  const pdfWeight = hasDb ? 75 : 90;

  updateImportProgress({
    title: isFolderImport ? 'Importing Folder...' : 'Loading PDFs...',
    subtitle: 'Reading and matching scores by content fingerprint',
    pct: 2,
    currentFile: pdfFiles[0] ? pdfFiles[0].name : 'leggio-db.json',
    counter: `0 / ${pdfFiles.length}`,
    newCount: 0,
    updCount: 0,
    dbStatus: hasDb ? 'Detected (pending)' : null
  });
  await yieldToUI();

  try {
    for (let i = 0; i < pdfFiles.length; i++) {
      const file = pdfFiles[i];
      updateImportProgress({
        pct: ((i + 0.5) / Math.max(1, pdfFiles.length)) * pdfWeight,
        currentFile: file.name,
        counter: `${i + 1} / ${pdfFiles.length}`,
        newCount: addedCount,
        updCount: updatedCount
      });
      await yieldToUI();

      try {
        const arrayBuf = await file.arrayBuffer();
        const contentHash = await computePdfFingerprint(arrayBuf);
        const relPath = file.webkitRelativePath || file.name;
        let folderId = null;

        if (isFolderImport && file.webkitRelativePath) {
          const parts = file.webkitRelativePath.split('/').filter(Boolean);
          if (parts.length >= 3) folderId = await ensureFolderByName(parts[parts.length - 2]);
          else if (parts.length === 2) folderId = await ensureFolderByName(parts[0]);
        } else if (
          state.activeFilter &&
          !['all', 'favorites', 'uncategorized', 'setlists'].includes(state.activeFilter) &&
          !state.activeFilter.startsWith('setlist:')
        ) {
          folderId = state.activeFilter;
        }

        const cleanTitle = file.name.replace(/\.pdf$/i, '').trim();
        const normFileName = normalizeText(file.name);
        const existing = state.scores.find(
          (s) =>
            (contentHash && s.contentHash === contentHash) ||
            (relPath && s.relativePath === relPath) ||
            normalizeText(s.fileName) === normFileName ||
            (s.originalFileName && normalizeText(s.originalFileName) === normFileName)
        );

        if (existing) {
          const prevDiskName = existing.originalFileName || existing.fileName;
          const diskFileRenamed = normalizeText(file.name) !== normalizeText(prevDiskName);
          existing.data = arrayBuf;
          existing.contentHash = contentHash;
          existing.originalFileName = file.name;

          if (!existing.customTitle || diskFileRenamed) {
            existing.title = cleanTitle;
            existing.fileName = file.name;
            existing.relativePath = relPath;
            existing.customTitle = false;
          }
          if (folderId) existing.folderId = folderId;
          existing.updatedAt = Date.now();
          await dbPut('scores', existing);
          state.pdfCache.delete(existing.id);
          evictScoreFromPageRenderCache(existing.id);
          updatedCount++;
        } else {
          const newScore = {
            id: 'score_' + Date.now() + '_' + Math.random().toString(36).slice(2, 7),
            contentHash,
            title: cleanTitle,
            fileName: file.name,
            originalFileName: file.name,
            relativePath: relPath,
            folderId,
            data: arrayBuf,
            lastPage: 1,
            bookmarks: [],
            updatedAt: Date.now()
          };
          await dbPut('scores', newScore);
          state.scores.push(newScore);
          addedCount++;
        }
      } catch (err) {
        console.error('Error importing PDF:', file.name, err);
      }
    }

    updateImportProgress({
      subtitle: 'Indexing library and folders...',
      pct: hasDb ? 78 : 94,
      currentFile: 'Updating library index...',
      newCount: addedCount,
      updCount: updatedCount
    });
    await yieldToUI();
    await refreshLibraryData();

    let restoredFromJson = false;
    let syncedSetlistsCount = 0;

    if (hasDb) {
      updateImportProgress({
        title: 'Syncing Database...',
        subtitle: 'Restoring annotations, favorites & concert setlists',
        pct: 82,
        currentFile: 'Reading leggio-db.json...',
        dbStatus: 'In progress...'
      });
      await yieldToUI();

      let newestPayload = null;
      let newestTimestamp = -1;
      for (const jf of jsonCandidates) {
        try {
          const parsed = JSON.parse(await jf.text());
          if (parsed && parsed.app === 'LeggioPDF') {
            const ts = parsed.exportedAt ? Date.parse(parsed.exportedAt) : jf.lastModified || 0;
            if (ts >= newestTimestamp) {
              newestTimestamp = ts;
              newestPayload = parsed;
            }
          }
        } catch (err) {}
      }

      if (newestPayload) {
        const stats = await applyLightweightDbPayload(newestPayload, async ({ done, total, label }) => {
          const syncPct = 82 + (done / Math.max(1, total)) * 15;
          updateImportProgress({
            pct: syncPct,
            currentFile: label,
            counter: `${done} / ${total}`,
            dbStatus: `${Math.round((done / Math.max(1, total)) * 100)}%`
          });
          await yieldToUI();
        });

        syncedSetlistsCount = stats.syncedSetlists || 0;
        await refreshLibraryData();
        restoredFromJson = true;
      }
    }

    updateImportProgress({
      title: 'Import Complete',
      subtitle: 'All files processed',
      pct: 100,
      currentFile: 'Done',
      newCount: addedCount,
      updCount: updatedCount,
      dbStatus: restoredFromJson ? `Done (${syncedSetlistsCount} setlists)` : hasDb ? 'Skipped' : null
    });
    await new Promise((resolve) => setTimeout(resolve, 450));

    if (addedCount > 0 || updatedCount > 0 || restoredFromJson) {
      let msg = `${addedCount} new ${addedCount === 1 ? 'PDF' : 'PDFs'} imported`;
      if (updatedCount > 0) msg += `, ${updatedCount} updated`;
      if (restoredFromJson) msg += ` • Notes & ${syncedSetlistsCount} setlists synced`;
      showToast(msg);
    } else {
      showToast('No PDFs found in selection');
    }
  } finally {
    hideImportProgress();
  }
}

export function renderLibraryUI() {
  document.getElementById('count-all').textContent = state.scores.length;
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

  const titleEl = document.getElementById('library-section-title');
  const subEl = document.getElementById('library-section-subtitle');
  const folderActions = document.getElementById('active-folder-actions');
  const setlistActions = document.getElementById('active-setlist-actions');
  const contentArea = document.getElementById('library-content-area');
  folderActions.style.display = 'none';
  setlistActions.style.display = 'none';

  if (state.activeFilter === 'setlists') {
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
    titleEl.textContent = sl.name;
    subEl.textContent = `${countSetlistVirtualPages(sl)} total pages from ${(sl.items || []).length} sections`;
    renderSetlistDetailView(contentArea, sl);
    return;
  }

  const q = normalizeText(state.searchQuery);
  let filtered = state.scores.slice();

  if (state.activeFilter === 'favorites') {
    titleEl.textContent = 'With favorite pages';
    filtered = filtered.filter((s) => (s.bookmarks || []).length > 0);
  } else if (state.activeFilter === 'uncategorized') {
    titleEl.textContent = 'Uncategorized';
    filtered = filtered.filter((s) => !s.folderId);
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
    filtered = filtered.filter((s) => {
      const folder = state.folders.find((f) => f.id === s.folderId);
      return normalizeText(`${s.title} ${s.fileName || ''} ${folder ? folder.name : ''}`).includes(q);
    });
  }

  subEl.textContent = `${filtered.length} ${filtered.length === 1 ? 'score' : 'scores'}`;

  if (!filtered.length) {
    contentArea.innerHTML = `<div class="rounded-2xl border p-8 text-center mono-surface"><div class="text-sm font-bold">No scores found</div><p class="text-xs mt-1.5 max-w-md mx-auto" style="color: var(--text-muted)">${
      q ? 'Try changing your search term.' : 'Use "Import Folder" or "Load PDF" at the top to add your sheet music.'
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
      return `<article draggable="true" data-drag-score="${sc.id}" class="score-card rounded-xl border p-4 flex flex-col justify-between gap-3 mono-surface transition hover:border-neutral-400">
      <div class="flex items-start justify-between gap-2">
        <button type="button" data-open-score="${sc.id}" class="text-left flex-1 min-w-0 group">
          <h4 class="text-sm font-bold leading-snug line-clamp-2 group-hover:underline">${escapeHtml(sc.title)}</h4>
          <div class="flex flex-wrap items-center gap-2 mt-1.5 text-[11px]" style="color: var(--text-muted)">
            <span>Last page ${sc.lastPage || 1}</span>${bmCount > 0 ? `<span>&bull; &#9733; ${bmCount} ${bmCount === 1 ? 'favorite' : 'favorites'}</span>` : ''}
          </div>
        </button>
        <div class="flex items-center gap-1 shrink-0">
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
        await refreshLibraryData();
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
      await refreshLibraryData();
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
        state.pdfCache.delete(sc.id);
        evictScoreFromPageRenderCache(sc.id);
        if (state.currentScore && state.currentScore.id === sc.id) {
          state.currentScore = null;
          state.pdfDoc = null;
        }
        markBackupDirty(true);
        await autoSyncDirectoryIfConnected();
        await refreshLibraryData();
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
      await refreshLibraryData();
      showToast('Score moved to folder');
    });
  });
}

export function initLibrary() {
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
      folder.name = name;
      await dbPut('folders', folder);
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
        for (const sc of state.scores) {
          if (sc.folderId === folder.id) {
            sc.folderId = null;
            await dbPut('scores', sc);
          }
        }
        await dbDelete('folders', folder.id);
        state.activeFilter = 'all';
        markBackupDirty(true);
        await autoSyncDirectoryIfConnected();
        await refreshLibraryData();
        showToast('Folder deleted');
      }
    );
  });

  document.getElementById('btn-add-demo-lib').addEventListener('click', createDemoScore);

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
  inputImportFiles.addEventListener('change', async (e) => handleImportedFileList(e.target.files, false));
  inputImportFolder.addEventListener('change', async (e) => handleImportedFileList(e.target.files, true));

  document.querySelectorAll('.nav-folder-btn').forEach((btn) => {
    btn.addEventListener('click', () => {
      state.activeFilter = btn.dataset.filter;
      setMobileSidebarOpen(false);
      renderLibraryUI();
    });
  });

  document.getElementById('btn-resume-active').addEventListener('click', () => {
    if (state.activeSetlist || state.currentScore) {
      viewLibrary.style.display = 'none';
      viewReader.style.display = 'flex';
      focusReaderPedalInput();
      renderCurrentPage();
    }
  });
}
