// =============================================================
// app.js — アプリ本体（起動処理・UI・各モジュールのつなぎ込み）
// =============================================================

import * as db from './db.js';
import { Recorder, DEFAULT_SETTINGS } from './recorder.js';
import { MapView, BASEMAPS, DEFAULT_BASEMAP } from './mapview.js';
import { Playback } from './playback.js';
import * as backup from './backup.js';
import * as lock from './lock.js';
import * as storage from './storage.js';
import { PocketMode } from './pocket.js';
import {
  $, el, haversine, fmtDistance, fmtDuration, dateKey, fmtDateKey, fmtTime, fmtDateTime, colorForIndex,
} from './util.js';

const APP_VERSION = '1.2.0';

// このモジュールが読み込めた＝起動できたので、起動失敗の案内を消す
document.getElementById('boot-error')?.remove();

// ---------- 状態 ----------
const state = {
  tracks: new Map(),      // trackId → { ...track, points: [] }
  segments: [],           // 全セグメント（1トラック×1日付）
  dates: [],              // 記録のある日付キー（昇順）
  selected: null,         // 表示する日付の Set（null = すべて）
  settings: { ...DEFAULT_SETTINGS, skipGaps: true, basemap: DEFAULT_BASEMAP },
  recStartedAt: 0,
  lastFix: null,
  centeredOnce: false,
  persist: null,
};

const recorder = new Recorder();
let mapView;
let playback;
let pocket;

// =============================================================
// 起動
// =============================================================
async function main() {
  // 0) Service Worker（オフライン対応・地図タイルのキャッシュ）
  //    一度開けばスマホ単体で動くよう、最初に準備を始める
  if ('serviceWorker' in navigator) {
    navigator.serviceWorker.register('sw.js').catch((e) => console.warn('SW登録失敗', e));
  }

  // 1) パスコードロック（設定されていれば解除まで待つ）
  await lock.initLock();

  // 2) 設定を読み込む
  const saved = await db.getMeta('settings', null);
  if (saved) Object.assign(state.settings, saved);
  applySettingsToRecorder();

  // 3) 地図とタイムライン
  mapView = new MapView('map');
  mapView.onFollowChange = (on) => $('#btn-locate').classList.toggle('active', on);
  mapView.onTileStatus = onTileStatus;
  watchDockHeight();
  playback = new Playback($('#slider'), onTimeline);
  playback.skipGaps = state.settings.skipGaps;
  playback.onPlayState = (playing) => {
    $('#play-icon').setAttribute('href', playing ? '#i-pause' : '#i-play');
    $('#btn-play').setAttribute('aria-label', playing ? '一時停止' : '再生');
  };

  // 4) 記録データを読み込んで描画
  await loadAll();
  // 表示する場所が決まってから地図タイルを読み込む（使わない場所の地図を取りに行かない）
  const showBasemap = () => mapView.setBasemap(state.settings.basemap);
  if (mapView.fitToData()) {
    state.centeredOnce = true;
    showBasemap();
  } else {
    // 記録がないときは前回見ていた場所を出す。それもなければ現在地を少しだけ待つ
    const last = await db.getMeta('lastView', null);
    if (last) {
      mapView.map.setView([last.lat, last.lng], last.zoom);
      showBasemap();
    } else {
      setTimeout(showBasemap, 1500);
    }
  }
  // 見ている場所を端末内に覚えておく
  let viewTimer = 0;
  mapView.map.on('moveend', () => {
    clearTimeout(viewTimer);
    viewTimer = setTimeout(() => {
      const c = mapView.map.getCenter();
      db.setMeta('lastView', { lat: c.lat, lng: c.lng, zoom: mapView.map.getZoom() }).catch(() => {});
    }, 500);
  });

  // 5) UIのイベントを設定
  pocket = new PocketMode(pocketStatus, onPocketChange);
  bindUI();

  // 6) 現在地の表示を始める（記録はしない）
  recorder.onPosition = onPosition;
  recorder.onPoint = onRecordedPoint;
  recorder.onReject = (p, why) => { $('#rec-detail').textContent = `捨てた点: ${why}`; };
  recorder.onError = onGeoError;
  recorder.onWakeLock = (on) => {
    $('#rec-wake').textContent = recorder.wakeLockSupported
      ? `画面ロック防止: ${on ? 'ON' : 'OFF'}`
      : '画面ロック防止: 非対応';
  };
  recorder.onWakeLock(false);
  if (recorder.supported) recorder.startPreview();
  else $('#rec-detail').textContent = 'この端末では位置情報が使えません';

  // 7) データを守るための処理
  state.persist = await storage.requestPersist();
  await checkResume();
  await showStartupBanners();

  setInterval(tickRecording, 1000);
  window.addEventListener('resize', () => mapView.invalidate());
}

// =============================================================
// データの読み込みとモデル作成
// =============================================================
async function loadAll() {
  const list = await backup.collectAll();
  state.tracks = new Map(list.map((t) => [t.id, t]));
  rebuildSegments();
  render();
}

