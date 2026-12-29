// electron/resume-importer.mjs — 上传的简历文件 → 纯文本 + 候选人结构化字段（主进程内运行）。
//
// 支持的格式：
//   PDF    有文字层直接取文本；扫描件 / 纯图片 PDF 渲染成图后走 OCR
//   DOCX   mammoth 提取正文
//   DOC    word-extractor 尽力而为；读不出来时提示另存为 PDF/DOCX
//   TXT/MD 按 UTF-8 读，不是 UTF-8 就按 GBK 解
//   图片   tesseract.js（chi_sim，语言包在 ocr-lang/）整图识别
import { readFileSync, statSync } from 'node:fs';
import { basename, extname, resolve } from 'node:path';
import { UNPACKED_ROOT, termLog, decodeBuffer } from './util.mjs';
import { parseEducationFromResume, parseWorkExperienceFromResume, stripResumeNoise } from '../scripts/resume-parse.mjs';
import { degreeRank, normalizeDegreeWord, DEGREE_EXTRACT_KEYS } from '../scripts/degree.mjs';

export const SUPPORTED_EXTENSIONS = ['.pdf', '.docx', '.doc', '.txt', '.md', '.png', '.jpg', '.jpeg', '.bmp', '.webp'];
const IMAGE_EXTS = new Set(['.png', '.jpg', '.jpeg', '.bmp', '.webp']);
const TEXT_EXTS = new Set(['.txt', '.md']);
const MAX_FILE_BYTES = 50 * 1024 * 1024;
// 文字层少于这么多非空白字符就当作扫描件，改走整页 OCR
const MIN_PDF_TEXT_CHARS = 40;
// 扫描件 OCR 最多处理这么多页，防超长文件把主进程拖死
const MAX_OCR_PAGES = 10;
const PDF_OCR_SCALE = 2;

export const isSupportedResumeFile = (filePath) => SUPPORTED_EXTENSIONS.includes(extname(filePath).toLowerCase());

