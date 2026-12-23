import test from 'node:test';
import assert from 'node:assert/strict';

import { ClaudeProvider } from '../src/providers/claude.js';
import { fakeAnthropic, silent } from './helpers.js';

const TOOLS = [{
  name: 'github_get_issue',
  description: '读 issue',
  input_schema: { type: 'object', properties: { number: { type: 'integer' } }, required: ['number'], additionalProperties: false },
}];

const provider = (client, extra = {}) => new ClaudeProvider({ client, logger: silent, ...extra });

test('默认请求参数：Sonnet 5.5、high、adaptive thinking、自动缓存、服务端兜底', async () => {
  const client = fakeAnthropic([{ content: [{ type: 'text', text: '你好' }], stop_reason: 'end_turn' }]);
  const result = await provider(client).runTurn({ system: 'S', input: 'hi', tools: TOOLS, executeTool: async () => ({ content: '' }) });

  assert.equal(result.text, '你好');
  const { params } = client.calls[0];
  assert.equal(params.model, 'claude-sonnet-5-5');
  assert.deepEqual(params.output_config, { effort: 'high' });
  assert.deepEqual(params.thinking, { type: 'adaptive' });
  assert.deepEqual(params.cache_control, { type: 'ephemeral' });
  assert.deepEqual(params.betas, ['server-side-fallback-2026-07-01']);
  assert.equal(params.fallbacks, 'default');
  assert.equal(params.system, 'S');
  assert.equal(params.tools[0].eager_input_streaming, true);
  assert.equal(params.tool_choice, undefined, 'Sonnet 5.5 不支持强制工具调用，默认不传 tool_choice');
  assert.deepEqual(params.messages, [{ role: 'user', content: 'hi' }]);
});

test('关闭兜底时不带 beta 和 fallbacks', async () => {
  const client = fakeAnthropic([{ content: [{ type: 'text', text: 'ok' }], stop_reason: 'end_turn' }]);
  await provider(client, { fallbacks: false }).runTurn({ input: 'hi' });
  assert.equal(client.calls[0].params.betas, undefined);
  assert.equal(client.calls[0].params.fallbacks, undefined);
  assert.equal(client.calls[0].params.tools, undefined);
});

test('工具循环：并行执行、原样回填 assistant content、结果放在同一条 user 消息', async () => {
  const assistantContent = [
    { type: 'thinking', thinking: '', signature: 'sig-1' },
    { type: 'tool_use', id: 'tu_1', name: 'github_get_issue', input: { number: 1 } },
    { type: 'tool_use', id: 'tu_2', name: 'github_get_issue', input: { number: 2 } },
  ];
  const client = fakeAnthropic([
    { content: assistantContent, stop_reason: 'tool_use' },
    { content: [{ type: 'text', text: '两个 issue 都看过了' }], stop_reason: 'end_turn' },
  ]);
  const executed = [];
  const statuses = [];
  const result = await provider(client).runTurn({
    system: 'S',
    history: [{ role: 'user', content: '早' }, { role: 'assistant', content: '早' }],
    input: '看看 #1 和 #2',
    tools: TOOLS,
    executeTool: async (name, input) => {
      executed.push(input.number);
      return input.number === 2 ? { content: '{"ok":false}', isError: true } : { content: '{"ok":true}' };
    },
    onToolCall: ({ name }) => statuses.push(name),
  });

  assert.deepEqual(executed.sort(), [1, 2]);
  assert.deepEqual(statuses, ['github_get_issue', 'github_get_issue']);
  assert.equal(result.text, '两个 issue 都看过了');
  assert.equal(result.toolCalls.length, 2);
  assert.deepEqual(result.usage, { inputTokens: 200, outputTokens: 40, cacheReadTokens: 0, cacheWriteTokens: 0 });

  const second = client.calls[1].params.messages;
  assert.equal(second.length, 5);
  assert.deepEqual(second.slice(0, 3), [
    { role: 'user', content: '早' }, { role: 'assistant', content: '早' }, { role: 'user', content: '看看 #1 和 #2' },
  ]);
  assert.deepEqual(second[3], { role: 'assistant', content: assistantContent }, 'thinking 块必须原样保留');
  assert.equal(second[4].role, 'user');
  assert.deepEqual(second[4].content, [
    { type: 'tool_result', tool_use_id: 'tu_1', content: '{"ok":true}' },
    { type: 'tool_result', tool_use_id: 'tu_2', content: '{"ok":false}', is_error: true },
  ]);
  // system 和 tools 一轮之内不变
  assert.deepEqual(client.calls[1].params.tools, client.calls[0].params.tools);
  assert.equal(client.calls[1].params.system, client.calls[0].params.system);
});

