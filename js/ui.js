import { state } from './state.js';
let stripRefreshRaf = null;
let promptCallback = null;
let confirmCallback = null;
let toastTimer = null;
let onModalCloseHook = null;

export function markBackupDirty(isDirty) {
  state.hasUnsavedBackupChanges = !!isDirty;
  try {
    if (state.hasUnsavedBackupChanges) {
      localStorage.setItem('leggio_backup_dirty', '1');
    } else {
      localStorage.removeItem('leggio_backup_dirty');
    }
  } catch (e) {}
  const dot = document.getElementById('backup-unsaved-dot');
  if (dot) {
    dot.style.display = state.hasUnsavedBackupChanges && !state.localDirHandle ? 'inline-block' : 'none';
  }
}

export function refreshIosStatusBarStrip() {
  const strip = document.getElementById('ios-statusbar-strip');
  if (!strip) return;
  if (stripRefreshRaf) cancelAnimationFrame(stripRefreshRaf);
  strip.style.display = 'none';
  stripRefreshRaf = requestAnimationFrame(() => {
    strip.style.display = 'block';
    stripRefreshRaf = null;
  });
}

export function applyTheme(isDark) {
  document.documentElement.classList.toggle('dark', isDark);
  localStorage.setItem('leggio_theme', isDark ? 'dark' : 'light');
  document.querySelectorAll('.icon-sun').forEach((el) => el.classList.toggle('hidden', !isDark));
  document.querySelectorAll('.icon-moon').forEach((el) => el.classList.toggle('hidden', isDark));

  const statusMeta = document.getElementById('meta-status-bar-style');
  if (statusMeta) statusMeta.setAttribute('content', isDark ? 'black' : 'default');

  const oldThemeMeta = document.getElementById('meta-theme-color');
  if (oldThemeMeta) {
    const newThemeMeta = document.createElement('meta');
    newThemeMeta.id = 'meta-theme-color';
    newThemeMeta.name = 'theme-color';
    newThemeMeta.content = isDark ? '#141414' : '#FFFFFF';
    oldThemeMeta.replaceWith(newThemeMeta);
  }

  refreshIosStatusBarStrip();
  setTimeout(refreshIosStatusBarStrip, 60);
}

export function closeAllModals(restoreFocus = true) {
  const modalBackdrop = document.getElementById('modal-backdrop');
  const viewReader = document.getElementById('view-reader');
  modalBackdrop.style.display = 'none';

  [
    'modal-prompt',
    'modal-tags',
    'modal-confirm',
    'modal-pedal',
    'modal-backup',
    'modal-setlist-editor',
    'modal-jump-pin',
    'modal-text-note',
    'modal-barre',
    'modal-export-pdf',
    'export-page-zoom-overlay'
  ].forEach((id) => {
    const el = document.getElementById(id);
    if (el) {
      el.style.display = 'none';
      el.classList.remove('flex');
    }
  });

  if (restoreFocus !== false && viewReader.style.display !== 'none' && typeof onModalCloseHook === 'function') {
    onModalCloseHook();
  }
  refreshIosStatusBarStrip();
}

export function openModal(modalId) {
  closeAllModals(false);
  document.getElementById('modal-backdrop').style.display = 'block';
  const el = document.getElementById(modalId);
  if (el) el.style.display = modalId === 'modal-setlist-editor' ? 'flex' : 'block';
  refreshIosStatusBarStrip();
}

export function openPromptModal(title, desc, defaultValue, onConfirm) {
  document.getElementById('prompt-title').textContent = title;
  document.getElementById('prompt-desc').textContent = desc;
  const input = document.getElementById('prompt-input');
  input.value = defaultValue || '';
  promptCallback = onConfirm;
  openModal('modal-prompt');
  setTimeout(() => {
    input.focus();
    input.select();
  }, 40);
}

export function openConfirmModal(title, desc, onYes, confirmLabel = 'Proceed') {
  document.getElementById('confirm-title').textContent = title;
  document.getElementById('confirm-desc').textContent = desc;
  const yesBtn = document.getElementById('btn-confirm-yes');
  if (yesBtn) yesBtn.textContent = confirmLabel;
  confirmCallback = onYes;
  openModal('modal-confirm');
}

export function showToast(msg) {
  const toast = document.getElementById('toast-notification');
  toast.textContent = msg;
  toast.style.opacity = '1';
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => {
    toast.style.opacity = '0';
  }, 2600);
}

function formatCacheVersionLabel(raw) {
  return String(raw || '').replace(/^leggio-pdf-/, '') || '';
}

export async function refreshAppVersionBadge() {
  const els = document.querySelectorAll('[data-app-version]');
  if (!els.length) return;

  let versionLabel = '';
  const swCtrl = navigator.serviceWorker && navigator.serviceWorker.controller;
  if (swCtrl) {
    try {
      versionLabel = await new Promise((resolve) => {
        const ch = new MessageChannel();
        const timer = setTimeout(() => resolve(''), 600);
        ch.port1.onmessage = (ev) => {
          clearTimeout(timer);
          resolve(formatCacheVersionLabel(ev.data && ev.data.version));
        };
        swCtrl.postMessage({ type: 'GET_VERSION' }, [ch.port2]);
      });
    } catch (e) {}
  }

  if (!versionLabel && 'caches' in window) {
    try {
      const keys = await caches.keys();
      const localKeys = keys.filter((k) => /^leggio-pdf-.+-local$/.test(k));
      if (localKeys.length) {
        versionLabel = formatCacheVersionLabel(localKeys[localKeys.length - 1].replace(/-local$/, ''));
      }
    } catch (e) {}
  }

  els.forEach((el) => {
    el.textContent = versionLabel || 'local';
  });
}

export function initUI({ onModalClose }) {
  onModalCloseHook = onModalClose;
  refreshAppVersionBadge();

  if (localStorage.getItem('leggio_backup_dirty') === '1') {
    markBackupDirty(true);
  }

  document.getElementById('btn-theme-toggle-lib').addEventListener('click', () => {
    applyTheme(!document.documentElement.classList.contains('dark'));
  });
  document.getElementById('btn-theme-toggle-reader').addEventListener('click', () => {
    applyTheme(!document.documentElement.classList.contains('dark'));
  });

  document.getElementById('modal-backdrop').addEventListener('click', () => closeAllModals());
  document.querySelectorAll('.close-modals').forEach((btn) => {
    btn.addEventListener('click', () => closeAllModals());
  });

  document.getElementById('btn-prompt-confirm').addEventListener('click', async () => {
    const val = document.getElementById('prompt-input').value;
    closeAllModals();
    if (typeof promptCallback === 'function') await promptCallback(val);
  });

  document.getElementById('prompt-input').addEventListener('keydown', (e) => {
    if (e.key === 'Enter') {
      e.preventDefault();
      document.getElementById('btn-prompt-confirm').click();
    }
  });

  document.getElementById('btn-confirm-yes').addEventListener('click', async () => {
    closeAllModals();
    if (typeof confirmCallback === 'function') await confirmCallback();
  });
  if (window.visualViewport) {
    let vpStripTimer = null;
    window.visualViewport.addEventListener('resize', () => {
      clearTimeout(vpStripTimer);
      vpStripTimer = setTimeout(refreshIosStatusBarStrip, 80);
    });
  }
}
