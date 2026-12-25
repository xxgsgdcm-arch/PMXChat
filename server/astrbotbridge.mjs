// AstrBot 中转插件（astrbot_plugin_pmxchat_bridge）的「一键添加」与状态检测：
// - 定位本机 AstrBot 数据目录（~/.astrbot/data）：插件目录 data/plugins、配置目录 data/config、dashboard 端口与 jwt_secret
// - 把 PMXChat 当前地址 / 用户 ID / 情绪表 / 动作表写入插件配置
// - 纯 JS 打 zip → 用本机 cmd_config.json 里的 jwt_secret 签发 HS256 Dashboard JWT → 调 AstrBot 官方接口
//   POST /api/plugin/install/upload 热安装（AstrBot 会立即加载插件，无需重启）
// - Dashboard 不可用 / 接口失败时回退：直接复制插件文件到 data/plugins，并在旧版已安装时尝试 /api/plugin/reload
import fs from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';
import crypto from 'node:crypto';
import { astrBotConfigCandidates } from './astrbot.mjs';
import { ROOT } from './config.mjs';

export const BRIDGE_PLUGIN_NAME = 'astrbot_plugin_pmxchat_bridge';
const PLUGIN_SRC_DIR = path.join(ROOT, 'astrbot_plugin', BRIDGE_PLUGIN_NAME);
const PLUGIN_FILES = ['main.py', 'metadata.yaml', '_conf_schema.json', 'README.md'];
const DEFAULT_EMOTIONS = 'happy,sad,angry,surprised,shy,think,wink';
const DEFAULT_ACTIONS = 'wave,nod,shake,bow,clap,jump,dance,stretch,shy';

