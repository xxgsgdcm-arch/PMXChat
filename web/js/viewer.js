// AvatarViewer：基于 three.js MMDLoader 的 PMX/PMD + VMD 虚拟角色舞台
// 负责：加载模型、程序化自然待机/内置动作、VMD 动作、表情 morph、口型同步（RMS + 字对口型）、自动眨眼、头部与眼球跟随、材质显隐、自由镜头
import * as THREE from 'three';
import { MMDLoader } from 'three/addons/loaders/MMDLoader.js';
import { MMDAnimationHelper } from 'three/addons/animation/MMDAnimationHelper.js';
import { OrbitControls } from 'three/addons/controls/OrbitControls.js';
import { GLTFLoader } from 'three/addons/loaders/GLTFLoader.js';
import { buildLipSlots, sampleLipSlots } from './lipsync.js';

// 摸摸头命中区域（相对模型高度 H）：以「頭」骨骼上方 log 为球心，覆盖头顶与两侧头发
const PET_CENTER_OFFSET = 0.045; // 球心在頭骨骼上方的偏移
const PET_RADIUS = 0.115;        // 头发/脑袋球半径（约为头宽的一半多一点）

// 口型候选（0=あ 1=い 2=う 3=え 4=お）；优先严格同名，找不到再模糊
const LIP_CANDIDATES = [
  ['あ', 'a', '口あ', 'あー', 'mouth_a'],
  ['い', 'i', '口い', 'いー', 'mouth_i'],
  ['う', 'u', '口う', 'うー', 'mouth_u'],
  ['え', 'e', '口え', 'えー', 'mouth_e'],
  ['お', 'o', '口お', 'おー', 'mouth_o'],
];
const BLINK_CANDIDATES = ['まばたき', '瞬き', 'blink', '眨眼', '目_まばたき', 'eye_blink'];
const HEAD_BONE_NAMES = ['頭', '首', 'head', 'Head'];
const UPPER_BONE_NAMES = ['上半身', 'upper_body', 'UpperBody', 'spine'];
// 眼球骨骼候选名（日文 MMD / 英文模型 / 中文模型）；左目+右目 分开控制，找不到时退回单根 両目/目
const EYE_LEFT_BONE_NAMES = ['左目', '左眼', '左眼球', 'eye_l', 'eyel', 'l_eye', 'left_eye', 'lefteye'];
const EYE_RIGHT_BONE_NAMES = ['右目', '右眼', '右眼球', 'eye_r', 'eyer', 'r_eye', 'right_eye', 'righteye'];
const EYE_BOTH_BONE_NAMES = ['両目', '両眼', '目', '眼球', 'eyes', 'eye'];
const EYE_MAX_YAW_DEG = 12;    // 眼球左右最大偏转
const EYE_MAX_PITCH_DEG = 8.5; // 眼球上下最大偏转
const VOWEL_SEQ = [0, 2, 1, 4, 3, 0, 1, 2, 4, 3];

const clamp = (v, a, b) => Math.min(b, Math.max(a, v));
const lerpK = (dt, speed) => 1 - Math.exp(-dt * speed);
const DEG = Math.PI / 180;
const AX_X = new THREE.Vector3(1, 0, 0);
const AX_Y = new THREE.Vector3(0, 1, 0);
const AX_Z = new THREE.Vector3(0, 0, 1);
const WORLD_UP = new THREE.Vector3(0, 1, 0);

// ------------------------------------------------------------ 程序化动作工具
const easeInOut = (u) => (u < 0.5 ? 2 * u * u : 1 - Math.pow(-2 * u + 2, 2) / 2);
/** 关键帧插值：keys = [[t秒, 值], ...]，t 递增，段内缓入缓出 */
function kf(t, keys) {
  if (t <= keys[0][0]) return keys[0][1];
  for (let i = 1; i < keys.length; i++) {
    const [t1, v1] = keys[i];
    if (t <= t1) {
      const [t0, v0] = keys[i - 1];
      const u = t1 === t0 ? 1 : (t - t0) / (t1 - t0);
      return v0 + (v1 - v0) * easeInOut(u);
    }
  }
  return keys[keys.length - 1][1];
}

/**
 * 内置程序化动作库（标准 MMD 骨骼名）。所有角度都是「相对放松姿态（双臂自然下垂）」的额外旋转量：
 *  x: 前后俯仰（+ 前倾/低头）  y: 左右转（+ 转向模型左侧）  z: 侧倾/侧举（左臂 + 举高、右臂 - 举高）
 * root(t, H) 返回模型整体位移（世界单位，H 为模型缩放后的高度）——用来做蹦跳/摇摆，不会破坏脚部 IK。
 */
const BUILTIN_MOTIONS = {
  wave: {
    label: '挥手', duration: 2.8,
    pose(t) {
      const a = kf(t, [[0, 0], [0.36, 1], [2.25, 1], [2.75, 0]]);
      const osc = Math.sin((t - 0.45) * Math.PI * 2 / 0.42);
      return {
        右肩: { z: -5 * a },
        右腕: { z: -100 * a, x: -10 * a },
        右ひじ: { z: (-55 + 14 * osc) * a, x: -8 * a },
        右手首: { z: 10 * a * osc },
        上半身: { z: -3 * a, y: -4 * a },
        頭: { z: -4 * a },
      };
    },
  },
  nod: {
    label: '点头', duration: 1.7,
    pose(t) {
      const n = kf(t, [[0, 0], [0.32, 1], [0.56, 0.12], [0.9, 0.92], [1.18, 0.04], [1.7, 0]]);
      return { 首: { x: 8 * n }, 頭: { x: 14 * n }, 上半身: { x: 2.5 * n } };
    },
  },
  shake: {
    label: '摇头', duration: 1.9,
    pose(t) {
      const a = kf(t, [[0, 0], [0.2, 1], [1.45, 1], [1.9, 0]]);
      const w = Math.sin((t - 0.2) * Math.PI * 2 / 0.46);
      return { 首: { y: 6 * a * w }, 頭: { y: 12 * a * w, z: 2.5 * a * w }, 上半身: { y: -3 * a * w } };
    },
  },
  bow: {
    label: '鞠躬', duration: 2.4,
    pose(t) {
      const b = kf(t, [[0, 0], [0.62, 1], [1.15, 1], [2.1, 0], [2.4, 0]]);
      return {
        上半身: { x: 30 * b }, 上半身2: { x: 10 * b }, 首: { x: 8 * b }, 頭: { x: 8 * b },
        左腕: { x: -14 * b, z: -6 * b }, 右腕: { x: -14 * b, z: 6 * b },
      };
    },
  },
  clap: {
    label: '鼓掌', duration: 2.4,
    pose(t) {
      const a = kf(t, [[0, 0], [0.34, 1], [1.95, 1], [2.4, 0]]);
      const c = 0.5 + 0.5 * Math.sin((t - 0.42) * Math.PI * 2 / 0.36);
      return {
        左肩: { z: -3 * a }, 右肩: { z: 3 * a },
        左腕: { x: -50 * a, z: -28 * a }, 右腕: { x: -50 * a, z: 28 * a },
        左ひじ: { x: -88 * a, z: (-14 - 16 * c) * a }, 右ひじ: { x: -88 * a, z: (14 + 16 * c) * a },
        上半身: { x: 3 * a }, 頭: { x: -2 * a },
      };
    },
  },
  jump: {
    label: '蹦一下', duration: 1.35,
    root(t, H) {
      return { y: H * kf(t, [[0, 0], [0.2, -0.035], [0.42, 0.11], [0.58, 0.11], [0.8, -0.015], [1.0, 0], [1.35, 0]]), x: 0 };
    },
    pose(t) {
      const a = kf(t, [[0, 0], [0.26, 1], [0.72, 1], [1.08, 0], [1.35, 0]]);
      const sw = kf(t, [[0, 0], [0.2, 2], [0.42, -4], [0.8, 2], [1.0, 0]]);
      return {
        左腕: { z: 34 * a, x: -8 * a }, 右腕: { z: -34 * a, x: -8 * a },
        左ひじ: { x: -28 * a, z: -10 * a }, 右ひじ: { x: -28 * a, z: 10 * a },
        上半身: { x: 1.5 * sw }, 頭: { x: -5 * a }, 首: { x: -3 * a },
      };
    },
  },
  dance: {
    label: '摇摆舞', duration: 7.2,
    root(t, H) {
      const w = Math.PI * 2 / 1.8;
      const fade = kf(t, [[0, 0], [0.35, 1], [6.8, 1], [7.2, 0]]);
      return {
        x: Math.sin(w * t) * H * 0.035 * fade,
        y: (Math.abs(Math.sin(w * t)) - 0.5) * H * 0.022 * fade,
      };
    },
    pose(t) {
      const w = Math.PI * 2 / 1.8;
      const fade = kf(t, [[0, 0], [0.35, 1], [6.8, 1], [7.2, 0]]);
      const s = Math.sin(w * t);
      const bounce = Math.abs(Math.sin(w * t));
      const leftUp = clamp(s * 0.5 + 0.5, 0, 1);
      const rightUp = clamp(-s * 0.5 + 0.5, 0, 1);
      return {
        上半身: { z: 9 * s * fade, y: 7 * s * fade, x: 4 * bounce * fade },
        上半身2: { z: 4 * s * fade },
        下半身: { z: -2.5 * s * fade },
        頭: { z: -6 * s * fade, y: -5 * s * fade, x: 3 * bounce * fade },
        左肩: { z: 3 * leftUp * fade }, 右肩: { z: -3 * rightUp * fade },
        左腕: { z: (70 + 58 * leftUp) * fade, x: -10 * fade },
        右腕: { z: -(70 + 58 * rightUp) * fade, x: -10 * fade },
        左ひじ: { z: (22 * leftUp - 40 * rightUp) * fade, x: (-15 * leftUp - 20 * rightUp) * fade },
        右ひじ: { z: (-22 * rightUp + 40 * leftUp) * fade, x: (-15 * rightUp - 20 * leftUp) * fade },
      };
    },
  },
  stretch: {
    label: '伸懒腰', duration: 3.2,
    pose(t) {
      const a = kf(t, [[0, 0], [0.65, 1], [2.1, 1], [3.0, 0], [3.2, 0]]);
      return {
        左肩: { z: 6 * a }, 右肩: { z: -6 * a },
        左腕: { z: 136 * a }, 右腕: { z: -132 * a },
        左ひじ: { z: 4 * a }, 右ひじ: { z: -4 * a },
        上半身: { x: -7 * a }, 上半身2: { x: -5 * a }, 首: { x: -4 * a }, 頭: { x: -6 * a },
      };
    },
  },
  shy: {
    label: '害羞', duration: 2.6,
    pose(t) {
      const a = kf(t, [[0, 0], [0.4, 1], [2.0, 1], [2.6, 0]]);
      const w = Math.sin(t * Math.PI * 2 / 0.8) * a;
      return {
        頭: { x: 10 * a, z: 7 * a + 2 * w }, 首: { x: 3 * a },
        上半身: { z: 5 * a + 1.5 * w, x: 3 * a },
        左腕: { x: -46 * a, z: -24 * a }, 右腕: { x: -46 * a, z: 24 * a },
        左ひじ: { x: -105 * a, z: -40 * a }, 右ひじ: { x: -105 * a, z: 40 * a },
        左手首: { z: -10 * a }, 右手首: { z: 10 * a },
      };
    },
  },
};