/** トラックを日付ごとのセグメントに分ける */
function rebuildSegments() {
  const segs = new Map();
  const dateSet = new Set();
  for (const tr of state.tracks.values()) {
    for (const p of tr.points) {
      const d = dateKey(p.t);
      dateSet.add(d);
      const key = `${tr.id}|${d}`;
      let s = segs.get(key);
      if (!s) { s = { key, trackId: tr.id, date: d, points: [], cum: [] }; segs.set(key, s); }
      pushPoint(s, p);
    }
  }
  state.dates = [...dateSet].sort();
  const colorIdx = new Map(state.dates.map((d, i) => [d, i]));
  state.segments = [...segs.values()].sort((a, b) => a.points[0].t - b.points[0].t);
  for (const s of state.segments) s.color = colorForIndex(colorIdx.get(s.date));
  // 選択中の日付のうち、消えたものは外す
  if (state.selected) {
    for (const d of [...state.selected]) if (!dateSet.has(d)) state.selected.delete(d);
  }
}

/** セグメントに点を足す（累積距離も更新） */
function pushPoint(seg, p) {
  const n = seg.points.length;
  const prev = n ? seg.points[n - 1] : null;
  seg.points.push(p);
  seg.cum.push(prev ? seg.cum[n - 1] + haversine(prev.lat, prev.lng, p.lat, p.lng) : 0);
}

function visibleSegments() {
  return state.selected ? state.segments.filter((s) => state.selected.has(s.date)) : state.segments;
}

/** 表示を作り直す */
function render() {
  const vis = visibleSegments();
  mapView.setSegments(vis);
  const times = [];
  for (const s of vis) for (const p of s.points) times.push(p.t);
  times.sort((a, b) => a - b);
  playback.setTimes(times);
  updateTimelineLabels(times);
  updateFilterLabel();
  playback.emit();
}

function updateTimelineLabels(times) {
  if (!times.length) {
    $('#tl-start').textContent = '--:--';
    $('#tl-end').textContent = '--:--';
    return;
  }
  const multi = dateKey(times[0]) !== dateKey(times[times.length - 1]);
  const f = (t) => (multi ? `${new Date(t).getMonth() + 1}/${new Date(t).getDate()} ` : '') + fmtTime(t).slice(0, 5);
  $('#tl-start').textContent = f(times[0]);
  $('#tl-end').textContent = f(times[times.length - 1]);
}

function updateFilterLabel() {
  let label;
  if (!state.selected) label = state.dates.length ? `すべての日付（${state.dates.length}日）` : 'まだ記録がありません';
  else if (state.selected.size === 0) label = '日付が選ばれていません';
  else if (state.selected.size === 1) label = fmtDateKey([...state.selected][0]);
  else label = `${state.selected.size}日分を表示中`;
  $('#filter-label').textContent = label;
}

// =============================================================
// 地図タイルの読み込み状態
// =============================================================
/** 表示範囲のタイルがすべて失敗したら案内を出し、1枚でも読めたら消す */
function onTileStatus(ok, err) {
  const box = $('#map-error');
  if (ok) { box.hidden = true; return; }
  const name = BASEMAPS[state.settings.basemap]?.label || '地図';
  let msg;
  if (err?.status === 403) {
    msg = `${name}のサーバーに取得を断られました（403）。しばらくたってから再読み込みするか、地図の種類を変えてください。`;
  } else if (err?.status === 504 || !navigator.onLine) {
    msg = 'オフラインのため、この範囲の地図はまだ保存されていません。一度表示した範囲はオフラインでも表示できます。';
  } else if (err?.status) {
    msg = `${name}のサーバーでエラーが起きました（${err.status}）。しばらくたってから再読み込みしてください。`;
  } else {
    msg = '通信できませんでした。電波の状態を確認して、再読み込みしてください。';
  }
  $('#map-error-msg').textContent = msg;
  box.hidden = false;
}

/** 下のドックの高さに合わせて、地図のクレジット表記などの位置を調整する */
function watchDockHeight() {
  const dock = document.querySelector('.dock');
  const apply = () => document.documentElement.style.setProperty('--dock-h', `${dock.offsetHeight + 12}px`);
  apply();
  if ('ResizeObserver' in window) new ResizeObserver(apply).observe(dock);
}

// =============================================================
// タイムライン（再生）
// =============================================================
function onTimeline(realT, atEnd) {
  const t = atEnd ? Infinity : realT;
  const head = mapView.showUpTo(t);
  // 末尾（全部表示）のときは再生ヘッドを隠す
  mapView.setHead(atEnd && !playback.playing ? null : head);
  if (playback.playing) mapView.keepInView(head);

  // 時刻ラベル
  if (playback.empty) $('#tl-now').textContent = '記録なし';
  else if (atEnd) $('#tl-now').textContent = 'すべて';
  else {
    const multi = state.dates.length > 1;
    $('#tl-now').textContent = (multi ? `${new Date(realT).getMonth() + 1}/${new Date(realT).getDate()} ` : '') + fmtTime(realT);
  }
  updateStats(t);
}

