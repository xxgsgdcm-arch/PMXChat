# 动作协议（Action / Emotion Protocol）

PMXChat 让 AI 的回复直接驱动 3D 角色：模型在文字里嵌入方括号标签，服务端在流式输出过程中把标签**剥离出来**（不会显示在气泡里、也不会被朗读），转成表情和 VMD 动作指令；剩下的纯文本才进入聊天气泡和 TTS。

标签的解析实现在 `server/tags.mjs`（`createTagParser` / `parseTags`），单元测试在 `tests/tags.test.mjs`。

## 1. 标签语法

```
[emotion:情绪名]    切换表情（morph）
[action:动作名]     播放一段 VMD 动作（一次性，播完自动回到待机）
```

别名（都等价，大小写不敏感）：

| 写法 | 等价于 |
| --- | --- |
| `[action:x]`、`[motion:x]`、`[动作:x]`、`[动作：x]` | 动作 `x` |
| `[emotion:x]`、`[表情:x]`、`[情绪:x]`、`[表情：x]` | 情绪 `x` |

- 冒号支持半角 `:` 和全角 `：`；名字两侧的空白会被去掉。
- 名字长度 1~40，不能包含方括号或换行。
- **流式安全**：标签被拆到多个流式分片里（例如 `[emo` + `tion:ha` + `ppy]`）也能正确识别；尚未收全的标签前缀会先缓存，不会漏出半截文字。
- **不误伤普通方括号**：`[哈哈]`、`[1]` 这类不是标签的内容原样保留为文本；`[` 开头的非标签文本（如 `[笑]` 后面不是合法种类）会被当作普通文字输出。
- 回复结束时仍未闭合的 `[emo` 之类会原样作为文本输出。

示例回复：

```
好呀，我来啦！[emotion:happy][action:wave]今天想聊点什么？
```

- 聊天气泡显示：`好呀，我来啦！今天想聊点什么？`
- 气泡下方出现两个小标签：`😊 happy`、`🎞 wave`
- 角色立刻切到 `happy` 表情，并播放 `wave.vmd` 动作
- TTS 只朗读纯文本

## 2. 可用的动作名

动作分两类，**同名时内置程序化动作优先**：

### 2.1 内置程序化动作（对任意标准 MMD 模型生效，基于标准骨骼名关键帧插值，不依赖 VMD）

| 动作名 | 中文名 | 说明 |
| --- | --- | --- |
| `wave` | 挥手 | 抬手左右挥动 |
| `nod` | 点头 | 点头两下 |
| `shake` | 摇头 | 左右摇头 |
| `bow` | 鞠躬 | 上身前倾鞠躬 |
| `clap` | 鼓掌 | 双手在胸前拍手 |
| `jump` | 蹦一下 | 下蹲起跳（整体位移，不破坏脚部 IK） |
| `dance` | 摇摆舞 | 左右摇摆 + 交替举手指向 |
| `stretch` | 伸懒腰 | 双臂向上伸展后仰 |
| `shy` | 害羞 | 双手抬到肩前、低头偏头 |

- 这些动作是叠加在「放松姿态（手臂自然下垂）+ 自然待机」之上的相对旋转，播放时自然待机自动淡出，结束后淡回待机
- 中文名（挥手 / 点头 …）也能直接作为 `[action:挥手]` 使用

### 2.2 自定义 VMD 动作

动作名 = `assets/motions/` 下 `.vmd` 文件的文件名（不含扩展名），支持子目录。例如 `assets/motions/wave.vmd` → `wave`。可在舞台右侧「🎞 动作库」侧栏上传 / 播放 / 设为待机循环 / 删除。

- 匹配规则：先精确匹配（忽略大小写与 `.vmd` 后缀），再忽略空格/下划线/连字符，最后做包含匹配（`舞` 可以匹配到 `舞蹈.vmd`）。
- 找不到动作时不会报错，只会在界面上弹一条「没有找到动作 xxx」的提示。
- 实时查询当前可用动作：`GET /api/actions`

## 3. 可用的情绪名与 morph 映射

