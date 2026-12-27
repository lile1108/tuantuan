# 奶黄包 PWA 语音与离线配置说明

本目录中的语音、录音与离线核心文件：

- `app/recorder.js`：V1 真实麦克风录音引擎（`getUserMedia` + `MediaRecorder` + Web Audio 真实音量监测 + 全路径资源释放）。
- `app/recorder.test.mjs`：录音引擎离线 Node 单测（7 项）。
- `app/voice_player.js`：V4 服务端 TTS 音频 Blob 播放、Web Audio 真实音量包络口型驱动（`--mouth-open`）与自动播放兜底。
- `app/hat_studio.js` / `app/hat_studio.test.mjs`：B1 手绘帽子试戴画布、SVG 安全渲染与角色隔离 IndexedDB 存储（12 项单测）。
- `app/family_features.js`：B2–D1 家庭共创、喂养与声音照片、时空口袋、跨时空合影、词典与安静陪伴交互模块。
- `app/voice.js`：浏览器语音输入（Web Speech API，V1 起退居可开关实验回退）、语音朗读（SpeechSynthesis）、能力探测与确定性口语指令拦截封装。
- `app/sw.js`：仅缓存白名单静态资源的 Service Worker，严禁缓存任何 API、音频与图片作品数据。
- `app/manifest.webmanifest`：PWA 安装清单（主题色 `#245c51`，背景 `#fff9ed`）。
- `app/voice.test.mjs`：Node.js 原生离线单测（15 项，不联网、不启服务、不接微信）。
- `app/VOICE.md`：本说明与离线测试记录。

## 1. `/voice.js` 接口约定（兼容单轮并扩展 A1 连续对话）

页面以 ES Module 引入 `/voice.js`：

```js
import {
  BUILD_VERSION,
  VOICE_STATES,
  classifyUtterance,
  createVoice,
  probeVoiceCapabilities,
} from '/voice.js';

const voice = createVoice({
  onText(text, meta) {
    // 仅回传最终中文字符串（已 trim），同一识别回合内去重不重复提交
  },
  onInterim(text, meta) {
    // 可选：仅当 start({ interim: true }) 时回调实时中间识别文本
  },
  onState(state) {
    // 底层识别状态回调 'preparing'、'listening' 或 'idle'
  },
  onError(message, info) {
    // 返回中文提示，不抛出未捕获异常；info 携带 { code, stage, source, auto, started, elapsedMs }
  },
  onSpeakStart(meta) {},
  onSpeakEnd(meta) {},
  onSpeakError(info) {},
  onRecognitionEnd(info) {},
});
```

返回值：`{ supported, canSpeak, start, stop, speak, stopSpeech, primeSpeech, cancel, getState, isPreparing, isListening, isSpeaking }`

- 保持对原有 `createVoice({ onText, onState, onError })` 与 `{ supported, canSpeak, start, stop, speak, cancel }` 的完全兼容。
- `start(options)`：默认 `zh-CN`、`continuous = false`、`interimResults = false`（传 `{ interim: true }` 时开启中间预览）；若 `onstart` 未同步触发则先进入 `preparing` 并启动可配置 `startTimeoutMs`（默认 `4500ms`）超时监控，仅在收到 `onstart`/`onaudiostart` 真实信号后进入 `listening`；开始前自动停止正在播放的朗读；单录音器约束与同回合最终结果去重；`{ auto: true }` 被浏览器拒绝时映射为 `auto-start-blocked`。
- `probeVoiceCapabilities()`：纯探测 `BUILD_VERSION`、浏览/主屏幕运行模式、安全上下文、语音与录音 API 可用性及 `MediaRecorder.isTypeSupported` 支持列表，不写存储、不记录文本。
- `speak(text, options)`：**硬防回声**——启动朗读前先中止仍在准备或运行的语音识别，取消旧朗读后以 `zh-CN` 朗读非空文本；支持 `onStart`、`onEnd`、`onError` 与可选 `watchdogMs` 超时保护（防止 iOS Safari 漏发 `onend`）。
- `stopSpeech()`：仅中断当前朗读并递增朗读令牌，丢弃旧朗读晚到的 `onend`/`onerror`（供打断回复使用）。
- `primeSpeech()`：在用户手势中预热 iOS Safari/PWA 的 `speechSynthesis`。
- `classifyUtterance(text)`：与后端 `backend/voice_guard.py` 对齐的确定性前置分类器，将语音文本分为 `empty`、`chat`、`farewell` 与 `confirm_required`（覆盖口语发消息、替人/定时提醒、删除、分享、教学、带话、授权、更正、敏感数字、指令格式与超长文本，同时保留「爸爸给我发了个消息」「奶奶昨天提醒我带伞了」等日常叙述）。

## 2. `/sw.js` 与 `/manifest.webmanifest`

