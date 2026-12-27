import test from 'node:test';
import assert from 'node:assert/strict';

import {
  ACCOUNT_FAMILY_LIMIT,
  createAccountStore,
  createGiftWorkbenchStore,
  createSkillStore,
  createWechatLinkStore,
  createWishStore,
  formatUnixSeconds,
  mapAuthError,
  validateDisplayLabel,
  validateFamilyName,
  validateInviteCode,
  validateLoginDraft,
  validatePassword,
  validatePasswordChangeDraft,
  validateRegisterDraft,
  validateWechatProof,
  validateWishConfirmDraft,
} from './family_features.js';

function jsonRes(status, body = {}) {
  return {
    status,
    ok: status >= 200 && status < 300,
    async json() {
      return structuredClone(body);
    },
  };
}

const VALID_PWD = 'synthetic-passphrase-2026';
const VALID_PWD_2 = 'another-safe-phrase-2027';
const SAMPLE_INVITE_CODE = 'A'.repeat(43);

test('account validators enforce exact accounts.v1 & wechat-link.v1 rules', () => {
  assert.equal(validateRegisterDraft({
    username: 'Alice.Home',
    display: '王奶奶',
    password: VALID_PWD,
    confirmPassword: VALID_PWD,
  }).payload.username, 'alice.home');

  assert.equal(validateRegisterDraft({
    username: '_bad',
    display: '小满',
    password: VALID_PWD,
    confirmPassword: VALID_PWD,
  }).ok, false);

  assert.equal(validateRegisterDraft({
    username: 'alice',
    display: 'bad@name!',
    password: VALID_PWD,
    confirmPassword: VALID_PWD,
  }).ok, false);

  assert.equal(validateRegisterDraft({
    username: 'alice',
    display: '小满',
    password: 'short',
    confirmPassword: 'short',
  }).ok, false);

  assert.equal(validateRegisterDraft({
    username: 'alice',
    display: '小满',
    password: VALID_PWD,
    confirmPassword: VALID_PWD_2,
  }).ok, false);

  assert.equal(validateLoginDraft({ username: 'BOB-1', password: VALID_PWD }).payload.username, 'bob-1');
  assert.equal(validateDisplayLabel('春天之家 · 2026', '家庭名称').ok, true);
  assert.equal(validateFamilyName('x'.repeat(25)).ok, false);
  assert.equal(validatePassword('123456').ok, true);
  assert.equal(validatePassword('a'.repeat(129)).ok, false);

  assert.equal(validatePasswordChangeDraft({
    password: VALID_PWD,
    newPassword: VALID_PWD,
    confirmPassword: VALID_PWD,
  }).ok, false);
  assert.equal(validatePasswordChangeDraft({
    password: VALID_PWD,
    newPassword: VALID_PWD_2,
    confirmPassword: VALID_PWD_2,
  }).ok, true);

  assert.equal(validateInviteCode('too-short').ok, false);
  assert.equal(validateInviteCode(SAMPLE_INVITE_CODE).ok, true);

  assert.equal(validateWechatProof('00123456').value, '00123456');
  assert.equal(validateWechatProof('1234567').ok, false);
  assert.equal(validateWechatProof('1234567a').ok, false);

  assert.match(mapAuthError(401, 'LOGIN_REQUIRED'), /登录/);
  assert.match(mapAuthError(403, 'ORIGIN_REQUIRED'), /HTTPS/);
  assert.match(mapAuthError(409, 'REFRESH_FAMILY'), /刷新/);
  assert.match(mapAuthError(409, 'FAMILY_FULL'), /12/);
  assert.match(mapAuthError(422, 'PROOF_INVALID'), /8 位/);
  assert.match(mapAuthError(429, 'TRY_LATER'), /频繁/);
  assert.match(mapAuthError(503, 'WECHAT_LINKS_DISABLED'), /未开启/);
  assert.ok(formatUnixSeconds(1760000000).length > 0);
  assert.equal(formatUnixSeconds(0), '');
});

