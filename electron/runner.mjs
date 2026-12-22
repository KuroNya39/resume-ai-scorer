// electron/runner.mjs — 导出子进程执行：spawn 导出脚本、解析 stdout 进度、接管当前进程状态。
import { spawn } from 'node:child_process';
import { resolve } from 'node:path';
import { app } from 'electron';
import { termLog, decodeBuffer, UNPACKED_ROOT, APP_ROOT } from './util.mjs';
import { setCurrentProcess, setActualExportPath, setExportMailResult, cancelled, OUTPUT_DIR } from './state.mjs';
import { sendProgress } from './window.mjs';

// ===== stdout 进度解析 =====
function parseExportProgress(line) {
  // 捕获实际输出的文件路径（文件被占用时会改用带时间戳的名字）
  const pathMatch = line.match(/导出成功：\s*(.+)/) || line.match(/另存为：\s*(.+)/);
  if (pathMatch) {
    setActualExportPath(pathMatch[1].trim());
  }
  if (line.includes('导出成功')) return { progress: 100, message: line.trim() };
  if (line.includes('共导出')) return { progress: 90, message: line.trim() };
  // 邮件发送结果标记（不显示到进度条，只记录状态供完成页判断是否真发成功）
  const mailOkMatch = line.match(/^MAIL_OK:(.+)$/);
  if (mailOkMatch) {
    setExportMailResult({ status: 'ok', to: mailOkMatch[1].trim(), error: '' });
    return { skip: true };
  }
  const mailFailMatch = line.match(/^MAIL_FAIL:(.+)$/);
  if (mailFailMatch) {
    setExportMailResult({ status: 'fail', to: '', error: mailFailMatch[1].trim() });
    return { skip: true };
  }
  return null;
}

// ===== 脚本执行 =====
// step 固定为 3（导出 Excel），进度推给「3 导出 Excel」那一步
function runScript(scriptName, args, step, parseFn, extraEnv = {}, taskType = '') {
  return new Promise((resolvePromise, rejectPromise) => {
    const scriptPath = resolve(UNPACKED_ROOT, 'scripts', scriptName);
    const procCwd = app.isPackaged ? OUTPUT_DIR : APP_ROOT;

    termLog(`[main] start: scripts/${scriptName} ${args.join(' ')}`);
    sendProgress(step, 'running', 0, '正在生成 Excel…');

    const proc = spawn(process.execPath, [scriptPath, ...args], {
      cwd: procCwd,
      stdio: ['pipe', 'pipe', 'pipe'],
      env: { ...process.env, ...extraEnv, ELECTRON_RUN_AS_NODE: '1' },
    });

    setCurrentProcess(proc);
    proc._taskType = taskType;

    const stderrLines = [];

    proc.stdout.on('data', (data) => {
      const lines = decodeBuffer(data).split('\n').filter(Boolean);
      for (const line of lines) {
        termLog(`[${scriptName}] ${line}`);
        const parsed = parseFn ? parseFn(line) : null;
        if (parsed?.skip) {
          // 不显示到界面
        } else if (parsed) {
          sendProgress(step, 'running', parsed.progress, parsed.message);
        } else {
          // 脚本原始日志默认只进日志；只有「异常/失败」类才显示到界面，避免技术噪音上屏
          const t = line.trim();
          if (/❌|失败|错误|异常|无法|未找到|跳过/.test(t)) {
            sendProgress(step, 'running', null, t);
          }
        }
      }
    });

    proc.stderr.on('data', (data) => {
      const text = decodeBuffer(data).trim();
      if (text) {
        stderrLines.push(text);
        if (stderrLines.length > 20) stderrLines.shift();
        sendProgress(step, 'running', null, text);
        termLog(`[${scriptName} stderr] ${text}`, 'stderr');
      }
    });

    proc.on('error', (err) => {
      setCurrentProcess(null);
      rejectPromise(cancelled ? new Error('已取消') : err);
    });

    proc.on('close', (code) => {
      setCurrentProcess(null);
      if (cancelled) rejectPromise(new Error('已取消'));
      else if (code !== 0) {
        const extra = stderrLines.length > 0 ? '\n' + stderrLines.join('\n') : '';
        rejectPromise(new Error(`${scriptName} 退出码 ${code}${extra}`));
      } else {
        sendProgress(step, 'done', 100, `${scriptName} 完成`);
        resolvePromise();
      }
    });
  });
}

export { parseExportProgress, runScript };
