/**
 * 飞书消息事件的纯函数：提取文本、判断是否该响应、上下文预算。
 * 不依赖任何状态，方便单测。
 */

/** 去掉飞书文本消息里的 @ 占位符 */
export function stripMentionKeys(text) {
  return String(text || '')
    .replace(/@_user_\d+/g, ' ')
    .replace(/[ \t]{2,}/g, ' ')
    .trim();
}

/** 把富文本 post 的嵌套结构拍平成纯文本 */
export function flattenPost(post) {
  const lines = [];
  if (post?.title) lines.push(String(post.title));
  for (const block of Array.isArray(post?.content) ? post.content : []) {
    const pieces = [];
    for (const node of Array.isArray(block) ? block : []) {
      switch (node?.tag) {
        case 'text':
          pieces.push(node.text || '');
          break;
        case 'at':
          pieces.push(`@${node.user_name || node.user_id || ''}`);
          break;
        case 'a':
          pieces.push(`${node.text || ''}${node.href ? ` (${node.href})` : ''}`);
          break;
        case 'img':
          pieces.push('[图片]');
          break;
        case 'code_block':
          pieces.push(`\n\`\`\`\n${node.text || ''}\n\`\`\`\n`);
          break;
        default:
          if (node?.text) pieces.push(node.text);
      }
    }
    const line = pieces.join('').trim();
    if (line) lines.push(line);
  }
  return stripMentionKeys(lines.join('\n'));
}

/** 从事件 message 中提取可读文本 → { text, supported } */
export function extractMessageText(message) {
  if (!message) return { text: '', supported: false };
  let content = {};
  try {
    content = message.content ? JSON.parse(message.content) : {};
  } catch {
    return { text: '', supported: false };
  }
  if (message.message_type === 'text') return { text: stripMentionKeys(content.text || ''), supported: true };
  if (message.message_type === 'post') return { text: flattenPost(content), supported: true };
  return { text: '', supported: false };
}

export function isBotMentioned(message, bot = {}) {
  const mentions = message?.mentions;
  if (!Array.isArray(mentions) || mentions.length === 0) return false;
  return mentions.some((m) => {
    const openId = m?.id?.open_id;
    if (bot.open_id && openId) return openId === bot.open_id;
    if (m?.mentioned_type === 'bot') return true;
    return Boolean(bot.app_name && m?.name === bot.app_name);
  });
}

/** 是否需要响应这条消息。replyPrivate：别人私聊要不要回（不传时沿用旧行为，私聊都回） */
export function shouldRespond({ message, sender, bot, config, replyPrivate }) {
  if (!message || !sender) return false;
  if (sender.sender_type === 'bot' || sender.sender_type === 'app') return false;
  if (config.allowedChatIds?.length > 0 && !config.allowedChatIds.includes(message.chat_id)) return false;
  if (message.chat_type === 'p2p') {
    // 主人永远回；其他人默认不回，只有私聊名单里允许的才回
    const openId = sender.sender_id?.open_id || '';
    if (config.ownerOpenId && openId === config.ownerOpenId) return true;
    return replyPrivate ? Boolean(replyPrivate(openId)) : true;
  }
  if (message.chat_type === 'group') return !config.groupRequireMention || isBotMentioned(message, bot);
  return false;
}

/** 会话键：单聊按会话；群聊按「群 + 人」，避免多人共用一份上下文 */
export function sessionKeyOf(message, userOpenId) {
  return message.chat_type === 'group' ? `${message.chat_id}:${userOpenId}` : message.chat_id;
}

/**
 * 粗估 token：中日韩字符约 1 token/字，其余约 4 字符/token。
 * 只用来做上下文预算，不追求精确。
 */
export function estimateTokens(text) {
  const s = String(text ?? '');
  let cjk = 0;
  for (const ch of s) if (/[\u3000-\u9fff\uac00-\ud7af\uff00-\uffef]/.test(ch)) cjk += 1;
  return cjk + Math.ceil((s.length - cjk) / 4);
}

/**
 * 历史超预算时从最老的开始丢，一次丢约 10%，按整条丢、不切半条；
 * 丢完保证历史以 user 开头（模型需要知道每条回答是在回应什么）。
 * @returns {{messages: object[], dropped: number, tokens: number}}
 */
export function fitHistory(history = [], { budget = 60_000, trimRatio = 0.1 } = {}) {
  const messages = [...history];
  let tokens = messages.reduce((sum, m) => sum + estimateTokens(m.content), 0);
  let dropped = 0;
  while (tokens > budget && messages.length > 0) {
    const batch = Math.max(1, Math.floor(messages.length * trimRatio));
    for (const m of messages.splice(0, batch)) tokens -= estimateTokens(m.content);
    dropped += batch;
    while (messages.length > 0 && messages[0].role !== 'user') {
      tokens -= estimateTokens(messages.shift().content);
      dropped += 1;
    }
  }
  return { messages, dropped, tokens };
}
