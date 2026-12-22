// electron/config.mjs — API/邮件/评分配置持久化（userData）、首次启动从旧版迁移、岗位（JD）文件读写。
import { app } from 'electron';
import { resolve } from 'node:path';
import { mkdirSync, existsSync, readFileSync, writeFileSync, readdirSync, renameSync, unlinkSync, copyFileSync } from 'node:fs';
import { termLog, outputDirUnder, DATA_ROOT } from './util.mjs';
import { setApiConfig, setOutputDir } from './state.mjs';
import { compareNames } from './name-sort.mjs';

// 用户数据目录（= %AppData%\resume-ai-scorer）：配置、JD、候选人评分索引、日志都放这里
export const CONFIG_DIR = DATA_ROOT;
const CONFIG_PATH = resolve(CONFIG_DIR, 'api-config.json');
// 岗位描述统一存 userData（开发/打包一致）：重新安装/升级不丢，且各电脑独立
export const JD_DIR = resolve(CONFIG_DIR, 'jd-descriptions');

// 旧版工具（BOSS直聘候选人AI评分助手）的配置目录：%AppData%\web-access\web-access
const LEGACY_DIR = resolve(app.getPath('appData'), 'web-access', 'web-access');

// 首次启动（本工具还没有配置）时，把旧版的 API/邮件设置与岗位描述搬过来，省得重新填一遍。
// 只搬一次：迁完就写下了 api-config.json，之后不再看旧目录
function migrateLegacyData() {
  if (existsSync(CONFIG_PATH)) return;
  const legacyConfig = resolve(LEGACY_DIR, 'api-config.json');
  try {
    let migrated = false;
    if (existsSync(legacyConfig)) {
      mkdirSync(CONFIG_DIR, { recursive: true });
      copyFileSync(legacyConfig, CONFIG_PATH);
      migrated = true;
    }
    const legacyJdDir = resolve(LEGACY_DIR, 'jd-descriptions');
    if (existsSync(legacyJdDir)) {
      mkdirSync(JD_DIR, { recursive: true });
      for (const f of readdirSync(legacyJdDir)) {
        if (!f.endsWith('.txt')) continue;
        const dest = resolve(JD_DIR, f);
        if (existsSync(dest)) continue;
        copyFileSync(resolve(legacyJdDir, f), dest);
        migrated = true;
      }
    }
    if (migrated) termLog(`[config] 已从旧版目录迁移配置与岗位描述： ${LEGACY_DIR}`);
  } catch (err) {
    termLog(`[config] 迁移旧版配置失败（不影响使用，可手动重填）： ${err.message}`, 'stderr');
  }
}

export function loadApiConfig() {
  migrateLegacyData();
  try {
    if (existsSync(CONFIG_PATH)) {
      const saved = JSON.parse(readFileSync(CONFIG_PATH, 'utf-8'));
      if (saved.url && saved.key && saved.model) {
        setApiConfig(saved);
        termLog(`[config] 已加载持久化配置： url=${saved.url}, model=${saved.model}`);
      }
      // outputDir 独立于 API 配置加载。存的是用户选的文件夹，实际输出目录在
      // <所选文件夹>/resume-ai-scorer/output（与 select-output-dir 用同一套层级）
      if (saved.outputDir) {
        const outDir = outputDirUnder(saved.outputDir);
        setOutputDir(outDir);
        termLog(`[config] 输出目录： ${outDir}`);
      }
    }
  } catch (err) {
    termLog(`[config] 加载持久化配置失败： ${err.message}`, 'stderr');
  }
}

export function saveApiConfig(config) {
  try {
    mkdirSync(CONFIG_DIR, { recursive: true });
    writeFileSync(CONFIG_PATH, JSON.stringify(config, null, 2), 'utf-8');
    termLog(`[config] 配置已保存到 ${CONFIG_PATH}`);
  } catch (err) {
    termLog(`[config] 保存配置失败： ${err.message}`, 'stderr');
  }
}

