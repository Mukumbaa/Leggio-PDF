import { state, isIPadOS, normalizeText, triggerBinaryDownload } from './state.js';
import { dbPut, dbGetAll } from './db.js';
import { markBackupDirty, openModal, showToast } from './ui.js';

const GIST_TOKEN_KEY = 'leggio_gist_token';
const GIST_ID_KEY = 'leggio_gist_id';
const GIST_FILENAME = 'leggio-db.json';
const GIST_DESC = 'Leggio PDF Sync Database';
const CLOUD_DIRTY_KEY = 'leggio_cloud_dirty';
const CLOUD_LAST_SYNC_KEY = 'leggio_last_cloud_sync_at';
const CLOUD_REMOTE_UPDATED_AT_KEY = 'leggio_last_remote_updated_at';
const LIBRARY_PUSH_MS = 2500;
const READER_IDLE_PUSH_MS = 8000;

function isReaderOpen() {
  const readerEl = document.getElementById('view-reader');
  return !!(readerEl && readerEl.style.display !== 'none');
}

function isActiveInteraction() {
  return !!(state.isDrawing || state.isDraggingSelection || state.isDraggingDivider);
}

let refreshLibraryDataFn = null;
let ensureFolderByNameFn = null;
let cloudPushTimer = null;
let cloudSyncInFlight = false;
let localEditSeq = 0;
let pendingSyncRequest = null;
let activeSyncPromise = null;
let syncFollowUpTimer = null;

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
    cache: 'no-store',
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
  let privateFallback = null;
  for (let page = 1; page <= 5; page++) {
    const list = await gistRequest(`/gists?per_page=100&page=${page}`, token);
    if (!Array.isArray(list) || list.length === 0) break;

    const exact = list.find(
      (g) => g && g.files && g.files[GIST_FILENAME] && g.description === GIST_DESC
    );
    if (exact) return exact.id;

    if (!privateFallback) {
      privateFallback = list.find(
        (g) => g && g.files && g.files[GIST_FILENAME] && !g.public
      ) || null;
    }

    if (list.length < 100) break;
  }
  return privateFallback ? privateFallback.id : null;
}

function stableStringify(value) {
  if (value === null || typeof value !== 'object') return JSON.stringify(value);
  if (Array.isArray(value)) return '[' + value.map((v) => stableStringify(v)).join(',') + ']';
  const keys = Object.keys(value)
    .filter((k) => value[k] !== undefined)
    .sort();
  return '{' + keys.map((k) => JSON.stringify(k) + ':' + stableStringify(value[k])).join(',') + '}';
}

function findMatchingMetaIndex(list, targetMeta, targetFallbackId) {
  if (targetMeta && targetMeta.contentHash) {
    const idx = list.findIndex((m) => m && m.contentHash && m.contentHash === targetMeta.contentHash);
    if (idx >= 0) return idx;
  }
  const id = targetFallbackId || (targetMeta && targetMeta.id);
  if (id) {
    const idx = list.findIndex((m) => m && m.id === id);
    if (idx >= 0) return idx;
  }
  if (!targetMeta) return -1;
  if (targetMeta.relativePath) {
    const idx = list.findIndex((m) => m && m.relativePath === targetMeta.relativePath);
    if (idx >= 0) return idx;
  }
  if (targetMeta.fileName) {
    const norm = normalizeText(targetMeta.fileName);
    const idx = list.findIndex((m) => m && normalizeText(m.fileName) === norm);
    if (idx >= 0) return idx;
  }
  if (targetMeta.title) {
    const norm = normalizeText(targetMeta.title);
    const idx = list.findIndex((m) => m && normalizeText(m.title) === norm);
    if (idx >= 0) return idx;
  }
  return -1;
}

function getScoreIdentityKey(meta, fallbackId) {
  if (meta && meta.contentHash) return `hash:${meta.contentHash}`;
  const id = fallbackId || (meta && meta.id);
  if (meta && meta.relativePath) return `rel:${meta.relativePath}`;
  if (meta && meta.fileName) return `file:${normalizeText(meta.fileName)}`;
  if (meta && meta.title) return `title:${normalizeText(meta.title)}`;
  return id ? `id:${id}` : 'unknown';
}

function normalizeScoreMetaForCompare(meta) {
  if (!meta) return '';
  return stableStringify({
    contentHash: meta.contentHash || null,
    title: meta.title || '',
    customTitle: !!meta.customTitle,
    fileName: meta.fileName || '',
    relativePath: meta.relativePath || '',
    folderName: meta.folderName || null,
    tags: Array.isArray(meta.tags)
    ? [...new Set(meta.tags.map((t) => String(t || '').trim()).filter(Boolean))].sort((a, b) => a.localeCompare(b))
    : [],
    lastPage: meta.lastPage || 1,
    bookmarks: Array.isArray(meta.bookmarks) ? [...new Set(meta.bookmarks)].sort((a, b) => a - b) : [],
    halfPages: Array.isArray(meta.halfPages) ? [...new Set(meta.halfPages)].sort((a, b) => a - b) : [],
    halfPageMode: !!meta.halfPageMode,
    twoPageCoverOffset: !!meta.twoPageCoverOffset,
    pageRotations: meta.pageRotations && Object.keys(meta.pageRotations).length ? meta.pageRotations : undefined,
    halfPageSplits:
      meta.halfPageSplits && Object.keys(meta.halfPageSplits).length ? meta.halfPageSplits : undefined,
    bookmarkLabels: meta.bookmarkLabels && typeof meta.bookmarkLabels === 'object' ? meta.bookmarkLabels : {},
    autoCrop: !!meta.autoCrop,
    cropActive: meta.cropActive !== undefined ? !!meta.cropActive : !!meta.autoCrop,
    manualCrops: meta.manualCrops && Object.keys(meta.manualCrops).length ? meta.manualCrops : undefined
  });
}

