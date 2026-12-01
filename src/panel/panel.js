import browser from '../lib/browser.js';
import {
  getSettings,
  saveSettings,
  getTargets,
  saveTargets,
  getGroups,
  getGroupColors,
  getState,
  getLastRun,
  saveLastRun,
} from '../lib/storage.js';
import { ALL_GROUPS, isInGroup, validSelection, nextGroupSelection, renderGroupTabs, groupMark } from '../lib/groups.js';
import { getAdapter, describeTarget } from '../lib/adapters/index.js';
import { runPatrol } from '../lib/patrol.js';
import { openOrFocusTab } from '../lib/tabs.js';
import { formatJst, toJstInput, parseJstInput, startOfJstDay } from '../lib/time.js';
import { $, el, notify, STATUS_LABEL } from '../lib/ui.js';

const RESULTS_URL = browser.runtime.getURL('results/results.html');
const OPTIONS_URL = browser.runtime.getURL('options/options.html');

let running = false;
let stopRequested = false;
let pauseRequested = false; // 一時停止中(次の巡回先に進まない)
let currentProgress = ''; // 巡回中の巡回先の表示(一時停止を取り消したときに戻す)
// 直近の実行結果。urls は全体(巡回先をまたぐ重複なし)、rows = [{ name, status, urls, message }] は巡回先ごと。
// storage の lastRun に保存し、URL一覧は結果タブ(results)が表示する。
let run = { at: null, urls: [], rows: [] };

const selectedMode = () => document.querySelector('input[name="mode"]:checked').value;

async function renderMode() {
  const isRange = selectedMode() === 'range';
  $('rangeBox').hidden = !isRange;
  const { firstRunHours } = await getSettings();
  $('modeHint').textContent = isRange
    ? '指定した期間の投稿を取得します。'
    : `巡回先ごとの前回成功時刻から現在までの新着を取得します。初回は ${firstRunHours} 時間前まで遡ります。`;
}

// 画面の指定から runPatrol に渡す mode を作る。入力に問題があればメッセージを投げる。
function readMode() {
  if (selectedMode() === 'since') return { type: 'since' };
  const sinceMs = parseJstInput($('rangeSince').value);
  const untilMs = parseJstInput($('rangeUntil').value);
  if (sinceMs == null || untilMs == null) throw new Error('開始日時と終了日時を入力してください');
  if (sinceMs >= untilMs) throw new Error('終了日時は開始日時より後にしてください');
  return {
    type: 'range',
    sinceMs,
    untilMs,
    dedupe: $('rangeDedupe').checked,
    updateLastSuccess: $('rangeUpdate').checked,
  };
}

// 表示中のグループ(タブ)の配列。Ctrl・Shift+クリックで複数選べる。
// 一覧に出ている巡回先だけが、ALL と巡回の対象になる。
const GROUP_KEY = 'panelGroup';
let selectedGroup = [ALL_GROUPS];
let lastClickedGroup = null; // Shift+クリックの起点
try {
  const saved = JSON.parse(localStorage.getItem(GROUP_KEY) ?? 'null');
  selectedGroup = Array.isArray(saved) ? saved : [saved]; // 以前は1つだけ保存していた
} catch {}

