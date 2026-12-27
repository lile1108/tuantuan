import test from 'node:test';
import assert from 'node:assert/strict';

import {
  PCM_TARGET_SAMPLE_RATE,
  RECORDER_STATES,
  analyzePcm,
  buildWavFromPcmChunks,
  createRecorder,
  detectClientInfo,
  encodeWavPcm16,
  formatBytes,
  formatDuration,
  formatRecorderDiagText,
  getPreferredMimeCandidates,
  isLikelyValidAudioHeader,
  mapRecorderError,
  mixToMono,
  probeRecorderSupport,
  resamplePcm,
} from './recorder.js';

function makeSineFloat32(freqHz, durationSec, sampleRate, amplitude = 0.25) {
  const n = Math.round(durationSec * sampleRate);
  const out = new Float32Array(n);
  for (let i = 0; i < n; i += 1) {
    out[i] = amplitude * Math.sin((2 * Math.PI * freqHz * i) / sampleRate);
  }
  return out;
}

function makeFakeMp4Bytes(size = 256) {
  const bytes = new Uint8Array(Math.max(32, size));
  bytes[3] = 0x18;
  bytes[4] = 0x66; // f
  bytes[5] = 0x74; // t
  bytes[6] = 0x79; // y
  bytes[7] = 0x70; // p
  bytes[8] = 0x69; // i
  bytes[9] = 0x73; // s
  bytes[10] = 0x6f; // o
  bytes[11] = 0x6d; // m
  return bytes;
}

function parseWavHeader(buf) {
  const v = new DataView(buf);
  const ascii = (off, len) =>
    Array.from({ length: len }, (_, i) => String.fromCharCode(v.getUint8(off + i))).join('');
  return {
    riff: ascii(0, 4),
    riffSize: v.getUint32(4, true),
    wave: ascii(8, 4),
    fmt: ascii(12, 4),
    fmtSize: v.getUint32(16, true),
    audioFormat: v.getUint16(20, true),
    channels: v.getUint16(22, true),
    sampleRate: v.getUint32(24, true),
    byteRate: v.getUint32(28, true),
    blockAlign: v.getUint16(32, true),
    bitsPerSample: v.getUint16(34, true),
    data: ascii(36, 4),
    dataSize: v.getUint32(40, true),
  };
}

