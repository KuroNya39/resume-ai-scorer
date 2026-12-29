// scripts/export-fields.mjs — Excel 导出的字段表与样式配置
// 「有哪几列、每列怎么取值、怎么分组、什么底色/对齐/列宽」全在这一个文件里。
// 加一列：先在 FIELD_CONFIG 里加一项，再把它挂进 FIELD_GROUPS（分组才认它）——
// 两处都改才出得来，别只改一处。
import { summarizeScoredCandidate, dimensionScores } from './scored-candidate.mjs';
import { parseWorkExperienceFromResume } from './resume-parse.mjs';

// ===== 字段配置 =====
// 期望信息：简历正文里那一块有几种排版，最终都归到同一套归类：
//   ① 截图 OCR 的排版：标题后面直接粘着一排用 | 隔开的值，标签还可能被 OCR 粘进上一行：
//      32 岁 | 6 年 | 硕士 | 在职-考虑机会…期望职位深圳 | 驱动开发工程师 | 行业不限 | 30-50K
//   ② 标题独占一行，下面每行一个值（PDF / Word 文本）：城市 / 岗位 / 行业 / 薪资
//   两种排版的值顺序一致（「行业不限」也是行业值）。
// 小节标题有「期望职位」「求职期望」「最近关注」几种写法（实测同一批 10 份简历里三种都出现过）。
// 注意 ② 只对**带换行**的简历文本有效 —— PDF / Word 与截图 OCR 出来的文本都保留换行（实测
// output 里的简历正文 70~110 个换行）；万一文本被压成了一行，② 会认不到、留空，不会认错。
const EXPECT_SECTION_HEADS = ['最近关注', '期望职位', '求职期望', '求职意向', '期望岗位'];
// 简历里其它小节标题，用来判断「期望」块到哪儿结束
const RESUME_SECTION_HEADS = [
  '工作经历', '教育经历', '项目经历', '实习经历', '专业技能', '自我评价', '社团经历',
  '证书', '语言能力', '牛人分析器', '牛人最近7天沟通过的职位', '查看全部', '经历描述',
];
// 薪资写法只在这一处定义：整值校验、卡片期望行取薪资都由它拼
const SALARY_SRC = '\\d+(?:\\.\\d+)?\\s*[-~－—至]\\s*\\d+(?:\\.\\d+)?\\s*[Kk千万Ww]|\\d+\\s*[Kk千万Ww]|面议|薪资面议';
const SALARY_LINE_RE = new RegExp(`^(?:${SALARY_SRC})$`);
const PIPE_RE = /[|｜]/;
const LEAD_COLONS_RE = /^[：:]+/;
// 一次找出标题（OCR 的排版里标题常出现在行中间），不用逐行 includes 五遍
const EXPECT_HEAD_RE = new RegExp(EXPECT_SECTION_HEADS.join('|'), 'g');
const DATE_LINE_RE = /^\d{4}\s*[.\-/年]/;

// 每人只算一次。下面几个字段是「一次导出里每人各取一次」的（四个期望字段共用一份解析结果，
// 活跃度/求职状态/期望字段共用一份拼接文本），不缓存就是同一份简历反复切行、反复拼接。
// 缓存以候选人为键：transformCandidates 对每人只做一次浅拷贝，整行字段拿到的都是同一个对象，
// 所以命中正常，且拷贝在本次导出结束后即成垃圾、WeakMap 条目随之回收。
const memoByCandidate = (fn) => {
  const cache = new WeakMap();
  return (c) => {
    if (!cache.has(c)) cache.set(c, fn(c));
    return cache.get(c);
  };
};

// 展示行（档位 / 匹配度评分 / 排版后的评语）走与完成页、候选人查询同一份映射，Excel 不再自己算一遍
const displayRowOf = memoByCandidate(summarizeScoredCandidate);

// AI 评分拆出来的三个维度列：字段名、表头、取第几维。FIELD_CONFIG、二级分组、列宽都从这里派生，
// 加一维或调顺序只改这一处
const DIM_FIELDS = [0, 1, 2].map((i) => ({ key: `dim${i + 1}Score`, header: `维度${i + 1}得分`, idx: i }));

// 三个维度列各取一次，解析评语只做一遍
const dimScoresOf = memoByCandidate((c) => dimensionScores(c.scoreDetail, c.jobRelevanceComment));
/** 第几维的得分；该候选人没有这一维时留空，不补 0（0 分是有效值，混在一起会误读） */
const dimScoreOf = (idx) => (c) => dimScoresOf(c)[idx]?.score ?? '';