// AstrBot 4.29+ 的 Dashboard API 迁到了 /api/v1/plugins/...（路由前缀 /api/v1，见 dashboard/api/router.py）；
// 更早的版本在 /api/plugin/...（注意旧上传接口是连字符 install-upload，见 legacy_router）。
// 两套路径都试一遍，优先新路径。
const INSTALL_ENDPOINTS = ['/api/v1/plugins/install/upload', '/api/plugin/install-upload'];
const RELOAD_ENDPOINTS = [
  { path: '/api/v1/plugins/reload', body: () => ({ plugin_id: BRIDGE_PLUGIN_NAME }) },
  { path: '/api/plugin/reload', body: () => ({ name: BRIDGE_PLUGIN_NAME }) },
];

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/** 读取插件源码里的版本号（metadata.yaml 的 version 字段） */
export function readPluginSourceVersion() {
  try {
    const y = fs.readFileSync(path.join(PLUGIN_SRC_DIR, 'metadata.yaml'), 'utf8');
    const m = /^version:\s*["']?v?([^"'\s]+)/m.exec(y);
    return m ? m[1] : '';
  } catch {
    return '';
  }
}

/** 定位本机 AstrBot（返回数据目录结构；找不到返回 found:false） */
export function findAstrBot() {
  for (const file of astrBotConfigCandidates()) {
    if (!file) continue;
    let cfg;
    try {
      if (!fs.existsSync(file)) continue;
      cfg = JSON.parse(fs.readFileSync(file, 'utf8').replace(/^\uFEFF/, ''));
    } catch {
      continue;
    }
    const dataDir = path.dirname(file);
    return {
      found: true,
      configFile: file,
      dataDir,
      pluginsDir: path.join(dataDir, 'plugins'),
      configDir: path.join(dataDir, 'config'),
      cfg,
    };
  }
  return { found: false };
}

/** 已安装插件信息（只读文件系统，不访问网络） */
export function getBridgeInstallInfo() {
  const srcVersion = readPluginSourceVersion();
  const found = findAstrBot();
  if (!found.found) {
    return {
      astrbotFound: false, installed: false, installedVersion: '', sourceVersion: srcVersion,
      pluginDir: '', astrbotDataDir: '', dashboardPort: 6185,
    };
  }
  const pluginDir = path.join(found.pluginsDir, BRIDGE_PLUGIN_NAME);
  const installed = fs.existsSync(path.join(pluginDir, 'main.py'));
  let installedVersion = '';
  if (installed) {
    try {
      const y = fs.readFileSync(path.join(pluginDir, 'metadata.yaml'), 'utf8');
      const m = /^version:\s*["']?v?([^"'\s]+)/m.exec(y);
      installedVersion = m ? m[1] : '';
    } catch { /* ignore */ }
  }
  return {
    astrbotFound: true,
    installed,
    installedVersion,
    sourceVersion: srcVersion,
    updatable: Boolean(installed && srcVersion && installedVersion && installedVersion !== srcVersion),
    pluginDir,
    astrbotDataDir: found.dataDir,
    dashboardPort: Number(found.cfg?.dashboard?.port) || 6185,
  };
}

// ---------------------------------------------------------------- ZIP（纯 JS，deflate）
function crc32(buf) {
  if (typeof zlib.crc32 === 'function') return zlib.crc32(buf) >>> 0;
  let c = ~0;
  for (let i = 0; i < buf.length; i++) {
    c ^= buf[i];
    for (let k = 0; k < 8; k++) c = (c >>> 1) ^ (0xedb88320 & -(c & 1));
  }
  return (~c) >>> 0;
}

/** 生成标准 ZIP（deflate 压缩、UTF-8 文件名），entries: [{ name, data: Buffer }] */
export function createZip(entries, { date = new Date() } = {}) {
  const parts = [];
  const central = [];
  let offset = 0;
  const dosTime = ((date.getHours() & 0x1f) << 11) | ((date.getMinutes() & 0x3f) << 5) | (Math.floor(date.getSeconds() / 2) & 0x1f);
  const dosDate = (((Math.max(1980, date.getFullYear()) - 1980) & 0x7f) << 9) | (((date.getMonth() + 1) & 0x0f) << 5) | (date.getDate() & 0x1f);
  for (const e of entries) {
    const name = Buffer.from(String(e.name).replace(/\\/g, '/'), 'utf8');
    const raw = Buffer.isBuffer(e.data) ? e.data : Buffer.from(String(e.data ?? ''), 'utf8');
    const comp = zlib.deflateRawSync(raw, { level: 9 });
    const useDeflate = comp.length < raw.length;
    const body = useDeflate ? comp : raw;
    const method = useDeflate ? 8 : 0;
    const crc = crc32(raw);

    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(20, 4);
    local.writeUInt16LE(0x0800, 6); // UTF-8
    local.writeUInt16LE(method, 8);
    local.writeUInt16LE(dosTime, 10);
    local.writeUInt16LE(dosDate, 12);
    local.writeUInt32LE(crc, 14);
    local.writeUInt32LE(body.length, 18);
    local.writeUInt32LE(raw.length, 22);
    local.writeUInt16LE(name.length, 26);
    local.writeUInt16LE(0, 28);
    parts.push(local, name, body);

    const cen = Buffer.alloc(46);
    cen.writeUInt32LE(0x02014b50, 0);
    cen.writeUInt16LE(20, 4);
    cen.writeUInt16LE(20, 6);
    cen.writeUInt16LE(0x0800, 8);
    cen.writeUInt16LE(method, 10);
    cen.writeUInt16LE(dosTime, 12);
    cen.writeUInt16LE(dosDate, 14);
    cen.writeUInt32LE(crc, 16);
    cen.writeUInt32LE(body.length, 20);
    cen.writeUInt32LE(raw.length, 24);
    cen.writeUInt16LE(name.length, 28);
    cen.writeUInt32LE(offset, 42);
    central.push(cen, name);

    offset += local.length + name.length + body.length;
  }
  const cenBuf = Buffer.concat(central);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(entries.length, 8);
  eocd.writeUInt16LE(entries.length, 10);
  eocd.writeUInt32LE(cenBuf.length, 12);
  eocd.writeUInt32LE(offset, 16);
  return Buffer.concat([...parts, cenBuf, eocd]);
}

/** 把仓库里的中转插件源码打成 zip（目录前缀 astrbot_plugin_pmxchat_bridge/） */
export function buildPluginZip() {
  const entries = [];
  for (const rel of PLUGIN_FILES) {
    const full = path.join(PLUGIN_SRC_DIR, rel);
    if (!fs.existsSync(full)) throw new Error(`插件源码缺失：${rel}（请确认 astrbot_plugin 目录完整）`);
    entries.push({ name: `${BRIDGE_PLUGIN_NAME}/${rel}`, data: fs.readFileSync(full) });
  }
  return createZip(entries);
}

// ---------------------------------------------------------------- Dashboard JWT
const b64url = (buf) => Buffer.from(buf).toString('base64').replace(/=+$/g, '').replace(/\+/g, '-').replace(/\//g, '_');

/** 用 AstrBot 配置里的 dashboard.jwt_secret 签发本机 Dashboard JWT（HS256，payload 只要 username 合法即可） */
export function signDashboardJwt(secret, username = 'astrbot', ttlSec = 3600) {
  if (!secret) throw new Error('缺少 jwt_secret');
  const now = Math.floor(Date.now() / 1000);
  const header = b64url(JSON.stringify({ alg: 'HS256', typ: 'JWT' }));
  const payload = b64url(JSON.stringify({ username: String(username || 'astrbot'), iat: now, exp: now + ttlSec }));
  const sig = crypto.createHmac('sha256', String(secret)).update(`${header}.${payload}`).digest();
  return `${header}.${payload}.${b64url(sig)}`;
}

/** 生成要写入 AstrBot 的插件配置（保留已有未知键，更新 PMXChat 相关键） */
export function buildPluginConfig({ baseUrl, userId, characterName, emotions, actions, existing = {} } = {}) {
  const emoList = Array.isArray(emotions) ? emotions.filter(Boolean) : [];
  const actList = Array.isArray(actions) ? actions.filter(Boolean) : [];
  return {
    ...(existing && typeof existing === 'object' ? existing : {}),
    enable: true,
    pmxchat_url: String(baseUrl || 'http://127.0.0.1:8765').replace(/\/+$/, ''),
    user_ids: String(userId ?? 10000),
    platforms: existing?.platforms || 'aiocqhttp',
    bypass_segmented_reply: true,
    skip_other_voice: true,
    inject_emotion_prompt: true,
    character_name: String(characterName || ''),
    emotions: emoList.length ? emoList.join(',') : DEFAULT_EMOTIONS,
    actions: actList.length ? actList.join(',') : DEFAULT_ACTIONS,
  };
}

function writePluginConfigFile(configDir, pluginConfig) {
  fs.mkdirSync(configDir, { recursive: true });
  const file = path.join(configDir, `${BRIDGE_PLUGIN_NAME}_config.json`);
  fs.writeFileSync(file, JSON.stringify(pluginConfig, null, 2), 'utf8');
  return file;
}

function copyPluginFiles(pluginDir) {
  fs.mkdirSync(pluginDir, { recursive: true });
  for (const rel of PLUGIN_FILES) {
    const src = path.join(PLUGIN_SRC_DIR, rel);
    if (!fs.existsSync(src)) throw new Error(`插件源码缺失：${rel}`);
    fs.copyFileSync(src, path.join(pluginDir, rel));
  }
}

/**
 * 一键安装 / 更新中转插件。
 * 1) 写插件配置；2) 走 AstrBot Dashboard API 上传 zip（自动热加载）；3) 失败则回退直接复制到插件目录。
 * @returns {Promise<{ok:boolean, mode?:'api'|'copied', reloaded?:boolean, note?:string, error?:string, pluginDir?:string, configFile?:string, dashboardUrl?:string, apiError?:string}>}
 */
export async function installBridgePlugin(opts = {}, { fetchImpl = globalThis.fetch, timeoutMs = 30000 } = {}) {
  const found = findAstrBot();
  if (!found.found) {
    return { ok: false, error: '没有找到本机的 AstrBot 配置（~/.astrbot/data/cmd_config.json）。请先安装并启动一次 AstrBot。' };
  }
  const { pluginsDir, configDir, cfg } = found;
  const pluginDir = path.join(pluginsDir, BRIDGE_PLUGIN_NAME);
  const wasInstalled = fs.existsSync(path.join(pluginDir, 'main.py'));

  let existing = {};
  const cfgFile = path.join(configDir, `${BRIDGE_PLUGIN_NAME}_config.json`);
  try { existing = JSON.parse(fs.readFileSync(cfgFile, 'utf8')); } catch { existing = {}; }
  const pluginConfig = buildPluginConfig({ ...opts, existing });
  let configFile;
  try { configFile = writePluginConfigFile(configDir, pluginConfig); }
  catch (e) { return { ok: false, error: `写入插件配置失败：${e?.message || e}` }; }

  const dashPort = Number(cfg?.dashboard?.port) || 6185;
  const dashboardUrl = `http://127.0.0.1:${dashPort}`;
  const secret = String(cfg?.dashboard?.jwt_secret || '');
  const username = String(cfg?.dashboard?.username || 'astrbot');

  // ---- 首选：AstrBot 官方插件上传接口（会立即加载 / 更新插件）
  let apiError = '';
  if (secret) {
    let zip = null;
    try { zip = buildPluginZip(); }
    catch (e) { apiError = e?.message || String(e); }
    if (zip) {
      const token = signDashboardJwt(secret, username);
      const errors = [];
      for (const ep of INSTALL_ENDPOINTS) {
        try {
          const form = new FormData();
          form.append('file', new Blob([zip], { type: 'application/zip' }), `${BRIDGE_PLUGIN_NAME}.zip`);
          form.append('ignore_version_check', 'true');
          const res = await fetchImpl(`${dashboardUrl}${ep}`, {
            method: 'POST',
            headers: { Authorization: `Bearer ${token}` },
            body: form,
            signal: AbortSignal.timeout(timeoutMs),
          });
          const text = await res.text().catch(() => '');
          let json = null;
          try { json = JSON.parse(text); } catch { /* ignore */ }
          if (res.ok && json && (json.status === 'ok' || json.status === undefined)) {
            return {
              ok: true, mode: 'api', endpoint: ep, pluginDir, configFile, dashboardUrl,
              message: json.message && json.message !== 'ok' ? String(json.message) : '安装成功',
              note: '已通过 AstrBot 接口安装并热加载，无需重启',
            };
          }
          errors.push(`${ep}: ${(json && (json.message || json.error)) || `HTTP ${res.status} ${String(text).slice(0, 80)}`}`);
        } catch (e) {
          errors.push(`${ep}: ${e?.name === 'TimeoutError' ? '连接 AstrBot 控制台超时' : (e?.cause?.message || e?.message || String(e))}`);
        }
      }
      apiError = errors.join('；');
    }
  } else {
    apiError = 'AstrBot 配置里没有 dashboard.jwt_secret（AstrBot 可能尚未启动过 WebUI）';
  }

  // ---- 回退：直接复制到插件目录
  try {
    copyPluginFiles(pluginDir);
  } catch (e) {
    return { ok: false, error: `写入插件目录失败：${e?.message || e}（接口安装也失败：${apiError}）`, apiError };
  }
  let reloaded = false;
  let reloadError = '';
  // 只有旧版已安装（AstrBot 认识这个插件名）才按名字热重载；全新复制不能按名字重载，否则 AstrBot 会重载全部插件
  if (secret && wasInstalled) {
    const token = signDashboardJwt(secret, username);
    for (const ep of RELOAD_ENDPOINTS) {
      try {
        const r = await fetchImpl(`${dashboardUrl}${ep.path}`, {
          method: 'POST',
          headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
          body: JSON.stringify(ep.body()),
          signal: AbortSignal.timeout(20000),
        });
        const j = await r.json().catch(() => null);
        if (r.ok && j && j.status === 'ok') { reloaded = true; break; }
        reloadError = `${ep.path}: ${(j && j.message) || `HTTP ${r.status}`}`;
      } catch (e) {
        reloadError = `${ep.path}: ${e?.name === 'TimeoutError' ? '超时' : (e?.message || String(e))}`;
      }
    }
  }
  return {
    ok: true,
    mode: 'copied',
    reloaded,
    pluginDir,
    configFile,
    dashboardUrl,
    apiError,
    reloadError,
    note: reloaded
      ? '已更新插件文件并热重载'
      : (wasInstalled
        ? `插件文件已更新，但热重载未成功（${reloadError || apiError || '未知原因'}），请重启 AstrBot 或在 WebUI 插件页重载`
        : '插件文件与配置已写入 AstrBot 插件目录，重启 AstrBot 后生效（或到 AstrBot WebUI 插件页重载）'),
  };
}

/** 轮询等待（给「安装后等插件心跳上线」用） */
export async function waitFor(predicate, { timeoutMs = 3000, intervalMs = 200 } = {}) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await predicate()) return true;
    await sleep(intervalMs);
  }
  return Boolean(await predicate());
}