function createFakeRecorderEnv({
  isSecureContext = true,
  userAgent = '',
  platform = '',
  maxTouchPoints = 0,
  hasMediaRecorder = true,
  supportedMimes = ['audio/mp4', 'audio/webm;codecs=opus'],
  actualMimeType = 'audio/mp4',
  permissionState = 'granted',
  delayGetUserMediaMs = 0,
  getUserMediaError = null,
  audioContextThrows = false,
  initialAudioContextState = 'running',
  audioContextSampleRate = 48000,
  useWorklet = false,
  workletAddModuleFails = false,
  useScriptProcessor = false,
  pcmFrameSamples = null, // Float32Array to emit during recording
  pcmEmitCount = 3,
  chunkBytes = [new Uint8Array([1, 2, 3, 4, 5, 6, 7, 8])],
  delayFinalChunkMs = 0,
  emitEmpty = false,
  neverFireStop = false,
  throwOnConstruct = false,
  throwOnStart = false,
  throwOnStop = false,
  emitErrorMidRecording = false,
  emitErrorOnStart = false,
  requestDataCalls = [],
} = {}) {
  const streams = [];
  const recorders = [];
  const audioContexts = [];
  const workletNodes = [];
  const scriptNodes = [];
  let pendingResolveStream = null;
  let resumeCalls = 0;

  class FakeTrack {
    constructor() {
      this.readyState = 'live';
      this.enabled = true;
      this.muted = false;
      this.stopped = false;
      this.onended = null;
      this.onmute = null;
      this.onunmute = null;
    }
    stop() {
      this.stopped = true;
      this.readyState = 'ended';
    }
    triggerEnded() {
      this.readyState = 'ended';
      this.onended?.();
    }
    triggerMute(m) {
      this.muted = m;
      if (m) this.onmute?.();
      else this.onunmute?.();
    }
  }

  class FakeStream {
    constructor() {
      this.tracks = [new FakeTrack()];
      streams.push(this);
    }
    getTracks() {
      return this.tracks;
    }
    getAudioTracks() {
      return this.tracks;
    }
  }

  class FakeMediaRecorder {
    static isTypeSupported(mime) {
      return supportedMimes.includes(mime);
    }

    constructor(stream, options = {}) {
      if (throwOnConstruct) {
        const err = new Error('MediaRecorder unsupported mime');
        err.name = 'NotSupportedError';
        throw err;
      }
      this.stream = stream;
      this.requestedMimeType = options?.mimeType || '';
      this.mimeType = actualMimeType;
      this.state = 'inactive';
      this.onstart = null;
      this.ondataavailable = null;
      this.onstop = null;
      this.onerror = null;
      recorders.push(this);
    }

    start() {
      if (throwOnStart) {
        const err = new Error('Failed to start recorder');
        err.name = 'EncodingError';
        throw err;
      }
      this.state = 'recording';
      queueMicrotask(() => {
        if (this.state !== 'recording') return;
        this.onstart?.();
        if (emitErrorOnStart) {
          this.onerror?.({ error: { name: 'EncodingError' } });
        } else if (emitErrorMidRecording) {
          setTimeout(() => {
            if (this.state === 'recording') {
              this.onerror?.({ error: { name: 'EncodingError' } });
            }
          }, 15);
        }
      });
    }

    requestData() {
      requestDataCalls.push(Date.now());
    }

    stop() {
      if (this.state === 'inactive') return;
      if (throwOnStop) {
        const err = new Error('stop failed');
        err.name = 'InvalidStateError';
        throw err;
      }
      this.state = 'inactive';
      if (neverFireStop) return;
      const finish = () => {
        if (!emitEmpty) {
          for (const bytes of chunkBytes) {
            const piece = new Blob([bytes], { type: this.mimeType || '' });
            this.ondataavailable?.({ data: piece });
          }
        } else {
          this.ondataavailable?.({ data: new Blob([], { type: this.mimeType || '' }) });
        }
        this.onstop?.();
      };
      if (delayFinalChunkMs > 0) {
        setTimeout(finish, delayFinalChunkMs);
      } else {
        queueMicrotask(finish);
      }
    }
  }

  class FakeAudioWorkletNode {
    constructor(ctx, name, opts) {
      this.ctx = ctx;
      this.name = name;
      this.opts = opts;
      this.disconnected = 0;
      this.port = {
        onmessage: null,
        postMessage(msg) {
          if (msg?.type === 'flush') {
            queueMicrotask(() => {
              this.onmessage?.({ data: { type: 'flushed' } });
            });
          }
        },
      };
      workletNodes.push(this);
      if (pcmFrameSamples && pcmEmitCount > 0) {
        const sliceLen = Math.max(1, Math.floor(pcmFrameSamples.length / pcmEmitCount));
        for (let i = 0; i < pcmEmitCount; i += 1) {
          const start = i * sliceLen;
          const end = i === pcmEmitCount - 1 ? pcmFrameSamples.length : start + sliceLen;
          const chunk = pcmFrameSamples.slice(start, end);
          setTimeout(() => {
            this.port.onmessage?.({ data: { type: 'pcm', samples: chunk } });
          }, 5 + i * 5);
        }
      }
    }
    connect() {}
    disconnect() {
      this.disconnected += 1;
    }
  }

  class FakeAudioContext {
    constructor() {
      if (audioContextThrows) {
        throw new Error('AudioContext blocked');
      }
      this.state = initialAudioContextState;
      this.sampleRate = audioContextSampleRate;
      this.destination = { id: 'dest' };
      this.closed = false;
      this.disconnected = 0;
      this.onstatechange = null;
      if (useWorklet) {
        this.audioWorklet = {
          async addModule() {
            if (workletAddModuleFails) {
              throw new Error('worklet load failed');
            }
          },
        };
      }
      audioContexts.push(this);
    }
    async resume() {
      resumeCalls += 1;
      this.state = 'running';
      this.onstatechange?.();
    }
    createMediaStreamSource() {
      const ctx = this;
      return {
        connect() {},
        disconnect() {
          ctx.disconnected += 1;
        },
      };
    }
    createGain() {
      return {
        gain: { value: 1 },
        connect() {},
        disconnect() {},
      };
    }
    createAnalyser() {
      const ctx = this;
      return {
        fftSize: 256,
        smoothingTimeConstant: 0.5,
        getByteTimeDomainData(arr) {
          for (let i = 0; i < arr.length; i += 1) {
            arr[i] = i % 2 === 0 ? 168 : 88;
          }
        },
        disconnect() {
          ctx.disconnected += 1;
        },
      };
    }
    async close() {
      this.closed = true;
      this.state = 'closed';
    }
  }

  if (useScriptProcessor) {
    FakeAudioContext.prototype.createScriptProcessor = function createScriptProcessor() {
      const node = {
        onaudioprocess: null,
        disconnected: 0,
        connect() {},
        disconnect() {
          this.disconnected += 1;
        },
      };
      scriptNodes.push(node);
      if (pcmFrameSamples && pcmEmitCount > 0) {
        const sliceLen = Math.max(1, Math.floor(pcmFrameSamples.length / pcmEmitCount));
        for (let i = 0; i < pcmEmitCount; i += 1) {
          const start = i * sliceLen;
          const end = i === pcmEmitCount - 1 ? pcmFrameSamples.length : start + sliceLen;
          const chunk = pcmFrameSamples.slice(start, end);
          setTimeout(() => {
            node.onaudioprocess?.({
              inputBuffer: {
                numberOfChannels: 2,
                getChannelData: () => chunk,
              },
              outputBuffer: {
                numberOfChannels: 1,
                getChannelData: () => new Float32Array(chunk.length),
              },
            });
          }, 5 + i * 5);
        }
      }
      return node;
    };
  }

  let fakeNow = 1000;
  const env = {
    isSecureContext,
    Blob,
    AudioContext: FakeAudioContext,
    ...(useWorklet ? { AudioWorkletNode: FakeAudioWorkletNode } : {}),
    ...(hasMediaRecorder ? { MediaRecorder: FakeMediaRecorder } : {}),
    performance: {
      now: () => fakeNow,
    },
    navigator: {
      userAgent,
      platform,
      maxTouchPoints,
      permissions: {
        async query() {
          return { state: permissionState };
        },
      },
      mediaDevices: {
        async getUserMedia() {
          if (getUserMediaError) {
            throw getUserMediaError;
          }
          if (delayGetUserMediaMs === 'manual') {
            return new Promise((resolve) => {
              pendingResolveStream = () => resolve(new FakeStream());
            });
          }
          if (delayGetUserMediaMs > 0) {
            await new Promise((r) => setTimeout(r, delayGetUserMediaMs));
          }
          return new FakeStream();
        },
      },
    },
  };

  return {
    env,
    streams,
    recorders,
    audioContexts,
    workletNodes,
    scriptNodes,
    getResumeCalls: () => resumeCalls,
    advanceNow(ms) {
      fakeNow += ms;
    },
    resolvePendingStream() {
      pendingResolveStream?.();
      pendingResolveStream = null;
    },
  };
}

