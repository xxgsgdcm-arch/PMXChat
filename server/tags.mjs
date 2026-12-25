// 动作协议：解析 LLM 输出里的 [action:xxx] / [emotion:xxx] 标签（流式安全），句子切分、CQ 码清洗
// 协议文档见 docs/ACTION_PROTOCOL.md

const KIND_MAP = {
  action: 'action',
  motion: 'action',
  '动作': 'action',
  emotion: 'emotion',
  '表情': 'emotion',
  '情绪': 'emotion',
};

export const TAG_PREFIXES = [
  'action:', 'action：', 'motion:', 'motion：',
  'emotion:', 'emotion：', '动作:', '动作：', '表情:', '表情：', '情绪:', '情绪：',
];

const TAG_RE = /^\[(action|motion|emotion|动作|表情|情绪)[:：]\s*([^\[\]\n]{1,40})\]$/i;

// ---------------------------------------------------------------- 伪标签（非协议方括号词）
// AstrBot 陪伴类插件（如 private_companion 的表情反应）或模型自己有时会输出 [kiss] / 【smile】
// 这类「表情 / 神态」词。它们不是本软件的协议标签，如果原样留在文本里，会被 OpenAI / Edge 等
// TTS 一字一字读出来（例如把 [kiss] 念成 "kiss"）。这里统一处理：
//   - 认识的词 → 映射为对应情绪（或内置动作）；
//   - 不认识的 ASCII 方括号词 → 直接丢弃，不进入聊天文本、字幕和朗读。
const PSEUDO_EMOTION_MAP = {
  // 开心
  smile: 'happy', smiles: 'happy', smiling: 'happy', happy: 'happy', joy: 'happy', joyful: 'happy',
  laugh: 'happy', laughs: 'happy', laughing: 'happy', giggle: 'happy', giggles: 'happy', giggling: 'happy',
  chuckle: 'happy', grin: 'happy', grinning: 'happy', excited: 'happy', cheerful: 'happy',
  hug: 'happy', hugs: 'happy', hugging: 'happy', pat: 'happy', pats: 'happy', headpat: 'happy', headpats: 'happy',
  // 害羞
  shy: 'shy', shyly: 'shy', blush: 'shy', blushes: 'shy', blushing: 'shy', embarrassed: 'shy',
  kiss: 'shy', kisses: 'shy', flustered: 'shy',
  // 难过
  sad: 'sad', sadly: 'sad', cry: 'sad', cries: 'sad', crying: 'sad', sob: 'sad', sobs: 'sad', sigh: 'sad', sighs: 'sad',
  disappointed: 'sad', lonely: 'sad',
  // 生气
  angry: 'angry', mad: 'angry', annoyed: 'angry', huff: 'angry', pout: 'angry', pouts: 'angry', pouting: 'angry', sulk: 'angry',
  // 惊讶
  surprised: 'surprised', surprise: 'surprised', shock: 'surprised', shocked: 'surprised', wow: 'surprised',
  gasp: 'surprised', startled: 'surprised', amazed: 'surprised',
  // 思考
  think: 'think', thinking: 'think', hmm: 'think', ponder: 'think', pondering: 'think', confused: 'think',
  // 眨眼 / 调皮
  wink: 'wink', winking: 'wink', playful: 'wink', tease: 'wink', teasing: 'wink',
};
// 没有冒号的方括号动作词（[wave] → action wave），默认与内置动作同名；调用方还可以传入自定义动作名
const PSEUDO_ACTION_WORDS = new Set(['wave', 'nod', 'shake', 'bow', 'clap', 'jump', 'dance', 'stretch', 'shy']);
const PSEUDO_TAG_RE = /^[\[【［]\s*([A-Za-z][A-Za-z _-]{0,23})\s*[\]】］]$/;
const OPEN_BRACKETS = ['[', '【', '［'];
const CLOSE_OF = { '[': ']', '【': '】', '［': '］' };

