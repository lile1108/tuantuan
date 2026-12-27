import {
  BUILD_VERSION,
  VOICE_STATES,
  classifyUtterance,
  createVoice,
  probeVoiceCapabilities,
} from './voice.js';
import {
  RECORDER_LIMITS,
  RECORDER_STATES,
  createRecorder,
  formatBytes,
  formatDuration,
  formatRecorderDiagText,
  probeRecorderSupport,
} from './recorder.js';
import { createVoicePlayer } from './voice_player.js';
import {
  HAT_COLORS,
  HAT_WIDTHS,
  createHatCanvas,
  createHatPreviewSvgElement,
  createHatStore,
  isEmptyDrawing,
  renderHatOverlayIntoGroup,
} from './hat_studio.js';
import {
  ACCOUNT_FAMILY_LIMIT,
  createAccountStore,
  createFamilyFeatures,
  createWechatLinkStore,
  formatUnixSeconds,
  fromServerStrokes,
  isSkillStopText,
  mapAuthError,
} from './family_features.js';
import { createComplexChatController } from './complex_chat.js';

const $ = (id) => document.getElementById(id);

const paths = {
  小屋: 'M3 10L12 3L21 10V20H15V14H9V20H3Z',
  成长: 'M12 21V12Q12 2 22 3Q22 13 12 12M12 16Q2 16 2 7Q12 7 12 16',
  家庭: 'M14 8a4 4 0 1 1-8 0a4 4 0 1 1 8 0M2 21v-2q0-5 8-5t8 5v2M18 5q5 3 0 6M19 14q4 1 3 6',
  回忆: 'M4 3H20V21H4ZM4 16L9 11L13 15L16 12L20 16M16 7a1 1 0 1 1-2 0a1 1 0 1 1 2 0',
  down: 'M5 9L12 16L19 9',
  mic: 'M9 6a3 3 0 1 1 6 0v6a3 3 0 0 1-6 0ZM5 11a7 7 0 0 0 14 0M12 18V22M9 22H15',
  wave: 'M4 12v0M8 8v8M12 5v14M16 8v8M20 12v0',
  stop: 'M7 7H17V17H7Z',
  pause: 'M9 6V18M15 6V18',
  play: 'M8 6L18 12L8 18Z',
  type: 'M2 5H22V19H2ZM6 9h.1M10 9h.1M14 9h.1M18 9h.1M6 12h.1M10 12h.1M14 12h.1M18 12h.1M8 15h8',
  history: 'M12 3C-1 3 0 15 5 17L4 21L10 19C26 21 26 3 12 3ZM7 11h.1M12 11h.1M17 11h.1',
  sound: 'M3 9H7L12 5V19L7 15H3ZM16 8Q20 12 16 16M19 5Q26 12 19 19',
  mute: 'M3 9H7L12 5V19L7 15H3ZM16 10L21 15M21 10L16 15',
  game: 'M2 11V14M6 7V17M10 4V20M14 9V15M18 6V18M22 10V14',
  heart: 'M12 21L4 13C-3 6 7 -1 12 7C17 -1 27 6 20 13Z',
};

const icon = (k) =>
  '<svg aria-hidden="true" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.95" stroke-linecap="round" stroke-linejoin="round"><path d="' +
  paths[k] +
  '"/></svg>';

const labels = ['小屋', '成长', '家庭', '回忆'];
const VOICE_NOTICE_KEY = 'nhb_voice_notice_v2';
const REC_NOTICE_KEY = 'nhb_rec_notice_v4';
const REC_INPUT_MODE_KEY = 'nhb_rec_input_mode_v1';
const REC_ALWAYS_REVIEW_KEY = 'nhb_rec_always_review_v1';
const TTS_VOICE_KEY = 'nhb_tts_voice_v1';
const LEGACY_VOICE_KEY = 'nhb_legacy_voice_v1';
const REDUCED_MOTION_KEY = 'nhb_reduced_motion_v1';
const REQUEST_TIMEOUT_MS = 15000;
const POST_SPEAK_COOLDOWN_MS = 320;
const SILENT_READ_RESUME_MS = 850;
const MAX_SILENT_RETRIES = 1;
const SLIDE_CANCEL_THRESHOLD_PX = 56;
const SLIDE_RESUME_THRESHOLD_PX = 40;
const AUTH_HELP_CODES = new Set([
  'not-allowed',
  'service-not-allowed',
  'permission-denied',
  'device-busy',
  'no-device',
  'insecure-context',
  'start-timeout',
  'start-ended-early',
  'start-failed',
  'audio-capture',
]);

const PET_STYLES = ['hop', 'squish', 'jingle'];
const PET_LINES = [
  '嘿嘿，摸到我的小芽啦！',
  '面团软软的，像刚出炉一样暖和。',
  '叮铃铃～红领巾上的小铃铛响啦。',
  '再长高一点，我就能看见窗外的屋顶了。',
  '咔嚓！这一下，算一张声音照片吗？',
];

const shell = $('shell');
const authGate = $('auth-gate');
const sheet = $('sheet');
const page = $('page');
const bubble = $('bubble');
const home = $('home');

const forcedAccountEntry =
  document.documentElement.dataset.authMode === 'account' ||
  new URLSearchParams(window.location.search).get('mode') === 'account';

// 'unknown' | 'demo' | 'account' — once 'account', NEVER fall back to demo
let authMode = forcedAccountEntry ? 'account' : 'unknown';
let activeIdentityKey = '';
let activeAccountHatDbName = '';
let authLoginTab = 'login'; // 'login' | 'register'
let authOnboardTab = 'create'; // 'create' | 'join'
let authInlineError = '';
let authInlineOk = '';
let authHandlingRefresh = false;
let wxModalOpen = false;
let wxConsentChecked = false;
let wxProofDraft = '';
let wxProofConfirmed = false;
let wxErrorText = '';
let wxExpiryTimer = null;

let role = Number(sessionStorage.getItem('role') || 0);
if (![0, 1, 2].includes(role)) role = 0;

let tab = 0;
let data = null;
const SOUND_KEY = 'nhb_read_aloud_v1';
let sound = readString(SOUND_KEY) !== '0';
let userMuted = !sound;
let pending = false;
let submit = null;
let chat = [];
let toastTimer = null;
let pet = 0;
let petTimer = null;
let version = 0;
let install = null;
let reducedMotion = readFlag(REDUCED_MOTION_KEY);

// Authoritative A1 voice conversation state (also single source of truth for A2 animations)
let voiceState = VOICE_STATES.IDLE;
let sessionMode = 'off'; // 'off' | 'single' | 'continuous'
let sessionId = 0;
let resting = false;
let statusHint = '';
let consecutiveSilent = 0;
let lastSubmittedRecSession = -1;
let resumeTimer = null;
let activeController = null;
let farewellInProgress = false;
let lastFailedTurn = null;
let lastErrorCode = '';
let lastErrorNeedsAuthHelp = false;
let recStartRequestedAt = 0;
let voiceNoticeAccepted = readFlag(VOICE_NOTICE_KEY);
let recNoticeAccepted = readFlag(REC_NOTICE_KEY);
let recInputMode = readString(REC_INPUT_MODE_KEY) === 'tap' ? 'tap' : 'hold';
let alwaysReviewTranscript = readFlag(REC_ALWAYS_REVIEW_KEY);
let selectedTtsVoice = readString(TTS_VOICE_KEY) || '';
let legacyVoiceMode = readFlag(LEGACY_VOICE_KEY);
let micPermissionGranted = false;
let activePointerId = null;
let pointerStartY = 0;
let inCancelZone = false;
let pointerEndedNormally = false;
let keyboardRecording = false;
let currentClip = null;
let currentClipEventId = '';
let currentClipReleasedAt = 0;
let currentClipUrl = '';
let previewPlaying = false;
let turnToken = 0;
let turnController = null;
let activeTurnStage = '';
let turnFarewellActive = false;
let lastReplyForReplay = null;
let appMode = 'chat';
let complexChat = null;
let lastReplyLinks = [];
const SAFE_SEARCH_HOSTS = new Set([
  'search.jd.com',
  'so.m.jd.com',
  'search.smzdm.com',
  's.taobao.com',
]);

function isSafeSearchUrl(raw) {
  if (typeof raw !== 'string') return false;
  try {
    const u = new URL(raw.trim());
    return u.protocol === 'https:' && SAFE_SEARCH_HOSTS.has(u.hostname);
  } catch {
    return false;
  }
}

function appendSafeFormattedText(container, text) {
  const source = String(text ?? '');
  const parts = source.split(/(\*\*[^*\n]{1,60}\*\*)/g);
  for (const part of parts) {
    if (part.startsWith('**') && part.endsWith('**') && part.length > 4) {
      const strong = document.createElement('strong');
      strong.textContent = part.slice(2, -2);
      container.append(strong);
    } else if (part) {
      container.append(document.createTextNode(part));
    }
  }
}

function buildReplyLinksNodes(links) {
  const safeCards = (Array.isArray(links) ? links : [])
    .map((card) => {
      const keyword = typeof card?.keyword === 'string' ? card.keyword.trim().slice(0, 60) : '';
      const maxYuan = Number.isInteger(card?.max_yuan) && card.max_yuan > 0 ? card.max_yuan : null;
      const platforms = (Array.isArray(card?.platforms) ? card.platforms : []).filter(
        (p) => p && isSafeSearchUrl(p.url) && typeof p.label === 'string',
      );
      return keyword && platforms.length ? { keyword, maxYuan, platforms } : null;
    })
    .filter(Boolean)
    .slice(0, 3);
  if (!safeCards.length) return [];
  const out = [];
  const note = element('div', '搜索页直达 · 仅含通用商品词，价格库存以平台为准', 'reply-link-note');
  out.push(note);
  for (const card of safeCards) {
    const box = document.createElement('div');
    box.className = 'reply-link-card';
    box.append(
      element(
        'div',
        card.maxYuan ? `${card.keyword}（≤¥${card.maxYuan}）` : card.keyword,
        'reply-link-title',
      ),
    );
    const row = document.createElement('div');
    row.className = 'reply-link-row';
    for (const p of card.platforms) {
      const a = document.createElement('a');
      a.textContent = p.label;
      a.href = p.url;
      a.target = '_blank';
      a.rel = 'noopener noreferrer';
      a.className = ['jd', 'taobao', 'smzdm'].includes(p.id) ? p.id : 'smzdm';
      row.append(a);
    }
    const copyBtn = btn('复制词', () => {
      const txt = card.maxYuan ? `${card.keyword} ${card.maxYuan}元以内` : card.keyword;
      if (navigator?.clipboard?.writeText) {
        navigator.clipboard.writeText(txt)
          .then(() => toast(`已复制：${txt}`))
          .catch(() => toast(`搜索词：${txt}`));
      } else {
        toast(`搜索词：${txt}`);
      }
    }, '');
    row.append(copyBtn);
    box.append(row);
    out.push(box);
  }
  const goRow = document.createElement('div');
  goRow.className = 'reply-link-row';
  goRow.append(btn('去选礼页细挑', () => navigate(2), ''));
  out.push(goRow);
  return out;
}

function setReplyLinks(links = []) {
  lastReplyLinks = Array.isArray(links) ? links : [];
  const host = $('reply-links');
  if (!host) return;
  const nodes = buildReplyLinksNodes(lastReplyLinks);
  host.replaceChildren(...nodes);
  host.hidden = nodes.length === 0;
}
let hatStore = createHatStore();
let localHats = [];
let equippedHatId = null;
let equippedHat = null;
let previewHatStrokes = null;
let activeHatCanvas = null;
let serverVoiceCaps = {
  loaded: false,
  voiceEnabled: false,
  asrAvailable: false,
  ttsAvailable: false,
  asrProvider: 'unavailable',
  ttsProvider: 'unavailable',
  ttsVoices: [
    { id: 'Bella', label: '团团·萌宝童声', desc: '软萌可爱的童声小团子（默认）' },
    { id: 'Momo', label: '团团·茉兔撒娇', desc: '俏皮撒娇、元气活泼的陪伴声线' },
    { id: 'Chelsie', label: '团团·千雪甜美', desc: '清甜灵动、自然轻快的二次元声线' },
    { id: 'Serena', label: '团团·柔和暖心', desc: '温和清楚、适合老人和睡前聊天' },
  ],
  defaultVoice: 'Bella',
  timeouts: { transcribeMs: 10000, chatMs: 15000, speakMs: 15000 },
};

const pageBootedAt = performance.now();
const voiceMetrics = { last: null, history: [] };
window.__nhbVoiceMetrics = voiceMetrics;

// Strictly memory-only voice diagnostics (never persisted, never stores transcripts, audio, tokens, or real accounts)
const voiceDiag = {
  buildVersion: BUILD_VERSION,
  lastFailureStage: '',
  lastErrorCode: '',
  lastStartMs: null,
  lastRecordedMime: '',
  lastRecordedDurationMs: null,
  lastRecordedBytes: null,
  enginePlan: 'none',
  engineUsed: 'none',
  pcmCaptureMode: 'none',
  fallbackTriggered: false,
  fallbackReason: '',
  trackState: { count: 0, readyState: 'none', enabled: null, muted: null },
  audioContextState: 'none',
  audioContextSampleRate: 0,
  chunkCount: 0,
  nonEmptyChunkCount: 0,
  zeroByteChunkCount: 0,
  pcmSampleCount: 0,
  pcmPeak: 0,
  pcmRms: 0,
  uploadStatus: 'idle',
  events: [],
};

function applyRecorderDiag(diag) {
  if (!diag || typeof diag !== 'object') return;
  if (typeof diag.enginePlan === 'string') voiceDiag.enginePlan = diag.enginePlan;
  if (typeof diag.engineUsed === 'string') voiceDiag.engineUsed = diag.engineUsed;
  if (typeof diag.pcmCaptureMode === 'string') voiceDiag.pcmCaptureMode = diag.pcmCaptureMode;
  if (typeof diag.fallbackTriggered === 'boolean') voiceDiag.fallbackTriggered = diag.fallbackTriggered;
  if (typeof diag.fallbackReason === 'string') voiceDiag.fallbackReason = diag.fallbackReason;
  if (typeof diag.mimeType === 'string' && diag.mimeType) voiceDiag.lastRecordedMime = diag.mimeType;
  if (diag.trackState && typeof diag.trackState === 'object') {
    voiceDiag.trackState = {
      count: Number(diag.trackState.count || 0),
      readyState: String(diag.trackState.readyState || 'none'),
      enabled: typeof diag.trackState.enabled === 'boolean' ? diag.trackState.enabled : null,
      muted: typeof diag.trackState.muted === 'boolean' ? diag.trackState.muted : null,
    };
  }
  if (typeof diag.audioContextState === 'string') voiceDiag.audioContextState = diag.audioContextState;
  if (Number.isFinite(diag.audioContextSampleRate)) voiceDiag.audioContextSampleRate = Number(diag.audioContextSampleRate);
  if (Number.isFinite(diag.chunkCount)) voiceDiag.chunkCount = Number(diag.chunkCount);
  if (Number.isFinite(diag.nonEmptyChunkCount)) voiceDiag.nonEmptyChunkCount = Number(diag.nonEmptyChunkCount);
  if (Number.isFinite(diag.zeroByteChunkCount)) voiceDiag.zeroByteChunkCount = Number(diag.zeroByteChunkCount);
  if (Number.isFinite(diag.pcmSampleCount)) voiceDiag.pcmSampleCount = Number(diag.pcmSampleCount);
  if (Number.isFinite(diag.pcmPeak)) voiceDiag.pcmPeak = Number(diag.pcmPeak);
  if (Number.isFinite(diag.pcmRms)) voiceDiag.pcmRms = Number(diag.pcmRms);
  if (Number.isFinite(diag.durationMs)) voiceDiag.lastRecordedDurationMs = Math.round(diag.durationMs);
  if (Number.isFinite(diag.bytes)) voiceDiag.lastRecordedBytes = Math.round(diag.bytes);
}

function readString(key) {
  try {
    return localStorage.getItem(key) || '';
  } catch {
    return '';
  }
}

function writeString(key, value) {
  try {
    localStorage.setItem(key, String(value));
  } catch {
    // Ignore storage failures in private browsing modes.
  }
}

function sanitizeDiagToken(value, fallback = 'unknown') {
  if (typeof value !== 'string') return fallback;
  const cleaned = value.trim().replace(/[^a-zA-Z0-9._-]/g, '').slice(0, 40);
  return cleaned || fallback;
}

function recordDiag(stage, code, ms = null, isFailure = false) {
  const safeStage = sanitizeDiagToken(stage, 'voice');
  const safeCode = sanitizeDiagToken(code, 'unknown');
  const safeMs = typeof ms === 'number' && Number.isFinite(ms) ? Math.max(0, Math.round(ms)) : null;
  if (isFailure) {
    voiceDiag.lastFailureStage = safeStage;
    voiceDiag.lastErrorCode = safeCode;
  }
  voiceDiag.events.push({
    atOffsetMs: Math.max(0, Math.round(performance.now() - pageBootedAt)),
    stage: safeStage,
    code: safeCode,
    ms: safeMs,
  });
  if (voiceDiag.events.length > 20) {
    voiceDiag.events.shift();
  }
}

function clearDiag() {
  voiceDiag.lastFailureStage = '';
  voiceDiag.lastErrorCode = '';
  voiceDiag.lastStartMs = null;
  voiceDiag.lastRecordedMime = '';
  voiceDiag.lastRecordedDurationMs = null;
  voiceDiag.lastRecordedBytes = null;
  voiceDiag.enginePlan = 'none';
  voiceDiag.engineUsed = 'none';
  voiceDiag.pcmCaptureMode = 'none';
  voiceDiag.fallbackTriggered = false;
  voiceDiag.fallbackReason = '';
  voiceDiag.trackState = { count: 0, readyState: 'none', enabled: null, muted: null };
  voiceDiag.audioContextState = 'none';
  voiceDiag.audioContextSampleRate = 0;
  voiceDiag.chunkCount = 0;
  voiceDiag.nonEmptyChunkCount = 0;
  voiceDiag.zeroByteChunkCount = 0;
  voiceDiag.pcmSampleCount = 0;
  voiceDiag.pcmPeak = 0;
  voiceDiag.pcmRms = 0;
  voiceDiag.uploadStatus = 'idle';
  voiceDiag.events.length = 0;
  voiceMetrics.last = null;
  voiceMetrics.history.length = 0;
}

function getDiagSnapshot() {
  const recSupport = probeRecorderSupport();
  return {
    buildVersion: voiceDiag.buildVersion,
    capabilities: {
      ...probeVoiceCapabilities(),
      audioWorklet: recSupport.hasAudioWorklet,
      scriptProcessor: recSupport.hasScriptProcessor,
      pcmFallback: recSupport.canPcmFallback,
      client: recSupport.client,
    },
    client: recSupport.client,
    recorderMode: legacyVoiceMode ? 'legacy-continuous' : `v1-${recInputMode}`,
    enginePlan: voiceDiag.enginePlan,
    engineUsed: voiceDiag.engineUsed,
    pcmCaptureMode: voiceDiag.pcmCaptureMode,
    fallbackTriggered: voiceDiag.fallbackTriggered,
    fallbackReason: voiceDiag.fallbackReason,
    trackState: { ...voiceDiag.trackState },
    audioContextState: voiceDiag.audioContextState,
    audioContextSampleRate: voiceDiag.audioContextSampleRate,
    chunkCount: voiceDiag.chunkCount,
    nonEmptyChunkCount: voiceDiag.nonEmptyChunkCount,
    zeroByteChunkCount: voiceDiag.zeroByteChunkCount,
    pcmSampleCount: voiceDiag.pcmSampleCount,
    pcmPeak: voiceDiag.pcmPeak,
    pcmRms: voiceDiag.pcmRms,
    uploadStatus: voiceDiag.uploadStatus,
    lastFailureStage: voiceDiag.lastFailureStage,
    lastErrorCode: voiceDiag.lastErrorCode,
    lastStartMs: voiceDiag.lastStartMs,
    lastRecordedMime: voiceDiag.lastRecordedMime,
    lastRecordedDurationMs: voiceDiag.lastRecordedDurationMs,
    lastRecordedBytes: voiceDiag.lastRecordedBytes,
    lastMetric: voiceMetrics.last
      ? {
          recognitionToRequestMs: voiceMetrics.last.recognitionToRequestMs,
          requestRoundTripMs: voiceMetrics.last.requestRoundTripMs,
          replyToSpeakStartMs: voiceMetrics.last.replyToSpeakStartMs,
          ttsEnabled: voiceMetrics.last.ttsEnabled,
        }
      : null,
    events: voiceDiag.events.map((e) => ({ ...e })),
  };
}

window.__nhbVoiceDiag = getDiagSnapshot;

function readFlag(key) {
  try {
    return localStorage.getItem(key) === '1';
  } catch {
    return false;
  }
}

function writeFlag(key, value) {
  try {
    localStorage.setItem(key, value ? '1' : '0');
  } catch {
    // Ignore storage failures in private browsing modes.
  }
}

function makeEventId() {
  if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') {
    return crypto.randomUUID();
  }
  return 'evt-' + Date.now().toString(36) + '-' + Math.random().toString(36).slice(2, 10);
}

function recordTurnMetric(entry) {
  voiceMetrics.last = entry;
  voiceMetrics.history.push(entry);
  if (voiceMetrics.history.length > 10) {
    voiceMetrics.history.shift();
  }
}

window.addEventListener('beforeinstallprompt', (e) => {
  e.preventDefault();
  install = e;
});

function applyReducedMotion() {
  document.documentElement.classList.toggle('reduced-motion', reducedMotion);
}
applyReducedMotion();

function syncViewportVars() {
  const vv = window.visualViewport;
  const rawHeight = vv && vv.height > 120 ? vv.height : window.innerHeight || 667;
  const height = Math.max(240, Math.round(rawHeight));
  const top = vv && vv.offsetTop >= 0 ? Math.round(vv.offsetTop) : 0;
  document.documentElement.style.setProperty('--vvh', `${height}px`);
  document.documentElement.style.setProperty('--vvt', `${top}px`);
  document.documentElement.classList.toggle('kb-compact', height <= 500);
  updateBubbleExpand();
}
if (window.visualViewport) {
  window.visualViewport.addEventListener('resize', syncViewportVars);
  window.visualViewport.addEventListener('scroll', syncViewportVars);
}
window.addEventListener('resize', syncViewportVars);
syncViewportVars();

const element = (tag, text, cls = '') => {
  const el = document.createElement(tag);
  el.textContent = text;
  el.className = cls;
  return el;
};

const btn = (label, fn, cls = 'option') => {
  const b = element('button', label, cls);
  b.type = 'button';
  b.onclick = fn;
  return b;
};

function isFormalAccountMode() {
  return authMode === 'account';
}

function getFamilyRevisionValue() {
  return isFormalAccountMode() ? String(authStore?.state?.family?.revision || '') : '';
}

function buildAccountHeaders(extra = {}) {
  const headers = { 'X-NHB': '1', ...extra };
  const rev = getFamilyRevisionValue();
  if (rev) headers['X-NHB-Family'] = rev;
  return headers;
}

function currentMaxRoles() {
  return isFormalAccountMode() ? ACCOUNT_FAMILY_LIMIT : 3;
}

function currentMemberNames() {
  if (isFormalAccountMode()) {
    const fam = authStore?.state?.family;
    if (fam?.members?.length) return fam.members.map((m) => m.name);
    return Array.isArray(data?.members) ? data.members : [];
  }
  return data?.members || ['小满', '王奶奶', '爸爸'];
}

function currentDisplayName() {
  if (isFormalAccountMode()) {
    const fam = authStore?.state?.family;
    const hit = fam?.members?.find((m) => m.role === fam.role);
    return hit?.name || authStore?.state?.display || '成员';
  }
  return data?.members?.[role] || '演示';
}

function buildAccountHatDbName(username) {
  const safe = String(username || 'user')
    .toLowerCase()
    .replace(/[^a-z0-9]/g, '_')
    .slice(0, 32);
  return `nhb_hats_acct_${safe || 'user'}`;
}

function deleteIndexedDbByName(dbName) {
  if (!dbName || typeof indexedDB === 'undefined' || typeof indexedDB.deleteDatabase !== 'function') {
    return;
  }
  try {
    indexedDB.deleteDatabase(dbName);
  } catch {
    // Ignore storage deletion failures.
  }
}

function switchAccountHatStore(username, { wipePrev = false } = {}) {
  const prev = activeAccountHatDbName;
  if (wipePrev && prev) {
    hatStore?.close?.();
    deleteIndexedDbByName(prev);
  }
  const next = username ? buildAccountHatDbName(username) : '';
  activeAccountHatDbName = next;
  if (next) {
    hatStore = createHatStore({ dbName: next });
  }
}

function selectElementText(el) {
  try {
    if (!el || typeof window.getSelection !== 'function' || typeof document.createRange !== 'function') return;
    const range = document.createRange();
    range.selectNodeContents(el);
    const sel = window.getSelection();
    sel.removeAllRanges();
    sel.addRange(range);
  } catch {
    // ignore selection errors
  }
}

function copyTextWithFallback(text, onResult, targetEl = null) {
  const val = String(text || '');
  if (!val) return;
  // Run synchronous execCommand inside the active top-layer dialog first so iOS Safari
  // keeps the user gesture intact (async Promise rejections lose gesture privileges).
  if (fallbackCopySync(val)) {
    onResult(true);
    return;
  }
  if (navigator.clipboard && typeof navigator.clipboard.writeText === 'function') {
    navigator.clipboard.writeText(val).then(
      () => onResult(true),
      () => {
        if (targetEl) selectElementText(targetEl);
        onResult(false);
      },
    );
    return;
  }
  if (targetEl) selectElementText(targetEl);
  onResult(false);
}

function fallbackCopySync(val) {
  let ta = null;
  try {
    const host = sheet?.open ? sheet : document.body;
    ta = document.createElement('textarea');
    ta.value = val;
    ta.setAttribute('readonly', 'true');
    ta.style.position = 'fixed';
    ta.style.top = '0';
    ta.style.left = '-9999px';
    ta.style.fontSize = '16px';
    ta.style.opacity = '0';
    host.append(ta);
    ta.focus({ preventScroll: true });
    ta.select();
    ta.setSelectionRange(0, val.length);
    return Boolean(document.execCommand && document.execCommand('copy'));
  } catch {
    return false;
  } finally {
    if (ta) ta.remove();
  }
}

const avatar = (i, labelOverride = '') => {
  const idx = Number.isInteger(i) && i >= 0 ? i : 0;
  let glyph = '家';
  if (isFormalAccountMode()) {
    const name = labelOverride || currentMemberNames()[idx] || authStore?.state?.display || '家';
    glyph = Array.from(String(name).trim())[0] || '家';
  } else {
    glyph = ['满', '王', '爸'][idx] || '家';
  }
  return element('span', glyph, 'avatar a' + (idx % 12));
};

function toast(t) {
  clearTimeout(toastTimer);
  $('notice').textContent = t;
  $('notice').hidden = false;
  toastTimer = setTimeout(() => {
    $('notice').hidden = true;
  }, 3600);
}

function clearResumeTimer() {
  if (resumeTimer !== null) {
    clearTimeout(resumeTimer);
    resumeTimer = null;
  }
}

function abortActiveRequest() {
  if (activeController) {
    try {
      activeController.abort();
    } catch {
      // Ignore abort errors.
    }
    activeController = null;
  }
}

function updateBubbleExpand() {
  const expandBtn = $('expand-bubble');
  if (!expandBtn) return;
  const isOverflow = bubble.scrollHeight > bubble.clientHeight + 6;
  expandBtn.hidden = !isOverflow;
}

function say(t, read = false, links = null) {
  bubble.replaceChildren();
  appendSafeFormattedText(bubble, t);
  bubble.scrollTop = 0;
  if (links !== null) setReplyLinks(links);
  requestAnimationFrame(updateBubbleExpand);
  if (read && sound && !serverVoiceCaps.ttsAvailable) toast('团团音色暂不可用，已显示文字');
}

function greet() {
  if (isFormalAccountMode()) {
    const name = currentDisplayName();
    say(name && name !== '成员' ? `${name}，欢迎回来！` : '欢迎回来，我在这里陪你。', false, []);
    return;
  }
  say(['你回来啦！', '想听你讲故事。', '今天有什么好玩的小事？'][role], false, []);
}

function clearPet() {
  clearTimeout(petTimer);
  petTimer = null;
  const bun = $('bun');
  bun.removeAttribute('data-pet');
  bun.classList.remove('pet');
}

