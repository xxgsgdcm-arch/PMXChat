// 生成测试/演示用的极简 PMX 角色（小光）与 VMD 动作文件，全部手写二进制，无第三方依赖。
// 用法：node tools/make_fixture.mjs
// 产物：assets/models/_fixture/chibi.pmx，assets/motions/{待机,wave,nod,jump,dance}.vmd
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const MODEL_DIR = path.join(ROOT, 'assets', 'models', '_fixture');
const MOTION_DIR = path.join(ROOT, 'assets', 'motions');

// ------------------------------------------------------------ 二进制写入器
class Writer {
  constructor() { this.parts = []; }
  push(buf) { this.parts.push(buf); return this; }
  u8(v) { const b = Buffer.alloc(1); b.writeUInt8(v & 0xff); return this.push(b); }
  i8(v) { const b = Buffer.alloc(1); b.writeInt8(v); return this.push(b); }
  u16(v) { const b = Buffer.alloc(2); b.writeUInt16LE(v & 0xffff); return this.push(b); }
  u32(v) { const b = Buffer.alloc(4); b.writeUInt32LE(v >>> 0); return this.push(b); }
  i32(v) { const b = Buffer.alloc(4); b.writeInt32LE(v | 0); return this.push(b); }
  f32(v) { const b = Buffer.alloc(4); b.writeFloatLE(v); return this.push(b); }
  f32a(arr) { for (const v of arr) this.f32(v); return this; }
  bytes(buf) { return this.push(Buffer.from(buf)); }
  ascii(str, len) {
    const b = Buffer.alloc(len);
    b.write(str, 0, Math.min(len, Buffer.byteLength(str)), 'latin1');
    return this.push(b);
  }
  // PMX 文本：uint32 字节数 + UTF-16LE
  str(text) {
    const b = Buffer.from(String(text), 'utf16le');
    this.u32(b.length);
    return this.push(b);
  }
  buffer() { return Buffer.concat(this.parts); }
}

// ------------------------------------------------------------ 几何（three 坐标系：+Y 向上，正面朝 +Z）
const verts = []; // {x,y,z,nx,ny,nz,u,v,bone}
const tris = []; // [i0,i1,i2]（three 空间逆时针）
const matTriCount = new Map();

function addVertex(x, y, z, nx, ny, nz, u, v, bone) {
  verts.push({ x, y, z, nx, ny, nz, u, v, bone });
  return verts.length - 1;
}
function addQuad(p0, p1, p2, p3, n, mat, bone) {
  const base = verts.length;
  const uvs = [[0, 0], [0, 1], [1, 1], [1, 0]];
  [p0, p1, p2, p3].forEach((p, i) => addVertex(p[0], p[1], p[2], n[0], n[1], n[2], uvs[i][0], uvs[i][1], bone));
  tris.push([base, base + 1, base + 2], [base, base + 2, base + 3]);
  matTriCount.set(mat, (matTriCount.get(mat) || 0) + 2);
  return base;
}
function addBox(cx, cy, cz, sx, sy, sz, mat, bone) {
  const hx = sx / 2, hy = sy / 2, hz = sz / 2;
  const x0 = cx - hx, x1 = cx + hx, y0 = cy - hy, y1 = cy + hy, z0 = cz - hz, z1 = cz + hz;
  // 前面 +Z
  addQuad([x0, y1, z1], [x0, y0, z1], [x1, y0, z1], [x1, y1, z1], [0, 0, 1], mat, bone);
  // 后面 -Z
  addQuad([x1, y1, z0], [x1, y0, z0], [x0, y0, z0], [x0, y1, z0], [0, 0, -1], mat, bone);
  // 右面 +X
  addQuad([x1, y1, z1], [x1, y0, z1], [x1, y0, z0], [x1, y1, z0], [1, 0, 0], mat, bone);
  // 左面 -X
  addQuad([x0, y1, z0], [x0, y0, z0], [x0, y0, z1], [x0, y1, z1], [-1, 0, 0], mat, bone);
  // 顶面 +Y
  addQuad([x0, y1, z1], [x1, y1, z1], [x1, y1, z0], [x0, y1, z0], [0, 1, 0], mat, bone);
  // 底面 -Y
  addQuad([x0, y0, z0], [x1, y0, z0], [x1, y0, z1], [x0, y0, z1], [0, -1, 0], mat, bone);
}
/** 在 xy 平面、朝 +Z 的单面矩形，返回 {tl, bl, br, tr} 顶点索引 */
function addFaceRect(cx, cy, w, h, z, mat, bone) {
  const hx = w / 2, hy = h / 2;
  const p = {
    tl: addVertex(cx - hx, cy + hy, z, 0, 0, 1, 0, 1, bone),
    bl: addVertex(cx - hx, cy - hy, z, 0, 0, 1, 0, 0, bone),
    br: addVertex(cx + hx, cy - hy, z, 0, 0, 1, 1, 0, bone),
    tr: addVertex(cx + hx, cy + hy, z, 0, 0, 1, 1, 1, bone),
  };
  tris.push([p.tl, p.bl, p.br], [p.tl, p.br, p.tr]);
  matTriCount.set(mat, (matTriCount.get(mat) || 0) + 2);
  return p;
}

