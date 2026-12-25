// AstrBot 中转加速插件 测试：
// 1) 插件源码完整 + zip 可解 + Dashboard JWT 签名 + 插件配置生成（纯函数）
// 2) 用临时 ASTRBOT_HOME 走「接口热安装」与「回退复制」两条路径
// 3) 隔离 PMXCHAT_HOME 起真实服务，走 /api/astrbot/relay、/api/astrbot/bridge、/api/astrbot/bridge/install 与 SSE 事件
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import zlib from 'node:zlib';
import crypto from 'node:crypto';
import net from 'node:net';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const PLUGIN_SRC = path.join(ROOT, 'astrbot_plugin', 'astrbot_plugin_pmxchat_bridge');
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function getFreePort() {
  return new Promise((resolve, reject) => {
    const s = net.createServer();
    s.once('error', reject);
    s.listen(0, '127.0.0.1', () => { const p = s.address().port; s.close(() => resolve(p)); });
  });
}

// ---- 隔离环境（必须在 import 任何 server 模块之前设置，config.mjs 在加载时读取 PMXCHAT_HOME）
const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'pmxchat-bridge-'));
const HOME_DIR = path.join(TMP, 'home');
const FAKE_ASTRBOT = path.join(TMP, 'astrbot');
fs.mkdirSync(path.join(HOME_DIR, 'data'), { recursive: true });
fs.mkdirSync(path.join(FAKE_ASTRBOT, 'data'), { recursive: true });
fs.writeFileSync(path.join(HOME_DIR, 'data', 'config.json'), JSON.stringify({
  mode: 'astrbot',
  tts: { enabled: false, engine: 'off' },
  character: { name: '测试娘' },
  astrbot: { enabled: false, userId: 12345 },
}));
const DASH_PORT = await getFreePort(); // 拿一个空闲端口但不监听 → 模拟 Dashboard 未启动
const DASH_SECRET = 'unit-test-jwt-secret';
fs.writeFileSync(path.join(FAKE_ASTRBOT, 'data', 'cmd_config.json'), JSON.stringify({
  dashboard: { port: DASH_PORT, username: 'astrbot', jwt_secret: DASH_SECRET },
  platform: [],
}));
process.env.PMXCHAT_HOME = HOME_DIR;
process.env.ASTRBOT_HOME = FAKE_ASTRBOT;

const bridgeMod = await import('../server/astrbotbridge.mjs');
const {
  BRIDGE_PLUGIN_NAME, buildPluginConfig, buildPluginZip, createZip, getBridgeInstallInfo,
  installBridgePlugin, readPluginSourceVersion, signDashboardJwt,
} = bridgeMod;

// ---- 迷你 zip 读取器（验证我们手写的 zip 结构合法、能解压回原文）
function readZip(buf) {
  let eocd = -1;
  for (let i = buf.length - 22; i >= 0; i--) {
    if (buf.readUInt32LE(i) === 0x06054b50) { eocd = i; break; }
  }
  assert.ok(eocd >= 0, 'zip 缺少 EOCD');
  const count = buf.readUInt16LE(eocd + 10);
  let off = buf.readUInt32LE(eocd + 16);
  const files = {};
  for (let n = 0; n < count; n++) {
    assert.equal(buf.readUInt32LE(off), 0x02014b50, '中央目录签名错误');
    const method = buf.readUInt16LE(off + 10);
    const crc = buf.readUInt32LE(off + 16);
    const compSize = buf.readUInt32LE(off + 20);
    const rawSize = buf.readUInt32LE(off + 24);
    const nameLen = buf.readUInt16LE(off + 28);
    const extraLen = buf.readUInt16LE(off + 30);
    const commentLen = buf.readUInt16LE(off + 32);
    const localOff = buf.readUInt32LE(off + 42);
    const name = buf.subarray(off + 46, off + 46 + nameLen).toString('utf8');
    assert.equal(buf.readUInt32LE(localOff), 0x04034b50, '本地文件头签名错误');
    const lNameLen = buf.readUInt16LE(localOff + 26);
    const lExtraLen = buf.readUInt16LE(localOff + 28);
    const dataStart = localOff + 30 + lNameLen + lExtraLen;
    const body = buf.subarray(dataStart, dataStart + compSize);
    const data = method === 8 ? zlib.inflateRawSync(body) : body;
    assert.equal(data.length, rawSize, `${name} 解压后长度不一致`);
    assert.equal(zlib.crc32(data) >>> 0, crc, `${name} CRC 不一致`);
    files[name] = data;
    off += 46 + nameLen + extraLen + commentLen;
  }
  return files;
}

