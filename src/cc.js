import { ROUTER_POLICY } from './greatrouter.js';
/**
 * 远程 Claude Code：主人在飞书私聊里用 /cc 开 打开后，私聊消息交给本机的 Claude Code。
 *
 * - 每条消息起一个 `claude -p` 进程（stream-json 进出），按仓库记住会话编号，下一条接着聊。
 * - 默认 auto 模式（CC_PERMISSION_MODE）：安全的操作由 Claude Code 自带的分类器直接放行，不打扰主人；
 *   仍要人批的操作由 Claude Code 发 can_use_tool 控制请求，这里转成飞书提示，主人回 /cc 批 或 /cc 不批 后再答复它。
 *   等审批时进程停在原地。
 * - 进程环境去掉所有凭据，只显式给模型中转的地址和 token（和红皇后自己用的同一套）。
 */
import { spawn as nodeSpawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import readline from 'node:readline';

import { isQuotaError } from './providers/quota.js';
import { repoTools } from './cc-codex.js';
import { childEnv } from './proc.js';
import { createLogger } from './logger.js';

const isWindows = process.platform === 'win32';

/** claude --permission-mode 能取的值 */
export const PERMISSION_MODES = ['auto', 'acceptEdits', 'bypassPermissions', 'manual', 'dontAsk', 'plan'];

export const CC_PROMPT = [
  ROUTER_POLICY,
  '你是主人的 Claude Code，正通过飞书私聊被远程使用（红皇后转发），主人多半在手机上、不在电脑前。',
  '- 用简体中文，回复简洁、适合手机阅读。不要贴大段代码或长输出，说清楚改了哪些文件、怎么验证的。',
  '- 改文件、跑普通命令直接做，危险的操作会被拦下或要主人在飞书里审批。被拒绝时不要换写法绕过，说明情况，等主人指示。',
  '- 你是红皇后进程的子进程：重启或停止红皇后（计划任务 RedQueenAgent、windows/stop.ps1 等）会中断你自己。确实要重启时放到最后一步，并先在回复里说明。不要另起第二个红皇后实例。',
  '- 改白皇后前先读 D:\\WhiteQueen\\COORDINATION.md 并遵守里面的规矩（主人的 Codex 也在改白皇后）。',
].join('\n');

/** 「名字=目录」，用 ; 或换行分隔 */
export function parseRepos(text) {
  const repos = [];
  for (const part of String(text ?? '').split(/[;\n]+/)) {
    const eq = part.indexOf('=');
    if (eq <= 0) continue;
    const name = part.slice(0, eq).trim();
    const dir = part.slice(eq + 1).trim();
    if (name && dir && !repos.some((r) => r.name === name)) repos.push({ name, dir });
  }
  return repos;
}

const versionOf = (dir) => (dir.match(/anthropic\.claude-code-(\d+(?:\.\d+)*)/)?.[1] || '0').split('.').map(Number);
const newer = (a, b) => {
  const x = versionOf(a);
  const y = versionOf(b);
  for (let i = 0; i < Math.max(x.length, y.length); i += 1) {
    if ((x[i] || 0) !== (y[i] || 0)) return (y[i] || 0) - (x[i] || 0);
  }
  return 0;
};

/**
 * VS Code 插件自带的 claude.exe。插件升级会换目录，所以每次用的时候现找最新版本。
 * @returns {string} 找不到时返回空串
 */
export function findClaudeExecutable({ home = os.homedir(), exists = fs.existsSync, readdir = fs.readdirSync } = {}) {
  const root = path.join(home, '.vscode', 'extensions');
  let dirs = [];
  try {
    dirs = readdir(root).filter((d) => d.startsWith('anthropic.claude-code-'));
  } catch {
    return '';
  }
  for (const dir of dirs.sort(newer)) {
    const exe = path.join(root, dir, 'resources', 'native-binary', isWindows ? 'claude.exe' : 'claude');
    if (exists(exe)) return exe;
  }
  return '';
}

/**
 * Claude Code 的进程环境：去掉凭据和父进程的 Claude Code 会话变量，只给模型中转的地址和 token。
 * git 推送走系统的凭据管理器，不需要 GitHub token。
 */
export function ccEnv(config, base = process.env) {
  const env = childEnv({}, base);
  for (const key of Object.keys(env)) if (/^CLAUDE/i.test(key)) delete env[key];
  const { baseUrl, authToken, apiKey } = config.claude;
  if (baseUrl) env.ANTHROPIC_BASE_URL = baseUrl;
  if (authToken) env.ANTHROPIC_AUTH_TOKEN = authToken;
  if (apiKey) env.ANTHROPIC_API_KEY = apiKey;
  return env;
}

const clip = (s, n) => (s.length > n ? `${s.slice(0, n)}…` : s);

/** 工具调用的一句话描述：状态行和审批提示用 */
export function describeTool(name, input = {}) {
  if (name === 'Bash' || name === 'PowerShell') return `${name}：${input.command ?? ''}`;
  const file = input.file_path || input.notebook_path || input.path;
  if (file) return `${name}：${file}`;
  if (input.pattern) return `${name}：${input.pattern}`;
  if (input.url) return `${name}：${input.url}`;
  return `${name}：${clip(JSON.stringify(input), 200)}`;
}

const STEP = {
  Read: '读', Edit: '改', MultiEdit: '改', Write: '写', NotebookEdit: '改',
  Glob: '找文件', Grep: '搜', Bash: '跑', PowerShell: '跑', WebFetch: '看网页', WebSearch: '搜网页', Agent: '派子任务', Task: '派子任务',
};

export function stepLabel(name, input = {}) {
  const verb = STEP[name] || name;
  const target = input.command || input.file_path || input.pattern || input.url || input.description || '';
  return target ? `${verb} ${clip(String(target).replace(/\s+/g, ' '), 80)}` : verb;
}

export class ClaudeCodeBridge {
  constructor({ config, quota, logger, spawn = nodeSpawn, findExecutable = findClaudeExecutable, stateFile = config.cc.stateFile }) {
    this.config = config;
    this.quota = quota;
    this.recent = new Map();
    this.log = logger || createLogger(config.logLevel, 'cc');
    this.spawn = spawn;
    this.findExecutable = findExecutable;
    this.stateFile = stateFile;
    this.repos = config.cc.repos;
    this.state = { enabled: false, repo: this.repos[0]?.name || '', sessions: {} };
    this.#load();
    if (!this.repos.some((r) => r.name === this.state.repo)) this.state.repo = this.repos[0]?.name || '';
    this.current = null; // 正在跑的一轮：{ child, pending, startedAt }
    this.spent = 0; // 本次启动以来的费用（美元）
  }

  get available() {
    return this.repos.length > 0;
  }

  get active() {
    return this.available && this.state.enabled;
  }

  get running() {
    return Boolean(this.current);
  }

  get pending() {
    return this.current?.pending || null;
  }

  repo(name = this.state.repo) {
    return this.repos.find((r) => r.name === name) || null;
  }

  #load() {
    if (!this.stateFile) return;
    try {
      const saved = JSON.parse(fs.readFileSync(this.stateFile, 'utf8'));
      this.state = { ...this.state, ...saved, sessions: { ...(saved.sessions || {}) } };
    } catch {
      /* 第一次用，没有文件 */
    }
  }

  #save() {
    if (!this.stateFile) return;
    try {
      fs.mkdirSync(path.dirname(this.stateFile), { recursive: true });
      const tmp = `${this.stateFile}.tmp`;
      fs.writeFileSync(tmp, JSON.stringify(this.state, null, 2));
      fs.renameSync(tmp, this.stateFile);
    } catch (err) {
      this.log.warn(`保存 Claude Code 状态失败：${err.message}`);
    }
  }

  enable(name) {
    if (name && !this.repo(name)) return { ok: false, error: this.#unknownRepo(name) };
    if (name && name !== this.state.repo && this.running) return { ok: false, error: '还有一轮在跑，先 /cc 停 再换仓库。' };
    this.state.enabled = true;
    if (name) this.state.repo = name;
    this.#save();
    return { ok: true, repo: this.repo() };
  }

  disable() {
    const stopped = this.stop('主人关掉了 Claude Code');
    this.state.enabled = false;
    this.#save();
    return { stopped };
  }

  switchTo(name) {
    if (!this.repo(name)) return { ok: false, error: this.#unknownRepo(name) };
    if (this.running) return { ok: false, error: '还有一轮在跑，先 /cc 停 再换仓库。' };
    this.state.repo = name;
    this.#save();
    return { ok: true, repo: this.repo(), resumed: Boolean(this.state.sessions[name]) };
  }

  newSession() {
    if (this.running) return { ok: false, error: '还有一轮在跑，先 /cc 停。' };
    const had = Boolean(this.state.sessions[this.state.repo]);
    delete this.state.sessions[this.state.repo];
    this.recent.delete(this.state.repo);
    this.#save();
    return { ok: true, had };
  }

  #unknownRepo(name) {
    return `没有「${name}」这个仓库。可选：${this.repos.map((r) => r.name).join('、')}`;
  }

  /** 中断正在跑的一轮；等审批的操作按不批处理 */
  stop(reason = '主人中断了这一轮') {
    const run = this.current;
    if (!run) return false;
    run.stopReason = reason;
    run.pending?.resolve({ allow: false, reason });
    run.controller?.abort();
    this.#kill(run.child);
    return true;
  }

  #kill(child) {
    if (!child || child.exitCode !== null && child.exitCode !== undefined) return;
    try {
      if (isWindows && child.pid) this.spawn('taskkill', ['/pid', String(child.pid), '/T', '/F'], { windowsHide: true });
      else child.kill('SIGKILL');
    } catch (err) {
      this.log.warn(`结束 Claude Code 进程失败：${err.message}`);
    }
  }

  /** 主人回 /cc 批 或 /cc 不批 */
  answer(allow, reason = '') {
    const pending = this.pending;
    if (!pending) return false;
    pending.resolve({ allow, reason });
    return true;
  }

  statusRows() {
    const repo = this.repo();
    const rows = [
      ['状态', this.active ? '已接入：私聊消息交给 Claude Code' : '未接入：私聊消息由红皇后回答'],
      ['仓库', repo ? `${repo.name}（${repo.dir}）` : '没有配置 CC_REPOS'],
      ...(this.quota ? [['额度备用', this.quota.backup.label + (this.quota.mode === 'claude' ? ' · 已固定 Claude' : this.quota.active ? ' · 使用中' : ' · 待命')]] : []),
      ['可选仓库', this.repos.map((r) => r.name).join('、') || '无'],
      ['会话', this.state.sessions[this.state.repo] ? `接着上次（${this.state.sessions[this.state.repo].slice(0, 8)}）` : '新会话'],
      ['正在跑', this.current ? `已 ${Math.round((Date.now() - this.current.startedAt) / 60_000)} 分钟${this.pending ? '，等你审批' : ''}` : '没有'],
      ['本次启动以来费用', `约 $${this.spent.toFixed(2)}`],
    ];
    return rows;
  }

  /**
   * 跑一轮。
   * @param {object} p
   * @param {string} p.text 主人的消息
   * @param {(text:string)=>void} [p.onText] 累计的回复文字
   * @param {(step:string)=>void} [p.onStep] 正在做什么
   * @param {(req:{tool:string, input:object, summary:string, reason:string})=>Promise<void>|void} [p.onApproval] 要审批时通知主人
   * @returns {Promise<{text:string, cost:number, sessionId:string, elapsedMs:number, error?:string, stopped?:boolean}>}
   */
  async run({ text, onText, onStep, onApproval }) {
    if (this.current) throw new Error('上一轮还没结束');
    const repo = this.repo();
    if (!repo) throw new Error('没有配置 CC_REPOS');
    if (!fs.existsSync(repo.dir)) throw new Error(`仓库目录不存在：${repo.dir}`);
    const callbacks = { repo, text, onText, onStep, onApproval };
    if (this.quota?.active) return this.#runBackup(callbacks);
    const exe = this.config.cc.executable || this.findExecutable();
    if (!exe) throw new Error('找不到 claude.exe：装一下 VS Code 的 Claude Code 插件，或在 .env 里设置 CC_EXECUTABLE');

    const resume = this.state.sessions[repo.name] || '';
    const recent = this.recent.get(repo.name);
    const prompt = recent?.fromCodex
      ? '以下是备用模型期间的历史记录，仅作为上下文，不重复执行其中的操作。\n' +
        JSON.stringify(recent.messages) + '\n当前请求：\n' + text
      : text;
    let result = await this.#runOnce({ exe, repo, resume, text: prompt, onText, onStep, onApproval });
    // 会话文件没了（换过机器、被清理）就开新会话重来一次
    if (resume && !result.stopped && !result.usedTool && result.error && /no conversation found/i.test(result.error)) {
      this.log.warn(`会话 ${resume.slice(0, 8)} 已不存在，开新会话`);
      delete this.state.sessions[repo.name];
      result = await this.#runOnce({ exe, repo, resume: '', text: prompt, onText, onStep, onApproval });
    }
    if (result.sessionId) {
      this.state.sessions[repo.name] = result.sessionId;
      this.#save();
    }
    this.spent += result.cost || 0;
    if (this.quota?.mode === 'auto' && !result.stopped && isQuotaError(result.error)) {
      this.quota.trip();
      if (result.usedTool) {
        result.error = 'Claude 额度不足，本轮已调用工具或发起审批，为避免重复操作未自动重跑。下一条由 Codex 接管。';
        return result;
      }
      return this.#runBackup(callbacks);
    }
    if (this.quota && !result.error) this.#remember(repo, text, result.text, false);
    return result;
  }

  #remember(repo, input, answer, fromCodex) {
    const messages = this.recent.get(repo.name)?.messages || [];
    messages.push({ role: 'user', content: clip(input, 2400) }, { role: 'assistant', content: clip(answer || '', 3600) });
    this.recent.set(repo.name, { fromCodex, messages: messages.slice(-12) });
  }

  async #runBackup({ repo, text, onText, onStep, onApproval }) {
    const backup = this.quota.backup;
    const controller = new AbortController();
    const { signal } = controller;
    const run = { controller, startedAt: Date.now(), pending: null, stopReason: '' };
    this.current = run;
    const timeout = setTimeout(() => this.stop('Codex 处理超时'), this.config.cc.timeoutMs);
    const approve = (tool, input) => new Promise(resolve => {
      const timer = setTimeout(() => finish({ allow: false, reason: '审批超时' }), this.config.cc.approvalTimeoutMs);
      const finish = verdict => {
        if (run.pending?.resolve !== finish) return;
        clearTimeout(timer);
        run.pending = null;
        resolve(verdict);
      };
      run.pending = { tool, input, provider: 'Codex', summary: describeTool(tool, input), reason: 'Codex 备用模式修改文件', resolve: finish };
      Promise.resolve().then(() => onApproval(run.pending)).catch(() => finish({ allow: false, reason: '审批卡发送失败' }));
    });
    const meta = () => ({ provider: backup.label, elapsedMs: Date.now() - run.startedAt, cost: 0, sessionId: '' });
    try {
      onText?.(' ');
      onStep?.((this.quota.mode === 'codex' ? '已手动选择 ' : 'Claude 额度不足或限流，已切换到 ') + backup.label);
      const editable = onApproval && !['plan', 'dontAsk'].includes(this.config.cc.permissionMode);
      const scope = repoTools({ repo, approve: editable ? approve : null, signal, logger: this.log });
      const board = path.resolve(repo.dir).toLowerCase().startsWith('d:\\whitequeen\\')
        ? path.resolve('D:\\WhiteQueen\\COORDINATION.md') : null;
      const notice = board ? fs.readFileSync(board, 'utf8') : '';
      const output = await backup.runTurn({
        system: ROUTER_POLICY + '\n你是红皇后的 Codex 备用开发助手。当前仓库：' + repo.name +
          '。用中文回复。只能使用提供的仓库工具，修改需主人批准。不能执行 shell、部署或推送，不得声称已做这些操作。' +
          '你只有近期对话，缺失的上下文请明确说明。不要复述密钥。PR 使用英文。' +
          (board ? '\n请先核对以下白皇后协作记录。遇到需要回复或协调才能改的文件，请先说明并停止修改。\n' + notice : ''),
        input: text, history: this.recent.get(repo.name)?.messages.slice() || [],
        ...scope, signal, onText, onToolCall: ({ name, input }) => onStep?.(stepLabel(name, input)),
      });
      signal.throwIfAborted();
      this.#remember(repo, text, output.text, true);
      return { ...meta(), text: output.text };
    } catch (error) {
      return { ...meta(), text: '', stopped: signal.aborted, error: run.stopReason || '备用 Codex 失败：' + error.message };
    } finally {
      clearTimeout(timeout);
      if (this.current === run) this.current = null;
    }
  }

  #runOnce({ exe, repo, resume, text, onText, onStep, onApproval }) {
    const { cc } = this.config;
    const args = [
      '-p', '--input-format', 'stream-json', '--output-format', 'stream-json', '--verbose',
      '--permission-mode', PERMISSION_MODES.includes(cc.permissionMode) ? cc.permissionMode : 'auto', '--permission-prompts', 'host', '--permission-prompt-tool', 'stdio',
      '--append-system-prompt', CC_PROMPT,
    ];
    if (cc.model || this.quota) args.push('--model', cc.model || this.config.claude.model);
    if (this.quota) args.push('--effort', this.config.claude.effort);
    if (resume) args.push('--resume', resume);

    const startedAt = Date.now();
    return new Promise((resolve) => {
      let child;
      try {
        child = this.spawn(exe, args, { cwd: repo.dir, env: ccEnv(this.config), windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'] });
      } catch (err) {
        resolve({ text: '', cost: 0, sessionId: '', elapsedMs: 0, error: `启动 Claude Code 失败：${err.message}` });
        return;
      }
      const run = { child, pending: null, startedAt, stopReason: '' };
      this.current = run;

      let sessionId = resume;
      let answer = '';
      let final = null;
      let stderr = '';
      let settled = false;
      let usedTool = false;
      const approved = new Set(); // 这一轮里批过的同一操作，再来就不重复问

      const write = (obj) => {
        try {
          child.stdin.write(`${JSON.stringify(obj)}\n`);
        } catch (err) {
          this.log.warn(`写入 Claude Code 失败：${err.message}`);
        }
      };
      const timer = setTimeout(() => this.stop(`超过 ${Math.round(cc.timeoutMs / 60_000)} 分钟，自动中断`), cc.timeoutMs);
      timer.unref?.();

      const finish = (outcome) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        if (this.current === run) this.current = null;
        resolve({ sessionId, usedTool, elapsedMs: Date.now() - startedAt, cost: 0, ...outcome });
      };

      const decide = async (msg) => {
        const { request_id: requestId, request } = msg;
        const input = request.input || {};
        const key = `${request.tool_name}\u0000${JSON.stringify(input)}`;
        let verdict;
        if (approved.has(key)) {
          verdict = { allow: true };
        } else {
          verdict = await new Promise((done) => {
            const timeout = setTimeout(() => done({ allow: false, reason: `主人 ${Math.round(cc.approvalTimeoutMs / 60_000)} 分钟内没有批准` }), cc.approvalTimeoutMs);
            timeout.unref?.();
            run.pending = {
              tool: request.tool_name,
              input,
              summary: describeTool(request.tool_name, input),
              reason: request.decision_reason || request.description || '',
              resolve: (v) => { clearTimeout(timeout); done(v); },
            };
            onStep?.(`⏸ 等你审批：${clip(describeTool(request.tool_name, input), 120)}`);
            Promise.resolve(onApproval?.(run.pending)).catch((err) => this.log.warn(`发送审批提示失败：${err.message}`));
          });
          run.pending = null;
        }
        if (verdict.allow) approved.add(key);
        this.log.info(`Claude Code 审批 ${verdict.allow ? '批准' : '不批'}：${clip(describeTool(request.tool_name, input), 200)}`);
        if (settled) return;
        write({
          type: 'control_response',
          response: {
            subtype: 'success',
            request_id: requestId,
            response: verdict.allow
              ? { behavior: 'allow', updatedInput: input }
              : { behavior: 'deny', message: verdict.reason ? `主人不批准：${verdict.reason}` : '主人不批准这个操作' },
          },
        });
        if (verdict.allow) onStep?.(stepLabel(request.tool_name, input));
      };

      const onLine = (line) => {
        let msg;
        try {
          msg = JSON.parse(line);
        } catch {
          return;
        }
        if (msg.session_id) sessionId = msg.session_id;
        if (msg.type === 'control_request') {
          if (msg.request?.subtype === 'can_use_tool') { usedTool = true; void decide(msg); }
          else write({ type: 'control_response', response: { subtype: 'error', request_id: msg.request_id, error: '红皇后不支持这个请求' } });
          return;
        }
        if (msg.type === 'assistant' && Array.isArray(msg.message?.content)) {
          for (const block of msg.message.content) {
            if (block.type === 'text' && block.text?.trim()) {
              answer = answer ? `${answer}\n\n${block.text.trim()}` : block.text.trim();
              onText?.(answer);
            } else if (block.type === 'tool_use') {
              usedTool = true;
              onStep?.(stepLabel(block.name, block.input));
            }
          }
          return;
        }
        if (msg.type === 'result') {
          final = msg;
          try {
            child.stdin.end();
          } catch {
            /* 已经关了 */
          }
        }
      };

      readline.createInterface({ input: child.stdout }).on('line', onLine);
      child.stderr?.on('data', (c) => { if (stderr.length < 20_000) stderr += c; });
      child.on('error', (err) => finish({ text: answer, error: `Claude Code 出错：${err.message}` }));
      child.on('close', (code) => {
        if (run.stopReason) return finish({ text: answer, stopped: true, error: run.stopReason });
        if (!final) {
          const tail = stderr.trim().split(/\r?\n/).slice(-5).join('\n');
          return finish({ text: answer, error: `Claude Code 没有给出结果就退出了（退出码 ${code}）${tail ? `：${tail}` : ''}` });
        }
        const cost = Number(final.total_cost_usd) || 0;
        const resultText = typeof final.result === 'string' ? final.result.trim() : '';
        if (final.is_error || final.subtype !== 'success') {
          return finish({ text: answer, cost, error: resultText || final.subtype || 'Claude Code 报错' });
        }
        finish({ text: resultText || answer, cost });
      });

      write({ type: 'user', message: { role: 'user', content: text } });
    });
  }
}
