/**
 * 可以投票的作品 id。
 * 线上读网站构建时输出的 games.json（见 vite.config.js）：发布网站后自动生效，新增作品不用重启或重新发布后端。
 * 没给文件时（本地开发）直接读 src/data/games.js。
 */
import fs from 'node:fs';

const RECHECK = 5000;

export async function createGameList(file) {
  if (!file) {
    const [{ games }, { isPlayable }] = await Promise.all([import('../src/data/games.js'), import('../src/ui/listMarkup.js')]);
    const ids = games.filter(isPlayable).map((g) => g.id);
    return () => ids;
  }
  let ids = [];
  let stamp = '';
  let checked = 0;
  return () => {
    if (Date.now() - checked < RECHECK) return ids;
    checked = Date.now();
    try {
      // 发布时 current 软链接会指向新目录，所以除了修改时间还要看 inode
      const s = fs.statSync(file);
      const now = `${s.ino}:${s.mtimeMs}:${s.size}`;
      if (now !== stamp) {
        const list = JSON.parse(fs.readFileSync(file, 'utf8')).ids;
        if (!Array.isArray(list)) throw new Error('缺少 ids');
        ids = list.filter((id) => typeof id === 'string');
        stamp = now;
      }
    } catch (e) {
      // 文件一时读不到（正在发布、还没发布过）就沿用上一次的名单
      if (e.code !== 'ENOENT') console.error(`读取作品名单失败：${e.message}`);
    }
    return ids;
  };
}
