// electron/main.mjs — 应用入口（只保留生命周期）。
// 业务模块按职责拆在同目录：
//   util.mjs            路径/日志/工具       state.mjs       全部可变状态+setter
//   config.mjs          配置与岗位存储        window.mjs      窗口+进度推送
//   archive.mjs         历史归档读写          resume-importer.mjs 文件解析（PDF/Word/TXT/图片）
//   resume-store.mjs    简历队列              scoring.mjs     AI 评分
//   score-comment.mjs   算分与评语校订        runner.mjs      导出子进程
//   pipeline.mjs        主流程编排            ipc.mjs         IPC handler
//   candidate-index.mjs 候选人查询索引        data-usage.mjs  占用统计
//   name-sort.mjs / pinyin.mjs 排序与拼音搜索
import { app, BrowserWindow } from 'electron';
import { mkdirSync } from 'node:fs';
import { termLog } from './util.mjs';
import { loadApiConfig, JD_DIR } from './config.mjs';
import { registerIPC } from './ipc.mjs';
import { createWindow } from './window.mjs';
import { currentProcess, setCurrentProcess } from './state.mjs';
import { terminateOcrWorker } from './resume-importer.mjs';

app.whenReady().then(() => {
  termLog(`[main] 简历 AI 评分助手 v${app.getVersion()} · © 2026 KuroNya39 · github.com/KuroNya39 · PolyForm Noncommercial 1.0.0`);
  loadApiConfig();
  mkdirSync(JD_DIR, { recursive: true });
  registerIPC();
  createWindow();
  app.on('activate', () => {
    if (BrowserWindow.getAllWindows().length === 0) createWindow();
  });
});

app.on('window-all-closed', () => {
  if (currentProcess) { currentProcess.kill(); setCurrentProcess(null); }
  terminateOcrWorker();
  if (process.platform !== 'darwin') app.quit();
});
