import test from 'node:test';
import assert from 'node:assert/strict';

import {
  isSafeComplexSearchUrl,
  parseSseChunk,
  renderSafeMarkdown,
  buildSafeSearchCards,
  createComplexChatController,
} from './complex_chat.js';
import { RECORDER_STATES } from './recorder.js';

function createMiniDoc() {
  function makeNode(tag) {
    const node = {
      tagName: String(tag).toUpperCase(),
      className: '',
      textContent: '',
      href: '',
      target: '',
      rel: '',
      children: [],
      attributes: new Map(),
      listeners: new Map(),
      append(...items) {
        for (const item of items) {
          this.children.push(typeof item === 'string' ? { tagName: '#TEXT', textContent: item } : item);
        }
      },
      replaceChildren(...items) {
        this.children = [];
        this.append(...items);
      },
      setAttribute(k, v) {
        this.attributes.set(k, String(v));
      },
      addEventListener(type, fn) {
        this.listeners.set(type, fn);
      },
    };
    return node;
  }
  return {
    createElement: (tag) => makeNode(tag),
    createTextNode: (text) => ({ tagName: '#TEXT', textContent: String(text) }),
  };
}

test('parseSseChunk parses complete events and preserves trailing partial frames', () => {
  const chunk1 = 'event: start\ndata: {"mode":"complex"}\n\nevent: thinking\ndata: {"delta":"想一想"}\n\nevent: delta\ndata: {"del';
  const r1 = parseSseChunk(chunk1);
  assert.equal(r1.events.length, 2);
  assert.equal(r1.events[0].event, 'start');
  assert.equal(r1.events[0].data.mode, 'complex');
  assert.equal(r1.events[1].event, 'thinking');
  assert.equal(r1.events[1].data.delta, '想一想');
  assert.equal(r1.rest, 'event: delta\ndata: {"del');

  const r2 = parseSseChunk(`${r1.rest}ta":"你好"}\n\nevent: done\ndata: {"elapsed_ms":120}\n\n`);
  assert.equal(r2.events.length, 2);
  assert.equal(r2.events[0].data.delta, '你好');
  assert.equal(r2.events[1].event, 'done');
  assert.equal(r2.rest, '');
});

test('renderSafeMarkdown builds safe DOM nodes without script execution', () => {
  const prevDoc = globalThis.document;
  globalThis.document = createMiniDoc();
  try {
    const root = globalThis.document.createElement('div');
    renderSafeMarkdown(
      root,
      '### 方案\n\n- **重点** <script>alert(1)</script>\n- 第二条\n\n1. 步骤一 `code`\n\n```txt\nhello\n```',
    );
    assert.equal(root.children[0].tagName, 'H4');
    assert.equal(root.children[1].tagName, 'UL');
    assert.equal(root.children[2].tagName, 'OL');
    assert.equal(root.children[3].tagName, 'PRE');
    const firstLi = root.children[1].children[0];
    assert.equal(firstLi.children[0].tagName, 'STRONG');
    assert.equal(firstLi.children[0].textContent, '重点');
    assert.equal(firstLi.children[1].tagName, '#TEXT');
    assert.match(firstLi.children[1].textContent, /<script>alert\(1\)<\/script>/);
  } finally {
    globalThis.document = prevDoc;
  }
});

test('isSafeComplexSearchUrl and buildSafeSearchCards strictly enforce host whitelist', () => {
  assert.equal(isSafeComplexSearchUrl('https://search.jd.com/Search?keyword=tea'), true);
  assert.equal(isSafeComplexSearchUrl('https://s.taobao.com/search?q=tea'), true);
  assert.equal(isSafeComplexSearchUrl('https://evil.example/search?q=tea'), false);
  assert.equal(isSafeComplexSearchUrl('javascript:alert(1)'), false);

  const prevDoc = globalThis.document;
  globalThis.document = createMiniDoc();
  try {
    const node = buildSafeSearchCards([
      {
        keyword: '茶叶礼盒',
        max_yuan: 300,
        platforms: [
          { id: 'jd', label: '京东搜索', url: 'https://search.jd.com/Search?keyword=%E8%8C%B6' },
          { id: 'evil', label: '假链接', url: 'https://evil.example/x' },
        ],
      },
    ]);
    assert.ok(node);
    const card = node.children[1];
    const row = card.children[1];
    const anchors = row.children.filter((c) => c.tagName === 'A');
    assert.equal(anchors.length, 1);
    assert.equal(anchors[0].target, '_blank');
    assert.equal(anchors[0].rel, 'noopener noreferrer');
    assert.equal(anchors[0].href, 'https://search.jd.com/Search?keyword=%E8%8C%B6');
  } finally {
    globalThis.document = prevDoc;
  }
});

