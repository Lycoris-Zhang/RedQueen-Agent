import { ClaudeProvider, describeClaudeError } from './claude.js';
import { CodexProvider } from './codex.js';
import { QuotaProvider, QuotaSwitch } from './quota.js';

/**
 * 模型后端的统一接口：
 *   name / label
 *   ping() → 校验凭据与模型
 *   runTurn({ system, history, input, tools, executeTool, onText, onToolCall, signal })
 *     → { text, usage, toolCalls, model, stopReason, refusal?, truncated? }
 */
export function createProvider(config, { logger, modeFile } = {}) {
  if (config.provider === 'codex') {
    return new CodexProvider({ ...config.codex, maxToolRounds: config.maxToolRounds, logger: logger?.child('codex') });
  }
  const { model, effort, maxTokens, fallbacks, timeoutMs, baseUrl, apiKey, authToken } = config.claude;
  const primary = new ClaudeProvider({
    model, effort, maxTokens, fallbacks, timeoutMs, baseUrl, apiKey, authToken,
    maxToolRounds: config.maxToolRounds,
    logger: logger?.child('claude'),
  });
  if (!config.codex?.quotaFallback) return primary;
  const backup = new CodexProvider({ ...config.codex, maxToolRounds: config.maxToolRounds, logger: logger?.child('codex') });
  return new QuotaProvider(primary, new QuotaSwitch(backup, { file: modeFile, cooldownMs: config.codex.cooldownMs, logger }));
}

/** Claude 的类型化异常有专门的翻译；其他后端的错误直接用 message */
export const describeProviderError = describeClaudeError;

export { ClaudeProvider, CodexProvider };
