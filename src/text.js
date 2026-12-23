/**
 * 文本截断工具：按**整行**切，绝不把一行切一半。
 * 之前用 slice(0, 4000) 会把长标识符切成半截，
 * 看起来像数据本身就是这样，实际上是被截断的。
 */

export function countNewlines(text) {
  const s = String(text ?? '');
  let n = 0;
  for (let i = 0; i < s.length; i += 1) if (s.charCodeAt(i) === 10) n += 1;
  return n;
}

export function countLines(text) {
  const s = String(text ?? '');
  if (!s) return 0;
  return countNewlines(s) + (s.endsWith('\n') ? 0 : 1);
}

/**
 * @returns {{text:string, truncated:boolean, totalLines:number, shownLines:number}}
 */
export function clipLines(text, max = 6000) {
  const s = String(text ?? '');
  const limit = Number(max) > 0 ? Number(max) : 6000;
  if (s.length <= limit) {
    const n = countLines(s);
    return { text: s, truncated: false, totalLines: n, shownLines: n };
  }
  const cut = s.lastIndexOf('\n', limit);
  const head = cut > limit * 0.5 ? s.slice(0, cut) : s.slice(0, limit);
  return { text: head, truncated: true, totalLines: countLines(s), shownLines: countLines(head) };
}

/**
 * 把长文本按整行切成多段，每段不超过 max 字，内容一个字都不丢。
 * - 优先在空行、其次在换行处断；单行超长才硬切
 * - 断在 ``` 代码块中间时，上一段补一个收尾围栏，下一段重新开头，保证每段 markdown 都是完整的
 */
export function splitLines(text, max = 6000) {
  const s = String(text ?? '');
  const limit = Math.max(200, Math.floor(Number(max)) || 6000);
  if (s.length <= limit) return [s];

  const FENCE = '```';
  const chunks = [];
  let rest = s;
  let reopen = ''; // 上一段断在代码块里时，本段开头要补的围栏（含语言标记）
  while (rest.length > 0) {
    const prefix = reopen;
    // 给可能补的收尾围栏留位置
    const room = limit - prefix.length - FENCE.length - 1;
    if (prefix.length + rest.length <= limit) {
      chunks.push(prefix + rest);
      break;
    }
    let cut = rest.lastIndexOf('\n\n', room);
    if (cut < room * 0.5) cut = rest.lastIndexOf('\n', room);
    if (cut < room * 0.5) cut = room;
    // Keep a surrogate pair together at a hard boundary.
    if (/^[\uD800-\uDBFF]$/.test(rest[cut - 1])) cut--;
    let head = rest.slice(0, cut);
    rest = rest.slice(cut).replace(/^\n+/, '');

    // 数这一段里围栏开合了几次，判断是否断在代码块里
    const body = prefix + head;
    let open = '';
    for (const line of body.split('\n')) {
      const m = /^\s*```(.*)$/.exec(line);
      if (!m) continue;
      open = open ? '' : FENCE + (/^[\w+.-]{1,48}$/.test(m[1].trim()) ? m[1].trim() : '');
    }
    if (open) {
      head = `${body}\n${FENCE}`;
      reopen = `${open}\n`;
    } else {
      head = body;
      reopen = '';
    }
    chunks.push(head);
  }
  return chunks;
}

/**
 * 用方块字符表示使用率：`██████░░░░`。
 * 等宽字体里一眼能看出快满了没有，比纯数字直观。
 */
export function usageBar(percent, width = 10) {
  const p = Math.max(0, Math.min(100, Number(percent) || 0));
  const total = Math.max(1, Math.min(40, Number(width) || 10));
  const filled = Math.round((p / 100) * total);
  return '█'.repeat(filled) + '░'.repeat(total - filled);
}

/**
 * Markdown 表格（飞书卡片里超过 5 行会自动分页）。
 * 放在 text.js 里是为了避免 monitor → render → monitor 的循环依赖：
 * text.js 不 import 任何东西，谁都能用。
 */
export function mdTable(headers, rows) {
  const cell = (value) =>
    String(value ?? '')
      .replace(/\|/g, '\\|')
      .replace(/\r?\n/g, ' ')
      .trim();
  const head = `| ${headers.map(cell).join(' | ')} |`;
  const separator = `| ${headers.map(() => '---').join(' | ')} |`;
  return [head, separator, ...rows.map((row) => `| ${row.map(cell).join(' | ')} |`)].join('\n');
}

