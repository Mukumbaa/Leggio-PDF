export const isIPadOS =
  /iPad|iPhone|iPod/.test(navigator.userAgent) ||
  (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1);

export const isStandalonePWA =
  window.navigator.standalone === true ||
  (window.matchMedia && window.matchMedia('(display-mode: standalone)').matches);

export const FULL_PAGE_CROP = { left: 0, top: 0, right: 1, bottom: 1 };

function readStoredWarmLevel() {
  const raw = localStorage.getItem('leggio_warm_paper');
  if (raw === 'true') return 2;
  if (raw === 'false' || !raw) return 0;
  const n = parseInt(raw, 10);
  return Number.isFinite(n) ? Math.min(3, Math.max(0, n)) : 0;
}

export const state = {
  folders: [],
  scores: [],
  setlists: [],
  collapsedFolders: new Set(),
  activeFilter: 'all',
  searchQuery: '',

  currentScore: null,
  activeSetlist: null,
  virtualPages: [],
  pdfCache: new Map(),
  pageRenderCache: new Map(),
  cropBoxCache: new Map(),
  preloadSessionId: 0,
  pdfDoc: null,
  pageNum: 1,
  totalPages: 0,
  zoomMode: 'fit-page',
  zoomRatio: 1.0,
  isDraggingDivider: false,
  halfSplitTopBox: null,
  _suppressStageTapUntil: 0,
  customScale: 1.0,
  isRendering: false,
  pendingPage: null,
  stageMode: false,
  lastRenderedPageKey: null,

  editingSetlistId: null,
  draftSetlistItems: [],

  drawMode: false,
  pencilOnly: false,
  hideAnnotations: false,
  tool: 'pen',
  strokeColor: '#0A0A0A',
  strokeSize: 2,
  stampSize: 16,
  activeStamp: null,
  strokes: [],
  redoStack: [],
  isDrawing: false,
  currentStroke: null,
  selectedIndex: -1,
  isDraggingSelection: false,
  dragLastNorm: null,
  dragMoved: false,
  lastRenderViewport: { width: 800, height: 1131 },

  localDirHandle: null,
  twoPageMode: localStorage.getItem('leggio_two_page_mode') === 'true',
  setlistCoverOffset: false,
  warmPaper: readStoredWarmLevel(),
  halfPageOffset: false,
  strokesNextHalf: [],
  strokesRight: [],
  redoStackRight: [],
  activePane: 'left',

  pedalJumpsEnabled: localStorage.getItem('leggio_pedal_jumps') === 'true',
  jumpPassCounts: new Map(),
  pedalJumpHistory: []
};

export function getPageRotation(score, realPage) {
  if (!score || !score.pageRotations || typeof score.pageRotations !== 'object') return 0;
  const raw = parseInt(score.pageRotations[realPage], 10);
  if (raw === 90 || raw === 180 || raw === 270) return raw;
  return 0;
}

export function setPageRotation(score, realPage, deg) {
  if (!score || !realPage) return 0;
  const norm = (((parseInt(deg, 10) || 0) % 360) + 360) % 360;
  if (!score.pageRotations || typeof score.pageRotations !== 'object') {
    score.pageRotations = {};
  }
  if (norm === 0) {
    delete score.pageRotations[realPage];
    if (Object.keys(score.pageRotations).length === 0) {
      delete score.pageRotations;
    }
    return 0;
  }
  score.pageRotations[realPage] = norm;
  return norm;
}

export function getActivePageRotation(score, realPage) {
  if (!score) return 0;
  const active = score.cropActive !== undefined ? !!score.cropActive : !!score.autoCrop;
  if (!active) return 0;
  return getPageRotation(score, realPage);
}

export function clampHalfPageSplit(val, snapCenter = false) {
  const n = Number(val);
  if (!Number.isFinite(n)) return 0.5;
  let clamped = Math.min(0.85, Math.max(0.15, n));
  if (snapCenter && Math.abs(clamped - 0.5) < 0.015) clamped = 0.5;
  return Math.round(clamped * 1000) / 1000;
}