// ===== 文本清洗 =====
export function cleanResumeText(raw) {
  return stripResumeNoise(
    String(raw || '')
      .replace(/\r\n?/g, '\n')
      .replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F\u200B-\u200D\uFEFF]/g, '')
      .replace(/\u00A0/g, ' ')
  )
    .replace(/[ \t]+\n/g, '\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

// ===== OCR（tesseract.js，按需创建 worker 复用） =====
let ocrWorkerPromise = null;

async function getOcrWorker() {
  if (!ocrWorkerPromise) {
    ocrWorkerPromise = (async () => {
      const mod = await import('tesseract.js');
      const createWorker = mod.createWorker || mod.default?.createWorker;
      const langPath = resolve(UNPACKED_ROOT, 'ocr-lang');
      // 语言包是未压缩的 .traineddata（ocr-lang/chi_sim.traineddata），所以 gzip 关掉、不落缓存
      return createWorker('chi_sim', 1, { langPath, gzip: false, cacheMethod: 'none' });
    })();
    ocrWorkerPromise.catch(() => { ocrWorkerPromise = null; });
  }
  return ocrWorkerPromise;
}

export async function recognizeImage(image) {
  const worker = await getOcrWorker();
  const { data } = await worker.recognize(image);
  return data?.text || '';
}

export async function terminateOcrWorker() {
  const p = ocrWorkerPromise;
  ocrWorkerPromise = null;
  if (!p) return;
  try {
    const worker = await p;
    await worker.terminate();
  } catch {}
}

// ===== PDF =====
let canvasLibPromise = null;
async function getCanvasLib() {
  if (!canvasLibPromise) {
    canvasLibPromise = import('@napi-rs/canvas').then((lib) => {
      // pdfjs 渲染页面前需要这几个浏览器全局对象；@napi-rs/canvas 自带同名实现
      globalThis.DOMMatrix ??= lib.DOMMatrix;
      globalThis.ImageData ??= lib.ImageData;
      globalThis.Path2D ??= lib.Path2D;
      return lib;
    });
  }
  return canvasLibPromise;
}

let pdfjsPromise = null;
function getPdfjs() {
  if (!pdfjsPromise) pdfjsPromise = import('pdfjs-dist/legacy/build/pdf.mjs');
  return pdfjsPromise;
}

async function openPdf(buf) {
  const pdfjs = await getPdfjs();
  const opts = {
    data: new Uint8Array(buf),
    // CMap 与标准字体从本地 node_modules 读（打包后在 app.asar.unpacked），不联网
    cMapUrl: resolve(UNPACKED_ROOT, 'node_modules', 'pdfjs-dist', 'cmaps') + '/',
    cMapPacked: true,
    standardFontDataUrl: resolve(UNPACKED_ROOT, 'node_modules', 'pdfjs-dist', 'standard_fonts') + '/',
    useSystemFonts: true,
    disableFontFace: true,
    isEvalSupported: false,
    verbosity: 0,
  };
  return pdfjs.getDocument(opts).promise;
}

const isAsciiWordChar = (ch) => /[A-Za-z0-9]/.test(ch || '');

// 按 y 坐标把文字块拼成行：比直接 join('') 更接近原排版，教育/工作经历解析都靠行结构
function assemblePdfPageText(content) {
  const items = [];
  for (const item of content.items || []) {
    if (typeof item.str !== 'string' || !item.str.trim()) continue;
    items.push({ str: item.str, x: item.transform[4], y: item.transform[5] });
  }
  items.sort((a, b) => (Math.abs(b.y - a.y) > 3 ? b.y - a.y : a.x - b.x));
  const rows = [];
  for (const item of items) {
    const row = rows[rows.length - 1];
    if (row && Math.abs(row.y - item.y) <= 3) row.items.push(item);
    else rows.push({ y: item.y, items: [item] });
  }
  const lines = [];
  for (const row of rows) {
    row.items.sort((a, b) => a.x - b.x);
    let line = '';
    for (const it of row.items) {
      const prev = line[line.length - 1];
      if (line && isAsciiWordChar(prev) && isAsciiWordChar(it.str[0])) line += ' ';
      line += it.str;
    }
    const trimmed = line.replace(/\s+/g, ' ').trim();
    if (trimmed) lines.push(trimmed);
  }
  return lines.join('\n');
}

async function extractPdfText(doc) {
  const pages = [];
  for (let p = 1; p <= doc.numPages; p++) {
    const page = await doc.getPage(p);
    const content = await page.getTextContent();
    pages.push(assemblePdfPageText(content));
    page.cleanup();
  }
  return pages.join('\n\n');
}

async function ocrPdfPages(doc) {
  const { createCanvas } = await getCanvasLib();
  const texts = [];
  const pageCount = Math.min(doc.numPages, MAX_OCR_PAGES);
  for (let p = 1; p <= pageCount; p++) {
    const page = await doc.getPage(p);
    const viewport = page.getViewport({ scale: PDF_OCR_SCALE });
    const canvas = createCanvas(Math.ceil(viewport.width), Math.ceil(viewport.height));
    const ctx = canvas.getContext('2d');
    await page.render({ canvasContext: ctx, viewport, canvas }).promise;
    const png = canvas.toBuffer('image/png');
    const text = await recognizeImage(png);
    if (text.trim()) texts.push(text);
    page.cleanup();
  }
  if (doc.numPages > pageCount) {
    termLog(`[解析] PDF 共 ${doc.numPages} 页，扫描件 OCR 只处理了前 ${pageCount} 页`, 'stderr');
  }
  return texts.join('\n\n');
}

async function extractFromPdf(filePath) {
  const buf = readFileSync(filePath);
  let doc;
  try {
    doc = await openPdf(buf);
  } catch (err) {
    throw new Error(`PDF 文件无法打开（可能已损坏或加密）：${err.message}`);
  }
  try {
    const text = cleanResumeText(await extractPdfText(doc));
    if (text.replace(/\s/g, '').length >= MIN_PDF_TEXT_CHARS) {
      return { text, method: 'pdf-text' };
    }
    // 文字层几乎没有 → 扫描件 / 纯图片 PDF，渲染页面走 OCR
    termLog(`[解析] PDF 无明显文字层，改走页面 OCR：${basename(filePath)}`);
    return { text: cleanResumeText(await ocrPdfPages(doc)), method: 'pdf-ocr' };
  } finally {
    try { await doc.destroy(); } catch {}
  }
}

// ===== 各格式入口 =====
async function extractFromDocx(filePath) {
  const mod = await import('mammoth');
  const mammoth = mod.default || mod;
  const result = await mammoth.extractRawText({ path: filePath });
  return { text: cleanResumeText(result.value || ''), method: 'docx' };
}

async function extractFromDoc(filePath) {
  try {
    const mod = await import('word-extractor');
    const WordExtractor = mod.default || mod.WordExtractor || mod;
    const extractor = new WordExtractor();
    const doc = await extractor.extract(filePath);
    const text = cleanResumeText(doc.getBody() || '');
    if (text.replace(/\s/g, '').length < 10) throw new Error('内容为空');
    return { text, method: 'doc' };
  } catch (err) {
    throw new Error(`无法读取 .doc 文件（请用 Word 另存为 PDF 或 DOCX 后重试）：${err.message}`);
  }
}

async function extractFromTextFile(filePath) {
  const buf = readFileSync(filePath);
  return { text: cleanResumeText(decodeBuffer(buf)), method: 'text' };
}

async function extractFromImage(filePath) {
  const buf = readFileSync(filePath);
  return { text: cleanResumeText(await recognizeImage(buf)), method: 'image-ocr' };
}

async function extractTextFromFile(filePath, ext) {
  if (ext === '.pdf') return extractFromPdf(filePath);
  if (ext === '.docx') return extractFromDocx(filePath);
  if (ext === '.doc') return extractFromDoc(filePath);
  if (TEXT_EXTS.has(ext)) return extractFromTextFile(filePath);
  if (IMAGE_EXTS.has(ext)) return extractFromImage(filePath);
  throw new Error(`不支持的文件格式：${ext || '无扩展名'}`);
}

// ===== 姓名 / 基础信息推断 =====
// 学历词统一取 scripts/degree.mjs 的单一数据源（含 OCR 错字）
const DEGREE_SRC = DEGREE_EXTRACT_KEYS.join('|');

// 岗位 / 职能词：既用来判断候选词不像姓名，也从文件名里切掉岗位信息
const ROLE_WORDS = [
  '高级', '资深', '初级', '中级', '产品', '运营', '经理', '工程师', '设计', '开发', '研发', '算法',
  '测试', '销售', '专员', '助理', '主管', '总监', '顾问', '分析', '架构', '全栈', '前端', '后端', '岗位', '职位',
];

// 单独成行时不是姓名的短词：小节标题、状态、个人信息字段、常见城市
const NAME_STOP_WORDS = new Set([
  '个人简历', '求职简历', '简历', '基本信息', '个人信息', '联系方式',
  '教育经历', '教育背景', '工作经历', '工作经验', '项目经历', '项目经验', '校园经历', '实习经历', '实习经验',
  '实践经历', '专业技能', '专业能力', '个人优势', '核心优势', '个人评价', '自我评价', '自我描述', '个人总结', '个人简介',
  '兴趣爱好', '获奖经历', '获奖情况', '荣誉奖项', '资格证书', '语言能力', '求职意向', '求职优势', '期望岗位',
  '期望薪资', '期望城市', '目标岗位', '意向岗位', '应聘岗位', '主修课程', '在校经历', '研究方向', '论文发表',
  '科研经历', '竞赛经历', '工作技能', '技能特长', '简历编号', '更新时间', '政治面貌',
  '姓名', '年龄', '性别', '电话', '手机', '邮箱', '出生', '学历', '证书', '期望',
  ...DEGREE_EXTRACT_KEYS,
  '在读', '应届', '应届生', '应届毕业生', '毕业生', '实习生', '实习', '男', '女', '未婚', '已婚', '党员', '团员',
  '群众', '汉族', '民族', '中共党员', '共青团员', '预备党员', '城市', '地址', '身高', '体重', '籍贯',
  '求职', '应聘', '个人', '简介', '说明', '我的优势', '个人特长', '核心能力', '竞争优势', '统招', '全日制',
  '非全日制', '留学生', '海归', '校招', '社招', '秋招', '春招', '离职', '在职', '求职中', '找工作',
  // 常见城市名：单独成行时不是姓名
  '北京', '上海', '天津', '重庆', '广州', '深圳', '杭州', '南京', '苏州', '成都', '武汉', '西安', '郑州', '长沙',
  '青岛', '济南', '合肥', '厦门', '福州', '宁波', '无锡', '佛山', '东莞', '珠海', '中山', '惠州', '大连', '沈阳',
  '哈尔滨', '长春', '石家庄', '太原', '昆明', '贵阳', '南宁', '海口', '兰州', '银川', '西宁', '乌鲁木齐', '呼和浩特',
  '香港', '澳门', '台北',
]);

// 明显是岗位 / 机构 / 学科的短词，不当姓名（行首推断与文件名切词共用）
const NOT_NAME_RE = new RegExp([
  ...ROLE_WORDS,
  '实习', '简历', '求职', '应聘', '校招', '社招', '应届', '毕业', '大学', '学院', '学校', '公司', '集团', '科技',
  '有限', DEGREE_SRC, '信息', '管理', '技术', '项目', '工作', '经验', '能力', '优势', '评价', '经历', '背景',
  '教育', '联系', '方式', '个人', '基本', '意向', '期望', '电子', '手机', '邮件', '号码', '地址', '微信', '邮箱', '电话',
].join('|'));
const JOB_NOISE_RE = new RegExp(ROLE_WORDS.join('|'), 'g');
const FILE_NOISE_RE = /(简历|求职|应聘|校招|社招|应届|毕业|实习|resume|curriculum vitae|cv)/ig;

// 姓名后面紧跟这些字样时，说明这一行就是「姓名 + 求职意向 / 联系方式 / 职位」的抬头
// （BOSS 等导出常见：「曹宸熙求职意向：AI产品经理」「郭凌宜鑫AI产品经理」「张三 | 男 | 22岁」）
const NAME_FIELD_SRC = `求职|意向|应聘|目标岗位|期望|电话|手机|联系|邮箱|e-?mail|出生|年龄|性别|男|女|岁|学历|${DEGREE_SRC}|党员|团员|应届|工作年限|1[3-9]\\d{9}|[A-Za-z]+(?:产品|经理|工程师|运营|销售|研发|测试|设计|开发|实习|管培)`;
// 标点分隔符后必须紧跟已知字段（或手机号 / 年份），避免「问题，并解决…」被误判成「姓名，」
const NAME_SEP_SRC = `[｜|/·•,，；;](?:\\s*(?:${NAME_FIELD_SRC}|\\d{2}\\s*岁|\\d{4}))`;
const NAME_AFTER_SRC = `${NAME_FIELD_SRC}|${NAME_SEP_SRC}`;
const NAME_AFTER_RE = new RegExp(`^(?:${NAME_AFTER_SRC})`, 'i');
const NAME_PREFIX_RE = new RegExp(`^([\\u4e00-\\u9fa5·]{2,4}?)(?=\\s*(?:${NAME_AFTER_SRC}))`, 'i');
// 「姓名：张三」标签行：值到这些字段 / 分隔符为止
const LABELED_NAME_RE = new RegExp(`姓\\s*名\\s*[：:]\\s*([\\u4e00-\\u9fa5·\\s]{2,10}?)(?=\\s*(?:${NAME_AFTER_SRC}|民族|籍贯|政治面貌|毕业)|\\s*$)`, 'm');

function cleanNameCandidate(raw) {
  const name = String(raw || '').replace(/\s+/g, '');
  const hanCount = name.replace(/[^\u4e00-\u9fa5]/g, '').length;
  // 中文姓名一般 2~4 字；带间隔号的少数民族姓名放宽到 8 个汉字
  const valid = /^[\u4e00-\u9fa5]{2,4}$/.test(name)
    || (name.includes('·') && /^[\u4e00-\u9fa5·]{2,10}$/.test(name) && hanCount >= 2 && hanCount <= 8);
  if (!valid || NAME_STOP_WORDS.has(name) || NOT_NAME_RE.test(name)) return '';
  return name;
}

// 去掉哈希串、分隔符、纯英文行等，留下可能写着姓名的文本行（最多取 limit 行）
function meaningfulLines(text, limit = 20) {
  const lines = [];
  for (const raw of text.split('\n')) {
    const line = raw.trim();
    if (!line || !/[\u4e00-\u9fa5]/.test(line)) continue;
    lines.push(line);
    if (lines.length >= limit) break;
  }
  return lines;
}

// 「姓名：张三」标签最可靠；兼容「姓 名：张 三」与后面同一行跟着电话等字段
function extractLabeledName(text) {
  const m = text.match(LABELED_NAME_RE);
  return m ? cleanNameCandidate(m[1]) : '';
}

function extractNameFromText(lines) {
  const head = lines.slice(0, 12);
  // ① 行首姓名 + 求职意向 / 联系方式等（先扫全部行，避免被更靠前的城市、学校短行抢走）
  for (const line of head) {
    const m = line.match(NAME_PREFIX_RE);
    if (!m) continue;
    const n = cleanNameCandidate(m[1]);
    if (n) return n;
  }
  // ② 姓名单独占一行（Word / PDF 抬头常见）
  for (const line of head) {
    const n = cleanNameCandidate(line);
    if (n) return n;
  }
  return '';
}

const baseNameOf = (fileName) => fileName.replace(/\.[^.]+$/, '').trim();

function nameCandidatesIn(segment) {
  const cleaned = segment.replace(FILE_NOISE_RE, ' ').replace(JOB_NOISE_RE, ' ');
  // 先切出连续汉字片段再过滤，避免长串把姓名和岗位粘在一起
  return [...cleaned.matchAll(/[\u4e00-\u9fa5·]{2,8}/g)]
    .map(m => cleanNameCandidate(m[0]))
    .filter(Boolean);
}

function extractFileNameNameCandidates(fileName) {
  const inner = [];
  const outer = baseNameOf(fileName).replace(/【[^】]*】|\[[^\]]*\]|［[^］]*］|（[^）]*）|\([^)]*\)/g, (m) => {
    inner.push(m.slice(1, -1));
    return ' ';
  });
  // 括号外（「…】曹宸熙 27年应届生」）优先于括号内（括号里多半是岗位 / 城市）
  return [...new Set([...nameCandidatesIn(outer), ...nameCandidatesIn(inner.join(' '))])];
}