function nextOpen(s) {
  let idx = -1;
  let ch = '';
  for (const o of OPEN_BRACKETS) {
    const i = s.indexOf(o);
    if (i !== -1 && (idx === -1 || i < idx)) { idx = i; ch = o; }
  }
  return { idx, ch };
}

function plausiblePrefix(buf) {
  // buf 以 '[' 开头且尚未出现 ']'
  if (buf.length > 48) return false;
  const body = buf.slice(1);
  // 可能是 [kiss] / [head pat] 这类伪标签：还没见到 ']'，先攒着等闭合
  if (/^[A-Za-z][A-Za-z _-]{0,23}$/.test(body) || body === '') return true;
  const rest = body.toLowerCase().replace(/^\s+/, '');
  for (const p of TAG_PREFIXES) {
    const pl = p.toLowerCase();
    if (pl.startsWith(rest)) return true; // 仍可能是标签开头
    if (rest.startsWith(pl)) return true; // 已进入参数部分
  }
  return false;
}

/**
 * 流式标签解析器。
 * onText(chunk) 收到应展示/朗读的纯文本；onTag({type:'action'|'emotion', name}) 收到控制指令。
 * motions：可选的自定义动作名列表（用于把 [wave] 这类无冒号伪标签识别成动作）。
 */
export function createTagParser({ onText, onTag, motions } = {}) {
  let buf = '';
  const emitText = (t) => { if (t && onText) onText(t); };
  const emitTag = (tag) => { if (onTag) onTag(tag); };
  const motionSet = new Set([...PSEUDO_ACTION_WORDS, ...(motions || []).map((m) => String(m).toLowerCase())]);

  function drain() {
    for (;;) {
      if (!buf) return;
      const { idx: i, ch: open } = nextOpen(buf);
      if (i === -1) { emitText(buf); buf = ''; return; }
      if (i > 0) { emitText(buf.slice(0, i)); buf = buf.slice(i); }
      const close = buf.indexOf(CLOSE_OF[open]);
      if (close !== -1) {
        const candidate = buf.slice(0, close + 1);
        const m = open === '[' ? TAG_RE.exec(candidate) : null;
        if (m) {
          const kind = KIND_MAP[m[1].toLowerCase()] || 'emotion';
          const name = m[2].trim();
          buf = buf.slice(close + 1);
          if (name) emitTag({ type: kind, name });
          continue;
        }
        // 伪标签：认识的转成情绪/动作，不认识的直接丢弃 —— 绝不进入文本（也就不会被朗读）
        const pm = PSEUDO_TAG_RE.exec(candidate);
        if (pm) {
          const raw = pm[1].trim().toLowerCase();
          const word = raw.replace(/[\s-]+/g, '_');
          const compact = raw.replace(/[\s_-]+/g, '');
          buf = buf.slice(close + 1);
          const emo = PSEUDO_EMOTION_MAP[word] || PSEUDO_EMOTION_MAP[compact];
          if (emo) emitTag({ type: 'emotion', name: emo });
          else if (motionSet.has(word) || motionSet.has(compact)) emitTag({ type: 'action', name: motionSet.has(word) ? word : compact });
          continue;
        }
        emitText(open);
        buf = buf.slice(1);
        continue;
      }
      if (open === '[') {
        if (!plausiblePrefix(buf)) { emitText('['); buf = buf.slice(1); continue; }
        return; // 等待更多分片
      }
      // 【 / ［ 尚未闭合：长度不大时先等一等（可能是 【kiss】 这类伪标签）
      if (buf.length <= 26) return;
      emitText(open); buf = buf.slice(1);
    }
  }

  return {
    push(chunk) { if (chunk) { buf += chunk; drain(); } },
    flush() { if (buf) { emitText(buf); buf = ''; } },
  };
}

/** 对完整文本做一次性解析；opts.motions 可传自定义动作名（用于 [wave] 这类伪标签） */
export function parseTags(text, opts = {}) {
  const tags = [];
  let clean = '';
  const p = createTagParser({ onText: (t) => { clean += t; }, onTag: (t) => tags.push(t), motions: opts.motions });
  p.push(text || '');
  p.flush();
  return { text: clean, tags };
}

