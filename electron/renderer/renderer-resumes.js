// renderer-resumes.js —— 简历列表（拖拽 / 选择 / 改名 / 移除 / 预览）；加载顺序即文件排列顺序，请勿调整

// 解析状态 → 展示文案与配色类名
const RESUME_STATUS_META = {
  parsing: { text: '识别中', cls: 'resume-status--parsing' },
  ready: { text: '解析成功', cls: 'resume-status--ready' },
  error: { text: '解析失败', cls: 'resume-status--error' },
};

function resumeDisplayName(item) {
  return item.customName || item.name || item.fileName || '';
}

// 「开始评分」置灰条件：设置未填全 / 未选岗位 / 没有解析成功的简历 / 还有简历在识别
function updateStartButtonState() {
  const hasJob = !!selectedJob;
  const hasReady = resumeItems.some((r) => r.status === 'ready');
  const hasParsing = resumeItems.some((r) => r.status === 'parsing');
  btnStart.disabled = !(apiConfigured && hasJob && hasReady && !hasParsing);
}

function updateResumeSummary() {
  const total = resumeItems.length;
  if (!total) { resumeSummary.textContent = ''; return; }
  const parsing = resumeItems.filter((r) => r.status === 'parsing').length;
  const errors = resumeItems.filter((r) => r.status === 'error').length;
  const parts = [`共 ${total} 份`];
  if (parsing) parts.push(`识别中 ${parsing}`);
  if (errors) parts.push(`失败 ${errors}`);
  resumeSummary.textContent = parts.join(' · ');
}

function buildResumeItem(item) {
  const row = document.createElement('div');
  row.className = 'resume-item';
  row.setAttribute('role', 'listitem');
  row.dataset.id = item.id;
  if (item.status === 'ready') row.classList.add('resume-item--ready');
  if (item.status === 'parsing') row.classList.add('resume-item--parsing');

  const info = document.createElement('div');
  info.className = 'resume-item-info';

  const nameInput = document.createElement('input');
  nameInput.type = 'text';
  nameInput.className = 'resume-item-name';
  nameInput.maxLength = 30;
  nameInput.value = resumeDisplayName(item);
  nameInput.dataset.id = item.id;
  nameInput.setAttribute('aria-label', '候选人姓名');
  nameInput.addEventListener('click', (e) => e.stopPropagation());
  nameInput.addEventListener('keydown', (e) => {
    if (e.key === 'Enter') { e.preventDefault(); nameInput.blur(); }
    else if (e.key === 'Escape') {
      e.preventDefault();
      nameInput.value = resumeDisplayName(item);
      nameInput.blur();
    }
  });
  nameInput.addEventListener('change', async () => {
    const next = nameInput.value.trim();
    if (next === resumeDisplayName(item)) return;
    try {
      await window.electronAPI.renameResume(item.id, next);
    } catch (err) {
      showToast('改名失败：' + (err?.message || err), 'error');
    }
  });

  const meta = document.createElement('div');
  meta.className = 'resume-item-meta';
  const fileEl = document.createElement('span');
  fileEl.className = 'resume-item-file';
  fileEl.textContent = item.fileName || '';
  meta.appendChild(fileEl);

  const statusMeta = RESUME_STATUS_META[item.status] || RESUME_STATUS_META.parsing;
  const statusEl = document.createElement('span');
  statusEl.className = `resume-status ${statusMeta.cls}`;
  if (item.status === 'error') {
    statusEl.textContent = `${statusMeta.text}：${item.error || '无法读取该文件'}`;
  } else if (item.status === 'ready') {
    statusEl.textContent = `${statusMeta.text} · ${item.charCount || 0} 字`;
  } else {
    statusEl.textContent = statusMeta.text;
  }
  meta.appendChild(statusEl);

  info.append(nameInput, meta);

  const actions = document.createElement('div');
  actions.className = 'resume-item-actions';

  const previewBtn = document.createElement('button');
  previewBtn.type = 'button';
  previewBtn.className = 'btn btn--sm btn--ghost';
  previewBtn.textContent = '预览';
  previewBtn.disabled = item.status !== 'ready';
  previewBtn.addEventListener('click', (e) => {
    e.stopPropagation();
    openResumePreview(item);
  });
  actions.appendChild(previewBtn);

  const delBtn = document.createElement('button');
  delBtn.type = 'button';
  delBtn.className = 'btn btn--icon';
  delBtn.setAttribute('aria-label', '移除');
  delBtn.innerHTML = iconSvg('icon-delete', 18);
  delBtn.addEventListener('click', (e) => {
    e.stopPropagation();
    removeResumeWithConfirm(item);
  });
  actions.appendChild(delBtn);

  row.append(info, actions);

  row.addEventListener('click', (e) => {
    if (e.target.closest('button, input')) return;
    if (item.status === 'ready') openResumePreview(item);
  });

  return row;
}