/** 表示中の足跡の距離と時間（時刻 t まで） */
function updateStats(t) {
  let dist = 0, dur = 0;
  for (const s of visibleSegments()) {
    const n = countUpTo(s.points, t);
    if (n > 0) {
      dist += s.cum[n - 1];
      dur += s.points[n - 1].t - s.points[0].t;
    }
  }
  $('#stat-dist').textContent = fmtDistance(dist);
  $('#stat-time').textContent = fmtDuration(dur);
}

function countUpTo(points, t) {
  let lo = 0, hi = points.length;
  while (lo < hi) { const m = (lo + hi) >> 1; if (points[m].t <= t) lo = m + 1; else hi = m; }
  return lo;
}

// =============================================================
// 位置情報
// =============================================================
function onPosition(p) {
  state.lastFix = p;
  mapView.setCurrent(p);
  if (!state.centeredOnce) {
    state.centeredOnce = true;
    mapView.map.setView([p.lat, p.lng], 17);
    mapView.setBasemap(state.settings.basemap); // まだなら、ここで地図を読み込む
  }
  if (!recorder.recording) {
    $('#rec-detail').textContent = `GPS: ±${Math.round(p.acc)}m`;
  }
}

/** 記録した点を表示に反映する */
function onRecordedPoint(p) {
  db.getMeta('firstRecordAt', null).then((v) => { if (v == null) db.setMeta('firstRecordAt', p.t); });
  let tr = state.tracks.get(p.trackId);
  if (!tr) {
    tr = { id: p.trackId, startedAt: p.t, endedAt: p.t, source: 'gps', name: '', points: [] };
    state.tracks.set(p.trackId, tr);
  }
  tr.points.push(p);
  tr.endedAt = p.t;

  const d = dateKey(p.t);
  const seg = state.segments.find((s) => s.trackId === p.trackId && s.date === d);
  if (state.selected && !state.selected.has(d)) state.selected.add(d); // 記録中の日は必ず表示
  if (!seg) {
    // 新しい日付・新しいトラック → 作り直す
    rebuildSegments();
    render();
  } else {
    pushPoint(seg, p);
    mapView.refreshSegment(seg);
    const wasAtEnd = playback.atEnd;
    const times = [...playback.real, p.t];
    if (times.length > 1 && p.t < times[times.length - 2]) times.sort((a, b) => a - b);
    playback.setTimes(times, true);
    updateTimelineLabels(times);
    if (wasAtEnd) playback.emit();
  }
  updateRecInfo();
}

function onGeoError(err) {
  if (err && err.code === 1) {
    $('#rec-detail').textContent = '位置情報が許可されていません';
    showBanner('geo-denied', '位置情報の利用が許可されていません。ブラウザ（または端末の設定）で、このサイトの位置情報を「許可」にしてください。', [], true);
  } else if (err && err.code === 2) {
    $('#rec-detail').textContent = 'GPSの電波を受信できません';
  } else if (err && err.code === 3) {
    $('#rec-detail').textContent = 'GPS: 応答待ち…';
  } else {
    console.error(err);
    toast('エラー: ' + (err?.message || err));
  }
}

// =============================================================
// 記録の開始・停止
// =============================================================
async function startRecording(resumeId = null) {
  try {
    await recorder.start(resumeId);
  } catch (e) {
    toast(e.message);
    return;
  }
  const tr = await db.getTrack(recorder.trackId);
  state.recStartedAt = resumeId && tr ? tr.startedAt : Date.now();
  if (!state.tracks.has(recorder.trackId) && tr) state.tracks.set(tr.id, { ...tr, points: [] });
  // 今日が表示対象に入っていなければ入れる
  if (state.selected) { state.selected.add(dateKey(Date.now())); render(); }
  playback.seekToEnd();
  if (state.lastFix) mapView.centerOnCurrent();
  hideBanner('resume');
  updateRecButton();
  updateRecInfo();
  if (!sessionStorage.getItem('rec-warned')) {
    sessionStorage.setItem('rec-warned', '1');
    toast('記録中はこの画面を表示したままにしてください（画面を消すと止まることがあります）', 6000);
  }
}

async function stopRecording() {
  const id = await recorder.stop();
  const tr = state.tracks.get(id);
  // 点が1つもないトラックは消す
  if (tr && tr.points.length === 0) {
    await db.deleteTrack(id);
    state.tracks.delete(id);
  } else if (tr) {
    toast(`記録を保存しました（${fmtDistance(trackDistance(tr))}）`);
  }
  updateRecButton();
  updateRecInfo();
}

