import { createHash } from 'node:crypto';

// Keep public progress separate from model text, issue bodies and diagnostic logs.
export class IssueProgress {
  constructor({ state, feishu, config, log }) {
    this.state = state;
    this.feishu = feishu;
    this.chat = config.peer?.chatId;
    this.repo = config.github.repo;
    this.log = log;
    this.pending = state.data.issueProgress ??= {};
  }

  report(job, event, message, pr = job.prNumber) {
    if (!this.chat || job.dryRun) return;
    const key = [this.repo, this.chat, job.number, job.createdAt, job.attempts, pr, job.revisions, job.revisionFailures, event].join('/');
    const uuid = 'rq-' + createHash('sha256').update(key).digest('hex').slice(0, 32);
    if (job.progressIds?.includes(uuid)) return;
    const ref = pr ? ' · PR #' + pr : '';
    const link = 'https://github.com/' + this.repo + (pr ? '/pull/' + pr : '/issues/' + job.number);
    this.pending[uuid] = { chat: this.chat, number: job.number, text: '红皇后 · Issue #' + job.number + ref + '\n' + message + '\n' + link };
    this.state.save();
    (job.progressIds ??= []).push(uuid);
    return this.flush();
  }

  async flush() {
    if (!this.chat || this.sending) return;
    this.sending = true;
    try {
      for (const [uuid, entry] of Object.entries(this.pending)) {
        if (entry.chat !== this.chat || this.state.data.assignmentNotices?.[entry.number]) continue;
        await this.feishu.sendMessage('chat_id', this.chat, {
          msgType: 'text', content: { text: entry.text }, remember: false, uuid,
        });
        delete this.pending[uuid];
        this.state.save();
      }
    } catch (err) {
      this.log.warn('Hive progress delivery pending: ' + err.message);
    } finally {
      this.sending = false;
    }
  }
}