export class AvatarViewer {
  constructor(canvas, callbacks = {}, env = {}) {
    this.canvas = canvas;
    this.cb = callbacks; // onProgress, onModelLoaded, onModelError, onMotionStart, onMotionEnd, onNotice, onPerfSample
    // 性能档位（main.js 探测 GPU 后通过 setPerformance 覆盖；默认值=均衡档）
    this.perf = {
      tier: 'balanced', fps: 60, dprCap: 2, adaptive: true, pauseWhenHidden: true,
      anisotropy: 4, particles: 44, minScale: 0.65,
      ...(env.initialPerf || {}),
    };
    this._perfScale = 1;      // 自适应内部渲染分辨率倍率（minScale–1，作用于 setPixelRatio）
    this._perfWinStart = 0;   // FPS 统计窗口起点
    this._perfFrames = 0;
    this._perfGoodWins = 0;   // 连续高帧率窗口数（回升分辨率用）
    this._perfWarmup = 2;     // 换档 / resize / 模型加载后的忽略窗口数
    this._frameNextAt = 0;    // 帧率上限：下一帧最早允许渲染的时间戳
    this._hiddenSkipped = false;
    this._glRenderer = '';
    this._rafWinStart = 0;    // 原始 rAF 频率统计窗口（用于识别 30Hz 远程桌面 / 低刷新率屏幕）
    this._rafTicks = 0;
    this._displayHz = 0;      // 估算的屏幕刷新率（吸附到 30/48/60/75/90/120/144/240 等常见值）
    this.mesh = null;
    this.mixer = null;
    this.helper = null;
    this.modelRoot = new THREE.Group();
    // 拆包 .blend 导入的场景（GLB）：独立于角色的背景场景，可显示/隐藏/缩放
    this.sceneRoot = new THREE.Group();
    this.sceneRoot.name = 'importedSceneRoot';
    this.scenePivot = null;
    this.sceneObject = null;
    this.sceneLoader = new GLTFLoader();
    this._sceneToken = 0;
    this._sceneStats = { meshes: 0, triangles: 0 };
    this.sceneState = { url: '', name: '', visible: true, scale: 1, loading: false, error: '' };
    this.clipCache = new Map();
    this.motions = [];
    this.idleMotionName = '';
    this.idleAction = null;
    this.idleClipName = '';
    this.oneShot = null;          // VMD 一次性动作的 AnimationAction
    this.procMotion = null;       // 程序化内置动作 { name, def, t }
    this.currentMotion = '';
    this.emotionMap = {};
    this.emotionMorph = new Map();
    this.blinkIdx = -1;
    this.lipIdx = [-1, -1, -1, -1, -1];
    this.morphNames = [];
    this.modelHeight = 20;
    this.modelScale = 1;
    this.time = 0;
    this.pointer = { x: 0, y: 0 };
    // 摄像头跟随的注视覆盖（摄像头检测到人时由外部设置 { x, y } ∈ [-1,1]；null = 回到鼠标跟随）
    this.gazeOverride = null;
    this.headBone = null;
    this.upperBone = null;
    this.eyeBones = [];           // 眼球骨骼（左目/右目，或单根 両目）
    this._eyeQ = { x: 0, y: 0 };
    this._eyeMicroT = 0;
    this._eyeMicro = { x: 0, y: 0 };
    this._bones = new Map();      // 骨骼名 → Bone
    this.morphNameByIndex = {};   // morphTargetInfluences 下标 → morph 名（Object.keys 顺序与下标不一定一致）
    this.relax = new Map();       // 放松姿态：骨骼名 → { x, y, z }
    this._oneShotAnimatedBones = new Set();
    this._idleWeight = 0;
    this.materials = [];
    this.materialNames = [];
    this.keys = new Set();
    this._rootBase = new THREE.Vector3();
    this._headQ = { x: 0, y: 0 };
    this._dq = new THREE.Quaternion();
    this._tmpQ1 = new THREE.Quaternion();
    this._tmpV1 = new THREE.Vector3();
    this._tmpV2 = new THREE.Vector3();
    this._tmpV3 = new THREE.Vector3();
    this._tmpBox = new THREE.Box3();
    this.options = {
      scale: 1, autoBlink: true, headFollow: true, eyeFollow: true, textLipSync: true,
      headPat: true, // 摸摸头：对着头发按住左键左右拖动 → 头部随鼠标轻摆 + 开心表情
      autoRotate: false, lipSensitivity: 1, naturalIdle: true,
    };
    // 摸摸头互动状态：active=正在按住头发拖动；sway=平滑后的头部摆动量(-1..1)；turns=左右来回摸了几次
    this.pet = { active: false, hover: false, startX: 0, lastX: 0, rub: 0, turns: 0, lastDir: 0, target: 0, sway: 0 };
    this._raycaster = new THREE.Raycaster();
    this.lip = { target: 0, level: 0, weights: [0, 0, 0, 0, 0], vowel: 0, nextVowelAt: 0, step: 0, speaking: false };
    // 字对口型时间轴：active 时由文本 + 音频进度驱动口型；free=true 表示无音频、按估算语速自动推进（TTS 关闭时）
    this.textLip = { active: false, free: false, text: '', slots: [], total: 0, duration: 0, pos: 0, freeT: 0, idx: -1, viseme: -1, env: 0, estRate: 0.19 };
    this.blink = { value: 0, phase: 'idle', t: 0, nextAt: 2.5 };
    this.emotion = { idx: -1, value: 0, target: 0, holdUntil: 0 };
    this.emotionFade = [];
    this._disposed = false;
    this._initScene();
    this._loop = this._loop.bind(this);
    this.renderer.setAnimationLoop(this._loop);
  }

  // ------------------------------------------------------------ 场景初始化
  _initScene() {
    // 抗锯齿按档位决定（老设备省电档关闭，NVIDIA/高画质/均衡开启）；powerPreference 让浏览器优先选高性能独显
    const renderer = new THREE.WebGLRenderer({
      canvas: this.canvas,
      antialias: this.perf.antialias !== false,
      alpha: true,
      powerPreference: 'high-performance',
    });
    renderer.setClearColor(0x000000, 0);
    renderer.outputColorSpace = THREE.SRGBColorSpace;
    this.renderer = renderer;
    try {
      const gl = renderer.getContext();
      const dbg = gl.getExtension('WEBGL_debug_renderer_info');
      this._glRenderer = String(dbg ? gl.getParameter(dbg.UNMASKED_RENDERER_WEBGL) : gl.getParameter(gl.RENDERER) || '');
    } catch {}

    const scene = new THREE.Scene();
    this.scene = scene;
    this.modelRoot.name = 'modelRoot';
    scene.add(this.modelRoot);
    scene.add(this.sceneRoot);

    this.camera = new THREE.PerspectiveCamera(28, 16 / 9, 0.05, 4000);
    this.camera.position.set(0, 12, 55);

    const hemi = new THREE.HemisphereLight(0xdce9ff, 0x4a3b6b, 1.35);
    scene.add(hemi);
    const key = new THREE.DirectionalLight(0xffffff, 2.1);
    key.position.set(10, 26, 22);
    scene.add(key);
    const rim = new THREE.DirectionalLight(0x7fb4ff, 1.3);
    rim.position.set(-16, 12, -14);
    scene.add(rim);
    const fill = new THREE.DirectionalLight(0xffc9e0, 0.55);
    fill.position.set(-8, 6, 18);
    scene.add(fill);

    // 地面柔光
    const glowCanvas = document.createElement('canvas');
    glowCanvas.width = 256; glowCanvas.height = 256;
    const g = glowCanvas.getContext('2d');
    const grad = g.createRadialGradient(128, 128, 6, 128, 128, 128);
    grad.addColorStop(0, 'rgba(150, 190, 255, 0.85)');
    grad.addColorStop(0.45, 'rgba(110, 140, 255, 0.28)');
    grad.addColorStop(1, 'rgba(90, 110, 255, 0)');
    g.fillStyle = grad; g.fillRect(0, 0, 256, 256);
    const glowTex = new THREE.CanvasTexture(glowCanvas);
    glowTex.colorSpace = THREE.SRGBColorSpace;
    const ground = new THREE.Mesh(
      new THREE.PlaneGeometry(1, 1),
      new THREE.MeshBasicMaterial({ map: glowTex, transparent: true, opacity: 0.55, depthWrite: false }),
    );
    ground.rotation.x = -Math.PI / 2;
    ground.position.y = 0.02;
    ground.name = 'groundGlow';
    this.ground = ground;
    scene.add(ground);

    // 漂浮粒子（数量由性能档位决定：NVIDIA 全部 70 颗，老设备只保留 14 颗）
    const PARTICLES_TOTAL = 70;
    const pos = new Float32Array(PARTICLES_TOTAL * 3);
    for (let i = 0; i < PARTICLES_TOTAL; i++) {
      const r = 14 + Math.random() * 26;
      const a = Math.random() * Math.PI * 2;
      pos[i * 3] = Math.cos(a) * r;
      pos[i * 3 + 1] = 1 + Math.random() * 30;
      pos[i * 3 + 2] = Math.sin(a) * r - 8;
    }
    this._particlesTotal = PARTICLES_TOTAL;
    const pgeo = new THREE.BufferGeometry();
    pgeo.setAttribute('position', new THREE.BufferAttribute(pos, 3));
    const pmat = new THREE.PointsMaterial({ color: 0x9fc6ff, size: 0.32, transparent: true, opacity: 0.75, depthWrite: false, blending: THREE.AdditiveBlending, sizeAttenuation: true });
    this.particles = new THREE.Points(pgeo, pmat);
    this._applyParticleBudget();
    scene.add(this.particles);

    // 自由镜头：左键旋转、中键/右键平移（按住 Shift + 中键拖动=横移）、滚轮缩放，WASD/QE 自由移动
    const controls = new OrbitControls(this.camera, this.canvas);
    controls.enableDamping = true;
    controls.dampingFactor = 0.08;
    controls.enablePan = true;
    controls.screenSpacePanning = true;
    controls.rotateSpeed = 0.55;
    controls.zoomSpeed = 0.8;
    controls.panSpeed = 0.9;
    controls.autoRotateSpeed = 1.1;
    controls.target.set(0, 10, 0);
    controls.minDistance = 0.5;
    controls.maxDistance = 2000;
    controls.minPolarAngle = Math.PI * 0.02;
    controls.maxPolarAngle = Math.PI * 0.98;
    controls.mouseButtons = { LEFT: THREE.MOUSE.ROTATE, MIDDLE: THREE.MOUSE.PAN, RIGHT: THREE.MOUSE.PAN };
    controls.touches = { ONE: THREE.TOUCH.ROTATE, TWO: THREE.TOUCH.DOLLY_PAN };
    this.controls = controls;

    this.clock = new THREE.Clock();
    this.resize();

    this.canvas.addEventListener('pointermove', (e) => {
      const r = this.canvas.getBoundingClientRect();
      if (!r.width || !r.height) return;
      this.pointer.x = clamp(((e.clientX - r.left) / r.width) * 2 - 1, -1, 1);
      this.pointer.y = clamp(((e.clientY - r.top) / r.height) * 2 - 1, -1, 1);
    });
    this.canvas.addEventListener('pointerleave', () => {
      this.pointer.x = 0; this.pointer.y = 0;
      if (!this.pet.active && this.pet.hover) { this.pet.hover = false; this.canvas.style.cursor = ''; }
    });

    // 键盘自由移动镜头（WASD 前后左右 · E 上升 / Q 下降 · Shift 加速）
    const MOVE_KEYS = new Set(['w', 'a', 's', 'd', 'q', 'e', 'arrowup', 'arrowdown', 'arrowleft', 'arrowright']);
    this._onKeyDown = (e) => {
      if (e.ctrlKey || e.metaKey || e.altKey) return;
      const t = e.target;
      const tag = String((t && t.tagName) || '').toLowerCase();
      if (tag === 'input' || tag === 'textarea' || tag === 'select' || (t && t.isContentEditable)) return;
      if (document.querySelector('#settings:not(.hidden)')) return;
      const k = String(e.key || '').toLowerCase();
      if (k === 'shift') { this.keys.add('shift'); return; }
      if (MOVE_KEYS.has(k)) {
        this.keys.add(k);
        if (k.startsWith('arrow')) e.preventDefault();
      }
    };
    this._onKeyUp = (e) => {
      const k = String(e.key || '').toLowerCase();
      if (k === 'shift') this.keys.delete('shift');
      else this.keys.delete(k);
    };
    this._onBlur = () => this.keys.clear();
    window.addEventListener('keydown', this._onKeyDown);
    window.addEventListener('keyup', this._onKeyUp);
    window.addEventListener('blur', this._onBlur);

    // Shift + 鼠标中键拖动：自定义平移（含横向移动视角）。OrbitControls r169 默认把 Shift+中键当旋转，这里在捕获阶段拦截并自己平移。
    this._shiftPan = null;
    this._onShiftPanDown = (e) => {
      if (e.button !== 1 || !e.shiftKey || e.target !== this.canvas) return;
      e.preventDefault();
      e.stopPropagation();
      this._shiftPan = { lastX: e.clientX, lastY: e.clientY };
      this.canvas.style.cursor = 'move';
    };
    this._onShiftPanMove = (e) => {
      const sp = this._shiftPan;
      if (!sp) return;
      e.preventDefault();
      const dx = e.clientX - sp.lastX;
      const dy = e.clientY - sp.lastY;
      sp.lastX = e.clientX; sp.lastY = e.clientY;
      this._panCameraByPixels(dx, dy);
    };
    this._onShiftPanUp = (e) => {
      if (!this._shiftPan) return;
      if (e && e.type === 'pointerup' && e.button !== 1) return;
      this._shiftPan = null;
      this.canvas.style.cursor = '';
    };
    window.addEventListener('pointerdown', this._onShiftPanDown, true);
    window.addEventListener('pointermove', this._onShiftPanMove, true);
    window.addEventListener('pointerup', this._onShiftPanUp, true);
    window.addEventListener('blur', this._onShiftPanUp);
    this._onCtxMenu = (e) => e.preventDefault();
    this.canvas.addEventListener('contextmenu', this._onCtxMenu);

    // 摸摸头互动（捕获阶段拦截左键）：对着头发按住左键左右横拉 → 头部随鼠标轻摆 + 开心表情，期间不转镜头
    this._onPetDown = (e) => {
      if (e.button !== 0 || !this.options.headPat || e.target !== this.canvas) return;
      if (!this._isHeadArea(e.clientX, e.clientY, true)) return;
      e.preventDefault();
      e.stopPropagation();
      const P = this.pet;
      P.active = true; P.startX = e.clientX; P.lastX = e.clientX;
      P.rub = 0; P.turns = 0; P.lastDir = 0; P.target = 0;
      this.canvas.style.cursor = 'grabbing';
      this._patReact('start', e.clientX, e.clientY);
    };
    this._onPetMove = (e) => {
      const P = this.pet;
      if (P.active) {
        const r = this.canvas.getBoundingClientRect();
        const dx = e.clientX - P.lastX;
        P.lastX = e.clientX;
        const span = Math.max(80, r.width * 0.18);
        P.target = clamp((e.clientX - P.startX) / span, -1, 1);
        P.rub += Math.abs(dx);
        const dir = dx > 0 ? 1 : dx < 0 ? -1 : 0;
        if (dir) {
          // 方向反转且累计横移够长 = 一次“左右横拉”来回
          if (P.lastDir && dir !== P.lastDir && P.rub >= 16) {
            P.turns += 1; P.rub = 0;
            this._patReact('rub', e.clientX, e.clientY);
          }
          P.lastDir = dir;
        }
        // 拖动期间也要持续更新鼠标指向（眼睛会看着手的位置）
        this.pointer.x = clamp(((e.clientX - r.left) / r.width) * 2 - 1, -1, 1);
        this.pointer.y = clamp(((e.clientY - r.top) / r.height) * 2 - 1, -1, 1);
        return;
      }
      if (!this.options.headPat || this._shiftPan) return;
      if (e.target === this.canvas) {
        const over = this._isHeadArea(e.clientX, e.clientY, false);
        if (over !== P.hover) { P.hover = over; this.canvas.style.cursor = over ? 'grab' : ''; }
      } else if (P.hover) {
        P.hover = false;
        this.canvas.style.cursor = '';
      }
    };
    this._onPetUp = (e) => {
      const P = this.pet;
      if (!P.active) return;
      if (e && e.type === 'pointerup' && e.button !== 0) return;
      P.active = false; P.target = 0; P.rub = 0;
      this.canvas.style.cursor = P.hover ? 'grab' : '';
      this.cb.onHeadPat?.({ phase: 'end', turns: P.turns });
    };
    window.addEventListener('pointerdown', this._onPetDown, true);
    window.addEventListener('pointermove', this._onPetMove, true);
    window.addEventListener('pointerup', this._onPetUp, true);
    window.addEventListener('pointercancel', this._onPetUp, true);
    window.addEventListener('blur', this._onPetUp);

    if (typeof ResizeObserver !== 'undefined') {
      this._ro = new ResizeObserver(() => this.resize());
      this._ro.observe(this.canvas);
    }
    window.addEventListener('resize', () => this.resize());
  }

