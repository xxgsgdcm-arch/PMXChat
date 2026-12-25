// TTS 引擎：Edge TTS（msedge-tts，在线）/ OpenAI 兼容 /audio/speech / Windows SAPI（本地离线）
// 所有合成结果写入 assets/cache/tts 并返回 /assets/cache/tts/<file> URL
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { spawn } from 'node:child_process';
import { TTS_CACHE_DIR, ROOT, ensureDirs } from './config.mjs';
import { joinUrl } from './llm.mjs';
import { sanitizeForTts } from './tags.mjs';

const SAPI_SCRIPT_SRC = path.join(ROOT, 'server', 'scripts', 'sapi.ps1');
let sapiScriptPath = '';
/** 打包成 asar 后 powershell.exe 读不到包内文件：首次使用时把 sapi.ps1 释放到系统临时目录 */
function getSapiScript() {
  if (sapiScriptPath) return sapiScriptPath;
  if (!SAPI_SCRIPT_SRC.includes('.asar')) { sapiScriptPath = SAPI_SCRIPT_SRC; return sapiScriptPath; }
  const src = fs.readFileSync(SAPI_SCRIPT_SRC);
  const hash = crypto.createHash('sha1').update(src).digest('hex').slice(0, 12);
  const dest = path.join(os.tmpdir(), `pmxchat-sapi-${hash}.ps1`);
  try { if (!fs.existsSync(dest) || fs.readFileSync(dest).length !== src.length) fs.writeFileSync(dest, src); } catch {}
  sapiScriptPath = dest;
  return sapiScriptPath;
}
const EXT_BY_ENGINE = { edge: 'mp3', sapi: 'wav' };

function runProcess(cmd, args, timeoutMs = 30000) {
  return new Promise((resolve, reject) => {
    const child = spawn(cmd, args, { windowsHide: true });
    let stderr = '';
    let stdout = '';
    const timer = setTimeout(() => { try { child.kill(); } catch {} reject(new Error('进程超时')); }, timeoutMs);
    child.stdout?.on('data', (d) => { stdout += d.toString(); });
    child.stderr?.on('data', (d) => { stderr += d.toString(); });
    child.on('error', (e) => { clearTimeout(timer); reject(e); });
    child.on('close', (code) => {
      clearTimeout(timer);
      if (code === 0) resolve(stdout);
      else reject(new Error(`${path.basename(cmd)} 退出码 ${code}：${stderr.slice(0, 300)}`));
    });
  });
}

function xmlEscape(s) {
  return String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
}

let edgeModPromise = null;
function loadEdgeModule() {
  // 模块只加载一次；连接复用见下方 EDGE_POOL
  if (!edgeModPromise) edgeModPromise = import('msedge-tts').then((mod) => mod.default ?? mod);
  return edgeModPromise;
}

// Edge TTS 连接池：msedge-tts 的 setMetadata 在语音/格式不变且 WebSocket 仍打开时会直接返回，
// 多个 toStream 请求按各自的 requestId 复用到同一条 WSS 连接上 —— 省掉每句一次 TLS/WebSocket 握手（通常 300–800ms）。
// 连接被服务端关闭或出错时，下一次 setMetadata 会自动重连；失败时我们把它移出池子，下次重新创建。
const EDGE_POOL = new Map(); // voice -> MsEdgeTTS

async function acquireEdge(voice) {
  const { MsEdgeTTS, OUTPUT_FORMAT } = await loadEdgeModule();
  let tts = EDGE_POOL.get(voice);
  if (!tts) {
    tts = new MsEdgeTTS({ connectionTimeoutMs: 8000, synthesisTimeoutMs: 40000 });
    EDGE_POOL.set(voice, tts);
  }
  try {
    await tts.setMetadata(voice, OUTPUT_FORMAT.AUDIO_24KHZ_48KBITRATE_MONO_MP3);
    return tts;
  } catch (e) {
    if (EDGE_POOL.get(voice) === tts) EDGE_POOL.delete(voice);
    try { tts.close(); } catch {}
    throw e;
  }
}

function releaseEdge(voice, tts) {
  // 仅连接级故障（超时/断开/空音频）才丢弃复用连接；调用方自己抛错时也会走到这里
  if (EDGE_POOL.get(voice) === tts) EDGE_POOL.delete(voice);
  try { tts.close(); } catch {}
}

