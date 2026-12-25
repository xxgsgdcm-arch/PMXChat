// 摄像头人脸跟随（v9）：
//  用 getUserMedia 打开摄像头 → 每 ~70ms 把画面缩成 80×60 小图画布 →
//  肤色(YCbCr)分割 + 连通域找最大的「像脸」区域（面积 × 居中先验 × 帧间连续性）→ 得到质心 →
//  归一化成 [-1,1] 的注视坐标（镜像：用户在画面右边，角色也往右边看）→ 平滑后交给 viewer.setGazeOverride。
//  浏览器支持原生 FaceDetector 时优先用它的人脸框中心，否则走肤色启发式（离线可用、不依赖模型下载）。
//  摄像头画面只在本地画布上分析，不会上传到任何地方。
//  detectFaceInFrame / gazeFromCentroid 是纯函数，Node 里可直接单元测试。

/** 判断一个 RGB 像素是不是肤色（YCbCr 经典区间） */
function isSkin(r, g, b) {
  const y = 0.299 * r + 0.587 * g + 0.114 * b;
  if (y < 45) return false;
  const cb = 128 - 0.168736 * r - 0.331264 * g + 0.5 * b;
  const cr = 128 + 0.5 * r - 0.418688 * g - 0.081312 * b;
  return cb >= 77 && cb <= 127 && cr >= 133 && cr <= 173;
}

/**
 * 在一帧 RGBA 像素里找「脸」（最大且最像脸的肤色连通域）。
 * @param {Uint8ClampedArray|Uint8Array} data RGBA 像素，长度 w*h*4
 * @param {object} opts { prev: {nx, ny}|null 上一帧归一化质心（连续性加权）, minRatio 最小面积占比, maxRatio 最大面积占比 }
 * @returns {{found:boolean, nx?:number, ny?:number, cx?:number, cy?:number, area:number, ratio:number}}
 */
export function detectFaceInFrame(data, w, h, { prev = null, minRatio = 0.012, maxRatio = 0.8 } = {}) {
  const n = w * h;
  const mask = new Uint8Array(n);
  let total = 0;
  for (let i = 0, p = 0; i < n; i++, p += 4) {
    if (isSkin(data[p], data[p + 1], data[p + 2])) { mask[i] = 1; total++; }
  }
  if (total < Math.max(8, n * minRatio * 0.5)) return { found: false, area: total, ratio: total / n };

  const seen = new Uint8Array(n);
  const stack = [];
  let best = null;
  for (let start = 0; start < n; start++) {
    if (!mask[start] || seen[start]) continue;
    let area = 0, sx = 0, sy = 0;
    stack.length = 0;
    stack.push(start);
    seen[start] = 1;
    while (stack.length) {
      const idx = stack.pop();
      const x = idx % w;
      const y = (idx - x) / w;
      area++; sx += x; sy += y;
      if (x > 0) { const j = idx - 1; if (mask[j] && !seen[j]) { seen[j] = 1; stack.push(j); } }
      if (x < w - 1) { const j = idx + 1; if (mask[j] && !seen[j]) { seen[j] = 1; stack.push(j); } }
      if (y > 0) { const j = idx - w; if (mask[j] && !seen[j]) { seen[j] = 1; stack.push(j); } }
      if (y < h - 1) { const j = idx + w; if (mask[j] && !seen[j]) { seen[j] = 1; stack.push(j); } }
    }
    if (area < 4) continue;
    const cx = sx / area;
    const cy = sy / area;
    const nx = cx / w;
    const ny = cy / h;
    // 居中先验：画面中央的肤色块更像正对着摄像头的人脸
    const dc = (nx - 0.5) ** 2 + (ny - 0.5) ** 2;
    const centerW = 1 / (0.22 + dc * 2.4);
    // 帧间连续性：和上一帧位置接近的块加分，避免在脸和手之间来回跳
    let contW = 1;
    if (prev) {
      const dp = (nx - prev.nx) ** 2 + (ny - prev.ny) ** 2;
      contW = 1 / (0.35 + dp * 3.2);
    }
    const score = area * centerW * centerW * contW;
    if (!best || score > best.score) best = { score, area, cx, cy, nx, ny };
  }
  if (!best) return { found: false, area: total, ratio: total / n };
  const ratio = best.area / n;
  if (ratio < minRatio || ratio > maxRatio) return { found: false, area: best.area, ratio };
  return { found: true, cx: best.cx, cy: best.cy, nx: best.nx, ny: best.ny, area: best.area, ratio };
}

