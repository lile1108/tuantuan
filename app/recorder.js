/**
 * Dual-engine real-microphone recording engine:
 *   Engine A: Native MediaRecorder (platform-aware MIME priority, safe stop without requestData race)
 *   Engine B: Web Audio API PCM capture (AudioWorklet preferred, ScriptProcessorNode fallback)
 *             resampled with windowed anti-aliasing low-pass filter to 16 kHz mono 16-bit PCM WAV.
 *
 * On iOS/Safari/WebKit/in-app WebViews and risky MediaRecorder environments, both engines run
 * on the SAME authorized MediaStream simultaneously. If MediaRecorder emits 0 bytes, an invalid
 * container, fails to construct/start, errors out, or times out while PCM captured real audio,
 * the WAV fallback is emitted automatically with a single onReady() call (zero re-recording,
 * zero duplicate upload).
 *
 * Also executes safely inside AudioWorkletGlobalScope to register 'tuantuan-pcm-processor'
 * from the existing same-origin '/recorder.js' allowlisted asset (zero new file, CSP 'self' safe).
 *
 * Zero persistent storage of ordinary chat audio, strict resource release on all exit paths.
 */

export const RECORDER_STATES = Object.freeze({
  IDLE: 'idle',
  PREPARING: 'preparing',
  RECORDING: 'recording',
  STOPPING: 'stopping',
  READY: 'ready',
  ERROR: 'error',
});

export const RECORDER_LIMITS = Object.freeze({
  maxDurationMs: 30000,
  minDurationMs: 350,
  maxBytes: 5 * 1024 * 1024,
});

export const PCM_TARGET_SAMPLE_RATE = 16000;

export const PREFERRED_MIME_CANDIDATES = Object.freeze([
  'audio/mp4;codecs=mp4a.40.2',
  'audio/mp4',
  'audio/webm;codecs=opus',
  'audio/webm',
  'audio/ogg;codecs=opus',
  'audio/wav',
]);

export const ANDROID_MIME_CANDIDATES = Object.freeze([
  'audio/webm;codecs=opus',
  'audio/webm',
  'audio/ogg;codecs=opus',
  'audio/mp4;codecs=mp4a.40.2',
  'audio/mp4',
  'audio/wav',
]);

const WORKLET_PROCESSOR_NAME = 'tuantuan-pcm-processor';
const DEFAULT_WORKLET_URL = '/recorder.js';

// Execute only when loaded via audioContext.audioWorklet.addModule('/recorder.js').
if (
  typeof AudioWorkletProcessor === 'function' &&
  typeof registerProcessor === 'function'
) {
  try {
    class TuantuanPcmProcessor extends AudioWorkletProcessor {
      constructor() {
        super();
        this._stopped = false;
        this.port.onmessage = (event) => {
          const type = event?.data?.type;
          if (type === 'flush') {
            this.port.postMessage({ type: 'flushed' });
          } else if (type === 'stop') {
            this._stopped = true;
          }
        };
      }

      process(inputs) {
        if (this._stopped) {
          return false;
        }
        const input = inputs && inputs[0];
        if (!input || !input.length || !input[0] || !input[0].length) {
          return true;
        }
        const chCount = input.length;
        const frameLen = input[0].length;
        let mono;
        if (chCount === 1) {
          mono = new Float32Array(input[0]);
        } else {
          mono = new Float32Array(frameLen);
          for (let i = 0; i < frameLen; i += 1) {
            let sum = 0;
            for (let c = 0; c < chCount; c += 1) {
              sum += input[c]?.[i] || 0;
            }
            mono[i] = sum / chCount;
          }
        }
        this.port.postMessage({ type: 'pcm', samples: mono }, [mono.buffer]);
        return true;
      }
    }
    registerProcessor(WORKLET_PROCESSOR_NAME, TuantuanPcmProcessor);
  } catch {
    // Ignore duplicate registration errors across shared scopes.
  }
}

export function detectClientInfo(env = globalThis) {
  const nav = env?.navigator || {};
  const ua = typeof nav.userAgent === 'string' ? nav.userAgent : '';
  const platform = typeof nav.platform === 'string' ? nav.platform : '';
  const touchPoints = Number(nav.maxTouchPoints || 0);

  const isIPad =
    /iPad/i.test(ua) || (platform === 'MacIntel' && touchPoints > 1);
  const isIPhone = /iPhone|iPod/i.test(ua);
  const isIos = isIPhone || isIPad;
  const isAndroid = /Android/i.test(ua);
  const isMobile = isIos || isAndroid || /Mobile|Tablet/i.test(ua);

  let os = 'Unknown';
  if (isIPhone) os = 'iOS';
  else if (isIPad) os = 'iPadOS';
  else if (isAndroid) os = 'Android';
  else if (/Windows/i.test(ua)) os = 'Windows';
  else if (/Macintosh|Mac OS X/i.test(ua)) os = 'macOS';
  else if (/Linux/i.test(ua)) os = 'Linux';

  const isWeChat = /MicroMessenger/i.test(ua);
  const isQQ = /\bQQ\/|MQQBrowser/i.test(ua);
  const isDouyin = /aweme|BytedanceWebview|ByteLocale|TTWebView/i.test(ua);
  const isFeishu = /Lark|Feishu/i.test(ua);
  const isDingTalk = /DingTalk/i.test(ua);
  const isAlipay = /AlipayClient/i.test(ua);
  const isUC = /UCBrowser/i.test(ua);
  const isQuark = /Quark/i.test(ua);
  const isAndroidWebView = isAndroid && /; wv\)|\bVersion\/\d+\.\d+.*Chrome/i.test(ua);
  const isEdge = /Edg(?:A|iOS)?\//i.test(ua);
  const isFirefox = /Firefox\/|FxiOS\//i.test(ua);
  const isChrome = /Chrome\/|CriOS\//i.test(ua) && !isEdge && !isUC && !isQuark && !isQQ;
  const isWebKit = /AppleWebKit/i.test(ua) && (!/Chrome\//i.test(ua) || isIos);
  const isSafari = /Safari/i.test(ua) && isWebKit && !isChrome && !isEdge && !isFirefox && !isWeChat && !isQQ && !isDouyin && !isFeishu && !isDingTalk && !isAlipay && !isUC && !isQuark;
  const isIosWebView = isIos && isWebKit && !/Safari/i.test(ua);
  const isInAppBrowser =
    isWeChat || isQQ || isDouyin || isFeishu || isDingTalk || isAlipay || isUC || isQuark || isAndroidWebView || isIosWebView;

  let browser = 'Unknown';
  if (isWeChat) browser = 'WeChat';
  else if (isDouyin) browser = 'Douyin';
  else if (isFeishu) browser = 'Feishu';
  else if (isDingTalk) browser = 'DingTalk';
  else if (isAlipay) browser = 'Alipay';
  else if (isQQ) browser = 'QQ';
  else if (isQuark) browser = 'Quark';
  else if (isUC) browser = 'UC';
  else if (isEdge) browser = 'Edge';
  else if (isFirefox) browser = 'Firefox';
  else if (isChrome) browser = 'Chrome';
  else if (isSafari) browser = 'Safari';
  else if (isAndroidWebView || isIosWebView) browser = 'WebView';

  const isRiskyMediaRecorder = Boolean(
    isIos || isSafari || isWebKit || isInAppBrowser || isAndroid || isMobile,
  );

  return {
    os,
    browser,
    isIos,
    isSafari,
    isWebKit,
    isAndroid,
    isMobile,
    isInAppBrowser,
    isRiskyMediaRecorder,
  };
}

export function getPreferredMimeCandidates(env = globalThis) {
  const client = detectClientInfo(env);
  if (client.isAndroid || client.browser === 'Chrome' || client.browser === 'Edge' || client.browser === 'Firefox') {
    return ANDROID_MIME_CANDIDATES;
  }
  return PREFERRED_MIME_CANDIDATES;
}

function getAudioContextCtor(env = globalThis) {
  return env?.AudioContext || env?.webkitAudioContext || null;
}

function hasAudioWorkletSupport(env = globalThis, AudioContextCtor = getAudioContextCtor(env)) {
  if (!AudioContextCtor) return false;
  if (typeof env?.AudioWorkletNode === 'function') return true;
  try {
    return Boolean(
      AudioContextCtor.prototype && 'audioWorklet' in AudioContextCtor.prototype,
    );
  } catch {
    return false;
  }
}

function hasScriptProcessorSupport(AudioContextCtor) {
  if (!AudioContextCtor) return false;
  try {
    const proto = AudioContextCtor.prototype;
    return Boolean(
      proto &&
        (typeof proto.createScriptProcessor === 'function' ||
          typeof proto.createJavaScriptNode === 'function'),
    );
  } catch {
    return false;
  }
}

