// PMXChat 本地服务：静态页面 + REST API + SSE 事件流 + LLM/TTS/ASR/AstrBot 编排
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  ROOT, WEB_DIR, ASSETS_DIR, MOTIONS_DIR, SCENES_DIR, loadConfig, saveConfig, maskConfig, unmaskConfig, deepMerge, normalizeIdleLines,
} from './config.mjs';
import { blendToGLB } from './blend.mjs';
import { ChatSession, testLLM } from './llm.mjs';
import { TTSService } from './tts.mjs';
import { transcribe } from './asr.mjs';
import { AstrBotClient, discoverLocalAstrBot } from './astrbot.mjs';
import { createTtsQueue, splitSentencesForTts } from './ttsqueue.mjs';
import { inferEmotion } from './emotion.mjs';
import { IdleTalker, DEFAULT_IDLE_LINES } from './idletalk.mjs';
import { getBridgeInstallInfo, installBridgePlugin, waitFor } from './astrbotbridge.mjs';
import { BUILTIN_MOTIONS, BUILTIN_MOTION_NAMES } from './motions.mjs';
import {
  createTagParser, createSentenceSplitter, parseTags, isSpeakable,
} from './tags.mjs';
import {
  scanAssets, motionNames, emotionNames, saveUpload, saveModelInfo, getModelInfo, safeJoin,
} from './assets.mjs';

const VERSION = '1.2.0';
const IS_MAIN = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);

let config = loadConfig();
const session = new ChatSession();
const tts = new TTSService(() => config);
const astrbot = new AstrBotClient(() => config);

// 中转插件（astrbot_plugin_pmxchat_bridge）状态：心跳保活 + 最近推送统计
const BRIDGE_ONLINE_MS = 45000; // 插件每 20 秒 ping 一次，45 秒内算在线
let listenPort = Number(config.server.port) || 8765;
const bridge = {
  lastSeen: 0,
  onlineVersion: '',
  pushes: 0,
  lastPushAt: 0,
  lastLlmMs: null,
  lastSource: '',
};
function bridgeOnline() {
  return bridge.lastSeen > 0 && Date.now() - bridge.lastSeen < BRIDGE_ONLINE_MS;
}
function bridgeStatus() {
  const info = getBridgeInstallInfo();
  return {
    ...info,
    online: bridgeOnline(),
    lastSeen: bridge.lastSeen || null,
    onlineVersion: bridge.onlineVersion,
    pluginVersion: bridge.onlineVersion || info.installedVersion || '',
    pushes: bridge.pushes,
    lastPushAt: bridge.lastPushAt || null,
    lastLlmMs: bridge.lastLlmMs,
    lastSource: bridge.lastSource,
    relayUrl: `http://127.0.0.1:${listenPort}/api/astrbot/relay`,
  };
}

// ---------------------------------------------------------------- SSE
const sseClients = new Set();
function broadcast(type, payload = {}) {
  const line = `data: ${JSON.stringify({ type, ...payload })}\n\n`;
  for (const res of sseClients) {
    try { res.write(line); } catch { /* 忽略损坏的连接 */ }
  }
}
const heartbeat = setInterval(() => {
  for (const res of sseClients) { try { res.write(': ping\n\n'); } catch {} }
}, 15000);
heartbeat.unref?.();

// ---------------------------------------------------------------- 对话状态
let roundSeq = 0;
let activeChat = null; // { id, controller, aborted, clean, tags, seq }
let lastAssistantAt = 0; // 角色最近一次说话（用于避免主动搭话打断正在播放的语音）

function allMotionNames() {
  return [...new Set([...BUILTIN_MOTION_NAMES, ...motionNames()])];
}

// TTS 低延迟管线（句子级并发 + 严格保序下发），实现见 server/ttsqueue.mjs
// OpenAI 兼容 TTS（BreezeBlue 等）很多限制「单 Key 并发 1」，并发 2 会 429 后被迫回退 Edge（声音突然变人）：
// 所以 openai 引擎并发 1 + 429 退避重试；Edge / SAPI 仍然并发 2 句预合成。
const TTS_CONCURRENCY = 2;
const ttsConcurrency = () => (config.tts?.engine === 'openai' ? 1 : TTS_CONCURRENCY);
const ttsQueue = createTtsQueue({
  synthesize: (text) => tts.synthesize(text),
  broadcast: (type, payload) => broadcast(type, payload),
  concurrency: ttsConcurrency,
});

