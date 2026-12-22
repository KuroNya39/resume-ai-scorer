// electron/resume-store.mjs — 当前批次的简历队列：添加 / 解析 / 改名 / 删除 / 预览（主进程内存）。
//
// 一份文件 = 一位候选人。文件一加进来就排队解析（串行：PDF 渲染与 OCR 都吃 CPU，
// 一份一份来，不跟 AI 评分抢资源）；每个状态变化都推一份完整列表给渲染进程。
import { statSync, readdirSync } from 'node:fs';
import { resolve, basename, extname } from 'node:path';
import { parseResumeFile, isSupportedResumeFile } from './resume-importer.mjs';
import { termLog } from './util.mjs';
import { sendResumeList } from './window.mjs';

const MAX_FILES = 500;
const SKIP_DIR_NAMES = new Set(['node_modules', '$RECYCLE.BIN', 'System Volume Information']);

const items = new Map(); // id -> item
let nextId = 1;
let queue = Promise.resolve(); // 串行解析链

function makeItem(filePath) {
  return {
    id: `r${nextId++}`,
    filePath,
    fileName: basename(filePath),
    status: 'parsing', // 'parsing' | 'ready' | 'error'
    error: '',
    candidate: null,
    customName: '',
  };
}

export function displayNameOf(item) {
  return item.customName || item.candidate?.basicInfo?.name || item.fileName.replace(/\.[^.]+$/, '');
}

function wireList() {
  return [...items.values()].map((it) => ({
    id: it.id,
    fileName: it.fileName,
    status: it.status,
    error: it.error,
    name: displayNameOf(it),
    customName: it.customName,
    charCount: it.candidate?.resumeText?.length || 0,
    parseMethod: it.candidate?.parseMethod || '',
  }));
}

function pushList() {
  sendResumeList(wireList());
}

// 递归收集文件夹里的简历文件（跳过隐藏目录与常见的系统/依赖目录）
function collectFiles(root, out, depth = 0) {
  if (depth > 6 || out.length >= MAX_FILES) return;
  let entries;
  try {
    entries = readdirSync(root, { withFileTypes: true });
  } catch {
    return;
  }
  for (const entry of entries) {
    if (out.length >= MAX_FILES) return;
    if (entry.name.startsWith('.') || SKIP_DIR_NAMES.has(entry.name)) continue;
    const full = resolve(root, entry.name);
    if (entry.isDirectory()) collectFiles(full, out, depth + 1);
    else if (entry.isFile() && isSupportedResumeFile(full)) out.push(full);
  }
}

async function parseItem(item) {
  if (!items.has(item.id)) return;
  try {
    const { candidate } = await parseResumeFile(item.filePath);
    if (!items.has(item.id)) return;
    item.candidate = candidate;
    item.status = 'ready';
    item.error = '';
    termLog(`[简历] 解析成功：${item.fileName}（${candidate.resumeText.length} 字，${candidate.parseMethod}）`);
  } catch (err) {
    if (!items.has(item.id)) return;
    item.status = 'error';
    item.error = err?.message || '解析失败';
    termLog(`[简历] 解析失败：${item.fileName} —— ${item.error}`, 'stderr');
  }
  pushList();
}

/**
 * 添加一批路径（文件或文件夹，来自文件选择、文件夹选择或拖拽）。
 * 返回 { added, skipped }：added 是新加入队列的份数，skipped 是重复/非法的份数。
 */
export function addResumePaths(paths) {
  const existing = new Set([...items.values()].map((it) => resolve(it.filePath).toLowerCase()));
  const toAdd = [];
  let skipped = 0;

  for (const p of Array.isArray(paths) ? paths : []) {
    if (typeof p !== 'string' || !p.trim()) continue;
    const full = resolve(p);
    let st;
    try { st = statSync(full); } catch { skipped++; continue; }
    if (st.isDirectory()) {
      const found = [];
      collectFiles(full, found);
      for (const f of found) {
        const key = f.toLowerCase();
        if (existing.has(key)) { skipped++; continue; }
        existing.add(key);
        toAdd.push(f);
      }
    } else if (st.isFile()) {
      const key = full.toLowerCase();
      if (existing.has(key)) { skipped++; continue; }
      existing.add(key);
      toAdd.push(full);
    } else {
      skipped++;
    }
    if (toAdd.length >= MAX_FILES) break;
  }

  if (toAdd.length > MAX_FILES) toAdd.length = MAX_FILES;

  for (const filePath of toAdd) {
    const item = makeItem(filePath);
    items.set(item.id, item);
    queue = queue.then(() => parseItem(item)).catch(() => {});
  }
  if (toAdd.length > 0) {
    pushList();
    termLog(`[简历] 已添加 ${toAdd.length} 份简历，开始解析`);
  }
  return { added: toAdd.length, skipped };
}

export function removeResume(id) {
  const it = items.get(id);
  if (!it) return false;
  items.delete(id);
  pushList();
  return true;
}

export function renameResume(id, name) {
  const it = items.get(id);
  if (!it) return false;
  const trimmed = String(name || '').trim().slice(0, 30);
  it.customName = trimmed;
  pushList();
  return true;
}

export function listResumes() {
  return wireList();
}

export function getResumePreview(id) {
  const it = items.get(id);
  if (!it) return { error: '简历不存在' };
  if (it.status !== 'ready') return { error: it.status === 'parsing' ? '简历还在解析中' : (it.error || '解析失败') };
  return {
    ok: true,
    name: displayNameOf(it),
    fileName: it.fileName,
    text: it.candidate?.resumeText || '',
  };
}

export function clearResumes() {
  items.clear();
  pushList();
}

export function hasParsing() {
  for (const it of items.values()) if (it.status === 'parsing') return true;
  return false;
}

export function readyCount() {
  let n = 0;
  for (const it of items.values()) if (it.status === 'ready') n++;
  return n;
}

// 给流水线用的快照：克隆一份候选人对象（不改队列里的原件），姓名取界面上的当前值，
// 岗位统一设成目标岗位，并记下原始文件路径供复制原件
export function snapshotReadyCandidates(job) {
  const list = [];
  for (const it of items.values()) {
    if (it.status !== 'ready' || !it.candidate) continue;
    const c = it.candidate;
    list.push({
      ...c,
      basicInfo: { ...c.basicInfo, name: displayNameOf(it) },
      educationExperience: (c.educationExperience || []).map(e => ({ ...e })),
      workExperience: (c.workExperience || []).map(w => ({ ...w })),
      positionInfo: { appliedJob: job },
      sourcePath: it.filePath,
      sourceFile: it.fileName,
    });
  }
  return list;
}