- 由 `main.js` 注册 `/sw.js`（同源根路径 `/`）并检查更新。
- 预缓存白名单严格限定为 12 个静态路径：
  `/`, `/style.css`, `/main.js`, `/voice.js`, `/recorder.js`, `/voice_player.js`, `/hat_studio.js`, `/family_features.js`, `/room.svg`, `/icon-192.png`, `/icon-512.png`, `/manifest.webmanifest`。
- 缓存版本已升级至 `naihuangbao-static-v10`（构建版本 `2026.12.26-v10-b`，保留 `naihuangbao-static-` 前缀以自动清理旧缓存），激活时**仅**清理 `naihuangbao-static-` 前缀的旧缓存，不删除同源无关缓存；离线回退严格命中当前版本缓存；`/api/*`、非白名单路径、带查询参数请求、非 `GET` 请求和跨域请求均不拦截、不写入缓存。
- `manifest.webmanifest`：`name` / `short_name` 已更新为 `"团团"`，`start_url` 与 `scope` 均为 `/`，`display: "standalone"`，`theme_color: "#245c51"`，`background_color: "#fff9ed"`。

## 3. 离线测试命令与实际结果

测试环境：Windows PowerShell，Node.js `v24.13.0`（离线、无网络、无本地服务、无微信连接）。

```powershell
node --test app/voice.test.mjs app/recorder.test.mjs app/hat_studio.test.mjs
```

最新结果（第二阶段 B 版 `v10-b`，全部为离线模拟测试通过）：

- 通过 34 / 34，失败 0（`voice.test.mjs` 15 项 + `recorder.test.mjs` 7 项 + `hat_studio.test.mjs` 12 项：覆盖口语指令拦截、异步准备/超时、能力探测、`v1`..`v9` → `v10` 12 项白名单升级、`团团` 清单校验、真实录音生命周期与释放、手绘帽子安全清洗/SVG 渲染/角色隔离 IndexedDB 存储）。
- 完整端到端模拟浏览器验证与交付验收记录见 [app/STATUS.md](STATUS.md) 与 [docs/06-最终交付与验收.md](../docs/06-最终交付与验收.md)。

历史基线结果（初版单轮语音，保留供对照）：

- 通过 7 / 7，失败 0：
  1. 无浏览器语音 API 时 `supported === false`、`canSpeak === false`，`start`/`speak` 返回中文错误提示，`stop`/`cancel` 安全空操作。
  2. `webkitSpeechRecognition` 回退识别可用，强制 `zh-CN` / `continuous=false` / `interimResults=false`，过滤非最终结果，仅通过 `onText` 回传最终中文文本，`stop()` 后正常收尾到 `'idle'`。
  3. `cancel()` 立即中止录音与朗读、切回 `'idle'`，并丢弃晚到的 `onresult`、`onerror`、`onend` 及朗读错误。
  4. 识别错误（如 `not-allowed`、`network`）映射为中文提示并恢复 `'idle'`。
  5. `speak()` 忽略空白文本，新朗读前取消旧朗读并优先选择 `zh-CN` 语音。
  6. `sw.js` 在模拟 Service Worker 环境中精确预缓存 8 个白名单路径、激活时清理旧缓存、离线命中静态缓存，且不拦截、不缓存 `/api/*`、非白名单、带 query、POST 及跨域请求。
  7. `manifest.webmanifest` 字段、颜色与图标路径符合约定。

## 4. 已知限制与未验证项

- **仅完成离线模拟验证**：尚未在真实移动浏览器（iOS Safari、Android Chrome、桌面 Chromium）及真实 HTTPS / `localhost` 环境下实测麦克风录音、中文识别准确度、TTS 朗读音色与 PWA 安装弹窗。
- **HTTPS / 安全上下文限制**：浏览器要求在 `https://` 或 `http://localhost` 下才允许调用麦克风与注册 Service Worker；局域网纯 HTTP IP 访问通常会禁用两者。
- **浏览器兼容性差异**：
  - Firefox 默认不支持 Web Speech `SpeechRecognition`，`supported` 会返回 `false`，页面需保留打字输入。
  - iOS Safari / 部分 Android WebView（含微信内置浏览器）对 `SpeechRecognition` 与自动 `speechSynthesis.speak()` 存在用户手势触发限制或系统级禁用，需在用户点击后触发。
  - 部分 Chromium 内核浏览器依赖在线语音识别服务，完全断网时 `SpeechRecognition` 会触发 `network` 错误（已映射为中文提示并引导改用打字输入）。
- **待与 Codex 侧联调验证项**：`main.js` 注册 `/sw.js`、`index.html` 引入 `/manifest.webmanifest` 与 `/voice.js`、图标文件 `/icon-192.png` 与 `/icon-512.png` 实际存在时的浏览器安装检查与离线刷新验证。
