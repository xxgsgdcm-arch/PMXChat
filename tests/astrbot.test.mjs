// AstrBot（OneBot v11 实现端）适配器 单元测试：用 ws 起一个 mock 的 AstrBot 反向 WS 服务
import test from 'node:test';
import assert from 'node:assert/strict';
import { WebSocketServer } from 'ws';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { AstrBotClient, discoverLocalAstrBot } from '../server/astrbot.mjs';
import { DEFAULT_CONFIG } from '../server/config.mjs';

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function startMockAstrBot() {
  const conns = [];
  const wss = new WebSocketServer({ port: 0, host: '127.0.0.1', path: '/ws' });
  await new Promise((r) => wss.once('listening', r));
  const port = wss.address().port;
  wss.on('connection', (ws, req) => {
    const rec = { ws, url: req.url, received: [], waiters: [] };
    ws.on('message', (raw) => {
      let m; try { m = JSON.parse(raw.toString()); } catch { return; }
      rec.received.push(m);
      rec.waiters = rec.waiters.filter((w) => { if (w.pred(m)) { w.resolve(m); return false; } return true; });
    });
    conns.push(rec);
  });
  const waitConn = async (n = 1) => { for (let i = 0; i < 100 && conns.length < n; i++) await sleep(20); return conns[n - 1]; };
  return {
    port,
    conns,
    waitConn,
    waitMsg(rec, pred, ms = 3000) {
      const hit = rec.received.find(pred);
      if (hit) return Promise.resolve(hit);
      return new Promise((resolve, reject) => {
        const t = setTimeout(() => reject(new Error('waitMsg timeout')), ms);
        rec.waiters.push({ pred, resolve: (m) => { clearTimeout(t); resolve(m); } });
      });
    },
    close: () => new Promise((r) => { for (const c of conns) { try { c.ws.terminate(); } catch {} } wss.close(() => r()); }),
  };
}

function makeClient(port, over = {}) {
  const cfg = {
    astrbot: { ...structuredClone(DEFAULT_CONFIG.astrbot), wsUrl: `ws://127.0.0.1:${port}/ws`, selfId: 10001, userId: 10000, userNickname: '小光', botNickname: '虚拟角色', ...over },
  };
  const statuses = [];
  const messages = [];
  const client = new AstrBotClient(() => cfg, { log: () => {} });
  client.on('status', (s) => statuses.push({ ...s }));
  client.on('message', (m) => messages.push(m));
  return { client, cfg, statuses, messages };
}

test('AstrBotClient：连接、状态事件、token 透传、心跳间隔', async () => {
  const mock = await startMockAstrBot();
  const { client, statuses } = makeClient(mock.port, { token: 'secret tok' });
  try {
    assert.equal(client.getStatus().state, 'disconnected');
    client.start();
    const conn = await mock.waitConn(1);
    for (let i = 0; i < 50 && client.getStatus().state !== 'connected'; i++) await sleep(20);
    assert.equal(client.getStatus().state, 'connected');
    assert.ok(statuses.some((s) => s.state === 'connecting'));
    assert.ok(statuses.some((s) => s.state === 'connected' && s.detail === '已连接 AstrBot'));
    assert.equal(conn.url, '/ws?access_token=secret%20tok');

    // 心跳
    const hb = await mock.waitMsg(conn, (m) => m.post_type === 'meta_event' && m.meta_event_type === 'heartbeat', 600).catch(() => null);
    // 心跳间隔 25s，这里不实际等待；只验证未提前发送
    assert.equal(hb, null);
  } finally { client.stop(); await mock.close(); }
});

test('AstrBotClient：应答 get_login_info / get_friend_list / get_group_list / get_version_info / 未实现动作', async () => {
  const mock = await startMockAstrBot();
  const { client } = makeClient(mock.port, { groupId: 0 });
  try {
    client.start();
    const conn = await mock.waitConn(1);
    for (let i = 0; i < 50 && client.getStatus().state !== 'connected'; i++) await sleep(20);
    const ask = async (action, params = {}) => {
      const echo = 'e-' + action + '-' + Math.random().toString(36).slice(2, 7);
      conn.ws.send(JSON.stringify({ action, params, echo }));
      return mock.waitMsg(conn, (m) => m.echo === echo);
    };
    const login = await ask('get_login_info');
    assert.deepEqual(login, { status: 'ok', retcode: 0, data: { user_id: 10001, nickname: '虚拟角色' }, echo: login.echo });
    const friends = await ask('get_friend_list');
    assert.equal(friends.status, 'ok');
    assert.equal(friends.data[0].user_id, 10000);
    const groups = await ask('get_group_list');
    assert.deepEqual(groups.data, []); // groupId=0 时没有群
    const ver = await ask('get_version_info');
    assert.equal(ver.data.protocol_version, 'v11');
    const bad = await ask('send_poke');
    assert.equal(bad.status, 'failed');
    assert.equal(bad.retcode, 1404);
  } finally { client.stop(); await mock.close(); }
});

