// electron/scoring.mjs — AI 评分：Anthropic API 调用、批量响应解析、分批并发评分、历史数据恢复。
// 依赖底层 util/state/config；被 pipeline/ipc 使用，不反向依赖它们。
import { resolve } from 'node:path';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { termLog, sleep, UNPACKED_ROOT } from './util.mjs';
import { apiConfig, cancelled } from './state.mjs';
import { JD_DIR } from './config.mjs';
import { formatComment, missingSectionLabels, SECTION_LABELS } from '../scripts/format-comment.mjs';
import { JD_SCREENING_HEADING, NO_RESUME_COMMENT, scoreFailedComment, isNonAiComment } from './score-comment.mjs';

// 待评分 / 已评分结果的文件名（输出目录根部与历史批次目录共用）
export const CANDIDATES_FILENAME = 'resume-candidates.json';
export const SCORED_FILENAME = 'scored-candidates.json';

// ===== AI 评分常量 =====
export const BATCH_SIZE = 3;              // 每批候选人数（3 人一批）
export const SCORE_CONCURRENCY = 5;       // 同时并发批数（5 批 × 3 人）
const MAX_RESUME_LEN = 4000;              // 每份简历截断，避免 prompt 过长
// 「输出规范」的节数由 SECTION_LABELS 决定（评语结构的唯一定义），提示词里别手写「1-4 节」
const SECTION_RANGE = `1-${Object.keys(SECTION_LABELS).length}`;

// ===== API 调用 =====
async function callClaudeAPI(prompt, { signal } = {}) {
  const url = `${apiConfig.url}/v1/messages`.replace(/\/+v1/, '/v1'); // 防双斜杠
  termLog(`[AI评分] 调 API： ${url}, model=${apiConfig.model}`);

  const res = await fetch(url, {
    signal,
    method: 'POST',
    headers: {
      'x-api-key': apiConfig.key,
      'content-type': 'application/json',
      'anthropic-version': '2023-06-01',
    },
    body: JSON.stringify({
      model: apiConfig.model,
      // deepseek 系列推理模型即使 thinking 禁用，代理仍会把思考包成 <antml-thinking> 文本块返回，
      // 占用大部分输出预算；预算不足时 JSON 答案被截断 → 解析失败。16000 保证完整答案落盘
      max_tokens: 16000,
      temperature: 0.3,
      thinking: { type: 'disabled' },
      messages: [{ role: 'user', content: prompt }],
    }),
  });

  if (!res.ok) {
    const errText = await res.text().catch(() => '');
    throw new Error(`API ${res.status}: ${errText.slice(0, 500)}`);
  }

  const data = await res.json();

  let text = null;

  if (Array.isArray(data.content)) {
    // 公司代理会把模型的「思考」包成 <antml-thinking> 文本块放在最前，真正的回答是后面的 text 块。
    // 拼所有块再剥掉思考块，在剩余文本里找 JSON
    const blocks = data.content.map(c => c.thinking || c.text || '').filter(Boolean);
    if (blocks.length > 0) {
      text = blocks
        .join('\n')
        .replace(/<antml-thinking>[\s\S]*?<\/antml-thinking>/g, '')
        .replace(/<thinking>[\s\S]*?<\/thinking>/g, '')
        .trim();
    }
  }
  // 回退：取 content[0].text（旧格式）
  if (!text && data.content?.[0]?.text) text = data.content[0].text;
  // OpenAI Chat 格式
  if (!text && data.choices?.[0]?.message?.content) text = data.choices[0].message.content;
  if (!text && typeof data === 'string') text = data;
  if (!text && data.response) text = typeof data.response === 'string' ? data.response : JSON.stringify(data.response);
  if (!text && data.text) text = typeof data.text === 'string' ? data.text : JSON.stringify(data.text);
  if (!text && data.message?.content) {
    text = typeof data.message.content === 'string' ? data.message.content : data.message.content[0]?.text || JSON.stringify(data.message.content);
  }
  if (!text && data.data?.choices?.[0]?.message?.content) text = data.data.choices[0].message.content;
  if (!text) text = JSON.stringify(data);

  if (!text) {
    termLog(`[AI评分] 完整返回： ${JSON.stringify(data).slice(0, 2000)}`, 'stderr');
    throw new Error('API 返回内容为空，请检查 API 地址和格式');
  }

  return text;
}

/**
 * 取一条 AI 返回里的结构化评分字段（模型偶尔漏字段，缺哪块就留 null，由解析层兜底）。
 * 只保留程序用得上的三个键
 */
