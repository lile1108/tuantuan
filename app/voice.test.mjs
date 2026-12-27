import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';
import { fileURLToPath } from 'node:url';

import {
  BUILD_VERSION,
  VOICE_STATES,
  classifyUtterance,
  createVoice,
  probeVoiceCapabilities,
} from './voice.js';
import { createVoicePlayer } from './voice_player.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));

function snapshotGlobals() {
  return {
    SpeechRecognition: globalThis.SpeechRecognition,
    webkitSpeechRecognition: globalThis.webkitSpeechRecognition,
    speechSynthesis: globalThis.speechSynthesis,
    SpeechSynthesisUtterance: globalThis.SpeechSynthesisUtterance,
  };
}

function restoreGlobals(saved) {
  for (const [key, value] of Object.entries(saved)) {
    if (value === undefined) {
      delete globalThis[key];
    } else {
      globalThis[key] = value;
    }
  }
}

function createFakeSpeechEnv({
  useWebkit = false,
  throwOnStart = null,
  autoStart = true,
} = {}) {
  const instances = [];
  let startCount = 0;

  class FakeSpeechRecognition {
    constructor() {
      this.lang = '';
      this.continuous = true;
      this.interimResults = true;
      this.maxAlternatives = 1;
      this.started = false;
      this.stopped = false;
      this.aborted = false;
      this.onstart = null;
      this.onaudiostart = null;
      this.onresult = null;
      this.onerror = null;
      this.onend = null;
      instances.push(this);
    }

    start() {
      startCount += 1;
      if (typeof throwOnStart === 'function') {
        throwOnStart(startCount, this);
      }
      this.started = true;
      if (autoStart && typeof this.onstart === 'function') {
        this.onstart();
      }
    }

    emitStart() {
      if (typeof this.onstart === 'function') {
        this.onstart();
      }
    }

    stop() {
      this.stopped = true;
    }

    abort() {
      this.aborted = true;
    }

    emitResult(items, resultIndex = 0) {
      if (typeof this.onresult === 'function') {
        this.onresult({ resultIndex, results: items });
      }
    }

    emitError(error) {
      if (typeof this.onerror === 'function') {
        this.onerror({ error });
      }
    }

    emitEnd() {
      if (typeof this.onend === 'function') {
        this.onend();
      }
    }
  }

  const spoken = [];
  let cancelCalls = 0;
  let resumeCalls = 0;

  class FakeUtterance {
    constructor(text) {
      this.text = text;
      this.lang = '';
      this.voice = null;
      this.volume = 1;
      this.rate = 1;
      this.onstart = null;
      this.onend = null;
      this.onerror = null;
    }
  }

  const fakeSynth = {
    getVoices() {
      return [
        { name: 'English', lang: 'en-US' },
        { name: 'Chinese', lang: 'zh-CN' },
      ];
    },
    speak(utterance) {
      spoken.push(utterance);
    },
    cancel() {
      cancelCalls += 1;
    },
    resume() {
      resumeCalls += 1;
    },
  };

  delete globalThis.SpeechRecognition;
  delete globalThis.webkitSpeechRecognition;
  if (useWebkit) {
    globalThis.webkitSpeechRecognition = FakeSpeechRecognition;
  } else {
    globalThis.SpeechRecognition = FakeSpeechRecognition;
  }
  globalThis.speechSynthesis = fakeSynth;
  globalThis.SpeechSynthesisUtterance = FakeUtterance;

  return {
    instances,
    spoken,
    getCancelCalls: () => cancelCalls,
    getResumeCalls: () => resumeCalls,
  };
}

test('createVoice returns false flags and Chinese errors when browser APIs are unavailable', () => {
  const saved = snapshotGlobals();
  try {
    delete globalThis.SpeechRecognition;
    delete globalThis.webkitSpeechRecognition;
    delete globalThis.speechSynthesis;
    delete globalThis.SpeechSynthesisUtterance;

    const states = [];
    const errors = [];
    const texts = [];

    const voice = createVoice({
      onText: (t) => texts.push(t),
      onState: (s) => states.push(s),
      onError: (e) => errors.push(e),
    });

    assert.strictEqual(voice.supported, false);
    assert.strictEqual(voice.canSpeak, false);
    assert.strictEqual(typeof voice.start, 'function');
    assert.strictEqual(typeof voice.stop, 'function');
    assert.strictEqual(typeof voice.speak, 'function');
    assert.strictEqual(typeof voice.cancel, 'function');

    assert.strictEqual(voice.start(), false);
    assert.strictEqual(voice.speak('你好奶黄包'), false);
    voice.stop();
    voice.cancel();

    assert.deepEqual(states, []);
    assert.deepEqual(texts, []);
    assert.equal(errors.length, 2);
    assert.match(errors[0], /不支持语音输入/);
    assert.match(errors[1], /不支持语音朗读/);
  } finally {
    restoreGlobals(saved);
  }
});