test('流式文本按轮累计：工具前的说明和最终回答都可见', async () => {
  const client = fakeAnthropic([
    { content: [{ type: 'text', text: '我先查一下。' }, { type: 'tool_use', id: 't', name: 'github_get_issue', input: { number: 3 } }], stop_reason: 'tool_use' },
    { content: [{ type: 'text', text: '#3 已关闭。' }], stop_reason: 'end_turn' },
  ]);
  const seen = [];
  const result = await provider(client).runTurn({
    input: 'q', tools: TOOLS, executeTool: async () => ({ content: '{}' }), onText: (t) => seen.push(t),
  });
  assert.equal(result.text, '我先查一下。\n\n#3 已关闭。');
  assert.equal(seen.at(-1), result.text);
});

test('拒答：不执行这一轮里的工具，返回拒答信息', async () => {
  const client = fakeAnthropic([{
    content: [{ type: 'tool_use', id: 't', name: 'github_get_issue', input: { number: 1 } }],
    stop_reason: 'refusal',
    stop_details: { type: 'refusal', category: 'cyber', explanation: 'x' },
  }]);
  let ran = false;
  const result = await provider(client).runTurn({ input: 'q', tools: TOOLS, executeTool: async () => { ran = true; return { content: '' }; } });
  assert.equal(ran, false);
  assert.deepEqual(result.refusal, { category: 'cyber', explanation: 'x' });
});

test('max_tokens 截断了工具参数时报错而不是执行半截参数', async () => {
  const client = fakeAnthropic([{
    content: [{ type: 'tool_use', id: 't', name: 'github_get_issue', input: {} }],
    stop_reason: 'max_tokens',
  }]);
  let ran = false;
  await assert.rejects(
    provider(client).runTurn({ input: 'q', tools: TOOLS, executeTool: async () => { ran = true; return { content: '' }; } }),
    /max_tokens/,
  );
  assert.equal(ran, false);
});

test('纯文本 max_tokens：返回截断标记', async () => {
  const client = fakeAnthropic([{ content: [{ type: 'text', text: '很长…' }], stop_reason: 'max_tokens' }]);
  const result = await provider(client).runTurn({ input: 'q' });
  assert.equal(result.truncated, true);
  assert.equal(result.text, '很长…');
});

test('pause_turn：追加 assistant 内容后继续请求', async () => {
  const paused = [{ type: 'text', text: '' }];
  const client = fakeAnthropic([
    { content: paused, stop_reason: 'pause_turn' },
    { content: [{ type: 'text', text: '完成' }], stop_reason: 'end_turn' },
  ]);
  const result = await provider(client).runTurn({ input: 'q' });
  assert.equal(result.text, '完成');
  assert.deepEqual(client.calls[1].params.messages.at(-1), { role: 'assistant', content: paused });
});

test('非 API 错误（流中断、工具 JSON 解析失败）重发本轮，最多 2 次', async () => {
  const client = fakeAnthropic([
    new Error('socket hang up'),
    { content: [{ type: 'text', text: '恢复了' }], stop_reason: 'end_turn' },
  ]);
  const result = await provider(client).runTurn({ input: 'q' });
  assert.equal(result.text, '恢复了');
  assert.equal(client.calls.length, 2);

  const broken = fakeAnthropic([new Error('a'), new Error('b'), new Error('c')]);
  await assert.rejects(provider(broken).runTurn({ input: 'q' }), /c/);
  assert.equal(broken.calls.length, 3);
});

test('工具轮次用尽后用 tool_choice none 收尾', async () => {
  const toolTurn = () => ({ content: [{ type: 'tool_use', id: `t${Math.random()}`, name: 'github_get_issue', input: { number: 1 } }], stop_reason: 'tool_use' });
  const client = fakeAnthropic([
    toolTurn(), toolTurn(),
    { content: [{ type: 'text', text: '根据已有信息：……' }], stop_reason: 'end_turn' },
  ]);
  const result = await provider(client, { maxToolRounds: 2 }).runTurn({
    input: 'q', tools: TOOLS, executeTool: async () => ({ content: '{}' }),
  });
  assert.equal(result.text, '根据已有信息：……');
  assert.equal(client.calls[0].params.tool_choice, undefined);
  assert.equal(client.calls[1].params.tool_choice, undefined);
  assert.deepEqual(client.calls[2].params.tool_choice, { type: 'none' });
});

test('中止信号透传给 SDK', async () => {
  const client = fakeAnthropic([{ content: [{ type: 'text', text: 'ok' }], stop_reason: 'end_turn' }]);
  const controller = new AbortController();
  await provider(client).runTurn({ input: 'q', signal: controller.signal });
  assert.equal(client.calls[0].options.signal, controller.signal);
});

test('ping 用 models.retrieve 校验模型，不产生 token 费用', async () => {
  const info = await provider(fakeAnthropic([])).ping();
  assert.equal(info.model, 'claude-sonnet-5-5');
});