function updateRecButton() {
  const on = recorder.recording;
  $('#btn-rec').classList.toggle('on', on);
  $('#btn-rec').setAttribute('aria-pressed', String(on));
  $('#rec-label').textContent = on ? '記録停止' : '記録開始';
  document.body.classList.toggle('recording', on);
  $('#btn-pocket').hidden = !on;
  if (!on) pocket.exit();
}

/** ポケットモードの画面に出す状態 */
function pocketStatus() {
  const pts = state.tracks.get(recorder.trackId)?.points || [];
  const last = pts.length ? `最後の記録: ${fmtDuration(Date.now() - pts[pts.length - 1].t)}前` : 'GPSを待っています';
  return `記録中 ${fmtClock(Date.now() - state.recStartedAt)}\n${$('#rec-dist').textContent}・${last}`;
}

/** ポケットモードの開始・解除：画面が自動で消えないようにする */
async function onPocketChange(on) {
  recorder.forceWakeLock = on;
  if (!on) {
    if (!state.settings.wakeLock) recorder.releaseWakeLock();
    mapView.invalidate();
    return;
  }
  await recorder.requestWakeLock();
  if (!recorder.wakeLock || recorder.wakeLock.released) {
    pocket.note('この端末では、画面が自動で消えるのを防げませんでした。省電力モードを切るか、端末の自動ロックを「なし」にしてください。');
  }
}

function trackDistance(tr) {
  let d = 0;
  for (let i = 1; i < tr.points.length; i++) {
    const a = tr.points[i - 1], b = tr.points[i];
    d += haversine(a.lat, a.lng, b.lat, b.lng);
  }
  return d;
}

function updateRecInfo() {
  if (!recorder.recording) {
    $('#rec-state').textContent = '待機中';
    $('#rec-dist').textContent = '—';
    if (state.lastFix) $('#rec-detail').textContent = `GPS: ±${Math.round(state.lastFix.acc)}m`;
    return;
  }
  const tr = state.tracks.get(recorder.trackId);
  const n = tr ? tr.points.length : 0;
  $('#rec-dist').textContent = tr ? fmtDistance(trackDistance(tr)) : '0 m';
  const acc = state.lastFix ? `±${Math.round(state.lastFix.acc)}m` : '—';
  $('#rec-detail').textContent = `GPS ${acc}・${n}点`;
}

function tickRecording() {
  if (!recorder.recording) return;
  $('#rec-state').textContent = `記録中 ${fmtClock(Date.now() - state.recStartedAt)}`;
  pocket.refresh();
}

function fmtClock(ms) {
  const s = Math.max(0, Math.floor(ms / 1000));
  const p = (n) => String(n).padStart(2, '0');
  return `${p(Math.floor(s / 3600))}:${p(Math.floor((s % 3600) / 60))}:${p(s % 60)}`;
}

/** 前回の記録が途中で終わっていたら、続きから記録するか聞く */
async function checkResume() {
  const id = await db.getMeta('activeTrackId', null);
  if (id == null) return;
  const tr = state.tracks.get(id);
  if (!tr) { await db.delMeta('activeTrackId'); return; }
  const last = tr.points.length ? tr.points[tr.points.length - 1].t : tr.startedAt;
  showBanner('resume', `記録が途中で中断されています（最後の点: ${fmtDateTime(last)}）。続きから記録しますか？`, [
    { label: '続きから記録', primary: true, onClick: () => startRecording(id) },
    { label: '終了する', onClick: async () => { await db.delMeta('activeTrackId'); hideBanner('resume'); } },
  ]);
}

// =============================================================
// お知らせバナー
// =============================================================
function showBanner(id, text, actions = [], closable = true) {
  hideBanner(id);
  const b = el('div', { class: 'banner', 'data-id': id },
    el('p', { text }),
    el('div', { class: 'banner-actions' },
      ...actions.map((a) => el('button', { type: 'button', class: 'btn small' + (a.primary ? ' primary' : ''), text: a.label, onclick: a.onClick })),
      closable ? el('button', { type: 'button', class: 'btn small ghost', text: '閉じる', onclick: () => hideBanner(id) }) : null));
  $('#banners').append(b);
}

function hideBanner(id) {
  document.querySelector(`.banner[data-id="${id}"]`)?.remove();
}