test('createVoice supports webkitSpeechRecognition, filters interim results, and emits only final Chinese text', () => {
  const saved = snapshotGlobals();
  try {
    const env = createFakeSpeechEnv({ useWebkit: true });
    const states = [];
    const texts = [];
    const errors = [];

    const voice = createVoice({
      onText: (t) => texts.push(t),
      onState: (s) => states.push(s),
      onError: (e) => errors.push(e),
    });

    assert.strictEqual(voice.supported, true);
    assert.strictEqual(voice.canSpeak, true);

    assert.strictEqual(voice.start(), true);
    assert.deepEqual(states, ['listening']);
    assert.equal(env.instances.length, 1);

    const rec = env.instances[0];
    assert.equal(rec.lang, 'zh-CN');
    assert.equal(rec.continuous, false);
    assert.equal(rec.interimResults, false);

    // Interim result must be ignored
    rec.emitResult([{ isFinal: false, 0: { transcript: '今天天气' } }]);
    assert.deepEqual(texts, []);

    // Stop allows final result to arrive before end
    voice.stop();
    assert.equal(rec.stopped, true);
    rec.emitResult([{ isFinal: true, 0: { transcript: '  今天天气真好  ' } }]);
    rec.emitEnd();

    assert.deepEqual(texts, ['今天天气真好']);
    assert.deepEqual(states, ['listening', 'idle']);
    assert.deepEqual(errors, []);
  } finally {
    restoreGlobals(saved);
  }
});

test('cancel aborts recording and TTS immediately and discards late-arriving results and errors', () => {
  const saved = snapshotGlobals();
  try {
    const env = createFakeSpeechEnv();
    const states = [];
    const texts = [];
    const errors = [];

    const voice = createVoice({
      onText: (t) => texts.push(t),
      onState: (s) => states.push(s),
      onError: (e) => errors.push(e),
    });

    assert.strictEqual(voice.speak('欢迎回到小屋'), true);
    assert.equal(env.spoken.length, 1);
    const firstUtterance = env.spoken[0];
    assert.equal(firstUtterance.lang, 'zh-CN');
    assert.equal(firstUtterance.voice?.lang, 'zh-CN');

    assert.strictEqual(voice.start(), true);
    assert.deepEqual(states, ['listening']);
    const rec = env.instances[0];

    const cancelsBefore = env.getCancelCalls();
    voice.cancel();

    assert.equal(rec.aborted, true);
    assert.equal(env.getCancelCalls(), cancelsBefore + 1);
    assert.deepEqual(states, ['listening', 'idle']);

    // Late events from cancelled recognition and utterance must be discarded
    rec.emitResult([{ isFinal: true, 0: { transcript: '迟到的识别文本' } }]);
    rec.emitError('aborted');
    rec.emitEnd();
    firstUtterance.onerror?.({ error: 'synthesis-failed' });
    firstUtterance.onend?.();

    assert.deepEqual(texts, []);
    assert.deepEqual(errors, []);
    assert.deepEqual(states, ['listening', 'idle']);
  } finally {
    restoreGlobals(saved);
  }
});

test('recognition errors emit Chinese messages and return state to idle', () => {
  const saved = snapshotGlobals();
  try {
    const env = createFakeSpeechEnv();
    const states = [];
    const errors = [];

    const voice = createVoice({
      onState: (s) => states.push(s),
      onError: (e) => errors.push(e),
    });

    voice.start();
    env.instances[0].emitError('not-allowed');
    assert.deepEqual(states, ['listening', 'idle']);
    assert.match(errors[0], /麦克风权限/);

    voice.start();
    env.instances[1].emitError('network');
    assert.deepEqual(states, ['listening', 'idle', 'listening', 'idle']);
    assert.match(errors[1], /网络异常/);
  } finally {
    restoreGlobals(saved);
  }
});

