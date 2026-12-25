// LLM 对话引擎 单元测试（本地 mock OpenAI 兼容服务）
import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { ChatSession, buildSystemPrompt, joinUrl, testLLM } from '../server/llm.mjs';

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/** 起一个可编排响应的 mock LLM 服务 */
async function startMock(handler) {
  const calls = [];
  const server = http.createServer((req, res) => {
    let body = '';
    req.on('data', (c) => { body += c; });
    req.on('end', () => {
      let json = {};
      try { json = JSON.parse(body || '{}'); } catch {}
      calls.push({ url: req.url, headers: req.headers, body: json });
      handler(json, res, req);
    });
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const port = server.address().port;
  return { baseUrl: `http://127.0.0.1:${port}/v1`, calls, close: () => new Promise((r) => server.close(r)) };
}

function sseStream(chunks, res) {
  res.writeHead(200, { 'Content-Type': 'text/event-stream; charset=utf-8', 'Cache-Control': 'no-cache' });
  let i = 0;
  const timer = setInterval(() => {
    if (i < chunks.length) res.write(`data: ${JSON.stringify({ choices: [{ index: 0, delta: { content: chunks[i++] } }] })}\n\n`);
    else { res.write('data: [DONE]\n\n'); clearInterval(timer); res.end(); }
  }, 8);
  res.on('close', () => clearInterval(timer));
}

function makeCfg(baseUrl, over = {}) {
  return {
    character: { name: '小光' },
    llm: {
      baseUrl, apiKey: 'test-key', model: 'mock-model', temperature: 0.7, maxTokens: 256, contextTurns: 12, systemPrompt: '',
      ...over,
    },
  };
}

const SYS_PROMPT = '你是在测试中使用的系统提示词';

test('joinUrl：拼接端点并容忍尾部斜杠', () => {
  assert.equal(joinUrl('https://api.deepseek.com/v1', '/chat/completions'), 'https://api.deepseek.com/v1/chat/completions');
  assert.equal(joinUrl('https://api.deepseek.com/v1/', 'chat/completions'), 'https://api.deepseek.com/v1/chat/completions');
  assert.equal(joinUrl('', '/chat/completions'), '/chat/completions');
});

test('buildSystemPrompt：包含角色名、可用动作、情绪列表与模型信息', () => {
  const p = buildSystemPrompt(makeCfg('http://x/v1'), {
    motions: ['待机', 'wave'], emotions: ['happy', 'sad'], modelInfo: { model: 'models/a.pmx', morphs: ['あ', '笑い'], bones: ['頭'] },
  });
  assert.match(p, /你是「小光」/);
  assert.match(p, /待机、wave/);
  assert.match(p, /happy=开心/);
  assert.match(p, /sad=难过/);
  assert.match(p, /neutral=恢复平静/);
  assert.match(p, /自然使用情绪/);
  assert.match(p, /\[emotion:情绪\]/);
  assert.match(p, /\[action:动作名\]/);
  assert.match(p, /models\/a\.pmx/);
  assert.match(p, /笑い/);
});

test('buildSystemPrompt：自定义人设追加在默认规则前；完整自定义（含两种标签）直接采用', () => {
  const cfg = makeCfg('http://x/v1', { systemPrompt: '你是一只傲娇的猫娘。' });
  const p = buildSystemPrompt(cfg);
  assert.ok(p.startsWith('你是一只傲娇的猫娘。'));
  assert.match(p, /【说话规则】/);

  const full = '自定义完整人格 [emotion:x] [action:y]';
  assert.equal(buildSystemPrompt(makeCfg('http://x/v1', { systemPrompt: full })), full);
});

test('ChatSession.chat：流式增量、流式标签剥离、历史记录、请求体正确', async () => {
  const mock = await startMock((json, res) => sseStream(['好呀，', '我来', '啦！[emo', 'tion:ha', 'ppy][act', 'ion:wave]', '今天想聊点什么？'], res));
  try {
    const session = new ChatSession();
    const deltas = [];
    const tags = [];
    let done = null;
    const cfg = makeCfg(mock.baseUrl);
    const r = await session.chat('你好呀', cfg, {
      motions: ['wave'], emotions: ['happy'], modelInfo: { model: 'm', morphs: [] },
      onDelta: (t) => deltas.push(t), onTag: (t) => tags.push(t), onDone: (d) => { done = d; },
    });
    assert.equal(r.text, '好呀，我来啦！今天想聊点什么？');
    assert.equal(r.raw, '好呀，我来啦！[emotion:happy][action:wave]今天想聊点什么？');
    assert.deepEqual(r.tags, [{ type: 'emotion', name: 'happy' }, { type: 'action', name: 'wave' }]);
    assert.equal(deltas.join(''), '好呀，我来啦！今天想聊点什么？');
    assert.equal(tags.length, 2);
    assert.deepEqual(done, r);
    // 标签不应出现在任何 onDelta 分片里
    assert.ok(deltas.every((d) => !d.includes('[')));

    // 请求体
    const call = mock.calls[0];
    assert.equal(call.url, '/v1/chat/completions');
    assert.equal(call.headers.authorization, 'Bearer test-key');
    assert.equal(call.body.model, 'mock-model');
    assert.equal(call.body.stream, true);
    assert.equal(call.body.temperature, 0.7);
    assert.equal(call.body.max_tokens, 256);
    assert.equal(call.body.messages[0].role, 'system');
    assert.match(call.body.messages[0].content, /wave/);
    assert.deepEqual(call.body.messages.at(-1), { role: 'user', content: '你好呀' });

    // 历史：user + assistant(raw，保留标签供模型学习格式)
    assert.equal(session.size, 2);
    assert.equal(session.history[1].role, 'assistant');
    assert.equal(session.history[1].content, r.raw);

    // 第二轮：携带历史
    await session.chat('第二句', cfg, {});
    const msgs = mock.calls[1].body.messages;
    assert.equal(msgs.length, 4);
    assert.equal(msgs[1].content, '你好呀');
    assert.equal(msgs[2].role, 'assistant');
    assert.equal(msgs[3].content, '第二句');
  } finally { await mock.close(); }
});

test('ChatSession.chat：contextTurns 限制历史长度；reset 清空', async () => {
  const mock = await startMock((json, res) => sseStream(['嗯'], res));
  try {
    const session = new ChatSession();
    const cfg = makeCfg(mock.baseUrl, { contextTurns: 1 });
    for (let i = 0; i < 4; i++) await session.chat(`第${i}句`, cfg, {});
    assert.equal(session.size, 2); // 只保留最近 1 轮
    assert.equal(session.history[0].content, '第3句');
    const lastMsgs = mock.calls[3].body.messages;
    assert.equal(lastMsgs.length, 4); // system + 1轮历史 + 当前
    session.reset();
    assert.equal(session.size, 0);
  } finally { await mock.close(); }
});

test('ChatSession.chat：兼容非流式 JSON 响应', async () => {
  const mock = await startMock((json, res) => {
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ choices: [{ message: { role: 'assistant', content: '你好[emotion:shy]' } }] }));
  });
  try {
    const session = new ChatSession();
    const r = await session.chat('hi', makeCfg(mock.baseUrl), {});
    assert.equal(r.text, '你好');
    assert.deepEqual(r.tags, [{ type: 'emotion', name: 'shy' }]);
  } finally { await mock.close(); }
});

