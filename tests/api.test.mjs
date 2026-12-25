/** 访问统计与投票接口测试：npm test。真的起一个 HTTP 服务，用临时数据库和可以拨快的时钟 */
import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createApi } from '../server/api.mjs';
import { createGameList } from '../server/games.mjs';

const MIN = 60e3;
const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 Chrome/143.0 Safari/537.36';
const key = (n) => `visitor-key-${String(n).padStart(12, '0')}`;

async function start(t, opts = {}) {
  const clock = { t: Date.UTC(2026, 11, 25, 4, 0, 0) };
  const errors = [];
  const api = createApi({ db: ':memory:', games: () => ['poker', 'turbo'], now: () => clock.t, log: (s) => errors.push(s), ...opts });
  const server = http.createServer((q, r) => api.handle(q, r, q.url.replace('/api/', '')));
  await new Promise((ok) => server.listen(0, '127.0.0.1', ok));
  let open = true;
  const stop = async () => {
    if (!open) return;
    open = false;
    server.closeAllConnections();
    await new Promise((ok) => server.close(ok));
    api.close();
  };
  t.after(async () => {
    await stop();
    assert.deepEqual(errors, [], '服务端不应该有意外错误');
  });
  const call = async (method, name, { k = key(1), ip = '203.0.113.1', ua = UA, body } = {}) => {
    const res = await fetch(`http://127.0.0.1:${server.address().port}/api/${name}`, {
      method,
      headers: { 'user-agent': ua, 'x-real-ip': ip, ...(k ? { 'x-gs-key': k } : {}) },
      body: typeof body === 'string' ? body : body && JSON.stringify(body),
    });
    return { code: res.status, after: res.headers.get('retry-after'), ...(await res.json()) };
  };
  return {
    api,
    clock,
    stop,
    call,
    hello: (o) => call('POST', 'hello', o),
    vote: (game, v, o) => call('POST', 'vote', { ...o, body: { game, v } }),
  };
}

test('同一浏览器 30 分钟内只算一次，隔久了再算一次', async (t) => {
  const s = await start(t);
  const a = await s.hello();
  assert.deepEqual([a.code, a.visits, a.visitors, a.since], [200, 1, 1, '2026-12-25']);
  s.clock.t += 29 * MIN;
  assert.equal((await s.hello()).visits, 1);
  s.clock.t += 29 * MIN; // 上次来访的时间会顺延
  assert.equal((await s.hello()).visits, 1);
  s.clock.t += 30 * MIN;
  const b = await s.hello();
  assert.deepEqual([b.visits, b.visitors], [2, 1]);
  const c = await s.hello({ k: key(2) });
  assert.deepEqual([c.visits, c.visitors], [3, 2]);
});

test('按北京时间分天统计', async (t) => {
  const s = await start(t);
  s.clock.t = Date.UTC(2026, 11, 25, 15, 59);
  await s.hello();
  s.clock.t = Date.UTC(2026, 11, 25, 16, 30);
  await s.hello();
  await s.hello({ k: key(2) });
  assert.deepEqual(s.api.store.days().map((d) => [d.d, d.visits, d.fresh]), [['2026-12-26', 2, 1], ['2026-12-25', 1, 1]]);
});

test('爬虫和没有 UA 的请求不计数，CUBOT 手机照常计数', async (t) => {
  const s = await start(t);
  for (const ua of ['Mozilla/5.0 (compatible; Googlebot/2.1)', 'Baiduspider/2.0', 'curl/8.0', 'HeadlessChrome/143', '']) {
    const r = await s.hello({ ua });
    assert.deepEqual([r.code, r.visits, r.visitors], [200, 0, 0], ua);
  }
  assert.equal((await s.hello({ ua: 'Mozilla/5.0 (Linux; Android 11; CUBOT NOTE 20) Chrome/143' })).visits, 1);
});

test('赞、改成踩、取消；默认不公开踩的数量', async (t) => {
  const s = await start(t);
  assert.deepEqual(await s.vote('poker', 1), { code: 200, after: null, game: 'poker', up: 1, mine: 1 });
  await s.vote('poker', 1);
  await s.vote('poker', 1, { k: key(2) });
  await s.vote('turbo', -1, { k: key(2) });
  const h = await s.hello({ k: key(2) });
  assert.deepEqual(h.votes, { poker: { up: 2 }, turbo: { up: 0 } });
  assert.deepEqual(h.mine, { poker: 1, turbo: -1 });
  assert.deepEqual(await s.vote('poker', -1), { code: 200, after: null, game: 'poker', up: 1, mine: -1 });
  assert.deepEqual(s.api.store.tally(), { poker: { up: 1, down: 1 }, turbo: { up: 0, down: 1 } });
  await s.vote('poker', 0);
  assert.deepEqual((await s.hello()).mine, {});
  assert.deepEqual(s.api.store.tally().poker, { up: 1, down: 0 });
});