test('speak ignores empty strings and cancels previous speech before speaking new text', () => {
  const saved = snapshotGlobals();
  try {
    const env = createFakeSpeechEnv();
    const errors = [];

    const voice = createVoice({
      onError: (e) => errors.push(e),
    });

    assert.strictEqual(voice.speak('   '), false);
    assert.equal(env.spoken.length, 0);

    assert.strictEqual(voice.speak('你好呀'), true);
    assert.equal(env.spoken.length, 1);
    assert.equal(env.spoken[0].text, '你好呀');
    assert.equal(env.getCancelCalls(), 1);
    assert.deepEqual(errors, []);
  } finally {
    restoreGlobals(saved);
  }
});

test('anti-echo: speak aborts active recognition first and ignores late recognition callbacks', () => {
  const saved = snapshotGlobals();
  try {
    const env = createFakeSpeechEnv();
    const states = [];
    const texts = [];
    const speakEvents = [];

    const voice = createVoice({
      onText: (t) => texts.push(t),
      onState: (s) => states.push(s),
      onSpeakStart: () => speakEvents.push('start'),
      onSpeakEnd: () => speakEvents.push('end'),
    });

    assert.strictEqual(voice.start(), true);
    const rec = env.instances[0];
    assert.strictEqual(voice.isListening(), true);

    assert.strictEqual(voice.speak('奶黄包在回答你啦'), true);
    assert.strictEqual(rec.aborted, true);
    assert.strictEqual(voice.isListening(), false);
    assert.strictEqual(voice.isSpeaking(), true);
    assert.deepEqual(states, ['listening', 'idle']);

    // Late recognition event after TTS started must not emit
    rec.emitResult([{ isFinal: true, 0: { transcript: '奶黄包在回答你啦' } }]);
    assert.deepEqual(texts, []);

    const utterance = env.spoken[0];
    utterance.onstart?.();
    utterance.onend?.();
    assert.deepEqual(speakEvents, ['start', 'end']);
    assert.strictEqual(voice.isSpeaking(), false);
  } finally {
    restoreGlobals(saved);
  }
});

test('duplicate final onresult callbacks in a single turn only emit onText once', () => {
  const saved = snapshotGlobals();
  try {
    const env = createFakeSpeechEnv();
    const texts = [];
    const interims = [];
    const ends = [];

    const voice = createVoice({
      onText: (t) => texts.push(t),
      onInterim: (t) => interims.push(t),
      onRecognitionEnd: (info) => ends.push(info),
    });

    assert.strictEqual(voice.start({ interim: true }), true);
    const rec = env.instances[0];
    assert.strictEqual(rec.interimResults, true);

    rec.emitResult([{ isFinal: false, 0: { transcript: '今天去' } }]);
    rec.emitResult([{ isFinal: true, 0: { transcript: '今天去公园了' } }]);
    rec.emitResult([{ isFinal: true, 0: { transcript: '今天去公园了' } }]);
    rec.emitResult([{ isFinal: true, 0: { transcript: '多余回调' } }]);
    rec.emitEnd();

    assert.deepEqual(interims, ['今天去']);
    assert.deepEqual(texts, ['今天去公园了']);
    assert.equal(ends.length, 1);
    assert.strictEqual(ends[0].hadResult, true);
  } finally {
    restoreGlobals(saved);
  }
});

test('interrupting speech discards old utterance onend and allows clean listening restart', () => {
  const saved = snapshotGlobals();
  try {
    const env = createFakeSpeechEnv();
    const ends = [];
    const errors = [];

    const voice = createVoice({
      onSpeakEnd: () => ends.push('global-end'),
      onError: (msg) => errors.push(msg),
    });

    let localEnds = 0;
    assert.strictEqual(
      voice.speak('这是一句很长的回复', {
        onEnd: () => {
          localEnds += 1;
        },
      }),
      true,
    );
    const oldUtterance = env.spoken[0];

    voice.stopSpeech();
    assert.strictEqual(voice.isSpeaking(), false);
    assert.strictEqual(voice.start(), true);

    // Late callbacks from interrupted utterance must be discarded
    oldUtterance.onend?.();
    oldUtterance.onerror?.({ error: 'synthesis-failed' });

    assert.equal(localEnds, 0);
    assert.deepEqual(ends, []);
    assert.deepEqual(errors, []);
    assert.strictEqual(voice.isListening(), true);
  } finally {
    restoreGlobals(saved);
  }
});