test('ChatSession.chat：错误场景（无 Key / HTTP 错误 / 空回复 / 非法地址）', async () => {
  const session = new ChatSession();
  await assert.rejects(
    () => session.chat('hi', makeCfg('https://api.deepseek.com/v1', { apiKey: '' }), {}),
    /还没有填写 LLM API Key/,
  );
  await assert.rejects(() => session.chat('hi', makeCfg('not-a-url'), {}), /接口地址无效/);

  const mockErr = await startMock((json, res) => { res.writeHead(401, { 'Content-Type': 'application/json' }); res.end('{"error":{"message":"Invalid API key"}}'); });
  try {
    await assert.rejects(() => session.chat('hi', makeCfg(mockErr.baseUrl), {}), /HTTP 401.*Invalid API key/);
    assert.equal(session.size, 0); // 失败不写入历史
  } finally { await mockErr.close(); }

  const mockEmpty = await startMock((json, res) => sseStream(['  '], res));
  try {
    await assert.rejects(() => session.chat('hi', makeCfg(mockEmpty.baseUrl), {}), /空回复/);
    assert.equal(session.size, 0);
  } finally { await mockEmpty.close(); }

  // 只含标签的回复不算空回复：文本为空但标签照常返回
  const mockTagOnly = await startMock((json, res) => sseStream(['[emotion:happy]'], res));
  try {
    const r = await session.chat('hi', makeCfg(mockTagOnly.baseUrl), {});
    assert.equal(r.text, '');
    assert.deepEqual(r.tags, [{ type: 'emotion', name: 'happy' }]);
  } finally { await mockTagOnly.close(); }
});

test('ChatSession.chat：网络不可达给出可读错误', async () => {
  const session = new ChatSession();
  // 找一个几乎肯定没人监听的端口
  const srv = http.createServer();
  await new Promise((r) => srv.listen(0, '127.0.0.1', r));
  const deadPort = srv.address().port;
  await new Promise((r) => srv.close(r));
  await assert.rejects(() => session.chat('hi', makeCfg(`http://127.0.0.1:${deadPort}/v1`), {}), /无法连接 LLM 服务/);
});

test('ChatSession.chat：AbortSignal 中断抛出 AbortError 且不写历史', async () => {
  const mock = await startMock((json, res) => sseStream(['很长', '很长', '很长', '很长', '很长', '很长', '很长', '很长', '很长', '很长'], res));
  try {
    const session = new ChatSession();
    const ac = new AbortController();
    const p = session.chat('hi', makeCfg(mock.baseUrl), { signal: ac.signal, onDelta: () => ac.abort() });
    await assert.rejects(() => p, (e) => e.name === 'AbortError');
    await sleep(30);
    assert.equal(session.size, 0);
  } finally { await mock.close(); }
});

test('testLLM：非流式连通性测试与哨兵密钥还原', async () => {
  const mock = await startMock((json, res) => {
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ model: 'mock-model', choices: [{ message: { content: '你好' } }] }));
  });
  try {
    const cfg = makeCfg(mock.baseUrl);
    const r = await testLLM(cfg);
    assert.deepEqual(r, { ok: true, reply: '你好', model: 'mock-model' });
    assert.equal(mock.calls[0].body.stream, false);
    assert.equal(mock.calls[0].headers.authorization, 'Bearer test-key');
    // 前端设置页传来的哨兵密钥应还原为旧值
    await testLLM(cfg, { apiKey: '__SECRET__' });
    assert.equal(mock.calls[1].headers.authorization, 'Bearer test-key');
  } finally { await mock.close(); }
});