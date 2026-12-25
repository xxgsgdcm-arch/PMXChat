# PMXChat ✦ 给 AI 一个会说话、会跳舞的 3D 身体

从零手写的 **PMX / VMD 虚拟角色 AI 聊天软件**：用 three.js 渲染 MMD 模型（`.pmx` / `.pmd`），播放 `.vmd` 动作，驱动表情 morph 与口型；对话端既可直连任何 **OpenAI 兼容 API**（DeepSeek / OpenAI / SiliconFlow / OpenRouter / Ollama …），也可以作为 **OneBot v11 实现端接入 AstrBot**；语音端支持 **Edge TTS / Windows SAPI / OpenAI 兼容 TTS** 朗读、**浏览器语音识别 / Whisper 兼容 ASR** 语音输入，全链路流式实时对话；还支持**摄像头人脸跟随**（角色抬头 + 眼球看向镜头里的你）、**摸摸头互动**、**久未说话主动搭话**。

![主界面](docs/screenshots/main.png)

## 特性

- **模型**：PMX / PMD（three@0.169 `MMDLoader` + `MMDAnimationHelper`），自动居中、自动取景、材质/贴图自动加载
- **动作**：
  - **自然待机**：任何标准 MMD 模型载入后自动把 A-pose 的双臂放成自然下垂，叠加呼吸、重心轻摆、头部微动（解决换真实模型后站姿僵硬）
  - **9 个内置程序化动作**：`wave` 挥手 · `nod` 点头 · `shake` 摇头 · `bow` 鞠躬 · `clap` 鼓掌 · `jump` 蹦一下 · `dance` 摇摆舞 · `stretch` 伸懒腰 · `shy` 害羞（关键帧插值，任意模型可用，底部动作条直接点）
  - **自定义 VMD 动作库**：舞台右侧独立「🎞 动作库」侧栏，放 `assets/motions/*.vmd`，支持上传、播放、设为待机循环（↻）、删除（🗑）
  - 待机循环：不选 VMD 时只用内置自然待机；选定某个 VMD 后循环播放它并叠加自然呼吸
