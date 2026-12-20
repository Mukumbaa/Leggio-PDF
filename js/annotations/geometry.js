import { FULL_PAGE_CROP, getHalfPageSplitRatio, state, toStoredCropPoint } from '../state.js';

export const DEFAULT_HAIRPIN_SPREAD = 0.0085;

export const CIRCLED_STRINGS = {
  '①': '1',
  '②': '2',
  '③': '3',
  '④': '4',
  '⑤': '5',
  '⑥': '6'
};

const ROMAN_FRETS = [
  '', 'I', 'II', 'III', 'IV', 'V', 'VI', 'VII', 'VIII', 'IX', 'X',
  'XI', 'XII', 'XIII', 'XIV', 'XV', 'XVI', 'XVII', 'XVIII', 'XIX', 'XX',
  'XXI', 'XXII', 'XXIII', 'XXIV'
];

export function toRomanFret(fret) {
  const n = Math.min(24, Math.max(1, parseInt(fret, 10) || 1));
  return ROMAN_FRETS[n] || String(n);
}

export function formatBarreText(barreKind, fret) {
  const kind = barreKind === '½C' ? '½C' : 'C';
  return `${kind}${toRomanFret(fret)}`;
}

export function getBarreMinLength(item) {
  const txt = String((item && item.text) || 'CI');
  const fontSize = (item && item.fontSize) || 16;
  return Math.max(0.045, ((txt.length * fontSize * 0.62) / 2 + 16) / 800);
}

