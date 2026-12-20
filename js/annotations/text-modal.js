import { focusReaderPedalInput } from '../pedal.js';
import { state } from '../state.js';
import { showToast, refreshIosStatusBarStrip } from '../ui.js';
import { getStrokesForPane, setRedoForPane } from './geometry.js';

let pendingTextPlacement = null;

export function initTextNoteModal({ onTextAdded }) {
  const modalTextNote = document.getElementById('modal-text-note');
  const modalBackdrop = document.getElementById('modal-backdrop');
  const modalTitle = document.getElementById('text-note-modal-title');
  const textNoteInput = document.getElementById('text-note-input');
  const confirmBtn = document.getElementById('btn-text-note-confirm');

  function closeTextNoteModal() {
    textNoteInput?.blur();
    if (modalTextNote) modalTextNote.style.display = 'none';
    if (modalBackdrop) modalBackdrop.style.display = 'none';
    pendingTextPlacement = null;
    refreshIosStatusBarStrip();
    focusReaderPedalInput();
  }

  function openTextNoteModal(pane, pt, editIndex = -1) {
    const strokesArr = getStrokesForPane(pane);
    const existing = editIndex >= 0 ? strokesArr[editIndex] : null;

    pendingTextPlacement = {
      pane,
      pt: pt || (existing ? { x: existing.x, y: existing.y } : { x: 0.5, y: 0.5 }),
      editIndex
    };

    if (existing) {
      if (modalTitle) modalTitle.textContent = 'Edit Text Note';
      if (confirmBtn) confirmBtn.textContent = 'Save Changes';
      if (textNoteInput) textNoteInput.value = existing.text || '';
    } else {
      if (modalTitle) modalTitle.textContent = 'Free Text Note';
      if (confirmBtn) confirmBtn.textContent = 'Add Text';
      if (textNoteInput) textNoteInput.value = '';
    }

    if (modalBackdrop) modalBackdrop.style.display = 'block';
    if (modalTextNote) modalTextNote.style.display = 'block';
    textNoteInput?.focus();
    if (existing) textNoteInput?.select();
    refreshIosStatusBarStrip();
  }

  function openEditTextNoteModal(pane, editIndex) {
    openTextNoteModal(pane, null, editIndex);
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
    const { pane, pt, editIndex } = pendingTextPlacement;
    const content = String(textNoteInput?.value || '').trim();
    if (!content) {
      closeTextNoteModal();
      return;
    }

    const strokesArr = getStrokesForPane(pane);
    let targetIndex = editIndex;
    let targetItem = null;
    const isEdit = !!(editIndex >= 0 && strokesArr[editIndex]);

    if (isEdit) {
      targetItem = strokesArr[editIndex];
      targetItem.text = content;
    } else {
      targetItem = {
        type: 'text',
        text: content,
        x: pt.x,
        y: pt.y,
        color: state.strokeColor,
        fontSize: state.stampSize || 15
      };
      strokesArr.push(targetItem);
      setRedoForPane(pane, []);
      targetIndex = strokesArr.length - 1;
    }

    state.activePane = pane;
    state.selectedIndex = targetIndex;
    state.tool = 'select';
    closeTextNoteModal();
    if (onTextAdded) await onTextAdded(pane, targetIndex, targetItem);
    showToast(isEdit ? 'Text note updated' : 'Text note added');
  }

  confirmBtn?.addEventListener('click', confirmTextNotePlacement);
  textNoteInput?.addEventListener('keydown', (e) => {
    e.stopPropagation();
    if (e.key === 'Enter') {
      e.preventDefault();
      confirmTextNotePlacement();
    } else if (e.key === 'Escape') {
      e.preventDefault();
      closeTextNoteModal();
    }
  });

  return { openTextNoteModal, openEditTextNoteModal, closeTextNoteModal };
}
