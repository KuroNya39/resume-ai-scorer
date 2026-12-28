// electron/pipeline.mjs — 主流程编排：岗位描述核对 → 准备（归档 / 快照 / 归档原件）→ AI 评分 → 导出 Excel。
import { resolve, basename, extname } from 'node:path';
import { existsSync, readFileSync, writeFileSync, mkdirSync, copyFileSync, unlinkSync, readdirSync } from 'node:fs';
import { powerSaveBlocker } from 'electron';
import { termLog } from './util.mjs';
import {
  OUTPUT_DIR,
  apiConfig, cancelled, setCancelled, setExportMailResult, exportMailResult, actualExportPath,
  setRunActive, setAiAbortController,
} from './state.mjs';
import { sendProgress, sendDone, sendError, requestJdDecision } from './window.mjs';
import { readRunMeta, writeRunMeta, buildRunMeta, archiveOldOutput, hasBatchData } from './archive.mjs';
import { CONFIG_DIR, inspectJobDescription } from './config.mjs';
import {
  CANDIDATES_FILENAME, SCORED_FILENAME, scoreCandidateList, nonEmptyCandidates, restoreScorableCandidates,
} from './scoring.mjs';
import {
  computeScoreBreakdown, parseMatchScoreFromComment, patchScoreComment, isNonAiComment,
} from './score-comment.mjs';
import { scoreToRecommendation, isPassed } from '../scripts/score-tiers.mjs';
import { appendCandidateIndex } from './candidate-index.mjs';
import { runScript, parseExportProgress } from './runner.mjs';
import { snapshotReadyCandidates, clearResumes, readyCount, hasParsing } from './resume-store.mjs';

// 上一轮失败在第几步（1 准备简历 / 2 AI 评分 / 3 导出 Excel），供出错页的「重试」从这一步接着跑。
// 只存在主进程内存里：软件重启后就没有「上一轮」了，本来就该从头开始。每次进 runPipeline 先取后清。
let lastFailedStep = 0;

// ===== 岗位描述（JD）核对 =====
// 评分只读软件内的岗位描述文件（文件名即岗位名）。岗位被改名 / 删除 / 没填描述时，
// 评分侧读不到 JD 会让提示词里的维度与筛选项落空 → 模型自己编一份岗位描述。
// 所以评分前先核对一次，缺了就弹窗让用户补描述 / 另选岗位 / 取消。
// 返回 { ok: true, name } 或 { ok: false, reason: 'missing' | 'short', jobName }
async function resolveJobDescription(jobName) {
  let current = jobName;
  for (;;) {
    const info = inspectJobDescription(current);
    if (info.state === 'ok') return { ok: true, name: current };
    const reason = info.state; // 'missing' | 'short'：弹窗按这两种缺口各说各的
    const reply = await requestJdDecision({ reason, jobName: current });
    const action = reply?.action;
    if (action !== 'picked' && action !== 'edited') return { ok: false, reason, jobName: current };
    const next = (typeof reply.job === 'string' ? reply.job.trim() : '') || current;
    // 刚在编辑框里存过内容、名字也没变：哪怕不到 30 字也照用——文件里有内容，模型就不会自己编
    if (action === 'edited' && next === current && inspectJobDescription(current).state !== 'missing') {
      return { ok: true, name: current };
    }
    current = next;
  }
}

// 把本批简历原件复制进输出目录的 originals/ 子目录，重名自动加序号
function copyOriginals(candidates) {
  const dir = resolve(OUTPUT_DIR, 'originals');
  mkdirSync(dir, { recursive: true });
  const used = new Set();
  for (const c of candidates) {
    const src = c.sourcePath;
    const fileName = c.sourceFile || (src ? basename(src) : '');
    if (!src || !fileName) continue;
    const ext = extname(fileName);
    const stem = fileName.slice(0, fileName.length - ext.length);
    let name = fileName;
    let n = 2;
    while (used.has(name.toLowerCase()) || existsSync(resolve(dir, name))) {
      name = `${stem} (${n++})${ext}`;
    }
    used.add(name.toLowerCase());
    try {
      copyFileSync(src, resolve(dir, name));
      c.originalsFile = name;
    } catch (err) {
      termLog(`[main] 复制简历原件失败：${fileName} —— ${err.message}`, 'stderr');
    }
  }
}

