/**
 * GitHub REST 的最小封装：读 issue、认领评论、fork、开 PR。
 * 没配 GITHUB_TOKEN 时按匿名访问（公开仓库可读，限额 60 次/小时），写操作都会失败。
 */
export class GitHubError extends Error {
  constructor(message, { status, path } = {}) {
    super(message);
    this.name = 'GitHubError';
    this.status = status;
    this.path = path;
  }
}

export class GitHubClient {
  constructor({ repo, token = '', apiUrl = 'https://api.github.com', fetchImpl = fetch } = {}) {
    if (!/^[\w.-]+\/[\w.-]+$/.test(String(repo || ''))) throw new Error(`GITHUB_REPO 格式应为 owner/name：${repo}`);
    this.repo = repo;
    this.token = token;
    this.apiUrl = apiUrl;
    this.fetch = fetchImpl;
  }

  async request(method, path, { query, body, timeoutMs = 20_000 } = {}) {
    const url = new URL(`${this.apiUrl}${path}`);
    for (const [k, v] of Object.entries(query || {})) {
      if (v !== undefined && v !== null && v !== '') url.searchParams.set(k, String(v));
    }
    const headers = {
      Accept: 'application/vnd.github+json',
      'X-GitHub-Api-Version': '2022-11-28',
      'User-Agent': 'redqueen-agent',
    };
    if (this.token) headers.Authorization = `Bearer ${this.token}`;
    if (body !== undefined) headers['Content-Type'] = 'application/json';

    let res;
    try {
      res = await this.fetch(url, {
        method,
        headers,
        body: body === undefined ? undefined : JSON.stringify(body),
        signal: AbortSignal.timeout(timeoutMs),
      });
    } catch (err) {
      throw new GitHubError(`请求 GitHub 失败（${method} ${path}）：${err.message}`, { path, status: 0 });
    }
    const text = await res.text();
    let json = null;
    try {
      json = text ? JSON.parse(text) : null;
    } catch {
      /* 非 JSON 响应，下面按状态码报错 */
    }
    if (!res.ok) {
      const hint = res.status === 403 || res.status === 429
        ? (this.token ? '（可能触发了限流）' : '（匿名访问限额 60 次/小时，建议配置 GITHUB_TOKEN）')
        : '';
      throw new GitHubError(
        `GitHub 接口错误：${method} ${path} → ${res.status} ${json?.message || text.slice(0, 200)}${hint}`,
        { status: res.status, path },
      );
    }
    return json;
  }

  /** 列 issue（GitHub 的 issues 接口会混入 PR，这里过滤掉） */
  async listIssues({ state = 'open', labels, assignee, limit = 20 } = {}) {
    const perPage = Math.min(100, Math.max(1, limit));
    const items = await this.request('GET', `/repos/${this.repo}/issues`, {
      query: { state, labels, assignee, per_page: perPage, sort: 'updated', direction: 'desc' },
    });
    return (items || []).filter((item) => !item.pull_request).slice(0, limit).map(summarizeIssue);
  }

  /** token 对应的账号（缓存）：认领评论、提交作者、fork 都用它 */
  async me() {
    if (!this.token) throw new GitHubError('没有配置 GITHUB_TOKEN', { status: 401, path: '/user' });
    this._me ||= this.request('GET', '/user').catch((err) => {
      this._me = null;
      throw err;
    });
    return this._me;
  }

  async reservedMigrations(base, branch) {
    const list = async (route, query) => {
      const all=[];
      for(let page=1;page<=30;page++){
        const rows=await this.request('GET','/repos/'+this.repo+route,{query:{...query,per_page:100,page}});
        all.push(...rows);
        if(rows.length<100) return all;
      }
      throw Error('Incomplete PR listing');
    };
    const pulls=(await list('/pulls',{state:'open',base})).filter(p=>
      !(p.head?.ref===branch && p.head?.repo?.full_name===this.repo));
    const names=new Set();
    for(let i=0;i<pulls.length;i+=4){
      await Promise.all(pulls.slice(i,i+4).map(async p=>{
        for(const f of await list('/pulls/'+p.number+'/files',{})){
          const m=/^supabase\/migrations\/(\d{4}_[^/]+\.sql)$/.exec(f.filename);
          if(m && ['added','renamed'].includes(f.status)) names.add(m[1]);
        }
      }));
    }
    return [...names];
  }

