import fs from 'node:fs';
import path from 'node:path';

const LEVELS = { debug: 10, info: 20, warn: 30, error: 40, silent: 99 };

const COLORS = {
  debug: '\u001b[90m',
  info: '\u001b[36m',
  warn: '\u001b[33m',
  error: '\u001b[31m',
};
const RESET = '\u001b[0m';

const MAX_LOG_BYTES = 10 * 1024 * 1024;

let logFile = '';

/**
 * 打开文件日志。后台运行时没有控制台，日志必须由进程自己落盘。
 */
export function useLogFile(file) {
  logFile = file || '';
  if (!logFile) return;
  try {
    fs.mkdirSync(path.dirname(logFile), { recursive: true });
  } catch {
    /* 目录创建失败时退化为只输出到控制台 */
  }
}

function rotateIfNeeded() {
  if (!logFile) return;
  try {
    const stat = fs.statSync(logFile);
    if (stat.size <= MAX_LOG_BYTES) return;
    const backup = `${logFile}.1`;
    try {
      fs.unlinkSync(backup);
    } catch {
      /* 没有旧备份 */
    }
    fs.renameSync(logFile, backup);
  } catch {
    /* 文件还不存在 */
  }
}

function timestamp() {
  const d = new Date();
  const pad = (n, w = 2) => String(n).padStart(w, '0');
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(
    d.getMinutes(),
  )}:${pad(d.getSeconds())}.${pad(d.getMilliseconds(), 3)}`;
}

export function createLogger(level = 'info', scope = 'app') {
  const threshold = LEVELS[level] ?? LEVELS.info;
  const useColor = process.stdout.isTTY && !process.env.NO_COLOR;

  const emit = (lvl, args) => {
    if (LEVELS[lvl] < threshold) return;

    const rendered = args.map((a) => (typeof a === 'string' ? a : safeStringify(a))).join(' ');
    const head = `[${timestamp()}] ${lvl.toUpperCase().padEnd(5)} ${scope}`;
    const plain = `${head} ${rendered}`;

    const colored = `${useColor ? COLORS[lvl] : ''}${head}${useColor ? RESET : ''}`;
    const fn = lvl === 'error' ? console.error : lvl === 'warn' ? console.warn : console.log;
    try {
      fn(colored, ...args);
    } catch {
      /* 无控制台时忽略 */
    }

    if (!logFile) return;
    try {
      rotateIfNeeded();
      fs.appendFileSync(logFile, `${plain}\n`, 'utf8');
    } catch {
      /* 写盘失败不阻断主流程 */
    }
  };

  return {
    debug: (...a) => emit('debug', a),
    info: (...a) => emit('info', a),
    warn: (...a) => emit('warn', a),
    error: (...a) => emit('error', a),
    child: (childScope) => createLogger(level, `${scope}:${childScope}`),
  };
}

function safeStringify(value) {
  try {
    return JSON.stringify(value);
  } catch {
    return String(value);
  }
}

/** 日志里安全截断长文本 */
export function brief(value, max = 300) {
  const s = typeof value === 'string' ? value : safeStringify(value);
  if (s === undefined) return String(value);
  return s.length > max ? `${s.slice(0, max)}…(${s.length})` : s;
}