async function renderTargets() {
  const groups = await getGroups();
  const colors = await getGroupColors();
  selectedGroup = validSelection(groups, selectedGroup);
  // グループを作っていなければタブは出さない
  $('groupTabs').hidden = groups.length === 0;
  renderGroupTabs($('groupTabs'), groups, colors, selectedGroup, (value, event) => {
    const ctrl = event.ctrlKey || event.metaKey;
    selectedGroup = nextGroupSelection(groups, selectedGroup, value, { ctrl, shift: event.shiftKey, last: lastClickedGroup });
    if (!event.shiftKey || lastClickedGroup === ALL_GROUPS) lastClickedGroup = value;
    try {
      localStorage.setItem(GROUP_KEY, JSON.stringify(selectedGroup));
    } catch {}
    renderTargets();
  });
  for (const tab of $('groupTabs').querySelectorAll('button')) tab.title = 'Ctrl・Shift+クリックで複数のタブを選べます';

  const allTargets = await getTargets();
  const targets = allTargets.filter((t) => isInGroup(t, selectedGroup));
  const box = $('targets');
  if (!targets.length) {
    const message = allTargets.length
      ? 'このグループには巡回先がありません。'
      : '巡回先がありません。「設定」から追加してください。';
    box.replaceChildren(el('p', { className: 'hint', textContent: message }));
    syncCheckAll();
    updateTargetsFade();
    return;
  }
  // 途中で別の描画が始まっても行が混ざらないよう、作り終えてからまとめて差し替える
  const rows = [];
  for (const target of targets) {
    const adapter = getAdapter(target.site);
    const state = await getState(target.id);
    const checkbox = el('input', { type: 'checkbox', checked: target.enabled !== false });
    checkbox.dataset.targetId = target.id;
    checkbox.addEventListener('change', () => {
      syncCheckAll();
      saveChecks();
    });
    rows.push(
      el(
        'label',
        { className: 'target' },
        checkbox,
        el('span', { className: `site site-${target.site}`, textContent: adapter.label }),
        el('span', { className: 'name', textContent: describeTarget(target), translate: false }),
        el('span', { className: 'muted', textContent: `前回: ${formatJst(state.lastSuccessAt)}` }),
        groupMark(groups, colors, target.group)
      )
    );
  }
  box.replaceChildren(...rows);
  // 描画の途中で巡回が始まっていた場合も、巡回中は操作できない状態にそろえる
  if (running) setRunning(true);
  syncCheckAll();
  updateTargetsFade();
}

// チェックの状態を巡回先の enabled として保存し、次回も同じ選択で始められるようにする
async function saveChecks() {
  const checks = new Map(
    [...$('targets').querySelectorAll('input')].map((cb) => [cb.dataset.targetId, cb.checked])
  );
  const targets = await getTargets();
  for (const t of targets) if (checks.has(t.id)) t.enabled = checks.get(t.id);
  await saveTargets(targets);
}

// ALL のチェックは、巡回先がすべて選ばれているときだけ入った状態にする
function syncCheckAll() {
  const boxes = [...$('targets').querySelectorAll('input')];
  const checked = boxes.filter((cb) => cb.checked).length;
  $('checkAll').checked = boxes.length > 0 && checked === boxes.length;
  // 折りたたんでいても選択状況が分かるよう、見出しに件数を出す
  $('targetsSummary').textContent = boxes.length ? `${checked} / ${boxes.length} 件を選択` : '';
}

function setAllChecks(value) {
  for (const cb of $('targets').querySelectorAll('input')) cb.checked = value;
  syncCheckAll();
  saveChecks();
}

// 巡回先の一覧の折りたたみ。開閉の状態はこのブラウザに覚えさせる。
const COLLAPSED_KEY = 'targetsCollapsed';

const isTargetsCollapsed = () => $('targets').closest('.card').classList.contains('collapsed');

// 折りたたみ中、隠れている続きがあるときだけ下端を薄くする
function updateTargetsFade() {
  const list = $('targets');
  list.classList.toggle('faded', isTargetsCollapsed() && list.scrollHeight > list.clientHeight + 1);
}

function setTargetsCollapsed(collapsed) {
  $('targets').closest('.card').classList.toggle('collapsed', collapsed);
  $('toggleTargets').textContent = collapsed ? '▶' : '▼';
  updateTargetsFade();
  try {
    localStorage.setItem(COLLAPSED_KEY, collapsed ? '1' : '');
  } catch {}
}

// 巡回状況は1巡回先1行。URLそのものは結果タブで見る。
function renderRun() {
  $('results').replaceChildren(
    ...run.rows.flatMap((row) => {
      const line = el(
        'div',
        { className: 'target' },
        el('span', { className: 'name', textContent: row.name, title: row.name, translate: false }),
        el('span', { className: `status-${row.status}`, textContent: STATUS_LABEL[row.status] }),
        el('span', { className: 'muted', textContent: row.status === 'running' ? '' : `${row.urls.length}件` })
      );
      // うまくいかなかった巡回先だけ理由を出す
      const failed = row.status === 'fail' || row.status === 'partial';
      return failed ? [line, el('div', { className: 'hint', textContent: row.message })] : [line];
    })
  );
  $('runSummary').textContent = run.at ? `${formatJst(run.at)} 実行 / 合計 ${run.urls.length}件` : '';
}