test('打开 showDown 后带上踩的数量', async (t) => {
  const s = await start(t, { showDown: true });
  assert.equal((await s.vote('poker', -1)).down, 1);
  assert.deepEqual((await s.hello()).votes.poker, { up: 0, down: 1 });
});

test('拒绝不合法的请求', async (t) => {
  const s = await start(t);
  const err = async (p) => {
    const r = await p;
    return `${r.code} ${r.error}`;
  };
  assert.equal(await err(s.vote('signal-x', 1)), '400 game');
  assert.equal(await err(s.vote('__proto__', 1)), '400 game');
  for (const v of [2, '1', null, true, 0.5]) assert.equal(await err(s.vote('poker', v)), '400 value', String(v));
  for (const body of ['', '{', 'null', '[]']) assert.match(await err(s.call('POST', 'vote', { body })), /^400 (json|game)$/, body);
  assert.equal(await err(s.call('POST', 'vote', { body: 'x'.repeat(2000) })), '413 large');
  assert.equal(await err(s.hello({ k: null })), '401 key');
  assert.equal(await err(s.hello({ k: 'short' })), '401 key');
  assert.equal(await err(s.call('GET', 'hello')), '405 none');
  assert.equal(await err(s.call('GET', 'nothing')), '404 none');
  assert.deepEqual(s.api.store.tally(), {});
});

test('同一 IP 对同一作品的新投票限量，改票不受影响', async (t) => {
  const s = await start(t);
  for (let i = 0; i < 6; i++) assert.equal((await s.vote('poker', 1, { k: key(i) })).code, 200);
  const no = await s.vote('poker', 1, { k: key(6) });
  assert.deepEqual([no.code, no.error, no.after], [429, 'busy', '1800']);
  for (const v of [0, 1, -1, 1]) assert.equal((await s.vote('poker', v, { k: key(0) })).code, 200);
  assert.equal((await s.vote('turbo', 1, { k: key(6) })).code, 200, '别的作品不受影响');
  assert.equal((await s.vote('poker', 1, { k: key(6), ip: '203.0.113.2' })).code, 200, '别的 IP 不受影响');
  s.clock.t += 30 * MIN;
  assert.equal((await s.vote('poker', 1, { k: key(7) })).code, 200, '过一阵恢复');
});

test('同一 IP 冒出太多新访客时不再计数，但照常返回数据', async (t) => {
  const s = await start(t);
  let last;
  for (let i = 0; i < 45; i++) last = await s.hello({ k: key(i) });
  assert.deepEqual([last.code, last.visits], [200, 40]);
});

test('请求太频繁时返回 429；IPv6 按前 64 位归并', async (t) => {
  const s = await start(t);
  const codes = [];
  for (let i = 0; i < 61; i++) codes.push((await s.hello({ ip: `2001:db8:1:2::${i.toString(16)}` })).code);
  assert.deepEqual([codes[59], codes[60]], [200, 429]);
  assert.equal((await s.hello({ ip: '2001:db8:1:3::1' })).code, 200);
});

test('重启后数据还在，库里没有标识原文', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'gamespace-test-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const db = path.join(dir, 'sub', 'stats.db');
  const a = await start(t, { db });
  await a.hello();
  await a.vote('poker', 1);
  await a.stop();
  assert.ok(!fs.readFileSync(db).includes(key(1)));
  const b = await start(t, { db });
  const h = await b.hello();
  await b.stop(); // 先关数据库，Windows 上才删得掉临时目录
  assert.deepEqual([h.visits, h.votes.poker.up, h.mine], [1, 1, { poker: 1 }]);
});

test('作品名单：文件更新后自动生效，读不到时沿用旧的；没给文件时读 games.js', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'gamespace-test-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const file = path.join(dir, 'games.json');
  const real = Date.now;
  let skip = 0;
  Date.now = () => real() + skip;
  t.after(() => (Date.now = real));
  const list = await createGameList(file);
  assert.deepEqual(list(), []);
  fs.writeFileSync(file, '{"ids":["poker"]}');
  skip += 6000;
  assert.deepEqual(list(), ['poker']);
  fs.writeFileSync(file, '{"ids":["poker","swift"]}');
  skip += 6000;
  assert.deepEqual(list(), ['poker', 'swift']);
  fs.rmSync(file);
  skip += 6000;
  assert.deepEqual(list(), ['poker', 'swift']);
  const dev = (await createGameList())();
  assert.ok(dev.includes('poker') && !dev.includes('signal-x'));
});