// 文件名里切出的候选若正好是正文抬头的开头（单独成行 / 姓名 + 求职意向 / 姓名 + 英文职位），直接采用
function lineStartsWithName(line, name) {
  if (line === name) return true;
  if (!line.startsWith(name)) return false;
  return NAME_AFTER_RE.test(line.slice(name.length).replace(/^[\s｜|/·•,]+/, ''));
}

// 英文简历（文件名如「Ivan_高级产品经理_8年.pdf」）：取文件名里第一个像名字的英文词
const EN_NAME_FILE_BAD_RE = /^(?:resume|cv|curriculum|vitae|product|manager|engineer|senior|junior|lead|head|years?|yrs?|boss|pdf|docx?|data|ai|pm|bd|hr|qa|it)$/i;
const EN_NAME_LINE_BAD_RE = /\b(?:resume|curriculum|vitae|summary|profile|experience|education|skills?|contact|address|phone|email|linkedin|github|portfolio|engineer|manager|specialist|coordinator|developer|designer|analyst|consultant|director|lead|senior|junior|intern|assistant|product|project|marketing|operations|sales|finance|human|resources)\b/i;

function extractEnglishNameFromFileName(fileName) {
  const outer = baseNameOf(fileName).replace(/【[^】]*】|\[[^\]]*\]|［[^］]*］|（[^）]*）|\([^)]*\)/g, ' ');
  const tokens = outer.split(/[\s_\-–—|｜,，.]+/).map(t => t.trim()).filter(Boolean);
  const cands = tokens.filter(t => /^[A-Za-z][A-Za-z.'-]{1,20}$/.test(t) && !EN_NAME_FILE_BAD_RE.test(t));
  if (!cands.length) return '';
  const name = cands[0];
  return name.charAt(0).toUpperCase() + name.slice(1);
}

// 英文简历：抬头第一行通常是「First Last」姓名（如 Ivan Nagornyi / MATTEO GANGEMI）
function extractEnglishNameFromText(text) {
  const lines = stripResumeNoise(text).split('\n').map(l => l.trim()).filter(Boolean);
  for (const line of lines.slice(0, 12)) {
    if (line.length > 50 || /[@\d|｜·•,:;\/\\()（）\[\]{}<>]/.test(line)) continue;
    if (EN_NAME_LINE_BAD_RE.test(line)) continue;
    if (!/^[A-Za-zÀ-ÿ][A-Za-zÀ-ÿ.'’-]*(?:\s+[A-Za-zÀ-ÿ][A-Za-zÀ-ÿ.'’-]*){1,3}$/.test(line)) continue;
    const words = line.split(/\s+/);
    if (words.some(w => w.length > 20 || (w.length < 2 && !/^[A-Z]\.?$/.test(w)))) continue;
    if (line === line.toUpperCase()) {
      return words.map(w => w.charAt(0).toUpperCase() + w.slice(1).toLowerCase()).join(' ');
    }
    return line;
  }
  return '';
}

