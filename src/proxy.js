import http from 'node:http';

/** 飞书是国内服务，永远直连；本机地址也不走代理 */
export const DIRECT_HOSTS = [
  'feishu.cn', '.feishu.cn', 'feishucdn.com', '.feishucdn.com',
  'larksuite.com', '.larksuite.com', 'localhost', '127.0.0.1', '::1',
];

const read = (env, name) => env[name] || env[name.toLowerCase()] || '';

/**
 * Node 自带的 fetch 不走系统代理（Clash 等），而 Claude SDK 用的就是 fetch。
 * 国内直连 api.anthropic.com 会被拒（403），所以 .env 里配了 HTTPS_PROXY 时
 * 在这里打开 Node 的内置代理支持：Claude、GitHub 走代理，飞书域名自动加入 NO_PROXY 直连。
 *
 * 必须在 loadDotEnv() 之后、发出任何请求之前调用。
 * @returns {null | {proxy: string, noProxy: string}}
 */
export function applyProxyFromEnv(env = process.env) {
  const proxy = read(env, 'HTTPS_PROXY') || read(env, 'HTTP_PROXY');
  if (!proxy) return null;
  try {
    new URL(proxy);
  } catch {
    throw new Error(`HTTPS_PROXY 不是合法的地址：${proxy}（例如 http://127.0.0.1:7897）`);
  }
  const existing = read(env, 'NO_PROXY').split(',').map((s) => s.trim()).filter(Boolean);
  const noProxy = [...new Set([...existing, ...DIRECT_HOSTS])].join(',');
  env.NO_PROXY = noProxy;
  env.no_proxy = noProxy;
  env.HTTPS_PROXY = proxy; // 只配了 HTTP_PROXY 或小写形式时也统一成一种写法
  http.setGlobalProxyFromEnv(env);
  return { proxy, noProxy };
}

/** 日志里显示代理地址时去掉账号密码 */
export function redactProxy(proxy) {
  try {
    const url = new URL(proxy);
    if (url.username || url.password) {
      url.username = '***';
      url.password = '';
    }
    return url.toString().replace(/\/$/, '');
  } catch {
    return '（无效地址）';
  }
}