export function getHalfPageSplitRatio(score, realPage) {
  if (!score || !score.halfPageSplits || typeof score.halfPageSplits !== 'object') return 0.5;
  const raw = score.halfPageSplits[realPage];
  if (raw === undefined || raw === null) return 0.5;
  return clampHalfPageSplit(raw, false);
}

export function setHalfPageSplitRatio(score, realPage, ratio) {
  if (!score || !realPage) return 0.5;
  const clean = clampHalfPageSplit(ratio, false);
  if (!score.halfPageSplits || typeof score.halfPageSplits !== 'object') {
    score.halfPageSplits = {};
  }
  if (Math.abs(clean - 0.5) < 0.002) {
    delete score.halfPageSplits[realPage];
    if (Object.keys(score.halfPageSplits).length === 0) {
      delete score.halfPageSplits;
    }
    return 0.5;
  }
  score.halfPageSplits[realPage] = clean;
  return clean;
}

export function parseCropRect(raw) {
  if (!raw) return null;
  if (Array.isArray(raw) && raw.length === 4) {
    const [l, t, r, b] = raw.map(Number);
    if (r - l >= 0.15 && b - t >= 0.15) {
      return {
        left: Math.max(0, l),
        top: Math.max(0, t),
        right: Math.min(1, r),
        bottom: Math.min(1, b)
      };
    }
    return null;
  }
  if (typeof raw === 'object' && typeof raw.left === 'number') {
    if (raw.right - raw.left >= 0.15 && raw.bottom - raw.top >= 0.15) {
      return raw;
    }
  }
  return null;
}

export function serializeCropRect(rect) {
  const round4 = (n) => Math.round(Number(n) * 10000) / 10000;
  return [round4(rect.left), round4(rect.top), round4(rect.right), round4(rect.bottom)];
}

export function isFullCropRect(r) {
  if (!r) return true;
  return (
    Math.abs(r.left) < 0.002 &&
    Math.abs(r.top) < 0.002 &&
    Math.abs(r.right - 1) < 0.002 &&
    Math.abs(r.bottom - 1) < 0.002
  );
}

export function getActiveCropForPage(score, realPage) {
  if (!score) return FULL_PAGE_CROP;
  const active = score.cropActive !== undefined ? !!score.cropActive : !!score.autoCrop;
  if (!active) return FULL_PAGE_CROP;

  const manual = score.manualCrops ? parseCropRect(score.manualCrops[realPage]) : null;
  if (manual) return manual;

  if (!score.autoCrop) return FULL_PAGE_CROP;
  return state.cropBoxCache.get(`${score.id}_p${realPage}`) || FULL_PAGE_CROP;
}

export function toVisibleCropPoint(pt, crop) {
  if (!crop || (crop.left === 0 && crop.top === 0 && crop.right === 1 && crop.bottom === 1)) {
    return pt;
  }
  const cw = Math.max(0.05, crop.right - crop.left);
  const ch = Math.max(0.05, crop.bottom - crop.top);
  return {
    x: (pt.x - crop.left) / cw,
    y: (pt.y - crop.top) / ch
  };
}

export function toStoredCropPoint(pt, crop) {
  if (!crop || (crop.left === 0 && crop.top === 0 && crop.right === 1 && crop.bottom === 1)) {
    return pt;
  }
  const cw = Math.max(0.05, crop.right - crop.left);
  const ch = Math.max(0.05, crop.bottom - crop.top);
  return {
    x: Math.min(1, Math.max(0, crop.left + pt.x * cw)),
    y: Math.min(1, Math.max(0, crop.top + pt.y * ch))
  };
}

export function normalizeText(str) {
  return String(str || '').normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase().trim();
}

export function escapeHtml(str) {
  return String(str || '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

export function triggerBinaryDownload(blob, fileName) {
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = fileName;
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 4000);
}
