import { state, isIPadOS, normalizeText, triggerBinaryDownload } from './state.js';
import { dbPut, dbGetAll } from './db.js';
import { markBackupDirty, openModal, showToast } from './ui.js';

const GIST_TOKEN_KEY = 'leggio_gist_token';
const GIST_ID_KEY = 'leggio_gist_id';
const GIST_FILENAME = 'leggio-db.json';
const GIST_DESC = 'Leggio PDF Sync Database';
const CLOUD_DIRTY_KEY = 'leggio_cloud_dirty';
const CLOUD_LAST_SYNC_KEY = 'leggio_last_cloud_sync_at';

let refreshLibraryDataFn = null;
let ensureFolderByNameFn = null;
let cloudPushTimer = null;
let cloudSyncInFlight = false;

function getGistConfig() {
  return {
    token: (localStorage.getItem(GIST_TOKEN_KEY) || '').trim(),
    gistId: (localStorage.getItem(GIST_ID_KEY) || '').trim()
  };
}

function isCloudDirty() {
  return localStorage.getItem(CLOUD_DIRTY_KEY) === '1';
}

function setCloudDirty(dirty) {
  try {
    if (dirty) localStorage.setItem(CLOUD_DIRTY_KEY, '1');
    else localStorage.removeItem(CLOUD_DIRTY_KEY);
  } catch (e) {}
}

function updateGistModalUI(overrideStatus = null) {
  const { token, gistId } = getGistConfig();
  const tokenInput = document.getElementById('gist-token-input');
  const idInput = document.getElementById('gist-id-input');
  const statusEl = document.getElementById('gist-status-text');
  const btnSync = document.getElementById('btn-gist-sync-now');
  const btnDisconnect = document.getElementById('btn-gist-disconnect');

  if (tokenInput && document.activeElement !== tokenInput) tokenInput.value = token;
  if (idInput && document.activeElement !== idInput) idInput.value = gistId;
  if (btnSync) btnSync.style.display = token ? 'inline-flex' : 'none';
  if (btnDisconnect) btnDisconnect.style.display = token ? 'inline-flex' : 'none';

  if (statusEl) {
    if (overrideStatus) {
      statusEl.textContent = overrideStatus;
    } else if (!token) {
      statusEl.textContent = 'Not connected • Saves locally offline and syncs automatically when online';
    } else if (!navigator.onLine) {
      statusEl.textContent = isCloudDirty()
        ? 'Offline • Pending changes queued for automatic upload'
        : 'Offline • Connected (will check for updates when online)';
    } else if (isCloudDirty()) {
      statusEl.textContent = 'Connected • Syncing pending changes...';
    } else {
      const lastTs = Number(localStorage.getItem(CLOUD_LAST_SYNC_KEY) || 0);
      const when = lastTs ? new Date(lastTs).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' }) : 'ready';
      statusEl.textContent = `Connected${gistId ? ` (${gistId.slice(0, 8)}…)` : ''} • Last sync: ${when}`;
    }
  }
}

async function gistRequest(path, token, options = {}) {
  const res = await fetch(`https://api.github.com${path}`, {
    ...options,
    headers: {
      Accept: 'application/vnd.github+json',
      Authorization: `Bearer ${token}`,
      'X-GitHub-Api-Version': '2022-11-28',
      ...(options.body ? { 'Content-Type': 'application/json' } : {}),
      ...(options.headers || {})
    }
  });
  if (!res.ok) {
    const err = new Error(`GitHub API ${res.status}`);
    err.status = res.status;
    throw err;
  }
  return res.json();
}

async function findExistingLeggioGist(token) {
  const list = await gistRequest('/gists?per_page=50', token);
  if (!Array.isArray(list)) return null;
  const match = list.find(
    (g) => g && g.files && g.files[GIST_FILENAME] && (g.description === GIST_DESC || !g.public)
  );
  return match ? match.id : null;
}

