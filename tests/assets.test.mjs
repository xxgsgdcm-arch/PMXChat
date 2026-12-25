// 资产扫描 / 路径安全 / 内置测试夹具（PMX+VMD）校验
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { ASSETS_DIR, MODELS_DIR, MOTIONS_DIR, DEFAULT_EMOTIONS } from '../server/config.mjs';
import { scanAssets, motionNames, emotionNames, safeJoin } from '../server/assets.mjs';

test('scanAssets：能扫描到内置夹具模型与动作', () => {
  const a = scanAssets();
  assert.ok(Array.isArray(a.models) && Array.isArray(a.motions));
  const model = a.models.find((m) => m.rel === 'models/_fixture/chibi.pmx');
  assert.ok(model, `应有夹具模型 chibi.pmx：${JSON.stringify(a.models.map((m) => m.rel))}`);
  assert.equal(model.ext, 'pmx');
  assert.equal(model.url, '/assets/models/_fixture/chibi.pmx');
  assert.ok(model.size > 1000);

  const names = a.motions.map((m) => m.name).sort();
  for (const want of ['dance', 'jump', 'nod', 'wave', '待机']) assert.ok(names.includes(want), `缺少动作 ${want}`);
  const idle = a.motions.find((m) => m.name === '待机');
  assert.equal(idle.url, '/assets/motions/' + encodeURIComponent('待机.vmd'));
});

test('夹具文件头：PMX 魔数与 VMD 签名合法', () => {
  const pmx = fs.readFileSync(path.join(MODELS_DIR, '_fixture', 'chibi.pmx'));
  assert.equal(pmx.subarray(0, 4).toString('latin1'), 'PMX ');
  for (const n of ['待机', 'wave', 'nod', 'jump', 'dance']) {
    const buf = fs.readFileSync(path.join(MOTIONS_DIR, n + '.vmd'));
    const sig = buf.subarray(0, 25).toString('latin1').replace(/\0+$/, '');
    assert.match(sig, /^Vocaloid Motion Data 0002/, `${n}.vmd 签名：${sig}`);
  }
});

test('motionNames / emotionNames', () => {
  assert.ok(motionNames().includes('wave'));
  const names = emotionNames({ character: { emotions: { ...DEFAULT_EMOTIONS, neutral: [] } } });
  assert.ok(names.includes('happy') && names.includes('shy'));
  assert.ok(!names.includes('neutral'));
});

test('safeJoin：阻止目录穿越与非法文件名', () => {
  const base = path.join(ASSETS_DIR, 'models');
  const ok = safeJoin(base, '角色A/角色.pmx');
  assert.equal(ok, path.join(base, '角色A', '角色.pmx'));
  // 前导斜杠被当作相对路径处理（始终落在 base 之内）
  assert.equal(safeJoin(base, '/etc/passwd'), path.join(base, 'etc', 'passwd'));
  for (const bad of ['', '.', '..', '../config.json', 'a/../../x.pmx', 'C:/Windows/win.ini', 'a/b\0.pmx', 'a/b:c.pmx', 'a/b?.pmx']) {
    assert.throws(() => safeJoin(base, bad), `应拒绝：${JSON.stringify(bad)}`);
  }
});