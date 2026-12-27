/**
 * Stage B1 ("你画的帽子真的能戴") Hat Studio Engine (B2 co-creation ready).
 *
 * Zero-dependency ES Module providing:
 * 1. Normalized stroke schema & strict safety sanitization (no SVG/HTML/script execution).
 * 2. Safe DOM SVG overlay renderer (`createElementNS` only, zero `innerHTML`) bound to `#body`.
 * 3. DPR-aware Canvas 2D renderer & interactive touch/pointer drawing controller with B2 base layers.
 * 4. Role-isolated IndexedDB storage (`hats` + `equipped` stores) with structured error handling
 *    and an injectable memory store for deterministic testing.
 */

export const SVG_NS = 'http://www.w3.org/2000/svg';

export const BUN_SVG_VIEWBOX = Object.freeze({
  width: 320,
  height: 300,
});

/**
 * Eye vertical span in app/index.html SVG viewBox="0 0 320 300":
 * - Open eyes: ellipses at cy=154, ry=15 -> y in [139, 169]
 * - Happy eyes: M95 156 Q108 140 121 156 -> peak at y=148
 */
export const BUN_EYE_BOUNDS = Object.freeze({
  top: 139,
  centerY: 154,
  bottom: 169,
});

/**
 * Safe hat drawing region mapped directly into the bun's SVG viewBox="0 0 320 300".
 * Horizontally centered on x=160 (46..274), vertically 0..118 so it sits naturally on the
 * head dome (y≈58), frames the sprout (x≈108..217, y≈14..66), and stays completely clear
 * of the eyes (top y=139, center y=154) even at maximum stroke thickness.
 */
export const HAT_CANVAS_BOX = Object.freeze({
  x: 46,
  y: 0,
  width: 228,
  height: 118,
});

export const HAT_COLORS = Object.freeze([
  Object.freeze({ id: 'coral', name: '珊瑚红', hex: '#e85d4a' }),
  Object.freeze({ id: 'sunshine', name: '暖阳黄', hex: '#f4b938' }),
  Object.freeze({ id: 'leaf', name: '嫩叶绿', hex: '#4e9656' }),
  Object.freeze({ id: 'sky', name: '晴空蓝', hex: '#4d8fd6' }),
  Object.freeze({ id: 'lavender', name: '薰衣草紫', hex: '#8e6ec8' }),
  Object.freeze({ id: 'cocoa', name: '可可棕', hex: '#6b4730' }),
  Object.freeze({ id: 'cream', name: '奶霜白', hex: '#fff7e1' }),
  Object.freeze({ id: 'navy', name: '深海蓝', hex: '#2c3e58' }),
]);

export const HAT_WIDTHS = Object.freeze([
  Object.freeze({ id: 'thin', name: '细', value: 0.018 }),
  Object.freeze({ id: 'medium', name: '中', value: 0.036 }),
  Object.freeze({ id: 'thick', name: '粗', value: 0.056 }),
]);

export const HAT_LIMITS = Object.freeze({
  maxStrokes: 200,
  maxPointsPerStroke: 600,
  maxTotalPoints: 12000,
  minWidth: 0.005,
  maxWidth: 0.1,
  defaultWidth: 0.036,
  defaultColor: '#e85d4a',
  maxNameLength: 40,
  maxAuthorLength: 32,
  maxLayerIdLength: 48,
  defaultHatName: '我的小帽子',
});

export const DEFAULT_ROLE_AUTHORS = Object.freeze({
  0: '小满',
  1: '王奶奶',
  2: '爸爸',
});

export const DEFAULT_HAT_DB_NAME = 'nhb_hat_studio_v1';

const HAT_DB_VERSION = 1;
const STORE_HATS = 'hats';
const STORE_EQUIPPED = 'equipped';

const HEX_COLOR_RE = /^#(?:[0-9a-fA-F]{3}|[0-9a-fA-F]{6})$/;
const UNSAFE_MARKUP_RE = /<|>|javascript:|vbscript:|data:|on[a-z]+\s*=/i;
const CONTROL_CHARS_RE = /[\u0000-\u001f\u007f]/g;

let maskSequence = 0;

function clamp(value, min, max) {
  if (value < min) return min;
  if (value > max) return max;
  return value;
}

function clamp01(value) {
  return clamp(value, 0, 1);
}

function round4(value) {
  return Math.round(value * 10000) / 10000;
}

function round2(value) {
  return Math.round(value * 100) / 100;
}

function normalizeHexColor(value) {
  if (typeof value !== 'string') return null;
  const trimmed = value.trim();
  if (!HEX_COLOR_RE.test(trimmed)) return null;
  const lower = trimmed.toLowerCase();
  if (lower.length === 4) {
    return `#${lower[1]}${lower[1]}${lower[2]}${lower[2]}${lower[3]}${lower[3]}`;
  }
  return lower;
}

/**
 * Strips script/style blocks, HTML tags, unsafe characters and control characters.
 * Safe for hat display names and author labels.
 */
