import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

import {
  WISH_SCOPE_LABELS,
  WISH_SOURCE_LABELS,
  buildFutureIsoWithTz,
  createWishSectionRenderer,
  createWishStore,
  makeAgentEventId,
  validateWishConfirmDraft,
} from './family_features.js';

const WISHES_CONTRACT = JSON.parse(
  readFileSync(new URL('../docs/团团接口约定/wishes.v1.json', import.meta.url), 'utf8'),
);

// ---------------------------------------------------------------------------
// Test Doubles: Mock Fetch + Strict DOM (forbids innerHTML and <article>)
// ---------------------------------------------------------------------------

function makeJsonResponse(status, body = {}) {
  return {
    status,
    ok: status >= 200 && status < 300,
    async json() {
      return body;
    },
  };
}

function deferred() {
  let resolve;
  let reject;
  const promise = new Promise((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

function createStrictMockDocument() {
  const createdTags = [];

  class MockElement {
    constructor(tagName) {
      this.tagName = String(tagName).toLowerCase();
      if (this.tagName === 'article') {
        throw new Error('LAYOUT CONTRACT VIOLATION: <article> must never be used in E0 wish UI');
      }
      this.id = '';
      this.className = '';
      this.type = '';
      this.name = '';
      this.value = '';
      this.checked = false;
      this.disabled = false;
      this.hidden = false;
      this.selected = false;
      this._textContent = '';
      this.attributes = new Map();
      this.children = [];
      this.parentNode = null;
      this.onclick = null;
      this.onchange = null;
    }

    get innerHTML() {
      return '';
    }

    set innerHTML(_v) {
      throw new Error('SECURITY VIOLATION: innerHTML must never be used in E0 wish UI');
    }

    get textContent() {
      if (this.children.length === 0) return this._textContent;
      return this._textContent + this.children.map((c) => c.textContent).join('');
    }

    set textContent(val) {
      this._textContent = String(val ?? '');
      this.children = [];
    }

    setAttribute(name, value) {
      const k = String(name);
      const v = String(value);
      this.attributes.set(k, v);
      if (k === 'id') this.id = v;
      if (k === 'class') this.className = v;
    }

    getAttribute(name) {
      if (name === 'id' && this.id) return this.id;
      if (name === 'class' && this.className) return this.className;
      return this.attributes.has(name) ? this.attributes.get(name) : null;
    }

    append(...nodes) {
      for (const n of nodes) {
        if (!n) continue;
        n.parentNode = this;
        this.children.push(n);
      }
    }

    replaceChildren(...nodes) {
      this.children = [];
      this.append(...nodes);
    }

    find(predicate) {
      if (predicate(this)) return this;
      for (const child of this.children) {
        const hit = child.find(predicate);
        if (hit) return hit;
      }
      return null;
    }

    findAll(predicate) {
      const out = [];
      const walk = (node) => {
        if (predicate(node)) out.push(node);
        for (const c of node.children) walk(c);
      };
      walk(this);
      return out;
    }

    byId(id) {
      return this.find((n) => n.id === id);
    }

    click() {
      if (this.disabled) return;
      if (typeof this.onclick === 'function') return this.onclick();
    }

    triggerChange() {
      if (typeof this.onchange === 'function') return this.onchange();
    }
  }

  return {
    createdTags,
    createElement(tagName) {
      createdTags.push(String(tagName).toLowerCase());
      return new MockElement(tagName);
    },
  };
}

// ---------------------------------------------------------------------------
// 1. Contract & Pure Helpers
// ---------------------------------------------------------------------------

test('E0 labels and contract payload compatibility with wishes.v1.json', () => {
  assert.deepEqual(WISH_SOURCE_LABELS, {
    manual: '手动填写',
    memory: '来自个人记忆',
    vision: '来自拍照核对',
  });
  assert.deepEqual(WISH_SCOPE_LABELS, {
    gift: '期限内用于为我选礼',
    one_gift: '仅限本次选礼任务',
  });

  // Contract confirm sample must pass validation when nowMs is before its expires_at
  const beforeSampleNow = Date.parse('2026-12-26T00:00:00+08:00');
  const res = validateWishConfirmDraft(WISHES_CONTRACT.confirm, {
    role: WISHES_CONTRACT.confirm.role,
    nowMs: beforeSampleNow,
  });
  assert.equal(res.ok, true, res.error);
  assert.deepEqual(res.payload, WISHES_CONTRACT.confirm);
});

test('buildFutureIsoWithTz dynamically computes future ISO 8601 with explicit TZ offset', () => {
  const fixedNow = Date.parse('2026-12-26T10:15:30Z');
  const iso7 = buildFutureIsoWithTz(7, fixedNow);
  const iso14 = buildFutureIsoWithTz(14, fixedNow);
  const iso30 = buildFutureIsoWithTz(30, fixedNow);

  const tzIsoRe = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:Z|[+-]\d{2}:\d{2})$/;
  for (const iso of [iso7, iso14, iso30]) {
    assert.match(iso, tzIsoRe);
    assert.ok(Date.parse(iso) > fixedNow, `${iso} should be strictly after nowMs`);
    assert.notEqual(iso, WISHES_CONTRACT.confirm.expires_at);
  }
  assert.ok(Date.parse(iso7) < Date.parse(iso14));
  assert.ok(Date.parse(iso14) < Date.parse(iso30));
});

test('makeAgentEventId produces valid unique event IDs matching contract regex', () => {
  const seen = new Set();
  for (let i = 0; i < 20; i += 1) {
    const id = makeAgentEventId('wish_test!@#');
    assert.match(id, /^[A-Za-z0-9-]{1,80}$/);
    assert.ok(!seen.has(id));
    seen.add(id);
  }
});

// ---------------------------------------------------------------------------
// 2. validateWishConfirmDraft Edge Cases
// ---------------------------------------------------------------------------

test('validateWishConfirmDraft accepts manual, memory-sourced, and vision-sourced drafts', () => {
  const nowMs = Date.parse('2026-12-26T08:00:00+08:00');
  const futureIso = buildFutureIsoWithTz(14, nowMs);

  const base = {
    event: 'wish-valid-1',
    expected_revision: 0,
    key: 'small_base',
    value: true,
    confirmed: true,
    scope: 'gift',
    target_role: 2,
    expires_at: futureIso,
    allow: {
      ranking: true,
      explain: false,
      external_search: false,
      share_image: false,
    },
  };

  // Manual
  const manual = validateWishConfirmDraft(base, { role: 1, nowMs });
  assert.equal(manual.ok, true);
  assert.equal(manual.payload.expected_revision, 0);
  assert.equal('topic' in manual.payload, false);
  assert.equal('source' in manual.payload, false);
  assert.equal('analysis_id' in manual.payload, false);

  // Memory-sourced (paired topic + source)
  const memory = validateWishConfirmDraft(
    { ...base, event: 'wish-mem-1', topic: '书桌空间', source: 42, allow: { ...base.allow, explain: true } },
    { role: 1, nowMs },
  );
  assert.equal(memory.ok, true);
  assert.equal(memory.payload.expected_revision, 0);
  assert.equal(memory.payload.topic, '书桌空间');
  assert.equal(memory.payload.source, 42);
  assert.equal(memory.payload.allow.explain, true);
  assert.equal('analysis_id' in memory.payload, false);

  // Vision-sourced (analysis_id + expected_revision >= 1, no topic/source)
  const vision = validateWishConfirmDraft(
    { ...base, event: 'wish-vis-1', analysis_id: 'ana-9981', expected_revision: 1, scope: 'one_gift' },
    { role: 1, nowMs },
  );
  assert.equal(vision.ok, true);
  assert.equal(vision.payload.analysis_id, 'ana-9981');
  assert.equal(vision.payload.expected_revision, 1);
  assert.equal(vision.payload.scope, 'one_gift');
  assert.equal('topic' in vision.payload, false);
  assert.equal('source' in vision.payload, false);
});

test('validateWishConfirmDraft rejects every prohibited or malformed input', () => {
  const nowMs = Date.parse('2026-12-26T08:00:00+08:00');
  const futureIso = buildFutureIsoWithTz(14, nowMs);

  const valid = {
    event: 'wish-check-1',
    expected_revision: 0,
    key: 'warm_light',
    value: true,
    confirmed: true,
    scope: 'gift',
    target_role: 2,
    expires_at: futureIso,
    allow: {
      ranking: true,
      explain: false,
      external_search: false,
      share_image: false,
    },
  };

  const invalidCases = [
    ['confirmed false', { ...valid, confirmed: false }, 1],
    ['value false', { ...valid, value: false }, 1],
    ['empty key', { ...valid, key: '   ' }, 1],
    ['target_role === role', { ...valid, target_role: 1 }, 1],
    ['invalid role', valid, 3],
    ['invalid target_role', { ...valid, target_role: -1 }, 1],
    ['invalid scope', { ...valid, scope: 'family' }, 1],
    ['past expires_at', { ...valid, expires_at: '2020-01-01T00:00:00Z' }, 1],
    ['equal expires_at', { ...valid, expires_at: '2026-12-26T08:00:00+08:00' }, 1],
    ['missing timezone in expires_at', { ...valid, expires_at: '2027-06-01T12:00:00' }, 1],
    ['allow.ranking false', { ...valid, allow: { ...valid.allow, ranking: false } }, 1],
    ['allow.external_search true', { ...valid, allow: { ...valid.allow, external_search: true } }, 1],
    ['allow.share_image true', { ...valid, allow: { ...valid.allow, share_image: true } }, 1],
    ['topic without source', { ...valid, topic: '台灯' }, 1],
    ['source without topic', { ...valid, source: 7 }, 1],
    ['non-integer source', { ...valid, topic: '台灯', source: '7' }, 1],
    ['manual expected_revision != 0', { ...valid, expected_revision: 1 }, 1],
    ['vision expected_revision 0', { ...valid, analysis_id: 'a1', expected_revision: 0 }, 1],
    ['mixing analysis_id with topic', { ...valid, analysis_id: 'a1', expected_revision: 1, topic: '台灯' }, 1],
    ['mixing analysis_id with source', { ...valid, analysis_id: 'a1', expected_revision: 1, source: 3 }, 1],
    ['bad event chars', { ...valid, event: 'bad_event!' }, 1],
    ['overlong event', { ...valid, event: 'a'.repeat(81) }, 1],
  ];

  for (const [label, draft, role] of invalidCases) {
    const res = validateWishConfirmDraft(draft, { role, nowMs });
    assert.equal(res.ok, false, `Expected rejection for: ${label}`);
    assert.ok(res.error.length > 0, `Expected non-empty error for: ${label}`);
    assert.equal(res.payload, null);
  }
});

// ---------------------------------------------------------------------------
// 3. createWishStore: List, Confirm, Revoke, Errors, Role Switch & Races
// ---------------------------------------------------------------------------

test('wishStore.load handles happy path, empty state, and 404 service-not-upgraded without fake success', async () => {
  const calls = [];
  let mode = 'happy';
  const fetchImpl = async (url, init) => {
    calls.push({ url, method: init.method, headers: init.headers, body: JSON.parse(init.body) });
    if (mode === 'happy') {
      return makeJsonResponse(200, {
        wishes: [
          {
            wish_id: 'w-101',
            revision: 1,
            key: 'small_base',
            label: '优先小底座',
            value: true,
            state: 'active',
            scope: 'gift',
            target_role: 2,
            source_kind: 'manual',
            expires_at: buildFutureIsoWithTz(14),
            allow: { ranking: true, explain: false, external_search: false, share_image: false },
          },
        ],
        sources: [{ topic: '床头空间', value: '床头柜比较窄', source: 9 }],
        options: [{ key: 'small_base', label: '优先小底座' }],
      });
    }
    if (mode === 'empty') {
      return makeJsonResponse(200, { wishes: [], sources: [], options: [] });
    }
    return makeJsonResponse(404, { detail: 'Not Found' });
  };

  let currentRole = 1;
  const snapshots = [];
  const store = createWishStore({
    fetchImpl,
    getRole: () => currentRole,
    onStateChange: (s) => snapshots.push(s),
  });

  // Happy path
  const r1 = await store.load();
  assert.equal(r1.ok, true);
  assert.equal(calls[0].url, '/api/wishes/list');
  assert.equal(calls[0].method, 'POST');
  assert.equal(calls[0].headers['X-NHB'], '1');
  assert.equal(calls[0].headers['Content-Type'], 'application/json');
  assert.deepEqual(calls[0].body, { role: 1 });
  assert.equal(store.getState().wishes.length, 1);
  assert.equal(store.getState().sources.length, 1);
  assert.equal(store.getState().unavailable, false);
  assert.equal(store.getState().loaded, true);

  // Snapshot immutability check
  const snap = store.getState();
  snap.wishes.push({ wish_id: 'mutated' });
  assert.equal(store.getState().wishes.length, 1);

  // Empty state
  mode = 'empty';
  const r2 = await store.load();
  assert.equal(r2.ok, true);
  assert.equal(store.getState().wishes.length, 0);
  assert.equal(store.getState().unavailable, false);

  // 404 service-not-upgraded: NEVER fakes success
  mode = '404';
  const r3 = await store.load();
  assert.equal(r3.ok, false);
  assert.equal(r3.status, 404);
  assert.equal(store.getState().unavailable, true);
  assert.equal(store.getState().loaded, true);
  assert.equal(store.getState().wishes.length, 0);
  assert.ok(snapshots.length >= 3);
});

test('wishStore.confirm supports manual, memory, and vision flows + reloads list on 200', async () => {
  const requests = [];
  let activeWishes = [];

  const fetchImpl = async (url, init) => {
    const body = JSON.parse(init.body);
    requests.push({ url, body, headers: init.headers });
    if (url === '/api/wishes/confirm') {
      const wid = `w-${requests.length}`;
      activeWishes = [
        ...activeWishes,
        {
          wish_id: wid,
          revision: (body.expected_revision || 0) + 1,
          key: body.key,
          label: '优先小底座',
          value: true,
          state: 'active',
          scope: body.scope,
          target_role: body.target_role,
          source_kind: body.analysis_id ? 'vision' : body.topic ? 'memory' : 'manual',
          expires_at: body.expires_at,
          allow: body.allow,
        },
      ];
      return makeJsonResponse(200, { wish_id: wid, revision: (body.expected_revision || 0) + 1, state: 'active' });
    }
    if (url === '/api/wishes/list') {
      return makeJsonResponse(200, { wishes: activeWishes, sources: [], options: [] });
    }
    return makeJsonResponse(404);
  };

  const store = createWishStore({ fetchImpl, getRole: () => 1 });
  const futureIso = buildFutureIsoWithTz(14);

  // 1. Manual confirm
  const c1 = await store.confirm(
    {
      key: 'small_base',
      value: true,
      confirmed: true,
      scope: 'gift',
      target_role: 2,
      expires_at: futureIso,
      expected_revision: 0,
      allow: { ranking: true, explain: false, external_search: false, share_image: false },
    },
    { eventId: 'wish-manual-1' },
  );
  assert.equal(c1.ok, true);
  assert.equal(requests[0].url, '/api/wishes/confirm');
  assert.equal(requests[0].headers['X-NHB'], '1');
  assert.equal(requests[0].body.expected_revision, 0);
  assert.equal(requests[0].body.event, 'wish-manual-1');
  assert.deepEqual(Object.keys(requests[0].body).sort(), Object.keys(WISHES_CONTRACT.confirm).sort());
  assert.equal(requests[1].url, '/api/wishes/list');
  assert.equal(store.getState().wishes.length, 1);

  // 2. Memory confirm (paired topic + source)
  const c2 = await store.confirm(
    {
      key: 'warm_light',
      value: true,
      confirmed: true,
      scope: 'gift',
      target_role: 2,
      expires_at: futureIso,
      expected_revision: 0,
      topic: '灯光习惯',
      source: 15,
      allow: { ranking: true, explain: true, external_search: false, share_image: false },
    },
    { eventId: 'wish-memory-1' },
  );
  assert.equal(c2.ok, true);
  assert.equal(requests[2].body.topic, '灯光习惯');
  assert.equal(requests[2].body.source, 15);
  assert.equal('analysis_id' in requests[2].body, false);

  // 3. Vision confirm (analysis_id + expected_revision >= 1, no topic/source)
  const c3 = await store.confirm(
    {
      key: 'small_base',
      value: true,
      confirmed: true,
      scope: 'one_gift',
      target_role: 2,
      expires_at: futureIso,
      analysis_id: 'vis-abc-123',
      expected_revision: 1,
      allow: { ranking: true, explain: false, external_search: false, share_image: false },
    },
    { eventId: 'wish-vision-1' },
  );
  assert.equal(c3.ok, true);
  assert.equal(requests[4].body.analysis_id, 'vis-abc-123');
  assert.equal(requests[4].body.expected_revision, 1);
  assert.equal('topic' in requests[4].body, false);
  assert.equal('source' in requests[4].body, false);
  assert.equal(store.getState().wishes.length, 3);
});

test('wishStore.confirm handles 409 conflicts (with auto-refresh), 403, 422, 503 retryable, and idempotent event reuse', async () => {
  const calls = [];
  const queue = [
    // 409 AMBIGUOUS_SCOPE -> triggers /api/wishes/list
    () => makeJsonResponse(409, { code: 'AMBIGUOUS_SCOPE', message: '请改为明确期限或稍后重试。' }),
    () => makeJsonResponse(200, { wishes: [], sources: [], options: [] }),
    // 403 FORBIDDEN
    () => makeJsonResponse(403, { code: 'FORBIDDEN', message: '无权访问此内容。' }),
    // 422 INVALID_REQUEST
    () => makeJsonResponse(422, { code: 'INVALID_REQUEST', message: '请核对内容、对象和时间。' }),
    // 503 retryable -> then retry with SAME eventId succeeds -> reloads list
    () => makeJsonResponse(503, { code: 'SERVICE_UNAVAILABLE', message: '服务暂不可用，请重试。' }),
    () => makeJsonResponse(200, { wish_id: 'w-retry-ok', revision: 1, state: 'active' }),
    () => makeJsonResponse(200, { wishes: [], sources: [], options: [] }),
  ];

  const fetchImpl = async (url, init) => {
    calls.push({ url, body: JSON.parse(init.body) });
    return queue.shift()();
  };

  const store = createWishStore({ fetchImpl, getRole: () => 1 });
  const baseDraft = {
    key: 'small_base',
    value: true,
    confirmed: true,
    scope: 'one_gift',
    target_role: 2,
    expires_at: buildFutureIsoWithTz(14),
    expected_revision: 0,
    allow: { ranking: true, explain: false, external_search: false, share_image: false },
  };

  // 409 AMBIGUOUS_SCOPE auto-refreshes list and keeps friendly message
  const r409 = await store.confirm(baseDraft, { eventId: 'evt-409' });
  assert.equal(r409.ok, false);
  assert.equal(r409.status, 409);
  assert.equal(r409.code, 'AMBIGUOUS_SCOPE');
  assert.equal(r409.retryable, false);
  assert.equal(calls[0].url, '/api/wishes/confirm');
  assert.equal(calls[1].url, '/api/wishes/list');
  assert.equal(store.getState().error, '请改为明确期限或稍后重试。');

  // 403 FORBIDDEN
  const r403 = await store.confirm({ ...baseDraft, scope: 'gift' }, { eventId: 'evt-403' });
  assert.equal(r403.ok, false);
  assert.equal(r403.status, 403);
  assert.equal(r403.code, 'FORBIDDEN');
  assert.equal(r403.retryable, false);

  // 422 INVALID_REQUEST
  const r422 = await store.confirm({ ...baseDraft, scope: 'gift' }, { eventId: 'evt-422' });
  assert.equal(r422.ok, false);
  assert.equal(r422.status, 422);
  assert.equal(r422.retryable, false);

  // 503 retryable, then retry same draft with SAME eventId
  const retryEventId = 'evt-idempotent-503';
  const r503 = await store.confirm({ ...baseDraft, scope: 'gift' }, { eventId: retryEventId });
  assert.equal(r503.ok, false);
  assert.equal(r503.status, 503);
  assert.equal(r503.retryable, true);

  const rRetryOk = await store.confirm({ ...baseDraft, scope: 'gift' }, { eventId: retryEventId });
  assert.equal(rRetryOk.ok, true);
  assert.equal(calls[4].body.event, retryEventId);
  assert.equal(calls[5].body.event, retryEventId);
  assert.deepEqual(calls[4].body, calls[5].body);
});

test('wishStore.revoke handles happy path (auto reload + lastRevokedWishId) and 409 STALE_REVISION auto refresh', async () => {
  const calls = [];
  const responses = [
    // Revoke happy path -> reloads list
    () => makeJsonResponse(200, { wish_id: 'w-del-1', revision: 2, state: 'revoked' }),
    () => makeJsonResponse(200, { wishes: [], sources: [], options: [] }),
    // Revoke 409 STALE_REVISION -> reloads list
    () => makeJsonResponse(409, { code: 'STALE_REVISION', message: '内容已改变，请刷新。', revision: 3 }),
    () => makeJsonResponse(200, { wishes: [], sources: [], options: [] }),
  ];

  const fetchImpl = async (url, init) => {
    calls.push({ url, body: JSON.parse(init.body) });
    return responses.shift()();
  };

  const store = createWishStore({ fetchImpl, getRole: () => 1 });
  const r1 = await store.revoke({ wish_id: 'w-del-1', revision: 1 }, { eventId: 'rev-1' });
  assert.equal(r1.ok, true);
  assert.equal(calls[0].url, '/api/wishes/revoke');
  assert.deepEqual(Object.keys(calls[0].body).sort(), Object.keys(WISHES_CONTRACT.revoke).sort());
  assert.deepEqual(calls[0].body, {
    role: 1,
    wish_id: 'w-del-1',
    expected_revision: 1,
    event: 'rev-1',
  });
  assert.equal(calls[1].url, '/api/wishes/list');
  assert.equal(store.getState().lastRevokedWishId, 'w-del-1');

  // 409 STALE_REVISION triggers list reload and surfaces refresh message
  const r2 = await store.revoke({ wish_id: 'w-stale', revision: 1 }, { eventId: 'rev-2' });
  assert.equal(r2.ok, false);
  assert.equal(r2.status, 409);
  assert.equal(r2.code, 'STALE_REVISION');
  assert.equal(calls[2].url, '/api/wishes/revoke');
  assert.equal(calls[3].url, '/api/wishes/list');
  assert.equal(store.getState().error, '内容已改变，请刷新。');
});

test('wishStore.resetForRole immediately clears state and discards late-resolving responses from previous role', async () => {
  let role = 1;
  const role1Deferred = deferred();
  const role2Deferred = deferred();

  const fetchImpl = async (_url, init) => {
    const body = JSON.parse(init.body);
    if (body.role === 1) return role1Deferred.promise;
    return role2Deferred.promise;
  };

  let stateNotifications = 0;
  const store = createWishStore({
    fetchImpl,
    getRole: () => role,
    onStateChange: () => {
      stateNotifications += 1;
    },
  });

  // Start slow load for role 1 (王奶奶)
  const p1 = store.load();

  // Immediately switch to role 2 (爸爸) before role 1 returns
  role = 2;
  store.resetForRole(2);
  assert.equal(store.getState().role, 2);
  assert.equal(store.getState().loaded, false);
  assert.deepEqual(store.getState().wishes, []);
  assert.deepEqual(store.getState().sources, []);
  assert.ok(stateNotifications >= 2);

  // Start load for role 2 and let role 2 resolve first
  const p2 = store.load();
  role2Deferred.resolve(
    makeJsonResponse(200, {
      wishes: [],
      sources: [{ topic: '爸爸隐私', value: '仅爸爸可见', source: 20 }],
      options: [],
    }),
  );
  await p2;
  assert.equal(store.getState().sources[0].topic, '爸爸隐私');

  // Now role 1's late response finally arrives — MUST BE DISCARDED!
  role1Deferred.resolve(
    makeJsonResponse(200, {
      wishes: [
        {
          wish_id: 'leaked-grandma-wish',
          revision: 1,
          key: 'small_base',
          label: '优先小底座',
          value: true,
          state: 'active',
          scope: 'gift',
          target_role: 2,
          source_kind: 'memory',
          expires_at: buildFutureIsoWithTz(14),
          allow: { ranking: true, explain: false, external_search: false, share_image: false },
        },
      ],
      sources: [{ topic: '奶奶隐私', value: '绝不可串号泄露', source: 10 }],
      options: [],
    }),
  );
  const lateRes = await p1;
  assert.equal(lateRes.ok, false);
  assert.equal(lateRes.stale, true);

  // Role 2 state must remain completely untouched
  assert.equal(store.getState().role, 2);
  assert.equal(store.getState().wishes.length, 0);
  assert.equal(store.getState().sources.length, 1);
  assert.equal(store.getState().sources[0].topic, '爸爸隐私');
});

test('wishStore.load discards out-of-order slower response for same role', async () => {
  const first = deferred();
  const second = deferred();
  let callCount = 0;

  const store = createWishStore({
    fetchImpl: () => {
      callCount += 1;
      return callCount === 1 ? first.promise : second.promise;
    },
    getRole: () => 1,
  });

  const p1 = store.load();
  const p2 = store.load();

  second.resolve(makeJsonResponse(200, { wishes: [], sources: [{ topic: '最新记忆', value: 'v2', source: 2 }], options: [] }));
  await p2;
  assert.equal(store.getState().sources[0].topic, '最新记忆');

  first.resolve(makeJsonResponse(200, { wishes: [], sources: [{ topic: '旧记忆', value: 'v1', source: 1 }], options: [] }));
  const oldResult = await p1;
  assert.equal(oldResult.stale, true);
  assert.equal(store.getState().sources[0].topic, '最新记忆');
});

// ---------------------------------------------------------------------------
// 4. createWishSectionRenderer: Strict DOM, 404, Modal, Retry Idempotency, Vision Prefill
// ---------------------------------------------------------------------------

test('wishSectionRenderer renders 404 unavailable without fake actions, empty state, and active cards without <article> or innerHTML', async () => {
  const doc = createStrictMockDocument();
  let mode = '404';
  const revokeCalls = [];

  const fetchImpl = async (url, init) => {
    const body = JSON.parse(init.body);
    if (url === '/api/wishes/list') {
      if (mode === '404') return makeJsonResponse(404);
      if (mode === 'empty') return makeJsonResponse(200, { wishes: [], sources: [], options: [] });
      return makeJsonResponse(200, {
        wishes: [
          {
            wish_id: 'w-render-1',
            revision: 2,
            key: 'small_base',
            label: '优先小底座 <script>alert(1)</script>',
            value: true,
            state: 'active',
            scope: 'gift',
            target_role: 2,
            source_kind: 'memory',
            expires_at: buildFutureIsoWithTz(14),
            allow: { ranking: true, explain: true, external_search: false, share_image: false },
          },
        ],
        sources: [{ topic: '书桌', value: '放不下大灯', source: 5 }],
        options: [{ key: 'small_base', label: '优先小底座' }],
      });
    }
    if (url === '/api/wishes/revoke') {
      revokeCalls.push(body);
      mode = 'empty';
      return makeJsonResponse(200, { wish_id: body.wish_id, revision: 3, state: 'revoked' });
    }
    return makeJsonResponse(404);
  };

  const store = createWishStore({ fetchImpl, getRole: () => 1 });
  let lastConfirm = null;
  let closed = 0;
  const changedEvents = [];

  const renderer = createWishSectionRenderer({
    wishStore: store,
    getRole: () => 1,
    getMembers: () => ['小满', '王奶奶', '爸爸'],
    modal: () => {},
    confirmAction: (title, body, go) => {
      lastConfirm = { title, body, go };
    },
    closeSheet: () => {
      closed += 1;
    },
    toast: () => {},
    onWishChanged: (ev) => changedEvents.push(ev),
    doc,
  });

  // 404 unavailable: hides action button, shows upgrade notice
  await store.load();
  const container = doc.createElement('div');
  renderer.renderWishesCard(container);
  assert.ok(container.byId('wishes-card'));
  assert.ok(container.byId('wishes-unavailable'));
  assert.equal(container.byId('open-wish-confirm-btn'), null);

  // Empty state: shows warm privacy message and add button
  mode = 'empty';
  await store.load();
  container.replaceChildren();
  renderer.renderWishesCard(container);
  assert.ok(container.byId('wishes-empty'));
  assert.ok(container.byId('open-wish-confirm-btn'));

  // Active list: verifies labels, pills, recipient, revision, revoke button, and zero <article>
  mode = 'active';
  await store.load();
  container.replaceChildren();
  renderer.renderWishesCard(container);
  const wishCard = container.find((n) => n.getAttribute('data-wish-id') === 'w-render-1');
  assert.ok(wishCard);
  assert.equal(wishCard.tagName, 'div');
  assert.ok(wishCard.textContent.includes('来自个人记忆'));
  assert.ok(wishCard.textContent.includes('爸爸'));
  assert.ok(wishCard.textContent.includes('期限内用于为我选礼'));
  assert.ok(wishCard.textContent.includes('排序：允许'));
  assert.ok(wishCard.textContent.includes('简短解释：允许'));
  assert.ok(wishCard.textContent.includes('联网搜索：关闭'));
  assert.ok(wishCard.textContent.includes('共享原图：禁止'));
  assert.ok(wishCard.textContent.includes('v2'));
  assert.ok(!doc.createdTags.includes('article'));

  // Revoke click flows through confirmAction -> POST /api/wishes/revoke -> reload
  const revokeBtn = wishCard.find((n) => n.getAttribute('data-revoke-wish') === 'w-render-1');
  assert.ok(revokeBtn);
  revokeBtn.click();
  assert.ok(lastConfirm);
  await lastConfirm.go();
  assert.equal(revokeCalls.length, 1);
  assert.equal(revokeCalls[0].wish_id, 'w-render-1');
  assert.equal(revokeCalls[0].expected_revision, 2);
  assert.equal(closed, 1);
  assert.equal(changedEvents[0].type, 'revoke');
});

test('openWishConfirmModal enforces confirmation gate, idempotent retry event reuse, field-change event regeneration, memory mode, and vision prefill', async () => {
  const doc = createStrictMockDocument();
  const confirmRequests = [];
  let nextConfirmStatus = 503;

  const fetchImpl = async (url, init) => {
    const body = JSON.parse(init.body);
    if (url === '/api/wishes/list') {
      return makeJsonResponse(200, {
        wishes: [],
        sources: [{ topic: '床头空间', value: '只能放小台灯', source: 11 }],
        options: [
          { key: 'small_base', label: '优先小底座' },
          { key: 'warm_light', label: '偏爱暖光' },
        ],
      });
    }
    if (url === '/api/wishes/confirm') {
      confirmRequests.push(body);
      if (nextConfirmStatus === 503) {
        return makeJsonResponse(503, { code: 'SERVICE_UNAVAILABLE', message: '服务暂不可用，请重试。' });
      }
      return makeJsonResponse(200, { wish_id: 'w-ok', revision: (body.expected_revision || 0) + 1, state: 'active' });
    }
    return makeJsonResponse(404);
  };

  const store = createWishStore({ fetchImpl, getRole: () => 1 });
  await store.load();

  let openedModalNodes = null;
  let sheetCloseCount = 0;
  const renderer = createWishSectionRenderer({
    wishStore: store,
    getRole: () => 1,
    getMembers: () => ['小满', '王奶奶', '爸爸'],
    modal: (_title, nodes) => {
      openedModalNodes = nodes[0];
    },
    confirmAction: () => {},
    closeSheet: () => {
      sheetCloseCount += 1;
    },
    toast: () => {},
    onWishChanged: () => {},
    doc,
  });

  // Open manual/memory modal
  renderer.openWishConfirmModal(null);
  assert.ok(openedModalNodes);

  const targetSel = openedModalNodes.byId('wish-target-role');
  const recipientValues = targetSel.children.map((o) => Number(o.value));
  assert.deepEqual(recipientValues, [0, 2]); // self (1) excluded!

  // Permission checkboxes locked per contract
  assert.equal(openedModalNodes.byId('wish-allow-ranking').checked, true);
  assert.equal(openedModalNodes.byId('wish-allow-ranking').disabled, true);
  assert.equal(openedModalNodes.byId('wish-allow-explain').checked, false);
  assert.equal(openedModalNodes.byId('wish-allow-explain').disabled, false);
  assert.equal(openedModalNodes.byId('wish-allow-ext').checked, false);
  assert.equal(openedModalNodes.byId('wish-allow-ext').disabled, true);
  assert.equal(openedModalNodes.byId('wish-allow-img').checked, false);
  assert.equal(openedModalNodes.byId('wish-allow-img').disabled, true);

  // Submit button disabled until #wish-confirmed is checked
  const submitBtn = openedModalNodes.byId('wish-confirm-submit');
  const confirmCb = openedModalNodes.byId('wish-confirmed');
  assert.equal(submitBtn.disabled, true);

  // Switch to memory mode and verify privacy note
  openedModalNodes.byId('wish-mode-memory').click();
  const memPanel = openedModalNodes.byId('wish-memory-panel');
  assert.equal(memPanel.hidden, false);
  assert.ok(memPanel.textContent.includes('以下记忆仅你自己可见'));

  // Check confirmation -> submit hits 503 -> modal stays open + inline error shown
  confirmCb.checked = true;
  confirmCb.triggerChange();
  assert.equal(submitBtn.disabled, false);

  await submitBtn.click();
  assert.equal(confirmRequests.length, 1);
  assert.equal(sheetCloseCount, 0);
  const errEl = openedModalNodes.byId('wish-modal-error');
  assert.equal(errEl.hidden, false);
  assert.equal(errEl.textContent, '服务暂不可用，请重试。');
  assert.equal(confirmRequests[0].topic, '床头空间');
  assert.equal(confirmRequests[0].source, 11);
  assert.equal(confirmRequests[0].expected_revision, 0);

  // Retry exact same submission WITHOUT changing fields -> MUST reuse exact same event & expires_at
  await submitBtn.click();
  assert.equal(confirmRequests.length, 2);
  assert.equal(confirmRequests[1].event, confirmRequests[0].event);
  assert.equal(confirmRequests[1].expires_at, confirmRequests[0].expires_at);

  // Change allow.explain -> MUST regenerate a fresh event ID and succeed when server returns 200
  const explainCb = openedModalNodes.byId('wish-allow-explain');
  explainCb.checked = true;
  explainCb.triggerChange();
  nextConfirmStatus = 200;

  await submitBtn.click();
  assert.equal(confirmRequests.length, 3);
  assert.notEqual(confirmRequests[2].event, confirmRequests[1].event);
  assert.equal(confirmRequests[2].allow.explain, true);
  assert.equal(sheetCloseCount, 1);

  // Cancel button closes without sending request
  renderer.openWishConfirmModal(null);
  openedModalNodes.byId('wish-confirm-cancel').click();
  assert.equal(confirmRequests.length, 3);
  assert.equal(sheetCloseCount, 2);

  // Vision prefill modal: omits topic/source, sends analysis_id + expected_revision >= 1
  renderer.openWishConfirmModal({
    analysis_id: 'vision-777',
    expected_revision: 1,
    key: 'small_base',
    observations: ['台面偏窄'],
    unknown: ['具体厘米尺寸'],
  });
  assert.ok(openedModalNodes.textContent.includes('台面偏窄'));
  assert.ok(openedModalNodes.textContent.includes('具体厘米尺寸'));
  assert.equal(openedModalNodes.byId('wish-mode-memory'), null);

  const visConfirm = openedModalNodes.byId('wish-confirmed');
  visConfirm.checked = true;
  visConfirm.triggerChange();
  await openedModalNodes.byId('wish-confirm-submit').click();

  assert.equal(confirmRequests.length, 4);
  assert.equal(confirmRequests[3].analysis_id, 'vision-777');
  assert.equal(confirmRequests[3].expected_revision, 1);
  assert.equal('topic' in confirmRequests[3], false);
  assert.equal('source' in confirmRequests[3], false);
});

test('wishStore sanitizes server/network errors and discards late confirm/revoke after role switch', async () => {
  let role = 1;
  const confirmGate = deferred();
  const revokeGate = deferred();

  let callIdx = 0;
  const fetchImpl = async (url) => {
    callIdx += 1;
    if (url === '/api/wishes/list' && callIdx === 1) {
      return makeJsonResponse(500, {
        code: 'INTERNAL',
        message: 'Traceback (most recent call last): sqlite3.OperationalError: secret path',
      });
    }
    if (url === '/api/wishes/list' && callIdx === 2) {
      throw new Error('ECONNREFUSED 127.0.0.1:8765 internal stack');
    }
    if (url === '/api/wishes/confirm') return confirmGate.promise;
    if (url === '/api/wishes/revoke') return revokeGate.promise;
    return makeJsonResponse(200, { wishes: [], sources: [], options: [] });
  };

  const store = createWishStore({ fetchImpl, getRole: () => role });

  // 500 traceback must NEVER be echoed to UI
  const r500 = await store.load();
  assert.equal(r500.ok, false);
  assert.equal(r500.status, 500);
  assert.ok(!store.getState().error.includes('Traceback'));
  assert.ok(!store.getState().error.includes('sqlite'));

  // Network error must NEVER echo raw error message
  const rNet = await store.load();
  assert.equal(rNet.ok, false);
  assert.equal(rNet.retryable, true);
  assert.ok(!store.getState().error.includes('ECONNREFUSED'));

  // Start confirm + revoke on role 1, switch to role 0 mid-flight -> late responses discarded
  const pConfirm = store.confirm(
    {
      key: 'small_base',
      value: true,
      confirmed: true,
      scope: 'gift',
      target_role: 2,
      expires_at: buildFutureIsoWithTz(14),
      expected_revision: 0,
      allow: { ranking: true, explain: false, external_search: false, share_image: false },
    },
    { eventId: 'evt-late-confirm' },
  );
  const pRevoke = store.revoke({ wish_id: 'w-late', revision: 1 }, { eventId: 'evt-late-revoke' });

  role = 0;
  store.resetForRole(0);

  confirmGate.resolve(makeJsonResponse(200, { wish_id: 'w-late-new', revision: 1, state: 'active' }));
  revokeGate.resolve(makeJsonResponse(200, { wish_id: 'w-late', revision: 2, state: 'revoked' }));

  const resConfirm = await pConfirm;
  const resRevoke = await pRevoke;
  assert.equal(resConfirm.stale, true);
  assert.equal(resRevoke.stale, true);
  assert.equal(store.getState().role, 0);
  assert.equal(store.getState().lastRevokedWishId, '');
});

