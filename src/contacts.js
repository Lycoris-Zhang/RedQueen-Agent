import fs from 'node:fs';
import path from 'node:path';

/**
 * 私聊设置：
 *   blocked 不主动私聊的人（按姓名）。默认是空的——她可以主动私聊任何人；
 *           被禁止的人连研究单元的 key 也不会发给他。
 *   reply   私聊她时会回复的人（按飞书 open_id）。默认空——别人私聊她一律不回，主人除外。
 * 存在 data/contacts.json，只记 open_id 和姓名，主人用 /私聊 命令维护。
 * 旧版本有一份 dm 允许名单（默认谁都不许发）；改成默认放开后这份名单不再生效，读入时忽略。
 */
export class Contacts {
  #state = { blocked: {}, reply: {} };

  constructor({ stateFile = '', logger } = {}) {
    this.stateFile = stateFile;
    this.log = logger;
    this.#load();
  }

  #load() {
    if (!this.stateFile) return;
    try {
      const saved = JSON.parse(fs.readFileSync(this.stateFile, 'utf8'));
      this.#state = { blocked: saved.blocked || {}, reply: saved.reply || {} };
    } catch {
      // 还没有文件，或文件坏了：按默认处理（能主动私聊，但不回复）
    }
  }

  #save() {
    if (!this.stateFile) return;
    try {
      fs.mkdirSync(path.dirname(this.stateFile), { recursive: true });
      const tmp = `${this.stateFile}.tmp`;
      fs.writeFileSync(tmp, JSON.stringify(this.#state, null, 2));
      fs.renameSync(tmp, this.stateFile);
    } catch (err) {
      this.log?.warn?.(`保存私聊设置失败：${err.message}`);
    }
  }

  /** 能不能主动私聊这个人（按中台给的姓名）：默认能，被禁止的不能 */
  canDm(name) {
    const want = String(name || '').trim();
    if (!want) return false;
    return !Object.values(this.#state.blocked).includes(want);
  }

  /** 这个人的私聊要不要回复（按飞书 open_id）：默认不回 */
  canReply(openId) {
    return Boolean(openId) && Boolean(this.#state.reply[openId]);
  }

  /** 允许回复某人私聊；kind='dm' 时表示恢复主动私聊（从禁止名单里去掉） */
  allow(kind, openId, name) {
    const who = String(name || '').trim();
    if (kind === 'dm') {
      this.unblock(who || String(openId || ''));
      return;
    }
    if (kind !== 'reply') throw new Error(`不认识的名单：${kind}`);
    const id = String(openId || '').trim();
    if (!id) throw new Error('open_id 是空的');
    if (!who) throw new Error('姓名是空的');
    this.#state.reply[id] = who;
    this.#save();
  }

  /** 禁止主动私聊某人（按姓名或 open_id），同时取消对他的回复；返回改了几处 */
  deny(who) {
    const want = String(who || '').trim();
    if (!want) return 0;
    let n = 0;
    for (const [id, name] of Object.entries(this.#state.reply)) {
      if (id === want || name === want) {
        delete this.#state.reply[id];
        // 按编号禁止时也要用姓名记进禁止名单，canDm 是按姓名判断的
        this.#state.blocked[id] = name || want;
        n += 1;
      }
    }
    const known = Object.entries(this.#state.blocked).some(([id, name]) => id === want || name === want);
    if (!known) {
      this.#state.blocked[want] = want;
      n += 1;
    }
    if (n) this.#save();
    return n;
  }

  /** 恢复主动私聊（从禁止名单里删掉），返回删了几条 */
  unblock(who) {
    const want = String(who || '').trim();
    if (!want) return 0;
    let n = 0;
    for (const [id, name] of Object.entries(this.#state.blocked)) {
      if (id === want || name === want) {
        delete this.#state.blocked[id];
        n += 1;
      }
    }
    if (n) this.#save();
    return n;
  }

  /** 设置 → { blocked: [{ open_id, name }], reply: [{ open_id, name }] } */
  list() {
    const rows = (list) => Object.entries(list).map(([open_id, name]) => ({ open_id, name }));
    return { blocked: rows(this.#state.blocked), reply: rows(this.#state.reply) };
  }
}