// 整表重画。主进程每次状态变化都推完整列表，这里保留正在改名的输入框内容与光标位置，
// 免得别的简历解析完成时打断输入。
function renderResumeList(list) {
  resumeItems = Array.isArray(list) ? list : [];

  const active = document.activeElement;
  const editingId = active && active.classList && active.classList.contains('resume-item-name')
    ? active.dataset.id : null;
  const editingValue = editingId ? active.value : null;
  const selStart = editingId ? active.selectionStart : null;
  const selEnd = editingId ? active.selectionEnd : null;

  resumeList.replaceChildren(...resumeItems.map(buildResumeItem));
  updateResumeSummary();

  if (editingId) {
    const input = resumeList.querySelector(`.resume-item-name[data-id="${CSS.escape(editingId)}"]`);
    if (input) {
      input.value = editingValue;
      input.focus();
      try { input.setSelectionRange(selStart, selEnd); } catch {}
    }
  }
  updateStartButtonState();
}

async function refreshResumeList() {
  try {
    const list = await window.electronAPI.getResumeList();
    renderResumeList(list);
  } catch {}
}

// 添加一批路径（文件或文件夹，文件夹由主进程递归展开）
async function addResumePaths(paths) {
  if (!paths || paths.length === 0) return;
  let res;
  try {
    res = await window.electronAPI.addResumePaths(paths);
  } catch (err) {
    showToast('添加失败：' + (err?.message || err), 'error', 4000);
    return;
  }
  if (res?.error) { showToast(res.error, 'warning', 4000); return; }
  const added = res?.added || 0;
  const skipped = res?.skipped || 0;
  if (added === 0 && skipped === 0) {
    showToast('没有找到支持的简历文件', 'warning', 3000);
  } else if (added === 0 && skipped > 0) {
    showToast('这些简历已经在列表里了', 'info', 2500);
  } else if (skipped > 0) {
    showToast(`已添加 ${added} 份简历，跳过 ${skipped} 份`, 'info', 3000);
  }
}

async function pickAndAddFiles() {
  try {
    const res = await window.electronAPI.pickResumes();
    if (res?.paths?.length) await addResumePaths(res.paths);
  } catch (err) {
    showToast('选择文件失败：' + (err?.message || err), 'error', 4000);
  }
}

async function removeResumeWithConfirm(item) {
  const name = resumeDisplayName(item) || '这份简历';
  const ok = await confirmDialog({
    title: '移除这份简历？',
    message: `将移除「${name}」，移除后需要重新添加才能评分。`,
    okText: '移除',
    danger: true,
  });
  if (!ok) return;
  try {
    await window.electronAPI.removeResume(item.id);
  } catch (err) {
    showToast('移除失败：' + (err?.message || err), 'error', 4000);
  }
}

// ===== 简历文本预览 =====
async function openResumePreview(item) {
  let res;
  try {
    res = await window.electronAPI.getResumePreview(item.id);
  } catch (err) {
    showToast('读取简历文本失败：' + (err?.message || err), 'error', 4000);
    return;
  }
  if (!res || res.error) {
    showToast(res?.error || '读取简历文本失败', 'error', 4000);
    return;
  }
  const name = res.name || resumeDisplayName(item);
  const count = (res.text || '').length;
  resumePreviewSub.textContent = [name, res.fileName, `${count} 字`].filter(Boolean).join(' · ');
  resumePreviewText.textContent = res.text || '';
  resumePreviewText.scrollTop = 0;
  openDialog(resumePreviewOverlay, resumePreviewText);
}

function closeResumePreview() {
  closeDialog(resumePreviewOverlay, { animate: true });
}

// ===== 事件绑定 =====
// 整块虚线区域是 button：点击（含键盘 Enter / 空格）选文件；文件夹靠拖入
resumeDropzone.addEventListener('click', () => {
  pickAndAddFiles();
});

// 整窗拖拽：拖入文件 / 文件夹到窗口任意位置都算，只有初始页生效
function canAcceptDrop() {
  return stateInitial.classList.contains('active');
}
function hasFiles(e) {
  const types = e.dataTransfer && e.dataTransfer.types;
  return !!types && Array.from(types).includes('Files');
}
let dragDepth = 0;
window.addEventListener('dragenter', (e) => {
  if (!canAcceptDrop() || !hasFiles(e)) return;
  e.preventDefault();
  dragDepth++;
  resumeDropzone.classList.add('is-dragover');
});
window.addEventListener('dragover', (e) => {
  if (!canAcceptDrop() || !hasFiles(e)) return;
  e.preventDefault();
  e.dataTransfer.dropEffect = 'copy';
});
window.addEventListener('dragleave', () => {
  // dragleave 的 dataTransfer.types 在部分情况下为空，不能据此过滤，直接按进入次数抵消
  dragDepth = Math.max(0, dragDepth - 1);
  if (dragDepth === 0) resumeDropzone.classList.remove('is-dragover');
});
window.addEventListener('drop', async (e) => {
  if (!hasFiles(e)) return;
  e.preventDefault();
  dragDepth = 0;
  resumeDropzone.classList.remove('is-dragover');
  if (!canAcceptDrop()) return;
  const files = Array.from(e.dataTransfer.files || []);
  const paths = files.map((f) => {
    try { return window.electronAPI.getPathForFile(f); } catch { return ''; }
  }).filter(Boolean);
  await addResumePaths(paths);
});

btnPreviewClose.addEventListener('click', closeResumePreview);
bindBackdropDismiss(resumePreviewOverlay, closeResumePreview);
bindDialogWheelGuard(resumePreviewOverlay, resumePreviewText);
