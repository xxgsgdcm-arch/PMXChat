// 全链路 mock 联调：mock OpenAI 兼容 LLM + mock AstrBot(OneBot v11 反向 WS) + Playwright 无头 Edge
// 用法：终端 A 先 `npm start`（http://127.0.0.1:8765），终端 B 再 `node tools/e2e_mock.mjs`
// 依赖：devDependencies 里的 playwright-core 与 ws；本机需装 Edge（或用环境变量 EDGE_PATH 指定 Chromium 内核浏览器）
import http from 'node:http';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { WebSocketServer } from 'ws';
import { chromium } from 'playwright-core';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const BASE = process.env.PMXCHAT_URL || 'http://127.0.0.1:8765';
const EDGE_PATH = process.env.EDGE_PATH || 'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe';
const LLM_PORT = 18766;
const ASTR_PORT = 18767;

const results = [];
const check = (name, cond, extra = '') => {
  results.push({ name, ok: Boolean(cond) });
  console.log(`${cond ? 'PASS' : 'FAIL'}  ${name}${extra ? '  — ' + extra : ''}`);
};
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
async function getJson(p) { const r = await fetch(BASE + p); return r.json(); }
async function postJson(p, body) {
  const r = await fetch(BASE + p, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
  return { status: r.status, json: await r.json().catch(() => null) };
}

// ---------------------------------------------------------------- mock LLM
// 故意把标签拆在多个 chunk 里，检验流式标签解析
const CHUNKS = ['好呀，', '我来', '啦！[emo', 'tion:ha', 'ppy][act', 'ion:wave]', '今天想聊点什么？'];
const llmServer = http.createServer((req, res) => {
  let body = '';
  req.on('data', (c) => { body += c; });
  req.on('end', () => {
    let j = {};
    try { j = JSON.parse(body || '{}'); } catch {}
    console.log('[mock-llm]', req.method, req.url, 'stream=', j.stream, 'model=', j.model, 'msgs=', j.messages?.length);
    if (!j.stream) {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ id: 'mock', model: j.model || 'mock', choices: [{ message: { role: 'assistant', content: '你好' } }] }));
      return;
    }
    res.writeHead(200, { 'Content-Type': 'text/event-stream; charset=utf-8', 'Cache-Control': 'no-cache' });
    let i = 0;
    const timer = setInterval(() => {
      if (i < CHUNKS.length) {
        res.write(`data: ${JSON.stringify({ id: 'mock', choices: [{ index: 0, delta: { content: CHUNKS[i++] } }] })}\n\n`);
      } else {
        res.write('data: [DONE]\n\n');
        clearInterval(timer);
        res.end();
      }
    }, 50);
    res.on('close', () => clearInterval(timer)); // 注意用 res 的 close；req 的 close 在请求体读完就会触发
  });
});
await new Promise((r) => llmServer.listen(LLM_PORT, '127.0.0.1', r));

// ---------------------------------------------------------------- mock AstrBot
const astrEvents = [];
const astrReplies = new Map();
const wss = new WebSocketServer({ port: ASTR_PORT, path: '/ws' });
wss.on('connection', (ws) => {
  ws.on('message', (raw) => {
    let m;
    try { m = JSON.parse(raw.toString()); } catch { return; }
    if (m.action) { astrReplies.set(m.echo, m); return; }
    if (!m.post_type) { astrReplies.set(m.echo, m); console.log('[mock-astr] ≤', JSON.stringify(m).slice(0, 200)); return; }
    if (m.post_type === 'message') {
      astrEvents.push(m);
      setTimeout(() => {
        ws.send(JSON.stringify({
          action: 'send_private_msg',
          echo: 'reply-' + m.message_id,
          params: {
            user_id: m.user_id,
            message: [{ type: 'text', data: { text: '收到啦！[emotion:shy][action:nod]今天也一起加油吧' } }],
          },
        }));
      }, 120);
    }
  });
  ws.send(JSON.stringify({ action: 'get_login_info', echo: 'login' }));
  ws.send(JSON.stringify({ action: 'get_friend_list', echo: 'friends' }));
});

// ---------------------------------------------------------------- 原始配置备份与 SSE 监听
const origState = await getJson('/api/state');
const origConfig = origState.config;
const events = [];
const sseAbort = new AbortController();
(async () => {
  try {
    const res = await fetch(BASE + '/api/events', { signal: sseAbort.signal });
    const reader = res.body.getReader();
    const dec = new TextDecoder();
    let buf = '';
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      buf += dec.decode(value, { stream: true });
      let i;
      while ((i = buf.indexOf('\n')) >= 0) {
        const line = buf.slice(0, i).trim();
        buf = buf.slice(i + 1);
        if (line.startsWith('data:')) { try { events.push(JSON.parse(line.slice(5).trim())); } catch {} }
      }
    }
  } catch { /* aborted */ }
})();
const typesOf = (list) => list.map((e) => e.type);