// 前两项固定是城市、岗位；剩下的项里，像薪资的当薪资，第一个不是薪资的当行业。
// maxIndustryLen 给行业一个长度上限：OCR 那种一行值的排版容易把后续正文一起切进来，收得更紧。
const classifyExpectValues = (values, maxIndustryLen) => {
  const out = { expectCity: values[0], expectPosition: values[1] };
  for (const v of values.slice(2)) {
    if (SALARY_LINE_RE.test(v)) { if (!out.expectSalary) out.expectSalary = v; continue; }
    if (!out.expectIndustry && v.length <= maxIndustryLen) out.expectIndustry = v;
  }
  return out;
};

const parseExpectSection = memoByCandidate((c) => {
  const text = c.resumeText || '';
  if (!text) return null;
  const lines = text.split(/\r?\n/).map(s => s.trim());

  // ① OCR 排版：标题和值在同一行。先认这种，命中就不再看下一段的标题行。
  //    「后面带 |」是硬条件；「必须有像薪资的一项」是第二道——正文里恰好提到
  //    「期望职位… | …」不会带薪资，据此排除误命中。城市/岗位长度离谱也整行放弃。
  for (const line of lines) {
    EXPECT_HEAD_RE.lastIndex = 0;
    let m;
    while ((m = EXPECT_HEAD_RE.exec(line)) !== null) {
      const rest = line.slice(m.index + m[0].length);
      if (!PIPE_RE.test(rest)) continue;
      const values = rest.split(PIPE_RE).map(s => s.trim().replace(LEAD_COLONS_RE, '')).filter(Boolean);
      if (values.length < 2 || values[0].length > 20 || values[1].length > 30) continue;
      // 值里可能混着「期望薪资：30-35K」这种带标签的写法（BOSS 导出 PDF 头部一行），
      // 先按标签取，剩下的没标签值再按顺序归类
      const { out, unlabeled } = splitLabeledValues(values);
      const hasSalary = !!out.expectSalary || unlabeled.some(v => SALARY_LINE_RE.test(v));
      if (!hasSalary) continue;
      if (unlabeled.length >= 2) return { ...classifyExpectValues(unlabeled, 30), ...out };
      if (Object.keys(out).length > 0) {
        // 带标签值之外只剩一个短值，一般是岗位（「求职意向：软件测试 | 期望薪资：30-35K | 期望城市：深圳」）
        if (!out.expectPosition && unlabeled.length === 1 && unlabeled[0].length <= 30) out.expectPosition = unlabeled[0];
        return out;
      }
    }
  }

  // ② 标题独占一行：下面每行一个值
  const headIdx = lines.findIndex(l => EXPECT_SECTION_HEADS.includes(l));
  if (headIdx < 0) return null;
  const values = [];
  for (let i = headIdx + 1; i < lines.length && values.length < 6; i++) {
    const l = lines[i];
    if (!l) continue;
    if (RESUME_SECTION_HEADS.includes(l)) break;
    if (l.length > 40) break;       // 长句 = 已经进正文了
    if (DATE_LINE_RE.test(l)) break; // 日期行 = 已经进经历区了
    values.push(l);
  }
  // 行业长度由上面「超过 40 字就停」兜住，这里不用再限
  const { out, unlabeled } = splitLabeledValues(values);
  if (Object.keys(out).length > 0) {
    // 「求职期望」下面写成「期望城市：深圳 / 期望岗位：产品总监」这种带标签的行，按标签取；
    // 剩下没标签的值再按顺序归类，标签认出的字段优先
    const classified = unlabeled.length >= 2 ? classifyExpectValues(unlabeled, 40) : {};
    return { ...classified, ...out };
  }
  return values.length >= 2 ? classifyExpectValues(values, 40) : null;
});

// 期望信息带标签的写法（「期望城市：深圳」这类）。
// 取值遇到 | 就停：BOSS 导出的 PDF 头部是「个人情况 | 期望薪资：30-60K | 期望城市：深圳」一行，
// 不把 | 排除掉就会把后面的「| 期望城市：深圳」一起吞进薪资里。
const EXPECT_LABEL_RES = {
  expectCity: /(?:(?:期望|意向|目标)(?:城市|地点|工作城市|工作地点)|工作(?:城市|地点))\s*[：:]\s*([^\n\r，,。;；|｜]{1,20})/,
  expectPosition: /(?:(?:期望|意向|目标)(?:职位|岗位|职业)|求职(?:意向|目标|岗位)|应聘(?:职位|岗位))\s*[：:]\s*([^\n\r，,。;；|｜]{1,30})/,
  expectIndustry: /(?:期望|意向)行业\s*[：:]\s*([^\n\r，,。;；|｜]{1,30})/,
  expectSalary: /(?:期望(?:薪资|薪水|月薪|年薪|待遇|工资)|薪资要求)\s*[：:]\s*([^\n\r，,。;；|｜]{1,20})/,
};

