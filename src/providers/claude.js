import Anthropic from '@anthropic-ai/sdk';

import { isQuotaError } from './quota.js';
import { createLogger } from '../logger.js';

const FALLBACK_BETA = 'server-side-fallback-2026-07-01';
const MAX_STREAM_RETRIES = 2;

/**
 * Claude 后端：Messages API + 流式 + 本地工具循环。
 *
 * 一轮对话（runTurn）内由这里驱动「请求 → 执行工具 → 回填结果」的循环：
 * - 每次都把上一条 assistant 的 content 原样追加（含 thinking 块），system 和 tools 在一轮内不变。
 *   Sonnet 5.5 的 thinking 块绑定会话前缀，改动历史会导致 400，所以只追加、不改写。
 * - 跨轮的历史只保存纯文本（用户原话 + 最终回答），不回放 thinking 块。
 * - 工具输入开启 eager_input_streaming，校验交给 executeTool（tools.js 的 validateInput）。
 */
export class ClaudeProvider {
  constructor({
    client,
    model = 'claude-sonnet-5-5',
    effort = 'high',
    maxTokens = 64_000,
    fallbacks = true,
    maxToolRounds = 30,
    timeoutMs = 600_000,
    apiKey,
    authToken,
    baseUrl,
    logger,
  } = {}) {
    // 凭据和地址都显式传入：SDK 收到代码里给的凭据后就不再读环境变量，
    // 避免父进程（比如 Claude Code）的 ANTHROPIC_* 变量混进来
    this.client = client || new Anthropic({
      ...(apiKey ? { apiKey } : authToken ? { authToken } : {}),
      baseURL: baseUrl || 'https://api.anthropic.com',
      timeout: timeoutMs,
      maxRetries: 2,
    });
    this.endpoint = baseUrl || 'https://api.anthropic.com';
    this.model = model;
    this.effort = effort;
    this.maxTokens = maxTokens;
    this.fallbacks = fallbacks;
    this.maxToolRounds = maxToolRounds;
    this.log = logger || createLogger('info', 'claude');
  }

  get name() {
    return 'claude';
  }

  get label() {
    return `Claude ${this.model}（${this.effort}）`;
  }

  /** 校验凭据与模型是否可用（不产生 token 费用） */
  async ping() {
    const info = await this.client.models.retrieve(this.model);
    return { ok: true, model: info.id, displayName: info.display_name };
  }

