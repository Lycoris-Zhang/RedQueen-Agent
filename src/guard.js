/**
 * 提交前的硬性检查（AGENTS.md 第 4、5、1 节）。不依赖模型自觉：命中任何一条都不推送。
 */

/** coding agent 不能写、PR 里也不能出现的路径 */
export const FORBIDDEN_PATHS = [
  { re: /^CHANGELOG\.md$/i, why: 'CHANGELOG.md 由维护者发版时维护，PR 里不要改' },
  { re: /(^|\/)\.env(\.|$)/i, why: '.env 不能提交' },
  { re: /^internal\//, why: 'internal/ 不能提交' },
  { re: /^\.github\/workflows\//, why: '不改 CI 配置' },
  { re: /(^|\/)node_modules\//, why: 'node_modules 不能提交' },
  { re: /(^|\/)\.git\//, why: '不能改 .git' },
];

export function forbiddenReason(relPath) {
  const p = String(relPath).replace(/\\/g, '/').replace(/^\.\//, '');
  return FORBIDDEN_PATHS.find((f) => f.re.test(p))?.why || null;
}

const SECRET_PATTERNS = [
  { re: /\b(?:ou|oc|on|cli|om)_[0-9a-z]{10,}\b/i, why: '出现了飞书编号（ou_ / oc_ / cli_ …）' },
  { re: /\b(?:ghp|gho|ghu|ghs|ghr)_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{20,}/, why: '出现了 GitHub token' },
  { re: /sk-ant-[A-Za-z0-9_-]{10,}/, why: '出现了 Anthropic key' },
  { re: /postgres(?:ql)?:\/\/[^\s'"`]+@/i, why: '出现了数据库连接串' },
  { re: /\b[a-z0-9]{20}\.supabase\.co\b/i, why: '出现了 Supabase 项目地址' },
  { re: /-----BEGIN [A-Z ]*PRIVATE KEY-----/, why: '出现了私钥' },
];

const MIGRATION_DIR = 'supabase/migrations/';
const MIGRATION_NAME = /^(\d{4})_[a-z0-9_]+\.sql$/;

export function nextMigrationNumber(baseMigrations = []) {
  let max = 0;
  for (const name of baseMigrations) {
    const m = /^(\d{4})_/.exec(name);
    if (m) max = Math.max(max, Number(m[1]));
  }
  return String(max + 1).padStart(4, '0');
}

/** diff 里新增的行，按文件分组 → [{file, line}] */
function addedLines(diff) {
  const out = [];
  let file = '';
  for (const line of String(diff).split('\n')) {
    if (line.startsWith('+++ ')) {
      file = line.slice(4).replace(/^b\//, '');
      continue;
    }
    if (line.startsWith('+') && !line.startsWith('+++')) out.push({ file, line: line.slice(1) });
  }
  return out;
}

/**
 * @param {object} p
 * @param {{status:string, path:string}[]} p.files 暂存区改动
 * @param {string} p.diff 暂存区补丁
 * @param {string[]} p.baseMigrations 基线上的迁移文件名
 * @param {string[]} [p.secrets] 本机持有的密钥原文，出现在补丁里即拦截
 * @returns {string[]} 问题列表；空数组表示通过
 */
export function checkChanges({ files = [], diff = '', baseMigrations = [], secrets = [] }) {
  const problems = [];
  if (files.length === 0) return ['没有任何改动'];
  if (files.length > 40) problems.push(`改动了 ${files.length} 个文件，超出「小而专一」的范围（上限 40）`);
  if (diff.length > 400_000) problems.push('补丁超过 400KB，范围过大');

  for (const f of files) {
    const why = forbiddenReason(f.path);
    if (why) problems.push(`${f.path}：${why}`);
  }

  // 版本号：PR 里不要改
  for (const { file, line } of addedLines(diff)) {
    if (/(^|\/)package\.json$/.test(file) && /^\s*"version"\s*:/.test(line)) {
      problems.push(`${file}：不要改版本号`);
      break;
    }
  }

  // 迁移：只追加、一个 PR 一个、编号 = 基线最大编号 + 1
  const migrations = files.filter((f) => f.path.startsWith(MIGRATION_DIR));
  for (const f of migrations) {
    if (f.status !== 'A') problems.push(`${f.path}：已合并的迁移不能修改或删除，请新建迁移（create or replace）`);
  }
  const added = migrations.filter((f) => f.status === 'A');
  if (added.length > 1) problems.push(`新增了 ${added.length} 个迁移文件，一个 PR 只能有一个`);
  if (added.length === 1) {
    const name = added[0].path.slice(MIGRATION_DIR.length);
    const expected = nextMigrationNumber(baseMigrations);
    const m = MIGRATION_NAME.exec(name);
    if (!m) problems.push(`迁移文件名 ${name} 不符合 NNNN_英文短名.sql`);
    else if (m[1] !== expected) problems.push(`迁移编号应为 ${expected}（基线当前最大编号加一），现在是 ${m[1]}`);
  }

  // 敏感信息：只看新增的行
  const seen = new Set();
  for (const { file, line } of addedLines(diff)) {
    for (const p of SECRET_PATTERNS) {
      if (!seen.has(p.why) && p.re.test(line)) {
        seen.add(p.why);
        problems.push(`${file}：${p.why}`);
      }
    }
    for (const secret of secrets) {
      if (secret && secret.length >= 8 && line.includes(secret) && !seen.has('secret')) {
        seen.add('secret');
        problems.push(`${file}：补丁里出现了本机的密钥原文`);
      }
    }
  }
  return problems;
}
