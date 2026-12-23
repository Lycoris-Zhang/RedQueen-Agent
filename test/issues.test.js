import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { checkChanges, nextMigrationNumber, forbiddenReason } from '../src/guard.js';
import { createCoderTools } from '../src/coder.js';
import {
  IssueAgent, claimText, extractIssueNumbers, prBody, responsibleOf, scrubIssueBody, testDigest,
} from '../src/issues.js';
import { parseCommand } from '../src/commands.js';
import { childEnv } from '../src/proc.js';
import { silent, testConfig } from './helpers.js';

const REPO = 'lab/portal';
const OWNER = 'ou_owner';
const OWNER_NAME = '测试员甲'; // 虚构
const tmpDir = () => fs.mkdtempSync(path.join(os.tmpdir(), 'rq-test-'));

test('议题号提取：链接和 #N，忽略其他仓库和锚点', () => {
  const text = '新反馈 #165（第 40 号）… https://github.com/lab/portal/issues/165 另见 #7、https://github.com/other/x/issues/9 和 a#12';
  assert.deepEqual(extractIssueNumbers(text, REPO), [7, 165]);
  assert.deepEqual(extractIssueNumbers('没有议题', REPO), []);
});

test('议题正文：解析负责人；给模型的正文去掉姓名行', () => {
  const body = `**提交人**：某甲\n**时间**：2026-11-27 20:13\n**页面**：预算编制\n**负责**：${OWNER_NAME}（按页面所属岗位自动分派）\n\n---\n\n保存失败`;
  assert.equal(responsibleOf(body), OWNER_NAME);
  assert.equal(responsibleOf('没有负责行'), '');
  const scrubbed = scrubIssueBody(body);
  assert.ok(!scrubbed.includes('某甲') && !scrubbed.includes(OWNER_NAME));
  assert.ok(scrubbed.includes('保存失败') && scrubbed.includes('预算编制'));
});