async function showStartupBanners() {
  // ホーム画面への追加の案内（Safariの自動削除対策）
  if (!storage.isStandalone()) {
    const dismissed = await db.getMeta('installDismissedAt', 0);
    if (Date.now() - dismissed > 7 * 86400000) {
      const dismiss = async () => { await db.setMeta('installDismissedAt', Date.now()); hideBanner('install'); };
      if (storage.isIOS()) {
        showBanner('install', 'ホーム画面に追加すると、記録が消えにくくなります。Safariの共有ボタン（□に↑）→「ホーム画面に追加」を選んでください。', [
          { label: '今後7日は表示しない', onClick: dismiss },
        ]);
      } else {
        showBanner('install', 'ホーム画面に追加（インストール）すると、記録が消えにくくなり、アプリのように使えます。', [
          { label: '追加する', primary: true, onClick: async () => {
            if (storage.canPromptInstall()) { if (await storage.promptInstall()) hideBanner('install'); }
            else toast('ブラウザのメニューから「ホーム画面に追加」を選んでください', 5000);
          } },
          { label: '今後7日は表示しない', onClick: dismiss },
        ]);
      }
    }
  }
  // バックアップの催促
  const st = await storage.backupStatus(state.segments.length > 0);
  if (st.overdue) {
    const msg = st.lastBackupAt
      ? `最後のバックアップから${st.days}日たちました。記録を守るためにバックアップしましょう。`
      : `まだ一度もバックアップしていません。記録を守るためにバックアップしましょう。`;
    showBanner('backup', msg, [
      { label: 'バックアップする', primary: true, onClick: () => { hideBanner('backup'); openDialog('#dlg-data'); } },
      { label: '3日後に再通知', onClick: async () => { await db.setMeta('backupSnoozeUntil', Date.now() + 3 * 86400000); hideBanner('backup'); } },
    ], false);
  }
}

// =============================================================
// ダイアログ
// =============================================================
function openDialog(sel) {
  const d = $(sel);
  if (sel === '#dlg-dates') renderDateList();
  if (sel === '#dlg-data') renderDataDialog();
  if (sel === '#dlg-settings') renderSettings();
  d.showModal();
}

/** 日付・記録の一覧 */
function renderDateList() {
  const ul = $('#date-list');
  $('#dates-empty').hidden = state.dates.length > 0;
  const items = [];
  // 新しい日付が上
  for (const d of [...state.dates].reverse()) {
    const segs = state.segments.filter((s) => s.date === d);
    const dist = segs.reduce((a, s) => a + s.cum[s.cum.length - 1], 0);
    const dur = segs.reduce((a, s) => a + (s.points[s.points.length - 1].t - s.points[0].t), 0);
    const on = !state.selected || state.selected.has(d);
    const sw = el('span', { class: 'swatch', 'aria-hidden': 'true' });
    sw.style.setProperty('--c', segs[0]?.color || '#ffd84a');

    const trackRows = segs.map((s) => {
      const tr = state.tracks.get(s.trackId);
      const isActive = recorder.recording && recorder.trackId === s.trackId;
      return el('li', { class: 'track-row' },
        el('div', { class: 'track-meta' },
          el('span', { class: 'track-time', text: `${fmtTime(s.points[0].t).slice(0, 5)}〜${fmtTime(s.points[s.points.length - 1].t).slice(0, 5)}` }),
          el('span', { class: 'track-sub', text: `${fmtDistance(s.cum[s.cum.length - 1])}・${s.points.length}点${tr?.source === 'import' ? '・取り込み' : ''}${isActive ? '・記録中' : ''}${tr?.name ? '・' + tr.name : ''}` })),
        el('div', { class: 'track-actions' },
          el('button', { type: 'button', class: 'btn small', text: '表示', onclick: () => focusSegment(s) }),
          el('button', { type: 'button', class: 'btn small', text: 'GPX', onclick: () => exportTrack(s.trackId) }),
          el('button', { type: 'button', class: 'btn small danger', text: '削除', disabled: isActive, onclick: () => deleteTrackUI(s.trackId) })));
    });

    items.push(el('li', { class: 'date-item' + (on ? ' on' : '') },
      el('div', { class: 'date-head' },
        el('button', { type: 'button', class: 'date-toggle', 'aria-pressed': String(on), onclick: () => toggleDate(d) },
          sw,
          el('span', { class: 'date-name', text: fmtDateKey(d) }),
          el('span', { class: 'date-sub', text: `${fmtDistance(dist)}・${fmtDuration(dur)}` })),
        el('button', { type: 'button', class: 'btn small danger', text: 'この日を削除', onclick: () => deleteDateUI(d) })),
      el('ul', { class: 'track-list' }, trackRows)));
  }
  ul.replaceChildren(...items);
}

function toggleDate(d) {
  if (!state.selected) state.selected = new Set(state.dates);
  if (state.selected.has(d)) state.selected.delete(d); else state.selected.add(d);
  if (state.selected.size === state.dates.length) state.selected = null;
  playback.pause();
  render();
  playback.seekToEnd();
  renderDateList();
}

function focusSegment(seg) {
  state.selected = new Set([seg.date]);
  playback.pause();
  render();
  playback.seekToEnd();
  $('#dlg-dates').close();
  const pts = seg.points.map((p) => [p.lat, p.lng]);
  if (pts.length > 1) mapView.map.fitBounds(pts, { padding: [40, 40], maxZoom: 18 });
  else if (pts.length) mapView.map.setView(pts[0], 17);
}

async function exportTrack(trackId) {
  const tr = state.tracks.get(trackId);
  if (!tr) return;
  try {
    await backup.exportData('gpx', '', [{ ...tr, name: tr.name || backup.defaultName(tr) }]);
  } catch (e) { toast(e.message); }
}

