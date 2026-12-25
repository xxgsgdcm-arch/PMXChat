// 配置模块 单元测试：深合并、密钥脱敏/还原、默认值
import test from 'node:test';
import assert from 'node:assert/strict';
import { DEFAULT_CONFIG, DEFAULT_EMOTIONS, SECRET_MASK, deepMerge, maskConfig, unmaskConfig } from '../server/config.mjs';

const sample = () => ({
  mode: 'direct',
  llm: { baseUrl: 'https://api.deepseek.com/v1', apiKey: 'sk-real-key', model: 'deepseek-chat', temperature: 0.8 },
  tts: { enabled: true, engine: 'edge', openai: { apiKey: 'oa-key', voice: 'alloy' } },
  asr: { apiKey: '' },
  astrbot: { token: 'tok-123', selfId: 10001, userId: 10000, groupId: 0 },
  character: { name: '小光', scale: 1, emotions: structuredClone(DEFAULT_EMOTIONS) },
});

test('deepMerge：只覆盖提供的字段，不改原对象', () => {
  const base = sample();
  const out = deepMerge(base, { llm: { model: 'gpt-4o-mini' }, character: { scale: 1.2 } });
  assert.equal(out.llm.model, 'gpt-4o-mini');
  assert.equal(out.llm.baseUrl, base.llm.baseUrl); // 未提供字段保留
  assert.equal(out.character.scale, 1.2);
  assert.equal(base.llm.model, 'deepseek-chat'); // 原对象未被修改
  assert.notEqual(out.llm, base.llm);
});

test('deepMerge：数组整体替换、undefined 忽略', () => {
  const out = deepMerge({ a: [1, 2, 3], b: 2 }, { a: [9], b: undefined });
  assert.deepEqual(out, { a: [9], b: 2 });
});

test('maskConfig：密钥替换为哨兵并标记 secretsSet', () => {
  const { config, secretsSet } = maskConfig(sample());
  assert.equal(config.llm.apiKey, SECRET_MASK);
  assert.equal(config.tts.openai.apiKey, SECRET_MASK);
  assert.equal(config.astrbot.token, SECRET_MASK);
  assert.equal(config.asr.apiKey, '');
  assert.equal(secretsSet['llm.apiKey'], true);
  assert.equal(secretsSet['tts.openai.apiKey'], true);
  assert.equal(secretsSet['asr.apiKey'], false);
  assert.equal(secretsSet['astrbot.token'], true);
});

test('unmaskConfig：哨兵还原为旧密钥；新值原样保留；空串表示删除', () => {
  const oldCfg = sample();
  const masked = maskConfig(oldCfg).config;

  // 原样回传脱敏配置 → 密钥不变
  const back = unmaskConfig(structuredClone(masked), oldCfg);
  assert.equal(back.llm.apiKey, 'sk-real-key');
  assert.equal(back.tts.openai.apiKey, 'oa-key');
  assert.equal(back.astrbot.token, 'tok-123');

  // 填写新 key → 覆盖
  const patched = structuredClone(masked);
  patched.llm.apiKey = 'sk-new-key';
  assert.equal(unmaskConfig(patched, oldCfg).llm.apiKey, 'sk-new-key');

  // 清空字段 → 删除密钥
  const cleared = structuredClone(masked);
  cleared.llm.apiKey = '';
  assert.equal(unmaskConfig(cleared, oldCfg).llm.apiKey, '');
});

test('unmaskConfig：数字字段越界时被夹紧或回退默认值', () => {
  const out = unmaskConfig({
    llm: { temperature: 9, maxTokens: -5, contextTurns: 'abc' },
    server: { port: 999999 },
    character: { scale: 100, lipSensitivity: 0 },
    astrbot: { selfId: -3, userId: 'x', groupId: -1 },
  }, sample());
  assert.equal(out.llm.temperature, 2);
  assert.equal(out.llm.maxTokens, 16);
  assert.equal(out.llm.contextTurns, 12);
  assert.equal(out.server.port, 65535);
  assert.equal(out.character.scale, 10);
  assert.equal(out.character.lipSensitivity, 0.1);
  assert.equal(out.astrbot.selfId, 1);
  assert.equal(out.astrbot.userId, 10000);
  assert.equal(out.astrbot.groupId, 0);
});

