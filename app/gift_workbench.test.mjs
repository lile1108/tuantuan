import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, resolve } from 'node:path';

import {
  GIFT_CATEGORIES,
  GIFT_STATE_LABELS,
  VISION_MAX_BYTES,
  VISION_MAX_LONG_EDGE,
  VISION_ALLOWED_MIMES,
  formatFen,
  describeShipping,
  isSafeExternalHttpUrl,
  buildPlatformSearchLinks,
  buildFutureDateYmd,
  validateVisionImageMeta,
  computeConstraintChanges,
  preprocessImageFileForVision,
  createGiftWorkbenchStore,
  createGiftWorkbenchRenderer,
} from './family_features.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = dirname(__filename);
const FIXTURE_PATH = resolve(__dirname, '../docs/团团接口约定/gifts.v1.json');
const FIXTURE_DATA = JSON.parse(readFileSync(FIXTURE_PATH, 'utf8'));
const SCENARIO_BY_ID = new Map(FIXTURE_DATA.scenarios.map((s) => [s.id, s]));
const EXERCISED_SCENARIOS = new Set();

function takeScenario(id) {
  const sc = SCENARIO_BY_ID.get(id);
  assert.ok(sc, `Missing scenario ${id} in gifts.v1.json`);
  EXERCISED_SCENARIOS.add(id);
  return sc;
}

function makeJsonResponse(status, body) {
  return {
    status,
    ok: status >= 200 && status < 300,
    headers: new Map([
      ['content-type', 'application/json'],
      ['cache-control', 'no-store'],
    ]),
    async json() {
      return structuredClone(body);
    },
  };
}

function createQueueFetch(entries) {
  const queue = [...entries];
  const calls = [];
  const fetchImpl = async (url, init = {}) => {
    const parsedBody = init.body ? JSON.parse(init.body) : null;
    calls.push({ url, method: init.method, headers: init.headers || {}, body: parsedBody });
    const next = queue.shift();
    if (!next) {
      throw new Error(`Unexpected fetch call #${calls.length} to ${url}`);
    }
    if (typeof next === 'function') {
      return await next({ url, init, body: parsedBody, calls });
    }
    if (next.expectPath) {
      assert.equal(url, next.expectPath, `Expected path ${next.expectPath}, got ${url}`);
    }
    assert.equal(init.method, 'POST');
    assert.equal(init.headers?.['X-NHB'], '1');
    if (next.delayMs) {
      await new Promise((r) => setTimeout(r, next.delayMs));
    }
    return makeJsonResponse(next.status, next.response);
  };
  return { fetchImpl, calls };
}

function createFakeDom() {
  class FakeNode {
    constructor(tagName) {
      this.tagName = String(tagName || 'DIV').toUpperCase();
      this.id = '';
      this.className = '';
      this.textContent = '';
      this.value = '';
      this.type = '';
      this.name = '';
      this.checked = false;
      this.disabled = false;
      this.hidden = false;
      this.open = false;
      this.src = '';
      this.alt = '';
      this.loading = '';
      this.dataset = {};
      this.attributes = new Map();
      this.childNodes = [];
      this.parentNode = null;
      this.onclick = null;
      this.onchange = null;
      this.oninput = null;
      this.files = [];
    }
    setAttribute(k, v) {
      this.attributes.set(k, String(v));
    }
    getAttribute(k) {
      return this.attributes.get(k) ?? null;
    }
    append(...nodes) {
      for (const n of nodes) {
        if (!n) continue;
        n.parentNode = this;
        this.childNodes.push(n);
      }
    }
    replaceChildren(...nodes) {
      for (const c of this.childNodes) c.parentNode = null;
      this.childNodes = [];
      this.append(...nodes);
    }
    remove() {
      if (!this.parentNode) return;
      const idx = this.parentNode.childNodes.indexOf(this);
      if (idx >= 0) this.parentNode.childNodes.splice(idx, 1);
      this.parentNode = null;
    }
    walk(fn) {
      fn(this);
      for (const c of this.childNodes) c.walk(fn);
    }
    querySelector(sel) {
      let found = null;
      this.walk((n) => {
        if (found) return;
        if (n === this) return;
        if (sel.startsWith('#') && n.id === sel.slice(1)) found = n;
        else if (sel.startsWith('.') && n.className.split(/\s+/).includes(sel.slice(1))) found = n;
        else if (n.tagName === sel.toUpperCase()) found = n;
      });
      return found;
    }
    querySelectorAll(sel) {
      const out = [];
      this.walk((n) => {
        if (n === this) return;
        if (sel.startsWith('#') && n.id === sel.slice(1)) out.push(n);
        else if (sel.startsWith('.') && n.className.split(/\s+/).includes(sel.slice(1))) out.push(n);
        else if (n.tagName === sel.toUpperCase()) out.push(n);
      });
      return out;
    }
    allText() {
      const parts = [];
      this.walk((n) => {
        if (n.textContent) parts.push(n.textContent);
      });
      return parts.join('\n');
    }
  }

  const fakeDocument = {
    createElement(tag) {
      return new FakeNode(tag);
    },
  };
  return { FakeNode, fakeDocument };
}

const SAMPLE_PNG_B64 = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]).toString('base64');

// =========================================================================
// 1. Constants & Pure Helpers
// =========================================================================

test('constants match backend gift_planner categories, states, and vision caps', () => {
  assert.deepEqual(Object.keys(GIFT_CATEGORIES).sort(), ['bottle', 'custom', 'reading_lamp']);
  assert.equal(GIFT_CATEGORIES.reading_lamp.label, '阅读灯');
  assert.deepEqual([...GIFT_CATEGORIES.reading_lamp.requiredKeys], ['rechargeable']);
  assert.deepEqual([...GIFT_CATEGORIES.reading_lamp.excludeMounts], ['clip', 'desk']);
  assert.deepEqual(
    [...GIFT_CATEGORIES.reading_lamp.preferredKeys],
    ['warm_light', 'small_base', 'physical_button'],
  );
  assert.equal(GIFT_CATEGORIES.bottle.label, '随行水杯');
  assert.deepEqual([...GIFT_CATEGORIES.bottle.requiredKeys], ['leakproof']);
  assert.deepEqual([...GIFT_CATEGORIES.bottle.preferredKeys], ['lightweight', 'insulated']);

  for (const st of ['draft', 'waiting', 'ready', 'replan_required', 'no_match', 'cancelled', 'expired']) {
    assert.ok(typeof GIFT_STATE_LABELS[st] === 'string' && GIFT_STATE_LABELS[st].length > 0);
  }
  assert.equal(VISION_MAX_BYTES, 5 * 1024 * 1024);
  assert.equal(VISION_MAX_LONG_EDGE, 1280);
  assert.deepEqual([...VISION_ALLOWED_MIMES], ['image/jpeg', 'image/png', 'image/webp']);
});

test('formatFen formats integer CNY fen and guards invalid inputs', () => {
  assert.equal(formatFen(19900), '¥199.00');
  assert.equal(formatFen(0), '¥0.00');
  assert.equal(formatFen(15950), '¥159.50');
  assert.equal(formatFen(null), '价格待核实');
  assert.equal(formatFen(undefined), '价格待核实');
  assert.equal(formatFen(-100), '价格待核实');
  assert.equal(formatFen(12.5), '价格待核实');
  assert.equal(formatFen(NaN), '价格待核实');
  assert.equal(formatFen('19900'), '价格待核实');
});