function findLabeled(text, re) {
  if (!text) return '';
  const m = text.match(re);
  return m ? m[1].trim() : '';
}

// 从一组「带标签的行」里取期望字段；返回已识别的字段和未识别的行
function splitLabeledValues(values) {
  const out = {};
  const unlabeled = [];
  for (const v of values) {
    let hit = false;
    for (const [key, re] of Object.entries(EXPECT_LABEL_RES)) {
      const val = findLabeled(v, re);
      if (val) {
        if (!out[key]) out[key] = val;
        hit = true;
      }
    }
    if (!hit) unlabeled.push(v);
  }
  return { out, unlabeled };
}

// BOSS 导出 PDF 的头部期望行：「20年工作经验 | 产品总监 | 期望薪资：30-60K | 期望城市：深圳」。
// 带标签的按标签取；没标签的短字段（如「产品总监」）当期望岗位，个人情况类字段跳过。
const EXPECT_HEADER_META_RE = /^(?:男|女|已婚|未婚|在职|离职|随时到岗|应届生|\d{1,2}\s*岁|\d{1,2}\s*年(?:以上)?(?:工作)?经验|本科|硕士|博士|大专|专科|高中|中专|MBA|EMBA)$/;
const parseExpectHeaderLine = memoByCandidate((c) => {
  const text = c.resumeText || '';
  if (!text) return null;
  const lines = text.split(/\r?\n/).map(s => s.trim()).filter(Boolean).slice(0, 12);
  for (const line of lines) {
    if (!PIPE_RE.test(line) || !/期望|求职/.test(line)) continue;
    const fields = line.split(PIPE_RE).map(s => s.trim()).filter(Boolean);
    const out = {};
    for (const f of fields) {
      let hit = false;
      for (const [key, re] of Object.entries(EXPECT_LABEL_RES)) {
        const val = findLabeled(f, re);
        if (val) {
          if (!out[key]) out[key] = val;
          hit = true;
        }
      }
      if (hit || EXPECT_HEADER_META_RE.test(f) || EXPECT_SECTION_HEADS.includes(f)) continue;
      if (!out.expectPosition && f.length <= 30) { out.expectPosition = f; continue; }
      // 头部行里剩下的短中文词多半是城市（如「求职目标：高级软件测试工程师 / 软件项目负责人 | 深圳」）
      if (!out.expectCity && /^[一-龥]{2,6}$/.test(f) && !/不限|经验|岁|到岗|在职|离职|应届|本科|硕士|博士|大专|专科|高中|中专/.test(f)) {
        out.expectCity = f;
      }
    }
    if (Object.keys(out).length > 0) return out;
  }
  return null;
});

// 顺序：结构化字段 → 简历正文的「期望」区块（两种排版已在 parseExpectSection 里归一）
// → 头部的期望行 → 带标签的写法
function expectOf(c, key) {
  let structured = String(c.positionInfo?.[key] || c.basicInfo?.[key] || '').trim();
  if (structured && key === 'expectSalary' && !SALARY_LINE_RE.test(structured)) structured = '';
  if (structured) return structured;
  const section = parseExpectSection(c);
  if (section && section[key]) return section[key];
  const header = parseExpectHeaderLine(c);
  if (header && header[key]) return header[key];
  return findLabeled(c.resumeText || '', EXPECT_LABEL_RES[key]);
}

// 最近一段工作：导出时重新从简历正文认一次（把公司/职位/时间三列一起修正），
// 认不出来再退回导入时存下的 workExperience[0]——修完解析规则后重新导出已有批次也能补上。
const fixTimeText = (t) => {
  const s = String(t || '').trim();
  return /今$/.test(s) && !/至今$/.test(s) ? s.slice(0, -1) + '至今' : s;
};
const currentWorkOf = memoByCandidate((c) => {
  const parsed = parseWorkExperienceFromResume(c.resumeText || '');
  const p = parsed.find(w => !w.embedded && (w.company || w.position)) || null;
  const stored = c.workExperience?.[0] || {};
  return {
    company: p?.company || stored.company || '',
    position: p?.position || stored.position || '',
    time: fixTimeText(p?.time || stored.time || ''),
  };
});
const tenureOf = (c) => currentWorkOf(c).time;