test('AstrBotClient：send_private_msg / send_group_msg / send_msg 转化为角色回复消息', async () => {
  const mock = await startMockAstrBot();
  const { client, messages } = makeClient(mock.port);
  try {
    client.start();
    const conn = await mock.waitConn(1);
    for (let i = 0; i < 50 && client.getStatus().state !== 'connected'; i++) await sleep(20);

    // 私聊（消息段数组）
    conn.ws.send(JSON.stringify({
      action: 'send_private_msg', echo: 'r1',
      params: { user_id: 10000, message: [{ type: 'text', data: { text: '好呀[emotion:happy]' } }] },
    }));
    const ack1 = await mock.waitMsg(conn, (m) => m.echo === 'r1');
    assert.equal(ack1.status, 'ok');
    assert.equal(typeof ack1.data.message_id, 'number');

    // 群聊（CQ 字符串）
    conn.ws.send(JSON.stringify({
      action: 'send_group_msg', echo: 'r2',
      params: { group_id: 555, message: '[CQ:at,qq=10000] 大家好呀' },
    }));
    await mock.waitMsg(conn, (m) => m.echo === 'r2');

    // send_msg 按 message_type 区分
    conn.ws.send(JSON.stringify({ action: 'send_msg', echo: 'r3', params: { message_type: 'group', group_id: 555, message: '群里好' } }));
    await mock.waitMsg(conn, (m) => m.echo === 'r3');

    for (let i = 0; i < 30 && messages.length < 3; i++) await sleep(20);
    assert.equal(messages.length, 3);
    assert.equal(messages[0].text, '好呀[emotion:happy]'); // 标签保留，由上层解析
    assert.equal(messages[0].messageType, 'private');
    assert.equal(messages[0].userId, 10000);
    assert.equal(messages[1].text, '大家好呀'); // CQ 码被清洗
    assert.equal(messages[1].messageType, 'group');
    assert.equal(messages[1].groupId, 555);
    assert.equal(messages[2].messageType, 'group');
    assert.equal(messages[2].text, '群里好');
  } finally { client.stop(); await mock.close(); }
});

test('AstrBotClient.sendUserMessage：私聊与群聊事件格式（群聊带 at 段）', async () => {
  const mock = await startMockAstrBot();
  const { client, cfg } = makeClient(mock.port);
  try {
    assert.throws(() => client.sendUserMessage('没连上'), /尚未连接/);
    client.start();
    const conn = await mock.waitConn(1);
    for (let i = 0; i < 50 && client.getStatus().state !== 'connected'; i++) await sleep(20);

    const r1 = client.sendUserMessage('你好呀');
    assert.equal(typeof r1.messageId, 'number');
    const ev1 = await mock.waitMsg(conn, (m) => m.post_type === 'message' && m.message_id === r1.messageId);
    assert.equal(ev1.message_type, 'private');
    assert.equal(ev1.sub_type, 'friend');
    assert.equal(ev1.self_id, 10001);
    assert.equal(ev1.user_id, 10000);
    assert.equal(ev1.post_type, 'message');
    assert.equal(ev1.user_id, ev1.user_id);
    assert.deepEqual(ev1.message, [{ type: 'text', data: { text: '你好呀' } }]);
    assert.equal(ev1.sender.nickname, '小光');

    // 切到群聊
    cfg.astrbot.groupId = 998877;
    cfg.astrbot.groupName = '测试群';
    const r2 = client.sendUserMessage('群聊测试');
    const ev2 = await mock.waitMsg(conn, (m) => m.post_type === 'message' && m.message_id === r2.messageId);
    assert.equal(ev2.message_type, 'group');
    assert.equal(ev2.group_id, 998877);
    assert.equal(ev2.message[0].type, 'at');
    assert.equal(ev2.message[0].data.qq, '10001');
    assert.equal(ev2.message[1].type, 'text');
    assert.match(ev2.message[1].data.text, /群聊测试/);
    assert.match(ev2.raw_message, /\[CQ:at,qq=10001\]/);

    // 延迟统计：AstrBot 调用 send_private_msg 回复后，status.lastLatencyMs 记录从发消息到收到回复的耗时
    assert.equal(client.getStatus().lastLatencyMs, null);
    conn.ws.send(JSON.stringify({ action: 'send_private_msg', echo: 'lat1', params: { user_id: 10000, message: '我在呢' } }));
    await mock.waitMsg(conn, (m) => m.echo === 'lat1');
    const lat = client.getStatus().lastLatencyMs;
    assert.equal(typeof lat, 'number');
    assert.ok(lat >= 0 && lat < 5000, `延迟数值异常：${lat}`);
  } finally { client.stop(); await mock.close(); }
});

