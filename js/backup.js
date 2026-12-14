import { state, isIPadOS, normalizeText, triggerBinaryDownload } from './state.js';
import { dbPut, dbGetAll } from './db.js';
import { markBackupDirty, openModal, showToast } from './ui.js';

let refreshLibraryDataFn = null;
let ensureFolderByNameFn = null;

export function matchScoreFromMeta(meta, fallbackId) {
  if (fallbackId) {
    const byId = state.scores.find((s) => s.id === fallbackId);
    if (byId) return byId;
  }
  if (!meta) return null;
  if (meta.relativePath) {
    const byRel = state.scores.find((s) => s.relativePath === meta.relativePath);
    if (byRel) return byRel;
  }
  if (meta.fileName) {
    const byFile = state.scores.find((s) => normalizeText(s.fileName) === normalizeText(meta.fileName));
    if (byFile) return byFile;
  }
  if (meta.title) {
    const byTitle = state.scores.find((s) => normalizeText(s.title) === normalizeText(meta.title));
    if (byTitle) return byTitle;
  }
  return null;
}

export async function buildLightweightDbObject() {
  const allAnnotations = await dbGetAll('annotations');
  const scoreIdToMeta = new Map();

  state.scores.forEach((s) => {
    scoreIdToMeta.set(s.id, {
      title: s.title,
      fileName: s.fileName || `${s.title}.pdf`,
      relativePath: s.relativePath || s.fileName || `${s.title}.pdf`
    });
  });

  return {
    app: 'LeggioPDF',
    formatVersion: 2,
    exportedAt: new Date().toISOString(),
    folders: state.folders,
    scoresMeta: state.scores.map((s) => ({
      id: s.id,
      title: s.title,
      fileName: s.fileName || `${s.title}.pdf`,
      relativePath: s.relativePath || s.fileName || `${s.title}.pdf`,
      folderName: (state.folders.find((f) => f.id === s.folderId) || {}).name || null,
      lastPage: s.lastPage || 1,
      bookmarks: s.bookmarks || []
    })),
    annotations: allAnnotations.map((a) => ({
      ...a,
      scoreMeta: scoreIdToMeta.get(a.scoreId) || null
    })),
    setlists: state.setlists.map((sl) => ({
      ...sl,
      items: (sl.items || []).map((it) => ({
        ...it,
        scoreMeta: scoreIdToMeta.get(it.scoreId) || null
      }))
    }))
  };
}

export async function applyLightweightDbPayload(payload) {
  let matchedScores = 0;
  let ignoredScores = 0;
  const oldIdToLocalScore = new Map();

  for (const f of payload.folders || []) {
    if (f && f.name && ensureFolderByNameFn) await ensureFolderByNameFn(f.name);
  }

  for (const meta of payload.scoresMeta || []) {
    const localScore = matchScoreFromMeta(meta, meta.id);
    if (!localScore) {
      ignoredScores++;
      continue;
    }
    matchedScores++;
    oldIdToLocalScore.set(meta.id, localScore);

    if (meta.folderName && !localScore.folderId && ensureFolderByNameFn) {
      localScore.folderId = await ensureFolderByNameFn(meta.folderName);
    }
    if (Array.isArray(meta.bookmarks)) {
      localScore.bookmarks = Array.from(new Set([...(localScore.bookmarks || []), ...meta.bookmarks])).sort((a, b) => a - b);
    }
    if (meta.lastPage) localScore.lastPage = meta.lastPage;
    await dbPut('scores', localScore);
  }

  for (const ann of payload.annotations || []) {
    const localScore = oldIdToLocalScore.get(ann.scoreId) || matchScoreFromMeta(ann.scoreMeta, ann.scoreId);
    if (!localScore) continue;
    await dbPut('annotations', {
      key: `${localScore.id}_p${ann.page}`,
      scoreId: localScore.id,
      page: ann.page,
      strokes: ann.strokes || [],
      updatedAt: ann.updatedAt || Date.now()
    });
  }

  for (const sl of payload.setlists || []) {
    const mappedItems = [];
    for (const it of sl.items || []) {
      const localScore = oldIdToLocalScore.get(it.scoreId) || matchScoreFromMeta(it.scoreMeta, it.scoreId);
      if (!localScore) continue;
      mappedItems.push({
        id: it.id || 'item_' + Math.random().toString(36).slice(2, 8),
        scoreId: localScore.id,
        fromPage: it.fromPage || 1,
        toPage: it.toPage || it.fromPage || 1,
        pieceTitle: it.pieceTitle || ''
      });
    }
    if (mappedItems.length > 0) {
      await dbPut('setlists', {
        id: sl.id || 'setlist_' + Date.now(),
        name: sl.name || 'Scaletta',
        items: mappedItems,
        updatedAt: sl.updatedAt || Date.now()
      });
    }
  }

  if (ignoredScores > 0) {
    try {
      localStorage.setItem('leggio_pending_db', JSON.stringify(payload));
    } catch (e) {}
  } else {
    localStorage.removeItem('leggio_pending_db');
  }

  return { matchedScores, ignoredScores };
}