function animatePet(style = 'hop') {
  const bun = $('bun');
  clearPet();
  void bun.offsetWidth;
  bun.dataset.pet = style;
  bun.classList.add('pet');
  petTimer = setTimeout(() => {
    clearPet();
  }, 720);
}

function setVoiceState(nextState, hint = statusHint) {
  if ((nextState !== VOICE_STATES.IDLE && !playingClip) || resting) {
    clearPet();
  }
  if (nextState !== VOICE_STATES.ERROR) {
    lastErrorCode = '';
    lastErrorNeedsAuthHelp = false;
  }
  voiceState = nextState;
  statusHint = hint;
  syncVoiceUI();
  if (nextState === VOICE_STATES.IDLE && sessionMode === 'off') {
    promptIdleReload();
  }
}

function setVoiceError(message, { stage = 'recognition', code = 'unknown', ms = null } = {}) {
  const safeCode = sanitizeDiagToken(code, 'unknown');
  recordDiag(stage, safeCode, ms, true);
  lastErrorCode = safeCode;
  lastErrorNeedsAuthHelp = AUTH_HELP_CODES.has(safeCode);
  voiceState = VOICE_STATES.ERROR;
  statusHint = message;
  clearPet();
  syncVoiceUI();
}

function buildDiagnosticDetails({ open = false, onCleared = null } = {}) {
  const snap = getDiagSnapshot();
  const caps = snap.capabilities;
  const details = document.createElement('details');
  details.id = 'voice-diag';
  details.className = 'diag-box';
  details.open = open;

  const summary = document.createElement('summary');
  summary.textContent = `语音诊断信息（${snap.buildVersion} · 仅内存）`;
  details.append(summary);

  const list = document.createElement('ul');
  list.className = 'diag-list';
  const timingSummary = (() => {
    const parts = [];
    if (snap.lastStartMs !== null) parts.push(`启动 ${snap.lastStartMs}ms`);
    if (snap.lastMetric) {
      parts.push(`提交 ${snap.lastMetric.recognitionToRequestMs}ms`);
      parts.push(`回复 ${snap.lastMetric.requestRoundTripMs}ms`);
      if (snap.lastMetric.replyToSpeakStartMs !== null) {
        parts.push(`首音 ${snap.lastMetric.replyToSpeakStartMs}ms`);
      }
    }
    return parts.length ? parts.join(' / ') : '暂无记录';
  })();

  const rows = [
    ['构建版本', snap.buildVersion],
    ['系统 / 浏览器', `${snap.client?.os || 'Unknown'} / ${snap.client?.browser || 'Unknown'}`],
    ['运行模式', caps.displayMode === 'standalone' ? '主屏幕 PWA (standalone)' : '浏览器标签页 (browser)'],
    ['HTTPS 安全上下文', caps.secureContext === true ? '是 (HTTPS/本机)' : caps.secureContext === false ? '否（麦克风受限）' : '未知'],
    [
      '录音接口能力',
      `getUserMedia:${caps.getUserMedia ? '可用' : '不可用'} · MediaRecorder:${caps.mediaRecorder ? '可用' : '不可用'} · AudioWorklet:${caps.audioWorklet ? '可用' : '不可用'} · ScriptProc:${caps.scriptProcessor ? '可用' : '不可用'}`,
    ],
    [
      '语音能力',
      `识别:${caps.speechRecognition ? caps.speechRecognitionApi : '不支持'} · 朗读:${caps.speechSynthesis ? '可用' : '不支持'} · 采音:${caps.getUserMedia ? '可用' : '不支持'} · 录音:${caps.mediaRecorder || caps.pcmFallback ? '可用' : '不支持'}`,
    ],
    ['录音格式', caps.supportedRecorderMimes.length ? caps.supportedRecorderMimes.join(', ') : '无 / 仅备用 WAV'],
    [
      '录音引擎',
      `规划:${snap.enginePlan} · 实采:${snap.engineUsed} · PCM:${snap.pcmCaptureMode} · 备用触发:${snap.fallbackTriggered ? `是(${snap.fallbackReason || 'fallback'})` : '否'}`,
    ],
    [
      '麦克风音轨',
      `count:${snap.trackState.count} · ready:${snap.trackState.readyState} · enabled:${String(snap.trackState.enabled)} · muted:${String(snap.trackState.muted)}`,
    ],
    [
      'AudioContext',
      `state:${snap.audioContextState} · sampleRate:${snap.audioContextSampleRate || 0} Hz`,
    ],
    [
      '采音统计',
      `块:${snap.chunkCount}(非空${snap.nonEmptyChunkCount}/空${snap.zeroByteChunkCount}) · PCM:${snap.pcmSampleCount} · peak:${Number(snap.pcmPeak || 0).toFixed(3)}`,
    ],
    [
      '服务端语音',
      `识别:${serverVoiceCaps.asrAvailable ? serverVoiceCaps.asrProvider : '未配置'} · 合成:${serverVoiceCaps.ttsAvailable ? serverVoiceCaps.ttsProvider : '未配置'}`,
    ],
    [
      '最近实录',
      snap.lastRecordedMime || snap.lastRecordedBytes !== null
        ? `${snap.lastRecordedMime || '未知'}${snap.lastRecordedDurationMs !== null ? ` · ${(snap.lastRecordedDurationMs / 1000).toFixed(1)}s` : ''}${snap.lastRecordedBytes !== null ? ` · ${formatBytes(snap.lastRecordedBytes)}` : ''}`
        : '无',
    ],
    ['上传/识别状态', snap.uploadStatus || 'idle'],
    ['最近失败阶段', snap.lastFailureStage || '无'],
    ['脱敏错误码', snap.lastErrorCode || '无'],
    ['耗时记录', timingSummary],
  ];
  for (const [label, value] of rows) {
    const li = document.createElement('li');
    li.append(element('strong', label), element('span', value));
    list.append(li);
  }
  details.append(list);

  const evBox = document.createElement('div');
  evBox.className = 'diag-events';
  if (snap.events.length) {
    evBox.textContent = snap.events
      .slice(-8)
      .map((e) => `+${e.atOffsetMs}ms [${e.stage}] ${e.code}${e.ms !== null ? ` (${e.ms}ms)` : ''}`)
      .join('\n');
  } else {
    evBox.textContent = '暂无记录（仅内存保存，不记录录音、文字、令牌或账号）';
  }
  details.append(evBox);

  const actions = document.createElement('div');
  actions.className = 'diag-actions';
  const copyBtn = btn(
    '复制诊断',
    () => {
      const report = formatRecorderDiagText(getDiagSnapshot());
      copyTextWithFallback(
        report,
        (ok) => {
          toast(ok ? '已复制诊断信息（不含音频/文字/账号）' : '自动复制受限，已选中下方事件文本，请手动复制');
        },
        evBox,
      );
    },
    'primary',
  );
  copyBtn.id = 'diag-copy';
  const clearBtn = btn(
    '一键清空',
    () => {
      clearDiag();
      toast('已清空内存诊断记录');
      if (typeof onCleared === 'function') {
        onCleared();
      } else {
        const replacement = buildDiagnosticDetails({ open: true });
        details.replaceWith(replacement);
      }
    },
    'secondary',
  );
  clearBtn.id = 'diag-clear';
  actions.append(copyBtn, clearBtn);
  details.append(actions);

  return details;
}

function openDiagnosticsModal() {
  modal('语音诊断', [
    element('p', '用于排查手机 Safari 与主屏幕模式下的麦克风状态。仅存于当前页面内存，不保存转写文字或录音。', 'hint'),
    buildDiagnosticDetails({ open: true, onCleared: openDiagnosticsModal }),
  ]);
}

function openAuthHelpModal() {
  modal('重新授权麦克风提示', [
    element('p', '如果点了没反应或提示权限被拒，可以按以下方式检查：'),
    element('div', 'iPhone Safari：点地址栏左侧「大小 / 网站设置」→ 允许「麦克风」，再回到页面点重试。', 'quote-box'),
    element('div', 'iPhone 主屏幕图标（PWA）：打开系统「设置」→「Safari 浏览器」→ 允许麦克风；若仍无法启动，可先在 Safari 浏览器里打开或直接打字聊天。', 'quote-box'),
    element('div', '电脑浏览器：点地址栏左侧锁形或设置图标 → 允许麦克风，刷新后重试。', 'quote-box'),
    btn(
      '改为键盘打字',
      () => {
        sheet.close();
        compose();
      },
      'primary',
    ),
    btn('查看诊断信息', () => openDiagnosticsModal()),
  ]);
}

function syncVoiceUI() {
  home.dataset.voiceState = voiceState;
  home.dataset.session = sessionMode;
  home.dataset.resting = resting ? 'true' : 'false';
  home.classList.toggle('listen', voiceState === VOICE_STATES.LISTENING);
  home.classList.toggle('thinking', voiceState === VOICE_STATES.THINKING);

  const statusEl = $('voice-status');
  if (statusHint) {
    statusEl.textContent = statusHint;
    statusEl.hidden = false;
  } else {
    statusEl.textContent = '';
    statusEl.hidden = true;
  }

  const errActions = $('voice-error-actions');
  if (errActions) {
    if (voiceState === VOICE_STATES.ERROR) {
      const nodes = [
        btn(
          '切换打字',
          () => {
            if (sessionMode === 'continuous') {
              pauseContinuous('已切换到键盘打字。');
            } else {
              setVoiceState(VOICE_STATES.IDLE, '');
            }
            compose();
          },
          'err-primary',
        ),
      ];
      const canRetry = legacyVoiceMode ? voice.supported : probeRecorderSupport().supported;
      if (
        !legacyVoiceMode &&
        currentClip &&
        serverVoiceCaps.asrAvailable &&
        lastErrorCode !== 'permission-denied' &&
        lastErrorCode !== 'too-short' &&
        lastErrorCode !== 'empty-audio' &&
        lastErrorCode !== 'pcm-empty' &&
        lastErrorCode !== 'low-volume'
      ) {
        nodes.push(
          btn(
            '重试转写',
            () => {
              transcribeCurrentClip();
            },
            'err-btn',
          ),
        );
      } else if (canRetry && sessionMode !== 'continuous') {
        nodes.push(
          btn(
            '重试录音',
            () => {
              if (legacyVoiceMode) {
                startSingleVoice();
              } else {
                setVoiceState(
                  VOICE_STATES.IDLE,
                  recInputMode === 'hold' ? '请按住下方按钮重新试录。' : '请点下方按钮开始录音。',
                );
              }
            },
            'err-btn',
          ),
        );
      }
      if (lastErrorNeedsAuthHelp) {
        nodes.push(btn('重新授权提示', openAuthHelpModal, 'err-warn'));
      }
      nodes.push(btn('查看诊断', openDiagnosticsModal, 'err-btn'));
      if (sessionMode !== 'continuous') {
        nodes.push(
          btn(
            '知道了',
            () => {
              setVoiceState(VOICE_STATES.IDLE, '');
            },
            'err-btn',
          ),
        );
      }
      errActions.replaceChildren(...nodes);
      errActions.hidden = false;
    } else {
      errActions.replaceChildren();
      errActions.hidden = true;
    }
  }

  const turnActionsEl = $('turn-actions');
  if (turnActionsEl) {
    if (!legacyVoiceMode && (activeTurnStage === 'transcribing' || activeTurnStage === 'thinking')) {
      turnActionsEl.replaceChildren(
        btn(
          activeTurnStage === 'transcribing' ? '取消识别' : '取消等待',
          () => cancelActiveTurn({ announce: true }),
          'turn-cancel',
        ),
      );
      turnActionsEl.hidden = false;
    } else if (
      !legacyVoiceMode &&
      voiceState === VOICE_STATES.IDLE &&
      lastReplyForReplay &&
      lastReplyForReplay.role === role &&
      !currentClip &&
      (lastReplyForReplay.needManualPlay || !sound || lastReplyForReplay.speakFailed)
    ) {
      turnActionsEl.replaceChildren(
        btn(
          lastReplyForReplay.speakFailed ? '重试朗读' : '点一下听回复',
          () => replayLastReply(),
          'turn-primary',
        ),
      );
      turnActionsEl.hidden = false;
    } else {
      turnActionsEl.replaceChildren();
      turnActionsEl.hidden = true;
    }
  }

  const inContinuous = legacyVoiceMode && sessionMode === 'continuous';
  const pttBtn = $('ptt-btn');
  const pttCaption = $('ptt-caption');
  const recCancelBtn = $('rec-cancel');
  const convoBtn = $('convo');
  const ctrlBtn = $('convo-ctrl');
  const endBtn = $('convo-end');
  const micBtn = $('mic');

  const recState = recorder ? recorder.getState() : RECORDER_STATES.IDLE;
  const recActive =
    !legacyVoiceMode &&
    (recState === RECORDER_STATES.PREPARING ||
      recState === RECORDER_STATES.RECORDING ||
      recState === RECORDER_STATES.STOPPING);

  home.classList.toggle('rec-cancel-zone', Boolean(!legacyVoiceMode && inCancelZone));

  const setPttOrb = (iconKey, srText, captionText) => {
    pttBtn.innerHTML = `${icon(iconKey)}<span class="sr-only">${srText}</span>`;
    if (pttCaption) {
      pttCaption.textContent = captionText;
      pttCaption.hidden = false;
    }
  };

  if (!legacyVoiceMode) {
    pttBtn.hidden = false;
    convoBtn.hidden = true;
    ctrlBtn.hidden = true;
    endBtn.hidden = true;
    micBtn.hidden = true;

    pttBtn.classList.toggle('is-preparing', recState === RECORDER_STATES.PREPARING);
    pttBtn.classList.toggle(
      'is-recording',
      recState === RECORDER_STATES.RECORDING && !inCancelZone,
    );
    pttBtn.classList.toggle(
      'is-cancel-zone',
      recState === RECORDER_STATES.RECORDING && inCancelZone,
    );
    // Playback animates the character; only capture changes the microphone.
    if (recState === RECORDER_STATES.PREPARING) {
      setPttOrb('mic', '准备中…', '正在准备麦克风…');
      pttBtn.setAttribute('aria-pressed', 'true');
      pttBtn.setAttribute('aria-label', '正在准备麦克风');
      pttBtn.disabled = false;
    } else if (recState === RECORDER_STATES.RECORDING) {
      if (inCancelZone) {
        setPttOrb('stop', '松手取消', '松手取消本次录音');
        pttBtn.setAttribute('aria-label', '松手取消本次录音');
      } else if (recInputMode === 'tap' || keyboardRecording) {
        setPttOrb('stop', '点一下结束', '录音中 · 再点一下结束');
        pttBtn.setAttribute('aria-label', '再点一下结束录音');
      } else {
        setPttOrb('wave', '松手完成，上滑取消', '录音中 · 松手完成，上滑取消');
        pttBtn.setAttribute('aria-label', '正在录音，松手完成，上滑取消');
      }
      pttBtn.setAttribute('aria-pressed', 'true');
      pttBtn.disabled = false;
    } else if (recState === RECORDER_STATES.STOPPING || activeTurnStage === 'transcribing' || activeTurnStage === 'thinking') {
      const busyLabel =
        activeTurnStage === 'transcribing'
          ? '正在识别…'
          : activeTurnStage === 'thinking'
            ? '思考中…'
            : '整理录音中…';
      setPttOrb('wave', busyLabel, '');
      pttBtn.setAttribute('aria-pressed', 'false');
      pttBtn.setAttribute('aria-label', busyLabel);
      pttBtn.disabled = true;
    } else {
      const modeHint = serverVoiceCaps.asrAvailable
        ? alwaysReviewTranscript
          ? '·松手核对'
          : '·松开发送'
        : '';
      const fullLabel = recInputMode === 'tap' ? `点按说话${modeHint}` : `按住说话${modeHint}`;
      const caption = recInputMode === 'tap' ? `点按开始说话${modeHint}` : `按住说话${modeHint}`;
      setPttOrb('mic', fullLabel, caption);
      pttBtn.setAttribute('aria-pressed', 'false');
      pttBtn.setAttribute(
        'aria-label',
        recInputMode === 'tap'
          ? `点按开始录音，再点一下结束${modeHint}`
          : `按住说话，松手完成，上滑取消${modeHint}；键盘可按回车开始或结束`,
      );
      pttBtn.disabled = pending;
    }

    const showCancel =
      (recState === RECORDER_STATES.PREPARING || recState === RECORDER_STATES.RECORDING) &&
      (recInputMode === 'tap' || keyboardRecording);
    recCancelBtn.hidden = !showCancel;
    recCancelBtn.disabled = false;
  } else {
    pttBtn.hidden = true;
    if (pttCaption) pttCaption.hidden = true;
    recCancelBtn.hidden = true;
    $('rec-hud').hidden = true;
    $('rec-preview').hidden = true;
    convoBtn.hidden = inContinuous;
    micBtn.hidden = inContinuous;
    ctrlBtn.hidden = !inContinuous;
    endBtn.hidden = !inContinuous;
  }

  convoBtn.innerHTML = icon('wave') + '开始对话';
  convoBtn.disabled = pending && !inContinuous;

  const singleActive =
    legacyVoiceMode &&
    sessionMode === 'single' &&
    (voiceState === VOICE_STATES.LISTENING || voiceState === VOICE_STATES.PREPARING);
  micBtn.innerHTML = icon(singleActive ? 'stop' : 'mic');
  micBtn.setAttribute(
    'aria-label',
    sessionMode === 'single' && voiceState === VOICE_STATES.PREPARING
      ? '取消准备麦克风'
      : singleActive
        ? '结束单轮录音'
        : '单轮语音',
  );
  micBtn.setAttribute('aria-pressed', singleActive ? 'true' : 'false');
  micBtn.disabled = pending;

  if (inContinuous) {
    endBtn.innerHTML = icon('stop') + '结束对话';
    endBtn.disabled = false;

    if (farewellInProgress) {
      ctrlBtn.dataset.intent = 'thinking';
      ctrlBtn.innerHTML = '正在告别…';
      ctrlBtn.disabled = true;
    } else if (voiceState === VOICE_STATES.PREPARING) {
      ctrlBtn.dataset.intent = 'preparing';
      ctrlBtn.innerHTML = '准备中…';
      ctrlBtn.disabled = true;
    } else if (voiceState === VOICE_STATES.LISTENING || voiceState === VOICE_STATES.SPEAKING) {
      ctrlBtn.dataset.intent = 'pause';
      ctrlBtn.innerHTML = icon('pause') + '暂停';
      ctrlBtn.disabled = false;
    } else if (voiceState === VOICE_STATES.THINKING) {
      ctrlBtn.dataset.intent = 'thinking';
      ctrlBtn.innerHTML = icon('wave');
      ctrlBtn.disabled = true;
    } else if (voiceState === VOICE_STATES.ERROR) {
      ctrlBtn.dataset.intent = 'retry';
      ctrlBtn.innerHTML = icon('play') + '重试语音';
      ctrlBtn.disabled = false;
    } else {
      ctrlBtn.dataset.intent = 'resume';
      ctrlBtn.innerHTML = icon('play') + '继续对话';
      ctrlBtn.disabled = false;
    }
  }

  $('type').disabled = (pending && !inContinuous) || recActive;
  $('history').disabled = (pending && !inContinuous) || recActive;
  $('role').disabled = false;
  $('send').disabled = pending;
  $('bun').disabled = voiceState === VOICE_STATES.THINKING;

  if (voiceState === VOICE_STATES.SPEAKING && inContinuous && !farewellInProgress) {
    $('bun').setAttribute('aria-label', '摸摸团团并暂停连续对话');
  } else if (resting) {
    $('bun').setAttribute('aria-label', '团团正在休息，点一下叫醒它');
  } else {
    $('bun').setAttribute('aria-label', '摸摸团团');
  }
}

function modal(title, nodes, callback = null, placeholder = '', max = 2000, send = '发送') {
  $('title').textContent = title;
  $('content').replaceChildren(...nodes);
  $('entry').hidden = !callback;
  submit = callback;
  $('input').value = '';
  $('input').placeholder = placeholder;
  $('input').maxLength = max;
  $('send').textContent = send;
  if (!sheet.open) sheet.showModal();
  sheet.scrollTop = 0;
  if (callback) $('input').focus();
}

$('close').onclick = () => {
  cleanupHatStudioPreview();
  sheet.close();
};
sheet.onclick = (e) => {
  if (e.target === sheet) {
    cleanupHatStudioPreview();
    sheet.close();
  }
};
sheet.addEventListener('close', () => {
  cleanupHatStudioPreview();
  familyUi?.revokeAllMedia();
  if (wxModalOpen) {
    wxModalOpen = false;
    wxConsentChecked = false;
    wxProofDraft = '';
    wxProofConfirmed = false;
    wxErrorText = '';
    if (wxExpiryTimer !== null) {
      clearTimeout(wxExpiryTimer);
      wxExpiryTimer = null;
    }
    wxStore.clearEphemeral();
  }
});
$('form').onsubmit = (e) => {
  e.preventDefault();
  const value = $('input').value.trim();
  if (!value || !submit || pending) return;
  if (sound && serverVoiceCaps.ttsAvailable) voicePlayer.prime();
  submit(value);
};
$('input').onkeydown = (e) => {
  if (e.key === 'Enter' && !e.shiftKey && !e.isComposing) {
    e.preventDefault();
    $('form').requestSubmit();
  }
};
$('expand-bubble').onclick = () => {
  if (sessionMode === 'continuous' && voiceState === VOICE_STATES.LISTENING) {
    pauseContinuous('正在展开阅读，点“继续对话”接着聊。');
  }
  const p = document.createElement('p');
  p.style.whiteSpace = 'pre-wrap';
  appendSafeFormattedText(p, bubble.textContent);
  const linkNodes = buildReplyLinksNodes(lastReplyLinks);
  modal('团团说', linkNodes.length ? [p, ...linkNodes] : [p]);
};

function compose(initial = '', spoken = false, extraNodes = []) {
  const hint = element(
    'p',
    isFormalAccountMode()
      ? data?.live
        ? '正式家庭账号 · 普通对话会发送给模型处理，请勿输入密码或敏感证件信息。'
        : '正式家庭账号（离线模型模式）· 个人记忆仅本人可见。'
      : data?.live
        ? '演示家庭 · 普通对话会发送给 DeepSeek，请勿输入真实隐私。'
        : '离线演示 · 可以试试称呼、教本领和声音照片。',
    'hint',
  );
  modal(
    spoken ? '核对语音识别文字' : '和团团聊聊',
    [...extraNodes, hint],
    (t) => talk(t, spoken ? 'voice' : 'talk'),
    '说说今天的小事…',
  );
  $('input').value = initial;
}

function renderAudio() {
  $('audio').innerHTML = icon(sound ? 'sound' : 'mute');
  $('audio').setAttribute('aria-pressed', sound ? 'true' : 'false');
  $('audio').setAttribute('aria-label', sound ? '关闭朗读' : '打开朗读');
}

let playingClip = '';
const presetAudio = new Map();
const warmingClips = new Map();

// Only fixed character lines are reusable. Never cache a conversation or recording.
function warmTouchLine(index) {
  if (location.port !== '8443' || !sound || !serverVoiceCaps.ttsAvailable ||
      document.hidden || navigator.connection?.saveData || tab !== 0) return;
  const voice = selectedTtsVoice;
  const name = 'pet' + (index % PET_LINES.length);
  const key = voice + '/' + name;
  if (!voice || presetAudio.has(key) || warmingClips.has(key)) return;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 18000);
  const task = fetch('/api/voice/clip', {
    method: 'POST', headers: buildAccountHeaders({'Content-Type':'application/json'}),
    body: JSON.stringify({name, voice}), signal: controller.signal, priority: 'low',
  }).then(async res => {
    if (!res.ok) return;
    const blob = await res.blob();
    if (blob.size && blob.type.startsWith('audio/')) presetAudio.set(key, blob);
  }).catch(() => {}).finally(() => {
    clearTimeout(timer);
    warmingClips.delete(key);
  });
  warmingClips.set(key, task);
}

async function playPreset(name) {
  if (name !== 'preview' && !sound) return;
  if (document.hidden || recorder.isActive() || (sessionMode === 'continuous' && name !== 'night' && name !== 'preview')) return;
  if (activeTurnStage === 'transcribing' || activeTurnStage === 'thinking') return toast('请等当前对话结束再试听');
  if (!serverVoiceCaps.ttsAvailable) {
    voicePlayer.prime();
    const before = turnToken;
    const visitor = role;
    await ensureVoiceReady();
    if (before !== turnToken || visitor !== role || document.hidden || recorder.isActive() ||
        pending || tab !== 0 || (name !== 'preview' && !sound)) return;
    if (!serverVoiceCaps.ttsAvailable) return toast('音色连接未成功，点团团可重试');
  }
  cancelActiveTurn({ silent: true });
  const token = turnToken;
  const tone = selectedTtsVoice;
  const key = tone + '/' + name;
  playingClip = name;
  turnFarewellActive = name === 'night';
  const controller = new AbortController();
  turnController = controller;
  const timer = setTimeout(() => controller.abort(), 30000);
  try {
    voicePlayer.prime();
    if (warmingClips.has(key)) await warmingClips.get(key);
    if (token !== turnToken || controller.signal.aborted || document.hidden) return;
    let blob = presetAudio.get(key);
    if (!blob) {
      const res = await fetch('/api/voice/clip', {
        method: 'POST', headers: buildAccountHeaders({'Content-Type':'application/json'}),
        body: JSON.stringify({name, voice: tone}), signal: controller.signal,
      });
      if (!res.ok) throw new Error('http-' + res.status);
      blob = await res.blob();
      if (!blob.type.startsWith('audio/') || !blob.size) throw new Error('empty');
      presetAudio.set(key, blob);
    }
    if (token !== turnToken || tone !== selectedTtsVoice || document.hidden) return;
    recordDiag('clip', key, null, false);
    await voicePlayer.playBlob(blob);
    if (name.startsWith('pet')) warmTouchLine(pet);
  } catch (error) {
    if (token !== turnToken) return;
    recordDiag('clip', error.name, null, true);
    playingClip = '';
    turnFarewellActive = false;
    if (name === 'night') finishFarewell(sessionId, role);
    else {
      setVoiceState(VOICE_STATES.IDLE, '');
      toast('音色加载失败，请再试一次');
    }
  } finally {
    clearTimeout(timer);
    if (turnController === controller) turnController = null;
  }
}

function pauseContinuous(hint) {
  clearResumeTimer();
  abortActiveRequest();
  pending = false;
  farewellInProgress = false;
  sessionId += 1;
  cancelActiveTurn({ silent: true });
  voice.cancel();
  if (sessionMode === 'continuous') {
    setVoiceState(VOICE_STATES.PAUSED, hint || '已暂停倾听，点下方“继续对话”接着聊。');
  } else {
    setVoiceState(VOICE_STATES.IDLE, '');
  }
}

function endContinuous(hint = '', { keepResting = false } = {}) {
  clearResumeTimer();
  abortActiveRequest();
  sessionId += 1;
  version += 1;
  pending = false;
  farewellInProgress = false;
  cancelActiveTurn({ silent: true });
  voice.cancel();
  sessionMode = 'off';
  if (!keepResting) {
    resting = false;
  }
  setVoiceState(VOICE_STATES.IDLE, hint);
}

function finishFarewell(mySession, myRole) {
  if (mySession !== sessionId || myRole !== role) return;
  clearResumeTimer();
  farewellInProgress = false;
  sessionMode = 'off';
  resting = true;
  setVoiceState(VOICE_STATES.IDLE, '晚安，团团休息啦，点一下就能叫醒我');
}

function scheduleResumeAfterSpeak(mySession, myRole, delayMs = POST_SPEAK_COOLDOWN_MS) {
  clearResumeTimer();
  if (
    mySession !== sessionId ||
    myRole !== role ||
    sessionMode !== 'continuous' ||
    tab !== 0 ||
    document.hidden
  ) {
    return;
  }
  setVoiceState(VOICE_STATES.PAUSED, '准备继续听你说话…');
  resumeTimer = setTimeout(() => {
    resumeTimer = null;
    if (
      mySession !== sessionId ||
      myRole !== role ||
      sessionMode !== 'continuous' ||
      tab !== 0 ||
      document.hidden ||
      pending
    ) {
      return;
    }
    beginListening({ auto: true });
  }, delayMs);
}

function handleSpeakFailureInContinuous(mySession, myRole, info) {
  if (mySession !== sessionId || myRole !== role || sessionMode !== 'continuous') return;
  clearResumeTimer();
  toast(info?.message || '朗读失败，回复已显示在屏幕上。');
  setVoiceState(VOICE_STATES.PAUSED, '朗读未成功，文字已显示在上方。点“继续对话”接着聊。');
}