// ------------------------------------------------------------ 材质
const MAT = {
  skin: 0, shirt: 1, hair: 2, leg: 3, shoe: 4, eye: 5, shine: 6, cheek: 7, mouth: 8,
};
const MATERIALS = [
  { name: '皮肤', en: 'skin', color: [1.0, 0.86, 0.78, 1], spec: [0.15, 0.15, 0.15], shininess: 5, ambient: [0.58, 0.52, 0.5] },
  { name: '上衣', en: 'shirt', color: [0.42, 0.66, 1.0, 1], spec: [0.3, 0.3, 0.35], shininess: 20, ambient: [0.3, 0.38, 0.55] },
  { name: '头发', en: 'hair', color: [0.3, 0.4, 0.88, 1], spec: [0.35, 0.35, 0.45], shininess: 25, ambient: [0.24, 0.28, 0.52] },
  { name: '腿', en: 'leg', color: [0.3, 0.37, 0.62, 1], spec: [0.1, 0.1, 0.1], shininess: 5, ambient: [0.22, 0.25, 0.4] },
  { name: '鞋', en: 'shoe', color: [0.17, 0.21, 0.38, 1], spec: [0.25, 0.25, 0.3], shininess: 15, ambient: [0.12, 0.15, 0.26] },
  { name: '眼睛', en: 'eye', color: [0.12, 0.18, 0.4, 1], spec: [0.6, 0.6, 0.7], shininess: 60, ambient: [0.1, 0.12, 0.25] },
  { name: '高光', en: 'shine', color: [1.0, 1.0, 1.0, 1], spec: [0.6, 0.6, 0.6], shininess: 40, ambient: [0.9, 0.9, 0.95] },
  { name: '腮红', en: 'cheek', color: [1.0, 0.58, 0.66, 1], spec: [0.1, 0.1, 0.1], shininess: 5, ambient: [0.7, 0.45, 0.5] },
  { name: '嘴巴', en: 'mouth', color: [0.8, 0.28, 0.4, 1], spec: [0.2, 0.2, 0.2], shininess: 10, ambient: [0.5, 0.22, 0.3] },
];