export function sanitizeHatText(value, maxLength = HAT_LIMITS.maxNameLength) {
  if (typeof value !== 'string') return '';
  let text = value
    .replace(/<script\b[^>]*>[\s\S]*?<\/script>/gi, '')
    .replace(/<style\b[^>]*>[\s\S]*?<\/style>/gi, '')
    .replace(/<[^>]*>/g, '')
    .replace(/(?:javascript|vbscript|data)\s*:/gi, '')
    .replace(/[<>"'`]/g, '')
    .replace(CONTROL_CHARS_RE, '')
    .replace(/\s+/g, ' ')
    .trim();
  if (maxLength > 0 && text.length > maxLength) {
    text = text.slice(0, maxLength).trim();
  }
  return text;
}

function sanitizeOptionalToken(value, maxLength) {
  if (typeof value !== 'string') return '';
  const trimmed = value.trim();
  if (!trimmed || UNSAFE_MARKUP_RE.test(trimmed)) return '';
  const cleaned = sanitizeHatText(trimmed, maxLength);
  return cleaned;
}

function downsamplePoints(points, maxCount) {
  if (points.length <= maxCount) return points;
  if (maxCount <= 1) return [points[0]];
  const sampled = [];
  const lastIdx = points.length - 1;
  for (let i = 0; i < maxCount; i += 1) {
    const idx = Math.round((i * lastIdx) / (maxCount - 1));
    sampled.push(points[idx]);
  }
  return sampled;
}

/**
 * Validates and normalizes an array of strokes.
 * Rejects non-array/SVG/HTML/script inputs, clamps all coordinates to [0, 1],
 * clamps brush widths, strips unknown keys, and caps stroke/point counts cleanly.
 */
export function sanitizeStrokes(strokes, options = {}) {
  if (!Array.isArray(strokes)) return [];

  const maxStrokes = Number.isInteger(options.maxStrokes) && options.maxStrokes > 0
    ? Math.min(options.maxStrokes, HAT_LIMITS.maxStrokes)
    : HAT_LIMITS.maxStrokes;
  const maxPointsPerStroke =
    Number.isInteger(options.maxPointsPerStroke) && options.maxPointsPerStroke > 0
      ? Math.min(options.maxPointsPerStroke, HAT_LIMITS.maxPointsPerStroke)
      : HAT_LIMITS.maxPointsPerStroke;
  const maxTotalPoints =
    Number.isInteger(options.maxTotalPoints) && options.maxTotalPoints > 0
      ? Math.min(options.maxTotalPoints, HAT_LIMITS.maxTotalPoints)
      : HAT_LIMITS.maxTotalPoints;

  const result = [];
  let totalPoints = 0;

  for (let i = 0; i < strokes.length; i += 1) {
    if (result.length >= maxStrokes || totalPoints >= maxTotalPoints) break;

    const raw = strokes[i];
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) continue;

    if (raw.eraser !== undefined && typeof raw.eraser !== 'boolean') continue;
    const isEraser = raw.eraser === true;

    let color = '';
    if (isEraser) {
      if (raw.color !== undefined && raw.color !== null && raw.color !== '') {
        const checked = normalizeHexColor(raw.color);
        if (!checked) continue;
        color = '';
      }
    } else if (raw.color === undefined) {
      color = HAT_LIMITS.defaultColor;
    } else {
      const normalized = normalizeHexColor(raw.color);
      if (!normalized) continue;
      color = normalized;
    }

    let width = HAT_LIMITS.defaultWidth;
    if (raw.width !== undefined) {
      if (typeof raw.width !== 'number' || !Number.isFinite(raw.width)) continue;
      width = round4(clamp(raw.width, HAT_LIMITS.minWidth, HAT_LIMITS.maxWidth));
    }

    if (!Array.isArray(raw.points) || raw.points.length === 0) continue;

    const validPoints = [];
    for (let j = 0; j < raw.points.length; j += 1) {
      const pt = raw.points[j];
      if (!Array.isArray(pt) || pt.length < 2) continue;
      const nx = pt[0];
      const ny = pt[1];
      if (typeof nx !== 'number' || !Number.isFinite(nx)) continue;
      if (typeof ny !== 'number' || !Number.isFinite(ny)) continue;
      validPoints.push([round4(clamp01(nx)), round4(clamp01(ny))]);
    }

    if (validPoints.length === 0) continue;

    const remainingBudget = maxTotalPoints - totalPoints;
    const cap = Math.min(maxPointsPerStroke, remainingBudget);
    const boundedPoints = downsamplePoints(validPoints, cap);
    if (boundedPoints.length === 0) continue;

    totalPoints += boundedPoints.length;

    const cleanStroke = {
      color,
      width,
      eraser: isEraser,
      points: boundedPoints,
    };

    const layerAuthor = sanitizeOptionalToken(raw.layerAuthor, HAT_LIMITS.maxAuthorLength);
    if (layerAuthor) {
      cleanStroke.layerAuthor = layerAuthor;
    }

    const layerId = sanitizeOptionalToken(raw.layerId, HAT_LIMITS.maxLayerIdLength);
    if (layerId) {
      cleanStroke.layerId = layerId;
    }

    result.push(cleanStroke);
  }

  return result;
}

/**
 * Returns true if there are zero non-eraser strokes with >= 1 valid point.
 */
export function isEmptyDrawing(strokes) {
  const clean = sanitizeStrokes(strokes);
  for (let i = 0; i < clean.length; i += 1) {
    if (!clean[i].eraser && clean[i].points.length >= 1) {
      return false;
    }
  }
  return true;
}

function cloneStrokes(strokes) {
  return strokes.map((stroke) => {
    const copy = {
      color: stroke.color,
      width: stroke.width,
      eraser: stroke.eraser,
      points: stroke.points.map((pt) => [pt[0], pt[1]]),
    };
    if (stroke.layerAuthor) copy.layerAuthor = stroke.layerAuthor;
    if (stroke.layerId) copy.layerId = stroke.layerId;
    return copy;
  });
}

/**
 * Maps a normalized [nx, ny] point into bun SVG coordinates inside `box`.
 */
export function normalizedPointToSvg(point, box = HAT_CANVAS_BOX) {
  const nx = Array.isArray(point) && typeof point[0] === 'number' && Number.isFinite(point[0])
    ? clamp01(point[0])
    : 0;
  const ny = Array.isArray(point) && typeof point[1] === 'number' && Number.isFinite(point[1])
    ? clamp01(point[1])
    : 0;
  return {
    x: round2(box.x + nx * box.width),
    y: round2(box.y + ny * box.height),
  };
}

/**
 * Converts pointer client coordinates and a DOMRect into clamped normalized [0..1] coords.
 */
export function clientPointToNormalized(clientX, clientY, rect) {
  const width = rect && typeof rect.width === 'number' && rect.width > 0 ? rect.width : 1;
  const height = rect && typeof rect.height === 'number' && rect.height > 0 ? rect.height : 1;
  const left = rect && typeof rect.left === 'number' ? rect.left : 0;
  const top = rect && typeof rect.top === 'number' ? rect.top : 0;
  const nx = round4(clamp01((clientX - left) / width));
  const ny = round4(clamp01((clientY - top) / height));
  return [nx, ny];
}

/**
 * Builds an SVG smooth path `d` string (quadratic midpoint smoothing) for normalized points.
 */
export function buildStrokePathData(points, box = HAT_CANVAS_BOX) {
  if (!Array.isArray(points) || points.length === 0) return '';
  const mapped = points.map((pt) => normalizedPointToSvg(pt, box));
  const first = mapped[0];

  if (mapped.length === 1) {
    return `M${first.x} ${first.y}L${round2(first.x + 0.01)} ${first.y}`;
  }
  if (mapped.length === 2) {
    const second = mapped[1];
    return `M${first.x} ${first.y}L${second.x} ${second.y}`;
  }

  let d = `M${first.x} ${first.y}`;
  for (let i = 1; i < mapped.length - 1; i += 1) {
    const curr = mapped[i];
    const next = mapped[i + 1];
    const mx = round2((curr.x + next.x) / 2);
    const my = round2((curr.y + next.y) / 2);
    d += `Q${curr.x} ${curr.y} ${mx} ${my}`;
  }
  const last = mapped[mapped.length - 1];
  d += `L${last.x} ${last.y}`;
  return d;
}

/**
 * Splits a flat stroke array into ordered contiguous layer runs whenever
 * `layerId` or `layerAuthor` changes, so collaborator erasers stay isolated to their own layer.
 */
function splitStrokesIntoLayerRuns(cleanStrokes, defaultKind = 'layer') {
  if (cleanStrokes.length === 0) return [];
  const runs = [];
  let current = null;

  for (let i = 0; i < cleanStrokes.length; i += 1) {
    const stroke = cleanStrokes[i];
    const key = `${stroke.layerId || ''}\u0000${stroke.layerAuthor || ''}`;
    if (!current || current.key !== key) {
      current = {
        key,
        kind: defaultKind,
        layerId: stroke.layerId || '',
        layerAuthor: stroke.layerAuthor || '',
        strokes: [stroke],
      };
      runs.push(current);
    } else {
      current.strokes.push(stroke);
    }
  }
  return runs;
}

function collectOrderedLayers(strokes, options = {}) {
  const layers = [];

  if (Array.isArray(options.baseLayerStrokes) && options.baseLayerStrokes.length > 0) {
    const cleanBase = sanitizeStrokes(options.baseLayerStrokes);
    const baseRuns = splitStrokesIntoLayerRuns(cleanBase, 'base');
    for (const run of baseRuns) {
      layers.push(run);
    }
  }

  const cleanActive = sanitizeStrokes(strokes);
  if (cleanActive.length > 0) {
    const activeKind = layers.length > 0 ? 'active' : 'layer';
    const activeRuns = splitStrokesIntoLayerRuns(cleanActive, activeKind);
    for (const run of activeRuns) {
      layers.push(run);
    }
  }

  if (Array.isArray(options.extraLayers)) {
    for (let i = 0; i < options.extraLayers.length; i += 1) {
      const entry = options.extraLayers[i];
      const rawStrokes = Array.isArray(entry) ? entry : entry?.strokes;
      const cleanExtra = sanitizeStrokes(rawStrokes);
      if (cleanExtra.length === 0) continue;
      const runs = splitStrokesIntoLayerRuns(cleanExtra, `extra-${i}`);
      for (const run of runs) {
        if (!Array.isArray(entry)) {
          if (!run.layerAuthor && typeof entry?.layerAuthor === 'string') {
            run.layerAuthor = sanitizeOptionalToken(entry.layerAuthor, HAT_LIMITS.maxAuthorLength);
          }
          if (!run.layerId && typeof entry?.layerId === 'string') {
            run.layerId = sanitizeOptionalToken(entry.layerId, HAT_LIMITS.maxLayerIdLength);
          }
        }
        layers.push(run);
      }
    }
  }

  return layers;
}

/**
 * Partitions a layer's strokes into painted segments and the erasers that follow each segment.
 * Every painted segment is masked strictly by the eraser strokes that occur AFTER it in the layer.
 */
function buildLayerPaintSegments(layerStrokes) {
  const rawSegments = [];
  let currentPainted = [];

  for (let i = 0; i < layerStrokes.length; i += 1) {
    const stroke = layerStrokes[i];
    if (stroke.eraser) {
      if (currentPainted.length > 0) {
        rawSegments.push({ painted: currentPainted, erasersAfter: [] });
        currentPainted = [];
      }
      for (let s = 0; s < rawSegments.length; s += 1) {
        rawSegments[s].erasersAfter.push(stroke);
      }
    } else {
      currentPainted.push(stroke);
    }
  }

  if (currentPainted.length > 0) {
    rawSegments.push({ painted: currentPainted, erasersAfter: [] });
  }

  return rawSegments;
}

function clearElementChildren(el) {
  while (el.firstChild) {
    el.removeChild(el.firstChild);
  }
}

function createSvgPath(doc, stroke, box, colorOverride = null) {
  const pathEl = doc.createElementNS(SVG_NS, 'path');
  const d = buildStrokePathData(stroke.points, box);
  const strokeWidth = round2(stroke.width * box.width);
  pathEl.setAttribute('d', d);
  pathEl.setAttribute('fill', 'none');
  pathEl.setAttribute('stroke', colorOverride || stroke.color);
  pathEl.setAttribute('stroke-width', String(strokeWidth));
  pathEl.setAttribute('stroke-linecap', 'round');
  pathEl.setAttribute('stroke-linejoin', 'round');
  return pathEl;
}

/**
 * Safely renders normalized hat strokes into an existing SVG `<g>` element using
 * `document.createElementNS` exclusively (never `innerHTML`).
 *
 * Mount inside the bun's `#body` group so the hat breathes, tilts, hops and sleeps
 * with the bun with zero screen-position drift.
 */
export function renderHatOverlayIntoGroup(svgGroupEl, strokes, options = {}) {
  if (!svgGroupEl) {
    return { renderedStrokes: 0, layerCount: 0, isEmpty: true, hasEraser: false };
  }

  const doc = options.doc || svgGroupEl.ownerDocument || globalThis.document;
  if (!doc || typeof doc.createElementNS !== 'function') {
    throw new Error('SVG document with createElementNS is required to render hat overlay.');
  }

  const box = options.box || HAT_CANVAS_BOX;
  const viewBox = options.viewBox || BUN_SVG_VIEWBOX;
  const idPrefix = sanitizeOptionalToken(options.idPrefix, 24) || `nhb-hat-${++maskSequence}`;

  clearElementChildren(svgGroupEl);
  svgGroupEl.setAttribute('fill', 'none');
  svgGroupEl.setAttribute('stroke', 'none');

  const layers = collectOrderedLayers(strokes, options);

  let renderedStrokes = 0;
  let renderedLayers = 0;
  let hasEraser = false;
  let defsEl = null;

  for (let layerIdx = 0; layerIdx < layers.length; layerIdx += 1) {
    const layer = layers[layerIdx];
    const segments = buildLayerPaintSegments(layer.strokes);
    if (segments.length === 0) continue;

    const layerGroup = doc.createElementNS(SVG_NS, 'g');
    layerGroup.setAttribute('fill', 'none');
    layerGroup.setAttribute('stroke', 'none');
    layerGroup.setAttribute('data-hat-layer', layer.kind === 'base' ? 'base' : String(renderedLayers));
    if (layer.layerAuthor) {
      layerGroup.setAttribute('data-layer-author', layer.layerAuthor);
    }
    if (layer.layerId) {
      layerGroup.setAttribute('data-layer-id', layer.layerId);
    }

    for (let segIdx = 0; segIdx < segments.length; segIdx += 1) {
      const seg = segments[segIdx];
      let targetGroup = layerGroup;

      if (seg.erasersAfter.length > 0) {
        hasEraser = true;
        if (!defsEl) {
          defsEl = doc.createElementNS(SVG_NS, 'defs');
          svgGroupEl.appendChild(defsEl);
        }

        const maskId = `${idPrefix}-m-${renderedLayers}-${segIdx}`;
        const maskEl = doc.createElementNS(SVG_NS, 'mask');
        maskEl.setAttribute('id', maskId);
        maskEl.setAttribute('maskUnits', 'userSpaceOnUse');
        maskEl.setAttribute('x', '0');
        maskEl.setAttribute('y', '0');
        maskEl.setAttribute('width', String(viewBox.width));
        maskEl.setAttribute('height', String(viewBox.height));

        const bgRect = doc.createElementNS(SVG_NS, 'rect');
        bgRect.setAttribute('x', '0');
        bgRect.setAttribute('y', '0');
        bgRect.setAttribute('width', String(viewBox.width));
        bgRect.setAttribute('height', String(viewBox.height));
        bgRect.setAttribute('fill', 'white');
        bgRect.setAttribute('stroke', 'none');
        maskEl.appendChild(bgRect);

        for (let eIdx = 0; eIdx < seg.erasersAfter.length; eIdx += 1) {
          const eraserPath = createSvgPath(doc, seg.erasersAfter[eIdx], box, 'black');
          maskEl.appendChild(eraserPath);
        }
        defsEl.appendChild(maskEl);

        const maskedGroup = doc.createElementNS(SVG_NS, 'g');
        maskedGroup.setAttribute('fill', 'none');
        maskedGroup.setAttribute('stroke', 'none');
        maskedGroup.setAttribute('mask', `url(#${maskId})`);
        layerGroup.appendChild(maskedGroup);
        targetGroup = maskedGroup;
      }

      for (let pIdx = 0; pIdx < seg.painted.length; pIdx += 1) {
        const pathEl = createSvgPath(doc, seg.painted[pIdx], box);
        targetGroup.appendChild(pathEl);
        renderedStrokes += 1;
      }
    }

    svgGroupEl.appendChild(layerGroup);
    renderedLayers += 1;
  }

  const isEmpty = renderedStrokes === 0;
  svgGroupEl.setAttribute('data-hat-empty', isEmpty ? 'true' : 'false');
  svgGroupEl.setAttribute('data-hat-strokes', String(renderedStrokes));
  svgGroupEl.setAttribute('data-hat-layers', String(renderedLayers));

  return {
    renderedStrokes,
    layerCount: renderedLayers,
    isEmpty,
    hasEraser,
  };
}

/**
 * Convenience helper to locate `#body` inside the bun SVG, ensure a `<g id="hat-overlay">`
 * child exists inside `#body`, and render strokes into it.
 */
export function mountHatOverlayOnBun(bunSvgEl, strokes, options = {}) {
  if (!bunSvgEl) return null;
  const doc = options.doc || bunSvgEl.ownerDocument || globalThis.document;
  const groupId = options.groupId || 'bun-hat-overlay';
  const bodyEl = typeof bunSvgEl.querySelector === 'function'
    ? bunSvgEl.querySelector('#body')
    : null;
  const host = bodyEl || bunSvgEl;

  let groupEl = typeof host.querySelector === 'function'
    ? host.querySelector(`#${groupId}`)
    : null;

  if (!groupEl) {
    groupEl = doc.createElementNS(SVG_NS, 'g');
    groupEl.setAttribute('id', groupId);
    groupEl.setAttribute('aria-hidden', 'true');
    if (options.beforeSprout && typeof host.querySelector === 'function') {
      const sproutEl = host.querySelector('#sprout');
      if (sproutEl && sproutEl.parentNode === host) {
        host.insertBefore(groupEl, sproutEl);
      } else {
        host.appendChild(groupEl);
      }
    } else {
      host.appendChild(groupEl);
    }
  }

  const summary = renderHatOverlayIntoGroup(groupEl, strokes, { ...options, doc });
  return { groupEl, ...summary };
}

/**
 * Builds a standalone safe `<svg>` preview element (for hat gallery thumbnails / B2 preview)
 * using `document.createElementNS` exclusively.
 */
export function createHatPreviewSvgElement(strokes, options = {}) {
  const doc = options.doc || globalThis.document;
  if (!doc || typeof doc.createElementNS !== 'function') {
    throw new Error('SVG document with createElementNS is required.');
  }

  const box = options.box || HAT_CANVAS_BOX;
  const cropped = options.cropped !== false;
  const svgEl = doc.createElementNS(SVG_NS, 'svg');
  svgEl.setAttribute('xmlns', SVG_NS);
  svgEl.setAttribute('aria-hidden', 'true');

  if (cropped) {
    svgEl.setAttribute('viewBox', `${box.x} ${box.y} ${box.width} ${box.height}`);
  } else {
    svgEl.setAttribute('viewBox', `0 0 ${BUN_SVG_VIEWBOX.width} ${BUN_SVG_VIEWBOX.height}`);
  }

  const groupEl = doc.createElementNS(SVG_NS, 'g');
  svgEl.appendChild(groupEl);
  renderHatOverlayIntoGroup(groupEl, strokes, { ...options, doc, box });
  return svgEl;
}

/**
 * Draws the faint dashed head dome + sprout silhouette reference guide onto a 2D canvas.
 * Mapped directly from app/index.html SVG coordinates into HAT_CANVAS_BOX so what the user
 * draws lines up pixel-for-pixel with the bun's head! Guide NEVER enters saved strokes.
 */
function drawHeadSproutGuide(ctx, width, height, box = HAT_CANVAS_BOX) {
  const mapX = (sx) => ((sx - box.x) / box.width) * width;
  const mapY = (sy) => ((sy - box.y) / box.height) * height;
  const scale = width / box.width;

  ctx.save();
  if (typeof ctx.beginPath === 'function' && typeof ctx.rect === 'function' && typeof ctx.clip === 'function') {
    ctx.beginPath();
    ctx.rect(0, 0, width, height);
    ctx.clip();
  }

  // Soft head dome fill & dashed contour (matches index.html dough top curve)
  ctx.beginPath();
  ctx.moveTo(mapX(29), mapY(173));
  ctx.bezierCurveTo(mapX(40), mapY(111), mapX(93), mapY(57), mapX(160), mapY(58));
  ctx.bezierCurveTo(mapX(226), mapY(49), mapX(283), mapY(111), mapX(291), mapY(176));
  ctx.lineTo(mapX(291), height + 20);
  ctx.lineTo(mapX(29), height + 20);
  ctx.closePath();
  ctx.fillStyle = 'rgba(255, 229, 158, 0.22)';
  ctx.fill();

  ctx.beginPath();
  ctx.moveTo(mapX(29), mapY(173));
  ctx.bezierCurveTo(mapX(40), mapY(111), mapX(93), mapY(57), mapX(160), mapY(58));
  ctx.bezierCurveTo(mapX(226), mapY(49), mapX(283), mapY(111), mapX(291), mapY(176));
  ctx.strokeStyle = 'rgba(153, 89, 40, 0.34)';
  ctx.lineWidth = Math.max(1.5, 2.2 * scale);
  ctx.lineCap = 'round';
  ctx.lineJoin = 'round';
  if (typeof ctx.setLineDash === 'function') {
    ctx.setLineDash([Math.max(4, 6 * scale), Math.max(4, 5 * scale)]);
  }
  ctx.stroke();

  // Faint sprout leaves & stem reference (matches index.html #sprout)
  ctx.fillStyle = 'rgba(136, 188, 87, 0.14)';
  ctx.strokeStyle = 'rgba(78, 150, 86, 0.36)';
  ctx.lineWidth = Math.max(1.2, 1.8 * scale);
  if (typeof ctx.setLineDash === 'function') {
    ctx.setLineDash([Math.max(3, 4 * scale), Math.max(3, 4 * scale)]);
  }

  // Left leaf
  ctx.beginPath();
  ctx.moveTo(mapX(160), mapY(52));
  ctx.quadraticCurveTo(mapX(123), mapY(66), mapX(108), mapY(26));
  ctx.quadraticCurveTo(mapX(149), mapY(16), mapX(160), mapY(52));
  ctx.fill();
  ctx.stroke();

  // Right leaf
  ctx.beginPath();
  ctx.moveTo(mapX(163), mapY(44));
  ctx.quadraticCurveTo(mapX(174), mapY(4), mapX(217), mapY(14));
  ctx.quadraticCurveTo(mapX(208), mapY(55), mapX(163), mapY(44));
  ctx.fill();
  ctx.stroke();

  // Sprout stem
  ctx.beginPath();
  ctx.moveTo(mapX(159), mapY(66));
  ctx.quadraticCurveTo(mapX(155), mapY(44), mapX(171), mapY(32));
  ctx.stroke();

  if (typeof ctx.setLineDash === 'function') {
    ctx.setLineDash([]);
  }
  ctx.restore();
}

function drawStrokeListOnContext(ctx, strokeList, width, height) {
  for (let i = 0; i < strokeList.length; i += 1) {
    const stroke = strokeList[i];
    const pts = stroke.points;
    if (!pts || pts.length === 0) continue;

    ctx.save();
    ctx.lineCap = 'round';
    ctx.lineJoin = 'round';
    ctx.lineWidth = Math.max(1, stroke.width * width);

    if (stroke.eraser) {
      ctx.globalCompositeOperation = 'destination-out';
      ctx.strokeStyle = 'rgba(0, 0, 0, 1)';
    } else {
      ctx.globalCompositeOperation = 'source-over';
      ctx.strokeStyle = stroke.color;
    }

    ctx.beginPath();
    const x0 = pts[0][0] * width;
    const y0 = pts[0][1] * height;
    ctx.moveTo(x0, y0);

    if (pts.length === 1) {
      ctx.lineTo(x0 + 0.01, y0);
    } else if (pts.length === 2) {
      ctx.lineTo(pts[1][0] * width, pts[1][1] * height);
    } else {
      for (let j = 1; j < pts.length - 1; j += 1) {
        const cx = pts[j][0] * width;
        const cy = pts[j][1] * height;
        const nx = pts[j + 1][0] * width;
        const ny = pts[j + 1][1] * height;
        ctx.quadraticCurveTo(cx, cy, (cx + nx) / 2, (cy + ny) / 2);
      }
      const last = pts[pts.length - 1];
      ctx.lineTo(last[0] * width, last[1] * height);
    }

    ctx.stroke();
    ctx.restore();
  }
}

function createLayerCanvas(pixelWidth, pixelHeight, ctx, options = {}) {
  if (typeof options.createOffscreenCanvas === 'function') {
    return options.createOffscreenCanvas(pixelWidth, pixelHeight);
  }
  const ownerDoc = ctx?.canvas?.ownerDocument || globalThis.document;
  if (ownerDoc && typeof ownerDoc.createElement === 'function') {
    const el = ownerDoc.createElement('canvas');
    el.width = pixelWidth;
    el.height = pixelHeight;
    return el;
  }
  if (typeof globalThis.OffscreenCanvas === 'function') {
    return new globalThis.OffscreenCanvas(pixelWidth, pixelHeight);
  }
  return null;
}

/**
 * Renders normalized strokes onto a Canvas 2D context with crisp DPR support,
 * isolated multi-layer eraser compositing, and optional faint dashed head/sprout guide.
 */
export function renderStrokesToCanvas(ctx, strokes, width, height, options = {}) {
  if (!ctx || width <= 0 || height <= 0) return;

  const showGuide = Boolean(options.showGuide);
  const clear = options.clear !== false;
  const dpr = Math.max(1, Math.min(4, Number(options.dpr) || 1));
  const box = options.box || HAT_CANVAS_BOX;

  if (clear && typeof ctx.clearRect === 'function') {
    ctx.clearRect(0, 0, width, height);
  }

  const layers = collectOrderedLayers(strokes, options);
  const hasAnyEraser = layers.some((layer) => layer.strokes.some((s) => s.eraser));

  // If no offscreen canvas is available in a minimal mock environment and we need to protect
  // the reference guide from destination-out, we can composite the guide behind strokes afterwards.
  let canUseOffscreen = false;
  if (hasAnyEraser && typeof ctx.drawImage === 'function') {
    const probe = createLayerCanvas(
      Math.max(1, Math.round(width * dpr)),
      Math.max(1, Math.round(height * dpr)),
      ctx,
      options,
    );
    canUseOffscreen = Boolean(probe && typeof probe.getContext === 'function' && probe.getContext('2d'));
  }

  const deferGuideBehind = showGuide && hasAnyEraser && !canUseOffscreen;

  if (showGuide && !deferGuideBehind) {
    drawHeadSproutGuide(ctx, width, height, box);
  }

  for (let i = 0; i < layers.length; i += 1) {
    const layerStrokes = layers[i].strokes;
    const layerHasEraser = layerStrokes.some((s) => s.eraser);

    if (layerHasEraser && canUseOffscreen) {
      const pxW = Math.max(1, Math.round(width * dpr));
      const pxH = Math.max(1, Math.round(height * dpr));
      const layerCanvas = createLayerCanvas(pxW, pxH, ctx, options);
      const layerCtx = layerCanvas && typeof layerCanvas.getContext === 'function'
        ? layerCanvas.getContext('2d')
        : null;

      if (layerCtx) {
        if (typeof layerCtx.setTransform === 'function') {
          layerCtx.setTransform(dpr, 0, 0, dpr, 0, 0);
        } else if (typeof layerCtx.scale === 'function') {
          layerCtx.scale(dpr, dpr);
        }
        drawStrokeListOnContext(layerCtx, layerStrokes, width, height);
        ctx.save();
        ctx.globalCompositeOperation = 'source-over';
        ctx.drawImage(layerCanvas, 0, 0, width, height);
        ctx.restore();
        continue;
      }
    }

    drawStrokeListOnContext(ctx, layerStrokes, width, height);
  }

  if (deferGuideBehind) {
    ctx.save();
    ctx.globalCompositeOperation = 'destination-over';
    drawHeadSproutGuide(ctx, width, height, box);
    ctx.restore();
  }
}

function dataUrlToBlob(dataUrl, env = globalThis) {
  const BlobCtor = env?.Blob || globalThis.Blob;
  if (!BlobCtor || typeof dataUrl !== 'string') return null;
  const commaIdx = dataUrl.indexOf(',');
  if (commaIdx === -1) return null;
  const header = dataUrl.slice(0, commaIdx);
  const body = dataUrl.slice(commaIdx + 1);
  const mimeMatch = header.match(/data:([^;]+);base64/i);
  const mime = mimeMatch ? mimeMatch[1] : 'image/png';
  const decodeBase64 = env?.atob || globalThis.atob;
  if (typeof decodeBase64 === 'function') {
    const binary = decodeBase64(body);
    const bytes = new Uint8Array(binary.length);
    for (let i = 0; i < binary.length; i += 1) {
      bytes[i] = binary.charCodeAt(i);
    }
    return new BlobCtor([bytes], { type: mime });
  }
  if (typeof Buffer !== 'undefined') {
    return new BlobCtor([Buffer.from(body, 'base64')], { type: mime });
  }
  return null;
}

/**
 * Interactive Touch/Pointer Drawing Controller for the Hat Studio canvas.
 * Preserves strokes across portrait/landscape/DPR resizes and supports a read-only
 * `baseLayerStrokes` for B2 co-creation (e.g., Grandma drawing a ribbon over Xiaoman's hat).
 */
export function createHatCanvas(canvasEl, options = {}) {
  if (!canvasEl || typeof canvasEl.getContext !== 'function') {
    throw new Error('A valid canvas element with getContext("2d") is required.');
  }

  const env = options.env || globalThis;
  const ctx = canvasEl.getContext('2d');
  if (!ctx) {
    throw new Error('Unable to acquire 2D rendering context for hat canvas.');
  }

  const aspectRatio = Number(options.aspectRatio) > 0
    ? Number(options.aspectRatio)
    : HAT_CANVAS_BOX.width / HAT_CANVAS_BOX.height;
  const eraserWidthScale = Number(options.eraserWidthScale) > 0
    ? Number(options.eraserWidthScale)
    : 1.4;

  let strokes = cloneStrokes(sanitizeStrokes(options.initialStrokes || []));
  let baseLayerStrokes = cloneStrokes(sanitizeStrokes(options.baseLayerStrokes || []));
  let currentColor = normalizeHexColor(options.color) || HAT_COLORS[0].hex;
  let currentWidth = typeof options.width === 'number' && Number.isFinite(options.width)
    ? round4(clamp(options.width, HAT_LIMITS.minWidth, HAT_LIMITS.maxWidth))
    : HAT_WIDTHS[1].value;
  let isEraser = Boolean(options.eraser);
  let showGuide = options.showGuide !== false;
  let layerAuthor = sanitizeOptionalToken(options.layerAuthor, HAT_LIMITS.maxAuthorLength);
  let layerId = sanitizeOptionalToken(options.layerId, HAT_LIMITS.maxLayerIdLength);

  let logicalWidth = HAT_CANVAS_BOX.width;
  let logicalHeight = HAT_CANVAS_BOX.height;
  let currentDpr = 1;
  let activePointerId = null;
  let activeStroke = null;
  let destroyed = false;
  let resizeObserver = null;

  // Isolate touch scrolling exclusively on the drawing canvas.
  if (canvasEl.style) {
    canvasEl.style.touchAction = 'none';
  }

  function measureCanvas() {
    const rect = typeof canvasEl.getBoundingClientRect === 'function'
      ? canvasEl.getBoundingClientRect()
      : null;

    let w = rect && rect.width > 0 ? rect.width : (canvasEl.clientWidth || canvasEl.width || HAT_CANVAS_BOX.width);
    let h = rect && rect.height > 0 ? rect.height : (canvasEl.clientHeight || canvasEl.height || 0);
    if (!h || h <= 0) {
      h = Math.round(w / aspectRatio);
    }
    w = Math.max(1, w);
    h = Math.max(1, h);

    const dpr = Math.max(1, Math.min(4, Number(env.devicePixelRatio) || 1));
    logicalWidth = w;
    logicalHeight = h;
    currentDpr = dpr;

    const pixelWidth = Math.max(1, Math.round(w * dpr));
    const pixelHeight = Math.max(1, Math.round(h * dpr));
    if (canvasEl.width !== pixelWidth) canvasEl.width = pixelWidth;
    if (canvasEl.height !== pixelHeight) canvasEl.height = pixelHeight;

    if (typeof ctx.setTransform === 'function') {
      ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    } else if (typeof ctx.scale === 'function') {
      ctx.scale(dpr, dpr);
    }
  }

  function getRenderStrokes() {
    return activeStroke ? [...strokes, activeStroke] : strokes;
  }

  function render() {
    if (destroyed) return;
    renderStrokesToCanvas(ctx, getRenderStrokes(), logicalWidth, logicalHeight, {
      showGuide,
      baseLayerStrokes,
      dpr: currentDpr,
      createOffscreenCanvas: options.createOffscreenCanvas,
    });
  }

  function resize() {
    if (destroyed) return;
    measureCanvas();
    render();
  }

  function emitChange(reason) {
    if (typeof options.onChange === 'function') {
      options.onChange({
        strokes: cloneStrokes(strokes),
        isEmpty: isEmptyDrawing(strokes),
        canUndo: strokes.length > 0,
        reason,
      });
    }
  }

  function eventToPoint(event) {
    const rect = typeof canvasEl.getBoundingClientRect === 'function'
      ? canvasEl.getBoundingClientRect()
      : null;
    const effectiveRect = rect && rect.width > 0 && rect.height > 0
      ? rect
      : { left: 0, top: 0, width: logicalWidth, height: logicalHeight };
    return clientPointToNormalized(event.clientX, event.clientY, effectiveRect);
  }

  function appendPoint(stroke, pt) {
    if (stroke.points.length >= HAT_LIMITS.maxPointsPerStroke) return;
    const prev = stroke.points[stroke.points.length - 1];
    if (prev) {
      const dx = pt[0] - prev[0];
      const dy = pt[1] - prev[1];
      if (dx * dx + dy * dy < 0.00000225) {
        return;
      }
    }
    stroke.points.push(pt);
  }

  function handlePointerDown(event) {
    if (destroyed) return;
    if (event.pointerType === 'mouse' && typeof event.button === 'number' && event.button !== 0) {
      return;
    }
    if (activePointerId !== null) return;
    if (strokes.length >= HAT_LIMITS.maxStrokes) return;

    event.preventDefault?.();
    activePointerId = event.pointerId ?? 0;

    if (typeof canvasEl.setPointerCapture === 'function' && event.pointerId !== undefined) {
      try {
        canvasEl.setPointerCapture(event.pointerId);
      } catch {
        // Synthetic events or unsupported environments may reject pointer capture.
      }
    }

    const pt = eventToPoint(event);
    const effectiveWidth = isEraser
      ? round4(clamp(currentWidth * eraserWidthScale, HAT_LIMITS.minWidth, HAT_LIMITS.maxWidth))
      : currentWidth;

    activeStroke = {
      color: isEraser ? '' : currentColor,
      width: effectiveWidth,
      eraser: isEraser,
      points: [pt],
    };
    if (layerAuthor) activeStroke.layerAuthor = layerAuthor;
    if (layerId) activeStroke.layerId = layerId;

    render();
    options.onStrokeStart?.({ pointerId: activePointerId, eraser: isEraser });
  }

  function handlePointerMove(event) {
    if (destroyed || activePointerId === null || !activeStroke) return;
    if ((event.pointerId ?? 0) !== activePointerId) return;

    event.preventDefault?.();
    const coalesced = typeof event.getCoalescedEvents === 'function'
      ? event.getCoalescedEvents()
      : null;
    const eventsToProcess = Array.isArray(coalesced) && coalesced.length > 0 ? coalesced : [event];

    for (let i = 0; i < eventsToProcess.length; i += 1) {
      appendPoint(activeStroke, eventToPoint(eventsToProcess[i]));
    }
    render();
  }

  function releaseCapture(pointerId) {
    if (typeof canvasEl.releasePointerCapture === 'function' && pointerId !== undefined) {
      try {
        canvasEl.releasePointerCapture(pointerId);
      } catch {
        // Ignore if capture was already released.
      }
    }
  }

  function handlePointerUp(event) {
    if (destroyed || activePointerId === null || !activeStroke) return;
    if ((event.pointerId ?? 0) !== activePointerId) return;

    event.preventDefault?.();
    releaseCapture(event.pointerId);

    if (typeof event.clientX === 'number' && typeof event.clientY === 'number') {
      appendPoint(activeStroke, eventToPoint(event));
    }

    const sanitized = sanitizeStrokes([activeStroke]);
    activeStroke = null;
    activePointerId = null;

    if (sanitized.length > 0) {
      strokes.push(sanitized[0]);
      render();
      options.onStrokeEnd?.({ stroke: cloneStrokes(sanitized)[0] });
      emitChange('stroke');
    } else {
      render();
    }
  }

  function handlePointerCancel(event) {
    if (destroyed || activePointerId === null) return;
    if ((event.pointerId ?? 0) !== activePointerId) return;

    releaseCapture(event.pointerId);
    activeStroke = null;
    activePointerId = null;
    render();
  }

  function handleWindowResize() {
    resize();
  }

  canvasEl.addEventListener?.('pointerdown', handlePointerDown);
  canvasEl.addEventListener?.('pointermove', handlePointerMove);
  canvasEl.addEventListener?.('pointerup', handlePointerUp);
  canvasEl.addEventListener?.('pointercancel', handlePointerCancel);

  if (typeof env?.ResizeObserver === 'function') {
    try {
      resizeObserver = new env.ResizeObserver(() => {
        resize();
      });
      resizeObserver.observe(canvasEl);
    } catch {
      resizeObserver = null;
    }
  }
  env?.addEventListener?.('resize', handleWindowResize);
  env?.addEventListener?.('orientationchange', handleWindowResize);

  // Initial sizing and render
  measureCanvas();
  render();

  return {
    setColor(hex, { disableEraser = true } = {}) {
      const normalized = normalizeHexColor(hex);
      if (!normalized) return false;
      currentColor = normalized;
      if (disableEraser) {
        isEraser = false;
      }
      return true;
    },

    setWidth(normalizedWidth) {
      if (typeof normalizedWidth !== 'number' || !Number.isFinite(normalizedWidth)) return false;
      currentWidth = round4(clamp(normalizedWidth, HAT_LIMITS.minWidth, HAT_LIMITS.maxWidth));
      return true;
    },

    setEraser(enabled) {
      isEraser = Boolean(enabled);
    },

    setShowGuide(visible) {
      showGuide = Boolean(visible);
      render();
    },

    setLayerMeta({ author = layerAuthor, id = layerId } = {}) {
      layerAuthor = sanitizeOptionalToken(author, HAT_LIMITS.maxAuthorLength);
      layerId = sanitizeOptionalToken(id, HAT_LIMITS.maxLayerIdLength);
    },

    getToolState() {
      return {
        color: currentColor,
        width: currentWidth,
        eraser: isEraser,
        showGuide,
        layerAuthor,
        layerId,
      };
    },

    getSize() {
      return {
        width: logicalWidth,
        height: logicalHeight,
        dpr: currentDpr,
      };
    },

    undo() {
      if (destroyed || strokes.length === 0) return false;
      strokes.pop();
      render();
      emitChange('undo');
      return true;
    },

    clear() {
      if (destroyed) return;
      activeStroke = null;
      activePointerId = null;
      strokes = [];
      render();
      emitChange('clear');
    },

    getStrokes() {
      return cloneStrokes(strokes);
    },

    setStrokes(nextStrokes) {
      if (destroyed) return;
      activeStroke = null;
      activePointerId = null;
      strokes = cloneStrokes(sanitizeStrokes(nextStrokes));
      render();
      emitChange('set');
    },

    getBaseLayerStrokes() {
      return cloneStrokes(baseLayerStrokes);
    },

    setBaseLayerStrokes(nextBaseStrokes) {
      if (destroyed) return;
      baseLayerStrokes = cloneStrokes(sanitizeStrokes(nextBaseStrokes));
      render();
    },

    getCombinedStrokes() {
      return [...cloneStrokes(baseLayerStrokes), ...cloneStrokes(strokes)];
    },

    isEmpty() {
      return isEmptyDrawing(strokes);
    },

    isCombinedEmpty() {
      return isEmptyDrawing(baseLayerStrokes) && isEmptyDrawing(strokes);
    },

    canUndo() {
      return strokes.length > 0;
    },

    render,
    resize,

    async exportPngBlob(exportOptions = {}) {
      const scale = Number(exportOptions.scale) > 0 ? Number(exportOptions.scale) : 2;
      const exportWidth = Number(exportOptions.width) > 0
        ? Math.round(Number(exportOptions.width))
        : Math.round(HAT_CANVAS_BOX.width * scale);
      const exportHeight = Number(exportOptions.height) > 0
        ? Math.round(Number(exportOptions.height))
        : Math.round(HAT_CANVAS_BOX.height * scale);
      const includeBaseLayer = exportOptions.includeBaseLayer !== false;

      const exportCanvas = createLayerCanvas(exportWidth, exportHeight, ctx, {
        createOffscreenCanvas: exportOptions.createOffscreenCanvas || options.createOffscreenCanvas,
      });
      if (!exportCanvas || typeof exportCanvas.getContext !== 'function') {
        return null;
      }

      const exportCtx = exportCanvas.getContext('2d');
      if (!exportCtx) return null;

      // Guide is NEVER rendered into exported PNGs!
      renderStrokesToCanvas(exportCtx, strokes, exportWidth, exportHeight, {
        showGuide: false,
        baseLayerStrokes: includeBaseLayer ? baseLayerStrokes : [],
        dpr: 1,
        createOffscreenCanvas: exportOptions.createOffscreenCanvas || options.createOffscreenCanvas,
      });

      if (typeof exportCanvas.convertToBlob === 'function') {
        try {
          return await exportCanvas.convertToBlob({ type: 'image/png' });
        } catch {
          return null;
        }
      }

      if (typeof exportCanvas.toBlob === 'function') {
        return await new Promise((resolve) => {
          try {
            exportCanvas.toBlob((blob) => resolve(blob || null), 'image/png');
          } catch {
            resolve(null);
          }
        });
      }

      if (typeof exportCanvas.toDataURL === 'function') {
        try {
          return dataUrlToBlob(exportCanvas.toDataURL('image/png'), env);
        } catch {
          return null;
        }
      }

      return null;
    },

    destroy() {
      if (destroyed) return;
      destroyed = true;
      activePointerId = null;
      activeStroke = null;
      canvasEl.removeEventListener?.('pointerdown', handlePointerDown);
      canvasEl.removeEventListener?.('pointermove', handlePointerMove);
      canvasEl.removeEventListener?.('pointerup', handlePointerUp);
      canvasEl.removeEventListener?.('pointercancel', handlePointerCancel);
      env?.removeEventListener?.('resize', handleWindowResize);
      env?.removeEventListener?.('orientationchange', handleWindowResize);
      if (resizeObserver && typeof resizeObserver.disconnect === 'function') {
        resizeObserver.disconnect();
      }
      resizeObserver = null;
    },
  };
}

/**
 * Structured error thrown by hat storage operations so UI callers can preserve
 * the user's in-memory drawing draft and explain cleanly without crashing.
 */
export class HatStorageError extends Error {
  constructor(code, message, { reason = '', cause = null } = {}) {
    super(message);
    this.name = 'HatStorageError';
    this.code = code;
    this.reason = reason;
    this.cause = cause;
  }
}

export function mapHatStorageError(err, fallbackReason = 'io-error') {
  if (err instanceof HatStorageError) return err;
  const name = typeof err?.name === 'string' ? err.name : '';
  const msg = typeof err?.message === 'string' ? err.message : '';

  if (name === 'QuotaExceededError' || /quota/i.test(msg)) {
    return new HatStorageError(
      'storage-failed',
      '设备本地存储空间不足，当前画稿仍保留在画布中，请清理旧帽子后再试。',
      { reason: 'quota', cause: err },
    );
  }
  if (name === 'SecurityError' || name === 'InvalidStateError' || fallbackReason === 'unavailable') {
    return new HatStorageError(
      'storage-failed',
      '当前浏览器环境暂不支持本地存储（可能处于无痕模式），当前画稿仍保留在画布中，不会丢失。',
      { reason: 'unavailable', cause: err },
    );
  }
  return new HatStorageError(
    'storage-failed',
    '本地保存帽子失败，当前画稿仍保留在画布中，请稍后重试。',
    { reason: fallbackReason, cause: err },
  );
}

function normalizeRoleKey(role) {
  if (typeof role === 'number' && Number.isInteger(role) && role >= 0) {
    return role;
  }
  if (typeof role === 'string' && /^\d+$/.test(role.trim())) {
    const parsed = Number(role.trim());
    if (Number.isInteger(parsed) && parsed >= 0) return parsed;
  }
  throw new HatStorageError('invalid-role', '无效的角色编号，无法读取或保存帽子。', {
    reason: 'validation',
  });
}

function defaultGenerateHatId() {
  if (typeof globalThis.crypto !== 'undefined' && typeof globalThis.crypto.randomUUID === 'function') {
    return `hat_${globalThis.crypto.randomUUID()}`;
  }
  return `hat_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 10)}`;
}

function normalizeHatRecord(raw) {
  if (!raw || typeof raw !== 'object') return null;
  const role = normalizeRoleKey(raw.role);
  const id = sanitizeOptionalToken(String(raw.id || ''), 80);
  if (!id) return null;

  const strokes = sanitizeStrokes(raw.strokes);
  const baseLayerStrokes = Array.isArray(raw.baseLayerStrokes)
    ? sanitizeStrokes(raw.baseLayerStrokes)
    : [];

  const record = {
    id,
    role,
    name: sanitizeHatText(raw.name, HAT_LIMITS.maxNameLength) || HAT_LIMITS.defaultHatName,
    authorName:
      sanitizeHatText(raw.authorName, HAT_LIMITS.maxAuthorLength) ||
      DEFAULT_ROLE_AUTHORS[role] ||
      '家人',
    version: Number.isInteger(raw.version) && raw.version >= 1 ? raw.version : 1,
    parentId: typeof raw.parentId === 'string' && raw.parentId.trim()
      ? sanitizeOptionalToken(raw.parentId, 80) || null
      : null,
    strokes: cloneStrokes(strokes),
    createdAt: typeof raw.createdAt === 'string' && raw.createdAt ? raw.createdAt : new Date().toISOString(),
    updatedAt: typeof raw.updatedAt === 'string' && raw.updatedAt ? raw.updatedAt : new Date().toISOString(),
    sharedId: typeof raw.sharedId === 'string' && raw.sharedId.trim()
      ? sanitizeOptionalToken(raw.sharedId, 80) || null
      : null,
  };

  if (baseLayerStrokes.length > 0) {
    record.baseLayerStrokes = cloneStrokes(baseLayerStrokes);
  }

  return record;
}

function sortHatsNewestFirst(hats) {
  return hats.sort((a, b) => {
    if (a.updatedAt !== b.updatedAt) {
      return a.updatedAt < b.updatedAt ? 1 : -1;
    }
    if (a.createdAt !== b.createdAt) {
      return a.createdAt < b.createdAt ? 1 : -1;
    }
    return a.id < b.id ? 1 : -1;
  });
}

function prepareHatRecordForSave(role, draft, existingRecord, { now, idGenerator }) {
  if (!draft || typeof draft !== 'object') {
    throw new HatStorageError('invalid-draft', '帽子数据格式不正确。', { reason: 'validation' });
  }

  const cleanStrokes = sanitizeStrokes(draft.strokes);
  const cleanBase = Array.isArray(draft.baseLayerStrokes)
    ? sanitizeStrokes(draft.baseLayerStrokes)
    : existingRecord?.baseLayerStrokes
      ? sanitizeStrokes(existingRecord.baseLayerStrokes)
      : [];

  if (isEmptyDrawing(cleanStrokes) && isEmptyDrawing(cleanBase)) {
    throw new HatStorageError('empty-drawing', '先画一笔再保存吧，空白画布还不能当帽子哦。', {
      reason: 'validation',
    });
  }

  const timestamp = now();
  const requestedId = typeof draft.id === 'string' && draft.id.trim()
    ? sanitizeOptionalToken(draft.id, 80)
    : '';

  const name = draft.name !== undefined
    ? sanitizeHatText(draft.name, HAT_LIMITS.maxNameLength) || HAT_LIMITS.defaultHatName
    : existingRecord?.name || HAT_LIMITS.defaultHatName;

  const authorName = draft.authorName !== undefined
    ? sanitizeHatText(draft.authorName, HAT_LIMITS.maxAuthorLength) || DEFAULT_ROLE_AUTHORS[role] || '家人'
    : existingRecord?.authorName || DEFAULT_ROLE_AUTHORS[role] || '家人';

  const parentId = draft.parentId !== undefined
    ? (typeof draft.parentId === 'string' ? sanitizeOptionalToken(draft.parentId, 80) || null : null)
    : existingRecord?.parentId ?? null;

  const sharedId = draft.sharedId !== undefined
    ? (typeof draft.sharedId === 'string' ? sanitizeOptionalToken(draft.sharedId, 80) || null : null)
    : existingRecord?.sharedId ?? null;

  const record = {
    id: existingRecord ? existingRecord.id : (requestedId || idGenerator()),
    role,
    name,
    authorName,
    version: existingRecord ? existingRecord.version + 1 : Math.max(1, Number(draft.version) || 1),
    parentId,
    strokes: cloneStrokes(cleanStrokes),
    createdAt: existingRecord ? existingRecord.createdAt : timestamp,
    updatedAt: timestamp,
    sharedId,
  };

  if (cleanBase.length > 0) {
    record.baseLayerStrokes = cloneStrokes(cleanBase);
  }

  return record;
}

/**
 * In-memory role-isolated hat store matching the exact async API of `createHatStore`.
 * Supports shared `backing` (to test reload persistence) and `failOn` (to test storage errors).
 */
export function createMemoryHatStore({
  initialHats = [],
  initialEquipped = {},
  failOn = null,
  now = () => new Date().toISOString(),
  idGenerator = defaultGenerateHatId,
  backing = null,
} = {}) {
  const hatsMap = backing?.hats instanceof Map ? backing.hats : new Map();
  const equippedMap = backing?.equipped instanceof Map ? backing.equipped : new Map();
  let failConfig = failOn ? { ...failOn } : {};

  if (!backing) {
    for (const raw of initialHats) {
      const normalized = normalizeHatRecord(raw);
      if (normalized) {
        hatsMap.set(normalized.id, normalized);
      }
    }
    for (const [roleKey, hatId] of Object.entries(initialEquipped || {})) {
      const normalizedRole = normalizeRoleKey(roleKey);
      if (typeof hatId === 'string' && hatId) {
        equippedMap.set(normalizedRole, hatId);
      }
    }
  }

  function checkFailure(op) {
    const err = failConfig?.[op] || failConfig?.all;
    if (err) {
      throw mapHatStorageError(err instanceof Error ? err : new Error(String(err)));
    }
  }

  return {
    storageType: 'memory',

    setFailOn(nextFailOn) {
      failConfig = nextFailOn ? { ...nextFailOn } : {};
    },

    async listHats(role) {
      const r = normalizeRoleKey(role);
      checkFailure('list');
      const items = [];
      for (const rec of hatsMap.values()) {
        if (rec.role === r) {
          items.push(normalizeHatRecord(rec));
        }
      }
      return sortHatsNewestFirst(items);
    },

    async getHat(role, hatId) {
      const r = normalizeRoleKey(role);
      checkFailure('get');
      if (typeof hatId !== 'string' || !hatId) return null;
      const rec = hatsMap.get(hatId);
      if (!rec || rec.role !== r) return null;
      return normalizeHatRecord(rec);
    },

    async saveHat(role, draft) {
      const r = normalizeRoleKey(role);
      checkFailure('save');

      let existing = null;
      if (draft && typeof draft.id === 'string' && draft.id.trim()) {
        const candidate = hatsMap.get(draft.id.trim());
        if (candidate) {
          if (candidate.role !== r) {
            throw new HatStorageError('not-found', '找不到当前角色的这顶帽子。', {
              reason: 'role-mismatch',
            });
          }
          existing = candidate;
        }
      }

      const record = prepareHatRecordForSave(r, draft, existing, { now, idGenerator });
      hatsMap.set(record.id, normalizeHatRecord(record));
      if (draft.equip === true) {
        equippedMap.set(r, record.id);
      }
      return normalizeHatRecord(record);
    },

    async renameHat(role, hatId, newName) {
      const r = normalizeRoleKey(role);
      checkFailure('rename');
      const cleanedName = sanitizeHatText(newName, HAT_LIMITS.maxNameLength);
      if (!cleanedName) {
        throw new HatStorageError('invalid-name', '请给帽子起一个名字。', { reason: 'validation' });
      }
      const existing = hatsMap.get(hatId);
      if (!existing || existing.role !== r) {
        throw new HatStorageError('not-found', '找不到当前角色的这顶帽子。', {
          reason: 'not-found',
        });
      }
      const updated = {
        ...existing,
        name: cleanedName,
        updatedAt: now(),
      };
      hatsMap.set(hatId, normalizeHatRecord(updated));
      return normalizeHatRecord(updated);
    },

    async deleteHat(role, hatId) {
      const r = normalizeRoleKey(role);
      checkFailure('delete');
      const existing = hatsMap.get(hatId);
      if (!existing || existing.role !== r) {
        return { deleted: false, wasEquipped: false };
      }
      hatsMap.delete(hatId);
      let wasEquipped = false;
      if (equippedMap.get(r) === hatId) {
        equippedMap.delete(r);
        wasEquipped = true;
      }
      return { deleted: true, wasEquipped };
    },

    async equipHat(role, hatId) {
      const r = normalizeRoleKey(role);
      checkFailure('equip');
      if (hatId === null || hatId === '') {
        equippedMap.delete(r);
        return null;
      }
      const existing = hatsMap.get(hatId);
      if (!existing || existing.role !== r) {
        throw new HatStorageError('not-found', '找不到当前角色的这顶帽子，无法佩戴。', {
          reason: 'not-found',
        });
      }
      equippedMap.set(r, existing.id);
      return normalizeHatRecord(existing);
    },

    async unequipHat(role) {
      const r = normalizeRoleKey(role);
      checkFailure('equip');
      equippedMap.delete(r);
    },

    async getEquippedHatId(role) {
      const r = normalizeRoleKey(role);
      checkFailure('get');
      const id = equippedMap.get(r);
      if (!id) return null;
      const existing = hatsMap.get(id);
      if (!existing || existing.role !== r) return null;
      return id;
    },

    async getEquippedHat(role) {
      const r = normalizeRoleKey(role);
      checkFailure('get');
      const id = equippedMap.get(r);
      if (!id) return null;
      const existing = hatsMap.get(id);
      if (!existing || existing.role !== r) return null;
      return normalizeHatRecord(existing);
    },

    close() {
      // Nothing to release for in-memory store.
    },
  };
}

function requestToPromise(req) {
  return new Promise((resolve, reject) => {
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(mapHatStorageError(req.error));
  });
}

function transactionDone(tx) {
  return new Promise((resolve, reject) => {
    tx.oncomplete = () => resolve();
    tx.onerror = () => reject(mapHatStorageError(tx.error));
    tx.onabort = () => reject(mapHatStorageError(tx.error || new Error('IndexedDB transaction aborted')));
  });
}

/**
 * Role-isolated IndexedDB Hat Storage (`hats` + `equipped` object stores).
 * Gracefully reports `{ code: 'storage-failed', message }` on QuotaExceededError,
 * SecurityError, private browsing, or missing IndexedDB so callers keep drafts intact.
 */
export function createHatStore({
  dbName = DEFAULT_HAT_DB_NAME,
  env = globalThis,
  now = () => new Date().toISOString(),
  idGenerator = defaultGenerateHatId,
} = {}) {
  let dbPromise = null;
  let openDbInstance = null;

  function getIndexedDBFactory() {
    try {
      const factory = env?.indexedDB;
      if (!factory || typeof factory.open !== 'function') {
        throw mapHatStorageError(new Error('IndexedDB unavailable'), 'unavailable');
      }
      return factory;
    } catch (err) {
      throw mapHatStorageError(err, 'unavailable');
    }
  }

  function openDb() {
    if (dbPromise) return dbPromise;

    dbPromise = new Promise((resolve, reject) => {
      let factory;
      try {
        factory = getIndexedDBFactory();
      } catch (err) {
        dbPromise = null;
        reject(err);
        return;
      }

      let req;
      try {
        req = factory.open(dbName, HAT_DB_VERSION);
      } catch (err) {
        dbPromise = null;
        reject(mapHatStorageError(err, 'unavailable'));
        return;
      }

      req.onupgradeneeded = () => {
        const db = req.result;
        if (!db.objectStoreNames.contains(STORE_HATS)) {
          const hatStore = db.createObjectStore(STORE_HATS, { keyPath: 'id' });
          hatStore.createIndex('by_role', 'role', { unique: false });
        }
        if (!db.objectStoreNames.contains(STORE_EQUIPPED)) {
          db.createObjectStore(STORE_EQUIPPED, { keyPath: 'role' });
        }
      };

      req.onsuccess = () => {
        const db = req.result;
        openDbInstance = db;
        db.onversionchange = () => {
          try {
            db.close?.();
          } catch {
            // Ignore close error on version change.
          }
          openDbInstance = null;
          dbPromise = null;
        };
        resolve(db);
      };

      req.onerror = () => {
        dbPromise = null;
        reject(mapHatStorageError(req.error, 'unavailable'));
      };

      req.onblocked = () => {
        dbPromise = null;
        reject(mapHatStorageError(new Error('IndexedDB open blocked'), 'io-error'));
      };
    });

    return dbPromise;
  }

  async function withTransaction(storeNames, mode, fn) {
    const db = await openDb();
    let tx;
    try {
      tx = db.transaction(storeNames, mode);
    } catch (err) {
      throw mapHatStorageError(err);
    }
    const donePromise = transactionDone(tx);
    try {
      const value = await fn(tx);
      await donePromise;
      return value;
    } catch (err) {
      try {
        tx.abort?.();
      } catch {
        // Ignore abort errors if transaction already finished.
      }
      // Prevent unhandled rejection from donePromise when fn aborts or rejects early.
      donePromise.catch(() => {});
      if (err instanceof HatStorageError) throw err;
      throw mapHatStorageError(err);
    }
  }

  return {
    storageType: 'indexeddb',
    dbName,

    async listHats(role) {
      const r = normalizeRoleKey(role);
      return withTransaction([STORE_HATS], 'readonly', async (tx) => {
        const store = tx.objectStore(STORE_HATS);
        let rawItems;
        if (typeof store.index === 'function') {
          const idx = store.index('by_role');
          rawItems = await requestToPromise(idx.getAll(r));
        } else {
          rawItems = await requestToPromise(store.getAll());
        }
        const items = [];
        for (const raw of rawItems || []) {
          if (raw && raw.role === r) {
            const normalized = normalizeHatRecord(raw);
            if (normalized) items.push(normalized);
          }
        }
        return sortHatsNewestFirst(items);
      });
    },

    async getHat(role, hatId) {
      const r = normalizeRoleKey(role);
      if (typeof hatId !== 'string' || !hatId) return null;
      return withTransaction([STORE_HATS], 'readonly', async (tx) => {
        const store = tx.objectStore(STORE_HATS);
        const raw = await requestToPromise(store.get(hatId));
        if (!raw || raw.role !== r) return null;
        return normalizeHatRecord(raw);
      });
    },

    async saveHat(role, draft) {
      const r = normalizeRoleKey(role);
      return withTransaction([STORE_HATS, STORE_EQUIPPED], 'readwrite', async (tx) => {
        const hatStore = tx.objectStore(STORE_HATS);
        let existing = null;

        if (draft && typeof draft.id === 'string' && draft.id.trim()) {
          const candidate = await requestToPromise(hatStore.get(draft.id.trim()));
          if (candidate) {
            if (candidate.role !== r) {
              throw new HatStorageError('not-found', '找不到当前角色的这顶帽子。', {
                reason: 'role-mismatch',
              });
            }
            existing = normalizeHatRecord(candidate);
          }
        }

        const record = prepareHatRecordForSave(r, draft, existing, { now, idGenerator });
        const putHatReq = requestToPromise(hatStore.put(record));

        if (draft.equip === true) {
          const eqStore = tx.objectStore(STORE_EQUIPPED);
          const putEqReq = requestToPromise(
            eqStore.put({ role: r, hatId: record.id, updatedAt: record.updatedAt }),
          );
          await Promise.all([putHatReq, putEqReq]);
        } else {
          await putHatReq;
        }

        return normalizeHatRecord(record);
      });
    },

    async renameHat(role, hatId, newName) {
      const r = normalizeRoleKey(role);
      const cleanedName = sanitizeHatText(newName, HAT_LIMITS.maxNameLength);
      if (!cleanedName) {
        throw new HatStorageError('invalid-name', '请给帽子起一个名字。', { reason: 'validation' });
      }
      return withTransaction([STORE_HATS], 'readwrite', async (tx) => {
        const hatStore = tx.objectStore(STORE_HATS);
        const existing = await requestToPromise(hatStore.get(hatId));
        if (!existing || existing.role !== r) {
          throw new HatStorageError('not-found', '找不到当前角色的这顶帽子。', {
            reason: 'not-found',
          });
        }
        const updated = {
          ...normalizeHatRecord(existing),
          name: cleanedName,
          updatedAt: now(),
        };
        await requestToPromise(hatStore.put(updated));
        return normalizeHatRecord(updated);
      });
    },

    async deleteHat(role, hatId) {
      const r = normalizeRoleKey(role);
      return withTransaction([STORE_HATS, STORE_EQUIPPED], 'readwrite', async (tx) => {
        const hatStore = tx.objectStore(STORE_HATS);
        const eqStore = tx.objectStore(STORE_EQUIPPED);

        const [existing, eq] = await Promise.all([
          requestToPromise(hatStore.get(hatId)),
          requestToPromise(eqStore.get(r)),
        ]);
        if (!existing || existing.role !== r) {
          return { deleted: false, wasEquipped: false };
        }

        const wasEquipped = Boolean(eq && eq.hatId === hatId);
        const ops = [requestToPromise(hatStore.delete(hatId))];
        if (wasEquipped) {
          ops.push(requestToPromise(eqStore.delete(r)));
        }
        await Promise.all(ops);

        return { deleted: true, wasEquipped };
      });
    },

    async equipHat(role, hatId) {
      const r = normalizeRoleKey(role);
      return withTransaction([STORE_HATS, STORE_EQUIPPED], 'readwrite', async (tx) => {
        const hatStore = tx.objectStore(STORE_HATS);
        const eqStore = tx.objectStore(STORE_EQUIPPED);

        if (hatId === null || hatId === '') {
          await requestToPromise(eqStore.delete(r));
          return null;
        }

        const existing = await requestToPromise(hatStore.get(hatId));
        if (!existing || existing.role !== r) {
          throw new HatStorageError('not-found', '找不到当前角色的这顶帽子，无法佩戴。', {
            reason: 'not-found',
          });
        }

        await requestToPromise(eqStore.put({ role: r, hatId: existing.id, updatedAt: now() }));
        return normalizeHatRecord(existing);
      });
    },

    async unequipHat(role) {
      const r = normalizeRoleKey(role);
      await withTransaction([STORE_EQUIPPED], 'readwrite', async (tx) => {
        const eqStore = tx.objectStore(STORE_EQUIPPED);
        await requestToPromise(eqStore.delete(r));
      });
    },

    async getEquippedHatId(role) {
      const hat = await this.getEquippedHat(role);
      return hat ? hat.id : null;
    },

    async getEquippedHat(role) {
      const r = normalizeRoleKey(role);
      return withTransaction([STORE_HATS, STORE_EQUIPPED], 'readonly', async (tx) => {
        const eqStore = tx.objectStore(STORE_EQUIPPED);
        const eq = await requestToPromise(eqStore.get(r));
        if (!eq || !eq.hatId) return null;

        const hatStore = tx.objectStore(STORE_HATS);
        const hat = await requestToPromise(hatStore.get(eq.hatId));
        if (!hat || hat.role !== r) return null;
        return normalizeHatRecord(hat);
      });
    },

    close() {
      if (openDbInstance) {
        try {
          openDbInstance.close?.();
        } catch {
          // Ignore close errors.
        }
        openDbInstance = null;
      }
      dbPromise = null;
    },
  };
}
