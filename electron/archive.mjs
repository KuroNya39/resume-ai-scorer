// electron/archive.mjs — 历史批次归档目录的元数据读写与目录判定（叶模块，供主流程/IPC/占用统计共用）。
// 当前批次的文件直接放在输出目录根部，历史批次统一收进 <输出目录>/archive/<YYYYMMDD-HHMM>。
import { resolve, basename, dirname } from 'node:path';
import { existsSync, readFileSync, readdirSync, writeFileSync, mkdirSync, renameSync, rmdirSync } from 'node:fs';
import { termLog } from './util.mjs';
import { OUTPUT_DIR } from './state.mjs';

export const ARCHIVE_DIR_NAME = 'archive';
export const ARCHIVE_NAME_RE = /^\d{8}-\d{4}$/;
export function archiveRootFor(outputDir) { return resolve(outputDir, ARCHIVE_DIR_NAME); }

export function archiveDirNameMatches(name) {
  return ARCHIVE_NAME_RE.test(name);
}

// 归档根目录里合法的批次目录名单（[{ name, path }]）
export function listArchiveDirs() {
  const root = archiveRootFor(OUTPUT_DIR);
  let entries = [];
  try {
    entries = readdirSync(root, { withFileTypes: true });
  } catch {
    return [];
  }
  return entries
    .filter((entry) => entry.isDirectory() && archiveDirNameMatches(entry.name))
    .map((entry) => ({ name: entry.name, path: resolve(root, entry.name) }));
}

// 路径校验：dirPath 是否指向「当前输出目录」或一个合法的历史归档目录。
// allowCurrent=false 用于「必须拒绝当前目录」的操作（删除历史批次）。
export function isHistoryDir(dirPath, { allowCurrent = true } = {}) {
  const resolved = resolve(dirPath);
  if (resolved === resolve(OUTPUT_DIR)) return allowCurrent;
  return resolve(dirname(resolved)) === archiveRootFor(OUTPUT_DIR)
    && archiveDirNameMatches(basename(resolved));
}

export function readRunMeta(dir) {
  try {
    const metaPath = resolve(dir, '.run-meta.json');
    if (existsSync(metaPath)) return JSON.parse(readFileSync(metaPath, 'utf-8'));
  } catch {}
  return null;
}

// 写入批次元数据（文件名与缩进只在这里定，别各处手写 JSON.stringify）
export function writeRunMeta(dir, meta) {
  writeFileSync(resolve(dir, '.run-meta.json'), JSON.stringify(meta, null, 2), 'utf-8');
}

// 新建批次元数据的统一形状（正常一轮 / 历史重评工作副本都走它）：字段只在这一处改
export function buildRunMeta({ job, count }) {
  return {
    job: job || '',
    count,
    startedAt: new Date().toISOString(),
  };
}

// 输出目录里是否有「这一批的真实数据」：只剩 .run-meta.json 之类的残留不算，
// 拿它决定归档不归档，避免产生空批次文件夹
export function hasBatchData(dir) {
  try {
    return readdirSync(dir).some((n) => n !== '.run-meta.json' && n !== ARCHIVE_DIR_NAME);
  } catch {
    return false;
  }
}

export function archiveStamp() {
  const now = new Date();
  const pad = (n) => String(n).padStart(2, '0');
  return `${now.getFullYear()}${pad(now.getMonth() + 1)}${pad(now.getDate())}-${pad(now.getHours())}${pad(now.getMinutes())}`;
}

// 「YYYYMMDD-HHMM」→ { ymd: 'YYYYMMDD', hm: 'HHMM' }；不匹配返回 null
export function parseArchiveStamp(name) {
  if (!ARCHIVE_NAME_RE.test(name)) return null;
  return { ymd: name.slice(0, 8), hm: name.slice(9) };
}

// 把输出目录根部的当前批次逐个文件搬进 archive/<YYYYMMDD-HHMM>。
// Windows 下目录里任一文件被占用时整目录改名会 EPERM，所以只逐个搬、搬不动的跳过（跳过被锁文件）
export function archiveOldOutput(outputDir) {
  if (!existsSync(outputDir)) return;
  let entries;
  try {
    entries = readdirSync(outputDir).filter((n) => n !== ARCHIVE_DIR_NAME);
  } catch {
    return;
  }
  if (entries.length === 0) return;

  const archivedDir = resolve(archiveRootFor(outputDir), archiveStamp());
  mkdirSync(archivedDir, { recursive: true });

  let moved = 0;
  for (const entry of entries) {
    const src = resolve(outputDir, entry);
    const dst = resolve(archivedDir, entry);
    try {
      renameSync(src, dst);
      moved++;
    } catch {}
  }

  if (moved > 0) {
    termLog(`[archive] 已归档 ${moved} 个文件到： ${archivedDir}`);
  } else {
    try { if (readdirSync(archivedDir).length === 0) rmdirSync(archivedDir); } catch {}
  }
}