test('probeRecorderSupport detects secure context, MIME priority, and unsupported states', () => {
  const { env } = createFakeRecorderEnv({
    supportedMimes: ['audio/webm;codecs=opus', 'audio/mp4'],
  });
  const ok = probeRecorderSupport(env);
  assert.strictEqual(ok.supported, true);
  assert.equal(ok.preferredMime, 'audio/mp4');
  assert.deepEqual(ok.supportedMimes, ['audio/mp4', 'audio/webm;codecs=opus']);

  const insecure = probeRecorderSupport({ ...env, isSecureContext: false });
  assert.strictEqual(insecure.supported, false);
  assert.equal(insecure.unavailableCode, 'insecure-context');

  const noApi = probeRecorderSupport({ isSecureContext: true, navigator: {} });
  assert.strictEqual(noApi.supported, false);
  assert.equal(noApi.unavailableCode, 'recorder-unsupported');
});

test('mapRecorderError maps browser DOMException names to distinct Chinese prompts', () => {
  assert.equal(mapRecorderError({ name: 'NotAllowedError' }).code, 'permission-denied');
  assert.equal(mapRecorderError({ name: 'NotFoundError' }).code, 'no-device');
  assert.equal(mapRecorderError({ name: 'NotReadableError' }).code, 'device-busy');
  assert.equal(mapRecorderError({ name: 'SecurityError' }).code, 'insecure-context');
  assert.equal(formatBytes(0), '0 B');
  assert.equal(formatBytes(2048), '2 KB');
  assert.equal(formatDuration(12500), '00:12');
});

test('full recording lifecycle emits real level, awaits delayed final chunk, produces clip, and releases tracks & AudioContext', async () => {
  const fake = createFakeRecorderEnv({
    supportedMimes: ['audio/webm;codecs=opus'],
    actualMimeType: 'audio/mp4', // Actual browser mimeType overrides requested
    chunkBytes: [new Uint8Array(64), new Uint8Array(96)],
    delayFinalChunkMs: 30,
  });

  const states = [];
  const levels = [];
  const clips = [];
  const errors = [];

  const rec = createRecorder({
    env: fake.env,
    limits: { minDurationMs: 300, maxDurationMs: 10000, tickIntervalMs: 40 },
    onState: (s) => states.push(s),
    onLevel: (v, info) => levels.push({ v, real: info.real }),
    onReady: (c) => clips.push(c),
    onError: (e) => errors.push(e),
  });

  const started = await rec.start();
  assert.strictEqual(started, true);
  await new Promise((r) => setTimeout(r, 95));

  assert.equal(rec.getState(), RECORDER_STATES.RECORDING);
  assert.ok(levels.some((x) => x.real === true && x.v > 0), 'Should emit real Web Audio RMS levels');

  fake.advanceNow(1400);
  assert.strictEqual(rec.stop(), true);
  assert.equal(rec.getState(), RECORDER_STATES.STOPPING);

  // Double-stop must be ignored (at most 1 clip per gesture)
  assert.strictEqual(rec.stop(), false);

  await new Promise((r) => setTimeout(r, 70));

  assert.deepEqual(errors, []);
  assert.equal(clips.length, 1);
  assert.equal(clips[0].size, 160);
  assert.equal(clips[0].durationMs, 1400);
  assert.equal(clips[0].mimeType, 'audio/mp4');
  assert.strictEqual(clips[0].maxDurationReached, false);

  // Strict resource release verification
  assert.strictEqual(fake.streams[0].tracks[0].stopped, true);
  assert.strictEqual(fake.audioContexts[0].closed, true);
  assert.ok(states.includes(RECORDER_STATES.PREPARING));
  assert.ok(states.includes(RECORDER_STATES.RECORDING));
  assert.ok(states.includes(RECORDER_STATES.READY));
});