  resize() {
    const w = this.canvas.clientWidth || this.canvas.parentElement?.clientWidth || 960;
    const h = this.canvas.clientHeight || this.canvas.parentElement?.clientHeight || 540;
    if (w === 0 || h === 0) return;
    const dpr = this._effectiveDpr();
    // 尺寸与像素比都没变时不重复 setSize（避免每次预览设置都重建绘制缓冲导致闪烁）
    if (this._lastSize && this._lastSize.w === w && this._lastSize.h === h && this._lastSize.dpr === dpr) return;
    this._lastSize = { w, h, dpr };
    this.renderer.setPixelRatio(dpr);
    this.renderer.setSize(w, h, false);
    this.camera.aspect = w / h;
    this.camera.updateProjectionMatrix();
    this._frameNextAt = 0;
    this._perfWarmup = Math.max(this._perfWarmup, 2);
  }

  // ------------------------------------------------------------ 性能档位（新老设备 / NVIDIA 独显）
  /** 当前实际使用的像素比 = min(设备像素比, dprCap) × 自适应分辨率倍率 */
  _effectiveDpr() {
    const native = (typeof window !== 'undefined' && window.devicePixelRatio) || 1;
    const cap = Math.max(0.5, Number(this.perf.dprCap) || 2);
    const base = Math.min(native, cap);
    const minScale = Math.max(0.4, Number(this.perf.minScale) || 0.6);
    const scale = Math.max(minScale, Math.min(1, this._perfScale || 1));
    return Math.max(0.5, Math.round(base * scale * 100) / 100);
  }

  /** main.js 读取配置 / 用户修改「性能」面板时调用；resetScale=true 时自适应倍率回到 1.0 */
  setPerformance(profile = {}, { resetScale = true } = {}) {
    if (!profile || !this.renderer) return;
    const prevTier = this.perf.tier;
    const prevFps = this.perf.fps;
    const prevAniso = this.perf.anisotropy;
    const prevParticles = this.perf.particles;
    this.perf = { ...this.perf, ...profile };
    if (resetScale || prevTier !== this.perf.tier) this._perfScale = 1;
    if (prevParticles !== this.perf.particles) this._applyParticleBudget();
    if (prevAniso !== this.perf.anisotropy) this._applyAnisotropy();
    if (resetScale || prevTier !== this.perf.tier || prevFps !== this.perf.fps) { this._frameNextAt = 0; this._resetPerfWindow(); }
    this.resize();
    try { document.documentElement.dataset.perf = this.perf.tier; } catch {}
  }

  _resetPerfWindow() {
    this._perfWinStart = 0;
    this._perfFrames = 0;
    this._perfGoodWins = 0;
    this._perfWarmup = 2;
  }

  /** 把实测 rAF 频率吸附到常见屏幕刷新率（20/24/30/48/50/60/75/90/100/120/144/165/240），否则取整 */
  _snapHz(hz) {
    const common = [20, 24, 30, 48, 50, 60, 75, 90, 100, 120, 144, 165, 240];
    let best = Math.round(hz);
    let bestDiff = Infinity;
    for (const c of common) {
      const diff = Math.abs(hz - c) / c;
      if (diff < bestDiff) { bestDiff = diff; best = c; }
    }
    return bestDiff <= 0.12 ? best : Math.round(hz);
  }

  _applyParticleBudget() {
    if (!this.particles) return;
    const total = this._particlesTotal || 70;
    const n = Math.max(0, Math.min(total, Math.round(Number(this.perf.particles) || total)));
    this.particles.geometry.setDrawRange(0, n);
    this.particles.visible = n > 0;
  }

  /** 各向异性过滤（NVIDIA 档最高 16×，纹理斜视更清晰；老设备 1× 关闭） */
  _applyAnisotropy() {
    if (!this.renderer) return;
    const want = Math.max(1, Math.min(16, Number(this.perf.anisotropy) || 1));
    const max = this.renderer.capabilities?.getMaxAnisotropy?.() || 1;
    const aniso = Math.min(want, max);
    const applyMats = (mats) => {
      for (const m of mats) {
        if (!m) continue;
        for (const k of Object.keys(m)) {
          const v = m[k];
          if (v && v.isTexture && v.anisotropy !== aniso) {
            v.anisotropy = aniso;
            v.needsUpdate = true;
          }
        }
      }
    };
    applyMats(this.materials || []);
    if (this.sceneRoot) {
      this.sceneRoot.traverse((o) => {
        if (o.isMesh && o.material) applyMats(Array.isArray(o.material) ? o.material : [o.material]);
      });
    }
  }

  getPerfInfo() {
    return {
      tier: this.perf.tier,
      fps: this.perf.fps,
      fpsAuto: this.perf.fpsAuto !== false,
      dprCap: this.perf.dprCap,
      dprAuto: this.perf.dprAuto !== false,
      scale: Math.round((this._perfScale || 1) * 100) / 100,
      effectiveDpr: this._effectiveDpr(),
      pixelSize: this.renderer?.getDrawingBufferSize ? (() => { const v = this.renderer.getDrawingBufferSize(new THREE.Vector2()); return [v.x, v.y]; })() : [0, 0],
      adaptive: this.perf.adaptive !== false,
      pauseWhenHidden: this.perf.pauseWhenHidden !== false,
      displayHz: this._displayHz || 0,
      anisotropy: this.perf.anisotropy,
      particles: this.particles?.geometry?.drawRange?.count ?? 0,
      renderer: this._glRenderer || '',
    };
  }

  /** 按屏幕像素平移镜头（相机与目标点一起移动）：dx 向右为正，dy 向下为正 */
  _panCameraByPixels(dx, dy) {
    const c = this.controls;
    if (!c) return;
    const cam = this.camera;
    const h = this.canvas.clientHeight || 600;
    const dist = cam.position.distanceTo(c.target);
    const worldPerPx = (2 * dist * Math.tan((cam.fov * DEG) / 2)) / h;
    const right = this._tmpV1.setFromMatrixColumn(cam.matrixWorld, 0).normalize();
    const up = this._tmpV2.setFromMatrixColumn(cam.matrixWorld, 1).normalize();
    // 向右拖动鼠标 → 视野向右平移；向下拖动 → 视野向上平移
    this._tmpV3.set(0, 0, 0).addScaledVector(right, -dx * worldPerPx).addScaledVector(up, dy * worldPerPx);
    cam.position.add(this._tmpV3);
    c.target.add(this._tmpV3);
    cam.updateMatrixWorld();
  }

  /** 头部/头发在屏幕上的投影信息（摸摸头命中检测用） */
  _headScreenInfo(clientX, clientY) {
    if (!this.mesh || !this.headBone) return null;
    const r = this.canvas.getBoundingClientRect();
    if (!r.width || !r.height) return null;
    const H = Math.max(0.01, this.modelHeight * this.modelRoot.scale.x);
    const headW = this.headBone.getWorldPosition(this._tmpV1);
    // “头发/脑袋”球心：頭骨骼略上方
    const cx = headW.x, cy = headW.y + H * 0.04, cz = headW.z;
    const ndc = this._tmpV3.set(cx, cy, cz).project(this.camera);
    if (ndc.z < -1 || ndc.z > 1) return null;
    const px = r.left + (ndc.x * 0.5 + 0.5) * r.width;
    const py = r.top + (-ndc.y * 0.5 + 0.5) * r.height;
    const dist = this.camera.position.distanceTo(this._tmpV2.set(cx, cy, cz));
    const worldPerPx = (2 * dist * Math.tan((this.camera.fov * DEG) / 2)) / r.height;
    if (!(worldPerPx > 0)) return null;
    const radiusPx = (H * 0.115) / worldPerPx; // 头部+头发在屏幕上的近似半径（像素）
    const d = Math.hypot(clientX - px, clientY - py);
    return { px, py, radiusPx, d, cx, cy, cz, H, rect: r };
  }