  #params({ system, messages, tools, final }) {
    const params = {
      model: this.model,
      max_tokens: this.maxTokens,
      thinking: { type: 'adaptive' },
      output_config: { effort: this.effort },
      // 自动缓存最后一个可缓存块：工具循环里每一轮都能命中前面的前缀
      cache_control: { type: 'ephemeral' },
      messages,
    };
    if (system) params.system = system;
    if (tools.length > 0) {
      params.tools = tools.map((tool) => ({ ...tool, eager_input_streaming: true }));
      // 工具轮次用尽时不再允许调用工具，逼模型用已有信息收尾（none 在 Sonnet 5.5 上可用）
      if (final) params.tool_choice = { type: 'none' };
    }
    if (this.fallbacks) {
      params.betas = [FALLBACK_BETA];
      params.fallbacks = 'default';
    }
    return params;
  }

  /**
   * @param {object} turn
   * @param {string} turn.system
   * @param {{role:'user'|'assistant', content:string}[]} turn.history 之前的纯文本历史
   * @param {string} turn.input 本轮用户消息
   * @param {object[]} [turn.tools] 中性格式的工具定义 { name, description, input_schema }
   * @param {(name:string, input:object) => Promise<{content:string, isError?:boolean}>} [turn.executeTool]
   * @param {(visibleText:string) => void} [turn.onText] 流式文本（累计值）
   * @param {(call:{name:string, input:object}) => void} [turn.onToolCall]
   * @param {AbortSignal} [turn.signal]
   * @param {number} [turn.maxRounds] 覆盖默认的工具轮数上限（coding agent 需要更多轮）
   * @param {(usage:object, model:string) => void} [turn.onUsage] 每轮请求结束时回调本轮用量（计量用）
   */
  async runTurn({ system, history = [], input, tools = [], executeTool, onText, onToolCall, signal, maxRounds, onUsage }) {
    const roundLimit = maxRounds || this.maxToolRounds;
    const messages = [...history.map(({ role, content }) => ({ role, content })), { role: 'user', content: input }];
    const usage = { inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0 };
    const toolCalls = [];
    const segments = [];
    let servedBy = this.model;
    let streamRetries = 0;
    let final = false;

    const visible = (current = '') => [...segments, current].filter((s) => s.trim()).join('\n\n');

    for (let round = 0; ; round += 1) {
      if (round >= roundLimit && !final) {
        final = true;
        this.log.warn(`工具调用达到上限（${roundLimit} 轮），要求模型直接收尾`);
      }
      const stream = this.client.beta.messages.stream(
        this.#params({ system, messages, tools, final }),
        { signal },
      );
      let current = '';
      stream.on('text', (delta) => {
        current += delta;
        onText?.(visible(current));
      });

      let message;
      try {
        message = await stream.finalMessage();
        streamRetries = 0;
      } catch (err) {
        // API 错误（含用户中止）直接抛；工具输入 JSON 解析失败或连接中断时重发同一轮
        if (signal?.aborted || isQuotaError(err) || err instanceof Anthropic.APIError || streamRetries >= MAX_STREAM_RETRIES) throw err;
        streamRetries += 1;
        this.log.warn(`流式响应中断，重发本轮（第 ${streamRetries} 次）：${err.message}`);
        onText?.(visible());
        continue;
      }

      addUsage(usage, message.usage);
      if (message.model) servedBy = message.model;
      if (onUsage) {
        const round = { inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0 };
        addUsage(round, message.usage);
        try { onUsage(round, servedBy); } catch (err) { this.log.warn(`用量回调失败：${err.message}`); }
      }
      const text = message.content.filter((b) => b.type === 'text').map((b) => b.text).join('');
      if (text.trim()) segments.push(text);
      const toolUses = message.content.filter((b) => b.type === 'tool_use');
      const result = (extra = {}) => ({
        text: visible(), usage, toolCalls, model: servedBy, stopReason: message.stop_reason, rounds: round + 1, ...extra,
      });

      switch (message.stop_reason) {
        case 'refusal':
          // 拒答时这一轮的工具调用可能是半截的，绝不执行
          return result({
            refusal: { category: message.stop_details?.category ?? null, explanation: message.stop_details?.explanation ?? '' },
          });
        case 'pause_turn':
          messages.push({ role: 'assistant', content: message.content });
          continue;
        case 'max_tokens':
          if (toolUses.length > 0) {
            throw new Error(`模型输出达到 max_tokens（${this.maxTokens}）时工具参数被截断，请调大 CLAUDE_MAX_TOKENS`);
          }
          return result({ truncated: true });
        case 'tool_use':
          break;
        default:
          return result();
      }

      if (toolUses.length === 0 || !executeTool || final) return result();

      messages.push({ role: 'assistant', content: message.content });
      // 并行执行；结果必须放在同一条 user 消息里回填
      const toolResults = await Promise.all(toolUses.map(async (block) => {
        onToolCall?.({ name: block.name, input: block.input });
        const outcome = await executeTool(block.name, block.input ?? {});
        toolCalls.push({ name: block.name, input: block.input, ok: !outcome.isError, result: String(outcome.content ?? '').slice(0, 800) });
        return {
          type: 'tool_result',
          tool_use_id: block.id,
          content: outcome.content,
          ...(outcome.isError ? { is_error: true } : {}),
        };
      }));
      messages.push({ role: 'user', content: toolResults });
    }
  }
}

function addUsage(total, usage = {}) {
  total.inputTokens += usage.input_tokens || 0;
  total.outputTokens += usage.output_tokens || 0;
  total.cacheReadTokens += usage.cache_read_input_tokens || 0;
  total.cacheWriteTokens += usage.cache_creation_input_tokens || 0;
}

/** 把 SDK 的类型化异常翻成给人看的一句话（最具体的放前面） */
export function describeClaudeError(err) {
  if (err instanceof Anthropic.AuthenticationError) return 'Claude 凭据无效：检查 ANTHROPIC_API_KEY';
  if (err instanceof Anthropic.PermissionDeniedError) return `Claude 拒绝访问（403）。国内网络直连会被拒，检查 .env 的 HTTPS_PROXY 和代理软件：${err.message}`;
  if (err instanceof Anthropic.NotFoundError) return `Claude 找不到资源（多半是模型名写错）：${err.message}`;
  if (err instanceof Anthropic.RateLimitError) return 'Claude 接口限流（429），稍后再试';
  if (err instanceof Anthropic.BadRequestError) return `Claude 请求无效（400）：${err.message}`;
  if (err instanceof Anthropic.APIUserAbortError) return '请求已取消';
  if (err instanceof Anthropic.APIConnectionTimeoutError) return 'Claude 请求超时';
  if (err instanceof Anthropic.APIConnectionError) return `连不上 Claude 接口：${err.message}`;
  if (err instanceof Anthropic.InternalServerError) return `Claude 服务端错误（${err.status}），稍后再试`;
  if (err instanceof Anthropic.APIError) return `Claude 接口错误（${err.status ?? '?'}）：${err.message}`;
  return err?.message || String(err);
}
