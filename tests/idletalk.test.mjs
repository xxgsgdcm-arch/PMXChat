// 久未说话主动开口 单元测试：配置夹紧 / LLM 生成与回退 / 假时钟驱动的空闲计时器
import test from 'node:test';
import assert from 'node:assert/strict';
import { IdleTalker, generateIdleLine, idleSettings, buildIdlePrompt, DEFAULT_IDLE_LINES } from '../server/idletalk.mjs';

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function makeCfg(over = {}, llmOver = {}) {
  return {
    character: { name: '长夜月' },
    llm: { baseUrl: 'https://api.deepseek.com/v1', apiKey: '', model: 'deepseek-chat', temperature: 0.8, systemPrompt: '', ...llmOver },
    idleTalk: { enabled: true, idleSeconds: 180, maxPrompts: 2, useLLM: false, lines: ['在吗？', '喂——', '第三句'], ...over },
  };
}

/** 假时钟：setTimeoutImpl / clearTimeoutImpl / now 三件套，advance 推进并触发到期定时器（含异步 _tick 的微任务） */
function makeClock(start = 1_000_000) {
  let now = start;
  let seq = 1;
  const timers = new Map();
  const flush = async () => { for (let i = 0; i < 24; i++) await Promise.resolve(); };
  return {
    now: () => now,
    setTimeoutImpl: (fn, ms) => { const id = seq++; timers.set(id, { fn, at: now + Math.max(0, ms) }); return id; },
    clearTimeoutImpl: (id) => { timers.delete(id); },
    async advance(ms) {
      const target = now + ms;
      for (;;) {
        let next = null;
        for (const [id, t] of timers) if (t.at <= target && (!next || t.at < next.t.at)) next = { id, t };
        if (!next) break;
        timers.delete(next.id);
        now = Math.max(now, next.t.at);
        next.t.fn();
        await flush();
      }
      now = target;
      await flush();
    },
    pending: () => timers.size,
  };
}

test('idleSettings：默认值 / 上下限夹紧 / 空台词回填默认', () => {
  const d = idleSettings(undefined);
  assert.equal(d.enabled, true);
  assert.equal(d.idleSeconds, 180);
  assert.equal(d.maxPrompts, 2);
  assert.equal(d.useLLM, true);
  assert.deepEqual(d.lines, DEFAULT_IDLE_LINES);

  const lo = idleSettings({ idleTalk: { enabled: false, idleSeconds: 1, maxPrompts: 0, useLLM: false, lines: ['  ', ''] } });
  assert.equal(lo.enabled, false);
  assert.equal(lo.idleSeconds, 15);
  assert.equal(lo.maxPrompts, 1);
  assert.equal(lo.useLLM, false);
  assert.deepEqual(lo.lines, DEFAULT_IDLE_LINES);

  const hi = idleSettings({ idleTalk: { idleSeconds: 999999, maxPrompts: 999, lines: ['a', 'b', 'a'] } });
  assert.equal(hi.idleSeconds, 3600);
  assert.equal(hi.maxPrompts, 10);
  assert.deepEqual(hi.lines, ['a', 'b', 'a']);
});

test('buildIdlePrompt：带上角色名与沉默分钟数', () => {
  const p = buildIdlePrompt({ cfg: makeCfg(), silentSeconds: 180 });
  assert.match(p, /长夜月/);
  assert.match(p, /3 分钟/);
  assert.match(p, /\[emotion:\.\.\.\]/);
});

test('generateIdleLine：配置了直连 LLM 时优先让 LLM 按人设生成一句', async () => {
  const calls = [];
  const fetchImpl = async (url, init) => {
    calls.push({ url, init, body: JSON.parse(init.body) });
    return { ok: true, json: async () => ({ choices: [{ message: { content: '  嗯？好久没听到你的声音了……[emotion:sad]  ' } }] }) };
  };
  const r = await generateIdleLine({ cfg: makeCfg({ useLLM: true }, { apiKey: 'sk-test', model: 'deepseek-chat' }), emotions: ['happy', 'sad'], motions: ['wave'], promptIndex: 0, fetchImpl });
  assert.equal(r.source, 'llm');
  assert.equal(r.text, '嗯？好久没听到你的声音了……[emotion:sad]');
  assert.equal(calls.length, 1);
  assert.match(calls[0].url, /\/chat\/completions$/);
  assert.equal(calls[0].init.headers.Authorization, 'Bearer sk-test');
  assert.equal(calls[0].body.model, 'deepseek-chat');
  assert.equal(calls[0].body.stream, false);
  assert.equal(calls[0].body.messages.length, 2);
  assert.equal(calls[0].body.messages[0].role, 'system');
  assert.match(calls[0].body.messages[0].content, /长夜月/);
  assert.match(calls[0].body.messages[1].content, /分钟没有说话/);
});