  /**
   * 摸摸头命中区域：在「頭」骨骼局部空间里预计算一个包住头发/脑袋的球（球心 + 26 个表面采样点）。
   * 之后无论头怎么转、镜头怎么动，都直接随頭骨骼矩阵变换即可做屏幕包围盒 / 射线检测。
   */
  _initHeadPetAnchor() {
    this._petAnchor = null;
    if (!this.headBone) return;
    const b = this.headBone;
    const sc = this.modelRoot.scale.x || 1;
    const H = Math.max(0.01, this.modelHeight);
    const Rmodel = H * PET_RADIUS; // 模型单位下的半径
    b.updateWorldMatrix(true, false);
    const hw = b.getWorldPosition(new THREE.Vector3());
    const centerW = new THREE.Vector3(hw.x, hw.y + H * PET_CENTER_OFFSET * sc, hw.z);
    const centerLocal = b.worldToLocal(centerW.clone());
    // 24 个均匀分布的球面采样点（供屏幕包围盒快速判定）
    const ptsLocal = [];
    for (let i = 0; i < 4; i++) {
      for (let j = 0; j < 6; j++) {
        const phi = Math.acos(1 - 2 * ((i + 0.5) / 4));
        const theta = (j / 6) * Math.PI * 2 + (i % 2) * 0.52;
        const d = new THREE.Vector3(Math.sin(phi) * Math.cos(theta), Math.cos(phi), Math.sin(phi) * Math.sin(theta));
        ptsLocal.push(b.worldToLocal(centerW.clone().addScaledVector(d, Rmodel * sc)));
      }
    }
    this._petAnchor = { centerLocal, ptsLocal, Rmodel };
    this._petSphere = new THREE.Sphere();
  }

  /**
   * 鼠标是否落在头发/头部区域。
   * 先用 24 个采样点的屏幕包围盒快速排除；precise=true 时再做「射线 × 头部球」预检和模型网格射线检测，
   * 保证点到空白处/身体时不会误触发摸头（仍然交给 OrbitControls 旋转镜头）。
   */
  _isHeadArea(clientX, clientY, precise = false) {
    const A = this._petAnchor;
    const b = this.headBone;
    if (!this.mesh || !b || !A) return false;
    const r = this.canvas.getBoundingClientRect();
    if (!r.width || !r.height) return false;
    b.updateWorldMatrix(true, false);
    const mw = b.matrixWorld;
    // 1) 屏幕包围盒
    let minX = Infinity, maxX = -Infinity, minY = Infinity, maxY = -Infinity;
    for (const lp of A.ptsLocal) {
      const p = this._tmpV1.copy(lp).applyMatrix4(mw).project(this.camera);
      if (p.z < -1 || p.z > 1) continue;
      const sx = r.left + (p.x * 0.5 + 0.5) * r.width;
      const sy = r.top + (-p.y * 0.5 + 0.5) * r.height;
      if (sx < minX) minX = sx; if (sx > maxX) maxX = sx;
      if (sy < minY) minY = sy; if (sy > maxY) maxY = sy;
    }
    if (!Number.isFinite(minX)) return false;
    const pad = Math.max(6, (maxX - minX) * 0.06);
    if (clientX < minX - pad || clientX > maxX + pad || clientY < minY - pad || clientY > maxY + pad) return false;
    if (!precise) return true;
    // 2) 射线 × 头部球（便宜）
    const ndc = new THREE.Vector2(((clientX - r.left) / r.width) * 2 - 1, -((clientY - r.top) / r.height) * 2 + 1);
    this._raycaster.setFromCamera(ndc, this.camera);
    const cW = this._tmpV2.copy(A.centerLocal).applyMatrix4(mw);
    const R = A.Rmodel * (this.modelRoot.scale.x || 1);
    this._petSphere.center.copy(cW);
    this._petSphere.radius = R;
    if (!this._raycaster.ray.intersectSphere(this._petSphere, this._tmpV3)) return false;
    // 3) 精确：射线打到模型表面，且命中点在头部球内（头发/脸）；打在空白处则不算
    try {
      const hits = this._raycaster.intersectObject(this.mesh, false);
      if (hits && hits.length) {
        const rr = R * 1.06;
        return hits[0].point.distanceToSquared(cW) <= rr * rr;
      }
    } catch { /* 射线异常按不命中处理 */ }
    return false;
  }

  /** 摸摸头反馈：触发开心表情并延长保持时间，同时通知外部（飘爱心等） */
  _patReact(phase, clientX, clientY) {
    if (this.mesh) {
      const idx = this.emotionMorph.get('happy');
      if (idx !== undefined && idx >= 0) {
        if (this.emotion.idx !== idx || this.emotion.target < 1) this.setEmotion('happy', { silent: true });
        this.emotion.holdUntil = Math.max(this.emotion.holdUntil, this.time + 1.8);
      }
    }
    this.cb.onHeadPat?.({ phase, turns: this.pet.turns, clientX, clientY });
  }

  // ------------------------------------------------------------ 配置
  setOptions(opts = {}) {
    const scaleChanged = 'scale' in opts && Number(opts.scale) !== Number(this.options.scale);
    Object.assign(this.options, opts);
    if (this.controls) this.controls.autoRotate = Boolean(this.options.autoRotate);
    if (this.mesh) {
      this.modelRoot.scale.setScalar(this._worldScale());
    }
    this._updateGround();
    if (scaleChanged && this.sceneObject) this._layoutScene();
  }

  /** 摄像头跟随：设置注视覆盖（x,y ∈ [-1,1]，正 x = 画面右侧，正 y = 下方，与鼠标坐标一致）；传 null 回到鼠标跟随 */
  setGazeOverride(x, y) {
    if (x == null || y == null || !Number.isFinite(x) || !Number.isFinite(y)) { this.gazeOverride = null; return; }
    const cx = Math.max(-1, Math.min(1, x));
    const cy = Math.max(-1, Math.min(1, y));
    if (this.gazeOverride) { this.gazeOverride.x = cx; this.gazeOverride.y = cy; } else this.gazeOverride = { x: cx, y: cy };
  }

  clearGazeOverride() { this.gazeOverride = null; }

  setEmotionMap(map) {
    this.emotionMap = map || {};
    this._resolveMorphs();
  }

  /** 设置可用 VMD 动作列表：[{name, url, rel}] */
  setMotions(list) {
    this.motions = Array.isArray(list) ? list : [];
    this._autoPickIdle();
  }

  setIdleMotion(name) {
    this.idleMotionName = name || '';
    this._autoPickIdle(true);
  }

  _autoPickIdle(force = false) {
    if (!this.mesh) return;
    // 只在用户显式指定了待机 VMD（设置里的「待机动作」或动作库里的「↻ 设为待机」）时循环播放 VMD；
    // 未指定时只使用内置程序化自然待机（呼吸 / 微动 / 手臂自然下垂），不再按文件名猜测。
    const target = this.idleMotionName ? this._findMotion(this.idleMotionName) : null;
    if (!target) {
      if (this.idleAction) { try { this.idleAction.stop(); } catch {} }
      this.idleAction = null;
      this.idleClipName = '';
      return;
    }
    if (!force && this.idleClipName === target.name) return;
    this._loadIdle(target);
  }

  _worldScale() {
    const auto = (this.modelHeight > 0 && (this.modelHeight < 6 || this.modelHeight > 60)) ? 20 / this.modelHeight : 1;
    return auto * (Number(this.options.scale) || 1);
  }

  // ------------------------------------------------------------ 模型加载
  async loadModel(url, { name = '' } = {}) {
    if (this._loading) { this._loadingToken = (this._loadingToken || 0) + 1; }
    const token = (this._loadingToken = (this._loadingToken || 0) + 1);
    this._clearModel();
    this.cb.onProgress?.({ phase: 'start', loaded: 0, total: 0, url });
    const loader = new MMDLoader();
    const mesh = await new Promise((resolve, reject) => {
      loader.load(
        url,
        (m) => resolve(m),
        (ev) => { if (token === this._loadingToken) this.cb.onProgress?.({ phase: 'loading', loaded: ev?.loaded || 0, total: ev?.total || 0, url }); },
        (err) => reject(new Error('模型加载失败：' + (err?.message || err || '未知错误'))),
      );
    });
    if (token !== this._loadingToken) return null;
    const info = this._setupModel(mesh, { url, name });
    this.cb.onModelLoaded?.(info);
    return info;
  }

  _setupModel(mesh, { url, name }) {
    if (!mesh || !mesh.isSkinnedMesh) {
      throw new Error('该文件不是有效的 PMX/PMD 蒙皮模型');
    }
    mesh.frustumCulled = false;
    mesh.name = mesh.name || 'avatar';
    if (Array.isArray(mesh.material)) {
      for (const m of mesh.material) { if (m) { m.transparent = false; } }
    }

    // 居中与高度
    mesh.geometry.computeBoundingBox();
    const box = mesh.geometry.boundingBox.clone();
    const size = new THREE.Vector3(); box.getSize(size);
    const center = new THREE.Vector3(); box.getCenter(center);
    mesh.position.x -= center.x;
    mesh.position.z -= center.z;
    mesh.position.y -= box.min.y;
    this.modelHeight = Math.max(0.01, size.y);
    this.mesh = mesh;
    this.modelUrl = url;
    this.modelName = name;
    this.modelRoot.add(mesh);
    this.modelRoot.position.set(0, 0, 0);
    this._rootBase.set(0, 0, 0);
    this.modelRoot.scale.setScalar(this._worldScale());

    // 材质列表（供「材质显隐」面板使用）
    const mats = Array.isArray(mesh.material) ? mesh.material : (mesh.material ? [mesh.material] : []);
    this.materials = mats.map((m) => m || null);
    this.materialNames = mats.map((m, i) => {
      const nm = m && m.name ? String(m.name).trim() : '';
      return nm || `材质 ${i + 1}`;
    });

    // 动画管线（helper 负责 IK / 付与；mixer 由我们控制动作切换；每帧在 mixer 之后、IK/grant 之前注入程序化姿态）
    this.helper = new MMDAnimationHelper({ sync: false });
    const emptyClip = new THREE.AnimationClip('__empty__', 0, []);
    this.helper.add(mesh, { animation: emptyClip, physics: false });
    this.mixer = this.helper.objects.get(mesh).mixer;
    this.mixer.addEventListener('finished', (e) => {
      if (this.oneShot && e.action === this.oneShot) {
        const finishedName = this.currentMotion;
        try { this.oneShot.fadeOut(0.25); } catch {}
        this.oneShot = null;
        this._oneShotAnimatedBones.clear();
        this.currentMotion = '';
        this._startIdle(0.25);
        this.cb.onMotionEnd?.({ name: finishedName });
      }
    });

    // 骨骼索引
    this._bones = new Map();
    this.headBone = null;
    this.upperBone = null;
    for (const bone of mesh.skeleton?.bones || []) {
      if (!this._bones.has(bone.name)) this._bones.set(bone.name, bone);
      if (!this.headBone && HEAD_BONE_NAMES.some((n) => bone.name === n || bone.name.toLowerCase() === n.toLowerCase())) this.headBone = bone;
      if (!this.upperBone && UPPER_BONE_NAMES.some((n) => bone.name === n || bone.name.toLowerCase() === n.toLowerCase())) this.upperBone = bone;
    }
    // 眼球骨骼识别：左右分开优先，其次单根控制骨
    const eyeBones = mesh.skeleton?.bones || [];
    const findBone = (cands) => {
      for (const cand of cands) {
        const c = cand.toLowerCase();
        const hit = eyeBones.find((b) => String(b.name || '').toLowerCase() === c);
        if (hit) return hit;
      }
      return null;
    };
    this.eyeBones = [];
    const eyeL = findBone(EYE_LEFT_BONE_NAMES);
    const eyeR = findBone(EYE_RIGHT_BONE_NAMES);
    if (eyeL || eyeR) {
      if (eyeL) this.eyeBones.push(eyeL);
      if (eyeR) this.eyeBones.push(eyeR);
    } else {
      const eyeBoth = findBone(EYE_BOTH_BONE_NAMES);
      if (eyeBoth) this.eyeBones.push(eyeBoth);
    }
    this._eyeQ = { x: 0, y: 0 };
    this._eyeMicro = { x: 0, y: 0 };
    this._eyeMicroT = 0;
    this._initHeadPetAnchor();
    this._computeRelaxPose();

    // Morph 解析
    this.morphDict = mesh.morphTargetDictionary || {};
    this.morphNames = Object.keys(this.morphDict);
    this.morphNameByIndex = {};
    for (const [nm, i] of Object.entries(this.morphDict)) this.morphNameByIndex[i] = nm;
    this._resolveMorphs();

    // 状态复位
    this.clipCache.clear();
    this.idleAction = null;
    this.idleClipName = '';
    this.oneShot = null;
    this.procMotion = null;
    this.currentMotion = '';
    this._oneShotAnimatedBones.clear();
    this._idleWeight = 0;
    this.emotion = { idx: -1, value: 0, target: 0, holdUntil: 0 };
    this.emotionFade = [];
    this.blink = { value: 0, phase: 'idle', t: 0, nextAt: this.time + 2.0 };
    this.lip.weights = [0, 0, 0, 0, 0];
    this.lip.level = 0;
    this.lip.target = 0;
    this.lip.speaking = false;
    this.textLip = { active: false, free: false, text: '', slots: [], total: 0, duration: 0, pos: 0, freeT: 0, idx: -1, viseme: -1, env: 0, estRate: 0.19 };

    this.frameModel();
    this._updateGround();
    this._autoPickIdle(true);
    // 按当前性能档位设置纹理各向异性过滤，并预编译着色器（避免首次渲染 / 首次切表情时卡一下）
    this._applyAnisotropy();
    try { this.renderer.compile(this.scene, this.camera); } catch {}
    this._resetPerfWindow();

    return {
      name: name || url.split('/').pop(),
      url,
      height: this.modelHeight,
      morphs: this.morphNames,
      bones: (mesh.skeleton?.bones || []).map((b) => b.name),
      boneCount: mesh.skeleton?.bones?.length || 0,
      materials: this.materialNames.slice(),
      lips: LIP_CANDIDATES.map((_, i) => (this.lipIdx[i] >= 0 ? (this.morphNameByIndex[this.lipIdx[i]] ?? this.morphNames[this.lipIdx[i]]) : null)),
      blink: this.blinkIdx >= 0 ? (this.morphNameByIndex[this.blinkIdx] ?? this.morphNames[this.blinkIdx]) : null,
      eyes: this.eyeBones.map((b) => b.name),
      emotions: Object.fromEntries([...this.emotionMorph.entries()].map(([k, v]) => [k, v >= 0 ? (this.morphNameByIndex[v] ?? this.morphNames[v]) : null])),
    };
  }