function openConfirmVoiceOperation(classification) {
  pauseContinuous('这一步需要文字确认，已暂停语音自动发送。');

  const nodes = [
    element('p', `检测到可能涉及「${classification.category}」的操作：`, 'hint'),
    element('div', `识别原文：${classification.text}`, 'quote-box'),
    element('div', `影响范围：${classification.impact}`, 'impact-box'),
    element(
      'p',
      '为防止听错或误操作，连续语音不会自动执行这类操作。请选择对应入口或手动打字确认。',
      'hint',
    ),
  ];

  if (classification.suggestedAction === 'personal') {
    nodes.push(
      btn(
        '去“个人记忆”核对与删除',
        () => {
          sheet.close();
          if (data) personal();
          else refresh();
        },
        'primary',
      ),
    );
  } else if (classification.suggestedAction === 'teach') {
    nodes.push(
      btn(
        '去“教我新本领”预览确认',
        () => {
          sheet.close();
          teach();
        },
        'primary',
      ),
    );
  } else if (classification.suggestedAction === 'album') {
    nodes.push(
      btn(
        '去“写回忆卡”预览确认',
        () => {
          sheet.close();
          album();
        },
        'primary',
      ),
    );
  }

  nodes.push(
    btn(
      '改为手动打字确认',
      () => {
        compose('', false, [
          element('div', `语音参考原文：${classification.text}`, 'quote-box'),
          element('p', '请亲手输入并核对后再发送。', 'hint'),
        ]);
      },
      classification.suggestedAction === 'manual' ? 'primary' : 'option',
    ),
    btn('先不执行，留在小屋', () => {
      sheet.close();
    }),
  );

  modal('请先核对再操作', nodes);
}

async function postApi(action = 'state', text = '', item = 0, eventId = makeEventId(), signal = null) {
  const controller = signal ? null : new AbortController();
  const activeSignal = signal || controller.signal;
  let timeoutId = null;
  if (controller) {
    timeoutId = setTimeout(() => controller.abort(), REQUEST_TIMEOUT_MS);
  }
  try {
    const res = await fetch('/api', {
      method: 'POST',
      headers: buildAccountHeaders({ 'Content-Type': 'application/json' }),
      body: JSON.stringify({ action, role, text, item, event: eventId }),
      signal: activeSignal,
    });
    if (!res.ok) {
      let errCode = '';
      try {
        const errBody = await res.json();
        errCode = String(errBody?.detail || errBody?.code || '');
      } catch {
        // Ignore parse errors.
      }
      if (isFormalAccountMode()) {
        handleAuthSessionIssue(res.status, errCode);
      }
      const err = new Error(`HTTP ${res.status}`);
      err.status = res.status;
      err.code = errCode;
      throw err;
    }
    return await res.json();
  } finally {
    if (timeoutId !== null) clearTimeout(timeoutId);
  }
}

async function submitVoiceTurn(text, { farewell = false, recognizedAt = performance.now() } = {}) {
  if (pending || sessionMode !== 'continuous') return;

  const mySession = sessionId;
  const myRole = role;
  const eventId = makeEventId();

  clearResumeTimer();
  voice.cancel();
  pending = true;
  farewellInProgress = farewell;
  version += 1;
  lastFailedTurn = null;

  const controller = new AbortController();
  activeController = controller;
  const timeoutId = setTimeout(() => controller.abort(), REQUEST_TIMEOUT_MS);

  setVoiceState(
    VOICE_STATES.THINKING,
    farewell ? '收到啦，团团准备跟你说晚安…' : '',
  );

  const requestStartedAt = performance.now();
  const recognitionToRequestMs = Math.max(0, Math.round(requestStartedAt - recognizedAt));

  try {
    const res = await postApi('voice', text, 0, eventId, controller.signal);
    clearTimeout(timeoutId);
    if (activeController === controller) {
      activeController = null;
      pending = false;
    }

    if (
      mySession !== sessionId ||
      myRole !== role ||
      tab !== 0 ||
      document.hidden ||
      sessionMode !== 'continuous'
    ) {
      return;
    }

    const replyReceivedAt = performance.now();
    const requestRoundTripMs = Math.max(0, Math.round(replyReceivedAt - requestStartedAt));

    data = res;
    chat.push([true, text], [false, data.reply]);
    say(data.reply, false, data.links || []);
    render();

    if (data.fallback) {
      toast('模型暂时没有回应，已用简短回复');
    }

    const metric = {
      eventId,
      recognitionToRequestMs,
      requestRoundTripMs,
      replyToSpeakStartMs: null,
      ttsEnabled: Boolean(sound && serverVoiceCaps.ttsAvailable),
      farewell,
    };
    recordTurnMetric(metric);
    lastReplyForReplay = { role: myRole, eventId, replyId: data.reply_id || '',
      text: data.reply, blob: null, needManualPlay: false, speakFailed: false };
    if (sound && serverVoiceCaps.ttsAvailable && data.reply_id) {
      const ok = await speakReplyViaBackend(lastReplyForReplay, { farewell, replyReceivedAt });
      if (ok || mySession !== sessionId || myRole !== role) return;
    }
    if (farewell) finishFarewell(mySession, myRole);
    else scheduleResumeAfterSpeak(mySession, myRole, SILENT_READ_RESUME_MS);
  } catch (err) {
    clearTimeout(timeoutId);
    if (activeController === controller) {
      activeController = null;
      pending = false;
    }

    if (mySession !== sessionId || myRole !== role) {
      return;
    }

    if (farewell) {
      farewellInProgress = true;
      const localFarewell = '晚安，好好休息。';
      say(localFarewell, false);
      if (sound && serverVoiceCaps.ttsAvailable) playPreset('night');
      else finishFarewell(mySession, myRole);
      return;
    }

    farewellInProgress = false;
    lastFailedTurn = { eventId, text };
    const isOffline = navigator.onLine === false;
    const isTimeout = err?.name === 'AbortError';
    const errCode = isOffline
      ? 'offline'
      : isTimeout
        ? 'request-timeout'
        : err?.status
          ? `http-${err.status}`
          : 'request-failed';
    const message = isOffline
      ? '网络好像断开了，没有自动重发。连上后再点“重试语音”，或直接打字。'
      : isTimeout
        ? '等待回复超时，没有自动重发。点“重试语音”再聊，或改用打字。'
        : '没连上小屋，没有自动重发。点“重试语音”或直接打字试试。';
    say('这次没连上小屋，我没有自动重发。稍后再试或直接打字吧。', false);
    setVoiceError(message, {
      stage: 'request',
      code: errCode,
      ms: Math.max(0, Math.round(performance.now() - requestStartedAt)),
    });
  }
}

function beginListening({ auto = false } = {}) {
  const mySession = sessionId;
  const myRole = role;

  if (tab !== 0 || document.hidden) return false;
  if (pending) return false;

  if (navigator.onLine === false) {
    if (sessionMode === 'continuous') {
      setVoiceError('网络已断开，连网后点“重试语音”，或直接打字。', {
        stage: 'start',
        code: 'offline',
      });
    } else {
      sessionMode = 'off';
      setVoiceError('网络已断开，暂时无法使用在线语音识别，请直接打字。', {
        stage: 'start',
        code: 'offline',
      });
    }
    return false;
  }

  clearResumeTimer();
  voice.stopSpeech();

  recStartRequestedAt = performance.now();
  const startTimeoutMs =
    typeof window.__nhbStartTimeoutMs === 'number' && window.__nhbStartTimeoutMs > 0
      ? window.__nhbStartTimeoutMs
      : undefined;

  const ok = voice.start({
    auto,
    interim: sessionMode === 'continuous',
    startTimeoutMs,
  });

  if (ok && mySession === sessionId && myRole === role) {
    const recState = voice.getState();
    if (recState === 'listening') {
      setVoiceState(
        VOICE_STATES.LISTENING,
        sessionMode === 'continuous'
          ? '正在听你说话，说完会自动发给我…'
          : '正在听你说话，说完自动填进输入框…',
      );
    } else if (recState === 'preparing') {
      setVoiceState(VOICE_STATES.PREPARING, '正在准备麦克风，收到回应后才开始倾听…');
    }
  }
  return ok;
}

function startContinuousSession() {
  recorder.cancel('switch-to-legacy');
  discardCurrentClip();
  if (!voice.supported) {
    setVoiceError('当前浏览器不支持语音识别，请直接打字聊天。', {
      stage: 'capability',
      code: 'unsupported',
    });
    compose('', false, [
      element('p', '当前浏览器不支持语音识别，你可以直接打字，打开右上角声音仍可听我朗读。', 'hint'),
    ]);
    return;
  }

  clearResumeTimer();
  abortActiveRequest();
  pending = false;
  resting = false;
  consecutiveSilent = 0;
  lastSubmittedRecSession = -1;
  sessionId += 1;
  sessionMode = 'continuous';
  tab = 0;

  if (!userMuted && serverVoiceCaps.ttsAvailable) {
    sound = true;
    renderAudio();
  }
  voicePlayer.prime();
  render();
  beginListening({ auto: false });
}

function showVoiceDisclosure(onConfirm) {
  modal('开启语音对话前的小说明', [
    element('p', '只有你点下方确认后，我才会打开麦克风。'),
    element(
      'p',
      '说话时的音频会交给当前语音识别服务（现阶段为浏览器语音识别网络服务）转成文字；普通对话文字会发送给模型处理，本地不保存原始录音。',
      'hint',
    ),
    element(
      'p',
      '删除、更正、教学、分享、带话、发消息、邀请、提醒和授权不会自动执行，提交前会暂停并展示原文与影响范围（注意：语音识别服务在此前可能已接收该段音频用于转写）。说“晚安”或点“结束对话”即可随时停下。',
      'hint',
    ),
    btn(
      '确认并开始对话',
      () => {
        voiceNoticeAccepted = true;
        writeFlag(VOICE_NOTICE_KEY, true);
        sheet.close();
        onConfirm();
      },
      'primary',
    ),
    btn('先用键盘打字', () => {
      sheet.close();
      compose();
    }),
  ]);
}

function requestStartContinuous() {
  resting = false;
  if (!voice.supported) {
    startContinuousSession();
    return;
  }
  if (!voiceNoticeAccepted) {
    showVoiceDisclosure(startContinuousSession);
    return;
  }
  startContinuousSession();
}

function startSingleVoice() {
  recorder.cancel('switch-to-legacy');
  discardCurrentClip();
  if (!voice.supported) {
    setVoiceError('当前浏览器不支持语音识别，请先打字。', {
      stage: 'capability',
      code: 'unsupported',
    });
    compose('', false, [element('p', '当前浏览器不支持语音识别，请先打字。', 'hint')]);
    return;
  }
  resting = false;
  clearResumeTimer();
  sessionId += 1;
  sessionMode = 'single';
  beginListening({ auto: false });
}

const voice = createVoice({
  onState: (s) => {
    if (s === 'preparing') {
      if (sessionMode !== 'off') {
        setVoiceState(VOICE_STATES.PREPARING, '正在准备麦克风，收到回应后才开始倾听…');
      }
      return;
    }
    if (s === 'listening') {
      const startMs = recStartRequestedAt
        ? Math.max(0, Math.round(performance.now() - recStartRequestedAt))
        : null;
      voiceDiag.lastStartMs = startMs;
      recordDiag('start', 'listening-ready', startMs, false);
      if (sessionMode !== 'off') {
        setVoiceState(
          VOICE_STATES.LISTENING,
          sessionMode === 'continuous'
            ? '正在听你说话，说完会自动发给我…'
            : '正在听你说话，说完自动填进输入框…',
        );
      }
      return;
    }
    if (
      sessionMode === 'single' &&
      (voiceState === VOICE_STATES.LISTENING || voiceState === VOICE_STATES.PREPARING)
    ) {
      // Wait for onRecognitionEnd / onError to decide whether idle or persistent error.
    }
  },
  onInterim: (text) => {
    if (sessionMode === 'continuous' && voiceState === VOICE_STATES.LISTENING) {
      statusHint = `听见：${text.slice(-24)}`;
      $('voice-status').textContent = statusHint;
      $('voice-status').hidden = false;
    }
  },
  onText: (text, meta) => {
    if (tab !== 0 || document.hidden) return;

    if (sessionMode === 'single') {
      sessionMode = 'off';
      setVoiceState(VOICE_STATES.IDLE, '');
      compose(text, true);
      return;
    }

    if (sessionMode !== 'continuous') return;

    const recSession = meta?.sessionId ?? -1;
    if (pending || (recSession !== -1 && recSession === lastSubmittedRecSession)) {
      return;
    }

    const classification = classifyUtterance(text);
    if (classification.kind === 'empty') {
      return;
    }

    lastSubmittedRecSession = recSession;
    consecutiveSilent = 0;

    if (classification.kind === 'confirm_required') {
      openConfirmVoiceOperation(classification);
      return;
    }

    submitVoiceTurn(classification.text, {
      farewell: classification.kind === 'farewell',
      recognizedAt: performance.now(),
    });
  },
  onRecognitionEnd: (info) => {
    if (info.hadResult || info.hadError) return;

    // Recognition ended before ever confirming start (common in restricted iOS PWA standalone)
    if (!info.started) {
      if (sessionMode === 'single') {
        sessionMode = 'off';
      }
      if (sessionMode === 'continuous' || voiceState === VOICE_STATES.PREPARING) {
        setVoiceError('语音识别未能启动（当前模式或系统权限可能受限），请改用打字或查看诊断。', {
          stage: 'start',
          code: 'start-ended-early',
          ms: info.elapsedMs ?? null,
        });
      }
      return;
    }

    if (sessionMode === 'single') {
      sessionMode = 'off';
      setVoiceError('没有听到有效说话，请点重试或改用打字。', {
        stage: 'recognition',
        code: 'no-speech-ended',
        ms: info.elapsedMs ?? null,
      });
      return;
    }

    if (sessionMode !== 'continuous' || pending) return;
    if (voiceState !== VOICE_STATES.LISTENING) return;

    // Silent end without result: allow at most 1 gentle retry, never loop forever.
    if (consecutiveSilent < MAX_SILENT_RETRIES && !document.hidden && tab === 0) {
      consecutiveSilent += 1;
      const mySession = sessionId;
      const myRole = role;
      setVoiceState(VOICE_STATES.PAUSED, '好像还没听清，再等你开口说一句…');
      resumeTimer = setTimeout(() => {
        resumeTimer = null;
        if (
          mySession !== sessionId ||
          myRole !== role ||
          sessionMode !== 'continuous' ||
          tab !== 0 ||
          document.hidden ||
          pending
        ) {
          return;
        }
        beginListening({ auto: true });
      }, 450);
    } else {
      setVoiceState(VOICE_STATES.PAUSED, '刚才没有听到说话，已暂停倾听。点“继续对话”接着聊，或直接打字。');
    }
  },
  onError: (message, info = {}) => {
    const code = info.code || 'unknown';
    const stage = info.stage || (info.source === 'speech' ? 'speech' : 'recognition');

    if (info.source === 'speech') {
      recordDiag('speech', code, info.elapsedMs ?? null, true);
      if (sessionMode !== 'continuous') {
        toast(message);
      }
      return;
    }

    if (sessionMode === 'single') {
      sessionMode = 'off';
      setVoiceError(message, { stage, code, ms: info.elapsedMs ?? null });
      return;
    }

    if (sessionMode !== 'continuous') {
      setVoiceError(message, { stage, code, ms: info.elapsedMs ?? null });
      return;
    }

    if (code === 'auto-start-blocked') {
      recordDiag('start', code, info.elapsedMs ?? null, true);
      setVoiceState(
        VOICE_STATES.PAUSED,
        '浏览器需要你点一下再继续听，点下方“继续对话”接着说，或直接打字。',
      );
      return;
    }

    if (code === 'no-speech') {
      recordDiag('recognition', code, info.elapsedMs ?? null, true);
      if (consecutiveSilent < MAX_SILENT_RETRIES && !document.hidden && tab === 0) {
        consecutiveSilent += 1;
        const mySession = sessionId;
        const myRole = role;
        setVoiceState(VOICE_STATES.PAUSED, '没有听到说话，再听一次试试…');
        resumeTimer = setTimeout(() => {
          resumeTimer = null;
          if (
            mySession !== sessionId ||
            myRole !== role ||
            sessionMode !== 'continuous' ||
            tab !== 0 ||
            document.hidden ||
            pending
          ) {
            return;
          }
          beginListening({ auto: true });
        }, 450);
      } else {
        setVoiceState(
          VOICE_STATES.PAUSED,
          '一直没听到说话，已先暂停。想聊时点“继续对话”，或直接打字。',
        );
      }
      return;
    }

    if (code === 'aborted') {
      recordDiag(stage, code, info.elapsedMs ?? null, false);
      setVoiceState(VOICE_STATES.PAUSED, '语音听写已暂停，点“继续对话”接着聊。');
      return;
    }

    // Hard errors: not-allowed, service-not-allowed, start-timeout, audio-capture, network, language-not-supported, unsupported
    setVoiceError(message, { stage, code, ms: info.elapsedMs ?? null });
  },
});

const REC_BAR_WEIGHTS = [0.55, 0.82, 1.0, 0.82, 0.55];

function updateRecMeter(level, real) {
  const meter = $('rec-meter');
  if (!meter) return;
  if (!real) {
    meter.hidden = true;
    return;
  }
  meter.hidden = false;
  const bars = meter.querySelectorAll('.bar');
  const clamped = Math.min(1, Math.max(0, Number(level) || 0));
  bars.forEach((bar, idx) => {
    const scale = Math.max(0.2, Math.min(1, 0.2 + clamped * REC_BAR_WEIGHTS[idx] * 0.95));
    bar.style.transform = `scaleY(${scale.toFixed(2)})`;
  });
}

function stopPreviewPlayback() {
  const audio = $('rec-audio');
  if (audio) {
    try {
      audio.pause();
      audio.currentTime = 0;
    } catch {
      // Ignore audio pause errors.
    }
  }
  if (previewPlaying) {
    previewPlaying = false;
    renderRecPreview();
  }
}

function discardCurrentClip({ announce = false } = {}) {
  stopPreviewPlayback();
  const audio = $('rec-audio');
  if (audio) {
    audio.removeAttribute('src');
    try {
      audio.load?.();
    } catch {
      // Ignore load reset errors.
    }
  }
  if (currentClipUrl) {
    try {
      URL.revokeObjectURL(currentClipUrl);
    } catch {
      // Ignore revoke errors.
    }
    currentClipUrl = '';
  }
  currentClip = null;
  const box = $('rec-preview');
  if (box) box.hidden = true;
  if (recorder && recorder.getState() === RECORDER_STATES.READY) {
    recorder.reset();
  }
  if (announce) {
    setVoiceState(VOICE_STATES.IDLE, '已丢弃本地录音，内存已清理。');
  }
}

function renderRecPreview() {
  const box = $('rec-preview');
  const metaEl = $('rec-preview-meta');
  const actionsEl = $('rec-preview-actions');
  if (!box || !metaEl || !actionsEl) return;
  if (!currentClip || legacyVoiceMode) {
    box.hidden = true;
    return;
  }
  const secs = (currentClip.durationMs / 1000).toFixed(1);
  const limitNote = currentClip.maxDurationReached ? ' · 已达30秒上限' : '';
  const fallbackNote = currentClip.fallbackTriggered ? ' · 备用WAV' : '';
  const label = currentClip.uploadAttempted ? '录音试听' : '本地试听（零上传）';
  metaEl.textContent = `${label} · ${secs}秒 · ${currentClip.mimeType}${fallbackNote} · ${formatBytes(currentClip.size)}${limitNote}`;

  const playBtn = btn(
    previewPlaying ? '停止试听' : '试听录音',
    () => {
      const audio = $('rec-audio');
      if (!audio || !currentClipUrl) return;
      if (previewPlaying) {
        stopPreviewPlayback();
        return;
      }
      voice.stopSpeech();
      audio.src = currentClipUrl;
      previewPlaying = true;
      renderRecPreview();
      try {
        const playPromise = audio.play();
        if (playPromise && typeof playPromise.catch === 'function') {
          playPromise.catch(() => {
            previewPlaying = false;
            renderRecPreview();
            toast('当前浏览器阻止了自动播放，请再点一次“试听录音”。');
          });
        }
      } catch {
        previewPlaying = false;
        renderRecPreview();
        toast('暂时无法播放这段录音，请重试或丢弃。');
      }
    },
    previewPlaying ? 'danger' : 'primary',
  );
  playBtn.id = 'rec-play-btn';

  const discardBtn = btn(
    '丢弃',
    () => {
      discardCurrentClip({ announce: true });
    },
    'err-btn',
  );
  discardBtn.id = 'rec-discard-btn';

  const rerecordBtn = btn(
    '重录',
    () => {
      discardCurrentClip();
      setVoiceState(
        VOICE_STATES.IDLE,
        recInputMode === 'tap' ? '已清空，点一下下方按钮重新录。' : '已清空，按住下方按钮重新录。',
      );
    },
    'secondary',
  );
  rerecordBtn.id = 'rec-rerecord-btn';

  actionsEl.replaceChildren(playBtn, rerecordBtn, discardBtn);
  // If initial capability discovery failed, never silently upload an existing clip.
  if (!currentClip.uploadAttempted && !currentClip.cloudReadyAtCapture) {
    const clip = currentClip;
    const retry = btn('连接并转写', async () => {
      if (currentClip !== clip || clip.uploadAttempted) return;
      retry.disabled = true;
      stopPreviewPlayback();
      await loadVoiceCapabilities();
      if (currentClip !== clip || clip.uploadAttempted || tab !== 0 || document.hidden) return;
      if (serverVoiceCaps.asrAvailable) {
        transcribeCurrentClip();
      } else {
        retry.disabled = false;
        toast('暂时无法连接转写服务，录音仍在本页，可稍后重试');
      }
    }, 'err-btn');
    retry.id = 'rec-reconnect-btn';
    actionsEl.prepend(retry);
  }
  box.hidden = false;
}

const recAudioEl = $('rec-audio');
if (recAudioEl) {
  recAudioEl.onended = () => {
    previewPlaying = false;
    renderRecPreview();
    promptIdleReload();
  };
  recAudioEl.onerror = () => {
    if (!currentClipUrl) return;
    previewPlaying = false;
    renderRecPreview();
    toast('播放试听失败，可能是格式不兼容，可查看诊断信息。');
  };
}

const voicePlayer = createVoicePlayer({
  audioEl: $('tts-audio'),
  onMouthOpen: (openness, { real }) => {
    home.dataset.realLip = real ? 'true' : 'false';
    const scaled = Math.max(0.22, Math.min(1.05, 0.22 + openness * 0.85));
    home.style.setProperty('--mouth-open', scaled.toFixed(2));
  },
  onStart: ({ realEnvelope }) => {
    home.dataset.realLip = realEnvelope ? 'true' : 'false';
    activeTurnStage = 'speaking';
    setVoiceState(VOICE_STATES.SPEAKING, '');
  },
  onEnd: () => {
    home.dataset.realLip = 'false';
    activeTurnStage = '';
    const wasFarewell = turnFarewellActive;
    turnFarewellActive = false;
    const preview = playingClip === 'preview';
    playingClip = '';
    if (preview && sessionMode === 'continuous') {
      setVoiceState(VOICE_STATES.PAUSED, '试听结束，点继续对话');
      return;
    }
    if (sessionMode === 'continuous') {
      if (wasFarewell) finishFarewell(sessionId, role);
      else scheduleResumeAfterSpeak(sessionId, role);
      return;
    }
    if (wasFarewell) {
      resting = true;
      setVoiceState(VOICE_STATES.IDLE, '晚安，团团休息啦，点一下就能叫醒我');
    } else {
      setVoiceState(VOICE_STATES.IDLE, '');
    }
  },
  onError: (info) => {
    home.dataset.realLip = 'false';
    activeTurnStage = '';
    const wasFarewell = turnFarewellActive;
    turnFarewellActive = false;
    const detail = info?.rawError || (info?.audioErrCode ? `e${info.audioErrCode}` : '');
    recordDiag('play', `${info?.code || 'playback-failed'}${detail ? ':' + detail : ''}`, null, true);
    if (playingClip) {
      playingClip = '';
      if (wasFarewell) finishFarewell(sessionId, role);
      else { setVoiceState(VOICE_STATES.IDLE, ''); toast('播放失败，请再点一次'); }
      return;
    }
    if (lastReplyForReplay && lastReplyForReplay.role === role) {
      lastReplyForReplay.needManualPlay = info?.code === 'autoplay-blocked';
      lastReplyForReplay.speakFailed = info?.code !== 'autoplay-blocked';
    }
    if (wasFarewell) {
      resting = true;
      setVoiceState(VOICE_STATES.IDLE, '晚安，团团休息啦，点一下就能叫醒我');
      return;
    }
    setVoiceState(
      VOICE_STATES.IDLE,
      info?.code === 'autoplay-blocked'
        ? '文字已显示在上方，点下方“点一下听回复”即可收听。'
        : '语音播报未成功，回复已保留在上方文字中，可点重试朗读。',
    );
    if (info?.code === 'autoplay-blocked') {
      toast('点下方「点一下听回复」即可听到团团声音');
    } else {
      toast('语音播报失败，可点「重试朗读」');
    }
  },
});

function translateVoiceApiError(status, code) {
  if (code === 'NO_SPEECH') return '没有听清有效说话，请靠近麦克风重试或改用打字。';
  if (code === 'AUDIO_TOO_LARGE' || code === 'AUDIO_TOO_LONG' || status === 413) {
    return '这段录音超过时长或体积上限，请简短一点再说。';
  }
  if (code === 'UNSUPPORTED_FORMAT' || code === 'INVALID_CONTAINER' || status === 415) {
    return '当前录音格式暂不支持云端识别，请改用打字。';
  }
  if (code === 'EVENT_CONFLICT' || status === 409) {
    return '这轮录音编号冲突，请重新按住再说一次。';
  }
  if (code === 'ROLE_BUSY' || code === 'RATE_LIMITED' || status === 429) {
    return '语音服务有点忙，请稍等两秒再重试。';
  }
  if (code === 'PROVIDER_UNAVAILABLE') {
    return '语音识别服务尚未配置，可先本地试听或改用打字。';
  }
  if (code === 'ASR_UPSTREAM_ERROR' || code === 'ASR_BAD_RESPONSE') {
    return '云端语音识别这次没返回结果（服务已开启），可点“重试转写”或改用打字。';
  }
  if (code === 'transcribe-failed') {
    return '语音识别连接中断（可能遇到服务重启或网络波动），可点“重试转写”或改用打字。';
  }
  if (status === 503) {
    return '语音识别服务暂时不可用，没有自动重发；可点“重试转写”或改用打字。';
  }
  if (code === 'UPSTREAM_TIMEOUT' || status === 504) {
    return '识别响应超时，没有自动重发；可点“重试转写”或改用打字。';
  }
  if (code === 'FORBIDDEN_REPLY' || status === 403) {
    return '当前角色无权播放该条回复。';
  }
  return '语音请求暂时没有成功，没有自动重发；可点重试或改用打字。';
}

function cancelActiveTurn({ silent = false, announce = false } = {}) {
  playingClip = '';
  const prevStage = activeTurnStage;
  turnToken += 1;
  activeTurnStage = '';
  turnFarewellActive = false;
  if (turnController) {
    try {
      turnController.abort();
    } catch {
      // Ignore abort errors.
    }
    turnController = null;
  }
  voicePlayer.stop();
  voice.stopSpeech();
  home.dataset.realLip = 'false';
  if (!silent && announce) {
    const msg =
      prevStage === 'thinking'
        ? '已取消等待与播报（若内容已到达服务器，不会自动撤销已提交内容）。'
        : '已取消本次语音识别。';
    setVoiceState(VOICE_STATES.IDLE, msg);
  }
}

