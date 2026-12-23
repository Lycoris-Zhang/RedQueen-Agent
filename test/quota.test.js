import test from 'node:test';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { repoTools } from '../src/cc-codex.js';
import assert from 'node:assert/strict';
import { createProvider } from '../src/providers/index.js';
import { isQuotaError, QuotaProvider, QuotaSwitch } from '../src/providers/quota.js';
import { fakeAnthropic, silent, testConfig } from './helpers.js';

test('quota classifier accepts billing errors but not credentials or ordinary errors', () => {
  for (const e of [{ status: 429 }, { status: 402 }, 'API Error: 402 Insufficient balance',
    '余额不足', 'Your credit balance is too low', 'usage limit reached', { error: { error: { type: 'insufficient_quota' } } }]) {
    assert.equal(isQuotaError(e), true);
  }
  for (const e of [undefined, 'bad request', 'context length exceeded', 'wrong model', 'API Error: 401 invalid API key', 'network error']) {
    assert.equal(isQuotaError(e), false);
  }
});

test('fallback is opt-in and explicit Codex primary does not recurse', () => {
  assert.equal(createProvider(testConfig()).quota, undefined);
  const provider = createProvider(testConfig({ CHAT_PROVIDER: 'codex', CODEX_QUOTA_FALLBACK: 'true' }));
  assert.equal(provider.name, 'codex');
  assert.equal(provider.quota, undefined);
});

test('actual Claude stream 402 preserves turn, cooldown skips Claude and then recovers', async () => {
  const p = createProvider(testConfig({ CODEX_QUOTA_FALLBACK: 'true' }), { logger: silent });
  const client = fakeAnthropic([Object.assign(new Error('Insufficient balance'), { status: 402 }),
    { content: [{ type: 'text', text: 'back' }], stop_reason: 'end_turn' }]);
  p.primary.client = client;
  let now = 100;
  p.quota.now = () => now;
  const history = [{ role: 'user', content: 'context' }];
  const turn = { input: 'hello', history, tools: [], signal: new AbortController().signal };
  assert.equal(p.quota.backup.effort, 'low');
  p.quota.backup.runTurn = async t => {
    assert.equal(t.history, history);
    assert.equal(t.signal, turn.signal);
    assert.equal(t.input, 'hello');
    return { model: p.model, text: 'backup' };
  };
  assert.equal((await p.runTurn(turn)).model, 'gpt-6.2-sol');
  assert.equal((await p.runTurn(turn)).text, 'backup');
  assert.equal(client.calls.length, 1);
  now += 900000;
  assert.equal((await p.runTurn(turn)).text, 'back');
  assert.equal(client.calls.length, 2);
});

test('no replay on cancellation, refusal, unrelated errors or after invoking a tool', async () => {
  let backups = 0;
  const q = new QuotaSwitch({ async runTurn() { backups++; } });
  const primary = { runTurn: async () => ({ refusal: true }) };
  const p = new QuotaProvider(primary, q);
  assert.equal((await p.runTurn({})).refusal, true);
  primary.runTurn = async () => { throw new Error('not found'); };
  await assert.rejects(p.runTurn({}), /not found/);
  await assert.rejects(p.runTurn({ signal: AbortSignal.abort() }), /abort/i);
  assert.equal(q.active, false);
  primary.runTurn = async turn => {
    turn.onToolCall({ name: 'write' });
    throw new Error('API Error: 402 Insufficient balance');
  };
  await assert.rejects(p.runTurn({}), /未自动重放/);
  assert.equal(q.active, true);
  assert.equal(backups, 0);
});

test('backup failures are reported once', async () => {
  let calls = 0;
  const q = new QuotaSwitch({ async runTurn() { calls++; throw new Error('unavailable'); } });
  q.trip();
  await assert.rejects(new QuotaProvider({}, q).runTurn({}), /备用 Codex.*unavailable/);
  assert.equal(calls, 1);
});

test('fallback edits require approval and cannot reach ignored files, secrets or shell', async t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'rq-codex-fixture-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const file = path.join(dir, 'example.js');
  fs.writeFileSync(file, 'before');
  fs.writeFileSync(path.join(dir, '.env'), 'not for the model');
  fs.writeFileSync(path.join(dir, 'other.txt'), 'not tracked');
  execFileSync('git', ['init', '-q'], { cwd: dir });
  execFileSync('git', ['add', '-f', 'example.js', '.env'], { cwd: dir });
  let accepted = false;
  const input = { path: 'example.js', old_text: 'before', new_text: 'after' };
  const opts = { repo: { dir }, signal: new AbortController().signal, logger: silent };
  const scope = repoTools({ ...opts, approve: async () => ({ allow: accepted }) });
  assert.equal((await scope.executeTool('Bash', {})).isError, true);
  for (const p of ['../example.js', '.env', 'other.txt']) {
    assert.equal((await scope.executeTool('read_file', { path: p })).isError, true);
  }
  assert.equal((await repoTools(opts).executeTool('edit_file', input)).isError, true);
  assert.equal((await scope.executeTool('edit_file', input)).isError, true);
  assert.equal(fs.readFileSync(file, 'utf8'), 'before');
  accepted = true;
  assert.equal((await scope.executeTool('edit_file', input)).isError, false);
  assert.equal(fs.readFileSync(file, 'utf8'), 'after');
});

test('manual routing persists, ignores cooldown and resets to automatic Claude first', async t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'rq-mode-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const file = path.join(dir, 'mode');
  const backup = { runTurn: async () => 'codex' };
  const primary = { runTurn: async () => { throw new Error('API Error: 402'); } };
  new QuotaSwitch(backup, { file }).select('codex');
  const q = new QuotaSwitch(backup, { file });
  const p = new QuotaProvider(primary, q);
  assert.equal(await p.runTurn({}), 'codex');
  q.select('claude');
  await assert.rejects(p.runTurn({}), /402/);
  q.select('auto');
  assert.equal(q.active, false);
  assert.equal(await p.runTurn({}), 'codex');
  assert.equal(q.active, true);
});