test('describeShipping handles known shipping and NEVER claims unknown shipping fits budget', () => {
  const free = describeShipping(0, 15900, true);
  assert.equal(free.known, true);
  assert.equal(free.totalFen, 15900);
  assert.match(free.text, /免运费/);
  assert.match(free.text, /¥159\.00/);

  const paid = describeShipping(1200, 15900, true);
  assert.equal(paid.known, true);
  assert.equal(paid.totalFen, 17100);
  assert.match(paid.text, /¥12\.00/);
  assert.match(paid.text, /¥171\.00/);

  const unknown = describeShipping(null, 15900, true);
  assert.equal(unknown.known, false);
  assert.equal(unknown.totalFen, null);
  assert.match(unknown.text, /运费未知/);
  assert.match(unknown.text, /暂不能断言含运费总价符合预算/);
  assert.doesNotMatch(unknown.text, /总价已达标|含运费总价 ¥/);
});

test('isSafeExternalHttpUrl allows only https:// and rejects dangerous schemes', () => {
  assert.equal(isSafeExternalHttpUrl('https://shop.example.com/item/123'), true);
  assert.equal(isSafeExternalHttpUrl('javascript:alert(1)'), false);
  assert.equal(isSafeExternalHttpUrl('JAVASCRIPT:void(0)'), false);
  assert.equal(isSafeExternalHttpUrl('http://shop.example.com/item/123'), false);
  assert.equal(isSafeExternalHttpUrl('data:text/html,<script>alert(1)</script>'), false);
  assert.equal(isSafeExternalHttpUrl('//evil.example.com/a'), false);
  assert.equal(isSafeExternalHttpUrl(''), false);
  assert.equal(isSafeExternalHttpUrl(null), false);
  assert.equal(isSafeExternalHttpUrl(undefined), false);
});

test('buildFutureDateYmd computes dynamic local future YYYY-MM-DD', () => {
  const baseMs = new Date(2026, 11, 26, 10, 0, 0).getTime(); // 2026-12-26 local
  assert.equal(buildFutureDateYmd(14, baseMs), '2027-01-09');
  const todayDefault = buildFutureDateYmd();
  assert.match(todayDefault, /^\d{4}-\d{2}-\d{2}$/);
  assert.ok(todayDefault > '2026-01-01');
});

test('validateVisionImageMeta rejects HEIC, SVG, empty, and >5 MiB images', () => {
  assert.equal(validateVisionImageMeta({ sizeBytes: 1024, mime: 'image/jpeg' }).ok, true);
  assert.equal(validateVisionImageMeta({ sizeBytes: VISION_MAX_BYTES, mime: 'image/png' }).ok, true);
  assert.equal(validateVisionImageMeta({ sizeBytes: 2048, mime: 'image/webp' }).ok, true);

  const heic = validateVisionImageMeta({ sizeBytes: 1024, mime: 'image/heic' });
  assert.equal(heic.ok, false);
  assert.match(heic.message, /HEIC/);
  assert.match(heic.message, /手动/);

  const heif = validateVisionImageMeta({ sizeBytes: 1024, mime: 'image/heif' });
  assert.equal(heif.ok, false);

  const svg = validateVisionImageMeta({ sizeBytes: 1024, mime: 'image/svg+xml' });
  assert.equal(svg.ok, false);
  assert.match(svg.message, /SVG/);

  const tooBig = validateVisionImageMeta({ sizeBytes: VISION_MAX_BYTES + 1, mime: 'image/jpeg' });
  assert.equal(tooBig.ok, false);
  assert.equal(tooBig.code, 'IMAGE_TOO_LARGE');
  assert.match(tooBig.message, /5 MiB/);

  const zero = validateVisionImageMeta({ sizeBytes: 0, mime: 'image/jpeg' });
  assert.equal(zero.ok, false);
});

test('computeConstraintChanges produces clear Chinese diffs', () => {
  const diffs = computeConstraintChanges(
    {
      budget_fen: 30000,
      required: { rechargeable: true, mount_excluded: [] },
      preferred: { warm_light: true, physical_button: true },
    },
    {
      budget_fen: 20000,
      required: { rechargeable: true, mount_excluded: ['clip'] },
      preferred: { warm_light: true, physical_button: false, small_base: true },
    },
  );
  assert.ok(diffs.includes('预算：¥300.00 → ¥200.00'));
  assert.ok(diffs.includes('排除款式：新增 不要夹式'));
  assert.ok(diffs.includes('偏好条件：取消 偏爱实体按键'));
  assert.ok(diffs.includes('偏好条件：新增 优先小底座'));
});

test('preprocessImageFileForVision gracefully rejects in Node without DOM and rejects bad MIME first', async () => {
  await assert.rejects(
    () => preprocessImageFileForVision({ size: 1024, type: 'image/heic' }),
    (err) => err.code === 'UNSUPPORTED_FORMAT',
  );
  await assert.rejects(
    () => preprocessImageFileForVision({ size: 1024, type: 'image/jpeg' }),
    (err) => err.code === 'BROWSER_ONLY',
  );
});

// =========================================================================
// 2. All 20 Fixture Scenarios from docs/团团接口约定/gifts.v1.json
// =========================================================================

