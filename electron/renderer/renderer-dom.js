// renderer-dom.js —— DOM 引用与共享状态；加载顺序即文件排列顺序，请勿调整

// ===== DOM 引用 =====
const stateInitial = document.getElementById('state-initial');
const stateRunning = document.getElementById('state-running');
const stateDone = document.getElementById('state-done');
const stateError = document.getElementById('state-error');
const btnStart = document.getElementById('btn-start');
const btnCancel = document.getElementById('btn-cancel');
const btnRestart = document.getElementById('btn-restart');
const btnRetry = document.getElementById('btn-retry');
const btnErrorBack = document.getElementById('btn-error-back');
const btnOpenDir = document.getElementById('btn-open-dir');
const btnSelectDir = document.getElementById('btn-select-dir');
const appVersion = document.getElementById('app-version');

// 图标 SVG 的统一工厂：sprite 的 path 数据只在 index.html 维护一份，各处按「id + 尺寸」生成引用。
function iconSvg(id, size) {
  return `<svg width="${size}" height="${size}" viewBox="0 0 24 24" aria-hidden="true"><use href="#${id}"/></svg>`;
}
const SVG_CHEVRON_RIGHT = iconSvg('icon-chevron-right', 12);

// 左上角菜单：设置 / 历史记录 / 候选人查询的唯一入口
const btnMenu = document.getElementById('btn-menu');
const menuPanel = document.getElementById('menu-panel');
const btnOpenSettings = document.getElementById('btn-open-settings');
const settingsOverlay = document.getElementById('settings-overlay');
const btnSettingsClose = document.getElementById('btn-settings-close');
const btnHistory = document.getElementById('btn-history');
const historyOverlay = document.getElementById('history-overlay');
const historyDrawer = document.getElementById('history-drawer');
const historyList = document.getElementById('history-list');
const historyEmpty = document.getElementById('history-empty');
const btnHistoryClearAll = document.getElementById('btn-history-clear-all');
const historyUsage = document.getElementById('history-usage');

// 候选人查询（跨批次评价索引）与历史批次详情
const btnCandidateQuery = document.getElementById('btn-candidate-query');
const candidateQueryOverlay = document.getElementById('candidate-query-overlay');
const candidateQueryInput = document.getElementById('candidate-query-input');
const candidateQueryClearInput = document.getElementById('candidate-query-clear-input');
const candidateQueryResults = document.getElementById('candidate-query-results');
const candidateQueryList = document.getElementById('candidate-query-list');
const candidateQueryHint = document.getElementById('candidate-query-hint');
const btnCandidateQueryClear = document.getElementById('btn-candidate-query-clear');
const candidateUsage = document.getElementById('candidate-usage');
const batchDetailOverlay = document.getElementById('batch-detail-overlay');
const batchDetailBox = document.getElementById('batch-detail-box');
const batchDetailSub = document.getElementById('batch-detail-sub');
const batchDetailBody = document.getElementById('batch-detail-body');
const batchDetailList = document.getElementById('batch-detail-list');
const batchDetailEmpty = document.getElementById('batch-detail-empty');
const batchDetailTierBars = document.getElementById('batch-detail-tier-bars');
const batchDetailStatExtracted = document.getElementById('batch-detail-stat-extracted');
const batchDetailStatPassed = document.getElementById('batch-detail-stat-passed');
const batchDetailStatAvg = document.getElementById('batch-detail-stat-avg');
const batchDetailStatRate = document.getElementById('batch-detail-stat-rate');

// 简历列表 / 拖拽区 / 预览弹窗
const resumeDropzone = document.getElementById('resume-dropzone');
const resumeList = document.getElementById('resume-list');
const resumeSummary = document.getElementById('resume-summary');
const resumePreviewOverlay = document.getElementById('resume-preview-overlay');
const resumePreviewSub = document.getElementById('resume-preview-sub');
const resumePreviewText = document.getElementById('resume-preview-text');
const btnPreviewClose = document.getElementById('btn-preview-close');

const outputDirSpan = document.getElementById('output-dir');
const jobDisplay = document.getElementById('job-display');
const jobPickerOverlay = document.getElementById('job-picker-overlay');
const jobPickerList = document.getElementById('job-picker-list');
const jobPickerEmpty = document.getElementById('job-picker-empty');
const jobSearchInput = document.getElementById('job-search-input');
const jobSearchClear = document.getElementById('job-search-clear');
const jobDialogOverlay = document.getElementById('job-dialog-overlay');
const dialogJobName = document.getElementById('dialog-job-name');
const dialogJobDesc = document.getElementById('dialog-job-desc');
const btnDialogSave = document.getElementById('btn-dialog-save');
const btnDialogCancel = document.getElementById('btn-dialog-cancel');
const doneSummary = document.getElementById('done-summary');
const errorMessage = document.getElementById('error-message');

// 岗位选择状态
let selectedJob = '';
let jobList = [];
let jobSearchText = []; // 与 jobList 同序的「可搜索文本」（岗位名原文 + 拼音首字母 + 全拼），随列表一起刷新
let jobSearchQuery = ''; // 目标岗位搜索词（实时过滤岗位列表）
// 编辑岗位模式（非空时表示正在编辑已有岗位）
let editJobName = '';

// 简历列表状态（由主进程推送，含解析进度）
let resumeItems = [];
// 设置是否已填全（API 地址 / Key / 模型），决定「开始评分」能否点击
let apiConfigured = false;

// API 配置 DOM
const apiUrlInput = document.getElementById('api-url');
const apiKeyInput = document.getElementById('api-key');
const apiModelInput = document.getElementById('api-model');
const btnSaveConfig = document.getElementById('btn-save-config');

// 邮件配置 DOM
const emailPrefixInput = document.getElementById('email-prefix');
const smtpPassInput = document.getElementById('smtp-pass');
// 密码框的眼睛按钮：邮箱地址为空时要跟着一起禁用（见 renderer-ipc.js 的 updateSmtpPassState）
const smtpPassToggle = document.querySelector('.input-toggle[data-target="smtp-pass"]');
