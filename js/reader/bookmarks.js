import { escapeHtml, state } from '../state.js';
import { dbPut } from '../db.js';
import { markBackupDirty, showToast } from '../ui.js';
import { autoSyncDirectoryIfConnected } from '../backup.js';
import { focusReaderPedalInput } from '../pedal.js';
import { getCurrentPageContext } from './pdf-cache.js';

let editingBookmarkPage = null;
let onGoToPageFn = null;
let onHeaderRefreshFn = null;

export function renderBookmarksPopoverList(ctx, bms) {
  const listEl = document.getElementById('reader-bookmarks-list');
  if (!listEl) return;

  if (!bms.length) {
    listEl.innerHTML = `<div class="px-2.5 py-2 text-xs" style="color: var(--text-muted)">No favorite pages in this score yet. Tap &#9734; to add one.</div>`;
    return;
  }

  const labelsMap = ctx.score.bookmarkLabels || {};

  listEl.innerHTML = bms
    .map((p) => {
      const label = labelsMap[p] || '';
      if (editingBookmarkPage === p) {
        return `
          <div class="p-2 rounded-lg border space-y-1.5 mono-subtle" style="border-color: var(--border-line);" data-bm-edit-box="${p}">
            <div class="text-[11px] font-bold">&#9733; Page ${p}</div>
            <input type="text" data-bm-label-input="${p}" value="${escapeHtml(label)}" placeholder="Label (e.g. Tempo I, Cadenza)..." class="w-full px-2 py-1.5 rounded text-xs border focus:outline-none" style="background-color: var(--bg-surface); border-color: var(--border-line); color: var(--text-primary);" />
            <div class="flex justify-end gap-1.5">
              <button type="button" data-bm-cancel="${p}" class="mono-btn px-2 py-1 rounded text-[11px] font-semibold">Cancel</button>
              <button type="button" data-bm-save="${p}" class="mono-btn-solid px-2.5 py-1 rounded text-[11px] font-semibold">Save</button>
            </div>
          </div>`;
      }
      return `
        <div class="flex items-center gap-1">
          <button type="button" data-jump-real-page="${p}" class="flex-1 min-w-0 px-2.5 py-2 rounded-lg text-xs font-semibold flex items-center justify-between gap-2 mono-btn">
            <span class="truncate">&#9733; Page ${p}${label ? ` <span class="font-normal opacity-80">— ${escapeHtml(label)}</span>` : ''}</span>
            <span class="shrink-0" style="color: var(--text-muted)">Go &rarr;</span>
          </button>
          <button type="button" data-edit-bm-label="${p}" class="mono-btn px-2 py-2 rounded-lg text-xs shrink-0" title="Edit section label">&#9998;</button>
        </div>`;
    })
    .join('');

  listEl.querySelectorAll('[data-jump-real-page]').forEach((btn) => {
    btn.addEventListener('click', () => {
      const targetReal = parseInt(btn.dataset.jumpRealPage, 10);
      editingBookmarkPage = null;
      document.getElementById('popover-bookmarks').style.display = 'none';
      focusReaderPedalInput();
      if (!onGoToPageFn) return;
      if (ctx.isSetlist) {
        const vIdx = state.virtualPages.findIndex((vp) => vp.scoreId === ctx.score.id && vp.realPage === targetReal);
        if (vIdx >= 0) onGoToPageFn(vIdx + 1);
        else showToast(`Page ${targetReal} is not in this setlist excerpt`);
      } else {
        onGoToPageFn(targetReal);
      }
    });
  });

  listEl.querySelectorAll('[data-edit-bm-label]').forEach((btn) => {
    btn.addEventListener('click', (e) => {
      e.stopPropagation();
      editingBookmarkPage = parseInt(btn.dataset.editBmLabel, 10);
      renderBookmarksPopoverList(ctx, bms);
      const inp = listEl.querySelector(`[data-bm-label-input="${editingBookmarkPage}"]`);
      if (inp) {
        inp.focus();
        inp.select();
      }
    });
  });

  listEl.querySelectorAll('[data-bm-edit-box]').forEach((box) => {
    box.addEventListener('click', (e) => e.stopPropagation());
  });

  async function saveLabelForPage(pageNum, rawValue) {
    const trimmed = String(rawValue || '').trim();
    if (!ctx.score.bookmarkLabels) ctx.score.bookmarkLabels = {};
    if (trimmed) ctx.score.bookmarkLabels[pageNum] = trimmed;
    else delete ctx.score.bookmarkLabels[pageNum];

    ctx.score.updatedAt = Date.now();
    await dbPut('scores', ctx.score);
    markBackupDirty(true);
    await autoSyncDirectoryIfConnected();

    editingBookmarkPage = null;
    if (onHeaderRefreshFn) onHeaderRefreshFn(ctx);
    focusReaderPedalInput();
    showToast(trimmed ? `Label saved: "${trimmed}"` : 'Label removed');
  }

  listEl.querySelectorAll('[data-bm-label-input]').forEach((inp) => {
    inp.addEventListener('keydown', (e) => {
      e.stopPropagation();
      const p = parseInt(inp.dataset.bmLabelInput, 10);
      if (e.key === 'Enter') {
        e.preventDefault();
        saveLabelForPage(p, inp.value);
      } else if (e.key === 'Escape') {
        e.preventDefault();
        editingBookmarkPage = null;
        renderBookmarksPopoverList(ctx, bms);
        focusReaderPedalInput();
      }
    });
  });

  listEl.querySelectorAll('[data-bm-save]').forEach((btn) => {
    btn.addEventListener('click', (e) => {
      e.stopPropagation();
      const p = parseInt(btn.dataset.bmSave, 10);
      const inp = listEl.querySelector(`[data-bm-label-input="${p}"]`);
      saveLabelForPage(p, inp ? inp.value : '');
    });
  });

  listEl.querySelectorAll('[data-bm-cancel]').forEach((btn) => {
    btn.addEventListener('click', (e) => {
      e.stopPropagation();
      editingBookmarkPage = null;
      renderBookmarksPopoverList(ctx, bms);
      focusReaderPedalInput();
    });
  });
}

