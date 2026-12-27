import test from 'node:test';
import assert from 'node:assert/strict';

import {
  BUN_EYE_BOUNDS,
  BUN_SVG_VIEWBOX,
  DEFAULT_ROLE_AUTHORS,
  HAT_CANVAS_BOX,
  HAT_COLORS,
  HAT_LIMITS,
  HAT_WIDTHS,
  HatStorageError,
  SVG_NS,
  buildStrokePathData,
  clientPointToNormalized,
  createHatCanvas,
  createHatPreviewSvgElement,
  createHatStore,
  createMemoryHatStore,
  isEmptyDrawing,
  mountHatOverlayOnBun,
  normalizedPointToSvg,
  renderHatOverlayIntoGroup,
  renderStrokesToCanvas,
  sanitizeHatText,
  sanitizeStrokes,
} from './hat_studio.js';

// ---------------------------------------------------------------------------
// Test Doubles: Strict SVG DOM (forbids innerHTML), Mock Canvas 2D, Fake IDB
// ---------------------------------------------------------------------------

function createMockSvgDocument() {
  const createdElements = [];

  class MockSvgElement {
    constructor(namespaceURI, tagName, ownerDocument) {
      this.namespaceURI = namespaceURI;
      this.tagName = tagName;
      this.ownerDocument = ownerDocument;
      this.attributes = new Map();
      this.children = [];
      this.parentNode = null;
    }

    get firstChild() {
      return this.children[0] || null;
    }

    get innerHTML() {
      return '';
    }

    set innerHTML(_val) {
      throw new Error('SECURITY VIOLATION: innerHTML must never be used on SVG elements');
    }

    setAttribute(name, value) {
      this.attributes.set(name, String(value));
    }

    getAttribute(name) {
      return this.attributes.has(name) ? this.attributes.get(name) : null;
    }

    appendChild(child) {
      if (child.parentNode) {
        child.parentNode.removeChild(child);
      }
      child.parentNode = this;
      this.children.push(child);
      return child;
    }

    insertBefore(child, refNode) {
      if (!refNode) return this.appendChild(child);
      const idx = this.children.indexOf(refNode);
      if (idx === -1) return this.appendChild(child);
      if (child.parentNode) {
        child.parentNode.removeChild(child);
      }
      child.parentNode = this;
      this.children.splice(idx, 0, child);
      return child;
    }

    removeChild(child) {
      const idx = this.children.indexOf(child);
      if (idx !== -1) {
        this.children.splice(idx, 1);
        child.parentNode = null;
      }
      return child;
    }

    querySelector(selector) {
      if (!selector.startsWith('#')) return null;
      const targetId = selector.slice(1);
      const stack = [...this.children];
      while (stack.length > 0) {
        const node = stack.shift();
        if (node.getAttribute('id') === targetId) return node;
        stack.push(...node.children);
      }
      return null;
    }

    findAllByTag(tagName) {
      const matches = [];
      const walk = (node) => {
        for (const child of node.children) {
          if (child.tagName === tagName) matches.push(child);
          walk(child);
        }
      };
      walk(this);
      return matches;
    }
  }

  const doc = {
    createdElements,
    createElementNS(ns, tagName) {
      const el = new MockSvgElement(ns, tagName, doc);
      createdElements.push(el);
      return el;
    },
  };

  return doc;
}

function createMockCanvas({
  rect = { left: 10, top: 20, width: 228, height: 118 },
  supportToBlob = true,
} = {}) {
  const ops = [];
  const listeners = new Map();
  const capturedPointers = new Set();
  let currentRect = { ...rect };

  const ctx = {
    canvas: null,
    fillStyle: '',
    strokeStyle: '',
    lineWidth: 1,
    lineCap: 'butt',
    lineJoin: 'miter',
    globalCompositeOperation: 'source-over',
    ops,
    save() { ops.push({ op: 'save' }); },
    restore() { ops.push({ op: 'restore' }); },
    setTransform(...args) { ops.push({ op: 'setTransform', args }); },
    scale(...args) { ops.push({ op: 'scale', args }); },
    clearRect(...args) { ops.push({ op: 'clearRect', args }); },
    beginPath() { ops.push({ op: 'beginPath' }); },
    closePath() { ops.push({ op: 'closePath' }); },
    rect(...args) { ops.push({ op: 'rect', args }); },
    clip() { ops.push({ op: 'clip' }); },
    moveTo(x, y) { ops.push({ op: 'moveTo', x, y }); },
    lineTo(x, y) { ops.push({ op: 'lineTo', x, y }); },
    quadraticCurveTo(...args) { ops.push({ op: 'quadraticCurveTo', args }); },
    bezierCurveTo(...args) { ops.push({ op: 'bezierCurveTo', args }); },
    setLineDash(dash) { ops.push({ op: 'setLineDash', dash: [...dash] }); },
    fill() { ops.push({ op: 'fill', fillStyle: this.fillStyle, gco: this.globalCompositeOperation }); },
    stroke() {
      ops.push({
        op: 'stroke',
        strokeStyle: this.strokeStyle,
        lineWidth: this.lineWidth,
        lineCap: this.lineCap,
        gco: this.globalCompositeOperation,
      });
    },
    drawImage(img, ...args) { ops.push({ op: 'drawImage', img, args, gco: this.globalCompositeOperation }); },
  };

  const canvas = {
    width: currentRect.width,
    height: currentRect.height,
    clientWidth: currentRect.width,
    clientHeight: currentRect.height,
    style: {},
    ctx,
    listeners,
    capturedPointers,
    getContext(kind) {
      return kind === '2d' ? ctx : null;
    },
    getBoundingClientRect() {
      return { ...currentRect };
    },
    setRect(nextRect) {
      currentRect = { ...currentRect, ...nextRect };
      this.clientWidth = currentRect.width;
      this.clientHeight = currentRect.height;
    },
    setPointerCapture(id) {
      capturedPointers.add(id);
    },
    releasePointerCapture(id) {
      capturedPointers.delete(id);
    },
    addEventListener(type, fn) {
      if (!listeners.has(type)) listeners.set(type, new Set());
      listeners.get(type).add(fn);
    },
    removeEventListener(type, fn) {
      listeners.get(type)?.delete(fn);
    },
    dispatchPointer(type, eventInit = {}) {
      const event = {
        pointerId: 1,
        pointerType: 'touch',
        button: 0,
        clientX: 0,
        clientY: 0,
        defaultPrevented: false,
        preventDefault() {
          this.defaultPrevented = true;
        },
        ...eventInit,
      };
      for (const fn of [...(listeners.get(type) || [])]) {
        fn(event);
      }
      return event;
    },
  };

  if (supportToBlob) {
    canvas.toBlob = (cb, mime = 'image/png') => {
      cb(new Blob([new Uint8Array([137, 80, 78, 71])], { type: mime }));
    };
  }

  ctx.canvas = canvas;
  return canvas;
}

