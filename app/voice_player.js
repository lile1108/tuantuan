/**
 * Stage V4 audio playback & real playback volume-envelope lip-sync driver.
 * Never claims phoneme lip-sync: smoothly maps real RMS amplitude to mouth openness,
 * calls audioEl.play() synchronously before any await (preserves iOS Safari user gestures),
 * unlocks audioEl unmuted with a 10ms digital-zero WAV (zero removeAttribute/load reset),
 * reads PCM WAV amplitude directly (zero AudioContext hijack so iOS Safari never mutes audio),
 * falls back cleanly to CSS rhythmic animation when analysis is unavailable,
 * and revokes Blob URLs on every end/stop/error path.
 */

function makeTinySilentWavBlob() {
  // 44-byte header + 160 bytes (10ms @ 8kHz mono 16-bit PCM digital silence: all 0x0000)
  const samples = 80;
  const dataBytes = samples * 2;
  const buf = new ArrayBuffer(44 + dataBytes);
  const v = new DataView(buf);
  const writeStr = (off, s) => {
    for (let i = 0; i < s.length; i += 1) v.setUint8(off + i, s.charCodeAt(i));
  };
  writeStr(0, 'RIFF');
  v.setUint32(4, 36 + dataBytes, true);
  writeStr(8, 'WAVE');
  writeStr(12, 'fmt ');
  v.setUint32(16, 16, true);
  v.setUint16(20, 1, true);
  v.setUint16(22, 1, true);
  v.setUint32(24, 8000, true);
  v.setUint32(28, 16000, true);
  v.setUint16(32, 2, true);
  v.setUint16(34, 16, true);
  writeStr(36, 'data');
  v.setUint32(40, dataBytes, true);
  return new Blob([buf], { type: 'audio/wav' });
}

function parsePcm16Wav(buf) {
  if (!buf || buf.byteLength < 44) return null;
  const v = new DataView(buf);
  const tag = (off) =>
    String.fromCharCode(
      v.getUint8(off),
      v.getUint8(off + 1),
      v.getUint8(off + 2),
      v.getUint8(off + 3),
    );
  if (tag(0) !== 'RIFF' || tag(8) !== 'WAVE') return null;
  let sampleRate = 24000;
  let channels = 1;
  let bitsPerSample = 16;
  let dataStart = -1;
  let dataLen = 0;
  let offset = 12;
  while (offset + 8 <= buf.byteLength) {
    const id = tag(offset);
    const size = v.getUint32(offset + 4, true);
    const body = offset + 8;
    if (id === 'fmt ' && size >= 16 && body + 16 <= buf.byteLength) {
      channels = v.getUint16(body + 2, true) || 1;
      sampleRate = v.getUint32(body + 4, true) || 24000;
      bitsPerSample = v.getUint16(body + 14, true) || 16;
    } else if (id === 'data') {
      dataStart = body;
      dataLen = Math.min(size, Math.max(0, buf.byteLength - body));
      break;
    }
    if (size > buf.byteLength - body) break;
    offset = body + size + (size % 2);
  }
  if (dataStart < 0 || bitsPerSample !== 16 || dataLen < 4) return null;
  const sampleCount = Math.floor(dataLen / 2);
  return { sampleRate, channels, view: v, dataStart, sampleCount };
}

function isIosWebKit(env) {
  const nav = env?.navigator;
  if (!nav) return false;
  const ua = String(nav.userAgent || '');
  return /iP(?:hone|ad|od)/i.test(ua) || (nav.platform === 'MacIntel' && (nav.maxTouchPoints || 0) > 1);
}