let capabilityGeneration = 0;
let voiceReadyTask;
function ensureVoiceReady() {
  if (!voiceReadyTask) {
    voiceReadyTask = loadVoiceCapabilities().finally(() => { voiceReadyTask = null; });
  }
  return voiceReadyTask;
}
async function loadVoiceCapabilities() {
  const generation = ++capabilityGeneration;
  const timeout = new AbortController();
  const timer = setTimeout(() => timeout.abort(), 18000);
  try {
    const res = await fetch('/api/voice/capabilities', {
      method: 'POST',
      headers: buildAccountHeaders({ 'Content-Type': 'application/json' }),
      body: '{}',
      signal: timeout.signal,
    });
    if (generation !== capabilityGeneration) return;
    if (!res.ok) {
      recordDiag('capabilities', 'http-' + res.status, null, true);
      if (isFormalAccountMode() && (res.status === 401 || res.status === 409)) {
        const errBody = await res.json().catch(() => ({}));
        handleAuthSessionIssue(res.status, String(errBody?.detail || errBody?.code || ''));
      }
      serverVoiceCaps = { ...serverVoiceCaps, loaded: true, asrAvailable: false, ttsAvailable: false };
      syncVoiceUI();
      return;
    }
    const caps = await res.json();
    if (generation !== capabilityGeneration) return;
    serverVoiceCaps = {
      ...serverVoiceCaps,
      ...caps,
      loaded: true,
    };
    if (
      Array.isArray(caps.ttsVoices) &&
      caps.ttsVoices.length &&
      !caps.ttsVoices.some((v) => v.id === selectedTtsVoice)
    ) {
      selectedTtsVoice = caps.defaultVoice || caps.ttsVoices[0].id;
    }
    syncVoiceUI();
  } catch (error) {
    if (generation !== capabilityGeneration) return;
    recordDiag('capabilities', error.name || 'connection-error', null, true);
    serverVoiceCaps = { ...serverVoiceCaps, loaded: true, asrAvailable: false, ttsAvailable: false };
    syncVoiceUI();
  } finally {
    clearTimeout(timer);
  }
}

function openTranscriptReviewModal(initialText, eventId, reason = '') {
  setVoiceState(VOICE_STATES.REVIEWING, reason ? `请先核对：${reason}` : '请核对转写文字后再发送');
  const nodes = [];
  if (reason) {
    nodes.push(element('div', `核对原因：${reason}`, 'impact-box'));
  }
  nodes.push(element('p', '可以修改后再发给团团，或者试听原声、重录、放弃。', 'hint'));
  if (currentClipUrl) {
    nodes.push(
      btn('试听刚才的录音', () => {
        const audio = $('rec-audio');
        if (!audio || !currentClipUrl) return;
        audio.src = currentClipUrl;
        audio.play().catch?.(() => toast('请点一下屏幕后再试听'));
      }),
    );
  }
  nodes.push(
    btn('放弃并清空录音', () => {
      sheet.close();
      discardCurrentClip({ announce: true });
    }),
  );
  modal(
    '核对语音识别结果',
    nodes,
    (editedText) => {
      const checked = classifyUtterance(editedText);
      if (checked.kind === 'empty') {
        toast('文字为空，请补充或放弃');
        return;
      }
      if (checked.kind === 'confirm_required') {
        sheet.close();
        openConfirmVoiceOperation(checked);
        return;
      }
      sheet.close();
      submitTurnVoiceChat(checked.text, eventId, {
        farewell: checked.kind === 'farewell',
        releasedAt: currentClipReleasedAt || performance.now(),
        transcribedAt: performance.now(),
      });
    },
    '核对或修改识别出的文字…',
    2000,
    '确认发送',
  );
  $('input').value = initialText;
}

async function speakReplyViaBackend(replyEntry, { farewell = false, releasedAt = 0, replyReceivedAt = performance.now() } = {}) {
  const myToken = turnToken;
  const myRole = role;
  if (!replyEntry?.replyId || !serverVoiceCaps.ttsAvailable) {
    return false;
  }
  if (replyEntry.blob) {
    turnFarewellActive = farewell;
    return voicePlayer.playBlob(replyEntry.blob);
  }

  const controller = new AbortController();
  turnController = controller;
  const timeoutMs = location.port === '8443' ? 30000 : (serverVoiceCaps.timeouts?.speakMs || 15000);
  const tid = setTimeout(() => controller.abort(), timeoutMs);

  try {
    const res = await fetch('/api/voice/speak', {
      method: 'POST',
      headers: buildAccountHeaders({ 'Content-Type': 'application/json' }),
      body: JSON.stringify({
        role: myRole,
        event: replyEntry.eventId,
        reply_id: replyEntry.replyId,
        voice: selectedTtsVoice,
      }),
      signal: controller.signal,
    });
    clearTimeout(tid);
    if (turnController === controller) turnController = null;
    if (myToken !== turnToken || myRole !== role || tab !== 0 || document.hidden) {
      return false;
    }
    if (!res.ok) {
      let errCode = `http-${res.status}`;
      try {
        const body = await res.json();
        if (body?.detail || body?.code) errCode = body.detail || body.code;
      } catch {
        // Ignore JSON parse error
      }
      if (isFormalAccountMode() && (res.status === 401 || (res.status === 409 && (errCode === 'REFRESH_FAMILY' || errCode === 'SESSION_CHANGED')))) {
        handleAuthSessionIssue(res.status, errCode);
        return false;
      }
      recordDiag('speak', errCode, Math.round(performance.now() - replyReceivedAt), true);
      replyEntry.speakFailed = true;
      if (farewell) {
        resting = true;
        setVoiceState(VOICE_STATES.IDLE, '晚安，团团休息啦，点一下就能叫醒我');
      } else {
        setVoiceState(VOICE_STATES.IDLE, '语音合成暂时失败，文字已显示在上方，可点重试朗读。');
      }
      return false;
    }

    const blob = await res.blob();
    if (myToken !== turnToken || myRole !== role || tab !== 0 || document.hidden) {
      return false;
    }
    replyEntry.blob = blob;
    replyEntry.speakFailed = false;
    replyEntry.needManualPlay = false;

    const speakReadyAt = performance.now();
    const replyToSpeakStartMs = Math.max(0, Math.round(speakReadyAt - replyReceivedAt));
    const releaseToSpeakStartMs = releasedAt
      ? Math.max(0, Math.round(speakReadyAt - releasedAt))
      : null;
    if (voiceMetrics.last && voiceMetrics.last.eventId === replyEntry.eventId) {
      voiceMetrics.last.replyToSpeakStartMs = replyToSpeakStartMs;
      voiceMetrics.last.releaseToSpeakStartMs = releaseToSpeakStartMs;
    }
    recordDiag('speak', selectedTtsVoice + '/' + (blob.type || 'audio'), replyToSpeakStartMs, false);

    voice.stopSpeech();
    turnFarewellActive = farewell;
    return voicePlayer.playBlob(blob);
  } catch (err) {
    clearTimeout(tid);
    if (turnController === controller) turnController = null;
    if (myToken !== turnToken || myRole !== role) return false;
    const errCode = err?.name === 'AbortError' ? 'speak-timeout' : 'speak-network';
    recordDiag('speak', errCode, Math.round(performance.now() - replyReceivedAt), true);
    replyEntry.speakFailed = true;
    if (farewell) {
      resting = true;
      setVoiceState(VOICE_STATES.IDLE, '晚安，团团休息啦，点一下就能叫醒我');
    } else {
      setVoiceState(VOICE_STATES.IDLE, '语音朗读暂时不可用，文字已显示在上方。');
    }
    return false;
  }
}

async function replayLastReply() {
  if (!lastReplyForReplay || lastReplyForReplay.role !== role) return;
  const entry = lastReplyForReplay;
  if (entry.blob) {
    voice.stopSpeech();
    await voicePlayer.playBlob(entry.blob);
    return;
  }
  cancelActiveTurn({ silent: true });
  if (serverVoiceCaps.ttsAvailable && entry.replyId) {
    voicePlayer.prime();
    await speakReplyViaBackend(entry, { farewell: false, replyReceivedAt: performance.now() });
    return;
  }
  toast('团团音色暂不可用，请稍后重试');
}

async function submitTurnVoiceChat(text, eventId, { farewell = false, skipSkill = false, releasedAt = performance.now(), transcribedAt = performance.now() } = {}) {
  const myToken = ++turnToken;
  const myRole = role;
  activeTurnStage = 'thinking';
  turnFarewellActive = farewell;
  pending = true;
  version += 1;
  resting = false;

  const shouldCheckSkill =
    !skipSkill &&
    Boolean(
      familyUi?.skillStore?.getActiveHomeSkill?.() ||
        familyUi?.skillStore?.hasAcceptedSkills?.(),
    );
  if (shouldCheckSkill) {
    const handled = await tryHandleHomeSkill(text, {
      isFarewell: farewell,
      viaVoice: true,
      onFallbackChat: () =>
        submitTurnVoiceChat(text, eventId, { farewell, skipSkill: true, releasedAt, transcribedAt }),
    });
    if (handled) {
      if (myToken === turnToken && myRole === role) {
        pending = false;
        activeTurnStage = '';
        turnFarewellActive = false;
        discardCurrentClip();
        setVoiceState(VOICE_STATES.IDLE, '');
      }
      return;
    }
    if (myToken !== turnToken || myRole !== role) return;
  }

  const controller = new AbortController();
  turnController = controller;
  const timeoutMs = serverVoiceCaps.timeouts?.chatMs || REQUEST_TIMEOUT_MS;
  const tid = setTimeout(() => controller.abort(), timeoutMs);

  setVoiceState(
    VOICE_STATES.THINKING,
    farewell
      ? '收到啦，团团准备跟你说晚安…'
      : `你说：「${text.slice(0, 20)}${text.length > 20 ? '…' : ''}」`,
  );

  const reqStartAt = performance.now();
  try {
    const res = await postApi('voice', text, 0, eventId, controller.signal);
    clearTimeout(tid);
    if (turnController === controller) turnController = null;
    pending = false;

    if (myToken !== turnToken || myRole !== role || tab !== 0 || document.hidden) {
      return;
    }

    activeTurnStage = '';
    const replyReceivedAt = performance.now();
    const requestRoundTripMs = Math.max(0, Math.round(replyReceivedAt - reqStartAt));
    const recognitionToRequestMs = Math.max(0, Math.round(reqStartAt - transcribedAt));

    data = res;
    discardCurrentClip();
    chat.push([true, text], [false, data.reply]);
    say(data.reply, false, data.links || []);
    render();

    if (data.fallback) {
      toast('模型暂时没有回应，已用简短回复');
    }

    recordTurnMetric({
      eventId,
      recognitionToRequestMs,
      requestRoundTripMs,
      replyToSpeakStartMs: null,
      releaseToSpeakStartMs: null,
      ttsEnabled: Boolean(sound),
      farewell,
    });
    recordDiag('chat', 'ok', requestRoundTripMs, false);

    lastReplyForReplay = {
      role: myRole,
      eventId,
      replyId: data.reply_id || '',
      text: data.reply,
      blob: null,
      needManualPlay: false,
      speakFailed: false,
    };

    if (!sound && !userMuted && serverVoiceCaps.ttsAvailable && data.reply_id) {
      sound = true;
      renderAudio();
    }

    if (sound) {
      if (serverVoiceCaps.ttsAvailable && data.reply_id) {
        await speakReplyViaBackend(lastReplyForReplay, {
          farewell,
          releasedAt,
          replyReceivedAt,
        });
      } else if (farewell) {
        turnFarewellActive = false;
        resting = true;
        setVoiceState(VOICE_STATES.IDLE, '晚安，团团休息啦，点一下就能叫醒我');
      } else {
        setVoiceState(VOICE_STATES.IDLE, '');
      }
    } else if (farewell) {
      turnFarewellActive = false;
      resting = true;
      setVoiceState(VOICE_STATES.IDLE, '晚安，团团休息啦，点一下就能叫醒我');
    } else {
      setVoiceState(VOICE_STATES.IDLE, '');
    }
  } catch (err) {
    clearTimeout(tid);
    if (turnController === controller) turnController = null;
    pending = false;
    activeTurnStage = '';
    if (myToken !== turnToken || myRole !== role) return;

    if (farewell) {
      const localBye = '晚安，好好休息。';
      say(localBye, false);
      discardCurrentClip();
      if (sound && serverVoiceCaps.ttsAvailable) {
        playPreset('night');
      } else {
        turnFarewellActive = false;
        resting = true;
        setVoiceState(VOICE_STATES.IDLE, '晚安，团团休息啦，点一下就能叫醒我');
      }
      return;
    }

    turnFarewellActive = false;
    const isOffline = navigator.onLine === false;
    const isTimeout = err?.name === 'AbortError';
    const errCode = isOffline
      ? 'offline'
      : isTimeout
        ? 'chat-timeout'
        : err?.status
          ? `http-${err.status}`
          : 'chat-failed';
    const msg = isOffline
      ? '网络已断开（对话未发出），恢复网络后不会自动重发，可重新说话或打字。'
      : isTimeout
        ? '等待团团回复超时，没有自动重发。可以稍后再说或直接打字。'
        : '对话请求失败，没有自动重发。可以重试或直接打字。';
    setVoiceError(msg, {
      stage: 'chat',
      code: errCode,
      ms: Math.round(performance.now() - reqStartAt),
    });
  }
}

async function transcribeCurrentClip() {
  if (!currentClip || !serverVoiceCaps.asrAvailable || activeTurnStage === 'transcribing') return;
  const myToken = ++turnToken;
  const myRole = role;
  const clip = currentClip;
  clip.uploadAttempted = true;
  stopPreviewPlayback();
  $('rec-preview').hidden = true;
  const eventId = currentClipEventId || makeEventId();
  currentClipEventId = eventId;
  activeTurnStage = 'transcribing';

  const controller = new AbortController();
  turnController = controller;
  const timeoutMs = serverVoiceCaps.timeouts?.transcribeMs || 15000;
  const tid = setTimeout(() => controller.abort(), timeoutMs);

  setVoiceState(VOICE_STATES.TRANSCRIBING, '');
  voiceDiag.uploadStatus = 'uploading';
  const startedAt = performance.now();

  try {
    const res = await fetch('/api/voice/transcribe', {
      method: 'POST',
      headers: buildAccountHeaders({
        'Content-Type': clip.mimeType || 'audio/wav',
        'X-NHB-Role': String(myRole),
        'X-NHB-Event': eventId,
      }),
      body: clip.blob,
      signal: controller.signal,
    });
    clearTimeout(tid);
    if (turnController === controller) turnController = null;
    if (myToken !== turnToken || myRole !== role || tab !== 0 || document.hidden) {
      voiceDiag.uploadStatus = 'aborted';
      return;
    }
    activeTurnStage = '';

    if (!res.ok) {
      let errCode = `http-${res.status}`;
      try {
        const errBody = await res.json();
        if (errBody?.detail || errBody?.code) errCode = errBody.detail || errBody.code;
      } catch {
        // Ignore parse errors.
      }
      if (isFormalAccountMode() && (res.status === 401 || (res.status === 409 && (errCode === 'REFRESH_FAMILY' || errCode === 'SESSION_CHANGED')))) {
        voiceDiag.uploadStatus = sanitizeDiagToken(errCode, `http-${res.status}`);
        discardCurrentClip();
        handleAuthSessionIssue(res.status, errCode);
        return;
      }
      voiceDiag.uploadStatus = sanitizeDiagToken(errCode, `http-${res.status}`);
      const msg = translateVoiceApiError(res.status, errCode);
      if (errCode === 'NO_SPEECH') {
        discardCurrentClip();
      } else {
        renderRecPreview();
      }
      setVoiceError(msg, {
        stage: 'transcribe',
        code: errCode,
        ms: Math.round(performance.now() - startedAt),
      });
      return;
    }

    const body = await res.json();
    const transcribedAt = performance.now();
    recordDiag('transcribe', body.kind || 'ok', Math.round(transcribedAt - startedAt), false);

    const text = (body.text || '').trim();
    const frontVerdict = classifyUtterance(text);
    if (frontVerdict.kind === 'empty') {
      voiceDiag.uploadStatus = 'empty-speech';
      discardCurrentClip();
      setVoiceError('没有听清有效说话，请靠近麦克风再试一次。', {
        stage: 'transcribe',
        code: 'NO_SPEECH',
      });
      return;
    }
    voiceDiag.uploadStatus = 'ok';

    // Defense-in-depth: BOTH backend & frontend risk checks force review with zero chat POST
    if (body.kind === 'confirm_required' || frontVerdict.kind === 'confirm_required') {
      const merged =
        frontVerdict.kind === 'confirm_required'
          ? frontVerdict
          : {
              kind: 'confirm_required',
              text,
              category: body.category || '需要文字核对',
              impact: body.impact || '这句话可能触发操作或变更，请核对原文后手动执行。',
              suggestedAction: body.suggestedAction || 'manual',
            };
      discardCurrentClip();
      setVoiceState(VOICE_STATES.REVIEWING, '检测到需要确认的操作，未自动发送。');
      openConfirmVoiceOperation(merged);
      return;
    }

    if (alwaysReviewTranscript || body.review || clip.maxDurationReached) {
      const reason = clip.maxDurationReached
        ? '已达到 30 秒上限，请核对后再发'
        : body.reason || '';
      openTranscriptReviewModal(text, eventId, reason);
      return;
    }

    await submitTurnVoiceChat(text, eventId, {
      farewell: body.kind === 'farewell' || frontVerdict.kind === 'farewell',
      releasedAt: currentClipReleasedAt || startedAt,
      transcribedAt,
    });
  } catch (err) {
    clearTimeout(tid);
    if (turnController === controller) turnController = null;
    activeTurnStage = '';
    if (myToken !== turnToken || myRole !== role) return;
    const isOffline = navigator.onLine === false;
    const isTimeout = err?.name === 'AbortError';
    const errCode = isOffline ? 'offline' : isTimeout ? 'UPSTREAM_TIMEOUT' : 'transcribe-failed';
    voiceDiag.uploadStatus = isOffline ? 'offline' : isTimeout ? 'timeout' : 'network-error';
    renderRecPreview();
    setVoiceError(
      isOffline
        ? '网络已断开，录音暂未识别。恢复网络后点“重试转写”或改用打字。'
        : translateVoiceApiError(isTimeout ? 504 : 0, errCode),
      {
        stage: 'transcribe',
        code: errCode,
        ms: Math.round(performance.now() - startedAt),
      },
    );
  }
}

const recorder = createRecorder({
  limits:
    typeof window.__nhbRecorderLimits === 'object' && window.__nhbRecorderLimits
      ? window.__nhbRecorderLimits
      : RECORDER_LIMITS,
  onDiag: (diag) => {
    applyRecorderDiag(diag);
  },
  onState: (st, meta = {}) => {
    if (meta.diag) applyRecorderDiag(meta.diag);
    const hud = $('rec-hud');
    const slideTip = $('rec-slide-tip');
    if (st === RECORDER_STATES.PREPARING) {
      clearTimeout(toastTimer);
      $('notice').hidden = true;
      if (hud) hud.hidden = true;
      voiceDiag.uploadStatus = 'idle';
      setVoiceState(VOICE_STATES.PREPARING, '正在准备麦克风…');
      return;
    }
    if (st === RECORDER_STATES.RECORDING) {
      clearTimeout(toastTimer);
      $('notice').hidden = true;
      micPermissionGranted = true;
      voiceDiag.lastStartMs = meta.startMs ?? null;
      if (meta.mimeType) voiceDiag.lastRecordedMime = meta.mimeType;
      recordDiag('rec-start', `${meta.engine || 'rec'}:${meta.mimeType || 'recording'}`, meta.startMs ?? null, false);
      if (hud) hud.hidden = false;
      if (slideTip) {
        slideTip.hidden = recInputMode !== 'hold' || keyboardRecording;
        slideTip.textContent = inCancelZone ? '松手取消' : '上滑取消';
      }
      updateRecMeter(0, Boolean(meta.hasRealLevel));
      setVoiceState(
        VOICE_STATES.LISTENING,
        recInputMode === 'hold' && !keyboardRecording
          ? '正在倾听你说话…'
          : '正在录音，再点一下结束，或点取消',
      );
      return;
    }
    if (st === RECORDER_STATES.STOPPING) {
      if (hud) hud.hidden = true;
      inCancelZone = false;
      setVoiceState(VOICE_STATES.THINKING, '');
      return;
    }
    if (st === RECORDER_STATES.IDLE) {
      if (hud) hud.hidden = true;
      inCancelZone = false;
      activePointerId = null;
      keyboardRecording = false;
      if (!legacyVoiceMode && !meta.firstGrantCompleted && !meta.cancelled && voiceState !== VOICE_STATES.ERROR) {
        setVoiceState(VOICE_STATES.IDLE, resting ? '晚安，团团休息啦，点一下就能叫醒我' : '');
      } else {
        syncVoiceUI();
      }
      return;
    }
    if (st === RECORDER_STATES.READY) {
      if (hud) hud.hidden = true;
      inCancelZone = false;
      activePointerId = null;
      keyboardRecording = false;
      syncVoiceUI();
    }
  },
  onLevel: (level, { real }) => {
    updateRecMeter(level, real);
  },
  onTick: (elapsedMs, maxMs) => {
    const timerEl = $('rec-timer');
    if (timerEl) {
      timerEl.textContent = `${formatDuration(elapsedMs)} / ${formatDuration(maxMs)}`;
    }
  },
  onFirstGrant: (meta) => {
    micPermissionGranted = true;
    activePointerId = null;
    inCancelZone = false;
    keyboardRecording = false;
    recordDiag('permission', 'first-grant-rehold', meta?.elapsedMs ?? null, false);
    setVoiceState(
      VOICE_STATES.IDLE,
      recInputMode === 'hold'
        ? '麦克风已允许，请重新按住说话。'
        : '麦克风已允许，请再点一下开始说话。',
    );
  },
  onReady: (clip) => {
    if (clip.diag) applyRecorderDiag(clip.diag);
    discardCurrentClip();
    currentClip = { ...clip, cloudReadyAtCapture: serverVoiceCaps.asrAvailable };
    currentClipEventId = makeEventId();
    currentClipReleasedAt = performance.now();
    currentClipUrl = URL.createObjectURL(clip.blob);
    voiceDiag.lastRecordedMime = clip.mimeType;
    voiceDiag.lastRecordedDurationMs = clip.durationMs;
    voiceDiag.lastRecordedBytes = clip.size;
    recordDiag(
      'rec-ready',
      clip.fallbackTriggered
        ? `fb:${clip.fallbackReason || 'pcm'}:${clip.mimeType}`
        : `${clip.engineUsed || 'rec'}:${clip.mimeType}`,
      clip.durationMs,
      false,
    );
    if (serverVoiceCaps.asrAvailable && !legacyVoiceMode) {
      transcribeCurrentClip();
      return;
    }
    setVoiceState(
      VOICE_STATES.IDLE,
      clip.maxDurationReached
        ? '已达到 30 秒上限并自动停止，请先试听或丢弃。'
        : clip.fallbackTriggered
          ? '已自动切换备用 WAV 录音，可先试听或丢弃。'
          : '',
    );
    renderRecPreview();
  },
  onCancel: ({ reason } = {}) => {
    activePointerId = null;
    inCancelZone = false;
    keyboardRecording = false;
    const hud = $('rec-hud');
    if (hud) hud.hidden = true;
    recordDiag('rec-cancel', reason || 'cancelled', null, false);
    const msg =
      reason === 'slide-cancel'
        ? '已上滑取消本次录音。'
        : reason === 'released-while-preparing'
          ? '松手太快，已取消本次录音。'
          : reason === 'pointer-cancel' || reason === 'lost-pointer-capture'
            ? '手势被中断，已取消本次录音，未保存或发送。'
            : reason === 'background'
              ? '切到后台，已停止录音并释放麦克风。'
              : '已取消本次录音。';
    if (reason !== 'switch-to-legacy' && reason !== 'role-switch' && reason !== 'navigate') {
      setVoiceState(VOICE_STATES.IDLE, msg);
    } else {
      syncVoiceUI();
    }
  },
  onError: (info) => {
    if (info?.diag) applyRecorderDiag(info.diag);
    activePointerId = null;
    inCancelZone = false;
    keyboardRecording = false;
    const hud = $('rec-hud');
    if (hud) hud.hidden = true;
    setVoiceError(info.message || '录音失败，请重试或改用打字。', {
      stage: info.stage || 'recording',
      code: info.code || 'recorder-failed',
      ms: info.elapsedMs ?? null,
    });
  },
});

function showRecDisclosure(onAccepted) {
  modal('开启真实录音前的小说明', [
    element('p', '麦克风只在你明确按住或点按按钮时打开，绝不会在后台常听。'),
    element(
      'p',
      '云端识别可用时，结束录音会自动上传音频转成文字。普通对话会提交给对话模型，开启朗读后，回复文字会交给语音合成服务。请勿录入敏感信息。',
      'hint',
    ),
    element(
      'p',
      '按住时上滑取消不会上传。未连上转写服务时，录音只留在本页，点“连接并转写”才会提交。可以在设置里开启每次核对文字。',
      'hint',
    ),
    element(
      'p',
      '首次允许系统麦克风权限后，页面会请你重新按住或点按再开始录，不会在权限弹窗关闭后擅自开录。',
      'hint',
    ),
    btn(
      '我知道了，开启录音',
      () => {
        recNoticeAccepted = true;
        writeFlag(REC_NOTICE_KEY, true);
        sheet.close();
        if (typeof onAccepted === 'function') {
          onAccepted();
        }
      },
      'primary',
    ),
    btn('先用键盘打字', () => {
      sheet.close();
      compose();
    }),
  ]);
}

function beginRecorderGesture({ requireReholdOnFirstGrant = true } = {}) {
  if (pending || legacyVoiceMode) return;
  if (sessionMode !== 'off') {
    endContinuous('');
  }
  cancelActiveTurn({ silent: true });
  discardCurrentClip();
  resting = false;
  recorder.start({
    requireReholdOnFirstGrant,
    hadPriorGrant: micPermissionGranted,
  });
}

function setRecInputMode(nextMode) {
  if (recorder.isActive()) {
    recorder.cancel('mode-switch');
  }
  recInputMode = nextMode === 'tap' ? 'tap' : 'hold';
  writeString(REC_INPUT_MODE_KEY, recInputMode);
  toast(recInputMode === 'tap' ? '已切换为点按说话（点一下开始，再点结束）' : '已切换为按住说话');
  render();
}