// 久未说话主动开口：用户沉默超过 idleTalk.idleSeconds 后，角色主动说一句（优先 LLM 按人设，失败用内置台词）
const idleTalker = new IdleTalker({
  getConfig: () => config,
  getContext: () => ({
    emotions: emotionNames(config),
    motions: allMotionNames(),
    modelInfo: currentModelInfo(),
  }),
  canSpeak: () => sseClients.size > 0, // 只有界面开着才主动开口，避免关窗时白白浪费次数
  isBusy: () => Boolean(activeChat) || ttsQueue.pending > 0 || (Date.now() - lastAssistantAt < 4000),
  onPrompt: (text, meta = {}) => {
    console.log(`[idle] 用户沉默 ${meta.idleSeconds || '?'} 秒，主动开口（${meta.source || '?'}，第 ${meta.prompts} 次）：${String(text).slice(0, 40)}`);
    emitAssistantReply(text, {
      via: 'idle',
      mode: config.mode === 'astrbot' ? 'astrbot' : 'direct',
      proactive: true,
      source: meta.source || 'preset',
    });
  },
  log: (m) => console.log('[idle] ' + m),
});

function newId() {
  roundSeq += 1;
  return 'm' + Date.now().toString(36) + roundSeq.toString(36);
}

function enqueueTts(task) {
  ttsQueue.enqueue(task);
}

function abortActiveChat(reason = 'aborted') {
  const cur = activeChat;
  if (!cur) return;
  activeChat = null;
  cur.aborted = true;
  try { cur.controller.abort(); } catch {}
  broadcast('chat:done', { id: cur.id, text: cur.clean.trim(), tags: cur.tags, aborted: true, reason });
}

function currentModelInfo() {
  const info = getModelInfo();
  if (info && info.model === config.character.model) return info;
  if (config.character.model) return { model: config.character.model, morphs: [], bones: [] };
  return info || null;
}

function startDirectChat(text) {
  abortActiveChat('new-message');
  const id = newId();
  const controller = new AbortController();
  const state = { id, controller, aborted: false, clean: '', tags: [], seq: 0 };
  activeChat = state;
  const cfg = config;
  let lastEmotion = '';

  broadcast('chat:start', { id, mode: 'direct' });

  const splitter = createSentenceSplitter((sentence) => {
    if (state.aborted) return;
    if (!cfg.tts.enabled || cfg.tts.engine === 'off') return;
    const s = sentence.replace(/\s+/g, ' ').trim();
    if (!isSpeakable(s)) return;
    enqueueTts({ id, seq: state.seq++, text: s, emotion: lastEmotion, isCancelled: () => state.aborted });
  }, { maxLen: 58 });

  (async () => {
    try {
      await session.chat(text, cfg, {
        motions: allMotionNames(),
        emotions: emotionNames(cfg),
        modelInfo: currentModelInfo(),
        signal: controller.signal,
        onDelta: (t) => {
          state.clean += t;
          broadcast('chat:delta', { id, text: t });
          splitter.push(t);
        },
        onTag: (tag) => {
          state.tags.push(tag);
          if (tag.type === 'emotion') lastEmotion = tag.name;
          // 注意：payload 里用 kind 而不是 type，否则会覆盖 SSE 事件类型 chat:action
          broadcast('chat:action', { id, kind: tag.type, name: tag.name });
        },
      });
      splitter.flush();
      if (state.aborted) return;
      // 模型忘记输出情绪标签时按回复内容推断一个，保证「聊到开心处会开心」
      if (!state.tags.some((t) => t.type === 'emotion')) {
        const inferred = inferEmotion(state.clean, { allowed: emotionNames(cfg) });
        if (inferred) {
          state.tags.push({ type: 'emotion', name: inferred, inferred: true });
          broadcast('chat:action', { id, kind: 'emotion', name: inferred, inferred: true });
        }
      }
      if (activeChat === state) activeChat = null;
      lastAssistantAt = Date.now();
      broadcast('chat:done', { id, text: state.clean.trim(), tags: state.tags, mode: 'direct' });
    } catch (e) {
      try { splitter.flush(); } catch {}
      if (e?.name === 'AbortError' || state.aborted) return;
      if (activeChat === state) activeChat = null;
      lastAssistantAt = Date.now();
      broadcast('chat:error', { id, message: e?.message || String(e), text: state.clean.trim(), mode: 'direct' });
    }
  })();

  return id;
}

// 最近一条已广播的回复（用于中转 / OneBot 两条通道互相去重）
let lastReplySig = { clean: '', at: 0, via: '' };

/**
 * 统一的「角色发言」出口：AstrBot 的 OneBot 回复（via='onebot'）、中转插件推送（via='relay'）
 * 与久未说话主动开口（via='idle'）都走这里。
 * - 解析 [emotion:…]/[action:…] 标签，同时丢弃 [kiss] 这类伪标签（不会被朗读）
 * - 没有情绪标签时按文字推断兜底（聊到开心处会开心）
 * - 广播 chat:start / delta / action / done，并提交 TTS
 */
