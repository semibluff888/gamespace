/**
 * 访问与投票数据库（Node 自带的 SQLite，不装任何依赖，需要 Node ≥ 22.13）。
 *   visitor  每个浏览器一行：标识的哈希、首次 / 最近一次来访、累计来访次数
 *   day      每天一行（北京时间）：人次、新访客
 *   vote     每个浏览器对每个作品一行：1 赞、-1 踩、0 已取消
 * 不保存 IP，也不保存浏览器标识的原文。
 */
import fs from 'node:fs';
import path from 'node:path';
import { createHash } from 'node:crypto';

// 部分 Node 版本会为自带的 SQLite 打印一行「实验功能」提示，只挡掉这一句
const emitWarning = process.emitWarning;
process.emitWarning = (w, ...rest) => (/SQLite/.test(w?.message ?? w) ? undefined : emitWarning.call(process, w, ...rest));
const { DatabaseSync } = await import('node:sqlite');
process.emitWarning = emitWarning;

/** 同一个浏览器隔这么久再来，才算新的一次访问 */
export const VISIT_GAP = 30 * 60 * 1000;

const sha = (s) => createHash('sha256').update(s).digest('hex');
/** 北京时间的日期 YYYY-MM-DD */
export const dayOf = (t) => new Date(t + 8 * 3600e3).toISOString().slice(0, 10);

export class Store {
  constructor(file = ':memory:', { now = Date.now } = {}) {
    this.now = now;
    if (file !== ':memory:') fs.mkdirSync(path.dirname(path.resolve(file)), { recursive: true });
    const db = (this.db = new DatabaseSync(file));
    db.exec('PRAGMA busy_timeout = 5000; PRAGMA synchronous = NORMAL;');
    if (file !== ':memory:') db.exec('PRAGMA journal_mode = WAL;');
    const version = db.prepare('PRAGMA user_version').get().user_version;
    if (version > 1) throw new Error(`数据库是更新的版本（${version}），请用对应版本的程序打开`);
    if (!version) {
      db.exec(`BEGIN IMMEDIATE;
        CREATE TABLE visitor (key TEXT PRIMARY KEY, first INTEGER NOT NULL, last INTEGER NOT NULL, visits INTEGER NOT NULL) WITHOUT ROWID;
        CREATE TABLE day (d TEXT PRIMARY KEY, visits INTEGER NOT NULL DEFAULT 0, fresh INTEGER NOT NULL DEFAULT 0) WITHOUT ROWID;
        CREATE TABLE vote (game TEXT NOT NULL, key TEXT NOT NULL, v INTEGER NOT NULL CHECK (v IN (-1, 0, 1)), at INTEGER NOT NULL, PRIMARY KEY (game, key)) WITHOUT ROWID;
        CREATE INDEX vote_key ON vote (key);
        PRAGMA user_version = 1; COMMIT;`);
    }
    const q = (sql) => db.prepare(sql);
    this.q = {
      find: q('SELECT last FROM visitor WHERE key = ?'),
      join: q('INSERT INTO visitor (key, first, last, visits) VALUES (?, ?, ?, 1)'),
      seen: q('UPDATE visitor SET last = ?, visits = visits + ? WHERE key = ?'),
      day: q('INSERT INTO day (d, visits, fresh) VALUES (?, 1, ?) ON CONFLICT (d) DO UPDATE SET visits = visits + 1, fresh = fresh + excluded.fresh'),
      visits: q('SELECT coalesce(sum(visits), 0) AS n, min(d) AS since FROM day'),
      visitors: q('SELECT count(*) AS n FROM visitor'),
      days: q('SELECT d, visits, fresh FROM day ORDER BY d DESC LIMIT ?'),
      put: q('INSERT INTO vote (game, key, v, at) VALUES (?, ?, ?, ?) ON CONFLICT (game, key) DO UPDATE SET v = excluded.v, at = excluded.at'),
      one: q('SELECT v FROM vote WHERE game = ? AND key = ?'),
      mine: q('SELECT game, v FROM vote WHERE key = ? AND v <> 0'),
      tally: q('SELECT game, sum(v = 1) AS up, sum(v = -1) AS down FROM vote GROUP BY game'),
    };
  }

  tx(fn) {
    this.db.exec('BEGIN IMMEDIATE');
    try {
      const r = fn();
      this.db.exec('COMMIT');
      return r;
    } catch (e) {
      this.db.exec('ROLLBACK');
      throw e;
    }
  }

  /** 来过吗 */
  known(key) {
    return !!this.q.find.get(sha(key));
  }

  /** 记一次打开页面。离上次不到 VISIT_GAP 只更新时间，不加人次。返回有没有计数 */
  visit(key) {
    const k = sha(key);
    const t = this.now();
    return this.tx(() => {
      const old = this.q.find.get(k);
      const counted = !old || t - old.last >= VISIT_GAP;
      if (old) this.q.seen.run(t, counted ? 1 : 0, k);
      else this.q.join.run(k, t, t);
      if (counted) this.q.day.run(dayOf(t), old ? 0 : 1);
      return counted;
    });
  }

  totals() {
    const { n, since } = this.q.visits.get();
    return { visits: n, visitors: this.q.visitors.get().n, since };
  }

  days(n = 14) {
    return this.q.days.all(n);
  }

  /** 投过票吗（取消了的也算：改来改去不占「新投票」的额度） */
  voted(key, game) {
    return !!this.q.one.get(game, sha(key));
  }

  /** v：1 赞、-1 踩、0 取消 */
  vote(key, game, v) {
    if (v === 0 && !this.voted(key, game)) return;
    this.q.put.run(game, sha(key), v, this.now());
  }

  mine(key) {
    return Object.fromEntries(this.q.mine.all(sha(key)).map((r) => [r.game, r.v]));
  }

  tally() {
    return Object.fromEntries(this.q.tally.all().map((r) => [r.game, { up: r.up, down: r.down }]));
  }

  close() {
    this.db.close();
  }
}