test('auto-restart failure maps to auto-start-blocked for graceful Safari/PWA fallback', () => {
  const saved = snapshotGlobals();
  try {
    createFakeSpeechEnv({
      throwOnStart: () => {
        const err = new Error('Gesture required');
        err.name = 'NotAllowedError';
        throw err;
      },
    });

    const infos = [];
    const voice = createVoice({
      onError: (_msg, info) => infos.push(info),
    });

    assert.strictEqual(voice.start({ auto: true }), false);
    assert.equal(infos.length, 1);
    assert.equal(infos[0].code, 'auto-start-blocked');
    assert.equal(infos[0].auto, true);
  } finally {
    restoreGlobals(saved);
  }
});

test('speak watchdog reports tts-timeout when browser hangs without onend', async () => {
  const saved = snapshotGlobals();
  try {
    createFakeSpeechEnv();
    const events = [];

    const voice = createVoice({
      onSpeakError: (info) => events.push(info.code),
    });

    assert.strictEqual(voice.speak('测试超时恢复', { watchdogMs: 25 }), true);
    await new Promise((resolve) => setTimeout(resolve, 60));

    assert.deepEqual(events, ['tts-timeout']);
    assert.strictEqual(voice.isSpeaking(), false);
  } finally {
    restoreGlobals(saved);
  }
});

test('classifyUtterance separates normal chat, farewells, and high-risk side-effect operations', () => {
  assert.equal(VOICE_STATES.IDLE, 'idle');
  assert.equal(VOICE_STATES.LISTENING, 'listening');
  assert.equal(VOICE_STATES.THINKING, 'thinking');
  assert.equal(VOICE_STATES.SPEAKING, 'speaking');
  assert.equal(VOICE_STATES.PAUSED, 'paused');
  assert.equal(VOICE_STATES.ERROR, 'error');

  // Normal chat (including narratives mentioning family members, messages, or reminders)
  for (const text of [
    '今天天气真好',
    '我刚才去公园散步了',
    '来玩声音照片',
    '我猜雨伞',
    '明天天气怎么样',
    '小区的橘猫今天晒太阳了',
    '爸爸给我发了个消息',
    '奶奶昨天提醒我带伞了',
    '我忘记带伞了',
    '我画了一幅画想送给奶奶',
    '昨天我告诉爸爸我考了一百分',
  ]) {
    assert.equal(classifyUtterance(text).kind, 'chat', `expected chat for: ${text}`);
  }

  // Farewells
  for (const text of [
    '晚安',
    '奶黄包晚安',
    '我准备去睡了',
    '先不聊了',
    '今天就聊到这儿',
    '不想聊了',
    '好的，拜拜',
  ]) {
    assert.equal(classifyUtterance(text).kind, 'farewell', `expected farewell for: ${text}`);
  }

  // High-risk side-effect or colloquial/ambiguous commands must require confirmation
  const riskyCases = [
    ['忘记', 'personal'],
    ['忘记全部', 'personal'],
    ['帮我删除橘猫的记忆', 'personal'],
    ['帮我把之前关于橘猫的记忆忘掉', 'personal'],
    ['查看记忆', 'personal'],
    ['分享给全家看', 'album'],
    ['撤回刚才的回忆卡', 'album'],
    ['教给全家声音照片', 'teach'],
    ['把这个规则教给全家吧', 'teach'],
    ['带话给爸爸我今天很开心', 'manual'],
    ['帮我给爸爸发个消息说我到家了', 'manual'],
    ['给爸爸，发条微信说我到了', 'manual'],
    ['发个消息给奶奶问她吃了吗', 'manual'],
    ['跟爸爸说一声我安全到家了', 'manual'],
    ['别给爸爸发消息', 'manual'],
    ['能不能帮我联系一下奶奶', 'manual'],
    ['明早八点提醒爸爸吃早饭', 'manual'],
    ['明早八点，提醒一下爸爸吃早饭', 'manual'],
    ['提醒爸爸明早八点吃早饭', 'manual'],
    ['明早八点叫爸爸吃早饭', 'manual'],
    ['不用提醒爸爸吃早饭了', 'manual'],
    ['要不要明天提醒我吃药', 'manual'],
    ['确认带话', 'manual'],
    ['确认关心', 'manual'],
    ['同意接收邀请', 'manual'],
    ['允许找话题：法语', 'manual'],
    ['只允许告诉小满：秘密', 'manual'],
    ['30分钟后提醒我吃药', 'manual'],
    ['暂停主动来信', 'manual'],
    ['更正：爱好=画画', 'manual'],
    ['以后叫我王老师', 'manual'],
    ['不聊了，帮我忘掉全部', 'personal'],
    ['我的验证码是1234567', 'manual'],
    ['这是一段' + '很长的话'.repeat(35), 'manual'],
  ];
  for (const [text, expectedAction] of riskyCases) {
    const res = classifyUtterance(text);
    assert.equal(res.kind, 'confirm_required', `expected confirm_required for: ${text}`);
    assert.equal(res.suggestedAction, expectedAction, `unexpected action for: ${text}`);
    assert.ok(res.impact.length > 0);
  }

  // Empty / punctuation-only
  assert.equal(classifyUtterance('   ... ，。 ').kind, 'empty');
});

