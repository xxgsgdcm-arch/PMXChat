// .blend 拆包模块 单元测试：文件头 / 字段名 / 解压 / GLB 导出 / 真样本（存在时）
import test from 'node:test';
import assert from 'node:assert/strict';
import zlib from 'node:zlib';
import fs from 'node:fs';
import path from 'node:path';
import { parseFieldName, parseBlendHeader, decompressBlend, parseBlend, buildGLB, blendToGLB } from '../server/blend.mjs';

test('parseFieldName：指针前缀、数组维度、普通字段', () => {
  assert.deepEqual(parseFieldName('*next'), { base: 'next', count: 1, ptrDepth: 1 });
  assert.deepEqual(parseFieldName('**mat'), { base: 'mat', count: 1, ptrDepth: 2 });
  assert.deepEqual(parseFieldName('co[3]'), { base: 'co', count: 3, ptrDepth: 0 });
  assert.deepEqual(parseFieldName('mat[4][4]'), { base: 'mat', count: 16, ptrDepth: 0 });
  assert.deepEqual(parseFieldName('name[66]'), { base: 'name', count: 66, ptrDepth: 0 });
  assert.deepEqual(parseFieldName('obmat'), { base: 'obmat', count: 1, ptrDepth: 0 });
});

test('parseBlendHeader：2.8–4.x 旧头（8 字节指针 / 4 字节指针）', () => {
  const h8 = parseBlendHeader(Buffer.from('BLENDER-v306' + 'x'.repeat(16)));
  assert.equal(h8.v5, false);
  assert.equal(h8.ptrSize, 8);
  assert.equal(h8.le, true);
  assert.equal(h8.version, '306');
  assert.equal(h8.headerStart, 12);
  assert.equal(h8.bheadSize, 4 + 4 + 8 + 4 + 4);
  const h4 = parseBlendHeader(Buffer.from('BLENDER_v402' + 'x'.repeat(16)));
  assert.equal(h4.ptrSize, 4);
  assert.equal(h4.version, '402');
  assert.equal(h4.bheadSize, 20);
  const big = parseBlendHeader(Buffer.from('BLENDER-V279' + 'x'.repeat(16)));
  assert.equal(big.le, false);
});

test('parseBlendHeader：Blender 5.0+ 新头（17 字节）', () => {
  const h = parseBlendHeader(Buffer.from('BLENDER17-00v0503' + 'x'.repeat(16)));
  assert.equal(h.v5, true);
  assert.equal(h.ptrSize, 8);
  assert.equal(h.le, true);
  assert.equal(h.version, '0503');
  assert.equal(h.headerStart, 17);
  assert.equal(h.bheadSize, 4 + 4 + 8 + 8 + 8);
});

test('parseBlendHeader / decompressBlend：非法输入给出可读错误', () => {
  assert.throws(() => parseBlendHeader(Buffer.from('NOT_A_BLEND_FILE')), /不是有效的 \.blend/);
  assert.throws(() => decompressBlend(Buffer.from('random garbage bytes here')), /不是有效的 \.blend/);
});

test('decompressBlend：未压缩 / gzip 透传与解压', () => {
  const plain = Buffer.from('BLENDER-v306' + 'A'.repeat(64));
  assert.deepEqual(decompressBlend(plain), plain);
  const gz = zlib.gzipSync(plain);
  assert.deepEqual(decompressBlend(gz), plain);
  // 旧式压缩：12 字节明文文件头 + 压缩后的主体
  const body = Buffer.from('A'.repeat(2048));
  const oldGz = Buffer.concat([Buffer.from('BLENDER-v306'), zlib.gzipSync(body)]);
  assert.deepEqual(decompressBlend(oldGz), Buffer.concat([Buffer.from('BLENDER-v306'), body]));
});

test('decompressBlend：zstd 单帧与多帧连续拼接（Blender 3.0+ 压缩）', (t) => {
  if (typeof zlib.zstdCompressSync !== 'function' || typeof zlib.zstdDecompressSync !== 'function') {
    t.skip('当前 Node 不支持 zstd');
    return;
  }
  const plain = Buffer.from('BLENDER-v306' + 'B'.repeat(4096));
  const z = zlib.zstdCompressSync(plain);
  assert.deepEqual(decompressBlend(z), plain);
  const a = Buffer.from('BLENDER-v306' + 'C'.repeat(1500));
  const b = Buffer.from('D'.repeat(900));
  const multi = Buffer.concat([zlib.zstdCompressSync(a), zlib.zstdCompressSync(b)]);
  assert.deepEqual(decompressBlend(multi), Buffer.concat([a, b]));
});

function mkScene({ withUV = false, alpha = 0 } = {}) {
  const positions = new Float32Array([0, 0, 0, 1, 0, 0, 0, 1, 0, 0, 0, 1]);
  const faces = [{ verts: [0, 1, 2], mat: 0 }, { verts: [0, 2, 3], mat: 0 }];
  const ob = {
    name: 'Tri',
    matrix: [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 2, 3, 4, 1],
    positions,
    faces,
    materials: [{ name: 'Mat', color: [0.5, 0.6, 0.7], alpha }],
  };
  if (withUV) ob.uvs = [0, 0, 1, 0, 0, 1, 0, 0, 0, 1, 0, 1];
  return { version: '306', ptrSize: 8, objects: [ob], materials: [] };
}

