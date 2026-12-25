// AstrBot 接入：本软件作为一个 OneBot v11「实现端」（虚拟 QQ 账号），
// 通过 WebSocket 客户端连接 AstrBot 的反向 WebSocket 服务（默认 ws://127.0.0.1:6199/ws）。
// 用户输入 → 上报私聊/群聊消息事件；AstrBot 调用 send_private_msg / send_group_msg → 作为角色回复输出。
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import net from 'node:net';
import { oneBotMessageToText } from './tags.mjs';

/** 本机 AstrBot 的 cmd_config.json 可能所在的位置 */
export function astrBotConfigCandidates() {
  const home = os.homedir();
  const list = [];
  if (process.env.ASTRBOT_HOME) list.push(path.join(process.env.ASTRBOT_HOME, 'data', 'cmd_config.json'));
  list.push(path.join(home, '.astrbot', 'data', 'cmd_config.json'));
  if (process.env.LOCALAPPDATA) list.push(path.join(process.env.LOCALAPPDATA, 'AstrBot', 'data', 'cmd_config.json'));
  list.push(path.join(home, 'AstrBot', 'data', 'cmd_config.json'));
  return list;
}

function pingTcp(host, port, timeoutMs = 800) {
  return new Promise((resolve) => {
    const sock = net.connect({ host, port });
    let done = false;
    const finish = (ok) => { if (done) return; done = true; try { sock.destroy(); } catch {} resolve(ok); };
    sock.setTimeout(timeoutMs, () => finish(false));
    sock.once('connect', () => finish(true));
    sock.once('error', () => finish(false));
  });
}

/**
 * 自动发现本机正在运行的 AstrBot：读取 ~/.astrbot/data/cmd_config.json 里的 aiocqhttp（OneBot v11）适配器配置，
 * 得到反向 WebSocket 地址与 token，并探测端口是否在监听。给「一键接入」用。
 */
export async function discoverLocalAstrBot() {
  for (const file of astrBotConfigCandidates()) {
    if (!file || !fs.existsSync(file)) continue;
    let cfg;
    try { cfg = JSON.parse(fs.readFileSync(file, 'utf8').replace(/^\uFEFF/, '')); } catch { continue; }
    let list = [];
    if (Array.isArray(cfg.platform)) list = cfg.platform;
    else if (cfg.platform && typeof cfg.platform === 'object') list = [cfg.platform];
    // 新版 AstrBot 也可能把平台放在 platform_sources / platform_settings 里，简单兼容一层
    if (!list.length && Array.isArray(cfg.platform_sources)) list = cfg.platform_sources;
    const hit = list.find((x) => x && typeof x === 'object' && /aiocqhttp|onebot/i.test(String(x.type || x.platform_type || '')));
    if (!hit) {
      return { found: false, file, error: '找到 AstrBot 配置文件，但里面没有 aiocqhttp（OneBot v11）适配器。请在 AstrBot 的「消息平台」里新增一个 aiocqhttp 适配器并启用。' };
    }
    let host = String(hit.ws_reverse_host || '127.0.0.1').trim() || '127.0.0.1';
    if (host === '0.0.0.0' || host === '::') host = '127.0.0.1';
    const port = Number(hit.ws_reverse_port) || 6199;
    const token = String(hit.ws_reverse_token || '');
    const reachable = await pingTcp(host, port);
    return {
      found: true, file, adapter: String(hit.id || hit.name || ''), type: String(hit.type || ''),
      enabled: hit.enable !== false, host, port, token,
      wsUrl: `ws://${host}:${port}/ws`, reachable,
    };
  }
  return { found: false, error: '没有在本机找到 AstrBot 配置（~/.astrbot/data/cmd_config.json）。请确认 AstrBot 已安装并至少启动过一次。' };
}

// WebSocket 实现：优先使用 ws 包 —— 真实 AstrBot 的 aiocqhttp 反向 WS 握手需要
// Authorization / X-Client-Role / X-Self-ID 等自定义请求头，浏览器原生 WebSocket 无法设置。
// ws 包不可用时（理论上不会发生，package.json 已声明依赖）再回退到全局 WebSocket。
let WS = null;
let wsPkg = false;
try {
  const mod = await import('ws');
  WS = mod.default ?? mod.WebSocket ?? mod;
  wsPkg = true;
} catch {
  WS = globalThis.WebSocket;
}