`[emotion:xxx]` 里的 `xxx` 是**情绪键名**，不是 morph 名。每个情绪键对应一组候选 morph 名，Viewer 会按顺序在模型的 `morphTargetDictionary` 里做精确/模糊匹配（第一个命中的生效），所以不同作者做的 PMX 模型只要 morph 名常见（`笑い` `にこり` `怒り` `照れ` …）就能直接使用。

默认映射（`server/config.mjs` 的 `DEFAULT_EMOTIONS`，可在 `data/config.json` 的 `character.emotions` 或「设置 → 角色 → 情绪映射」里改）：

| 情绪键 | 候选 morph 名（按优先级） |
| --- | --- |
| `happy` | 笑い、にこり、にっこり、smile、joy、开心、开心笑、笑顔 |
| `sad` | 悲しみ、困る、sad、伤心、难过、悲伤 |
| `angry` | 怒り、angry、生气、愤怒 |
| `surprised` | びっくり、驚き、surprised、惊讶、震惊 |
| `shy` | 照れ、赤面、shy、害羞、脸红 |
| `think` | 考える、think、思考、沉思 |
| `wink` | ウィンク、wink、眨眼 |
| `neutral` | 不映射：收到后恢复默认表情 |

- 表情会保持约 3 秒后自动淡出；期间收到新表情会平滑切换。
- 口型（あ/い/う/え/お）和眨眼（まばたき）由 Viewer 独占，**VMD 里的表情轨道会被忽略**，避免和口型/情绪打架。
- 口型优先级：有「字对口型」时间轴时，逐字选择元音并叠加逐字张口包络（与 TTS 音频进度、音量 RMS 同步）；关闭字对口型或没有文本时才退回按音量随机切换五元音。
- 眼球跟踪：Viewer 每帧识别 `左目/右目/左眼/右眼/eye_L/eye_R`（找不到时退回 `両目/目/eyes`），把鼠标指针 X/Y 平滑映射到眼球 yaw/pitch（±12°/±8.5°）并叠加微小眼颤；头部跟随与眼球跟随可在设置里独立开关。外部脚本可通过 `viewer.setTextLipSync(text, duration)` / `viewer.setTextLipProgress(pos, duration)` / `viewer.speakText(text)` 驱动字对口型，用 `viewer.getInfo().textLip / eyes / eyeYaw / eyePitch` 读取状态。
- 摸摸头互动：Viewer 在「頭」骨骼上方预计算一个包住头发/脑袋的球（球心 + 24 个球面采样点投影成屏幕包围盒，再用射线与模型网格精确判定），左键按在头发/头部上并左右拖动时进入摸头状态：头部随拖动方向歪头/轻转/微低头（`viewer.pet.sway` ∈ -1..1，松手后平滑回正）、触发并保持 `happy` 表情、对每次左右来回（方向反转且累计横移 ≥16px）计数 `pet.turns`，并通过回调 `onHeadPat({ phase: 'start'|'rub'|'end', turns, clientX, clientY })` 通知前端飘爱心/高亮表情；摸头期间不会触发 OrbitControls 旋转镜头。设置项 `character.headPat`（默认 true）可关闭，状态见 `viewer.getInfo().pet`。
- 想增加新情绪键：在 `character.emotions` 里加一项 `"wink": ["ウィンク", "wink"]`，保存后 LLM 的系统提示词会自动带上这个新情绪。

## 4. 系统提示词（LLM 直连模式）

`server/llm.mjs` 的 `buildSystemPrompt()` 会把以下内容写进 system 消息：

- 角色名（`character.name`）
- 可用情绪列表、可用动作列表（来自 `GET /api/actions` 的实时扫描）
- 当前模型信息（`data/modelinfo.json`：模型文件名、morph 列表、骨骼数）
- 使用规则：回复口语化、1~3 句、不用 Markdown/emoji/括号动作描写、每条最多 1 个 `[action:...]`、`[emotion:...]` 0~2 次、不存在动作时不要编造

如果你在「设置 → 对话 → 自定义人设」里填写了内容：