test('accountStore: demo detection on 404 vs locked account mode never falling back', async () => {
  const demoStore = createAccountStore({
    fetchImpl: async () => jsonRes(404, { detail: 'Not Found' }),
  });
  const demoRes = await demoStore.checkSession();
  assert.equal(demoRes.mode, 'demo');
  assert.equal(demoStore.state.mode, 'demo');

  const forcedStore = createAccountStore({
    forceAccountMode: true,
    fetchImpl: async () => jsonRes(404, { detail: 'Not Found' }),
  });
  const forcedRes = await forcedStore.checkSession();
  assert.equal(forcedRes.ok, false);
  assert.equal(forcedRes.mode, 'account');
  assert.equal(forcedStore.state.mode, 'account');

  for (const [status, detail] of [[401, 'LOGIN_REQUIRED'], [403, 'ORIGIN_REQUIRED'], [429, 'TRY_LATER'], [500, 'ERR']]) {
    const errStore = createAccountStore({
      fetchImpl: async () => jsonRes(status, { detail }),
    });
    const res = await errStore.checkSession();
    assert.equal(res.mode, 'account');
    assert.equal(errStore.state.mode, 'account');
    assert.equal(errStore.state.authenticated, false);
  }

  const offlineStore = createAccountStore({
    fetchImpl: async () => { throw new Error('network down'); },
  });
  const offRes = await offlineStore.checkSession();
  assert.equal(offRes.ok, false);
  assert.equal(offRes.mode, 'account');
  assert.equal(offlineStore.state.errorCode, 'NETWORK_ERROR');
});

test('accountStore: full lifecycle sends X-NHB-Family, keeps invite ephemeral, and clears state on logout', async () => {
  const calls = [];
  let rev = 'rev-1';
  const makeSession = (isAdmin = true, members = null, invites = []) => ({
    authenticated: true,
    username: 'alice',
    display: 'Alice',
    family: {
      name: '春天之家',
      is_admin: isAdmin,
      revision: rev,
      role: 0,
      members: members || [{ id: 1, role: 0, name: 'Alice', admin: true }],
    },
    ...(isAdmin ? { invites } : {}),
  });

  const store = createAccountStore({
    fetchImpl: async (url, init) => {
      assert.equal(init.method, 'POST');
      assert.equal(init.headers['X-NHB'], '1');
      assert.equal(init.credentials, 'same-origin');
      const body = JSON.parse(init.body || '{}');
      calls.push({ url, headers: init.headers, body });
      if (url === '/api/auth/me') return jsonRes(200, { authenticated: false });
      if (url === '/api/auth/register') return jsonRes(200, { authenticated: true, username: 'alice', display: 'Alice', family: null });
      if (url === '/api/auth/create') return jsonRes(200, makeSession(true));
      if (url === '/api/auth/invite') {
        assert.equal(init.headers['X-NHB-Family'], 'rev-1');
        return jsonRes(200, { id: 'inv-001', code: SAMPLE_INVITE_CODE, expires: 1799999999 });
      }
      if (url === '/api/auth/revoke') {
        assert.equal(init.headers['X-NHB-Family'], 'rev-1');
        rev = 'rev-2';
        return jsonRes(200, makeSession(true));
      }
      if (url === '/api/auth/preview') {
        return jsonRes(200, { name: '春天之家', expires: 1799999999 });
      }
      if (url === '/api/auth/join') {
        assert.equal(body.confirmed, true);
        return jsonRes(200, makeSession(false, [{ id: 1, role: 0, name: 'Owner', admin: true }, { id: 2, role: 1, name: 'Alice', admin: false }]));
      }
      if (url === '/api/auth/transfer') {
        assert.equal(init.headers['X-NHB-Family'], 'rev-2');
        assert.equal(body.member_id, 2);
        assert.equal(body.confirmed, true);
        rev = 'rev-3';
        return jsonRes(200, makeSession(false, [{ id: 1, role: 0, name: 'Alice', admin: false }, { id: 2, role: 1, name: 'Bob', admin: true }]));
      }
      if (url === '/api/auth/remove') {
        assert.equal(body.member_id, 2);
        assert.equal(body.confirmed, true);
        rev = 'rev-4';
        return jsonRes(200, makeSession(true));
      }
      if (url === '/api/auth/leave') {
        assert.equal(body.confirmed, true);
        return jsonRes(200, { authenticated: false });
      }
      if (url === '/api/auth/logout' || url === '/api/auth/logout-all') {
        return jsonRes(200, { authenticated: false });
      }
      throw new Error(`Unexpected ${url}`);
    },
  });

  await store.checkSession();
  assert.equal(store.state.mode, 'account');
  assert.equal(store.state.authenticated, false);

  const reg = await store.register({ username: 'Alice', display: 'Alice', password: VALID_PWD, confirmPassword: VALID_PWD });
  assert.equal(reg.ok, true);
  assert.equal(store.state.family, null);

  const created = await store.createFamily('春天之家');
  assert.equal(created.ok, true);
  assert.equal(store.state.family.revision, 'rev-1');

  const inv = await store.createInvite();
  assert.equal(inv.ok, true);
  assert.equal(store.state.lastCreatedInvite.code, SAMPLE_INVITE_CODE);
  store.clearEphemeralInvite();
  assert.equal(store.state.lastCreatedInvite, null);

  const pv = await store.previewInvite(SAMPLE_INVITE_CODE);
  assert.equal(pv.ok, true);
  assert.equal(pv.preview.name, '春天之家');
  assert.equal('members' in pv.preview, false);

  const badJoin = await store.joinFamily({ code: SAMPLE_INVITE_CODE, confirmed: false });
  assert.equal(badJoin.ok, false);
  assert.equal(badJoin.code, 'CONFIRM_REQUIRED');

  const revRes = await store.revokeInvite('inv-001');
  assert.equal(revRes.ok, true);
  assert.equal(store.state.family.revision, 'rev-2');

  const trBad = await store.transferAdmin(2, false);
  assert.equal(trBad.ok, false);
  const trOk = await store.transferAdmin(2, true);
  assert.equal(trOk.ok, true);
  assert.equal(store.state.family.is_admin, false);

  const leaveOk = await store.leaveFamily(true);
  assert.equal(leaveOk.ok, true);
  assert.equal(store.state.authenticated, false);
  assert.equal(store.state.family, null);
  assert.equal(store.state.lastCreatedInvite, null);
  assert.ok(calls.length > 0);
});