export async function pushToCloudGist({ silent = true } = {}) {
  const { token } = getGistConfig();
  let { gistId } = getGistConfig();
  if (!token) return false;

  if (!navigator.onLine) {
    setCloudDirty(true);
    updateGistModalUI();
    return false;
  }

  if (cloudSyncInFlight) return false;
  cloudSyncInFlight = true;
  updateGistModalUI('Uploading leggio-db.json to GitHub Gist...');

  try {
    const payload = await buildLightweightDbObject();
    const content = JSON.stringify(payload, null, 2);

    if (!gistId) {
      gistId = await findExistingLeggioGist(token);
      if (gistId) localStorage.setItem(GIST_ID_KEY, gistId);
    }

    let result;
    if (gistId) {
      try {
        result = await gistRequest(`/gists/${gistId}`, token, {
          method: 'PATCH',
          body: JSON.stringify({
            description: GIST_DESC,
            files: { [GIST_FILENAME]: { content } }
          })
        });
      } catch (patchErr) {
        if (patchErr.status === 404) {
          localStorage.removeItem(GIST_ID_KEY);
          gistId = null;
        } else {
          throw patchErr;
        }
      }
    }

    if (!gistId) {
      result = await gistRequest('/gists', token, {
        method: 'POST',
        body: JSON.stringify({
          description: GIST_DESC,
          public: false,
          files: { [GIST_FILENAME]: { content } }
        })
      });
      if (result && result.id) {
        localStorage.setItem(GIST_ID_KEY, result.id);
      }
    }

    setCloudDirty(false);
    localStorage.setItem(CLOUD_LAST_SYNC_KEY, String(Date.parse(payload.exportedAt) || Date.now()));
    markBackupDirty(false);
    updateGistModalUI();
    if (!silent) showToast('Synced to GitHub Gist');
    return true;
  } catch (err) {
    setCloudDirty(true);
    markBackupDirty(true);
    const msg =
      err && (err.status === 401 || err.status === 403)
        ? 'Invalid GitHub token or missing "gist" permission'
        : 'Offline or network error — changes kept safely in queue';
    updateGistModalUI(msg);
    if (!silent) showToast(msg);
    return false;
  } finally {
    cloudSyncInFlight = false;
  }
}

export async function pullFromCloudGistIfNewer({ silent = true, force = false } = {}) {
  const { token } = getGistConfig();
  let { gistId } = getGistConfig();
  if (!token || !navigator.onLine) return false;

  if (isCloudDirty() && !force) {
    return pushToCloudGist({ silent });
  }

  if (cloudSyncInFlight) return false;
  cloudSyncInFlight = true;
  updateGistModalUI('Checking GitHub Gist for updates...');

  try {
    if (!gistId) {
      gistId = await findExistingLeggioGist(token);
      if (!gistId) {
        cloudSyncInFlight = false;
        return pushToCloudGist({ silent });
      }
      localStorage.setItem(GIST_ID_KEY, gistId);
    }

    const gist = await gistRequest(`/gists/${gistId}`, token);
    const fileEntry = gist && gist.files && gist.files[GIST_FILENAME];
    if (!fileEntry) {
      updateGistModalUI();
      return false;
    }

    let rawJson = fileEntry.content;
    if (fileEntry.truncated && fileEntry.raw_url) {
      const rawRes = await fetch(fileEntry.raw_url);
      if (rawRes.ok) rawJson = await rawRes.text();
    }

    const remotePayload = JSON.parse(rawJson);
    if (!remotePayload || remotePayload.app !== 'LeggioPDF') {
      updateGistModalUI();
      return false;
    }

    const remoteTs = Date.parse(remotePayload.exportedAt) || 0;
    const localSyncTs = Number(localStorage.getItem(CLOUD_LAST_SYNC_KEY) || 0);

    if (force || remoteTs > localSyncTs + 1000) {
      const stats = await applyLightweightDbPayload(remotePayload);
      localStorage.setItem(CLOUD_LAST_SYNC_KEY, String(remoteTs || Date.now()));
      setCloudDirty(false);
      markBackupDirty(false);
      if (refreshLibraryDataFn) await refreshLibraryDataFn();
      updateGistModalUI();
      if (!silent) {
        showToast(`Cloud sync complete (${stats.matchedScores} scores updated)`);
      } else if (stats.matchedScores > 0) {
        showToast('Library synced from GitHub Gist');
      }
      return true;
    }

    updateGistModalUI();
    if (!silent) showToast('Already up to date with GitHub Gist');
    return false;
  } catch (err) {
    const msg =
      err && (err.status === 401 || err.status === 403)
        ? 'Invalid GitHub token or missing "gist" permission'
        : 'Unable to reach GitHub Gist right now';
    updateGistModalUI(msg);
    if (!silent) showToast(msg);
    return false;
  } finally {
    cloudSyncInFlight = false;
  }
}

