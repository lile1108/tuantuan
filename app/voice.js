export const BUILD_VERSION = '2026.12.27-v32-dual-rec';

export const VOICE_STATES = Object.freeze({
  IDLE: 'idle',
  PREPARING: 'preparing',
  LISTENING: 'listening',
  TRANSCRIBING: 'transcribing',
  REVIEWING: 'reviewing',
  THINKING: 'thinking',
  SPEAKING: 'speaking',
  PAUSED: 'paused',
  ERROR: 'error',
});

const DEFAULT_START_TIMEOUT_MS = 4500;

const RECOGNITION_ERROR_MESSAGES = {
  'not-allowed': '没有麦克风权限，请在浏览器或系统设置中允许麦克风访问，或直接打字聊天。',
  'service-not-allowed': '语音识别服务被浏览器阻止，请检查权限设置或改用打字输入。',
  'no-speech': '没有听到说话，请靠近麦克风再试一次。',
  'audio-capture': '未检测到可用的麦克风设备，请改用打字输入。',
  network: '语音识别网络异常，请检查网络或改用打字输入。',
  aborted: '语音输入已中断，请重试。',
  'language-not-supported': '当前浏览器不支持中文语音识别，请改用打字输入。',
  'auto-start-blocked': '浏览器需要你点一下才能继续开麦，点“继续对话”接着聊，或直接打字。',
  'start-timeout': '麦克风准备超时，可能被系统拦截或等待授权，请重试或改用打字。',
  'start-ended-early': '语音识别未能启动（主屏幕模式或系统权限可能受限），请改用打字或查看诊断。',
};

const RECIPIENT_WORDS =
  '爸爸|爸|老爸|父亲|妈妈|妈|老妈|母亲|奶奶|王奶奶|爷爷|外公|外婆|姥姥|姥爷|' +
  '小满|哥哥|姐姐|弟弟|妹妹|儿子|女儿|孩子|老伴|老公|老婆|家人|家里人?|全家|对方|他|她';

const PAST_SELF_TELL_NARRATIVE =
  /^(?:我)?(?:昨天|刚才|刚刚|上次|之前|以前|早上|上午|中午|下午|晚上|已经).{0,4}告诉/;

const THIRD_PARTY_REMIND_NARRATIVE = new RegExp(
  `^(?:${RECIPIENT_WORDS}|老师|医生|朋友).{0,8}(?:昨天|刚才|刚刚|早上|上午|中午|下午|晚上|之前|上次|已经|总是|经常|还|刚刚才)?提醒过?我`,
);

const REMIND_IMPERATIVE_OVERRIDE =
  /帮我|替我|请|明天|明早|明晚|后天|今晚|分钟后|小时后|闹钟|定时|取消|不要|别|不用|要不要/;

const IMPERATIVE_PREFIX = /帮我|替我|请|麻烦|能不能|可以|可不可以|别|不要|不用|要不要/;

const MEMORY_RULE =
  /^(?:请|帮我|替我)?(?:忘记|忘掉)[。！!？?]*$|忘记全部|忘掉全部|全部忘[记掉]|清空记忆|清除记忆|清空对话|清空上下文|清除记录|清理记忆|删[除掉]|抹掉|擦掉|(?:忘记|忘掉)[：:]|(?:请|帮我|替我|赶紧|快|把).{0,24}(?:忘记|忘掉)|(?:记忆|记录|全部|所有|刚才|刚刚).{0,10}(?:忘记|忘掉)|(?:忘记|忘掉).{0,16}(?:记忆|记录|全部|所有|刚才|刚刚|这件事|那件事|关于)|(?:清一下|清理|清空|清除).{0,6}(?:记忆|记录|对话|消息)|查看记忆|你记住了什么|你记得我哪些|看看你记了什么|查看[：:]|别记|不要记|不想记|不许记|别存|不要存|别保存|不要把.{0,10}记下来|别帮我记/;

