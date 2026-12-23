import fs from 'node:fs';
import path from 'node:path';

import { createLogger } from './logger.js';
import { forbiddenReason, nextMigrationNumber } from './guard.js';
import { childEnv, tail } from './proc.js';
import { validateInput } from './tools.js';

/**
 * coding agent 的工具：全部限定在工作区目录内。
 *
 * 刻意不给任意 shell：能跑的命令只有 AGENTS.md 规定的几项检查（CHECKS），
 * 子进程环境里没有任何密钥。读写路径解析后必须仍在仓库内（含符号链接），.git 和禁写路径一律拒绝。
 */

const RESULT_MAX = 40_000;
const READ_MAX_LINES = 800;
const SKIP_DIRS = new Set(['.git', 'node_modules', 'dist', 'build', '.wrangler', '.vite', 'coverage']);

export const CHECKS = {
  npm_test: { label: 'npm test（根目录：迁移 + 数据库断言）', sub: '.', cmd: 'npm', args: ['test'] },
  web_typecheck: { label: 'web 类型检查', sub: 'web', cmd: 'npx', args: ['--no-install', 'tsc', '--noEmit', '-p', '.'] },
  worker_typecheck: { label: 'worker 类型检查', sub: 'worker', cmd: 'npx', args: ['--no-install', 'tsc', '--noEmit', '-p', '.'] },
  worker_test: { label: 'worker 测试', sub: 'worker', cmd: 'npm', args: ['test'] },
};

