import { test } from 'node:test';
import assert from 'node:assert/strict';
import net from 'node:net';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { GreatRouterOAuth, pkcePair, CALLBACK_PATH } from '../src/greatrouter-oauth.js';

const baseUrl = 'https://gr.example.test';

/** 拿一个当前空闲的端口，避免测试抢端口 */
function freePort() {
  return new Promise((resolve, reject) => {
    const s = net.createServer();
    s.once('error', reject);
    s.listen(0, '127.0.0.1', () => {
      const { port } = s.address();
      s.close(() => resolve(port));
    });
  });
}

/**
 * 假平台：register 回 client_id；token 端点按 grant_type 回令牌。
 * 记下每次请求，测试里查参数。
 */
function fakePlatform({ tokenStatus = 200, tokenBody, requireResource = false } = {}) {
  const calls = [];
  const reply = (status, body) => ({ ok: status < 400, status, text: async () => JSON.stringify(body) });
  const fetch = async (url, init = {}) => {
    const p = new URL(url).pathname;
    const raw = init.body || '';
    const body = init.headers?.['Content-Type'] === 'application/json'
      ? JSON.parse(raw || '{}')
      : Object.fromEntries(new URLSearchParams(String(raw)));
    calls.push({ method: init.method, path: p, body, headers: init.headers });
    if (p === '/api/mcp/oauth/register') return reply(200, { client_id: 'client-abc', client_secret: undefined });
    if (p === '/api/mcp/oauth/token') {
      // 平台按 RFC 8707 / MCP 授权规范校验：授权请求里带了 resource，换令牌也要带同一个
      if (requireResource && body.resource !== `${baseUrl}/api/mcp`) return reply(400, { error: 'invalid_request', error_description: 'Invalid authorization request.' });
      if (tokenStatus >= 400) return reply(tokenStatus, tokenBody || { error: 'invalid_grant', error_description: '授权码过期' });
      if (body.grant_type === 'refresh_token') return reply(200, { access_token: 'refreshed-token', refresh_token: 'refresh-2', expires_in: 3600 });
      return reply(200, { access_token: 'access-1', refresh_token: 'refresh-1', expires_in: 3600, scope: 'keys:read keys:manage' });
    }
    return reply(404, { error: 'not_found' });
  };
  return { fetch, calls };
}

function makeOAuth(port, p, opts = {}) {
  return new GreatRouterOAuth({
    baseUrl,
    port,
    redirectUri: `http://127.0.0.1:${port}${CALLBACK_PATH}`,
    stateFile: opts.stateFile ?? '',
    timeoutMs: 5000,
    fetch: p.fetch,
    ...opts,
  });
}

test('PKCE：verifier 够长，challenge 是它的 SHA-256（base64url）', () => {
  const { verifier, challenge } = pkcePair();
  assert.match(verifier, /^[A-Za-z0-9_-]{43,}$/);
  assert.match(challenge, /^[A-Za-z0-9_-]{43}$/);
  assert.notEqual(challenge, verifier);
  const again = pkcePair();
  assert.notEqual(again.verifier, verifier, '每次都不同');
});

test('授权码流程：注册客户端、拼授权链接、本机回调收授权码、换到令牌并存下来', async () => {
  const port = await freePort();
  const p = fakePlatform({ requireResource: true });
  const stateFile = path.join(os.tmpdir(), `gr-oauth-${process.pid}-${port}.json`);
  const oauth = makeOAuth(port, p, { stateFile });

  const { url } = await oauth.begin();
  const u = new URL(url);
  assert.equal(u.pathname, '/api/mcp/oauth/authorize');
  assert.equal(u.searchParams.get('response_type'), 'code');
  assert.equal(u.searchParams.get('client_id'), 'client-abc');
  assert.equal(u.searchParams.get('code_challenge_method'), 'S256');
  assert.equal(u.searchParams.get('redirect_uri'), `http://127.0.0.1:${port}${CALLBACK_PATH}`);
  assert.match(u.searchParams.get('scope'), /keys:manage/);
  assert.ok(u.searchParams.get('state'));
  assert.equal(p.calls.filter((c) => c.path === '/api/mcp/oauth/register').length, 1);

  const state = u.searchParams.get('state');
  const wait = oauth.waitForCallback();
  const res = await fetch(`${oauth.redirectUri}?code=CODE123&state=${state}`);
  const html = await res.text();
  assert.match(html, /授权完成/);
  const info = await wait;
  assert.equal(info.scope, 'keys:read keys:manage');

  const exchange = p.calls.find((c) => c.path === '/api/mcp/oauth/token');
  assert.equal(exchange.body.grant_type, 'authorization_code');
  assert.equal(exchange.body.code, 'CODE123');
  assert.equal(exchange.body.redirect_uri, oauth.redirectUri);
  assert.ok(exchange.body.code_verifier, '要带 code_verifier');
  // 授权链接里带了 resource，换令牌时要回传同一个，平台才对得上（RFC 8707 / MCP 授权规范）
  assert.equal(u.searchParams.get('resource'), `${baseUrl}/api/mcp`);
  assert.equal(exchange.body.resource, `${baseUrl}/api/mcp`);

  assert.equal(await oauth.access(), 'access-1');
  const saved = JSON.parse(fs.readFileSync(stateFile, 'utf8'));
  assert.equal(saved.accessToken, 'access-1');
  assert.equal(saved.refreshToken, 'refresh-1');
  assert.equal(saved.clientId, 'client-abc');
  fs.rmSync(stateFile, { force: true });
});