function pickScoreDetail(item) {
  const dimensions = Array.isArray(item?.dimensions) ? item.dimensions : null;
  const qualifications = Array.isArray(item?.qualifications) ? item.qualifications : null;
  const education = item?.education && typeof item.education === 'object' ? item.education : null;
  if (!dimensions && !qualifications && !education) return null;
  return { dimensions, qualifications, education };
}

/**
 * 解析批量评分返回的 JSON 数组 [{candidateIndex, score, comment, dimensions, qualifications, education}]
 * 兼容 markdown 代码块包裹和前后多余文本
 */
function parseBatchScoreResponse(text) {
  if (!text) return null;

  const cleanText = text.replace(/^```(?:json)?\s*\n?/m, '').replace(/\n?```\s*$/m, '').trim();
  if (!cleanText) return null;

  let searchPos = 0;
  while (true) {
    const start = cleanText.indexOf('[', searchPos);
    if (start === -1) break;

    let depth = 0;
    let end = -1;
    for (let i = start; i < cleanText.length; i++) {
      if (cleanText[i] === '[') depth++;
      else if (cleanText[i] === ']') depth--;
      if (depth === 0) { end = i; break; }
    }

    if (end > start) {
      try {
        const parsed = JSON.parse(cleanText.slice(start, end + 1));
        if (Array.isArray(parsed) && parsed.length > 0) {
          const results = [];
          let valid = false;
          for (const item of parsed) {
            const idx = item?.candidateIndex ?? item?.index ?? null;
            const score = item?.score ?? item?.jobRelevanceScore ?? null;
            const comment = item?.comment ?? item?.jobRelevanceComment ?? item?.reason ?? null;
            const detail = pickScoreDetail(item);
            const ok = typeof idx === 'number' && typeof score === 'number' && typeof comment === 'string';
            results.push(ok
              ? { candidateIndex: idx, score, comment: formatComment(comment), detail }
              : { candidateIndex: idx ?? -1, score: score ?? 0, comment: comment ?? '（AI评分未生成评语）', detail });
            if (ok) valid = true;
          }
          if (valid) return results;
        }
      } catch {}
    }
    searchPos = start + 1;
  }

  return null;
}

// ===== 候选人数据恢复（历史批次重新评分用） =====
// 从解析后的数据里取「非空候选人数组」：兼容 {candidates:[...]} 和裸数组两种形状
export function nonEmptyCandidates(raw) {
  const arr = Array.isArray(raw) ? raw : raw?.candidates;
  return Array.isArray(arr) && arr.length > 0 ? arr : null;
}

export function hasScorableCandidates(dirPath) {
  return existsSync(resolve(dirPath, CANDIDATES_FILENAME))
    || existsSync(resolve(dirPath, SCORED_FILENAME));
}

// 清掉旧评分数值字段，确保重新评分时按全新一轮来
function stripScoreFields(candidates) {
  return candidates.map((c) => {
    const clone = { ...c };
    delete clone.jobRelevanceScore;
    delete clone.jobRelevanceComment;
    delete clone.scoreDetail;
    delete clone.matchScore;
    delete clone.totalScore;
    delete clone.recommendationLevel;
    delete clone.passed;
    delete clone.sourcePath;
    return clone;
  });
}

// 读某目录里的可评分候选人（待评分文件优先，其次已评分结果），返回 { job, candidates, raw } 或 null
export function readScorableCandidates(srcDir) {
  const pick = (name) => {
    const p = resolve(srcDir, name);
    if (!existsSync(p)) return null;
    try {
      const raw = JSON.parse(readFileSync(p, 'utf-8'));
      const candidates = nonEmptyCandidates(raw);
      if (!candidates) return null;
      const job = raw?.job || candidates.find(c => c?.positionInfo?.appliedJob)?.positionInfo?.appliedJob || '';
      return { job, candidates, raw };
    } catch { return null; }
  };
  return pick(CANDIDATES_FILENAME) || pick(SCORED_FILENAME);
}

// 把某历史目录的候选人还原成待评分文件（清掉旧分），写到 destPath。
// 返回 { job, count } 或 null（无数据/解析失败）
export function restoreScorableCandidates(srcDir, destPath) {
  const data = readScorableCandidates(srcDir);
  if (!data) return null;
  const out = { job: data.job, candidates: stripScoreFields(data.candidates) };
  writeFileSync(destPath, JSON.stringify(out, null, 2), 'utf-8');
  return { job: data.job, count: out.candidates.length };
}

