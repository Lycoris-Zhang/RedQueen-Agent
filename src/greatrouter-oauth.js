/**
 * GreatRouter 主账户 OAuth 授权（授权码 + PKCE，公开客户端，动态注册）。
 *
 * 平台 2026-12 上了官方接口：账户管理 API（/api/v1）和 MCP（/api/mcp）。
 * 两者都认两种凭据——成员用一把 API key，主账户用 OAuth 访问令牌。管别人的 key（建、调上限、停用）只有主账户能做，
 * 所以红皇后要拿的是主账户的 OAuth 令牌。授权码流程必须在浏览器里登录一次主账户，只能由主人点一下：
 *
 *   1. 红皇后用动态注册（/api/mcp/oauth/register）登记一个公开客户端，记下 client_id；
 *   2. 生成 PKCE 的 code_verifier / code_challenge，拼出授权链接私聊主人；
 *   3. 主人在本机浏览器登录、同意授权，浏览器跳到 http://127.0.0.1:<端口>/gr/oauth?code=…；
 *   4. 红皇后起的本机小服务收下授权码，用 code_verifier 换访问令牌和刷新令牌，存进 data/；
 *   5. 以后访问令牌快过期就用刷新令牌续期，主人不用再管。刷新令牌失效（比如在平台上撤销了授权）才需要重新授权。
 *
 * 授权范围默认覆盖查用量、读 key、建 key、调额度、批量改额度；平台按范围校验，多要没用。
 */
import http from 'node:http';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

const REGISTER_PATH = '/api/mcp/oauth/register';
const AUTHORIZE_PATH = '/api/mcp/oauth/authorize';
const TOKEN_PATH = '/api/mcp/oauth/token';
/** 回调地址固定，重新授权也用同一个，免得平台上留一堆客户端 */
export const CALLBACK_PATH = '/gr/oauth';
/** 平台支持的授权范围（多要也没用，平台按实际勾选的算） */
export const SCOPES = ['usage:read', 'keys:read', 'errors:read', 'catalog:read', 'keys:create', 'keys:manage', 'keys:bulk'];

export class OAuthError extends Error {
  constructor(message, { status, code } = {}) {
    super(message);
    this.status = status;
    this.code = code;
  }
}

/** PKCE：verifier 是 43–128 位的随机串，challenge 是它的 SHA-256（base64url，不带填充）。 */
export function pkcePair(randomBytes = crypto.randomBytes) {
  const verifier = randomBytes(32).toString('base64url');
  const challenge = crypto.createHash('sha256').update(verifier).digest('base64url');
  return { verifier, challenge };
}

const fmtTime = (t) => (t ? new Date(t).toLocaleString('zh-CN', { timeZone: 'Asia/Shanghai', hour12: false }) : '—');

export class GreatRouterOAuth {
  /** { clientId, accessToken, refreshToken, expiresAt, scope, authorizedAt } */
  #state = {};
  /** 正在等的授权：{ verifier, state, server, promise, resolve, reject, timer, url } */
  #pending = null;

  /**
   * opts：{ baseUrl, redirectUri, port, scope, stateFile, timeoutMs, logger, notify, fetch, now }
   * redirectUri 不给就按 port 拼 http://127.0.0.1:<port>/gr/oauth。
   */
  constructor({ baseUrl, port = 18790, redirectUri, scope = SCOPES.join(' '), stateFile = '', timeoutMs = 15 * 60_000, logger, notify, fetch = globalThis.fetch, now = () => Date.now() } = {}) {
    this.baseUrl = String(baseUrl || '').replace(/\/+$/, '');
    this.port = port;
    this.redirectUri = redirectUri || `http://127.0.0.1:${port}${CALLBACK_PATH}`;
    this.scope = scope;
    this.stateFile = stateFile;
    this.timeoutMs = timeoutMs;
    this.log = logger;
    this.notify = notify;
    this.fetchFn = fetch;
    this.now = now;
    this.#load();
  }

  get authorized() {
    return Boolean(this.#state.accessToken || this.#state.refreshToken);
  }

  /** 授权的资源（RFC 8707）：授权、换令牌、续期三处必须一致，平台整串比对本字段 */
  get #resource() {
    return `${this.baseUrl}/api/mcp`;
  }

  /** 授权什么时候拿到的、用的哪个 scope，/gr 状态里显示 */
  get info() {
    return {
      authorizedAt: this.#state.authorizedAt || 0,
      expiresAt: this.#state.expiresAt || 0,
      scope: this.#state.scope || '',
      clientId: this.#state.clientId || '',
    };
  }