async function deleteTrackUI(trackId) {
  const tr = state.tracks.get(trackId);
  if (!tr) return;
  if (!confirm(`この記録（${fmtDateTime(tr.startedAt)}〜、${fmtDistance(trackDistance(tr))}）を削除しますか？\n元に戻せません。`)) return;
  await db.deleteTrack(trackId);
  await loadAll();
  renderDateList();
  toast('削除しました');
}

async function deleteDateUI(d) {
  const segs = state.segments.filter((s) => s.date === d);
  if (segs.some((s) => recorder.recording && s.trackId === recorder.trackId)) {
    toast('記録中の日は削除できません。先に記録を停止してください。');
    return;
  }
  if (!confirm(`${fmtDateKey(d)} の足跡をすべて削除しますか？\n元に戻せません。`)) return;
  for (const s of segs) {
    const tr = state.tracks.get(s.trackId);
    const remaining = tr.points.filter((p) => dateKey(p.t) !== d);
    if (remaining.length === 0) {
      await db.deleteTrack(s.trackId);
    } else {
      // 日付をまたいだ記録は、その日の点だけを消す
      await db.deletePointIds(s.points.map((p) => p.id).filter((id) => id != null));
      const { points, ...meta } = tr;
      await db.updateTrack({ ...meta, startedAt: remaining[0].t, endedAt: remaining[remaining.length - 1].t });
    }
  }
  await loadAll();
  renderDateList();
  toast('削除しました');
}

/** 書き出し・読み込みダイアログ */
async function renderDataDialog() {
  const st = await storage.backupStatus(state.segments.length > 0);
  $('#backup-last').textContent = st.lastBackupAt
    ? `最後のバックアップ: ${fmtDateTime(st.lastBackupAt)}（${st.days}日前）`
    : '最後のバックアップ: まだありません';
  $('#backup-last').classList.toggle('warn', st.overdue || (!st.lastBackupAt && state.segments.length > 0));
}

async function doExport() {
  const format = $('#export-format').value;
  const p1 = $('#export-pass').value;
  const p2 = $('#export-pass2').value;
  if (p1 !== p2) { toast('確認用のパスワードが一致しません'); return; }
  if (p1 && p1.length < 8 && !confirm('パスワードが短いと、総当たりで解読されるおそれがあります（8文字以上を推奨）。このまま続けますか？')) return;
  busy(true, p1 ? '暗号化しています…' : '書き出しています…');
  try {
    const name = await backup.exportData(format, p1);
    $('#export-pass').value = '';
    $('#export-pass2').value = '';
    hideBanner('backup');
    toast(`書き出しました: ${name}`, 5000);
    renderDataDialog();
  } catch (e) {
    toast(e.message);
  } finally {
    busy(false);
  }
}

async function doImport(file) {
  let text;
  try { text = await file.text(); } catch (e) { toast('ファイルを読めませんでした'); return; }
  let info;
  try { info = backup.inspect(text); } catch (e) { toast(e.message); return; }
  let password = '';
  for (;;) {
    if (info.encrypted) {
      password = await promptDialog({ title: '暗号化されたバックアップ', msg: 'バックアップを書き出したときのパスワードを入力してください。' });
      if (password == null) return;
    }
    busy(true, info.encrypted ? '復号しています…' : '読み込んでいます…');
    try {
      const r = await backup.importText(text, password);
      busy(false);
      await loadAll();
      mapView.fitToData();
      let msg = `${r.added}件の記録（${r.points}点）を取り込みました`;
      if (r.skipped) msg += `。${r.skipped}件は既にあるのでスキップしました`;
      if (r.timeMissing) msg += '。時刻のない点は1秒間隔として扱いました';
      toast(msg, 6000);
      $('#dlg-data').close();
      return;
    } catch (e) {
      busy(false);
      toast(e.message, 5000);
      if (!(info.encrypted && /パスワード/.test(e.message))) return;
      // パスワード違いならもう一度聞く
    }
  }
}

async function wipeRecordsUI() {
  if (!confirm('すべての足跡の記録を削除しますか？\n（設定とパスコードは残ります）')) return;
  if (!confirm('本当に削除しますか？ バックアップがなければ元に戻せません。')) return;
  if (recorder.recording) await stopRecording();
  await db.wipeRecords();
  await db.delMeta('firstRecordAt');
  await db.delMeta('lastView'); // 最後に見ていた場所も消す
  state.selected = null;
  await loadAll();
  toast('すべての記録を削除しました');
  $('#dlg-data').close();
}

