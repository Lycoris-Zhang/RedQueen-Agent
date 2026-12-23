import { loadConfig } from '../src/config.js';
import { createLogger } from '../src/logger.js';

export const silent = createLogger('silent', 'test');

export function testConfig(env = {}) {
  const { config, errors } = loadConfig({
    FEISHU_APP_ID: 'cli_test',
    FEISHU_APP_SECRET: 'secret',
    OWNER_OPEN_ID: 'ou_owner',
    SESSION_FILE: '',
    STREAM_UPDATE_INTERVAL_MS: '100',
    LOG_LEVEL: 'silent',
    ...env,
  });
  if (errors.length) throw new Error(errors.join('; '));
  // 测试绝不能写真实的运行数据（data/jobs.json、data/state.json）
  config.issues.jobsFile = '';
  config.issues.stateFile = '';
  config.cc.stateFile = '';
  config.greatrouter.stateFile = '';
  config.greatrouter.unitStateFile = '';
  return config;
}

/**
 * 假的 Anthropic 客户端：按脚本依次返回 assistant 消息。
 * 每一步是 { content, stop_reason, ... } 或一个 Error（模拟流中断）。
 * calls 里保存每次请求参数的快照（provider 之后会继续往 messages 里追加）。
 */
export function fakeAnthropic(script) {
  const calls = [];
  return {
    calls,
    beta: {
      messages: {
        stream(params, options) {
          calls.push({ params: structuredClone(params), options });
          const step = script.shift();
          if (!step) throw new Error('fakeAnthropic: 脚本已用完');
          const handlers = [];
          return {
            on(event, cb) {
              if (event === 'text') handlers.push(cb);
              return this;
            },
            async finalMessage() {
              if (step instanceof Error) throw step;
              for (const block of step.content) {
                if (block.type === 'text') for (const h of handlers) h(block.text);
              }
              return { model: params.model, usage: { input_tokens: 100, output_tokens: 20 }, ...step };
            },
          };
        },
      },
    },
    models: { retrieve: async (id) => ({ id, display_name: 'Fake' }) },
  };
}

export class FakeFeishu {
  constructor({ failCards = false } = {}) {
    this.failCards = failCards;
    this.cards = [];
    this.replies = [];
    this.updates = [];
    this.settings = [];
    this.messages = new Map(); // 被引用的消息：message_id → { messageType, content, sender }
  }

  async getMessage(id) {
    return this.messages.get(id) || null;
  }

  async getBotInfo() {
    return { open_id: 'ou_bot', app_name: 'RedQueen' };
  }

  async createCard(card) {
    if (this.failCards) throw new Error('no cardkit permission');
    this.cards.push(card);
    return `card_${this.cards.length}`;
  }

  async replyMessage(messageId, payload) {
    this.replies.push({ messageId, ...payload });
    return {};
  }

  async replyText(messageId, text) {
    this.replies.push({ messageId, msgType: 'text', text });
    return {};
  }

  async updateElementContent(cardId, elementId, content, { sequence } = {}) {
    this.updates.push({ cardId, elementId, content, sequence });
    return {};
  }

  async updateCardSettings(cardId, settings) {
    this.settings.push({ cardId, settings });
    return {};
  }

  /** 某张卡片某个元素最后一次写入的内容 */
  last(cardId, elementId) {
    return this.updates.filter((u) => u.cardId === cardId && u.elementId === elementId).at(-1)?.content;
  }
}

let counter = 0;
export function feishuEvent(text, { chatType = 'p2p', user = 'ou_user', mentions, messageType = 'text', chatId = 'oc_chat', parentId } = {}) {
  counter += 1;
  return {
    sender: { sender_id: { open_id: user }, sender_type: 'user' },
    message: {
      message_id: `om_${counter}`,
      chat_id: chatId,
      chat_type: chatType,
      message_type: messageType,
      content: JSON.stringify({ text }),
      mentions,
      parent_id: parentId,
    },
  };
}