function setRunning(value) {
  running = value;
  // 巡回中は「巡回開始」のボタンが「一時停止」「再開」のボタンになる
  $('start').disabled = false;
  $('start').textContent = value ? '一時停止' : '巡回開始';
  $('stop').disabled = !value;
  if (!value) pauseRequested = false;
  for (const cb of $('targets').querySelectorAll('input')) cb.disabled = value;
  $('checkAll').disabled = value;
  for (const tab of $('groupTabs').querySelectorAll('button')) tab.disabled = value;
  for (const radio of document.querySelectorAll('input[name="mode"]')) radio.disabled = value;
  for (const input of $('rangeBox').querySelectorAll('input')) input.disabled = value;
}

// 結果タブ・設定タブは、すでに開いていればそれを前面に出す(なければこのウィンドウに開く)
async function openPage(url) {
  const win = await browser.windows.getCurrent();
  await openOrFocusTab(url, win.id);
}

const openResults = () => openPage(RESULTS_URL);

const targetName = (target) => `${getAdapter(target.site).label} ${describeTarget(target)}`;

// 同時巡回のために開いたウィンドウ。巡回の途中で操作画面が閉じられたときも閉じる
let extraWindowIds = [];
const closeExtraWindows = () => {
  for (const id of extraWindowIds) browser.windows.remove(id).catch(() => {});
  extraWindowIds = [];
};
window.addEventListener('pagehide', closeExtraWindows);

const waitTimers = new Map(); // 列(ウィンドウ)ごとの、次の巡回先までの残り秒数の表示を更新するタイマー
const clearWaitTimers = () => {
  for (const timer of waitTimers.values()) clearInterval(timer);
  waitTimers.clear();
};

// 巡回の列を作る。通常は操作画面のウィンドウで全件を1件ずつ回す1列。
// 設定「サイトごとに別ウィンドウで同時に巡回する」のときは、サイトごとに1列にして同時に進める。
// 先頭の列は操作画面のウィンドウを使い、残りの列には少しずつずらした新しいウィンドウを開く
// (Instagram・TikTok は、タブが表示されていないと読み込みが止まるため、列ごとに別ウィンドウにする。
//  どのウィンドウも一部が画面に見えていれば、それぞれの巡回タブが「表示中」として扱われる)。
async function openLanes(targets, settings, win) {
  if (!settings.parallelSites) return [{ label: '', windowId: win.id, inPanelWindow: true, targets }];
  const sites = [...new Set(targets.map((t) => t.site))];
  const lanes = [];
  for (const [i, site] of sites.entries()) {
    const laneTargets = targets.filter((t) => t.site === site);
    const label = getAdapter(site).label;
    if (i === 0) {
      lanes.push({ label, windowId: win.id, inPanelWindow: true, targets: laneTargets });
      continue;
    }
    const size = { url: 'about:blank', width: win.width, height: win.height, focused: false };
    let opened;
    try {
      opened = await browser.windows.create({ ...size, left: (win.left ?? 0) + 60 * i, top: (win.top ?? 0) + 60 * i });
    } catch {
      // ずらした位置が画面の外にはみ出して開けない場合は、位置をブラウザに任せる
      opened = await browser.windows.create(size);
    }
    extraWindowIds.push(opened.id);
    lanes.push({ label, windowId: opened.id, inPanelWindow: false, targets: laneTargets });
  }
  return lanes;
}

