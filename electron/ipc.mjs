// electron/ipc.mjs — 全部 IPC handler：开始/取消、简历队列、岗位增删改查、评分结果、历史批次、候选人查询、配置。
import { app, BrowserWindow, ipcMain, shell, dialog } from 'electron';
import { resolve, basename } from 'node:path';
import { mkdirSync, existsSync, readFileSync, rmSync, statSync } from 'node:fs';
import { summarizeScoredCandidate } from '../scripts/scored-candidate.mjs';
import { commentToHtml, formatComment } from '../scripts/format-comment.mjs';
import { termLog, sleep, outputDirUnder } from './util.mjs';
import { pinyinSearchText } from './pinyin.mjs';
import {
  isRunActive, isBusy, sendStdinSignal, scheduleForceKill,
  setCancelled, aiAbortController, setAiAbortController,
  currentProcess, OUTPUT_DIR, setOutputDir, apiConfig, setApiConfig,
} from './state.mjs';
import {
  CONFIG_DIR, saveApiConfig, listJobs, addJob, getJobDesc, inspectJobDescription,
  updateJob, renameJob, deleteJob,
} from './config.mjs';
import { isHistoryDir, listArchiveDirs, readRunMeta, buildRunMeta, writeRunMeta, archiveOldOutput, hasBatchData, parseArchiveStamp, archiveRootFor } from './archive.mjs';
import { searchCandidateIndex, clearCandidateIndex } from './candidate-index.mjs';
import { historyUsageBytes, candidateUsageBytes } from './data-usage.mjs';
import { CANDIDATES_FILENAME, SCORED_FILENAME, hasScorableCandidates, nonEmptyCandidates, restoreScorableCandidates } from './scoring.mjs';
import {
  addResumePaths, removeResume, renameResume, listResumes, getResumePreview, clearResumes,
} from './resume-store.mjs';
import { SUPPORTED_EXTENSIONS } from './resume-importer.mjs';
import { runPipeline } from './pipeline.mjs';