/**
 * 朗读前最后一道清洗（任何引擎、任何入口都会经过 server/tts.mjs → 这里）：
 * 去掉残留的协议标签 / [kiss] 【smile】 这类伪标签 / Markdown 记号和行首列表符，
 * 保证「表情、动作」永远不会被 TTS 念出来。
 */
export function sanitizeForTts(text) {
  let s = String(text || '');
  // 1) 协议标签（方括号 / 全角方括号 + 英文或中文冒号）
  s = s.replace(/[\[［]\s*(action|motion|emotion|动作|表情|情绪)\s*[:：][^\]］\n]{0,40}[\]］]/gi, ' ');
  // 2) 任何 ASCII 英文单词的伪标签：[kiss] / 【smile】 / ［hug］ / [head pat]
  s = s.replace(/[\[【［]\s*[A-Za-z][A-Za-z _-]{0,23}\s*[\]】］]/g, ' ');
  // 3) Markdown 强调 / 行首列表符 / 引用符
  s = s.replace(/[*_`#]+/g, ' ');
  s = s.replace(/^\s*[-•·]\s+/gm, ' ');
  // 4) 折叠空白
  s = s.replace(/[\r\n\t]+/g, ' ').replace(/ {2,}/g, ' ').trim();
  return s;
}

const SENT_END = new Set(['。', '！', '？', '!', '?', '…', '～', '~', '\n', '；', ';']);
const SENT_TRAIL = new Set(['”', '’', '"', '）', ')', '】', '」', '』', '》', '…', '！', '？', '!', '?', '。']);
const SOFT_BREAK = new Set(['，', ',', '、', '：', ':', ' ', '—']);

/** 把流式文本切成适合逐句 TTS 的句子 */
export function createSentenceSplitter(onSentence, { maxLen = 60 } = {}) {
  let buf = '';
  function cut(len) {
    const s = buf.slice(0, len).trim();
    buf = buf.slice(len);
    if (s) onSentence(s);
  }
  return {
    push(text) {
      buf += text;
      for (;;) {
        let end = -1;
        for (let i = 0; i < buf.length; i++) {
          if (SENT_END.has(buf[i])) { end = i + 1; break; }
        }
        if (end !== -1) {
          while (end < buf.length && SENT_TRAIL.has(buf[end])) end++;
          cut(end);
          continue;
        }
        if (buf.length > maxLen) {
          let idx = -1;
          for (let i = Math.min(buf.length - 1, maxLen); i >= Math.floor(maxLen / 3); i--) {
            if (SOFT_BREAK.has(buf[i])) { idx = i + 1; break; }
          }
          cut(idx > 0 ? idx : maxLen);
          continue;
        }
        break;
      }
    },
    flush() {
      const s = buf.trim();
      buf = '';
      if (s) onSentence(s);
    },
  };
}

/** 是否有可朗读内容（去掉纯标点/空白） */
export function isSpeakable(text) {
  return /[\p{L}\p{N}]/u.test(text || '');
}

/** 清洗 OneBot CQ 码，返回纯文本 */
export function stripCQ(text) {
  return String(text || '')
    .replace(/\[CQ:[^\]]*\]/g, '')
    .replace(/&#91;/g, '[')
    .replace(/&#93;/g, ']')
    .replace(/&#44;/g, ',')
    .replace(/&amp;/g, '&')
    .trim();
}

/** OneBot 消息段 / CQ 字符串 → 纯文本 */
export function oneBotMessageToText(message) {
  if (typeof message === 'string') return stripCQ(message);
  if (!Array.isArray(message)) return String(message ?? '');
  let out = '';
  for (const seg of message) {
    if (!seg || typeof seg !== 'object') continue;
    const data = seg.data || {};
    switch (seg.type) {
      case 'text': out += data.text || ''; break;
      case 'at': out += `@${data.qq || ''} `; break;
      case 'face': out += ''; break;
      case 'image': out += '[图片]'; break;
      case 'record': out += '[语音]'; break;
      case 'reply': break;
      default: break;
    }
  }
  return stripCQ(out);
}