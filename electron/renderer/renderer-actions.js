// renderer-actions.js —— 开始 / 取消 / 重试 / 返回 / 打开目录；加载顺序即文件排列顺序，请勿调整

// ===== 按钮事件 =====
async function startPipeline(opts) {
  const res = await window.electronAPI.startRun(opts);
  if (res?.error) {
    showToast(res.error, 'warning', 4000);
    showState('state-initial');
    return false;
  }
  return true;
}

// 开始评分
btnStart.addEventListener('click', async () => {
  if (!selectedJob) {
    await confirmDialog({
      title: '请选择目标岗位',
      message: '选择已有岗位，或点击「+ 添加新岗位」新建岗位。',
      okText: '去选择岗位',
      cancelText: '取消',
      swapTo: { overlay: jobPickerOverlay, open: showJobPicker },
    });
    return;
  }
  // 岗位描述是软件里的文件：没填（或只有几行字）就别开始——空 JD 会让模型自己编一份岗位描述
  let jd = null;
  try { jd = await window.electronAPI.checkJobDescription(selectedJob); } catch {}
  if (jd && jd.state !== 'ok') {
    await confirmDialog({
      title: '缺少岗位描述',
      message: `目标岗位「${selectedJob}」尚未填写岗位描述，请补全后再开始评分。`,
      okText: '去编辑',
      cancelText: '取消',
      swapTo: { overlay: jobDialogOverlay, open: () => showEditJobDialog(selectedJob, { fromJdCheck: true }) },
    });
    return;
  }

  resetSteps();
  showState('state-running');
  await startPipeline({ job: selectedJob });
});

// 三个阶段取消后留下的东西不一样，弹窗与 toast 各说各的
function cancelDialogCopy() {
  const s = stepStates;
  if (s[3] === 'running' || s[2] === 'done') {
    return { message: '导出会被中断，本次不会生成 Excel 文件。', toast: '已取消，本次未生成 Excel 文件' };
  }
  if (s[1] === 'done') {
    return { message: '本次已评出的分数不会保留。', toast: '已取消，本次评分未保留' };
  }
  return { message: '简历仍保留在列表中，可重新开始评分。', toast: '已取消，简历仍保留在列表中' };
}

// 取消。运行中点一下就停，所以先问一句；按钮文案用「继续运行 / 确定」避免两个「取消」撞在一起
btnCancel.addEventListener('click', async () => {
  const { message, toast } = cancelDialogCopy();
  const ok = await confirmDialog({
    title: '取消本次任务？',
    message,
    cancelText: '继续运行',
  });
  if (!ok) return;
  await window.electronAPI.cancelRun();
  resetSteps();
  showState('state-initial');
  showToast(toast, 'info', 5000);
  await refreshResumeList();
});

// 重新开始（完成状态）
btnRestart.addEventListener('click', () => {
  resetSteps();
  showState('state-initial');
  refreshResumeList();
});

// 返回主界面（错误状态）
btnErrorBack.addEventListener('click', () => {
  resetSteps();
  showState('state-initial');
  refreshResumeList();
});

// 重试（错误状态）：主进程按失败步骤接着跑（跳过已完成步骤）
btnRetry.addEventListener('click', async () => {
  if (!selectedJob) {
    showState('state-initial');
    return;
  }
  resetSteps();
  showState('state-running');
  await startPipeline({ job: selectedJob, retry: true });
});

// 打开输出目录
btnOpenDir.addEventListener('click', async () => {
  const res = await window.electronAPI.openOutputDir();
  if (res?.error) showToast('打开输出目录失败：' + res.error, 'error', 4000);
});

// 选择输出目录
btnSelectDir.addEventListener('click', async () => {
  const result = await window.electronAPI.selectOutputDir();
  if (result?.path) {
    outputDirSpan.textContent = result.path;
  }
});
