import { initDB } from './db.js';
import { applyTheme, showToast, initUI } from './ui.js';
import { initBackup } from './backup.js';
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

document.addEventListener('DOMContentLoaded', async () => {
  'use strict';

  if (window.pdfjsLib) {
    window.pdfjsLib.GlobalWorkerOptions.workerSrc =
      'https://cdnjs.cloudflare.com/ajax/libs/pdf.js/3.11.174/pdf.worker.min.js';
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
  } catch (err) {
    console.error('Errore inizializzazione Leggio PDF:', err);
    showToast('Errore di inizializzazione archivio locale');
  }
});