// ISO 时间 → 「YYYY-MM-DD HH:mm」本地时间显示（历史记录用）
function isoToDisplayTime(iso) {
  try {
    const d = new Date(iso);
    if (isNaN(d.getTime())) return null;
    const pad = (n) => String(n).padStart(2, '0');
    return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`;
  } catch { return null; }
}

// 输入框右键菜单允许的动作（edit-action 通道的白名单）
const EDIT_ACTIONS = new Set(['cut', 'copy', 'paste', 'delete', 'selectAll']);

// 展示行：评语换成加粗版 HTML（renderer 用 innerHTML 渲染），纯文本不入行
function toDisplayRow({ comment, ...row }) {
  return { ...row, commentHtml: commentToHtml(formatComment(comment)) };
}

// 读某个目录（当前输出目录 / 历史批次目录）下的 scored-candidates.json，返回统计与排序后的明细
function buildScoringResults(dir) {
  const scoredPath = resolve(dir, SCORED_FILENAME);
  if (!existsSync(scoredPath)) return { available: false };
  try {
    const raw = JSON.parse(readFileSync(scoredPath, 'utf-8'));
    const candidates = nonEmptyCandidates(raw);
    if (!candidates) return { available: false };

    const tiers = { 5: 0, 4: 0, 3: 0, 2: 0, 1: 0 };
    let passed = 0;
    let sum = 0;
    const list = candidates.map((c) => {
      const row = summarizeScoredCandidate(c);
      tiers[row.tier]++;
      if (row.passed) passed++;
      sum += row.score;
      return toDisplayRow(row);
    });
    list.sort((a, b) => b.score - a.score);
    return {
      available: true,
      total: candidates.length,
      passed,
      avgScore: Math.round((sum / candidates.length) * 10) / 10,
      passRate: Math.round((passed / candidates.length) * 1000) / 10,
      tiers,
      candidates: list,
    };
  } catch {
    return { available: false };
  }
}

async function openDirectory(dirPath) {
  if (!dirPath || !existsSync(dirPath)) return { error: '目录不存在' };
  const openErr = await shell.openPath(dirPath);
  return openErr ? { error: openErr } : { ok: true };
}

const isOutputDir = (dirPath) => resolve(dirPath) === resolve(OUTPUT_DIR);

// ===== IPC 注册 =====
function registerIPC() {
  // —— 运行 ——
  ipcMain.handle('start-run', (_event, opts) => {
    if (isBusy()) return { error: '已有任务运行中' };
    const job = typeof opts?.job === 'string' ? opts.job.trim() : '';
    const retry = opts?.retry === true;
    if (!job) return { error: '请先选择目标岗位' };
    runPipeline({ job, retry });
    return { ok: true };
  });

  ipcMain.handle('cancel-run', () => {
    setCancelled(true);
    if (currentProcess) {
      sendStdinSignal('CANCEL');
      scheduleForceKill();
    }
    if (aiAbortController) { aiAbortController.abort(); setAiAbortController(null); }
    return { ok: true };
  });

  // —— 简历队列 ——
  ipcMain.handle('pick-resumes', async () => {
    const win = BrowserWindow.getFocusedWindow();
    const exts = SUPPORTED_EXTENSIONS.map(e => e.replace(/^\./, ''));
    const result = await dialog.showOpenDialog(win, {
      title: '选择简历文件',
      properties: ['openFile', 'multiSelections'],
      filters: [{ name: '简历文件', extensions: exts }, { name: '所有文件', extensions: ['*'] }],
    });
    if (result.canceled || !result.filePaths.length) return { canceled: true, paths: [] };
    return { paths: result.filePaths };
  });


  ipcMain.handle('add-resume-paths', (_event, paths) => addResumePaths(paths));
  ipcMain.handle('remove-resume', (_event, id) => removeResume(id));
  ipcMain.handle('rename-resume', (_event, id, name) => renameResume(id, name));
  ipcMain.handle('get-resume-list', () => listResumes());
  ipcMain.handle('get-resume-preview', (_event, id) => getResumePreview(id));
  ipcMain.handle('clear-resumes', () => { clearResumes(); return { ok: true }; });

  // —— 评分结果 / 输出目录 ——
  ipcMain.handle('get-scoring-results', () => buildScoringResults(OUTPUT_DIR));
  ipcMain.handle('open-output', () => openDirectory(OUTPUT_DIR));
  ipcMain.handle('get-output-dir', () => OUTPUT_DIR);

  ipcMain.handle('select-output-dir', async () => {
    const win = BrowserWindow.getFocusedWindow();
    if (!win) return { error: 'no window' };

    const result = await dialog.showOpenDialog(win, {
      title: '选择输出位置',
      properties: ['openDirectory', 'createDirectory'],
      defaultPath: OUTPUT_DIR,
    });
    if (result.canceled || !result.filePaths.length) return { canceled: true };

    const parentDir = result.filePaths[0];
    // 中间多一层软件名文件夹（<所选>/resume-ai-scorer/output）
    const newDir = outputDirUnder(parentDir);
    mkdirSync(newDir, { recursive: true });
    setOutputDir(newDir);
    apiConfig.outputDir = parentDir;
    saveApiConfig(apiConfig);
    termLog(`[config] 输出目录已更改： ${newDir}`);
    return { path: newDir };
  });

  // —— 历史批次 ——
  ipcMain.handle('clear-history', async () => {
    const archiveRoot = archiveRootFor(OUTPUT_DIR);
    let deletedCount = 0;
    let errorCount = 0;
    for (const { name, path } of listArchiveDirs()) {
      try {
        let retries = 3;
        while (retries > 0) {
          try { rmSync(path, { recursive: true, force: true }); break; }
          catch (e) {
            retries--;
            if (retries === 0) throw e;
            termLog(`[clear-history] ${name} 删除失败，${retries} 次重试…`, 'stderr');
            await sleep(500);
          }
        }
        termLog(`[clear-history] 已删除： ${name}`);
        deletedCount++;
      } catch (err) {
        termLog(`[clear-history] 删除失败 ${name}： ${err.message}`, 'stderr');
        errorCount++;
      }
    }
    return { ok: true, deleted: deletedCount, errors: errorCount, archiveRoot };
  });

  ipcMain.handle('list-history', () => {
    const list = [];
    try {
      const dirsToScan = [
        { dir: OUTPUT_DIR, name: basename(OUTPUT_DIR), isCurrent: true },
        ...listArchiveDirs().map((a) => ({ dir: a.path, name: a.name, isCurrent: false })),
      ];
      for (const { dir, name, isCurrent } of dirsToScan) {
        const candidatesPath = resolve(dir, CANDIDATES_FILENAME);
        const scoredPath = resolve(dir, SCORED_FILENAME);
        const hasCandidates = existsSync(candidatesPath);
        const hasScored = existsSync(scoredPath);
        const hasExcel = existsSync(resolve(dir, 'candidates.xlsx'));
        if (!(hasCandidates || hasScored || hasExcel)) continue;
        const info = {
          name,
          path: dir,
          isCurrent,
          hasScored,
          hasExcel,
          hasScorable: hasCandidates || hasScored,
          isRunning: isCurrent && isRunActive(),
        };
        const meta = readRunMeta(dir);
        // 重评工作副本不是独立批次：跑的时候仍显示，结果落盘后收起
        if (meta?.rescoredFrom) {
          if (!isCurrent) continue;
          if (!info.isRunning && (info.hasScored || info.hasExcel)) continue;
        }
        info.meta = meta || {};
        info.job = meta?.job || '';
        const stamp = parseArchiveStamp(name) || parseArchiveStamp(basename(meta?.rescoredFrom ?? ''));
        if (stamp) {
          const { ymd, hm } = stamp;
          info.time = `${ymd.slice(0, 4)}-${ymd.slice(4, 6)}-${ymd.slice(6, 8)} ${hm.slice(0, 2)}:${hm.slice(2, 4)}`;
        } else if (meta?.startedAt) {
          info.time = isoToDisplayTime(meta.startedAt);
        }
        if (!info.time) {
          try {
            let t = 0;
            for (const f of ['candidates.xlsx', SCORED_FILENAME, CANDIDATES_FILENAME]) {
              const p = resolve(dir, f);
              if (existsSync(p)) t = Math.max(t, statSync(p).mtimeMs);
            }
            if (t > 0) info.time = isoToDisplayTime(new Date(t).toISOString());
          } catch {}
        }
        if (hasCandidates) {
          try {
            const raw = JSON.parse(readFileSync(candidatesPath, 'utf-8'));
            const arr = nonEmptyCandidates(raw);
            info.candidateCount = arr ? arr.length : 0;
          } catch { info.candidateCount = 0; }
        } else if (hasScored) {
          try {
            const raw = JSON.parse(readFileSync(scoredPath, 'utf-8'));
            const arr = nonEmptyCandidates(raw);
            info.candidateCount = arr ? arr.length : 0;
          } catch { info.candidateCount = 0; }
        } else {
          info.candidateCount = 0;
        }
        list.push(info);
      }
      list.sort((a, b) => {
        if (a.isCurrent !== b.isCurrent) return a.isCurrent ? -1 : 1;
        return b.name.localeCompare(a.name);
      });
      return { ok: true, list };
    } catch (err) {
      return { error: `读取历史记录失败：${err.message}` };
    }
  });

  ipcMain.handle('delete-history', async (_event, dirPath) => {
    if (!dirPath || !isHistoryDir(dirPath, { allowCurrent: false })) {
      return { error: '目标不是历史归档目录，拒绝删除' };
    }
    try {
      let retries = 3;
      let lastErr = null;
      while (retries > 0) {
        try { rmSync(dirPath, { recursive: true, force: true }); lastErr = null; break; }
        catch (e) {
          lastErr = e;
          retries--;
          if (retries > 0) { termLog(`[delete-history] 删除失败，${retries} 次重试…`, 'stderr'); await sleep(500); }
        }
      }
      if (lastErr) throw lastErr;
      termLog(`[delete-history] 已删除： ${dirPath}`);
      return { ok: true };
    } catch (err) {
      return { error: err.message };
    }
  });

  ipcMain.handle('open-history', (_event, dirPath) => openDirectory(dirPath));

  ipcMain.handle('get-batch-results', (_event, dirPath) => {
    if (!dirPath) return { error: '缺少参数' };
    if (!isHistoryDir(dirPath)) return { error: '目标不是历史归档目录' };
    return buildScoringResults(dirPath);
  });

  // 历史批次重新评分：把该批次数据还原到输出目录，按原岗位的 JD 重新评分并写回原批次
  ipcMain.handle('rescore-from-history', (_event, opts) => {
    if (isBusy()) return { error: '已有任务运行中' };
    const dirPath = opts?.archiveDir;
    if (!dirPath) return { error: '缺少参数' };
    if (!isHistoryDir(dirPath)) return { error: '目标不是历史归档目录，无法重新评分' };
    const noScorableError = '该批次没有可评分的数据';
    if (!hasScorableCandidates(dirPath)) return { error: noScorableError };
    const isCurrent = isOutputDir(dirPath);
    if (!isCurrent) {
      try {
        if (hasBatchData(OUTPUT_DIR)) archiveOldOutput(OUTPUT_DIR);
      } catch (err) {
        termLog(`[rescore] 归档当前批次失败：${err.message}`, 'stderr');
      }
    }
    let restored;
    try {
      if (!existsSync(OUTPUT_DIR)) mkdirSync(OUTPUT_DIR, { recursive: true });
      restored = restoreScorableCandidates(dirPath, resolve(OUTPUT_DIR, CANDIDATES_FILENAME));
      if (!restored) return { error: noScorableError };
      termLog(`[rescore] 已从历史批次恢复可评分数据： ${dirPath}`);
    } catch (err) {
      return { error: `恢复数据失败：${err.message}` };
    }
    const meta = readRunMeta(dirPath);
    const job = meta?.job || restored.job || '';
    if (!job) return { error: '该批次没有记录目标岗位，无法重新评分' };
    if (!isCurrent) {
      try {
        const base = meta || buildRunMeta({ job, count: restored.count });
        writeRunMeta(OUTPUT_DIR, { ...base, job, rescoredFrom: basename(dirPath) });
      } catch (err) {
        termLog(`[rescore] 还原批次元数据失败：${err.message}`, 'stderr');
      }
    }
    runPipeline({ job, fromExisting: true, rescoreDir: isCurrent ? '' : dirPath });
    return { ok: true };
  });

  // —— 候选人查询 ——
  ipcMain.handle('search-candidate-index', async (_event, query) => {
    const res = await searchCandidateIndex(CONFIG_DIR, query);
    if (Array.isArray(res?.candidates)) res.candidates = res.candidates.map(toDisplayRow);
    return res;
  });
  ipcMain.handle('clear-candidate-index', () => clearCandidateIndex(CONFIG_DIR));
  ipcMain.handle('get-data-usage', (_event, kind) => (
    kind === 'candidate' ? candidateUsageBytes() : historyUsageBytes()
  ));

  // —— 配置 ——
  ipcMain.handle('set-api-config', (_event, config) => {
    setApiConfig(config);
    saveApiConfig(apiConfig);
    return { ok: true };
  });
  ipcMain.handle('get-api-config', () => ({ ...apiConfig }));
  ipcMain.handle('get-api-config-status', () => (
    { configured: !!(apiConfig.url && apiConfig.key && apiConfig.model) }
  ));

  ipcMain.handle('set-scoring-config', (_event, config) => {
    if (config.dimensions !== undefined) apiConfig.dimensions = config.dimensions;
    if (config.screeningCriteria !== undefined) apiConfig.screeningCriteria = config.screeningCriteria;
    saveApiConfig(apiConfig);
    termLog(`[config] 评分配置已保存`);
    return { ok: true };
  });
  ipcMain.handle('get-scoring-config', () => ({
    dimensions: apiConfig.dimensions || '',
    screeningCriteria: apiConfig.screeningCriteria || '',
  }));

  // —— 岗位（JD）增删改查 ——
  ipcMain.handle('list-jobs', () => {
    const jobs = listJobs();
    return { jobs, searchText: jobs.map(job => pinyinSearchText(job)) };
  });
  ipcMain.handle('get-job-desc', (_event, jobName) => getJobDesc(jobName));
  ipcMain.handle('check-job-description', (_event, jobName) => inspectJobDescription(jobName));
  ipcMain.handle('add-job', (_event, jobName, jobDesc) => addJob(jobName, jobDesc));
  ipcMain.handle('update-job', (_event, jobName, jobDesc) => updateJob(jobName, jobDesc));
  ipcMain.handle('rename-job', (_event, oldName, newName) => renameJob(oldName, newName));
  ipcMain.handle('delete-job', (_event, jobName) => deleteJob(jobName));

  ipcMain.handle('get-app-version', () => app.getVersion());

  ipcMain.handle('edit-action', (event, action) => {
    if (!EDIT_ACTIONS.has(action)) return false;
    const wc = event.sender;
    if (!wc || wc.isDestroyed()) return false;
    wc[action]();
    return true;
  });
}

export { registerIPC };