function readGLB(glb) {
  assert.equal(glb.readUInt32LE(0), 0x46546c67, 'glTF 魔数');
  assert.equal(glb.readUInt32LE(4), 2, 'glTF 版本 2');
  assert.equal(glb.readUInt32LE(8), glb.length, 'GLB 总长度');
  const jsonLen = glb.readUInt32LE(12);
  assert.equal(glb.readUInt32LE(16), 0x4e4f534a);
  const json = JSON.parse(glb.subarray(20, 20 + jsonLen).toString('utf8'));
  const binLen = glb.readUInt32LE(20 + jsonLen);
  assert.equal(glb.readUInt32LE(24 + jsonLen), 0x004e4942);
  return { json, bin: glb.subarray(28 + jsonLen, 28 + jsonLen + binLen) };
}

test('buildGLB：无 UV 网格 → 合法 GLB（节点矩阵 / 索引 / POSITION / 材质）', () => {
  const glb = buildGLB(mkScene({ alpha: 0 }));
  const { json, bin } = readGLB(glb);
  assert.equal(json.asset.version, '2.0');
  assert.equal(json.nodes.length, 1);
  assert.equal(json.nodes[0].name, 'Tri');
  assert.equal(json.nodes[0].mesh, 0);
  assert.ok(Array.isArray(json.nodes[0].matrix) && json.nodes[0].matrix.length === 16);
  assert.deepEqual(json.nodes[0].matrix.slice(12, 15), [2, 3, 4]);
  assert.equal(json.meshes[0].primitives.length, 1);
  const prim = json.meshes[0].primitives[0];
  assert.ok(prim.attributes.POSITION >= 0);
  assert.ok(prim.indices >= 0);
  // 2 个三角形 = 6 个索引
  assert.equal(json.accessors[prim.indices].count, 6);
  assert.equal(json.accessors[prim.attributes.POSITION].count, 4);
  const posAcc = json.accessors[prim.attributes.POSITION];
  const pv = json.bufferViews[posAcc.bufferView];
  const xyz = new Float32Array(bin.buffer, bin.byteOffset + pv.byteOffset, 12);
  assert.deepEqual([...xyz.slice(0, 3)], [0, 0, 0]);
  assert.deepEqual([...xyz.slice(9, 12)], [0, 0, 1]);
  // alpha=0 的材质（节点材质/未初始化）必须按不透明处理，否则场景会整体「消失」
  assert.equal(json.materials[0].pbrMetallicRoughness.baseColorFactor[3], 1);
  assert.equal(json.materials[0].alphaMode, undefined);
  assert.equal(json.materials[0].doubleSided, true);
});

test('buildGLB：半透明材质保留 alphaMode=BLEND；有 UV 时展开 TEXCOORD_0', () => {
  const glb = buildGLB(mkScene({ alpha: 0.5, withUV: true }));
  const { json } = readGLB(glb);
  assert.equal(json.materials[0].pbrMetallicRoughness.baseColorFactor[3], 0.5);
  assert.equal(json.materials[0].alphaMode, 'BLEND');
  const prim = json.meshes[0].primitives[0];
  assert.ok(prim.attributes.TEXCOORD_0 >= 0);
  assert.equal(json.accessors[prim.attributes.TEXCOORD_0].type, 'VEC2');
  // 展开后每个 corner 独立顶点：2 三角形 × 3 = 6
  assert.equal(json.accessors[prim.attributes.POSITION].count, 6);
  assert.equal(json.accessors[prim.attributes.TEXCOORD_0].count, 6);
});

test('buildGLB：场景没有任何网格对象时给出明确错误', () => {
  assert.throws(() => buildGLB({ objects: [], materials: [] }), /没有可导入的网格对象/);
});

// 真样本（本机用户目录存在时验证；不存在则跳过，不影响其他机器/CI）
const REAL_SAMPLES = [
  { p: 'D:\\皮肤节点.blend', version: '405', faces: 512, verts: 482 },
  { p: 'D:\\ZZZ角色背景板.blend', version: '403', faces: 1, verts: 4 },
  { p: 'D:\\CHD通用节点预设\\蓝砚（参考）.blend', version: '306', minFaces: 10000 },
];
for (const s of REAL_SAMPLES) {
  test(`真实样本：${path.basename(s.p)}（存在时）`, (t) => {
    if (!fs.existsSync(s.p)) { t.skip('样本不存在'); return; }
    const buf = fs.readFileSync(s.p);
    const scene = parseBlend(buf);
    assert.equal(scene.version, s.version);
    const totalFaces = scene.objects.reduce((n, o) => n + o.faces.length, 0);
    if (s.faces != null) assert.equal(totalFaces, s.faces);
    if (s.minFaces != null) assert.ok(totalFaces >= s.minFaces);
    if (s.verts != null) {
      const v = scene.objects.reduce((n, o) => n + o.positions.length / 3, 0);
      assert.equal(v, s.verts);
    }
    if (s.version === '405') {
      // 皮肤节点：材质 alpha 字段为 0，必须归一为不透明，否则 GLB 场景会隐形
      for (const o of scene.objects) for (const m of o.materials) assert.ok(m.alpha > 0.02 && m.alpha <= 1);
    }
    const { glb, scene: sc2 } = blendToGLB(buf);
    const { json } = readGLB(glb);
    assert.ok(json.nodes.length > 0);
    assert.equal(sc2.objects.length, scene.objects.length);
  });
}