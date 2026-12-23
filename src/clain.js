/**
 * 中台 MCP 接口（Streamable HTTP，JSON-RPC）的最小客户端。
 *
 * 令牌代表主人本人：能看主人能看的全部数据，可写令牌还能以主人名义办业务。
 * 这里**写死放行哪些工具**：只有 whoami / list_views / read_view 是只读的；
 * 另外单独开两个写操作——setUnitKey（登记研究单元的 API key）和 callAction（只放行 WRITE_ACTIONS 里的），
 * call_action 的其余操作仍然调不到。
 */
export const READ_ONLY_TOOLS = new Set(['whoami', 'list_views', 'read_view']);
/** 对账要用的写操作：资源岗在中台提交的 key 操作，由红皇后办结 */
export const WRITE_ACTIONS = new Set(['finish_unit_key_op']);

export class ClainMcp {
  constructor({ url, token, fetchImpl = fetch, timeoutMs = 30_000 } = {}) {
    this.url = url;
    this.token = token;
    this.fetch = fetchImpl;
    this.timeoutMs = timeoutMs;
    this.nextId = 1;
  }

  get enabled() {
    return Boolean(this.url && this.token);
  }

  async #rpc(method, params) {
    const res = await this.fetch(this.url, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${this.token}`,
        'Content-Type': 'application/json',
        Accept: 'application/json, text/event-stream',
      },
      body: JSON.stringify({ jsonrpc: '2.0', id: this.nextId++, method, params }),
      signal: AbortSignal.timeout(this.timeoutMs),
    });
    const text = await res.text();
    if (!res.ok) throw new Error(`中台接口返回 ${res.status}${res.status === 401 ? '（令牌无效或已停用）' : ''}：${text.slice(0, 200)}`);
    // 服务端可能用 SSE 回包：取最后一条 data
    const body = /^\s*(event:|data:)/.test(text)
      ? text.split('\n').filter((l) => l.startsWith('data:')).map((l) => l.slice(5).trim()).filter(Boolean).at(-1) || '{}'
      : text;
    const msg = JSON.parse(body);
    if (msg.error) throw new Error(`中台接口错误：${msg.error.message || JSON.stringify(msg.error)}`);
    return msg.result;
  }

  /** 调一个只读工具，返回工具输出的文本（通常是 JSON 字符串） */
  async call(name, args = {}) {
    if (!READ_ONLY_TOOLS.has(name)) throw new Error(`${name} 不是只读工具，不允许调用`);
    const read = () => this.#rpc('tools/call', { name, arguments: args });
    const result = await (this.work ? this.work.read(read) : read());
    const text = (result?.content || []).filter((c) => c.type === 'text').map((c) => c.text).join('\n');
    if (result?.isError) throw new Error(text || '中台返回错误');
    return text;
  }

  /**
   * 登记研究单元的 API key（写操作，只用得到这一处）：中台加密保存，返回研究单元负责人的飞书编号。
   * 中台还没上线这个工具时，服务端会回「没有这个工具」，调用方据此退回让主人手工保存。
   */
  async setUnitKey(project, key, hint, keyId) {
    const args = { project, key };
    if (hint) args.hint = hint;
    if (keyId) args.key_id = String(keyId);
    const result = await this.#rpc('tools/call', { name: 'set_unit_key', arguments: args });
    const text = (result?.content || []).filter((c) => c.type === 'text').map((c) => c.text).join('\n');
    if (result?.isError) throw new Error(text || '中台返回错误');
    try { return JSON.parse(text); } catch { return { ok: true }; }
  }

  /**
   * 调一个允许的写操作（目前只有 finish_unit_key_op：办结资源岗提交的新建或删除 key）。
   * 不在这张表里的操作一律拒绝，不跟对话里的工具走。
   */
  async reportApiHeartbeat(note) {
    const result = await this.#rpc('tools/call', { name: 'call_action', arguments: {
      action: 'sync_heartbeat', args: { name: 'apikey', note: String(note).slice(0, 200) },
    } });
    if (!result?.content?.length || result.isError) throw new Error(result?.content?.[0]?.text || 'API heartbeat rejected');
  }

  async callAction(name, args = {}) {
    if (!WRITE_ACTIONS.has(name)) throw new Error(`${name} 不是对账允许的操作`);
    const result = await this.#rpc('tools/call', { name: 'call_action', arguments: { action: name, args } });
    const text = (result?.content || []).filter((c) => c.type === 'text').map((c) => c.text).join('\n');
    if (result?.isError) throw new Error(text || '中台返回错误');
    try { return JSON.parse(text); } catch { return { ok: true }; }
  }
}
