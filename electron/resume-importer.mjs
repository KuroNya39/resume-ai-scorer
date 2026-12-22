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
import { parseEducationFromResume, parseWorkExperienceFromResume } from '../scripts/resume-parse.mjs';
import { degreeRank, normalizeDegreeWord } from '../scripts/degree.mjs';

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
  return String(raw || '')
    .replace(/\r\n?/g, '\n')
    .replace(/[\u200B-\u200D\uFEFF]/g, '')
    .replace(/\u00A0/g, ' ')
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
const SECTION_HEAD_RE = /^(个人简历|简历|基本信息|个人信息|求职意向|联系方式|教育经历|教育背景|工作经历|工作经验|项目经历|项目经验|专业技能|自我评价|实习经历|获奖经历|证书|语言能力|期望|求职|姓名|年龄|电话|手机|邮箱)/;

function extractNameFromText(text) {
  const m = text.match(/姓\s*名\s*[：:]\s*([\u4e00-\u9fa5·]{2,5})/);
  if (m) return m[1];
  const lines = text.split(/\r?\n/).map(l => l.trim()).filter(Boolean).slice(0, 8);
  for (const line of lines) {
    if (/^[\u4e00-\u9fa5·]{2,5}$/.test(line) && !SECTION_HEAD_RE.test(line)) return line;
  }
  return '';
}

function extractNameFromFileName(fileName) {
  const base = fileName.replace(/\.[^.]+$/, '').trim();
  const stripped = base
    .replace(/[（(][^）)]*[）)]/g, ' ')
    .replace(/(个人简历|简历|resume|cv)/ig, ' ');
  const tokens = stripped.split(/[\s_\-—–·.]+/).map(t => t.replace(/的$/, '')).filter(Boolean);
  const cand = tokens.find(t => /^[\u4e00-\u9fa5·]{2,4}$/.test(t) && !SECTION_HEAD_RE.test(t));
  return cand || '';
}

function extractAge(text) {
  const m = text.match(/(?:^|[^\d])(\d{2})\s*岁/);
  if (!m) return '';
  const n = Number(m[1]);
  return n >= 16 && n <= 70 ? `${n}岁` : '';
}

function extractWorkYears(text) {
  const m = text.match(/(?:工作年限|工作经验|工作经历)\s*[：:]\s*(\d{1,2})\s*年/)
    || text.match(/(\d{1,2})\s*年(?:以上)?(?:工作)?经验/);
  return m ? `${m[1]}年` : '';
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

  const educationExperience = parseEducationFromResume(text).map(e => ({
    time: e.time || '',
    school: e.school || '',
    major: e.major || '',
    degree: normalizeDegreeWord(e.degree || '') || e.degree || '',
  }));
  const workExperience = parseWorkExperienceFromResume(text).map(w => ({
    time: w.time || '',
    company: w.company || '',
    position: w.position || '',
  }));

  let highestDegree = '';
  for (const e of educationExperience) {
    if (e.degree && degreeRank(e.degree) > degreeRank(highestDegree)) highestDegree = e.degree;
  }
  const name = extractNameFromText(text) || extractNameFromFileName(fileName) || fileName.replace(/\.[^.]+$/, '');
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