export class AstrBotClient extends EventEmitter {
  constructor(getConfig, { log = (...a) => console.log('[astrbot]', ...a) } = {}) {
    super();
    this.getConfig = getConfig;
    this.log = log;
    this.ws = null;
    this.state = 'disconnected'; // disconnected | connecting | connected
    this.detail = '';
    this.manualStop = true;
    this.reconnectTimer = null;
    this.heartbeatTimer = null;
    this.msgSeq = 1000;
    this.started = false;
    this._lastError = '';
    this.reconnectAttempt = 0;      // 连续重连次数（退避用）
    this._lastUserSendAt = 0;      // 上一次把用户消息发给 AstrBot 的时间（计算回复延迟）
    this.lastLatencyMs = null;     // 上次 AstrBot 从收到消息到调用 send_*_msg 的耗时（ms）
  }

  getStatus() {
    return {
      state: this.state, detail: this.detail, url: this.getConfig().astrbot.wsUrl,
      lastLatencyMs: this.lastLatencyMs,
    };
  }

  _setState(state, detail = '') {
    if (this.state === state && this.detail === detail) return;
    this.state = state;
    this.detail = detail;
    this.emit('status', this.getStatus());
  }

  /** 启动（自动重连） */
  start() {
    this.manualStop = false;
    this.reconnectAttempt = 0;
    this._connect();
  }

  stop() {
    this.manualStop = true;
    clearTimeout(this.reconnectTimer);
    clearInterval(this.heartbeatTimer);
    const ws = this.ws;
    this.ws = null;
    if (ws) { try { ws.close(); } catch {} }
    this._setState('disconnected', '已断开');
  }

  restart() {
    this.stop();
    this.start();
  }

  _connect() {
    if (this.manualStop) return;
    clearTimeout(this.reconnectTimer);
    const cfg = this.getConfig().astrbot;
    let url = String(cfg.wsUrl || '').trim();
    if (!/^wss?:\/\//i.test(url)) {
      this._setState('disconnected', 'WebSocket 地址需要以 ws:// 或 wss:// 开头');
      return;
    }
    if (cfg.token) {
      url += (url.includes('?') ? '&' : '?') + 'access_token=' + encodeURIComponent(cfg.token);
    }
    this._setState('connecting', '正在连接 AstrBot…');
    let ws;
    try {
      if (!WS) throw new Error('当前运行时没有可用的 WebSocket（需要 Node 22+ 或 ws 包）');
      // aiocqhttp 反向 WS 握手头：X-Client-Role=Universal 表示同一连接既收事件又调用 API；
      // X-Self-ID 为虚拟 QQ 号；配置了 token 时以 Authorization: Token <token> 认证
      // （同时保留 ?access_token= 查询参数，兼容只认 query 的 mock / 旧服务端）。
      const headers = {
        'X-Client-Role': 'Universal',
        'X-Self-ID': String(cfg.selfId || ''),
        'User-Agent': 'PMXChat/1.0.0',
      };
      if (cfg.token) headers['Authorization'] = 'Token ' + cfg.token;
      // perMessageDeflate: false —— 本机回环连接压缩只会增加延迟；handshakeTimeout 避免连不上时干等
      ws = wsPkg
        ? new WS(url, { headers, perMessageDeflate: false, handshakeTimeout: 6000, maxPayload: 16 * 1024 * 1024 })
        : new WS(url);
    } catch (e) {
      this._setState('disconnected', `无法创建连接：${e?.message || e}`);
      this._scheduleReconnect();
      return;
    }
    this.ws = ws;

    ws.addEventListener('open', () => {
      if (this.ws !== ws) return;
      this.reconnectAttempt = 0;
      // 低延迟：关闭 Nagle 合并小包、开启 TCP keepalive（本机回环消息立刻发出）
      try { ws._socket?.setNoDelay?.(true); ws._socket?.setKeepAlive?.(true, 15000); } catch {}
      this.log(`已连接 ${cfg.wsUrl}（OneBot v11 实现端，self_id=${cfg.selfId}）`);
      this._setState('connected', '已连接 AstrBot');
      this._startHeartbeat();
    });

    ws.addEventListener('message', (ev) => {
      if (this.ws !== ws) return;
      const data = ev.data;
      if (typeof data !== 'string') return; // 忽略二进制帧
      let msg;
      try { msg = JSON.parse(data); } catch { return; }
      this._onOneBotMessage(msg);
    });

    this.ws.addEventListener('error', (ev) => {
      if (this.ws !== ws) return;
      const code = ev?.error?.code || ev?.message || '连接被拒绝';
      this._lastError = String(code);
      this.log(`WebSocket 连接出错（${code}）：请确认 AstrBot 已启动并开启反向 WebSocket 服务器（${cfg.wsUrl}）`);
    });

    ws.addEventListener('close', () => {
      if (this.ws !== ws) return;
      this.ws = null;
      clearInterval(this.heartbeatTimer);
      if (this.manualStop) {
        this._setState('disconnected', '已断开');
        return;
      }
      const why = this._lastError ? `（${this._lastError}）` : '';
      this._lastError = '';
      const delay = this._nextReconnectDelay();
      const wait = delay < 1000 ? `${delay} 毫秒后自动重连…` : `${(delay / 1000).toFixed(1)} 秒后自动重连…`;
      this._setState('disconnected', `连接不上 AstrBot ${cfg.wsUrl}${why}，${wait}`);
      this._scheduleReconnect(delay);
    });
  }

