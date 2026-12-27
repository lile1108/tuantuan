# 奶黄包移动 App · 第一版

本轮负责人新增移动端 PWA，保留微信 ClawBot。项目根目录原有仅微信的限制对此任务更新。PRD 与微信契约保持原样。先跑独立虚构家庭，绝不把演示切换成员接到微信库。

| 负责人 | 文件范围 | 交付与验收 |
| --- | --- | --- |
| Codex | backend/、app/ 除下行文件外 | 小屋互动、输入与回复、成长、家庭、回忆。复用后端处理回合，按本人过滤，三人演示、授权与撤回。跑回归与浏览器检查。 |
| 反重力 | 仅 app/voice.js、app/sw.js、app/manifest.webmanifest、app/voice.test.mjs、app/VOICE.md | 语音输入与朗读、可安装配置、静态缓存。测试并记录限制，不接微信。 |

同源根路径服务。HTML 用 module 引入 /voice.js，导出 createVoice({onText,onState,onError})，返回 {supported,canSpeak,start,stop,speak,cancel}。supported 与 canSpeak 为布尔值，onState 收 'listening' 或 'idle'；onText 只回传最终中文字符串，不自动提交，onError 返回中文提示。cancel 终止录音和朗读且丢弃晚到结果。预缓存 /、/style.css、/main.js、/voice.js、/room.svg、/icon-192.png、/icon-512.png、/manifest.webmanifest。只缓存白名单静态资源，严禁缓存 API。由 main.js 注册 SW。图标由 Codex 提供。主题色 #245c51，背景 #fff9ed。

设计草图

    头像与角色                 声音
          一句对话
       窗边的小屋和奶黄包
    打字     按钮说话     消息
    小屋    成长    家庭    回忆

采用松绿 #245c51、蛋黄 #ffc44e、桃红 #ed8364、杏白 #fff9ed、深棕 #473628。系统中文黑体，问候与主控居中，记录左对齐。把常规聊天列表收进抽屉，首屏留给可触摸的角色。家庭故事只展示主动分享的片段，成长按授权教学汇总。