test('Scenario group A: create -> plan -> analyze -> confirm -> revise -> trace -> open_disabled', async () => {
  const scCreate = takeScenario('create');
  const scPlan = takeScenario('plan');
  const scAnalyze = takeScenario('analyze');
  const scConfirm = takeScenario('confirm');
  const scRevise = takeScenario('revise');
  const scTrace = takeScenario('trace');
  const scOpenDisabled = takeScenario('open_disabled');

  let role = 2;
  const { fetchImpl, calls } = createQueueFetch([
    { expectPath: scCreate.path, status: scCreate.status, response: scCreate.response },
    { expectPath: scPlan.path, status: scPlan.status, response: scPlan.response },
    { expectPath: scAnalyze.path, status: scAnalyze.status, response: scAnalyze.response },
    { expectPath: scConfirm.path, status: scConfirm.status, response: scConfirm.response },
    { expectPath: scRevise.path, status: scRevise.status, response: scRevise.response },
    { expectPath: scTrace.path, status: scTrace.status, response: scTrace.response },
    { expectPath: scOpenDisabled.path, status: scOpenDisabled.status, response: scOpenDisabled.response },
  ]);

  const dadStore = createGiftWorkbenchStore({ fetchImpl, getRole: () => role });

  // 1. create
  const rCreate = await dadStore.createTask(
    {
      recipient_role: scCreate.request.recipient_role,
      goal: scCreate.request.goal,
      deadline: scCreate.request.deadline,
      timezone: scCreate.request.timezone,
      budget_fen: scCreate.request.budget_fen,
      include_shipping: scCreate.request.include_shipping,
      category: scCreate.request.category,
      required: scCreate.request.required,
      preferred: scCreate.request.preferred,
    },
    { eventId: scCreate.request.event },
  );
  assert.equal(rCreate.ok, true);
  assert.equal(dadStore.state.activeTask.task_id, 'gift-01');
  assert.equal(dadStore.state.activeTask.revision, 1);
  assert.equal(dadStore.state.activeTask.state, 'draft');
  assert.deepEqual(calls[0].body, scCreate.request);

  // 2. plan (E before B, F in pending)
  const rPlan = await dadStore.planTask('gift-01', { eventId: scPlan.request.event });
  assert.equal(rPlan.ok, true);
  assert.equal(dadStore.state.activeTask.revision, 2);
  assert.equal(dadStore.state.activeTask.state, 'ready');
  assert.deepEqual(
    dadStore.state.activeTask.candidates.map((c) => c.sku),
    ['E', 'B'],
  );
  assert.deepEqual(
    dadStore.state.activeTask.pending.map((p) => p.sku),
    ['F'],
  );
  assert.deepEqual(calls[1].body, scPlan.request);

  // 3. Grandma analyzes photo (separate store / role 1; NEVER sends fixture_image!)
  role = 1;
  const grandmaStore = createGiftWorkbenchStore({ fetchImpl, getRole: () => role });
  const rAnalyze = await grandmaStore.analyzeVision(
    {
      purpose: 'gift',
      image_b64: SAMPLE_PNG_B64,
      mime: 'image/png',
      processing_confirmed: true,
      save: false,
    },
    { eventId: scAnalyze.request.event },
  );
  assert.equal(rAnalyze.ok, true);
  assert.equal(grandmaStore.state.stagedVision.analysis_id, 'view-01');
  assert.equal(grandmaStore.state.stagedVision.revision, 1);
  assert.equal(grandmaStore.state.stagedVision.questions[0].key, 'small_base');
  assert.equal('fixture_image' in calls[2].body, false, 'Production request must NEVER include fixture_image');
  assert.equal(calls[2].body.processing_confirmed, true);
  assert.equal(calls[2].body.save, false);
  assert.equal(calls[2].body.image_b64, SAMPLE_PNG_B64);

  // 4. Confirm wish from stagedVision (verify exact scenario contract)
  const confirmPayload = {
    role: 1,
    event: scConfirm.request.event,
    expected_revision: grandmaStore.state.stagedVision.revision,
    analysis_id: grandmaStore.state.stagedVision.analysis_id,
    key: grandmaStore.state.stagedVision.questions[0].key,
    value: true,
    confirmed: true,
    scope: 'one_gift',
    target_role: 2,
    expires_at: scConfirm.request.expires_at,
    allow: {
      ranking: true,
      explain: false,
      external_search: false,
      share_image: false,
    },
  };
  assert.deepEqual(confirmPayload, scConfirm.request);
  const confirmRes = await fetchImpl('/api/wishes/confirm', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'X-NHB': '1' },
    body: JSON.stringify(confirmPayload),
  });
  const confirmJson = await confirmRes.json();
  assert.equal(confirmJson.wish_id, 'wish-01');
  assert.equal(confirmJson.state, 'active');

  // 5. Dad revises with refresh_preferences -> B now before E (minimal disclosure!)
  role = 2;
  const rRevise = await dadStore.reviseTask(
    'gift-01',
    { refresh_preferences: true },
    { eventId: scRevise.request.event },
  );
  assert.equal(rRevise.ok, true);
  assert.equal(dadStore.state.activeTask.revision, 3);
  assert.deepEqual(
    dadStore.state.activeTask.candidates.map((c) => c.sku),
    ['B', 'E'],
  );
  assert.deepEqual(calls[4].body, scRevise.request);
  // Minimal disclosure: Dad's task never mentions wish_id or room description
  const dadSerialized = JSON.stringify(dadStore.state.activeTask);
  assert.equal(dadSerialized.includes('wish-01'), false);
  assert.equal(dadSerialized.includes('桌面可见'), false);

  // 6. trace
  const rTrace = await dadStore.loadTrace('gift-01', null);
  assert.equal(rTrace.ok, true);
  assert.equal(dadStore.state.traceEvents.length, 2);
  assert.deepEqual(
    dadStore.state.traceEvents.map((e) => [e.step, e.status, e.revision]),
    [
      ['filter', 'completed', 3],
      ['rank', 'completed', 3],
    ],
  );
  assert.deepEqual(calls[5].body, scTrace.request);

  // 7a. open_disabled — client-side block when fixture mode (does not even hit network)
  const callsBeforeClientBlock = calls.length;
  const rClientBlocked = await dadStore.openCandidate('gift-01', 'item-B');
  assert.equal(rClientBlocked.ok, false);
  assert.equal(rClientBlocked.blocked, true);
  assert.equal(rClientBlocked.code, 'FIXTURE_ONLY');
  assert.equal(calls.length, callsBeforeClientBlock);

  // 7b. open_disabled — server check via forceServerCheck returns 403 FIXTURE_ONLY
  const rServerBlocked = await dadStore.openCandidate('gift-01', 'item-B', {
    eventId: scOpenDisabled.request.event,
    forceServerCheck: true,
  });
  assert.equal(rServerBlocked.ok, false);
  assert.equal(rServerBlocked.blocked, true);
  assert.equal(rServerBlocked.status, 403);
  assert.equal(rServerBlocked.code, 'FIXTURE_ONLY');
  assert.deepEqual(calls[6].body, scOpenDisabled.request);
});

test('Scenario group B: revoke -> invalidated -> stale -> replan -> empty -> cancel', async () => {
  const scRevise = takeScenario('revise');
  const scRevoke = takeScenario('revoke');
  const scInvalidated = takeScenario('invalidated');
  const scStale = takeScenario('stale');
  const scReplan = takeScenario('replan');
  const scEmpty = takeScenario('empty');
  const scCancel = takeScenario('cancel');

  let role = 2;
  const { fetchImpl, calls } = createQueueFetch([
    { expectPath: '/api/gifts/status', status: 200, response: scRevise.response }, // seed rev 3
    { expectPath: scRevoke.path, status: scRevoke.status, response: scRevoke.response },
    { expectPath: scStale.path, status: scStale.status, response: scStale.response },
    { expectPath: scInvalidated.path, status: scInvalidated.status, response: scInvalidated.response },
    { expectPath: scReplan.path, status: scReplan.status, response: scReplan.response },
    { expectPath: scEmpty.path, status: scEmpty.status, response: scEmpty.response },
    { expectPath: scCancel.path, status: scCancel.status, response: scCancel.response },
  ]);

  const dadStore = createGiftWorkbenchStore({ fetchImpl, getRole: () => role });
  await dadStore.refreshStatus('gift-01');
  assert.equal(dadStore.state.activeTask.revision, 3);
  assert.equal(dadStore.state.activeTask.candidates.length, 2);

  // Grandma revokes wish-01
  const revokeRes = await fetchImpl(scRevoke.path, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'X-NHB': '1' },
    body: JSON.stringify(scRevoke.request),
  });
  const revokeJson = await revokeRes.json();
  assert.equal(revokeJson.state, 'revoked');
  assert.equal(revokeJson.revision, 3);

  // Dad attempts open with stale revision 3 -> 409 STALE_REVISION clears candidates immediately!
  const rStale = await dadStore.openCandidate('gift-01', 'item-B', {
    eventId: scStale.request.event,
    forceServerCheck: true,
  });
  assert.equal(rStale.ok, false);
  assert.equal(rStale.status, 409);
  assert.equal(rStale.code, 'STALE_REVISION');
  assert.equal(dadStore.state.activeTask.revision, 4);
  assert.deepEqual(dadStore.state.activeTask.candidates, []);
  assert.deepEqual(dadStore.state.activeTask.pending, []);
  assert.deepEqual(calls[2].body, scStale.request);

  // Dad checks status -> invalidated rev 4 replan_required with empty candidates & pending
  const rInv = await dadStore.refreshStatus('gift-01');
  assert.equal(rInv.ok, true);
  assert.equal(dadStore.state.activeTask.revision, 4);
  assert.equal(dadStore.state.activeTask.state, 'replan_required');
  assert.deepEqual(dadStore.state.activeTask.candidates, []);
  assert.deepEqual(dadStore.state.activeTask.pending, []);

  // Replan at rev 4 -> rev 5, E restored before B!
  const rReplan = await dadStore.planTask('gift-01', { eventId: scReplan.request.event });
  assert.equal(rReplan.ok, true);
  assert.equal(dadStore.state.activeTask.revision, 5);
  assert.equal(dadStore.state.activeTask.state, 'ready');
  assert.deepEqual(
    dadStore.state.activeTask.candidates.map((c) => c.sku),
    ['E', 'B'],
  );
  assert.deepEqual(calls[4].body, scReplan.request);

  // Revise budget down to 100 yuan -> no_match, candidates cleared, diff recorded
  const rEmpty = await dadStore.reviseTask(
    'gift-01',
    { budget_fen: 10000 },
    { eventId: scEmpty.request.event },
  );
  assert.equal(rEmpty.ok, true);
  assert.equal(dadStore.state.activeTask.revision, 6);
  assert.equal(dadStore.state.activeTask.state, 'no_match');
  assert.deepEqual(dadStore.state.activeTask.candidates, []);
  assert.deepEqual(dadStore.state.activeTask.pending, []);
  assert.match(dadStore.state.activeTask.message, /预算内没有匹配项/);
  assert.ok(dadStore.state.lastDiff.some((d) => d.includes('¥300.00 → ¥100.00')));
  assert.deepEqual(calls[5].body, scEmpty.request);

  // Cancel task -> rev 7 cancelled, empty cards
  const rCancel = await dadStore.cancelTask('gift-01', { eventId: scCancel.request.event });
  assert.equal(rCancel.ok, true);
  assert.equal(dadStore.state.activeTask.revision, 7);
  assert.equal(dadStore.state.activeTask.state, 'cancelled');
  assert.deepEqual(dadStore.state.activeTask.candidates, []);
  assert.deepEqual(dadStore.state.activeTask.pending, []);
  assert.deepEqual(calls[6].body, scCancel.request);
});