function hasScoreUserMetadata(meta) {
  if (!meta) return false;
  return !!(
    meta.customTitle ||
    meta.folderName ||
    meta.folderId ||
    (Array.isArray(meta.tags) && meta.tags.length > 0) ||
    (meta.lastPage || 1) > 1 ||
    (Array.isArray(meta.bookmarks) && meta.bookmarks.length > 0) ||
    (Array.isArray(meta.halfPages) && meta.halfPages.length > 0) ||
    meta.halfPageMode ||
    meta.twoPageCoverOffset ||
    meta.autoCrop ||
    meta.cropActive ||
    (meta.bookmarkLabels && Object.keys(meta.bookmarkLabels).length > 0) ||
    (meta.halfPageSplits && Object.keys(meta.halfPageSplits).length > 0) ||
    (meta.pageRotations && Object.keys(meta.pageRotations).length > 0) ||
    (meta.manualCrops && Object.keys(meta.manualCrops).length > 0)
  );
}

function mergeScoreMeta(localMeta, remoteMeta, preferLocal) {
  const localTs = Number(localMeta.updatedAt) || 0;
  const remoteTs = Number(remoteMeta.updatedAt) || 0;
  let localWins = localTs !== remoteTs ? localTs > remoteTs : preferLocal;
  if (
    localTs === 0 &&
    remoteTs === 0 &&
    localWins &&
    !hasScoreUserMetadata(localMeta) &&
    hasScoreUserMetadata(remoteMeta)
  ) {
    localWins = false;
  }
  const winner = localWins ? localMeta : remoteMeta;
  const loser = localWins ? remoteMeta : localMeta;

  let title = winner.title;
  let customTitle = !!winner.customTitle;
  if (localMeta.customTitle && !remoteMeta.customTitle) {
    title = localMeta.title;
    customTitle = true;
  } else if (remoteMeta.customTitle && !localMeta.customTitle) {
    title = remoteMeta.title;
    customTitle = true;
  }

  const winnerLabels =
    winner.bookmarkLabels && typeof winner.bookmarkLabels === 'object' ? { ...winner.bookmarkLabels } : {};
  const winnerCrops =
    winner.manualCrops && typeof winner.manualCrops === 'object' ? { ...winner.manualCrops } : {};
  const winnerSplits =
    winner.halfPageSplits && typeof winner.halfPageSplits === 'object' ? { ...winner.halfPageSplits } : {};
  const winnerRotations =
    winner.pageRotations && typeof winner.pageRotations === 'object' ? { ...winner.pageRotations } : {};
  const winnerBookmarks = Array.isArray(winner.bookmarks)
    ? [...new Set(winner.bookmarks)].sort((a, b) => a - b)
    : [];
  const winnerHalfPages = Array.isArray(winner.halfPages)
    ? [...new Set(winner.halfPages)].sort((a, b) => a - b)
    : [];
  const winnerTags = Array.isArray(winner.tags)
    ? Array.from(new Set(winner.tags.map((t) => String(t || '').trim()).filter(Boolean)))
    : [];

  const merged = {
    id: localMeta.id,
    contentHash: localMeta.contentHash || remoteMeta.contentHash || null,
    title,
    customTitle,
    fileName: localMeta.fileName || remoteMeta.fileName,
    relativePath: localMeta.relativePath || remoteMeta.relativePath,
    folderName: winner.folderName !== undefined ? (winner.folderName || null) : (loser.folderName || null),
    lastPage: winner.lastPage || loser.lastPage || 1,
    bookmarks: winnerBookmarks,
    tags: winnerTags,
    halfPages: winnerHalfPages,
    halfPageMode: winner.halfPageMode !== undefined ? !!winner.halfPageMode : !!loser.halfPageMode,
    twoPageCoverOffset:
      winner.twoPageCoverOffset !== undefined
        ? !!winner.twoPageCoverOffset
        : !!loser.twoPageCoverOffset,
    pageRotations: Object.keys(winnerRotations).length ? winnerRotations : undefined,
    halfPageSplits: Object.keys(winnerSplits).length ? winnerSplits : undefined,
    bookmarkLabels: winnerLabels,
    autoCrop: winner.autoCrop !== undefined ? !!winner.autoCrop : !!loser.autoCrop,
    cropActive: winner.cropActive !== undefined ? !!winner.cropActive : !!winner.autoCrop,
    manualCrops: Object.keys(winnerCrops).length ? winnerCrops : undefined
  };

  const maxTs = Math.max(localTs, remoteTs);
  if (maxTs > 0) merged.updatedAt = maxTs;

  const differsFromRemote =
    normalizeScoreMetaForCompare(merged) !== normalizeScoreMetaForCompare(remoteMeta);
  return { merged, differsFromRemote };
}

function getSetlistItemKey(item) {
  const scoreKey = getScoreIdentityKey(item.scoreMeta, item.scoreId);
  return `${scoreKey}::${item.fromPage || 1}-${item.toPage || item.fromPage || 1}`;
}

function normalizeSetlistForCompare(sl) {
  return stableStringify({
    id: sl.id,
    name: sl.name || 'Setlist',
    deleted: !!sl.deleted,
    updatedAt: Number(sl.updatedAt) || 0,
    items: sl.deleted
      ? []
      : (sl.items || []).map((it) => ({
          id: it.id || '',
          scoreKey: getScoreIdentityKey(it.scoreMeta, it.scoreId),
          fromPage: it.fromPage || 1,
          toPage: it.toPage || it.fromPage || 1,
          pieceTitle: it.pieceTitle || ''
        }))
  });
}

