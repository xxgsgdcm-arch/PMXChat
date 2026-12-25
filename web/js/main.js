// PMXChat 前端主控：SSE 事件流、聊天、设置、语音输入、上传、动作协议
import { AvatarViewer } from './viewer.js';
import { CameraFollower, detectFaceInFrame, gazeFromCentroid } from './camfollow.js';
import { AudioPlayer, SpeechListener } from './audio.js';
import { probeGPU, resolveProfile, gpuShortName, mergeNativeGpuInfo, PERF_TIERS } from './perf.js';

const $ = (sel, root = document) => root.querySelector(sel);
const $$ = (sel, root = document) => Array.from(root.querySelectorAll(sel));

const EMOTION_EMOJI = { neutral: '😐', happy: '😊', sad: '😢', angry: '😠', surprised: '😲', shy: '😳', think: '🤔', wink: '😉' };
const UPLOAD_EXT = new Set(['.pmx', '.pmd', '.vmd', '.vpd', '.png', '.jpg', '.jpeg', '.bmp', '.tga', '.gif', '.webp', '.sph', '.spa', '.txt']);
const UI_CACHE_KEY = 'pmxchat.ui.v1';
// 舞台边缘栏预设主题（与应用色系一致：蓝 → 紫 → 粉）
const DOCK_PRESETS = {
  liquid:   { label: '液态玻璃', accent: '#6ea8ff', text: '#e4ecff', opacity: 0.72, blur: 16, radius: 16, width: 224 },
  midnight: { label: '午夜暗金', accent: '#f6c56b', text: '#f4e9d2', opacity: 0.84, blur: 12, radius: 14, width: 224 },
  neon:     { label: '霓虹脉冲', accent: '#5cf2ff', text: '#e9fdff', opacity: 0.6,  blur: 20, radius: 18, width: 224 },
  sunset:   { label: '落日橘粉', accent: '#ffb36b', text: '#fff0e6', opacity: 0.74, blur: 16, radius: 20, width: 224 },
  mint:     { label: '薄荷青',   accent: '#6ef0c8', text: '#e3fff6', opacity: 0.66, blur: 18, radius: 18, width: 224 },
  paper:    { label: '纸白高对比', accent: '#3d6bff', text: '#18213d', opacity: 0.9,  blur: 10, radius: 12, width: 224 },
};

let splashReady = false; // /api/state 是否已就绪（开启动画据此结束等待）
let splashCtx = null;

const state = {
  config: null,
  secretsSet: {},
  astrbot: { state: 'disconnected', detail: '', url: '' },
  astrbotBridge: null,
  assets: { models: [], motions: [], scenes: [] },
  loadedSceneRel: '',
  builtinMotions: [],
  messages: [],
  activeChatId: null,
  loadedModelRel: '',
  lastMissingModel: '',
  modelInfo: null,
  settingsMode: 'direct',
  listening: false,
  listenMode: '',
  voices: null,
  modelInfoPostedFor: '',
  autoPickTried: false,
  micDevice: localStorage.getItem('pmxchat.micDevice') || '',
  // 摄像头人脸跟随（v9）：设备选择存本地，开关/灵敏度存服务端配置
  camDevice: localStorage.getItem('pmxchat.camDevice') || '',
  camFollow: { running: false, found: false, starting: false, error: '', failKey: '', label: '' },
  ttsFallbackNotified: new Set(),
  // 性能与画质：硬件探测结果 / 当前生效档位 / 最新一帧 FPS 采样
  hw: null,
  profile: null,
  perfSample: null,
  nativeGpu: null,
};

let viewer = null;
let audio = null;
let listener = null;
let es = null;
let camFollower = null;

// ------------------------------------------------------------ 工具
async function api(path, { method = 'GET', body } = {}) {
  const init = { method, headers: {} };
  if (body !== undefined) {
    init.headers['Content-Type'] = 'application/json';
    init.body = JSON.stringify(body);
  }
  const res = await fetch(path, init);
  let data = null;
  try { data = await res.json(); } catch {}
  if (!res.ok || (data && data.ok === false)) {
    throw new Error((data && data.error) || `请求失败（HTTP ${res.status}）`);
  }
  return data;
}

function toast(message, type = 'info', ms = 2800) {
  const wrap = $('#toast-wrap');
  const el = document.createElement('div');
  el.className = 'toast ' + type;
  el.textContent = message;
  wrap.appendChild(el);
  setTimeout(() => { el.classList.add('out'); setTimeout(() => el.remove(), 320); }, ms);
}

function getPath(obj, p) {
  return p.split('.').reduce((o, k) => (o == null ? undefined : o[k]), obj);
}
function setPath(obj, p, value) {
  const keys = p.split('.');
  let o = obj;
  for (let i = 0; i < keys.length - 1; i++) {
    if (o[keys[i]] == null || typeof o[keys[i]] !== 'object') o[keys[i]] = {};
    o = o[keys[i]];
  }
  o[keys[keys.length - 1]] = value;
}
function addOption(parent, value, label) {
  const o = document.createElement('option');
  o.value = value; o.textContent = label;
  parent.appendChild(o);
  return o;
}