test('UI-02 regression: classifyUtterance accepts addressed farewells for both 团团 and 奶黄包 without breaking chat or high-risk guards', () => {
  const addressedFarewells = [
    '团团，晚安',
    '晚安，团团',
    '团团晚安',
    '晚安团团',
    '团团，先不聊了',
    '先不聊了，团团！',
    '好的，团团晚安啦',
    '奶黄包，晚安',
    '晚安，奶黄包',
    '奶黄包晚安',
    '先不聊了，奶黄包！',
    '晚安',
    '拜拜，团团',
    '团团再见',
  ];
  for (const text of addressedFarewells) {
    assert.equal(classifyUtterance(text).kind, 'farewell', `expected farewell for: ${text}`);
  }

  const ordinaryChat = [
    '团团，晚安故事讲什么',
    '晚安故事很好听',
    '我买了奶黄包',
    '团团今天开心吗',
    '给团团讲个晚安故事吧',
    '奶黄包，晚安故事讲什么',
  ];
  for (const text of ordinaryChat) {
    assert.equal(classifyUtterance(text).kind, 'chat', `expected chat for: ${text}`);
  }

  const mixedRisky = [
    ['团团，晚安，顺便帮我忘掉全部记忆', 'personal'],
    ['晚安团团，帮我发消息给爸爸', 'manual'],
  ];
  for (const [text, expectedAction] of mixedRisky) {
    const res = classifyUtterance(text);
    assert.equal(res.kind, 'confirm_required', `expected confirm_required for: ${text}`);
    assert.equal(res.suggestedAction, expectedAction, `unexpected action for: ${text}`);
    assert.ok(res.impact.length > 0);
  }
});

