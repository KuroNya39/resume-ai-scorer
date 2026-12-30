// scripts/resume-parse.mjs — 从简历文本里解析教育经历与工作经历
// 纯函数：只吃文本、只吐结构化数据，不碰文件系统。
// 导入时解析出的 resumeText 与导出兜底共用这一份。
import { DEGREE_EXTRACT_KEYS, normalizeDegreeWord, degreeRank } from './degree.mjs';

// 有些 PDF 字体会把汉字映射成「康熙部首 / CJK 部首补充 / 兼容表意字」码位（如 ⼤ U+2F24 而不是 大 U+5927），
// 肉眼看不出区别，但校名、学历、时间关键词全部匹配不上。康熙部首和兼容表意字用 NFKC 就能还原；
// CJK 部首补充（U+2E80–2EFF）NFKC 不管，手动映射常见的简化部首。
const CJK_RADICAL_SUPP_MAP = {
  '⻋': '车', '⻓': '长', '⻔': '门', '⻗': '雨', '⻘': '青', '⻚': '页', '⻛': '风', '⻜': '飞',
  '⻝': '食', '⻢': '马', '⻣': '骨', '⻤': '鬼', '⻥': '鱼', '⻦': '鸟', '⻧': '卤', '⻨': '麦',
  '⻩': '黄', '⻬': '齐', '⻭': '齿', '⻮': '齿', '⻰': '龙', '⻱': '龟', '⻲': '龟', '⻳': '龟',
  '⻅': '见', '⻆': '角', '⻉': '贝', '⻊': '足', '⺗': '心', '⺘': '手', '⺟': '母', '⺠': '民',
  '⺡': '水', '⺮': '竹', '⻁': '虎', '⻄': '西', '⻃': '西',
};
export function normalizeCjkCompat(text) {
  return String(text || '').replace(/[\u2E80-\u2FDF\uF900-\uFAFF\u2F800-\u2FA1F]/g, (ch) => CJK_RADICAL_SUPP_MAP[ch] || ch.normalize('NFKC'));
}

// 简历正文的通用清洗：字符兼容归一 + 去水印 + 合并被排版拆开的空格。
// PDF 导出的简历常见两类噪音：
//   1. 水印哈希串（如「ea7cf93e5f56f00703V739...WOKjmvXRNBVi1g~~」），单独成行或粘在正文里；
//   2. 汉字之间被插入空格（「电 子 科技 大 学」「教 育 经 历」「王 玉 茹」），
//      以及日期/数字被拆开（「20 0 4 . 09」「202 5.0 7」「1 0%」）。
// 不处理的话校名、小节标题、时间全部匹配不上，姓名也会取成整串。
// 同一份简历文本在解析教育 / 工作 / 导出时会被反复清洗，记住上一次的输入输出直接复用
let _lastNoiseIn = null;
let _lastNoiseOut = '';

export function stripResumeNoise(text) {
  const input = String(text || '');
  if (input === _lastNoiseIn) return _lastNoiseOut;
  let t = normalizeCjkCompat(input);
  t = t.replace(/[\uE000-\uF8FF]/g, ' '); // Word 符号字体的私有区项目符号
  t = t.replace(/[0-9a-f]{12,}[A-Za-z0-9_\-]{8,}~{1,2}/gi, ' ');
  // 只合并「被排版拆开」的汉字空格：整行大量汉字之间都夹着空格（OCR/PDF 逐字断行）才合并，
  // 保留正常的词间分隔（「机器人外骨骼业务线 业务负责人」「产品部 产品经理」）。
  t = t.split('\n').map((line) => {
    const han = (line.match(/[\u4e00-\u9fa5]/g) || []).length;
    const spaced = (line.match(/[\u4e00-\u9fa5][ \t]+(?=[\u4e00-\u9fa5])/g) || []).length;
    if (han >= 2 && spaced >= 2 && spaced / han >= 0.35) {
      return line.replace(/([\u4e00-\u9fa5])[ \t]+(?=[\u4e00-\u9fa5])/g, '$1');
    }
    return line;
  }).join('\n');
  let prev;
  do {
    prev = t;
    t = t.replace(/(\d)[ \t]+(?=[\d.%])/g, '$1').replace(/(\d)[ \t]*\.[ \t]*(?=\d)/g, '$1.');
  } while (t !== prev);
  _lastNoiseIn = input;
  _lastNoiseOut = t;
  return t;
}

// 只有符号 / 空白的噪音行
const NOISE_LINE_RE = /^[~～\-–—•·*\s]+$/;

// ===== 分行简历文本的教育经历解析（PDF / Word 提取的文本） =====
// 这类文本是按行排的，一段教育经历就是连续的「学校 / 专业 / 学历 / 时间」四行。
// 校名整行判定比下面的 SCHOOL_RE 多认「分校 / 校区 / 研究生院 / 中学」：
// 「东北大学秦皇岛分校」「哈尔滨工业大学深圳研究生院」「天峨县高级中学」都是整行一个校名，
// 少这几个后缀就会被当普通行跳过，或把校名截成「东北大学」。
const EDU_SCHOOL_LINE_RE = /^[一-龥]{2,}(?:大学|学院|研究所|学校|分校|校区|研究生院|中学)(?:[（(][^）)]*[）)])?$/;
// 时间区间（可带月份，分隔符支持 -- / – — ~ ～ / 至 / 至今）
const EDU_RANGE_SRC = '((?:19|20)\\d{2})(?:\\s*[.\\-/年]\\s*(\\d{1,2})\\s*月?)?\\s*(?:[-–—~～]{1,2}|至)\\s*((?:19|20)\\d{2}(?:\\s*[.\\-/年]\\s*(\\d{1,2})\\s*月?)?|至今|现在|今)';
export const EDU_RANGE_RE = new RegExp(EDU_RANGE_SRC);
// 时间整行：简历里的写法几乎都是「2016 - 2019」或「2016.09 - 2019.07」（分隔符 OCR 常认成 – — ~ ～）
const EDU_TIME_LINE_RE = new RegExp(`^${EDU_RANGE_SRC}$`);
// 行内学校名（可带校区括号，如「香港科技大学（广州）」；也支持「A大学&B大学」双校联合培养）
const EDU_SCHOOL_INLINE_SRC = '[\\u4e00-\\u9fa5]{2,}(?:大学|学院|研究所|学校|分校|校区|研究生院|中学)(?:[（(][\\u4e00-\\u9fa5]{2,4}[）)])?(?:[&＆][\\u4e00-\\u9fa5]{2,}(?:大学|学院|学校))?';
// 括号里的注释（排名 / 双一流 / 办学类型 / 预计毕业 / 绩点等）：解析专业、校名时剥掉
const EDU_PAREN_NOTE_RE = /[（(][^（）()]{0,30}?(?:QS|qs|排名|双一流|985|211|预计|预期|全日制|非全日制|统招|在职|定向|委培|University|College|双学士|双学位|硕士|博士|本科|学士|研究生|专科|大专|绩点|GPA|奖学金|在读)[^（）()]{0,30}?[）)]/g;

// 教育时间统一写法：有月份写「2019.09 - 2022.04」，只有年份写「2019 - 2022」，至今写「2025 - 至今」
export function formatEduTime(y1, m1, y2, m2) {
  const start = m1 ? `${y1}.${String(m1).padStart(2, '0')}` : y1;
  if (/^(?:至今|现在|今)$/.test(String(y2))) return `${start} - 至今`;
  // y2 可能带月份（正则外层分组），只取年份
  const ey = (String(y2).match(/(?:19|20)\d{2}/) || [String(y2)])[0];
  const end = m2 ? `${ey}.${String(m2).padStart(2, '0')}` : ey;
  return `${start} - ${end}`;
}
// 标签整行（院校等级 / 在校经历标题）：出现在专业位置说明这段没有专业
const EDU_LABEL_LINE_RE = /院校$|QS|排名|在校经历|奖学金|荣誉|资格证书|技能|主修/;
// 教育段落后的截断标题：强标题出现在哪都截，弱标题只在行首才算
const EDU_END_HEADERS_ANY = [
  '工作经历', '工作经验', '工作履历', '主要经历', '工作与实习经历', '实习经历', '实习经验',
  '项目经历', '项目经验', '校园经历', '在校经历', '学校经历', '实践经历', '科研经历',
  '竞赛经历', '学生工作', '社团经历', '自我评价', '个人评价', '个人总结', '专业技能', '技能特长',
];
const EDU_END_HEADERS_LINE = [
  '个人优势', '核心优势', '个人简介', '专业能力', '技术能力', '资格证书', '证书',
  '获奖经历', '获奖情况', '荣誉奖项', '个人荣誉', '所获荣誉', '语言能力', '兴趣爱好', '研究方向',
];
const EDU_END_HEADERS_LINE_RE = new RegExp(`(?:^|\\n)[ \\t]*(?:${EDU_END_HEADERS_LINE.join('|')})`, 'g');

/**
 * 该行命中的学历词（不是学历行则返回 ''）：含学历词、够短，且本身不是校名
 * （「哈尔滨工业大学深圳研究生院」含「研究生」但不是学历行）。
 * 直接返回命中的词，调用方拿去当 degree，不用再扫一遍词表
 */
function eduDegreeWordIn(line) {
  if (!line || line.length > 16 || EDU_SCHOOL_LINE_RE.test(line)) return '';
  return DEGREE_EXTRACT_KEYS.find(d => line.includes(d)) || '';
}

// 下一行行首的学历词（「本科|2027 届|CET-4 已通过…」这种长行也能认）
function eduDegreeWordAtStart(line) {
  const dw = eduDegreeWordIn(line);
  if (dw) return dw;
  const m = String(line || '').match(/^(?:全日制|非全日制|统招|在职)?\s*([\u4e00-\u9fa5]{2,4})(?=[\s|｜·,，/]|$)/);
  if (!m) return '';
  const hit = DEGREE_EXTRACT_KEYS.find(d => m[1].includes(d));
  return hit || '';
}

// 行内找时间区间 / 「2025 级在读」
function findEduTime(line) {
  const m = line.match(EDU_RANGE_RE);
  if (m) return { time: formatEduTime(m[1], m[2], m[3], m[4]), index: m.index, length: m[0].length };
  const g = line.match(/((?:19|20)\d{2})\s*级?\s*在读/);
  if (g) return { time: `${g[1]} - 至今`, index: g.index, length: g[0].length };
  return null;
}

const EDU_SCHOOL_INLINE_RE = new RegExp(EDU_SCHOOL_INLINE_SRC, 'g');

// 行内第一个学校名（含位置），没有返回 null
function findSchool(line) {
  EDU_SCHOOL_INLINE_RE.lastIndex = 0;
  const m = EDU_SCHOOL_INLINE_RE.exec(line);
  if (!m) return null;
  let name = m[0];
  // 「中山大学微电子工程与技术学院」：大学后面跟的是二级学院（≥5 字），校名截到「大学」；
  // 「北京科技大学天津学院」这类独立学院后缀很短（天津），保留整名
  const uni = name.match(/^([\u4e00-\u9fa5]{2,}大学)([\u4e00-\u9fa5]{5,}学院)$/);
  if (uni) name = uni[1];
  return { school: name, index: m.index, length: name.length };
}

function cleanEduSchool(name) {
  return String(name || '').replace(EDU_PAREN_NOTE_RE, ' ').replace(/\s+/g, ' ').trim();
}

// 专业清洗：剥括号注释（QS/211/双一流/预计/全日制…）、剥评价性尾巴（绩点/排名/主修…）、
// 去学历词与「·工学」这类门类后缀、去多余分隔符
function cleanEduMajor(raw) {
  let m = String(raw || '');
  m = m.replace(EDU_PAREN_NOTE_RE, ' ');
  // 残留的不成对括号（「电子信息（」「（全日制」）
  m = m.replace(/[（(][^（）()]*$/, ' ');
  m = m.replace(/^[^（）()]*[）)]/, ' ');
  // 奖学金等前缀（「全额奖学金智能制造」）
  m = m.replace(/^(?:获|获得)?(?:国家|校级|一等|二等|三等|全额)?奖学金/, ' ');
  // 评价性字段起截断
  m = m.replace(/(?:专业排名|排名|绩点|GPA|均分|主修课程|主修|核心课程|荣誉|奖项|奖学金|研究方向|培养方向|毕业去向)[:：]?.*$/i, ' ');
  m = m.replace(/[|｜]/g, '、');
  // 学历相关词（含「研究生(全日制硕士)」里的研究生 / 全日制）
  m = m.replace(/(?:全日制|非全日制|统招|在职|定向|委培|研究型|专业型|学术型|硕士研究生|研究生|硕士|博士|本科|学士|大专|专科|高职|中专|双学位|双学士|在读|毕业)/g, ' ');
  // 「信息与通信工程·工学」这类学位门类后缀
  m = m.replace(/[·・\s]*(?:工学|理学|管理学|经济学|文学|法学|医学|教育学|艺术学|农学|哲学|历史学|军事学|交叉学科)(?=[、\s·・]|$)/g, ' ');
  // 整段被括号包住（「（自动化工程学院）」）时先拆括号（允许后面跟分隔符）
  const wrapped = m.trim().match(/^[（(]([^（）()]+)[）)][\s、,，.。·・/\\\-–—:：|｜]*$/);
  if (wrapped) m = wrapped[1].trim();
  // 院系后缀（「微电子工程与技术学院」→「微电子工程与技术」）
  m = m.replace(/学院$/, '');
  m = m.replace(/[（(]\s*[）)]/g, ' ');
  m = m.replace(/^[\s、,，.。·・/\\\-–—:：|｜]+|[\s、,，.。·・/\\\-–—:：|｜]+$/g, '');
  m = m.replace(/、+/g, '、').replace(/\s+/g, ' ').trim();
  if (!m || m.length > 40 || /^[、,，.。·・/\\\-–—:：()（）]+$/.test(m)) return '';
  if (/^(?:专业)?未注明$/.test(m)) return '';
  if (!/[\u4e00-\u9fa5A-Za-z]/.test(m)) return '';
  return m;
}

