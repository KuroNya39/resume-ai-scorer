const { contextBridge, ipcRenderer, webUtils } = require('electron');

contextBridge.exposeInMainWorld('electronAPI', {
  // 运行
  startRun: (opts) => ipcRenderer.invoke('start-run', opts),
  cancelRun: () => ipcRenderer.invoke('cancel-run'),

  // 简历队列
  pickResumes: () => ipcRenderer.invoke('pick-resumes'),
  addResumePaths: (paths) => ipcRenderer.invoke('add-resume-paths', paths),
  removeResume: (id) => ipcRenderer.invoke('remove-resume', id),
  renameResume: (id, name) => ipcRenderer.invoke('rename-resume', id, name),
  getResumeList: () => ipcRenderer.invoke('get-resume-list'),
  getResumePreview: (id) => ipcRenderer.invoke('get-resume-preview', id),
  clearResumes: () => ipcRenderer.invoke('clear-resumes'),
  // 拖拽进来的 File 对象 → 本地路径（Electron 32+ 起 File.path 已移除）
  getPathForFile: (file) => webUtils.getPathForFile(file),

  // 输出目录
  openOutputDir: () => ipcRenderer.invoke('open-output'),
  getOutputDir: () => ipcRenderer.invoke('get-output-dir'),
  selectOutputDir: () => ipcRenderer.invoke('select-output-dir'),

  // 配置
  setApiConfig: (config) => ipcRenderer.invoke('set-api-config', config),
  getApiConfig: () => ipcRenderer.invoke('get-api-config'),
  getApiConfigStatus: () => ipcRenderer.invoke('get-api-config-status'),
  setScoringConfig: (config) => ipcRenderer.invoke('set-scoring-config', config),
  getScoringConfig: () => ipcRenderer.invoke('get-scoring-config'),

  // 历史批次
  clearHistory: () => ipcRenderer.invoke('clear-history'),
  listHistory: () => ipcRenderer.invoke('list-history'),
  deleteHistory: (dirPath) => ipcRenderer.invoke('delete-history', dirPath),
  openHistory: (dirPath) => ipcRenderer.invoke('open-history', dirPath),
  rescoreFromHistory: (archiveDir) => ipcRenderer.invoke('rescore-from-history', { archiveDir }),
  getBatchResults: (dirPath) => ipcRenderer.invoke('get-batch-results', dirPath),

  // 候选人查询
  searchCandidateIndex: (query) => ipcRenderer.invoke('search-candidate-index', query),
  clearCandidateIndex: () => ipcRenderer.invoke('clear-candidate-index'),
  getDataUsage: (kind) => ipcRenderer.invoke('get-data-usage', kind),

  // 岗位
  listJobs: () => ipcRenderer.invoke('list-jobs'),
  getJobDesc: (jobName) => ipcRenderer.invoke('get-job-desc', jobName),
  checkJobDescription: (jobName) => ipcRenderer.invoke('check-job-description', jobName),
  addJob: (jobName, jobDesc) => ipcRenderer.invoke('add-job', jobName, jobDesc),
  updateJob: (jobName, jobDesc) => ipcRenderer.invoke('update-job', jobName, jobDesc),
  renameJob: (oldName, newName) => ipcRenderer.invoke('rename-job', oldName, newName),
  deleteJob: (jobName) => ipcRenderer.invoke('delete-job', jobName),

  getAppVersion: () => ipcRenderer.invoke('get-app-version'),
  editAction: (action) => ipcRenderer.invoke('edit-action', action),
  getScoringResults: () => ipcRenderer.invoke('get-scoring-results'),

  // 推送
  onResumeListUpdate: (callback) => {
    const handler = (_event, list) => callback(list);
    ipcRenderer.on('resume-list-update', handler);
    return () => ipcRenderer.removeListener('resume-list-update', handler);
  },
  onProgress: (callback) => {
    const handler = (_event, data) => callback(data);
    ipcRenderer.on('progress-update', handler);
    return () => ipcRenderer.removeListener('progress-update', handler);
  },
  onDone: (callback) => {
    const handler = (_event, data) => callback(data);
    ipcRenderer.on('extraction-done', handler);
    return () => ipcRenderer.removeListener('extraction-done', handler);
  },
  onError: (callback) => {
    const handler = (_event, data) => callback(data);
    ipcRenderer.on('extraction-error', handler);
    return () => ipcRenderer.removeListener('extraction-error', handler);
  },
  // 评分前岗位描述缺失：补描述 / 另选岗位 / 取消
  onJdMissingRequest: (callback) => {
    const handler = (_event, payload) => callback(payload);
    ipcRenderer.on('jd-missing-request', handler);
    return () => ipcRenderer.removeListener('jd-missing-request', handler);
  },
  replyJdMissing: (reply) => ipcRenderer.send('jd-missing-response', reply),
  // 运行中关闭窗口的确认
  onCloseConfirmRequest: (callback) => {
    ipcRenderer.on('close-confirm-request', callback);
    return () => ipcRenderer.removeListener('close-confirm-request', callback);
  },
  confirmClose: (confirmed) => ipcRenderer.send('close-confirm-response', confirmed),
});
