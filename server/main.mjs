/**
 * 访问统计与投票服务：node server/main.mjs（本地用 npm run api）
 *   HOST        默认 127.0.0.1（只给本机的 Nginx / Vite 转发用）
 *   PORT        默认 5175
 *   STATS_DB    数据库文件，默认 .data/stats.db
 *   GAMES_FILE  网站构建输出的 games.json；不填则读 src/data/games.js
 *   SHOW_DOWN   设为 1 时接口公开踩的数量，网页会自动显示出来
 */
import http from 'node:http';
import { createApi } from './api.mjs';
import { createGameList } from './games.mjs';

const host = process.env.HOST || '127.0.0.1';
const port = Number(process.env.PORT || 5175);
const db = process.env.STATS_DB || '.data/stats.db';

const games = await createGameList(process.env.GAMES_FILE);
const api = createApi({ db, games, showDown: process.env.SHOW_DOWN === '1' });

const server = http.createServer((req, res) => {
  const m = req.url.split('?')[0].match(/^\/api\/([\w-]+)$/);
  if (m) api.handle(req, res, m[1]);
  else res.writeHead(404).end();
});
server.headersTimeout = 10e3;
server.requestTimeout = 15e3;
server.on('error', (e) => {
  console.error(e.message);
  process.exit(1);
});
server.listen(port, host, () => console.log(`访问统计与投票服务已启动 http://${host}:${port}/api/  数据库 ${db}  作品 ${games().length} 个`));

let closing = false;
for (const signal of ['SIGTERM', 'SIGINT']) {
  process.on(signal, () => {
    if (closing) return;
    closing = true;
    const end = () => {
      api.close();
      process.exit(0);
    };
    server.close(end);
    server.closeIdleConnections();
    setTimeout(end, 5000).unref();
  });
}
