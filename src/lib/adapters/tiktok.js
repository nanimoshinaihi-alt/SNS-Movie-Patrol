// TikTok アダプタ。
// 指定アカウントのプロフィールを開いて下へスクロールし、TikTok 自身が読み込む投稿一覧の応答
// (content/tiktok-hook.js が控えたもの)から、期間内の動画投稿を本文つきで返す。
// ハッシュタグ・検索ワードでの絞り込みは拡張側(lib/match.js)で行う。
// 投稿時刻は応答の createTime(公開日時)を使う。動画ID(URL内の数字)からも時刻を計算できるが、
// それはアップロードした時刻で、予約投稿では公開より何日も前になるため、createTime がないときだけ使う。

// 巡回タブ内(ページ側のJS環境)で実行される。自己完結していること(外側の変数・関数を参照しない)。
async function extract(opts) {
  const { sinceMs, untilMs, maxScrolls, target } = opts;
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
  // 停止ボタンが押されると、拡張側(lib/patrol.js)がこの印を立てる。立ったら、そこまでに取れた分を返して終える
  const stopped = () => window.__snsPatrolStop === true;
  const VIDEO_LINK = 'a[href*="/video/"]';

  const store = window.__snsPatrolTt;
  if (!store) {
    return { ok: false, fatal: true, items: [], error: '読み取りの準備ができていません。拡張機能を更新してからやり直してください' };
  }

  // 最初の投稿一覧が届くのを待つ。
  // 応答は来たのに中身が読めない状態が5秒続いたら、TikTok に断られたとみなして早めに切り上げる
  // (TikTok 自身が取り直して成功することもあるので、すぐには諦めない)。
  // 巡回で最初に開く TikTok はこの状態(「不明なエラーが発生しました」)になることがある。
  // 画面の「更新」ボタンでは直らず、新しいタブで開き直すと直るので、切り上げて巡回側の開き直しに任せる
  const deadline = Date.now() + 30000;
  let badSince = null;
  while (store.pages === 0 && Date.now() < deadline && !stopped() && !/Access Denied/i.test(document.title)) {
    if (store.responses > 0) {
      badSince = badSince ?? Date.now();
      if (Date.now() - badSince > 5000) break;
    }
    await sleep(500);
  }
  if (store.pages === 0 && stopped()) return { ok: true, items: [], truncated: true, stopped: true };
  if (store.pages === 0) {
    // TikTok の手前の防御システムにブラウザごと弾かれた場合の画面
    if (/Access Denied/i.test(document.title)) {
      return {
        ok: false,
        fatal: true,
        items: [],
        error: 'TikTokにアクセスを拒否されました(Access Denied)。時間をおくか、別のブラウザで巡回してください',
      };
    }
    const visible = document.querySelectorAll(VIDEO_LINK).length;
    // 原因の切り分け用に、失敗したときのページの様子を失敗理由に添える
    const shownError = (document.body.innerText.split('\n').find((line) => /エラー|error|問題|再試行|更新/i.test(line)) || '')
      .trim()
      .slice(0, 40);
    const diagnosis = [
      `一覧の通信 ${store.responses}回(読めた ${store.pages}回)`,
      store.lastBad != null && `最後の応答「${store.lastBad}」`,
      `画面の動画 ${visible}件`,
      shownError && `画面の表示「${shownError}」`,
      `表示状態 ${document.visibilityState}${document.hasFocus() ? '・前面' : '・背面'}`,
      // このページ(読み込み直し後なら、その後のページ)を開いてからの時間
      `ページを開いてから ${Math.round(performance.now() / 1000)}秒`,
    ]
      .filter(Boolean)
      .join(' / ');
    // TikTok は画面に表示されていないページには投稿一覧を返さない
    const advice =
      document.visibilityState === 'hidden'
        ? '巡回ウィンドウが他のウィンドウに隠れていた可能性があります。巡回中はウィンドウの一部が見える状態にしてください。'
        : '';
    return {
      ok: false,
      items: [],
      error: `${visible ? '投稿一覧の通信を読み取れませんでした' : '投稿一覧が表示されませんでした'}${advice ? '。' + advice : ''} [診断: ${diagnosis}]`,
    };
  }

  const items = new Map();
  let nextIndex = 0;
  let olderCount = 0;
  const processNewPosts = () => {
    for (; nextIndex < store.items.length; nextIndex++) {
      const post = store.items[nextIndex];
      // 動画IDの上位32ビットはアップロードした時刻(秒)
      const timeMs = (post.createTime || Number(BigInt(post.id) >> 32n)) * 1000;
      if (timeMs < sinceMs) {
        // 先頭の固定投稿は古くても並ぶので、到達判定には数えない
        if (!post.pinned) olderCount++;
        continue;
      }
      // 写真投稿は動画ではないので対象外
      if (timeMs > untilMs || post.isPhoto) continue;
      items.set(post.id, {
        key: `tiktok:${post.id}`,
        url: `https://www.tiktok.com/@${post.author || target.account}/video/${post.id}`,
        timeMs,
        text: post.desc,
        tags: post.tags,
      });
    }
  };

  // 最下部までスクロールすると、TikTok が続きを読み込む
  let finished = false;
  for (let i = 0; i < maxScrolls; i++) {
    processNewPosts();
    // 範囲より古い投稿が続けて出たら到達、または最後の投稿まで読み切ったら終了
    if (olderCount >= 4 || store.hasMore === false) {
      finished = true;
      break;
    }
    if (stopped()) break;

    const pagesBefore = store.pages;
    const waitUntil = Date.now() + 20000;
    let nextNudge = 0;
    while (store.pages === pagesBefore && Date.now() < waitUntil && !stopped()) {
      if (Date.now() >= nextNudge) {
        // 読み込みが始まらないことがあるので、少し戻してから最下部へ送り直す
        window.scrollBy(0, -300);
        window.scrollTo(0, document.documentElement.scrollHeight);
        const links = document.querySelectorAll(VIDEO_LINK);
        if (links.length) links[links.length - 1].scrollIntoView({ block: 'end' });
        nextNudge = Date.now() + 4000;
      }
      await sleep(300);
    }
    if (stopped()) break;
    if (store.pages === pagesBefore) {
      return {
        ok: false,
        items: [...items.values()],
        error: '続きの読み込みが止まりました(認証パズルの表示かアクセス制限の可能性)',
      };
    }
    await sleep(1000 + Math.random() * 1500);
  }

  return { ok: true, items: [...items.values()], truncated: !finished, stopped: !finished && stopped() };
}

export default {
  id: 'tiktok',
  label: 'TikTok',
  world: 'MAIN', // content/tiktok-hook.js が控えたデータ(ページ側の window)を読むため
  // ページが画面に表示されていないと、投稿一覧の応答が空になる(TikTok側の判定)。巡回前にウィンドウを前面に出す
  needsVisiblePage: true,

  fields: {
    account: { required: true, placeholder: 'アカウント名(@なし)' },
    hashtags: { required: false, placeholder: '#なし・空白区切り' },
    keyword: { required: false, placeholder: '本文中の語' },
  },

  normalizeAccount(raw) {
    return raw
      .trim()
      .replace(/^https?:\/\/(www\.)?tiktok\.com\//, '')
      .replace(/^@/, '')
      .split(/[/?]/)[0];
  },

  buildUrl(target) {
    return `https://www.tiktok.com/@${encodeURIComponent(target.account)}`;
  },

  extract,
};