// AI 评语排版统一收口到 ./format-comment.mjs（软件内完成页与 Excel 共用同一份），此处只导入使用
export const FIELD_CONFIG = {
  fileName: {
    header: '文件名',
    extract: (c) => c.sourceFile || '',
  },
  name: {
    header: '姓名',
    extract: (c) => c.basicInfo?.name || c.sourceFile || '',
  },
  // AI 评分拆成三组：档位（星级）/ 最终分 / 三个维度分。
  // 维度列按序号命名是刻意的：每个岗位的维度名各不相同，按名称做表头会让不同 sheet 的列义漂移
  tier: {
    header: '档位',
    extract: (c) => '★'.repeat(displayRowOf(c).tier),
  },
  matchScore: {
    header: '匹配度评分',
    extract: (c) => displayRowOf(c).score,
  },
  ...Object.fromEntries(DIM_FIELDS.map(({ key, header, idx }) => [key, { header, extract: dimScoreOf(idx) }])),
  age: {
    header: '年龄',
    extract: (c) => c.basicInfo?.age || '',
  },
  workYears: {
    header: '工作年限',
    extract: (c) => c.basicInfo?.workYears || '',
  },
  // 教育经历展开为4列，extract 第二个参数 rowIdx 表示该候选人的第几段教育
  eduTime: {
    header: '时间',
    extract: (c, rowIdx) => c.educationExperience?.[rowIdx]?.time || '',
  },
  eduSchool: {
    header: '学校',
    extract: (c, rowIdx) => c.educationExperience?.[rowIdx]?.school || '',
  },
  eduMajor: {
    header: '专业',
    extract: (c, rowIdx) => c.educationExperience?.[rowIdx]?.major || '',
  },
  eduDegree: {
    header: '学历',
    extract: (c, rowIdx) => {
      const degree = c.educationExperience?.[rowIdx]?.degree;
      if (degree) return degree;
      // 后备：educationExperience 为空时在第1行显示最高学历
      if (rowIdx === 0 && (!c.educationExperience || c.educationExperience.length === 0)) {
        return c.basicInfo?.education || '';
      }
      return '';
    },
  },
  jobRelevanceScore: {
    header: '岗位相关性分',
    extract: (c) => c.jobRelevanceScore ?? '',
  },
  jobRelevanceComment: {
    header: 'AI评语',
    extract: (c) => displayRowOf(c).comment,
  },
  recommendationLevel: {
    header: '推荐等级',
    extract: (c) => c.recommendationLevel || '',
  },
  // 「在职」三项取自工作经历第一段（最近一段）；已离职的候选人这里显示的是他最近一份工作
  currentCompany: {
    header: '在职企业',
    extract: (c) => currentWorkOf(c).company,
  },
  currentPosition: {
    header: '在职岗位',
    extract: (c) => currentWorkOf(c).position,
  },
  currentTenure: {
    header: '在职时间',
    extract: (c) => tenureOf(c),
  },
  expectCity: {
    header: '期望城市',
    extract: (c) => expectOf(c, 'expectCity'),
  },
  expectPosition: {
    header: '期望岗位',
    extract: (c) => expectOf(c, 'expectPosition'),
  },
  expectIndustry: {
    header: '期望行业',
    extract: (c) => expectOf(c, 'expectIndustry'),
  },
  expectSalary: {
    header: '期望薪资',
    extract: (c) => expectOf(c, 'expectSalary'),
  },
  resumeText: {
    header: '简历原文',
    extract: (c) => c.resumeText || '',
  },
};

// 教育经历子字段列表（在列标题行合并为"教育经历"，子标题行显示具体字段名）。
// 「哪些列属于教育经历」由下面的 SUB_GROUPS 引用它，别再在合并、样式里另写一份
const EDU_SUB_FIELDS = ['eduSchool', 'eduMajor', 'eduDegree', 'eduTime'];

// AI 评分拆出来的数值列：表头第二级合并成一块「AI评分」，第三级才是列名
const AI_SCORE_SUB_FIELDS = ['tier', 'matchScore', ...DIM_FIELDS.map((d) => d.key)];

