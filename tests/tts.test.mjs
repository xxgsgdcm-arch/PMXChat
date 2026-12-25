// TTS 引擎单元测试：OpenAI / ElevenLabs(BreezeBlue) 双风格自动识别、风格间切换、回退标记
import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

// 缓存目录跟随 PMXCHAT_HOME（必须在导入 tts.mjs 之前设置）
const tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), 'pmxchat-tts-test-'));
process.env.PMXCHAT_HOME = tmpHome;
const { TTSService } = await import('../server/tts.mjs');

const AUDIO = Buffer.alloc(1024, 7); // 1KB 伪音频（>200 字节即视为有效缓存）

async function startMock() {
  const hits = [];
  const server = http.createServer((req, res) => {
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => {
      let body = null;
      try { body = JSON.parse(Buffer.concat(chunks).toString('utf8')); } catch {}
      hits.push({ method: req.method, url: req.url, headers: req.headers, body });
      // 默认：/audio/speech 404（模拟 BreezeBlue 没有 OpenAI 接口），ElevenLabs 风格 200
      if (/\/text-to-speech\//.test(req.url)) {
        if (/voc_missing/.test(req.url)) { res.writeHead(404, { 'Content-Type': 'application/json' }); res.end('{"error":"voice not found"}'); return; }
        res.writeHead(200, { 'Content-Type': 'audio/mpeg' }); res.end(AUDIO); return;
      }
      if (/\/audio\/speech/.test(req.url)) {
        if (/mode_openai/.test(req.url)) { res.writeHead(404); res.end('nf'); return; }
        res.writeHead(404, { 'Content-Type': 'application/json' }); res.end('{"error":"not found"}'); return;
      }
      res.writeHead(404); res.end('nf');
    });
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const port = server.address().port;
  return { port, hits, baseUrl: `http://127.0.0.1:${port}/v1`, close: () => new Promise((r) => server.close(r)) };
}

function makeCfg(baseUrl, openai) {
  return {
    tts: {
      enabled: true, engine: 'openai', fallback: false,
      openai: { baseUrl, apiKey: 'test-key', model: 'breeze-tts-2', voice: 'voc_test', format: 'mp3', style: 'auto', language: 'zh', ...openai },
    },
  };
}

test('TTS(OpenAI 兼容)：音色为 voc_ 开头时自动走 ElevenLabs/BreezeBlue 风格，不再回退 Edge', async () => {
  const mock = await startMock();
  try {
    const svc = new TTSService(() => makeCfg(mock.baseUrl, { voice: 'voc_abc' }));
    const r = await svc.synthesize('你好，测试一下 BreezeBlue');
    assert.equal(r.engine, 'openai');
    assert.equal(r.fallbackFrom, undefined);
    assert.equal(mock.hits.length, 1);
    const hit = mock.hits[0];
    assert.equal(hit.url, '/v1/text-to-speech/voc_abc?output_format=mp3');
    assert.equal(hit.headers['xi-api-key'], 'test-key');
    assert.equal(hit.headers.authorization, 'Bearer test-key');
    assert.deepEqual(hit.body, { text: '你好，测试一下 BreezeBlue', model_id: 'breeze-tts-2', language_code: 'zh' });
    const file = path.join(tmpHome, 'assets', 'cache', 'tts', path.basename(r.url));
    assert.ok(fs.existsSync(file) && fs.statSync(file).size === AUDIO.length);
  } finally { await mock.close(); }
});

test('TTS(OpenAI 兼容)：普通音色走 OpenAI 风格 /audio/speech', async () => {
  const mock = await startMock();
  try {
    // 让 /audio/speech 返回成功需要单独 mock：包一层改写响应
    const ok = http.createServer((req, res) => {
      const chunks = [];
      req.on('data', (c) => chunks.push(c));
      req.on('end', () => {
        mock.hits.push({ url: req.url, headers: req.headers, body: JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}') });
        res.writeHead(200, { 'Content-Type': 'audio/mpeg' }); res.end(AUDIO);
      });
    });
    await new Promise((r) => ok.listen(0, '127.0.0.1', r));
    try {
      const baseUrl = `http://127.0.0.1:${ok.address().port}/v1`;
      const svc = new TTSService(() => makeCfg(baseUrl, { voice: 'alloy', model: 'tts-1' }));
      const r = await svc.synthesize('openai style');
      assert.equal(r.engine, 'openai');
      assert.equal(r.fallbackFrom, undefined);
      assert.equal(mock.hits[0].url, '/v1/audio/speech');
      assert.equal(mock.hits[0].body.voice, 'alloy');
      assert.equal(mock.hits[0].body.input, 'openai style');
      assert.equal(mock.hits[0].body.model, 'tts-1');
    } finally { await new Promise((r) => ok.close(r)); }
  } finally { await mock.close(); }
});

test('TTS(OpenAI 兼容)：style=auto 先试 EleventLabs 风格 404 后自动换 OpenAI 风格成功', async () => {
  // 构造：ElevenLabs 风格 404（voc_missing），OpenAI 风格 200
  const hits = [];
  const srv = http.createServer((req, res) => {
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => {
      hits.push({ url: req.url, body: JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}') });
      if (/\/text-to-speech\//.test(req.url)) { res.writeHead(404); res.end('nf'); return; }
      res.writeHead(200, { 'Content-Type': 'audio/mpeg' }); res.end(AUDIO);
    });
  });
  await new Promise((r) => srv.listen(0, '127.0.0.1', r));
  try {
    const baseUrl = `http://127.0.0.1:${srv.address().port}/v1`;
    const svc = new TTSService(() => makeCfg(baseUrl, { voice: 'voc_missing' }));
    const r = await svc.synthesize('双风格切换');
    assert.equal(r.engine, 'openai');
    assert.equal(r.fallbackFrom, undefined);
    assert.equal(hits.length, 2);
    assert.match(hits[0].url, /\/text-to-speech\/voc_missing/);
    assert.equal(hits[1].url, '/v1/audio/speech');
  } finally { await new Promise((r) => srv.close(r)); }
});

test('TTS：同一句话并发合成只请求一次（in-flight 去重）', async () => {
  let hits = 0;
  const srv = http.createServer((req, res) => {
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => {
      hits += 1;
      setTimeout(() => { res.writeHead(200, { 'Content-Type': 'audio/mpeg' }); res.end(AUDIO); }, 40);
    });
  });
  await new Promise((r) => srv.listen(0, '127.0.0.1', r));
  try {
    const baseUrl = `http://127.0.0.1:${srv.address().port}/v1`;
    const svc = new TTSService(() => makeCfg(baseUrl, { voice: 'alloy' }));
    const [a, b] = await Promise.all([svc.synthesize('并发同一句'), svc.synthesize('并发同一句')]);
    assert.equal(hits, 1);
    assert.equal(a.url, b.url);
    assert.equal(a.engine, 'openai');
  } finally { await new Promise((r) => srv.close(r)); }
});

test('TTS：主引擎失败回退时返回 fallbackFrom / fallbackReason 供前端提示', async () => {
  const svc = new TTSService(() => ({
    tts: { enabled: true, engine: 'openai', fallback: true, openai: { baseUrl: 'http://127.0.0.1:1/v1', apiKey: 'k', voice: 'v' } },
  }));
  svc._synthWith = async (engine) => {
    if (engine === 'openai') throw new Error('404 接口不存在');
    return { url: '/assets/cache/tts/fake.mp3', engine, cached: false };
  };
  const savedPlatform = process.platform;
  const r = await svc.synthesize('回退测试');
  assert.equal(r.engine === 'edge' || r.engine === 'sapi', true, `意外引擎 ${r.engine}`);
  assert.equal(r.fallbackFrom, 'openai');
  assert.match(r.fallbackReason, /404/);
  assert.equal(process.platform, savedPlatform);
});

test('TTS：朗读前会清洗情绪 / 伪标签，标签一个字都不会被念出来', async () => {
  const mock = await startMock();
  try {
    const svc = new TTSService(() => makeCfg(mock.baseUrl, { voice: 'voc_clean' }));
    const r = await svc.synthesize('[emotion:happy] 你好呀[kiss] [action:wave]');
    assert.match(r.url, /\.mp3$/);
    assert.equal(mock.hits.length, 1);
    assert.equal(mock.hits[0].body.text, '你好呀');
    assert.equal(mock.hits[0].body.language_code, 'zh');
    // 纯标签（没剩下可读文字）→ 不合成、不发请求
    const empty = await svc.synthesize('[emotion:happy] [kiss] 【smile】');
    assert.equal(empty, null);
    assert.equal(mock.hits.length, 1);
  } finally { await mock.close(); }
});

test('TTS(OpenAI 兼容)：遇到 429 RATE_LIMITED（单 Key 并发上限）会退避重试，不再直接回退 Edge 变声', async () => {
  let calls = 0;
  const srv = http.createServer((req, res) => {
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => {
      calls += 1;
      if (calls === 1) {
        res.writeHead(429, { 'Content-Type': 'application/json' });
        res.end('{"error":{"code":"RATE_LIMITED","message":"Key 并发已达上限"}}');
        return;
      }
      res.writeHead(200, { 'Content-Type': 'audio/mpeg' });
      res.end(AUDIO);
    });
  });
  await new Promise((r) => srv.listen(0, '127.0.0.1', r));
  try {
    const baseUrl = `http://127.0.0.1:${srv.address().port}/v1`;
    const svc = new TTSService(() => ({
      tts: { enabled: true, engine: 'openai', fallback: true, openai: { baseUrl, apiKey: 'k', model: 'breeze-tts-2', voice: 'voc_429', format: 'mp3', style: 'elevenlabs', language: 'zh' } },
    }));
    const r = await svc.synthesize('429 重试测试');
    assert.equal(r.engine, 'openai');
    assert.equal(r.fallbackFrom, undefined);
    assert.equal(calls, 2, '第一次 429 后应重试一次成功');
  } finally { await new Promise((r) => srv.close(r)); }
});