function emitAssistantReply(rawText, { messageType = 'private', via = 'onebot', llmMs = null, mode = 'astrbot', proactive = false, source = '' } = {}) {
  const raw = String(rawText || '').trim();
  if (!raw) return null;
  const parsed = parseTags(raw, { motions: allMotionNames() });
  const clean = parsed.text;
  const cleanStr = clean.trim();
  const tags = [...parsed.tags];

  // 中转 + OneBot 两条通道可能在几秒内收到同一条回复（或插件超时重试）：短时间内相同文本只播一次
  const now = Date.now();
  if (cleanStr && now - lastReplySig.at < 5000 && lastReplySig.clean === cleanStr) {
    console.log(`[astrbot] 忽略重复回复（${via} 与 ${lastReplySig.via} 重复到达）：${cleanStr.slice(0, 24)}`);
    return null;
  }
  if (cleanStr) lastReplySig = { clean: cleanStr, at: now, via };

  // 没有情绪标签 → 本地情绪推断兜底
  if (cleanStr && !tags.some((t) => t.type === 'emotion')) {
    const inferred = inferEmotion(cleanStr, { allowed: emotionNames(config) });
    if (inferred) tags.push({ type: 'emotion', name: inferred, inferred: true });
  }

  const id = newId();
  if (!cleanStr && tags.length) {
    for (const tag of tags) broadcast('avatar:action', { kind: tag.type, name: tag.name, source: 'astrbot' });
    return id;
  }

  broadcast('chat:start', {
    id, mode, source: messageType === 'group' ? 'group' : 'private', via,
    ...(proactive ? { proactive: true } : {}),
  });
  if (clean) broadcast('chat:delta', { id, text: clean });
  for (const tag of tags) broadcast('chat:action', { id, kind: tag.type, name: tag.name, ...(tag.inferred ? { inferred: true } : {}) });
  broadcast('chat:done', {
    id, text: cleanStr, tags, mode, via,
    ...(proactive ? { proactive: true } : {}),
    ...(source ? { source } : {}),
    ...(Number.isFinite(llmMs) ? { latencyMs: llmMs } : {}),
  });
  lastAssistantAt = Date.now();

  const latency = Number.isFinite(llmMs) ? llmMs : astrbot.getStatus().lastLatencyMs;
  if (Number.isFinite(latency) && (via === 'relay' || via === 'onebot')) {
    const detail = via === 'relay' ? `LLM 生成 ${latency} ms` : `AstrBot 处理耗时 ${latency} ms`;
    console.log(`[astrbot] ${via === 'relay' ? '中转直达' : '收到'}回复：${detail}（${cleanStr.length} 字），开始语音合成`);
    broadcast('astrbot:status', astrbot.getStatus()); // 让界面上的延迟统计即时刷新
  }

  if (config.tts.enabled && config.tts.engine !== 'off') {
    const emotion = tags.find((t) => t.type === 'emotion')?.name || '';
    const sentences = splitSentencesForTts(clean);
    let seq = 0;
    for (const s of sentences) enqueueTts({ id, seq: seq++, text: s, emotion, isCancelled: () => false });
    if (sentences.length) console.log(`[tts] 已提交 ${sentences.length} 句（并发 ${ttsConcurrency()}，保序下发）：首句「${sentences[0]}」`);
  }
  return id;
}

/** 旧路径：AstrBot 通过 OneBot send_private_msg / send_group_msg 发出来的回复 */
function onAstrBotMessage(msg) {
  return emitAssistantReply(msg?.text || '', {
    messageType: msg?.messageType === 'group' ? 'group' : 'private',
    via: 'onebot',
  });
}

// ---------------------------------------------------------------- 中转插件（/api/astrbot/relay）
function handleBridgeHeartbeat(body = {}) {
  const wasOnline = bridgeOnline();
  const ver = String(body.plugin_version || '').slice(0, 24);
  const verChanged = Boolean(ver && ver !== bridge.onlineVersion);
  bridge.lastSeen = Date.now();
  if (ver) bridge.onlineVersion = ver;
  if (!wasOnline || verChanged) broadcast('astrbot:bridge', bridgeStatus());
}