function buildMergedCloudPayload(localPayload, remotePayload, { preferLocal = false } = {}) {
  if (!remotePayload || remotePayload.app !== 'LeggioPDF') {
    return { mergedPayload: localPayload, needsPush: true };
  }

  let needsPush = false;

  // 1. Folders (LWW by id, supports rename & delete tombstones)
  const remoteFoldersById = new Map();
  for (const f of remotePayload.folders || []) {
    if (f && f.id) remoteFoldersById.set(f.id, f);
    else if (f && f.name) remoteFoldersById.set(`name:${normalizeText(f.name)}`, f);
  }
  const mergedFolders = [];
  const handledFolderKeys = new Set();

  for (const lF of localPayload.folders || []) {
    if (!lF) continue;
    const key = lF.id || `name:${normalizeText(lF.name)}`;
    handledFolderKeys.add(key);
    const rF = remoteFoldersById.get(key);
    if (!rF) {
      mergedFolders.push(lF);
      needsPush = true;
      continue;
    }
    const localTs = Number(lF.updatedAt) || Number(lF.createdAt) || 0;
    const remoteTs = Number(rF.updatedAt) || Number(rF.createdAt) || 0;
    const localWins = localTs !== remoteTs ? localTs > remoteTs : preferLocal;
    const winner = localWins ? lF : rF;
    mergedFolders.push(winner);
    if (
      localWins &&
      (lF.name !== rF.name || !!lF.deleted !== !!rF.deleted || localTs > remoteTs)
    ) {
      needsPush = true;
    }
  }
  for (const [key, rF] of remoteFoldersById.entries()) {
    if (!handledFolderKeys.has(key)) mergedFolders.push(rF);
  }

  // 2. ScoresMeta
  const remoteScores = Array.isArray(remotePayload.scoresMeta) ? remotePayload.scoresMeta : [];
  const matchedRemoteIdx = new Set();
  const mergedScoresMeta = [];

  for (const localMeta of localPayload.scoresMeta || []) {
    const rIdx = findMatchingMetaIndex(remoteScores, localMeta, localMeta.id);
    if (rIdx < 0) {
      mergedScoresMeta.push(localMeta);
      needsPush = true;
    } else {
      matchedRemoteIdx.add(rIdx);
      const { merged, differsFromRemote } = mergeScoreMeta(localMeta, remoteScores[rIdx], preferLocal);
      mergedScoresMeta.push(merged);
      if (differsFromRemote) needsPush = true;
    }
  }
  remoteScores.forEach((rm, idx) => {
    if (!matchedRemoteIdx.has(idx)) mergedScoresMeta.push(rm);
  });

  // 3. Annotations
  const resolveAnnScope = (ann) => {
    const localMatch = matchScoreFromMeta(ann.scoreMeta, ann.scoreId);
    if (localMatch) return `local:${localMatch.id}`;
    return getScoreIdentityKey(ann.scoreMeta, ann.scoreId);
  };

  const annMap = new Map();
  for (const rAnn of remotePayload.annotations || []) {
    if (!rAnn || rAnn.page === undefined) continue;
    const key = `${resolveAnnScope(rAnn)}::p${rAnn.page}`;
    annMap.set(key, { source: 'remote', value: rAnn });
  }
  for (const lAnn of localPayload.annotations || []) {
    if (!lAnn || lAnn.page === undefined) continue;
    const key = `${resolveAnnScope(lAnn)}::p${lAnn.page}`;
    const existing = annMap.get(key);
    if (!existing) {
      annMap.set(key, { source: 'local', value: lAnn });
      needsPush = true;
    } else {
      const rAnn = existing.value;
      const localTs = Number(lAnn.updatedAt) || 0;
      const remoteTs = Number(rAnn.updatedAt) || 0;
      const localWins = localTs !== remoteTs ? localTs > remoteTs : preferLocal;
      if (localWins) {
        annMap.set(key, { source: 'local', value: lAnn });
        if (stableStringify(lAnn.strokes || []) !== stableStringify(rAnn.strokes || []) || localTs > remoteTs) {
          needsPush = true;
        }
      }
    }
  }

  // 4. Setlists (LWW by id, supports delete tombstones)
  const remoteSetlists = new Map();
  for (const rSl of remotePayload.setlists || []) {
    if (rSl && rSl.id) remoteSetlists.set(rSl.id, rSl);
  }
  const mergedSetlists = [];
  const handledSetlistIds = new Set();

  for (const lSl of localPayload.setlists || []) {
    if (!lSl || !lSl.id) continue;
    handledSetlistIds.add(lSl.id);
    const rSl = remoteSetlists.get(lSl.id);
    if (!rSl) {
      mergedSetlists.push(lSl);
      needsPush = true;
      continue;
    }

    const localTs = Number(lSl.updatedAt) || 0;
    const remoteTs = Number(rSl.updatedAt) || 0;
    const localWins = localTs !== remoteTs ? localTs > remoteTs : preferLocal;
    const winner = localWins ? lSl : rSl;
    const isDeleted = !!winner.deleted;
    const items = isDeleted ? [] : [...(winner.items || [])];

    if (!isDeleted && localWins && !rSl.deleted) {
      const seenItemIds = new Set(items.map((it) => it.id).filter(Boolean));
      const seenItemKeys = new Set(items.map((it) => getSetlistItemKey(it)));
      for (const rIt of rSl.items || []) {
        const existsLocally = !!matchScoreFromMeta(rIt.scoreMeta, rIt.scoreId);
        if (!existsLocally) {
          const itemKey = getSetlistItemKey(rIt);
          if ((!rIt.id || !seenItemIds.has(rIt.id)) && !seenItemKeys.has(itemKey)) {
            items.push(rIt);
            if (rIt.id) seenItemIds.add(rIt.id);
            seenItemKeys.add(itemKey);
          }
        }
      }
    }

    const mergedSl = isDeleted
      ? {
          id: lSl.id,
          name: winner.name || 'Setlist',
          items: [],
          deleted: true,
          updatedAt: Math.max(localTs, remoteTs) || Date.now()
        }
      : {
          ...winner,
          id: lSl.id,
          name: winner.name || 'Setlist',
          items,
          updatedAt: Math.max(localTs, remoteTs) || Date.now()
        };
    mergedSetlists.push(mergedSl);
    if (normalizeSetlistForCompare(mergedSl) !== normalizeSetlistForCompare(rSl)) {
      needsPush = true;
    }
  }

  for (const [id, rSl] of remoteSetlists.entries()) {
    if (!handledSetlistIds.has(id)) mergedSetlists.push(rSl);
  }

  const mergedPayload = {
    app: 'LeggioPDF',
    formatVersion: 3,
    exportedAt: new Date().toISOString(),
    folders: mergedFolders,
    scoresMeta: mergedScoresMeta,
    annotations: Array.from(annMap.values()).map((entry) => entry.value),
    setlists: mergedSetlists
  };

  return { mergedPayload, needsPush };
}