const pttBtn = $('ptt-btn');
if (pttBtn) {
  pttBtn.addEventListener('contextmenu', (e) => e.preventDefault());

  pttBtn.addEventListener('pointerdown', (e) => {
    if (legacyVoiceMode || pending) return;
    if (recInputMode !== 'hold') return;
    if (e.pointerType === 'mouse' && e.button !== 0) return;
    if (activePointerId !== null || recorder.isActive()) return;

    e.preventDefault();
    if (!recNoticeAccepted) {
      showRecDisclosure(() => {
        setVoiceState(VOICE_STATES.IDLE, '已开启录音功能，现在按住下方按钮即可试录。');
      });
      return;
    }

    const support = probeRecorderSupport();
    if (!support.supported) {
      setVoiceError(support.unavailableMessage, {
        stage: 'capability',
        code: support.unavailableCode || 'recorder-unsupported',
      });
      return;
    }

    keyboardRecording = false;
    activePointerId = e.pointerId;
    pointerStartY = e.clientY;
    inCancelZone = false;
    pointerEndedNormally = false;
    try {
      pttBtn.setPointerCapture?.(e.pointerId);
    } catch {
      // Some environments do not support pointer capture on synthetic events.
    }
    // Do NOT call voicePlayer.prime() right before getUserMedia(): on iOS Safari it competes
    // for AVAudioSession and is immediately paused by beginRecorderGesture().
    beginRecorderGesture({ requireReholdOnFirstGrant: true });
  });

  pttBtn.addEventListener('pointermove', (e) => {
    if (legacyVoiceMode || recInputMode !== 'hold') return;
    if (e.pointerId !== activePointerId) return;
    if (!recorder.isPreparing() && !recorder.isRecording()) return;

    const dy = e.clientY - pointerStartY;
    if (!inCancelZone && dy <= -SLIDE_CANCEL_THRESHOLD_PX) {
      inCancelZone = true;
      const tip = $('rec-slide-tip');
      if (tip) tip.textContent = '松手取消';
      setVoiceState(VOICE_STATES.LISTENING, '松手取消本次录音，下滑可继续录');
    } else if (inCancelZone && dy > -SLIDE_RESUME_THRESHOLD_PX) {
      inCancelZone = false;
      const tip = $('rec-slide-tip');
      if (tip) tip.textContent = '上滑取消';
      setVoiceState(VOICE_STATES.LISTENING, '正在录音，松手完成，上滑取消');
    }
  });

  pttBtn.addEventListener('pointerup', (e) => {
    if (legacyVoiceMode || recInputMode !== 'hold') return;
    if (e.pointerId !== activePointerId) return;

    pointerEndedNormally = true;
    const shouldCancel = inCancelZone;
    activePointerId = null;
    inCancelZone = false;
    try {
      if (pttBtn.hasPointerCapture?.(e.pointerId)) {
        pttBtn.releasePointerCapture(e.pointerId);
      }
    } catch {
      // Ignore pointer capture release errors.
    }

    if (shouldCancel) {
      recorder.cancel('slide-cancel');
    } else {
      // Stop and disconnect microphone capture graph BEFORE unlocking unmuted playback for the reply.
      recorder.stop('user-release');
      if (serverVoiceCaps.ttsAvailable) voicePlayer.prime();
    }
  });

  pttBtn.addEventListener('pointercancel', (e) => {
    if (e.pointerId !== activePointerId) return;
    activePointerId = null;
    inCancelZone = false;
    pointerEndedNormally = false;
    recorder.cancel('pointer-cancel');
  });

  pttBtn.addEventListener('lostpointercapture', () => {
    if (pointerEndedNormally) {
      pointerEndedNormally = false;
      return;
    }
    if (activePointerId !== null && (recorder.isPreparing() || recorder.isRecording())) {
      activePointerId = null;
      inCancelZone = false;
      recorder.cancel('lost-pointer-capture');
    }
  });

  pttBtn.addEventListener('click', (e) => {
    if (legacyVoiceMode || pending) return;
    if (recInputMode !== 'tap') return;
    // Ignore click if triggered by keyboard handler while already managed
    e.preventDefault();
    if (!recNoticeAccepted) {
      showRecDisclosure(() => {
        setVoiceState(VOICE_STATES.IDLE, '已开启录音功能，点一下下方按钮即可开始录。');
      });
      return;
    }
    if (recorder.isPreparing()) {
      recorder.cancel('tap-cancel');
      return;
    }
    if (recorder.isRecording()) {
      recorder.stop('user-tap-stop');
      if (serverVoiceCaps.ttsAvailable) voicePlayer.prime();
      return;
    }
    const support = probeRecorderSupport();
    if (!support.supported) {
      setVoiceError(support.unavailableMessage, {
        stage: 'capability',
        code: support.unavailableCode || 'recorder-unsupported',
      });
      return;
    }
    keyboardRecording = false;
    beginRecorderGesture({ requireReholdOnFirstGrant: true });
  });

  pttBtn.addEventListener('keydown', (e) => {
    if (legacyVoiceMode || pending || recInputMode !== 'hold') return;
    if ((e.key !== 'Enter' && e.key !== ' ') || e.repeat) return;
    e.preventDefault();
    if (!recNoticeAccepted) {
      showRecDisclosure(() => {
        setVoiceState(VOICE_STATES.IDLE, '已开启录音功能，按回车或空格即可开始录音。');
      });
      return;
    }
    if (recorder.isPreparing()) {
      recorder.cancel('keyboard-cancel');
      return;
    }
    if (recorder.isRecording()) {
      recorder.stop('keyboard-stop');
      return;
    }
    const support = probeRecorderSupport();
    if (!support.supported) {
      setVoiceError(support.unavailableMessage, {
        stage: 'capability',
        code: support.unavailableCode || 'recorder-unsupported',
      });
      return;
    }
    keyboardRecording = true;
    beginRecorderGesture({ requireReholdOnFirstGrant: true });
  });
}

$('rec-cancel').onclick = () => {
  recorder.cancel('button-cancel');
};

$('type').innerHTML = icon('type');
$('type').onclick = () => {
  resting = false;
  if (recorder.isActive()) {
    recorder.cancel('switch-to-type');
  }
  stopPreviewPlayback();
  if (sessionMode === 'continuous') {
    pauseContinuous('正在用键盘打字，语音倾听已暂停。');
  } else {
    voice.cancel();
    sessionMode = 'off';
    setVoiceState(VOICE_STATES.IDLE, '');
  }
  compose();
};

$('history').innerHTML = icon('history');
$('history').onclick = () => {
  if (recorder.isActive()) {
    recorder.cancel('open-history');
  }
  stopPreviewPlayback();
  if (sessionMode === 'continuous') {
    pauseContinuous('正在查看本次对话，语音倾听已暂停。');
  } else {
    voice.cancel();
  }
  modal(
    '本次对话',
    chat.length
      ? chat.slice(-20).map(([mine, t]) => element('p', t, mine ? 'chat mine' : 'chat'))
      : [
          element(
            'p',
            isFormalAccountMode()
              ? '聊过的话会暂时留在这里，退出登录或刷新后清空。'
              : '聊过的话会暂时留在这里，切换角色或刷新后清空。',
          ),
        ],
  );
  $('content').scrollTop = $('content').scrollHeight;
  sheet.scrollTop = sheet.scrollHeight;
};

$('convo').onclick = requestStartContinuous;

$('convo-ctrl').onclick = () => {
  if (sessionMode !== 'continuous') return;
  if (voiceState === VOICE_STATES.LISTENING || voiceState === VOICE_STATES.SPEAKING) {
    pauseContinuous('已暂停倾听，点“继续对话”接着聊。');
    return;
  }
  if (voiceState === VOICE_STATES.PAUSED || voiceState === VOICE_STATES.ERROR) {
    consecutiveSilent = 0;
    voicePlayer.prime();
    beginListening({ auto: false });
  }
};

$('convo-end').onclick = () => {
  if (farewellInProgress) {
    endContinuous('晚安，团团休息啦，点一下就能叫醒我', { keepResting: true });
    resting = true;
    syncVoiceUI();
    return;
  }
  endContinuous('已结束连续对话，随时可以再来聊。');
};

$('mic').onclick = () => {
  if (sessionMode === 'single' && voiceState === VOICE_STATES.PREPARING) {
    sessionMode = 'off';
    voice.cancel();
    setVoiceState(VOICE_STATES.IDLE, '');
    return;
  }
  if (sessionMode === 'single' && voiceState === VOICE_STATES.LISTENING) {
    voice.stop();
    return;
  }
  if (!voice.supported) {
    setVoiceError('当前浏览器不支持语音识别，请先打字。', {
      stage: 'capability',
      code: 'unsupported',
    });
    compose('', false, [element('p', '浏览器不支持语音识别，请先打字。', 'hint')]);
    return;
  }
  if (!voiceNoticeAccepted) {
    showVoiceDisclosure(startSingleVoice);
    return;
  }
  startSingleVoice();
};

renderAudio();
$('audio').onclick = async () => {
  if (!sound && !serverVoiceCaps.ttsAvailable) {
    voicePlayer.prime();
    await ensureVoiceReady();
    if (sound || document.hidden) return;
    if (!serverVoiceCaps.ttsAvailable) return toast('音色连接未成功，点击重试');
  }
  sound = !sound;
  writeString(SOUND_KEY, sound ? '1' : '0');
  userMuted = !sound;
  renderAudio();
  if (sound) {
    if (serverVoiceCaps.ttsAvailable) {
      if (sessionMode === 'off') {
        if (lastReplyForReplay && lastReplyForReplay.role === role && lastReplyForReplay.replyId) {
          replayLastReply();
        } else {
          playPreset('preview');
        }
      } else {
        voicePlayer.prime();
        toast('已开启自动朗读');
      }
    }
  } else {
    if (!turnFarewellActive && activeTurnStage !== 'thinking' && activeTurnStage !== 'transcribing') {
      cancelActiveTurn({ silent: true });
    }
    if (farewellInProgress || turnFarewellActive) {
      cancelActiveTurn({ silent: true });
      endContinuous('晚安，团团休息啦，点一下就能叫醒我', { keepResting: true });
      resting = true;
      syncVoiceUI();
    } else if (sessionMode === 'continuous' && voiceState === VOICE_STATES.SPEAKING) {
      pauseContinuous('已关闭朗读，回复保留在上方文字中，点“继续对话”接着说。');
    } else if (voiceState === VOICE_STATES.SPEAKING) {
      cancelActiveTurn({ silent: true });
      setVoiceState(VOICE_STATES.IDLE, resting ? '晚安，团团休息啦，点一下就能叫醒我' : '');
    }
  }
};

const pawMotions = new Map();
function reactToTouch(e) {
  const box = $('scene').getBoundingClientRect();
  const x = e.detail ? (e.clientX - box.left) * 1086 / box.width : 540;
  const y = e.detail ? (e.clientY - box.top) * 1448 / box.height : 810;
  const part = y >= 1125 ? (x < 595 ? 'kick-paw' : 'other-paw')
    : x > 748 && y > 760 ? 'wave-paw'
    : x < 552 && y > 993 ? 'front-paw' : 'head';
  for (const motion of pawMotions.values()) motion.cancel();
  pawMotions.clear();
  if (reducedMotion || matchMedia('(prefers-reduced-motion: reduce)').matches) return;
  function swing(id, peak, rebound, delay) {
    const lead = part === id;
    const node = $(id);
    const start = getComputedStyle(node).transform;
    const motion = node.animate([
      {transform:start}, {transform:peak, offset:.28}, {transform:rebound, offset:.48},
      {transform:peak, offset:.68}, {transform:'none'},
    ], {duration:lead ? 1050 : 850, delay:lead ? 0 : delay, easing:'ease-in-out'});
    pawMotions.set(id, motion);
  }
  const big = id => part === id || part === 'head';
  swing('wave-paw', 'rotate(' + (big('wave-paw') ? 42 : 17) + 'deg) scale(1.09)', 'rotate(-4deg)', 65);
  swing('front-paw', 'rotate(' + (big('front-paw') ? -38 : -14) + 'deg) scale(1.1)', 'rotate(4deg)', 125);
  for (const [id, direction] of [['kick-paw', -1], ['other-paw', 1]]) {
    const lift = big(id) ? 43 : 17;
    swing(id, `translate(${direction*13}px,-${lift}px) rotate(${direction*24}deg) scale(1.17)`, 'scale(1.06,.92)', direction < 0 ? 10 : 165);
  }
}

$('bun').onclick = (e) => {
  e.stopPropagation();
  if (!$('scene').classList.contains('rig-ready')) reactToTouch(e);
  if (voiceState === VOICE_STATES.THINKING || voiceState === VOICE_STATES.TRANSCRIBING) return;
  if (recorder.isActive()) {
    animatePet('nudge');
    return;
  }
  // A pet gesture never grants microphone intent, even during automatic resume.
  if (sessionMode === 'continuous') {
    pauseContinuous('摸摸团团，已暂停倾听。点继续对话再开麦。');
    animatePet('hop');
    return;
  }
  if (voiceState === VOICE_STATES.SPEAKING || playingClip || turnFarewellActive) {
    cancelActiveTurn({ silent: true });
    setVoiceState(VOICE_STATES.IDLE, '');
    animatePet('squish');
    return;
  }
  if (resting) {
    resting = false;
    setVoiceState(VOICE_STATES.IDLE, '');
    animatePet('wake');
    say('嗯～伸个懒腰，我醒啦，随时可以和我聊天。', false);
    if (sound && voiceState === VOICE_STATES.IDLE) {
      playPreset('wake');
    }
    return;
  }
  const idx = pet++;
  animatePet(PET_STYLES[idx % PET_STYLES.length]);
  const lineText = PET_LINES[idx % PET_LINES.length];
  say(lineText, false);
  if (sound && voiceState === VOICE_STATES.IDLE) {
    playPreset('pet' + (idx % PET_LINES.length));
  }
};

async function refresh() {
  if (isFormalAccountMode() && (!authStore.state.authenticated || !authStore.state.family)) return;
  const n = ++version;
  try {
    const res = await postApi('state');
    if (n !== version || pending) return;
    data = res;
    render();
  } catch (err) {
    if (isFormalAccountMode() && (err?.status === 401 || (err?.status === 409 && (err?.code === 'REFRESH_FAMILY' || err?.code === 'SESSION_CHANGED')))) {
      return;
    }
    if (n === version) toast('小屋暂时离线，恢复连接后再试。');
  }
}

async function run(action, text, item, done) {
  if (pending) return;
  if (playingClip || voiceState === VOICE_STATES.SPEAKING) cancelActiveTurn({ silent: true });
  const myRole = role;
  const myVersion = ++version;
  const eventId = makeEventId();
  pending = true;
  clearResumeTimer();
  voice.cancel();
  if (sessionMode === 'single') sessionMode = 'off';
  setVoiceState(VOICE_STATES.THINKING, '');
  try {
    const res = await postApi(action, text, item, eventId);
    if (myRole !== role || myVersion !== version) return;
    data = res;
    done(eventId);
    render();
  } catch {
    if (myRole !== role || myVersion !== version) return;
    say('没连上小屋，稍后再试一下吧。', false);
    if (sheet.open) $('content').prepend(element('p', '未能确认结果，请先刷新查看。'));
    else toast('未能确认结果，请刷新查看。');
  } finally {
    if (myRole === role && myVersion === version) {
      pending = false;
      if (voiceState === VOICE_STATES.THINKING) {
        setVoiceState(VOICE_STATES.IDLE, resting ? '晚安，团团休息啦，点一下就能叫醒我' : '');
      } else {
        syncVoiceUI();
      }
    }
  }
}

async function tryHandleHomeSkill(rawText, { isFarewell = false, viaVoice = false, onFallbackChat = null } = {}) {
  const text = typeof rawText === 'string' ? rawText.trim() : '';
  if (!text || !familyUi?.skillStore) return false;
  const myRole = role;
  const activeSkill = familyUi.skillStore.getActiveHomeSkill();
  if (activeSkill) {
    if (isFarewell || isSkillStopText(text)) {
      await familyUi.skillStore.runAction(activeSkill.skill_id, 'stop');
      if (myRole !== role) return true;
      if (isFarewell) return false;
      say(`好的，已退出「${activeSkill.definition.name}」，随时可以照常聊天。`, !viaVoice);
      render();
      return true;
    }
    if (activeSkill.progress === 'running') {
      const res = await familyUi.skillStore.runAction(activeSkill.skill_id, 'reply', { text });
      if (myRole !== role || res.stale) return true;
      if (res.ok && res.skill) {
        const msg = res.skill.result || res.skill.question || '收到啦。';
        say(msg, !viaVoice);
        render();
        return true;
      }
      toast(res.message || '技能回答未能提交，可点退出或重试');
      return true;
    }
  }

  if (isFarewell || isSkillStopText(text)) return false;
  if (/^(?:忘[记掉]|更正|记住|教给全家|来玩声音照片|我猜|揭晓)/.test(text)) return false;
  if (classifyUtterance(text).kind !== 'chat') return false;

  const matched = await familyUi.skillStore.matchText(text);
  if (myRole !== role || matched.stale) return true;
  if (matched.exit || !matched.ok || !matched.skills.length) return false;

  if (matched.skills.length === 1) {
    const target = matched.skills[0];
    const act = target.progress === 'paused' ? 'resume' : 'start';
    const started = await familyUi.skillStore.runAction(target.skill_id, act, { skillSnapshot: target });
    if (myRole !== role || started.stale) return true;
    if (started.ok && started.skill) {
      say(started.skill.question || `已启动「${started.skill.definition.name}」`, !viaVoice);
      render();
      return true;
    }
    return false;
  }

  // Multiple accepted skills match -> ask user explicitly, never auto-execute
  const nodes = [
    element('p', '找到多个已接受的技能，要启动哪一个？技能回答不会写入普通聊天记录。', 'hint'),
    ...matched.skills.map((sk) => {
      const b = btn(
        `启动「${sk.definition.name}」（触发：${sk.definition.trigger}）`,
        async () => {
          sheet.close();
          const act = sk.progress === 'paused' ? 'resume' : 'start';
          const started = await familyUi.skillStore.runAction(sk.skill_id, act, { skillSnapshot: sk });
          if (started.ok && started.skill) {
            say(started.skill.question || `已启动「${started.skill.definition.name}」`, true);
            render();
          } else if (started.message) {
            toast(started.message);
          }
        },
        'primary',
      );
      b.dataset.pickSkill = sk.skill_id;
      return b;
    }),
    btn(
      '都不启动，照常聊天',
      () => {
        sheet.close();
        if (typeof onFallbackChat === 'function') onFallbackChat();
      },
      'option',
    ),
  ];
  modal('选择要启动的技能', nodes);
  return true;
}

function talk(t, action = 'talk', { skipSkill = false } = {}) {
  if (pending) return;
  const isFarewell = classifyUtterance(t).kind === 'farewell';
  resting = false;
  if (sessionMode === 'continuous') {
    endContinuous('');
  }
  sheet.close();
  tab = 0;
  render();
  const shouldCheckSkill =
    !skipSkill &&
    Boolean(
      familyUi?.skillStore?.getActiveHomeSkill?.() ||
        familyUi?.skillStore?.hasAcceptedSkills?.(),
    );
  if (shouldCheckSkill) {
    const myRole = role;
    const myVersion = ++version;
    pending = true;
    tryHandleHomeSkill(t, {
      isFarewell,
      viaVoice: false,
      onFallbackChat: () => talk(t, action, { skipSkill: true }),
    })
      .then((handled) => {
        if (myRole !== role || myVersion !== version) return;
        pending = false;
        if (handled) {
          render();
          return;
        }
        run(action, t, 0, (eventId) => {
          if (/^忘[记掉]|^更正/.test(t)) chat = [];
          else chat.push([true, t], [false, data.reply]);
          if (isFarewell) {
            resting = true;
          }
          if (data.reply) {
            lastReplyForReplay = {
              role: myRole,
              eventId,
              replyId: data.reply_id || '',
              text: data.reply,
              blob: null,
              needManualPlay: false,
              speakFailed: false,
            };
          }
          if (sound && serverVoiceCaps.ttsAvailable && data.reply_id) {
            say(data.reply, false, data.links || []);
            speakReplyViaBackend(lastReplyForReplay, {
              farewell: isFarewell,
              replyReceivedAt: performance.now(),
            });
          } else {
            say(data.reply, true, data.links || []);
          }
          if (data.fallback) toast('模型暂时没有回应，已用简短回复');
        });
      })
      .catch(() => {
        if (myRole !== role || myVersion !== version) return;
        pending = false;
        talk(t, action, { skipSkill: true });
      });
    return;
  }
  const myRoleForTalk = role;
  run(action, t, 0, (eventId) => {
    if (/^忘[记掉]|^更正/.test(t)) chat = [];
    else chat.push([true, t], [false, data.reply]);
    if (isFarewell) {
      resting = true;
    }
    if (data.reply) {
      lastReplyForReplay = {
        role: myRoleForTalk,
        eventId,
        replyId: data.reply_id || '',
        text: data.reply,
        blob: null,
        needManualPlay: false,
        speakFailed: false,
      };
    }
    if (sound && serverVoiceCaps.ttsAvailable && data.reply_id) {
      say(data.reply, false, data.links || []);
      speakReplyViaBackend(lastReplyForReplay, {
        farewell: isFarewell,
        replyReceivedAt: performance.now(),
      });
    } else {
      say(data.reply, true, data.links || []);
    }
    if (data.fallback) toast('模型暂时没有回应，已用简短回复');
  });
}

function switchRole(i) {
  if (isFormalAccountMode()) return;
  cancelActiveTurn({ silent: true });
  recorder.cancel('role-switch');
  discardCurrentClip();
  lastReplyForReplay = null;
  setReplyLinks([]);
  complexChat?.reset();
  previewHatStrokes = null;
  localHats = [];
  equippedHatId = null;
  equippedHat = null;
  familyUi?.revokeAllMedia();
  endContinuous('');
  role = i;
  familyUi?.resetForRole(i);
  sessionStorage.setItem('role', String(i));
  chat = [];
  data = null;
  sheet.close();
  tab = 0;
  pet = 0;
  resting = false;
  sound = readString(SOUND_KEY) !== '0';
  userMuted = !sound;
  lastFailedTurn = null;
  lastSubmittedRecSession = -1;
  renderAudio();
  syncBunHatOverlay();
  greet();
  render();
  refresh();
  loadRoleHats();
  familyUi.refreshAll();
  complexChat?.syncJobs?.();
}

function choose() {
  if (isFormalAccountMode()) {
    openAccountSettingsModal();
    return;
  }
  if (!data) refresh();
  if (recorder.isActive()) {
    recorder.cancel('open-menu');
  }
  stopPreviewPlayback();
  if (sessionMode === 'continuous') {
    pauseContinuous('正在切换菜单，语音倾听已暂停。');
  } else {
    voice.cancel();
  }
  const members = data?.members || ['小满', '王奶奶', '爸爸'];
  modal('角色与设置', [
    element(
      'p',
      data
        ? '这是同一台设备上的虚构家庭，三个角色都可切换。与微信私聊分开，请只用虚构信息。'
        : '正在连接小屋，你可以先切换演示角色或展开下方语音诊断。',
      'hint',
    ),
    ...members.map((name, i) => {
      const b = btn(name, () => switchRole(i));
      b.prepend(avatar(i));
      b.setAttribute('aria-current', i === role ? 'true' : 'false');
      return b;
    }),
    buildDiagnosticDetails({
      open: false,
      onCleared: () => {
        choose();
        const diagEl = $('voice-diag');
        if (diagEl) diagEl.open = true;
      },
    }),
    (() => {
      const modeBtn = btn(
        recInputMode === 'tap'
          ? '说话方式：点按说话（老人模式，点此切按住）'
          : '说话方式：按住说话（点此切老人点按模式）',
        () => {
          setRecInputMode(recInputMode === 'tap' ? 'hold' : 'tap');
          choose();
        },
      );
      modeBtn.setAttribute('aria-pressed', recInputMode === 'tap' ? 'true' : 'false');
      return modeBtn;
    })(),
    (() => {
      const revBtn = btn(
        alwaysReviewTranscript
          ? '语音发送方式：松手先核对文字'
          : '语音发送方式：普通句松开发送（高风险仍拦截）',
        () => {
          alwaysReviewTranscript = !alwaysReviewTranscript;
          writeFlag(REC_ALWAYS_REVIEW_KEY, alwaysReviewTranscript);
          syncVoiceUI();
          toast(alwaysReviewTranscript ? '已切换为松手先核对文字' : '普通聊天已开启松开发送');
          choose();
        },
      );
      revBtn.setAttribute('aria-pressed', alwaysReviewTranscript ? 'true' : 'false');
      return revBtn;
    })(),
    (() => {
      const voices = serverVoiceCaps.ttsVoices || [];
      const cur = voices.find((v) => v.id === selectedTtsVoice) || voices[0];
      const vBtn = btn(
        `团团音色：${cur ? cur.label : '默认音色'}`,
        () => {
          if (!voices.length) return;
          const idx = voices.findIndex((v) => v.id === selectedTtsVoice);
          const next = voices[(idx + 1) % voices.length];
          cancelActiveTurn({ silent: true });
          selectedTtsVoice = next.id;
          writeString(TTS_VOICE_KEY, selectedTtsVoice);
          if (lastReplyForReplay) lastReplyForReplay.blob = null;
          toast(`已切换音色：${next.label}`);
          choose();
        },
      );
      return vBtn;
    })(),
    btn('试听当前音色', () => playPreset('preview')),
    btn('查看我的个人记忆', () => (data ? personal() : refresh())),
    (() => {
      const motionBtn = btn(
        reducedMotion ? '减少动态效果：已开启' : '减少动态效果：已关闭',
        () => {
          reducedMotion = !reducedMotion;
          writeFlag(REDUCED_MOTION_KEY, reducedMotion);
          applyReducedMotion();
          toast(reducedMotion ? '已开启减少动态效果' : '已恢复灵活动态效果');
          choose();
        },
      );
      motionBtn.setAttribute('aria-pressed', reducedMotion ? 'true' : 'false');
      return motionBtn;
    })(),
    (() => {
      const legacyBtn = btn(
        legacyVoiceMode ? '旧版连续对话（实验）：已开启' : '旧版连续对话（实验）：已关闭',
        () => {
          recorder.cancel('toggle-legacy');
          discardCurrentClip();
          endContinuous('');
          legacyVoiceMode = !legacyVoiceMode;
          writeFlag(LEGACY_VOICE_KEY, legacyVoiceMode);
          render();
          toast(legacyVoiceMode ? '已切到旧版连续对话（实验模式）' : '已回到默认按住/点按说话模式');
          choose();
        },
      );
      legacyBtn.setAttribute('aria-pressed', legacyVoiceMode ? 'true' : 'false');
      return legacyBtn;
    })(),
    btn('安装到桌面', async () => {
      if (install) {
        const prompt = install;
        install = null;
        sheet.close();
        await prompt.prompt();
        return;
      }
      modal('安装到桌面', [
        element(
          'p',
          '如果浏览器菜单提供“安装应用”或“添加到主屏幕”，可从那里添加。当前演示服务仅限本机，聊天时需要保持服务运行。',
        ),
      ]);
    }),
  ]);
}
$('role').onclick = choose;

function personal() {
  const items = data.facts.map((f) =>
    line(
      f.topic,
      f.value,
      btn(
        '忘记',
        () =>
          confirmAction('删除这条记忆？', '还会清空近期对话上下文，并取消关联关怀。', () =>
            talk('忘记：' + f.topic),
          ),
        'link',
      ),
    ),
  );
  modal('个人记忆', items.length ? items : [element('p', '还没有记下什么。聊聊你的爱好吧。')]);
}

function confirmAction(title, body, go) {
  modal(title, [element('p', body), btn('确认', go, 'primary')]);
}

function teach() {
  const memberCount = isFormalAccountMode() ? currentMemberNames().length || 1 : 3;
  const teachRule = (t) =>
    confirmAction(
      '教给全家？',
      isFormalAccountMode()
        ? `当前家庭的 ${memberCount} 位成员都能使用「${t}」。`
        : '家里的三个角色都能使用「' + t + '」。',
      () => talk('教给全家：' + t),
    );
  modal(
    '教我新本领',
    [
      element('p', '选择一条玩法，或者写下家人可以一起用的新规则。', 'hint'),
      ...['声音照片', '猜错只提示一次', '只能提示一个字'].map((t) => btn(t, () => teachRule(t))),
    ],
    teachRule,
    '例如，每次猜对都要说“叮咚”',
    80,
    '预览',
  );
}

function game() {
  if (data?.learned.some((x) => x.body === '给耳朵拍照片')) {
    talk('来玩声音照片');
  } else {
    modal('声音照片', [
      element('p', '闭上眼睛，用文字里的声音猜东西。想教团团这个游戏吗？全家都能一起玩。'),
      btn(
        '教给全家，开始玩',
        async () => {
          if (pending) return;
          sheet.close();
          await run('talk', '教给全家：声音照片', 0, () => {});
          if (data?.learned.some((x) => x.body === '给耳朵拍照片')) talk('来玩声音照片');
        },
        'primary',
      ),
    ]);
  }
}

function line(title, text, button, mark) {
  const a = element('article', '');
  const d = element('div', '');
  if (mark) a.append(mark);
  d.append(element('strong', title), element('p', text));
  a.append(d);
  if (button) a.append(button);
  return a;
}

function withdraw(x, action) {
  return x.mine
    ? btn(
        '撤回',
        () =>
          confirmAction('撤回这次分享？', '家人将不再看到这一项。', () =>
            run(action, '', x.id, () => {
              sheet.close();
              toast('已撤回');
            }),
          ),
        'link',
      )
    : null;
}

function album() {
  modal(
    '写一张回忆卡',
    [element('p', '只写想给全家看的内容。先预览，再分享。', 'hint')],
    (t) =>
      confirmAction('分享给全家？', t, () =>
        run('share', t, 0, () => {
          sheet.close();
          toast('已放进家庭回忆');
        }),
      ),
    '写下值得记住的一刻…',
    160,
    '预览',
  );
}

function syncBunHatOverlay() {
  const group = $('bun-hat-overlay');
  if (!group) return;
  const shared = familyUi?.getEquippedSharedHat();
  const active = previewHatStrokes || (shared ? fromServerStrokes(shared.merged_strokes) : equippedHat ? equippedHat.strokes : null);
  const baseLayer = previewHatStrokes || shared ? [] : equippedHat?.baseLayerStrokes || [];
  renderHatOverlayIntoGroup(group, active || [], { baseLayerStrokes: baseLayer });
}

const authStore = createAccountStore({
  forceAccountMode: forcedAccountEntry,
});

const wxStore = createWechatLinkStore({
  getFamilyRevision: getFamilyRevisionValue,
  onAuthError: (status, code) => handleAuthSessionIssue(status, code),
});