export function initBookmarks({ onGoToPage, onHeaderRefresh }) {
  onGoToPageFn = onGoToPage;
  onHeaderRefreshFn = onHeaderRefresh;

  const popoverBookmarks = document.getElementById('popover-bookmarks');

  document.getElementById('btn-reader-star').addEventListener('click', async (e) => {
    e.stopPropagation();
    const ctx = getCurrentPageContext('left');
    if (!ctx) return;
    const bms = new Set(ctx.score.bookmarks || []);
    let addedNew = false;

    if (bms.has(ctx.realPage)) {
      bms.delete(ctx.realPage);
      if (ctx.score.bookmarkLabels) delete ctx.score.bookmarkLabels[ctx.realPage];
      if (editingBookmarkPage === ctx.realPage) editingBookmarkPage = null;
      showToast(`Page ${ctx.realPage} removed from favorites`);
    } else {
      bms.add(ctx.realPage);
      editingBookmarkPage = ctx.realPage;
      addedNew = true;
      showToast(`Page ${ctx.realPage} added — enter an optional label`);
    }

    ctx.score.bookmarks = Array.from(bms).sort((a, b) => a - b);
    ctx.score.updatedAt = Date.now();
    await dbPut('scores', ctx.score);
    markBackupDirty(true);
    await autoSyncDirectoryIfConnected();

    if (onHeaderRefreshFn) onHeaderRefreshFn(ctx);

    if (addedNew) {
      popoverBookmarks.style.display = 'block';
      const inp = document.querySelector(`[data-bm-label-input="${ctx.realPage}"]`);
      if (inp) inp.focus();
    }
  });

  document.getElementById('btn-reader-bookmarks').addEventListener('click', (e) => {
    e.stopPropagation();
    editingBookmarkPage = null;
    const willOpen = popoverBookmarks.style.display !== 'block';
    if (willOpen) {
      const ctx = getCurrentPageContext('left');
      if (ctx) {
        const bms = (ctx.score.bookmarks || []).slice().sort((a, b) => a - b);
        renderBookmarksPopoverList(ctx, bms);
      }
    }
    popoverBookmarks.style.display = willOpen ? 'block' : 'none';
    if (!willOpen) focusReaderPedalInput();
  });

  document.addEventListener('click', (e) => {
    if (
      popoverBookmarks.style.display === 'block' &&
      !popoverBookmarks.contains(e.target) &&
      !e.target.closest('#btn-reader-bookmarks') &&
      !e.target.closest('#btn-reader-star')
    ) {
      editingBookmarkPage = null;
      popoverBookmarks.style.display = 'none';
      focusReaderPedalInput();
    }
  });
}