async function fetchRemoteGistState(token, gistId) {
  const gist = await gistRequest(`/gists/${gistId}`, token);
  const fileEntry = gist && gist.files && gist.files[GIST_FILENAME];
  if (!fileEntry) {
    return { gist, payload: null, missingFile: true };
  }

  let rawJson = fileEntry.content;
  if (fileEntry.truncated && fileEntry.raw_url) {
    const rawRes = await fetch(fileEntry.raw_url, { cache: 'no-store' });
    if (!rawRes.ok) {
      throw new Error(`Unable to fetch full ${GIST_FILENAME} (${rawRes.status})`);
    }
    rawJson = await rawRes.text();
  }

  if (!rawJson) return { gist, payload: null, missingFile: true };
  const parsed = JSON.parse(rawJson);
  if (!parsed || parsed.app !== 'LeggioPDF') {
    return { gist, payload: null, missingFile: true };
  }
  return { gist, payload: parsed, missingFile: false };
}

function queueFollowUpSync(request) {
  if (!pendingSyncRequest) {
    pendingSyncRequest = { ...request };
  } else {
    pendingSyncRequest.silent = pendingSyncRequest.silent && request.silent;
    pendingSyncRequest.force = pendingSyncRequest.force || request.force;
    if (request.mode === 'push' || pendingSyncRequest.mode === 'push') {
      pendingSyncRequest.mode = 'push';
    } else if (request.mode === 'pull' && pendingSyncRequest.mode === 'auto') {
      pendingSyncRequest.mode = 'pull';
    }
  }
}

export async function syncWithCloudGist({ silent = true, force = false, mode = 'auto' } = {}) {
  const { token } = getGistConfig();
  let { gistId } = getGistConfig();
  if (!token) return false;

  const effectiveMode = mode === 'auto' ? (isCloudDirty() ? 'push' : 'pull') : mode;
  const preferLocal = effectiveMode === 'push';

  if (!navigator.onLine) {
    if (preferLocal) setCloudDirty(true);
    updateGistModalUI();
    return false;
  }

  if (cloudSyncInFlight) {
    queueFollowUpSync({ silent, force, mode: effectiveMode });
    return false;
  }

  cloudSyncInFlight = true;
  let resolveActiveSync = null;
  activeSyncPromise = new Promise((r) => {
    resolveActiveSync = r;
  });
  const seqAtStart = localEditSeq;
  const dirtyAtStart = isCloudDirty();
  const hadExplicitGistId = !!gistId;

  updateGistModalUI(preferLocal ? 'Syncing with GitHub Gist...' : 'Checking GitHub Gist for updates...');

  try {
    if (!gistId) {
      gistId = await findExistingLeggioGist(token);
      if (gistId) localStorage.setItem(GIST_ID_KEY, gistId);
    }

    let remoteGist = null;
    let remotePayload = null;
    let missingFile = false;

    if (gistId) {
      try {
        const fetched = await fetchRemoteGistState(token, gistId);
        remoteGist = fetched.gist;
        remotePayload = fetched.payload;
        missingFile = fetched.missingFile;
      } catch (getErr) {
        if (getErr && getErr.status === 404) {
          if (hadExplicitGistId) {
            const msg = 'Gist ID not found — check the ID or leave blank to auto-find';
            updateGistModalUI(msg);
            if (!silent) showToast(msg);
            return false;
          }
          localStorage.removeItem(GIST_ID_KEY);
          gistId = null;
        } else {
          throw getErr;
        }
      }
    }

    if (!gistId) {
      const payload = await buildLightweightDbObject();
      const created = await gistRequest('/gists', token, {
        method: 'POST',
        body: JSON.stringify({
          description: GIST_DESC,
          public: false,
          files: { [GIST_FILENAME]: { content: JSON.stringify(payload, null, 2) } }
        })
      });
      if (created && created.id) {
        localStorage.setItem(GIST_ID_KEY, created.id);
      }
      const syncTs = Date.parse(payload.exportedAt) || Date.now();
      localStorage.setItem(CLOUD_LAST_SYNC_KEY, String(syncTs));
      if (created && created.updated_at) {
        localStorage.setItem(CLOUD_REMOTE_UPDATED_AT_KEY, created.updated_at);
      }
      if (localEditSeq === seqAtStart && !pendingSyncRequest) {
        setCloudDirty(false);
        markBackupDirty(false);
      }
      updateGistModalUI();
      if (!silent) showToast('Created private GitHub Gist and synced');
      return true;
    }

    if (missingFile) {
      if (effectiveMode === 'pull' && state.scores.length === 0 && !dirtyAtStart) {
        const msg = `No valid ${GIST_FILENAME} found in this Gist`;
        updateGistModalUI(msg);
        if (!silent) showToast(msg);
        return false;
      }
      const payload = await buildLightweightDbObject();
      const patched = await gistRequest(`/gists/${gistId}`, token, {
        method: 'PATCH',
        body: JSON.stringify({
          description: GIST_DESC,
          files: { [GIST_FILENAME]: { content: JSON.stringify(payload, null, 2) } }
        })
      });
      localStorage.setItem(CLOUD_LAST_SYNC_KEY, String(Date.parse(payload.exportedAt) || Date.now()));
      if (patched && patched.updated_at) {
        localStorage.setItem(CLOUD_REMOTE_UPDATED_AT_KEY, patched.updated_at);
      }
      if (localEditSeq === seqAtStart && !pendingSyncRequest) {
        setCloudDirty(false);
        markBackupDirty(false);
      }
      updateGistModalUI();
      if (!silent) showToast('Initialized GitHub Gist and synced');
      return true;
    }

    const remoteUpdatedAt = (remoteGist && remoteGist.updated_at) || '';
    const lastRemoteUpdatedAt = localStorage.getItem(CLOUD_REMOTE_UPDATED_AT_KEY) || '';
    const remoteTs = Date.parse(remotePayload.exportedAt) || 0;
    const localSyncTs = Number(localStorage.getItem(CLOUD_LAST_SYNC_KEY) || 0);
    const remoteChanged =
      !lastRemoteUpdatedAt ||
      (remoteUpdatedAt && remoteUpdatedAt !== lastRemoteUpdatedAt) ||
      remoteTs > localSyncTs + 1000;

    if (effectiveMode === 'pull' && !force && !dirtyAtStart && !remoteChanged) {
      updateGistModalUI();
      return false;
    }

    const localPayload = await buildLightweightDbObject();
    const { mergedPayload, needsPush } = buildMergedCloudPayload(localPayload, remotePayload, {
      preferLocal
    });

    let stats = { matchedScores: 0, ignoredScores: 0, syncedSetlists: 0 };
    const shouldApplyLocally = remoteChanged || force || !preferLocal;
    if (shouldApplyLocally) {
      stats = await applyLightweightDbPayload(mergedPayload, null, {
        preferLocal,
        forceOverwrite: false
      });
      if (!isReaderOpen() && !isActiveInteraction()) {
        if (refreshLibraryDataFn) await refreshLibraryDataFn();
        if (state.currentScore) {
          const freshScore = state.scores.find((s) => s.id === state.currentScore.id);
          if (freshScore) state.currentScore = freshScore;
        }
        if (Array.isArray(state.virtualPages) && state.virtualPages.length > 0) {
          state.virtualPages.forEach((vp) => {
            const freshScore = state.scores.find((s) => s.id === vp.scoreId);
            if (freshScore) vp.score = freshScore;
          });
        }
      }
    }

    let finalUpdatedAt = remoteUpdatedAt;
    if (needsPush) {
      updateGistModalUI('Uploading merged leggio-db.json to GitHub Gist...');
      const patched = await gistRequest(`/gists/${gistId}`, token, {
        method: 'PATCH',
        body: JSON.stringify({
          description: GIST_DESC,
          files: { [GIST_FILENAME]: { content: JSON.stringify(mergedPayload, null, 2) } }
        })
      });
      if (patched && patched.updated_at) finalUpdatedAt = patched.updated_at;
    }

    localStorage.setItem(CLOUD_LAST_SYNC_KEY, String(Date.now()));
    if (finalUpdatedAt) {
      localStorage.setItem(CLOUD_REMOTE_UPDATED_AT_KEY, finalUpdatedAt);
    }

    if (localEditSeq === seqAtStart && !pendingSyncRequest) {
      setCloudDirty(false);
      markBackupDirty(false);
    }

    updateGistModalUI();
    if (!silent) {
      if (needsPush && shouldApplyLocally && remoteChanged) {
        showToast(`Cloud sync & merge complete (${stats.matchedScores} scores)`);
      } else if (needsPush) {
        showToast('Synced to GitHub Gist');
      } else if (shouldApplyLocally && remoteChanged) {
        showToast(`Cloud sync complete (${stats.matchedScores} scores updated)`);
      } else {
        showToast('Already up to date with GitHub Gist');
      }
    } else if (shouldApplyLocally && remoteChanged && !needsPush && stats.matchedScores > 0) {
      showToast('Library synced from GitHub Gist');
    }

    return needsPush || (shouldApplyLocally && remoteChanged);
  } catch (err) {
    if (preferLocal || dirtyAtStart) {
      setCloudDirty(true);
      markBackupDirty(true);
    }
    const msg =
      err && (err.status === 401 || err.status === 403)
        ? 'Invalid GitHub token or missing "gist" permission'
        : 'Offline or network error — changes kept safely locally';
    updateGistModalUI(msg);
    if (!silent) showToast(msg);
    return false;
  } finally {
    cloudSyncInFlight = false;
    if (pendingSyncRequest && navigator.onLine) {
      const next = pendingSyncRequest;
      pendingSyncRequest = null;
      clearTimeout(syncFollowUpTimer);
      syncFollowUpTimer = setTimeout(() => {
        syncFollowUpTimer = null;
        syncWithCloudGist(next);
      }, 150);
    }
    if (resolveActiveSync) resolveActiveSync();
    activeSyncPromise = null;
  }
}