const SHARE_RULE =
  /分享|回忆卡|发给全家|给全家看|让全家看|放到回忆|发到回忆|公开给|晒给|撤回|取消分享|停止分享|别分享|不要分享|不分享|别给.{0,6}看|不要给.{0,6}看|仅本人|只和我聊|只给我看|不要告诉|别告诉|别让.{0,6}知道|不要让.{0,6}知道|不许告诉|不告诉|(?:把|将).{0,12}(?:发给|分享给|公开给|转给).{0,6}(?:全家|家里|大家)/;

const TEACH_RULE =
  /教给全家|教给|教你[：:]|教全家|让全家(?:都)?(?:学|用)|改规则|新规则|加(?:一条|个)?规则|家规|取消教学|撤回(?:本领|规则|教学)|删掉(?:本领|规则)|把.{0,16}(?:教给|传给)(?:全家|家人|大家|爸爸|妈妈|奶奶|爷爷|小满)/;

const RELAY_EXPLICIT_RULE =
  /带话|带个话|带句话|确认带话|转告|转达|传话|捎话|捎个话|捎句话|留个?言|发个?留言|只允许告诉|允许找话题|查找话题|同意接收邀请|拒收邀请|取消邀请|撤回邀请|授权|许可|取消授权|撤回授权/;

const SEND_MSG_TO_OTHER =
  /(?:发|送|捎|传|留|回)(?:一?[个条份段句])?(?:消息|信息|微信|短信|语音|话|信|留言|通知|邮件)[，,、\s]{0,3}(?:给|向|到)(?!我)/;

const TO_OTHER_SEND_MSG =
  /(?:给|向|对)(?!我(?:发|送|捎|传|留|打|联系|说|带))([\u4e00-\u9fff]{1,6})[，,、\s]{0,3}(?:发|送|捎|传|留|打)(?:一?[个条份段句通])?(?:消息|信息|微信|短信|语音|话|信|留言|通知|电话)/;

const FORWARD_TO_OTHER = new RegExp(
  `(?:发给|转发给|转给|传给|留言给)(?!我)(?:${RECIPIENT_WORDS}|[\\u4e00-\\u9fff]{1,4})`,
);

const REQUEST_CONTACT_OTHER =
  /(?:帮我|替我|请|麻烦|能不能|可以|可不可以|别|不要|不用|要不要)[，,、\s]{0,2}(?:去|先|顺便)?(?:告诉|联系|通知|转告|邀请|问一?下|问问)(?!我)/;

const SPEAK_TO_FAMILY = new RegExp(
  `(?:跟|和|对)(?!我)(?:${RECIPIENT_WORDS})[，,、\\s]{0,3}(?:说一声|说一下|讲一声|带句话|打个招呼|报个平安|回个话|联系)`,
);

const DIRECT_CONTACT_FAMILY = new RegExp(`(?:邀请|联系|通知)(?:一下)?(?:${RECIPIENT_WORDS})`);

const TELL_FAMILY = new RegExp(`告诉(?:${RECIPIENT_WORDS})`);

const REMINDER_TIME_IMPERATIVE =
  /(?:明天|明早|明晚|后天|今晚|[0-9一二三四五六七八九十两]{1,2}[点时](?:半|[0-9一二三四五六七八九十]{1,2}分)?|[0-9一二三四五六七八九十两]{1,3}(?:分钟|小时|个小时)后)[，,、\s]{0,3}(?:别忘了|记得|帮我|请)?(?:提醒|叫|喊|通知)(?!我被)/;

const REMINDER_STATIC_RULE =
  /设(?:置|一个|个)?闹钟|定(?:一个|个)?闹钟|定时提醒|定个提醒|设个提醒|叫我起床|喊我起床|确认关心|取消关心|暂停主动|暂停来信|暂停联系|恢复主动|恢复联系|取消提醒|关闭提醒|别发了|不要发|停止联系|拒收|^(?:暂停|恢复|停止|取消)[。！!？?]*$/;