function createFakeIndexedDB({ databases = new Map(), failOpenError = null, failPutError = null } = {}) {
  let activeFailOpen = failOpenError;
  let activeFailPut = failPutError;

  function schedule(fn) {
    queueMicrotask(fn);
  }

  function makeReq(executor) {
    const req = { result: undefined, error: null, onsuccess: null, onerror: null };
    schedule(() => {
      try {
        req.result = executor();
        req.onsuccess?.({ target: req });
      } catch (err) {
        req.error = err;
        req.onerror?.({ target: req });
      }
    });
    return req;
  }

  function cloneValue(val) {
    return val === undefined ? undefined : structuredClone(val);
  }

  const factory = {
    setFailOpen(err) {
      activeFailOpen = err;
    },
    setFailPut(err) {
      activeFailPut = err;
    },
    open(name, version = 1) {
      const req = {
        result: null,
        error: null,
        onupgradeneeded: null,
        onsuccess: null,
        onerror: null,
        onblocked: null,
      };

      schedule(() => {
        if (activeFailOpen) {
          req.error = activeFailOpen;
          req.onerror?.({ target: req });
          return;
        }

        let dbState = databases.get(name);
        let needsUpgrade = false;
        if (!dbState) {
          dbState = { name, version: 0, stores: new Map() };
          databases.set(name, dbState);
          needsUpgrade = true;
        } else if (version > dbState.version) {
          needsUpgrade = true;
        }

        const db = {
          name,
          version,
          closed: false,
          onversionchange: null,
          objectStoreNames: {
            contains(storeName) {
              return dbState.stores.has(storeName);
            },
          },
          createObjectStore(storeName, opts = {}) {
            const storeState = {
              name: storeName,
              keyPath: opts.keyPath,
              data: new Map(),
              indexes: new Map(),
            };
            dbState.stores.set(storeName, storeState);
            return {
              createIndex(indexName, keyPath) {
                storeState.indexes.set(indexName, { keyPath });
              },
            };
          },
          transaction(storeNames, mode = 'readonly') {
            const names = Array.isArray(storeNames) ? storeNames : [storeNames];
            // Snapshot for rollback on abort!
            const snapshots = new Map();
            for (const sName of names) {
              const s = dbState.stores.get(sName);
              snapshots.set(sName, new Map([...s.data.entries()].map(([k, v]) => [k, cloneValue(v)])));
            }

            let pending = 0;
            let settled = false;
            let aborted = false;

            const tx = {
              mode,
              error: null,
              oncomplete: null,
              onerror: null,
              onabort: null,
              abort() {
                if (settled) return;
                aborted = true;
                settled = true;
                for (const [sName, snap] of snapshots.entries()) {
                  dbState.stores.get(sName).data = snap;
                }
                schedule(() => tx.onabort?.({ target: tx }));
              },
              objectStore(storeName) {
                const s = dbState.stores.get(storeName);
                if (!s) throw new Error(`Missing object store: ${storeName}`);

                function track(fn) {
                  pending += 1;
                  const r = { result: undefined, error: null, onsuccess: null, onerror: null };
                  schedule(() => {
                    if (aborted) return;
                    try {
                      r.result = fn();
                      r.onsuccess?.({ target: r });
                    } catch (err) {
                      r.error = err;
                      tx.error = err;
                      r.onerror?.({ target: r });
                      if (!settled) {
                        aborted = true;
                        settled = true;
                        for (const [sName, snap] of snapshots.entries()) {
                          dbState.stores.get(sName).data = snap;
                        }
                        tx.onerror?.({ target: tx });
                      }
                      return;
                    }
                    pending -= 1;
                    if (pending === 0 && !settled) {
                      schedule(() => {
                        if (pending === 0 && !settled && !aborted) {
                          settled = true;
                          tx.oncomplete?.({ target: tx });
                        }
                      });
                    }
                  });
                  return r;
                }

                return {
                  get(key) {
                    return track(() => cloneValue(s.data.get(key)));
                  },
                  getAll() {
                    return track(() => [...s.data.values()].map(cloneValue));
                  },
                  put(val) {
                    return track(() => {
                      if (activeFailPut) throw activeFailPut;
                      const key = val[s.keyPath];
                      s.data.set(key, cloneValue(val));
                      return key;
                    });
                  },
                  delete(key) {
                    return track(() => {
                      s.data.delete(key);
                    });
                  },
                  index(indexName) {
                    const idxDef = s.indexes.get(indexName);
                    if (!idxDef) throw new Error(`Missing index: ${indexName}`);
                    return {
                      getAll(queryKey) {
                        return track(() => {
                          const out = [];
                          for (const item of s.data.values()) {
                            if (queryKey === undefined || item[idxDef.keyPath] === queryKey) {
                              out.push(cloneValue(item));
                            }
                          }
                          return out;
                        });
                      },
                    };
                  },
                };
              },
            };

            return tx;
          },
          close() {
            this.closed = true;
          },
        };

        req.result = db;
        if (needsUpgrade) {
          dbState.version = version;
          req.onupgradeneeded?.({ target: req });
        }
        req.onsuccess?.({ target: req });
      });

      return req;
    },
  };

  return { indexedDB: factory, databases };
}

// ---------------------------------------------------------------------------
// 1. Normalized Stroke Model, Sanitization & Empty Drawing Detection
// ---------------------------------------------------------------------------