export async function autoSyncDirectoryIfConnected() {
  if (!state.localDirHandle) return;
  try {
    const fileHandle = await state.localDirHandle.getFileHandle('leggio-db.json', { create: true });
    const writable = await fileHandle.createWritable();
    await writable.write(JSON.stringify(await buildLightweightDbObject(), null, 2));
    await writable.close();
    markBackupDirty(false);
  } catch (err) {}
}

export function initBackup({ refreshLibraryData, ensureFolderByName }) {
  refreshLibraryDataFn = refreshLibraryData;
  ensureFolderByNameFn = ensureFolderByName;

  document.getElementById('btn-open-backup-modal').addEventListener('click', () => {
    document.getElementById('backup-status-msg').textContent = '';
    const connectBtn = document.getElementById('btn-connect-local-dir');
    const ipadNotice = document.getElementById('ipados-autosync-notice');
    const exportTitle = document.getElementById('export-notes-title');
    const exportDesc = document.getElementById('export-notes-desc');

    if (!isIPadOS && typeof window.showDirectoryPicker === 'function') {
      connectBtn.style.display = 'flex';
      ipadNotice.style.display = 'none';
      exportTitle.textContent = 'Salva Solo Note, Scalette e Preferiti (leggio-db.json)';
      exportDesc.textContent = 'Scegli dove salvare o sovrascrivere il file nella tua cartella';
    } else {
      connectBtn.style.display = 'none';
      ipadNotice.style.display = 'block';
      exportTitle.textContent = 'Salva leggio-db.json nella Cartella';
      exportDesc.textContent = 'Apre "Salva su File" per salvare note, preferiti e scalette';
    }
    openModal('modal-backup');
  });

  document.getElementById('btn-export-notes-db').addEventListener('click', async () => {
    const statusEl = document.getElementById('backup-status-msg');
    try {
      const jsonText = JSON.stringify(await buildLightweightDbObject(), null, 2);

      if (isIPadOS && navigator.share && navigator.canShare) {
        const fileObj = new File([jsonText], 'leggio-db.json', { type: 'application/octet-stream' });
        if (navigator.canShare({ files: [fileObj] })) {
          await navigator.share({ files: [fileObj] });
          markBackupDirty(false);
          statusEl.textContent = 'leggio-db.json pronto per "Salva su File".';
          return;
        }
      }

      if (!isIPadOS && typeof window.showSaveFilePicker === 'function') {
        try {
          const handle = await window.showSaveFilePicker({
            suggestedName: 'leggio-db.json',
            types: [{ description: 'Database Leggio PDF', accept: { 'application/json': ['.json'] } }]
          });
          const writable = await handle.createWritable();
          await writable.write(jsonText);
          await writable.close();
          markBackupDirty(false);
          statusEl.textContent = 'leggio-db.json salvato nella cartella.';
          return;
        } catch (pickerErr) {
          if (pickerErr && pickerErr.name === 'AbortError') return;
        }
      }

      triggerBinaryDownload(new Blob([jsonText], { type: 'application/json' }), 'leggio-db.json');
      markBackupDirty(false);
      statusEl.textContent = 'leggio-db.json scaricato.';
    } catch (err) {
      if (err && err.name === 'AbortError') return;
      statusEl.textContent = 'Errore durante il salvataggio di leggio-db.json.';
    }
  });

  document.getElementById('btn-connect-local-dir').addEventListener('click', async () => {
    try {
      const handle = await window.showDirectoryPicker({ mode: 'readwrite' });
      state.localDirHandle = handle;
      document.getElementById('local-dir-title').textContent = `Cartella collegata: ${handle.name}`;
      document.getElementById('local-dir-desc').textContent = 'Auto-Sync attivo su leggio-db.json';
      await autoSyncDirectoryIfConnected();
      showToast(`Auto-Sync collegato a "${handle.name}"`);
    } catch (err) {
      if (err && err.name !== 'AbortError') showToast('Impossibile collegare la cartella locale');
    }
  });

  document.getElementById('btn-export-backup').addEventListener('click', async () => {
    const statusEl = document.getElementById('backup-status-msg');
    statusEl.textContent = 'Creazione archivio ZIP completo...';
    try {
      const payload = await buildLightweightDbObject();
      if (window.JSZip) {
        const zip = new window.JSZip();
        zip.file('leggio-db.json', JSON.stringify(payload, null, 2));
        const pdfFolder = zip.folder('pdfs');
        for (const sc of state.scores) pdfFolder.file(`${sc.id}.pdf`, sc.data);
        triggerBinaryDownload(
          await zip.generateAsync({ type: 'blob' }),
          `leggio-backup-${new Date().toISOString().slice(0, 10)}.zip`
        );
        markBackupDirty(false);
        statusEl.textContent = 'Backup ZIP completo esportato.';
      } else {
        triggerBinaryDownload(new Blob([JSON.stringify(payload, null, 2)], { type: 'application/json' }), 'leggio-db.json');
        statusEl.textContent = 'JSZip offline: esportato leggio-db.json.';
      }
    } catch (err) {
      statusEl.textContent = 'Errore durante la creazione del backup.';
    }
  });

  const inputRestoreBackup = document.getElementById('input-restore-backup');
  document.getElementById('btn-trigger-restore-backup').addEventListener('click', () => {
    inputRestoreBackup.value = '';
    inputRestoreBackup.click();
  });

  inputRestoreBackup.addEventListener('change', async (e) => {
    const file = (e.target.files || [])[0];
    if (!file) return;
    const statusEl = document.getElementById('backup-status-msg');
    statusEl.textContent = 'Ripristino in corso...';

    try {
      if (file.name.toLowerCase().endsWith('.zip') && window.JSZip) {
        const zip = await window.JSZip.loadAsync(await file.arrayBuffer());
        const dbFile = zip.file('leggio-db.json');
        if (!dbFile) throw new Error('leggio-db.json non trovato');
        const payload = JSON.parse(await dbFile.async('string'));

        for (const meta of payload.scoresMeta || []) {
          const exists = state.scores.find((s) => s.id === meta.id || s.fileName === meta.fileName);
          const pdfEntry = zip.file(`pdfs/${meta.id}.pdf`);
          if (!exists && pdfEntry) {
            await dbPut('scores', {
              id: meta.id,
              title: meta.title,
              fileName: meta.fileName,
              relativePath: meta.relativePath,
              folderId: meta.folderName && ensureFolderByNameFn ? await ensureFolderByNameFn(meta.folderName) : null,
              data: await pdfEntry.async('arraybuffer'),
              lastPage: meta.lastPage || 1,
              bookmarks: meta.bookmarks || [],
              updatedAt: Date.now()
            });
          }
        }
        if (refreshLibraryDataFn) await refreshLibraryDataFn();
        const stats = await applyLightweightDbPayload(payload);
        if (refreshLibraryDataFn) await refreshLibraryDataFn();
        statusEl.textContent = `Ripristino ZIP completato: ${stats.matchedScores} brani aggiornati.`;
      } else {
        const stats = await applyLightweightDbPayload(JSON.parse(await file.text()));
        if (refreshLibraryDataFn) await refreshLibraryDataFn();
        if (state.scores.length === 0 && stats.ignoredScores > 0) {
          statusEl.textContent = `Note di ${stats.ignoredScores} brani pronte! Ora clicca "Importa Cartella" (o "Carica PDF") per selezionare i PDF: si collegheranno in automatico.`;
        } else {
          statusEl.textContent = `Ripristino completato: ${stats.matchedScores} brani aggiornati${
            stats.ignoredScores > 0 ? ` (${stats.ignoredScores} PDF non presenti in libreria ignorati)` : ''
          }.`;
        }
      }
      markBackupDirty(false);
    } catch (err) {
      statusEl.textContent = 'File di backup non valido o danneggiato.';
    }
  });
}