test('Scenario group C: price_changed removes overpriced item-B and shows only item-E', async () => {
  const scRevise = takeScenario('revise');
  const scPrice = takeScenario('price_changed');

  const { fetchImpl, calls } = createQueueFetch([
    { expectPath: '/api/gifts/status', status: 200, response: scRevise.response },
    { expectPath: scPrice.path, status: scPrice.status, response: scPrice.response },
  ]);

  const store = createGiftWorkbenchStore({ fetchImpl, getRole: () => 2 });
  await store.refreshStatus('gift-01');
  assert.deepEqual(
    store.state.activeTask.candidates.map((c) => c.candidate_id),
    ['item-B', 'item-E'],
  );

  const res = await store.openCandidate('gift-01', 'item-B', {
    eventId: scPrice.request.event,
    forceServerCheck: true,
  });
  assert.equal(res.ok, false);
  assert.equal(res.blocked, true);
  assert.equal(res.status, 409);
  assert.equal(res.code, 'PRICE_CHANGED');
  assert.equal(store.state.activeTask.revision, 4);
  assert.deepEqual(
    store.state.activeTask.candidates.map((c) => c.candidate_id),
    ['item-E'],
  );
  assert.equal(store.state.priceAlert.candidateId, 'item-B');
  assert.equal(store.state.priceAlert.priceFen, 31900);
  assert.deepEqual(calls[1].body, scPrice.request);
});

test('Scenario group D: waiting + answer, compare, image_error, denied, search_error', async () => {
  const scWaiting = takeScenario('waiting');
  const scAnswer = takeScenario('answer');
  const scCompare = takeScenario('compare');
  const scImageErr = takeScenario('image_error');
  const scDenied = takeScenario('denied');
  const scSearchErr = takeScenario('search_error');

  let role = 2;
  const { fetchImpl, calls } = createQueueFetch([
    { expectPath: scWaiting.path, status: scWaiting.status, response: scWaiting.response },
    { expectPath: scAnswer.path, status: scAnswer.status, response: scAnswer.response },
    { expectPath: scCompare.path, status: scCompare.status, response: scCompare.response },
    { expectPath: scImageErr.path, status: scImageErr.status, response: scImageErr.response },
    { expectPath: scDenied.path, status: scDenied.status, response: scDenied.response },
    { expectPath: scSearchErr.path, status: scSearchErr.status, response: scSearchErr.response },
  ]);

  // waiting (Dad sees waiting state, zero candidates)
  const dadStore = createGiftWorkbenchStore({ fetchImpl, getRole: () => role });
  const rWait = await dadStore.refreshStatus('gift-02');
  assert.equal(rWait.ok, true);
  assert.equal(dadStore.state.activeTask.state, 'waiting');
  assert.equal(dadStore.state.activeTask.message, '有条件待确认');
  assert.deepEqual(dadStore.state.activeTask.candidates, []);

  // answer (Grandma skips invitation ask-02)
  role = 1;
  const grandmaStore = createGiftWorkbenchStore({ fetchImpl, getRole: () => role });
  const rAns = await grandmaStore.answerInvitation(
    scAnswer.request.invitation_id,
    scAnswer.request.expected_revision,
    scAnswer.request.decision,
    {},
    { eventId: scAnswer.request.event },
  );
  assert.equal(rAns.ok, true);
  assert.equal(grandmaStore.state.invitationResult.state, 'skipped');
  assert.equal(grandmaStore.state.invitationResult.revision, 2);
  assert.deepEqual(calls[1].body, scAnswer.request);

  // compare (Grandma confirms same object & old->new order + processing_confirmed)
  const rCmp = await grandmaStore.compareVision(
    {
      asset_ids: scCompare.request.asset_ids,
      same_object_confirmed: true,
      processing_confirmed: true,
    },
    { eventId: scCompare.request.event },
  );
  assert.equal(rCmp.ok, true);
  assert.deepEqual(grandmaStore.state.compareResult.observations, ['第二张能看见更多叶片']);
  assert.deepEqual(grandmaStore.state.compareResult.unknown, ['实际高度变化']);
  assert.equal(calls[2].body.same_object_confirmed, true);
  assert.equal(calls[2].body.processing_confirmed, true);
  assert.deepEqual(calls[2].body.asset_ids, ['plant-old', 'plant-new']);

  // image_error (422 IMAGE_UNCLEAR)
  const rImgErr = await grandmaStore.analyzeVision(
    {
      purpose: 'gift',
      image_b64: SAMPLE_PNG_B64,
      mime: 'image/png',
      processing_confirmed: true,
      save: false,
    },
    { eventId: scImageErr.request.event },
  );
  assert.equal(rImgErr.ok, false);
  assert.equal(rImgErr.status, 422);
  assert.equal(rImgErr.code, 'IMAGE_UNCLEAR');
  assert.equal(grandmaStore.state.stagedVision, null);
  assert.equal(grandmaStore.state.visionError.canManualFallback, true);
  assert.equal(grandmaStore.state.visionError.canRetake, true);

  // denied (role 0 Xiaoman gets 403 FORBIDDEN, activeTask wiped)
  role = 0;
  const kidStore = createGiftWorkbenchStore({ fetchImpl, getRole: () => role });
  const rDenied = await kidStore.refreshStatus('gift-01');
  assert.equal(rDenied.ok, false);
  assert.equal(rDenied.status, 403);
  assert.equal(rDenied.denied, true);
  assert.equal(kidStore.state.activeTask, null);
  assert.equal(kidStore.state.errorCode, 'FORBIDDEN');
  assert.deepEqual(calls[4].body, scDenied.request);

  // search_error (503 SEARCH_UNAVAILABLE -> retryable: true, NEVER auto-retries!)
  role = 2;
  const dadRetryStore = createGiftWorkbenchStore({ fetchImpl, getRole: () => role });
  // Seed draft task rev 1 directly via listTasks? Simpler: call planTask with task_id
  const callsBeforeSearchErr = calls.length;
  const rSearchErr = await dadRetryStore.planTask('gift-01', { eventId: scSearchErr.request.event });
  assert.equal(rSearchErr.ok, false);
  assert.equal(rSearchErr.status, 503);
  assert.equal(rSearchErr.code, 'SEARCH_UNAVAILABLE');
  assert.equal(dadRetryStore.state.retryable, true);
  assert.equal(calls.length, callsBeforeSearchErr + 1, 'Must NOT auto-retry on 503');
});

