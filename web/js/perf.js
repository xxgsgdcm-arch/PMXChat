// 性能与画质：设备探测 → 档位解析（NVIDIA 独显 / 高画质 / 均衡 / 老设备省电）→ 运行时自适应调节
// 自动档位规则：
//   NVIDIA 独显（GeForce/RTX/GTX/Quadro…）  → nvidia：满分辨率 ×2、抗锯齿、16× 各向异性过滤、60fps、全部粒子
//   AMD / Apple / Intel Arc 独显            → high：高画质
//   普通核显（近几代 Intel/UHD）             → balanced：均衡（分辨率上限 1.35、4× 各向异性、削减粒子保持 60fps）
//   老设备（老核显 HD3000–6000/GMA、低核心低内存、软件渲染） → eco：省电（关抗锯齿、≤1 像素比、30fps、极简粒子、CSS 降级）
export const PERF_MODES = ['auto', 'nvidia', 'high', 'balanced', 'eco'];

export const PERF_TIERS = {
  nvidia: {
    key: 'nvidia', label: 'NVIDIA 独显加速', short: 'NVIDIA',
    dprCap: 2, fps: 60, antialias: true, anisotropy: 16, particles: 72,
    cssLite: false, minScale: 0.8,
  },
  high: {
    key: 'high', label: '高画质', short: '高画质',
    dprCap: 2, fps: 60, antialias: true, anisotropy: 8, particles: 64,
    cssLite: false, minScale: 0.7,
  },
  balanced: {
    key: 'balanced', label: '均衡', short: '均衡',
    dprCap: 1.35, fps: 60, antialias: true, anisotropy: 4, particles: 44,
    cssLite: false, minScale: 0.65,
  },
  eco: {
    key: 'eco', label: '省电 · 老设备', short: '省电',
    dprCap: 1, fps: 30, antialias: false, anisotropy: 1, particles: 14,
    cssLite: true, minScale: 0.6,
  },
};

const clamp = (v, a, b) => Math.min(b, Math.max(a, v));

/** 探测渲染用的 GPU：WebGL 的 UNMASKED_RENDERER_WEBGL（Chromium/Electron 会给出真实显卡名） */
export function probeGPU() {
  const out = {
    renderer: '', vendor: '', webgl: false, webgl2: false,
    isNvidia: false, isAmd: false, isIntel: false, isApple: false, isSoftware: false, isDiscrete: false,
  };
  try {
    const canvas = document.createElement('canvas');
    const gl = canvas.getContext('webgl2') || canvas.getContext('webgl') || canvas.getContext('experimental-webgl');
    if (!gl) { out.isSoftware = true; return out; }
    out.webgl = true;
    out.webgl2 = typeof WebGL2RenderingContext !== 'undefined' && gl instanceof WebGL2RenderingContext;
    const dbg = gl.getExtension('WEBGL_debug_renderer_info');
    out.renderer = String(dbg ? gl.getParameter(dbg.UNMASKED_RENDERER_WEBGL) : gl.getParameter(gl.RENDERER) || '').trim();
    out.vendor = String(dbg ? gl.getParameter(dbg.UNMASKED_VENDOR_WEBGL) : gl.getParameter(gl.VENDOR) || '').trim();
    const full = `${out.renderer} ${out.vendor}`;
    out.isNvidia = /nvidia|geforce|rtx\s*\d|gtx\s*\d|quadro|tesla/i.test(full);
    out.isAmd = /amd\b|radeon|\bati\b/i.test(full);
    out.isIntel = /intel/i.test(full);
    out.isApple = /apple|metal\b/i.test(full);
    out.isSoftware = /swiftshader|llvmpipe|softpipe|microsoft basic|basic render/i.test(full)
      || (!out.isNvidia && !out.isAmd && !out.isIntel && !out.isApple);
    out.isDiscrete = out.isNvidia
      || (out.isAmd && /radeon\s+(rx|pro|\bvii\b)/i.test(out.renderer))
      || /\barc\s+(a|b)\d/i.test(out.renderer);
    try { gl.getExtension('WEBGL_lose_context')?.loseContext?.(); } catch {}
  } catch {
    out.isSoftware = true;
  }
  return out;
}

/** 根据硬件特征推断自动档位（不读取配置时使用） */
export function detectAutoTier(hw = {}, env = {}) {
  if (hw.isNvidia) return 'nvidia';
  if (hw.isSoftware || !hw.webgl) return 'eco';
  if (hw.isApple || (hw.isAmd && hw.isDiscrete)) return 'high';
  const cores = Number(env.cores ?? (typeof navigator !== 'undefined' ? navigator.hardwareConcurrency : 4)) || 4;
  const mem = Number(env.memGb ?? (typeof navigator !== 'undefined' ? navigator.deviceMemory : 0)) || 0; // GB（Chromium 提供，可能缺省）
  if (hw.isAmd) return 'balanced';
  if (hw.isIntel) {
    const r = String(hw.renderer || '');
    if (/\barc\b/i.test(r)) return 'high';
    // 老核显：HD Graphics 2000–6000 / GMA / UHD 600–620；或 4 核及以下 + 4GB 及以下内存的机器
    const oldIgpu = /gma|hd graphics\s*(2000|2500|3000|4000|4200|4400|4600|5000|5300|5500|6000|6300)\b|uhd graphics\s*(600|605|615|617|620)\b/i.test(r);
    const weak = cores <= 4 && (mem === 0 || mem <= 4);
    if (oldIgpu || weak) return 'eco';
    return 'balanced';
  }
  return 'balanced';
}