test('wechatLinkStore: preserves leading zeros, omits role/member_id, handles disabled/409/401 & clears command', async () => {
  const seen = [];
  const authEvents = [];
  let mode = 'normal';
  const wx = createWechatLinkStore({
    getFamilyRevision: () => 'rev-wx-1',
    onAuthError: (status, code) => authEvents.push([status, code]),
    fetchImpl: async (url, init) => {
      const body = JSON.parse(init.body || '{}');
      seen.push({ url, headers: init.headers, body });
      assert.equal(init.headers['X-NHB'], '1');
      assert.equal(init.headers['X-NHB-Family'], 'rev-wx-1');
      assert.equal('role' in body, false);
      assert.equal('member_id' in body, false);
      if (mode === 'expired') return jsonRes(409, { detail: 'SESSION_CHANGED' });
      if (url === '/api/wechat/status') {
        return jsonRes(200, { enabled: true, linked: false, linked_at: null, pending: null, expires: null });
      }
      if (url === '/api/wechat/start') {
        return jsonRes(200, { command: '绑定团团 abcdefghijklmnopqrstuvwx', expires: 1799999999 });
      }
      if (url === '/api/wechat/confirm') {
        assert.equal(body.proof, '00042009');
        return jsonRes(200, { linked: true, linked_at: 1760000100 });
      }
      if (url === '/api/wechat/unlink') {
        return jsonRes(200, { linked: false });
      }
      if (url === '/api/wechat/cancel') {
        return jsonRes(200, { cancelled: true });
      }
      throw new Error(`Unexpected ${url}`);
    },
  });

  await wx.loadStatus();
  assert.equal(wx.state.enabled, true);
  assert.equal((await wx.start(false)).ok, false);
  const started = await wx.start(true);
  assert.equal(started.ok, true);
  assert.match(wx.state.command, /^绑定团团 /);

  assert.equal((await wx.confirm('0042009', true)).ok, false);
  const confirmed = await wx.confirm('00042009', true);
  assert.equal(confirmed.ok, true);
  assert.equal(wx.state.linked, true);
  assert.equal(wx.state.command, '');

  const unlinked = await wx.unlink(true);
  assert.equal(unlinked.ok, true);
  assert.equal(wx.state.linked, false);

  await wx.start(true);
  wx.clearEphemeral();
  assert.equal(wx.state.command, '');

  mode = 'expired';
  await wx.loadStatus();
  assert.deepEqual(authEvents, [[409, 'SESSION_CHANGED']]);
  assert.equal(wx.state.command, '');
});