test('回调的 state 对不上：这次授权作废，不会拿错授权码去换令牌', async () => {
  const port = await freePort();
  const p = fakePlatform();
  const oauth = makeOAuth(port, p);
  const { url } = await oauth.begin();
  assert.ok(new URL(url).searchParams.get('state'));
  const wait = oauth.waitForCallback();
  wait.catch(() => {}); // 回调会先把 promise 置为 rejected，这里先挂个兜底，免得被判成未处理的拒绝
  const res = await fetch(`${oauth.redirectUri}?code=CODE123&state=wrong-state`);
  assert.match(await res.text(), /没有完成/);
  await assert.rejects(wait, /state/);
  assert.ok(!p.calls.some((c) => c.path === '/api/mcp/oauth/token'), '不该去换令牌');
});

test('平台拒绝授权：报错里说清楚，不卡住', async () => {
  const port = await freePort();
  const p = fakePlatform();
  const oauth = makeOAuth(port, p);
  await oauth.begin();
  const wait = oauth.waitForCallback();
  wait.catch(() => {});
  const res = await fetch(`${oauth.redirectUri}?error=access_denied`);
  assert.match(await res.text(), /没有完成/);
  await assert.rejects(wait, /拒绝/);
});

test('访问令牌过期：用刷新令牌续期，存下新的刷新令牌', async () => {
  const port = await freePort();
  const p = fakePlatform();
  const stateFile = path.join(os.tmpdir(), `gr-oauth-r-${process.pid}-${port}.json`);
  fs.writeFileSync(stateFile, JSON.stringify({ clientId: 'client-abc', accessToken: 'old', refreshToken: 'refresh-1', expiresAt: 1 }));
  const oauth = makeOAuth(port, p, { stateFile });
  assert.equal(oauth.authorized, true);
  assert.equal(await oauth.access(), 'refreshed-token');
  const refresh = p.calls.find((c) => c.path === '/api/mcp/oauth/token');
  assert.equal(refresh.body.grant_type, 'refresh_token');
  assert.equal(refresh.body.refresh_token, 'refresh-1');
  assert.equal(refresh.body.resource, `${baseUrl}/api/mcp`, '续期也要带同一个 resource');
  const saved = JSON.parse(fs.readFileSync(stateFile, 'utf8'));
  assert.equal(saved.refreshToken, 'refresh-2');
  assert.equal(saved.accessToken, 'refreshed-token');
  fs.rmSync(stateFile, { force: true });
});

test('刷新令牌失效：清掉授权、私聊提醒重新授权', async () => {
  const port = await freePort();
  const p = fakePlatform({ tokenStatus: 400, tokenBody: { error: 'invalid_grant' } });
  const stateFile = path.join(os.tmpdir(), `gr-oauth-x-${process.pid}-${port}.json`);
  fs.writeFileSync(stateFile, JSON.stringify({ clientId: 'client-abc', accessToken: '', refreshToken: 'dead', expiresAt: 0 }));
  const told = [];
  const oauth = makeOAuth(port, p, { stateFile, notify: async (t) => told.push(t) });
  await assert.rejects(() => oauth.access(), /授权失败/);
  assert.equal(oauth.authorized, false);
  assert.equal(told.length, 1);
  assert.match(told[0], /重新授权/);
  const saved = JSON.parse(fs.readFileSync(stateFile, 'utf8'));
  assert.equal(saved.refreshToken, '');
  fs.rmSync(stateFile, { force: true });
});

test('还没授权就去取令牌：直接提示先授权', async () => {
  const port = await freePort();
  const oauth = makeOAuth(port, fakePlatform());
  await assert.rejects(() => oauth.access(), /还没有授权/);
});
