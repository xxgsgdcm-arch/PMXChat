// 生成应用图标：纯 Node 手写 PNG 编码 → 256×256 的 build/icon.ico（PNG-in-ICO）与 build/icon.png
// 图形与 web/favicon.svg 一致：圆角渐变方块 + 白色四角星。
// 用法：node tools/make_icon.mjs
import fs from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const OUT_DIR = path.join(ROOT, 'build');
const OUT = 256;   // 最终尺寸
const SS = 2;      // 超采样倍数
const N = OUT * SS;

// ---------------------------------------------------------------- PNG 编码
const CRC_TABLE = (() => {
  const t = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = (c & 1) ? (0xedb88320 ^ (c >>> 1)) : (c >>> 1);
    t[n] = c >>> 0;
  }
  return t;
})();
function crc32(buf) {
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i++) c = CRC_TABLE[(c ^ buf[i]) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}
function pngChunk(type, data) {
  const len = Buffer.alloc(4); len.writeUInt32BE(data.length, 0);
  const body = Buffer.concat([Buffer.from(type, 'latin1'), data]);
  const crc = Buffer.alloc(4); crc.writeUInt32BE(crc32(body), 0);
  return Buffer.concat([len, body, crc]);
}
function encodePng(width, height, rgba) {
  const stride = width * 4 + 1;
  const raw = Buffer.alloc(stride * height);
  for (let y = 0; y < height; y++) {
    raw[y * stride] = 0; // filter: None
    rgba.copy(raw, y * stride + 1, y * width * 4, (y + 1) * width * 4);
  }
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0); ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8; ihdr[9] = 6; ihdr[10] = 0; ihdr[11] = 0; ihdr[12] = 0; // 8bit RGBA
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    pngChunk('IHDR', ihdr),
    pngChunk('IDAT', zlib.deflateSync(raw, { level: 9 })),
    pngChunk('IEND', Buffer.alloc(0)),
  ]);
}

// ---------------------------------------------------------------- 绘制
const HALF = 0.92;       // 圆角方块半边长（坐标范围 -1..1）
const RADIUS = 0.34;     // 圆角半径
const STOPS = [          // 渐变：#6ea8ff → #8f7dff → #ff8fc7
  [0x6e, 0xa8, 0xff],
  [0x8f, 0x7d, 0xff],
  [0xff, 0x8f, 0xc7],
];
const STAR_R = 0.60;     // 四角星外半径
const STAR_R2 = 0.17;    // 四角星内凹半径
const STAR = [
  [0, -STAR_R], [STAR_R2, -STAR_R2], [STAR_R, 0], [STAR_R2, STAR_R2],
  [0, STAR_R], [-STAR_R2, STAR_R2], [-STAR_R, 0], [-STAR_R2, -STAR_R2],
];

function inRoundedSquare(x, y) {
  const ax = Math.abs(x), ay = Math.abs(y);
  if (ax > HALF || ay > HALF) return false;
  const cx = ax - (HALF - RADIUS), cy = ay - (HALF - RADIUS);
  if (cx > 0 && cy > 0) return cx * cx + cy * cy <= RADIUS * RADIUS;
  return true;
}
function inPolygon(x, y, poly) {
  let inside = false;
  for (let i = 0, j = poly.length - 1; i < poly.length; j = i++) {
    const [xi, yi] = poly[i], [xj, yj] = poly[j];
    if ((yi > y) !== (yj > y) && x < ((xj - xi) * (y - yi)) / (yj - yi) + xi) inside = !inside;
  }
  return inside;
}
function gradient(t) {
  t = Math.min(1, Math.max(0, t));
  const a = t < 0.5 ? STOPS[0] : STOPS[1];
  const b = t < 0.5 ? STOPS[1] : STOPS[2];
  const k = t < 0.5 ? t / 0.5 : (t - 0.5) / 0.5;
  return [a[0] + (b[0] - a[0]) * k, a[1] + (b[1] - a[1]) * k, a[2] + (b[2] - a[2]) * k];
}

function render() {
  const hi = Buffer.alloc(N * N * 4);
  for (let py = 0; py < N; py++) {
    for (let px = 0; px < N; px++) {
      const x = ((px + 0.5) / N) * 2 - 1;
      const y = ((py + 0.5) / N) * 2 - 1;
      const i = (py * N + px) * 4;
      if (!inRoundedSquare(x, y)) { hi[i + 3] = 0; continue; }
      // 对角渐变 + 左上轻微高光
      const t = ((x + HALF) / (HALF * 2) + (y + HALF) / (HALF * 2)) / 2;
      let [r, g, b] = gradient(t * 1.05);
      const glint = Math.max(0, 1 - Math.hypot(x + 0.35, y + 0.42) / 1.15) * 0.22;
      r = r + (255 - r) * glint; g = g + (255 - g) * glint; b = b + (255 - b) * glint;
      if (inPolygon(x, y, STAR)) { r = 255; g = 255; b = 255; }
      hi[i] = Math.round(r); hi[i + 1] = Math.round(g); hi[i + 2] = Math.round(b); hi[i + 3] = 255;
    }
  }
  // 盒式降采样（超采样抗锯齿，预乘 alpha）
  const out = Buffer.alloc(OUT * OUT * 4);
  for (let y = 0; y < OUT; y++) {
    for (let x = 0; x < OUT; x++) {
      let r = 0, g = 0, b = 0, a = 0;
      for (let sy = 0; sy < SS; sy++) {
        for (let sx = 0; sx < SS; sx++) {
          const i = ((y * SS + sy) * N + (x * SS + sx)) * 4;
          const al = hi[i + 3] / 255;
          r += hi[i] * al; g += hi[i + 1] * al; b += hi[i + 2] * al; a += al;
        }
      }
      const o = (y * OUT + x) * 4;
      const n = SS * SS;
      if (a > 0) { out[o] = Math.round(r / a); out[o + 1] = Math.round(g / a); out[o + 2] = Math.round(b / a); }
      out[o + 3] = Math.round((a / n) * 255);
    }
  }
  return out;
}

/** 打包 ICO：ICONDIR(6) + ICONDIRENTRY(16) + PNG 数据（Vista+ 支持 PNG 压缩的 256 图标） */
function buildIco(png) {
  const dir = Buffer.alloc(6);
  dir.writeUInt16LE(0, 0); dir.writeUInt16LE(1, 2); dir.writeUInt16LE(1, 4);
  const ent = Buffer.alloc(16);
  ent[0] = 0; ent[1] = 0; ent[2] = 0; ent[3] = 0; // 0 表示 256
  ent.writeUInt16LE(1, 4);   // planes
  ent.writeUInt16LE(32, 6);  // bpp
  ent.writeUInt32LE(png.length, 8);
  ent.writeUInt32LE(6 + 16, 12);
  return Buffer.concat([dir, ent, png]);
}

fs.mkdirSync(OUT_DIR, { recursive: true });
const rgba = render();
const png = encodePng(OUT, OUT, rgba);
fs.writeFileSync(path.join(OUT_DIR, 'icon.png'), png);
fs.writeFileSync(path.join(OUT_DIR, 'icon.ico'), buildIco(png));
console.log(`icon: build/icon.png ${png.length} bytes, build/icon.ico ${buildIco(png).length} bytes`);