import { execFile } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { promisify } from 'node:util';
import { createCoderTools } from './coder.js';
import { childEnv } from './proc.js';
import { forbiddenReason } from './guard.js';

const git = promisify(execFile);
const reject = content => ({ isError: true, content });

// Codex never inherits Claude Code's shell or permissions. Only files tracked
// in the selected repository can be opened. Ignored runtime files stay private.
export function repoTools({ repo, approve, signal, logger }) {
  const coder = createCoderTools({ workspace: { dir: repo.dir }, logger });
  const allowed = new Set(['read_file', ...(approve ? ['edit_file'] : [])]);
  const tools = coder.definitions().filter(t => allowed.has(t.name));
  tools.push({
    name: 'list_files', description: '列出仓库内已跟踪文件，按路径片段筛选。',
    input_schema: { type: 'object', properties: { filter: { type: 'string' } }, additionalProperties: false },
  });
  let index;
  async function files() {
    const { stdout } = await git('git', ['ls-files', '-z'], {
      cwd: repo.dir, env: childEnv(), windowsHide: true, timeout: 15000, signal, maxBuffer: 16000000,
    });
    return new Set(stdout.split('\0').filter(p => p && !forbiddenReason(p) &&
      !/(^|\/)(?:\.git|\.env[^/]*|\.npmrc|\.ssh|\.claude|\.codex|credentials|secrets?|logs|data)(\/|$)|\.(pem|key|pfx|p12)$/i.test(p)));
  }
  return {
    tools,
    async executeTool(name, input) {
      signal.throwIfAborted();
      if (name !== 'list_files' && !allowed.has(name)) return reject('未开放此操作');
      index ??= await files();
      if (name === 'list_files') {
        const subset = [...index].filter(f => f.includes(String(input.filter || '')));
        return { content: subset.slice(0, 350).join('\n') + '\n匹配 ' + subset.length + ' 项，最多显示 350 项' };
      }
      if (!index.has(input.path)) return reject('仅允许访问当前仓库已跟踪的源码');
      const abs = path.join(repo.dir, input.path);
      if (fs.lstatSync(abs).isSymbolicLink()) return reject('不访问符号链接');
      if (name === 'edit_file') {
        if (JSON.stringify(input).length > 1800) return reject('改动过长，无法完整展示审批内容，请拆为小段。');
        const verdict = await approve(name, input);
        signal.throwIfAborted();
        if (!verdict.allow) return reject(verdict.reason || '主人没有批准这项修改');
      }
      return coder.execute(name, input);
    },
  };
}
