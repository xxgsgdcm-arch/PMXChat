// 性能档位解析单元测试：NVIDIA 独显 / 其它独显 / 普通核显 / 老设备省电 / 手动覆盖 / 主进程 GPU 合并
import test from 'node:test';
import assert from 'node:assert/strict';
import { detectAutoTier, resolveProfile, gpuShortName, mergeNativeGpuInfo, PERF_TIERS } from '../web/js/perf.js';

const hwOf = (renderer) => {
  const full = String(renderer || '');
  const isNvidia = /nvidia|geforce|rtx\s*\d|gtx\s*\d|quadro|tesla/i.test(full);
  const isAmd = /amd\b|radeon|\bati\b/i.test(full);
  const isIntel = /intel/i.test(full);
  const isApple = /apple|metal\b/i.test(full);
  const isSoftware = /swiftshader|llvmpipe|softpipe|microsoft basic|basic render/i.test(full)
    || (!isNvidia && !isAmd && !isIntel && !isApple);
  return {
    renderer: full, vendor: '', webgl: !isSoftware, webgl2: !isSoftware,
    isNvidia, isAmd, isIntel, isApple, isSoftware,
    isDiscrete: isNvidia || (isAmd && /radeon\s+(rx|pro|\bvii\b)/i.test(full)) || /\barc\s+(a|b)\d/i.test(full),
  };
};

test('detectAutoTier：NVIDIA 独显 → nvidia 档；Angular 包装的显卡串同样识别', () => {
  assert.equal(detectAutoTier(hwOf('ANGLE (NVIDIA, NVIDIA GeForce GTX 1060 (0x00001c20) Direct3D11 vs_5_0 ps_5_0, D3D11)')), 'nvidia');
  assert.equal(detectAutoTier(hwOf('ANGLE (NVIDIA, NVIDIA GeForce RTX 4060 Laptop GPU Direct3D11, D3D11)')), 'nvidia');
  assert.equal(detectAutoTier(hwOf('ANGLE (AMD, AMD Radeon RX 6600 Direct3D11, D3D11)')), 'high');
  assert.equal(detectAutoTier(hwOf('ANGLE (Intel, Intel(R) Arc(TM) A770 Graphics Direct3D11, D3D11)')), 'high');
  assert.equal(detectAutoTier(hwOf('ANGLE (Apple, Apple M2, Metal)')), 'high');
});

test('detectAutoTier：普通核显 → balanced；老核显 / 低配机器 / 软件渲染 → eco', () => {
  assert.equal(detectAutoTier(hwOf('ANGLE (Intel, Intel(R) UHD Graphics 630 Direct3D11, D3D11)'), { cores: 8, memGb: 8 }), 'balanced');
  assert.equal(detectAutoTier(hwOf('ANGLE (Intel, Intel(R) HD Graphics 4000 Direct3D11, D3D11)'), { cores: 8, memGb: 8 }), 'eco');
  assert.equal(detectAutoTier(hwOf('ANGLE (Intel, Intel(R) HD Graphics 620 Direct3D11, D3D11)'), { cores: 2, memGb: 4 }), 'eco');
  assert.equal(detectAutoTier(hwOf('ANGLE (Intel, Intel(R) UHD Graphics 630 Direct3D11, D3D11)'), { cores: 4, memGb: 4 }), 'eco');
  assert.equal(detectAutoTier(hwOf('ANGLE (Google, Vulkan 1.3.0 (SwiftShader Device (Subzero) (0x0000C0DE)), SwiftShader driver)')), 'eco');
});

test('PERF_TIERS：NVIDIA 档画质最高，老设备省电档关抗锯齿 / 30fps / 精简界面', () => {
  assert.equal(PERF_TIERS.nvidia.fps, 60);
  assert.equal(PERF_TIERS.nvidia.antialias, true);
  assert.equal(PERF_TIERS.nvidia.anisotropy, 16);
  assert.equal(PERF_TIERS.nvidia.dprCap, 2);
  assert.equal(PERF_TIERS.nvidia.particles, 72);
  assert.equal(PERF_TIERS.eco.fps, 30);
  assert.equal(PERF_TIERS.eco.antialias, false);
  assert.equal(PERF_TIERS.eco.anisotropy, 1);
  assert.ok(PERF_TIERS.nvidia.particles > PERF_TIERS.balanced.particles && PERF_TIERS.balanced.particles > PERF_TIERS.eco.particles);
});

