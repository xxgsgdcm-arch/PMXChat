// 内置程序化动作：不依赖 VMD 文件，由前端 viewer.js 用标准 MMD 骨骼名（センター / 上半身 / 腕 / ひじ / 頭 …）实时计算姿态，
// 任何模型都能用，动作也更平滑。AI 的 [action:名字] 与对外 HTTP API 都会同时提供这些名字。
export const BUILTIN_MOTIONS = [
  { name: 'wave', label: '挥手' },
  { name: 'nod', label: '点头' },
  { name: 'shake', label: '摇头' },
  { name: 'bow', label: '鞠躬' },
  { name: 'clap', label: '鼓掌' },
  { name: 'jump', label: '蹦一下' },
  { name: 'dance', label: '摇摆舞' },
  { name: 'stretch', label: '伸懒腰' },
  { name: 'shy', label: '害羞' },
];

export const BUILTIN_MOTION_NAMES = BUILTIN_MOTIONS.map((m) => m.name);