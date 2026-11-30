/* ==========================================================================
   みんなで本をもちよって メインプログラム (app.js)
   ・モード①：お題だけ出すシンプルモード（60秒タイマー＋優しい木琴チャイム音）
   ・モード②：ルーム作成＆入室モード（親のお題選び・50文字入力・60秒無音タイマー・縦書き発表・投票）
   ========================================================================== */

const MAX_TEXT_LEN = 50;
const TIMER_SECONDS = 60;
const STORAGE_ROOM_KEY = 'byob_room_v1';
const STORAGE_MUTE_KEY = 'byob_mute_v1';

const $ = document.getElementById('app');
const base = location.origin + location.pathname;
let urlRoom = new URLSearchParams(location.search).get('room') || '';

// --- 全体状態 ---
let topTab = urlRoom ? 'room' : 'simple'; // 'simple' | 'room'
let kidsMode = false; // false: ふつう(A列), true: こどもモード(B列)
let savedName = '';
let err = '';

// モード①（シンプルモード）の状態
let simple = {
  active: false,
  loading: false,
  loadedKids: null,
  allTopics: [],
  deck: [],
  choices: [],
  selected: '',
  timerRunning: false,
  timerEnd: null,
  remSec: TIMER_SECONDS,
  lastTickSec: TIMER_SECONDS,
  muted: false
};

// 優秀作品（殿堂入り）ギャラリーの状態
let hall = {
  active: false,
  loading: false,
  items: [],
  filter: 'all', // 'all' | 'normal' | 'kids'
  viewIdx: null
};

// モード②（ルームモード）の状態
let S = null;
let me = null;
let code = null;
let serverOffsetMs = 0; // スマホ間の時計ズレ補正用
let draftText = '';
let draftRoundKey = '';

// 初期ストレージ復元
try {
  simple.muted = localStorage.getItem(STORAGE_MUTE_KEY) === '1';
  savedName = localStorage.getItem('byob_name_v1') || '';
  const saved = localStorage.getItem(STORAGE_ROOM_KEY);
  if (saved) {
    const o = JSON.parse(saved);
    if (!urlRoom || urlRoom === o.code) {
      code = o.code;
      me = o.id;
      topTab = 'room';
    }
  }
} catch (_) {}

// 画面スリープ防止（対応ブラウザのみ）
async function keepScreenAwake() {
  try {
    if (navigator.wakeLock && !document.hidden) {
      await navigator.wakeLock.request('screen');
    }
  } catch (_) {}
}
document.addEventListener('click', keepScreenAwake, { once: true });

/* ==========================================================================
   優しい木琴・オルゴール風サウンド（モード①専用・音声ファイル不要）
   ========================================================================== */
let audioCtx = null;

function ensureAudio() {
  if (simple.muted) return null;
  try {
    const Ctx = window.AudioContext || window.webkitAudioContext;
    if (!Ctx) return null;
    if (!audioCtx) audioCtx = new Ctx();
    if (audioCtx.state === 'suspended') audioCtx.resume();
    return audioCtx;
  } catch (_) {
    return null;
  }
}

function playMarimbaNote(freq, delaySec, durationSec, gainVal) {
  const ctx = ensureAudio();
  if (!ctx) return;
  const now = ctx.currentTime + (delaySec || 0);

  const osc = ctx.createOscillator();
  const harmonic = ctx.createOscillator();
  const gain = ctx.createGain();
  const hGain = ctx.createGain();

  osc.type = 'sine';
  osc.frequency.setValueAtTime(freq, now);

  harmonic.type = 'triangle';
  harmonic.frequency.setValueAtTime(freq * 2, now);
  hGain.gain.setValueAtTime(gainVal * 0.18, now);
  hGain.gain.exponentialRampToValueAtTime(0.0001, now + durationSec * 0.45);

  gain.gain.setValueAtTime(0.001, now);
  gain.gain.linearRampToValueAtTime(gainVal, now + 0.012);
  gain.gain.exponentialRampToValueAtTime(0.0001, now + durationSec);

  osc.connect(gain);
  harmonic.connect(hGain);
  hGain.connect(gain);
  gain.connect(ctx.destination);

  osc.start(now);
  harmonic.start(now);
  osc.stop(now + durationSec + 0.05);
  harmonic.stop(now + durationSec + 0.05);
}

function playSimpleStartSound() {
  if (!simple.active || simple.muted) return;
  playMarimbaNote(523.25, 0.00, 0.35, 0.14); // ド (C5)
  playMarimbaNote(659.25, 0.11, 0.45, 0.16); // ミ (E5)
}

function playSimpleTickSound() {
  if (!simple.active || simple.muted) return;
  playMarimbaNote(587.33, 0.00, 0.16, 0.06); // 控えめな木のコトン音
}

function playSimpleFinishSound() {
  if (!simple.active || simple.muted) return;
  // オルゴールのような優しい和音アルペジオ
  playMarimbaNote(523.25, 0.00, 0.55, 0.15); // C5
  playMarimbaNote(659.25, 0.14, 0.55, 0.15); // E5
  playMarimbaNote(783.99, 0.28, 0.65, 0.16); // G5
  playMarimbaNote(1046.5, 0.44, 0.95, 0.15); // C6
}

function toggleSimpleMute() {
  simple.muted = !simple.muted;
  try {
    localStorage.setItem(STORAGE_MUTE_KEY, simple.muted ? '1' : '0');
  } catch (_) {}
  if (!simple.muted) playMarimbaNote(659.25, 0, 0.3, 0.12);
  render();
}

/* ==========================================================================
   GAS 通信ヘルパー
   ========================================================================== */
function isGasConfigured() {
  return typeof GAS_URL === 'string' &&
         GAS_URL.trim() !== '' &&
         GAS_URL.indexOf('https://script.google.com/') === 0;
}

