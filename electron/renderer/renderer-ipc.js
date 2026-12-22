// renderer-ipc.js —— 主进程事件监听与设置表单；加载顺序即文件排列顺序，请勿调整

// ===== IPC 监听注册 =====
function setupListeners() {
  cleanupAll();
  registerCleanup(window.electronAPI.onProgress(handleProgress));
  registerCleanup(window.electronAPI.onResumeListUpdate(renderResumeList));

  registerCleanup(
    window.electronAPI.onDone(async (data) => {
      showState('state-done');
      const mailDetails = document.getElementById('mail-error-details');
      const mailDetail = document.getElementById('mail-error-detail');
      if (data.emailError) {
        doneSummary.textContent = '';
        if (mailDetails && mailDetail) {
          mailDetails.style.display = '';
          mailDetail.textContent = data.emailError;
        }
      } else {
        doneSummary.textContent = data.emailTo
          ? `结果 Excel 已发送至：${data.emailTo}`
          : '结果 Excel 已生成';
        if (mailDetails) mailDetails.style.display = 'none';
      }
      loadScoringResults();
    })
  );

  registerCleanup(
    window.electronAPI.onError((data) => {
      showState('state-error');
      errorMessage.textContent = data.message || '未知错误';
    })
  );

  // 评分发第一个请求前，主进程发现岗位描述缺失（岗位改过名 / 被删 / 没填）会发来请求。
  // 两种缺口两套口径：名字找不到 → 让用户另选一个岗位；文件在但没内容 → 让用户补描述。
  // 处理完回一句：picked（另选）/ edited（补好了）/ cancelled（不评了）
  registerCleanup(
    window.electronAPI.onJdMissingRequest(async (payload) => {
      const { reason, jobName } = payload || {};
      let reply = { action: 'cancelled' };
      if (reason === 'missing') {
        const go = await confirmDialog({
          title: '请重新选择目标岗位',
          message: `没有找到目标岗位「${jobName}」，请选择已有岗位，或点击「+ 添加新岗位」新建岗位。`,
          okText: '去选择岗位',
          cancelText: '取消',
          swapTo: { overlay: jobPickerOverlay, open: showJobPicker },
        });
        if (go) {
          const picked = await waitForJobPick();
          if (picked) reply = { action: 'picked', job: picked };
        }
      } else {
        const go = await confirmDialog({
          title: '缺少岗位描述',
          message: `目标岗位「${jobName}」尚未填写岗位描述，请补全后再开始 AI 评分。`,
          okText: '去编辑',
          cancelText: '取消',
          swapTo: { overlay: jobDialogOverlay, open: () => showEditJobDialog(jobName, { fromJdCheck: true }) },
        });
        if (go) {
          const done = await waitForJobEditDone();
          if (done?.saved) reply = { action: 'edited', job: done.job || jobName };
        }
      }
      window.electronAPI.replyJdMissing(reply);
    })
  );

  // 运行中关闭窗口：主进程拦下 close 后发来的请求，用与删除 / 清空同一套 confirmDialog 询问
  registerCleanup(
    window.electronAPI.onCloseConfirmRequest(async () => {
      if (isConfirmDialogOpen()) {
        window.electronAPI.confirmClose(false);
        return;
      }
      const ok = await confirmDialog({
        title: '退出软件？',
        message: '当前任务尚未结束，现在退出会中断任务。',
        okText: '退出',
        cancelText: '取消',
        danger: true,
      });
      window.electronAPI.confirmClose(ok);
    })
  );
}

// ===== API 配置 =====
const CONFIG_FIELDS = [
  ['url', apiUrlInput],
  ['key', apiKeyInput],
  ['model', apiModelInput],
  ['emailPrefix', emailPrefixInput],
  ['smtpPass', smtpPassInput],
];
async function loadApiConfig() {
  try {
    const config = await window.electronAPI.getApiConfig();
    for (const [key, input] of CONFIG_FIELDS) input.value = config[key] || '';
  } catch {}
  updateSmtpPassState();
  await updateConfigStatus();
}

// 邮箱密码框跟着邮箱地址走：没填地址就禁用
const SMTP_PASS_PLACEHOLDER = smtpPassInput.placeholder;
function updateSmtpPassState() {
  const off = !emailPrefixInput.value.trim();
  smtpPassInput.disabled = off;
  smtpPassInput.placeholder = off ? '请先填写上方邮箱地址' : SMTP_PASS_PLACEHOLDER;
  smtpPassToggle.disabled = off;
  if (off && smtpPassInput.type === 'text') setPasswordHidden(smtpPassToggle);
}
emailPrefixInput.addEventListener('input', updateSmtpPassState);

// 设置是否完整决定「开始评分」能不能点
async function updateConfigStatus() {
  try {
    const status = await window.electronAPI.getApiConfigStatus();
    apiConfigured = !!status.configured;
  } catch {
    apiConfigured = false;
  }
  updateStartButtonState();
}

btnSaveConfig.addEventListener('click', async () => {
  const url = apiUrlInput.value.trim();
  const key = apiKeyInput.value.trim();
  const model = apiModelInput.value.trim();

  if (!url || !key || !model) {
    showToast('请填写完整的设置信息', 'warning');
    return;
  }

  try {
    new URL(url);
  } catch {
    showToast('API 地址格式不正确', 'warning');
    return;
  }

  const emailVal = emailPrefixInput.value.trim();
  if (emailVal && !emailVal.includes('@')) {
    showToast('邮箱请填完整地址（含 @），如 hr@example.com', 'warning');
    return;
  }

  try {
    await window.electronAPI.setApiConfig({
      url, key, model,
      emailPrefix: emailVal,
      smtpPass: smtpPassInput.value.trim(),
    });
    settingsSnapshot.capture();
    showToast('设置已保存', 'success', 3000);
    await updateConfigStatus();
  } catch (err) {
    showToast('保存失败：' + err.message, 'error', 4000);
  }
});
