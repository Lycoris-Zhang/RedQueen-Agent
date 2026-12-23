import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

import { createLogger } from './logger.js';
import { childEnv, run, tail } from './proc.js';

/**
 * 中台仓库的本地工作区：一份固定的克隆（work/repo），议题之间串行复用。
 *
 * 每个议题：fetch 基线 → 在 redqueen/issue-N 分支上强制检出 origin/<基线> → 清掉上一轮的残留
 * （保留 node_modules，省去每次重装依赖）。推送时按次注入 token，不写进 .git/config。
 */
export class Workspace {
  constructor({ root, repo, baseBranch, token = '', logger, runner = run }) {
    this.root = root;
    this.dir = path.join(root, 'repo');
    this.repo = repo;
    this.baseBranch = baseBranch;
    this.token = token;
    this.runner = runner;
    this.log = logger || createLogger('info', 'workspace');
  }

  /** token 通过 GIT_CONFIG_* 环境变量传给 git：不出现在命令行（ps 看不到）也不落盘 */
  #authEnv() {
    if (!this.token) return {};
    const basic = Buffer.from(`x-access-token:${this.token}`).toString('base64');
    return {
      GIT_CONFIG_COUNT: '1',
      GIT_CONFIG_KEY_0: 'http.https://github.com/.extraheader',
      GIT_CONFIG_VALUE_0: `AUTHORIZATION: basic ${basic}`,
    };
  }

  async git(args, { cwd = this.dir, auth = false, timeoutMs = 300_000, allowFail = false, signal } = {}) {
    // GCM_INTERACTIVE：Windows 的 Git Credential Manager 不许弹登录窗（后台任务没人点，会一直卡住）
    const env = childEnv({ GIT_TERMINAL_PROMPT: '0', GCM_INTERACTIVE: 'never', ...(auth ? this.#authEnv() : {}) });
    // Windows 版 git 默认 autocrlf=true，会把工作区文件转成 CRLF：模型按 LF 写的 edit_file 永远匹配不上，
    // 测试快照也可能因换行不同而失败。每条命令都强制按仓库原样（LF）检出，并允许超长路径。
    const res = await this.runner('git', ['-c', 'core.autocrlf=false', '-c', 'core.longpaths=true', ...args], { cwd, env, timeoutMs, signal });
    if (res.code !== 0 && !allowFail) {
      throw new Error(`git ${args.find((a) => !a.startsWith('-')) || args[0]} 失败（${res.timedOut ? '超时' : res.code}）：${tail(res.output, 1500)}`);
    }
    return res;
  }

  async ensureClone({ signal } = {}) {
    if (fs.existsSync(path.join(this.dir, '.git'))) return false;
    fs.mkdirSync(this.root, { recursive: true });
    this.log.info(`首次克隆 ${this.repo}（${this.baseBranch}）…`);
    await this.git(
      ['clone', '--single-branch', '--branch', this.baseBranch, '--no-tags', `https://github.com/${this.repo}.git`, this.dir],
      { cwd: this.root, timeoutMs: 900_000, signal },
    );
    return true;
  }

  /** @returns {Promise<{dir:string, branch:string, baseSha:string}>} */
  async prepare(number, { signal, baseRef, resume } = {}) {
    await this.ensureClone({ signal });
    const base = this.baseBranch;
    await this.git(['fetch', '--no-tags', 'origin', `+refs/heads/${base}:refs/remotes/origin/${base}`], { timeoutMs: 600_000, signal });
    const branch = `redqueen/issue-${number}`;
    // baseRef 只给演练用：从历史上某个提交开始，重做一个已经修好的议题
    this.reservationBranch=baseRef ? null : branch;
    this.reserved=null;
    this.currentBase = baseRef || `origin/${base}`;
    if (resume && !baseRef && (await this.git(['branch', '--show-current'])).stdout.trim() === branch) {
      const head = (await this.git(['rev-parse', 'HEAD'])).stdout.trim();
      if (head === (await this.git(['rev-parse', this.currentBase])).stdout.trim()) {
        this.log.info('Resuming interrupted workspace on ' + branch);
        return { dir: this.dir, branch, baseSha: head, resumed: true };
      }
    }
    await this.git(['checkout', '-q', '-f', '-B', branch, this.currentBase]);
    await this.git(['clean', '-q', '-ffdx', '-e', 'node_modules']);
    const { stdout } = await this.git(['rev-parse', 'HEAD']);
    return { dir: this.dir, branch, baseSha: stdout.trim() };
  }

  /**
   * 跟进已有的 PR：在最新的基线上新建分支，再把 PR 分支的全部改动 squash 进暂存区。
   * 这样复核看到的永远是「整个 PR 相对最新基线」的补丁，迁移编号等规则照常生效。
   * 合并冲突时退回干净的基线，把上一版补丁交给模型重做。
   * @returns {Promise<{applied:boolean, previousPatch:string}>}
   */
  async preparePr(number, { sourceRepo, branch, signal }) {
    await this.ensureClone({ signal });
    const base = this.baseBranch;
    await this.git(['fetch', '--no-tags', 'origin', `+refs/heads/${base}:refs/remotes/origin/${base}`], { timeoutMs: 600_000, signal });
    const prRef = `refs/remotes/redqueen-pr/${branch}`;
    await this.git(['fetch', '--no-tags', `https://github.com/${sourceRepo}.git`, `+refs/heads/${branch}:${prRef}`], { auth: true, timeoutMs: 600_000, signal });
    this.reservationBranch=branch;
    this.reserved=null;
    this.currentBase = `origin/${base}`;
    const { stdout: mergeBase } = await this.git(['merge-base', this.currentBase, prRef]);
    const { stdout: previousPatch } = await this.git(['diff', '--no-color', '--no-ext-diff', mergeBase.trim(), prRef]);
    await this.git(['checkout', '-q', '-f', '-B', branch, this.currentBase]);
    await this.git(['clean', '-q', '-ffdx', '-e', 'node_modules']);
    const merged = await this.git(['merge', '--squash', prRef], { allowFail: true, signal });
    if (merged.code !== 0) {
      await this.git(['reset', '-q', '--hard', this.currentBase]);
      await this.git(['clean', '-q', '-ffdx', '-e', 'node_modules']);
      return { applied: false, previousPatch };
    }
    return { applied: true, previousPatch };
  }

  async checkTree(signal) {
    signal?.throwIfAborted();
    await this.stageAll();
    return (await this.git(['write-tree'], { signal })).stdout.trim();
  }

  async stageAll() {
    await this.git(['add', '-A']);
  }

  /** 暂存区相对 HEAD 的改动 → [{status:'A'|'M'|'D', path}] */
  async stagedFiles() {
    const { stdout } = await this.git(['diff', '--cached', '--name-status', '--no-renames', '-z']);
    const parts = stdout.split('\0').filter(Boolean);
    const files = [];
    for (let i = 0; i + 1 < parts.length; i += 2) files.push({ status: parts[i][0], path: parts[i + 1] });
    return files;
  }

  async stagedDiff() {
    const { stdout } = await this.git(['diff', '--cached', '--no-color', '--no-ext-diff']);
    return stdout;
  }

  /** 工作区现状（给模型看）：状态 + 统计 + 补丁 */
  async status({ maxPatch = 30_000 } = {}) {
    await this.stageAll();
    const [{ stdout: short }, { stdout: stat }, patch] = await Promise.all([
      this.git(['status', '--short']),
      this.git(['diff', '--cached', '--stat', '--no-color']),
      this.stagedDiff(),
    ]);
    const clipped = patch.length > maxPatch ? `${patch.slice(0, maxPatch)}\n…（补丁过长，只显示前 ${maxPatch} 字）` : patch;
    return { status: short.trim() || '（没有改动）', stat: stat.trim(), patch: clipped };
  }

  /** 基线上已有的迁移文件名（已排序） */
  async baseMigrations() {
    const ref = this.currentBase || `origin/${this.baseBranch}`;
    const { stdout } = await this.git(['ls-tree', '--name-only', ref, 'supabase/migrations/'], { allowFail: true });
    const base=stdout.split('\n').map((s) => s.trim()).filter(Boolean).map((p) => path.posix.basename(p));
    if(this.reservations && this.reservationBranch){
      if(!this.reserved || Date.now()-this.reserved.at>300000) {
        this.reserved={names:await this.reservations(this.reservationBranch),at:Date.now()};
      }
      base.push(...this.reserved.names);
    }
    return [...new Set(base)].sort();
  }

  async commit({ message, name, email }) {
    await this.git(['-c', `user.name=${name}`, '-c', `user.email=${email}`, 'commit', '-q', '--no-verify', '-m', message]);
    const { stdout } = await this.git(['rev-parse', 'HEAD']);
    return stdout.trim();
  }

  /** 推到 targetRepo 的同名分支（自己的分支，允许强推覆盖上一次的尝试） */
  async push({ targetRepo, branch, signal }) {
    await this.git(
      ['push', '--force', '--no-verify', `https://github.com/${targetRepo}.git`, `HEAD:refs/heads/${branch}`],
      { auth: true, timeoutMs: 300_000, signal },
    );
  }

  /**
   * 子目录的依赖：package-lock 没变就不重装。
   * @returns {Promise<{ok:boolean, skipped?:boolean, output?:string}>}
   */
  async ensureDeps(sub = '.', { signal } = {}) {
    const cwd = path.join(this.dir, sub);
    if (!fs.existsSync(path.join(cwd, 'package.json'))) return { ok: true, skipped: true };
    const lockFile = path.join(cwd, 'package-lock.json');
    const hasLock = fs.existsSync(lockFile);
    const hash = crypto.createHash('sha256')
      .update(hasLock ? fs.readFileSync(lockFile) : fs.readFileSync(path.join(cwd, 'package.json')))
      .digest('hex');
    const marker = path.join(cwd, 'node_modules', '.redqueen-deps');
    if (fs.existsSync(marker) && fs.readFileSync(marker, 'utf8') === hash) return { ok: true, skipped: true };

    this.log.info(`安装依赖：${sub === '.' ? '根目录' : sub}`);
    const args = hasLock ? ['ci', '--no-audit', '--no-fund', '--loglevel=error'] : ['install', '--no-audit', '--no-fund', '--loglevel=error'];
    const res = await this.runner('npm', args, { cwd, env: childEnv(), timeoutMs: 900_000, signal });
    if (res.code !== 0) return { ok: false, timedOut: res.timedOut, output: tail(res.output, 6000) };
    fs.mkdirSync(path.dirname(marker), { recursive: true });
    fs.writeFileSync(marker, hash);
    return { ok: true };
  }
}