- **摸摸头互动**：对着角色头发**按住左键左右横拉**即可摸头——头部随鼠标左右轻摆（歪头 + 轻微转向 + 略微低头蹭手心，松手平滑回正），触发**开心表情**（`happy` → 笑い 等，摸头期间一直保持）并在鼠标处飘出 ❤ / 💕 爱心；鼠标移到头发上会变成小手光标。按住头发拖动时不会转动镜头（在其它位置拖动仍正常旋转视角）。可在设置 → 角色里开关
- **材质显示 / 隐藏**：舞台右侧「🎨 材质显示」面板列出当前模型全部材质，逐项开关（全部显示 / 全部隐藏），按模型分别记在浏览器 localStorage 里，下次载入自动恢复
- **自由镜头**：左键旋转 · 滚轮缩放 · 中键（或右键）平移 · **Shift + 鼠标中键拖动 = 视角横移/自由平移** · `W/A/S/D` 前后左右移动 · `Q/E` 下降/上升 · 按住 `Shift` 加速移动
- **语音输入设备**：输入框下方可选麦克风声源（Whisper 录音按所选设备采集），顶栏「🎤 麦克风」chip 一键开/关说话
- **表情、眼球与口型**：`[emotion:xxx]` 驱动 morph 表情（自动模糊匹配日/中/英 morph 名）；**字对口型**——按朗读文本逐字映射元音口型（あ/い/う/え/お，常见汉字按韵母归类、假名按行、英文按元音，标点/空白闭嘴停顿），每个字有独立的张口包络，并与 TTS 音频播放进度 + 实时 RMS 音量同步；TTS 关闭时也会按估算语速自动对口型；**眼球跟踪**——识别 `左目/右目`（或单根 `両目/目/eye`）骨骼，眼珠先于头部看向鼠标指针（±12° 左右 / ±8.5° 上下），带细微生理性眼颤；自动眨眼；头部跟随鼠标。角色设置里可分别开关「头部跟随鼠标」「眼球跟随鼠标」「字对口型」
- **摄像头人脸跟随（v9）**：用摄像头捕捉镜头里的你，让角色**抬头 + 转动眼球看向你**——头部负责大方向，眼球先一步跟上，还带细微软化与死区（人基本在正中时小抖动不带动角色），画面里没人超过 0.9 秒自动回到鼠标跟随。浏览器支持原生 `FaceDetector` 时优先用它的人脸框，否则用**本地肤色分割 + 连通域质心**（YCbCr 经典肤色区间 → 80×60 小图 4 邻域连通块 → 面积 × 居中先验² × 帧间连续性打分），纯本地画布分析、**画面不上传**。顶栏「摄像头」chip 一键开/关并实时显示「跟随中 / 寻找中… / 不可用」；角色设置里可选**摄像头设备**、调**跟随灵敏度**（0.8–3.0）并「📷 测试摄像头」；Electron 桌面版已对内置页面放行摄像头权限，浏览器里首次会弹权限提示
- **久未说话主动开口（v9）**：用户太久没说话（默认 180 秒）后，角色会**自己开口搭话**（如「在吗？怎么突然不说话了呀？」「喂——你还在吗？」）——和普通回复一样进入聊天气泡（标注「主动开口」）、按情绪标签做表情、TTS 朗读、口型同步，气泡下方会显示「主动开口」。优先让直连 LLM 按人设即兴生成一句（30 字以内），未配置直连 LLM / 请求失败 / 关闭 `useLLM` 时按顺序轮换**内置台词**（可在「设置 → 对话」里自由编辑，最多 20 句）。连续主动开口次数可设上限（默认 2 次，你回话后重新计数）；只有界面开着、角色没在生成/说话/4 秒内刚说过话时才触发，所以不会打断朗读，也不会在关窗时白白消耗次数
- **表情标签不会被朗读（v9）**：除了协议标签 `[emotion:…]` / `[action:…]`，AstrBot 侧插件（如 `private_companion`）常让 LLM 输出 `[kiss]` `【smile】` `［hug］` 这类**伪标签**——现在它们会被识别并**丢弃 / 映射成情绪**（`kiss → shy`、`hug / pat / smile / laugh → happy`、`cry / sad → sad`、`angry → angry`、`surprised / wow → surprised`、`think → think`、`wink / playful → wink`，另识别 `wave / nod / shake / bow / clap / jump / dance / stretch / shy` 等动作词），无论流式分片怎么拆开都不会进入气泡，更不会送进 TTS 被念成「kiss」；中文方括号（`[哈哈]` `[1]`）原样保留。TTS 合成前还会再做一次 `sanitizeForTts` 兜底（清掉残留标签 / Markdown 记号 / 代码块）。**BreezeBlue 等单 Key 并发 1 的服务**：OpenAI 引擎 TTS 队列自动改为 1 路串行，并对 `429 RATE_LIMITED` / 5xx / 网络错误退避重试（500ms、1200ms，最多 2 次），不再因并发 429 直接回退 Edge 导致同一段回复里「声音突然变人」
- **对话（直连）**：OpenAI 兼容 `/chat/completions` SSE 流式输出；系统提示词自动写入角色名、可用动作、可用情绪与当前模型的 morph 信息
- **动作协议**：AI 回复里的 `[action:wave]`、`[emotion:happy]` 等内联标签在流式解析中被剥离（不显示、不朗读），转成动作/表情；外部程序可通过 `POST /api/action` 驱动。详见 [docs/ACTION_PROTOCOL.md](docs/ACTION_PROTOCOL.md)
- **对话（AstrBot）**：本软件作为 OneBot v11「实现端（虚拟 QQ 账号）」，通过 WebSocket 连接 AstrBot 的 aiocqhttp 反向 WS；网页里说的话作为 QQ 消息上报给 AstrBot，AstrBot 的回复进入聊天气泡、TTS 与动作解析
- **AstrBot 响应慢优化**：WebSocket 关闭压缩（`perMessageDeflate:false`）、`TCP_NODELAY` + 15s keep-alive；断线后从 300ms 起指数退避重连（300 → 600 → 1200 → 2400 → 3000ms，原来固定 3 秒）；记录并广播 AstrBot 处理耗时 `lastLatencyMs`（日志 + 性能面板实时显示）
- **AstrBot 中转加速插件（一键添加）**：给 AstrBot 装一个小插件 `astrbot_plugin_pmxchat_bridge`（源码在 `astrbot_plugin/`）——LLM **刚生成完回复的瞬间**就由插件直接 POST 到 PMXChat 的 `/api/astrbot/relay`，绕开 OneBot 往返、AstrBot「分段回复」每段前 1.5~3.5 秒的随机等待，以及 `breeze_voice` 等插件把回复转成语音导致 PMXChat 只收到 `[语音]` 的问题（推送成功后设置 `_breeze_voice_handled`，并在**最低优先级** `on_decorating_result` 里 `stop_event()` 跳过原发送；推送失败什么都不拦，自动回退原 OneBot 流程）；只对配置的 `user_ids`（默认 `10000`）生效，不影响真实 QQ 好友；每 20 秒向 PMXChat 发心跳。设置 → AstrBot 里点 **「＋ 一键添加插件」**：自动写入插件配置（PMXChat 地址 / 用户 ID / 角色名 / 情绪表 / 动作表）→ 纯 JS 现场打 zip → 用本机 `cmd_config.json` 里的 `dashboard.jwt_secret` 签发 HS256 JWT → 调 AstrBot Dashboard `POST /api/v1/plugins/install/upload` 热安装（旧版走 `/api/plugin/install-upload`），全程不用重启；接口不可用时自动回退为复制文件到 `~/.astrbot/data/plugins/`（已装过则按名热重载）；卡片实时显示「插件在线 · 版本 · 已中转 N 次回复 · 最近 LLM 生成耗时」；中转与 OneBot 两条通道 5 秒内相同文本自动去重只播一次。点「＋ 一键添加插件」后会弹出**全屏安装加载界面**：背景是 PXC 小姐插画 `web/img/astrbot-slam.jpg`，配文「你的PMXChat正在强兼你的Astrbot」——配文逐字入场、插画缓慢推近、液态玻璃进度胶囊按阶段切换（正在打包插件文件 → 正在唤醒 AstrBot → 正在安装并热加载插件 → 等待插件心跳上线）+ 渐近进度条；完成切绿色 ✓「安装完成 · 插件已上线」/ 需重启切琥珀色「还差最后一步」/ 失败切红色并显示原因，停留一下后淡出回到插件卡片；点击任意处或按 Esc 可跳过等待（安装仍在后台继续，结果照常显示在卡片上）
- **AI 自动表情（所有接入方式）**：直连 LLM 的系统提示词强化为「自然使用情绪」——写明每种情绪（happy / sad / angry / surprised / shy / think / wink / neutral）的含义与触发场景、给出示例、要求每条回复按语境自然带 1~2 个 `[emotion:...]`；经由 AstrBot 时由中转插件在 `on_llm_request` 末尾注入同样说明；万一模型忘写标签，PMXChat 用本地情绪推断兜底（`server/emotion.mjs`：中文关键词 + emoji 打分、长词加权、同分按外显程度排序，只从配置里存在的情绪中选）——直连 / OneBot / 中转三条路径都生效，聊到开心处角色就会切到开心表情
- **TTS 低延迟管线**：回复按句切分后**句子级并发 2 路合成、严格按序号保序下发**（第 2 句先合成完也会等第 1 句先播）；首句偏长时在逗号 / 顿号处切短，先出声；Edge TTS 改为**长连接复用池**并在启动 / 保存配置时预热，省去每次合成都重新握手；同一句并发合成自动去重
- **性能自适应（新老设备差异化）**：启动自动探测 GPU 与屏幕刷新率，分 4 档——**NVIDIA 独显加速 · 高性能独显（AMD 独显 / Apple / Intel Arc）· 均衡（普通核显）· 省电（老核显 / 低配 CPU / 软件渲染）**；档位决定帧率上限（60 / 60 / 60 / 30）、像素比上限（2× / 2× / 1.35× / 1×）、抗锯齿、各向异性过滤（16× / 8× / 4× / 关闭）、粒子预算、CSS 玻璃降级；**自适应分辨率**在持续掉帧时只降内部渲染像素（每轮 −10%，最低 60%），连续 3 个窗口流畅后自动回升；切后台自动暂停渲染；按实测 rAF 刷新率（如 30Hz 远程桌面 / 省电屏）自动修正目标帧率，不会一路降到底
- **NVIDIA 独立显卡专属优化**：Electron 启动时附加 `--force_high_performance_gpu`、`--ignore-gpu-blocklist`、`--enable-gpu-rasterization`、`--enable-zero-copy`，双显卡笔记本强制走独显；检测到 NVIDIA 在用后启用**原生分辨率（最高 2× DPR）、抗锯齿、16× 各向异性过滤、完整粒子、着色器预编译**，并校验「是否真的激活了 NVIDIA」（未激活时在面板提示，不会假装已优化）
- **「性能」设置页 + HUD**：设置 → 性能 显示当前 GPU 名称 / WebGL 渲染器 / 桌面 GPU 列表 / 独显开关状态 / 实时 FPS 与渲染像素比；可切换性能模式（自动 / NVIDIA / 高性能 / 均衡 / 省电）、帧率上限（0–144）、分辨率上限（0–2.5）、自适应、切后台暂停、HUD 开关、双显卡强制独显开关，支持实时预览；舞台左上角可显示 `FPS · 档位 · 像素比 / 自适应%` HUD
- **TTS**：Edge TTS（`msedge-tts`，300+ 音色）· Windows SAPI（离线）· OpenAI 兼容 TTS，支持两种接口风格并自动识别：OpenAI 风格 `POST /audio/speech`（GPT-SoVITS / CosyVoice / IndexTTS 等）与 ElevenLabs 风格 `POST /text-to-speech/{voice}?output_format=mp3`（**BreezeBlue** 等，自动带 `xi-api-key`）。自动模式下 BreezeBlue 地址 / `voc_` 音色优先走 ElevenLabs 风格，404 等自动换另一种，不再误回退成 Edge TTS；确实回退时会 toast、试听结果和 SSE 事件里标明 `fallbackFrom / fallbackReason`
- **ASR**：浏览器原生语音识别（Edge/Chrome，零配置）或 Whisper 兼容 `/audio/transcriptions`（按按钮录音上传）
- **界面**：深色玻璃拟态单页应用，SSE 实时同步，多标签页同步；设置面板 6 个标签页；模型/动作/场景文件可在界面里上传
- **开启动画**：以应用图标（渐变圆角方块 + 白色四角星）为视觉核心，星环脉冲、四角星呼吸旋转、星光游走、光泽扫过、标题逐字入场、标语渐显、进度条 + 阶段提示，退场时舞台放大虚化 + 白闪冲屏；**背景图是看板娘「PMXChat小姐（简称 PXC小姐）」**（默认模糊 14px，可在设置里 0–40px 调节），左下角带看板娘署名；**4 种风格**（星辉极光 / 液态玻璃 / 霓虹脉冲 / 极简）· **3 档时长**（约 1.6s / 3.0s / 4.6s）· **可自定义专属标语**，点击任意处可跳过，最长 8 秒自动进入。首帧前读取本地缓存，关闭开启动画时不会闪一下
- **看板娘 PMXChat小姐（PXC小姐）**：「关于」页以她的立绘为背景（模糊 8px + 玻璃卡片透出），顶部有立绘横幅和名签，并在简介里署名；原图在 `web/img/pxc.jpg`
- **液态玻璃（Liquid Glass）**：顶栏状态胶囊、图标按钮、聊天面板（会缓慢流动的极光玻璃背景）、消息气泡、输入框、空状态卡片、设置抽屉、弹窗、Toast、舞台侧栏都带半透明折射、边缘高光、内发光与流光扫过；支持开关、玻璃模糊（0–48px）、高光强度（0–0.4）实时预览
- **舞台边缘栏自定义**：右侧「动作库 / 材质显示 / 场景」栏（`#stage-dock`）可自由换装——6 套预设主题（液态玻璃 / 午夜暗金 / 霓虹脉冲 / 落日橘粉 / 薄荷青 / 纸白高对比）、左右停靠、宽度、圆角、不透明度、背景模糊、主题色、文字颜色、紧凑模式，全部实时预览、保存即持久化
- **拆包 `.blend` 导入场景**：自研零依赖 `.blend` 解析器（`server/blend.mjs`，支持 Blender 2.8–5.x 未压缩 / gzip / zstd（含多帧连续 zstd），解析 SDNA 结构体布局，提取 Object / Mesh / Material → 生成标准 GLB），**不需要安装 Blender**；导入后场景自动居中落地、按角色高度缩放并放在角色身后，可在侧栏「🌌 场景」卡片切换 / 调缩放 / 显示隐藏 / 删除，也可在「设置 → 外观」里选择当前场景
- **零后端框架**：Node 原生 `http`，无 express，不需要编译/打包