test('generateIdleLine：LLM 失败 / 返回空 / 关闭 useLLM / 缺 Key 非本地 → 回退内置台词并按序号轮换', async () => {
  let called = 0;
  const failFetch = async () => { called += 1; throw new Error('network down'); };
  const r1 = await generateIdleLine({ cfg: makeCfg({ useLLM: true }, { apiKey: 'sk-test' }), promptIndex: 1, fetchImpl: failFetch });
  assert.equal(r1.source, 'preset');
  assert.equal(r1.text, '喂——');
  assert.equal(called, 1);

  const emptyFetch = async () => { called += 1; return { ok: true, json: async () => ({ choices: [{ message: { content: '   ' } }] }) }; };
  const r2 = await generateIdleLine({ cfg: makeCfg({ useLLM: true }, { apiKey: 'sk-test' }), promptIndex: 2, fetchImpl: emptyFetch });
  assert.equal(r2.source, 'preset');
  assert.equal(r2.text, '第三句');

  const httpErr = async () => { called += 1; return { ok: false, status: 402 }; };
  const r3 = await generateIdleLine({ cfg: makeCfg({ useLLM: true }, { apiKey: 'sk-test' }), promptIndex: 5, fetchImpl: httpErr });
  assert.equal(r3.source, 'preset');
  assert.equal(r3.text, '第三句', '序号超出后循环轮换');

  // 关闭 useLLM：不发请求
  const before = called;
  const r4 = await generateIdleLine({ cfg: makeCfg({ useLLM: false }, { apiKey: 'sk-test' }), promptIndex: 0, fetchImpl: failFetch });
  assert.equal(r4.source, 'preset');
  assert.equal(called, before);

  // 没配 Key 且不是本地地址：不发请求，直接用台词
  const r5 = await generateIdleLine({ cfg: makeCfg({ useLLM: true }, { apiKey: '', baseUrl: 'https://api.deepseek.com/v1' }), promptIndex: 0, fetchImpl: failFetch });
  assert.equal(r5.source, 'preset');
  assert.equal(called, before);
});

test('generateIdleLine：本地 LLM（localhost）不需要 API Key 也会尝试调用', async () => {
  let called = 0;
  const fetchImpl = async () => { called += 1; return { ok: true, json: async () => ({ choices: [{ message: { content: '在呀！' } }] }) }; };
  const r = await generateIdleLine({ cfg: makeCfg({ useLLM: true }, { apiKey: '', baseUrl: 'http://127.0.0.1:11434/v1' }), promptIndex: 0, fetchImpl });
  assert.equal(called, 1);
  assert.equal(r.source, 'llm');
  assert.equal(r.text, '在呀！');
});

test('IdleTalker：沉默超时才开口；最多连续 maxPrompts 次；touchUser 重置计数与计时', async () => {
  const clock = makeClock();
  const prompts = [];
  const talker = new IdleTalker({
    getConfig: () => makeCfg(),
    canSpeak: () => true,
    isBusy: () => false,
    onPrompt: (text, meta) => { prompts.push({ text, ...meta }); },
    setTimeoutImpl: clock.setTimeoutImpl,
    clearTimeoutImpl: clock.clearTimeoutImpl,
    now: clock.now,
  });
  talker.start();
  await clock.advance(179_000);
  assert.equal(prompts.length, 0, '未到 180 秒不应开口');
  await clock.advance(1_000);
  assert.equal(prompts.length, 1);
  assert.equal(prompts[0].text, '在吗？');
  assert.equal(prompts[0].source, 'preset');
  assert.equal(prompts[0].prompts, 1);

  await clock.advance(180_000);
  assert.equal(prompts.length, 2);
  assert.equal(prompts[1].text, '喂——');
  await clock.advance(600_000);
  assert.equal(prompts.length, 2, '达到 maxPrompts=2 后不再连续主动开口');
  assert.equal(clock.pending(), 0, '达到上限后不再留定时器');
  assert.equal(talker.snapshot().nextPromptAt, null);

  talker.touchUser(); // 用户回话 → 清零并重新计时
  assert.equal(talker.snapshot().prompts, 0);
  await clock.advance(179_000);
  assert.equal(prompts.length, 2);
  await clock.advance(1_000);
  assert.equal(prompts.length, 3);
  assert.equal(prompts[2].text, '第三句');
  talker.stop();
  await clock.advance(3600_000);
  assert.equal(prompts.length, 3, 'stop 后不再触发');
});

