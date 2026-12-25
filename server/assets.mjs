// 资产扫描与上传（PMX/PMD 模型、VMD 动作、贴图等），模型信息缓存
import fs from 'node:fs';
import path from 'node:path';
import { ASSETS_DIR, MODELS_DIR, MOTIONS_DIR, SCENES_DIR, DATA_DIR, ensureDirs } from './config.mjs';

const MODEL_EXT = new Set(['.pmx', '.pmd']);
const MOTION_EXT = new Set(['.vmd']);
const SCENE_EXT = new Set(['.glb']);
const UPLOAD_EXT = new Set([
  '.pmx', '.pmd', '.vmd', '.vpd', '.png', '.jpg', '.jpeg', '.bmp', '.tga', '.gif', '.webp',
  '.sph', '.spa', '.tga', '.txt', '.wav', '.mp3',
]);

const INFO_FILE = path.join(DATA_DIR, 'modelinfo.json');
let modelInfo = null;

function toPosix(p) {
  return p.split(path.sep).join('/');
}

function walk(dir, exts) {
  const out = [];
  if (!fs.existsSync(dir)) return out;
  const stack = [dir];
  while (stack.length) {
    const cur = stack.pop();
    let entries = [];
    try { entries = fs.readdirSync(cur, { withFileTypes: true }); } catch { continue; }
    for (const ent of entries) {
      const full = path.join(cur, ent.name);
      if (ent.isDirectory()) { stack.push(full); continue; }
      if (!ent.isFile()) continue;
      const ext = path.extname(ent.name).toLowerCase();
      if (!exts.has(ext)) continue;
      let st;
      try { st = fs.statSync(full); } catch { continue; }
      const relFromAssets = toPosix(path.relative(ASSETS_DIR, full));
      const relFromDir = toPosix(path.relative(dir, full));
      out.push({
        name: path.basename(ent.name, ext),
        file: ent.name,
        rel: relFromAssets,               // 相对 assets/，如 models/miku/miku.pmx
        dir: path.dirname(relFromDir) === '.' ? '' : path.dirname(relFromDir),
        ext: ext.slice(1),
        size: st.size,
        mtime: st.mtimeMs,
        url: '/assets/' + relFromAssets.split('/').map(encodeURIComponent).join('/'),
      });
    }
  }
  out.sort((a, b) => b.mtime - a.mtime || a.rel.localeCompare(b.rel));
  return out;
}

export function scanAssets() {
  ensureDirs();
  const models = walk(MODELS_DIR, MODEL_EXT);
  const motions = walk(MOTIONS_DIR, MOTION_EXT);
  const scenes = walk(SCENES_DIR, SCENE_EXT);
  return { models, motions, scenes, scannedAt: Date.now() };
}

export function motionNames() {
  return scanAssets().motions.map((m) => m.name);
}

export function emotionNames(cfg) {
  return Object.keys(cfg.character.emotions || {}).filter((k) => k !== 'neutral');
}

function safeJoin(baseDir, relPath) {
  const rel = String(relPath || '').replace(/\\/g, '/').replace(/^\/+/, '');
  const segs = rel.split('/').filter((s) => s && s !== '.');
  if (!segs.length) throw new Error('路径为空');
  for (const s of segs) {
    if (s === '..' || s.includes(':')) throw new Error('路径不合法');
    if (/[\u0000-\u001f<>:"|?*]/.test(s)) throw new Error('文件名包含非法字符');
  }
  const full = path.resolve(baseDir, ...segs);
  if (!full.startsWith(path.resolve(baseDir) + path.sep)) throw new Error('路径越界');
  return full;
}

/** 保存前端上传的文件（原始二进制），返回相对 assets/ 的路径 */
export function saveUpload(dirName, relPath, buffer) {
  ensureDirs();
  const dirs = { models: MODELS_DIR, motions: MOTIONS_DIR };
  const base = dirs[dirName];
  if (!base) throw new Error('上传目录只能是 models 或 motions');
  const cleanRel = String(relPath || '').replace(/\\/g, '/');
  const ext = path.extname(cleanRel).toLowerCase();
  if (!UPLOAD_EXT.has(ext)) throw new Error(`不支持的文件类型：${ext || '(无扩展名)'}`);
  if (dirName === 'models' && ['.vmd', '.wav', '.mp3'].includes(ext)) throw new Error('动作/音频请上传到 motions 或 cache');
  if (dirName === 'motions' && ext !== '.vmd') throw new Error('动作目录只接受 .vmd 文件');
  const full = safeJoin(base, cleanRel);
  fs.mkdirSync(path.dirname(full), { recursive: true });
  fs.writeFileSync(full, buffer);
  return { rel: toPosix(path.relative(ASSETS_DIR, full)), size: buffer.length };
}

export function saveModelInfo(info) {
  modelInfo = {
    model: String(info?.model || ''),
    morphs: Array.isArray(info?.morphs) ? info.morphs.slice(0, 80).map(String) : [],
    bones: Array.isArray(info?.bones) ? info.bones.slice(0, 200).map(String) : [],
    boneCount: Number(info?.boneCount) || 0,
    height: Number(info?.height) || 0,
    updatedAt: Date.now(),
  };
  try { fs.writeFileSync(INFO_FILE, JSON.stringify(modelInfo)); } catch {}
  return modelInfo;
}

export function getModelInfo() {
  if (modelInfo) return modelInfo;
  try { modelInfo = JSON.parse(fs.readFileSync(INFO_FILE, 'utf8')); } catch { modelInfo = null; }
  return modelInfo;
}

export { safeJoin };