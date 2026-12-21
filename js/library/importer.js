import { state, normalizeText } from '../state.js';
import { dbPut, dbGet, dbGetAll, dbDelete } from '../db.js';
import { showToast, refreshIosStatusBarStrip, markBackupDirty } from '../ui.js';
import { applyLightweightDbPayload, computePdfFingerprint, autoSyncDirectoryIfConnected } from '../backup.js';
import { evictScoreFromPageRenderCache } from '../reader.js';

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
  refreshIosStatusBarStrip();
}

export async function ensureFolderByName(name) {
  const cleanName = String(name || '').trim();
  if (!cleanName) return null;
  const norm = normalizeText(cleanName);
  const existing = state.folders.find((f) => normalizeText(f.name) === norm);
  if (existing) return existing.id;

  const now = Date.now();
  const newFolder = {
    id: 'folder_' + now + '_' + Math.random().toString(36).slice(2, 6),
    name: cleanName,
    createdAt: now,
    updatedAt: now
  };
  await dbPut('folders', newFolder);
  state.folders.push(newFolder);
  return newFolder.id;
}

export async function deduplicateScoresInDB(scoresList) {
  const byIdentity = new Map();
  const toDeleteIds = [];

  for (const sc of scoresList) {
    const key = sc.contentHash || normalizeText(sc.fileName || sc.title);
    if (!key) continue;
    if (!byIdentity.has(key)) {
      byIdentity.set(key, sc);
    } else {
      const keep = byIdentity.get(key);
      const maxOpened = Math.max(keep.lastOpenedAt || 0, sc.lastOpenedAt || 0);
      if (maxOpened > 0) keep.lastOpenedAt = maxOpened;

      if ((sc.updatedAt || 0) > (keep.updatedAt || 0)) {
        keep.title = sc.title;
        keep.fileName = sc.fileName;
        keep.relativePath = sc.relativePath;
        keep.customTitle = !!sc.customTitle;
        if (sc.originalFileName) keep.originalFileName = sc.originalFileName;
        if (sc.folderId !== undefined) keep.folderId = sc.folderId;
        if (sc.lastPage) keep.lastPage = sc.lastPage;
        if (Array.isArray(sc.bookmarks)) keep.bookmarks = sc.bookmarks;
        if (Array.isArray(sc.halfPages)) keep.halfPages = sc.halfPages;
        if (sc.halfPageMode !== undefined) keep.halfPageMode = !!sc.halfPageMode;
        if (sc.twoPageCoverOffset !== undefined) keep.twoPageCoverOffset = !!sc.twoPageCoverOffset;
        if (sc.halfPageSplits) keep.halfPageSplits = sc.halfPageSplits;
        else delete keep.halfPageSplits;
        if (sc.pageRotations) keep.pageRotations = sc.pageRotations;
        else delete keep.pageRotations;
        if (sc.manualCrops) keep.manualCrops = sc.manualCrops;
        else delete keep.manualCrops;
        if (sc.bookmarkLabels) keep.bookmarkLabels = sc.bookmarkLabels;
        else delete keep.bookmarkLabels;
        if (Array.isArray(sc.tags) && sc.tags.length) keep.tags = sc.tags;
        else delete keep.tags;
        if (sc.autoCrop !== undefined) keep.autoCrop = !!sc.autoCrop;
        if (sc.cropActive !== undefined) keep.cropActive = !!sc.cropActive;
        keep.updatedAt = sc.updatedAt;
      } else {
        if (!keep.folderId && sc.folderId) keep.folderId = sc.folderId;
      }
      await dbPut('scores', keep);

      const allAnns = await dbGetAll('annotations');
      for (const ann of allAnns) {
        if (ann.scoreId === sc.id) {
          const targetKey = `${keep.id}_p${ann.page}`;
          const existing = await dbGet('annotations', targetKey);
          if (!existing || (ann.updatedAt || 0) > (existing.updatedAt || 0)) {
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

export async function handleImportedFileList(fileList, isFolderImport, { onRefreshLibrary } = {}) {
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
  let anyMetaChanged = false;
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
          state.folders.some((f) => f.id === state.activeFilter)
        ) {
          folderId = state.activeFilter;
        }

        const cleanTitle = file.name.replace(/\.pdf$/i, '').trim();
        const normFileName = normalizeText(file.name);
        const hasDir = (p) => typeof p === 'string' && p.includes('/');
        const getDir = (p) => p.slice(0, p.lastIndexOf('/'));
        const existing =
          state.scores.find((s) => contentHash && s.contentHash === contentHash) ||
          state.scores.find((s) => relPath && s.relativePath === relPath) ||
          state.scores.find((s) => {
            if (hasDir(relPath) && hasDir(s.relativePath) && getDir(relPath) !== getDir(s.relativePath)) {
              return false;
            }
            return (
              normalizeText(s.fileName) === normFileName ||
              (s.originalFileName && normalizeText(s.originalFileName) === normFileName)
            );
          });

        if (existing) {
          const prevDiskName = existing.originalFileName || existing.fileName;
          const diskFileRenamed = normalizeText(file.name) !== normalizeText(prevDiskName);
          const prevTitle = existing.title;
          const prevFileName = existing.fileName;
          const prevRelPath = existing.relativePath;
          const prevCustomTitle = !!existing.customTitle;
          const prevFolderId = existing.folderId || null;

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

          const metaChanged =
            existing.title !== prevTitle ||
            existing.fileName !== prevFileName ||
            existing.relativePath !== prevRelPath ||
            !!existing.customTitle !== prevCustomTitle ||
            (existing.folderId || null) !== prevFolderId;

          if (metaChanged) {
            existing.updatedAt = Date.now();
            anyMetaChanged = true;
          }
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
            updatedAt: 0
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
    if (onRefreshLibrary) await onRefreshLibrary();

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
        if (onRefreshLibrary) await onRefreshLibrary({ skipPendingDb: true });
        restoredFromJson = true;
      }
    }

    if (addedCount > 0 || anyMetaChanged || restoredFromJson) {
      markBackupDirty(true);
      await autoSyncDirectoryIfConnected();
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