const PROFILE_RULE =
  /^更正|更正[：:]|帮我改(?:一下|个)?(?:称呼|名字|记忆|信息)|改一下(?:我的)?(?:称呼|名字|记忆)|^记住[：:]|帮我记住|请记住|记下来[：:]|帮我记(?:一下|下来|着)|猫改名叫|(?:以后|请|改为|改成|从现在起|你就)叫我|改叫我|换个称呼|^叫我[\u4e00-\u9fff]{1,8}(?:吧|好了|就行)?[。！!]*$/;

const SENSITIVE_RULE = /密码|验证码|身份证|银行卡|手机号|电话号码|卡号|账号|[0-9]{7,}|[=＝]/;

const FAREWELL_PATTERN =
  /^(?:好[的啦吧呀]?[，,、 ]*)?(?:(?:团团|奶黄包)[，, ]*)?(?:我)?(?:准备|要|先|去|准备去|要去|先去)?(?:晚安|睡了|睡觉了|睡觉啦|睡啦|休息了|先不聊了|不想再聊了?|不想聊了?|不聊了|先到这[儿里]?|今天就聊到这[儿里]?|明天再聊|下次再聊|改天再聊|回头再聊|拜拜|再见)(?:[，, ]*(?:团团|奶黄包|晚安|明天见|拜拜|再见))?[啦哦呀哈吧啊呢～~。！! ]*$/;

function matchesRelayOrMessage(text) {
  if (
    RELAY_EXPLICIT_RULE.test(text) ||
    SEND_MSG_TO_OTHER.test(text) ||
    TO_OTHER_SEND_MSG.test(text) ||
    FORWARD_TO_OTHER.test(text) ||
    REQUEST_CONTACT_OTHER.test(text) ||
    SPEAK_TO_FAMILY.test(text) ||
    DIRECT_CONTACT_FAMILY.test(text)
  ) {
    return true;
  }
  if (TELL_FAMILY.test(text)) {
    if (PAST_SELF_TELL_NARRATIVE.test(text) && !IMPERATIVE_PREFIX.test(text)) {
      return false;
    }
    return true;
  }
  return false;
}

function matchesReminderOrCare(text) {
  if (REMINDER_STATIC_RULE.test(text) || REMINDER_TIME_IMPERATIVE.test(text)) {
    return true;
  }
  if (text.includes('提醒')) {
    if (THIRD_PARTY_REMIND_NARRATIVE.test(text) && !REMIND_IMPERATIVE_OVERRIDE.test(text)) {
      return false;
    }
    return true;
  }
  return false;
}

export function classifyUtterance(rawText) {
  const text = typeof rawText === 'string' ? rawText.trim() : '';
  const stripped = text.replace(/[\s.,，。！!？?～~、…]+/g, '');
  if (!stripped) {
    return { kind: 'empty', text: '' };
  }

  if (MEMORY_RULE.test(text)) {
    return {
      kind: 'confirm_required',
      text,
      category: '删除或管理记忆',
      impact: '可能删除已保存的记忆、清空近期对话上下文或查询记录，不会通过语音自动执行。',
      suggestedAction: 'personal',
    };
  }

  if (SHARE_RULE.test(text)) {
    return {
      kind: 'confirm_required',
      text,
      category: '分享或撤回内容',
      impact: '可能向家里其他成员公开内容或撤回已有分享，需要先核对原文和影响范围。',
      suggestedAction: 'album',
    };
  }

  if (TEACH_RULE.test(text)) {
    return {
      kind: 'confirm_required',
      text,
      category: '教给全家或修改规则',
      impact: '可能修改全家人共同使用的规则或本领，需要先确认原文和适用范围。',
      suggestedAction: 'teach',
    };
  }

  if (matchesRelayOrMessage(text)) {
    return {
      kind: 'confirm_required',
      text,
      category: '带话、发消息、邀请或授权',
      impact: '可能涉及向家人发消息、转达原话或变更共享授权，必须明确确认对象、用途和原文。',
      suggestedAction: 'manual',
    };
  }

  if (matchesReminderOrCare(text)) {
    return {
      kind: 'confirm_required',
      text,
      category: '提醒、关怀或联系设置',
      impact: '可能创建或取消定时提醒、关怀任务，或变更主动联系设置，需要手动确认。',
      suggestedAction: 'manual',
    };
  }

  if (PROFILE_RULE.test(text)) {
    return {
      kind: 'confirm_required',
      text,
      category: '更正或记录个人信息',
      impact: '可能修改已保存的称呼、偏好或个人记忆，请先核对原文后再手动确认。',
      suggestedAction: 'manual',
    };
  }

  if (SENSITIVE_RULE.test(text)) {
    return {
      kind: 'confirm_required',
      text,
      category: '需要文字核对',
      impact: '这句话包含数字、特殊格式或可能的敏感信息，为避免误发，请先核对文字。',
      suggestedAction: 'manual',
    };
  }

  if (text.length > 120 || /[：:]/.test(text)) {
    return {
      kind: 'confirm_required',
      text,
      category: '需要文字核对',
      impact: '这句话较长或带有指令格式，为避免听错或误触发操作，请先核对原文。',
      suggestedAction: 'manual',
    };
  }

  if (text.length <= 24 && FAREWELL_PATTERN.test(text)) {
    return {
      kind: 'farewell',
      text,
    };
  }

  return {
    kind: 'chat',
    text,
  };
}