test('中转插件源码：四个文件齐全、关键钩子与版本号正确', () => {
  for (const f of ['main.py', 'metadata.yaml', '_conf_schema.json', 'README.md']) {
    assert.ok(fs.existsSync(path.join(PLUGIN_SRC, f)), `缺少 ${f}`);
  }
  const mainPy = fs.readFileSync(path.join(PLUGIN_SRC, 'main.py'), 'utf8');
  assert.match(mainPy, new RegExp(`PLUGIN_NAME\\s*=\\s*["']${BRIDGE_PLUGIN_NAME}["']`));
  assert.match(mainPy, /PRIO_LAST\s*=\s*-500000/);
  assert.match(mainPy, /on_llm_response/);
  assert.match(mainPy, /on_decorating_result/);
  assert.match(mainPy, /_breeze_voice_handled/);
  assert.match(mainPy, /\/api\/astrbot\/relay/);
  assert.match(mainPy, /event\.stop_event\(\)/);
  const meta = fs.readFileSync(path.join(PLUGIN_SRC, 'metadata.yaml'), 'utf8');
  assert.match(meta, new RegExp(`name:\\s*${BRIDGE_PLUGIN_NAME}`));
  const ver = readPluginSourceVersion();
  assert.match(ver, /^\d+\.\d+\.\d+$/);
  const schema = JSON.parse(fs.readFileSync(path.join(PLUGIN_SRC, '_conf_schema.json'), 'utf8'));
  for (const key of ['enable', 'pmxchat_url', 'user_ids', 'bypass_segmented_reply', 'skip_other_voice', 'inject_emotion_prompt', 'emotions', 'actions']) {
    assert.ok(schema[key], `_conf_schema.json 缺少 ${key}`);
  }
});

test('createZip / buildPluginZip：手写 zip 结构合法、可解压回原文', () => {
  // 先测一个故意跨大小写/中文/重复内容的小样例
  const sample = createZip([
    { name: 'a/中文.txt', data: Buffer.from('你好 PMXChat'.repeat(50), 'utf8') },
    { name: 'a/tiny.bin', data: Buffer.from([1, 2, 3]) },
  ]);
  const small = readZip(sample);
  assert.equal(small['a/中文.txt'].toString('utf8'), '你好 PMXChat'.repeat(50));
  assert.deepEqual([...small['a/tiny.bin']], [1, 2, 3]);

  const zip = buildPluginZip();
  const files = readZip(zip);
  const names = Object.keys(files).sort();
  assert.deepEqual(names, ['_conf_schema.json', 'README.md', 'main.py', 'metadata.yaml'].map((f) => `${BRIDGE_PLUGIN_NAME}/${f}`).sort());
  for (const f of ['main.py', 'metadata.yaml', '_conf_schema.json', 'README.md']) {
    assert.ok(files[`${BRIDGE_PLUGIN_NAME}/${f}`].equals(fs.readFileSync(path.join(PLUGIN_SRC, f))), `${f} 内容不一致`);
  }
  // 目录前缀必须是单个插件目录（AstrBot install_plugin_from_file 的要求）
  assert.ok(names.every((n) => n.startsWith(`${BRIDGE_PLUGIN_NAME}/`)));
});

test('signDashboardJwt：HS256 签名可被 jwt_secret 验证，payload 含 username', () => {
  const token = signDashboardJwt(DASH_SECRET, 'astrbot', 3600);
  const [h, p, s] = token.split('.');
  assert.ok(h && p && s);
  assert.deepEqual(JSON.parse(Buffer.from(h, 'base64url').toString('utf8')), { alg: 'HS256', typ: 'JWT' });
  const payload = JSON.parse(Buffer.from(p, 'base64url').toString('utf8'));
  assert.equal(payload.username, 'astrbot');
  assert.ok(payload.exp - payload.iat === 3600);
  const expect = crypto.createHmac('sha256', DASH_SECRET).update(`${h}.${p}`).digest('base64url');
  assert.equal(s, expect);
  assert.throws(() => signDashboardJwt('', 'astrbot'), /jwt_secret/);
});