// 表头第二级的分组（Row 1 是 FIELD_GROUPS 的分组标题，Row 2 是这里，Row 3 才是列名）。
// 「哪些列属于哪个二级分组」只按这两张表判，别再在合并、样式里各写一份
export const SUB_GROUPS = [
  { label: 'AI评分', fields: AI_SCORE_SUB_FIELDS },
  { label: '教育经历', fields: EDU_SUB_FIELDS },
];
export const SUB_GROUP_OF = new Map(SUB_GROUPS.flatMap(g => g.fields.map(f => [f, g])));

// 默认导出字段顺序。
// 注意：同一分组的成员必须相邻（合并表头按「最小下标 ~ 最大下标」算）——AI 评分的五个数值列、
// 教育经历四个子字段，中间都别插别的字段，否则会被并进那条合并标题里
export const DEFAULT_FIELDS = [
  'fileName',
  'name',
  ...AI_SCORE_SUB_FIELDS,
  'jobRelevanceComment',
  'age',
  'workYears',
  'eduSchool',
  'eduMajor',
  'eduDegree',
  'eduTime',
  'currentCompany',
  'currentPosition',
  'currentTenure',
  'expectCity',
  'expectPosition',
  'expectIndustry',
  'expectSalary',
  'resumeText',
];

// ===== 分组配置 =====
// 用字段名列出成员，**不写列下标**：列区间由 createStyledSheet 按实际列序算。
// 写死下标的话，DEFAULT_FIELDS 插一个字段、或 --fields 只导一部分，区间就整体错位；
// 而且错了不报错 —— 区间落空那步直接跳过，只会静默少一条标题条。
// 组内成员在 DEFAULT_FIELDS 里必须连续（标题条是一整条，合并要一个区间）。
// headerFill / headerText 是分组标题条（表头第 1 行）的底色与字色。
// 注意这三个底色是亮色（相对亮度 0.24~0.56），白字对比度只有 3.56 / 3.06 / 1.71 —— 都低于
// 「正文级文字 4.5」那条线，黄色那条尤其浅。这是选定的配色，不是疏漏；真要压白字得把底色压深
// （深一档的蓝/绿/黄），但那样就不是这三个色了。
// 三组必须各不相同：相邻两组同色时，两条标题条会连成一整条，分组边界就看不出来了。
export const FIELD_GROUPS = [
  {
    label: 'AI分析',
    fields: [...AI_SCORE_SUB_FIELDS, 'jobRelevanceComment'],
    headerFill: 'FF4285F4', headerText: 'FFFFFFFF', // 蓝
  },
  {
    label: '基本信息',
    fields: [
      'age', 'workYears',
      ...EDU_SUB_FIELDS,
      'currentCompany', 'currentPosition', 'currentTenure',
    ],
    headerFill: 'FF34A853', headerText: 'FFFFFFFF', // 绿
  },
  { label: '求职期望', fields: ['expectCity', 'expectPosition', 'expectIndustry', 'expectSalary'], headerFill: 'FFFBBC05', headerText: 'FFFFFFFF' }, // 黄
];
// 字段 → 所属分组（没有分组标题的字段查不到）。按表头、底色两处都查它，别再各写一遍 find/includes
export const FIELD_GROUP_OF = new Map(FIELD_GROUPS.flatMap(g => g.fields.map(f => [f, g])));

// ===== 字段样式配置 =====
// exceljs 的纯色填充写法很啰嗦，同色的字段又多，收一个工厂函数
export const solidFill = (argb) => ({ type: 'pattern', pattern: 'solid', fgColor: { argb } });

// 列底色一个语义小分块一种色相，全部取浅色（明度 L* 都在 91 以上、彩度 C* 都不超过 16）。
// 这里**不跟标题条的色相挂钩**：分组由标题条那条带子表达，列底色只管「把相邻的列分开」。
// 所以配色唯一的硬约束是相邻两列要够开 —— 浅色之间色差本就小，不够就糊成一片
// （实测相邻的异色列 ΔE 全部 ≥ 10.5，最紧的是 AI 评分数值列 → AI评语）。
const FIELD_TINTS = {
  name: 'FFDBEAF6',      // 淡蓝
  aiScore: 'FFFCF3D5',   // 淡黄
  aiComment: 'FFE1F0DC', // 淡绿
  status: 'FFFBE3EA',    // 淡粉
  tenure: 'FFDCF0F3',    // 淡青
  edu: 'FFFCE9D6',       // 淡橙
  expect: 'FFEBE4F7',    // 淡紫
  plain: 'FFF2F2F2',     // 中性灰
};

