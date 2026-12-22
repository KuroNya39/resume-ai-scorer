// electron/window.mjs — 主窗口创建、等比缩放锁定、进度推送（renderer 进度/简历列表全部经这里发出）。
import { BrowserWindow, ipcMain, screen } from 'electron';
import { resolve } from 'node:path';
import { ELECTRON_DIR, UNPACKED_ROOT } from './util.mjs';
import { isBusy } from './state.mjs';

let mainWindow = null;

// ===== 窗口创建 =====
// 设计稿内容区尺寸（CSS px）。窗口等比放大缩小（锁定宽高比）：缩放系数
// zoom = min(内容宽/656, 内容高/720)，保证页面内容区按设计稿等比铺满，固定像素布局无需改动。
// 设计系统只约束内容列 max-width 720：只要宽度 ≤720，页面就整列流式铺满、不截断不居中。
// 656×720 = 82×8 × 90×8，符合 8px 原则。
const DESIGN_W = 656;
const DESIGN_H = 720;
const ZOOM_MIN = 0.7;
const ZOOM_MAX = 1.5;

function clampZoom(z) {
  return Math.min(ZOOM_MAX, Math.max(ZOOM_MIN, z));
}

function fitZoom() {
  if (!mainWindow || mainWindow.isDestroyed()) return;
  if (mainWindow.isMinimized()) return;
  const [cw, ch] = mainWindow.getContentSize();
  const z = clampZoom(Math.min(cw / DESIGN_W, ch / DESIGN_H));
  if (Math.abs(mainWindow.webContents.getZoomFactor() - z) > 0.001) {
    mainWindow.webContents.setZoomFactor(z);
  }
}

// 锁定窗口宽高比：帧边框和标题栏不参与比例，需用「窗口尺寸 - 内容尺寸」的固定差值补偿
function lockAspectRatio() {
  if (!mainWindow || mainWindow.isDestroyed() || !mainWindow.setAspectRatio) return;
  const [wW, wH] = mainWindow.getSize();
  const [cW, cH] = mainWindow.getContentSize();
  const aspect = (DESIGN_W + (wW - cW)) / (DESIGN_H + (wH - cH));
  mainWindow.setAspectRatio(aspect);
}

// ===== 评分前「岗位描述缺失」的问询 =====
// 主进程在评分真正发请求前发现 JD 不在（岗位改过名 / 被删 / 没填），让用户当场处理：
// 补描述、另选岗位，或者不评了。渲染进程用 confirmDialog 弹窗，回一句 jd-missing-response。
let pendingJdRequest = null;
function settleJd(reply = { action: 'cancelled' }) {
  const pending = pendingJdRequest;
  pendingJdRequest = null;
  if (pending) pending.resolve(reply);
}
export function requestJdDecision(payload) {
  return new Promise((resolveReply) => {
    if (!mainWindow || mainWindow.isDestroyed() || !mainWindow.webContents) {
      resolveReply({ action: 'cancelled' });
      return;
    }
    pendingJdRequest = { resolve: resolveReply };
    mainWindow.webContents.send('jd-missing-request', payload);
  });
}

export function createWindow() {
  // 启动尺寸：以光标所在显示器工作区为准，等比放大到设计稿并留出边距
  const { workArea } = screen.getDisplayNearestPoint(screen.getCursorScreenPoint());
  const s0 = clampZoom(Math.min((workArea.width * 0.92) / DESIGN_W, (workArea.height * 0.88) / DESIGN_H));

  mainWindow = new BrowserWindow({
    width: Math.round(DESIGN_W * s0),
    height: Math.round(DESIGN_H * s0),
    useContentSize: true,
    resizable: true,
    minWidth: 500,
    minHeight: 580,
    show: false,
    backgroundColor: '#f8fafc',
    title: '简历 AI 评分助手',
    icon: resolve(UNPACKED_ROOT, 'build', 'app_icon_rounded.png'),
    webPreferences: {
      preload: resolve(ELECTRON_DIR, 'preload.js'),
      contextIsolation: true,
      nodeIntegration: false,
    },
  });
  mainWindow.setMenu(null);
  mainWindow.webContents.on('did-finish-load', () => fitZoom());

  // 运行中关窗口先确认：退出会中断正在跑的评分/导出。确认框走渲染进程的 confirmDialog，
  // 这里只拦下 close、发请求过去，等用户选完回一句 close-confirm-response 才真正放行。
  let closePromptPending = false;
  mainWindow.on('close', (e) => {
    if (!isBusy()) return;
    e.preventDefault();
    if (closePromptPending) return;
    if (mainWindow.webContents.isDestroyed()) { mainWindow.destroy(); return; }
    closePromptPending = true;
    mainWindow.webContents.send('close-confirm-request');
  });
  const onCloseResponse = (_event, confirmed) => {
    closePromptPending = false;
    if (confirmed && mainWindow && !mainWindow.isDestroyed()) mainWindow.destroy();
  };
  ipcMain.on('close-confirm-response', onCloseResponse);

  const onJdResponse = (_event, reply) => settleJd(reply || { action: 'cancelled' });
  ipcMain.on('jd-missing-response', onJdResponse);

  mainWindow.on('closed', () => {
    ipcMain.removeListener('close-confirm-response', onCloseResponse);
    ipcMain.removeListener('jd-missing-response', onJdResponse);
    settleJd();
  });

  // 拖动改窗口大小时防抖，避免中间帧把 zoom 钉小
  let resizeTimer = null;
  mainWindow.on('resize', () => {
    if (mainWindow.isMinimized()) return;
    if (resizeTimer) clearTimeout(resizeTimer);
    resizeTimer = setTimeout(fitZoom, 200);
  });
  mainWindow.on('restore', () => {
    if (resizeTimer) { clearTimeout(resizeTimer); resizeTimer = null; }
    lockAspectRatio();
    fitZoom();
  });
  mainWindow.once('ready-to-show', () => {
    lockAspectRatio();
    fitZoom();
    mainWindow.center();
    mainWindow.show();
  });
  mainWindow.loadFile(resolve(ELECTRON_DIR, 'renderer', 'index.html'));
}

// ===== 推送 =====
export function sendProgress(step, status, progress, message) {
  if (mainWindow && !mainWindow.isDestroyed()) {
    mainWindow.webContents.send('progress-update', { step, status, progress, message });
  }
}

export function sendDone(data) {
  if (mainWindow && !mainWindow.isDestroyed()) {
    mainWindow.webContents.send('extraction-done', data);
  }
}

export function sendError(data) {
  if (mainWindow && !mainWindow.isDestroyed()) {
    mainWindow.webContents.send('extraction-error', data);
  }
}

export function sendResumeList(list) {
  if (mainWindow && !mainWindow.isDestroyed()) {
    mainWindow.webContents.send('resume-list-update', list);
  }
}
