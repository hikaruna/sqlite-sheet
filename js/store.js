// DB ごとの端末側データ（localStorage）。DB の中にはアプリ用のデータを書かない。
//   queries:<DB>     保存クエリ [{name, sql}]
//   order:<DB>       シートの並び順
//   last-sheet:<DB>  最後に開いたシート
//   hidden:<DB>      タブから隠したシート
//   w:<DB>/<シート>  列の幅（h: は行の高さ、label: はラベル列、view: は並べ替え・絞り込み・見せ方、group: はグループ、viewkey: はビューのキー、viewcols: はビューの列を元の表の列に合わせるか、inputs: は列ごとの入力の補助、wrapc: などはセルの書式。まとめて perSheet）
//   meta:<DB>        {created, viewed, updated}：作成・最後に開いた・最後に書き込んだ時刻（ミリ秒）
//   untrusted:<DB>   外から来た DB を、まだ信用していない（'1'）。信用したら '0'
// ファイル・URL から開いた DB（メモリの DB）の分は、閉じたら消す（残したいものは .sqlitesheet に保存してもらう）。
// DB ごとでないもの：
//   trusted-files    信用した手元のファイルの中身の SHA-256（新しい順、TRUSTED_MAX 件まで）。名前でなく中身で見分ける
// DB の名前変更・複製・削除・作り直しに合わせて、ここでまとめて付け替える・消す。
import { t as tr } from './i18n.js';
import { toast } from './ui.js';
import { CELL_FORMATS } from './grid.js';

const exact = ['queries:', 'order:', 'hidden:', 'last-sheet:', 'meta:', 'untrusted:'];
// シートごとの値（<接頭辞><DB>/<シート>）
const perSheet = ['w:', 'h:', 'hh:', 'sh:', 'hw:', 'label:', 'view:', 'group:', 'viewkey:', 'viewcols:', 'inputs:', ...Object.values(CELL_FORMATS).map((f) => f.store)];
const sheetPrefix = (k) => perSheet.find((p) => k.startsWith(p));

/** その DB に属するキー（シートごとの値は「<接頭辞><DB>/」で一致させ、別 DB 名の前方一致を拾わない） */
function keysOf(db) {
  const own = new Set(exact.map((p) => p + db));
  const keys = [];
  for (let i = 0; i < localStorage.length; i++) {
    const k = localStorage.key(i);
    if (own.has(k) || perSheet.some((p) => k.startsWith(`${p}${db}/`))) keys.push(k);
  }
  return keys;
}

function renameKey(k, from, to) {
  const p = sheetPrefix(k);
  return p ? `${p}${to}/` + k.slice(`${p}${from}/`.length) : k.slice(0, k.length - from.length) + to;
}

export function getQueries(db) {
  try {
    const v = JSON.parse(localStorage.getItem('queries:' + db) || '[]');
    if (!Array.isArray(v)) return [];
    // 壊れた要素は捨て、同じ名前が重なっていたら最初の1つだけ残す
    const seen = new Set();
    return v.filter((x) => x && typeof x.name === 'string' && typeof x.sql === 'string' && !seen.has(x.name) && seen.add(x.name));
  } catch { return []; }
}

/** DB に属するキーで、その持ち主が live（DB 名の Set）に無いか。URL から開いた DB の名前は「/」を含むので、名前で前方一致させる */
function orphan(k, live) {
  const e = exact.find((p) => k.startsWith(p));
  if (e) return !live.has(k.slice(e.length));
  const p = sheetPrefix(k);
  return !!p && ![...live].some((db) => k.startsWith(`${p}${db}/`));
}

function allKeys() {
  const keys = [];
  for (let i = 0; i < localStorage.length; i++) keys.push(localStorage.key(i));
  return keys;
}

/** 起動時：もう存在しない DB の値を消す（アプリを通さない削除や途中終了の残り） */
export function sweep(dbs) {
  try {
    const live = new Set(dbs);
    for (const k of allKeys()) if (orphan(k, live)) localStorage.removeItem(k);
  } catch { /* 無視 */ }
}

/** DB を開いたとき：もう無い表・シートの列幅・行の高さ・書式を消す。keep(rest) は「<接頭辞><DB>/」より後ろを受け取る */
export function sweepWidths(db, keep) {
  try {
    for (const k of allKeys()) {
      const p = sheetPrefix(k), own = p && `${p}${db}/`;
      if (own && k.startsWith(own) && !keep(k.slice(own.length))) localStorage.removeItem(k);
    }
  } catch { /* 無視 */ }
}

export function setQueries(db, list) {
  try {
    localStorage.setItem('queries:' + db, JSON.stringify(list.map(({ name, sql }) => ({ name, sql }))));
  } catch (e) {
    toast(tr('クエリを保存できませんでした（ブラウザの保存領域がいっぱいかもしれません）'), 'error');
    throw e;
  }
}