test('DEFAULT_CONFIG 完整性：关键默认值存在', () => {
  assert.equal(DEFAULT_CONFIG.server.port, 8765);
  assert.equal(DEFAULT_CONFIG.mode, 'direct');
  assert.equal(DEFAULT_CONFIG.tts.engine, 'edge');
  assert.equal(DEFAULT_CONFIG.tts.openai.style, 'auto');
  assert.equal(DEFAULT_CONFIG.tts.openai.language, 'zh');
  assert.equal(DEFAULT_CONFIG.character.naturalIdle, true);
  assert.equal(DEFAULT_CONFIG.character.eyeFollow, true);
  assert.equal(DEFAULT_CONFIG.character.textLipSync, true);
  assert.equal(DEFAULT_CONFIG.character.headPat, true);
  assert.equal(DEFAULT_CONFIG.asr.engine, 'browser');
  assert.equal(DEFAULT_CONFIG.astrbot.wsUrl, 'ws://127.0.0.1:6199/ws');
  assert.deepEqual(Object.keys(DEFAULT_CONFIG.character.emotions).sort(), ['angry', 'happy', 'sad', 'shy', 'surprised', 'think', 'wink']);
  for (const [k, v] of Object.entries(DEFAULT_EMOTIONS)) assert.ok(v.length > 0, k);
});

test('外观 ui 默认值：开启动画 / 液态玻璃 / 边缘栏 / 场景', () => {
  assert.equal(DEFAULT_CONFIG.ui.splash.enabled, true);
  assert.equal(DEFAULT_CONFIG.ui.splash.style, 'aurora');
  assert.equal(DEFAULT_CONFIG.ui.splash.duration, 'normal');
  assert.equal(DEFAULT_CONFIG.ui.splash.photoBlur, 14);
  assert.ok(DEFAULT_CONFIG.ui.splash.tagline.length > 0);
  assert.equal(DEFAULT_CONFIG.ui.glass.enabled, true);
  assert.equal(DEFAULT_CONFIG.ui.glass.blur, 22);
  assert.equal(DEFAULT_CONFIG.ui.dock.preset, 'liquid');
  assert.equal(DEFAULT_CONFIG.ui.dock.side, 'right');
  assert.equal(DEFAULT_CONFIG.ui.dock.width, 224);
  assert.equal(DEFAULT_CONFIG.ui.dock.accent, '#6ea8ff');
  assert.equal(DEFAULT_CONFIG.ui.scene.rel, '');
  assert.equal(DEFAULT_CONFIG.ui.scene.visible, true);
  assert.equal(DEFAULT_CONFIG.ui.scene.scale, 1);
});

test('unmaskConfig：ui 数值夹紧 + 枚举非法值回退默认', () => {
  const out = unmaskConfig({
    ui: {
      splash: { style: 'hacker', duration: 'forever', enabled: false, tagline: '  测试标语  ', photoBlur: 999 },
      glass: { enabled: false, blur: 999, alpha: -1 },
      dock: { preset: 'unknown', side: 'top', width: 9999, radius: -5, opacity: 5, blur: 99, compact: true },
      scene: { rel: 'scenes/x.glb', scale: 123, visible: false },
    },
  }, sample());
  assert.equal(out.ui.splash.style, 'aurora');
  assert.equal(out.ui.splash.duration, 'normal');
  assert.equal(out.ui.splash.enabled, false);
  assert.equal(out.ui.splash.photoBlur, 40);
  assert.equal(out.ui.glass.enabled, false);
  assert.equal(out.ui.glass.blur, 48);
  assert.equal(out.ui.glass.alpha, 0);
  assert.equal(out.ui.dock.preset, 'liquid');
  assert.equal(out.ui.dock.side, 'right');
  assert.equal(out.ui.dock.width, 360);
  assert.equal(out.ui.dock.radius, 0);
  assert.equal(out.ui.dock.opacity, 1);
  assert.equal(out.ui.dock.blur, 40);
  assert.equal(out.ui.dock.compact, true);
  assert.equal(out.ui.scene.rel, 'scenes/x.glb');
  assert.equal(out.ui.scene.scale, 10);
  assert.equal(out.ui.scene.visible, false);
});

