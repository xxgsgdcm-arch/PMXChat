// PMXChat 配置管理：默认值、读写、密钥脱敏
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

export const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
// 可写数据目录（data/ 与 assets/）的根位置：
// - 源码运行时就是项目根目录（ROOT）；
// - 打包进 asar 后（Electron）由主进程把 PMXCHAT_HOME 指到用户数据目录（%APPDATA%\PMXChat），
//   内置的只读资源从 BUNDLED_ASSETS_DIR 首次复制过去。
export const HOME = process.env.PMXCHAT_HOME ? path.resolve(process.env.PMXCHAT_HOME) : ROOT;
export const BUNDLED_ASSETS_DIR = path.join(ROOT, 'assets');
export const WEB_DIR = path.join(ROOT, 'web');
export const ASSETS_DIR = path.join(HOME, 'assets');
export const CACHE_DIR = path.join(ASSETS_DIR, 'cache');
export const DATA_DIR = path.join(HOME, 'data');
export const MODELS_DIR = path.join(ASSETS_DIR, 'models');
export const MOTIONS_DIR = path.join(ASSETS_DIR, 'motions');
export const SCENES_DIR = path.join(ASSETS_DIR, 'scenes');
export const TTS_CACHE_DIR = path.join(CACHE_DIR, 'tts');
export const CONFIG_FILE = path.join(DATA_DIR, 'config.json');

export const SECRET_MASK = '__SECRET__';

/** 各情绪对应的 PMX morph 名称候选（按顺序模糊匹配，可在配置里覆盖） */
export const DEFAULT_EMOTIONS = {
  happy: ['笑い', 'にこり', 'にっこり', 'smile', 'joy', '开心', '开心笑', '笑顔'],
  sad: ['悲しみ', '困る', 'sad', '伤心', '难过', '悲伤'],
  angry: ['怒り', 'angry', '生气', '愤怒'],
  surprised: ['びっくり', '驚き', 'surprised', '惊讶', '震惊'],
  shy: ['照れ', '赤面', 'shy', '害羞', '脸红'],
  think: ['考える', 'think', '思考', '沉思'],
  wink: ['ウィンク', 'wink', '眨眼'],
};