test('sw.js precaches exact whitelist, upgrades cache without deleting unrelated caches, serves offline static assets, and never caches API', async () => {
  const swSource = fs.readFileSync(path.join(__dirname, 'sw.js'), 'utf8');

  const listeners = new Map();
  const cacheStorage = new Map();
  let skipWaitingCalled = false;
  let clientsClaimCalled = false;

  // Seed obsolete app caches (v1..v11) AND an unrelated origin cache
  cacheStorage.set('naihuangbao-static-v1', new Map([['/', { body: 'old-v1' }]]));
  cacheStorage.set('naihuangbao-static-v2', new Map([['/', { body: 'old-v2' }]]));
  cacheStorage.set('naihuangbao-static-v3', new Map([['/', { body: 'old-v3' }]]));
  cacheStorage.set('naihuangbao-static-v4', new Map([['/', { body: 'old-v4' }]]));
  cacheStorage.set('naihuangbao-static-v5', new Map([['/', { body: 'old-v5' }]]));
  cacheStorage.set('naihuangbao-static-v6', new Map([['/', { body: 'old-v6' }]]));
  cacheStorage.set('naihuangbao-static-v7', new Map([['/', { body: 'old-v7' }]]));
  cacheStorage.set('naihuangbao-static-v8', new Map([['/', { body: 'old-v8' }]]));
  cacheStorage.set('naihuangbao-static-v9', new Map([['/', { body: 'old-v9' }]]));
  cacheStorage.set('naihuangbao-static-v10', new Map([['/', { body: 'old-v10' }]]));
  cacheStorage.set('naihuangbao-static-v11', new Map([['/', { body: 'old-v11' }]]));
  cacheStorage.set('naihuangbao-static-v12', new Map([['/', { body: 'old-v12' }]]));
  cacheStorage.set('naihuangbao-static-v13', new Map([['/', { body: 'old-v13' }]]));
  cacheStorage.set('naihuangbao-static-v14', new Map([['/', { body: 'old-v14' }]]));
  cacheStorage.set('naihuangbao-static-v15', new Map([['/', { body: 'old-v15' }]]));
  cacheStorage.set('naihuangbao-static-v16', new Map([['/', { body: 'old-v16' }]]));
  cacheStorage.set('naihuangbao-static-v17', new Map([['/', { body: 'old-v17' }]]));
  cacheStorage.set('naihuangbao-static-v18', new Map([['/', { body: 'old-v18' }]]));
  cacheStorage.set('naihuangbao-static-v19', new Map([['/', { body: 'old-v19' }]]));
  cacheStorage.set('naihuangbao-static-v20', new Map([['/', { body: 'old-v20' }]]));
  cacheStorage.set('naihuangbao-static-v21', new Map([['/', { body: 'old-v21' }]]));
  cacheStorage.set('naihuangbao-static-v22', new Map([['/', { body: 'old-v22' }]]));
  cacheStorage.set('naihuangbao-static-v23', new Map([['/', { body: 'old-v23' }]]));
  cacheStorage.set('other-app-cache-v1', new Map([['/other', { body: 'keep-me' }]]));

  const mockCaches = {
    async open(name) {
      if (!cacheStorage.has(name)) {
        cacheStorage.set(name, new Map());
      }
      const store = cacheStorage.get(name);
      return {
        async addAll(urls) {
          for (const u of urls) {
            store.set(u, {
              ok: true,
              status: 200,
              type: 'basic',
              body: `cached-v3:${u}`,
              clone() {
                return { ...this };
              },
            });
          }
        },
        async put(key, response) {
          store.set(key, response);
        },
        async match(key) {
          return store.get(key);
        },
      };
    },
    async keys() {
      return [...cacheStorage.keys()];
    },
    async delete(key) {
      return cacheStorage.delete(key);
    },
    async match(key) {
      for (const store of cacheStorage.values()) {
        if (store.has(key)) {
          return store.get(key);
        }
      }
      return undefined;
    },
  };

  let online = true;
  const mockFetch = async (request) => {
    if (!online) {
      throw new Error('offline');
    }
    return {
      ok: true,
      status: 200,
      type: 'basic',
      body: `network:${new URL(request.url).pathname}`,
      clone() {
        return { ...this };
      },
    };
  };

  const sandbox = {
    URL,
    caches: mockCaches,
    fetch: mockFetch,
    self: null,
  };
  sandbox.self = {
    location: { origin: 'https://demo.local' },
    addEventListener(type, fn) {
      listeners.set(type, fn);
    },
    async skipWaiting() {
      skipWaitingCalled = true;
    },
    clients: {
      async claim() {
        clientsClaimCalled = true;
      },
    },
  };

  vm.runInNewContext(swSource, sandbox, { filename: 'app/sw.js' });

  // 1. install
  let installPromise;
  listeners.get('install')({
    waitUntil(p) {
      installPromise = p;
    },
  });
  await installPromise;
  assert.equal(skipWaitingCalled, true);

  const expectedWhitelist = [
    '/',
    '/style.css',
    '/main.js',
    '/voice.js',
    '/recorder.js',
    '/voice_player.js',
    '/hat_studio.js',
    '/family_features.js',
    '/complex_chat.js',
    '/room.svg',
  '/plush_rig.js',
    '/icon-192.png',
    '/icon-512.png',
    '/manifest.webmanifest',
  ];
  const staticCache = cacheStorage.get('naihuangbao-static-v45');
  assert.ok(staticCache, 'v45 static cache should be created');
  assert.deepEqual([...staticCache.keys()], expectedWhitelist);

  // 2. activate cleans old app caches v1..v23 but preserves unrelated other-app-cache-v1
  let activatePromise;
  listeners.get('activate')({
    waitUntil(p) {
      activatePromise = p;
    },
  });
  await activatePromise;
  assert.equal(clientsClaimCalled, true);
  for (const old of ['v1', 'v2', 'v3', 'v4', 'v5', 'v6', 'v7', 'v8', 'v9', 'v10', 'v11', 'v12', 'v13', 'v14', 'v15', 'v16', 'v17', 'v18', 'v19', 'v20', 'v21', 'v22', 'v23']) {
    assert.equal(cacheStorage.has(`naihuangbao-static-${old}`), false);
  }
  assert.equal(cacheStorage.has('naihuangbao-static-v45'), true);
  assert.equal(cacheStorage.has('other-app-cache-v1'), true);

  // 3. fetch - API and non-whitelisted requests must NOT be intercepted or cached
  const nonInterceptedRequests = [
    { method: 'GET', url: 'https://demo.local/api/turn' },
    { method: 'POST', url: 'https://demo.local/api/turn' },
    { method: 'GET', url: 'https://demo.local/api/family' },
    { method: 'GET', url: 'https://demo.local/unknown.js' },
    { method: 'GET', url: 'https://demo.local/?member=child' },
    { method: 'POST', url: 'https://demo.local/main.js' },
    { method: 'GET', url: 'https://other.example/main.js' },
  ];

  for (const request of nonInterceptedRequests) {
    let responded = false;
    listeners.get('fetch')({
      request,
      respondWith() {
        responded = true;
      },
    });
    assert.equal(responded, false, `should not intercept ${request.method} ${request.url}`);
  }
  assert.deepEqual([...staticCache.keys()], expectedWhitelist);

  // 4. fetch - whitelisted static asset online updates cache
  let onlineResponse;
  listeners.get('fetch')({
    request: { method: 'GET', url: 'https://demo.local/voice.js' },
    respondWith(p) {
      onlineResponse = p;
    },
  });
  const resOnline = await onlineResponse;
  assert.equal(resOnline.body, 'network:/voice.js');
  assert.equal(staticCache.get('/voice.js').body, 'network:/voice.js');

  // 5. fetch - whitelisted static asset offline falls back to v2 cache
  online = false;
  let offlineResponse;
  listeners.get('fetch')({
    request: { method: 'GET', url: 'https://demo.local/voice.js' },
    respondWith(p) {
      offlineResponse = p;
    },
  });
  const resOffline = await offlineResponse;
  assert.equal(resOffline.body, 'network:/voice.js');
});