test('formal multi-member (>3 up to 12) support, X-NHB-Family header, and 401/409 auth callbacks in Stage 3 stores', async () => {
  const wishChecked = validateWishConfirmDraft(
    {
      key: 'warm_light',
      value: true,
      target_role: 5,
      confirmed: true,
      scope: 'gift',
      expires_at: '2030-01-01T00:00:00+08:00',
      allow: { ranking: true, explain: false },
      event: 'evt-multi-1',
    },
    { role: 3, maxRoles: ACCOUNT_FAMILY_LIMIT },
  );
  assert.equal(wishChecked.ok, true);
  assert.equal(wishChecked.payload.role, 3);
  assert.equal(wishChecked.payload.target_role, 5);

  const authEvents = [];
  const headersSeen = [];
  const onAuthError = (s, c) => authEvents.push([s, c]);

  const wishStore = createWishStore({
    getRole: () => 3,
    getFamilyRevision: () => 'rev-fam-9',
    getMaxRoles: () => ACCOUNT_FAMILY_LIMIT,
    onAuthError,
    fetchImpl: async (url, init) => {
      headersSeen.push({ url, rev: init.headers['X-NHB-Family'] });
      if (url === '/api/wishes/list') return jsonRes(409, { detail: 'REFRESH_FAMILY' });
      return jsonRes(200, {});
    },
  });
  await wishStore.load();

  const giftStore = createGiftWorkbenchStore({
    getRole: () => 3,
    getFamilyRevision: () => 'rev-fam-9',
    getMaxRoles: () => ACCOUNT_FAMILY_LIMIT,
    onAuthError,
    fetchImpl: async (url, init) => {
      headersSeen.push({ url, rev: init.headers['X-NHB-Family'] });
      if (url === '/api/gifts/create') {
        return jsonRes(200, { task_id: 't1', revision: 1, state: 'draft', mode: 'unavailable', candidates: [], pending: [] });
      }
      if (url === '/api/gifts/invite') {
        return jsonRes(200, { invitation_id: 'i1', state: 'waiting', revision: 1 });
      }
      if (url === '/api/gifts/graph') {
        return jsonRes(401, { detail: 'LOGIN_REQUIRED' });
      }
      return jsonRes(200, {});
    },
  });
  const created = await giftStore.createTask({ recipient_role: 4, budget_fen: 20000, category: 'reading_lamp', deadline: '2030-01-01' });
  assert.equal(created.ok, true);
  const invited = await giftStore.inviteMember('t1', { target_role: 5, kind: 'blessing', confirmed: true });
  assert.equal(invited.ok, true);

  const skillStore = createSkillStore({
    getRole: () => 3,
    getFamilyRevision: () => 'rev-fam-9',
    onAuthError,
    fetchImpl: async (url, init) => {
      headersSeen.push({ url, rev: init.headers['X-NHB-Family'] });
      return jsonRes(409, { detail: 'SESSION_CHANGED' });
    },
  });
  await skillStore.load();

  assert.ok(headersSeen.every((h) => h.rev === 'rev-fam-9'));
  assert.deepEqual(authEvents, [
    [409, 'REFRESH_FAMILY'],
    [401, 'LOGIN_REQUIRED'],
    [409, 'SESSION_CHANGED'],
  ]);
});