![设置面板](docs/screenshots/settings.png)

**字对口型**（真实 TTS 播放中：逐字口型 + 字幕）+ 口型特写（你→い / 好→お / 界→あ / 标点停顿）：

![字对口型](docs/screenshots/v3-tts-speaking.png)
![口型-い](docs/screenshots/v3-lip-i.png)
![口型-お](docs/screenshots/v3-lip-o.png)
![口型-あ](docs/screenshots/v3-lip-a.png)
![口型-停顿](docs/screenshots/v3-lip-pause.png)

**眼球跟踪**（固定头部与镜头，仅眼珠随鼠标转动：居中 / 向右 / 向左 / 向上）：

![眼球-居中](docs/screenshots/v3-eyes-center.png)
![眼球-向右](docs/screenshots/v3-eyes-right.png)
![眼球-向左](docs/screenshots/v3-eyes-left.png)
![眼球-向上](docs/screenshots/v3-eyes-up.png)

![角色设置-眼球跟随与字对口型开关](docs/screenshots/v3-settings.png)

**摸摸头互动**（对着头发按住左键左右横拉 → 歪头随鼠标摆动 + 开心表情 + 飘爱心）：

![摸摸头-正脸微笑+爱心](docs/screenshots/v4-pat-happy.png)
![摸摸头-右拉](docs/screenshots/v4-pat-right.png)
![摸摸头-左拉](docs/screenshots/v4-pat-left.png)
![摸摸头-常规视角](docs/screenshots/v4-pat-normal.png)
![角色设置-摸摸头开关](docs/screenshots/v4-settings.png)

**开启动画**（基于应用图标：渐变圆角方块 + 白色四角星；星辉极光 / 液态玻璃 / 霓虹脉冲 / 极简 4 种风格，支持自定义标语）：

![开启动画-星辉极光](docs/screenshots/v5-splash-aurora.png)
![开启动画-液态玻璃](docs/screenshots/v5-splash-glass.png)
![开启动画-霓虹脉冲](docs/screenshots/v5-splash-neon.png)
![开启动画-极简](docs/screenshots/v5-splash-minimal.png)

**液态玻璃 + 外观设置**（设置 → 外观：开启动画 / 液态玻璃 / 边缘栏样式 / `.blend` 场景，全部实时预览）：

![主界面-液态玻璃](docs/screenshots/v5-main-glass.png)
![设置-外观](docs/screenshots/v5-appearance.png)
![边缘栏-霓虹预设](docs/screenshots/v5-dock-neon.png)
![边缘栏-自定义左侧+紧凑](docs/screenshots/v5-dock-custom-left.png)

**拆包 `.blend` 导入场景**（真实 11.5MB `蓝砚（参考）.blend` v3.06 zstd 压缩，242 对象 / 40426 顶点 / 11191 面 → GLB 载入舞台）：

![拆包blend场景](docs/screenshots/v5-scene-blend.png)

**看板娘 PMXChat小姐（PXC小姐）**（开启动画背景图：默认模糊 14px，可调；「关于」页背景图 + 立绘横幅 + 名签署名）：

![关于页-看板娘PMXChat小姐](docs/screenshots/v6-about.png)

**性能自适应 + NVIDIA 独显优化**（设置 → 性能：NVIDIA 独显加速 · GTX 1060 · 实时采样；舞台左上角性能 HUD）：

![设置-性能面板](docs/screenshots/v7-perf.png)
![舞台-性能HUD](docs/screenshots/v7-perf-hud.png)

**AstrBot 中转加速插件 + AI 自动表情**（设置 → AstrBot：「⚡ 中转加速插件（推荐 · 一键添加）」卡片、「＋ 一键添加插件」按钮与在线状态；第二张为模型没写情绪标签时本地推断出 `surprised` 的效果）：

![设置-AstrBot-中转加速插件](docs/screenshots/v8-astrbot.png)
![中转插件卡片](docs/screenshots/v8-bridge-card.png)
![聊天-自动表情推断](docs/screenshots/v8-infer.png)
![打包版exe冒烟-中转插件在线](docs/screenshots/v8-exe-smoke.png)

**v9：摄像头人脸跟随 · 表情标签不再被朗读 · 久未说话主动开口**（真实模型「长夜月」+ 假摄像头视频（肤色椭圆人脸在画面里左右移动）在 Electron 真机窗口实测）：

- 摄像头跟随：顶栏「摄像头：跟随中」，角色抬头 + 眼球看向镜头里的你（脸颊特写：人脸在画面一侧 → 角色朝同侧看；换到另一侧 → 头和眼珠跟着转回）
- 表情标签清洗：AstrBot 真实回复 `[kiss] 你还真是把“对呀”…[emotion:think]…[emotion:sad]…[emotion:wink]` → 气泡只有干净正文 + `shy / think / sad / wink` 情绪徽章，`[kiss]` 一个字母都不会被念出来
- 久未说话主动开口：设置 → 对话里的新卡片（沉默秒数 / 最多连续几次 / 优先 LLM / 内置台词）；沉默到期后聊天框出现带「主动开口」标注的搭话气泡 + 舞台字幕

![摄像头跟随-主界面](docs/screenshots/v9-cam-main.png)
![摄像头跟随-看向一侧](docs/screenshots/v9-cam-look-a.png)
![摄像头跟随-看向另一侧](docs/screenshots/v9-cam-look-b.png)
![角色设置-摄像头跟随](docs/screenshots/v9-cam-settings.png)
![表情标签清洗](docs/screenshots/v9-tagsclean.png)
![久未说话主动开口](docs/screenshots/v9-idle-talk.png)
![对话设置-久未说话主动开口](docs/screenshots/v9-idle-settings.png)

**v10：中转插件安装加载界面**（点「＋ 一键添加插件」后全屏展示：背景插画 `web/img/astrbot-slam.jpg`，配文「你的PMXChat正在强兼你的Astrbot」；逐字入场 + 缓慢推近的插画 + 液态玻璃进度胶囊（打包插件文件 → 唤醒 AstrBot → 安装并热加载 → 等待插件心跳上线）+ 渐近进度条；完成后切绿色 ✓ 完成态停一下再淡出；点击任意处 / Esc 可跳过等待，安装在后台继续）：

![安装加载界面-打包插件](docs/screenshots/v10-install-loading.png)
![安装加载界面-安装并热加载](docs/screenshots/v10-install-step.png)
![安装加载界面-完成态](docs/screenshots/v10-install-done.png)
![安装完成后回到插件卡片](docs/screenshots/v10-install-card.png)
![安装加载界面-需要再确认（示例）](docs/screenshots/v10-install-err.png)

## 快速开始

环境要求：**Node.js ≥ 22**（用到原生 `fetch` / `WebSocket` / `FormData`；推荐 Node 22 LTS），Edge 或 Chrome 浏览器。

```bash
cd pmxchat
npm install          # 安装 three / msedge-tts（首次需要联网）
npm start            # 启动本地服务
# 浏览器打开 http://127.0.0.1:8765
```

首次启动会自动生成 `data/config.json`（默认值）并创建 `assets/models`、`assets/motions` 等目录。

> 仓库里自带一个**测试夹具**：`assets/models/_fixture/chibi.pmx`（一个块状小人，带 11 个 morph）+ 5 个动作（`待机` `wave` `nod` `jump` `dance`）。第一次打开就会自动载入它，方便先体验；放入你自己的模型后在「设置 → 角色」里切换即可（删除 `_fixture` 目录不影响使用）。重新生成夹具：`npm run fixture`。

