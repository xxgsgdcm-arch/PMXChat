// 久未说话主动开口（v9）：
//  - IdleTalker：用户沉默计时器。用户每说一句话就调用 touchUser() 重置；沉默超过 idleSeconds 后，
//    若窗口开着且角色没在说话/生成，就生成一句「主动搭话」交给上层走正常回复链路（聊天 + 表情 + TTS）。
//  - generateIdleLine：优先让直连 LLM 按人设生成一句简短的话（失败 / 未配置 / 关闭 useLLM → 轮换内置台词）。
// 计时器与网络请求都可注入，单元测试用假时钟推进，无需真实等待。
import { DEFAULT_CONFIG } from './config.mjs';
import { joinUrl, buildSystemPrompt } from './llm.mjs';

export const DEFAULT_IDLE_LINES = DEFAULT_CONFIG.idleTalk.lines;

/** 读取并夹紧 idleTalk 配置 */
export function idleSettings(cfg) {
  const it = (cfg && cfg.idleTalk) || {};
  const sec = Number(it.idleSeconds);
  const idleSeconds = Number.isFinite(sec) ? Math.min(3600, Math.max(15, sec)) : 180;
  const mp = Number(it.maxPrompts);
  const maxPrompts = Number.isFinite(mp) ? Math.min(10, Math.max(1, mp)) : 2;
  const lines = Array.isArray(it.lines) ? it.lines.map((s) => String(s ?? '').replace(/\s+/g, ' ').trim()).filter(Boolean).slice(0, 20) : [];
  return {
    enabled: it.enabled !== false,
    idleSeconds,
    maxPrompts,
    useLLM: it.useLLM !== false,
    lines: lines.length ? lines : [...DEFAULT_IDLE_LINES],
  };
}

/** 构造给 LLM 的「主动开口」指令（单条 user 消息，带系统人设提示词） */
export function buildIdlePrompt({ cfg, silentSeconds = 180 }) {
  const name = cfg?.character?.name || '小光';
  const minutes = Math.max(1, Math.round(silentSeconds / 60));
  return `（系统提示：用户已经大约 ${minutes} 分钟没有说话了。请你以「${name}」的身份主动开口，自然、简短地搭一句话或关心对方，30 字以内，可以按规则带 1 个 [emotion:...] 标签；不要提到这条提示，不要使用列表或括号动作描写。）`;
}

/**
 * 生成一句主动搭话。
 * 返回 { text, source: 'llm' | 'preset' }。
 */
export async function generateIdleLine({
  cfg, emotions = [], motions = [], modelInfo = null, silentSeconds = 180, promptIndex = 0, fetchImpl = fetch,
} = {}) {
  const st = idleSettings(cfg);
  const lines = st.lines;
  const presetText = () => lines[((promptIndex % lines.length) + lines.length) % lines.length];
  const llm = (cfg && cfg.llm) || {};
  const baseOk = /^https?:\/\//i.test(String(llm.baseUrl || ''));
  const localOk = /^https?:\/\/(localhost|127\.0\.0\.1|\[::1\])/i.test(String(llm.baseUrl || ''));
  const usable = st.useLLM && baseOk && (Boolean(llm.apiKey) || localOk);
  if (usable) {
    try {
      const sys = buildSystemPrompt(cfg, { motions, emotions, modelInfo });
      const res = await fetchImpl(joinUrl(llm.baseUrl, '/chat/completions'), {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          ...(llm.apiKey ? { Authorization: `Bearer ${llm.apiKey}` } : {}),
        },
        body: JSON.stringify({
          model: llm.model,
          messages: [
            { role: 'system', content: sys },
            { role: 'user', content: buildIdlePrompt({ cfg, silentSeconds }) },
          ],
          stream: false,
          temperature: Number(llm.temperature) || 0.8,
          max_tokens: 160,
        }),
        signal: AbortSignal.timeout(18000),
      });
      if (res && res.ok) {
        const j = await res.json().catch(() => null);
        const text = String(j?.choices?.[0]?.message?.content ?? '').trim();
        if (text) return { text, source: 'llm' };
      }
    } catch { /* 网络失败 / 超时 → 回退内置台词 */ }
  }
  return { text: presetText(), source: 'preset' };
}

/**
 * 空闲主动搭话计时器。
 * 事件：
 *  - touchUser()        用户发消息 / 重置对话时调用：清零连续次数并重新计时
 *  - noteBotActivity()  机器人刚说过话（不重置用户沉默计时，只用于 isBusy 判断）
 *  - reschedule()       配置变更后重新计算下一次触发时间
 */
