export const isIPadOS =
  /iPad|iPhone|iPod/.test(navigator.userAgent) ||
  (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1);

export const isStandalonePWA =
  window.navigator.standalone === true ||
  (window.matchMedia && window.matchMedia('(display-mode: standalone)').matches);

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
  preloadSessionId: 0,
  pdfDoc: null,
  pageNum: 1,
  totalPages: 0,
  zoomMode: 'fit-page',
  customScale: 1.0,
  isRendering: false,
  pendingPage: null,
  stageMode: false,
  lastRenderedPageKey: null,

  editingSetlistId: null,
  draftSetlistItems: [],

  drawMode: false,
  pencilOnly: true,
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
  halfPageOffset: false,
  strokesNextHalf: [],
  strokesRight: [],
  redoStackRight: [],
  activePane: 'left',

  pedalJumpsEnabled: localStorage.getItem('leggio_pedal_jumps') === 'true',
  jumpPassCounts: new Map(),
  pedalJumpHistory: []
};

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