test('all 20 scenarios from gifts.v1.json were explicitly exercised', () => {
  const allIds = FIXTURE_DATA.scenarios.map((s) => s.id);
  assert.equal(allIds.length, 20);
  for (const id of allIds) {
    assert.ok(EXERCISED_SCENARIOS.has(id), `Scenario ${id} was not tested!`);
  }
});

// =========================================================================
// 3. Concurrency, Role Isolation, Privacy & Second Category Edge Cases
// =========================================================================

test('out-of-order delayed response (rev 2 arriving AFTER rev 3) is silently discarded', async () => {
  const scPlan = SCENARIO_BY_ID.get('plan'); // rev 2: E, B
  const scRevise = SCENARIO_BY_ID.get('revise'); // rev 3: B, E

  let resolveDelayedRev2;
  const delayedRev2 = new Promise((r) => {
    resolveDelayedRev2 = r;
  });

  const { fetchImpl } = createQueueFetch([
    async () => {
      await delayedRev2;
      return makeJsonResponse(200, scPlan.response);
    },
    async () => makeJsonResponse(200, scRevise.response),
  ]);

  const store = createGiftWorkbenchStore({ fetchImpl, getRole: () => 2 });
  const pSlowRev2 = store.planTask('gift-01', { eventId: 'evt-slow-2' });
  const rFastRev3 = await store.reviseTask(
    'gift-01',
    { refresh_preferences: true },
    { eventId: 'evt-fast-3' },
  );

  assert.equal(rFastRev3.ok, true);
  assert.equal(store.state.activeTask.revision, 3);
  assert.deepEqual(
    store.state.activeTask.candidates.map((c) => c.sku),
    ['B', 'E'],
  );

  resolveDelayedRev2();
  const rSlow = await pSlowRev2;
  assert.equal(rSlow.stale, true);
  assert.equal(rSlow.discarded, true);
  // Newer revision 3 candidates must remain untouched!
  assert.equal(store.state.activeTask.revision, 3);
  assert.deepEqual(
    store.state.activeTask.candidates.map((c) => c.sku),
    ['B', 'E'],
  );
});

test('role switch (resetForRole) wipes ALL state and discards late in-flight responses', async () => {
  const scPlan = SCENARIO_BY_ID.get('plan');
  let resolveInFlight;
  const gate = new Promise((r) => {
    resolveInFlight = r;
  });

  let role = 2;
  const { fetchImpl } = createQueueFetch([
    { expectPath: '/api/gifts/status', status: 200, response: scPlan.response },
    async () => {
      await gate;
      return makeJsonResponse(200, { ...scPlan.response, revision: 9 });
    },
  ]);

  const store = createGiftWorkbenchStore({ fetchImpl, getRole: () => role });
  await store.refreshStatus('gift-01');
  store.markCandidatePurchased('item-E', true);
  assert.equal(store.state.activeTask.task_id, 'gift-01');
  assert.equal(store.state.openedHistory['item-E'].markedPurchased, true);

  const pLate = store.planTask('gift-01', { eventId: 'evt-before-switch' });

  // Switch role from Dad (2) -> Grandma (1)
  role = 1;
  store.resetForRole(1);
  assert.equal(store.state.role, 1);
  assert.deepEqual(store.state.tasks, []);
  assert.equal(store.state.activeTask, null);
  assert.equal(store.state.activeTaskId, null);
  assert.deepEqual(store.state.traceEvents, []);
  assert.equal(store.state.stagedVision, null);
  assert.equal(store.state.compareResult, null);
  assert.equal(store.state.priceAlert, null);
  assert.deepEqual(store.state.openedHistory, {});
  assert.equal(store.state.error, null);

  resolveInFlight();
  const lateRes = await pLate;
  assert.equal(lateRes.stale, true);
  assert.equal(lateRes.discarded, true);
  assert.equal(store.state.activeTask, null);
  assert.deepEqual(store.state.tasks, []);
});

test('cancelStagedVision makes ZERO /api/wishes/confirm calls and discards in-flight analyze', async () => {
  const scAnalyze = SCENARIO_BY_ID.get('analyze');
  let resolveAnalyze;
  const gate = new Promise((r) => {
    resolveAnalyze = r;
  });

  const { fetchImpl, calls } = createQueueFetch([
    { expectPath: '/api/vision/analyze', status: 200, response: scAnalyze.response },
    async () => {
      await gate;
      return makeJsonResponse(200, scAnalyze.response);
    },
  ]);

  const store = createGiftWorkbenchStore({ fetchImpl, getRole: () => 1 });

  // Completed staged vision -> cancelled
  await store.analyzeVision({
    purpose: 'gift',
    image_b64: SAMPLE_PNG_B64,
    mime: 'image/png',
    processing_confirmed: true,
    save: false,
  });
  assert.ok(store.state.stagedVision);
  store.cancelStagedVision();
  assert.equal(store.state.stagedVision, null);
  assert.equal(store.state.visionError, null);

  // In-flight analyze -> cancelled mid-flight
  const pMid = store.analyzeVision({
    purpose: 'gift',
    image_b64: SAMPLE_PNG_B64,
    mime: 'image/png',
    processing_confirmed: true,
    save: false,
  });
  store.cancelStagedVision();
  resolveAnalyze();
  const midRes = await pMid;
  assert.equal(midRes.stale, true);
  assert.equal(store.state.stagedVision, null);

  assert.equal(
    calls.some((c) => c.url.includes('/api/wishes/confirm')),
    false,
    'Canceling vision preview must NEVER call /api/wishes/confirm',
  );
});

test('real-mode openCandidate records opened (never auto-purchased) and rejects unsafe URLs', async () => {
  const liveTask = {
    mode: 'live',
    task_id: 'gift-live-1',
    revision: 2,
    state: 'ready',
    budget_fen: 20000,
    currency: 'CNY',
    candidates: [
      {
        candidate_id: 'item-live-1',
        sku: 'L1',
        title: '实测可核对随行杯',
        price_fen: 8900,
        currency: 'CNY',
        shipping_fen: 0,
        source: '测试平台',
        checked_at: '2027-01-02T10:00:00+08:00',
        reasons: ['需要防漏', '偏爱轻便款'],
        image_url: null,
        open_enabled: true,
        url: 'https://shop.example.com/item/L1',
      },
    ],
    pending: [],
  };

  const { fetchImpl } = createQueueFetch([
    { expectPath: '/api/gifts/status', status: 200, response: liveTask },
    {
      expectPath: '/api/gifts/open',
      status: 200,
      response: { mode: 'live', open_enabled: true, url: 'javascript:alert(1)' },
    },
    {
      expectPath: '/api/gifts/open',
      status: 200,
      response: { mode: 'live', open_enabled: true, url: 'https://shop.example.com/item/L1' },
    },
  ]);

  const store = createGiftWorkbenchStore({ fetchImpl, getRole: () => 2 });
  await store.refreshStatus('gift-live-1');

  // Unsafe URL in 200 response must still be blocked
  const unsafe = await store.openCandidate('gift-live-1', 'item-live-1');
  assert.equal(unsafe.ok, false);
  assert.equal(unsafe.blocked, true);

  // Safe https URL allowed -> status 'opened', markedPurchased false
  const safe = await store.openCandidate('gift-live-1', 'item-live-1');
  assert.equal(safe.ok, true);
  assert.equal(safe.blocked, false);
  assert.equal(safe.url, 'https://shop.example.com/item/L1');
  assert.equal(store.state.openedHistory['item-live-1'].status, 'opened');
  assert.equal(store.state.openedHistory['item-live-1'].markedPurchased, false);

  // User manually marks purchased
  const marked = store.markCandidatePurchased('item-live-1', true);
  assert.equal(marked.markedPurchased, true);
  assert.equal(marked.manualLabel, '用户手动标记已购买');
});

