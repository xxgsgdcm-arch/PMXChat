// 情绪推断兜底 + 系统提示词「自然使用情绪」规则 单元测试
import test from 'node:test';
import assert from 'node:assert/strict';
import { inferEmotion, scoreEmotions, EMOTION_LEXICON } from '../server/emotion.mjs';
import { buildSystemPrompt } from '../server/llm.mjs';
import { DEFAULT_CONFIG } from '../server/config.mjs';

test('inferEmotion：开心 / 难过 / 生气 / 惊讶 / 害羞 / 思考 / 俏皮', () => {
  assert.equal(inferEmotion('太好了，今天真开心！'), 'happy');
  assert.equal(inferEmotion('哈哈哈笑死我了'), 'happy');
  assert.equal(inferEmotion('好难过……呜呜'), 'sad');
  assert.equal(inferEmotion('哼，气死我了！'), 'angry');
  assert.equal(inferEmotion('哇，真的吗？太厉害了！'), 'surprised');
  assert.equal(inferEmotion('讨厌啦，别夸我了'), 'shy');
  assert.equal(inferEmotion('嗯……让我想想。'), 'think');
  assert.equal(inferEmotion('开玩笑的，逗你玩呢'), 'wink');
  assert.equal(inferEmotion('今天真开心 😄'), 'happy');
});

test('inferEmotion：平淡文本不硬套情绪；空文本返回空串', () => {
  assert.equal(inferEmotion('今天星期三。'), '');
  assert.equal(inferEmotion(''), '');
  assert.equal(inferEmotion(null), '');
  assert.equal(inferEmotion('   '), '');
});

test('inferEmotion：只从允许的情绪表里选（config 里删掉的情绪不会被推断出来）', () => {
  assert.equal(inferEmotion('太好了，今天真开心！', { allowed: ['sad', 'angry'] }), '');
  assert.equal(inferEmotion('好难过啊', { allowed: ['happy', 'sad'] }), 'sad');
  // 默认配置的 7 种情绪都允许
  assert.equal(inferEmotion('太棒了，好消息！', { allowed: Object.keys(DEFAULT_CONFIG.character.emotions).filter((k) => k !== 'neutral') }), 'happy');
});

test('scoreEmotions：长词权重高于短词（「讨厌啦」判害羞而不是生气）', () => {
  const sc = scoreEmotions('讨厌啦');
  assert.ok(sc.shy > (sc.angry || 0), `shy=${sc.shy} angry=${sc.angry}`);
  assert.ok(Array.isArray(EMOTION_LEXICON.happy) && EMOTION_LEXICON.happy.length > 5);
});

test('buildSystemPrompt：包含「自然使用情绪」规则、情绪含义表与示例，并保留动作规则', () => {
  const prompt = buildSystemPrompt(structuredClone(DEFAULT_CONFIG), {
    motions: ['wave', 'nod', 'idle_look'],
    emotions: ['happy', 'sad', 'shy', 'think'],
  });
  assert.match(prompt, /自然使用情绪/);
  assert.match(prompt, /happy=开心/);
  assert.match(prompt, /shy=害羞/);
  assert.match(prompt, /neutral=恢复平静/);
  assert.match(prompt, /聊得开心/);
  assert.match(prompt, /\[emotion:happy\]/);
  assert.match(prompt, /\[emotion:surprised\]/);
  assert.match(prompt, /可用动作：wave、nod、idle_look/);
  assert.match(prompt, /绝对不要编造列表外的名字/);
  assert.match(prompt, /不要使用 Markdown/);
  assert.equal(prompt.includes('undefined'), false);
});

test('buildSystemPrompt：用户自定义了带标签规则的提示词时原样保留', () => {
  const cfg = structuredClone(DEFAULT_CONFIG);
  cfg.llm.systemPrompt = '自定义人设：[emotion:xx] 和 [action:yy] 规则照旧';
  const prompt = buildSystemPrompt(cfg, { motions: ['wave'], emotions: ['happy'] });
  assert.equal(prompt, '自定义人设：[emotion:xx] 和 [action:yy] 规则照旧');
});