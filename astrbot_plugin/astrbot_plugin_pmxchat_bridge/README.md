# astrbot_plugin_pmxchat_bridge — PMXChat 中转加速

给 AstrBot 用的「PMXChat 回复中转」插件，在 PMXChat 的 **设置 → AstrBot → 一键添加插件** 里点一下就会自动安装并热加载，不需要手动改 AstrBot 配置。

## 它解决什么问题

- **回复慢 / 分段延迟**：AstrBot 的「分段回复」默认每句前随机等 1.5~3.5 秒再通过 OneBot 发出；本插件在 LLM 刚生成完的瞬间就把整段回复直接推送到 PMXChat，跳过等待与 OneBot 往返。
- **收到 `[语音]` 却没有字**：AstrBot 侧语音插件把回复转成 QQ 语音后，PMXChat 只能拿到 `[语音]` 占位符；本插件让回复保持文字直达，由 PMXChat 自己 TTS 朗读并做字对口型。
- **AI 不会用表情**：插件会往系统提示词追加「表情/动作」说明，让 AI 在开心、害羞、惊讶等情绪下自然输出 `[emotion:happy]`、`[action:wave]`（PMXChat 会解析成对应表情 / 动作）。
- 推送失败时不会拦截 AstrBot 原来的发送流程，自动回退到 OneBot 发送，不会丢消息。

## 配置项（AstrBot 插件页面里也能改）

| 配置 | 默认 | 说明 |
| --- | --- | --- |
| `enable` | `true` | 总开关 |
| `pmxchat_url` | `http://127.0.0.1:8765` | PMXChat 本地服务地址（一键安装时自动写入） |
| `user_ids` | `10000` | 只对这几个 OneBot 用户生效（对应 PMXChat 的「你的 QQ user_id」） |
| `platforms` | `aiocqhttp` | 生效的消息平台 |
| `bypass_segmented_reply` | `true` | 已直达后跳过 AstrBot 原发送（分段延迟/重复消息） |
| `skip_other_voice` | `true` | 跳过 AstrBot 侧其它语音插件（如 BreezeBlue）的语音转换 |
| `inject_emotion_prompt` | `true` | 注入表情/动作提示词 |
| `character_name` | 空 | 角色名（可选） |
| `emotions` / `actions` | 见 schema | 可用情绪名 / 动作名（一键安装时同步 PMXChat 的配置） |

## 工作原理

1. `on_llm_request`：记录开始时间，并把表情/动作说明追加到 `req.system_prompt`。
2. `on_llm_response`：拿到最终回复文本后立即 `POST {pmxchat_url}/api/astrbot/relay`（本机直连、不走代理）。
3. `on_decorating_result`（最低优先级）：若前面没推成功则从结果链提取纯文本补推；推送成功后 `event.stop_event()` 跳过 AstrBot 的 RespondStage，并设置 `_breeze_voice_handled` 让语音插件跳过。