test('Web Audio failure falls back cleanly without faking waveforms and still records audio', async () => {
  const fake = createFakeRecorderEnv({ audioContextThrows: true });
  const levels = [];
  const clips = [];

  const rec = createRecorder({
    env: fake.env,
    limits: { minDurationMs: 200 },
    onLevel: (v, info) => levels.push({ v, real: info.real }),
    onReady: (c) => clips.push(c),
  });

  await rec.start();
  await new Promise((r) => setTimeout(r, 20));
  fake.advanceNow(800);
  rec.stop();
  await new Promise((r) => setTimeout(r, 20));

  assert.equal(clips.length, 1);
  assert.ok(levels.every((x) => x.real === false && x.v === 0));
  assert.strictEqual(fake.streams[0].tracks[0].stopped, true);
});

test('quick release (< minDuration) and empty audio are rejected without producing a clip', async () => {
  const shortFake = createFakeRecorderEnv();
  const shortErrors = [];
  const shortClips = [];
  const recShort = createRecorder({
    env: shortFake.env,
    limits: { minDurationMs: 350 },
    onReady: (c) => shortClips.push(c),
    onError: (e) => shortErrors.push(e),
  });

  await recShort.start();
  await new Promise((r) => setTimeout(r, 20));
  shortFake.advanceNow(120);
  recShort.stop();
  await new Promise((r) => setTimeout(r, 20));

  assert.equal(shortClips.length, 0);
  assert.equal(shortErrors[0].code, 'too-short');
  assert.strictEqual(shortFake.streams[0].tracks[0].stopped, true);

  const emptyFake = createFakeRecorderEnv({ emitEmpty: true });
  const emptyErrors = [];
  const recEmpty = createRecorder({
    env: emptyFake.env,
    limits: { minDurationMs: 100 },
    onError: (e) => emptyErrors.push(e),
  });

  await recEmpty.start();
  await new Promise((r) => setTimeout(r, 20));
  emptyFake.advanceNow(900);
  recEmpty.stop();
  await new Promise((r) => setTimeout(r, 20));

  assert.equal(emptyErrors[0].code, 'empty-audio');
  assert.strictEqual(emptyFake.streams[0].tracks[0].stopped, true);
});

test('delayed permission: releasing during getUserMedia immediately stops late tracks; first grant requires re-hold', async () => {
  // 1. Release while getUserMedia is still pending
  const lateFake = createFakeRecorderEnv({ delayGetUserMediaMs: 'manual' });
  const cancelled = [];
  const clips = [];
  const recLate = createRecorder({
    env: lateFake.env,
    onCancel: (info) => cancelled.push(info),
    onReady: (c) => clips.push(c),
  });

  const startPromise = recLate.start();
  await new Promise((r) => setTimeout(r, 15));
  assert.equal(recLate.getState(), RECORDER_STATES.PREPARING);
  recLate.stop(); // Released while preparing -> cancels
  assert.equal(recLate.getState(), RECORDER_STATES.IDLE);

  lateFake.resolvePendingStream();
  await startPromise;
  assert.equal(lateFake.streams.length, 1);
  assert.strictEqual(lateFake.streams[0].tracks[0].stopped, true, 'Late track MUST be stopped immediately');
  assert.equal(lateFake.recorders.length, 0, 'MediaRecorder must NOT be created after release');
  assert.equal(clips.length, 0);
  assert.equal(cancelled.length, 1);

  // 2. First-time grant does NOT silently start recording
  const firstFake = createFakeRecorderEnv({ permissionState: 'prompt' });
  let firstGrants = 0;
  const recFirst = createRecorder({
    env: firstFake.env,
    onFirstGrant: () => {
      firstGrants += 1;
    },
    onReady: () => assert.fail('Must not emit clip on first-time grant'),
  });

  const okFirst = await recFirst.start({ requireReholdOnFirstGrant: true });
  assert.strictEqual(okFirst, false);
  assert.equal(firstGrants, 1);
  assert.equal(recFirst.getState(), RECORDER_STATES.IDLE);
  assert.strictEqual(firstFake.streams[0].tracks[0].stopped, true);
  assert.equal(firstFake.recorders.length, 0);

  // Second press starts normally without prompting re-hold again
  const okSecond = await recFirst.start({ requireReholdOnFirstGrant: true });
  assert.strictEqual(okSecond, true);
  recFirst.cancel();
});

