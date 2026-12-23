import { spawn } from 'node:child_process';

/**
 * 子进程（git / npm / npx）的环境：去掉所有凭据。
 * 跑测试时执行的是仓库里的代码，不能让它读到飞书、GitHub、Claude 的密钥。
 * git 推送需要的认证由 Workspace 单独、按次注入。
 */
const SECRET_ENV = /(TOKEN|SECRET|PASSWORD|PASSWD|API_KEY|APIKEY|PRIVATE|CREDENTIAL)|^(ANTHROPIC|FEISHU|GITHUB|OPENAI|CLAUDE|CODEX|OWNER)_/i;

export function childEnv(extra = {}, base = process.env) {
  const env = {};
  for (const [k, v] of Object.entries(base)) if (v !== undefined && !SECRET_ENV.test(k)) env[k] = v;
  return { ...env, ...extra };
}

const isWindows = process.platform === 'win32';
// Windows 上 npm / npx 是 .cmd，Node 新版本不允许不经 shell 直接启动 .cmd。
// 参数都是代码里写死的固定值，经 shell 也没有注入面
const needsShell = (cmd) => isWindows && /^(npm|npx)$/i.test(cmd);

/**
 * 跑一个命令，收集输出，不抛异常。
 * @returns {Promise<{code:number|null, stdout:string, output:string, timedOut:boolean}>}
 *   output 是 stdout + stderr 按到达顺序拼起来的（给人和模型看）
 */
export function run(cmd, args, { cwd, env = childEnv(), timeoutMs = 600_000, maxOutput = 4_000_000, signal } = {}) {
  return new Promise((resolve) => {
    let stdout = '';
    let output = '';
    let timedOut = false;
    let child;
    try {
      child = spawn(cmd, args, { cwd, env, shell: needsShell(cmd), windowsHide: true });
    } catch (err) {
      resolve({ code: -1, stdout: '', output: `启动 ${cmd} 失败：${err.message}`, timedOut: false });
      return;
    }
    const append = (chunk, isStdout) => {
      const s = chunk.toString();
      if (isStdout && stdout.length < maxOutput) stdout += s;
      if (output.length < maxOutput) output += s;
    };
    child.stdout?.on('data', (c) => append(c, true));
    child.stderr?.on('data', (c) => append(c, false));

    const kill = () => {
      if (isWindows && child.pid) spawn('taskkill', ['/pid', String(child.pid), '/T', '/F'], { windowsHide: true });
      else child.kill('SIGKILL');
    };
    const timer = setTimeout(() => {
      timedOut = true;
      kill();
    }, timeoutMs);
    const onAbort = () => kill();
    signal?.addEventListener('abort', onAbort, { once: true });

    child.on('error', (err) => {
      output += `\n${cmd} 出错：${err.message}`;
    });
    child.on('close', (code) => {
      clearTimeout(timer);
      signal?.removeEventListener('abort', onAbort);
      resolve({ code: timedOut ? null : code, stdout, output, timedOut });
    });
  });
}

/** 取输出的末尾（测试失败信息通常在最后） */
export function tail(text, max = 12_000) {
  const s = String(text ?? '');
  return s.length > max ? `…（前面省略 ${s.length - max} 字）\n${s.slice(-max)}` : s;
}