  /**
   * 计算「放松姿态」基础量：把常见 A/T-pose 模型的上臂自然垂到身体两侧，手肘微屈。
   * 通过骨骼实际静止位置估计手臂张开角度，按模型自适应；没有 左腕/左ひじ 的简易模型（如内置夹具）自动跳过。
   */
  _computeRelaxPose() {
    this.relax = new Map();
    const bones = this._bones;
    if (!bones || !bones.size) return;
    const put = (name, ax, deg) => {
      if (!bones.has(name) || !deg) return;
      let o = this.relax.get(name);
      if (!o) { o = { x: 0, y: 0, z: 0 }; this.relax.set(name, o); }
      o[ax] += deg;
    };
    this.mesh.updateMatrixWorld(true);
    const wp = (b) => b.getWorldPosition(new THREE.Vector3());
    const armRelax = (armName, elbowName, shoulderName, side) => {
      const arm = bones.get(armName);
      const elbow = bones.get(elbowName);
      if (!arm || !elbow) return null;
      const a = wp(arm); const e = wp(elbow);
      const restOut = Math.atan2(side * (e.x - a.x), Math.max(0.001, a.y - e.y)) / DEG; // 相对竖直向下的外展角（正数=向外张开）
      // 目标：手臂与竖直方向约 9°（自然下垂），最多收拢 55°
      const delta = clamp(restOut - 9, 0, 55); // 需要向内收拢的角度
      // side=+1 为模型左侧(+X)，收拢用负 Z；side=-1 为右侧(-X)，收拢用正 Z
      const z = side > 0 ? -delta : delta;
      put(armName, 'z', z);
      if (shoulderName) put(shoulderName, 'z', z * 0.12);
      put(elbowName, 'x', -12); // 手肘微屈（向前）
      const wrist = bones.get(side > 0 ? '左手首' : '右手首');
      if (wrist) put(wrist.name, 'x', -4);
    };
    armRelax('左腕', '左ひじ', '左肩', 1);
    armRelax('右腕', '右ひじ', '右肩', -1);
  }

  _resolveMorphs() {
    this.lipIdx = [-1, -1, -1, -1, -1];
    this.blinkIdx = -1;
    this.emotionMorph = new Map();
    if (!this.mesh || !this.morphNames.length) return;
    this.lipIdx = LIP_CANDIDATES.map((cands) => this._resolveMorph(cands, { singleCharExactOnly: true }));
    this.blinkIdx = this._resolveMorph(BLINK_CANDIDATES);
    for (const [emo, cands] of Object.entries(this.emotionMap || {})) {
      if (emo === 'neutral') continue;
      const list = Array.isArray(cands) ? cands : [cands];
      this.emotionMorph.set(emo.toLowerCase(), this._resolveMorph(list));
    }
  }

  _resolveMorph(candidates, { singleCharExactOnly = false } = {}) {
    const dict = this.morphDict || {};
    const keys = Object.keys(dict);
    const lower = (s) => String(s).toLowerCase();
    for (const cand of candidates) {
      const c = lower(cand);
      const hit = keys.find((k) => lower(k) === c);
      if (hit !== undefined) return dict[hit];
    }
    for (const cand of candidates) {
      const c = lower(cand);
      if (singleCharExactOnly && c.length < 2) continue;
      if (c.length < 2) continue;
      const hit = keys.find((k) => lower(k).includes(c));
      if (hit !== undefined) return dict[hit];
    }
    return -1;
  }

  // ------------------------------------------------------------ 材质显隐
  getMaterials() {
    return this.materialNames.map((name, index) => ({
      index, name, visible: this.materials[index] ? this.materials[index].visible !== false : true,
    }));
  }

  /** sel 可以是材质索引、材质名，或 { index } / { name } */
  setMaterialVisible(sel, visible) {
    let idx = -1;
    if (typeof sel === 'number') idx = sel;
    else if (sel && typeof sel === 'object') {
      if (typeof sel.index === 'number') idx = sel.index;
      else if (sel.name !== undefined) idx = this.materialNames.indexOf(String(sel.name));
    } else if (typeof sel === 'string') {
      idx = this.materialNames.indexOf(sel);
      if (idx < 0) idx = this.materialNames.findIndex((n) => n.toLowerCase() === sel.toLowerCase());
    }
    if (idx < 0 || idx >= this.materials.length) return false;
    const m = this.materials[idx];
    if (!m) return false;
    m.visible = Boolean(visible);
    return true;
  }

  /** map: { [材质名]: boolean }，应用所有已知材质 */
  setMaterialsVisibility(map = {}) {
    if (!map || typeof map !== 'object') return;
    for (const [name, vis] of Object.entries(map)) {
      const idx = this.materialNames.indexOf(name);
      if (idx >= 0 && this.materials[idx]) this.materials[idx].visible = vis !== false;
    }
  }

  _updateGround() {
    if (!this.ground) return;
    const H = this.modelHeight * this.modelRoot.scale.x;
    const s = Math.max(14, H * 2.6);
    this.ground.scale.set(s, s * 0.62, 1);
  }

  frameModel() {
    if (!this.mesh) {
      this.camera.position.set(0, 12, 55);
      this.controls.target.set(0, 10, 0);
      this.controls.update();
      return;
    }
    const H = this.modelHeight * this.modelRoot.scale.x;
    const vfov = (this.camera.fov * Math.PI) / 180;
    const aspect = this.camera.aspect || 1.6;
    const tanV = Math.tan(vfov / 2);
    let dist = (H * 1.42) / (2 * tanV);
    const distH = (H * 0.86) / (2 * tanV * aspect);
    dist = Math.max(dist, distH);
    this.camera.position.set(0, H * 0.56, dist);
    this.controls.target.set(0, H * 0.5, 0);
    this.controls.minDistance = Math.max(0.5, H * 0.22);
    this.controls.maxDistance = Math.max(H * 9, dist * 3.5);
    this.controls.update();
  }

  _clearModel() {
    if (!this.mesh) return;
    try { this.mixer?.stopAllAction(); } catch {}
    try { this.mixer?.uncacheRoot(this.mesh); } catch {}
    this.modelRoot.remove(this.mesh);
    this.modelRoot.position.set(0, 0, 0);
    this.mesh.traverse((o) => {
      if (o.geometry) {
        // 共享的 morph 属性也一并释放
        const attrs = o.geometry.attributes || {};
        for (const k of Object.keys(attrs)) { try { attrs[k].array = null; } catch {} }
        try { o.geometry.dispose(); } catch {}
      }
      const mats = Array.isArray(o.material) ? o.material : (o.material ? [o.material] : []);
      for (const m of mats) {
        for (const key of Object.keys(m)) {
          const v = m[key];
          if (v && v.isTexture) { try { v.dispose(); } catch {} }
        }
        try { m.dispose(); } catch {}
      }
    });
    this.mesh = null;
    this.mixer = null;
    this.helper = null;
    this.idleAction = null;
    this.oneShot = null;
    this.procMotion = null;
    this.currentMotion = '';
    this.headBone = null;
    this.upperBone = null;
    this.eyeBones = [];
    this._eyeQ = { x: 0, y: 0 };
    this._eyeMicro = { x: 0, y: 0 };
    this._eyeMicroT = 0;
    this._bones = new Map();
    this.relax = new Map();
    this._oneShotAnimatedBones.clear();
    this.materials = [];
    this.materialNames = [];
    this.morphNames = [];
    this.morphDict = {};
    this.morphNameByIndex = {};
    this.clipCache.clear();
    this.idleClipName = '';
    this._idleWeight = 0;
    this.lip.weights = [0, 0, 0, 0, 0];
    this.lip.level = 0;
    this.lip.target = 0;
    this.lip.speaking = false;
    this.textLip.active = false;
    this.textLip.free = false;
    this.textLip.slots = [];
    this.pet.active = false;
    this.pet.hover = false;
    this.pet.target = 0;
    this.pet.sway = 0;
    this.pet.rub = 0;
    this.pet.turns = 0;
    this._petAnchor = null;
  }

  unload() {
    this._clearModel();
  }

  // ------------------------------------------------------------ 动作：VMD 文件
  _findMotion(name) {
    if (!name) return null;
    const q = String(name).trim().toLowerCase().replace(/\.vmd$/, '');
    const norm = (s) => String(s).toLowerCase().replace(/[\s_\-]+/g, '');
    const list = this.motions;
    let hit = list.find((m) => m.name.toLowerCase() === q);
    if (hit) return hit;
    hit = list.find((m) => norm(m.name) === norm(q));
    if (hit) return hit;
    hit = list.find((m) => norm(m.name).includes(norm(q)) || norm(q).includes(norm(m.name)));
    return hit || null;
  }

  loadClip(url) {
    if (this.clipCache.has(url)) return Promise.resolve(this.clipCache.get(url));
    return new Promise((resolve, reject) => {
      const loader = new MMDLoader();
      loader.loadAnimation(
        url, this.mesh,
        (clip) => {
          // 只保留骨骼轨道：表情/口型由角色系统接管，避免两套 morph 互相打架
          const tracks = clip.tracks.filter((t) => !t.name.includes('morphTargetInfluences'));
          const clean = new THREE.AnimationClip(clip.name || url, clip.duration, tracks);
          this.clipCache.set(url, clean);
          resolve(clean);
        },
        undefined,
        (err) => reject(new Error(`动作文件加载失败（${url}）：${err?.message || err}`)),
      );
    });
  }