// ------------------------------------------------------------ 骨骼
// 名称使用 MMD 标准名，方便套用现成 VMD 动作
const BONE = { root: 0, center: 1, upper: 2, head: 3, armL: 4, armR: 5, legL: 6, legR: 7 };
const BONES = [
  { name: '全ての親', en: 'root', pos: [0, 0, 0], parent: -1, tail: [0, 1, 0] },
  { name: 'センター', en: 'center', pos: [0, 8.5, 0], parent: 0, tail: [0, 1, 0] },
  { name: '上半身', en: 'upper_body', pos: [0, 9.2, 0], parent: 1, tail: [0, 2, 0] },
  { name: '頭', en: 'head', pos: [0, 13.0, 0], parent: 2, tail: [0, 3, 0] },
  { name: '左腕', en: 'arm_L', pos: [3.75, 11.8, 0], parent: 2, tail: [0, -3, 0] },
  { name: '右腕', en: 'arm_R', pos: [-3.75, 11.8, 0], parent: 2, tail: [0, -3, 0] },
  { name: '左足', en: 'leg_L', pos: [1.7, 6.4, 0], parent: 1, tail: [0, -4, 0] },
  { name: '右足', en: 'leg_R', pos: [-1.7, 6.4, 0], parent: 1, tail: [0, -4, 0] },
];

// ------------------------------------------------------------ 拼装角色（three 空间）
// 腿 + 鞋
addBox(1.7, 3.2, 0, 2.3, 6.4, 2.7, MAT.leg, BONE.legL);
addBox(-1.7, 3.2, 0, 2.3, 6.4, 2.7, MAT.leg, BONE.legR);
addBox(1.7, 0.55, 0.55, 2.7, 1.1, 4.0, MAT.shoe, BONE.legL);
addBox(-1.7, 0.55, 0.55, 2.7, 1.1, 4.0, MAT.shoe, BONE.legR);
// 身体
addBox(0, 9.5, 0, 7.4, 6.6, 4.3, MAT.shirt, BONE.upper);
// 手臂 + 袖子 + 手
addBox(4.75, 10.05, 0, 1.9, 4.7, 2.1, MAT.skin, BONE.armL);
addBox(-4.75, 10.05, 0, 1.9, 4.7, 2.1, MAT.skin, BONE.armR);
addBox(4.7, 11.9, 0, 2.3, 1.5, 2.5, MAT.shirt, BONE.armL);
addBox(-4.7, 11.9, 0, 2.3, 1.5, 2.5, MAT.shirt, BONE.armR);
addBox(4.75, 7.35, 0, 2.15, 1.3, 2.35, MAT.skin, BONE.armL);
addBox(-4.75, 7.35, 0, 2.15, 1.3, 2.35, MAT.skin, BONE.armR);
// 头 + 头发 + 耳朵 + 刘海
addBox(0, 16.3, 0.2, 8.8, 7.2, 7.0, MAT.skin, BONE.head);
addBox(0, 20.0, 0.1, 9.4, 1.8, 7.8, MAT.hair, BONE.head);
addBox(4.9, 17.0, 0.1, 1.3, 2.6, 2.0, MAT.hair, BONE.head);
addBox(-4.9, 17.0, 0.1, 1.3, 2.6, 2.0, MAT.hair, BONE.head);
addBox(0, 18.55, 3.72, 8.2, 1.5, 0.3, MAT.hair, BONE.head);
// 五官（头部正面 z≈3.7）
const eyeL = addFaceRect(1.85, 16.75, 1.45, 2.05, 3.72, MAT.eye, BONE.head);
const eyeR = addFaceRect(-1.85, 16.75, 1.45, 2.05, 3.72, MAT.eye, BONE.head);
const shineL = addFaceRect(2.17, 17.23, 0.52, 0.52, 3.75, MAT.shine, BONE.head);
const shineR = addFaceRect(-1.53, 17.23, 0.52, 0.52, 3.75, MAT.shine, BONE.head);
const cheekL = addFaceRect(3.15, 15.35, 1.05, 0.55, 3.72, MAT.cheek, BONE.head);
const cheekR = addFaceRect(-3.15, 15.35, 1.05, 0.55, 3.72, MAT.cheek, BONE.head);
const mouth = addFaceRect(0, 15.1, 2.0, 0.5, 3.73, MAT.mouth, BONE.head);