test('认领评论和 PR 正文只出现 GitHub 用户名', () => {
  const claim = claimText('octo', Date.UTC(2026, 10, 28, 8, 0));
  assert.match(claim, /^认领：octo 的 coding agent（RedQueen）处理，预计 11-28 16:00（北京时间）前提 PR。$/);
  const body = prBody({
    number: 5,
    submission: { summary: '修了保存', verification: 'npm test 通过', guide: '不涉及', migration: '无' },
    verdict: { files: [{ path: 'web/src/a.tsx' }], results: [{ label: 'npm test', passed: true, digest: '# pass 10' }] },
    login: 'octo',
    model: 'Claude claude-sonnet-5-5（high）',
  });
  assert.match(body, /Closes #5/);
  assert.match(body, /npm test: passed \(# pass 10\)/);
  assert.match(body, /No user workflow changes/);
  assert.equal(testDigest('x\n# tests 12\n# pass 12\n# fail 0\n'), '# tests 12；# pass 12；# fail 0');
});

test('提交前检查：禁改文件、版本号、迁移编号、敏感信息', () => {
  const base = ['0041_a.sql', '0042_b.sql'];
  assert.equal(nextMigrationNumber(base), '0043');
  assert.deepEqual(checkChanges({ files: [] }), ['没有任何改动']);

  const ok = checkChanges({
    files: [{ status: 'A', path: 'supabase/migrations/0043_fix_budget.sql' }, { status: 'M', path: 'web/src/x.tsx' }],
    diff: '+++ b/web/src/x.tsx\n+const a = 1;\n',
    baseMigrations: base,
  });
  assert.deepEqual(ok, []);

  const bad = checkChanges({
    files: [
      { status: 'M', path: 'CHANGELOG.md' },
      { status: 'M', path: 'supabase/migrations/0042_b.sql' },
      { status: 'A', path: 'supabase/migrations/0050_x.sql' },
      { status: 'M', path: 'package.json' },
    ],
    diff: [
      '+++ b/package.json', '+  "version": "1.2.3",',
      '+++ b/test/x.mjs', '+const id = "ou_0123456789abcdef";', '+const t = "my-local-secret-value";',
    ].join('\n'),
    baseMigrations: base,
    secrets: ['my-local-secret-value'],
  });
  const all = bad.join('\n');
  for (const want of ['CHANGELOG.md', '已合并的迁移不能修改', '迁移编号应为 0043', '不要改版本号', '飞书编号', '密钥原文']) {
    assert.ok(all.includes(want), `应包含：${want}\n${all}`);
  }
  assert.ok(forbiddenReason('.env.local'));
  assert.ok(forbiddenReason('internal/list.csv'));
  assert.equal(forbiddenReason('web/src/env.ts'), null);
});

test('子进程环境里没有任何凭据', () => {
  const env = childEnv({}, { PATH: '/bin', HTTPS_PROXY: 'http://p', GITHUB_TOKEN: 'x', ANTHROPIC_AUTH_TOKEN: 'y', FEISHU_APP_SECRET: 'z', NPM_TOKEN: 'w', OWNER_OPEN_ID: 'ou_x' });
  assert.deepEqual(Object.keys(env).sort(), ['HTTPS_PROXY', 'PATH']);
});

test('coding agent 工具：限定在仓库内，禁写路径拒绝，精确替换', async () => {
  const dir = tmpDir();
  fs.writeFileSync(path.join(dir, 'a.txt'), 'one\ntwo\ntwo\n');
  fs.mkdirSync(path.join(dir, '.git'));
  const outside = tmpDir();
  // Windows 上建符号链接需要管理员权限，用目录联接（junction）代替
  fs.symlinkSync(outside, path.join(dir, 'escape'), process.platform === 'win32' ? 'junction' : 'dir');
  const tools = createCoderTools({ workspace: { dir, runner: async () => ({ code: 0, stdout: '', output: '' }) }, logger: silent });

  const read = await tools.execute('read_file', { path: 'a.txt' });
  assert.match(read.content, /1 {2}one/);

  for (const p of ['../x', '/etc/passwd', '.git/config', 'escape/x.txt']) {
    const r = await tools.execute('read_file', { path: p });
    assert.equal(r.isError, true, p);
  }
  assert.equal((await tools.execute('write_file', { path: 'escape/x.txt', content: 'x' })).isError, true);
  assert.ok(!fs.existsSync(path.join(outside, 'x.txt')));
  assert.equal((await tools.execute('write_file', { path: 'CHANGELOG.md', content: 'x' })).isError, true);

  const ambiguous = await tools.execute('edit_file', { path: 'a.txt', old_text: 'two', new_text: '2' });
  assert.match(ambiguous.content, /出现了 2 次/);
  const removed = await tools.execute('edit_file', { path: 'a.txt', old_text: 'one\n', new_text: '' });
  assert.equal(removed.isError, false, removed.content);
  assert.equal(fs.readFileSync(path.join(dir, 'a.txt'), 'utf8'), 'two\ntwo\n');

  const created = await tools.execute('write_file', { path: 'sub/new.txt', content: '' });
  assert.equal(created.isError, false, created.content);
  assert.equal((await tools.execute('submit', { outcome: 'changed' })).isError, true);
});

test('/修复 命令带参数，其他命令仍然拒绝多余参数', () => {
  assert.deepEqual(parseCommand('/修复 #165 强制').args, ['#165', '强制']);
  assert.ok(parseCommand('/帮助 x').error);
});

// ── 流水线（全部用假的 GitHub / 工作区 / 模型 / 飞书） ──

function fakes({
  claimedBy = null, responsible = OWNER_NAME, push = false, coder, analysis = '{"issues": [158]}', triage = '{"fixable": true, "reason": "页面报错"}', env = {},
  pull = { state: 'open', merged: false, mergeableState: 'clean' }, feedback = [], feedbackVerdict = '{"action": true, "reason": "要求改字段名"}', applied = true,
} = {}) {
  const dir = tmpDir();
  fs.writeFileSync(path.join(dir, 'package.json'), '{}');
  fs.mkdirSync(path.join(dir, 'web'));
  fs.writeFileSync(path.join(dir, 'web', 'package.json'), '{}');
  const calls = { comments: [], pulls: [], pushes: [], commits: [], forks: 0, runs: [], coderInputs: [], preparedPr: [] };
  const github = {
    me: async () => ({ login: 'octo', id: 42 }),
    getIssue: async (n) => ({
      number: n, title: '保存失败', state: 'open', isPullRequest: false, url: `https://github.com/${REPO}/issues/${n}`,
      body: `**提交人**：某甲\n${responsible === null ? '' : `**负责**：${responsible}（按页面所属岗位自动分派）\n`}\n---\n\n点保存报错`,
    }),
    // 和真实 GitHub 一样：她自己发过的评论之后也读得到
    listComments: async (n) => [
      ...(claimedBy ? [{ author: claimedBy, body: '认领：别人的 agent', createdAt: 'x' }] : []),
      ...calls.comments.filter((c) => c.n === n).map((c) => ({ author: 'octo', body: c.body, createdAt: 'y' })),
    ],
    getRepo: async () => ({ owner: { login: 'lab' }, permissions: { push } }),
    ensureFork: async () => {
      calls.forks += 1;
      return 'octo/portal';
    },
    findOpenPull: async () => null,
    getPull: async (n) => ({ number: n, url: `https://github.com/${REPO}/pull/${n}`, title: '修复预算编制保存失败', ...pull }),
    pullFeedback: async (n, { since }) => feedback.filter((f) => !since || f.at > since),
    createComment: async (n, body) => {
      calls.comments.push({ n, body });
      return { url: 'c' };
    },
    createPull: async (p) => {
      calls.pulls.push(p);
      return { number: 200, url: `https://github.com/${REPO}/pull/200` };
    },
  };
  const workspace = {
    dir,
    runner: async (cmd, args) => {
      calls.runs.push([cmd, ...args].join(' '));
      return { code: 0, stdout: '', output: '# pass 3\n# fail 0', timedOut: false };
    },
    prepare: async () => ({ dir, branch: 'b' }),
    preparePr: async (n, opts) => {
      calls.preparedPr.push({ n, ...opts });
      return { applied, previousPatch: '+++ b/web/src/budget.tsx\n+旧补丁\n' };
    },
    stageAll: async () => {},
    stagedFiles: async () => [{ status: 'M', path: 'web/src/budget.tsx' }],
    stagedDiff: async () => '+++ b/web/src/budget.tsx\n+ok\n',
    baseMigrations: async () => ['0001_init.sql'],
    ensureDeps: async () => ({ ok: true }),
    commit: async (c) => calls.commits.push(c),
    push: async (p) => calls.pushes.push(p),
    status: async () => ({ status: 'M web/src/budget.tsx', stat: '', patch: '' }),
  };
  const provider = {
    label: 'Claude fake',
    assignInputs: [],
    async runTurn({ system, tools, executeTool, input }) {
      if (tools.length === 0 && system.includes('PR 收到的新意见')) return { text: feedbackVerdict };
      if (tools.length === 0 && input.includes('【我】')) {
        provider.assignInputs.push(input);
        return { text: analysis };
      }
      if (tools.length === 0) return { text: triage };
      calls.coderInputs.push(input);
      await (coder || (async (exec) => exec('submit', {
        outcome: 'changed', title: '修复预算编制保存失败', summary: '根因是校验写反了', verification: 'npm test 通过', guide: '不涉及', migration: '无',
      })))(executeTool);
      return { text: '', usage: {}, toolCalls: [], rounds: 3 };
    },
  };
  const feishu = {
    replies: [],
    dms: [],
    replyText: async (id, text) => feishu.replies.push({ id, text }),
    sendMessage: async (type, id, { content }) => feishu.dms.push({ id, text: content.text }),
  };
  const config = testConfig({ GITHUB_REPO: REPO, GITHUB_TOKEN: 'ghp_fake', OWNER_OPEN_ID: OWNER, ...env });
  config.issues.jobsFile = '';
  const agent = new IssueAgent({ config, github, provider, feishu, workspace, logger: silent });
  return { agent, calls, feishu };
}

let noticeSeq = 0;
function groupNotice(n, { mentionOwner = true } = {}) {
  noticeSeq += 1;
  return {
    sender: { sender_id: { app_id: 'cli_platform_bot' }, sender_type: 'app' },
    message: {
      message_id: `om_notice_${noticeSeq}`,
      create_time: String(Date.now()),
      chat_id: 'oc_group',
      chat_type: 'group',
      message_type: 'text',
      content: JSON.stringify({ text: `@_user_1 新反馈 #${n}：点保存报错 负责：xx，请在议题下回复「认领」 https://github.com/${REPO}/issues/${n}` }),
      mentions: mentionOwner ? [{ key: '@_user_1', id: { open_id: OWNER }, name: OWNER_NAME }] : [],
    },
  };
}

test('流水线：群里通报你负责的议题 → 认领 → 修改 → 复核 → fork 推送 → PR → 回贴', async () => {
  const { agent, calls, feishu } = fakes();
  const notice = groupNotice(165);
  await agent.inspectGroupMessage(notice);
  await agent.idle();

  assert.equal(calls.comments.length, 2);
  assert.match(calls.comments[0].body, /^认领：octo 的 coding agent（RedQueen）/);
  assert.match(calls.comments[1].body, /已提交 PR：.*pull\/200/);
  for (const c of calls.comments) assert.ok(!c.body.includes(OWNER_NAME), '评论里不能出现真实姓名');

  assert.equal(calls.forks, 1);
  assert.deepEqual(calls.pushes[0], { targetRepo: 'octo/portal', branch: 'redqueen/issue-165', signal: calls.pushes[0].signal });
  assert.equal(calls.pulls[0].head, 'octo:redqueen/issue-165');
  assert.equal(calls.pulls[0].base, 'nas-rewrite');
  assert.match(calls.pulls[0].body, /Closes #165/);
  assert.ok(!calls.pulls[0].body.includes(OWNER_NAME));
  assert.equal(calls.commits[0].name, 'octo');
  assert.equal(calls.commits[0].email, '42+octo@users.noreply.github.com');
  assert.ok(calls.runs.some((r) => r === 'npm test'), '复核要跑 npm test');
  assert.ok(calls.runs.some((r) => r.includes('tsc')), '改了 web/ 要跑类型检查');

  // 开工时在群里那条消息下替你回一句，提 PR 后再回一句；都不带真实姓名
  assert.equal(feishu.replies.length, 2);
  assert.equal(feishu.replies[0].id, notice.message.message_id);
  assert.match(feishu.replies[0].text, /^收到，#165「保存失败」由 RedQueen 接手，预计 .* 前提 PR/);
  assert.match(feishu.replies[1].text, /已提交 PR/);
  for (const r of feishu.replies) assert.ok(!r.text.includes(OWNER_NAME));
  assert.equal(feishu.dms.length, 0, '普通的议题通报不需要私聊你');
  assert.equal(agent.store.get(165).status, 'pr_opened');

  // 同一议题再通报一次不会重做
  assert.equal(agent.inspectGroupMessage(groupNotice(165)) instanceof Promise, true);
  await agent.idle();
  assert.equal(calls.pulls.length, 1);
});

test('流水线：负责人不是你、或没有 @ 你，都不接单', async () => {
  const other = fakes({ responsible: '别人' });
  await other.agent.inspectGroupMessage(groupNotice(166));
  await other.agent.idle();
  assert.equal(other.calls.comments.length, 0);

  const noMention = fakes();
  assert.equal(noMention.agent.inspectGroupMessage(groupNotice(166, { mentionOwner: false })), null);
});

test('流水线：已被别人认领 → 静默跳过（不找你）；有写权限时直接推上游', async () => {
  const taken = fakes({ claimedBy: 'someone' });
  await taken.agent.inspectGroupMessage(groupNotice(167));
  await taken.agent.idle();
  assert.equal(taken.calls.comments.length, 0);
  assert.equal(taken.feishu.replies.length, 0, '跳过时不在群里回复');
  assert.equal(taken.feishu.dms.length, 0, '跳过不找你');
  assert.equal(taken.agent.store.get(167).status, 'skipped');

  const direct = fakes({ push: true });
  direct.agent.enqueue(168, { source: 'command', messageId: 'om_cmd' });
  await direct.agent.idle();
  assert.equal(direct.calls.forks, 0);
  assert.equal(direct.calls.pushes[0].targetRepo, REPO);
  assert.equal(direct.calls.pulls[0].head, 'lab:redqueen/issue-168');
});

test('流水线：检查不过就带着失败信息返工；判断无需改代码时说明原因', async () => {
  let rounds = 0;
  const feedbacks = [];
  const repair = fakes({
    coder: async (exec) => {
      rounds += 1;
      await exec('submit', { outcome: 'changed', title: 't', summary: 's' });
    },
  });
  // 第一次复核 npm test 失败，第二次通过
  let npmRuns = 0;
  const runner = repair.agent.workspace.runner;
  repair.agent.workspace.runner = async (cmd, args, opts) => {
    if (cmd === 'npm' && args[0] === 'test') {
      npmRuns += 1;
      if (npmRuns === 1) return { code: 1, stdout: '', output: 'not ok 1 - 预算断言失败', timedOut: false };
    }
    return runner(cmd, args, opts);
  };
  const origRunTurn = repair.agent.provider.runTurn.bind(repair.agent.provider);
  repair.agent.provider.runTurn = async (turn) => {
    if (turn.tools.length) feedbacks.push(turn.input);
    return origRunTurn(turn);
  };
  repair.agent.enqueue(170, { source: 'command', messageId: 'om_cmd' });
  await repair.agent.idle();
  assert.equal(rounds, 2);
  assert.match(feedbacks[1], /预算断言失败/);
  assert.equal(repair.agent.store.get(170).status, 'pr_opened');

  const nochange = fakes({ coder: async (exec) => exec('submit', { outcome: 'no_change', reason: '这是经费卡分配，需要负责人在系统里操作' }) });
  nochange.agent.enqueue(171, { source: 'command', messageId: 'om_cmd' });
  await nochange.agent.idle();
  assert.equal(nochange.agent.store.get(171).status, 'no_change');
  assert.match(nochange.calls.comments.at(-1).body, /不需要改代码/);
  assert.equal(nochange.calls.pulls.length, 0);
});

test('演练模式：完整走修改和复核，但 GitHub 上不留任何东西', async () => {
  const { agent, calls, feishu } = fakes();
  agent.enqueue(172, { source: 'command', messageId: 'om_cmd' }, { dryRun: true });
  await agent.idle();
  assert.equal(agent.store.get(172).status, 'dry_run');
  assert.equal(calls.comments.length + calls.forks + calls.pushes.length + calls.pulls.length + calls.commits.length, 0);
  assert.ok(calls.runs.includes('npm test'));
  assert.match(feishu.replies[0].text, /演练通过/);
});

test('流水线：议题正文没有负责行时，按群里的分工消息判断（模型看不到真实姓名）', async () => {
  const { agent, calls } = fakes({ responsible: null });
  const notice = groupNotice(158);
  notice.message.content = JSON.stringify({ text: `@_user_1 @_user_2 【正则·议题分工】#158 某乙、${OWNER_NAME}：接口额度被拦下 #163 某乙：入账口径` });
  notice.message.mentions.push({ key: '@_user_2', id: { open_id: 'ou_other' }, name: '某乙' });
  await agent.inspectGroupMessage(notice);
  await agent.idle();
  assert.equal(agent.provider.assignInputs.length, 1, '同一条消息只解析一次');
  assert.ok(!agent.provider.assignInputs[0].includes(OWNER_NAME), '发给模型的消息里不能有真实姓名');
  assert.match(agent.provider.assignInputs[0], /#158 某乙、【我】/);
  assert.equal(agent.store.get(158).status, 'pr_opened');
  assert.equal(agent.store.get(163), undefined, '分给别人的不接');
  assert.equal(calls.pulls.length, 1);
});

function mentionMessage(text) {
  return {
    sender: { sender_id: { open_id: 'ou_someone' }, sender_type: 'user' },
    message: {
      message_id: 'om_ask',
      chat_id: 'oc_group',
      chat_type: 'group',
      message_type: 'text',
      content: JSON.stringify({ text }),
      mentions: [{ key: '@_user_1', id: { open_id: OWNER }, name: OWNER_NAME }],
    },
  };
}

test('群里 @ 你要你本人办的事 → 私聊提醒（不在群里回复，模型和私聊里都没有真实姓名）', async () => {
  const todo = `在中台「支出申请」页审批 3 笔报销，${OWNER_NAME}周五前`;
  const { agent, calls, feishu } = fakes({ analysis: JSON.stringify({ issues: [], todos: [todo] }) });
  const msg = mentionMessage(`@_user_1 ${OWNER_NAME}，麻烦周五前把这周的报销批一下`);
  await agent.inspectGroupMessage(msg);
  await agent.idle();
  assert.equal(agent.provider.assignInputs.length, 1);
  assert.ok(!agent.provider.assignInputs[0].includes(OWNER_NAME));
  assert.equal(feishu.dms.length, 1);
  assert.match(feishu.dms[0].text, /^【需要你处理】群里有条消息 @ 了你/);
  assert.match(feishu.dms[0].text, /审批 3 笔报销/);
  assert.ok(!feishu.dms[0].text.includes(OWNER_NAME), '模型补回来的名字和原文里的名字都要替换掉');
  assert.equal(feishu.replies.length, 0);
  assert.equal(calls.comments.length, 0);

  const off = fakes({ analysis: JSON.stringify({ issues: [], todos: [todo] }), env: { NOTIFY_TODOS: 'false' } });
  assert.equal(off.agent.inspectGroupMessage(msg), null, '关掉提醒后，不带议题号的消息不再调模型');
});

test('分拣判断不是改代码 → 不认领：在议题下说明，群里回一句，私聊你要做什么', async () => {
  const { agent, calls, feishu } = fakes({ triage: '{"fixable": false, "reason": "是经费卡分配", "todo": "在「经费卡」页把卡分给课题"}' });
  await agent.inspectGroupMessage(groupNotice(173));
  await agent.idle();
  assert.equal(agent.store.get(173).status, 'not_code');
  assert.equal(calls.comments.length, 1);
  assert.ok(!/^认领/.test(calls.comments[0].body), '不认领');
  assert.match(calls.comments[0].body, /不是改代码能解决的/);
  assert.match(calls.comments[0].body, /需要的操作：在「经费卡」页把卡分给课题/);
  assert.equal(feishu.replies.length, 1);
  assert.match(feishu.replies[0].text, /#173「保存失败」不是改代码能解决的，已在议题下说明/);
  assert.equal(feishu.dms.length, 1, '私聊你一次');
  const dm = feishu.dms[0].text;
  assert.match(dm, /^【需要你看一下】#173「保存失败」不是改代码能解决的/);
  assert.match(dm, /原因：是经费卡分配/);
  assert.match(dm, /需要你做：在「经费卡」页把卡分给课题/);
  assert.match(dm, /issues\/173/);
  assert.match(dm, /\/修复 173 强制/);
  assert.ok(!dm.includes(OWNER_NAME));
});

test('coding agent 判断不需要改代码 → 群里派来的私聊你；/修复 触发的回在命令下、不重复私聊', async () => {
  const coder = async (exec) => exec('submit', { outcome: 'no_change', reason: '这是权限配置，需要在「岗位」页给人开权限' });
  const group = fakes({ coder });
  await group.agent.inspectGroupMessage(groupNotice(175));
  await group.agent.idle();
  assert.equal(group.agent.store.get(175).status, 'no_change');
  assert.equal(group.feishu.dms.length, 1);
  assert.match(group.feishu.dms[0].text, /^【需要你看一下】#175「保存失败」我看过代码，认为不需要改代码，没有提 PR/);
  assert.match(group.feishu.dms[0].text, /原因：这是权限配置/);
  assert.ok(!/需要你做/.test(group.feishu.dms[0].text), '没有 todo 就不写这一行');
  assert.match(group.feishu.replies.at(-1).text, /#175「保存失败」检查后不需要改代码/);

  const command = fakes({ coder });
  command.agent.enqueue(175, { source: 'command', messageId: 'om_cmd' });
  await command.agent.idle();
  assert.equal(command.feishu.dms.length, 0, '已经回在命令下了');
  assert.match(command.feishu.replies.at(-1).text, /^【需要你看一下】#175/);
});

test('GROUP_ACK=false 时开工不在群里回复；模型编出原文没有的议题号不采信', async () => {
  const { agent, calls, feishu } = fakes({ env: { GROUP_ACK: 'false' }, analysis: '{"issues": [174, 999], "todos": []}' });
  await agent.inspectGroupMessage(groupNotice(174));
  await agent.idle();
  assert.equal(feishu.replies.length, 1);
  assert.match(feishu.replies[0].text, /已提交 PR/);
  assert.equal(agent.store.get(999), undefined);
  assert.equal(calls.pulls.length, 1);
});

// ── 完全托管：失败自动重试、重启续做、PR 跟进、停机补看 ──

const failingCoder = async () => {
  throw new Error('模型接口 529 过载');
};

test('自动触发的任务失败 → 静默等待重试；重试几次都不行才私聊你一次', async () => {
  const { agent, feishu } = fakes({ coder: failingCoder });
  await agent.inspectGroupMessage(groupNotice(180));
  await agent.idle();
  let job = agent.store.get(180);
  assert.equal(job.status, 'retry_wait');
  assert.equal(job.attempts, 1);
  assert.equal(feishu.dms.length, 0, '第一次失败不找你');
  assert.equal(feishu.replies.length, 1, '只有开工时的「收到」');

  // 模拟两次到点重试（真实环境里是 15 分钟后自动触发）
  agent.enqueue(180, job.trigger, { attempts: job.attempts, retry: true });
  await agent.idle();
  job = agent.store.get(180);
  assert.equal(job.status, 'retry_wait');
  assert.equal(job.attempts, 2);
  assert.equal(feishu.replies.length, 1, '重试时不再在群里重复说「收到」');
  agent.enqueue(180, job.trigger, { attempts: job.attempts, retry: true });
  await agent.idle();
  job = agent.store.get(180);
  assert.equal(job.status, 'failed');
  assert.equal(feishu.dms.length, 1);
  assert.match(feishu.dms[0].text, /^【需要你处理】#180 自动修复失败（已自动重试 2 次）/);
  agent.shutdown();
});

test('重启打断的任务：start() 自动续做', async () => {
  const { agent, calls } = fakes();
  agent.store.jobs[181] = { number: 181, status: 'retry_wait', trigger: { source: 'group', messageId: 'om_old' }, attempts: 0, note: '进程重启，任务中断，自动续做' };
  await agent.start();
  await agent.idle();
  assert.equal(agent.store.get(181).status, 'pr_opened');
  assert.equal(calls.pulls.length, 1);
  agent.shutdown();
});

function openedJob(agent, n = 190, extra = {}) {
  agent.store.jobs[n] = {
    number: n, status: 'pr_opened', trigger: { source: 'group', messageId: 'om_notice' },
    prNumber: 200, prUrl: `https://github.com/${REPO}/pull/200`, pushRepo: 'octo/portal', branch: `redqueen/issue-${n}`,
    title: '保存失败', feedbackSince: '2026-11-29T00:00:00Z', revisions: 0, revisionFailures: 0, ...extra,
  };
  return agent.store.jobs[n];
}

const review = { kind: '审核（CHANGES_REQUESTED）', author: 'reviewer', at: '2026-11-29T01:00:00Z', body: '字段名请改成 amount', state: 'CHANGES_REQUESTED' };

test('PR 跟进：审核要求修改 → 在同一分支上返工、推送、PR 下回复；不找你也不在群里出声', async () => {
  const { agent, calls, feishu } = fakes({
    feedback: [review],
    coder: async (exec) => exec('submit', { outcome: 'changed', title: '修复预算编制保存失败', summary: '字段名改为 amount', reply: '已按意见把字段名改成 amount' }),
  });
  openedJob(agent);
  await agent.pollPulls();
  await agent.idle();

  assert.deepEqual(calls.preparedPr[0], { n: 190, sourceRepo: 'octo/portal', branch: 'redqueen/issue-190', signal: calls.preparedPr[0].signal });
  assert.match(calls.coderInputs[0], /## 跟进 PR #200/);
  assert.match(calls.coderInputs[0], /包含你上一版的全部改动/);
  assert.match(calls.coderInputs[0], /reviewer.*字段名请改成 amount/);
  assert.equal(calls.pushes[0].targetRepo, 'octo/portal');
  assert.equal(calls.pushes[0].branch, 'redqueen/issue-190');
  const prComment = calls.comments.at(-1);
  assert.equal(prComment.n, 200);
  assert.match(prComment.body, /revision 1/);
  assert.match(prComment.body, /已按意见把字段名改成 amount/);
  const job = agent.store.get(190);
  assert.equal(job.status, 'pr_opened');
  assert.equal(job.revisions, 1);
  assert.equal(job.feedbackSince, review.at);
  assert.equal(job.revisionQueued, false);
  assert.equal(feishu.dms.length + feishu.replies.length, 0);

  // 同样的意见不会再处理第二次
  await agent.pollPulls();
  await agent.idle();
  assert.equal(calls.pushes.length, 1);
});

test('PR 跟进：意见只是认可 → 不动代码；冲突 → 在最新代码上按旧补丁重做', async () => {
  const lgtm = fakes({ feedback: [{ ...review, body: 'LGTM', state: 'COMMENTED' }], feedbackVerdict: '{"action": false, "reason": "只是认可"}' });
  openedJob(lgtm.agent);
  await lgtm.agent.pollPulls();
  await lgtm.agent.idle();
  assert.equal(lgtm.calls.coderInputs.length, 0);
  assert.equal(lgtm.calls.pushes.length, 0);
  assert.equal(lgtm.agent.store.get(190).feedbackSince, review.at, '看过的意见游标要推进');

  const conflict = fakes({ pull: { state: 'open', merged: false, mergeableState: 'dirty' }, applied: false });
  openedJob(conflict.agent);
  await conflict.agent.pollPulls();
  await conflict.agent.idle();
  assert.match(conflict.calls.coderInputs[0], /冲突了，工作区已经重置为最新代码/);
  assert.match(conflict.calls.coderInputs[0], /旧补丁/);
  assert.equal(conflict.calls.pushes.length, 1);
  assert.match(conflict.calls.comments.at(-1).body, /Rebuilt the patch to resolve conflicts/);
});

test('PR 跟进：合并 / 关闭后结束跟进', async () => {
  const merged = fakes({ pull: { state: 'closed', merged: true, mergeableState: 'unknown' } });
  openedJob(merged.agent);
  await merged.agent.pollPulls();
  assert.equal(merged.agent.store.get(190).status, 'merged');

  const closed = fakes({ pull: { state: 'closed', merged: false, mergeableState: 'unknown' } });
  openedJob(closed.agent);
  await closed.agent.pollPulls();
  assert.equal(closed.agent.store.get(190).status, 'closed');
});

test('群里 @ 你提到她的 PR → 把群消息当作意见返工，并在群里回复', async () => {
  const { agent, calls, feishu } = fakes();
  openedJob(agent);
  const msg = mentionMessage(`@_user_1 ${OWNER_NAME} PR #200 的提示文案太长了，改短一点`);
  await agent.inspectGroupMessage(msg);
  await agent.idle();
  assert.match(calls.coderInputs[0], /群聊里 @ 负责人的消息：.*提示文案太长了/);
  assert.ok(!calls.coderInputs[0].includes(OWNER_NAME), '给模型的群消息不能有真实姓名');
  assert.equal(calls.pushes.length, 1);
  assert.equal(feishu.replies.length, 1);
  assert.equal(feishu.replies[0].id, 'om_ask');
  assert.match(feishu.replies[0].text, /#190 的 PR 已按意见更新/);
  assert.deepEqual(agent.store.get(190).groupFeedback, []);
});

test('停机补看：读回漏掉的群消息并接单，但不发旧的待办提醒', async () => {
  const { agent, calls, feishu } = fakes({ analysis: JSON.stringify({ issues: [], todos: ['很久以前的待办'] }) });
  const notice = groupNotice(182);
  notice.message.create_time = String(Date.now() - 3600_000);
  agent.feishu.listChats = async () => [{ chat_id: 'oc_group', name: '协助群' }];
  agent.feishu.listChatMessages = async (chatId, { startMs, endMs }) => {
    assert.equal(chatId, 'oc_group');
    assert.ok(endMs - startMs >= 23 * 3600_000, '第一次启动往回看 24 小时');
    return [notice];
  };
  await agent.pollGroups({ startup: true });
  await agent.idle();
  assert.equal(agent.store.get(182).status, 'pr_opened');
  assert.equal(calls.pulls.length, 1);
  assert.equal(feishu.dms.length, 0, '补看时不发待办提醒');
  assert.ok(agent.state.data.chats.oc_group >= Date.now() - 60_000, '补看完记下进度');
});

test('定时读群：机器人 @ 你的新消息也处理；和实时推送、上一轮重叠的不重复处理；不理自己发的', async () => {
  const todo = '在正则里回复算力进中台的进度';
  const { agent, feishu } = fakes({ analysis: JSON.stringify({ issues: [], todos: [todo] }) });
  // 中台机器人发的：长连接不会推，只能读群拿到
  const botMsg = mentionMessage(`@_user_1 ${OWNER_NAME}，算力进中台这件事还没有回复`);
  botMsg.sender = { sender_id: { app_id: 'cli_platform_bot' }, sender_type: 'app' };
  botMsg.message.message_id = 'om_from_bot';
  // 人发的：已经由长连接实时处理过
  const humanMsg = mentionMessage(`@_user_1 ${OWNER_NAME}，看下这个`);
  humanMsg.message.message_id = 'om_from_human';
  // 她自己发的
  const ownMsg = mentionMessage(`@_user_1 ${OWNER_NAME} 收到`);
  ownMsg.sender = { sender_id: { app_id: 'cli_test' }, sender_type: 'app' };
  ownMsg.message.message_id = 'om_own';

  await agent.inspectGroupMessage(humanMsg);
  assert.equal(feishu.dms.length, 1, '实时推送的人类消息照常处理');

  const windows = [];
  agent.state.data.chats.oc_group = Date.now() - 120_000; // 已经读过一阵
  agent.feishu.listChats = async () => [{ chat_id: 'oc_group', name: '协助群' }];
  agent.feishu.listChatMessages = async (chatId, range) => {
    windows.push(range);
    return [humanMsg, botMsg, ownMsg];
  };
  await agent.pollGroups();
  await agent.idle();
  assert.equal(feishu.dms.length, 2, '机器人发的新消息处理一次；实时处理过的、自己发的都不再处理');
  assert.match(feishu.dms[1].text, /算力进中台/);
  assert.ok(windows[0].startMs <= Date.now() - 120_000 - 4 * 60_000, '从上次的位置往前留重叠');
  assert.ok(windows[0].endMs <= Date.now() - 5_000, '最近几秒留给实时推送');

  await agent.pollGroups(); // 下一轮还会读到同样的消息（重叠区间）
  await agent.idle();
  assert.equal(feishu.dms.length, 2, '重叠区间里的消息不重复处理');
  assert.equal(agent.provider.assignInputs.length, 2);
});

test('定时读群：读失败不抛异常，同一个错误只记一次', async () => {
  const { agent } = fakes();
  const warnings = [];
  agent.log = { ...silent, warn: (m) => warnings.push(m), info: () => {} };
  agent.feishu.listChats = async () => { throw new Error('没有权限'); };
  agent.feishu.listChatMessages = async () => [];
  await agent.pollGroups();
  await agent.pollGroups();
  assert.equal(warnings.length, 1);
});

test('Rotation assignments use both identities, ignore stale claims and covered PRs, batch Hive and deduplicate', async () => {
  const { agent, calls, feishu } = fakes();
  agent.config.peer = { chatId: 'hive' };
  agent.progress.chat = 'hive';
  agent.state.file = '';
  agent.clain = { call: async tool => JSON.stringify(tool === 'whoami' ? { name: 'Owner' } :
    { rows: [111,112,113,114].map(issue_number => ({ issue_number, owner_name: 'Owner', status: 'open' })) }) };
  const gh = agent.github;
  const get = gh.getIssue;
  gh.getIssue = async n => ({ ...await get(n), assignees: ['octo'] });
  gh.listIssues = async () => [111,112,113,114,115].map(number => ({ number, updatedAt: 'today', assignees: [number === 114 ? 'other' : 'octo'] }));
  gh.listComments = async () => [{ author: 'other', body: '认领', createdAt: '2026-12-01' }];
  gh.assignmentInfo = async n => ({ at: '2026-12-17', covered: n === 113 ? [200] : [] });
  await agent.pollAssignments();
  await agent.idle();
  await agent.pollAssignments();
  assert.equal(calls.pulls.length, 2);
  assert.equal(feishu.dms.length, 7);
  assert.equal(feishu.dms.filter(m => m.text.includes('PR 已提交')).length, 2);
  assert.ok(feishu.dms.every(m => m.id === 'hive'));
  assert.match(feishu.dms[0].text, /#111、#112/);
  agent.shutdown();
});

test('CI failure alone triggers a revision once per PR head', async () => {
  const { agent, calls } = fakes({ pull: { state: 'open', headRef: 'redqueen/issue-190', headRepo: 'octo/portal', headSha: 'abc' } });
  openedJob(agent);
  agent.github.checkSummary = async () => ({ failures: ['web verification failed at step 3'] });
  await agent.pollPulls();
  await agent.idle();
  await agent.pollPulls();
  await agent.idle();
  assert.equal(calls.pushes.length, 1);
  assert.match(calls.coderInputs[0], /web verification failed/);
  agent.shutdown();
});

test('A timeout retries the same tree without model repair and successful checks are reused', async () => {
  const { agent, calls } = fakes({ coder: async exec => {
    await exec('run_check', { check: 'npm_test' });
    await exec('submit', { outcome: 'changed', title: 'Fix', summary: 'Patch' });
  } });
  agent.workspace.checkTree = async () => 'snapshot';
  const run = agent.workspace.runner;
  const timeouts = [];
  agent.workspace.runner = async (cmd, args, options) => {
    if (cmd === 'npm') {
      timeouts.push(options.timeoutMs);
      if (timeouts.length === 1) return { timedOut: true, code: null, output: '' };
    }
    return run(cmd, args, options);
  };
  agent.enqueue(123);
  await agent.idle();
  assert.deepEqual(timeouts, [3600000, 3600000]);
  assert.equal(calls.coderInputs.length, 1);
  assert.equal(calls.pulls.length, 1);
  agent.shutdown();
});

test('Edits after a passing tool check invalidate verification', async () => {
  let tree = 'a';
  const { agent, calls } = fakes({ coder: async exec => {
    await exec('run_check', { check: 'npm_test' });
    tree = 'b';
    await exec('submit', { outcome: 'changed', title: 'Fix', summary: 'Patch' });
  } });
  agent.workspace.checkTree = async () => tree;
  agent.enqueue(124);
  await agent.idle();
  assert.equal(calls.runs.filter(cmd => cmd === 'npm test').length, 2);
  assert.equal(calls.pulls.length, 1);
  agent.shutdown();
});

test('Repeated timeouts stop tool and verification without pushing or rescheduling coding', async () => {
  for (const tool of [true, false]) {
    const { agent, calls } = fakes({ coder: async exec => {
      if (tool) await exec('run_check', { check: 'npm_test' });
      await exec('submit', { outcome: 'changed', title: 'Fix', summary: 'Patch' });
    } });
    let runs = 0;
    agent.workspace.runner = async () => { runs++; return { timedOut: true, code: null, output: '' }; };
    agent.enqueue(125);
    await agent.idle();
    assert.equal(runs, 2);
    assert.equal(calls.coderInputs.length, 1);
    assert.equal(calls.pushes.length, 0);
    assert.equal(agent.store.get(125).status, 'failed');
    assert.match(agent.store.get(125).error, /超时/);
    agent.shutdown();
  }
});

test('Parallel model calls share one verification and never race the Git index', async () => {
  const { agent, calls } = fakes({ coder: async exec => {
    await Promise.all(['npm_test', 'web_typecheck', 'npm_test'].map(check => exec('run_check', { check })));
    await exec('submit', { outcome: 'changed', title: 'Fix', summary: 'Patch' });
  } });
  let active = 0, peak = 0;
  agent.workspace.checkTree = async () => {
    peak = Math.max(peak, ++active);
    await new Promise(resolve => setImmediate(resolve));
    active--;
    return 'same';
  };
  agent.enqueue(126);
  await agent.idle();
  assert.equal(peak, 1);
  assert.equal(calls.runs.length, 2);
  assert.equal(calls.pulls.length, 1);
  agent.shutdown();
});

test('Hive announces PR stages without publishing model text or review content', async () => {
  const { agent, feishu } = fakes({ feedback: [review] });
  agent.progress.chat = 'hive';
  agent.state.file = '';
  agent.enqueue(190);
  await agent.idle();
  assert.deepEqual(feishu.dms.map(m => m.id), Array(4).fill('hive'));
  const job = agent.store.get(190);
  job.feedbackSince = '2026-11-20T00:00:00Z';
  await agent.pollPulls();
  await agent.idle();
  agent.github.getPull = async () => ({ number: 200, merged: true });
  await agent.pollPulls();
  await agent.pollPulls();
  const body = feishu.dms.map(m => m.text).join('\n');
  assert.match(body, /已接单.*开始处理.*正在复核.*PR 已提交.*修改意见.*返工.*已推送.*PR 已合并/s);
  assert.doesNotMatch(body, /reviewer|amount|保存失败/);
  assert.equal(feishu.dms.filter(m => m.text.includes('已合并')).length, 1);
  agent.shutdown();
});

test('Pending Hive messages survive failed delivery and dry runs stay silent', async () => {
  const { agent, feishu, calls } = fakes();
  agent.progress.chat = 'hive';
  agent.state.file = '';
  const send = feishu.sendMessage;
  feishu.sendMessage = async () => { throw new Error('offline'); };
  agent.enqueue(191);
  await agent.idle();
  assert.equal(calls.pulls.length, 1);
  feishu.sendMessage = send;
  await agent.progress.flush();
  await agent.progress.flush();
  assert.equal(feishu.dms.length, 4);
  agent.enqueue(192, {}, { dryRun: true });
  await agent.idle();
  assert.equal(feishu.dms.length, 4);
  agent.shutdown();
});

test('Hive confirms green CI once per commit and never for pending checks', async () => {
  const { agent, feishu } = fakes({ pull: { state: 'open', headRef: 'redqueen/issue-190', headRepo: 'octo/portal', headSha: 'abc' } });
  agent.progress.chat = 'hive';
  agent.state.file = '';
  openedJob(agent);
  let passed = false;
  agent.github.checkSummary = async () => ({ failures: [], passed, count: 3 });
  await agent.pollPulls();
  assert.equal(feishu.dms.length, 0);
  passed = true;
  await agent.pollPulls();
  await agent.pollPulls();
  assert.equal(feishu.dms.length, 1);
  assert.match(feishu.dms[0].text, /3 项 GitHub 检查均已通过/);
  agent.shutdown();
});

test('Verified handoff queues the rotation issue only, never the linked PR, and rechecks withdrawal', async () => {
  const { Rotation } = await import('../src/rotation.js');
  const { agent, calls, feishu } = fakes();
  const url = 'https://github.com/' + REPO + '/issues/120';
  const row = { issue:120, user_id:'me', url, started_at:'2026-01-01' };
  let rows = [row];
  const issue = { number:120, url, state:'open', assignees:['octo'], title:'Fix', body:'Request' };
  agent.config.peer = {chatId:'hive'};
  agent.state.file = '';
  const github=agent.github;
  github.repo = REPO;
  github.listIssues=async()=>[issue,{...issue,number:121}];
  github.getIssue=async()=>issue;
  github.assignmentInfo=async()=>({at:'2026-01-01',claims:['old'],pulls:[{number:121,author:'old'}]});
  github.listComments=async()=>[{body:'认领',author:'old',createdAt:'2026-01-02'}];
  const clain={call:async tool=>JSON.stringify(tool==='whoami'?{id:'me'}:{rows})};
  feishu.listChatMembers=async()=>[{name:'Admin',open_id:'admin'}];
  feishu.replyMessage=async()=>({});
  feishu.sendMessage=async()=>({message_id:'root'});
  agent.rotation=new Rotation({state:agent.state,github,feishu,clain,log:silent,hive:'hive',
    options:{chat:'group',admin:'admin',accounts:{}}});
  await agent.pollAssignments();
  assert.equal(agent.store.get(120),undefined);
  assert.equal(agent.store.get(121),undefined);
  const message={message_id:'reply',message_type:'text',chat_type:'group',chat_id:'group',parent_id:'root',
    create_time:Date.now()+1,content:JSON.stringify({text:'红皇后接手 Issue #120'})};
  assert.ok(agent.rotation.cases[120]?.messageId, JSON.stringify(agent.rotation.cases));
  assert.match(JSON.stringify(agent.statusRows()), /#120 等待回复/);
  await agent.inspectGroupMessage({message,sender:{sender_id:{open_id:'admin'}}});
  assert.equal(agent.rotation.cases[120].handoff,true,JSON.stringify(agent.rotation.cases));
  await agent.pollAssignments();
  await agent.idle();
  assert.equal(agent.store.get(120)?.status,'pr_opened',JSON.stringify(agent.store.get(120)));
  assert.equal(calls.pulls.length,1);
  assert.equal(agent.store.get(121),undefined);
  rows=[];
  assert.equal(await agent.stillAssigned(agent.store.get(120),'octo',issue),false);
  agent.shutdown();
});