test('second category bottle works end-to-end (create -> plan -> revise) and validates constraints', async () => {
  const { fetchImpl, calls } = createQueueFetch([
    {
      expectPath: '/api/gifts/create',
      status: 200,
      response: { mode: 'fixture', task_id: 'gift-bottle-1', revision: 1, state: 'draft', missing: [] },
    },
    {
      expectPath: '/api/gifts/plan',
      status: 200,
      response: {
        mode: 'fixture',
        task_id: 'gift-bottle-1',
        revision: 2,
        state: 'ready',
        budget_fen: 15000,
        currency: 'CNY',
        category: 'bottle',
        candidates: [
          {
            candidate_id: 'item-G',
            sku: 'G',
            title: '模拟轻便随行杯',
            price_fen: 7900,
            currency: 'CNY',
            shipping_fen: null,
            source: '模拟商品库',
            checked_at: '2027-01-02T10:00:00+08:00',
            reasons: ['需要防漏', '偏爱轻便款'],
            image_url: null,
            open_enabled: false,
            url: null,
          },
        ],
        pending: [],
      },
    },
    {
      expectPath: '/api/gifts/revise',
      status: 200,
      response: {
        mode: 'fixture',
        task_id: 'gift-bottle-1',
        revision: 3,
        state: 'ready',
        budget_fen: 12000,
        currency: 'CNY',
        category: 'bottle',
        candidates: [
          {
            candidate_id: 'item-H',
            sku: 'H',
            title: '模拟保温杯',
            price_fen: 10900,
            currency: 'CNY',
            shipping_fen: 0,
            source: '模拟商品库',
            checked_at: '2027-01-02T10:00:00+08:00',
            reasons: ['需要防漏', '偏爱保温款'],
            image_url: null,
            open_enabled: false,
            url: null,
          },
        ],
        pending: [],
      },
    },
  ]);

  const store = createGiftWorkbenchStore({ fetchImpl, getRole: () => 2 });

  // Guard: recipient_role === role rejected before fetch
  const selfRes = await store.createTask({
    recipient_role: 2,
    budget_fen: 15000,
    category: 'bottle',
  });
  assert.equal(selfRes.ok, false);
  assert.equal(calls.length, 0);

  const created = await store.createTask({
    recipient_role: 0,
    goal: '上学水杯',
    budget_fen: 15000,
    include_shipping: true,
    category: 'bottle',
    required: { leakproof: true },
    preferred: { lightweight: true, insulated: false },
  });
  assert.equal(created.ok, true);
  assert.equal(calls[0].body.category, 'bottle');
  assert.deepEqual(calls[0].body.required, { leakproof: true });
  assert.deepEqual(calls[0].body.preferred, { lightweight: true, insulated: false });

  const planned = await store.planTask('gift-bottle-1');
  assert.equal(planned.ok, true);
  assert.equal(store.state.activeTask.candidates[0].sku, 'G');
  assert.equal(store.state.activeTask.candidates[0].shipping_fen, null);

  const revised = await store.reviseTask('gift-bottle-1', {
    budget_fen: 12000,
    preferred: { lightweight: false, insulated: true },
  });
  assert.equal(revised.ok, true);
  assert.equal(store.state.activeTask.candidates[0].sku, 'H');
  assert.ok(store.state.lastDiff.some((d) => d.includes('偏爱保温款')));
});

test('compareVision and analyzeVision enforce client-side consent & asset invariants', async () => {
  const { fetchImpl, calls } = createQueueFetch([]);
  const store = createGiftWorkbenchStore({ fetchImpl, getRole: () => 1 });

  const dup = await store.compareVision({
    asset_ids: ['a1', 'a1'],
    same_object_confirmed: true,
    processing_confirmed: true,
  });
  assert.equal(dup.ok, false);
  assert.equal(dup.code, 'DUPLICATE_COMPARE_ASSETS');

  const noSame = await store.compareVision({
    asset_ids: ['a1', 'a2'],
    same_object_confirmed: false,
    processing_confirmed: true,
  });
  assert.equal(noSame.ok, false);
  assert.equal(noSame.code, 'SAME_OBJECT_REQUIRED');

  const noConsent = await store.analyzeVision({
    purpose: 'gift',
    image_b64: SAMPLE_PNG_B64,
    mime: 'image/png',
    processing_confirmed: false,
    save: false,
  });
  assert.equal(noConsent.ok, false);
  assert.equal(noConsent.code, 'CONFIRMATION_REQUIRED');

  const dataUriRejected = await store.analyzeVision({
    purpose: 'gift',
    image_b64: `data:image/png;base64,${SAMPLE_PNG_B64}`,
    mime: 'image/png',
    processing_confirmed: true,
    save: false,
  });
  assert.equal(dataUriRejected.ok, false);
  assert.equal(calls.length, 0, 'Invalid requests must be rejected before network fetch');
});

test('listTasks handles 404 unavailable gracefully without fake success', async () => {
  const { fetchImpl } = createQueueFetch([
    { expectPath: '/api/gifts/list', status: 404, response: {} },
  ]);
  const store = createGiftWorkbenchStore({ fetchImpl, getRole: () => 2 });
  const res = await store.listTasks();
  assert.equal(res.ok, false);
  assert.equal(res.unavailable, true);
  assert.equal(store.state.unavailable, true);
});

// =========================================================================
// 4. Renderer DOM Safety, Privacy, Camera Mutex & Banner Tests
// =========================================================================