// ===== 评分提示词 =====
// 构建某岗位的批量评分 prompt 生成器：读岗位 JD 文件 + 模板（只有文件 JD 这条路）
export function createPromptBuilder(positionName) {
  const templatePath = resolve(UNPACKED_ROOT, 'config', 'scoring-prompt-with-jd.md');
  let template;
  try {
    template = readFileSync(templatePath, 'utf-8');
  } catch {
    throw new Error(`未找到评分模板：${templatePath}`);
  }
  const dimensionsText = apiConfig.dimensions || '';
  const screeningCriteriaText = apiConfig.screeningCriteria || '';
  let jdContent = '';
  let jdDimensions = '';
  let jdScreeningCriteria = '';
  const safeName = String(positionName || '').replace(/[\\/:*?"<>|]/g, (c) => ({
    '\\': '＼', '/': '／', ':': '：', '*': '＊',
    '?': '？', '"': '＂', '<': '＜', '>': '＞', '|': '｜'
  })[c]);
  const jdFilePath = resolve(JD_DIR, safeName + '.txt');
  try {
    const raw = readFileSync(jdFilePath, 'utf-8').trim();
    if (raw) jdContent = raw;
    // 按 section 解析：优先取「核心评估维度及权重」和「任职资格关键筛选项」两个部分
    const dimMatch = raw.match(/核心评估维度及?权重[\s\S]*?(?=(任职资格关键筛选项|$))/);
    if (dimMatch) jdDimensions = dimMatch[0].trim();
    const criteriaMatch = raw.match(new RegExp(JD_SCREENING_HEADING + '[\\s\\S]*$'));
    if (criteriaMatch) jdScreeningCriteria = criteriaMatch[0].trim();
  } catch {}
  if (!jdContent && !dimensionsText) {
    termLog('[AI评分] ⚠ 未找到岗位描述，请检查目标岗位的 JD 文件', 'stderr');
  }

  const criteriaSource = jdScreeningCriteria || jdContent || screeningCriteriaText;
  const dims = jdDimensions || jdContent || dimensionsText;

  const build = (cands) => {
    let p = template
      .replace('{dimensions}', dims)
      .replace('{screeningCriteria}', criteriaSource);

    // 拼接本批所有候选人的简历（文本来自上传文件；基础信息/教育经历由程序从文本里解析）
    const resumeSections = cands.map((c, i) => {
      const resumeForAI = (c.resumeText || '').length > MAX_RESUME_LEN
        ? (c.resumeText || '').slice(0, MAX_RESUME_LEN) + '\n\n…（后续内容略）'
        : (c.resumeText || '（无）');
      const eduList = Array.isArray(c.educationExperience) && c.educationExperience.length > 0
        ? c.educationExperience.map(e =>
            `- ${e.time || ''} | ${e.school || ''} | ${e.major || ''} | ${e.degree || ''}`.replace(/ \| $/, '')).join('\n')
        : '- 无';
      return `=== 候选人 ${i + 1}/${cands.length} ===\n` +
        `姓名：${c.basicInfo?.name || '未知'}\n` +
        `学历：${c.basicInfo?.education || '未知'}\n` +
        `教育经历（程序从简历文本解析，供参考）：\n${eduList}\n` +
        `工作年限：${c.basicInfo?.workYears || '未知'}\n` +
        `简历原文（由上传的简历文件提取，扫描件 / 图片为 OCR 识别，可能有识别误差）：\n${resumeForAI}`;
    }).join('\n\n');

    p = p.replace('{resumeText}', resumeSections);

    // 附加批量输出格式要求。schema 只写一遍（每条重复一遍会白烧几百 token）
    p += `\n\n重要：本次请求要求 JSON 输出。请为本批 ${cands.length} 位候选人每人输出一条，严格只输出一个 JSON 数组（不要包含任何其他内容，不要用 markdown 代码块包裹），元素形如：\n` +
      `[\n` +
      `  {\n` +
      `    "candidateIndex": 0,\n` +
      `    "score": <0-100的整数，与评语中的匹配度评分一致>,\n` +
      `    "comment": "<按上文「输出规范」写出的完整评语，${SECTION_RANGE} 节一节都不能少，用\\n换行>",\n` +
      `    "dimensions": [{"name": "<维度名>", "weight": <权重整数>, "score": <0-100整数>}, ...三个维度都要有],\n` +
      `    "qualifications": [{"name": "<条件名，照抄原文>", "tier": "hard" 或 "preferred", "verdict": "pass" 或 "fail" 或 "pending"}, ...每个条件一条，硬性与优先混在一处的要拆成两条],\n` +
      `    "education": {"firstDegree": "<第一学历，写成 学校 | 专业 | 学历层次 | 就读时间 | 全日制/非全日制>"}\n` +
      `  }\n` +
      `]\n` +
      `数组共 ${cands.length} 条，candidateIndex 依次为 ${cands.map((_, i) => i).join('、')}。` +
      `其中 dimensions / qualifications / education 三个字段是给系统算分用的，必须与评语内容一致（分数由系统按它们重算，评语里的数字只作说明）。\n` +
      `⚠ comment 是给招聘人员看的正文，必须按「输出规范」写全 ${SECTION_RANGE} 节。dimensions / qualifications / education 只是同一份结论的结构化副本，` +
      `**不能替代 comment 里的第 3 节（任职资格的匹配情况）和第 4 节（学历硬性门槛核查）**——写了结构化字段，也仍要把逐条结论和学历核查写进 comment。`;
    return p;
  };
  return { build };
}