### 三步开始对话

1. 右上角 ⚙ → **对话** → 选「直连 LLM API」，填 API Base URL、API Key、模型名（例如 DeepSeek：`https://api.deepseek.com/v1` + `deepseek-chat`），点「测试连接」→「保存设置」
2. 在右侧输入框发一句话（或点 🎤 语音输入）
3. 角色会用 TTS 朗读回复，并按照回复里的标签做表情和动作

## 放入你自己的模型与动作

### 方式 A：直接放文件（推荐）

```
assets/
  models/
    <模型名>/
      xxx.pmx 或 xxx.pmd
      贴图.png / 贴图.tga …       ← 与 pmx 同目录（保持模型作者给的相对路径）
      xxx.vmd（可选，同目录的 VMD 不会被扫描）
  motions/
    wave.vmd
    待机.vmd
    dance.vmd
```

- 放置后在「设置 → 角色」点「刷新资源」，在下拉框里选择模型（或重启服务后自动选中第一个模型）。
- 带**子目录**的模型/动作也支持；动作名就是文件名（不含 `.vmd`）。
- 模型高度不需要手动调：加载后自动按包围盒取景，「缩放」滑条可微调整体大小（默认 1，适用于标准 MMD 模型约 20 单位高）。

### 方式 B：界面里上传

- 「设置 → 角色 → 上传模型/贴图/动作文件」：选 `.pmx/.pmd/.vmd/.png/.tga/...` 单个或批量上传
- 「上传整个模型文件夹」：选择带贴图的模型文件夹（自动带上子目录里允许类型的所有文件）

### 动作与表情怎么对应

- 动作：标签里的名字 = `assets/motions` 下 `.vmd` 文件名；`GET /api/actions` 或「设置 → 关于 → 查看动作协议」可看实时列表
- 表情：情绪键（`happy` `sad` `angry` `surprised` `shy` `think` `wink`）→ 候选 morph 名映射，可在「设置 → 角色 → 情绪映射」里改 JSON。常见 MMD 模型自带的 `笑い`、`怒り`、`照れ`、`びっくり`、`まばたき`、`あ/い/う/え/お` 等默认就能匹配
- 每个模型实际识别到了哪些 morph/口型/眨眼/情绪，日志与 `/api/modelinfo` 里都会记录

## 设置面板说明

| 标签页 | 内容 |
| --- | --- |
| **对话** | 引擎：直连 LLM API / 经由 AstrBot；API Base URL、API Key、模型名、温度、最大 Token、上下文轮数、自定义人设；测试连接；**久未说话主动开口**（开关、沉默秒数 15–3600、最多连续主动几次 1–10、优先让 LLM 生成、内置台词每行一句） |
| **语音** | 启用语音朗读；TTS 引擎与音色、语速、音调；失败回退；OpenAI 兼容 TTS 的地址/密钥/模型/音色/格式/**接口风格（自动识别 / OpenAI / ElevenLabs-BreezeBlue）**/语言代码；语音输入（浏览器识别 / Whisper 兼容 / 关闭）与 ASR 地址/密钥/模型/语言 |
| **AstrBot** | 顶部「🚀 一键接入本机 AstrBot」按钮（自动读本机配置、填参数、连接并切换对话引擎）；也可手动填反向 WS 地址（默认 `ws://127.0.0.1:6199/ws`）、Access Token、机器人 QQ 号（selfId）、用户昵称与 QQ 号、群聊模式；连接 / 断开与状态灯 |
| **角色** | 角色名；当前模型、待机动作（默认「内置自然待机」）；缩放、口型灵敏度；自动眨眼、头部跟随鼠标、**眼球跟随鼠标**、**字对口型**、**摸摸头互动**、镜头环绕、**自然待机（呼吸/微动/手臂放松）**；**摄像头人脸跟随**（开关、摄像头设备下拉、跟随灵敏度 0.8–3.0、📷 测试摄像头按钮与实时状态提示）；情绪映射 JSON；上传/刷新资源（支持直接上传 `.blend` 场景） |
| **外观** | 开启动画（开关、4 种风格、短/标准/长时长、专属标语、**背景图模糊 0–40px**、预览按钮）；液态玻璃（开关、玻璃模糊、高光强度）；舞台边缘栏样式（6 套预设、左右停靠、主题色/文字颜色、宽度、圆角、不透明度、背景模糊、紧凑模式）；3D 场景（当前场景、导入 `.blend`、缩放、显示开关）——所有外观项改动即时预览，取消/关闭恢复已保存配置 |
| **性能** | 设备与显卡卡片（GPU 名称、徽章、WebGL 渲染器、桌面 GPU 列表与使用中标记、高性能独显开关状态、实时 FPS / 目标 FPS / 渲染像素比 / 自适应倍率）与「重新检测」；性能模式（自动识别 / NVIDIA 独显加速 / 高性能独显 / 均衡 / 省电老设备）；帧率上限 0–144；分辨率上限 0–2.5；抗锯齿由档位决定；自适应分辨率、切后台暂停渲染、舞台性能 HUD、双显卡本强制高性能独显 4 个开关（改动实时预览） |
| **关于** | 看板娘 PMXChat小姐（PXC小姐）立绘横幅与名签、背景图；版本信息；`GET /api/actions` 实时结果（可用动作与情绪） |

API Key 等密钥只保存在本机 `data/config.json`；通过接口下发给前端时用 `__SECRET__` 哨兵代替，保存时自动还原，**不会**被回显。

## 直连 LLM API

任何兼容 OpenAI `/chat/completions`（`stream: true` SSE）的服务都行：

| 服务 | Base URL 示例 | 模型名示例 |
| --- | --- | --- |
| DeepSeek | `https://api.deepseek.com/v1` | `deepseek-chat` |
| OpenAI | `https://api.openai.com/v1` | `gpt-4o-mini` |
| SiliconFlow | `https://api.siliconflow.cn/v1` | `Qwen/Qwen2.5-7B-Instruct` |
| OpenRouter | `https://openrouter.ai/api/v1` | `…` |
| Ollama（本地） | `http://127.0.0.1:11434/v1` | `qwen2.5:7b` |

本地地址（`localhost` / `127.0.0.1`）可以**不填 API Key**。服务端会把系统提示词（角色规则 + 可用动作 + 可用情绪 + 当前模型 morph 信息）和最近 `contextTurns` 轮历史一起发过去。

## 接入 AstrBot（OneBot v11 反向 WebSocket）

PMXChat 在 AstrBot 眼里就是**一个 QQ 号（OneBot v11 实现端）**：网页输入框相当于用这个 QQ 号给 AstrBot 发消息，AstrBot 的回复相当于这个 QQ 号发出的消息 —— 所以 AstrBot 的 LLM、人格、插件、记忆全部原样生效，同时回复会被 PMXChat 拿去显示、朗读、做动作。

### AstrBot 侧

1. AstrBot 管理面板 → **消息平台** → 新增 **aiocqhttp（QQ 个人号 / 反向 WebSocket）**
2. 反向 WS 主机填 `127.0.0.1`，端口填 `6199`（与 PMXChat 的默认地址一致），可自行设置 Access Token，启用并保存
3. 重启/热重载 AstrBot 使适配器生效

### PMXChat 侧（推荐：一键接入）

1. 先启动本机 AstrBot（它会在 `~/.astrbot/data/cmd_config.json` 里记下 aiocqhttp 适配器的端口与 Token）
2. 「设置 → AstrBot」→ 点 **「🔍 自动检测并连接」**：软件会读取上面的配置，自动填好 WS 地址 / Token、连接，并把「对话引擎」切到 **经由 AstrBot**；进度与结果直接显示在按钮下方
3. 直接在输入框发消息或说话即可（顶栏 chip 会显示「经由 AstrBot · AstrBot 已连接」）

手动接入（找不到配置 / AstrBot 在别的机器上时）：