  #load() {
    if (!this.stateFile) return;
    try {
      this.#state = JSON.parse(fs.readFileSync(this.stateFile, 'utf8')) || {};
    } catch { /* 第一次运行没有文件 */ }
  }

  #save() {
    if (!this.stateFile) return;
    try {
      fs.mkdirSync(path.dirname(this.stateFile), { recursive: true });
      const tmp = `${this.stateFile}.tmp`;
      fs.writeFileSync(tmp, JSON.stringify(this.#state, null, 2));
      fs.renameSync(tmp, this.stateFile);
    } catch (err) {
      this.log?.warn(`保存 GreatRouter 授权失败：${err.message}`);
    }
  }

  #form(body) {
    return new URLSearchParams(body).toString();
  }

  async #post(pathname, body, asForm = true) {
    let res;
    try {
      res = await this.fetchFn(`${this.baseUrl}${pathname}`, {
        method: 'POST',
        headers: asForm ? { 'Content-Type': 'application/x-www-form-urlencoded', Accept: 'application/json' } : { 'Content-Type': 'application/json', Accept: 'application/json' },
        body: asForm ? this.#form(body) : JSON.stringify(body),
        signal: AbortSignal.timeout(30_000),
      });
    } catch (err) {
      throw new OAuthError(`连不上 GreatRouter：${err.cause?.code || err.message}`);
    }
    const text = await res.text();
    let json = null;
    try { json = JSON.parse(text); } catch { /* 有的接口回纯文本 */ }
    if (!res.ok) {
      const msg = json?.error_description || json?.error || json?.message || text.slice(0, 200) || res.status;
      throw new OAuthError(`GreatRouter 授权失败（${res.status}）：${msg}`, { status: res.status, code: json?.error });
    }
    return json ?? {};
  }

  /** 动态注册一个公开客户端（grant_types 含 refresh_token），只要一次，client_id 存进状态文件。 */
  async register() {
    if (this.#state.clientId) return this.#state.clientId;
    const data = await this.#post(REGISTER_PATH, {
      client_name: 'RedQueen',
      redirect_uris: [this.redirectUri],
      grant_types: ['authorization_code', 'refresh_token'],
      response_types: ['code'],
      token_endpoint_auth_method: 'none',
      scope: this.scope,
    }, false);
    const clientId = data.client_id;
    if (!clientId) throw new OAuthError('GreatRouter 没有返回 client_id');
    this.#state.clientId = clientId;
    if (data.client_secret) this.#state.clientSecret = data.client_secret;
    this.#save();
    this.log?.info('GreatRouter OAuth 客户端已登记');
    return clientId;
  }

  /** 开始授权：注册（如需要）、起本机回调服务、返回给主人点的链接。重复调用会复用正在等的那一次。 */
  async begin() {
    if (this.#pending) return { url: this.#pending.url, startedAt: this.#pending.startedAt };
    const clientId = await this.register();
    const { verifier, challenge } = pkcePair();
    const state = crypto.randomBytes(16).toString('base64url');
    const startedAt = this.now();
    const server = http.createServer();
    let settle = {};
    const promise = new Promise((resolve, reject) => { settle = { resolve, reject }; });
    this.#pending = { verifier, state, server, promise, startedAt, url: '', ...settle };
    const timer = setTimeout(() => this.#fail(new OAuthError(`等了 ${Math.round(this.timeoutMs / 60_000)} 分钟还没完成授权`)), this.timeoutMs);
    timer.unref?.();
    this.#pending.timer = timer;
    server.on('request', (req, res) => this.#onRequest(req, res));
    await new Promise((resolve, reject) => {
      server.once('error', (err) => reject(new OAuthError(`本机回调端口 ${this.port} 起不来：${err.message}`)));
      server.listen(this.port, '127.0.0.1', resolve);
    }).catch((err) => { this.#fail(err); throw err; });

    const q = new URLSearchParams({
      response_type: 'code',
      client_id: clientId,
      redirect_uri: this.redirectUri,
      code_challenge: challenge,
      code_challenge_method: 'S256',
      state,
      scope: this.scope,
      resource: this.#resource,
    });
    const url = `${this.baseUrl}${AUTHORIZE_PATH}?${q}`;
    this.#pending.url = url;
    this.log?.info('GreatRouter 授权链接已生成，等主人在浏览器里登录主账户');
    return { url, startedAt };
  }

  /** 等授权完成（begin 之后调）。成功返回令牌信息，失败抛错。 */
  async waitForCallback() {
    if (!this.#pending) throw new OAuthError('还没有开始授权，先调 begin()');
    return this.#pending.promise;
  }

  #fail(err) {
    if (!this.#pending) return;
    clearTimeout(this.#pending.timer);
    const { resolve, reject, server } = this.#pending;
    try { server.close(); } catch { /* 已经关了 */ }
    this.#pending = null;
    reject?.(err);
  }

  #onRequest(req, res) {
    const url = new URL(req.url, this.redirectUri);
    if (url.pathname !== CALLBACK_PATH) {
      res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
      res.end('not found');
      return;
    }
    const code = url.searchParams.get('code');
    const state = url.searchParams.get('state');
    const denied = url.searchParams.get('error');
    const done = (title, text) => {
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
      res.end(`<!doctype html><meta charset="utf-8"><title>${title}</title><body style="font:16px/1.7 system-ui;padding:48px;max-width:640px;margin:auto"><h2>${title}</h2><p>${text}</p></body>`);
    };
    if (denied) {
      done('授权没有完成', '你在平台上拒绝了授权，或者授权过程出错了。可以关掉这个页面。');
      this.log?.warn(`GreatRouter 授权被拒绝：${denied}`);
      this.#fail(new OAuthError(`主人在平台上拒绝了授权（${denied}）`));
      return;
    }
    if (!code) {
      done('授权没有完成', '回调里没有授权码。可以关掉这个页面，重新发 /gr 授权。');
      this.#fail(new OAuthError('回调里没有授权码'));
      return;
    }
    if (!this.#pending || state !== this.#pending.state) {
      done('授权没有完成', '这次回调对不上正在等的授权（state 不一致），可能是旧的页面。请重新发 /gr 授权。');
      this.#fail(new OAuthError('回调的 state 对不上，可能是旧链接'));
      return;
    }
    const { verifier, server, resolve, reject } = this.#pending;
    const timer = this.#pending.timer;
    this.#pending = null;
    clearTimeout(timer);
    server.close();
    this.#exchange(code, verifier)
      .then((tokens) => {
        done('授权完成', 'GreatRouter 主账户已授权给红皇后，可以关掉这个页面，回到飞书。');
        resolve?.(tokens);
      })
      .catch((err) => {
        done('授权没有完成', `换令牌失败了：${err.message}`);
        this.log?.warn(`GreatRouter 换令牌失败：${err.message}`);
        reject?.(err);
      });
  }

  async #exchange(code, verifier) {
    const body = { grant_type: 'authorization_code', code, redirect_uri: this.redirectUri, client_id: this.#state.clientId, code_verifier: verifier, resource: this.#resource };
    if (this.#state.clientSecret) body.client_secret = this.#state.clientSecret;
    const data = await this.#post(TOKEN_PATH, body);
    return this.#accept(data);
  }

  #accept(data) {
    const accessToken = data.access_token;
    if (!accessToken) throw new OAuthError('GreatRouter 授权成功但没有返回访问令牌');
    const now = this.now();
    this.#state.accessToken = accessToken;
    if (data.refresh_token) this.#state.refreshToken = data.refresh_token;
    this.#state.expiresAt = data.expires_in ? now + Number(data.expires_in) * 1000 : 0;
    this.#state.scope = data.scope || this.#state.scope || this.scope;
    this.#state.authorizedAt = now;
    this.#save();
    this.log?.info(`GreatRouter 主账户已授权（范围 ${this.#state.scope}）`);
    return this.info;
  }

  /** 用刷新令牌续期。平台换刷新令牌时旧的作废，所以要存新的。 */
  async refresh() {
    if (!this.#state.refreshToken) throw new OAuthError('没有刷新令牌，需要重新授权（/gr 授权）');
    const body = { grant_type: 'refresh_token', refresh_token: this.#state.refreshToken, client_id: this.#state.clientId, resource: this.#resource };
    if (this.#state.clientSecret) body.client_secret = this.#state.clientSecret;
    try {
      const data = await this.#post(TOKEN_PATH, body);
      return this.#accept(data);
    } catch (err) {
      if (err.code === 'invalid_grant' || err.status === 400 || err.status === 401) {
        this.#state.accessToken = '';
        this.#state.refreshToken = '';
        this.#state.expiresAt = 0;
        this.#save();
        await this.notify?.('GreatRouter 的授权失效了（可能在平台上撤销了，或者太久没用）。发 /gr 授权 重新授权一次。');
      }
      throw err;
    }
  }

  /** 拿一个能用的访问令牌：快过期（或已过期）就先续期。 */
  async access() {
    if (!this.authorized) throw new OAuthError('还没有授权：发 /gr 授权');
    const exp = this.#state.expiresAt;
    if (this.#state.accessToken && (!exp || exp - this.now() > 60_000)) return this.#state.accessToken;
    if (this.#state.accessToken && exp && exp - this.now() > 0) return this.#state.accessToken;
    await this.refresh();
    return this.#state.accessToken;
  }

  /** 令牌被平台判失效时清掉，下次访问会走刷新。 */
  invalidate() {
    this.#state.accessToken = '';
    this.#state.expiresAt = 0;
    this.#save();
  }

  /** 关掉还在等的回调服务（退出时）。 */
  stop() {
    if (this.#pending) this.#fail(new OAuthError('进程退出，授权中断'));
  }

  statusRows() {
    const { authorizedAt, expiresAt, scope } = this.info;
    if (!this.authorized) return [['主账户授权', '还没授权（/gr 授权）']];
    const left = expiresAt ? `，${fmtTime(expiresAt)} 到期` : '';
    return [['主账户授权', `${fmtTime(authorizedAt)} 授权${left}；范围 ${scope || '—'}`]];
  }
}