test('renderer obeys zero-<article>, fixture banner, zero-link/zero-img, camera mutex, and wish handoff', async () => {
  const { fakeDocument } = createFakeDom();
  const prevDoc = globalThis.document;
  globalThis.document = fakeDocument;

  try {
    const scPlan = SCENARIO_BY_ID.get('plan');
    const scAnalyze = SCENARIO_BY_ID.get('analyze');
    const { fetchImpl, calls } = createQueueFetch([
      { expectPath: '/api/gifts/status', status: 200, response: scPlan.response },
      { expectPath: '/api/vision/analyze', status: 200, response: scAnalyze.response },
    ]);

    let role = 2;
    let voiceStoppedCount = 0;
    let navigatedTarget = null;
    let handedOffWishOpts = null;
    const modals = [];

    const store = createGiftWorkbenchStore({ fetchImpl, getRole: () => role });
    await store.refreshStatus('gift-01');

    const renderer = createGiftWorkbenchRenderer({
      giftStore: store,
      wishRenderer: {
        openWishConfirmModal(opts) {
          handedOffWishOpts = opts;
        },
      },
      getRole: () => role,
      getMembers: () => ['小满', '王奶奶', '爸爸'],
      modal: (title, nodes) => modals.push({ title, nodes }),
      closeSheet: () => {},
      toast: () => {},
      onStopVoiceForCamera: () => {
        voiceStoppedCount += 1;
      },
      onNavigateToFamily: (tab) => {
        navigatedTarget = tab;
      },
    });

    // 1. Home surprise banner renders & dismisses for session
    const bannerHost = fakeDocument.createElement('div');
    renderer.renderHomeSurpriseBanner(bannerHost);
    const pill = bannerHost.querySelector('#surprise-home-pill');
    assert.ok(pill, 'Home surprise pill should render');
    pill.querySelector('#surprise-home-go-btn').onclick();
    assert.equal(navigatedTarget, 'gifts');
    pill.querySelector('#surprise-home-dismiss-btn').onclick();
    assert.equal(bannerHost.querySelector('#surprise-home-pill'), null);
    renderer.renderHomeSurpriseBanner(bannerHost);
    assert.equal(bannerHost.querySelector('#surprise-home-pill'), null, 'Stays hidden for session');

    // 2. Gift workbench card rendering
    const page = fakeDocument.createElement('div');
    renderer.renderGiftWorkbenchCard(page);

    assert.equal(page.querySelectorAll('article').length, 0, 'Must NEVER render <article>');
    const candListEl = page.querySelector('#gift-candidates-list');
    assert.equal(candListEl ? candListEl.querySelectorAll('a').length : 0, 0, 'Fixture candidate cards must NEVER render <a> links');
    const pendListEl = page.querySelector('#gift-pending-list');
    assert.equal(pendListEl ? pendListEl.querySelectorAll('a').length : 0, 0, 'Fixture pending cards must NEVER render <a> links');
    for (const a of page.querySelectorAll('a')) {
      assert.equal(isSafeExternalHttpUrl(a.href), true);
      assert.ok(['search.jd.com', 'so.m.jd.com', 'search.smzdm.com', 's.taobao.com'].includes(new URL(a.href).hostname));
    }
    assert.equal(page.querySelectorAll('img').length, 0, 'Must NEVER render <img> when image_url is null');

    const fixtureBanner = page.querySelector('#fixture-mode-banner');
    assert.ok(fixtureBanner, 'Persistent fixture banner must be rendered');
    assert.match(fixtureBanner.textContent, /模拟商品，不可购买/);

    const candCards = page.querySelectorAll('.gift-cand-card');
    assert.equal(candCards.length, 2);
    const pendCards = page.querySelectorAll('.gift-pending-card');
    assert.equal(pendCards.length, 1);

    // 3. Vision helper card + camera mutex + confirm handoff + reject without confirm
    role = 1;
    await store.analyzeVision({
      purpose: 'gift',
      image_b64: SAMPLE_PNG_B64,
      mime: 'image/png',
      processing_confirmed: true,
      save: false,
    });
    const visionPage = fakeDocument.createElement('div');
    renderer.renderVisionHelperCard(visionPage);
    assert.equal(visionPage.querySelectorAll('article').length, 0);

    // Clicking open vision analyze immediately stops voice/mic
    visionPage.querySelector('#open-vision-analyze-btn').onclick();
    assert.equal(voiceStoppedCount, 1);
    assert.equal(modals.length, 1);

    // Confirm question delegates cleanly to wishRenderer.openWishConfirmModal
    const confirmQBtn = visionPage.querySelector('.vision-confirm-q-btn');
    assert.ok(confirmQBtn);
    confirmQBtn.onclick();
    assert.deepEqual(handedOffWishOpts, {
      analysis_id: 'view-01',
      expected_revision: 1,
      key: 'small_base',
      observations: ['桌面可见书本和台灯'],
      unknown: ['可用宽度', '附近是否有插座'],
    });

    // Reject clears stagedVision with ZERO /api/wishes/confirm calls
    visionPage.querySelector('#vision-reject-btn').onclick();
    assert.equal(store.state.stagedVision, null);
    assert.equal(
      calls.some((c) => c.url.includes('/api/wishes/confirm')),
      false,
    );

    // Role switch from Dad -> Grandma hides Dad's surprise plan on Grandma's workbench card
    store.resetForRole(1);
    const grandmaWb = fakeDocument.createElement('div');
    renderer.renderGiftWorkbenchCard(grandmaWb);
    assert.equal(grandmaWb.querySelectorAll('.gift-cand-card').length, 0);
    assert.doesNotMatch(grandmaWb.allText(), /暖光阅读灯/);

    renderer.cleanupMedia();
  } finally {
    globalThis.document = prevDoc;
  }
});

test('renderer sanitizes image_url, shows unknown shipping warning, priceAlert, 503 manual retry, and vision fallback', async () => {
  const { fakeDocument } = createFakeDom();
  const prevDoc = globalThis.document;
  globalThis.document = fakeDocument;

  try {
    const taskWithMixedImages = {
      mode: 'fixture',
      task_id: 'gift-img-1',
      revision: 2,
      state: 'ready',
      budget_fen: 20000,
      currency: 'CNY',
      candidates: [
        {
          candidate_id: 'c-bad-img',
          sku: 'X1',
          title: '危险图片链接测试款',
          price_fen: 9900,
          currency: 'CNY',
          shipping_fen: null,
          source: '模拟商品库',
          checked_at: '2027-01-02T10:00:00+08:00',
          reasons: ['可充电'],
          image_url: 'javascript:alert(1)',
          open_enabled: false,
          url: 'javascript:alert(2)',
        },
        {
          candidate_id: 'c-good-img',
          sku: 'X2',
          title: '安全图片测试款',
          price_fen: 10900,
          currency: 'CNY',
          shipping_fen: 0,
          source: '模拟商品库',
          checked_at: '2027-01-02T10:00:00+08:00',
          reasons: ['暖光'],
          image_url: '/icon-192.png',
          open_enabled: false,
          url: null,
        },
      ],
      pending: [],
    };

    const { fetchImpl } = createQueueFetch([
      { expectPath: '/api/gifts/status', status: 200, response: taskWithMixedImages },
      { expectPath: '/api/gifts/plan', status: 503, response: { code: 'SEARCH_UNAVAILABLE', message: '暂时无法搜索，请稍后重试。', retryable: true } },
      { expectPath: '/api/vision/analyze', status: 503, response: { code: 'VISION_UNAVAILABLE', message: '未配置视觉服务，请手动填写。', retryable: true } },
    ]);

    let manualWishOpened = 0;
    const store = createGiftWorkbenchStore({ fetchImpl, getRole: () => 2 });
    await store.refreshStatus('gift-img-1');
    await store.planTask('gift-img-1');
    await store.analyzeVision({
      purpose: 'gift',
      image_b64: SAMPLE_PNG_B64,
      mime: 'image/png',
      processing_confirmed: true,
      save: false,
    });

    const renderer = createGiftWorkbenchRenderer({
      giftStore: store,
      wishRenderer: {
        openWishConfirmModal() {
          manualWishOpened += 1;
        },
      },
      getRole: () => 2,
    });

    const page = fakeDocument.createElement('div');
    renderer.renderGiftWorkbenchCard(page);
    const imgs = page.querySelectorAll('img');
    assert.equal(imgs.length, 1, 'Only safe same-origin / image renders; javascript: URL must be stripped');
    assert.equal(imgs[0].src, '/icon-192.png');

    const unknownShip = page.querySelector('.gift-shipping-unknown');
    assert.ok(unknownShip);
    assert.match(unknownShip.textContent, /运费未知，暂不能断言含运费总价符合预算/);
    assert.ok(page.querySelector('#gift-manual-retry-btn'), '503 SEARCH_UNAVAILABLE renders manual retry button');

    const vPage = fakeDocument.createElement('div');
    renderer.renderVisionHelperCard(vPage);
    assert.ok(vPage.querySelector('#vision-error-panel'));
    assert.ok(vPage.querySelector('#vision-retake-btn'));
    vPage.querySelector('#vision-manual-wish-btn').onclick();
    assert.equal(manualWishOpened, 1);
  } finally {
    globalThis.document = prevDoc;
  }
});

