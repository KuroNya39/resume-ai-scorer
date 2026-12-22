// electron/util.mjs — 路径、终端日志、通用工具（最底层，被所有模块依赖，不反向依赖任何业务模块）
import { app } from 'electron';
import { resolve, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { mkdirSync, appendFileSync, statSync, renameSync, rmSync, existsSync } from 'node:fs';
import iconv from 'iconv-lite';

// 本文件所在目录（electron/）。注：不导出 __dirname 这个裸名字（易与局部变量遮蔽），统一叫 ELECTRON_DIR。
export const ELECTRON_DIR = dirname(fileURLToPath(import.meta.url));
export const APP_ROOT = resolve(ELECTRON_DIR, '..');

// 用户数据目录（= %AppData%\resume-ai-scorer）：配置、岗位描述、候选人索引、日志都放这里
export const DATA_ROOT = app.getPath('userData');

// 用户在设置里选的文件夹 → 实际输出目录（<所选>/resume-ai-scorer/output）。
// 启动加载配置与选目录两个入口共用这一处
export const OUTPUT_FOLDER = 'resume-ai-scorer';
export const outputDirUnder = (root) => resolve(root, OUTPUT_FOLDER, 'output');

// 打包后 scripts/config/ocr-lang/node_modules 在 asarUnpack 目录，主进程与子进程都通过真实路径访问
export const UNPACKED_ROOT = app.isPackaged
  ? resolve(process.resourcesPath, 'app.asar.unpacked')
  : APP_ROOT;

// ===== 终端日志 =====
// 所有日志（含导出子脚本 stdout/stderr）同时写入日志文件，方便排查
const LOG_DIR = DATA_ROOT;
const LOG_PATH = resolve(LOG_DIR, 'app.log');
try { mkdirSync(LOG_DIR, { recursive: true }); } catch {}

// 日志轮转：单个文件写满 LOG_MAX_BYTES 就往后顺延一份，最多留 LOG_KEEP 份
// （app.log + app.log.1 … app.log.4），更旧的直接删掉 —— 体积上限 = 5MB × 5 = 25MB。
const LOG_MAX_BYTES = 5 * 1024 * 1024;
const LOG_KEEP = 5;
let logBytes = 0;
try { logBytes = statSync(LOG_PATH).size; } catch {}
function rotateLogs() {
  try {
    rmSync(`${LOG_PATH}.${LOG_KEEP - 1}`, { force: true });
    for (let i = LOG_KEEP - 1; i >= 1; i--) {
      const from = i === 1 ? LOG_PATH : `${LOG_PATH}.${i - 1}`;
      if (existsSync(from)) renameSync(from, `${LOG_PATH}.${i}`);
    }
  } catch {}
  logBytes = 0;
}

// 日志统一带时间戳（文件 + 终端），毫秒级便于排查耗时问题
function tsPrefix() {
  const d = new Date();
  const p = (n, w = 2) => String(n).padStart(w, '0');
  return `[${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}:${p(d.getSeconds())}.${p(d.getMilliseconds(), 3)}]`;
}
export function termLog(msg, stream = 'stdout') {
  const prefixed = `${tsPrefix()} ${msg}`;
  try {
    const buf = iconv.encode(prefixed, 'gbk');
    if (stream === 'stderr') {
      process.stderr.write(buf);
      process.stderr.write('\n');
    } else {
      process.stdout.write(buf);
      process.stdout.write('\n');
    }
  } catch {
    if (stream === 'stderr') process.stderr.write(prefixed + '\n');
    else process.stdout.write(prefixed + '\n');
  }
  try {
    if (logBytes >= LOG_MAX_BYTES) rotateLogs();
    const line = Buffer.from(prefixed + '\n', 'utf8');
    appendFileSync(LOG_PATH, line);
    logBytes += line.length;
  } catch {}
}

export function decodeBuffer(buf) {
  try {
    return new TextDecoder('utf-8', { fatal: true }).decode(buf);
  } catch {
    return iconv.decode(buf, 'gbk');
  }
}

export function sleep(ms) {
  return new Promise(r => setTimeout(r, ms));
}
