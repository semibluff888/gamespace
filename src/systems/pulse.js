import { storage } from './storage.js';

const VISITOR = 'visitor:v1';
const TIMEOUT = 4000;

/** 随机的匿名标识：只用来区分「是不是同一个浏览器」，不含任何个人信息；服务器只保存它的哈希 */
function visitorKey() {
  let key = storage.get(VISITOR, null);
  if (typeof key !== 'string' || !/^[0-9a-f]{32}$/.test(key)) {
    key = [...crypto.getRandomValues(new Uint8Array(16))].map((b) => b.toString(16).padStart(2, '0')).join('');
    storage.set(VISITOR, key);
  }
  return key;
}

/**
 * 访问统计与投票（后端见 server/）。
 * 连不上后端时 data 一直是 null，页面上的访问数和赞 / 踩按钮都不显示，其他功能不受影响。
 */
export function createPulse() {
  const listeners = new Set();
  const saved = new Map(); // 服务器确认过的状态：id → { votes, mine }
  const wanted = new Map(); // 还没发出去的投票：id → v
  const sending = new Set();
  /** { visits, visitors, since, votes: { id: { up, down? } }, mine: { id: 1 | -1 } } */
  let data = null;

  const emit = () => listeners.forEach((fn) => fn(data));

  async function post(name, body) {
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), TIMEOUT);
    try {
      const res = await fetch(new URL(`api/${name}`, document.baseURI), {
        method: 'POST',
        headers: { 'x-gs-key': visitorKey(), ...(body ? { 'content-type': 'application/json' } : {}) },
        body: body && JSON.stringify(body),
        signal: ctrl.signal,
        keepalive: true,
      });
      if (!res.ok) throw Object.assign(new Error(`HTTP ${res.status}`), { status: res.status });
      return await res.json();
    } finally {
      clearTimeout(timer);
    }
  }

  /** 打开页面时调用一次：记录访问并取回全部数据。失败时静默，不抛错 */
  async function hello() {
    try {
      const d = await post('hello');
      if (!d || typeof d.votes !== 'object' || !Number.isFinite(d.visits)) return;
      data = d;
      Object.keys(d.votes).forEach((id) => saved.set(id, { votes: d.votes[id], mine: d.mine[id] || 0 }));
      emit();
    } catch {
      /* 后端不可用：保持 data = null */
    }
  }

  function put(id, votes, mine) {
    data = { ...data, votes: { ...data.votes, [id]: votes }, mine: { ...data.mine, [id]: mine } };
    emit();
  }

  /**
   * 投票：1 赞、-1 踩、0 取消。先更新界面再发请求；连点时只发最后一次的结果。
   * 失败时还原到服务器上的状态并抛错。
   */
  async function vote(id, v) {
    const now = data?.votes[id];
    if (!now) return;
    const old = data.mine[id] || 0;
    const next = { up: now.up + (v === 1) - (old === 1) };
    if (now.down !== undefined) next.down = now.down + (v === -1) - (old === -1);
    put(id, next, v);
    wanted.set(id, v);
    if (sending.has(id)) return;
    sending.add(id);
    try {
      while (wanted.has(id)) {
        const x = wanted.get(id);
        wanted.delete(id);
        const { up, down, mine } = await post('vote', { game: id, v: x });
        saved.set(id, { votes: down === undefined ? { up } : { up, down }, mine });
      }
      put(id, saved.get(id).votes, saved.get(id).mine);
    } catch (err) {
      wanted.delete(id);
      put(id, saved.get(id).votes, saved.get(id).mine);
      throw err;
    } finally {
      sending.delete(id);
    }
  }

  return {
    get data() {
      return data;
    },
    hello,
    vote,
    onChange(fn) {
      listeners.add(fn);
      return () => listeners.delete(fn);
    },
  };
}