test('IdleTalker：窗口没开 / 角色正忙时顺延等待，不消耗次数、不打断说话', async () => {
  const clock = makeClock();
  const prompts = [];
  let canSpeak = false;
  let busy = true;
  const talker = new IdleTalker({
    getConfig: () => makeCfg(),
    canSpeak: () => canSpeak,
    isBusy: () => busy,
    onPrompt: (text) => prompts.push(text),
    setTimeoutImpl: clock.setTimeoutImpl,
    clearTimeoutImpl: clock.clearTimeoutImpl,
    now: clock.now,
  });
  talker.start();
  await clock.advance(180_000);
  assert.equal(prompts.length, 0, '界面没开不主动开口');
  canSpeak = true;
  await clock.advance(3_000);
  assert.equal(prompts.length, 0, '角色正忙（生成/朗读）时顺延');
  busy = false;
  await clock.advance(3_000);
  assert.equal(prompts.length, 1, '空闲后立刻补上');
  assert.equal(talker.snapshot().prompts, 1, '顺延期间不消耗次数');
  talker.stop();
});

test('IdleTalker：生成期间用户说话了 → 放弃这条主动消息，不重复打扰', async () => {
  const clock = makeClock();
  const prompts = [];
  let resolveFetch = null;
  const fakeFetch = () => new Promise((res) => { resolveFetch = res; });
  const talker = new IdleTalker({
    getConfig: () => makeCfg({ idleSeconds: 15, maxPrompts: 1, useLLM: true }, { apiKey: 'sk-test' }),
    onPrompt: (text) => prompts.push(text),
    fetchImpl: fakeFetch,
    setTimeoutImpl: clock.setTimeoutImpl,
    clearTimeoutImpl: clock.clearTimeoutImpl,
    now: clock.now,
  });
  talker.start();
  await clock.advance(15_000);
  assert.ok(resolveFetch, '到期后应开始请求 LLM');
  assert.equal(talker.snapshot().generating, true);
  talker.touchUser(); // 生成途中用户说话了
  resolveFetch({ ok: true, json: async () => ({ choices: [{ message: { content: '在吗？' } }] }) });
  await sleep(10);
  assert.equal(prompts.length, 0, '用户已回话，不应再补发主动消息');
  assert.equal(talker.snapshot().generating, false);
  assert.equal(talker.snapshot().prompts, 0);
  talker.stop();
});

test('IdleTalker：LLM 生成成功时 onPrompt 收到 LLM 文本且 source=llm；配置改动 reschedule 生效', async () => {
  const clock = makeClock();
  const prompts = [];
  let cfg = makeCfg({ idleSeconds: 300, useLLM: true }, { apiKey: 'sk-test' });
  const fetchImpl = async () => ({ ok: true, json: async () => ({ choices: [{ message: { content: '好久没动静啦，你在忙吗？[emotion:sad]' } }] }) });
  const talker = new IdleTalker({
    getConfig: () => cfg,
    onPrompt: (text, meta) => prompts.push({ text, ...meta }),
    fetchImpl,
    setTimeoutImpl: clock.setTimeoutImpl,
    clearTimeoutImpl: clock.clearTimeoutImpl,
    now: clock.now,
  });
  talker.start();
  await clock.advance(10_000);
  cfg = makeCfg({ idleSeconds: 30, useLLM: true }, { apiKey: 'sk-test' }); // 用户把 300 秒改成了 30 秒
  talker.reschedule();
  await clock.advance(19_000);
  assert.equal(prompts.length, 0);
  await clock.advance(1_000);
  assert.equal(prompts.length, 1);
  assert.equal(prompts[0].source, 'llm');
  assert.equal(prompts[0].text, '好久没动静啦，你在忙吗？[emotion:sad]');
  // 关闭开关 → 不再触发
  cfg = makeCfg({ idleSeconds: 30, enabled: false });
  talker.reschedule();
  await clock.advance(120_000);
  assert.equal(prompts.length, 1);
  assert.equal(clock.pending(), 0);
  talker.stop();
});