test('task switch discards late in-flight plan response for previous task', async () => {
  const scPlan = SCENARIO_BY_ID.get('plan');
  const scWaiting = SCENARIO_BY_ID.get('waiting');
  let releaseGift1;
  const gate = new Promise((r) => {
    releaseGift1 = r;
  });

  const { fetchImpl } = createQueueFetch([
    async () => {
      await gate;
      return makeJsonResponse(200, scPlan.response);
    },
    { expectPath: '/api/gifts/status', status: 200, response: scWaiting.response },
  ]);

  const store = createGiftWorkbenchStore({ fetchImpl, getRole: () => 2 });
  const pGift1 = store.planTask('gift-01');
  const rGift2 = await store.selectTask('gift-02');
  assert.equal(rGift2.ok, true);
  assert.equal(store.state.activeTaskId, 'gift-02');
  assert.equal(store.state.activeTask.state, 'waiting');

  releaseGift1();
  const rGift1 = await pGift1;
  assert.equal(rGift1.stale, true);
  assert.equal(rGift1.discarded, true);
  assert.equal(store.state.activeTaskId, 'gift-02');
  assert.equal(store.state.activeTask.state, 'waiting');
  assert.deepEqual(store.state.activeTask.candidates, []);
});

test('buildPlatformSearchLinks builds sanitized platform search URLs without leaking private info', () => {
  const deskLinks = buildPlatformSearchLinks(
    {
      category: 'reading_lamp',
      goal: '给王奶奶的秘密生日惊喜',
      recipient_role: 1,
      budget_fen: 30000,
      currency: 'CNY',
      required: { rechargeable: true, mount_excluded: ['clip'] },
      preferred: { warm_light: true, physical_button: true },
    },
    { isMobile: false },
  );
  assert.equal(deskLinks.keyword, '阅读台灯 充电式 暖光 实体按键 台式底座');
  assert.equal(deskLinks.maxYuan, 300);
  assert.doesNotMatch(deskLinks.keyword, /王奶奶|奶奶|生日|秘密/);
  const jdDesk = deskLinks.platforms.find((p) => p.id === 'jd');
  const smzdmDesk = deskLinks.platforms.find((p) => p.id === 'smzdm');
  const tbDesk = deskLinks.platforms.find((p) => p.id === 'taobao');
  assert.ok(jdDesk && smzdmDesk && tbDesk);
  assert.match(jdDesk.url, /^https:\/\/search\.jd\.com\/Search\?keyword=/);
  assert.match(jdDesk.url, /&price=0-300$/);
  assert.match(smzdmDesk.url, /^https:\/\/search\.smzdm\.com\/\?c=faxian&s=/);
  assert.match(smzdmDesk.url, /&price_min=0&price_max=300$/);
  assert.match(tbDesk.url, /^https:\/\/s\.taobao\.com\/search\?q=/);
  for (const p of deskLinks.platforms) {
    assert.equal(isSafeExternalHttpUrl(p.url), true);
    assert.doesNotMatch(decodeURIComponent(p.url), /王奶奶|奶奶|生日|秘密/);
  }

  const mobileLinks = buildPlatformSearchLinks(
    {
      category: 'reading_lamp',
      budget_fen: 20000,
      required: { rechargeable: true, mount_excluded: ['clip'] },
      preferred: { warm_light: true, small_base: true },
    },
    { isMobile: true },
  );
  assert.equal(mobileLinks.keyword, '阅读台灯 充电式 暖光 小底座');
  const jdMobile = mobileLinks.platforms.find((p) => p.id === 'jd');
  assert.match(jdMobile.url, /^https:\/\/so\.m\.jd\.com\/ware\/search\.action\?keyword=/);

  const bottleLinks = buildPlatformSearchLinks(
    {
      category: 'bottle',
      budget_fen: 15000,
      required: { leakproof: true },
      preferred: { lightweight: true, insulated: true },
    },
    { isMobile: false },
  );
  assert.equal(bottleLinks.keyword, '保温杯 防漏 轻便');

  const customLinks = buildPlatformSearchLinks(
    { category: 'reading_lamp', budget_fen: 18000 },
    { customKeyword: '  羊绒\n围巾\t礼盒  ', isMobile: false },
  );
  assert.equal(customLinks.keyword, '羊绒 围巾 礼盒');
  assert.equal(customLinks.isCustom, true);
  assert.ok(decodeURIComponent(customLinks.platforms[0].url).includes('羊绒 围巾 礼盒'));
});

test('renderer platform search box renders safe real anchor URLs, honors edits, keeps fixture cards unclickable, and hides on cancel/role switch', async () => {
  const { fakeDocument } = createFakeDom();
  const prevDoc = globalThis.document;
  globalThis.document = fakeDocument;

  try {
    const scPlan = SCENARIO_BY_ID.get('plan');
    const scCancel = SCENARIO_BY_ID.get('cancel');
    const { fetchImpl } = createQueueFetch([
      { expectPath: '/api/gifts/status', status: 200, response: scPlan.response },
      { expectPath: '/api/gifts/cancel', status: 200, response: scCancel.response },
    ]);

    const toasts = [];
    const store = createGiftWorkbenchStore({ fetchImpl, getRole: () => 2 });
    await store.refreshStatus('gift-01');
    const renderer = createGiftWorkbenchRenderer({
      giftStore: store,
      getRole: () => 2,
      toast: (m) => toasts.push(m),
    });

    const page = fakeDocument.createElement('div');
    renderer.renderGiftWorkbenchCard(page);
    const candList = page.querySelector('#gift-candidates-list');
    assert.equal(candList ? candList.querySelectorAll('a').length : 0, 0, 'Must keep zero <a> links inside fixture candidate cards');
    const pendList = page.querySelector('#gift-pending-list');
    assert.equal(pendList ? pendList.querySelectorAll('a').length : 0, 0, 'Must keep zero <a> links inside fixture pending cards');
    const box = page.querySelector('#gift-platform-search-box');
    assert.ok(box, 'Platform search box should render for active non-terminal task');
    const input = page.querySelector('#gift-search-keyword-input');
    assert.ok(input && input.value.includes('阅读台灯'));

    const jdLink = page.querySelector('#gift-search-jd-btn');
    const smzdmLink = page.querySelector('#gift-search-smzdm-btn');
    const tbLink = page.querySelector('#gift-search-taobao-btn');
    for (const a of [jdLink, smzdmLink, tbLink]) {
      assert.equal(a.tagName, 'A');
      assert.equal(a.target, '_blank');
      assert.equal(a.rel, 'noopener noreferrer');
      assert.equal(isSafeExternalHttpUrl(a.href), true);
    }

    input.value = '护眼台灯 无线充电';
    input.oninput();
    assert.ok(decodeURIComponent(smzdmLink.href).includes('护眼台灯 无线充电'));
    assert.ok(decodeURIComponent(jdLink.href).includes('护眼台灯 无线充电'));
    assert.ok(decodeURIComponent(tbLink.href).includes('护眼台灯 无线充电'));
    assert.equal(page.querySelector('#gift-search-reset-btn').hidden, false);

    page.querySelector('#gift-search-reset-btn').onclick();
    assert.ok(input.value.includes('阅读台灯'));
    assert.equal(page.querySelector('#gift-search-reset-btn').hidden, true);

    await store.cancelTask('gift-01');
    const cancelledPage = fakeDocument.createElement('div');
    renderer.renderGiftWorkbenchCard(cancelledPage);
    assert.equal(cancelledPage.querySelector('#gift-platform-search-box'), null, 'Cancelled task must hide platform search box');
  } finally {
    globalThis.document = prevDoc;
  }
});
