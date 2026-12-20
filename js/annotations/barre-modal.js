import { focusReaderPedalInput } from '../pedal.js';
import { state } from '../state.js';
import { refreshIosStatusBarStrip, showToast } from '../ui.js';
import {
  formatBarreText,
  getBarreMinLength,
  getStrokesForPane,
  setRedoForPane,
  toRomanFret
} from './geometry.js';

let pendingBarrePlacement = null;
let lastBarreKind = 'C';
let lastBarreFret = 1;
let lastBarreHasLine = true;

export function initBarreModal({ onBarreSaved }) {
  const modalBarre = document.getElementById('modal-barre');
  const modalBackdrop = document.getElementById('modal-backdrop');
  const modalTitle = document.getElementById('barre-modal-title');
  const previewText = document.getElementById('barre-preview-text');
  const previewLine = document.getElementById('barre-preview-line');
  const fretReadout = document.getElementById('barre-fret-readout');
  const lineCheckbox = document.getElementById('barre-line-enabled');
  const confirmBtn = document.getElementById('btn-barre-confirm');

  let selectedKind = lastBarreKind;
  let selectedFret = lastBarreFret;
  let selectedHasLine = lastBarreHasLine;

  function syncBarreModalUI() {
    document.querySelectorAll('.barre-kind-btn').forEach((btn) => {
      const active = btn.dataset.barreKind === selectedKind;
      btn.classList.toggle('mono-btn-solid', active);
      btn.classList.toggle('mono-btn', !active);
    });

    document.querySelectorAll('.barre-fret-btn').forEach((btn) => {
      const active = Number(btn.dataset.barreFret) === selectedFret;
      btn.classList.toggle('mono-btn-solid', active);
      btn.classList.toggle('mono-btn', !active);
    });

    const roman = toRomanFret(selectedFret);
    if (fretReadout) fretReadout.textContent = `${roman} (${selectedFret})`;
    if (lineCheckbox) lineCheckbox.checked = selectedHasLine;
    if (previewText) previewText.textContent = formatBarreText(selectedKind, selectedFret);
    if (previewLine) previewLine.style.display = selectedHasLine ? 'inline-block' : 'none';
  }

  function closeBarreModal() {
    if (modalBarre) modalBarre.style.display = 'none';
    if (modalBackdrop) modalBackdrop.style.display = 'none';
    pendingBarrePlacement = null;
    refreshIosStatusBarStrip();
    focusReaderPedalInput();
  }

  function openBarreModal(pane, pt, editIndex = -1) {
    const strokesArr = getStrokesForPane(pane);
    const existing = editIndex >= 0 ? strokesArr[editIndex] : null;

    pendingBarrePlacement = {
      pane,
      pt: pt || (existing ? { x: existing.x, y: existing.y } : { x: 0.5, y: 0.5 }),
      editIndex
    };

    if (existing) {
      selectedKind = existing.barreKind === '½C' ? '½C' : 'C';
      selectedFret = Math.min(24, Math.max(1, parseInt(existing.fret, 10) || 1));
      selectedHasLine = !!existing.hasLine;
      if (modalTitle) modalTitle.textContent = 'Edit Barré';
      if (confirmBtn) confirmBtn.textContent = 'Save Changes';
    } else {
      selectedKind = lastBarreKind;
      selectedFret = lastBarreFret;
      selectedHasLine = lastBarreHasLine;
      if (modalTitle) modalTitle.textContent = 'Barré';
      if (confirmBtn) confirmBtn.textContent = 'Place Barré';
    }

    syncBarreModalUI();

    if (modalBackdrop) modalBackdrop.style.display = 'block';
    if (modalBarre) modalBarre.style.display = 'block';
    refreshIosStatusBarStrip();
  }

  function openEditBarreModal(pane, index) {
    openBarreModal(pane, null, index);
  }

  document.querySelectorAll('.barre-kind-btn').forEach((btn) => {
    btn.addEventListener('click', () => {
      selectedKind = btn.dataset.barreKind === '½C' ? '½C' : 'C';
      syncBarreModalUI();
    });
  });

  document.querySelectorAll('.barre-fret-btn').forEach((btn) => {
    btn.addEventListener('click', () => {
      selectedFret = Math.min(24, Math.max(1, parseInt(btn.dataset.barreFret, 10) || 1));
      syncBarreModalUI();
    });
  });

  document.getElementById('btn-barre-fret-minus')?.addEventListener('click', () => {
    selectedFret = Math.max(1, selectedFret - 1);
    syncBarreModalUI();
  });

  document.getElementById('btn-barre-fret-plus')?.addEventListener('click', () => {
    selectedFret = Math.min(24, selectedFret + 1);
    syncBarreModalUI();
  });

  lineCheckbox?.addEventListener('change', () => {
    selectedHasLine = !!lineCheckbox.checked;
    syncBarreModalUI();
  });

  modalBackdrop?.addEventListener('click', () => {
    if (pendingBarrePlacement) closeBarreModal();
  });

  document.getElementById('btn-barre-cancel')?.addEventListener('click', closeBarreModal);

  confirmBtn?.addEventListener('click', async () => {
    if (!pendingBarrePlacement) return;
    const { pane, pt, editIndex } = pendingBarrePlacement;
    const strokesArr = getStrokesForPane(pane);

    lastBarreKind = selectedKind;
    lastBarreFret = selectedFret;
    lastBarreHasLine = selectedHasLine;

    const text = formatBarreText(selectedKind, selectedFret);
    let targetIndex = editIndex;
    let targetItem = null;

    if (editIndex >= 0 && strokesArr[editIndex]) {
      const item = strokesArr[editIndex];
      item.barreKind = selectedKind;
      item.fret = selectedFret;
      item.text = text;
      item.hasLine = selectedHasLine;
      if (selectedHasLine) {
        const minLen = getBarreMinLength(item);
        item.length = Math.min(0.99 - item.x, Math.max(minLen, item.length || minLen + 0.06));
      } else {
        item.length = 0;
      }
      targetItem = item;
    } else {
      const newItem = {
        type: 'barre',
        barreKind: selectedKind,
        fret: selectedFret,
        text,
        hasLine: selectedHasLine,
        length: 0,
        x: pt.x,
        y: pt.y,
        color: state.strokeColor,
        size: state.strokeSize,
        fontSize: state.stampSize || 16
      };
      if (selectedHasLine) {
        const minLen = getBarreMinLength(newItem);
        newItem.length = Math.max(0.03, Math.min(0.99 - pt.x, Math.max(0.12, minLen + 0.06)));
      }
      strokesArr.push(newItem);
      setRedoForPane(pane, []);
      targetIndex = strokesArr.length - 1;
      targetItem = newItem;
    }

    state.activePane = pane;
    state.tool = 'select';
    state.selectedIndex = targetIndex;

    closeBarreModal();
    if (onBarreSaved && targetItem) await onBarreSaved(pane, targetIndex, targetItem);
    showToast(editIndex >= 0 ? `Barré updated (${text})` : `Barré placed (${text})`);
  });

  window.addEventListener('keydown', (e) => {
    if (e.key === 'Escape' && pendingBarrePlacement) {
      closeBarreModal();
    }
  });

  return { openBarreModal, openEditBarreModal, closeBarreModal };
}