test('sanitizeStrokes clamps coords, normalizes hex, caps counts, and rejects SVG/HTML/script payloads', () => {
  // Raw SVG/HTML/script strings instead of arrays must return []
  assert.deepEqual(sanitizeStrokes('<svg onload="alert(1)"></svg>'), []);
  assert.deepEqual(sanitizeStrokes('<script>alert(1)</script>'), []);
  assert.deepEqual(sanitizeStrokes(null), []);
  assert.deepEqual(sanitizeStrokes({ color: '#e85d4a', points: [[0.5, 0.5]] }), []);

  // Malicious strokes rejected; valid strokes normalized & clamped
  const mixed = [
    '<svg><script>evil()</script></svg>',
    { color: '<script>alert(1)</script>', width: 0.04, points: [[0.2, 0.2], [0.4, 0.4]] },
    { color: 'javascript:alert(1)', width: 0.04, points: [[0.2, 0.2]] },
    { color: '#e85d4a" onload="alert(1)', width: 0.04, points: [[0.2, 0.2]] },
    { color: 'url(#evil)', width: 0.04, points: [[0.2, 0.2]] },
    { color: '#e85d4a', width: '0.04; background:url(x)', points: [[0.2, 0.2]] },
    { color: '#e85d4a', width: 0.04, eraser: 'true', points: [[0.2, 0.2]] },
    {
      color: '#F0a',
      width: 99,
      eraser: false,
      points: [
        [-0.4, 1.7],
        [0.5, 0.25],
        ['<img src=x onerror=alert(1)>', 0.3],
        [Number.NaN, 0.5],
        [Number.POSITIVE_INFINITY, 0.1],
      ],
      layerAuthor: '<script>alert(1)</script>',
      layerId: 'layer-base-1',
      svg: '<svg onload=alert(1)>',
      innerHTML: '<img src=x>',
    },
    {
      color: '',
      width: 0.001,
      eraser: true,
      points: [[0.3, 0.4]],
      layerAuthor: '王奶奶',
    },
  ];

  const clean = sanitizeStrokes(mixed);
  assert.equal(clean.length, 2);

  assert.deepEqual(clean[0], {
    color: '#ff00aa',
    width: HAT_LIMITS.maxWidth,
    eraser: false,
    points: [
      [0, 1],
      [0.5, 0.25],
    ],
    layerId: 'layer-base-1',
  });
  // Dangerous extra keys and script layerAuthor must not survive
  assert.equal('svg' in clean[0], false);
  assert.equal('innerHTML' in clean[0], false);
  assert.equal('layerAuthor' in clean[0], false);

  assert.deepEqual(clean[1], {
    color: '',
    width: HAT_LIMITS.minWidth,
    eraser: true,
    points: [[0.3, 0.4]],
    layerAuthor: '王奶奶',
  });

  // Cap stroke count & points per stroke cleanly while preserving endpoints
  const hugePoints = Array.from({ length: 1200 }, (_, i) => [i / 1199, 0.5]);
  const hugeStrokes = Array.from({ length: 260 }, () => ({
    color: '#4d8fd6',
    width: 0.036,
    eraser: false,
    points: [[0.1, 0.2], [0.9, 0.8]],
  }));
  assert.equal(sanitizeStrokes(hugeStrokes).length, HAT_LIMITS.maxStrokes);

  const downsampled = sanitizeStrokes([{ color: '#4d8fd6', width: 0.036, points: hugePoints }]);
  assert.equal(downsampled.length, 1);
  assert.equal(downsampled[0].points.length, HAT_LIMITS.maxPointsPerStroke);
  assert.deepEqual(downsampled[0].points[0], [0, 0.5]);
  assert.deepEqual(downsampled[0].points[downsampled[0].points.length - 1], [1, 0.5]);
});

test('sanitizeHatText strips script/style tags and dangerous characters', () => {
  assert.equal(sanitizeHatText('<script>alert(1)</script>'), '');
  assert.equal(sanitizeHatText('<b>小满的</b>歪帽子<img src=x onerror=1>'), '小满的歪帽子');
  assert.equal(sanitizeHatText('javascript:alert(1) 星星帽'), 'alert(1) 星星帽');
  assert.equal(sanitizeHatText('  红丝带帽  '), '红丝带帽');
});

test('isEmptyDrawing distinguishes empty, invalid, eraser-only, and real strokes', () => {
  assert.equal(isEmptyDrawing([]), true);
  assert.equal(isEmptyDrawing(null), true);
  assert.equal(isEmptyDrawing('<svg></svg>'), true);
  assert.equal(
    isEmptyDrawing([{ color: '', width: 0.04, eraser: true, points: [[0.2, 0.3], [0.6, 0.6]] }]),
    true,
  );
  assert.equal(
    isEmptyDrawing([{ color: '<script>x</script>', width: 0.04, points: [[0.5, 0.5]] }]),
    true,
  );
  // Single tap dot counts as non-empty ("一笔就能试戴")
  assert.equal(
    isEmptyDrawing([{ color: '#e85d4a', width: 0.036, eraser: false, points: [[0.5, 0.5]] }]),
    false,
  );
  // Real stroke + eraser still counts as non-empty drawing
  assert.equal(
    isEmptyDrawing([
      { color: '#4d8fd6', width: 0.036, eraser: false, points: [[0.2, 0.7], [0.8, 0.7]] },
      { color: '', width: 0.05, eraser: true, points: [[0.5, 0.7]] },
    ]),
    false,
  );
});

// ---------------------------------------------------------------------------
// 2. HAT_CANVAS_BOX Geometry & Safe Zone Guarantees
// ---------------------------------------------------------------------------

