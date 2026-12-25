// TTS 低延迟管线单元测试：并发合成 + 严格保序下发 + 打断跳过 + 错误隔离 + 首句低延迟切分
import test from 'node:test';
import assert from 'node:assert/strict';
import { createTtsQueue, splitSentencesForTts } from '../server/ttsqueue.mjs';

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

test('TTS 队列：并发合成（最多 2 路），但 tts:ready 严格按句子顺序下发', async () => {
  const events = [];
  let active = 0, maxActive = 0;
  const delays = { 0: 120, 1: 20, 2: 20, 3: 20 }; // 第一句最慢，后面的更快（串行需要 180ms）
  const queue = createTtsQueue({
    concurrency: 2,
    synthesize: async (text) => {
      active += 1; maxActive = Math.max(maxActive, active);
      const idx = Number(text.slice(1));
      await sleep(delays[idx]);
      active -= 1;
      return { url: `/tts/${idx}.mp3`, engine: 'mock' };
    },
    broadcast: (type, payload) => events.push({ type, ...payload }),
  });
  const t0 = Date.now();
  for (let i = 0; i < 4; i++) queue.enqueue({ id: 'm1', seq: i, text: `#${i}`, emotion: 'happy', isCancelled: () => false });
  for (let i = 0; i < 80 && events.length < 4; i++) await sleep(10);
  const elapsed = Date.now() - t0;
  assert.equal(maxActive, 2, '应该并发 2 路合成');
  assert.deepEqual(events.map((e) => e.type), ['tts:ready', 'tts:ready', 'tts:ready', 'tts:ready']);
  assert.deepEqual(events.map((e) => e.seq), [0, 1, 2, 3], '下发顺序必须与句子顺序一致');
  assert.equal(events[0].url, '/tts/0.mp3');
  // 串行需要 120+20+20+20=180ms；两路并发 + 保序：第一句 120ms 回来时第 2 句早已就绪，随后 2/3 并行 20ms → 约 140ms
  assert.ok(elapsed < 175, `并发应缩短总耗时，实际 ${elapsed}ms（串行需 180ms）`);
  assert.equal(queue.pending, 0);
  assert.equal(queue.emitted, 4);
});

test('TTS 队列：被取消的句子跳过且不影响后续句子；合成失败下发 tts:error 后继续', async () => {
  const events = [];
  const queue = createTtsQueue({
    concurrency: 2,
    synthesize: async (text) => {
      if (text === 'x0') { await sleep(40); return { url: '/0.mp3', engine: 'mock' }; }
      if (text === 'x1') { await sleep(10); throw new Error('合成炸了'); }
      await sleep(5); return { url: `/x${text.slice(1)}.mp3`, engine: 'mock' };
    },
    broadcast: (type, payload) => events.push({ type, ...payload }),
  });
  queue.enqueue({ id: 'a', seq: 0, text: 'x0', isCancelled: () => true }); // 已被打断
  queue.enqueue({ id: 'a', seq: 1, text: 'x1', isCancelled: () => false }); // 报错
  queue.enqueue({ id: 'a', seq: 2, text: 'x2', isCancelled: () => false });
  for (let i = 0; i < 60 && events.length < 2; i++) await sleep(10);
  assert.deepEqual(events.map((e) => e.type), ['tts:error', 'tts:ready']);
  assert.equal(events[0].seq, 1);
  assert.match(events[0].message, /合成炸了/);
  assert.equal(events[1].seq, 2);
  assert.equal(events[1].url, '/x2.mp3');
  assert.equal(queue.pending, 0);
});

test('splitSentencesForTts：首句过长时在逗号处切短，第一段语音更快出声', () => {
  const out = splitSentencesForTts('好的呀，我这就来帮你看看是什么问题。第二句话在这里！');
  assert.equal(out[0], '好的呀，');
  assert.equal(out[1], '我这就来帮你看看是什么问题。');
  assert.equal(out[2], '第二句话在这里！');
  // 短句不切
  assert.deepEqual(splitSentencesForTts('好呀～'), ['好呀～']);
  // 没有标点的长句按 maxLen 软切
  const long = splitSentencesForTts('一'.repeat(40) + '，' + '二'.repeat(40));
  assert.ok(long.length >= 2);
  // 纯标点不朗读
  assert.deepEqual(splitSentencesForTts('……！！\n'), []);
});

test('TTS 队列：concurrency 可以是函数并实时生效（openai 引擎 1 路串行，其它引擎 2 路并发）', async () => {
  let limit = 1;
  let active = 0, maxActive = 0;
  const queue = createTtsQueue({
    concurrency: () => limit,
    synthesize: async (text) => {
      active += 1; maxActive = Math.max(maxActive, active);
      await sleep(30);
      active -= 1;
      return { url: `/t/${text}.mp3`, engine: 'mock' };
    },
    broadcast: () => {},
  });
  for (let i = 0; i < 3; i++) queue.enqueue({ id: 'm', seq: i, text: `s${i}`, isCancelled: () => false });
  for (let i = 0; i < 100 && (queue.pending > 0 || queue.running > 0); i++) await sleep(10);
  assert.equal(maxActive, 1, '函数返回 1 时应串行合成（避免 BreezeBlue 这类单 Key 并发 1 的接口 429）');
  limit = 2; maxActive = 0;
  for (let i = 0; i < 4; i++) queue.enqueue({ id: 'n', seq: i, text: `t${i}`, isCancelled: () => false });
  for (let i = 0; i < 100 && (queue.pending > 0 || queue.running > 0); i++) await sleep(10);
  assert.equal(maxActive, 2, '函数改回 2 后应恢复并发');
});