// 字对口型（lipsync.js）单元测试：字符→元音口型映射、时间轴构建、逐字包络采样
import test from 'node:test';
import assert from 'node:assert/strict';
import { charViseme, buildLipSlots, sampleLipSlots, VISEME_COUNT } from '../web/js/lipsync.js';

test('charViseme: 假名与拉丁元音映射正确', () => {
  assert.equal(charViseme('あ'), 0);
  assert.equal(charViseme('い'), 1);
  assert.equal(charViseme('う'), 2);
  assert.equal(charViseme('え'), 3);
  assert.equal(charViseme('お'), 4);
  assert.equal(charViseme('ア'), 0);
  assert.equal(charViseme('オ'), 4);
  assert.equal(charViseme('a'), 0);
  assert.equal(charViseme('E'), 3);
  assert.equal(charViseme('i'), 1);
  assert.equal(charViseme('o'), 4);
  assert.equal(charViseme('u'), 2);
  assert.equal(charViseme('A'), 0);
});

test('charViseme: 标点空白返回 -1（闭嘴停顿）', () => {
  for (const ch of [' ', '\n', '，', '。', '！', '？', ',', '.', '!', '?', '、', '…', '—', '“', '(', '【']) {
    assert.equal(charViseme(ch), -1, `char ${JSON.stringify(ch)}`);
  }
});

test('charViseme: 常见汉字按韵母归类，且同字恒定', () => {
  assert.equal(charViseme('你'), 1);   // ni → i
  assert.equal(charViseme('好'), 4);   // hao → o 方向
  assert.equal(charViseme('我'), 4);   // wo → o
  assert.equal(charViseme('的'), 3);   // de → e
  assert.equal(charViseme('是'), 1);   // shi → i
  assert.equal(charViseme('不'), 2);   // bu → u
  assert.equal(charViseme('啊'), 0);   // a
  assert.equal(charViseme('大'), 0);
  for (const ch of ['猫', '狗', '龙', '梦', '龘']) {
    const v1 = charViseme(ch);
    assert.ok(v1 >= 0 && v1 < VISEME_COUNT, `${ch} → ${v1}`);
    assert.equal(charViseme(ch), v1);
  }
});

test('buildLipSlots: 逐字切分，标点作为更长停顿', () => {
  const b = buildLipSlots('你好，世界！');
  assert.equal(b.slots.length, 6);
  const byCh = b.slots.map((s) => s.ch).join('');
  assert.equal(byCh, '你好，世界！');
  assert.equal(b.slots[0].pause, false);
  assert.equal(b.slots[0].end - b.slots[0].start, 1);
  assert.equal(b.slots[2].pause, true); // ，
  assert.ok(b.slots[2].end - b.slots[2].start > 1);
  assert.equal(b.slots[5].pause, true); // ！
  assert.ok(b.slots[5].end - b.slots[5].start > b.slots[2].end - b.slots[2].start);
  assert.equal(b.total, b.slots[b.slots.length - 1].end);
  // 每个非停顿槽位持有一段连续时间，不重叠
  for (let i = 1; i < b.slots.length; i++) assert.equal(b.slots[i].start, b.slots[i - 1].end);
});

test('sampleLipSlots: 字中张口，字边界/停顿闭嘴', () => {
  const b = buildLipSlots('没错');
  const s0 = b.slots[0];
  const mid = sampleLipSlots(b, (s0.start + s0.end) / 2);
  assert.equal(mid.index, 0);
  assert.equal(mid.viseme, s0.viseme);
  assert.ok(mid.env > 0.95, `mid env=${mid.env}`);
  const edge0 = sampleLipSlots(b, s0.start + 1e-4);
  const edge1 = sampleLipSlots(b, s0.end - 1e-4);
  assert.ok(edge0.env < 0.05 && edge1.env < 0.05, `edges ${edge0.env} ${edge1.env}`);
  assert.equal(sampleLipSlots(b, s0.end + 0.5).index, 1);
  // 停顿处
  const bp = buildLipSlots('好。吧');
  const p = sampleLipSlots(bp, bp.slots[1].start + 0.2);
  assert.equal(p.pause, true);
  assert.equal(p.viseme, -1);
  assert.equal(p.env, 0);
  // 空文本安全
  const empty = sampleLipSlots(buildLipSlots(''), 0.5);
  assert.equal(empty.viseme, -1);
  assert.equal(empty.env, 0);
});