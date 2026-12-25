// 情绪推断兜底：让「聊到开心处会开心」对任何接入方式（直连 LLM / AstrBot / 中转插件）都生效。
// 当 AI 回复里没有 [emotion:…] 标签时，根据回复文字、标点与 emoji 打分推断此刻情绪；
// 提示词里已经要求 AI 自己输出情绪标签，这里只是模型偶尔忘记时的安全网（不会覆盖模型自己的选择）。

export const EMOTION_LEXICON = {
  happy: [
    '太好了', '好耶', '开心', '高兴', '快乐', '兴奋', '幸福', '棒极了', '真棒', '好棒', '厉害', '喜欢', '爱你',
    '谢谢', '感谢', '期待', '哈哈', '嘿嘿', '嘻嘻', '笑死', '好玩', '有趣', '好消息', '恭喜', '庆祝', '耶', '赞',
    '美滋滋', '得意', '满足', '太爽', '舒服',
    '😄', '😁', '😄', '😊', '😆', '😂', '🥰', '😍', '🎉', '✨', '❤', '💕', '👍', '🎊',
  ],
  sad: [
    '难过', '伤心', '哭了', '哭哭', '呜呜', '委屈', '失落', '心痛', '心碎', '遗憾', '舍不得', '孤单', '寂寞',
    '抱歉', '对不起', '安慰', '抱抱', '心疼', '低落', '想哭', '难受',
    '😢', '😭', '😞', '😔', '💔', '🥺', '😿',
  ],
  angry: [
    '生气', '气死', '愤怒', '讨厌', '烦死', '烦人', '过分', '恼火', '岂有此理', '欺负', '混蛋', '可恶', '哼',
    '😠', '😡', '💢',
  ],
  surprised: [
    '哇塞', '哇', '真的吗', '居然', '竟然', '天哪', '天啊', '不会吧', '没想到', '惊讶', '震惊', '意外', '惊喜',
    '啊这', '厉害了', '真的假的',
    '😮', '😲', '😱', '🤯',
  ],
  shy: [
    '害羞', '脸红', '不好意思', '别夸', '才没有', '才不是', '讨厌啦', '羞死', '怪不好意思', '别这么说',
    '😳',
  ],
  think: [
    '让我想想', '我想想', '想一想', '思考', '考虑', '琢磨', '怎么说呢', '嗯…', '嗯...', '好像', '似乎', '大概吧',
    '🤔',
  ],
  wink: [
    '开玩笑的', '逗你', '调皮', '才不告诉你', '嘿嘿嘿', '眨眼', '就不告诉你',
    '😉',
  ],
};

// 同分时的优先级（更常见、更外显的情绪优先）
export const EMOTION_PRIORITY = ['happy', 'surprised', 'shy', 'sad', 'angry', 'wink', 'think'];

function countOccurrences(haystack, needle) {
  if (!needle) return 0;
  let count = 0;
  let from = 0;
  for (;;) {
    const i = haystack.indexOf(needle, from);
    if (i === -1) break;
    count += 1;
    from = i + needle.length;
  }
  return count;
}

/** 给文本里出现的情绪关键词打分，返回每个情绪的得分 */
export function scoreEmotions(text) {
  const s = String(text || '');
  const scores = {};
  for (const [emo, words] of Object.entries(EMOTION_LEXICON)) {
    let score = 0;
    for (const w of words) {
      const n = countOccurrences(s, w);
      if (!n) continue;
      // 长词（≥3 个字符，如「讨厌啦」「太好了」）权重更高，避免被短词误伤
      score += n * ([...w].length >= 3 ? 2 : 1);
    }
    if (score > 0) scores[emo] = score;
  }
  return scores;
}

/**
 * 推断回复的情绪。
 * @param {string} text 已去掉标签的纯文本
 * @param {{ allowed?: string[]|Set<string> }} opts allowed：只在这些情绪名里选（来自 PMXChat 情绪表）
 * @returns {string} 情绪名；推断不出来返回 ''
 */
export function inferEmotion(text, { allowed } = {}) {
  const s = String(text || '').trim();
  if (s.length < 1) return '';
  const allow = allowed ? new Set(allowed) : null;
  const scores = scoreEmotions(s);
  let best = '';
  let bestScore = 0;
  for (const emo of EMOTION_PRIORITY) {
    if (allow && !allow.has(emo)) continue;
    const sc = scores[emo] || 0;
    if (sc > bestScore) { best = emo; bestScore = sc; }
  }
  return best;
}