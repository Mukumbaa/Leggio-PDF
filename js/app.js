import { initDB } from './db.js';
import { applyTheme, showToast, initUI } from './ui.js';
import { initBackup, syncCloudGistOnStartup } from './backup.js';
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

  navigator.serviceWorker.addEventListener('controllerchange', () => {
    if (updateNotified) return;
    updateNotified = true;
    if (hadController) {
      notifySwReady('Update completed!');
    } else {
      notifySwReady('Offline mode ready');
    }
  });

  const registerSW = () => {
    navigator.serviceWorker
      .register('./sw.js')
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