// 从「学校之后的文本」里取专业：学历词前的部分是专业；学历词在开头（「本科/自动化」）时取后面
function extractEduMajor(rest, degreeWord) {
  if (degreeWord) {
    const idx = rest.indexOf(degreeWord);
    if (idx >= 0) {
      const before = cleanEduMajor(rest.slice(0, idx));
      if (before && /[\u4e00-\u9fa5A-Za-z]/.test(before)) return before;
      return cleanEduMajor(rest.slice(idx + degreeWord.length));
    }
  }
  return cleanEduMajor(rest);
}

/**
 * 按行解析教育经历。支持三种排版：
 *   A 时间与学校同一行（时间在前或在后，可带专业/学历/括号注释）；
 *   B 学校 / 专业 / 学历 / 时间 四行各占一行；
 *   C 学校单独一行，时间、学历/专业在紧跟着的几行里。
 * 返回空数组表示这段文本不是分行结构，交给调用方的正则路径。
 */
function parseEducationByLines(section) {
  const rawLines = section.split('\n').map(l => l.trim());
  // 行首小节标题（「教育经历浙江大学」「教育背景广西大学」）先剥掉；条目序号（「一、」「1.」）也去掉
  const lines = rawLines.map(l => l
    .replace(/^(?:教育经历|教育背景|学历背景|教育情况|教朋经历|教肓经历)[：:\s]*/, '')
    .replace(/^(?:[一二三四五六七八九十]+、|\d{1,2}[.、)）](?!\d)\s*)/, '')
    .trim());
  const out = [];

  // 格式 A：学校与时间（或学历）同一行
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    if (!line) continue;
    // 荣誉 / 课程 / 评价说明行不可能是教育条目头
    if (/^(?:荣誉|主修|课程|研究方向|科研|获奖|奖学金|GPA|绩点|专业排名|[•·\-–—])/i.test(line)) continue;
    const schoolHit = findSchool(line);
    if (!schoolHit) continue;
    const timeHit = findEduTime(line);
    // 学校前面只能有时间、小节标题、括号注释、分隔符；有其它汉字说明是正文里提到的校名
    let prefix = line.slice(0, schoolHit.index);
    if (timeHit && timeHit.index < schoolHit.index) {
      prefix = prefix.slice(0, timeHit.index) + ' ' + prefix.slice(timeHit.index + timeHit.length);
    }
    prefix = prefix.replace(EDU_PAREN_NOTE_RE, ' ').replace(/[\s|｜·/、,，:：\-–—]+/g, '');
    if (/[\u4e00-\u9fa5A-Za-z]/.test(prefix)) continue;

    let rest = line.slice(schoolHit.index + schoolHit.length);
    if (timeHit && timeHit.index >= schoolHit.index + schoolHit.length) {
      const rel = timeHit.index - (schoolHit.index + schoolHit.length);
      rest = rest.slice(0, rel) + ' ' + rest.slice(rel + timeHit.length);
    }
    let degreeWord = DEGREE_EXTRACT_KEYS.find(d => rest.includes(d)) || '';
    let major = extractEduMajor(rest, degreeWord);
    // 时间与学校同行、学历/专业在紧跟着的一两行里（「2020.09-2024.06 XX大学」+「本科 软件工程」）
    if (!degreeWord) {
      for (let k = 1; k <= 2 && i + k < lines.length; k++) {
        const nl = lines[i + k];
        if (!nl) continue;
        const dw = eduDegreeWordAtStart(nl);
        if (!dw) continue;
        degreeWord = dw;
        if (!major) {
          const idx = nl.indexOf(dw);
          major = cleanEduMajor(nl.slice(0, idx)) || cleanEduMajor(nl.slice(idx + dw.length));
        }
        break;
      }
    }
    // 只有时间+学校、通篇没学历词时也收（学历/专业可能写在基本信息栏的「专业：」「学历：」里）
    if (!timeHit && (!degreeWord || !major)) continue;
    // 荣誉 / 获奖类句子（「西安交通大学优秀毕业研究生」）不是教育条目
    if (!timeHit && /(?:优秀|奖学金|三好|标兵|先进|荣誉|获奖|竞赛|大赛)/.test(line)) continue;

    out.push({
      time: timeHit ? timeHit.time : '',
      school: cleanEduSchool(schoolHit.school),
      major,
      degree: degreeWord ? normalizeDegreeWord(degreeWord) : '',
    });
  }

  // 格式 B：以「学历行 + 紧随其后的时间行」为锚点，往上取专业与学校
  for (let i = 1; i < lines.length; i++) {
    const degreeWord = eduDegreeWordIn(lines[i]);
    if (!degreeWord) continue;
    const tm = (lines[i + 1] || '').match(EDU_TIME_LINE_RE);
    if (!tm) continue;
    const prev = lines[i - 1] || '';
    let school, major;
    if (EDU_SCHOOL_LINE_RE.test(prev)) { school = prev; major = ''; }
    else { school = lines[i - 2] || ''; major = prev; }
    if (!EDU_SCHOOL_LINE_RE.test(school)) continue;
    if (EDU_TIME_LINE_RE.test(major) || EDU_LABEL_LINE_RE.test(major)) major = '';
    // 学历行常带后缀（「硕士 · 非全日制」），取词表里那个词
    out.push({
      time: formatEduTime(tm[1], tm[2], tm[3], tm[4]),
      school: cleanEduSchool(school),
      major: cleanEduMajor(major),
      degree: normalizeDegreeWord(degreeWord),
    });
  }

  // 格式 C：学校单独一行（可带括号注释），时间/学历/专业在紧跟着的几行里
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    if (!line) continue;
    const schoolHit = findSchool(line);
    if (!schoolHit) continue;
    const leftover = (line.slice(0, schoolHit.index) + line.slice(schoolHit.index + schoolHit.length))
      .replace(EDU_PAREN_NOTE_RE, ' ').replace(/[\s|｜·/、,，:：\-–—]+/g, '');
    if (/[\u4e00-\u9fa5A-Za-z0-9]/.test(leftover)) continue;
    const nextLines = [];
    for (let j = i + 1; j < lines.length && nextLines.length < 4; j++) {
      const l = lines[j];
      if (!l) continue;
      if (findSchool(l)) break;
      nextLines.push(l);
    }
    const timeIdx = nextLines.findIndex(l => EDU_TIME_LINE_RE.test(l));
    const degIdx = nextLines.findIndex((l, k) => k !== timeIdx && eduDegreeWordIn(l));
    if (timeIdx < 0 || degIdx < 0) continue;
    const tm = nextLines[timeIdx].match(EDU_TIME_LINE_RE);
    const degLine = nextLines[degIdx];
    const degreeWord = eduDegreeWordIn(degLine);
    const boundary = Math.max(timeIdx, degIdx);
    const majorLine = nextLines.slice(0, boundary).find(l => l && !EDU_TIME_LINE_RE.test(l) && !eduDegreeWordIn(l));
    let major = majorLine ? cleanEduMajor(majorLine) : '';
    if (!major) {
      const idx = degLine.indexOf(degreeWord);
      major = cleanEduMajor(degLine.slice(idx + degreeWord.length)) || cleanEduMajor(degLine.slice(0, idx));
    }
    out.push({
      time: formatEduTime(tm[1], tm[2], tm[3], tm[4]),
      school: cleanEduSchool(schoolHit.school),
      major,
      degree: normalizeDegreeWord(degreeWord),
    });
  }
  return out;
}

// ===== 英文简历解析 =====
// 英文简历的小节标题、日期写法（"September 2026 – Present" / "2026.01 – Present"）和
// 学历写法（M.Sc. / B.A. / Bachelor of Science…）都和中文简历不一样，单独走一套解析。
// 学历统一映射成中文（硕士 / 本科 / 博士…），导出和算分那边照常认。

const EN_MONTHS = { jan: 1, feb: 2, mar: 3, apr: 4, may: 5, jun: 6, jul: 7, aug: 8, sep: 9, oct: 10, nov: 11, dec: 12 };
const EN_MONTH_SRC = '(?:Jan(?:uary)?|Feb(?:ruary)?|Mar(?:ch)?|Apr(?:il)?|May|Jun(?:e)?|Jul(?:y)?|Aug(?:ust)?|Sep(?:t(?:ember)?)?|Oct(?:ober)?|Nov(?:ember)?|Dec(?:ember)?)';
const EN_DATE_TOKEN_SRC = `(?:${EN_MONTH_SRC}\\.?\\s*,?\\s*(?:19|20)\\d{2}|(?:19|20)\\d{2}\\s*[.\\-/]\\s*\\d{1,2}|\\d{1,2}\\s*/\\s*(?:19|20)\\d{2}|(?:19|20)\\d{2})`;
const EN_DATE_RANGE_RE = new RegExp(
  `(${EN_DATE_TOKEN_SRC})\\s*(?:[-–—~～]+|to|至)\\s*(${EN_DATE_TOKEN_SRC}|Present|Current|Now|至今)`, 'i'
);
const EN_DEGREE_SRC = 'Ph\\.?\\s?D\\.?|Doctor(?:ate)?|Master(?:\'s|’s|s)?|M\\.?\\s?Sc\\.?|M\\.?\\s?Eng\\.?|M\\.?\\s?Phil\\.?|MBA|M\\.?\\s?A\\.?|M\\.?\\s?S\\.?|Bachelor(?:\'s|’s)?|B\\.?\\s?Sc\\.?|B\\.?\\s?Eng\\.?|B\\.?\\s?Tech\\.?|B\\.?\\s?A\\.?|B\\.?\\s?S\\.?|Associate(?:\'s|’s)?';
const EN_DEGREE_RE = new RegExp(`\\b(?:${EN_DEGREE_SRC})(?![A-Za-z])`, 'i');
const EN_BULLET_RE = /^[•·*▪\-–—]/;
export const EN_SCHOOL_WORD_RE = /\b(?:Universit[\p{L}]*|College|Institute|Academy|Polytechnic|Hochschule|École|Ecole|Scuola|Instituto|Politecnico|School)(?![\p{L}])/iu;
const EN_MONTH_YEAR_RE = new RegExp(`^(${EN_MONTH_SRC})\\.?,?\\s*((?:19|20)\\d{2})$`, 'i');

function normalizeEnDateToken(tok) {
  const s = String(tok || '').trim();
  if (/^(?:present|current|now|至今)$/i.test(s)) return '至今';
  const mon = s.match(EN_MONTH_YEAR_RE);
  if (mon) {
    const key = mon[1].slice(0, 3).toLowerCase();
    const m = EN_MONTHS[key] || 0;
    return `${mon[2]}.${String(m).padStart(2, '0')}`;
  }
  const ym = s.match(/^((?:19|20)\d{2})\s*[.\-/]\s*(\d{1,2})$/);
  if (ym) return `${ym[1]}.${String(Number(ym[2])).padStart(2, '0')}`;
  const my = s.match(/^(\d{1,2})\s*\/\s*((?:19|20)\d{2})$/);
  if (my) return `${my[2]}.${String(Number(my[1])).padStart(2, '0')}`;
  const y = s.match(/((?:19|20)\d{2})/);
  return y ? y[1] : s;
}

