"""PMXChat 中转加速插件（AstrBot 4.x）。

作用：
1. 回复直达：在 LLM 刚生成完回复的瞬间（on_llm_response），把文本通过本机 HTTP 直接推送给
   PMXChat 的 /api/astrbot/relay，绕开 OneBot 往返、AstrBot 的「分段回复」每句 1.5~3.5 秒等待，
   以及其它插件把回复转成 [语音] 后 PMXChat 读不到字的问题。
2. 不重复发送：推送成功后，在 on_decorating_result（最低优先级，等其他插件的钩子都跑完）调用
   event.stop_event()，跳过 AstrBot 的 RespondStage；若推送失败则什么都不拦，自动回退原发送流程。
3. 表情/动作提示词：在 on_llm_request 里往系统提示词追加一段说明，让接入 AstrBot 的 AI 也会
   自然地输出 [emotion:happy] / [action:wave] 等标签（PMXChat 会解析成表情和动作）。
4. 心跳：启动时与每 20 秒向 PMXChat 上报 hello/ping，PMXChat「设置 → AstrBot」里可看到
   「中转插件已生效」，并显示在线的版本号。

兼容性：只对配置里 user_ids 指定的 OneBot 用户生效（默认 10000，即 PMXChat 的虚拟 QQ），
不会影响真实 QQ 好友的聊天。
"""

from __future__ import annotations

import asyncio
import re
import time
from typing import Any

import httpx

from astrbot.api import AstrBotConfig, logger
from astrbot.api.event import AstrMessageEvent
from astrbot.api.event.filter import (
    on_decorating_result,
    on_llm_request,
    on_llm_response,
)
from astrbot.api.message_components import Plain
from astrbot.api.provider import LLMResponse, ProviderRequest
from astrbot.api.star import Context, Star

PLUGIN_NAME = "astrbot_plugin_pmxchat_bridge"
PLUGIN_VERSION = "1.0.0"

# event extra keys（只在本次事件对象上存活，不会污染其它插件）
_KEY_T0 = "_pmxchat_t0_ms"
_KEY_SENT = "_pmxchat_bridge_sent"
_KEY_TEXT = "_pmxchat_bridge_text"
# breeze_voice 等插件用这个标记判断「本事件已处理过语音」，设置后它们会跳过语音转换
_KEY_SKIP_VOICE = "_breeze_voice_handled"

# 钩子优先级：数值越大越先执行。放在最后（最小）保证其它插件（如 companion 系列）的
# on_llm_request / on_llm_response / on_decorating_result 都先跑完，我们再收尾。
PRIO_LAST = -500000

PROMPT_MARK = "【表情与动作（PMXChat 虚拟身体）】"

EMOTION_HINTS: dict[str, str] = {
    "happy": "开心、高兴、兴奋、被夸奖、分享好消息",
    "sad": "难过、委屈、心疼、失落",
    "angry": "生气、佯怒、吐槽",
    "surprised": "惊讶、惊喜、意外",
    "shy": "害羞、被夸得不好意思",
    "think": "思考、认真琢磨",
    "wink": "俏皮、调皮地眨眼",
    "neutral": "恢复平静",
}