export async function pushToCloudGist({ silent = true } = {}) {
  return syncWithCloudGist({ silent, force: true, mode: 'push' });
}

export async function pullFromCloudGistIfNewer({ silent = true, force = false } = {}) {
  return syncWithCloudGist({ silent, force, mode: isCloudDirty() && !force ? 'push' : 'pull' });
}

export async function syncCloudGistOnStartup() {
  const { token } = getGistConfig();
  if (!token || !navigator.onLine) return;
  await syncWithCloudGist({ silent: true, force: false, mode: isCloudDirty() ? 'push' : 'pull' });
}

function armCloudPushTimer(delayMs) {
  clearTimeout(cloudPushTimer);
  cloudPushTimer = null;
  const { token } = getGistConfig();
  if (!token || !navigator.onLine) return;
  cloudPushTimer = setTimeout(() => {
    cloudPushTimer = null;
    if (isActiveInteraction()) {
      armCloudPushTimer(3000);
      return;
    }
    syncWithCloudGist({ silent: true, force: true, mode: 'push' });
  }, delayMs);
}

function scheduleCloudGistPush(delayMs = LIBRARY_PUSH_MS) {
  const { token } = getGistConfig();
  if (!token) return;
  localEditSeq++;
  setCloudDirty(true);
  if (!navigator.onLine) {
    updateGistModalUI();
    return;
  }
  armCloudPushTimer(delayMs);
}

export function isCloudSyncBusy() {
  return !!(cloudSyncInFlight || pendingSyncRequest || syncFollowUpTimer);
}

export async function waitForCloudSyncIdle(timeoutMs = 2500) {
  const deadline = Date.now() + timeoutMs;
  while (isCloudSyncBusy() && Date.now() < deadline) {
    if (activeSyncPromise) {
      await Promise.race([
        activeSyncPromise.catch(() => {}),
        new Promise((r) => setTimeout(r, Math.max(40, deadline - Date.now())))
      ]);
    } else {
      await new Promise((r) => setTimeout(r, 40));
    }
  }
}