  async _loadIdle(motion) {
    if (!this.mesh || !motion) return;
    if (this.idleClipName === motion.name && this.idleAction) return;
    try {
      const clip = await this.loadClip(motion.url);
      if (!this.mesh) return;
      if (this.idleAction) { try { this.idleAction.stop(); } catch {} }
      this.idleClipName = motion.name;
      this.idleMotionName = motion.name;
      this.idleAction = this.mixer.clipAction(clip);
      this.idleAction.setLoop(THREE.LoopRepeat, Infinity);
      this.idleAction.setEffectiveTimeScale(1);
      if (!this.oneShot) this._startIdle(0.3);
    } catch (e) {
      this.cb.onNotice?.({ level: 'warn', message: e?.message || String(e) });
    }
  }

  _startIdle(fade = 0.2) {
    if (!this.idleAction) return;
    try {
      this.idleAction.reset();
      this.idleAction.setLoop(THREE.LoopRepeat, Infinity);
      this.idleAction.clampWhenFinished = false;
      this.idleAction.setEffectiveTimeScale(1);
      this.idleAction.setEffectiveWeight(1);
      this.idleAction.fadeIn(fade);
      this.idleAction.play();
    } catch {}
  }

  // ------------------------------------------------------------ 动作：统一入口
  _findBuiltin(name) {
    const q = String(name || '').trim().toLowerCase().replace(/\.vmd$/, '');
    if (!q) return null;
    if (BUILTIN_MOTIONS[q]) return q;
    for (const [k, def] of Object.entries(BUILTIN_MOTIONS)) {
      if (def.label === String(name).trim()) return k;
    }
    return null;
  }

  listBuiltinMotions() {
    return Object.entries(BUILTIN_MOTIONS).map(([name, def]) => ({ name, label: def.label, duration: def.duration }));
  }

  /** 内置程序化动作（对任意标准 MMD 模型生效，动作平滑） */
  playBuiltin(name) {
    if (!this.mesh) return null;
    const key = this._findBuiltin(name);
    if (!key) return null;
    this._cancelActiveMotion({ silent: true });
    const def = BUILTIN_MOTIONS[key];
    this.procMotion = { name: key, def, t: 0 };
    this.currentMotion = key;
    this.cb.onMotionStart?.({ name: key, duration: def.duration, builtin: true });
    return { name: key, duration: def.duration, builtin: true };
  }

  /** 强制播放某个 VMD 动作（按名字找，或直接传 { name, url }） */
  async playVmd(nameOrMotion) {
    if (!this.mesh) return null;
    const motion = typeof nameOrMotion === 'object' && nameOrMotion && nameOrMotion.url
      ? nameOrMotion : this._findMotion(nameOrMotion);
    if (!motion) return null;
    const clip = await this.loadClip(motion.url);
    if (!this.mesh) return null;
    this._cancelActiveMotion({ silent: true });
    const prev = this.idleAction;
    const action = this.mixer.clipAction(clip);
    action.reset();
    action.setLoop(THREE.LoopOnce, 1);
    action.clampWhenFinished = true;
    action.setEffectiveTimeScale(1);
    action.setEffectiveWeight(1);
    action.fadeIn(0.18);
    action.play();
    this.oneShot = action;
    this._oneShotAnimatedBones = new Set(clip.tracks.map((t) => String(t.name).split('.')[0]));
    this.currentMotion = motion.name;
    if (prev) { try { prev.fadeOut(0.18); } catch {} }
    this.cb.onMotionStart?.({ name: motion.name, duration: clip.duration });
    return { name: motion.name, duration: clip.duration };
  }

  /** AI / 外部调用的统一入口：优先内置程序化动作，其次 VMD 动作库 */
  async playMotion(name) {
    if (!this.mesh) return null;
    const builtin = this._findBuiltin(name);
    if (builtin) return this.playBuiltin(builtin);
    return this.playVmd(name);
  }

  /** 取消当前的 VMD / 程序化动作；silent=true 时不触发回调（内部切换用） */
  _cancelActiveMotion({ silent = false } = {}) {
    const name = this.currentMotion;
    let had = false;
    if (this.oneShot) {
      try { this.oneShot.fadeOut(0.2); } catch {}
      this.oneShot = null;
      this._oneShotAnimatedBones.clear();
      had = true;
    }
    if (this.procMotion) {
      this.procMotion = null;
      had = true;
    }
    this.modelRoot.position.copy(this._rootBase);
    if (had) {
      this.currentMotion = '';
      if (!silent) {
        this._startIdle(0.2);
        this.cb.onMotionEnd?.({ name });
      }
    }
  }

  stopMotion() {
    this._cancelActiveMotion({ silent: false });
  }

  _finishProcMotion() {
    const p = this.procMotion;
    if (!p) return;
    const name = p.name;
    this.procMotion = null;
    this.modelRoot.position.copy(this._rootBase);
    this.currentMotion = '';
    this.cb.onMotionEnd?.({ name });
  }

  // ------------------------------------------------------------ 程序化姿态注入（每帧在 mixer 之后、IK/grant 之前调用）
  _applyProcedural(dt) {
    const bones = this._bones;
    if (!bones || !bones.size) return;
    const H = this.modelHeight * this.modelRoot.scale.x;
    const now = this.time;
    const anyMotion = Boolean(this.procMotion || this.oneShot);
    const idleTarget = this.options.naturalIdle ? (anyMotion ? 0 : 1) : 0;
    this._idleWeight += (idleTarget - this._idleWeight) * lerpK(dt, anyMotion ? 9 : 3.2);
    const iw = this._idleWeight;

    const acc = new Map();
    const add = (name, ax, deg) => {
      if (!deg || Math.abs(deg) < 1e-4 || !bones.has(name)) return;
      let o = acc.get(name);
      if (!o) { o = { x: 0, y: 0, z: 0 }; acc.set(name, o); }
      o[ax] += deg;
    };

    // 1) 放松姿态（双臂自然下垂）：被 VMD 一次性动作主动画到的骨骼不加，避免破坏动作原样
    for (const [name, d] of this.relax) {
      if (this.oneShot && this._oneShotAnimatedBones.has(name)) continue;
      add(name, 'x', d.x); add(name, 'y', d.y); add(name, 'z', d.z);
    }

    // 2) 自然待机：呼吸、重心轻摇、头部微动、手臂轻摆
    if (iw > 0.002) {
      const br = Math.sin(now * 1.745);
      const br2 = Math.sin(now * 1.745 - 0.9);
      const sw = Math.sin(now * 0.86);
      const sw2 = Math.sin(now * 0.62 + 1.3);
      const sw3 = Math.sin(now * 1.02 + 2.1);
      add('上半身2', 'x', 0.9 * br * iw);
      add('上半身', 'x', 0.45 * br2 * iw);
      add('上半身', 'y', 1.5 * sw2 * iw);
      add('上半身', 'z', 1.1 * sw * iw);
      add('首', 'x', -0.35 * br * iw);
      add('首', 'y', -0.5 * sw2 * iw);
      add('頭', 'x', (-0.3 * br2 + 0.7 * Math.sin(now * 0.775 + 0.5)) * iw);
      add('頭', 'y', 1.8 * sw3 * iw);
      add('頭', 'z', (1.1 * sw + 0.8 * Math.sin(now * 1.01 + 2.0)) * iw);
      add('左肩', 'z', 0.5 * br * iw);
      add('右肩', 'z', -0.5 * br * iw);
      add('左腕', 'z', (1.0 * br + 0.8 * sw) * iw);
      add('右腕', 'z', (-1.0 * br + 0.8 * sw) * iw);
      add('左腕', 'x', 1.4 * Math.sin(now * 0.94) * iw);
      add('右腕', 'x', 1.4 * Math.sin(now * 0.79 + 1.0) * iw);
      add('左ひじ', 'x', -1.2 * Math.sin(now * 1.14) * iw);
      add('右ひじ', 'x', -1.2 * Math.sin(now * 1.03 + 0.7) * iw);
    }

    // 3) 内置程序化动作
    if (this.procMotion) {
      const p = this.procMotion;
      p.t += dt;
      const tt = Math.min(p.t, p.def.duration);
      const pose = p.def.pose(tt) || {};
      for (const [name, d] of Object.entries(pose)) {
        if (!d) continue;
        add(name, 'x', d.x || 0); add(name, 'y', d.y || 0); add(name, 'z', d.z || 0);
      }
    }

    // 4) 头部跟随：摄像头跟随优先（检测到你时看向你），否则跟随鼠标（平滑）
    const gaze = this.gazeOverride;
    const followOn = Boolean(this.options.headFollow) && this.procMotion === null;
    const k = lerpK(dt, 6);
    const headTX = gaze ? gaze.x : (followOn ? this.pointer.x : 0);
    const headTY = gaze ? gaze.y : (followOn ? this.pointer.y : 0);
    this._headQ.x += (headTX - this._headQ.x) * k;
    this._headQ.y += (headTY - this._headQ.y) * k;
    const yawDeg = (this._headQ.x * 0.34) / DEG;
    const pitchDeg = (this._headQ.y * 0.2) / DEG;
    if (this.headBone) {
      add(this.headBone.name, 'y', yawDeg);
      add(this.headBone.name, 'x', pitchDeg);
    } else if (this.upperBone) {
      add(this.upperBone.name, 'y', yawDeg * 0.5);
    }

    // 4b) 眼球跟随：摄像头跟随优先，否则跟随鼠标；比头部更快（眼睛先看过去、头再转），幅度更小；叠加细微生理性眼颤/微扫视，不生硬
    const eyeOn = (Boolean(this.options.eyeFollow) || Boolean(gaze)) && this.eyeBones.length > 0;
    const ke = lerpK(dt, 16);
    const eyeTX = gaze ? gaze.x : (eyeOn ? this.pointer.x : 0);
    const eyeTY = gaze ? gaze.y : (eyeOn ? this.pointer.y : 0);
    this._eyeQ.x += (eyeTX - this._eyeQ.x) * ke;
    this._eyeQ.y += (eyeTY - this._eyeQ.y) * ke;
    if (this.eyeBones.length) {
      this._eyeMicroT -= dt;
      if (this._eyeMicroT <= 0) {
        this._eyeMicroT = 0.55 + Math.random() * 1.5;
        this._eyeMicro.x = (Math.random() - 0.5) * 1.5; // 轻微水平微扫视（度）
        this._eyeMicro.y = (Math.random() - 0.5) * 1.0;
      }
      const m = this._eyeMicro;
      const microFade = eyeOn ? 1 : 0.35;
      const eYaw = this._eyeQ.x * EYE_MAX_YAW_DEG + m.x * microFade;
      const ePitch = this._eyeQ.y * EYE_MAX_PITCH_DEG + m.y * microFade;
      for (const eb of this.eyeBones) {
        add(eb.name, 'y', eYaw);
        add(eb.name, 'x', ePitch);
      }
    }

    // 4c) 摸摸头：头部随鼠标左右轻摆（拖向哪边就微微歪向哪边、带一点转向，并略微低头蹭手心）；松手后平滑回正
    const P = this.pet;
    const kp = lerpK(dt, P.active ? 10 : 4.2);
    P.sway += ((P.active ? P.target : 0) - P.sway) * kp;
    if (!P.active && Math.abs(P.sway) < 0.002) P.sway = 0;
    if (this.headBone && Math.abs(P.sway) > 1e-4) {
      add(this.headBone.name, 'z', -P.sway * 7.0);
      add(this.headBone.name, 'y', P.sway * 5.0);
      add(this.headBone.name, 'x', Math.abs(P.sway) * 2.4 + (P.active ? 1.2 : 0));
    }

    // 应用旋转增量（按 Y→X→Z 顺序左乘到骨骼的动画后姿态上）
    for (const [name, d] of acc) {
      const bone = bones.get(name);
      if (!bone) continue;
      this._dq.identity();
      if (Math.abs(d.y) > 1e-4) this._dq.multiply(this._tmpQ1.setFromAxisAngle(AX_Y, d.y * DEG));
      if (Math.abs(d.x) > 1e-4) this._dq.multiply(this._tmpQ1.setFromAxisAngle(AX_X, d.x * DEG));
      if (Math.abs(d.z) > 1e-4) this._dq.multiply(this._tmpQ1.setFromAxisAngle(AX_Z, d.z * DEG));
      bone.quaternion.multiply(this._dq);
    }

    // 5) 模型整体位移（蹦跳 / 摇摆）
    let rx = 0; let ry = 0;
    if (this.procMotion && this.procMotion.def.root) {
      const r = this.procMotion.def.root(Math.min(this.procMotion.t, this.procMotion.def.duration), H) || {};
      rx = r.x || 0; ry = r.y || 0;
    }
    this.modelRoot.position.set(this._rootBase.x + rx, this._rootBase.y + ry, this._rootBase.z);

    // 6) 程序化动作结束
    if (this.procMotion && this.procMotion.t >= this.procMotion.def.duration) {
      this._finishProcMotion();
    }
  }