function enDegreeToCn(word) {
  const w = String(word || '').trim().toLowerCase();
  if (/^(?:ph\.?\s?d\.?|doctor(?:ate)?)$/.test(w)) return '博士';
  if (/^(?:master(?:'s|’s|s)?|mba|m\.?\s?sc\.?|m\.?\s?eng\.?|m\.?\s?phil\.?|m\.?\s?a\.?|m\.?\s?s\.?)$/.test(w)) return '硕士';
  if (/^(?:bachelor(?:'s|’s)?|b\.?\s?sc\.?|b\.?\s?eng\.?|b\.?\s?tech\.?|b\.?\s?a\.?|b\.?\s?s\.?)$/.test(w)) return '本科';
  if (/^associate(?:'s|’s)?$/.test(w)) return '大专';
  return '';
}

const EN_TITLE_SMALL_WORDS = new Set(['of', 'the', 'and', 'for', 'in', 'at', 'de', 'del', 'della', 'di', 'da', 'la', 'le', 'des', 'du', 'et', '&']);
// 全大写名称（ENPAL / UNIVERSITÀ CATTOLICA…）转成首字母大写，读起来正常些；短缩写（MIT / NIO）不动
function titleCaseIfAllCaps(s) {
  const t = String(s || '').trim();
  if (t.length < 5 || t !== t.toUpperCase() || !/[A-Z]/.test(t)) return t;
  return t.split(/\s+/).map((w, i) => {
    const low = w.toLowerCase();
    if (i > 0 && EN_TITLE_SMALL_WORDS.has(low)) return low;
    if (w === '&') return '&';
    return w.charAt(0).toUpperCase() + w.slice(1).toLowerCase();
  }).join(' ');
}

// 从一行里抠出学校名：找学校关键词，向两侧吃掉首字母大写的词（和 of/the 等连接词）
function extractEnSchoolFromLine(line) {
  const s = String(line || '');
  const m = EN_SCHOOL_WORD_RE.exec(s);
  if (!m) return '';
  const left = s.slice(0, m.index);
  const right = s.slice(m.index + m[0].length);
  // 左边：从关键词往前取连续的词，直到遇到逗号/竖线/括号/数字/职位词
  const leftWords = left.trim().split(/\s+/).filter(Boolean);
  const pickedLeft = [];
  for (let i = leftWords.length - 1; i >= 0; i--) {
    const w = leftWords[i];
    const clean = w.replace(/^[(\[]+|[)\]]+$/, '');
    const isCap = /^[A-ZÀ-Ý][A-Za-zÀ-ÿ.'’&-]*$/.test(clean) || EN_TITLE_SMALL_WORDS.has(clean.toLowerCase());
    if (!isCap || EN_DEGREE_RE.test(clean)) break;
    if (/[|｜,;:()\[\]]/.test(w) && pickedLeft.length > 0) break;
    // 左边单词之间的分隔必须是空格（遇到标点就停）
    const before = left.slice(0, left.length - pickedLeft.join(' ').length);
    if (/[|｜,;:()\[\]]\s*$/.test(before) && pickedLeft.length > 0) break;
    pickedLeft.unshift(clean);
    if (/[|｜,;:()\[\]]/.test(w)) break;
  }
  // 右边：从关键词往后取词，遇到逗号/竖线/括号/破折号/年份/学历词就停
  const rightWords = right.trim().split(/\s+/).filter(Boolean);
  const pickedRight = [];
  for (const w of rightWords) {
    if (/^[|｜,，;:()\[\]—–-]/.test(w)) break;
    // 逗号后没空格时（"Nationalities,Electronic"）只取逗号前的词就停
    const punctIdx = w.search(/[,，|｜;:()\[\]]/);
    const clean = (punctIdx >= 0 ? w.slice(0, punctIdx) : w).replace(/[|｜,;:()\[\]—–-]+$/, '');
    if (!clean || /\d/.test(clean) || EN_DEGREE_RE.test(clean)) break;
    const isCap = /^[A-ZÀ-Ý][A-Za-zÀ-ÿ.'’&-]*$/.test(clean) || EN_TITLE_SMALL_WORDS.has(clean.toLowerCase());
    if (!isCap) break;
    pickedRight.push(clean);
    if (punctIdx >= 0 || /[—–-]$/.test(w)) break;
  }
  const school = [...pickedLeft, m[0], ...pickedRight].join(' ').replace(/\s+/g, ' ').trim();
  return cleanEnSchoolName(school);
}

function cleanEnSchoolName(raw) {
  let s = String(raw || '').trim();
  s = s.replace(EN_DATE_RANGE_RE, ' ').trim();
  // 尾部地点括注（"(Milan, Italy)"）和尾随城市/国家
  s = s.replace(/\s*\([^)]*,[^)]*\)\s*$/, '').trim();
  s = s.replace(/[,，|｜·•\-\s]+$/, '').trim();
  return titleCaseIfAllCaps(s);
}

// 从学历所在文本里抠专业：去掉学历词和 of/in 之类连接词
function extractEnMajorFromPhrase(phrase) {
  let s = String(phrase || '').trim();
  const dm = s.match(EN_DEGREE_RE);
  if (dm) s = s.slice(dm.index + dm[0].length);
  s = s.replace(/^[\s,，|｜·•\-–—:：]+/, '').trim();
  s = s.replace(/^(?:of|in)\s+/i, '');
  // "Science in Computer Science" → 取 in 后面；"Business Administration" 保留
  const inM = s.match(/^(.+?)\s+in\s+(.+)$/i);
  if (inM) s = inM[2];
  s = s.replace(/^[\s,，|｜·•\-–—:：]+|[\s,，|｜·•\-–—:：]+$/g, '').trim();
  if (!s || s.length > 60) return '';
  return s;
}

function splitEnSegs(line) {
  return String(line || '').split(/[,，]/).map(x => x.trim()).filter(Boolean);
}

// 学历单独成段或单独一行时（"…, Electronic Information Engineering, Bachelor"），
// 从同一行 / 相邻行的逗号分段里找专业
function extractEnMajorFromOtherSegs(segs, school) {
  for (const seg of segs) {
    if (school && seg.includes(school)) continue;
    if (EN_DEGREE_RE.test(seg) || EN_DATE_RANGE_RE.test(seg) || /\b(?:19|20)\d{2}\b/.test(seg)) continue;
    if (/^(?:gpa|courses?|relevant|core|activities|the main)\b/i.test(seg) || EN_EDU_END_RE.test(seg)) continue;
    const m = extractEnMajorFromPhrase(seg);
    if (m) return m;
  }
  return '';
}

// 在英文教育段里找时间：优先区间（2016.09-2018.01 / Sep 2016 - Jun 2018），再退到单独的毕业年份
function findEnEduTime(line) {
  const rm = line.match(EN_DATE_RANGE_RE);
  if (rm) return `${normalizeEnDateToken(rm[1])} - ${normalizeEnDateToken(rm[2])}`;
  const ym = line.match(/(?:^|[\s,，(（|｜])((?:19|20)\d{2})(?=$|[\s,，)）|｜])/);
  return ym ? ym[1] : '';
}

const EN_EDU_HEADER_RE = /^(?:education(?:al\s+background|\s+history)?|academic\s+background|academic\s+qualifications?|education\s+and\s+training|qualifications?)\s*[:：]?$/i;
const EN_WORK_HEADER_RE = /^(?:professional\s+experience|work\s+experience(?:s)?|employment(?:\s+history)?|work\s+history|career\s+history|experience|internships?(?:\s+experience)?|professional\s+background)\s*[:：]?$/i;
const EN_SECTION_COMMON_END_SRC = 'projects?(?:\\s+experience)?|personal\\s+projects?|skills?|core\\s+skills|technical\\s+skills|key\\s+skills|additional\\s+information|certifications?|licenses?|languages?|interests|hobbies|volunteer(?:ing)?(?:\\s+experience)?|awards?|honors?|publications?|references?|personal\\s+information|contact|professional\\s+summary|summary|profile';
const EN_EDU_END_RE = new RegExp(`^(?:work\\s+experience(?:s)?|professional\\s+experience|employment(?:\\s+history)?|experience|${EN_SECTION_COMMON_END_SRC})\\b`, 'i');
const EN_WORK_END_RE = new RegExp(`^(?:education(?:al\\s+background|\\s+history)?|academic\\s+background|${EN_SECTION_COMMON_END_SRC}|项目经历|教育经历|专业技能|自我评价|资格证书|语言能力)\\b`, 'i');

// 按小节标题切出英文段落正文（不含标题行、空行与噪音行）；找不到标题返回 null
function findEnSectionLines(allLines, headerRe, endRe) {
  const start = allLines.findIndex(l => headerRe.test(l));
  if (start < 0) return null;
  let end = allLines.length;
  for (let i = start + 1; i < allLines.length; i++) {
    if (endRe.test(allLines[i])) { end = i; break; }
  }
  return allLines.slice(start + 1, end).filter(l => l && !NOISE_LINE_RE.test(l));
}

function parseEnglishEducationFromText(cleaned) {
  const allLines = cleaned.replace(/\r/g, '').split('\n').map(l => l.trim());
  const lines = findEnSectionLines(allLines, EN_EDU_HEADER_RE, EN_EDU_END_RE);
  if (!lines) return [];
  const out = [];
  const usedLines = new Set();

  // ① 单行式：M.Sc. Applied Artificial Intelligence, Ural Federal University, 2027
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    const dm = line.match(EN_DEGREE_RE);
    if (!dm) continue;
    const time = findEnEduTime(line);
    if (!time) continue;
    const hasSchool = EN_SCHOOL_WORD_RE.test(line);
    // 没学校关键词时要求行内有逗号分段（"B.Sc. Computer Science, MIT, 2020"）
    if (!hasSchool && !line.includes(',')) continue;
    const segs = splitEnSegs(line);
    const school = extractEnSchoolFromLine(line) || (() => {
      const seg = segs.find(x => !EN_DEGREE_RE.test(x) && !/^(?:19|20)\d{2}/.test(x) && !EN_DATE_RANGE_RE.test(x));
      return seg ? titleCaseIfAllCaps(seg) : '';
    })();
    if (!school) continue;
    // 专业取学历所在的那一段（到逗号/学校/时间为止）
    const degSeg = segs.find(x => EN_DEGREE_RE.test(x)) || line;
    // 同一段里还有学校/时间的话去掉
    let phrase = degSeg.replace(school, ' ');
    const t2 = phrase.match(EN_DATE_RANGE_RE);
    if (t2) phrase = phrase.slice(0, t2.index) + ' ' + phrase.slice(t2.index + t2[0].length);
    phrase = phrase.replace(/\b(?:19|20)\d{2}\b/g, ' ');
    let major = extractEnMajorFromPhrase(phrase);
    if (!major) major = extractEnMajorFromOtherSegs(segs, school);
    const degWord = enDegreeToCn(dm[0]);
    out.push({ time, school, major, degree: degWord });
    usedLines.add(i);
  }

  // ② 多行式：学校单独一行，时间 / 学历专业在紧跟着的几行里
  for (let i = 0; i < lines.length; i++) {
    if (usedLines.has(i)) continue;
    const line = lines[i];
    if (!EN_SCHOOL_WORD_RE.test(line)) continue;
    const lineTime = findEnEduTime(line);
    if (EN_DEGREE_RE.test(line) && lineTime) continue; // 单行式已处理
    const school = extractEnSchoolFromLine(line);
    if (!school || school.length < 4) continue;
    const block = [line];
    for (let j = i + 1; j < lines.length && block.length < 4; j++) {
      if (EN_SCHOOL_WORD_RE.test(lines[j])) break;
      block.push(lines[j]);
    }
    let degLine = EN_DEGREE_RE.test(line) ? line : '';
    let time = lineTime;
    if (!time) {
      const ths = block.slice(1).map(findEnEduTime).filter(Boolean);
      // 有学历行时取第一个时间，否则取最后一个（与原先循环行为一致）
      if (ths.length) time = degLine ? ths[0] : ths[ths.length - 1];
    }
    if (!degLine) degLine = block.slice(1).find(bl => EN_DEGREE_RE.test(bl)) || '';
    if (!time && !degLine) continue;
    let major = '';
    let degree = '';
    if (degLine) {
      const dm = degLine.match(EN_DEGREE_RE);
      degree = enDegreeToCn(dm[0]);
      // 学历行可能是 "Master in International Business" / "Bachelor of Business Administration"
      const phrase = degLine.replace(EN_DATE_RANGE_RE, ' ').replace(/\b(?:19|20)\d{2}\b/g, ' ');
      major = extractEnMajorFromPhrase(phrase);
    }
    if (!major) {
      for (const bl of block) {
        if (bl === degLine || EN_BULLET_RE.test(bl)) continue;
        major = extractEnMajorFromOtherSegs(splitEnSegs(bl), school);
        if (major) break;
      }
    }
    out.push({
      time: time || '',
      school,
      major,
      degree,
    });
  }

  // 去重 + 最高学历排前
  const seen = new Set();
  return out
    .filter((e) => {
      const key = `${e.school}|${e.major}|${e.degree}`;
      if (seen.has(key)) return false;
      seen.add(key);
      return true;
    })
    .sort((a, b) => degreeRank(b.degree) - degreeRank(a.degree));
}

// ===== 英文工作经历解析 =====
const EN_COUNTRY_SET = new Set([
  'china', 'italy', 'russia', 'germany', 'france', 'spain', 'canada', 'australia', 'japan', 'korea',
  'south korea', 'india', 'singapore', 'netherlands', 'switzerland', 'sweden', 'ireland', 'israel',
  'brazil', 'mexico', 'poland', 'portugal', 'belgium', 'austria', 'denmark', 'norway', 'finland',
  'greece', 'turkey', 'uae', 'united arab emirates', 'united states', 'usa', 'uk', 'united kingdom',
  'taiwan', 'hong kong', 'malaysia', 'thailand', 'vietnam', 'indonesia', 'philippines', 'new zealand',
  'south africa', 'argentina', 'chile', 'colombia', 'czech republic', 'czechia', 'hungary', 'romania',
  'ukraine', 'egypt', 'saudi arabia', 'qatar', 'nigeria', 'kenya', 'pakistan', 'bangladesh', 'sri lanka',
  'england', 'scotland', 'wales', 'california', 'texas', 'new york', 'florida', 'washington',
  'remote', 'hybrid', 'on-site', 'onsite',
]);
const EN_CITY_PREFIX_RE = /^(?:New|San|Los|Las|El|La|Le|Saint|St\.?|Fort|Port|Salt|Hong|Kuala|Cape|Tel|Abu|Buenos|Rio|São|Sao|Palo|Baton|Grand|Little|North|South|West|East|Mexico|Panama|Ho|Da|Des|Mount|Lake|Palm|Santa|Sierra|Costa|Baden|Den|The)$/;

function isEnRegion(part) {
  const p = String(part || '').trim().replace(/\s*\([^)]*\)\s*$/, '').trim();
  if (/^[A-Z]{2}$/.test(p)) return true;
  return EN_COUNTRY_SET.has(p.toLowerCase());
}

function isEnLocationLine(s) {
  const t = String(s || '').trim();
  if (!t) return false;
  if (/^(?:Remote|Hybrid|On-?site)(?:\s*\([^)]*\))?$/i.test(t)) return true;
  const comma = t.lastIndexOf(',');
  if (comma <= 0) return false;
  const region = t.slice(comma + 1).trim();
  if (!isEnRegion(region)) return false;
  const city = t.slice(0, comma).trim();
  return /^[A-ZÀ-Ý][A-Za-zÀ-ÿ.'’-]*(?:\s+[A-ZÀ-Ý][A-Za-zÀ-ÿ.'’-]*){0,2}$/.test(city);
}

// 把 "Operations Lead Milan, IT" / "Audit Assistant (Internship)Milan, IT" 拆成职位 + 地点；
// 整行只有地点时 position 为空
function splitEnPositionLocation(text) {
  const s = String(text || '').trim();
  if (!s) return { position: '', location: '' };
  if (/^(?:Remote|Hybrid|On-?site)$/i.test(s)) return { position: '', location: s };
  const comma = s.lastIndexOf(',');
  if (comma > 0) {
    const regionPart = s.slice(comma + 1).trim();
    if (isEnRegion(regionPart)) {
      const cityPart = s.slice(0, comma).trim();
      const tm = cityPart.match(/(?:^|[\s)）(（])([A-ZÀ-Ý][A-Za-zÀ-ÿ.'’-]+)$/);
      if (tm) {
        const city = tm[1];
        let pos = cityPart.slice(0, tm.index + (tm[0].length - city.length)).trim();
        const prefix = (pos.match(/([A-ZÀ-Ý][A-Za-zÀ-ÿ.'’-]+)$/) || [])[1] || '';
        if (prefix && EN_CITY_PREFIX_RE.test(prefix)) pos = pos.slice(0, pos.length - prefix.length).trim();
        if (EN_CITY_PREFIX_RE.test(pos)) pos = '';
        // 去掉城市名后只剩一个不像职位的词（"Mountain View" 的 "Mountain"）：整行只是地点
        if (!pos || (pos.split(/\s+/).length === 1 && !looksLikeEnPosition(pos))) {
          return { position: '', location: s };
        }
        return { position: pos, location: `${city}, ${regionPart}` };
      }
      return { position: '', location: s };
    }
  }
  return { position: s, location: '' };
}

const EN_POSITION_RE = /\b(?:manager|engineer|developer|intern(?:ship)?|lead|leader|specialist|analyst|consultant|director|coordinator|designer|architect|assistant|associate|executive|officer|representative|administrator|scientist|researcher|strategist|planner|producer|editor|writer|teacher|tutor|professor|head|chief|president|founder|partner|owner|supervisor|technician|operator|agent|clerk|accountant|auditor|recruiter|marketer|trainee|apprentice|fellow|vp|vice\s+president|cto|ceo|cfo|coo|product\s+owner|scrum\s+master|senior|junior|principal|staff)\b/i;

function looksLikeEnPosition(s) {
  const t = String(s || '').trim();
  if (t.length < 2 || t.length > 70) return false;
  if (isEnLocationLine(t)) return false;
  if (/[.;]$/.test(t) && t.split(/\s+/).length > 6) return false;
  return EN_POSITION_RE.test(t);
}

const EN_COMPANY_SUFFIX_RE = /\b(?:Inc\.?|Incorporated|Ltd\.?|Limited|LLC|L\.L\.C\.|Corp\.?|Corporation|Co\.?|Company|Group|Holdings?|Technologies|Technology|Solutions|Systems|Labs?|Partners|Agency|Studio|Bank|University|Enterprises?|Industries|Capital|Ventures|Foundation|Network)\b|S\.p\.A\.?|GmbH|PLC/i;
const EN_COMPANY_SUFFIX_GLOBAL_RE = new RegExp(EN_COMPANY_SUFFIX_RE.source, 'gi');

function cleanEnPosition(raw) {
  return String(raw || '')
    .replace(/^(?:position|role|title)\s*[:：]\s*/i, '')
    .replace(/^[\s|｜·•,;:–—\-]+|[\s|｜·•,;:–—\-]+$/g, '')
    .trim();
}

function cleanEnCompany(raw) {
  const s = String(raw || '')
    .replace(/^[\s|｜·•,;:–—\-]+|[\s|｜·•,;:–—\-]+$/g, '')
    .replace(/\s+/g, ' ')
    .trim();
  return titleCaseIfAllCaps(s);
}

function looksLikeEnCompany(s) {
  const t = String(s || '').trim();
  if (t.length < 2 || t.length > 70) return false;
  if (/[.;!?]$/.test(t) && t.split(/\s+/).length > 4) return false;
  if (EN_BULLET_RE.test(t)) return false;
  if (EN_DATE_RANGE_RE.test(t)) return false;
  if (isEnLocationLine(t)) return false;
  if (EN_COMPANY_SUFFIX_RE.test(t)) return true;
  if (/^[A-Z][A-Z0-9&.'’\- ]+$/.test(t) && /[A-Z]{2,}/.test(t) && t.length >= 3) return true;
  const words = t.split(/\s+/);
  if (words.length <= 5 && !/[.;!?]/.test(t) && !looksLikeEnPosition(t)) return true;
  return false;
}

function splitEnRoleCompany(parts) {
  const ps = parts.map(p => p.trim()).filter(Boolean);
  if (ps.length === 0) return { position: '', company: '' };
  if (ps.length === 1) {
    if (looksLikeEnPosition(ps[0])) return { position: cleanEnPosition(ps[0]), company: '' };
    return { position: '', company: cleanEnCompany(ps[0]) };
  }
  const posIdx = ps.findIndex(p => looksLikeEnPosition(p));
  if (posIdx >= 0) {
    const position = cleanEnPosition(ps[posIdx]);
    const company = cleanEnCompany(ps.filter((p, i) => i !== posIdx && !isEnLocationLine(p)).join(' '));
    return { position, company };
  }
  return { position: cleanEnPosition(ps[0]), company: cleanEnCompany(ps.slice(1).join(' ')) };
}

// 日期在行首时，日期后面可能直接连写「公司 + 职位」
// （"×× Communication Technologies Co., Ltd.Engineer,Staff/Manager"）
function splitEnLeadingDateAfter(after, nextLine) {
  const s = String(after || '').trim();
  if (!s || isEnLocationLine(s)) return null;
  let last = null;
  for (const m of s.matchAll(EN_COMPANY_SUFFIX_GLOBAL_RE)) last = m;
  if (!last) return null;
  const companyRaw = s.slice(0, last.index + last[0].length).trim();
  let rest = s.slice(last.index + last[0].length).replace(/^[\s,，;:–—\-]+/, '').trim();
  if (!rest) return null;
  let ok = looksLikeEnPosition(rest);
  if (!ok && nextLine && /^[A-Za-z][A-Za-z ,/&.'-]{0,39}$/.test(nextLine)) {
    const joined = `${rest} ${nextLine}`.trim();
    ok = looksLikeEnPosition(joined);
    if (ok) rest = joined;
  }
  if (!ok) return null;
  return { company: cleanEnCompany(companyRaw), position: cleanEnPosition(rest) };
}

// 工作经历按时间倒序：「至今」的在职经历排最前，其余按起始时间由近到远；
// 简历里顺序乱的也保证第一条是最近一段（在职企业/岗位取首条）
function sortWorkByRecency(results) {
  const startKey = (t) => {
    const m = String(t || '').match(/^((?:19|20)\d{2})(?:\.(\d{1,2}))?/);
    return m ? Number(m[1]) * 100 + Number(m[2] || 0) : 0;
  };
  const ongoing = (t) => /(?:至今|现在|今)\s*$/.test(String(t || ''));
  results.sort((a, b) => {
    const oa = ongoing(a.time) ? 1 : 0;
    const ob = ongoing(b.time) ? 1 : 0;
    if (oa !== ob) return ob - oa;
    return startKey(b.time) - startKey(a.time);
  });
  return results;
}

function parseEnglishWorkExperience(cleaned) {
  const allLines = cleaned.replace(/\r/g, '').split('\n').map(l => l.trim());
  const lines = findEnSectionLines(allLines, EN_WORK_HEADER_RE, EN_WORK_END_RE);
  if (!lines) return [];

  const results = [];
  let lastCompany = '';
  const seen = new Set();
  const push = (time, position, company) => {
    const key = `${time}|${company}|${position}`;
    if (seen.has(key)) return;
    seen.add(key);
    results.push({ time, position: position || '', company: company || '', embedded: false });
  };

  const findCompanyBackward = (i) => {
    for (let j = i - 1; j >= 0 && j >= i - 14; j--) {
      const l = lines[j];
      if (EN_DATE_RANGE_RE.test(l)) continue;
      if (EN_BULLET_RE.test(l)) continue;
      if (/[.;!?]$/.test(l) && l.split(/\s+/).length > 5) continue;
      if (l.split(/\s+/).length > 8) continue;
      if (isEnLocationLine(l)) continue;
      if (/[|｜]/.test(l)) {
        const r = splitEnRoleCompany(l.split(/\s*[|｜]\s*/));
        if (r.company) return r.company;
        continue;
      }
      if (looksLikeEnPosition(l)) continue;
      if (looksLikeEnCompany(l)) return cleanEnCompany(l);
    }
    return '';
  };

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    if (EN_BULLET_RE.test(line)) continue;
    const m = line.match(EN_DATE_RANGE_RE);
    if (!m) continue;
    const time = `${normalizeEnDateToken(m[1])} - ${normalizeEnDateToken(m[2])}`;
    const rawBefore = line.slice(0, m.index);
    const rawAfter = line.slice(m.index + m[0].length);
    // 长句里的日期不是条目头（描述正文里偶尔带时间段）
    if (line.length > 110 && /[.!?]\s*$/.test(line) && !/[|｜·]/.test(rawBefore)) continue;
    const before = rawBefore.replace(/^[\s|｜·•,;:–—\-]+|[\s|｜·•,;:–—\-]+$/g, '').trim();
    const after = rawAfter.replace(/^[\s|｜·•,;:–—\-]+|[\s|｜·•,;:–—\-]+$/g, '').trim();

    let position = '';
    let company = '';
    const sl = before ? splitEnPositionLocation(before) : { position: '', location: '' };

    if (before && /[|｜]/.test(before)) {
      // "Position | Company" 同一行（日期另起一行时 before 可能只有地点，不含 |）
      const r = splitEnRoleCompany(before.split(/\s*[|｜]\s*/));
      position = r.position;
      company = r.company;
    } else if (!before || !sl.position) {
      const lead = !before && after ? splitEnLeadingDateAfter(after, lines[i + 1] || '') : null;
      if (lead) {
        company = lead.company;
        position = lead.position;
      } else {
        // 日期行只有地点或空：条目头在上一行（"Position | Company" 或职位行）
        const hdrIdx = i - 1;
        const hdr = hdrIdx >= 0 ? lines[hdrIdx] : '';
        if (hdr) {
          if (/[|｜]/.test(hdr)) {
            const r = splitEnRoleCompany(hdr.split(/\s*[|｜]\s*/));
            position = r.position;
            company = r.company;
          } else if (looksLikeEnPosition(hdr)) {
            position = cleanEnPosition(hdr);
            company = findCompanyBackward(hdrIdx) || lastCompany;
          } else if (looksLikeEnCompany(hdr)) {
            company = cleanEnCompany(hdr);
            // 再往上一行可能是职位
            const prevLine = hdrIdx > 0 ? lines[hdrIdx - 1] : '';
            if (prevLine && looksLikeEnPosition(prevLine)) position = cleanEnPosition(prevLine);
          }
        }
        // 日期行后面还跟着地点（"2026.01 – Present · Milan, IT"）不影响
        if (!position && !company && after) {
          const r = splitEnPositionLocation(after);
          if (r.position) position = cleanEnPosition(r.position);
        }
      }
    } else {
      // 职位 + 地点 + 日期同行："Operations Lead Milan, IT | 2026.01 – Present"
      position = cleanEnPosition(sl.position);
      company = '';
      if (!position) {
        // 纯地点行（"Milan, IT | 2026.01 – Present"）：条目头在上一行
        const hdr = i > 0 ? lines[i - 1] : '';
        if (hdr) {
          if (/[|｜]/.test(hdr)) {
            const r = splitEnRoleCompany(hdr.split(/\s*[|｜]\s*/));
            position = r.position; company = r.company;
          } else if (looksLikeEnPosition(hdr)) {
            position = cleanEnPosition(hdr);
          } else if (looksLikeEnCompany(hdr)) {
            company = cleanEnCompany(hdr);
          }
        }
      } else if (/,/.test(before) && !sl.location) {
        // "Software Engineer, Google" 这种逗号分隔的职位 + 公司
        const segs = before.split(',').map(x => x.trim()).filter(Boolean);
        if (segs.length >= 2 && looksLikeEnPosition(segs[0])) {
          position = cleanEnPosition(segs[0]);
          company = cleanEnCompany(segs.slice(1).join(', '));
        }
      }
      if (!company) company = findCompanyBackward(i) || lastCompany;
    }

    if (!position && !company) continue;
    if (company) lastCompany = company;
    push(time, position, company);
  }

  return sortWorkByRecency(results);
}

/**
 * 从简历文本中解析教育经历条目（时间、学校、专业、学历）
 * 常见 OCR 简历文本格式：教育经历X大学X专业X学历 YYYY-YYYY
 */
export function parseEducationFromResume(resumeText) {
  if (!resumeText || resumeText.length < 50) return [];
  const cleaned = stripResumeNoise(resumeText);
  const results = [];

  const TIME_RANGE_RE = EDU_RANGE_RE;
  const SCHOOL_RE = /([一-龥]{2,}(?:大学|学院|研究所|学校))/;

  const text = cleaned.replace(/[ \t]+/g, ' ').trim();

  // 定位教育经历段落（多个同名标题时取最先出现的）
  const eduHeaders = ['教育经历', '教育背景', '学历背景', '教朋经历', '教肓经历', '教育情况'];
  let headerIdx = -1;
  let headerLen = 0;
  for (const header of eduHeaders) {
    const idx = text.indexOf(header);
    if (idx >= 0 && (headerIdx < 0 || idx < headerIdx)) { headerIdx = idx; headerLen = header.length; }
  }
  if (headerIdx < 0) {
    const en = parseEnglishEducationFromText(cleaned);
    if (en.length) return en;
    for (const line of text.split('\n')) {
      const eduEntries = parseEduLine(line, TIME_RANGE_RE, SCHOOL_RE);
      if (eduEntries) { for (const e of eduEntries) { if (e.time) results.push(e); } }
    }
    return dedupeEduResults(results);
  }
  let eduSection = text.substring(headerIdx + headerLen);

  // 截断到下一段落：强标题出现在哪都截（「工作经历」「项目经历」几乎只作小节标题）；
  // 弱标题（证书 / 荣誉 / 研究方向…）只在行首才算，免得把教育行里的「研究方向：…」截断
  let cut = eduSection.length;
  for (const h of EDU_END_HEADERS_ANY) {
    const i = eduSection.indexOf(h);
    if (i > 0 && i < cut) cut = i;
  }
  EDU_END_HEADERS_LINE_RE.lastIndex = 1;
  const endLineHit = EDU_END_HEADERS_LINE_RE.exec(eduSection);
  if (endLineHit && endLineHit.index < cut) cut = endLineHit.index;
  eduSection = eduSection.substring(0, cut);

  // 分行简历文本按行排，先走按行解析：一段教育经历就是连续的
  // 「学校 / 专业 / 学历 / 时间」四行，按行取字段最准。下面的正则那套是给 OCR 那种
  // 整段挤成一行、字段顺序还乱的文本准备的，用在分行文本上会误伤 ——
  // 例如在校经历里的「…国家奖学金、XX大学优秀研究生、…」会被当成一条教育经历。
  const byLines = parseEducationByLines(eduSection);
  if (byLines.length > 0) {
    // 去重只认「学校 + 专业 + 学历」全同（简历里同一段教育写了两遍）。
    // 不能走 dedupeEduResults：它按「同校同学历」合并，会把双学位 / 第二专业
    // （同校同层次、专业不同）并成一条丢掉。
    const seen = new Set();
    return byLines
      .filter((e) => {
        const key = `${e.school}|${e.major}|${e.degree}`;
        if (seen.has(key)) return false;
        seen.add(key);
        return true;
      })
      .sort((a, b) => degreeRank(b.degree) - degreeRank(a.degree));
  }

  for (const rawLine of eduSection.split('\n')) {
    let line = rawLine.trim();
    if (!line || line.length < 5 || line.includes('推荐')) continue;
    for (const h of eduHeaders) {
      if (line.startsWith(h)) { line = line.slice(h.length).trim(); break; }
    }
    line = line.replace(/^[^一-龥]+/, '').trim();
    if (line.length < 4) continue;
    // 部分简历文本没有换行，整段教育经历（可能含主修课程/在校经历/社团经历等干扰内容）
    // 会连成一个超长行。parseEduLine 有 200 字上限，直接解析会整段被拒。
    // 这里先把超长行按「学校名」切成多个短窗口，每个窗口单独解析，避免漏掉多段教育。
    const linesToParse = line.length > 200
      ? splitEduLongLine(line, TIME_RANGE_RE, SCHOOL_RE)
      : [line];
    for (const subLine of linesToParse) {
      const eduEntries = parseEduLine(subLine, TIME_RANGE_RE, SCHOOL_RE);
      if (eduEntries) { for (const e of eduEntries) results.push(e); }
    }
  }

  if (results.length === 0) {
    const en = parseEnglishEducationFromText(cleaned);
    if (en.length) return en;
  }
  return dedupeEduResults(results);
}

/**
 * 从简历文本中解析工作经历条目（时间、公司、职位）
 *
 * 简历文本里每段工作经历常是「公司名 / 职位 / 时间区间」三行打头，后面跟职责描述：
 *   某科技有限公司
 *   项目经理/主管
 *   2026.06 - 至今
 * 故以时间行为锚点、回看紧邻的两行取职位与公司（中间可能夹着技能标签等噪音行，
 * 但紧邻时间行的两行始终是公司/职位）。Excel「在职时间」列靠这里补。
 * 简历按时间倒序，返回结果的 [0] 即最近一段工作。
 * 返回项带 embedded 标记：true 表示这个日期区间出现在描述正文里、不是条目头（公司/职位不可信）。
 */
// 「公司名 + 职位」挤在同一行的条目头拆不开时用：按公司后缀切成公司 / 职位。
// 强后缀（有限公司、集团…）优先且取最靠右的一个，能照顾「XX集团有限公司」这种叠后缀；
// 弱后缀（中心、厂、局…）只在没有强后缀时兜底，免得把「产品中心总监」的「中心」当成公司结尾。
const COMPANY_SPLIT_RE = [
  /^(.*(?:有限责任公司|股份有限公司|有限公司|集团公司|分公司|子公司|公司|集团))(.+)$/,
  /^(.*(?:工厂|工作室|研究所|研究院|事务所|银行|医院|大学|学院|学校|委员会|政府|协会|中心|厂|店|局))(.+)$/,
];
// 带分隔符（|、Tab、多空格、短横线）的「公司 | 职位」：公司那一段的提示词（已覆盖全部公司后缀）
const COMPANY_HINT_RE = /公司|集团|工厂|工作室|研究所|研究院|事务所|银行|医院|大学|学院|学校|委员会|政府|协会|中心|厂|店|局/;
// 行业词：判断一段文字像不像公司名（避免把「软件技术专家」这类纯职位当公司）
const COMPANY_INDUSTRY_RE = /科技|技术|信息|网络|软件|电子|通信|数据|智能|人工智能|互联网|文化|传媒|咨询|教育|金融|证券|保险|投资|资本|实业|贸易|商贸|物流|供应链|地产|物业|建筑|工程|设计|广告|电商|游戏|娱乐|影视|餐饮|食品|零售|商业|人力|资源|环保|材料|化工|纺织|服装|农业|旅游|酒店|航空|航天|交通|运输|航运|港口|矿业|钢铁|建材|家居|家电|仪器|设备|自动化|机器人|芯片|半导体|光电|运营商|移动|联通|电信|基金|信托|租赁|担保|律所|会计|审计|税务|检测|认证|实验室|中心|工厂|门店|店铺|诊所|药房|幼儿园|培训|出版|报社|数码|数字|云计算|大数据|物联网|区块链/;
// 明显不是公司的开头（职责描述 / 任职说明 / 部门）
const NON_COMPANY_RE = /^(?:任职|担任|就职|职位|岗位|部门|负责|参与|主导|协助|工作内容|职责|主要职责|工作职责|工作描述|业绩|成果)|^[:：]/;
// 小节标题前缀（有的简历把「工作经历」和公司名粘在同一行）
const SECTION_PREFIX_RE = /^(?:工作与实习经历|工作经历与核心项目|实习与项目经历|工作经历|工作经验|工作履历|主要经历|实习经历|实习经验|实践经历)[：:\s]*/;
// 常见职位结尾词：用来拆「职位 + 公司」或「公司 + 职位」中间没有分隔符的条目头
// （「测试开发工程师蔚来汽车」「滴滴资深测试开发工程师」「硬件产品总经理培训生维沃移动通信有限公司」）
const POSITION_TITLE_SRC = '工程师|经理|总监|主管|专员|设计师|架构师|顾问|负责人|助理|实习生|培训生|管培生|实习|分析师|研究员|测试员|技术员|组长|主任|总裁|董事长|创始人|合伙人|专家|总经理|副总经理|开发者';
// 职位开头词：只用于「公司 + 职位」方向的切分（如「软通动力中级软件测试工程师」）
const POSITION_START_RE = new RegExp('^(?:资深|高级|中级|初级|首席|主任|测试|开发|研发|产品|项目|运营|销售|市场|人力|财务|行政|硬件|软件|算法|前端|后端|全栈|嵌入式|质量|实施|交付|售前|售后|设计|交互|视觉|数据|安全|运维|网络|系统|架构|技术|业务|客户|渠道|品牌|内容|编辑|教师|讲师|咨询|审计|法务|采购|供应链|生产|制造|工艺|设备|电气|机械|结构|电子|通信|射频|芯片|大客户|解决方案|商业化|投放|独立|管培|海外|国内|区域|行业|政企|' + POSITION_TITLE_SRC + ')');
const POSITION_TITLE_RE = new RegExp(POSITION_TITLE_SRC, 'i');
const POSITION_TITLE_GLOBAL_RE = new RegExp(POSITION_TITLE_SRC, 'g');
const SENIORITY_ONLY_RE = /^(?:资深|高级|中级|初级|首席|主任)$/;
const startsAsPositionText = (s) => POSITION_START_RE.test(s) || POSITION_TITLE_RE.test(s);

function stripSectionPrefix(text) {
  return String(text || '').replace(SECTION_PREFIX_RE, '').replace(/^[\s\-–—|｜·/、:：~～•*]+/, '').trim();
}

// 职位文本清洗：去「职位：」「一、」等前缀，切掉「负责…」这类职责尾巴
function stripPositionPrefix(text) {
  return String(text || '')
    .replace(/^(?:职位|岗位|职务|担任|任职)[：:\s]*/, '')
    .replace(/^(?:[一二三四五六七八九十]+、|\d+[.、)]\s*)/, '')
    .replace(/^[\s\-–—|｜·/、:：~～•*]+/, '')
    .replace(/(?:负责(?!人)|参与|主导|协助|主要工作|工作内容|工作职责|职责).*$/, '')
    .trim();
}

// 只由部门/事业部/业务线组成的文本（「海外事业部/安防事业部」「机器人外骨骼业务线」），不是公司
function isDeptOnlyCompany(s) {
  const t = String(s || '').trim();
  if (!/^(?:[^\-]{1,12}?(?:事业部|业务线|事业群|部门|项目组|团队))(?:\/[^\/]{1,12}?(?:事业部|业务线|事业群|部门|项目组|团队))*$/.test(t)) return false;
  return !/科技|信息|技术|网络|智能|数码|电子|电气|通信|软件|数据|传媒|文化|金融|投资|集团|股份|实业|贸易|商贸|物流|制造|工业/.test(t);
}

function looksLikeCompany(text) {
  const s = String(text || '').trim();
  if (s.length < 2 || s.length > 40) return false;
  if (/[。；;，,、！!？?\n]/.test(s)) return false;
  if (/(?:19|20)\d{2}|至今|现在/.test(s)) return false;
  if (NON_COMPANY_RE.test(s)) return false;
  if (isDeptOnlyCompany(s)) return false;
  if (COMPANY_HINT_RE.test(s)) return true;
  if (COMPANY_INDUSTRY_RE.test(s)) return true;
  if (/(?:事业部|业务线|事业群|部门|项目组|团队)$/.test(s)) return true;
  if (/[&＆]/.test(s) && s.length <= 30) return true;
  if (/^[A-Za-z0-9&·\-\s]{2,30}$/.test(s) && /[A-Za-z]{2,}/.test(s)) return true;
  return false;
}

function looksLikePosition(text) {
  let s = stripPositionPrefix(text);
  s = s.replace(/^[（(][^）)]{1,12}[）)]\s*/, '').trim();
  if (s.length < 2 || s.length > 30) return false;
  if (/[。；;，,、！!？?\n]/.test(s)) return false;
  if (/(?:19|20)\d{2}|至今|现在/.test(s)) return false;
  if (NON_COMPANY_RE.test(s)) return false;
  return startsAsPositionText(s);
}

function hasCompanyEvidence(s) {
  return COMPANY_HINT_RE.test(s) || /[|｜\t]/.test(s) || /\s{2,}/.test(s);
}

function splitCompanyPosition(text) {
  const s = stripSectionPrefix(text).replace(/^[\s\-–—|｜·/、:：]+/, '').replace(/[\s\-–—|｜·/、:：]+$/, '').trim();
  if (!s) return null;
  // 「公司（注释）职位」：括号里是公司全称（智慧树（上海卓越睿新…有限公司）AI解决方案）时取括号内公司；
  // 括号里是部门（京东（集团政企业务部）大客户销售）时取括号前公司
  const pm = s.match(/^([^（(]{2,20})[（(]([^）)]{2,30})[）)]\s*(.+)$/);
  if (pm) {
    const rest = pm[3].trim();
    const posish = startsAsPositionText(rest.replace(/^[A-Za-z][A-Za-z0-9&/+\- ]*/, ''));
    if (posish && rest.length <= 30) {
      const inner = pm[2].trim();
      if (/有限责任公司|股份有限公司|有限公司|公司|集团|科技|股份/.test(inner) && !/事业部|业务部|业务线|部门/.test(inner)) {
        return { company: inner, position: rest };
      }
      if (/事业部|业务部|业务线|部门|中心|团队|组|研究院|学院/.test(inner)) {
        return { company: pm[1].trim(), position: rest };
      }
    }
  }
  for (let ri = 0; ri < COMPANY_SPLIT_RE.length; ri++) {
    const m = s.match(COMPANY_SPLIT_RE[ri]);
    if (!m) continue;
    const company = m[1].trim();
    let position = m[2].replace(/^[\s\-–—|｜·/、:：]+/, '').trim();
    if (/^[（(][^）)]*[）)]$/.test(position)) continue;
    position = position.replace(/^[（(][^）)]{1,12}[）)]\s*/, '').trim();
    // 弱后缀（「店长」的「店」）切出来的尾巴必须真的像职位，免得把「店长」切成「…店」+「长」
    if (ri > 0 && !startsAsPositionText(position)) continue;
    if (company && position) return { company, position };
  }
  const parts = s.split(/\s*[|｜\t]\s*|\s{2,}|\s+[-–—]\s+/).map(p => p.trim()).filter(Boolean);
  if (parts.length >= 2) {
    const ci = parts.findIndex(p => COMPANY_HINT_RE.test(p) && !POSITION_TITLE_RE.test(p) &&
      !/^(?:事业部|业务线|事业群|部门|项目组|团队)/.test(p));
    if (ci >= 0) {
      const position = parts.filter((_, i) => i !== ci).join(' ').trim();
      if (position) return { company: parts[ci], position };
    }
    // 没有公司提示词时，条目头首段就是公司（「软通动力 | 企业信息化项目组 | 中级软件测试工程师」）
    const pi = parts.findIndex((p, i) => i > 0 && startsAsPositionText(p));
    if (pi > 0 && parts[0].length <= 30) {
      // 中间的部门段归职位，其余描述段归公司（「CASH CLUB｜广州本地生活娱乐品牌｜销售团队负责人/店长」）
      const mid = parts.slice(1, pi);
      const deptMid = mid.filter(p => /(?:事业部|业务部|业务线|事业群|部门|中心|项目组|团队|组|研究院|学院|部)(?:$|\s)/.test(p));
      const extraCompany = mid.filter(p => !deptMid.includes(p));
      const company = [parts[0], ...extraCompany].join('｜');
      const position = [...deptMid, ...parts.slice(pi)].join(' ').trim();
      if (position) return { company, position };
    }
    if (parts.length === 2 && parts[0].length <= 20 && parts[1].length <= 30 && !/[。；;，,、]/.test(parts[1])) {
      return { company: parts[0], position: parts[1] };
    }
  }
  // 「项目名—职位」：破折号后面是职位（「塑肴Agent【餐饮品牌AI视觉运营系统】—独立负责人」）
  const dash = s.match(/^(.{2,40}?)[—–\-]{1,2}([^—–\-]{2,30})$/);
  if (dash && looksLikePosition(dash[2]) && !/[。；;，,、]/.test(dash[1])) {
    return { company: dash[1].trim(), position: dash[2].trim() };
  }
  // 「职位 + 公司」紧挨着：取最后一个职位词，后面剩下的当公司
  POSITION_TITLE_GLOBAL_RE.lastIndex = 0;
  let lastEnd = -1;
  let m;
  while ((m = POSITION_TITLE_GLOBAL_RE.exec(s)) !== null) lastEnd = m.index + m[0].length;
  if (lastEnd > 0 && lastEnd < s.length) {
    const position = s.slice(0, lastEnd).trim();
    const company = s.slice(lastEnd).replace(/^[\s\-–—|｜·/、:：]+/, '').trim();
    if (position.length >= 2 && company.length >= 2 && !/^[（(]/.test(company)) return { company, position };
  }
  // 「公司 + 职位」紧挨着：职位从常见职位词开头排到行尾，前面剩下的当公司
  for (let cut = 2; cut < s.length - 2; cut++) {
    const company = s.slice(0, cut).replace(/[\s\-–—|｜·/、:：]+$/, '').trim();
    const position = s.slice(cut).replace(/^[\s\-–—|｜·/、:：]+/, '').trim();
    if (!company || company.length < 2 || SENIORITY_ONLY_RE.test(company) || /^(?:资深|高级|中级|初级|首席|主任)/.test(company)) continue;
    if (position.length > 30 || /[。；;，,、]/.test(position)) continue;
    const stripped = position.replace(/^[A-Za-z][A-Za-z0-9&/+\- ]*/, '');
    if (POSITION_START_RE.test(stripped)) return { company, position };
  }
  return null;
}

// 工作段落标题（行首标题优先，排除「工作经验：8 年」这类基本信息行）与段落后的截断标题
const WORK_HEADERS = ['工作经历', '工作经验', '工作履历', '主要经历', '工作与实习经历', '实习与项目经历', '工作经历与核心项目'];
const INTERN_HEADERS = ['实习经历', '实习经验'];
const ALL_WORK_HEADERS = [...WORK_HEADERS, ...INTERN_HEADERS];
const ALL_WORK_HEADERS_LINE_RE = new RegExp(`(?:^|\\n)[ \\t]*(${ALL_WORK_HEADERS.join('|')})(?![：:]\\s*\\d{1,2}\\s*年)`);
const INTERN_HEADERS_LINE_RE = new RegExp(`(?:^|\\n)[ \\t]*(${INTERN_HEADERS.join('|')})`, 'g');
const WORK_NEXT_HEADERS = [
  '项目经验', '项目经历', '教育经历', '教育背景', '专业技能', '技能特长', '专业能力', '资格证书',
  '证书', '自我评价', '个人评价', '获奖经历', '获奖情况', '荣誉奖项', '在校经历', '校园经历',
  '学校经历', '学生工作', '社团经历', '实践经历', '科研经历', '竞赛经历', '个人优势', '核心优势',
  '个人简介', '语言能力', '兴趣爱好', '研究方向',
];
const WORK_NEXT_HEADERS_LINE_RE = new RegExp(`(?:^|\\n)[ \\t]*(?:${WORK_NEXT_HEADERS.join('|')})`, 'g');

// 从「公司名 + 日期」这种同行文本里抽出公司名（如「2020.07-至今浙江大华技术股份有限公司」）
function extractCompanyFromLine(line, TIME_RE) {
  let s = String(line || '');
  const m = s.match(TIME_RE);
  if (m) s = (s.slice(0, m.index) + ' ' + s.slice(m.index + m[0].length)).trim();
  s = stripSectionPrefix(s).replace(/[\s\-–—|｜·/、:：]+$/, '').trim();
  if (looksLikeCompany(s)) return s;
  const split = splitCompanyPosition(s);
  if (split && looksLikeCompany(split.company)) return split.company;
  return '';
}

export function parseWorkExperienceFromResume(resumeText, _skipIntern = false) {
  if (!resumeText || resumeText.length < 50) return [];
  const cleaned = stripResumeNoise(resumeText);

  // 时间区间：支持 2026.06 - 2024.05 / 2022.6-至今 / 2022年6月—2024年5月 / 2024至今 /
  // 2025 - 2026（只有年份）/ 2005.9--2009.7 / 2012.8至2016.7 / 2026.03-至 今（OCR 常把 - 认成 – — ~ 等）
  // 起点也接受「1990年以前」这种简历原话。
  const TIME_RE = new RegExp(
    '((?:19|20)\\d{2}(?:\\s*年\\s*(?:以前|之前)|\\s*[.\\-/年]\\s*\\d{1,2}\\s*月?|年)?)' +
    '\\s*(?:[-–—~～]{1,2}\\s*)?\\s*(?:至\\s*)?' +
    '((?:19|20)\\d{2}(?:\\s*[.\\-/年]\\s*\\d{1,2}\\s*月?)?|至今|现在|今)'
  );
  // 条目头判定的余量：时间行后面最多还能跟这么几个字符（如句末标点）仍算「日期独占一行」
  const EMBEDDED_SLACK = 3;
  // 归一成统一写法（'2025.03' / '至今'）；认不出的原样保留
  const fmt = (s) => {
    const m = s.match(/((?:19|20)\d{2})\s*[.\-/年]\s*(\d{1,2})/);
    if (m) return `${m[1]}.${m[2].padStart(2, '0')}`;
    const t = s.replace(/\s+/g, '');
    if (/^(?:至今|现在|今)$/.test(t)) return '至今';
    const y = t.match(/^((?:19|20)\d{2})/);
    if (y) return /以前|之前/.test(t) ? `${y[1]}年以前` : y[1];
    return t;
  };

  // 定位「工作经历」段落（取最先出现的那个行首标题；找不到再退到文本内任意位置）
  const findHeader = () => {
    const lineHit = ALL_WORK_HEADERS_LINE_RE.exec(cleaned);
    if (lineHit) {
      return { index: lineHit.index + lineHit[0].length - lineHit[1].length, header: lineHit[1] };
    }
    let best = null;
    for (const h of ALL_WORK_HEADERS) {
      const idx = cleaned.indexOf(h);
      if (idx >= 0 && (!best || idx < best.index)) best = { index: idx, header: h };
    }
    return best;
  };
  const found = findHeader();
  if (!found) return parseEnglishWorkExperience(cleaned);
  let section = cleaned.substring(found.index + found.header.length);

  // 截断到下一段落（只认行首标题，避免把描述里的词当标题）
  let cut = section.length;
  WORK_NEXT_HEADERS_LINE_RE.lastIndex = 1;
  const nextHit = WORK_NEXT_HEADERS_LINE_RE.exec(section);
  if (nextHit && nextHit.index < cut) cut = nextHit.index;
  section = section.substring(0, cut);

  const lines = section.replace(/\r/g, '').split('\n').map(l => l.trim());
  const isNoise = (l) => !l || NOISE_LINE_RE.test(l) || /^\d+\s*\/\s*\d+$/.test(l);
  const findNextPosition = (i) => {
    for (let k = 1; k <= 3 && i + k < lines.length; k++) {
      const l = lines[i + k];
      if (isNoise(l)) continue;
      const tm = l.match(TIME_RE);
      if (tm) {
        // 下一行是「职位 + 日期」（「职位IPC 产品经理2023.7-至今」）时取日期前的职位
        const beforeTime = l.slice(0, tm.index).trim();
        return beforeTime && looksLikePosition(beforeTime) ? stripPositionPrefix(beforeTime) : '';
      }
      if (looksLikePosition(l)) return stripPositionPrefix(l);
      return '';
    }
    return '';
  };

  const results = [];
  let lastCompany = '';
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    const m = line.match(TIME_RE);
    if (!m) continue;
    // 统一写法：'2025.03 - 至今'
    const time = `${fmt(m[1])} - ${fmt(m[2])}`;

    // 直出 PDF / Word 的简历常把「公司 + 职位 + 时间」挤成一行（如
    // 「深圳市XX有限公司产品总监2024.09-至今」），时间在行尾或行首，拆开就是条目头。
    // 要求只有一侧有内容且够短、无句读，避免把正文里带日期的长句误认成条目头。
    const before = line.slice(0, m.index).trim();
    let after = line.slice(m.index + m[0].length).replace(/[。.;；,，]+$/, '').trim();
    // 日期后的时长括注（「2026.6- 2026.7（两个月）」）不算正文；「（N IO）」这类公司括号要保留
    after = after.replace(/[（(][^（）()]{0,12}(?:个月|年|天|周)[）)]\s*$/, '').trim();
    const oneSide = !before || !after;
    const headText = before || after;
    if (oneSide && headText) {
      const head = stripSectionPrefix(headText);
      if (head && head.length <= 60 && !/[。；;，,]/.test(head) && !NON_COMPANY_RE.test(head)) {
        const headPos = looksLikePosition(head);
        // 部门/业务线打头的「业务线 职位」（「机器人外骨骼业务线 业务负责人」）整段是职位，
        // 公司在前一行，不在这里切公司
        const deptHead = /^[^A-Za-z0-9\s]{1,12}(?:事业部|业务线|事业群|部门|项目组|团队)(?:[\s\/]|$)/.test(head);
        // 职位打头的（「高级软件工程师2020.01-2022.01」「硬件产品总经理培训生维沃移动通信有限公司」）：
        // 后面可能紧挨着公司（职位+公司），也可能就是纯职位
        const startsAsPosition = POSITION_START_RE.test(head) ||
          POSITION_START_RE.test(head.replace(/^[A-Za-z][A-Za-z0-9&/+\- ]*/, ''));
        const nextPos = findNextPosition(i);
        // 纯公司名 + 日期（「浙江大华技术股份有限公司」「北京算能科技有限公司2024至今」）
        const pureCompany = !startsAsPosition && looksLikeCompany(head) &&
          /(?:有限责任公司|股份有限公司|有限公司|集团公司|分公司|子公司|公司|集团|工作室|事务所|研究院|研究所|工程院|银行|医院|学校|委员会|政府|协会)$/.test(head);
        if (pureCompany) {
          results.push({ time, position: nextPos, company: head, embedded: false });
          lastCompany = head;
          continue;
        }
        if (!deptHead && !startsAsPosition) {
          const split = splitCompanyPosition(head);
          const explicitSep = /[|｜\t]/.test(head);
          const acceptSplit = split && (
            looksLikeCompany(split.company) ||
            (split.company.length >= (explicitSep ? 2 : 3) && split.company.length <= 20 &&
              !isDeptOnlyCompany(split.company) && !/[：:（）()【】]/.test(split.company))
          );
          if (acceptSplit) {
            results.push({ time, position: stripPositionPrefix(split.position), company: split.company, embedded: false });
            lastCompany = split.company;
            continue;
          }
          if (!split && !headPos && looksLikeCompany(head)) {
            results.push({ time, position: nextPos, company: head, embedded: false });
            lastCompany = head;
            continue;
          }
          if (!split && !headPos && nextPos && head.length <= 20 && !/[：:（）()【】。；;，,、！？]/.test(head)) {
            results.push({ time, position: nextPos, company: head, embedded: false });
            lastCompany = head;
            continue;
          }
          // 短公司名独占一侧、没有下一行职位（「奇安信」「天翼云」）
          if (!split && !headPos && head.length <= 12 &&
              !/[：:（）()【】。；;，,、！？\s]/.test(head) &&
              !/^(?:任职|担任|就职|职位|岗位|部门|负责|参与|主导|协助|工作内容|职责|项目|主要|完成|跟进|推进|配合|通过|使用|熟悉|掌握|精通|具备|具有|在|于|曾|先后|目前)/.test(head)) {
            results.push({ time, position: nextPos, company: head, embedded: false });
            lastCompany = head;
            continue;
          }
        }
        // 职位打头 / 部门打头（「测试开发工程师蔚来汽车（N IO）」「海外产品负责人」
        // 「机器人外骨骼业务线 业务负责人」）：先试着从这行拆出「职位 + 公司」，
        // 拆不出公司就看前面最近的公司行
        if (deptHead || startsAsPosition || headPos) {
          if (!deptHead) {
            const split = splitCompanyPosition(head);
            if (split && looksLikePosition(split.position) && split.company.length >= 2 &&
                split.company.length <= 30 && !looksLikePosition(split.company) && !NON_COMPANY_RE.test(split.company)) {
              results.push({ time, position: stripPositionPrefix(split.position), company: split.company, embedded: false });
              lastCompany = split.company;
              continue;
            }
          }
          const pos = stripPositionPrefix(head);
          let company = '';
          for (let j = i - 1; j >= 0 && j >= i - 6; j--) {
            const pl = lines[j];
            if (isNoise(pl)) continue;
            const cl = stripSectionPrefix(pl);
            const c = looksLikeCompany(cl) ? cl : extractCompanyFromLine(pl, TIME_RE);
            if (c) { company = c; break; }
          }
          if (!company) company = lastCompany;
          if (company) {
            results.push({ time, position: pos, company, embedded: false });
            lastCompany = company;
            continue;
          }
          results.push({ time, position: pos, company: '', embedded: false });
          continue;
        }
      }
    }

    // 日期区间在描述正文里也会出现（如「跨部门专案支援（2025.06 - 2025.10） | 核心成果…」），
    // 那种不是条目头、前面的两行也不是公司/职位。条目头的日期基本独占一行，据此标记 embedded。
    const embedded = line.length > m[0].length + EMBEDDED_SLACK;
    if (embedded) {
      results.push({ time, position: '', company: '', embedded: true });
      continue;
    }
    const recent = [];
    for (let j = i - 1; j >= 0 && recent.length < 6; j--) {
      const pl = lines[j];
      if (isNoise(pl)) continue;
      recent.push(pl);
    }
    const p0 = stripSectionPrefix(recent[0] || '');
    const p1 = stripSectionPrefix(recent[1] || '');
    let company = '';
    let position = '';
    if (before && looksLikePosition(before)) {
      // 公司独占一行、职位与日期同行（「杭州太希智能科技有限公司」+「业务负责人 2026.6- 2026.7」）
      position = stripPositionPrefix(before);
      for (const cand of recent) {
        const cl = stripSectionPrefix(cand);
        const c = looksLikeCompany(cl) ? cl : extractCompanyFromLine(cand, TIME_RE);
        if (c) { company = c; break; }
      }
      if (!company) company = lastCompany || p1;
    } else if (p0 && hasCompanyEvidence(p0)) {
      // 公司 + 职位同一行，日期在下一行（「乐聚智能（深圳）股份有限公司 | 产品部 产品经理」/「2026.07 - 2026.09」）
      const split0 = splitCompanyPosition(p0);
      if (split0 && looksLikeCompany(split0.company)) {
        company = split0.company;
        position = stripPositionPrefix(split0.position);
      } else {
        position = stripPositionPrefix(p0);
        company = p1;
      }
    } else {
      // 常见三行式：公司 / 职位 / 日期
      position = stripPositionPrefix(p0);
      company = p1;
    }
    if (!company) company = lastCompany;
    if (company) lastCompany = company;
    results.push({ time, position, company, embedded: false });
  }

  // 「工作经历」和「实习经历」分成两段、中间隔着项目经历时，另一段也要收进来
  if (!_skipIntern) {
    const mainStart = found.index;
    const mainEnd = found.index + found.header.length + section.length;
    let internIdx = -1;
    INTERN_HEADERS_LINE_RE.lastIndex = 0;
    let im;
    while ((im = INTERN_HEADERS_LINE_RE.exec(cleaned)) !== null) {
      const idx = im.index + im[0].length - im[1].length;
      if (idx >= mainStart && idx < mainEnd) continue;
      if (internIdx < 0 || idx < internIdx) internIdx = idx;
    }
    if (internIdx >= 0) {
      const seen = new Set(results.map(r => `${r.time}|${r.company}|${r.position}`));
      for (const e of parseWorkExperienceFromResume(cleaned.slice(internIdx), true)) {
        const key = `${e.time}|${e.company}|${e.position}`;
        if (!seen.has(key)) { results.push(e); seen.add(key); }
      }
    }
  }

  // 中文标题下没解析出东西（中英混排、标题翻译过）时再试英文解析
  if (!results.some(r => !r.embedded)) {
    const seen = new Set(results.map(r => `${r.time}|${r.company}|${r.position}`));
    for (const e of parseEnglishWorkExperience(cleaned)) {
      const key = `${e.time}|${e.company}|${e.position}`;
      if (!seen.has(key)) { results.push(e); seen.add(key); }
    }
  }

  return sortWorkByRecency(results);
}

/**
 * 把超长无换行的教育经历段落切成多个短窗口，每个窗口以学校名为锚点。
 * 无换行长文本形如：'XX大学工业工程硕士 2025-2027 211院校QS世界大学排名TOP500YY学院机械设计制造及其自动化本科 2017-2021'
 * 以每个学校名为起点，截取到下一个学校名（或段落尾）前，得到一个独立的候选教育条目。
 */
function splitEduLongLine(line, TIME_RANGE_RE, SCHOOL_RE) {
  const globalRE = new RegExp(SCHOOL_RE.source, 'g');
  const anchors = [];
  let m;
  while ((m = globalRE.exec(line)) !== null) {
    const afterChar = line[m.index + m[0].length] || '';
    if (afterChar === '生') continue; // 'XX大学生/高中生/中学生' 是身份称谓或竞赛名，不是学校名
    // 过滤 'QS世界大学排名' 这类把"世界大学"当学校名的噪音：学校名前面紧邻 QS/排名 等标识
    const before = line.slice(Math.max(0, m.index - 8), m.index);
    // 只跳过「QS世界大学/排名」这类噪音锚点本身（其后的真实校名不受影响）。
    // 例：'QS世界大学排名TOP500XX师范大学' → '世界大学' 是噪音应跳过，
    // 但紧跟其后的 'XX师范大学' 前面是 '500' 数字，不算噪音，必须保留。
    if (/QS\s*(?:世界|亚洲|地区)?大学|世界大学排名|院校等级|院校级/.test(before + m[0])) continue;
    // 只保留「学校名后跟学历关键词 或 时间区间」的锚点
    const after = line.slice(m.index + m[0].length, m.index + m[0].length + 20);
    const hasDegreeAfter = DEGREE_EXTRACT_KEYS.some(d => after.includes(d));
    const hasTimeAfter = TIME_RANGE_RE.test(after);
    if (!hasDegreeAfter && !hasTimeAfter) continue;
    // 贪婪匹配可能把校名前的主修课程/经历内容吞进来（如"文化活动与会展策划XX大学"），
    // 校名起点修正为串内最后一个「XX大学/学院」出现的位置，保证窗口从真实校名开始。
    const lastIdx = m[1].lastIndexOf(line.match(/[一-龥]{2,}(?:大学|学院)$/) ? m[1].match(/([一-龥]{2,}(?:大学|学院))$/)[1] : '');
    const schoolStart = m.index + m[0].length - m[1].length; // match 串起点
    const realStart = schoolStart + (m[1].match(/([一-龥]{2,}(?:大学|学院))$/) ? m[1].length - m[1].match(/([一-龥]{2,}(?:大学|学院))$/)[1].length : 0);
    // 切窗边界用所有「大学/学院/学校」匹配（含噪音如"世界大学"），保证窗口短小不粘连；
    // 噪音条目在 parseEduLine 内通过 QS/排名/无学历词时间 过滤掉。
    anchors.push({ start: m.index, len: m[0].length });
  }
  if (anchors.length === 0) return [line];

  const windows = [];
  let prevEnd = 0; // 前一锚点结束位置，避免窗口重叠把前一校名尾部残余带进来
  for (let i = 0; i < anchors.length; i++) {
    const start = Math.max(prevEnd, anchors[i].start - 20); // 学校名前留一点上下文，但不越过前一锚点
    // 末尾取：下一个学校名前，或本学校名 + 时间区间 + 一小段尾巴
    let end;
    if (i + 1 < anchors.length) {
      end = anchors[i + 1].start;
    } else {
      // 最后一个学校名：取到时间区间结束后约 30 字符（学历信息通常在时间区间附近）
      const seg = line.slice(anchors[i].start);
      const tm = seg.match(TIME_RANGE_RE);
      end = tm ? anchors[i].start + tm.index + tm[0].length + 30 : line.length;
    }
    const win = line.slice(start, end).trim();
    if (win.length > 4 && win.length <= 300) windows.push(win);
    prevEnd = end;
  }
  return windows;
}

function parseEduLine(line, TIME_RANGE_RE, SCHOOL_RE) {
  const t = line.trim();
  if (!t || t.length < 5 || t.length > 200) return null;

  // 行内须含学历关键词；或（学校名 + 4位年份区间）。
  // OCR 教育条目常见 '学校 | 专业 YYYY - YYYY'，行内未必带学历词（学历在正文其他位置）。
  const hasDegree = DEGREE_EXTRACT_KEYS.some(d => t.includes(d));
  if (!hasDegree) {
    if (!t.match(SCHOOL_RE)) return null;
    if (!TIME_RANGE_RE.test(t)) return null;
  }

  const cleanedLine = t.replace(/^(?:办|色|刺|RN|R |esy |h s |nme|[^一-龥])+/g, '');

  const eduPos = cleanedLine.indexOf('教育经历');
  const searchArea = eduPos >= 0 ? cleanedLine.substring(eduPos + 4) : cleanedLine;

  // 找行中所有学校名，每个学校名生成一条记录
  const globalRE = new RegExp(SCHOOL_RE.source, 'g');
  const NOISE_PREFIXES = ['佛', '岑', '志', '心', '办', '策划'];
  const noiseWords = ['荣誉', '奖学金', '优秀', '共建', '获荣', '一等', '二等', '院校'];
  const entries = [];
  let match;

  while ((match = globalRE.exec(searchArea)) !== null) {
    let schoolName = match[1];

    // 'XX大学生/高中生/中学生' 是身份称谓或竞赛名（如"广西高校大学生翻译大赛"），不是学校名
    const afterChar = searchArea[match.index + match[0].length] || '';
    if (afterChar === '生') continue;
    // 组织名后缀：'XX大学研究生会/学生会/校友会/团委' 是学生组织，不是学历教育。
    // '广西大学公共管理学院研究生会' → 校名后紧跟 '研究生会'，'研究生' 是组织名的一部分，不是学历词。
    const afterOrg = searchArea.slice(match.index + match[0].length, match.index + match[0].length + 4);
    if (/^(研究生会|学生会|校友会|团委|党支部|研究生处)/.test(afterOrg)) continue;

    // 'QS世界大学排名' 等把"世界大学/XX大学"当学校名的噪音：学校名前面紧邻 QS/排名 等标识
    // 只跳过噪音锚点本身（如 '世界大学'），不误杀紧跟其后的真实校名：
    // 'QS世界大学排名TOP500XX师范大学' 中 'XX师范大学' 前是 '500' 数字，不是噪音。
    const beforeSchool = searchArea.slice(Math.max(0, match.index - 8), match.index);
    if (/QS\s*(?:世界|亚洲|地区)?大学|世界大学排名|院校等级|院校级/.test(beforeSchool + schoolName)) continue;

    // 取学校名附近上下文
    const schoolIdx = searchArea.indexOf(schoolName);
    const contextStart = Math.max(0, schoolIdx - 30);
    const contextEnd = Math.min(searchArea.length, schoolIdx + schoolName.length + 60);
    const context = searchArea.substring(contextStart, contextEnd);

    // 学历关键词或年份区间必须紧贴学校名之后（20字符内）。
    // 真实教育条目形如 'XX大学工业工程硕士 2025-2027'/'YY大学美术学本科 2021-2025'，
    // 学历词和时间都在学校名紧后；而'曾任学校招生办学生代表，支持学校本科...'里"本科"距学校名很远，
    // 不该构成教育条目。
    const afterSchool = searchArea.slice(schoolIdx + schoolName.length, schoolIdx + schoolName.length + 20);
    const degree = DEGREE_EXTRACT_KEYS.find(d => afterSchool.includes(d));
    // 时间区间可能在专业名之后较远处（如 '劳动与社会保障本科 2023 - 2027'），
    // 20字符截断会把年份尾部切掉（'2023 - 2'），导致 time 缺失。
    // 改为在 context（学校名后 60 字符）内找时间区间；degree 仍用紧邻 20 字符判断。
    const afterWide = searchArea.slice(schoolIdx + schoolName.length, Math.min(searchArea.length, schoolIdx + schoolName.length + 60));
    const tm = afterWide.match(TIME_RANGE_RE);
    // 无学历词且无紧邻时间区间的学校名不算教育条目（过滤社团/活动/经历里提到的学校名）
    if (!degree && !tm) continue;
    // '曾任学校招生办学生代表，支持学校本科...'里"曾任学校/支持学校"不是学校名。
    // 以"学校"结尾的校名（如"XX外国语学校"）合法，但若没有时间区间且degree靠"本科"等远距词，
    // 多为"支持学校本科招生"这类非教育表述，丢弃。
    if (/学校$/.test(schoolName) && !tm) continue;

    // OCR噪声前缀：'策划XX大学'→'XX大学'（主修课程内容"文化活动与会展策划"粘上了校名）
    for (const noise of NOISE_PREFIXES) {
      if (schoolName.startsWith(noise) && schoolName.length > 4) {
        const stripped = schoolName.slice(noise.length);
        if (stripped.length >= 4 && /^[一-龥]{2,}(?:大学|学院)$/.test(stripped)) {
          schoolName = stripped; break;
        }
      }
    }
    if (schoolName.length > 6) {
      // 贪婪匹配可能把校名前的描述性内容吞进来（如"文化活动与会展策划XX大学"、
      // "审计职业道德等YY工业大学"）。正常长校名（"XX农业大学"）不含这些噪音词，
      // 只在匹配串含噪音词时，取最后一个噪音词之后的合法校名子串。
      // 用 lastIndexOf 逐个噪音词取最靠后的结束位置，避免 matchAll 因「曾任/任职」等
      // 重叠词只匹配第一个、丢掉后面的真实校名。
      const NOISE_WORDS = ['策划','曾任','支持','荣誉','经历','课程','描述','职业道德','专业排名','主修','在校','任职','负责','参与','协助','主管','运营','从事','等','暨','期间','就读','就职',
        // 主修课程内容粘上校名的长词（'数据库原理与应用XX师范学院'→'XX师范学院'）。
        // 用长词避免误伤真实校名（如"XX农业大学"不含这些长词）。
        '数据库原理','机器学习','数据分析','数据挖掘','与应用','心理测评','与测评','原理','测评','统计学','测量','咨询','建模','管理科学','研究','人工智能',
        // 平台前缀标签（'新就业形态劳动者XX学院'→'XX学院'）
        '新就业形态劳动者'];
      let lastNoiseEnd = -1;
      for (const w of NOISE_WORDS) {
        const idx = schoolName.lastIndexOf(w);
        if (idx >= 0) lastNoiseEnd = Math.max(lastNoiseEnd, idx + w.length);
      }
      if (lastNoiseEnd >= 0) {
        // '文化活动与会展策划XX大学'→尾'XX大学'；剥掉开头连接字（于/在/就/等）：
        // '曾任职于YY理工大学'→'YY理工大学'
        let candidate = schoolName.slice(lastNoiseEnd).replace(/^[于在就其的等暨、]+/, '');
        // 只接受"2字以上汉字 + 大学/学院/学校/研究所"的合法校名，
        // 否则保留原值（防 'XX大学'→'X大学' 这种误剥）。
        if (/^[一-龥]{2,}(?:大学|学院|学校|研究所)$/.test(candidate)) schoolName = candidate;
      }
      // 无噪音词但超长：校名后粘了院系名（'XX农业大学经济管理学院'）。
      // 取「第一个大学」之后、以学院/学校/研究所结尾的段作院系后缀剥离，只留主校名。
      // 只剥后缀段 ≤12 字、且整串确以院系后缀收尾的（防误伤"大学附属中学"这类校名，
      // 中学不在后缀列表里，自然不剥；'数据库原理与应用XX师范学院' 已由 NOISE_WORDS 处理）。
      if (schoolName.length > 10) {
        const m = schoolName.match(/^(.+?大学)(?:[一-龥]{1,12}(?:学院|学校|研究所))$/);
        if (m && m[1].length >= 4) schoolName = m[1];
      }
    }
    // 'XX大学附属中学/附属高中' 是中学全名的一部分，不是专业：
    // 'XX大学附属中学高中' → SCHOOL_RE 只匹配到 'XX大学'，'附属中学' 会被误当专业。
    // 把紧贴校名后的 '附属+中学/学校' 续名并入校名（'附属' 前无空格才合并，防误伤真专业）。
    // 中间段用惰性匹配取最短（'附属中学高中' → 只并入 '附属中学'，不吃掉紧跟的学历词 '高中'）。
    const affix = afterSchool.match(/^附属[一-龥]{0,8}?(?:中学|初中|高中|学校)/);
    if (affix) schoolName += affix[0];
    if (noiseWords.some(w => schoolName.includes(w))) continue;

    let major = '';
    const sIdx = context.indexOf(schoolName);
    if (degree) {
      const dIdx = context.indexOf(degree);
      if (sIdx >= 0 && dIdx > sIdx) {
        let mt = context.substring(sIdx + schoolName.length, dIdx).trim();
        mt = mt.replace(/^[,，、|\s]+/, '').replace(/[,，、|\s]+$/, '').replace(/[“”"]/g, '');
        // 「学校(国家统招)本科专业时间」这种写法：学历前的括号是招生类型注释、不是专业，
        // 专业在学历之后、时间之前，改取那一段
        if (/^[（(][^）)]*[）)]$/.test(mt) && /统招|全日制|非全日制|定向|委培|专升本/.test(mt)) {
          const endIdx = tm ? context.indexOf(tm[0], dIdx) : context.length;
          const afterDegree = context.substring(dIdx + degree.length, endIdx >= 0 ? endIdx : context.length);
          mt = afterDegree.replace(/^[,，、|\s]+/, '').replace(/[,，、|\s]+$/, '').replace(/[“”"|｜]/g, '').trim();
        }
        if (mt && mt.length < 60) major = mt;
      }
    } else if (tm) {
      // 无学历关键词：取学校名到时间区间之间的文本作为专业
      // 'XX大学 | 国际中文教育 2024 - 2027' → 国际中文教育
      const tIdx = context.indexOf(tm[0]);
      if (sIdx >= 0 && tIdx > sIdx) {
        let mt = context.substring(sIdx + schoolName.length, tIdx).trim();
        mt = mt.replace(/^[,，、|\s·]+/, '').replace(/[,，、|\s·….…]+$/, '').replace(/[“”"|]+/g, '').replace(/\.{2,}|…+/g, '');
        if (mt && mt.length < 60) major = mt;
      }
    }

    const normalizedDegree = degree ? normalizeDegreeWord(degree) : '';
    const normTime = tm ? ((findEduTime(tm[0]) || {}).time || tm[0].trim()) : '';
    entries.push({ time: normTime, school: schoolName, major, degree: normalizedDegree });
  }

  return entries.length > 0 ? entries : null;
}

function dedupeEduResults(results) {
  // OCR常见错字纠正
  const OCR_CORRECTIONS = [
    ['碑腕', ''], ['碑胺', ''], ['碑腐', ''], ['春学院', '科学院'],
    ['时学院', '科学院'], ['拼泓', '指挥'], ['州拼泓', '州指挥'],
    ['R 其', '及其'], ['R其', '及其'], ['友其', '及其'],
    ['基尿', '基层'], ['春南', '暨南'],
    ['咤昏', '暨'],
    ['万程', '工程'], ['万喜理万', '万隆理工'],
    ['深圭', '深圳'], ['研完生', '研究生'],
    ['北京理工学院', '北京理工大学'],
  ];
  for (const entry of results) {
    for (const [wrong, right] of OCR_CORRECTIONS) {
      if (entry.school) entry.school = entry.school.split(wrong).join(right);
      if (entry.major) entry.major = entry.major.split(wrong).join(right);
    }
    if (entry.school) entry.school = entry.school.replace(/^中国中国/, '中国科学院').trim();
  }

  const final = [];
  for (const r of results) {
    let isDup = false;
    for (const existing of final) {
      if (existing.degree !== r.degree) continue;
      if (existing.school.includes(r.school) || r.school.includes(existing.school) || (existing.school.length >= 4 && r.school.length >= 4 && existing.school.substring(0,3) === r.school.substring(0,3))) {
        isDup = true;
        if (r.school.length < existing.school.length) {
          existing.school = r.school;
          if (r.time && !existing.time) existing.time = r.time;
          if (r.major && !existing.major) existing.major = r.major;
        }
        break;
      }
    }
    if (!isDup) final.push({ ...r });
  }
  // 最高学历排最前（层次分见 scripts/degree.mjs；认不出学历的排最后）
  final.sort((a, b) => degreeRank(b.degree) - degreeRank(a.degree));
  return final;
}

