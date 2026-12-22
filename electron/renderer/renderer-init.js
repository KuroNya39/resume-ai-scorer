// renderer-init.js —— 应用启动初始化；加载顺序即文件排列顺序，请勿调整

async function initApp() {
  setupListeners();
  updateJobDisplay();

  try {
    const version = await window.electronAPI.getAppVersion();
    if (version) appVersion.textContent = 'v' + version;
  } catch {}

  try {
    const outputDir = await window.electronAPI.getOutputDir();
    if (outputDir) outputDirSpan.textContent = outputDir;
  } catch {}

  await Promise.all([loadJobList(), loadApiConfig(), refreshResumeList()]);
  updateStartButtonState();
}

initApp();