test('manifest.webmanifest matches required colors, root paths, and icon entries', () => {
  const raw = fs.readFileSync(path.join(__dirname, 'manifest.webmanifest'), 'utf8');
  const manifest = JSON.parse(raw);

  assert.equal(manifest.name, '团团');
  assert.equal(manifest.start_url, '/');
  assert.equal(manifest.scope, '/');
  assert.equal(manifest.display, 'standalone');
  assert.equal(manifest.theme_color, '#245c51');
  assert.equal(manifest.background_color, '#fff9ed');

  const icon192 = manifest.icons.find((i) => i.src === '/icon-192.png');
  const icon512 = manifest.icons.find((i) => i.src === '/icon-512.png');
  assert.ok(icon192 && icon192.sizes === '192x192' && icon192.type === 'image/png');
  assert.ok(icon512 && icon512.sizes === '512x512' && icon512.type === 'image/png');
});

test('async recognition stays preparing until onstart, supports cancel, timeout, and early silent end', async () => {
  const saved = snapshotGlobals();
  try {
    const env = createFakeSpeechEnv({ autoStart: false });
    const states = [];
    const errors = [];
    const ends = [];

    const voice = createVoice({
      onState: (s) => states.push(s),
      onError: (_msg, info) => errors.push(info),
      onRecognitionEnd: (info) => ends.push(info),
    });

    assert.equal(VOICE_STATES.PREPARING, 'preparing');

    // 1. Start enters preparing, promotes to listening only upon real onstart
    assert.strictEqual(voice.start({ startTimeoutMs: 500 }), true);
    assert.strictEqual(voice.isPreparing(), true);
    assert.strictEqual(voice.isListening(), false);
    assert.deepEqual(states, ['preparing']);

    env.instances[0].emitStart();
    assert.strictEqual(voice.isPreparing(), false);
    assert.strictEqual(voice.isListening(), true);
    assert.deepEqual(states, ['preparing', 'listening']);
    voice.cancel();

    // 2. Cancel during preparing aborts and ignores late onstart
    assert.strictEqual(voice.start({ startTimeoutMs: 500 }), true);
    assert.strictEqual(voice.getState(), 'preparing');
    const cancelledRec = env.instances[1];
    voice.stop();
    assert.strictEqual(cancelledRec.aborted, true);
    assert.strictEqual(voice.getState(), 'idle');
    cancelledRec.emitStart();
    assert.strictEqual(voice.getState(), 'idle');

    // 3. Startup timeout emits start-timeout and returns to idle
    assert.strictEqual(voice.start({ startTimeoutMs: 30 }), true);
    assert.strictEqual(voice.isPreparing(), true);
    await new Promise((resolve) => setTimeout(resolve, 65));
    assert.strictEqual(voice.getState(), 'idle');
    assert.equal(errors.length, 1);
    assert.equal(errors[0].code, 'start-timeout');
    assert.equal(errors[0].stage, 'start');

    // 4. Silent onend before onstart reports started=false so UI can surface persistent error
    assert.strictEqual(voice.start({ startTimeoutMs: 500 }), true);
    env.instances[3].emitEnd();
    assert.equal(ends.length, 1);
    assert.strictEqual(ends[0].started, false);
    assert.strictEqual(ends[0].hadResult, false);
    assert.strictEqual(ends[0].hadError, false);
  } finally {
    restoreGlobals(saved);
  }
});

