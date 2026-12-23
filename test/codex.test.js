import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { PassThrough } from 'node:stream';

import { CodexProvider } from '../src/providers/codex.js';
import { silent } from './helpers.js';

/** 假的 codex app-server：把客户端写进 stdin 的每一行 JSON 交给 handler，handler 用 send 回复 */
function fakeSpawn(handler) {
  const spawned = [];
  const spawn = (cmd, args, opts) => {
    const child = new EventEmitter();
    child.stdin = new PassThrough();
    child.stdout = new PassThrough();
    child.kill = () => {
      child.stdout.end();
      setImmediate(() => child.emit('close', 0));
    };
    const send = (obj) => child.stdout.write(`${JSON.stringify(obj)}\n`);
    let buffer = '';
    child.stdin.on('data', (chunk) => {
      buffer += chunk;
      let i;
      while ((i = buffer.indexOf('\n')) >= 0) {
        const line = buffer.slice(0, i);
        buffer = buffer.slice(i + 1);
        handler(JSON.parse(line), send);
      }
    });
    spawned.push({ cmd, args, opts });
    return child;
  };
  return { spawn, spawned };
}

const TOOLS = [{ name: 'github_get_issue', description: '读 issue', input_schema: { type: 'object', properties: {} } }];

function scriptedServer({ toolName = 'github_get_issue', received }) {
  return (msg, send) => {
    if (msg.method === 'initialize') send({ id: msg.id, result: {} });
    if (msg.method === 'thread/start') {
      received.thread = msg.params;
      send({ id: msg.id, result: { model: msg.params.model, thread: { id: 'th1' } } });
    }
    if (msg.method === 'mcpServerStatus/list') send({ id: msg.id, result: { data: [] } });
    if (msg.method === 'turn/start') {
      received.turn = msg.params;
      send({ id: msg.id, result: {} });
      send({ id: 100, method: 'item/tool/call', params: { threadId: 'th1', tool: toolName, callId: 'c1', arguments: { number: 7 } } });
    }
    if (msg.id === 100 && !msg.method) {
      received.toolReply = msg;
      send({ method: 'item/completed', params: { threadId: 'th1', item: { type: 'agentMessage', phase: 'commentary', text: '旁白' } } });
      send({ method: 'item/completed', params: { threadId: 'th1', item: { type: 'agentMessage', text: '#7 是一个前端问题。' } } });
      send({ method: 'thread/tokenUsage/updated', params: { threadId: 'th1', tokenUsage: { total: { inputTokens: 50, outputTokens: 9 } } } });
      send({ method: 'turn/completed', params: { threadId: 'th1', turn: { status: 'completed' } } });
    }
  };
}

test('Codex：工具调用在同一个子进程里回填，返回最终回答', async () => {
  const received = {};
  const { spawn, spawned } = fakeSpawn(scriptedServer({ received }));
  const codex = new CodexProvider({ model: 'gpt-test', effort: 'medium', logger: silent, spawn });
  const calls = [];
  const result = await codex.runTurn({
    system: '你是红皇后',
    history: [{ role: 'user', content: '之前' }, { role: 'assistant', content: '好的' }],
    input: '看看 #7',
    tools: TOOLS,
    executeTool: async (name, input) => {
      calls.push({ name, input });
      return { content: '{"ok":true,"title":"按钮错位"}' };
    },
  });

  assert.equal(result.text, '#7 是一个前端问题。');
  assert.deepEqual(calls, [{ name: 'github_get_issue', input: { number: 7 } }]);
  assert.deepEqual(result.usage, { inputTokens: 50, outputTokens: 9, cacheReadTokens: 0, cacheWriteTokens: 0 });
  assert.deepEqual(received.toolReply.result, {
    success: true, contentItems: [{ type: 'inputText', text: '{"ok":true,"title":"按钮错位"}' }],
  });
  assert.equal(received.thread.sandbox, 'read-only');
  assert.match(received.thread.developerInstructions, /你是红皇后/);
  assert.equal(received.thread.dynamicTools[0].name, 'github_get_issue');
  assert.equal(received.turn.input[0].text, '看看 #7');
  assert.equal(JSON.parse(received.turn.additionalContext.conversation.value).length, 2);
  assert.ok(spawned[0].args.includes('shell_tool'), 'Codex 自带 shell 必须关闭');
  assert.ok(!Object.keys(spawned[0].opts.env).some((k) => /ANTHROPIC|FEISHU|GITHUB/i.test(k)), '密钥不能传给 Codex');
});

test('Codex：未注册的工具调用被拒绝，不会执行', async () => {
  const received = {};
  const { spawn } = fakeSpawn(scriptedServer({ toolName: 'run_shell', received }));
  const codex = new CodexProvider({ model: 'gpt-test', logger: silent, spawn });
  let ran = false;
  const result = await codex.runTurn({
    input: 'q', tools: TOOLS, executeTool: async () => { ran = true; return { content: '' }; },
  });
  assert.equal(ran, false);
  assert.equal(received.toolReply.error.code, -32601);
  assert.equal(result.text, '#7 是一个前端问题。');
});

test('Codex：选中的模型不对时报错', async () => {
  const { spawn } = fakeSpawn((msg, send) => {
    if (msg.method === 'initialize') send({ id: msg.id, result: {} });
    if (msg.method === 'thread/start') send({ id: msg.id, result: { model: 'other', thread: { id: 't' } } });
  });
  const codex = new CodexProvider({ model: 'gpt-test', logger: silent, spawn });
  await assert.rejects(codex.runTurn({ input: 'q' }), /未选中指定模型/);
});