- 普通人设：会加在默认规则**前面**（人设 + 规则）。
- 如果自定义内容里**同时**出现了 `[emotion:` 和 `[action:`，则视为你已经写好了完整提示词，直接整段替换默认提示词。

## 5. AstrBot 模式

经由 AstrBot 时，动作协议同样生效：AstrBot 最终发给本软件（`send_private_msg` / `send_group_msg`）的纯文本回复里只要包含 `[action:xxx]` / `[emotion:xxx]`，就会被解析并驱动角色，纯文本进气泡、进 TTS。

- 建议在 AstrBot 的 LLM 提示词 / 人格设定里追加一段说明（把上面第 1、2、3 节的标签语法与可用动作名贴过去）。
- 也可以用 AstrBot 的插件/指令在回复里拼接标签。
- 当前可用动作名可通过 `GET /api/actions` 获取。

## 6. 外部触发（不经过对话）

任何能发 HTTP 请求的程序（AstrBot 插件、OBS 脚本、Stream Deck、快捷指令…）都可以直接驱动角色：

```bash
# 播放动作
curl -X POST http://127.0.0.1:8765/api/action \
  -H "Content-Type: application/json" \
  -d "{\"type\":\"action\",\"name\":\"wave\"}"

# 切换表情
curl -X POST http://127.0.0.1:8765/api/action \
  -H "Content-Type: application/json" \
  -d "{\"type\":\"emotion\",\"name\":\"happy\"}"

# 查询可用动作与情绪
curl http://127.0.0.1:8765/api/actions
```

服务端会通过 SSE（`GET /api/events`）广播 `{"type":"avatar:action","kind":"action","name":"wave","external":true}`，所有打开着的页面同步执行。

## 7. SSE 事件里的动作相关字段

| 事件 | 字段 | 说明 |
| --- | --- | --- |
| `chat:action` | `{ id, kind: "action"\|"emotion", name }` | LLM 回复流中解析到标签（注意字段叫 `kind`，事件类型是 `chat:action`） |
| `chat:done` | `{ id, text, tags: [{type,name}], aborted?, mode }` | 一轮结束；`text` 是剥离标签后的纯文本，`tags` 是本轮所有标签 |
| `avatar:action` | `{ kind, name, external?: true }` | 外部通过 `POST /api/action` 触发 |
| `tts:ready` | `{ id, seq, url, engine, cacheKey?, fallbackFrom?, fallbackReason? }` | 语音合成完成；带 `fallbackFrom` 表示主引擎失败已回退到其它引擎（前端会 toast 警告） |

`GET /api/actions` 现返回：

```json
{
  "motionNames": ["wave", "nod", "shake", "bow", "clap", "jump", "dance", "stretch", "shy", "自定义VMD名…"],
  "builtinMotions": [{ "name": "wave", "label": "挥手" }],
  "motions": [{ "name": "自定义VMD名", "rel": "motions/xxx.vmd", "url": "/assets/motions/xxx.vmd", "source": "vmd" }],
  "emotions": ["happy", "sad", "angry", "surprised", "shy", "think", "wink"],
  "emotionsMap": { "happy": ["笑い", "…"] },
  "modelInfo": { "…": "当前模型解析信息" }
}
```

其他相关接口：`GET /api/astrbot/discover`（自动发现本机 AstrBot，返回 `wsUrl/token/reachable`）、`POST /api/astrbot/connect`（连接并默认切到 AstrBot 模式）、`POST /api/assets/delete`（`{"dir":"motions","rel":"motions/xxx.vmd"}`，仅删 `assets/motions` 下的 `.vmd`）。

## 8. 一句话总结给 AI 的提示词模板

```
你可以在回复中嵌入方括号标签来控制你的虚拟身体（标签不会显示给用户，也不会被朗读）：
- [emotion:情绪] 切换表情，可用：happy、sad、angry、surprised、shy、think
- [action:动作名] 播放动作，可用：<把 GET /api/actions 里的动作名填在这里>
每条回复最多 1 个 [action:...]，[emotion:...] 用 0~2 次；不要编造不存在的动作名。
```