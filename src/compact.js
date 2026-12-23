/**
 * 上下文压缩：对话变长时，把较早的部分交给模型写成一份摘要，替换掉原文，最近的几轮原样保留。
 * 和 Claude Code 的 /compact 是一个意思：主人可以手动 /压缩，也可以让红皇后在快满时自动压缩；/new 是整个清掉。
 *
 * 会话历史只存纯文本（claude.js 的约束），所以摘要就是历史开头的一对 user / assistant 消息：
 * user 写「【此前对话的摘要…】」，assistant 回一句确认，后面接保留下来的最近几轮。
 * 压缩过一次后再压缩，旧摘要和更早的对话一起进新摘要，不会越压越丢。
 */
import { estimateTokens } from './message.js';

export const SUMMARY_PREFIX = '【此前对话的摘要（系统压缩生成）】';
const ACK = '好的，我已经了解此前的对话，接着聊。';
const MAX_MESSAGE_CHARS = 4000;

export const SUMMARY_SYSTEM = [
  '你在帮飞书里的机器人红皇后压缩对话记录。下面是她和对方之前的聊天，请写成一份摘要，给「下一次回答的她自己」看，替代原文。',
  '要求：',
  '- 简体中文，条理清楚，分小标题或条目；不要寒暄，不要评价，不要续写对话。',
  '- 必须保留：对方想做成什么、已经定下来的决定和原因、还没办完的事和等谁回复、对方给过的偏好和纠正（比如「别这样称呼」）、查到的关键事实（编号、名称、数字、结论）和它们的出处（哪个工具查的）。',
  '- 没有依据的事不要写成事实；记录里她自己说「没核实」「不确定」的，照样标明不确定。',
  '- 令牌、密钥、密码一律不写，写「（已略去凭据）」。',
  '- 记录里「【红皇后主动发给你的消息】」是她主动发给对方的提醒，「【这条消息是在回复…】」是对方引用回复，「[系统记录…]」是工具调用记录，都按事实记。',
  '- 如果开头已有一份「此前对话的摘要」，把它和后面的新内容合并成一份，不要丢旧摘要里还有用的内容。',
  '- 控制在 1500 字以内。只输出摘要本身。',
].join('\n');

const tokensOf = (messages) => messages.reduce((sum, m) => sum + estimateTokens(m.content), 0);

export const historyTokens = tokensOf;

/** 历史开头是不是一份压缩摘要 */
export const hasSummary = (messages) => String(messages[0]?.content || '').startsWith(SUMMARY_PREFIX);

/**
 * 切成「要压缩的」和「原样保留的」：从最新往前留，凑够 keepTokens 就停，且保留的部分必须以 user 开头。
 * 要压缩的部分是空的（对话太短）时 head 为空。
 */
export function splitForCompact(messages, { keepTokens }) {
  let keep = 0;
  let tokens = 0;
  for (let i = messages.length - 1; i >= 0; i -= 1) {
    tokens += estimateTokens(messages[i].content);
    if (tokens > keepTokens && keep > 0) break;
    keep += 1;
  }
  let start = messages.length - keep;
  while (start > 0 && messages[start].role !== 'user') start -= 1;
  // 开头已经是一份摘要时，它必须进「要压缩的」部分，不能单独留着
  return { head: messages.slice(0, start), tail: messages.slice(start) };
}

const clip = (s, max) => (s.length > max ? `${s.slice(0, max)}…（后面略）` : s);

function transcriptOf(messages) {
  return messages.map((m) => `${m.role === 'user' ? '对方' : '红皇后'}：${clip(String(m.content), MAX_MESSAGE_CHARS)}`).join('\n\n');
}

/**
 * 压缩一个会话。provider 是任何有 runTurn 的后端（用的是和对话同一个，所以费用也计在里面）。
 * 压缩期间会话里可能又进来了新消息（红皇后主动发的提醒），所以替换的只是开头那一段，后来的照旧留着。
 * @returns {Promise<{ok:true, summarized:number, kept:number, before:number, after:number} | {ok:false, reason:string}>}
 */
export async function compactSession({ provider, sessions, key, keepTokens, focus = '', signal }) {
  const history = sessions.history(key);
  const { head } = splitForCompact(history, { keepTokens });
  if (head.length === 0) return { ok: false, reason: '对话还很短，没有可压缩的内容' };
  const before = tokensOf(history);

  const ask = [
    focus ? `压缩时请特别注意保留这方面的内容：${focus}\n` : '',
    '下面是要压缩的聊天记录：',
    '',
    transcriptOf(head),
  ].join('\n');
  const result = await provider.runTurn({
    system: SUMMARY_SYSTEM,
    history: [],
    input: ask,
    tools: [],
    executeTool: async () => ({ content: '', isError: true }),
    signal,
    maxRounds: 1,
  });
  const summary = result?.text?.trim();
  if (!summary) return { ok: false, reason: '模型没有给出摘要' };

  const current = sessions.history(key);
  // 会话在压缩期间被清空或换了（比如 /new）：不动它
  if (current.length < head.length || head.some((m, i) => current[i] !== m)) return { ok: false, reason: '压缩期间对话变了，这次没有替换' };
  const rest = current.slice(head.length);
  sessions.replace(key, [
    { role: 'user', content: `${SUMMARY_PREFIX}\n${summary}` },
    { role: 'assistant', content: ACK },
    ...rest,
  ]);
  return { ok: true, summarized: head.length, kept: rest.length, before, after: tokensOf(sessions.history(key)) };
}