  /** 每帧动画：还原备份 → mixer → 保存备份 → 注入程序化姿态 → IK → 付与（与 helper._animateMesh 的非 PMX 路径一致） */
  _stepAnimation(dt) {
    const objects = this.helper?.objects.get(this.mesh);
    if (!objects) return;
    const { mixer, ikSolver, grantSolver } = objects;
    this.helper._restoreBones(this.mesh);
    mixer.update(dt);
    this.helper._saveBones(this.mesh);
    this._applyProcedural(dt);
    this.mesh.updateMatrixWorld(true);
    if (ikSolver && this.helper.enabled.ik) ikSolver.update();
    if (grantSolver && this.helper.enabled.grant) grantSolver.update();
  }

  // ------------------------------------------------------------ 表情 / 口型 / 眨眼
  setEmotion(name, { silent = false } = {}) {
    const key = String(name || 'neutral').trim().toLowerCase();
    if (!this.mesh) return false;
    if (key === 'neutral' || key === '平静' || key === '默认') {
      this.emotion.target = 0;
      return true;
    }
    const idx = this.emotionMorph.get(key);
    if (idx === undefined || idx < 0) {
      if (!silent) this.cb.onNotice?.({ level: 'info', message: `当前模型没有匹配「${name}」表情的 morph` });
      return false;
    }
    if (this.emotion.idx >= 0 && this.emotion.idx !== idx && this.emotion.value > 0.01) {
      this.emotionFade.push({ idx: this.emotion.idx, value: this.emotion.value });
    }
    this.emotion = { idx, value: this.emotion.idx === idx ? this.emotion.value : 0, target: 1, holdUntil: this.time + 3.2 };
    return true;
  }

  setVolume(v) {
    this.lip.target = clamp(Number(v) || 0, 0, 1);
  }

  setSpeaking(on) {
    this.lip.speaking = Boolean(on);
    if (!on) {
      this.lip.target = 0;
      this.textLip.active = false;
      this.textLip.free = false;
      this.textLip.slots = [];
      this.textLip.idx = -1;
    }
  }

  /** 清除字对口型（不改变 speaking 状态） */
  clearTextLipSync() {
    const TL = this.textLip;
    TL.active = false; TL.free = false; TL.text = ''; TL.slots = []; TL.total = 0;
    TL.duration = 0; TL.pos = 0; TL.freeT = 0; TL.idx = -1; TL.viseme = -1; TL.env = 0;
  }

  /**
   * 字对口型：设置当前朗读文本。
   * @param {string} text 当前句文本
   * @param {number} [duration] 音频时长（秒）；>0 时由 setTextLipProgress 传播放进度驱动，0 表示仅按文本估算语速自动推进
   * @param {{free?: boolean}} [opts] free=true：无音频场景（TTS 关闭）自动播放完后回调 onTextSpeechEnd
   */
  setTextLipSync(text, duration = 0, { free = false } = {}) {
    const TL = this.textLip;
    const clean = String(text || '').replace(/[\r\n]+/g, ' ').trim();
    if (!clean) { this.clearTextLipSync(); return false; }
    const built = buildLipSlots(clean);
    TL.active = true;
    TL.free = Boolean(free);
    TL.text = clean;
    TL.slots = built.slots;
    TL.total = built.total || 1;
    TL.duration = Math.max(0, Number(duration) || 0);
    TL.pos = 0; TL.freeT = 0; TL.idx = -1; TL.viseme = -1; TL.env = 0;
    return true;
  }

  /** 字对口型：上报当前音频播放进度（秒）与总时长（秒） */
  setTextLipProgress(pos, duration) {
    const TL = this.textLip;
    if (!TL.active) return;
    if (Number(duration) > 0) TL.duration = Number(duration);
    if (Number.isFinite(Number(pos))) TL.pos = Math.max(0, Number(pos));
  }

  /** 无 TTS 音频时按文本自动对口型（估算语速推进，播完自动停止并触发 onTextSpeechEnd） */
  speakText(text, duration = 0) {
    if (!this.mesh) return false;
    const ok = this.setTextLipSync(text, duration, { free: true });
    if (!ok) return false;
    this.lip.speaking = true;
    return true;
  }

  _updateMorphs(dt) {
    const inf = this.mesh?.morphTargetInfluences;
    if (!inf) return;
    const now = this.time;

    // 口型：有「字对口型」时间轴时按文本逐字选元音 + 逐字张口包络（并与音频 RMS 结合）；否则旧的随机元音切换
    const L = this.lip;
    const TL = this.textLip;
    const sens = Number(this.options.lipSensitivity) || 1;
    L.level += (L.target - L.level) * lerpK(dt, 16);
    if (L.level < 0.004 && L.target === 0) L.level = 0;

    const textOn = Boolean(TL.active && L.speaking && TL.slots.length && this.options.textLipSync !== false);
    let slotViseme = -1;
    let slotEnv = 0;
    let textDone = false;
    if (textOn) {
      const totalDur = TL.duration > 0 ? TL.duration : Math.max(0.25, TL.total * TL.estRate);
      const pos = TL.duration > 0 ? TL.pos : (TL.freeT += dt);
      if (pos >= totalDur) {
        textDone = true;
        slotViseme = -1; slotEnv = 0;
      } else {
        const u = (pos / totalDur) * TL.total;
        const res = sampleLipSlots({ slots: TL.slots, total: TL.total }, u);
        TL.idx = res.index; TL.viseme = res.viseme; TL.env = res.env;
        slotViseme = res.viseme; slotEnv = res.env;
      }
    }

    let active;
    if (textOn) {
      active = slotViseme >= 0 && (slotEnv > 0.02 || L.level > 0.06);
      if (slotViseme >= 0) L.vowel = slotViseme;
    } else {
      active = L.speaking && L.level > 0.06;
      if (active && now > L.nextVowelAt) {
        L.step = (L.step + 1 + Math.floor(Math.random() * 2)) % VOWEL_SEQ.length;
        L.vowel = VOWEL_SEQ[L.step];
        L.nextVowelAt = now + 0.085 + Math.random() * 0.055;
      }
    }

    // 目标张开度：字包络（保证每个字有清晰口型）+ 实际音量 RMS，取较大者
    const openLevel = textOn
      ? clamp(Math.max(slotEnv * 0.82, L.level) * sens, 0, 1)
      : clamp(L.level * sens, 0, 1);
    for (let i = 0; i < 5; i++) {
      const target = active && i === L.vowel ? openLevel : 0;
      // 字内张口更快、收口稍慢，随字切换干净利落
      const speed = target > L.weights[i] ? (textOn ? 34 : 30) : (textOn ? 22 : 15);
      L.weights[i] += (target - L.weights[i]) * lerpK(dt, speed);
      const idx = this.lipIdx[i];
      if (idx >= 0) inf[idx] = L.weights[i];
    }
    if (textOn) {
      TL.idx = textDone ? -1 : TL.idx;
      if (textDone) {
        TL.active = false;
        TL.freeT = 0;
        if (TL.free) {
          TL.free = false;
          L.speaking = false;
          L.target = 0;
          this.cb.onTextSpeechEnd?.({ text: TL.text });
        }
      }
    }

    // 眨眼
    const B = this.blink;
    let blinkVal = 0;
    if (this.options.autoBlink && this.blinkIdx >= 0) {
      if (B.phase === 'idle') {
        if (now >= B.nextAt) { B.phase = 'closing'; B.t = 0; }
      } else if (B.phase === 'closing') {
        B.t += dt;
        blinkVal = clamp(B.t / 0.055, 0, 1);
        if (B.t >= 0.055) { B.phase = 'opening'; B.t = 0; }
      } else if (B.phase === 'opening') {
        B.t += dt;
        blinkVal = 1 - clamp(B.t / 0.11, 0, 1);
        if (B.t >= 0.11) { B.phase = 'idle'; B.nextAt = now + 2.2 + Math.random() * 3.2; blinkVal = 0; }
      }
      B.value = blinkVal;
      inf[this.blinkIdx] = blinkVal;
    }

    // 表情
    const E = this.emotion;
    if (E.idx >= 0) {
      if (this.pet.active) E.holdUntil = Math.max(E.holdUntil, now + 0.9); // 摸头期间一直保持开心
      if (now > E.holdUntil && E.target !== 0) E.target = 0;
      E.value += (E.target - E.value) * lerpK(dt, E.target > E.value ? 10 : 4);
      if (E.value < 0.004 && E.target === 0) { E.value = 0; E.idx = -1; }
      if (E.idx >= 0) inf[E.idx] = E.value;
    }
    for (let i = this.emotionFade.length - 1; i >= 0; i--) {
      const f = this.emotionFade[i];
      f.value += (0 - f.value) * lerpK(dt, 8);
      if (f.idx >= 0) inf[f.idx] = Math.max(inf[f.idx] || 0, f.value); // 若被新表情占用则保留较大的
      if (f.idx >= 0 && E.idx === f.idx) inf[f.idx] = E.value;
      if (f.value < 0.01) this.emotionFade.splice(i, 1);
    }
  }

  // ------------------------------------------------------------ 镜头键盘移动
  _moveCamera(dt) {
    const k = this.keys;
    if (!this.controls || !k.size) return;
    const H = (this.modelHeight || 20) * (this.modelRoot.scale.x || 1);
    const speed = Math.max(6, H * 0.75) * (k.has('shift') ? 2.8 : 1);
    const fwd = this._tmpV1;
    this.camera.getWorldDirection(fwd);
    const right = this._tmpV2.crossVectors(fwd, WORLD_UP).normalize();
    const mv = this._tmpV3.set(0, 0, 0);
    if (k.has('w') || k.has('arrowup')) mv.addScaledVector(fwd, 1);
    if (k.has('s') || k.has('arrowdown')) mv.addScaledVector(fwd, -1);
    if (k.has('d') || k.has('arrowright')) mv.addScaledVector(right, 1);
    if (k.has('a') || k.has('arrowleft')) mv.addScaledVector(right, -1);
    if (k.has('e')) mv.addScaledVector(WORLD_UP, 1);
    if (k.has('q')) mv.addScaledVector(WORLD_UP, -1);
    if (mv.lengthSq() === 0) return;
    mv.normalize().multiplyScalar(speed * dt);
    this.camera.position.add(mv);
    this.controls.target.add(mv);
  }

  // ------------------------------------------------------------ 主循环
  _loop() {
    if (this._disposed) return;
    // 窗口最小化 / 被遮挡隐藏：完全跳过动画与渲染，省电、省 GPU（恢复后丢弃这段巨大 dt）
    if (typeof document !== 'undefined' && document.hidden && this.perf.pauseWhenHidden) {
      this._hiddenSkipped = true;
      return;
    }
    if (this._hiddenSkipped) {
      this._hiddenSkipped = false;
      this.clock.getDelta();
      this._frameNextAt = 0;
      this._rafWinStart = 0;
      this._resetPerfWindow();
    }
    const now = performance.now();
    // 原始 rAF 频率探测（不受帧率上限跳过影响）：识别 30Hz 远程桌面 / 低刷新率屏幕，
    // 让自适应分辨率不会为了追一个屏幕根本给不出的帧率而一直降画质。
    if (!this._rafWinStart) { this._rafWinStart = now; this._rafTicks = 0; }
    else {
      this._rafTicks += 1;
      const rafElapsed = now - this._rafWinStart;
      if (rafElapsed >= 1500) {
        const hz = (this._rafTicks * 1000) / rafElapsed;
        if (hz >= 20) this._displayHz = this._snapHz(hz);
        this._rafWinStart = now;
        this._rafTicks = 0;
      }
    }
    // 帧率上限（老设备 30fps / 用户自定义）：未到时间就跳过本帧；留 10% 容差避免 60Hz 屏抖动误伤
    const targetFps = Math.max(15, Number(this.perf.fps) || 60);
    if (this._frameNextAt && now < this._frameNextAt) return;
    this._frameNextAt = now + (1000 / targetFps) * 0.9;
    const dt = Math.min(this.clock.getDelta(), 0.1);
    this.time += dt;
    if (this.mesh && this.helper && this.mixer) {
      this._stepAnimation(dt);
      this._updateMorphs(dt);
    }
    this._moveCamera(dt);
    if (this.particles) this.particles.rotation.y += dt * 0.025;
    if (this.controls) this.controls.update();
    this.renderer.render(this.scene, this.camera);
    this._afterFrame(now);
  }