// —— 岗位存储（jd-descriptions/*.txt，文件名即岗位名，全角符号避开 Windows 非法字符） ——
// 评分侧（scoring.mjs 的 createPromptBuilder）保有一份相同映射，两边各自独立、行为一致
function safeJdName(jobName) {
  return jobName.replace(/[\\/:*?"<>|]/g, (c) => ({
    '\\': '＼', '/': '／', ':': '：', '*': '＊',
    '?': '？', '"': '＂', '<': '＜', '>': '＞', '|': '｜'
  })[c]);
}

export function jdFilePath(jobName) {
  return resolve(JD_DIR, safeJdName(jobName) + '.txt');
}

// 读取岗位列表（从 jd-descriptions/ 目录的 .txt 文件名反解）
export function listJobs() {
  if (!existsSync(JD_DIR)) return [];
  return readdirSync(JD_DIR)
    .filter(f => f.endsWith('.txt'))
    .map(f => f.replace(/\.txt$/, ''))
    .map(name => name.replace(/／/g, '/').replace(/：/g, ':').replace(/＊/g, '*'))
    .sort(compareNames);
}

export function addJob(jobName, jobDesc) {
  if (!jobName || typeof jobName !== 'string') throw new Error('岗位名不能为空');
  mkdirSync(JD_DIR, { recursive: true });
  const filePath = jdFilePath(jobName);
  if (existsSync(filePath)) throw new Error(`岗位「${jobName}」已存在`);
  writeFileSync(filePath, jobDesc || '', 'utf-8');
  termLog(`[config] 已添加新岗位： ${jobName}`);
  return { ok: true };
}

export function getJobDesc(jobName) {
  if (!jobName) return '';
  const filePath = jdFilePath(jobName);
  if (!existsSync(filePath)) return '';
  return readFileSync(filePath, 'utf-8');
}

// 岗位描述够不够用：文件不在 / 内容为空 / 太短，都算「没有可用的 JD」。
// 评分读不到 JD 会被静默吞掉（维度与筛选项变空槽），模型就自己编一份岗位描述——
// 所以「开始评分前」与「评分发第一个请求前」都按这同一个口径拦下。
// 三态：missing（文件不在 / 读不出来）与 short（在，但空或不够长）
const JD_MIN_LENGTH = 30;
export function inspectJobDescription(jobName) {
  if (!jobName) return { state: 'missing' };
  const filePath = jdFilePath(jobName);
  let raw;
  try {
    if (!existsSync(filePath)) return { state: 'missing' };
    raw = readFileSync(filePath, 'utf-8');
  } catch {
    return { state: 'missing' };
  }
  return raw.trim().length >= JD_MIN_LENGTH ? { state: 'ok' } : { state: 'short' };
}

export function updateJob(jobName, jobDesc) {
  if (!jobName || typeof jobName !== 'string') throw new Error('岗位名不能为空');
  const filePath = jdFilePath(jobName);
  if (!existsSync(filePath)) throw new Error(`岗位「${jobName}」不存在`);
  writeFileSync(filePath, jobDesc || '', 'utf-8');
  termLog(`[config] 已更新岗位描述： ${jobName}`);
  return { ok: true };
}

// 重命名岗位：文件名即岗位名，改名 = 重命名 .txt 文件（描述内容原样保留）。
// 历史批次的记录仍记旧岗位名，不追溯改名；仅新批次使用新名
export function renameJob(oldName, newName) {
  if (!oldName || typeof oldName !== 'string') throw new Error('原岗位名不能为空');
  if (!newName || typeof newName !== 'string') throw new Error('岗位名不能为空');
  const oldPath = jdFilePath(oldName);
  const newPath = jdFilePath(newName);
  if (!existsSync(oldPath)) throw new Error(`岗位「${oldName}」不存在`);
  if (existsSync(newPath)) throw new Error(`岗位「${newName}」已存在`);
  mkdirSync(JD_DIR, { recursive: true });
  renameSync(oldPath, newPath);
  termLog(`[config] 已重命名岗位： ${oldName} → ${newName}`);
  return { ok: true };
}

export function deleteJob(jobName) {
  if (!jobName) throw new Error('岗位名不能为空');
  const filePath = jdFilePath(jobName);
  if (!existsSync(filePath)) throw new Error(`岗位「${jobName}」不存在`);
  unlinkSync(filePath);
  termLog(`[config] 已删除岗位： ${jobName}`);
  return { ok: true };
}
