// X のページ読み込み開始時に、ページ自身のJS環境へ入れるスクリプト(manifest の content_scripts)。
// Xがプロフィールのポスト欄(UserOriginalsTimeline)を読み込む通信の応答から、ポストの全文・ハッシュタグ・
// 動画付きかどうかを控えておき、あとから注入される抽出関数(lib/adapters/x.js)が window.__snsPatrolX から読む。
// 長文ポストは画面上「さらに表示」で畳まれ、その先のハッシュタグは画面からは読めないため、応答から控える。
(() => {
  if (window.__snsPatrolX) return;

  const MAX_TWEETS = 20000; // ポスト欄はスクロール上限(300回)まで読むと6000件ほどになる
  // tweets: ポストID → { text, tags, video }
  // profilePages: ポスト欄の読めた応答の数 / profileIds: ポスト欄に出たポストID(読み込んだ順) / lastProfilePage: 直近の応答の分
  // responses: ポスト欄の通信が届いた数 / bad: 読めなかった応答(エラーなど)の数 / lastBad: その中身の冒頭(失敗の診断用)
  const store = (window.__snsPatrolX = {
    tweets: {},
    profilePages: 0,
    profileIds: [],
    lastProfilePage: [],
    responses: 0,
    bad: 0,
    lastBad: null,
  });

  // 応答の形は2通りある。2026-12 に変わった新しい形では、本文とハッシュタグが details に、
  // 添付メディアが media_entities2 に入る(legacy には残らない)。古い形では legacy に入っている。
  const textOf = (tweet) => tweet.details?.full_text ?? tweet.legacy?.full_text;

  const addTweet = (tweet) => {
    const legacy = tweet.legacy || {};
    // 長文ポストは note_tweet 側に全文とハッシュタグが入っている(新旧どちらの形でも同じ)
    const note = tweet.note_tweet?.note_tweet_results?.result;
    const hashtags = note?.entity_set?.hashtags || tweet.details?.hashtag_entities || legacy.entities?.hashtags || [];
    const media = tweet.media_entities2 || legacy.extended_entities?.media || [];
    const repost = legacy.retweeted_status_result || tweet.retweeted_status_result || tweet.retweeted_tweet_results;
    store.tweets[tweet.rest_id] = {
      text: note?.text || textOf(tweet),
      tags: hashtags.map((h) => h.text).filter(Boolean),
      // リポストは元の投稿の動画を持っていても、そのアカウントの投稿ではないので数えない
      video: !repost && media.some((m) => m.type === 'video'),
    };
  };

  // 別のポストが入っている項目。引用元・リポスト元・返信先は、そのアカウントの投稿ではないので辿らない
  const OTHER_POSTS = new Set([
    'quoted_status_result',
    'quoted_tweet_results',
    'retweeted_status_result',
    'retweeted_tweet_results',
    'reply_to_results',
  ]);

  // 応答の構造は変わりやすいので、場所を決め打ちせずポストらしい要素を探す
  const walk = (value, found, pinned) => {
    if (!value || typeof value !== 'object') return;
    // 固定ポストは、ポスト欄を読み込むたびに毎回先頭に付いてくる。投稿の並びとは無関係なので別に控える
    // (混ぜると、固定ポストが新しい場合に「1回分がまるごと期間より古い」にならず、どこまでも読み進めてしまう)
    if (value.type === 'TimelinePinEntry' || value.__typename === 'TimelinePinEntry') {
      walk(value.entry, pinned, pinned);
      return;
    }
    if (value.rest_id && typeof textOf(value) === 'string') {
      addTweet(value);
      found.push(value.rest_id);
    }
    for (const [key, child] of Object.entries(value)) {
      if (OTHER_POSTS.has(key)) continue;
      walk(child, found, pinned);
    }
  };

  // プロフィールの「ポスト」欄。2026-11 時点では UserOriginalsTimeline で読み込まれる(以前の名前は UserTweets)。
  const readProfile = (text) => {
    store.responses++;
    let json = null;
    try {
      json = JSON.parse(text);
    } catch {}
    // 回数の上限などで断られると、投稿の入っていない応答(エラーの JSON や HTML)が返る。
    // 「投稿0件」と取り違えて成功扱いにしないよう、読めた応答として数えない
    if (!json || !json.data) {
      store.bad++;
      store.lastBad = String(json?.errors ? JSON.stringify(json.errors) : text).slice(0, 120);
      return;
    }
    // found: 応答の中の投稿ID / pinned: 固定ポストのID
    const found = [];
    const pinned = [];
    walk(json, found, pinned);
    const ids = Object.keys(store.tweets);
    for (const id of ids.slice(0, Math.max(0, ids.length - MAX_TWEETS))) delete store.tweets[id];
    // 固定ポストも期間内なら拾う(一覧の重複は抽出側で除く)が、どこまで読むかの判定には使わない
    store.lastProfilePage = found;
    store.profileIds.push(...pinned, ...found);
    store.profileIds = store.profileIds.slice(-MAX_TWEETS);
    store.profilePages++;
  };
  window.__snsPatrolTap('/UserOriginalsTimeline', readProfile);
  window.__snsPatrolTap('/UserTweets', readProfile);

  // 2026-12 からの X は、プロフィールを直接開いたときの最初の1回分(最新の投稿)を通信では読み込まず、
  // ページ本体に埋め込んだスクリプトで渡す(続きはスクロールすると通信で読み込む)。スクリプトは読まれた後に消される。
  // 長いスクリプトは読み込みの途中で拾われて中身が揃っていないことがあるので、ページ本体を読み終えてからまとめて読む。
  const EMBED_MARK = 'profile_user_originals_timeline';

  // 埋め込みから、UserOriginalsTimeline の応答と同じ JSON の文字列を取り出す。形は2通りある
  const embeddedResponses = (script) => {
    const text = script.textContent || '';
    if (!text.includes(EMBED_MARK)) return [];
    // 2027-01 からの形: JSON のスクリプトに [{ result: { value: 応答 } }, …] と並ぶ
    if (script.type === 'application/json') {
      return JSON.parse(text).map((part) => JSON.stringify(part.result?.value ?? null));
    }
    // 2026-12 の形: value:"…" という文字列の中に応答が入る。
    // 文字列の書き方(\" や \n など)を元に戻す。ページに埋め込むために < などが \x3C の形になっているが、
    // この形は JSON では使えないので \u003C の形に直してから読む(\\x のような、\ そのものの後の x は直さない)
    return [...text.matchAll(/value:"((?:[^"\\]|\\.)*)"/g)].filter((m) => m[1].includes(EMBED_MARK)).map((m) =>
      JSON.parse(`"${m[1].replace(/\\(x([0-9a-fA-F]{2})|.)/g, (all, _, hex) => (hex ? `\\u00${hex}` : all))}"`)
    );
  };

  const embedded = [];
  const collectScripts = (records) => {
    for (const record of records) {
      for (const node of record.addedNodes) if (node.nodeName === 'SCRIPT' && !node.src) embedded.push(node);
    }
  };
  const observer = new MutationObserver(collectScripts);
  observer.observe(document, { childList: true, subtree: true });
  document.addEventListener(
    'DOMContentLoaded',
    () => {
      collectScripts(observer.takeRecords()); // まだ受け取っていない分も取りこぼさない
      observer.disconnect();
      for (const script of embedded.splice(0)) {
        try {
          for (const json of embeddedResponses(script)) if (json.includes(EMBED_MARK)) readProfile(json);
        } catch {
          // 形が変わって読めなくても、ページ側の動作は止めない
        }
      }
    },
    { once: true }
  );
})();