test('max duration auto-stops cleanly with maxDurationReached=true, and track interruption releases cleanly', async () => {
  const maxFake = createFakeRecorderEnv();
  const clips = [];
  const recMax = createRecorder({
    env: maxFake.env,
    limits: { maxDurationMs: 45, minDurationMs: 350, tickIntervalMs: 20 },
    onReady: (c) => clips.push(c),
  });

  await recMax.start();
  await new Promise((r) => setTimeout(r, 90));
  assert.equal(clips.length, 1);
  assert.strictEqual(clips[0].maxDurationReached, true);
  assert.strictEqual(maxFake.streams[0].tracks[0].stopped, true);

  // Track ended by OS / phone call interrupts cleanly
  const intFake = createFakeRecorderEnv();
  const intErrors = [];
  const recInt = createRecorder({
    env: intFake.env,
    onError: (e) => intErrors.push(e),
  });
  await recInt.start();
  await new Promise((r) => setTimeout(r, 20));
  intFake.streams[0].tracks[0].triggerEnded();
  assert.equal(intErrors[0].code, 'system-interrupted');
  assert.strictEqual(intFake.streams[0].tracks[0].stopped, true);
});

// ================= Dual-engine & PCM WAV compatibility tests =================

test('platform-aware MIME priority: iOS Safari prefers MP4/AAC, Android/Chrome prefers WebM/Opus, requestData is never called before stop', async () => {
  const iosUa = 'Mozilla/5.0 (iPhone; CPU iPhone OS 18_1 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.1 Mobile/15E148 Safari/604.1';
  const androidUa = 'Mozilla/5.0 (Linux; Android 14; Pixel 8) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/130.0.0.0 Mobile Safari/537.36';
  const wechatIosUa = 'Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) AppleWebKit/605.1.15 Mobile/15E148 MicroMessenger/8.0.50';

  const iosClient = detectClientInfo({ navigator: { userAgent: iosUa } });
  assert.equal(iosClient.os, 'iOS');
  assert.equal(iosClient.browser, 'Safari');
  assert.equal(iosClient.isRiskyMediaRecorder, true);
  assert.equal(getPreferredMimeCandidates({ navigator: { userAgent: iosUa } })[0], 'audio/mp4;codecs=mp4a.40.2');

  const wxClient = detectClientInfo({ navigator: { userAgent: wechatIosUa } });
  assert.equal(wxClient.browser, 'WeChat');
  assert.equal(wxClient.isInAppBrowser, true);
  assert.equal(wxClient.isRiskyMediaRecorder, true);

  const andClient = detectClientInfo({ navigator: { userAgent: androidUa } });
  assert.equal(andClient.os, 'Android');
  assert.equal(andClient.browser, 'Chrome');
  assert.equal(andClient.isRiskyMediaRecorder, true);
  assert.equal(getPreferredMimeCandidates({ navigator: { userAgent: androidUa } })[0], 'audio/webm;codecs=opus');

  class MockAndRec {}
  MockAndRec.isTypeSupported = (m) => ['audio/mp4', 'audio/webm;codecs=opus'].includes(m);
  const andProbe = probeRecorderSupport({
    isSecureContext: true,
    MediaRecorder: MockAndRec,
    navigator: { userAgent: androidUa, mediaDevices: { getUserMedia: async () => null } },
  });
  assert.equal(andProbe.preferredMime, 'audio/webm;codecs=opus');

  // Verify requestData() is NEVER called before stop()
  const requestDataCalls = [];
  const fake = createFakeRecorderEnv({
    userAgent: iosUa,
    chunkBytes: [makeFakeMp4Bytes(512)],
    requestDataCalls,
  });
  const clips = [];
  const rec = createRecorder({ env: fake.env, onReady: (c) => clips.push(c) });
  await rec.start();
  await new Promise((r) => setTimeout(r, 20));
  fake.advanceNow(800);
  rec.stop();
  await new Promise((r) => setTimeout(r, 30));
  assert.equal(requestDataCalls.length, 0, 'Must NOT call requestData() synchronously before stop()');
  assert.equal(clips.length, 1);
  assert.equal(clips[0].engineUsed, 'mediarecorder');
  assert.equal(clips[0].fallbackTriggered, false);
});