  async getRepo(fullName = this.repo) {
    return this.request('GET', `/repos/${fullName}`);
  }

  /** 全部评论（最多 300 条，按时间正序） */
  async listComments(number) {
    const out = [];
    for (let page = 1; page <= 3; page += 1) {
      const list = await this.request('GET', `/repos/${this.repo}/issues/${number}/comments`, { query: { per_page: 100, page } });
      out.push(...(list || []));
      if (!list || list.length < 100) break;
    }
    return out.map((c) => ({ author: c.user?.login || '', createdAt: c.created_at, body: c.body || '', url: c.html_url }));
  }

  async createComment(number, body) {
    const res = await this.request('POST', `/repos/${this.repo}/issues/${number}/comments`, { body: { body } });
    return { url: res?.html_url || '', id: res?.id };
  }

  /**
   * 确保 token 账号下有上游仓库的 fork，返回 fork 的 full_name。
   * fork 是异步创建的，轮询到可读为止。
   */
  async ensureFork({ waitMs = 60_000 } = {}) {
    const res = await this.request('POST', `/repos/${this.repo}/forks`, { body: { default_branch_only: false } });
    const fullName = res?.full_name;
    if (!fullName) throw new GitHubError('创建 fork 没有返回仓库名', { path: 'forks' });
    const deadline = Date.now() + waitMs;
    for (;;) {
      try {
        await this.getRepo(fullName);
        return fullName;
      } catch (err) {
        if (Date.now() > deadline) throw err;
        await new Promise((r) => setTimeout(r, 3000));
      }
    }
  }

  /** head 形如 owner:branch */
  async findOpenPull(head) {
    const list = await this.request('GET', `/repos/${this.repo}/pulls`, { query: { head, state: 'open', per_page: 5 } });
    const pr = (list || [])[0];
    return pr ? { number: pr.number, url: pr.html_url } : null;
  }

  async createPull({ title, body, head, base }) {
    const pr = await this.request('POST', `/repos/${this.repo}/pulls`, {
      body: { title, body, head, base, maintainer_can_modify: true },
    });
    return { number: pr.number, url: pr.html_url };
  }

  /** PR 的状态：是否合并、是否有冲突（mergeable_state=dirty） */
  async assignmentInfo(number, login) {
    const events = [];
    for (let page = 1; ; page++) {
      const batch = await this.request('GET', '/repos/' + this.repo + '/issues/' + number + '/timeline', { query: { per_page: 100, page } });
      events.push(...batch);
      if (batch.length < 100) break;
    }
    const assigned = events.findLast(e => e.event === 'assigned' && e.assignee?.login === login);
    if (!assigned) return null;
    const linked = events.map(e => e.source?.issue).filter(i => i?.pull_request &&
      i.repository_url?.endsWith('/repos/' + this.repo) &&
      (i.state === 'open' || i.pull_request.merged_at) &&
      new RegExp('\\b(?:close[sd]?|fix(?:es|ed)?|resolve[sd]?)\\s+#' + number + '\\b', 'i').test(i.body));
    const pulls = [...new Map(linked.map(i => [i.number, {
      number: i.number, author: i.user?.login, merged: Boolean(i.pull_request.merged_at),
    }])).values()];
    const claims = new Set();
    for (const e of events) {
      if (e.event !== 'commented' || !e.user?.login) continue;
      if (/^\s*(认领撤回|撤回认领)/.test(e.body)) claims.delete(e.user.login);
      else if (/^\s*认领/.test(e.body)) claims.add(e.user.login);
    }
    claims.delete(login);
    return { at: assigned.created_at, covered: pulls.map(p => p.number), pulls, claims: [...claims] };
  }