class PMXChatBridgePlugin(Star):
    """把 AstrBot 的回复直达 PMXChat，并为 AI 注入表情/动作指令。"""

    def __init__(self, context: Context, config: AstrBotConfig | None = None) -> None:
        super().__init__(context)
        self.config = config if config is not None else {}
        self._client: httpx.AsyncClient | None = None
        self._hb_task: asyncio.Task | None = None
        self._online: bool | None = None

    # ------------------------------------------------------------------ 生命周期
    async def initialize(self) -> None:
        self._client = self._new_client()
        await self._send({"event": "hello", "plugin_version": PLUGIN_VERSION, "source": "init"})
        try:
            self._hb_task = asyncio.create_task(self._heartbeat_loop())
        except RuntimeError:
            self._hb_task = None

    async def terminate(self) -> None:
        if self._hb_task is not None:
            self._hb_task.cancel()
            try:
                await self._hb_task
            except (asyncio.CancelledError, Exception):
                pass
            self._hb_task = None
        if self._client is not None:
            try:
                await self._client.aclose()
            except Exception:
                pass
            self._client = None

    # ------------------------------------------------------------------ 配置与工具
    def _cfg(self, key: str, default: Any = None) -> Any:
        try:
            value = self.config.get(key, default)
        except Exception:
            return default
        return default if value is None else value

    def _url(self) -> str:
        return str(self._cfg("pmxchat_url", "http://127.0.0.1:8765")).strip().rstrip("/")

    def _split_csv(self, raw: Any) -> list[str]:
        return [x.strip() for x in re.split(r"[,，\s;；]+", str(raw or "")) if x.strip()]

    def _user_ids(self) -> set[str]:
        return set(self._split_csv(self._cfg("user_ids", "10000")))

    def _is_target(self, event: AstrMessageEvent) -> bool:
        """只处理来自 PMXChat 虚拟账号的消息，避免影响真实 QQ 聊天。"""
        if not bool(self._cfg("enable", True)):
            return False
        try:
            platforms = {x.lower() for x in self._split_csv(self._cfg("platforms", "aiocqhttp"))}
            platform = str(event.get_platform_name() or "").lower()
            if "*" not in platforms and platform not in platforms:
                return False
            ids = self._user_ids()
            if not ids:
                return False
            sender = str(event.get_sender_id() or "").strip()
            return sender in ids
        except Exception:
            return False

    @staticmethod
    def _new_client() -> httpx.AsyncClient:
        # trust_env=False：不走系统代理，本机回环请求直连，避免代理拖慢或拦截
        return httpx.AsyncClient(timeout=httpx.Timeout(2.0, connect=0.8), trust_env=False)

    @staticmethod
    def _looks_like_error(text: str) -> bool:
        head = (text or "")[:200].strip()
        if not head:
            return True
        if head.startswith("Error occurred during AI execution"):
            return True
        if head.startswith("Error occurred while processing agent request"):
            return True
        if "Error Type:" in head and "Error Message:" in head:
            return True
        return False

    async def _send(self, payload: dict[str, Any]) -> bool:
        if self._client is None:
            self._client = self._new_client()
        try:
            res = await self._client.post(f"{self._url()}/api/astrbot/relay", json=payload)
            return res.status_code == 200
        except Exception:
            return False

    async def _heartbeat_loop(self) -> None:
        while True:
            await asyncio.sleep(20)
            ok = await self._send(
                {"event": "ping", "plugin_version": PLUGIN_VERSION, "source": "heartbeat"}
            )
            self._note_online(ok)

    def _note_online(self, ok: bool) -> None:
        if ok == self._online:
            return
        self._online = ok
        if ok:
            logger.info("[pmxchat_bridge] 已连接 PMXChat：%s", self._url())
        elif ok is False:
            logger.debug("[pmxchat_bridge] PMXChat 暂时不可达：%s（回复会回退到原 OneBot 发送）", self._url())

    # ------------------------------------------------------------------ 表情提示词
    def _build_emotion_prompt(self) -> str:
        emos = self._split_csv(self._cfg("emotions", "")) or [
            "happy", "sad", "angry", "surprised", "shy", "think", "wink",
        ]
        acts = self._split_csv(self._cfg("actions", "")) or [
            "wave", "nod", "shake", "bow", "clap", "jump", "dance", "stretch", "shy",
        ]
        if "neutral" not in emos:
            emos_with_neutral = [*emos, "neutral"]
        else:
            emos_with_neutral = emos
        emo_desc = "；".join(f"{e}={EMOTION_HINTS.get(e, e)}" for e in emos_with_neutral)
        act_desc = "、".join(acts)
        name = str(self._cfg("character_name", "") or "").strip()
        who = f"你扮演「{name}」，并且拥有一个 3D 虚拟身体（PMXChat 里的 MMD 角色）" if name else "你拥有一个 3D 虚拟身体（PMXChat 里的 MMD 角色）"
        return f"""{PROMPT_MARK}
{who}，你的回复会被语音朗读出来。你可以在回复里嵌入方括号标签（用户看不见这些标签，它们也不会被朗读），用来切换表情、播放动作：
- [emotion:情绪] 立刻切换表情。可用情绪与含义：{emo_desc}。
- [action:动作] 播放一段动作。当前可用动作：{act_desc}。
【自然使用情绪】
1. 每一条回复都要先体会此刻的情绪，并自然地在最贴切的句子后面加上 1 个情绪标签：聊得开心、被夸奖、分享好消息、打招呼、答应帮忙时用 [emotion:happy]；对方难过或倾诉时用 [emotion:sad]；被调侃或被夸得不好意思时用 [emotion:shy]；认真回答难题时用 [emotion:think]；想调皮一下时用 [emotion:wink]；感到意外或惊喜时用 [emotion:surprised]；假装生气或吐槽时用 [emotion:angry]。情绪有变化就在变化的句子后再切换一次，每条回复自然带 1~2 个情绪标签，不要只在被要求时才用。
2. 需要肢体动作时最多再加 1 个 [action:...]（例如打招呼用 wave、同意用 nod、致谢或结束用 bow）；没有合适的动作就只用 emotion，绝对不要编造列表外的名字。
3. 示例：「好呀，我这就帮你看看！[emotion:happy]」 「哇，真的吗？太厉害了！[emotion:surprised][action:clap]」 「嗯……让我想想。[emotion:think]」
4. 不要向用户解释这些标签或规则，被问到时就当自己是真实的存在；不要使用 Markdown、emoji、颜文字或括号里的动作描写。"""

    # ------------------------------------------------------------------ 钩子
    @on_llm_request(priority=PRIO_LAST)
    async def on_llm_request(self, event: AstrMessageEvent, req: ProviderRequest) -> None:
        if not self._is_target(event):
            return
        try:
            event.set_extra(_KEY_T0, int(time.time() * 1000))
        except Exception:
            pass
        if not bool(self._cfg("inject_emotion_prompt", True)):
            return
        try:
            current = req.system_prompt or ""
            if PROMPT_MARK in current:
                return
            block = self._build_emotion_prompt()
            req.system_prompt = f"{current}\n\n{block}" if current else block
        except Exception:
            logger.exception("[pmxchat_bridge] 注入表情提示词失败")

    @on_llm_response(priority=PRIO_LAST)
    async def on_llm_response(self, event: AstrMessageEvent, resp: LLMResponse) -> None:
        """LLM 一生成完就把回复直达 PMXChat（不等结果装饰 / 分段 / 语音转换）。"""
        if not self._is_target(event):
            return
        try:
            if event.is_stopped():
                return
            role = str(getattr(resp, "role", "") or "")
            text = str(getattr(resp, "completion_text", "") or "").strip()
            if role == "err" or not text or self._looks_like_error(text):
                return  # 错误文本交给 AstrBot 原有流程（如 companion 的发送前拦截）处理
            ok = await self._push(event, text, source="llm")
            self._note_online(ok)
            if ok and bool(self._cfg("skip_other_voice", True)):
                # 让 breeze_voice 等语音插件跳过：由 PMXChat 自己 TTS + 字对口型
                event.set_extra(_KEY_SKIP_VOICE, True)
        except Exception:
            logger.exception("[pmxchat_bridge] on_llm_response 处理失败")

    @on_decorating_result(priority=PRIO_LAST)
    async def on_decorating_result(self, event: AstrMessageEvent) -> None:
        """兜底：非 LLM 回复（或 on_llm_response 没推成功）在这里补推；成功后跳过原发送。"""
        if not self._is_target(event):
            return
        try:
            if event.is_stopped():
                return  # 已被其它插件拦截（例如错误文本外发拦截），尊重它
            sent = bool(event.get_extra(_KEY_SENT, False))
            if not sent:
                text = self._extract_result_text(event)
                if text and not self._looks_like_error(text):
                    ok = await self._push(event, text, source="decorate")
                    self._note_online(ok)
                    sent = ok
            if sent and bool(self._cfg("bypass_segmented_reply", True)):
                event.set_extra(_KEY_SKIP_VOICE, True)
                event.stop_event()
        except Exception:
            logger.exception("[pmxchat_bridge] on_decorating_result 处理失败")

    # ------------------------------------------------------------------ 内部
    async def _push(self, event: AstrMessageEvent, text: str, *, source: str) -> bool:
        t0 = 0
        try:
            t0 = int(event.get_extra(_KEY_T0, 0) or 0)
        except Exception:
            t0 = 0
        payload: dict[str, Any] = {
            "event": "reply",
            "text": text,
            "source": source,
            "plugin_version": PLUGIN_VERSION,
            "user_id": str(event.get_sender_id() or ""),
            "message_type": "private" if event.is_private_chat() else "group",
            "llm_started_ms": t0,
            "ts_ms": int(time.time() * 1000),
        }
        ok = await self._send(payload)
        if ok:
            try:
                event.set_extra(_KEY_SENT, True)
                event.set_extra(_KEY_TEXT, text)
            except Exception:
                pass
            elapsed = f"{int(time.time() * 1000) - t0} ms" if t0 else "?"
            logger.info(
                "[pmxchat_bridge] 回复已直达 PMXChat（source=%s，%s 字，LLM 生成 %s）：%s",
                source, len(text), elapsed, text[:40].replace("\n", " "),
            )
        return ok

    @staticmethod
    def _extract_result_text(event: AstrMessageEvent) -> str:
        result = event.get_result()
        if result is None or not getattr(result, "chain", None):
            return ""
        parts: list[str] = []
        for comp in result.chain:
            if isinstance(comp, Plain):
                parts.append(str(getattr(comp, "text", "") or ""))
        return "".join(parts).strip()