export function escapeHtmlAttr(str) {
  return String(str || '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

export function toWinAnsiSafe(str) {
  return String(str || '')
    .replace(/①/g, '(1)')
    .replace(/②/g, '(2)')
    .replace(/③/g, '(3)')
    .replace(/④/g, '(4)')
    .replace(/⑤/g, '(5)')
    .replace(/⑥/g, '(6)')
    .replace(/½/g, '1/2')
    .replace(/⊕/g, '(+)')
    .replace(/[–—]/g, '-')
    .replace(/[‘’]/g, "'")
    .replace(/[“”]/g, '"')
    .replace(/…/g, '...')
    .replace(/[^\x20-\x7E\xA0-\xFF]/g, '');
}

export function isHalfSplitActive() {
  return !!(!state.twoPageMode && state.halfPageOffset && state.pageNum < state.totalPages);
}

export function getCurrentHalfSplitRatio() {
  if (!isHalfSplitActive()) return 0.5;
  if (state.activeSetlist) {
    const vp = state.virtualPages[state.pageNum - 1];
    return vp ? getHalfPageSplitRatio(vp.score, vp.realPage) : 0.5;
  }
  return state.currentScore ? getHalfPageSplitRatio(state.currentScore, state.pageNum) : 0.5;
}

export function getStrokesForPane(pane) {
  if (pane === 'right') {
    if (!Array.isArray(state.strokesRight)) state.strokesRight = [];
    return state.strokesRight;
  }
  if (pane === 'next-half') {
    if (!Array.isArray(state.strokesNextHalf)) state.strokesNextHalf = [];
    return state.strokesNextHalf;
  }
  return state.strokes;
}

export function setStrokesForPane(pane, arr) {
  if (pane === 'right') state.strokesRight = arr;
  else if (pane === 'next-half') state.strokesNextHalf = arr;
  else state.strokes = arr;
}

export function getRedoForPane(pane) {
  if (pane === 'right') {
    if (!Array.isArray(state.redoStackRight)) state.redoStackRight = [];
    return state.redoStackRight;
  }
  return state.redoStack;
}

export function setRedoForPane(pane, arr) {
  if (pane === 'right') state.redoStackRight = arr;
  else state.redoStack = arr;
}

export function getJumpPinKey(scoreId, realPage, item) {
  if (item && item.id) return String(item.id);
  const rx = Math.round(((item && item.x) || 0) * 1000);
  const ry = Math.round(((item && item.y) || 0) * 1000);
  const tp = (item && item.targetPage) || 1;
  return `${scoreId}_p${realPage}_${rx}_${ry}_${tp}`;
}

export function getJumpPinStatus(item, pinKey) {
  if (!item || !item.pedalEnabled || !state.pedalJumpsEnabled) {
    return {
      mode: 'manual',
      armedNow: false,
      usedUp: false,
      startPass: 1,
      maxTriggers: 1,
      endPass: 1,
      usedCount: 0,
      nextStep: 0
    };
  }

  const rawPass = item.pedalOnPass === undefined ? 1 : Number(item.pedalOnPass);
  const startPass = rawPass === 0 ? 1 : Math.max(1, rawPass);
  const maxTriggers =
    rawPass === 0
      ? 0
      : item.pedalMaxTriggers === undefined
        ? 1
        : Math.max(0, Number(item.pedalMaxTriggers));
  const endPass = maxTriggers === 0 ? Infinity : startPass + maxTriggers - 1;
  const usedCount = (pinKey && state.jumpPassCounts && state.jumpPassCounts.get(pinKey)) || 0;

  if (usedCount >= endPass) {
    return {
      mode: 'done',
      armedNow: false,
      usedUp: true,
      startPass,
      maxTriggers,
      endPass,
      usedCount,
      nextStep: maxTriggers
    };
  }

  if (usedCount + 1 >= startPass) {
    if (maxTriggers === 0) {
      return {
        mode: 'always',
        armedNow: true,
        usedUp: false,
        startPass,
        maxTriggers: 0,
        endPass: Infinity,
        usedCount,
        nextStep: 0
      };
    }
    const nextStep = usedCount - startPass + 2;
    return {
      mode: 'armed',
      armedNow: true,
      usedUp: false,
      startPass,
      maxTriggers,
      endPass,
      usedCount,
      nextStep
    };
  }

  return {
    mode: 'waiting',
    armedNow: false,
    usedUp: false,
    startPass,
    maxTriggers,
    endPass,
    usedCount,
    nextStep: 0
  };
}

export function formatJumpBadgeText(item, pinKey = null) {
  const lbl = String(item.text || '').trim();
  const pg = item.targetPage || 1;
  const base = lbl ? `${lbl} · p.${pg}` : `p.${pg}`;
  const status = getJumpPinStatus(item, pinKey);

  if (status.mode === 'armed') {
    return status.maxTriggers > 1
      ? `↷ ${base} · Pedale ${status.nextStep}/${status.maxTriggers}`
      : `↷ ${base} · Pedale`;
  }
  if (status.mode === 'always') return `↷ ${base} · ∞`;
  if (status.mode === 'waiting') {
    return status.maxTriggers > 1
      ? `↷ ${base} (#${status.startPass} ×${status.maxTriggers})`
      : `↷ ${base} (#${status.startPass})`;
  }
  if (status.mode === 'done') return `✓ ${base}`;
  return `↷ ${base}`;
}

export function getJumpPinHalfDimensions(item, pinKey = null) {
  const txt = formatJumpBadgeText(item, pinKey);
  const hw = Math.min(0.24, Math.max(0.055, (txt.length * 4.6 + 18) / 800));
  const hh = 0.025;
  return { hw, hh };
}

export function getNormalizedPoint(e, canvasEl, crop = FULL_PAGE_CROP) {
  const rect = canvasEl.getBoundingClientRect();
  const visPt = {
    x: Math.min(1, Math.max(0, (e.clientX - rect.left) / rect.width)),
    y: Math.min(1, Math.max(0, (e.clientY - rect.top) / rect.height))
  };
  return toStoredCropPoint(visPt, crop);
}

export function ensureHairpinMetrics(item) {
  if (
    typeof item.x1 === 'number' &&
    typeof item.x2 === 'number' &&
    typeof item.y === 'number' &&
    typeof item.spread === 'number'
  ) {
    return;
  }
  const pts = item.points || [];
  if (pts.length >= 3) {
    if (item.type === 'dim') {
      item.x1 = pts[0].x;
      item.x2 = pts[1].x;
      item.y = pts[1].y;
      item.spread = Math.max(0.003, Math.abs(pts[2].y - pts[0].y) / 2);
    } else {
      item.x1 = pts[1].x;
      item.x2 = pts[0].x;
      item.y = pts[1].y;
      item.spread = Math.max(0.003, Math.abs(pts[2].y - pts[0].y) / 2);
    }
  } else {
    item.x1 = 0.2;
    item.x2 = 0.4;
    item.y = 0.5;
    item.spread = DEFAULT_HAIRPIN_SPREAD;
  }
}

export function updateHairpinPoints(item) {
  ensureHairpinMetrics(item);
  const { x1, x2, y, spread } = item;
  if (item.type === 'dim') {
    item.points = [
      { x: x1, y: Math.max(0.004, y - spread) },
      { x: x2, y },
      { x: x1, y: Math.min(0.996, y + spread) }
    ];
  } else {
    item.points = [
      { x: x2, y: Math.max(0.004, y - spread) },
      { x: x1, y },
      { x: x2, y: Math.min(0.996, y + spread) }
    ];
  }
}

export function getSelectionHandles(item) {
  if (!item) return [];
  if (item.type === 'line' && (item.points || []).length >= 2) {
    return [
      { id: 'line-0', x: item.points[0].x, y: item.points[0].y },
      { id: 'line-1', x: item.points[1].x, y: item.points[1].y }
    ];
  }
  if (item.type === 'cresc' || item.type === 'dim') {
    ensureHairpinMetrics(item);
    const openX = item.type === 'dim' ? item.x1 : item.x2;
    return [
      { id: 'hp-left', x: item.x1, y: item.y },
      { id: 'hp-right', x: item.x2, y: item.y },
      { id: 'hp-spread', x: openX, y: Math.max(0.005, item.y - item.spread) }
    ];
  }
  if (item.type === 'barre' && item.hasLine) {
    const minLen = getBarreMinLength(item);
    const len = Math.max(minLen, item.length || 0.12);
    return [{ id: 'barre-end', x: Math.min(0.99, item.x + len), y: item.y }];
  }
  return [];
}

export function hitTestSelectionHandle(pt, item) {
  const handles = getSelectionHandles(item);
  let bestId = null;
  let bestDist = 0.026;
  for (const h of handles) {
    const d = Math.hypot(pt.x - h.x, pt.y - h.y);
    if (d <= bestDist) {
      bestDist = d;
      bestId = h.id;
    }
  }
  return bestId;
}

export function getItemBounds(item, pinKey = null) {
  if (item.type === 'stamp') {
    const sz = (item.fontSize || 16) / 16;
    const hw = Math.min(0.08, 0.022 * sz);
    const hh = Math.min(0.06, 0.017 * sz);
    return {
      minX: Math.max(0, item.x - hw),
      maxX: Math.min(1, item.x + hw),
      minY: Math.max(0, item.y - hh),
      maxY: Math.min(1, item.y + hh)
    };
  }
  if (item.type === 'barre') {
    const sz = (item.fontSize || 16) / 16;
    const txt = String(item.text || 'CI');
    const textHalfW = Math.min(0.09, Math.max(0.018, (txt.length * (item.fontSize || 16) * 0.62) / 1600));
    const hh = Math.min(0.06, 0.019 * sz);
    const minLen = item.hasLine ? getBarreMinLength(item) : 0;
    const spanRight = item.hasLine
      ? Math.max(textHalfW + 0.008, Math.max(minLen, item.length || 0.12) + 0.008)
      : textHalfW + 0.008;
    return {
      minX: Math.max(0, item.x - textHalfW - 0.008),
      maxX: Math.min(1, item.x + spanRight),
      minY: Math.max(0, item.y - hh),
      maxY: Math.min(1, item.y + hh)
    };
  }
  if (item.type === 'text') {
    const basePx = item.fontSize || 15;
    const txt = String(item.text || '');
    const estWidthPx = txt.length * basePx * 0.58 + 16;
    const hw = Math.min(0.45, Math.max(0.03, (estWidthPx / 2) / 800));
    const hh = Math.min(0.12, Math.max(0.018, ((basePx + 10) / 2) / 1100));
    return {
      minX: Math.max(0, item.x - hw),
      maxX: Math.min(1, item.x + hw),
      minY: Math.max(0, item.y - hh),
      maxY: Math.min(1, item.y + hh)
    };
  }
  if (item.type === 'jump') {
    const { hw, hh } = getJumpPinHalfDimensions(item, pinKey);
    return {
      minX: Math.max(0, item.x - hw),
      maxX: Math.min(1, item.x + hw),
      minY: Math.max(0, item.y - hh),
      maxY: Math.min(1, item.y + hh)
    };
  }
  let minX = 1, minY = 1, maxX = 0, maxY = 0;
  for (const pt of item.points || []) {
    if (pt.x < minX) minX = pt.x;
    if (pt.y < minY) minY = pt.y;
    if (pt.x > maxX) maxX = pt.x;
    if (pt.y > maxY) maxY = pt.y;
  }
  const pad = 0.015;
  return {
    minX: Math.max(0, minX - pad),
    minY: Math.max(0, minY - pad),
    maxX: Math.min(1, maxX + pad),
    maxY: Math.min(1, maxY + pad)
  };
}

export function hitTestStroke(pt, strokesArr, scoreId = null, realPage = null) {
  for (let i = strokesArr.length - 1; i >= 0; i--) {
    const item = strokesArr[i];
    const pinKey =
      item.type === 'jump' && scoreId && realPage
        ? getJumpPinKey(scoreId, realPage, item)
        : null;
    const b = getItemBounds(item, pinKey);
    if (pt.x >= b.minX && pt.x <= b.maxX && pt.y >= b.minY && pt.y <= b.maxY) return i;
  }
  return -1;
}