function handleBridgeReply(body = {}) {
  const rawText = String(body.text || '').trim();
  if (!rawText) return { ok: false, error: 'text 不能为空' };
  bridge.lastSeen = Date.now();
  const ver = String(body.plugin_version || '').slice(0, 24);
  if (ver) bridge.onlineVersion = ver;
  bridge.pushes += 1;
  bridge.lastPushAt = Date.now();
  bridge.lastSource = String(body.source || 'llm').slice(0, 16);
  const t0 = Number(body.llm_started_ms);
  const llmMs = Number.isFinite(t0) && t0 > 0 ? Math.max(0, Date.now() - t0) : null;
  if (llmMs != null) { bridge.lastLlmMs = llmMs; astrbot.lastLatencyMs = llmMs; }
  const id = emitAssistantReply(rawText, {
    messageType: body.message_type === 'group' ? 'group' : 'private',
    via: 'relay',
    llmMs,
  });
  broadcast('astrbot:bridge', bridgeStatus());
  return { ok: true, id: id || '', dedup: !id };
}

astrbot.on('status', (st) => broadcast('astrbot:status', st));
astrbot.on('message', (msg) => {
  try { onAstrBotMessage(msg); } catch (e) { console.error('[astrbot] 处理回复失败：', e); }
});

// ---------------------------------------------------------------- HTTP 工具
const MIME = {
  '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.mjs': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8', '.json': 'application/json; charset=utf-8', '.txt': 'text/plain; charset=utf-8',
  '.md': 'text/markdown; charset=utf-8', '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg',
  '.gif': 'image/gif', '.webp': 'image/webp', '.svg': 'image/svg+xml', '.ico': 'image/x-icon', '.bmp': 'image/bmp',
  '.tga': 'image/x-tga', '.sph': 'application/octet-stream', '.spa': 'application/octet-stream',
  '.pmx': 'application/octet-stream', '.pmd': 'application/octet-stream', '.vmd': 'application/octet-stream',
  '.vpd': 'application/json', '.wav': 'audio/wav', '.mp3': 'audio/mpeg', '.ogg': 'audio/ogg',
  '.webm': 'audio/webm', '.m4a': 'audio/mp4', '.aac': 'audio/aac', '.flac': 'audio/flac',
  '.wasm': 'application/wasm', '.glb': 'model/gltf-binary', '.gltf': 'model/gltf+json', '.bin': 'application/octet-stream',
};

function sendJson(res, obj, status = 200) {
  const body = JSON.stringify(obj);
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
    'Access-Control-Allow-Origin': '*',
  });
  res.end(body);
}

function readBody(req, limit = 64 * 1024 * 1024) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    req.on('data', (c) => {
      size += c.length;
      if (size > limit) { reject(new Error('请求体过大')); req.destroy(); return; }
      chunks.push(c);
    });
    req.on('end', () => resolve(Buffer.concat(chunks)));
    req.on('error', reject);
  });
}

async function readJson(req) {
  const buf = await readBody(req, 8 * 1024 * 1024);
  if (!buf.length) return {};
  try { return JSON.parse(buf.toString('utf8')); } catch { throw new Error('请求体不是合法 JSON'); }
}