// ------------------------------------------------------------ Morph（顶点形变，单位：three 空间偏移）
const morphs = [];
function addMorph(name, en, panel, offsets) {
  const elements = [];
  for (const [idx, d] of Object.entries(offsets)) {
    const dx = d[0] || 0, dy = d[1] || 0, dz = d[2] || 0;
    if (dx || dy || dz) elements.push({ index: Number(idx), pos: [dx, dy, -dz] }); // PMX 中 z 取反
  }
  morphs.push({ name, en, panel, elements });
}
const rect = (p) => [p.tl, p.bl, p.br, p.tr];
const corners = (p, tl, tr, bl, br) => ({ [p.tl]: tl, [p.tr]: tr, [p.bl]: bl, [p.br]: br });

// 口型 あいうえお
addMorph('あ', 'a', 3, corners(mouth, [-0.12, 0.35], [0.12, 0.35], [-0.12, -0.55], [0.12, -0.55]));
addMorph('い', 'i', 3, corners(mouth, [-0.45, 0.12], [0.45, 0.12], [-0.45, -0.12], [0.45, -0.12]));
addMorph('う', 'u', 3, corners(mouth, [0.52, 0.18], [-0.52, 0.18], [0.52, -0.38], [-0.52, -0.38]));
addMorph('え', 'e', 3, corners(mouth, [-0.28, 0.30], [0.28, 0.30], [-0.28, -0.42], [0.28, -0.42]));
addMorph('お', 'o', 3, corners(mouth, [0.42, 0.38], [-0.42, 0.38], [0.42, -0.55], [-0.42, -0.55]));
// 眨眼
addMorph('まばたき', 'blink', 2, {
  ...corners(eyeL, [0, -1.0], [0, -1.0], [0, 1.0], [0, 1.0]),
  ...corners(eyeR, [0, -1.0], [0, -1.0], [0, 1.0], [0, 1.0]),
  ...corners(shineL, [0.26, -0.26], [-0.26, -0.26], [0.26, 0.26], [-0.26, 0.26]),
  ...corners(shineR, [0.26, -0.26], [-0.26, -0.26], [0.26, 0.26], [-0.26, 0.26]),
});
// 笑い
addMorph('笑い', 'smile', 4, {
  ...corners(mouth, [-0.38, 0.52], [0.38, 0.52], [-0.18, -0.08], [0.18, -0.08]),
  ...corners(eyeL, [-0.05, -0.22], [0.05, -0.22], [-0.05, 0.32], [0.05, 0.32]),
  ...corners(eyeR, [-0.05, -0.22], [0.05, -0.22], [-0.05, 0.32], [0.05, 0.32]),
});
// 怒り
addMorph('怒り', 'angry', 4, {
  ...corners(mouth, [0.22, -0.2], [-0.22, -0.2], [-0.2, 0.06], [0.2, 0.06]),
  ...corners(eyeL, [0.0, 0.14], [0.0, 0.14], [0, 0], [0, 0]),
  ...corners(eyeR, [0.0, 0.14], [0.0, 0.14], [0, 0], [0, 0]),
});
// 悲しみ
addMorph('悲しみ', 'sad', 4, {
  ...corners(mouth, [0.3, -0.25], [-0.3, -0.25], [0.3, -0.15], [-0.3, -0.15]),
  ...corners(eyeL, [0, -0.12], [0, -0.12], [0, 0.14], [0, 0.14]),
  ...corners(eyeR, [0, -0.12], [0, -0.12], [0, 0.14], [0, 0.14]),
});
// びっくり
addMorph('びっくり', 'surprised', 4, {
  ...corners(mouth, [0.5, 0.12], [-0.5, 0.12], [0.5, -0.55], [-0.5, -0.55]),
  ...corners(eyeL, [-0.28, 0.32], [0.28, 0.32], [-0.28, -0.32], [0.28, -0.32]),
  ...corners(eyeR, [-0.28, 0.32], [0.28, 0.32], [-0.28, -0.32], [0.28, -0.32]),
});
// 照れ
addMorph('照れ', 'shy', 4, {
  ...corners(cheekL, [-0.35, 0.3], [0.35, 0.3], [-0.35, -0.3], [0.35, -0.3]),
  ...corners(cheekR, [-0.35, 0.3], [0.35, 0.3], [-0.35, -0.3], [0.35, -0.3]),
  ...corners(eyeL, [0, -0.14], [0, -0.14], [0, 0.22], [0, 0.22]),
  ...corners(eyeR, [0, -0.14], [0, -0.14], [0, 0.22], [0, 0.22]),
});