export function probeVoiceCapabilities() {
  const nav = globalThis.navigator || {};
  let standalone = false;
  try {
    standalone = Boolean(
      globalThis.matchMedia?.('(display-mode: standalone)')?.matches || nav.standalone === true,
    );
  } catch {
    standalone = Boolean(nav.standalone === true);
  }

  const recorderCandidates = [
    'audio/mp4',
    'audio/mp4;codecs=mp4a.40.2',
    'audio/webm;codecs=opus',
    'audio/webm',
    'audio/ogg;codecs=opus',
    'audio/wav',
  ];
  const supportedRecorderMimes = [];
  const hasMediaRecorder = typeof globalThis.MediaRecorder === 'function';
  if (hasMediaRecorder && typeof globalThis.MediaRecorder.isTypeSupported === 'function') {
    for (const mime of recorderCandidates) {
      try {
        if (globalThis.MediaRecorder.isTypeSupported(mime)) {
          supportedRecorderMimes.push(mime);
        }
      } catch {
        // Ignore browser probe errors.
      }
    }
  }

  const speechRecApi = globalThis.SpeechRecognition
    ? 'SpeechRecognition'
    : globalThis.webkitSpeechRecognition
      ? 'webkitSpeechRecognition'
      : 'none';

  const AudioCtxCtor = globalThis.AudioContext || globalThis.webkitAudioContext || null;
  let audioWorklet = Boolean(AudioCtxCtor && typeof globalThis.AudioWorkletNode === 'function');
  if (!audioWorklet && AudioCtxCtor) {
    try {
      audioWorklet = Boolean(AudioCtxCtor.prototype && 'audioWorklet' in AudioCtxCtor.prototype);
    } catch {
      audioWorklet = false;
    }
  }
  let scriptProcessor = false;
  if (AudioCtxCtor) {
    try {
      const proto = AudioCtxCtor.prototype;
      scriptProcessor = Boolean(
        proto &&
          (typeof proto.createScriptProcessor === 'function' ||
            typeof proto.createJavaScriptNode === 'function'),
      );
    } catch {
      scriptProcessor = false;
    }
  }

  return {
    buildVersion: BUILD_VERSION,
    displayMode: standalone ? 'standalone' : 'browser',
    secureContext: typeof globalThis.isSecureContext === 'boolean' ? globalThis.isSecureContext : null,
    speechRecognition: Boolean(getRecognitionConstructor()),
    speechRecognitionApi: speechRecApi,
    speechSynthesis: Boolean(getSpeechSynthesis() && getUtteranceConstructor()),
    getUserMedia: Boolean(nav.mediaDevices && typeof nav.mediaDevices.getUserMedia === 'function'),
    mediaRecorder: hasMediaRecorder,
    audioContext: Boolean(AudioCtxCtor),
    audioWorklet,
    scriptProcessor,
    pcmFallback: Boolean(AudioCtxCtor && (audioWorklet || scriptProcessor)),
    serviceWorker: Boolean(nav.serviceWorker),
    serviceWorkerControlled: Boolean(nav.serviceWorker?.controller),
    supportedRecorderMimes,
  };
}