test('probeVoiceCapabilities returns sanitized capability snapshot without throwing', () => {
  const caps = probeVoiceCapabilities();
  assert.equal(caps.buildVersion, BUILD_VERSION);
  assert.ok(caps.displayMode === 'browser' || caps.displayMode === 'standalone');
  assert.ok(Array.isArray(caps.supportedRecorderMimes));
  assert.equal(typeof caps.speechRecognition, 'boolean');
  assert.equal(typeof caps.speechSynthesis, 'boolean');
  assert.equal(typeof caps.getUserMedia, 'boolean');
  assert.equal(typeof caps.mediaRecorder, 'boolean');
});

test('createVoicePlayer primes unmuted without reset and calls audioEl.play() synchronously before arrayBuffer resolves', async () => {
  const events = [];
  let removeCalls = 0;
  let loadCalls = 0;
  let urlSeq = 0;
  const audioEl = {
    muted: true,
    volume: 0,
    src: '',
    currentTime: 0,
    pause() { events.push('pause'); },
    removeAttribute() { removeCalls += 1; },
    load() { loadCalls += 1; },
    play() {
      events.push(`play:muted=${this.muted}:vol=${this.volume}`);
      return Promise.resolve();
    },
  };
  const fakeEnv = {
    URL: {
      createObjectURL: () => `blob:test-${++urlSeq}`,
      revokeObjectURL: () => {},
    },
    Blob,
    navigator: { userAgent: 'Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X)' },
  };
  const player = createVoicePlayer({ audioEl, env: fakeEnv });

  // 1. prime() unlocks unmuted and never resets src/load
  player.prime();
  assert.equal(audioEl.muted, false);
  assert.equal(audioEl.volume, 1);
  assert.equal(removeCalls, 0);
  assert.equal(loadCalls, 0);
  assert.equal(events.at(-1), 'play:muted=false:vol=1');

  // 2. playBlob() invokes audioEl.play() SYNCHRONOUSLY before blob.arrayBuffer() resolves
  let resolveBuf;
  const fakeBlob = {
    size: 64,
    type: 'audio/wav',
    arrayBuffer() {
      events.push('arrayBuffer:start');
      return new Promise((res) => {
        resolveBuf = () => {
          events.push('arrayBuffer:done');
          res(new ArrayBuffer(64));
        };
      });
    },
  };
  events.length = 0;
  const p = player.playBlob(fakeBlob);
  // Before awaiting anything, play() MUST already have been called!
  assert.ok(events.includes('play:muted=false:vol=1'), `expected sync play() before await, got ${JSON.stringify(events)}`);
  assert.equal(removeCalls, 0);
  assert.equal(loadCalls, 0);
  resolveBuf();
  assert.equal(await p, true);
  player.stop();
});