const familyUi = createFamilyFeatures({
  getRole: () => role,
  getData: () => data,
  getFamilyRevision: getFamilyRevisionValue,
  getMaxRoles: currentMaxRoles,
  isAccountMode: isFormalAccountMode,
  onAuthError: (status, code) => handleAuthSessionIssue(status, code),
  modal,
  confirmAction,
  closeSheet: () => sheet.close(),
  toast,
  say,
  animatePet,
  openHatStudio: (existing, opts) => openHatStudio(existing, opts),
  onSharedStateChanged: () => {
    syncBunHatOverlay();
    render();
  },
  onStopVoiceForCamera: () => {
    complexChat?.stopVoice?.();
    cancelActiveTurn({ silent: true });
    recorder.cancel('camera-switch');
    endContinuous('');
  },
  onNavigateToFamily: () => {
    navigate(2);
  },
});

function wipeBusinessState({ clearDemoRole = false, clearHatDb = false } = {}) {
  cancelActiveTurn({ silent: true });
  recorder.cancel('auth-reset');
  discardCurrentClip();
  lastReplyForReplay = null;
  setReplyLinks([]);
  complexChat?.reset();
  previewHatStrokes = null;
  localHats = [];
  equippedHatId = null;
  equippedHat = null;
  familyUi?.revokeAllMedia();
  familyUi?.resetForRole(-1);
  endContinuous('');
  wxStore.reset();
  wxModalOpen = false;
  wxConsentChecked = false;
  wxProofDraft = '';
  wxProofConfirmed = false;
  wxErrorText = '';
  chat = [];
  data = null;
  version += 1;
  pending = false;
  resting = false;
  sound = readString(SOUND_KEY) !== '0';
  userMuted = !sound;
  lastFailedTurn = null;
  lastSubmittedRecSession = -1;
  clearDiag();
  if (sheet.open) sheet.close();
  if (clearDemoRole) {
    try {
      sessionStorage.removeItem('role');
    } catch {
      // ignore storage errors
    }
    role = 0;
  }
  if (clearHatDb && activeAccountHatDbName) {
    hatStore?.close?.();
    deleteIndexedDbByName(activeAccountHatDbName);
    activeAccountHatDbName = '';
  }
  renderAudio();
  syncBunHatOverlay();
}

async function handleAuthSessionIssue(status, code) {
  if (!isFormalAccountMode() || authHandlingRefresh) return;
  const normalizedCode = String(code || '');
  if (status === 401) {
    authHandlingRefresh = true;
    try {
      activeIdentityKey = '';
      wipeBusinessState({ clearDemoRole: true, clearHatDb: true });
      authInlineError = mapAuthError(401, normalizedCode);
      authInlineOk = '';
      authStore.forceLoggedOut(authInlineError);
      syncAuthGateView();
    } finally {
      authHandlingRefresh = false;
    }
    return;
  }
  if (status === 409 && (normalizedCode === 'REFRESH_FAMILY' || normalizedCode === 'SESSION_CHANGED')) {
    authHandlingRefresh = true;
    try {
      wipeBusinessState({ clearDemoRole: false, clearHatDb: false });
      toast('家庭成员或权限已更新，正在刷新最新名单，请重新选择对象。');
      const res = await authStore.checkSession();
      applyAuthStateAfterSync(res, { forceReload: true });
    } finally {
      authHandlingRefresh = false;
    }
  }
}

function makeAuthField({ id, label, type = 'text', placeholder = '', maxLength = 128, autocomplete = 'off', inputMode = '', hint = '' }) {
  const wrap = element('div', '', 'auth-field');
  const lbl = element('label', label);
  lbl.setAttribute('for', id);
  const input = document.createElement('input');
  input.id = id;
  input.type = type;
  input.placeholder = placeholder;
  input.maxLength = maxLength;
  input.autocomplete = autocomplete;
  if (inputMode) input.setAttribute('inputmode', inputMode);
  wrap.append(lbl, input);
  if (hint) wrap.append(element('span', hint, 'auth-field-hint'));
  return { wrap, input };
}

function buildAuthBrand(subtitle) {
  const brand = element('div', '', 'auth-brand');
  const img = document.createElement('img');
  img.src = '/icon-192.png';
  img.alt = '团团';
  img.className = 'auth-brand-icon';
  const title = element('h1', '团团', 'auth-brand-title');
  const pill = element('span', '正式家庭账号', 'auth-mode-pill');
  const sub = element('p', subtitle, 'auth-brand-sub');
  brand.append(img, title, pill, sub);
  return brand;
}

function buildOnboardingTopbar() {
  const bar = element('div', '', 'auth-topbar');
  const userBox = element('div', '', 'auth-topbar-user');
  const av = avatar(0, authStore.state.display || '我');
  const meta = element('div', '');
  meta.append(
    element('strong', authStore.state.display || '我的账号'),
    element('small', authStore.state.username ? `@${authStore.state.username}` : '尚未加入家庭'),
  );
  userBox.append(av, meta);
  const actions = element('div', '', 'auth-topbar-actions');
  actions.append(
    btn('账号设置', () => openAccountSettingsModal(), ''),
    btn(
      '退出登录',
      async () => {
        await performLogout(false);
      },
      '',
    ),
  );
  bar.append(userBox, actions);
  return bar;
}

function renderAuthGateErrorView() {
  const card = element('div', '', 'auth-card');
  card.append(
    element('h2', '暂无法连接正式账号服务'),
    element('div', authStore.state.error || '请确认已通过受信任的 HTTPS 地址打开，或稍后重试。', 'auth-error'),
    element('p', '为保护隐私，正式入口不会在异常时回退到演示数据或虚构角色。', 'hint'),
    btn(
      '重新连接',
      async () => {
        const res = await authStore.checkSession();
        applyAuthStateAfterSync(res, { forceReload: true });
      },
      'primary',
    ),
  );
  authGate.replaceChildren(
    buildAuthBrand('请使用你的正式家庭账号登录，数据与演示家庭完全分开。'),
    card,
  );
}

function renderAuthLoginView() {
  const card = element('div', '', 'auth-card');
  const tabs = element('div', '', 'auth-tabs');
  tabs.setAttribute('role', 'tablist');
  const loginTab = btn(
    '登录',
    () => {
      authLoginTab = 'login';
      authInlineError = '';
      authInlineOk = '';
      renderAuthLoginView();
    },
    'auth-tab',
  );
  loginTab.id = 'auth-tab-login';
  loginTab.setAttribute('role', 'tab');
  loginTab.setAttribute('aria-selected', authLoginTab === 'login' ? 'true' : 'false');

  const regTab = btn(
    '注册',
    () => {
      authLoginTab = 'register';
      authInlineError = '';
      authInlineOk = '';
      renderAuthLoginView();
    },
    'auth-tab',
  );
  regTab.id = 'auth-tab-register';
  regTab.setAttribute('role', 'tab');
  regTab.setAttribute('aria-selected', authLoginTab === 'register' ? 'true' : 'false');
  tabs.append(loginTab, regTab);
  card.append(tabs);

  const errMsg = authInlineError || authStore.state.error;
  if (authInlineOk) {
    card.append(element('div', authInlineOk, 'auth-ok'));
  }
  if (errMsg) {
    const errEl = element('div', errMsg, 'auth-error');
    errEl.id = 'auth-error-msg';
    errEl.setAttribute('role', 'alert');
    card.append(errEl);
  }

  const form = document.createElement('form');
  form.className = 'auth-form';
  form.noValidate = true;

  const userF = makeAuthField({
    id: 'auth-username',
    label: '用户名',
    placeholder: '例如 alice.home（忽略大小写）',
    maxLength: 40,
    autocomplete: 'username',
    hint: '3–40 位英文字母、数字、点、下划线或短横，须以字母或数字开头。',
  });
  form.append(userF.wrap);

  let displayF = null;
  let confirmF = null;
  if (authLoginTab === 'register') {
    displayF = makeAuthField({
      id: 'auth-display',
      label: '家庭内昵称',
      placeholder: '例如 奶奶 / 爸爸 / 阿明',
      maxLength: 24,
      autocomplete: 'nickname',
      hint: '1–24 字，加入家庭后同一家庭内不能重名。',
    });
    form.append(displayF.wrap);
  }

  const passF = makeAuthField({
    id: 'auth-password',
    label: '密码',
    type: 'password',
    placeholder: '至少 6 位字符',
    maxLength: 128,
    autocomplete: authLoginTab === 'register' ? 'new-password' : 'current-password',
    hint: authLoginTab === 'register' ? '6–128 位字符，建议使用好记的长短语（例如：温暖小茶壶2026冬天）。' : '',
  });
  form.append(passF.wrap);

  if (authLoginTab === 'register') {
    confirmF = makeAuthField({
      id: 'auth-password-confirm',
      label: '再次输入密码',
      type: 'password',
      placeholder: '请再输入一次密码',
      maxLength: 128,
      autocomplete: 'new-password',
    });
    form.append(confirmF.wrap);
  }

  const submitBtn = document.createElement('button');
  submitBtn.type = 'submit';
  submitBtn.id = 'auth-submit-btn';
  submitBtn.className = 'auth-submit';
  submitBtn.textContent = authLoginTab === 'register' ? '注册并登录' : '登录小屋';
  form.append(submitBtn);

  form.onsubmit = async (e) => {
    e.preventDefault();
    authInlineError = '';
    authInlineOk = '';
    submitBtn.disabled = true;
    try {
      let res;
      if (authLoginTab === 'register') {
        res = await authStore.register({
          username: userF.input.value,
          display: displayF.input.value,
          password: passF.input.value,
          confirmPassword: confirmF.input.value,
        });
      } else {
        res = await authStore.login({
          username: userF.input.value,
          password: passF.input.value,
        });
      }
      passF.input.value = '';
      if (confirmF) confirmF.input.value = '';
      if (!res.ok) {
        authInlineError = res.message || '未能完成登录，请检查输入。';
        renderAuthLoginView();
        return;
      }
      authInlineError = '';
      authInlineOk = '';
      applyAuthStateAfterSync(
        {
          ok: true,
          mode: 'account',
          authenticated: authStore.state.authenticated,
          hasFamily: Boolean(authStore.state.family),
        },
        { forceReload: true, wipeLocalCaches: true },
      );
    } finally {
      submitBtn.disabled = false;
    }
  };

  card.append(form);
  const foot = element(
    'p',
    '注册后可选择创建新家庭，或输入家人给你的邀请码加入。本版仅支持受信任 HTTPS 私有环境，不含短信/邮件找回密码。',
    'auth-footnote',
  );
  authGate.replaceChildren(
    buildAuthBrand('一起养大温暖的小团团 · 账号与家庭数据彼此独立。'),
    card,
    foot,
  );
}

function renderAuthOnboardingView() {
  const card = element('div', '', 'auth-card');
  const tabs = element('div', '', 'auth-tabs');
  tabs.setAttribute('role', 'tablist');

  const createTab = btn(
    '创建新家庭',
    () => {
      authOnboardTab = 'create';
      authInlineError = '';
      authInlineOk = '';
      authStore.clearInvitePreview();
      renderAuthOnboardingView();
    },
    'auth-tab',
  );
  createTab.id = 'onboard-tab-create';
  createTab.setAttribute('role', 'tab');
  createTab.setAttribute('aria-selected', authOnboardTab === 'create' ? 'true' : 'false');

  const joinTab = btn(
    '用邀请码加入',
    () => {
      authOnboardTab = 'join';
      authInlineError = '';
      authInlineOk = '';
      renderAuthOnboardingView();
    },
    'auth-tab',
  );
  joinTab.id = 'onboard-tab-join';
  joinTab.setAttribute('role', 'tab');
  joinTab.setAttribute('aria-selected', authOnboardTab === 'join' ? 'true' : 'false');

  tabs.append(createTab, joinTab);
  card.append(tabs);

  if (authInlineOk) card.append(element('div', authInlineOk, 'auth-ok'));
  if (authInlineError) {
    const errEl = element('div', authInlineError, 'auth-error');
    errEl.id = 'onboard-error-msg';
    errEl.setAttribute('role', 'alert');
    card.append(errEl);
  }

  if (authOnboardTab === 'create') {
    card.append(element('p', '创建家庭后，你将成为家庭管理员，可以生成 24 小时一次性邀请码邀请家人加入（最多 12 人）。'));
    const form = document.createElement('form');
    form.className = 'auth-form';
    form.noValidate = true;
    const famF = makeAuthField({
      id: 'create-family-name',
      label: '家庭名称',
      placeholder: '例如 春天之家',
      maxLength: 24,
      hint: '1–24 字，每个账号当前仅加入一个家庭。',
    });
    const goBtn = document.createElement('button');
    goBtn.type = 'submit';
    goBtn.id = 'create-family-submit';
    goBtn.className = 'auth-submit';
    goBtn.textContent = '创建家庭并进入小屋';
    form.append(famF.wrap, goBtn);
    form.onsubmit = async (e) => {
      e.preventDefault();
      authInlineError = '';
      goBtn.disabled = true;
      try {
        const res = await authStore.createFamily(famF.input.value);
        if (!res.ok) {
          authInlineError = res.message || '创建家庭失败，请检查名称。';
          renderAuthOnboardingView();
          return;
        }
        applyAuthStateAfterSync(
          { ok: true, mode: 'account', authenticated: true, hasFamily: Boolean(authStore.state.family) },
          { forceReload: true },
        );
      } finally {
        goBtn.disabled = false;
      }
    };
    card.append(form);
  } else {
    card.append(element('p', '受邀家人无需先创建家庭。粘贴管理员私下发给你的邀请码，先预览家庭名称，确认后再加入。'));
    const form = document.createElement('form');
    form.className = 'auth-form';
    form.noValidate = true;
    const codeF = makeAuthField({
      id: 'join-invite-code',
      label: '邀请码',
      placeholder: '请粘贴 40–64 位一次性邀请码',
      maxLength: 64,
      hint: '预览不会消耗邀请码，也不会展示家庭成员名单。请勿将邀请码放到网址或公开截图。',
    });
    const previewHolder = element('div', '');
    let joinConfirmed = false;
    let joinPreviewedCode = '';

    const previewBtn = btn(
      '预览邀请信息',
      async () => {
        authInlineError = '';
        previewBtn.disabled = true;
        joinConfirmed = false;
        joinPreviewedCode = '';
        const rawCode = codeF.input.value.trim();
        try {
          const res = await authStore.previewInvite(rawCode);
          if (!res.ok) {
            authInlineError = res.message || '无法预览该邀请码。';
            renderPreviewState();
            return;
          }
          joinPreviewedCode = rawCode;
          renderPreviewState();
        } finally {
          previewBtn.disabled = false;
        }
      },
      'secondary',
    );
    previewBtn.id = 'invite-preview-btn';

    function renderPreviewState() {
      previewHolder.replaceChildren();
      if (authInlineError) {
        const err = element('div', authInlineError, 'auth-error');
        err.id = 'onboard-error-msg';
        err.setAttribute('role', 'alert');
        previewHolder.append(err);
      }
      const pv = authStore.state.invitePreview;
      if (!pv || !joinPreviewedCode) return;
      const box = element('div', '', 'invite-preview-box');
      box.id = 'invite-preview-card';
      box.append(
        element('small', '即将加入的家庭'),
        element('strong', pv.name),
        element('small', pv.expires ? `邀请有效期至：${formatUnixSeconds(pv.expires)}` : '一次性有效邀请码'),
      );
      const confLbl = element('label', '', 'fam-check');
      const confCb = document.createElement('input');
      confCb.type = 'checkbox';
      confCb.id = 'invite-join-confirmed';
      confCb.checked = joinConfirmed;
      const joinBtn = btn(
        '确认加入家庭',
        async () => {
          if (!confCb.checked) {
            authInlineError = '请先勾选确认再加入。';
            renderPreviewState();
            return;
          }
          joinBtn.disabled = true;
          try {
            const res = await authStore.joinFamily({ code: joinPreviewedCode, confirmed: true });
            if (!res.ok) {
              authInlineError = res.message || '加入家庭失败，请核对邀请码是否仍有效。';
              renderPreviewState();
              return;
            }
            codeF.input.value = '';
            joinPreviewedCode = '';
            joinConfirmed = false;
            authInlineError = '';
            applyAuthStateAfterSync(
              { ok: true, mode: 'account', authenticated: true, hasFamily: Boolean(authStore.state.family) },
              { forceReload: true },
            );
          } finally {
            joinBtn.disabled = false;
          }
        },
        'primary',
      );
      joinBtn.id = 'invite-join-submit';
      joinBtn.disabled = !joinConfirmed;
      confCb.onchange = () => {
        joinConfirmed = confCb.checked;
        joinBtn.disabled = !joinConfirmed;
      };
      confLbl.append(confCb, element('span', `我确认要加入「${pv.name}」`));
      box.append(confLbl, joinBtn);
      previewHolder.append(box);
    }

    codeF.input.oninput = () => {
      if (joinPreviewedCode && codeF.input.value.trim() !== joinPreviewedCode) {
        joinPreviewedCode = '';
        joinConfirmed = false;
        authStore.clearInvitePreview();
        renderPreviewState();
      }
    };

    form.onsubmit = (e) => {
      e.preventDefault();
      previewBtn.click();
    };
    form.append(codeF.wrap, previewBtn, previewHolder);
    card.append(form);
  }

  const foot = element(
    'p',
    '提醒：家庭邀请码属于持有即可加入的凭证，仅私下接收来自预期家人的邀请。',
    'auth-footnote',
  );
  authGate.replaceChildren(
    buildOnboardingTopbar(),
    buildAuthBrand('还差一步，先创建或加入你的家庭小屋。'),
    card,
    foot,
  );
}

function syncAuthGateView() {
  if (!isFormalAccountMode()) {
    shell.dataset.gate = 'off';
    authGate.hidden = true;
    return;
  }
  const st = authStore.state;
  if (st.authenticated && st.family) {
    shell.dataset.gate = 'off';
    authGate.hidden = true;
    authGate.replaceChildren();
    return;
  }
  shell.dataset.gate = 'on';
  authGate.hidden = false;
  if (st.loading && !st.error) {
    const loadingCard = element('div', '', 'auth-card');
    loadingCard.append(element('p', '正在安全核对登录状态…', 'hint'));
    authGate.replaceChildren(buildAuthBrand('正式家庭账号校验中'), loadingCard);
    return;
  }
  if (!st.authenticated && st.errorCode && st.errorCode !== 'LOGIN_REQUIRED') {
    renderAuthGateErrorView();
    return;
  }
  if (!st.authenticated) {
    renderAuthLoginView();
    return;
  }
  renderAuthOnboardingView();
}

function applyAuthStateAfterSync(res, { forceReload = false, wipeLocalCaches = false } = {}) {
  if (res?.mode === 'demo') {
    authMode = 'demo';
    syncAuthGateView();
    greet();
    render();
    ensureVoiceReady().then(() => {
      if (authMode === 'demo' && location.port === '8443') {
        const warm = () => setTimeout(() => warmTouchLine(pet), 800);
        if (document.readyState === 'complete') warm();
        else window.addEventListener('load', warm, {once:true});
      }
      if (authMode === 'demo' && !serverVoiceCaps.ttsAvailable && !serverVoiceCaps.asrAvailable &&
          location.port === '8443' && navigator.onLine)
        setTimeout(() => {
          if (!document.hidden && !serverVoiceCaps.ttsAvailable) ensureVoiceReady();
        }, 1600);
    });
    refresh();
    loadRoleHats();
    familyUi.refreshAll();
    complexChat?.syncJobs?.();
    return;
  }
  authMode = 'account';
  document.documentElement.dataset.authMode = 'account';
  const st = authStore.state;
  const nextKey =
    st.authenticated && st.family
      ? `${st.username}:${st.family.revision}:${st.family.role}`
      : st.authenticated
        ? `${st.username}:nofam`
        : '';

  if (!st.authenticated || !st.family) {
    const switchedAccount = !st.authenticated || !activeIdentityKey.startsWith(`${st.username}:`);
    if (switchedAccount || wipeLocalCaches) {
      wipeBusinessState({ clearDemoRole: true, clearHatDb: true });
    } else {
      wipeBusinessState({ clearDemoRole: false, clearHatDb: false });
    }
    activeIdentityKey = nextKey;
    syncAuthGateView();
    return;
  }

  const prevUser = activeIdentityKey.split(':')[0] || '';
  const userChanged = prevUser !== st.username || wipeLocalCaches;
  if (userChanged) {
    wipeBusinessState({ clearDemoRole: true, clearHatDb: Boolean(prevUser && prevUser !== st.username) });
    switchAccountHatStore(st.username, { wipePrev: wipeLocalCaches });
  } else if (activeIdentityKey !== nextKey || forceReload) {
    authStore.clearEphemeralInvite();
    familyUi.revokeAllMedia();
    familyUi.resetForRole(st.family.role);
  }
  activeIdentityKey = nextKey;
  role = st.family.role;
  syncAuthGateView();
  if (userChanged || !data) greet();
  render();
  refresh();
  loadVoiceCapabilities();
  loadRoleHats();
  familyUi.refreshAll();
  complexChat?.syncJobs?.();
}

async function performLogout(allDevices = false) {
  const fn = async () => {
    sheet.close();
    const res = allDevices ? await authStore.logoutAll() : await authStore.logout();
    activeIdentityKey = '';
    wipeBusinessState({ clearDemoRole: true, clearHatDb: true });
    authInlineError = '';
    authInlineOk = res.ok
      ? allDevices
        ? '已退出全部设备的登录状态。'
        : '已安全退出当前设备。'
      : res.message || '已清理本机界面状态。';
    syncAuthGateView();
  };
  if (allDevices) {
    confirmAction(
      '退出全部设备？',
      '所有已登录你账号的设备都需要重新输入密码登录。当前待处理的微信绑定请求也会取消。',
      fn,
    );
    return;
  }
  await fn();
}

function openChangePasswordModal() {
  const wrap = element('form', '', 'auth-modal-form');
  wrap.noValidate = true;
  const errEl = element('div', '', 'auth-error');
  errEl.hidden = true;
  errEl.setAttribute('role', 'alert');
  const oldF = makeAuthField({
    id: 'pwd-old',
    label: '当前密码',
    type: 'password',
    placeholder: '请输入当前密码',
    maxLength: 128,
    autocomplete: 'current-password',
  });
  const newF = makeAuthField({
    id: 'pwd-new',
    label: '新密码',
    type: 'password',
    placeholder: '6–128 位字符',
    maxLength: 128,
    autocomplete: 'new-password',
  });
  const confF = makeAuthField({
    id: 'pwd-confirm',
    label: '再次输入新密码',
    type: 'password',
    placeholder: '请再次输入新密码',
    maxLength: 128,
    autocomplete: 'new-password',
  });
  const goBtn = document.createElement('button');
  goBtn.type = 'submit';
  goBtn.id = 'pwd-submit-btn';
  goBtn.className = 'primary';
  goBtn.textContent = '确认修改密码';
  wrap.append(
    element('p', '修改后其他设备上的登录会话将全部失效，仅保留当前设备重新登录。', 'hint'),
    errEl,
    oldF.wrap,
    newF.wrap,
    confF.wrap,
    goBtn,
  );
  wrap.onsubmit = async (e) => {
    e.preventDefault();
    errEl.hidden = true;
    goBtn.disabled = true;
    try {
      const res = await authStore.changePassword({
        password: oldF.input.value,
        newPassword: newF.input.value,
        confirmPassword: confF.input.value,
      });
      oldF.input.value = '';
      newF.input.value = '';
      confF.input.value = '';
      if (!res.ok) {
        errEl.textContent = res.message || '修改密码失败。';
        errEl.hidden = false;
        return;
      }
      sheet.close();
      toast('密码已更新，其他设备已退出登录');
    } finally {
      goBtn.disabled = false;
    }
  };
  modal('修改密码', [wrap]);
}

function scheduleWxExpiryClear(expiresSec) {
  if (wxExpiryTimer !== null) {
    clearTimeout(wxExpiryTimer);
    wxExpiryTimer = null;
  }
  const exp = Number(expiresSec || 0);
  if (!exp) return;
  const deltaMs = exp * 1000 - Date.now();
  const remainingMs = deltaMs > 0 ? Math.min(deltaMs, 2147483000) : 300000;
  wxExpiryTimer = setTimeout(() => {
    wxExpiryTimer = null;
    if (!wxModalOpen) return;
    wxProofDraft = '';
    wxProofConfirmed = false;
    wxErrorText = '绑定请求已超时，请重新发起或刷新状态。';
    wxStore.clearEphemeral();
    wxStore.state.pending = null;
    wxStore.state.expires = null;
    renderWechatLinkModalContent();
  }, remainingMs);
}