export const DEFAULT_CONFIG = {
  server: { port: 8765, host: '127.0.0.1' },
  mode: 'direct', // direct | astrbot
  llm: {
    baseUrl: 'https://api.deepseek.com/v1',
    apiKey: '',
    model: 'deepseek-chat',
    temperature: 0.8,
    maxTokens: 800,
    contextTurns: 12,
    systemPrompt: '',
  },
  tts: {
    enabled: true,
    engine: 'edge', // edge | openai | sapi | off
    voice: 'zh-CN-XiaoyiNeural',
    rate: '+0%',
    pitch: '+0Hz',
    sapiVoice: '',
    fallback: true,
    openai: {
      baseUrl: 'https://api.openai.com/v1',
      apiKey: '',
      model: 'tts-1',
      voice: 'alloy',
      format: 'mp3',
      // 接口风格：auto 自动识别（OpenAI /audio/speech，404 时改用 ElevenLabs/BreezeBlue 风格的 /text-to-speech/{voice}）
      style: 'auto', // auto | openai | elevenlabs
      language: 'zh', // ElevenLabs 风格接口的 language_code
    },
  },
  asr: {
    engine: 'browser', // browser | openai | off
    baseUrl: 'https://api.openai.com/v1',
    apiKey: '',
    model: 'whisper-1',
    language: 'zh',
  },
  astrbot: {
    enabled: false,
    wsUrl: 'ws://127.0.0.1:6199/ws',
    selfId: 10001,
    userId: 10000,
    userNickname: '小光',
    botNickname: '虚拟角色',
    groupId: 0, // >0 时以群聊身份给 AstrBot 发消息
    groupName: '本地群聊',
    token: '',
  },
  character: {
    name: '小光',
    model: '', // 相对 assets/ 的路径，如 models/xxx/xxx.pmx
    idleMotion: '',
    scale: 1,
    lipSensitivity: 1,
    autoBlink: true,
    headFollow: true,
    eyeFollow: true, // 眼球跟随鼠标：转动 左目/右目 骨骼看向指针（带细微眼颤）
    textLipSync: true, // 字对口型：按朗读文本逐字映射元音口型，与 TTS 音频进度同步（TTS 关闭时按文本自动播放）
    headPat: true, // 摸摸头互动：对着头发按住左键左右横拉 → 头部随鼠标轻摆 + 开心表情
    cameraFollow: false, // 摄像头人脸跟随：用摄像头捕捉用户位置 → 头部 + 眼球转头看向你
    cameraSensitivity: 1.5, // 摄像头跟随灵敏度 0.8–3（脸在画面里稍一移动，角色就明显看过去）
    autoRotate: false,
    naturalIdle: true, // 程序化自然待机：呼吸、微动与手臂自然下垂（对任意标准 MMD 模型生效）
    emotions: structuredClone(DEFAULT_EMOTIONS),
  },
  // 久未说话主动开口：用户沉默超过 idleSeconds 后，角色主动说一句（优先 LLM 按人设生成，失败用内置台词）
  idleTalk: {
    enabled: true,
    idleSeconds: 180, // 沉默多少秒后开口（15–3600）
    maxPrompts: 2,    // 用户一直不回话时最多连续主动开口几次（用户说话后重新计数）
    useLLM: true,     // 优先让 LLM 按人设生成；未配置直连 LLM 或失败时回退内置台词
    lines: [
      '在吗？怎么突然不说话了呀？',
      '喂——你还在吗？',
      '安静好一会儿了呢，是在忙吗？',
      '要不要理理我呀……',
      '嗯？屏幕那头的你还在吗？',
      '好安静呀，我有点想和你聊天了。',
    ],
  },
  // 性能与画质：按设备（老设备 / 新设备）自适应，并对 NVIDIA 独立显卡单独优化
  performance: {
    mode: 'auto',            // auto 自动 | nvidia 强制 NVIDIA 独显档 | high 高画质 | balanced 均衡 | eco 省电（老设备）
    targetFps: 0,            // 帧率上限；0 = 按档位自动（nvidia/high/balanced 60，eco 30）
    maxPixelRatio: 0,        // 渲染分辨率上限（设备像素比）；0 = 按档位自动（nvidia/high 2，balanced 1.35，eco 1）
    adaptive: true,          // 掉帧时自动降低内部渲染分辨率，恢复后自动回升（老设备也能保持跟手）
    pauseWhenHidden: true,   // 窗口最小化 / 被遮挡隐藏时暂停 3D 渲染，省电省显卡
    showHud: false,          // 舞台左上角显示 FPS / 档位 / 分辨率 HUD
    forceHighPerfGpu: true,  // Electron 打包版：双显卡笔记本强制优先使用 NVIDIA 等高性能独显
  },
  // 外观与个性化（开启动画 / 液态玻璃 / 舞台边缘栏 / 导入的 .blend 场景）
  ui: {
    splash: {
      enabled: true,            // 开启动画开关
      style: 'aurora',          // aurora 星辉极光 | glass 液态玻璃 | neon 霓虹脉冲 | minimal 极简
      duration: 'normal',       // short 1.6s | normal 3.0s | long 4.6s
      tagline: '你的专属虚拟角色，即刻登场',
      icon: true,               // 显示基于应用图标（渐变圆角方块 + 四角星）的动画
      photoBlur: 14,            // 背景图（PMXChat小姐 / PXC小姐）模糊半径 px
    },
    glass: {
      enabled: true,            // 液态玻璃（Liquid Glass）效果
      blur: 22,                 // 玻璃模糊半径 px
      alpha: 0.14,              // 玻璃高光强度（0–0.4）
    },
    dock: {
      preset: 'liquid',         // liquid 液态玻璃 | midnight 午夜 | neon 霓虹 | sunset 落日 | mint 薄荷 | paper 纸白
      side: 'right',            // right | left
      width: 224,               // 侧栏宽度 px
      radius: 16,               // 圆角 px
      opacity: 0.72,            // 卡片不透明度 0.15–1
      blur: 16,                 // 卡片背景模糊 px
      accent: '#6ea8ff',        // 主题强调色
      text: '#e4ecff',          // 文字颜色
      compact: false,           // 紧凑模式
    },
    scene: {
      rel: '',                  // 已导入的 .blend 场景（assets/scenes/xxx.glb）
      visible: true,
      scale: 1,                 // 场景整体缩放倍率
    },
  },
};

function isPlainObject(v) {
  return v !== null && typeof v === 'object' && !Array.isArray(v);
}

export function deepMerge(base, patch) {
  if (!isPlainObject(patch)) return patch === undefined ? base : patch;
  const out = isPlainObject(base) ? { ...base } : {};
  for (const [k, v] of Object.entries(patch)) {
    if (v === undefined) continue;
    if (isPlainObject(v) && isPlainObject(out[k])) out[k] = deepMerge(out[k], v);
    else out[k] = v;
  }
  return out;
}

const SECRET_PATHS = [
  ['llm', 'apiKey'],
  ['tts', 'openai', 'apiKey'],
  ['asr', 'apiKey'],
  ['astrbot', 'token'],
];

function getPath(obj, p) {
  return p.reduce((o, k) => (o == null ? undefined : o[k]), obj);
}
function setPath(obj, p, value) {
  let o = obj;
  for (let i = 0; i < p.length - 1; i++) {
    if (!isPlainObject(o[p[i]])) o[p[i]] = {};
    o = o[p[i]];
  }
  o[p[p.length - 1]] = value;
}

/** 发给前端的配置：密钥替换为哨兵值，同时告知是否已设置 */
export function maskConfig(cfg) {
  const clone = structuredClone(cfg);
  const secretsSet = {};
  for (const p of SECRET_PATHS) {
    const v = getPath(clone, p);
    secretsSet[p.join('.')] = Boolean(v);
    if (v) setPath(clone, p, SECRET_MASK);
  }
  return { config: clone, secretsSet };
}