test('MediaRecorder returns 0 bytes on iPhone while PCM AudioWorklet succeeds -> seamless single WAV fallback with zero re-record', async () => {
  const iosUa = 'Mozilla/5.0 (iPhone; CPU iPhone OS 18_1 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.1 Mobile/15E148 Safari/604.1';
  const pcm = makeSineFloat32(440, 0.8, 48000, 0.3);
  const fake = createFakeRecorderEnv({
    userAgent: iosUa,
    initialAudioContextState: 'interrupted',
    audioContextSampleRate: 48000,
    useWorklet: true,
    pcmFrameSamples: pcm,
    pcmEmitCount: 4,
    emitEmpty: true,
  });

  const clips = [];
  const errors = [];
  const levels = [];
  const rec = createRecorder({
    env: fake.env,
    onLevel: (v, m) => levels.push({ v, real: m.real, source: m.source }),
    onReady: (c) => clips.push(c),
    onError: (e) => errors.push(e),
  });

  assert.equal(await rec.start(), true);
  await new Promise((r) => setTimeout(r, 45));
  assert.ok(fake.getResumeCalls() >= 1, 'Must resume suspended/interrupted AudioContext');
  assert.ok(levels.some((x) => x.real && x.v > 0.1 && x.source === 'pcm'));

  fake.advanceNow(900);
  assert.equal(rec.stop('user-release'), true);
  await new Promise((r) => setTimeout(r, 60));

  assert.deepEqual(errors, []);
  assert.equal(clips.length, 1, 'Must emit exactly ONE clip');
  assert.equal(clips[0].mimeType, 'audio/wav');
  assert.equal(clips[0].engineUsed, 'pcm-worklet');
  assert.equal(clips[0].fallbackTriggered, true);
  assert.equal(clips[0].fallbackReason, 'mediarecorder-empty');
  assert.equal(clips[0].sampleRate, 16000);
  assert.equal(clips[0].sourceSampleRate, 48000);
  assert.strictEqual(fake.streams[0].tracks[0].stopped, true);
  assert.strictEqual(fake.audioContexts[0].closed, true);

  const buf = await clips[0].blob.arrayBuffer();
  const hdr = parseWavHeader(buf);
  assert.equal(hdr.riff, 'RIFF');
  assert.equal(hdr.wave, 'WAVE');
  assert.equal(hdr.audioFormat, 1);
  assert.equal(hdr.channels, 1);
  assert.equal(hdr.sampleRate, 16000);
  assert.equal(hdr.bitsPerSample, 16);
  assert.equal(hdr.dataSize, Math.round(0.8 * 16000) * 2);
  assert.equal(clips[0].diag.zeroByteChunkCount, 1);
  assert.equal(clips[0].diag.pcmSampleCount, pcm.length);
  assert.equal(clips[0].diag.trackState.readyState, 'live');
  assert.equal(clips[0].diag.audioContextSampleRate, 48000);
});

test('corrupted non-empty MediaRecorder container falls back to PCM WAV automatically', async () => {
  const iosUa = 'Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) AppleWebKit/605.1.15 Mobile/15E148';
  const pcm = makeSineFloat32(520, 0.5, 44100, 0.25);
  const fake = createFakeRecorderEnv({
    userAgent: iosUa,
    audioContextSampleRate: 44100,
    useWorklet: true,
    workletAddModuleFails: true, // forces ScriptProcessorNode fallback!
    useScriptProcessor: true,
    pcmFrameSamples: pcm,
    actualMimeType: 'audio/mp4',
    chunkBytes: [new Uint8Array([0xde, 0xad, 0xbe, 0xef, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0])],
  });

  const clips = [];
  const rec = createRecorder({ env: fake.env, onReady: (c) => clips.push(c) });
  await rec.start();
  await new Promise((r) => setTimeout(r, 40));
  fake.advanceNow(600);
  rec.stop();
  await new Promise((r) => setTimeout(r, 50));

  assert.equal(clips.length, 1);
  assert.equal(clips[0].mimeType, 'audio/wav');
  assert.equal(clips[0].engineUsed, 'pcm-scriptprocessor');
  assert.equal(clips[0].fallbackTriggered, true);
  assert.equal(clips[0].fallbackReason, 'mediarecorder-invalid');
  assert.strictEqual(fake.audioContexts[0].closed, true);
});

test('MediaRecorder absent: standalone Web Audio PCM engine records valid 16kHz WAV', async () => {
  const pcm = makeSineFloat32(330, 0.6, 48000, 0.2);
  const fake = createFakeRecorderEnv({
    hasMediaRecorder: false,
    useScriptProcessor: true,
    audioContextSampleRate: 48000,
    pcmFrameSamples: pcm,
    pcmEmitCount: 3,
  });

  const support = probeRecorderSupport(fake.env);
  assert.equal(support.supported, true);
  assert.equal(support.hasMediaRecorder, false);
  assert.equal(support.canPcmFallback, true);
  assert.equal(support.recommendedEngine, 'pcm-only');

  const clips = [];
  const errors = [];
  const rec = createRecorder({
    env: fake.env,
    onReady: (c) => clips.push(c),
    onError: (e) => errors.push(e),
  });

  assert.equal(await rec.start(), true);
  assert.equal(rec.getState(), RECORDER_STATES.RECORDING);
  await new Promise((r) => setTimeout(r, 40));
  fake.advanceNow(650);
  rec.stop();
  await new Promise((r) => setTimeout(r, 40));

  assert.deepEqual(errors, []);
  assert.equal(clips.length, 1);
  assert.equal(clips[0].engineUsed, 'pcm-scriptprocessor');
  assert.equal(clips[0].mimeType, 'audio/wav');
  assert.equal(clips[0].fallbackTriggered, false);
  assert.strictEqual(fake.streams[0].tracks[0].stopped, true);
  assert.strictEqual(fake.audioContexts[0].closed, true);
});

