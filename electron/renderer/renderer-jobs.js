// renderer-jobs.js —— 目标岗位列表与选择；加载顺序即文件排列顺序，请勿调整

// 评分前「重新选岗」的等待：主进程发现目标岗位的 JD 文件已经找不到（多半是岗位改了名 / 被删），
// 弹窗请用户指认一个岗位。这里只提供「选完了 / 放开了」的通知；
// 平时从「目标岗位」按钮打开列表没有等待方，settle 是空操作。
const jobPickWaiter = createDialogWaiter();
const waitForJobPick = () => jobPickWaiter.wait();
const settleJobPick = (job) => jobPickWaiter.settle(job || null); // 没选（Esc / 点遮罩）按 null 收

function updateJobDisplay() {
  if (selectedJob) {
    jobDisplay.textContent = selectedJob;
    jobDisplay.className = 'job-display';
  } else {
    jobDisplay.textContent = '请选择岗位';
    jobDisplay.className = 'job-display placeholder';
  }
  if (typeof updateStartButtonState === 'function') updateStartButtonState();
}

// 加载岗位列表
async function loadJobList() {
  try {
    // 主进程连「可搜索文本」一起送回来（岗位名 + 拼音首字母串 + 全拼串，见 electron/pinyin.mjs），两者同序
    ({ jobs: jobList, searchText: jobSearchText } = await window.electronAPI.listJobs());
    // 如果已选岗位不在新列表中，清空选中
    if (selectedJob && !jobList.includes(selectedJob)) {
      selectedJob = '';
    }
    updateJobDisplay();
    renderJobPicker();
  } catch (err) {
    console.error('加载岗位列表失败:', err);
  }
}

// 渲染目标岗位弹窗列表
function renderJobPicker() {
  jobPickerList.innerHTML = '';
  jobPickerEmpty.style.display = 'none';
  jobPickerEmpty.textContent = '';

  // 顶部：添加新岗位
  const addItem = document.createElement('div');
  addItem.className = 'job-picker-item job-picker-add';
  addItem.setAttribute('role', 'listitem');
  const addBtn = document.createElement('button');
  addBtn.type = 'button';
  addBtn.className = 'job-picker-item-name';
  addBtn.textContent = '+ 添加新岗位';
  addBtn.addEventListener('click', () => {
    swapDialogs(jobPickerOverlay, jobDialogOverlay, showAddJobDialog);
  });
  addItem.appendChild(addBtn);
  jobPickerList.appendChild(addItem);

  // 岗位列表（按搜索词实时过滤；jobList 保持不变，只过滤副本）
  if (jobList.length === 0) {
    jobPickerEmpty.textContent = '暂无岗位';
    jobPickerEmpty.style.display = '';
    return;
  }
  const query = jobSearchQuery.trim().toLowerCase();
  const filtered = query ? jobList.filter((job, i) => jobSearchText[i].includes(query)) : jobList;
  if (filtered.length === 0) {
    jobPickerEmpty.textContent = '未找到匹配的岗位';
    jobPickerEmpty.style.display = '';
    return;
  }
  filtered.forEach(job => {
    const item = document.createElement('div');
    item.className = 'job-picker-item';
    item.setAttribute('role', 'listitem');
    if (job === selectedJob) item.classList.add('selected');

    const nameBtn = document.createElement('button');
    nameBtn.type = 'button';
    nameBtn.className = 'job-picker-item-name';
    nameBtn.textContent = job;
    nameBtn.addEventListener('click', () => {
      // 列表不在打开时重画（见 renderer-dialogs.js 的 showJobPicker），选中态就地切换
      jobPickerList.querySelectorAll('.job-picker-item.selected')
        .forEach((el) => el.classList.remove('selected'));
      item.classList.add('selected');
      selectedJob = job;
      updateJobDisplay();
      settleJobPick(job);
      hideJobPicker();
    });
    item.appendChild(nameBtn);

    const actions = document.createElement('span');
    actions.className = 'job-picker-item-actions';

    const btnEdit = document.createElement('button');
    btnEdit.className = 'btn btn--sm btn--ghost';
    btnEdit.textContent = '编辑';
    btnEdit.addEventListener('click', (e) => {
      e.stopPropagation();
      swapDialogs(jobPickerOverlay, jobDialogOverlay, () => showEditJobDialog(job));
    });
    actions.appendChild(btnEdit);

    const btnDelete = document.createElement('button');
    btnDelete.className = 'btn btn--sm btn--ghost';
    btnDelete.textContent = '删除';
    btnDelete.addEventListener('click', (e) => {
      e.stopPropagation();
      deleteJob(job);
    });
    actions.appendChild(btnDelete);

    item.appendChild(actions);
    jobPickerList.appendChild(item);
  });
}
