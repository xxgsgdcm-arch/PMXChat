// 打包脚本：在 Windows 上绕过 winCodeSign 解压的符号链接权限问题，然后调用 electron-builder。
//
// 背景：electron-builder 25 会把 winCodeSign 包解压到缓存目录，压缩包里带两个 macOS 的符号链接
// （darwin/10.12/lib/libcrypto.dylib、libssl.dylib）。普通用户账户（未开“开发者模式”）没有创建符号链接的权限，
// 7za 会因为这两个条目返回错误码 2，导致整个打包流程失败——而 Windows 打包真正需要的只有包里的 rcedit-x64.exe。
// 本脚本的做法：
//   1) 先正常跑一次 electron-builder；如果成功直接结束（有符号链接权限的机器走这条路）。
//   2) 失败时：把缓存里的 winCodeSign-*.7z 用 7za 自行解压（忽略符号链接条目的报错），
//      然后给 app-builder-lib 的 getSignVendorPath() 打一个幂等小补丁：支持 PMXCHAT_WINCODESIGN_DIR 环境变量指定目录，
//      再跑一次 electron-builder。
//
// 用法：node tools/pack.mjs            → 便携版 + 安装版（dist/PMXChat-<version>-portable.exe、dist/PMXChat-<version>-setup.exe）
//       node tools/pack.mjs --portable → 只打便携版
//       node tools/pack.mjs --nsis     → 只打 NSIS 安装版
//       node tools/pack.mjs --dir      → 免压缩目录 dist/win-unpacked/PMXChat.exe
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const CLI = path.join(ROOT, 'node_modules', 'electron-builder', 'out', 'cli', 'cli.js');
const CACHE_DIR = path.join(process.env.LOCALAPPDATA || path.join(os.homedir(), 'AppData', 'Local'), 'electron-builder', 'Cache');
const WCS_CACHE = path.join(CACHE_DIR, 'winCodeSign');
const SEVEN_ZIP = path.join(ROOT, 'node_modules', '7zip-bin', 'win', 'x64', '7za.exe');
const SIGN_JS = path.join(ROOT, 'node_modules', 'app-builder-lib', 'out', 'codeSign', 'windowsSignToolManager.js');
const WINPACKAGER_JS = path.join(ROOT, 'node_modules', 'app-builder-lib', 'out', 'winPackager.js');

const args = process.argv.slice(2);
const dirOnly = args.includes('--dir');
// 未指定目标时默认「便携版 + NSIS 安装版」都打
const targets = dirOnly
  ? ['dir']
  : args.includes('--nsis')
    ? ['nsis']
    : args.includes('--portable')
      ? ['portable']
      : ['portable', 'nsis'];

const baseEnv = {
  ...process.env,
  // 国内网络默认走 npmmirror 镜像下载 Electron / NSIS 等二进制
  ELECTRON_MIRROR: process.env.ELECTRON_MIRROR || 'https://npmmirror.com/mirrors/electron/',
  ELECTRON_BUILDER_BINARIES_MIRROR: process.env.ELECTRON_BUILDER_BINARIES_MIRROR || 'https://npmmirror.com/mirrors/electron-builder-binaries/',
  CSC_IDENTITY_AUTO_DISCOVERY: 'false',
};

function runBuilder(extraEnv = {}) {
  for (const target of targets) {
    console.log(`[pack] electron-builder --win ${target} --x64`);
    const r = spawnSync(process.execPath, [CLI, '--win', target, '--x64'], { cwd: ROOT, stdio: 'inherit', env: { ...baseEnv, ...extraEnv } });
    if ((r.status ?? 1) !== 0) return r.status ?? 1;
  }
  return 0;
}

/** 在缓存里找一个已解压好、带 rcedit-x64.exe 的 winCodeSign 目录 */
function findExtractedWinCodeSign() {
  if (!fs.existsSync(WCS_CACHE)) return null;
  for (const name of fs.readdirSync(WCS_CACHE)) {
    const dir = path.join(WCS_CACHE, name);
    try {
      if (fs.statSync(dir).isDirectory() && fs.existsSync(path.join(dir, 'rcedit-x64.exe'))) return dir;
    } catch { /* 忽略 */ }
  }
  return null;
}

/** 用 7za 自行解压缓存里的 winCodeSign 压缩包（符号链接条目失败没关系，退出码 2 也继续） */
function extractWinCodeSign() {
  if (!fs.existsSync(WCS_CACHE)) throw new Error(`找不到 winCodeSign 缓存目录：${WCS_CACHE}`);
  const archives = fs.readdirSync(WCS_CACHE).filter((n) => n.toLowerCase().endsWith('.7z')).map((n) => path.join(WCS_CACHE, n));
  if (!archives.length) throw new Error(`缓存目录里没有 winCodeSign 压缩包：${WCS_CACHE}`);
  archives.sort((a, b) => fs.statSync(b).size - fs.statSync(a).size);
  const dest = path.join(WCS_CACHE, 'extracted');
  fs.rmSync(dest, { recursive: true, force: true });
  fs.mkdirSync(dest, { recursive: true });
  console.log(`[pack] 自行解压 ${path.basename(archives[0])} → ${dest}`);
  const r = spawnSync(SEVEN_ZIP, ['x', '-bd', '-y', `-o${dest}`, archives[0]], { encoding: 'utf8' });
  if (!fs.existsSync(path.join(dest, 'rcedit-x64.exe'))) {
    throw new Error(`解压 winCodeSign 失败（退出码 ${r.status}）：${(r.stderr || r.stdout || '').slice(-400)}`);
  }
  return dest;
}