// 执行一批评分（含失败重试/整批失败拆单重试/设 0 分兜底），原地写入 batch 内候选人的分数。
// run: { signal, buildBatchPrompt, onBatchDone(batch) }
export async function scoreOneBatch(batch, run) {
  if (cancelled) return;

  const prompt = run.buildBatchPrompt(batch);

  const applyResult = (c, r) => {
    c.jobRelevanceScore = r.score;
    c.jobRelevanceComment = r.comment;
    c.scoreDetail = r.detail;
  };
  const nameOf = (c, i = 0) => c.basicInfo?.name || c.sourceFile || `候选人${i + 1}`;
  const batchNames = batch.map((c) => nameOf(c)).join('、');
  termLog(`[AI评分] 评分批： ${batchNames}`);

  // 最多重试 2 次
  let lastError = null;
  for (let retry = 0; retry <= 2; retry++) {
    if (cancelled) return;
    try {
      const text = await callClaudeAPI(prompt, { signal: run.signal });
      const results = parseBatchScoreResponse(text);
      if (results && results.length > 0) {
        for (const r of results) {
          const idx = r.candidateIndex;
          if (idx >= 0 && idx < batch.length) {
            applyResult(batch[idx], r);
            termLog(`  ✓ ${nameOf(batch[idx], idx)}： ${r.score}分`);
          }
        }
        lastError = null;
        break;
      }
      lastError = new Error('解析失败（无有效JSON）');
      if (retry < 2) {
        termLog(`  ⚠ 解析失败，${retry + 1}/2 重试`, 'stderr');
        await sleep(2000);
      }
    } catch (err) {
      if (run.signal?.aborted) throw err;
      lastError = err;
      if (retry < 2) {
        termLog(`  ⚠ 请求失败： ${err.message}，${retry + 1}/2 重试`, 'stderr');
        await sleep(2000);
      }
    }
  }

  // 失败批的候选人设 0 分
  if (lastError) {
    // 兜底：多人的批整体失败时，拆成单候选人逐个重试（单候选人 prompt 触发模型过度思考的概率远低于多人批）
    if (batch.length > 1) {
      let recovered = 0;
      termLog(`  ↻ 批次评分失败（${lastError.message}），改为逐人重试 ${batch.length} 人`, 'stderr');
      for (const c of batch) {
        if (cancelled) return;
        const singlePrompt = run.buildBatchPrompt([c]);
        const nm = nameOf(c);
        let singleError = null;
        for (let retry = 0; retry <= 2; retry++) {
          if (cancelled) return;
          try {
            const text = await callClaudeAPI(singlePrompt, { signal: run.signal });
            const results = parseBatchScoreResponse(text);
            if (results && results.length > 0 && typeof results[0].score === 'number') {
              applyResult(c, results[0]);
              termLog(`  ✓ ${nm}： ${results[0].score}分（逐人重试）`);
              recovered++;
              singleError = null;
              break;
            }
            singleError = new Error('解析失败（无有效JSON）');
          } catch (err) {
            if (run.signal?.aborted) throw err;
            singleError = err;
          }
          if (retry < 2) await sleep(2000);
        }
        if (singleError) {
          c.jobRelevanceScore = 0;
          c.jobRelevanceComment = scoreFailedComment(singleError.message);
        }
      }
      termLog(`  ↻ 逐人重试完成：成功 ${recovered}/${batch.length} 人`, 'stderr');
    } else {
      for (const [i, c] of batch.entries()) {
        if (typeof c.jobRelevanceScore === 'number') continue; // 逐人重试时已出分的不要覆盖
        c.jobRelevanceScore = 0;
        c.jobRelevanceComment = scoreFailedComment(lastError.message);
        termLog(`  ✗ ${nameOf(c, i)} 评分失败： ${lastError.message}`, 'stderr');
      }
    }
  }

  // 评语缺节补救：模型拿到结构化字段后，常把第 3/4 节当成字段、正文只写到「匹配度评分」就收尾。
  // 分数不受影响（仍按结构化字段算），但评语是给人看的，挑出来单独重问一次、要求把正文补全；
  // 只有补全后确实更完整才替换（别用更差的回答覆盖）
  const incomplete = batch
    .map((c) => ({
      c,
      missing: c.jobRelevanceComment && !isNonAiComment(c.jobRelevanceComment)
        ? missingSectionLabels(c.jobRelevanceComment) : [],
    }))
    .filter((x) => x.missing.length > 0);
  if (incomplete.length > 0) {
    termLog(`  ⚠ ${incomplete.length} 人评语缺节，逐人补全一次`, 'stderr');
    for (const { c, missing } of incomplete) {
      if (cancelled) return;
      const nm = nameOf(c);
      const prompt = run.buildBatchPrompt([c]) +
        `\n\n上一次的回答里 comment 正文缺少「${missing.join('」「')}」小节。` +
        `请重新输出这一位候选人：comment 必须按「输出规范」把 ${SECTION_RANGE} 节全部写全（结构化字段只是副本，不能替代正文），其余字段照旧。`;
      try {
        const text = await callClaudeAPI(prompt, { signal: run.signal });
        const r = (parseBatchScoreResponse(text) || [])[0];
        if (!r || typeof r.score !== 'number') continue;
        const after = missingSectionLabels(r.comment).length;
        // 补全只管正文：原结果带结构化字段、这次没带时不能换上去，否则收尾会从「按字段算」退回「按评语解析」
        if (after >= missing.length || (c.scoreDetail && !r.detail)) continue;
        applyResult(c, r);
        termLog(`  ✓ ${nm}： 评语已补全${after > 0 ? `（仍缺 ${after} 节）` : ''}`);
      } catch (err) {
        if (run.signal?.aborted) throw err;
        termLog(`  ⚠ ${nm}： 评语补全失败，保留原评语（${err.message}）`, 'stderr');
      }
    }
  }

  run.onBatchDone(batch);
}