/** 把显卡全名洗成适合展示的短名 */
export function gpuShortName(hw = {}) {
  const r = String(hw.renderer || '').replace(/\s+/g, ' ').trim();
  if (!r) return hw.isSoftware ? '软件渲染（未启用 GPU）' : '未知显卡';
  if (hw.isSoftware || /swiftshader|llvmpipe|basic render/i.test(r)) return '软件渲染（未启用 GPU）';
  const m = r.match(/NVIDIA\s+(?:GeForce\s+)?(?:RTX|GTX)?\s*[A-Z0-9 ]{2,24}/i)
    || r.match(/AMD\s+(?:Radeon\s+)?[A-Z0-9 ]{2,24}/i)
    || r.match(/Intel(?:\(R\))?\s+(?:Arc\s+)?(?:UHD|HD|Iris)?\s*(?:Graphics)?\s*[A-Z0-9() ]{0,18}/i);
  const raw = m ? m[0] : r;
  return raw.replace(/[(),]|Direct3D.*|D3D\d+.*|vs_\d.*|ps_\d.*|\(0x[0-9a-f]+\)/gi, ' ').replace(/\s+/g, ' ').trim().slice(0, 46) || r.slice(0, 46);
}

/** 配置 + 硬件 → 最终生效的运行档位（profile） */
export function resolveProfile(cfg = {}, hw = {}, env = {}) {
  const mode = PERF_MODES.includes(cfg.mode) ? cfg.mode : 'auto';
  const autoTier = detectAutoTier(hw, env);
  const tier = mode === 'auto' ? autoTier : mode;
  const base = PERF_TIERS[tier] || PERF_TIERS.balanced;
  const fpsOv = Number(cfg.targetFps) > 0 ? clamp(Math.round(Number(cfg.targetFps)), 15, 240) : 0;
  const dprOv = Number(cfg.maxPixelRatio) > 0 ? clamp(Number(cfg.maxPixelRatio), 0.5, 3) : 0;
  return {
    mode, tier, autoTier,
    label: base.label, short: base.short,
    fps: fpsOv || base.fps,
    fpsAuto: !fpsOv,
    dprCap: dprOv || base.dprCap,
    dprAuto: !dprOv,
    antialias: base.antialias,
    anisotropy: base.anisotropy,
    particles: base.particles,
    cssLite: base.cssLite,
    minScale: base.minScale,
    adaptive: cfg.adaptive !== false,
    pauseWhenHidden: cfg.pauseWhenHidden !== false,
    showHud: Boolean(cfg.showHud),
    forceHighPerfGpu: cfg.forceHighPerfGpu !== false,
    // 手动选了 nvidia 档但硬件不是 NVIDIA：提示用户"该档位只对 NVIDIA 独显生效"
    mismatch: mode === 'nvidia' && !hw.isNvidia,
  };
}

/** 合并主进程（Electron）返回的真实 GPU 列表：补充是否有激活的独显 / 驱动版本，用于面板展示 */
export function mergeNativeGpuInfo(hw = {}, native = null) {
  if (!native || !native.ok) return { ...hw, native: null };
  const devices = Array.isArray(native.devices) ? native.devices : [];
  const vendorName = (id) => ({ 0x10de: 'NVIDIA', 0x1002: 'AMD', 0x8086: 'Intel', 0x106b: 'Apple' }[id] || '');
  const named = devices.map((d) => ({ ...d, vendor: vendorName(d.vendorId) }));
  const hasNvidia = named.some((d) => d.vendorId === 0x10de) || /nvidia/i.test(native.glRenderer || '');
  // active=true 的显卡才是真正在渲染的那块：只有 NVIDIA 处于激活状态才把硬件判定升级为 NVIDIA 独显档
  const active = named.find((d) => d.active);
  const activeIsNvidia = active ? active.vendorId === 0x10de : (/nvidia/i.test(native.glRenderer || ''));
  const out = {
    ...hw,
    glyph: native.glRenderer || hw.renderer,
    native: { devices: named, featureStatus: native.featureStatus || {}, forceHighPerfGpu: Boolean(native.forceHighPerfGpu), glRenderer: native.glRenderer || '' },
    hasNvidiaDevice: hasNvidia,
    activeVendor: active?.vendor || '',
    activeIsNvidia,
  };
  if (activeIsNvidia && !out.isNvidia) {
    out.isNvidia = true;
    out.isDiscrete = true;
    out.isSoftware = false;
  }
  return out;
}