async function start() {
  const checkedIds = new Set(
    [...$('targets').querySelectorAll('input:checked')].map((cb) => cb.dataset.targetId)
  );
  const targets = (await getTargets()).filter((t) => checkedIds.has(t.id));
  if (!targets.length) {
    $('progress').textContent = '巡回先を1つ以上選んでください';
    return;
  }
  let mode;
  try {
    mode = readMode();
  } catch (e) {
    $('progress').textContent = e.message;
    return;
  }

  const settings = await getSettings();
  const win = await browser.windows.getCurrent();
  const panelTab = await browser.tabs.getCurrent();
  const seen = new Set();
  run = { at: Date.now(), urls: [], rows: [] };
  stopRequested = false;
  pauseRequested = false;
  setRunning(true);
  renderRun();

  let lanes = [];
  try {
    lanes = await openLanes(targets, settings, win);
    // 列ごとの進み具合を「X: 2 / 5 : … / TikTok: …」のように並べて出す(1列のときは列の名前を付けない)
    const laneText = new Map();
    const showProgress = () => {
      if (stopRequested) return; // 停止の案内を上書きしない
      currentProgress = lanes
        .filter((lane) => laneText.has(lane))
        .map((lane) => (lanes.length > 1 ? `${lane.label}: ` : '') + laneText.get(lane))
        .join(' / ');
      $('progress').textContent = currentProgress;
    };
    const rowOf = new Map(); // 巡回先 → run.rows の位置(列が同時に進むため、巡回先の順番とは対応しない)

    await Promise.all(lanes.map((lane) => {
      const total = lane.targets.length;
      return runPatrol({
        targets: lane.targets,
        mode,
        windowId: lane.windowId,
        settings,
        shouldStop: () => stopRequested,
        shouldPause: () => pauseRequested,
        onStart(index, target) {
          clearInterval(waitTimers.get(lane));
          const name = targetName(target);
          rowOf.set(target, run.rows.length);
          run.rows.push({ name, status: 'running', urls: [], message: '', order: targets.indexOf(target) });
          laneText.set(lane, `${index + 1} / ${total} : ${name}`);
          showProgress();
          renderRun();
        },
        onResult(index, target, result) {
          // 複数の巡回先で同じ投稿が見つかったら、巡回先ごとの一覧には両方に、全体の一覧には1回だけ載せる
          for (const url of result.urls) {
            if (!seen.has(url)) {
              seen.add(url);
              run.urls.push(url);
            }
          }
          Object.assign(run.rows[rowOf.get(target)], {
            status: result.status,
            urls: result.urls,
            message:
              result.message ||
              `${formatJst(result.range.sinceMs)} 〜 ${formatJst(result.range.untilMs)}`,
          });
          if (index === total - 1) {
            laneText.set(lane, `${total} / ${total} 完了`);
            showProgress();
          }
          renderRun();
          saveLastRun(run);
          // 巡回タブを閉じると隣のタブが前面に来てしまうので、待機中は操作画面に戻す
          if (lane.inPanelWindow) browser.tabs.update(panelTab.id, { active: true }).catch(() => {});
        },
        // 待機中も、いま何件目まで終わったかと次の巡回先が分かるように、残り秒数を数えながら出す
        onWait(seconds, index) {
          const next = `${index + 2} / ${total} : ${targetName(lane.targets[index + 1])}`;
          let left = seconds;
          const show = () => {
            laneText.set(
              lane,
              pauseRequested
                ? `${index + 1} / ${total} 完了 ・ 一時停止中(「再開」で ${next} から続けます)`
                : `${index + 1} / ${total} 完了 ・ 次は ${next}(あと ${left} 秒)`
            );
            showProgress();
          };
          show();
          clearInterval(waitTimers.get(lane));
          waitTimers.set(lane, setInterval(() => {
            left = Math.max(0, left - 1);
            show();
          }, 1000));
        },
      });
    }));
    const failed = run.rows.filter((r) => r.status !== 'ok').length;
    $('progress').textContent =
      (stopRequested ? '停止しました' : '完了') +
      ` : ${run.urls.length}件` +
      (failed ? ` / 成功以外 ${failed}件` : '');
  } catch (e) {
    $('progress').textContent = `エラーで中断しました: ${e.message || e}`;
  } finally {
    clearWaitTimers();
    closeExtraWindows();
    // 同時巡回では終わった順に並ぶので、巡回先の一覧の順に並べ直す(全体の一覧も同じ順にする)
    if (lanes.length > 1) {
      run.rows = run.rows.sort((a, b) => a.order - b.order);
      run.urls = [...new Set(run.rows.flatMap((row) => row.urls))];
    }
    run.rows = run.rows.map(({ order, ...row }) => row);
    await saveLastRun(run);
    setRunning(false);
    await renderTargets();
    if (run.rows.length) await openResults();
  }
}

