/** 在终端里看数据：node server/report.mjs [天数]（服务器上用 gamespace-stats，见 deploy/gamespace-stats） */
import fs from 'node:fs';
import { Store } from './store.mjs';

const file = process.env.STATS_DB || '.data/stats.db';
if (!fs.existsSync(file)) {
  console.error(`还没有数据库：${file}`);
  process.exit(1);
}
const days = Math.min(365, Math.max(1, Number(process.argv[2]) || 14));
const store = new Store(file);
const { visits, visitors, since } = store.totals();
console.log(`累计访问 ${visits} 人次，${visitors} 位访客${since ? `（自 ${since} 起）` : ''}\n`);

const rows = store.days(days);
if (rows.length) {
  console.log('日期          人次  新访客');
  for (const r of rows) console.log(`${r.d}  ${String(r.visits).padStart(6)}  ${String(r.fresh).padStart(6)}`);
  console.log('');
}
const tally = Object.entries(store.tally()).sort((a, b) => b[1].up - a[1].up);
if (tally.length) {
  console.log('作品              赞    踩');
  for (const [id, t] of tally) console.log(`${id.padEnd(14)}${String(t.up).padStart(6)}${String(t.down).padStart(6)}`);
} else console.log('还没有人投票');
store.close();
