// renderer-history.js —— 历史记录弹窗；加载顺序即文件排列顺序，请勿调整

async function openHistoryDrawer() {
  // 先把数据取回来再开窗，避免弹窗先以空壳出现再撑高（视觉上会「闪一下」）
  await loadHistory();
  openDialog(historyOverlay, historyDrawer);
}

function closeHistoryDrawer() {
  closeDialog(historyOverlay, { animate: true });
}

function showHistoryEmpty(text) {
  historyList.style.display = 'none';
  historyEmpty.style.display = '';
  historyEmpty.textContent = text;
}

async function loadHistory() {
  refreshDataUsage(historyUsage, 'history');
  let data;
  try {
    data = await window.electronAPI.listHistory();
  } catch (err) {
    showHistoryEmpty('读取历史记录失败：' + err.message);
    return;
  }
  if (data?.error) {
    showHistoryEmpty(data.error);
    return;
  }
  const items = data?.list || [];
  if (items.length === 0) {
    showHistoryEmpty('暂无历史记录');
    return;
  }
  historyList.replaceChildren(...items.map(renderHistoryItem));
  historyList.style.display = '';
  historyEmpty.style.display = 'none';
}

function renderHistoryItem(item) {
  const row = document.createElement('div');
  row.className = 'history-item';
  row.setAttribute('role', 'listitem');

  // 有评分结果的批次，整张卡可点开「批次详情」（只读，与历史弹窗互切）
  if (item.hasScored) {
    row.classList.add('history-item--openable');
    row.tabIndex = 0;
    row.setAttribute('aria-haspopup', 'dialog');
    const openDetail = (e) => {
      if (e?.target instanceof Element && e.target.closest('button')) return;
      openBatchDetail(item, row);
    };
    row.addEventListener('click', openDetail);
    row.addEventListener('keydown', (e) => {
      if (e.key !== 'Enter' && e.key !== ' ') return;
      if (e.target !== row) return;
      e.preventDefault();
      openBatchDetail(item, row);
    });
  }

  const timeEl = document.createElement('span');
  timeEl.className = 'history-item-time';
  timeEl.textContent = item.time || '时间未知';

  const chipWrap = document.createElement('span');
  chipWrap.className = 'history-item-chips';

  const batchDone = item.hasScored || item.hasExcel;
  let stateText = null;
  let stateClass = 'meta-chip--pass';
  if (item.isRunning) {
    stateText = '进行中';
    stateClass = 'meta-chip--info';
  } else if (batchDone) {
    stateText = '已完成';
  } else if (item.hasScorable) {
    stateText = '未完成';
    stateClass = 'meta-chip--warn';
  }
  if (stateText) {
    const stateChip = document.createElement('span');
    stateChip.className = `meta-chip ${stateClass}`;
    stateChip.textContent = stateText;
    chipWrap.appendChild(stateChip);
  }
  if (item.job) {
    const jobChip = document.createElement('span');
    jobChip.className = 'meta-chip';
    jobChip.textContent = item.job;
    chipWrap.appendChild(jobChip);
  }

  const countEl = document.createElement('div');
  countEl.className = 'history-item-count';
  countEl.textContent = `${item.candidateCount} 人`;

  const actions = document.createElement('div');
  actions.className = 'history-item-actions';

  const newBtn = (className, onClick) => {
    const b = document.createElement('button');
    b.type = 'button';
    b.className = className;
    b.addEventListener('click', onClick);
    return b;
  };
  const makeBtn = (text, variant, onClick) => {
    const b = newBtn(`btn btn--sm ${variant}`, onClick);
    b.textContent = text;
    return b;
  };
  const makeIconBtn = (iconId, label, size, onClick) => {
    const b = newBtn('btn btn--icon', onClick);
    b.setAttribute('aria-label', label);
    b.innerHTML = iconSvg(iconId, size);
    return b;
  };

  const delBtn = makeIconBtn(
    'icon-delete',
    item.isCurrent ? '当前批次正在使用，不能删除' : '删除',
    18,
    async () => {
      const ok = await confirmDialog({
        title: '删除该记录？',
        message: `将删除「${item.name}」这一条记录，删除后不可恢复。`,
        okText: '删除',
        danger: true,
      });
      if (!ok) return;
      const res = await window.electronAPI.deleteHistory(item.path);
      if (res?.error) {
        showToast('删除失败：' + res.error, 'error');
      } else {
        showToast('已删除', 'success', 2000);
        loadHistory();
      }
    },
  );
  if (item.isCurrent) delBtn.disabled = true;
  actions.appendChild(delBtn);

  actions.appendChild(makeIconBtn('icon-folder', '打开目录', 20, async () => {
    const res = await window.electronAPI.openHistory(item.path);
    if (res?.error) showToast('打开历史目录失败：' + res.error, 'error', 4000);
  }));

  if (item.hasScorable) {
    actions.appendChild(makeBtn('评分', 'btn--primary', async () => {
      closeHistoryDrawer();
      resetSteps();
      showState('state-running');
      const res = await window.electronAPI.rescoreFromHistory(item.path);
      if (res?.error) { showToast(res.error, 'warning', 4000); showState('state-initial'); }
    }));
  }

  row.append(timeEl, countEl, chipWrap, actions);
  return row;
}

btnHistory.addEventListener('click', () => {
  closeMenu({ restoreFocus: true });
  openHistoryDrawer();
});
bindBackdropDismiss(historyOverlay, closeHistoryDrawer);
bindDialogWheelGuard(historyOverlay, historyList);

btnHistoryClearAll.addEventListener('click', async () => {
  const ok = await confirmDialog({
    title: '清空历史记录？',
    message: '将删除本地保存的全部历史记录，删除后不可恢复。',
    okText: '清空',
    danger: true,
  });
  if (!ok) return;
  setLoading(btnHistoryClearAll, true);
  try {
    const result = await window.electronAPI.clearHistory();
    if (result.error) {
      showToast('清空失败：' + result.error, 'error');
    } else {
      const parts = [];
      if (result.deleted > 0) parts.push('已删除 ' + result.deleted + ' 条历史记录');
      if (result.errors > 0) parts.push(result.errors + ' 条删除失败');
      if (result.deleted === 0 && result.errors === 0) parts.push('没有找到历史记录');
      const toastType = result.errors > 0 ? 'error' : result.deleted > 0 ? 'success' : 'info';
      showToast(parts.join('，'), toastType, 4000);
    }
  } catch (err) {
    showToast('清空失败：' + err.message, 'error');
  } finally {
    setLoading(btnHistoryClearAll, false);
    loadHistory();
  }
});