// ------------------------------------------------------------ 开启动画（Splash）
function _clampNum(v, min, max, fallback) {
  const n = Number(v);
  if (!Number.isFinite(n)) return fallback;
  return Math.min(max, Math.max(min, n));
}
function _isColor(v) { return typeof v === 'string' && /^#[0-9a-fA-F]{6}$/.test(v.trim()); }

function _splashMinMs() {
  const d = document.documentElement.dataset.splashDuration;
  return d === 'short' ? 1600 : d === 'long' ? 4600 : 3000;
}

/**
 * 播放开启动画。preview=true 用于设置里的「预览」：立即播放、以当前草稿设置渲染。
 * 结束时给 #splash 加 .done 隐藏；点击任意处可跳过；最长 8 秒强制结束。
 */
function playSplash({ preview = false } = {}) {
  const el = $('#splash');
  if (!el) return;
  if (splashCtx) { try { splashCtx.cancel(); } catch {} splashCtx = null; }
  const root = document.documentElement;
  if (!preview && root.dataset.splashOff === '1') { el.classList.add('done'); return; }
  // 重新触发所有 CSS 动画
  el.classList.add('done');
  void el.offsetWidth;
  el.classList.remove('done', 'leaving');
  el.style.display = '';

  const fill = $('#splash-bar-fill');
  const step = $('#splash-step');
  const taglineEl = $('#splash-tagline');
  if (taglineEl) {
    const raw = preview
      ? ($('#settings [data-path="ui.splash.tagline"]')?.value ?? '').trim()
      : (() => { try { return String(JSON.parse(localStorage.getItem(UI_CACHE_KEY) || '{}')?.splash?.tagline || '').trim(); } catch { return ''; } })();
    taglineEl.textContent = raw || '你的专属虚拟角色，即刻登场';
  }
  const dur = _splashMinMs();
  const steps = ['正在唤醒角色…', '正在连接舞台…', '正在准备语音与模型…', '即将就绪 ✦'];
  const t0 = performance.now();
  const ctx = { el, preview, leaving: false, done: false, tickTimer: 0, maxTimer: 0, endTimer: 0 };
  ctx.cancel = () => { clearInterval(ctx.tickTimer); clearTimeout(ctx.maxTimer); clearTimeout(ctx.endTimer); };

  const finish = () => {
    if (ctx.leaving || ctx.done) return;
    ctx.leaving = true;
    clearInterval(ctx.tickTimer);
    clearTimeout(ctx.maxTimer);
    if (fill) fill.style.width = '100%';
    if (step) step.textContent = '准备就绪 ✦';
    el.classList.add('leaving');
    ctx.endTimer = setTimeout(() => {
      ctx.done = true;
      el.classList.add('done');
      el.classList.remove('leaving');
      if (splashCtx === ctx) splashCtx = null;
      // 开启动画播放期间的慢帧不计入性能统计：结束后按当前档位重新开始采样（自适应分辨率从 1.0 起步）
      if (viewer && state.profile) { try { viewer.setPerformance(state.profile, { resetScale: true }); } catch {} }
    }, 680);
  };
  ctx.finish = finish;
  if (fill) fill.style.width = '0%';
  if (step) step.textContent = steps[0];

  const isReady = () => preview || splashReady;
  ctx.tickTimer = setInterval(() => {
    const t = performance.now() - t0;
    const frac = Math.min(1, t / dur);
    let p = Math.min(0.9, frac * 0.86 + (isReady() ? 0.08 : 0));
    if (isReady() && frac < 1) p = Math.max(p, Math.min(0.92, 0.55 + frac * 0.37));
    if (fill) fill.style.width = (p * 100).toFixed(1) + '%';
    const idx = Math.min(steps.length - 1, Math.floor(frac * (steps.length - 1)));
    if (step && step.textContent !== steps[idx]) step.textContent = steps[idx];
    if (t >= dur && isReady()) finish();
  }, 60);
  // 安全上限：最多 8 秒一定结束，避免后端/模型卡住时永远停在启动画面
  ctx.maxTimer = setTimeout(() => {
    if (!preview && !isReady()) { if (step) step.textContent = '服务响应较慢，先行进入…'; }
    finish();
  }, 8000);
  // 点击跳过
  el.onclick = () => finish();
  splashCtx = ctx;
}
function splashMarkReady() {
  // 只标记就绪；由 playSplash 的计时器在达到最小时长后收尾（避免一闪而过看不到动画）
  splashReady = true;
}

// ------------------------------------------------------------ 外观运行时（开启动画 / 液态玻璃 / 边缘栏）
/** 把 ui 配置套用到页面：html[data-*]、CSS 变量、#stage-dock[data-*]；cache=true 时写入 localStorage 供下次首帧使用 */
function applyUiRuntime(ui = {}, { cache = true } = {}) {
  const root = document.documentElement;
  const sp = (ui && ui.splash) || {};
  const gl = (ui && ui.glass) || {};
  const dk = (ui && ui.dock) || {};
  const style = ['aurora', 'glass', 'neon', 'minimal'].includes(sp.style) ? sp.style : 'aurora';
  const duration = ['short', 'normal', 'long'].includes(sp.duration) ? sp.duration : 'normal';
  const splashEnabled = sp.enabled !== false;
  const tagline = String(sp.tagline ?? '').trim() || '你的专属虚拟角色，即刻登场';
  root.dataset.splashStyle = style;
  root.dataset.splashDuration = duration;
  if (splashEnabled) delete root.dataset.splashOff; else root.dataset.splashOff = '1';
  const photoBlur = Math.round(_clampNum(sp.photoBlur, 0, 40, 14));
  root.style.setProperty('--splash-photo-blur', photoBlur + 'px');
  const tl = $('#splash-tagline');
  if (tl) tl.textContent = tagline;

  const glassOn = gl.enabled !== false;
  root.dataset.glass = glassOn ? 'on' : 'off';
  const blur = _clampNum(gl.blur, 0, 48, 22);
  const alpha = _clampNum(gl.alpha, 0, 0.4, 0.14);
  root.style.setProperty('--glass-blur', blur + 'px');
  root.style.setProperty('--glass-alpha', String(alpha));

  const dock = $('#stage-dock');
  if (dock) {
    const preset = DOCK_PRESETS[dk.preset] ? dk.preset : 'liquid';
    dock.dataset.preset = preset;
    dock.dataset.side = dk.side === 'left' ? 'left' : 'right';
    dock.classList.toggle('compact', Boolean(dk.compact));
    dock.style.setProperty('--dock-width', Math.round(_clampNum(dk.width, 180, 360, 224)) + 'px');
    dock.style.setProperty('--dock-radius', Math.round(_clampNum(dk.radius, 0, 32, 16)) + 'px');
    dock.style.setProperty('--dock-opacity', String(_clampNum(dk.opacity, 0.15, 1, 0.72)));
    dock.style.setProperty('--dock-blur', Math.round(_clampNum(dk.blur, 0, 40, 16)) + 'px');
    dock.style.setProperty('--dock-accent', _isColor(dk.accent) ? dk.accent : '#6ea8ff');
    dock.style.setProperty('--dock-fg', _isColor(dk.text) ? dk.text : '#e4ecff');
  }
  // 标记预设按钮选中态
  $$('#dock-presets .preset-chip').forEach((b) => b.classList.toggle('active', b.dataset.dockPreset === (DOCK_PRESETS[dk.preset] ? dk.preset : 'liquid')));

  if (cache) {
    try {
      localStorage.setItem(UI_CACHE_KEY, JSON.stringify({
        splash: { enabled: splashEnabled, style, duration, tagline: String(sp.tagline ?? '').trim(), photoBlur },
        glass: { enabled: glassOn, blur, alpha },
      }));
    } catch {}
  }
}

// ------------------------------------------------------------ 场景（.blend 拆包导入）
function syncSceneControls(visible = true, scale = 1) {
  const sc = Number.isFinite(Number(scale)) ? Number(scale) : 1;
  const range = $('#scene-scale');
  if (range) range.value = String(Math.min(3, Math.max(0.2, sc)));
  const val = $('#scene-scale-val');
  if (val) val.textContent = sc.toFixed(2) + '×';
  const cb = $('#scene-visible');
  if (cb) cb.checked = visible !== false;
}

function renderDockScene() {
  const scenes = state.assets.scenes || [];
  const curRel = state.config?.ui?.scene?.rel || '';
  const info = viewer?.getSceneInfo ? viewer.getSceneInfo() : null;
  const infoEl = $('#scene-info');
  if (infoEl) {
    if (info?.loading) {
      infoEl.textContent = `正在载入场景「${info.name || ''}」…`;
      infoEl.classList.remove('hidden');
    } else if (info?.hasScene) {
      infoEl.textContent = `当前场景：${info.name || curRel} · ${info.meshes} 个网格 / ${info.triangles} 个三角面`;
      infoEl.classList.remove('hidden');
    } else if (info?.error) {
      infoEl.textContent = `场景加载失败：${info.error}`;
      infoEl.classList.remove('hidden');
    } else {
      infoEl.textContent = '还没有场景。点下面导入 .blend 文件，直接拆出网格场景（无需安装 Blender）。';
      infoEl.classList.remove('hidden');
    }
  }
  const list = $('#scene-list');
  if (!list) return;
  list.innerHTML = '';
  if (!scenes.length) return;
  for (const s of scenes) {
    const row = document.createElement('div');
    row.className = 'dock-motion scene-row' + (s.rel === curRel ? ' is-current' : '');
    row.dataset.sceneRel = s.rel;
    row.title = `${s.rel}（${(s.size / 1024 / 1024).toFixed(2)} MB）`;
    const nm = document.createElement('span');
    nm.className = 'dock-motion-name';
    nm.textContent = s.name;
    const btns = document.createElement('div');
    btns.className = 'dock-motion-btns';
    const play = document.createElement('button');
    play.type = 'button'; play.className = 'mini-btn scene-play'; play.textContent = s.rel === curRel ? '●' : '▶';
    play.title = s.rel === curRel ? '当前正在使用' : '切换到这个场景';
    const del = document.createElement('button');
    del.type = 'button'; del.className = 'mini-btn dock-del scene-del'; del.textContent = '✕';
    del.title = '删除这个场景文件';
    btns.append(play, del);
    row.append(nm, btns);
    list.appendChild(row);
  }
}

async function saveSceneConfig(patch) {
  try {
    const res = await api('/api/config', { method: 'POST', body: { ui: { scene: patch } } });
    state.config = res.config;
    state.secretsSet = res.secretsSet || {};
    return true;
  } catch (e) { toast('保存场景设置失败：' + e.message, 'error'); return false; }
}

function applySceneConfig() {
  if (!state.config || !viewer) return;
  const sc = state.config.ui?.scene || {};
  const rel = sc.rel || '';
  const visible = sc.visible !== false;
  const scale = _clampNum(sc.scale, 0.05, 10, 1);
  syncSceneControls(visible, scale);
  if (rel !== state.loadedSceneRel) {
    state.loadedSceneRel = rel;
    if (!rel) {
      viewer.clearScene();
      renderDockScene();
      return;
    }
    const entry = (state.assets.scenes || []).find((s) => s.rel === rel);
    const url = entry?.url || ('/assets/' + rel);
    viewer.setSceneOptions({ visible, scale });
    renderDockScene();
    viewer.loadScene(url, { name: entry?.name || rel }).then(() => {
      if (state.loadedSceneRel !== rel) return;
      viewer.setSceneOptions({ visible: state.config?.ui?.scene?.visible !== false, scale: _clampNum(state.config?.ui?.scene?.scale, 0.05, 10, 1) });
      renderDockScene();
    });
  } else {
    viewer.setSceneOptions({ visible, scale });
    renderDockScene();
  }
}

async function uploadBlend(file) {
  if (!file) return;
  const name = file.name || 'scene.blend';
  if (!/\.blend$/i.test(name)) { toast('请选择 .blend 文件', 'warn'); return; }
  toast(`正在拆包 ${name} …（${(file.size / 1048576).toFixed(1)} MB，大文件需要几秒）`, 'info', 4000);
  const t0 = performance.now();
  try {
    const res = await fetch(`/api/blend/import?name=${encodeURIComponent(name)}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/octet-stream' },
      body: file,
    });
    let j = null;
    try { j = await res.json(); } catch {}
    if (!res.ok || !j || j.ok === false) throw new Error((j && j.error) || `HTTP ${res.status}`);
    const meta = j.meta || {};
    const st = meta.stats || {};
    await refreshAssets();
    await saveSceneConfig({ rel: j.scene.rel, visible: true });
    state.loadedSceneRel = '';
    applySceneConfig();
    const secs = ((performance.now() - t0) / 1000).toFixed(1);
    toast(`拆包成功（.blend v${meta.blendVersion || '?'}）：${st.objects || 0} 个对象 / ${st.verts || 0} 顶点 / ${st.faces || 0} 面 / ${st.materials || 0} 材质，已作为舞台场景载入（${secs}s）`, 'ok', 4600);
    if ($('#settings') && !$('#settings').classList.contains('hidden')) fillSettings();
  } catch (e) {
    toast('拆包 .blend 失败：' + e.message, 'error', 6000);
  }
}

// ------------------------------------------------------------ 启动
function boot() {
  initViewer();
  initAudio();
  bindUI();
  connectEvents();
  playSplash();

  window.addEventListener('pointerdown', () => audio.unlock(), { once: true });
  window.addEventListener('keydown', () => audio.unlock(), { once: true });

  api('/api/state')
    .then((st) => { applyState(st); splashMarkReady(); })
    .catch((e) => { toast('无法连接本地服务：' + e.message, 'error', 6000); splashMarkReady(); });
  refreshVoices();

  window.PMXChat = {
    viewer, audio, state, api, sendMessage, executeAvatarAction, loadModelRel, applyUiRuntime, playSplash, uploadBlend, applySceneConfig,
    perf: {
      probeGPU, resolveProfile,
      get: () => ({ hw: state.hw, profile: state.profile, sample: state.perfSample, viewer: viewer?.getPerfInfo?.() || null }),
      refresh: () => refreshNativeGpu(),
    },
    cam: {
      follower: camFollower,
      state: () => ({ ...state.camFollow, device: state.camDevice, enabled: camEnabledFromConfig() }),
      start: (id) => startCamera(id ?? state.camDevice ?? ''),
      stop: () => stopCamera(),
      devices: () => refreshCamDevices(),
      sync: (opts) => syncCameraFollow(opts),
      detectFaceInFrame,
      gazeFromCentroid,
    },
  };
}

function initViewer() {
  // 先同步探测 GPU 再创建渲染器：老设备直接关抗锯齿，NVIDIA / 高画质档开抗锯齿
  state.hw = probeGPU();
  state.profile = resolveProfile({}, state.hw);
  viewer = new AvatarViewer($('#stage'), {
    onProgress: ({ phase, loaded, total }) => {
      if (phase === 'start') showLoading(true, 0);
      else showLoading(true, total ? Math.round((loaded / total) * 100) : 0);
    },
    onModelLoaded: (info) => {
      showLoading(false);
      showEmptyHint(false);
      state.modelInfo = info;
      state.modelInfoPostedFor = state.config?.character?.model || '';
      applySavedMaterials();
      renderMaterialList();
      postModelInfo(info);
      // 模型高度变化后让导入的场景重新按角色缩放
      const sc = state.config?.ui?.scene || {};
      if (viewer.scenePivot) viewer.setSceneOptions({ visible: sc.visible !== false, scale: _clampNum(sc.scale, 0.05, 10, 1) });
    },
    onMotionStart: ({ name }) => highlightMotionChip(name),
    onMotionEnd: () => highlightMotionChip(''),
    onHeadPat: (ev) => onHeadPat(ev),
    onTextSpeechEnd: () => {
      // 无音频的「字对口型」（TTS 关闭）播完：收起字幕与说话高亮
      if (audio?.busy) return;
      hideSubtitle();
      markSpeakingMessage(null);
    },
    onNotice: (n) => toast(n.message, n.level === 'warn' ? 'warn' : 'info', 3200),
    onPerfSample: (sample) => onPerfSample(sample),
  }, { initialPerf: state.profile });
  // 立即应用一次（设置 CSS data-perf 等），随后异步向桌面主进程补全真实 GPU 信息
  viewer.setPerformance(state.profile);
  updatePerfPanel();
  refreshNativeGpu();

  // 摄像头人脸跟随：检测到人 → 注视覆盖（头 + 眼球都看向你）；丢失 → 交还鼠标跟随
  camFollower = new CameraFollower({
    onGaze: (g) => {
      if (!viewer) return;
      if (g && g.found) viewer.setGazeOverride(g.x, g.y);
      else viewer.clearGazeOverride();
    },
    onState: (s) => {
      const f = state.camFollow;
      f.running = Boolean(s.running);
      f.found = Boolean(s.found);
      if (s.label) f.label = s.label;
      if (s.running) f.error = '';
      updateCamUi();
    },
  });
  updateCamUi();
}

// ------------------------------------------------------------ 性能与画质（NVIDIA 独显 / 新老设备自适应）
/** 根据配置 + 硬件探测结果解析档位并应用到 3D 舞台与界面 */
function applyPerfConfig(perfCfg = {}) {
  if (!viewer || !state.hw) return;
  const cfg = { ...(perfCfg || {}) };
  const prev = state.profile;
  const next = resolveProfile(cfg, state.hw);
  // 档位变化时丢掉旧档位的 FPS 采样，HUD 先显示"采样中…"，避免拿旧档位数据展示
  if (!prev || prev.tier !== next.tier || prev.fps !== next.fps || prev.dprCap !== next.dprCap) {
    state.perfSample = null;
    const live = $('#perf-live');
    if (live) live.textContent = '等待帧率采样…（约 1.2 秒刷新一次）';
  }
  state.profile = next;
  viewer.setPerformance(state.profile);
  try { document.documentElement.dataset.perf = state.profile.tier; } catch {}
  applyPerfHud();
  updatePerfPanel();
}

function applyPerfHud() {
  const hud = $('#perf-hud');
  if (!hud) return;
  const show = Boolean(state.profile?.showHud);
  hud.classList.toggle('hidden', !show);
  if (!show) return;
  const s = state.perfSample;
  if (!s) { hud.textContent = `${state.profile.label} · 采样中…`; return; }
  const target = s.targetFps || state.profile.fps;
  const tone = s.fps >= target * 0.9 ? '' : s.fps >= target * 0.7 ? 'warn' : 'bad';
  hud.innerHTML = `<b class="${tone}">${Math.round(s.fps)} FPS</b><span class="hud-sep">·</span><span class="hud-tier">${state.profile.label}</span><span class="hud-sep">·</span><span>${s.dpr.toFixed(2)}× / 自适应 ${Math.round(s.scale * 100)}%</span>`;
}

function onPerfSample(sample) {
  state.perfSample = sample;
  applyPerfHud();
  const live = $('#perf-live');
  if (live) {
    const hzNote = sample.displayHz ? ` · 屏幕实测 ${sample.displayHz}Hz` : '';
    live.textContent = `实时：${Math.round(sample.fps)} FPS（档位上限 ${sample.tierFps} FPS${hzNote}）· 渲染像素比 ${sample.dpr.toFixed(2)}×（自适应 ${Math.round(sample.scale * 100)}%）· 档位 ${sample.tier}`;
  }
}

/** 刷新设置 →「性能」页的设备卡片、档位说明与实时数据 */
function updatePerfPanel() {
  const hw = state.hw;
  const p = state.profile;
  if (!hw || !p) return;
  const badge = $('#perf-gpu-badge');
  const nameEl = $('#perf-gpu-name');
  const meta = $('#perf-gpu-meta');
  const hint = $('#perf-mode-hint');
  const tierOfAuto = PERF_TIERS[p.autoTier] || PERF_TIERS.balanced;
  if (badge) {
    badge.className = `gpu-badge tier-${p.tier}`;
    badge.textContent = p.mismatch ? 'NVIDIA 档（无 NVIDIA 显卡）' : p.label;
  }
  if (nameEl) nameEl.textContent = gpuShortName({ renderer: hw.native?.glRenderer || hw.renderer, isSoftware: hw.isSoftware });
  if (meta) {
    const lines = [];
    const raw = String(hw.renderer || '').trim();
    lines.push(`WebGL：${hw.webgl2 ? 'WebGL2' : hw.webgl ? 'WebGL1' : '不可用'}${raw ? ' · ' + raw.slice(0, 90) : ''}`);
    lines.push(`当前档位：<b>${p.label}</b>（${p.fps} FPS${p.fpsAuto ? '' : ' · 手动'} · 像素比上限 ${p.dprCap}×${p.dprAuto ? '' : ' · 手动'} · 各向异性 ${p.anisotropy}× · 粒子 ${p.particles} 颗 · 抗锯齿${p.antialias ? '开' : '关'} · 自适应${p.adaptive ? '开' : '关'}）`);
    if (hw.native) {
      const devText = (hw.native.devices || []).map((d) => `${d.vendor || ('0x' + Number(d.vendorId || 0).toString(16))}${d.active ? '（使用中）' : ''}`).join('、') || '未报告';
      lines.push(`桌面 GPU：${devText} · 高性能独显开关 ${hw.native.forceHighPerfGpu ? '已开启（--force_high_performance_gpu）' : '未开启'}`);
      if (hw.hasNvidiaDevice && !hw.activeIsNvidia) {
        lines.push(`⚠ 检测到机器装有 NVIDIA 独显，但当前画面由 ${hw.activeVendor || '其它显卡'} 渲染。勾选下方「强制使用高性能独显」并重启应用，即可切到 NVIDIA 独显跑 NVIDIA 档。`);
      }
    } else if (location.protocol.startsWith('http') && !window.pmxDesktop) {
      lines.push('浏览器 / 开发模式：仅使用 WebGL 探测结果（桌面版还会读取主进程 GPU 列表）。');
    }
    if (state.astrbot?.lastLatencyMs != null) {
      lines.push(`AstrBot 上次回复耗时：<b>${state.astrbot.lastLatencyMs} ms</b>（从发出消息到 AstrBot 调用发送接口；语音合成耗时另算）`);
    }
    meta.innerHTML = lines.join('<br>');
  }
  if (hint) {
    let h = `自动识别结果：${tierOfAuto.label}。`;
    if (p.mode === 'auto' && p.tier === 'nvidia') h = '已识别 NVIDIA 独立显卡，自动启用 NVIDIA 专属优化：原生分辨率、抗锯齿、16× 各向异性过滤、完整粒子与着色器预编译。';
    else if (p.mode === 'auto' && p.tier === 'eco') h = '识别为老设备 / 软件渲染环境，自动切换省电档：关闭抗锯齿、≤1× 分辨率、30fps、精简界面毛玻璃。';
    else if (p.mismatch) h = '当前选择的是 NVIDIA 档，但没有检测到激活的 NVIDIA 显卡：设置仍然生效，实际效果取决于当前显卡。';
    else if (p.mode !== 'auto') h = `已手动指定「${p.label}」档（自动识别结果为 ${tierOfAuto.label}）。`;
    hint.textContent = h;
  }
}

/** 向 Electron 主进程查询真实 GPU 列表（浏览器模式下静默跳过） */
async function refreshNativeGpu() {
  if (!window.pmxDesktop?.gpuInfo) { updatePerfPanel(); return null; }
  try {
    const native = await window.pmxDesktop.gpuInfo();
    state.nativeGpu = native;
    state.hw = mergeNativeGpuInfo(state.hw || probeGPU(), native);
    applyPerfConfig(state.config?.performance || {});
    return native;
  } catch { updatePerfPanel(); return null; }
}

function initAudio() {
  audio = new AudioPlayer({
    onLevel: (lv) => viewer.setVolume(lv),
    onProgress: (pos, dur) => viewer.setTextLipProgress(pos, dur),
    onSentenceStart: (item, meta) => {
      showSubtitle(item.text);
      markSpeakingMessage(item.id);
      viewer.setTextLipSync(item.text, meta?.duration || 0);
      viewer.setSpeaking(true);
    },
    onQueueEmpty: () => {
      hideSubtitle();
      markSpeakingMessage(null);
      viewer.setSpeaking(false);
      viewer.setVolume(0);
    },
    onError: (e) => toast('语音播放失败：' + e.message, 'warn', 3600),
  });

  listener = new SpeechListener({
    onState: (active) => {
      state.listening = active;
      $('#btn-mic').classList.toggle('listening', active);
      const hint = $('#mic-hint');
      hint.classList.toggle('hidden', !active);
      if (active) {
        hint.textContent = state.listenMode === 'whisper' ? '正在录音… 再点一次结束并识别' : '正在听… 再点一次麦克风结束';
        refreshMicDevices();
      } else if (!state.finishingListen) state.listenMode = '';
      updateMicChip();
    },
    onPartial: (text) => { const input = $('#input'); input.value = text; autoGrow(input); },
    onFinal: (text) => {
      const input = $('#input'); input.value = text; autoGrow(input);
      sendMessage(text);
    },
    onError: (e) => toast(e.message, 'error', 4500),
  });
}

// ------------------------------------------------------------ 状态应用
function applyState(st, { keepForm = true } = {}) {
  if (st.config) {
    state.config = st.config;
    state.secretsSet = st.secretsSet || {};
    state.settingsMode = st.config.mode || 'direct';
  }
  if (st.astrbot) state.astrbot = st.astrbot;
  if (st.bridge) { state.astrbotBridge = st.bridge; updateBridgeUi(); }
  if (st.assets) state.assets = st.assets;
  if (st.builtinMotions) state.builtinMotions = st.builtinMotions;
  if (st.modelInfo) state.modelInfo = st.modelInfo;
  applyConfigToRuntime();
  if ($('#settings').classList.contains('hidden') || !keepForm) fillSettings();
  maybeAutoPickModel();
}

function maybeAutoPickModel() {
  if (!state.config) return;
  if (state.config.character.model) return;
  if (state.autoPickTried) return;
  if (!state.assets.models.length) return;
  state.autoPickTried = true;
  const pick = state.assets.models[0];
  toast(`自动载入模型：${pick.name}`, 'info');
  selectModel(pick.rel);
}

function applyConfigToRuntime() {
  const c = state.config;
  if (!c) return;
  viewer.setOptions({
    scale: c.character.scale,
    autoBlink: c.character.autoBlink,
    headFollow: c.character.headFollow,
    eyeFollow: c.character.eyeFollow !== false,
    textLipSync: c.character.textLipSync !== false,
    headPat: c.character.headPat !== false,
    autoRotate: c.character.autoRotate,
    lipSensitivity: c.character.lipSensitivity,
    naturalIdle: c.character.naturalIdle !== false,
  });
  viewer.setEmotionMap(c.character.emotions || {});
  viewer.setIdleMotion(c.character.idleMotion || '');
  viewer.setMotions(motionsList());
  updateChips();
  updateChatHeader();
  updateAstrStatus();
  populateAssetSelects();
  populateActionBar();
  renderDockMotions();
  applyUiRuntime(c.ui || {}, { cache: true });
  applyPerfConfig(c.performance || {});
  applySceneConfig();
  syncCameraFollow();

  const want = c.character.model || '';
  if (want !== state.loadedModelRel) {
    if (want) loadModelRel(want);
    else {
      viewer.unload();
      state.loadedModelRel = '';
      state.modelInfo = null;
      showEmptyHint(true);
    }
  }
}

function motionsList() {
  return (state.assets.motions || []).map((m) => ({ name: m.name, url: m.url, rel: m.rel }));
}

function populateAssetSelects() {
  if (!state.config) return;
  const c = state.config;
  const sel = $('#sel-model');
  sel.innerHTML = '';
  addOption(sel, '', '（不载入模型）');
  for (const m of state.assets.models) addOption(sel, m.rel, `${m.name} · ${m.rel.replace(/^models\//, '')}`);
  if (c.character.model && ![...sel.options].some((o) => o.value === c.character.model)) {
    addOption(sel, c.character.model, `${c.character.model}（未找到）`);
  }
  sel.value = c.character.model || '';

  const idle = $('#sel-idle-motion');
  idle.innerHTML = '';
  addOption(idle, '', '内置自然待机（呼吸 / 微动 / 手臂自然下垂，不播放 VMD）');
  for (const m of state.assets.motions) addOption(idle, m.name, `${m.name}（循环播放 VMD）`);
  if (c.character.idleMotion && ![...idle.options].some((o) => o.value === c.character.idleMotion)) {
    addOption(idle, c.character.idleMotion, c.character.idleMotion);
  }
  idle.value = c.character.idleMotion || '';

  // 场景下拉（拆包导入的 .blend 场景）
  const ssel = $('#sel-scene');
  if (ssel) {
    const curScene = c.ui?.scene?.rel || '';
    ssel.innerHTML = '';
    addOption(ssel, '', '（不加载场景）');
    for (const s of (state.assets.scenes || [])) addOption(ssel, s.rel, `${s.name} · ${(s.size / 1024 / 1024).toFixed(2)} MB`);
    if (curScene && ![...ssel.options].some((o) => o.value === curScene)) addOption(ssel, curScene, `${curScene}（未找到）`);
    ssel.value = curScene;
  }
  renderDockScene();
}

const BUILTIN_FALLBACK = [
  { name: 'wave', label: '挥手' }, { name: 'nod', label: '点头' }, { name: 'shake', label: '摇头' },
  { name: 'bow', label: '鞠躬' }, { name: 'clap', label: '鼓掌' }, { name: 'jump', label: '蹦一下' },
  { name: 'dance', label: '摇摆舞' }, { name: 'stretch', label: '伸懒腰' }, { name: 'shy', label: '害羞' },
];

function populateActionBar() {
  const bar = $('#action-bar');
  bar.innerHTML = '';
  const builtins = (state.builtinMotions && state.builtinMotions.length) ? state.builtinMotions : BUILTIN_FALLBACK;
  for (const m of builtins) {
    const b = document.createElement('button');
    b.className = 'action-chip';
    b.dataset.motion = m.name;
    b.textContent = '▶ ' + (m.label || m.name);
    b.title = `内置动作：${m.label || m.name}（${m.name}），任意模型可用`;
    b.addEventListener('click', () => { audio.unlock(); executeAvatarAction('action', m.name); });
    bar.appendChild(b);
  }
  const sep = document.createElement('span'); sep.className = 'action-sep'; bar.appendChild(sep);
  const custom = Object.keys(state.config?.character?.emotions || {}).filter((k) => k !== 'neutral');
  const known = Object.keys(EMOTION_EMOJI).filter((k) => k !== 'neutral');
  const list = ['neutral', ...known, ...custom.filter((k) => !known.includes(k))];
  for (const e of list) {
    const b = document.createElement('button');
    b.className = 'action-chip emo';
    b.dataset.emotion = e;
    b.textContent = EMOTION_EMOJI[e] || e;
    b.title = `表情：${e}${custom.includes(e) ? '' : '（模型通常没有此 morph）'}`;
    b.addEventListener('click', () => executeAvatarAction('emotion', e));
    bar.appendChild(b);
  }
}

function highlightMotionChip(name) {
  $$('#action-bar .action-chip[data-motion], #custom-motions .dock-motion[data-motion]').forEach((b) => {
    b.classList.toggle('playing', Boolean(name) && b.dataset.motion === name);
  });
}

// ------------------------------------------------------------ 动作库（自定义 VMD，独立侧栏）
function builtinLabel(name) {
  const list = (state.builtinMotions && state.builtinMotions.length) ? state.builtinMotions : BUILTIN_FALLBACK;
  const hit = list.find((m) => m.name === name);
  return hit ? (hit.label || name) : name;
}

function renderDockMotions() {
  const wrap = $('#custom-motions');
  if (!wrap) return;
  const motions = state.assets.motions || [];
  wrap.innerHTML = '';
  if (!motions.length) {
    const empty = document.createElement('span');
    empty.className = 'dock-empty';
    empty.textContent = '还没有自定义动作，点下面上传 .vmd';
    wrap.appendChild(empty);
    return;
  }
  const idleName = state.config?.character?.idleMotion || '';
  for (const m of motions) {
    const row = document.createElement('div');
    row.className = 'dock-motion' + (idleName === m.name ? ' is-idle' : '');
    row.dataset.motion = m.name;
    row.title = `${m.rel}（${(m.size / 1024).toFixed(0)} KB）`;
    const nm = document.createElement('span');
    nm.className = 'dock-motion-name';
    nm.textContent = m.name;
    const btns = document.createElement('div');
    btns.className = 'dock-motion-btns';
    const mk = (cls, text, title) => {
      const b = document.createElement('button');
      b.type = 'button'; b.className = 'mini-btn ' + cls; b.textContent = text; b.title = title;
      return b;
    };
    btns.append(mk('dock-play', '▶', '播放这个 VMD 动作'), mk('dock-idle', '↻', idleName === m.name ? '取消待机循环' : '设为待机循环播放'));
    if (idleName === m.name) row.classList.add('is-idle');
    const del = mk('dock-del', '🗑', '从动作库删除这个 VMD 文件');
    btns.append(del);
    row.append(nm, btns);
    wrap.appendChild(row);
  }
}

async function setMotionIdle(name) {
  try {
    const cur = state.config?.character?.idleMotion || '';
    const next = cur === name ? '' : name;
    const res = await api('/api/config', { method: 'POST', body: { character: { idleMotion: next } } });
    state.config = res.config;
    state.secretsSet = res.secretsSet || {};
    viewer.setIdleMotion(next);
    renderDockMotions();
    if (!$('#settings').classList.contains('hidden')) fillSettings();
    toast(next ? `待机循环已设为：${next}` : '已恢复内置自然待机', 'ok');
  } catch (e) { toast(e.message, 'error'); }
}

async function deleteMotion(motion) {
  if (!motion) return;
  if (!confirm(`从动作库删除「${motion.name}」？（只会删掉 assets/motions 里的这个 .vmd 文件）`)) return;
  try {
    await api('/api/assets/delete', { method: 'POST', body: { dir: 'motions', rel: motion.rel } });
    if (state.config?.character?.idleMotion === motion.name) {
      const res = await api('/api/config', { method: 'POST', body: { character: { idleMotion: '' } } });
      state.config = res.config; state.secretsSet = res.secretsSet || {};
      viewer.setIdleMotion('');
    }
    await refreshAssets();
    toast(`已删除动作：${motion.name}`, 'ok');
  } catch (e) { toast(e.message, 'error'); }
}

// ------------------------------------------------------------ 材质显隐（按模型记住）
function matStorageKey(rel) { return 'pmxchat.materials.v1:' + (rel || 'default'); }
function loadMatMap(rel) {
  try { return JSON.parse(localStorage.getItem(matStorageKey(rel)) || '{}') || {}; } catch { return {}; }
}
function saveMatMap(rel, map) {
  try { localStorage.setItem(matStorageKey(rel), JSON.stringify(map)); } catch {}
}
function applySavedMaterials() {
  const map = loadMatMap(state.loadedModelRel);
  if (Object.keys(map).length) viewer.setMaterialsVisibility(map);
}
function renderMaterialList() {
  const wrap = $('#material-list');
  if (!wrap) return;
  wrap.innerHTML = '';
  const mats = viewer.getMaterials ? viewer.getMaterials() : [];
  if (!mats.length) {
    const empty = document.createElement('span');
    empty.className = 'dock-empty';
    empty.textContent = '载入模型后可开关材质';
    wrap.appendChild(empty);
    return;
  }
  for (const m of mats) {
    const lab = document.createElement('label');
    lab.className = 'mat-item';
    const cb = document.createElement('input');
    cb.type = 'checkbox';
    cb.checked = m.visible !== false;
    cb.dataset.matIndex = String(m.index);
    const span = document.createElement('span');
    span.className = 'mat-name';
    span.textContent = m.name;
    span.title = m.name;
    lab.append(cb, span);
    wrap.appendChild(lab);
  }
}
function setAllMaterials(visible) {
  const mats = viewer.getMaterials ? viewer.getMaterials() : [];
  const map = loadMatMap(state.loadedModelRel);
  for (const m of mats) { viewer.setMaterialVisible(m.index, visible); map[m.name] = Boolean(visible); }
  saveMatMap(state.loadedModelRel, map);
  renderMaterialList();
}
function pulseEmotionChip(name) {
  const chip = $(`#action-bar .action-chip[data-emotion="${CSS.escape(String(name || '').toLowerCase())}"]`);
  if (!chip) return;
  chip.classList.add('playing');
  setTimeout(() => chip.classList.remove('playing'), 900);
}

function updateChips() {
  const c = state.config;
  if (!c) return;
  $('#chip-mode').textContent = c.mode === 'astrbot' ? '经由 AstrBot' : `直连 · ${c.llm.model || 'LLM'}`;
  const chip = $('#chip-astrbot');
  chip.classList.remove('ok', 'warn', 'err');
  const label = chip.querySelector('span');
  const a = state.astrbot || {};
  if (a.state === 'connected') { chip.classList.add('ok'); label.textContent = 'AstrBot 已连接'; }
  else if (a.state === 'connecting') { chip.classList.add('warn'); label.textContent = 'AstrBot 连接中…'; }
  else { label.textContent = c.mode === 'astrbot' ? 'AstrBot 未连接（点此设置）' : 'AstrBot 未连接'; }
  const t = c.tts;
  $('#chip-tts').textContent = (!t.enabled || t.engine === 'off')
    ? '语音：关闭'
    : '语音：' + ({ edge: 'Edge TTS', openai: 'OpenAI TTS', sapi: '本地 SAPI' }[t.engine] || t.engine);
  updateMicChip();
  updateCamUi();
}

function updateChatHeader() {
  const c = state.config;
  if (!c) return;
  $('#chat-title').textContent = c.character.name || '小光';
  let sub = '在线 · 随时可以聊天';
  if (c.mode === 'astrbot') {
    sub = state.astrbot?.state === 'connected' ? '经由 AstrBot · 已连接' : '经由 AstrBot · 尚未连接';
  } else if (!c.llm.apiKey && !/localhost|127\.0\.0\.1/i.test(c.llm.baseUrl || '')) {
    sub = '还没有配置 LLM API Key（点击右上角 ⚙ 设置）';
  }
  $('#chat-sub').textContent = sub;
}

function updateAstrStatus() {
  const a = state.astrbot || { state: 'disconnected', detail: '' };
  const dot = $('#astr-dot');
  const text = $('#astr-status-text');
  if (!dot || !text) return;
  dot.classList.remove('ok', 'warn');
  if (a.state === 'connected') { dot.classList.add('ok'); text.textContent = `已连接 · ${a.url || ''}`; }
  else if (a.state === 'connecting') { dot.classList.add('warn'); text.textContent = a.detail || '正在连接…'; }
  else { text.textContent = a.detail || '未连接'; }
}

// ------------------------------------------------------------ AstrBot 中转加速插件（一键添加）
function fmtAgo(ts) {
  if (!ts) return '';
  const sec = Math.max(0, Math.round((Date.now() - ts) / 1000));
  if (sec < 60) return '刚刚';
  if (sec < 3600) return `${Math.round(sec / 60)} 分钟前`;
  return `${Math.round(sec / 3600)} 小时前`;
}

function updateBridgeUi() {
  const b = state.astrbotBridge;
  const dot = $('#bridge-dot');
  const text = $('#bridge-status-text');
  const meta = $('#bridge-meta');
  if (!dot || !text) return;
  dot.classList.remove('ok', 'warn', 'err');
  if (meta) meta.textContent = '';
  if (!b) { text.textContent = '检测中…'; return; }
  if (!b.astrbotFound) {
    dot.classList.add('err');
    text.textContent = '没有找到本机 AstrBot（~/.astrbot/data/cmd_config.json）';
    return;
  }
  if (b.online) {
    dot.classList.add('ok');
    text.textContent = `插件在线${b.pluginVersion ? ` · v${b.pluginVersion}` : ''} · AstrBot 回复已走中转直达`;
    const parts = [];
    if (b.pushes) parts.push(`已中转 ${b.pushes} 次回复`);
    if (Number.isFinite(b.lastLlmMs)) parts.push(`最近 LLM 生成 ${b.lastLlmMs} ms`);
    if (b.lastPushAt) parts.push(`上次推送 ${fmtAgo(b.lastPushAt)}`);
    if (meta) meta.textContent = parts.join(' · ');
    return;
  }
  if (b.installed) {
    dot.classList.add('warn');
    text.textContent = `已安装${b.installedVersion ? `（v${b.installedVersion}）` : ''}，但插件还没连上：再点一次「一键添加插件」，或重启 AstrBot`;
    const parts = [];
    if (b.lastSeen) parts.push(`上次心跳 ${fmtAgo(b.lastSeen)}`);
    if (b.updatable) parts.push(`有新版 v${b.sourceVersion} 可更新`);
    if (b.pluginDir) parts.push(`插件目录：${b.pluginDir}`);
    if (meta) meta.textContent = parts.join(' · ');
    return;
  }
  text.textContent = '未安装 · 点「＋ 一键添加插件」即可加速 AstrBot 回复与语音';
  if (meta && b.sourceVersion) meta.textContent = `插件版本 v${b.sourceVersion} · 安装后 AstrBot 回复直达 PMXChat（无需重启 AstrBot）`;
}

async function refreshBridge() {
  try {
    const b = await api('/api/astrbot/bridge');
    state.astrbotBridge = b;
    updateBridgeUi();
  } catch { /* 旧版服务端没有该接口时忽略 */ }
}

// ------------------------------------------------------------ 中转插件安装加载界面（全屏插画 + 配文）
// 点「＋ 一键添加插件」时展示：背景插画 web/img/astrbot-slam.jpg，配文「你的PMXChat正在强兼你的Astrbot」。
// 阶段文字按时间推进 + 进度条渐近逼近；接口返回后切完成态停留一下再淡出；点击任意处 / Esc 可跳过等待（安装在后台继续）。
const BRIDGE_SCREEN_STEPS = [
  [0, '正在打包插件文件…'],
  [1500, '正在唤醒 AstrBot…'],
  [3400, '正在安装并热加载插件…'],
  [6200, '等待插件心跳上线…'],
];
const BRIDGE_SCREEN_MIN_MS = 2300;
let bridgeScreenCtl = null;

function ensureBridgeScreen() {
  const el = $('#bridge-install-screen');
  if (!el) return null;
  if (!el.dataset.ready) {
    // 配文逐字拆分：每个字独立入场（CSS 用 --i 做错峰延迟；空格保留宽度）
    const cap = el.querySelector('#bi-cap-main');
    if (cap) {
      const text = cap.textContent || '';
      cap.textContent = '';
      [...text].forEach((ch, i) => {
        const s = document.createElement('span');
        if (ch === ' ') { s.className = 'sp'; s.textContent = '\u00a0'; }
        else s.textContent = ch;
        s.style.setProperty('--i', String(i));
        cap.appendChild(s);
      });
    }
    el.addEventListener('click', () => { if (bridgeScreenCtl) bridgeScreenCtl.skip(); });
    document.addEventListener('keydown', (e) => { if (e.key === 'Escape' && bridgeScreenCtl) bridgeScreenCtl.skip(); });
    el.dataset.ready = '1';
  }
  return el;
}

function openBridgeInstallScreen() {
  const el = ensureBridgeScreen();
  if (!el) return { finish: async () => {}, skip: () => {} };
  const stepEl = el.querySelector('#bi-step-text');
  const pctEl = el.querySelector('#bi-step-pct');
  const barEl = el.querySelector('#bi-bar-fill');
  const resultEl = el.querySelector('#bi-result');
  const tickEl = el.querySelector('#bi-tick');
  const t0 = performance.now();
  let closed = false;
  let timer = 0;

  // 重新触发入场动画：先摘掉 show（及上次的 leaving / 完成态）→ 强制 reflow → 再加回 show
  el.classList.remove('hidden', 'leaving', 'show');
  el.dataset.state = '';
  resultEl.textContent = '';
  stepEl.textContent = BRIDGE_SCREEN_STEPS[0][1];
  pctEl.textContent = '0%';
  barEl.style.width = '0%';
  void el.offsetWidth;
  el.classList.add('show');
  el.removeAttribute('aria-hidden');

  const paint = () => {
    const ms = performance.now() - t0;
    let label = BRIDGE_SCREEN_STEPS[0][1];
    for (const [at, text] of BRIDGE_SCREEN_STEPS) if (ms >= at) label = text;
    if (stepEl.textContent !== label) stepEl.textContent = label;
    const pct = Math.min(92, Math.round(92 * (1 - Math.exp(-ms / 2300))));
    pctEl.textContent = pct + '%';
    barEl.style.width = pct + '%';
  };
  paint();
  timer = setInterval(paint, 110);

  const hide = async () => {
    if (closed) return;
    closed = true;
    clearInterval(timer);
    el.classList.remove('show');
    el.classList.add('leaving');
    await new Promise((r) => setTimeout(r, 480));
    el.classList.add('hidden');
    el.classList.remove('leaving', 'show');
    el.dataset.state = '';
    el.setAttribute('aria-hidden', 'true');
    if (bridgeScreenCtl === ctl) bridgeScreenCtl = null;
  };

  const ctl = {
    skip() { if (!closed) hide(); },
    /** 接口返回后调用：kind = 'ok' | 'warn' | 'err'，text 显示在配文下方 */
    async finish(kind, text) {
      if (closed) return;
      clearInterval(timer);
      el.dataset.state = kind === 'ok' ? 'ok' : kind === 'warn' ? 'warn' : 'err';
      tickEl.textContent = kind === 'ok' ? '✓' : kind === 'warn' ? '!' : '✕';
      stepEl.textContent = kind === 'ok' ? '安装完成 · 插件已上线' : kind === 'warn' ? '安装完成 · 还差最后一步' : '安装没有成功';
      resultEl.textContent = text || '';
      pctEl.textContent = '100%';
      barEl.style.width = '100%';
      const elapsed = performance.now() - t0;
      const hold = kind === 'ok' ? 950 : 1200;
      const wait = Math.max(0, BRIDGE_SCREEN_MIN_MS - elapsed) + hold;
      await new Promise((r) => setTimeout(r, wait));
      await hide();
    },
  };
  bridgeScreenCtl = ctl;
  return ctl;
}

async function installBridge() {
  const btn = $('#btn-bridge-install');
  const out = $('#bridge-result');
  if (!out || !btn) return;
  out.className = 'test-result';
  out.textContent = '正在打包插件并安装到 AstrBot…';
  btn.disabled = true;
  const screen = openBridgeInstallScreen();
  try {
    const r = await api('/api/astrbot/bridge/install', { method: 'POST', body: {} });
    if (r.bridge) state.astrbotBridge = r.bridge;
    updateBridgeUi();
    if (r.online) {
      out.className = 'test-result ok';
      out.textContent = `✓ 插件已${r.mode === 'api' ? '安装并热加载' : '更新'}并上线！AstrBot 回复现在会直达 PMXChat`;
      toast('中转加速插件已上线 ✓', 'ok');
      await screen.finish('ok', 'astrbot_plugin_pmxchat_bridge 已安装并上线 · AstrBot 回复直达 PMXChat');
    } else if (r.mode === 'api' || r.reloaded) {
      out.className = 'test-result ok';
      out.textContent = '✓ 已安装，但暂未收到插件心跳：请确认 AstrBot 已启用 aiocqhttp 消息平台，稍等几秒状态会自动刷新';
      toast('插件已安装，等待上线…', 'info', 4200);
      setTimeout(() => { refreshBridge(); }, 2500);
      await screen.finish('ok', '插件已安装并热加载 · 正在等待插件心跳上线…');
    } else {
      out.className = 'test-result err';
      out.textContent = `⚠ ${r.note || '插件文件已复制，需要重启 AstrBot 后生效'}${r.apiError ? `（接口安装失败原因：${r.apiError}）` : ''}`;
      toast('插件已写入，请重启 AstrBot 生效', 'warn', 5200);
      await screen.finish('warn', r.note || '插件文件已写入，重启 AstrBot 后生效');
    }
  } catch (e) {
    out.className = 'test-result err';
    out.textContent = '✗ ' + e.message;
    toast(e.message, 'error', 5200);
    await screen.finish('err', '安装失败：' + e.message);
  } finally {
    btn.disabled = false;
  }
}

function updateSettingsFromRuntime() {
  if (!state.config) return;
  fillSettings();
}

// ------------------------------------------------------------ 模型加载
async function postModelInfo(info) {
  try {
    await api('/api/modelinfo', {
      method: 'POST',
      body: {
        model: state.config?.character?.model || '',
        morphs: info.morphs || [],
        bones: info.bones || [],
        boneCount: info.boneCount || (info.bones || []).length,
        height: info.height || 0,
      },
    });
  } catch { /* 非关键路径 */ }
}

async function loadModelRel(rel) {
  const model = (state.assets.models || []).find((m) => m.rel === rel);
  if (!model) {
    showEmptyHint(true);
    if (state.lastMissingModel !== rel) {
      state.lastMissingModel = rel;
      toast(`找不到模型文件：${rel}，请在「设置 → 角色」重新选择或上传`, 'warn', 4500);
    }
    return;
  }
  state.lastMissingModel = '';
  state.loadedModelRel = rel;
  showEmptyHint(false);
  showLoading(true, 0);
  try {
    const info = await viewer.loadModel(model.url, { name: model.name });
    if (!info) return;
    showLoading(false);
    toast(`已载入模型：${model.name}（${info.morphs.length} 个 morph）`, 'ok');
  } catch (e) {
    showLoading(false);
    showEmptyHint(true);
    toast(e.message, 'error', 5200);
  }
}

async function selectModel(rel) {
  try {
    const res = await api('/api/config', { method: 'POST', body: { character: { model: rel } } });
    state.config = res.config;
    state.secretsSet = res.secretsSet || {};
    if (rel && state.assets.models.some((m) => m.rel === rel)) {
      showEmptyHint(false);
      loadModelRel(rel);
    }
    if ($('#settings').classList.contains('hidden')) fillSettings();
  } catch (e) { toast(e.message, 'error'); }
}

async function refreshAssets() {
  try {
    state.assets = await api('/api/assets');
    viewer.setMotions(motionsList());
    populateAssetSelects();
    populateActionBar();
    renderDockMotions();
    renderDockScene();
    return true;
  } catch (e) { toast('刷新资源失败：' + e.message, 'error'); return false; }
}

function showEmptyHint(on) { $('#model-empty').classList.toggle('hidden', !on); }
function showLoading(on, pct = 0) {
  const el = $('#loading-model');
  el.classList.toggle('hidden', !on);
  if (on) $('#loading-text').textContent = pct > 0 ? `正在加载模型… ${pct}%` : '正在加载模型…';
}

// ------------------------------------------------------------ SSE
function connectEvents() {
  if (es) es.close();
  es = new EventSource('/api/events');
  es.onmessage = (ev) => {
    let data;
    try { data = JSON.parse(ev.data); } catch { return; }
    handleEvent(data);
  };
  es.onerror = () => { /* EventSource 会自动重连 */ };
}

function handleEvent(ev) {
  switch (ev.type) {
    case 'hello':
      if (ev.state) applyState(ev.state);
      break;
    case 'chat:start': onChatStart(ev); break;
    case 'chat:delta': onChatDelta(ev); break;
    case 'chat:action': onChatAction(ev); break;
    case 'chat:done': onChatDone(ev); break;
    case 'chat:error': onChatError(ev); break;
    case 'tts:ready':
      audio.unlock();
      audio.enqueue({ id: ev.id, seq: ev.seq, url: ev.url, text: ev.text, emotion: ev.emotion || '' });
      if (ev.fallbackFrom) {
        const key = `${ev.id}:${ev.seq}:${ev.fallbackFrom}`;
        if (!state.ttsFallbackNotified.has(key)) {
          if (state.ttsFallbackNotified.size > 200) state.ttsFallbackNotified.clear();
          state.ttsFallbackNotified.add(key);
          toast(`⚠ ${ev.fallbackFrom} 语音合成失败，已回退到 ${ev.engine}：${String(ev.fallbackReason || '').slice(0, 100)}`, 'warn', 5200);
        }
      }
      break;
    case 'tts:error':
      toast(`语音合成失败：${ev.message}`, 'warn', 4200);
      break;
    case 'avatar:action':
      executeAvatarAction(ev.kind, ev.name);
      break;
    case 'astrbot:status':
      state.astrbot = { state: ev.state, detail: ev.detail, url: ev.url, lastLatencyMs: ev.lastLatencyMs ?? state.astrbot?.lastLatencyMs ?? null };
      updateChips(); updateChatHeader(); updateAstrStatus();
      if (!$('#settings').classList.contains('hidden')) updatePerfPanel();
      break;
    case 'astrbot:bridge':
      state.astrbotBridge = ev;
      updateBridgeUi();
      break;
    case 'config:updated':
      state.config = ev.config;
      state.secretsSet = ev.secretsSet || {};
      applyConfigToRuntime();
      if (!state.formDirty && !$('#settings').classList.contains('hidden')) fillSettings();
      break;
    case 'chat:reset':
      clearMessages();
      break;
    default:
      break;
  }
}

// ------------------------------------------------------------ 消息渲染
function messagesEl() { return $('#messages'); }
function scrollToBottom() {
  const el = messagesEl();
  el.scrollTop = el.scrollHeight;
}

function addMessage(msg) {
  if (!msg.id) msg.id = 'local-' + Math.random().toString(36).slice(2, 9);
  const el = document.createElement('div');
  el.className = `msg ${msg.role}${msg.streaming ? ' streaming' : ''}${msg.error ? ' error' : ''}`;
  el.dataset.id = msg.id;

  const bubble = document.createElement('div');
  bubble.className = 'msg-bubble';
  bubble.textContent = msg.text || '';

  if (msg.role === 'system') {
    el.appendChild(bubble);
    msg.el = el; msg.bubbleEl = bubble;
  } else {
    const avatar = document.createElement('div');
    avatar.className = 'msg-avatar';
    avatar.textContent = msg.role === 'user' ? '我' : '✦';
    const body = document.createElement('div');
    body.className = 'msg-body';
    const tags = document.createElement('div');
    tags.className = 'msg-tags hidden';
    const foot = document.createElement('div');
    foot.className = 'msg-foot' + (msg.role === 'assistant' ? '' : ' hidden');
    if (msg.role === 'assistant') {
      const replay = document.createElement('button');
      replay.className = 'mini-btn replay-btn';
      replay.type = 'button';
      replay.textContent = '🔊 重播';
      const status = document.createElement('span');
      status.className = 'msg-status';
      foot.append(replay, status);
    }
    body.append(bubble, tags, foot);
    el.append(avatar, body);
    msg.el = el; msg.bubbleEl = bubble; msg.tagsEl = tags; msg.statusEl = foot.querySelector('.msg-status');
  }
  messagesEl().appendChild(el);
  if (!state.messages.includes(msg)) state.messages.push(msg);
  scrollToBottom();
  return msg;
}

function renderTags(msg) {
  if (!msg.tagsEl) return;
  msg.tagsEl.innerHTML = '';
  const tags = msg.tags || [];
  msg.tagsEl.classList.toggle('hidden', tags.length === 0);
  for (const t of tags) {
    const chip = document.createElement('span');
    chip.className = 'msg-tag ' + (t.type === 'emotion' ? 'emotion' : '');
    chip.textContent = t.type === 'emotion' ? `😊 ${t.name}` : `🎞 ${t.name}`;
    msg.tagsEl.appendChild(chip);
  }
}

function setMsgStatus(msg, text) {
  if (msg.statusEl) msg.statusEl.textContent = text || '';
}

function findMsg(id) { return state.messages.find((m) => m.id === id) || null; }

function clearMessages() {
  state.messages = [];
  messagesEl().innerHTML = '';
  state.activeChatId = null;
  setTyping(false);
}

function setTyping(on, text = '对方正在输入…') {
  $('#typing').classList.toggle('hidden', !on);
  if (on) $('#typing-text').textContent = text;
}

function finalizeStreaming(exceptId, { aborted = true } = {}) {
  for (const m of state.messages) {
    if (m.streaming && m.id !== exceptId) {
      m.streaming = false;
      m.aborted = aborted && !m.text ? false : aborted;
      if (m.el) {
        m.el.classList.remove('streaming');
        if (aborted) m.el.classList.add('aborted');
      }
      setMsgStatus(m, aborted ? '已打断' : '');
    }
  }
}

function onChatStart(ev) {
  finalizeStreaming(ev.id, { aborted: true });
  setTyping(false);
  let msg = findMsg(ev.id);
  if (!msg) {
    msg = addMessage({ id: ev.id, role: 'assistant', text: '', streaming: true, tags: [], mode: ev.mode || '', proactive: Boolean(ev.proactive) });
  }
  if (ev.proactive) msg.proactive = true;
  state.activeChatId = ev.id;
  scrollToBottom();
}

function onChatDelta(ev) {
  let msg = findMsg(ev.id);
  if (!msg) msg = addMessage({ id: ev.id, role: 'assistant', text: '', streaming: true, tags: [], mode: '' });
  msg.text += ev.text || '';
  if (msg.bubbleEl) msg.bubbleEl.textContent = msg.text;
  scrollToBottom();
}

function onChatAction(ev) {
  const kind = ev.kind || ev.type; // 服务端用 kind 传 emotion/action，避免覆盖事件类型
  const msg = findMsg(ev.id);
  if (msg) {
    msg.tags = msg.tags || [];
    msg.tags.push({ type: kind, name: ev.name });
    renderTags(msg);
  }
  executeAvatarAction(kind, ev.name);
}

function onChatDone(ev) {
  let msg = findMsg(ev.id);
  if (!msg) msg = addMessage({ id: ev.id, role: 'assistant', text: '', tags: [], mode: ev.mode || '', proactive: Boolean(ev.proactive) });
  if (ev.proactive) msg.proactive = true;
  if (typeof ev.text === 'string' && ev.text) msg.text = ev.text;
  msg.tags = Array.isArray(ev.tags) ? ev.tags : (msg.tags || []);
  msg.streaming = false;
  msg.aborted = Boolean(ev.aborted);
  renderTags(msg);
  if (msg.bubbleEl) msg.bubbleEl.textContent = msg.text || '（没有内容）';
  if (msg.el) {
    msg.el.classList.remove('streaming');
    msg.el.classList.toggle('aborted', msg.aborted);
  }
  setMsgStatus(msg, msg.aborted ? '已打断' : msg.proactive ? '主动开口' : (msg.text ? '' : '（空回复）'));
  if (state.activeChatId === ev.id) state.activeChatId = null;
  setTyping(false);
  // TTS 关闭 / 未启用时：没有音频也按文本逐字对口型（估算语速，播完自动停）
  const tts = state.config?.tts || {};
  const ttsOff = tts.enabled === false || tts.engine === 'off' || !tts.engine;
  if (ttsOff && !msg.aborted && !msg.error && msg.text && state.config?.character?.textLipSync !== false) {
    if (viewer.speakText(msg.text)) {
      showSubtitle(msg.text);
      markSpeakingMessage(msg.id);
    }
  }
  scrollToBottom();
}

function onChatError(ev) {
  let msg = findMsg(ev.id);
  if (!msg) msg = addMessage({ id: ev.id, role: 'assistant', text: '', tags: [], streaming: true });
  msg.streaming = false;
  msg.error = true;
  if (typeof ev.text === 'string' && ev.text) msg.text = ev.text;
  if (msg.bubbleEl) msg.bubbleEl.textContent = msg.text || '（回复失败）';
  if (msg.el) { msg.el.classList.remove('streaming'); msg.el.classList.add('error'); }
  setMsgStatus(msg, '出错：' + (ev.message || '未知错误'));
  if (state.activeChatId === ev.id) state.activeChatId = null;
  setTyping(false);
  toast(ev.message || '对话出错', 'error', 5200);
  scrollToBottom();
}

function markSpeakingMessage(id) {
  const el = messagesEl();
  $$('.msg.speaking', el).forEach((m) => m.classList.remove('speaking'));
  if (!id) return;
  const target = el.querySelector(`.msg[data-id="${CSS.escape(String(id))}"]`);
  if (target) target.classList.add('speaking');
}

function showSubtitle(text) {
  const el = $('#subtitle');
  el.textContent = text;
  el.classList.remove('hidden');
}
function hideSubtitle() { $('#subtitle').classList.add('hidden'); }

// 摸摸头：在鼠标位置飘出爱心（rub=左右横拉来回，飘两颗 💕）
function spawnPetHeart(ev) {
  const wrap = $('#stage-wrap');
  if (!wrap) return;
  const r = wrap.getBoundingClientRect();
  const baseX = (Number.isFinite(ev.clientX) ? ev.clientX : r.left + r.width * 0.5) - r.left;
  const baseY = (Number.isFinite(ev.clientY) ? ev.clientY : r.top + r.height * 0.3) - r.top;
  const rub = ev.phase === 'rub';
  const n = rub ? 2 : 1;
  for (let i = 0; i < n; i++) {
    const el = document.createElement('span');
    el.className = 'pet-heart' + (rub ? ' rub' : '');
    el.textContent = rub ? '💕' : '❤';
    el.style.left = `${baseX + (Math.random() - 0.5) * (rub ? 54 : 20)}px`;
    el.style.top = `${baseY - 10 + (Math.random() - 0.5) * 22}px`;
    el.style.fontSize = `${rub ? 24 + Math.random() * 6 : 19}px`;
    wrap.appendChild(el);
    setTimeout(() => el.remove(), 1300);
  }
}
function onHeadPat(ev) {
  if (!ev || ev.phase === 'end') return;
  spawnPetHeart(ev);
  if (ev.phase === 'start' || ev.phase === 'rub') pulseEmotionChip('happy');
}

// ------------------------------------------------------------ 对话
function interruptSpeech() {
  audio.stopAll({ clearQueue: true });
  viewer.setSpeaking(false);
  viewer.setVolume(0);
  hideSubtitle();
  markSpeakingMessage(null);
}

async function sendMessage(rawText) {
  const text = String(rawText || '').trim();
  if (!text || !state.config) return;
  audio.unlock();
  interruptSpeech();
  addMessage({ role: 'user', text });
  const input = $('#input');
  input.value = '';
  autoGrow(input);

  if (state.config.mode === 'astrbot') {
    try {
      await api('/api/chat', { method: 'POST', body: { text } });
      setTyping(true, '正在等待 AstrBot 回复…');
      clearTimeout(state.astrbotTypingTimer);
      state.astrbotTypingTimer = setTimeout(() => setTyping(false), 45000);
    } catch (e) {
      addMessage({ role: 'system', error: true, text: e.message });
      toast(e.message, 'error', 4200);
    }
    return;
  }
  try {
    await api('/api/chat', { method: 'POST', body: { text } });
  } catch (e) {
    addMessage({ role: 'system', error: true, text: e.message });
    toast(e.message, 'error', 4200);
  }
}

async function stopSpeaking() {
  interruptSpeech();
  try { await api('/api/chat/stop', { method: 'POST' }); } catch {}
}

async function executeAvatarAction(kind, name) {
  if (!name) return;
  const k = String(kind || '').toLowerCase();
  if (k === 'action' || k === 'motion') {
    const r = await viewer.playMotion(name);
    if (!r) {
      toast(`没有找到动作「${name}」（内置动作：挥手/点头/摇头/鞠躬/鼓掌/蹦一下/摇摆舞/伸懒腰/害羞；自定义请把 ${name}.vmd 上传到动作库）`, 'warn', 4200);
    }
  } else if (k === 'emotion') {
    const ok = viewer.setEmotion(name);
    pulseEmotionChip(name);
    if (!ok && String(name).toLowerCase() !== 'neutral') {
      // 提示已在 viewer 里通过 onNotice 给出
    }
  }
}

async function replayMessage(msg) {
  if (!msg || !msg.text) return;
  audio.unlock();
  audio.stopAll({ clearQueue: true });
  setMsgStatus(msg, '正在合成语音…');
  try {
    const r = await api('/api/tts', { method: 'POST', body: { text: msg.text } });
    setMsgStatus(msg, '');
    audio.enqueue({ id: msg.id, seq: 0, url: r.url, text: msg.text, emotion: '' });
  } catch (e) {
    setMsgStatus(msg, '语音合成失败');
    toast(e.message, 'error', 4200);
  }
}

// ------------------------------------------------------------ 语音输入
function toggleListening() {
  audio.unlock();
  if (state.listening) { stopListening(); return; }
  const engine = state.config?.asr?.engine || 'browser';
  if (engine === 'off') { toast('语音输入已关闭，可在「设置 → 语音」里开启', 'info'); return; }
  interruptSpeech();
  if (engine === 'openai') {
    state.listenMode = 'whisper';
    listener.startRecorder(state.micDevice || '').catch((e) => { state.listenMode = ''; toast(e.message, 'error', 4200); });
    return;
  }
  if (!listener.browserSupported) {
    toast('当前浏览器不支持内置语音识别，请在设置里改用 Whisper 兼容 API（推荐 Edge / Chrome）', 'warn', 4500);
    return;
  }
  state.listenMode = 'browser';
  try { listener.startBrowser(); } catch (e) { state.listenMode = ''; toast(e.message, 'error', 4200); }
}

async function stopListening() {
  if (state.listenMode === 'whisper') {
    state.finishingListen = true;
    setTyping(true, '正在识别语音…');
    try {
      const { blob, mime, ext } = await listener.stopRecorder();
      state.finishingListen = false;
      state.listenMode = '';
      const buf = await blob.arrayBuffer();
      const res = await fetch('/api/asr', {
        method: 'POST',
        headers: { 'Content-Type': mime, 'X-Audio-Mime': mime, 'X-Audio-Name': 'speech.' + ext },
        body: buf,
      });
      const data = await res.json().catch(() => ({}));
      setTyping(false);
      if (!res.ok || data.ok === false) throw new Error(data.error || `识别失败（HTTP ${res.status}）`);
      const text = String(data.text || '').trim();
      if (text) {
        const input = $('#input'); input.value = text; autoGrow(input);
        sendMessage(text);
      } else toast('没有识别到内容', 'info');
    } catch (e) {
      state.finishingListen = false;
      state.listenMode = '';
      setTyping(false);
      toast(e.message, 'error', 4500);
    }
  } else {
    listener.stopBrowser();
  }
}

// ------------------------------------------------------------ 麦克风：声源选择 + 顶栏快捷开关
function updateMicChip() {
  const chip = $('#chip-mic');
  if (!chip) return;
  const c = state.config;
  const engine = c?.asr?.engine || 'browser';
  const off = engine === 'off';
  chip.classList.remove('ok', 'warn', 'err');
  const label = chip.querySelector('span');
  if (off) { label.textContent = '麦克风：已关闭'; chip.title = '语音输入已在设置中关闭（点击打开语音设置）'; return; }
  if (state.listening) { chip.classList.add('err'); label.textContent = '麦克风：正在听…（点击结束）'; chip.title = '点击结束说话'; }
  else { label.textContent = '麦克风：开'; chip.title = '点击开始说话（引擎：' + (engine === 'openai' ? 'Whisper 兼容 ASR' : '浏览器内置识别') + '）'; }
}

async function refreshMicDevices() {
  const sel = $('#sel-mic-device');
  if (!sel) return;
  try {
    if (!navigator.mediaDevices?.enumerateDevices) return;
    const devs = await navigator.mediaDevices.enumerateDevices();
    const inputs = devs.filter((d) => d.kind === 'audioinput');
    const cur = state.micDevice || '';
    sel.innerHTML = '';
    const def = document.createElement('option');
    def.value = ''; def.textContent = '默认麦克风';
    sel.appendChild(def);
    let idx = 0;
    let foundCur = false;
    for (const d of inputs) {
      if (!d.deviceId || d.deviceId === 'default' || d.deviceId === 'communications') continue;
      idx += 1;
      const o = document.createElement('option');
      o.value = d.deviceId;
      o.textContent = d.label || `麦克风 ${idx}`;
      if (d.deviceId === cur) foundCur = true;
      sel.appendChild(o);
    }
    if (cur && !foundCur) {
      const o = document.createElement('option');
      o.value = cur; o.textContent = '已选设备（当前未检测到）';
      sel.appendChild(o);
    }
    sel.value = cur;
    sel.title = (state.config?.asr?.engine === 'browser')
      ? 'Whisper 录音按所选设备采集；浏览器内置识别只能使用系统默认麦克风'
      : '麦克风声源：录音 / 语音识别使用所选设备';
  } catch { /* 无权限或环境不支持时忽略 */ }
}

// ------------------------------------------------------------ 摄像头人脸跟随（v9）：头 + 眼球看向镜头里的你
function camEnabledFromConfig() { return Boolean(state.config?.character?.cameraFollow); }

function updateCamUi() {
  const f = state.camFollow || {};
  const chip = $('#chip-cam');
  if (chip) {
    chip.classList.remove('ok', 'warn', 'err');
    const label = chip.querySelector('span');
    if (f.starting) { chip.classList.add('warn'); label.textContent = '摄像头：启动中…'; chip.title = '正在等待摄像头授权 / 打开设备'; }
    else if (f.error) { chip.classList.add('err'); label.textContent = '摄像头：不可用'; chip.title = f.error + '（点击重试）'; }
    else if (f.running && f.found) { chip.classList.add('ok'); label.textContent = '摄像头：跟随中'; chip.title = '摄像头已看到你：角色会抬头、转动眼球看向你（点击关闭）'; }
    else if (f.running) { chip.classList.add('warn'); label.textContent = '摄像头：寻找中…'; chip.title = '摄像头已开启，暂时没看到你（先用鼠标跟随）（点击关闭）'; }
    else { label.textContent = '摄像头：关'; chip.title = '点击开启摄像头人脸跟随：角色会用头部和眼球跟着镜头里的你转'; }
  }
  const hint = $('#cam-status-hint');
  if (hint) {
    if (f.starting) hint.textContent = '正在打开摄像头…（如弹出权限提示请点「允许」）';
    else if (f.error) hint.textContent = '摄像头不可用：' + f.error;
    else if (f.running && f.found) hint.textContent = `正在跟随：${f.label || '摄像头'} 已看到你，角色正看向你`;
    else if (f.running) hint.textContent = `摄像头已开启（${f.label || '默认摄像头'}），暂时没看到你，先用鼠标跟随`;
    else hint.textContent = '开启后角色会看镜头里的你：头部负责大方向，眼球先一步跟上；画面只在本地分析、不会上传；找不到你时自动回到鼠标跟随。';
  }
  const btn = $('#btn-cam-test');
  if (btn) btn.textContent = (f.running || f.starting) ? '⏹ 关闭摄像头' : '📷 测试摄像头';
}

async function refreshCamDevices() {
  const sel = $('#sel-cam-device');
  if (!sel || !camFollower) return;
  try {
    const cams = await camFollower.listCameras();
    const cur = state.camDevice || '';
    sel.innerHTML = '';
    const def = document.createElement('option');
    def.value = ''; def.textContent = '默认摄像头';
    sel.appendChild(def);
    let idx = 0;
    let foundCur = false;
    for (const d of cams) {
      if (!d.deviceId || d.deviceId === 'default') continue;
      idx += 1;
      const o = document.createElement('option');
      o.value = d.deviceId;
      o.textContent = d.label || `摄像头 ${idx}`;
      if (d.deviceId === cur) foundCur = true;
      sel.appendChild(o);
    }
    if (cur && !foundCur) {
      const o = document.createElement('option');
      o.value = cur; o.textContent = '已选设备（当前未检测到）';
      sel.appendChild(o);
    }
    sel.value = cur;
  } catch { /* 无权限或环境不支持时忽略 */ }
}

function camErrText(e) {
  const name = e?.name || '';
  if (name === 'NotAllowedError' || name === 'SecurityError') return '摄像头权限被拒绝（再点一次「📷 测试摄像头」可重新授权）';
  if (name === 'NotFoundError' || name === 'DevicesNotFoundError') return '没有找到摄像头设备';
  if (name === 'NotReadableError' || name === 'TrackStartError') return '摄像头被其它程序占用了';
  return e?.message || String(e || '未知错误');
}

async function startCamera(deviceId = '') {
  if (!camFollower) return;
  const f = state.camFollow;
  if (f.starting || f.running) return;
  f.starting = true; f.error = ''; updateCamUi();
  try {
    const r = await camFollower.start(deviceId || '');
    f.label = r?.label || f.label || '';
    f.failKey = '';
    f.found = false;
    updateCamUi();
    // 首次授权成功后设备名才有值 → 刷新下拉列表
    refreshCamDevices();
  } catch (e) {
    f.error = camErrText(e);
    // 记住失败时的配置键：避免 /api/state 刷新时反复弹权限 / 反复失败，等用户手动重试或换设备
    f.failKey = `${camEnabledFromConfig() ? 1 : 0}|${deviceId || ''}`;
    if (camEnabledFromConfig()) toast('摄像头跟随开启失败：' + f.error, 'error', 5200);
  } finally {
    f.starting = false;
    updateCamUi();
  }
}

function stopCamera() {
  const f = state.camFollow;
  if (camFollower) { try { camFollower.stop(); } catch {} }
  f.running = false; f.found = false; f.starting = false;
  if (viewer) viewer.clearGazeOverride();
  updateCamUi();
}

/** 按当前配置（或设置面板草稿 fromDraft）同步摄像头跟随的开关与灵敏度 */
function syncCameraFollow({ fromDraft = false } = {}) {
  if (!camFollower) return;
  const cfg = state.config || {};
  let on; let sens;
  if (fromDraft) {
    on = Boolean($('#settings [data-path="character.cameraFollow"]')?.checked);
    sens = Number($('#settings [data-path="character.cameraSensitivity"]')?.value) || 1.5;
  } else {
    on = Boolean(cfg.character?.cameraFollow);
    sens = Number(cfg.character?.cameraSensitivity) || 1.5;
  }
  camFollower.setSensitivity(sens);
  const f = state.camFollow;
  if (!on) {
    f.failKey = '';
    if (f.running || f.starting) stopCamera(); else updateCamUi();
    return;
  }
  const key = `1|${state.camDevice || ''}`;
  if (f.failKey === key) { updateCamUi(); return; } // 刚失败过，等用户手动重试
  if (!f.running && !f.starting) startCamera(state.camDevice || '');
  else updateCamUi();
}

// ------------------------------------------------------------ AstrBot 一键接入
async function astrAutoConnect() {
  const out = $('#astr-auto-result');
  const btn = $('#btn-astr-auto');
  if (!out) return;
  out.className = 'test-result';
  out.textContent = '正在查找本机 AstrBot…';
  if (btn) btn.disabled = true;
  try {
    const d = await api('/api/astrbot/discover');
    if (!d || !d.found) throw new Error(d?.error || '没有在本机找到 AstrBot 配置（~/.astrbot/data/cmd_config.json），请手动填写下方地址');
    out.textContent = `找到 AstrBot 适配器「${d.adapter || 'aiocqhttp'}」· ${d.wsUrl}${d.reachable ? '（端口在监听）' : '（端口未监听，请确认 AstrBot 已启动）'}，正在连接…`;
    // 填入表单并保存（同时切到 AstrBot 引擎）
    const wsEl = $('[data-path="astrbot.wsUrl"]');
    const tkEl = $('[data-path="astrbot.token"]');
    if (wsEl) wsEl.value = d.wsUrl;
    if (tkEl) tkEl.value = d.token || '';
    let patch;
    try { patch = collectSettings(); } catch (e) { throw e; }
    patch.mode = 'astrbot';
    patch.astrbot = { ...(patch.astrbot || {}), wsUrl: d.wsUrl, token: d.token || '' };
    const res = await api('/api/config', { method: 'POST', body: patch });
    state.config = res.config;
    state.secretsSet = res.secretsSet || {};
    state.settingsMode = 'astrbot';
    applyConfigToRuntime();
    fillSettings();
    if (wsEl) wsEl.value = d.wsUrl;
    if (tkEl) tkEl.value = d.token || '';
    await api('/api/astrbot/connect', { method: 'POST', body: { switchMode: true } });
    let st = null;
    for (let i = 0; i < 24; i++) {
      await new Promise((r) => setTimeout(r, 250));
      st = await api('/api/astrbot/status').catch(() => null);
      if (st?.state === 'connected') break;
    }
    if (st?.state === 'connected') {
      out.className = 'test-result ok';
      out.textContent = `✓ 已连接 AstrBot（${d.wsUrl}），对话引擎已切换为「经由 AstrBot」`;
      toast('AstrBot 已接入 ✓', 'ok');
    } else {
      const why = st?.detail || (d.reachable ? '连接超时' : '端口没有在监听，先启动 AstrBot 再点一次');
      out.className = 'test-result err';
      out.textContent = `✗ 连接失败：${why}`;
      toast('AstrBot 连接失败：' + why, 'error', 5200);
    }
  } catch (e) {
    out.className = 'test-result err';
    out.textContent = '✗ ' + e.message;
    toast(e.message, 'error', 4800);
  } finally {
    if (btn) btn.disabled = false;
  }
}

// ------------------------------------------------------------ 设置面板
function openSettings(tab) {
  if (tab) switchTab(tab);
  fillSettings();
  $('#settings').classList.remove('hidden');
  $('#settings').setAttribute('aria-hidden', 'false');
  $('#settings-mask').classList.remove('hidden');
  refreshVoices();
  updateAstrStatus();
  updateBridgeUi();
  refreshBridge();
  refreshCamDevices();
}

function closeSettings() {
  $('#settings').classList.add('hidden');
  $('#settings').setAttribute('aria-hidden', 'true');
  $('#settings-mask').classList.add('hidden');
  // 放弃未保存的外观/场景/摄像头草稿：恢复成已保存配置
  if (state.config) {
    applyUiRuntime(state.config.ui || {}, { cache: false });
    applyPerfConfig(state.config.performance || {});
    applySceneConfig();
    syncCameraFollow();
  }
}

function switchTab(name) {
  $$('#settings-tabs .tab').forEach((t) => t.classList.toggle('active', t.dataset.tab === name));
  $$('#settings .tab-panel').forEach((p) => p.classList.toggle('active', p.dataset.panel === name));
}

function updateRangeLabels() {
  $$('#settings input[type="range"][data-path]').forEach((el) => {
    const out = $(`#settings [data-val-for="${el.dataset.path}"]`);
    if (out) out.textContent = el.value;
  });
}

function updateModeSeg() {
  $$('#seg-mode button').forEach((b) => b.classList.toggle('active', b.dataset.mode === state.settingsMode));
}

function fillSettings() {
  const cfg = state.config;
  if (!cfg) return;
  $$('#settings [data-path]').forEach((el) => {
    const v = getPath(cfg, el.dataset.path);
    if (el.type === 'checkbox') el.checked = Boolean(v);
    else {
      const sv = v == null ? '' : String(v);
      if (el.tagName === 'SELECT' && ![...el.options].some((o) => o.value === sv)) addOption(el, sv, sv || '（空）');
      el.value = sv;
    }
    if (el.classList.contains('secret')) {
      el.placeholder = state.secretsSet[el.dataset.path] ? '已设置（保持不动即不修改，清空则删除）' : '未设置';
    }
  });
  const emoEl = $('#emo-json');
  if (emoEl) emoEl.value = JSON.stringify(cfg.character.emotions || {}, null, 2);
  const idleEl = $('#idle-lines');
  if (idleEl) idleEl.value = (cfg.idleTalk?.lines || []).join('\n');
  state.settingsMode = cfg.mode || 'direct';
  updateModeSeg();
  updateRangeLabels();
  applyUiRuntime(cfg.ui || {}, { cache: false });
  applyPerfConfig(cfg.performance || {});
  syncSceneControls(cfg.ui?.scene?.visible !== false, cfg.ui?.scene?.scale);
}

/** 设置抽屉里外观 / 性能控件改动时的即时预览（不落盘，取消/关闭会恢复成已保存配置） */
function previewUiDraft() {
  let patch;
  try { patch = collectSettings(); } catch { return; }
  if (patch.ui) {
    const ui = patch.ui;
    applyUiRuntime(ui, { cache: false });
    const sc = ui.scene;
    if (sc && viewer) {
      const visible = sc.visible !== false;
      const scale = _clampNum(sc.scale, 0.05, 10, 1);
      syncSceneControls(visible, scale);
      if (viewer.sceneObject) viewer.setSceneOptions({ visible, scale });
    }
  }
  if (patch.performance) applyPerfConfig(patch.performance);
}

function collectSettings() {
  const patch = {};
  $$('#settings [data-path]').forEach((el) => {
    const p = el.dataset.path;
    let v;
    if (el.type === 'checkbox') v = el.checked;
    else if (el.type === 'number' || el.type === 'range') {
      v = el.value === '' ? undefined : Number(el.value);
      if (v !== undefined && !Number.isFinite(v)) v = undefined;
    } else v = el.value.trim();
    if (v === undefined) return;
    setPath(patch, p, v);
  });
  patch.mode = state.settingsMode || 'direct';
  const emoText = $('#emo-json')?.value.trim();
  if (emoText) {
    let parsed;
    try { parsed = JSON.parse(emoText); } catch { throw new Error('「情绪 → morph 映射」不是合法的 JSON，请检查括号和引号'); }
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) throw new Error('「情绪 → morph 映射」必须是一个 JSON 对象');
    const out = {};
    for (const [k, v] of Object.entries(parsed)) {
      out[k] = Array.isArray(v) ? v.map(String) : (typeof v === 'string' ? [v] : []);
    }
    if (!('neutral' in out)) out.neutral = [];
    patch.character = patch.character || {};
    patch.character.emotions = out;
  }
  const idleText = $('#idle-lines')?.value;
  if (idleText !== undefined) {
    patch.idleTalk = patch.idleTalk || {};
    patch.idleTalk.lines = idleText.split('\n').map((s) => s.trim()).filter(Boolean);
  }
  return patch;
}

async function saveSettings({ close = true, silent = false, reconnect = false } = {}) {
  let patch;
  try { patch = collectSettings(); } catch (e) { toast(e.message, 'error', 4000); return false; }
  try {
    const res = await api('/api/config', { method: 'POST', body: patch });
    state.config = res.config;
    state.secretsSet = res.secretsSet || {};
    state.settingsMode = state.config.mode;
    applyConfigToRuntime();
    fillSettings();
    if (close) closeSettings();
    if (!silent) toast('设置已保存', 'ok');
    if (reconnect) {
      try { await api('/api/astrbot/connect', { method: 'POST' }); toast('正在连接 AstrBot…', 'info'); } catch (e) { toast(e.message, 'error'); }
    }
    return true;
  } catch (e) {
    toast(e.message, 'error', 4500);
    return false;
  }
}

async function refreshVoices() {
  try {
    const v = await api('/api/voices');
    state.voices = v;
    const sel = $('#sel-edge-voice');
    const cur = state.config?.tts?.voice || '';
    sel.innerHTML = '';
    if (v.edge?.length) {
      const zh = v.edge.filter((x) => String(x.locale || '').toLowerCase().startsWith('zh'));
      const others = v.edge.filter((x) => !String(x.locale || '').toLowerCase().startsWith('zh'));
      if (zh.length) {
        const g = document.createElement('optgroup'); g.label = '中文音色';
        for (const x of zh) addOption(g, x.id, `${x.id} · ${x.gender === 'Female' ? '女' : x.gender === 'Male' ? '男' : x.gender || ''}`);
        sel.appendChild(g);
      }
      if (others.length) {
        const g = document.createElement('optgroup'); g.label = '其他语言音色';
        for (const x of others) addOption(g, x.id, `${x.id} · ${x.locale || ''}`);
        sel.appendChild(g);
      }
    }
    if (cur && ![...sel.options].some((o) => o.value === cur)) addOption(sel, cur, cur);
    sel.value = cur;

    const ssel = $('#sel-sapi-voice');
    const curS = state.config?.tts?.sapiVoice || '';
    ssel.innerHTML = '';
    addOption(ssel, '', '系统默认音色');
    for (const x of v.sapi || []) addOption(ssel, x.id, `${x.name}（${x.locale || ''}）`);
    if (curS && ![...ssel.options].some((o) => o.value === curS)) addOption(ssel, curS, curS);
    ssel.value = curS;
  } catch { /* 音色列表获取失败不影响使用 */ }
}

// ------------------------------------------------------------ 文件上传
async function uploadOne(dir, rel, file) {
  const res = await fetch(`/api/assets/upload?dir=${encodeURIComponent(dir)}&path=${encodeURIComponent(rel)}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/octet-stream' },
    body: file,
  });
  if (!res.ok) {
    const j = await res.json().catch(() => ({}));
    throw new Error(j.error || `HTTP ${res.status}`);
  }
}

function safeName(s) { return String(s).replace(/[\\/:*?"<>|\u0000-\u001f]/g, '_'); }

async function uploadFiles(files) {
  if (!files.length) return;
  const blends = files.filter((f) => /\.blend$/i.test(f.name || ''));
  files = files.filter((f) => !/\.blend$/i.test(f.name || ''));
  const pmx = files.find((f) => /\.(pmx|pmd)$/i.test(f.name));
  const baseDir = pmx ? safeName(pmx.name.replace(/\.[^.]+$/, '')) || 'uploaded' : 'uploaded';
  let done = 0, ok = 0;
  let modelRel = '';
  for (const f of files) {
    const ext = (f.name.match(/\.[^.]+$/) || [''])[0].toLowerCase();
    if (!UPLOAD_EXT.has(ext)) continue;
    let dir, rel;
    if (ext === '.vmd') { dir = 'motions'; rel = safeName(f.name); }
    else { dir = 'models'; rel = `${baseDir}/${safeName(f.name)}`; }
    if (ext === '.pmx' || ext === '.pmd') modelRel = `models/${rel}`;
    done++;
    try { await uploadOne(dir, rel, f); ok++; }
    catch (e) { toast(`上传 ${f.name} 失败：${e.message}`, 'error', 4500); }
    toast(`正在上传 ${done} 个文件…`, 'info', 800);
  }
  if (done) {
    await refreshAssets();
    if (modelRel) await selectModel(modelRel);
    toast(`上传完成：成功 ${ok} 个文件`, 'ok');
  }
  for (const bf of blends) await uploadBlend(bf);
}

async function uploadFolder(files) {
  if (!files.length) return;
  const first = files[0].webkitRelativePath || files[0].name;
  const top = safeName(first.split('/')[0] || 'model');
  let done = 0, ok = 0, modelRel = '', vmdCount = 0;
  for (const f of files) {
    const ext = (f.name.match(/\.[^.]+$/) || [''])[0].toLowerCase();
    if (!UPLOAD_EXT.has(ext)) continue;
    const relInFolder = (f.webkitRelativePath || f.name).split('/').slice(1).join('/') || f.name;
    let dir, rel;
    if (ext === '.vmd') { dir = 'motions'; rel = safeName(f.name); vmdCount++; }
    else { dir = 'models'; rel = `${top}/${relInFolder.split('/').map(safeName).join('/')}`; }
    if ((ext === '.pmx' || ext === '.pmd') && !modelRel) modelRel = `models/${rel}`;
    done++;
    try { await uploadOne(dir, rel, f); ok++; }
    catch (e) { toast(`上传 ${f.name} 失败：${e.message}`, 'error', 4500); }
    if (done % 5 === 0) toast(`正在上传 ${done} 个文件…`, 'info', 800);
  }
  await refreshAssets();
  if (modelRel) await selectModel(modelRel);
  toast(`文件夹上传完成：成功 ${ok} 个文件${vmdCount ? `，其中 ${vmdCount} 个 VMD 动作` : ''}`, 'ok');
}

// ------------------------------------------------------------ UI 绑定
function autoGrow(input) {
  input.style.height = 'auto';
  input.style.height = Math.min(120, Math.max(24, input.scrollHeight)) + 'px';
}

function bindUI() {
  const input = $('#input');

  // 聊天
  $('#btn-send').addEventListener('click', () => sendMessage(input.value));
  input.addEventListener('keydown', (e) => {
    if (e.key === 'Enter' && !e.shiftKey && !e.isComposing) {
      e.preventDefault();
      sendMessage(input.value);
    }
  });
  input.addEventListener('input', () => autoGrow(input));
  $('#btn-mic').addEventListener('click', toggleListening);
  $('#chip-mic').addEventListener('click', () => {
    const engine = state.config?.asr?.engine || 'browser';
    if (engine === 'off') { openSettings('voice'); return; }
    toggleListening();
  });
  $('#sel-mic-device').addEventListener('change', (e) => {
    state.micDevice = e.target.value || '';
    try { localStorage.setItem('pmxchat.micDevice', state.micDevice); } catch {}
    const label = e.target.selectedOptions?.[0]?.textContent || '默认麦克风';
    if ((state.config?.asr?.engine || 'browser') === 'browser') {
      toast(`已选择声源：${label}（浏览器内置识别只能使用系统默认麦克风；按所选设备录音请用 Whisper 兼容 ASR）`, 'info', 4200);
    } else {
      toast(`已选择麦克风声源：${label}`, 'ok', 1800);
    }
  });
  $('#btn-stop').addEventListener('click', stopSpeaking);
  refreshMicDevices();
  refreshCamDevices();

  // 摄像头跟随：顶栏快捷开关（点击开 / 关；失败时点击重试）
  const chipCam = $('#chip-cam');
  if (chipCam) {
    chipCam.addEventListener('click', async () => {
      const cur = camEnabledFromConfig();
      const f = state.camFollow;
      if (cur && f.error) { f.failKey = ''; f.error = ''; startCamera(state.camDevice || ''); return; }
      if (cur && !f.running && !f.starting) { f.failKey = ''; startCamera(state.camDevice || ''); return; }
      const next = !cur;
      try {
        const res = await api('/api/config', { method: 'POST', body: { character: { cameraFollow: next } } });
        state.config = res.config;
        state.secretsSet = res.secretsSet || {};
        applyConfigToRuntime();
        toast(next ? '摄像头跟随已开启：角色会看向镜头里的你' : '摄像头跟随已关闭', 'ok', 2200);
      } catch (e) { toast('切换摄像头跟随失败：' + e.message, 'error'); }
    });
  }
  $('#sel-cam-device')?.addEventListener('change', (e) => {
    state.camDevice = e.target.value || '';
    try { localStorage.setItem('pmxchat.camDevice', state.camDevice); } catch {}
    const label = e.target.selectedOptions?.[0]?.textContent || '默认摄像头';
    state.camFollow.failKey = '';
    const draftOn = Boolean($('#settings [data-path="character.cameraFollow"]')?.checked);
    const wantOn = camEnabledFromConfig() || draftOn;
    if (state.camFollow.running || state.camFollow.starting) {
      stopCamera();
      if (wantOn) startCamera(state.camDevice);
    } else if (draftOn) {
      startCamera(state.camDevice);
    }
    toast(`已选择摄像头：${label}`, 'ok', 1800);
    setTimeout(refreshCamDevices, 300);
  });
  $('#btn-cam-test')?.addEventListener('click', async () => {
    const f = state.camFollow;
    if (f.running || f.starting) { stopCamera(); toast('摄像头已关闭', 'info', 1600); return; }
    f.failKey = '';
    f.error = '';
    await startCamera(state.camDevice || '');
    if (state.camFollow.running) toast('摄像头已开启：动一动，看看角色会不会跟着你转', 'ok', 2400);
  });
  $('#btn-reset').addEventListener('click', async () => {
    try { await api('/api/chat/reset', { method: 'POST' }); clearMessages(); toast('已清空对话上下文', 'ok'); }
    catch (e) { toast(e.message, 'error'); }
  });
  $('#btn-collapse').addEventListener('click', () => {
    $('#chat-panel').classList.add('collapsed');
    $('#btn-expand').classList.remove('hidden');
  });
  $('#btn-expand').addEventListener('click', () => {
    $('#chat-panel').classList.remove('collapsed');
    $('#btn-expand').classList.add('hidden');
  });

  // 消息区委托：重播
  messagesEl().addEventListener('click', (e) => {
    const btn = e.target.closest('.replay-btn');
    if (!btn) return;
    const id = btn.closest('.msg')?.dataset.id;
    replayMessage(findMsg(id));
  });

  // 顶栏
  $('#btn-settings').addEventListener('click', () => openSettings());
  $('#btn-camera').addEventListener('click', () => viewer.frameModel());
  $('#chip-astrbot').addEventListener('click', () => openSettings('astrbot'));
  $('#chip-mode').addEventListener('click', () => openSettings('chat'));

  // 空状态
  $('#btn-empty-upload').addEventListener('click', () => { openSettings('avatar'); $('#file-model').click(); });
  $('#btn-empty-settings').addEventListener('click', () => openSettings('avatar'));

  // 设置抽屉
  $('#btn-settings-close').addEventListener('click', closeSettings);
  $('#btn-settings-cancel').addEventListener('click', closeSettings);
  $('#settings-mask').addEventListener('click', closeSettings);
  $('#btn-settings-save').addEventListener('click', () => saveSettings({ close: true }));
  $('#settings-tabs').addEventListener('click', (e) => {
    const tab = e.target.closest('.tab');
    if (tab) switchTab(tab.dataset.tab);
  });
  $('#seg-mode').addEventListener('click', (e) => {
    const btn = e.target.closest('button[data-mode]');
    if (!btn) return;
    state.settingsMode = btn.dataset.mode;
    updateModeSeg();
  });
  document.addEventListener('keydown', (e) => {
    if (e.key === 'Escape' && !$('#settings').classList.contains('hidden')) closeSettings();
    if (e.key === 'Escape' && audio.busy) stopSpeaking();
  });

  // 滑块实时显示
  $$('#settings input[type="range"][data-path]').forEach((el) => {
    el.addEventListener('input', updateRangeLabels);
  });

  // 对话设置
  $('#btn-test-llm').addEventListener('click', async () => {
    const out = $('#llm-test-result');
    out.className = 'test-result';
    out.textContent = '测试中…';
    try {
      const llm = {
        baseUrl: $('[data-path="llm.baseUrl"]').value.trim(),
        apiKey: $('[data-path="llm.apiKey"]').value.trim(),
        model: $('[data-path="llm.model"]').value.trim(),
      };
      const r = await api('/api/test/llm', { method: 'POST', body: { llm } });
      out.className = 'test-result ok';
      out.textContent = `✓ 连接成功（${r.model || llm.model}）：${r.reply || 'OK'}`;
    } catch (e) {
      out.className = 'test-result err';
      out.textContent = '✗ ' + e.message;
    }
  });
  $('#btn-test-tts').addEventListener('click', async () => {
    const out = $('#tts-test-result');
    out.className = 'test-result';
    out.textContent = '正在合成…';
    const okSaved = await saveSettings({ close: false, silent: true });
    if (!okSaved) { out.textContent = ''; return; }
    try {
      audio.unlock();
      audio.stopAll();
      const name = state.config.character.name || '小光';
      const r = await api('/api/tts', { method: 'POST', body: { text: `你好呀，我是${name}，很高兴认识你！` } });
      if (r.fallbackFrom) {
        out.className = 'test-result err';
        out.textContent = `⚠ ${r.fallbackFrom} 合成失败，已回退到 ${r.engine}：${String(r.fallbackReason || '').slice(0, 120)}（正在播放回退试听）`;
        toast(`${r.fallbackFrom} 失败，已回退到 ${r.engine}`, 'warn', 5200);
      } else {
        out.className = 'test-result ok';
        out.textContent = `✓ 已生成（${r.engine}${r.cached ? ' · 缓存' : ''}），正在播放试听…`;
      }
      audio.enqueue({ id: 'preview', seq: 0, url: r.url, text: '试听', emotion: '' });
    } catch (e) {
      out.className = 'test-result err';
      out.textContent = '✗ ' + e.message;
    }
  });

  // AstrBot
  $('#btn-astr-auto').addEventListener('click', astrAutoConnect);
  const bridgeBtn = $('#btn-bridge-install');
  if (bridgeBtn) bridgeBtn.addEventListener('click', installBridge);
  $('#btn-astr-connect').addEventListener('click', () => saveSettings({ close: false, silent: true, reconnect: true }));
  $('#btn-astr-disconnect').addEventListener('click', async () => {
    try { await api('/api/astrbot/disconnect', { method: 'POST' }); toast('已断开 AstrBot', 'ok'); }
    catch (e) { toast(e.message, 'error'); }
  });

  // 舞台侧栏：动作库 + 材质显隐
  $('#stage-dock').addEventListener('click', (e) => {
    const toggle = e.target.closest('.dock-toggle');
    if (toggle) {
      const body = $('#' + toggle.dataset.dock);
      if (body) { const hidden = body.classList.toggle('hidden'); toggle.textContent = hidden ? '▸' : '▾'; }
      return;
    }
    const act = e.target.closest('.dock-play, .dock-idle, .dock-del');
    if (act) {
      const name = act.closest('.dock-motion')?.dataset.motion;
      const motion = (state.assets.motions || []).find((m) => m.name === name);
      if (act.classList.contains('dock-play')) { audio.unlock(); executeAvatarAction('action', name); }
      else if (act.classList.contains('dock-idle')) setMotionIdle(name);
      else deleteMotion(motion);
      return;
    }
    if (e.target.closest('#btn-mat-all')) { setAllMaterials(true); return; }
    if (e.target.closest('#btn-mat-none')) { setAllMaterials(false); return; }
  });
  $('#material-list').addEventListener('change', (e) => {
    const cb = e.target.closest('input[data-mat-index]');
    if (!cb) return;
    const idx = Number(cb.dataset.matIndex);
    const mats = viewer.getMaterials ? viewer.getMaterials() : [];
    const m = mats.find((x) => x.index === idx);
    viewer.setMaterialVisible(idx, cb.checked);
    if (m) {
      const map = loadMatMap(state.loadedModelRel);
      map[m.name] = cb.checked;
      saveMatMap(state.loadedModelRel, map);
    }
  });
  $('#btn-upload-motion').addEventListener('click', () => $('#file-motion').click());
  $('#btn-refresh-motions').addEventListener('click', async () => { if (await refreshAssets()) toast('动作库已刷新', 'ok'); });
  $('#file-motion').addEventListener('change', async (e) => {
    const files = Array.from(e.target.files || []);
    e.target.value = '';
    await uploadFiles(files);
  });

  // 舞台侧栏 · 拆包 .blend 场景
  $('#btn-upload-blend').addEventListener('click', () => $('#file-blend').click());
  $('#btn-appearance-upload-blend').addEventListener('click', () => $('#file-blend').click());
  $('#file-blend').addEventListener('change', async (e) => {
    const f = (e.target.files || [])[0];
    e.target.value = '';
    if (f) await uploadBlend(f);
  });
  $('#btn-scene-clear').addEventListener('click', async () => {
    const rel = state.config?.ui?.scene?.rel || '';
    if (!rel) { toast('当前没有加载场景', 'info'); return; }
    if (await saveSceneConfig({ rel: '' })) {
      state.loadedSceneRel = '';
      viewer.clearScene();
      renderDockScene();
      const ssel = $('#sel-scene'); if (ssel) ssel.value = '';
      syncSceneControls(state.config?.ui?.scene?.visible !== false, state.config?.ui?.scene?.scale);
      toast('已移除当前场景（文件仍保留在场景库里）', 'ok');
    }
  });
  $('#scene-scale').addEventListener('input', (e) => {
    const v = _clampNum(e.target.value, 0.05, 10, 1);
    $('#scene-scale-val').textContent = v.toFixed(2) + '×';
    if (viewer?.sceneObject) viewer.setSceneOptions({ scale: v });
    const inp = $('#settings [data-path="ui.scene.scale"]');
    if (inp) { inp.value = String(v); updateRangeLabels(); }
  });
  $('#scene-scale').addEventListener('change', async (e) => {
    const v = _clampNum(e.target.value, 0.05, 10, 1);
    if (!state.config) return;
    state.config.ui = state.config.ui || {};
    state.config.ui.scene = { ...(state.config.ui.scene || {}), scale: v };
    viewer?.setSceneOptions?.({ scale: v });
    await saveSceneConfig({ scale: v });
  });
  $('#scene-visible').addEventListener('change', async (e) => {
    const visible = e.target.checked;
    viewer?.setSceneOptions?.({ visible });
    const inp = $('#settings [data-path="ui.scene.visible"]');
    if (inp) inp.checked = visible;
    if (!state.config) return;
    state.config.ui = state.config.ui || {};
    state.config.ui.scene = { ...(state.config.ui.scene || {}), visible };
    await saveSceneConfig({ visible });
  });
  $('#scene-list').addEventListener('click', async (e) => {
    const row = e.target.closest('.scene-row');
    if (!row) return;
    const rel = row.dataset.sceneRel;
    if (!rel) return;
    if (e.target.closest('.scene-play')) {
      if (rel === (state.config?.ui?.scene?.rel || '')) return;
      if (await saveSceneConfig({ rel, visible: true })) {
        state.loadedSceneRel = '';
        applySceneConfig();
        const ssel = $('#sel-scene'); if (ssel) ssel.value = rel;
        toast('正在切换场景…', 'info', 1400);
      }
    } else if (e.target.closest('.scene-del')) {
      const s = (state.assets.scenes || []).find((x) => x.rel === rel);
      if (!confirm(`删除场景「${s?.name || rel}」？（只删除 assets/scenes 里拆包生成的 .glb/.json）`)) return;
      try {
        await api('/api/scenes/delete', { method: 'POST', body: { rel } });
        const wasCurrent = (state.config?.ui?.scene?.rel || '') === rel;
        if (wasCurrent) {
          await saveSceneConfig({ rel: '' });
          state.loadedSceneRel = '';
          viewer.clearScene();
        }
        await refreshAssets();
        if (wasCurrent) applySceneConfig();
        renderDockScene();
        toast(`已删除场景：${s?.name || rel}`, 'ok');
      } catch (err) { toast('删除场景失败：' + err.message, 'error'); }
    }
  });

  // 设置 · 外观 / 性能实时预览（开启动画 / 液态玻璃 / 边缘栏 / 场景 / 性能档位）
  const isPreviewPath = (e) => {
    const p = e.target?.dataset?.path || '';
    return p.startsWith('ui.') || p.startsWith('performance.');
  };
  $('#settings').addEventListener('input', (e) => { if (isPreviewPath(e)) previewUiDraft(); });
  $('#settings').addEventListener('change', (e) => { if (isPreviewPath(e)) previewUiDraft(); });
  // 摄像头跟随：设置面板里勾选/拖动灵敏度即时生效（取消关闭会恢复成已保存配置）
  const isCamPath = (e) => {
    const p = e.target?.dataset?.path || '';
    return p === 'character.cameraFollow' || p === 'character.cameraSensitivity';
  };
  $('#settings').addEventListener('input', (e) => { if (isCamPath(e)) syncCameraFollow({ fromDraft: true }); });
  $('#settings').addEventListener('change', (e) => { if (isCamPath(e)) syncCameraFollow({ fromDraft: true }); });
  $('#btn-perf-redetect')?.addEventListener('click', async () => {
    state.hw = probeGPU();
    await refreshNativeGpu();
    applyPerfConfig(state.config?.performance || {});
    toast('已重新检测显卡与性能档位', 'ok');
  });
  $('#dock-presets').addEventListener('click', (e) => {
    const chip = e.target.closest('.preset-chip');
    if (!chip) return;
    const key = chip.dataset.dockPreset;
    const p = DOCK_PRESETS[key];
    if (!p) return;
    const setVal = (path, v) => { const el = $(`#settings [data-path="${path}"]`); if (el) el.value = String(v); };
    setVal('ui.dock.preset', key);
    setVal('ui.dock.accent', p.accent);
    setVal('ui.dock.text', p.text);
    setVal('ui.dock.opacity', p.opacity);
    setVal('ui.dock.blur', p.blur);
    setVal('ui.dock.radius', p.radius);
    setVal('ui.dock.width', p.width);
    updateRangeLabels();
    previewUiDraft();
  });
  $('#btn-preview-splash').addEventListener('click', () => {
    previewUiDraft();
    playSplash({ preview: true });
  });

  // 角色
  $('#btn-refresh-assets').addEventListener('click', async () => {
    if (await refreshAssets()) toast('资源列表已刷新', 'ok');
  });
  $('#btn-upload-model').addEventListener('click', () => $('#file-model').click());
  $('#btn-upload-folder').addEventListener('click', () => $('#file-folder').click());
  $('#file-model').addEventListener('change', async (e) => {
    const files = Array.from(e.target.files || []);
    e.target.value = '';
    await uploadFiles(files);
  });
  $('#file-folder').addEventListener('change', async (e) => {
    const files = Array.from(e.target.files || []);
    e.target.value = '';
    await uploadFolder(files);
  });

  // 关于
  $('#btn-open-actions').addEventListener('click', async () => {
    const pre = $('#about-actions-pre');
    try {
      const data = await api('/api/actions');
      pre.textContent = JSON.stringify(data, null, 2);
      pre.classList.toggle('hidden', false);
    } catch (e) { toast(e.message, 'error'); }
  });
}

boot();