// X (x.com) アダプタ。
// アカウント指定のある巡回先は、プロフィールのポスト欄を開き、X の通信の応答(content/x-hook.js が控えたもの)から
// 動画付きのポストを拾う。ハッシュタグ・検索ワードは、ポストの全文を付けて返して拡張側(lib/match.js)が絞り込む。
// X の検索は短い間隔で繰り返すと人間かどうかの確認を求められやすいため、検索は使わない。
// 検索除外(いわゆるシャドウバン)されたアカウントでも取得できる。返信に付けた動画はポスト欄に出ないので拾えない。
//
// アカウント指定のない巡回先(ハッシュタグ・検索ワードだけ)は、「動画付き投稿に絞った検索の最新タブ」を開いて取得する。
// 期間は検索演算子 since_time / until_time で絞り、さらに投稿IDから算出した時刻で判定し直す。

// X がホストする動画だけに絞る。外部サイトの動画リンクも拾いたい場合は 'filter:videos' にする。
const VIDEO_FILTER = 'filter:native_video';

// 例: (#tagA OR #tagB) keyword
function buildQuery(target) {
  const parts = [];
  const tags = target.hashtags.map((t) => `#${t}`);
  if (tags.length === 1) parts.push(tags[0]);
  if (tags.length > 1) parts.push(`(${tags.join(' OR ')})`);
  if (target.keyword) parts.push(target.keyword);
  return parts.join(' ');
}