export class IdleTalker {
  constructor({
    getConfig,
    getContext = () => ({}),
    canSpeak = () => true,
    isBusy = () => false,
    onPrompt = null,
    fetchImpl = fetch,
    setTimeoutImpl = setTimeout,
    clearTimeoutImpl = clearTimeout,
    now = () => Date.now(),
    log = () => {},
  } = {}) {
    this.getConfig = getConfig || (() => ({}));
    this.getContext = getContext;
    this.canSpeak = canSpeak;
    this.isBusy = isBusy;
    this.onPrompt = onPrompt;
    this.fetchImpl = fetchImpl;
    this.setTimeoutImpl = setTimeoutImpl;
    this.clearTimeoutImpl = clearTimeoutImpl;
    this.now = now;
    this.log = log;
    this.started = false;
    this.lastUserAt = null;
    this.nextAt = null;
    this.prompts = 0;       // 本轮沉默里已连续主动开口的次数（用户说话后清零）
    this.seq = 0;           // 累计主动开口次数（用于内置台词按顺序轮换，跨轮不回退）
    this.generating = false;
    this.lastSource = '';
    this._timer = null;
  }

  start() {
    this.started = true;
    this.touchUser('start');
  }

  stop() {
    this.started = false;
    this._clearTimer();
  }

  _clearTimer() {
    if (this._timer) {
      try { this.clearTimeoutImpl(this._timer); } catch {}
      this._timer = null;
    }
  }

  /** 用户说话了：清零连续次数，重新开始沉默计时 */
  touchUser() {
    const st = idleSettings(this.getConfig());
    const t = this.now();
    this.lastUserAt = t;
    this.prompts = 0;
    this.nextAt = t + st.idleSeconds * 1000;
    this._schedule();
  }

  /** 机器人刚说话（只刷新忙碌判断，不动用户沉默计时） */
  noteBotActivity() { /* 由 isBusy 回调外部实现；保留接口便于以后扩展 */ }

  /** 配置变化（开关 / 秒数 / 次数上限）后重新安排 */
  reschedule() {
    const st = idleSettings(this.getConfig());
    if (!this.started || !st.enabled) { this._clearTimer(); return; }
    const t = this.now();
    if (this.prompts >= st.maxPrompts) { this._clearTimer(); return; }
    if (this.prompts === 0) this.nextAt = (this.lastUserAt ?? t) + st.idleSeconds * 1000;
    else this.nextAt = Math.max(this.nextAt ?? 0, t + st.idleSeconds * 1000);
    this._schedule();
  }

  _schedule(delayMs) {
    this._clearTimer();
    if (!this.started) return;
    const st = idleSettings(this.getConfig());
    if (!st.enabled || this.prompts >= st.maxPrompts) return;
    const t = this.now();
    const due = this.nextAt ?? (t + st.idleSeconds * 1000);
    const delay = delayMs != null ? delayMs : Math.max(0, due - t);
    this._timer = this.setTimeoutImpl(() => { this._timer = null; this._tick(); }, Math.max(0, delay));
    if (this._timer && typeof this._timer.unref === 'function') this._timer.unref();
  }

  async _tick() {
    if (!this.started) return;
    const cfg = this.getConfig();
    const st = idleSettings(cfg);
    if (!st.enabled) return;
    if (this.prompts >= st.maxPrompts) return;
    const t = this.now();
    if (this.nextAt != null && t < this.nextAt - 50) { this._schedule(this.nextAt - t); return; }
    if (this.generating) { this._schedule(2000); return; }
    // 窗口没开 / 角色正在回复或朗读 → 稍后再看，不消耗次数
    if (!this.canSpeak() || this.isBusy()) { this._schedule(3000); return; }

    const lineIdx = this.seq;
    this.seq += 1;
    this.prompts += 1;
    this.nextAt = t + st.idleSeconds * 1000;
    this.generating = true;
    let text = '';
    try {
      const ctx = this.getContext() || {};
      const r = await generateIdleLine({
        cfg,
        emotions: ctx.emotions || [],
        motions: ctx.motions || [],
        modelInfo: ctx.modelInfo || null,
        silentSeconds: st.idleSeconds,
        promptIndex: lineIdx,
        fetchImpl: this.fetchImpl,
      });
      text = r.text;
      this.lastSource = r.source;
    } catch (e) {
      this.log('生成主动搭话失败：' + (e?.message || e));
    }
    this.generating = false;
    // 生成期间用户说话了（prompts 被清零）→ 放弃这条主动消息
    if (!this.started || this.prompts === 0) { this._schedule(); return; }
    if (text && typeof this.onPrompt === 'function') {
      try { await this.onPrompt(text, { prompts: this.prompts, source: this.lastSource, idleSeconds: st.idleSeconds }); }
      catch (e) { this.log('发送主动搭话失败：' + (e?.message || e)); }
    }
    this._schedule();
  }

  snapshot() {
    const st = idleSettings(this.getConfig());
    return {
      enabled: st.enabled,
      idleSeconds: st.idleSeconds,
      maxPrompts: st.maxPrompts,
      prompts: this.prompts,
      generating: this.generating,
      lastSource: this.lastSource,
      lastUserAt: this.lastUserAt,
      nextPromptAt: (st.enabled && this.prompts < st.maxPrompts) ? this.nextAt : null,
    };
  }
}