// ------------------------------------------------------------ 写 PMX 2.0
function buildPmx() {
  const w = new Writer();
  // Header
  w.ascii('PMX ', 4);
  w.f32(2.0);
  w.u8(8); // globals 数量
  w.u8(0); // 编码：UTF-16LE
  w.u8(0); // 追加 UV 数
  w.u8(2); // 顶点索引大小
  w.u8(1); // 纹理索引大小
  w.u8(1); // 材质索引大小
  w.u8(1); // 骨骼索引大小
  w.u8(1); // Morph 索引大小
  w.u8(1); // 刚体索引大小
  w.str('小光（测试模型）');
  w.str('XiaoGuang Fixture');
  w.str('PMXChat 内置测试模型：用手写 PMX 2.0 生成的 Q 版角色，含 8 根标准名称骨骼与 11 个表情/口型 Morph。');
  w.str('Minimal hand-written PMX fixture for PMXChat.');

  // 顶点
  w.u32(verts.length);
  for (const v of verts) {
    w.f32a([v.x, v.y, -v.z]);
    w.f32a([v.nx, v.ny, -v.nz]);
    w.f32a([v.u, v.v]);
    w.u8(0); // BDEF1
    w.u8(v.bone); // 骨骼索引（1 字节有符号）
    w.f32(1.0); // 边缘缩放
  }
  // 面（PMX 绕序与 three 相反：反转索引顺序）
  w.u32(tris.length * 3);
  for (const [a, b, c] of tris) {
    w.u16(c); w.u16(b); w.u16(a);
  }
  // 贴图
  w.u32(0);
  // 材质
  w.u32(MATERIALS.length);
  for (let i = 0; i < MATERIALS.length; i++) {
    const m = MATERIALS[i];
    w.str(m.name); w.str(m.en);
    w.f32a(m.color);
    w.f32a(m.spec); w.f32(m.shininess);
    w.f32a(m.ambient);
    w.u8(0x0e); // 地面阴影 + 自阴影
    w.f32a([0, 0, 0, 1]); w.f32(0); // 边缘色 / 大小
    w.i8(-1); // 纹理
    w.i8(-1); // 球面纹理
    w.u8(0); // 球面模式
    w.u8(1); // 共享 toon
    w.i8(0); // toon 编号
    w.str('');
    const count = (matTriCount.get(i) || 0) * 3;
    w.u32(count);
  }
  // 骨骼
  w.u32(BONES.length);
  for (const b of BONES) {
    w.str(b.name); w.str(b.en);
    w.f32a([b.pos[0], b.pos[1], -b.pos[2]]);
    w.i8(b.parent);
    w.u32(0); // 变形阶层
    w.u16(0x001e); // 可旋转/可移动/可显示/可操作，无连接骨骼 → 跟 offset
    w.f32a([b.tail[0], b.tail[1], -b.tail[2]]);
  }
  // Morph
  w.u32(morphs.length);
  for (const m of morphs) {
    w.str(m.name); w.str(m.en);
    w.u8(m.panel);
    w.u8(1); // 顶点 Morph
    w.u32(m.elements.length);
    for (const e of m.elements) {
      w.u16(e.index);
      w.f32a(e.pos);
    }
  }
  // 显示枠 / 刚体 / 关节
  w.u32(0);
  w.u32(0);
  w.u32(0);
  return w.buffer();
}