async function synthEdge(text, opts, file) {
  const voice = opts.voice || 'zh-CN-XiaoyiNeural';
  const tts = await acquireEdge(voice);
  let timer;
  let ok = false;
  try {
    const { audioStream } = tts.toStream(xmlEscape(text), {
      rate: opts.rate || '+0%',
      pitch: opts.pitch || '+0Hz',
    });
    const chunks = [];
    await new Promise((resolve, reject) => {
      let settled = false;
      const done = (err) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        err ? reject(err) : resolve();
      };
      timer = setTimeout(() => { try { audioStream.destroy(); } catch {} done(new Error('Edge TTS 合成超时')); }, 40000);
      audioStream.on('data', (c) => chunks.push(Buffer.from(c)));
      audioStream.on('end', () => done());
      audioStream.on('close', () => done());
      audioStream.on('error', (e) => done(e));
    });
    const buf = Buffer.concat(chunks);
    if (buf.length < 300) throw new Error('Edge TTS 返回了空音频');
    fs.writeFileSync(file, buf);
    ok = true;
  } finally {
    clearTimeout(timer);
    if (!ok) releaseEdge(voice, tts); // 失败后丢弃旧连接，避免后续句子继续踩坏掉的 WebSocket
  }
}

async function synthSapi(text, opts, file) {
  if (process.platform !== 'win32') throw new Error('SAPI 仅支持 Windows');
  const txtFile = `${file}.txt`;
  fs.writeFileSync(txtFile, text, 'utf8');
  const pct = parseFloat(String(opts.rate || '+0%').replace('%', ''));
  const sapiRate = Math.max(-10, Math.min(10, Math.round((Number.isFinite(pct) ? pct : 0) / 10)));
  try {
    await runProcess(
      'powershell.exe',
      ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', getSapiScript(),
        '-TextFile', txtFile, '-OutFile', file, '-Voice', opts.sapiVoice || '', '-Rate', String(sapiRate)],
      40000,
    );
  } finally {
    try { fs.unlinkSync(txtFile); } catch {}
  }
  if (!fs.existsSync(file) || fs.statSync(file).size < 200) {
    throw new Error('SAPI 合成失败（系统可能缺少中文语音包）');
  }
}