/** 质心（画面归一化坐标 0..1）→ 注视方向 [-1,1]（x 镜像，和鼠标跟随方向一致：用户往右 → 角色往右看） */
export function gazeFromCentroid(nx, ny, sensitivity = 1.5) {
  const clamp = (v) => Math.max(-1, Math.min(1, v));
  const s = Number.isFinite(Number(sensitivity)) ? Number(sensitivity) : 1.5;
  return { x: clamp((0.5 - nx) * 2 * s), y: clamp((ny - 0.5) * 2 * s) };
}

const FRAME_W = 80;
const FRAME_H = 60;
const TICK_MS = 70;
const LOST_MS = 900; // 连续多久没检测到人 → 交还鼠标跟随

export class CameraFollower {
  constructor({ onGaze = () => {}, onState = () => {}, onError = () => {} } = {}) {
    this.onGaze = onGaze;
    this.onState = onState;
    this.onError = onError;
    this.running = false;
    this.deviceId = '';
    this.sensitivity = 1.5;
    this.video = null;
    this.stream = null;
    this.canvas = null;
    this.ctx = null;
    this.timer = 0;
    this._busy = false;
    this._smooth = { x: 0, y: 0 };
    this._lastFound = null;
    this._found = false;
    this._lostSince = 0;
    this._faceDetector = null;
    this._facing = 'user';
  }

  setSensitivity(v) {
    const n = Number(v);
    if (Number.isFinite(n)) this.sensitivity = Math.max(0.8, Math.min(3, n));
  }

  async listCameras() {
    try {
      if (typeof navigator === 'undefined' || !navigator.mediaDevices?.enumerateDevices) return [];
      const devs = await navigator.mediaDevices.enumerateDevices();
      return devs.filter((d) => d.kind === 'videoinput').map((d, i) => ({ deviceId: d.deviceId, label: d.label || `摄像头 ${i + 1}` }));
    } catch { return []; }
  }

  async start(deviceId = '') {
    this.stop(false);
    if (typeof navigator === 'undefined' || !navigator.mediaDevices?.getUserMedia) {
      throw new Error('当前环境不支持摄像头（请使用桌面版，或 Chrome / Edge 浏览器）');
    }
    if (typeof document === 'undefined') throw new Error('当前环境无法创建视频画布');
    const base = { width: { ideal: 320 }, height: { ideal: 240 }, frameRate: { ideal: 15 }, facingMode: 'user' };
    let stream;
    try {
      stream = await navigator.mediaDevices.getUserMedia({ audio: false, video: deviceId ? { ...base, deviceId: { exact: deviceId } } : base });
    } catch (e) {
      // 设备被拔掉 / deviceId 失效 → 回退到默认摄像头
      if (deviceId && e && (e.name === 'OverconstrainedError' || e.name === 'NotFoundError' || e.name === 'TypeError')) {
        stream = await navigator.mediaDevices.getUserMedia({ audio: false, video: base });
      } else {
        throw e;
      }
    }
    const video = document.createElement('video');
    video.muted = true;
    video.playsInline = true;
    video.autoplay = true;
    video.srcObject = stream;
    try { await video.play(); } catch { /* 有些环境 play() 会等首帧，忽略 */ }
    const canvas = document.createElement('canvas');
    canvas.width = FRAME_W;
    canvas.height = FRAME_H;
    const ctx = canvas.getContext('2d', { willReadFrequently: true });
    this.stream = stream;
    this.video = video;
    this.canvas = canvas;
    this.ctx = ctx;
    this.deviceId = deviceId;
    this.running = true;
    this._smooth = { x: 0, y: 0 };
    this._found = false;
    this._lastFound = null;
    this._lostSince = 0;
    this._busy = false;
    this._faceDetector = null;
    try {
      if (typeof window !== 'undefined' && 'FaceDetector' in window) {
        this._faceDetector = new window.FaceDetector({ fastMode: true, maxDetectedFaces: 1 });
      }
    } catch { this._faceDetector = null; }
    const track = typeof stream.getVideoTracks === 'function' ? stream.getVideoTracks()[0] : null;
    const settings = track?.getSettings?.() || {};
    const label = track?.label || '';
    this.onState({ running: true, found: false, deviceId, label, width: settings.width || 0, height: settings.height || 0 });
    this.timer = setInterval(() => { this._tick(); }, TICK_MS);
    return { label };
  }