1. 「设置 → AstrBot」：填 WS 地址（反向 WS 地址，注意后面带 `/ws`，如 AstrBot 配置的端口是 6100 则填 `ws://127.0.0.1:6100/ws`）与 Access Token；核对 selfId / userId / 昵称；需要群聊时填群号
2. 点「保存并连接」→ 状态灯变绿「已连接」（后端也会自动把对话引擎切到经由 AstrBot）
3. 输入框发消息：客户端向 AstrBot 上报 `message` 事件（私聊为 `text` 段，群聊自动带 `@机器人` 段），AstrBot 调 `send_private_msg` / `send_group_msg` 回来的内容进入气泡 + TTS + 动作解析
4. 也可以在 QQ 里直接给这个机器人发消息 —— 只要 AstrBot 把回复发给这个虚拟账号，页面同样会显示和朗读

已实现的 OneBot v11 动作：`send_private_msg`、`send_group_msg`、`send_msg`、`get_login_info`、`get_friend_list`、`get_group_list`、`get_group_info`、`get_group_member_list`、`get_group_member_info`、`get_stranger_info`、`get_status`、`get_version_info`、`can_send_image`、`can_send_record`、`delete_msg` 等（其余返回 `failed / 1404`）。

- 连接断开后快速重连：300ms → 600ms → 1200ms → 2400ms → 3000ms 指数退避（连上即归零）；每 25 秒发送一次心跳 meta_event；WebSocket 禁用压缩并开启 `TCP_NODELAY`
- 延迟可观测：回复到达时日志打印 `AstrBot 处理耗时 X ms`，`/api/astrbot/status` 返回 `lastLatencyMs`，设置 → 性能 面板同步显示
- 想让 AstrBot 的回复也带动作/表情：直接点下面的「一键添加插件」，插件会在 AstrBot 侧自动注入表情/动作提示词（也可以手动把 [docs/ACTION_PROTOCOL.md](docs/ACTION_PROTOCOL.md) 第 8 节的提示词模板加到 AstrBot 的人格设定里）

### 中转加速插件（推荐：一键添加，回复与语音更快）

AstrBot 走 OneBot 回复慢，主要有三个原因：① OneBot 往返 + 等待插件流水线；② `platform_settings.segmented_reply` 分段回复在**每段前随机 sleep 1.5~3.5 秒**；③ `breeze_voice` 等插件把回复转成 `Record` 语音，PMXChat 只看到 `[语音]` 读不到字。中转插件把这三个问题一起解决：

1. 启动 AstrBot（本机默认 Dashboard `http://127.0.0.1:6185`，数据目录 `~/.astrbot/data/`），确保它至少启动过一次（`cmd_config.json` 里有 `dashboard.jwt_secret`）
2. PMXChat「设置 → AstrBot」→ 卡片「⚡ 中转加速插件（推荐 · 一键添加）」→ 点 **「＋ 一键添加插件」**
3. 几秒后卡片变成 **● 插件在线 · v1.0.0 · AstrBot 回复已走中转直达**，并显示「已中转 N 次回复 · 最近 LLM 生成 X ms」。之后 AstrBot 的回复会在 LLM 生成完的瞬间直达 PMXChat；日志里对应打印 `[astrbot] 中转直达回复：LLM 生成 X ms（N 字），开始语音合成`
4. 不用了可以在 AstrBot WebUI 插件页停用/卸载 `astrbot_plugin_pmxchat_bridge`（停用后自动回到 OneBot 原路径，不影响使用）

工作原理（源码 `astrbot_plugin/astrbot_plugin_pmxchat_bridge/`，配置项见 `_conf_schema.json` 与 `README.md`）：

| 钩子 / 机制 | 作用 |
| --- | --- |
| `on_llm_request`（priority `-500000`，最低） | 记录 LLM 开始时间；往 `req.system_prompt` 末尾追加「【表情与动作（PMXChat 虚拟身体）】」提示词（角色名 / 情绪含义表 / 可用动作 / 自然使用情绪规则），让 AI 自己输出 `[emotion:…]`、`[action:…]` |
| `on_llm_response`（priority `-500000`） | LLM 一完成（此时还未装饰、未分段）就把 `completion_text` POST 到 `{pmxchat_url}/api/astrbot/relay`；成功后置 `_pmxchat_bridge_sent` 与 `_breeze_voice_handled`（`breeze_voice` 会直接跳过语音转换）；错误文本（`role == "err"` 或含 `Error Type:` / `Error occurred…`）不推，交回 AstrBot 原流程 |
| `on_decorating_result`（priority `-500000`，最低） | 兜底：非 LLM 回复或上面没推成功时从 `Plain` 段取文本补推（`source="decorate"`）；已推送且 `bypass_segmented_reply=true` 时 `stop_event()` 跳过发送（= 跳过分段等待），推送失败则不拦、自动走 OneBot |
| 心跳 `hello` / `ping` | `initialize()` 发 `hello`，之后每 20 秒 `ping`，PMXChat 45 秒内有心跳即显示「在线」；`terminate()` 会取消任务并关闭 `httpx.AsyncClient`（`trust_env=False`，不走系统代理） |
| 安装流程 | `POST /api/astrbot/bridge/install`：写 `~/.astrbot/data/config/astrbot_plugin_pmxchat_bridge_config.json` → 现场打 zip → 用 `cmd_config.json` 里 `dashboard.jwt_secret` 签 HS256 JWT → `POST /api/v1/plugins/install/upload`（multipart：`file` + `ignore_version_check=true`，AstrBot 4.29+ 实际生效路径，已在 v4.29.4 实测）；失败依次尝试旧路径 `/api/plugin/install-upload` → 直接复制插件文件到 `~/.astrbot/data/plugins/astrbot_plugin_pmxchat_bridge/`（旧版已安装时再用 `/api/v1/plugins/reload` `{plugin_id}` 或 `/api/plugin/reload` `{name}` 热重载；全新复制则提示重启 AstrBot，不会触发「按名字找不到 → 重载全部插件」） |
| 去重 | PMXChat 侧：中转与 OneBot 两条通道 5 秒内收到相同文本只播一次；插件侧：`on_llm_response` 推送成功后 `on_decorating_result` 不再重复推 |

> 本机 AstrBot v4.29.4 实测：一键添加 → 插件热加载成功（`Loading plugin astrbot_plugin_pmxchat_bridge`）→ 心跳上线（`[pmxchat_bridge] 已连接 PMXChat`）→ 重载 `terminate/initialize` 均正常、日志无报错。若 AstrBot 的默认模型报 `402 Insufficient Balance`，那是模型账号余额问题，与插件无关。

## 语音（TTS / ASR）

### TTS 引擎

| 引擎 | 说明 |
| --- | --- |
| `edge`（默认） | 微软 Edge 在线 TTS，`msedge-tts` 实现，300+ 音色；「设置 → 语音」里选音色、语速、音调，点「保存并试听」可直接验证 |
| `sapi` | Windows 自带离线语音（`System.Speech`），通过 `server/scripts/sapi.ps1` 调用 `powershell.exe`，无需联网 |
| `openai` | 兼容两种风格：**OpenAI 风格** `POST {baseUrl}/audio/speech`（OpenAI TTS、GPT-SoVITS、CosyVoice、IndexTTS 等）与 **ElevenLabs / BreezeBlue 风格** `POST {baseUrl}/text-to-speech/{voice}?output_format=mp3`（请求体 `{text, model_id, language_code}`，请求头带 `Authorization: Bearer` 与 `xi-api-key`）。「接口风格」默认自动识别：地址含 `breeze.blue` 或音色以 `voc_` 开头先用 ElevenLabs 风格，否则先试 OpenAI 风格，遇 404/405/400/422 自动换另一种 |
| `off` | 关闭朗读 |