test('MediaRecorder constructor failure, start failure, mid-recording error, and stop hang all recover via PCM', async () => {
  const iosUa = 'Mozilla/5.0 (iPhone; CPU iPhone OS 18_1 like Mac OS X) AppleWebKit/605.1.15 Mobile/15E148 Safari/604.1';
  const cases = [
    { name: 'construct', opts: { throwOnConstruct: true }, expectedReason: 'mediarecorder-start-failed' },
    { name: 'start', opts: { throwOnStart: true }, expectedReason: 'mediarecorder-start-failed' },
    { name: 'mid-error', opts: { emitErrorMidRecording: true }, expectedReason: 'mediarecorder-error' },
    { name: 'stop-threw', opts: { throwOnStop: true }, expectedReason: 'mediarecorder-stop-threw' },
    { name: 'stop-timeout', opts: { neverFireStop: true }, expectedReason: 'mediarecorder-stop-timeout' },
  ];

  for (const tc of cases) {
    const pcm = makeSineFloat32(440, 0.5, 48000, 0.25);
    const fake = createFakeRecorderEnv({
      userAgent: iosUa,
      useWorklet: true,
      pcmFrameSamples: pcm,
      ...tc.opts,
    });
    const clips = [];
    const errors = [];
    const rec = createRecorder({
      env: fake.env,
      limits: { stopTimeoutMs: 60 },
      onReady: (c) => clips.push(c),
      onError: (e) => errors.push(e),
    });
    assert.equal(await rec.start(), true, tc.name);
    await new Promise((r) => setTimeout(r, 40));
    fake.advanceNow(700);
    rec.stop();
    await new Promise((r) => setTimeout(r, 110));

    assert.deepEqual(errors, [], `case ${tc.name} should recover`);
    assert.equal(clips.length, 1, `case ${tc.name} must emit 1 clip`);
    assert.equal(clips[0].mimeType, 'audio/wav', tc.name);
    assert.equal(clips[0].fallbackTriggered, true, tc.name);
    assert.equal(clips[0].fallbackReason, tc.expectedReason, tc.name);
    assert.strictEqual(fake.streams[0].tracks[0].stopped, true, tc.name);
    assert.strictEqual(fake.audioContexts[0].closed, true, tc.name);
  }
});

test('empty PCM samples and all-silence PCM are accurately distinguished and never uploaded', async () => {
  const iosUa = 'Mozilla/5.0 (iPhone; CPU iPhone OS 18_1 like Mac OS X) AppleWebKit/605.1.15 Mobile/15E148 Safari/604.1';

  // 1. MediaRecorder empty AND PCM received 0 samples -> pcm-empty
  const emptyFake = createFakeRecorderEnv({
    userAgent: iosUa,
    useWorklet: true,
    emitEmpty: true,
    pcmFrameSamples: null,
  });
  const emptyErrors = [];
  const recEmpty = createRecorder({
    env: emptyFake.env,
    onReady: () => assert.fail('Must not emit clip when both empty'),
    onError: (e) => emptyErrors.push(e),
  });
  await recEmpty.start();
  await new Promise((r) => setTimeout(r, 25));
  emptyFake.advanceNow(700);
  recEmpty.stop();
  await new Promise((r) => setTimeout(r, 40));
  assert.equal(emptyErrors[0].code, 'pcm-empty');
  assert.doesNotMatch(emptyErrors[0].message, /靠近麦克风/);

  // 2. MediaRecorder empty AND PCM received digital silence -> low-volume
  const silentFake = createFakeRecorderEnv({
    userAgent: iosUa,
    useWorklet: true,
    emitEmpty: true,
    pcmFrameSamples: new Float32Array(48000 * 0.5),
  });
  const silentErrors = [];
  const recSilent = createRecorder({
    env: silentFake.env,
    onReady: () => assert.fail('Must not emit clip for digital silence'),
    onError: (e) => silentErrors.push(e),
  });
  await recSilent.start();
  await new Promise((r) => setTimeout(r, 35));
  silentFake.advanceNow(700);
  recSilent.stop();
  await new Promise((r) => setTimeout(r, 50));
  assert.equal(silentErrors[0].code, 'low-volume');
  assert.match(silentErrors[0].message, /静音/);
});

