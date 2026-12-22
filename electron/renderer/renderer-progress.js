// renderer-progress.js —— 状态切换与步骤进度；加载顺序即文件排列顺序，请勿调整

// ===== 状态切换 =====
let firstStateShown = false;
function showState(stateId) {
  [stateInitial, stateRunning, stateDone, stateError].forEach((el) => {
    el.classList.remove('active');
  });
  const panel = document.getElementById(stateId);
  panel.classList.add('active');
  // 状态切换后把焦点移入新面板标题（初始加载跳过，避免页面打开即有焦点环）
  if (firstStateShown) {
    const heading = panel.querySelector('.card-title, .result-title');
    if (heading) heading.focus();
  }
  firstStateShown = true;
}

// 后端进度步骤 → 界面步骤：1 准备简历（简历已在首页解析完，不展示）/ 2 AI 评分 → 1 / 3 导出 Excel → 2
const UI_STEP_OF = { 2: 1, 3: 2 };
const UI_STEP_COUNT = 2;

// ===== 重置步骤卡片 =====
function resetSteps() {
  for (let i = 1; i <= UI_STEP_COUNT; i++) {
    const s = stepCards[i];
    s.card.className = 'step-item';
    s.card.dataset.state = 'waiting';
    s.bar.style.width = '0%';
    if (s.bar.setAttribute) s.bar.setAttribute('aria-valuenow', '0');
    if (s.pct) s.pct.textContent = '';
    s.msg.textContent = '';
    s.status.textContent = '等待中';
  }
  for (const k of Object.keys(stepStates)) stepStates[k] = 'idle';
  const stepInd = document.getElementById('step-indicator');
  if (stepInd) stepInd.textContent = '等待开始';
}

// ===== 步骤更新处理 =====
function handleProgress(data) {
  const { step, status, progress, message } = data;
  if (!(step in stepStates)) return;
  stepStates[step] = status;

  const uiStep = UI_STEP_OF[step];
  const s = stepCards[uiStep];
  if (!s) return; // 后端第 1 步（准备简历）只记状态，不显示

  s.card.className = 'step-item';
  const STEP_VISUAL = {
    running: ['running', '进行中…'],
    done: ['done', '✓ 已完成'],
    waiting: ['waiting', '等待中'],
  };
  const [cardState, statusText] = STEP_VISUAL[status] || ['waiting', ''];
  s.card.dataset.state = cardState;
  s.status.textContent = statusText;

  if (progress !== null && progress !== undefined) {
    const p = Math.round(Math.min(progress, 100));
    s.bar.style.width = p + '%';
    if (s.bar.setAttribute) s.bar.setAttribute('aria-valuenow', String(p));
    if (s.pct) s.pct.textContent = p + '%';
  }

  if (message) {
    s.msg.textContent = message;
  }

  const stepInd = document.getElementById('step-indicator');
  if (stepInd) {
    if (status === 'done') {
      stepInd.textContent = uiStep < UI_STEP_COUNT ? '等待下一步' : '全部完成';
    } else if (status === 'running' || status === 'idle') {
      stepInd.textContent = '步骤 ' + uiStep + '/' + UI_STEP_COUNT;
    }
  }
}
