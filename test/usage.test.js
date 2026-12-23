import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { UsageMeter, costOf, priceOf, beijingDate } from '../src/usage.js';
import { parseCommand } from '../src/commands.js';

const u = (input, output, cacheRead = 0, cacheWrite = 0) => ({ inputTokens: input, outputTokens: output, cacheReadTokens: cacheRead, cacheWriteTokens: cacheWrite });

test('price lookup and cost estimate', () => {
  assert.equal(priceOf('claude-sonnet-5-5').input, 2);
  assert.equal(priceOf('anthropic.claude-sonnet-5-5').output, 10);
  assert.equal(priceOf('claude-sonnet-5').cacheRead, 0.2, 'sonnet-5 不能被 sonnet-5-5 吞掉，反之亦然');
  assert.equal(priceOf('gpt-5'), null);
  // 1M 输入 + 1M 输出 + 1M 缓存读 + 1M 缓存写 = 2 + 10 + 0.1 + 2.5
  assert.ok(Math.abs(costOf(u(1e6, 1e6, 1e6, 1e6), 'claude-sonnet-5-5') - 14.6) < 1e-9);
  assert.equal(costOf(u(10, 10), 'unknown-model'), null);
});

test('meter accumulates by day/source, persists, and reports', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'rq-usage-'));
  const file = path.join(dir, 'usage.json');
  let now = Date.parse('2026-11-29T02:00:00Z'); // 北京 10:00
  const meter = new UsageMeter({ file, now: () => now });
  meter.record('chat', 'claude-sonnet-5-5', u(1000, 500));
  meter.record('issues', 'claude-sonnet-5-5', u(2000, 1000, 50_000));
  now = Date.parse('2026-11-30T17:00:00Z'); // 北京 12-01 01:00，跨月
  meter.record('chat', 'claude-sonnet-5-5', u(100, 100));

  const reloaded = new UsageMeter({ file, now: () => now });
  const all = reloaded.summarize('0000-00-00');
  assert.equal(all.total.calls, 3);
  assert.equal(all.total.inputTokens, 3100);
  assert.equal(all.bySource.chat.usage.calls, 2);
  assert.equal(all.bySource.issues.usage.cacheReadTokens, 50_000);

  assert.equal(beijingDate(now), '2026-12-01');
  const today = reloaded.summarize(beijingDate(now));
  assert.equal(today.total.calls, 1);
  const report = reloaded.report();
  assert.match(report, /今天/);
  assert.match(report, /议题修复/);
  assert.match(report, /\$/);
});

test('wrap records each round and passes everything else through', async () => {
  const meter = new UsageMeter({});
  const calls = [];
  const provider = {
    model: 'claude-sonnet-5-5',
    get label() { return `Claude ${this.model}`; },
    async runTurn({ onUsage, input }) {
      onUsage?.(u(10, 5), 'claude-sonnet-5-5');
      onUsage?.(u(20, 5), 'claude-sonnet-5-5');
      calls.push(input);
      return { text: 'ok', usage: u(30, 10), model: 'claude-sonnet-5-5' };
    },
  };
  const wrapped = meter.wrap(provider, 'chat');
  assert.equal(wrapped.label, 'Claude claude-sonnet-5-5');
  const result = await wrapped.runTurn({ input: 'hi' });
  assert.equal(result.text, 'ok');
  assert.deepEqual(calls, ['hi']);
  const s = meter.summarize('0000-00-00');
  assert.equal(s.total.calls, 2, '逐轮记，不在结尾重复记总量');
  assert.equal(s.total.inputTokens, 30);

  // 不支持逐轮回调的后端：结尾记一次总量
  const codexLike = { model: 'gpt-5', async runTurn() { return { usage: u(7, 3), model: 'gpt-5' }; } };
  await meter.wrap(codexLike, 'issues').runTurn({});
  const after = meter.summarize('0000-00-00');
  assert.equal(after.bySource.issues.usage.inputTokens, 7);
  assert.equal(after.bySource.issues.cost, null, '不在价格表里的模型不估算费用');
});

test('/用量 command is registered', () => {
  assert.equal(parseCommand('/用量')?.name, 'usage');
  assert.equal(parseCommand('/usage')?.name, 'usage');
});