export async function syncCloudGistOnStartup() {
  const { token } = getGistConfig();
  if (!token || !navigator.onLine) return;
  if (isCloudDirty()) {
    await pushToCloudGist({ silent: true });
  } else {
    await pullFromCloudGistIfNewer({ silent: true, force: false });
  }
}

function scheduleCloudGistPush(delayMs = 2500) {
  const { token } = getGistConfig();
  if (!token) return;
  setCloudDirty(true);
  clearTimeout(cloudPushTimer);
  if (!navigator.onLine) {
    updateGistModalUI();
    return;
  }
  cloudPushTimer = setTimeout(() => {
    pushToCloudGist({ silent: true });
  }, delayMs);
}

export async function computePdfFingerprint(arrayBuffer) {
  if (!arrayBuffer) return null;
  const bytes = arrayBuffer instanceof Uint8Array ? arrayBuffer : new Uint8Array(arrayBuffer);
  if (window.crypto && window.crypto.subtle) {
    const hashBuffer = await window.crypto.subtle.digest('SHA-256', bytes);
    const hashArray = Array.from(new Uint8Array(hashBuffer));
    return 'sha256:' + hashArray.map((b) => b.toString(16).padStart(2, '0')).join('');
  }
  let h1 = 0x811c9dc5;
  let h2 = 0x01000193;
  for (let i = 0; i < bytes.length; i++) {
    h1 ^= bytes[i];
    h1 = Math.imul(h1, 0x01000193);
    h2 ^= bytes[bytes.length - 1 - i];
    h2 = Math.imul(h2, 0x85ebca6b);
  }
  return `fnv:${bytes.length}_${(h1 >>> 0).toString(16).padStart(8, '0')}${(h2 >>> 0).toString(16).padStart(8, '0')}`;
}

