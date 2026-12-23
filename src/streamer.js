import { createLogger } from './logger.js';

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/**
 * 把 LLM 的增量输出节流写入飞书卡片元素。
 * - 同一张卡片的所有写操作共享一条严格递增的 sequence
 * - 只会发送"最新内容"，避免积压与乱序
 */
export class CardStreamer {
  constructor({ feishu, cardId, intervalMs = 350, logger }) {
    this.feishu = feishu;
    this.cardId = cardId;
    this.intervalMs = intervalMs;
    this.log = logger || createLogger('info', 'streamer');

    this.sequence = 0;
    this.pending = new Map(); // elementId -> content
    this.sent = new Map(); // elementId -> 已成功写入的内容
    this.running = false;
    this.failed = false;
    this.closed = false;
  }

  nextSequence() {
    this.sequence += 1;
    return this.sequence;
  }

  push(elementId, content) {
    if (this.closed || this.failed) return;
    this.pending.set(elementId, content);
    if (!this.running) void this.#pump();
  }

  async #pump() {
    this.running = true;
    try {
      while (this.pending.size > 0) {
        const [elementId, content] = this.pending.entries().next().value;
        this.pending.delete(elementId);

        if (this.sent.get(elementId) === content) continue;

        try {
          await this.feishu.updateElementContent(this.cardId, elementId, content, {
            sequence: this.nextSequence(),
          });
          this.sent.set(elementId, content);
        } catch (err) {
          // 单次失败不致命：压缩空白后重试一次，仍失败则降级为仅保留最终内容
          this.log.warn(`卡片更新失败（${elementId}）：${err.message}`);
          if (err.code === 300317 || err.code === 300309 || err.code === 300313) {
            this.failed = true;
            this.pending.clear();
            return;
          }
        }
        await sleep(this.intervalMs);
      }
    } finally {
      this.running = false;
    }
  }

  /** 等待队列排空 */
  async drain() {
    for (let i = 0; i < 240 && (this.running || this.pending.size > 0); i += 1) {
      if (!this.running && this.pending.size > 0) void this.#pump();
      await sleep(50);
    }
  }

  /** 结束流式输出：写入最终内容并关闭 streaming_mode */
  async finalize({ answer, status = ' ', reasoning } = {}) {
    if (this.closed) return answer === undefined || this.sent.get('answer') === answer;
    try {
      if (reasoning !== undefined) this.pending.set('reasoning', reasoning || ' ');
      if (status !== undefined) this.pending.set('status', status);
      if (answer !== undefined) this.pending.set('answer', answer);
      if (this.failed) this.pending.clear();
      else await this.drain();

      // 最终状态再确认一次，避免被节流丢掉
      for (const [elementId, content] of [
        ['answer', answer],
        ['status', status],
      ]) {
        if (this.failed || content === undefined) continue;
        this.pending.set(elementId, content);
      }
      if (!this.failed) await this.drain();

      if (!this.failed && !this.running && this.pending.size === 0) {
        await this.feishu.updateCardSettings(
          this.cardId,
          { config: { streaming_mode: false } },
          { sequence: this.nextSequence() },
        );
      }
    } catch (err) {
      this.log.warn(`收尾卡片失败：${err.message}`);
    } finally {
      this.closed = true;
    }
    return answer === undefined || this.sent.get('answer') === answer;
  }

  /** 异常中断：把错误信息写进正文 */
  async fail(message) {
    return this.finalize({ answer: `⚠️ ${message}`, status: ' ' });
  }
}