test('buildPluginConfig：保留已有未知键，写入 PMXChat 地址 / 用户 ID / 情绪表 / 动作表', () => {
  const cfg = buildPluginConfig({
    baseUrl: 'http://127.0.0.1:8765/',
    userId: 10000,
    characterName: '小光',
    emotions: ['happy', 'shy'],
    actions: ['wave', 'nod'],
    existing: { custom_future_key: 'keep-me', platform_override: 1 },
  });
  assert.equal(cfg.custom_future_key, 'keep-me');
  assert.equal(cfg.platform_override, 1);
  assert.equal(cfg.enable, true);
  assert.equal(cfg.pmxchat_url, 'http://127.0.0.1:8765');
  assert.equal(cfg.user_ids, '10000');
  assert.equal(cfg.character_name, '小光');
  assert.equal(cfg.emotions, 'happy,shy');
  assert.equal(cfg.actions, 'wave,nod');
  assert.equal(cfg.bypass_segmented_reply, true);
  assert.equal(cfg.skip_other_voice, true);
  assert.equal(cfg.inject_emotion_prompt, true);
  // 空列表回退到默认值
  const cfg2 = buildPluginConfig({ baseUrl: 'http://127.0.0.1:9000', userId: 1 });
  assert.match(cfg2.emotions, /happy/);
  assert.match(cfg2.actions, /wave/);
  assert.equal(cfg2.user_ids, '1');
});

test('getBridgeInstallInfo：识别临时 AstrBot 目录、未安装状态与 Dashboard 端口', () => {
  const info = getBridgeInstallInfo();
  assert.equal(info.astrbotFound, true);
  assert.equal(info.installed, false);
  assert.equal(info.dashboardPort, DASH_PORT);
  assert.equal(info.sourceVersion, readPluginSourceVersion());
  assert.equal(info.pluginDir, path.join(FAKE_ASTRBOT, 'data', 'plugins', BRIDGE_PLUGIN_NAME));
});

test('installBridgePlugin：Dashboard 连不上时回退为直接复制（并写配置）', async () => {
  const r = await installBridgePlugin({
    baseUrl: 'http://127.0.0.1:18899', userId: 12345, characterName: '测试娘', emotions: ['happy', 'sad'], actions: ['wave'],
  });
  assert.equal(r.ok, true);
  assert.equal(r.mode, 'copied');
  assert.equal(r.reloaded, false);
  assert.match(r.note, /重启 AstrBot/);
  assert.ok(r.apiError, '应记录接口失败原因');
  const dir = path.join(FAKE_ASTRBOT, 'data', 'plugins', BRIDGE_PLUGIN_NAME);
  for (const f of ['main.py', 'metadata.yaml', '_conf_schema.json', 'README.md']) assert.ok(fs.existsSync(path.join(dir, f)), `回退复制缺少 ${f}`);
  const saved = JSON.parse(fs.readFileSync(path.join(FAKE_ASTRBOT, 'data', 'config', `${BRIDGE_PLUGIN_NAME}_config.json`), 'utf8'));
  assert.equal(saved.pmxchat_url, 'http://127.0.0.1:18899');
  assert.equal(saved.user_ids, '12345');
  assert.equal(saved.character_name, '测试娘');
  assert.equal(saved.emotions, 'happy,sad');
  assert.equal(saved.actions, 'wave');
  const info = getBridgeInstallInfo();
  assert.equal(info.installed, true);
  assert.equal(info.installedVersion, readPluginSourceVersion());
  assert.equal(info.updatable, false);
});