  async checkSummary(sha) {
    const result = await this.request('GET', '/repos/' + this.repo + '/commits/' + sha + '/check-runs',
      { query: { filter: 'latest', per_page: 100 } });
    const failures = result.check_runs.filter(c => ['failure', 'timed_out', 'startup_failure'].includes(c.conclusion))
      .map(c => [c.name, c.conclusion, c.output?.title, c.output?.summary, c.output?.text].filter(Boolean).join(' ').slice(0, 2500));
    const count = result.check_runs.length;
    const passed = count > 0 && count === result.total_count && result.check_runs.every(c => c.conclusion === 'success');
    return { failures, passed, count };
  }

  async getPull(number) {
    const pr = await this.request('GET', `/repos/${this.repo}/pulls/${number}`);
    return {
      number: pr.number,
      url: pr.html_url,
      state: pr.state,
      merged: Boolean(pr.merged || pr.merged_at),
      mergeableState: pr.mergeable_state || 'unknown',
      headSha: pr.head?.sha || '',
      headRef: pr.head?.ref || '',
      headRepo: pr.head?.repo?.full_name || '',
      author: pr.user?.login || '',
      title: pr.title || '',
    };
  }

  /**
   * PR 上 since 之后、不是 exclude 写的意见：审核结论、行内评论、对话区评论，按时间排序。
   * 只有「批准」且没写字的审核不算意见。
   */
  async pullFeedback(number, { since = '', exclude = '' } = {}) {
    const [reviews, inline, convo] = await Promise.all([
      this.request('GET', `/repos/${this.repo}/pulls/${number}/reviews`, { query: { per_page: 100 } }),
      this.request('GET', `/repos/${this.repo}/pulls/${number}/comments`, { query: { per_page: 100 } }),
      this.listComments(number),
    ]);
    const items = [
      ...(reviews || []).map((r) => ({ kind: `审核（${r.state}）`, author: r.user?.login || '', at: r.submitted_at || '', body: r.body || '', state: r.state })),
      ...(inline || []).map((c) => ({ kind: '行内评论', author: c.user?.login || '', at: c.created_at || '', body: c.body || '', path: c.path, line: c.line ?? c.original_line })),
      ...convo.map((c) => ({ kind: '评论', author: c.author, at: c.createdAt || '', body: c.body })),
    ];
    const self = String(exclude).toLowerCase();
    return items
      .filter((i) => i.at && (!since || i.at > since) && i.author.toLowerCase() !== self)
      .filter((i) => i.body.trim() || i.state === 'CHANGES_REQUESTED')
      .map((i) => ({ ...i, body: clip(i.body, 3000) }))
      .sort((a, b) => a.at.localeCompare(b.at));
  }

  async getIssue(number, { comments = 10 } = {}) {
    const issue = await this.request('GET', `/repos/${this.repo}/issues/${number}`);
    let recent = [];
    if (comments > 0 && issue.comments > 0) {
      // 取最后一页的评论：先算出总数再翻到末尾，避免只看到最早的几条
      const perPage = Math.min(100, comments);
      const page = Math.max(1, Math.ceil(issue.comments / perPage));
      const list = await this.request('GET', `/repos/${this.repo}/issues/${number}/comments`, {
        query: { per_page: perPage, page },
      });
      recent = (list || []).slice(-comments).map((c) => ({
        author: c.user?.login || '',
        createdAt: c.created_at,
        body: clip(c.body, 2000),
      }));
    }
    return {
      ...summarizeIssue(issue),
      isPullRequest: Boolean(issue.pull_request),
      body: clip(issue.body, 8000),
      totalComments: issue.comments,
      recentComments: recent,
    };
  }
}

function summarizeIssue(issue) {
  return {
    number: issue.number,
    title: issue.title,
    state: issue.state,
    author: issue.user?.login || '',
    labels: (issue.labels || []).map((l) => (typeof l === 'string' ? l : l.name)),
    assignees: (issue.assignees || []).map((a) => a.login),
    comments: issue.comments,
    createdAt: issue.created_at,
    updatedAt: issue.updated_at,
    url: issue.html_url,
  };
}

function clip(text, max) {
  const s = String(text ?? '');
  return s.length > max ? `${s.slice(0, max)}\n…（已截断，原文 ${s.length} 字）` : s;
}