  /** 每帧事后：统计 FPS，按需自适应降低 / 回升内部渲染分辨率，并回调 onPerfSample 给 HUD */
  _afterFrame(now) {
    if (this._perfWinStart === 0) { this._perfWinStart = now; this._perfFrames = 0; return; }
    this._perfFrames += 1;
    const elapsed = now - this._perfWinStart;
    if (elapsed < 1200) return;
    const fps = (this._perfFrames * 1000) / elapsed;
    this._perfWinStart = now;
    this._perfFrames = 0;
    const target = Math.max(15, Number(this.perf.fps) || 60);
    // 有效目标帧率不超过屏幕刷新率（30Hz 远程桌面 / 省电屏下目标自动按 30 算）
    const displayHz = this._displayHz || 0;
    const effTarget = displayHz > 0 ? Math.min(target, displayHz) : target;
    try {
      this.cb.onPerfSample?.({
        fps: Math.round(fps * 10) / 10, scale: Math.round((this._perfScale || 1) * 100) / 100,
        dpr: this._effectiveDpr(), tier: this.perf.tier, targetFps: effTarget, tierFps: target, displayHz,
      });
    } catch {}
    if (this._perfWarmup > 0) { this._perfWarmup -= 1; return; }
    if (this.perf.adaptive === false) return;
    const minScale = Math.max(0.4, Number(this.perf.minScale) || 0.6);
    if (fps < effTarget * 0.8 && this._perfScale > minScale + 0.001) {
      // 掉帧：先降内部渲染分辨率（CSS 大小不变，更跟手）；其它开销（抗锯齿/粒子）由档位决定
      this._perfScale = Math.max(minScale, Math.round((this._perfScale - 0.1) * 100) / 100);
      this._perfGoodWins = 0;
      this.resize();
      this._perfWarmup = 1;
    } else if (fps > effTarget * 0.92 && this._perfScale < 1) {
      this._perfGoodWins += 1;
      if (this._perfGoodWins >= 3) {
        this._perfScale = Math.min(1, Math.round((this._perfScale + 0.05) * 100) / 100);
        this._perfGoodWins = 0;
        this.resize();
        this._perfWarmup = 1;
      }
    } else {
      this._perfGoodWins = 0;
    }
  }

  // ------------------------------------------------------------ 拆包 .blend 导入的场景
  _clearScene() {
    const pivot = this.scenePivot || this.sceneObject;
    if (pivot) {
      try { this.sceneRoot.remove(pivot); } catch {}
      pivot.traverse((o) => {
        if (o.geometry) { try { o.geometry.dispose(); } catch {} }
        const mats = Array.isArray(o.material) ? o.material : (o.material ? [o.material] : []);
        for (const m of mats) {
          for (const k of Object.keys(m)) {
            const v = m[k];
            if (v && v.isTexture) { try { v.dispose(); } catch {} }
          }
          try { m.dispose(); } catch {}
        }
      });
    }
    this.scenePivot = null;
    this.sceneObject = null;
    this._sceneStats = { meshes: 0, triangles: 0 };
  }

  /** 把导入场景的包围盒居中、落地，并按角色高度做基准缩放（sceneState.scale 为额外倍率） */
  _layoutScene() {
    if (!this.sceneObject || !this.scenePivot) return;
    this.scenePivot.scale.setScalar(1);
    this.scenePivot.position.set(0, 0, 0);
    this.sceneRoot.visible = true;
    this.sceneRoot.updateMatrixWorld(true);
    const box = new THREE.Box3().setFromObject(this.sceneObject);
    if (box.isEmpty()) return;
    const size = box.getSize(new THREE.Vector3());
    const center = box.getCenter(new THREE.Vector3());
    const H = Math.max(1, (this.modelHeight || 20) * (this.modelRoot?.scale.x || 1));
    const maxDim = Math.max(size.x, size.z, size.y * 0.6, 1e-4);
    const target = Math.max(9, H * 1.8);
    const base = target / maxDim;
    const s = base * Math.max(0.05, Number(this.sceneState.scale) || 1);
    this.scenePivot.scale.setScalar(s);
    // 水平居中；场景整体放在角色身后（负 z 方向），避免背景板/房间与角色穿模
    const backOffset = (size.z * s) / 2 + H * 0.22;
    this.scenePivot.position.set(-center.x * s, -box.min.y * s + 0.01, -center.z * s - backOffset);
    this.sceneRoot.visible = this.sceneState.visible !== false;
  }

  async loadScene(url, { name = '' } = {}) {
    if (!url) { this.clearScene(); return false; }
    const token = ++this._sceneToken;
    this._clearScene();
    this.sceneState.url = url;
    this.sceneState.name = name || decodeURIComponent(String(url).split('/').pop() || 'scene');
    this.sceneState.loading = true;
    this.sceneState.error = '';
    try {
      const gltf = await this.sceneLoader.loadAsync(url);
      if (token !== this._sceneToken) {
        // 期间又切换了场景：丢弃旧结果
        const stale = gltf?.scene;
        stale?.traverse?.((o) => { try { o.geometry?.dispose?.(); } catch {} });
        return false;
      }
      const root = gltf.scene || gltf.scenes?.[0];
      if (!root) throw new Error('场景内容为空');
      let meshes = 0, triangles = 0;
      root.traverse((o) => {
        if (!o.isMesh) return;
        meshes += 1;
        const geo = o.geometry;
        if (geo) {
          if (!geo.attributes.normal) { try { geo.computeVertexNormals(); } catch {} }
          const idx = geo.index;
          triangles += idx ? idx.count / 3 : (geo.attributes.position?.count || 0) / 3;
        }
        const mats = Array.isArray(o.material) ? o.material : (o.material ? [o.material] : []);
        for (const m of mats) {
          if (!m) continue;
          m.side = THREE.DoubleSide;
          if ('roughness' in m) m.roughness = Math.max(0.55, Number.isFinite(m.roughness) ? m.roughness : 0.8);
          if ('metalness' in m) m.metalness = Math.min(0.2, Number.isFinite(m.metalness) ? m.metalness : 0);
          m.needsUpdate = true;
        }
        o.frustumCulled = true;
      });
      const pivot = new THREE.Group();
      pivot.name = 'scenePivot';
      pivot.add(root);
      this.scenePivot = pivot;
      this.sceneObject = root;
      this._sceneStats = { meshes, triangles: Math.round(triangles) };
      this.sceneRoot.add(pivot);
      this._layoutScene();
      this.sceneRoot.visible = this.sceneState.visible !== false;
      this._applyAnisotropy();
      this.sceneState.loading = false;
      return true;
    } catch (e) {
      if (token === this._sceneToken) {
        this.sceneState.loading = false;
        this.sceneState.error = e?.message || String(e);
        this.cb.onNotice?.({ message: '场景加载失败：' + this.sceneState.error, level: 'warn' });
      }
      return false;
    }
  }

  setSceneOptions({ visible, scale } = {}) {
    if (visible !== undefined) this.sceneState.visible = visible !== false;
    if (scale !== undefined && Number.isFinite(Number(scale))) this.sceneState.scale = Number(scale);
    if (this.sceneObject) {
      if (scale !== undefined) this._layoutScene();
      else this.sceneRoot.visible = this.sceneState.visible !== false;
    }
  }

  clearScene() {
    this._sceneToken += 1;
    this._clearScene();
    this.sceneState.url = '';
    this.sceneState.name = '';
    this.sceneState.loading = false;
    this.sceneState.error = '';
  }

  getSceneInfo() {
    return {
      url: this.sceneState.url,
      name: this.sceneState.name,
      hasScene: Boolean(this.sceneObject),
      visible: this.sceneState.visible !== false,
      scale: this.sceneState.scale,
      loading: Boolean(this.sceneState.loading),
      error: this.sceneState.error || '',
      meshes: this._sceneStats.meshes,
      triangles: this._sceneStats.triangles,
    };
  }

  getInfo() {
    return {
      loaded: Boolean(this.mesh),
      cameraGaze: this.gazeOverride ? { x: Number(this.gazeOverride.x.toFixed(3)), y: Number(this.gazeOverride.y.toFixed(3)) } : null,
      model: this.modelName || '',
      url: this.modelUrl || '',
      height: this.modelHeight,
      morphs: this.morphNames,
      lips: this.lipIdx,
      blink: this.blinkIdx,
      emotions: Object.fromEntries(this.emotionMorph.entries()),
      motions: this.motions.map((m) => m.name),
      builtinMotions: Object.keys(BUILTIN_MOTIONS),
      idle: this.idleClipName,
      motion: this.currentMotion,
      emotion: this.emotion.idx >= 0 ? [...this.emotionMorph.entries()].find(([, v]) => v === this.emotion.idx)?.[0] : 'neutral',
      lipLevel: Number(this.lip.level.toFixed(3)),
      lipWeights: this.lip.weights.map((v) => Number(v.toFixed(3))),
      lipVowel: this.lip.vowel,
      lipVowelName: LIP_CANDIDATES[this.lip.vowel] ? LIP_CANDIDATES[this.lip.vowel][0] : '',
      textLip: {
        active: Boolean(this.textLip.active),
        free: Boolean(this.textLip.free),
        ch: this.textLip.idx >= 0 && this.textLip.slots[this.textLip.idx] ? this.textLip.slots[this.textLip.idx].ch : '',
        index: this.textLip.idx,
        viseme: this.textLip.viseme,
        env: Number((this.textLip.env || 0).toFixed(3)),
        duration: Number((this.textLip.duration || 0).toFixed(2)),
        pos: Number(((this.textLip.duration > 0 ? this.textLip.pos : this.textLip.freeT) || 0).toFixed(2)),
        chars: this.textLip.slots.length,
      },
      eyes: this.eyeBones.map((b) => b.name),
      eyeFollow: Boolean(this.options.eyeFollow),
      eyeYaw: Number((this._eyeQ.x * EYE_MAX_YAW_DEG).toFixed(2)),
      eyePitch: Number((this._eyeQ.y * EYE_MAX_PITCH_DEG).toFixed(2)),
      textLipSync: this.options.textLipSync !== false,
      headPat: this.options.headPat !== false,
      pet: {
        active: Boolean(this.pet.active),
        hover: Boolean(this.pet.hover),
        turns: this.pet.turns,
        sway: Number(this.pet.sway.toFixed(3)),
        target: Number(this.pet.target.toFixed(3)),
      },
      materials: this.getMaterials(),
      naturalIdle: Boolean(this.options.naturalIdle),
      camera: {
        position: this.camera.position.toArray().map((n) => Number(n.toFixed(2))),
        target: this.controls.target.toArray().map((n) => Number(n.toFixed(2))),
      },
      scene: this.getSceneInfo(),
      perf: this.getPerfInfo(),
    };
  }

  dispose() {
    this._disposed = true;
    this.renderer.setAnimationLoop(null);
    try { window.removeEventListener('keydown', this._onKeyDown); } catch {}
    try { window.removeEventListener('keyup', this._onKeyUp); } catch {}
    try { window.removeEventListener('blur', this._onBlur); } catch {}
    try { window.removeEventListener('pointerdown', this._onPetDown, true); } catch {}
    try { window.removeEventListener('pointermove', this._onPetMove, true); } catch {}
    try { window.removeEventListener('pointerup', this._onPetUp, true); } catch {}
    try { window.removeEventListener('pointercancel', this._onPetUp, true); } catch {}
    try { window.removeEventListener('blur', this._onPetUp); } catch {}
    this._clearModel();
    this.clearScene();
    try { this._ro?.disconnect(); } catch {}
    this.renderer.dispose();
  }
}

export { BUILTIN_MOTIONS };