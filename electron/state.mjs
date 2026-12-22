// electron/state.mjs — 全部顶层可变运行状态 + 控制助手。
// 约定：读取用活绑定（ESM 活绑定自动跟随最新值）；重新赋值一律走 setter。
import { app } from 'electron';
import { resolve, dirname } from 'node:path';
import { APP_ROOT } from './util.mjs';

// 默认输出目录：安装目录下的 output（绿色版就是解压目录；开发时是仓库根）。
// 只有用户在设置里另选文件夹时，才在所选文件夹下建 resume-ai-scorer\output。
// 注意：装到 Program Files 这类需要管理员权限的位置时写不进去，那种情况请在设置里另选一个目录。
function getDefaultOutputDir() {
  const root = app.isPackaged ? dirname(app.getPath('exe')) : APP_ROOT;
  return resolve(root, 'output');
}

export let OUTPUT_DIR = getDefaultOutputDir();

// ===== 配置（内存镜像；持久化由 config.mjs 负责） =====
export let apiConfig = {
  url: '', key: '', model: '',
  smtpHost: 'smtp.mxhichina.com', smtpPort: '25', smtpSecure: 'false',
  smtpUser: '', smtpPass: '', smtpFrom: '',
  emailPrefix: '', outputDir: '',
  dimensions: '',         // 3个核心评估维度及权重（文本）
  screeningCriteria: '',  // 任职资格关键筛选项（换行分隔）
};

// ===== 运行状态 =====
export let currentProcess = null;      // 导出子脚本进程（唯一会起子进程的步骤）
export let cancelled = false;
export let aiAbortController = null;   // 用于中断 AI 评分的正在请求
export let actualExportPath = '';      // 导出脚本实际输出的文件路径（可能带时间戳另存）
export let exportMailResult = { status: 'none', to: '', error: '' };
export let runActive = false;          // 整轮流水线（准备→评分→导出）是否在跑

// ===== setter（唯一允许的重绑入口） =====
export function setOutputDir(p) { OUTPUT_DIR = p; }
export function setApiConfig(partial) { apiConfig = { ...apiConfig, ...partial }; }
export function setCurrentProcess(p) { currentProcess = p; }
export function setCancelled(b) { cancelled = b; }
export function setAiAbortController(c) { aiAbortController = c; }
export function setActualExportPath(s) { actualExportPath = s; }
export function setExportMailResult(o) { exportMailResult = o; }
export function setRunActive(b) { runActive = b; }

// 当前是否有真正在运行的子进程：进程引用还在，且未退出、未被 kill 才算
export function hasRunningTask() {
  return !!(currentProcess && currentProcess.exitCode === null && !currentProcess.killed);
}

// 「这一轮流水线还在跑吗」——历史记录里标「进行中」用它（评分在主进程内跑，不占子进程）
export function isRunActive() {
  return runActive;
}

// 「现在有活没干完」的完整口径 = 整轮流水线 或 在跑的子进程。关窗口确认之类的判断一律用它
export function isBusy() {
  return isRunActive() || hasRunningTask();
}

// 向当前子进程 stdin 写一行控制信号（CANCEL）。写失败时挂个空 error 监听吞掉 EPIPE
export function sendStdinSignal(signal) {
  const p = currentProcess;
  if (p?.stdin?.writable) {
    const onError = () => {};
    p.stdin.on('error', onError);
    p.stdin.write(signal + '\n');
    p.stdin.off('error', onError);
  }
}

// 延迟强杀当前子进程（导出没有清理要等，给 2s 收尾即可）。只杀同一个进程，
// 取消后若已开始新任务，currentProcess 已换，不能按旧引用误杀
export function scheduleForceKill() {
  const proc = currentProcess;
  setTimeout(() => {
    if (currentProcess === proc) { currentProcess.kill(); currentProcess = null; }
  }, 2000);
}
