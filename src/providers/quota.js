import fs from 'node:fs';
import path from 'node:path';

// Classify provider errors only, never user text or successful replies.
export function isQuotaError(error) {
  const status = Number(error?.status);
  const detail = error?.error?.error ?? error?.error;
  const message = [error?.message ?? error, detail?.message, detail?.type, detail?.code, error?.code]
    .filter(v => typeof v === 'string').join(' ').slice(0, 3000);
  if (error?.name === 'AbortError' || status === 401 || /(?:API Error:\s*401\b|invalid.api.key|authentication_error)/i.test(message)) return false;
  if ([402, 429].includes(status)) return true;
  return /\bAPI Error:\s*(?:402|429)\b|insufficient[ _-](?:balance|credits?|quota|funds)|credit balance is too low|(?:usage|rate|spending)[ _-]limit(?:[ _-](?:error|reached|exceeded|hit))?\b|quota[ _-](?:exceeded|exhausted)|(?:hit|reached) your (?:claude |weekly |session )?limit|(?:额度|余额|配额)(?:已)?(?:不足|耗尽|用尽|用完|超限)/i.test(message);
}

// Both clients use the same Claude billing account.
export class QuotaSwitch {
  constructor(backup, { cooldownMs = 900000, now = Date.now, file, logger } = {}) {
    Object.assign(this, { backup, cooldownMs, now, logger, file, until: 0, mode: 'auto' });
    if (file && fs.existsSync(file)) {
      const mode = fs.readFileSync(file, 'utf8').trim();
      if (['auto', 'claude', 'codex'].includes(mode)) this.mode = mode;
    }
  }
  select(mode) {
    if (!['auto', 'claude', 'codex'].includes(mode)) throw new Error('无效模型模式');
    if (this.file) {
      fs.mkdirSync(path.dirname(this.file), { recursive: true });
      fs.writeFileSync(this.file + '.tmp', mode);
      fs.renameSync(this.file + '.tmp', this.file);
    }
    this.mode = mode;
    this.until = 0;
  }
  get active() { return this.mode === 'codex' || (this.mode === 'auto' && this.now() < this.until); }
  trip() {
    this.until = this.now() + this.cooldownMs;
    this.logger?.warn('Claude 额度或限流错误，切换至 ' + this.backup.label + '，' + this.cooldownMs / 1000 + ' 秒后新请求重试 Claude');
  }
}

export class QuotaProvider {
  constructor(primary, quota) {
    this.primary = primary;
    this.quota = quota;
  }

  get current() { return this.quota.active ? this.quota.backup : this.primary; }
  get name() { return this.current.name; }
  get model() { return this.current.model; }
  get label() {
    if (this.quota.mode !== 'auto') return this.current.label + '（手动固定）';
    return this.quota.active ? this.current.label + '（Claude 额度备用）'
      : this.primary.label + ' · 额度备用 ' + this.quota.backup.label;
  }
  ping() { return this.current.ping(); }

  async runTurn(turn) {
    turn.signal?.throwIfAborted();
    if (!this.quota.active) {
      let usedTool = false;
      try {
        return await this.primary.runTurn({
          ...turn,
          executeTool: turn.executeTool && ((...args) => {
            usedTool = true;
            return turn.executeTool(...args);
          }),
          onToolCall(call) {
            usedTool = true;
            turn.onToolCall?.(call);
          },
        });
      } catch (error) {
        if (this.quota.mode !== 'auto' || turn.signal?.aborted || !isQuotaError(error)) throw error;
        this.quota.trip();
        if (usedTool) {
          throw new Error('Claude 额度不足，本轮已调用工具，未自动重放。请核对结果再继续，下一轮将使用 Codex。');
        }
        turn.onText?.('');
      }
    }
    turn.signal?.throwIfAborted();
    try {
      return await this.quota.backup.runTurn(turn);
    } catch (error) {
      if (turn.signal?.aborted) throw error;
      if (this.quota.mode === 'codex') throw error;
      throw new Error('Claude 额度不足或限流，备用 Codex 也未完成请求：' + error.message, { cause: error });
    }
  }
}