test('性能 performance 默认值：自动档 / 自适应 / 隐藏暂停 / NVIDIA 独显策略', () => {
  const p = DEFAULT_CONFIG.performance;
  assert.equal(p.mode, 'auto');
  assert.equal(p.targetFps, 0);
  assert.equal(p.maxPixelRatio, 0);
  assert.equal(p.adaptive, true);
  assert.equal(p.pauseWhenHidden, true);
  assert.equal(p.showHud, false);
  assert.equal(p.forceHighPerfGpu, true);
});

test('unmaskConfig：performance 数值夹紧 + 枚举非法值回退 auto', () => {
  const out = unmaskConfig({
    performance: { mode: 'quantum', targetFps: 9999, maxPixelRatio: -2, adaptive: false, showHud: true },
  }, sample());
  assert.equal(out.performance.mode, 'auto');
  assert.equal(out.performance.targetFps, 240);
  assert.equal(out.performance.maxPixelRatio, 0);
  assert.equal(out.performance.adaptive, false);
  assert.equal(out.performance.showHud, true);
  for (const mode of ['auto', 'nvidia', 'high', 'balanced', 'eco']) {
    assert.equal(unmaskConfig({ performance: { mode, targetFps: 0, maxPixelRatio: 0 } }, sample()).performance.mode, mode);
  }
});

test('v9 默认值：摄像头跟随 / 久未说话主动开口', () => {
  const c = DEFAULT_CONFIG.character;
  assert.equal(c.cameraFollow, false);
  assert.equal(c.cameraSensitivity, 1.5);
  const it = DEFAULT_CONFIG.idleTalk;
  assert.equal(it.enabled, true);
  assert.equal(it.idleSeconds, 180);
  assert.equal(it.maxPrompts, 2);
  assert.equal(it.useLLM, true);
  assert.ok(it.lines.length >= 4 && it.lines.every((s) => typeof s === 'string' && s.length > 0));
});

test('unmaskConfig：摄像头灵敏度 / 主动搭话秒数与次数夹紧', () => {
  const out = unmaskConfig({
    character: { cameraFollow: true, cameraSensitivity: 99 },
    idleTalk: { idleSeconds: 1, maxPrompts: 99, useLLM: false, enabled: false },
  }, sample());
  assert.equal(out.character.cameraFollow, true);
  assert.equal(out.character.cameraSensitivity, 3);
  assert.equal(out.idleTalk.idleSeconds, 15);
  assert.equal(out.idleTalk.maxPrompts, 10);
  assert.equal(out.idleTalk.useLLM, false);
  assert.equal(out.idleTalk.enabled, false);
  assert.equal(unmaskConfig({ idleTalk: { idleSeconds: 'abc', maxPrompts: -3 } }, sample()).idleTalk.idleSeconds, 180);
  assert.equal(unmaskConfig({ idleTalk: { maxPrompts: -3 } }, sample()).idleTalk.maxPrompts, 1);
});

test('normalizeIdleLines：去空白 / 去重 / 限长（20 条 × 80 字）', async () => {
  const { normalizeIdleLines } = await import('../server/config.mjs');
  assert.deepEqual(normalizeIdleLines('not array'), []);
  const out = normalizeIdleLines(['  在吗？ ', '在吗？', '', '   ', '喂——', '长'.repeat(120)]);
  assert.equal(out.length, 3);
  assert.equal(out[0], '在吗？');
  assert.equal(out[1], '喂——');
  assert.equal(out[2].length, 80);
  assert.equal(normalizeIdleLines(Array.from({ length: 30 }, (_, i) => `第${i}句`)).length, 20);
});