/** 给 getSignVendorPath() 打幂等补丁：优先读取 PMXCHAT_WINCODESIGN_DIR */
function patchSignVendorPath() {
  const src = fs.readFileSync(SIGN_JS, 'utf8');
  if (src.includes('PMXCHAT_WINCODESIGN_DIR')) return;
  const needle = 'function getSignVendorPath() {\n    return (0, binDownload_1.getBin)("winCodeSign");\n}';
  if (!src.includes(needle)) {
    console.warn('[pack] 未找到预期的 getSignVendorPath() 实现，跳过补丁（可能 electron-builder 版本不同）');
    return;
  }
  const replaced = src.replace(needle, 'function getSignVendorPath() {\n    if (process.env.PMXCHAT_WINCODESIGN_DIR) {\n        return Promise.resolve(process.env.PMXCHAT_WINCODESIGN_DIR);\n    }\n    return (0, binDownload_1.getBin)("winCodeSign");\n}');
  fs.writeFileSync(SIGN_JS, replaced);
  console.log('[pack] 已给 app-builder-lib 打补丁：getSignVendorPath() 支持 PMXCHAT_WINCODESIGN_DIR');
}

/**
 * 给 winPackager.js 的 signAndEditResources 打幂等补丁：
 * Windows 上 electron-builder 原本通过 Go 的 app-builder rcedit 子命令改写 exe 的图标/版本信息，
 * 而 Go 侧在内部又会去下载解压 winCodeSign（同样卡在符号链接）。补丁后若设置了 PMXCHAT_RCEDIT_EXE，
 * 就直接用 child_process 调用我们自己解压出来的 rcedit-x64.exe，参数完全一致。
 */
function patchWinPackager() {
  let src = fs.readFileSync(WINPACKAGER_JS, 'utf8');
  if (src.includes('PMXCHAT_RCEDIT_EXE')) return;
  const needle = 'await (0, builder_util_1.executeAppBuilder)(["rcedit", "--args", JSON.stringify(args)], undefined /* child-process */, {}, 3 /* retry three times */);';
  if (!src.includes(needle)) {
    console.warn('[pack] 未找到 winPackager.js 中的 rcedit 调用，跳过补丁（可能 electron-builder 版本不同）');
    return;
  }
  const repl = [
    'if (process.platform === "win32" && process.env.PMXCHAT_RCEDIT_EXE) {',
    '                const cp = require("child_process");',
    '                let lastErr = null;',
    '                for (let attempt = 0; attempt < 3; attempt++) {',
    '                    const r = cp.spawnSync(process.env.PMXCHAT_RCEDIT_EXE, args, { encoding: "utf8" });',
    '                    if (r.status === 0) { lastErr = null; break; }',
    '                    lastErr = new Error("rcedit failed: " + (r.error ? r.error.message : (r.stderr || r.stdout || ("exit " + r.status))));',
    '                }',
    '                if (lastErr) throw lastErr;',
    '            }',
    '            else {',
    '                ' + needle,
    '            }',
  ].join('\n');
  fs.writeFileSync(WINPACKAGER_JS, src.replace(needle, repl));
  console.log('[pack] 已给 app-builder-lib 打补丁：winPackager 的 rcedit 支持 PMXCHAT_RCEDIT_EXE');
}

if (!fs.existsSync(CLI)) {
  console.error('未找到 electron-builder，请先运行 npm install');
  process.exit(1);
}

const extracted = findExtractedWinCodeSign();
if (extracted) {
  // 之前已经解压过：直接指定，避免再次触发有问题的解压
  patchSignVendorPath();
  patchWinPackager();
  process.exit(runBuilder({ PMXCHAT_WINCODESIGN_DIR: extracted, PMXCHAT_RCEDIT_EXE: path.join(extracted, 'rcedit-x64.exe') }));
}

console.log('[pack] 第 1 次尝试：正常调用 electron-builder …');
let code = runBuilder();
if (code === 0) process.exit(0);

console.log('\n[pack] 正常打包失败（很可能是 winCodeSign 符号链接权限问题），尝试自行解压并打补丁后重试 …');
let wcsDir = findExtractedWinCodeSign();
if (!wcsDir) wcsDir = extractWinCodeSign();
patchSignVendorPath();
patchWinPackager();
code = runBuilder({ PMXCHAT_WINCODESIGN_DIR: wcsDir, PMXCHAT_RCEDIT_EXE: path.join(wcsDir, 'rcedit-x64.exe') });
process.exit(code);