- 回复文本按句切分（遇 `。！？…` 或超过约 58 字在逗号处切），**首句过长会在逗号 / 顿号处切短**让角色更快开口；句子级并发 2 路合成、严格按序号保序下发（第 2 句先合成完也会排队等第 1 句先播）；Edge TTS 复用长连接（提前预热），同一句的并发合成请求自动合并去重
- 合成结果缓存在 `assets/cache/tts/`（同一文本/音色/引擎/参数命中缓存秒出）；缓存 URL 在 `/assets/cache/tts/…`
- 「失败自动回退」开启时，主引擎失败才会尝试其它引擎兜底；回退发生时前端会 toast 警告、`/api/tts` 响应和 `tts:ready` 事件会带 `fallbackFrom`（原引擎）与 `fallbackReason`（失败原因），「保存并试听」也会标红提示 —— 不会再悄悄换成 Edge TTS
- 输入框下方可切换**麦克风声源**（`navigator.mediaDevices.enumerateDevices()` 枚举的输入设备，选择记在 localStorage，Whisper 录音按所选 `deviceId` 采集）；顶栏「🎤 麦克风」chip 是一键开/关说话开关
- 播报时：气泡高亮、舞台下方出现字幕条、口型按字幕**逐字**变化（每个字对应あ/い/う/え/お 口型并随音频进度推进，停顿标点闭嘴）；TTS 关闭时回复说完也会自动对口型约一遍；点输入框下方的「停止说话」或发送新消息会立刻打断

### 语音输入（ASR）

- **浏览器识别**（默认）：Web Speech API，Edge/Chrome 可用，零配置，说完自动填进输入框并发送
- **Whisper 兼容**：点麦克风开始录音（浏览器 MediaRecorder → webm/ogg），再点一次结束并上传到 `POST /api/asr`，由 `asr.baseUrl` 的 `/audio/transcriptions` 转写
- 浏览器不支持识别时请切到 Whisper 兼容模式

## 对外 HTTP API

所有接口都在 `http://127.0.0.1:8765` 下，JSON 进出（除上传与 SSE）。

| 方法 | 路径 | 说明 |
| --- | --- | --- |
| GET | `/api/health` | 健康检查 |
| GET | `/api/events` | **SSE 事件流**（`hello` / `chat:*` / `tts:*` / `avatar:action` / `astrbot:status` / `astrbot:bridge` / `config:updated` / `chat:reset`） |
| GET | `/api/state` | 完整状态（脱敏配置、资源列表、AstrBot 状态、模型信息、`gpuPolicy.forceHighPerfGpu`、`idleTalk` 主动搭话快照 `{enabled,idleSeconds,maxPrompts,prompts,generating,lastSource,lastUserAt,nextPromptAt}`） |
| GET / POST | `/api/config` | 读取 / 合并保存配置（POST 为深合并 patch） |
| GET | `/api/assets` | 扫描模型、动作与场景列表（`models` / `motions` / `scenes`） |
| POST | `/api/assets/upload?dir=models\|motions&path=相对路径` | 上传文件（请求体为原始二进制） |
| POST | `/api/assets/delete` | 删除动作库里的 VMD：`{"dir":"motions","rel":"motions/xxx.vmd"}`（仅允许 motions 目录下的 `.vmd`） |
| POST | `/api/blend/import?name=文件名.blend` | **拆包 `.blend` → 场景 GLB**（请求体为 `.blend` 原始二进制，上限 1GB）；写入 `assets/scenes/<名>.glb` 与同名 `.json` 元信息，返回 `{ok, meta:{name,rel,blendVersion,stats:{objects,meshes,verts,faces,materials,lights,cameras,skipped},glbBytes,createdAt}, scene:{name,file,rel,url,…}}`；失败返回 400 `{ok:false,error}` |
| POST | `/api/scenes/delete` | 删除拆包生成的场景：`{"rel":"scenes/xxx.glb"}`（仅允许 `assets/scenes` 下的 `.glb`） |
| POST | `/api/modelinfo` | 前端回传模型解析信息（供提示词使用） |
| GET | `/api/actions` | 可用动作与情绪：`motionNames`（内置+VMD）、`builtinMotions`（内置程序化动作名与中文名）、`motions`（VMD，`source:"vmd"`）、`emotions`、`emotionsMap`、`modelInfo` |
| POST | `/api/action` | 外部驱动：`{"type":"action"\|"emotion","name":"wave"}` |
| POST | `/api/chat` | 发送一条用户消息 `{"text":"…"}`（直连模式会通过 SSE 流式返回；AstrBot 模式则上报给 AstrBot；同时重置「久未说话主动开口」的沉默计时与连续次数） |
| POST | `/api/chat/stop` | 打断当前回复 |
| POST | `/api/chat/reset` | 清空对话历史（同样重置沉默计时） |
| POST | `/api/tts` | 单独合成一句话 `{"text":"…","voice":"可选"}`；返回 `{ok,url,engine,cached?,fallbackFrom?,fallbackReason?}` |
| GET | `/api/astrbot/discover` | 自动发现本机 AstrBot（读 `~/.astrbot/data/cmd_config.json` 的 aiocqhttp 适配器并探测端口），返回 `{found,adapter,wsUrl,token,reachable,…}` |
| POST | `/api/astrbot/connect` | 连接 AstrBot，默认同时把对话引擎切到 AstrBot（body `{"switchMode":false}` 可关闭）；可空 body |
| GET | `/api/voices` | 当前引擎的可用音色（Edge / SAPI） |
| POST | `/api/asr` | 上传音频转文字（原始音频 body，`X-Audio-Mime` / `X-Audio-Name` 头） |
| POST | `/api/test/llm` | 测试 LLM 连通性（可带未保存的 `llm` 字段） |
| GET | `/api/astrbot/status` | AstrBot 连接状态（含 `lastLatencyMs`：最近一次 AstrBot 处理耗时） |
| POST | `/api/astrbot/connect` / `/disconnect` | 手动连接 / 断开 |
| POST | `/api/astrbot/relay` | **中转插件入口**（中转插件专用）：`{"event":"hello"\|"ping","plugin_version":"1.0.0"}` 心跳保活；`{"event":"reply","text":"…","source":"llm"\|"decorate","message_type":"private"\|"group","user_id":"10000","llm_started_ms":…}` 直达回复（解析标签 → 无情绪标签时本地推断兜底 → SSE `chat:*` 广播 → TTS 入队 → 5 秒内重复文本自动去重）。需带标签文本时原样传（如 `好呀！[emotion:happy][action:wave]`） |
| GET | `/api/astrbot/bridge` | 中转插件状态：`{astrbotFound, installed, installedVersion, sourceVersion, updatable, pluginDir, dashboardPort, online, lastSeen, pluginVersion, pushes, lastPushAt, lastLlmMs, lastSource, relayUrl}` |
| POST | `/api/astrbot/bridge/install` | **一键添加 / 更新中转插件**：写配置 → 打 zip → 调 AstrBot Dashboard 接口热安装 → 失败回退复制；返回 `{ok, mode:"api"\|"copied", endpoint?, reloaded?, note, online, bridge, apiError?, reloadError?}` |

## 项目结构

