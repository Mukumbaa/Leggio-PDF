import { initDB } from './db.js';
import { applyTheme, refreshAppVersionBadge, showToast, initUI } from './ui.js';
import { initBackup, isCloudSyncBusy, syncCloudGistOnStartup, waitForCloudSyncIdle } from './backup.js';
import { syncDrawCanvasTouchPolicy, initAnnotations } from './annotations.js';
import { focusReaderPedalInput, initPedal } from './pedal.js';
import { getCurrentPageContext, nextPage, prevPage, setStageMode, initReader } from './reader.js';
import { openSetlistEditor, initSetlists } from './setlists.js';
import {
  ensureFolderByName,
  refreshLibraryData,
  renderLibraryUI,
  setMobileSidebarOpen,
  initLibrary
} from './library.js';

let pendingSwReload = false;
let reloadingForUpdate = false;

function isUiBusyForReload() {
  const readerEl = document.getElementById('view-reader');
  const overlayEl = document.getElementById('import-progress-overlay');
  const cropEl = document.getElementById('crop-editor-modal');
  const modalBackdrop = document.getElementById('modal-backdrop');
  return {
    inReader: !!(readerEl && readerEl.style.display !== 'none'),
    isImporting: !!(overlayEl && overlayEl.style.display !== 'none'),
    inCrop: !!(cropEl && cropEl.style.display === 'flex'),
    inModal: !!(modalBackdrop && modalBackdrop.style.display === 'block'),
    isSyncing: isCloudSyncBusy()
  };
}

function triggerReloadForUpdate(delayMs = 400) {
  if (reloadingForUpdate) return;
  reloadingForUpdate = true;
  pendingSwReload = false;
  showToast('Updating app...');
  setTimeout(() => window.location.reload(), delayMs);
}

if ('serviceWorker' in navigator && window.isSecureContext) {
  const hadController = !!navigator.serviceWorker.controller;
  let updateNotified = false;

  const notifySwReady = (msg) => {
    const trigger = () => showToast(msg);
    if (document.readyState === 'loading') {
      document.addEventListener('DOMContentLoaded', trigger, { once: true });
    } else {
      trigger();
    }
  };

  const handleUpdateReady = () => {
    const { inReader, isImporting, inCrop, inModal, isSyncing } = isUiBusyForReload();
    if (inReader) {
      pendingSwReload = true;
      notifySwReady('Update ready — will apply when returning to Library');
      return;
    }
    if (isImporting || inCrop || inModal || isSyncing) {
      setTimeout(handleUpdateReady, 1500);
      return;
    }
    if (document.readyState === 'loading') {
      document.addEventListener('DOMContentLoaded', () => triggerReloadForUpdate(450), { once: true });
    } else {
      triggerReloadForUpdate(450);
    }
  };

  navigator.serviceWorker.addEventListener('controllerchange', () => {
    if (updateNotified) return;
    updateNotified = true;
    if (hadController) {
      handleUpdateReady();
    } else {
      refreshAppVersionBadge();
      notifySwReady('Offline mode ready');
    }
  });

  const registerSW = () => {
    navigator.serviceWorker
      .register('./sw.js', { updateViaCache: 'none' })
      .then((reg) => {
        document.addEventListener('visibilitychange', () => {
          if (document.visibilityState === 'visible' && navigator.onLine) {
            reg.update().catch(() => {});
          }
        });
      })
      .catch((err) => console.warn('Service Worker registration failed:', err));
  };
  if (document.readyState === 'complete') registerSW();
  else window.addEventListener('load', registerSW);
}

document.addEventListener('DOMContentLoaded', async () => {
  'use strict';

  const pdfWorkerUrl =
    'https://cdnjs.cloudflare.com/ajax/libs/pdf.js/3.11.174/pdf.worker.min.js';

  if (window.pdfjsLib) {
    window.pdfjsLib.GlobalWorkerOptions.workerSrc = pdfWorkerUrl;
    fetch(pdfWorkerUrl, { mode: 'cors' })
      .then((res) => (res.ok ? res.blob() : null))
      .then((blob) => {
        if (blob) window.pdfjsLib.GlobalWorkerOptions.workerSrc = URL.createObjectURL(blob);
      })
      .catch(() => {});
  }

  initUI({ onModalClose: focusReaderPedalInput });
  initBackup({ refreshLibraryData, ensureFolderByName });
  initAnnotations({ getCurrentPageContext });
  initPedal({ nextPage, prevPage, setStageMode });
  initReader({ refreshLibraryData, openSetlistEditor });
  initSetlists({ refreshLibraryData, renderLibraryUI, setMobileSidebarOpen });
  initLibrary();

  document.getElementById('btn-back-library')?.addEventListener('click', async () => {
    if (!pendingSwReload) return;
    await waitForCloudSyncIdle(2500);
    const busy = isUiBusyForReload();
    if (!pendingSwReload || busy.inReader) return;
    if (busy.isImporting || busy.inCrop || busy.inModal || busy.isSyncing) {
      setTimeout(handleUpdateReady, 1500);
      return;
    }
    triggerReloadForUpdate(250);
  });

  try {
    applyTheme(localStorage.getItem('leggio_theme') === 'dark');
    syncDrawCanvasTouchPolicy();
    if (navigator.storage && typeof navigator.storage.persist === 'function') {
      navigator.storage.persist().catch(() => {});
    }
    await initDB();
    await refreshLibraryData();
    await syncCloudGistOnStartup();
  } catch (err) {
    console.error('Errore inizializzazione Leggio PDF:', err);
    showToast('Errore di inizializzazione archivio locale');
  }
});