export function matchScoreFromMeta(meta, fallbackId) {
  if (meta && meta.contentHash) {
    const byHash = state.scores.find((s) => s.contentHash && s.contentHash === meta.contentHash);
    if (byHash) return byHash;
  }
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
      contentHash: s.contentHash || null,
      title: s.title,
      customTitle: !!s.customTitle,
      fileName: s.fileName || `${s.title}.pdf`,
      relativePath: s.relativePath || s.fileName || `${s.title}.pdf`
    });
  });

  return {
    app: 'LeggioPDF',
    formatVersion: 3,
    exportedAt: new Date().toISOString(),
    folders: state.folders,
    scoresMeta: state.scores.map((s) => ({
      id: s.id,
      contentHash: s.contentHash || null,
      title: s.title,
      customTitle: !!s.customTitle,
      fileName: s.fileName || `${s.title}.pdf`,
      relativePath: s.relativePath || s.fileName || `${s.title}.pdf`,
      folderName: (state.folders.find((f) => f.id === s.folderId) || {}).name || null,
      lastPage: s.lastPage || 1,
      bookmarks: s.bookmarks || [],
      halfPages: Array.isArray(s.halfPages) ? s.halfPages : [],
      halfPageMode: !!s.halfPageMode,
      bookmarkLabels: s.bookmarkLabels || {},
      autoCrop: !!s.autoCrop,
      cropActive: s.cropActive !== undefined ? !!s.cropActive : !!s.autoCrop,
      manualCrops: s.manualCrops && Object.keys(s.manualCrops).length ? s.manualCrops : undefined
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

export async function applyLightweightDbPayload(payload, onProgress) {
  let matchedScores = 0;
  let ignoredScores = 0;
  const oldIdToLocalScore = new Map();

  const folders = payload.folders || [];
  const scoresMeta = payload.scoresMeta || [];
  const annotations = payload.annotations || [];
  const setlists = payload.setlists || [];
  const totalSteps = Math.max(1, folders.length + scoresMeta.length + annotations.length + setlists.length);
  let doneSteps = 0;

  const report = async (label, force = false) => {
    if (!onProgress) return;
    if (force || doneSteps % 8 === 0 || doneSteps >= totalSteps) {
      await onProgress({ done: doneSteps, total: totalSteps, label });
    }
  };

  for (const f of folders) {
    if (f && f.name && ensureFolderByNameFn) await ensureFolderByNameFn(f.name);
    doneSteps++;
  }
  await report('Syncing folders...', true);

  for (const meta of scoresMeta) {
    const localScore = matchScoreFromMeta(meta, meta.id);
    if (!localScore) {
      ignoredScores++;
      doneSteps++;
      continue;
    }
    matchedScores++;
    oldIdToLocalScore.set(meta.id, localScore);

    if (meta.contentHash && !localScore.contentHash) {
      localScore.contentHash = meta.contentHash;
    }
    if (meta.customTitle && meta.title) {
      localScore.title = meta.title;
      localScore.customTitle = true;
    }
    if (meta.folderName && !localScore.folderId && ensureFolderByNameFn) {
      localScore.folderId = await ensureFolderByNameFn(meta.folderName);
    }
    if (Array.isArray(meta.bookmarks)) {
      localScore.bookmarks = Array.from(new Set([...(localScore.bookmarks || []), ...meta.bookmarks])).sort((a, b) => a - b);
    }
    if (Array.isArray(meta.halfPages)) {
      localScore.halfPages = Array.from(new Set([...(localScore.halfPages || []), ...meta.halfPages])).sort((a, b) => a - b);
    }
    if (meta.halfPageMode) localScore.halfPageMode = true;
    if (meta.bookmarkLabels && typeof meta.bookmarkLabels === 'object') {
      localScore.bookmarkLabels = { ...(localScore.bookmarkLabels || {}), ...meta.bookmarkLabels };
    }
    if (meta.lastPage) localScore.lastPage = meta.lastPage;
    if (meta.autoCrop) localScore.autoCrop = true;
    if (meta.cropActive !== undefined) localScore.cropActive = !!meta.cropActive;
    if (meta.manualCrops && typeof meta.manualCrops === 'object') {
      localScore.manualCrops = { ...(localScore.manualCrops || {}), ...meta.manualCrops };
    }
    await dbPut('scores', localScore);
    doneSteps++;
    await report(`Syncing favorites (${matchedScores} scores)...`);
  }

  for (const ann of annotations) {
    const localScore = oldIdToLocalScore.get(ann.scoreId) || matchScoreFromMeta(ann.scoreMeta, ann.scoreId);
    if (localScore) {
      await dbPut('annotations', {
        key: `${localScore.id}_p${ann.page}`,
        scoreId: localScore.id,
        page: ann.page,
        strokes: ann.strokes || [],
        updatedAt: ann.updatedAt || Date.now()
      });
    }
    doneSteps++;
    await report(`Restoring annotations (${doneSteps}/${totalSteps})...`);
  }

  for (const sl of setlists) {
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
        name: sl.name || 'Setlist',
        items: mappedItems,
        updatedAt: sl.updatedAt || Date.now()
      });
    }
    doneSteps++;
    await report(`Restoring setlist: ${sl.name || 'Setlist'}...`, true);
  }

  if (ignoredScores > 0) {
    try {
      localStorage.setItem('leggio_pending_db', JSON.stringify(payload));
    } catch (e) {}
  } else {
    localStorage.removeItem('leggio_pending_db');
  }

  return { matchedScores, ignoredScores, syncedSetlists: setlists.length };
}

export async function autoSyncDirectoryIfConnected() {
  let localSynced = false;
  if (state.localDirHandle) {
    try {
      const fileHandle = await state.localDirHandle.getFileHandle('leggio-db.json', { create: true });
      const writable = await fileHandle.createWritable();
      await writable.write(JSON.stringify(await buildLightweightDbObject(), null, 2));
      await writable.close();
      localSynced = true;
    } catch (err) {}
  }

  const { token } = getGistConfig();
  if (token) {
    scheduleCloudGistPush(2500);
  } else if (localSynced) {
    markBackupDirty(false);
  }
}

export function initBackup({ refreshLibraryData, ensureFolderByName }) {
  refreshLibraryDataFn = refreshLibraryData;
  ensureFolderByNameFn = ensureFolderByName;

  window.addEventListener('online', () => {
    updateGistModalUI();
    if (isCloudDirty()) {
      pushToCloudGist({ silent: true });
    }
  });
  window.addEventListener('offline', () => updateGistModalUI());
  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'visible' && navigator.onLine && isCloudDirty()) {
      pushToCloudGist({ silent: true });
    }
  });

  document.getElementById('btn-gist-connect')?.addEventListener('click', async () => {
    const token = (document.getElementById('gist-token-input')?.value || '').trim();
    const gistId = (document.getElementById('gist-id-input')?.value || '').trim();
    if (!token) {
      showToast('Paste your GitHub Personal Access Token first');
      return;
    }
    localStorage.setItem(GIST_TOKEN_KEY, token);
    if (gistId) localStorage.setItem(GIST_ID_KEY, gistId);
    else localStorage.removeItem(GIST_ID_KEY);

    if (state.scores.length === 0 && !isCloudDirty()) {
      await pullFromCloudGistIfNewer({ silent: false, force: true });
    } else {
      await pushToCloudGist({ silent: false });
    }
  });

  document.getElementById('btn-gist-sync-now')?.addEventListener('click', async () => {
    if (isCloudDirty()) {
      await pushToCloudGist({ silent: false });
    } else {
      await pullFromCloudGistIfNewer({ silent: false, force: true });
    }
  });

  document.getElementById('btn-gist-disconnect')?.addEventListener('click', () => {
    clearTimeout(cloudPushTimer);
    localStorage.removeItem(GIST_TOKEN_KEY);
    localStorage.removeItem(GIST_ID_KEY);
    setCloudDirty(false);
    updateGistModalUI('Disconnected from GitHub Gist');
    showToast('GitHub Gist disconnected');
  });

  document.getElementById('btn-open-backup-modal').addEventListener('click', () => {
    document.getElementById('backup-status-msg').textContent = '';
    updateGistModalUI();
    const connectBtn = document.getElementById('btn-connect-local-dir');
    const ipadNotice = document.getElementById('ipados-autosync-notice');
    const exportTitle = document.getElementById('export-notes-title');
    const exportDesc = document.getElementById('export-notes-desc');

    if (!isIPadOS && typeof window.showDirectoryPicker === 'function') {
      connectBtn.style.display = 'flex';
      ipadNotice.style.display = 'none';
      exportTitle.textContent = 'Save Notes, Setlists & Favorites Only (leggio-db.json)';
      exportDesc.textContent = 'Choose where to save or overwrite the file in your folder';
    } else {
      connectBtn.style.display = 'none';
      ipadNotice.style.display = 'block';
      exportTitle.textContent = 'Save leggio-db.json to Folder';
      exportDesc.textContent = 'Opens "Save to Files" to save notes, favorites and setlists';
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
          statusEl.textContent = 'leggio-db.json ready for "Save to Files".';
          return;
        }
      }

      if (!isIPadOS && typeof window.showSaveFilePicker === 'function') {
        try {
          const handle = await window.showSaveFilePicker({
            suggestedName: 'leggio-db.json',
            types: [{ description: 'Leggio PDF Database', accept: { 'application/json': ['.json'] } }]
          });
          const writable = await handle.createWritable();
          await writable.write(jsonText);
          await writable.close();
          markBackupDirty(false);
          statusEl.textContent = 'leggio-db.json saved to folder.';
          return;
        } catch (pickerErr) {
          if (pickerErr && pickerErr.name === 'AbortError') return;
        }
      }

      triggerBinaryDownload(new Blob([jsonText], { type: 'application/json' }), 'leggio-db.json');
      markBackupDirty(false);
      statusEl.textContent = 'leggio-db.json downloaded.';
    } catch (err) {
      if (err && err.name === 'AbortError') return;
      statusEl.textContent = 'Error saving leggio-db.json.';
    }
  });

  document.getElementById('btn-connect-local-dir').addEventListener('click', async () => {
    try {
      const handle = await window.showDirectoryPicker({ mode: 'readwrite' });
      state.localDirHandle = handle;
      document.getElementById('local-dir-title').textContent = `Connected folder: ${handle.name}`;
      document.getElementById('local-dir-desc').textContent = 'Auto-Sync active on leggio-db.json';
      await autoSyncDirectoryIfConnected();
      showToast(`Auto-Sync connected to "${handle.name}"`);
    } catch (err) {
      if (err && err.name !== 'AbortError') showToast('Unable to connect local folder');
    }
  });

  document.getElementById('btn-export-backup').addEventListener('click', async () => {
    const statusEl = document.getElementById('backup-status-msg');
    statusEl.textContent = 'Creating full ZIP archive...';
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
        statusEl.textContent = 'Full ZIP backup exported.';
      } else {
        triggerBinaryDownload(new Blob([JSON.stringify(payload, null, 2)], { type: 'application/json' }), 'leggio-db.json');
        statusEl.textContent = 'JSZip offline: exported leggio-db.json.';
      }
    } catch (err) {
      statusEl.textContent = 'Error creating backup.';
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
    statusEl.textContent = 'Restoring backup...';

    try {
      if (file.name.toLowerCase().endsWith('.zip') && window.JSZip) {
        const zip = await window.JSZip.loadAsync(await file.arrayBuffer());
        const dbFile = zip.file('leggio-db.json');
        if (!dbFile) throw new Error('leggio-db.json not found');
        const payload = JSON.parse(await dbFile.async('string'));

        for (const meta of payload.scoresMeta || []) {
          const exists = state.scores.find(
            (s) =>
              (meta.contentHash && s.contentHash === meta.contentHash) ||
              s.id === meta.id ||
              s.fileName === meta.fileName
          );
          const pdfEntry = zip.file(`pdfs/${meta.id}.pdf`);
          if (!exists && pdfEntry) {
            const rawBuf = await pdfEntry.async('arraybuffer');
            await dbPut('scores', {
              id: meta.id,
              contentHash: meta.contentHash || (await computePdfFingerprint(rawBuf)),
              title: meta.title,
              customTitle: !!meta.customTitle,
              fileName: meta.fileName,
              originalFileName: meta.fileName,
              relativePath: meta.relativePath,
              folderId: meta.folderName && ensureFolderByNameFn ? await ensureFolderByNameFn(meta.folderName) : null,
              data: rawBuf,
              lastPage: meta.lastPage || 1,
              bookmarks: meta.bookmarks || [],
              updatedAt: Date.now()
            });
          }
        }
        if (refreshLibraryDataFn) await refreshLibraryDataFn();
        const stats = await applyLightweightDbPayload(payload);
        if (refreshLibraryDataFn) await refreshLibraryDataFn();
        statusEl.textContent = `ZIP restore complete: ${stats.matchedScores} scores updated.`;
      } else {
        const stats = await applyLightweightDbPayload(JSON.parse(await file.text()));
        if (refreshLibraryDataFn) await refreshLibraryDataFn();
        if (state.scores.length === 0 && stats.ignoredScores > 0) {
          statusEl.textContent = `Notes for ${stats.ignoredScores} scores ready! Now click "Import Folder" (or "Load PDF") to select your PDFs: they will link automatically.`;
        } else {
          statusEl.textContent = `Restore complete: ${stats.matchedScores} scores updated${
            stats.ignoredScores > 0 ? ` (${stats.ignoredScores} missing PDFs skipped)` : ''
          }.`;
        }
      }
      markBackupDirty(false);
      if (getGistConfig().token) scheduleCloudGistPush(500);
    } catch (err) {
      statusEl.textContent = 'Invalid or corrupted backup file.';
    }
  });
}