function extractName(text, fileName) {
  const labeled = extractLabeledName(text);
  if (labeled) return labeled;
  const lines = meaningfulLines(text, 20);
  const fileCands = extractFileNameNameCandidates(fileName);
  for (const cand of fileCands) {
    if (lines.some(l => lineStartsWithName(l, cand))) return cand;
  }
  return extractNameFromText(lines) || fileCands[0] || extractEnglishNameFromText(text)
    || extractEnglishNameFromFileName(fileName) || baseNameOf(fileName);
}

function extractAge(text) {
  const m = text.match(/(?:^|[^\d])(\d{2})\s*岁/) || text.match(/年龄\s*[：:]\s*(\d{2})(?!\d)/);
  if (!m) return '';
  const n = Number(m[1]);
  return n >= 16 && n <= 70 ? `${n}岁` : '';
}

function extractWorkYears(text) {
  const m = text.match(/(?:工作年限|工作经验|工作经历)\s*[：:]\s*(\d{1,2})\s*年/)
    || text.match(/(\d{1,2})\s*年(?:以上)?(?:工作)?经验/)
    || text.match(/工作\s*(\d{1,2})\s*年/)
    || text.match(/(\d{1,2})\+?\s*years?(?:\s+of)?\s+(?:relevant\s+|professional\s+|hands-on\s+)?experience/i);
  return m ? `${m[1]}年` : '';
}

