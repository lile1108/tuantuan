// Doubao-style streaming Complex Mode chat UI with avatar, collapsible thinking,
// safe pure-DOM Markdown rendering, reused voice ASR/TTS, and whitelisted search cards.

import { RECORDER_LIMITS, RECORDER_STATES, createRecorder, probeRecorderSupport } from './recorder.js';

const SAFE_SEARCH_HOSTS = new Set([
  'search.jd.com',
  'so.m.jd.com',
  'search.smzdm.com',
  's.taobao.com',
]);

const STARTER_PROMPTS = [
  '帮妈妈挑个300元以内的生日礼物，她爱喝茶、肩颈容易酸，给我京东和淘宝的搜索链接',
  '周末4人近郊露营，奶奶膝盖不好不能久走，6岁孩子爱看虫子，总预算800元含交通午饭，排一个9点到16点的行程和下雨备选',
  '300元预算买两件礼物：第一件120元到180元（不含180），另一件凑满300减40且实付不超过270元，留20元包装纸，算两件原价范围',
  '帮我设计一顿适合老人吃的清淡三菜一汤菜单，避开海鲜和花生，附买菜清单',
];

export function isSafeComplexSearchUrl(raw) {
  if (typeof raw !== 'string') return false;
  try {
    const u = new URL(raw.trim());
    return u.protocol === 'https:' && SAFE_SEARCH_HOSTS.has(u.hostname);
  } catch {
    return false;
  }
}

export function parseSseChunk(buffer = '') {
  const normalized = String(buffer).replace(/\r\n/g, '\n');
  const blocks = normalized.split('\n\n');
  const rest = blocks.pop() ?? '';
  const events = [];
  for (const block of blocks) {
    if (!block.trim()) continue;
    let event = 'message';
    const dataLines = [];
    for (const line of block.split('\n')) {
      if (!line || line.startsWith(':')) continue;
      if (line.startsWith('event:')) {
        event = line.slice(6).trim() || 'message';
      } else if (line.startsWith('data:')) {
        dataLines.push(line.slice(5).trimStart());
      }
    }
    if (!dataLines.length) continue;
    const rawData = dataLines.join('\n');
    try {
      events.push({ event, data: JSON.parse(rawData) });
    } catch {
      events.push({ event, data: { raw: rawData } });
    }
  }
  return { events, rest };
}

function appendInline(parent, text) {
  const source = String(text ?? '');
  const tokens = source.split(/(\*\*[^*\n]{1,120}\*\*|`[^`\n]{1,80}`)/g);
  for (const tok of tokens) {
    if (!tok) continue;
    if (tok.startsWith('**') && tok.endsWith('**') && tok.length > 4) {
      const strong = document.createElement('strong');
      strong.textContent = tok.slice(2, -2);
      parent.append(strong);
    } else if (tok.startsWith('`') && tok.endsWith('`') && tok.length > 2) {
      const code = document.createElement('code');
      code.textContent = tok.slice(1, -1);
      parent.append(code);
    } else {
      parent.append(document.createTextNode(tok));
    }
  }
}

export function renderSafeMarkdown(container, text) {
  container.replaceChildren();
  const lines = String(text ?? '').replace(/\r\n/g, '\n').split('\n');
  let listEl = null;
  let listTag = '';
  let codeLines = null;

  const flushList = () => {
    listEl = null;
    listTag = '';
  };

  const flushCode = () => {
    if (!codeLines) return;
    const pre = document.createElement('pre');
    pre.className = 'cx-code-block';
    const code = document.createElement('code');
    code.textContent = codeLines.join('\n');
    pre.append(code);
    container.append(pre);
    codeLines = null;
  };

  for (const line of lines) {
    if (line.trim().startsWith('```')) {
      flushList();
      if (codeLines) flushCode();
      else codeLines = [];
      continue;
    }
    if (codeLines) {
      codeLines.push(line);
      continue;
    }
    const trimmed = line.trim();
    if (!trimmed) {
      flushList();
      continue;
    }
    const heading = trimmed.match(/^(#{1,4})\s+(.+)$/);
    if (heading) {
      flushList();
      const h = document.createElement(heading[1].length <= 2 ? 'h3' : 'h4');
      h.className = 'cx-heading';
      appendInline(h, heading[2]);
      container.append(h);
      continue;
    }
    const bullet = trimmed.match(/^[-*•]\s+(.+)$/);
    if (bullet) {
      if (listTag !== 'UL') {
        listEl = document.createElement('ul');
        listEl.className = 'cx-list';
        listTag = 'UL';
        container.append(listEl);
      }
      const li = document.createElement('li');
      appendInline(li, bullet[1]);
      listEl.append(li);
      continue;
    }
    const ordered = trimmed.match(/^\d+[.)、]\s*(.+)$/);
    if (ordered) {
      if (listTag !== 'OL') {
        listEl = document.createElement('ol');
        listEl.className = 'cx-list';
        listTag = 'OL';
        container.append(listEl);
      }
      const li = document.createElement('li');
      appendInline(li, ordered[1]);
      listEl.append(li);
      continue;
    }
    flushList();
    const p = document.createElement('p');
    p.className = 'cx-p';
    appendInline(p, line);
    container.append(p);
  }
  flushCode();
}