// 字段 → 用哪个底色。同色的字段写在同一行：改色只动 FIELD_TINTS，改归属只动这里
const FIELD_TINT_BY_FIELD = {
  // 文件名是元信息，用中性灰；与右侧姓名的淡蓝相邻，色差足够把两列分开
  fileName: 'plain',
  name: 'name',
  // AI 评分的五个数值列同属一块，共用一色；列与列之间靠细边框分开
  ...Object.fromEntries(AI_SCORE_SUB_FIELDS.map((f) => [f, 'aiScore'])),
  jobRelevanceComment: 'aiComment',
  // 个人情况
  age: 'status', workYears: 'status',
  // 教育经历
  eduSchool: 'edu', eduMajor: 'edu', eduDegree: 'edu', eduTime: 'edu',
  // 在职情况
  currentCompany: 'tenure', currentPosition: 'tenure', currentTenure: 'tenure',
  // 求职期望
  expectCity: 'expect', expectPosition: 'expect', expectIndustry: 'expect', expectSalary: 'expect',
  resumeText: 'plain',
};

// 除底色外还要额外样式的字段：长文本左对齐 + 自动换行
const FIELD_ALIGNMENTS = {
  // 文件名常带岗位、城市、届别等前缀，比较长，允许换行完整显示
  fileName: { horizontal: 'left', vertical: 'middle', wrapText: true },
  jobRelevanceComment: { horizontal: 'left', vertical: 'top', wrapText: true },
  resumeText: { horizontal: 'left', vertical: 'top', wrapText: true },
};

// 数据行里另设字体的字段：星级（★）大一号、橙色，扫表时一眼定位档位
export const FIELD_FONTS = {
  tier: { size: 14, color: { argb: 'FFFFA500' } },
};

// 由上面两张表拼出「字段 → 样式」。上面只写数据，这里只写拼法，加字段不必再抄一遍
export const FIELD_STYLES = Object.fromEntries(
  Object.entries(FIELD_TINT_BY_FIELD).map(([field, tint]) => {
    const style = { fill: solidFill(FIELD_TINTS[tint]) };
    if (FIELD_ALIGNMENTS[field]) style.alignment = FIELD_ALIGNMENTS[field];
    return [field, style];
  })
);

// 列宽（Excel 的宽度单位约等于一个数字字符，一个汉字占 2 个单位）。不在表里的列用常规宽
export const COL_WIDTHS = {
  fileName: 24, // 文件名一般 20~40 个单位宽，窄一点、靠自动换行完整显示
  // AI 评分那几列装的都是 2~3 个字 / 三位数，按表头文字定宽（一个汉字占 2 单位）
  tier: 15,         // ★★★★★：星号在中文字体里按全角宽算，8 放不下五星（表头「档位」本身只要 4）
  matchScore: 12,   // 表头「匹配度评分」正好 10 单位，留一点余量
  ...Object.fromEntries(DIM_FIELDS.map((d) => [d.key, 12])), // 同上，「维度N得分」
  jobRelevanceComment: 90, // 评语是长段落，要给够
  resumeText: 60,          // 简历全文更长，但太宽会把整表撑得没法看，取 60 靠自动换行 + 固定行高截断
  // 学校与专业同宽（两列内容同类，宽度不一致会显得参差）。取值按较长的一类定：
  // 中文校名一般 4~10 字，专业名最长到 11 字左右（「机械设计制造及其自动化」）；
  // 22 够放下 11 字，又只比常规列(18)宽一点，不会空出一大截
  eduSchool: 22,
  eduMajor: 22,
  eduTime: 18,   // 「2020.09 - 2024.06」这类，比常规列窄一档
  eduDegree: 8,  // 「本科」两个字，最窄
};
export const DEFAULT_COL_WIDTH = 18;

// 行高（磅）。每个候选人统一占 ROW_BLOCK_HEIGHT，不再按内容撑高 —— 理由见 createStyledSheet 里的说明。
// 与表头那三行（28/24/20，见「5. 设置行高」）无关：那两个是表头、这两个是数据行，别顺手合并
export const ROW_BLOCK_HEIGHT = 409; // 表格单行上限 409.5 磅，取 409 留一点余量
export const BASE_ROW_HEIGHT = 24;   // 数据行基础行高；候选人占多行时（多条教育经历）块内换行也用这个

// 默认对齐方式：垂直居中、水平居中
export const DEFAULT_ALIGNMENT = { horizontal: 'center', vertical: 'middle' };

// 通用边框：细实线
export const THIN_BORDER = {
  top: { style: 'thin' },
  left: { style: 'thin' },
  bottom: { style: 'thin' },
  right: { style: 'thin' },
};