// 教育经历只解析出一条且缺专业/学历时，从基本信息栏的「专业：」「学历：」标签补
function fillEducationFromLabels(educationExperience, text) {
  if (educationExperience.length !== 1) return educationExperience;
  const e = educationExperience[0];
  if (!e.major) {
    const m = text.match(/(?:所学)?专业\s*[：:]\s*([\u4e00-\u9fa5A-Za-z][\u4e00-\u9fa5A-Za-z0-9（）()·/\-]{1,25}?)(?=\s*(?:联系|电话|手机|邮箱|学历|学位|毕业|院校|学校|\n|$))/);
    if (m) e.major = m[1].trim();
  }
  if (!e.degree) {
    const m = text.match(/(?:最高)?学历\s*[：:]\s*([\u4e00-\u9fa5]{2,4})/);
    if (m) {
      const d = DEGREE_EXTRACT_KEYS.find(k => m[1].includes(k));
      if (d) e.degree = normalizeDegreeWord(d);
    }
  }
  return educationExperience;
}

// ===== 对外入口 =====
/**
 * 解析一份简历文件 → { text, method, candidate }
 * candidate：{ basicInfo, resumeText, educationExperience, workExperience, sourceFile, parseMethod }
 */
export async function parseResumeFile(filePath) {
  const fileName = basename(filePath);
  const ext = extname(filePath).toLowerCase();
  if (!SUPPORTED_EXTENSIONS.includes(ext)) {
    throw new Error(`不支持的文件格式：${ext || '无扩展名'}`);
  }
  let stat;
  try {
    stat = statSync(filePath);
  } catch {
    throw new Error('文件不存在或无法访问');
  }
  if (!stat.isFile()) throw new Error('不是文件');
  if (stat.size > MAX_FILE_BYTES) throw new Error('文件超过 50MB，无法处理');

  const { text, method } = await extractTextFromFile(filePath, ext);
  if (text.replace(/\s/g, '').length < 10) {
    throw IMAGE_EXTS.has(ext)
      ? new Error('图片中未识别出文字，请换一张更清晰的图片')
      : new Error('未能从文件中提取到文字内容');
  }

  const educationExperience = fillEducationFromLabels(parseEducationFromResume(text).map(e => ({
    time: e.time || '',
    school: e.school || '',
    major: e.major || '',
    degree: normalizeDegreeWord(e.degree || '') || e.degree || '',
  })), text);
  const workExperience = parseWorkExperienceFromResume(text).filter(w => !w.embedded).map(w => ({
    time: w.time || '',
    company: w.company || '',
    position: w.position || '',
  }));

  let highestDegree = '';
  for (const e of educationExperience) {
    if (e.degree && degreeRank(e.degree) > degreeRank(highestDegree)) highestDegree = e.degree;
  }
  const name = extractName(text, fileName);
  const basicInfo = {
    name,
    age: extractAge(text),
    workYears: extractWorkYears(text),
    education: highestDegree,
  };

  return {
    text,
    method,
    candidate: {
      basicInfo,
      resumeText: text,
      educationExperience,
      workExperience,
      sourceFile: fileName,
      parseMethod: method,
    },
  };
}