function serveStatic(req, res, baseDir, relPath, { cache = false } = {}) {
  let decoded;
  try { decoded = decodeURIComponent(relPath); } catch { res.writeHead(400); res.end('Bad Request'); return; }
  const full = path.resolve(baseDir, '.' + path.sep + decoded.replace(/^\/+/, ''));
  const baseResolved = path.resolve(baseDir);
  if (full !== baseResolved && !full.startsWith(baseResolved + path.sep)) {
    res.writeHead(403); res.end('Forbidden'); return;
  }
  fs.stat(full, (err, st) => {
    if (err || !st.isFile()) { res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' }); res.end('404 Not Found'); return; }
    const ext = path.extname(full).toLowerCase();
    const headers = {
      'Content-Type': MIME[ext] || 'application/octet-stream',
      'Content-Length': st.size,
      'Cache-Control': cache ? 'public, max-age=3600' : 'no-cache',
      'Accept-Ranges': 'none',
    };
    res.writeHead(200, headers);
    if (req.method === 'HEAD') { res.end(); return; }
    const stream = fs.createReadStream(full);
    stream.on('error', () => { try { res.destroy(); } catch {} });
    stream.pipe(res);
  });
}

// ---------------------------------------------------------------- API 路由
async function handleApi(req, res, url) {
  const p = url.pathname;
  const method = req.method || 'GET';

  if (method === 'OPTIONS') {
    res.writeHead(204, {
      'Access-Control-Allow-Origin': '*',
      'Access-Control-Allow-Methods': 'GET,POST,OPTIONS',
      'Access-Control-Allow-Headers': 'Content-Type,X-Audio-Mime,X-Audio-Name',
    });
    res.end();
    return;
  }

  if (p === '/api/health' && method === 'GET') {
    sendJson(res, { ok: true, version: VERSION, name: 'PMXChat' });
    return;
  }

  if (p === '/api/events' && method === 'GET') {
    res.writeHead(200, {
      'Content-Type': 'text/event-stream; charset=utf-8',
      'Cache-Control': 'no-cache, no-transform',
      'Connection': 'keep-alive',
      'X-Accel-Buffering': 'no',
      'Access-Control-Allow-Origin': '*',
    });
    res.write('retry: 2000\n\n');
    res.write(`data: ${JSON.stringify({ type: 'hello', state: buildState() })}\n\n`);
    sseClients.add(res);
    req.on('close', () => { sseClients.delete(res); });
    return;
  }

  if (p === '/api/state' && method === 'GET') {
    sendJson(res, buildState());
    return;
  }

  if (p === '/api/config' && method === 'GET') {
    sendJson(res, maskConfig(config));
    return;
  }

  if (p === '/api/config' && method === 'POST') {
    const patch = await readJson(req);
    const before = JSON.stringify({
      enabled: config.astrbot.enabled, wsUrl: config.astrbot.wsUrl, token: config.astrbot.token,
      selfId: config.astrbot.selfId, userId: config.astrbot.userId, groupId: config.astrbot.groupId,
      userNickname: config.astrbot.userNickname, botNickname: config.astrbot.botNickname, groupName: config.astrbot.groupName,
    });
    const cleaned = unmaskConfig(patch, config);
    config = deepMerge(config, cleaned);
    // 情绪表整体替换（不做深合并，否则删不掉键）
    if (patch?.character?.emotions && typeof patch.character.emotions === 'object') {
      const emo = {};
      for (const [k, v] of Object.entries(patch.character.emotions)) {
        if (k === 'neutral') { emo.neutral = Array.isArray(v) ? v.map(String) : []; continue; }
        emo[k] = Array.isArray(v) ? v.map(String) : [];
      }
      config.character.emotions = emo;
    }
    // 主动搭话台词整体替换 + 清洗（空列表回填默认台词）
    if (patch?.idleTalk && Array.isArray(patch.idleTalk.lines)) {
      const lines = normalizeIdleLines(patch.idleTalk.lines);
      config.idleTalk.lines = lines.length ? lines : [...DEFAULT_IDLE_LINES];
    }
    saveConfig(config);
    idleTalker.reschedule(); // 开关 / 秒数 / 次数上限可能变了
    const after = JSON.stringify({
      enabled: config.astrbot.enabled, wsUrl: config.astrbot.wsUrl, token: config.astrbot.token,
      selfId: config.astrbot.selfId, userId: config.astrbot.userId, groupId: config.astrbot.groupId,
      userNickname: config.astrbot.userNickname, botNickname: config.astrbot.botNickname, groupName: config.astrbot.groupName,
    });
    if (before !== after) {
      if (config.astrbot.enabled) astrbot.restart(); else astrbot.stop();
    }
    // TTS 配置可能变了（音色 / 引擎）：重新预热 Edge 长连接（异步、失败不影响保存）
    if (config.tts.enabled && config.tts.engine === 'edge') tts.warmup?.().catch?.(() => {});
    broadcast('config:updated', maskConfig(config));
    sendJson(res, { ok: true, ...maskConfig(config), astrbot: astrbot.getStatus() });
    return;
  }

  if (p === '/api/assets' && method === 'GET') {
    sendJson(res, scanAssets());
    return;
  }

  if (p === '/api/assets/upload' && method === 'POST') {
    const dirName = url.searchParams.get('dir') || '';
    const rel = url.searchParams.get('path') || '';
    const buf = await readBody(req, 300 * 1024 * 1024);
    const saved = saveUpload(dirName, rel, buf);
    sendJson(res, { ok: true, ...saved });
    return;
  }

  if (p === '/api/assets/delete' && method === 'POST') {
    // 只允许删除 assets/motions 下的 .vmd 文件（动作库面板的管理按钮）
    const body = await readJson(req);
    if (body.dir !== 'motions') { sendJson(res, { ok: false, error: '只允许删除 motions 目录下的动作' }, 400); return; }
    try {
      const rel = String(body.rel || '').replace(/^motions\//, '');
      if (!/\.vmd$/i.test(rel)) throw new Error('只能删除 .vmd 动作文件');
      const full = safeJoin(MOTIONS_DIR, rel);
      if (!fs.existsSync(full)) throw new Error('文件不存在');
      fs.unlinkSync(full);
      sendJson(res, { ok: true, rel: 'motions/' + rel });
    } catch (e) {
      sendJson(res, { ok: false, error: e?.message || String(e) }, 400);
    }
    return;
  }

  if (p === '/api/blend/import' && method === 'POST') {
    // 拆包 .blend：解析网格对象/材质/变换 → 导出 .glb 存到 assets/scenes，舞台直接作为场景加载
    const rawName = String(url.searchParams.get('name') || 'scene.blend');
    try {
      if (!/\.blend$/i.test(rawName)) throw new Error('只支持 .blend 文件');
      const buf = await readBody(req, 1024 * 1024 * 1024);
      if (buf.length < 12) throw new Error('文件为空或不是有效的 .blend');
      const { glb, scene } = blendToGLB(buf);
      let base = rawName.replace(/\.blend$/i, '').replace(/[\\/:*?"<>|\u0000-\u001f]/g, '_').trim().slice(0, 60) || 'scene';
      fs.mkdirSync(SCENES_DIR, { recursive: true });
      let fileName = base + '.glb';
      for (let i = 2; fs.existsSync(path.join(SCENES_DIR, fileName)); i++) fileName = `${base}-${i}.glb`;
      const glbPath = path.join(SCENES_DIR, fileName);
      fs.writeFileSync(glbPath, glb);
      const rel = 'scenes/' + fileName;
      const meta = { name: base, rel, blendVersion: scene.version, stats: scene.stats, glbBytes: glb.length, createdAt: Date.now() };
      try { fs.writeFileSync(glbPath.replace(/\.glb$/i, '.json'), JSON.stringify(meta, null, 2)); } catch {}
      const st = fs.statSync(glbPath);
      sendJson(res, {
        ok: true, meta,
        scene: { name: base, file: fileName, rel, dir: '', ext: 'glb', size: st.size, mtime: st.mtimeMs, url: '/assets/' + rel.split('/').map(encodeURIComponent).join('/') },
      });
    } catch (e) {
      sendJson(res, { ok: false, error: e?.message || String(e) }, 400);
    }
    return;
  }

  if (p === '/api/scenes/delete' && method === 'POST') {
    const body = await readJson(req);
    try {
      const rel = String(body.rel || '').replace(/^scenes\//, '');
      if (!/\.glb$/i.test(rel)) throw new Error('只能删除 .glb 场景文件');
      const full = safeJoin(SCENES_DIR, rel);
      if (!fs.existsSync(full)) throw new Error('场景文件不存在');
      fs.unlinkSync(full);
      try { fs.unlinkSync(full.replace(/\.glb$/i, '.json')); } catch {}
      sendJson(res, { ok: true, rel: 'scenes/' + rel });
    } catch (e) {
      sendJson(res, { ok: false, error: e?.message || String(e) }, 400);
    }
    return;
  }

  if (p === '/api/modelinfo' && method === 'POST') {
    const info = await readJson(req);
    sendJson(res, { ok: true, modelInfo: saveModelInfo(info) });
    return;
  }

  if (p === '/api/actions' && method === 'GET') {
    const vmd = scanAssets().motions.map((m) => ({ name: m.name, rel: m.rel, url: m.url, source: 'vmd' }));
    sendJson(res, {
      motionNames: [...new Set([...BUILTIN_MOTION_NAMES, ...vmd.map((m) => m.name)])],
      builtinMotions: BUILTIN_MOTIONS,
      motions: vmd,
      emotions: emotionNames(config),
      emotionsMap: config.character.emotions,
      modelInfo: currentModelInfo(),
    });
    return;
  }

  if (p === '/api/action' && method === 'POST') {
    const body = await readJson(req);
    const kind = body.type === 'action' ? 'action' : 'emotion';
    const name = String(body.name || '').trim();
    if (!name) { sendJson(res, { ok: false, error: '缺少 name' }, 400); return; }
    broadcast('avatar:action', { kind, name, external: true });
    sendJson(res, { ok: true, kind, name });
    return;
  }

  if (p === '/api/chat' && method === 'POST') {
    const body = await readJson(req);
    const text = String(body.text || '').trim();
    if (!text) { sendJson(res, { ok: false, error: '消息不能为空' }, 400); return; }
    idleTalker.touchUser(); // 用户说话了：清零「连续主动开口」次数并重新计时
    if (config.mode === 'astrbot') {
      try {
        const r = astrbot.sendUserMessage(text);
        sendJson(res, { ok: true, id: 'u' + r.messageId, mode: 'astrbot' });
      } catch (e) {
        sendJson(res, { ok: false, error: e?.message || String(e) }, 409);
      }
      return;
    }
    const id = startDirectChat(text);
    sendJson(res, { ok: true, id, mode: 'direct' });
    return;
  }

  if (p === '/api/chat/stop' && method === 'POST') {
    abortActiveChat('user-stop');
    sendJson(res, { ok: true });
    return;
  }

  if (p === '/api/chat/reset' && method === 'POST') {
    abortActiveChat('reset');
    session.reset();
    idleTalker.touchUser();
    broadcast('chat:reset', {});
    sendJson(res, { ok: true });
    return;
  }

  if (p === '/api/tts' && method === 'POST') {
    const body = await readJson(req);
    const text = String(body.text || '').trim();
    if (!text) { sendJson(res, { ok: false, error: '缺少 text' }, 400); return; }
    try {
      const r = await tts.synthesize(text, { voice: body.voice });
      if (!r) { sendJson(res, { ok: false, error: 'TTS 已关闭' }, 400); return; }
      sendJson(res, {
        ok: true, url: r.url, engine: r.engine,
        ...(r.fallbackFrom ? { fallbackFrom: r.fallbackFrom, fallbackReason: r.fallbackReason || '' } : {}),
      });
    } catch (e) {
      sendJson(res, { ok: false, error: e?.message || String(e) }, 502);
    }
    return;
  }

  if (p === '/api/voices' && method === 'GET') {
    sendJson(res, await tts.listVoices());
    return;
  }

  if (p === '/api/asr' && method === 'POST') {
    const mime = req.headers['x-audio-mime'] || 'audio/webm';
    const filename = req.headers['x-audio-name'] || 'speech.webm';
    const buf = await readBody(req, 30 * 1024 * 1024);
    try {
      const r = await transcribe(config, buf, { filename: String(filename), mime: String(mime) });
      sendJson(res, { ok: true, text: r.text });
    } catch (e) {
      sendJson(res, { ok: false, error: e?.message || String(e) }, 502);
    }
    return;
  }

  if (p === '/api/test/llm' && method === 'POST') {
    const body = await readJson(req);
    try {
      const r = await testLLM(config, body.llm);
      sendJson(res, r);
    } catch (e) {
      sendJson(res, { ok: false, error: e?.message || String(e) }, 502);
    }
    return;
  }

  if (p === '/api/astrbot/status' && method === 'GET') {
    sendJson(res, astrbot.getStatus());
    return;
  }

  if (p === '/api/astrbot/discover' && method === 'GET') {
    try {
      sendJson(res, await discoverLocalAstrBot());
    } catch (e) {
      sendJson(res, { found: false, error: e?.message || String(e) });
    }
    return;
  }

  if (p === '/api/astrbot/connect' && method === 'POST') {
    let body = {};
    try { body = await readJson(req); } catch { body = {}; }
    config.astrbot.enabled = true;
    // 连接 AstrBot 时默认把对话引擎也切过去（传 { switchMode: false } 可只连接不切换）
    if (body.switchMode !== false) config.mode = 'astrbot';
    saveConfig(config);
    astrbot.restart();
    broadcast('config:updated', maskConfig(config));
    sendJson(res, { ok: true, mode: config.mode, status: astrbot.getStatus() });
    return;
  }

  if (p === '/api/astrbot/disconnect' && method === 'POST') {
    config.astrbot.enabled = false;
    saveConfig(config);
    astrbot.stop();
    broadcast('config:updated', maskConfig(config));
    sendJson(res, { ok: true, status: astrbot.getStatus() });
    return;
  }

  // ---- AstrBot 中转加速插件：插件侧推送入口（hello / ping / reply）
  if (p === '/api/astrbot/relay' && method === 'POST') {
    let body = {};
    try { body = await readJson(req); } catch { body = {}; }
    const ev = String(body.event || 'reply');
    if (ev === 'hello' || ev === 'ping') {
      handleBridgeHeartbeat(body);
      sendJson(res, { ok: true, now: Date.now(), bridge: bridgeStatus() });
      return;
    }
    if (ev === 'reply') {
      try {
        const r = handleBridgeReply(body);
        sendJson(res, r, r.ok ? 200 : 400);
      } catch (e) {
        console.error('[astrbot] 中转回复处理失败：', e);
        sendJson(res, { ok: false, error: e?.message || String(e) }, 500);
      }
      return;
    }
    sendJson(res, { ok: false, error: '未知 event（支持 hello / ping / reply）' }, 400);
    return;
  }

  // ---- 中转插件状态（是否已安装 / 是否在线 / 最近一次 LLM 耗时）
  if (p === '/api/astrbot/bridge' && method === 'GET') {
    sendJson(res, { ok: true, ...bridgeStatus() });
    return;
  }

  // ---- 一键添加（或更新）中转插件：写配置 → 打 zip → 调 AstrBot Dashboard API 热安装 → 失败回退复制
  if (p === '/api/astrbot/bridge/install' && method === 'POST') {
    const result = await installBridgePlugin({
      baseUrl: `http://127.0.0.1:${listenPort}`,
      userId: config.astrbot.userId,
      characterName: config.character.name || '',
      emotions: emotionNames(config),
      actions: allMotionNames(),
    });
    if (result.ok) {
      // 接口热加载 / 回退重载后，等插件发来第一次心跳（最多 3.5 秒）
      if (result.mode === 'api' || result.reloaded) await waitFor(() => bridgeOnline(), { timeoutMs: 3500, intervalMs: 200 });
      const st = bridgeStatus();
      broadcast('astrbot:bridge', st);
      sendJson(res, { ...result, online: st.online, bridge: st });
    } else {
      console.warn('[astrbot] 一键添加插件失败：', result.error);
      sendJson(res, result, 400);
    }
    return;
  }

  sendJson(res, { ok: false, error: `未知接口：${method} ${p}` }, 404);
}

function buildState() {
  const masked = maskConfig(config);
  return {
    ok: true,
    version: VERSION,
    name: 'PMXChat',
    config: masked.config,
    secretsSet: masked.secretsSet,
    astrbot: astrbot.getStatus(),
    bridge: bridgeStatus(),
    idleTalk: idleTalker.snapshot(),
    assets: scanAssets(),
    builtinMotions: BUILTIN_MOTIONS,
    modelInfo: getModelInfo(),
    activeChat: activeChat ? { id: activeChat.id } : null,
    platform: process.platform,
    gpuPolicy: { forceHighPerfGpu: config.performance?.forceHighPerfGpu !== false },
  };
}

// ---------------------------------------------------------------- 服务器
const server = http.createServer(async (req, res) => {
  const url = new URL(req.url || '/', 'http://localhost');
  const p = url.pathname;
  try {
    if (p.startsWith('/api/')) {
      await handleApi(req, res, url);
      return;
    }
    if ((req.method || 'GET') !== 'GET' && (req.method || 'GET') !== 'HEAD') {
      res.writeHead(405); res.end('Method Not Allowed'); return;
    }
    if (p === '/' || p === '') {
      serveStatic(req, res, WEB_DIR, '/index.html');
      return;
    }
    if (p.startsWith('/assets/')) {
      serveStatic(req, res, ASSETS_DIR, p.slice('/assets'.length), { cache: p.startsWith('/assets/cache/') });
      return;
    }
    if (p === '/favicon.ico') {
      serveStatic(req, res, WEB_DIR, '/favicon.svg');
      return;
    }
    serveStatic(req, res, WEB_DIR, p);
  } catch (e) {
    console.error('[http] 请求出错：', p, e);
    if (!res.headersSent) sendJson(res, { ok: false, error: e?.message || String(e) }, 500);
    else { try { res.end(); } catch {} }
  }
});

export function startServer({ port, host } = {}) {
  const cfg = config.server;
  const wantPort = Number(port ?? process.env.PMXCHAT_PORT ?? process.env.PORT ?? cfg.port) || 8765;
  const wantHost = host || process.env.PMXCHAT_HOST || cfg.host || '127.0.0.1';
  return new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(wantPort, wantHost, () => {
      const addr = server.address();
      listenPort = addr.port;
      const shownHost = wantHost === '0.0.0.0' || wantHost === '::' ? '127.0.0.1' : wantHost;
      const url = `http://${shownHost}:${addr.port}`;
      console.log('');
      console.log('  ✦ PMXChat 已启动');
      console.log(`  本地地址：${url}`);
      console.log(`  模式：${config.mode === 'astrbot' ? 'AstrBot（OneBot v11）' : '直连 LLM'}  |  TTS：${config.tts.enabled ? config.tts.engine : '关闭'}`);
      console.log('  用浏览器打开上面的地址即可使用（推荐 Edge / Chrome）。');
      console.log('');
      if (config.astrbot.enabled) astrbot.start();
      idleTalker.start(); // 开始「久未说话主动开口」计时（配置关闭时不会触发）
      // Edge TTS 预热：后台提前建立长连接，第一句回复不用再等 TLS/WS 握手
      if (config.tts.enabled && config.tts.engine === 'edge') tts.warmup?.().catch?.(() => {});
      resolve({ server, url, port: addr.port });
    });
  });
}

if (IS_MAIN) {
  startServer().catch((e) => {
    console.error('启动失败：', e?.message || e);
    process.exit(1);
  });
  const shutdown = () => {
    try { astrbot.stop(); } catch {}
    try { server.close(); } catch {}
    process.exit(0);
  };
  process.on('SIGINT', shutdown);
  process.on('SIGTERM', shutdown);
}

export { server, config, session, tts, astrbot, broadcast, buildState };