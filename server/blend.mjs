// .blend 文件解析器（纯 JS，不依赖 Blender）：拆包场景里的网格对象 / 基础材质，并导出为 .glb 给舞台加载。
// 支持：未压缩、gzip 压缩（旧版）、zstd 压缩（Blender 3.0+，整文件压缩或头后压缩）
// 兼容：Blender 2.8–3.x（mvert/mloop/mpoly）与 4.x/5.x（attributes 属性层：position / corner_vert / face_offset）
import zlib from 'node:zlib';

// ---------------------------------------------------------------- 解压 / 文件头
function startsWith(buf, bytes, at = 0) {
  if (buf.length < at + bytes.length) return false;
  for (let i = 0; i < bytes.length; i++) if (buf[at + i] !== bytes[i]) return false;
  return true;
}

/** Blender 3.0+ 的 zstd 压缩会把文件切成多个连续 zstd 帧，需要逐帧切开再解压 */
function zstdFrameLength(buf, start) {
  let p = start + 4;
  if (p >= buf.length) throw new Error('zstd 帧头截断');
  const fhd = buf[p++];
  const fcsFlag = fhd >> 6;
  const single = (fhd >> 5) & 1;
  const checksum = (fhd >> 2) & 1;
  const didFlag = fhd & 3;
  if (!single) p += 1; // Window_Descriptor
  p += [0, 1, 2, 4][didFlag]; // Dictionary_ID
  p += fcsFlag === 0 ? (single ? 1 : 0) : [0, 2, 4, 8][fcsFlag]; // Frame_Content_Size
  for (let guard = 0; guard < 1_000_000; guard++) {
    if (p + 3 > buf.length) throw new Error('zstd 数据块截断');
    const h = buf[p] | (buf[p + 1] << 8) | (buf[p + 2] << 16);
    p += 3;
    const last = h & 1;
    const type = (h >> 1) & 3;
    const size = h >>> 3;
    if (type === 0 || type === 2) p += size;       // Raw / Compressed
    else if (type === 1) p += 1;                    // RLE
    else throw new Error('zstd 数据块类型无效');
    if (p > buf.length) throw new Error('zstd 数据块越界');
    if (last) break;
  }
  if (checksum) p += 4;
  return p - start;
}

export function zstdDecompressAll(buf) {
  if (typeof zlib.zstdDecompressSync !== 'function') throw new Error('当前 Node 版本不支持 zstd 解压（需要 Node 22.15+）');
  const parts = [];
  let off = 0;
  while (off + 4 <= buf.length) {
    const magic = buf.readUInt32LE(off);
    if (magic === 0xFD2FB528) {
      const len = zstdFrameLength(buf, off);
      parts.push(zlib.zstdDecompressSync(buf.subarray(off, off + len)));
      off += len;
    } else if ((magic & 0xFFFFFFF0) === 0x184D2A50) {
      const sz = buf.readUInt32LE(off + 4);
      off += 8 + sz;
    } else break;
  }
  if (!parts.length) throw new Error('没有找到有效的 zstd 数据');
  return Buffer.concat(parts);
}

export function decompressBlend(input) {
  const buf = Buffer.isBuffer(input) ? input : Buffer.from(input);
  const zstdMagic = [0x28, 0xb5, 0x2f, 0xfd];
  const gzipMagic = [0x1f, 0x8b];
  try {
    if (startsWith(buf, zstdMagic)) return zstdDecompressAll(buf);
    if (startsWith(buf, gzipMagic)) return zlib.gunzipSync(buf);
    if (buf.length > 16 && buf.toString('latin1', 0, 7) === 'BLENDER') {
      // 旧式：12 字节文件头不压缩，之后才是压缩流
      if (startsWith(buf, zstdMagic, 12)) {
        return Buffer.concat([buf.subarray(0, 12), zstdDecompressAll(buf.subarray(12))]);
      }
      if (startsWith(buf, gzipMagic, 12)) {
        return Buffer.concat([buf.subarray(0, 12), zlib.gunzipSync(buf.subarray(12))]);
      }
      return buf;
    }
  } catch (e) {
    throw new Error(`.blend 解压失败：${e?.message || e}`);
  }
  throw new Error('不是有效的 .blend 文件（缺少 BLENDER 文件头）');
}

export function parseBlendHeader(buf) {
  if (buf.length < 12 || buf.toString('latin1', 0, 7) !== 'BLENDER') throw new Error('不是有效的 .blend 文件');
  // Blender 5.0+（文件版本 0503 等）：BLENDER + 2 位文件头长度("17") + 指针宽度 + 2 位标志 + 端序 + 4 位版本
  const h7 = buf.toString('latin1', 7, 9);
  if (buf.length >= 17 && /^\d\d$/.test(h7)) {
    const headerSize = parseInt(h7, 10);
    const ptrChar = String.fromCharCode(buf[9]);
    const endianChar = String.fromCharCode(buf[12]);
    const ptrSize = ptrChar === '-' ? 8 : 4;
    const le = endianChar !== 'V';
    const version = buf.toString('latin1', 13, 17);
    // v5 的 BHead：code[4] + sdna(int32) + old(ptr) + len(uint64) + count(uint64)
    return { v5: true, ptrSize, le, version, headerStart: headerSize, bheadSize: 4 + 4 + ptrSize + 8 + 8 };
  }
  const ptrChar = String.fromCharCode(buf[7]);
  const endianChar = String.fromCharCode(buf[8]);
  const ptrSize = ptrChar === '-' ? 8 : 4;
  const le = endianChar !== 'V';
  const version = buf.toString('latin1', 9, 12);
  return { v5: false, ptrSize, le, version, headerStart: 12, bheadSize: 4 + 4 + ptrSize + 4 + 4 };
}

