// Interactive frontend controller for Stages B2, B3, C1, C2, C3, and D1.
// Uses only same-origin POST endpoints with X-NHB: 1, strict Blob URL cleanup,
// zero innerHTML for user text, and <div class="fam-card"> (never <article>) so
// existing layout contracts stay intact.

import { createHatPreviewSvgElement } from './hat_studio.js';
import { createRecorder, probeRecorderSupport } from './recorder.js';

export const SITUATION_LABELS = {
  courage: '我需要一点勇气',
  miss_you: '有点想家里人了',
  bedtime: '睡前想听听安慰',
  calm: '想静一静深呼吸',
  celebrate: '有开心事想分享',
};

export const FOOD_OPTIONS = [
  { name: '小奶黄酥', desc: '热乎乎、香喷喷的招牌小点心' },
  { name: '桂花糕', desc: '软软甜甜，带一点桂花香' },
  { name: '温蜂蜜水', desc: '润润嗓子，暖暖肚子' },
];

export const CHALLENGE_PRESETS = [
  '你小时候最喜欢在哪里玩？',
  '10岁时最怕的一件事是什么？',
  '家里哪道菜的味道你最忘不了？',
];

function el(tag, text = '', cls = '') {
  const n = document.createElement(tag);
  if (text) n.textContent = text;
  if (cls) n.className = cls;
  return n;
}

function makeBtn(label, onClick, cls = 'option', id = '') {
  const b = el('button', label, cls);
  b.type = 'button';
  if (id) b.id = id;
  b.onclick = onClick;
  return b;
}

function encodeMetaB64(obj) {
  const json = JSON.stringify(obj);
  const bytes = new TextEncoder().encode(json);
  let bin = '';
  for (let i = 0; i < bytes.length; i += 1) {
    bin += String.fromCharCode(bytes[i]);
  }
  return btoa(bin).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

function toServerStrokes(strokes) {
  return (strokes || []).map((s) => {
    const isEr = s.eraser === true || s.tool === 'eraser';
    return {
      tool: isEr ? 'eraser' : 'pen',
      color: isEr ? '#000000' : s.color || '#e85d4a',
      width: Number(s.width || 0.036),
      points: (s.points || []).map((p) => (Array.isArray(p) ? [p[0], p[1]] : [p.x, p.y])),
    };
  });
}

export function fromServerStrokes(strokes) {
  return (strokes || []).map((s) => ({
    color: s.color || '#e85d4a',
    width: Number(s.width || 0.036),
    eraser: s.tool === 'eraser' || s.eraser === true,
    points: (s.points || []).map((p) => (Array.isArray(p) ? [p[0], p[1]] : [p.x, p.y])),
  }));
}

function fmtLocalTime(ts) {
  if (!ts) return '';
  try {
    return new Date(ts * 1000).toLocaleString('zh-CN', {
      month: 'numeric',
      day: 'numeric',
      hour: '2-digit',
      minute: '2-digit',
    });
  } catch {
    return '';
  }
}

function buildCompositePngCanvas(leftImg, rightImg, leftCaption, rightCaption) {
  const canvas = document.createElement('canvas');
  canvas.width = 640;
  canvas.height = 420;
  const ctx = canvas.getContext('2d');
  if (!ctx) return null;

  ctx.fillStyle = '#fff9ee';
  ctx.fillRect(0, 0, canvas.width, canvas.height);

  // Subtle warm divider frame
  ctx.strokeStyle = '#e5cfa7';
  ctx.lineWidth = 4;
  ctx.strokeRect(10, 10, 620, 400);

  const drawSlot = (img, x, caption) => {
    const w = 286;
    const h = 300;
    const y = 26;
    ctx.fillStyle = '#f3e7d1';
    ctx.fillRect(x, y, w, h);
    if (img && img.naturalWidth > 0 && img.naturalHeight > 0) {
      const scale = Math.min(w / img.naturalWidth, h / img.naturalHeight);
      const dw = img.naturalWidth * scale;
      const dh = img.naturalHeight * scale;
      ctx.drawImage(img, x + (w - dw) / 2, y + (h - dh) / 2, dw, dh);
    }
    ctx.fillStyle = '#3c2a1e';
    ctx.font = 'bold 16px sans-serif';
    ctx.fillText((caption || '').slice(0, 22), x + 6, y + h + 30);
  };

  drawSlot(leftImg, 24, leftCaption);
  drawSlot(rightImg, 330, rightCaption);

  ctx.fillStyle = '#7c6756';
  ctx.font = '13px sans-serif';
  ctx.fillText('跨时空合影 · 双方各自标注、共同确认保存', 24, 396);

  return new Promise((resolve) => {
    canvas.toBlob((blob) => resolve(blob), 'image/png');
  });
}

function loadImgFromBlob(blob) {
  return new Promise((resolve, reject) => {
    const url = URL.createObjectURL(blob);
    const img = new Image();
    img.onload = () => {
      URL.revokeObjectURL(url);
      resolve(img);
    };
    img.onerror = (err) => {
      URL.revokeObjectURL(url);
      reject(err);
    };
    img.src = url;
  });
}

export function createFamilyFeatures(deps) {
  const {
    getRole,
    getData,
    getFamilyRevision = () => '',
    getMaxRoles = () => 3,
    isAccountMode = () => false,
    onAuthError = () => {},
    modal,
    confirmAction,
    closeSheet,
    toast,
    say,
    animatePet,
    openHatStudio,
    onSharedStateChanged,
    onStopVoiceForCamera,
    onNavigateToFamily,
  } = deps;

  function buildAuthHeaders(extra = {}) {
    const headers = { 'X-NHB': '1', ...extra };
    const rev = typeof getFamilyRevision === 'function' ? String(getFamilyRevision() || '').trim() : '';
    if (rev) headers['X-NHB-Family'] = rev;
    return headers;
  }

  function resolveMemberNames() {
    const list = getData()?.members;
    if (Array.isArray(list) && list.length > 0) return list;
    return isAccountMode() ? [] : ['小满', '王奶奶', '爸爸'];
  }

  function notifyIfAuthError(status, body) {
    const code = String(body?.detail || body?.code || '');
    if (status === 401 || (status === 409 && (code === 'REFRESH_FAMILY' || code === 'SESSION_CHANGED'))) {
      try {
        onAuthError(status, code);
      } catch {
        // Ignore listener errors.
      }
      return true;
    }
    return false;
  }

  const state = {
    role: -1,
    loaded: false,
    roster: [],
    selfId: null,
    creations: [],
    equippedSharedHat: null,
    roomItems: [],
    soundPhotos: [],
    feedback: [],
    pocketsInbox: [],
    pocketsSent: [],
    challenges: [],
    composites: [],
    glossary: [],
    helpOptin: { topics: [], allow_match: false },
    anonymousMatch: { has_match: false, topic_hint: '', candidate_count: 0 },
    helpOffers: [],
    careItems: [],
    quietMode: { quiet_mode: false, quiet_start: 21, quiet_end: 8 },
    serverNow: 0,
  };

  const activeBlobUrls = new Set();
  let activeAudio = null;
  let activeAudioKey = null;
  let activeCameraStream = null;
  let activeInlineRecorder = null;

  function collectOwnedImageAssets() {
    const seen = new Set();
    const out = [];
    for (const ch of state.challenges || []) {
      const photos = Array.isArray(ch.photos) ? ch.photos : [];
      for (const ph of photos) {
        if (ph && ph.is_owner && ph.asset_id && !seen.has(ph.asset_id)) {
          seen.add(ph.asset_id);
          out.push({
            asset_id: ph.asset_id,
            label: `${ph.age_label || '我的照片'}${ph.story ? ` · ${ph.story.slice(0, 14)}` : ''}`,
          });
        }
      }
    }
    return out;
  }

  function collectOwnedSharedMediaAssets(kind = 'photo') {
    const seen = new Set();
    const out = [];
    if (kind === 'photo') {
      for (const ch of state.challenges || []) {
        const photos = Array.isArray(ch.photos) ? ch.photos : [];
        for (const ph of photos) {
          if (ph && ph.is_owner && ph.asset_id && (ph.allow_reference || ph.allow_composite) && !seen.has(ph.asset_id)) {
            seen.add(ph.asset_id);
            out.push({
              asset_id: ph.asset_id,
              label: `照片：${ph.age_label || '已授权照片'}${ph.story ? ` · ${ph.story.slice(0, 12)}` : ''}`,
            });
          }
        }
      }
    } else if (kind === 'audio') {
      for (const sp of state.soundPhotos || []) {
        if (sp && sp.is_owner && sp.asset_id && !seen.has(sp.asset_id)) {
          seen.add(sp.asset_id);
          out.push({
            asset_id: sp.asset_id,
            label: `声音照片：${sp.clue ? sp.clue.slice(0, 16) : sp.answer || '我的语音素材'}`,
          });
        }
      }
    }
    return out;
  }

  let suppressStage3Emit = false;
  function notifyStage3Change() {
    if (!suppressStage3Emit) {
      onSharedStateChanged();
    }
  }

  const wishStore = createWishStore({
    getRole,
    getFamilyRevision,
    getMaxRoles,
    onAuthError,
    onStateChange: notifyStage3Change,
  });

  const giftStore = createGiftWorkbenchStore({
    getRole,
    getFamilyRevision,
    getMaxRoles,
    onAuthError,
    onStateChange: notifyStage3Change,
  });

  const skillStore = createSkillStore({
    getRole,
    getFamilyRevision,
    onAuthError,
    onStateChange: notifyStage3Change,
  });

  const wishRenderer = createWishSectionRenderer({
    wishStore,
    getRole,
    getMembers: resolveMemberNames,
    isAccountMode,
    modal,
    confirmAction,
    closeSheet,
    toast,
    onWishChanged: (ev) => {
      if (ev?.type === 'confirm') {
        giftStore.cancelStagedVision();
      }
      if (ev?.type === 'revoke') {
        giftStore.listTasks().catch(() => {});
      }
      onSharedStateChanged();
    },
  });

  const giftRenderer = createGiftWorkbenchRenderer({
    giftStore,
    wishRenderer,
    getRole,
    getMembers: resolveMemberNames,
    getOwnedImageAssets: collectOwnedImageAssets,
    getOwnedSharedMediaAssets: collectOwnedSharedMediaAssets,
    fetchAuthorizedBlob,
    modal,
    confirmAction,
    closeSheet,
    toast,
    onStopVoiceForCamera,
    onNavigateToFamily: () => {
      if (typeof onNavigateToFamily === 'function') onNavigateToFamily();
    },
  });

  const skillRenderer = createSkillSectionRenderer({
    skillStore,
    getRole,
    getMembers: resolveMemberNames,
    modal,
    confirmAction,
    closeSheet,
    toast,
    onStartHomeSkill: (skill) => {
      if (skill?.question) say(skill.question, false);
      onSharedStateChanged();
    },
  });

  function trackUrl(url) {
    if (url) activeBlobUrls.add(url);
    return url;
  }

  function revokeAllMedia() {
    if (activeAudio) {
      try {
        activeAudio.pause();
        activeAudio.src = '';
      } catch {
        // Ignore cleanup errors.
      }
      activeAudio = null;
      activeAudioKey = null;
    }
    if (activeCameraStream) {
      try {
        activeCameraStream.getTracks().forEach((t) => t.stop());
      } catch {
        // Ignore camera cleanup errors.
      }
      activeCameraStream = null;
    }
    if (activeInlineRecorder) {
      try {
        activeInlineRecorder.cancel('cleanup');
      } catch {
        // Ignore recorder cleanup errors.
      }
      activeInlineRecorder = null;
    }
    for (const url of activeBlobUrls) {
      try {
        URL.revokeObjectURL(url);
      } catch {
        // Ignore revoke errors.
      }
    }
    activeBlobUrls.clear();
    giftRenderer.cleanupMedia();
  }

  function resetForRole(nextRole) {
    revokeAllMedia();
    state.role = Number.isInteger(Number(nextRole)) ? Number(nextRole) : -1;
    state.loaded = false;
    state.roster = [];
    state.selfId = null;
    state.creations = [];
    state.equippedSharedHat = null;
    state.roomItems = [];
    state.soundPhotos = [];
    state.feedback = [];
    state.pocketsInbox = [];
    state.pocketsSent = [];
    state.challenges = [];
    state.composites = [];
    state.glossary = [];
    state.helpOptin = { topics: [], allow_match: false };
    state.anonymousMatch = { has_match: false, topic_hint: '', candidate_count: 0 };
    state.helpOffers = [];
    state.careItems = [];
    state.quietMode = { quiet_mode: false, quiet_start: 21, quiet_end: 8 };
    suppressStage3Emit = true;
    try {
      wishStore.resetForRole(nextRole);
      giftStore.resetForRole(nextRole);
      skillStore.resetForRole(nextRole);
    } finally {
      suppressStage3Emit = false;
    }
  }

  async function apiJson(path, payload = {}) {
    const res = await fetch(path, {
      method: 'POST',
      headers: buildAuthHeaders({ 'Content-Type': 'application/json' }),
      body: JSON.stringify({ role: getRole(), ...payload }),
    });
    const body = await res.json().catch(() => ({}));
    if (!res.ok) {
      notifyIfAuthError(res.status, body);
      const err = new Error(body.message || body.detail || body.code || `请求失败 (${res.status})`);
      err.status = res.status;
      err.code = body.detail || body.code || '';
      throw err;
    }
    return body;
  }

  async function apiBinaryUpload(path, meta, blob) {
    const res = await fetch(path, {
      method: 'POST',
      headers: buildAuthHeaders({
        'X-NHB-Role': String(getRole()),
        'X-NHB-Meta': encodeMetaB64(meta),
        'Content-Type': blob.type || 'application/octet-stream',
      }),
      body: blob,
    });
    const body = await res.json().catch(() => ({}));
    if (!res.ok) {
      notifyIfAuthError(res.status, body);
      const err = new Error(body.message || body.detail || body.code || `上传失败 (${res.status})`);
      err.status = res.status;
      err.code = body.detail || body.code || '';
      throw err;
    }
    return body;
  }

  async function fetchAuthorizedBlob(assetId) {
    const res = await fetch('/api/media/fetch', {
      method: 'POST',
      headers: buildAuthHeaders({ 'Content-Type': 'application/json' }),
      body: JSON.stringify({ role: getRole(), asset_id: assetId }),
    });
    if (!res.ok) {
      const body = await res.json().catch(() => ({}));
      notifyIfAuthError(res.status, body);
      const err = new Error(body.message || body.detail || body.code || '无权读取该媒体');
      err.status = res.status;
      err.code = body.detail || body.code || '';
      throw err;
    }
    return await res.blob();
  }

  function resolveEquippedSharedHat() {
    const eq = state.roomItems.find((x) => x.slot === 'hat' && x.item_type === 'creation_version');
    if (!eq) return null;
    const match = state.creations.find((c) => c.version_id === eq.ref_id);
    return match || null;
  }

  async function refreshAll() {
    const myRole = getRole();
    try {
      const [cRes, rRes, pRes, chRes, mcRes] = await Promise.all([
        apiJson('/api/creations/list'),
        apiJson('/api/room/state'),
        apiJson('/api/pockets/list'),
        apiJson('/api/challenges/list'),
        apiJson('/api/memory-care/state'),
      ]);
      if (myRole !== getRole()) return;
      state.role = myRole;
      state.loaded = true;
      state.roster = cRes.roster || rRes.roster || [];
      state.selfId = cRes.self_id ?? rRes.self_id ?? null;
      state.creations = cRes.creations || [];
      state.roomItems = rRes.room?.items || [];
      state.soundPhotos = rRes.sound_photos || [];
      state.feedback = rRes.feedback || [];
      state.pocketsInbox = pRes.inbox || [];
      state.pocketsSent = pRes.sent || [];
      state.challenges = chRes.challenges || [];
      state.composites = chRes.composites || [];
      state.glossary = mcRes.glossary || [];
      state.helpOptin = mcRes.help_optin || { topics: [], allow_match: false };
      state.anonymousMatch = mcRes.anonymous_match || { has_match: false, topic_hint: '', candidate_count: 0 };
      state.helpOffers = mcRes.help_offers || [];
      state.careItems = mcRes.care_items || [];
      state.quietMode = mcRes.quiet_mode || { quiet_mode: false, quiet_start: 21, quiet_end: 8 };
      state.serverNow = mcRes.server_now || pRes.server_now || Date.now() / 1000;
      state.equippedSharedHat = resolveEquippedSharedHat();
      onSharedStateChanged();
    } catch {
      // Offline mode: keep local functionality working smoothly without crashing.
    }
    // Load Stage 3 E0–E5 agent state independently so 404/unupgraded services never block legacy tabs.
    wishStore.load().catch(() => {});
    giftStore.loadCapabilities().catch(() => {});
    giftStore.listTasks().then((res) => {
      if (res?.ok && res.activeTask?.task_id) {
        giftStore.loadGraph(res.activeTask.task_id).catch(() => {});
      }
    }).catch(() => {});
    skillStore.load().catch(() => {});
  }

  function otherMembers() {
    const myRole = getRole();
    if (state.roster.length) {
      return state.roster.filter((m) => m.role !== myRole);
    }
    const names = resolveMemberNames();
    return names.map((name, i) => ({ role: i, name })).filter((m) => m.role !== myRole);
  }

  function memberNameById(id) {
    const m = state.roster.find((x) => x.id === id);
    return m ? m.name : '家人';
  }

  // ---------------- B2: Share Local Hat & Collaborate ----------------

  function openShareHatModal(localHat) {
    const others = otherMembers();
    if (!others.length) {
      modal('邀请家人一起画', [
        el('p', '当前家庭里还没有其他成员。请先去「家庭」页邀请家人加入，再分享你的手绘帽子。', 'hint'),
      ]);
      return;
    }
    let targetRole = others[0].role;
    let allowRemix = true;
    let allowAttribution = true;

    const wrap = el('div', '', 'fam-form');
    wrap.append(
      el(
        'p',
        `准备把「${localHat.name}」上传并分享给指定家人。原稿默认仅保留在你的本设备，点击确认后才传给所选家人，随时可撤回。`,
        'hint',
      ),
    );

    const targetSel = document.createElement('select');
    targetSel.id = 'share-hat-target';
    targetSel.className = 'fam-input';
    for (const m of others) {
      const opt = document.createElement('option');
      opt.value = String(m.role);
      opt.textContent = m.name;
      targetSel.append(opt);
    }
    targetSel.onchange = () => {
      targetRole = Number(targetSel.value);
    };
    wrap.append(el('label', '分享给哪位家人', 'fam-label'), targetSel);

    const remixLbl = el('label', '', 'fam-check');
    const remixCb = document.createElement('input');
    remixCb.type = 'checkbox';
    remixCb.id = 'share-hat-remix';
    remixCb.checked = allowRemix;
    remixCb.onchange = () => {
      allowRemix = remixCb.checked;
    };
    remixLbl.append(remixCb, el('span', '允许对方在帽子上添新一层（合画，原图层不可改）'));
    wrap.append(remixLbl);

    const attrLbl = el('label', '', 'fam-check');
    const attrCb = document.createElement('input');
    attrCb.type = 'checkbox';
    attrCb.id = 'share-hat-attr';
    attrCb.checked = allowAttribution;
    attrCb.onchange = () => {
      allowAttribution = attrCb.checked;
    };
    attrLbl.append(attrCb, el('span', '显示我的署名（取消则匿名展示）'));
    wrap.append(attrLbl);

    const confirmBtn = makeBtn(
      '确认分享并邀请',
      async () => {
        confirmBtn.disabled = true;
        try {
          const created = await apiJson('/api/creations/create', {
            name: localHat.name,
            strokes: toServerStrokes(localHat.strokes),
            show_attribution: allowAttribution,
          });
          const cid = created.creation.creation_id;
          await apiJson('/api/creations/share', {
            creation_id: cid,
            target_role: targetRole,
            allow_remix: allowRemix,
            allow_attribution: allowAttribution,
          });
          closeSheet();
          await refreshAll();
          toast(`已把「${localHat.name}」分享给家人`);
        } catch (err) {
          toast(err?.message || '分享失败，当前未上传');
          confirmBtn.disabled = false;
        }
      },
      'primary',
      'share-hat-confirm',
    );
    wrap.append(confirmBtn);
    modal('邀请家人一起画', [wrap]);
  }

  function openCollaborateHat(creation) {
    openHatStudio(null, {
      baseLayerStrokes: fromServerStrokes(creation.merged_strokes || []),
      coCreateTarget: {
        creationId: creation.creation_id,
        parentVersionId: creation.version_id,
        onSave: async ({ name, strokes, showStudioErr }) => {
          try {
            await apiJson('/api/creations/collaborate', {
              creation_id: creation.creation_id,
              parent_version_id: creation.version_id,
              name: name || `${creation.name}·合画`,
              strokes: toServerStrokes(strokes),
              show_attribution: true,
              decline: false,
            });
            closeSheet();
            await refreshAll();
            toast('合画新层已保存，原笔迹完好保留！');
          } catch (err) {
            showStudioErr(err?.message || '保存合画版本失败');
          }
        },
      },
    });
  }

  // ---------------- B3: Feeding & Real-Audio Sound Photos ----------------

  function openFeedModal() {
    const cards = FOOD_OPTIONS.map((f) =>
      makeBtn(
        `${f.name} · ${f.desc}`,
        async () => {
          try {
            await apiJson('/api/room/feed', { food_name: f.name });
            closeSheet();
            animatePet('hop');
            say(`嚼嚼嚼～谢谢你的${f.name}，热乎乎的好满足呀！`, false);
            await refreshAll();
            toast(`已喂团团吃「${f.name}」`);
          } catch (err) {
            toast(err?.message || '暂时连不上小屋，稍后再喂吧');
          }
        },
        'option',
      ),
    );
    modal('给团团喂点心', [
      el('p', '选一份喜欢的小点心喂给团团吧。不用每日打卡，忙的时候随时回来就好。', 'hint'),
      ...cards,
    ]);
  }

  function openRecordSoundPhotoModal() {
    revokeAllMedia();
    let clipBlob = null;
    let clipUrl = null;
    let clipDurationMs = 0;

    const wrap = el('div', '', 'fam-form');
    wrap.append(
      el(
        'p',
        '录一段真实的日常声音（如煎鱼声、下雨声），试听确认后再分享给家人猜猜看。与内置「文字拟声猜谜」分开存放。',
        'hint',
      ),
    );

    const recRow = el('div', '', 'fam-row');
    const recStatus = el('p', '还没录音，点下方按钮录 1–15 秒。', 'hint');
    recStatus.id = 'sp-rec-status';
    const recBtn = makeBtn('开始录音', () => {}, 'secondary', 'sp-rec-btn');
    const playPrevBtn = makeBtn('试听录音', () => {}, 'option', 'sp-play-preview');
    playPrevBtn.hidden = true;
    recRow.append(recBtn, playPrevBtn);
    wrap.append(recRow, recStatus);

    const support = probeRecorderSupport();
    if (!support.supported) {
      recBtn.disabled = true;
      recStatus.textContent = '当前环境不支持录音，请改用文字版声音照片。';
    } else {
      const rec = createRecorder({
        maxDurationMs: 15000,
        minDurationMs: 200,
        onState: (s) => {
          if (s === 'recording') {
            recBtn.textContent = '停止录音';
            recStatus.textContent = '正在录制声音，录完点「停止录音」…';
          } else if (s === 'preparing') {
            recStatus.textContent = '正在准备麦克风…';
          } else {
            recBtn.textContent = clipBlob ? '重新录制' : '开始录音';
          }
        },
        onReady: (clip) => {
          clipBlob = clip.blob;
          clipDurationMs = clip.durationMs || 0;
          if (clipUrl) URL.revokeObjectURL(clipUrl);
          clipUrl = trackUrl(URL.createObjectURL(clip.blob));
          playPrevBtn.hidden = false;
          recStatus.textContent = `已录好 ${(clipDurationMs / 1000).toFixed(1)} 秒，可先试听再填线索。`;
        },
        onError: (info) => {
          recStatus.textContent = info?.message || '录音失败，请重试';
        },
      });
      activeInlineRecorder = rec;
      recBtn.onclick = () => {
        if (rec.isRecording()) rec.stop('user-stop');
        else rec.start();
      };
      playPrevBtn.onclick = () => {
        if (!clipUrl) return;
        const a = new Audio(clipUrl);
        activeAudio = a;
        a.play().catch(() => toast('无法试听录音'));
      };
    }

    const titleIn = el('input', '', 'fam-input');
    titleIn.id = 'sp-title';
    titleIn.placeholder = '声音标题（例如：晚饭前的厨房声音）';
    titleIn.maxLength = 60;

    const clueIn = el('input', '', 'fam-input');
    clueIn.id = 'sp-clue';
    clueIn.placeholder = '给家人的小线索（例如：滋滋作响的香味）';
    clueIn.maxLength = 120;

    const ansIn = el('input', '', 'fam-input');
    ansIn.id = 'sp-answer';
    ansIn.placeholder = '正确答案（必填，例如：煎鱼）';
    ansIn.maxLength = 60;

    const storyIn = el('input', '', 'fam-input');
    storyIn.id = 'sp-story';
    storyIn.placeholder = '揭晓时的小故事（选填）';
    storyIn.maxLength = 200;

    const shareChecks = new Set(otherMembers().map((m) => m.role));
    const shareBox = el('div', '', 'fam-checks');
    for (const m of otherMembers()) {
      const lbl = el('label', '', 'fam-check');
      const cb = document.createElement('input');
      cb.type = 'checkbox';
      cb.checked = true;
      cb.onchange = () => {
        if (cb.checked) shareChecks.add(m.role);
        else shareChecks.delete(m.role);
      };
      lbl.append(cb, el('span', `分享给 ${m.name}`));
      shareBox.append(lbl);
    }

    const submitBtn = makeBtn(
      '确认保存并分享',
      async () => {
        if (!clipBlob) {
          toast('请先录一段声音再保存');
          return;
        }
        if (!titleIn.value.trim() || !ansIn.value.trim()) {
          toast('请填写声音标题和答案');
          return;
        }
        submitBtn.disabled = true;
        try {
          await apiBinaryUpload(
            '/api/sound-photos/create',
            {
              title: titleIn.value.trim(),
              clue: clueIn.value.trim(),
              answer: ansIn.value.trim(),
              story: storyIn.value.trim(),
              duration_ms: clipDurationMs,
              share_roles: Array.from(shareChecks),
            },
            clipBlob,
          );
          revokeAllMedia();
          closeSheet();
          await refreshAll();
          toast('声音照片已保存！');
        } catch (err) {
          toast(err?.message || '保存声音照片失败');
          submitBtn.disabled = false;
        }
      },
      'primary',
      'sp-submit',
    );

    wrap.append(
      el('label', '标题', 'fam-label'),
      titleIn,
      el('label', '小线索', 'fam-label'),
      clueIn,
      el('label', '答案', 'fam-label'),
      ansIn,
      el('label', '背后的小故事', 'fam-label'),
      storyIn,
      shareBox,
      submitBtn,
    );
    modal('录一张声音照片（真实音频）', [wrap]);
  }

  async function playAuthorizedAudio(assetId, key, onStarted) {
    if (activeAudio && activeAudioKey === key && !activeAudio.paused) {
      activeAudio.pause();
      toast('已暂停播放');
      return;
    }
    revokeAllMedia();
    try {
      const blob = await fetchAuthorizedBlob(assetId);
      const url = trackUrl(URL.createObjectURL(blob));
      const audio = new Audio(url);
      activeAudio = audio;
      activeAudioKey = key;
      audio.onended = () => {
        if (activeAudio === audio) activeAudio = null;
      };
      await audio.play();
      if (onStarted) await onStarted();
    } catch (err) {
      toast(err?.message || '当前无权播放或无法播放该音频');
    }
  }

  // ---------------- C1: Time & Situation Pockets Steamer ----------------

  function openCreatePocketModal(replyTo = null) {
    revokeAllMedia();
    let clipBlob = null;
    let clipUrl = null;
    let clipDurationMs = 0;
    const others = otherMembers();
    if (!replyTo && !others.length) {
      modal('给家人留个团团', [
        el('p', '当前家庭里还没有其他成员。请先去「家庭」页邀请家人加入，再留一个时空口袋。', 'hint'),
      ]);
      return;
    }
    let recipientRole = replyTo ? replyTo.senderRole : others[0]?.role ?? 0;
    let openMode = replyTo ? 'time' : 'time';
    let situationKey = 'courage';

    const wrap = el('div', '', 'fam-form');
    wrap.append(
      el(
        'p',
        '用途说明：此留言仅保存在本机演示库中供指定收件人开启，不截取普通聊天录音，发送者可随时撤回删除，收件人可隐藏或拒收。',
        'hint',
      ),
    );

    if (!replyTo) {
      const sel = document.createElement('select');
      sel.id = 'pocket-recipient';
      sel.className = 'fam-input';
      for (const m of others) {
        const opt = document.createElement('option');
        opt.value = String(m.role);
        opt.textContent = m.name;
        sel.append(opt);
      }
      sel.onchange = () => {
        recipientRole = Number(sel.value);
      };
      wrap.append(el('label', '留给哪位家人', 'fam-label'), sel);
    }

    const titleIn = el('input', '', 'fam-input');
    titleIn.id = 'pocket-title';
    titleIn.placeholder = replyTo ? '例如：后来很顺利！' : '给这只团团起个小标签（例如：上台前听一听）';
    titleIn.value = replyTo ? '后来怎么样了' : '';
    titleIn.maxLength = 60;

    const bodyIn = document.createElement('textarea');
    bodyIn.id = 'pocket-body';
    bodyIn.className = 'fam-input';
    bodyIn.rows = 3;
    bodyIn.placeholder = '写一段想留给TA的话（没有录音权限时也可只写文字）…';
    bodyIn.maxLength = 400;

    wrap.append(el('label', '小标签', 'fam-label'), titleIn, el('label', '文字内容', 'fam-label'), bodyIn);

    // Optional dedicated voice recording
    const recRow = el('div', '', 'fam-row');
    const recStatus = el('p', '可选：录一段原声放进蒸笼（试听、重录、取消均不发布）。', 'hint');
    recStatus.id = 'pocket-rec-status';
    const recBtn = makeBtn('录制原声', () => {}, 'secondary', 'pocket-rec-btn');
    const prevBtn = makeBtn('试听原声', () => {}, 'option', 'pocket-rec-preview');
    prevBtn.hidden = true;
    const clearRecBtn = makeBtn(
      '清除原声',
      () => {
        clipBlob = null;
        clipDurationMs = 0;
        prevBtn.hidden = true;
        clearRecBtn.hidden = true;
        recStatus.textContent = '已清除录音，可重新录制或仅发文字。';
      },
      'option',
    );
    clearRecBtn.hidden = true;
    recRow.append(recBtn, prevBtn, clearRecBtn);
    wrap.append(recRow, recStatus);

    if (probeRecorderSupport().supported) {
      const rec = createRecorder({
        maxDurationMs: 30000,
        minDurationMs: 200,
        onState: (s) => {
          if (s === 'recording') {
            recBtn.textContent = '停止录音';
            recStatus.textContent = '正在录制家人原声…';
          } else {
            recBtn.textContent = clipBlob ? '重录原声' : '录制原声';
          }
        },
        onReady: (clip) => {
          clipBlob = clip.blob;
          clipDurationMs = clip.durationMs || 0;
          if (clipUrl) URL.revokeObjectURL(clipUrl);
          clipUrl = trackUrl(URL.createObjectURL(clip.blob));
          prevBtn.hidden = false;
          clearRecBtn.hidden = false;
          recStatus.textContent = `原声已录好 ${(clipDurationMs / 1000).toFixed(1)} 秒，试听满意后再封存。`;
        },
        onError: (info) => {
          recStatus.textContent = `${info?.message || '录音失败'}（可直接写文字封存）`;
        },
      });
      activeInlineRecorder = rec;
      recBtn.onclick = () => {
        if (rec.isRecording()) rec.stop('user-stop');
        else rec.start();
      };
      prevBtn.onclick = () => {
        if (!clipUrl) return;
        const a = new Audio(clipUrl);
        activeAudio = a;
        a.play().catch(() => toast('无法试听'));
      };
    } else {
      recBtn.disabled = true;
      recStatus.textContent = '当前设备无录音能力，请直接写文字封存。';
    }

    let timeSel = null;
    let sitSel = null;
    if (!replyTo) {
      const modeSel = document.createElement('select');
      modeSel.id = 'pocket-mode';
      modeSel.className = 'fam-input';
      modeSel.append(
        Object.assign(document.createElement('option'), { value: 'time', textContent: '约定时间开启（存 UTC，到时可见）' }),
        Object.assign(document.createElement('option'), { value: 'situation', textContent: '情境口袋（收件人主动点约定入口开启）' }),
      );
      wrap.append(el('label', '开启条件', 'fam-label'), modeSel);

      timeSel = document.createElement('select');
      timeSel.id = 'pocket-time-offset';
      timeSel.className = 'fam-input';
      for (const [sec, label] of [
        ['0', '立刻可开启（放到蒸笼）'],
        ['60', '1 分钟后开启'],
        ['3600', '1 小时后开启'],
        ['86400', '明天此时开启'],
      ]) {
        const opt = document.createElement('option');
        opt.value = sec;
        opt.textContent = label;
        timeSel.append(opt);
      }
      wrap.append(timeSel);

      sitSel = document.createElement('select');
      sitSel.id = 'pocket-situation';
      sitSel.className = 'fam-input';
      sitSel.hidden = true;
      for (const [k, label] of Object.entries(SITUATION_LABELS)) {
        const opt = document.createElement('option');
        opt.value = k;
        opt.textContent = label;
        sitSel.append(opt);
      }
      sitSel.onchange = () => {
        situationKey = sitSel.value;
      };
      wrap.append(sitSel);

      modeSel.onchange = () => {
        openMode = modeSel.value;
        timeSel.hidden = openMode !== 'time';
        sitSel.hidden = openMode !== 'situation';
      };
    }

    const tz = Intl.DateTimeFormat().resolvedOptions().timeZone || 'Asia/Shanghai';
    const submitBtn = makeBtn(
      replyTo ? '确认回复并封存' : '核对无误，封存进蒸笼',
      async () => {
        const title = titleIn.value.trim();
        const textBody = bodyIn.value.trim();
        if (!title) {
          toast('请先写一个小标签');
          return;
        }
        if (!textBody && !clipBlob) {
          toast('请至少写一段话或录一段原声');
          return;
        }
        submitBtn.disabled = true;
        try {
          if (replyTo) {
            const meta = {
              pocket_id: replyTo.id,
              title,
              text_body: textBody,
              duration_ms: clipDurationMs || null,
              sender_tz: tz,
            };
            if (clipBlob) await apiBinaryUpload('/api/pockets/reply', meta, clipBlob);
            else await apiJson('/api/pockets/reply', meta);
          } else {
            const offsetSec = Number(timeSel?.value || 0);
            const nowSec = Math.floor(Date.now() / 1000);
            const meta = {
              recipient_role: recipientRole,
              title,
              text_body: textBody,
              duration_ms: clipDurationMs || null,
              open_mode: openMode,
              unlock_at: openMode === 'time' ? nowSec + offsetSec : null,
              sender_tz: tz,
              situation_key: openMode === 'situation' ? situationKey : null,
            };
            if (clipBlob) await apiBinaryUpload('/api/pockets/create', meta, clipBlob);
            else await apiJson('/api/pockets/create', meta);
          }
          revokeAllMedia();
          closeSheet();
          await refreshAll();
          toast('已安稳封存进蒸笼（注意：仅本机 App 内保存，并非手机系统推送）');
        } catch (err) {
          toast(err?.message || '封存失败');
          submitBtn.disabled = false;
        }
      },
      'primary',
      'pocket-submit',
    );
    wrap.append(submitBtn);
    modal(replyTo ? '回复「后来怎么样了」' : '给家人留一个团团', [wrap]);
  }

  // ---------------- C2: Blind Challenge & Cross-Era Photo Composite ----------------

  async function openChallengeModal(challengeId) {
    revokeAllMedia();
    let resp;
    try {
      resp = await apiJson('/api/challenges/detail', { challenge_id: challengeId });
    } catch (err) {
      toast(err?.message || '无法加载这道默契题');
      return;
    }
    const d = resp.detail;
    const wrap = el('div', '', 'fam-form');
    wrap.append(
      el('p', `题目：${d.prompt}`, 'fam-title'),
      el('p', '各自先猜、再写自己的答案。双方都勾选同意后才会一起揭晓，没有输赢排名。', 'hint'),
    );

    const guessIn = el('input', '', 'fam-input');
    guessIn.id = 'ch-guess';
    guessIn.placeholder = '先猜猜家人会怎么答…';
    guessIn.value = d.my_answer?.guess_text || '';
    guessIn.maxLength = 200;

    const ansIn = el('input', '', 'fam-input');
    ansIn.id = 'ch-answer';
    ansIn.placeholder = '写下你自己的真实答案…';
    ansIn.value = d.my_answer?.answer_text || '';
    ansIn.maxLength = 200;

    const consentLbl = el('label', '', 'fam-check');
    const consentCb = document.createElement('input');
    consentCb.type = 'checkbox';
    consentCb.id = 'ch-consent-reveal';
    consentCb.checked = Boolean(d.my_answer?.consent_reveal);
    consentLbl.append(consentCb, el('span', '我同意等对方也同意后一起揭晓答案'));

    const saveAnsBtn = makeBtn(
      '保存我的猜与答',
      async () => {
        if (!ansIn.value.trim()) {
          toast('请先写下你自己的答案');
          return;
        }
        try {
          await apiJson('/api/challenges/answer', {
            challenge_id: challengeId,
            guess_text: guessIn.value.trim(),
            answer_text: ansIn.value.trim(),
            consent_reveal: consentCb.checked,
          });
          await refreshAll();
          toast('已保存！双方都同意后即可揭晓');
          openChallengeModal(challengeId);
        } catch (err) {
          toast(err?.message || '保存失败');
        }
      },
      'primary',
      'ch-save-answer',
    );
    wrap.append(
      el('label', '我的猜测', 'fam-label'),
      guessIn,
      el('label', '我的答案', 'fam-label'),
      ansIn,
      consentLbl,
      saveAnsBtn,
    );

    // Revealed answers section
    const revBox = el('div', '', 'fam-subbox');
    revBox.id = 'ch-revealed-box';
    if (d.revealed_answers && d.revealed_answers.length) {
      revBox.append(el('strong', '双向揭晓结果'));
      for (const a of d.revealed_answers) {
        revBox.append(
          el('p', `${a.member_name} 的答案：「${a.answer_text}」（TA 猜的是：${a.guess_text || '未填'}）`, 'hint'),
        );
      }
    } else {
      revBox.append(
        el(
          'p',
          d.my_answer
            ? '你已保存回答；等待另一位家人也作答并勾选同意后，才会一起揭晓答案。'
            : '暂未揭晓：需双方都作答并勾选同意揭晓后，才会互相展示答案。',
          'hint',
        ),
      );
    }
    wrap.append(revBox);

    // Same-Age Story & Cross-Era Photo Composite
    const photoSection = el('div', '', 'fam-subbox');
    photoSection.append(
      el('strong', '同龄故事与跨时空合影'),
      el('p', '可自选旧照或拍照对齐姿势，也可不传照片仅保留上方同龄文字双卡。禁止自动推断年龄或换脸。', 'hint'),
    );

    // Photo list + thumbnails
    const photos = d.photos || [];
    const loadedImgs = new Map();
    const photoList = el('div', '', 'fam-photo-grid');
    for (const p of photos) {
      const pCard = el('div', '', 'fam-photo-card');
      const imgEl = document.createElement('img');
      imgEl.alt = `${p.owner_name} ${p.age_label}`;
      imgEl.className = 'fam-thumb';
      pCard.append(
        imgEl,
        el('strong', `${p.owner_name} · ${p.age_label}`),
        el('p', p.story || '（未填故事）', 'hint'),
      );
      if (p.is_owner) {
        pCard.append(
          makeBtn(
            '撤回我的照片',
            () =>
              confirmAction('撤回这张照片？', '派生合影会立即失效，对方的私有原件不受影响。', async () => {
                try {
                  await apiJson('/api/challenges/photo-revoke', { photo_id: p.id });
                  closeSheet();
                  await refreshAll();
                  toast('已撤回照片及关联派生合影');
                } catch (err) {
                  toast(err?.message || '撤回失败');
                }
              }),
            'warn',
          ),
        );
      }
      photoList.append(pCard);
      fetchAuthorizedBlob(p.asset_id)
        .then((blob) => {
          loadedImgs.set(p.id, blob);
          imgEl.src = trackUrl(URL.createObjectURL(blob));
        })
        .catch(() => {});
    }
    photoSection.append(photoList);

    // Upload my photo form
    const ageIn = el('input', '', 'fam-input');
    ageIn.id = 'ch-photo-age';
    ageIn.placeholder = '本人标注的年龄/时期（例如：10岁那年）';
    ageIn.maxLength = 40;

    const storyIn = el('input', '', 'fam-input');
    storyIn.id = 'ch-photo-story';
    storyIn.placeholder = '写一句这张照片的故事…';
    storyIn.maxLength = 160;

    const refCb = document.createElement('input');
    refCb.type = 'checkbox';
    refCb.id = 'ch-allow-ref';
    refCb.checked = true;
    const refLbl = el('label', '', 'fam-check');
    refLbl.append(refCb, el('span', '允许家人参照姿势对齐'));

    const compCb = document.createElement('input');
    compCb.type = 'checkbox';
    compCb.id = 'ch-allow-comp';
    compCb.checked = true;
    const compLbl = el('label', '', 'fam-check');
    compLbl.append(compCb, el('span', '允许与对方生成并排跨时空合影'));

    const fileIn = document.createElement('input');
    fileIn.type = 'file';
    fileIn.id = 'ch-photo-file';
    fileIn.accept = 'image/png,image/jpeg,image/webp';
    fileIn.className = 'fam-input';

    // Optional live camera with translucent reference silhouette overlay
    const camBox = el('div', '', 'fam-cam-box');
    camBox.hidden = true;
    const camVideo = document.createElement('video');
    camVideo.autoplay = true;
    camVideo.playsInline = true;
    camVideo.muted = true;
    const camOverlay = document.createElement('img');
    camOverlay.className = 'fam-cam-silhouette';
    camOverlay.alt = '参考姿势轮廓';
    const snapBtn = makeBtn('拍下这张', () => {}, 'primary');
    const closeCamBtn = makeBtn(
      '关闭相机',
      () => {
        if (activeCameraStream) {
          activeCameraStream.getTracks().forEach((t) => t.stop());
          activeCameraStream = null;
        }
        camBox.hidden = true;
      },
      'option',
    );
    camBox.append(camVideo, camOverlay, el('div', '', 'fam-row'));
    camBox.lastChild.append(snapBtn, closeCamBtn);

    let capturedBlob = null;
    const openCamBtn = makeBtn(
      '开相机对齐姿势',
      async () => {
        onStopVoiceForCamera?.();
        if (!navigator.mediaDevices?.getUserMedia) {
          toast('当前浏览器不支持相机，请直接从相册选图');
          return;
        }
        try {
          activeCameraStream = await navigator.mediaDevices.getUserMedia({ video: { facingMode: 'user' }, audio: false });
          camVideo.srcObject = activeCameraStream;
          const refPhoto = photos.find((p) => !p.is_owner && p.allow_reference);
          if (refPhoto && loadedImgs.has(refPhoto.id)) {
            camOverlay.src = trackUrl(URL.createObjectURL(loadedImgs.get(refPhoto.id)));
            camOverlay.hidden = false;
          } else {
            camOverlay.hidden = true;
          }
          camBox.hidden = false;
        } catch {
          toast('未获得相机权限，可以直接从相册选照片或仅写文字故事');
        }
      },
      'option',
    );

    snapBtn.onclick = () => {
      const c = document.createElement('canvas');
      c.width = camVideo.videoWidth || 320;
      c.height = camVideo.videoHeight || 240;
      const ctx = c.getContext('2d');
      if (ctx) ctx.drawImage(camVideo, 0, 0, c.width, c.height);
      c.toBlob((blob) => {
        capturedBlob = blob;
        if (activeCameraStream) {
          activeCameraStream.getTracks().forEach((t) => t.stop());
          activeCameraStream = null;
        }
        camBox.hidden = true;
        toast('已拍好照片，点「上传我的同龄照片」保存');
      }, 'image/jpeg', 0.85);
    };

    const uploadPhotoBtn = makeBtn(
      '上传我的同龄照片',
      async () => {
        const blob = capturedBlob || fileIn.files?.[0];
        if (!blob) {
          toast('请先选择一张图片或用相机拍一张');
          return;
        }
        if (!ageIn.value.trim()) {
          toast('请先填写你标注的年龄/时期');
          return;
        }
        uploadPhotoBtn.disabled = true;
        try {
          await apiBinaryUpload(
            '/api/challenges/photo',
            {
              challenge_id: challengeId,
              age_label: ageIn.value.trim(),
              story: storyIn.value.trim(),
              allow_reference: refCb.checked,
              allow_composite: compCb.checked,
              reference_roles: refCb.checked ? otherMembers().map((m) => m.role) : [],
            },
            blob,
          );
          await refreshAll();
          toast('同龄照片已保存（仅按你勾选的范围共享）');
          openChallengeModal(challengeId);
        } catch (err) {
          toast(err?.message || '上传照片失败');
          uploadPhotoBtn.disabled = false;
        }
      },
      'secondary',
      'ch-upload-photo',
    );

    photoSection.append(ageIn, storyIn, refLbl, compLbl, fileIn, openCamBtn, camBox, uploadPhotoBtn);

    // Create composite button if my photo + another photo both allow composite
    const myPhoto = photos.find((p) => p.is_owner && p.allow_composite);
    const otherPhoto = photos.find((p) => !p.is_owner && p.allow_composite);
    if (myPhoto && otherPhoto) {
      photoSection.append(
        makeBtn(
          '生成跨时空并排合影（需双方确认）',
          async () => {
            try {
              const leftBlob = loadedImgs.get(myPhoto.id) || (await fetchAuthorizedBlob(myPhoto.asset_id));
              const rightBlob = loadedImgs.get(otherPhoto.id) || (await fetchAuthorizedBlob(otherPhoto.asset_id));
              const [leftImg, rightImg] = await Promise.all([loadImgFromBlob(leftBlob), loadImgFromBlob(rightBlob)]);
              const compPng = await buildCompositePngCanvas(
                leftImg,
                rightImg,
                `${myPhoto.owner_name} · ${myPhoto.age_label}`,
                `${otherPhoto.owner_name} · ${otherPhoto.age_label}`,
              );
              if (compPng) {
                await apiBinaryUpload(
                  '/api/challenges/composite',
                  {
                    challenge_id: challengeId,
                    left_photo_id: myPhoto.id,
                    right_photo_id: otherPhoto.id,
                  },
                  compPng,
                );
              } else {
                await apiJson('/api/challenges/composite', {
                  challenge_id: challengeId,
                  left_photo_id: myPhoto.id,
                  right_photo_id: otherPhoto.id,
                });
              }
              await refreshAll();
              toast('合影已生成预览，需双方都点「同意放入回忆」才会展示');
              openChallengeModal(challengeId);
            } catch (err) {
              toast(err?.message || '生成合影失败');
            }
          },
          'primary',
          'ch-create-composite',
        ),
      );
    }

    // Pending composites needing my consent
    for (const pc of d.pending_composites || []) {
      const box = el('div', '', 'fam-subbox');
      box.append(
        el(
          'p',
          pc.my_consent
            ? '你已同意这张跨时空合影，正在等待另一位家人确认。'
            : '家人生成了一张跨时空并排合影，等你预览并同意后才会放入双方回忆。',
          'hint',
        ),
      );
      if (!pc.my_consent) {
        box.append(
          makeBtn(
            '同意放入回忆',
            async () => {
              try {
                await apiJson('/api/challenges/composite-consent', {
                  composite_id: pc.id,
                  consent: true,
                });
                await refreshAll();
                toast('已同意保存这份跨时空合影！');
                openChallengeModal(challengeId);
              } catch (err) {
                toast(err?.message || '确认失败');
              }
            },
            'primary',
            'ch-consent-composite',
          ),
        );
      }
      box.append(
        makeBtn(
          '撤回这张合影',
          async () => {
            await apiJson('/api/challenges/composite-revoke', { composite_id: pc.id });
            await refreshAll();
            toast('已撤回合影');
            openChallengeModal(challengeId);
          },
          'warn',
        ),
      );
      photoSection.append(box);
    }

    // Approved composites
    for (const vc of d.composites || []) {
      const l = vc.left || {};
      const r = vc.right || {};
      const box = el('div', '', 'fam-subbox');
      box.append(
        el('strong', `已保存的跨时空合影（${vc.scope === 'family' ? '全家可见' : '仅参与者可见'}）`),
        el('p', `${l.owner_name || '家人'}(${l.age_label || ''}) × ${r.owner_name || '家人'}(${r.age_label || ''})`, 'hint'),
      );
      if (vc.scope !== 'family') {
        box.append(
          makeBtn(
            '同意扩至全家可见（需双方再次确认）',
            async () => {
              await apiJson('/api/challenges/composite-consent', {
                composite_id: vc.id,
                consent: true,
                family_scope_consent: true,
              });
              await refreshAll();
              toast('已记录全家可见同意');
              openChallengeModal(challengeId);
            },
            'option',
          ),
        );
      }
      photoSection.append(box);
    }

    wrap.append(photoSection);
    modal('猜猜家人选了什么', [wrap]);
  }

  // ---------------- Renderers for Tabs 0, 1, 2, 3 ----------------

  function renderHomeExtras(quickContainer, homeSection) {
    // 1. Quiet companion mode indicator on #home
    const isQuiet = Boolean(state.quietMode?.quiet_mode);
    homeSection.dataset.quietCompanion = isQuiet ? 'true' : 'false';

    // Quiet banner, due care pill, or dismissible Stage 3 surprise entry
    let banner = document.getElementById('home-family-banner');
    if (!banner) {
      banner = el('div', '', 'home-family-banner');
      banner.id = 'home-family-banner';
      const anchor = document.getElementById('bubble-wrap') || document.getElementById('bubble');
      if (anchor && anchor.parentNode) anchor.insertAdjacentElement('afterend', banner);
      else homeSection.prepend(banner);
    }
    banner.replaceChildren();

    if (isQuiet) {
      const qBar = el('div', '', 'fam-pill-banner');
      qBar.id = 'quiet-mode-banner';
      qBar.append(
        el('span', '安静陪伴中 · 不监听、不打扰'),
        makeBtn(
          '退出安静陪伴',
          async () => {
            await apiJson('/api/quiet/set', { enabled: false });
            await refreshAll();
            toast('已退出安静陪伴模式');
          },
          'link',
          'exit-quiet-btn',
        ),
      );
      banner.append(qBar);
    } else {
      // Show due in-app care items (D1) if any are ready/delivered and not yet acknowledged
      const dueCare = state.careItems.find(
        (c) =>
          (c.status === 'delivered' || c.status === 'confirmed') &&
          c.due_at <= state.serverNow &&
          !c.recipient_visible,
      );
      if (dueCare) {
        const cBar = el('div', '', 'fam-pill-banner');
        cBar.id = 'due-care-banner';
        cBar.append(
          el('span', `App内提醒：${dueCare.wording}`),
          makeBtn(
            '收到啦',
            async () => {
              await apiJson('/api/care/ack', { care_id: dueCare.id });
              await refreshAll();
              toast('已标记收到');
            },
            'link',
          ),
        );
        banner.append(cBar);
      } else {
        const renderedSkillBar = skillRenderer.renderHomeSkillBar(banner, {
          onSay: (txt) => say(txt, false),
        });
        if (!renderedSkillBar) {
          giftRenderer.renderHomeSurpriseBanner(quickContainer);
        }
      }
    }
    banner.hidden = banner.childElementCount === 0;

    // 2. Quick action chip for 喂点心 (B3)
    if (!isQuiet && quickContainer) {
      const feedChip = makeBtn('喂点心', openFeedModal, '', 'feed-chip');
      quickContainer.append(feedChip);
    }
  }

  function renderGrowthExtensions(page, localHats) {
    // Wire B2 "邀请一起画" button onto each local hat card already rendered by main.js
    const localCards = page.querySelectorAll('#local-hat-list .hat-card');
    localCards.forEach((card, idx) => {
      const hat = localHats[idx];
      const btns = card.querySelector('.hat-card-btns');
      if (hat && btns && !btns.querySelector('.share-hat-btn')) {
        btns.append(makeBtn('邀请一起画', () => openShareHatModal(hat), 'share-hat-btn'));
      }
    });

    // B3: Usage feedback banner ("你教我的派上用场啦")
    if (state.feedback.length) {
      const fbHead = el('div', '', 'section-head');
      fbHead.append(el('h2', '温暖回响'));
      fbHead.setAttribute('data-shelf', 'lesson');
    page.append(fbHead);
      const fbList = el('div', '', 'fam-stack');
      fbList.id = 'usage-feedback-list';
      for (const fb of state.feedback) {
        const card = el('div', '', 'fam-card');
        card.append(
          el('strong', fb.summary),
          el('small', '来自家人的真实使用（不披露对方身份与私聊）'),
          makeBtn(
            '真开心',
            async () => {
              await apiJson('/api/room/feedback-ack', { event_id: fb.id });
              await refreshAll();
            },
            'option',
          ),
        );
        fbList.append(card);
      }
      page.append(fbList);
    }

    // B2: Shared & Co-created Hats
    const shHead = el('div', '', 'section-head');
    shHead.append(el('h2', '全家合画的小帽子'));
    shHead.setAttribute('data-shelf', 'hat');
    page.append(shHead);
    const shList = el('div', '', 'hat-grid');
    shList.id = 'shared-hat-list';
    if (!state.creations.length) {
      const empty = el('div', '', 'card-box');
      empty.append(el('p', '还没有共享或合画的帽子。在上方本设备帽子上点「邀请一起画」，就能和家人叠层合画。', 'hint'));
      shList.append(empty);
    } else {
      for (const c of state.creations) {
        const card = el('div', '', 'hat-card');
        const thumb = el('div', '', 'hat-card-thumb');
        thumb.append(createHatPreviewSvgElement(fromServerStrokes(c.merged_strokes || []), { cropped: true }));
        const body = el('div', '', 'hat-card-body');
        const isEq = state.equippedSharedHat?.version_id === c.version_id;
        const titleEl = el('strong', c.name);
        if (isEq) titleEl.append(el('span', '佩戴中', 'badge'));
        if (c.is_co_created) titleEl.append(el('span', '合画', 'badge'));
        const authors = c.visible_authors?.length ? c.visible_authors.join(' + ') : '匿名家人';
        body.append(
          titleEl,
          el('small', `作者：${authors} · 共 ${c.layers?.length || 1} 层`),
        );
        const btns = el('div', '', 'hat-card-btns');
        btns.append(
          makeBtn(
            isEq ? '摘下' : '戴上',
            async () => {
              if (isEq) {
                await apiJson('/api/room/unequip', { slot: 'hat', ref_id: c.version_id });
                toast('已摘下共享帽子');
              } else {
                await apiJson('/api/room/equip', {
                  slot: 'hat',
                  item_type: 'creation_version',
                  ref_id: c.version_id,
                  title: c.name,
                });
                toast(`已戴上「${c.name}」`);
              }
              await refreshAll();
            },
            isEq ? 'equipped' : '',
          ),
        );
        if (c.can_remix) {
          btns.append(
            makeBtn('帮TA加一笔', () => openCollaborateHat(c), 'primary'),
            makeBtn(
              '谢绝合画',
              async () => {
                await apiJson('/api/creations/collaborate', {
                  creation_id: c.creation_id,
                  parent_version_id: c.version_id,
                  decline: true,
                });
                await refreshAll();
                toast('已礼貌谢绝本次合画邀请');
              },
              '',
            ),
          );
        }
        if (c.is_owner) {
          btns.append(
            makeBtn(
              '撤回分享',
              () =>
                confirmAction('撤回这顶帽子的分享？', '撤回后派生合画层与家人佩戴会立即清除，你的原稿保留。', async () => {
                  await apiJson('/api/creations/revoke', { creation_id: c.creation_id });
                  closeSheet();
                  await refreshAll();
                  toast('已撤回分享与派生层');
                }),
              'warn',
            ),
          );
        }
        body.append(btns);
        card.append(thumb, body);
        shList.append(card);
      }
    }
    page.append(shList);

    // B3: Real-Audio Sound Photos (clearly distinguished from built-in text riddles)
    const spHead = el('div', '', 'section-head');
    spHead.append(
      el('h2', '声音照片'),
      makeBtn('录一张声音照片', openRecordSoundPhotoModal, 'primary', 'open-record-sp'),
    );
    spHead.setAttribute('data-shelf', 'sound');
    page.append(spHead);
    page.append(el('p', '把熟悉的声音录下来，请家人猜猜听到了什么。', 'hint'));
    const spList = el('div', '', 'fam-stack');
    spList.id = 'sound-photo-list';
    if (!state.soundPhotos.length) {
      const empty = el('div', '', 'card-box');
      empty.append(el('p', '还没有真实录音的声音照片。录一段厨房煎鱼或下雨的声音给家人猜吧！', 'hint'));
      spList.append(empty);
    } else {
      for (const sp of state.soundPhotos) {
        const card = el('div', '', 'fam-card');
        card.append(
          el('strong', `${sp.title}（${sp.owner_name} 录的真实声音）`),
          el('p', `线索：${sp.clue || '闭上眼睛听一听吧'}`, 'hint'),
        );
        const row = el('div', '', 'fam-row');
        row.append(
          makeBtn('播放声音', () => playAuthorizedAudio(sp.asset_id, `sp:${sp.id}`), 'secondary'),
          makeBtn(
            '猜一猜/揭晓',
            () => {
              const gIn = el('input', '', 'fam-input');
              gIn.id = 'sp-guess-input';
              gIn.placeholder = '输入你的猜测，或直接点揭晓…';
              const resP = el('p', '', 'hint');
              resP.id = 'sp-guess-result';
              modal(`猜猜这段声音：${sp.title}`, [
                el('p', `线索：${sp.clue || '听声音猜一猜'}`, 'hint'),
                gIn,
                resP,
                makeBtn(
                  '提交猜测',
                  async () => {
                    const out = await apiJson('/api/sound-photos/play', {
                      sound_photo_id: sp.id,
                      guess: gIn.value.trim() || '猜一猜',
                      reveal: true,
                    });
                    const p = out.play;
                    resP.textContent = `答案：${p.answer}${p.story ? ' · ' + p.story : ''}`;
                    await refreshAll();
                  },
                  'primary',
                  'sp-guess-submit',
                ),
              ]);
            },
            'option',
          ),
        );
        if (sp.is_owner) {
          row.append(
            makeBtn(
              '撤回',
              () =>
                confirmAction('撤回这张声音照片？', '撤回后家人无法再播放该音频。', async () => {
                  await apiJson('/api/sound-photos/revoke', { sound_photo_id: sp.id });
                  closeSheet();
                  await refreshAll();
                  toast('已撤回声音照片');
                }),
              'warn',
            ),
          );
        }
        card.append(row);
        spList.append(card);
      }
    }
    page.append(spList);

    // B3: Room items + Feed shortcut
    const roomHead = el('div', '', 'section-head');
    roomHead.append(el('h2', '小屋喂养与摆件'), makeBtn('喂点心', openFeedModal, 'secondary'));
    roomHead.setAttribute('data-shelf', 'room');
    page.append(roomHead);
    const feedItem = state.roomItems.find((x) => x.slot === 'feed');
    const roomCard = el('div', '', 'fam-card');
    roomCard.append(
      el(
        'p',
        feedItem
          ? `最近喂过「${feedItem.title}」（累计温馨互动 ${feedItem.meta?.feed_count || 1} 次，无打卡惩罚）。`
          : '随时可以喂团团吃点心，不要求每天打卡。',
        'hint',
      ),
    );
    const learned = getData()?.learned || [];
    if (learned.length) {
      const shelfRow = el('div', '', 'fam-row');
      for (const l of learned) {
        shelfRow.append(
          makeBtn(
            `用「${l.body}」`,
            async () => {
              try {
                await apiJson('/api/room/skill-use', { grant_version: l.id });
                await refreshAll();
                toast(`体验了「${l.body}」`);
              } catch (err) {
                toast(err?.message || '当前本领已失效');
              }
            },
            'option',
          ),
        );
      }
      roomCard.append(shelfRow);
    }
    page.append(roomCard);

    // C3: Family Glossary
    const glHead = el('div', '', 'section-head');
    glHead.append(
      el('h2', '家庭词典'),
      makeBtn(
        '添加词条',
        () => {
          const termIn = el('input', '', 'fam-input');
          termIn.id = 'gl-term';
          termIn.placeholder = '家庭称呼或习惯（例如：小太阳）';
          const meanIn = el('input', '', 'fam-input');
          meanIn.id = 'gl-meaning';
          meanIn.placeholder = '含义说明（例如：小满的小名）';
          modal('添加到家庭词典', [
            el('p', '私人记忆不会自动进入词典，需你确认后才供全家用词理解。可随时更正、停用或撤回。', 'hint'),
            termIn,
            meanIn,
            makeBtn(
              '我确认加入家庭词典',
              async () => {
                if (!termIn.value.trim() || !meanIn.value.trim()) {
                  toast('请填写词条和含义');
                  return;
                }
                try {
                  await apiJson('/api/glossary/add', {
                    term: termIn.value.trim(),
                    meaning: meanIn.value.trim(),
                    confirmed: true,
                  });
                  closeSheet();
                  await refreshAll();
                  toast('已加入家庭词典');
                } catch (err) {
                  toast(err?.message || '添加失败');
                }
              },
              'primary',
              'gl-submit',
            ),
          ]);
        },
        'secondary',
        'open-add-glossary',
      ),
    );
    glHead.setAttribute('data-shelf', 'glossary');
    page.append(glHead);
    const glList = el('div', '', 'fam-stack');
    glList.id = 'glossary-list';
    const activeGl = state.glossary.filter((g) => g.status !== 'revoked');
    if (!activeGl.length) {
      const empty = el('div', '', 'card-box');
      empty.append(el('p', '还没有家庭专用词条。经本人确认后可在这里记下昵称与小习惯。', 'hint'));
      glList.append(empty);
    } else {
      for (const g of activeGl) {
        const card = el('div', '', 'fam-card');
        card.append(
          el('strong', `${g.term} = ${g.meaning}`),
          el('small', `来源：${memberNameById(g.owner)} · 状态：${g.status === 'active' ? '生效中' : '已停用'}`),
        );
        if (g.owner === state.selfId) {
          const row = el('div', '', 'fam-row');
          row.append(
            makeBtn(
              g.status === 'active' ? '停用' : '启用',
              async () => {
                await apiJson('/api/glossary/status', {
                  term_id: g.id,
                  status: g.status === 'active' ? 'disabled' : 'active',
                });
                await refreshAll();
              },
              'option',
            ),
            makeBtn(
              '撤回',
              async () => {
                await apiJson('/api/glossary/status', { term_id: g.id, status: 'revoked' });
                await refreshAll();
                toast('词条已撤回');
              },
              'warn',
            ),
          );
          card.append(row);
        }
        glList.append(card);
      }
    }
    page.append(glList);

    // Stage 3 E5: Multi-step Bounded Skills Wizard (Growth tab)
    const skillHead = el('div', '', 'section-head');
    skillHead.append(el('h2', '教团团做事'));
    skillHead.setAttribute('data-shelf', 'skill');
    page.append(skillHead);
    skillRenderer.renderSkillsCard(page);

    // Stage 3 E0: Wishes & Granular Purpose Grants (personal view)
    const wishHead = el('div', '', 'section-head');
    wishHead.append(el('h2', '心愿核对与用途授权'));
    wishHead.setAttribute('data-shelf', 'wish');
    page.append(wishHead);
    wishRenderer.renderWishesCard(page);
  }

  function renderFamilyExtensions(page) {
    // Stage 3 E1–E3: Surprise Gift Workbench, E2 Vision Helper & E0 Wishes
    const giftHead = el('div', '', 'section-head');
    giftHead.append(el('h2', '给家人选礼物'));
    giftHead.setAttribute('data-shelf', 'gift');
    page.append(giftHead);
    giftRenderer.renderGiftWorkbenchCard(page);
    giftRenderer.renderVisionHelperCard(page);
    wishRenderer.renderWishesCard(page);

    // C1: Time & Situation Pockets Steamer
    const pkHead = el('div', '', 'section-head');
    pkHead.append(
      el('h2', '时空口袋'),
      makeBtn('给家人留个团团', () => openCreatePocketModal(null), 'primary', 'open-create-pocket'),
    );
    pkHead.setAttribute('data-shelf', 'pocket');
    page.append(pkHead);
    page.append(el('p', '给家人留一段话，约好时间或情境再打开。留言只在团团里显示。', 'hint'));

    const inboxWrap = el('div', '', 'fam-stack');
    inboxWrap.id = 'pocket-inbox';
    if (!state.pocketsInbox.length) {
      const empty = el('div', '', 'card-box');
      empty.append(el('p', '蒸笼里还没有别人留给你的口袋。', 'hint'));
      inboxWrap.append(empty);
    } else {
      for (const pk of state.pocketsInbox) {
        const card = el('div', '', 'fam-card');
        const stateText =
          pk.state === 'locked'
            ? `未到期已封存（${fmtLocalTime(pk.unlock_at)} 可开启）`
            : pk.state === 'ready'
              ? '可开启'
              : pk.state === 'situation_sealed'
                ? `情境口袋 · ${SITUATION_LABELS[pk.situation_key] || '约定情境'}`
                : pk.state === 'played'
                  ? '已播放'
                  : '已打开';
        card.append(
          el('strong', `${pk.title} · 来自 ${pk.sender_name}`),
          el('small', stateText),
        );
        if (pk.status === 'sealed') {
          const row = el('div', '', 'fam-row');
          if (pk.open_mode === 'situation') {
            row.append(
              makeBtn(
                SITUATION_LABELS[pk.situation_key] || '打开情境口袋',
                async () => {
                  try {
                    await apiJson('/api/pockets/open', {
                      pocket_id: pk.id,
                      trigger_situation: pk.situation_key,
                    });
                    await refreshAll();
                    toast('口袋已轻轻打开');
                  } catch (err) {
                    toast(err?.message || '暂无法打开');
                  }
                },
                'primary',
              ),
            );
          } else {
            const openBtn = makeBtn(
              pk.can_open ? '打开蒸笼' : '还没到时间',
              async () => {
                try {
                  await apiJson('/api/pockets/open', { pocket_id: pk.id });
                  await refreshAll();
                  toast('口袋已打开！');
                } catch (err) {
                  toast(err?.message || '还没到约定时间哦');
                }
              },
              pk.can_open ? 'primary' : 'option',
            );
            openBtn.disabled = !pk.can_open;
            row.append(openBtn);
          }
          row.append(
            makeBtn(
              '隐藏/拒收',
              async () => {
                await apiJson('/api/pockets/decline', { pocket_id: pk.id, action: 'decline' });
                await refreshAll();
                toast('已隐藏该口袋（不会打扰对方）');
              },
              'option',
            ),
          );
          card.append(row);
        } else {
          if (pk.text_body) card.append(el('p', pk.text_body));
          const row = el('div', '', 'fam-row');
          if (pk.has_audio && pk.asset_id) {
            row.append(
              makeBtn(
                '播放原声',
                () =>
                  playAuthorizedAudio(pk.asset_id, `pk:${pk.id}`, async () => {
                    await apiJson('/api/pockets/played', { pocket_id: pk.id });
                    await refreshAll();
                  }),
                'secondary',
              ),
            );
          }
          row.append(
            makeBtn(
              '回复后来怎么样了',
              () => openCreatePocketModal({ id: pk.id, senderRole: 0 }),
              'option',
            ),
            makeBtn(
              '隐藏',
              async () => {
                await apiJson('/api/pockets/decline', { pocket_id: pk.id, action: 'hide' });
                await refreshAll();
              },
              'option',
            ),
          );
          card.append(row);
        }
        inboxWrap.append(card);
      }
    }
    page.append(inboxWrap);

    if (state.pocketsSent.length) {
      const sentWrap = el('div', '', 'fam-stack');
      sentWrap.id = 'pocket-sent';
      sentWrap.append(el('p', '我放进蒸笼的口袋（情境口袋不会向你透露对方是否求助过）：', 'hint'));
      for (const sp of state.pocketsSent) {
        const card = el('div', '', 'fam-card');
        const stLabel =
          sp.status === 'revoked'
            ? '已撤回'
            : sp.status === 'replied'
              ? '对方已回复'
              : sp.status === 'played'
                ? '已播放'
                : sp.status === 'opened'
                  ? '已打开'
                  : '已保存封存';
        card.append(
          el('strong', `给 ${sp.recipient_name}：${sp.title}`),
          el('small', `${sp.open_mode === 'time' ? '约定时间' : '情境口袋'} · ${stLabel}`),
        );
        if (sp.status !== 'revoked') {
          card.append(
            makeBtn(
              '撤回口袋',
              async () => {
                revokeAllMedia();
                await apiJson('/api/pockets/revoke', { pocket_id: sp.id });
                await refreshAll();
                toast('已撤回该时空口袋并停止音频访问');
              },
              'warn',
            ),
          );
        }
        sentWrap.append(card);
      }
      page.append(sentWrap);
    }

    // C2: Family Challenges & Cross-Era Composites
    const chHead = el('div', '', 'section-head');
    chHead.append(
      el('h2', '家庭默契挑战'),
      makeBtn(
        '发起同题挑战',
        () => {
          const pIn = el('input', '', 'fam-input');
          pIn.id = 'new-ch-prompt';
          pIn.placeholder = '输入一道轻松的家庭问题…';
          pIn.value = CHALLENGE_PRESETS[0];
          const presetRow = el('div', '', 'fam-row');
          for (const pr of CHALLENGE_PRESETS) {
            presetRow.append(makeBtn(pr.slice(0, 10) + '…', () => { pIn.value = pr; }, 'option'));
          }
          modal('发起家庭默契题', [
            el('p', '各自盲答、双方同意再揭晓，揭晓后可拍同龄跨时空合影。', 'hint'),
            presetRow,
            pIn,
            makeBtn(
              '发起题目',
              async () => {
                if (!pIn.value.trim()) return;
                const res = await apiJson('/api/challenges/create', { prompt: pIn.value.trim() });
                closeSheet();
                await refreshAll();
                openChallengeModal(res.challenge.id);
              },
              'primary',
              'create-ch-submit',
            ),
          ]);
        },
        'primary',
        'open-create-challenge',
      ),
    );
    chHead.setAttribute('data-shelf', 'challenge');
    page.append(chHead);
    const chList = el('div', '', 'fam-stack');
    chList.id = 'challenge-list';
    if (!state.challenges.length) {
      const empty = el('div', '', 'card-box');
      empty.append(el('p', '还没有默契题。发起一道，和家人盲猜互答、拍一张跨时空合影吧！', 'hint'));
      chList.append(empty);
    } else {
      for (const ch of state.challenges) {
        const card = el('div', '', 'fam-card');
        card.append(
          el('strong', ch.prompt),
          el('small', `${ch.creator_name} 发起 · 已有 ${ch.participant_count ?? 0} 人作答`),
          makeBtn('进入答题 / 合影', () => openChallengeModal(ch.id), 'secondary'),
        );
        chList.append(card);
      }
    }
    page.append(chList);

    // C3: Double-Consent Help Matching
    const hmHead = el('div', '', 'section-head');
    hmHead.append(el('h2', '家人互助'));
    hmHead.setAttribute('data-shelf', 'help');
    page.append(hmHead);
    const hmCard = el('div', '', 'fam-card');
    hmCard.id = 'help-match-card';
    const topicsIn = el('input', '', 'fam-input');
    topicsIn.id = 'help-topics-input';
    topicsIn.placeholder = '愿意被匿名匹配的话题（逗号分隔，例如：舞台紧张,数学题）';
    topicsIn.value = (state.helpOptin.topics || []).join(',');
    const optLbl = el('label', '', 'fam-check');
    const optCb = document.createElement('input');
    optCb.type = 'checkbox';
    optCb.id = 'help-allow-match';
    optCb.checked = Boolean(state.helpOptin.allow_match);
    optLbl.append(optCb, el('span', '我许可匿名话题匹配（许可匹配不等于自动披露内容或身份）'));
    hmCard.append(
      topicsIn,
      optLbl,
      makeBtn(
        '保存匹配偏好',
        async () => {
          const tags = topicsIn.value
            .split(/[,，、]/)
            .map((s) => s.trim())
            .filter(Boolean);
          await apiJson('/api/help/optin', { topics: tags, allow_match: optCb.checked });
          await refreshAll();
          toast('已更新双向匹配偏好');
        },
        'secondary',
        'help-optin-save',
      ),
    );
    if (state.anonymousMatch.has_match) {
      hmCard.append(
        el(
          'p',
          `有家人也开启了「${state.anonymousMatch.topic_hint}」相关互助（匿名提示，未披露对方身份与内容）。你可以先核对对象、用途和原话，再由对方决定是否接受。`,
          'hint',
        ),
        makeBtn(
          '核对并发送互助邀请',
          () => {
            const others = otherMembers();
            if (!others.length) {
              modal('核对互助邀请', [el('p', '当前家庭里还没有其他成员，请先邀请家人加入。', 'hint')]);
              return;
            }
            const rSel = document.createElement('select');
            rSel.id = 'offer-target';
            rSel.className = 'fam-input';
            for (const m of others) {
              rSel.append(Object.assign(document.createElement('option'), { value: String(m.role), textContent: m.name }));
            }
            const purpIn = el('input', '', 'fam-input');
            purpIn.id = 'offer-purpose';
            purpIn.value = `分享关于「${state.anonymousMatch.topic_hint}」的小经验`;
            const wordIn = el('input', '', 'fam-input');
            wordIn.id = 'offer-wording';
            wordIn.placeholder = '写一句真诚的原话给对方…';
            modal('核对互助邀请', [
              el('p', '对方接受后团团就会退场，把交流交还给你们本人。', 'hint'),
              rSel,
              purpIn,
              wordIn,
              makeBtn(
                '确认发送',
                async () => {
                  if (!wordIn.value.trim()) return;
                  try {
                    await apiJson('/api/help/offer', {
                      recipient_role: Number(rSel.value),
                      topic: state.anonymousMatch.topic_hint,
                      purpose: purpIn.value.trim(),
                      wording: wordIn.value.trim(),
                      confirmed: true,
                    });
                    closeSheet();
                    await refreshAll();
                    toast('已发出互助邀请');
                  } catch (err) {
                    toast(err?.message || '发送失败');
                  }
                },
                'primary',
                'offer-confirm-send',
              ),
            ]);
          },
          'primary',
          'open-send-offer',
        ),
      );
    }
    for (const o of state.helpOffers) {
      const oBox = el('div', '', 'fam-subbox');
      const isRecipient = o.recipient === state.selfId;
      oBox.append(
        el('strong', `互助邀请：${o.topic}（${o.status}）`),
        el('p', `用途：${o.purpose} · 原话：${o.wording || '（已清空）'}`, 'hint'),
      );
      if (o.status === 'pending') {
        const row = el('div', '', 'fam-row');
        if (isRecipient) {
          row.append(
            makeBtn(
              '接受并交由家人聊',
              async () => {
                await apiJson('/api/help/respond', { offer_id: o.id, decision: 'accept' });
                await refreshAll();
                toast('已接受，团团已安静退场');
              },
              'primary',
            ),
            makeBtn(
              '婉拒',
              async () => {
                await apiJson('/api/help/respond', { offer_id: o.id, decision: 'decline' });
                await refreshAll();
              },
              'option',
            ),
          );
        } else {
          row.append(
            makeBtn(
              '撤回邀请',
              async () => {
                await apiJson('/api/help/respond', { offer_id: o.id, decision: 'revoke' });
                await refreshAll();
              },
              'warn',
            ),
          );
        }
        oBox.append(row);
      }
      hmCard.append(oBox);
    }
    page.append(hmCard);

    // D1: Care Reminders & Quiet Companionship
    const d1Head = el('div', '', 'section-head');
    d1Head.append(el('h2', '关怀与提醒'));
    d1Head.setAttribute('data-shelf', 'care');
    page.append(d1Head);
    const d1Card = el('div', '', 'fam-card');
    d1Card.id = 'care-quiet-card';
    const isQuiet = Boolean(state.quietMode?.quiet_mode);
    d1Card.append(
      el(
        'p',
        '所有关怀提醒都需你先预览并确认，默认仅在 App 内展示（绝不自动发微信推送），21:00–08:00 静默不打扰；如果我们在聊天里已经聊过这件事，会自动取消追问。',
        'hint',
      ),
      makeBtn(
        isQuiet ? '安静陪伴模式：已开启（点此退出）' : '开启安静陪伴模式（仅动画，不监听不打扰）',
        async () => {
          await apiJson('/api/quiet/set', { enabled: !isQuiet });
          await refreshAll();
          toast(!isQuiet ? '已进入安静陪伴模式' : '已退出安静陪伴模式');
        },
        isQuiet ? 'equipped' : 'secondary',
        'toggle-quiet-companion',
      ),
      makeBtn(
        '预约一条 App 内关怀提醒',
        () => {
          const topicIn = el('input', '', 'fam-input');
          topicIn.id = 'care-topic';
          topicIn.placeholder = '提醒主题（例如：明天上台演讲）';
          const wordIn = el('input', '', 'fam-input');
          wordIn.id = 'care-wording';
          wordIn.placeholder = '提醒文案（例如：演讲准备得怎么样啦？）';
          const offSel = document.createElement('select');
          offSel.id = 'care-offset';
          offSel.className = 'fam-input';
          offSel.append(
            Object.assign(document.createElement('option'), { value: '120', textContent: '2 分钟后（仅 App 内展示）' }),
            Object.assign(document.createElement('option'), { value: '3600', textContent: '1 小时后（仅 App 内展示）' }),
            Object.assign(document.createElement('option'), { value: '86400', textContent: '明天此时（仅 App 内展示）' }),
          );
          modal('预览关怀提醒', [
            el('p', '渠道：仅 App 内展示 · 静默时段：21:00–08:00 · 可随时取消。确认后才会排队。', 'hint'),
            topicIn,
            wordIn,
            offSel,
            makeBtn(
              '生成预览并确认',
              async () => {
                if (!topicIn.value.trim() || !wordIn.value.trim()) {
                  toast('请填写主题和文案');
                  return;
                }
                try {
                  const dueAt = Math.floor(Date.now() / 1000) + Number(offSel.value);
                  const prev = await apiJson('/api/care/preview', {
                    topic: topicIn.value.trim(),
                    wording: wordIn.value.trim(),
                    due_at: dueAt,
                    channel: 'in_app',
                  });
                  const cid = prev.care.id;
                  confirmAction(
                    '确认预约这条 App 内提醒？',
                    `主题：${prev.care.topic}\n内容：${prev.care.wording}\n渠道：仅 App 内展示（不推微信）\n时间：${fmtLocalTime(prev.care.due_at)}`,
                    async () => {
                      await apiJson('/api/care/confirm', { care_id: cid });
                      closeSheet();
                      await refreshAll();
                      toast('已确认预约，聊过后会自动免打扰');
                    },
                  );
                } catch (err) {
                  toast(err?.message || '预约失败');
                }
              },
              'primary',
              'care-preview-submit',
            ),
          ]);
        },
        'option',
        'open-care-preview',
      ),
    );
    for (const c of state.careItems.slice(0, 6)) {
      const cRow = el('div', '', 'fam-subbox');
      cRow.append(
        el('strong', `${c.topic} · ${c.status}`),
        el('small', `${c.wording} · ${fmtLocalTime(c.due_at)}`),
      );
      if (c.status === 'preview' || c.status === 'confirmed') {
        cRow.append(
          makeBtn(
            '取消提醒',
            async () => {
              await apiJson('/api/care/cancel', { care_id: c.id });
              await refreshAll();
              toast('已取消该提醒');
            },
            'warn',
          ),
        );
      }
      d1Card.append(cRow);
    }
    page.append(d1Card);
  }

  function renderMemoryExtensions(page) {
    if (!state.composites.length) return;
    const head = el('div', '', 'section-head');
    head.append(el('h2', '跨时空合影'));
    page.append(head);
    const list = el('div', '', 'fam-stack');
    list.id = 'memory-composites';
    for (const comp of state.composites) {
      const l = comp.left || {};
      const r = comp.right || {};
      const card = el('div', '', 'fam-card');
      card.append(
        el('strong', `${l.owner_name || '家人'}(${l.age_label || ''}) × ${r.owner_name || '家人'}(${r.age_label || ''})`),
        el(
          'small',
          `${l.story || ''} / ${r.story || ''} · ${comp.scope === 'family' ? '全家可见' : '仅参与者可见'}`,
        ),
      );
      if (comp.asset_id) {
        const img = document.createElement('img');
        img.className = 'fam-comp-img';
        img.alt = '跨时空合影';
        card.append(img);
        fetchAuthorizedBlob(comp.asset_id)
          .then((blob) => {
            img.src = trackUrl(URL.createObjectURL(blob));
          })
          .catch(() => {});
      }
      if (l.owner === state.selfId || r.owner === state.selfId) {
        card.append(
          makeBtn(
            '撤回合影',
            async () => {
              await apiJson('/api/challenges/composite-revoke', { composite_id: comp.id });
              await refreshAll();
              toast('已撤回这张跨时空合影');
            },
            'warn',
          ),
        );
      }
      list.append(card);
    }
    page.append(list);
  }

  return {
    state,
    refreshAll,
    revokeAllMedia,
    resetForRole,
    wishStore,
    giftStore,
    skillStore,
    skillRenderer,
    getEquippedSharedHat: () => state.equippedSharedHat,
    isQuietCompanion: () => Boolean(state.quietMode?.quiet_mode),
    renderHomeExtras,
    renderGrowthExtensions,
    renderFamilyExtensions,
    renderMemoryExtensions,
    openFeedModal,
    openShareHatModal,
  };
}

// Stage 3 E0: 心愿核对、用途授权、可见范围、来源与撤回
// Self-contained ES module fragment designed for direct integration into app/family_features.js.
// Rules:
// - Zero mock/fixture data embedded (wishes.v1.json is NEVER embedded in production code).
// - All requests are same-origin POST JSON with headers 'X-NHB': '1' and 'Content-Type': 'application/json'.
// - Never uses <article> (uses <div class="fam-card"> / <div class="wish-card">).
// - Never uses innerHTML (strictly textContent + createElement).
// - Never hardcodes past or sample expires_at dates; dynamically computes future ISO 8601 with explicit TZ offset.

export const WISH_SOURCE_LABELS = {
  manual: '手动填写',
  memory: '来自个人记忆',
  vision: '来自拍照核对',
};

export const WISH_SCOPE_LABELS = {
  gift: '期限内用于为我选礼',
  one_gift: '仅限本次选礼任务',
};

export const DEFAULT_WISH_OPTIONS = [
  { key: 'small_base', label: '优先小底座' },
  { key: 'warm_light', label: '偏爱暖光' },
  { key: 'physical_button', label: '偏爱实体按键' },
  { key: 'rechargeable', label: '需要充电款' },
  { key: 'no_clip', label: '不要夹式' },
  { key: 'lightweight', label: '偏爱轻便款' },
  { key: 'leakproof', label: '需要防漏' },
  { key: 'insulated', label: '偏爱保温款' },
];

const WISH_EVENT_RE = /^[A-Za-z0-9-]{1,80}$/;
const WISH_ISO_TZ_RE =
  /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2}):(\d{2})(?:\.\d+)?(Z|[+-](\d{2}):(\d{2}))$/;
const WISH_VALID_ROLES = new Set([0, 1, 2]);
const WISH_EXPIRY_PRESETS = [
  { days: 7, label: '7 天内有效' },
  { days: 14, label: '14 天内有效（推荐）' },
  { days: 30, label: '30 天内有效' },
];

function wishEl(doc, tag, text = '', cls = '') {
  const node = doc.createElement(tag);
  if (text) node.textContent = text;
  if (cls) node.className = cls;
  return node;
}

function wishBtn(doc, label, onClick, cls = 'option', id = '') {
  const b = wishEl(doc, 'button', label, cls);
  b.type = 'button';
  if (id) b.id = id;
  b.onclick = onClick;
  return b;
}

function cloneWishItem(w) {
  const allow = w && typeof w.allow === 'object' && w.allow !== null ? w.allow : {};
  return {
    ...w,
    allow: {
      ranking: allow.ranking !== false,
      explain: Boolean(allow.explain),
      external_search: Boolean(allow.external_search),
      share_image: Boolean(allow.share_image),
    },
  };
}

function sanitizeWishServerMessage(msg) {
  if (typeof msg !== 'string') return '';
  const trimmed = msg.trim();
  if (!trimmed || trimmed.length > 140) return '';
  if (/traceback|exception|stack|syntaxerror|typeerror|sqlite|at\s+\S+\s*\(/i.test(trimmed)) {
    return '';
  }
  return trimmed;
}

function friendlyWishError(status, body) {
  const clean = sanitizeWishServerMessage(body?.message);
  if (clean && status !== 500) return clean;
  if (status === 403) return '无权访问或操作此心愿，请确认当前演示角色。';
  if (status === 404) return '当前服务尚未开启心愿授权功能，待升级后可使用。';
  if (status === 409) return '内容已变化，请刷新后再试。';
  if (status === 422) return '请核对心愿条件、授权对象、用途与有效期限。';
  if (status === 503) return '心愿服务暂时不可用，请保留当前选择稍后重试。';
  return '请求未能完成，请稍后重试。';
}

async function safeWishJson(res) {
  if (!res || typeof res.json !== 'function') return {};
  try {
    const parsed = await res.json();
    return parsed && typeof parsed === 'object' ? parsed : {};
  } catch {
    return {};
  }
}

function isValidIsoWithTz(value) {
  if (typeof value !== 'string') return { ok: false, ms: NaN };
  const m = WISH_ISO_TZ_RE.exec(value);
  if (!m) return { ok: false, ms: NaN };
  const year = Number(m[1]);
  const month = Number(m[2]);
  const day = Number(m[3]);
  const hour = Number(m[4]);
  const minute = Number(m[5]);
  const second = Number(m[6]);
  if (month < 1 || month > 12 || day < 1 || day > 31) return { ok: false, ms: NaN };
  if (hour > 23 || minute > 59 || second > 59) return { ok: false, ms: NaN };
  if (m[7] !== 'Z') {
    const tzH = Number(m[8]);
    const tzM = Number(m[9]);
    if (tzH > 23 || tzM > 59) return { ok: false, ms: NaN };
  }
  // Check calendar date did not roll over (e.g., Feb 30).
  const checkUtc = new Date(Date.UTC(year, month - 1, day));
  if (
    checkUtc.getUTCFullYear() !== year ||
    checkUtc.getUTCMonth() + 1 !== month ||
    checkUtc.getUTCDate() !== day
  ) {
    return { ok: false, ms: NaN };
  }
  const ms = Date.parse(value);
  if (!Number.isFinite(ms)) return { ok: false, ms: NaN };
  return { ok: true, ms };
}

function formatWishExpiry(isoStr) {
  if (!isoStr || typeof isoStr !== 'string') return '未设置';
  const parsed = Date.parse(isoStr);
  if (!Number.isFinite(parsed)) return isoStr;
  try {
    return new Date(parsed).toLocaleString('zh-CN', {
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
      hour: '2-digit',
      minute: '2-digit',
      hour12: false,
    });
  } catch {
    return isoStr;
  }
}

function labelForWishKey(key, options) {
  const fromOptions = (options || []).find((o) => o && o.key === key);
  if (fromOptions?.label) return fromOptions.label;
  const fromDefaults = DEFAULT_WISH_OPTIONS.find((o) => o.key === key);
  if (fromDefaults?.label) return fromDefaults.label;
  return key || '未命名条件';
}

export function buildFutureIsoWithTz(daysFromNow = 14, nowMs = Date.now()) {
  const baseMs = Number.isFinite(Number(nowMs)) ? Number(nowMs) : Date.now();
  const parsedDays = Number(daysFromNow);
  const days = Number.isFinite(parsedDays) && parsedDays > 0 ? parsedDays : 14;
  const target = new Date(baseMs + days * 86400 * 1000);
  if (Number.isInteger(days) && days >= 1) {
    target.setHours(23, 59, 59, 0);
  }
  if (target.getTime() <= baseMs) {
    target.setTime(baseMs + Math.max(60000, Math.round(days * 86400 * 1000)));
  }
  const pad2 = (n) => String(Math.abs(Math.trunc(n))).padStart(2, '0');
  const pad4 = (n) => String(Math.abs(Math.trunc(n))).padStart(4, '0');
  const offsetMin = -target.getTimezoneOffset();
  const sign = offsetMin >= 0 ? '+' : '-';
  const absMin = Math.abs(offsetMin);
  const tzH = pad2(Math.floor(absMin / 60));
  const tzM = pad2(absMin % 60);
  return (
    `${pad4(target.getFullYear())}-${pad2(target.getMonth() + 1)}-${pad2(target.getDate())}` +
    `T${pad2(target.getHours())}:${pad2(target.getMinutes())}:${pad2(target.getSeconds())}` +
    `${sign}${tzH}:${tzM}`
  );
}

export function makeAgentEventId(prefix = 'wish') {
  const cleanPrefix =
    typeof prefix === 'string'
      ? prefix
          .replace(/[^A-Za-z0-9-]/g, '-')
          .replace(/-+/g, '-')
          .replace(/^-|-$/g, '')
          .slice(0, 24)
      : '';
  const head = cleanPrefix || 'wish';
  let tail = '';
  if (typeof globalThis.crypto?.randomUUID === 'function') {
    tail = globalThis.crypto.randomUUID();
  } else {
    const ts = Date.now().toString(36);
    const randA = Math.random().toString(36).slice(2, 10);
    const randB = Math.random().toString(36).slice(2, 10);
    tail = `${ts}-${randA}-${randB}`;
  }
  return `${head}-${tail}`.replace(/[^A-Za-z0-9-]/g, '').slice(0, 80);
}

export function validateWishConfirmDraft(draft, { role, nowMs = Date.now(), maxRoles = 3 } = {}) {
  const fail = (error) => ({ ok: false, error, payload: null });

  if (!draft || typeof draft !== 'object') {
    return fail('心愿授权草稿不完整，请重新填写。');
  }

  const limit = Number.isInteger(maxRoles) && maxRoles >= 1 ? maxRoles : 3;
  const actorRole = role !== undefined ? role : draft.role;
  if (!Number.isInteger(actorRole) || actorRole < 0 || actorRole >= limit) {
    return fail('当前角色无效，无法提交心愿授权。');
  }

  if (!Number.isInteger(draft.target_role) || draft.target_role < 0 || draft.target_role >= limit) {
    return fail('请选择有效的家人作为授权对象。');
  }
  if (draft.target_role === actorRole) {
    return fail('请选择另一位家人作为授权对象，不能授权给自己。');
  }

  if (draft.confirmed !== true) {
    return fail('请先勾选确认，明确同意后才会保存心愿授权。');
  }

  if (draft.value !== true) {
    return fail('当前仅支持确认正向偏好条件。');
  }

  if (typeof draft.key !== 'string' || !draft.key.trim()) {
    return fail('请选择要授权的规范条件。');
  }
  const key = draft.key.trim();

  if (draft.scope !== 'gift' && draft.scope !== 'one_gift') {
    return fail('请选择有效的使用范围（期限内选礼或仅限本次选礼）。');
  }

  const expiryCheck = isValidIsoWithTz(draft.expires_at);
  if (!expiryCheck.ok) {
    return fail('有效期格式不正确，需要包含时区的有效 ISO 时间。');
  }
  const currentNow = Number.isFinite(Number(nowMs)) ? Number(nowMs) : Date.now();
  if (expiryCheck.ms <= currentNow) {
    return fail('有效期必须是未来的时间，不能选择已过期日期。');
  }

  if (!draft.allow || typeof draft.allow !== 'object') {
    return fail('请核对授权用途权限设置。');
  }
  if (draft.allow.ranking !== true) {
    return fail('排序用途必须保持允许，否则心愿授权无法生效。');
  }
  const explain = draft.allow.explain === undefined ? false : draft.allow.explain;
  if (typeof explain !== 'boolean') {
    return fail('简短解释权限参数无效。');
  }
  const externalSearch =
    draft.allow.external_search === undefined ? false : draft.allow.external_search;
  if (externalSearch !== false) {
    return fail('本期不支持联网搜索授权，该项必须保持关闭。');
  }
  const shareImage = draft.allow.share_image === undefined ? false : draft.allow.share_image;
  if (shareImage !== false) {
    return fail('本期禁止共享原图，该项必须保持关闭。');
  }

  if (typeof draft.event !== 'string' || !WISH_EVENT_RE.test(draft.event)) {
    return fail('请求事件编号格式不正确。');
  }

  const hasAnalysisField = draft.analysis_id !== undefined && draft.analysis_id !== null;
  const hasTopicField = draft.topic !== undefined && draft.topic !== null;
  const hasSourceField = draft.source !== undefined && draft.source !== null;

  let expectedRevision = 0;
  let analysisId = '';
  let memoryTopic = '';
  let memorySource = null;

  if (hasAnalysisField) {
    if (typeof draft.analysis_id !== 'string' || !draft.analysis_id.trim()) {
      return fail('拍照核对编号无效，请重新拍照核对。');
    }
    if (hasTopicField || hasSourceField) {
      return fail('拍照核对授权不能同时携带个人记忆来源。');
    }
    if (!Number.isInteger(draft.expected_revision) || draft.expected_revision < 1) {
      return fail('拍照核对授权需要有效的分析版本号。');
    }
    analysisId = draft.analysis_id.trim();
    expectedRevision = draft.expected_revision;
  } else {
    const rawRev = draft.expected_revision === undefined ? 0 : draft.expected_revision;
    if (!Number.isInteger(rawRev) || rawRev !== 0) {
      return fail('手动或个人记忆授权的版本基线必须为 0。');
    }
    expectedRevision = 0;
    if (hasTopicField || hasSourceField) {
      if (
        typeof draft.topic !== 'string' ||
        !draft.topic.trim() ||
        !Number.isInteger(draft.source)
      ) {
        return fail('关联个人记忆时必须同时提供有效的记忆主题与来源编号。');
      }
      memoryTopic = draft.topic.trim();
      memorySource = draft.source;
    }
  }

  const payload = {
    role: actorRole,
    event: draft.event,
    expected_revision: expectedRevision,
    key,
    value: true,
    confirmed: true,
    scope: draft.scope,
    target_role: draft.target_role,
    expires_at: draft.expires_at,
    allow: {
      ranking: true,
      explain,
      external_search: false,
      share_image: false,
    },
  };

  if (analysisId) {
    payload.analysis_id = analysisId;
  } else if (memorySource !== null) {
    payload.topic = memoryTopic;
    payload.source = memorySource;
  }

  return { ok: true, error: '', payload };
}

export function createWishStore({
  fetchImpl = null,
  getRole,
  getFamilyRevision = () => '',
  getMaxRoles = () => 3,
  onAuthError = () => {},
  onStateChange = () => {},
} = {}) {
  const resolveRole = () => (typeof getRole === 'function' ? getRole() : state.role);
  const resolveMaxRoles = () => {
    const n = typeof getMaxRoles === 'function' ? Number(getMaxRoles()) : 3;
    return Number.isInteger(n) && n >= 1 ? n : 3;
  };
  const wishHeaders = () => {
    const headers = { 'Content-Type': 'application/json', 'X-NHB': '1' };
    const rev = typeof getFamilyRevision === 'function' ? String(getFamilyRevision() || '').trim() : '';
    if (rev) headers['X-NHB-Family'] = rev;
    return headers;
  };
  const checkAuth = (status, body) => {
    const code = String(body?.detail || body?.code || '');
    if (status === 401 || (status === 409 && (code === 'REFRESH_FAMILY' || code === 'SESSION_CHANGED'))) {
      try {
        onAuthError(status, code);
      } catch {
        // ignore
      }
      return true;
    }
    return false;
  };
  const doFetch = (...args) => {
    const fn = fetchImpl || globalThis.fetch;
    if (typeof fn !== 'function') {
      return Promise.reject(new Error('fetch unavailable'));
    }
    return fn(...args);
  };

  let epoch = 0;
  let requestSeq = 0;
  let latestLoadSeq = 0;

  const state = {
    role: typeof getRole === 'function' ? getRole() : 0,
    loaded: false,
    unavailable: false,
    loading: false,
    wishes: [],
    sources: [],
    options: [],
    error: '',
    statusNote: '',
    lastRevokedWishId: '',
  };

  function getState() {
    return {
      role: state.role,
      loaded: state.loaded,
      unavailable: state.unavailable,
      loading: state.loading,
      wishes: state.wishes.map(cloneWishItem),
      sources: state.sources.map((s) => ({ ...s })),
      options: state.options.map((o) => ({ ...o })),
      error: state.error,
      statusNote: state.statusNote,
      lastRevokedWishId: state.lastRevokedWishId,
    };
  }

  function emit() {
    onStateChange(getState());
  }

  function resetForRole(nextRole) {
    epoch += 1;
    requestSeq += 1;
    latestLoadSeq = requestSeq;
    state.role = Number.isInteger(nextRole) ? nextRole : resolveRole();
    state.loaded = false;
    state.unavailable = false;
    state.loading = false;
    state.wishes = [];
    state.sources = [];
    state.options = [];
    state.error = '';
    state.statusNote = '';
    state.lastRevokedWishId = '';
    emit();
  }

  async function load(internalOpts = {}) {
    const reqRole = resolveRole();
    if (state.role !== reqRole) {
      epoch += 1;
      state.role = reqRole;
      state.loaded = false;
      state.unavailable = false;
      state.wishes = [];
      state.sources = [];
      state.options = [];
      state.error = '';
      state.statusNote = '';
      state.lastRevokedWishId = '';
    }
    const reqEpoch = epoch;
    const reqSeq = ++requestSeq;
    latestLoadSeq = reqSeq;

    state.loading = true;
    if (!internalOpts.keepError) {
      state.error = '';
    }
    emit();

    const isStillValid = () =>
      reqRole === resolveRole() && reqEpoch === epoch && reqSeq === latestLoadSeq;

    try {
      const res = await doFetch('/api/wishes/list', {
        method: 'POST',
        headers: wishHeaders(),
        body: JSON.stringify({ role: reqRole }),
      });

      if (!isStillValid()) {
        return { ok: false, stale: true, status: 0, code: 'STALE_REQUEST', message: '' };
      }

      if (res.status === 404) {
        state.loading = false;
        state.loaded = true;
        state.unavailable = true;
        state.wishes = [];
        state.sources = [];
        state.options = [];
        state.error = '';
        state.statusNote = '当前服务尚未开启心愿授权功能，待升级后可使用。';
        emit();
        return {
          ok: false,
          status: 404,
          unavailable: true,
          code: 'NOT_FOUND',
          message: state.statusNote,
          retryable: false,
        };
      }

      const body = await safeWishJson(res);
      if (!isStillValid()) {
        return { ok: false, stale: true, status: 0, code: 'STALE_REQUEST', message: '' };
      }

      if (!res.ok) {
        if (checkAuth(res.status, body)) {
          return { ok: false, stale: true, status: res.status, code: body.detail || body.code || '', message: '', retryable: false };
        }
        const msg = friendlyWishError(res.status, body);
        state.loading = false;
        state.loaded = true;
        state.unavailable = false;
        state.error = msg;
        emit();
        return {
          ok: false,
          status: res.status,
          code: body.code || '',
          message: msg,
          retryable: res.status === 503,
        };
      }

      state.loading = false;
      state.loaded = true;
      state.unavailable = false;
      state.wishes = Array.isArray(body.wishes) ? body.wishes.map(cloneWishItem) : [];
      state.sources = Array.isArray(body.sources) ? body.sources.map((s) => ({ ...s })) : [];
      state.options = Array.isArray(body.options) ? body.options.map((o) => ({ ...o })) : [];
      state.error = internalOpts.keepError || '';
      state.statusNote = internalOpts.keepStatusNote || '';
      if (internalOpts.keepLastRevokedWishId !== undefined) {
        state.lastRevokedWishId = internalOpts.keepLastRevokedWishId;
      }
      emit();
      return { ok: true, status: res.status, data: getState() };
    } catch {
      if (!isStillValid()) {
        return { ok: false, stale: true, status: 0, code: 'STALE_REQUEST', message: '' };
      }
      const msg = '暂时连不上心愿服务，请稍后刷新重试。';
      state.loading = false;
      state.loaded = true;
      state.error = msg;
      emit();
      return {
        ok: false,
        status: 0,
        code: 'NETWORK_ERROR',
        message: msg,
        retryable: true,
      };
    }
  }

  async function confirm(draft, { eventId, nowMs } = {}) {
    const reqRole = resolveRole();
    const reqEpoch = epoch;
    const event =
      typeof eventId === 'string' && eventId.trim()
        ? eventId.trim()
        : typeof draft?.event === 'string' && draft.event.trim()
          ? draft.event.trim()
          : makeAgentEventId('wish');

    const checked = validateWishConfirmDraft(
      { ...(draft && typeof draft === 'object' ? draft : {}), event },
      { role: reqRole, nowMs: nowMs ?? Date.now(), maxRoles: resolveMaxRoles() },
    );

    if (!checked.ok) {
      return {
        ok: false,
        status: 422,
        code: 'VALIDATION_ERROR',
        message: checked.error,
        retryable: false,
        event,
      };
    }

    const isStillCurrent = () => reqRole === resolveRole() && reqEpoch === epoch;

    try {
      const res = await doFetch('/api/wishes/confirm', {
        method: 'POST',
        headers: wishHeaders(),
        body: JSON.stringify(checked.payload),
      });

      if (!isStillCurrent()) {
        return {
          ok: false,
          stale: true,
          status: 0,
          code: 'STALE_REQUEST',
          message: '',
          retryable: false,
          event,
        };
      }

      if (res.status === 404) {
        state.unavailable = true;
        state.loaded = true;
        state.wishes = [];
        state.sources = [];
        state.options = [];
        state.error = '';
        state.statusNote = '当前服务尚未开启心愿授权功能，待升级后可使用。';
        emit();
        return {
          ok: false,
          status: 404,
          unavailable: true,
          code: 'NOT_FOUND',
          message: state.statusNote,
          retryable: false,
          event,
        };
      }

      const body = await safeWishJson(res);
      if (!isStillCurrent()) {
        return {
          ok: false,
          stale: true,
          status: 0,
          code: 'STALE_REQUEST',
          message: '',
          retryable: false,
          event,
        };
      }

      if (checkAuth(res.status, body)) {
        return { ok: false, stale: true, status: res.status, code: body.detail || body.code || '', message: '', retryable: false, event };
      }

      if (res.status === 409) {
        const msg = sanitizeWishServerMessage(body.message) || '内容已变化，请刷新后再试。';
        state.error = msg;
        state.statusNote = msg;
        emit();
        await load({ keepError: msg, keepStatusNote: msg });
        return {
          ok: false,
          status: 409,
          code: body.code || 'CONFLICT',
          message: msg,
          retryable: false,
          refreshed: true,
          event,
        };
      }

      if (!res.ok) {
        if (checkAuth(res.status, body)) {
          return { ok: false, stale: true, status: res.status, code: body.detail || body.code || '', message: '', retryable: false };
        }
        const msg = friendlyWishError(res.status, body);
        state.error = msg;
        emit();
        return {
          ok: false,
          status: res.status,
          code: body.code || '',
          message: msg,
          retryable: res.status === 503,
          event,
        };
      }

      const successNote = '心愿授权已生效。';
      state.error = '';
      state.statusNote = successNote;
      emit();
      await load({ keepStatusNote: successNote });

      if (!isStillCurrent()) {
        return {
          ok: false,
          stale: true,
          status: 0,
          code: 'STALE_REQUEST',
          message: '',
          retryable: false,
          event,
        };
      }

      return {
        ok: true,
        status: res.status,
        wish: body,
        event,
      };
    } catch {
      if (!isStillCurrent()) {
        return {
          ok: false,
          stale: true,
          status: 0,
          code: 'STALE_REQUEST',
          message: '',
          retryable: false,
          event,
        };
      }
      const msg = '网络暂时不通，当前填写已保留，可直接重试本次授权。';
      state.error = msg;
      emit();
      return {
        ok: false,
        status: 0,
        code: 'NETWORK_ERROR',
        message: msg,
        retryable: true,
        event,
      };
    }
  }

  async function revoke(wish, { eventId } = {}) {
    const reqRole = resolveRole();
    const reqEpoch = epoch;
    const wishId = typeof wish?.wish_id === 'string' ? wish.wish_id.trim() : '';
    const expectedRevision = wish?.revision;

    if (!Number.isInteger(reqRole) || reqRole < 0 || reqRole >= resolveMaxRoles()) {
      return {
        ok: false,
        status: 422,
        code: 'VALIDATION_ERROR',
        message: '当前角色无效，无法撤回心愿授权。',
        retryable: false,
      };
    }

    if (!wishId || !Number.isInteger(expectedRevision) || expectedRevision < 0) {
      return {
        ok: false,
        status: 422,
        code: 'VALIDATION_ERROR',
        message: '心愿信息不完整，请刷新列表后再试。',
        retryable: false,
      };
    }

    const event =
      typeof eventId === 'string' && eventId.trim()
        ? eventId.trim()
        : makeAgentEventId('wish-revoke');

    if (!WISH_EVENT_RE.test(event)) {
      return {
        ok: false,
        status: 422,
        code: 'VALIDATION_ERROR',
        message: '请求事件编号格式不正确。',
        retryable: false,
        event,
      };
    }

    const isStillCurrent = () => reqRole === resolveRole() && reqEpoch === epoch;

    try {
      const res = await doFetch('/api/wishes/revoke', {
        method: 'POST',
        headers: wishHeaders(),
        body: JSON.stringify({
          role: reqRole,
          wish_id: wishId,
          expected_revision: expectedRevision,
          event,
        }),
      });

      if (!isStillCurrent()) {
        return {
          ok: false,
          stale: true,
          status: 0,
          code: 'STALE_REQUEST',
          message: '',
          retryable: false,
          event,
        };
      }

      if (res.status === 404) {
        state.unavailable = true;
        state.loaded = true;
        state.wishes = [];
        state.sources = [];
        state.options = [];
        state.error = '';
        state.statusNote = '当前服务尚未开启心愿授权功能，待升级后可使用。';
        emit();
        return {
          ok: false,
          status: 404,
          unavailable: true,
          code: 'NOT_FOUND',
          message: state.statusNote,
          retryable: false,
          event,
        };
      }

      const body = await safeWishJson(res);
      if (!isStillCurrent()) {
        return {
          ok: false,
          stale: true,
          status: 0,
          code: 'STALE_REQUEST',
          message: '',
          retryable: false,
          event,
        };
      }

      if (checkAuth(res.status, body)) {
        return { ok: false, stale: true, status: res.status, code: body.detail || body.code || '', message: '', retryable: false, event };
      }

      if (res.status === 409) {
        const msg = sanitizeWishServerMessage(body.message) || '心愿状态已更新，已为你刷新列表。';
        state.error = msg;
        state.statusNote = msg;
        emit();
        await load({ keepError: msg, keepStatusNote: msg });
        return {
          ok: false,
          status: 409,
          code: body.code || 'STALE_REVISION',
          message: msg,
          retryable: false,
          refreshed: true,
          event,
        };
      }

      if (!res.ok) {
        if (checkAuth(res.status, body)) {
          return { ok: false, stale: true, status: res.status, code: body.detail || body.code || '', message: '', retryable: false };
        }
        const msg = friendlyWishError(res.status, body);
        state.error = msg;
        emit();
        return {
          ok: false,
          status: res.status,
          code: body.code || '',
          message: msg,
          retryable: res.status === 503,
          event,
        };
      }

      const revokedId = body.wish_id || wishId;
      const revokeNote = '已撤回该心愿授权，相关预览已清空。';
      state.lastRevokedWishId = revokedId;
      state.error = '';
      state.statusNote = revokeNote;
      emit();
      await load({ keepStatusNote: revokeNote, keepLastRevokedWishId: revokedId });

      if (!isStillCurrent()) {
        return {
          ok: false,
          stale: true,
          status: 0,
          code: 'STALE_REQUEST',
          message: '',
          retryable: false,
          event,
        };
      }

      return {
        ok: true,
        status: res.status,
        wish: body,
        event,
      };
    } catch {
      if (!isStillCurrent()) {
        return {
          ok: false,
          stale: true,
          status: 0,
          code: 'STALE_REQUEST',
          message: '',
          retryable: false,
          event,
        };
      }
      const msg = '网络暂时不通，撤回请求未确认，可稍后重试。';
      state.error = msg;
      emit();
      return {
        ok: false,
        status: 0,
        code: 'NETWORK_ERROR',
        message: msg,
        retryable: true,
        event,
      };
    }
  }

  return {
    resetForRole,
    load,
    confirm,
    revoke,
    getState,
  };
}

export function createWishSectionRenderer({
  wishStore,
  getRole,
  getMembers,
  isAccountMode = () => false,
  modal,
  confirmAction,
  closeSheet,
  toast,
  onWishChanged,
  doc = null,
}) {
  const getDoc = () => doc || globalThis.document;

  function resolveMembers() {
    const raw = typeof getMembers === 'function' ? getMembers() : null;
    if (Array.isArray(raw) && raw.length > 0) return raw;
    return isAccountMode() ? [] : ['小满', '王奶奶', '爸爸'];
  }

  function memberName(roleIdx) {
    const members = resolveMembers();
    return members[roleIdx] || `成员${roleIdx}`;
  }

  function openWishConfirmModal(prefill = null) {
    const d = getDoc();
    const snap = wishStore.getState();
    if (snap.unavailable) {
      toast?.('当前服务尚未开启心愿授权功能，待升级后可使用');
      return null;
    }

    const currentRole = typeof getRole === 'function' ? getRole() : snap.role;
    const openedForRole = currentRole;
    const members = resolveMembers();
    const recipients = members
      .map((name, idx) => ({ role: idx, name }))
      .filter((m) => m.role !== currentRole);
    if (!recipients.length) {
      modal('添加心愿授权', [
        wishEl(d, 'p', '当前家庭里还没有其他成员。请先去「家庭」页邀请家人加入，再设置授权对象。', 'hint'),
      ]);
      return null;
    }

    const baseOptions = snap.options.length ? snap.options : DEFAULT_WISH_OPTIONS;
    const options = baseOptions.map((o) => ({ ...o }));
    const isVisionPrefill = Boolean(
      prefill && typeof prefill.analysis_id === 'string' && prefill.analysis_id.trim(),
    );

    if (isVisionPrefill && prefill.key && !options.some((o) => o.key === prefill.key)) {
      options.unshift({ key: prefill.key, label: labelForWishKey(prefill.key, options) });
    }

    let sourceMode = isVisionPrefill ? 'vision' : 'manual';
    let selectedMemoryIdx = -1;
    let selectedKey =
      prefill?.key && options.some((o) => o.key === prefill.key)
        ? prefill.key
        : options[0]?.key || 'small_base';
    let targetRole = recipients[0]?.role ?? (currentRole === 0 ? 1 : 0);
    let scope = 'gift';
    let expiryDays = 14;
    let allowExplain = false;
    let confirmed = false;
    let submitting = false;

    // Stable per-draft event & expiry so retrying the exact same draft reuses the same event & digest.
    let draftEventId = makeAgentEventId('wish');
    let frozenExpiresAt = '';

    const wrap = wishEl(d, 'div', '', 'fam-form wish-modal-form');

    const errorEl = wishEl(d, 'p', '', 'wish-inline-error');
    errorEl.id = 'wish-modal-error';
    errorEl.setAttribute('role', 'alert');
    errorEl.hidden = true;

    function clearInlineError() {
      errorEl.textContent = '';
      errorEl.hidden = true;
    }

    function showInlineError(msg) {
      errorEl.textContent = msg;
      errorEl.hidden = false;
    }

    function markDraftDirty() {
      draftEventId = makeAgentEventId('wish');
      frozenExpiresAt = '';
      clearInlineError();
    }

    if (isVisionPrefill) {
      const vBox = wishEl(d, 'div', '', 'wish-vision-box');
      vBox.append(wishEl(d, 'strong', '来自拍照核对的建议（仅你本人可见，不会发送原图）'));
      const obs = Array.isArray(prefill.observations) ? prefill.observations.filter(Boolean) : [];
      if (obs.length) {
        vBox.append(wishEl(d, 'small', '图片观察要点：'));
        const ul = wishEl(d, 'ul', '', 'wish-vision-list');
        for (const item of obs) {
          ul.append(wishEl(d, 'li', String(item)));
        }
        vBox.append(ul);
      }
      const unk = Array.isArray(prefill.unknown) ? prefill.unknown.filter(Boolean) : [];
      if (unk.length) {
        vBox.append(wishEl(d, 'small', '尚无法判断的内容：'));
        const ul = wishEl(d, 'ul', '', 'wish-vision-list');
        for (const item of unk) {
          ul.append(wishEl(d, 'li', String(item)));
        }
        vBox.append(ul);
      }
      vBox.append(
        wishEl(d, 'small', '确认后只会把下方规范条件授权给所选家人，绝不共享原图和识别原文。'),
      );
      wrap.append(vBox);
    } else {
      const modeTabs = wishEl(d, 'div', '', 'wish-mode-tabs');
      const manualTab = wishBtn(d, '手动选择条件', () => setSourceMode('manual'), 'wish-mode-tab', 'wish-mode-manual');
      const memoryTab = wishBtn(d, '从我的个人记忆核对', () => setSourceMode('memory'), 'wish-mode-tab', 'wish-mode-memory');
      manualTab.setAttribute('aria-pressed', 'true');
      memoryTab.setAttribute('aria-pressed', 'false');
      modeTabs.append(manualTab, memoryTab);
      wrap.append(modeTabs);

      const memoryPanel = wishEl(d, 'div', '', 'wish-memory-panel');
      memoryPanel.id = 'wish-memory-panel';
      memoryPanel.hidden = true;
      memoryPanel.append(
        wishEl(
          d,
          'p',
          '以下记忆仅你自己可见，勾选后只把你选中的规范条件授权给对方，不会公开原话',
          'wish-privacy-note',
        ),
      );

      const radioInputs = [];
      if (!snap.sources.length) {
        memoryPanel.append(
          wishEl(d, 'p', '目前没有可核对的个人记忆，可直接切回「手动选择条件」。', 'hint'),
        );
      } else {
        const srcList = wishEl(d, 'div', '', 'wish-source-list');
        snap.sources.forEach((src, idx) => {
          const itemLbl = wishEl(d, 'label', '', 'wish-source-item');
          const radio = d.createElement('input');
          radio.type = 'radio';
          radio.name = 'wish-memory-source';
          radio.value = String(idx);
          radio.onchange = () => {
            if (radio.checked) {
              selectedMemoryIdx = idx;
              markDraftDirty();
            }
          };
          radioInputs.push(radio);
          const textSpan = wishEl(
            d,
            'span',
            `${src.topic || '记忆'}：${src.value || ''}`,
          );
          itemLbl.append(radio, textSpan);
          srcList.append(itemLbl);
        });
        memoryPanel.append(srcList);
      }
      wrap.append(memoryPanel);

      function setSourceMode(nextMode) {
        if (sourceMode === nextMode) return;
        sourceMode = nextMode;
        manualTab.setAttribute('aria-pressed', nextMode === 'manual' ? 'true' : 'false');
        memoryTab.setAttribute('aria-pressed', nextMode === 'memory' ? 'true' : 'false');
        memoryPanel.hidden = nextMode !== 'memory';
        if (nextMode === 'memory' && selectedMemoryIdx < 0 && snap.sources.length > 0) {
          selectedMemoryIdx = 0;
          if (radioInputs[0]) radioInputs[0].checked = true;
        }
        markDraftDirty();
      }
    }

    // Normalized condition selector
    const keyLbl = wishEl(d, 'label', '要授权的规范条件', 'fam-label');
    keyLbl.setAttribute('for', 'wish-key');
    const keySel = d.createElement('select');
    keySel.id = 'wish-key';
    keySel.className = 'fam-input';
    for (const optItem of options) {
      const opt = d.createElement('option');
      opt.value = optItem.key;
      opt.textContent = optItem.label;
      if (optItem.key === selectedKey) opt.selected = true;
      keySel.append(opt);
    }
    keySel.value = selectedKey;
    if (isVisionPrefill && prefill.key) {
      keySel.disabled = true;
    }
    keySel.onchange = () => {
      selectedKey = keySel.value;
      markDraftDirty();
    };
    wrap.append(keyLbl, keySel);

    // Recipient selector (strictly excludes self)
    const targetLbl = wishEl(d, 'label', '授权给哪位家人', 'fam-label');
    targetLbl.setAttribute('for', 'wish-target-role');
    const targetSel = d.createElement('select');
    targetSel.id = 'wish-target-role';
    targetSel.className = 'fam-input';
    for (const m of recipients) {
      const opt = d.createElement('option');
      opt.value = String(m.role);
      opt.textContent = m.name;
      if (m.role === targetRole) opt.selected = true;
      targetSel.append(opt);
    }
    targetSel.value = String(targetRole);
    targetSel.onchange = () => {
      targetRole = Number(targetSel.value);
      markDraftDirty();
    };
    wrap.append(targetLbl, targetSel);

    // Scope selector
    const scopeLbl = wishEl(d, 'label', '使用范围', 'fam-label');
    scopeLbl.setAttribute('for', 'wish-scope');
    const scopeSel = d.createElement('select');
    scopeSel.id = 'wish-scope';
    scopeSel.className = 'fam-input';
    for (const scopeKey of ['gift', 'one_gift']) {
      const opt = d.createElement('option');
      opt.value = scopeKey;
      opt.textContent = WISH_SCOPE_LABELS[scopeKey];
      if (scopeKey === scope) opt.selected = true;
      scopeSel.append(opt);
    }
    scopeSel.value = scope;
    scopeSel.onchange = () => {
      scope = scopeSel.value;
      markDraftDirty();
    };
    wrap.append(scopeLbl, scopeSel);

    // Expiry preset selector (live dynamic ISO)
    const expLbl = wishEl(d, 'label', '授权有效期', 'fam-label');
    expLbl.setAttribute('for', 'wish-expiry-days');
    const expSel = d.createElement('select');
    expSel.id = 'wish-expiry-days';
    expSel.className = 'fam-input';
    for (const preset of WISH_EXPIRY_PRESETS) {
      const opt = d.createElement('option');
      opt.value = String(preset.days);
      opt.textContent = preset.label;
      if (preset.days === expiryDays) opt.selected = true;
      expSel.append(opt);
    }
    expSel.value = String(expiryDays);
    const expPreview = wishEl(
      d,
      'p',
      `预计有效至：${formatWishExpiry(buildFutureIsoWithTz(expiryDays))}`,
      'wish-expiry-preview',
    );
    expPreview.id = 'wish-expiry-preview';
    expSel.onchange = () => {
      expiryDays = Number(expSel.value) || 14;
      expPreview.textContent = `预计有效至：${formatWishExpiry(buildFutureIsoWithTz(expiryDays))}`;
      markDraftDirty();
    };
    wrap.append(expLbl, expSel, expPreview);

    // Purpose permissions
    const permGroup = wishEl(d, 'div', '', 'wish-perm-group');
    permGroup.append(wishEl(d, 'span', '用途与边界（明示授权）', 'fam-label'));

    function addPermCheck({ id, label, checked, disabled, onChange }) {
      const row = wishEl(d, 'label', '', `wish-check-row${disabled ? ' is-locked' : ''}`);
      const cb = d.createElement('input');
      cb.type = 'checkbox';
      cb.id = id;
      cb.checked = checked;
      cb.disabled = disabled;
      if (onChange) {
        cb.onchange = () => onChange(cb.checked);
      }
      row.append(cb, wishEl(d, 'span', label));
      permGroup.append(row);
      return cb;
    }

    addPermCheck({
      id: 'wish-allow-ranking',
      label: '允许用于选礼排序（必需）',
      checked: true,
      disabled: true,
    });
    addPermCheck({
      id: 'wish-allow-explain',
      label: '允许向收权人展示简短理由（不含你的原话）',
      checked: false,
      disabled: false,
      onChange: (val) => {
        allowExplain = Boolean(val);
        markDraftDirty();
      },
    });
    addPermCheck({
      id: 'wish-allow-ext',
      label: '允许联网搜索（本期未开放）',
      checked: false,
      disabled: true,
    });
    addPermCheck({
      id: 'wish-allow-img',
      label: '允许共享原图（本期禁止）',
      checked: false,
      disabled: true,
    });
    wrap.append(permGroup);

    // Explicit user confirmation checkbox
    const confirmBox = wishEl(d, 'div', '', 'wish-confirm-box');
    const confirmRow = wishEl(d, 'label', '', 'wish-check-row');
    const confirmCb = d.createElement('input');
    confirmCb.type = 'checkbox';
    confirmCb.id = 'wish-confirmed';
    confirmCb.checked = false;
    confirmRow.append(
      confirmCb,
      wishEl(d, 'span', '我已核对以上条件、对象、用途与期限，确认授权'),
    );
    confirmBox.append(confirmRow);
    wrap.append(confirmBox, errorEl);

    // Submit & Cancel buttons
    const actionsRow = wishEl(d, 'div', '', 'wish-modal-actions');
    const submitBtn = wishBtn(
      d,
      '确认授权',
      async () => {
        if (typeof getRole === 'function' && getRole() !== openedForRole) {
          closeSheet?.();
          return;
        }
        if (!confirmed || submitting) return;
        clearInlineError();

        if (!isVisionPrefill && sourceMode === 'memory') {
          if (selectedMemoryIdx < 0 || !snap.sources[selectedMemoryIdx]) {
            showInlineError('请先勾选一条个人记忆，或切回「手动选择条件」。');
            return;
          }
        }

        if (!frozenExpiresAt || Date.parse(frozenExpiresAt) <= Date.now()) {
          frozenExpiresAt = buildFutureIsoWithTz(expiryDays);
        }

        const draft = {
          key: selectedKey,
          value: true,
          confirmed: true,
          scope,
          target_role: targetRole,
          expires_at: frozenExpiresAt,
          allow: {
            ranking: true,
            explain: allowExplain,
            external_search: false,
            share_image: false,
          },
          expected_revision: isVisionPrefill
            ? prefill.expected_revision === undefined
              ? 1
              : Number(prefill.expected_revision)
            : 0,
        };

        if (isVisionPrefill) {
          draft.analysis_id = prefill.analysis_id.trim();
        } else if (sourceMode === 'memory') {
          const src = snap.sources[selectedMemoryIdx];
          draft.topic = src.topic;
          draft.source = src.source;
        }

        submitting = true;
        submitBtn.disabled = true;
        submitBtn.textContent = '正在提交授权…';

        const res = await wishStore.confirm(draft, { eventId: draftEventId });

        submitting = false;
        submitBtn.textContent = '确认授权';
        submitBtn.disabled = !confirmed;

        if (res.stale) return;

        if (res.ok) {
          closeSheet?.();
          toast?.('心愿授权已生效，随时可撤回');
          onWishChanged?.({ type: 'confirm', wish: res.wish, result: res });
          return;
        }

        if (res.code === 'EVENT_CONFLICT') {
          draftEventId = makeAgentEventId('wish');
          frozenExpiresAt = '';
        }
        showInlineError(res.message || '授权未能完成，请检查后重试。');
        if (res.status === 409) {
          onWishChanged?.({ type: 'refresh', result: res });
        }
      },
      'primary',
      'wish-confirm-submit',
    );
    submitBtn.disabled = true;

    confirmCb.onchange = () => {
      confirmed = Boolean(confirmCb.checked);
      submitBtn.disabled = submitting || !confirmed;
      clearInlineError();
    };

    const cancelBtn = wishBtn(
      d,
      '取消',
      () => {
        closeSheet?.();
      },
      'option',
      'wish-confirm-cancel',
    );

    actionsRow.append(submitBtn, cancelBtn);
    wrap.append(actionsRow);

    modal?.(isVisionPrefill ? '确认拍照核对的心愿授权' : '新增心愿授权', [wrap]);
    return wrap;
  }

  function renderWishesCard(container) {
    const d = getDoc();
    const snap = wishStore.getState();

    const card = wishEl(d, 'div', '', 'fam-card');
    card.id = 'wishes-card';

    const head = wishEl(d, 'div', '', 'wish-card-head');
    head.append(
      wishEl(d, 'strong', '我的心愿授权', 'fam-title'),
      wishEl(d, 'span', '仅本人可见与管理', 'wish-privacy-tag'),
    );
    card.append(
      head,
      wishEl(
        d,
        'p',
        '你的个人记忆默认完全保密。只有经过你核对并明确授权的规范条件，才会在有效期内供指定家人为你选礼，随时可撤回。',
        'hint',
      ),
    );

    if (snap.unavailable) {
      const notice = wishEl(
        d,
        'div',
        '当前演示服务尚未开启心愿授权功能（待升级）。升级后可在此核对、授权与撤回心愿条件。',
        'wish-notice wish-notice-muted',
      );
      notice.id = 'wishes-unavailable';
      card.append(notice);
      if (container && typeof container.append === 'function') {
        container.append(card);
      }
      return card;
    }

    if (snap.error) {
      const errP = wishEl(d, 'p', snap.error, 'wish-inline-error');
      errP.setAttribute('role', 'alert');
      card.append(errP);
    } else if (snap.statusNote) {
      card.append(wishEl(d, 'p', snap.statusNote, 'wish-status-note'));
    }

    const actionsBar = wishEl(d, 'div', '', 'fam-row wish-actions-bar');
    actionsBar.append(
      wishBtn(d, '新增心愿授权', () => openWishConfirmModal(null), 'primary', 'open-wish-confirm-btn'),
      wishBtn(
        d,
        '刷新列表',
        async () => {
          const res = await wishStore.load();
          if (res.ok) {
            toast?.('已刷新心愿授权列表');
          }
        },
        'secondary',
        'wishes-refresh-btn',
      ),
    );
    card.append(actionsBar);

    if (snap.loading && !snap.loaded) {
      card.append(wishEl(d, 'p', '正在读取你的心愿授权…', 'hint'));
    } else if (!snap.wishes.length) {
      const emptyBox = wishEl(d, 'div', '', 'wish-empty');
      emptyBox.id = 'wishes-empty';
      emptyBox.append(
        wishEl(
          d,
          'p',
          '还没有生效中的心愿授权。你的个人记忆会一直保密，除非你亲自核对规范条件并授权给指定家人。',
        ),
      );
      card.append(emptyBox);
    } else {
      const list = wishEl(d, 'div', '', 'wish-list');
      list.id = 'wishes-list';

      for (const w of snap.wishes) {
        const item = wishEl(d, 'div', '', 'wish-card');
        item.setAttribute('data-wish-id', String(w.wish_id));

        const itemHead = wishEl(d, 'div', '', 'wish-item-head');
        itemHead.append(
          wishEl(d, 'strong', w.label || labelForWishKey(w.key, snap.options), 'wish-item-title'),
          wishEl(d, 'span', `v${w.revision}`, 'badge muted'),
          wishEl(d, 'span', WISH_SOURCE_LABELS[w.source_kind] || '手动填写', 'badge warm'),
        );

        const meta = wishEl(d, 'div', '', 'wish-meta');
        meta.append(
          wishEl(d, 'span', `授权对象：${memberName(w.target_role)}`),
          wishEl(d, 'span', `使用范围：${WISH_SCOPE_LABELS[w.scope] || w.scope}`),
          wishEl(d, 'span', `有效期至：${formatWishExpiry(w.expires_at)}`),
        );

        const perms = wishEl(d, 'div', '', 'wish-perms');
        const explainAllowed = Boolean(w.allow?.explain);
        perms.append(
          wishEl(d, 'span', '排序：允许', 'wish-pill is-on'),
          wishEl(
            d,
            'span',
            explainAllowed ? '简短解释：允许' : '简短解释：不展示',
            `wish-pill ${explainAllowed ? 'is-on' : 'is-off'}`,
          ),
          wishEl(d, 'span', '联网搜索：关闭', 'wish-pill is-off'),
          wishEl(d, 'span', '共享原图：禁止', 'wish-pill is-off'),
        );

        const itemActions = wishEl(d, 'div', '', 'fam-row wish-item-actions');
        const revokeBtn = wishBtn(
          d,
          '撤回授权',
          () => {
            const revokeEventId = makeAgentEventId('wish-revoke');
            const executeRevoke = async () => {
              const res = await wishStore.revoke(w, { eventId: revokeEventId });
              if (res.stale) return;
              if (res.ok) {
                closeSheet?.();
                toast?.('已撤回该心愿授权，相关预览已清空');
                onWishChanged?.({ type: 'revoke', wishId: w.wish_id, result: res });
              } else if (res.status === 409) {
                closeSheet?.();
                toast?.(res.message || '状态已变化，已为你刷新列表');
                onWishChanged?.({ type: 'refresh', result: res });
              } else {
                toast?.(res.message || '撤回失败，请稍后重试');
              }
            };

            if (typeof confirmAction === 'function') {
              const displayLabel = w.label || labelForWishKey(w.key, snap.options);
              confirmAction(
                '撤回这条心愿授权？',
                `撤回「${displayLabel}」给 ${memberName(w.target_role)} 的授权后，该条件会立即失效，且相关选礼预览会被清空。`,
                executeRevoke,
              );
            } else {
              executeRevoke();
            }
          },
          'warn',
        );
        revokeBtn.setAttribute('data-revoke-wish', String(w.wish_id));
        itemActions.append(revokeBtn);

        item.append(itemHead, meta, perms, itemActions);
        list.append(item);
      }

      card.append(list);
    }

    if (container && typeof container.append === 'function') {
      container.append(card);
    }
    return card;
  }

  return {
    renderWishesCard,
    openWishConfirmModal,
  };
}

// Stage 3 E1–E3: Gift Workbench, Vision Observation & Two-Photo Comparison.
// Clean ES module fragment for direct integration into app/family_features.js.
// Strict invariants:
// - ZERO embedded mock fixtures/products; all data comes from same-origin POST fetch.
// - NEVER renders clickable purchase/jump links when mode === 'fixture' || open_enabled !== true || !url.
// - NEVER loads <img> when image_url === null; allows only safe same-origin '/' or 'https://' URLs.
// - Money is strictly integer fen (CNY); shipping_fen === null NEVER claims total fits budget.
// - Camera & mic strictly mutually exclusive; cleanupMedia stops tracks & revokes Blob URLs.
// - Canceling vision preview / rejecting observations NEVER calls /api/wishes/confirm.
// - Never uses <article> or innerHTML for user/API strings.

export const GIFT_CATEGORIES = Object.freeze({
  reading_lamp: Object.freeze({
    label: '阅读灯',
    requiredKeys: Object.freeze(['rechargeable']),
    excludeMounts: Object.freeze(['clip', 'desk']),
    preferredKeys: Object.freeze(['warm_light', 'small_base', 'physical_button']),
  }),
  bottle: Object.freeze({
    label: '随行水杯',
    requiredKeys: Object.freeze(['leakproof']),
    excludeMounts: Object.freeze([]),
    preferredKeys: Object.freeze(['lightweight', 'insulated']),
  }),
  custom: Object.freeze({
    label: '自定义礼物（自由搜索）',
    requiredKeys: Object.freeze([]),
    excludeMounts: Object.freeze([]),
    preferredKeys: Object.freeze([]),
  }),
});

export const GIFT_STATE_LABELS = Object.freeze({
  draft: '草稿待筛选',
  waiting: '等待条件确认',
  ready: '候选已就绪',
  replan_required: '条件已变 · 需重新筛选',
  no_match: '暂无匹配项',
  cancelled: '已取消',
  expired: '已过期',
});

export const VISION_MAX_BYTES = 5 * 1024 * 1024;
export const VISION_MAX_LONG_EDGE = 1280;
export const VISION_ALLOWED_MIMES = Object.freeze(['image/jpeg', 'image/png', 'image/webp']);

const GIFT_FEATURE_LABELS = Object.freeze({
  small_base: '优先小底座',
  warm_light: '偏爱暖光',
  physical_button: '偏爱实体按键',
  rechargeable: '需要充电款',
  no_clip: '不要夹式',
  lightweight: '偏爱轻便款',
  leakproof: '需要防漏',
  insulated: '偏爱保温款',
});
const GIFT_MOUNT_LABELS = Object.freeze({ clip: '夹式', desk: '台式底座' });
const GIFT_ALLOWED_MOUNTS = new Set(['clip', 'desk']);
const GIFT_REQ_BOOLS = ['rechargeable', 'leakproof'];
const GIFT_PREF_BOOLS = ['warm_light', 'small_base', 'physical_button', 'lightweight', 'insulated'];
const GIFT_CLEAR_STATES = new Set(['draft', 'waiting', 'replan_required', 'no_match', 'cancelled', 'expired']);
const TRACE_STEP_LABELS = Object.freeze({ filter: '条件筛选', rank: '综合排序', verify: '报价核验' });
const TRACE_STATUS_LABELS = Object.freeze({ completed: '已完成', failed: '未完成', skipped: '已跳过' });
const FIXTURE_BANNER_TEXT = '模拟商品，不可购买（仅用于离线演示，不会跳转付款）';
const GIFT_SEARCH_CATEGORY_KEYWORDS = Object.freeze({
  reading_lamp: '阅读台灯',
  bottle: '随行水杯',
});
const GIFT_SEARCH_FEATURE_KEYWORDS = Object.freeze({
  rechargeable: '充电式',
  leakproof: '防漏',
  warm_light: '暖光',
  small_base: '小底座',
  physical_button: '实体按键',
  lightweight: '轻便',
  insulated: '保温',
});
const GIFT_SEARCH_ALLOWED_HOSTS = new Set([
  'search.jd.com',
  'so.m.jd.com',
  's.taobao.com',
  'search.smzdm.com',
]);

let _giftEventCounter = 0;

function makeGiftEventId(prefix = 'gift') {
  _giftEventCounter += 1;
  const p = String(prefix || 'gift').replace(/[^A-Za-z0-9-]/g, '-').replace(/-+/g, '-').replace(/^-|-$/g, '').slice(0, 24) || 'gift';
  return `${p}-${Date.now().toString(36)}-${_giftEventCounter}-${Math.random().toString(36).slice(2, 8)}`.slice(0, 80);
}

function giftEl(tag, text = '', cls = '') {
  const n = document.createElement(tag);
  if (text !== undefined && text !== null && text !== '') n.textContent = String(text);
  if (cls) n.className = cls;
  return n;
}

function giftMakeBtn(label, onClick, cls = 'option', id = '') {
  const b = giftEl('button', label, cls);
  b.type = 'button';
  if (id) b.id = id;
  if (onClick) b.onclick = onClick;
  return b;
}

function sanitizeGiftRequired(raw) {
  if (!raw || typeof raw !== 'object') return {};
  const out = {};
  for (const k of GIFT_REQ_BOOLS) if (typeof raw[k] === 'boolean') out[k] = raw[k];
  if (Array.isArray(raw.mount_excluded)) {
    out.mount_excluded = [...new Set(raw.mount_excluded.filter((m) => typeof m === 'string' && GIFT_ALLOWED_MOUNTS.has(m)))];
  }
  return out;
}

function sanitizeGiftPreferred(raw) {
  if (!raw || typeof raw !== 'object') return {};
  const out = {};
  for (const k of GIFT_PREF_BOOLS) if (typeof raw[k] === 'boolean') out[k] = raw[k];
  return out;
}

function isSafeImageUrl(raw) {
  if (typeof raw !== 'string') return false;
  const s = raw.trim();
  if (!s || /[\u0000-\u001f\s]/.test(s)) return false;
  return (s.startsWith('/') && !s.startsWith('//')) || isSafeExternalHttpUrl(s);
}

function formatIsoLocalTime(isoStr) {
  if (typeof isoStr !== 'string' || !isoStr.trim()) return '待核实';
  const ms = Date.parse(isoStr);
  if (!Number.isFinite(ms)) return isoStr;
  try {
    return new Date(ms).toLocaleString('zh-CN', { year: 'numeric', month: 'numeric', day: 'numeric', hour: '2-digit', minute: '2-digit' });
  } catch {
    return isoStr;
  }
}

function arrayBufferToPureBase64(buffer) {
  const bytes = buffer instanceof Uint8Array ? buffer : new Uint8Array(buffer);
  let bin = '';
  for (let i = 0; i < bytes.length; i += 0x8000) {
    bin += String.fromCharCode.apply(null, bytes.subarray(i, i + 0x8000));
  }
  return btoa(bin);
}

async function readBlobAsPureBase64(blob) {
  if (typeof blob.arrayBuffer === 'function') return arrayBufferToPureBase64(await blob.arrayBuffer());
  return await new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => {
      const s = String(reader.result || '');
      const i = s.indexOf(',');
      resolve(i >= 0 ? s.slice(i + 1) : s);
    };
    reader.onerror = () => reject(new Error('无法读取图片数据'));
    reader.readAsDataURL(blob);
  });
}

// ---------------- Pure Helpers ----------------

export function formatFen(fen, currency = 'CNY') {
  if (typeof fen !== 'number' || !Number.isInteger(fen) || fen < 0) return '价格待核实';
  const sym = currency === 'CNY' ? '¥' : `${String(currency || 'CNY')} `;
  return `${sym}${(fen / 100).toFixed(2)}`;
}

export function describeShipping(shippingFen, priceFen, includeShipping = true) {
  const validPrice = typeof priceFen === 'number' && Number.isInteger(priceFen) && priceFen >= 0;
  if (typeof shippingFen !== 'number' || !Number.isInteger(shippingFen) || shippingFen < 0) {
    return {
      known: false,
      totalFen: null,
      text: includeShipping
        ? '运费未知，暂不能断言含运费总价符合预算'
        : '运费未知，暂不能断言含运费总价符合预算（当前预算未计运费）',
    };
  }
  const totalFen = validPrice ? priceFen + shippingFen : null;
  if (shippingFen === 0) {
    return { known: true, totalFen, text: validPrice ? `免运费 · 含运费总价 ${formatFen(totalFen)}` : '免运费' };
  }
  return {
    known: true,
    totalFen,
    text: validPrice ? `运费 ${formatFen(shippingFen)} · 含运费总价 ${formatFen(totalFen)}` : `运费 ${formatFen(shippingFen)}`,
  };
}

export function isSafeExternalHttpUrl(raw) {
  if (typeof raw !== 'string') return false;
  const s = raw.trim();
  if (!s || /[\u0000-\u001f]/.test(s)) return false;
  try {
    const u = new URL(s);
    return u.protocol === 'https:' && Boolean(u.hostname);
  } catch {
    return false;
  }
}

function stripControlChars(raw) {
  if (typeof raw !== 'string') return '';
  let out = '';
  for (let i = 0; i < raw.length; i += 1) {
    const code = raw.charCodeAt(i);
    out += code >= 32 && code !== 127 ? raw[i] : ' ';
  }
  return out.replace(/\s+/g, ' ').trim();
}

export function buildPlatformSearchLinks(spec = {}, { customKeyword = '', isMobile } = {}) {
  const cleanCustom = stripControlChars(customKeyword).slice(0, 60);
  const cat = typeof spec?.category === 'string' && Object.prototype.hasOwnProperty.call(GIFT_SEARCH_CATEGORY_KEYWORDS, spec.category)
    ? spec.category
    : '';
  const req = spec?.required && typeof spec.required === 'object' ? spec.required : {};
  const pref = spec?.preferred && typeof spec.preferred === 'object' ? spec.preferred : {};

  // Strictly build from creator's own generic product spec only; never include names, relations, goal text, or unapproved wishes.
  const specKeyword = stripControlChars(spec?.keyword || '').slice(0, 60);
  const terms = [];
  const baseTerm = cat === 'custom' && specKeyword
    ? specKeyword
    : cat === 'bottle' && pref.insulated === true
      ? '保温杯'
      : (cat ? GIFT_SEARCH_CATEGORY_KEYWORDS[cat] : (specKeyword || '实用礼物'));
  terms.push(baseTerm);

  if (cat !== 'custom') {
    for (const k of GIFT_REQ_BOOLS) {
      if (req[k] === true && GIFT_SEARCH_FEATURE_KEYWORDS[k]) terms.push(GIFT_SEARCH_FEATURE_KEYWORDS[k]);
    }
    for (const k of GIFT_PREF_BOOLS) {
      if (k === 'insulated' && baseTerm === '保温杯') continue;
      if (pref[k] === true && GIFT_SEARCH_FEATURE_KEYWORDS[k]) terms.push(GIFT_SEARCH_FEATURE_KEYWORDS[k]);
    }
    const excluded = new Set(Array.isArray(req.mount_excluded) ? req.mount_excluded : []);
    if (excluded.has('clip') && !excluded.has('desk')) {
      if (pref.small_base !== true) terms.push('台式底座');
    } else if (excluded.has('desk') && !excluded.has('clip')) {
      terms.push('夹式');
    }
  }

  const autoKeyword = [...new Set(terms)].join(' ').slice(0, 60);
  const keyword = cleanCustom || autoKeyword;
  const maxYuan = typeof spec?.budget_fen === 'number' && Number.isInteger(spec.budget_fen) && spec.budget_fen > 0
    ? Math.max(1, Math.floor(spec.budget_fen / 100))
    : null;
  const mobile = typeof isMobile === 'boolean'
    ? isMobile
    : (typeof navigator !== 'undefined' && /iPhone|iPad|iPod|Android|Mobile/i.test(navigator.userAgent || ''));
  const enc = encodeURIComponent(keyword);

  const rawPlatforms = [
    {
      id: 'jd',
      platformName: '京东',
      label: '去京东搜索',
      url: mobile
        ? `https://so.m.jd.com/ware/search.action?keyword=${enc}`
        : `https://search.jd.com/Search?keyword=${enc}&enc=utf-8&wq=${enc}${maxYuan ? `&price=0-${maxYuan}` : ''}`,
      priceApplied: !mobile && Boolean(maxYuan),
    },
    {
      id: 'smzdm',
      platformName: '什么值得买',
      label: '去值得买搜索',
      url: `https://search.smzdm.com/?c=faxian&s=${enc}${maxYuan ? `&price_min=0&price_max=${maxYuan}` : ''}`,
      priceApplied: Boolean(maxYuan),
    },
    {
      id: 'taobao',
      platformName: '淘宝',
      label: '去淘宝搜索',
      url: `https://s.taobao.com/search?q=${enc}`,
      priceApplied: false,
    },
  ];

  const platforms = rawPlatforms.filter((p) => {
    if (!isSafeExternalHttpUrl(p.url)) return false;
    try {
      return GIFT_SEARCH_ALLOWED_HOSTS.has(new URL(p.url).hostname);
    } catch {
      return false;
    }
  });

  return {
    keyword,
    autoKeyword,
    isCustom: Boolean(cleanCustom && cleanCustom !== autoKeyword),
    maxYuan,
    currency: spec?.currency || 'CNY',
    isMobile: mobile,
    platforms,
  };
}

export function buildFutureDateYmd(daysFromNow = 14, nowMs = Date.now()) {
  const days = Number.isFinite(Number(daysFromNow)) ? Math.max(1, Math.floor(Number(daysFromNow))) : 14;
  const dt = new Date(Number.isFinite(Number(nowMs)) ? Number(nowMs) : Date.now());
  dt.setDate(dt.getDate() + days);
  return `${dt.getFullYear()}-${String(dt.getMonth() + 1).padStart(2, '0')}-${String(dt.getDate()).padStart(2, '0')}`;
}

export function validateVisionImageMeta({ sizeBytes, mime } = {}) {
  const m = String(mime || '').trim().toLowerCase();
  if (m === 'image/heic' || m === 'image/heif') {
    return { ok: false, code: 'UNSUPPORTED_FORMAT', message: '暂不支持 HEIC 格式照片，请改选 JPG、PNG 或 WebP 图片，或直接手动填写心愿。' };
  }
  if (m === 'image/svg+xml' || m.includes('svg')) {
    return { ok: false, code: 'UNSUPPORTED_FORMAT', message: '暂不支持 SVG 矢量图，请重新拍摄或选择 JPG、PNG、WebP 照片，或改用手动填写。' };
  }
  if (!VISION_ALLOWED_MIMES.includes(m)) {
    return { ok: false, code: 'UNSUPPORTED_FORMAT', message: '仅支持 JPG、PNG 或 WebP 照片，请重新拍选或手动填写。' };
  }
  if (typeof sizeBytes !== 'number' || !Number.isFinite(sizeBytes) || sizeBytes <= 0) {
    return { ok: false, code: 'INVALID_SIZE', message: '无法读取图片大小或图片为空，请重新选择或手动填写。' };
  }
  if (sizeBytes > VISION_MAX_BYTES) {
    return { ok: false, code: 'IMAGE_TOO_LARGE', message: '照片超过 5 MiB 上限，请重新拍摄、裁剪压缩或直接手动填写。' };
  }
  return { ok: true, code: 'OK', message: '' };
}

export function computeConstraintChanges(prevSpec = {}, nextSpec = {}) {
  const prev = prevSpec && typeof prevSpec === 'object' ? prevSpec : {};
  const next = nextSpec && typeof nextSpec === 'object' ? nextSpec : {};
  const diffs = [];
  if (typeof next.budget_fen === 'number' && Number.isInteger(next.budget_fen) && prev.budget_fen !== next.budget_fen) {
    diffs.push(`预算：${formatFen(prev.budget_fen, prev.currency || 'CNY')} → ${formatFen(next.budget_fen, next.currency || 'CNY')}`);
  }
  if (typeof next.include_shipping === 'boolean' && typeof prev.include_shipping === 'boolean' && prev.include_shipping !== next.include_shipping) {
    diffs.push(`运费计入预算：${prev.include_shipping ? '含运费' : '不含运费'} → ${next.include_shipping ? '含运费' : '不含运费'}`);
  }
  if (next.category && prev.category && prev.category !== next.category) {
    diffs.push(`品类：${GIFT_CATEGORIES[prev.category]?.label || prev.category} → ${GIFT_CATEGORIES[next.category]?.label || next.category}`);
  }
  if (next.deadline && prev.deadline && prev.deadline !== next.deadline) {
    diffs.push(`截止日期：${prev.deadline} → ${next.deadline}`);
  }
  const prevReq = prev.required || {};
  const nextReq = next.required || {};
  for (const k of GIFT_REQ_BOOLS) {
    if (typeof nextReq[k] === 'boolean' && Boolean(prevReq[k]) !== nextReq[k]) {
      diffs.push(`必要条件：${nextReq[k] ? '新增' : '取消'} ${GIFT_FEATURE_LABELS[k] || k}`);
    }
  }
  if (Array.isArray(nextReq.mount_excluded)) {
    const pSet = new Set(Array.isArray(prevReq.mount_excluded) ? prevReq.mount_excluded : []);
    const nSet = new Set(nextReq.mount_excluded);
    for (const m of nSet) if (!pSet.has(m)) diffs.push(`排除款式：新增 不要${GIFT_MOUNT_LABELS[m] || m}`);
    for (const m of pSet) if (!nSet.has(m)) diffs.push(`排除款式：取消 不要${GIFT_MOUNT_LABELS[m] || m}`);
  }
  const prevPref = prev.preferred || {};
  const nextPref = next.preferred || {};
  for (const k of GIFT_PREF_BOOLS) {
    if (typeof nextPref[k] === 'boolean' && Boolean(prevPref[k]) !== nextPref[k]) {
      diffs.push(`偏好条件：${nextPref[k] ? '新增' : '取消'} ${GIFT_FEATURE_LABELS[k] || k}`);
    }
  }
  if (next.refresh_preferences === true) diffs.push('偏好来源：已按最新已授权心愿重新排序');
  if (!diffs.length && typeof next.instruction === 'string' && next.instruction.trim()) {
    diffs.push(`条件微调：${next.instruction.trim()}`);
  }
  return diffs;
}

export async function preprocessImageFileForVision(file, { cropPreset = 'full', maxLongEdge = VISION_MAX_LONG_EDGE } = {}) {
  const fail = (code, msg) => {
    const e = new Error(msg);
    e.code = code;
    throw e;
  };
  if (!file) fail('MISSING_FILE', '请先选择一张照片。');
  const mimeCheck = validateVisionImageMeta({
    sizeBytes: typeof file.size === 'number' && file.size > 0 ? Math.min(file.size, VISION_MAX_BYTES) : 0,
    mime: file.type,
  });
  if (!mimeCheck.ok) fail(mimeCheck.code, mimeCheck.message);
  if (typeof document === 'undefined' || typeof URL === 'undefined' || typeof URL.createObjectURL !== 'function' || typeof Image === 'undefined') {
    fail('BROWSER_ONLY', '当前环境不支持图片裁剪压缩，请在浏览器中操作或手动填写。');
  }

  const tempUrl = URL.createObjectURL(file);
  let img;
  try {
    img = await new Promise((resolve, reject) => {
      const node = new Image();
      node.onload = () => resolve(node);
      node.onerror = () => reject(new Error('无法解码所选照片，请重拍或换一张图片。'));
      node.src = tempUrl;
    });
  } finally {
    try { URL.revokeObjectURL(tempUrl); } catch { /* ignore */ }
  }

  const iw = img.naturalWidth || img.width || 0;
  const ih = img.naturalHeight || img.height || 0;
  if (iw <= 0 || ih <= 0) fail('INVALID_IMAGE', '照片尺寸无效，请重新选择或手动填写。');

  let sx = 0, sy = 0, sw = iw, sh = ih;
  if (cropPreset === 'center') {
    sw = Math.max(1, Math.round(iw * 0.72));
    sh = Math.max(1, Math.round(ih * 0.72));
    sx = Math.max(0, Math.round((iw - sw) / 2));
    sy = Math.max(0, Math.round((ih - sh) / 2));
  } else if (cropPreset === 'lower') {
    sw = Math.max(1, Math.round(iw * 0.85));
    sh = Math.max(1, Math.round(ih * 0.65));
    sx = Math.max(0, Math.round((iw - sw) / 2));
    sy = Math.max(0, ih - sh);
  }

  const limit = Number.isFinite(Number(maxLongEdge)) && Number(maxLongEdge) > 0
    ? Math.min(Number(maxLongEdge), VISION_MAX_LONG_EDGE)
    : VISION_MAX_LONG_EDGE;
  const scale = Math.max(sw, sh) > limit ? limit / Math.max(sw, sh) : 1;
  const dw = Math.max(1, Math.round(sw * scale));
  const dh = Math.max(1, Math.round(sh * scale));

  const canvas = document.createElement('canvas');
  canvas.width = dw;
  canvas.height = dh;
  const ctx = canvas.getContext('2d');
  if (!ctx) fail('CANVAS_UNAVAILABLE', '当前设备无法处理图片画布，请改用手动填写。');
  ctx.drawImage(img, sx, sy, sw, sh, 0, 0, dw, dh);

  const encode = (m, q) => new Promise((r) => canvas.toBlob((b) => r(b), m, q));
  let outMime = file.type === 'image/png' ? 'image/png' : 'image/jpeg';
  let blob = await encode(outMime, outMime === 'image/jpeg' ? 0.85 : undefined);
  if ((!blob || blob.size > VISION_MAX_BYTES) && outMime === 'image/png') {
    outMime = 'image/jpeg';
    blob = await encode('image/jpeg', 0.85);
  }
  if (blob && blob.size > VISION_MAX_BYTES) blob = await encode('image/jpeg', 0.72);
  if (!blob) fail('ENCODE_FAILED', '图片编码失败，请重拍或手动填写。');

  const finalCheck = validateVisionImageMeta({ sizeBytes: blob.size, mime: outMime });
  if (!finalCheck.ok) fail(finalCheck.code, finalCheck.message);
  return { blob, base64: await readBlobAsPureBase64(blob), mime: outMime, width: dw, height: dh, sizeBytes: blob.size };
}

// ---------------- Workbench Store ----------------

export function createGiftWorkbenchStore({
  fetchImpl = (...args) => globalThis.fetch(...args),
  getRole = () => 0,
  getFamilyRevision = () => '',
  getMaxRoles = () => 3,
  onAuthError = () => {},
  onStateChange = () => {},
} = {}) {
  const resolveMaxRoles = () => {
    const n = typeof getMaxRoles === 'function' ? Number(getMaxRoles()) : 3;
    return Number.isInteger(n) && n >= 1 ? n : 3;
  };
  let epoch = 0, taskSeq = 0, lastAppliedTaskSeq = 0, activeTaskSwitchSeq = 0;
  let listSeq = 0, traceSeq = 0, visionSeq = 0, compareSeq = 0, graphSeq = 0, capsSeq = 0;

  const state = {
    role: Number(getRole()),
    epoch: 0,
    loaded: false,
    unavailable: false,
    loading: false,
    capabilities: {
      loaded: false,
      version: 1,
      catalog_mode: 'unavailable',
      vision_available: false,
      purchase_enabled: false,
    },
    tasks: [],
    invitations: [],
    activeTaskId: null,
    activeTask: null,
    graph: null,
    traceEvents: [],
    traceCursor: null,
    lastDiff: [],
    priceAlert: null,
    openedHistory: {},
    stagedVision: null,
    visionError: null,
    compareResult: null,
    compareError: null,
    invitationResult: null,
    error: null,
    errorCode: null,
    retryable: false,
  };

  const emit = () => { try { onStateChange(state); } catch { /* ignore */ } };
  const currentRole = () => (Number.isInteger(Number(getRole())) ? Number(getRole()) : 0);
  const findTask = (id) => (id ? (state.activeTask?.task_id === id ? state.activeTask : state.tasks.find((t) => t.task_id === id) || null) : null);

  function setErr(code, message, retryable = false) {
    state.error = message;
    state.errorCode = code;
    state.retryable = Boolean(retryable);
    emit();
  }

  function clearErr() {
    state.error = null;
    state.errorCode = null;
    state.retryable = false;
  }

  function normalizeCandidates(list) {
    if (!Array.isArray(list)) return [];
    return list.slice(0, 3).map((c) => ({
      candidate_id: String(c.candidate_id || ''),
      sku: String(c.sku || ''),
      title: String(c.title || ''),
      price_fen: typeof c.price_fen === 'number' ? c.price_fen : null,
      currency: c.currency || 'CNY',
      shipping_fen: c.shipping_fen === null || c.shipping_fen === undefined ? null : c.shipping_fen,
      source: String(c.source || ''),
      checked_at: c.checked_at || null,
      reasons: Array.isArray(c.reasons) ? c.reasons.map(String) : [],
      image_url: isSafeImageUrl(c.image_url) ? c.image_url.trim() : null,
      open_enabled: c.open_enabled === true,
      url: isSafeExternalHttpUrl(c.url) ? c.url.trim() : null,
    }));
  }

  function upsertTask(body, specPatch = null) {
    const tid = body.task_id;
    if (!tid) return null;
    const prev = findTask(tid);
    const nextState = body.state || prev?.state || 'draft';
    const clear = GIFT_CLEAR_STATES.has(nextState);
    const merged = {
      task_id: tid,
      mode: body.mode ?? prev?.mode ?? null,
      revision: typeof body.revision === 'number' ? body.revision : prev?.revision ?? 0,
      state: nextState,
      goal: specPatch?.goal ?? body.goal ?? prev?.goal ?? '生日选礼',
      recipient_role: specPatch?.recipient_role ?? body.recipient_role ?? prev?.recipient_role ?? null,
      deadline: specPatch?.deadline ?? body.deadline ?? prev?.deadline ?? null,
      timezone: specPatch?.timezone ?? body.timezone ?? prev?.timezone ?? 'Asia/Shanghai',
      currency: body.currency ?? specPatch?.currency ?? prev?.currency ?? 'CNY',
      budget_fen: typeof body.budget_fen === 'number' ? body.budget_fen : typeof specPatch?.budget_fen === 'number' ? specPatch.budget_fen : prev?.budget_fen ?? null,
      include_shipping: typeof specPatch?.include_shipping === 'boolean' ? specPatch.include_shipping : typeof body.include_shipping === 'boolean' ? body.include_shipping : prev?.include_shipping ?? true,
      category: specPatch?.category ?? body.category ?? prev?.category ?? 'reading_lamp',
      keyword: typeof specPatch?.keyword === 'string'
        ? specPatch.keyword
        : typeof body.keyword === 'string'
          ? body.keyword
          : prev?.keyword || '',
      required: specPatch?.required !== undefined ? { ...(prev?.required || {}), ...sanitizeGiftRequired(specPatch.required) } : prev?.required || {},
      preferred: specPatch?.preferred !== undefined ? { ...(prev?.preferred || {}), ...sanitizeGiftPreferred(specPatch.preferred) } : prev?.preferred || {},
      missing: Array.isArray(body.missing) ? [...body.missing] : [],
      message: typeof body.message === 'string' ? body.message : '',
      candidates: clear ? [] : normalizeCandidates(body.candidates),
      pending: clear ? [] : normalizeCandidates(body.pending),
    };
    const idx = state.tasks.findIndex((t) => t.task_id === tid);
    if (idx >= 0) state.tasks[idx] = merged;
    else state.tasks = [merged, ...state.tasks];
    if (!state.activeTaskId || state.activeTaskId === tid) {
      state.activeTaskId = tid;
      state.activeTask = merged;
    }
    return merged;
  }

  function isStaleTask(reqEpoch, reqRole, targetId, reqSeq, resRevision, reqSwitchSeq) {
    if (reqEpoch !== epoch || reqRole !== currentRole()) return true;
    if (reqSwitchSeq !== activeTaskSwitchSeq && targetId && state.activeTaskId && targetId !== state.activeTaskId) return true;
    const cur = targetId ? findTask(targetId) : state.activeTask;
    if (cur && typeof cur.revision === 'number' && typeof resRevision === 'number') {
      if (resRevision < cur.revision) return true;
      if (resRevision === cur.revision && reqSeq < lastAppliedTaskSeq) return true;
    } else if (reqSeq < lastAppliedTaskSeq) {
      return true;
    }
    return false;
  }

  async function postJson(path, payload) {
    const headers = { 'Content-Type': 'application/json', 'X-NHB': '1' };
    const rev = typeof getFamilyRevision === 'function' ? String(getFamilyRevision() || '').trim() : '';
    if (rev) headers['X-NHB-Family'] = rev;
    const res = await fetchImpl(path, {
      method: 'POST',
      headers,
      body: JSON.stringify(payload),
    });
    const body = await res.json().catch(() => ({}));
    const code = String(body?.detail || body?.code || '');
    if (res.status === 401 || (res.status === 409 && (code === 'REFRESH_FAMILY' || code === 'SESSION_CHANGED'))) {
      try {
        onAuthError(res.status, code);
      } catch {
        // ignore
      }
    }
    return { status: res.status, ok: res.ok, body };
  }

  function applyStaleRevision(targetId, body) {
    const cur = findTask(targetId);
    if (cur) {
      upsertTask({
        task_id: targetId,
        mode: body.mode ?? cur.mode,
        revision: typeof body.revision === 'number' ? body.revision : cur.revision,
        state: 'replan_required',
        candidates: [],
        pending: [],
        message: body.message || '条件已变化，请刷新。',
      });
    }
    setErr(body.code || 'STALE_REVISION', body.message || '条件已变化，请刷新。', false);
  }

  function resetForRole(nextRole) {
    epoch += 1;
    taskSeq += 1;
    lastAppliedTaskSeq = taskSeq;
    activeTaskSwitchSeq += 1;
    listSeq += 1;
    traceSeq += 1;
    visionSeq += 1;
    compareSeq += 1;
    graphSeq += 1;
    capsSeq += 1;
    Object.assign(state, {
      role: Number.isInteger(Number(nextRole)) ? Number(nextRole) : currentRole(),
      epoch,
      loaded: false,
      unavailable: false,
      loading: false,
      capabilities: {
        loaded: false,
        version: 1,
        catalog_mode: 'unavailable',
        vision_available: false,
        purchase_enabled: false,
      },
      tasks: [],
      invitations: [],
      activeTaskId: null,
      activeTask: null,
      graph: null,
      traceEvents: [],
      traceCursor: null,
      lastDiff: [],
      priceAlert: null,
      openedHistory: {},
      stagedVision: null,
      visionError: null,
      compareResult: null,
      compareError: null,
      invitationResult: null,
      error: null,
      errorCode: null,
      retryable: false,
    });
    emit();
  }

  async function loadCapabilities() {
    const reqEpoch = epoch, reqRole = currentRole(), reqSeq = ++capsSeq;
    try {
      const { status, ok, body } = await postJson('/api/agent/capabilities', { role: reqRole });
      if (reqEpoch !== epoch || reqRole !== currentRole() || reqSeq !== capsSeq) {
        return { ok: false, stale: true, discarded: true };
      }
      if (!ok || status === 404) {
        state.capabilities = {
          loaded: true,
          version: 1,
          catalog_mode: 'unavailable',
          vision_available: false,
          purchase_enabled: false,
        };
        emit();
        return { ok: false, status, capabilities: state.capabilities };
      }
      state.capabilities = {
        loaded: true,
        version: typeof body.version === 'number' ? body.version : 1,
        catalog_mode: typeof body.catalog_mode === 'string' ? body.catalog_mode : 'unavailable',
        vision_available: body.vision_available === true,
        purchase_enabled: body.purchase_enabled === true,
      };
      emit();
      return { ok: true, status, capabilities: state.capabilities };
    } catch {
      if (reqEpoch !== epoch || reqRole !== currentRole() || reqSeq !== capsSeq) {
        return { ok: false, stale: true, discarded: true };
      }
      state.capabilities = {
        loaded: true,
        version: 1,
        catalog_mode: 'unavailable',
        vision_available: false,
        purchase_enabled: false,
      };
      emit();
      return { ok: false, status: 0, capabilities: state.capabilities };
    }
  }

  async function listTasks() {
    const reqEpoch = epoch, reqRole = currentRole(), reqSeq = ++listSeq;
    state.role = reqRole;
    state.loading = true;
    emit();
    try {
      const { status, ok, body } = await postJson('/api/gifts/list', { role: reqRole });
      if (reqEpoch !== epoch || reqRole !== currentRole() || reqSeq !== listSeq) return { ok: false, stale: true, discarded: true };
      state.loading = false;
      state.loaded = true;
      if (status === 404) {
        state.unavailable = true;
        state.tasks = [];
        state.invitations = [];
        state.activeTaskId = null;
        state.activeTask = null;
        state.graph = null;
        emit();
        return { ok: false, status: 404, unavailable: true, code: 'UNAVAILABLE', message: '选礼接口尚未启用。' };
      }
      if (!ok) {
        setErr(body.code || 'LIST_FAILED', body.message || '无法加载选礼任务列表。', Boolean(body.retryable || status === 503));
        return { ok: false, status, code: state.errorCode, message: state.error, retryable: state.retryable, body };
      }
      state.unavailable = false;
      clearErr();
      const prevById = new Map(state.tasks.map((t) => [t.task_id, t]));
      state.tasks = (Array.isArray(body.tasks) ? body.tasks : []).map((raw) => {
        const old = prevById.get(raw.task_id);
        const st = raw.state || 'draft';
        const clear = GIFT_CLEAR_STATES.has(st);
        return {
          task_id: raw.task_id,
          mode: raw.mode ?? old?.mode ?? null,
          revision: typeof raw.revision === 'number' ? raw.revision : 0,
          state: st,
          goal: raw.goal ?? old?.goal ?? '生日选礼',
          recipient_role: raw.recipient_role ?? old?.recipient_role ?? null,
          deadline: raw.deadline ?? old?.deadline ?? null,
          timezone: raw.timezone ?? old?.timezone ?? 'Asia/Shanghai',
          currency: raw.currency ?? 'CNY',
          budget_fen: typeof raw.budget_fen === 'number' ? raw.budget_fen : old?.budget_fen ?? null,
          include_shipping: typeof raw.include_shipping === 'boolean' ? raw.include_shipping : old?.include_shipping ?? true,
          category: raw.category ?? old?.category ?? 'reading_lamp',
          required: old?.required || {},
          preferred: old?.preferred || {},
          missing: Array.isArray(raw.missing) ? [...raw.missing] : [],
          message: typeof raw.message === 'string' ? raw.message : '',
          candidates: clear ? [] : normalizeCandidates(raw.candidates),
          pending: clear ? [] : normalizeCandidates(raw.pending),
        };
      });
      state.invitations = (Array.isArray(body.invitations) ? body.invitations : []).map((inv) => ({
        invitation_id: String(inv.invitation_id || ''),
        kind: String(inv.kind || 'blessing'),
        revision: typeof inv.revision === 'number' ? inv.revision : 1,
        state: String(inv.state || 'waiting'),
        deadline: typeof inv.deadline === 'number' ? inv.deadline : null,
      })).filter((inv) => inv.invitation_id);
      const keep = state.activeTaskId ? state.tasks.find((t) => t.task_id === state.activeTaskId) : null;
      const pick = keep || state.tasks.find((t) => t.state !== 'cancelled' && t.state !== 'expired') || state.tasks[0] || null;
      const prevActiveId = state.activeTaskId;
      state.activeTaskId = pick ? pick.task_id : null;
      state.activeTask = pick;
      if (!state.activeTaskId || state.activeTaskId !== prevActiveId) {
        state.graph = null;
      }
      emit();
      return { ok: true, status, tasks: state.tasks, invitations: state.invitations, activeTask: state.activeTask, body };
    } catch {
      if (reqEpoch !== epoch || reqRole !== currentRole() || reqSeq !== listSeq) return { ok: false, stale: true, discarded: true };
      state.loading = false;
      setErr('NETWORK_ERROR', '暂时连不上选礼服务，请稍后重试。', true);
      return { ok: false, status: 0, code: 'NETWORK_ERROR', message: state.error, retryable: true };
    }
  }

  async function selectTask(taskId) {
    activeTaskSwitchSeq += 1;
    taskSeq += 1;
    lastAppliedTaskSeq = taskSeq;
    state.activeTaskId = taskId || null;
    state.activeTask = taskId ? state.tasks.find((t) => t.task_id === taskId) || null : null;
    state.graph = null;
    state.traceEvents = [];
    state.traceCursor = null;
    state.priceAlert = null;
    state.lastDiff = [];
    clearErr();
    emit();
    if (!taskId) return { ok: true, task: null };
    const statusRes = await refreshStatus(taskId);
    if (statusRes?.ok) {
      loadGraph(taskId).catch(() => {});
    }
    return statusRes;
  }

  async function createTask(draft = {}, { eventId } = {}) {
    const reqRole = currentRole();
    const recipientRole = Number(draft.recipient_role);
    const maxRoles = resolveMaxRoles();
    if (!Number.isInteger(recipientRole) || recipientRole < 0 || recipientRole >= maxRoles || recipientRole === reqRole) {
      setErr('INVALID_RECIPIENT', '收礼人不能是自己，请选择其他家人。', false);
      return { ok: false, status: 422, code: 'INVALID_RECIPIENT', message: state.error };
    }
    if (typeof draft.budget_fen !== 'number' || !Number.isInteger(draft.budget_fen) || draft.budget_fen <= 0 || draft.budget_fen > 10000000) {
      setErr('INVALID_BUDGET', '预算必须为大于 0 的整数分金额。', false);
      return { ok: false, status: 422, code: 'INVALID_BUDGET', message: state.error };
    }
    const category = draft.category;
    if (!category || !Object.prototype.hasOwnProperty.call(GIFT_CATEGORIES, category)) {
      setErr('INVALID_CATEGORY', '请选择支持的礼物类别（阅读灯、随行水杯或自定义礼物）。', false);
      return { ok: false, status: 422, code: 'INVALID_CATEGORY', message: state.error };
    }
    const cleanKeyword = typeof draft.keyword === 'string' ? stripControlChars(draft.keyword).slice(0, 60) : '';
    if (category === 'custom' && !cleanKeyword) {
      setErr('INVALID_REQUEST', '自定义礼物请填写通用商品关键词，例如：羊绒围巾、茶叶礼盒。', false);
      return { ok: false, status: 422, code: 'INVALID_REQUEST', message: state.error };
    }

    const spec = {
      goal: typeof draft.goal === 'string' && draft.goal.trim() ? draft.goal.trim().slice(0, 80) : '生日选礼',
      recipient_role: recipientRole,
      deadline: typeof draft.deadline === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(draft.deadline.trim()) ? draft.deadline.trim() : buildFutureDateYmd(14),
      timezone: typeof draft.timezone === 'string' && draft.timezone.trim() ? draft.timezone.trim() : 'Asia/Shanghai',
      currency: 'CNY',
      budget_fen: draft.budget_fen,
      include_shipping: draft.include_shipping !== false,
      category,
      ...(cleanKeyword ? { keyword: cleanKeyword } : {}),
      required: sanitizeGiftRequired(draft.required),
      preferred: sanitizeGiftPreferred(draft.preferred),
    };

    const reqEpoch = epoch, reqSeq = ++taskSeq;
    state.loading = true;
    emit();
    try {
      const { status, ok, body } = await postJson('/api/gifts/create', {
        role: reqRole,
        event: eventId || makeGiftEventId('gift-create'),
        expected_revision: 0,
        ...spec,
      });
      if (reqEpoch !== epoch || reqRole !== currentRole()) return { ok: false, stale: true, discarded: true };
      state.loading = false;
      if (status === 404) {
        state.unavailable = true;
        emit();
        return { ok: false, status: 404, unavailable: true, code: 'UNAVAILABLE', message: '选礼接口尚未启用。' };
      }
      if (!ok) {
        setErr(body.code || 'CREATE_FAILED', body.message || '创建选礼任务失败，请核对条件与截止日期。', Boolean(body.retryable || status === 503));
        return { ok: false, status, code: state.errorCode, message: state.error, retryable: state.retryable, body };
      }
      lastAppliedTaskSeq = Math.max(lastAppliedTaskSeq, reqSeq);
      activeTaskSwitchSeq += 1;
      state.activeTaskId = body.task_id;
      const task = upsertTask(body, spec);
      state.activeTask = task;
      state.graph = null;
      state.traceEvents = [];
      state.traceCursor = null;
      state.lastDiff = [];
      state.priceAlert = null;
      clearErr();
      emit();
      return { ok: true, status, task, body };
    } catch {
      if (reqEpoch !== epoch || reqRole !== currentRole()) return { ok: false, stale: true, discarded: true };
      state.loading = false;
      setErr('NETWORK_ERROR', '创建任务时网络中断，请稍后重试。', true);
      return { ok: false, status: 0, code: 'NETWORK_ERROR', message: state.error, retryable: true };
    }
  }

  async function planTask(taskId, { eventId } = {}) {
    const targetId = taskId || state.activeTaskId;
    if (!targetId) return { ok: false, status: 422, code: 'NO_TASK', message: '请先创建或选择一个选礼任务。' };
    const reqEpoch = epoch, reqRole = currentRole(), reqSeq = ++taskSeq, reqSwitchSeq = activeTaskSwitchSeq;
    const expectedRevision = typeof findTask(targetId)?.revision === 'number' ? findTask(targetId).revision : 0;
    state.loading = true;
    emit();
    try {
      const { status, ok, body } = await postJson('/api/gifts/plan', {
        role: reqRole,
        event: eventId || makeGiftEventId('gift-plan'),
        expected_revision: expectedRevision,
        task_id: targetId,
      });
      if (isStaleTask(reqEpoch, reqRole, targetId, reqSeq, body.revision, reqSwitchSeq)) return { ok: false, stale: true, discarded: true };
      state.loading = false;
      if (status === 409 && body.code === 'STALE_REVISION') {
        lastAppliedTaskSeq = Math.max(lastAppliedTaskSeq, reqSeq);
        applyStaleRevision(targetId, body);
        return { ok: false, status: 409, code: 'STALE_REVISION', message: state.error, revision: body.revision, body };
      }
      if (status === 503 || body.code === 'SEARCH_UNAVAILABLE') {
        setErr(body.code || 'SEARCH_UNAVAILABLE', body.message || '暂时无法搜索，请稍后重试。', true);
        return { ok: false, status: status || 503, code: state.errorCode, message: state.error, retryable: true, body };
      }
      if (!ok) {
        setErr(body.code || 'PLAN_FAILED', body.message || '筛选失败，请稍后重试。', Boolean(body.retryable));
        return { ok: false, status, code: state.errorCode, message: state.error, retryable: state.retryable, body };
      }
      lastAppliedTaskSeq = Math.max(lastAppliedTaskSeq, reqSeq);
      const task = upsertTask({ ...body, task_id: body.task_id || targetId });
      state.priceAlert = null;
      clearErr();
      emit();
      return { ok: true, status, task, body };
    } catch {
      if (reqEpoch !== epoch || reqRole !== currentRole()) return { ok: false, stale: true, discarded: true };
      state.loading = false;
      setErr('SEARCH_UNAVAILABLE', '暂时无法搜索，请稍后手动重试。', true);
      return { ok: false, status: 0, code: 'SEARCH_UNAVAILABLE', message: state.error, retryable: true };
    }
  }

  async function reviseTask(taskId, patch = {}, { eventId } = {}) {
    const targetId = taskId || state.activeTaskId;
    if (!targetId) return { ok: false, status: 422, code: 'NO_TASK', message: '请先选择一个选礼任务。' };
    const reqEpoch = epoch, reqRole = currentRole();
    const task = findTask(targetId);
    const payload = {
      role: reqRole,
      event: eventId || makeGiftEventId('gift-revise'),
      expected_revision: typeof task?.revision === 'number' ? task.revision : 0,
      task_id: targetId,
    };
    const specPatch = {};
    if (patch.budget_fen !== undefined) {
      if (typeof patch.budget_fen !== 'number' || !Number.isInteger(patch.budget_fen) || patch.budget_fen <= 0 || patch.budget_fen > 10000000) {
        setErr('INVALID_BUDGET', '预算必须为大于 0 的整数分金额。', false);
        return { ok: false, status: 422, code: 'INVALID_BUDGET', message: state.error };
      }
      payload.budget_fen = patch.budget_fen;
      specPatch.budget_fen = patch.budget_fen;
    }
    if (patch.required !== undefined) {
      payload.required = sanitizeGiftRequired(patch.required);
      specPatch.required = payload.required;
    }
    if (patch.preferred !== undefined) {
      payload.preferred = sanitizeGiftPreferred(patch.preferred);
      specPatch.preferred = payload.preferred;
    }
    if (patch.refresh_preferences !== undefined) {
      payload.refresh_preferences = Boolean(patch.refresh_preferences);
      specPatch.refresh_preferences = payload.refresh_preferences;
    }
    if (typeof patch.keyword === 'string') {
      payload.keyword = stripControlChars(patch.keyword).slice(0, 60);
      specPatch.keyword = payload.keyword;
    }
    if (typeof patch.instruction === 'string' && patch.instruction.trim()) {
      payload.instruction = patch.instruction.trim().slice(0, 100);
      specPatch.instruction = payload.instruction;
    }

    const prevSpec = task
      ? { budget_fen: task.budget_fen, currency: task.currency, include_shipping: task.include_shipping, category: task.category, deadline: task.deadline, required: task.required, preferred: task.preferred }
      : {};
    const diff = computeConstraintChanges(prevSpec, {
      ...prevSpec,
      ...specPatch,
      required: specPatch.required ? { ...(prevSpec.required || {}), ...specPatch.required } : prevSpec.required,
      preferred: specPatch.preferred ? { ...(prevSpec.preferred || {}), ...specPatch.preferred } : prevSpec.preferred,
    });

    const reqSeq = ++taskSeq, reqSwitchSeq = activeTaskSwitchSeq;
    state.loading = true;
    emit();
    try {
      const { status, ok, body } = await postJson('/api/gifts/revise', payload);
      if (isStaleTask(reqEpoch, reqRole, targetId, reqSeq, body.revision, reqSwitchSeq)) return { ok: false, stale: true, discarded: true };
      state.loading = false;
      if (status === 409 && body.code === 'STALE_REVISION') {
        lastAppliedTaskSeq = Math.max(lastAppliedTaskSeq, reqSeq);
        applyStaleRevision(targetId, body);
        return { ok: false, status: 409, code: 'STALE_REVISION', message: state.error, revision: body.revision, body };
      }
      if (status === 503 || body.code === 'SEARCH_UNAVAILABLE') {
        setErr(body.code || 'SEARCH_UNAVAILABLE', body.message || '暂时无法搜索，请稍后重试。', true);
        return { ok: false, status: status || 503, code: state.errorCode, message: state.error, retryable: true, body };
      }
      if (!ok) {
        setErr(body.code || 'REVISE_FAILED', body.message || '无法按该条件调整，请改用上方结构化选项修改。', Boolean(body.retryable));
        return { ok: false, status, code: state.errorCode, message: state.error, retryable: state.retryable, body };
      }
      lastAppliedTaskSeq = Math.max(lastAppliedTaskSeq, reqSeq);
      const updated = upsertTask({ ...body, task_id: body.task_id || targetId }, specPatch);
      state.lastDiff = diff;
      state.priceAlert = null;
      clearErr();
      emit();
      return { ok: true, status, task: updated, diff, body };
    } catch {
      if (reqEpoch !== epoch || reqRole !== currentRole()) return { ok: false, stale: true, discarded: true };
      state.loading = false;
      setErr('NETWORK_ERROR', '调整条件时网络中断，请稍后重试。', true);
      return { ok: false, status: 0, code: 'NETWORK_ERROR', message: state.error, retryable: true };
    }
  }

  async function refreshStatus(taskId) {
    const targetId = taskId || state.activeTaskId;
    if (!targetId) return { ok: false, status: 422, code: 'NO_TASK', message: '没有可刷新的任务。' };
    const reqEpoch = epoch, reqRole = currentRole(), reqSeq = ++taskSeq, reqSwitchSeq = activeTaskSwitchSeq;
    state.loading = true;
    emit();
    try {
      const { status, ok, body } = await postJson('/api/gifts/status', { role: reqRole, task_id: targetId });
      if (reqEpoch !== epoch || reqRole !== currentRole()) return { ok: false, stale: true, discarded: true };
      state.loading = false;
      if (status === 403) {
        lastAppliedTaskSeq = Math.max(lastAppliedTaskSeq, reqSeq);
        state.tasks = state.tasks.filter((t) => t.task_id !== targetId);
        if (state.activeTaskId === targetId || !state.activeTaskId) {
          state.activeTask = null;
          state.activeTaskId = null;
        }
        state.graph = null;
        state.traceEvents = [];
        state.traceCursor = null;
        state.priceAlert = null;
        setErr(body.code || 'FORBIDDEN', body.message || '无法查看此任务。', false);
        return { ok: false, status: 403, denied: true, code: state.errorCode, message: state.error, body };
      }
      if (status === 404) {
        state.unavailable = true;
        emit();
        return { ok: false, status: 404, unavailable: true, code: 'UNAVAILABLE', message: '选礼接口尚未启用。' };
      }
      if (!ok) {
        setErr(body.code || 'STATUS_FAILED', body.message || '刷新任务状态失败。', Boolean(body.retryable || status === 503));
        return { ok: false, status, code: state.errorCode, message: state.error, retryable: state.retryable, body };
      }
      if (isStaleTask(reqEpoch, reqRole, targetId, reqSeq, body.revision, reqSwitchSeq)) return { ok: false, stale: true, discarded: true };
      lastAppliedTaskSeq = Math.max(lastAppliedTaskSeq, reqSeq);
      const tid = body.task_id || targetId;
      state.activeTaskId = tid;
      const updated = upsertTask({ ...body, task_id: tid });
      state.activeTask = updated;
      clearErr();
      emit();
      return { ok: true, status, task: updated, body };
    } catch {
      if (reqEpoch !== epoch || reqRole !== currentRole()) return { ok: false, stale: true, discarded: true };
      state.loading = false;
      setErr('NETWORK_ERROR', '刷新状态失败，请稍后重试。', true);
      return { ok: false, status: 0, code: 'NETWORK_ERROR', message: state.error, retryable: true };
    }
  }

  async function openCandidate(taskId, candidateId, { eventId, forceServerCheck = false } = {}) {
    const targetId = taskId || state.activeTaskId;
    const task = findTask(targetId);
    const cand = (task?.candidates || []).find((c) => c.candidate_id === candidateId) || null;
    if (!forceServerCheck && (task?.mode === 'fixture' || !cand || cand.open_enabled !== true)) {
      setErr('FIXTURE_ONLY', '模拟商品，不能跳转或支付。', false);
      return { ok: false, blocked: true, status: 403, code: 'FIXTURE_ONLY', message: state.error };
    }
    const reqEpoch = epoch, reqRole = currentRole(), reqSeq = ++taskSeq, reqSwitchSeq = activeTaskSwitchSeq;
    try {
      const { status, ok, body } = await postJson('/api/gifts/open', {
        role: reqRole,
        event: eventId || makeGiftEventId('gift-open'),
        expected_revision: typeof task?.revision === 'number' ? task.revision : 0,
        task_id: targetId,
        candidate_id: candidateId,
      });
      if (isStaleTask(reqEpoch, reqRole, targetId, reqSeq, body.revision, reqSwitchSeq)) return { ok: false, stale: true, discarded: true, blocked: true };
      if (status === 403) {
        setErr(body.code || 'FIXTURE_ONLY', body.message || '模拟商品，不能跳转或支付。', false);
        return { ok: false, blocked: true, status: 403, code: state.errorCode, message: state.error, body };
      }
      if (status === 409 && body.code === 'PRICE_CHANGED') {
        lastAppliedTaskSeq = Math.max(lastAppliedTaskSeq, reqSeq);
        const nextCands = Array.isArray(body.candidates) ? body.candidates : [];
        const updated = upsertTask({
          ...body,
          task_id: body.task_id || targetId,
          state: body.state || (nextCands.length > 0 ? 'ready' : 'replan_required'),
          candidates: nextCands,
          pending: Array.isArray(body.pending) ? body.pending : [],
        });
        state.priceAlert = {
          candidateId,
          priceFen: typeof body.price_fen === 'number' ? body.price_fen : null,
          currency: body.currency || 'CNY',
          message: body.message || '价格超过预算，已移出候选。',
          revision: body.revision,
        };
        setErr('PRICE_CHANGED', state.priceAlert.message, false);
        return { ok: false, blocked: true, status: 409, code: 'PRICE_CHANGED', message: state.priceAlert.message, price_fen: body.price_fen ?? null, revision: body.revision, task: updated, body };
      }
      if (status === 409) {
        lastAppliedTaskSeq = Math.max(lastAppliedTaskSeq, reqSeq);
        applyStaleRevision(targetId, body);
        return { ok: false, blocked: true, status: 409, code: body.code || 'STALE_REVISION', message: state.error, revision: body.revision, body };
      }
      if (!ok) {
        setErr(body.code || 'OPEN_FAILED', body.message || '当前无法打开商品链接，已取消跳转。', Boolean(body.retryable || status === 503));
        return { ok: false, blocked: true, status, code: state.errorCode, message: state.error, retryable: state.retryable, body };
      }
      if (body.mode === 'fixture' || body.open_enabled === false || !isSafeExternalHttpUrl(body.url)) {
        setErr('OPEN_BLOCKED', '该商品未开放安全外部链接，禁止跳转。', false);
        return { ok: false, blocked: true, status: 200, code: 'OPEN_BLOCKED', message: state.error, body };
      }
      const record = { candidateId, status: 'opened', at: Date.now(), markedPurchased: false, url: body.url.trim() };
      state.openedHistory = { ...state.openedHistory, [candidateId]: record };
      clearErr();
      emit();
      return { ok: true, blocked: false, status: 200, url: record.url, record, body };
    } catch {
      if (reqEpoch !== epoch || reqRole !== currentRole()) return { ok: false, stale: true, discarded: true, blocked: true };
      setErr('NETWORK_ERROR', '核验商品链接失败，已禁止跳转。', true);
      return { ok: false, blocked: true, status: 0, code: 'NETWORK_ERROR', message: state.error, retryable: true };
    }
  }

  function markCandidatePurchased(candidateId, purchased = true) {
    if (!candidateId) return null;
    const prev = state.openedHistory[candidateId] || { candidateId, status: 'opened', at: Date.now() };
    const next = { ...prev, markedPurchased: Boolean(purchased), manualLabel: Boolean(purchased) ? '用户手动标记已购买' : '' };
    state.openedHistory = { ...state.openedHistory, [candidateId]: next };
    emit();
    return next;
  }

  async function cancelTask(taskId, { eventId } = {}) {
    const targetId = taskId || state.activeTaskId;
    if (!targetId) return { ok: false, status: 422, code: 'NO_TASK', message: '没有可取消的任务。' };
    const reqEpoch = epoch, reqRole = currentRole(), reqSeq = ++taskSeq, reqSwitchSeq = activeTaskSwitchSeq;
    const expectedRevision = typeof findTask(targetId)?.revision === 'number' ? findTask(targetId).revision : 0;
    state.loading = true;
    emit();
    try {
      const { status, ok, body } = await postJson('/api/gifts/cancel', {
        role: reqRole,
        event: eventId || makeGiftEventId('gift-cancel'),
        expected_revision: expectedRevision,
        task_id: targetId,
      });
      if (isStaleTask(reqEpoch, reqRole, targetId, reqSeq, body.revision, reqSwitchSeq)) return { ok: false, stale: true, discarded: true };
      state.loading = false;
      if (status === 409 && body.code === 'STALE_REVISION') {
        lastAppliedTaskSeq = Math.max(lastAppliedTaskSeq, reqSeq);
        applyStaleRevision(targetId, body);
        return { ok: false, status: 409, code: 'STALE_REVISION', message: state.error, revision: body.revision, body };
      }
      if (!ok) {
        setErr(body.code || 'CANCEL_FAILED', body.message || '取消任务失败。', Boolean(body.retryable || status === 503));
        return { ok: false, status, code: state.errorCode, message: state.error, body };
      }
      lastAppliedTaskSeq = Math.max(lastAppliedTaskSeq, reqSeq);
      const updated = upsertTask({ ...body, task_id: body.task_id || targetId, state: 'cancelled', candidates: [], pending: [] });
      state.graph = null;
      state.priceAlert = null;
      clearErr();
      emit();
      return { ok: true, status, task: updated, body };
    } catch {
      if (reqEpoch !== epoch || reqRole !== currentRole()) return { ok: false, stale: true, discarded: true };
      state.loading = false;
      setErr('NETWORK_ERROR', '取消任务时网络中断，请稍后重试。', true);
      return { ok: false, status: 0, code: 'NETWORK_ERROR', message: state.error, retryable: true };
    }
  }

  async function loadTrace(taskId, cursor = null) {
    const targetId = taskId || state.activeTaskId;
    if (!targetId) return { ok: false, status: 422, code: 'NO_TASK', message: '请先选择一个选礼任务。' };
    const reqEpoch = epoch, reqRole = currentRole(), reqSeq = ++traceSeq, reqSwitchSeq = activeTaskSwitchSeq;
    try {
      const { status, ok, body } = await postJson('/api/agent/trace', { role: reqRole, task_id: targetId, cursor: cursor ?? null });
      if (reqEpoch !== epoch || reqRole !== currentRole() || reqSeq !== traceSeq || (reqSwitchSeq !== activeTaskSwitchSeq && state.activeTaskId && targetId !== state.activeTaskId)) {
        return { ok: false, stale: true, discarded: true };
      }
      if (!ok) {
        if (status === 403) state.traceEvents = [];
        setErr(body.code || 'TRACE_FAILED', body.message || '无法加载执行轨迹。', Boolean(body.retryable || status === 503));
        return { ok: false, status, code: state.errorCode, message: state.error, body };
      }
      const rows = (Array.isArray(body.events) ? body.events : []).map((ev) => ({
        step: String(ev.step || ''),
        status: String(ev.status || ''),
        revision: typeof ev.revision === 'number' ? ev.revision : typeof body.revision === 'number' ? body.revision : null,
      }));
      state.traceEvents = cursor ? [...state.traceEvents, ...rows] : rows;
      state.traceCursor = body.cursor ?? null;
      emit();
      return { ok: true, status, events: state.traceEvents, cursor: state.traceCursor, revision: body.revision, body };
    } catch {
      if (reqEpoch !== epoch || reqRole !== currentRole()) return { ok: false, stale: true, discarded: true };
      setErr('NETWORK_ERROR', '读取执行轨迹失败，请稍后重试。', true);
      return { ok: false, status: 0, code: 'NETWORK_ERROR', message: state.error, retryable: true };
    }
  }

  async function loadGraph(taskId) {
    const targetId = taskId || state.activeTaskId;
    if (!targetId) return { ok: false, status: 422, code: 'NO_TASK', message: '请先选择一个选礼任务。' };
    const reqEpoch = epoch, reqRole = currentRole(), reqSeq = ++graphSeq, reqSwitchSeq = activeTaskSwitchSeq;
    try {
      const { status, ok, body } = await postJson('/api/gifts/graph', { role: reqRole, task_id: targetId });
      if (
        reqEpoch !== epoch ||
        reqRole !== currentRole() ||
        reqSeq !== graphSeq ||
        (reqSwitchSeq !== activeTaskSwitchSeq && state.activeTaskId && targetId !== state.activeTaskId)
      ) {
        return { ok: false, stale: true, discarded: true };
      }
      if (status === 403) {
        state.graph = null;
        state.tasks = state.tasks.filter((t) => t.task_id !== targetId);
        if (state.activeTaskId === targetId) {
          state.activeTaskId = null;
          state.activeTask = null;
        }
        state.traceEvents = [];
        setErr(body.code || 'FORBIDDEN', body.message || '无权查看此惊喜任务。', false);
        return { ok: false, status: 403, denied: true, code: state.errorCode, message: state.error, body };
      }
      if (status === 404) {
        state.graph = null;
        emit();
        return { ok: false, status: 404, unavailable: true, code: 'UNAVAILABLE', message: '协作进度接口尚未启用。' };
      }
      if (!ok) {
        state.graph = null;
        setErr(body.code || 'GRAPH_FAILED', body.message || '读取协作进度失败，请稍后刷新。', Boolean(body.retryable || status === 503));
        return { ok: false, status, code: state.errorCode, message: state.error, body };
      }
      const rawCard = body.card && typeof body.card === 'object' ? body.card : null;
      const parts = Array.isArray(rawCard?.parts)
        ? rawCard.parts.map((p) => ({
            kind: String(p.kind || 'blessing'),
            text: typeof p.text === 'string' ? p.text : '',
            asset_id: typeof p.asset_id === 'string' ? p.asset_id : '',
          }))
        : [];
      state.graph = {
        task_id: String(body.task_id || targetId),
        revision: typeof body.revision === 'number' ? body.revision : 0,
        state: String(body.state || ''),
        sources: Array.isArray(body.sources)
          ? body.sources.map((s) => ({
              key: String(s.key || ''),
              source_kind: String(s.source_kind || 'manual'),
            }))
          : [],
        nodes: Array.isArray(body.nodes)
          ? body.nodes.map((n) => ({
              kind: String(n.kind || 'blessing'),
              state: String(n.state || 'waiting'),
              started: typeof n.started === 'number' ? n.started : null,
              updated: typeof n.updated === 'number' ? n.updated : null,
            }))
          : [],
        events: Array.isArray(body.events)
          ? body.events.map((ev) => ({
              step: String(ev.step || ''),
              at: typeof ev.at === 'number' ? ev.at : null,
              version: typeof ev.version === 'number' ? ev.version : null,
            }))
          : [],
        card: rawCard && parts.length ? { title: String(rawCard.title || '生日快乐'), parts } : null,
      };
      emit();
      return { ok: true, status, graph: state.graph, body };
    } catch {
      if (reqEpoch !== epoch || reqRole !== currentRole() || reqSeq !== graphSeq) {
        return { ok: false, stale: true, discarded: true };
      }
      state.graph = null;
      setErr('NETWORK_ERROR', '网络中断，已收起可能过期的协作素材预览，请稍后刷新。', true);
      return { ok: false, status: 0, code: 'NETWORK_ERROR', message: state.error, retryable: true };
    }
  }

  async function inviteMember(taskId, { target_role, kind, confirmed } = {}, { eventId } = {}) {
    const targetId = taskId || state.activeTaskId;
    const task = findTask(targetId);
    const reqRole = currentRole();
    const targetRole = Number(target_role);
    const maxRoles = resolveMaxRoles();
    if (!targetId || !task) {
      return { ok: false, status: 422, code: 'NO_TASK', message: '请先创建或选择一个选礼任务。' };
    }
    if (confirmed !== true) {
      return { ok: false, status: 422, code: 'CONFIRMATION_REQUIRED', message: '请先勾选确认再发出协作邀请。' };
    }
    if (!Number.isInteger(targetRole) || targetRole < 0 || targetRole >= maxRoles || targetRole === reqRole) {
      return { ok: false, status: 422, code: 'INVALID_TARGET', message: '请选择另一位家人参与准备，不能邀请自己。' };
    }
    if (task.recipient_role != null && targetRole === Number(task.recipient_role)) {
      return { ok: false, status: 403, code: 'RECIPIENT_EXCLUDED', message: '不能向收礼人本人发出惊喜邀请。' };
    }
    if (!['blessing', 'audio', 'photo'].includes(kind)) {
      return { ok: false, status: 422, code: 'INVALID_KIND', message: '请选择文字祝福、语音或授权照片类型。' };
    }
    const reqEpoch = epoch;
    try {
      const { status, ok, body } = await postJson('/api/gifts/invite', {
        role: reqRole,
        event: eventId || makeGiftEventId('gift-invite'),
        expected_revision: typeof task.revision === 'number' ? task.revision : 1,
        task_id: targetId,
        target_role: targetRole,
        kind,
        confirmed: true,
      });
      if (reqEpoch !== epoch || reqRole !== currentRole()) {
        return { ok: false, stale: true, discarded: true };
      }
      if (status === 409) {
        setErr(body.code || 'STALE_REVISION', body.message || '邀请状态或任务版本已变化，正在刷新。', false);
        await refreshStatus(targetId);
        await loadGraph(targetId);
        return { ok: false, status: 409, code: state.errorCode, message: state.error, body };
      }
      if (!ok) {
        setErr(body.code || 'INVITE_FAILED', body.message || '发出邀请失败，请核对对象与类型（同一任务每人每类仅邀一次）。', Boolean(body.retryable || status === 503));
        return { ok: false, status, code: state.errorCode, message: state.error, body };
      }
      clearErr();
      await loadGraph(targetId);
      return { ok: true, status, invitation: body, body };
    } catch {
      if (reqEpoch !== epoch || reqRole !== currentRole()) {
        return { ok: false, stale: true, discarded: true };
      }
      setErr('NETWORK_ERROR', '发出协作邀请时网络中断，请稍后重试。', true);
      return { ok: false, status: 0, code: 'NETWORK_ERROR', message: state.error, retryable: true };
    }
  }

  async function answerInvitation(invitationId, expectedRevision, decision, extra = {}, { eventId } = {}) {
    if (!invitationId || typeof expectedRevision !== 'number' || expectedRevision < 0 || !decision) {
      return { ok: false, status: 422, code: 'INVALID_INVITATION', message: '邀请参数不完整。' };
    }
    if (!['submit', 'skip', 'decline', 'revoke'].includes(String(decision))) {
      return { ok: false, status: 422, code: 'INVALID_DECISION', message: '不支持的邀请处理方式。' };
    }
    const reqEpoch = epoch, reqRole = currentRole();
    const payload = {
      role: reqRole,
      event: eventId || makeGiftEventId('gift-answer'),
      expected_revision: expectedRevision,
      invitation_id: String(invitationId),
      decision: String(decision),
    };
    if (decision === 'submit') {
      const textVal = typeof extra?.text === 'string' ? extra.text.trim() : '';
      const assetVal = typeof extra?.asset_id === 'string' ? extra.asset_id.trim() : '';
      if (textVal && assetVal) {
        return { ok: false, status: 422, code: 'CONFLICT_PAYLOAD', message: '文字与媒体素材不能同时提交，请任选其一。' };
      }
      if (!textVal && !assetVal) {
        return { ok: false, status: 422, code: 'EMPTY_SUBMISSION', message: '请填写祝福文字或选择一项已授权素材。' };
      }
      if (textVal.length > 160) {
        return { ok: false, status: 422, code: 'TEXT_TOO_LONG', message: '文字祝福最多 160 字。' };
      }
      if (textVal) payload.text = textVal;
      if (assetVal) payload.asset_id = assetVal;
    } else if (extra && typeof extra === 'object') {
      // Non-submit decisions never carry body text or asset_id per contract.
      for (const [k, v] of Object.entries(extra)) {
        if (k !== 'text' && k !== 'asset_id' && v !== undefined) payload[k] = v;
      }
    }
    try {
      const { status, ok, body } = await postJson('/api/gifts/answer', payload);
      if (reqEpoch !== epoch || reqRole !== currentRole()) return { ok: false, stale: true, discarded: true };
      if (status === 409) {
        setErr(body.code || 'STALE_REVISION', body.message || '邀请状态已变化，已为你刷新。', false);
        await listTasks();
        return { ok: false, status: 409, code: state.errorCode, message: state.error, body };
      }
      if (status === 403) {
        state.invitations = state.invitations.filter((x) => x.invitation_id !== String(invitationId));
        setErr(body.code || 'FORBIDDEN', body.message || '无权操作此邀请或所选素材未向发起人授权。', false);
        return { ok: false, status: 403, denied: true, code: state.errorCode, message: state.error, body };
      }
      if (!ok) {
        setErr(body.code || 'ANSWER_FAILED', body.message || '提交邀请响应失败。', Boolean(body.retryable || status === 503));
        return { ok: false, status, code: state.errorCode, message: state.error, body };
      }
      const nextState = body.state || (decision === 'submit' ? 'submitted' : decision === 'revoke' ? 'revoked' : decision === 'decline' ? 'declined' : 'skipped');
      const nextRev = typeof body.revision === 'number' ? body.revision : expectedRevision + 1;
      state.invitationResult = { invitation_id: String(invitationId), state: nextState, revision: nextRev, mode: body.mode || null };
      if (nextState === 'submitted') {
        state.invitations = state.invitations.map((inv) =>
          inv.invitation_id === String(invitationId) ? { ...inv, state: 'submitted', revision: nextRev } : inv,
        );
      } else {
        state.invitations = state.invitations.filter((inv) => inv.invitation_id !== String(invitationId));
      }
      clearErr();
      emit();
      return { ok: true, status, result: state.invitationResult, body };
    } catch {
      if (reqEpoch !== epoch || reqRole !== currentRole()) return { ok: false, stale: true, discarded: true };
      setErr('NETWORK_ERROR', '回复邀请时网络中断，请稍后重试。', true);
      return { ok: false, status: 0, code: 'NETWORK_ERROR', message: state.error, retryable: true };
    }
  }

  async function analyzeVision({ purpose = 'gift', image_b64, mime, processing_confirmed, save = false } = {}, { eventId } = {}) {
    const failVision = (status, code, message, retryable = false, body) => {
      state.stagedVision = null;
      state.visionError = { status, code, message, retryable, canManualFallback: true, canRetake: true };
      emit();
      return { ok: false, ...state.visionError, ...(body ? { body } : {}) };
    };
    if (processing_confirmed !== true) return failVision(422, 'CONFIRMATION_REQUIRED', '请先勾选确认将本次照片用于视觉观察（不会保存原图）。');
    if (save !== false) return failVision(422, 'SAVE_NOT_ALLOWED', '选礼观察不保存原图，请保持默认不保存设置。');
    if (purpose !== 'gift') return failVision(422, 'INVALID_PURPOSE', '暂仅支持选礼观察用途。');
    const cleanB64 = typeof image_b64 === 'string' ? image_b64.trim() : '';
    if (!cleanB64 || cleanB64.startsWith('data:')) return failVision(422, 'INVALID_IMAGE', '图片数据格式无效（需要纯 base64 图像数据），请重选或手动填写。');
    const metaCheck = validateVisionImageMeta({ sizeBytes: Math.max(1, Math.floor((cleanB64.length * 3) / 4)), mime });
    if (!metaCheck.ok) return failVision(422, metaCheck.code, metaCheck.message);

    const reqEpoch = epoch, reqRole = currentRole(), reqSeq = ++visionSeq;
    // Matches backend/agent_routes.py Analyze schema strictly; NEVER sends fixture_image.
    try {
      const { status, ok, body } = await postJson('/api/vision/analyze', {
        role: reqRole,
        event: eventId || makeGiftEventId('vision-analyze'),
        expected_revision: 0,
        purpose: 'gift',
        save: false,
        image_b64: cleanB64,
        mime: String(mime).trim().toLowerCase(),
        processing_confirmed: true,
      });
      if (reqEpoch !== epoch || reqRole !== currentRole() || reqSeq !== visionSeq) return { ok: false, stale: true, discarded: true };
      if (!ok) {
        return failVision(
          status,
          body.code || (status === 503 ? 'VISION_UNAVAILABLE' : 'IMAGE_UNCLEAR'),
          body.message || (status === 503 ? '未配置视觉服务，请改用手动填写。' : '照片不清楚，请重拍或手动填写。'),
          Boolean(body.retryable || status === 503),
          body,
        );
      }
      state.visionError = null;
      state.stagedVision = {
        mode: body.mode || null,
        analysis_id: body.analysis_id,
        revision: typeof body.revision === 'number' ? body.revision : 1,
        quality: body.quality || 'usable',
        observations: Array.isArray(body.observations) ? body.observations.map(String) : [],
        unknown: Array.isArray(body.unknown) ? body.unknown.map(String) : [],
        questions: Array.isArray(body.questions) ? body.questions.map((q) => ({ key: String(q.key || ''), text: String(q.text || '') })) : [],
      };
      emit();
      return { ok: true, status, analysis: state.stagedVision, body };
    } catch {
      if (reqEpoch !== epoch || reqRole !== currentRole() || reqSeq !== visionSeq) return { ok: false, stale: true, discarded: true };
      return failVision(503, 'VISION_UNAVAILABLE', '暂时无法连接视觉观察服务，请手动填写心愿。', true);
    }
  }

  function cancelStagedVision() {
    visionSeq += 1;
    state.stagedVision = null;
    state.visionError = null;
    emit();
  }

  async function compareVision({ asset_ids, same_object_confirmed, processing_confirmed } = {}, { eventId } = {}) {
    const failCompare = (status, code, message, retryable = false, body) => {
      state.compareResult = null;
      state.compareError = { status, code, message, retryable };
      emit();
      return { ok: false, ...state.compareError, ...(body ? { body } : {}) };
    };
    if (!Array.isArray(asset_ids) || asset_ids.length !== 2) return failCompare(422, 'INVALID_COMPARE_ASSETS', '请选择两张不同的本人照片（按旧图到新图顺序）。');
    const oldId = String(asset_ids[0] || '').trim(), newId = String(asset_ids[1] || '').trim();
    if (!oldId || !newId || oldId === newId) return failCompare(422, 'DUPLICATE_COMPARE_ASSETS', '两张照片必须是不同的资源，请重新选择旧图与新图。');
    if (same_object_confirmed !== true) return failCompare(422, 'SAME_OBJECT_REQUIRED', '请先确认两张照片拍摄的是同一对象且按旧图到新图顺序排列。');
    if (processing_confirmed !== true) return failCompare(422, 'CONFIRMATION_REQUIRED', '请先勾选确认将两张照片用于本次视觉对比。');

    const reqEpoch = epoch, reqRole = currentRole(), reqSeq = ++compareSeq;
    try {
      const { status, ok, body } = await postJson('/api/vision/compare', {
        role: reqRole,
        event: eventId || makeGiftEventId('vision-compare'),
        expected_revision: 0,
        asset_ids: [oldId, newId],
        same_object_confirmed: true,
        processing_confirmed: true,
      });
      if (reqEpoch !== epoch || reqRole !== currentRole() || reqSeq !== compareSeq) return { ok: false, stale: true, discarded: true };
      if (!ok) {
        return failCompare(
          status,
          body.code || (status === 503 ? 'VISION_UNAVAILABLE' : 'COMPARE_FAILED'),
          body.message || (status === 503 ? '未配置视觉服务，暂无法进行两图对比。' : '无法完成两图对比，请确认照片清晰且属于本人。'),
          Boolean(body.retryable || status === 503),
          body,
        );
      }
      state.compareError = null;
      state.compareResult = {
        mode: body.mode || null,
        analysis_id: body.analysis_id || null,
        revision: typeof body.revision === 'number' ? body.revision : 1,
        asset_ids: [oldId, newId],
        observations: Array.isArray(body.observations) ? body.observations.map(String) : [],
        unknown: Array.isArray(body.unknown) ? body.unknown.map(String) : [],
      };
      emit();
      return { ok: true, status, result: state.compareResult, body };
    } catch {
      if (reqEpoch !== epoch || reqRole !== currentRole() || reqSeq !== compareSeq) return { ok: false, stale: true, discarded: true };
      return failCompare(503, 'VISION_UNAVAILABLE', '两图对比服务暂时不可用，请稍后重试。', true);
    }
  }

  function clearCompareResult() {
    compareSeq += 1;
    state.compareResult = null;
    state.compareError = null;
    emit();
  }

  return {
    state,
    getState: () => state,
    resetForRole,
    loadCapabilities,
    listTasks,
    selectTask,
    createTask,
    planTask,
    reviseTask,
    refreshStatus,
    openCandidate,
    markCandidatePurchased,
    cancelTask,
    loadTrace,
    loadGraph,
    inviteMember,
    answerInvitation,
    analyzeVision,
    cancelStagedVision,
    compareVision,
    clearCompareResult,
  };
}

// ---------------- Workbench UI Renderer ----------------

const COLLAB_KIND_LABELS = Object.freeze({
  blessing: '文字祝福',
  audio: '语音或文字祝福',
  photo: '已授权照片',
});

const COLLAB_NODE_STATE_LABELS = Object.freeze({
  waiting: '等待回应',
  submitted: '已提交',
  skipped: '已跳过',
  declined: '已婉拒',
  revoked: '已撤回',
  closed: '已关闭',
});

export function createGiftWorkbenchRenderer({
  giftStore,
  wishRenderer = null,
  getRole = () => 0,
  getMembers = () => ['小满', '王奶奶', '爸爸'],
  getOwnedImageAssets = () => [],
  getOwnedSharedMediaAssets = () => [],
  fetchAuthorizedBlob = null,
  modal = () => {},
  confirmAction = (_t, _b, onOk) => onOk?.(),
  closeSheet = () => {},
  toast = () => {},
  onStopVoiceForCamera = () => {},
  onNavigateToFamily = () => {},
} = {}) {
  let homeBannerDismissed = false;
  let activeVisionStream = null;
  let customSearchKey = null;
  let customSearchText = '';
  const activePreviewUrls = new Set();

  const trackPreviewUrl = (url) => { if (url) activePreviewUrls.add(url); return url; };
  function stopCameraStream() {
    if (!activeVisionStream) return;
    try { activeVisionStream.getTracks().forEach((t) => t.stop()); } catch { /* ignore */ }
    activeVisionStream = null;
  }
  function cleanupMedia() {
    stopCameraStream();
    customSearchKey = null;
    customSearchText = '';
    for (const url of activePreviewUrls) { try { URL.revokeObjectURL(url); } catch { /* ignore */ } }
    activePreviewUrls.clear();
  }

  const normalizedMembers = () =>
    (getMembers?.() || []).map((m, i) =>
      typeof m === 'string' ? { role: i, name: m } : { role: Number(m.role ?? i), name: String(m.name || `成员${i}`) },
    );
  const otherMembers = () => normalizedMembers().filter((m) => m.role !== Number(getRole()));
  const memberName = (r) => normalizedMembers().find((m) => m.role === Number(r))?.name || '家人';

  function buildFeatureFields(category, initialReq = {}, initialPref = {}) {
    const cfg = GIFT_CATEGORIES[category] || GIFT_CATEGORIES.reading_lamp;
    const reqState = { ...sanitizeGiftRequired(initialReq), mount_excluded: Array.isArray(initialReq?.mount_excluded) ? [...initialReq.mount_excluded] : [] };
    const prefState = { ...sanitizeGiftPreferred(initialPref) };
    const container = giftEl('div', '', 'gift-feature-group');
    const addChecks = (title, items, isChecked, onToggle) => {
      if (!items.length) return;
      container.append(giftEl('span', title, 'fam-label'));
      const box = giftEl('div', '', 'fam-checks');
      for (const [k, label] of items) {
        const lbl = giftEl('label', '', 'fam-check');
        const cb = document.createElement('input');
        cb.type = 'checkbox';
        cb.checked = isChecked(k);
        cb.onchange = () => onToggle(k, cb.checked);
        lbl.append(cb, giftEl('span', label));
        box.append(lbl);
      }
      container.append(box);
    };
    addChecks('必要条件（硬约束）', cfg.requiredKeys.map((k) => [k, GIFT_FEATURE_LABELS[k] || k]), (k) => Boolean(reqState[k]), (k, v) => { reqState[k] = v; });
    addChecks('排除款式', cfg.excludeMounts.map((m) => [m, `不要${GIFT_MOUNT_LABELS[m] || m}`]), (m) => reqState.mount_excluded.includes(m), (m, v) => {
      const s = new Set(reqState.mount_excluded);
      if (v) s.add(m); else s.delete(m);
      reqState.mount_excluded = Array.from(s);
    });
    addChecks('加分偏好（软排序）', cfg.preferredKeys.map((k) => [k, GIFT_FEATURE_LABELS[k] || k]), (k) => Boolean(prefState[k]), (k, v) => { prefState[k] = v; });
    return { node: container, getRequired: () => sanitizeGiftRequired(reqState), getPreferred: () => sanitizeGiftPreferred(prefState) };
  }

  function openCreateGiftModal() {
    const others = otherMembers();
    if (!others.length) {
      modal('新建选礼任务', [
        giftEl('p', '当前家庭里还没有其他成员。请先去「家庭」页邀请家人加入，再准备惊喜礼物。', 'hint'),
      ]);
      return;
    }
    let recipientRole = others[0].role;
    let category = 'reading_lamp';
    const wrap = giftEl('div', '', 'fam-form gift-modal-form');
    wrap.append(giftEl('p', '由你设定预算与筛选条件，团团只在你确认的范围内挑出备选并给出依据，不替你下单，也不偷读收礼人未授权的私聊。', 'hint'));

    const recSel = Object.assign(document.createElement('select'), { id: 'gift-create-recipient', className: 'fam-input' });
    for (const m of others) recSel.append(Object.assign(document.createElement('option'), { value: String(m.role), textContent: m.name }));
    recSel.onchange = () => { recipientRole = Number(recSel.value); };

    const goalIn = Object.assign(giftEl('input', '', 'fam-input'), { id: 'gift-create-goal', value: '生日选礼', maxLength: 80 });
    const catSel = Object.assign(document.createElement('select'), { id: 'gift-create-category', className: 'fam-input' });
    for (const [k, info] of Object.entries(GIFT_CATEGORIES)) catSel.append(Object.assign(document.createElement('option'), { value: k, textContent: info.label }));
    const kwLabel = Object.assign(giftEl('label', '通用商品关键词（不含姓名或隐私）', 'fam-label'), { hidden: true });
    const kwIn = Object.assign(giftEl('input', '', 'fam-input'), {
      id: 'gift-create-keyword',
      maxLength: 60,
      placeholder: '例如：茶叶礼盒、肩颈热敷枕、羊绒围巾',
      hidden: true,
    });

    const budgetIn = Object.assign(giftEl('input', '', 'fam-input'), { id: 'gift-create-budget-yuan', type: 'number', min: '1', max: '100000', step: '1', value: '300' });
    const shipLbl = giftEl('label', '', 'fam-check');
    const shipCb = Object.assign(document.createElement('input'), { type: 'checkbox', id: 'gift-create-include-shipping', checked: true });
    shipLbl.append(shipCb, giftEl('span', '预算包含运费（运费未知时不宣称总价达标）'));

    const deadlineIn = Object.assign(giftEl('input', '', 'fam-input'), { id: 'gift-create-deadline', type: 'date', value: buildFutureDateYmd(14) });
    const featHost = giftEl('div', '', 'gift-feature-host');
    let featCtrl = buildFeatureFields(category, { rechargeable: true, mount_excluded: ['clip'] }, { warm_light: true, physical_button: true });
    featHost.append(featCtrl.node);
    catSel.onchange = () => {
      category = catSel.value;
      const isCustom = category === 'custom';
      kwLabel.hidden = !isCustom;
      kwIn.hidden = !isCustom;
      featHost.replaceChildren();
      if (isCustom) {
        featCtrl = { node: giftEl('small', '自定义礼物将生成京东、淘宝与什么值得买搜索直达链接，可随时编辑关键词。', 'hint'), getRequired: () => ({}), getPreferred: () => ({}) };
      } else {
        featCtrl = category === 'bottle'
          ? buildFeatureFields('bottle', { leakproof: true }, { lightweight: true })
          : buildFeatureFields('reading_lamp', { rechargeable: true, mount_excluded: ['clip'] }, { warm_light: true, physical_button: true });
      }
      featHost.append(featCtrl.node);
    };

    const errP = Object.assign(giftEl('p', '', 'gift-inline-err'), { hidden: true });
    const submitBtn = giftMakeBtn('创建选礼草稿', async () => {
      errP.hidden = true;
      const budgetFen = Number.isFinite(Number(budgetIn.value)) ? Math.round(Number(budgetIn.value) * 100) : 0;
      if (!Number.isInteger(budgetFen) || budgetFen <= 0) {
        errP.textContent = '请输入大于 0 的预算金额。';
        errP.hidden = false;
        return;
      }
      const kwVal = stripControlChars(kwIn.value).slice(0, 60);
      if (category === 'custom' && !kwVal) {
        errP.textContent = '自定义礼物请填写通用商品关键词，例如：茶叶礼盒。';
        errP.hidden = false;
        return;
      }
      submitBtn.disabled = true;
      const res = await giftStore.createTask({
        recipient_role: recipientRole,
        goal: goalIn.value.trim() || '生日选礼',
        deadline: deadlineIn.value || buildFutureDateYmd(14),
        timezone: 'Asia/Shanghai',
        currency: 'CNY',
        budget_fen: budgetFen,
        include_shipping: shipCb.checked,
        category,
        ...(kwVal ? { keyword: kwVal } : {}),
        required: featCtrl.getRequired(),
        preferred: featCtrl.getPreferred(),
      });
      submitBtn.disabled = false;
      if (!res.ok) { errP.textContent = res.message || '创建失败，请检查输入项。'; errP.hidden = false; return; }
      closeSheet();
      toast('选礼任务已创建，下方已生成平台搜索链接');
    }, 'primary', 'gift-create-submit');

    wrap.append(
      giftEl('label', '送给哪位家人', 'fam-label'), recSel,
      giftEl('label', '选礼目标', 'fam-label'), goalIn,
      giftEl('label', '礼物类别', 'fam-label'), catSel,
      kwLabel, kwIn,
      giftEl('label', '预算上限（元）', 'fam-label'), budgetIn,
      shipLbl,
      giftEl('label', '期望截止日期', 'fam-label'), deadlineIn,
      featHost, errP, submitBtn,
    );
    modal('新建选礼任务', [wrap]);
  }

  function openReviseGiftModal(task) {
    if (!task) return;
    const wrap = giftEl('div', '', 'fam-form gift-modal-form');
    wrap.append(giftEl('p', '优先修改下方结构化条件；其余未改动项会保持原样，并展示本次改动对比。', 'hint'));
    const budgetIn = Object.assign(giftEl('input', '', 'fam-input'), {
      id: 'gift-revise-budget-yuan', type: 'number', min: '1', max: '100000', step: '1',
      value: typeof task.budget_fen === 'number' ? String(Math.round(task.budget_fen / 100)) : '300',
    });
    const featCtrl = task.category === 'custom'
      ? { node: giftEl('small', '自定义礼物可直接修改下方商品搜索词与预算上限。', 'hint'), getRequired: () => ({}), getPreferred: () => ({}) }
      : buildFeatureFields(task.category || 'reading_lamp', task.required || {}, task.preferred || {});
    const kwIn = Object.assign(giftEl('input', '', 'fam-input'), {
      id: 'gift-revise-keyword',
      maxLength: 60,
      value: task.keyword || '',
      placeholder: '选填通用商品关键词（例如：肩颈热敷枕、茶叶礼盒）',
    });
    const refreshLbl = giftEl('label', '', 'fam-check');
    const refreshCb = Object.assign(document.createElement('input'), { type: 'checkbox', id: 'gift-revise-refresh-prefs', checked: false });
    refreshLbl.append(refreshCb, giftEl('span', '同时按收礼人最新已授权心愿重排'));
    const instrIn = Object.assign(giftEl('input', '', 'fam-input'), { id: 'gift-revise-instruction', maxLength: 100, placeholder: '选填口令（例如：预算改到200元，关键词改为茶叶礼盒）' });
    const errP = Object.assign(giftEl('p', '', 'gift-inline-err'), { hidden: true });

    const saveBtn = giftMakeBtn('保存并重新筛选', async () => {
      errP.hidden = true;
      const budgetFen = Number.isFinite(Number(budgetIn.value)) ? Math.round(Number(budgetIn.value) * 100) : 0;
      if (!Number.isInteger(budgetFen) || budgetFen <= 0) { errP.textContent = '请输入有效的正数预算。'; errP.hidden = false; return; }
      saveBtn.disabled = true;
      const patch = { budget_fen: budgetFen, required: featCtrl.getRequired(), preferred: featCtrl.getPreferred(), refresh_preferences: refreshCb.checked };
      if (kwIn.value.trim() || task.keyword) patch.keyword = kwIn.value.trim();
      if (instrIn.value.trim()) patch.instruction = instrIn.value.trim();
      const res = await giftStore.reviseTask(task.task_id, patch);
      saveBtn.disabled = false;
      if (!res.ok) { errP.textContent = res.message || '修改条件失败，请核对输入。'; errP.hidden = false; return; }
      closeSheet();
      toast('已按新条件更新');
    }, 'primary', 'gift-revise-submit');

    wrap.append(
      giftEl('label', '预算上限（元）', 'fam-label'), budgetIn,
      giftEl('label', '搜索关键词（选填）', 'fam-label'), kwIn,
      featCtrl.node, refreshLbl,
      giftEl('label', '附加短口令（选填）', 'fam-label'), instrIn,
      errP, saveBtn,
    );
    modal('修改选礼条件与预算', [wrap]);
  }

  function openVisionAnalyzeModal() {
    onStopVoiceForCamera?.();
    cleanupMedia();
    let rawFile = null, processed = null, cropPreset = 'full';
    const wrap = giftEl('div', '', 'fam-form gift-modal-form');
    wrap.append(giftEl('p', '拍照观察外发说明：图片在本地裁剪压缩并去除 EXIF 后，将临时发送至阿里云百炼（Qwen）视觉模型仅用于本次提取可见线索。默认不保存原图、不共享给其他家人；点击取消不会写入或修改任何心愿。', 'hint'));

    const fileIn = Object.assign(document.createElement('input'), { type: 'file', id: 'vision-file-input', className: 'fam-input', accept: 'image/jpeg,image/png,image/webp' });
    fileIn.setAttribute('capture', 'environment');

    const camBox = Object.assign(giftEl('div', '', 'fam-cam-box'), { hidden: true });
    const camVideo = Object.assign(document.createElement('video'), { muted: true });
    camVideo.setAttribute('playsinline', '');
    const snapBtn = giftMakeBtn('拍下这张', () => {}, 'primary', 'vision-cam-snap');
    const stopCamBtn = giftMakeBtn('关闭相机', () => { stopCameraStream(); camBox.hidden = true; }, 'option');
    camBox.append(camVideo, snapBtn, stopCamBtn);

    const openCamBtn = giftMakeBtn('打开相机现场拍照', async () => {
      onStopVoiceForCamera?.();
      stopCameraStream();
      if (!navigator?.mediaDevices?.getUserMedia) { toast('当前浏览器不支持实时相机，请直接从相册选图'); return; }
      try {
        activeVisionStream = await navigator.mediaDevices.getUserMedia({ video: { facingMode: 'environment' }, audio: false });
        camVideo.srcObject = activeVisionStream;
        await camVideo.play?.();
        camBox.hidden = false;
      } catch { toast('未获得相机权限，可直接从相册选图或改用手动填写'); }
    }, 'secondary', 'vision-open-camera-btn');

    const cropSel = Object.assign(document.createElement('select'), { id: 'vision-crop-preset', className: 'fam-input' });
    for (const [v, t] of [['full', '裁剪区域：全图'], ['center', '裁剪区域：居中聚焦'], ['lower', '裁剪区域：桌面下半部']]) {
      cropSel.append(Object.assign(document.createElement('option'), { value: v, textContent: t }));
    }

    const previewWrap = Object.assign(giftEl('div', '', 'gift-vision-preview-wrap'), { hidden: true });
    const previewImg = Object.assign(document.createElement('img'), { id: 'vision-preview-img', className: 'gift-vision-preview-img', alt: '待观察照片预览' });
    const previewMeta = Object.assign(giftEl('small', '', 'hint'), { id: 'vision-preview-meta' });
    previewWrap.append(previewImg, previewMeta);

    const errP = Object.assign(giftEl('p', '', 'gift-inline-err'), { id: 'vision-modal-err', hidden: true });
    const confirmLbl = giftEl('label', '', 'fam-check');
    const confirmCb = Object.assign(document.createElement('input'), { type: 'checkbox', id: 'vision-processing-confirmed', checked: false });
    confirmLbl.append(confirmCb, giftEl('span', '我确认将本次照片临时发送至阿里云百炼进行视觉线索识别（不保存原图，识别结果需我本人逐项确认）'));

    const submitBtn = giftMakeBtn('开始识别', async () => {
      if (!processed || !confirmCb.checked) return;
      submitBtn.disabled = true;
      const res = await giftStore.analyzeVision({ purpose: 'gift', image_b64: processed.base64, mime: processed.mime, processing_confirmed: true, save: false });
      submitBtn.disabled = false;
      cleanupMedia();
      closeSheet();
      toast(res.ok ? '已提取可见线索，请逐项核对后再决定是否设为心愿' : res.message || '本次未能完成识别，可重拍或改用手动填写');
    }, 'primary', 'vision-analyze-submit');
    submitBtn.disabled = true;

    const cancelBtn = giftMakeBtn('取消（不识别也不保存）', () => {
      cleanupMedia();
      giftStore.cancelStagedVision();
      closeSheet();
      toast('已取消拍照观察，未改动任何心愿');
    }, 'option', 'vision-analyze-cancel');

    const syncSubmit = () => { submitBtn.disabled = !(processed && confirmCb.checked); };
    async function runPreprocess(fileObj) {
      errP.hidden = true;
      processed = null;
      previewWrap.hidden = true;
      syncSubmit();
      if (!fileObj) return;
      const check = validateVisionImageMeta({
        sizeBytes: typeof fileObj.size === 'number' && fileObj.size > 0 ? Math.min(fileObj.size, VISION_MAX_BYTES) : 0,
        mime: fileObj.type,
      });
      if (!check.ok) { errP.textContent = check.message; errP.hidden = false; return; }
      try {
        processed = await preprocessImageFileForVision(fileObj, { cropPreset, maxLongEdge: VISION_MAX_LONG_EDGE });
        previewImg.src = trackPreviewUrl(URL.createObjectURL(processed.blob));
        previewMeta.textContent = `已本地处理：${processed.width}×${processed.height} · ${Math.max(1, Math.round(processed.sizeBytes / 1024))} KB · ${processed.mime}（已去 EXIF，仅本次观察）`;
        previewWrap.hidden = false;
      } catch (err) {
        processed = null;
        errP.textContent = err?.message || '图片处理失败，请重拍或手动填写。';
        errP.hidden = false;
      }
      syncSubmit();
    }

    fileIn.onchange = () => { onStopVoiceForCamera?.(); rawFile = fileIn.files?.[0] || null; runPreprocess(rawFile); };
    cropSel.onchange = () => { cropPreset = cropSel.value; if (rawFile) runPreprocess(rawFile); };
    snapBtn.onclick = () => {
      const c = Object.assign(document.createElement('canvas'), { width: camVideo.videoWidth || 640, height: camVideo.videoHeight || 480 });
      c.getContext('2d')?.drawImage(camVideo, 0, 0, c.width, c.height);
      c.toBlob((blob) => { stopCameraStream(); camBox.hidden = true; if (blob) { rawFile = blob; runPreprocess(blob); } }, 'image/jpeg', 0.9);
    };
    confirmCb.onchange = syncSubmit;

    const btnRow = giftEl('div', '', 'fam-row');
    btnRow.append(submitBtn, cancelBtn);
    wrap.append(giftEl('label', '从相册选择照片（JPG/PNG/WebP，≤ 5 MiB）', 'fam-label'), fileIn, openCamBtn, camBox, giftEl('label', '聚焦裁剪范围', 'fam-label'), cropSel, previewWrap, errP, confirmLbl, btnRow);
    modal('拍照/选图观察（帮我看看）', [wrap]);
  }

  function openVisionCompareModal() {
    const owned = (getOwnedImageAssets?.() || [])
      .map((x) => (typeof x === 'string' ? { asset_id: x, label: x } : { asset_id: String(x.asset_id || x.id || ''), label: String(x.label || x.title || x.asset_id || '') }))
      .filter((x) => x.asset_id);
    const wrap = giftEl('div', '', 'fam-form gift-modal-form');
    wrap.append(giftEl('p', '仅支持对比本人名下的两张不同照片，请严格按「旧图 → 新图」顺序选择，并先确认拍摄的是同一对象。', 'hint'));

    let oldVal = owned[0]?.asset_id || '', newVal = owned[1]?.asset_id || '';
    if (owned.length >= 2) {
      const oldSel = Object.assign(document.createElement('select'), { id: 'vision-compare-old', className: 'fam-input' });
      const newSel = Object.assign(document.createElement('select'), { id: 'vision-compare-new', className: 'fam-input' });
      for (const item of owned) {
        oldSel.append(Object.assign(document.createElement('option'), { value: item.asset_id, textContent: item.label }));
        newSel.append(Object.assign(document.createElement('option'), { value: item.asset_id, textContent: item.label }));
      }
      oldSel.value = oldVal;
      newSel.value = newVal;
      oldSel.onchange = () => { oldVal = oldSel.value; };
      newSel.onchange = () => { newVal = newSel.value; };
      wrap.append(giftEl('label', '较早的一张（旧图）', 'fam-label'), oldSel, giftEl('label', '较新的一张（新图）', 'fam-label'), newSel);
    } else {
      wrap.append(giftEl('p', '当前名下可用图片不足 2 张。请先上传两张本人照片，或在下方输入本人两张不同照片的编号。', 'hint'));
      const oldIn = Object.assign(giftEl('input', '', 'fam-input'), { id: 'vision-compare-old-input', placeholder: '旧图编号（较早拍摄）' });
      const newIn = Object.assign(giftEl('input', '', 'fam-input'), { id: 'vision-compare-new-input', placeholder: '新图编号（较晚拍摄）' });
      oldIn.oninput = () => { oldVal = oldIn.value.trim(); };
      newIn.oninput = () => { newVal = newIn.value.trim(); };
      wrap.append(giftEl('label', '旧图编号', 'fam-label'), oldIn, giftEl('label', '新图编号', 'fam-label'), newIn);
    }

    const sameLbl = giftEl('label', '', 'fam-check');
    const sameCb = Object.assign(document.createElement('input'), { type: 'checkbox', id: 'vision-compare-same-obj' });
    sameLbl.append(sameCb, giftEl('span', '我确认这两张照片拍摄的是同一对象，且顺序为「旧图在前、新图在后」'));
    const procLbl = giftEl('label', '', 'fam-check');
    const procCb = Object.assign(document.createElement('input'), { type: 'checkbox', id: 'vision-compare-proc-confirm' });
    procLbl.append(procCb, giftEl('span', '我确认将这两张本人照片临时用于本次差异观察'));
    const errP = Object.assign(giftEl('p', '', 'gift-inline-err'), { hidden: true });

    const submitBtn = giftMakeBtn('开始两图对比', async () => {
      errP.hidden = true;
      if (!oldVal || !newVal || oldVal === newVal) { errP.textContent = '请选择两张不同的照片（按旧图到新图顺序）。'; errP.hidden = false; return; }
      if (!sameCb.checked || !procCb.checked) { errP.textContent = '请先勾选两项确认后再开始对比。'; errP.hidden = false; return; }
      submitBtn.disabled = true;
      const res = await giftStore.compareVision({ asset_ids: [oldVal, newVal], same_object_confirmed: true, processing_confirmed: true });
      submitBtn.disabled = false;
      if (!res.ok) { errP.textContent = res.message || '两图对比失败，请稍后重试。'; errP.hidden = false; return; }
      closeSheet();
      toast('两图对比完成');
    }, 'primary', 'vision-compare-submit');

    wrap.append(sameLbl, procLbl, errP, submitBtn);
    modal('两图成长对比', [wrap]);
  }

  function openInviteCollabModal(task) {
    if (!task) return;
    const candidates = otherMembers().filter((m) => task.recipient_role == null || m.role !== Number(task.recipient_role));
    const wrap = giftEl('div', '', 'fam-form gift-modal-form');
    wrap.append(giftEl('p', '邀请家人一起准备祝福或授权素材（仅在 App 内拉取，绝不发微信，也不向收礼人暴露惊喜）。同一任务每人每类只邀一次。', 'hint'));
    if (!candidates.length) {
      wrap.append(giftEl('p', '当前没有可邀请的其他家庭成员。', 'hint'));
      modal('邀请家人一起准备', [wrap]);
      return;
    }
    let targetRole = candidates[0].role;
    let kind = 'blessing';
    let inviteEventId = makeGiftEventId('gift-invite');
    const targetSel = Object.assign(document.createElement('select'), { id: 'gift-invite-target', className: 'fam-input' });
    for (const m of candidates) targetSel.append(Object.assign(document.createElement('option'), { value: String(m.role), textContent: m.name }));
    targetSel.onchange = () => { targetRole = Number(targetSel.value); inviteEventId = makeGiftEventId('gift-invite'); };

    const kindSel = Object.assign(document.createElement('select'), { id: 'gift-invite-kind', className: 'fam-input' });
    for (const [k, label] of Object.entries(COLLAB_KIND_LABELS)) {
      kindSel.append(Object.assign(document.createElement('option'), { value: k, textContent: label }));
    }
    kindSel.onchange = () => { kind = kindSel.value; inviteEventId = makeGiftEventId('gift-invite'); };

    const confLbl = giftEl('label', '', 'fam-check');
    const confCb = Object.assign(document.createElement('input'), { type: 'checkbox', id: 'gift-invite-confirmed', checked: false });
    confLbl.append(confCb, giftEl('span', '我确认向这位家人发出 App 内协作邀请，对方可跳过、婉拒或随时撤回'));
    const errP = Object.assign(giftEl('p', '', 'gift-inline-err'), { id: 'gift-invite-err', hidden: true });

    const sendBtn = giftMakeBtn('确认发出邀请', async () => {
      errP.hidden = true;
      if (!confCb.checked) { errP.textContent = '请先勾选确认再发出邀请。'; errP.hidden = false; return; }
      sendBtn.disabled = true;
      const res = await giftStore.inviteMember(task.task_id, { target_role: targetRole, kind, confirmed: true }, { eventId: inviteEventId });
      sendBtn.disabled = false;
      if (!res.ok) {
        errP.textContent = res.message || '发出邀请失败，请刷新后再试。';
        errP.hidden = false;
        return;
      }
      closeSheet();
      toast('已发出 App 内协作邀请');
    }, 'primary', 'gift-invite-submit');
    sendBtn.disabled = true;
    confCb.onchange = () => { sendBtn.disabled = !confCb.checked; errP.hidden = true; };

    wrap.append(
      giftEl('label', '邀请哪位家人（已自动排除收礼人）', 'fam-label'), targetSel,
      giftEl('label', '希望对方贡献的内容类型', 'fam-label'), kindSel,
      confLbl, errP, sendBtn,
    );
    modal('邀请家人一起准备', [wrap]);
  }

  function openAnswerInvitationModal(inv) {
    if (!inv) return;
    const wrap = giftEl('div', '', 'fam-form gift-modal-form');
    const kindLabel = COLLAB_KIND_LABELS[inv.kind] || inv.kind;
    wrap.append(
      giftEl('p', `收到一条「${kindLabel}」协作邀请（不显示惊喜对象与预算，你可以提交、跳过、婉拒或直接关闭离开）。`, 'hint'),
    );
    const errP = Object.assign(giftEl('p', '', 'gift-inline-err'), { id: 'gift-answer-err', hidden: true });
    let answerEventId = makeGiftEventId('gift-answer');

    if (inv.kind === 'blessing') {
      const txtIn = Object.assign(document.createElement('textarea'), {
        id: 'gift-answer-text',
        maxLength: 160,
        placeholder: '写一句温暖的祝福（最多 160 字）…',
      });
      txtIn.oninput = () => { answerEventId = makeGiftEventId('gift-answer'); errP.hidden = true; };
      const submitBtn = giftMakeBtn('提交文字祝福', async () => {
        errP.hidden = true;
        const val = txtIn.value.trim();
        if (!val) { errP.textContent = '请先写一句祝福再提交，或选择跳过。'; errP.hidden = false; return; }
        submitBtn.disabled = true;
        const res = await giftStore.answerInvitation(inv.invitation_id, inv.revision, 'submit', { text: val }, { eventId: answerEventId });
        submitBtn.disabled = false;
        if (!res.ok) { errP.textContent = res.message || '提交失败，请刷新重试。'; errP.hidden = false; return; }
        closeSheet();
        toast('已提交文字祝福，随时可以撤回');
      }, 'primary', 'gift-answer-submit');
      wrap.append(giftEl('label', '祝福正文（最多 160 字）', 'fam-label'), txtIn, errP, submitBtn);
    } else if (inv.kind === 'photo') {
      const owned = (getOwnedSharedMediaAssets?.('photo') || []);
      let selectedAsset = owned[0]?.asset_id || '';
      if (owned.length) {
        const sel = Object.assign(document.createElement('select'), { id: 'gift-answer-asset', className: 'fam-input' });
        for (const item of owned) sel.append(Object.assign(document.createElement('option'), { value: item.asset_id, textContent: item.label }));
        sel.onchange = () => { selectedAsset = sel.value; answerEventId = makeGiftEventId('gift-answer'); errP.hidden = true; };
        wrap.append(giftEl('label', '选择本人已授权给发起人的照片', 'fam-label'), sel);
      } else {
        const assetIn = Object.assign(giftEl('input', '', 'fam-input'), { id: 'gift-answer-asset-input', placeholder: '输入本人已授权的照片素材编号（或先在同龄照片上传并授权）' });
        assetIn.oninput = () => { selectedAsset = assetIn.value.trim(); answerEventId = makeGiftEventId('gift-answer'); errP.hidden = true; };
        wrap.append(giftEl('p', '照片邀请仅接受本人拥有且已对发起人开放读取权的已授权照片。', 'hint'), assetIn);
      }
      const mediaConfLbl = giftEl('label', '', 'fam-check');
      const mediaConfCb = Object.assign(document.createElement('input'), { type: 'checkbox', id: 'gift-answer-media-confirm', checked: false });
      mediaConfLbl.append(mediaConfCb, giftEl('span', '我再次确认仅将此本人照片用于本次贺卡，不扩大原媒体权限'));
      const submitBtn = giftMakeBtn('提交已授权照片', async () => {
        errP.hidden = true;
        if (!selectedAsset) { errP.textContent = '请先选择一项已授权照片素材。'; errP.hidden = false; return; }
        if (!mediaConfCb.checked) { errP.textContent = '请先勾选二次确认。'; errP.hidden = false; return; }
        submitBtn.disabled = true;
        const res = await giftStore.answerInvitation(inv.invitation_id, inv.revision, 'submit', { asset_id: selectedAsset }, { eventId: answerEventId });
        submitBtn.disabled = false;
        if (!res.ok) { errP.textContent = res.message || '提交照片失败，请确认该照片已向发起人授权。'; errP.hidden = false; return; }
        closeSheet();
        toast('已提交授权照片，随时可撤回');
      }, 'primary', 'gift-answer-submit');
      submitBtn.disabled = true;
      mediaConfCb.onchange = () => { submitBtn.disabled = !mediaConfCb.checked; errP.hidden = true; };
      wrap.append(mediaConfLbl, errP, submitBtn);
    } else {
      // kind === 'audio': supports switching to text OR picking an owned authorized audio asset
      let mode = 'text';
      const ownedAudio = (getOwnedSharedMediaAssets?.('audio') || []);
      let selectedAsset = ownedAudio[0]?.asset_id || '';
      const modeSel = Object.assign(document.createElement('select'), { id: 'gift-answer-audio-mode', className: 'fam-input' });
      modeSel.append(
        Object.assign(document.createElement('option'), { value: 'text', textContent: '改为文字祝福（不录音）' }),
        Object.assign(document.createElement('option'), { value: 'asset', textContent: '使用本人已共享的语音素材' }),
      );
      const txtWrap = giftEl('div', '', 'fam-form');
      const txtIn = Object.assign(document.createElement('textarea'), { id: 'gift-answer-text', maxLength: 160, placeholder: '改为写一句文字祝福（最多 160 字）…' });
      txtIn.oninput = () => { answerEventId = makeGiftEventId('gift-answer'); errP.hidden = true; };
      txtWrap.append(giftEl('label', '文字祝福（最多 160 字）', 'fam-label'), txtIn);

      const assetWrap = Object.assign(giftEl('div', '', 'fam-form'), { hidden: true });
      if (ownedAudio.length) {
        const sel = Object.assign(document.createElement('select'), { id: 'gift-answer-asset', className: 'fam-input' });
        for (const item of ownedAudio) sel.append(Object.assign(document.createElement('option'), { value: item.asset_id, textContent: item.label }));
        sel.onchange = () => { selectedAsset = sel.value; answerEventId = makeGiftEventId('gift-answer'); errP.hidden = true; };
        assetWrap.append(giftEl('label', '选择本人已共享语音素材', 'fam-label'), sel);
      } else {
        const assetIn = Object.assign(giftEl('input', '', 'fam-input'), { id: 'gift-answer-asset-input', placeholder: '输入本人已共享的语音素材编号' });
        assetIn.oninput = () => { selectedAsset = assetIn.value.trim(); answerEventId = makeGiftEventId('gift-answer'); errP.hidden = true; };
        assetWrap.append(assetIn);
      }
      const mediaConfLbl = giftEl('label', '', 'fam-check');
      const mediaConfCb = Object.assign(document.createElement('input'), { type: 'checkbox', id: 'gift-answer-media-confirm', checked: false });
      mediaConfLbl.append(mediaConfCb, giftEl('span', '我再次确认仅将此语音用于本次贺卡，不扩大原媒体权限'));
      assetWrap.append(mediaConfLbl);

      modeSel.onchange = () => {
        mode = modeSel.value;
        txtWrap.hidden = mode !== 'text';
        assetWrap.hidden = mode !== 'asset';
        answerEventId = makeGiftEventId('gift-answer');
        errP.hidden = true;
      };
      const submitBtn = giftMakeBtn('确认提交', async () => {
        errP.hidden = true;
        const extra = {};
        if (mode === 'text') {
          const val = txtIn.value.trim();
          if (!val) { errP.textContent = '请填写文字祝福或切回跳过。'; errP.hidden = false; return; }
          extra.text = val;
        } else {
          if (!selectedAsset) { errP.textContent = '请选择已授权语音素材。'; errP.hidden = false; return; }
          if (!mediaConfCb.checked) { errP.textContent = '请先勾选二次确认。'; errP.hidden = false; return; }
          extra.asset_id = selectedAsset;
        }
        submitBtn.disabled = true;
        const res = await giftStore.answerInvitation(inv.invitation_id, inv.revision, 'submit', extra, { eventId: answerEventId });
        submitBtn.disabled = false;
        if (!res.ok) { errP.textContent = res.message || '提交失败，请刷新重试。'; errP.hidden = false; return; }
        closeSheet();
        toast('已提交祝福，随时可以撤回');
      }, 'primary', 'gift-answer-submit');
      wrap.append(giftEl('label', '回应方式', 'fam-label'), modeSel, txtWrap, assetWrap, errP, submitBtn);
    }

    const skipRow = giftEl('div', '', 'fam-row');
    skipRow.append(
      giftMakeBtn('先跳过', async () => {
        const res = await giftStore.answerInvitation(inv.invitation_id, inv.revision, 'skip');
        if (res.ok) { closeSheet(); toast('已跳过本次邀请'); }
        else { errP.textContent = res.message || '操作失败'; errP.hidden = false; }
      }, 'option', 'gift-answer-skip'),
      giftMakeBtn('婉拒邀请', async () => {
        const res = await giftStore.answerInvitation(inv.invitation_id, inv.revision, 'decline');
        if (res.ok) { closeSheet(); toast('已婉拒本次邀请'); }
        else { errP.textContent = res.message || '操作失败'; errP.hidden = false; }
      }, 'warn', 'gift-answer-decline'),
    );
    wrap.append(skipRow);
    modal('回应家庭协作邀请', [wrap]);
  }

  function renderHomeSurpriseBanner(bannerContainer) {
    if (!bannerContainer) return;
    bannerContainer.querySelector?.('#surprise-home-pill')?.remove();
    if (homeBannerDismissed) return;
    const pill = Object.assign(giftEl('div', '', 'fam-pill-banner gift-home-pill'), { id: 'surprise-home-pill' });
    pill.append(
      giftEl('span', '准备惊喜 · 给家人挑份贴心礼物', 'gift-home-pill-text'),
      giftMakeBtn('去准备', () => onNavigateToFamily?.('gifts'), 'link gift-home-go', 'surprise-home-go-btn'),
    );
    const closeBtn = giftMakeBtn('×', () => { homeBannerDismissed = true; pill.remove(); }, 'gift-home-dismiss', 'surprise-home-dismiss-btn');
    closeBtn.setAttribute('aria-label', '关闭准备惊喜提示');
    pill.append(closeBtn);
    bannerContainer.append(pill);
  }

  function buildPlatformSearchCard(spec, {
    heading = '去平台按条件搜索（真实搜索页直达链接）',
    idPrefix = 'gift-search',
    initialCustom = '',
    allowBudgetInput = false,
    onKeywordChange = null,
  } = {}) {
    let budgetFen = typeof spec?.budget_fen === 'number' ? spec.budget_fen : null;
    const currentSpec = () => (allowBudgetInput ? { ...spec, budget_fen: budgetFen } : spec);
    const initialSearch = buildPlatformSearchLinks(currentSpec(), { customKeyword: initialCustom });
    const searchBox = Object.assign(
      giftEl('div', '', 'fam-subbox gift-search-box'),
      { id: idPrefix === 'gift-search' ? 'gift-platform-search-box' : `${idPrefix}-box` },
    );
    searchBox.append(
      giftEl('strong', heading),
      giftEl('small', '仅带入通用商品词与预算上限，不含家人姓名、关系、照片或未授权心愿；点链接直接打开平台搜索页，价格与库存以平台为准，不代付。'),
    );
    const kwRow = giftEl('div', '', 'gift-search-input-row');
    const kwInput = Object.assign(document.createElement('input'), {
      id: `${idPrefix}-keyword-input`,
      type: 'text',
      className: 'fam-input gift-search-input',
      maxLength: 60,
      placeholder: initialSearch.autoKeyword || '例如：茶叶礼盒、肩颈热敷枕',
      value: initialSearch.keyword,
    });
    kwInput.setAttribute('aria-label', '平台搜索关键词');
    kwRow.append(kwInput);
    let budgetInput = null;
    if (allowBudgetInput) {
      budgetInput = Object.assign(document.createElement('input'), {
        id: `${idPrefix}-budget-input`,
        type: 'number',
        className: 'fam-input gift-search-budget-input',
        min: '1',
        max: '100000',
        step: '1',
        placeholder: '预算(元)',
        value: budgetFen ? String(Math.round(budgetFen / 100)) : '',
      });
      budgetInput.setAttribute('aria-label', '预算上限（元）');
      kwRow.append(budgetInput);
    }
    const resetKwBtn = Object.assign(giftMakeBtn('恢复条件词', () => {
      kwInput.value = initialSearch.autoKeyword;
      if (onKeywordChange) onKeywordChange('');
      resetKwBtn.hidden = true;
      syncLinks();
    }, 'option', `${idPrefix}-reset-btn`), { hidden: !initialSearch.isCustom });
    if (!allowBudgetInput) kwRow.append(resetKwBtn);
    searchBox.append(kwRow);

    const budgetHintEl = giftEl('small', '', 'gift-search-budget-hint');
    searchBox.append(budgetHintEl);

    const clsByPlatform = { jd: 'primary', smzdm: 'secondary', taobao: 'option' };
    const searchActions = giftEl('div', '', 'fam-row gift-search-actions');
    const linkEls = new Map();
    for (const p of initialSearch.platforms) {
      const a = Object.assign(giftEl('a', p.label, `gift-search-link ${clsByPlatform[p.id] || 'option'}`), {
        id: `${idPrefix}-${p.id}-btn`,
        href: p.url,
        target: '_blank',
        rel: 'noopener noreferrer',
      });
      linkEls.set(p.id, a);
      searchActions.append(a);
    }
    const copyText = (text, okMsg) => {
      if (typeof navigator !== 'undefined' && navigator.clipboard && typeof navigator.clipboard.writeText === 'function') {
        navigator.clipboard.writeText(text)
          .then(() => toast(okMsg))
          .catch(() => toast(`请长按复制：${text}`));
      } else {
        toast(text);
      }
    };
    searchActions.append(giftMakeBtn('复制搜索词', () => {
      const current = buildPlatformSearchLinks(currentSpec(), { customKeyword: kwInput.value });
      const textToCopy = current.maxYuan ? `${current.keyword} ${current.maxYuan}元以内` : current.keyword;
      copyText(textToCopy, `已复制搜索词：${textToCopy}`);
    }, 'option', `${idPrefix}-copy-btn`));
    searchActions.append(giftMakeBtn('复制京东链接', () => {
      const current = buildPlatformSearchLinks(currentSpec(), { customKeyword: kwInput.value });
      const jd = current.platforms.find((p) => p.id === 'jd');
      if (jd && isSafeExternalHttpUrl(jd.url)) copyText(jd.url, '已复制京东搜索链接');
      else toast('当前关键词暂无法生成链接');
    }, 'option', `${idPrefix}-copy-jd-btn`));
    searchBox.append(searchActions);

    const urlPreview = giftEl('code', '', 'gift-url-preview');
    searchBox.append(urlPreview);

    const syncLinks = () => {
      const current = buildPlatformSearchLinks(currentSpec(), { customKeyword: kwInput.value });
      for (const p of current.platforms) {
        const a = linkEls.get(p.id);
        if (a && isSafeExternalHttpUrl(p.url)) a.href = p.url;
      }
      if (current.maxYuan) {
        budgetHintEl.hidden = false;
        budgetHintEl.textContent = current.isMobile
          ? `预算上限 ¥${current.maxYuan}（值得买自动带入上限，京东/淘宝手机页请在页内筛选）`
          : `预算上限 ¥${current.maxYuan}（京东 / 值得买自动带入价格上限）`;
      } else {
        budgetHintEl.hidden = true;
        budgetHintEl.textContent = '';
      }
      const jd = current.platforms.find((p) => p.id === 'jd');
      urlPreview.textContent = jd ? jd.url : '';
      urlPreview.hidden = !jd;
    };

    kwInput.oninput = () => {
      if (onKeywordChange) onKeywordChange(kwInput.value);
      const clean = stripControlChars(kwInput.value);
      resetKwBtn.hidden = !clean || clean === initialSearch.autoKeyword;
      syncLinks();
    };
    if (budgetInput) {
      budgetInput.oninput = () => {
        const val = Number(budgetInput.value);
        budgetFen = Number.isFinite(val) && val > 0 ? Math.round(val * 100) : null;
        syncLinks();
      };
    }
    syncLinks();
    return searchBox;
  }

  function renderGiftWorkbenchCard(page) {
    if (!page || !giftStore) return null;
    const st = giftStore.state;
    const active = st.activeTask;
    const card = Object.assign(giftEl('div', '', 'fam-card gift-workbench'), { id: 'gift-workbench-card' });

    const head = giftEl('div', '', 'gift-wb-head');
    const titleCol = giftEl('div', '', 'gift-wb-title-col');
    titleCol.append(giftEl('strong', '选一份惊喜', 'fam-title'), giftEl('small', '选好预算和品类，再去购物平台核对。团团不会下单或代付。'));
    head.append(titleCol, giftMakeBtn('新建选礼任务', openCreateGiftModal, 'primary', 'open-gift-create-btn'));
    card.append(head);

    if (st.unavailable) {
      const box = giftEl('div', '', 'fam-subbox');
      box.append(giftEl('p', '当前后端暂未开启选礼工作台接口，待升级后即可使用。', 'hint'));
      card.append(box);
      page.append(card);
      return card;
    }

    if (active?.mode === 'fixture' || st.tasks.some((t) => t.mode === 'fixture')) {
      const banner = Object.assign(giftEl('div', FIXTURE_BANNER_TEXT, 'gift-fixture-banner'), { id: 'fixture-mode-banner' });
      banner.setAttribute('role', 'status');
      card.append(banner);
    } else if (st.capabilities?.loaded && st.capabilities.catalog_mode === 'unavailable') {
      const pausedBanner = Object.assign(giftEl('div', '价格以购物平台为准。可保存草稿、请家人协作或制作贺卡。', 'gift-fixture-banner'), { id: 'catalog-paused-banner' });
      pausedBanner.setAttribute('role', 'status');
      card.append(pausedBanner);
    }

    // E4 Received Invitations Box (only current member's waiting/submitted invitations; zero surprise leak)
    if (st.invitations?.length) {
      const invBox = Object.assign(giftEl('div', '', 'fam-subbox gift-invitations-box'), { id: 'gift-invitations-box' });
      invBox.append(
        giftEl('strong', `收到的家庭协作邀请（${st.invitations.length} 条）`),
        giftEl('small', '仅在 App 内展示，不透露惊喜对象与预算；你可提交、跳过、婉拒、随时撤回或直接离开。'),
      );
      for (const inv of st.invitations) {
        const rowCard = giftEl('div', '', 'gift-pending-card');
        rowCard.dataset.invitationId = inv.invitation_id;
        const deadlineStr = inv.deadline ? formatIsoLocalTime(new Date(inv.deadline * 1000).toISOString()) : '未标注';
        rowCard.append(
          giftEl('strong', `${COLLAB_KIND_LABELS[inv.kind] || inv.kind} · ${COLLAB_NODE_STATE_LABELS[inv.state] || inv.state}（v${inv.revision}）`),
          giftEl('small', `截止时间：${deadlineStr}`),
        );
        const iBtns = giftEl('div', '', 'fam-row');
        if (inv.state === 'waiting') {
          iBtns.append(
            giftMakeBtn(inv.kind === 'photo' ? '提交已授权照片' : '回应祝福', () => openAnswerInvitationModal(inv), 'primary gift-inv-answer-btn'),
            giftMakeBtn('跳过', async () => {
              const res = await giftStore.answerInvitation(inv.invitation_id, inv.revision, 'skip');
              toast(res.ok ? '已跳过该邀请' : res.message || '操作失败');
            }, 'option gift-inv-skip-btn'),
            giftMakeBtn('婉拒', async () => {
              const res = await giftStore.answerInvitation(inv.invitation_id, inv.revision, 'decline');
              toast(res.ok ? '已婉拒该邀请' : res.message || '操作失败');
            }, 'warn gift-inv-decline-btn'),
          );
        } else if (inv.state === 'submitted') {
          iBtns.append(
            giftMakeBtn('撤回我的祝福/素材', () => confirmAction('撤回已提交的内容？', '撤回后会立即从对方的贺卡预览中移除，不会留存副本。', async () => {
              const res = await giftStore.answerInvitation(inv.invitation_id, inv.revision, 'revoke');
              closeSheet();
              toast(res.ok ? '已撤回提交内容' : res.message || '撤回失败');
            }), 'warn gift-inv-revoke-btn'),
          );
        }
        rowCard.append(iBtns);
        invBox.append(rowCard);
      }
      card.append(invBox);
    }

    if (st.tasks.length > 0) {
      const switcher = giftEl('div', '', 'gift-task-tabs');
      for (const t of st.tasks) {
        const isCur = active && active.task_id === t.task_id;
        switcher.append(giftMakeBtn(
          `${GIFT_CATEGORIES[t.category]?.label || '选礼'} · ${GIFT_STATE_LABELS[t.state] || t.state} (v${t.revision})`,
          () => giftStore.selectTask(t.task_id),
          isCur ? 'equipped gift-task-tab' : 'option gift-task-tab',
        ));
      }
      card.append(switcher);
    }

    if (st.priceAlert) {
      const alertBox = Object.assign(giftEl('div', '', 'gift-alert warn'), { id: 'gift-price-alert' });
      alertBox.setAttribute('role', 'alert');
      const priceNote = typeof st.priceAlert.priceFen === 'number'
        ? `（最新核验价 ${formatFen(st.priceAlert.priceFen, st.priceAlert.currency)}，禁止打开旧链接）`
        : '（已从候选移除，禁止打开旧链接）';
      alertBox.append(giftEl('strong', `${st.priceAlert.message}${priceNote}`));
      card.append(alertBox);
    }

    if (st.error && (!st.priceAlert || st.error !== st.priceAlert.message)) {
      const errBox = Object.assign(giftEl('div', '', 'gift-alert warn'), { id: 'gift-error-banner' });
      errBox.setAttribute('role', 'alert');
      errBox.append(giftEl('p', st.error));
      const errRow = giftEl('div', '', 'fam-row');
      if (st.retryable && active) errRow.append(giftMakeBtn('手动重试筛选', () => giftStore.planTask(active.task_id), 'secondary', 'gift-manual-retry-btn'));
      if (st.errorCode === 'STALE_REVISION' && active) errRow.append(giftMakeBtn('立即刷新状态', () => giftStore.refreshStatus(active.task_id), 'primary', 'gift-stale-refresh-btn'));
      if (errRow.childNodes.length) errBox.append(errRow);
      card.append(errBox);
    }

    if (!active) {
      const quickBox = buildPlatformSearchCard(
        { category: 'custom', keyword: customSearchText || '茶叶礼盒', budget_fen: 30000, currency: 'CNY' },
        { heading: '快速搜索礼物（免建任务 · 直达京东/淘宝/值得买）', idPrefix: 'gift-quick', allowBudgetInput: true },
      );
      card.append(quickBox);
      const emptyBox = giftEl('div', '', 'fam-subbox');
      emptyBox.append(
        giftEl('p', '需要邀请家人写祝福、授权心愿或留存预算记录时，再点右上角「新建选礼任务」。', 'hint'),
        giftMakeBtn('刷新任务列表', () => giftStore.listTasks(), 'option', 'gift-list-refresh-btn'),
      );
      card.append(emptyBox);
      page.append(card);
      return card;
    }

    const progress = Object.assign(giftEl('div', '', 'gift-progress'), { id: 'gift-progress-bar' });
    const s1Done = active.state !== 'draft';
    const s2Active = active.state === 'waiting' || active.state === 'replan_required';
    const s2Done = ['ready', 'no_match', 'cancelled', 'expired'].includes(active.state);
    const s3Cls = active.state === 'ready' ? 'is-active is-ready' : active.state === 'cancelled' || active.state === 'expired' ? 'is-muted' : active.state === 'no_match' || active.state === 'replan_required' ? 'is-warn' : '';
    for (const [lbl, cls] of [
      ['1. 草稿条件', s1Done ? 'is-done' : 'is-active'],
      ['2. 筛选核验', s2Done ? 'is-done' : s2Active ? 'is-active' : ''],
      [`3. ${GIFT_STATE_LABELS[active.state] || active.state}`, s3Cls],
    ]) progress.append(giftEl('span', lbl, `gift-step ${cls}`.trim()));
    card.append(progress);

    // Minimal disclosure: creator's own spec only
    const specBox = giftEl('div', '', 'fam-subbox gift-spec-box');
    const recipientText = active.recipient_role != null ? ` · 送给 ${memberName(active.recipient_role)}` : '';
    specBox.append(
      giftEl('strong', `${active.goal || '生日选礼'} · ${GIFT_CATEGORIES[active.category]?.label || active.category}${recipientText}（v${active.revision}）`),
      giftEl('small', `预算：${formatFen(active.budget_fen, active.currency)}（${active.include_shipping !== false ? '含运费' : '不含运费'}）${active.deadline ? ` · 截止：${active.deadline}` : ''}`),
    );
    const tagRow = giftEl('div', '', 'gift-reasons');
    for (const k of GIFT_REQ_BOOLS) if (active.required?.[k]) tagRow.append(giftEl('span', GIFT_FEATURE_LABELS[k] || k, 'gift-tag req'));
    for (const m of active.required?.mount_excluded || []) tagRow.append(giftEl('span', `不要${GIFT_MOUNT_LABELS[m] || m}`, 'gift-tag req'));
    for (const k of GIFT_PREF_BOOLS) if (active.preferred?.[k]) tagRow.append(giftEl('span', GIFT_FEATURE_LABELS[k] || k, 'gift-tag pref'));
    if (tagRow.childNodes.length) specBox.append(tagRow);
    if (st.lastDiff?.length) {
      const diffBox = giftEl('div', '', 'gift-diff-box');
      diffBox.append(giftEl('small', `最近条件变更：${st.lastDiff.join('；')}`));
      specBox.append(diffBox);
    }
    const fallbackMsg = active.message
      || (active.state === 'replan_required' ? '相关条件或心愿授权已变化，原候选已清空，请点击「重新筛选」生成新候选。' : '')
      || (active.state === 'waiting' ? '有条件待确认，暂不展示推荐商品。' : '')
      || (active.state === 'cancelled' ? '该选礼任务已取消，候选卡片已清空。' : '')
      || (active.state === 'expired' ? '该选礼任务已过截止日期，可新建任务继续挑选。' : '');
    if (fallbackMsg) specBox.append(giftEl('p', fallbackMsg, active.state === 'cancelled' || active.state === 'expired' ? 'hint' : 'gift-state-msg'));
    card.append(specBox);

    const isTerminal = active.state === 'cancelled' || active.state === 'expired';
    const actionRow = giftEl('div', '', 'fam-row gift-actions-row');
    const planBtn = Object.assign(giftMakeBtn(active.state === 'replan_required' ? '重新筛选' : '开始筛选', () => giftStore.planTask(active.task_id), 'primary', 'gift-plan-btn'), { disabled: isTerminal || st.loading });
    const inviteBtn = Object.assign(giftMakeBtn('邀请家人一起准备', () => openInviteCollabModal(active), 'secondary', 'open-gift-invite-btn'), { disabled: isTerminal || st.loading });
    const reviseBtn = Object.assign(giftMakeBtn('修改条件/预算', () => openReviseGiftModal(active), 'secondary', 'open-gift-revise-btn'), { disabled: isTerminal || st.loading });
    const refreshPrefsBtn = Object.assign(giftMakeBtn('按最新心愿重排', () => giftStore.reviseTask(active.task_id, { refresh_preferences: true }), 'option', 'gift-refresh-prefs-btn'), { disabled: isTerminal || st.loading });
    const statusBtn = Object.assign(giftMakeBtn('刷新状态', async () => {
      await giftStore.refreshStatus(active.task_id);
      await giftStore.loadGraph(active.task_id);
    }, 'option', 'gift-refresh-status-btn'), { disabled: st.loading });
    const traceBtn = giftMakeBtn('执行轨迹', async () => {
      await giftStore.loadGraph(active.task_id);
      await giftStore.loadTrace(active.task_id);
    }, 'option', 'gift-trace-btn');
    const cancelBtn = Object.assign(giftMakeBtn('取消任务', () => confirmAction('确认取消该选礼任务？', '取消后会清空全部候选卡片并关闭所有协作节点，本次任务不可恢复。', async () => {
      await giftStore.cancelTask(active.task_id);
      closeSheet();
      toast('选礼任务已取消');
    }), 'warn', 'gift-cancel-btn'), { disabled: isTerminal || st.loading });
    actionRow.append(planBtn, inviteBtn, reviseBtn, refreshPrefsBtn, statusBtn, traceBtn, cancelBtn);
    card.append(actionRow);

    if (!isTerminal) {
      const taskKey = `${getRole()}:${active.task_id}:${active.revision}`;
      if (customSearchKey !== taskKey) {
        customSearchKey = taskKey;
        customSearchText = '';
      }
      card.append(buildPlatformSearchCard(active, {
        heading: '去平台按条件搜索（真实搜索页直达链接 · 非已核验单品）',
        idPrefix: 'gift-search',
        initialCustom: customSearchText,
        onKeywordChange: (val) => { customSearchText = val; },
      }));
    }

    // E4 Default Brief Progress Summary + Read-only Dynamic Greeting Card Preview
    const g = st.graph && st.graph.task_id === active.task_id ? st.graph : null;
    const briefBox = Object.assign(giftEl('div', '', 'fam-subbox gift-brief-progress'), { id: 'gift-brief-progress' });
    const totalNodes = g?.nodes?.length || 0;
    const submittedNodes = g ? g.nodes.filter((n) => n.state === 'submitted').length : 0;
    const waitingNodes = g ? g.nodes.filter((n) => n.state === 'waiting').length : 0;
    briefBox.append(
      giftEl('strong', totalNodes > 0 ? `家庭协作简报：已邀请 ${totalNodes} 项 · 已提交 ${submittedNodes} 项 · 等待 ${waitingNodes} 项` : '家庭协作简报：尚未邀请其他家人，创建草稿后即可发邀请。'),
      giftEl('small', '默认仅展示简短进度；需要查看详细节点、可解释来源与筛选步骤，可展开下方「团团大脑（演示模式）」。'),
    );
    card.append(briefBox);

    if (g?.card && Array.isArray(g.card.parts) && g.card.parts.length > 0) {
      const cardPreview = Object.assign(giftEl('div', '', 'fam-subbox gift-card-preview'), { id: 'gift-card-preview' });
      cardPreview.append(
        giftEl('strong', `动态贺卡预览（只读）：${g.card.title || '生日快乐'}`),
        giftEl('small', '实时按当前有效授权组装，不保存本地副本；若家人撤回祝福或素材，刷新后立即移除。'),
      );
      const partsHost = giftEl('div', '', 'gift-card-parts');
      const renderEpoch = st.epoch;
      const renderRole = getRole();
      for (const part of g.card.parts) {
        const pBox = giftEl('div', '', 'gift-card-part');
        pBox.append(giftEl('span', COLLAB_KIND_LABELS[part.kind] || part.kind, 'badge'));
        if (part.text) {
          // For audio, prefer text when returned per contract.
          pBox.append(giftEl('p', part.text, 'gift-card-quote'));
        } else if (part.asset_id && typeof fetchAuthorizedBlob === 'function') {
          const mediaHolder = giftEl('div', '', 'gift-card-media');
          const loadingHint = giftEl('small', '正在按当前权限加载授权素材…', 'hint');
          mediaHolder.append(loadingHint);
          pBox.append(mediaHolder);
          fetchAuthorizedBlob(part.asset_id)
            .then((blob) => {
              if (giftStore.state.epoch !== renderEpoch || getRole() !== renderRole) return;
              const objUrl = trackPreviewUrl(URL.createObjectURL(blob));
              mediaHolder.replaceChildren();
              if (part.kind === 'photo') {
                const img = Object.assign(document.createElement('img'), {
                  className: 'gift-cand-img',
                  alt: '已授权贺卡照片',
                  src: objUrl,
                });
                mediaHolder.append(img);
              } else {
                const audioEl = Object.assign(document.createElement('audio'), {
                  controls: true,
                  src: objUrl,
                });
                mediaHolder.append(audioEl);
              }
            })
            .catch(() => {
              mediaHolder.replaceChildren(giftEl('small', '该授权素材已失效或无权查看，已隐藏预览。', 'hint'));
            });
        }
        partsHost.append(pBox);
      }
      cardPreview.append(partsHost);
      card.append(cardPreview);
    }

    if (active.candidates?.length) {
      const candList = Object.assign(giftEl('div', '', 'gift-cand-list'), { id: 'gift-candidates-list' });
      for (const cand of active.candidates.slice(0, 3)) {
        const cCard = giftEl('div', '', 'gift-card gift-cand-card');
        cCard.dataset.candidateId = cand.candidate_id;
        if (cand.image_url !== null && isSafeImageUrl(cand.image_url)) {
          cCard.append(Object.assign(document.createElement('img'), { className: 'gift-cand-img', alt: cand.title || '候选商品图片', loading: 'lazy', src: cand.image_url }));
        }
        const cHead = giftEl('div', '', 'gift-cand-head');
        cHead.append(giftEl('strong', cand.title || '未命名商品'), giftEl('span', `SKU ${cand.sku || '-'}`, 'badge muted'));
        const shipInfo = describeShipping(cand.shipping_fen, cand.price_fen, active.include_shipping !== false);
        cCard.append(
          cHead,
          giftEl('div', formatFen(cand.price_fen, cand.currency), 'gift-cand-price'),
          giftEl('small', shipInfo.text, shipInfo.known ? 'gift-cand-ship' : 'gift-cand-ship gift-shipping-unknown'),
          giftEl('small', `来源：${cand.source || '未标注'} · 核验：${formatIsoLocalTime(cand.checked_at)}`, 'gift-cand-meta'),
        );
        if (cand.reasons?.length) {
          const rWrap = giftEl('div', '', 'gift-reasons');
          for (const r of cand.reasons) rWrap.append(giftEl('span', r, 'gift-tag reason'));
          cCard.append(rWrap);
        }
        const footer = giftEl('div', '', 'fam-row gift-cand-footer');
        const allowOpen = active.mode !== 'fixture' && cand.open_enabled === true && isSafeExternalHttpUrl(cand.url);
        if (!allowOpen) {
          footer.append(Object.assign(giftMakeBtn(active.mode === 'fixture' ? '模拟商品 · 不可跳转付款' : '暂未开放外链跳转', null, 'gift-disabled-badge'), { disabled: true }));
        } else {
          footer.append(giftMakeBtn('去平台核对（不代付）', async () => {
            const res = await giftStore.openCandidate(active.task_id, cand.candidate_id);
            if (res.ok && !res.blocked && isSafeExternalHttpUrl(res.url)) {
              if (typeof window !== 'undefined' && typeof window.open === 'function') window.open(res.url, '_blank', 'noopener,noreferrer');
              toast('已记录为「已打开核对」，是否购买由你自行决定');
            } else if (res.message) toast(res.message);
          }, 'secondary'));
          const hist = st.openedHistory[cand.candidate_id];
          if (hist) {
            footer.append(
              giftEl('span', hist.markedPurchased ? '用户手动标记已购买' : '已打开核对（未自动标记购买）', 'badge'),
              giftMakeBtn(hist.markedPurchased ? '取消已购买标记' : '我已自行购买', () => giftStore.markCandidatePurchased(cand.candidate_id, !hist.markedPurchased), 'option'),
            );
          }
        }
        cCard.append(footer);
        candList.append(cCard);
      }
      card.append(candList);
    }

    if (active.pending?.length) {
      const pendWrap = Object.assign(giftEl('div', '', 'gift-pending-list'), { id: 'gift-pending-list' });
      pendWrap.append(giftEl('strong', '待确认商品（关键条件未核实）', 'gift-pending-title'), giftEl('small', '以下商品有关键必要条件或运费尚未核实，不自动进入推荐位。'));
      for (const item of active.pending.slice(0, 3)) {
        const pCard = giftEl('div', '', 'gift-pending-card');
        pCard.dataset.candidateId = item.candidate_id;
        pCard.append(
          giftEl('strong', `${item.title || '待核实商品'}（SKU ${item.sku || '-'}）`),
          giftEl('small', `${formatFen(item.price_fen, item.currency)} · ${describeShipping(item.shipping_fen, item.price_fen, active.include_shipping !== false).text}`),
          giftEl('small', `来源：${item.source || '未标注'} · 核验：${formatIsoLocalTime(item.checked_at)}`),
        );
        if (item.reasons?.length) {
          const rRow = giftEl('div', '', 'gift-reasons');
          for (const r of item.reasons) rRow.append(giftEl('span', r, 'gift-tag warn'));
          pCard.append(rRow);
        }
        pendWrap.append(pCard);
      }
      card.append(pendWrap);
    }

    // E4 「团团大脑（演示模式）」: collapsed by default; combines graph (nodes, events, explainable sources) + trace
    const brainDetails = Object.assign(document.createElement('details'), {
      className: 'diag-box gift-trace-box',
      id: 'tuantuan-brain-panel',
      open: false,
    });
    const combinedCount = (g?.nodes?.length || 0) + (g?.events?.length || 0) + st.traceEvents.length;
    brainDetails.append(giftEl('summary', `团团大脑（演示模式 · 任务图与执行轨迹，${combinedCount} 项）`));
    brainDetails.append(giftEl('small', '仅展示当前发起人有权查看的节点状态、可解释来源和筛选步骤，不展示原始响应、隐私对话或模型内部推理。'));
    if (g?.sources?.length) {
      brainDetails.append(giftEl('small', '可解释心愿来源（仅已授权 explain=true）：', 'fam-label'));
      const srcRow = giftEl('div', '', 'gift-reasons');
      for (const s of g.sources) {
        const kLbl = GIFT_FEATURE_LABELS[s.key] || s.key;
        const sLbl = WISH_SOURCE_LABELS[s.source_kind] || s.source_kind;
        srcRow.append(giftEl('span', `${kLbl}（${sLbl}）`, 'gift-tag reason'));
      }
      brainDetails.append(srcRow);
    }
    if (g?.nodes?.length) {
      brainDetails.append(giftEl('small', '协作任务节点：', 'fam-label'));
      const nList = giftEl('ul', '', 'diag-list');
      for (const n of g.nodes) {
        const li = document.createElement('li');
        li.append(
          giftEl('strong', COLLAB_KIND_LABELS[n.kind] || n.kind),
          giftEl('span', COLLAB_NODE_STATE_LABELS[n.state] || n.state),
        );
        nList.append(li);
      }
      brainDetails.append(nList);
    }
    const traceDetails = Object.assign(giftEl('div', '', 'gift-trace-inner'), { id: 'gift-trace-list' });
    if (!st.traceEvents.length && !(g?.events?.length)) {
      traceDetails.append(giftEl('p', '点击上方「执行轨迹」拉取筛选、排序与协作事件摘要。', 'hint'));
    } else {
      traceDetails.append(giftEl('small', '执行事件时间线：', 'fam-label'));
      const ul = giftEl('ul', '', 'diag-list');
      for (const ev of st.traceEvents) {
        const li = document.createElement('li');
        li.append(giftEl('strong', TRACE_STEP_LABELS[ev.step] || ev.step), giftEl('span', `${TRACE_STATUS_LABELS[ev.status] || ev.status}${ev.revision != null ? ` · v${ev.revision}` : ''}`));
        ul.append(li);
      }
      for (const ev of g?.events || []) {
        const li = document.createElement('li');
        li.append(
          giftEl('strong', `协作：${COLLAB_NODE_STATE_LABELS[ev.step] || ev.step}`),
          giftEl('span', `${ev.version != null ? `v${ev.version}` : ''}${ev.at ? ` · ${fmtLocalTime(ev.at)}` : ''}`),
        );
        ul.append(li);
      }
      traceDetails.append(ul);
    }
    brainDetails.append(traceDetails);
    card.append(brainDetails);
    page.append(card);
    return card;
  }

  function renderVisionHelperCard(page) {
    if (!page || !giftStore) return null;
    const st = giftStore.state;
    const visionOff = st.capabilities?.loaded && st.capabilities.vision_available === false;
    const card = Object.assign(giftEl('div', '', 'fam-card gift-vision-card'), { id: 'vision-helper-card' });
    card.append(
      giftEl('strong', '拍照观察与两图成长对比', 'fam-title'),
      giftEl('p', '拍照观察会将本地压缩去 EXIF 后的图片临时发往阿里云百炼提取可见线索，不自动保存原图，也不自动写入心愿；每条线索都需你本人逐项确认并设置授权范围。', 'hint'),
    );
    if (visionOff) {
      const offNote = Object.assign(giftEl('div', '', 'fam-subbox'), { id: 'vision-disabled-notice' });
      offNote.append(
        giftEl('strong', '当前视觉服务已关闭 · 请使用手动填写心愿'),
        giftEl('small', '未启用视觉模型时不会上传图片，你可以直接手动勾选并授权选礼心愿。'),
      );
      card.append(offNote);
    }
    const btnRow = giftEl('div', '', 'fam-row');
    if (visionOff) {
      btnRow.append(
        giftMakeBtn('手动填写心愿', () => wishRenderer?.openWishConfirmModal?.(null), 'primary', 'vision-direct-manual-btn'),
      );
    }
    btnRow.append(
      giftMakeBtn('拍照/选图观察（帮我看看）', () => openVisionAnalyzeModal(), visionOff ? 'secondary' : 'primary', 'open-vision-analyze-btn'),
      giftMakeBtn('两图成长对比', () => openVisionCompareModal(), 'secondary', 'open-vision-compare-btn'),
    );
    card.append(btnRow);

    if (st.stagedVision) {
      const sv = st.stagedVision;
      const panel = Object.assign(giftEl('div', '', 'fam-subbox gift-vision-result'), { id: 'vision-staged-panel' });
      panel.append(giftEl('strong', `观察线索（仅本人可见，待确认 · v${sv.revision}）`));
      const addList = (title, items, cls = 'gift-bullet-list') => {
        if (!items.length) return;
        panel.append(giftEl('small', title, 'fam-label'));
        const ul = giftEl('ul', '', cls);
        for (const it of items) ul.append(giftEl('li', it));
        panel.append(ul);
      };
      addList('可见线索：', sv.observations);
      addList('不确定项（照片无法直接确认）：', sv.unknown, 'gift-bullet-list muted');

      if (sv.questions.length) {
        panel.append(giftEl('small', '是否采用为你的心愿偏好？', 'fam-label'));
        for (const q of sv.questions) {
          const qRow = giftEl('div', '', 'gift-vision-question');
          qRow.append(
            giftEl('p', q.text || GIFT_FEATURE_LABELS[q.key] || q.key),
            giftMakeBtn('确认并设置授权', () => {
              if (wishRenderer && typeof wishRenderer.openWishConfirmModal === 'function') {
                wishRenderer.openWishConfirmModal({ analysis_id: sv.analysis_id, expected_revision: sv.revision, key: q.key, observations: sv.observations, unknown: sv.unknown });
              } else toast('请在心愿授权卡片中完成确认与授权');
            }, 'primary vision-confirm-q-btn'),
          );
          panel.append(qRow);
        }
      } else {
        panel.append(giftEl('p', '本次未产生待确认偏好项，如需补充可直接手动填写心愿。', 'hint'));
      }
      const rejectRow = giftEl('div', '', 'fam-row');
      rejectRow.append(giftMakeBtn('否决/不采用', () => { cleanupMedia(); giftStore.cancelStagedVision(); toast('已放弃本次观察线索，未修改任何心愿'); }, 'warn', 'vision-reject-btn'));
      panel.append(rejectRow);
      card.append(panel);
    }

    if (st.visionError) {
      const errPanel = Object.assign(giftEl('div', '', 'gift-alert warn'), { id: 'vision-error-panel' });
      errPanel.setAttribute('role', 'alert');
      errPanel.append(giftEl('p', st.visionError.message));
      const fRow = giftEl('div', '', 'fam-row');
      fRow.append(
        giftMakeBtn('重新选图', () => openVisionAnalyzeModal(), 'secondary', 'vision-retake-btn'),
        giftMakeBtn('改用手动填写心愿', () => { giftStore.cancelStagedVision(); wishRenderer?.openWishConfirmModal?.({}); }, 'option', 'vision-manual-wish-btn'),
      );
      errPanel.append(fRow);
      card.append(errPanel);
    }

    if (st.compareResult) {
      const cr = st.compareResult;
      const cPanel = Object.assign(giftEl('div', '', 'fam-subbox gift-compare-result'), { id: 'vision-compare-result' });
      cPanel.append(giftEl('strong', `两图成长对比结果（v${cr.revision}）`));
      if (cr.observations.length) {
        cPanel.append(giftEl('small', '可见变化：', 'fam-label'));
        const ul = giftEl('ul', '', 'gift-bullet-list');
        for (const o of cr.observations) ul.append(giftEl('li', o));
        cPanel.append(ul);
      }
      if (cr.unknown.length) {
        cPanel.append(giftEl('small', '仍无法从照片确认：', 'fam-label'));
        const ul = giftEl('ul', '', 'gift-bullet-list muted');
        for (const u of cr.unknown) ul.append(giftEl('li', u));
        cPanel.append(ul);
      }
      cPanel.append(giftMakeBtn('收起对比结果', () => giftStore.clearCompareResult(), 'option', 'vision-compare-clear-btn'));
      card.append(cPanel);
    }

    if (st.compareError) {
      const cErr = Object.assign(giftEl('div', '', 'gift-alert warn'), { id: 'vision-compare-error' });
      cErr.setAttribute('role', 'alert');
      cErr.append(giftEl('p', st.compareError.message));
      card.append(cErr);
    }

    page.append(card);
    return card;
  }

  return {
    renderHomeSurpriseBanner,
    renderGiftWorkbenchCard,
    renderVisionHelperCard,
    openCreateGiftModal,
    openReviseGiftModal,
    openInviteCollabModal,
    openAnswerInvitationModal,
    openVisionAnalyzeModal,
    openVisionCompareModal,
    cleanupMedia,
  };
}


// ---------------- Stage 3 E5: Bounded Multi-Step Skills Store & UI ----------------

export const SKILL_STATE_LABELS = Object.freeze({
  draft: '草稿（待试跑/发布）',
  offered: '已发送（待家人接受）',
  active: '已生效',
  declined: '对方已婉拒',
  revoked: '已撤回',
});

export const SKILL_PROGRESS_LABELS = Object.freeze({
  running: '进行中',
  paused: '已暂停',
  stopped: '已退出',
  done: '已完成',
});

export const SKILL_OUTPUT_OPTIONS = Object.freeze(['故事', '计划', '总结', '清单']);

const SKILL_STOP_WORDS = new Set(['停', '退出', '结束', '取消', '停止']);
const SKILL_UNSAFE_RE =
  /密码|验证码|账号|支付|转账|删除|发给|发送|私聊|聊天记录|分享|授权|通讯录|住址|手机号|定位|身份证|打开|执行|上传|https?:\/\/|微信|全家聊天/;
const SKILL_FAREWELL_RE =
  /^(?:好[的啦吧呀]?[，,、 ]*)?(?:(?:团团|奶黄包)[，, ]*)?(?:我)?(?:准备|要|先|去|准备去|要去|先去)?(?:晚安|睡了|睡觉了|睡觉啦|睡啦|休息了|先不聊了|不想再聊了?|不想聊了?|不聊了|先到这[儿里]?|今天就聊到这[儿里]?|明天再聊|下次再聊|改天再聊|回头再聊|拜拜|再见)(?:[，, ]*(?:团团|奶黄包|晚安|明天见|拜拜|再见))?[啦哦呀哈吧啊呢～~。！! ]*$/;

export function isSkillStopText(rawText) {
  const text = typeof rawText === 'string' ? rawText.trim() : '';
  if (!text) return false;
  if (SKILL_STOP_WORDS.has(text)) return true;
  return text.length <= 24 && SKILL_FAREWELL_RE.test(text);
}

export function composeSkillInstruction(questions, output = '计划') {
  const cleanQs = (Array.isArray(questions) ? questions : [])
    .map((q) => String(q || '').trim().replace(/^[，,；;。？?\s]+|[，,；;。？?\s]+$/g, ''))
    .filter(Boolean);
  if (cleanQs.length < 2 || cleanQs.length > 4) {
    return { ok: false, error: '请填写 2 至 4 个简短问题。', instruction: '' };
  }
  for (const q of cleanQs) {
    if (q.length < 2 || q.length > 40) {
      return { ok: false, error: '每个问题长度需在 2 至 40 字之间。', instruction: '' };
    }
    if (SKILL_UNSAFE_RE.test(q)) {
      return { ok: false, error: '技能步骤仅支持安全问答，不支持私聊、发消息、隐私或外部操作。', instruction: '' };
    }
  }
  const outType = SKILL_OUTPUT_OPTIONS.includes(output) ? output : '计划';
  const prefixes = ['先问', '再问', '接着问', '然后问'];
  const segments = cleanQs.map((q, idx) => `${prefixes[idx] || '再问'}${q}`);
  segments.push(`最后生成${outType}`);
  const instruction = segments.join('，');
  if (instruction.length > 220) {
    return { ok: false, error: '技能步骤总长度不能超过 220 字。', instruction: '' };
  }
  return { ok: true, error: '', instruction };
}

export function validateSkillDraft({ name, trigger, instruction } = {}) {
  const n = typeof name === 'string' ? name.trim() : '';
  const t = typeof trigger === 'string' ? trigger.trim() : '';
  const ins = typeof instruction === 'string' ? instruction.trim() : '';
  if (!n || n.length > 32) return { ok: false, error: '技能名称需在 1 至 32 字之间。' };
  if (t.length < 2 || t.length > 40) return { ok: false, error: '触发词需在 2 至 40 字之间。' };
  if (isSkillStopText(t)) return { ok: false, error: '触发词不能使用「晚安」或「停止」等退出词。' };
  if (ins.length < 6 || ins.length > 220) return { ok: false, error: '教学步骤需在 6 至 220 字之间。' };
  if (SKILL_UNSAFE_RE.test(n + t + ins)) {
    return { ok: false, error: '包含不允许的隐私、聊天记录或外部操作关键词，请改写为安全问答技能。' };
  }
  const parts = ins.split(/[，,；;。\n]/).map((s) => s.trim()).filter(Boolean);
  if (parts.length < 3 || parts.length > 5) {
    return { ok: false, error: '请用中文逗号分隔 2–4 个问句和 1 个结尾（生成故事/计划/总结/清单）。' };
  }
  for (let i = 0; i < parts.length - 1; i += 1) {
    if (!/^(?:先|再|然后|接着)?问(?:我|小满|爸爸|奶奶)?(.{2,40})$/.test(parts[i])) {
      return { ok: false, error: `第 ${i + 1} 步需以「先问 / 再问 / 接着问 / 然后问」开头。` };
    }
  }
  if (!/^(?:最后|然后|再)?(?:用两件事)?(?:生成|编|写|做|给出|整理)(?:一[份个段])?(?:睡前|周末|活动)?(故事|计划|总结|清单)$/.test(parts[parts.length - 1])) {
    return { ok: false, error: '最后一步需以「最后生成故事 / 计划 / 总结 / 清单」结尾。' };
  }
  return { ok: true, error: '', payload: { name: n, trigger: t, instruction: ins } };
}

function normalizeSkillItem(raw) {
  if (!raw || typeof raw !== 'object') return null;
  const def = raw.definition && typeof raw.definition === 'object' ? raw.definition : {};
  return {
    skill_id: String(raw.skill_id || ''),
    revision: typeof raw.revision === 'number' ? raw.revision : 1,
    version: typeof raw.version === 'number' ? raw.version : 1,
    state: String(raw.state || 'draft'),
    mine: raw.mine === true,
    tried: raw.tried === true,
    turn: typeof raw.turn === 'number' ? raw.turn : 0,
    progress: typeof raw.progress === 'string' ? raw.progress : '',
    question: typeof raw.question === 'string' ? raw.question : '',
    result: typeof raw.result === 'string' ? raw.result : '',
    definition: {
      name: String(def.name || '未命名技能'),
      trigger: String(def.trigger || ''),
      questions: Array.isArray(def.questions) ? def.questions.map(String) : [],
      output: String(def.output || '计划'),
      exit: String(def.exit || '停止'),
      permissions: Array.isArray(def.permissions) ? def.permissions.map(String) : ['本次回答'],
    },
  };
}

export function createSkillStore({
  fetchImpl = (...args) => globalThis.fetch(...args),
  getRole = () => 0,
  getFamilyRevision = () => '',
  onAuthError = () => {},
  onStateChange = () => {},
} = {}) {
  let epoch = 0, listSeq = 0, actionSeq = 0, matchSeq = 0, suggestSeq = 0;

  const state = {
    role: Number(getRole()),
    epoch: 0,
    loaded: false,
    unavailable: false,
    loading: false,
    skills: [],
    activeHomeSkillId: null,
    pendingMatchChoices: [],
    lastSuggest: null,
    error: '',
    errorCode: '',
    retryable: false,
  };

  const emit = () => { try { onStateChange(state); } catch { /* ignore */ } };
  const currentRole = () => (Number.isInteger(Number(getRole())) ? Number(getRole()) : 0);

  async function postJson(path, payload) {
    const headers = { 'Content-Type': 'application/json', 'X-NHB': '1' };
    const rev = typeof getFamilyRevision === 'function' ? String(getFamilyRevision() || '').trim() : '';
    if (rev) headers['X-NHB-Family'] = rev;
    const res = await fetchImpl(path, {
      method: 'POST',
      headers,
      body: JSON.stringify(payload),
    });
    const body = await res.json().catch(() => ({}));
    const code = String(body?.detail || body?.code || '');
    if (res.status === 401 || (res.status === 409 && (code === 'REFRESH_FAMILY' || code === 'SESSION_CHANGED'))) {
      try {
        onAuthError(res.status, code);
      } catch {
        // ignore
      }
    }
    return { status: res.status, ok: res.ok, body };
  }

  function upsertSkill(raw) {
    const item = normalizeSkillItem(raw);
    if (!item || !item.skill_id) return null;
    const idx = state.skills.findIndex((s) => s.skill_id === item.skill_id);
    if (idx >= 0) state.skills[idx] = item;
    else state.skills = [item, ...state.skills];
    return item;
  }

  function resetForRole(nextRole) {
    epoch += 1;
    listSeq += 1;
    actionSeq += 1;
    matchSeq += 1;
    suggestSeq += 1;
    Object.assign(state, {
      role: Number.isInteger(Number(nextRole)) ? Number(nextRole) : currentRole(),
      epoch,
      loaded: false,
      unavailable: false,
      loading: false,
      skills: [],
      activeHomeSkillId: null,
      pendingMatchChoices: [],
      lastSuggest: null,
      error: '',
      errorCode: '',
      retryable: false,
    });
    emit();
  }

  async function load() {
    const reqEpoch = epoch, reqRole = currentRole(), reqSeq = ++listSeq;
    state.role = reqRole;
    state.loading = true;
    emit();
    try {
      const { status, ok, body } = await postJson('/api/skills/list', { role: reqRole });
      if (reqEpoch !== epoch || reqRole !== currentRole() || reqSeq !== listSeq) {
        return { ok: false, stale: true, discarded: true };
      }
      state.loading = false;
      state.loaded = true;
      if (status === 404) {
        state.unavailable = true;
        state.skills = [];
        state.activeHomeSkillId = null;
        emit();
        return { ok: false, status: 404, unavailable: true, message: '技能教学接口尚未启用。' };
      }
      if (!ok) {
        state.error = body.message || '读取技能列表失败。';
        state.errorCode = body.code || 'LIST_FAILED';
        state.retryable = status === 503;
        emit();
        return { ok: false, status, code: state.errorCode, message: state.error };
      }
      state.unavailable = false;
      state.error = '';
      state.errorCode = '';
      state.retryable = false;
      state.skills = (Array.isArray(body.skills) ? body.skills : []).map(normalizeSkillItem).filter(Boolean);
      if (state.activeHomeSkillId) {
        const cur = state.skills.find((s) => s.skill_id === state.activeHomeSkillId);
        if (!cur || cur.state !== 'active' || (cur.progress !== 'running' && cur.progress !== 'paused')) {
          state.activeHomeSkillId = null;
        }
      }
      if (!state.activeHomeSkillId) {
        const runningHome = state.skills.find((s) => !s.mine && s.state === 'active' && (s.progress === 'running' || s.progress === 'paused'));
        if (runningHome) state.activeHomeSkillId = runningHome.skill_id;
      }
      emit();
      return { ok: true, status, skills: state.skills };
    } catch {
      if (reqEpoch !== epoch || reqRole !== currentRole() || reqSeq !== listSeq) {
        return { ok: false, stale: true, discarded: true };
      }
      state.loading = false;
      state.error = '暂时连不上技能服务，请稍后刷新。';
      state.errorCode = 'NETWORK_ERROR';
      state.retryable = true;
      emit();
      return { ok: false, status: 0, code: 'NETWORK_ERROR', message: state.error };
    }
  }

  async function suggestDraft(text, { confirmed = false } = {}) {
    const clean = typeof text === 'string' ? text.trim() : '';
    if (confirmed !== true) {
      return { ok: false, status: 422, code: 'CONFIRMATION_REQUIRED', message: '请先明确勾选同意将本次教学描述发送给 DeepSeek 生成草稿预览。' };
    }
    if (clean.length < 6 || clean.length > 220) {
      return { ok: false, status: 422, code: 'INVALID_TEXT', message: '教学描述需在 6 至 220 字之间。' };
    }
    if (SKILL_UNSAFE_RE.test(clean)) {
      return { ok: false, status: 422, code: 'UNSAFE_REQUEST', message: '不支持聊天记录、隐私、联系他人或外部操作，请改用手填安全问答。' };
    }
    const reqEpoch = epoch, reqRole = currentRole(), reqSeq = ++suggestSeq;
    try {
      const { status, ok, body } = await postJson('/api/skills/suggest', { role: reqRole, text: clean, confirmed: true });
      if (reqEpoch !== epoch || reqRole !== currentRole() || reqSeq !== suggestSeq) {
        return { ok: false, stale: true, discarded: true };
      }
      if (!ok) {
        return {
          ok: false,
          status,
          code: body.code || (status === 503 ? 'MODEL_UNAVAILABLE' : 'SUGGEST_FAILED'),
          message: body.message || (status === 503 ? '当前未开启模型建议，请使用上方分步手填教学。' : '模型未能生成符合安全边界的草稿，请改用分步手填。'),
        };
      }
      state.lastSuggest = {
        name: String(body.name || ''),
        trigger: String(body.trigger || ''),
        instruction: String(body.instruction || ''),
        definition: body.definition || null,
      };
      emit();
      return { ok: true, status, suggestion: state.lastSuggest };
    } catch {
      if (reqEpoch !== epoch || reqRole !== currentRole() || reqSeq !== suggestSeq) {
        return { ok: false, stale: true, discarded: true };
      }
      return { ok: false, status: 503, code: 'MODEL_UNAVAILABLE', message: '暂时无法连接模型建议服务，请直接使用分步手填教学。' };
    }
  }

  async function saveDraft({ skill_id = '', expected_revision = 0, name, trigger, instruction } = {}, { eventId } = {}) {
    const check = validateSkillDraft({ name, trigger, instruction });
    if (!check.ok) {
      return { ok: false, status: 422, code: 'INVALID_DRAFT', message: check.error };
    }
    const reqEpoch = epoch, reqRole = currentRole(), reqSeq = ++actionSeq;
    const payload = {
      role: reqRole,
      event: eventId || makeGiftEventId('skill-draft'),
      expected_revision: skill_id ? expected_revision : 0,
      name: check.payload.name,
      trigger: check.payload.trigger,
      instruction: check.payload.instruction,
      ...(skill_id ? { skill_id } : {}),
    };
    try {
      const { status, ok, body } = await postJson('/api/skills/draft', payload);
      if (reqEpoch !== epoch || reqRole !== currentRole() || reqSeq < actionSeq) {
        return { ok: false, stale: true, discarded: true };
      }
      if (status === 409) {
        state.error = body.message || '技能版本已更新，已为你刷新列表。';
        await load();
        return { ok: false, status: 409, code: body.code || 'STALE_REVISION', message: state.error };
      }
      if (!ok) {
        return { ok: false, status, code: body.code || 'DRAFT_FAILED', message: body.message || '技能格式不符合要求，请核对 2–4 个问句与结尾类型。' };
      }
      const saved = upsertSkill(body);
      state.error = '';
      emit();
      return { ok: true, status, skill: saved, body };
    } catch {
      if (reqEpoch !== epoch || reqRole !== currentRole()) return { ok: false, stale: true, discarded: true };
      return { ok: false, status: 0, code: 'NETWORK_ERROR', message: '保存技能草稿时网络中断，请稍后重试。' };
    }
  }

  async function runAction(skillId, action, opts = {}, { eventId } = {}) {
    const existing = state.skills.find((s) => s.skill_id === skillId) || opts.skillSnapshot || null;
    if (!skillId || !existing) {
      return { ok: false, status: 422, code: 'NO_SKILL', message: '未找到对应技能，请先刷新列表。' };
    }
    const reqEpoch = epoch, reqRole = currentRole(), reqSeq = ++actionSeq;
    const payload = {
      role: reqRole,
      event: eventId || makeGiftEventId(`skill-${action}`),
      expected_revision: typeof opts.expected_revision === 'number' ? opts.expected_revision : existing.revision,
      skill_id: skillId,
      action,
    };
    if (['start', 'reply', 'skip', 'pause', 'resume', 'stop'].includes(action)) {
      payload.turn = typeof opts.turn === 'number' ? opts.turn : (typeof existing.turn === 'number' ? existing.turn : 0);
    }
    if (action === 'reply') {
      const txt = typeof opts.text === 'string' ? opts.text.trim() : '';
      if (!txt) return { ok: false, status: 422, code: 'EMPTY_REPLY', message: '请输入回答，或点击跳过/停止。' };
      payload.text = txt.slice(0, 180);
    }
    if (action === 'publish') {
      if (opts.confirmed !== true || !Number.isInteger(Number(opts.target_role))) {
        return { ok: false, status: 422, code: 'CONFIRMATION_REQUIRED', message: '请选择目标家人并勾选确认发布。' };
      }
      payload.target_role = Number(opts.target_role);
      payload.confirmed = true;
    }
    if (action === 'rollback') {
      const ver = Number(opts.version);
      if (!Number.isInteger(ver) || ver < 1 || ver >= existing.version) {
        return { ok: false, status: 422, code: 'INVALID_VERSION', message: '请选择有效的历史版本号。' };
      }
      payload.version = ver;
    }

    try {
      const { status, ok, body } = await postJson('/api/skills/action', payload);
      if (reqEpoch !== epoch || reqRole !== currentRole() || reqSeq < actionSeq) {
        return { ok: false, stale: true, discarded: true };
      }
      if (status === 403) {
        state.skills = state.skills.filter((s) => s.skill_id !== skillId);
        if (state.activeHomeSkillId === skillId) state.activeHomeSkillId = null;
        state.error = body.message || '当前无权执行该技能操作。';
        emit();
        return { ok: false, status: 403, denied: true, code: body.code || 'FORBIDDEN', message: state.error };
      }
      if (status === 409) {
        state.error = body.message || '技能状态或步数已变化，已为你刷新。';
        await load();
        return { ok: false, status: 409, code: body.code || 'STALE_REVISION', message: state.error };
      }
      if (!ok) {
        state.error = body.message || '操作未能完成，请检查后重试。';
        emit();
        return { ok: false, status, code: body.code || 'ACTION_FAILED', message: state.error };
      }
      state.error = '';
      if (!body.definition) {
        // Receiver declined or revoked: item no longer visible to receiver
        state.skills = state.skills.filter((s) => s.skill_id !== skillId);
        if (state.activeHomeSkillId === skillId) state.activeHomeSkillId = null;
        emit();
        return { ok: true, status, skill: body, removed: true, body };
      }
      const updated = upsertSkill(body);
      if (!updated.mine && updated.state === 'active') {
        if (updated.progress === 'running' || updated.progress === 'paused') {
          state.activeHomeSkillId = updated.skill_id;
        } else if (state.activeHomeSkillId === updated.skill_id) {
          state.activeHomeSkillId = null;
        }
      } else if (state.activeHomeSkillId === skillId) {
        state.activeHomeSkillId = null;
      }
      emit();
      return { ok: true, status, skill: updated, body };
    } catch {
      if (reqEpoch !== epoch || reqRole !== currentRole()) return { ok: false, stale: true, discarded: true };
      state.error = '技能操作时网络中断，请稍后重试或退出。';
      emit();
      return { ok: false, status: 0, code: 'NETWORK_ERROR', message: state.error };
    }
  }

  async function matchText(text) {
    const clean = typeof text === 'string' ? text.trim() : '';
    if (!clean) return { ok: true, exit: false, skills: [] };
    if (isSkillStopText(clean)) return { ok: true, exit: true, skills: [] };
    const reqEpoch = epoch, reqRole = currentRole(), reqSeq = ++matchSeq;
    try {
      const { status, ok, body } = await postJson('/api/skills/match', { role: reqRole, text: clean.slice(0, 100) });
      if (reqEpoch !== epoch || reqRole !== currentRole() || reqSeq !== matchSeq) {
        return { ok: false, stale: true, discarded: true, exit: false, skills: [] };
      }
      if (!ok || status === 404) {
        return { ok: false, status, exit: false, skills: [] };
      }
      const matched = (Array.isArray(body.skills) ? body.skills : []).map(normalizeSkillItem).filter(Boolean);
      for (const m of matched) upsertSkill(m);
      return { ok: true, status, exit: body.exit === true, skills: matched };
    } catch {
      return { ok: false, status: 0, exit: false, skills: [] };
    }
  }

  function getActiveHomeSkill() {
    if (state.activeHomeSkillId) {
      const s = state.skills.find((x) => x.skill_id === state.activeHomeSkillId);
      if (s && !s.mine && s.state === 'active' && (s.progress === 'running' || s.progress === 'paused')) return s;
    }
    return state.skills.find((x) => !x.mine && x.state === 'active' && (x.progress === 'running' || x.progress === 'paused')) || null;
  }

  function hasAcceptedSkills() {
    return state.skills.some((x) => !x.mine && x.state === 'active');
  }

  return {
    state,
    getState: () => state,
    resetForRole,
    load,
    suggestDraft,
    saveDraft,
    runAction,
    matchText,
    getActiveHomeSkill,
    hasAcceptedSkills,
  };
}

export function createSkillSectionRenderer({
  skillStore,
  getRole = () => 0,
  getMembers = () => ['小满', '王奶奶', '爸爸'],
  modal = () => {},
  confirmAction = (_t, _b, onOk) => onOk?.(),
  closeSheet = () => {},
  toast = () => {},
  onStartHomeSkill = () => {},
} = {}) {
  const normalizedMembers = () =>
    (getMembers?.() || []).map((m, i) =>
      typeof m === 'string' ? { role: i, name: m } : { role: Number(m.role ?? i), name: String(m.name || `成员${i}`) },
    );
  const otherMembers = () => normalizedMembers().filter((m) => m.role !== Number(getRole()));

  function openSkillWizardModal(existingSkill = null) {
    const isRevise = Boolean(existingSkill);
    const wrap = giftEl('div', '', 'fam-form gift-modal-form');
    if (isRevise) {
      wrap.append(
        giftEl('div', '注意：修订技能会立即停用旧授权并清空所有答题进度，修订后需要重新试跑通过并重新发布。', 'gift-alert warn'),
      );
    } else {
      wrap.append(
        giftEl('p', '用 2–4 个简短问题和 1 个本地模板结尾（故事/计划/总结/清单）教团团新本领。仅组合安全问答，回答仅当前使用者可见，随时说「停止」或「晚安」即可退出。', 'hint'),
      );
    }

    const nameIn = Object.assign(giftEl('input', '', 'fam-input'), {
      id: 'skill-wizard-name',
      maxLength: 32,
      placeholder: '技能名称（例如：周末选择器）',
      value: existingSkill?.definition?.name || '',
    });
    const triggerIn = Object.assign(giftEl('input', '', 'fam-input'), {
      id: 'skill-wizard-trigger',
      maxLength: 40,
      placeholder: '触发短语（例如：周末去哪）',
      value: existingSkill?.definition?.trigger || '',
    });

    const existingQs = existingSkill?.definition?.questions || ['', ''];
    const qInputs = [0, 1, 2, 3].map((idx) =>
      Object.assign(giftEl('input', '', 'fam-input'), {
        id: `skill-wizard-q${idx + 1}`,
        maxLength: 40,
        placeholder: idx < 2 ? `问题 ${idx + 1}（必填，例如：${idx === 0 ? '想去哪' : '想和谁去'}）` : `问题 ${idx + 1}（选填）`,
        value: (existingQs[idx] || '').replace(/[？?]$/, ''),
      }),
    );

    const outSel = Object.assign(document.createElement('select'), { id: 'skill-wizard-output', className: 'fam-input' });
    for (const o of SKILL_OUTPUT_OPTIONS) {
      outSel.append(Object.assign(document.createElement('option'), { value: o, textContent: `最后生成${o}` }));
    }
    outSel.value = existingSkill?.definition?.output || '计划';

    const instrIn = Object.assign(document.createElement('textarea'), {
      id: 'skill-wizard-instruction',
      maxLength: 220,
      placeholder: '先问想去哪，再问想和谁去，最后生成计划',
    });
    const syncComposed = () => {
      const composed = composeSkillInstruction(qInputs.map((i) => i.value), outSel.value);
      if (composed.ok) instrIn.value = composed.instruction;
    };
    if (existingSkill) syncComposed();
    for (const qi of qInputs) qi.oninput = syncComposed;
    outSel.onchange = syncComposed;

    // Optional DeepSeek model suggestion (strict opt-in disclosure!)
    const suggestBox = Object.assign(document.createElement('details'), { className: 'diag-box', id: 'skill-suggest-panel' });
    suggestBox.append(giftEl('summary', '可选：让 DeepSeek 帮我整理成规范步骤草稿'));
    const suggestText = Object.assign(document.createElement('textarea'), {
      id: 'skill-suggest-input',
      maxLength: 220,
      placeholder: '用自然语言描述你想教团团做什么（6–220 字，请勿包含隐私或他人聊天记录）…',
    });
    const suggestConsentLbl = giftEl('label', '', 'fam-check');
    const suggestConsentCb = Object.assign(document.createElement('input'), { type: 'checkbox', id: 'skill-suggest-confirmed' });
    suggestConsentLbl.append(suggestConsentCb, giftEl('span', '我明确同意仅将这段教学描述发送给 DeepSeek 生成草稿预览（不含会话答案或家人资料）'));
    const suggestMsg = Object.assign(giftEl('p', '', 'hint'), { id: 'skill-suggest-msg', hidden: true });
    const suggestBtn = giftMakeBtn('生成草稿建议', async () => {
      suggestMsg.hidden = true;
      suggestBtn.disabled = true;
      const res = await skillStore.suggestDraft(suggestText.value, { confirmed: suggestConsentCb.checked });
      suggestBtn.disabled = false;
      if (!res.ok) {
        suggestMsg.textContent = res.message || '模型建议暂不可用，请直接使用下方分步手填。';
        suggestMsg.hidden = false;
        return;
      }
      const s = res.suggestion;
      nameIn.value = s.name;
      triggerIn.value = s.trigger;
      instrIn.value = s.instruction;
      const qs = s.definition?.questions || [];
      qInputs.forEach((qi, i) => { qi.value = (qs[i] || '').replace(/[？?]$/, ''); });
      if (s.definition?.output && SKILL_OUTPUT_OPTIONS.includes(s.definition.output)) {
        outSel.value = s.definition.output;
      }
      suggestMsg.textContent = '已填入预览草稿，请核对或修改后再保存。';
      suggestMsg.hidden = false;
    }, 'secondary', 'skill-suggest-btn');
    suggestBox.append(suggestText, suggestConsentLbl, suggestBtn, suggestMsg);

    const errP = Object.assign(giftEl('p', '', 'gift-inline-err'), { id: 'skill-wizard-err', hidden: true });
    let draftEventId = makeGiftEventId('skill-draft');
    const markDirty = () => { draftEventId = makeGiftEventId('skill-draft'); errP.hidden = true; };
    nameIn.oninput = markDirty;
    triggerIn.oninput = markDirty;
    instrIn.oninput = markDirty;

    const saveBtn = giftMakeBtn(isRevise ? '确认修订并生成新草稿' : '保存技能草稿', async () => {
      errP.hidden = true;
      if (!instrIn.value.trim()) syncComposed();
      const latestExisting = existingSkill
        ? skillStore.state.skills.find((x) => x.skill_id === existingSkill.skill_id) || existingSkill
        : null;
      saveBtn.disabled = true;
      const res = await skillStore.saveDraft(
        {
          skill_id: latestExisting?.skill_id || '',
          expected_revision: latestExisting?.revision || 0,
          name: nameIn.value,
          trigger: triggerIn.value,
          instruction: instrIn.value,
        },
        { eventId: draftEventId },
      );
      saveBtn.disabled = false;
      if (!res.ok) {
        if (res.status === 409) draftEventId = makeGiftEventId('skill-draft');
        errP.textContent = res.message || '保存失败，请检查分步格式。';
        errP.hidden = false;
        return;
      }
      closeSheet();
      toast(isRevise ? '已修订为新草稿，请重新试跑后发布' : '已保存技能草稿，请先完成一次试跑');
    }, 'primary', 'skill-wizard-submit');

    wrap.append(
      suggestBox,
      giftEl('label', '技能名称（1–32 字）', 'fam-label'), nameIn,
      giftEl('label', '触发短语（2–40 字）', 'fam-label'), triggerIn,
      giftEl('label', '分步问题（填写 2–4 问）', 'fam-label'), ...qInputs,
      giftEl('label', '最后生成模板类型', 'fam-label'), outSel,
      giftEl('label', '规范步骤指令预览（可直接核对微调）', 'fam-label'), instrIn,
      errP,
      saveBtn,
    );
    modal(isRevise ? `修订技能 · ${existingSkill.definition.name}` : '教团团新技能（分步向导）', [wrap]);
  }

  function openPublishSkillModal(skill) {
    const others = otherMembers();
    const wrap = giftEl('div', '', 'fam-form gift-modal-form');
    if (!others.length) {
      wrap.append(giftEl('p', '当前家庭里还没有其他成员。请先去「家庭」页邀请家人加入，再发布技能。', 'hint'));
      modal('发布技能给家人', [wrap]);
      return;
    }
    wrap.append(
      giftEl('p', `将「${skill.definition.name}」发送给指定家人，对方接受后才会生效；你无法查看对方的回答内容，双方均可随时撤回。`, 'hint'),
    );
    let targetRole = others[0]?.role ?? 0;
    const sel = Object.assign(document.createElement('select'), { id: 'skill-publish-target', className: 'fam-input' });
    for (const m of others) sel.append(Object.assign(document.createElement('option'), { value: String(m.role), textContent: m.name }));
    sel.onchange = () => { targetRole = Number(sel.value); };
    const confLbl = giftEl('label', '', 'fam-check');
    const confCb = Object.assign(document.createElement('input'), { type: 'checkbox', id: 'skill-publish-confirmed' });
    confLbl.append(confCb, giftEl('span', '我已试跑验证步骤无误，确认发布给所选家人（对方需手动接受）'));
    const errP = Object.assign(giftEl('p', '', 'gift-inline-err'), { hidden: true });
    const pubBtn = giftMakeBtn('确认发布', async () => {
      errP.hidden = true;
      pubBtn.disabled = true;
      const res = await skillStore.runAction(skill.skill_id, 'publish', { target_role: targetRole, confirmed: true });
      pubBtn.disabled = false;
      if (!res.ok) { errP.textContent = res.message || '发布失败'; errP.hidden = false; return; }
      closeSheet();
      toast('技能已发出，待对方接受后生效');
    }, 'primary', 'skill-publish-submit');
    pubBtn.disabled = true;
    confCb.onchange = () => { pubBtn.disabled = !confCb.checked; };
    wrap.append(giftEl('label', '选择使用者', 'fam-label'), sel, confLbl, errP, pubBtn);
    modal('发布技能给家人', [wrap]);
  }

  function openRollbackSkillModal(skill) {
    const wrap = giftEl('div', '', 'fam-form gift-modal-form');
    wrap.append(
      giftEl('div', '回退到历史版本会生成一个新的草稿版本，立即停用旧授权并清空进度，需要重新试跑和发布。', 'gift-alert warn'),
    );
    let targetVer = Math.max(1, skill.version - 1);
    const sel = Object.assign(document.createElement('select'), { id: 'skill-rollback-version', className: 'fam-input' });
    for (let v = skill.version - 1; v >= 1; v -= 1) {
      sel.append(Object.assign(document.createElement('option'), { value: String(v), textContent: `回退到 v${v}` }));
    }
    sel.onchange = () => { targetVer = Number(sel.value); };
    const errP = Object.assign(giftEl('p', '', 'gift-inline-err'), { hidden: true });
    const goBtn = giftMakeBtn('确认回退并生成草稿', async () => {
      goBtn.disabled = true;
      const res = await skillStore.runAction(skill.skill_id, 'rollback', { version: targetVer });
      goBtn.disabled = false;
      if (!res.ok) { errP.textContent = res.message || '回退失败'; errP.hidden = false; return; }
      closeSheet();
      toast(`已基于 v${targetVer} 生成新草稿，请重新试跑`);
    }, 'primary', 'skill-rollback-submit');
    wrap.append(giftEl('label', '选择要回退的历史版本', 'fam-label'), sel, errP, goBtn);
    modal('回退技能版本', [wrap]);
  }

  function renderSkillSessionBox(skill, container) {
    if (!skill.progress && !skill.question && !skill.result) return;
    const box = giftEl('div', '', 'fam-subbox skill-runner-box');
    box.dataset.skillRunner = skill.skill_id;
    box.append(
      giftEl('strong', `${skill.mine ? '作者试跑' : '我的练习'} · ${SKILL_PROGRESS_LABELS[skill.progress] || skill.progress}（第 ${skill.turn} 步）`),
    );
    if (skill.progress === 'running' && skill.question) {
      box.append(giftEl('p', `团团问：${skill.question}`, 'skill-question-text'));
      const ansIn = Object.assign(giftEl('input', '', 'fam-input skill-reply-input'), {
        placeholder: '输入回答（仅自己可见，说「停止」或「晚安」立即退出）…',
        maxLength: 180,
      });
      const rRow = giftEl('div', '', 'fam-row');
      rRow.append(
        giftMakeBtn('提交回答', async () => {
          const val = ansIn.value.trim();
          if (!val) { toast('请先输入回答，或点跳过/停止'); return; }
          const res = await skillStore.runAction(skill.skill_id, 'reply', { text: val });
          if (!res.ok) toast(res.message || '提交回答失败');
        }, 'primary skill-act-reply'),
        giftMakeBtn('跳过', () => skillStore.runAction(skill.skill_id, 'skip'), 'option skill-act-skip'),
        giftMakeBtn('暂停', () => skillStore.runAction(skill.skill_id, 'pause'), 'option skill-act-pause'),
        giftMakeBtn('退出', () => skillStore.runAction(skill.skill_id, 'stop'), 'warn skill-act-stop'),
      );
      box.append(ansIn, rRow);
    } else if (skill.progress === 'paused') {
      box.append(giftEl('p', '当前技能已暂停，你可以随时继续或退出。', 'hint'));
      const pRow = giftEl('div', '', 'fam-row');
      pRow.append(
        giftMakeBtn('继续问答', () => skillStore.runAction(skill.skill_id, 'resume'), 'primary skill-act-resume'),
        giftMakeBtn('退出', () => skillStore.runAction(skill.skill_id, 'stop'), 'warn skill-act-stop'),
      );
      box.append(pRow);
    } else if (skill.progress === 'done' && skill.result) {
      box.append(
        giftEl('small', '生成结果（本地模板，仅当前使用者可见，不会写入普通聊天记录）：', 'fam-label'),
        giftEl('p', skill.result, 'skill-result-text'),
      );
    } else if (skill.progress === 'stopped') {
      box.append(giftEl('p', '本次技能会话已退出，已清空临时答案。', 'hint'));
    }
    container.append(box);
  }

  function renderSkillsCard(page) {
    if (!page || !skillStore) return null;
    const st = skillStore.state;
    const card = Object.assign(giftEl('div', '', 'fam-card skill-workbench-card'), { id: 'skills-workbench-card' });

    const head = giftEl('div', '', 'gift-wb-head');
    const tCol = giftEl('div', '', 'gift-wb-title-col');
    tCol.append(
      giftEl('strong', '分几步教会团团', 'fam-title'),
      giftEl('small', '写 2–4 个问题，试用后再邀请家人。对方接受才生效，你看不到对方的回答。'),
    );
    head.append(tCol, giftMakeBtn('新建多步技能', () => openSkillWizardModal(null), 'primary', 'open-skill-wizard-btn'));
    card.append(head);

    if (st.unavailable) {
      card.append(giftEl('p', '当前服务暂未开启多步技能接口，待升级后可使用。', 'hint'));
      page.append(card);
      return card;
    }

    if (st.error) {
      const errEl = giftEl('div', st.error, 'gift-alert warn');
      errEl.setAttribute('role', 'alert');
      card.append(errEl);
    }

    if (!st.skills.length) {
      const empty = giftEl('div', '', 'fam-subbox');
      empty.id = 'skills-empty';
      empty.append(
        giftEl('p', '试试看，做个周末选择器或睡前故事向导。', 'hint'),
        giftMakeBtn('刷新技能列表', () => skillStore.load(), 'option', 'skills-refresh-btn'),
      );
      card.append(empty);
      page.append(card);
      return card;
    }

    const list = Object.assign(giftEl('div', '', 'wish-list'), { id: 'skills-list' });
    for (const s of st.skills) {
      const item = giftEl('div', '', 'wish-card skill-item-card');
      item.dataset.skillId = s.skill_id;
      const iHead = giftEl('div', '', 'wish-item-head');
      iHead.append(
        giftEl('strong', s.definition.name, 'wish-item-title'),
        giftEl('span', `v${s.version} · r${s.revision}`, 'badge muted'),
        giftEl('span', SKILL_STATE_LABELS[s.state] || s.state, s.state === 'active' ? 'badge' : 'badge warm'),
        giftEl('span', s.mine ? '我教的' : '家人教给我', 'badge muted'),
      );
      if (s.mine) {
        iHead.append(giftEl('span', s.tried ? '已试跑通过' : '待试跑', s.tried ? 'badge' : 'badge muted'));
      }
      item.append(iHead);

      const meta = giftEl('div', '', 'wish-meta');
      meta.append(
        giftEl('span', `触发词：「${s.definition.trigger}」 · 结尾：${s.definition.output} · 退出词：${s.definition.exit}`),
        giftEl('span', `步骤：${s.definition.questions.join(' → ')}`),
        giftEl('span', `权限边界：仅限${s.definition.permissions.join('、')}（作者不可见他人答案）`),
      );
      item.append(meta);

      renderSkillSessionBox(s, item);

      const acts = giftEl('div', '', 'fam-row');
      if (s.mine) {
        if (s.state === 'draft' && s.progress !== 'running' && s.progress !== 'paused') {
          acts.append(
            giftMakeBtn(s.tried ? '再次试跑' : '开始试跑', async () => {
              const res = await skillStore.runAction(s.skill_id, 'start');
              if (!res.ok) toast(res.message || '启动试跑失败');
            }, 'secondary skill-act-start'),
          );
        }
        if (s.state === 'draft') {
          const pubBtn = giftMakeBtn('发布给家人', () => openPublishSkillModal(s), 'primary skill-act-publish');
          pubBtn.disabled = !s.tried;
          if (!s.tried) pubBtn.title = '请先完成至少一次含有效回答的试跑';
          acts.append(pubBtn);
        }
        acts.append(
          giftMakeBtn('修订', () => openSkillWizardModal(s), 'option skill-act-revise'),
        );
        if (s.version > 1) {
          acts.append(
            giftMakeBtn('回退版本', () => openRollbackSkillModal(s), 'option skill-act-rollback'),
          );
        }
        if (s.state !== 'revoked') {
          acts.append(
            giftMakeBtn('撤回技能', () => confirmAction('撤回这个技能？', '撤回后会立即停用并清除所有答题进度。', async () => {
              const res = await skillStore.runAction(s.skill_id, 'revoke');
              closeSheet();
              toast(res.ok ? '已撤回该技能' : res.message || '撤回失败');
            }), 'warn skill-act-revoke'),
          );
        }
      } else {
        if (s.state === 'offered') {
          acts.append(
            giftMakeBtn('接受技能', async () => {
              const res = await skillStore.runAction(s.skill_id, 'accept');
              toast(res.ok ? '已接受，在小屋说出触发词即可启动' : res.message || '接受失败');
            }, 'primary skill-act-accept'),
            giftMakeBtn('婉拒', async () => {
              const res = await skillStore.runAction(s.skill_id, 'decline');
              toast(res.ok ? '已婉拒该技能' : res.message || '婉拒失败');
            }, 'warn skill-act-decline'),
          );
        } else if (s.state === 'active') {
          if (s.progress !== 'running' && s.progress !== 'paused') {
            acts.append(
              giftMakeBtn('开始使用', async () => {
                const res = await skillStore.runAction(s.skill_id, 'start');
                if (res.ok) onStartHomeSkill(res.skill);
                else toast(res.message || '启动失败');
              }, 'primary skill-act-start'),
            );
          }
          acts.append(
            giftMakeBtn('撤回停用', () => confirmAction('停用并撤回这个技能？', '撤回后立即停止使用并清空你的答题记录。', async () => {
              const res = await skillStore.runAction(s.skill_id, 'revoke');
              closeSheet();
              toast(res.ok ? '已撤回该技能' : res.message || '撤回失败');
            }), 'warn skill-act-revoke'),
          );
        }
      }
      if (acts.childNodes.length) item.append(acts);
      list.append(item);
    }
    card.append(list);
    page.append(card);
    return card;
  }

  function renderHomeSkillBar(bannerContainer, { onSay = () => {} } = {}) {
    if (!bannerContainer || !skillStore) return false;
    const active = skillStore.getActiveHomeSkill();
    if (!active) return false;
    const bar = Object.assign(giftEl('div', '', 'fam-pill-banner skill-home-bar'), { id: 'home-skill-bar' });
    bar.append(
      giftEl('span', `技能：${active.definition.name}（${SKILL_PROGRESS_LABELS[active.progress] || active.progress}）`, 'gift-home-pill-text'),
    );
    if (active.progress === 'running') {
      bar.append(
        giftMakeBtn('跳过', async () => {
          const res = await skillStore.runAction(active.skill_id, 'skip');
          if (res.ok && res.skill) onSay(res.skill.result || res.skill.question || '已跳过这一步');
        }, 'link skill-home-skip'),
        giftMakeBtn('暂停', async () => {
          const res = await skillStore.runAction(active.skill_id, 'pause');
          if (res.ok) onSay(`已暂停「${active.definition.name}」，随时点继续或照常聊天。`);
        }, 'link skill-home-pause'),
      );
    } else if (active.progress === 'paused') {
      bar.append(
        giftMakeBtn('继续', async () => {
          const res = await skillStore.runAction(active.skill_id, 'resume');
          if (res.ok && res.skill?.question) onSay(res.skill.question);
        }, 'link skill-home-resume'),
      );
    }
    bar.append(
      giftMakeBtn('退出', async () => {
        const res = await skillStore.runAction(active.skill_id, 'stop');
        if (res.ok) onSay(`已退出「${active.definition.name}」，随时可以照常聊天。`);
      }, 'gift-home-dismiss skill-home-stop'),
    );
    bannerContainer.append(bar);
    return true;
  }

  return {
    renderSkillsCard,
    renderHomeSkillBar,
    openSkillWizardModal,
    openPublishSkillModal,
    openRollbackSkillModal,
  };
}

// ---------------- Formal Family Accounts, Invites & WeChat Link v1 ----------------

export const AUTH_USERNAME_RE = /^[a-z0-9][a-z0-9_.-]{2,39}$/;
export const AUTH_LABEL_RE = /^[\p{L}\p{N}_\-· ]{1,24}$/u;
export const WECHAT_PROOF_RE = /^\d{8}$/;
export const ACCOUNT_FAMILY_LIMIT = 12;

const AUTH_ERROR_MESSAGES = Object.freeze({
  ORIGIN_REQUIRED: '请通过受信任的 HTTPS 地址访问正式家庭账号服务。',
  LOGIN_REQUIRED: '登录已过期或尚未登录，请重新登录。',
  INVALID_LOGIN: '用户名或密码不正确，请再核对一下。',
  USERNAME_UNAVAILABLE: '这个用户名已被占用，请换一个试试。',
  INVALID_USERNAME: '用户名需为 3–40 位英文字母、数字、点、下划线或短横，且以字母或数字开头。',
  INVALID_NAME: '名称需为 1–24 个字，可使用中文、字母、数字、空格、短横、下划线或圆点。',
  INVALID_FIELD: '请检查填写内容是否完整且符合长度要求。',
  INVALID_INPUT: '提交格式不正确，请检查后再试。',
  TRY_LATER: '操作有点频繁，请稍等几分钟再试。',
  JOIN_REQUIRED: '请先创建家庭或通过邀请码加入家庭。',
  ADMIN_REQUIRED: '只有家庭管理员可以执行此操作。',
  CANNOT_CHANGE_OWNER: '管理员不能直接退出或被移除，请先转让管理权。',
  ALREADY_JOINED: '这个账号已经加入了一个家庭，暂不支持同时加入多个家庭。',
  FAMILY_FULL: '这个家庭已达到 12 人上限，暂时无法加入。',
  DISPLAY_IN_USE: '家庭里已有同名成员，请先联系管理员核对昵称。',
  INVITE_UNAVAILABLE: '这个邀请码无效、已使用、已撤销或已过期。',
  INVITE_LIMIT: '当前有效邀请码已达上限或家庭已满员，请先撤销旧邀请。',
  CONFIRM_REQUIRED: '请先勾选确认再提交操作。',
  INVALID_MEMBER: '所选成员无效，请刷新名单后重试。',
  WRONG_MEMBER: '当前身份不匹配，已阻止跨成员操作，请刷新页面。',
  REFRESH_FAMILY: '家庭成员名单或版本已变化，正在刷新最新状态，请重新选择对象。',
  SESSION_CHANGED: '登录状态或家庭成员已变化，正在重新核对身份。',
  TOO_LARGE: '请求内容过大，请精简后再试。',
  UNKNOWN_ACTION: '不支持的账号操作。',
  ALREADY_LINKED: '该账号或微信已经完成绑定，如需更换请先解除绑定。',
  PAIR_UNAVAILABLE: '绑定请求已过期、已取消或错误次数过多，请重新发起绑定。',
  PROOF_INVALID: '复核码不正确，请核对微信收到的 8 位数字（保留前导零）。',
  WECHAT_LINKS_DISABLED: '当前服务尚未开启微信绑定功能，请勿重复发起。',
});

export function mapAuthError(status, detail = '', fallback = '') {
  const code = String(detail || '').trim();
  if (code && AUTH_ERROR_MESSAGES[code]) return AUTH_ERROR_MESSAGES[code];
  if (status === 401) return AUTH_ERROR_MESSAGES.LOGIN_REQUIRED;
  if (status === 403) return '当前无权执行此操作，请确认登录与家庭身份。';
  if (status === 409) return '状态已变化，请刷新后再试。';
  if (status === 422) return '输入内容不符合要求，请核对后再提交。';
  if (status === 429) return AUTH_ERROR_MESSAGES.TRY_LATER;
  if (status === 503) return '服务暂时不可用，请稍后再试。';
  return fallback || '未能连接服务，请检查网络后再试。';
}

function isPrintableNonBlank(value, minLen, maxLen) {
  if (typeof value !== 'string') return false;
  if (value.length < minLen || value.length > maxLen) return false;
  if (!value.trim()) return false;
  for (let i = 0; i < value.length; i += 1) {
    const code = value.charCodeAt(i);
    if (code < 0x20 || code === 0x7f) return false;
  }
  return true;
}

export function validateUsername(raw) {
  const username = typeof raw === 'string' ? raw.trim().toLowerCase() : '';
  if (!isPrintableNonBlank(username, 3, 40) || !AUTH_USERNAME_RE.test(username)) {
    return { ok: false, value: '', error: AUTH_ERROR_MESSAGES.INVALID_USERNAME };
  }
  return { ok: true, value: username, error: '' };
}

export function validateDisplayLabel(raw, noun = '昵称') {
  if (typeof raw !== 'string') {
    return { ok: false, value: '', error: `请输入 ${noun}（1–24 字）。` };
  }
  const normalized = raw.trim().normalize('NFC');
  if (!isPrintableNonBlank(normalized, 1, 24) || !AUTH_LABEL_RE.test(normalized)) {
    return { ok: false, value: '', error: `${noun}需为 1–24 字，可使用中文、字母、数字、空格、短横、下划线或圆点。` };
  }
  return { ok: true, value: normalized, error: '' };
}

export function validatePassword(raw, noun = '密码') {
  if (!isPrintableNonBlank(raw, 6, 128)) {
    return { ok: false, value: '', error: `${noun}长度需为 6–128 位，且不能为空白或控制字符。` };
  }
  return { ok: true, value: raw, error: '' };
}

export function validateRegisterDraft({ username, display, password, confirmPassword } = {}) {
  const u = validateUsername(username);
  if (!u.ok) return u;
  const d = validateDisplayLabel(display, '昵称');
  if (!d.ok) return d;
  const p = validatePassword(password, '密码');
  if (!p.ok) return p;
  if (confirmPassword !== undefined && password !== confirmPassword) {
    return { ok: false, payload: null, error: '两次输入的密码不一致，请重新核对。' };
  }
  return { ok: true, payload: { username: u.value, display: d.value, password: p.value }, error: '' };
}

export function validateLoginDraft({ username, password } = {}) {
  const u = validateUsername(username);
  if (!u.ok) return u;
  const p = validatePassword(password, '密码');
  if (!p.ok) return p;
  return { ok: true, payload: { username: u.value, password: p.value }, error: '' };
}

export function validatePasswordChangeDraft({ password, newPassword, confirmPassword } = {}) {
  const oldP = validatePassword(password, '当前密码');
  if (!oldP.ok) return oldP;
  const newP = validatePassword(newPassword, '新密码');
  if (!newP.ok) return newP;
  if (newPassword === password) {
    return { ok: false, payload: null, error: '新密码不能与当前密码相同。' };
  }
  if (confirmPassword !== undefined && newPassword !== confirmPassword) {
    return { ok: false, payload: null, error: '两次输入的新密码不一致。' };
  }
  return { ok: true, payload: { password: oldP.value, new_password: newP.value }, error: '' };
}

export function validateFamilyName(raw) {
  return validateDisplayLabel(raw, '家庭名称');
}

export function validateInviteCode(raw) {
  const code = typeof raw === 'string' ? raw.trim() : '';
  if (!isPrintableNonBlank(code, 40, 64)) {
    return { ok: false, value: '', error: '请粘贴完整的邀请码（40–64 位字符）。' };
  }
  return { ok: true, value: code, error: '' };
}

export function validateWechatProof(raw) {
  const proof = typeof raw === 'string' ? raw.trim() : '';
  if (!WECHAT_PROOF_RE.test(proof)) {
    return { ok: false, value: '', error: '请输入微信收到的 8 位数字复核码（保留前导零）。' };
  }
  return { ok: true, value: proof, error: '' };
}

export function formatUnixSeconds(ts) {
  const n = Number(ts);
  if (!Number.isFinite(n) || n <= 0) return '';
  try {
    return new Date(n * 1000).toLocaleString('zh-CN', {
      year: 'numeric',
      month: 'numeric',
      day: 'numeric',
      hour: '2-digit',
      minute: '2-digit',
    });
  } catch {
    return '';
  }
}

export function createAccountStore({
  fetchImpl = (...args) => globalThis.fetch(...args),
  forceAccountMode = false,
  onStateChange = () => {},
} = {}) {
  const state = {
    mode: forceAccountMode ? 'account' : 'unknown', // 'unknown' | 'demo' | 'account'
    lockedAccount: Boolean(forceAccountMode),
    loading: false,
    authenticated: false,
    username: '',
    display: '',
    family: null,
    invites: [],
    error: '',
    errorCode: '',
    lastCreatedInvite: null, // In-memory single-use display ONLY, never persisted
    invitePreview: null, // { name, expires, codeHash? } without roster
  };

  let authSeq = 0;

  function emit() {
    try {
      onStateChange({ ...state });
    } catch {
      // ignore listener errors
    }
  }

  function applySessionView(body) {
    const isAuth = body?.authenticated === true;
    state.mode = 'account';
    state.lockedAccount = true;
    state.authenticated = isAuth;
    if (!isAuth) {
      state.username = '';
      state.display = '';
      state.family = null;
      state.invites = [];
      state.lastCreatedInvite = null;
      state.invitePreview = null;
      return;
    }
    state.username = typeof body.username === 'string' ? body.username : '';
    state.display = typeof body.display === 'string' ? body.display : '';
    if (body.family && typeof body.family === 'object') {
      const members = Array.isArray(body.family.members)
        ? body.family.members.map((m) => ({
            id: Number(m.id),
            role: Number(m.role),
            name: String(m.name || ''),
            admin: m.admin === true,
          }))
        : [];
      state.family = {
        name: String(body.family.name || ''),
        is_admin: body.family.is_admin === true,
        revision: String(body.family.revision || ''),
        role: Number(body.family.role),
        members,
      };
      state.invites = state.family.is_admin && Array.isArray(body.invites)
        ? body.invites.map((inv) => ({
            id: String(inv.id || ''),
            expires: Number(inv.expires || 0),
          }))
        : [];
      state.invitePreview = null;
    } else {
      state.family = null;
      state.invites = [];
      state.lastCreatedInvite = null;
    }
  }

  function clearEphemeralInvite() {
    state.lastCreatedInvite = null;
    emit();
  }

  function clearInvitePreview() {
    state.invitePreview = null;
    emit();
  }

  function forceLoggedOut(message = '') {
    authSeq += 1;
    state.mode = 'account';
    state.lockedAccount = true;
    state.authenticated = false;
    state.username = '';
    state.display = '';
    state.family = null;
    state.invites = [];
    state.lastCreatedInvite = null;
    state.invitePreview = null;
    state.loading = false;
    state.error = message || AUTH_ERROR_MESSAGES.LOGIN_REQUIRED;
    state.errorCode = 'LOGIN_REQUIRED';
    emit();
  }

  async function postAuth(action, payload = {}, { includeRevision = false } = {}) {
    const headers = { 'Content-Type': 'application/json', 'X-NHB': '1' };
    if (includeRevision && state.family?.revision) {
      headers['X-NHB-Family'] = state.family.revision;
    }
    const res = await fetchImpl(`/api/auth/${action}`, {
      method: 'POST',
      headers,
      body: JSON.stringify(payload),
      credentials: 'same-origin',
    });
    const body = await res.json().catch(() => ({}));
    const code = String(body?.detail || body?.code || '');
    return { status: res.status, ok: res.ok, body, code };
  }

  async function checkSession() {
    const seq = ++authSeq;
    state.loading = true;
    state.error = '';
    state.errorCode = '';
    emit();
    try {
      const { status, ok, body, code } = await postAuth('me', {});
      if (seq !== authSeq) return { ok: false, stale: true, mode: state.mode };
      state.loading = false;
      if (status === 404 && !state.lockedAccount && code !== 'UNKNOWN_ACTION') {
        state.mode = 'demo';
        emit();
        return { ok: true, mode: 'demo' };
      }
      state.mode = 'account';
      state.lockedAccount = true;
      if (ok && typeof body?.authenticated === 'boolean') {
        applySessionView(body);
        emit();
        return {
          ok: true,
          mode: 'account',
          authenticated: state.authenticated,
          hasFamily: Boolean(state.family),
        };
      }
      if (status === 401) {
        applySessionView({ authenticated: false });
        state.error = mapAuthError(status, code);
        state.errorCode = code || 'LOGIN_REQUIRED';
        emit();
        return { ok: false, mode: 'account', status, code, message: state.error };
      }
      state.error = mapAuthError(status, code, '暂无法校验登录状态，请确认通过受信任的 HTTPS 地址访问。');
      state.errorCode = code || `HTTP_${status}`;
      emit();
      return { ok: false, mode: 'account', status, code: state.errorCode, message: state.error };
    } catch {
      if (seq !== authSeq) return { ok: false, stale: true, mode: state.mode };
      state.loading = false;
      state.mode = 'account';
      state.lockedAccount = true;
      state.error = '暂无法连接账号服务，请检查网络后重试（不会回退到演示数据）。';
      state.errorCode = 'NETWORK_ERROR';
      emit();
      return { ok: false, mode: 'account', status: 0, code: 'NETWORK_ERROR', message: state.error };
    }
  }

  async function mutateSession(action, payload, { includeRevision = false } = {}) {
    const seq = ++authSeq;
    state.error = '';
    state.errorCode = '';
    try {
      const { status, ok, body, code } = await postAuth(action, payload, { includeRevision });
      if (seq !== authSeq) return { ok: false, stale: true };
      if (!ok) {
        if (status === 401 && action !== 'login' && action !== 'password') {
          forceLoggedOut(mapAuthError(status, code));
        } else {
          state.error = mapAuthError(status, code);
          state.errorCode = code || `HTTP_${status}`;
          emit();
        }
        return { ok: false, status, code: code || `HTTP_${status}`, message: mapAuthError(status, code) };
      }
      applySessionView(body);
      emit();
      return { ok: true, status, data: body };
    } catch {
      if (seq !== authSeq) return { ok: false, stale: true };
      const msg = '网络异常，请稍后再试（未自动重发）。';
      state.error = msg;
      state.errorCode = 'NETWORK_ERROR';
      emit();
      return { ok: false, status: 0, code: 'NETWORK_ERROR', message: msg };
    }
  }

  async function register(draft) {
    const checked = validateRegisterDraft(draft);
    if (!checked.ok) return { ok: false, status: 422, code: 'VALIDATION_ERROR', message: checked.error };
    state.lastCreatedInvite = null;
    state.invitePreview = null;
    return mutateSession('register', checked.payload);
  }

  async function login(draft) {
    const checked = validateLoginDraft(draft);
    if (!checked.ok) return { ok: false, status: 422, code: 'VALIDATION_ERROR', message: checked.error };
    state.lastCreatedInvite = null;
    state.invitePreview = null;
    return mutateSession('login', checked.payload);
  }

  async function changePassword(draft) {
    const checked = validatePasswordChangeDraft(draft);
    if (!checked.ok) return { ok: false, status: 422, code: 'VALIDATION_ERROR', message: checked.error };
    return mutateSession('password', checked.payload);
  }

  async function logout() {
    const res = await mutateSession('logout', {});
    if (!res.ok) {
      forceLoggedOut('已清理本机界面状态；如网络恢复请再次确认退出登录。');
    }
    return res;
  }

  async function logoutAll() {
    return mutateSession('logout-all', {});
  }

  async function createFamily(name) {
    const checked = validateFamilyName(name);
    if (!checked.ok) return { ok: false, status: 422, code: 'VALIDATION_ERROR', message: checked.error };
    return mutateSession('create', { name: checked.value });
  }

  async function previewInvite(code) {
    const checked = validateInviteCode(code);
    if (!checked.ok) {
      state.invitePreview = null;
      emit();
      return { ok: false, status: 422, code: 'VALIDATION_ERROR', message: checked.error };
    }
    const seq = ++authSeq;
    try {
      const { status, ok, body, code: errCode } = await postAuth('preview', { code: checked.value });
      if (seq !== authSeq) return { ok: false, stale: true };
      if (!ok) {
        state.invitePreview = null;
        if (status === 401) forceLoggedOut(mapAuthError(status, errCode));
        else emit();
        return { ok: false, status, code: errCode, message: mapAuthError(status, errCode) };
      }
      state.invitePreview = {
        name: String(body.name || ''),
        expires: Number(body.expires || 0),
      };
      emit();
      return { ok: true, status, preview: state.invitePreview };
    } catch {
      if (seq !== authSeq) return { ok: false, stale: true };
      state.invitePreview = null;
      emit();
      return { ok: false, status: 0, code: 'NETWORK_ERROR', message: '网络异常，请稍后再预览邀请码。' };
    }
  }

  async function joinFamily({ code, confirmed } = {}) {
    if (confirmed !== true) {
      return { ok: false, status: 422, code: 'CONFIRM_REQUIRED', message: AUTH_ERROR_MESSAGES.CONFIRM_REQUIRED };
    }
    const checked = validateInviteCode(code);
    if (!checked.ok) return { ok: false, status: 422, code: 'VALIDATION_ERROR', message: checked.error };
    return mutateSession('join', { code: checked.value, confirmed: true });
  }

  async function createInvite() {
    if (!state.family?.is_admin) {
      return { ok: false, status: 403, code: 'ADMIN_REQUIRED', message: AUTH_ERROR_MESSAGES.ADMIN_REQUIRED };
    }
    const seq = ++authSeq;
    try {
      const { status, ok, body, code } = await postAuth('invite', {}, { includeRevision: true });
      if (seq !== authSeq) return { ok: false, stale: true };
      if (!ok) {
        if (status === 401) forceLoggedOut(mapAuthError(status, code));
        return { ok: false, status, code, message: mapAuthError(status, code) };
      }
      const created = {
        id: String(body.id || ''),
        code: String(body.code || ''),
        expires: Number(body.expires || 0),
      };
      state.lastCreatedInvite = created;
      if (!state.invites.some((x) => x.id === created.id)) {
        state.invites = [...state.invites, { id: created.id, expires: created.expires }];
      }
      emit();
      return { ok: true, status, invite: created };
    } catch {
      if (seq !== authSeq) return { ok: false, stale: true };
      return { ok: false, status: 0, code: 'NETWORK_ERROR', message: '网络异常，未能确认邀请码是否生成，请先刷新列表。' };
    }
  }

  async function revokeInvite(inviteId) {
    const id = typeof inviteId === 'string' ? inviteId.trim() : '';
    if (!id) return { ok: false, status: 422, code: 'INVALID_FIELD', message: '缺少邀请记录编号。' };
    if (state.lastCreatedInvite?.id === id) state.lastCreatedInvite = null;
    return mutateSession('revoke', { id }, { includeRevision: true });
  }

  async function removeMember(memberId, confirmed) {
    if (confirmed !== true) {
      return { ok: false, status: 422, code: 'CONFIRM_REQUIRED', message: AUTH_ERROR_MESSAGES.CONFIRM_REQUIRED };
    }
    const mid = Number(memberId);
    if (!Number.isInteger(mid) || mid <= 0) {
      return { ok: false, status: 422, code: 'INVALID_MEMBER', message: AUTH_ERROR_MESSAGES.INVALID_MEMBER };
    }
    return mutateSession('remove', { member_id: mid, confirmed: true }, { includeRevision: true });
  }

  async function transferAdmin(memberId, confirmed) {
    if (confirmed !== true) {
      return { ok: false, status: 422, code: 'CONFIRM_REQUIRED', message: AUTH_ERROR_MESSAGES.CONFIRM_REQUIRED };
    }
    const mid = Number(memberId);
    if (!Number.isInteger(mid) || mid <= 0) {
      return { ok: false, status: 422, code: 'INVALID_MEMBER', message: AUTH_ERROR_MESSAGES.INVALID_MEMBER };
    }
    return mutateSession('transfer', { member_id: mid, confirmed: true }, { includeRevision: true });
  }

  async function leaveFamily(confirmed) {
    if (confirmed !== true) {
      return { ok: false, status: 422, code: 'CONFIRM_REQUIRED', message: AUTH_ERROR_MESSAGES.CONFIRM_REQUIRED };
    }
    return mutateSession('leave', { confirmed: true }, { includeRevision: true });
  }

  return {
    state,
    checkSession,
    fetchMe: checkSession,
    register,
    login,
    changePassword,
    logout,
    logoutAll,
    createFamily,
    previewInvite,
    joinFamily,
    createInvite,
    revokeInvite,
    removeMember,
    transferAdmin,
    leaveFamily,
    clearEphemeralInvite,
    clearInvitePreview,
    forceLoggedOut,
  };
}

export function createWechatLinkStore({
  fetchImpl = (...args) => globalThis.fetch(...args),
  getFamilyRevision = () => '',
  onAuthError = () => {},
  onStateChange = () => {},
} = {}) {
  const state = {
    loaded: false,
    loading: false,
    enabled: false,
    linked: false,
    linked_at: null,
    pending: null, // null | 'wechat' | 'proof'
    expires: null,
    command: '', // Memory-only ephemeral pairing command, never persisted
    error: '',
  };

  let wxSeq = 0;

  function emit() {
    try {
      onStateChange({ ...state });
    } catch {
      // ignore
    }
  }

  function clearEphemeral() {
    wxSeq += 1;
    state.command = '';
    state.error = '';
    state.loading = false;
    emit();
  }

  function reset() {
    wxSeq += 1;
    Object.assign(state, {
      loaded: false,
      loading: false,
      enabled: false,
      linked: false,
      linked_at: null,
      pending: null,
      expires: null,
      command: '',
      error: '',
    });
    emit();
  }

  async function postWx(action, payload = {}) {
    const seq = ++wxSeq;
    const headers = { 'Content-Type': 'application/json', 'X-NHB': '1' };
    const rev = typeof getFamilyRevision === 'function' ? String(getFamilyRevision() || '').trim() : '';
    if (rev) headers['X-NHB-Family'] = rev;
    state.error = '';
    try {
      const res = await fetchImpl(`/api/wechat/${action}`, {
        method: 'POST',
        headers,
        body: JSON.stringify(payload),
        credentials: 'same-origin',
      });
      const body = await res.json().catch(() => ({}));
      if (seq !== wxSeq) return { ok: false, stale: true };
      const code = String(body?.detail || body?.code || '');
      if (!res.ok) {
        if (res.status === 401 || (res.status === 409 && (code === 'REFRESH_FAMILY' || code === 'SESSION_CHANGED'))) {
          clearEphemeral();
          try {
            onAuthError(res.status, code);
          } catch {
            // ignore
          }
        }
        const msg = mapAuthError(res.status, code);
        if (code === 'PAIR_UNAVAILABLE') {
          state.pending = null;
          state.command = '';
          state.expires = null;
        }
        state.error = msg;
        emit();
        return { ok: false, status: res.status, code, message: msg };
      }
      return { ok: true, status: res.status, body };
    } catch {
      if (seq !== wxSeq) return { ok: false, stale: true };
      const msg = '网络异常，未能确认微信绑定状态，请先刷新查询。';
      state.error = msg;
      emit();
      return { ok: false, status: 0, code: 'NETWORK_ERROR', message: msg };
    }
  }

  async function loadStatus() {
    state.loading = true;
    emit();
    const res = await postWx('status', {});
    state.loading = false;
    if (!res.ok) return res;
    const b = res.body || {};
    state.loaded = true;
    state.enabled = b.enabled === true;
    state.linked = b.linked === true;
    state.linked_at = b.linked_at ?? null;
    state.pending = b.pending || null;
    state.expires = b.expires ?? null;
    if (state.pending !== 'wechat') state.command = '';
    emit();
    return { ok: true, state: { ...state } };
  }

  async function start(confirmed) {
    if (confirmed !== true) {
      return { ok: false, status: 422, code: 'CONFIRM_REQUIRED', message: AUTH_ERROR_MESSAGES.CONFIRM_REQUIRED };
    }
    const res = await postWx('start', { confirmed: true });
    if (!res.ok) return res;
    state.command = String(res.body?.command || '');
    state.expires = Number(res.body?.expires || 0) || null;
    state.pending = 'wechat';
    emit();
    return { ok: true, command: state.command, expires: state.expires };
  }

  async function confirm(proof, confirmed) {
    if (confirmed !== true) {
      return { ok: false, status: 422, code: 'CONFIRM_REQUIRED', message: AUTH_ERROR_MESSAGES.CONFIRM_REQUIRED };
    }
    const checked = validateWechatProof(proof);
    if (!checked.ok) {
      state.error = checked.error;
      emit();
      return { ok: false, status: 422, code: 'VALIDATION_ERROR', message: checked.error };
    }
    const res = await postWx('confirm', { confirmed: true, proof: checked.value });
    if (!res.ok) return res;
    state.linked = res.body?.linked === true;
    state.linked_at = res.body?.linked_at ?? null;
    state.pending = null;
    state.expires = null;
    state.command = '';
    emit();
    return { ok: true, linked: state.linked, linked_at: state.linked_at };
  }

  async function cancel() {
    const res = await postWx('cancel', {});
    if (!res.ok) return res;
    state.pending = null;
    state.expires = null;
    state.command = '';
    emit();
    return { ok: true };
  }

  async function unlink(confirmed) {
    if (confirmed !== true) {
      return { ok: false, status: 422, code: 'CONFIRM_REQUIRED', message: AUTH_ERROR_MESSAGES.CONFIRM_REQUIRED };
    }
    const res = await postWx('unlink', { confirmed: true });
    if (!res.ok) return res;
    state.linked = false;
    state.linked_at = null;
    state.pending = null;
    state.expires = null;
    state.command = '';
    emit();
    return { ok: true };
  }

  return {
    state,
    loadStatus,
    start,
    confirm,
    cancel,
    unlink,
    clearEphemeral,
    reset,
  };
}
