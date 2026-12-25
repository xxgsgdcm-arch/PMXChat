// 字对口型（Text Lip-Sync）：把朗读文本切成逐字口型时间轴，由播放进度驱动元音口型。
// 口型编号与 MMD 元音 morph 对应：0=あ(a) 1=い(i) 2=う(u) 3=え(e) 4=お(o)；-1 表示标点/空白（闭嘴停顿）。

/** 标点、空白与符号：遇到即闭嘴停顿 */
const PAUSE_RE = /[\s，。、！？…—～·,.!?;:;:\-~"'“”‘’（）()【】\[\]《》<>「」『』｜|/\\]/;
/** 长停顿标点（句末 / 省略号 / 感叹问号），占更长时间 */
const LONG_PAUSE_RE = /[。！？!?…~～\n]/;

/** 拉丁字母 → 元音口型（近似发音部位） */
const LATIN_VOWEL = { a: 0, e: 3, i: 1, o: 4, u: 2, y: 1, w: 2 };
const LATIN_CONSONANT = {
  b: 3, p: 3, m: 3, f: 3, v: 3,        // 唇音 → え（圆唇前接近闭嘴）
  s: 1, z: 1, c: 1, x: 1,              // 齿音 → い
  d: 4, t: 4, n: 4, l: 4, r: 4,        // 舌尖音 → お
  j: 1, q: 1, h: 4, g: 2, k: 2,        // 其余近似
};
/** 数字按中文读法首元音近似：0 líng→い 1 yī→い 2 èr→え 3 sān→あ 4 sì→い 5 wǔ→う 6 liù→い 7 qī→い 8 bā→あ 9 jiǔ→い */
const DIGIT_VOWEL = [1, 1, 3, 0, 1, 2, 1, 1, 0, 1];

/** 日文假名（平假名 / 片假名）按行归入五段元音 */
const KANA_ROWS = [
  [0, 'あかさたなはまやらわがざだばぱぁゃゎ', 'アカサタナハマヤラワガザダバパァャヮ'],
  [1, 'いきしちにひみりぎじぢびぴぃ', 'イキシチニヒミリギジヂビピィ'],
  [2, 'うくすつぬふむゆるぐずづぶぷぅゅヴんン', 'ウクスツヌフムユルグズヅブプゥュヴ'],
  [3, 'えけせてねへめれげぜでべぺぇ', 'エケセテネヘメレゲゼデベペェ'],
  [4, 'おこそとのほもよろをごぞどぼぽぉょ', 'オコソトノホモヨロヲゴゾドボポォョ'],
];
const KANA_MAP = new Map();
for (const [v, hira, kata] of KANA_ROWS) {
  for (const ch of hira) if (!KANA_MAP.has(ch)) KANA_MAP.set(ch, v);
  for (const ch of kata) if (!KANA_MAP.has(ch)) KANA_MAP.set(ch, v);
}

/**
 * 常见汉字 → 主元音口型（按普通话韵母主元音归类，用于让“字对口型”更贴近真实发音；
 * 多音字取最常见读法；未收录的字回退到「同字恒定哈希」，保证同一字口型一致且分布均匀）。
 */
const HANZI_VOWEL_SRC = [
  [0, '阿啊大他她它那拉哈沙查家加卡巴怕马妈吗爸爬发法打达拿哪杂擦撒咱站看三山蓝男难安按暗班办半帮方房放当党汤张长场唱常上让商伤王望汪双光黄装床窗江讲将想香乡向像相象强枪亮良量两娘凉央样阳杨养刚港康抗藏脏桑胖忙网忘往庄壮创爽盼判盘满漫慢烦反饭翻凡范担单但蛋弹谈探坦炭叹甘干感敢赶敢刊砍汉汗旱韩寒喊含函篮兰懒烂揽览南暖'],
  [3, '的得德特呢乐了个各哥歌可科课和河合何喝热这者车社设色折哲额饿恶测册侧则责泽北被备背黑给谁妹每美没梅飞非费肥内雷累类泪贝杯倍陪配培岁碎最嘴罪追坠对队推退腿贵鬼归规桂会回汇灰挥水睡说'],
  [1, '一以已意义医衣依移易议你泥尼米迷密比笔必毕皮批匹地第弟低底题提体替梯李里理力立利例离礼丽历机几记计级及急集己际技季继纪济基期其起气齐七奇骑西希息习喜细系洗吸戏知只支直指纸至治志制质致智置值执职识食时十实事是市世式试视室示士师诗始使史失湿施石吃持池迟齿尺翅日资子字自紫次此词刺磁思死四司私丝似寺斯姿滋雌慈'],
  [2, '不布步部补捕普谱铺木目母慕墓夫服福府副富父付附复负妇书数树属术输熟叔出初处除楚触住主注助祝猪竹筑逐煮朱珠如入乳组租足族祖阻粗促素速宿诉塑苏俗都读独度肚杜堵毒吐图土徒途路陆录露卢鲁炉努怒奴古故股骨鼓谷顾固姑孤苦哭库裤枯呼湖虎户互护壶胡五午吴无舞物务武雾屋乌污误悟女绿律旅局举句具据剧去取区曲需许续须虚序鱼与语雨玉遇育宇羽欲于余预'],
  [4, '我哦握窝波播博破婆坡摸摩魔末莫墨佛多朵夺躲拖脱托罗落洛左做作坐座错措所锁索过国果锅火或货活获着桌卓捉戳中重钟终种众忠冲充虫东动冬懂洞同通统痛童工公共功红洪宏空孔控龙隆荣容融拥用永勇穷兄雄胸松送宋总宗纵从聪葱农浓弄翁么'],
];
const HANZI_MAP = new Map();
for (const [v, chars] of HANZI_VOWEL_SRC) {
  for (const ch of chars) if (!HANZI_MAP.has(ch)) HANZI_MAP.set(ch, v);
}

/** 单个字符 → 口型编号（0..4），标点/空白返回 -1 */
export function charViseme(ch) {
  if (!ch) return -1;
  const c = String(ch).toLowerCase();
  if (PAUSE_RE.test(c)) return -1;
  if (LATIN_VOWEL[c] !== undefined) return LATIN_VOWEL[c];
  if (LATIN_CONSONANT[c] !== undefined) return LATIN_CONSONANT[c];
  if (c >= '0' && c <= '9') return DIGIT_VOWEL[+c];
  const kana = KANA_MAP.get(c);
  if (kana !== undefined) return kana;
  const han = HANZI_MAP.get(c);
  if (han !== undefined) return han;
  const code = c.codePointAt(0);
  // 未收录字符（生僻汉字、emoji 等）：同一字符恒定映射，不抖动
  let h = Math.imul((code ^ 0x9e3779b9) >>> 0, 0x85ebca6b) >>> 0;
  h ^= h >>> 13;
  h = Math.imul(h, 0xc2b2ae35) >>> 0;
  h ^= h >>> 16;
  return ((h >>> 0) % 5 + 5) % 5;
}

/**
 * 把朗读文本切成逐字口型时间轴。
 * 返回 { slots: [{ ch, viseme, pause, start, end }], total }；时间单位为「一个字」的时长（可视为 1）。
 */
export function buildLipSlots(text) {
  const slots = [];
  let cursor = 0;
  for (const ch of Array.from(String(text || ''))) {
    const viseme = charViseme(ch);
    const pause = viseme < 0;
    const unit = pause ? (LONG_PAUSE_RE.test(ch) ? 1.9 : 1.25) : 1;
    slots.push({ ch, viseme, pause, start: cursor, end: cursor + unit });
    cursor += unit;
  }
  return { slots, total: cursor };
}

/**
 * 在时间轴位置 u（单位：字，0..total）采样当前口型。
 * 返回 { viseme, env, pause, ch, index }：env 为 0..1 的张口包络（逐字张开→收拢，形成自然的逐字咀嚼感）。
 */
export function sampleLipSlots(built, u) {
  const slots = built?.slots || [];
  if (!slots.length) return { viseme: -1, env: 0, pause: true, ch: '', index: -1 };
  const total = built.total || 1;
  const uu = Math.min(Math.max(Number(u) || 0, 0), total - 1e-6);
  let idx = slots.length - 1;
  for (let i = 0; i < slots.length; i++) {
    if (uu < slots[i].end) { idx = i; break; }
  }
  const s = slots[idx];
  if (s.pause) return { viseme: -1, env: 0, pause: true, ch: s.ch, index: idx };
  const p = (uu - s.start) / Math.max(1e-6, s.end - s.start);
  // 快速张口（前 18%），保持，后半段收口并在字末闭合，让相邻字之间有清晰的口型切换
  let e = Math.min(1, p / 0.18, (1 - p) / 0.3);
  e = Math.max(0, e);
  e = e * e * (3 - 2 * e);
  return { viseme: s.viseme, env: e, pause: false, ch: s.ch, index: idx };
}

export const VISEME_COUNT = 5;