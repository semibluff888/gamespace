/**
 * 赞 / 踩按钮的行为。按钮的 HTML 由 listMarkup.js 的 votesHTML 生成，档案和列表共用：
 * 点击统一在 document 上处理，任何一处投票后所有同一作品的按钮一起更新。
 * 踩的数量默认不公开（服务器不返回），所以点踩后用一条提示告诉访客已经收到。
 */
export function createVotes({ pulse, games, toasts, audio }) {
  const titles = new Map(games.map((g) => [g.id, g.title]));

  /** 把当前票数写到 root 里的按钮上（档案每次重新渲染后也要调用） */
  function sync(root = document) {
    const data = pulse.data;
    document.documentElement.toggleAttribute('data-pulse', !!data);
    if (!data) return;
    root.querySelectorAll('[data-votes]').forEach((el) => {
      const id = el.dataset.votes;
      const votes = data.votes[id];
      // 服务器还不认识的作品（刚发布的几秒内）先不显示
      el.hidden = !votes;
      if (!votes) return;
      const mine = data.mine[id] || 0;
      for (const btn of el.querySelectorAll('[data-vote]')) {
        const v = Number(btn.dataset.vote);
        const n = v === 1 ? votes.up : votes.down;
        const word = v === 1 ? '赞' : '踩';
        btn.setAttribute('aria-pressed', mine === v ? 'true' : 'false');
        btn.setAttribute('aria-label', `${word}：${titles.get(id) || id}${n ? `，已有 ${n} 人` : ''}`);
        btn.title = mine === v ? `取消${word}` : word;
        btn.querySelector('.vote__n').textContent = n ? n.toLocaleString('en-US') : word;
      }
    });
  }

  document.addEventListener('click', async (e) => {
    const btn = e.target instanceof Element && e.target.closest('[data-vote]');
    if (!btn || !pulse.data) return;
    const id = btn.closest('[data-votes]').dataset.votes;
    const v = Number(btn.dataset.vote);
    const next = (pulse.data.mine[id] || 0) === v ? 0 : v;
    audio.play(next === 0 ? 'close' : 'filter');
    try {
      await pulse.vote(id, next);
      if (next === -1 && pulse.data.mine[id] === -1) toasts.show({ k: 'FEEDBACK', v: '已收到，谢谢反馈' });
    } catch (err) {
      const v = err?.status === 429 ? '投票太频繁了，请过一会儿再试' : '没有连上服务器，这次投票没有保存';
      toasts.show({ k: 'ERROR', v, tone: 'alert' });
    }
  });

  pulse.onChange(() => sync());
  return { sync };
}