```
pmxchat/
├─ server/                 Node 后端（零框架）
│  ├─ index.mjs            HTTP 服务 + 全部 API + SSE 广播 + 对话流水线
│  ├─ config.mjs           默认配置、读写、密钥脱敏、情绪默认映射
│  ├─ llm.mjs              OpenAI 兼容流式对话、系统提示词、连通性测试
│  ├─ tags.mjs             动作标签流式解析、句子切分、CQ 码清洗
│  ├─ tts.mjs              Edge / SAPI / OpenAI 兼容 TTS + 缓存 + 回退
│  ├─ asr.mjs              Whisper 兼容转写
│  ├─ astrbot.mjs          OneBot v11 实现端 WebSocket 客户端 + 本机 AstrBot 自动发现（快速重连退避 / 延迟统计）
│  ├─ astrbotbridge.mjs    中转插件一键添加：定位 AstrBot / 写插件配置 / 纯 JS 打 zip / 签发 Dashboard JWT / 调接口热安装 / 回退复制与按名重载
│  ├─ emotion.mjs          情绪推断兜底：回复里没有 [emotion:…] 时按中文关键词 + emoji 打分推断情绪
│  ├─ ttsqueue.mjs         句子级 TTS 调度（保序下发 / 取消 / 首句软停顿切短；并发数可动态：OpenAI 引擎 1 路串行，其它 2 路）
│  ├─ idletalk.mjs         久未说话主动开口：IdleTalker 沉默计时器 + LLM/内置台词生成（失败自动回退，台词按顺序轮换）
│  ├─ motions.mjs          内置程序化动作清单（供提示词与 /api/actions 使用）
│  ├─ assets.mjs           模型/动作/场景扫描、上传、删除、路径校验、模型信息缓存
│  ├─ blend.mjs            .blend 拆包：zstd 多帧/gzip 解压、SDNA 布局、3.x/5.x 块解析、Mesh/Material 提取、GLB 导出
│  └─ scripts/sapi.ps1     Windows SAPI 合成脚本
├─ web/                    前端（无打包，原生 ES Module）
│  ├─ index.html / css/app.css / favicon.svg
│  ├─ img/pxc.jpg          看板娘 PMXChat小姐（PXC小姐）背景图（开启动画 + 关于页）
│  ├─ img/astrbot-slam.jpg 中转插件安装加载界面背景插画（「你的PMXChat正在强兼你的Astrbot」）
│  ├─ js/viewer.js         three.js 舞台：模型加载、VMD 动作、morph/表情/眨眼、字对口型、眼球与头部跟随（支持摄像头注视覆盖）、镜头、导入场景（GLTFLoader）
│  ├─ js/lipsync.js        字对口型：文本 → 逐字元音口型时间轴（汉字韵母归类 / 假名 / 英文 / 标点停顿）
│  ├─ js/camfollow.js      摄像头人脸跟随：getUserMedia → 80×60 画布 → 原生 FaceDetector 或肤色连通域质心 → 镜像注视坐标 → 平滑输出
│  ├─ js/perf.js           GPU 探测与性能档位：NVIDIA / 高性能 / 均衡 / 省电判定、短名、原生 GPU 信息合并
│  ├─ js/audio.js          TTS 播放队列（WebAudio + 实时音量）与语音输入
│  ├─ js/main.js           SSE 事件、聊天、设置、上传、动作执行、外观运行时（开启动画 / 液态玻璃 / 边缘栏）、性能运行时（档位 / 面板 / HUD）、摄像头跟随、主动搭话消息、中转插件安装加载界面、场景管理
│  └─ vendor/three/        从 node_modules/three@0.169.0 复制的 MMD 相关模块（含 GLTFLoader / BufferGeometryUtils）
├─ electron/               Electron 主进程与预加载（main.js + preload.cjs）
├─ astrbot_plugin/
│  └─ astrbot_plugin_pmxchat_bridge/   AstrBot 中转加速插件（main.py / metadata.yaml / _conf_schema.json / README.md），打包进 exe，供「一键添加插件」安装
├─ build/                  打包资源：icon.ico / icon.png（npm run icon 生成）
├─ dist/                   打包输出（npm run dist，gitignore）
├─ assets/
│  ├─ models/              模型（自带 _fixture 测试夹具）
│  ├─ motions/             动作 .vmd（自带 5 个夹具动作）
│  ├─ scenes/              拆包导入的 .blend 场景（.glb + .json 元信息，运行时生成）
│  └─ cache/tts/           TTS 音频缓存
├─ data/config.json        运行时配置（首次启动自动生成，勿提交；含 `ui` 外观配置段）
├─ docs/ACTION_PROTOCOL.md 动作协议文档
├─ docs/screenshots/       各版本界面截图
├─ tests/                  node --test 单元测试（113 例）
└─ tools/
   ├─ make_fixture.mjs     生成夹具 PMX + VMD
   ├─ make_icon.mjs        生成应用图标 icon.ico / icon.png
   └─ e2e_mock.mjs         全链路联调（mock LLM + mock AstrBot + 无头 Edge）
```

### 为什么把 three 的文件复制进 `web/vendor/three/`？

只复制了 `MMDLoader` 及其依赖（`mmdparser`、`MMDAnimationHelper`、`MMDPhysics`、`CCDIKSolver`、`MMDToonShader`、`TGALoader`、`OrbitControls`、`three.module.js`），通过 `index.html` 的 importmap 映射 `three` 与 `three/addons/`。这样浏览器直接 `import` 本地文件，不需要 bundler、不依赖 CDN、离线可用。**three 版本锁定 0.169.0**（0.187 起已移除 `MMDLoader`）。

## 测试与验证

```bash
npm test                        # 单元测试：113 例（标签解析 / 伪标签映射与朗读前清洗 / 句子切分与 TTS 并发保序队列·429 重试 / 配置脱敏与 ui、performance、idleTalk 兜底 / LLM 流式 / AstrBot 连接·重连退避·延迟 / 资产 / TTS 双风格·回退·长连接复用·并发去重 / 摄像头人脸检测与注视映射·CameraFollower / 久未说话主动开口（IdleTalker 沉默计时·次数上限·顺延·取消·LLM 回退） / .blend 拆包与 GLB 导出 / 性能档位判定 / 情绪推断与提示词 / 中转插件 zip·JWT·接口热安装与回退·relay 推送去重 e2e）
```

端到端联调（需本机有 Edge，装了 devDependencies 里的 `playwright-core`）：

```bash
npm start                       # 终端 A：启动 http://127.0.0.1:8765
node tools/e2e_mock.mjs         # 终端 B：自动起 mock LLM 与 mock AstrBot，用无头 Edge 实测全链路
```

`e2e_mock.mjs` 覆盖 27 项断言：直连流式对话（标签跨分片拆分）→ 气泡剥离标签与标签徽章 → 表情/动作驱动 → TTS 合成 → 前端播放/字幕/高亮/口型 → 播报结束复位；切到 AstrBot 模式 → 反向 WS 连接 → `get_login_info`/`get_friend_list` 应答 → 私聊事件上报 → 回复驱动 TTS 与动作 → 群聊 @ 段；最后恢复原始配置。脚本会临时改写 `data/config.json` 并在结束时还原。

已实测通过的环境：Windows 11 + Node v22.23.2 + Edge 159（无头 SwiftShader 渲染下 WebGL 正常）。Edge TTS 与 Windows SAPI 两种引擎都实际合成成功过；AstrBot 协议级 mock 验证 + **真机 AstrBot Desktop v4.29.4 实测**：一键添加插件（`/api/v1/plugins/install/upload` 热安装成功并上线）、插件重载（`/api/v1/plugins/reload`）、心跳「已连接 PMXChat」均通过；中转推送与本地情绪推断用隔离端口 + Electron 真机窗口实测（见 `docs/screenshots/v8-*.png`）。

**v9 实测（Electron 真机窗口，隔离的 `PMXCHAT_HOME` + 真实模型「长夜月」）**：
- 摄像头跟随：Chromium fake 摄像头视频（`--use-file-for-fake-video-capture` 生成的 Y4M：肤色椭圆人脸在画面左右来回移动）→ 打开即 `running:true, found:true`、顶栏「摄像头：跟随中」、`cameraGaze.x` 随人脸位置变化（+0.66 / +0.81 与 −0.63 / −0.77）、`eyeYaw` ±6.7°、角色抬头并转动眼球看向镜头方向；顶栏 chip 点一下关（`running:false`，chip「摄像头：关」）再点一下开；设置 → 角色卡片实时显示「正在跟随：<设备名> 已看到你，角色正看向你」与设备下拉。真实 AstrBot 回复 `[kiss] …[emotion:think]…` 经 `/api/astrbot/relay` 推送后气泡正文无任何英文方括号词、情绪徽章 `shy / think / sad / wink` 正常
- 久未说话主动开口：`idleSeconds=40` 时不动；改成 15 秒后立即触发（`/api/state` 的 `idleTalk.prompts=1, lastSource:"preset"`），聊天框出现「在吗？怎么突然不说话了呀？」+「主动开口」标注、舞台字幕同步显示，达到 `maxPrompts` 后 `nextPromptAt:null` 不再打扰
- 截图见 `docs/screenshots/v9-*.png`