// ---------------------------------------------------------------- DNA (SDNA)
function parseDNA(buf, dataOff, len, le, ptrSize) {
  const end = dataOff + len;
  const start = dataOff;
  let p = dataOff;
  // SDNA 内部的 4 字节对齐是相对 DNA1 块起点，而不是文件起点
  const align4 = () => { const rel = p - start; p = start + ((rel + 3) & ~3); };
  const rdU32 = () => { const v = le ? buf.readUInt32LE(p) : buf.readUInt32BE(p); p += 4; return v; };
  const rdU16 = () => { const v = le ? buf.readUInt16LE(p) : buf.readUInt16BE(p); p += 2; return v; };
  const tag = () => { const s = buf.toString('latin1', p, p + 4); p += 4; return s; };
  if (tag() !== 'SDNA') throw new Error('DNA 缺少 SDNA 标记');
  if (tag() !== 'NAME') throw new Error('DNA 缺少 NAME 段');
  const nameCount = rdU32();
  const names = [];
  for (let i = 0; i < nameCount; i++) {
    let e = p;
    while (e < end && buf[e] !== 0) e++;
    names.push(buf.toString('latin1', p, e));
    p = e + 1;
  }
  align4();
  if (tag() !== 'TYPE') throw new Error('DNA 缺少 TYPE 段');
  const typeCount = rdU32();
  const types = [];
  for (let i = 0; i < typeCount; i++) {
    let e = p;
    while (e < end && buf[e] !== 0) e++;
    types.push(buf.toString('latin1', p, e));
    p = e + 1;
  }
  align4();
  if (tag() !== 'TLEN') throw new Error('DNA 缺少 TLEN 段');
  const tlen = new Array(types.length);
  for (let i = 0; i < types.length; i++) tlen[i] = rdU16();
  align4();
  if (tag() !== 'STRC') throw new Error('DNA 缺少 STRC 段');
  const strcCount = rdU32();
  const strc = new Array(strcCount);
  for (let i = 0; i < strcCount; i++) {
    const typeIdx = rdU16();
    const fieldCount = rdU16();
    const fields = new Array(fieldCount);
    for (let j = 0; j < fieldCount; j++) fields[j] = { typeIdx: rdU16(), nameIdx: rdU16() };
    strc[i] = { typeIdx, fields };
  }
  void end;
  const structByName = new Map();
  for (let i = 0; i < strc.length; i++) {
    const nm = types[strc[i].typeIdx];
    if (nm && !structByName.has(nm)) structByName.set(nm, i);
  }
  return { names, types, tlen, strc, structByName, ptrSize, le };
}