// ------------------------------------------------------------ VMD 生成
// 骨骼名的 Shift-JIS 编码（由 PowerShell 的 codepage 932 预先计算得到）
const SJIS = {
  'センター': '835a8393835e815b',
  '上半身': '8fe394bc9067',
  '頭': '93aa',
  '左腕': '8db69872',
  '右腕': '89459872',
  '左足': '8db691ab',
  '右足': '894591ab',
  '全ての親': '915382c482cc9065',
};

function quatFromAxisDeg(ax, ay, az, deg) {
  const half = (deg * Math.PI) / 180 / 2;
  const len = Math.hypot(ax, ay, az) || 1;
  const s = Math.sin(half) / len;
  return [ax * s, ay * s, az * s, Math.cos(half)];
}
/**
 * 生成 VMD 文件内容。
 * boneFrames: { 骨骼名: [{ f, pos?:[x,y,z](three 空间), rot?:[ax,ay,az,deg](three 空间轴角)}] }
 */
function buildVmd(boneFrames, modelName = 'PMXChatTest') {
  const w = new Writer();
  w.ascii('Vocaloid Motion Data 0002', 30);
  w.ascii(modelName, 20);
  const list = [];
  for (const [bone, keys] of Object.entries(boneFrames)) {
    for (const k of keys) {
      const q = k.rot ? quatFromAxisDeg(...k.rot) : [0, 0, 0, 1];
      list.push({
        bone, frame: k.f,
        pos: [k.pos?.[0] || 0, k.pos?.[1] || 0, -(k.pos?.[2] || 0)],
        quat: [-q[0], -q[1], q[2], q[3]],
      });
    }
  }
  w.u32(list.length);
  const interp = Buffer.alloc(64);
  for (let c = 0; c < 4; c++) {
    const b = c * 16;
    for (let i = 0; i < 4; i++) interp[b + i] = 20;
    for (let i = 0; i < 4; i++) interp[b + 4 + i] = 20;
    for (let i = 0; i < 4; i++) interp[b + 8 + i] = 107;
    for (let i = 0; i < 4; i++) interp[b + 12 + i] = 107;
  }
  for (const k of list) {
    const hex = SJIS[k.bone];
    if (!hex) throw new Error('缺少骨骼名的 Shift-JIS 编码：' + k.bone);
    const nb = Buffer.from(hex, 'hex');
    const nameBuf = Buffer.alloc(15);
    nb.copy(nameBuf, 0, 0, Math.min(15, nb.length));
    w.bytes(nameBuf);
    w.u32(k.frame);
    w.f32a(k.pos);
    w.f32a(k.quat);
    w.bytes(interp);
  }
  w.u32(0); // 表情帧
  w.u32(0); // 镜头帧
  w.u32(0); w.u32(0); w.u32(0); // 灯光 / 自阴影 / IK（兼容标准解析器）
  return w.buffer();
}

const X = [1, 0, 0], Y = [0, 1, 0], Z = [0, 0, 1];