test('complex chat controller shares dual-engine recorder, uploads fallback WAV exactly once, and cleans up on stopVoice', async () => {
  const prevDoc = globalThis.document;
  const makeEl = (tag) => {
    const styles = new Map();
    const classes = new Set();
    const el = {
      tagName: String(tag).toUpperCase(),
      id: '',
      className: '',
      textContent: '',
      value: '',
      hidden: false,
      disabled: false,
      scrollHeight: 28,
      scrollTop: 0,
      clientHeight: 200,
      children: [],
      attributes: new Map(),
      listeners: new Map(),
      style: {
        height: '',
        setProperty(k, v) { styles.set(k, String(v)); },
        getPropertyValue(k) { return styles.get(k) || ''; },
      },
      classList: {
        add(...cs) { cs.forEach((c) => classes.add(c)); },
        remove(...cs) { cs.forEach((c) => classes.delete(c)); },
        toggle(c, force) {
          const on = force === undefined ? !classes.has(c) : Boolean(force);
          if (on) classes.add(c); else classes.delete(c);
          return on;
        },
        contains(c) { return classes.has(c); },
      },
      append(...items) {
        for (const item of items) this.children.push(typeof item === 'string' ? { tagName: '#TEXT', textContent: item } : item);
      },
      replaceChildren(...items) {
        this.children = [];
        this.append(...items);
      },
      setAttribute(k, v) { this.attributes.set(k, String(v)); },
      addEventListener(type, fn) { this.listeners.set(type, fn); },
    };
    return el;
  };
  globalThis.document = {
    createElement: makeEl,
    createElementNS: (_ns, tag) => makeEl(tag),
    createTextNode: (text) => ({ tagName: '#TEXT', textContent: String(text) }),
  };

  try {
    const uploads = [];
    const uploadStatuses = [];
    const events = [];
    let recHooks = null;
    let recState = RECORDER_STATES.IDLE;
    let stoppedCount = 0;
    let cancelledCount = 0;

    const rootEl = makeEl('section');
    const ctrl = createComplexChatController({
      rootEl,
      getVoiceCaps: () => ({ asrAvailable: true, ttsAvailable: false }),
      recorderProbe: () => ({ supported: true }),
      recorderFactory: (hooks) => {
        recHooks = hooks;
        return {
          start: async () => {
            recState = RECORDER_STATES.RECORDING;
            hooks.onState(RECORDER_STATES.RECORDING, { mimeType: 'audio/mp4', diag: { enginePlan: 'dual' } });
            hooks.onLevel(0.65, { real: true, source: 'pcm' });
            return true;
          },
          stop: () => {
            stoppedCount += 1;
            recState = RECORDER_STATES.READY;
            hooks.onReady({
              blob: new Blob([new Uint8Array(128)], { type: 'audio/wav' }),
              mimeType: 'audio/wav',
              size: 128,
              durationMs: 900,
              engineUsed: 'pcm-worklet',
              fallbackTriggered: true,
              fallbackReason: 'mediarecorder-empty',
              diag: { engineUsed: 'pcm-worklet', fallbackTriggered: true, fallbackReason: 'mediarecorder-empty' },
            });
            return true;
          },
          cancel: () => {
            cancelledCount += 1;
            recState = RECORDER_STATES.IDLE;
            hooks.onCancel({ reason: 'leave' });
          },
          isActive: () => recState === RECORDER_STATES.PREPARING || recState === RECORDER_STATES.RECORDING,
          hasGrantedPermission: () => true,
        };
      },
      transcribeClip: async (args) => {
        uploads.push(args);
        return '你好团团';
      },
      onRecorderEvent: (stage, code) => events.push({ stage, code }),
      onUploadStatus: (s) => uploadStatuses.push(s),
    });

    const dock = rootEl.children[2];
    const form = dock.children[0];
    const input = form.children[0];
    const micBtn = form.children[1];

    // Start recording
    micBtn.onclick();
    await Promise.resolve();
    assert.equal(micBtn.classList.contains('is-recording'), true);
    assert.equal(micBtn.style.getPropertyValue('--cx-level'), '0.65');

    // Stop recording -> fallback WAV uploaded exactly ONCE
    micBtn.onclick();
    await new Promise((r) => setTimeout(r, 15));
    assert.equal(stoppedCount, 1);
    assert.equal(uploads.length, 1);
    assert.equal(uploads[0].mimeType, 'audio/wav');
    assert.equal(input.value, '你好团团');
    assert.deepEqual(uploadStatuses, ['uploading', 'ok']);
    assert.ok(events.some((e) => e.stage === 'rec-ready' && e.code.includes('fallback:mediarecorder-empty')));

    // Start again then stopVoice() (simulates backgrounding / switching tab)
    micBtn.onclick();
    await Promise.resolve();
    ctrl.stopVoice();
    assert.equal(cancelledCount, 1);
    assert.equal(micBtn.classList.contains('is-recording'), false);
    assert.equal(micBtn.style.getPropertyValue('--cx-level'), '0');
  } finally {
    globalThis.document = prevDoc;
  }
});