/** 解析字段名：`*next` / `**mat` / `co[3]` / `mat[4][4]` → { base, count, ptrDepth } */
export function parseFieldName(raw) {
  const m = /^([^[]+)/.exec(raw);
  let base = m ? m[1] : raw;
  const pm = /^\*+/.exec(base);
  const ptrDepth = pm ? pm[0].length : 0;
  if (ptrDepth) base = base.slice(ptrDepth);
  let count = 1;
  const re = /\[(\d+)\]/g;
  let mm;
  while ((mm = re.exec(raw))) count *= Number(mm[1]) || 1;
  return { base, count, ptrDepth };
}

/** 计算结构体字段布局（偏移基于 SDNA：每个字段按自身对齐，最大对齐到指针宽度） */
export function buildLayout(sdna, structName) {
  const strcIdx = sdna.structByName.get(structName);
  if (strcIdx == null) return null;
  const strc = sdna.strc[strcIdx];
  const maxAlign = Math.max(4, sdna.ptrSize);
  let off = 0;
  const byName = new Map();
  const fields = [];
  for (const f of strc.fields) {
    const typeName = sdna.types[f.typeIdx];
    const rawName = sdna.names[f.nameIdx];
    const { base, count, ptrDepth } = parseFieldName(rawName);
    // SDNA 里指针是写在字段名前面的 *（`*next`、`**mat`），类型的 tlen 是被指向结构体的大小
    const elemSize = ptrDepth > 0 ? sdna.ptrSize : sdna.tlen[f.typeIdx];
    const size = elemSize * count;
    const align = Math.max(1, Math.min(elemSize, maxAlign));
    off = Math.ceil(off / align) * align;
    const fld = { name: base, rawName, type: typeName, isPtr: ptrDepth > 0, ptrDepth, offset: off, elemSize, count, size };
    fields.push(fld);
    if (!byName.has(base)) byName.set(base, fld);
    off += size;
  }
  const size = Math.ceil(off / maxAlign) * maxAlign;
  return { name: structName, fields, byName, size };
}

function alignOf(size, maxAlign) { return Math.max(1, Math.min(size, maxAlign)); }

/** 读取结构体的嵌套子字段（如 Object.id.name：返回子结构在父结构中的偏移） */
function childLayout(sdna, layout, path) {
  const parts = path.split('.');
  let curLayout = layout;
  let baseOff = 0;
  for (const part of parts) {
    const fld = curLayout?.byName.get(part);
    if (!fld) return null;
    if (fld.isPtr) return null;
    baseOff += fld.offset;
    if (part === parts[parts.length - 1]) return { offset: baseOff, field: fld };
    curLayout = buildLayout(sdna, fld.type);
  }
  return null;
}

// ---------------------------------------------------------------- 文件块扫描
function scanBlocks(buf, hdr, { align4 = false } = {}) {
  const { ptrSize, le, bheadSize, v5 } = hdr;
  const blocks = [];
  let off = hdr.headerStart ?? 12;
  let guard = 0;
  while (off + 4 <= buf.length && guard++ < 2_000_000) {
    const code = buf.toString('latin1', off, off + 4);
    if (code === 'ENDB') break;
    // 代码应为 ASCII（短代码会用 \0 补齐，如 "WM\0\0"）
    if (!/^[\x20-\x7e\x00]{4}$/.test(code)) return null;
    if (off + bheadSize > buf.length) return null;
    let len, old, sdna, count, dataOff;
    if (v5) {
      sdna = le ? buf.readInt32LE(off + 4) : buf.readInt32BE(off + 4);
      old = ptrSize === 8
        ? (le ? buf.readBigUInt64LE(off + 8) : buf.readBigUInt64BE(off + 8)).toString(16)
        : (le ? buf.readUInt32LE(off + 8) : buf.readUInt32BE(off + 8)).toString(16);
      len = Number(le ? buf.readBigUInt64LE(off + 8 + ptrSize) : buf.readBigUInt64BE(off + 8 + ptrSize));
      count = Number(le ? buf.readBigUInt64LE(off + 16 + ptrSize) : buf.readBigUInt64BE(off + 16 + ptrSize));
      dataOff = off + bheadSize;
    } else {
      len = le ? buf.readUInt32LE(off + 4) : buf.readUInt32BE(off + 4);
      if (ptrSize === 8) old = (le ? buf.readBigUInt64LE(off + 8) : buf.readBigUInt64BE(off + 8)).toString(16);
      else old = (le ? buf.readUInt32LE(off + 8) : buf.readUInt32BE(off + 8)).toString(16);
      sdna = le ? buf.readInt32LE(off + 8 + ptrSize) : buf.readInt32BE(off + 8 + ptrSize);
      count = le ? buf.readInt32LE(off + 12 + ptrSize) : buf.readInt32BE(off + 12 + ptrSize);
      dataOff = off + bheadSize;
    }
    if (!Number.isFinite(len) || len < 0 || dataOff + len > buf.length) return null;
    blocks.push({ code, len, old, sdna, count, offset: dataOff });
    off = dataOff + len;
    if (align4) off = (off + 3) & ~3;
  }
  return blocks.length ? blocks : null;
}

// ---------------------------------------------------------------- 场景提取
class BlendReader {
  constructor(buf) {
    this.buf = buf;
    this.hdr = parseBlendHeader(buf);
    // 正常不需要对齐补齐；个别旧版本会 4 字节对齐，解析失败时回退再试
    let blocks = scanBlocks(buf, this.hdr, { align4: false });
    if (!blocks || !blocks.some((b) => b.code === 'DNA1')) blocks = scanBlocks(buf, this.hdr, { align4: true });
    if (!blocks) throw new Error('.blend 文件结构损坏（无法扫描数据块）');
    this.blocks = blocks;
    const dnaBlk = blocks.find((b) => b.code === 'DNA1');
    if (!dnaBlk) throw new Error('.blend 文件缺少 DNA1 结构信息');
    this.sdna = parseDNA(buf, dnaBlk.offset, dnaBlk.len, this.hdr.le, this.hdr.ptrSize);
    this.byOld = new Map();
    for (const b of blocks) if (b.old && b.old !== '0') this.byOld.set(b.old, b);
    this.layouts = new Map();
  }

  layout(structName) {
    if (!this.layouts.has(structName)) this.layouts.set(structName, buildLayout(this.sdna, structName));
    return this.layouts.get(structName);
  }

  structNameOfBlock(b) {
    const strc = this.sdna.strc[b.sdna];
    return strc ? this.sdna.types[strc.typeIdx] : '';
  }

  u8(off) { return this.buf[off]; }
  u16(off) { return this.hdr.le ? this.buf.readUInt16LE(off) : this.buf.readUInt16BE(off); }
  i16(off) { return this.hdr.le ? this.buf.readInt16LE(off) : this.buf.readInt16BE(off); }
  u32(off) { return this.hdr.le ? this.buf.readUInt32LE(off) : this.buf.readUInt32BE(off); }
  i32(off) { return this.hdr.le ? this.buf.readInt32LE(off) : this.buf.readInt32BE(off); }
  f32(off) { return this.hdr.le ? this.buf.readFloatLE(off) : this.buf.readFloatBE(off); }
  ptr(off) {
    if (this.hdr.ptrSize === 8) {
      return (this.hdr.le ? this.buf.readBigUInt64LE(off) : this.buf.readBigUInt64BE(off)).toString(16);
    }
    return (this.hdr.le ? this.buf.readUInt32LE(off) : this.buf.readUInt32BE(off)).toString(16);
  }
  cstr(off, maxLen) {
    let e = off;
    const lim = Math.min(this.buf.length, off + maxLen);
    while (e < lim && this.buf[e] !== 0) e++;
    return this.buf.toString('utf8', off, e);
  }

  /** 块内字段值；fld 来自 layout(blockStruct) */
  fieldBase(block) { return block.offset; }
  getPtr(block, layout, fieldName) {
    const f = layout?.byName.get(fieldName);
    if (!f || !f.isPtr) return '0';
    return this.ptr(block.offset + f.offset);
  }
  getInt(block, layout, fieldName, def = 0) {
    const f = layout?.byName.get(fieldName);
    if (!f) return def;
    const o = block.offset + f.offset;
    if (f.elemSize === 4) return this.i32(o);
    if (f.elemSize === 2) return this.i16(o);
    if (f.elemSize === 8) return Number(this.hdr.le ? this.buf.readBigInt64LE(o) : this.buf.readBigInt64BE(o));
    return this.u8(o);
  }
  getFloat(block, layout, fieldName, def = 0) {
    const f = layout?.byName.get(fieldName);
    if (!f) return def;
    return this.f32(block.offset + f.offset);
  }
  getFloats(block, layout, fieldName, count) {
    const f = layout?.byName.get(fieldName);
    if (!f) return null;
    const n = count ?? f.count;
    const out = new Float32Array(n);
    for (let i = 0; i < n; i++) out[i] = this.f32(block.offset + f.offset + i * 4);
    return out;
  }
  /** 从内联结构某字段（结构体路径）读取 */
  readStructField(block, layout, structPath, fieldName) {
    // 先找到目标结构体的字节偏移
    const parts = structPath.split('.');
    let curLayout = layout;
    let base = block.offset;
    for (const part of parts) {
      const f = curLayout?.byName.get(part);
      if (!f) return null;
      base += f.offset;
      curLayout = this.layout(f.type);
    }
    if (!curLayout) return null;
    const f = curLayout.byName.get(fieldName);
    if (!f) return null;
    return { base, layout: curLayout, field: f, offset: base + f.offset };
  }

  readIDName(block, layout) {
    // ID.name 是内联结构字段；Blender 2.8+ 起 ID 名会带 2 字符类型前缀（OBPlane / MAMaterial / MEMesh）
    const idField = layout?.byName.get('id');
    if (!idField) return '';
    const idLayout = this.layout(idField.type) || this.layout('ID');
    if (!idLayout) return '';
    const nf = idLayout.byName.get('name');
    if (!nf) return '';
    let name = this.cstr(block.offset + idField.offset + nf.offset, nf.size);
    const pfx = String(block.code || '').replace(/\0+$/, '');
    if (pfx.length === 2 && name.startsWith(pfx)) name = name.slice(2);
    return name.replace(/\.\d+$/, '');
  }

  /** 读一个指针数组块（如 Mesh.mat → Material* 数组） */
  readPtrArray(ptrHex, count) {
    const out = [];
    const blk = this.byOld.get(ptrHex);
    if (!blk) return out;
    const cap = Math.floor(blk.len / this.hdr.ptrSize);
    const want = (count && count > 0) ? count : (blk.count > 1 ? blk.count : cap);
    const n = Math.max(0, Math.min(want, cap));
    for (let i = 0; i < n; i++) out.push(this.ptr(blk.offset + i * this.hdr.ptrSize));
    return out;
  }

  /** 读取顶点位置：旧版 mvert，或 4.x/5.x 属性层 position */
  extractPositions(meshBlk, meshLayout) {
    // 旧版：mvert → MVert[]，取 co[3]
    const mvertPtr = this.getPtr(meshBlk, meshLayout, 'mvert');
    if (mvertPtr !== '0') {
      const blk = this.byOld.get(mvertPtr);
      const sn = blk && this.structNameOfBlock(blk);
      const lay = blk && sn ? this.layout(sn) : null;
      const n = blk ? (blk.count || Math.floor(blk.len / Math.max(1, lay?.size || 12))) : 0;
      if (blk && lay && lay.byName.has('co')) {
        const co = lay.byName.get('co');
        const out = new Float32Array(n * 3);
        for (let i = 0; i < n; i++) {
          const b = blk.offset + i * lay.size + co.offset;
          out[i * 3] = this.f32(b); out[i * 3 + 1] = this.f32(b + 4); out[i * 3 + 2] = this.f32(b + 8);
        }
        return out;
      }
      if (blk) {
        const out = new Float32Array(n * 3);
        for (let i = 0; i < n * 3; i++) out[i] = this.f32(blk.offset + i * 4);
        return out;
      }
    }
    // 4.x / 5.x：属性层里的 "position"
    const d = this.readLayerData(this.findAttrLayer(meshBlk, meshLayout, ['position', 'vertex_position', 'verts']), 12);
    if (d) {
      const cnt = d.count;
      const out = new Float32Array(cnt * 3);
      for (let i = 0; i < cnt * 3; i++) out[i] = this.f32(d.blk.offset + i * 4);
      return out;
    }
    return new Float32Array(0);
  }

  /** 找到网格属性层（CustomDataLayer）：兼容 3.x vdata/ldata/pdata/fdata，4.0+ 属性层与 5.x AttributeStorage */
  findAttrLayer(meshBlk, meshLayout, names) {
    const all = this.allAttrLayers(meshBlk, meshLayout);
    if (!names) return all.length ? all[0] : null;
    return all.find((l) => names.some((x) => x === l.clean || x === l.name)) || null;
  }

  allAttrLayers(meshBlk, meshLayout) {
    if (!meshLayout) return [];
    if (!this._layerCache) this._layerCache = new WeakMap();
    if (this._layerCache.has(meshBlk)) return this._layerCache.get(meshBlk);
    const out = [];
    // CustomData 字段（旧版 vdata/ldata/pdata/fdata/edata，4.x 也可能沿用）
    const cdPaths = ['attributes', 'vertex_data', 'corner_data', 'face_data', 'vdata', 'ldata', 'pdata', 'fdata', 'edata'];
    for (const p of cdPaths) {
      const f = meshLayout.byName.get(p);
      if (!f) continue;
      const base = meshBlk.offset + f.offset;
      if (f.isPtr) {
        const cdBlk = this.byOld.get(this.ptr(base));
        if (cdBlk) out.push(...this.attrLayersFromCustomData(cdBlk, this.layout(this.structNameOfBlock(cdBlk))));
      } else {
        const cdLayout = this.layout(f.type);
        if (cdLayout && cdLayout.byName.has('layers')) out.push(...this.attrLayersFromCustomDataRange(base, cdLayout));
        else if (cdLayout && cdLayout.byName.has('dna_attributes')) out.push(...this.attrStorageLayers(base, cdLayout));
      }
    }
    // 5.x AttributeStorage
    const asF = meshLayout.byName.get('attribute_storage');
    if (asF && !asF.isPtr) {
      const al = this.layout(asF.type);
      if (al) out.push(...this.attrStorageLayers(meshBlk.offset + asF.offset, al));
    }
    if (meshLayout.byName.has('layers')) out.push(...this.layersFromPtr(meshBlk, meshLayout, 'layers', 'totlayer'));
    this._layerCache.set(meshBlk, out);
    return out;
  }

  attrLayersFromCustomData(cdBlk, cdLayout) {
    if (!cdLayout) return [];
    return this.attrLayersFromCustomDataRange(cdBlk.offset, cdLayout);
  }
  attrLayersFromCustomDataRange(cdBase, cdLayout) {
    if (!cdLayout) return [];
    const layersField = cdLayout.byName.get('layers');
    const totField = cdLayout.byName.get('totlayer') || cdLayout.byName.get('layer_count') || cdLayout.byName.get('tot');
    if (!layersField || !totField) return [];
    return this.readLayers(this.ptr(cdBase + layersField.offset), this.i32(cdBase + totField.offset));
  }
  layersFromPtr(blk, layout, layersName, totName) {
    const lf = layout.byName.get(layersName);
    const tf = layout.byName.get(totName);
    if (!lf || !tf) return [];
    return this.readLayers(this.ptr(blk.offset + lf.offset), this.i32(blk.offset + tf.offset));
  }

  /** 5.x AttributeStorage：{ Attribute *dna_attributes; int dna_attributes_num; } */
  attrStorageLayers(base, asLayout) {
    const out = [];
    const ptrF = asLayout.byName.get('dna_attributes');
    const numF = asLayout.byName.get('dna_attributes_num');
    if (!ptrF || !numF) return out;
    const num = this.i32(base + numF.offset);
    if (!(num > 0)) return out;
    const arr = this.byOld.get(this.ptr(base + ptrF.offset));
    if (!arr) return out;
    const lay = this.layout(this.structNameOfBlock(arr)) || this.layout('Attribute');
    if (!lay) return out;
    const nameF = lay.byName.get('name');
    const dataF = lay.byName.get('data');
    if (!nameF || !dataF) return out;
    const n = Math.min(num, Math.floor(arr.len / Math.max(1, lay.size)));
    for (let i = 0; i < n; i++) {
      const b = arr.offset + i * lay.size;
      let nm = '';
      if (nameF.isPtr) {
        const nb = this.byOld.get(this.ptr(b + nameF.offset));
        if (nb) nm = this.cstr(nb.offset, nb.len);
      } else nm = this.cstr(b + nameF.offset, nameF.size);
      out.push({ name: nm, clean: nm.replace(/^\./, ''), dataPtr: this.ptr(b + dataF.offset), layerBlock: arr, index: i });
    }
    return out;
  }

  readLayers(layersPtr, totlayer) {
    const out = [];
    const blk = this.byOld.get(layersPtr);
    if (!blk || !(totlayer > 0)) return out;
    const sn = this.structNameOfBlock(blk);
    const lay = this.layout(sn) || this.layout('CustomDataLayer');
    if (!lay) return out;
    const n = Math.min(totlayer, Math.floor(blk.len / Math.max(1, lay.size)));
    const nameF = lay.byName.get('name');
    const dataF = lay.byName.get('data');
    for (let i = 0; i < n; i++) {
      const base = blk.offset + i * lay.size;
      const nm = nameF ? this.cstr(base + nameF.offset, nameF.size) : '';
      const dataPtr = dataF ? this.ptr(base + dataF.offset) : '0';
      if (dataPtr === '0' && !nm) continue;
      out.push({ name: nm, clean: nm.replace(/^\./, ''), dataPtr, layerBlock: blk, index: i });
    }
    return out;
  }

  /** 读取指定属性层的常量数据块（按元素字节数切分）；兼容 AttributeArray / AttributeSingle 包装 */
  readLayerData(layer, elemBytes) {
    if (!layer || !layer.dataPtr || layer.dataPtr === '0') return null;
    let blk = this.byOld.get(layer.dataPtr);
    if (!blk) return null;
    const sn = this.structNameOfBlock(blk);
    if (sn === 'AttributeArray' || sn === 'AttributeSingle') {
      const lay = this.layout(sn);
      const df = lay?.byName.get('data');
      if (df) {
        const inner = this.byOld.get(this.ptr(blk.offset + df.offset));
        if (inner) blk = inner;
      }
    }
    if (!elemBytes) return { blk, count: Math.floor(blk.len / 4) };
    return { blk, count: Math.floor(blk.len / elemBytes) };
  }

  /** 读取面（多边形）顶点索引：返回 [{ verts:[..], mat: number }] 以及可选 UV */
  extractFaces(meshBlk, meshLayout, vertCount) {
    const faces = [];
    // 旧版 mpoly + mloop
    const mpolyPtr = this.getPtr(meshBlk, meshLayout, 'mpoly');
    const mloopPtr = this.getPtr(meshBlk, meshLayout, 'mloop');
    if (mpolyPtr !== '0' && mloopPtr !== '0') {
      const polyBlk = this.byOld.get(mpolyPtr);
      const loopBlk = this.byOld.get(mloopPtr);
      if (polyBlk && loopBlk) {
        const pLay = this.layout(this.structNameOfBlock(polyBlk)) || this.layout('MPoly');
        const lLay = this.layout(this.structNameOfBlock(loopBlk)) || this.layout('MLoop');
        const nPoly = polyBlk.count || (pLay ? Math.floor(polyBlk.len / pLay.size) : 0);
        const lsF = pLay?.byName.get('loopstart');
        const tlF = pLay?.byName.get('totloop');
        const mnF = pLay?.byName.get('mat_nr');
        const vF = lLay?.byName.get('v');
        if (lsF && tlF && vF && lLay) {
          for (let i = 0; i < nPoly; i++) {
            const pb = polyBlk.offset + i * pLay.size;
            const start = this.i32(pb + lsF.offset);
            const tot = this.i32(pb + tlF.offset);
            const mat = mnF ? this.i16(pb + mnF.offset) : 0;
            if (tot < 3 || tot > 32 || start < 0) continue;
            const verts = [];
            let ok = true;
            for (let k = 0; k < tot; k++) {
              const lb = loopBlk.offset + (start + k) * lLay.size + vF.offset;
              if (lb + 4 > loopBlk.offset + loopBlk.len) { ok = false; break; }
              const vi = this.i32(lb);
              if (vi < 0 || vi >= vertCount) { ok = false; break; }
              verts.push(vi);
            }
            if (ok) faces.push({ verts, mat });
          }
          return faces;
        }
      }
    }
    // 新版（4.0+）：corner_vert + face_offset（或 offsets）
    const cvLayer = this.findAttrLayer(meshBlk, meshLayout, ['corner_vert', 'corner_verts', 'loops_vertex']);
    const cv = this.readLayerData(cvLayer, 4);
    if (cv) {
      const readInts = (blk) => {
        const out = new Int32Array(Math.floor(blk.len / 4));
        for (let i = 0; i < out.length; i++) out[i] = this.i32(blk.offset + i * 4);
        return out;
      };
      const cornerVerts = readInts(cv.blk);
      const foLayer = this.findAttrLayer(meshBlk, meshLayout, ['face_offset', 'face_offsets', 'poly_offset']);
      const fo = this.readLayerData(foLayer, 4);
      const totPoly = Math.max(0, this.getInt(meshBlk, meshLayout, 'totpoly', 0) || (fo ? fo.count - 1 : 0));
      const matLayer = this.findAttrLayer(meshBlk, meshLayout, ['material_index', 'mat_nr']);
      const matData = this.readLayerData(matLayer, 4);
      let offsets = null;
      // 4.2+：偏移数组直接放在 Mesh.poly_offset_indices（指针或内联）+ 共 totpoly+1 个 int
      const poiF = meshLayout?.byName.get('poly_offset_indices');
      if (poiF) {
        let poiBlk = null;
        if (poiF.isPtr) poiBlk = this.byOld.get(this.ptr(meshBlk.offset + poiF.offset));
        else if (poiF.type === 'int' && poiF.count > 1) {
          // 内联 int 数组
          const arr = new Int32Array(poiF.count);
          for (let k = 0; k < arr.length; k++) arr[k] = this.i32(meshBlk.offset + poiF.offset + k * 4);
          if (arr.length >= 2) offsets = arr;
        }
        if (!offsets && poiBlk && poiBlk.len >= 8) {
          const n = Math.floor(poiBlk.len / 4);
          const arr = new Int32Array(n);
          for (let k = 0; k < n; k++) arr[k] = this.i32(poiBlk.offset + k * 4);
          if (arr.length >= 2 && arr[arr.length - 1] <= cornerVerts.length + 1) offsets = arr;
        }
      }
      if (!offsets && fo && fo.count >= 2) {
        offsets = readInts(fo.blk);
      }
      if (!offsets) {
        // 没有 face_offset：尝试 corner_offset（每面第一个 corner 的偏移）
        const coLayer = this.findAttrLayer(meshBlk, meshLayout, ['corner_offset', 'corner_offsets']);
        const co = this.readLayerData(coLayer, 4);
        if (co) {
          offsets = readInts(co.blk);
          if (offsets.length === totPoly) offsets = Int32Array.from([...offsets, cornerVerts.length]);
        }
      }
      if (offsets && offsets.length >= 2) {
        const nF = Math.min(totPoly || offsets.length - 1, offsets.length - 1);
        for (let i = 0; i < nF; i++) {
          const s = offsets[i], e = offsets[i + 1];
          const tot = e - s;
          if (tot < 3 || tot > 64 || s < 0 || e > cornerVerts.length) continue;
          const verts = [];
          let ok = true;
          for (let k = s; k < e; k++) {
            const vi = cornerVerts[k];
            if (vi < 0 || vi >= vertCount) { ok = false; break; }
            verts.push(vi);
          }
          if (ok) {
            const mat = matData && i < matData.count ? this.i32(matData.blk.offset + i * 4) : 0;
            faces.push({ verts, mat });
          }
        }
        return faces;
      }
      // 兜底：连续的三角/四边假设（很少走到）：每 3 个 corner 一个面
      if (cornerVerts.length >= 3) {
        for (let i = 0; i + 2 < cornerVerts.length; i += 3) {
          const verts = [cornerVerts[i], cornerVerts[i + 1], cornerVerts[i + 2]];
          if (verts.every((v) => v >= 0 && v < vertCount)) faces.push({ verts, mat: 0 });
        }
      }
    }
    return faces;
  }

  /** 读取 UV：旧版 mloopuv（MLoopUV.uv）或新版属性层（float2 per corner，层名可能是 uv / UVMap / UV贴图 等） */
  extractUVs(meshBlk, meshLayout, faces) {
    const cornerCount = faces.reduce((s, f) => s + f.verts.length, 0);
    // 新版属性层：按层名含 uv 优先，其次按数据块大小与 vec2f 匹配
    const layers = this.allAttrLayers(meshBlk, meshLayout);
    const tryLayer = (layer) => {
      const d = this.readLayerData(layer, 8);
      if (!d || d.count < cornerCount) return null;
      const out = new Float32Array(cornerCount * 2);
      for (let i = 0; i < cornerCount; i++) {
        out[i * 2] = this.f32(d.blk.offset + i * 8);
        out[i * 2 + 1] = this.f32(d.blk.offset + i * 8 + 4);
      }
      return out;
    };
    for (const l of layers) {
      if (/uv/i.test(l.name)) {
        const uv = tryLayer(l);
        if (uv) return uv;
      }
    }
    for (const l of layers) {
      const d = this.readLayerData(l, 8);
      if (!d) continue;
      const sn = this.structNameOfBlock(d.blk);
      if (sn === 'vec2f' && Math.abs(d.count - cornerCount) <= 1) {
        const uv = tryLayer(l);
        if (uv) return uv;
      }
    }
    // 旧版 mloopuv（MLoopUV: uv x,y,... floats）
    const lp = this.getPtr(meshBlk, meshLayout, 'mloopuv');
    if (lp && lp !== '0') {
      const blk = this.byOld.get(lp);
      if (blk) {
        const lay = this.layout(this.structNameOfBlock(blk)) || this.layout('MLoopUV');
        const uf = lay?.byName.get('uv') || lay?.byName.get('uv_final');
        if (lay && uf && uf.elemSize === 4) {
          const out = new Float32Array(cornerCount * 2);
          const n = blk.count || Math.floor(blk.len / lay.size);
          for (let i = 0; i < cornerCount && i < n; i++) {
            const b = blk.offset + i * lay.size + uf.offset;
            out[i * 2] = this.f32(b); out[i * 2 + 1] = this.f32(b + 4);
          }
          return out;
        }
      }
    }
    return null;
  }

  extractMaterial(matBlk, matLayout) {
    const name = this.readIDName(matBlk, matLayout) || 'Material';
    let color = [0.72, 0.76, 0.86];
    // 优先 rgba[4] / r,g,b
    const rgbaF = matLayout?.byName.get('rgba');
    const rF = matLayout?.byName.get('r');
    if (rgbaF && rgbaF.count >= 3) {
      color = [this.f32(matBlk.offset + rgbaF.offset), this.f32(matBlk.offset + rgbaF.offset + 4), this.f32(matBlk.offset + rgbaF.offset + 8)];
    } else if (rF) {
      color = [this.getFloat(matBlk, matLayout, 'r', 0.7), this.getFloat(matBlk, matLayout, 'g', 0.7), this.getFloat(matBlk, matLayout, 'b', 0.7)];
    }
    const alphaF = matLayout?.byName.get('alpha') || matLayout?.byName.get('a');
    let alpha = alphaF ? this.getFloat(matBlk, matLayout, alphaF.name, 1) : 1;
    if (rgbaF && rgbaF.count >= 4) alpha = this.f32(matBlk.offset + rgbaF.offset + 12);
    // 很多 .blend（尤其节点材质 / 4.x/5.x）的 Material.alpha 字段是 0 或未初始化，直接当透明会把整个场景「变没」：<=0 一律按不透明处理
    if (!(alpha > 0.02 && alpha <= 1)) alpha = 1;
    return { name, color, alpha };
  }

  extractObjectMatrix(objBlk, objLayout) {
    const mF = objLayout?.byName.get('object_to_world') || objLayout?.byName.get('obmat');
    if (mF && mF.type === 'float' && mF.count >= 16) {
      const out = new Array(16);
      for (let i = 0; i < 16; i++) out[i] = this.f32(objBlk.offset + mF.offset + i * 4);
      return out;
    }
    // 回退：loc / rot / scale（Euler XYZ，弧度）
    const loc = this.getFloats(objBlk, objLayout, 'loc', 3) || new Float32Array([0, 0, 0]);
    const rot = this.getFloats(objBlk, objLayout, 'rot', 3) || new Float32Array([0, 0, 0]);
    const scl = this.getFloats(objBlk, objLayout, 'scale', 3) || new Float32Array([1, 1, 1]);
    return composeTRS(loc, rot, scl);
  }

  extractMesh(meshBlk) {
    const meshLayout = this.layout(this.structNameOfBlock(meshBlk)) || this.layout('Mesh');
    if (!meshLayout) return null;
    const positions = this.extractPositions(meshBlk, meshLayout);
    const vertCount = positions.length / 3;
    if (!vertCount) return null;
    const faces = this.extractFaces(meshBlk, meshLayout, vertCount);
    if (!faces.length) return null;
    const uvs = this.extractUVs(meshBlk, meshLayout, faces);
    // 材质
    const mats = [];
    const totcol = Math.max(0, this.getInt(meshBlk, meshLayout, 'totcol', 0));
    const matPtr = this.getPtr(meshBlk, meshLayout, 'mat');
    if (matPtr !== '0' && totcol > 0) {
      for (const p of this.readPtrArray(matPtr, totcol)) {
        const b = this.byOld.get(p);
        if (!b) { mats.push({ name: 'Material', color: [0.72, 0.76, 0.86], alpha: 1 }); continue; }
        const lay = this.layout(this.structNameOfBlock(b)) || this.layout('Material');
        mats.push(this.extractMaterial(b, lay));
      }
    }
    if (!mats.length) mats.push({ name: 'Material', color: [0.72, 0.76, 0.86], alpha: 1 });
    return { positions, faces, uvs, materials: mats };
  }

  readScene() {
    const objects = [];
    const materials = [];
    let totalVerts = 0, totalFaces = 0, skipped = 0, lights = 0, cameras = 0;
    // 收集材质（MA 块）
    const matNameByOld = new Map();
    for (const b of this.blocks) {
      const sn = this.structNameOfBlock(b);
      if (b.code === 'MA' || sn === 'Material') {
        const lay = this.layout(sn) || this.layout('Material');
        const mat = this.extractMaterial(b, lay);
        matNameByOld.set(b.old, mat.name);
        materials.push(mat);
      }
    }
    const meshCache = new Map();
    const MAX_VERTS = 400000, MAX_FACES = 600000;
    for (const b of this.blocks) {
      const sn = this.structNameOfBlock(b);
      const isObj = b.code === 'OB' || sn === 'Object';
      if (!isObj) continue;
      const objLayout = this.layout(sn) || this.layout('Object');
      if (!objLayout) continue;
      const type = this.getInt(b, objLayout, 'type', 0);
      const name = this.readIDName(b, objLayout) || `Object_${objects.length + 1}`;
      if (type === 10 || type === 12) { lights++; continue; }
      if (type === 11) { cameras++; continue; }
      if (type !== 1) continue; // 只导入网格对象
      const dataPtr = this.getPtr(b, objLayout, 'data');
      const meshBlk = this.byOld.get(dataPtr);
      if (!meshBlk) { skipped++; continue; }
      let mesh = meshCache.get(dataPtr);
      if (!mesh) {
        try { mesh = this.extractMesh(meshBlk); } catch { mesh = null; }
        meshCache.set(dataPtr, mesh);
      }
      if (!mesh) { skipped++; continue; }
      if (totalVerts + mesh.positions.length / 3 > MAX_VERTS || totalFaces + mesh.faces.length > MAX_FACES) { skipped++; continue; }
      totalVerts += mesh.positions.length / 3;
      totalFaces += mesh.faces.length;
      // 材质名合并真实名
      const matPtr = this.getPtr(meshBlk, this.layout(this.structNameOfBlock(meshBlk)), 'mat');
      let matNames = null;
      if (matPtr !== '0') {
        const totcol = this.getInt(meshBlk, this.layout(this.structNameOfBlock(meshBlk)), 'totcol', 0);
        matNames = this.readPtrArray(matPtr, totcol).map((p) => matNameByOld.get(p) || 'Material');
      }
      objects.push({
        name,
        matrix: this.extractObjectMatrix(b, objLayout),
        positions: mesh.positions,
        faces: mesh.faces,
        uvs: mesh.uvs,
        materials: mesh.materials.map((m, i) => ({ ...m, name: (matNames && matNames[i]) || m.name })),
      });
    }
    return {
      objects, materials, stats: { objects: objects.length, meshes: meshCache.size, verts: totalVerts, faces: totalFaces, materials: materials.length, lights, cameras, skipped },
    };
  }
}

function composeTRS(loc, rot, scl) {
  // Euler XYZ → 旋转矩阵（列主序），再乘缩放并写入平移
  const [rx, ry, rz] = rot;
  const cx = Math.cos(rx), sx = Math.sin(rx);
  const cy = Math.cos(ry), sy = Math.sin(ry);
  const cz = Math.cos(rz), sz = Math.sin(rz);
  // R = Rz * Ry * Rx（Blender 默认 XYZ euler）
  const r00 = cz * cy, r01 = cz * sy * sx - sz * cx, r02 = cz * sy * cx + sz * sx;
  const r10 = sz * cy, r11 = sz * sy * sx + cz * cx, r12 = sz * sy * cx - cz * sx;
  const r20 = -sy, r21 = cy * sx, r22 = cy * cx;
  const [sx2, sy2, sz2] = scl;
  const [lx, ly, lz] = loc;
  return [
    r00 * sx2, r10 * sx2, r20 * sx2, 0,
    r01 * sy2, r11 * sy2, r21 * sy2, 0,
    r02 * sz2, r12 * sz2, r22 * sz2, 0,
    lx, ly, lz, 1,
  ];
}

/** 解析 .blend → 场景文档（对象矩阵 + 顶点 + 面 + 材质） */
export function parseBlend(input, { maxVerts = 400000 } = {}) {
  const buf = decompressBlend(input);
  const reader = new BlendReader(buf);
  const scene = reader.readScene();
  void maxVerts;
  return {
    version: reader.hdr.version,
    ptrSize: reader.hdr.ptrSize,
    ...scene,
  };
}

// ---------------------------------------------------------------- GLB 导出
function pad4(n) { return (4 - (n % 4)) % 4; }

export function buildGLB(scene) {
  const chunks = []; // {data:Buffer}
  let byteLen = 0;
  const bufferViews = [];
  const accessors = [];
  const gltf = {
    asset: { version: '2.0', generator: 'PMXChat blend-import' },
    scene: 0,
    scenes: [{ name: 'Scene', nodes: [] }],
    nodes: [],
    meshes: [],
    materials: [],
    accessors,
    bufferViews,
    buffers: [],
  };
  const addView = (data, target) => {
    const off = byteLen;
    chunks.push(data);
    byteLen += data.length;
    const pad = pad4(byteLen);
    if (pad) { chunks.push(Buffer.alloc(pad)); byteLen += pad; }
    const idx = bufferViews.length;
    bufferViews.push({ buffer: 0, byteOffset: off, byteLength: data.length, ...(target ? { target } : {}) });
    return idx;
  };
  const matIndex = new Map();
  const getMat = (m) => {
    const key = `${m.name}|${m.color.map((x) => x.toFixed(3)).join(',')}|${m.alpha}`;
    if (matIndex.has(key)) return matIndex.get(key);
    const idx = gltf.materials.length;
    const alpha = (m.alpha > 0.02 && m.alpha <= 1) ? m.alpha : 1;
    gltf.materials.push({
      name: m.name || 'Material',
      pbrMetallicRoughness: {
        baseColorFactor: [m.color[0], m.color[1], m.color[2], alpha],
        metallicFactor: 0.0,
        roughnessFactor: 0.82,
      },
      doubleSided: true,
      ...(alpha < 0.999 ? { alphaMode: 'BLEND' } : {}),
    });
    matIndex.set(key, idx);
    return idx;
  };

  for (const ob of scene.objects) {
    // 按材质分组面
    const groups = new Map();
    for (const f of ob.faces) {
      const mi = Math.max(0, Math.min(f.mat | 0, ob.materials.length - 1));
      if (!groups.has(mi)) groups.set(mi, []);
      groups.get(mi).push(f);
    }
    if (!groups.size) continue;
    // 顶点重映射（按组构建索引用同一份 POSITION）
    const pos = Buffer.from(ob.positions.buffer, ob.positions.byteOffset, ob.positions.byteLength);
    const posView = addView(pos, 34962);
    let minX = Infinity, minY = Infinity, minZ = Infinity, maxX = -Infinity, maxY = -Infinity, maxZ = -Infinity;
    for (let i = 0; i < ob.positions.length; i += 3) {
      const x = ob.positions[i], y = ob.positions[i + 1], z = ob.positions[i + 2];
      if (x < minX) minX = x; if (x > maxX) maxX = x;
      if (y < minY) minY = y; if (y > maxY) maxY = y;
      if (z < minZ) minZ = z; if (z > maxZ) maxZ = z;
    }
    const posAcc = accessors.length;
    accessors.push({ bufferView: posView, componentType: 5126, count: ob.positions.length / 3, type: 'VEC3', min: [minX, minY, minZ], max: [maxX, maxY, maxZ] });

    // UV：把每个 corner 的 uv 随索引一起展开（每面独立顶点索引）以保证正确性
    let uvAcc = -1;
    const hasUV = ob.uvs && ob.uvs.length >= ob.faces.length * 2;
    const primitives = [];
    let cornerCursor = 0;
    // 重新遍历 faces 以追踪 corner 下标
    const faceGroups = new Map();
    {
      let cur = 0;
      for (const f of ob.faces) {
        const mi = Math.max(0, Math.min(f.mat | 0, ob.materials.length - 1));
        if (!faceGroups.has(mi)) faceGroups.set(mi, []);
        faceGroups.get(mi).push({ f, cur });
        cur += f.verts.length;
      }
    }
    let newPositions = null, newUVs = null, posStart = 0, uvStart = 0;
    if (hasUV) {
      // 展开 corner → 独立顶点（POSITION + TEXCOORD_0），避免不同 UV 冲突
      const posOut = []; const uvOut = []; const idxOut = [];
      // 每个材质组一个索引缓冲，共用展开后的顶点
      let vCursor = 0;
      const groupIndices = new Map();
      for (const [mi, list] of faceGroups) {
        const ind = [];
        for (const { f, cur } of list) {
          for (let k = 0; k < f.verts.length; k++) {
            const vi = f.verts[k];
            posOut.push(ob.positions[vi * 3], ob.positions[vi * 3 + 1], ob.positions[vi * 3 + 2]);
            const ci = cur + k;
            uvOut.push(ob.uvs[ci * 2], ob.uvs[ci * 2 + 1]);
            ind.push(vCursor++);
          }
        }
        groupIndices.set(mi, ind);
      }
      newPositions = new Float32Array(posOut);
      newUVs = new Float32Array(uvOut);
      // 顶点数可能很多，索引按需用 uint32
      for (const [mi, ind] of groupIndices) {
        const idxBuf = new Uint32Array(ind);
        const iv = addView(Buffer.from(idxBuf.buffer), 34963);
        const iAcc = accessors.length;
        accessors.push({ bufferView: iv, componentType: 5125, count: idxBuf.length, type: 'SCALAR' });
        primitives.push({ attributes: { POSITION: -1, TEXCOORD_0: -1 }, indices: iAcc, material: getMat(ob.materials[mi]), _mi: mi });
      }
      // 写入共享 POSITION / UV 访问器
      const pv = addView(Buffer.from(newPositions.buffer), 34962);
      let mnx = Infinity, mny = Infinity, mnz = Infinity, mxx = -Infinity, mxy = -Infinity, mxz = -Infinity;
      for (let i = 0; i < newPositions.length; i += 3) {
        const x = newPositions[i], y = newPositions[i + 1], z = newPositions[i + 2];
        if (x < mnx) mnx = x; if (x > mxx) mxx = x;
        if (y < mny) mny = y; if (y > mxy) mxy = y;
        if (z < mnz) mnz = z; if (z > mxz) mxz = z;
      }
      posStart = accessors.length;
      accessors.push({ bufferView: pv, componentType: 5126, count: newPositions.length / 3, type: 'VEC3', min: [mnx, mny, mnz], max: [mxx, mxy, mxz] });
      const uvBuf = addView(Buffer.from(newUVs.buffer), 34962);
      uvStart = accessors.length;
      accessors.push({ bufferView: uvBuf, componentType: 5126, count: newUVs.length / 2, type: 'VEC2' });
      for (const p of primitives) { p.attributes.POSITION = posStart; p.attributes.TEXCOORD_0 = uvStart; delete p._mi; }
    } else {
      for (const [mi, list] of faceGroups) {
        // 已是连续面；把 list 里的面拼成索引
        let count = 0;
        for (const { f } of list) count += f.verts.length;
        const ind = new Uint32Array(count);
        let k = 0;
        for (const { f } of list) for (const v of f.verts) ind[k++] = v;
        const iv = addView(Buffer.from(ind.buffer), 34963);
        const iAcc = accessors.length;
        accessors.push({ bufferView: iv, componentType: 5125, count: ind.length, type: 'SCALAR' });
        primitives.push({ attributes: { POSITION: posAcc }, indices: iAcc, material: getMat(ob.materials[mi]) });
      }
    }
    void cornerCursor; void newPositions; void posStart; void uvStart;
    const meshIdx = gltf.meshes.length;
    gltf.meshes.push({ name: ob.name, primitives });
    const node = { name: ob.name, mesh: meshIdx };
    // 只写入非单位矩阵
    const isIdentity = (m) => m.every((v, i) => Math.abs(v - (i % 5 === 0 ? 1 : 0)) < 1e-6);
    if (!isIdentity(ob.matrix)) node.matrix = ob.matrix.map((v) => Number(v.toFixed(7)));
    gltf.scenes[0].nodes.push(gltf.nodes.length);
    gltf.nodes.push(node);
  }
  if (!gltf.nodes.length) throw new Error('这个 .blend 里没有可导入的网格对象（只有相机 / 灯光 / 空物体或曲线）');

  const bin = Buffer.concat(chunks);
  gltf.buffers.push({ byteLength: bin.length });
  const jsonStr = JSON.stringify(gltf);
  const jsonBuf = Buffer.from(jsonStr, 'utf8');
  const jsonPad = pad4(jsonBuf.length);
  const jsonChunk = jsonPad ? Buffer.concat([jsonBuf, Buffer.alloc(jsonPad, 0x20)]) : jsonBuf;
  const total = 12 + 8 + jsonChunk.length + 8 + bin.length;
  const header = Buffer.alloc(12);
  header.writeUInt32LE(0x46546c67, 0); // glTF
  header.writeUInt32LE(2, 4);
  header.writeUInt32LE(total, 8);
  const jh = Buffer.alloc(8); jh.writeUInt32LE(jsonChunk.length, 0); jh.writeUInt32LE(0x4e4f534a, 4);
  const bh = Buffer.alloc(8); bh.writeUInt32LE(bin.length, 0); bh.writeUInt32LE(0x004e4942, 4);
  return Buffer.concat([header, jh, jsonChunk, bh, bin]);
}

/** 一步到位：.blend 原始字节 → GLB 字节 */
export function blendToGLB(input) {
  const scene = parseBlend(input);
  const glb = buildGLB(scene);
  return { glb, scene };
}

export { BlendReader };