  /** 重连退避：300ms → 600ms → 1.2s → 2.4s → 3s 封顶（首次断线很快接回，不再固定干等 3 秒） */
  _nextReconnectDelay() {
    const delay = Math.min(3000, 300 * 2 ** Math.min(this.reconnectAttempt, 4));
    this.reconnectAttempt += 1;
    return delay;
  }

  _scheduleReconnect(delayMs) {
    if (this.manualStop || this.reconnectTimer) return;
    const delay = Number.isFinite(delayMs) ? delayMs : this._nextReconnectDelay();
    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = null;
      this._connect();
    }, delay);
    if (this.reconnectTimer.unref) this.reconnectTimer.unref();
  }

  _startHeartbeat() {
    clearInterval(this.heartbeatTimer);
    this.heartbeatTimer = setInterval(() => {
      const cfg = this.getConfig().astrbot;
      this._send({
        time: Math.floor(Date.now() / 1000),
        self_id: cfg.selfId,
        post_type: 'meta_event',
        meta_event_type: 'heartbeat',
        status: { online: true, good: true },
        interval: 25000,
      });
    }, 25000);
    if (this.heartbeatTimer.unref) this.heartbeatTimer.unref();
  }

  _send(obj) {
    const ws = this.ws;
    if (!ws || ws.readyState !== 1) return false;
    try { ws.send(JSON.stringify(obj)); return true; } catch { return false; }
  }

  _reply(echo, status, retcode, data, extra = {}) {
    const payload = { status, retcode, data };
    if (extra.message) payload.message = extra.message;
    if (extra.wording) payload.wording = extra.wording;
    if (echo !== undefined) payload.echo = echo;
    this._send(payload);
  }

  _onOneBotMessage(msg) {
    if (!msg || typeof msg !== 'object') return;
    // API 调用
    if (typeof msg.action === 'string') {
      this._handleAction(msg);
      return;
    }
    // 其它事件（忽略）
  }

  _handleAction({ action, params = {}, echo }) {
    const cfg = this.getConfig().astrbot;
    switch (action) {
      case 'send_private_msg':
      case 'send_group_msg':
      case 'send_msg': {
        const messageType = action === 'send_group_msg' ? 'group'
          : action === 'send_private_msg' ? 'private'
            : (params.message_type || 'private');
        const text = oneBotMessageToText(params.message);
        const messageId = this._nextMsgId();
        this._reply(echo, 'ok', 0, { message_id: messageId });
        if (this._lastUserSendAt) {
          const ms = Date.now() - this._lastUserSendAt;
          if (ms >= 0 && ms < 10 * 60 * 1000) this.lastLatencyMs = ms;
        }
        this.emit('message', {
          text,
          messageType,
          userId: Number(params.user_id) || cfg.userId,
          groupId: Number(params.group_id) || 0,
          messageId,
          raw: params,
        });
        break;
      }
      case 'get_login_info':
        this._reply(echo, 'ok', 0, { user_id: cfg.selfId, nickname: cfg.botNickname || '虚拟角色' });
        break;
      case 'get_friend_list':
        this._reply(echo, 'ok', 0, [{
          user_id: cfg.userId,
          nickname: cfg.userNickname || '用户',
          remark: '',
        }]);
        break;
      case 'get_group_list':
        this._reply(echo, 'ok', 0, cfg.groupId ? [{
          group_id: cfg.groupId, group_name: cfg.groupName || '本地群聊', member_count: 2, max_member_count: 500,
        }] : []);
        break;
      case 'get_group_info':
        this._reply(echo, 'ok', 0, {
          group_id: Number(params.group_id) || cfg.groupId || 0,
          group_name: cfg.groupName || '本地群聊', member_count: 2, max_member_count: 500,
        });
        break;
      case 'get_group_member_list':
        this._reply(echo, 'ok', 0, [
          { user_id: cfg.userId, nickname: cfg.userNickname || '用户', card: '', role: 'member', title: '' },
          { user_id: cfg.selfId, nickname: cfg.botNickname || '虚拟角色', card: '', role: 'member', title: '' },
        ]);
        break;
      case 'get_group_member_info':
        this._reply(echo, 'ok', 0, {
          user_id: Number(params.user_id) || cfg.userId,
          nickname: cfg.userNickname || '用户', card: '', role: 'member', title: '',
        });
        break;
      case 'get_stranger_info':
        this._reply(echo, 'ok', 0, {
          user_id: Number(params.user_id) || cfg.userId,
          nickname: cfg.userNickname || '用户', sex: 'unknown', age: 16,
        });
        break;
      case 'can_send_image':
      case 'can_send_record':
        this._reply(echo, 'ok', 0, { yes: false });
        break;
      case 'get_status':
        this._reply(echo, 'ok', 0, { online: true, good: true });
        break;
      case 'get_version_info':
        this._reply(echo, 'ok', 0, { app_name: 'PMXChat', app_version: '1.0.0', protocol_version: 'v11' });
        break;
      case 'delete_msg':
      case 'set_friend_add_request':
      case 'set_group_add_request':
        this._reply(echo, 'ok', 0, null);
        break;
      default:
        this.log(`未实现的 OneBot 动作：${action}`);
        this._reply(echo, 'failed', 1404, null, { message: 'unsupported action', wording: `PMXChat 暂不支持 ${action}` });
    }
  }

  _nextMsgId() {
    this.msgSeq = (this.msgSeq % 2000000000) + 1;
    return this.msgSeq;
  }

  /** 把用户在聊天软件里输入的话上报给 AstrBot（模拟用户发来一条 QQ 消息） */
  sendUserMessage(text) {
    const cfg = this.getConfig().astrbot;
    if (this.state !== 'connected') throw new Error('AstrBot 尚未连接，请先在「设置 → AstrBot」里启用并确认连接成功');
    const userId = Number(cfg.userId) || 10000;
    const selfId = Number(cfg.selfId) || 10001;
    const messageId = this._nextMsgId();
    const base = {
      time: Math.floor(Date.now() / 1000),
      self_id: selfId,
      post_type: 'message',
      message_id: messageId,
      user_id: userId,
      font: 0,
      message_format: 'array',
    };
    let event;
    if (Number(cfg.groupId) > 0) {
      event = {
        ...base,
        message_type: 'group',
        sub_type: 'normal',
        group_id: Number(cfg.groupId),
        anonymous: null,
        message: [
          { type: 'at', data: { qq: String(selfId) } },
          { type: 'text', data: { text: ' ' + text } },
        ],
        raw_message: `[CQ:at,qq=${selfId}] ${text}`,
        sender: { user_id: userId, nickname: cfg.userNickname || '用户', card: '', role: 'member', title: '' },
      };
    } else {
      event = {
        ...base,
        message_type: 'private',
        sub_type: 'friend',
        message: [{ type: 'text', data: { text } }],
        raw_message: text,
        sender: { user_id: userId, nickname: cfg.userNickname || '用户', sex: 'unknown', age: 16 },
      };
    }
    const ok = this._send(event);
    if (!ok) throw new Error('发送失败：AstrBot 连接已断开');
    this._lastUserSendAt = Date.now();
    return { messageId };
  }
}