export function flushCloudSyncIfDirty() {
  const { token } = getGistConfig();
  if (!token || !navigator.onLine || !isCloudDirty()) return Promise.resolve(false);
  clearTimeout(cloudPushTimer);
  cloudPushTimer = null;
  return syncWithCloudGist({ silent: true, force: true, mode: 'push' });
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
  const [allAnnotations, allFolders, allSetlists] = await Promise.all([
    dbGetAll('annotations'),
    dbGetAll('folders'),
    dbGetAll('setlists')
  ]);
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
    folders: allFolders,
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
      tags: Array.isArray(s.tags) ? s.tags : [],
      halfPages: Array.isArray(s.halfPages) ? s.halfPages : [],
      halfPageMode: !!s.halfPageMode,
      twoPageCoverOffset: !!s.twoPageCoverOffset,
      pageRotations:
        s.pageRotations && Object.keys(s.pageRotations).length ? s.pageRotations : undefined,
      halfPageSplits:
        s.halfPageSplits && Object.keys(s.halfPageSplits).length ? s.halfPageSplits : undefined,
      bookmarkLabels: s.bookmarkLabels || {},
      autoCrop: !!s.autoCrop,
      cropActive: s.cropActive !== undefined ? !!s.cropActive : !!s.autoCrop,
      manualCrops: s.manualCrops && Object.keys(s.manualCrops).length ? s.manualCrops : undefined,
      updatedAt: Number(s.updatedAt) || undefined
    })),
    annotations: allAnnotations.map((a) => ({
      ...a,
      scoreMeta: scoreIdToMeta.get(a.scoreId) || null
    })),
    setlists: allSetlists.map((sl) =>
      sl.deleted
        ? {
            id: sl.id,
            name: sl.name || 'Setlist',
            items: [],
            deleted: true,
            updatedAt: Number(sl.updatedAt) || Date.now()
          }
        : {
            ...sl,
            items: (sl.items || []).map((it) => ({
              ...it,
              scoreMeta: scoreIdToMeta.get(it.scoreId) || null
            }))
          }
    )
  };
}

export async function applyLightweightDbPayload(payload, onProgress, options = {}) {
  const { preferLocal = false, forceOverwrite = false } = options;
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

  // 1. Folders (LWW by id, handles rename & delete tombstones)
  const existingFolders = await dbGetAll('folders');
  const existingFolderMap = new Map(existingFolders.map((f) => [f.id, f]));

  for (const f of folders) {
    if (f && f.id) {
      const existing = existingFolderMap.get(f.id);
      const localTs = existing ? Number(existing.updatedAt) || Number(existing.createdAt) || 0 : -1;
      const incomingTs = Number(f.updatedAt) || Number(f.createdAt) || 0;
      const shouldWrite =
        forceOverwrite ||
        !existing ||
        (incomingTs !== localTs ? incomingTs > localTs : !preferLocal);

      if (shouldWrite) {
        const record = f.deleted
          ? { id: f.id, name: f.name || '', deleted: true, updatedAt: incomingTs || Date.now() }
          : {
              id: f.id,
              name: f.name || 'Folder',
              createdAt: existing?.createdAt || f.createdAt || incomingTs || Date.now(),
              updatedAt: incomingTs || Date.now()
            };
        await dbPut('folders', record);
        existingFolderMap.set(f.id, record);
      }
    } else if (f && f.name && !f.deleted && ensureFolderByNameFn) {
      await ensureFolderByNameFn(f.name);
    }
    doneSteps++;
  }
  state.folders = Array.from(existingFolderMap.values())
    .filter((f) => f && !f.deleted)
    .sort((a, b) => a.name.localeCompare(b.name));
  await report('Syncing folders...', true);

  // 2. ScoresMeta
  for (const meta of scoresMeta) {
    const localScore = matchScoreFromMeta(meta, meta.id);
    if (!localScore) {
      ignoredScores++;
      doneSteps++;
      continue;
    }
    matchedScores++;
    oldIdToLocalScore.set(meta.id, localScore);

    const localTs = Number(localScore.updatedAt) || 0;
    const incomingTs = Number(meta.updatedAt) || 0;
    let applyIncomingFields = forceOverwrite || (incomingTs !== localTs ? incomingTs > localTs : !preferLocal);
    if (
      !applyIncomingFields &&
      localTs === 0 &&
      incomingTs === 0 &&
      !hasScoreUserMetadata(localScore) &&
      hasScoreUserMetadata(meta)
    ) {
      applyIncomingFields = true;
    }

    if (meta.contentHash && !localScore.contentHash) {
      localScore.contentHash = meta.contentHash;
    }
    if (meta.customTitle && meta.title && (applyIncomingFields || !localScore.customTitle)) {
      localScore.title = meta.title;
      localScore.customTitle = true;
    }

    if (applyIncomingFields) {
      if (meta.folderName && ensureFolderByNameFn) {
        localScore.folderId = await ensureFolderByNameFn(meta.folderName);
      } else if (meta.folderName === null) {
        localScore.folderId = null;
      }
      if (Array.isArray(meta.tags)) {
        const seenTags = new Set();
        const cleanTags = [];
        for (const rawTag of meta.tags) {
          const t = String(rawTag || '').trim();
          const norm = normalizeText(t);
          if (t && !seenTags.has(norm)) {
            seenTags.add(norm);
            cleanTags.push(t);
          }
        }
        if (cleanTags.length) localScore.tags = cleanTags;
        else delete localScore.tags;
      }
      if (Array.isArray(meta.bookmarks)) {
        localScore.bookmarks = [...new Set(meta.bookmarks)].sort((a, b) => a - b);
      }
      if (Array.isArray(meta.halfPages)) {
        localScore.halfPages = [...new Set(meta.halfPages)].sort((a, b) => a - b);
      }
      if (meta.bookmarkLabels && typeof meta.bookmarkLabels === 'object') {
        localScore.bookmarkLabels = { ...meta.bookmarkLabels };
      } else {
        delete localScore.bookmarkLabels;
      }
      if (meta.halfPageSplits && typeof meta.halfPageSplits === 'object' && Object.keys(meta.halfPageSplits).length) {
        localScore.halfPageSplits = { ...meta.halfPageSplits };
      } else {
        delete localScore.halfPageSplits;
      }
      if (meta.pageRotations && typeof meta.pageRotations === 'object' && Object.keys(meta.pageRotations).length) {
        localScore.pageRotations = { ...meta.pageRotations };
      } else {
        delete localScore.pageRotations;
      }
      if (meta.manualCrops && typeof meta.manualCrops === 'object' && Object.keys(meta.manualCrops).length) {
        localScore.manualCrops = { ...meta.manualCrops };
      } else {
        delete localScore.manualCrops;
      }
      if (meta.halfPageMode !== undefined) localScore.halfPageMode = !!meta.halfPageMode;
      if (meta.twoPageCoverOffset !== undefined) localScore.twoPageCoverOffset = !!meta.twoPageCoverOffset;
      if (meta.lastPage) localScore.lastPage = meta.lastPage;
      if (meta.autoCrop !== undefined) localScore.autoCrop = !!meta.autoCrop;
      if (meta.cropActive !== undefined) localScore.cropActive = !!meta.cropActive;
    } else if (meta.folderName && ensureFolderByNameFn && !localScore.folderId) {
      localScore.folderId = await ensureFolderByNameFn(meta.folderName);
    }

    if (incomingTs > localTs) localScore.updatedAt = incomingTs;

    await dbPut('scores', localScore);
    doneSteps++;
    await report(`Syncing favorites (${matchedScores} scores)...`);
  }

  // 3. Annotations
  const existingAnnotations = await dbGetAll('annotations');
  const existingAnnMap = new Map(existingAnnotations.map((a) => [a.key, a]));

  for (const ann of annotations) {
    const localScore = oldIdToLocalScore.get(ann.scoreId) || matchScoreFromMeta(ann.scoreMeta, ann.scoreId);
    if (localScore) {
      const key = `${localScore.id}_p${ann.page}`;
      const existing = existingAnnMap.get(key);
      const localTs = existing ? Number(existing.updatedAt) || 0 : -1;
      const incomingTs = Number(ann.updatedAt) || 0;
      const shouldWrite =
        forceOverwrite ||
        !existing ||
        (incomingTs !== localTs ? incomingTs > localTs : !preferLocal);

      if (shouldWrite) {
        const record = {
          key,
          scoreId: localScore.id,
          page: ann.page,
          strokes: ann.strokes || [],
          updatedAt: incomingTs || Date.now()
        };
        await dbPut('annotations', record);
        existingAnnMap.set(key, record);
      }
    }
    doneSteps++;
    await report(`Restoring annotations (${doneSteps}/${totalSteps})...`);
  }

  // 4. Setlists (LWW by id, handles delete tombstones)
  const existingSetlists = await dbGetAll('setlists');
  const existingSetlistMap = new Map(existingSetlists.map((s) => [s.id, s]));

  for (const sl of setlists) {
    if (sl && sl.deleted && sl.id) {
      const existing = existingSetlistMap.get(sl.id);
      const localTs = existing ? Number(existing.updatedAt) || 0 : -1;
      const incomingTs = Number(sl.updatedAt) || 0;
      const shouldWrite =
        forceOverwrite ||
        !existing ||
        (incomingTs !== localTs ? incomingTs > localTs : !preferLocal);

      if (shouldWrite) {
        const tombstone = {
          id: sl.id,
          name: sl.name || 'Setlist',
          items: [],
          deleted: true,
          updatedAt: incomingTs || Date.now()
        };
        await dbPut('setlists', tombstone);
        existingSetlistMap.set(sl.id, tombstone);
      }
      doneSteps++;
      await report('Syncing setlists...', true);
      continue;
    }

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
      const existing = existingSetlistMap.get(sl.id);
      const localTs = existing ? Number(existing.updatedAt) || 0 : -1;
      const incomingTs = Number(sl.updatedAt) || 0;
      const shouldWrite =
        forceOverwrite ||
        !existing ||
        (incomingTs !== localTs ? incomingTs > localTs : !preferLocal);

      if (shouldWrite) {
        const record = {
          id: sl.id || 'setlist_' + Date.now(),
          name: sl.name || 'Setlist',
          items: mappedItems,
          updatedAt: incomingTs || Date.now()
        };
        await dbPut('setlists', record);
        existingSetlistMap.set(record.id, record);
      }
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

  return {
    matchedScores,
    ignoredScores,
    syncedSetlists: setlists.filter((s) => s && !s.deleted).length
  };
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
    scheduleCloudGistPush(isReaderOpen() ? READER_IDLE_PUSH_MS : LIBRARY_PUSH_MS);
  } else if (localSynced) {
    markBackupDirty(false);
  }
}