const browser = await chromium.launch({
  executablePath: EDGE_PATH,
  headless: true,
  args: ['--enable-unsafe-swiftshader', '--use-angle=swiftshader', '--ignore-gpu-blocklist', '--autoplay-policy=no-user-gesture-required'],
});
const page = await browser.newPage({ viewport: { width: 1440, height: 900 } });
page.on('pageerror', (e) => console.log('[pageerror]', e.message));
page.on('console', (m) => { if (m.type() === 'error') console.log('[console:error]', m.text()); });
await page.goto(BASE + '/', { waitUntil: 'domcontentloaded' });
await page.waitForFunction(() => window.PMXChat?.viewer?.getInfo?.().loaded, null, { timeout: 20000 });
await sleep(500);

try {
  // ============================================================ 1) 直连 LLM API 模式
  const cfg = structuredClone(origConfig);
  cfg.llm.baseUrl = `http://127.0.0.1:${LLM_PORT}/v1`;
  cfg.llm.apiKey = 'mock-key';
  cfg.llm.model = 'mock-model';
  cfg.tts.enabled = true;
  cfg.tts.engine = 'edge';
  const r1 = await postJson('/api/config', cfg);
  check('POST /api/config 直连配置', r1.status === 200 && r1.json.ok, `llm.model=${r1.json?.config?.llm?.model}`);
  await page.waitForFunction(() => document.querySelector('#chip-mode')?.textContent.includes('mock-model'), null, { timeout: 5000 }).catch(() => {});

  // 测试连接按钮接口
  const t1 = await postJson('/api/test/llm', {});
  check('POST /api/test/llm 连通性（mock）', t1.json?.ok === true && t1.json.reply === '你好', JSON.stringify(t1.json));

  events.length = 0;
  await page.fill('#input', '你好呀');
  await page.press('#input', 'Enter');
  await page.waitForFunction(() => [...document.querySelectorAll('.msg.assistant .msg-bubble')].some((b) => b.textContent.includes('今天想聊点什么')), null, { timeout: 15000 }).catch(async (e) => {
    console.log('[dbg] messages:', JSON.stringify(await page.evaluate(() => document.querySelector('#messages').innerText)));
    console.log('[dbg] events:', JSON.stringify(events.map((x) => x.type + (x.name ? ':' + x.name : '') + (x.message ? ':' + x.message : ''))));
    console.log('[dbg] state:', JSON.stringify(await page.evaluate(() => ({ mode: window.PMXChat.state.config?.mode, model: window.PMXChat.state.config?.llm?.model, base: window.PMXChat.state.config?.llm?.baseUrl }))));
    throw e;
  });
  await sleep(250);
  const direct = await page.evaluate(() => {
    const bubbles = [...document.querySelectorAll('.msg.assistant .msg-bubble')].map((b) => b.textContent);
    const tags = [...document.querySelectorAll('.msg.assistant .msg-tags')].map((t) => t.innerText.replace(/\n/g, ' '));
    const i = window.PMXChat.viewer.getInfo();
    return { bubbles, tags, emotion: i.emotion, motion: i.motion, subtitleHidden: document.querySelector('#subtitle').classList.contains('hidden'), subtitle: document.querySelector('#subtitle').innerText };
  });
  check('直连：前端气泡出现且标签被剥离', direct.bubbles.includes('好呀，我来啦！今天想聊点什么？'), JSON.stringify(direct.bubbles));
  check('直连：气泡下方显示动作/情绪标签', direct.tags.join('|').includes('happy') && direct.tags.join('|').includes('wave'), JSON.stringify(direct.tags));
  check('直连：角色切到 happy 表情', direct.emotion === 'happy', `emotion=${direct.emotion}`);
  check('直连：角色播放 wave 动作', direct.motion === 'wave', `motion=${direct.motion}`);

  const dTypes = typesOf(events);
  check('直连 SSE：chat:start(mode=direct)', events.some((e) => e.type === 'chat:start' && e.mode === 'direct'));
  check('直连 SSE：chat:delta 流式增量', events.filter((e) => e.type === 'chat:delta').length >= 3, `deltas=${events.filter((e) => e.type === 'chat:delta').length}`);
  check('直连 SSE：chat:action ×2（emotion:happy, action:wave）', events.filter((e) => e.type === 'chat:action').length === 2 && events.some((e) => e.type === 'chat:action' && e.type === 'chat:action' && e.name === 'wave'));
  const doneEv = events.find((e) => e.type === 'chat:done');
  check('直连 SSE：chat:done 文本干净且含 2 个 tags', doneEv && doneEv.text === '好呀，我来啦！今天想聊点什么？' && doneEv.tags?.length === 2, JSON.stringify(doneEv));

  // 等 TTS 就绪
  let ttsEv = null;
  for (let k = 0; k < 60 && !ttsEv; k++) { await sleep(250); ttsEv = events.find((e) => e.type === 'tts:ready'); }
  check('直连 SSE：tts:ready 到达', Boolean(ttsEv), ttsEv ? `url=${ttsEv.url} engine=${ttsEv.engine} text=${ttsEv.text}` : `types=${dTypes.join(',')}`);
  if (ttsEv) {
    const ar = await fetch(BASE + ttsEv.url);
    const buf = Buffer.from(await ar.arrayBuffer());
    check('直连：TTS 音频 URL 可下载且非空', ar.status === 200 && buf.length > 1000, `${buf.length} bytes, ${ar.headers.get('content-type')}`);
  }
  // 等待音频播放（或结束），期间检查字幕条与"正在说话"状态
  let played = false;
  let speakingUi = null;
  for (let k = 0; k < 60; k++) {
    const a = await page.evaluate(() => ({
      playing: window.PMXChat.audio.playing, busy: window.PMXChat.audio.busy, cur: window.PMXChat.audio.current?.text || '',
      subHidden: document.querySelector('#subtitle').classList.contains('hidden'), sub: document.querySelector('#subtitle').innerText,
      speaking: [...document.querySelectorAll('.msg.assistant.speaking')].length, lip: window.PMXChat.viewer.getInfo().lipLevel,
    }));
    if (a.playing || a.busy) { played = true; if (!a.subHidden && a.sub) { speakingUi = a; break; } }
    await sleep(120);
  }
  check('直连：前端 AudioPlayer 开始播放 TTS', played);
  if (!speakingUi) speakingUi = await page.evaluate(() => ({ subHidden: document.querySelector('#subtitle').classList.contains('hidden'), sub: document.querySelector('#subtitle').innerText }));
  check('直连：播放时字幕条显示台词并高亮说话气泡', !speakingUi.subHidden && String(speakingUi.sub).includes('好呀') && speakingUi.speaking >= 1, JSON.stringify(speakingUi));
  for (let k = 0; k < 80; k++) {
    const busy = await page.evaluate(() => window.PMXChat.audio.busy);
    if (!busy) break;
    await sleep(250);
  }
  await sleep(900);
  const afterSpeak = await page.evaluate(() => ({ busy: window.PMXChat.audio.busy, subHidden: document.querySelector('#subtitle').classList.contains('hidden'), lip: window.PMXChat.viewer.getInfo().lipLevel }));
  check('直连：播报结束后字幕隐藏、口型回落', afterSpeak.busy === false && afterSpeak.subHidden === true && afterSpeak.lip < 0.15, JSON.stringify(afterSpeak));

  // 打断/停止接口
  await page.screenshot({ path: path.join(ROOT, 'docs', 'screenshots', 'e2e_direct.png') });
  const stop = await postJson('/api/chat/stop', {});
  check('POST /api/chat/stop', stop.json?.ok === true);

  // ============================================================ 2) AstrBot 模式
  const cfg2 = structuredClone(cfg);
  cfg2.mode = 'astrbot';
  cfg2.astrbot.enabled = true;
  cfg2.astrbot.wsUrl = `ws://127.0.0.1:${ASTR_PORT}/ws`;
  cfg2.astrbot.token = '';
  const r2 = await postJson('/api/config', cfg2);
  check('POST /api/config 切到 AstrBot 模式', r2.status === 200 && r2.json.config?.mode === 'astrbot');
  await postJson('/api/astrbot/connect', {});
  let st = null;
  for (let k = 0; k < 30; k++) { await sleep(200); st = await getJson('/api/astrbot/status'); if (st.state === 'connected') break; }
  check('AstrBot WebSocket 已连接', st?.state === 'connected', JSON.stringify(st));
  await sleep(400);
  const login = astrReplies.get('login');
  check('OneBot get_login_info 应答', login?.status === 'ok' && login?.data?.user_id === cfg2.astrbot.selfId, JSON.stringify(login));
  const friends = astrReplies.get('friends');
  check('OneBot get_friend_list 应答', friends?.status === 'ok' && Array.isArray(friends?.data) && friends.data[0]?.user_id === cfg2.astrbot.userId, JSON.stringify(friends));
  await page.waitForFunction(() => document.querySelector('#chip-astrbot')?.textContent.includes('已连接'), null, { timeout: 5000 }).catch(() => {});
  const chips = await page.evaluate(() => ({ mode: document.querySelector('#chip-mode').textContent, astr: document.querySelector('#chip-astrbot').textContent }));
  check('前端状态条：经由 AstrBot / 已连接', chips.mode === '经由 AstrBot' && chips.astr.includes('已连接'), JSON.stringify(chips));

  events.length = 0;
  await page.fill('#input', '嗨，在吗');
  await page.press('#input', 'Enter');
  for (let k = 0; k < 30 && astrEvents.length === 0; k++) await sleep(150);
  const ev1 = astrEvents[0];
  check('上报 OneBot message 事件（私聊）', ev1?.post_type === 'message' && ev1?.message_type === 'private' && ev1?.user_id === cfg2.astrbot.userId && ev1?.message?.[0]?.type === 'text' && ev1?.message?.[0]?.data?.text === '嗨，在吗', JSON.stringify(ev1 && { t: ev1.message_type, u: ev1.user_id, m: ev1.message }));
  await page.waitForFunction(() => [...document.querySelectorAll('.msg.assistant .msg-bubble')].some((b) => b.textContent.includes('收到啦')), null, { timeout: 15000 });
  let astrUi = null;
  for (let k = 0; k < 25; k++) {
    astrUi = await page.evaluate(() => {
      const i = window.PMXChat.viewer.getInfo();
      return { emotion: i.emotion, motion: i.motion, bubbles: [...document.querySelectorAll('.msg.assistant .msg-bubble')].map((b) => b.textContent) };
    });
    if (astrUi.emotion === 'shy' && astrUi.motion === 'nod') break;
    await sleep(150);
  }
  check('AstrBot：回复进入聊天气泡且标签剥离', astrUi.bubbles.some((b) => b === '收到啦！今天也一起加油吧'), JSON.stringify(astrUi.bubbles));
  check('AstrBot：回复驱动表情 shy + 动作 nod', astrUi.emotion === 'shy' && astrUi.motion === 'nod', `emotion=${astrUi.emotion} motion=${astrUi.motion}`);
  const aTypes = typesOf(events);
  let aTts = null;
  for (let k = 0; k < 60 && !aTts; k++) { await sleep(250); aTts = events.find((e) => e.type === 'tts:ready'); }
  check('AstrBot SSE：chat:start(mode=astrbot) → delta → action×2 → done → tts:ready',
    events.some((e) => e.type === 'chat:start' && e.mode === 'astrbot')
    && events.some((e) => e.type === 'chat:delta') && events.filter((e) => e.type === 'chat:action').length === 2
    && events.some((e) => e.type === 'chat:done' && e.mode === 'astrbot')
    && Boolean(aTts), aTts ? `tts=${aTts.url} emotion=${aTts.emotion}` : aTypes.join(','));
  for (let k = 0; k < 80; k++) { const busy = await page.evaluate(() => window.PMXChat.audio.busy); if (!busy) break; await sleep(250); }
  await page.screenshot({ path: path.join(ROOT, 'docs', 'screenshots', 'e2e_astrbot.png') });

  // 群聊模式
  cfg2.astrbot.groupId = 998877;
  await postJson('/api/config', { astrbot: { groupId: 998877 } });
  st = null;
  for (let k = 0; k < 30; k++) { await sleep(250); st = await getJson('/api/astrbot/status'); if (st.state === 'connected') break; }
  await sleep(300);
  const before = astrEvents.length;
  await page.fill('#input', '群聊测试');
  await page.press('#input', 'Enter');
  for (let k = 0; k < 30 && astrEvents.length === before; k++) await sleep(150);
  const ev2 = astrEvents[astrEvents.length - 1];
  check('上报 OneBot message 事件（群聊带 at 段）', ev2?.message_type === 'group' && ev2?.group_id === 998877 && ev2?.message?.[0]?.type === 'at' && ev2?.message?.[0]?.data?.qq === String(cfg2.astrbot.selfId), JSON.stringify(ev2 && { t: ev2.message_type, g: ev2.group_id, m: ev2.message }));
} catch (e) {
  check('联调脚本运行', false, e?.stack || String(e));
} finally {
  // ---------------------------------------------------------------- 恢复原始配置
  try {
    await postJson('/api/config', origConfig);
    if (origConfig.astrbot.enabled) await postJson('/api/astrbot/connect', {}); else await postJson('/api/astrbot/disconnect', {});
    const now = await getJson('/api/state');
    check('已恢复原始配置', now.config.mode === origConfig.mode && now.config.llm.baseUrl === origConfig.llm.baseUrl && now.config.astrbot.enabled === origConfig.astrbot.enabled, `mode=${now.config.mode} baseUrl=${now.config.llm.baseUrl}`);
  } catch (e) { console.log('restore failed', e); }
  sseAbort.abort();
  await browser.close();
  try { wss.close(); } catch {}
  try { llmServer.close(); } catch {}
  const failed = results.filter((r) => !r.ok);
  console.log(`\n==== ${results.length - failed.length}/${results.length} PASS ====`);
  if (failed.length) console.log('FAILED:', failed.map((f) => f.name).join(' | '));
  process.exit(failed.length ? 1 : 0);
}