  stop(notify = true) {
    if (this.timer) { clearInterval(this.timer); this.timer = 0; }
    try { this.stream?.getTracks?.().forEach((t) => t.stop()); } catch { /* ignore */ }
    if (this.video) { try { this.video.srcObject = null; } catch { /* ignore */ } }
    this.stream = null;
    this.video = null;
    this.canvas = null;
    this.ctx = null;
    const was = this.running;
    this.running = false;
    this._found = false;
    this._busy = false;
    if (notify && was) {
      this.onState({ running: false, found: false, deviceId: '' });
      this.onGaze({ found: false, x: 0, y: 0 });
    }
  }

  async _tick() {
    if (!this.running || this._busy) return;
    const v = this.video;
    if (!v || v.readyState < 2 || !v.videoWidth) return;
    this._busy = true;
    try {
      let found = null;
      // 1) 原生 FaceDetector（如果环境支持）→ 人脸框中心，最准
      if (this._faceDetector) {
        try {
          const faces = await this._faceDetector.detect(v);
          if (faces && faces.length) {
            const b = faces[0].boundingBox;
            found = { nx: (b.x + b.width / 2) / v.videoWidth, ny: (b.y + b.height / 2) / v.videoHeight };
          }
        } catch { this._faceDetector = null; }
      }
      // 2) 肤色 + 连通域质心（默认路径）
      if (!found && this.ctx) {
        this.ctx.drawImage(v, 0, 0, FRAME_W, FRAME_H);
        const img = this.ctx.getImageData(0, 0, FRAME_W, FRAME_H).data;
        const r = detectFaceInFrame(img, FRAME_W, FRAME_H, { prev: this._lastFound });
        if (r.found) found = { nx: r.nx, ny: r.ny };
      }
      const now = (typeof performance !== 'undefined' && performance.now) ? performance.now() : Date.now();
      if (found) {
        const g = gazeFromCentroid(found.nx, found.ny, this.sensitivity);
        // 死区：脸基本在正前方时的小抖动不带动角色
        const DEAD = 0.06;
        const tx = Math.abs(g.x) < DEAD ? 0 : g.x;
        const ty = Math.abs(g.y) < DEAD ? 0 : g.y;
        this._smooth.x += (tx - this._smooth.x) * 0.32;
        this._smooth.y += (ty - this._smooth.y) * 0.32;
        this._lastFound = { nx: found.nx, ny: found.ny };
        this._lostSince = 0;
        if (!this._found) {
          this._found = true;
          this.onState({ running: true, found: true, deviceId: this.deviceId, label: this.video?.srcObject ? (this.stream?.getVideoTracks?.()[0]?.label || '') : '' });
        }
        this.onGaze({ found: true, x: this._smooth.x, y: this._smooth.y, nx: found.nx, ny: found.ny });
      } else {
        if (!this._lostSince) this._lostSince = now;
        if (now - this._lostSince > LOST_MS) {
          if (this._found) {
            this._found = false;
            this._lastFound = null;
            this.onState({ running: true, found: false, deviceId: this.deviceId });
          }
          this.onGaze({ found: false, x: 0, y: 0 });
        }
      }
    } catch { /* 单帧失败忽略，等下一帧 */ } finally {
      this._busy = false;
    }
  }
}