function sanitizePathSegment(segment, fallback = 'item') {
  let clean = String(segment || '')
    .replace(/[\x00-\x1f<>:"/\\|?*]/g, '_')
    .replace(/\s+/g, ' ')
    .trim()
    .replace(/[. ]+$/g, '');
  if (!clean || clean === '.' || clean === '..') return fallback;
  if (/^(con|prn|aux|nul|com[1-9]|lpt[1-9])(\.|$)/i.test(clean)) {
    clean = `_${clean}`;
  }
  return clean;
}

function ensurePdfExtension(fileName) {
  const trimmed = String(fileName || '').trim() || 'score';
  return /\.pdf$/i.test(trimmed) ? trimmed : `${trimmed}.pdf`;
}

function splitSafePathParts(rawPath) {
  return String(rawPath || '')
    .replace(/\\/g, '/')
    .split('/')
    .map((seg) => seg.trim())
    .filter((seg) => seg && seg !== '.' && seg !== '..' && !/^[a-zA-Z]:$/.test(seg));
}

function resolveScoreZipPath(score, folderNameById, usedPathsLower) {
  const relParts = splitSafePathParts(score.relativePath);
  let dirParts =
    relParts.length > 1
      ? relParts.slice(0, -1).map((seg) => sanitizePathSegment(seg, 'Folder'))
      : [];

  if (dirParts.length === 0 && score.folderId && folderNameById.has(score.folderId)) {
    dirParts = [sanitizePathSegment(folderNameById.get(score.folderId), 'Folder')];
  }

  const relBase = relParts.length > 0 ? relParts[relParts.length - 1] : '';
  const rawFileName = score.originalFileName || score.fileName || relBase || score.title || score.id || 'score';
  const fileName = ensurePdfExtension(sanitizePathSegment(rawFileName, 'score'));

  let candidate = ['pdfs', ...dirParts, fileName].join('/');
  if (usedPathsLower.has(candidate.toLowerCase())) {
    const extMatch = fileName.match(/(\.pdf)$/i);
    const ext = extMatch ? extMatch[1] : '.pdf';
    const stem = fileName.replace(/\.pdf$/i, '') || 'score';
    let n = 2;
    do {
      candidate = ['pdfs', ...dirParts, `${stem} (${n})${ext}`].join('/');
      n++;
    } while (usedPathsLower.has(candidate.toLowerCase()));
  }

  usedPathsLower.add(candidate.toLowerCase());
  return candidate;
}

function findZipPdfEntry(zip, meta) {
  if (meta && typeof meta.zipPath === 'string') {
    const exact = zip.file(meta.zipPath);
    if (exact && !exact.dir) return exact;
  }
  if (meta && meta.id) {
    const legacy = zip.file(`pdfs/${meta.id}.pdf`);
    if (legacy && !legacy.dir) return legacy;
  }
  if (meta && meta.relativePath) {
    const parts = splitSafePathParts(meta.relativePath).map((seg) => sanitizePathSegment(seg, 'item'));
    if (parts.length > 0) {
      parts[parts.length - 1] = ensurePdfExtension(parts[parts.length - 1]);
      const byRel = zip.file(['pdfs', ...parts].join('/'));
      if (byRel && !byRel.dir) return byRel;
    }
  }
  return null;
}

export function initBackup({ refreshLibraryData, ensureFolderByName }) {
  refreshLibraryDataFn = refreshLibraryData;
  ensureFolderByNameFn = ensureFolderByName;

  window.addEventListener(
    'pointerdown',
    () => {
      if (isReaderOpen() && isCloudDirty() && cloudPushTimer !== null) {
        armCloudPushTimer(READER_IDLE_PUSH_MS);
      }
    },
    { passive: true, capture: true }
  );

  window.addEventListener('online', () => {
    updateGistModalUI();
    if (isReaderOpen() && isActiveInteraction()) return;
    if (isReaderOpen() && isCloudDirty()) {
      armCloudPushTimer(READER_IDLE_PUSH_MS);
      return;
    }
    syncWithCloudGist({ silent: true, force: false, mode: isCloudDirty() ? 'push' : 'pull' });
  });
  window.addEventListener('offline', () => updateGistModalUI());
  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'visible' && navigator.onLine && getGistConfig().token) {
      if (isReaderOpen() && (isActiveInteraction() || isCloudDirty())) {
        if (isCloudDirty()) armCloudPushTimer(READER_IDLE_PUSH_MS);
        return;
      }
      syncWithCloudGist({ silent: true, force: false, mode: isCloudDirty() ? 'push' : 'pull' });
    }
  });

  document.getElementById('btn-gist-connect')?.addEventListener('click', async () => {
    const token = (document.getElementById('gist-token-input')?.value || '').trim();
    const gistId = (document.getElementById('gist-id-input')?.value || '').trim();
    if (!token) {
      showToast('Paste your GitHub Personal Access Token first');
      return;
    }
    const prev = getGistConfig();
    const switchedSource = !prev.token || gistId !== prev.gistId;

    localStorage.setItem(GIST_TOKEN_KEY, token);
    if (gistId) localStorage.setItem(GIST_ID_KEY, gistId);
    else localStorage.removeItem(GIST_ID_KEY);

    if (switchedSource) {
      localStorage.removeItem(CLOUD_LAST_SYNC_KEY);
      localStorage.removeItem(CLOUD_REMOTE_UPDATED_AT_KEY);
    }

    const mode = switchedSource || (state.scores.length === 0 && !isCloudDirty()) ? 'pull' : 'auto';
    await syncWithCloudGist({ silent: false, force: true, mode });
  });

  document.getElementById('btn-gist-sync-now')?.addEventListener('click', async () => {
    await syncWithCloudGist({ silent: false, force: true, mode: 'auto' });
  });

  document.getElementById('btn-gist-disconnect')?.addEventListener('click', () => {
    clearTimeout(cloudPushTimer);
    clearTimeout(syncFollowUpTimer);
    syncFollowUpTimer = null;
    pendingSyncRequest = null;
    localStorage.removeItem(GIST_TOKEN_KEY);
    localStorage.removeItem(GIST_ID_KEY);
    localStorage.removeItem(CLOUD_LAST_SYNC_KEY);
    localStorage.removeItem(CLOUD_REMOTE_UPDATED_AT_KEY);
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
        const folderNameById = new Map(
          state.folders.filter((f) => f && f.id && f.name).map((f) => [f.id, f.name])
        );
        const usedPathsLower = new Set();
        const scoreExportMeta = new Map();

        for (const sc of state.scores) {
          if (!sc || !sc.data) continue;
          const zipPath = resolveScoreZipPath(sc, folderNameById, usedPathsLower);
          scoreExportMeta.set(sc.id, {
            zipPath,
            originalFileName: sc.originalFileName || sc.fileName || undefined
          });
          zip.file(zipPath, sc.data);
        }

        const zipPayload = {
          ...payload,
          scoresMeta: (payload.scoresMeta || []).map((meta) => {
            const extra = scoreExportMeta.get(meta.id);
            if (!extra) return meta;
            return {
              ...meta,
              zipPath: extra.zipPath,
              ...(extra.originalFileName ? { originalFileName: extra.originalFileName } : {})
            };
          })
        };

        zip.file('leggio-db.json', JSON.stringify(zipPayload, null, 2));
        triggerBinaryDownload(
          await zip.generateAsync({ type: 'blob' }),
          `leggio-backup-${new Date().toISOString().slice(0, 10)}.zip`
        );
        markBackupDirty(false);
        statusEl.textContent = 'Full ZIP backup exported.';
      } else {
        triggerBinaryDownload(
          new Blob([JSON.stringify(payload, null, 2)], { type: 'application/json' }),
          'leggio-db.json'
        );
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
          const exists = state.scores.find((s) => {
            if (meta.contentHash && s.contentHash) return s.contentHash === meta.contentHash;
            if (meta.id && s.id === meta.id) return true;
            if (meta.relativePath && s.relativePath) return s.relativePath === meta.relativePath;
            return !!meta.fileName && s.fileName === meta.fileName;
          });
          const pdfEntry = findZipPdfEntry(zip, meta);
          if (!exists && pdfEntry) {
            const rawBuf = await pdfEntry.async('arraybuffer');
            await dbPut('scores', {
              id: meta.id,
              contentHash: meta.contentHash || (await computePdfFingerprint(rawBuf)),
              title: meta.title,
              customTitle: !!meta.customTitle,
              fileName: meta.fileName,
              originalFileName: meta.originalFileName || meta.fileName,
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
        const stats = await applyLightweightDbPayload(payload, null, { forceOverwrite: true });
        if (refreshLibraryDataFn) await refreshLibraryDataFn();
        statusEl.textContent = `ZIP restore complete: ${stats.matchedScores} scores updated.`;
      } else {
        const stats = await applyLightweightDbPayload(JSON.parse(await file.text()), null, { forceOverwrite: true });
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