// ===== 主流程编排 =====
// 参数：
//   job         目标岗位名（必填，评分按它的岗位描述走）
//   retry       出错页的「重试」：从上一轮失败的那一步接着跑
//   rescoreDir  历史批次重新评分：跑完后把结果写回这个原批次目录
//   fromExisting 历史重新评分：数据已由 ipc 还原到输出目录，跳过准备直接评分
async function runPipeline({ job = '', retry = false, rescoreDir = '', fromExisting = false } = {}) {
  setCancelled(false);

  const retryFrom = retry ? lastFailedStep : 0;
  lastFailedStep = 0;
  const exportOnly = retryFrom === 3 && existsSync(resolve(OUTPUT_DIR, SCORED_FILENAME));
  // 步骤 2 重试 / 历史重评：输出目录里已有 resume-candidates.json，不再走准备（归档 + 重新快照）
  const skipPrepare = fromExisting || retryFrom === 2 || exportOnly;

  const keepAwakeId = powerSaveBlocker.start('prevent-display-sleep');
  try {
    setRunActive(true);

    // ===== 岗位描述核对（评分前，必须在归档旧批次之前）=====
    if (!job) throw new Error('请选择目标岗位');
    const resolved = await resolveJobDescription(job);
    if (!resolved.ok) {
      const message = resolved.reason === 'missing'
        ? `未找到目标岗位「${resolved.jobName}」的岗位描述，本次未开始评分。`
        : `目标岗位「${resolved.jobName}」缺少岗位描述，本次未开始评分。`;
      // 已有数据待评的路径（重试 / 历史重评）记成步骤 2 失败，重试还能接着来；
      // 全新一轮则保持 0：用户点「重试」从头 подготовить即可
      if (skipPrepare) lastFailedStep = 2;
      throw new Error(message);
    }
    job = resolved.name;

    let candidates;
    let scoredPath = resolve(OUTPUT_DIR, SCORED_FILENAME);

    if (!skipPrepare) {
      // ===== 步骤 1：准备 =====
      if (hasParsing()) throw new Error('还有简历正在解析，请等解析完成后再开始评分');
      const ready = readyCount();
      if (ready === 0) throw new Error('请先添加至少一份简历');

      sendProgress(1, 'running', 0, '正在准备简历…');

      // 归档旧输出目录（逐个文件搬、跳过被锁文件）
      if (existsSync(OUTPUT_DIR)) {
        try {
          if (hasBatchData(OUTPUT_DIR)) archiveOldOutput(OUTPUT_DIR);
        } catch (e) {
          termLog(`[main] 归档旧输出目录跳过： ${e.message}`, 'stderr');
        }
      }
      if (!existsSync(OUTPUT_DIR)) mkdirSync(OUTPUT_DIR, { recursive: true });

      // 兜底：上一批的待评分 / 已评分文件被占用没搬走时，绝不能让本轮读到旧数据
      for (const stale of [CANDIDATES_FILENAME, SCORED_FILENAME]) {
        const p = resolve(OUTPUT_DIR, stale);
        if (!existsSync(p)) continue;
        try { unlinkSync(p); } catch (e) {
          throw new Error(`无法清理旧输出文件 ${stale}（可能正被其他程序打开）：${e.message}`);
        }
      }

      candidates = snapshotReadyCandidates(job);
      copyOriginals(candidates);
      for (const c of candidates) delete c.sourcePath;

      try {
        writeRunMeta(OUTPUT_DIR, buildRunMeta({ job, count: candidates.length }));
      } catch (e) {
        termLog(`[main] 警告：写入 .run-meta.json 失败：${e.message}`, 'stderr');
      }
      writeFileSync(resolve(OUTPUT_DIR, CANDIDATES_FILENAME), JSON.stringify({ job, candidates }, null, 2), 'utf-8');
      sendProgress(1, 'done', 100, `已准备 ${candidates.length} 份简历`);
    } else {
      // 已有数据：读待评分文件还原候选人列表
      if (!exportOnly) {
        const rawPath = resolve(OUTPUT_DIR, CANDIDATES_FILENAME);
        if (!existsSync(rawPath)) {
          // 没有待评分文件时从已评分文件恢复（重试场景兜底）
          const restored = restoreScorableCandidates(OUTPUT_DIR, rawPath);
          if (!restored) throw new Error('未找到待评分的简历数据，请重新添加简历后再试');
        }
        const raw = JSON.parse(readFileSync(rawPath, 'utf-8'));
        candidates = nonEmptyCandidates(raw);
        if (!candidates) throw new Error('未找到待评分的简历数据，请重新添加简历后再试');
        for (const c of candidates) {
          delete c.jobRelevanceScore;
          delete c.jobRelevanceComment;
          delete c.scoreDetail;
          delete c.matchScore;
          delete c.totalScore;
          delete c.recommendationLevel;
          delete c.passed;
          c.positionInfo = { ...(c.positionInfo || {}), appliedJob: job };
        }
      }
      if (exportOnly) {
        sendProgress(1, 'done', 100, '已准备简历');
        sendProgress(2, 'done', 100, 'AI 评分完成');
      }
    }

    if (cancelled) throw new Error('已取消');

    // ===== 步骤 2：AI 评分 =====
    if (!exportOnly) {
      lastFailedStep = 2;
      const controller = new AbortController();
      setAiAbortController(controller);
      const total = candidates.length;
      let lastMsg = '';
      const report = () => {
        const done = candidates.filter(c => typeof c.jobRelevanceScore === 'number').length;
        const msg = `共 ${total} 人 · 已评 ${done}/${total} 人`;
        if (msg === lastMsg) return;
        lastMsg = msg;
        sendProgress(2, 'running', Math.round((done / total) * 100), msg);
      };
      report();
      try {
        await scoreCandidateList(candidates, {
          jobName: job,
          signal: controller.signal,
          onBatchDone: report,
        });
      } finally {
        setAiAbortController(null);
      }
      if (cancelled) throw new Error('已取消');

      // 收尾：程序算权威分数、校正评语里的数字、写结果、记候选人索引
      for (const c of candidates) {
        const noAiComment = isNonAiComment(c.jobRelevanceComment);
        const bd = noAiComment ? null : computeScoreBreakdown(c.jobRelevanceComment, c.scoreDetail);
        c.matchScore = bd?.score ?? parseMatchScoreFromComment(c.jobRelevanceComment);
        c.totalScore = c.matchScore ?? (c.jobRelevanceScore || 0);
        if (bd) c.jobRelevanceComment = patchScoreComment(c.jobRelevanceComment, bd);
        c.recommendationLevel = scoreToRecommendation(c.totalScore);
        c.passed = isPassed(c.totalScore);
        c.positionInfo = { ...(c.positionInfo || {}), appliedJob: job };
      }
      writeFileSync(scoredPath, JSON.stringify({ job, candidates }, null, 2), 'utf-8');
      termLog(`[AI评分] 完成，已写入 ${SCORED_FILENAME}`);

      try {
        const added = appendCandidateIndex(CONFIG_DIR, candidates);
        if (added > 0) termLog(`[候选查询] 已记录 ${added} 条评分到索引`);
      } catch (err) {
        termLog(`[候选查询] 写入索引失败（不影响本次导出）：${err?.message || err}`);
      }
      sendProgress(2, 'done', 100, 'AI 评分完成');
    }

    // ===== 步骤 3：导出 Excel（可附邮件）=====
    sendProgress(3, 'running', 0, '正在导出 Excel…');
    if (!existsSync(scoredPath)) throw new Error(`未找到评分结果文件：${scoredPath}`);
    lastFailedStep = 3;

    setExportMailResult({ status: 'none', to: '', error: '' });

    const exportArgs = ['--input', scoredPath];
    const smtpEnv = {};
    if (apiConfig.emailPrefix) {
      if (!apiConfig.smtpPass) {
        throw new Error('未配置邮箱密码：请在「设置」填写邮箱密码后再发送邮件（若邮箱开启了「三方客户端安全密码」功能，须填写该密码，而非邮箱登录密码）');
      }
      // 发件邮箱 = 收件邮箱 = 填的邮箱（必须填完整邮箱，含 @）
      const emailUser = apiConfig.emailPrefix.trim();
      if (!emailUser.includes('@')) {
        throw new Error('「邮箱地址」请填写完整地址（含 @），例如 hr@example.com，否则无法发送邮件');
      }
      exportArgs.push('--to-prefix', emailUser);
      exportArgs.push('--email-subject', '简历评分结果');
      if (apiConfig.smtpHost) smtpEnv.SMTP_HOST = apiConfig.smtpHost;
      if (apiConfig.smtpPort) smtpEnv.SMTP_PORT = apiConfig.smtpPort;
      if (apiConfig.smtpSecure) smtpEnv.SMTP_SECURE = apiConfig.smtpSecure;
      smtpEnv.SMTP_USER = emailUser;
      if (apiConfig.smtpPass) smtpEnv.SMTP_PASS = apiConfig.smtpPass;
      smtpEnv.SMTP_FROM = emailUser;
      termLog(`[main] 将发送邮件到 ${emailUser}`);
    }
    await runScript('export-candidates.mjs', exportArgs, 3, parseExportProgress, smtpEnv, 'export');
    if (cancelled) throw new Error('已取消');

    sendProgress(3, 'done', 100, 'Excel 导出完成');

    // 清理临时文件（保留 scored-candidates.json、candidates.xlsx 和 originals/）
    cleanupTempFiles();

    const excelPath = actualExportPath || resolve(OUTPUT_DIR, 'candidates.xlsx');

    // 历史批次重新评分：把新结果与 Excel 写回原批次目录
    if (rescoreDir) {
      try {
        copyFileSync(scoredPath, resolve(rescoreDir, SCORED_FILENAME));
        if (existsSync(excelPath)) copyFileSync(excelPath, resolve(rescoreDir, 'candidates.xlsx'));
        if (!existsSync(resolve(rescoreDir, '.run-meta.json'))) {
          const metaJson = readRunMeta(OUTPUT_DIR);
          if (metaJson) {
            const copy = { ...metaJson };
            delete copy.rescoredFrom;
            writeRunMeta(rescoreDir, copy);
          }
        }
        termLog(`[rescore] 新评分结果已写回批次目录： ${rescoreDir}`);
      } catch (e) {
        termLog(`[rescore] 写回批次目录失败：${e.message}`, 'stderr');
      }
    }

    // 正常一轮成功后清空简历队列，接着可以添加下一批
    if (!skipPrepare) clearResumes();

    const emailSent = exportMailResult.status === 'ok';
    sendDone({
      outputDir: OUTPUT_DIR,
      excelPath,
      emailTo: emailSent ? exportMailResult.to : null,
      emailError: exportMailResult.status === 'fail' ? exportMailResult.error : '',
    });
  } catch (err) {
    if (err.message === '已取消') {
      sendProgress(1, 'idle', 0, '已取消');
      sendProgress(2, 'idle', 0, '');
      sendProgress(3, 'idle', 0, '');
    } else {
      sendError({ message: err.message });
    }
  } finally {
    setRunActive(false);
    try {
      if (powerSaveBlocker.isStarted(keepAwakeId)) powerSaveBlocker.stop(keepAwakeId);
    } catch {}
  }
}

function cleanupTempFiles() {
  const dir = OUTPUT_DIR;
  if (!existsSync(dir)) return;
  const rawPath = resolve(dir, CANDIDATES_FILENAME);
  if (existsSync(rawPath)) {
    try { unlinkSync(rawPath); termLog(`[main] 已清理： ${CANDIDATES_FILENAME}`); }
    catch (e) { termLog(`[main] 清理 ${CANDIDATES_FILENAME} 失败： ${e.message}`, 'stderr'); }
  }
  try {
    for (const entry of readdirSync(dir)) {
      if (entry.startsWith('api-raw-response-') && entry.endsWith('.txt')) {
        try { unlinkSync(resolve(dir, entry)); termLog(`[main] 已清理： ${entry}`); } catch {}
      }
    }
  } catch (e) {
    termLog(`[main] 清理 API 日志失败： ${e.message}`, 'stderr');
  }
}

export { runPipeline };