// 巡回タブ内(ページ側のJS環境)で実行される。自己完結していること(外側の変数・関数を参照しない)。
async function extract(opts) {
  const { sinceMs, maxScrolls, target } = opts;
  // アカウント指定があれば、ハッシュタグ・検索ワードは拡張側(lib/match.js)が全文に対して判定する
  const filterLocally = !!target.account && (target.hashtags.length > 0 || !!target.keyword);
  const store = window.__snsPatrolX;
  if (target.account && !store) {
    return { ok: false, fatal: true, items: [], error: '読み取りの準備ができていません。拡張機能を更新してからやり直してください' };
  }
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
  // 停止ボタンが押されると、拡張側(lib/patrol.js)がこの印を立てる。立ったら、そこまでに取れた分を返して終える
  const stopped = () => window.__snsPatrolStop === true;
  const TWITTER_EPOCH = 1288834974657n;
  // 画面の作りは 2026-12 に変わった。新しい画面は data-testid を持たず、投稿は role="article" で
  // data-href に投稿自身のURLを持つ。古い画面に戻った場合にも動くよう、両方を見る。
  const TWEET = 'article[data-testid="tweet"], [role="article"][data-href*="/status/"]';
  const EMPTY = '[data-testid="emptyState"], [data-testid="empty_state_header_text"]';
  const isEmpty = () =>
    !!document.querySelector(EMPTY) ||
    [...document.querySelectorAll('main h1, main h2, main [role="heading"]')].some((h) =>
      /検索結果はありません|No results for/.test(h.textContent)
    );
  const mainColumn = () =>
    document.querySelector('[data-testid="primaryColumn"]') || document.querySelector('main') || document.body;
  const isLoginPage = () => /^\/(i\/flow\/login|login)/.test(location.pathname);

  // アカウント指定: プロフィールの「ポスト」欄を、Xの通信の応答(content/x-hook.js)から読む。
  // (「動画」欄は検索と同じ仕組みらしく、検索除外されたアカウントでは最近の分しか出ないため使わない)
  // ポスト欄はおおむね新しい順に並ぶ(自分への返信のスレッドは古い順にまとまる)ので、
  // 1回分の読み込みがまるごと期間の開始より古くなったところで止める(固定ポストは判定に含めない)。
  if (target.account) {
    const timeOf = (id) => Number((BigInt(id) >> 22n) + TWITTER_EPOCH);
    const profileItems = () =>
      [...new Set(store.profileIds)]
        .filter((id) => store.tweets[id] && store.tweets[id].video)
        .map((id) => {
          const item = { key: `x:${id}`, url: `https://x.com/${target.account}/status/${id}`, timeMs: timeOf(id) };
          return filterLocally ? { ...item, text: store.tweets[id].text, tags: store.tweets[id].tags } : item;
        });
    const reachedOlder = () =>
      store.lastProfilePage.length > 0 && store.lastProfilePage.every((id) => timeOf(id) < sinceMs);
    // 失敗の診断用: ポスト欄の通信が届いた数(ページへの埋め込みも1回と数える)と、読めなかった応答の中身
    const traffic = () =>
      `ポスト欄の通信 ${store.responses}回(読めた ${store.profilePages}回)` +
      (store.lastBad ? ` / 読めなかった応答「${store.lastBad}」` : '');
    // 読み込みが断られた(回数の上限などでエラーが返った)ら、ポスト欄の終わりや「投稿0件」と取り違えないよう、
    // 取れた分を返して失敗にする(取れた分は一覧と履歴に残る)
    const refused = () => ({
      ok: false,
      items: profileItems(),
      error: `ポスト欄の読み込みでエラーが返りました(アクセス制限の可能性)。${traffic()}`,
    });

    // 最初の応答待ち。センシティブな内容の警告が出たら「プロフィールを表示」を押す
    const firstDeadline = Date.now() + 30000;
    while (store.profilePages === 0) {
      if (stopped()) return { ok: true, items: [], truncated: true, stopped: true };
      if (isLoginPage()) return { ok: false, fatal: true, items: [], error: 'Xにログインしていません' };
      if (store.bad > 0) return refused();
      if (Date.now() > firstDeadline) {
        const empty = document.querySelector(EMPTY);
        if (empty) return { ok: false, fatal: true, items: [], error: `プロフィールを表示できませんでした(${empty.textContent.trim().slice(0, 60)})` };
        // 原因を調べるための手がかり: 開いているページ、画面の文言、押せるボタン
        const column = mainColumn();
        const buttons = [...column.querySelectorAll('[role="button"], button')]
          .map((b) => b.textContent.trim())
          .filter((t) => t && t.length <= 30)
          .slice(0, 8);
        const text = column.innerText.replace(/\s+/g, ' ').trim().slice(0, 150);
        return {
          ok: false,
          items: [],
          error: `ポスト欄が表示されませんでした(タイムアウト)。診断: ${location.pathname} / ${traffic()} / ボタン「${buttons.join('」「')}」 / 画面「${text}」`,
        };
      }
      const show = [...document.querySelectorAll('[role="button"], button')].find((b) =>
        /^(はい、プロフィールを表示します|プロフィールを表示|Yes, view profile|View profile)$/.test(b.textContent.trim())
      );
      if (show) show.click();
      await sleep(500);
    }

    let idle = 0;
    let finished = false;
    for (let i = 0; i < maxScrolls; i++) {
      if (reachedOlder()) {
        finished = true;
        break;
      }
      if (stopped()) break;
      if (store.bad > 0) return refused();
      const before = new Set(store.profileIds).size;
      window.scrollTo(0, document.documentElement.scrollHeight);
      await sleep(1000 + Math.random() * 500);
      // 新しいポストが増えないまま6回(約6〜9秒)経ったら、ポスト欄の終わりとみなす
      // (応答の数で数えると、終わりで中身のない応答が返り続けた場合に止まらない)
      if (new Set(store.profileIds).size === before) {
        if (++idle >= 6) {
          finished = true;
          break;
        }
      } else {
        idle = 0;
      }
    }
    // 最後の待ちの間にエラーが返って、終わりと判定していた場合
    if (store.bad > 0 && !reachedOlder() && !stopped()) return refused();
    return { ok: true, items: profileItems(), truncated: !finished, stopped: !finished && stopped() };
  }

  // アカウント指定のない巡回先: 検索結果の画面から読む
  const items = new Map();
  let reachedOlder = false;

  // 投稿自身のURL。新しい画面は data-href、古い画面は投稿時刻のリンク(広告には無く、引用元はリンクになっていない)
  const ownLink = (article) => {
    if (article.hasAttribute('data-href')) return article.getAttribute('data-href');
    const time = article.querySelector('a[href*="/status/"] time');
    return time && time.closest('a').getAttribute('href');
  };
  // 新しい画面の広告は、「プロモーション」の表示(aria-labelledby の …-promoted)が実際にある
  const isAd = (article) =>
    (article.getAttribute('aria-labelledby') || '')
      .split(' ')
      .some((id) => id.endsWith('-promoted') && document.getElementById(id));

  const collect = () => {
    for (const article of document.querySelectorAll(TWEET)) {
      // 投稿の中に入れ子で表示される引用元と、広告は拾わない
      if ((article.parentElement && article.parentElement.closest(TWEET)) || isAd(article)) continue;
      const link = ownLink(article);
      const m = link && link.match(/^\/([^/]+)\/status\/(\d+)/);
      if (!m) continue;
      const [, user, id] = m;
      // 投稿ID(Snowflake)の上位ビットが投稿時刻
      const timeMs = Number((BigInt(id) >> 22n) + TWITTER_EPOCH);
      if (timeMs < sinceMs) reachedOlder = true;
      items.set(id, { key: `x:${id}`, url: `https://x.com/${user}/status/${id}`, timeMs });
    }
  };
  const result = () => [...items.values()];

  // 最初の表示待ち: 投稿が出る / 0件表示が出る / ログイン画面に飛ばされる のいずれか
  const deadline = Date.now() + 30000;
  let ready = false;
  while (Date.now() < deadline) {
    if (stopped()) return { ok: true, items: [], truncated: true, stopped: true };
    if (isLoginPage()) return { ok: false, fatal: true, items: [], error: 'Xにログインしていません' };
    if (document.querySelector(TWEET)) {
      ready = true;
      break;
    }
    if (isEmpty()) return { ok: true, items: [] };
    await sleep(500);
  }
  if (!ready) {
    return { ok: false, items: [], error: '検索結果が表示されませんでした(タイムアウト)' };
  }

  // 少しずつスクロールして読み込む。Xは画面外の投稿をDOMから外すので、一気に最下部へは飛ばさない。
  let idle = 0;
  let stalled = 0;
  let finished = false;
  for (let i = 0; i < maxScrolls; i++) {
    collect();
    if (reachedOlder) {
      finished = true;
      break;
    }
    if (stopped()) break;
    const before = items.size;
    window.scrollBy(0, Math.floor(window.innerHeight * 0.9));
    await sleep(800 + Math.random() * 400);
    collect();

    const column = mainColumn();
    const retry = [...column.querySelectorAll('button')].find((b) =>
      /^(Retry|再試行|やりなおす)$/.test(b.textContent.trim())
    );
    if (retry) {
      return {
        ok: false,
        items: result(),
        error: '読み込みエラーが表示されました(アクセス制限の可能性)',
      };
    }

    const atBottom =
      window.innerHeight + window.scrollY >= document.documentElement.scrollHeight - 4;
    // 続きを読み込み中のクルクルだけを見る。ポスト内の動画の読み込み中表示も同じ種類の要素なので除く
    // (動画が読み込み中のまま画面に残ると、いつまでも「読み込み中」と判定して先へ進めなくなる)
    const loading = [...column.querySelectorAll('[role="progressbar"]')].some((bar) => !bar.closest(TWEET));
    if (!loading) stalled = 0;
    // 続きの読み込みが20回(約20秒)続けて終わらない場合も、待つのをやめて終わりの判定に進む
    const waiting = loading && ++stalled < 20;
    if (atBottom && !waiting && items.size === before) {
      // 最下部で6回続けて増えなければ、検索結果の終わりとみなす
      if (++idle >= 6) {
        finished = true;
        break;
      }
    } else {
      idle = 0;
    }
  }

  return { ok: true, items: result(), truncated: !finished, stopped: !finished && stopped() };
}

export default {
  id: 'x',
  label: 'X',
  world: 'MAIN', // content/x-hook.js が控えたデータ(ページ側の window)を読むため
  // どれも任意だが、最低1つは必要(設定画面側で確認する)
  fields: {
    account: { required: false, placeholder: 'アカウント名(@なし)' },
    hashtags: { required: false, placeholder: '#なし・空白区切り' },
    keyword: { required: false, placeholder: '本文中の語' },
  },

  normalizeAccount(raw) {
    return raw
      .trim()
      .replace(/^https?:\/\/(www\.)?(x|twitter)\.com\//, '')
      .replace(/^@/, '')
      .split(/[/?]/)[0];
  },

  buildUrl(target, { sinceMs, untilMs }) {
    if (target.account) return `https://x.com/${target.account}`;
    const q = [
      buildQuery(target),
      VIDEO_FILTER,
      `since_time:${Math.floor(sinceMs / 1000)}`,
      `until_time:${Math.ceil(untilMs / 1000)}`,
    ].join(' ');
    return `https://x.com/search?q=${encodeURIComponent(q)}&src=typed_query&f=live`;
  },

  extract,
};