const esc = s => String(s === null || s === undefined ? '' : s)
  .replace(/[&<>"]/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));

async function callGas(a, p) {
  if (!isGasConfigured()) {
    throw new Error('GAS_NOT_CONFIGURED');
  }
  const q = new URLSearchParams({ a });
  Object.entries(p || {}).forEach(([k, v]) => {
    if (v !== null && v !== undefined) q.set(k, v);
  });
  const res = await fetch(GAS_URL + '?' + q.toString());
  const data = await res.json();
  if (data && data.serverNow) {
    serverOffsetMs = data.serverNow - Date.now();
  }
  return data;
}

function syncedNow() {
  return Date.now() + serverOffsetMs;
}

/* ==========================================================================
   本のページ コンポーネント（縦書き自動サイズ調整＆入力共通）
   ========================================================================== */
function calcVerticalSizes(topic, text, w) {
  const H = Math.round(w * 1.42);

  // お題の自動フォントサイズ計算（右カラム）
  const tLen = Math.max(1, Array.from(String(topic || '')).length);
  const tAvailH = H * 0.76;
  const tColW = w * 0.20;
  let topicFs = Math.round(w * 0.056);
  const minTopicFs = Math.max(10, Math.round(w * 0.036));
  for (let fs = topicFs; fs >= minTopicFs; fs -= 1) {
    const perCol = Math.max(1, Math.floor(tAvailH / (fs * 1.08)) - 1);
    const cols = Math.ceil(tLen / perCol);
    if (cols * fs * 1.38 <= tColW) {
      topicFs = fs;
      break;
    }
    topicFs = fs;
  }

  // 回答本文の自動フォントサイズ計算（左・中央メイン領域、最大50文字対応）
  const raw = String(text || '');
  const paras = raw.split('\n');
  const totalLen = Math.max(1, Array.from(raw.replace(/\n/g, '')).length);
  const qAvailH = H * 0.78;
  const qAvailW = w * 0.56;
  const maxFs = Math.round(w * 0.155);
  const minFs = Math.max(11, Math.round(w * 0.044));
  let quoteFs = minFs;

  for (let fs = maxFs; fs >= minFs; fs -= 1) {
    const perCol = Math.max(1, Math.floor(qAvailH / (fs * 1.08)) - 1);
    // 短い1文（11文字以下・改行なし）は1行に美しく収まるサイズを優先
    if (paras.length === 1 && totalLen <= 11 && perCol < totalLen && fs > w * 0.092) {
      continue;
    }
    let cols = 0;
    for (let i = 0; i < paras.length; i++) {
      const plen = Array.from(paras[i]).length;
      cols += Math.max(1, Math.ceil(plen / perCol));
    }
    if (cols * fs * 1.54 <= qAvailW) {
      quoteFs = fs;
      break;
    }
  }

  return { topicFs, quoteFs };
}

function renderBookPage(opts) {
  const w = opts.w || 280;
  const topic = opts.topic || '';
  const text = opts.text || '';
  const author = opts.author || '';
  const cls = opts.cls || '';
  const click = opts.click; // undefined: div, null: disabled button, string: onclick button
  const folio = opts.folio || '― 栞 ―';

  const { topicFs, quoteFs } = calcVerticalSizes(topic, text, w);
  const tag = click === undefined ? 'div' : 'button';
  const attr = click === undefined ? '' : (click === null ? 'disabled' : `onclick="${click}"`);

  return `<${tag} class="book-page ${cls}" style="--w:${w}px" ${attr}>
    <div class="book-page-inner">
      <div class="bp-topic-col">
        <span class="bp-topic-tag">お題</span>
        <div class="bp-topic-text" style="font-size:${topicFs}px">${esc(topic)}</div>
      </div>
      <div class="bp-body-col">
        <div class="bp-quote" style="font-size:${quoteFs}px">${esc(text)}</div>
        ${author ? `<div class="bp-author">${esc(author)}</div>` : ''}
      </div>
    </div>
    <div class="bp-folio">${esc(folio)}</div>
  </${tag}>`;
}

function renderInputBookPage(topic, authorName) {
  const w = Math.min(350, window.innerWidth - 28);
  const { topicFs } = calcVerticalSizes(topic, '', Math.min(300, w));
  const curLen = Array.from(draftText).length;

  return `<div class="book-wrap">
    <div class="book-page input-mode" style="--w:${w}px; width:100%; max-width:${w}px;">
      <div class="book-page-inner">
        <div class="bp-topic-col">
          <span class="bp-topic-tag">お題</span>
          <div class="bp-topic-text" style="font-size:${Math.max(15, topicFs)}px">${esc(topic)}</div>
        </div>
        <div class="bp-input-area">
          <div class="bp-input-guide">📖 本から見つけた一文を入力</div>
          <textarea id="answer-input" class="bp-textarea" maxlength="50" placeholder="ここに文章を入力（50文字まで）" oninput="onDraftInput(event)">${esc(draftText)}</textarea>
          <div class="bp-input-foot">
            <span>投稿者：${esc(authorName)}</span>
            <span id="char-count">${curLen} / ${MAX_TEXT_LEN}文字</span>
          </div>
        </div>
      </div>
    </div>
  </div>`;
}

window.onDraftInput = function(e) {
  const el = e.target;
  if (!e.isComposing) {
    const arr = Array.from(el.value);
    if (arr.length > MAX_TEXT_LEN) {
      el.value = arr.slice(0, MAX_TEXT_LEN).join('');
    }
  }
  draftText = el.value;
  const cnt = document.getElementById('char-count');
  if (cnt) cnt.textContent = `${Array.from(draftText).length} / ${MAX_TEXT_LEN}文字`;
};

/* ==========================================================================
   タイマー描画（モード①・モード②共通のほのぼのデザイン）
   ========================================================================== */
function buildTimerHtml(remMs, started, isSimpleMode) {
  if (!started) {
    if (isSimpleMode) {
      return `<div class="timer-card">
        <div class="timer-top">
          <span class="timer-label">⏳ 誰かが文章を見つけたらスタート！</span>
          <button class="ghost-warm sm" onclick="toggleSimpleMute()">${simple.muted ? '🔇 音OFF' : '🔊 音ON'}</button>
        </div>
        <button class="moss wide" onclick="startSimpleTimer()">⏱ 60秒カウントダウン開始</button>
      </div>`;
    }
    return `<div class="timer-card">
      <div class="timer-top">
        <span class="timer-label">⏳ 最初の1人が提出すると60秒カウントダウンが始まります</span>
      </div>
    </div>`;
  }

  const sec = Math.max(0, Math.ceil(remMs / 1000));
  const pct = Math.max(0, Math.min(100, (remMs / (TIMER_SECONDS * 1000)) * 100));
  let stateCls = '';
  if (remMs <= 0) stateCls = 'over';
  else if (sec <= 10) stateCls = 'danger';
  else if (sec <= 25) stateCls = 'warn';

  const statusText = remMs <= 0
    ? (isSimpleMode ? '⏰ タイムアップ！（みんなで発表しよう）' : '⏰ 時間切れ！（急いで入力してください）')
    : `⏳ 残り時間`;
  const rightText = remMs <= 0
    ? '0秒'
    : `${sec}秒`;

  return `<div class="timer-card ${stateCls}">
    <div class="timer-top">
      <span class="timer-label">${statusText}</span>
      <div style="display:flex; align-items:center; gap:8px;">
        <span class="timer-digits">${rightText}</span>
        ${isSimpleMode ? `<button class="ghost-warm sm" onclick="toggleSimpleMute()">${simple.muted ? '🔇 音OFF' : '🔊 音ON'}</button>` : ''}
      </div>
    </div>
    <div class="timer-bar-track">
      <div class="timer-bar-fill" style="width:${pct}%"></div>
    </div>
    ${isSimpleMode ? `<div class="row2" style="margin-top:10px;margin-bottom:0;">
      <button class="ghost-warm sm" onclick="resetSimpleTimer()">タイマーをリセット</button>
    </div>` : ''}
  </div>`;
}

// 250msごとの滑らかなカウントダウン更新（入力中のキーボードを絶対に閉じない安全更新）
setInterval(() => {
  // モード①のタイマー進行
  if (simple.active && simple.selected && simple.timerRunning && simple.timerEnd) {
    const remMs = simple.timerEnd - Date.now();
    const sec = Math.max(0, Math.ceil(remMs / 1000));
    if (sec !== simple.lastTickSec) {
      if (sec > 0 && sec <= 5) playSimpleTickSound();
      if (sec === 0 && simple.lastTickSec > 0) playSimpleFinishSound();
      simple.lastTickSec = sec;
    }
    const slot = document.getElementById('simple-timer-slot');
    if (slot) slot.innerHTML = buildTimerHtml(remMs, true, true);
    if (remMs <= 0) simple.timerRunning = false;
  }

  // モード②のタイマー進行（無音）
  if (S && S.phase === 'write' && S.timerEnd) {
    const remMs = S.timerEnd - syncedNow();
    const slot = document.getElementById('room-timer-slot');
    if (slot) slot.innerHTML = buildTimerHtml(remMs, true, false);
  }
}, 250);

/* ==========================================================================
   モード①（お題だけ出すシンプルモード）の操作
   ========================================================================== */
function shuffleLocal(arr) {
  const a = arr.slice();
  for (let i = a.length - 1; i > 0; i--) {
    const j = Math.floor(Math.random() * (i + 1));
    [a[i], a[j]] = [a[j], a[i]];
  }
  return a;
}

async function enterSimpleMode(forceReload = false) {
  err = '';
  simple.active = true;
  simple.selected = '';
  simple.timerRunning = false;
  simple.timerEnd = null;

  if (simple.allTopics.length === 0 || simple.loadedKids !== kidsMode || forceReload) {
    simple.loading = true;
    render();
    try {
      const r = await callGas('topics', { force: forceReload ? 1 : 0, kids: kidsMode ? 1 : 0 });
      if (r.err) throw new Error(r.err);
      simple.allTopics = Array.isArray(r.topics) ? r.topics : [];
      simple.loadedKids = kidsMode;
      simple.deck = shuffleLocal(simple.allTopics);
      if (forceReload) toast(`${kidsMode ? 'こども用' : ''}お題を読み込みました（全${simple.allTopics.length}件）`);
    } catch (e) {
      simple.loading = false;
      simple.active = false;
      err = e.message === 'GAS_NOT_CONFIGURED'
        ? 'config.js に GASのURLを設定してください'
        : 'お題の取得に失敗しました。通信環境またはGAS設定をご確認ください';
      render();
      return;
    }
    simple.loading = false;
  }

  drawSimpleFour();
  render();
}

function drawSimpleFour() {
  if (simple.deck.length < 4) {
    simple.deck = shuffleLocal(simple.allTopics);
  }
  simple.choices = simple.deck.splice(0, 4);
  simple.selected = '';
  simple.timerRunning = false;
  simple.timerEnd = null;
}

function pickSimpleTopic(idx) {
  const t = simple.choices[idx];
  if (!t) return;
  simple.selected = t;
  simple.timerRunning = false;
  simple.timerEnd = null;
  simple.lastTickSec = TIMER_SECONDS;
  render();
}

function startSimpleTimer() {
  ensureAudio();
  simple.timerEnd = Date.now() + TIMER_SECONDS * 1000;
  simple.timerRunning = true;
  simple.lastTickSec = TIMER_SECONDS;
  playSimpleStartSound();
  const slot = document.getElementById('simple-timer-slot');
  if (slot) slot.innerHTML = buildTimerHtml(TIMER_SECONDS * 1000, true, true);
}

function resetSimpleTimer() {
  simple.timerRunning = false;
  simple.timerEnd = null;
  simple.lastTickSec = TIMER_SECONDS;
  const slot = document.getElementById('simple-timer-slot');
  if (slot) slot.innerHTML = buildTimerHtml(TIMER_SECONDS * 1000, false, true);
}

function nextSimpleRound() {
  drawSimpleFour();
  render();
}

function exitSimpleMode() {
  simple.active = false;
  simple.timerRunning = false;
  simple.timerEnd = null;
  render();
}

/* ==========================================================================
   モード②（ルームモード）の通信＆アクション
   ========================================================================== */
async function act(a, p) {
  err = '';
  try {
    const r = await callGas(a, Object.assign({ code, id: me }, p || {}));
    if (r.err) {
      err = r.err;
      if (S) toast(r.err);
      render();
      return;
    }
    if (r.closed) {
      leaveRoom('');
      return;
    }
    if (r.id && r.code) {
      code = r.code;
      me = r.id;
      try {
        localStorage.setItem(STORAGE_ROOM_KEY, JSON.stringify({ code, id: me }));
      } catch (_) {}
      await poll();
      return;
    }
    if (a === 'submit' || a === 'pass') {
      draftText = '';
    }
    S = r;
    render();
  } catch (e) {
    err = e && e.message === 'GAS_NOT_CONFIGURED'
      ? 'config.js に GASのURLを設定してください'
      : '通信に失敗しました。もう一度お試しください';
    if (S) toast(err);
    render();
  }
}

function leaveRoom(msg) {
  code = null;
  me = null;
  S = null;
  draftText = '';
  err = msg || '';
  urlRoom = '';
  try { localStorage.removeItem(STORAGE_ROOM_KEY); } catch (_) {}
  try { history.replaceState(null, '', location.pathname); } catch (_) {}
  document.getElementById('modal').innerHTML = '';
  render();
}

async function poll() {
  if (!code) return;
  try {
    const r = await callGas('get', { code, id: me, v: S ? S.v : null });
    if (r.same) return;
    if (r.err) {
      leaveRoom(S && r.err === '部屋が見つかりません'
        ? '部屋が終了しました。新しい部屋を作るか、参加してください'
        : r.err);
      return;
    }

    const prev = S;
    S = r;

    // 重要：プレイヤーが文章を入力中のとき、他プレイヤーの提出でポーリング更新が来ても
    // キーボードや変換中の文字が消えないよう、上部バッジとタイマーだけを部分更新する
    const inputEl = document.getElementById('answer-input');
    if (
      prev &&
      prev.phase === 'write' &&
      S.phase === 'write' &&
      prev.round === S.round &&
      !S.mine &&
      inputEl
    ) {
      updateWriteHeaderInPlace();
      return;
    }

    render();
  } catch (_) {}
}

(async function loop() {
  try { await poll(); } catch (_) {}
  setTimeout(loop, 2000);
})();

document.addEventListener('visibilitychange', () => {
  if (!document.hidden) {
    poll();
    keepScreenAwake();
  }
});

addEventListener('resize', () => {
  // 入力中でなければ画面サイズに合わせて本のページサイズを再調整
  if (!document.getElementById('answer-input')) {
    if (S || simple.active || hall.active) render();
  }
});

function startRoomAction() {
  const nEl = document.getElementById('name');
  const cEl = document.getElementById('code');
  const n = nEl ? nEl.value.trim() : '';
  const c = cEl ? cEl.value.trim() : '';
  if (n) {
    savedName = n;
    try { localStorage.setItem('byob_name_v1', n); } catch (_) {}
  }
  c ? act('join', { name: n, code: c }) : act('create', { name: n, kids: kidsMode ? 1 : 0 });
}

/* --- モーダル＆トースト＆招待機能 --- */
let modalFn = null;
function ask(msg, okLabel, fn, noLabel) {
  modalFn = fn;
  document.getElementById('modal').innerHTML = `<div class="mback"><div class="mbox">
    <p>${msg}</p>
    <div class="row2">
      ${noLabel === null ? '' : `<button class="ghost-warm" onclick="modalNo()">${noLabel || 'やめる'}</button>`}
      <button class="terra" onclick="modalOk()">${okLabel}</button>
    </div>
  </div></div>`;
}
function modalNo() {
  modalFn = null;
  document.getElementById('modal').innerHTML = '';
}
function modalOk() {
  const f = modalFn;
  modalNo();
  if (f) f();
}

let toastT = 0;
function toast(msg) {
  const el = document.getElementById('toastbox');
  el.innerHTML = `<div id="toast">${esc(msg)}</div>`;
  clearTimeout(toastT);
  toastT = setTimeout(() => { el.innerHTML = ''; }, 3200);
}

function inviteUrl() {
  return base + '?room=' + S.code;
}

function shareRoom() {
  const u = inviteUrl();
  const t = `「みんなで本をもちよって」に参加してね！\n部屋コード: ${S.code}\n`;
  if (navigator.share) {
    navigator.share({ title: 'みんなで本をもちよって', text: t, url: u }).catch(() => {});
  } else {
    location.href = 'https://line.me/R/msg/text/?' + encodeURIComponent(t + u);
  }
}

function copyRoomUrl() {
  const u = inviteUrl();
  const fb = () => ask(`下のリンクをコピーして招待してください。<br><input readonly value="${esc(u)}" onclick="this.select()">`, '閉じる', null, null);
  try {
    (navigator.clipboard ? navigator.clipboard.writeText(u) : Promise.reject())
      .then(() => toast('招待リンクをコピーしました'))
      .catch(fb);
  } catch (_) {
    fb();
  }
}

function askPickTopic(idx) {
  if (!S || !S.topicChoices || !S.topicChoices[idx]) return;
  const t = S.topicChoices[idx];
  ask(`今回のお題をこれに決定しますか？<br><b style="font-size:18px;color:var(--terra-dark);">「${esc(t)}」</b>`, '決定する', () => act('picktopic', { idx }));
}

function askSwapTopic() {
  ask('現在のお題4つをすべて引き直しますか？<br><small>※お題チェンジは1ラウンドにつき1回だけ使えます</small>', '引き直す', () => act('swaptopic'));
}

function submitAnswer() {
  const el = document.getElementById('answer-input');
  const txt = (el ? el.value : draftText).trim();
  if (!txt) {
    toast('文章を入力してください');
    return;
  }
  act('submit', { text: txt });
}

function askPassRound() {
  ask('今回は提出せずにパスしますか？<br><small>※あなたの発表は飛ばされます（みんなの発表後の投票には参加できます）</small>', '今回は提出しない', () => act('pass'));
}

function askRVote(targetId) {
  if (!S || !S.subs) return;
  const s = S.subs.find(x => x.id === targetId);
  if (!s) return;
  ask(`次の作品に投票しますか？<br><b style="font-family:'Shippori Mincho',serif;">「${esc(s.text)}」</b><br><small>※投票後は変更できません</small>`, '投票する', () => act('rvote', { target: targetId }));
}

function askFinalVote(idx) {
  if (!S || !S.hist || !S.hist[idx]) return;
  const x = S.hist[idx];
  ask(`ベスト作品として次の作品に投票しますか？<br><b style="font-family:'Shippori Mincho',serif;">「${esc(x.text)}」</b><br><small>※投票後は変更できません</small>`, '投票する', () => act('vote', { idx }));
}


/* ==========================================================================
   優秀作品（これまでのベスト作品）ギャラリー機能
   ========================================================================== */
async function enterHallMode(forceReload = false) {
  err = '';
  hall.active = true;
  hall.viewIdx = null;
  if (hall.items.length === 0 || forceReload) {
    hall.loading = true;
    render();
    try {
      const r = await callGas('hall', {});
      if (r.err) throw new Error(r.err);
      hall.items = Array.isArray(r.items) ? r.items : [];
      if (forceReload) toast(`優秀作品を読み込みました（全${hall.items.length}件）`);
    } catch (e) {
      hall.loading = false;
      hall.active = false;
      err = e.message === 'GAS_NOT_CONFIGURED'
        ? 'config.js に GASのURLを設定してください'
        : '優秀作品の読み込みに失敗しました。GASが最新バージョンでデプロイされているかご確認ください';
      render();
      return;
    }
    hall.loading = false;
  }
  render();
}

function exitHallMode() {
  hall.active = false;
  hall.viewIdx = null;
  render();
}

function getFilteredHallItems() {
  if (hall.filter === 'kids') return hall.items.filter(x => x.kids);
  if (hall.filter === 'normal') return hall.items.filter(x => !x.kids);
  return hall.items;
}

function setHallFilter(f) {
  hall.filter = f;
  hall.viewIdx = null;
  render();
}

function openHallViewer(idx) {
  hall.viewIdx = idx;
  render();
}

function closeHallViewer() {
  hall.viewIdx = null;
  render();
}

function stepHallViewer(delta) {
  const list = getFilteredHallItems();
  if (hall.viewIdx === null || list.length === 0) return;
  const next = hall.viewIdx + delta;
  if (next >= 0 && next < list.length) {
    hall.viewIdx = next;
    render();
  }
}

function askSaveHall() {
  ask(
    '今回のベスト作品を「これまでの優秀作品」としてスプレッドシートに記録しますか？<br><small>※トップ画面の「これまでの優秀作品」からいつでも発表画面で見返せます</small>',
    '記録する',
    async () => {
      await act('savehall');
      if (S && S.hallSaved) {
        hall.items = []; // 次回ギャラリーを開いたときに最新を取得させる
        toast('🏆 優秀作品に記録しました！');
      }
    }
  );
}

function askResetRoom() {
  ask('この部屋を終了して解散しますか？<br><small>※ここまでの進行が消え、全員が最初の画面に戻ります</small>', '終了する', () => act('reset'));
}

/* ==========================================================================
   画面描画 (render)
   ========================================================================== */
function buildScoreChipsHtml() {
  if (!S) return '';
  return S.players.map(x => {
    const isParent = x.id === S.parentId && S.phase !== 'lobby' && S.phase !== 'vote' && S.phase !== 'final';
    const cls = x.passed ? 'passed' : (x.done ? 'ok' : '');
    return `<span class="${cls}">
      ${isParent ? '<i class="parent-crown" style="font-style:normal;">親</i>' : ''}
      <b>${esc(x.name)}</b>
      ${x.passed ? '<small>(パス)</small>' : ''}
    </span>`;
  }).join('');
}

function updateWriteHeaderInPlace() {
  const scoreSlot = document.getElementById('score-slot');
  if (scoreSlot) scoreSlot.innerHTML = buildScoreChipsHtml();

  const timerSlot = document.getElementById('room-timer-slot');
  if (timerSlot) {
    if (S.timerEnd) {
      timerSlot.innerHTML = buildTimerHtml(S.timerEnd - syncedNow(), true, false);
    } else {
      timerSlot.innerHTML = buildTimerHtml(TIMER_SECONDS * 1000, false, false);
    }
  }
}

function renderTopScreen() {
  const gasWarn = !isGasConfigured()
    ? `<div class="msg warn">⚠️ <b>初期設定が必要です</b><small>config.js 内の GAS_URL に、デプロイしたGASのウェブアプリURLを貼り付けてください。</small></div>`
    : '';

  return `<div class="title-card">
    <div class="title-band">BOOK PARTY GAME APP</div>
    <div class="title-body">
      <div class="leaf-deco">
        <svg width="64" height="36" viewBox="0 0 64 36" fill="none"><path d="M4 32C16 14 34 8 58 6" stroke="#5c7c3b" stroke-width="2.2" stroke-linecap="round"/><ellipse cx="22" cy="14" rx="9" ry="4.5" transform="rotate(-28 22 14)" fill="#8ba85c"/><ellipse cx="40" cy="9" rx="8" ry="4" transform="rotate(-14 40 9)" fill="#5c7c3b"/><circle cx="52" cy="18" r="3.5" fill="#d44b2b"/><circle cx="45" cy="22" r="3" fill="#a8332a"/></svg>
        <svg width="64" height="36" viewBox="0 0 64 36" fill="none"><path d="M60 32C48 14 30 8 6 6" stroke="#5c7c3b" stroke-width="2.2" stroke-linecap="round"/><ellipse cx="42" cy="14" rx="9" ry="4.5" transform="rotate(28 42 14)" fill="#8ba85c"/><ellipse cx="24" cy="9" rx="8" ry="4" transform="rotate(14 24 9)" fill="#5c7c3b"/><circle cx="12" cy="18" r="3.5" fill="#d44b2b"/><circle cx="19" cy="22" r="3" fill="#a8332a"/></svg>
      </div>

      <h1 class="game-logo">
        <span class="l-top">みんなで<span class="l-big">本</span>を</span>
        <span class="l-bot">もちよって</span>
      </h1>
      <p class="game-sub">Bring Your Own Book</p>

      <!-- 切り株と開いた本のほのぼのイラストSVG -->
      <svg class="stump-illust" width="146" height="78" viewBox="0 0 146 78" fill="none">
        <ellipse cx="73" cy="64" rx="64" ry="12" fill="#8ba85c" opacity="0.45"/>
        <path d="M38 38 L34 62 C34 67 112 67 112 62 L108 38 Z" fill="#6b4e35" stroke="#4a3525" stroke-width="2.2"/>
        <ellipse cx="73" cy="38" rx="35" ry="10" fill="#dfc397" stroke="#4a3525" stroke-width="2.2"/>
        <ellipse cx="73" cy="38" rx="25" ry="6.5" stroke="#b69364" stroke-width="1.2" stroke-dasharray="4 3"/>
        <!-- 切り株の上の本 -->
        <path d="M53 33 Q63 29 73 34 Q83 29 93 33 L95 41 Q83 37 73 42 Q63 37 51 41 Z" fill="#fffdf7" stroke="#4a3525" stroke-width="1.8"/>
        <line x1="73" y1="34" x2="73" y2="42" stroke="#d44b2b" stroke-width="2"/>
        <!-- 小さなきのこ -->
        <path d="M24 58 L24 51" stroke="#f4e9cd" stroke-width="4" stroke-linecap="round"/>
        <path d="M17 52 C17 45 31 45 31 52 Z" fill="#d44b2b" stroke="#4a3525" stroke-width="1.5"/>
        <circle cx="22" cy="49" r="1.3" fill="#fff"/>
        <circle cx="27" cy="50" r="1.1" fill="#fff"/>
      </svg>

      ${gasWarn}

      <div class="kids-box">
        <div class="kids-box-label">お題のむずかしさ</div>
        <div class="kids-switch">
          <button class="kids-btn ${!kidsMode ? 'active' : ''}" onclick="kidsMode=false;render()">📚 ふつう</button>
          <button class="kids-btn is-kids ${kidsMode ? 'active' : ''}" onclick="kidsMode=true;render()">🐣 こどもモード</button>
        </div>
      </div>

      <div class="mode-tabs">
        <button class="mode-tab ${topTab === 'simple' ? 'active' : ''}" onclick="topTab='simple';err='';render()">
          ① お題だけモード
          <small>1台のスマホで手軽に出題</small>
        </button>
        <button class="mode-tab ${topTab === 'room' ? 'active' : ''}" onclick="topTab='room';err='';render()">
          ② ルームモード
          <small>各自のスマホで入力＆発表</small>
        </button>
      </div>

      ${topTab === 'simple' ? `
        <div class="mode-panel">
          <p class="mode-desc">ランダムに表示される4つのお題から1つを選んで遊ぶシンプルモードです。優しい木琴音の60秒タイマー付き！</p>
          <button class="moss wide" onclick="enterSimpleMode(false)">お題を出して遊ぶ</button>
        </div>
      ` : `
        <div class="mode-panel">
          <p class="mode-desc">部屋を作って各自のスマホで入室します。親がお題を決め、見つけた文章を入力して順番に縦書きページで発表＆投票します。</p>
          <input id="name" placeholder="あなたの名前（10文字まで）" maxlength="10" autocomplete="off" value="${esc(savedName)}">
          <input id="code" placeholder="部屋コード（参加するときのみ入力）" inputmode="numeric" value="${esc(urlRoom)}">
          <button class="terra wide" onclick="startRoomAction()">${urlRoom ? 'この部屋に参加する' : '部屋を作る ／ 参加する'}</button>
        </div>
      `}

      <button class="hall-entry-btn" onclick="enterHallMode(true)">🏆 これまでの優秀作品を見る</button>

      ${err ? `<div class="msg warn" style="text-align:left;margin-bottom:0;">${esc(err)}</div>` : ''}
    </div>
  </div>`;
}

function renderSimpleMode() {
  if (simple.loading) {
    return `<div class="bar">
      <span>📖 お題だけモード</span>
    </div>
    <div class="msg">森の本棚からお題を集めています…🌿</div>`;
  }

  let h = `<div class="bar">
    <button class="ghost-warm sm" onclick="exitSimpleMode()">← トップへ</button>
    <span>📖 お題だけ${kidsMode ? '<span class="kids-pill">🐣 こども</span>' : ''}</span>
    <button class="ghost-warm sm" onclick="enterSimpleMode(true)">🔄 再読込</button>
  </div>`;

  if (!simple.selected) {
    h += `<div class="msg">4つのお題から、今回遊ぶお題を1つ選んでください<small>手元に好きな本を用意してから選んでね（全${simple.allTopics.length}問）</small></div>`;
    h += `<div class="topic-grid">` + simple.choices.map((t, i) => `
      <button class="topic-choice" onclick="pickSimpleTopic(${i})">
        <span class="topic-num">${i + 1}</span>
        <span>${esc(t)}</span>
      </button>
    `).join('') + `</div>`;
    h += `<button class="ghost-warm wide" onclick="nextSimpleRound()">別のお題4つを引き直す</button>`;
  } else {
    const started = simple.timerEnd !== null;
    const remMs = started ? (simple.timerEnd - Date.now()) : TIMER_SECONDS * 1000;

    h += `<div class="simple-topic-stage">
      <span class="simple-topic-badge">今回のお題</span>
      <div class="simple-topic-title">${esc(simple.selected)}</div>
    </div>`;

    h += `<div id="simple-timer-slot">${buildTimerHtml(remMs, started, true)}</div>`;

    h += `<button class="terra wide" style="margin-top:14px;" onclick="nextSimpleRound()">終了して次のお題へ →</button>`;
    h += `<button class="ghost-warm wide" onclick="simple.selected='';simple.timerRunning=false;simple.timerEnd=null;render()">← 4つのお題選択に戻る</button>`;
  }

  return h;
}

function renderRoomMode() {
  const P = S.players;
  const ph = S.phase;
  const nm = id => (P.find(x => x.id === id) || {}).name || '';
  const host = S.host === S.me;
  const isParent = S.parentId === S.me;

  // ラウンドが変わったら下書きをクリア
  const rKey = `${S.code}_${S.round}_${S.topic}`;
  if (ph === 'write' && draftRoundKey !== rKey) {
    draftRoundKey = rKey;
    draftText = '';
  }

  const phaseTitle = ph === 'lobby' ? '準備中'
    : ph === 'vote' ? '最終投票'
    : ph === 'final' ? 'ベスト作品発表'
    : `第${S.round}回 / 全${S.rounds}回`;

  let h = `<div class="bar">
    <span>🏠 部屋 <b>${esc(S.code)}</b>${S.kids ? '<span class="kids-pill">🐣 こども</span>' : ''}</span>
    <span class="bar-badge">${phaseTitle}</span>
  </div>`;

  h += `<div class="score" id="score-slot">${buildScoreChipsHtml()}</div>`;

  // 2カラム一覧用のカード幅計算（スマホ画面に2冊きれいに並ぶサイズ）
  const gridCardW = Math.max(138, Math.min(205, Math.floor((Math.min(640, window.innerWidth) - 42) / 2)));
  const singleCardW = Math.min(290, window.innerWidth - 40);

  if (ph === 'lobby') {
    h += `<div class="room-code-box">
      <div style="font-size:14px;font-weight:700;color:var(--wood-soft);">参加者が集まったら開始します（現在 ${P.length}人）</div>
      <div class="code">${esc(S.code)}</div>
      <img class="qr-img" alt="参加用QRコード" width="180" height="180" src="https://api.qrserver.com/v1/create-qr-code/?size=180x180&data=${encodeURIComponent(inviteUrl())}">
      <div class="row2">
        <button class="ghost-warm" onclick="shareRoom()">LINEなどで招待</button>
        <button class="ghost-warm" onclick="copyRoomUrl()">リンクをコピー</button>
      </div>
      <p class="hint" style="word-break:break-all;margin-bottom:0;">${esc(inviteUrl())}</p>
    </div>`;

    if (host) {
      h += `<h2>🐣 お題のむずかしさ</h2>
      <div class="row2">
        <button class="${!S.kids ? 'moss' : 'ghost-warm'}" onclick="act('setkids',{kids:0})">📚 ふつう</button>
        <button class="${S.kids ? 'terra' : 'ghost-warm'}" onclick="act('setkids',{kids:1})">🐣 こどもモード</button>
      </div>`;
      h += `<h2>📖 ラウンド数（お題の数）</h2>
      <div class="nums">` + [1, 2, 3, 4, 5, 6, 7, 8].map(n =>
        `<button class="${n === S.rounds ? 'terra' : 'ghost-warm'}" onclick="act('setrounds',{n:${n}})">${n}回</button>`
      ).join('') + `</div>
      <p class="hint">親は1ラウンドごとに自動で順番に回ります（親も大喜利に参加します）</p>
      <button class="terra wide" ${P.length < 2 ? 'disabled' : ''} onclick="act('start')">${P.length < 2 ? '2人以上集まると開始できます' : 'ゲーム開始！'}</button>`;
    } else {
      h += `<div class="msg">${S.kids ? '🐣 こどもモード・' : ''}全${S.rounds}ラウンドで遊びます。ホスト（${esc(nm(S.host))}さん）が開始するのを待っています…🌿</div>`;
    }

  } else if (ph === 'topic') {
    if (isParent) {
      h += `<div class="msg">👑 あなたが今回の「親」です！<small>4つのお題から1つ選んでください（あなたも回答に参加します）</small></div>`;
      h += `<div class="topic-grid">` + (S.topicChoices || []).map((t, i) => `
        <button class="topic-choice" onclick="askPickTopic(${i})">
          <span class="topic-num">${i + 1}</span>
          <span>${esc(t)}</span>
        </button>
      `).join('') + `</div>`;
      h += `<button class="ghost-warm wide" ${S.topicSwapped ? 'disabled' : ''} onclick="askSwapTopic()">
        ${S.topicSwapped ? 'お題チェンジ使用済み（1回まで）' : '🔄 お題を4つとも引き直す（1回のみ）'}
      </button>`;
    } else {
      h += `<div class="msg">👑 親の <b>${esc(nm(S.parentId))}</b> さんがお題を選んでいます…<small>手元の本を準備して待っていてね📖</small></div>`;
    }

  } else if (ph === 'write') {
    const timerStarted = !!S.timerEnd;
    const remMs = timerStarted ? (S.timerEnd - syncedNow()) : TIMER_SECONDS * 1000;
    h += `<div id="room-timer-slot">${buildTimerHtml(remMs, timerStarted, false)}</div>`;

    if (S.mine) {
      if (S.mine.passed) {
        h += `<div class="msg">今回は「提出しない（パス）」を選びました。<small>他のプレイヤーが入力を終えるのを待っています…</small></div>`;
        h += `<div class="simple-topic-stage" style="padding:18px;">
          <span class="simple-topic-badge">今回のお題</span>
          <div class="simple-topic-title" style="font-size:21px;">${esc(S.topic)}</div>
        </div>`;
      } else {
        h += `<div class="msg">提出しました！全員の入力が終わるのを待っています</div>`;
        h += `<div class="book-wrap">
          <div style="position:relative;">
            <div class="stamp-v">提出済</div>
            ${renderBookPage({
              topic: S.mine.topic || S.topic,
              text: S.mine.text,
              author: nm(S.me),
              w: singleCardW,
              folio: `― 第${S.round}回 ―`
            })}
          </div>
        </div>`;
      }
    } else {
      h += renderInputBookPage(S.topic, nm(S.me));
      h += `<button class="terra wide" onclick="submitAnswer()">この一文で提出する</button>`;
      h += `<button class="ghost-warm wide" onclick="askPassRound()">今回は提出しない（パス）</button>`;
    }

  } else if (ph === 'present') {
    const myTurn = S.turn === S.me;
    if (S.cur) {
      // 発表者の全画面表示（縦書き自動サイズ調整）
      const stageW = Math.floor(Math.min(window.innerWidth - 28, (window.innerHeight - 115) / 1.42));
      h += `<div class="stage">
        <div class="stagebody">
          ${renderBookPage({
            topic: S.cur.topic || S.topic,
            text: S.cur.text,
            author: nm(S.cur.id),
            w: stageW,
            folio: `― ${S.turnNum} / ${S.totalTurns} ―`
          })}
        </div>
        <div class="stagebar">
          <button class="terra wide" style="margin-top:0;" onclick="act('endshow')">発表終了（次の人へ）</button>
        </div>
      </div>`;
    } else {
      if (S.showing) {
        h += `<div class="msg">📖 <b>${esc(nm(S.turn))}</b> さんが発表中です（${S.turnNum} / ${S.totalTurns}人目）<small>発表者のスマホ画面をみんなで見ましょう！</small></div>`;
      } else if (myTurn) {
        h += `<div class="msg warn">🎤 <b>あなたの発表番です！</b>（${S.turnNum} / ${S.totalTurns}人目）<small>下のボタンを押して、スマホ画面をみんなに見せながら読み上げてください</small></div>`;
        h += `<button class="terra wide" onclick="act('reveal')">発表画面を大きく表示する</button>`;
      } else {
        h += `<div class="msg">次は <b>${esc(nm(S.turn))}</b> さんの発表です（${S.turnNum} / ${S.totalTurns}人目）<small>準備ができるのを待っています…</small></div>`;
      }

      if (S.mine && !S.mine.passed && !(S.presented || []).includes(S.me)) {
        h += `<h2>あなたの提出ページ（公開前控え）</h2>
        <div class="book-wrap">
          ${renderBookPage({
            topic: S.mine.topic || S.topic,
            text: S.mine.text,
            author: nm(S.me),
            w: Math.min(230, window.innerWidth - 60),
            folio: `― 第${S.round}回 ―`
          })}
        </div>`;
      }
    }

  } else if (ph === 'rvote') {
    const done = S.myRVote !== null;
    h += `<div style="position:relative;">
      <div class="msg">${done ? '投票しました！全員の投票を待っています' : '一番グッときた作品に投票してください（自分の作品には投票できません）'}</div>
      ${done ? '<div class="stamp-v" style="left:auto;right:12px;">投票済</div>' : ''}
    </div>`;

    h += `<div class="page-grid">` + (S.subs || []).map(s => {
      const isMine = s.id === S.me;
      const isPicked = S.myRVote === s.id;
      return `<div class="page-grid-item">
        ${renderBookPage({
          topic: s.topic || S.topic,
          text: s.text,
          author: isMine ? 'あなたの作品' : nm(s.id),
          w: gridCardW,
          cls: isMine ? 'dash' : (isPicked ? 'win' : ''),
          click: (done || isMine) ? null : `askRVote('${s.id}')`,
          folio: isMine ? '選べません' : `― 第${S.round}回 ―`
        })}
      </div>`;
    }).join('') + `</div>`;

  } else if (ph === 'rresult') {
    const R = S.rres || {};
    const last = S.round >= S.rounds;

    if (R.empty) {
      h += `<div class="msg">今回は提出された作品がありませんでした。</div>`;
    } else if (R.counts) {
      h += `<div class="msg">今回の代表作品が決まりました！<small>※同票の場合はそれぞれ最終候補に残ります</small></div>`;
    } else {
      h += `<div class="msg">今回の作品は、すべて最終投票の候補に残ります！</div>`;
    }

    if (!R.empty && S.subs && S.subs.length > 0) {
      h += `<div class="page-grid">` + S.subs.map(s => {
        const kept = (R.kept || []).includes(s.id);
        const voteLabel = R.counts ? `${R.counts[s.id] || 0}票` : '候補入り';
        return `<div class="page-grid-item">
          ${renderBookPage({
            topic: s.topic || S.topic,
            text: s.text,
            author: nm(s.id),
            w: gridCardW,
            cls: kept ? 'win' : '',
            folio: `― 第${S.round}回 ―`
          })}
          <span class="vote-pill ${kept ? 'top' : ''}">${kept ? '👑 ' : ''}${esc(nm(s.id))}（${voteLabel}）</span>
        </div>`;
      }).join('') + `</div>`;
    }

    const nextBtnLabel = last
      ? ((S.hist && S.hist.length <= 1 && S.rounds === 1) ? '結果発表へ →' : '最終投票へ →')
      : `次のラウンド（第${S.round + 1}回）へ →`;

    h += host
      ? `<button class="terra wide" onclick="act('next')">${nextBtnLabel}</button>`
      : `<p class="hint" style="text-align:center;">ホスト（${esc(nm(S.host))}さん）が次へ進めます</p>`;

  } else if (ph === 'vote') {
    const done = S.myVote !== null;
    h += `<div style="position:relative;">
      <div class="msg">${done ? '最終投票しました！全員の投票を待っています' : '全ラウンドの代表作が出揃いました！今回のベスト作品を1つ選んでください（自分の作品も選べます）'}</div>
      ${done ? '<div class="stamp-v" style="left:auto;right:12px;">投票済</div>' : ''}
    </div>`;

    h += `<div class="page-grid">` + (S.hist || []).map((x, i) => `
      <div class="page-grid-item">
        ${renderBookPage({
          topic: x.topic,
          text: x.text,
          author: nm(x.id),
          w: gridCardW,
          cls: S.myVote === i ? 'win' : '',
          click: done ? null : `askFinalVote(${i})`,
          folio: `― 第${x.r}回 ―`
        })}
      </div>
    `).join('') + `</div>`;

  } else if (ph === 'final') {
    const hist = S.hist || [];
    const votes = S.votes || [];

    if (hist.length === 0) {
      h += `<div class="verdict">全ラウンド終了！<small>今回は提出された作品がありませんでした</small></div>`;
    } else {
      const mx = Math.max(...votes, 0);
      const winIdx = hist.map((_, i) => i).filter(i => votes[i] === mx);
      const sortedIdx = hist.map((_, i) => i).sort((a, b) => (votes[b] - votes[a]) || (a - b));
      const winW = winIdx.length === 1
        ? Math.min(290, window.innerWidth - 44)
        : gridCardW;

      h += `<div class="verdict">
        🌿 今回のベスト・オブ・フレーズが決定しました！
        ${winIdx.length > 1 ? '<small>同率1位のため複数の作品が選ばれました！</small>' : ''}
      </div>`;

      h += `<div class="wins">` + winIdx.map(i => {
        const x = hist[i];
        return `<div class="wins-item">
          ${renderBookPage({
            topic: x.topic,
            text: x.text,
            author: nm(x.id),
            w: winW,
            cls: 'win',
            folio: `― 第${x.r}回 ベスト ―`
          })}
          <span class="vote-pill top" style="font-size:15px;padding:4px 16px;">👑 ${esc(nm(x.id))}（${votes[i]}票）</span>
        </div>`;
      }).join('') + `</div>`;

      h += `<h2>📚 最終ノミネート作品一覧</h2>
      <div class="page-grid">` + sortedIdx.map(i => {
        const x = hist[i];
        const isTop = votes[i] === mx;
        return `<div class="page-grid-item">
          ${renderBookPage({
            topic: x.topic,
            text: x.text,
            author: nm(x.id),
            w: gridCardW,
            cls: isTop ? 'win' : '',
            folio: `― 第${x.r}回 ―`
          })}
          <span class="vote-pill ${isTop ? 'top' : ''}">${esc(nm(x.id))}・${votes[i]}票</span>
        </div>`;
      }).join('') + `</div>`;

      // ノミネート以外の作品も含めた全ラウンド全作品一覧（振り返り用）
      const allHist = S.allHist || [];
      if (allHist.length > hist.length) {
        h += `<details class="all-works">
          <summary>📖 今回登場したすべての作品を見る（全${allHist.length}作品）</summary>
          <div class="page-grid" style="margin-top:12px;">` + allHist.map(x => `
            <div class="page-grid-item">
              ${renderBookPage({
                topic: x.topic,
                text: x.text,
                author: nm(x.id),
                w: gridCardW,
                folio: `― 第${x.r}回 ―`
              })}
            </div>
          `).join('') + `</div>
        </details>`;
      }
    }

    if (hist.length > 0) {
      if (S.hallSaved) {
        h += `<div class="hall-saved-banner">✅ 今回のベスト作品を「優秀作品」に記録しました！</div>`;
      } else if (host) {
        h += `<button class="gold wide" style="margin-top:14px;" onclick="askSaveHall()">🏆 この作品を優秀作品に記録する</button>`;
      }
    }

    h += host
      ? `<button class="terra wide" style="margin-top:12px;" onclick="act('again')">同じ部屋でもう一度遊ぶ</button>`
      : `<p class="hint" style="text-align:center;">ホスト（${esc(nm(S.host))}さん）が「もう一度遊ぶ」を選べます</p>`;
  }

  if (!S.cur) {
    h += `<button class="ghost-warm wide" style="margin-top:26px;font-size:14px;" onclick="askResetRoom()">部屋を終了して最初からやり直す</button>`;
  }

  return h;
}


function renderHallMode() {
  if (hall.loading) {
    return `<div class="bar">
      <button class="ghost-warm sm" onclick="exitHallMode()">← トップへ</button>
      <span>🏆 これまでの優秀作品</span>
      <span></span>
    </div>
    <div class="msg">スプレッドシートから優秀作品を読み込んでいます…🌿</div>`;
  }

  const list = getFilteredHallItems();

  // 全画面発表ビューア（タップした作品を大きく縦書き表示）
  if (hall.viewIdx !== null && list[hall.viewIdx]) {
    const item = list[hall.viewIdx];
    const stageW = Math.floor(Math.min(window.innerWidth - 28, (window.innerHeight - 120) / 1.42));
    const hasPrev = hall.viewIdx > 0;
    const hasNext = hall.viewIdx < list.length - 1;
    const folioText = item.date
      ? `― ${item.date}${item.kids ? '・こども' : ''} ―`
      : `― ${hall.viewIdx + 1} / ${list.length} ―`;

    return `<div class="stage">
      <div class="stagebody">
        ${renderBookPage({
          topic: item.topic,
          text: item.text,
          author: item.author,
          w: stageW,
          cls: 'win',
          folio: folioText
        })}
      </div>
      <div class="stagebar">
        <div class="stage-nav">
          <button class="ghost-warm" ${hasPrev ? '' : 'disabled'} onclick="stepHallViewer(-1)">← 前へ</button>
          <button class="terra" onclick="closeHallViewer()">一覧に戻る</button>
          <button class="ghost-warm" ${hasNext ? '' : 'disabled'} onclick="stepHallViewer(1)">次へ →</button>
        </div>
      </div>
    </div>`;
  }

  const totalAll = hall.items.length;
  const totalNormal = hall.items.filter(x => !x.kids).length;
  const totalKids = hall.items.filter(x => x.kids).length;

  let h = `<div class="bar">
    <button class="ghost-warm sm" onclick="exitHallMode()">← トップへ</button>
    <span>🏆 これまでの優秀作品</span>
    <button class="ghost-warm sm" onclick="enterHallMode(true)">🔄 再読込</button>
  </div>`;

  h += `<div class="hall-filters">
    <button class="hall-filter-btn ${hall.filter === 'all' ? 'active' : ''}" onclick="setHallFilter('all')">すべて (${totalAll})</button>
    <button class="hall-filter-btn ${hall.filter === 'normal' ? 'active' : ''}" onclick="setHallFilter('normal')">📚 ふつう (${totalNormal})</button>
    <button class="hall-filter-btn ${hall.filter === 'kids' ? 'active' : ''}" onclick="setHallFilter('kids')">🐣 こども (${totalKids})</button>
  </div>`;

  if (list.length === 0) {
    h += `<div class="msg">まだ記録された作品がありません。<small>ルームモードの結果発表画面で「🏆 この作品を優秀作品に記録する」を押すと、ここに本のページとして保存されます。</small></div>`;
    return h;
  }

  h += `<p class="hint" style="text-align:center;margin-top:0;">ページをタップすると、発表画面で大きく見返せます📖</p>`;

  const gridCardW = Math.max(138, Math.min(205, Math.floor((Math.min(640, window.innerWidth) - 42) / 2)));
  h += `<div class="page-grid">` + list.map((item, i) => `
    <div class="page-grid-item">
      ${renderBookPage({
        topic: item.topic,
        text: item.text,
        author: item.author,
        w: gridCardW,
        click: `openHallViewer(${i})`,
        folio: item.date ? `― ${item.date} ―` : '― 優秀作品 ―'
      })}
      <span class="hall-meta-pill">
        ${item.kids ? '🐣 こども' : '📚 ふつう'}${item.author ? `・${esc(item.author)}` : ''}
      </span>
    </div>
  `).join('') + `</div>`;

  return h;
}

function render() {
  if (hall.active) {
    $.innerHTML = renderHallMode();
    return;
  }
  if (simple.active) {
    $.innerHTML = renderSimpleMode();
    return;
  }
  if (S) {
    $.innerHTML = renderRoomMode();
    return;
  }
  $.innerHTML = renderTopScreen();
}

render();