async function postTtsJson(url, headers, body, label) {
  const res = await fetch(url, {
    method: 'POST',
    headers,
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(60000),
  });
  if (!res.ok) {
    const t = await res.text().catch(() => '');
    const err = new Error(`${label} 返回 HTTP ${res.status}${t ? '：' + t.replace(/\s+/g, ' ').slice(0, 180) : ''}`);
    err.httpStatus = res.status;
    throw err;
  }
  const buf = Buffer.from(await res.arrayBuffer());
  if (buf.length < 200) throw new Error(`${label} 返回了空音频`);
  return buf;
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/**
 * 带重试的 TTS 请求：很多闭源 / 第三方 TTS（如 BreezeBlue）限制「单 Key 并发 1」，
 * 并发稍高就会返回 429 RATE_LIMITED；以前会直接回退到 Edge，出现同一段回复里声音突然变人。
 * 这里对 429 / 5xx / 网络错误等可恢复错误退避重试（500ms、1200ms），仍然失败才交给上层回退。
 */
async function postTtsJsonRetry(url, headers, body, label, { retries = 2, backoffMs = [500, 1200] } = {}) {
  let lastErr;
  for (let attempt = 0; attempt <= retries; attempt++) {
    try {
      return await postTtsJson(url, headers, body, label);
    } catch (e) {
      lastErr = e;
      const st = e.httpStatus;
      const retryable = !st || st === 408 || st === 429 || st >= 500;
      if (!retryable || attempt === retries) break;
      await sleep(backoffMs[Math.min(attempt, backoffMs.length - 1)]);
    }
  }
  throw lastErr;
}

/**
 * OpenAI 兼容 TTS。
 * 支持两种接口风格：
 *  - openai    ：POST {baseUrl}/audio/speech，体 { model, input, voice, response_format }（OpenAI、GPT-SoVITS、Fish Speech 等）
 *  - elevenlabs：POST {baseUrl}/text-to-speech/{voice}?output_format=mp3，体 { text, model_id, language_code }（ElevenLabs、BreezeBlue 等）
 * style=auto 时：地址含 breeze.blue 或音色形如 voc_xxx 先用 elevenlabs 风格；否则先试 openai 风格，遇 404/405/400/422 再换另一种。
 * 返回实际使用的风格名。
 */
async function synthOpenAI(text, o, file) {
  if (!o.baseUrl || !/^https?:\/\//i.test(o.baseUrl)) throw new Error('未配置 OpenAI 兼容 TTS 的 Base URL');
  if (!o.apiKey && !/^https?:\/\/(localhost|127\.0\.0\.1|\[::1\])/i.test(o.baseUrl)) throw new Error('未配置 TTS API Key');
  const base = String(o.baseUrl).trim().replace(/\/+$/, '');
  const fmt = String(o.format || 'mp3').toLowerCase();
  const model = String(o.model || 'tts-1').trim() || 'tts-1';
  const voice = String(o.voice || 'alloy').trim() || 'alloy';
  const stylePref = String(o.style || 'auto').toLowerCase();
  let styles;
  if (stylePref === 'openai') styles = ['openai'];
  else if (stylePref === 'elevenlabs' || stylePref === 'breeze' || stylePref === 'breezeblue') styles = ['elevenlabs'];
  else styles = (/breeze\.blue/i.test(base) || /^voc_/i.test(voice)) ? ['elevenlabs', 'openai'] : ['openai', 'elevenlabs'];

  const errors = [];
  let lastStatus = 0;
  for (let i = 0; i < styles.length; i++) {
    const style = styles[i];
    try {
      let buf;
      if (style === 'openai') {
        const headers = { 'Content-Type': 'application/json', ...(o.apiKey ? { Authorization: `Bearer ${o.apiKey}` } : {}) };
        buf = await postTtsJsonRetry(`${base}/audio/speech`, headers, {
          model, input: text, voice, response_format: fmt,
        }, 'OpenAI TTS（/audio/speech）');
      } else {
        const headers = { 'Content-Type': 'application/json' };
        if (o.apiKey) { headers.Authorization = `Bearer ${o.apiKey}`; headers['xi-api-key'] = o.apiKey; }
        const lang = String(o.language || 'zh').trim() || 'zh';
        const url = `${base}/text-to-speech/${encodeURIComponent(voice)}?output_format=${encodeURIComponent(fmt)}`;
        buf = await postTtsJsonRetry(url, headers, {
          text, model_id: model, language_code: lang,
        }, 'ElevenLabs 风格 TTS（/text-to-speech）');
      }
      fs.writeFileSync(file, buf);
      return style;
    } catch (e) {
      errors.push(e.message);
      const st = e.httpStatus;
      if (st) lastStatus = st;
      const canRetryOther = stylePref === 'auto' && i < styles.length - 1 && (!st || st === 400 || st === 404 || st === 405 || st === 422);
      if (!canRetryOther) {
        const err = new Error(errors.join('；'));
        if (lastStatus) err.httpStatus = lastStatus;
        throw err;
      }
    }
  }
  const err = new Error(errors.join('；') || 'OpenAI 兼容 TTS 合成失败');
  if (lastStatus) err.httpStatus = lastStatus;
  throw err;
}

export class TTSService {
  constructor(getConfig) {
    this.getConfig = getConfig;
    this.voiceCache = null;
    this._inflight = new Map(); // 缓存文件 → 正在合成的 Promise（同一句话并发请求只合成一次）
  }

  /** 预热：提前建立 Edge TTS 的长连接，第一句回复不用再等握手（失败静默忽略） */
  warmup() {
    const t = this.getConfig().tts;
    if (!t.enabled || t.engine !== 'edge') return Promise.resolve(false);
    const voice = t.voice || 'zh-CN-XiaoyiNeural';
    return acquireEdge(voice).then(() => true).catch(() => false);
  }

  _file(engine, hash, ext) {
    return path.join(TTS_CACHE_DIR, `tts_${engine}_${hash}.${ext}`);
  }

  _url(file) {
    return '/assets/cache/tts/' + path.basename(file);
  }

  /**
   * 合成一段文本，返回 { url, engine, cached, fallbackFrom?, fallbackReason? }；TTS 关闭时返回 null
   * 仅当主引擎失败且 tts.fallback=true 时才会回退到其它引擎，并带上 fallbackFrom / fallbackReason 供前端提示。
   */
  async synthesize(text, { voice } = {}) {
    const cfg = this.getConfig();
    const t = cfg.tts;
    if (!t.enabled || t.engine === 'off') return null;
    // 朗读前最后一道清洗：去掉残留的情绪/动作标签、[kiss] 这类伪标签和 Markdown 记号
    const clean = sanitizeForTts(text).replace(/\s+/g, ' ').trim();
    if (!clean) return null;

    ensureDirs();
    const chain = [t.engine];
    if (t.fallback) {
      for (const e of ['edge', 'sapi']) {
        if (!chain.includes(e) && (e !== 'sapi' || process.platform === 'win32')) chain.push(e);
      }
    }
    let lastErr = null;
    let primaryErr = null;
    for (const engine of chain) {
      try {
        const r = await this._synthWith(engine, clean, t, voice);
        if (r) {
          if (engine !== t.engine && primaryErr) {
            return { ...r, fallbackFrom: t.engine, fallbackReason: primaryErr.message || String(primaryErr) };
          }
          return r;
        }
      } catch (e) {
        lastErr = e;
        if (engine === t.engine) primaryErr = e;
      }
    }
    throw lastErr || new Error('TTS 合成失败');
  }

  async _synthWith(engine, text, t, voiceOverride) {
    let key, ext, file, runner, cacheKey;
    if (engine === 'edge') {
      const voice = voiceOverride || t.voice || 'zh-CN-XiaoyiNeural';
      const opts = { voice, rate: t.rate || '+0%', pitch: t.pitch || '+0Hz' };
      cacheKey = ['edge', opts, text];
      ext = 'mp3';
      file = this._file(engine, crypto.createHash('sha1').update(JSON.stringify(cacheKey)).digest('hex'), ext);
      runner = () => synthEdge(text, opts, file);
    } else if (engine === 'sapi') {
      const opts = { sapiVoice: t.sapiVoice || '', rate: t.rate || '+0%' };
      cacheKey = ['sapi', opts, text];
      ext = 'wav';
      file = this._file(engine, crypto.createHash('sha1').update(JSON.stringify(cacheKey)).digest('hex'), ext);
      runner = () => synthSapi(text, opts, file);
    } else if (engine === 'openai') {
      const o = t.openai || {};
      const fmt = String(o.format || 'mp3').toLowerCase();
      ext = ['mp3', 'wav', 'opus', 'aac', 'flac', 'pcm'].includes(fmt) ? fmt : 'mp3';
      cacheKey = ['openai', o.baseUrl, o.model, o.voice, fmt, o.style || 'auto', o.language || 'zh', text];
      file = this._file(engine, crypto.createHash('sha1').update(JSON.stringify(cacheKey)).digest('hex'), ext);
      runner = () => synthOpenAI(text, o, file);
    } else {
      throw new Error(`未知 TTS 引擎：${engine}`);
    }
    if (fs.existsSync(file) && fs.statSync(file).size > 200) {
      return { url: this._url(file), engine, cached: true };
    }
    const running = this._inflight.get(file);
    if (running) return running;
    const job = (async () => {
      try { fs.rmSync(file, { force: true }); } catch {}
      const detail = await runner();
      return { url: this._url(file), engine, cached: false, ...(detail && typeof detail === 'object' ? detail : {}) };
    })().finally(() => { if (this._inflight.get(file) === job) this._inflight.delete(file); });
    this._inflight.set(file, job);
    return job;
  }

  async listVoices() {
    if (this.voiceCache) return this.voiceCache;
    const out = { edge: [], sapi: [] };
    try {
      const { MsEdgeTTS } = await loadEdgeModule();
      const tts = new MsEdgeTTS();
      const voices = await tts.getVoices();
      try { tts.close(); } catch {}
      out.edge = (voices || []).map((v) => ({
        id: v.ShortName, name: v.FriendlyName || v.ShortName, locale: v.Locale, gender: v.Gender,
      }));
    } catch { /* 网络不可用时保持为空 */ }
    if (process.platform === 'win32') {
      try {
        const ps = '[Console]::OutputEncoding=[Text.Encoding]::UTF8; Add-Type -AssemblyName System.Speech; (New-Object System.Speech.Synthesis.SpeechSynthesizer).GetInstalledVoices() | ForEach-Object { $_.VoiceInfo.Name + "|" + $_.VoiceInfo.Culture.Name + "|" + $_.VoiceInfo.Gender }';
        const stdout = await runProcess('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', ps], 20000);
        out.sapi = stdout.split(/\r?\n/).map((l) => l.trim()).filter((l) => l.includes('|')).map((l) => {
          const [name, locale, gender] = l.split('|');
          return { id: name, name, locale, gender };
        });
      } catch { /* ignore */ }
    }
    // 仅在拿到数据时缓存（避免网络短暂失败永久缓存空列表）
    if (out.edge.length || out.sapi.length) this.voiceCache = out;
    return out;
  }
}