function renderWechatLinkModalContent() {
  const st = wxStore.state;
  if (st.pending) scheduleWxExpiryClear(st.expires);
  else if (wxExpiryTimer !== null) {
    clearTimeout(wxExpiryTimer);
    wxExpiryTimer = null;
  }
  const wrap = element('div', '', 'wx-modal-stack');
  if (wxErrorText || st.error) {
    const errBox = element('div', wxErrorText || st.error, 'auth-error');
    errBox.id = 'wx-error-box';
    errBox.setAttribute('role', 'alert');
    wrap.append(errBox);
  }
  if (st.loading && !st.loaded) {
    wrap.append(element('p', '正在查询当前账号的微信绑定状态…', 'hint'));
    modal('绑定微信 · 跨端个人记忆', [wrap]);
    return;
  }

  const scopeBox = element('div', '', 'wx-scope-box');
  scopeBox.append(
    element('strong', '同步范围说明（请先确认仅本人操作）'),
    element('span', '会共用：该微信可查询、写入、更正、删除本人 App 个人长期记忆（含已存在项）。'),
    element('span', '不同步：聊天记录、家庭共享权限、照片、技能答案或微信支付。'),
    element('span', '仅支持本人微信私聊文字操作，拒绝语音绑定。关闭本弹窗将清空临时口令和复核码。'),
  );
  wrap.append(scopeBox);

  if (st.linked) {
    const linkedCard = element('div', '', 'auth-ok');
    linkedCard.id = 'wx-linked-status';
    linkedCard.textContent = st.linked_at
      ? `已绑定微信（绑定时间：${formatUnixSeconds(st.linked_at)}）`
      : '已绑定微信，正在共用本人个人长期记忆。';
    wrap.append(linkedCard);

    const tips = element('ul', '', 'wx-tips-list');
    for (const tip of [
      '微信发「记住：茶叶=龙井」后刷新 App 可见；App 更正后微信「查看：茶叶」同步可见。',
      '微信发「忘记：茶叶」删除共用项；「导入微信记忆：茶叶」仅复制旧库中同名不存在的一条。',
      '微信发「团团绑定状态」查状态；发「解绑团团」可随时断开。',
      '退出登录不会自动解绑已绑定微信；换设备前请按需主动解绑。',
    ]) {
      tips.append(element('li', tip));
    }
    wrap.append(tips);
    const unlinkBtn = btn(
      '解除微信绑定',
      () => {
        confirmAction(
          '解除微信绑定？',
          '断开后该微信将恢复使用原独立记忆库；App 内已保存的个人记忆仍会保留。',
          async () => {
            const res = await wxStore.unlink(true);
            wxErrorText = res.ok ? '' : res.message || '解绑失败';
            if (res.ok) toast('已解除微信绑定，App 个人记忆已保留');
            openWechatLinkModal(false);
          },
        );
      },
      'danger',
    );
    unlinkBtn.id = 'wx-unlink-btn';
    wrap.append(unlinkBtn);
  } else if (st.pending === 'wechat') {
    const cmdBox = element('div', '', 'wx-command-box');
    cmdBox.id = 'wx-pending-wechat';
    cmdBox.append(
      element('strong', '第 1 步：把整段口令发给本人与团团的微信私聊'),
      element('small', st.expires ? `有效期至：${formatUnixSeconds(st.expires)}（5 分钟内有效）` : '5 分钟内有效'),
    );
    if (st.command) {
      const codeEl = element('code', st.command, 'invite-code-display');
      codeEl.id = 'wx-command-text';
      codeEl.style.userSelect = 'all';
      codeEl.style.webkitUserSelect = 'all';
      const copyHint = element('small', '', 'hint');
      copyHint.id = 'wx-copy-status';
      copyHint.hidden = true;
      const copyBtn = btn(
        '复制绑定口令',
        () =>
          copyTextWithFallback(
            st.command,
            (ok) => {
              copyBtn.textContent = ok ? '已复制口令 ✓' : '已选中，请点“拷贝”';
              copyHint.hidden = false;
              copyHint.textContent = ok
                ? '已复制到剪贴板，请粘贴到本人与团团的微信私聊发送。'
                : '如果系统限制了自动复制，请长按上方口令点“拷贝”。';
              toast(ok ? '已复制口令，请仅粘贴到本人微信私聊' : '请长按或全选上方口令手动复制');
            },
            codeEl,
          ),
        'secondary',
      );
      copyBtn.id = 'wx-copy-command';
      cmdBox.append(codeEl, copyBtn, copyHint);
    } else {
      cmdBox.append(element('small', '当前页面未保留明文口令（可能已刷新或重开弹窗），若未发送请先取消并重新发起。'));
    }
    wrap.append(cmdBox);
    const checkBtn = btn(
      '我已在微信发送，检查状态',
      async () => {
        wxErrorText = '';
        await wxStore.loadStatus();
        renderWechatLinkModalContent();
      },
      'primary',
    );
    checkBtn.id = 'wx-refresh-status-btn';
    const cancelBtn = btn(
      '取消绑定请求',
      async () => {
        wxErrorText = '';
        await wxStore.cancel();
        toast('已取消待确认绑定');
        renderWechatLinkModalContent();
      },
      'option',
    );
    cancelBtn.id = 'wx-cancel-btn';
    wrap.append(checkBtn, cancelBtn);
  } else if (st.pending === 'proof') {
    const proofBox = element('div', '', 'wx-command-box');
    proofBox.id = 'wx-pending-proof';
    proofBox.append(
      element('strong', '第 2 步：填写微信返回的 8 位数字复核码'),
      element('small', st.expires ? `有效期至：${formatUnixSeconds(st.expires)}（连续错 5 次立即失效）` : '请保留前导零，连续错 5 次将失效'),
    );
    const proofIn = document.createElement('input');
    proofIn.id = 'wx-proof-input';
    proofIn.type = 'text';
    proofIn.className = 'wx-proof-input';
    proofIn.setAttribute('inputmode', 'numeric');
    proofIn.maxLength = 8;
    proofIn.autocomplete = 'one-time-code';
    proofIn.placeholder = '00000000';
    proofIn.value = wxProofDraft;
    proofIn.oninput = () => {
      wxProofDraft = proofIn.value.replace(/\D/g, '').slice(0, 8);
      proofIn.value = wxProofDraft;
    };
    const confLbl = element('label', '', 'fam-check');
    const confCb = document.createElement('input');
    confCb.type = 'checkbox';
    confCb.id = 'wx-proof-confirmed';
    confCb.checked = wxProofConfirmed;
    const confirmBtn = btn(
      '确认完成绑定',
      async () => {
        wxErrorText = '';
        const codeVal = wxProofDraft;
        confirmBtn.disabled = true;
        try {
          const res = await wxStore.confirm(codeVal, confCb.checked);
          wxProofDraft = '';
          wxProofConfirmed = false;
          if (!res.ok) {
            wxErrorText = res.message || '复核失败，请核对复核码。';
            renderWechatLinkModalContent();
            return;
          }
          toast('微信绑定成功，已开启本人个人记忆共用');
          renderWechatLinkModalContent();
        } finally {
          confirmBtn.disabled = false;
        }
      },
      'primary',
    );
    confirmBtn.id = 'wx-confirm-btn';
    confirmBtn.disabled = !wxProofConfirmed;
    confCb.onchange = () => {
      wxProofConfirmed = confCb.checked;
      confirmBtn.disabled = !wxProofConfirmed;
    };
    confLbl.append(confCb, element('span', '我确认这是本人微信收到的复核码，同意共用个人长期记忆'));
    const cancelBtn = btn(
      '取消绑定请求',
      async () => {
        wxProofDraft = '';
        wxProofConfirmed = false;
        wxErrorText = '';
        await wxStore.cancel();
        toast('已取消绑定请求');
        renderWechatLinkModalContent();
      },
      'option',
    );
    cancelBtn.id = 'wx-cancel-btn';
    proofBox.append(proofIn, confLbl, confirmBtn);
    wrap.append(proofBox, cancelBtn);
  } else {
    if (!st.enabled) {
      const offNote = element('div', '当前服务尚未开启微信绑定开关，暂不可发起绑定（未接通状态）。', 'impact-box');
      offNote.id = 'wx-disabled-notice';
      wrap.append(offNote);
    } else {
      const confLbl = element('label', '', 'fam-check');
      const confCb = document.createElement('input');
      confCb.type = 'checkbox';
      confCb.id = 'wx-start-confirmed';
      confCb.checked = wxConsentChecked;
      const startBtn = btn(
        '发起绑定（生成一次性口令）',
        async () => {
          wxErrorText = '';
          startBtn.disabled = true;
          try {
            const res = await wxStore.start(confCb.checked);
            if (!res.ok) {
              wxErrorText = res.message || '未能发起绑定。';
              renderWechatLinkModalContent();
              return;
            }
            wxConsentChecked = false;
            renderWechatLinkModalContent();
          } finally {
            startBtn.disabled = false;
          }
        },
        'primary',
      );
      startBtn.id = 'wx-start-btn';
      startBtn.disabled = !wxConsentChecked;
      confCb.onchange = () => {
        wxConsentChecked = confCb.checked;
        startBtn.disabled = !wxConsentChecked;
      };
      confLbl.append(confCb, element('span', '我确认仅本人操作，知晓上述个人长期记忆共用范围'));
      wrap.append(confLbl, startBtn);
    }
  }

  wxModalOpen = true;
  modal('绑定微信 · 跨端个人记忆', [wrap]);
}

async function openWechatLinkModal(reload = true) {
  if (!isFormalAccountMode() || !authStore.state.family) return;
  wxErrorText = '';
  if (reload) {
    wxStore.state.loaded = false;
    wxModalOpen = true;
    renderWechatLinkModalContent();
    await wxStore.loadStatus();
    if (wxModalOpen && sheet.open) renderWechatLinkModalContent();
    return;
  }
  renderWechatLinkModalContent();
}

function openAccountSettingsModal() {
  if (!isFormalAccountMode()) {
    choose();
    return;
  }
  if (recorder.isActive()) recorder.cancel('open-menu');
  stopPreviewPlayback();
  if (sessionMode === 'continuous') {
    pauseContinuous('正在打开账号与设置，语音倾听已暂停。');
  } else {
    voice.cancel();
  }
  const st = authStore.state;
  const fam = st.family;
  const summary = element('div', '', 'acct-summary-card');
  const head = element('div', '', 'row');
  const userInfo = element('div', '');
  userInfo.append(
    element('strong', st.display || '我的账号'),
    element('p', st.username ? `@${st.username}` : '', 'hint'),
  );
  head.append(avatar(fam ? fam.role : 0, st.display || '我'), userInfo);
  const badges = element('div', '', 'acct-badge-row');
  badges.append(element('span', '正式家庭账号', 'acct-badge formal'));
  if (fam) {
    badges.append(
      element('span', fam.name, 'acct-badge'),
      element('span', fam.is_admin ? '管理员' : '成员', fam.is_admin ? 'acct-badge admin' : 'acct-badge'),
    );
  } else {
    badges.append(element('span', '尚未加入家庭', 'acct-badge'));
  }
  summary.append(head, badges);

  const nodes = [summary];
  if (fam) {
    nodes.push(
      btn(
        fam.is_admin ? '家庭管理与邀请成员' : '查看家庭与成员',
        () => {
          sheet.close();
          navigate(2);
        },
        'primary',
      ),
      btn('绑定微信（跨端个人记忆）', () => openWechatLinkModal(true)),
      btn('查看我的个人记忆', () => (data ? personal() : refresh())),
    );
  }
  nodes.push(
    btn('修改密码', openChangePasswordModal),
    btn('退出当前设备', () => performLogout(false)),
    btn('退出全部设备', () => performLogout(true), 'option'),
  );
  if (fam) {
    nodes.push(
      buildDiagnosticDetails({
        open: false,
        onCleared: () => {
          openAccountSettingsModal();
          const diagEl = $('voice-diag');
          if (diagEl) diagEl.open = true;
        },
      }),
      (() => {
        const modeBtn = btn(
          recInputMode === 'tap'
            ? '说话方式：点按说话（老人模式，点此切按住）'
            : '说话方式：按住说话（点此切老人点按模式）',
          () => {
            setRecInputMode(recInputMode === 'tap' ? 'hold' : 'tap');
            openAccountSettingsModal();
          },
        );
        modeBtn.setAttribute('aria-pressed', recInputMode === 'tap' ? 'true' : 'false');
        return modeBtn;
      })(),
      (() => {
        const revBtn = btn(
          alwaysReviewTranscript
            ? '语音发送方式：松手先核对文字'
            : '语音发送方式：普通句松开发送（高风险仍拦截）',
          () => {
            alwaysReviewTranscript = !alwaysReviewTranscript;
            writeFlag(REC_ALWAYS_REVIEW_KEY, alwaysReviewTranscript);
            syncVoiceUI();
            toast(alwaysReviewTranscript ? '已切换为松手先核对文字' : '普通聊天已开启松开发送');
            openAccountSettingsModal();
          },
        );
        revBtn.setAttribute('aria-pressed', alwaysReviewTranscript ? 'true' : 'false');
        return revBtn;
      })(),
      (() => {
        const voices = serverVoiceCaps.ttsVoices || [];
        const cur = voices.find((v) => v.id === selectedTtsVoice) || voices[0];
        return btn(`团团音色：${cur ? cur.label : '默认音色'}`, () => {
          if (!voices.length) return;
          const idx = voices.findIndex((v) => v.id === selectedTtsVoice);
          const next = voices[(idx + 1) % voices.length];
          cancelActiveTurn({ silent: true });
          selectedTtsVoice = next.id;
          writeString(TTS_VOICE_KEY, selectedTtsVoice);
          if (lastReplyForReplay) lastReplyForReplay.blob = null;
          toast(`已切换音色：${next.label}`);
          openAccountSettingsModal();
        });
      })(),
      btn('试听当前音色', () => playPreset('preview')),
      (() => {
        const motionBtn = btn(
          reducedMotion ? '减少动态效果：已开启' : '减少动态效果：已关闭',
          () => {
            reducedMotion = !reducedMotion;
            writeFlag(REDUCED_MOTION_KEY, reducedMotion);
            applyReducedMotion();
            toast(reducedMotion ? '已开启减少动态效果' : '已恢复灵活动态效果');
            openAccountSettingsModal();
          },
        );
        motionBtn.setAttribute('aria-pressed', reducedMotion ? 'true' : 'false');
        return motionBtn;
      })(),
      btn('安装到桌面', async () => {
        if (install) {
          const prompt = install;
          install = null;
          sheet.close();
          await prompt.prompt();
          return;
        }
        modal('安装到桌面', [
          element('p', '如果浏览器菜单提供“安装应用”或“添加到主屏幕”，可从那里添加。'),
        ]);
      }),
    );
  }
  modal('我的账号与设置', nodes);
}

function renderFormalFamilySection(container) {
  const fam = authStore.state.family;
  if (!fam) return;

  const topHead = element('div', '', 'section-head');
  topHead.append(
    element('h2', '家庭成员与权限'),
    btn(
      '刷新名单',
      async () => {
        const res = await authStore.checkSession();
        applyAuthStateAfterSync(res, { forceReload: true });
        toast('已同步最新家庭成员名单');
      },
      '',
    ),
  );
  container.append(topHead);

  const memberCard = element('div', '', 'fam-card acct-mgmt-card');
  memberCard.id = 'acct-members-card';
  const summaryRow = element('div', '', 'acct-badge-row');
  summaryRow.append(
    element('span', `正式家庭 · ${fam.members.length}/${ACCOUNT_FAMILY_LIMIT} 人`, 'acct-badge formal'),
    element('span', fam.is_admin ? '我是管理员' : '我是成员', fam.is_admin ? 'acct-badge admin' : 'acct-badge'),
  );
  memberCard.append(summaryRow);

  for (const m of fam.members) {
    const row = element('div', '', 'acct-member-row');
    row.dataset.memberId = String(m.id);
    const body = element('div', '', 'acct-member-body');
    const title = element('strong', m.name);
    if (m.admin) title.append(element('span', '管理员', 'badge warm'));
    if (m.role === fam.role) title.append(element('span', '我', 'badge'));
    const learnedList = data?.learned || [];
    const albumList = data?.album || [];
    const stats = `教了 ${learnedList.filter((x) => x.name === m.name).length} 条玩法，分享了 ${albumList.filter((x) => x.name === m.name).length} 张回忆卡`;
    body.append(title, element('small', stats));
    row.append(avatar(m.role, m.name), body);

    if (fam.is_admin && m.role !== fam.role && !m.admin) {
      const actions = element('div', '', 'acct-member-actions');
      const trBtn = btn(
        '转让管理权',
        () =>
          confirmAction(
            `将管理权转让给「${m.name}」？`,
            '转让后你将变为普通成员，当前所有未使用的邀请码将立即失效。',
            async () => {
              sheet.close();
              const res = await authStore.transferAdmin(m.id, true);
              if (!res.ok) {
                if (res.status === 401 || (res.status === 409 && (res.code === 'REFRESH_FAMILY' || res.code === 'SESSION_CHANGED'))) {
                  await handleAuthSessionIssue(res.status, res.code);
                  return;
                }
                toast(res.message || '转让失败');
                return;
              }
              applyAuthStateAfterSync({ ok: true, mode: 'account', authenticated: true, hasFamily: true }, { forceReload: true });
              toast(`已将管理权转让给 ${m.name}`);
            },
          ),
        '',
      );
      const rmBtn = btn(
        '移除',
        () =>
          confirmAction(
            `移除成员「${m.name}」？`,
            '移除后该成员所有设备登录会话立即失效，共享授权与未使用的邀请码也会撤销。',
            async () => {
              sheet.close();
              const res = await authStore.removeMember(m.id, true);
              if (!res.ok) {
                if (res.status === 401 || (res.status === 409 && (res.code === 'REFRESH_FAMILY' || res.code === 'SESSION_CHANGED'))) {
                  await handleAuthSessionIssue(res.status, res.code);
                  return;
                }
                toast(res.message || '移除失败');
                return;
              }
              applyAuthStateAfterSync({ ok: true, mode: 'account', authenticated: true, hasFamily: true }, { forceReload: true });
              toast(`已移除 ${m.name}`);
            },
          ),
        'warn',
      );
      actions.append(trBtn, rmBtn);
      row.append(actions);
    }
    memberCard.append(row);
  }

  const footerRow = element('div', '', 'fam-row');
  footerRow.append(btn('绑定微信（跨端记忆）', () => openWechatLinkModal(true)));
  if (!fam.is_admin) {
    const leaveBtn = btn(
      '退出家庭',
      () =>
        confirmAction(
          `确认退出「${fam.name}」？`,
          '退出后你所有设备的登录会话都会失效，现有共享授权将被撤销，旧邀请码失效；日后重新加入将获得新成员身份。',
          async () => {
            sheet.close();
            const res = await authStore.leaveFamily(true);
            if (!res.ok) {
              if (res.status === 401 || (res.status === 409 && (res.code === 'REFRESH_FAMILY' || res.code === 'SESSION_CHANGED'))) {
                await handleAuthSessionIssue(res.status, res.code);
                return;
              }
              toast(res.message || '退出家庭失败');
              return;
            }
            activeIdentityKey = '';
            wipeBusinessState({ clearDemoRole: true, clearHatDb: true });
            authInlineOk = '你已退出家庭，所有设备登录已失效。';
            authInlineError = '';
            syncAuthGateView();
          },
        ),
      'warn',
    );
    leaveBtn.id = 'acct-leave-family-btn';
    footerRow.append(leaveBtn);
  } else {
    memberCard.append(element('small', '提示：管理员如需退出家庭，请先将管理权转让给其他成员。'));
  }
  memberCard.append(footerRow);
  container.append(memberCard);

  if (fam.is_admin) {
    const invHead = element('div', '', 'section-head');
    invHead.append(element('h2', '邀请记录'));
    const genBtn = btn(
      '生成邀请码',
      async () => {
        genBtn.disabled = true;
        try {
          const res = await authStore.createInvite();
          if (!res.ok) {
            if (res.status === 401 || (res.status === 409 && (res.code === 'REFRESH_FAMILY' || res.code === 'SESSION_CHANGED'))) {
              await handleAuthSessionIssue(res.status, res.code);
              return;
            }
            toast(res.message || '生成邀请码失败');
            return;
          }
          toast('已生成一次性邀请码，仅本次展示');
          render();
          requestAnimationFrame(() => $('acct-invite-once')?.scrollIntoView({ block: 'center' }));
        } finally {
          genBtn.disabled = false;
        }
      },
      'primary',
    );
    genBtn.id = 'acct-create-invite-btn';
    invHead.append(genBtn);
    container.append(invHead);

    const invCard = element('div', '', 'fam-card acct-mgmt-card');
    invCard.id = 'acct-invites-card';
    invCard.append(element('p', '邀请码属于持有即可加入的凭证，仅私下发给预期家人。每个码 24 小时有效，仅能成功使用一次。', 'hint'));

    const fresh = authStore.state.lastCreatedInvite;
    if (fresh && fresh.code) {
      const onceBox = element('div', '', 'invite-once-box');
      onceBox.id = 'acct-invite-once';
      onceBox.append(
        element('strong', '新邀请码（仅在此处展示一次，关闭后无法再次查看）'),
        element('code', fresh.code, 'invite-code-display'),
        element('small', fresh.expires ? `有效期至：${formatUnixSeconds(fresh.expires)}` : '24 小时内有效'),
      );
      const onceBtns = element('div', '', 'fam-row');
      onceBtns.append(
        btn(
          '复制邀请码',
          () => copyTextWithFallback(fresh.code, (ok) => toast(ok ? '已复制邀请码，请私下发给家人' : '请长按或全选上方邀请码手动复制')),
          'secondary',
        ),
        btn('我已保存，隐藏', () => {
          authStore.clearEphemeralInvite();
          render();
        }),
      );
      onceBox.append(onceBtns);
      invCard.append(onceBox);
    }

    const openList = authStore.state.invites || [];
    if (!openList.length) {
      invCard.append(element('p', '当前没有待使用的邀请码。', 'hint'));
    } else {
      const listEl = element('div', '', 'invite-list');
      for (const inv of openList) {
        const row = element('div', '', 'invite-row');
        const meta = element('div', '', 'invite-row-meta');
        const shortId = inv.id.length > 8 ? `…${inv.id.slice(-8)}` : inv.id;
        meta.append(
          element('strong', `邀请记录 ${shortId}`),
          element('small', inv.expires ? `有效期至：${formatUnixSeconds(inv.expires)}` : '待使用'),
        );
        const revBtn = btn(
          '撤销',
          () =>
            confirmAction(
              '撤销这条邀请码？',
              '撤销后该邀请码立即失效，其他人无法再凭它加入家庭。',
              async () => {
                sheet.close();
                const res = await authStore.revokeInvite(inv.id);
                if (!res.ok) {
                  if (res.status === 401 || (res.status === 409 && (res.code === 'REFRESH_FAMILY' || res.code === 'SESSION_CHANGED'))) {
                    await handleAuthSessionIssue(res.status, res.code);
                    return;
                  }
                  toast(res.message || '撤销失败');
                  return;
                }
                toast('邀请码已撤销');
                render();
              },
            ),
          'warn',
        );
        row.append(meta, revBtn);
        listEl.append(row);
      }
      invCard.append(listEl);
    }
    container.append(invCard);
  }
}

function cleanupHatStudioPreview() {
  if (activeHatCanvas) {
    activeHatCanvas.destroy();
    activeHatCanvas = null;
  }
  if (previewHatStrokes !== null) {
    previewHatStrokes = null;
    syncBunHatOverlay();
  }
}

async function loadRoleHats() {
  const targetRole = role;
  try {
    const [hats, eqId] = await Promise.all([
      hatStore.listHats(targetRole),
      hatStore.getEquippedHatId(targetRole),
    ]);
    if (targetRole !== role) return;
    localHats = hats;
    equippedHatId = eqId;
    equippedHat = hats.find((h) => h.id === eqId) || null;
    syncBunHatOverlay();
    if (tab === 1) render();
  } catch {
    if (targetRole !== role) return;
    localHats = [];
    equippedHatId = null;
    equippedHat = null;
    syncBunHatOverlay();
  }
}

function openHatStudio(existingHat = null, { baseLayerStrokes = [], coCreateTarget = null } = {}) {
  cleanupHatStudioPreview();
  const wrap = document.createElement('div');
  wrap.className = 'hat-studio-wrap';

  const hint = element(
    'p',
    coCreateTarget
      ? '在原帽子上添新的一层（比如蝴蝶结或缎带），原笔迹会被安全保留。'
      : '用手指在虚线头顶上方画一顶帽子，参考轮廓不会进入成品，一笔就能试戴。',
    'hint',
  );
  const canvasBox = document.createElement('div');
  canvasBox.className = 'hat-canvas-box';
  const canvasEl = document.createElement('canvas');
  canvasEl.id = 'hat-canvas';
  canvasEl.setAttribute('aria-label', '帽子手绘画布');
  canvasBox.append(canvasEl);

  const nameInput = document.createElement('input');
  nameInput.id = 'hat-name';
  nameInput.type = 'text';
  nameInput.maxLength = 30;
  nameInput.className = 'hat-name-input';
  nameInput.placeholder = coCreateTarget ? '给合画的新版本起个名字…' : '给帽子起个名字（例如：歪歪小黄帽）';
  nameInput.value = existingHat?.name || '';

  const palette = document.createElement('div');
  palette.className = 'hat-palette';
  const toolbar = document.createElement('div');
  toolbar.className = 'hat-toolbar';

  const statusBox = element('p', '', 'hint');
  statusBox.id = 'hat-studio-status';
  statusBox.hidden = true;

  const actions = document.createElement('div');
  actions.className = 'hat-actions';

  wrap.append(hint, canvasBox, palette, toolbar, nameInput, statusBox, actions);
  modal(coCreateTarget ? '一起画这顶帽子' : existingHat ? '修改手绘帽子' : '画顶帽子', [wrap]);

  const ctrl = createHatCanvas(canvasEl, {
    initialStrokes: existingHat?.strokes || [],
    baseLayerStrokes: baseLayerStrokes.length ? baseLayerStrokes : existingHat?.baseLayerStrokes || [],
    showGuide: true,
    layerAuthor: isFormalAccountMode()
      ? currentDisplayName()
      : data?.members?.[role] || ['小满', '王奶奶', '爸爸'][role] || '家人',
    onChange: () => {
      statusBox.hidden = true;
    },
  });
  activeHatCanvas = ctrl;

  const swatches = [];
  let eraserBtn = null;
  const widthBtns = [];

  for (const c of HAT_COLORS) {
    const b = btn('', () => {
      ctrl.setColor(c.hex, { disableEraser: true });
      swatches.forEach((s) => s.setAttribute('aria-pressed', s === b ? 'true' : 'false'));
      eraserBtn?.setAttribute('aria-pressed', 'false');
    }, 'hat-swatch');
    b.style.background = c.hex;
    b.setAttribute('aria-label', `颜色：${c.name}`);
    b.setAttribute('aria-pressed', c.hex === HAT_COLORS[0].hex ? 'true' : 'false');
    swatches.push(b);
    palette.append(b);
  }

  for (const w of HAT_WIDTHS) {
    const wb = btn(w.name, () => {
      ctrl.setWidth(w.value);
      widthBtns.forEach((x) => x.setAttribute('aria-pressed', x === wb ? 'true' : 'false'));
    }, '');
    wb.setAttribute('aria-pressed', w.id === 'medium' ? 'true' : 'false');
    widthBtns.push(wb);
    toolbar.append(wb);
  }

  eraserBtn = btn('橡皮', () => {
    const next = !ctrl.getToolState().eraser;
    ctrl.setEraser(next);
    eraserBtn.setAttribute('aria-pressed', next ? 'true' : 'false');
  }, '');
  eraserBtn.id = 'hat-eraser';
  eraserBtn.setAttribute('aria-pressed', 'false');

  const undoBtn = btn('撤销', () => ctrl.undo(), '');
  undoBtn.id = 'hat-undo';
  const clearBtn = btn('清空', () => ctrl.clear(), '');
  clearBtn.id = 'hat-clear';
  toolbar.append(eraserBtn, undoBtn, clearBtn);

  function showStudioErr(msg) {
    statusBox.textContent = msg;
    statusBox.hidden = false;
  }

  const tryBtn = btn(
    '试戴看看',
    () => {
      const strokes = ctrl.getStrokes();
      if (isEmptyDrawing(strokes) && isEmptyDrawing(ctrl.getBaseLayerStrokes())) {
        showStudioErr('先在画布上画一笔再试戴吧。');
        return;
      }
      previewHatStrokes = ctrl.getCombinedStrokes();
      syncBunHatOverlay();
      tab = 0;
      render();
      if (voiceState === VOICE_STATES.IDLE && !resting) {
        animatePet('hop');
      }
      toast('已临时试戴在团团头上，点“保存并戴上”即可留存');
    },
    'secondary',
  );
  tryBtn.id = 'hat-try-btn';

  const saveEquipBtn = btn(
    coCreateTarget ? '保存合画版本' : '保存并戴上',
    async () => {
      const strokes = ctrl.getStrokes();
      if (isEmptyDrawing(strokes)) {
        showStudioErr('画布还是空的，先画一笔再保存吧。');
        return;
      }
      const hatName = nameInput.value.trim() || (coCreateTarget ? '全家合画小帽' : '我的小帽子');
      if (coCreateTarget && typeof coCreateTarget.onSave === 'function') {
        await coCreateTarget.onSave({ name: hatName, strokes, showStudioErr });
        return;
      }
      try {
        const saved = await hatStore.saveHat(role, {
          id: existingHat?.id,
          name: hatName,
          authorName: isFormalAccountMode()
            ? currentDisplayName()
            : data?.members?.[role] || ['小满', '王奶奶', '爸爸'][role] || '家人',
          strokes,
          baseLayerStrokes: ctrl.getBaseLayerStrokes(),
          version: existingHat?.version,
          parentId: existingHat?.parentId || null,
          sharedId: existingHat?.sharedId || null,
        });
        await hatStore.equipHat(role, saved.id);
        previewHatStrokes = null;
        if (activeHatCanvas) {
          activeHatCanvas.destroy();
          activeHatCanvas = null;
        }
        sheet.close();
        await loadRoleHats();
        tab = 0;
        render();
        if (voiceState === VOICE_STATES.IDLE && !resting) {
          animatePet('hop');
        }
        toast(`「${saved.name}」戴好啦！`);
      } catch (err) {
        showStudioErr(err?.message || '保存帽子失败，当前画稿仍保留，请稍后重试或先取消退出。');
      }
    },
    'primary',
  );
  saveEquipBtn.id = 'hat-save-btn';

  const saveOnlyBtn = btn(
    '仅保存',
    async () => {
      const strokes = ctrl.getStrokes();
      if (isEmptyDrawing(strokes)) {
        showStudioErr('画布还是空的，先画一笔再保存吧。');
        return;
      }
      try {
        const saved = await hatStore.saveHat(role, {
          id: existingHat?.id,
          name: nameInput.value.trim() || '我的小帽子',
          authorName: isFormalAccountMode()
            ? currentDisplayName()
            : data?.members?.[role] || ['小满', '王奶奶', '爸爸'][role] || '家人',
          strokes,
          baseLayerStrokes: ctrl.getBaseLayerStrokes(),
        });
        previewHatStrokes = null;
        if (activeHatCanvas) {
          activeHatCanvas.destroy();
          activeHatCanvas = null;
        }
        sheet.close();
        await loadRoleHats();
        toast(`已保存「${saved.name}」到本设备。`);
      } catch (err) {
        showStudioErr(err?.message || '保存失败，当前画稿仍保留。');
      }
    },
    'option',
  );
  saveOnlyBtn.id = 'hat-save-only-btn';

  const cancelBtn = btn(
    '取消',
    () => {
      cleanupHatStudioPreview();
      sheet.close();
    },
    'option',
  );
  cancelBtn.id = 'hat-cancel-btn';

  if (coCreateTarget) {
    actions.append(saveEquipBtn, cancelBtn);
  } else {
    actions.append(tryBtn, saveEquipBtn, saveOnlyBtn, cancelBtn);
  }
}

const extras = $('extras');
document.addEventListener('click', event => {
  if (!extras.querySelector('summary').contains(event.target)) extras.open = false;
});
extras.addEventListener('keydown', event => {
  if (event.key === 'Escape') {
    extras.open = false;
    extras.querySelector('summary').focus();
  }
});