export function createVoicePlayer({
  audioEl,
  onStart,
  onEnd,
  onError,
  onMouthOpen,
  env = globalThis,
} = {}) {
  let playToken = 0;
  let primeToken = 0;
  let playing = false;
  let currentUrl = '';
  let silentUrl = '';
  let currentWavPcm = null;
  let audioCtx = null;
  let sourceNode = null;
  let analyserNode = null;
  let envelopeTimer = null;
  let smoothed = 0;

  function stopEnvelope() {
    if (envelopeTimer !== null) {
      clearInterval(envelopeTimer);
      envelopeTimer = null;
    }
    smoothed = 0;
    onMouthOpen?.(0, { real: false });
  }

  function revokeUrl() {
    if (currentUrl) {
      try {
        env.URL?.revokeObjectURL?.(currentUrl);
      } catch {
        // Ignore revoke errors.
      }
      currentUrl = '';
    }
  }

  function prime() {
    if (playing || !audioEl || typeof audioEl.play !== 'function') return;
    const myPrime = ++primeToken;
    try {
      if (!silentUrl) {
        silentUrl = env.URL?.createObjectURL?.(makeTinySilentWavBlob()) || '';
      }
      if (!silentUrl) return;
      // Must play UNMUTED digital-zero WAV inside user gesture so iOS Safari unlocks unmuted playback.
      // Never call removeAttribute('src') or load() afterwards, which resets WebKit's unlock state.
      audioEl.onplay = null;
      audioEl.onended = null;
      audioEl.onerror = null;
      audioEl.muted = false;
      audioEl.volume = 1;
      audioEl.playsInline = true;
      audioEl.src = silentUrl;
      const p = audioEl.play();
      if (p && typeof p.catch === 'function') {
        p.catch(() => {
          if (myPrime !== primeToken || playing) return;
        });
      }
    } catch {
      // Ignore prime errors; next gesture or manual replay will unlock.
    }
  }

  function ensureEnvelopeAnalyser() {
    if (!audioEl || isIosWebKit(env)) return false;
    if (analyserNode && audioCtx) {
      if (audioCtx.state === 'suspended') {
        audioCtx.resume?.().catch?.(() => {});
      }
      return audioCtx.state === 'running';
    }
    const Ctor = env.AudioContext || env.webkitAudioContext;
    if (!Ctor || typeof audioEl.play !== 'function') return false;
    try {
      const ctx = new Ctor();
      if (ctx.state !== 'running') {
        ctx.close?.().catch?.(() => {});
        return false;
      }
      const src = ctx.createMediaElementSource(audioEl);
      const analyser = ctx.createAnalyser();
      analyser.fftSize = 256;
      analyser.smoothingTimeConstant = 0.5;
      src.connect(analyser);
      analyser.connect(ctx.destination);
      audioCtx = ctx;
      sourceNode = src;
      analyserNode = analyser;
      return true;
    } catch {
      return false;
    }
  }

  function startWavPcmEnvelope(myToken, pcm) {
    stopEnvelope();
    const frameStride = Math.max(1, pcm.channels);
    const windowSamples = Math.max(64, Math.round(pcm.sampleRate * 0.04));
    envelopeTimer = setInterval(() => {
      if (myToken !== playToken || !playing || !audioEl) {
        stopEnvelope();
        return;
      }
      const t = Number.isFinite(audioEl.currentTime) ? audioEl.currentTime : 0;
      const startIdx = Math.max(0, Math.floor(t * pcm.sampleRate) * frameStride);
      const endIdx = Math.min(pcm.sampleCount, startIdx + windowSamples * frameStride);
      if (endIdx <= startIdx) {
        onMouthOpen?.(0, { real: true });
        return;
      }
      let sumSq = 0;
      let count = 0;
      const step = Math.max(1, Math.floor((endIdx - startIdx) / 96));
      for (let i = startIdx; i < endIdx; i += step) {
        const s = pcm.view.getInt16(pcm.dataStart + i * 2, true) / 32768;
        sumSq += s * s;
        count += 1;
      }
      const rms = count > 0 ? Math.sqrt(sumSq / count) : 0;
      const target = rms < 0.015 ? 0 : Math.min(1, rms * 4.4);
      smoothed = smoothed * 0.45 + target * 0.55;
      onMouthOpen?.(smoothed, { real: true });
    }, 50);
    envelopeTimer.unref?.();
    return true;
  }

  function startEnvelope(myToken) {
    stopEnvelope();
    if (currentWavPcm) {
      return startWavPcmEnvelope(myToken, currentWavPcm);
    }
    const ok = ensureEnvelopeAnalyser();
    if (!ok || !analyserNode) {
      onMouthOpen?.(0, { real: false });
      return false;
    }
    const buf = new Uint8Array(analyserNode.fftSize);
    envelopeTimer = setInterval(() => {
      if (myToken !== playToken || !playing || !analyserNode) {
        stopEnvelope();
        return;
      }
      try {
        analyserNode.getByteTimeDomainData(buf);
        let sumSq = 0;
        for (let i = 0; i < buf.length; i += 1) {
          const norm = (buf[i] - 128) / 128;
          sumSq += norm * norm;
        }
        const rms = Math.sqrt(sumSq / buf.length);
        const target = rms < 0.015 ? 0 : Math.min(1, rms * 4.2);
        smoothed = smoothed * 0.45 + target * 0.55;
        onMouthOpen?.(smoothed, { real: true });
      } catch {
        stopEnvelope();
      }
    }, 50);
    envelopeTimer.unref?.();
    return true;
  }

  function stop({ keepUrl = false } = {}) {
    playToken += 1;
    primeToken += 1;
    playing = false;
    currentWavPcm = null;
    stopEnvelope();
    if (audioEl) {
      audioEl.onplay = null;
      audioEl.onended = null;
      audioEl.onerror = null;
      try {
        audioEl.pause();
        audioEl.currentTime = 0;
        audioEl.muted = false;
      } catch {
        // Ignore pause errors.
      }
    }
    if (!keepUrl) {
      revokeUrl();
    }
  }

  async function playBlob(blob, { tokenOverride = null } = {}) {
    if (!audioEl || !blob || !blob.size) {
      onError?.({ code: 'empty-audio', message: '没有可播放的语音内容。' });
      return false;
    }
    stop();
    const myToken = tokenOverride ?? playToken;

    const typedBlob =
      blob.type || typeof env.Blob !== 'function'
        ? blob
        : new env.Blob([blob], { type: 'audio/wav' });
    currentUrl = env.URL.createObjectURL(typedBlob);
    audioEl.muted = false;
    audioEl.volume = 1;
    audioEl.playsInline = true;
    audioEl.src = currentUrl;

    let started = false;
    audioEl.onplay = () => {
      if (myToken !== playToken) return;
      playing = true;
      const realEnvelope = startEnvelope(myToken);
      if (!started) {
        started = true;
        onStart?.({ realEnvelope });
      }
    };

    audioEl.onended = () => {
      if (myToken !== playToken) return;
      playing = false;
      currentWavPcm = null;
      stopEnvelope();
      revokeUrl();
      onEnd?.();
    };

    audioEl.onerror = () => {
      if (myToken !== playToken) return;
      playing = false;
      currentWavPcm = null;
      stopEnvelope();
      revokeUrl();
      onError?.({
        code: 'playback-failed',
        audioErrCode: audioEl?.error?.code || 0,
        message: '语音播放失败，回复已显示在屏幕上。',
      });
    };

    // Decode WAV PCM envelope in parallel AFTER invoking play() synchronously
    // so direct taps (e.g. "点一下听回复") never lose the iOS Safari user-gesture token.
    if (typeof blob.arrayBuffer === 'function' && (!blob.type || blob.type.includes('wav'))) {
      blob
        .arrayBuffer()
        .then((ab) => {
          if (myToken !== playToken) return;
          currentWavPcm = parsePcm16Wav(ab);
          if (playing && currentWavPcm) {
            startEnvelope(myToken);
          }
        })
        .catch(() => {
          // Keep CSS rhythmic fallback if PCM decode fails.
        });
    }

    try {
      const p = audioEl.play();
      if (p && typeof p.then === 'function') {
        await p;
      }
      if (myToken !== playToken) {
        return false;
      }
      if (!started) {
        playing = true;
        const realEnvelope = startEnvelope(myToken);
        started = true;
        onStart?.({ realEnvelope });
      }
      return true;
    } catch (err) {
      if (myToken !== playToken) return false;
      playing = false;
      currentWavPcm = null;
      stopEnvelope();
      const isAutoplay = err?.name === 'NotAllowedError';
      onError?.({
        code: isAutoplay ? 'autoplay-blocked' : 'playback-failed',
        rawError: err?.name || '',
        audioErrCode: audioEl?.error?.code || 0,
        retryable: isAutoplay,
        message: isAutoplay
          ? '浏览器需要你点一下才能播放声音。'
          : '语音播放失败，回复已显示在屏幕上。',
      });
      return false;
    }
  }

  return {
    prime,
    playBlob,
    stop,
    isPlaying: () => playing,
  };
}