export function buildSafeSearchCards(links, { toast = () => {}, onOpenGiftTab = null } = {}) {
  const safeCards = (Array.isArray(links) ? links : [])
    .map((card) => {
      const keyword = typeof card?.keyword === 'string' ? card.keyword.trim().slice(0, 60) : '';
      const maxYuan = Number.isInteger(card?.max_yuan) && card.max_yuan > 0 ? card.max_yuan : null;
      const platforms = (Array.isArray(card?.platforms) ? card.platforms : []).filter(
        (p) => p && isSafeComplexSearchUrl(p.url) && typeof p.label === 'string',
      );
      return keyword && platforms.length ? { keyword, maxYuan, platforms } : null;
    })
    .filter(Boolean)
    .slice(0, 3);
  if (!safeCards.length) return null;

  const wrap = document.createElement('div');
  wrap.className = 'cx-links';
  const note = document.createElement('div');
  note.className = 'reply-link-note';
  note.textContent = '搜索页直达 · 仅含通用商品词，价格与库存以平台为准';
  wrap.append(note);

  for (const card of safeCards) {
    const box = document.createElement('div');
    box.className = 'reply-link-card';
    const title = document.createElement('div');
    title.className = 'reply-link-title';
    title.textContent = card.maxYuan ? `${card.keyword}（≤¥${card.maxYuan}）` : card.keyword;
    box.append(title);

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
    const copyBtn = document.createElement('button');
    copyBtn.type = 'button';
    copyBtn.textContent = '复制词';
    copyBtn.onclick = () => {
      const txt = card.maxYuan ? `${card.keyword} ${card.maxYuan}元以内` : card.keyword;
      if (navigator?.clipboard?.writeText) {
        navigator.clipboard.writeText(txt)
          .then(() => toast(`已复制：${txt}`))
          .catch(() => toast(`搜索词：${txt}`));
      } else {
        toast(`搜索词：${txt}`);
      }
    };
    row.append(copyBtn);
    box.append(row);
    wrap.append(box);
  }

  if (onOpenGiftTab) {
    const footer = document.createElement('div');
    footer.className = 'reply-link-row';
    const goBtn = document.createElement('button');
    goBtn.type = 'button';
    goBtn.textContent = '去选礼页细挑';
    goBtn.onclick = () => onOpenGiftTab();
    footer.append(goBtn);
    wrap.append(footer);
  }
  return wrap;
}

function makeAvatarImg(cls = 'cx-avatar') {
  const img = document.createElement('img');
  img.src = '/icon-192.png';
  img.alt = '团团头像';
  img.className = cls;
  img.decoding = 'async';
  return img;
}

function formatSeconds(ms) {
  const secs = Math.max(0.1, Number(ms || 0) / 1000);
  return `${secs.toFixed(secs < 10 ? 1 : 0)}s`;
}

function makeEventId() {
  return `cx-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`;
}

function makeMicSvg(isRecording = false) {
  const ns = 'http://www.w3.org/2000/svg';
  const svg = document.createElementNS(ns, 'svg');
  svg.setAttribute('viewBox', '0 0 24 24');
  svg.setAttribute('width', '16');
  svg.setAttribute('height', '16');
  svg.setAttribute('fill', 'none');
  svg.setAttribute('stroke', 'currentColor');
  svg.setAttribute('stroke-width', '2');
  svg.setAttribute('stroke-linecap', 'round');
  svg.setAttribute('stroke-linejoin', 'round');
  if (isRecording) {
    const rect = document.createElementNS(ns, 'rect');
    rect.setAttribute('x', '7');
    rect.setAttribute('y', '7');
    rect.setAttribute('width', '10');
    rect.setAttribute('height', '10');
    rect.setAttribute('rx', '2');
    rect.setAttribute('fill', 'currentColor');
    svg.append(rect);
  } else {
    const p1 = document.createElementNS(ns, 'path');
    p1.setAttribute('d', 'M12 3a3 3 0 0 0-3 3v6a3 3 0 0 0 6 0V6a3 3 0 0 0-3-3Z');
    const p2 = document.createElementNS(ns, 'path');
    p2.setAttribute('d', 'M19 10v2a7 7 0 0 1-14 0v-2M12 19v3');
    svg.append(p1, p2);
  }
  return svg;
}