export function probeRecorderSupport(env = globalThis) {
  const nav = env?.navigator || {};
  const client = detectClientInfo(env);
  const isSecureContext =
    typeof env?.isSecureContext === 'boolean' ? env.isSecureContext : null;
  const hasGetUserMedia = Boolean(
    nav.mediaDevices && typeof nav.mediaDevices.getUserMedia === 'function',
  );
  const MediaRecorderCtor =
    typeof env?.MediaRecorder === 'function' ? env.MediaRecorder : null;
  const AudioContextCtor = getAudioContextCtor(env);
  const hasAudioWorklet = hasAudioWorkletSupport(env, AudioContextCtor);
  const hasScriptProcessor = hasScriptProcessorSupport(AudioContextCtor);
  const canPcmFallback = Boolean(AudioContextCtor && (hasAudioWorklet || hasScriptProcessor));

  const candidates = getPreferredMimeCandidates(env);
  const supportedMimes = [];
  const hasIsTypeSupported = Boolean(
    MediaRecorderCtor && typeof MediaRecorderCtor.isTypeSupported === 'function',
  );
  if (hasIsTypeSupported) {
    for (const mime of candidates) {
      try {
        if (MediaRecorderCtor.isTypeSupported(mime)) {
          supportedMimes.push(mime);
        }
      } catch {
        // Ignore browser probe errors.
      }
    }
  }

  let recommendedEngine = 'none';
  if (isSecureContext !== false && hasGetUserMedia) {
    if (!MediaRecorderCtor && canPcmFallback) {
      recommendedEngine = 'pcm-only';
    } else if (
      MediaRecorderCtor &&
      canPcmFallback &&
      (client.isRiskyMediaRecorder || !hasIsTypeSupported || supportedMimes.length === 0)
    ) {
      recommendedEngine = 'dual';
    } else if (MediaRecorderCtor) {
      recommendedEngine = 'mediarecorder';
    }
  }

  let unavailableCode = '';
  let unavailableMessage = '';
  if (isSecureContext === false) {
    unavailableCode = 'insecure-context';
    unavailableMessage = '当前不是 HTTPS 安全连接，浏览器禁止访问麦克风，请用 HTTPS 打开或直接打字。';
  } else if (!hasGetUserMedia) {
    unavailableCode = 'recorder-unsupported';
    unavailableMessage = '当前浏览器无法调用麦克风（缺少 getUserMedia），请换用 Safari/Chrome 或直接打字。';
  } else if (!MediaRecorderCtor && !canPcmFallback) {
    unavailableCode = 'recorder-unsupported';
    unavailableMessage = '当前浏览器既不支持 MediaRecorder 也不支持 Web Audio 录音，请使用系统键盘听写或直接打字聊天。';
  }

  return {
    supported: Boolean(
      isSecureContext !== false && hasGetUserMedia && (MediaRecorderCtor || canPcmFallback),
    ),
    isSecureContext,
    hasGetUserMedia,
    hasMediaRecorder: Boolean(MediaRecorderCtor),
    hasAudioContext: Boolean(AudioContextCtor),
    hasAudioWorklet,
    hasScriptProcessor,
    canPcmFallback,
    recommendedEngine,
    client,
    supportedMimes,
    preferredMime: supportedMimes[0] || '',
    unavailableCode,
    unavailableMessage,
  };
}

export function mapRecorderError(err) {
  const name = typeof err?.name === 'string' ? err.name : '';
  if (name === 'NotAllowedError' || name === 'PermissionDeniedError') {
    return {
      code: 'permission-denied',
      stage: 'permission',
      message: '没有麦克风权限，请在浏览器或系统设置中允许麦克风访问，或直接打字聊天。',
    };
  }
  if (name === 'NotFoundError' || name === 'DevicesNotFoundError') {
    return {
      code: 'no-device',
      stage: 'device',
      message: '未检测到可用的麦克风设备，请检查设备连接或直接打字聊天。',
    };
  }
  if (
    name === 'NotReadableError' ||
    name === 'TrackStartError' ||
    name === 'AbortError'
  ) {
    return {
      code: 'device-busy',
      stage: 'device',
      message: '麦克风正被其他应用占用或被系统打断，请稍后重试或改用打字。',
    };
  }
  if (name === 'SecurityError') {
    return {
      code: 'insecure-context',
      stage: 'capability',
      message: '当前页面安全环境不允许开启麦克风，请通过 HTTPS 打开或直接打字。',
    };
  }
  if (name === 'EncodingError' || name === 'InvalidStateError') {
    return {
      code: 'encoding-failed',
      stage: 'encode',
      message: '浏览器音频编码失败，请重试、复制诊断信息或改用打字。',
    };
  }
  if (name === 'NotSupportedError' || name === 'TypeError') {
    return {
      code: 'format-unsupported',
      stage: 'start',
      message: '当前设备不支持该录音格式，请重试或直接使用键盘听写/打字。',
    };
  }
  return {
    code: 'recorder-failed',
    stage: 'recording',
    message: '录音未能正常启动，请重试或改用打字输入。',
  };
}

