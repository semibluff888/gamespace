/**
 * 访问统计与投票接口。
 *   POST hello   打开页面时调用一次：记录访问，返回总数、各作品的赞、我投过的票
 *   POST vote    正文 {"game":"poker","v":1}，v：1 赞、-1 踩、0 取消
 *   GET  health  健康检查
 * 浏览器的随机标识放在 x-gs-key 头里：别的网站发请求带不了自定义头，也就没法替访客投票。
 */
import { Store } from './store.mjs';

const KEY = /^[\w-]{20,64}$/;
const BODY_MAX = 512;
// (?<!cu)：别把 CUBOT 牌手机当成爬虫
const BOT = /(?<!cu)bot|spider|crawl|slurp|preview|headless|lighthouse|monitor|curl|wget|python|java\/|go-http|okhttp|axios|node/i;

/**
 * 按 IP 限频：[最多攒多少, 每秒恢复多少]。学校、公司、手机网络常常多人共用一个 IP，所以给得比较宽。
 *   req   全部请求
 *   join  新访客：超出后照常返回数据，只是不再计数
 *   vote  对同一个作品的新投票（改票、取消不算）
 */
const LIMIT = { req: [60, 2], join: [40, 1 / 60], vote: [6, 1 / 1800] };

class Refuse extends Error {
  constructor(code, error, after) {
    super(error);
    this.code = code;
    this.after = after;
  }
}

/** 访客地址：只有前面是本机的 Nginx 时才信它写的 X-Real-IP。IPv6 一户人家分到一整段，按前 64 位归并 */
export function visitorIp(req) {
  const peer = req.socket.remoteAddress || '';
  const local = /^(127\.|::1$|::ffff:127\.)/.test(peer);
  const ip = String((local && req.headers['x-real-ip']) || peer).trim().toLowerCase();
  const v4 = ip.match(/^(?:::ffff:)?(\d+\.\d+\.\d+\.\d+)$/);
  if (v4) return v4[1];
  const [a, b] = ip.split('::');
  const h = a ? a.split(':') : [];
  if (b !== undefined) while (h.length < 8 - (b ? b.split(':').length : 0)) h.push('0');
  return h.slice(0, 4).map((x) => (parseInt(x, 16) || 0).toString(16)).join(':') || '?';
}

function readBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let n = 0;
    req.on('data', (d) => {
      n += d.length;
      if (n > BODY_MAX) {
        req.pause();
        reject(new Refuse(413, 'large'));
      } else chunks.push(d);
    });
    req.on('end', () => resolve(Buffer.concat(chunks).toString()));
    req.on('error', () => reject(new Refuse(400, 'cut')));
    req.on('close', () => req.complete || reject(new Refuse(400, 'cut')));
  });
}

export function createApi({ db, games, showDown = false, now = Date.now, log = console.error }) {
  const store = new Store(db, { now });
  const pool = new Map();

  /** 从桶里取一个；不够时返回还要等多少秒，够则返回 0 */
  function spend(kind, who) {
    const [cap, rate] = LIMIT[kind];
    const k = `${kind} ${who}`;
    const t = now() / 1000;
    const o = pool.get(k) || { n: cap, t };
    o.n = Math.min(cap, o.n + Math.max(0, t - o.t) * rate);
    o.t = t;
    pool.set(k, o);
    if (o.n < 1) return Math.ceil((1 - o.n) / rate);
    o.n -= 1;
    return 0;
  }
  // 已经攒满的桶等于没有记录，定期清掉
  const tidy = setInterval(() => {
    const t = now() / 1000;
    for (const [k, o] of pool) {
      const [cap, rate] = LIMIT[k.split(' ')[0]];
      if (o.n + (t - o.t) * rate >= cap) pool.delete(k);
    }
  }, 600e3);
  tidy.unref();

  const keyOf = (req) => {
    const k = req.headers['x-gs-key'];
    if (!KEY.test(k || '')) throw new Refuse(401, 'key');
    return k;
  };

  /** 对外公布的票数：默认只有赞；showDown 打开时才带上踩 */
  function publicVotes(ids) {
    const t = store.tally();
    return Object.fromEntries(
      ids.map((id) => {
        const { up = 0, down = 0 } = t[id] || {};
        return [id, showDown ? { up, down } : { up }];
      }),
    );
  }

  const routes = {
    'GET health': () => ({ ok: true, games: games().length }),
    'POST hello': (req, ip) => {
      const key = keyOf(req);
      if (!BOT.test(req.headers['user-agent'] || 'bot') && (store.known(key) || !spend('join', ip))) store.visit(key);
      return { ...store.totals(), votes: publicVotes(games()), mine: store.mine(key) };
    },
    'POST vote': async (req, ip) => {
      const key = keyOf(req);
      let body;
      try {
        body = JSON.parse(await readBody(req));
      } catch (e) {
        throw e instanceof Refuse ? e : new Refuse(400, 'json');
      }
      const { game, v } = body || {};
      if (!games().includes(game)) throw new Refuse(400, 'game');
      if (![1, -1, 0].includes(v)) throw new Refuse(400, 'value');
      if (v !== 0 && !store.voted(key, game)) {
        const after = spend('vote', `${ip} ${game}`);
        if (after) throw new Refuse(429, 'busy', after);
      }
      store.vote(key, game, v);
      return { game, ...publicVotes([game])[game], mine: v };
    },
  };

  /** 处理一个请求；name 是 /api/ 后面那一段 */
  async function handle(req, res, name) {
    const send = (code, data, after) => {
      if (res.headersSent || res.destroyed) return;
      const s = JSON.stringify(data);
      res.writeHead(code, {
        'content-type': 'application/json; charset=utf-8',
        'content-length': Buffer.byteLength(s),
        ...(after ? { 'retry-after': after } : {}),
        ...(req.complete || code < 400 ? {} : { connection: 'close' }),
      });
      res.end(s);
    };
    try {
      const route = routes[`${req.method} ${name}`];
      if (!route) throw new Refuse(Object.keys(routes).some((r) => r.endsWith(` ${name}`)) ? 405 : 404, 'none');
      const ip = visitorIp(req);
      const after = name === 'health' ? 0 : spend('req', ip);
      if (after) throw new Refuse(429, 'busy', after);
      send(200, await route(req, ip));
    } catch (e) {
      if (e instanceof Refuse) return send(e.code, { error: e.message }, e.after);
      log(`接口出错：${e.stack || e}`);
      send(500, { error: 'server' });
    }
  }

  return {
    handle,
    store,
    close() {
      clearInterval(tidy);
      store.close();
    },
  };
}