// 滑动窗口并发执行一批批的评分（并发上限 SCORE_CONCURRENCY）
async function runBatchWindow(batches, run) {
  const executing = new Set();
  const start = (batch) => {
    const promise = scoreOneBatch(batch, run).finally(() => executing.delete(promise));
    executing.add(promise);
  };
  for (let i = 0; i < Math.min(SCORE_CONCURRENCY, batches.length); i++) {
    if (cancelled) break;
    start(batches[i]);
  }
  for (let i = SCORE_CONCURRENCY; i < batches.length; i++) {
    if (cancelled) break;
    await Promise.race(executing);
    if (cancelled) break;
    start(batches[i]);
  }
  await Promise.allSettled(executing);
}

// 全量评分一位岗位下的候选人（3 人一批、并发窗口），原地写入分数。
export async function scoreCandidateList(candidates, { jobName, signal, onBatchDone } = {}) {
  if (cancelled) return;
  const withResume = [];
  for (const c of candidates) {
    if (c.resumeText) {
      withResume.push(c);
    } else {
      c.jobRelevanceScore = 0;
      c.jobRelevanceComment = NO_RESUME_COMMENT;
      onBatchDone?.([c]);
    }
  }
  if (withResume.length === 0) return;

  const { build: buildBatchPrompt } = createPromptBuilder(jobName);
  const batches = [];
  for (let i = 0; i < withResume.length; i += BATCH_SIZE) {
    batches.push(withResume.slice(i, i + BATCH_SIZE));
  }
  termLog(`[AI评分] 岗位「${jobName}」： ${withResume.length} 人，${batches.length} 批，并发 ${SCORE_CONCURRENCY} 批`);
  await runBatchWindow(batches, { signal, buildBatchPrompt, onBatchDone });
}