test('HAT_CANVAS_BOX sits symmetrically on head and never overlaps eyes (y=154) or buttons', () => {
  assert.deepEqual(HAT_CANVAS_BOX, { x: 46, y: 0, width: 228, height: 118 });

  // Inside bun SVG viewBox="0 0 320 300"
  assert.ok(HAT_CANVAS_BOX.x >= 0);
  assert.ok(HAT_CANVAS_BOX.y >= 0);
  assert.ok(HAT_CANVAS_BOX.x + HAT_CANVAS_BOX.width <= BUN_SVG_VIEWBOX.width);
  assert.ok(HAT_CANVAS_BOX.y + HAT_CANVAS_BOX.height <= BUN_SVG_VIEWBOX.height);

  // Horizontally centered on bun's head center x=160
  assert.equal(HAT_CANVAS_BOX.x + HAT_CANVAS_BOX.width / 2, 160);

  // Even the thickest possible sanitized stroke drawn right at ny=1.0 stays strictly above eyes!
  const maxStrokeSvgWidth = HAT_LIMITS.maxWidth * HAT_CANVAS_BOX.width;
  const maxBottomY = HAT_CANVAS_BOX.y + HAT_CANVAS_BOX.height + maxStrokeSvgWidth / 2;
  assert.ok(
    maxBottomY < BUN_EYE_BOUNDS.top,
    `Expected max bottom Y (${maxBottomY}) to stay above eye top (${BUN_EYE_BOUNDS.top})`,
  );
  assert.ok(
    maxBottomY < BUN_EYE_BOUNDS.centerY,
    `Expected max bottom Y (${maxBottomY}) to stay well above eye center (${BUN_EYE_BOUNDS.centerY})`,
  );

  // Palette and widths are valid and bounded
  assert.equal(HAT_COLORS.length, 8);
  for (const c of HAT_COLORS) {
    assert.match(c.hex, /^#[0-9a-f]{6}$/);
  }
  assert.equal(HAT_WIDTHS.length, 3);
  assert.ok(HAT_WIDTHS[0].value < HAT_WIDTHS[1].value && HAT_WIDTHS[1].value < HAT_WIDTHS[2].value);
  for (const w of HAT_WIDTHS) {
    assert.ok(w.value >= HAT_LIMITS.minWidth && w.value <= HAT_LIMITS.maxWidth);
  }
});

// ---------------------------------------------------------------------------
// 3. Safe DOM SVG Overlay Renderer & Multi-Layer B2 Co-Creation
// ---------------------------------------------------------------------------

test('renderHatOverlayIntoGroup uses createElementNS (zero innerHTML), maps exact coords, and isolates B2 layers & erasers', () => {
  const doc = createMockSvgDocument();
  const bunSvg = doc.createElementNS(SVG_NS, 'svg');
  const bodyGroup = doc.createElementNS(SVG_NS, 'g');
  bodyGroup.setAttribute('id', 'body');
  bodyGroup.setAttribute('stroke', '#995928');
  bunSvg.appendChild(bodyGroup);

  const xiaomanBase = [
    {
      color: '#4d8fd6',
      width: 0.04,
      eraser: false,
      points: [
        [0, 0.5],
        [0.5, 0],
        [1, 0.5],
      ],
      layerAuthor: '小满',
    },
  ];
  const grandmaRibbon = [
    {
      color: '#e85d4a',
      width: 0.03,
      eraser: false,
      points: [
        [0.2, 0.7],
        [0.8, 0.7],
      ],
      layerAuthor: '王奶奶',
    },
    {
      color: '',
      width: 0.04,
      eraser: true,
      points: [[0.5, 0.7]],
      layerAuthor: '王奶奶',
    },
    {
      color: '#f4b938',
      width: 0.025,
      eraser: false,
      points: [[0.5, 0.65]],
      layerAuthor: '王奶奶',
    },
  ];

  const mountResult = mountHatOverlayOnBun(bunSvg, grandmaRibbon, {
    doc,
    baseLayerStrokes: xiaomanBase,
    idPrefix: 'test-hat',
  });

  assert.ok(mountResult);
  assert.equal(mountResult.renderedStrokes, 3);
  assert.equal(mountResult.layerCount, 2);
  assert.equal(mountResult.isEmpty, false);
  assert.equal(mountResult.hasEraser, true);

  // Mounted directly inside #body
  assert.equal(mountResult.groupEl.parentNode, bodyGroup);
  assert.equal(mountResult.groupEl.getAttribute('id'), 'bun-hat-overlay');
  // Overrides #body brown stroke inheritance
  assert.equal(mountResult.groupEl.getAttribute('stroke'), 'none');
  assert.equal(mountResult.groupEl.getAttribute('fill'), 'none');

  // Every created element used SVG_NS
  for (const el of doc.createdElements) {
    assert.equal(el.namespaceURI, SVG_NS);
  }

  // Inspect layer ordering inside overlay group: <defs>, base layer (小满), active layer (王奶奶)
  const overlayChildren = mountResult.groupEl.children;
  const layerGroups = overlayChildren.filter((el) => el.tagName === 'g');
  assert.equal(layerGroups.length, 2);
  assert.equal(layerGroups[0].getAttribute('data-hat-layer'), 'base');
  assert.equal(layerGroups[0].getAttribute('data-layer-author'), '小满');
  assert.equal(layerGroups[1].getAttribute('data-layer-author'), '王奶奶');

  // Xiaoman's base layer is NOT masked by Grandma's eraser!
  const baseDirectPaths = layerGroups[0].children.filter((el) => el.tagName === 'path');
  assert.equal(baseDirectPaths.length, 1);
  assert.equal(baseDirectPaths[0].getAttribute('stroke'), '#4d8fd6');
  assert.equal(baseDirectPaths[0].getAttribute('stroke-linecap'), 'round');
  assert.equal(baseDirectPaths[0].getAttribute('stroke-linejoin'), 'round');
  // Verify exact mapped SVG coordinates for [0, 0.5] -> (46, 59), [0.5, 0] -> (160, 0), [1, 0.5] -> (274, 59)
  const expectedD = buildStrokePathData(xiaomanBase[0].points, HAT_CANVAS_BOX);
  assert.equal(expectedD, 'M46 59Q160 0 217 29.5L274 59');
  assert.equal(baseDirectPaths[0].getAttribute('d'), expectedD);

  // Grandma's layer has 1 masked group (for red ribbon before eraser) + 1 unmasked yellow dot after eraser!
  const grandmaChildren = layerGroups[1].children;
  assert.equal(grandmaChildren.length, 2);
  assert.equal(grandmaChildren[0].tagName, 'g');
  assert.match(grandmaChildren[0].getAttribute('mask') || '', /^url\(#test-hat-m-1-0\)$/);
  assert.equal(grandmaChildren[0].children[0].getAttribute('stroke'), '#e85d4a');

  assert.equal(grandmaChildren[1].tagName, 'path');
  assert.equal(grandmaChildren[1].getAttribute('stroke'), '#f4b938');
  assert.equal(grandmaChildren[1].getAttribute('mask'), null);

  // Verify mask uses userSpaceOnUse and white background rect with stroke="none"
  const defs = overlayChildren.find((el) => el.tagName === 'defs');
  assert.ok(defs);
  const masks = defs.findAllByTag('mask');
  assert.equal(masks.length, 1);
  assert.equal(masks[0].getAttribute('maskUnits'), 'userSpaceOnUse');
  const rect = masks[0].children[0];
  assert.equal(rect.tagName, 'rect');
  assert.equal(rect.getAttribute('fill'), 'white');
  assert.equal(rect.getAttribute('stroke'), 'none');
  const eraserMaskPath = masks[0].children[1];
  assert.equal(eraserMaskPath.tagName, 'path');
  assert.equal(eraserMaskPath.getAttribute('stroke'), 'black');

  // Re-rendering with eraser-only clears group cleanly and reports isEmpty=true
  const emptyRes = renderHatOverlayIntoGroup(
    mountResult.groupEl,
    [{ color: '', width: 0.04, eraser: true, points: [[0.5, 0.5]] }],
    { doc },
  );
  assert.equal(emptyRes.isEmpty, true);
  assert.equal(emptyRes.renderedStrokes, 0);
  assert.equal(mountResult.groupEl.children.length, 0);
  assert.equal(mountResult.groupEl.getAttribute('data-hat-empty'), 'true');

  // Standalone preview SVG helper uses HAT_CANVAS_BOX cropped viewBox
  const previewSvg = createHatPreviewSvgElement(xiaomanBase, { doc });
  assert.equal(previewSvg.tagName, 'svg');
  assert.equal(previewSvg.getAttribute('viewBox'), '46 0 228 118');
  assert.equal(previewSvg.findAllByTag('path').length, 1);
});

// ---------------------------------------------------------------------------
// 4. Role-Isolated Hat Storage (Memory Store & IndexedDB Store)
// ---------------------------------------------------------------------------

async function runRoleIsolatedStoreContractTests(createStorePair) {
  let tick = 1000;
  const now = () => {
    tick += 1000;
    return new Date(1766700000000 + tick).toISOString();
  };

  const { store: storeA, reopen, setStorageFailure } = createStorePair(now);

  const sampleStrokeA = [
    { color: '#e85d4a', width: 0.036, eraser: false, points: [[0.2, 0.7], [0.5, 0.2], [0.8, 0.7]] },
  ];
  const sampleStrokeB = [
    { color: '#4d8fd6', width: 0.056, eraser: false, points: [[0.3, 0.6], [0.7, 0.6]] },
  ];

  // Empty drawing cannot be saved
  await assert.rejects(
    () => storeA.saveHat(0, { name: '空帽子', strokes: [] }),
    (err) => err instanceof HatStorageError && err.code === 'empty-drawing',
  );
  await assert.rejects(
    () =>
      storeA.saveHat(0, {
        name: '只有橡皮',
        strokes: [{ color: '', width: 0.04, eraser: true, points: [[0.5, 0.5]] }],
      }),
    (err) => err instanceof HatStorageError && err.code === 'empty-drawing',
  );

  // Role 0 (小满) saves two hats and equips the first
  const hat1 = await storeA.saveHat(0, {
    name: '<b>歪歪</b>红帽子',
    strokes: sampleStrokeA,
    equip: true,
  });
  assert.equal(hat1.role, 0);
  assert.equal(hat1.name, '歪歪红帽子');
  assert.equal(hat1.authorName, DEFAULT_ROLE_AUTHORS[0]);
  assert.equal(hat1.version, 1);
  assert.equal(hat1.parentId, null);
  assert.equal(hat1.sharedId, null);
  assert.ok(hat1.id.startsWith('hat_'));
  assert.ok(hat1.createdAt);
  assert.ok(hat1.updatedAt);

  const hat2 = await storeA.saveHat(0, {
    name: '晴空帽',
    strokes: sampleStrokeB,
    parentId: hat1.id,
  });
  assert.equal(hat2.parentId, hat1.id);

  // Role 1 (王奶奶) saves her own hat and equips it
  const grandmaHat = await storeA.saveHat(1, {
    name: '丝带花帽',
    strokes: sampleStrokeB,
    equip: true,
  });
  assert.equal(grandmaHat.role, 1);
  assert.equal(grandmaHat.authorName, DEFAULT_ROLE_AUTHORS[1]);

  // Role isolation: Role 0 only sees Role 0 hats; Role 1 only sees Role 1 hats; Role 2 sees none
  const role0List = await storeA.listHats(0);
  assert.equal(role0List.length, 2);
  assert.equal(role0List[0].id, hat2.id); // newest first
  assert.equal(role0List[1].id, hat1.id);

  const role1List = await storeA.listHats(1);
  assert.equal(role1List.length, 1);
  assert.equal(role1List[0].id, grandmaHat.id);

  assert.deepEqual(await storeA.listHats(2), []);

  // Cross-role access, equip, rename, overwrite, and delete are strictly blocked
  assert.equal(await storeA.getHat(1, hat1.id), null);
  assert.equal(await storeA.getHat(0, grandmaHat.id), null);
  await assert.rejects(
    () => storeA.equipHat(1, hat1.id),
    (err) => err instanceof HatStorageError && err.code === 'not-found',
  );
  await assert.rejects(
    () => storeA.renameHat(1, hat1.id, '抢来的帽子'),
    (err) => err instanceof HatStorageError && err.code === 'not-found',
  );
  await assert.rejects(
    () => storeA.saveHat(1, { id: hat1.id, name: '篡改', strokes: sampleStrokeB }),
    (err) => err instanceof HatStorageError && err.code === 'not-found',
  );
  assert.deepEqual(await storeA.deleteHat(1, hat1.id), { deleted: false, wasEquipped: false });
  assert.ok(await storeA.getHat(0, hat1.id));

  // Rename valid & reject blank/script-only rename
  const renamed = await storeA.renameHat(0, hat1.id, '小满的超级帽');
  assert.equal(renamed.name, '小满的超级帽');
  assert.deepEqual(renamed.strokes, hat1.strokes);
  await assert.rejects(
    () => storeA.renameHat(0, hat1.id, '<script>alert(1)</script>'),
    (err) => err instanceof HatStorageError && err.code === 'invalid-name',
  );

  // Updating existing hat bumps version and keeps createdAt
  const updatedHat1 = await storeA.saveHat(0, {
    id: hat1.id,
    strokes: [...sampleStrokeA, ...sampleStrokeB],
  });
  assert.equal(updatedHat1.version, 2);
  assert.equal(updatedHat1.createdAt, hat1.createdAt);
  assert.equal(updatedHat1.strokes.length, 2);

  // Cancel does NOT overwrite existing hat: edit in canvas then discard without saveHat
  const editCanvas = createHatCanvas(createMockCanvas(), {
    initialStrokes: updatedHat1.strokes,
  });
  editCanvas.clear();
  editCanvas.setStrokes([{ color: '#2c3e58', width: 0.02, eraser: false, points: [[0.1, 0.1]] }]);
  // User taps Cancel -> destroys canvas without saving
  editCanvas.destroy();
  const stillIntact = await storeA.getHat(0, hat1.id);
  assert.equal(stillIntact.version, 2);
  assert.equal(stillIntact.strokes.length, 2);

  // Simulate page reload: close and reopen store against same backing/dbName
  storeA.close();
  const storeB = reopen();

  const reloadedEq0 = await storeB.getEquippedHat(0);
  assert.ok(reloadedEq0);
  assert.equal(reloadedEq0.id, hat1.id);
  assert.equal(reloadedEq0.name, '小满的超级帽');
  assert.equal(reloadedEq0.version, 2);

  const reloadedEq1 = await storeB.getEquippedHat(1);
  assert.ok(reloadedEq1);
  assert.equal(reloadedEq1.id, grandmaHat.id);

  // Equip different hat, then unequip, then re-equip and delete equipped hat
  await storeB.equipHat(0, hat2.id);
  assert.equal(await storeB.getEquippedHatId(0), hat2.id);
  await storeB.unequipHat(0);
  assert.equal(await storeB.getEquippedHat(0), null);

  await storeB.equipHat(0, hat1.id);
  const delRes = await storeB.deleteHat(0, hat1.id);
  assert.deepEqual(delRes, { deleted: true, wasEquipped: true });
  assert.equal(await storeB.getEquippedHat(0), null);
  assert.equal(await storeB.getHat(0, hat1.id), null);
  // Grandma's equipped hat is completely unaffected
  assert.equal(await storeB.getEquippedHatId(1), grandmaHat.id);

  // Storage write failure (QuotaExceededError) returns structured error & preserves canvas draft!
  const draftCanvas = createHatCanvas(createMockCanvas());
  draftCanvas.setStrokes([
    { color: '#4e9656', width: 0.036, eraser: false, points: [[0.25, 0.6], [0.75, 0.4]] },
  ]);
  const quotaErr = new Error('Quota exceeded');
  quotaErr.name = 'QuotaExceededError';
  setStorageFailure(storeB, quotaErr);

  await assert.rejects(
    () => storeB.saveHat(0, { name: '新帽子', strokes: draftCanvas.getStrokes() }),
    (err) => {
      assert.equal(err instanceof HatStorageError, true);
      assert.equal(err.code, 'storage-failed');
      assert.equal(err.reason, 'quota');
      assert.ok(err.message.includes('空间不足') && err.message.includes('保留在画布'));
      return true;
    },
  );
  // Draft stays intact in memory and previously saved hat2 stays intact in store!
  assert.equal(draftCanvas.getStrokes().length, 1);
  setStorageFailure(storeB, null);
  assert.ok(await storeB.getHat(0, hat2.id));

  draftCanvas.destroy();
  storeB.close();
}

test('createMemoryHatStore enforces full CRUD, role isolation, reload, delete-unequip, cancel safety, and quota error handling', async () => {
  const backing = { hats: new Map(), equipped: new Map() };
  await runRoleIsolatedStoreContractTests((now) => ({
    store: createMemoryHatStore({ backing, now }),
    reopen: () => createMemoryHatStore({ backing, now }),
    setStorageFailure: (store, err) => store.setFailOn(err ? { save: err } : null),
  }));
});

test('createHatStore (IndexedDB) enforces full CRUD, role isolation, reload persistence, delete-unequip, and QuotaExceededError rollback', async () => {
  const fakeIdb = createFakeIndexedDB();
  await runRoleIsolatedStoreContractTests((now) => ({
    store: createHatStore({ dbName: 'test_nhb_hats', env: { indexedDB: fakeIdb.indexedDB }, now }),
    reopen: () => createHatStore({ dbName: 'test_nhb_hats', env: { indexedDB: fakeIdb.indexedDB }, now }),
    setStorageFailure: (_store, err) => fakeIdb.indexedDB.setFailPut(err),
  }));
});

test('createHatStore handles unavailable IndexedDB and SecurityError without crashing on construction', async () => {
  // Missing indexedDB
  const noIdbStore = createHatStore({ env: {} });
  await assert.rejects(
    () =>
      noIdbStore.saveHat(0, {
        name: '帽子',
        strokes: [{ color: '#e85d4a', width: 0.036, eraser: false, points: [[0.5, 0.5]] }],
      }),
    (err) => err instanceof HatStorageError && err.code === 'storage-failed' && err.reason === 'unavailable',
  );

  // Getter throws SecurityError (private browsing mode)
  const throwingEnv = {};
  Object.defineProperty(throwingEnv, 'indexedDB', {
    get() {
      const err = new Error('Access denied');
      err.name = 'SecurityError';
      throw err;
    },
  });
  const secStore = createHatStore({ env: throwingEnv });
  await assert.rejects(
    () => secStore.listHats(0),
    (err) => err instanceof HatStorageError && err.code === 'storage-failed' && err.reason === 'unavailable',
  );
});

// ---------------------------------------------------------------------------
// 5. Interactive Touch/Pointer Canvas Controller & B2 Base Layer Preservation
// ---------------------------------------------------------------------------

test('createHatCanvas handles touch pointer drawing, single-tap dots, multi-touch guard, undo, clear, and resize preservation', () => {
  const canvasEl = createMockCanvas({ rect: { left: 20, top: 40, width: 228, height: 118 } });
  const resizeCallbacks = [];
  const winListeners = new Map();

  class FakeResizeObserver {
    constructor(cb) {
      this.cb = cb;
      this.disconnected = false;
      resizeCallbacks.push(this);
    }
    observe() {}
    disconnect() {
      this.disconnected = true;
    }
  }

  const fakeEnv = {
    devicePixelRatio: 2,
    ResizeObserver: FakeResizeObserver,
    addEventListener(type, fn) {
      if (!winListeners.has(type)) winListeners.set(type, new Set());
      winListeners.get(type).add(fn);
    },
    removeEventListener(type, fn) {
      winListeners.get(type)?.delete(fn);
    },
  };

  const changes = [];
  const controller = createHatCanvas(canvasEl, {
    env: fakeEnv,
    color: HAT_COLORS[0].hex,
    width: HAT_WIDTHS[1].value,
    showGuide: true,
    onChange: (evt) => changes.push(evt),
  });

  // Canvas isolates touch scrolling ONLY on canvas
  assert.equal(canvasEl.style.touchAction, 'none');
  // DPR scaling applied cleanly (228*2 x 118*2)
  assert.equal(canvasEl.width, 456);
  assert.equal(canvasEl.height, 236);
  // Reference guide drew dashed lines on initial render, yet strokes remain empty
  assert.ok(canvasEl.ctx.ops.some((o) => o.op === 'setLineDash' && o.dash.length > 0));
  assert.equal(controller.isEmpty(), true);

  // Draw a crooked hat stroke via real pointer events (including coalesced points + ignored 2nd finger)
  const downEv = canvasEl.dispatchPointer('pointerdown', {
    pointerId: 7,
    clientX: 20 + 22.8, // nx = 0.1
    clientY: 40 + 82.6, // ny = 0.7
  });
  assert.equal(downEv.defaultPrevented, true);
  assert.equal(canvasEl.capturedPointers.has(7), true);

  // Second finger ignored while pointer 7 is active
  canvasEl.dispatchPointer('pointerdown', {
    pointerId: 8,
    clientX: 20 + 114,
    clientY: 40 + 59,
  });

  canvasEl.dispatchPointer('pointermove', {
    pointerId: 7,
    clientX: 20 + 114, // nx = 0.5
    clientY: 40 + 23.6, // ny = 0.2
    getCoalescedEvents() {
      return [
        { clientX: 20 + 68.4, clientY: 40 + 47.2 }, // nx = 0.3, ny = 0.4
        { clientX: 20 + 114, clientY: 40 + 23.6 }, // nx = 0.5, ny = 0.2
      ];
    },
  });

  canvasEl.dispatchPointer('pointerup', {
    pointerId: 7,
    clientX: 20 + 205.2, // nx = 0.9
    clientY: 40 + 82.6, // ny = 0.7
  });
  assert.equal(canvasEl.capturedPointers.has(7), false);

  const strokesAfterFirst = controller.getStrokes();
  assert.equal(strokesAfterFirst.length, 1);
  assert.equal(strokesAfterFirst[0].color, HAT_COLORS[0].hex);
  assert.equal(strokesAfterFirst[0].points.length, 4);
  assert.deepEqual(strokesAfterFirst[0].points[0], [0.1, 0.7]);
  assert.deepEqual(strokesAfterFirst[0].points[3], [0.9, 0.7]);
  assert.equal(controller.isEmpty(), false);
  assert.equal(controller.canUndo(), true);

  // Single tap creates a 1-point dot stroke
  controller.setColor(HAT_COLORS[1].hex);
  controller.setWidth(HAT_WIDTHS[2].value);
  canvasEl.dispatchPointer('pointerdown', { pointerId: 9, clientX: 20 + 114, clientY: 40 + 59 });
  canvasEl.dispatchPointer('pointerup', { pointerId: 9, clientX: 20 + 114, clientY: 40 + 59 });
  assert.equal(controller.getStrokes().length, 2);
  assert.deepEqual(controller.getStrokes()[1].points, [[0.5, 0.5]]);

  // Pointer cancel discards incomplete stroke cleanly without getting stuck
  canvasEl.dispatchPointer('pointerdown', { pointerId: 10, clientX: 20 + 50, clientY: 40 + 50 });
  canvasEl.dispatchPointer('pointercancel', { pointerId: 10 });
  assert.equal(controller.getStrokes().length, 2);

  // Simulate portrait -> landscape / phone width change (320px -> 430px) + DPR 3!
  const snapshotBeforeResize = controller.getStrokes();
  fakeEnv.devicePixelRatio = 3;
  canvasEl.setRect({ left: 0, top: 0, width: 380, height: 197 });
  resizeCallbacks[0].cb();

  assert.equal(canvasEl.width, 1140);
  assert.equal(canvasEl.height, 591);
  // Normalized strokes are 100% preserved without distortion!
  assert.deepEqual(controller.getStrokes(), snapshotBeforeResize);

  // Undo removes last stroke; clear removes all active strokes
  assert.equal(controller.undo(), true);
  assert.equal(controller.getStrokes().length, 1);
  controller.clear();
  assert.equal(controller.getStrokes().length, 0);
  assert.equal(controller.isEmpty(), true);
  assert.equal(controller.undo(), false);
  assert.equal(changes.at(-1).reason, 'clear');

  // Destroy cleans up all listeners & observer
  controller.destroy();
  assert.equal(resizeCallbacks[0].disconnected, true);
  canvasEl.dispatchPointer('pointerdown', { pointerId: 11, clientX: 50, clientY: 50 });
  canvasEl.dispatchPointer('pointerup', { pointerId: 11, clientX: 60, clientY: 60 });
  assert.equal(controller.getStrokes().length, 0);
});

test('createHatCanvas preserves B2 baseLayerStrokes across drawing, eraser, undo, clear, and transparent PNG export without guide', async () => {
  const offscreenCanvases = [];
  const createOffscreenCanvas = (w, h) => {
    const c = createMockCanvas({ rect: { left: 0, top: 0, width: w, height: h }, supportToBlob: true });
    offscreenCanvases.push(c);
    return c;
  };

  const mainCanvas = createMockCanvas({ rect: { left: 0, top: 0, width: 228, height: 118 } });
  const xiaomanBase = [
    {
      color: '#4d8fd6',
      width: 0.04,
      eraser: false,
      points: [[0.15, 0.75], [0.5, 0.25], [0.85, 0.75]],
      layerAuthor: '小满',
    },
  ];

  const controller = createHatCanvas(mainCanvas, {
    baseLayerStrokes: xiaomanBase,
    color: '#e85d4a',
    layerAuthor: '王奶奶',
    showGuide: true,
    createOffscreenCanvas,
  });

  // Grandma draws a red ribbon on top of Xiaoman's hat
  canvasElDrawLine(mainCanvas, 1, [30, 70], [190, 70]);
  assert.equal(controller.getStrokes().length, 1);
  assert.equal(controller.getStrokes()[0].layerAuthor, '王奶奶');
  assert.equal(controller.getBaseLayerStrokes().length, 1);
  assert.equal(controller.getCombinedStrokes().length, 2);

  // Grandma switches to eraser and erases a spot on her ribbon
  controller.setEraser(true);
  assert.equal(controller.getToolState().eraser, true);
  mainCanvas.ctx.ops.length = 0;
  offscreenCanvases.length = 0;
  canvasElDrawLine(mainCanvas, 2, [100, 70], [120, 70]);

  // Verify offscreen compositing was used so eraser used destination-out ONLY on Grandma's layer
  assert.ok(offscreenCanvases.length >= 1);
  const eraserOffscreen = offscreenCanvases.at(-1);
  assert.ok(
    eraserOffscreen.ctx.ops.some((o) => o.op === 'stroke' && o.gco === 'destination-out'),
    'Eraser stroke must use destination-out on isolated offscreen layer',
  );
  assert.ok(
    mainCanvas.ctx.ops.some((o) => o.op === 'drawImage' && o.gco === 'source-over'),
    'Isolated layer must be composited back via drawImage without erasing guide or base layer',
  );

  // Picking a color automatically exits eraser mode
  controller.setColor('#f4b938');
  assert.equal(controller.getToolState().eraser, false);

  // Export transparent PNG without guide lines!
  offscreenCanvases.length = 0;
  const blob = await controller.exportPngBlob({ scale: 2 });
  assert.ok(blob instanceof Blob);
  assert.equal(blob.type, 'image/png');
  // The primary export canvas (first created in exportPngBlob) must NEVER draw dashed guide lines
  const exportCanvas = offscreenCanvases[0];
  assert.equal(exportCanvas.width, HAT_CANVAS_BOX.width * 2);
  assert.equal(exportCanvas.height, HAT_CANVAS_BOX.height * 2);
  assert.equal(
    exportCanvas.ctx.ops.some((o) => o.op === 'setLineDash'),
    false,
    'Reference guide must never be drawn into exported PNG',
  );

  // Grandma's undo & clear NEVER modify Xiaoman's baseLayerStrokes
  controller.undo();
  assert.equal(controller.getStrokes().length, 1);
  assert.deepEqual(controller.getBaseLayerStrokes(), xiaomanBase);

  controller.clear();
  assert.equal(controller.getStrokes().length, 0);
  assert.equal(controller.isEmpty(), true);
  assert.equal(controller.isCombinedEmpty(), false);
  assert.deepEqual(controller.getBaseLayerStrokes(), xiaomanBase);

  controller.destroy();
});

test('coordinate helpers & fallback canvas rendering without offscreen canvas work cleanly', () => {
  const svgPt = normalizedPointToSvg([0.5, 0.5]);
  assert.deepEqual(svgPt, { x: 160, y: 59 });

  const normPt = clientPointToNormalized(100, 50, { left: 0, top: 0, width: 200, height: 100 });
  assert.deepEqual(normPt, [0.5, 0.5]);

  // Fallback renderStrokesToCanvas when no offscreen canvas exists defers guide via destination-over
  const bareCanvas = createMockCanvas();
  renderStrokesToCanvas(
    bareCanvas.ctx,
    [
      { color: '#e85d4a', width: 0.04, eraser: false, points: [[0.2, 0.5], [0.8, 0.5]] },
      { color: '', width: 0.04, eraser: true, points: [[0.5, 0.5]] },
    ],
    228,
    118,
    { showGuide: true, createOffscreenCanvas: () => null },
  );
  const eraserOpIdx = bareCanvas.ctx.ops.findIndex(
    (o) => o.op === 'stroke' && o.gco === 'destination-out',
  );
  const guideStrokeIdx = bareCanvas.ctx.ops.findIndex(
    (o) => o.op === 'stroke' && o.gco === 'destination-over',
  );
  assert.ok(eraserOpIdx >= 0);
  assert.ok(guideStrokeIdx > eraserOpIdx, 'Fallback should draw guide behind strokes via destination-over');
});

test('flat multi-layer B2 strokes, beforeSprout mounting, total-point budget, and PNG export fallbacks', async () => {
  // 1. Flat array with layerAuthor switches splits cleanly and isolates erasers per layer
  const doc = createMockSvgDocument();
  const bunSvg = doc.createElementNS(SVG_NS, 'svg');
  const body = doc.createElementNS(SVG_NS, 'g');
  body.setAttribute('id', 'body');
  const dough = doc.createElementNS(SVG_NS, 'path');
  const sprout = doc.createElementNS(SVG_NS, 'g');
  sprout.setAttribute('id', 'sprout');
  body.appendChild(dough);
  body.appendChild(sprout);
  bunSvg.appendChild(body);

  const flatCoCreated = [
    { color: '#4d8fd6', width: 0.04, eraser: false, points: [[0.2, 0.6], [0.8, 0.6]], layerAuthor: '小满' },
    { color: '#e85d4a', width: 0.03, eraser: false, points: [[0.3, 0.5], [0.7, 0.5]], layerAuthor: '王奶奶' },
    { color: '', width: 0.04, eraser: true, points: [[0.5, 0.5]], layerAuthor: '王奶奶' },
  ];

  const mounted = mountHatOverlayOnBun(bunSvg, flatCoCreated, {
    doc,
    beforeSprout: true,
    idPrefix: 'flat-b2',
  });
  assert.equal(mounted.layerCount, 2);
  assert.equal(mounted.renderedStrokes, 2);
  // Inserted right before #sprout inside #body
  assert.equal(body.children[0], dough);
  assert.equal(body.children[1], mounted.groupEl);
  assert.equal(body.children[2], sprout);

  // 2. Total points budget caps oversized payloads cleanly
  const manyStrokes = Array.from({ length: 40 }, () => ({
    color: '#4e9656',
    width: 0.02,
    eraser: false,
    points: Array.from({ length: 500 }, (_, i) => [i / 499, 0.5]),
  }));
  const capped = sanitizeStrokes(manyStrokes);
  const totalPts = capped.reduce((sum, s) => sum + s.points.length, 0);
  assert.equal(totalPts, HAT_LIMITS.maxTotalPoints);

  // 3. B2 co-created hat with baseLayerStrokes, parentId, sharedId persists and preserves base layer on update
  const memStore = createMemoryHatStore();
  const baseHat = await memStore.saveHat(0, {
    name: '小满原版帽',
    strokes: [{ color: '#4d8fd6', width: 0.04, eraser: false, points: [[0.2, 0.7], [0.8, 0.7]] }],
  });
  const coHat = await memStore.saveHat(1, {
    name: '奶奶加了缎带',
    parentId: baseHat.id,
    sharedId: 'shared_001',
    baseLayerStrokes: baseHat.strokes,
    strokes: [{ color: '#e85d4a', width: 0.03, eraser: false, points: [[0.3, 0.6], [0.7, 0.6]], layerAuthor: '王奶奶' }],
  });
  assert.equal(coHat.parentId, baseHat.id);
  assert.equal(coHat.sharedId, 'shared_001');
  assert.equal(coHat.baseLayerStrokes.length, 1);

  const coHatV2 = await memStore.saveHat(1, {
    id: coHat.id,
    strokes: [
      { color: '#e85d4a', width: 0.03, eraser: false, points: [[0.3, 0.6], [0.7, 0.6]], layerAuthor: '王奶奶' },
      { color: '#f4b938', width: 0.02, eraser: false, points: [[0.5, 0.4]], layerAuthor: '王奶奶' },
    ],
  });
  assert.equal(coHatV2.version, 2);
  assert.equal(coHatV2.baseLayerStrokes.length, 1);
  assert.equal(coHatV2.strokes.length, 2);

  // 4. exportPngBlob falls back cleanly to toDataURL or null without throwing
  const canvas = createMockCanvas();
  const ctrl = createHatCanvas(canvas, {
    initialStrokes: baseHat.strokes,
    createOffscreenCanvas: () => null,
  });
  assert.equal(await ctrl.exportPngBlob(), null);

  const dataUrlBlob = await ctrl.exportPngBlob({
    createOffscreenCanvas: (w, h) => {
      const c = createMockCanvas({ rect: { left: 0, top: 0, width: w, height: h }, supportToBlob: false });
      c.toDataURL = () => 'data:image/png;base64,iVBORw0KGgo=';
      return c;
    },
  });
  assert.ok(dataUrlBlob instanceof Blob);
  assert.equal(dataUrlBlob.type, 'image/png');
  ctrl.destroy();
});

function canvasElDrawLine(canvasEl, pointerId, [x1, y1], [x2, y2]) {
  canvasEl.dispatchPointer('pointerdown', { pointerId, clientX: x1, clientY: y1 });
  canvasEl.dispatchPointer('pointermove', { pointerId, clientX: (x1 + x2) / 2, clientY: (y1 + y2) / 2 });
  canvasEl.dispatchPointer('pointerup', { pointerId, clientX: x2, clientY: y2 });
}