test('AstrBotClient：服务端断开后快速自动重连（首次退避 300ms）', { timeout: 15000 }, async () => {
  const mock = await startMockAstrBot();
  const { client } = makeClient(mock.port);
  try {
    client.start();
    const conn1 = await mock.waitConn(1);
    for (let i = 0; i < 50 && client.getStatus().state !== 'connected'; i++) await sleep(20);
    conn1.ws.close();
    for (let i = 0; i < 60 && client.getStatus().state !== 'disconnected'; i++) await sleep(20);
    assert.equal(client.getStatus().state, 'disconnected');
    assert.match(client.getStatus().detail, /重连/);
    assert.match(client.getStatus().detail, /毫秒后自动重连/, '首次重连应走 300ms 快速退避而不是干等 3 秒');
    // 快速重连成功（不再固定等 3 秒）
    const t0 = Date.now();
    const conn2 = await mock.waitConn(2);
    for (let i = 0; i < 100 && client.getStatus().state !== 'connected'; i++) await sleep(50);
    assert.equal(client.getStatus().state, 'connected');
    assert.notEqual(conn2, conn1);
    assert.ok(Date.now() - t0 < 1500, `首次重连耗时 ${Date.now() - t0}ms，应明显小于 3 秒`);
  } finally { client.stop(); await mock.close(); }
});

test('AstrBotClient：非法地址给出明确状态，stop 后不再重连', async () => {
  const { client, statuses } = makeClient(1, { wsUrl: 'not-a-ws-url' });
  client.start();
  assert.equal(client.getStatus().state, 'disconnected');
  assert.match(client.getStatus().detail, /ws:\/\/ 或 wss:\/\//);
  client.stop();
  assert.ok(statuses.length >= 1);
});
test('discoverLocalAstrBot：读取带 BOM 的 cmd_config.json（platform 数组 / 单个对象都支持）', async () => {
  const mock = await startMockAstrBot();
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pmxchat-astrbot-'));
  const dataDir = path.join(dir, 'data');
  fs.mkdirSync(dataDir, { recursive: true });
  const prevEnv = process.env.ASTRBOT_HOME;
  try {
    process.env.ASTRBOT_HOME = dir;
    // 带 UTF-8 BOM 的配置文件（真实 AstrBot 写出的 cmd_config.json 就是带 BOM 的）
    const file = path.join(dataDir, 'cmd_config.json');
    fs.writeFileSync(file, '\uFEFF' + JSON.stringify({
      config_version: 5,
      platform: [{ id: '长夜月', type: 'aiocqhttp', enable: true, ws_reverse_host: '127.0.0.1', ws_reverse_port: mock.port, ws_reverse_token: 'tok-bom' }],
    }), 'utf8');
    const d = await discoverLocalAstrBot();
    assert.equal(d.found, true);
    assert.equal(d.adapter, '长夜月');
    assert.equal(d.type, 'aiocqhttp');
    assert.equal(d.wsUrl, `ws://127.0.0.1:${mock.port}/ws`);
    assert.equal(d.token, 'tok-bom');
    assert.equal(d.reachable, true);

    // platform 为单个对象
    fs.writeFileSync(file, '\uFEFF' + JSON.stringify({
      platform: { id: 'solo', type: 'aiocqhttp', ws_reverse_host: '0.0.0.0', ws_reverse_port: mock.port, ws_reverse_token: '' },
    }), 'utf8');
    const d2 = await discoverLocalAstrBot();
    assert.equal(d2.found, true);
    assert.equal(d2.adapter, 'solo');
    assert.equal(d2.wsUrl, `ws://127.0.0.1:${mock.port}/ws`); // 0.0.0.0 归一化为 127.0.0.1

    // 没有 aiocqhttp 适配器 → 给出明确提示
    fs.writeFileSync(file, '\uFEFF' + JSON.stringify({ platform: [{ id: 'x', type: 'telegram' }] }), 'utf8');
    const d3 = await discoverLocalAstrBot();
    assert.equal(d3.found, false);
    assert.match(d3.error, /aiocqhttp/);
  } finally {
    if (prevEnv === undefined) delete process.env.ASTRBOT_HOME; else process.env.ASTRBOT_HOME = prevEnv;
    await mock.close();
    try { fs.rmSync(dir, { recursive: true, force: true }); } catch {}
  }
});