test('resolveProfile：auto 按硬件选档；手动档覆盖自动；帧率 / 像素比手动覆盖', () => {
  const hw = hwOf('ANGLE (NVIDIA, NVIDIA GeForce GTX 1060 Direct3D11, D3D11)');
  const auto = resolveProfile({ mode: 'auto' }, hw);
  assert.equal(auto.tier, 'nvidia');
  assert.equal(auto.autoTier, 'nvidia');
  assert.equal(auto.fps, 60);
  assert.equal(auto.fpsAuto, true);
  assert.equal(auto.dprCap, 2);

  const eco = resolveProfile({ mode: 'auto', adaptive: false, pauseWhenHidden: false, showHud: true }, hwOf('SwiftShader'));
  assert.equal(eco.tier, 'eco');
  assert.equal(eco.fps, 30);
  assert.equal(eco.cssLite, true);
  assert.equal(eco.antialias, false);
  assert.equal(eco.adaptive, false);
  assert.equal(eco.pauseWhenHidden, false);
  assert.equal(eco.showHud, true);

  const manual = resolveProfile({ mode: 'eco', targetFps: 45, maxPixelRatio: 0.8 }, hw);
  assert.equal(manual.tier, 'eco');
  assert.equal(manual.autoTier, 'nvidia');
  assert.equal(manual.fps, 45);
  assert.equal(manual.fpsAuto, false);
  assert.equal(manual.dprCap, 0.8);
  assert.equal(manual.dprAuto, false);

  // 非法档位回退 auto；nvidia 手动档在非 NVIDIA 机器上给出 mismatch 提示
  assert.equal(resolveProfile({ mode: 'hacker' }, hw).tier, 'nvidia');
  assert.equal(resolveProfile({ mode: 'nvidia' }, hwOf('Intel UHD Graphics 630')).mismatch, true);
  assert.equal(resolveProfile({ mode: 'nvidia' }, hw).mismatch, false);
});

test('gpuShortName：从 ANGLE 串里提取干净的显卡名', () => {
  assert.match(gpuShortName({ renderer: 'ANGLE (NVIDIA, NVIDIA GeForce GTX 1060 (0x00001c20) Direct3D11 vs_5_0 ps_5_0, D3D11)' }), /NVIDIA GeForce GTX 1060/);
  assert.match(gpuShortName({ renderer: 'ANGLE (Intel, Intel(R) UHD Graphics 630 Direct3D11, D3D11)' }), /Intel/);
  assert.equal(gpuShortName({ renderer: 'SwiftShader', isSoftware: true }).length > 0, true);
  assert.equal(gpuShortName({ renderer: '', isSoftware: true }), '软件渲染（未启用 GPU）');
});

test('mergeNativeGpuInfo：仅当激活显卡是 NVIDIA 才升级为 nvidia 判定；有独显但核显在用时保留提示', () => {
  const intelHw = hwOf('ANGLE (Intel, Intel(R) UHD Graphics 630 Direct3D11, D3D11)');
  const hybridIntelActive = mergeNativeGpuInfo(intelHw, {
    ok: true,
    devices: [{ vendorId: 0x8086, deviceId: 0x591b, active: true }, { vendorId: 0x10de, deviceId: 0x1c20, active: false }],
    glRenderer: 'ANGLE (Intel, Intel(R) UHD Graphics 630 Direct3D11, D3D11)',
    forceHighPerfGpu: true,
  });
  assert.equal(hybridIntelActive.hasNvidiaDevice, true);
  assert.equal(hybridIntelActive.activeIsNvidia, false);
  assert.equal(detectAutoTier(hybridIntelActive, { cores: 8, memGb: 8 }), 'balanced');
  assert.equal(hybridIntelActive.native.forceHighPerfGpu, true);

  const hybridNvidiaActive = mergeNativeGpuInfo(intelHw, {
    ok: true,
    devices: [{ vendorId: 0x8086, deviceId: 0x591b, active: false }, { vendorId: 0x10de, deviceId: 0x1c20, active: true }],
    glRenderer: 'ANGLE (NVIDIA, NVIDIA GeForce GTX 1060 Direct3D11, D3D11)',
    forceHighPerfGpu: true,
  });
  assert.equal(hybridNvidiaActive.activeIsNvidia, true);
  assert.equal(hybridNvidiaActive.isNvidia, true);
  assert.equal(detectAutoTier(hybridNvidiaActive), 'nvidia');
  // 非桌面环境 / 查询失败：原样返回
  const same = mergeNativeGpuInfo(intelHw, null);
  assert.equal(same.isNvidia, false);
  assert.equal(same.native, null);
});