/** 設定ダイアログ */
async function renderSettings() {
  const s = state.settings;
  $('#set-acc').value = String(s.maxAccuracy);
  $('#set-dist').value = String(s.minDistance);
  $('#set-hb').value = String(s.heartbeat);
  $('#set-wake').checked = !!s.wakeLock;
  $('#set-skipgaps').checked = !!s.skipGaps;
  $('#set-basemap').value = BASEMAPS[s.basemap] ? s.basemap : DEFAULT_BASEMAP;
  $('#wake-support').textContent = recorder.wakeLockSupported
    ? 'この端末は画面ロック防止に対応しています。'
    : 'この端末・ブラウザは画面ロック防止（Wake Lock）に対応していません。端末の自動ロック時間を長くしてください。';

  const p = state.persist || {};
  $('#set-persist').textContent = !p.supported ? '非対応のブラウザ'
    : p.persisted ? '許可されています ✔' : '許可されていません（ブラウザが自動で消す可能性あり）';
  $('#set-persist').classList.toggle('warn', !p.persisted);
  $('#set-usage').textContent = p.usage != null
    ? `${(p.usage / 1048576).toFixed(1)} MB / ${p.quota ? (p.quota / 1073741824).toFixed(1) + ' GB' : '—'}`
    : '—';
  const sa = storage.isStandalone();
  $('#set-standalone').textContent = sa ? 'はい ✔' : 'いいえ（ホーム画面への追加を推奨）';
  $('#set-standalone').classList.toggle('warn', !sa);
  $('#btn-install').hidden = sa || !storage.canPromptInstall();
  const st = await storage.backupStatus(state.segments.length > 0);
  $('#set-backup').textContent = st.lastBackupAt ? `${fmtDateTime(st.lastBackupAt)}（${st.days}日前）` : 'なし';
  $('#set-backup').classList.toggle('warn', st.overdue);

  const has = lock.hasPasscode();
  $('#pass-status').textContent = has ? '設定済み ✔' : '未設定';
  $('#btn-pass-set').textContent = has ? 'パスコードを変更' : 'パスコードを設定';
  $('#btn-pass-clear').hidden = !has;
  $('#btn-lock-now').hidden = !has;
  $('#app-version').textContent = `バージョン ${APP_VERSION}`;
}

async function saveSettings() {
  const s = state.settings;
  s.maxAccuracy = Number($('#set-acc').value);
  s.minDistance = Number($('#set-dist').value);
  s.heartbeat = Number($('#set-hb').value);
  s.wakeLock = $('#set-wake').checked;
  const skip = $('#set-skipgaps').checked;
  const skipChanged = skip !== s.skipGaps;
  s.skipGaps = skip;
  s.basemap = $('#set-basemap').value;
  $('#map-error').hidden = true;
  mapView.setBasemap(s.basemap);
  applySettingsToRecorder();
  await db.setMeta('settings', s);
  if (skipChanged) { playback.skipGaps = skip; render(); }
  if (recorder.recording) {
    if (s.wakeLock) recorder.requestWakeLock(); else recorder.releaseWakeLock();
  }
}

function applySettingsToRecorder() {
  const s = state.settings;
  Object.assign(recorder.settings, {
    maxAccuracy: s.maxAccuracy, minDistance: s.minDistance, heartbeat: s.heartbeat, wakeLock: s.wakeLock,
  });
}

async function setPasscodeUI() {
  const code = await promptDialog({
    title: 'パスコードを設定',
    msg: '4〜12桁の数字を入力してください。',
    confirm: true,
    numeric: true,
    validate: (v) => (/^\d{4,12}$/.test(v) ? null : '4〜12桁の数字にしてください'),
  });
  if (code == null) return;
  busy(true, '設定しています…');
  await lock.setPasscode(code);
  busy(false);
  toast('パスコードを設定しました');
  renderSettings();
}

/**
 * パスワード入力用のダイアログ
 * @returns {Promise<string|null>} キャンセルなら null
 */
function promptDialog({ title, msg, confirm = false, numeric = false, validate = null }) {
  const dlg = $('#dlg-prompt');
  const i1 = $('#prompt-input'), i2 = $('#prompt-input2');
  $('#prompt-title').textContent = title;
  $('#prompt-msg').textContent = msg;
  $('#prompt-error').textContent = '';
  i1.value = ''; i2.value = '';
  i2.hidden = !confirm;
  i1.placeholder = confirm ? '入力' : '';
  i2.placeholder = '確認のためもう一度';
  for (const i of [i1, i2]) {
    i.inputMode = numeric ? 'numeric' : 'text';
  }
  return new Promise((resolve) => {
    const form = $('#prompt-form');
    const cleanup = (v) => {
      form.removeEventListener('submit', onSubmit);
      $('#prompt-cancel').removeEventListener('click', onCancel);
      dlg.removeEventListener('cancel', onCancel);
      if (dlg.open) dlg.close();
      resolve(v);
    };
    const onSubmit = (e) => {
      e.preventDefault();
      const v = i1.value;
      if (!v) { $('#prompt-error').textContent = '入力してください'; return; }
      const err = validate?.(v);
      if (err) { $('#prompt-error').textContent = err; return; }
      if (confirm && v !== i2.value) { $('#prompt-error').textContent = '確認用の入力が一致しません'; return; }
      cleanup(v);
    };
    const onCancel = (e) => { e?.preventDefault?.(); cleanup(null); };
    form.addEventListener('submit', onSubmit);
    $('#prompt-cancel').addEventListener('click', onCancel);
    dlg.addEventListener('cancel', onCancel);
    dlg.showModal();
    i1.focus();
  });
}