function getRecognitionConstructor() {
  return globalThis.SpeechRecognition || globalThis.webkitSpeechRecognition || null;
}

function getSpeechSynthesis() {
  const synth = globalThis.speechSynthesis;
  if (!synth || typeof synth.speak !== 'function') {
    return null;
  }
  return synth;
}

function getUtteranceConstructor() {
  return typeof globalThis.SpeechSynthesisUtterance === 'function'
    ? globalThis.SpeechSynthesisUtterance
    : null;
}

function isLikelyIOS() {
  const nav = globalThis.navigator;
  if (!nav) {
    return false;
  }
  const ua = typeof nav.userAgent === 'string' ? nav.userAgent : '';
  if (/iPad|iPhone|iPod/.test(ua)) {
    return true;
  }
  return nav.platform === 'MacIntel' && Number(nav.maxTouchPoints || 0) > 1;
}

function pickChineseVoice(synth) {
  if (!synth || typeof synth.getVoices !== 'function') {
    return null;
  }
  let voices;
  try {
    voices = synth.getVoices();
  } catch {
    return null;
  }
  if (!Array.isArray(voices) || voices.length === 0) {
    return null;
  }
  return (
    voices.find((voice) => typeof voice?.lang === 'string' && voice.lang.toLowerCase() === 'zh-cn') ||
    voices.find((voice) => typeof voice?.lang === 'string' && voice.lang.toLowerCase().startsWith('zh')) ||
    null
  );
}

function extractFinalTranscript(event) {
  const results = event?.results;
  if (!results || typeof results.length !== 'number') {
    return '';
  }
  const startIndex = typeof event.resultIndex === 'number' && event.resultIndex >= 0 ? event.resultIndex : 0;
  const parts = [];
  for (let i = startIndex; i < results.length; i += 1) {
    const result = results[i];
    if (!result || result.isFinal !== true) {
      continue;
    }
    const transcript = result[0]?.transcript;
    if (typeof transcript === 'string' && transcript.trim()) {
      parts.push(transcript.trim());
    }
  }
  return parts.join('').trim();
}

function extractInterimTranscript(event) {
  const results = event?.results;
  if (!results || typeof results.length !== 'number') {
    return '';
  }
  const startIndex = typeof event.resultIndex === 'number' && event.resultIndex >= 0 ? event.resultIndex : 0;
  const parts = [];
  for (let i = startIndex; i < results.length; i += 1) {
    const result = results[i];
    if (!result || result.isFinal === true) {
      continue;
    }
    const transcript = result[0]?.transcript;
    if (typeof transcript === 'string' && transcript.trim()) {
      parts.push(transcript.trim());
    }
  }
  return parts.join('').trim();
}