**v10 实测（Electron 真机窗口，隔离的 `PMXCHAT_HOME`）**：点「＋ 一键添加插件」→ 全屏加载界面立刻出现（`#bridge-install-screen.show`，背景图 `/img/astrbot-slam.jpg` 加载成功，配文逐字渲染为「你的PMXChat正在强兼你的Astrbot」）；接口拦截延迟 14s 时依次实测到 4 个阶段：`正在打包插件文件… 33%` → `正在安装并热加载插件… 75%` → `等待插件心跳上线… 88%` → 返回后切完成态 `安装完成 · 插件已上线 100%`（绿色 ✓ + 结果文案）→ 自动淡出回到卡片，卡片结果与 toast 正常、按钮恢复可点；中途点击任意处 → 约 0.8s 内隐藏且不阻塞，接口返回后不再弹出；接口失败/需重启分支切琥珀色「安装完成 · 还差最后一步」并显示原因。全程无页面报错。截图见 `docs/screenshots/v10-*.png`

## 打包成 exe（Windows 便携版）

已配好 electron-builder，一条命令出单文件 exe（自带 Electron 运行时，**目标电脑无需安装 Node**）：

```bash
npm install            # 首次会下载 Electron（约 110MB）；国内网络可先设置镜像：
#   $env:ELECTRON_MIRROR="https://npmmirror.com/mirrors/electron/"
#   $env:ELECTRON_BUILDER_BINARIES_MIRROR="https://npmmirror.com/mirrors/electron-builder-binaries/"
npm run dist           # 产物：dist/PMXChat-1.3.0-portable.exe（约 72MB）
npm run dist:dir       # 只生成免压缩目录 dist/win-unpacked/PMXChat.exe，调试用、更快
```

双击 `PMXChat-1.3.0-portable.exe` 即可：自动启动内置服务并弹出应用窗口（窗口内就是同一套界面；同时浏览器访问 `http://127.0.0.1:8765` 也能用这一份实例）。

打包版的目录约定（与源码运行的区别）：

| | 源码运行 / `npm run electron` | 打包后的 exe |
| --- | --- | --- |
| 程序本体 | 项目目录 | `app.asar`（只读，含 `server/`、`web/`、内置夹具资源、`msedge-tts` 等生产依赖） |
| 配置与缓存 | 项目下 `data/`、`assets/cache/` | `%APPDATA%\PMXChat\data\`、`%APPDATA%\PMXChat\assets\cache\` |
| 模型与动作 | 项目下 `assets/models`、`assets/motions` | `%APPDATA%\PMXChat\assets\models`、`...\assets\motions`（首次启动自动放入夹具模型与动作） |

- 放自己的模型：在 exe 里「设置 → 角色」直接上传，或把文件夹放进 `%APPDATA%\PMXChat\assets\models\` 后点「刷新」
- 可用环境变量：`PMXCHAT_PORT`（换端口）、`PMXCHAT_HOME`（换数据目录，例如放到 exe 旁边做绿色版）
- 未签名 → 首次运行可能被 SmartScreen 提示「更多信息 → 仍要运行」
- 图标：`npm run icon` 重新生成 `build/icon.ico`（256×256，PNG-in-ICO，纯 Node 手写，无外部依赖）
- 只打 Windows x64；要安装版/其他平台可改 `package.json` 的 `build.win.target`（如 `nsis`）后执行 `npx electron-builder --win`
- `electron/` 里是主进程代码：`main.js` 负责准备可写目录（`PMXCHAT_HOME` → `%APPDATA%\PMXChat`）、把包内夹具资源复制过去、在窗口创建前附加 GPU 优化开关（`--force_high_performance_gpu` / `--ignore-gpu-blocklist` / `--enable-gpu-rasterization` / `--enable-zero-copy`，可用环境变量 `PMXCHAT_FORCE_HIGH_PERF_GPU=0` 关闭，设置 → 性能 里的「双显卡强制独显」开关也会写入配置）、启动内置服务、开窗加载页面；`preload.cjs` 暴露只读版本信息与 `window.pmxDesktop.gpuInfo()`（桌面 GPU 列表 / 特性状态 / GL 渲染器）；单实例锁，重复启动会聚焦已有窗口；端口已被占用时尝试复用已在运行的 PMXChat
- Electron 版本 35（内置 Node 22，全局 `WebSocket` / `fetch` 可用；`server/astrbot.mjs` 对旧运行时还会回退到 `ws` 包）

## 常见问题

- **端口被占用**：`PMXCHAT_PORT=9000 npm start`（或改 `data/config.json` 的 `server.port`）。
- **页面显示“未找到模型/没有模型”**：把模型文件夹放进 `assets/models/<名字>/` 后到「设置 → 角色」刷新资源并选择。
- **模型加载报错**：看浏览器控制台（F12）与服务端终端输出；贴图缺失通常仍可加载（材质会变成纯色），文件损坏/加密 PMX 则无法解析。
- **TTS 无声**：浏览器要求先有一次用户交互才允许播放音频（点发送/点按钮即可）；检查「设置 → 语音」里引擎与音色是否可用（点“保存并试听”）。
- **Edge TTS 失败**：`msedge-tts` 依赖微软在线服务，网络不通时可在设置里开启「失败自动回退」或换 `sapi` 引擎。
- **模型/动作/字体版权**：请使用你有权使用的模型与动作；本仓库自带的 `_fixture` 为程序生成，无版权问题。
- **`.blend` 拆包导入失败**：只支持**网格对象**（Object → Mesh），曲线 / 文本 / 粒子 / 骨骼姿态不会导入；如果提示“没有可导入的网格对象”，说明文件里只有相机、灯光、空物体或曲线。支持 Blender 2.8–5.x（未压缩 / gzip / zstd）。材质只取基础色与透明度（不解析着色器节点 / 贴图），复杂节点材质会显示为均匀底色
- **AstrBot 回复还是慢 / 只收到 `[语音]` 读不到字**：到「设置 → AstrBot」点「＋ 一键添加插件」安装中转加速插件；装好后卡片显示「● 插件在线」。若显示「已安装但还没连上」：确认 AstrBot 已启动、`cmd_config.json` 里有 `dashboard.jwt_secret`（启动过一次 WebUI 即可），再点一次按钮；仍不行就重启 AstrBot（`~/.astrbot/data/plugins/astrbot_plugin_pmxchat_bridge/` 已写好，重启即加载）。插件只对 `user_ids`（你在 PMXChat 里填的 QQ，默认 10000）生效
- **AstrBot 回复变成报错 / 余额不足**：日志里 `402 Insufficient Balance` 之类是 AstrBot 当前使用的模型账号余额或 Key 的问题，需要换有余额的模型或充值，和 PMXChat / 中转插件无关
- **AI 回复里的 `[kiss]`、`【smile】` 被语音念出来 / 同一段回复里声音突然换成另一个音色**（v9 已修）：方括号里的英文伪标签现在会被丢弃或映射成情绪，不会进入气泡和 TTS；OpenAI 兼容 TTS（尤其 BreezeBlue 这类「单 Key 并发上限 1」的服务）自动改用 1 路串行合成，并对 429 / 5xx / 网络错误退避重试，不再直接回退 Edge 变声。升级后请用新版 exe 重启一次
- **摄像头跟随没反应 / 提示不可用**：先看顶栏「摄像头」chip 与「设置 → 角色 → 摄像头跟随」里的状态提示——「权限被拒绝」再点一次「📷 测试摄像头」重新授权；「被其它程序占用」先关掉正在用摄像头的软件；「没有找到摄像头设备」检查设备管理器。浏览器里用 `http://127.0.0.1:8765`（localhost 才允许调用摄像头，用局域网 IP 访问时浏览器会拒绝）；Electron 桌面版已自动放行。没有摄像头也可以继续用鼠标跟随——找不到人 0.9 秒后会自动交还鼠标跟随。画面只在本地 80×60 小画布上分析，不会上传、也不会保存
- **角色自言自语 / 主动搭话太频繁或太安静**：「设置 → 对话 → 久未说话主动开口」调「沉默多少秒后开口」（15–3600）与「最多连续主动几次」（1–10；你回一句话就重新计数），也可以直接关掉；不想让 LLM 即兴发挥就关掉「优先让 LLM 按人设生成一句」，只用你写的内置台词（每行一句，最多 20 句，按顺序轮换）
- **重启服务**：改过 `server/` 下代码后需重启 `npm start`；只改 `web/` 或配置不需要重启（静态资源不缓存）。

## 许可

MIT（仅指本项目代码；你放入的模型、动作、贴图版权归原作者所有）。