export function formatBytes(bytes) {
  if (!Number.isFinite(bytes) || bytes <= 0) return '0 B';
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${Math.max(1, Math.round(bytes / 1024))} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(2)} MB`;
}

export function formatDuration(ms) {
  const secs = Math.max(0, Math.floor((ms || 0) / 1000));
  const mm = String(Math.floor(secs / 60)).padStart(2, '0');
  const ss = String(secs % 60).padStart(2, '0');
  return `${mm}:${ss}`;
}

export function isLikelyValidAudioHeader(bytes, mime = '') {
  if (!bytes || bytes.length < 4) return false;
  const baseMime = String(mime || '').split(';', 1)[0].trim().toLowerCase();
  const ascii = (start, len) => {
    let out = '';
    for (let i = start; i < start + len && i < bytes.length; i += 1) {
      out += String.fromCharCode(bytes[i]);
    }
    return out;
  };
  const isWav = bytes.length >= 44 && ascii(0, 4) === 'RIFF' && ascii(8, 4) === 'WAVE';
  const isMp4 = bytes.length >= 16 && ascii(4, 4) === 'ftyp';
  const isWebm =
    bytes.length >= 16 &&
    bytes[0] === 0x1a &&
    bytes[1] === 0x45 &&
    bytes[2] === 0xdf &&
    bytes[3] === 0xa3;
  const isOgg = bytes.length >= 16 && ascii(0, 4) === 'OggS';
  const isMpeg =
    bytes.length >= 16 &&
    (ascii(0, 3) === 'ID3' || (bytes[0] === 0xff && (bytes[1] & 0xe0) === 0xe0));

  if (baseMime === 'audio/wav' || baseMime === 'audio/x-wav') return isWav;
  if (baseMime === 'audio/mp4' || baseMime === 'audio/m4a' || baseMime === 'audio/x-m4a') return isMp4;
  if (baseMime === 'audio/webm') return isWebm || isOgg;
  if (baseMime === 'audio/ogg') return isOgg || isWebm;
  if (baseMime === 'audio/mpeg' || baseMime === 'audio/mp3') return isMpeg;
  return isWav || isMp4 || isWebm || isOgg || isMpeg;
}

export function mixToMono(channelBuffers) {
  if (!Array.isArray(channelBuffers) || !channelBuffers.length || !channelBuffers[0]?.length) {
    return new Float32Array(0);
  }
  const chCount = channelBuffers.length;
  const frameLen = channelBuffers[0].length;
  if (chCount === 1) {
    return new Float32Array(channelBuffers[0]);
  }
  const out = new Float32Array(frameLen);
  for (let i = 0; i < frameLen; i += 1) {
    let sum = 0;
    for (let c = 0; c < chCount; c += 1) {
      sum += channelBuffers[c]?.[i] || 0;
    }
    out[i] = sum / chCount;
  }
  return out;
}

export function concatFloat32Chunks(chunks) {
  let total = 0;
  for (const chunk of chunks) {
    if (chunk && chunk.length) total += chunk.length;
  }
  if (!total) return new Float32Array(0);
  const out = new Float32Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    if (!chunk || !chunk.length) continue;
    out.set(chunk, offset);
    offset += chunk.length;
  }
  return out;
}

export function analyzePcm(samples) {
  const n = samples?.length || 0;
  if (!n) {
    return {
      sampleCount: 0,
      peak: 0,
      rms: 0,
      nonZeroCount: 0,
      isEmpty: true,
      isSilent: true,
      isTooQuiet: true,
    };
  }
  let peak = 0;
  let sumSq = 0;
  let nonZeroCount = 0;
  for (let i = 0; i < n; i += 1) {
    const v = samples[i];
    if (!Number.isFinite(v)) continue;
    const av = Math.abs(v);
    if (av > peak) peak = av;
    if (av > 1e-6) nonZeroCount += 1;
    sumSq += v * v;
  }
  const rms = Math.sqrt(sumSq / n);
  const isSilent = nonZeroCount === 0 || peak < 0.0002;
  const isTooQuiet = isSilent || (rms < 0.0008 && peak < 0.003);
  return {
    sampleCount: n,
    peak,
    rms,
    nonZeroCount,
    isEmpty: false,
    isSilent,
    isTooQuiet,
  };
}

/**
 * High-quality anti-aliased resampling to targetRate (default 16 kHz mono).
 * Uses Hann-windowed sinc low-pass decimation when downsampling and linear interpolation when upsampling.
 */
export function resamplePcm(samples, sourceRate, targetRate = PCM_TARGET_SAMPLE_RATE) {
  const inLen = samples?.length || 0;
  const srcRate = Number(sourceRate);
  const dstRate = Number(targetRate);
  if (!inLen || !Number.isFinite(srcRate) || srcRate <= 0 || !Number.isFinite(dstRate) || dstRate <= 0) {
    return new Float32Array(0);
  }
  if (Math.abs(srcRate - dstRate) < 1) {
    return new Float32Array(samples);
  }

  const ratio = srcRate / dstRate;
  const outLen = Math.max(1, Math.round(inLen / ratio));
  const out = new Float32Array(outLen);

  if (srcRate < dstRate) {
    // Upsampling: linear interpolation
    for (let i = 0; i < outLen; i += 1) {
      const pos = i * ratio;
      const idx = Math.floor(pos);
      const frac = pos - idx;
      const s0 = samples[Math.min(idx, inLen - 1)];
      const s1 = samples[Math.min(idx + 1, inLen - 1)];
      out[i] = s0 + (s1 - s0) * frac;
    }
    return out;
  }

  // Downsampling: Hann-windowed sinc low-pass filter (cutoff at 0.9 * Nyquist of targetRate)
  const cutoff = 0.45 / ratio; // cycles per input sample
  const halfWidth = Math.max(4, Math.min(24, Math.ceil(2.5 * ratio)));
  const twoPiCutoff = 2 * Math.PI * cutoff;
  const piOverHalf = Math.PI / (halfWidth + 1);

  for (let i = 0; i < outLen; i += 1) {
    const center = i * ratio;
    const start = Math.max(0, Math.floor(center - halfWidth));
    const end = Math.min(inLen - 1, Math.ceil(center + halfWidth));
    let sum = 0;
    let weightSum = 0;
    for (let j = start; j <= end; j += 1) {
      const d = j - center;
      const ad = Math.abs(d);
      if (ad > halfWidth) continue;
      const sinc = ad < 1e-6 ? 1 : Math.sin(twoPiCutoff * d) / (twoPiCutoff * d);
      const win = 0.5 * (1 + Math.cos(piOverHalf * d));
      const w = sinc * win;
      sum += samples[j] * w;
      weightSum += w;
    }
    out[i] = weightSum > 1e-8 ? sum / weightSum : samples[Math.min(Math.round(center), inLen - 1)];
  }
  return out;
}

export function encodeWavPcm16(samples, sampleRate = PCM_TARGET_SAMPLE_RATE) {
  const rate = Math.max(8000, Math.round(Number(sampleRate) || PCM_TARGET_SAMPLE_RATE));
  const count = samples?.length || 0;
  const dataBytes = count * 2;
  const buffer = new ArrayBuffer(44 + dataBytes);
  const view = new DataView(buffer);

  const writeStr = (offset, str) => {
    for (let i = 0; i < str.length; i += 1) {
      view.setUint8(offset + i, str.charCodeAt(i));
    }
  };

  writeStr(0, 'RIFF');
  view.setUint32(4, 36 + dataBytes, true);
  writeStr(8, 'WAVE');
  writeStr(12, 'fmt ');
  view.setUint32(16, 16, true); // PCM chunk size
  view.setUint16(20, 1, true); // AudioFormat = 1 (PCM)
  view.setUint16(22, 1, true); // NumChannels = 1 (mono)
  view.setUint32(24, rate, true); // SampleRate
  view.setUint32(28, rate * 2, true); // ByteRate = SampleRate * 1 * 2
  view.setUint16(32, 2, true); // BlockAlign = 1 * 2
  view.setUint16(34, 16, true); // BitsPerSample = 16
  writeStr(36, 'data');
  view.setUint32(40, dataBytes, true);

  for (let i = 0; i < count; i += 1) {
    const raw = samples[i];
    const clamped = Number.isFinite(raw) ? Math.max(-1, Math.min(1, raw)) : 0;
    const pcm = clamped < 0 ? Math.round(clamped * 0x8000) : Math.round(clamped * 0x7fff);
    view.setInt16(44 + i * 2, Math.max(-32768, Math.min(32767, pcm)), true);
  }
  return buffer;
}

export function buildWavFromPcmChunks(
  chunks,
  sourceRate,
  targetRate = PCM_TARGET_SAMPLE_RATE,
  BlobCtor = globalThis.Blob,
) {
  const mono = concatFloat32Chunks(chunks);
  const analysis = analyzePcm(mono);
  if (analysis.isEmpty) {
    return { blob: null, analysis, outputSamples: 0, durationMs: 0, buffer: null };
  }
  const resampled = resamplePcm(mono, sourceRate, targetRate);
  const buffer = encodeWavPcm16(resampled, targetRate);
  const blob = BlobCtor ? new BlobCtor([buffer], { type: 'audio/wav' }) : null;
  const durationMs = Math.round((resampled.length * 1000) / targetRate);
  return {
    blob,
    buffer,
    analysis,
    outputSamples: resampled.length,
    sampleRate: targetRate,
    sourceSampleRate: Math.round(Number(sourceRate) || 0),
    durationMs,
  };
}

export function formatRecorderDiagText(snap = {}) {
  const caps = snap.capabilities || {};
  const client = snap.client || caps.client || {};
  const track = snap.trackState || {};
  const lines = [
    '团团语音诊断（仅环境与状态，不含音频/文字/账号/令牌）',
    `构建版本: ${snap.buildVersion || 'unknown'}`,
    `系统/浏览器: ${client.os || 'Unknown'} / ${client.browser || 'Unknown'} (${caps.displayMode || 'browser'})`,
    `安全上下文(HTTPS): ${caps.secureContext === true ? '是' : caps.secureContext === false ? '否' : '未知'}`,
    `getUserMedia: ${caps.getUserMedia ? '可用' : '不可用'} | MediaRecorder: ${caps.mediaRecorder ? '可用' : '不可用'} | AudioWorklet: ${caps.audioWorklet ? '可用' : '不可用'} | ScriptProcessor: ${caps.scriptProcessor ? '可用' : '不可用'}`,
    `支持MIME: ${(caps.supportedRecorderMimes || []).join(', ') || '无'}`,
    `规划/实采引擎: ${snap.enginePlan || 'none'} / ${snap.engineUsed || 'none'} (PCM:${snap.pcmCaptureMode || 'none'})`,
    `触发备用引擎: ${snap.fallbackTriggered ? `是 (${snap.fallbackReason || 'fallback'})` : '否'}`,
    `实际MIME: ${snap.lastRecordedMime || '无'}`,
    `音轨状态: count=${track.count ?? 0}, readyState=${track.readyState || 'none'}, enabled=${String(track.enabled ?? 'unknown')}, muted=${String(track.muted ?? 'unknown')}`,
    `AudioContext: state=${snap.audioContextState || 'none'}, sampleRate=${snap.audioContextSampleRate || 0}`,
    `数据块: total=${snap.chunkCount ?? 0}, nonEmpty=${snap.nonEmptyChunkCount ?? 0}, zeroByte=${snap.zeroByteChunkCount ?? 0}`,
    `PCM采样: samples=${snap.pcmSampleCount ?? 0}, peak=${Number(snap.pcmPeak || 0).toFixed(4)}, rms=${Number(snap.pcmRms || 0).toFixed(4)}`,
    `时长/大小: ${snap.lastRecordedDurationMs ?? 0}ms / ${snap.lastRecordedBytes ?? 0}B`,
    `上传/识别状态: ${snap.uploadStatus || 'idle'}`,
    `失败阶段/错误码: ${snap.lastFailureStage || '无'} / ${snap.lastErrorCode || '无'}`,
  ];
  if (Array.isArray(snap.events) && snap.events.length) {
    lines.push('近期事件:');
    for (const ev of snap.events.slice(-8)) {
      lines.push(`  +${ev.atOffsetMs}ms [${ev.stage}] ${ev.code}${ev.ms !== null ? ` (${ev.ms}ms)` : ''}`);
    }
  }
  return lines.join('\n');
}

function withTimeout(promise, ms, fallbackValue) {
  let timer = null;
  const timeoutPromise = new Promise((resolve) => {
    timer = setTimeout(() => resolve(fallbackValue), ms);
    timer.unref?.();
  });
  return Promise.race([
    Promise.resolve(promise).then(
      (v) => {
        if (timer !== null) clearTimeout(timer);
        return v;
      },
      () => {
        if (timer !== null) clearTimeout(timer);
        return fallbackValue;
      },
    ),
    timeoutPromise,
  ]);
}

function readTrackSnapshot(stream) {
  if (!stream || typeof stream.getTracks !== 'function') {
    return { count: 0, readyState: 'none', enabled: null, muted: null };
  }
  const tracks = typeof stream.getAudioTracks === 'function' ? stream.getAudioTracks() : stream.getTracks();
  if (!tracks || !tracks.length) {
    return { count: 0, readyState: 'none', enabled: null, muted: null };
  }
  const t = tracks[0];
  return {
    count: tracks.length,
    readyState: typeof t.readyState === 'string' ? t.readyState : 'unknown',
    enabled: typeof t.enabled === 'boolean' ? t.enabled : null,
    muted: typeof t.muted === 'boolean' ? t.muted : null,
  };
}

export function createRecorder({
  onState,
  onLevel,
  onTick,
  onReady,
  onCancel,
  onFirstGrant,
  onError,
  onDiag,
  limits = {},
  pcmShadowMode = 'auto', // 'auto' | 'always' | 'off'
  workletUrl = DEFAULT_WORKLET_URL,
  env = globalThis,
} = {}) {
  const cfg = {
    maxDurationMs: Number(limits.maxDurationMs ?? RECORDER_LIMITS.maxDurationMs),
    minDurationMs: Number(limits.minDurationMs ?? RECORDER_LIMITS.minDurationMs),
    maxBytes: Number(limits.maxBytes ?? RECORDER_LIMITS.maxBytes),
    tickIntervalMs: Number(limits.tickIntervalMs ?? 120),
    stopTimeoutMs: Number(limits.stopTimeoutMs ?? 2500),
    workletTimeoutMs: Number(limits.workletTimeoutMs ?? 500),
    pcmFlushTimeoutMs: Number(limits.pcmFlushTimeoutMs ?? 80),
    targetSampleRate: Number(limits.targetSampleRate ?? PCM_TARGET_SAMPLE_RATE),
    workletUrl: workletUrl || DEFAULT_WORKLET_URL,
    pcmShadowMode,
    blobCtor: env?.Blob || Blob,
    now: typeof env?.performance?.now === 'function' ? () => env.performance.now() : () => Date.now(),
  };

  let state = RECORDER_STATES.IDLE;
  let sessionToken = 0;
  let activeStream = null;
  let activeRecorder = null;
  let audioCtx = null;
  let sourceNode = null;
  let analyserNode = null;
  let pcmNode = null;
  let silentGainNode = null;
  let levelTimer = null;
  let tickTimer = null;
  let maxTimer = null;
  let stopTimeoutTimer = null;
  let pcmFlushResolve = null;
  let pcmFlushTimer = null;
  let recordingStartedAt = 0;
  let stoppingReason = '';
  let maxDurationHit = false;
  let hasGrantedPermission = false;
  let cachedPermState = 'unknown';

  // Per-session capture buffers & diagnostics
  let chunks = [];
  let collectedBytes = 0;
  let chunkCount = 0;
  let nonEmptyChunkCount = 0;
  let zeroByteChunkCount = 0;
  let resolvedMime = '';
  let pcmChunks = [];
  let pcmSampleCount = 0;
  let pcmMaxSamples = 0;
  let pcmPeak = 0;
  let pcmRmsLast = 0;
  let pcmCaptureMode = 'none'; // 'worklet' | 'scriptprocessor' | 'none'
  let enginePlan = 'none'; // 'mediarecorder' | 'dual' | 'pcm-only' | 'none'
  let engineUsed = 'none'; // 'mediarecorder' | 'pcm-worklet' | 'pcm-scriptprocessor' | 'none'
  let fallbackTriggered = false;
  let fallbackReason = '';
  let mediaRecorderFailed = false;
  let lastTrackState = { count: 0, readyState: 'none', enabled: null, muted: null };
  let lastAudioCtxState = 'none';
  let lastSampleRate = 0;

  let lastDiag = null;

  function buildDiag(extra = {}) {
    const client = detectClientInfo(env);
    const snap = {
      client,
      enginePlan,
      engineUsed,
      pcmCaptureMode,
      fallbackTriggered,
      fallbackReason,
      mimeType: resolvedMime,
      trackState: { ...lastTrackState },
      audioContextState: audioCtx?.state || lastAudioCtxState || 'none',
      audioContextSampleRate: Number(audioCtx?.sampleRate || lastSampleRate || 0),
      chunkCount,
      nonEmptyChunkCount,
      zeroByteChunkCount,
      pcmSampleCount,
      pcmPeak,
      pcmRms: pcmRmsLast,
      ...extra,
    };
    lastDiag = snap;
    return snap;
  }

  function emitDiag(extra = {}) {
    const snap = buildDiag(extra);
    onDiag?.(snap);
    return snap;
  }

  function emitState(next, meta = {}) {
    if (state === next && !meta.force) return;
    state = next;
    if (typeof onState === 'function') {
      const preserveDiag =
        next === RECORDER_STATES.READY || next === RECORDER_STATES.ERROR;
      const diag = meta.diag || (preserveDiag && lastDiag ? lastDiag : buildDiag());
      onState(next, { ...meta, diag });
    }
  }

  function emitError(info) {
    const diag = info.diag ? { ...info.diag } : buildDiag();
    lastDiag = diag;
    onDiag?.(diag);
    const enriched = { ...info, diag };
    emitState(RECORDER_STATES.ERROR, enriched);
    if (typeof onError === 'function') {
      onError(enriched);
    }
  }

  function stopTracks(stream) {
    if (!stream || typeof stream.getTracks !== 'function') return;
    for (const track of stream.getTracks()) {
      try {
        track.onended = null;
        track.onmute = null;
        track.onunmute = null;
        if (typeof track.stop === 'function') {
          track.stop();
        }
      } catch {
        // Ignore track stop errors.
      }
    }
  }

  function clearTimers() {
    if (levelTimer !== null) {
      clearInterval(levelTimer);
      levelTimer = null;
    }
    if (tickTimer !== null) {
      clearInterval(tickTimer);
      tickTimer = null;
    }
    if (maxTimer !== null) {
      clearTimeout(maxTimer);
      maxTimer = null;
    }
    if (stopTimeoutTimer !== null) {
      clearTimeout(stopTimeoutTimer);
      stopTimeoutTimer = null;
    }
    if (pcmFlushTimer !== null) {
      clearTimeout(pcmFlushTimer);
      pcmFlushTimer = null;
    }
  }

  function disconnectCaptureGraph({ keepContext = false } = {}) {
    if (levelTimer !== null) {
      clearInterval(levelTimer);
      levelTimer = null;
    }
    try {
      sourceNode?.disconnect?.();
    } catch {
      // Ignore disconnect errors.
    }
    try {
      analyserNode?.disconnect?.();
    } catch {
      // Ignore disconnect errors.
    }
    try {
      if (pcmNode) {
        if ('onaudioprocess' in pcmNode) {
          pcmNode.onaudioprocess = null;
        }
        pcmNode.disconnect?.();
      }
    } catch {
      // Ignore disconnect errors.
    }
    try {
      silentGainNode?.disconnect?.();
    } catch {
      // Ignore disconnect errors.
    }
    if (!keepContext) {
      if (pcmNode?.port) {
        try {
          pcmNode.port.postMessage({ type: 'stop' });
        } catch {
          // Ignore port close errors.
        }
        try {
          pcmNode.port.onmessage = null;
        } catch {
          // Ignore port errors.
        }
      }
      sourceNode = null;
      analyserNode = null;
      pcmNode = null;
      silentGainNode = null;
      if (audioCtx) {
        lastAudioCtxState = audioCtx.state || lastAudioCtxState;
        lastSampleRate = Number(audioCtx.sampleRate || lastSampleRate || 0);
        const ctx = audioCtx;
        audioCtx = null;
        try {
          ctx.onstatechange = null;
          ctx.close?.()?.catch?.(() => {});
        } catch {
          // Ignore AudioContext close errors.
        }
      }
    }
  }

  function detachRecorder(recorder) {
    if (!recorder) return;
    try {
      recorder.ondataavailable = null;
      recorder.onstart = null;
      recorder.onstop = null;
      recorder.onerror = null;
      if (recorder.state && recorder.state !== 'inactive' && typeof recorder.stop === 'function') {
        recorder.stop();
      }
    } catch {
      // Ignore recorder cleanup errors.
    }
  }

  function resetSessionBuffers() {
    chunks = [];
    collectedBytes = 0;
    chunkCount = 0;
    nonEmptyChunkCount = 0;
    zeroByteChunkCount = 0;
    resolvedMime = '';
    pcmChunks = [];
    pcmSampleCount = 0;
    pcmMaxSamples = 0;
    pcmPeak = 0;
    pcmRmsLast = 0;
    pcmCaptureMode = 'none';
    recordingStartedAt = 0;
    stoppingReason = '';
    maxDurationHit = false;
    fallbackTriggered = false;
    fallbackReason = '';
    mediaRecorderFailed = false;
    engineUsed = 'none';
    pcmFlushResolve = null;
  }

  function cleanupAllResources() {
    clearTimers();
    disconnectCaptureGraph({ keepContext: false });
    const recorder = activeRecorder;
    activeRecorder = null;
    detachRecorder(recorder);
    const stream = activeStream;
    activeStream = null;
    stopTracks(stream);
    resetSessionBuffers();
  }

  function resolvePcmFlush() {
    if (pcmFlushTimer !== null) {
      clearTimeout(pcmFlushTimer);
      pcmFlushTimer = null;
    }
    const fn = pcmFlushResolve;
    pcmFlushResolve = null;
    fn?.();
  }

  function waitForPcmFlush() {
    if (pcmCaptureMode !== 'worklet' || !pcmNode?.port) {
      return Promise.resolve();
    }
    return new Promise((resolve) => {
      pcmFlushResolve = resolve;
      try {
        pcmNode.port.postMessage({ type: 'flush' });
      } catch {
        resolvePcmFlush();
        return;
      }
      pcmFlushTimer = setTimeout(() => resolvePcmFlush(), cfg.pcmFlushTimeoutMs);
      pcmFlushTimer.unref?.();
    });
  }

  function appendPcmSamples(rawSamples, myToken) {
    if (myToken !== sessionToken || !rawSamples || !rawSamples.length) return;
    if (state !== RECORDER_STATES.RECORDING && state !== RECORDER_STATES.STOPPING) return;
    if (pcmMaxSamples > 0 && pcmSampleCount >= pcmMaxSamples) return;

    let slice = rawSamples;
    if (pcmMaxSamples > 0 && pcmSampleCount + rawSamples.length > pcmMaxSamples) {
      slice = rawSamples.subarray(0, pcmMaxSamples - pcmSampleCount);
    }
    const copy = new Float32Array(slice);
    pcmChunks.push(copy);
    pcmSampleCount += copy.length;

    let sumSq = 0;
    for (let i = 0; i < copy.length; i += 1) {
      const v = copy[i];
      const av = Math.abs(v);
      if (av > pcmPeak) pcmPeak = av;
      sumSq += v * v;
    }
    const rms = Math.sqrt(sumSq / copy.length);
    pcmRmsLast = rms;
    const scaled = Math.min(1, Math.max(0, rms * 3.8));
    if (state === RECORDER_STATES.RECORDING) {
      onLevel?.(scaled, { real: true, source: 'pcm' });
    }
  }

  function createGestureAudioContext() {
    const AudioContextCtor = getAudioContextCtor(env);
    if (!AudioContextCtor) return null;
    try {
      const ctx = new AudioContextCtor();
      audioCtx = ctx;
      lastAudioCtxState = ctx.state || 'unknown';
      lastSampleRate = Number(ctx.sampleRate || 0);
      ctx.onstatechange = () => {
        if (audioCtx === ctx) {
          lastAudioCtxState = ctx.state || 'unknown';
          lastSampleRate = Number(ctx.sampleRate || lastSampleRate || 0);
        }
      };
      if ((ctx.state === 'suspended' || ctx.state === 'interrupted') && typeof ctx.resume === 'function') {
        try {
          ctx.resume()?.catch?.(() => {});
        } catch {
          // Ignore sync resume errors.
        }
      }
      return ctx;
    } catch {
      return null;
    }
  }

  async function ensureContextRunning(ctx, timeoutMs = 500) {
    if (!ctx) return false;
    if (ctx.state === 'running') return true;
    if (typeof ctx.resume === 'function') {
      try {
        await withTimeout(ctx.resume(), timeoutMs, null);
      } catch {
        // Ignore resume errors; check ctx.state below.
      }
    }
    lastAudioCtxState = ctx.state || lastAudioCtxState;
    return ctx.state === 'running';
  }

  async function setupAudioNodes(stream, myToken, { wantPcm, workletLoadPromise }) {
    const ctx = audioCtx;
    if (!ctx || myToken !== sessionToken) {
      return { hasRealLevel: false, pcmMode: 'none' };
    }
    try {
      const src = ctx.createMediaStreamSource(stream);
      sourceNode = src;
      lastSampleRate = Number(ctx.sampleRate || 0);
      pcmMaxSamples = Math.ceil((cfg.maxDurationMs / 1000 + 2) * (lastSampleRate || 48000));

      // Attach PCM capture graph (AudioWorklet preferred, ScriptProcessorNode fallback)
      if (wantPcm) {
        let attached = false;
        if (
          workletLoadPromise &&
          typeof env?.AudioWorkletNode === 'function'
        ) {
          const loaded = await withTimeout(workletLoadPromise, cfg.workletTimeoutMs, false);
          if (myToken !== sessionToken || audioCtx !== ctx) {
            return { hasRealLevel: false, pcmMode: 'none' };
          }
          if (loaded) {
            try {
              const node = new env.AudioWorkletNode(ctx, WORKLET_PROCESSOR_NAME, {
                numberOfInputs: 1,
                numberOfOutputs: 1,
                outputChannelCount: [1],
              });
              node.port.onmessage = (event) => {
                if (myToken !== sessionToken) return;
                const msg = event?.data;
                if (msg?.type === 'flushed') {
                  resolvePcmFlush();
                  return;
                }
                if (msg?.type === 'pcm' && msg.samples) {
                  appendPcmSamples(msg.samples, myToken);
                } else if (msg instanceof Float32Array) {
                  appendPcmSamples(msg, myToken);
                }
              };
              const gain = typeof ctx.createGain === 'function' ? ctx.createGain() : null;
              if (gain && gain.gain) gain.gain.value = 0;
              src.connect(node);
              if (gain && ctx.destination) {
                node.connect(gain);
                gain.connect(ctx.destination);
                silentGainNode = gain;
              } else if (ctx.destination) {
                node.connect(ctx.destination);
              }
              pcmNode = node;
              pcmCaptureMode = 'worklet';
              attached = true;
            } catch {
              // Fall through to ScriptProcessorNode fallback.
            }
          }
        }

        if (!attached) {
          const createProc =
            typeof ctx.createScriptProcessor === 'function'
              ? ctx.createScriptProcessor.bind(ctx)
              : typeof ctx.createJavaScriptNode === 'function'
                ? ctx.createJavaScriptNode.bind(ctx)
                : null;
          if (createProc) {
            try {
              const proc = createProc(4096, 1, 1);
              proc.onaudioprocess = (event) => {
                if (myToken !== sessionToken) return;
                const inputBuf = event?.inputBuffer;
                if (!inputBuf || !inputBuf.numberOfChannels) return;
                const channels = [];
                for (let c = 0; c < inputBuf.numberOfChannels; c += 1) {
                  channels.push(inputBuf.getChannelData(c));
                }
                const mono = mixToMono(channels);
                appendPcmSamples(mono, myToken);
                // Zero output buffer defensively so nothing can leak to speakers.
                const outBuf = event?.outputBuffer;
                if (outBuf) {
                  for (let c = 0; c < outBuf.numberOfChannels; c += 1) {
                    outBuf.getChannelData(c).fill(0);
                  }
                }
              };
              const gain = typeof ctx.createGain === 'function' ? ctx.createGain() : null;
              if (gain && gain.gain) gain.gain.value = 0;
              src.connect(proc);
              if (gain && ctx.destination) {
                proc.connect(gain);
                gain.connect(ctx.destination);
                silentGainNode = gain;
              } else if (ctx.destination) {
                proc.connect(ctx.destination);
              }
              pcmNode = proc;
              pcmCaptureMode = 'scriptprocessor';
              attached = true;
            } catch {
              pcmCaptureMode = 'none';
            }
          }
        }
      }

      // Attach AnalyserNode for immediate RMS meter feedback (especially when PCM isn't active)
      if (typeof ctx.createAnalyser === 'function' && pcmCaptureMode === 'none') {
        try {
          const analyser = ctx.createAnalyser();
          analyser.fftSize = 256;
          analyser.smoothingTimeConstant = 0.45;
          src.connect(analyser);
          analyserNode = analyser;
          const sampleBuf = new Uint8Array(analyser.fftSize);
          onLevel?.(0, { real: true, source: 'analyser' });
          levelTimer = setInterval(() => {
            if (myToken !== sessionToken || !analyserNode) return;
            try {
              analyserNode.getByteTimeDomainData(sampleBuf);
              let sumSq = 0;
              for (let i = 0; i < sampleBuf.length; i += 1) {
                const norm = (sampleBuf[i] - 128) / 128;
                sumSq += norm * norm;
              }
              const rms = Math.sqrt(sumSq / sampleBuf.length);
              const scaled = Math.min(1, Math.max(0, rms * 3.4));
              onLevel?.(scaled, { real: true, source: 'analyser' });
            } catch {
              if (levelTimer !== null) {
                clearInterval(levelTimer);
                levelTimer = null;
              }
              onLevel?.(0, { real: false });
            }
          }, 75);
          levelTimer.unref?.();
          return { hasRealLevel: true, pcmMode: pcmCaptureMode };
        } catch {
          // Ignore analyser setup errors.
        }
      }

      if (pcmCaptureMode !== 'none') {
        onLevel?.(0, { real: true, source: 'pcm' });
        return { hasRealLevel: true, pcmMode: pcmCaptureMode };
      }

      onLevel?.(0, { real: false });
      return { hasRealLevel: false, pcmMode: 'none' };
    } catch {
      onLevel?.(0, { real: false });
      return { hasRealLevel: false, pcmMode: 'none' };
    }
  }

  function queryMicPermissionState() {
    try {
      const perms = env?.navigator?.permissions;
      if (!perms || typeof perms.query !== 'function') {
        return Promise.resolve('unknown');
      }
      return Promise.resolve(perms.query({ name: 'microphone' })).then(
        (status) => {
          const st = status?.state || 'unknown';
          cachedPermState = st;
          if (st === 'granted') hasGrantedPermission = true;
          return st;
        },
        () => 'unknown',
      );
    } catch {
      return Promise.resolve('unknown');
    }
  }

  function startRecordingTimers(myToken, hasRealLevel, reqStartedAt) {
    recordingStartedAt = cfg.now();
    emitState(RECORDER_STATES.RECORDING, {
      mimeType: resolvedMime || (enginePlan === 'pcm-only' ? 'audio/wav' : ''),
      engine: enginePlan,
      pcmCaptureMode,
      hasRealLevel,
      startMs: Math.max(0, Math.round(recordingStartedAt - reqStartedAt)),
    });
    onTick?.(0, cfg.maxDurationMs);
    tickTimer = setInterval(() => {
      if (myToken !== sessionToken || state !== RECORDER_STATES.RECORDING) return;
      const elapsed = Math.max(0, Math.round(cfg.now() - recordingStartedAt));
      onTick?.(elapsed, cfg.maxDurationMs);
    }, cfg.tickIntervalMs);
    tickTimer.unref?.();

    if (cfg.maxDurationMs > 0) {
      maxTimer = setTimeout(() => {
        if (myToken !== sessionToken || state !== RECORDER_STATES.RECORDING) return;
        maxDurationHit = true;
        stop('max-duration');
      }, cfg.maxDurationMs);
      maxTimer.unref?.();
    }
  }

  function emitPcmClipOrError({
    durationMs,
    reachedMax,
    pcmSnapshot,
    sourceRate,
    fallbackFrom = '',
    reasonLabel = '',
    emptyCode = 'empty-audio',
    emptyMessage = '',
    diagSnapshot = {},
  }) {
    const built = buildWavFromPcmChunks(
      pcmSnapshot,
      sourceRate || cfg.targetSampleRate,
      cfg.targetSampleRate,
      cfg.blobCtor,
    );
    const pcmMeta = {
      pcmSampleCount: built.analysis.sampleCount,
      pcmPeak: built.analysis.peak,
      pcmRms: built.analysis.rms,
    };

    if (built.analysis.isEmpty) {
      emitError({
        code: emptyCode,
        stage: 'finalize',
        durationMs,
        message:
          emptyMessage ||
          '没有录到声音（浏览器未返回有效音频数据，且未采集到备用音频采样）。可换用 Safari/Chrome 重试、复制诊断信息或改用打字。',
        diag: { ...diagSnapshot, ...pcmMeta, fallbackTriggered: Boolean(fallbackFrom), fallbackReason: reasonLabel },
      });
      return;
    }

    if (built.analysis.isSilent) {
      emitError({
        code: 'low-volume',
        stage: 'finalize',
        durationMs,
        message: '采集到的音频几乎是静音，请确认麦克风未被静音或遮挡后重试。',
        diag: { ...diagSnapshot, ...pcmMeta, fallbackTriggered: Boolean(fallbackFrom), fallbackReason: reasonLabel },
      });
      return;
    }

    if (built.analysis.isTooQuiet) {
      emitError({
        code: 'low-volume',
        stage: 'finalize',
        durationMs,
        message: '采集到的声音太轻了，请靠近麦克风一点再试一次。',
        diag: { ...diagSnapshot, ...pcmMeta, fallbackTriggered: Boolean(fallbackFrom), fallbackReason: reasonLabel },
      });
      return;
    }

    const blob = built.blob;
    if (!blob || blob.size <= 44) {
      emitError({
        code: 'encoding-failed',
        stage: 'encode',
        durationMs,
        message: '备用 WAV 音频封装失败，请重试或改用打字。',
        diag: { ...diagSnapshot, ...pcmMeta },
      });
      return;
    }

    if (blob.size > cfg.maxBytes) {
      emitError({
        code: 'too-large',
        stage: 'finalize',
        durationMs,
        size: blob.size,
        mimeType: 'audio/wav',
        message: '这段录音体积超过上限（5 MB），请简短一点再录。',
        diag: { ...diagSnapshot, ...pcmMeta },
      });
      return;
    }

    const effectiveDuration = Math.max(durationMs, built.durationMs);
    if (!reachedMax && effectiveDuration < cfg.minDurationMs) {
      emitError({
        code: 'too-short',
        stage: 'finalize',
        durationMs: effectiveDuration,
        size: blob.size,
        mimeType: 'audio/wav',
        message: '说话时间太短，请按住说完再松手。',
        diag: { ...diagSnapshot, ...pcmMeta },
      });
      return;
    }

    const usedEngine =
      diagSnapshot.pcmCaptureMode === 'worklet' ? 'pcm-worklet' : 'pcm-scriptprocessor';
    engineUsed = usedEngine;
    resolvedMime = 'audio/wav';
    fallbackTriggered = Boolean(fallbackFrom);
    fallbackReason = reasonLabel;
    pcmSampleCount = built.analysis.sampleCount;
    pcmPeak = built.analysis.peak;
    pcmRmsLast = built.analysis.rms;
    const finalDiag = {
      ...diagSnapshot,
      ...pcmMeta,
      engineUsed: usedEngine,
      mimeType: 'audio/wav',
      fallbackTriggered,
      fallbackReason,
    };
    lastDiag = finalDiag;
    onDiag?.(finalDiag);

    const clip = {
      blob,
      mimeType: 'audio/wav',
      size: blob.size,
      durationMs: effectiveDuration,
      maxDurationReached: reachedMax,
      engineUsed: usedEngine,
      fallbackTriggered: Boolean(fallbackFrom),
      fallbackReason: reasonLabel,
      sampleRate: cfg.targetSampleRate,
      sourceSampleRate: built.sourceSampleRate,
      diag: finalDiag,
    };
    emitState(RECORDER_STATES.READY, {
      mimeType: clip.mimeType,
      size: clip.size,
      durationMs: clip.durationMs,
      maxDurationReached: clip.maxDurationReached,
      engineUsed: clip.engineUsed,
      fallbackTriggered: clip.fallbackTriggered,
      fallbackReason: clip.fallbackReason,
    });
    onReady?.(clip);
  }

  async function finalizeFromMediaRecorder({
    myToken,
    durationMs,
    finalMime,
    finalChunks,
    reachedMax,
    reason,
  }) {
    if (myToken !== sessionToken) return;
    if (reason === 'cancel') {
      sessionToken += 1;
      cleanupAllResources();
      emitState(RECORDER_STATES.IDLE, { cancelled: true });
      onCancel?.({ reason: 'cancel' });
      return;
    }

    const BlobCtor = cfg.blobCtor;
    const blob = finalMime
      ? new BlobCtor(finalChunks, { type: finalMime })
      : new BlobCtor(finalChunks);

    let headerValid = true;
    if (blob && blob.size > 0 && typeof blob.arrayBuffer === 'function' && pcmCaptureMode !== 'none') {
      try {
        const slice = typeof blob.slice === 'function' ? blob.slice(0, 64) : blob;
        const head = new Uint8Array(await slice.arrayBuffer());
        headerValid = isLikelyValidAudioHeader(head, finalMime);
      } catch {
        headerValid = true;
      }
    }
    if (myToken !== sessionToken) return;

    const needPcmFallback = !blob || blob.size === 0 || !headerValid;
    if (needPcmFallback && pcmCaptureMode === 'worklet') {
      await waitForPcmFlush();
      if (myToken !== sessionToken) return;
    }

    const pcmSnapshot = pcmChunks.slice();
    const sourceRate = Number(audioCtx?.sampleRate || lastSampleRate || 0);
    const hasPcm = pcmSnapshot.length > 0 && pcmSampleCount > 0;
    const snapshotDiag = buildDiag({
      mimeType: finalMime,
      audioContextState: audioCtx?.state || lastAudioCtxState || 'none',
      audioContextSampleRate: sourceRate,
    });

    sessionToken += 1;
    cleanupAllResources();

    if (needPcmFallback) {
      const reasonCode = !blob || blob.size === 0 ? 'mediarecorder-empty' : 'mediarecorder-invalid';
      if (hasPcm) {
        emitPcmClipOrError({
          durationMs,
          reachedMax,
          pcmSnapshot,
          sourceRate,
          fallbackFrom: 'mediarecorder',
          reasonLabel: reasonCode,
          diagSnapshot: snapshotDiag,
        });
        return;
      }
      fallbackTriggered = true;
      fallbackReason = reasonCode;
      if (snapshotDiag.pcmCaptureMode !== 'none') {
        emitError({
          code: 'pcm-empty',
          stage: 'finalize',
          durationMs,
          mimeType: finalMime,
          message: '没有录到声音（浏览器录音文件为空，备用 Web Audio 也未收到麦克风采样）。可能被系统静音或浏览器屏蔽，请换用 Safari/Chrome 重试或改用打字。',
          diag: { ...snapshotDiag, fallbackTriggered: true, fallbackReason: reasonCode },
        });
        return;
      }
      emitError({
        code: !blob || blob.size === 0 ? 'empty-audio' : 'encoding-failed',
        stage: 'finalize',
        durationMs,
        mimeType: finalMime,
        message:
          !blob || blob.size === 0
            ? '没有录到声音（浏览器录音文件为空，当前环境无备用采样）。可换用 Safari/Chrome 重试、复制诊断信息或改用打字。'
            : '浏览器生成的录音文件格式异常，请重试、复制诊断信息或改用打字。',
        diag: { ...snapshotDiag, fallbackTriggered: true, fallbackReason: reasonCode },
      });
      return;
    }

    if (blob.size > cfg.maxBytes) {
      emitError({
        code: 'too-large',
        stage: 'finalize',
        durationMs,
        size: blob.size,
        mimeType: finalMime,
        message: '这段录音体积超过上限（5 MB），请简短一点再录。',
        diag: snapshotDiag,
      });
      return;
    }

    if (!reachedMax && durationMs < cfg.minDurationMs) {
      emitError({
        code: 'too-short',
        stage: 'finalize',
        durationMs,
        size: blob.size,
        mimeType: finalMime,
        message: '说话时间太短，请按住说完再松手。',
        diag: snapshotDiag,
      });
      return;
    }

    engineUsed = 'mediarecorder';
    resolvedMime = finalMime || blob.type || 'application/octet-stream';
    fallbackTriggered = false;
    fallbackReason = '';
    const finalDiag = {
      ...snapshotDiag,
      engineUsed: 'mediarecorder',
      mimeType: resolvedMime,
      fallbackTriggered: false,
      fallbackReason: '',
    };
    lastDiag = finalDiag;
    onDiag?.(finalDiag);

    const clip = {
      blob,
      mimeType: finalDiag.mimeType,
      size: blob.size,
      durationMs,
      maxDurationReached: reachedMax,
      engineUsed: 'mediarecorder',
      fallbackTriggered: false,
      fallbackReason: '',
      diag: finalDiag,
    };
    emitState(RECORDER_STATES.READY, {
      mimeType: clip.mimeType,
      size: clip.size,
      durationMs: clip.durationMs,
      maxDurationReached: clip.maxDurationReached,
      engineUsed: clip.engineUsed,
      fallbackTriggered: false,
    });
    onReady?.(clip);
  }

  async function finalizeFromPcmOnly({
    myToken,
    durationMs,
    reachedMax,
    reason,
    fallbackFrom = '',
    reasonLabel = '',
  }) {
    if (myToken !== sessionToken) return;
    if (reason === 'cancel') {
      sessionToken += 1;
      cleanupAllResources();
      emitState(RECORDER_STATES.IDLE, { cancelled: true });
      onCancel?.({ reason: 'cancel' });
      return;
    }
    if (pcmCaptureMode === 'worklet') {
      await waitForPcmFlush();
      if (myToken !== sessionToken) return;
    }
    const pcmSnapshot = pcmChunks.slice();
    const sourceRate = Number(audioCtx?.sampleRate || lastSampleRate || 0);
    const snapshotDiag = buildDiag({
      mimeType: 'audio/wav',
      audioContextState: audioCtx?.state || lastAudioCtxState || 'none',
      audioContextSampleRate: sourceRate,
    });
    sessionToken += 1;
    cleanupAllResources();
    emitPcmClipOrError({
      durationMs,
      reachedMax,
      pcmSnapshot,
      sourceRate,
      fallbackFrom,
      reasonLabel,
      emptyCode: 'pcm-empty',
      emptyMessage: '没有录到声音（未采集到任何麦克风采样，可能被系统静音或浏览器阻止）。请检查设置或改用打字。',
      diagSnapshot: snapshotDiag,
    });
  }

  function tryCreateAndStartMediaRecorder(stream, support, myToken, reqStartedAt, hasRealLevel) {
    const MediaRecorderCtor = env.MediaRecorder;
    if (typeof MediaRecorderCtor !== 'function') {
      return { ok: false, error: null };
    }
    const attempts = [...support.supportedMimes, ''];
    let lastErr = null;

    for (const mimeCandidate of attempts) {
      let rec;
      try {
        rec = mimeCandidate
          ? new MediaRecorderCtor(stream, { mimeType: mimeCandidate })
          : new MediaRecorderCtor(stream);
      } catch (err) {
        lastErr = err;
        continue;
      }

      activeRecorder = rec;
      rec.ondataavailable = (event) => {
        if (myToken !== sessionToken) return;
        chunkCount += 1;
        const piece = event?.data;
        if (piece && piece.size > 0) {
          nonEmptyChunkCount += 1;
          chunks.push(piece);
          collectedBytes += piece.size;
          if (!resolvedMime && typeof piece.type === 'string' && piece.type.trim()) {
            resolvedMime = piece.type.trim();
          }
          if (collectedBytes > cfg.maxBytes && state === RECORDER_STATES.RECORDING) {
            sessionToken += 1;
            cleanupAllResources();
            emitError({
              code: 'too-large',
              stage: 'recording',
              message: '这段录音体积超过上限（5 MB），已停止，请简短一点再录。',
            });
          }
        } else {
          zeroByteChunkCount += 1;
        }
      };

      rec.onerror = (event) => {
        if (myToken !== sessionToken) return;
        const errObj = event?.error || event;
        // If PCM backup is live, degrade seamlessly to pcm-only without interrupting the user.
        if (pcmCaptureMode !== 'none' && (state === RECORDER_STATES.RECORDING || state === RECORDER_STATES.PREPARING)) {
          mediaRecorderFailed = true;
          fallbackTriggered = true;
          fallbackReason = 'mediarecorder-error';
          if (activeRecorder === rec) {
            activeRecorder = null;
          }
          detachRecorder(rec);
          enginePlan = 'pcm-only';
          emitDiag({ fallbackTriggered: true, fallbackReason: 'mediarecorder-error' });
          if (state === RECORDER_STATES.PREPARING) {
            startRecordingTimers(myToken, hasRealLevel, reqStartedAt);
          }
          return;
        }
        if (pcmCaptureMode !== 'none' && state === RECORDER_STATES.STOPPING) {
          const durationMs = recordingStartedAt
            ? Math.max(0, Math.round(cfg.now() - recordingStartedAt))
            : 0;
          const reachedMax = maxDurationHit;
          const reason = stoppingReason || 'user-stop';
          clearTimers();
          if (activeRecorder === rec) activeRecorder = null;
          detachRecorder(rec);
          finalizeFromPcmOnly({
            myToken,
            durationMs,
            reachedMax,
            reason,
            fallbackFrom: 'mediarecorder',
            reasonLabel: 'mediarecorder-error',
          });
          return;
        }
        sessionToken += 1;
        cleanupAllResources();
        emitError(mapRecorderError(errObj));
      };

      rec.onstart = () => {
        if (myToken !== sessionToken || activeRecorder !== rec) return;
        if (typeof rec.mimeType === 'string' && rec.mimeType.trim()) {
          resolvedMime = rec.mimeType.trim();
        }
        if (state === RECORDER_STATES.PREPARING) {
          startRecordingTimers(myToken, hasRealLevel, reqStartedAt);
        }
      };

      rec.onstop = () => {
        if (myToken !== sessionToken || activeRecorder !== rec) return;
        const durationMs = recordingStartedAt
          ? Math.max(0, Math.round(cfg.now() - recordingStartedAt))
          : 0;
        const finalMime =
          (typeof rec.mimeType === 'string' && rec.mimeType.trim()) ||
          resolvedMime ||
          (chunks[0]?.type ? String(chunks[0].type).trim() : '') ||
          '';
        const finalChunks = chunks.slice();
        const reachedMax = maxDurationHit;
        const reason = stoppingReason || 'user-stop';
        clearTimers();
        finalizeFromMediaRecorder({
          myToken,
          durationMs,
          finalMime,
          finalChunks,
          reachedMax,
          reason,
        });
      };

      try {
        rec.start();
        return { ok: true, error: null };
      } catch (err) {
        lastErr = err;
        activeRecorder = null;
        detachRecorder(rec);
      }
    }
    return { ok: false, error: lastErr };
  }

  async function start({
    requireReholdOnFirstGrant = false,
    hadPriorGrant = false,
  } = {}) {
    if (hadPriorGrant) {
      hasGrantedPermission = true;
    }
    const support = probeRecorderSupport(env);
    if (!support.supported) {
      emitError({
        code: support.unavailableCode || 'recorder-unsupported',
        stage: 'capability',
        message: support.unavailableMessage,
      });
      return false;
    }

    if (
      state === RECORDER_STATES.PREPARING ||
      state === RECORDER_STATES.RECORDING ||
      state === RECORDER_STATES.STOPPING
    ) {
      return false;
    }

    if (cachedPermState === 'denied' && !hadPriorGrant) {
      emitError({
        code: 'permission-denied',
        stage: 'permission',
        message: '麦克风权限已被拒绝，请在浏览器或系统设置中重新允许，或改用打字。',
      });
      return false;
    }

    const myToken = ++sessionToken;
    resetSessionBuffers();
    lastTrackState = { count: 0, readyState: 'none', enabled: null, muted: null };
    lastAudioCtxState = 'none';
    lastSampleRate = 0;

    // Decide engine plan up front.
    const wantPcm =
      cfg.pcmShadowMode === 'always'
        ? support.canPcmFallback
        : cfg.pcmShadowMode === 'off'
          ? !support.hasMediaRecorder && support.canPcmFallback
          : support.recommendedEngine === 'dual' || support.recommendedEngine === 'pcm-only';
    enginePlan = !support.hasMediaRecorder
      ? 'pcm-only'
      : wantPcm
        ? 'dual'
        : 'mediarecorder';

    emitState(RECORDER_STATES.PREPARING, {
      mimeCandidate: support.preferredMime,
      engine: enginePlan,
    });
    const reqStartedAt = cfg.now();

    // CRITICAL for iOS Safari / WebKit:
    // Create & resume AudioContext, start worklet loading, query permissions, and invoke
    // getUserMedia() ALL synchronously inside the user gesture BEFORE the first await!
    let workletLoadPromise = null;
    const ctx = createGestureAudioContext();
    if (
      ctx &&
      wantPcm &&
      ctx.audioWorklet &&
      typeof ctx.audioWorklet.addModule === 'function'
    ) {
      try {
        workletLoadPromise = Promise.resolve(ctx.audioWorklet.addModule(cfg.workletUrl)).then(
          () => true,
          () => false,
        );
      } catch {
        workletLoadPromise = null;
      }
    }

    const permPromise = queryMicPermissionState();
    let streamPromise;
    try {
      streamPromise = env.navigator.mediaDevices.getUserMedia({
        audio: {
          echoCancellation: true,
          noiseSuppression: true,
          autoGainControl: true,
        },
      });
    } catch (err) {
      if (myToken !== sessionToken) return false;
      cleanupAllResources();
      emitError({
        ...mapRecorderError(err),
        elapsedMs: Math.max(0, Math.round(cfg.now() - reqStartedAt)),
      });
      return false;
    }

    let stream;
    try {
      stream = await streamPromise;
    } catch (err) {
      if (myToken !== sessionToken) {
        return false;
      }
      cleanupAllResources();
      const mapped = mapRecorderError(err);
      emitError({
        ...mapped,
        elapsedMs: Math.max(0, Math.round(cfg.now() - reqStartedAt)),
      });
      return false;
    }

    // Released/cancelled/switched role while permission prompt was pending -> stop tracks immediately!
    if (myToken !== sessionToken) {
      stopTracks(stream);
      disconnectCaptureGraph({ keepContext: false });
      return false;
    }

    const permBefore = await withTimeout(permPromise, 150, 'unknown');
    if (myToken !== sessionToken) {
      stopTracks(stream);
      disconnectCaptureGraph({ keepContext: false });
      return false;
    }

    const permissionPromptLikelyShown =
      !hasGrantedPermission && (permBefore === 'prompt' || permBefore === 'unknown');
    hasGrantedPermission = true;

    if (requireReholdOnFirstGrant && permissionPromptLikelyShown) {
      stopTracks(stream);
      disconnectCaptureGraph({ keepContext: false });
      emitState(RECORDER_STATES.IDLE, { firstGrantCompleted: true });
      if (typeof onFirstGrant === 'function') {
        onFirstGrant({
          elapsedMs: Math.max(0, Math.round(cfg.now() - reqStartedAt)),
        });
      }
      return false;
    }

    activeStream = stream;
    lastTrackState = readTrackSnapshot(stream);
    const tracks = typeof stream.getTracks === 'function' ? stream.getTracks() : [];
    for (const track of tracks) {
      track.onmute = () => {
        if (myToken !== sessionToken) return;
        lastTrackState = readTrackSnapshot(stream);
      };
      track.onunmute = () => {
        if (myToken !== sessionToken) return;
        lastTrackState = readTrackSnapshot(stream);
      };
      track.onended = () => {
        if (myToken !== sessionToken) return;
        lastTrackState = readTrackSnapshot(stream);
        if (state === RECORDER_STATES.RECORDING || state === RECORDER_STATES.PREPARING) {
          sessionToken += 1;
          cleanupAllResources();
          emitError({
            code: 'system-interrupted',
            stage: 'recording',
            message: '录音被系统或其他应用打断，已取消本次录音，请重新录制。',
          });
        }
      };
    }

    // Re-resume AudioContext if iOS temporarily suspended/interrupted it while activating the mic.
    if (audioCtx && (audioCtx.state === 'suspended' || audioCtx.state === 'interrupted')) {
      await ensureContextRunning(audioCtx, 500);
      if (myToken !== sessionToken) {
        cleanupAllResources();
        return false;
      }
    }

    const { hasRealLevel, pcmMode } = await setupAudioNodes(stream, myToken, {
      wantPcm,
      workletLoadPromise,
    });
    if (myToken !== sessionToken) {
      cleanupAllResources();
      return false;
    }

    // Engine B standalone path (MediaRecorder unavailable)
    if (!support.hasMediaRecorder) {
      if (pcmMode === 'none') {
        sessionToken += 1;
        cleanupAllResources();
        emitError({
          code: 'recorder-unsupported',
          stage: 'start',
          message: '当前浏览器不支持 MediaRecorder，且 Web Audio 录音初始化失败，请改用打字。',
        });
        return false;
      }
      const running = await ensureContextRunning(audioCtx, 600);
      if (myToken !== sessionToken) {
        cleanupAllResources();
        return false;
      }
      if (!running) {
        sessionToken += 1;
        cleanupAllResources();
        emitError({
          code: 'audio-context-suspended',
          stage: 'start',
          message: '浏览器阻止了音频采集（AudioContext 未启动），请轻点重试或改用打字。',
        });
        return false;
      }
      resolvedMime = 'audio/wav';
      startRecordingTimers(myToken, hasRealLevel, reqStartedAt);
      return true;
    }

    // Engine A (or A+B dual): try platform-preferred MIMEs, then browser default
    const started = tryCreateAndStartMediaRecorder(
      stream,
      support,
      myToken,
      reqStartedAt,
      hasRealLevel,
    );
    if (!started.ok) {
      // Seamless fallback to Engine B when all MediaRecorder attempts throw/fail!
      if (pcmMode !== 'none') {
        const running = await ensureContextRunning(audioCtx, 600);
        if (myToken !== sessionToken) {
          cleanupAllResources();
          return false;
        }
        if (running) {
          mediaRecorderFailed = true;
          fallbackTriggered = true;
          fallbackReason = 'mediarecorder-start-failed';
          enginePlan = 'pcm-only';
          resolvedMime = 'audio/wav';
          startRecordingTimers(myToken, hasRealLevel, reqStartedAt);
          return true;
        }
      }
      sessionToken += 1;
      cleanupAllResources();
      emitError(mapRecorderError(started.error));
      return false;
    }

    return true;
  }

  function stop(reason = 'user-stop') {
    if (state === RECORDER_STATES.PREPARING) {
      cancel('released-while-preparing');
      return false;
    }
    if (state !== RECORDER_STATES.RECORDING) {
      return false;
    }
    const myToken = sessionToken;
    const durationMs = recordingStartedAt
      ? Math.max(0, Math.round(cfg.now() - recordingStartedAt))
      : 0;
    const reachedMax = maxDurationHit;
    stoppingReason = reason;

    // Capture live track state BEFORE disconnecting/stopping tracks.
    if (activeStream) {
      lastTrackState = readTrackSnapshot(activeStream);
    }

    clearTimers();
    // Disconnect source -> capture/analyser synchronously so subsequent audioEl.play()
    // cannot bleed playback sound into the PCM buffer, while keeping audioCtx alive until flush!
    disconnectCaptureGraph({ keepContext: true });
    emitState(RECORDER_STATES.STOPPING, { reason });

    // Standalone PCM-only path (or mid-recording fallback after MediaRecorder error)
    if (!activeRecorder) {
      if (pcmCaptureMode !== 'none') {
        finalizeFromPcmOnly({
          myToken,
          durationMs,
          reachedMax,
          reason,
          fallbackFrom: mediaRecorderFailed ? 'mediarecorder' : '',
          reasonLabel: mediaRecorderFailed ? fallbackReason : '',
        });
        return true;
      }
      sessionToken += 1;
      cleanupAllResources();
      emitError({
        code: 'empty-audio',
        stage: 'finalize',
        durationMs,
        message: '没有录到声音（录音引擎未处于激活状态），请重试或改用打字。',
      });
      return false;
    }

    // Safety timeout in case a broken browser never fires onstop
    stopTimeoutTimer = setTimeout(() => {
      if (myToken !== sessionToken) return;
      if (pcmCaptureMode !== 'none') {
        finalizeFromPcmOnly({
          myToken,
          durationMs,
          reachedMax,
          reason,
          fallbackFrom: 'mediarecorder',
          reasonLabel: 'mediarecorder-stop-timeout',
        });
        return;
      }
      sessionToken += 1;
      cleanupAllResources();
      emitError({
        code: 'stop-timeout',
        stage: 'finalize',
        message: '录音收尾超时，已自动释放麦克风，请重试。',
      });
    }, cfg.stopTimeoutMs);
    stopTimeoutTimer.unref?.();

    // Do NOT call requestData() synchronously before stop(): WebKit/iOS Safari can emit
    // empty blobs or race the final flush. Spec stop() always triggers final dataavailable.
    try {
      activeRecorder.stop();
      return true;
    } catch (err) {
      if (pcmCaptureMode !== 'none') {
        clearTimers();
        finalizeFromPcmOnly({
          myToken,
          durationMs,
          reachedMax,
          reason,
          fallbackFrom: 'mediarecorder',
          reasonLabel: 'mediarecorder-stop-threw',
        });
        return true;
      }
      sessionToken += 1;
      cleanupAllResources();
      emitError(mapRecorderError(err));
      return false;
    }
  }

  function cancel(reason = 'user-cancel') {
    const wasActive =
      state === RECORDER_STATES.PREPARING ||
      state === RECORDER_STATES.RECORDING ||
      state === RECORDER_STATES.STOPPING;
    sessionToken += 1;
    cleanupAllResources();
    emitState(RECORDER_STATES.IDLE, { cancelled: true, reason });
    if (wasActive) {
      onCancel?.({ reason });
    }
  }

  function reset() {
    if (
      state === RECORDER_STATES.PREPARING ||
      state === RECORDER_STATES.RECORDING ||
      state === RECORDER_STATES.STOPPING
    ) {
      cancel('reset');
      return;
    }
    emitState(RECORDER_STATES.IDLE);
  }

  return {
    start,
    stop,
    cancel,
    reset,
    getState: () => state,
    getLastDiag: () => (lastDiag ? { ...lastDiag, trackState: { ...lastDiag.trackState } } : buildDiag()),
    isActive: () =>
      state === RECORDER_STATES.PREPARING ||
      state === RECORDER_STATES.RECORDING ||
      state === RECORDER_STATES.STOPPING,
    isPreparing: () => state === RECORDER_STATES.PREPARING,
    isRecording: () => state === RECORDER_STATES.RECORDING,
    hasGrantedPermission: () => hasGrantedPermission,
    markPermissionGranted: () => {
      hasGrantedPermission = true;
    },
    probe: () => probeRecorderSupport(env),
  };
}