test('installBridgePlugin：Dashboard 可用时走 /api/v1/plugins/install/upload（multipart + JWT）', async () => {
  const calls = [];
  const fetchImpl = async (url, init = {}) => {
    calls.push({ url: String(url), init });
    return new Response(JSON.stringify({ status: 'ok', message: '插件安装成功', data: null }), { status: 200, headers: { 'Content-Type': 'application/json' } });
  };
  const r = await installBridgePlugin({
    baseUrl: 'http://127.0.0.1:8765', userId: 10000, characterName: '小光', emotions: ['happy'], actions: ['wave'],
  }, { fetchImpl });
  assert.equal(r.ok, true);
  assert.equal(r.mode, 'api');
  assert.equal(r.endpoint, '/api/v1/plugins/install/upload');
  assert.match(r.note, /无需重启/);
  assert.equal(calls.length, 1);
  assert.equal(calls[0].url, `http://127.0.0.1:${DASH_PORT}/api/v1/plugins/install/upload`);
  assert.equal(calls[0].init.method, 'POST');
  const auth = calls[0].init.headers.Authorization;
  assert.match(auth, /^Bearer [\w-]+\.[\w-]+\.[\w-]+$/);
  const token = auth.slice(7);
  const [h, p, s] = token.split('.');
  assert.equal(s, crypto.createHmac('sha256', DASH_SECRET).update(`${h}.${p}`).digest('base64url'), 'JWT 应由本机 jwt_secret 签发');
  const form = calls[0].init.body;
  assert.ok(form instanceof FormData, '请求体应为 multipart FormData');
  assert.equal(form.get('ignore_version_check'), 'true');
  const file = form.get('file');
  assert.ok(file && typeof file.arrayBuffer === 'function');
  assert.equal(file.name, `${BRIDGE_PLUGIN_NAME}.zip`);
  const files = readZip(Buffer.from(await file.arrayBuffer()));
  assert.ok(files[`${BRIDGE_PLUGIN_NAME}/main.py`], '上传的 zip 里应包含插件 main.py');
  // 配置也同步更新为最新地址
  const saved = JSON.parse(fs.readFileSync(path.join(FAKE_ASTRBOT, 'data', 'config', `${BRIDGE_PLUGIN_NAME}_config.json`), 'utf8'));
  assert.equal(saved.pmxchat_url, 'http://127.0.0.1:8765');
  assert.equal(saved.user_ids, '10000');
});

test('installBridgePlugin：新路径 404/405 时回退旧路径 /api/plugin/install-upload', async () => {
  const urls = [];
  const fetchImpl = async (url) => {
    urls.push(String(url));
    if (String(url).includes('/api/v1/')) {
      return new Response(JSON.stringify({ status: 'error', message: 'Method Not Allowed' }), { status: 405 });
    }
    return new Response(JSON.stringify({ status: 'ok', message: 'ok' }), { status: 200 });
  };
  const r = await installBridgePlugin({ baseUrl: 'http://127.0.0.1:8765', userId: 10000, emotions: ['happy'], actions: ['wave'] }, { fetchImpl });
  assert.equal(r.ok, true);
  assert.equal(r.mode, 'api');
  assert.equal(r.endpoint, '/api/plugin/install-upload');
  assert.deepEqual(urls, [
    `http://127.0.0.1:${DASH_PORT}/api/v1/plugins/install/upload`,
    `http://127.0.0.1:${DASH_PORT}/api/plugin/install-upload`,
  ]);
});

test('installBridgePlugin：接口都失败且旧版已安装时 → 复制文件并走 V1 按名重载（plugin_id）', async () => {
  const calls = [];
  const fetchImpl = async (url, init = {}) => {
    const u = String(url);
    calls.push({ url: u, body: init.body });
    if (u.includes('/install/upload')) return new Response('{"status":"error","message":"boom"}', { status: 500 });
    if (u.endsWith('/api/v1/plugins/reload')) {
      const body = JSON.parse(init.body || '{}');
      assert.equal(body.plugin_id, BRIDGE_PLUGIN_NAME, 'V1 重载接口要求 plugin_id 字段');
      return new Response(JSON.stringify({ status: 'ok', message: '重载成功。' }), { status: 200 });
    }
    throw new Error(`unexpected ${u}`);
  };
  const r = await installBridgePlugin({ baseUrl: 'http://127.0.0.1:8765', userId: 10000, emotions: ['happy'], actions: ['wave'] }, { fetchImpl });
  assert.equal(r.ok, true);
  assert.equal(r.mode, 'copied');
  assert.equal(r.reloaded, true);
  assert.match(r.note, /热重载/);
  assert.ok(calls.some((c) => c.url.endsWith('/api/v1/plugins/reload')));
});