/** 跑一项检查（先保证依赖已装）→ { passed, exitCode, output } */
export async function runCheck(workspace, name, { signal, rootTestTimeoutMs = 3600_000 } = {}) {
  signal?.throwIfAborted();
  const check = CHECKS[name];
  if (!check) throw new Error(`未知检查 ${name}`);
  if (!fs.existsSync(path.join(workspace.dir, check.sub, 'package.json'))) {
    return { passed: true, exitCode: 0, output: `${check.sub} 没有 package.json，跳过` };
  }
  const deps = await workspace.ensureDeps(check.sub, { signal });
  signal?.throwIfAborted();
  if (deps.timedOut) return { passed: false, exitCode: 'timeout', output: 'Dependency installation timed out' };
  if (!deps.ok) return { passed: false, exitCode: -1, output: `安装依赖失败：\n${deps.output}` };
  const res = await workspace.runner(check.cmd, check.args, {
    cwd: path.join(workspace.dir, check.sub),
    env: childEnv({ CI: '1', FORCE_COLOR: '0', NO_COLOR: '1' }),
    timeoutMs: name === 'npm_test' ? rootTestTimeoutMs : 900_000,
    signal,
  });
  return {
    passed: !res.timedOut && res.code === 0,
    exitCode: res.timedOut ? 'timeout' : res.code,
    output: tail(res.output.replace(/\x1b\[[0-9;]*m/g, ''), 12_000),
  };
}

const obj = (properties, required = []) => ({ type: 'object', properties, required, additionalProperties: false });

class ToolError extends Error {}

// One session per issue or revision. Only successful checks on an unchanged
// Git tree are reusable between tool calls and the final pre-push review.
export function checkSession(workspace, { signal, rootTestTimeoutMs, log }) {
  const passed = new Map();
  let blocked;
  const run = async name => {
    signal?.throwIfAborted();
    if (blocked) throw blocked;
    const tree = await workspace.checkTree?.(signal);
    if (tree && passed.get(name)?.tree === tree) {
      log.info(name + ' 复用本轮已通过的检查 ' + tree.slice(0, 10));
      return passed.get(name).result;
    }
    for (let attempt = 1; attempt <= 2; attempt++) {
      log.info(name + ' 开始检查，尝试 ' + attempt);
      const result = await runCheck(workspace, name, { signal, rootTestTimeoutMs });
      signal?.throwIfAborted();
      if (result.exitCode === 'timeout') {
        log.warn(name + ' 执行超时，' + (attempt === 1 ? '原样重试检查' : '停止验证'));
        continue;
      }
      if (result.passed && tree && tree === await workspace.checkTree(signal)) {
        passed.set(name, { tree, result });
      }
      return result;
    }
    blocked = new Error(name + ' 连续两次执行超时，未判定代码失败，暂停提交');
    blocked.code = 'CHECK_TIMEOUT';
    throw blocked;
  };
  return { run, assertReady() { signal?.throwIfAborted(); if (blocked) throw blocked; } };
}

export function createCoderTools({ workspace, onSubmit, logger, checks }) {
  const log = logger || createLogger('info', 'coder');
  const root = workspace.dir;
  const realRoot = fs.realpathSync(root);

  /** 解析并校验路径：必须在仓库内，不能进 .git，符号链接也不能指出去 */
  function resolvePath(p, { write = false } = {}) {
    const raw = String(p ?? '.').replace(/\\/g, '/');
    const abs = path.resolve(root, raw);
    const rel = path.relative(root, abs);
    if (rel.startsWith('..') || path.isAbsolute(rel)) throw new ToolError(`路径必须在仓库内：${raw}`);
    const relPosix = rel.split(path.sep).join('/');
    if (relPosix === '.git' || relPosix.startsWith('.git/')) throw new ToolError('不能访问 .git');
    // 最近的已存在祖先目录解析符号链接后也必须在仓库内
    let probe = abs;
    while (!fs.existsSync(probe)) probe = path.dirname(probe);
    const realProbe = fs.realpathSync(probe);
    if (realProbe !== realRoot && !realProbe.startsWith(realRoot + path.sep)) throw new ToolError(`路径经符号链接指向仓库外：${raw}`);
    if (write) {
      const why = forbiddenReason(relPosix);
      if (why) throw new ToolError(`不允许修改 ${relPosix}：${why}`);
    }
    return { abs, rel: relPosix || '.' };
  }

  function readText(abs) {
    const stat = fs.statSync(abs);
    if (!stat.isFile()) throw new ToolError('不是文件');
    if (stat.size > 2_000_000) throw new ToolError(`文件过大（${stat.size} 字节）`);
    const buf = fs.readFileSync(abs);
    if (buf.includes(0)) throw new ToolError('二进制文件，不能按文本读取');
    return buf.toString('utf8');
  }

  const tools = [
    {
      definition: {
        name: 'list_dir',
        description: '列出目录内容（跳过 .git、node_modules、构建产物）。目录名以 / 结尾。',
        input_schema: obj({
          path: { type: 'string', description: '相对仓库根目录的路径，默认 .' },
          depth: { type: 'integer', minimum: 1, maximum: 4, description: '递归层数，默认 1' },
        }),
      },
      run({ path: p = '.', depth = 1 }) {
        const { abs, rel } = resolvePath(p);
        const lines = [];
        const walk = (dir, prefix, level) => {
          const entries = fs.readdirSync(dir, { withFileTypes: true })
            .filter((e) => !SKIP_DIRS.has(e.name))
            .sort((a, b) => (b.isDirectory() - a.isDirectory()) || a.name.localeCompare(b.name));
          for (const e of entries) {
            if (lines.length >= 600) return;
            lines.push(`${prefix}${e.name}${e.isDirectory() ? '/' : ''}`);
            if (e.isDirectory() && level < depth) walk(path.join(dir, e.name), `${prefix}  `, level + 1);
          }
        };
        walk(abs, '', 1);
        return `${rel}/\n${lines.join('\n')}${lines.length >= 600 ? '\n…（条目过多，已截断）' : ''}`;
      },
    },
    {
      definition: {
        name: 'read_file',
        description: `读取文本文件，带行号。一次最多 ${READ_MAX_LINES} 行，大文件用 start_line / end_line 分段读。`,
        input_schema: obj({
          path: { type: 'string' },
          start_line: { type: 'integer', minimum: 1 },
          end_line: { type: 'integer', minimum: 1 },
        }, ['path']),
      },
      run({ path: p, start_line: start = 1, end_line: end }) {
        const { abs } = resolvePath(p);
        const lines = readText(abs).split('\n');
        const last = Math.min(lines.length, end || start + READ_MAX_LINES - 1, start + READ_MAX_LINES - 1);
        const body = lines.slice(start - 1, last).map((l, i) => `${String(start + i).padStart(5)}  ${l}`).join('\n');
        const more = last < lines.length ? `\n…（共 ${lines.length} 行，后面还有，从 start_line=${last + 1} 继续读）` : '';
        return `${body}${more}`;
      },
    },
    {
      definition: {
        name: 'search_code',
        description: '在仓库里搜索代码（git grep，忽略 .gitignore 里的文件）。返回 文件:行号:内容。',
        input_schema: obj({
          pattern: { type: 'string', description: '搜索内容' },
          regex: { type: 'boolean', description: 'true 时按扩展正则匹配，默认按固定字符串' },
          path: { type: 'string', description: '限定的子目录或文件，默认整个仓库' },
          ignore_case: { type: 'boolean' },
        }, ['pattern']),
      },
      async run({ pattern, regex = false, path: p = '.', ignore_case: ic = false }) {
        const { rel } = resolvePath(p);
        const args = ['grep', '-n', '-I', '--untracked', '--no-color', regex ? '-E' : '-F'];
        if (ic) args.push('-i');
        args.push('-e', pattern, '--', rel);
        const res = await workspace.runner('git', args, { cwd: root, env: childEnv(), timeoutMs: 60_000 });
        if (res.code === 1) return '没有匹配';
        if (res.code !== 0) throw new ToolError(`搜索失败：${tail(res.output, 500)}`);
        const lines = res.stdout.split('\n').filter(Boolean);
        const shown = lines.slice(0, 200).map((l) => (l.length > 300 ? `${l.slice(0, 300)}…` : l));
        return `${shown.join('\n')}${lines.length > 200 ? `\n…（共 ${lines.length} 处，只显示前 200 处，请缩小范围）` : ''}`;
      },
    },
    {
      definition: {
        name: 'write_file',
        description: '新建或整体覆盖一个文件。修改已有文件优先用 edit_file。',
        input_schema: obj({ path: { type: 'string' }, content: { type: 'string', minLength: 0 } }, ['path', 'content']),
      },
      run({ path: p, content }) {
        const { abs, rel } = resolvePath(p, { write: true });
        fs.mkdirSync(path.dirname(abs), { recursive: true });
        fs.writeFileSync(abs, content);
        return `已写入 ${rel}（${content.split('\n').length} 行）`;
      },
    },
    {
      definition: {
        name: 'edit_file',
        description: '把文件里的 old_text 精确替换为 new_text。old_text 必须与文件内容逐字一致（含缩进），且默认只能出现一次；多处都要改时设 replace_all。',
        input_schema: obj({
          path: { type: 'string' },
          old_text: { type: 'string' },
          new_text: { type: 'string', minLength: 0, description: '替换后的文本；删除时传空字符串' },
          replace_all: { type: 'boolean' },
        }, ['path', 'old_text', 'new_text']),
      },
      run({ path: p, old_text: oldText, new_text: newText, replace_all: all = false }) {
        const { abs, rel } = resolvePath(p, { write: true });
        const text = readText(abs);
        const count = text.split(oldText).length - 1;
        if (count === 0) throw new ToolError('old_text 在文件里找不到（注意缩进和空白要逐字一致，可以先 read_file 确认）');
        if (count > 1 && !all) throw new ToolError(`old_text 出现了 ${count} 次，请带上更多上下文让它唯一，或设 replace_all`);
        fs.writeFileSync(abs, all ? text.split(oldText).join(newText) : text.replace(oldText, () => newText));
        return `已修改 ${rel}（替换 ${all ? count : 1} 处）`;
      },
    },
    {
      definition: {
        name: 'delete_file',
        description: '删除一个文件。',
        input_schema: obj({ path: { type: 'string' } }, ['path']),
      },
      run({ path: p }) {
        const { abs, rel } = resolvePath(p, { write: true });
        if (!fs.existsSync(abs) || !fs.statSync(abs).isFile()) throw new ToolError(`${rel} 不是已存在的文件`);
        fs.rmSync(abs);
        return `已删除 ${rel}`;
      },
    },
    {
      definition: {
        name: 'run_check',
        description: [
          '运行仓库规定的检查（首次会自动安装依赖，可能要几分钟）：',
          ...Object.entries(CHECKS).map(([k, v]) => `- ${k}：${v.label}`),
          '提交前至少要让 npm_test 通过；改了 web/ 要跑 web_typecheck，改了 worker/ 要跑 worker_typecheck 和 worker_test。',
        ].join('\n'),
        input_schema: obj({ check: { type: 'string', enum: Object.keys(CHECKS) } }, ['check']),
      },
      async run({ check }, { signal } = {}) {
        const r = checks ? await checks.run(check) : await runCheck(workspace, check, { signal });
        return `${CHECKS[check].label}：${r.passed ? '通过' : `未通过（exit ${r.exitCode}）`}\n\n${r.output}`;
      },
    },
    {
      definition: {
        name: 'git_status',
        description: '查看当前所有改动（相对基线）：文件列表、统计和补丁。',
        input_schema: obj({}),
      },
      async run() {
        const s = await workspace.status();
        return `${s.status}\n\n${s.stat}\n\n${s.patch}`;
      },
    },
    {
      definition: {
        name: 'latest_migrations',
        description: '查看基线分支上最新的几个迁移文件，并给出新迁移应使用的编号。',
        input_schema: obj({}),
      },
      async run() {
        const list = await workspace.baseMigrations();
        return `最新迁移：\n${list.slice(-5).join('\n') || '（无）'}\n\n新迁移编号应为：${nextMigrationNumber(list)}`;
      },
    },
    {
      definition: {
        name: 'submit',
        description: '完成工作后调用一次，提交结果，然后直接结束（不要再调用其他工具）。改了代码时 outcome=changed；判断这个议题不需要或不应该改代码时 outcome=no_change 并说明原因。',
        input_schema: obj({
          outcome: { type: 'string', enum: ['changed', 'no_change'] },
          title: { type: 'string', description: 'PR 标题：中文，一句话说清修了什么，不带议题号' },
          summary: { type: 'string', description: '用户遇到的问题、根因、修改后的行为（PR「变更与验证」一节，Markdown）' },
          verification: { type: 'string', description: '实际做过的验证及结果，例如 npm test 的通过数、类型检查' },
          guide: { type: 'string', description: '是否同步改了 web/src/guide.tsx 和 docs/manual/；没改时说明为什么不需要' },
          migration: { type: 'string', description: '新增的迁移文件和发布顺序；没有写「无」' },
          reason: { type: 'string', description: 'outcome=no_change 时：为什么不改代码，以及建议怎么处理' },
          reply: { type: 'string', description: '只在跟进 PR 审核意见时填：逐条回应审核者（改了什么；不改的说明理由；回答提问）。会作为 PR 评论发出。不要出现人名。' },
        }, ['outcome']),
      },
      run(input) {
        if (input.outcome === 'changed' && (!input.title || !input.summary)) throw new ToolError('outcome=changed 时 title 和 summary 必填');
        if (input.outcome === 'no_change' && !input.reason) throw new ToolError('outcome=no_change 时 reason 必填');
        onSubmit?.(input);
        return '已记录。现在直接结束，不要再调用工具。';
      },
    },
  ];

  const byName = new Map(tools.map((t) => [t.definition.name, t]));

  return {
    names: tools.map((t) => t.definition.name),
    definitions: () => tools.map((t) => t.definition),
    async execute(name, input, ctx = {}) {
      const tool = byName.get(name);
      if (!tool) return { content: `没有这个工具：${name}`, isError: true };
      const invalid = validateInput(tool.definition.input_schema, input);
      if (invalid) return { content: `参数错误：${invalid}`, isError: true };
      try {
        let text = String(await tool.run(input, ctx));
        if (text.length > RESULT_MAX) text = `${text.slice(0, RESULT_MAX)}\n…（结果过长，已截断）`;
        return { content: text, isError: false };
      } catch (err) {
        if (err.code === 'CHECK_TIMEOUT') throw err;
        if (!(err instanceof ToolError)) log.warn(`工具 ${name} 异常：${err.message}`);
        return { content: err.message, isError: true };
      }
    },
  };
}
