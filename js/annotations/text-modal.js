import { state } from '../state.js';
import { showToast, refreshIosStatusBarStrip} from '../ui.js';
import { getStrokesForPane, setRedoForPane } from './geometry.js';

let pendingTextPlacement = null;

export function initTextNoteModal({ onTextAdded }) {
  const modalTextNote = document.getElementById('modal-text-note');
  const modalBackdrop = document.getElementById('modal-backdrop');
  const textNoteInput = document.getElementById('text-note-input');

  function closeTextNoteModal() {
    if (modalTextNote) modalTextNote.style.display = 'none';
    if (modalBackdrop) modalBackdrop.style.display = 'none';
    pendingTextPlacement = null;
    refreshIosStatusBarStrip();
  }

  function openTextNoteModal(pane, pt) {
    pendingTextPlacement = { pane, pt };
    if (textNoteInput) textNoteInput.value = '';
    if (modalBackdrop) modalBackdrop.style.display = 'block';
    if (modalTextNote) modalTextNote.style.display = 'block';
    textNoteInput?.focus();
    refreshIosStatusBarStrip();
  }

  document.querySelectorAll('[data-text-preset]').forEach((btn) => {
    btn.addEventListener('click', () => {
      if (!textNoteInput) return;
      const preset = btn.dataset.textPreset || '';
      textNoteInput.value = textNoteInput.value.trim()
        ? `${textNoteInput.value.trim()} · ${preset}`
        : preset;
      textNoteInput.focus();
    });
  });

  modalBackdrop?.addEventListener('click', () => {
    if (pendingTextPlacement) closeTextNoteModal();
  });

  document.getElementById('btn-text-note-cancel')?.addEventListener('click', closeTextNoteModal);

  async function confirmTextNotePlacement() {
    if (!pendingTextPlacement) return;
    const { pane, pt } = pendingTextPlacement;
    const content = String(textNoteInput?.value || '').trim();
    if (!content) {
      closeTextNoteModal();
      return;
    }

    const strokesArr = getStrokesForPane(pane);
    const newItem = {
      type: 'text',
      text: content,
      x: pt.x,
      y: pt.y,
      color: state.strokeColor,
      fontSize: state.stampSize || 15
    };
    strokesArr.push(newItem);
    setRedoForPane(pane, []);
    state.activePane = pane;
    state.selectedIndex = -1;
    state.tool = 'select';
    closeTextNoteModal();
    if (onTextAdded) await onTextAdded(pane, strokesArr.length - 1, newItem);
    showToast('Text note added');
  }

  document.getElementById('btn-text-note-confirm')?.addEventListener('click', confirmTextNotePlacement);
  textNoteInput?.addEventListener('keydown', (e) => {
    if (e.key === 'Enter') {
      e.preventDefault();
      confirmTextNotePlacement();
    } else if (e.key === 'Escape') {
      closeTextNoteModal();
    }
  });

  return { openTextNoteModal, closeTextNoteModal };
}