// Preserve the forms produced by familyUi, but expose just one task at a time.
const desks = {1: {key:'', offset:0}, 2: {key:'', offset:0}};
const deskSymbols = {
  gift:'M3 9h18v4H3zM5 13v8h14v-8M12 9v12M12 9Q2 9 6 4Q9 1 12 9Q15 1 18 4Q22 9 12 9',
  pocket:'M3 6h18v13H3z M3 6l9 7 9-7',
  challenge:'M5 5H2v4M19 5h3v4M5 19H2v-4M19 19h3v-4M8 10h.1M16 10h.1M8 14q4 4 8 0',
  hat:'M5 16Q5 5 12 5T19 16M4 16Q0 20 7 20H17Q24 20 20 16ZM10 4Q12 1 14 4M5 12H19',
  glossary:'M12 7Q6 4 2 5V19Q7 18 12 21Q17 18 22 19V5Q17 4 12 7V21',
  skill:'M3 20V15H9V10H15V5H21V20ZM3 6H9M6 3V9',
  care:'M4 17Q6 14 6 9A6 6 0 0 1 18 9Q18 14 20 17ZM10 20Q12 23 14 20',
  help:'M2 13l5-6 5 2 4-2 6 5M3 13l6 6 4-3 3 2 5-5M8 12l4-3 5 5',
};
function deskIcon(key) {
  return deskSymbols[key]
    ? '<svg aria-hidden="true" viewBox="0 0 24 24"><path d="'+deskSymbols[key]+'"/></svg>'
    : icon(key);
}

// Original painted-paper illustrations, rendered entirely inline.
function deskArt(family) {
  const shape=family ? `
    <ellipse cx="78" cy="121" rx="64" ry="9" fill="#bd955a" opacity=".25"/>
    <path d="M28 110Q4 90 28 64Q48 81 36 108M115 107Q117 52 142 47Q155 94 115 107" fill="#7e9856"/>
    <path d="M35 70L77 33L121 70V118H35Z" fill="#fff4cb" stroke="#d7aa67" stroke-width="2"/>
    <path d="M94 48V28H107V59" fill="#99593d"/><path d="M25 69L77 24L132 69L125 80L77 42L32 80Z" fill="#c9613a"/>
    <path d="M55 118V96A13 13 0 0 1 81 96V118Z" fill="#7b8b4c"/>
    <circle cx="73" cy="102" r="2" fill="#fff2c4"/>
    <rect x="90" y="81" width="20" height="22" rx="4" fill="#f1ba63"/><path d="M100 81V103M90 92H110" stroke="#fff9df" stroke-width="3"/>
    <path d="M78 75C50 58 76 49 78 61C81 49 105 59 78 75" fill="#dd7858"/>
    <path fill="#52724b" d="M19 118Q8 101 24 105Q29 89 38 104Q51 95 52 119M103 118Q105 95 117 105Q127 86 130 107Q148 102 139 118"/>
    <g fill="#fff0ae"><circle cx="31" cy="108" r="3"/><circle cx="120" cy="110" r="3"/><circle cx="132" cy="112" r="2"/></g>`
  : `
    <ellipse cx="78" cy="120" rx="68" ry="9" fill="#7f853c" opacity=".24"/>
    <path d="M10 82L76 89L141 79L148 112Q111 111 79 125Q36 112 8 115Z" fill="#986143"/>
    <path d="M15 76Q49 72 78 88Q108 67 139 73L144 106Q108 105 78 119Q54 109 12 108Z" fill="#edb95d"/>
    <path d="M15 72Q49 67 78 88Q100 69 138 68L141 100Q104 99 78 117Q48 100 15 103Z" fill="#ffffe5"/>
    <path d="M78 88V115M28 84Q47 82 62 91M28 93Q48 92 62 100M92 94Q102 85 126 82M92 103Q108 93 126 92" stroke="#e3c58e" stroke-width="3" fill="none" stroke-linecap="round"/>
    <path d="M77 89Q70 58 86 32" stroke="#577139" stroke-width="5" fill="none"/>
    <path d="M75 65Q34 70 28 33Q71 32 75 65" fill="#89ae57"/>
    <path d="M78 52Q80 13 121 12Q119 48 78 52" fill="#568345"/>
    <path d="M45 44Q60 50 73 63M82 48Q92 33 107 25" fill="none" stroke="#bad17a" stroke-width="3"/>
    <path d="M112 99L116 122L108 118L102 126L99 102Z" fill="#dc6948"/>`;
  return '<svg class="desk-art" aria-hidden="true" viewBox="0 0 156 140">'+shape+
    '<path d="M25 15L28 23L36 26L28 29L25 37L22 29L14 26L22 23ZM130 28L132 34L138 36L132 38L130 44L128 38L122 36L128 34Z" fill="#efa533"/></svg>';
}

function organizePage(which) {
  const family = which === 2, state = desks[which];
  const [title, hint, action, ...content] = Array.from(page.children);
  const front = element('div','','desk-front');
  const intro = element('div','','desk-intro');
  const body = element('div','','desk-copy');
  const index = new Map();
  const section = key => {
    if (!index.has(key)) {
      const view = element('section','','desk-detail');
      view.dataset.destination = key;
      view.id = 'desk-' + key;
      index.set(key,view);
    }
    return index.get(key);
  };
  let dest = family ? 'members' : 'lesson';
  const direct = [];
  for (const node of content) {
    if (node.dataset.shelf) dest = node.dataset.shelf;
    if (family && node.id === 'vision-helper-card') dest = 'vision';
    if (family && node.id === 'wishes-card') dest = 'wish';
    if (node.tagName === 'BUTTON' && !node.dataset.shelf) {
      direct.push(node);
      continue;
    }
    section(dest).append(node);
  }
  function display(key, change=false) {
    if (!index.has(key)) key='';
    if (change && key && !state.key) state.offset=page.scrollTop;
    const previous=state.key;
    state.key=key;
    front.hidden=!!key;
    for (const [id,panel] of index) panel.hidden=id!==key;
    if (change) {
      const focus=key?index.get(key).querySelector('.desk-back'):front.querySelector('[data-open="'+previous+'"]');
      focus?.focus({preventScroll:true});
      page.scrollTop=key?0:state.offset;
    }
  }
  const labels = new Map();
  function destination(key,name,desc,glyph=key) {
    const target=section(key);
    labels.set(key,name);
    const b=btn('',()=>display(key,true),'desk-link');
    b.dataset.open=key;
    b.setAttribute('aria-label',name);
    b.setAttribute('aria-controls',target.id);
    const symbol=element('span','','desk-symbol');
    symbol.innerHTML=deskIcon(glyph);
    const words=element('span','','desk-words');
    words.append(element('strong',name),element('small',desc));
    b.append(symbol, words);
    return b;
  }
  function cluster(label, className, ...actions) {
    const group=element('div','',className);
    group.append(...actions);
    if(label) front.append(element('h2',label,'desk-heading'));
    front.append(group);
  }
  body.append(title,hint,action);
  intro.append(body);
  intro.insertAdjacentHTML('beforeend',deskArt(family));
  front.append(intro);
  if (family) {
    const members=section('members');
    const fam=isFormalAccountMode()?authStore.state.family:null;
    const people=fam?.members || data.members.map((name,role)=>({name,role}));
    const summary=element('div','','desk-people');
    const strip=element('div','','desk-strip');
    for(const m of people) {
      const person=element('div','','desk-person');
      const tag=m.role===role?'我':m.admin?'管理员':'';
      person.append(avatar(m.role,m.name),element('span',m.name),element('small',tag));
      strip.append(person);
    }
    const tools=element('div','','desk-tools');
    const manage=destination('members',fam?'管理成员':'成员详情','','家庭');
    const refresh=members.querySelector('.section-head button');
    tools.append(manage);
    if(refresh) tools.append(refresh);
    const invite=members.querySelector('#acct-create-invite-btn');
    if(invite) tools.append(invite);
    summary.append(strip,tools);
    front.append(summary);
    const invites=members.querySelector('#acct-invites-card');
    if (invites) {
      const once=invites.querySelector('#acct-invite-once');
      if (once) {
        const note=element('div','','desk-once');
        note.append(once,element('small','仅私下发送给预期家人，24 小时内可使用一次。'));
        front.append(note);
      }
    }
    cluster('和家人一起','desk-pair',
      destination('gift','选礼','给家人准备惊喜'),
      destination('pocket','时空口袋','留给未来的留言'));
    cluster('','desk-rows',
      destination('challenge','默契挑战','猜猜家人的选择'),
      destination('help','家人互助','双方同意后再牵线'),
      destination('care','关怀提醒','设置提醒和安静时段'),
      destination('vision','照片观察','看照片里的变化','回忆'),
      destination('wish','心愿授权','管理谁能使用我的心愿','heart'));
  } else {
    hint.textContent=data.learned.length?'已学会 '+data.learned.length+' 个本领':'从一句家里的口头禅开始';
    cluster('一起创造','desk-pair',
      destination('hat','画顶帽子','和家人一起画'),
      destination('sound','声音照片','录下生活里的声音','wave'));
    const lessons=section('lesson');
    if(!lessons.childElementCount) lessons.append(element('p','还没学过本领。回到成长页，点「教我新本领」试试。','hint'));
    cluster('成长手册','desk-rows',
      destination('lesson','已学本领',data.learned.length ? '已学 '+data.learned.length+' 个，查看家人反馈' : '学习记录和家人反馈','成长'),
      destination('glossary','家庭词典','收下家里特有的叫法'),
      destination('skill','分步技能','教团团一步步做事'),
      destination('room','装扮小屋','喂点心、换摆件','小屋'),
      destination('wish','记忆与心愿','管理个人记忆和授权','heart'));
  }
  if (direct.length) cluster('','desk-direct',...direct);
  for(const [key,panel] of index) {
    const lead=panel.querySelector(':scope > .section-head');
    if (lead && !lead.querySelector('button') && !['members','hat','lesson'].includes(key)) lead.remove();
    const sectionTitle=lead?.querySelector('h2');
    const subtitles={pocket:'我的留言',sound:'家人的录音',glossary:'家里的叫法',challenge:'家庭问答',hat:'我的帽子'};
    if(sectionTitle && subtitles[key]) sectionTitle.textContent=subtitles[key];
    const top=element('div','','desk-topic');
    const back=btn(family?'家庭':'成长',()=>display('',true),'desk-back');
    back.setAttribute('aria-label',family?'返回家庭':'返回成长');
    top.append(back,element('h1',labels.get(key)||''));
    panel.prepend(top);
  }
  page.replaceChildren(front,...index.values());
  display(state.key);
}
function render() {
  const roleButton = $('role');
  roleButton.innerHTML = icon('down');
  roleButton.setAttribute('aria-label', isFormalAccountMode() ? '我的账号与设置' : '切换演示角色');
  roleButton.prepend(avatar(role, currentDisplayName()), currentDisplayName());
  home.hidden = tab !== 0 || appMode === 'complex';
  const complexEl = $('complex-chat');
  if (complexEl) complexEl.hidden = tab !== 0 || appMode !== 'complex';
  const audioBtn = $('audio');
  if (audioBtn) audioBtn.hidden = appMode === 'complex';
  page.hidden = tab === 0;
  page.dataset.view = ['home','growth','family','memories'][tab];
  page.replaceChildren();
  document.querySelectorAll('nav button').forEach((b, i) => b.setAttribute('aria-current', i === tab ? 'true' : 'false'));
  const shellEl = $('shell');
  if (shellEl) shellEl.dataset.appMode = appMode;
  const modeChatBtn = $('mode-chat-btn');
  const modeComplexBtn = $('mode-complex-btn');
  if (modeChatBtn) {
    modeChatBtn.classList.toggle('is-active', appMode === 'chat');
    modeChatBtn.setAttribute('aria-pressed', appMode === 'chat' ? 'true' : 'false');
  }
  if (modeComplexBtn) {
    modeComplexBtn.classList.toggle('is-active', appMode === 'complex');
    modeComplexBtn.setAttribute('aria-pressed', appMode === 'complex' ? 'true' : 'false');
  }

  const q = $('quick');
  if (tab) extras.open = false;
  q.replaceChildren();
  const riddle = $('riddle');
  riddle.replaceChildren();
  function chip(label, k, fn, target = q) {
    const b = btn(label, fn, '');
    b.prepend(document.createRange().createContextualFragment(icon(k)));
    target.append(b);
  }
  if (/我猜|提示已经|^提示：/.test(bubble.textContent)) {
    chip('猜一猜', 'game', () => compose('我猜'), riddle);
    chip('揭晓', 'heart', () => talk('揭晓'), riddle);
  } else {
    chip('声音照片', 'game', game);
    chip('教我本领', '成长', teach);
    if (!legacyVoiceMode) {
      const modeChip = btn(
        recInputMode === 'tap' ? '按住说话' : '点按模式',
        () => setRecInputMode(recInputMode === 'tap' ? 'hold' : 'tap'),
        '',
      );
      modeChip.id = 'mode-chip';
      modeChip.setAttribute(
        'aria-label',
        recInputMode === 'tap' ? '切换为按住说话模式' : '切换为适合老人的点按说话模式',
      );
      q.append(modeChip);
    }
  }
  familyUi.renderHomeExtras(q, home);
  syncVoiceUI();
  if (!tab) return;
  if (!data) {
    if (tab === 2 && isFormalAccountMode() && authStore.state.family) {
      const fam = authStore.state.family;
      page.append(
        element('h1', fam.name || '我们一家'),
        element('p', `正式家庭账号 · 共 ${fam.members.length} 位成员，正在加载家庭动态…`, 'hint'),
      );
      renderFormalFamilySection(page);
    }
    return;
  }

  function heading(title, detail, action, fn) {
    page.append(element('h1', title), element('p', detail, 'hint'), btn(action, fn, 'primary'));
  }

  if (tab === 1) {
    heading(
      '团团的成长',
      data.learned.length
        ? '家人教了我 ' + data.learned.length + ' 条玩法，点进小屋一起试试。'
        : '第一课，从你最拿手的事情开始。',
      '教我新本领',
      teach,
    );
    for (const x of data.learned) {
      page.append(
        line(x.name + ' 教的', x.body, withdraw(x, 'unteach'), avatar(data.members.indexOf(x.name))),
      );
    }

    const hatSectionHead = document.createElement('div');
    hatSectionHead.className = 'section-head';
    hatSectionHead.dataset.shelf = 'hat';
    hatSectionHead.append(
      element('h2', '手绘小帽子（本设备）'),
      btn('画顶帽子', () => openHatStudio(), 'primary'),
    );
    page.append(hatSectionHead);
    page.append(
      element(
        'p',
        isFormalAccountMode()
          ? '你画的帽子会直接戴在团团头上，默认仅当前账号在本设备可见。'
          : '你画的帽子会直接戴在团团头上，默认仅当前演示角色在本设备可见。',
        'hint',
      ),
    );

    const hatGrid = document.createElement('div');
    hatGrid.className = 'hat-grid';
    hatGrid.id = 'local-hat-list';
    if (!localHats.length) {
      const emptyCard = document.createElement('div');
      emptyCard.className = 'card-box';
      emptyCard.append(element('p', '还没有手绘帽子。点「画顶帽子」，一笔就能给团团试戴！', 'hint'));
      hatGrid.append(emptyCard);
    } else {
      for (const h of localHats) {
        const card = document.createElement('div');
        card.className = 'hat-card';
        const thumb = document.createElement('div');
        thumb.className = 'hat-card-thumb';
        thumb.append(
          createHatPreviewSvgElement(h.strokes, {
            cropped: true,
            baseLayerStrokes: h.baseLayerStrokes || [],
          }),
        );
        const body = document.createElement('div');
        body.className = 'hat-card-body';
        const titleEl = element('strong', h.name);
        if (h.id === equippedHatId) {
          titleEl.append(element('span', '佩戴中', 'badge'));
        }
        body.append(
          titleEl,
          element('small', `${h.authorName || '我'} 画 · v${h.version || 1} · 仅本设备当前角色可见`),
        );
        const btns = document.createElement('div');
        btns.className = 'hat-card-btns';
        const isEq = h.id === equippedHatId;
        btns.append(
          btn(
            isEq ? '摘下' : '戴上',
            async () => {
              try {
                if (isEq) {
                  await hatStore.unequipHat(role);
                  toast('已摘下帽子');
                } else {
                  await hatStore.equipHat(role, h.id);
                  toast(`已给团团戴上「${h.name}」`);
                }
                await loadRoleHats();
              } catch (err) {
                toast(err?.message || '操作失败');
              }
            },
            isEq ? 'equipped' : '',
          ),
          btn('重画/改名', () => openHatStudio(h), ''),
          btn(
            '删除',
            () =>
              confirmAction('删除这顶帽子？', `「${h.name}」删除后不会再出现在本设备列表中。`, async () => {
                try {
                  await hatStore.deleteHat(role, h.id);
                  sheet.close();
                  await loadRoleHats();
                  toast('已删除帽子');
                } catch (err) {
                  toast(err?.message || '删除失败');
                }
              }),
            'warn',
          ),
        );
        body.append(btns);
        card.append(thumb, body);
        hatGrid.append(card);
      }
    }
    page.append(hatGrid);

    if (data.learned.some((x) => x.body === '给耳朵拍照片')) page.append(btn('来玩声音照片', game));
    const memoryLink = btn('查看个人记忆', personal);
    memoryLink.dataset.shelf = 'wish';
    page.append(memoryLink);
    familyUi.renderGrowthExtensions(page, localHats);
    organizePage(1);
  }
  if (tab === 2) {
    if (isFormalAccountMode()) {
      const fam = authStore.state.family;
      heading(
        fam?.name || '我们一家',
        `${fam?.members?.length || data.members.length} 位成员 · 私聊仅自己可见`,
        fam?.is_admin ? '账号与设置' : '账号与微信绑定',
        openAccountSettingsModal,
      );
      renderFormalFamilySection(page);
      page.append(btn('一起玩声音照片', game), btn('看看家庭回忆', () => navigate(3)));
      familyUi.renderFamilyExtensions(page);
    } else {
      heading('我们一家', '3 位成员 · 演示家庭', '切换演示角色', choose);
      data.members.forEach((name, i) =>
        page.append(
          line(
            name + (role === i ? ' · 当前角色' : ''),
            '教了 ' +
              data.learned.filter((x) => x.name === name).length +
              ' 条玩法，分享了 ' +
              data.album.filter((x) => x.name === name).length +
              ' 张回忆卡',
            null,
            avatar(i),
          ),
        ),
      );
      page.append(btn('一起玩声音照片', game), btn('看看家庭回忆', () => navigate(3)));
      familyUi.renderFamilyExtensions(page);
    }
  }
  if (tab === 2) organizePage(2);
  if (tab === 3) {
    heading('家庭回忆', '家人亲手分享的瞬间。私聊不会自动放进来。', '写一张回忆卡', album);
    if (!data.album.length) {
      page.append(line('第一张，留给今天', '还记得家里叫你回去吃饭的声音吗？'));
    }
    for (const x of data.album) {
      page.append(
        line(
          x.name + ' · ' + new Date(x.at * 1000).toLocaleDateString('zh-CN'),
          x.body,
          withdraw(x, 'remove'),
          avatar(data.members.indexOf(x.name)),
        ),
      );
    }
    familyUi.renderMemoryExtensions(page);
  }
}

function setAppMode(nextMode) {
  const target = nextMode === 'complex' ? 'complex' : 'chat';
  if (target === appMode && tab === 0) return;
  if (target === 'complex') {
    cancelActiveTurn({ silent: true });
    recorder.cancel('mode-switch');
    discardCurrentClip();
    if (sessionMode !== 'off') endContinuous('');
    voice.cancel();
  } else {
    complexChat?.stopVoice?.();
  }
  appMode = target;
  tab = 0;
  render();
  if (appMode === 'complex') complexChat?.syncJobs?.();
}

const complexRoot = $('complex-chat');
if (complexRoot) {
  complexChat = createComplexChatController({
    rootEl: complexRoot,
    getRole: () => role,
    getFamilyHeader: () => getFamilyRevisionValue(),
    getVoiceCaps: () => serverVoiceCaps,
    isVisible: () => appMode === 'complex' && tab === 0,
    onRunningChange: (isRunning) => {
      const btnEl = $('mode-complex-btn');
      if (btnEl) btnEl.classList.toggle('has-job', Boolean(isRunning));
    },
    onJobDone: () => {
      toast('复杂模式回答已完成，点顶部「复杂」查看');
    },
    primeAudio: () => voicePlayer.prime(),
    playAudioBlob: (blob) => voicePlayer.playBlob(blob),
    stopAudio: () => voicePlayer.stop(),
    onRecorderDiag: (diag) => applyRecorderDiag(diag),
    onRecorderEvent: (stage, code, ms, isFailure, diag) => {
      if (diag) applyRecorderDiag(diag);
      recordDiag(stage, code, ms, isFailure);
    },
    onUploadStatus: (status) => {
      voiceDiag.uploadStatus = sanitizeDiagToken(status, 'idle');
    },
    transcribeClip: async ({ blob, mimeType, eventId, signal }) => {
      const myRole = role;
      const res = await fetch('/api/voice/transcribe', {
        method: 'POST',
        headers: buildAccountHeaders({
          'Content-Type': mimeType || 'audio/wav',
          'X-NHB-Role': String(myRole),
          'X-NHB-Event': eventId,
        }),
        body: blob,
        signal,
      });
      if (!res.ok) {
        let code = `http-${res.status}`;
        try {
          const err = await res.json();
          code = err?.detail || err?.code || code;
        } catch { /* ignore */ }
        if (isFormalAccountMode() && (res.status === 401 || (res.status === 409 && (code === 'REFRESH_FAMILY' || code === 'SESSION_CHANGED')))) {
          await handleAuthSessionIssue(res.status, code);
        }
        const error = new Error(translateVoiceApiError(res.status, code));
        error.code = code;
        throw error;
      }
      const payload = await res.json();
      return payload?.text || '';
    },
    speakReplyBlob: async ({ eventId, replyId, signal }) => {
      const myRole = role;
      const res = await fetch('/api/voice/speak', {
        method: 'POST',
        headers: buildAccountHeaders({ 'Content-Type': 'application/json' }),
        body: JSON.stringify({
          role: myRole,
          event: eventId,
          reply_id: replyId,
          voice: selectedTtsVoice,
        }),
        signal,
      });
      if (!res.ok) {
        let code = `http-${res.status}`;
        try {
          const err = await res.json();
          code = err?.detail || err?.code || code;
        } catch { /* ignore */ }
        if (isFormalAccountMode() && (res.status === 401 || (res.status === 409 && (code === 'REFRESH_FAMILY' || code === 'SESSION_CHANGED')))) {
          await handleAuthSessionIssue(res.status, code);
        }
        throw new Error(translateVoiceApiError(res.status, code));
      }
      const buf = await res.arrayBuffer();
      return new Blob([buf], { type: res.headers.get('content-type') || 'audio/wav' });
    },
    toast,
    onAuthError: (status, code) => handleAuthSessionIssue(status, code),
    onOpenGiftTab: () => {
      desks[2] = { key: 'gifts', offset: 0 };
      navigate(2);
    },
  });
}
$('mode-chat-btn')?.addEventListener('click', () => setAppMode('chat'));
$('mode-complex-btn')?.addEventListener('click', () => setAppMode('complex'));
document.addEventListener('visibilitychange', () => {
  if (!document.hidden && (!isFormalAccountMode() || authStore?.state?.authenticated)) {
    complexChat?.syncJobs?.();
  }
});

function navigate(i) {
  if (i !== 0) {
    complexChat?.stopVoice?.();
    cancelActiveTurn({ silent: true });
    recorder.cancel('navigate');
    discardCurrentClip();
  }
  if (i !== 0 && sessionMode !== 'off') {
    endContinuous('');
  } else if (pending && sessionMode === 'off') {
    return;
  } else if (i !== 0) {
    voice.cancel();
  }
  if (i === 1 || i === 2) desks[i] = {key:'',offset:0};
  tab = i;
  render();
  page.scrollTop = 0;
  refresh();
  familyUi.refreshAll();
}

labels.forEach((name, i) => {
  const b = btn(name, () => navigate(i), '');
  b.innerHTML = icon(name) + name;
  document.querySelector('nav').append(b);
});

async function bootApp() {
  if (forcedAccountEntry) {
    syncAuthGateView();
  }
  const res = await authStore.checkSession();
  applyAuthStateAfterSync(res, { forceReload: true });
}
bootApp();

window.addEventListener('online', () => {
  if (sessionMode === 'continuous' && voiceState === VOICE_STATES.ERROR) {
    setVoiceState(VOICE_STATES.PAUSED, '网络恢复啦，点“继续对话”接着聊。');
  }
  if (isFormalAccountMode() && (!authStore.state.authenticated || !authStore.state.family)) {
    bootApp();
    return;
  }
  if (!serverVoiceCaps.asrAvailable) loadVoiceCapabilities();
  refresh();
});

window.addEventListener('offline', () => {
  if (sessionMode === 'continuous') {
    clearResumeTimer();
    voice.cancel();
    setVoiceError('网络已断开，连网后点“重试语音”，或直接打字。', {
      stage: 'network',
      code: 'offline',
    });
  }
});

function handleBackground() {
  complexChat?.stopVoice?.();
  if (activeTurnStage || voicePlayer.isPlaying()) {
    cancelActiveTurn({ silent: true });
  }
  if (recorder.isActive()) {
    recorder.cancel('background');
  }
  stopPreviewPlayback();
  familyUi.revokeAllMedia();
  familyUi.giftStore?.cancelStagedVision?.();
  if (
    sessionMode !== 'off' ||
    pending ||
    voice.isPreparing() ||
    voice.isListening() ||
    voice.isSpeaking()
  ) {
    endContinuous(
      sessionMode === 'continuous' ? '刚才切到后台，已停止录音和朗读。想聊时再点“开始对话”。' : '',
      { keepResting: resting },
    );
  }
}

document.addEventListener('visibilitychange', () => {
  if (document.hidden) {
    handleBackground();
  } else if (!pending) {
    if (isFormalAccountMode() && (!authStore.state.authenticated || !authStore.state.family)) {
      return;
    }
    if (isFormalAccountMode()) {
      authStore.checkSession().then((res) => {
        if (!res.ok || !authStore.state.authenticated || !authStore.state.family) {
          applyAuthStateAfterSync(res);
          return;
        }
        if (role !== authStore.state.family.role) {
          applyAuthStateAfterSync(res, { forceReload: true });
          return;
        }
        refresh();
        familyUi.refreshAll();
      });
      return;
    }
    refresh();
    familyUi.refreshAll();
  }
});

window.addEventListener('pagehide', handleBackground);

document.addEventListener('keydown', (e) => {
  if (e.key === 'Escape' && !sheet.open) {
    if (appMode === 'complex') {
      complexChat?.stopVoice?.();
    }
    if (recorder.isActive()) {
      e.preventDefault();
      recorder.cancel('escape');
      return;
    }
    if (activeTurnStage || voicePlayer.isPlaying()) {
      e.preventDefault();
      cancelActiveTurn({ announce: true });
      return;
    }
    if (sessionMode !== 'off') {
      e.preventDefault();
      endContinuous('已结束连续对话。');
    }
  }
});

let swReloadPending = false;

function promptIdleReload() {
  if (
    !swReloadPending ||
    pending ||
    previewPlaying ||
    recorder.isActive() ||
    sessionMode !== 'off' ||
    voice.isPreparing() ||
    voice.isListening() ||
    voice.isSpeaking()
  ) {
    return;
  }
  swReloadPending = false;
  toast('发现新版本，正在为你刷新小屋…');
  setTimeout(() => {
    if (
      !pending &&
      !previewPlaying &&
      !recorder.isActive() &&
      sessionMode === 'off' &&
      !voice.isPreparing() &&
      !voice.isListening() &&
      !voice.isSpeaking()
    ) {
      window.location.reload();
    }
  }, 600);
}

if ('serviceWorker' in navigator) {
  const hadController = Boolean(navigator.serviceWorker.controller);
  navigator.serviceWorker.addEventListener('controllerchange', () => {
    if (!hadController) return;
    swReloadPending = true;
    promptIdleReload();
  });
  navigator.serviceWorker
    .register('/sw.js')

    .catch(() => toast('暂时无法启用离线小屋'));
}


// Keep the SVG fallback usable on older devices and while the room decodes.
import('./plush_rig.js').then(({mountRig}) => mountRig({
  scene: $('scene'), bun: $('bun'), home,
  onDrag() {
    if (recorder.isActive() || pending) return;
    if (sessionMode === 'continuous') {
      pauseContinuous('摸摸团团，已暂停倾听。点继续对话再开麦。');
    } else if (playingClip) {
      cancelActiveTurn({silent:true});
      setVoiceState(VOICE_STATES.IDLE, '');
    }
  },
})).catch(() => { $('scene').dataset.rig = 'fallback'; });