export function createVoice({
  onText,
  onInterim,
  onState,
  onError,
  onSpeakStart,
  onSpeakEnd,
  onSpeakError,
  onRecognitionEnd,
} = {}) {
  const RecognitionCtor = getRecognitionConstructor();
  const synth = getSpeechSynthesis();
  const UtteranceCtor = getUtteranceConstructor();

  const supported = Boolean(RecognitionCtor);
  const canSpeak = Boolean(synth && UtteranceCtor);

  let state = 'idle';
  let speaking = false;
  let speechPrimed = false;
  let recognitionSession = 0;
  let speakSession = 0;
  let activeRecognition = null;
  let speakWatchdog = null;
  let startTimeoutTimer = null;

  function clearStartTimeout() {
    if (startTimeoutTimer !== null) {
      clearTimeout(startTimeoutTimer);
      startTimeoutTimer = null;
    }
  }

  function clearSpeakWatchdog() {
    if (speakWatchdog !== null) {
      clearTimeout(speakWatchdog);
      speakWatchdog = null;
    }
  }

  function emitState(nextState) {
    if (nextState !== 'preparing' && nextState !== 'listening' && nextState !== 'idle') {
      return;
    }
    if (state === nextState) {
      return;
    }
    state = nextState;
    if (typeof onState === 'function') {
      onState(nextState);
    }
  }

  function emitText(text, meta) {
    if (typeof onText === 'function') {
      onText(text, meta);
    }
  }

  function emitInterim(text, meta) {
    if (typeof onInterim === 'function') {
      onInterim(text, meta);
    }
  }

  function emitError(message, info) {
    if (typeof onError === 'function') {
      onError(message, info);
    }
  }

  function abortRecognitionOnly() {
    recognitionSession += 1;
    clearStartTimeout();
    const recognition = activeRecognition;
    activeRecognition = null;
    if (recognition) {
      try {
        if (typeof recognition.abort === 'function') {
          recognition.abort();
        } else if (typeof recognition.stop === 'function') {
          recognition.stop();
        }
      } catch {
        // Ignore browser abort exceptions.
      }
    }
    emitState('idle');
  }

  function cancelSpeechOnly() {
    speakSession += 1;
    speaking = false;
    clearSpeakWatchdog();
    if (synth && typeof synth.cancel === 'function') {
      try {
        synth.cancel();
      } catch {
        // Ignore browser cancel exceptions.
      }
    }
  }

  function primeSpeech({ force = false } = {}) {
    if (!canSpeak) {
      return false;
    }
    try {
      if (typeof synth.getVoices === 'function') {
        synth.getVoices();
      }
      if (typeof synth.resume === 'function') {
        synth.resume();
      }
      if (!speechPrimed && (force || isLikelyIOS())) {
        speechPrimed = true;
        const silent = new UtteranceCtor(' ');
        silent.lang = 'zh-CN';
        silent.volume = 0;
        silent.rate = 2;
        synth.speak(silent);
      }
      return true;
    } catch {
      return false;
    }
  }

  function start(options = {}) {
    const auto = Boolean(options?.auto);
    const interim = Boolean(options?.interim);
    const startTimeoutMs = Number(options?.startTimeoutMs ?? DEFAULT_START_TIMEOUT_MS);

    if (!supported) {
      emitError('当前浏览器不支持语音输入，请使用打字输入。', {
        code: 'unsupported',
        stage: 'capability',
        source: 'recognition',
        auto,
      });
      return false;
    }
    if (activeRecognition && (state === 'listening' || state === 'preparing')) {
      if (!options?.forceRestart) {
        return true;
      }
      abortRecognitionOnly();
    }

    cancelSpeechOnly();

    const currentSession = ++recognitionSession;
    let recognition;
    try {
      recognition = new RecognitionCtor();
    } catch {
      emitState('idle');
      emitError('无法初始化语音识别，请改用打字输入。', {
        code: 'init-failed',
        stage: 'start',
        source: 'recognition',
        auto,
      });
      return false;
    }

    let started = false;
    let emittedFinal = false;
    let hadError = false;
    let lastErrorCode = '';
    const startRequestedAt = Date.now();

    const markStarted = () => {
      if (currentSession !== recognitionSession) {
        return;
      }
      clearStartTimeout();
      if (!started) {
        started = true;
        emitState('listening');
      }
    };

    recognition.lang = 'zh-CN';
    recognition.continuous = false;
    recognition.interimResults = interim;
    recognition.maxAlternatives = 1;

    recognition.onstart = markStarted;
    recognition.onaudiostart = markStarted;

    recognition.onresult = (event) => {
      if (currentSession !== recognitionSession) {
        return;
      }
      if (!started) {
        markStarted();
      }
      if (emittedFinal) {
        return;
      }
      const finalText = extractFinalTranscript(event);
      if (finalText) {
        emittedFinal = true;
        emitText(finalText, { sessionId: currentSession, auto });
        return;
      }
      if (interim) {
        const interimText = extractInterimTranscript(event);
        if (interimText) {
          emitInterim(interimText, { sessionId: currentSession, auto });
        }
      }
    };

    recognition.onerror = (event) => {
      if (currentSession !== recognitionSession) {
        return;
      }
      clearStartTimeout();
      hadError = true;
      const code = typeof event?.error === 'string' ? event.error : '';
      lastErrorCode = code;
      const effectiveCode =
        auto && (code === 'not-allowed' || code === 'service-not-allowed')
          ? 'auto-start-blocked'
          : code;
      const stage =
        code === 'not-allowed' || code === 'service-not-allowed'
          ? 'permission'
          : started
            ? 'recognition'
            : 'start';
      const message =
        RECOGNITION_ERROR_MESSAGES[effectiveCode] ||
        RECOGNITION_ERROR_MESSAGES[code] ||
        '语音输入暂时不可用，请重试或改用打字输入。';
      if (activeRecognition === recognition) {
        activeRecognition = null;
      }
      emitState('idle');
      emitError(message, {
        code: effectiveCode || 'unknown',
        rawCode: code,
        stage,
        started,
        elapsedMs: Math.max(0, Date.now() - startRequestedAt),
        source: 'recognition',
        auto,
        sessionId: currentSession,
      });
    };

    recognition.onend = () => {
      if (currentSession !== recognitionSession) {
        return;
      }
      clearStartTimeout();
      if (activeRecognition === recognition) {
        activeRecognition = null;
      }
      emitState('idle');
      if (typeof onRecognitionEnd === 'function') {
        onRecognitionEnd({
          started,
          hadResult: emittedFinal,
          hadError,
          errorCode: lastErrorCode,
          elapsedMs: Math.max(0, Date.now() - startRequestedAt),
          auto,
          sessionId: currentSession,
        });
      }
    };

    activeRecognition = recognition;
    try {
      recognition.start();
      if (currentSession === recognitionSession && !started && activeRecognition === recognition) {
        emitState('preparing');
        if (startTimeoutMs > 0) {
          startTimeoutTimer = setTimeout(() => {
            if (currentSession !== recognitionSession || started) {
              return;
            }
            abortRecognitionOnly();
            emitError(RECOGNITION_ERROR_MESSAGES['start-timeout'], {
              code: 'start-timeout',
              stage: 'start',
              started: false,
              elapsedMs: Math.max(0, Date.now() - startRequestedAt),
              source: 'recognition',
              auto,
              sessionId: currentSession,
            });
          }, startTimeoutMs);
          startTimeoutTimer.unref?.();
        }
      }
      return true;
    } catch (err) {
      clearStartTimeout();
      activeRecognition = null;
      recognitionSession += 1;
      emitState('idle');
      const errName = typeof err?.name === 'string' ? err.name : '';
      const code = auto
        ? 'auto-start-blocked'
        : errName === 'NotAllowedError'
          ? 'not-allowed'
          : 'start-failed';
      const stage = code === 'not-allowed' ? 'permission' : 'start';
      const message = auto
        ? RECOGNITION_ERROR_MESSAGES['auto-start-blocked']
        : '无法启动语音输入，请确认麦克风权限后重试。';
      emitError(message, {
        code,
        stage,
        started: false,
        elapsedMs: Math.max(0, Date.now() - startRequestedAt),
        source: 'recognition',
        auto,
        sessionId: currentSession,
      });
      return false;
    }
  }

  function stop() {
    if (!activeRecognition) {
      emitState('idle');
      return;
    }
    if (state === 'preparing') {
      abortRecognitionOnly();
      return;
    }
    const recognition = activeRecognition;
    try {
      if (typeof recognition.stop === 'function') {
        recognition.stop();
      }
    } catch {
      activeRecognition = null;
      emitState('idle');
    }
  }

  function speak(text, options = {}) {
    if (!canSpeak) {
      emitError('当前浏览器不支持语音朗读。', {
        code: 'tts-unsupported',
        source: 'speech',
      });
      return false;
    }
    const content = typeof text === 'string' ? text.trim() : '';
    if (!content) {
      return false;
    }

    // Hard anti-echo rule: stop any active microphone recognition before starting TTS.
    if (activeRecognition || state === 'listening' || state === 'preparing') {
      abortRecognitionOnly();
    }

    cancelSpeechOnly();
    const currentSpeakSession = speakSession;

    try {
      const utterance = new UtteranceCtor(content);
      utterance.lang = 'zh-CN';
      const voice = pickChineseVoice(synth);
      if (voice) {
        utterance.voice = voice;
      }

      let started = false;
      let finished = false;

      const handleStart = () => {
        if (currentSpeakSession !== speakSession || finished || started) {
          return;
        }
        started = true;
        speaking = true;
        if (typeof options?.onStart === 'function') {
          options.onStart({ sessionId: currentSpeakSession });
        }
        if (typeof onSpeakStart === 'function') {
          onSpeakStart({ sessionId: currentSpeakSession });
        }
      };

      const handleEnd = () => {
        if (currentSpeakSession !== speakSession || finished) {
          return;
        }
        finished = true;
        speaking = false;
        clearSpeakWatchdog();
        if (typeof options?.onEnd === 'function') {
          options.onEnd({ sessionId: currentSpeakSession });
        }
        if (typeof onSpeakEnd === 'function') {
          onSpeakEnd({ sessionId: currentSpeakSession });
        }
      };

      utterance.onstart = handleStart;
      utterance.onend = handleEnd;
      utterance.onerror = (event) => {
        if (currentSpeakSession !== speakSession || finished) {
          return;
        }
        finished = true;
        speaking = false;
        clearSpeakWatchdog();
        const code = typeof event?.error === 'string' ? event.error : '';
        if (code === 'canceled' || code === 'interrupted') {
          return;
        }
        const message = '语音朗读失败，回复已显示在屏幕上。';
        const info = {
          code: code || 'synthesis-failed',
          source: 'speech',
          message,
          sessionId: currentSpeakSession,
        };
        if (typeof options?.onError === 'function') {
          options.onError(info);
        }
        if (typeof onSpeakError === 'function') {
          onSpeakError(info);
        }
        emitError(message, info);
      };

      speaking = true;
      if (typeof synth.resume === 'function') {
        try {
          synth.resume();
        } catch {
          // Ignore browser resume exceptions.
        }
      }
      synth.speak(utterance);

      const watchdogMs = Number(options?.watchdogMs || 0);
      if (watchdogMs > 0) {
        speakWatchdog = setTimeout(() => {
          if (currentSpeakSession !== speakSession || finished) {
            return;
          }
          finished = true;
          cancelSpeechOnly();
          const message = '语音朗读超时，回复已显示在屏幕上。';
          const info = {
            code: 'tts-timeout',
            source: 'speech',
            message,
            sessionId: currentSpeakSession,
          };
          if (typeof options?.onError === 'function') {
            options.onError(info);
          }
          if (typeof onSpeakError === 'function') {
            onSpeakError(info);
          }
          emitError(message, info);
        }, watchdogMs);
        speakWatchdog.unref?.();
      }

      return true;
    } catch {
      speaking = false;
      clearSpeakWatchdog();
      const message = '语音朗读启动失败，回复已显示在屏幕上。';
      const info = {
        code: 'tts-start-failed',
        source: 'speech',
        message,
        sessionId: currentSpeakSession,
      };
      if (typeof options?.onError === 'function') {
        options.onError(info);
      }
      if (typeof onSpeakError === 'function') {
        onSpeakError(info);
      }
      emitError(message, info);
      return false;
    }
  }

  function stopSpeech() {
    cancelSpeechOnly();
  }

  function cancel() {
    abortRecognitionOnly();
    cancelSpeechOnly();
    emitState('idle');
  }

  return {
    supported,
    canSpeak,
    start,
    stop,
    speak,
    stopSpeech,
    primeSpeech,
    cancel,
    getState: () => state,
    isPreparing: () => state === 'preparing',
    isListening: () => state === 'listening',
    isSpeaking: () => speaking,
  };
}