// =============================================================
// 小さなUI部品
// =============================================================
let toastTimer = 0;
function toast(text, ms = 3000) {
  const t = $('#toast');
  t.textContent = text;
  t.hidden = false;
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => { t.hidden = true; }, ms);
}

function busy(on, msg = '処理中…') {
  $('#busy').hidden = !on;
  $('#busy-msg').textContent = msg;
}

// =============================================================
// イベントの設定
// =============================================================
function bindUI() {
  $('#btn-rec').addEventListener('click', () => (recorder.recording ? stopRecording() : startRecording()));
  $('#btn-pocket').addEventListener('click', () => { playback.pause(); pocket.enter(); });
  $('#btn-play').addEventListener('click', () => playback.toggle());
  $('#btn-end').addEventListener('click', () => playback.seekToEnd());
  $('#btn-speed').addEventListener('click', () => { $('#btn-speed').textContent = `${playback.cycleSpeed()}x`; });
  $('#btn-speed').textContent = `${playback.speed}x`;
  $('#btn-locate').addEventListener('click', () => {
    if (!mapView.centerOnCurrent()) toast('現在地を取得しています…');
  });
  $('#btn-dates').addEventListener('click', () => openDialog('#dlg-dates'));
  $('#btn-data').addEventListener('click', () => openDialog('#dlg-data'));
  $('#btn-settings').addEventListener('click', () => openDialog('#dlg-settings'));
  $('#btn-help').addEventListener('click', () => openDialog('#dlg-help'));

  // ダイアログの「×」と、背景タップで閉じる
  document.querySelectorAll('dialog.sheet').forEach((d) => {
    d.addEventListener('click', (e) => { if (e.target === d && d.id !== 'dlg-prompt') d.close(); });
  });
  document.querySelectorAll('[data-close]').forEach((b) => b.addEventListener('click', () => b.closest('dialog').close()));

  // 日付の絞り込み
  $('#dates-all').addEventListener('click', () => { state.selected = null; render(); playback.seekToEnd(); renderDateList(); mapView.fitToData(); });
  $('#dates-today').addEventListener('click', () => { state.selected = new Set([dateKey(Date.now())]); render(); playback.seekToEnd(); renderDateList(); mapView.fitToData(); });
  $('#dates-none').addEventListener('click', () => { state.selected = new Set(); render(); renderDateList(); });

  // 書き出し・読み込み
  $('#btn-export').addEventListener('click', doExport);
  $('#btn-import').addEventListener('click', () => $('#import-file').click());
  $('#import-file').addEventListener('change', (e) => {
    const f = e.target.files[0];
    e.target.value = '';
    if (f) doImport(f);
  });
  $('#btn-wipe').addEventListener('click', wipeRecordsUI);

  // 設定
  // 地図を読み込めなかったときの案内のボタン
  $('#map-retry').addEventListener('click', () => { $('#map-error').hidden = true; mapView.reloadTiles(); });
  $('#map-switch').addEventListener('click', () => { openDialog('#dlg-settings'); $('#set-basemap').focus(); });

  for (const id of ['#set-acc', '#set-dist', '#set-hb', '#set-wake', '#set-skipgaps', '#set-basemap']) {
    $(id).addEventListener('change', saveSettings);
  }
  $('#btn-persist').addEventListener('click', async () => {
    state.persist = await storage.requestPersist();
    renderSettings();
    toast(state.persist.persisted ? '永続ストレージが許可されました' : '許可されませんでした。ホーム画面に追加すると許可されやすくなります', 5000);
  });
  $('#btn-install').addEventListener('click', () => storage.promptInstall().then(renderSettings));
  storage.onInstallAvailable(() => { if ($('#dlg-settings').open) renderSettings(); });
  $('#btn-pass-set').addEventListener('click', setPasscodeUI);
  $('#btn-pass-clear').addEventListener('click', async () => {
    if (!confirm('パスコードロックを解除しますか？')) return;
    await lock.clearPasscode();
    toast('パスコードを解除しました');
    renderSettings();
  });
  $('#btn-lock-now').addEventListener('click', () => { $('#dlg-settings').close(); lock.lockNow(); });

  // 記録中にページを閉じようとしたら確認する
  window.addEventListener('beforeunload', (e) => {
    if (recorder.recording) { e.preventDefault(); e.returnValue = ''; }
  });
}

main().catch((e) => {
  console.error(e);
  alert('起動に失敗しました: ' + (e?.message || e));
});