/**
 * 外から来た DB（URL・手元のファイル）を、まだ信用していないか。自分で作った DB とサンプルは信用している。
 * 信用するまで、外の画像を読まず（値を URL に埋め込んで外へ送れてしまうため）、端末のほかの DB も参照せず、
 * 凝った形式の画像（細工したファイルでブラウザの穴を突かれうる）も描かない。読めなければ信用していない側に倒す
 */
export function isUntrusted(db) {
  try { return localStorage.getItem('untrusted:' + db) === '1'; } catch { return true; }
}

export function setUntrusted(db, on) {
  try { localStorage.setItem('untrusted:' + db, on ? '1' : '0'); } catch { /* 無視 */ }
}

const TRUSTED = 'trusted-files', TRUSTED_MAX = 100;
function trustedHashes() {
  try { const v = JSON.parse(localStorage.getItem(TRUSTED) || '[]'); return Array.isArray(v) ? v : []; } catch { return []; }
}

/** 中身のハッシュ（contentHash）が、前に信用したファイルのものか */
export function isTrustedHash(hash) {
  return !!hash && trustedHashes().includes(hash);
}

/** 中身のハッシュを信用したものとして覚える（先頭に置き、古いものは TRUSTED_MAX 件を超えた分を忘れる） */
export function trustHash(hash) {
  if (!hash) return;
  try { localStorage.setItem(TRUSTED, JSON.stringify([hash, ...trustedHashes().filter((h) => h !== hash)].slice(0, TRUSTED_MAX))); } catch { /* 無視 */ }
}

/** {created, viewed, updated}（無いものは undefined） */
export function getMeta(db) {
  try { const v = JSON.parse(localStorage.getItem('meta:' + db) || '{}'); return v && typeof v === 'object' ? v : {}; } catch { return {}; }
}

/** 時刻を記録する。field は 'created' | 'viewed' | 'updated' */
export function touch(db, field, at = Date.now()) {
  try { localStorage.setItem('meta:' + db, JSON.stringify({ ...getMeta(db), [field]: at })); } catch { /* 無視 */ }
}

/**
 * まだ記録のない DB に作成時刻を付ける。新しく作った・取り込んだ DB はここで記録される。
 * 記録を始める前からある DB は、本当の作成時刻がわからないので、初めて見つけた時刻にする
 */
export function ensureCreated(dbs) {
  for (const db of dbs) if (getMeta(db).created == null) touch(db, 'created');
}

/** シートの設定（クエリ・並び・列の幅など）の今の中身。開いたときと比べて、閉じると消える変更があるかを見る（時刻・信用・最後のシートは除く） */
export function settingsOf(db) {
  try {
    const skip = new Set(['meta:', 'untrusted:', 'last-sheet:'].map((p) => p + db));
    return JSON.stringify(keysOf(db).filter((k) => !skip.has(k)).sort().map((k) => [k, localStorage.getItem(k)]));
  } catch { return ''; }
}

/** 1つのシートの設定を消す。rest は「<接頭辞><DB>/」より後ろ（表は名前、ビュー・クエリは内部キー） */
export function removeSheet(db, rest) {
  try { for (const p of perSheet) localStorage.removeItem(`${p}${db}/${rest}`); } catch { /* 無視 */ }
}

/** 1つのシートの設定を、別の名前（rest）へ移す */
export function renameSheet(db, from, to) {
  try {
    for (const p of perSheet) {
      const v = localStorage.getItem(`${p}${db}/${from}`);
      if (v == null) continue;
      localStorage.setItem(`${p}${db}/${to}`, v);
      localStorage.removeItem(`${p}${db}/${from}`);
    }
  } catch { /* 無視 */ }
}

/** localStorage への書き込み・削除のたびに f() を呼ぶ（シートの設定が変わったかを見るため） */
export function onChange(f) {
  const proto = Object.getPrototypeOf(localStorage);
  for (const m of ['setItem', 'removeItem']) {
    const orig = proto[m];
    proto[m] = function (...args) { const r = orig.apply(this, args); if (this === localStorage) f(); return r; };
  }
}

export function removeDb(db) {
  try { for (const k of keysOf(db)) localStorage.removeItem(k); } catch { /* 無視 */ }
}

export function copyDb(from, to) {
  try {
    removeDb(to);
    for (const k of keysOf(from)) localStorage.setItem(renameKey(k, from, to), localStorage.getItem(k));
  } catch { /* 見た目の設定なので失敗しても続ける */ }
}

/** 複製：設定は引き継ぎ、時刻は新しく作った DB として付け直す */
export function duplicateDb(from, to) {
  copyDb(from, to);
  try { localStorage.setItem('meta:' + to, JSON.stringify({ created: Date.now() })); } catch { /* 無視 */ }
}

export function renameDb(from, to) {
  copyDb(from, to);
  removeDb(from);
}