$('start').addEventListener('click', async () => {
  if (running) return togglePause();
  // Firefox系はサイトへのアクセス権限が最初は付いていないので、ここで許可を求める(許可済みなら何も出ない)。
  // Firefox はクリック直後でないと許可ダイアログを出せないため、他の処理より先に呼ぶ。
  const origins = browser.runtime.getManifest().host_permissions;
  let granted;
  try {
    granted = await browser.permissions.request({ origins });
  } catch {
    granted = await browser.permissions.contains({ origins });
  }
  if (!granted) {
    $('progress').textContent = '巡回先のサイトへのアクセスが許可されていないため、巡回できません';
    return;
  }
  start();
});

// 一時停止: いまの巡回先が終わったら、「再開」を押すまで次に進まない
function togglePause() {
  pauseRequested = !pauseRequested;
  $('start').textContent = pauseRequested ? '再開' : '一時停止';
  const progress = $('progress');
  if (pauseRequested && progress.textContent === currentProgress) {
    progress.textContent = '一時停止します…(いまの巡回先が終わったら止まります)';
  } else if (!pauseRequested && progress.textContent.startsWith('一時停止します')) {
    progress.textContent = currentProgress;
  }
}

$('stop').addEventListener('click', () => {
  stopRequested = true;
  $('stop').disabled = true;
  $('start').disabled = true; // 止まるまでは一時停止もできない
  $('progress').textContent = '停止しています…(ここまでに取れた分は結果に残ります)';
});

$('openResults').addEventListener('click', openResults);
$('openOptions').addEventListener('click', (e) => {
  e.preventDefault();
  openPage(OPTIONS_URL);
});
$('checkAll').addEventListener('change', () => setAllChecks($('checkAll').checked));
$('toggleTargets').addEventListener('click', () => setTargetsCollapsed(!isTargetsCollapsed()));

$('saveBounds').addEventListener('click', async () => {
  const win = await browser.windows.getCurrent();
  const settings = await getSettings();
  settings.window = { left: win.left, top: win.top, width: win.width, height: win.height };
  await saveSettings(settings);
  notify('ウィンドウの位置とサイズを記憶しました');
});

// 設定画面で巡回先が変わったら一覧に反映する(巡回中は触らない)
browser.storage.onChanged.addListener((changes) => {
  if (running) return;
  if (changes.targets || changes.groups || changes.groupColors) renderTargets();
  if (changes.settings) renderMode();
});

for (const radio of document.querySelectorAll('input[name="mode"]')) {
  radio.addEventListener('change', renderMode);
}

window.addEventListener('beforeunload', (e) => {
  if (running) e.preventDefault();
});

(async () => {
  const lastRun = await getLastRun();
  if (lastRun) {
    // 巡回中に閉じられた場合の「巡回中…」は残さない
    lastRun.rows = lastRun.rows
      .filter((r) => r.status !== 'running')
      .map((r) => ({ ...r, urls: r.urls || [] })); // urls を持たない旧形式の保存データ対策
    run = lastRun;
  }
  // 範囲指定の初期値: 今日の0時 〜 現在
  $('rangeSince').value = toJstInput(startOfJstDay(Date.now()));
  $('rangeUntil').value = toJstInput(Date.now());
  let collapsed = false;
  try {
    collapsed = !!localStorage.getItem(COLLAPSED_KEY);
  } catch {}
  setTargetsCollapsed(collapsed);
  renderRun();
  await renderMode();
  await renderTargets();
})();