test('服务端：relay 心跳/推送、情绪推断兜底、去重、bridge 状态与一键安装接口（e2e）', async () => {
  // 重置假 AstrBot 为「未安装」
  fs.rmSync(path.join(FAKE_ASTRBOT, 'data', 'plugins'), { recursive: true, force: true });
  fs.rmSync(path.join(FAKE_ASTRBOT, 'data', 'config'), { recursive: true, force: true });
  const idx = await import('../server/index.mjs');
  const port = await getFreePort();
  const srv = await idx.startServer({ port });
  const base = `http://127.0.0.1:${port}`;
  const sse = [];
  const controller = new AbortController();
  const sseRes = await fetch(`${base}/api/events`, { signal: controller.signal, headers: { Accept: 'text/event-stream' } });
  assert.equal(sseRes.status, 200);
  const sseReader = (async () => {
    const reader = sseRes.body.getReader();
    const dec = new TextDecoder();
    let buf = '';
    try {
      for (;;) {
        const { value, done } = await reader.read();
        if (done) break;
        buf += dec.decode(value, { stream: true });
        let i;
        while ((i = buf.indexOf('\n\n')) >= 0) {
          const chunk = buf.slice(0, i); buf = buf.slice(i + 2);
          for (const line of chunk.split('\n')) {
            if (!line.startsWith('data:')) continue;
            try { sse.push(JSON.parse(line.slice(5).trim())); } catch { /* ignore */ }
          }
        }
      }
    } catch { /* aborted on close */ }
  })();
  async function waitEvent(pred, ms = 3000, minIndex = 0) {
    const deadline = Date.now() + ms;
    for (;;) {
      const hit = sse.slice(minIndex).find(pred);
      if (hit) return hit;
      if (Date.now() > deadline) throw new Error('waitEvent 超时');
      await sleep(20);
    }
  }
  const post = async (p, body) => {
    const r = await fetch(base + p, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body ?? {}) });
    return { status: r.status, json: await r.json() };
  };
  try {
    // 1) 初始状态：服务端版本号合法，桥接未安装、不在线
    const st = await (await fetch(`${base}/api/state`)).json();
    assert.ok(/^\d+\.\d+\.\d+$/.test(st.version));
    assert.equal(st.bridge.astrbotFound, true);
    assert.equal(st.bridge.installed, false);
    assert.equal(st.bridge.online, false);
    assert.equal(st.bridge.relayUrl, `http://127.0.0.1:${port}/api/astrbot/relay`);

    // 2) 插件 hello → 上线；广播 astrbot:bridge
    const h = await post('/api/astrbot/relay', { event: 'hello', plugin_version: '1.0.0', plugin_name: BRIDGE_PLUGIN_NAME });
    assert.equal(h.status, 200);
    assert.equal(h.json.ok, true);
    assert.equal(h.json.bridge.online, true);
    const evOnline = await waitEvent((e) => e.type === 'astrbot:bridge' && e.online === true);
    assert.equal(evOnline.pluginVersion, '1.0.0');
    let b = await (await fetch(`${base}/api/astrbot/bridge`)).json();
    assert.equal(b.ok, true);
    assert.equal(b.online, true);
    assert.equal(b.pluginVersion, '1.0.0');
    assert.equal(b.pushes, 0);

    // 3) 插件推送回复（无情绪标签）→ chat 事件直达 + 本地推断出 happy
    const mark = sse.length;
    const startedAt = Date.now() - 180;
    const r1 = await post('/api/astrbot/relay', {
      event: 'reply', text: '哈哈，太好了！今天真开心！', source: 'llm', plugin_version: '1.0.0',
      user_id: '12345', message_type: 'private', llm_started_ms: startedAt, ts_ms: Date.now(),
    });
    assert.equal(r1.status, 200);
    assert.equal(r1.json.ok, true);
    assert.ok(r1.json.id && r1.json.id.startsWith('m'));
    const start = await waitEvent((e) => e.type === 'chat:start' && e.id === r1.json.id, 2000, mark);
    assert.equal(start.mode, 'astrbot');
    assert.equal(start.via, 'relay');
    const delta = await waitEvent((e) => e.type === 'chat:delta' && e.id === r1.json.id, 2000, mark);
    assert.equal(delta.text, '哈哈，太好了！今天真开心！');
    const act = await waitEvent((e) => e.type === 'chat:action' && e.id === r1.json.id, 2000, mark);
    assert.equal(act.kind, 'emotion');
    assert.equal(act.name, 'happy');
    assert.equal(act.inferred, true);
    const done = await waitEvent((e) => e.type === 'chat:done' && e.id === r1.json.id, 2000, mark);
    assert.equal(done.via, 'relay');
    assert.equal(done.text, '哈哈，太好了！今天真开心！');
    assert.equal(done.tags.length, 1);
    assert.deepEqual({ type: done.tags[0].type, name: done.tags[0].name, inferred: done.tags[0].inferred }, { type: 'emotion', name: 'happy', inferred: true });
    assert.ok(done.latencyMs >= 150 && done.latencyMs < 5000, `latencyMs=${done.latencyMs}`);
    b = await (await fetch(`${base}/api/astrbot/bridge`)).json();
    assert.equal(b.pushes, 1);
    assert.equal(b.lastSource, 'llm');
    assert.ok(b.lastLlmMs >= 150);

    // 4) 重复推送（同一文本 5 秒内）→ 去重，不再广播 chat:start
    const mark2 = sse.length;
    const r2 = await post('/api/astrbot/relay', { event: 'reply', text: '哈哈，太好了！今天真开心！', source: 'llm', llm_started_ms: Date.now() - 10 });
    assert.equal(r2.status, 200);
    assert.equal(r2.json.ok, true);
    assert.equal(r2.json.dedup, true);
    await sleep(250);
    assert.equal(sse.slice(mark2).filter((e) => e.type === 'chat:start').length, 0, '重复回复不应再触发一轮聊天');

    // 5) AI 自己带了情绪标签 → 不被推断覆盖（保留 sad，且没有 inferred）
    const mark3 = sse.length;
    const r3 = await post('/api/astrbot/relay', { event: 'reply', text: '呜呜，我好难过……[emotion:sad]', source: 'llm' });
    assert.equal(r3.json.ok, true);
    const done3 = await waitEvent((e) => e.type === 'chat:done' && e.id === r3.json.id, 2000, mark3);
    assert.equal(done3.text, '呜呜，我好难过……');
    assert.deepEqual(done3.tags, [{ type: 'emotion', name: 'sad' }]);
    assert.equal(sse.slice(mark3).some((e) => e.type === 'chat:action' && e.kind === 'emotion'), true);

    // 6) 只有标签、没有正文 → 走 avatar:action，不开一轮聊天
    const mark4 = sse.length;
    const r4 = await post('/api/astrbot/relay', { event: 'reply', text: '[action:wave]', source: 'decorate' });
    assert.equal(r4.json.ok, true);
    const av = await waitEvent((e) => e.type === 'avatar:action' && e.name === 'wave', 2000, mark4);
    assert.equal(av.kind, 'action');
    assert.equal(sse.slice(mark4).some((e) => e.type === 'chat:start'), false);

    // 7) 参数校验
    assert.equal((await post('/api/astrbot/relay', { event: 'reply', text: '   ' })).status, 400);
    assert.equal((await post('/api/astrbot/relay', { event: 'nope' })).status, 400);

    // 8) 一键添加插件（Dashboard 端口没人监听 → 回退复制）
    const mark5 = sse.length;
    const inst = await post('/api/astrbot/bridge/install', {});
    assert.equal(inst.status, 200);
    assert.equal(inst.json.ok, true);
    assert.equal(inst.json.mode, 'copied');
    assert.equal(inst.json.reloaded, false);
    assert.equal(typeof inst.json.online, 'boolean');
    const plugCfgFile = path.join(FAKE_ASTRBOT, 'data', 'config', `${BRIDGE_PLUGIN_NAME}_config.json`);
    const plugCfg = JSON.parse(fs.readFileSync(plugCfgFile, 'utf8'));
    assert.equal(plugCfg.pmxchat_url, `http://127.0.0.1:${port}`);
    assert.equal(plugCfg.user_ids, '12345');
    assert.equal(plugCfg.character_name, '测试娘');
    assert.match(plugCfg.emotions, /happy/);
    assert.match(plugCfg.actions, /wave/);
    assert.ok(fs.existsSync(path.join(FAKE_ASTRBOT, 'data', 'plugins', BRIDGE_PLUGIN_NAME, 'main.py')));
    await waitEvent((e) => e.type === 'astrbot:bridge' && e.installed === true, 2000, mark5);
    const st2 = await (await fetch(`${base}/api/state`)).json();
    assert.equal(st2.bridge.installed, true);
    assert.equal(st2.bridge.online, true); // 心跳仍在 45 秒内
  } finally {
    controller.abort();
    await sseReader.catch(() => {});
    await new Promise((r) => srv.server.close(r));
    try { idx.astrbot.stop(); } catch { /* ignore */ }
  }
});

test.after(() => {
  try { fs.rmSync(TMP, { recursive: true, force: true }); } catch { /* ignore */ }
});