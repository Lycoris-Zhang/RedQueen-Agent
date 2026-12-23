/**
 * 飞书卡片 JSON 2.0 构造器。
 * 注意：卡片实体接口只接受 schema 2.0，且流式更新要求 update_multi=true。
 */
import { clipLines, splitLines } from './text.js';
import { commandGroups } from './commands.js';

export const ELEMENT = {
  ANSWER: 'answer',
  STATUS: 'status',
};

const THEME = 'red';

/** 卡片体积上限约 30KB，中文按 3 字节/字估算，留足余量 */
export const MAX_CARD_TEXT = 7000;

export function clampText(text, max = MAX_CARD_TEXT) {
  const s = String(text ?? '');
  if (s.length <= max) return s;
  const clipped = clipLines(s, Math.max(200, max - 80));
  return `${clipped.text}\n\n> 内容过长，已截断（共约 ${clipped.totalLines} 行，显示前 ${clipped.shownLines} 行）。`;
}

/**
 * 长回答拆成多段，每段一张卡片，不丢内容。
 * 多段时在非最后一段末尾标 (i/n)，让读的人知道后面还有。
 */
export function splitAnswer(text, max = MAX_CARD_TEXT - 500) { // 留出分段标记和底部小字的位置
  const parts = splitLines(String(text ?? ''), max);
  if (parts.length === 1) return parts;
  return parts.map((p, i) => (i < parts.length - 1 ? `${p}\n\n> （${i + 1}/${parts.length}，接下一条）` : `${p}\n\n> （${parts.length}/${parts.length}）`));
}

/** 卡片内容不能为空，用空格占位 */
const nonEmpty = (text) => {
  const s = clampText(text);
  return s.trim().length === 0 ? ' ' : s;
};

const printConfig = (printStep, printFrequencyMs) => ({
  print_frequency_ms: { default: printFrequencyMs, android: printFrequencyMs, ios: printFrequencyMs, pc: printFrequencyMs },
  print_step: { default: printStep, android: printStep, ios: printStep, pc: printStep },
  print_strategy: 'fast',
});

/** 回答卡片骨架：正文 + 状态行（流式更新这两个元素） */
export function buildAnswerCard({
  title = 'RedQueen',
  streaming = true,
  printStep = 10,
  printFrequencyMs = 40,
  initialText = '正在思考…',
  summary = '正在生成回答',
} = {}) {
  const card = {
    schema: '2.0',
    config: {
      update_multi: true,
      streaming_mode: Boolean(streaming),
      summary: { content: summary },
    },
    header: { title: { tag: 'plain_text', content: title }, template: THEME },
    body: {
      elements: [
        { tag: 'markdown', element_id: ELEMENT.ANSWER, content: nonEmpty(initialText) },
        { tag: 'markdown', element_id: ELEMENT.STATUS, content: ' ', text_size: 'notation' },
      ],
    },
  };
  if (streaming) card.config.streaming_config = printConfig(printStep, printFrequencyMs);
  return card;
}

export function buildNoticeCard({ title = '提示', content = '', template = 'grey' } = {}) {
  return {
    schema: '2.0',
    config: { update_multi: true },
    header: { title: { tag: 'plain_text', content: title }, template },
    body: { elements: [{ tag: 'markdown', content: nonEmpty(content) }] },
  };
}

export function buildErrorCard({ message, hint } = {}) {
  const lines = ['**出错了**', '', message || '未知错误'];
  if (hint) lines.push('', `> ${hint}`);
  return buildNoticeCard({ title: '⚠️ 请求失败', content: lines.join('\n'), template: 'red' });
}

export function buildHelpCard({ provider = '', tools = [], admin = false } = {}) {
  const lines = [
    '**怎么用**',
    '- 单聊直接发消息；群里 @我',
    '- 斜杠命令秒回、不调用模型',
    '',
  ];
  for (const group of commandGroups({ admin })) {
    lines.push(`**${group.title}**`);
    for (const cmd of group.commands) lines.push(`- \`${cmd.usage}\` ${cmd.desc}`);
    lines.push('');
  }
  if (provider) lines.push(`模型：${provider}`);
  if (tools.length) lines.push(`工具：${tools.join('、')}`);
  return buildNoticeCard({ title: 'RedQueen · 帮助', content: lines.join('\n').trim(), template: THEME });
}

export function buildServiceCard({ rows = [], title = 'RedQueen · 服务状态' } = {}) {
  const content = rows.map(([k, v]) => `- **${k}**：${v}`).join('\n');
  return buildNoticeCard({ title, content, template: THEME });
}

/** 卡片底部的小字：后端、耗时、token、提示 */
export function buildFooter({ provider, elapsedMs, usage, cost, note } = {}) {
  const parts = [];
  if (provider) parts.push(provider);
  if (Number.isFinite(elapsedMs)) parts.push(`${(elapsedMs / 1000).toFixed(1)}s`);
  if (usage) {
    const cached = usage.cacheReadTokens ? `，缓存命中 ${usage.cacheReadTokens}` : '';
    parts.push(`输入 ${usage.inputTokens + usage.cacheReadTokens + usage.cacheWriteTokens} / 输出 ${usage.outputTokens} tokens${cached}`);
  }
  if (Number.isFinite(cost)) parts.push(`约 $${cost < 0.01 ? cost.toFixed(4) : cost.toFixed(3)}`);
  if (note) parts.push(note);
  return parts.join(' · ');
}

export const buildStatus = (text) => (text ? `🔧 ${text}` : ' ');