const MOTIONS = {
  // 待机：轻微呼吸 + 摇摆（4 秒循环）
  '待机': buildVmd({
    'センター': [
      { f: 0, pos: [0, 0, 0] }, { f: 30, pos: [0, 0.14, 0] }, { f: 60, pos: [0, 0, 0] },
      { f: 90, pos: [0, 0.14, 0] }, { f: 120, pos: [0, 0, 0] },
    ],
    '上半身': [
      { f: 0, rot: [...X, 0] }, { f: 30, rot: [...X, 2.2] }, { f: 60, rot: [...X, 0] },
      { f: 90, rot: [...X, 2.2] }, { f: 120, rot: [...X, 0] },
    ],
    '頭': [
      { f: 0, rot: [...Z, 0] }, { f: 30, rot: [...Z, 2.5] }, { f: 60, rot: [...Z, 0] },
      { f: 90, rot: [...Z, -2.5] }, { f: 120, rot: [...Z, 0] },
    ],
    '左腕': [
      { f: 0, rot: [...Z, 6] }, { f: 30, rot: [...Z, 11] }, { f: 60, rot: [...Z, 6] },
      { f: 90, rot: [...Z, 11] }, { f: 120, rot: [...Z, 6] },
    ],
    '右腕': [
      { f: 0, rot: [...Z, -6] }, { f: 30, rot: [...Z, -11] }, { f: 60, rot: [...Z, -6] },
      { f: 90, rot: [...Z, -11] }, { f: 120, rot: [...Z, -6] },
    ],
  }),
  // 挥手
  'wave': buildVmd({
    '右腕': [
      { f: 0, rot: [...Z, 0] }, { f: 8, rot: [...Z, -100] }, { f: 16, rot: [...Z, -68] },
      { f: 24, rot: [...Z, -108] }, { f: 32, rot: [...Z, -68] }, { f: 40, rot: [...Z, -108] },
      { f: 48, rot: [...Z, -68] }, { f: 56, rot: [...Z, -100] }, { f: 66, rot: [...Z, 0] },
    ],
    '頭': [
      { f: 0, rot: [...Z, 0] }, { f: 18, rot: [...Z, 7] }, { f: 44, rot: [...Z, -6] }, { f: 66, rot: [...Z, 0] },
    ],
    'センター': [
      { f: 0, pos: [0, 0, 0] }, { f: 14, pos: [0, 0.9, 0] }, { f: 30, pos: [0, 0, 0] },
      { f: 46, pos: [0, 0.7, 0] }, { f: 66, pos: [0, 0, 0] },
    ],
    '上半身': [
      { f: 0, rot: [...Z, 0] }, { f: 16, rot: [...Z, 5] }, { f: 48, rot: [...Z, -4] }, { f: 66, rot: [...Z, 0] },
    ],
  }),
  // 点头
  'nod': buildVmd({
    '頭': [
      { f: 0, rot: [...X, 0] }, { f: 9, rot: [...X, 18] }, { f: 18, rot: [...X, 0] },
      { f: 27, rot: [...X, 14] }, { f: 36, rot: [...X, 0] },
    ],
    '上半身': [{ f: 0, rot: [...X, 0] }, { f: 9, rot: [...X, 6] }, { f: 18, rot: [...X, 0] }, { f: 36, rot: [...X, 0] }],
  }),
  // 跳一下
  'jump': buildVmd({
    'センター': [
      { f: 0, pos: [0, 0, 0] }, { f: 4, pos: [0, -0.5, 0] }, { f: 11, pos: [0, 2.8, 0] },
      { f: 19, pos: [0, 0, 0] }, { f: 24, pos: [0, -0.25, 0] }, { f: 30, pos: [0, 0, 0] },
    ],
    '上半身': [
      { f: 0, rot: [...X, 0] }, { f: 11, rot: [...X, -7] }, { f: 19, rot: [...X, 4] }, { f: 30, rot: [...X, 0] },
    ],
    '頭': [
      { f: 0, rot: [...X, 0] }, { f: 11, rot: [...X, -10] }, { f: 19, rot: [...X, 5] }, { f: 30, rot: [...X, 0] },
    ],
    '左腕': [
      { f: 0, rot: [...Z, 6] }, { f: 11, rot: [...Z, 100] }, { f: 24, rot: [...Z, 20] }, { f: 30, rot: [...Z, 6] },
    ],
    '右腕': [
      { f: 0, rot: [...Z, -6] }, { f: 11, rot: [...Z, -100] }, { f: 24, rot: [...Z, -20] }, { f: 30, rot: [...Z, -6] },
    ],
  }),
  // 跳舞（3.2 秒循环）
  'dance': buildVmd({
    'センター': [
      { f: 0, pos: [0, 0, 0] }, { f: 12, pos: [1.6, 0.6, 0] }, { f: 24, pos: [0, 0, 0] },
      { f: 36, pos: [-1.6, 0.6, 0] }, { f: 48, pos: [0, 0, 0] }, { f: 60, pos: [1.6, 0.6, 0] },
      { f: 72, pos: [0, 0, 0] }, { f: 84, pos: [-1.6, 0.6, 0] }, { f: 96, pos: [0, 0, 0] },
    ],
    '上半身': [
      { f: 0, rot: [...Z, 0] }, { f: 12, rot: [...Z, -10] }, { f: 24, rot: [...Z, 0] },
      { f: 36, rot: [...Z, 10] }, { f: 48, rot: [...Z, 0] }, { f: 60, rot: [...Z, -10] },
      { f: 72, rot: [...Z, 0] }, { f: 84, rot: [...Z, 10] }, { f: 96, rot: [...Z, 0] },
    ],
    '頭': [
      { f: 0, rot: [...Z, 0] }, { f: 12, rot: [...Z, 9] }, { f: 24, rot: [...Z, 0] },
      { f: 36, rot: [...Z, -9] }, { f: 48, rot: [...Z, 0] }, { f: 60, rot: [...Z, 9] },
      { f: 72, rot: [...Z, 0] }, { f: 84, rot: [...Z, -9] }, { f: 96, rot: [...Z, 0] },
    ],
    '左腕': [
      { f: 0, rot: [...Z, 6] }, { f: 12, rot: [...Z, 110] }, { f: 24, rot: [...Z, 20] },
      { f: 36, rot: [...Z, 110] }, { f: 48, rot: [...Z, 20] }, { f: 60, rot: [...Z, 110] },
      { f: 72, rot: [...Z, 20] }, { f: 84, rot: [...Z, 110] }, { f: 96, rot: [...Z, 6] },
    ],
    '右腕': [
      { f: 0, rot: [...Z, -6] }, { f: 12, rot: [...Z, -20] }, { f: 24, rot: [...Z, -110] },
      { f: 36, rot: [...Z, -20] }, { f: 48, rot: [...Z, -110] }, { f: 60, rot: [...Z, -20] },
      { f: 72, rot: [...Z, -110] }, { f: 84, rot: [...Z, -20] }, { f: 96, rot: [...Z, -6] },
    ],
    '左足': [
      { f: 0, rot: [...X, 0] }, { f: 12, rot: [...X, 14] }, { f: 24, rot: [...X, 0] },
      { f: 36, rot: [...X, 14] }, { f: 48, rot: [...X, 0] }, { f: 60, rot: [...X, 14] },
      { f: 72, rot: [...X, 0] }, { f: 84, rot: [...X, 14] }, { f: 96, rot: [...X, 0] },
    ],
    '右足': [
      { f: 0, rot: [...X, 0] }, { f: 12, rot: [...X, -14] }, { f: 24, rot: [...X, 0] },
      { f: 36, rot: [...X, -14] }, { f: 48, rot: [...X, 0] }, { f: 60, rot: [...X, -14] },
      { f: 72, rot: [...X, 0] }, { f: 84, rot: [...X, -14] }, { f: 96, rot: [...X, 0] },
    ],
  }),
};

// ------------------------------------------------------------ 输出
fs.mkdirSync(MODEL_DIR, { recursive: true });
fs.mkdirSync(MOTION_DIR, { recursive: true });
const pmx = buildPmx();
const pmxPath = path.join(MODEL_DIR, 'chibi.pmx');
fs.writeFileSync(pmxPath, pmx);
console.log(`PMX  → ${pmxPath} (${pmx.length} bytes, ${verts.length} verts, ${tris.length} tris, ${morphs.length} morphs)`);
for (const [name, buf] of Object.entries(MOTIONS)) {
  const p = path.join(MOTION_DIR, `${name}.vmd`);
  fs.writeFileSync(p, buf);
  console.log(`VMD  → ${p} (${buf.length} bytes)`);
}
console.log(`骨骼：${BONES.map((b) => b.name).join(' / ')}`);
console.log(`Morph：${morphs.map((m) => m.name).join(' / ')}`);