export function createComplexChatController({
  rootEl,
  getRole = () => 0,
  getFamilyHeader = () => null,
  getVoiceCaps = () => ({ asrAvailable: false, ttsAvailable: false }),
  isVisible = () => true,
  onRunningChange = null,
  onJobDone = null,
  transcribeClip = null,
  primeAudio = null,
  speakReplyBlob = null,
  playAudioBlob = null,
  stopAudio = null,
  toast = () => {},
  onAuthError = null,
  onOpenGiftTab = null,
  onRecorderDiag = null,
  onRecorderEvent = null,
  onUploadStatus = null,
  fetchImpl = null,
  recorderFactory = createRecorder,
  recorderProbe = probeRecorderSupport,
}) {
  let messages = [];
  let thinkingEnabled = true;
  let activeJobId = '';
  let pollTimer = null;
  let pollInFlight = false;
  let clearedSince = 0;
  let asrController = null;
  let ttsController = null;
  let speakingMsg = null;
  let streaming = false;
  let voiceState = 'idle'; // 'idle' | 'preparing' | 'recording' | 'stopping' | 'transcribing'
  let voiceNotice = '';
  let epoch = 0;

  let listEl = null;
  let inputEl = null;
  let micBtn = null;
  let sendBtn = null;
  let hintEl = null;
  let thinkToggleBtn = null;
  let newChatBtn = null;
  let followBottom = true;

  const DEFAULT_HINT = '仅参考你本人的记忆 · 不编造网址 · 勿填密码/证件号';

  function stopSpeakingLocal() {
    if (ttsController) {
      try { ttsController.abort(); } catch { /* ignore */ }
      ttsController = null;
    }
    stopAudio?.();
    if (speakingMsg) {
      const prev = speakingMsg;
      speakingMsg = null;
      prev._speaking = false;
      prev._loadingAudio = false;
      prev._dom?.update();
    }
  }

  async function toggleSpeak(msg) {
    if (!msg?.replyId || !msg?.eventId || !speakReplyBlob || !playAudioBlob) {
      toast('这条回答暂不支持朗读');
      return;
    }
    if (!getVoiceCaps()?.ttsAvailable) {
      toast('团团音色暂不可用');
      return;
    }
    if (speakingMsg === msg) {
      stopSpeakingLocal();
      return;
    }
    // Prime audio synchronously inside the user gesture for iOS Safari.
    primeAudio?.();
    if (recorder.isActive()) recorder.cancel('tts-start');
    stopSpeakingLocal();

    const myEpoch = epoch;
    speakingMsg = msg;
    msg._loadingAudio = !msg._audioBlob;
    msg._speaking = true;
    msg._dom?.update();

    const controller = new AbortController();
    ttsController = controller;
    try {
      let blob = msg._audioBlob;
      if (!blob) {
        blob = await speakReplyBlob({
          eventId: msg.eventId,
          replyId: msg.replyId,
          signal: controller.signal,
        });
        if (myEpoch !== epoch || speakingMsg !== msg) return;
        msg._audioBlob = blob;
        msg._loadingAudio = false;
        msg._dom?.update();
      }
      await playAudioBlob(blob);
    } catch (err) {
      if (myEpoch !== epoch || err?.name === 'AbortError') return;
      toast(err?.message || '语音合成暂时失败，可稍后重试');
    } finally {
      if (myEpoch === epoch && speakingMsg === msg) {
        speakingMsg = null;
        msg._speaking = false;
        msg._loadingAudio = false;
        msg._dom?.update();
      }
      if (ttsController === controller) ttsController = null;
    }
  }

  const recorder = recorderFactory({
    limits: RECORDER_LIMITS,
    onDiag: (diag) => onRecorderDiag?.(diag),
    onLevel: (level, meta = {}) => {
      if (!micBtn) return;
      if (voiceState === 'recording' && meta?.real) {
        micBtn.style.setProperty('--cx-level', Math.max(0, Math.min(1, Number(level) || 0)).toFixed(2));
      } else {
        micBtn.style.setProperty('--cx-level', '0');
      }
    },
    onState: (st, meta = {}) => {
      if (meta?.diag) onRecorderDiag?.(meta.diag);
      if (st === RECORDER_STATES.PREPARING) {
        voiceNotice = '';
        voiceState = 'preparing';
      } else if (st === RECORDER_STATES.RECORDING) {
        voiceNotice = '';
        voiceState = 'recording';
        onRecorderEvent?.('rec-start', meta.mimeType || 'recording', meta.startMs ?? null, false, meta.diag);
      } else if (st === RECORDER_STATES.STOPPING) {
        voiceState = 'stopping';
      } else if (st === RECORDER_STATES.IDLE && voiceState !== 'transcribing') {
        voiceState = 'idle';
        micBtn?.style?.setProperty?.('--cx-level', '0');
      }
      syncToolbar();
    },
    onFirstGrant: (meta) => {
      voiceState = 'idle';
      voiceNotice = '麦克风已允许，请再点一下右侧麦克风按钮开始说话。';
      onRecorderEvent?.('permission', 'first-grant-rehold', meta?.elapsedMs ?? null, false);
      toast(voiceNotice);
      syncToolbar();
    },
    onReady: async (clip) => {
      if (clip?.diag) onRecorderDiag?.(clip.diag);
      onRecorderEvent?.(
        'rec-ready',
        clip?.fallbackTriggered
          ? `fallback:${clip.fallbackReason || 'pcm'}:${clip.mimeType || 'audio/wav'}`
          : clip?.mimeType || 'audio/wav',
        clip?.durationMs ?? null,
        false,
        {
          ...clip?.diag,
          durationMs: clip?.durationMs ?? 0,
          bytes: clip?.size ?? 0,
          mimeType: clip?.mimeType || 'audio/wav',
        },
      );
      if (!transcribeClip) {
        voiceState = 'idle';
        syncToolbar();
        return;
      }
      const myEpoch = epoch;
      voiceNotice = '';
      voiceState = 'transcribing';
      onUploadStatus?.('uploading');
      syncToolbar();
      const controller = new AbortController();
      asrController = controller;
      const startedAt = Date.now();
      try {
        const text = await transcribeClip({
          blob: clip.blob,
          mimeType: clip.mimeType || 'audio/wav',
          eventId: makeEventId(),
          signal: controller.signal,
        });
        if (myEpoch !== epoch) return;
        const clean = String(text || '').trim();
        if (clean && inputEl) {
          onUploadStatus?.('ok');
          onRecorderEvent?.('transcribe', 'ok', Date.now() - startedAt, false);
          inputEl.value = inputEl.value.trim() ? `${inputEl.value.trim()} ${clean}` : clean;
          autoGrow();
          toast('已识别，核对后点发送');
        } else {
          onUploadStatus?.('empty-speech');
          onRecorderEvent?.('transcribe', 'NO_SPEECH', Date.now() - startedAt, true);
          toast('未识别出有效文字，请靠近麦克风重试或改用打字');
        }
      } catch (err) {
        if (myEpoch !== epoch || err?.name === 'AbortError') return;
        const isOffline = typeof navigator !== 'undefined' && navigator.onLine === false;
        const code = err?.code || (isOffline ? 'offline' : 'transcribe-failed');
        onUploadStatus?.(code);
        onRecorderEvent?.('transcribe', code, Date.now() - startedAt, true);
        toast(err?.message || '语音识别失败，请改用打字');
      } finally {
        if (asrController === controller) asrController = null;
        if (myEpoch === epoch) {
          voiceState = 'idle';
          syncToolbar();
        }
      }
    },
    onCancel: ({ reason } = {}) => {
      micBtn?.style?.setProperty?.('--cx-level', '0');
      onRecorderEvent?.('rec-cancel', reason || 'cancelled', null, false);
      if (voiceState !== 'transcribing') voiceState = 'idle';
      syncToolbar();
    },
    onError: (err) => {
      micBtn?.style?.setProperty?.('--cx-level', '0');
      voiceState = 'idle';
      voiceNotice = err?.message || '无法启动录音，请改用打字';
      onRecorderEvent?.(err?.stage || 'recording', err?.code || 'recorder-failed', err?.elapsedMs ?? null, true, err?.diag);
      syncToolbar();
      toast(voiceNotice);
    },
  });

  function toggleVoiceInput() {
    if (streaming) {
      toast('请先等当前回答完成或点停止');
      return;
    }
    if (voiceState === 'transcribing') {
      if (asrController) {
        try { asrController.abort(); } catch { /* ignore */ }
        asrController = null;
      }
      onUploadStatus?.('aborted');
      voiceState = 'idle';
      syncToolbar();
      return;
    }
    if (voiceState === 'stopping') {
      return;
    }
    if (recorder.isActive() || voiceState === 'recording' || voiceState === 'preparing') {
      recorder.stop('user-tap-stop');
      return;
    }
    if (!getVoiceCaps()?.asrAvailable || !transcribeClip) {
      toast('当前云端语音识别暂不可用，请直接打字');
      return;
    }
    const support = recorderProbe();
    if (!support.supported) {
      toast(support.unavailableMessage || '当前浏览器不支持录音，请直接打字');
      return;
    }
    stopSpeakingLocal();
    voiceNotice = '';
    recorder.start({
      requireReholdOnFirstGrant: true,
      hadPriorGrant: Boolean(recorder.hasGrantedPermission?.()),
    });
  }

  function buildShell() {
    rootEl.replaceChildren();

    const bar = document.createElement('div');
    bar.className = 'cx-toolbar';
    const barLeft = document.createElement('div');
    barLeft.className = 'cx-toolbar-brand';
    barLeft.append(makeAvatarImg('cx-avatar-sm'));
    const barText = document.createElement('span');
    barText.textContent = '团团 · 深度思考对话';
    barLeft.append(barText);

    const barRight = document.createElement('div');
    barRight.className = 'cx-toolbar-actions';
    thinkToggleBtn = document.createElement('button');
    thinkToggleBtn.type = 'button';
    thinkToggleBtn.id = 'cx-think-toggle';
    thinkToggleBtn.className = 'cx-chip-btn';
    thinkToggleBtn.onclick = () => {
      thinkingEnabled = !thinkingEnabled;
      syncToolbar();
    };

    newChatBtn = document.createElement('button');
    newChatBtn.type = 'button';
    newChatBtn.id = 'cx-new-chat';
    newChatBtn.className = 'cx-chip-btn';
    newChatBtn.textContent = '新对话';
    newChatBtn.onclick = () => {
      reset({ clearServer: true });
      toast('已开启新的复杂对话');
    };
    barRight.append(thinkToggleBtn, newChatBtn);
    bar.append(barLeft, barRight);

    listEl = document.createElement('div');
    listEl.id = 'cx-messages';
    listEl.className = 'cx-messages';
    listEl.setAttribute('role', 'log');
    listEl.setAttribute('aria-live', 'polite');
    listEl.addEventListener('scroll', () => {
      const gap = listEl.scrollHeight - listEl.scrollTop - listEl.clientHeight;
      followBottom = gap < 90;
    });

    const dock = document.createElement('div');
    dock.className = 'cx-dock';
    const form = document.createElement('form');
    form.id = 'cx-form';
    form.className = 'cx-composer';
    form.onsubmit = (e) => {
      e.preventDefault();
      if (streaming) {
        abort();
        return;
      }
      send(inputEl.value);
    };

    inputEl = document.createElement('textarea');
    inputEl.id = 'cx-input';
    inputEl.rows = 1;
    inputEl.maxLength = 2000;
    inputEl.placeholder = '输入问题或点右侧说话…';
    inputEl.setAttribute('aria-label', '复杂模式输入框');
    inputEl.addEventListener('input', autoGrow);
    inputEl.addEventListener('keydown', (e) => {
      if (e.key === 'Enter' && !e.shiftKey && !e.isComposing) {
        e.preventDefault();
        if (!streaming) send(inputEl.value);
      }
    });

    micBtn = document.createElement('button');
    micBtn.type = 'button';
    micBtn.id = 'cx-mic';
    micBtn.className = 'cx-mic-btn';
    micBtn.setAttribute('aria-label', '语音输入');
    micBtn.append(makeMicSvg(false));
    micBtn.onclick = toggleVoiceInput;

    sendBtn = document.createElement('button');
    sendBtn.type = 'submit';
    sendBtn.id = 'cx-send';
    sendBtn.className = 'cx-send-btn';

    form.append(inputEl, micBtn, sendBtn);
    hintEl = document.createElement('div');
    hintEl.className = 'cx-hint';
    hintEl.textContent = DEFAULT_HINT;
    dock.append(form, hintEl);

    rootEl.append(bar, listEl, dock);
    syncToolbar();
    renderMessages();
  }

  function autoGrow() {
    if (!inputEl) return;
    inputEl.style.height = 'auto';
    inputEl.style.height = `${Math.min(76, Math.max(28, inputEl.scrollHeight))}px`;
  }

  function syncToolbar() {
    if (thinkToggleBtn) {
      thinkToggleBtn.setAttribute('aria-pressed', thinkingEnabled ? 'true' : 'false');
      thinkToggleBtn.textContent = thinkingEnabled ? '思考：开' : '思考：关';
      thinkToggleBtn.classList.toggle('is-active', thinkingEnabled);
    }
    if (micBtn) {
      const isRec = voiceState === 'recording' || voiceState === 'preparing';
      const isBusy = voiceState === 'stopping' || voiceState === 'transcribing';
      micBtn.classList.toggle('is-recording', voiceState === 'recording');
      micBtn.classList.toggle('is-preparing', voiceState === 'preparing');
      micBtn.classList.toggle('is-busy', isBusy);
      if (voiceState !== 'recording') micBtn.style?.setProperty?.('--cx-level', '0');
      micBtn.setAttribute(
        'aria-label',
        isRec ? '停止录音' : voiceState === 'transcribing' ? '取消识别' : voiceState === 'stopping' ? '正在整理录音' : '语音输入',
      );
      micBtn.replaceChildren(makeMicSvg(voiceState === 'recording'));
      micBtn.disabled = streaming || voiceState === 'stopping';
    }
    if (hintEl) {
      hintEl.textContent = voiceState === 'preparing'
        ? '正在准备麦克风…'
        : voiceState === 'recording'
          ? '正在录音… 再点红色按钮结束识别'
          : voiceState === 'stopping'
            ? '正在收尾录音…'
            : voiceState === 'transcribing'
              ? '正在把语音转成文字…'
              : voiceNotice || DEFAULT_HINT;
    }
    if (sendBtn) {
      sendBtn.textContent = streaming ? '停止' : '发送';
      sendBtn.classList.toggle('is-stop', streaming);
      sendBtn.setAttribute('aria-label', streaming ? '停止生成' : '发送问题');
    }
    if (newChatBtn) newChatBtn.disabled = !messages.length && !streaming;
  }

  function scrollBottom(force = false) {
    if (!listEl) return;
    if (force || followBottom) {
      listEl.scrollTop = listEl.scrollHeight;
    }
  }

  function renderEmpty() {
    const empty = document.createElement('div');
    empty.className = 'cx-empty';
    empty.append(makeAvatarImg('cx-avatar-lg'));
    const h = document.createElement('h2');
    h.textContent = '团团 · 复杂模式';
    const sub = document.createElement('p');
    sub.textContent = '深度思考 · 流式回答 · 附带京东/淘宝/值得买搜索直达';
    const grid = document.createElement('div');
    grid.className = 'cx-starters';
    for (const prompt of STARTER_PROMPTS) {
      const b = document.createElement('button');
      b.type = 'button';
      b.className = 'cx-starter-chip';
      b.textContent = prompt;
      b.onclick = () => {
        inputEl.value = prompt;
        autoGrow();
        send(prompt);
      };
      grid.append(b);
    }
    empty.append(h, sub, grid);
    return empty;
  }

  function createAssistantDom(msg) {
    const row = document.createElement('div');
    row.className = 'cx-row is-assistant';
    row.append(makeAvatarImg('cx-avatar'));

    const col = document.createElement('div');
    col.className = 'cx-col';

    const thinkEl = document.createElement('details');
    thinkEl.className = 'cx-think';
    thinkEl.hidden = !msg.thinkingText && !msg.thinkingActive;
    thinkEl.open = Boolean(msg.thinkingActive);
    const thinkSummary = document.createElement('summary');
    thinkSummary.className = 'cx-think-summary';
    const thinkBody = document.createElement('div');
    thinkBody.className = 'cx-think-body';
    thinkEl.append(thinkSummary, thinkBody);

    const answerEl = document.createElement('div');
    answerEl.className = 'cx-answer';

    const linksHost = document.createElement('div');
    linksHost.className = 'cx-links-host';

    const footer = document.createElement('div');
    footer.className = 'cx-meta';

    col.append(thinkEl, answerEl, linksHost, footer);
    row.append(col);

    const update = () => {
      const hasThink = Boolean(msg.thinkingText) || msg.thinkingActive;
      thinkEl.hidden = !hasThink;
      if (hasThink) {
        if (msg.thinkingActive) {
          thinkSummary.textContent = '正在思考…';
          thinkSummary.classList.add('is-live');
          thinkEl.open = true;
        } else {
          thinkSummary.classList.remove('is-live');
          thinkSummary.textContent = msg.thinkingMs
            ? `已深度思考（${formatSeconds(msg.thinkingMs)}）`
            : '思考过程';
        }
        thinkBody.textContent = msg.thinkingText;
      }

      if (msg.error) {
        answerEl.classList.remove('is-streaming');
        answerEl.textContent = msg.error;
        answerEl.classList.add('is-error');
      } else if (!msg.content && msg.streaming && !msg.thinkingActive) {
        answerEl.classList.remove('is-error');
        answerEl.classList.add('is-streaming');
        answerEl.textContent = '正在整理回答…';
      } else {
        answerEl.classList.remove('is-error');
        answerEl.classList.toggle('is-streaming', Boolean(msg.streaming));
        if (msg.content) renderSafeMarkdown(answerEl, msg.content);
        else answerEl.replaceChildren();
      }

      linksHost.replaceChildren();
      const cards = buildSafeSearchCards(msg.links, { toast, onOpenGiftTab });
      if (cards) linksHost.append(cards);

      footer.replaceChildren();
      if (!msg.streaming && msg.content) {
        if (msg.replyId && msg.eventId && getVoiceCaps()?.ttsAvailable && speakReplyBlob) {
          const speakBtn = document.createElement('button');
          speakBtn.type = 'button';
          speakBtn.className = `cx-copy-btn cx-speak-btn${msg._speaking ? ' is-active' : ''}`;
          speakBtn.textContent = msg._loadingAudio ? '合成中…' : msg._speaking ? '停止朗读' : '朗读';
          speakBtn.onclick = () => toggleSpeak(msg);
          footer.append(speakBtn);
        }
        const copyBtn = document.createElement('button');
        copyBtn.type = 'button';
        copyBtn.className = 'cx-copy-btn';
        copyBtn.textContent = '复制回答';
        copyBtn.onclick = () => {
          if (navigator?.clipboard?.writeText) {
            navigator.clipboard.writeText(msg.content)
              .then(() => toast('已复制回答'))
              .catch(() => toast('复制失败，请长按文字选择'));
          } else {
            toast('请长按文字选择复制');
          }
        };
        footer.append(copyBtn);
        if (msg.elapsedMs) {
          const badge = document.createElement('span');
          badge.className = 'cx-elapsed';
          badge.textContent = `${msg.live === false ? '离线' : '已完成'} · ${formatSeconds(msg.elapsedMs)}`;
          footer.append(badge);
        }
        if (msg.truncated) {
          const trunc = document.createElement('span');
          trunc.className = 'cx-elapsed';
          trunc.textContent = '内容较长已截断';
          footer.append(trunc);
        }
      }
      scrollBottom(false);
    };

    update();
    return { row, update, collapseThink: () => { thinkEl.open = false; } };
  }

  function renderMessages() {
    if (!listEl) return;
    listEl.replaceChildren();
    if (!messages.length) {
      listEl.append(renderEmpty());
      return;
    }
    for (const msg of messages) {
      if (msg.role === 'user') {
        const row = document.createElement('div');
        row.className = 'cx-row is-user';
        const b = document.createElement('div');
        b.className = 'cx-user-bubble';
        b.textContent = msg.content;
        row.append(b);
        listEl.append(row);
      } else {
        const dom = createAssistantDom(msg);
        msg._dom = dom;
        listEl.append(dom.row);
      }
    }
    scrollBottom(true);
  }

  function setRunning(next) {
    streaming = Boolean(next);
    onRunningChange?.(streaming);
    syncToolbar();
  }

  let watcher = null;
  function stopPolling() {
    if (watcher) {
      watcher.onclose = null;
      watcher.close();
      watcher = null;
    }
    if (pollTimer !== null) {
      clearTimeout(pollTimer);
      pollTimer = null;
    }
  }

  function stopVoice() {
    if (asrController) {
      try { asrController.abort(); } catch { /* ignore */ }
      asrController = null;
      onUploadStatus?.('aborted');
    }
    if (recorder.isActive()) recorder.cancel('leave');
    stopSpeakingLocal();
    micBtn?.style?.setProperty?.('--cx-level', '0');
    voiceState = 'idle';
    syncToolbar();
  }

  function buildHeaders() {
    const headers = { 'Content-Type': 'application/json', 'X-NHB': '1' };
    const fam = getFamilyHeader?.();
    if (fam) headers['X-NHB-Family'] = fam;
    return headers;
  }

  function applyJobSnapshot(msg, snap) {
    if (!msg || !snap) return;
    const prevThinking = msg.thinkingActive;
    const isRunning = snap.status === 'running';
    msg.jobId = snap.job_id || msg.jobId;
    msg.eventId = snap.event_id || msg.eventId;
    msg.live = snap.live !== false;
    msg.thinkingText = String(snap.thinking || '');
    msg.content = String(snap.content || '');
    msg.links = Array.isArray(snap.links) ? snap.links : [];
    msg.replyId = typeof snap.reply_id === 'string' ? snap.reply_id : msg.replyId || '';
    msg.thinkingMs = Number(snap.thinking_ms || 0);
    msg.elapsedMs = Number(snap.elapsed_ms || 0);
    msg.truncated = Boolean(snap.truncated);
    msg.streaming = isRunning;
    msg.thinkingActive = isRunning && !msg.content && (Boolean(msg.thinkingText) || thinkingEnabled);
    if (snap.status === 'error') {
      msg.error = String(snap.error || '生成中断，请重试。');
    } else if (snap.status === 'cancelled') {
      msg.error = msg.content ? '' : '已停止生成。';
    } else {
      msg.error = '';
    }
    if (prevThinking && !msg.thinkingActive && msg.content && !msg._thinkCollapsed) {
      msg._thinkCollapsed = true;
      msg._dom?.collapseThink();
    }
    if (snap.created && snap.created > clearedSince) {
      msg._created = snap.created;
    }
    msg._dom?.update();
  }

  function watchJob(jobId, myEpoch) {
    const funnel = location.hostname.endsWith('.ts.net') && location.port === '8443';
    if (!funnel && !location.hostname.endsWith('.trycloudflare.com') && location.host !== '127.0.0.1:8808')
      return schedulePoll(jobId, myEpoch);
    stopPolling();
    let socket;
    try {
      socket = new WebSocket((location.protocol === 'https:' ? 'wss://' : 'ws://') + location.host + '/api/complex/watch');
    } catch { return schedulePoll(jobId, myEpoch); }
    watcher = socket;
    const fallback = () => {
      if (watcher === socket && epoch === myEpoch && jobId === activeJobId)
        schedulePoll(jobId, myEpoch, 0);
    };
    socket.onclose = fallback;
    pollTimer = setTimeout(fallback, 4500);
    socket.onopen = () => {
      if (watcher === socket) socket.send(JSON.stringify({role:getRole(),job_id:jobId}));
    };
    socket.onmessage = e => {
      if (watcher !== socket || epoch !== myEpoch || jobId !== activeJobId) return;
      let snap;
      try { snap = JSON.parse(e.data); } catch { return fallback(); }
      if (snap.job_id !== jobId) return fallback();
      clearTimeout(pollTimer);
      const msg = messages.find(m => m.role === 'assistant' && m.jobId === jobId);
      if (msg) applyJobSnapshot(msg, snap);
      if (snap.status === 'running') {
        pollTimer = setTimeout(fallback, 12000);
      } else {
        activeJobId = '';
        stopPolling();
        setRunning(false);
        if (!isVisible()) onJobDone?.(msg || snap);
      }
    };
  }

  function schedulePoll(jobId, myEpoch, delayMs = 350) {
    stopPolling();
    pollTimer = setTimeout(() => pollOnce(jobId, myEpoch), delayMs);
  }

  async function pollOnce(jobId, myEpoch) {
    if (myEpoch !== epoch || !jobId || pollInFlight) return;
    pollInFlight = true;
    const doFetch = fetchImpl || fetch;
    try {
      const resp = await doFetch('/api/complex/jobs/status', {
        method: 'POST',
        headers: buildHeaders(),
        body: JSON.stringify({ role: getRole(), job_id: jobId }),
      });
      if (myEpoch !== epoch) return;
      if (resp.status === 401 && onAuthError) {
        await onAuthError(401, 'UNAUTHORIZED');
        return;
      }
      if (!resp.ok) {
        if (resp.status === 404) {
          activeJobId = '';
          setRunning(false);
          return;
        }
        schedulePoll(jobId, myEpoch, 1500);
        return;
      }
      const snap = await resp.json();
      if (myEpoch !== epoch) return;
      const msg = messages.find((m) => m.role === 'assistant' && m.jobId === jobId);
      if (msg) applyJobSnapshot(msg, snap);
      if (snap.status === 'running') {
        schedulePoll(jobId, myEpoch);
      } else {
        activeJobId = '';
        stopPolling();
        setRunning(false);
        if (!isVisible() && snap.status === 'done') {
          onJobDone?.(msg || snap);
        }
      }
    } catch {
      if (myEpoch === epoch && activeJobId === jobId) {
        schedulePoll(jobId, myEpoch, 1500);
      }
    } finally {
      pollInFlight = false;
    }
  }

  async function syncJobs() {
    const myEpoch = epoch;
    const doFetch = fetchImpl || fetch;
    try {
      const resp = await doFetch('/api/complex/jobs/list', {
        method: 'POST',
        headers: buildHeaders(),
        body: JSON.stringify({ role: getRole(), since: clearedSince }),
      });
      if (myEpoch !== epoch) return;
      if (resp.status === 401 && onAuthError) {
        await onAuthError(401, 'UNAUTHORIZED');
        return;
      }
      if (!resp.ok) return;
      const payload = await resp.json();
      if (myEpoch !== epoch) return;
      const jobs = Array.isArray(payload?.jobs) ? payload.jobs : [];
      if (!jobs.length) return;

      let changed = false;
      let runningJob = null;
      const prevActive = activeJobId;
      let finishedActiveJob = null;
      for (const job of jobs) {
        let existing = messages.find((m) => m.role === 'assistant' && m.jobId === job.job_id);
        if (!existing && job.created <= clearedSince) continue;
        if (!existing) {
          messages.push({ role: 'user', content: job.prompt, _jobId: job.job_id });
          existing = {
            role: 'assistant',
            jobId: job.job_id,
            eventId: job.event_id,
            content: '',
            thinkingText: '',
            thinkingActive: job.status === 'running' && !job.content,
            thinkingMs: 0,
            elapsedMs: 0,
            links: [],
            replyId: '',
            streaming: job.status === 'running',
            live: job.live !== false,
            truncated: false,
            error: '',
            _created: job.created,
          };
          messages.push(existing);
          changed = true;
        }
        applyJobSnapshot(existing, job);
        if (job.status === 'running') runningJob = job;
        else if (prevActive && job.job_id === prevActive) finishedActiveJob = job;
      }
      if (changed) renderMessages();
      if (runningJob) {
        activeJobId = runningJob.job_id;
        setRunning(true);
        watchJob(runningJob.job_id, myEpoch);
      } else if (activeJobId) {
        activeJobId = '';
        stopPolling();
        setRunning(false);
        if (!isVisible() && finishedActiveJob?.status === 'done') {
          const doneMsg = messages.find((m) => m.role === 'assistant' && m.jobId === finishedActiveJob.job_id);
          onJobDone?.(doneMsg || finishedActiveJob);
        }
      }
    } catch {
      // silent background sync retry on next focus/open
    }
  }

  async function abort() {
    stopVoice();
    const jobId = activeJobId;
    activeJobId = '';
    stopPolling();
    setRunning(false);
    if (!jobId) return;
    const msg = messages.find((m) => m.role === 'assistant' && m.jobId === jobId);
    if (msg) {
      msg.streaming = false;
      msg.thinkingActive = false;
      if (!msg.content) msg.error = '已停止生成。';
      msg._dom?.update();
    }
    const doFetch = fetchImpl || fetch;
    try {
      await doFetch('/api/complex/jobs/cancel', {
        method: 'POST',
        headers: buildHeaders(),
        body: JSON.stringify({ role: getRole(), job_id: jobId }),
      });
    } catch { /* ignore */ }
  }

  function reset({ clearServer = false } = {}) {
    epoch += 1;
    const oldJob = activeJobId;
    stopVoice();
    stopPolling();
    activeJobId = '';
    if (clearServer) {
      const latestCreated = messages.reduce((mx, m) => Math.max(mx, Number(m._created || 0)), 0);
      clearedSince = Math.max(clearedSince, latestCreated || Date.now() / 1000);
      if (oldJob) {
        const doFetch = fetchImpl || fetch;
        doFetch('/api/complex/jobs/cancel', {
          method: 'POST',
          headers: buildHeaders(),
          body: JSON.stringify({ role: getRole(), job_id: oldJob }),
        }).catch(() => {});
      }
    } else {
      clearedSince = 0;
    }
    messages = [];
    followBottom = true;
    if (inputEl) {
      inputEl.value = '';
      autoGrow();
    }
    renderMessages();
    setRunning(false);
  }

  async function send(rawText) {
    const text = String(rawText ?? '').trim();
    if (!text || streaming) return;
    const myEpoch = epoch;
    const priorHistory = messages
      .filter((m) => (m.role === 'user' || m.role === 'assistant') && m.content && !m.error)
      .slice(-12)
      .map((m) => ({ role: m.role, content: m.content.slice(0, 4000) }));

    const eventId = makeEventId();
    messages.push({ role: 'user', content: text });
    const assistantMsg = {
      role: 'assistant',
      jobId: '',
      eventId,
      content: '',
      thinkingText: '',
      thinkingActive: thinkingEnabled,
      thinkingMs: 0,
      elapsedMs: 0,
      links: [],
      replyId: '',
      streaming: true,
      live: true,
      truncated: false,
      error: '',
    };
    messages.push(assistantMsg);

    if (inputEl) {
      inputEl.value = '';
      autoGrow();
    }
    followBottom = true;
    setRunning(true);
    renderMessages();

    const doFetch = fetchImpl || fetch;
    try {
      const resp = await doFetch('/api/complex/jobs', {
        method: 'POST',
        headers: buildHeaders(),
        body: JSON.stringify({
          role: getRole(),
          event: eventId,
          text,
          history: priorHistory,
          thinking: thinkingEnabled,
        }),
      });
      if (myEpoch !== epoch) return;
      if (resp.status === 401 && onAuthError) {
        await onAuthError(401, 'UNAUTHORIZED');
        return;
      }
      if (!resp.ok) {
        let msg = '暂时无法发起深度思考，请稍后再试。';
        try {
          const errJson = await resp.json();
          if (typeof errJson?.message === 'string') msg = errJson.message;
        } catch { /* ignore */ }
        assistantMsg.error = msg;
        assistantMsg.thinkingActive = false;
        assistantMsg.streaming = false;
        assistantMsg._dom?.update();
        setRunning(false);
        return;
      }
      const snap = await resp.json();
      if (myEpoch !== epoch) return;
      activeJobId = snap.job_id;
      applyJobSnapshot(assistantMsg, snap);
      if (snap.status === 'running') {
        watchJob(snap.job_id, myEpoch);
      } else {
        activeJobId = '';
        setRunning(false);
      }
    } catch {
      if (myEpoch !== epoch) return;
      assistantMsg.error = '网络好像断开了，请稍后再试。';
      assistantMsg.thinkingActive = false;
      assistantMsg.streaming = false;
      assistantMsg._dom?.update();
      setRunning(false);
    }
  }

  buildShell();
  return {
    send,
    abort,
    stopVoice,
    syncJobs,
    reset,
    focusInput: () => inputEl?.focus?.(),
    isStreaming: () => streaming,
  };
}