test('44.1kHz and 48kHz stereo/mono resample accurately to 16kHz 16-bit mono WAV with anti-aliasing', () => {
  assert.equal(PCM_TARGET_SAMPLE_RATE, 16000);
  const stereo = mixToMono([new Float32Array([0.4, -0.4]), new Float32Array([0.2, 0.0])]);
  assert.ok(Math.abs(stereo[0] - 0.3) < 1e-6);
  assert.ok(Math.abs(stereo[1] - -0.2) < 1e-6);

  for (const srcRate of [44100, 48000]) {
    const speechTone = makeSineFloat32(1000, 0.5, srcRate, 0.4);
    const out16 = resamplePcm(speechTone, srcRate, 16000);
    assert.equal(out16.length, Math.round(0.5 * 16000));
    const stats = analyzePcm(out16);
    assert.ok(stats.peak > 0.35 && stats.peak < 0.45, `1kHz passband preserved at ${srcRate}Hz: peak=${stats.peak}`);

    // Anti-aliasing check: 12kHz tone (above 8kHz Nyquist) must be heavily attenuated
    const aliasTone = makeSineFloat32(12000, 0.5, srcRate, 0.4);
    const aliasOut = resamplePcm(aliasTone, srcRate, 16000);
    const aliasStats = analyzePcm(aliasOut);
    assert.ok(aliasStats.rms < 0.08, `12kHz alias attenuated at ${srcRate}Hz: rms=${aliasStats.rms}`);

    const wavBuf = encodeWavPcm16(out16, 16000);
    const hdr = parseWavHeader(wavBuf);
    assert.equal(hdr.riff, 'RIFF');
    assert.equal(hdr.wave, 'WAVE');
    assert.equal(hdr.channels, 1);
    assert.equal(hdr.sampleRate, 16000);
    assert.equal(hdr.byteRate, 32000);
    assert.equal(hdr.bitsPerSample, 16);
    assert.equal(hdr.dataSize, out16.length * 2);
    assert.equal(hdr.riffSize, 36 + hdr.dataSize);
    assert.equal(isLikelyValidAudioHeader(new Uint8Array(wavBuf.slice(0, 64)), 'audio/wav'), true);
  }

  const built = buildWavFromPcmChunks([makeSineFloat32(440, 0.4, 44100, 0.2)], 44100, 16000, Blob);
  assert.equal(built.blob.type, 'audio/wav');
  assert.equal(built.sampleRate, 16000);
  assert.equal(built.sourceSampleRate, 44100);
});

test('consecutive recordings stay isolated, and formatRecorderDiagText never leaks private content', async () => {
  const iosUa = 'Mozilla/5.0 (iPhone; CPU iPhone OS 18_1 like Mac OS X) AppleWebKit/605.1.15 Mobile/15E148 Safari/604.1';
  const pcm = makeSineFloat32(440, 0.45, 48000, 0.25);
  const fake = createFakeRecorderEnv({
    userAgent: iosUa,
    useWorklet: true,
    pcmFrameSamples: pcm,
    emitEmpty: true,
  });
  const clips = [];
  const rec = createRecorder({ env: fake.env, onReady: (c) => clips.push(c) });

  for (let i = 0; i < 3; i += 1) {
    assert.equal(await rec.start(), true);
    await new Promise((r) => setTimeout(r, 35));
    fake.advanceNow(600);
    rec.stop();
    await new Promise((r) => setTimeout(r, 45));
  }
  assert.equal(clips.length, 3);
  assert.ok(fake.streams.every((s) => s.tracks.every((t) => t.stopped)));
  assert.ok(fake.audioContexts.every((c) => c.closed));

  const diagText = formatRecorderDiagText({
    buildVersion: 'test-build',
    capabilities: {
      displayMode: 'browser',
      secureContext: true,
      getUserMedia: true,
      mediaRecorder: true,
      audioWorklet: true,
      scriptProcessor: true,
      supportedRecorderMimes: ['audio/mp4'],
      client: { os: 'iOS', browser: 'Safari' },
    },
    ...rec.getLastDiag(),
    lastRecordedMime: 'audio/wav',
    lastRecordedDurationMs: 600,
    lastRecordedBytes: clips[2].size,
    uploadStatus: 'ok',
    events: [{ atOffsetMs: 120, stage: 'transcribe', code: 'ok', ms: 80 }],
  });
  assert.match(diagText, /iOS \/ Safari/);
  assert.match(diagText, /触发备用引擎: 是/);
  assert.match(diagText, /AudioContext: state=/);
  assert.match(diagText, /音轨状态: count=1, readyState=live/);
  assert.match(diagText, /上传\/识别状态: ok/);
  assert.doesNotMatch(diagText, /Bearer|password|token|secret/i);
});