/** 保存前处理：哨兵值还原为旧密钥；数字字段兜底 */
export function unmaskConfig(patch, oldCfg) {
  const out = structuredClone(patch || {});
  for (const p of SECRET_PATHS) {
    const v = getPath(out, p);
    if (v === SECRET_MASK) setPath(out, p, getPath(oldCfg, p) || '');
  }
  const nums = [
    [['llm', 'temperature'], 0, 2, 0.8],
    [['llm', 'maxTokens'], 16, 8192, 800],
    [['llm', 'contextTurns'], 0, 100, 12],
    [['server', 'port'], 1, 65535, 8765],
    [['character', 'scale'], 0.01, 10, 1],
    [['character', 'lipSensitivity'], 0.1, 5, 1],
    [['character', 'cameraSensitivity'], 0.8, 3, 1.5],
    [['idleTalk', 'idleSeconds'], 15, 3600, 180],
    [['idleTalk', 'maxPrompts'], 1, 10, 2],
    [['astrbot', 'selfId'], 1, 2 ** 31 - 1, 10001],
    [['astrbot', 'userId'], 1, 2 ** 31 - 1, 10000],
    [['astrbot', 'groupId'], 0, 2 ** 31 - 1, 0],
    [['ui', 'glass', 'blur'], 0, 48, 22],
    [['ui', 'glass', 'alpha'], 0, 0.4, 0.14],
    [['ui', 'dock', 'width'], 180, 360, 224],
    [['ui', 'dock', 'radius'], 0, 32, 16],
    [['ui', 'dock', 'opacity'], 0.15, 1, 0.72],
    [['ui', 'dock', 'blur'], 0, 40, 16],
    [['ui', 'scene', 'scale'], 0.05, 10, 1],
    [['ui', 'splash', 'photoBlur'], 0, 40, 14],
    [['performance', 'targetFps'], 0, 240, 0],
    [['performance', 'maxPixelRatio'], 0, 3, 0],
  ];
  for (const [p, min, max, def] of nums) {
    const raw = getPath(out, p);
    // 只处理本次提交里出现的字段：局部 patch（例如只切一个开关）不能把其它数字字段重置成默认值
    if (raw === undefined || raw === null || raw === '') continue;
    let v = Number(raw);
    if (!Number.isFinite(v)) v = def;
    setPath(out, p, Math.min(max, Math.max(min, v)));
  }
  // 外观枚举字段兜底
  const enums = [
    [['ui', 'splash', 'style'], ['aurora', 'glass', 'neon', 'minimal'], 'aurora'],
    [['ui', 'splash', 'duration'], ['short', 'normal', 'long'], 'normal'],
    [['ui', 'dock', 'preset'], ['liquid', 'midnight', 'neon', 'sunset', 'mint', 'paper'], 'liquid'],
    [['ui', 'dock', 'side'], ['right', 'left'], 'right'],
    [['performance', 'mode'], ['auto', 'nvidia', 'high', 'balanced', 'eco'], 'auto'],
  ];
  for (const [p, allowed, def] of enums) {
    const cur = getPath(out, p);
    if (cur !== undefined && !allowed.includes(cur)) setPath(out, p, def);
  }
  return out;
}

export function ensureDirs() {
  for (const d of [DATA_DIR, CACHE_DIR, TTS_CACHE_DIR, MODELS_DIR, MOTIONS_DIR, SCENES_DIR]) {
    fs.mkdirSync(d, { recursive: true });
  }
}

export function loadConfig() {
  ensureDirs();
  let disk = {};
  try {
    disk = JSON.parse(fs.readFileSync(CONFIG_FILE, 'utf8'));
  } catch {
    disk = {};
  }
  const merged = deepMerge(structuredClone(DEFAULT_CONFIG), disk);
  // 情绪表：保证默认键存在且为数组
  const emo = merged.character.emotions || {};
  for (const [k, v] of Object.entries(DEFAULT_EMOTIONS)) {
    if (!Array.isArray(emo[k])) emo[k] = [...v];
  }
  for (const k of Object.keys(emo)) {
    if (!Array.isArray(emo[k])) emo[k] = [];
  }
  merged.character.emotions = emo;
  // 久未说话主动搭话：台词必须是非空字符串数组，空了就回填默认台词
  const idle = (merged.idleTalk && typeof merged.idleTalk === 'object') ? merged.idleTalk : {};
  const lines = normalizeIdleLines(idle.lines);
  merged.idleTalk = { ...structuredClone(DEFAULT_CONFIG.idleTalk), ...idle, lines: lines.length ? lines : [...DEFAULT_CONFIG.idleTalk.lines] };
  return merged;
}

/** 清洗主动搭话台词列表：去空白、去重、限长（最多 20 条，每条 ≤ 80 字） */
export function normalizeIdleLines(raw) {
  if (!Array.isArray(raw)) return [];
  const out = [];
  for (const item of raw) {
    const s = String(item ?? '').replace(/\s+/g, ' ').trim().slice(0, 80);
    if (s && !out.includes(s)) out.push(s);
    if (out.length >= 20) break;
  }
  return out;
}

export function saveConfig(cfg) {
  ensureDirs();
  fs.writeFileSync(CONFIG_FILE, JSON.stringify(cfg, null, 2), 'utf8');
  return cfg;
}