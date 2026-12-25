// アプリ本体：DB・シートの管理、画面の組み立て
import { t as tr, lang, LANGS, setLang, locale } from './i18n.js';
import { db, q } from './db-client.js';
import { el, toast, menu, popover, closePopover, ask, confirmDialog, choiceDialog, modal, pickFile, download, exportFile, fmtBytes, isTouch, narrow, modKey, isMac, icon, appIcon, phone } from './ui.js';
import { listObjects, readTable, createTableSql, migrationSql, constantDefault, TYPES, affinity } from './schema.js';
import { Grid, BANDS, CELL_FORMATS, moveRowKeys, NULL_LABEL, summaryKinds, defaultSummaryKind, titleText, rowTitle } from './grid.js';
import { FormView, fillTitle } from './form.js';
import { GalleryView } from './gallery.js';
import { sniff, asText, hexDump, previewable, imageUrl } from './blob.js';
import { parseTsv } from './clipboard.js';
import { TableSource, QuerySource, ViewSource, GroupSource, viewWriteOps, detectViewKey, FILTER_OPS, friendlyError, convertInput, formText, formOf, keepType, formToDefault, defaultToForm, aggLabel, keySorts, showsAgg, AGG_COL, AGG_KEY } from './sources.js';
import { txMarks } from './txmarks.js';
import { inputModeOf, inputOptions, kindName } from './inputhint.js';
import { DesignPanel } from './design-panel.js';
import { SqlConsole } from './console.js';
import { undo, tableSummary, pushChanges } from './undo.js';
import { triggerDialog } from './triggers.js';
import * as store from './store.js';
import { APP_VERSION } from './version.js';
import * as files from './files.js';
import * as project from './project.js';
import { readProtections, protectSql, unprotectSql, protectionChecker, canProtectRows, describe, KIND_ICON as PROT_ICON } from './protect.js';
import { labelExpr, refLabelExpr, colsExpr, plainColsExpr, setColumns, autoLabel, autoLabelCols, forgetAutoLabel, KEY_SEP, labelOf, labelSqlError } from './labels.js';

const MOD = isMac ? '⌘' : 'Ctrl+';

const $ = (id) => document.getElementById(id);
// ファイルを直接編集している DB の端末側データ（保存クエリ・列幅など）のキーの接頭辞。
// DB 名には「:」を使えないので重ならない
const FILE = 'file:';
const state = {
  labelSql: null,   // 今のシートのラベルの式を確かめた結果 { sql, error }（式でなければ null）
  dbName: null,     // 開いている DB。ファイルを直接編集しているときは FILE + ファイル名（端末側データのキー）
  dbs: [],          // データベース（OPFS 上）の名前
  file: null,       // ファイルを直接編集しているとき { handle, name }
  dirty: false,     // ファイルに未保存の変更があるか
  objects: [],      // {type:'table'|'view', name, sql}
  queries: [],      // {name, sql}
  key: null,        // 't:名前' | 'v:名前' | 'q:名前'
  views: new Map(), // key → {sorts, filters, mode, group}
  model: null,
  source: null,
  grid: null,
  panel: null,
  panelOpen: false,
};
let sqlConsole;

// ======================================================================
// 起動
// ======================================================================
async function boot() {
  buildChrome();
  try {
    if (!navigator.storage?.getDirectory) throw new Error(tr('このブラウザは OPFS（Origin Private File System）に対応していません。'));
    const info = await db.init();
    $('version').textContent = `SQLite ${info.version} · ${tr('版')} ${APP_VERSION}`;
  } catch (e) {
    return showFatal(e);
  }
  // ブラウザの DB（OPFS）は、一覧かブラウザの DB を開くときに初めて取る（メモリで開くだけのタブは取らない）
  restoreUrl();
  if (crashedBefore() && location.pathname + location.search + location.hash !== BASE) {
    history.replaceState(null, '', BASE);
    toast(tr('前回、表示している途中でページが落ちたので、ホームから始めました'), 'info', 8000);
  }
  addEventListener('popstate', route);
  await route();
}

/**
 * 前回このタブが、画面を出している最中に落ちたか。開いた DB の中身で落ちたなら、同じ URL を開き直すとまた落ちるので、
 * ホームから始めるのに使う。印は画面が見えている間だけ付ける（裏に回ったタブを OS が捨てて読み直すのは落ちたとみなさない）
 */
function crashedBefore() {
  const KEY = 'showing';
  try {
    const crashed = sessionStorage.getItem(KEY) === '1';
    const mark = () => { if (document.visibilityState === 'visible') sessionStorage.setItem(KEY, '1'); else sessionStorage.removeItem(KEY); };
    mark();
    addEventListener('visibilitychange', mark);
    addEventListener('pagehide', () => sessionStorage.removeItem(KEY)); // 読み直し・ほかのページへ移るとき
    addEventListener('pageshow', mark); // 戻る・進むのキャッシュから戻ったとき
    return crashed;
  } catch { return false; }
}

let swept = false;
/**
 * ブラウザの DB の一覧を読み直す。このとき OPFS を取る（同時に持てるのは1つのタブだけ）。
 * ほかのタブが持っていれば false
 */
async function refreshDbs() {
  try { state.dbs = await db.list(); } catch (e) {
    if (e.message === 'BUSY') return false;
    throw e;
  }
  // 消えた DB の端末側データを掃除（今開いている DB の分は残す）。ファイル・URL から開いた DB の分はここで消える（タブごと閉じたときの残り）。
  // 一覧を初めて読めたときに1回だけ
  if (!swept) { swept = true; store.sweep([...state.dbs, ...(state.dbName ? [state.dbName] : [])]); }
  return true;
}

function showFatal(e) {
  $('app').replaceChildren(el('div.fatal',
    el('h1', tr('起動できませんでした')),
    el('p', String(e?.message || e)),
    el('p.muted', tr('http(s) で配信されたページを、最近の Chrome / Edge / Firefox / Safari で開いてください。')),
    el('button.btn.primary', { on: { click: () => location.reload() } }, tr('再試行'))));
}

// URL は「/<DB 名>?sheet=<シート>」。DB はパス（移動は履歴に積む）、シートはクエリ文字列（切り替えは置き換える）。
// <シート> はテーブル・ビューなら名前そのまま、保存クエリなら先頭に「~」。名前自体の先頭の「~」は2つに重ねるので、
// 先頭の「~」が奇数個ならクエリ、偶数個ならテーブル・ビュー（テーブルとクエリが同名でも区別できる）
const BASE = new URL('../', import.meta.url).pathname;
const REDIRECT = 'redirect-url'; // 404.html が元の URL を預ける sessionStorage のキー

// プロジェクトの URL の読み方は js/project.js（仕様は docs/openapi.json）。
// ?db=・#db_embed=・?project= のどれかで DB を指し、?sheets[n][…]= でシートの設定を添える
const parseUrl = () => project.parseLink(location, BASE);

// ---------- # 以降：選択を渡すリンク（「🔗 リンクをコピー」で作る。選んだだけでは URL は変えない） ----------
// #db_embed=…&range=B3:D7
// 並べ替え・絞り込み・グループ・見せ方はシートの設定（端末と sheets[]）で、# には書かない。以前のリンクの sort・filter・group などは黙って捨てる。
// range は選択範囲。両端を「:」でつなぐ（片方だけなら1つ）。書き方は2通りで、両端は同じ書き方にする：
//   位置で（A1 形式）：列は A, B…（表示の位置）、行は表示上の行番号（1 から）。セル B3・列 B・行 3・すべて all
//   名前で（テーブル・キーのあるビュー）：R[キーの値の JSON 配列]C[列名の JSON 文字列]。セル R[42]C["price"]・行 R[42]・列 C["price"]
//     複合主キーは R[4,"F-010"]、主キーがなければ rowid、ビューはビューのキーの列の順。大カッコは必須（A1 形式とは [ の有無で分かれる）
// card は開くカード。range の「行1つ」と同じ書き方（R[42] か 3）。シートの設定が表なら、カードに変えてから開く（range と両方あれば card）
function hashParams() {
  const h = location.hash;
  return new URLSearchParams(!h || h.startsWith('#/') ? '' : h.slice(1));
}

/** # から選択（range か card）を読む。?sheet= が無ければ当てない（どのシートに当てるか決まらないので） */
function readHashView() {
  const p = hashParams(), sheet = new URLSearchParams(location.search).get('sheet');
  if ((p.has('range') || p.has('card')) && sheet == null) {
    toast(tr('リンクの選択は、開くシート（sheet）が書かれていないので当てませんでした'), 'info', 6000);
    return { sel: null, raw: [] };
  }
  const kind = ['card', 'range'].find((k) => p.get(k));
  // 開いたあと、選択を変えるまでは URL に残す
  return kind ? { sel: { [kind]: p.get(kind), sheet }, raw: [[kind, p.get(kind)]] } : { sel: null, raw: [] };
}

/** # に書く値（読みやすさのため [ ] " , : @ はそのまま） */
const hashEnc = (v) => encodeURIComponent(v).replace(/%(5B|5D|22|2C|3A|40)/g, (m) => decodeURIComponent(m));
const hashParam = ([k, v]) => k + '=' + hashEnc(v);

/** 開いたリンクの #（選択）。そのシートで選択を変えるまでは URL に残す */
function viewHashParams() {
  return state.urlView && state.urlView.key === state.key ? state.urlView.raw : [];
}

function hashOf(embed, params = []) {
  const parts = [...(embed ? ['db_embed=' + embed] : []), ...params.map(hashParam)];
  return parts.length ? '#' + parts.join('&') : '';
}

function colLetter(c) {
  let s = '';
  for (let n = c + 1; n > 0; n = Math.floor((n - 1) / 26)) s = String.fromCharCode(65 + (n - 1) % 26) + s;
  return s;
}
const colOfLetter = (s) => [...s].reduce((n, ch) => n * 26 + ch.charCodeAt(0) - 64, 0) - 1;

/** 今のシートがビューで、キーがあればその列名（無ければ null）。リンクの range で行を指すのに使う */
function viewKeyCols() {
  const s = state.source;
  return s instanceof ViewSource && s.keyCols?.length ? s.keyCols : null;
}

/** 行の見分け方：テーブルは主キーの値（無ければ rowid）、ビューはビューのキーの値。キーが無い・URL に書けない値（BLOB 等）なら null */
function rowKeyValues(row) {
  if (!row) return null;
  const m = state.model && state.source?.model, vk = !m && viewKeyCols();
  if (!m && !vk) return null;
  const vals = vk ? vk.map((k) => row.values[state.source.columns.findIndex((c) => !c.agg && c.name === k)])
    : m.pk.length ? m.pk.map((p) => row.values[m.columns.findIndex((c) => c.name === p)]) : [row.key?._rowid_];
  return vals.every((x) => x === null || typeof x === 'string' || (typeof x === 'number' && Number.isFinite(x))) ? vals : null;
}

/** 今の選択 → 位置の range（選んでいない・新しい行なら null） */
function rangeParam() {
  const g = state.grid;
  if (!g || g.none || !g.cols.length) return null;
  const { cur, ext } = g;
  if (cur.r === g.newRowIndex || ext.r === g.newRowIndex) return null;
  const two = (a, b) => (a === b ? a : `${a}:${b}`);
  if (g.colSelect && g.rowSelect) return 'all';
  if (g.colSelect) return two(colLetter(cur.c), colLetter(ext.c));
  if (g.rowSelect) return two(String(cur.r + 1), String(ext.r + 1));
  return two(colLetter(cur.c) + (cur.r + 1), colLetter(ext.c) + (ext.r + 1));
}

/** 今の選択 → 名前で指す range（テーブルと、キーのあるビューだけ。キーが URL に書けない行・新しい行なら null） */
function namedRange() {
  const g = state.grid;
  if ((!state.model && !viewKeyCols()) || !g || g.none || !g.cols.length) return null;
  if (g.colSelect && g.rowSelect) return 'all';
  const { cur, ext } = g;
  const ref = (p) => {
    let out = '';
    if (!g.colSelect) {
      const k = p.r === g.newRowIndex ? null : rowKeyValues(g.rowAt(p.r));
      if (!k) return null;
      out += 'R' + JSON.stringify(k);
    }
    if (!g.rowSelect) out += 'C' + JSON.stringify([g.cols[p.c].name]);
    return out;
  };
  const a = ref(cur), b = ref(ext);
  return a && b ? (a === b ? a : `${a}:${b}`) : null;
}

/** カードの行 → card の値 { pos: 位置で, key: キーで（キーが無い・URL に書けないなら null） } */
function cardParams(form) {
  const k = rowKeyValues(form.row);
  return { pos: String(form.r + 1), key: k && 'R' + JSON.stringify(k) };
}

/** s[i] の「[」に対応する「]」の位置（JSON の文字列の中は飛ばす）。無ければ -1 */
function bracketEnd(s, i) {
  if (s[i] !== '[') return -1;
  let depth = 0, inStr = false;
  for (; i < s.length; i++) {
    const ch = s[i];
    if (inStr) { if (ch === '\\') i++; else if (ch === '"') inStr = false; }
    else if (ch === '"') inStr = true;
    else if (ch === '[') depth++;
    else if (ch === ']' && --depth === 0) return i;
  }
  return -1;
}

/** range を両端に分ける（大カッコ・文字列の中の「:」では切らない） */
function splitRange(s) {
  const out = [];
  let start = 0;
  for (let i = 0; i < s.length; i++) {
    if (s[i] === '[') { i = bracketEnd(s, i); if (i < 0) return null; }
    else if (s[i] === ':') { out.push(s.slice(start, i)); start = i + 1; }
  }
  out.push(s.slice(start));
  return out;
}

/**
 * range の片側 → { named, c, row }。
 * 位置で「B3」「3」「B」：c は列の位置、row は表示上の行番号。
 * 名前で「R[42]C["price"]」「R[42]」「C["price"]」：c は列名、row は主キーの値の配列
 */
function parseRef(s) {
  if (s[0] !== 'R' && s[0] !== 'C' || s[1] !== '[') {
    const m = s.match(/^([A-Z]*)(\d*)$/);
    if (!m || (!m[1] && !m[2])) return null;
    return { named: false, c: m[1] ? colOfLetter(m[1]) : null, row: m[2] ? Number(m[2]) : null };
  }
  let i = 0, row = null, c = null;
  const part = () => {
    const e = bracketEnd(s, i + 1);
    if (e < 0) return null;
    let v;
    try { v = JSON.parse(s.slice(i + 1, e + 1)); } catch { return null; }
    i = e + 1;
    return v;
  };
  if (s[i] === 'R') {
    row = part();
    if (!Array.isArray(row) || !row.length) return null;
  }
  if (s[i] === 'C') {
    const v = part();
    if (!Array.isArray(v) || v.length !== 1 || typeof v[0] !== 'string') return null;
    c = v[0];
  }
  return i === s.length ? { named: true, c, row } : null;
}

/** キーの値 → 今の並び順・絞り込みでの表示位置（見つからなければ null） */
async function rowIndexOfKey(vals) {
  const s = state.source, m = state.model, vk = !m && viewKeyCols();
  if (!m && !vk) return null;
  const cols = vk || (m.pk.length ? m.pk : ['_rowid_']);
  if (vals.length !== cols.length) return null;
  const w = s.from();
  // テーブルは表の名前で修飾する（JOIN したラベル列と混ざらないように）。ビューは包んだ SELECT の列をそのまま
  const sel = cols.map((c, i) => `${vk ? q(c) : `${s.t}.${c === '_rowid_' ? '_rowid_' : q(c)}`} AS __k${i}`).join(', ');
  // ビューの並びは、並べ替えていなければ SQLite の読む順しだい。使う列が減ると索引の順で読むことがあるので、表に出すときと同じくすべての列を読む
  const r = await db.query(`SELECT * FROM (SELECT row_number() OVER (${s.orderBy().trim()}) AS __n, ${sel}${vk ? ', *' : ''}${w.sql}) WHERE ${cols.map((_, i) => `__k${i} IS ?`).join(' AND ')} LIMIT 1`, [...w.bind, ...vals]);
  return r.rows.length ? Number(r.rows[0][0]) - 1 : null;
}

/** リンクの選択（range か card）を今のグリッドに当てる。当てられたら true */
async function applySelection(sel) {
  const g = state.grid;
  if (!g || !sel || !g.cols.length) return false;
  const rowOf = async (row) => (row == null ? null : Array.isArray(row) ? await rowIndexOfKey(row) : row - 1);
  const ok = (r) => r != null && r >= 0 && r < g.rowCount;
  if (sel.card) {
    const ref = parseRef(sel.card);
    // 1行だけ。リンクのシートが無くて別のシートを開いたときは、そのシートの設定を変えないように当てない
    if (!ref || ref.row == null || ref.c != null || keyOfParam(sel.sheet) !== state.key) return false;
    try {
      const r = await rowOf(ref.row);
      if (!ok(r) || state.grid !== g) return false;
      g.selectRows(r, r); g.ensureVisible(g.cur);
      return true;
    } catch { return false; }
  }
  if (sel.range === 'all') { g.selectAll(); return true; }
  const refs = splitRange(sel.range)?.map(parseRef);
  if (!refs || refs.length > 2 || refs.some((x) => !x)) return false;
  let [a, b = a] = refs;
  if (a.named !== b.named) return false; // 両端は同じ書き方
  if (a.named) {
    if ((a.row || b.row) && !state.model && !viewKeyCols()) return false; // キーで指せるのはテーブルと、キーのあるビューだけ
    const colIdx = (n) => (n == null ? null : g.cols.findIndex((c) => c.name === n));
    a = { ...a, c: colIdx(a.c) }; b = { ...b, c: colIdx(b.c) };
  }
  if ((a.row == null) !== (b.row == null) || (a.c == null) !== (b.c == null)) return false; // 両端は同じ形
  const okC = (c) => c != null && c >= 0 && c < g.cols.length;
  try {
    if (a.row == null && b.row == null) { // 列だけ
      if (!okC(a.c) || !okC(b.c)) return false;
      g.selectCol(a.c, false); g.selectCol(b.c, true);
      return true;
    }
    const ra = await rowOf(a.row), rb = await rowOf(b.row);
    if (!ok(ra) || !ok(rb) || state.grid !== g) return false;
    if (a.c == null && b.c == null) { g.selectRows(ra, rb); g.ensureVisible(g.cur); return true; } // 行だけ
    if (!okC(a.c) || !okC(b.c)) return false;
    g.moveTo(ra, a.c);
    if (rb !== ra || b.c !== a.c) g.moveTo(rb, b.c, true);
    return true;
  } catch { return false; }
}

/** 開いたリンクの選択から動いたら、URL の # を外す（履歴は増やさない）。card は行だけを見る（カードの欄を選んでも同じカード） */
const selSig = (g) => (!g ? '' : JSON.stringify(state.urlView?.raw[0][0] === 'card' ? [g.none, g.cur.r, g.ext.r] : [g.none, g.colSelect, g.rowSelect, g.cur, g.ext]));
function dropUrlView() {
  if (!state.rangeReady || !state.urlView) return;
  // 行の読み込み後などに同じ選択のまま知らせてくることがあるので、実際に動いたときだけ
  if (selSig(state.grid) === state.urlView.sig) return;
  state.urlView = null;
  setUrl();
}

/** 同じシートのまま # が変わった（手で書き換えた・戻る）：リンクとして当て直す。当てたら true */
async function syncFromHash() {
  if (!state.key || !state.grid) return false;
  const h = readHashView();
  if (!h.raw.length) return false;
  state.pendingHash = h;
  await showSheet(state.key);
  return true;
}

/** 右クリックメニューの「🔗 リンクを作る…」：今の選択を入れて共有ダイアログを開く */
function linkItems() {
  return ['-', { label: tr('🔗 リンクを作る…'), disabled: !rangeParam() && !namedRange(), action: () => shareDialog({ withSelection: true }) }];
}

/** URL から読んだ DB の URL（/<保存するときの名前の候補>?db=…&sheets[0][…]=…&sheet=…#db_embed=…）。ファイルから開いたものは URL に載せない */
function urlOfSrc(m, key) {
  const params = m.project ? [['project', m.project]] : [...(m.embed ? [] : [['db', m.url]]), ...m.keep];
  return linkUrl({ wanted: m.wanted, params, key, embed: m.embed, hash: key && key === state.key ? viewHashParams() : [] });
}

/** /<名前>?<params>&sheet=…#db_embed=…&<hash> を組み立てる。キーの [ ] はそのまま書く */
function linkUrl({ wanted, params = [], key, embed, hash = [] }) {
  const all = [...params, ...(key ? [['sheet', sheetParam(key)]] : [])];
  const encKey = (k) => encodeURIComponent(k).replace(/%5B/g, '[').replace(/%5D/g, ']');
  return BASE + (wanted ? encodeURIComponent(wanted) : '')
    + (all.length ? '?' + all.map(([k, v]) => encKey(k) + '=' + encodeURIComponent(v)).join('&') : '')
    + hashOf(embed, hash);
}

/** 内部キー（'t:名前' 等）→ ?sheet= の値 */
function sheetParam(key) {
  const name = key.slice(2).replace(/^~+/, (m) => m + m);
  return (key[0] === 'q' ? '~' : '') + name;
}

/** ?sheet= の値 → 内部キー（無ければ null） */
function keyOfParam(v) {
  if (!v) return null;
  const n = v.match(/^~*/)[0].length, rest = v.slice(n);
  if (n % 2) return 'q:' + '~'.repeat((n - 1) / 2) + rest;
  const name = '~'.repeat(n / 2) + rest;
  const o = state.objects.find((x) => x.name === name);
  return o ? (o.type === 'table' ? 't:' : 'v:') + name : null;
}

function urlOf(dbName, key) {
  if (!dbName) return BASE;
  return BASE + encodeURIComponent(dbName) + (key ? '?sheet=' + encodeURIComponent(sheetParam(key)) : '')
    + (key && key === state.key ? hashOf(null, viewHashParams()) : '');
}

function setUrl() {
  // ファイルを直接編集している間は URL に DB を載せない（リロードしたらホームに戻る）。
  // URL から読んだものは ?db= を残す（リロード・共有で同じものが開く。変更は消える）
  const u = state.manual?.kind === 'url' ? urlOfSrc(state.manual, state.key)
    : state.manual ? urlOf(null) : urlOf(state.dbName, state.key);
  if (location.pathname + location.search + location.hash !== u) {
    const was = parseUrl();
    const same = state.manual?.kind === 'url' ? was.sig === state.manual.sig
      : !was.sig && was.dbName === (state.manual ? null : state.dbName);
    if (same) history.replaceState(null, '', u);
    else history.pushState(null, '', u);
  }
  document.title = (state.dirty ? '● ' : '') + [state.key?.slice(2), dbLabel(), tr('SQLiteシート')].filter(Boolean).join(' · ');
}

// 起動時：404.html から来た元の URL と、旧形式「#/DB/t:名前」を今の形に直す
function restoreUrl() {
  let u = null;
  try { u = sessionStorage.getItem(REDIRECT); sessionStorage.removeItem(REDIRECT); } catch { /* 無視 */ }
  if (u) history.replaceState(null, '', u);
  const old = location.hash.match(/^#\/([^/]*)\/?(.*)$/);
  if (old) {
    try {
      const [db, key] = [old[1], old[2]].map(decodeURIComponent);
      history.replaceState(null, '', urlOf(db || null, /^[tvq]:/.test(key) ? key : null));
    } catch { history.replaceState(null, '', BASE); }
  }
}

async function route() {
  // # の選択は、このあと開くシートに当てる（URL が正）
  state.pendingHash = readHashView();
  try { return await routeInner(); } finally { state.pendingHash = null; }
}

async function routeInner() {
  const link = parseUrl();
  const { dbName, sheet } = link;
  if (link.error) {
    toast(link.error, 'error', 8000);
    if ((state.manual || state.dbName) && !(await leaveCurrent())) { setUrl(); return; }
    history.replaceState(null, '', BASE);
    return showWelcome();
  }
  // ?db=<SQLite ファイルの URL>・#db_embed=<埋め込んだ DB>・?project=<.sqlitesheet の URL>：メモリに読み込んで開く（手動保存）。
  // /<DB 名> は保存するときの名前の候補、?sheet= は開くシート、?sheets[n][…]= はシートの設定
  if (link.sig) {
    // 同じものならシートを切り替えるだけ。シートの設定が違えば読み直す
    if (state.manual?.kind === 'url' && state.manual.sig === link.sig) {
      const key = keyOfParam(sheet);
      if (key && key !== state.key) await showSheet(key);
      else if (!(await syncFromHash())) setUrl();
      return;
    }
    if (!(await leaveCurrent())) { if (state.dbName) setUrl(); else history.replaceState(null, '', BASE); return; }
    for (const w of link.warnings) toast(w, 'info', 6000);
    return link.project ? loadProjectUrl(link) : link.embed ? loadEmbedded(link) : loadFromUrl(link.db, link);
  }
  // 手動保存のものを開いているときに「戻る」などで URL が変わったとき：
  // ファイルを編集中でホームの URL ならそのまま、ほかへなら未保存の確認をしてから
  if (state.manual) {
    if (!dbName && state.manual.kind === 'file') return setUrl();
    if (!(await leaveCurrent())) { setUrl(); return; }
  }
  // / は最初の画面。前回の DB を勝手には開かない
  if (dbName && !(await refreshDbs())) return showWelcome(); // ほかのタブが使っている（ホームでそう知らせる）
  if (!dbName || !state.dbs.includes(dbName)) {
    if (dbName) toast(tr('DB「{0}」は見つかりません', [dbName]), 'error');
    if (state.grid && !(await state.grid.flushDraft())) return setUrl();
    return showWelcome();
  }
  if (dbName !== state.dbName) await openDb(dbName, null, sheet);
  else {
    const key = keyOfParam(sheet);
    if (key && key !== state.key) await showSheet(key);
    else if (!(await syncFromHash())) setUrl();
  }
}

// ======================================================================
// 画面の骨組み
// ======================================================================
function buildChrome() {
  $('app').replaceChildren(
    el('header.topbar',
      // 左上：アイコン＝ホーム（DB の一覧）、DB 名＝その場で名前を変更、ファイル＝DB の操作メニュー
      el('button#home-btn.home-btn', { dataset: { keepInput: '' }, title: tr('ホーム（データベースの一覧）'), on: { click: onHomeBtn } }, appIcon(),
        // スマホのシート画面だけ：ふだんは ‹（ホームへ）、何か選んでいる間は ✓（選択を解除）
        // 確定できなかった入力があるときは ✕（入力をやめて選択を解除）
        el('span.home-back', '‹'), el('span.home-done', '✓'), el('span.home-cancel', '✕')),
      // ホームでだけ出す：アプリ名と、DB を名前で探して開く検索窓
      el('span.app-title.home-only', tr('SQLiteシート')),
      el('div.db-search.home-only',
        // スマホだけ：検索窓の内側の左に、操作をまとめたメニュー（左から出る）を開くボタン
        el('button.icon-btn.home-menu-btn', { title: tr('メニュー'), 'aria-label': tr('メニュー'), on: { click: homeDrawer } }, '☰'),
        el('input#db-search.db-search-input', {
          type: 'search', placeholder: tr('データベースを検索・URL を開く'), spellcheck: false, autocomplete: 'off',
          'aria-label': tr('データベースを検索'), role: 'combobox', 'aria-expanded': 'false', 'aria-controls': 'db-search-list',
          on: { input: renderSearch, focus: renderSearch, keydown: onSearchKey, blur: () => setTimeout(hideSearch, 150) },
        }),
        el('div#db-search-list.db-search-list', { role: 'listbox', hidden: true })),
      el('input#db-name.db-name', {
        hidden: true, spellcheck: false, title: tr('クリックして名前を変更'),
        on: {
          keydown: (e) => {
            if (e.key === 'Enter') { e.preventDefault(); e.target.blur(); }
            else if (e.key === 'Escape') { e.preventDefault(); e.target.value = state.dbName || ''; e.target.blur(); }
          },
          blur: (e) => commitDbName(e.target.value),
        },
      }),
      // ファイルを直接編集しているときだけ出す。未保存ならクリックで保存
      el('button#save-state.save-state', { hidden: true, on: { click: () => saveFile() } }),
      // メニューバー：機能の正式な入口（ツールバーはその近道）。狭い画面では ☰ 1つにまとめる
      el('nav.menubar',
        el('button#file-btn.menubar-btn', { on: { click: (e) => dbMenu(e.currentTarget) } }, tr('ファイル')),
        el('button.menubar-btn', { on: { click: (e) => menu(e.currentTarget, editItems()) } }, tr('編集')),
        el('button.menubar-btn', { on: { click: (e) => menu(e.currentTarget, [...formatItems(), ...labelItems()]) } }, tr('表示形式')),
        el('button.menubar-btn', { on: { click: (e) => menu(e.currentTarget, dataItems()) } }, tr('データ')),
        el('button.menubar-btn', { on: { click: (e) => menu(e.currentTarget, toolItems()) } }, tr('ツール'))),
      el('button#undo-btn2.tb-btn.phone-only', { title: tr('元に戻す'), disabled: true, on: { click: doUndo } }, icon('undo')),
      el('button#redo-btn2.tb-btn.phone-only', { title: tr('やり直す'), disabled: true, on: { click: doRedo } }, icon('redo')),
      // スマホだけ：ビューのバーの開け閉め。並べ替え・絞り込み中は点を出す（閉じていても気づけるように）
      el('button#vb-toggle.tb-btn.phone-only', { title: tr('表示の操作'), 'aria-label': tr('表示の操作'), 'aria-expanded': 'false', on: { click: () => setViewBarOpen(!document.body.classList.contains('vb-open')) } }, icon('chevron'), el('span.vb-dot')),
      el('button.icon-btn.menubar-all', { title: tr('メニュー'), 'aria-label': tr('メニュー'), on: { click: (e) => allMenu(e.currentTarget) } }, '☰')),
    // ツールバー（シート画面だけ）：編集の取り消し・表示の操作・パネル
    el('div.toolbar',
      el('button#undo-btn.tb-btn', { title: tr('元に戻す'), 'aria-label': tr('元に戻す'), disabled: true, on: { click: doUndo } }, icon('undo')),
      el('button#redo-btn.tb-btn', { title: tr('やり直す'), 'aria-label': tr('やり直す'), disabled: true, on: { click: doRedo } }, icon('redo')),
      el('span.vsep'),
      // PC ではここにビューのバーの中身（表示・並べ替え・絞り込み）が入る（placeBars）
      el('span#tb-view.tb-slot'),
      el('span.vsep.tb-view-sep'),
      // セルごとの書式（折り返し・画像表示など。スプレッドシートのツールバーと同じく、押すと選べる）
      ...formatButtons(),
      el('span.grow'),
      // ここから右は SQLite ならではの道具。ボタンはアイコンだけで、名前はツールチップ
      // トランザクション：ふだんは「開始」、実行中は確定・取り消しをその場で
      el('button#tx-begin.tb-btn', { title: tr('トランザクションを開始（確定するまで変更を保存しない）'), 'aria-label': tr('トランザクション'), on: { click: beginTx } }, icon('tx')),
      el('span#tx-box.tx-box', { hidden: true },
        el('span.tx-label', { title: tr('確定するまで変更は保存されません') }, tr('● トランザクション中')),
        el('button.tb-btn.tx-commit', { title: tr('確定（COMMIT）'), on: { click: commitTx } }, tr('確定')),
        el('button.tb-btn.tx-rollback', { title: tr('取り消し（ROLLBACK）'), on: { click: rollbackTx } }, tr('取り消し'))),
      // 保護：テーブルなら常に出す（保護がなくても、ここから新しく保護できる）
      el('button#prot-btn.tb-btn', { title: tr('シートと範囲の保護'), 'aria-label': tr('保護'), on: { click: (e) => protPanel(e.currentTarget) } }, icon('lock'), el('span#prot-n.tb-count', { hidden: true })),
      el('button#console-btn.tb-btn', { title: tr('SQL コンソール（{0}`）', [MOD]), 'aria-label': 'SQL', on: { click: () => toggleConsole() } }, icon('terminal')),
      // PC ではここに「設計」が入る
      el('span#tb-panel.tb-slot'),
      el('span.vsep'),
      el('button.tb-btn.cmd-btn', { title: tr('コマンド（{0}K）', [MOD]), on: { click: () => palette() } }, el('kbd.tb-kbd', `${MOD}K`))),
    // 数式バー（値のエリア）：名前ボックス ＋ fx ＋ 入力欄
    el('div.fxbar',
      el('span#fx-ref.fx-ref', ''),
      // 式の入口：押すと列・関数・定数を選んで =式 を入れられる（スプレッドシートの「関数を挿入」）
      el('button#fx-btn.fx-btn', { dataset: { keepInput: '' }, title: tr('式を入力（= で始めると SQL の式として計算）'), on: { click: (e) => exprPicker(e.currentTarget) } }, 'fx'),
      el('input#fx-input.fx-input', { spellcheck: false, placeholder: '', autocomplete: 'off', autocorrect: 'off', autocapitalize: 'off', name: 'sqlite-sheet-fx', on: { keydown: onFxKey, input: onFxInput, focus: onFxFocus, blur: onFxBlur, pointerdown: onFxPointerDown } }),
      // スマホだけ：選んだセルを編集（✎）／編集中は確定（✓）
      el('button#fx-edit.fx-edit.phone-only', { title: tr('編集'), 'aria-label': tr('編集'), on: { click: phoneEditInFx } }, '✎'),
      // 確定できなかったときだけ、✓ の代わりに ✕（やめる）。書き直し始めたら ✓ に戻る
      el('button#fx-cancel.fx-cancel.phone-only', { dataset: { keepInput: '' }, title: tr('やめる'), 'aria-label': tr('やめる'), on: { click: cancelPhoneEdit } }, '✕'),
      el('button#fx-ok.fx-ok.phone-only', { dataset: { keepInput: '' }, title: tr('確定'), 'aria-label': tr('確定'), on: { click: commitPhoneEdit } }, '✓')),
    // スマホで編集中だけ：キーボードの上の、式でよく使う記号のキー
    el('div.sym-row.phone-only', ['=', '+', '-', '/', '*', '.', ',', ';', '(', ')'].map((k) =>
      el('button.sym-key', { type: 'button', dataset: { keepInput: '' }, on: { click: () => insertSym(k) } }, k))),
    el('main.workspace',
      el('section#sheet.sheet',
        viewBar(),
        el('div#sheet-head.sheet-head'),
        el('div#trust-bar.trust-bar', { hidden: true }),
        el('div#grid-host.grid-host')),
      el('aside#detail.detail-panel', { hidden: true }),
      el('aside#panel.panel', { hidden: true })),
    el('section#console.console', { hidden: true }),
    // 並びはスプレッドシートにならって ＋・≡・タブ・‹ ›。スマホでは ≡・タブ・＋（‹ › は出さない。CSS の order で入れ替える）
    el('footer.bottombar',
      el('button.tab-add', { title: tr('シートを追加'), on: { click: (e) => addSheetMenu(e.currentTarget) } }, tr('＋')),
      el('button.tab-list', { title: tr('シートの一覧'), on: { click: (e) => sheetList(e.currentTarget) } }, '≡'),
      el('div#tabs.tabs', { on: { wheel: tabsWheel, scroll: updateTabNav } }),
      el('span#tab-nav.tab-nav', { hidden: true },
        el('button#tab-prev.tab-nav-btn', { title: tr('前のシートへスクロール'), on: { click: () => scrollTabs(-1) } }, '‹'),
        el('button#tab-next.tab-nav-btn', { title: tr('次のシートへスクロール'), on: { click: () => scrollTabs(1) } }, '›')),
      el('span.grow'),
      el('span#status.status'),
      el('span#version.version')),
  );
  // タブ列の幅が変わったら（窓の大きさ・‹ › の出し入れ）ボタンの状態を合わせ直す
  new ResizeObserver(() => updateTabNav()).observe($('tabs'));
  sqlConsole = new SqlConsole($('console'), {
    onSchemaMaybeChanged: async () => {
      undo.clear();
      // シートがないときに表・ビューを作ったら、増えたもののうち先頭を開く（開いているシートがあれば切り替えない）
      const before = state.key ? null : new Set(allKeys(false));
      await refreshObjects();
      const key = state.key ?? allKeys(false).find((k) => !before.has(k)) ?? null;
      await showSheet(key, { keepView: true });
    },
    onDataChanged: async () => { undo.clear(); await state.grid?.reload(); },
    // データの変更を元に戻せる形で記録した（記録は消さない）
    onDataRecorded: async () => { await state.grid?.reload(); },
    trusted: trustedDb,
  });
  undo.onChange(updateUndoButtons);
  // DB への書き込み（成功したもの）を最終更新として記録する。ローカルファイルは対象外
  db.onLog((e) => { if (!e.error && state.dbName && !state.manual) store.touch(state.dbName, 'updated'); });
  // データが元に戻っても、シートの設定の変更が残っていれば未保存のまま
  db.onDirty((v) => {
    setDirty(v || state.settingsDirty); state.dataDirty = v;
    if (v && state.manual) state.manual.edited = true;
  });
  db.onTx(setTx);
  // タブに戻ってきたら、ファイルがほかのアプリで変更されていないか確かめる
  document.addEventListener('visibilitychange', () => { if (!document.hidden) checkExternalChange(); });
  addEventListener('keydown', onGlobalKey);
  // iPhone：シート画面ではページ全体を拡大させない（表は Grid が自分で拡大する）。
  // document に付けると、ホームで引っ張って更新できなくなるおそれがあるので、シート画面の要素にだけ付ける
  placeBars();
  // スマホかどうかが変わったら、部品の置き場所（ビュー・クエリの SQL の欄も）を合わせ直す
  phone.addEventListener('change', () => { placeBars(); if (state.key) showSheet(state.key, { keepView: true }); });
  for (const sel of ['.topbar', '.toolbar', '.fxbar', '.workspace', '.bottombar']) {
    document.querySelector(sel).addEventListener('gesturestart', (e) => { if (!document.body.classList.contains('at-home')) e.preventDefault(); });
  }
  // 未保存の新しい行があるまま閉じようとしたら確認
  // ファイルに保存していない変更があるとき、URL や埋め込みから開いてまだ保存していないときも確認
  addEventListener('beforeunload', (e) => { if (state.grid?.hasDraft || state.inTx || (state.manual && (state.dirty || unsaved()))) { e.preventDefault(); e.returnValue = ''; } });
  // .sqlite ファイルのドラッグ＆ドロップ
  document.documentElement.style.setProperty('--drop-label', JSON.stringify(tr('.sqlite・.sqlitesheet ファイルをドロップして開く')));
  addEventListener('dragover', (e) => { if (e.dataTransfer?.types.includes('Files')) { e.preventDefault(); document.body.classList.add('dropping'); } });
  addEventListener('dragleave', (e) => { if (!e.relatedTarget) document.body.classList.remove('dropping'); });
  addEventListener('drop', async (e) => {
    document.body.classList.remove('dropping');
    const f = e.dataTransfer?.files?.[0];
    if (!f) return;
    e.preventDefault();
    // Chrome / Edge ではハンドルも取れる（上書き保存できる）。イベントの中で呼ばないと取れない
    const item = [...e.dataTransfer.items].find((i) => i.kind === 'file');
    const handleP = item?.getAsFileSystemHandle?.().catch(() => null);
    const handle = await handleP;
    if (handle?.kind === 'file') return openHandle(handle);
    openBytesFile(new Uint8Array(await f.arrayBuffer()), f.name, null, null);
  });
}

function onGlobalKey(e) {
  if (modKey(e) && e.key.toLowerCase() === 's') {
    e.preventDefault(); // ブラウザの「ページを保存」は出さない
    if (state.manual) saveFile();
    else if (state.dbName) toast(tr('データベースは、変更のたびに自動で保存されています'));
    return;
  }
  if (modKey(e) && e.key === '`') { e.preventDefault(); if (state.dbName) toggleConsole(); return; }
  if (modKey(e) && e.key.toLowerCase() === 'k') { e.preventDefault(); palette(); return; }
  const inField = e.target.closest?.('input, textarea, select, [contenteditable]') && !e.target.classList.contains('grid-sink');
  // Ctrl+F：シートを見ているときは絞り込み（ほかの欄や、絞り込みの中で押したときはブラウザの検索のまま）
  if (modKey(e) && !e.shiftKey && !e.altKey && e.key.toLowerCase() === 'f' && !inField && state.key && !$('vb-filter')?.disabled) {
    e.preventDefault(); quickFilter(); return;
  }
  // 元に戻す（Z）・やり直す（Shift+Z、Y）。表のセルではグリッドが受ける
  const k = e.key.toLowerCase();
  if (!inField && modKey(e) && (k === 'z' || k === 'y') && !e.target.classList?.contains('grid-sink')) {
    e.preventDefault(); k === 'y' || e.shiftKey ? doRedo() : doUndo();
  }
}

function updateUndoButtons() {
  for (const [u, r] of [[$('undo-btn'), $('redo-btn')], [$('undo-btn2'), $('redo-btn2')]]) {
    if (!u) continue;
    u.disabled = !undo.canUndo(); r.disabled = !undo.canRedo();
    u.title = undo.canUndo() ? tr('元に戻す: {0}（{1}Z）', [undo.peekUndo(), MOD]) : tr('元に戻す');
    r.title = undo.canRedo() ? tr('やり直す: {0}（{1}Y）', [undo.peekRedo(), MOD]) : tr('やり直す');
  }
}

async function doUndo() {
  closePopover({ cancel: true }); // 開いているメニューの下書きは古くなるので捨てる
  try {
    const e = await undo.undo();
    await refreshDetailAfterUndo();
    if (e) toast(tr('元に戻しました：{0}{1}', [e.label, await showUndone(e, 'undo')]));
  } catch (e) { toast(tr('元に戻せませんでした：') + friendlyError(e.message), 'error'); }
}
async function doRedo() {
  closePopover({ cancel: true }); // 開いているメニューの下書きは古くなるので捨てる
  try {
    const e = await undo.redo();
    await refreshDetailAfterUndo();
    if (e) toast(tr('やり直しました：{0}{1}', [e.label, await showUndone(e, 'redo')]));
  } catch (e) { toast(tr('やり直せませんでした：') + friendlyError(e.message), 'error'); }
}

/**
 * 元に戻した・やり直した場所を見せる。その操作のシートへ切り替え、変わったセル・行・列を選んで光らせる。
 * 記録は DB で1本なので、見えないシートのものが戻ることがある（Google スプレッドシートと同じ動き）。
 * トーストに添える言葉を返す
 */
async function showUndone(e, dir) {
  const sheet = (dir === 'undo' ? e.undoSheet : e.redoSheet) ?? e.sheet;
  const cells = (dir === 'undo' ? e.cells?.before : e.cells?.after) ?? [];
  const cols = (dir === 'undo' ? e.undoCols : e.redoCols) ?? (e.col ? [e.col] : []);
  // CASCADE などで複数の表が変わったときは、表ごとの件数も添える（コンソールの実行はラベルに入っている）
  const many = e.tables && Object.keys(e.tables).length > 1 && !e.label.startsWith(tr('SQL コンソール')) ? tr('（{0}）', [tableSummary(e.tables)]) : '';
  if (sheet && sheet !== state.key && allKeys().includes(sheet)) await showSheet(sheet);
  else await state.grid?.reload();
  if (!sheet || sheet !== state.key || !state.grid) return many;
  // 光らせるのは、この表のセル・行だけ
  const t = sheet.slice(2);
  const hidden = await state.grid.reveal({ cells: cells.filter((c) => c.t === undefined || c.t === t), cols });
  return many + (hidden ? tr('（絞り込みで表示されていません）') : '');
}

function toggleConsole(force) {
  const open = sqlConsole.toggle(force);
  if (!open) state.grid?.focus();
}

// ======================================================================
// ようこそ画面
// ======================================================================
async function showWelcome() {
  closeViews();
  $('detail').hidden = true;
  document.body.classList.add('at-home'); // ホームでは上部バーをホーム用（アプリ名・検索）にし、下のバーを隠す
  sqlConsole?.toggle(false);
  if (state.manual) await db.close().catch(() => {}); // 未保存の確認は呼ぶ側で済ませている
  // ホームに来たら OPFS を取って一覧を読み直す。ほかのタブが持っていれば、一覧の代わりにそう知らせる
  let busy = false;
  try { busy = !(await refreshDbs()); } catch (e) { toast(friendlyError(e.message), 'error'); }
  dropManual(); setDirty(false);
  state.dbName = null; state.key = null; state.grid = null; state.source = null; state.model = null;
  $('db-name').hidden = true;
  $('fx-ref').textContent = ''; $('fx-input').value = ''; $('status').textContent = '';
  $('tabs').replaceChildren();
  $('sheet-head').replaceChildren();
  renderTrustBar();
  $('panel').hidden = true;
  setUrl();
  // 操作はすべて一覧より上に置く（一覧が長くなっても埋もれない）
  $('db-search').value = ''; hideSearch();
  store.ensureCreated(state.dbs);
  $('grid-host').replaceChildren(el('div.welcome',
    el('div.home',
      el('header.home-head',
        el('p.lead', tr('スプレッドシートの手軽さで、SQLite データベースを。'))),
      el('div.home-tools',
        el('button.btn.primary', { title: tr('空のデータベースを作る'), on: { click: newDb } }, tr('＋ 新規作成')),
        el('button.btn', { title: tr('.sqlite・.sqlitesheet ファイルを開く（ドラッグ＆ドロップでも可）'), on: { click: openFileDialog } }, tr('📂 ファイルから開く…')),
        el('button.btn', { title: tr('サンプルのデータベースを作る'), on: { click: (e) => sampleMenu(e.currentTarget) } }, tr('✨ サンプル'), el('span.caret', ' ▾'))),
      el('section.home-section',
        el('div.home-section-head',
          el('h2', tr('データベース')),
          state.dbs.length > 1 ? el('button.tool-btn.home-sort', { title: tr('並べ替え'), on: { click: (e) => sortMenu(e.currentTarget) } },
            tr('並べ替え：{0}', [SORTS[homeSort()]]), el('span.caret', ' ▾')) : null),
        busy
          ? el('div.home-empty.home-busy', el('p', tr('ほかのタブでブラウザの DB（一覧やブラウザに保存した DB）を使っています。そのタブで、ファイルや URL から開いた DB に切り替えるか、タブを閉じてから再試行してください。')),
            el('button.btn', { on: { click: () => showWelcome() } }, tr('再試行')))
          : state.dbs.length
          ? el('div.home-list', el('div.home-cols', el('span', tr('名前')), el('span', tr('最終閲覧'))), sortedDbs().map((n) => el('div.home-item',
            el('button.home-row', { title: tr('「{0}」を開く', [n]), on: { click: () => openDb(n) } },
              el('span.home-row-icon', appIcon()), el('span.home-row-name', n),
              el('span.home-row-time', viewedText(n))),
            el('button.icon-btn.home-more', {
              title: tr('「{0}」の操作', [n]), 'aria-label': tr('「{0}」の操作', [n]),
              on: { click: (e) => menu(e.currentTarget, dbActions(n, { anchor: e.currentTarget, home: true }), { align: 'end' }) },
            }, '⋯'))))
          : el('p.home-empty', tr('まだデータベースがありません。'), el('span.wide-only', tr('上の「＋ 新規作成」か「✨ サンプル」から始めましょう。')), el('span.narrow-only', tr('左上の ☰ から「新規作成」か「サンプル」を選んで始めましょう。')))),
      el('footer.home-foot', $('version').textContent,
        langSwitch()))));
}

// ホームの一覧の並べ替え（選んだものは覚えておく）。時刻の記録がないときは作成時刻を使う
const SORTS = { viewed: tr('最終閲覧'), updated: tr('最終更新'), name: tr('名前') };
function homeSort() { try { const v = localStorage.getItem('home-sort'); return v in SORTS ? v : 'viewed'; } catch { return 'viewed'; } }
function sortedDbs() {
  const by = homeSort();
  if (by === 'name') return [...state.dbs];
  const t = (n) => { const m = store.getMeta(n); return m[by] ?? m.created ?? 0; };
  return [...state.dbs].sort((a, b) => t(b) - t(a) || a.localeCompare(b));
}
function viewedText(n) {
  const m = store.getMeta(n), t = m.viewed ?? m.created;
  return t ? ago(t) : '—';
}
function sortMenu(anchor) {
  const cur = homeSort();
  menu(anchor, Object.entries(SORTS).map(([k, label]) => ({
    label, icon: k === cur ? '✓' : '',
    action: () => { try { localStorage.setItem('home-sort', k); } catch { /* 無視 */ } showWelcome(); },
  })), { align: 'end' });
}

// スマホのホーム：左から出るメニュー。ホームの操作を一通りここから選べる
function homeDrawer() {
  const items = [
    { label: tr('新規作成'), icon: tr('＋'), run: newDb },
    { label: tr('ファイルから開く…'), icon: '📂', run: openFileDialog },
    { label: tr('サンプル'), icon: '✨', run: () => sampleMenu($('db-search')) },
  ].filter(Boolean);
  const close = () => {
    wrap.classList.remove('open');
    removeEventListener('keydown', onKey);
    setTimeout(() => wrap.remove(), 200);
  };
  const onKey = (e) => { if (e.key === 'Escape') close(); };
  const wrap = el('div.drawer-wrap', { on: { click: (e) => { if (e.target === wrap) close(); } } },
    el('nav.drawer', { 'aria-label': tr('メニュー') },
      el('div.drawer-head', el('span.home-row-icon', appIcon()), el('span', tr('SQLiteシート'))),
      ...items.map((it) => el('button.drawer-item', { on: { click: () => { close(); it.run(); } } },
        el('span.mi-icon', it.icon), el('span', it.label))),
      el('div.drawer-foot', $('version').textContent, langSwitch())));
  document.body.append(wrap);
  addEventListener('keydown', onKey);
  requestAnimationFrame(() => wrap.classList.add('open'));
}

// ホームの検索窓：入力に合う DB をプルダウンで出し、選ぶと開く。
// URL らしい入力なら、一覧の先頭に「この URL を開く」を足す（DB の名前に使えない / か : があるか、DB ファイルの拡張子で終わる）
let searchHits = [], searchSel = 0;
const looksLikeUrl = (s) => !/\s/.test(s) && (/[/:]/.test(s) || /\.(sqlite3?|db|sqlitesheet)$/i.test(s));
function renderSearch() {
  const input = $('db-search'), list = $('db-search-list');
  const raw = input.value.trim(), q = raw.toLowerCase();
  if (!q) { hideSearch(); return; }
  const k = looksLikeUrl(raw) ? urlKind(raw) : null;
  searchHits = [...(k ? [{ url: raw, kind: k.kind }] : []), ...state.dbs.filter((n) => n.toLowerCase().includes(q))];
  searchSel = Math.min(searchSel, Math.max(0, searchHits.length - 1));
  list.replaceChildren(...(searchHits.length
    ? searchHits.map((n, i) => el('button.db-search-item' + (i === searchSel ? '.active' : ''), {
      role: 'option', 'aria-selected': String(i === searchSel), tabIndex: -1,
      on: { mousedown: (e) => e.preventDefault(), click: () => pickSearch(n) },
    }, ...(n.url
      ? [el('span.home-row-icon', '🌐'), el('span.dsi-text', el('span', tr('この URL を開く')), el('span.dsi-desc', URL_KINDS[n.kind]))]
      : [el('span.home-row-icon', appIcon()), el('span', n)])))
    : [el('div.db-search-none', tr('見つかりません'))]));
  list.hidden = false; input.setAttribute('aria-expanded', 'true');
}
function hideSearch() { $('db-search-list').hidden = true; $('db-search').setAttribute('aria-expanded', 'false'); }
function pickSearch(n) { $('db-search').value = ''; hideSearch(); $('db-search').blur(); if (n.url) openUrl(n.url); else openDb(n); }
function onSearchKey(e) {
  if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
    e.preventDefault();
    if (searchHits.length) { searchSel = (searchSel + (e.key === 'ArrowDown' ? 1 : -1) + searchHits.length) % searchHits.length; renderSearch(); }
  } else if (e.key === 'Enter') {
    e.preventDefault();
    if (searchHits[searchSel]) pickSearch(searchHits[searchSel]);
  } else if (e.key === 'Escape') {
    e.preventDefault(); e.target.value = ''; hideSearch();
  } else searchSel = 0;
}

// 「📂 ファイルから開く…」：.sqlite も .sqlitesheet も開ける。Chrome / Edge では最近開いたファイルも出す
async function openFileDialog() {
  if (!files.supported) return pickAndOpen();
  const recent = await files.list();
  const list = el('div.recent-list');
  const renderList = (rows) => list.replaceChildren(...(rows.length
    ? [el('h3', tr('最近開いたファイル')), ...rows.map((r) => el('div.recent-item',
      el('button.recent-row', { title: tr('「{0}」を開く', [r.name]), on: { click: () => { m.close(); openHandle(r.handle, { recentId: r.id }); } } },
        el('span.recent-icon', /\.sqlitesheet$/i.test(r.name) ? '📦' : '📄'), el('span.recent-name', r.name), el('span.recent-ago', ago(r.at))),
      el('button.icon-btn.recent-x', {
        title: tr('一覧から消す（ファイルは消えません）'), 'aria-label': tr('「{0}」を一覧から消す', [r.name]),
        on: { click: async () => { await files.remove(r.id); renderList(await files.list()); } },
      }, '✕')))]
    : []));
  renderList(recent);
  const m = modal([
    el('h2', tr('📂 ファイルから開く')),
    el('ul.file-mode-notes',
      el('li', tr('.sqlite（データベース）と .sqlitesheet（プロジェクト）を開けます')),
      el('li', tr('保存（{0}S）すると、開いたファイルに上書きします（.sqlite でシートの設定も変えていれば、保存先を選べます）。ほかのアプリでファイルが変更されていたら知らせます', [MOD])),
      el('li', tr('「別の場所に保存」でブラウザに保存すると、以後は自動で保存されます'))),
    el('button.btn.primary.file-mode-pick', { on: { click: () => { m.close(); pickAndOpen(); } } }, tr('📂 ファイルを選ぶ…')),
    list,
    el('div.modal-actions', el('button.btn', { on: { click: () => m.close() } }, tr('閉じる'))),
  ], { className: 'file-mode' });
}

function ago(t) {
  const m = Math.round((Date.now() - t) / 60000);
  if (m < 1) return tr('たった今');
  if (m < 60) return tr('{0} 分前', [m]);
  if (m < 60 * 24) return tr('{0} 時間前', [Math.round(m / 60)]);
  if (m < 60 * 24 * 30) return tr('{0} 日前', [Math.round(m / 60 / 24)]);
  return new Date(t).toLocaleDateString(locale);
}

// ======================================================================
// DB 操作
// ======================================================================
// key は内部キー（'t:名前' 等）、param は URL の ?sheet= の値
async function openDb(name, key, param) {
  // 未保存の新しい行・ファイルへの未保存の変更があれば先に片付ける（やめたら切り替えない）
  if (!(await leaveCurrent())) return;
  try {
    await db.open(name);
  } catch (e) { toast(friendlyError(e.message), 'error'); return showWelcome(); }
  dropManual(); setDirty(false);
  state.dbName = name;
  store.touch(name, 'viewed');
  await showDb(key, param);
}

/** DB 名の欄のツールチップ：何を開いていて、保存するとどうなるか */
function dbNameTitle() {
  const m = state.manual;
  if (!m) return tr('クリックして名前を変更');
  if (m.target) return tr('ファイル「{0}」を開いています（保存すると、このファイルに上書きします）', [m.target.handle.name]);
  if (m.embed) return tr('リンクに埋め込まれたデータを開いています（保存すると、保存先を選べます）');
  if (m.project) return tr('プロジェクトのファイルから読み込んでいます（保存すると、保存先を選べます）：{0}', [m.project]);
  if (m.kind === 'url') return tr('URL から読み込んでいます（保存すると、保存先を選べます）：{0}', [m.url]);
  return tr('ファイルから開いています（保存すると、保存先を選べます）');
}

// DB を開いた直後の画面づくり（データベース・ローカルファイル共通）
async function showDb(key, param) {
  const name = state.dbName;
  forgetAutoLabel(); // ラベルの判定は DB を開くたびに決め直す
  document.body.classList.remove('at-home');
  // ホームはページ全体がスクロールする。下までスクロールしたまま開くと、シート画面の上が切れて下が空くので一番上に戻す
  window.scrollTo(0, 0);
  state.views = new Map();
  viewSnaps.clear();
  state.key = null;
  state.schemaVer = null; // 開いたときの形を、最初の refreshObjects() で覚える
  undo.clear();
  Object.assign($('db-name'), {
    value: dbLabel(), hidden: false, readOnly: !!state.manual,
    title: dbNameTitle(),
  });
  await db.allowAttach(!store.isUntrusted(name));
  renderTrustBar();
  await refreshObjects();
  const keys = allKeys();
  const last = localStorage.getItem('last-sheet:' + name);
  if (param) key = keyOfParam(param);
  // 指定が無ければ、前に開いていたシートか先頭のシート（どちらも非表示のものは選ばない）
  const vis = tabKeys();
  await showSheet(keys.includes(key) ? key : vis.includes(last) ? last : vis[0] || keys[0] || null);
}

/**
 * 外から来た DB を信用するまでの知らせ（Google スプレッドシートの「外部とデータを送受信しようとしています」と同じ）。
 * 許可は DB ごとに覚え、ブラウザに保存・名前の変更・複製をしても、許可するまで引き継ぐ。URL から開いたものは閉じると許可を忘れ、手元のファイルは中身のハッシュで覚える（同じ中身を開き直したら聞き直さない）
 */
function renderTrustBar() {
  const bar = $('trust-bar'), name = state.dbName;
  bar.hidden = !name || !store.isUntrusted(name);
  bar.replaceChildren(...(bar.hidden ? [] : [
    el('span', tr('この DB は外から読み込んだものです。値が外部に送られたり、細工したファイルで攻撃されたりしないよう、外部の画像の表示・ほかのデータベースの参照・一部の形式（SVG・WebP・AVIF など）の画像の表示を止めています')),
    el('button.btn.sm.primary', { on: { click: () => allowExternal(name) } }, tr('アクセスを許可')),
  ]));
}

async function allowExternal(name) {
  if (state.dbName !== name) return;
  store.setUntrusted(name, false);
  store.trustHash(state.manual?.hash); // 手元のファイルは中身で覚え、同じ中身を開き直したときに聞き直さない
  await db.allowAttach(true);
  renderTrustBar();
  await reloadSheet();
}

// ======================================================================
// ローカルファイルを直接編集するモード
// 中身はメモリに読み込んで編集し、保存（Ctrl+S）したときだけファイルへ書く。閉じたら何も残さない
// ======================================================================
const dbLabel = () => (state.manual ? state.manual.name : state.dbName);

// ---------- トランザクション ----------
// 開始中の変更は確定（COMMIT）するまで DB に残らない。変えたセル・足した行には未確定の印を付ける
// 開始時の「元に戻す」の記録の写し。取り消したら、記録もこの状態に戻す
let txUndoSnap = null;
function setTx(v) {
  if (state.inTx === v) return;
  state.inTx = v;
  $('tx-box').hidden = !v;
  $('tx-begin').hidden = v;
  txMarks.clear();
  undo.resetTx();
  txMarks.on = v;
  if (v) txUndoSnap = undo.snapshot();
  state.grid?.render();
}

async function beginTx() {
  if (state.grid && !(await state.grid.flushDraft())) return;
  try { await db.begin(); toast(tr('トランザクションを開始しました。確定するまで変更は保存されません')); }
  catch (e) { toast(friendlyError(e.message), 'error'); }
}

async function commitTx() {
  if (state.grid && !(await state.grid.flushDraft())) return false;
  try { await db.commit(); toast(tr('確定しました'), 'success'); return true; }
  catch (e) { toast(tr('確定できませんでした：') + friendlyError(e.message), 'error'); return false; }
}

async function rollbackTx() {
  state.grid?.discardDraft?.();
  try {
    const snap = txUndoSnap;
    await db.rollback();
    if (snap) undo.restore(snap);
    await refreshObjects();
    if (state.key) await showSheet(state.key, { keepView: true });
    toast(tr('取り消しました'));
    return true;
  } catch (e) { toast(tr('取り消せませんでした：') + friendlyError(e.message), 'error'); return false; }
}

/** 離れる前に：トランザクション中なら確定か取り消しを選んでもらう */
async function settleTx() {
  if (!state.inTx) return true;
  const c = await choiceDialog({
    title: tr('トランザクション中です'),
    body: tr('確定していない変更があります。どうしますか？'),
    choices: [
      { label: tr('キャンセル'), value: null },
      { label: tr('取り消す（ROLLBACK）'), value: 'rollback', danger: true },
      { label: tr('確定する（COMMIT）'), value: 'commit', primary: true },
    ],
  });
  if (c === 'commit') return commitTx();
  if (c === 'rollback') return rollbackTx();
  return false;
}

function setDirty(v) {
  state.dirty = !!v;
  if (!v) { // 読み込み・保存・破棄で、シートの設定の変更も済んだことになる。比べる元も今の設定にする
    state.settingsDirty = false; state.dataDirty = false;
    if (state.manual?.ready) state.manual.base = projectSnap();
  }
  const b = $('save-state');
  if (!b) return;
  b.hidden = !state.manual;
  if (state.manual) {
    const saved = !!state.manual.target;
    b.replaceChildren(el('span.ss-mark', state.dirty ? '●' : '✓'),
      el('span.ss-text', state.dirty ? tr('未保存') : saved ? tr('保存済み') : tr('変更なし')));
    b.classList.toggle('dirty', state.dirty);
    b.disabled = !state.dirty;
    b.title = !state.dirty ? (saved ? tr('ファイルに保存されています') : tr('開いたときのままです'))
      : needsSaveTarget() ? tr('クリックして保存先を選ぶ（{0}S）', [MOD]) : tr('クリックしてファイルに上書き保存（{0}S）', [MOD]);
  }
  if (state.dbName) setUrl(); // タブのタイトルの「● 」
}

/** URL や埋め込みから開いて、まだ保存先がないか（元の URL を失うと開き直せない） */
function unsaved() { return state.manual?.kind === 'url' && !state.manual.target; }

/** メモリで開いていた DB（ファイル・URL から開いたもの）を手放す。端末側の設定と信用も消す（残したいものは .sqlitesheet に保存してもらう） */
function dropManual() {
  if (state.manual && state.dbName) store.removeDb(state.dbName);
  state.manual = null;
}

/** 手元のファイル（開いたもの・保存したもの）で、閉じると消えるシートの設定の変更があるか（.sqlitesheet に保存するなら、設定もそこに入る） */
function settingsWillBeLost() {
  const m = state.manual;
  return !!m?.ready && (m.kind === 'file' || !!m.target) && m.target?.kind !== 'project' && !sameSnap(m.initial, projectSnap());
}

/** 保存するときに、保存先を選んでもらうか：保存先がまだ無いか、保存先が .sqlite で、そこに入らないシートの設定も変えているとき */
function needsSaveTarget() {
  const t = state.manual.target;
  return !t || (t.kind === 'sqlite' && state.settingsDirty);
}

/**
 * 今の DB から離れてよいか。未保存の新しい行は保存し、ファイルの未保存の変更は保存するか尋ねる。
 * 手元のファイルのシートの設定（列の幅・保存クエリなど）は閉じると消えるので、変えていれば .sqlitesheet への保存を勧める
 */
async function leaveCurrent() {
  if (!(await detailCanLeave())) return false;
  if (state.grid && !(await state.grid.flushDraft())) return false;
  if (!(await settleTx())) return false;
  const lost = settingsWillBeLost();
  if (!state.manual || !(state.dirty || unsaved() || lost)) return true;
  const note = tr('列の幅・保存クエリなどのシートの設定は、閉じると消えます。残すには .sqlitesheet ファイルに保存してください。');
  const toSqlite = state.manual.target?.kind === 'sqlite';
  // 消えるのがシートの設定だけなら、データの保存は尋ねない
  const settingsOnly = !unsaved() && !state.dataDirty && (toSqlite || !state.dirty);
  const dataOnly = lost && toSqlite; // 保存先を選ぶ画面を重ねて出さないよう、ここで一緒に選んでもらう
  const c = settingsOnly
    ? await choiceDialog({
      title: tr('「{0}」のシートの設定は消えます', [state.manual.name]), body: note,
      choices: [{ label: tr('キャンセル'), value: null }, { label: tr('消して閉じる'), value: 'discard' }, ...projectChoices(saveDefault())],
    })
    : await choiceDialog({
      title: state.dirty ? tr('「{0}」への変更を保存しますか？', [state.manual.name]) : tr('「{0}」を保存しますか？', [state.manual.name]),
      body: state.dirty ? tr('保存しないと、開いてから行った変更は失われます。') : tr('まだどこにも保存していないので、閉じると開き直せないことがあります。'),
      note: lost ? note : null,
      choices: [
        { label: tr('キャンセル'), value: null },
        { label: tr('保存しない'), value: 'discard' },
        dataOnly ? dataOnlyChoice('save') : { label: tr('保存する'), value: 'save', primary: !lost },
        ...(lost ? projectChoices(saveDefault()) : []),
      ],
    });
  if (c === 'save') return saveFile(false, { open: false, dataOnly });
  if (c === 'project' || c === 'pair') return saveToNewFile(c);
  if (c === 'discard') { await db.close(); setDirty(false); return true; }
  return false;
}

// ======================================================================
// ファイルから開く・保存する
// 開いたものはどれもメモリにある（state.manual）。保存（Ctrl+S）は保存先（state.manual.target）に上書きする。
// 保存先は、開いたファイルか、初めて保存したときに選んだもの：
//   { kind: 'sqlite', handle, stamp }
//   { kind: 'project', handle, stamp, db: { path } | { embed: true }, dbHandle, dbStamp }
// 保存先がまだ無いか、保存先が .sqlite でシートの設定も変えていれば（needsSaveTarget()）、保存するときに「ブラウザに保存」「.sqlite」「.sqlitesheet（単体）」「.sqlitesheet と .sqlite の組」から選んでもらう。
// ブラウザに保存すると、ブラウザの DB（OPFS）になり、以後は自動保存
// ======================================================================
const stampOf = (f) => `${f.lastModified}:${f.size}`;
const OPEN_TYPES = [{
  description: tr('SQLite データベース・SQLiteシートのプロジェクト'),
  accept: { 'application/x-sqlite3': ['.sqlite', '.sqlite3', '.db'], 'application/json': [project.EXT] },
}];
const isUrlLike = (s) => /^[a-z][a-z0-9+.-]*:/i.test(s);

async function pickAndOpen() {
  if (files.supported) {
    let handle;
    try { [handle] = await window.showOpenFilePicker({ types: OPEN_TYPES, id: 'sqlite-sheet' }); } catch (e) {
      if (e.name !== 'AbortError') toast(friendlyError(e.message), 'error');
      return;
    }
    return openHandle(handle);
  }
  // スマホのファイル選択は、知らない拡張子（.sqlite など）を選べなくすることがあるので絞らない。中身で見分ける
  const f = await pickFile(isTouch ? '' : `.sqlite,.sqlite3,.db,${project.EXT},application/x-sqlite3,application/json`);
  if (f) await openBytesFile(new Uint8Array(await f.arrayBuffer()), f.name, null, null);
}

/** ファイルハンドルから開く（Chrome / Edge。最近開いたファイルにも加える） */
async function openHandle(handle, { recentId = null } = {}) {
  let f;
  try {
    if (!(await files.ensurePermission(handle, 'read'))) { toast(tr('ファイルを読むことが許可されなかったため、開けませんでした'), 'error'); return; }
    f = await handle.getFile();
  } catch (e) {
    if (e.name === 'NotFoundError' && recentId != null) {
      if (await confirmDialog({ title: tr('「{0}」が見つかりません', [handle.name]), body: tr('ファイルが移動・削除・名前の変更をされた可能性があります。最近開いたファイルの一覧から消しますか？'), okLabel: tr('一覧から消す') })) {
        await files.remove(recentId);
      }
      return;
    }
    toast(friendlyError(e.message), 'error');
    return;
  }
  files.add(handle).catch(() => {});
  await openBytesFile(new Uint8Array(await f.arrayBuffer()), handle.name, handle, stampOf(f));
}

/** 手元のファイルの中身を開く。.sqlite か .sqlitesheet かは中身で見分ける。handle があれば、保存でそこに上書きする */
async function openBytesFile(bytes, filename, handle, stamp) {
  if (project.looksLikeProject(bytes)) return openProjectFile(bytes, filename, handle, stamp);
  if (!isSqlite(bytes)) { toast(tr('SQLite のデータベースファイルでも、SQLiteシートのプロジェクトでもありません'), 'error'); return; }
  if (!(await leaveCurrent())) return;
  await openLoaded(bytes, {
    key: FILE + filename, name: filename, file: true, opened: 'sqlite', hash: await contentHash(bytes),
    target: handle ? { kind: 'sqlite', handle, stamp } : null,
  });
}

/**
 * 手元の .sqlitesheet を開く。db が相対パスなら、ブラウザはパスからファイルを開けないので、その DB ファイルを選んでもらう
 * （選んだファイルは、保存するときの DB の書き込み先にもなる）
 */
async function openProjectFile(bytes, filename, handle, stamp) {
  const r = project.parseProjectFile(new TextDecoder().decode(bytes));
  if (r.error) { toast(r.error, 'error', 8000); return; }
  for (const w of r.warnings) toast(w, 'info', 6000);
  const p = r.project;
  let dbBytes, dbUrl = null, dbHandle = null, dbStamp = null;
  if (p.db_embed) {
    dbBytes = await decodeEmbed(p.db_embed);
    if (!dbBytes) { toast(tr('プロジェクトに埋め込まれた DB（db_embed）を読めませんでした'), 'error'); return; }
  } else if (isUrlLike(p.db)) {
    const url = httpUrl(p.db);
    if (!url) { toast(tr('読み込めない URL です：{0}', [p.db]), 'error'); return; }
    dbUrl = url.href;
    dbBytes = await fetchUrl(url);
    if (!dbBytes) return;
  } else {
    const picked = await pickDbFile(p.db, 'read');
    if (!picked) return;
    ({ bytes: dbBytes, handle: dbHandle, stamp: dbStamp } = picked);
  }
  if (!isSqlite(dbBytes)) { toast(tr('SQLite のデータベースファイルではありません'), 'error'); return; }
  // 埋め込みの DB はプロジェクトと一緒にしか変わらないので、ずれを調べるのは別のファイル・URL の DB だけ
  const fit = p.db ? await fitProjectToDb(p.sheets, dbBytes) : { sheets: p.sheets, fitted: false };
  if (!fit) return;
  // ずれを確かめてから今の DB を離れる（開かないなら、今の画面のまま）
  if (!(await leaveCurrent())) return;
  const name = filename.replace(/\.sqlitesheet$/i, '') || tr('プロジェクト');
  await openLoaded(dbBytes, {
    key: FILE + filename, name, file: true, url: dbUrl, sheets: fit.sheets, fitted: fit.fitted, hash: await contentHash(bytes, dbBytes),
    opened: p.db && !isUrlLike(p.db) ? 'pair' : 'project',
    target: handle ? { kind: 'project', handle, stamp, db: p.db ? { path: p.db } : { embed: true }, dbHandle, dbStamp } : null,
  });
}

/**
 * プロジェクトが相対パスで指す DB ファイルを選んでもらう。mode は 'read'（開くとき）か 'readwrite'（保存するとき）。
 * 返り値 { bytes, handle, stamp }（handle は選べるブラウザだけ）か、やめたら null
 */
async function pickDbFile(path, mode) {
  const ok = await confirmDialog({
    title: tr('DB ファイル「{0}」を選んでください', [path]),
    body: tr('このプロジェクトは DB を相対パスで指しています。ブラウザはパスからファイルを開けないので、そのファイルを選んでください。'),
    okLabel: tr('ファイルを選ぶ…'),
  });
  if (!ok) return null;
  const want = path.split('/').pop();
  if (files.supported) {
    let handle;
    try { [handle] = await window.showOpenFilePicker({ types: files.PICKER_TYPES, id: 'sqlite-sheet-db' }); } catch (e) {
      if (e.name !== 'AbortError') toast(friendlyError(e.message), 'error');
      return null;
    }
    if (!(await files.ensurePermission(handle, mode))) { toast(tr('ファイルの読み書きが許可されませんでした'), 'error'); return null; }
    if (handle.name !== want) toast(tr('選んだファイル「{0}」は、プロジェクトに書かれた名前「{1}」と違います', [handle.name, want]), 'info', 6000);
    const f = await handle.getFile();
    return { bytes: new Uint8Array(await f.arrayBuffer()), handle, stamp: stampOf(f) };
  }
  if (mode === 'readwrite') return null;
  const f = await pickFile(isTouch ? '' : '.sqlite,.sqlite3,.db,application/x-sqlite3');
  if (!f) return null;
  if (f.name !== want) toast(tr('選んだファイル「{0}」は、プロジェクトに書かれた名前「{1}」と違います', [f.name, want]), 'info', 6000);
  return { bytes: new Uint8Array(await f.arrayBuffer()), handle: null, stamp: null };
}

/**
 * 「💾 保存」（Ctrl+S）：保存先に上書きする。保存先を選ぶ必要があれば（needsSaveTarget()）選んでもらう。保存できたら true。
 * force でなければ、先にほかのアプリでの変更を確かめる。dataOnly は、保存先の .sqlite にデータだけを上書きすると決めているとき
 */
async function saveFile(force = false, { open = true, dataOnly = false } = {}) {
  if (!state.manual) return false;
  if (state.grid && !(await state.grid.flushDraft())) return false;
  if (state.inTx) { toast(tr('トランザクション中です。先に確定か取り消しをしてください'), 'error'); return false; }
  const t = state.manual.target;
  if (t && !force && await changedOutside(t.handle, t.stamp)) return resolveConflict({ saving: true, open, dataOnly });
  if (!dataOnly && needsSaveTarget()) return saveAs({ open, overwrite: !!t });
  return writeTarget(t);
}

/**
 * 「💾 別の場所に保存…」：ブラウザ・.sqlite・.sqlitesheet（単体・組）から選ぶ。
 * overwrite は、保存先の .sqlite に入らないシートの設定も変えて「保存」したとき。.sqlite の選択肢は、元のファイルへのデータだけの上書きにする
 */
async function saveAs({ open = true, overwrite = false } = {}) {
  if (!state.manual) return false;
  if (state.grid && !(await state.grid.flushDraft())) return false;
  if (state.inTx) { toast(tr('トランザクション中です。先に確定か取り消しをしてください'), 'error'); return false; }
  const def = saveDefault();
  const c = await choiceDialog({
    title: tr('保存先を選んでください'),
    body: overwrite ? tr('列の幅・保存クエリ・絞り込みなどのシートの設定も変えています。.sqlite にはデータしか入らないので、設定も残すには .sqlitesheet に保存してください。')
      : files.supported ? tr('ファイルに保存すると、次からは {0}S でそのファイルに上書きします。', [MOD])
      : tr('このブラウザでは、ファイルに上書き保存できません（書き出すだけです）。'),
    choices: [
      { label: tr('キャンセル'), value: null },
      { label: tr('ブラウザに保存'), hint: tr('このブラウザの中に名前を付けて置き、以後は自動で保存します'), value: 'browser' },
      overwrite ? dataOnlyChoice('overwrite') : { label: tr('.sqlite ファイル'), hint: tr('データだけを保存します'), value: 'sqlite', primary: def === 'sqlite' },
      ...projectChoices(def),
    ],
  });
  if (c === 'browser') return saveToBrowser({ open });
  if (c === 'overwrite') return writeTarget(state.manual.target);
  if (c === 'sqlite' && settingsWillBeLost() && !(await confirmDialog({
    title: tr('シートの設定は .sqlite に入りません'),
    body: tr('列の幅・保存クエリなどのシートの設定を変えています。.sqlite にはデータだけを保存するので、閉じると設定は消えます。残すには .sqlitesheet に保存してください。'),
    okLabel: tr('.sqlite に保存'),
  }))) return false;
  if (c === 'sqlite' || c === 'project' || c === 'pair') return saveToNewFile(c);
  return false;
}

/**
 * 保存先の選択肢の既定（緑で示し、Enter で選べる）。開いたものの形に合わせる：
 * 手元の .sqlite なら .sqlite。ただしシートの設定を変えていれば、それを残せる組。.sqlitesheet ならその DB の指し方（埋め込み・URL は単体、パスは組）。
 * 保存先を選んだ後はその形。それ以外（URL・リンクから開いたもの）は既定なし。返り値 'sqlite'・'project'・'pair' か null
 */
function saveDefault() {
  const m = state.manual, t = m?.target;
  if (t?.kind === 'project') return t.db.path && !isUrlLike(t.db.path) ? 'pair' : 'project';
  if (t?.kind === 'sqlite' || m?.opened === 'sqlite') return settingsWillBeLost() ? 'pair' : 'sqlite';
  return m?.opened || null;
}

/** 保存先の .sqlite に、シートの設定を残さずデータだけを上書きする選択肢 */
const dataOnlyChoice = (value) => ({
  label: tr('「{0}」にデータだけ上書き', [state.manual.target.handle.name]), hint: tr('シートの設定は残らず、閉じると消えます'), value,
});

/**
 * .sqlitesheet の保存の2通り（選択肢）。value は 'project'（単体）か 'pair'（組）。def は既定にする value
 * 単体は DB を埋め込む。ただし URL から開いて変更が無ければ、DB はその URL を指す（どちらもこのファイル1つで開ける）。
 * 組は、データを同じフォルダの .sqlite に置き、.sqlitesheet からはその名前（相対パス）で指す
 */
function projectChoices(def = null) {
  const byUrl = sameAsUrl();
  return [
    { label: tr('.sqlitesheet ファイル（単体）'), value: 'project', primary: def === 'project',
      hint: byUrl ? tr('シートの設定と、データの URL を、このファイル1つに入れます') : tr('データ（DB を埋め込む）とシートの設定を、このファイル1つに入れます') },
    { label: tr('.sqlitesheet と .sqlite の組'), value: 'pair', primary: def === 'pair', hint: tr('シートの設定を .sqlitesheet に、データを同じフォルダの .sqlite に分けて保存します') },
  ];
}

/** 単体の .sqlitesheet で、DB をどう指すか：URL から開いて変更が無ければその URL、それ以外は埋め込む */
function singleDbMode() {
  return sameAsUrl() ? { path: new URL(state.manual.url, location.href).href } : { embed: true };
}
/** URL から開いて、データがその URL のままか（書き換えたら、どこかに保存した後も URL のデータとは違う） */
function sameAsUrl() {
  const m = state.manual;
  return !!m?.url && !m.edited;
}

/** 保存の名前の候補（拡張子を除く） */
const saveBase = () => {
  const m = state.manual;
  return (m ? (m.wanted || m.name) : state.dbName).replace(/\.(sqlite3?|db|sqlitesheet)$/i, '');
};

/** 保存ピッカーを出す。やめたら null（やめた以外の失敗は知らせる） */
async function savePicker(opts) {
  try { return await window.showSaveFilePicker(opts); } catch (e) {
    if (e.name !== 'AbortError') toast(friendlyError(e.message), 'error');
    return null;
  }
}

/**
 * 組の2つのファイルを選んでもらう：.sqlitesheet を選び、続けて同じフォルダから始めて .sqlite を選ぶ。
 * ブラウザはフォルダが同じかを確かめられないので、同じフォルダに置くよう頼む。返り値 { handle, dbHandle } か、やめたら null
 */
async function pickPair(base) {
  const t = state.manual?.target;
  const startIn = t?.dbHandle || t?.handle;
  const handle = await savePicker({ suggestedName: base + project.EXT, types: project.PICKER_TYPES, id: 'sqlite-sheet-project', ...(startIn ? { startIn } : {}) });
  if (!handle) return null;
  // 手元の .sqlite から開いたなら、その名前を候補にする（同じフォルダなら元のファイルに上書きする）
  const dbName = t?.kind === 'sqlite' ? t.handle.name : t?.dbHandle ? t.dbHandle.name : base + '.sqlite';
  // 2つ目のピッカーは、ボタンを押してもらってから出す（1つ目で時間がかかると、ブラウザがピッカーを出さないことがある）
  const ok = await confirmDialog({
    title: tr('データを保存する .sqlite を選んでください'),
    body: tr('「{0}」と同じフォルダに保存してください。「{0}」には、この .sqlite のファイル名だけを書きます。', [handle.name]),
    okLabel: tr('ファイルを選ぶ…'),
  });
  const dbHandle = ok ? await savePicker({ suggestedName: dbName, types: files.PICKER_TYPES, startIn: handle }) : null;
  if (dbHandle) return { handle, dbHandle };
  // やめたら、1つ目のピッカーが作った空のファイルを消す（Chrome は選んだ時点で作る。中身のある既存のファイルは消さない）
  try { if ((await handle.getFile()).size === 0) await handle.remove?.(); } catch { /* 消せなくてもよい */ }
  return null;
}

/** 上書きできないブラウザで、組の2つのファイルを書き出す。返り値は信用に使う中身 [.sqlitesheet, .sqlite] */
async function exportPair(base) {
  const dbFile = base + '.sqlite', dbBytes = await db.exportDb(state.dbName);
  const text = new TextEncoder().encode(await projectFileText({ path: dbFile }));
  await exportFile(dbBytes, dbFile, 'application/x-sqlite3');
  await exportFile(text, base + project.EXT, 'application/json');
  return [text, dbBytes];
}

/** 新しいファイルに保存し、以後の保存先にする（上書きできないブラウザでは書き出すだけ）。kind は 'sqlite'・'project'（単体）・'pair'（組） */
async function saveToNewFile(kind) {
  const m = state.manual;
  const base = saveBase();
  if (typeof window.showSaveFilePicker !== 'function') {
    try {
      if (kind === 'pair') {
        await trustSaved(...await exportPair(base));
      } else if (kind === 'sqlite') {
        const bytes = await db.exportDb(state.dbName);
        await exportFile(bytes, base + '.sqlite', 'application/x-sqlite3');
        await trustSaved(bytes);
      } else {
        const bytes = new TextEncoder().encode(await projectFileText(singleDbMode()));
        await exportFile(bytes, base + project.EXT, 'application/json');
        await trustSaved(bytes, await db.exportDb(state.dbName));
      }
      return true;
    } catch (e) { toast(friendlyError(e.message), 'error'); return false; }
  }
  let target;
  if (kind === 'pair') {
    const p = await pickPair(base);
    if (!p) return false;
    target = { kind: 'project', handle: p.handle, stamp: null, db: { path: p.dbHandle.name }, dbHandle: p.dbHandle, dbStamp: null };
  } else {
    const handle = await savePicker({
      suggestedName: base + (kind === 'sqlite' ? '.sqlite' : project.EXT), types: kind === 'sqlite' ? files.PICKER_TYPES : project.PICKER_TYPES,
      id: kind === 'sqlite' ? 'sqlite-sheet' : 'sqlite-sheet-project',
    });
    if (!handle) return false;
    target = kind === 'sqlite' ? { kind, handle, stamp: null } : { kind, handle, stamp: null, db: singleDbMode(), dbHandle: null, dbStamp: null };
  }
  if (!(await writeTarget(target, { writeDb: kind === 'pair' }))) return false;
  m.target = target;
  m.name = target.kind === 'sqlite' ? target.handle.name : target.handle.name.replace(/\.sqlitesheet$/i, '');
  files.add(target.handle).catch(() => {});
  Object.assign($('db-name'), { value: dbLabel(), title: dbNameTitle() });
  setDirty(false);
  return true;
}

/** プロジェクトのファイルの中身（dbMode は { path } か { embed: true }） */
async function projectFileText(dbMode) {
  const embed = dbMode.embed ? toBase64Url(await deflate(await db.exportDb(state.dbName))) : null;
  return project.projectText({ db: dbMode.path || null, embed, sheets: project.collectSheets(state.dbName, allKeys(), state.queries) });
}

/**
 * 手元のファイルの信用を見分ける、中身の SHA-256（16進）。名前や場所でなく中身で見分ける（同じ名前の別物・同じ場所に上書きされた別物を信用しない）。
 * parts は .sqlite ならその中身、.sqlitesheet ならプロジェクトのファイルと DB の中身（クエリシートの SQL も信用の対象なので両方）。
 * 計算できない（安全でない接続など）ときは null（毎回聞く）
 */
async function contentHash(...parts) {
  try {
    const hex = async (b) => [...new Uint8Array(await crypto.subtle.digest('SHA-256', b))].map((x) => x.toString(16).padStart(2, '0')).join('');
    const hs = await Promise.all(parts.map(hex));
    return hs.length === 1 ? hs[0] : hex(new TextEncoder().encode(hs.join(' ')));
  } catch { return null; }
}

/** 信用している手元のファイルを保存したら、書いた中身も信用したものとして覚える（自分の保存で信用が外れないように）。parts は contentHash と同じ */
async function trustSaved(...parts) {
  const m = state.manual;
  if (m?.kind !== 'file' || store.isUntrusted(state.dbName)) return;
  m.hash = await contentHash(...parts);
  store.trustHash(m.hash);
}

/** ファイルに書く（createWritable は一時ファイルに書いて閉じたときに差し替えるので、途中で失敗しても元は壊れない） */
async function writeHandle(handle, bytes) {
  if (!(await files.ensurePermission(handle, 'readwrite'))) throw new Error(tr('ファイルに書き込むことが許可されませんでした'));
  const w = await handle.createWritable();
  try { await w.write(bytes); await w.close(); } catch (e) {
    await w.abort().catch(() => {});
    throw new Error(tr('ファイルに保存できませんでした：{0}', [e?.message ?? e]));
  }
  return stampOf(await handle.getFile());
}

/** 開いた（保存した）後に、ほかのアプリでファイルが変わったか */
async function changedOutside(handle, stamp) {
  if (!stamp) return false;
  try { return stampOf(await handle.getFile()) !== stamp; } catch { return false; }
}

/**
 * 保存先に書く（ほかのアプリでの変更は、呼ぶ側で確かめておく）。
 * プロジェクトの DB がパスなら、データが変わったとき（writeDb なら必ず）DB ファイルにも書く（書き込み先は初回に選んでもらう）
 */
async function writeTarget(t, { writeDb = false } = {}) {
  try {
    if (t.kind === 'sqlite') {
      const bytes = await db.exportDb(state.dbName);
      t.stamp = await writeHandle(t.handle, bytes);
      await trustSaved(bytes);
    } else {
      if (t.db.path && (writeDb || state.dataDirty) && !(await writeProjectDb(t))) return false;
      const text = new TextEncoder().encode(await projectFileText(t.db));
      t.stamp = await writeHandle(t.handle, text);
      await trustSaved(text, await db.exportDb(state.dbName));
    }
  } catch (e) { toast(friendlyError(e.message), 'error'); return false; }
  await db.markClean();
  setDirty(false);
  toast(tr('「{0}」に保存しました', [t.handle.name]), 'success');
  return true;
}

/** パスで指す DB ファイルに書く。書けない（URL・選ばなかった）ときは、埋め込みに切り替えるか尋ねる。続けてよければ true */
async function writeProjectDb(t) {
  if (!t.dbHandle) {
    const picked = isUrlLike(t.db.path) ? null : await pickDbFile(t.db.path, 'readwrite');
    if (!picked) {
      const c = await choiceDialog({
        title: tr('DB の変更を「{0}」に書き込めません', [t.db.path]),
        body: isUrlLike(t.db.path) ? tr('このプロジェクトは DB を URL で指しているので、ブラウザから書き換えられません。') : tr('DB ファイルが選ばれなかったので、書き込めません。'),
        choices: [
          { label: tr('キャンセル'), value: null },
          { label: tr('DB を埋め込んで保存'), hint: tr('プロジェクトのファイルの中に DB を入れます'), value: 'embed', primary: true },
        ],
      });
      if (c !== 'embed') return false;
      t.db = { embed: true };
      return true;
    }
    t.dbHandle = picked.handle; t.dbStamp = picked.stamp;
  }
  if (await changedOutside(t.dbHandle, t.dbStamp)
    && !(await confirmDialog({ title: tr('「{0}」は、開いた後にほかのアプリで変更されています', [t.dbHandle.name]), body: tr('上書きすると、ほかのアプリでの変更は失われます。'), okLabel: tr('上書き保存'), danger: true }))) return false;
  t.dbStamp = await writeHandle(t.dbHandle, await db.exportDb(state.dbName));
  return true;
}

/**
 * 「ブラウザに保存」：名前を聞いて、ブラウザの DB（OPFS）として保存する。
 * open なら保存した DB に切り替える（以後は自動保存）。保存できたら true
 */
async function saveToBrowser({ open = true } = {}) {
  // 名前の重なりを確かめるため、先に OPFS を取って一覧を読む。やめたら手放す（メモリで開いたまま）
  let ok;
  try { ok = await refreshDbs(); } catch (e) { toast(friendlyError(e.message), 'error'); return false; }
  if (!ok) { toast(friendlyError('BUSY'), 'error', 8000); return false; }
  const giveUp = () => { db.release().catch(() => {}); return false; };
  let def = (state.manual.wanted || state.manual.name).replace(/\.(sqlite3?|db|sqlitesheet)$/i, ''), i = 2;
  const base = def;
  while (state.dbs.includes(def)) def = `${base} (${i++})`;
  const anchor = $('save-state').offsetParent ? $('save-state') : $('file-btn');
  const name = await ask(anchor, {
    title: tr('ブラウザに保存する名前'), value: def, okLabel: tr('保存'),
    validate: (v) => validDbName(v) || (state.dbs.includes(v) ? tr('「{0}」は既にあります', [v]) : null),
  });
  if (!name) return giveUp();
  const key = state.key;
  try {
    const bytes = await db.exportDb(state.dbName);
    store.removeDb(name);
    await db.importDb(name, bytes);
    store.copyDb(state.dbName, name);
    requestPersist();
    await refreshDbs();
  } catch (e) { toast(friendlyError(e.message), 'error'); return giveUp(); }
  toast(tr('ブラウザに「{0}」として保存しました。以後は自動で保存されます', [name]), 'success');
  // 保存できたので、メモリの方は捨ててよい。URL も保存した DB のものに置き換える（「戻る」で読み直さない）
  await db.close(); dropManual(); state.dbName = null; setDirty(false);
  if (open) { history.replaceState(null, '', urlOf(name)); await openDb(name, key); }
  return true;
}

/** 保存先のファイルを読み直す（この画面の未保存の変更は捨てる） */
async function reloadFile() {
  const t = state.manual?.target;
  if (!t) return false;
  setDirty(false);
  await db.markClean();
  await openHandle(t.handle);
  toast(tr('「{0}」を読み直しました', [t.handle.name]));
  return true;
}

// ほかのアプリでファイルが変更されていたとき。保存しようとしたとき・タブに戻ったときに呼ぶ（opts は、上書きを選んだときの saveFile() の引数）
let askingConflict = false;
async function resolveConflict({ saving = false, ...opts } = {}) {
  if (askingConflict) return false;
  askingConflict = true;
  try {
    const name = state.manual.target.handle.name;
    if (!saving && !state.dirty) {
      // こちらに未保存の変更がなければ、読み直すかどうかだけ
      if (await confirmDialog({ title: tr('「{0}」がほかのアプリで変更されました', [name]), body: tr('読み直して、ファイルの今の内容を表示しますか？'), okLabel: tr('読み直す') })) return reloadFile();
      return false;
    }
    const c = await choiceDialog({
      title: tr('「{0}」は、開いた後にほかのアプリで変更されています', [name]),
      body: tr('どちらの内容を残すか選んでください。'),
      choices: [
        { label: tr('キャンセル'), value: null },
        { label: tr('ファイルを読み直す'), hint: tr('この画面での変更を捨てる'), value: 'reload' },
        { label: tr('上書き保存'), hint: tr('ほかのアプリでの変更を捨てる'), value: 'overwrite', danger: true },
      ],
    });
    if (c === 'overwrite') { askingConflict = false; return saveFile(true, opts); }
    if (c === 'reload') {
      state.manual.initial = projectSnap(); // シートの設定の変更も捨てると決めたので、読み直すときに重ねて聞かない
      return reloadFile();
    }
    return false;
  } finally { askingConflict = false; }
}

let lastCheckedStamp = null;
async function checkExternalChange() {
  const t = state.manual?.target;
  if (!t?.stamp || askingConflict) return;
  try {
    const now = stampOf(await t.handle.getFile());
    if (now === t.stamp) { lastCheckedStamp = null; return; }
    // 同じ変更について何度も尋ねない（キャンセルしたら、次に保存するときまで黙る）
    if (now === lastCheckedStamp) return;
    lastCheckedStamp = now;
    await resolveConflict();
  } catch { /* ファイルが消えた等は、保存しようとしたときに知らせる */ }
}

// ファイルを閉じてホームへ
async function closeFile() {
  if (!(await leaveCurrent())) return;
  showWelcome();
}

// OPFS の DB が消されにくくなるよう頼む。Firefox では確認が出るので、データベースを作る・取り込むときだけ
async function requestPersist() {
  try { if (navigator.storage?.persist && !(await navigator.storage.persisted())) await navigator.storage.persist(); } catch { /* 無視 */ }
}

function validDbName(v) {
  if (!v) return tr('名前を入力してください');
  if (/[\\/:*?"<>|]/.test(v)) return tr('使えない文字が含まれています（\\ / : * ? " < > |）');
  return null;
}

async function newDb(anchor) {
  if (!(await leaveCurrent())) return;
  const name = await ask(anchor instanceof Element ? anchor : $('file-btn'), {
    title: tr('新しいデータベース'), value: uniqueName(tr('データベース'), state.dbs), placeholder: tr('名前'), okLabel: tr('作成'),
    validate: (v) => validDbName(v) || (state.dbs.includes(v) ? tr('「{0}」は既にあります', [v]) : null),
  });
  if (!name) return;
  try {
    store.removeDb(name); // 同名で作り直したときに前の DB の設定を引き継がない
    await db.create(name);
    requestPersist();
    dropManual(); setDirty(false);
    await refreshDbs();
    state.dbName = null;
    await openDb(name);
    toast(tr('「{0}」を作成しました', [name]), 'success');
  } catch (e) { toast(friendlyError(e.message), 'error'); }
}

// サンプル：docs/examples のプロジェクト。DB とシートの設定を、ブラウザの DB として取り込む（DB の名前はサンプルの名前）
const SAMPLES = [
  { file: 'sample', name: tr('商品'), desc: tr('1つの表と、クエリ・ビューの小さな例') },
  { file: 'met', name: tr('美術館の所蔵品'), desc: tr('作品・作者・タグを多対多でつないだ表と画像') },
  { file: 'images', name: tr('画像と URL'), desc: tr('セルに出す画像・URL・長い文の見え方') },
  { file: 'views', name: tr('編集できるビュー'), desc: tr('INSTEAD OF トリガーで書き換えられるビュー') },
];

function sampleMenu(anchor) {
  menu(anchor, [{ header: tr('サンプルを作成') },
    ...SAMPLES.map((s) => ({ label: s.name, desc: s.desc, icon: '✨', action: () => makeSample(s) }))], { align: 'end' });
}

async function makeSample(sample) {
  if (!(await leaveCurrent())) return;
  const SAMPLE_PROJECT = new URL(`../docs/examples/${sample.file}.sqlitesheet`, import.meta.url);
  let name = sample.name, i = 2;
  while (state.dbs.includes(name)) name = `${sample.name}${i++}`;
  const text = await fetchUrl(SAMPLE_PROJECT);
  if (!text) return;
  const { project: p, error } = project.parseProjectFile(new TextDecoder().decode(text));
  if (error) return loadFail(error);
  const bytes = await fetchUrl(new URL(p.db, SAMPLE_PROJECT));
  if (!bytes) return;
  try {
    store.removeDb(name); // 同名で作り直したときに前の DB の設定を引き継がない
    await db.importDb(name, bytes);
    requestPersist();
    dropManual(); setDirty(false);
    await refreshDbs();
    state.dbName = null;
    await db.open(name); // シートの設定を当てるのに主キーを読む
    await project.applySheets(name, p.sheets, async (t) => {
      try { return (await readTable(t)).pk; } catch { return null; }
    });
    await openDb(name);
    toast(tr('サンプルの DB を作成しました'), 'success');
  } catch (e) { toast(friendlyError(e.message), 'error'); }
}

/** 読み込みに失敗したとき・開くのをやめたとき（kind は知らせの種類）：知らせてホームへ（ほかのものを開いていればそのまま） */
function loadFail(msg, kind = 'error') {
  if (state.manual?.kind === 'url' || !state.dbName) { history.replaceState(null, '', BASE); showWelcome(); }
  else setUrl();
  toast(msg, kind, 8000);
}

/** URL のファイルを取得する。失敗したら知らせて null */
async function fetchUrl(url) {
  const loading = toast(tr('読み込んでいます…'), 'info', 60000);
  try {
    const res = await fetch(url);
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    return new Uint8Array(await res.arrayBuffer());
  } catch (e) {
    loading?.remove?.();
    loadFail(tr('ファイルを取得できませんでした（{0}）。相手のサーバーが他のサイトからの読み込みを許していない（CORS）こともあります', [e.message]));
    return null;
  } finally { loading?.remove?.(); }
}

/** http(s) の URL にする（base は相対パスの基準）。できなければ null */
function httpUrl(src, base = location.href) {
  try { const u = new URL(src, base); return /^https?:$/.test(u.protocol) ? u : null; } catch { return null; }
}

/** URL のパスの最後のファイル名から拡張子を除いたもの（保存するときの名前の候補） */
function nameOfUrl(url, ext) {
  let file = url.pathname.split('/').pop() || '';
  try { file = decodeURIComponent(file); } catch { /* 壊れたエンコードはそのまま */ }
  return file.replace(ext, '') || url.hostname;
}

const isSqlite = (bytes) => new TextDecoder().decode(bytes.slice(0, 15)) === 'SQLite format 3';

/** db_embed（deflate-raw して base64url にしたもの）を戻す。読めなければ null */
async function decodeEmbed(str) {
  try { return await inflate(fromBase64Url(str)); } catch { return null; }
}

/**
 * URL の ?db= で指定された SQLite ファイルを、メモリに読み込んで開く（手動保存。保存すると OPFS のデータベースになる）。
 * link は parseUrl() の結果（dbName は保存するときの名前の候補、sheet は開くシート、sheets はシートの設定）
 */
async function loadFromUrl(src, link) {
  const url = httpUrl(src);
  if (!url) return loadFail(tr('読み込めない URL です：{0}', [src]));
  const bytes = await fetchUrl(url);
  if (!bytes) return;
  if (!isSqlite(bytes)) return loadFail(tr('SQLite のデータベースファイルではありません'));
  await openLoaded(bytes, { url: src, key: 'url:' + src, name: nameOfUrl(url, /\.(sqlite3?|db)$/i), link });
}

/** #db_embed= に埋め込まれた DB をメモリで開く */
async function loadEmbedded(link) {
  const bytes = await decodeEmbed(link.embed);
  if (!bytes) return loadFail(tr('リンクに埋め込まれたデータを読めませんでした。リンクが途中で切れているかもしれません'));
  if (!isSqlite(bytes)) return loadFail(tr('SQLite のデータベースファイルではありません'));
  await openLoaded(bytes, { embed: link.embed, key: 'url:#' + project.fingerprint(link.embed), name: link.dbName || tr('共有されたデータ'), link });
}

/** ?project=<.sqlitesheet の URL>：ファイルを取得して、中の db（相対パスならファイルの場所が基準）か db_embed を開く */
async function loadProjectUrl(link) {
  const url = httpUrl(link.project);
  if (!url) return loadFail(tr('読み込めない URL です：{0}', [link.project]));
  const bytes = await fetchUrl(url);
  if (!bytes) return;
  const r = project.parseProjectFile(new TextDecoder().decode(bytes));
  if (r.error) return loadFail(r.error);
  for (const w of r.warnings) toast(w, 'info', 6000);
  const name = link.dbName || nameOfUrl(url, /\.sqlitesheet$/i);
  await openProject(r.project, { base: url.href, key: 'url:project:' + url.href, name, link, projectUrl: link.project });
}

/** ?project= で読んだプロジェクトの DB を読み込んで開く */
async function openProject(p, { base, key, name, link, projectUrl = null }) {
  let bytes, dbUrl = null;
  if (p.db) {
    const url = httpUrl(p.db, base);
    if (!url) return loadFail(tr('読み込めない URL です：{0}', [p.db]));
    dbUrl = url.href;
    bytes = await fetchUrl(url);
    if (!bytes) return;
  } else {
    bytes = await decodeEmbed(p.db_embed);
    if (!bytes) return loadFail(tr('プロジェクトに埋め込まれた DB（db_embed）を読めませんでした'));
  }
  if (!isSqlite(bytes)) return loadFail(tr('SQLite のデータベースファイルではありません'));
  const fit = p.db ? await fitProjectToDb(p.sheets, bytes) : { sheets: p.sheets, fitted: false };
  if (!fit) return loadFail(tr('プロジェクトを開きませんでした'), 'info');
  await openLoaded(bytes, { url: dbUrl, key, name, link, sheets: fit.sheets, fitted: fit.fitted, projectUrl });
}

/**
 * 読み込んだ DB をメモリで開き、シートの設定（sheets）を端末側に入れて表示する（?db=・#db_embed=・?project=・手元のファイル共通）。
 * link は開いた URL（parseUrl() の結果。手元のファイルなら null）、sheets はシートの設定（省けば link のもの）。
 * file：手元のファイルから開いた（URL に載せない）。target：保存先。hash：手元のファイルの中身のハッシュ（contentHash。信用を見分ける）。
 * 端末側の設定は、前に開いたときの残りを使わず、毎回 sheets から入れ直す（閉じたら消す。dropManual()）
 */
async function openLoaded(bytes, { url = null, embed = null, key, name, link = null, sheets = link?.sheets || [], projectUrl = null, file = false, opened = null, target = null, hash = null, fitted = false }) {
  try { await db.openBytes(key, bytes); } catch (e) { return loadFail(friendlyError(e.message)); }
  // 端末側データ（列幅など）のキー。名前に「:」を含むので OPFS の DB とは重ならない。
  // シートの設定（クエリシート・並び・列幅など）を入れる（クエリシートは SELECT しか通らないので読み取り専用）。
  // ?db= などは URL にも残すので、リロード・共有で同じものが開く
  dropManual();
  const m = state.manual = {
    kind: file ? 'file' : 'url', url, embed, project: projectUrl, name, wanted: link?.dbName || null,
    keep: link?.keep || [], sig: file ? null : link?.sig ?? null, opened, target, hash,
  };
  state.dbName = key;
  store.removeDb(state.dbName);
  await project.applySheets(state.dbName, sheets, async (t) => {
    try { return (await readTable(t)).pk; } catch { return null; }
  });
  store.setUntrusted(state.dbName, !store.isTrustedHash(hash)); // 外から来た DB は信用しない（前に信用したのと同じ中身の手元のファイルは除く）
  setDirty(false);
  await showDb(null, link?.sheet ?? null);
  m.initial ??= projectSnap(); // 閉じると消える変更があるかを、開いたときの設定と比べる（カードへのリンクなら、カードに変える前に取ってある）
  // 未保存の印は、開いたとき・保存したときの設定と比べる。DB に合わせて消した設定は、保存するまでファイルに書かないので、元に戻しても未保存のまま
  m.base = fitted ? null : m.initial;
  m.ready = true; // ここまでは開いている途中（シートの一覧がまだ前の DB のこともある）なので比べない
  checkSettings();
}

/**
 * プロジェクトのシートの設定が、組の DB に無い表・ビュー・列を指していないか調べる（DB だけが外で変わったとき）。
 * ずれていれば一覧を見せて、DB に合わせて開くか、開かないかを選んでもらう。
 * 返り値 { sheets: 開くときに使う設定, fitted: ずれた設定を消したか }、開かないなら null
 */
async function fitProjectToDb(sheets, dbBytes) {
  let schema;
  try { schema = await db.schemaOfBytes(dbBytes); } catch { return { sheets, fitted: false }; } // 読めなければ開くときに知らせる
  const m = project.findMismatch(sheets, schema);
  if (!m.sheets.length && !m.columns.length && !m.relations.length) return { sheets, fitted: false };
  const kind = (s) => KIND_NAME[s.type === 'view' ? 'v' : 't'];
  const lines = [
    ...m.sheets.map((s) => tr('{0}「{1}」が DB にありません', [kind(s), s.name])),
    ...m.columns.map((s) => tr('{0}「{1}」の列 {2} が DB にありません', [kind(s), s.name, s.columns.map((c) => `「${c}」`).join('・')])),
    ...m.relations.map((s) => tr('{0}「{1}」の関連 {2} の指す先が DB にありません', [kind(s), s.name, s.relations.join('・')])),
  ];
  const far = m.total > 0 && m.sheets.length * 2 >= m.total;
  const c = await choiceDialog({
    title: tr('プロジェクトと DB がずれています'),
    body: tr('プロジェクトにある次のものが、DB にありません。DB に合わせて開くと、これらの設定を消して開きます（ファイルには保存するまで書きません）。'),
    code: lines.join('\n'),
    note: far ? tr('シートの半分以上が DB にありません。別の DB と組になっていませんか。') : null,
    choices: [{ label: tr('開かない'), value: null }, { label: tr('DB に合わせて開く'), value: 'fit', primary: !far }],
  });
  return c === 'fit' ? { sheets: project.fitSheets(sheets, schema), fitted: true } : null;
}

/** プロジェクトとして書き出す（.sqlitesheet）。単体（DB を埋め込む）か、.sqlite との組かを選んでもらう。書き出した先は保存先にしない */
async function exportProject() {
  if (!state.dbName) return;
  if (state.grid && !(await state.grid.flushDraft())) return;
  const kind = await choiceDialog({ title: tr('書き出し方を選んでください'), choices: [{ label: tr('キャンセル'), value: null }, ...projectChoices()] });
  if (!kind) return;
  const base = saveBase();
  try {
    if (typeof window.showSaveFilePicker !== 'function') {
      if (kind === 'pair') await exportPair(base);
      else await exportFile(new TextEncoder().encode(await projectFileText(singleDbMode())), base + project.EXT, 'application/json');
      return;
    }
    if (kind === 'pair') {
      const p = await pickPair(base);
      if (!p) return;
      await writeHandle(p.dbHandle, await db.exportDb(state.dbName));
      await writeHandle(p.handle, new TextEncoder().encode(await projectFileText({ path: p.dbHandle.name })));
      toast(tr('「{0}」と「{1}」に書き出しました', [p.handle.name, p.dbHandle.name]), 'success');
      return;
    }
    const handle = await savePicker({ suggestedName: base + project.EXT, types: project.PICKER_TYPES, id: 'sqlite-sheet-project' });
    if (!handle) return;
    const dbMode = singleDbMode();
    await writeHandle(handle, new TextEncoder().encode(await projectFileText(dbMode)));
    toast(dbMode.path ? tr('「{0}」に書き出しました（DB は元のファイルの URL を指します）', [handle.name]) : tr('「{0}」に書き出しました（DB を埋め込みました）', [handle.name]), 'success');
  } catch (e) { toast(friendlyError(e.message), 'error'); }
}

// ---------- 共有 ----------
// 共有リンクの長さの目安：これを超えるとチャットアプリなどで切れることがある／ブラウザが受け付けない
const LINK_WARN = 8000;
const LINK_MAX = 2_000_000;

async function pipeBytes(bytes, stream) {
  return new Uint8Array(await new Response(new Blob([bytes]).stream().pipeThrough(stream)).arrayBuffer());
}
const deflate = (bytes) => pipeBytes(bytes, new CompressionStream('deflate-raw'));
const inflate = (bytes) => pipeBytes(bytes, new DecompressionStream('deflate-raw'));

function toBase64Url(bytes) {
  let bin = '';
  for (let i = 0; i < bytes.length; i += 0x8000) bin += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  return btoa(bin).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}
function fromBase64Url(str) {
  const bin = atob(str.replace(/-/g, '+').replace(/_/g, '/'));
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}

/** クエリの SQL が、ほかの DB を「DB名.表名」で参照しているか（共有先には無いかもしれない） */
function refersOtherDb(sql) {
  return state.dbs.some((n) => n !== state.dbName
    && [n + '.', `"${n.replaceAll('"', '""')}".`, `[${n}].`, '`' + n + '`.'].some((t) => sql.includes(t)));
}


// 共有のリンクに入れるシートの設定（列の幅などは長くなるので入れない。書き出したプロジェクトのファイルには入る）
const SHARE_KEYS = ['type', 'name', 'sql', 'label', 'sort', 'filter', 'mode', 'hidden', 'hiddenRelations', 'shownRelations', 'relOrigins', 'cardHiddenRelations', 'summary', 'group', 'viewKey', 'viewColumns', 'inputs', 'sheetHidden'];

/**
 * 「🔗 共有…」と、右クリックの「🔗 リンクを作る…」（withSelection：今の選択も入れる）、カードの「🔗」（card：cardParams() の結果。そのカードを入れる）。
 * DB の渡し方・選択の指し方を選ぶと、下のリンクがすぐ変わる。シートの設定は SHARE_KEYS だけ sheets[] に入る。
 * DB は「含めない」（端末の DB を名前で開く）・元のファイルの URL（?db= で開いたとき）・置いたファイルの URL・#db_embed= に埋め込む・
 * 置いたプロジェクトのファイルの URL（?project=）
 */
async function shareDialog({ withSelection = false, card = null } = {}) {
  if (!state.dbName) return;
  if (state.grid && !(await state.grid.flushDraft())) return;
  const fromUrl = state.manual?.kind === 'url' && !!state.manual.url;
  const local = !state.manual;
  const name = state.manual ? (state.manual.wanted || state.manual.name) : state.dbName;
  const picked = new Set(state.queries.map((x) => x.name)); // 含めるクエリシート（はじめは全部）
  // 選択を入れるなら今のシートのクエリは外せない
  const target = card ? { param: 'card', ...card } : withSelection ? { param: 'range', pos: rangeParam(), key: namedRange() } : null;
  const fixedQuery = target && state.key?.[0] === 'q' ? state.key.slice(2) : null;
  // カードはデータが変わってもずれないキーを先に選ぶ
  let selMode = (card ? ['key', 'pos'] : ['pos', 'key']).find((k) => target?.[k]) ?? null;
  let mode = state.manual?.project ? 'project' : fromUrl ? 'link' : 'embed';
  let embedded = null; // 圧縮した DB（作るのに時間がかかるので一度だけ）
  let url = '';

  const lead = el('p');
  const modeBox = el('div.share-mode');
  const selBox = el('div.share-mode');
  const queryBox = el('div.share-queries');
  const sheetSel = el('select.share-sheet', { on: { change: () => update() } });
  const out = el('textarea.share-url.mono', { readOnly: true, rows: 4, 'aria-label': tr('共有リンク'), on: { focus: (e) => e.target.select() } });
  const info = el('div.share-info');
  const warn = el('div.share-warn');
  const copyBtn = el('button.btn.primary', { on: { click: () => copyLink() } }, tr('🔗 リンクをコピー'));
  const shareBtn = navigator.share ? el('button.btn', { on: { click: () => shareLink() } }, tr('📤 共有…')) : null;

  // 「置いたファイルの URL を指定する」：自分でどこかに置いたファイルの URL を ?db= に入れる
  const srcInput = el('input.share-src.mono', {
    type: 'url', placeholder: 'https://…/data.sqlite', 'aria-label': tr('ファイルの URL'),
    on: { input: () => update() },
  });
  const srcBox = el('div.share-src-box', srcInput,
    el('small', tr('アプリはファイルを置きません。今のデータを書き出してどこかに置き、その URL を入れてください。相手のブラウザから読めること（CORS）が必要です')));
  const customSrc = (input = srcInput) => {
    const v = input.value.trim();
    try { const u = new URL(v); return /^https?:$/.test(u.protocol) ? u.href : null; } catch { return null; }
  };
  // 「置いたプロジェクトのファイルの URL を指定する」：?project= に入れる。シートの設定はそのファイルのものになる
  const projInput = el('input.share-src.mono', {
    type: 'url', placeholder: 'https://…/data.sqlitesheet', 'aria-label': tr('プロジェクトのファイルの URL'),
    value: state.manual?.project ? new URL(state.manual.project, location.href).href : '',
    on: { input: () => update() },
  });
  const projBox = el('div.share-src-box', projInput,
    el('small', tr('「プロジェクトとして書き出す」で作ったファイルをどこかに置き、その URL を入れてください。クエリシートや列の幅は、そのファイルのものになります。相手のブラウザから読めること（CORS）が必要です')));

  const radio = (group, v, cur, onPick, label, note, { extra = '', disabled = false } = {}) => {
    const input = el('input', { type: 'radio', name: group, checked: cur === v, on: { change: () => onPick(v) } });
    input.disabled = disabled;
    return el('label.share-radio' + (disabled ? '.disabled' : ''), input, el('span', el('b', label), el('small', note), extra));
  };
  {
    const pick = (v) => { mode = v; update(); if (v === 'custom') srcInput.focus(); if (v === 'project') projInput.focus(); };
    const items = [];
    if (local) items.push(radio('share-mode', 'none', mode, pick, tr('DB を含めない'), tr('DB の名前だけを入れます。この端末か、同じ名前の DB がある端末で開くとき向けです')));
    if (fromUrl) {
      items.push(radio('share-mode', 'link', mode, pick, tr('元のファイルの URL を使う'), state.dirty
        ? tr('データの未保存の変更は含まれません。相手は元のファイルを開きます')
        : tr('相手も同じファイルを開きます。リンクは短くなります')));
    }
    items.push(
      radio('share-mode', 'embed', mode, pick, tr('データごと埋め込む'), tr('今のデータをリンクに入れます。元のファイルが無くても開けます')),
      radio('share-mode', 'custom', mode, pick, tr('置いたファイルの URL を指定する'), tr('相手はその URL のファイルを開きます。リンクは短くなります'), { extra: srcBox }),
      radio('share-mode', 'project', mode, pick, tr('置いたプロジェクトのファイルの URL を指定する'), tr('相手はその .sqlitesheet ファイルの DB とシートの設定で開きます'), { extra: projBox }));
    modeBox.append(el('div.share-label', tr('DB')), ...items);
  }
  if (target) {
    const pick = (v) => { selMode = v; update(); };
    selBox.append(el('div.share-label', card ? tr('カードの行の指し方') : tr('選択範囲の指し方')),
      radio('share-sel', 'pos', selMode, pick, tr('位置で'), card
        ? tr('表示上の何行目か。どのシートでも使えます。データが変わるとずれます')
        : tr('列は A, B…、行は表示上の何行目か。どのシートでも使えます。データが変わるとずれます'), { disabled: !target.pos }),
      radio('share-sel', 'key', selMode, pick, card ? tr('キーで') : tr('列名・キーで'), !target.key
        ? tr('テーブルか、キーのあるビューで、キーの値をリンクに書ける行だけ使えます')
        : card ? tr('データが変わっても同じ行を指します。リンクにキーの値が入ります')
        : tr('列の並びやデータが変わっても同じ所を指します。リンクにキーの値が入ります'), { disabled: !target.key }));
  }

  function renderSheets() {
    const cur = sheetSel.value || state.key;
    const keys = allKeys().filter((k) => k[0] !== 'q' || picked.has(k.slice(2)) || mode === 'none' || mode === 'project');
    sheetSel.replaceChildren(...keys.map((k) => el('option', { value: k, selected: k === cur }, `${KIND_ICON[k[0]]} ${k.slice(2)}`)));
    if (!keys.includes(cur) && keys.length) sheetSel.value = keys[0];
  }
  if (state.queries.length) {
    queryBox.append(el('div.share-label', tr('含めるクエリシート')),
      el('div.share-checks', ...state.queries.map((x) => {
        const cb = el('input', { type: 'checkbox', checked: true, on: { change: (e) => { if (e.target.checked) picked.add(x.name); else picked.delete(x.name); renderSheets(); update(); } } });
        cb.disabled = x.name === fixedQuery;
        return el('label.share-check', cb, el('span', x.name));
      })));
  }
  renderSheets();
  sheetSel.disabled = !!target; // 選択を入れるなら今のシート

  async function update() {
    srcBox.hidden = mode !== 'custom';
    projBox.hidden = mode !== 'project';
    queryBox.hidden = mode === 'none' || mode === 'project';
    renderSheets();
    const key = target ? state.key : sheetSel.value || null;
    lead.textContent = mode === 'none'
      ? tr('このリンクに DB は入りません。開いた端末にある同じ名前の DB で、同じシートを開きます')
      : mode === 'project'
        ? tr('このリンクを開くと、相手のブラウザでそのプロジェクトのファイルが開きます。相手の変更はこちらには届きません')
      : mode !== 'embed'
        ? tr('このリンクを開くと、相手のブラウザで同じファイルとシートが開きます。相手の変更はこちらには届きません')
        : tr('このリンクを開くと、相手のブラウザで今のデータとシートが開きます（保存するまで相手の端末には残りません）。相手の変更はこちらには届きません');
    const qs = mode === 'none' || mode === 'project' ? [] : state.queries.filter((x) => picked.has(x.name));
    // シートの並び（含めるクエリシートだけ）と、それぞれの SHARE_KEYS の設定（ビューのキーは自動なら無い）
    const sheets = mode === 'none' || mode === 'project' ? []
      : project.collectSheets(state.dbName, allKeys().filter((k) => k[0] !== 'q' || picked.has(k.slice(2))), state.queries)
        .map((s) => Object.fromEntries(SHARE_KEYS.filter((k) => s[k] != null).map((k) => [k, s[k]])));
    if (mode === 'embed' && !embedded) {
      info.textContent = tr('データを圧縮しています…');
      copyBtn.disabled = true;
      try {
        const bytes = await db.exportDb(state.dbName);
        embedded = { raw: bytes.length, data: toBase64Url(await deflate(bytes)) };
      } catch (e) { info.textContent = friendlyError(e.message); return; }
    }
    const src = mode === 'link' ? state.manual.url : mode === 'custom' ? customSrc() : null;
    const proj = mode === 'project' ? customSrc(projInput) : null;
    const noSrc = (mode === 'custom' && !src) || (mode === 'project' && !proj);
    const hash = selMode ? [[target.param, target[selMode]]] : [];
    const params = proj ? [['project', proj]] : [...(src ? [['db', src]] : []), ...project.sheetsToParams(sheets)];
    url = noSrc ? '' : location.origin + linkUrl({
      wanted: name, params, key, hash, embed: mode === 'embed' ? embedded.data : null,
    });
    const len = url.length, tooLong = len > LINK_MAX;
    out.value = tooLong ? '' : url;
    copyBtn.disabled = tooLong || noSrc;
    if (shareBtn) shareBtn.disabled = tooLong || noSrc;
    info.replaceChildren(noSrc ? '' : el('span', tr('リンクの長さ：{0} 文字', [len.toLocaleString()])),
      mode === 'embed' ? el('span.muted', ' ' + tr('（DB {0} を圧縮）', [fmtBytes(embedded.raw)])) : '');
    const notes = [];
    if (noSrc) notes.push((mode === 'project' ? projInput : srcInput).value.trim() ? tr('http(s) の URL を入力してください') : tr('ファイルの URL を入力してください'));
    else if (tooLong) notes.push(tr('DB が大きすぎてリンクに入りません。「ファイルに書き出す」でファイルを渡してください'));
    else if (len > LINK_WARN) notes.push(tr('リンクが長いので、チャットアプリなどで途中で切れることがあります。切れると開けません'));
    if (mode === 'embed') notes.push(tr('リンクにはデータそのものが入っています。リンクを知っている人は中身を見られます'));
    const ext = qs.filter((x) => refersOtherDb(x.sql)).map((x) => x.name);
    if (ext.length) notes.push(tr('ほかの DB を参照しているクエリがあります（{0}）。相手の端末に同じ名前の DB がないと動きません', [ext.join(', ')]));
    warn.replaceChildren(...notes.map((t) => el('p', t)));
  }

  async function copyLink() {
    try { await navigator.clipboard.writeText(url); toast(tr('リンクをコピーしました'), 'success'); }
    catch { out.focus(); out.select(); toast(tr('コピーできませんでした。リンクを選んであるので、手でコピーしてください'), 'error'); }
  }
  async function shareLink() {
    try { await navigator.share({ title: name, url }); }
    catch (e) { if (e.name !== 'AbortError') toast(tr('共有できませんでした（{0}）', [e.message]), 'error'); }
  }

  const m = modal([
    el('h2', card ? tr('🔗 このカードへのリンク') : withSelection ? tr('🔗 選択範囲へのリンク') : tr('🔗 「{0}」を共有', [name])),
    lead, modeBox, selBox, queryBox,
    el('label.share-label', tr('はじめに開くシート'), sheetSel),
    out, info, warn,
    el('div.modal-actions', shareBtn || '', copyBtn, el('button.btn', { on: { click: () => m.close() } }, tr('閉じる'))),
  ], { className: 'share' });
  update();
}

// PWA として開いているか（アドレスバーがないので、?db= を打ち込めない）
function isPwa() { return matchMedia('(display-mode: standalone)').matches || matchMedia('(display-mode: window-controls-overlay)').matches || navigator.standalone === true; }

// 「URL から開く…」：貼り付けた URL を開く。このアプリの URL（/<DB 名>?db=…&sheets[0][…]=…）ならそのとおりに、
// .sqlitesheet で終わるなら ?project= と、それ以外は SQLite ファイルの URL とみなして ?db= と同じ流れで開く（メモリに読み込み、手動保存）
async function openUrlDialog(anchor) {
  const v = await ask(anchor instanceof Element ? anchor : $('file-btn'), {
    title: tr('URL から開く'), placeholder: 'https://…?db=…', okLabel: tr('開く'),
    validate: (v) => {
      if (!v) return tr('URL を入力してください');
      try { if (/^https?:$/.test(new URL(v, location.href).protocol)) return null; } catch { /* 下で知らせる */ }
      return tr('http(s) の URL を入力してください');
    },
  });
  if (v) return openUrl(v);
}

/**
 * 開く URL の種類。'app'：このアプリの URL（共有リンクなど）／'project'：.sqlitesheet／'db'：DB ファイル。http(s) でなければ null
 */
function urlKind(v) {
  let u;
  try { u = new URL(v, location.href); } catch { return null; }
  if (!/^https?:$/.test(u.protocol)) return null;
  // このアプリの URL：公開版・検証用など別のオリジンのものでも、パスと引数をこちらで開く。
  // ?db=・?project=・?sheet=・sheets[…]・queryN=、# の db_embed・data・range・card のどれかがあるか、同じオリジンで拡張子のないパスならアプリの URL。
  // DB の入っていないリンク（/<DB 名>?sheet=…#range=…）は、この端末の同じ名前の DB を開く
  const hp = new URLSearchParams(u.hash.startsWith('#/') ? '' : u.hash.slice(1));
  const last = u.pathname.split('/').pop();
  const isApp = ['db', 'project', 'sheet'].some((k) => u.searchParams.has(k))
    || [...u.searchParams.keys()].some((k) => /^query\d+$|^sheets\[/.test(k))
    || ['db_embed', 'data', 'range', 'card'].some((k) => hp.has(k))
    || (u.origin === location.origin && u.pathname.startsWith(BASE) && !last.includes('.'));
  return { u, kind: isApp ? 'app' : /\.sqlitesheet$/i.test(u.pathname) ? 'project' : 'db' };
}
const URL_KINDS = { app: tr('共有リンク'), project: tr('プロジェクト'), db: tr('データベースファイル・保存するまで何も残らない') };

/** URL を開く（URL から開くダイアログ・ホームの検索欄） */
function openUrl(v) {
  const { u, kind } = urlKind(v);
  if (kind === 'app') {
    // パスの最後が DB 名（保存するときの名前の候補）。公開先によって手前のパスが違うので最後だけ使う
    history.pushState(null, '', BASE + u.pathname.split('/').pop() + u.search + u.hash);
    return route();
  }
  history.pushState(null, '', BASE + (kind === 'project' ? '?project=' : '?db=') + encodeURIComponent(u.href));
  return route();
}

// データベースをファイルに書き出す。保存先を選べるブラウザでは選んでもらう
async function exportCurrent(name = state.dbName) {
  const filename = `${name === state.dbName && state.manual ? state.manual.name : name}.sqlite`;
  try {
    if (name === state.dbName && state.grid && !(await state.grid.flushDraft())) return;
    if (typeof window.showSaveFilePicker !== 'function') {
      await exportFile(await db.exportDb(name), filename, 'application/x-sqlite3');
      return;
    }
    let handle;
    try { handle = await window.showSaveFilePicker({ suggestedName: filename, types: files.PICKER_TYPES, id: 'sqlite-sheet' }); } catch (e) {
      if (e.name === 'AbortError') return;
      throw e;
    }
    const bytes = await db.exportDb(name);
    const w = await handle.createWritable();
    await w.write(bytes); await w.close();
    toast(tr('「{0}」に書き出しました', [handle.name]), 'success');
  } catch (e) { toast(friendlyError(e.message), 'error'); }
}

/**
 * あるデータベースに対する操作。ホームの「⋯」と、シート画面の「ファイル ▾」で同じものを使う。
 * home なら「開く」を加え、名前の変更はポップオーバーで尋ねる（シート画面では DB 名の欄で直接変える）
 */
function dbActions(name, { anchor, home = false } = {}) {
  return [
    home ? { label: tr('開く'), icon: '↗', action: () => openDb(name) } : null,
    { label: tr('.sqlite に書き出す…'), icon: '⤓', action: () => exportCurrent(name) },
    { label: tr('.sqlitesheet に書き出す…'), icon: '📦', action: async () => { if (home) await openDb(name); if (state.dbName === name) exportProject(); } },
    // シート画面の PC では DB 名の欄で直接変える。スマホは欄を出していないので尋ねる
    { label: tr('名前を変更…'), icon: '✎', action: () => (home ? renameDbAsk(name, anchor) : phone.matches ? renameOpenDbAsk(anchor) : (() => { $('db-name').focus(); $('db-name').select(); })()) },
    { label: tr('複製…'), icon: '⧉', action: () => copyDb(name, anchor) },
    // 共有はシートやクエリシートを選ぶので、ホームからは開いてから
    { label: tr('共有…'), icon: '🔗', action: async () => { if (home) await openDb(name); if (state.dbName === name) shareDialog(); } },
    { label: tr('削除…'), icon: '🗑', danger: true, action: () => deleteDb(name) },
  ].filter(Boolean);
}

function dbMenu(anchor, { list = false } = {}) {
  const items = [];
  // 今開いているもの
  if (state.manual) {
    const t = state.manual.target;
    items.push({ header: t ? tr('📄 {0}', [t.handle.name]) : state.manual.kind === 'url' ? tr('🌐 {0}（URL から読み込み中）', [state.manual.name]) : tr('📄 {0}', [state.manual.name]) },
      { label: needsSaveTarget() ? tr('保存…') : tr('保存'), icon: '💾', kbd: `${MOD}S`, disabled: !!t && !state.dirty, action: () => saveFile() },
      { label: tr('別の場所に保存…'), icon: '💾', action: () => saveAs() },
      { label: tr('共有…'), icon: '🔗', action: shareDialog },
      { label: tr('閉じる'), icon: '✕', action: closeFile }, '-');
  } else if (state.dbName) {
    items.push({ header: el('span.menu-header-db', appIcon(), state.dbName) }, ...dbActions(state.dbName, { anchor }), '-',
      { label: tr('ホームへ（データベースの一覧）'), icon: '⌂', action: goHome });
  }
  // 何か開いているときは、その DB の操作だけ。ほかの DB・新規作成などのアプリ全体の操作はホームに置く
  if (state.manual || state.dbName) {
    if (list) return items;
    return menu(anchor, items);
  }
  items.push({ header: tr('データベース') });
  for (const n of state.dbs) items.push({ label: n, icon: n === state.dbName ? '✓' : appIcon(), action: () => { if (n !== state.dbName) openDb(n); } });
  items.push({ label: tr('新規作成…'), icon: tr('＋'), action: () => newDb(anchor) },
    { label: tr('ファイルから開く…'), icon: '📂', action: openFileDialog },
    { label: tr('サンプルを作成…'), icon: '✨', action: () => sampleMenu(anchor) });
  if (isPwa()) items.push('-');
  if (isPwa()) items.push({ label: tr('URL から開く…'), icon: '🌐', action: () => openUrlDialog(anchor) });
  if (list) return items;
  menu(anchor, items);
}

// ---------- メニューバーの各メニュー ----------
function editItems() {
  return [
    { label: undo.canUndo() ? tr('元に戻す：{0}', [undo.peekUndo()]) : tr('元に戻す'), icon: '↶', kbd: `${MOD}Z`, disabled: !undo.canUndo(), action: doUndo },
    { label: undo.canRedo() ? tr('やり直す：{0}', [undo.peekRedo()]) : tr('やり直す'), icon: '↷', kbd: `${MOD}Y`, disabled: !undo.canRedo(), action: doRedo },
  ];
}

/** 開いていないシートの、端末に保存した行の高さ・セルの書式で、行の見分け方を付け替える（元に戻す・やり直すから） */
function moveStoredRowSettings(key, moves) {
  try {
    const heights = JSON.parse(localStorage.getItem('h:' + key) || '{}');
    const fs = Object.values(CELL_FORMATS).map((f) => [f.store, new Set(JSON.parse(localStorage.getItem(f.store + key) || '[]'))]);
    if (!moveRowKeys(heights, fs.map(([, set]) => set), moves).length) return;
    if (Object.keys(heights).length) localStorage.setItem('h:' + key, JSON.stringify(heights)); else localStorage.removeItem('h:' + key);
    for (const [store, set] of fs) { if (set.size) localStorage.setItem(store + key, JSON.stringify([...set])); else localStorage.removeItem(store + key); }
  } catch { /* 無視 */ }
}

// ---------- セルごとの書式の UI（定義は grid.js の CELL_FORMATS） ----------
// 書式を足すときはここに1つ足すと、メニュー・ツールバーのボタン・元に戻すが揃う。
// 文言は表示するときに tr() で訳す
const FORMAT_UI = [
  { name: 'wrap', icon: 'wrap', title: 'テキストの折り返し', on: '折り返す', off: '切り詰める', undo: '「{0}」のテキストの折り返し' },
  { name: 'image', icon: 'image', title: 'URL を画像で表示', on: '画像で表示', off: '文字で表示', undo: '「{0}」の URL の画像表示' },
  { name: 'info', icon: 'info', title: 'プレビューの付加情報', on: '情報を表示', off: 'プレビューだけ', undo: '「{0}」のプレビューの付加情報' },
];

/** 「表示形式」メニュー：書式ごとに見出しと2択を並べる */
function formatItems() {
  return [
    // シートそのものの見え方（表とカードの切り替え）
    { header: tr('シートの見え方') },
    { label: tr('表'), icon: state.gallery ? '' : '✓', disabled: !state.grid, action: () => setMode('table') },
    { label: tr('カード'), icon: state.gallery ? '✓' : '', disabled: !state.grid, action: () => setMode('gallery') },
    ...cellFormatItems(),
  ];
}

/** 選んでいるセルの書式（折り返し・画像・付加情報） */
function cellFormatItems() {
  return FORMAT_UI.flatMap((f) => [{ header: tr(f.title) }, ...formatToggleItems(f)]);
}

// ---------- ラベル ----------
/** 今のシートの、データの列（行の集計の列を除く） */
const dataCols = () => (state.source?.columns || []).filter((c) => !c.agg);

/** 今のシートの列の情報（自動のラベルを決めるため）。pk は主キーの中の順（1から。主キーでなければ 0） */
function sheetCols() {
  const pk = state.model?.pk || [];
  return dataCols().map((c) => ({ name: c.name, type: c.type, pk: pk.indexOf(c.name) + 1 }));
}

/**
 * 今のシートのラベル { sql: 書いた式, error: 式のエラー, set: 選んだ列の並び（自動なら null）, cols: 実際に使う列の並び, col: 1列ならその列 }。
 * 式が使えれば cols は空で col は null（題名は行の title）。式がエラーなら自動の列を使う。
 * 2列以上なら col は null で、題名はつないだ式（applyLabelSql が行の title にする）
 */
function sheetLabel() {
  const cols = sheetCols();
  const lb = project.readLabel(state.dbName, state.key);
  const sql = lb?.sql ?? null;
  if (sql && state.labelSql?.sql === sql && !state.labelSql.error) return { sql, error: null, set: null, cols: [], col: null };
  const want = setColumns(lb);
  // 表は表の列の順（labelOf と同じ。グループで見出しの順が変わっていても）
  const set = (state.model?.columns ?? cols).map((c) => c.name).filter((n) => want.includes(n));
  // グループにしていれば、選んだ列からもキーの列を除く（自動と同じ）。残らなければ自動
  const keys = groupKeyNames();
  const rest = set.filter((n) => !keys.has(n));
  const use = rest.length ? rest : sheetAutoLabel(cols);
  return { sql, error: sql ? state.labelSql?.error ?? null : null, set: set.length ? set : null, cols: use, col: use.length === 1 ? use[0] : null };
}

/** グループのキーの列の名前 */
const groupKeyNames = () => new Set((state.source?.view?.groups || []).map((g) => g.col));

/**
 * 自動のラベルの列の並び（無ければ空）。表・ビューは labels.js の判定（showSheet が state.autoLabel に入れる）、クエリは最初の文字の列。
 * グループのキーの列は飛ばす（グループのカードの中の行の題名に、どれも同じ値を出さない）。ほかに無ければキーでも
 */
function sheetAutoLabel(cols = sheetCols()) {
  const keys = groupKeyNames();
  if (state.autoLabel?.key === state.key) {
    const auto = state.autoLabel.cols ?? [];
    const rest = auto.filter((n) => !keys.has(n));
    return rest.length ? rest : auto;
  }
  const col = autoLabel(cols.filter((c) => !keys.has(c.name))) ?? autoLabel(cols);
  return col ? [col] : [];
}

/** 自動のラベルの名前（メニューに出す）。無ければ null */
function sheetAutoLabelName() {
  return sheetAutoLabel().join(KEY_SEP) || null;
}

/** source の行を、絞り込みなしで読む FROM（ラベルの式を確かめるため） */
const plainFrom = (source) => (source instanceof TableSource ? ` FROM ${source.t} AS __lv` : ` FROM (${source.sql}\n)`);

/** 今のシートのラベルの式を確かめ、使えれば source に入れる（state.labelSql に結果）。自動で列が決まらない表は、主キーをつなぐ式にする */
async function applyLabelSql(source) {
  const sql = project.readLabel(state.dbName, state.key)?.sql;
  state.labelSql = sql ? { sql, error: await labelSqlError(db, sql, plainFrom(source)) } : null;
  if (sql && !state.labelSql.error) { source.titleSql = sql; return; }
  // 2列以上（主キーをつなぐ自動も）なら、つないだ式。表なら外部キーを参照先のラベルにする
  const { cols, col } = sheetLabel();
  if (col || !cols.length) return;
  source.titleSql = source instanceof TableSource ? await colsExpr(db, state.dbName, source.model.name, source.t, cols) : plainColsExpr(cols);
}

/** ラベルを変える（{ column }・{ columns }・{ sql }、null で自動） */
async function chooseLabel(v) {
  // 自動を選び直したら、今のデータで決め直す
  if (!v && state.key) forgetAutoLabel(state.dbName, state.key.slice(2));
  project.writeLabel(state.dbName, state.key, v);
  await showSheet(state.key);
}

/** 列の並び cols にする（空なら自動）。式のラベルがあれば、置き換えてよいか聞く */
async function chooseLabelColumns(cols) {
  const { sql } = sheetLabel();
  if (sql && !(await confirmDialog({ title: tr('式のラベルを置き換えます'), body: cols.length ? tr('ラベルを、式から列「{0}」に変えます。書いてある式は消えます。', [cols.join(', ')]) : tr('ラベルを、式から自動に変えます。書いてある式は消えます。'), code: sql, okLabel: tr('置き換える') }))) return;
  await chooseLabel(cols.length ? { columns: cols } : null);
}

/** ラベルの列のダイアログ：列にチェックを付けて選ぶ（2つ以上なら値を「_」でつなぐ）。選んでいる間に最初の3行で試す。何も選ばずに決定すると自動 */
function labelColsDialog() {
  const source = state.source;
  if (!source) return;
  const from = plainFrom(source);
  const { set } = sheetLabel();
  const colLabel = (c) => (c.fk ? tr('{0} → {1} のラベル', [c.name, c.fk.table]) : c.name);
  const boxes = dataCols().filter((c) => !/BLOB/i.test(c.type || '') || set?.includes(c.name)).map((c) => {
    const input = el('input', { type: 'checkbox', checked: !!set?.includes(c.name), on: { change: () => check() } });
    return { name: c.name, input, row: el('label.label-col', input, el('span', colLabel(c))) };
  });
  // 表なら表の列の順（labelOf と同じ。グループで見出しの順が変わっていても、見え方と結果を揃える）
  const order = source instanceof TableSource ? source.model.columns.map((c) => c.name) : boxes.map((b) => b.name);
  const picked = () => { const on = new Set(boxes.filter((b) => b.input.checked).map((b) => b.name)); return order.filter((n) => on.has(n)); };
  const preview = el('div.label-preview');
  let seq = 0;
  const check = async () => {
    const n = ++seq, cols = picked();
    if (!cols.length) { preview.replaceChildren(el('div.muted', tr('何も選ばずに決定すると、自動のラベルに戻ります'))); return; }
    let rows = [], err = null;
    try {
      const x = source instanceof TableSource ? await colsExpr(db, state.dbName, source.model.name, '__lv', cols) : plainColsExpr(cols);
      rows = (await db.readQuery(`SELECT (${x})${from} LIMIT 3`)).rows;
    } catch (e) { err = e; }
    if (n !== seq) return; // 押すのが速いと前の結果が後から返ってくる
    if (err) { preview.replaceChildren(el('div.field-error', friendlyError(String(err?.message ?? err)))); return; }
    preview.replaceChildren(el('div.muted', tr('最初の行での見え方')),
      ...(rows.length ? rows.map(([v]) => el('div.label-sample', titleText({ title: v }))) : [el('div.muted', tr('行がありません'))]));
  };
  const ok = async () => { m.close(); await chooseLabelColumns(picked()); };
  const m = modal([
    el('h2', tr('ラベルの列')),
    el('p.muted', tr('行の名前にする列を選びます。2つ以上なら、値を列の順に「{0}」でつなぎます', [KEY_SEP])),
    el('div.label-cols', boxes.map((b) => b.row)), preview,
    el('div.modal-actions',
      el('button.btn', { on: { click: () => m.close() } }, tr('キャンセル')),
      el('button.btn.primary', { on: { click: ok } }, tr('決定'))),
  ], { className: 'label-cols-modal' });
  check();
}

/** ラベルの式のダイアログ：書いている間に最初の3行で試す。エラーのあいだは決定できない。空で決定すると自動 */
function labelSqlDialog() {
  const source = state.source;
  if (!source) return;
  const from = plainFrom(source);
  const cur = project.readLabel(state.dbName, state.key)?.sql ?? '';
  const ph = tr('例：{0}', ["姓 || ' ' || 名"]);
  // まずは素の入力欄で使えるようにして、SQL のエディタ（補完つき）が読めたら差し替える（SQL コンソールと同じ）
  const area = el('textarea.mono.label-sql-ta', { spellcheck: false, rows: 3, value: cur, placeholder: ph, 'aria-label': tr('ラベルの式') });
  const box = el('div.label-sql.mono', area);
  let editor = { getValue: () => area.value, focus: () => area.focus() };
  const preview = el('div.label-preview');
  const okBtn = el('button.btn.primary', { title: `${MOD}Enter`, on: { click: () => ok() } }, tr('決定'));
  let seq = 0, good = false;
  const check = async () => {
    const n = ++seq, sql = editor.getValue().trim();
    good = false; okBtn.disabled = true;
    if (!sql) { preview.replaceChildren(el('div.muted', tr('空にして決定すると、自動のラベルに戻ります'))); good = true; okBtn.disabled = false; return; }
    const err = await labelSqlError(db, sql, from);
    let rows = [];
    if (!err) try { rows = (await db.readQuery(`SELECT (${sql})${from} LIMIT 3`)).rows; } catch { /* エラーは上で */ }
    if (n !== seq) return; // 打つのが速いと前の結果が後から返ってくる
    if (err) { preview.replaceChildren(el('div.field-error', friendlyError(err))); return; }
    preview.replaceChildren(el('div.muted', tr('最初の行での見え方')),
      ...(rows.length ? rows.map(([v]) => el('div.label-sample', titleText({ title: v }))) : [el('div.muted', tr('行がありません'))]));
    good = true; okBtn.disabled = false;
  };
  const ok = async () => {
    await check();
    if (!good) { editor.focus(); return; }
    m.close();
    const sql = editor.getValue().trim();
    // 式が無い（空）なら、前の列の選び方には戻さず自動に
    await chooseLabel(sql ? { sql } : null);
  };
  let timer = 0;
  const changed = () => { clearTimeout(timer); timer = setTimeout(check, 250); };
  area.addEventListener('input', changed);
  area.addEventListener('keydown', (e) => { if (e.key === 'Enter' && modKey(e)) { e.preventDefault(); ok(); } });
  const m = modal([
    el('h2', tr('ラベルの式')),
    el('p.muted', tr('行の名前にする SQL の式を書きます。列の名前はそのまま書けます（{0}）', [source instanceof TableSource ? state.key.slice(2) : tr('このシートの列')])),
    box, preview,
    el('div.modal-actions',
      el('button.btn', { on: { click: () => m.close() } }, tr('キャンセル')),
      okBtn),
  ], { className: 'label-sql-modal' });
  check();
  area.focus();
  // 補完の候補はこのシートの列（表の名前は書けないので、表は出さない）
  const cols = dataCols().map((c) => c.name);
  import('./sql-editor.js').then(({ createSqlEditor }) => {
    if (!box.isConnected) return; // 読めるまでに閉じた
    const text = area.value, focused = document.activeElement === area;
    area.remove();
    editor = createSqlEditor(box, { placeholder: ph, onRun: () => ok(), onChange: changed, columns: cols, label: tr('ラベルの式') });
    if (text) editor.setValue(text);
    if (focused) editor.focus();
  }, (e) => console.warn('[label] エディタを読めないので、素の入力欄で使います', e));
}

/** 表示形式メニューの「ラベル」：自動・式・列の3つの選び方。列はサブメニューで選ぶ */
function labelItems() {
  if (!state.source?.columns?.length) return [];
  const { sql, error, set } = sheetLabel();
  const auto = sheetAutoLabelName();
  const picked = !sql && set ? set : null;
  return [
    { header: tr('ラベル') },
    { label: auto ? tr('自動（{0}）', [auto]) : tr('自動'), icon: sql || set ? '' : '✓', action: () => chooseLabel(null) },
    { label: error ? tr('式（エラー）…') : sql ? tr('式（{0}）…', [sql.length > 30 ? sql.slice(0, 30) + '…' : sql]) : tr('式…'), icon: sql ? '✓' : '', action: labelSqlDialog },
    { label: picked ? tr('列を選ぶ（{0}）…', [picked.join(', ')]) : tr('列を選ぶ…'), icon: picked ? '✓' : '', action: labelColsDialog },
  ];
}

/** ツールバーの書式ボタン（押すとその書式の2択） */
function formatButtons() {
  return FORMAT_UI.map((f) => el(`button#fmt-${f.name}-btn.tb-btn`, { title: tr(f.title), on: { click: (e) => { if (state.grid) menu(e.currentTarget, formatToggleItems(f)); } } }, icon(f.icon)));
}

/** 選んでいるセル（読み込み済みの行のもの）のうち、その書式を付けられるもの */
function formatTargets(name) {
  const g = state.grid;
  return g && !g.none ? g.selectedCells().filter((x) => g.canFormat(name, x.r, x.row, x.c)) : [];
}

/** 書式が変わったとき、表のほかにカードの一覧のカードとカード（シートの行）も描き直す */
function refreshFormatViews() {
  state.gallery?.refresh();
  sheetRowForm()?.refresh();
}

/**
 * ツールバーの書式ボタン：選んでいる範囲に対象のセルがなければ灰色。
 * 対象のセルが全部その書式ならオンの見た目（メニューの ✓ と同じ判定）
 */
function updateFormatButtons() {
  const g = state.grid;
  for (const f of FORMAT_UI) {
    const btn = $(`fmt-${f.name}-btn`);
    if (!btn) continue;
    const targets = formatTargets(f.name), on = targets.length > 0 && targets.every((x) => g.isFormat(f.name, x.r, x.row, x.c));
    btn.disabled = !targets.length;
    btn.classList.toggle('on', on);
    btn.setAttribute('aria-pressed', String(on));
  }
}

/**
 * 書式を切り替える2つの選択肢。対象が1つもなければ灰色。今の設定に ✓（セルごとに違うときは付けない）
 */
function formatToggleItems(f) {
  const g = state.grid, targets = formatTargets(f.name);
  if (!targets.length) return [{ label: tr(f.on), icon: '', disabled: true }, { label: tr(f.off), icon: '', disabled: true }];
  const on = targets.filter((x) => g.isFormat(f.name, x.r, x.row, x.c)).length;
  return [
    { label: tr(f.on), icon: on === targets.length ? '✓' : '', action: () => g.setFormat(f.name, targets, true) },
    { label: tr(f.off), icon: on === 0 ? '✓' : '', action: () => g.setFormat(f.name, targets, false) },
  ];
}

function dataItems() {
  const isTable = state.key?.[0] === 't' && !!state.model;
  const name = state.key?.slice(2), locked = isTable && state.lockedSheets?.has(name);
  const anchor = $('prot-btn');
  return [
    { header: tr('保護') },
    { label: tr('保護されたシートと範囲…'), icon: '🔒', disabled: !isTable, action: () => protPanel(anchor) },
    locked
      ? { label: tr('シートの保護を外す…'), icon: '🔓', action: () => unprotect(state.prots.find((p) => p.kind === 'sheet')) }
      : { label: tr('シート全体を保護…'), icon: '🔒', disabled: !isTable, action: () => protect({ kind: 'sheet' }, anchor) },
    { label: tr('選択範囲を保護…'), icon: '▦', disabled: !isTable || !state.grid, action: () => protectSelection(anchor) },
    '-',
    { header: tr('トランザクション') },
    ...(state.inTx
      ? [{ label: tr('確定（COMMIT）'), icon: '✓', action: commitTx },
        { label: tr('取り消し（ROLLBACK）'), icon: '↶', danger: true, action: rollbackTx }]
      : [{ label: tr('トランザクションを開始'), icon: '⧗', action: beginTx }]),
  ];
}

function toolItems() {
  return [
    // テーブル・ビュー（スマホではクエリも）の設計。押せるかは設計ボタンと同じ
    { label: tr('設計'), icon: '⚙', disabled: $('panel-btn').disabled, action: () => togglePanel() },
    { label: tr('SQL コンソール'), icon: '⌨', kbd: `${MOD}\``, action: () => toggleConsole() },
    { label: tr('コマンド'), icon: '⌕', kbd: `${MOD}K`, action: () => palette() },
    '-', ...langItems(),
  ];
}

/** ホーム・ドロワーの下の、言語の切り替え（日本語 | English） */
function langSwitch() {
  return el('span.home-lang', { title: 'Language / 言語' }, ...Object.entries(LANGS).map(([k, label]) => el('button.lang-btn', {
    class: k === lang ? 'on' : '', 'aria-pressed': String(k === lang), on: { click: () => { if (k !== lang) setLang(k); } },
  }, label)));
}

/** 言語の切り替え（見出しは両方の言語で書き、どちらの人にも見つけられるように） */
function langItems() {
  return [{ header: 'Language / 言語' },
    ...Object.entries(LANGS).map(([k, label]) => ({ label, icon: k === lang ? '✓' : '', action: () => { if (k !== lang) setLang(k); } }))];
}

/** 狭い画面：メニューバーの中身を1つのメニューに */
function allMenu(anchor) {
  menu(anchor, [
    { header: tr('ファイル') }, ...dbMenu(anchor, { list: true }), '-',
    { header: tr('編集') }, ...editItems(), '-',
    ...formatItems(), ...labelItems(), '-',
    ...dataItems(), '-',
    { header: tr('ツール') }, ...toolItems(),
  ]);
}

// 左上のアプリのアイコン：ホーム（DB の一覧）へ。DB の移動なので履歴に積む（「戻る」で元の DB に戻れる）
async function goHome() {
  if (!state.dbName) return;
  if (!(await leaveCurrent())) return;
  history.pushState(null, '', urlOf(null));
  showWelcome();
}

// DB 名の入力欄で確定したとき。だめな名前なら知らせて元に戻す
let renaming = false;
async function commitDbName(value) {
  const from = state.dbName, to = value.trim(), input = $('db-name');
  if (!from || renaming || state.manual) return; // ファイルの名前はここでは変えない
  const err = to === from ? null : validDbName(to) || (state.dbs.includes(to) ? tr('「{0}」は既にあります', [to]) : null);
  if (to === from || err) {
    if (err) toast(err, 'error');
    input.value = from;
    return;
  }
  renaming = true;
  try {
    // 未保存の新しい行は先に保存（失敗したら名前は変えない）
    if (state.grid && !(await state.grid.flushDraft())) { input.value = from; return; }
    await db.rename(from, to);
    store.renameDb(from, to);
    await refreshDbs();
    // 名前を変えただけなので履歴は置き換える（「戻る」で古い名前の URL に戻らない）
    history.replaceState(null, '', urlOf(to, state.key));
    state.dbName = null;
    await openDb(to, state.key);
  } catch (e) { toast(friendlyError(e.message), 'error'); input.value = from; await openDb(from); }
  finally { renaming = false; }
}

// ホームの「⋯」から名前を変える（開いていない DB）
async function renameDbAsk(from, anchor) {
  const to = await ask(anchor, {
    title: tr('新しい名前'), value: from, okLabel: tr('変更'),
    validate: (v) => (v === from ? null : validDbName(v) || (state.dbs.includes(v) ? tr('「{0}」は既にあります', [v]) : null)),
  });
  if (!to || to === from) return;
  try {
    await db.rename(from, to);
    store.renameDb(from, to);
    await refreshDbs();
    showWelcome();
    toast(tr('「{0}」を「{1}」に変更しました', [from, to]));
  } catch (e) { toast(friendlyError(e.message), 'error'); }
}

/** 開いている DB の名前を尋ねて変える（スマホのシート画面。DB 名の欄を出していないため） */
async function renameOpenDbAsk(anchor) {
  const from = state.dbName;
  const to = await ask(anchor, {
    title: tr('新しい名前'), value: from, okLabel: tr('変更'),
    validate: (v) => (v === from ? null : validDbName(v) || (state.dbs.includes(v) ? tr('「{0}」は既にあります', [v]) : null)),
  });
  if (to && to !== from) await commitDbName(to);
}

// 複製。シート画面からなら複製を開き、ホームからなら一覧に加えるだけ
async function copyDb(from = state.dbName, anchor = $('file-btn')) {
  const opened = from === state.dbName;
  let def = tr('{0} のコピー', [from]), i = 2;
  while (state.dbs.includes(def)) def = tr('{0} のコピー {1}', [from, i++]);
  const to = await ask(anchor, { title: tr('複製先の名前'), value: def, okLabel: tr('複製'), validate: (v) => validDbName(v) || (state.dbs.includes(v) ? tr('「{0}」は既にあります', [v]) : null) });
  if (!to) return;
  try {
    await db.copy(from, to);
    requestPersist();
    store.duplicateDb(from, to);
    await refreshDbs();
    if (opened) { state.dbName = null; await openDb(to); } else showWelcome();
    toast(tr('「{0}」を作成しました', [to]), 'success');
  } catch (e) { toast(friendlyError(e.message), 'error'); }
}

async function deleteDb(name = state.dbName) {
  if (!await confirmDialog({ title: tr('「{0}」を削除しますか？', [name]), body: tr('データベースのすべてのデータが失われ、元に戻せません。必要なら先に書き出してください。'), okLabel: tr('削除'), danger: true })) return;
  try {
    await db.remove(name);
    store.removeDb(name);
    await refreshDbs();
    toast(tr('「{0}」を削除しました', [name]));
    if (name === state.dbName) state.dbName = null;
    showWelcome();
  } catch (e) { toast(friendlyError(e.message), 'error'); }
}

// ======================================================================
// シート一覧
// ======================================================================
async function refreshObjects() {
  state.objects = await listObjects();
  state.queries = store.getQueries(state.dbName);
  // アプリの中で DB の形が変わったら（コンソールの DROP・ALTER も）、無い表・列を指すシートの設定を黙って外す
  const ver = (await db.query('PRAGMA schema_version')).rows[0]?.[0];
  if (ver !== state.schemaVer) state.relCache = null; // 関連（外部キーでこの表を指す表）も調べ直す
  if (state.schemaVer != null && ver !== state.schemaVer) await fitSettingsToDb();
  state.schemaVer = ver;
  // もう無い表・シートの列幅を掃除（表は名前、ビュー・クエリは内部キーで保存している）
  const tables = new Set(state.objects.filter((o) => o.type === 'table').map((o) => o.name));
  const keys = new Set(allKeys());
  store.sweepWidths(state.dbName, (rest) => tables.has(rest) || keys.has(rest));
  const hidden = loadHidden();
  if ([...hidden].some((k) => !keys.has(k))) saveHidden(new Set([...hidden].filter((k) => keys.has(k))));
  // シート全体が保護されている表（タブに 🔒 を出す）
  state.lockedSheets = new Set((await db.query(`SELECT tbl_name FROM sqlite_schema WHERE type = 'trigger' AND name GLOB 'protect_[0-9]*_ins'`)).rows.map(([n]) => n));
  renderTabs();
  checkSettings(); // 名前の変更の途中など、前のシートの一覧で比べていたら、今の一覧で比べ直す
  sqlConsole?.refreshSchema(); // SQL コンソールの補完に出す表と列
}

/** 今の DB の形に合わせて、全シートの設定から無い表・列を指すものを外す（開くときの「DB に合わせて開く」と同じ処理） */
async function fitSettingsToDb() {
  const schema = await Promise.all(state.objects.map(async (o) => ({
    type: o.type === 'table' ? 'table' : 'view', name: o.name,
    columns: (await db.query('SELECT name FROM pragma_table_xinfo(?) WHERE hidden IN (0, 2, 3)', [o.name]).catch(() => ({ rows: [] }))).rows.map(([c]) => c),
  })));
  // 設定の残っている、もう無い表・ビューのシートの分も比べる（DROP したもの）
  const order = loadOrder(), live = allKeys(), gone = order.filter((k) => k[0] !== 'q' && !live.includes(k)); // allKeys() は並びから無いものを外すので、先に読む
  const before = project.collectSheets(state.dbName, [...live, ...gone], state.queries);
  const after = new Map(project.fitSheets(before, schema).map((s) => [s.type + ':' + s.name, s]));
  for (const s of before) {
    const x = after.get(s.type + ':' + s.name);
    if (x && JSON.stringify(x) === JSON.stringify(s)) continue;
    const key = { table: 't', view: 'v' }[s.type] + ':' + s.name;
    store.removeSheet(state.dbName, key[0] === 't' ? s.name : key);
    state.views.delete(key);
    viewSnaps.delete(key);
    if (x) await project.applySheet(state.dbName, x, async (t) => { try { return (await readTable(t)).pk; } catch { return null; } });
  }
}

// シートの並び順は端末ごとに保存（テーブルを作り直しても順番が変わらないように）
function loadOrder() { try { return JSON.parse(localStorage.getItem('order:' + state.dbName) || '[]'); } catch { return []; } }
function saveOrder(keys) { try { localStorage.setItem('order:' + state.dbName, JSON.stringify(keys)); } catch { /* 無視 */ } }
function renameInOrder(from, to) {
  const ren = (keys) => keys.map((k) => (k === from ? to : k));
  for (const snap of [state.manual?.base, state.manual?.initial]) if (snap) snap.order = ren(snap.order); // 名前の変更を並びの変更と見ない
  saveOrder(ren(loadOrder()));
  const h = loadHidden();
  if (h.delete(from)) saveHidden(h.add(to));
}

// 非表示のシート（端末ごと）。一覧（≡）やコマンドから開くと、非表示をやめる
function loadHidden() {
  try { const v = JSON.parse(localStorage.getItem('hidden:' + state.dbName) || '[]'); return new Set(Array.isArray(v) ? v : []); } catch { return new Set(); }
}
function saveHidden(set) {
  try { if (set.size) localStorage.setItem('hidden:' + state.dbName, JSON.stringify([...set])); else localStorage.removeItem('hidden:' + state.dbName); } catch { /* 無視 */ }
}
/** タブに出すシート（非表示のものを除く） */
function tabKeys() {
  const h = loadHidden();
  return allKeys().filter((k) => !h.has(k));
}
/** シートを非表示にする（元に戻すと、そのシートを開いて非表示をやめる） */
async function hideSheet(key) {
  if (!(await doHideSheet(key))) return;
  const stuck = () => new Error(tr('シートを切り替えられませんでした'));
  undo.push({
    label: tr('{0}「{1}」の非表示', [KIND_NAME[key[0]], key.slice(2)]),
    undoSheet: key,
    undoFn: async () => { await showSheet(key); if (state.key !== key) throw stuck(); },
    redoFn: async () => { if (!(await doHideSheet(key))) throw stuck(); },
  });
}
/** 非表示にする。開いているシートなら隣のタブへ移り、移れなかったら（未保存のカードなど）隠さない。隠したら true */
async function doHideSheet(key) {
  if (key === state.key) {
    const vis = tabKeys(), i = vis.indexOf(key), rest = vis.filter((k) => k !== key);
    if (!rest.length) return false;
    await showSheet(rest[Math.min(i, rest.length - 1)]);
    if (state.key === key) return false;
  }
  saveHidden(loadHidden().add(key));
  renderTabs();
  return true;
}

const sameSet = (a, b) => a.size === b.size && [...a].every((k) => b.has(k));
/** 非表示のシートをまとめて入れ替える（開いているシートは隠さない）。元に戻すは1回で前の組に戻る */
function setHiddenSheets(next, label) {
  const prev = loadHidden();
  next = new Set([...next].filter((k) => k !== state.key));
  if (sameSet(prev, next)) return;
  const apply = (set) => { saveHidden(new Set(set)); renderTabs(); };
  apply(next);
  undo.push({ label, undoFn: async () => apply(prev), redoFn: async () => apply(next) });
}
/** このシート以外を非表示にする（そのシートを開いてから） */
async function hideOtherSheets(key) {
  if (state.key !== key) { await showSheet(key); if (state.key !== key) return; }
  setHiddenSheets(allKeys().filter((k) => k !== key), tr('{0}「{1}」以外の非表示', [KIND_NAME[key[0]], key.slice(2)]));
}

function allKeys(save = true) {
  const keys = [...state.objects.map((o) => (o.type === 'table' ? 't:' : 'v:') + o.name), ...state.queries.map((x) => 'q:' + x.name)];
  const order = loadOrder();
  const rank = (k) => { const i = order.indexOf(k); return i < 0 ? order.length + keys.indexOf(k) : i; };
  const sorted = keys.sort((a, b) => rank(a) - rank(b));
  if (save && JSON.stringify(sorted) !== JSON.stringify(order)) saveOrder(sorted);
  return sorted;
}

const tableNames = () => state.objects.filter((o) => o.type === 'table').map((o) => o.name);
const KIND_ICON = { t: '▦', v: '◫', q: '⌕' };
const KIND_NAME = { t: tr('テーブル'), v: tr('ビュー'), q: tr('クエリ') };

// PC ではシートタブをホイールと ‹ › ボタンで左右にスクロールできるようにする（スマホは指でスライド）
function tabsWheel(e) {
  const tabs = e.currentTarget;
  if (tabs.scrollWidth <= tabs.clientWidth) return;
  const d = Math.abs(e.deltaX) > Math.abs(e.deltaY) ? e.deltaX : e.deltaY;
  if (!d) return;
  e.preventDefault();
  tabs.scrollLeft += e.deltaMode === 1 ? d * 40 : d;
  updateTabNav();
}
function scrollTabs(dir) {
  const tabs = $('tabs');
  tabs.scrollBy({ left: dir * Math.max(80, tabs.clientWidth * 0.8), behavior: 'smooth' });
}
function updateTabNav() {
  const tabs = $('tabs'), nav = $('tab-nav');
  if (!tabs || !nav) return;
  const max = tabs.scrollWidth - tabs.clientWidth;
  nav.hidden = max <= 1;
  $('tab-prev').disabled = tabs.scrollLeft <= 0;
  $('tab-next').disabled = tabs.scrollLeft >= max - 1;
}

function renderTabs() {
  const tabs = $('tabs');
  tabs.replaceChildren(...tabKeys().map((key) => {
    const kind = key[0], name = key.slice(2), on = key === state.key;
    return el('button.tab', {
      class: (on ? 'on ' : '') + 'k-' + kind, dataset: { key },
      title: tr('{0}：{1}', [KIND_NAME[kind], name]),
      on: {
        // タッチ：タブのメニューは長押しだけ（タップでは開かない）
        click: (e) => {
          if (e.pointerType && e.pointerType !== 'mouse' && key === state.key) return;
          showSheet(key);
        },
        pointerdown: (e) => tabPointer(e, key),
        dblclick: (e) => renameSheet(key, e.currentTarget),
        contextmenu: (e) => { e.preventDefault(); if (e.pointerType !== 'touch') tabMenu(key, e.currentTarget); },
      },
    }, el('span.tab-icon', KIND_ICON[kind]), el('span.tab-name', name), kind === 't' && state.lockedSheets?.has(name) ? el('span.tab-lock', { title: tr('シート全体が保護されています') }, '🔒') : null,
      // 開いているタブの ▾：シートのメニュー（タブの切り替え・ドラッグ・名前の変更には渡さない）
      on ? el('span.tab-menu', {
        title: tr('シートのメニュー'),
        on: {
          pointerdown: (e) => e.stopPropagation(),
          dblclick: (e) => e.stopPropagation(),
          click: (e) => { e.stopPropagation(); tabMenu(key, e.currentTarget.parentElement); },
        },
      }, '▾') : null);
  }));
  tabs.querySelector('.tab.on')?.scrollIntoView({ inline: 'nearest', block: 'nearest' });
  updateTabNav();
}

/**
 * タブを押したとき：ドラッグで順番を入れ替える（スプレッドシートのシートタブと同じ）。
 * マウスは少し動かせばドラッグ。タッチは長押ししてから動かすとドラッグ、動かさずに離せばタブのメニュー
 * （長押しせずに動かせば、ふつうにタブの列をスクロール）
 */
function tabPointer(e, key) {
  if (e.button !== 0) return;
  const tab = e.currentTarget, box = tab.parentElement, touch = e.pointerType !== 'mouse';
  const sx = e.clientX, sy = e.clientY;
  let armed = !touch, dragging = false, to = -1, lastX = sx;
  const timer = touch ? setTimeout(() => { armed = true; navigator.vibrate?.(10); tab.classList.add('armed'); }, 450) : 0;
  const others = () => [...box.querySelectorAll('.tab')].filter((t) => t !== tab);
  const nextVisible = tab.nextElementSibling?.dataset.key; // 動かす前の、右隣のタブ
  // 長押しのあとは、指を動かしてもタブの列がスクロールしないようにする
  const noScroll = (ev) => { if (armed) ev.preventDefault(); };
  const place = () => {
    const x = lastX, br = box.getBoundingClientRect();
    // 端まで持っていったら、タブの列をその方向へ送る
    if (x < br.left + 24) box.scrollLeft -= 8; else if (x > br.right - 24) box.scrollLeft += 8;
    tab.style.transform = `translateX(${x - sx + (box.scrollLeft - sl0)}px)`;
    const mid = tab.getBoundingClientRect().left + tab.offsetWidth / 2;
    const rest = others();
    to = rest.filter((t) => { const r = t.getBoundingClientRect(); return mid > r.left + r.width / 2; }).length;
    rest.forEach((t, k) => t.classList.toggle('drop-before', k === to));
    box.classList.toggle('drop-end', to === rest.length);
  };
  const sl0 = box.scrollLeft;
  const move = (ev) => {
    lastX = ev.clientX;
    const d = Math.hypot(ev.clientX - sx, ev.clientY - sy);
    if (!dragging) {
      if (!armed) { if (d > 10) end(); return; } // 長押し前に動いた：スクロールに任せる
      if (d < 5) return;
      dragging = true;
      tab.classList.add('dragging'); box.classList.add('sorting');
    }
    place();
  };
  const end = () => {
    clearTimeout(timer);
    removeEventListener('pointermove', move); removeEventListener('pointerup', up); removeEventListener('pointercancel', end);
    removeEventListener('touchmove', noScroll);
    tab.classList.remove('armed', 'dragging'); tab.style.transform = '';
    box.classList.remove('sorting', 'drop-end');
    box.querySelectorAll('.drop-before').forEach((t) => t.classList.remove('drop-before'));
  };
  const up = () => {
    const wasArmed = armed && touch, moved = dragging;
    end();
    // 離したあとの click で、シートを開いたりメニューを出したりしない
    if (moved || wasArmed) {
      const eat = (ev) => { ev.stopPropagation(); ev.preventDefault(); };
      addEventListener('click', eat, { capture: true, once: true });
      setTimeout(() => removeEventListener('click', eat, { capture: true }), 300);
    }
    if (!moved) { if (wasArmed) tabMenu(key, tab); return; }
    // to はタブに出ているものの中の位置。隠したシートも含む並びの中の位置に直す
    const vis = others().map((t) => t.dataset.key), keys = allKeys().filter((k) => k !== key);
    if (to < 0 || vis[to] === nextVisible) return;
    keys.splice(to < vis.length ? keys.indexOf(vis[to]) : keys.indexOf(vis.at(-1)) + 1, 0, key);
    saveOrder(keys);
    renderTabs();
  };
  addEventListener('pointermove', move); addEventListener('pointerup', up); addEventListener('pointercancel', end);
  addEventListener('touchmove', noScroll, { passive: false });
}

function tabMenu(key, anchor) {
  const kind = key[0], name = key.slice(2);
  menu(anchor, [
    { header: tr('{0}：{1}', [KIND_NAME[kind], name]) },
    { label: tr('名前を変更…'), icon: '✎', action: () => renameSheet(key, anchor) },
    kind !== 'q' ? { label: tr('設計…'), icon: '⚙', action: () => withSheet(key, () => togglePanel(true)) } : null,
    kind === 't' ? { label: tr('複製…'), icon: '⧉', action: () => duplicateTable(name, anchor) } : null,
    { label: tr('シートを非表示'), icon: '◌', disabled: tabKeys().length < 2, action: () => hideSheet(key) },
    { label: tr('このシート以外を非表示'), icon: '◎', disabled: tabKeys().every((k) => k === key), action: () => hideOtherSheets(key) },
    '-',
    kind === 't' ? (state.lockedSheets?.has(name)
      ? { label: tr('シートの保護を外す…'), icon: '🔓', action: () => withSheet(key, () => unprotect(state.prots.find((p) => p.kind === 'sheet'))) }
      : { label: tr('シートを保護…'), icon: '🔒', action: () => withSheet(key, () => protect({ kind: 'sheet' }, anchor)) }) : null,
    kind !== 'q' ? { label: tr('トリガー…'), icon: 'ϟ', action: () => openTriggers(key) } : null,
    kind !== 'q' ? { label: tr('SQL コンソールで SELECT'), icon: '⌨', action: () => sqlConsole.insert(`SELECT * FROM ${q(name)};`) } : null,
    { label: tr('CSV で書き出し'), icon: '⤓', action: () => exportCsv(key) },
    '-',
    { label: tr('削除…'), icon: '🗑', danger: true, action: () => deleteSheet(key) },
  ].filter(Boolean));
}

function addSheetMenu(anchor) {
  if (!state.dbName) return;
  menu(anchor, [
    { label: tr('新しいテーブル'), icon: '▦', action: () => newTable(anchor) },
    { label: tr('新しいクエリ'), icon: '⌕', action: () => newQuery() },
    { label: tr('ファイルから表を作成（CSV/TSV）…'), icon: '⤒', action: () => importCsv() },
  ]);
}

function uniqueName(base, taken) {
  let n = base, i = 2;
  while (taken.includes(n)) n = `${base}${i++}`;
  return n;
}

// 名前の一意性は持ち主ごと：テーブル・ビューは SQLite、保存クエリは端末側の一覧の中だけ（両者は同名でもよい）
const objNames = () => state.objects.map((o) => o.name);
const queryNames = () => state.queries.map((x) => x.name);
const namesFor = (kind) => (kind === 'q' ? queryNames() : objNames());
function saveQueries() {
  store.setQueries(state.dbName, state.queries);
}

/**
 * プロジェクトに入るシートの設定（クエリ・並び・非表示・列の幅・書式・並べ替え・絞り込みなど、端末に保存しているものすべて）が、
 * 開いたとき・保存したときから変わったかを見て、未保存の印を付ける（元に戻れば、データの変更がない限り外す）。端末に書くたびに呼ばれる。
 * 保存先が .sqlite のときも付ける（設定は入らないので、保存するときに保存先を選んでもらう）。ただし開いたときの設定に戻っていれば、消えて困るものはない
 */
function checkSettings() {
  const m = state.manual;
  if (!m?.ready) return;
  const now = projectSnap();
  const changed = !sameSnap(m.base, now) && !(m.target?.kind === 'sqlite' && sameSnap(m.initial, now));
  if (changed === state.settingsDirty) return;
  state.settingsDirty = changed;
  setDirty(changed || state.dataDirty);
}
/**
 * 比べるための、今のシートの設定。{ order: シートの並び, settings: 設定のあるシートの中身 }。
 * 設定が何もない表・ビューは中身に入れない（表を作る・消すのはデータの変更で、設定の変更ではない）。クエリは SQL も設定なので必ず入れる
 */
function projectSnap() {
  const order = allKeys(false); // 比べるだけなので並び順は書かない（改名の途中などで一覧が古いことがある）
  const sheets = project.collectSheets(state.dbName, order, state.queries);
  return { order, settings: JSON.stringify(sheets.filter((s) => s.type === 'query' || Object.keys(s).length > 2)) }; // type と name のほかに何かある
}
/** 前の設定 old（無ければ null）から変わっていないか。増えたシートは末尾に並ぶので、減ったものを除いてそのとおりの並びなら変わっていない */
function sameSnap(old, now) {
  if (old?.settings !== now.settings) return false;
  const want = [...old.order.filter((k) => now.order.includes(k)), ...now.order.filter((k) => !old.order.includes(k))];
  return want.every((k, i) => k === now.order[i]);
}
let settingsCheck = false;
store.onChange(() => {
  if (settingsCheck) return;
  settingsCheck = true;
  queueMicrotask(() => { settingsCheck = false; checkSettings(); });
});

async function newTable(anchor) {
  const name = await ask(anchor, {
    title: tr('新しいテーブル'), value: uniqueName(tr('テーブル'), objNames()), okLabel: tr('作成'),
    validate: (v) => !v ? tr('名前を入力してください') : objNames().includes(v) ? tr('「{0}」は既にあります', [v]) : null,
  });
  if (!name) return;
  try {
    await db.exec(tr('CREATE TABLE {0} (\n  "id" INTEGER PRIMARY KEY,\n  "名前" TEXT\n) STRICT', [q(name)]));
    await refreshObjects();
    await showSheet('t:' + name);
    toast(tr('テーブルを作成しました。列は見出しの ＋ か「⚙ 設計」から追加できます。'));
  } catch (e) { toast(friendlyError(e.message), 'error'); }
}

async function newQuery(sql, base = tr('クエリ')) {
  const name = uniqueName(base, queryNames());
  const first = tableNames()[0];
  sql ??= first ? `SELECT *\nFROM ${q(first)}\nLIMIT 100` : 'SELECT 1';
  try {
    state.queries.push({ name, sql });
    saveQueries();
    await refreshObjects();
    await showSheet('q:' + name);
    // ひな形はたいてい書き換えるので全選択しておく（そのまま打てば置き換わる）
    const ta = $('sheet-head').querySelector('textarea');
    ta?.focus();
    ta?.select();
  } catch (e) { toast(friendlyError(e.message), 'error'); }
}

function viewSelect(sql) {
  const m = sql.match(/^\s*CREATE\s+(?:TEMP\w*\s+)?VIEW\s+(?:IF\s+NOT\s+EXISTS\s+)?(?:"(?:[^"]|"")*"|\[[^\]]*\]|`[^`]*`|[\w\u0080-￿.]+)(\s*\([^)]*\))?\s+AS\s+([\s\S]*)$/i);
  return m ? { cols: m[1] || '', select: m[2].trim() } : { cols: '', select: sql };
}

async function renameSheet(key, anchor) {
  const kind = key[0], name = key.slice(2);
  const to = await ask(anchor, {
    title: tr('{0}の名前を変更', [KIND_NAME[kind]]), value: name, okLabel: tr('変更'),
    validate: (v) => !v ? tr('名前を入力してください') : v !== name && namesFor(kind).includes(v) ? tr('「{0}」は既にあります', [v]) : null,
  });
  if (!to || to === name) return;
  try {
    await doRenameSheet(kind, name, to);
    // 名前の変更も元に戻せる（戻すときは、どのシートを開いていても名前だけを戻す）
    undo.push({
      label: tr('{0}「{1}」→「{2}」の名前の変更', [KIND_NAME[kind], name, to]),
      undoSheet: kind + ':' + name, redoSheet: kind + ':' + to,
      undoFn: () => doRenameSheet(kind, to, name),
      redoFn: () => doRenameSheet(kind, name, to),
    });
  } catch (e) { toast(friendlyError(e.message), 'error'); }
}

/** シート（表・ビュー・クエリ）の名前を変える。元に戻す・やり直すからも呼ぶ */
async function doRenameSheet(kind, from, to) {
  if (kind === 't') return renameSchema({ fromTable: from, toTable: to, cols: [] });
  if (kind === 'v') {
    const v = state.objects.find((o) => o.name === from);
    const { cols, select } = viewSelect(v.sql);
    await db.batch([{ sql: `DROP VIEW ${q(from)}` }, { sql: `CREATE VIEW ${q(to)}${cols} AS ${select}` }]);
  } else { state.queries.find((x) => x.name === from).name = to; saveQueries(); }
  const wasOpen = state.key === kind + ':' + from;
  moveSheetState(kind + ':' + from, kind + ':' + to);
  await refreshObjects();
  if (wasOpen) await showSheet(kind + ':' + to, { keepView: true });
}

/** 名前が変わったシートの、並び順・並べ替えや絞り込みの状態を新しい名前へ移す */
function moveSheetState(fromKey, toKey) {
  if (fromKey === toKey) return;
  const view = state.views.get(fromKey);
  if (view) { state.views.set(toKey, view); state.views.delete(fromKey); }
  // 端末に保存した並べ替え・絞り込み・見せ方・グループも新しい名前へ（無ければ古い名前のものを読んで移す）
  const g = view ? project.viewToGroup(view) : project.readGroup(state.dbName, fromKey);
  const sv = view ? project.viewToSheetView(view) : project.readSheetView(state.dbName, fromKey);
  project.writeGroup(state.dbName, fromKey, null);
  project.writeGroup(state.dbName, toKey, g);
  project.writeSheetView(state.dbName, fromKey, null);
  project.writeSheetView(state.dbName, toKey, sv);
  // ビューのキーの設定も新しい名前へ
  if (fromKey[0] === 'v') { const vk = project.readViewKey(state.dbName, fromKey); project.writeViewKey(state.dbName, fromKey, null); project.writeViewKey(state.dbName, toKey, vk); }
  // 入力の補助の設定も
  const inputs = project.readInputs(state.dbName, fromKey);
  project.writeInputs(state.dbName, fromKey, null);
  project.writeInputs(state.dbName, toKey, inputs);
  renameInOrder(fromKey, toKey);
}

/**
 * 表の名前・列名を変える（名前だけの変更）。シートの名前の変更・設計パネル・元に戻す／やり直すから呼ぶ。
 * cols は [[元の列名, 新しい列名]]。列名の変更は新しい表の名前で行う
 */
async function renameSchema({ fromTable, toTable, cols }) {
  const stmts = [];
  if (fromTable !== toTable) stmts.push({ sql: `ALTER TABLE ${q(fromTable)} RENAME TO ${q(toTable)}` });
  for (const [a, b] of cols) stmts.push({ sql: `ALTER TABLE ${q(toTable)} RENAME COLUMN ${q(a)} TO ${q(b)}` });
  await db.batch(stmts);
  const fromKey = 't:' + fromTable, toKey = 't:' + toTable;
  const wasOpen = state.key === fromKey;
  // 未確定の印・並べ替えや絞り込み・列幅を、新しい名前に付け替える
  if (fromTable !== toTable) store.renameSheet(state.dbName, fromTable, toTable); // 列の幅・行の高さ・書式・ラベルなど、表の名前で持つ設定すべて
  txMarks.renameTable(fromTable, toTable);
  for (const [a, b] of cols) txMarks.renameColumn(toTable, a, b);
  moveSheetState(fromKey, toKey);
  for (const [a, b] of cols) renameInput(toKey, a, b);
  const view = state.views.get(toKey);
  if (cols.length) {
    // 列の幅・見出しの折り返し・ラベルの列・セルの書式（ビューを読んでいなければ並べ替え・絞り込み・グループなども）を新しい列名へ。
    // 付け替えないと、DB の形が変わったときの片づけ（fitSettingsToDb）で無い列を指す設定として消える
    const ren = (c) => cols.find(([a]) => a === c)?.[1] ?? c;
    const fields = ['widths', 'headWrap', 'label', 'format', ...(view ? [] : ['sort', 'filter', 'hidden', 'summary', 'group'])];
    const [s] = project.collectSheets(state.dbName, [toKey], state.queries);
    const x = project.renameSheetColumns(s, ren, fields);
    if (JSON.stringify(x) !== JSON.stringify(s)) {
      store.removeSheet(state.dbName, toTable);
      await project.applySheet(state.dbName, x, async () => (await readTable(toTable)).pk);
    }
  }
  if (view) {
    const ren = (c) => cols.find(([a]) => a === c)?.[1] ?? c;
    view.sorts.forEach((s) => { s.col = ren(s.col); });
    view.filters.forEach((f) => { f.col = ren(f.col); });
    view.hidden = (view.hidden || []).map(ren);
    view.summary = Object.fromEntries(Object.entries(view.summary || {}).map(([c, k]) => [ren(c), k]));
    mapGroupCols(view, ren);
    saveView(toKey);
    // 比べる元の形も新しい名前に（でないと、次の再表示で改名がビューの変更として記録される）
    viewSnaps.delete(fromKey);
    viewSnaps.set(toKey, viewSnap(view));
  }
  // 関連の設定を付け替えたシートを保存する。元に戻すで比べる元の形も新しい名前に（でないと、次の変更で改名がビューの変更として記録される）
  const saveRels = (key) => {
    if (viewSnaps.has(key)) viewSnaps.set(key, viewSnap(viewOf(key)));
    saveView(key);
  };
  try {
    // この表が外部キーで指している表のシートの「隠す関連」も、新しい表の名前と列名へ（列は組のこともある）
    const renCol = (c) => cols.find(([a]) => a === c)?.[1] ?? c;
    const renCols = (c) => (Array.isArray(c) ? c.map(renCol) : renCol(c));
    const refs = (await db.query('SELECT DISTINCT "table" FROM pragma_foreign_key_list(?)', [toTable])).rows;
    for (const [t] of refs) {
      const v = viewOf('t:' + t);
      if (!v.hiddenRelations?.some(([rt]) => rt === fromTable)) continue;
      v.hiddenRelations = v.hiddenRelations.map(([rt, c]) => (rt === fromTable ? [toTable, renCols(c)] : [rt, c]));
      saveRels('t:' + t);
    }
    // ビュー・クエリのシートの関連の設定・教えた出どころ [ビュー・クエリの列, 表, 列] も
    const fixRel = ([vc, rt, c]) => (rt === fromTable ? [vc, toTable, renCols(c)] : [vc, rt, c]);
    const traced = [...state.objects.filter((o) => o.type !== 'table').map((o) => 'v:' + o.name), ...state.queries.map((x) => 'q:' + x.name)];
    for (const vk of traced) {
      const v = viewOf(vk);
      const hit = (list) => list?.some((r) => r.length === 3 && r[1] === fromTable);
      if (!['hiddenRelations', 'shownRelations', 'relOrigins', 'cardHiddenRelations'].some((k) => hit(v[k]))) continue;
      v.hiddenRelations = (v.hiddenRelations || []).map((r) => (r.length === 3 ? fixRel(r) : r));
      for (const k of ['shownRelations', 'relOrigins', 'cardHiddenRelations']) v[k] = (v[k] || []).map(fixRel);
      saveRels(vk);
    }
  } catch { /* 見た目の設定なので失敗しても続ける */ }
  await refreshObjects();
  if (wasOpen) await showSheet(toKey, { keepView: true });
}

/** 表や列の名前を変えて、元に戻すに積む（設計パネルと列見出しのメニューの両方から） */
async function renameWithUndo(r) {
  await renameSchema(r);
  const back = { fromTable: r.toTable, toTable: r.fromTable, cols: r.cols.map(([a, b]) => [b, a]) };
  undo.push({
    label: r.cols.length
      ? tr('「{0}」の列名の変更（{1}）', [r.toTable, r.cols.map(([a, b]) => `${a}→${b}`).join(tr('、'))])
      : tr('テーブル「{0}」→「{1}」の名前の変更', [r.fromTable, r.toTable]),
    undoSheet: 't:' + r.fromTable, redoSheet: 't:' + r.toTable,
    undoCols: r.cols.map(([a]) => a), redoCols: r.cols.map(([, b]) => b),
    undoFn: () => renameSchema(back),
    redoFn: () => renameSchema(r),
  });
}

async function deleteSheet(key) {
  const kind = key[0], name = key.slice(2);
  let body = '';
  if (kind === 't') {
    const n = (await db.query(`SELECT count(*) FROM ${q(name)}`)).rows[0][0];
    body = tr('{0} 行のデータとインデックス・トリガーも削除されます。元に戻せません。', [n]);
  }
  if (!await confirmDialog({ title: tr('{0}「{1}」を削除しますか？', [KIND_NAME[kind], name]), body, okLabel: tr('削除'), danger: true })) return;
  try {
    const idx = tabKeys().indexOf(key); // 消す前のタブの位置（隣のタブを開くため）
    if (kind === 't') await db.exec(`DROP TABLE ${q(name)}`);
    else if (kind === 'v') await db.exec(`DROP VIEW ${q(name)}`);
    else { state.queries = state.queries.filter((x) => x.name !== name); saveQueries(); }
    undo.clear();
    await refreshObjects();
    const rest = tabKeys();
    await showSheet(rest[Math.max(0, Math.min(idx, rest.length - 1))] || allKeys()[0] || null);
  } catch (e) { toast(friendlyError(e.message), 'error'); }
}

async function duplicateTable(name, anchor) {
  const to = await ask(anchor, { title: tr('テーブルを複製'), value: uniqueName(name + '_copy', objNames()), okLabel: tr('複製'), validate: (v) => !v ? tr('名前を入力してください') : objNames().includes(v) ? tr('「{0}」は既にあります', [v]) : null });
  if (!to) return;
  try {
    const m = await readTable(name);
    const cols = m.columns.filter((c) => !c.generated).map((c) => q(c.name)).join(', ');
    await db.batch([
      { sql: createTableSql(m, to) },
      { sql: `INSERT INTO ${q(to)} (${cols}) SELECT ${cols} FROM ${q(name)}` },
      ...m.indexes.map((ix) => ({ sql: `CREATE ${ix.unique ? 'UNIQUE ' : ''}INDEX ${q(ix.name + '_' + to)} ON ${q(to)} (${ix.cols.map(q).join(', ')})` })).filter((x) => !x.sql.includes('()')),
    ]);
    await refreshObjects();
    await showSheet('t:' + to);
  } catch (e) { toast(friendlyError(e.message), 'error'); }
}

// ======================================================================
// シート表示
// ======================================================================
/** シートの並べ替え・絞り込み・見せ方・グループ。シートの設定として端末に保存してあるものから始める */
function viewOf(key) {
  if (!state.views.has(key)) {
    state.views.set(key, { ...project.sheetViewToView(project.readSheetView(state.dbName, key)), ...project.groupToView(project.readGroup(state.dbName, key)) });
  }
  return state.views.get(key);
}

/** 並べ替え・絞り込み・見せ方・グループをシートの設定として端末に保存する（開き直しても残す） */
function saveView(key) {
  if (!key || !state.views.has(key)) return;
  const v = state.views.get(key);
  project.writeSheetView(state.dbName, key, project.viewToSheetView(v));
  project.writeGroup(state.dbName, key, project.viewToGroup(v));
}

/** グループのキーと行の集計の列を付け替える。to(列名) は新しい列名か、無くなった列なら null */
function mapGroupCols(v, to) {
  v.groups = (v.groups || []).flatMap((g) => { const c = to(g.col); return c ? [{ ...g, col: c }] : []; });
  if (v.groupOrder) v.groupOrder = v.groupOrder.flatMap((n) => { if (n === AGG_KEY) return [n]; const c = to(n); return c ? [c] : []; });
  if (v.agg?.col) { const c = to(v.agg.col); v.agg = c ? { ...v.agg, col: c } : { fn: 'count', col: null }; }
}

/** 外部キーの列ごとに、参照先の行のラベルの SQL 式（参照先の別名は __l0）。たどる先は labels.js */
async function labelColumns(fks) {
  const map = new Map(), cache = new Map();
  // 複合外部キーは組の最初の列にだけ出す（ほかの列にも同じラベルが並ぶとうるさい）
  for (const f of fks) {
    if (map.has(f.cols[0])) continue;
    const x = await refLabelExpr(db, state.dbName, f.table, '__l0', f.refCols[0], { cache });
    if (x) map.set(f.cols[0], x);
  }
  return map;
}

async function showSheet(key, { keepView = true } = {}) {
  closePopover();
  // カードに保存していない変更があれば、保存するか聞く（戻るなら留まる）
  if (!(await detailCanLeave())) { renderTabs(); return; }
  closeViews();
  // 別のシートへ移るなら未保存の新しい行を保存（失敗したら留まる）。同じシートの再表示なら下書きを引き継ぐ
  let carryDraft = null;
  if (state.grid?.hasDraft) {
    if (key !== state.key) { if (!(await state.grid.flushDraft())) { renderTabs(); return; } }
    else carryDraft = state.grid.draft;
  }
  // 離れるシートのスクロール位置と選択を覚えておく（戻ってきたら、そこから再開する）
  if (state.grid && state.key && state.views.has(state.key)) state.views.get(state.key).pos = state.grid.getPos();
  // 消えたシート（コンソールでの DROP/RENAME、古いハッシュ等）は近くのシートに切り替える
  const keys = allKeys();
  if (key && !keys.includes(key)) {
    const prev = state.order?.indexOf(key) ?? -1, vis = tabKeys();
    key = vis[Math.min(Math.max(prev, 0), vis.length - 1)] || keys[0] || null;
  }
  state.order = keys;
  state.key = key;
  // 非表示のシートを開いたら、非表示をやめる
  const hidden = loadHidden();
  if (hidden.delete(key)) saveHidden(hidden);
  // URL から来たときは、# の選択をこのシートに当てる（並べ替え・絞り込み・グループはシートの設定のまま）
  const fromUrl = state.pendingHash;
  state.pendingHash = null;
  state.urlView = fromUrl?.raw.length && key ? { key, raw: fromUrl.raw } : null;
  state.rangeReady = false; // 当て終えるまで、選択の変化で # を外さない
  setUrl();
  renderTabs();
  if (!key) {
    state.grid = null; state.source = null; state.model = null;
    updateStatus();
    $('sheet-head').replaceChildren();
    $('grid-host').replaceChildren(el('div.empty-db',
      el('h2', tr('まだシートがありません')),
      el('p.muted', tr('テーブルを作るか、SQL コンソールから CREATE TABLE を実行してください。')),
      el('div.row-gap', el('button.btn.primary', { on: { click: (e) => addSheetMenu(e.currentTarget) } }, tr('＋ 追加')),
        el('button.btn', { on: { click: () => toggleConsole(true) } }, tr('⌨ SQL を書く')))));
    updatePanel();
    return;
  }
  localStorage.setItem('last-sheet:' + state.dbName, key);
  if (!keepView) state.views.delete(key);
  const kind = key[0], name = key.slice(2);
  const view = viewOf(key);
  try {
    state.viewKey = kind === 'v' ? await resolveViewKey(key) : null;
    if (kind === 't') {
      state.model = await readTable(name);
      // URL などから来た、無い列の並べ替え・絞り込みは捨てる
      const has = (c) => state.model.columns.some((x) => x.name === c);
      view.sorts = view.sorts.filter((x) => has(x.col)); view.filters = view.filters.filter((x) => has(x.col));
      mapGroupCols(view, (c) => (has(c) ? c : null));
      state.source = new TableSource(state.dbName, state.model, view, await labelColumns(state.model.fks), project.readInputs(state.dbName, key));
      dropBadInputs(key, state.source);
      state.prots = readProtections(state.model);
      state.source.protect = protectionChecker(state.source.model, state.prots); // 列の番号はグリッドの並び（source.model）で数える
      if (state.prots.some((p) => p.kind === 'sheet')) state.source.editable = false;
    } else {
      state.prots = [];
      state.model = null;
      if (kind === 'v') {
        // トリガーが無くても ViewSource にして、キーの列に印を付ける（書き込めるかは ViewSource が決める）
        state.source = await new ViewSource(`${state.dbName}/${key}`, name, view, await viewWriteOps(name), state.viewKey.cols,
          project.readViewColumns(state.dbName, key).byTrigger, project.readInputs(state.dbName, key), (t) => project.readInputs(state.dbName, 't:' + t)).init();
        dropBadInputs(key, state.source);
        state.source.onNotice = (m) => toast(m, 'info', 6000);
      } else {
        const sql = state.queries.find((x) => x.name === name)?.sql || 'SELECT 1';
        state.source = await new QuerySource(`${state.dbName}/${key}`, sql, view, (t) => project.readInputs(state.dbName, 't:' + t)).init();
      }
      // 元が外部キーの列の、参照先のラベル（ビューとクエリのセルの表示 col.fk と、絞り込みの候補 col.filterFk に使う）
      state.source.labelCols = await labelColumns(state.source.columns.filter((c) => c.filterFk).map((c) => c.filterFk));
    }
  } catch (e) {
    state.source = null; state.grid = null;
    updateStatus();
    renderSheetHead(kind, name, e);
    $('grid-host').replaceChildren(el('div.grid-error', friendlyError(e.message)));
    updatePanel();
    return;
  }
  // 自動のラベル（表・ビュー）を決めてから、ラベルの式を確かめて読む（エラーなら自動の列に戻す）
  state.autoLabel = null;
  if (kind !== 'q') try { state.autoLabel = { key, cols: await autoLabelCols(db, state.dbName, name) }; } catch { /* 決まらなければ最初の文字の列 */ }
  try { await applyLabelSql(state.source); } catch { state.labelSql = null; }
  renderSheetHead(kind, name);
  // ラベル列の見出しに札のアイコン（自動で選んだ列は薄く。式のラベルなら札は出さない）
  { const { set, cols } = sheetLabel();
    for (const lc of state.source.columns.filter((x) => cols.includes(x.name))) { const own = !!set?.includes(lc.name); lc.badges = [...(lc.badges || []).filter((b) => !b.cls?.startsWith('label')), { icon: 'label', cls: own ? 'label' : 'label auto', title: own ? tr('ラベル列') : tr('ラベル列（自動）') }]; } }
  state.grid = new Grid($('grid-host'), state.source, gridHooks(kind));
  if (carryDraft && carryDraft.values.length === state.source.columns.length) state.grid.draft = carryDraft;
  await state.grid.reload({ keepSelection: false });
  const grid = state.grid;
  const placed = fromUrl?.sel ? await applySelection(fromUrl.sel) : false;
  if (state.grid !== grid) return; // 当てている間に別のシートへ移った
  if (fromUrl?.sel && !placed) toast(fromUrl.sel.card ? tr('リンクのカードの行が見つかりませんでした（消えたか、絞り込みで隠れています）') : tr('リンクの選択範囲が見つかりませんでした（消えたか、絞り込みで隠れています）'));
  // カードへのリンク：シートの設定をカードに変える（自分で「カード」に切り替えたのと同じ）
  if (placed && fromUrl.sel.card && view.mode !== 'gallery') {
    if (state.manual && !state.manual.ready) state.manual.initial = projectSnap(); // 開いている途中なら、変える前の設定と比べて未保存の印を付ける
    view.mode = 'gallery';
    saveView(key);
  }
  if (!placed) {
    if (view.pos) state.grid.setPos(view.pos);
    // スマホは開いた直後は何も選ばない（スプレッドシートと同じ）
    if (phone.matches) await state.grid.deselect(); else state.grid.focus();
  } else if (!phone.matches) state.grid.focus();
  if (state.urlView) state.urlView.sig = selSig(state.grid);
  state.rangeReady = true;
  if (view.mode === 'gallery') await openGallery();
  if (state.grid !== grid) return; // グループの表を読む間に別のシートへ移った
  if (state.gallery && state.detailOpen) await openDetail({ focus: false });
  else $('detail').hidden = true;
  updateModeBtns();
  setUrl();
  updatePanel();
}

// ---------- フォーム（1行を1枚のカードで見る） ----------
/** 選んでいる範囲が1つの行に収まっているか（セル1つ・同じ行の範囲・行1つ。列やすべての選択、新しい行は除く） */
function oneRowSelected(g) {
  return !!g && !g.none && !g.colSelect && g.cur.r === g.ext.r && g.cur.r >= 0 && g.cur.r < g.rowCount;
}

/** カードの一覧が並べている表：グループにしていればグループの表（state.groups）、ほかはシートの表 */
const listGrid = () => state.groups ?? state.grid;

/**
 * グループにしたシートの、グループごとの行の表（見えないところに置く Grid）。グループにしていなければ null。
 * シートの表を読み直すたびに読み直す（gridHooks の onReload）
 */
function newGroupGrid() {
  if (!state.grid.groupN) return null;
  return new Grid(el('div'), new GroupSource(state.source), {
    onSelect: () => { state.gallery?.render().then(() => state.gallery?.reveal()); state.detail?.render(); },
    onError: (e) => toast(friendlyError(e.message), 'error'), onUndo: doUndo, onRedo: doRedo, trusted: trustedDb,
  });
}

/** グループの表を読み直す。開いているグループのカードのグループを追い、一覧とグループのカードの中の行を描き直す */
async function reloadGroups() {
  const gg = state.groups;
  if (!gg) return;
  const moved = await reloadKeeping(gg, state.detail);
  if (gg !== state.groups) return;
  state.detail?.refreshRelated();
  await state.gallery?.render();
  if (moved) state.gallery?.reveal();
}

async function openGallery() {
  const grid = state.grid;
  // 選んでいる範囲（リンクの range・表で選んでいた所）が1行に収まっていれば、その行のカードを開く。そうでなければカードの一覧
  let one = oneRowSelected(grid);
  // グループにしていれば、グループを1枚ずつのカードにして並べる（押すとグループのカード）。1行を選んでいれば、その行のグループを開く
  state.groups = newGroupGrid();
  if (state.groups) {
    const gg = state.groups, a = grid.aggN, row = one ? grid.rowAt(grid.cur.r) : null;
    await gg.reload({ keepSelection: false, keep: row ? Object.fromEntries(gg.source.keyNames.map((n, i) => [n, row.values[a + i]])) : null });
    if (!row) await gg.deselect(); // 選んでいなければ、どのグループも選ばない（押したグループを開く）
    if (state.grid !== grid) return;
    one = !gg.none;
  }
  state.detailOpen = one;
  if (!phone.matches) state.expanded = !one;
  state.gallery = new GalleryView($('grid-host'), listGrid(), {
    labelColumn: sheetLabel().col,
    ...(state.groups ? { design: 'group', onAdd: null, countText: (n) => tr('{0} グループ', [n]) } : {}),
    beforeMove: detailCanLeave,
    onOpen: () => { state.detailOpen = true; openDetail(); },
    onExpand: expandList,
    // カードの「›」：その行（グループ）を開いて、外部キーの参照先を重ねる
    onRef: async (r, c) => {
      const g = listGrid(), row = g.rowAt(r);
      if (!row) return;
      if (r !== g.cur.r && !(await detailCanLeave())) return;
      g.moveTo(r, g.rowCol);
      state.detailOpen = true;
      await openDetail({ focus: false });
      await openRef(0, g.cols[c].fk, row.values[c]);
    },
  });
  document.body.classList.remove('has-sel'); // カードの一覧では下はシートのタブ
  applyExpanded();
  state.gallery.render().then(() => state.gallery?.reveal());
  if (!phone.matches) state.gallery.focus();
}

/** カード（右側のパネル）を開く。カードの一覧でカードを開いたときに、選んでいる行（グループにしていればグループ）を見せる */
async function openDetail({ focus = true } = {}) {
  const g = state.grid, groups = state.groups;
  if (!g) return;
  if (g.editing) await g.commitEdit({ move: null });
  if (!state.detail) {
    // カードはページの重ね：0 枚目がシートの行（かグループ）、その先は外部キーからたどった参照先（state.refs）
    const base = el('div.detail-page');
    $('detail').replaceChildren(el('div#detail-tabs.detail-tabs'), el('div#detail-pages.detail-pages', base));
    state.refs = [];
    state.activePage = 0;
    state.relCache = null; // 表の作りが変わっているかもしれないので、開くたびに調べ直す
    // グループのカード：キーの列を欄にして、その下にグループの中の行。キーはまとめて書き換える（行の追加・削除はしない）
    const own = groups ? {
      ...formHooks(null, () => ({ grid: groups, source: groups.source, detail: state.detail })),
      renderRelated: renderGroupRows,
      confirmSave: (row) => confirmDialog({ title: tr('{0} 行を書き換えます', [row.n]), body: tr('グループ「{0}」の行を、まとめて書き換えます。', [row.title]), okLabel: tr('書き換える') }),
    } : {
      ...formHooks(null),
      labelColumn: sheetLabel().col,
      deleteRow: state.key?.[0] === 't' || (state.source?.editable && state.source?.ops?.delete) ? async () => {
        // カードの行を消す。消したらカードを閉じて一覧に戻る（次の行を出すと、続けて消したと気づきにくい）
        if (await deleteRows([state.detail.row])) toggleDetail(false);
      } : null,
      // 欄を選んだら、表の選択をそのセルへ（ツールバーの書式がその欄に効く）
      onFieldSelect: (r, c) => { if (g.none || g.cur.r !== r || g.cur.c !== c || g.colSelect) g.moveTo(r, c, false, { snap: false }); },
      onFieldMenu: (c, anchor) => headerMenu(c, anchor),
      onLink: () => shareDialog({ card: cardParams(state.detail) }),
    };
    state.detail = new FormView(base, listGrid(), {
      ...own,
      sheetName: state.key?.slice(2) ?? '',
      onClose: () => toggleDetail(false),
      // シートの行を移る前に、参照先のページの未保存も確かめる。移ったら参照先は閉じる
      beforeMove: () => refsCanLeave(0),
      onRowChange: () => dropRefs(0),
      // 書いた行が分からない・見つからない：別の行を見せずに一覧へ戻る
      onSavedUnknown: () => { toggleDetail(false); toast(tr('保存しました。保存した行が見つからないため、一覧に戻ります'), 'info', 6000); },
    });
  }
  $('detail').hidden = false;
  renderDetailTabs();
  applyExpanded();
  await state.detail?.render();
  if (focus) state.detail?.focus();
  updateModeBtns();
}

/** カードのページ（シートの行・参照先・Related）に共通の hooks。page が null ならシートの行（ctx を渡せば、値を選ぶ・BLOB の操作はその表で） */
function formHooks(page, ctx = () => (page ? { grid: page.grid, source: page.source, detail: page.form } : sheetCtx())) {
  return {
    pick: (r, c, anchor) => valuePicker(r, c, anchor, ctx()),
    blobMenu: (r, c, anchor) => blobMenu(r, c, anchor, ctx()),
    viewBlob: (r, c) => viewBlob(r, c, ctx()),
    // 広げた表示（PC だけ）：カードをシートの幅いっぱいに出す
    expanded: () => !!state.expanded && !phone.matches,
    onExpand: (on) => setExpanded(on),
    onError: (e) => toast(friendlyError(e.message), 'error'),
    onUndo: doUndo,
    onRedo: doRedo,
    // 外部キーの「›」：参照先の行の show を、このページの次に重ねる
    onRef: (fk, value) => openRef(pageIndex(page), fk, value),
    // 広げた表示のタイトル：テーブル名 > たどってきた行 > …（押すとそのページへ戻る）
    crumbs: () => detailCrumbs(pageIndex(page)),
    // この行を外部キーで指している行（Related）のカード
    renderRelated: (form, box) => renderRelated(form, box, pageIndex(page)),
    // 書き込んだら、開いているページの Related を読み直す
    onChanged: () => refreshPages(),
  };
}

const pageIndex = (page) => (page ? state.refs.indexOf(page) + 1 : 0);
const detailPages = () => [{ form: state.detail }, ...(state.refs || [])];
/** シートの表の行を出しているカード（ふつうは 0 枚目。グループにしていれば、グループのカードから開いた行のページ） */
const sheetRowForm = () => detailPages().find((p) => p.form?.grid === state.grid)?.form;
const pageLabel = (page) => (page.label ? page.label() : page.form.rowLabel());

/** 列名を変えたとき、入力の補助の設定を新しい列名へ付け替える */
function renameInput(key, from, to) {
  const x = project.readInputs(state.dbName, key);
  if (!(from in x)) return;
  x[to] = x[from];
  delete x[from];
  project.writeInputs(state.dbName, key, x);
}

/** 効かなくなった入力の補助の設定（型や CHECK を変えた列のもの）を消して、自動に戻す */
function dropBadInputs(key, source) {
  if (!source.badInputs?.length) return;
  const x = project.readInputs(state.dbName, key);
  for (const c of source.badInputs) delete x[c];
  project.writeInputs(state.dbName, key, x);
}

/**
 * 表 table の Source（ラベル列と保護つき）。except はラベルを自動で決めるときに避ける列（名前か、その配列）。
 * 避けるとラベルの列が1本も残らないなら、避けずに選ぶ（題名が空になるより、同じ値が並ぶほうがよい）
 */
async function tableSourceFor(table, view, except) {
  const model = await readTable(table);
  const source = new TableSource(state.dbName, model, view, await labelColumns(model.fks), project.readInputs(state.dbName, 't:' + table));
  // ラベルが列でなければ（式か、主キーをつなぐもの）、カードの題名はその式の値（式がエラーなら labelOf が自動にする）
  const cache = new Map();
  source.label = await labelOf(db, state.dbName, table, except, cache);
  if (!source.label && except) {
    except = undefined;
    source.label = await labelOf(db, state.dbName, table, except, cache);
  }
  if (source.label?.cols?.length === 1) source.label.col = source.label.cols[0];
  if (source.label && !source.label.col) source.titleSql = await labelExpr(db, state.dbName, table, source.t, except, { cache });
  dropBadInputs('t:' + table, source);
  const prots = readProtections(model);
  source.protect = protectionChecker(source.model, prots);
  if (prots.some((x) => x.kind === 'sheet')) source.editable = false;
  return source;
}

/** source を見えないところに置く Grid にして、page に grid・source・gridHost・labelColumn（式のラベルなら null）を入れる */
async function hiddenGrid(page, source, onSelect) {
  const labelColumn = source.label?.col ?? null;
  page.source = source;
  page.gridHost = el('div.ref-grid', { hidden: true });
  page.grid = new Grid(page.gridHost, source, { onSelect, onError: (e) => toast(friendlyError(e.message), 'error'), onUndo: doUndo, onRedo: doRedo, trusted: trustedDb });
  await page.grid.reload({ keepSelection: false });
  page.labelColumn = labelColumn;
  return page;
}

/**
 * 表 table を、列の組 cols = 値の組 values で絞り込んだ表（見えないところに置く Grid）を作る。
 * cols はどの行も同じ値なので、自動のラベルでは避ける
 */
async function filteredGrid(page, table, cols, values, onSelect) {
  const filters = cols.map((col, k) => ({ col, op: 'eq', value: String(values[k]) }));
  const source = await tableSourceFor(table, { sorts: [], filters }, cols);
  return hiddenGrid(page, source, onSelect);
}

/** Related の行の表：rel.table を rel.cols = values で絞り込む。中間テーブル越し（rel.via）なら、その先の表を中間テーブルで絞り込む */
async function relatedGrid(page, rel, values, onSelect) {
  const v = rel.via;
  if (!v) return filteredGrid(page, rel.table, rel.cols, values, onSelect);
  const source = await tableSourceFor(v.table, { sorts: [], filters: [], via: { table: rel.table, cols: rel.cols, toCols: v.cols, refCols: v.refCols, values } });
  return hiddenGrid(page, source, onSelect);
}

/** ページを重ねる（from より後ろのページは閉じる）。build(page) でページの中身を作る */
async function pushPage(from, page, build) {
  if (!state.detail) return false;
  if (!(await refsCanLeave(from))) return false;
  dropRefs(from);
  try {
    page.host = el('div.detail-page');
    if (!(await build(page))) { page.host.remove(); page.gridHost?.remove(); return false; }
    $('detail-pages').append(...[page.host, page.gridHost].filter(Boolean)); // シートの表の行のページ（openGroupRow）は表を持たない
    state.refs.push(page);
    await page.form?.render();
    page.gallery?.render();
    showPage(state.refs.length);
    (page.form || page.gallery)?.focus();
    return true;
  } catch (e) { toast(friendlyError(e.message), 'error'); page.host?.remove(); page.gridHost?.remove(); return false; }
}

/** 行のページ：絞り込んだ表の r 行目（r が newRowIndex なら新しい行）をカードで見せる */
function rowPageForm(page, r, extra = {}) {
  const g = page.grid;
  if (r === g.newRowIndex) g.openDraft();
  g.cur = { r, c: 0 }; g.ext = { r, c: 0 };
  page.form = new FormView(page.host, g, {
    ...formHooks(page),
    labelColumn: page.labelColumn,
    sheetName: page.table,
    steps: false,
    deleteRow: page.source.editable && page.source.ops?.delete !== false ? () => deleteRefRow(page) : null,
    onClose: () => closePage(pageIndex(page)),
    ...extra,
  });
}

/** 外部キーからたどった参照先の行を、ページ from の次に開く */
async function openRef(from, fk, value) {
  if (value == null) return;
  const page = { table: fk.table };
  await pushPage(from, page, async () => {
    await filteredGrid(page, fk.table, [fk.refCol], [value], () => page.form?.render());
    if (!page.grid.rowCount) { toast(tr('参照先の行が見つかりません（{0}.{1} = {2}）', [fk.table, fk.refCol, value])); return false; }
    rowPageForm(page, 0);
    return true;
  });
}

/** Related の行（relatedGrid の r 行目）の show を、ページ from の次に開く */
async function openRelatedRow(from, rel, values, r) {
  const page = { table: relTable(rel) };
  await pushPage(from, page, async () => {
    await relatedGrid(page, rel, values, () => page.form?.render());
    if (r >= page.grid.rowCount) return false;
    rowPageForm(page, r);
    return true;
  });
}

/** グループのカードの中の行（シートの表の r 行目）のカードを、グループのカードの次に開く */
async function openGroupRow(r) {
  const page = { table: state.key.slice(2), grid: state.grid, source: state.source, labelColumn: sheetLabel().col };
  await pushPage(0, page, async () => { rowPageForm(page, r); return true; });
}

/**
 * グループのカードの「関連」の代わり：グループの中の行を、has many と同じ形でラベルを1行ずつ並べる。押すとその行のカード。
 * 行はシートの表のグループの並びのまま（グループの先頭 row.start から row.n 行）。ラベルはシートのラベル（グループのキーの列は除いてある）
 */
async function renderGroupRows(form, box) {
  const token = (box._token = (box._token || 0) + 1);
  const grp = form.row, g = state.grid;
  if (!grp) { box.replaceChildren(); return; }
  // 読み直しの途中で表とずれていれば、無い行（null）は飛ばす（読み直し終えると描き直す）
  const rows = ((grp.n && await g.rowsBetween(grp.start, grp.start + grp.n - 1)) || []).filter(Boolean);
  if (box._token !== token) return;
  const lc = g.cols.findIndex((x) => x.name === sheetLabel().col);
  // 行は位置で開くので、押したときに表が読み直されていたら（並びが変わったかもしれない）開かずに描き直す
  const open = (r, k) => (g.rowAt(grp.start + k) === r ? openGroupRow(grp.start + k) : form.refreshRelated());
  const list = el('div.rel-list', rows.map((r, k) => el('button.form-value.rel-row', { on: { click: () => open(r, k) } },
    rowTitle(r, lc) ?? tr('{0} 行目', [k + 1]))));
  box.replaceChildren(el('div.rel-fields', el('div.form-field.rel-many',
    el('div.form-label.rel-label', el('span.form-name', state.key.slice(2)), el('span.rel-count', String(grp.n))), list)));
}

/** Related の「Add」：rel.table の新しい行を、外部キーの列の組 rel.cols = values を入れた状態で edit で開く。保存かやめるで元のページへ */
async function openRelatedAdd(from, rel, values) {
  const page = { table: rel.table };
  await pushPage(from, page, async () => {
    await filteredGrid(page, rel.table, rel.cols, values, () => page.form?.render());
    if (!page.grid.canInsert) { toast(tr('このビューには行を追加できません')); return false; }
    const g = page.grid;
    g.openDraft();
    rel.cols.forEach((col, k) => g.draftSet(g.cols.findIndex((c) => c.name === col), formText(values[k])));
    const back = async () => { dropRefs(pageIndex(page) - 1); await refreshPages(); };
    rowPageForm(page, g.newRowIndex, { onSavedNew: back, onCancelNew: back, onClose: back });
    return true;
  });
}

/** Related の「Expand」：relatedGrid の行を全部、縦のリストで見せる */
async function openRelatedList(from, rel, values) {
  const page = { table: relTable(rel), label: () => relTitle(rel) };
  await pushPage(from, page, async () => {
    await relatedGrid(page, rel, values, () => page.gallery?.render());
    page.titleEl = el('span.form-title');
    const close = el('button.btn.sm.form-close', { title: tr('閉じる'), 'aria-label': tr('閉じる'), on: { click: () => closePage(pageIndex(page)) } },
      el('span.fc-pc', '✕'), el('span.fc-sp', icon('back')));
    page.host.append(el('div.form-nav.is-show.rel-list-nav', close, page.titleEl, el('span.grow')));
    const listHost = el('div.rel-list-host');
    page.host.append(listHost);
    page.gallery = new GalleryView(listHost, page.grid, {
      embedded: true,
      labelColumn: page.labelColumn,
      hideColumns: rel.via ? [] : rel.cols, // 自分を指している外部キーの列は出さない
      onAdd: await relAddAction(pageIndex(page), rel, values, page.grid),
      addButton: rel.via ? { label: tr('編集'), title: tr('編集'), icon: '✎' } : undefined,
      onOpen: (r) => openRelatedRow(pageIndex(page), rel, values, r),
    });
    page.updateTitle = () => fillTitle(page.titleEl, state.expanded && !phone.matches ? detailCrumbs(pageIndex(page)) : null, relTitle(rel));
    return true;
  });
}

/** Related の「Add」の動き（できなければ null）：中間テーブル越しなら関連づける相手を選び、ほかは新しい行を作る */
async function relAddAction(from, rel, values, grid) {
  if (rel.via) { const j = await junctionSource(rel); return j.editable ? (anchor) => linkPicker(anchor, rel, values, j) : null; }
  return grid.canInsert ? () => openRelatedAdd(from, rel, values) : null;
}

/** 中間テーブル rel.table の Source（書けるか・相手のラベルの式を見る） */
const junctionSource = (rel) => tableSourceFor(rel.table, { sorts: [], filters: [] });

/**
 * 中間テーブル rel.table の行（列の組 rel.cols = values）を、want（相手のキーの組 → { vals, on }）のとおりに足す・消す。
 * 足すのは1つの INSERT、消すのは1つの DELETE にまとめ、1回の操作として元に戻せる（元に戻してもカードの表に留まる）
 */
async function saveLinks(rel, values, want) {
  const t = q(rel.table), mine = rel.cols, theirs = rel.via.cols;
  const list = [...want.values()];
  const adds = list.filter((x) => x.on).map((x) => x.vals), dels = list.filter((x) => !x.on).map((x) => x.vals);
  const marks = (n) => `(${Array(n).fill('?').join(', ')})`;
  const stmts = [
    adds.length && {
      sql: `INSERT INTO ${t} (${[...mine, ...theirs].map(q).join(', ')}) VALUES ${adds.map(() => marks(mine.length + theirs.length)).join(', ')}`,
      bind: adds.flatMap((b) => [...values, ...b]),
    },
    dels.length && {
      sql: `DELETE FROM ${t} WHERE ${mine.map((c) => `${q(c)} = ?`).join(' AND ')} AND (${theirs.map(q).join(', ')}) IN (VALUES ${dels.map(() => marks(theirs.length)).join(', ')})`,
      bind: [...values, ...dels.flat()],
    },
  ].filter(Boolean);
  if (!stmts.length) return false;
  pushChanges(tr('「{0}」の{1}', [rel.table, tr('関連の変更')]), state.key, await db.batchTracked(stmts));
  return true;
}

/** 閉じたチェックリストの書き込み（終わるまで、次に開いたチェックリストは読まずに待つ） */
let linkSaving = null;

/**
 * 中間テーブル越しの Related の「編集」：相手（rel.via.table の行）のチェックリスト。
 * 関連づいている相手に ✓ が付き、押すたびに付け外しする。書き込むのは閉じたとき（saveLinks。Esc なら書かない）。
 * j は中間テーブルの Source（相手のラベルの式を引く）
 */
function linkPicker(anchor, rel, values, j) {
  const v = rel.via, refs = v.refCols.map((rc) => `__l0.${q(rc)}`), n = refs.length;
  // ラベルは組の最初の列に付いている（labelColumns）
  const labelX = j.labelCols.get(v.cols[0]);
  // ?1 は検索の言葉、?2 からが今の行の値の組
  const mine = rel.cols.map((c, k) => `${q(c)} = ?${k + 2}`);
  const linked = `EXISTS (SELECT 1 FROM ${q(rel.table)} WHERE ${[...mine, ...v.cols.map((c, k) => `${q(c)} = ${refs[k]}`)].join(' AND ')})`;
  const want = new Map(); // 相手のキーの組（JSON）→ { vals, on }：関連づけるか（今の DB と違うものだけ）
  const id = (vals) => JSON.stringify(vals);
  searchPopover(anchor, {
    title: tr('{0} を関連づける', [v.table]),
    placeholder: tr('{0} を検索', [v.table]),
    load: async (s) => {
      await linkSaving; // 前に閉じたチェックリストの書き込みが済んでから読む
      const conds = [...refs.map((x) => `CAST(${x} AS TEXT) LIKE ?1`), ...(labelX ? [`(${labelX}) LIKE ?1`] : [])];
      const where = s ? ` WHERE ${conds.join(' OR ')}` : '';
      // 関連づいている相手を先に並べる（100 件で切っても、外したい相手が見える）
      const order = [`${n + 2} DESC`, ...refs.map((_, k) => String(k + 1))].join(', ');
      const res = await db.query(`SELECT ${refs.join(', ')}, ${labelX ?? 'NULL'}, ${linked} FROM ${q(v.table)} AS __l0${where} ORDER BY ${order} LIMIT 100`, [`%${s}%`, ...values]);
      return res.rows.map((row) => {
        const vals = row.slice(0, n), on = !!row[n + 1];
        return { vals, label: row[n], linked: on, done: want.get(id(vals))?.on ?? on };
      });
    },
    choose: (it) => {
      it.done = !it.done;
      if (it.done === it.linked) want.delete(id(it.vals)); else want.set(id(it.vals), { vals: it.vals, on: it.done });
    },
    // Esc で閉じたら取り消し、それ以外（外を押す・別のポップオーバーを開く）で閉じたら確定
    onClose: ({ cancel }) => {
      if (cancel) return;
      linkSaving = (async () => {
        try {
          if (await saveLinks(rel, values, want)) toast(tr('関連を変更しました（{0}Z で元に戻せます）', [MOD]));
          await refreshPages();
        } catch (e) { toast(friendlyError(e.message), 'error'); }
      })();
    },
  });
}

/** 参照先・Related の行を削除し、そのページを閉じる */
async function deleteRefRow(page) {
  const row = page.form.row;
  if (!row) return;
  try {
    await page.source.deleteRows([row]);
    toast(tr('{0} 行を削除しました（{1}Z で元に戻せます）', [1, MOD]));
    dropRefs(pageIndex(page) - 1);
    await state.grid?.reload();
    await refreshPages();
  } catch (e) { toast(friendlyError(e.message), 'error'); }
}

/** 書き込んだあと：参照先・Related の表を読み直し、開いているページの Related を描き直す */
async function refreshPages() {
  // シートの表も読み直す（Related の Add・削除はシートの表そのものの行のこともある。グループの表も続けて読み直す）
  // カードの行を見分け方で追う：並びが変わったら新しい位置を選んで見せる。絞り込みで一覧から外れたら選択を外す（カードはその行を出し続ける）
  const g = state.grid;
  const moved = g && await reloadKeeping(g, sheetRowForm());
  if (moved) g.ensureVisible();
  await state.gallery?.render();
  if (moved) state.gallery?.reveal();
  for (const page of state.refs || []) {
    if (page.grid === g) continue; // シートの表は読み直した
    await reloadKeeping(page.grid, page.form); page.gallery?.render();
  }
  for (const page of detailPages()) page.form?.refreshRelated();
}

/** 表 g を読み直し、カード form が出している行を見分け方で選び直す（form.js の pick を参照）。選択を移したら true */
function reloadKeeping(g, form) {
  const row = form?.row;
  return g.reload({ keep: row && g.source.identOf?.(row) });
}

/** 元に戻す・やり直すのあと：参照先・Related の表と、開いているページの Related を読み直す */
async function refreshDetailAfterUndo() {
  if (!state.detail) return;
  // シートの表は showUndone が読み直す
  for (const page of state.refs || []) if (page.grid !== state.grid) { await page.grid.reload(); page.gallery?.render(); }
  for (const page of detailPages()) page.form?.refreshRelated();
}

// ---------- Related：この行を外部キーで指している行 ----------
/**
 * 表 t の外部キーを、宣言の順に列の組で：[{ table（参照先）, cols（t の列）, refCols（参照先の列） }]。
 * 組にまとめるのと参照先の列を主キーで補うのは readTable に任せ、補えなかったもの（参照先の表が無いなど）は除く
 */
async function fkGroups(t) {
  return (await readTable(t)).fks.filter((f) => f.refCols.length === f.cols.length && f.refCols.every(Boolean));
}

/** 列の組 a と b が同じか（順も同じ） */
const sameCols = (a, b) => a.length === b.length && a.every((x, k) => x === b[k]);
/** 関連の列の組の見せ方（年度・科目コード） */
const colsText = (cols) => cols.join('・');

/**
 * 表 table を外部キー（列の組）で指している関係の一覧：[{ table, cols, refCols, one, via, dup }]（DB を開いている間はキャッシュ）。
 * cols は指している表の列、refCols は table の列（1列の外部キーは長さ1の組）。
 * table が純粋な中間テーブルなら、via にその先の表 { table, cols, refCols } を入れる（junctionVia）
 */
async function relationsTo(table) {
  state.relCache ??= new Map();
  if (state.relCache.has(table)) return state.relCache.get(table);
  const names = (await db.query(`SELECT DISTINCT m.name FROM sqlite_master m, pragma_foreign_key_list(m.name) f
    WHERE m.type = 'table' AND f."table" = ?1 COLLATE NOCASE ORDER BY m.name`, [table])).rows.map(([t]) => t);
  const rels = [];
  for (const t of names) {
    const fks = await fkGroups(t);
    for (const fk of fks) {
      if (fk.table.toLowerCase() !== table.toLowerCase()) continue;
      const one = await isUniqueCols(t, fk.cols);
      rels.push({ table: t, cols: fk.cols, refCols: fk.refCols, one, via: one ? null : await junctionVia(t, fk, fks) });
    }
  }
  for (const r of rels) r.dup = rels.filter((x) => x.table === r.table).length > 1;
  state.relCache.set(table, rels);
  return rels;
}

/**
 * 表 t が純粋な多対多の中間テーブル（外部キーがちょうど2本で、2本が列を分け合わず、
 * ほかの列は1列だけの主キーのほかに無い）なら、fk でない方の外部キー { table, cols（t の列）, refCols（行き先の列） }。
 * そうでなければ null。fks は t の外部キーすべて（fkGroups）
 */
async function junctionVia(t, fk, fks) {
  try {
    if (fks.length !== 2) return null;
    const other = fks.find((f) => f !== fk);
    if (other.cols.some((c) => fk.cols.includes(c))) return null; // 列を分け合う2本は、付け外しの値が決まらない
    const cols = (await db.query('SELECT name, pk FROM pragma_table_xinfo(?)', [t])).rows;
    const rest = cols.map((c) => c[0]).filter((name) => !fk.cols.includes(name) && !other.cols.includes(name));
    const pk = cols.filter((c) => c[1]).map((c) => c[0]);
    // ほかに許すのは1列だけの主キー（id）。並び順・役割のような列があれば、中間テーブルそのものを出す
    if (rest.length && !(rest.length === 1 && pk.length === 1 && pk[0] === rest[0])) return null;
    return other;
  } catch { return null; }
}

/**
 * 列の組 cols が表 t の中で一意か（has one の見分け）：その列ちょうど（順は問わない）の UNIQUE（制約・一意のインデックス）か主キー。
 * 条件付き（WHERE 付き）の一意インデックスは一意と言い切れないので数えない
 */
async function isUniqueCols(t, cols) {
  const same = (names) => names.length === cols.length && names.every((x) => cols.includes(x));
  try {
    const pk = (await db.query('SELECT name FROM pragma_table_info(?) WHERE pk > 0', [t])).rows;
    if (same(pk.map(([x]) => x))) return true;
    const idx = (await db.query('SELECT name FROM pragma_index_list(?) WHERE "unique" = 1 AND partial = 0', [t])).rows;
    for (const [name] of idx) {
      const ic = (await db.query('SELECT name FROM pragma_index_info(?)', [name])).rows;
      if (same(ic.map(([x]) => x))) return true;
    }
  } catch { /* 調べられなければ has many として扱う */ }
  return false;
}

/** Related に出す行の表（中間テーブル越しなら、その先の表） */
const relTable = (rel) => rel.via?.table ?? rel.table;
/**
 * 見出しに添える言葉：中間テーブル越しなら経由した表、同じ表から複数の関係があるときはどの列で指しているか。
 * 同じ表どうしをつなぐ中間テーブル（親子など）は、並べる相手の側の列を添える（「親子.子」なら子が並ぶ）
 */
const relNote = (rel) => {
  let by = rel.dup ? (rel.via ? `${rel.table}.${colsText(rel.via.cols)}` : colsText(rel.cols)) : null;
  // ビュー・クエリの関連は、どの列から出発したかも添える（作者ID と 監修者ID から同じ表が並ぶとき）
  if (by && rel.from) by = `${colsText(rel.from)} → ${by}`;
  return rel.via ? tr('{0} 経由', [by ?? rel.table]) : by;
};
const relTitle = (rel) => (relNote(rel) ? tr('{0}（{1}）', [relTable(rel), relNote(rel)]) : relTable(rel));
/** カード・欄の見出し：表の名前の横に relNote を薄く添える */
const relTitleEl = (rel) => (relNote(rel) ? [relTable(rel), el('span.rel-via', relNote(rel))] : [relTable(rel)]);

/**
 * 関連の設定に書く列の組：1列なら列の名前そのもの、組なら名前の配列（1列の書き方は前の版のまま）。
 * 読むときは idToCols で配列に戻す
 */
const colsToId = (cols) => (cols.length === 1 ? cols[0] : cols);
const idToCols = (x) => (Array.isArray(x) ? x : [x]);
/** テーブルの隠す関連の [表, 列] が rel のものか */
const sameRel = ([t, c], rel) => t === rel.table && sameCols(idToCols(c), rel.cols);

// ---------- ビュー・クエリの Related：列の出どころ（元の表の列）を指している行 ----------
/**
 * ビュー・クエリの関連の候補。出どころ（自動でたどれた元の列か、ビューならシートの relOrigins で教えた元の列）のある列から、
 * その元の列を外部キーで指している関係を並べる。複合外部キーは、参照先の列の組すべてがビュー・クエリの列に出ているときだけ。
 * 各候補は relationsTo の関係に from（ビュー・クエリの列の組。refCols と同じ順）・
 * on0（最初から有効か）を足したもの。最初から有効にしないのは、ビュー・クエリの中の表に戻ってくる関連
 * （相手の表、中間テーブル越しなら経由か行き先が、FROM にある。元の表そのものは数えない）。
 * Source ごとに覚え、教えた出どころが変われば調べ直す
 */
function originRelations(source) {
  const taught = (source instanceof ViewSource && viewOf('v:' + source.name).relOrigins) || [];
  const sig = JSON.stringify(taught);
  if (source.relations && source.relationsSig === sig) return source.relations;
  source.relationsSig = sig;
  source.relations = (async () => {
    const from = await source.fromTables();
    const same = (a, b) => a.toLowerCase() === b.toLowerCase();
    // 出どころのある列 [ビュー・クエリの列, 元の表, 元の列]（列の順）
    const origins = [];
    for (const c of source.columns) {
      if (c.agg) continue;
      const t = taught.find(([vc]) => vc === c.name);
      const o = c.origin ?? (t ? { table: t[1], column: t[2] } : null);
      if (o) origins.push([c.name, o.table, o.column]);
    }
    const out = [], seen = [];
    for (const [, table] of origins) {
      if (seen.some((x) => same(x, table))) continue;
      seen.push(table);
      const inFrom = (x) => !same(x, table) && from.some((y) => same(y, x));
      // 元の表の列 → それが出ている列（同じ元の列が2つ出ていれば先の方）
      const outCol = (col) => origins.find(([, t, oc]) => same(t, table) && same(oc, col))?.[0];
      for (const rel of await relationsTo(table).catch(() => [])) {
        const fromCols = rel.refCols.map(outCol);
        if (!fromCols.every(Boolean)) continue;
        const back = inFrom(rel.table) || (!!rel.via && inFrom(rel.via.table));
        out.push({ ...rel, from: fromCols, on0: !back });
      }
    }
    // 出発する列（組なら最初の列）の順に並べる
    const pos = (r) => origins.findIndex(([vc]) => vc === r.from[0]);
    out.sort((a, b) => pos(a) - pos(b));
    // 見出しで見分けが要るか：同じ表が2つ以上並ぶとき
    for (const r of out) r.dup = out.filter((x) => relTable(x) === relTable(r)).length > 1;
    return out;
  })();
  return source.relations;
}

/** 外部キーで指されている元の列 [表, 列] の一覧（出どころを教えるときの選択肢） */
async function fkTargets() {
  const names = (await db.query("SELECT name FROM sqlite_master WHERE type = 'table'")).rows.map(([t]) => t);
  const out = new Map();
  for (const t of names) {
    for (const fk of await fkGroups(t).catch(() => [])) for (const col of fk.refCols) out.set(`${fk.table}\u0000${col}`, [fk.table, col]);
  }
  const cmp = (a, b) => (a < b ? -1 : a > b ? 1 : 0);
  return [...out.values()].sort((a, b) => cmp(a[0], b[0]) || cmp(a[1], b[1]));
}

/** ビュー・クエリの関連 rel を設定に書く形 [ビュー・クエリの列, 表, 列] */
const viewRelId = (rel) => [colsToId(rel.from), rel.table, colsToId(rel.cols)];
/** ビュー・クエリの関連の設定の [ビュー・クエリの列, 表, 列] が rel のものか */
const sameViewRel = ([vc, t, c], rel) => sameCols(idToCols(vc), rel.from) && t === rel.table && sameCols(idToCols(c), rel.cols);
/** 関連 rel がビューにあるか（最初の状態から、設計パネルの「カードの関連」で外したもの・足したものを引き足す） */
const viewRelOn = (v, rel) => (rel.on0
  ? !(v.hiddenRelations || []).some((r) => r.length === 3 && sameViewRel(r, rel))
  : (v.shownRelations || []).some((r) => sameViewRel(r, rel)));

/**
 * シートにある関連（カードに出せるもの）。テーブルは外部キーで指している関係の全部、ビューは設計パネルの「カードの関連」で
 * 選んだもの、クエリは自動で見つかったもののうち最初から有効なもの（設定は無い）。このうちどれを表示するかは relHiding
 */
async function sheetRelations(src) {
  if (!(src instanceof QuerySource)) return src.model ? relationsTo(src.model.name) : [];
  const v = src instanceof ViewSource ? viewOf('v:' + src.name) : {};
  return (await originRelations(src)).filter((rel) => viewRelOn(v, rel));
}

/**
 * シートの「列の表示と集計」で隠した関連の覚え方：field はシートの設定の名前、id(rel) は書く形、same(r, rel) は r が rel のものか。
 * ビューの hiddenRelations は「ビューにその関連があるか」（設計パネル）の設定なので、表示の設定は別に持つ
 */
const relHiding = (key) => (key[0] === 't'
  ? { field: 'hiddenRelations', id: (rel) => [rel.table, colsToId(rel.cols)], same: sameRel }
  : { field: 'cardHiddenRelations', id: viewRelId, same: sameViewRel });

/** カード form（ページ i）の Related のカードを box に描く */
async function renderRelated(form, box, i) {
  box._cleanup?.();
  const token = (box._token = (box._token || 0) + 1);
  const g = form.grid, row = form.row, src = g.source, model = src.model;
  if (!row || (!model && !(src instanceof QuerySource))) { box.replaceChildren(); return; }
  // シートの「列の表示と集計」で隠した関連は出さない（参照先・Expand から開いたカードも、その表のシートの設定に従う）。
  // クエリのカードは、開いているクエリのシートからだけ開く
  const key = src instanceof ViewSource ? 'v:' + src.name : model ? 't:' + model.name : state.key;
  const { field, same } = relHiding(key), hiddenRels = viewOf(key)[field] || [];
  let rels;
  try { rels = (await sheetRelations(src)).filter((rel) => !hiddenRels.some((r) => same(r, rel))); } catch { rels = []; }
  const hosts = [];
  box._cleanup = () => { for (const h of hosts) h.remove(); hosts.length = 0; };
  const ones = [], cards = [];
  for (const rel of rels) {
    // 値の組はビュー・クエリなら出発の列、表なら指されている列から。1つでも NULL なら（列が無くても）指している行は無い
    const values = (rel.from ?? rel.refCols).map((name) => {
      const c = g.cols.findIndex((x) => x.name === name);
      return c >= 0 ? row.values[c] : null;
    });
    if (values.some((x) => x == null)) continue;
    const page = {};
    let add;
    try { await relatedGrid(page, rel, values); add = await relAddAction(i, rel, values, page.grid); } catch { page.gridHost?.remove(); continue; }
    if (box._token !== token) { page.gridHost.remove(); return; }
    hosts.push(page.gridHost);
    const rg = page.grid, n = rg.rowCount;
    const rows = n ? (await rg.rowsBetween(0, (rel.one ? 1 : n) - 1)).filter(Boolean) : [];
    if (box._token !== token) return;
    const lc = rg.cols.findIndex((x) => x.name === page.labelColumn);
    // 見出し：表の名前はその表のシートへのリンク。中間テーブル越しなら「〜経由」から中間テーブルそのものの行へたどれる
    const note = relNote(rel), table = relTable(rel);
    const tool = (title, text, click) => el('button.rel-tool', { title, 'aria-label': title, on: { click } }, text);
    const name = el('div.form-label.rel-label',
      el('button.form-name.rel-name', { title: tr('シート「{0}」を開く', [table]), on: { click: () => showSheet('t:' + table) } }, table),
      note ? (rel.via
        ? el('button.rel-via.rel-junction', { title: tr('中間テーブルの行を見る'), on: { click: () => openRelatedList(i, { ...rel, via: null }, values) } }, note)
        : el('span.rel-via', note)) : null,
      rel.one ? null : el('span.rel-count', String(n)),
      el('span.rel-tools',
        !rel.one && n > 0 ? tool(tr('広げて表示'), '⤢', () => openRelatedList(i, rel, values)) : null,
        // has one は1件あれば足せない。中間テーブル越しは足すことも外すこともできるので「編集」
        add && !(rel.one && rows[0]) ? tool(rel.via ? tr('編集') : tr('追加'), rel.via ? '✎' : '＋', (e) => add(e.currentTarget)) : null));
    if (rel.one) {
      // has one：外部キーの欄と同じ形（1件ならラベル＋「›」、0件なら「なし」）
      const cell = rows[0]
        ? el('div.form-value', rowTitle(rows[0], lc) ?? String(rows[0].key ?? ''),
          el('button.form-ref', { title: tr('開く'), 'aria-label': tr('開く'), on: { click: () => openRelatedRow(i, rel, values, 0) } }, icon('ref')))
        : el('div.form-value', el('span.muted', tr('なし')));
      ones.push(el('div.form-field.rel-one', name, cell));
      continue;
    }
    // has many：普通の列と同じ形の欄に、行のラベルを1行ずつ全部並べる。行そのものを押して開く（カードの一覧の部品は使わない）
    const list = rows.length
      ? el('div.rel-list', rows.map((r, k) => el('button.form-value.rel-row', { on: { click: () => openRelatedRow(i, rel, values, k) } },
        rowTitle(r, lc) ?? String(r.key ?? ''))))
      : el('div.form-value.is-null', tr('まだありません'));
    cards.push(el('div.form-field.rel-many', name, list));
  }
  if (box._token !== token) return;
  // 自分の列と分けて「関連」の段にまとめる：has one の欄が先、has many の欄が後
  box.replaceChildren(...(ones.length || cards.length ? [el('div.rel-section', tr('関連')), el('div.rel-fields', ones, cards)] : []));
}

/** ページ i より後ろの参照先ページに保存していない変更があれば、保存するか聞く */
async function refsCanLeave(i) {
  for (const page of state.refs.slice(i).reverse()) if (page.form && !(await page.form.confirmLeave())) { showPage(pageIndex(page)); return false; }
  return true;
}

/** ページ i より後ろの参照先ページを閉じる（確認は済ませてから呼ぶ） */
function dropRefs(i) {
  for (const page of state.refs.splice(i)) { page.form?.destroy(); page.gallery?.destroy(); page.host?.remove(); page.gridHost?.remove(); }
  if ((state.activePage ?? 0) > i) showPage(i);
  else renderDetailTabs();
}

/** ページ i を閉じる（0 ならカードを閉じる）。後ろのページも閉じる */
async function closePage(i) {
  if (i === 0) return toggleDetail(false);
  if (!(await refsCanLeave(i - 1))) return;
  dropRefs(i - 1);
}

/** ページ i を見せる */
function showPage(i) {
  state.activePage = i;
  detailPages().forEach((page, j) => { const host = j === 0 ? state.detail.host : page.host; host.hidden = j !== i; });
  renderDetailTabs();
  const page = detailPages()[i];
  page?.form?.updateTitle();
  page?.updateTitle?.();
}

/** PC の並べた表示：参照先を開いているとき、カードの上にページのタブを並べる */
function renderDetailTabs() {
  const tabs = $('detail-tabs');
  if (!tabs) return;
  const show = state.refs?.length > 0 && !phone.matches && !state.expanded;
  $('detail').classList.toggle('has-tabs', !!show);
  if (!show) { tabs.replaceChildren(); return; }
  tabs.replaceChildren(...detailPages().map((page, i) => el('div.detail-tab', { class: i === state.activePage ? 'on' : '', on: { click: () => showPage(i) } },
    el('span.detail-tab-label', pageLabel(page) || '—'),
    el('button.detail-tab-close', { title: tr('閉じる'), 'aria-label': tr('閉じる'), on: { click: (e) => { e.stopPropagation(); closePage(i); } } }, '✕'))));
}

/** 広げた表示のパンくず：テーブル名、それからページ i より前のページ（押すとそのページへ戻る） */
function detailCrumbs(i) {
  const pages = detailPages();
  return [{ text: state.key?.slice(2) ?? '' },
    ...pages.slice(0, i).map((page, j) => ({ text: pageLabel(page), go: async () => { if (await refsCanLeave(j)) { dropRefs(j); showPage(j); } } }))];
}

/**
 * 最大化（PC だけ）：リストかカードのどちらか一方を幅いっぱいに出す。
 * カードを開いていればカード、閉じていればリストが最大。並べた表示に戻るのはカードの ⤡ だけ
 */
function setExpanded(on) {
  state.expanded = on;
  applyExpanded();
  if (state.detail) {
    for (const page of detailPages()) { if (page.form) { page.form.built = null; page.form.render(); } page.updateTitle?.(); }
    renderDetailTabs();
    detailPages()[state.activePage ?? 0]?.form?.focus();
  }
  if (!on) state.gallery?.reveal();
}

function applyExpanded() {
  document.body.classList.toggle('view-expanded', !!state.expanded && !!state.gallery);
}

/** リストの ⤢：リストを最大にする（カードは閉じる） */
async function expandList() {
  if (state.detail && !(await detailCanLeave())) return;
  state.expanded = true;
  if (state.detail) await toggleDetail(false);
  applyExpanded();
  state.gallery?.focus();
}

/** シートを離れるとき：カードの一覧とカードを片付ける（次にカードを開くとき、選んでいる範囲から個別か一覧かを決め直す） */
function closeViews() {
  document.body.classList.remove('view-expanded');
  if (state.refs) dropRefs(0);
  state.gallery?.destroy(); state.gallery = null; state.groups = null;
  state.detail?.destroy(); state.detail = null;
  $('grid-host')?.classList.remove('gallery-mode');
}

/** カードを離れてよいか（保存していない変更があれば、保存するか聞く） */
async function detailCanLeave() {
  if (!state.detail) return true;
  if (!(await refsCanLeave(0))) return false;
  return state.detail.confirmLeave();
}

async function toggleDetail(force) {
  if (!state.grid) return;
  const on = force ?? !state.detail;
  if (on) { state.detailOpen = true; await openDetail(); return; }
  await state.detail?.commitFocused();
  if (!(await detailCanLeave())) return;
  state.detailOpen = false;
  dropRefs(0);
  state.detail?.destroy(); state.detail = null;
  $('detail').hidden = true;
  (state.gallery || state.grid).focus();
  updateModeBtns();
}

async function setMode(mode) {
  if (!state.key || !state.grid) return;
  if (mode === 'table' && !(await detailCanLeave())) return;
  viewOf(state.key).mode = mode;
  saveView(state.key);
  if (mode === 'gallery' && !state.gallery) { await openGallery(); if (state.gallery && state.detailOpen) await openDetail({ focus: false }); }
  if (mode === 'table' && state.gallery) {
    // カードはカードの一覧の一部なので、表に戻すと閉じる
    if (state.refs) dropRefs(0);
    if (state.detail) { state.detail.destroy(); state.detail = null; $('detail').hidden = true; }
    state.detailOpen = false;
    state.gallery.destroy(); state.gallery = null; state.groups = null;
    applyExpanded();
    state.grid.ensureVisible(); state.grid.render(); state.grid.focus();
    // 表に戻ったら「選んでいる」状態を合わせ直す。スマホは開いた直後と同じく何も選ばない
    if (phone.matches) await state.grid.deselect(); else state.grid.emitSelect();
  }
  updateModeBtns();
}

// ---------- ビューのバー（シートの上：表示の切り替え・並べ替え・絞り込み・設計） ----------
// 選択やモードに関係なく出すので、スマホのカードの一覧からも表に戻れ、設計も開ける
function viewBar() {
  // label：PC で横に出す短い名前（スマホではアイコンだけ。CSS の .vb-label）
  const btn = (id, ic, title, label, onClick, ...extra) => el(`button#${id}.tb-btn`, { title, 'aria-label': title, disabled: true, on: { click: (e) => onClick(e.currentTarget) } }, icon(ic), el(`span#${id}-label.vb-label`, label), ...extra);
  const count = (id) => el(`span#${id}-n.tb-count`, { hidden: true });
  return el('div#viewbar.viewbar',
    // PC では中身ごとツールバーに移す（placeBars）
    el('span#vb-view.vb-view',
      btn('vb-mode', 'table', tr('表・カードの切り替え'), tr('表'), modeMenu, el('span.vb-caret', '▾')),
      btn('vb-sort', 'sort', tr('並べ替え'), tr('並べ替え'), viewSortMenu, count('vb-sort')),
      btn('vb-filter', 'filter', tr('絞り込み（{0}F）', [MOD]), tr('絞り込み'), filterMenu, count('vb-filter')),
      btn('vb-group', 'group', tr('グループ'), tr('グループ'), groupMenu),
      btn('vb-cols', 'columns', tr('列の表示と集計'), tr('設定'), columnsMenu)),
    el('span.grow'),
    el('button#panel-btn.tb-btn', { title: tr('設計'), 'aria-label': tr('設計'), on: { click: () => togglePanel() } }, icon('design')));
}

/**
 * PC ではビューのバーの中身と「設計」をツールバーに入れ、数式バーを表の真上に置く（帯を減らす）。
 * スマホはツールバーが下に出てセルを選んでいるときだけなので、ビューのバーはシートの上に残す
 */
function placeBars() {
  const pc = !phone.matches, fx = document.querySelector('.fxbar');
  (pc ? $('tb-view') : $('viewbar')).prepend($('vb-view'));
  (pc ? $('tb-panel') : $('viewbar')).append($('panel-btn'));
  // スマホでは SQL を設計の左に、トランザクション中の確定・取り消しを上部バーに置く（ツールバーはセルを選んだときしか出ないため）
  if (pc) { $('tb-panel').before($('console-btn')); $('tx-begin').after($('tx-box')); }
  else { $('panel-btn').before($('console-btn')); $('undo-btn2').before($('tx-box')); }
  if (pc) $('grid-host').before(fx); else document.querySelector('.sym-row').before(fx);
  document.body.classList.toggle('bars-merged', pc);
}

/** スマホのビューのバーの開け閉め。シートを移っても保つ（開き直したときは閉じた状態から） */
function setViewBarOpen(open) {
  document.body.classList.toggle('vb-open', open);
  $('vb-toggle').setAttribute('aria-expanded', String(open));
}

/** 表示の切り替え：表かカードを選ぶ */
function modeMenu(anchor) {
  menu(anchor, [
    { label: tr('表'), icon: state.gallery ? '' : '✓', action: () => setMode('table') },
    { label: tr('カード'), icon: state.gallery ? '✓' : '', action: () => setMode('gallery') },
  ]);
}

function updateModeBtns() {
  const has = !!state.grid, cols = has && !!state.source?.columns.length;
  const mode = $('vb-mode');
  mode.disabled = !has;
  mode.firstChild.replaceWith(icon(state.gallery ? 'gallery' : 'table'));
  $('vb-mode-label').textContent = state.gallery ? tr('カード') : tr('表');
  for (const id of ['vb-sort', 'vb-filter', 'vb-group', 'vb-cols']) $(id).disabled = !cols;
  const v = state.key ? viewOf(state.key) : { sorts: [], filters: [] };
  // 集計の値での並べ替え・絞り込みも数える（グループにしているときだけ効く）
  const g = !!v.groups?.length, a = showsAgg(v), nSort = visibleSorts(v).length + (a && v.aggSort ? 1 : 0), nFilter = v.filters.length + (a && v.aggFilter ? 1 : 0);
  $('vb-toggle').classList.toggle('has-view', cols && nSort + nFilter > 0);
  $('vb-group').classList.toggle('on', cols && g);
  $('vb-cols').classList.toggle('on', cols && (!!v.hidden?.length || !!v[relHiding(state.key).field]?.length || Object.keys(v.summary || {}).length > 0));
  for (const [id, n] of [['vb-sort', nSort], ['vb-filter', nFilter]]) {
    $(id).classList.toggle('on', cols && n > 0);
    const c = $(`${id}-n`);
    c.hidden = !cols || !n; c.textContent = n;
  }
}

/**
 * 並べ替え：かかっている条件を優先の順（上ほど優先）に並べる。
 * つまみで順番を変え、向きの切り替え・1つずつの解除・列の追加（最後に足す）ができる
 */
/** グループのキーの列か */
const isGroupKey = (v, col) => (v.groups || []).some((g) => g.col === col);

/** 並べ替えの窓・ボタンの数字・チップに出す並べ替え（グループのキーの列は、グループの間は出さない） */
function visibleSorts(v) { return v.sorts.filter((s) => !isGroupKey(v, s.col)); }

/** 並べ替え・グループの窓の向きのボタン */
const dirBtn = (dir, flip) => el('button.btn.sm', { type: 'button', on: { click: flip } }, dir === 'asc' ? tr('↑ 昇順') : tr('↓ 降順'));
const flipDir = (x) => { x.dir = x.dir === 'asc' ? 'desc' : 'asc'; };

/**
 * 並べ替え・グループの窓の一覧の行（つまみ・列名・向き・ごみ箱）。i は items での位置。
 * onOrder(並べ直した items) はドラッグで順番を変えたとき
 */
function orderRow(list, items, i, { apply, onOrder, removeTitle, noDir }) {
  const x = items[i];
  return el('div.sort-row', { dataset: { i } },
    el('span.sort-grip', { title: tr('ドラッグで順番を変更'), on: { pointerdown: (e) => dragSortRow(e, list, items, onOrder) } }, icon('grip')),
    el('span.sort-col', x.col),
    noDir ? null : dirBtn(x.dir, () => { flipDir(x); apply(); }),
    el('button.tb-btn', { type: 'button', title: removeTitle, 'aria-label': removeTitle, on: { click: () => { items.splice(i, 1); apply(); } } }, icon('trash')));
}

/** 「＋ 列を追加」の選択欄を、まだ使っていない列で作り直す（無ければ隠す） */
function fillAddSelect(add, cols) {
  add.replaceChildren(el('option', { value: '', selected: true, disabled: true }, tr('＋ 列を追加')), ...cols.map((c) => el('option', { value: c.name }, c.name)));
  add.hidden = !cols.length;
}

function viewSortMenu(anchor) {
  const v = viewOf(state.key);
  const list = el('div.sort-list');
  const add = el('select.input.sort-add', { 'aria-label': tr('列を追加'), on: { change: () => { v.sorts.push({ col: add.value, dir: 'asc' }); apply(); } } });
  const clear = el('button.btn.danger-text', { type: 'button', on: { click: () => { v.sorts = []; apply(); } } }, tr('すべて解除'));
  // 読み込み直すとポップオーバーは閉じるので、終わったら同じボタンからもう一度開く
  const apply = () => reloadSheet().then(() => viewSortMenu($('vb-sort')));
  // グループのキーと集計の値は上の段。この段の中では入れ替えられる（比べる順だけが変わり、列の順は変わらない）。
  // 普通の並べ替えとは入れ替えられない。キーを外すのはグループの窓から
  const keys = keySorts(v), klist = el('div.sort-list');
  const onKeyOrder = (order) => { v.groupOrder = order.map((x) => (x.col === AGG_COL ? AGG_KEY : x.col)); apply(); };
  klist.replaceChildren(...keys.map((x, i) => {
    const isAgg = x.col === AGG_COL;
    return el('div.sort-row.sort-group', { dataset: { i }, title: isAgg ? tr('集計の値でグループを並べる') : tr('グループのキー（外すのはグループのボタンから）') },
      // つまみはふつうの並べ替えと同じ印。グループのキーか集計かは、名前の横の小さい字で示す
      el('span.sort-grip', { title: tr('ドラッグで順番を変更'), on: { pointerdown: (e) => dragSortRow(e, klist, keys, onKeyOrder) } }, icon('grip')),
      el('span.sort-col', isAgg ? aggLabel(v.agg) : x.col, el('small', isAgg ? tr('Σ 集計') : tr('グループ'))),
      dirBtn(x.dir, () => { if (isAgg) v.aggSort = v.aggSort === 'asc' ? 'desc' : 'asc'; else flipDir(x); apply(); }),
      isAgg ? el('button.tb-btn', { type: 'button', title: tr('この並べ替えを解除'), 'aria-label': tr('この並べ替えを解除'), on: { click: () => { v.aggSort = null; apply(); } } }, icon('trash')) : null);
  }));
  const groups = keys.length ? [klist] : [];
  // ドラッグで並べ直すのは見えている並べ替えだけ。グループの間は隠している並べ替えも後ろに残す
  const vis = visibleSorts(v);
  const onOrder = (order) => { v.sorts = [...order, ...v.sorts.filter((s) => !order.includes(s))]; apply(); };
  list.replaceChildren(...vis.map((s, i) => orderRow(list, vis, i, { apply: () => { v.sorts = [...vis, ...v.sorts.filter((x) => isGroupKey(v, x.col))]; apply(); }, onOrder, removeTitle: tr('この並べ替えを解除') })));
  fillAddSelect(add, dataCols().filter((c) => !isGroupKey(v, c.name) && !v.sorts.some((s) => s.col === c.name)));
  clear.hidden = !vis.length;
  // 開いたときのフォーカスはメニュー自体に置く（「＋ 列を追加」に置くと、スマホでは端末の一覧が勝手に開く）
  popover(anchor, el('div.sort-pop', { tabindex: -1, autofocus: true }, el('div.ask-title', tr('並べ替え（上ほど優先）')), ...groups, list, el('div.ask-actions', add, el('span.grow'), clear)));
}

/**
 * つまみのドラッグで並べ替え・グループの行を動かし、離したら onOrder(並べ直した items) を呼ぶ（指でもマウスでも。長押しは要らない）。
 * 行を DOM の中で動かすとポインターのキャプチャが外れるので、動きと離したことは window で受け取る
 */
function dragSortRow(e, list, items, onOrder) {
  const row = e.currentTarget.closest('.sort-row');
  e.preventDefault();
  row.classList.add('dragging');
  const move = (ev) => {
    const over = [...list.children].find((r) => r !== row && ev.clientY < r.getBoundingClientRect().top + r.offsetHeight / 2);
    if (over !== row.nextSibling) list.insertBefore(row, over || null);
  };
  const end = () => {
    removeEventListener('pointermove', move);
    removeEventListener('pointerup', end);
    removeEventListener('pointercancel', end);
    row.classList.remove('dragging');
    const order = [...list.children].map((r) => items[r.dataset.i]);
    if (order.some((x, i) => x !== items[i])) onOrder(order);
  };
  addEventListener('pointermove', move);
  addEventListener('pointerup', end);
  addEventListener('pointercancel', end);
}

/** 絞り込み：まだ無ければすぐ条件の入力を開く。あれば今の条件の一覧と追加 */
function filterMenu(anchor) {
  const v = viewOf(state.key), first = dataCols()[0].name;
  const aggF = showsAgg(v) && v.aggFilter;
  // 条件を消したら、残りがあればメニューを開き直す（続けて消せるように）
  const reopen = () => reloadSheet().then(() => { if (v.filters.length || (showsAgg(v) && v.aggFilter)) filterMenu($('vb-filter')); });
  if (!v.filters.length && !aggF) { filterPopover(anchor, first); return; }
  menu(anchor, [
    { header: tr('絞り込み') },
    aggF ? { label: aggFilterText(v), icon: 'Σ', action: () => aggFilterPopover(anchor), remove: { title: tr('絞り込みを解除'), action: () => { v.aggFilter = null; reopen(); } } } : null,
    ...v.filters.map((f, i) => ({ label: filterText(f), icon: '⏷', action: () => filterPopover(anchor, f.col, i), remove: { title: tr('絞り込みを解除'), action: () => { v.filters.splice(i, 1); reopen(); } } })),
    '-',
    { label: tr('絞り込みを追加'), icon: tr('＋'), action: () => filterPopover(anchor, first) },
    { label: tr('絞り込みをすべて解除'), icon: '×', action: () => { v.filters = []; v.aggFilter = null; reloadSheet(); } },
  ].filter(Boolean));
}

/** グループのキーに列を足す。向きは、その列で並べ替えていればその向き */
function addGroupKey(v, col) {
  v.groups ??= [];
  v.agg ??= { fn: 'count', col: null };
  v.groups.push({ col, dir: v.sorts.find((s) => s.col === col)?.dir ?? 'asc' });
}

/** キーが無くなったら、集計の値での並べ替え・絞り込みも外す（集計の列が無くなるので。幅は残す） */
function dropAggIfNoGroups(v) {
  if (!v.groups?.length) { v.aggSort = null; v.aggFilter = null; v.groupOrder = null; }
}

/**
 * グループ：キーの列（上ほど左の列）と行の集計を選ぶ。キーの列を先頭に動かし、キーの組み合わせが同じ行のセルを結合して見せる。
 * 行の集計は行番号の右の欄に出す（既定は行数）。キーを足すとき、並べ替えに同じ列があればその向きを写す。
 * 選んでいる間は下書き（d）だけを変え、OK を押したときにまとめて反映する（キャンセル・Esc・外を押して閉じたら捨てる）
 */
function groupMenu(anchor) {
  const key = state.key, v = viewOf(key);
  const d = { groups: (v.groups || []).map((g) => ({ ...g })), agg: { ...(v.agg ?? { fn: 'count', col: null }) }, aggOff: !!v.aggOff, sorts: v.sorts };
  const snap = () => JSON.stringify([d.groups, d.agg, d.aggOff]);
  const snap0 = snap();
  const cols = dataCols().filter((c) => !/BLOB/i.test(c.type || ''));
  const body = el('div');
  let ok = false;
  const okBtn = el('button.btn.primary', { type: 'button', on: { click: () => { ok = true; closePopover(); } } }, tr('OK'));
  const cancelBtn = el('button.btn', { type: 'button', on: { click: () => closePopover({ cancel: true }) } }, tr('キャンセル'));
  // 集計の対象の初期値：主キーでもグループのキーでもない、最初の数の列（無ければ最初の列）
  const defaultAggCol = () => {
    const pk = state.model?.pk || [], free = cols.filter((c) => !pk.includes(c.name) && !isGroupKey(d, c.name));
    return (free.find((c) => c.align === 'right') ?? free[0] ?? cols[0])?.name ?? null;
  };
  /** 下書きから窓の中身を作り直す */
  function render() {
    const list = el('div.sort-list');
    list.replaceChildren(...d.groups.map((_, i) => orderRow(list, d.groups, i, { apply: render, onOrder: (order) => { d.groups = order; render(); }, removeTitle: tr('このキーを外す'), noDir: true })));
    const add = el('select.input.sort-add', { 'aria-label': tr('列を追加'), on: { change: () => { addGroupKey(d, add.value); render(); } } });
    fillAddSelect(add, cols.filter((c) => !isGroupKey(d, c.name)));
    const clear = el('button.btn.danger-text', { type: 'button', hidden: !d.groups.length, on: { click: () => { d.groups = []; render(); } } }, tr('すべて解除'));
    // 行の集計：関数と対象（＊ は行数なので count のときだけ。count 以外に変えたら、対象は数の列を先に選ぶ）
    // 「行の集計を出す」を外すと集計の列は消える。関数と対象は覚えておき、入れ直すと戻る
    const show = el('input', { type: 'checkbox', checked: !d.aggOff, on: { change: () => { d.aggOff = !show.checked; render(); } } });
    const fn = el('select.input', { 'aria-label': tr('集計の関数'), disabled: d.aggOff, on: { change: () => { d.agg = { fn: fn.value, col: fn.value === 'count' ? d.agg.col : d.agg.col ?? defaultAggCol() }; render(); } } },
      ...[['count', tr('count（件数）')], ['sum', tr('sum（合計）')], ['avg', tr('avg（平均）')], ['min', tr('min（最小）')], ['max', tr('max（最大）')]]
        .map(([id, label]) => el('option', { value: id, selected: d.agg.fn === id }, label)));
    const target = el('select.input', { 'aria-label': tr('集計の対象'), disabled: d.aggOff, on: { change: () => { d.agg = { fn: d.agg.fn, col: target.value || null }; render(); } } },
      d.agg.fn === 'count' ? el('option', { value: '', selected: !d.agg.col }, tr('＊（すべての行）')) : null,
      ...cols.map((c) => el('option', { value: c.name, selected: d.agg.col === c.name }, c.name)));
    body.replaceChildren(list, el('div.ask-actions', add, el('span.grow'), clear),
      el('label.chk.agg-title', show, tr('行の集計を出す')), el('div.agg-row', fn, target));
  }
  /** OK で閉じ、変わっていれば反映する。集計を消したら集計の値での並べ替え・絞り込みも外す */
  function commit() {
    if (!ok || state.key !== key || snap() === snap0) return;
    Object.assign(v, { groups: d.groups, agg: d.agg });
    // 集計を出すときは aggOff を持たない（開く前と同じ形にし、元に戻すで余計な違いを出さない）
    if (d.aggOff) { v.aggOff = true; v.aggSort = null; v.aggFilter = null; } else delete v.aggOff;
    dropAggIfNoGroups(v);
    reloadSheet();
  }
  render();
  popover(anchor, el('div.sort-pop', { tabindex: -1, autofocus: true },
    el('div.ask-title', tr('グループ')), body, el('div.ask-actions', el('span.grow'), cancelBtn, okBtn)), { onClose: commit });
}

/**
 * 列の表示と集計行：列ごとに、表に出すかと、集計行（見出しのすぐ下の行）に出す集計を選ぶ。
 * 選んでいる間は下書きだけを変え、OK を押したときにまとめて反映する（キャンセル・Esc・外を押して閉じたら捨てる）。
 * 集計行は列ごとのチェックで出すかを決め、種類はプルダウンで選ぶ。見出しのチェックで一括に入れ外しできる。
 * 表示のチェックは全部外せるが、見える列が無いあいだは OK を押せない。隠した列の集計は覚えておき、出し直すと戻る。
 * 続けて、シートにある関連（sheetRelations）のうちカードの「関連」に出すものを選ぶ（シートの表は変わらないので、カードの Related だけ描き直す）。
 * ビューにどの関連があるかは、設計パネルの「カードの関連」で決める
 */
async function columnsMenu(anchor) {
  const key = state.key;
  let rels = [];
  try { rels = await sheetRelations(state.source); } catch { /* 関連は出さない */ }
  if (state.key !== key) return;
  const v = viewOf(key), cols = dataCols();
  const relHide = relHiding(key);
  let hidden = v.hidden || [], summary = v.summary || {}, hiddenRels = v[relHide.field] || [];
  // 順番の違いだけでは変わったことにしない
  const colsSnap = () => JSON.stringify([[...hidden].sort(), Object.entries(summary).sort()]);
  const relsSnap = () => JSON.stringify(hiddenRels.map((r) => JSON.stringify(r)).sort());
  const cols0 = colsSnap(), rels0 = relsSnap(), hidden0 = hidden;
  // 集計のチェックを外しても、選んでいた種類はメニューを開いている間は覚えておく（入れ直すと戻る）
  const kinds = Object.fromEntries(cols.map((c) => [c.name, summary[c.name] ?? defaultSummaryKind(c)]));
  const setSummary = (name, on) => {
    const { [name]: _, ...rest } = summary;
    summary = on ? { ...rest, [name]: kinds[name] } : rest;
  };
  const rows = cols.map((c) => {
    const shown = el('input', { type: 'checkbox', on: { change: () => {
      hidden = shown.checked ? hidden.filter((n) => n !== c.name) : [...hidden, c.name];
      sync();
    } } });
    const sum = el('input', { type: 'checkbox', 'aria-label': tr('「{0}」の集計を出す', [c.name]), on: { change: () => { setSummary(c.name, sum.checked); sync(); } } });
    const kind = el('select.input', { 'aria-label': tr('「{0}」の集計', [c.name]), on: { change: () => {
      kinds[c.name] = kind.value;
      setSummary(c.name, true);
      sync();
    } } },
      ...summaryKinds(c).map((k) => el('option', { value: k.id }, tr(k.label))));
    return { c, shown, sum, kind, node: el('div.cols-row', el('label.chk', shown, el('span.cols-name', c.name)), el('span.cols-sum', sum, kind)) };
  });
  const relRows = rels.map((rel) => {
    const shown = el('input', { type: 'checkbox', on: { change: () => {
      hiddenRels = shown.checked ? hiddenRels.filter((r) => !relHide.same(r, rel)) : [...hiddenRels, relHide.id(rel)];
      sync();
    } } });
    return { rel, shown, node: el('div.cols-row', el('label.chk', shown, el('span.cols-name', ...relTitleEl(rel)))) };
  });
  // 見出しの一括のチェック：全部入れる・全部外す（一部だけのときは中間の表示）。
  // 表示は全部外せるが、見える列が無いあいだは OK を押せない。集計は見えている列だけに効かせる
  const allShown = el('input', { type: 'checkbox', on: { change: () => { hidden = allShown.checked ? [] : cols.map((c) => c.name); sync(); } } });
  const allSum = el('input', { type: 'checkbox', on: { change: () => {
    for (const c of cols) if (!hidden.includes(c.name)) setSummary(c.name, allSum.checked);
    sync();
  } } });
  const allRels = el('input', { type: 'checkbox', on: { change: () => { hiddenRels = allRels.checked ? [] : rels.map(relHide.id); sync(); } } });
  const setAll = (box, on, n) => { box.checked = n > 0 && on === n; box.indeterminate = on > 0 && on < n; box.disabled = !n; };
  const reset = el('button.btn.link', { type: 'button', on: { click: () => { hidden = []; summary = {}; hiddenRels = []; sync(); } } }, tr('既定に戻す'));
  let ok = false;
  const okBtn = el('button.btn.primary', { type: 'button', on: { click: () => { ok = true; closePopover(); } } }, tr('OK'));
  const cancelBtn = el('button.btn', { type: 'button', on: { click: () => closePopover({ cancel: true }) } }, tr('キャンセル'));
  /** 下書きをメニューの見た目に写す */
  function sync() {
    const visible = cols.filter((c) => !hidden.includes(c.name));
    for (const { c, shown, sum, kind } of rows) {
      const isHidden = hidden.includes(c.name);
      shown.checked = !isHidden;
      sum.checked = !!summary[c.name];
      sum.disabled = isHidden;
      kind.value = kinds[c.name];
      kind.disabled = isHidden || !summary[c.name];
    }
    setAll(allShown, visible.length, cols.length);
    setAll(allSum, visible.filter((c) => summary[c.name]).length, visible.length);
    for (const { rel, shown } of relRows) shown.checked = !hiddenRels.some((r) => relHide.same(r, rel));
    setAll(allRels, relRows.filter((r) => r.shown.checked).length, relRows.length);
    reset.hidden = !hidden.length && !hiddenRels.length && !Object.keys(summary).length;
    okBtn.disabled = !visible.length;
    okBtn.title = visible.length ? '' : tr('表示する列を1つ以上選んでください');
  }
  /**
   * OK で閉じたときだけ、変わっていれば反映する（表の列が変わったときだけ読み込み直す）。
   * キャンセル・Esc・外を押して閉じたときは下書きを捨てる
   */
  function commit() {
    if (!ok || state.key !== key) return;
    const colsChanged = colsSnap() !== cols0, relsChanged = relsSnap() !== rels0;
    if (!colsChanged && !relsChanged) return;
    warnRequiredHidden(hidden.filter((n) => !hidden0.includes(n)));
    Object.assign(v, { hidden, summary, [relHide.field]: hiddenRels });
    if (colsChanged) reloadSheet(); else recordView();
    if (relsChanged) {
      updateModeBtns();
      for (const page of detailPages()) page.form?.refreshRelated();
    }
  }
  sync();
  popover(anchor, el('div.sort-pop.cols-pop', { tabindex: -1, autofocus: true },
    el('div.ask-title.cols-title', tr('列の表示と集計'), reset),
    el('div.cols-row.cols-head', el('label.chk', allShown, el('span', tr('表示する'))), el('label.chk', allSum, el('span', tr('集計行')))),
    el('div.cols-list.sheet-scroll', ...rows.map((r) => r.node),
      ...(relRows.length ? [el('div.menu-sep'), el('div.cols-row.cols-head', el('label.chk', allRels, el('span', tr('関連（カードに表示）')))), ...relRows.map((r) => r.node)] : [])),
    el('div.ask-actions', el('span.grow'), cancelBtn, okBtn)), { onClose: commit });
}

/** names の列を隠せるか（見えている列が1つも残らなくなるなら隠せない） */
function canHide(names) {
  const hidden = viewOf(state.key).hidden || [];
  return dataCols().some((c) => !hidden.includes(c.name) && !names.includes(c.name));
}

/** 必須の列（NOT NULL で既定値なし）を隠すと、行を足すときに見えない列で止まるので知らせる */
function warnRequiredHidden(names) {
  for (const c of dataCols()) if (c.required && names.includes(c.name)) toast(tr('「{0}」は行を足すときに値が要る列です。隠したままだと行を足せません', [c.name]));
}

/** names の列を隠す（列の表示と集計・列の見出しのメニューから） */
async function hideColumns(names) {
  const v = viewOf(state.key);
  v.hidden = [...new Set([...(v.hidden || []), ...names])];
  warnRequiredHidden(names);
  await reloadSheet();
}

// 並べ替え・絞り込み・グループ・列の表示と集計は、変えるたびに元に戻すに積む（シートを描くたびに今の形を覚え、読み込み直すときに比べる）
const VIEW_UNDO_KEYS = ['sorts', 'filters', 'groups', 'agg', 'aggSort', 'aggFilter', 'aggOff', 'groupOrder', 'hidden', 'hiddenRelations', 'shownRelations', 'relOrigins', 'cardHiddenRelations', 'summary'];
const GROUP_UNDO_KEYS = ['groups', 'agg', 'aggSort', 'aggFilter', 'aggOff', 'groupOrder'];
const viewSnap = (v) => JSON.stringify(VIEW_UNDO_KEYS.map((k) => v[k] ?? null));
const viewSnaps = new Map();

/** 並べ替え・絞り込み・グループの変更を、元に戻すに1回分として積む */
function pushViewUndo(key, before, after) {
  const b = JSON.parse(before), a = JSON.parse(after);
  const diff = (k) => { const i = VIEW_UNDO_KEYS.indexOf(k); return JSON.stringify(b[i]) !== JSON.stringify(a[i]); };
  const what = GROUP_UNDO_KEYS.some(diff) ? tr('グループ') : diff('filters') ? tr('絞り込み') : diff('sorts') ? tr('並べ替え') : tr('列の表示と集計');
  const apply = async (vals) => {
    const v = state.views.get(key);
    if (!v) return;
    VIEW_UNDO_KEYS.forEach((k, i) => { v[k] = JSON.parse(JSON.stringify(vals[i])); });
    viewSnaps.set(key, viewSnap(v));
    if (state.key === key) await reloadSheet({ record: false }); else saveView(key);
  };
  undo.push({ label: tr('「{0}」の{1}の変更', [key.slice(2), what]), sheet: key, undoFn: () => apply(b), redoFn: () => apply(a) });
}

async function reloadSheet({ record = true } = {}) {
  if (!state.key) return;
  recordView(record);
  const sel = state.grid ? { ...state.grid.cur } : null;
  const scroll = state.grid?.scroll.scrollTop;
  await showSheet(state.key);
  if (state.grid && sel) {
    state.grid.scroll.scrollTop = scroll;
    state.grid.moveTo(sel.r, sel.c);
  }
}

/** 今のシートのビューの変更を、元に戻すに積んで（record のとき）端末に保存する */
function recordView(record = true) {
  const v = state.views.get(state.key), before = viewSnaps.get(state.key);
  if (v) {
    const after = viewSnap(v);
    if (record && before != null && before !== after) pushViewUndo(state.key, before, after);
    viewSnaps.set(state.key, after);
  }
  saveView(state.key);
}

// ---------- シート上部（クエリ編集・絞り込みチップ） ----------
/** 絞り込みの条件を短い文にする（チップとメニューで使う） */
function filterText(f) {
  const op = FILTER_OPS.find((o) => o.id === f.op);
  if (op?.multi) return `${f.col} ∈ ${(f.value || []).map((v) => v ?? NULL_LABEL).join(', ') || tr('（なし）')}`;
  return `${f.col} ${op?.label.replace(/^\S+ /, '') ?? f.op}${op?.noValue ? '' : tr(' 「') + f.value + tr('」')}`;
}

function renderSheetHead(kind, name, error) {
  const head = $('sheet-head');
  const parts = [];
  // スマホでは、ビュー・クエリの SQL の欄はシートの上に出さず、設計パネルに置く（updatePanel）
  state.sheetSql = null;
  if (kind === 'q' || kind === 'v') {
    const box = queryEditor(kind, name, error);
    if (phone.matches) state.sheetSql = box; else parts.push(box);
  }
  const view = viewOf(state.key);
  if (!viewSnaps.has(state.key)) viewSnaps.set(state.key, viewSnap(view)); // 元に戻すで比べる、はじめの形
  const sorts = visibleSorts(view);
  const chips = el('div.chips',
    sorts.length ? el('span.sort-chips', { title: tr('並べ替え（左ほど優先）') },
      sorts.flatMap((s, k) => { const i = view.sorts.indexOf(s); return [
        k ? el('span.sort-sep', '›') : null,
        el('span.chip.sort', {
          class: k === 0 && state.justSorted === s.col ? 'flash' : '',
          title: sorts.length > 1 ? tr('クリックで昇順／降順を切り替え・ドラッグで優先順位を変更') : tr('クリックで昇順／降順を切り替え'),
          dataset: { i },
          on: { pointerdown: (e) => sortChipPointer(e, i) },
        }, sorts.length > 1 ? el('span.chip-grip', '⋮⋮') : null, `${s.dir === 'asc' ? '↑' : '↓'} ${s.col}`,
        el('button.chip-x', { title: tr('この並べ替えを解除'), on: { click: () => removeSort(s.col) } }, '×')),
      ]; })) : null,
    view.filters.map((f, i) => el('span.chip.filter', {
      title: tr('クリックで編集'),
      on: { click: (e) => { if (!e.target.closest('.chip-x')) filterPopover(e.currentTarget, f.col, i); } },
    }, filterText(f),
    el('button.chip-x', { title: tr('絞り込みを解除'), on: { click: () => { view.filters.splice(i, 1); reloadSheet(); } } }, '×'))),
    el('span.grow'),
    kind === 't' && state.source ? el('code.sheet-sql', { title: tr('このシートが実行している SQL') }, state.source.displaySql()) : null,
  );
  // 並べ替え・絞り込みがあるときだけ出す
  if (sorts.length || view.filters.length) parts.push(chips);
  head.replaceChildren(...parts);
  updateModeBtns();
  updateProtBtn(kind);
}

function queryEditor(kind, name, error) {
  const isView = kind === 'v';
  const obj = isView ? state.objects.find((o) => o.name === name) : state.queries.find((x) => x.name === name);
  const viewParts = isView ? viewSelect(obj.sql) : null;
  const original = isView ? viewParts.select : obj.sql;
  const ta = el('textarea.query-input.mono', {
    value: original, spellcheck: false, readOnly: isView,
    rows: 1,
    on: {
      keydown: (e) => {
        if (modKey(e) && e.key === 'Enter') { e.preventDefault(); if (!ta.readOnly) run(); }
        if (e.key === 'Tab' && !ta.readOnly) { e.preventDefault(); ta.setRangeText('  ', ta.selectionStart, ta.selectionEnd, 'end'); }
        if (e.key === 'Escape') {
          // ビューの定義を編集中なら、変更を捨てて読み取り専用に戻す
          if (isView && !ta.readOnly) { e.preventDefault(); cancelEdit(); }
          state.grid?.focus();
        }
      },
      input: () => { dirtyMark.hidden = ta.value === original; },
    },
  });
  // 普段は1行。つまみをドラッグして高さを変える（シートごとに覚える）
  const heights = state.queryHeights ??= new Map();
  const sheetKey = state.key;
  if (heights.has(sheetKey)) ta.style.height = heights.get(sheetKey) + 'px';
  const resizer = el('div.query-resizer', {
    title: tr('ドラッグで高さを変更・ダブルクリックで1行に戻す'),
    on: {
      pointerdown: (e) => {
        e.preventDefault();
        resizer.setPointerCapture(e.pointerId);
        const startY = e.clientY, startH = ta.offsetHeight;
        const move = (ev) => {
          // 最小の高さは CSS の min-height が受け持つ
          const h = Math.max(0, Math.min(window.innerHeight * 0.6, startH + ev.clientY - startY));
          ta.style.height = h + 'px';
        };
        const up = () => {
          resizer.removeEventListener('pointermove', move);
          resizer.removeEventListener('pointerup', up);
          resizer.removeEventListener('pointercancel', up);
          if (ta.style.height) heights.set(sheetKey, ta.offsetHeight);
        };
        resizer.addEventListener('pointermove', move);
        resizer.addEventListener('pointerup', up);
        resizer.addEventListener('pointercancel', up);
      },
      dblclick: () => { ta.style.height = ''; heights.delete(sheetKey); },
    },
  });
  const dirtyMark = el('span.dirty-dot', { hidden: true, title: tr('未実行の変更') }, '●');
  const err = el('div.query-error', error ? friendlyError(error.message) : '');
  async function run() {
    const sql = ta.value.trim().replace(/;+\s*$/, '');
    if (!sql) return;
    try {
      // 読み取りの1文か先に確かめる（「; DELETE …」を後ろに続けられないように）
      await db.checkQuery(sql);
      if (isView) {
        // DROP VIEW でビューのトリガーも消える。定義が変わると列が合わなくなるので、作り直さずに消す
        const trigRows = (await db.query(`SELECT name, sql FROM sqlite_schema WHERE type = 'trigger' AND tbl_name = ? AND sql IS NOT NULL`, [name])).rows;
        const trig = trigRows.map(([, s]) => ({ sql: s }));
        const names = trigRows.map(([n]) => n).join(', ');
        if (sql === original) {
          // 定義が同じなら作り直す必要はない。トリガーを消すかどうかだけ選んでもらう
          if (!trig.length) { cancelEdit(); return; }
          const c = await choiceDialog({
            title: tr('ビューの定義は変わっていません'),
            body: tr('このビューのトリガー（{0}）をどうしますか？', [names]),
            choices: [
              { label: tr('キャンセル'), value: null },
              { label: tr('トリガーを削除'), value: 'drop', danger: true },
              { label: tr('トリガーを残す'), value: 'keep', primary: true },
            ],
          });
          if (c !== 'drop') { if (c === 'keep') cancelEdit(); return; }
        } else if (trig.length && !await confirmDialog({
          title: tr('トリガーが削除されます'),
          body: tr('ビューを更新すると、このビューのトリガー（{0}）は削除されます。必要なら作り直してください。よろしいですか？', [names]),
          okLabel: tr('削除して更新'), danger: true,
        })) return;
        const before = [{ sql: `DROP VIEW ${q(name)}` }, { sql: obj.sql }, ...trig];
        const after = [{ sql: `DROP VIEW ${q(name)}` }, { sql: `CREATE VIEW ${q(name)}${viewParts.cols} AS ${sql}` }];
        await db.rebuild(after);
        const sheet = 'v:' + name;
        const apply = async (stmts) => {
          await db.rebuild(stmts);
          await refreshObjects();
          if (state.key === sheet) await showSheet(sheet, { keepView: true });
        };
        undo.push({ label: tr('ビュー「{0}」の定義の変更', [name]), sheet, undoFn: () => apply(before), redoFn: () => apply(after) });
      } else {
        // 保存する前に実行できるか確かめる
        await db.readQuery(`SELECT * FROM (${sql}\n) LIMIT 0`);
        state.queries.find((x) => x.name === name).sql = sql;
        saveQueries();
      }
      // 並べ替え・絞り込みは外す（見せ方・グループは残す。無い列は開くときに外す）
      { const v = viewOf(state.key); v.sorts = []; v.filters = []; saveView(state.key); }
      // スマホでは設計パネルが画面を覆うので、閉じて結果を見せる
      if (phone.matches) state.panelOpen = false;
      await refreshObjects();
      await showSheet(state.key);
    } catch (e) { err.textContent = friendlyError(e.message); }
  }
  const actions = isView
    ? el('div.query-actions',
      el('span.muted.sm', tr('ビューの定義')),
      el('span.grow'),
      el('button.btn.sm.view-edit', { on: { click: (e) => { ta.readOnly = false; ta.focus(); ta.select(); e.currentTarget.hidden = true; saveBtn.hidden = false; cancelBtn.hidden = false; } } }, tr('✎ 編集')),
      el('button.btn.sm', { on: { click: () => newQuery(original, name + tr('のクエリ')) } }, tr('クエリとして複製')),
      el('button.btn.sm.view-cancel', { hidden: true, title: 'Esc', on: { click: () => cancelEdit() } }, tr('キャンセル')),
      el('button.btn.primary.sm', { hidden: true, on: { click: run } }, tr('ビューを更新')))
    : el('div.query-actions',
      el('span.muted.sm', tr('{0}Enter で実行', [MOD])), dirtyMark,
      el('span.grow'),
      el('button.btn.sm', { on: { click: () => saveAsView(name, ta.value) } }, tr('◫ ビューとして保存')),
      el('button.btn.primary.sm', { on: { click: run } }, tr('▶ 実行')));
  const saveBtn = actions.querySelector('.btn.primary');
  const cancelBtn = actions.querySelector('.view-cancel');
  function cancelEdit() {
    ta.value = original; ta.readOnly = true; err.textContent = '';
    saveBtn.hidden = true; cancelBtn.hidden = true;
    actions.querySelector('.view-edit').hidden = false;
  }
  return el('div.query-box', { class: isView ? 'readonly' : '' }, ta, resizer, actions, err);
}

/** シートのトリガーの画面。変更したら、開いていればシートを読み直す（ビューは編集できるかが変わる） */
function openTriggers(key) {
  const kind = key[0], name = key.slice(2);
  triggerDialog(name, kind, async () => {
    await refreshObjects();
    if (state.key === key) await showSheet(key, { keepView: true });
    if (state.panel) await state.panel.reloadModel?.();
  });
}

async function saveAsView(queryName, sql) {
  sql = sql.trim().replace(/;+\s*$/, '');
  const name = await ask($('sheet-head'), { title: tr('ビューの名前'), value: uniqueName(queryName, objNames()), okLabel: tr('作成'), validate: (v) => !v ? tr('名前を入力してください') : objNames().includes(v) ? tr('「{0}」は既にあります', [v]) : null });
  if (!name) return;
  try {
    await db.checkQuery(sql); // 「; DELETE …」を後ろに続けられないように
    await db.exec(`CREATE VIEW ${q(name)} AS ${sql}`);
    // 同名ならクエリをビューに置き換える。別名なら元のクエリを残すか尋ねる
    if (name === queryName || await confirmDialog({ title: tr('ビューを作成しました'), body: tr('元のクエリ「{0}」は削除しますか？', [queryName]), okLabel: tr('削除する') })) {
      state.queries = state.queries.filter((x) => x.name !== queryName);
      saveQueries();
    }
    await refreshObjects();
    await showSheet('v:' + name);
  } catch (e) { toast(friendlyError(e.message), 'error'); }
}

// ---------- 並べ替え・絞り込み ----------
/** 並べ替えを一番強い基準として積む（同じ列の古い基準は外す） */
function pushSort(col, dir) {
  const v = viewOf(state.key);
  const g = v.groups?.find((x) => x.col === col);
  if (g) g.dir = dir; // グループのキーはいつも並べ替えの一番強い基準なので、向きだけ変える
  else v.sorts = [{ col, dir }, ...v.sorts.filter((s) => s.col !== col)];
  state.justSorted = col;
  reloadSheet().finally(() => { state.justSorted = null; });
}

function removeSort(col) {
  const v = viewOf(state.key);
  v.sorts = v.sorts.filter((s) => s.col !== col);
  reloadSheet();
}

/** 並べ替えチップ：動かさずに離せば昇順/降順の切り替え、少し動かせばドラッグで順位変更 */
function sortChipPointer(e, from) {
  if (e.button !== 0 || e.target.closest('.chip-x')) return;
  e.preventDefault();
  const chip = e.currentTarget;
  const box = chip.parentElement;
  const sx = e.clientX, sy = e.clientY;
  let dragging = false, to = from;
  const others = () => [...box.querySelectorAll('.chip.sort')].filter((c) => c !== chip);
  const move = (ev) => {
    const dx = ev.clientX - sx;
    if (!dragging) {
      if (Math.hypot(dx, ev.clientY - sy) < 5 || visibleSorts(viewOf(state.key)).length < 2) return;
      dragging = true;
      chip.classList.add('dragging');
      box.classList.add('sorting');
    }
    chip.style.transform = `translateX(${dx}px)`;
    // 他のチップの中心より右にいくつ越えたかで挿入位置を決める
    const x = chip.getBoundingClientRect().left + chip.offsetWidth / 2;
    const rest = others();
    to = rest.filter((c) => { const r = c.getBoundingClientRect(); return x > r.left + r.width / 2; }).length;
    rest.forEach((c, k) => c.classList.toggle('drop-before', k === to));
    box.classList.toggle('drop-end', to === rest.length);
  };
  const up = () => {
    removeEventListener('pointermove', move); removeEventListener('pointerup', up); removeEventListener('pointercancel', up);
    if (!dragging) { toggleSortDir(from); return; }
    const v = viewOf(state.key);
    // 順番は見えているチップの中で変える（グループの間は隠している並べ替えも残す）
    const vis = visibleSorts(v), s = v.sorts[from];
    if (to !== vis.indexOf(s)) { vis.splice(vis.indexOf(s), 1); vis.splice(to, 0, s); v.sorts = [...vis, ...v.sorts.filter((x) => !vis.includes(x))]; }
    reloadSheet();
  };
  addEventListener('pointermove', move); addEventListener('pointerup', up); addEventListener('pointercancel', up);
}

function toggleSortDir(i) {
  const s = viewOf(state.key).sorts[i];
  if (!s) return;
  s.dir = s.dir === 'asc' ? 'desc' : 'asc';
  reloadSheet();
}

/**
 * Ctrl+F：絞り込みを「含む」で開く。列は ラベルの列 → 最初の文字の列。
 * その列の絞り込みがもうあれば、それを開く。値の欄にカーソルを置く
 */
function quickFilter() {
  const cols = dataCols();
  const col = cols.find((c) => c.name === sheetLabel().cols[0])
    ?? cols.find((c) => !/INT|REAL|FLOA|DOUB|NUM|DEC|BOOL|DATE|TIME|BLOB/i.test(c.type || '')) ?? cols[0];
  if (!col) return;
  const i = viewOf(state.key).filters.findIndex((f) => f.col === col.name);
  filterPopover($('vb-filter'), col.name, i >= 0 ? i : undefined, { op: 'contains', focusValue: true });
}

/**
 * 絞り込みの条件1つの入力。index があればその条件の編集、なければ追加。
 * 追加でも、選んでいる列に「いずれかに等しい」の条件がもうあれば、それを編集する（ほかの演算子なら新しく足す）
 */
function filterPopover(anchor, colName, index, { op = 'eq', focusValue = false } = {}) {
  const view = viewOf(state.key), source = state.source;
  const cur = index != null ? view.filters[index] : { col: colName, op, value: '' };
  const colSel = el('select.input', dataCols().map((c) => el('option', { value: c.name, selected: c.name === cur.col }, c.name)));
  const opSel = el('select.input', FILTER_OPS.map((o) => el('option', { value: o.id, selected: o.id === cur.op }, o.label)));
  const val = el('input.input', { value: Array.isArray(cur.value) ? '' : cur.value ?? '', placeholder: tr('値') });
  // 「いずれかに等しい」の候補（チェックの並び）。cands: [{value, label, count}]（読み込み中は undefined、候補から選べない列は null）、picked: 選んだ値の Set（値の文字で持つ）
  const list = el('div.filter-cands', { role: 'group', 'aria-label': tr('値') });
  let cands, picked = new Set();
  const isMulti = () => FILTER_OPS.find((o) => o.id === opSel.value)?.multi;
  // 選んでいる列にもうある条件：編集なら開いた条件、追加なら「いずれかに等しい」の条件
  const existing = () => (index != null ? [cur] : view.filters.filter((f) => f.op === 'in')).find((f) => f.col === colSel.value);
  // 適用・解除する条件の位置（-1 なら新しく足す）。追加では、列と演算子を選び直すと変わる
  const target = () => index ?? (opSel.value === 'in' ? view.filters.indexOf(existing()) : -1);
  const clearBtn = el('button.btn.danger-text', { type: 'button', on: { click: () => { view.filters.splice(target(), 1); closePopover(); reloadSheet(); } } }, tr('解除'));
  const applyBtn = el('button.btn.primary', { type: 'submit' }, tr('適用'));
  const sync = () => {
    const o = FILTER_OPS.find((x) => x.id === opSel.value);
    val.hidden = o?.noValue || o?.multi;
    list.hidden = !o?.multi;
    clearBtn.hidden = target() < 0;
    applyBtn.disabled = !!o?.multi && cands === undefined; // 読み込み中に適用して、選んであった値を消さないように
  };
  const drawList = () => {
    if (!cands) { list.replaceChildren(el('div.muted.sm', tr('この列は候補から選べません（CHECK の IN・チェック・外部キーの列だけ）。ほかの条件で値を打ち込んでください'))); return; }
    if (!cands.length) { list.replaceChildren(el('div.muted.sm', tr('値がありません'))); return; }
    list.replaceChildren(...cands.map((x) => el('label.filter-cand',
      el('input', { type: 'checkbox', checked: picked.has(candKey(x.value)), on: { change: (e) => { e.target.checked ? picked.add(candKey(x.value)) : picked.delete(candKey(x.value)); } } }),
      el('span.grow', { class: x.value == null ? 'is-null' : '' }, candText(x)),
      el('span.muted.sm', String(x.count)))));
  };
  // 追加で演算子をまだ選んでいなければ、列に合わせて「いずれかに等しい」か「等しい」にする
  let opTouched = false;
  const autoOp = (multi) => { if (index == null && !opTouched && (op === 'eq' || op === 'in')) opSel.value = multi ? 'in' : 'eq'; };
  // 列を選び直すたびに候補を読み直す
  let seq = 0;
  const load = async () => {
    const my = ++seq, col = dataCols().find((c) => c.name === colSel.value);
    const f = existing(), chosen = f?.op === 'in' && Array.isArray(f.value) ? f.value : null;
    picked = new Set((chosen ?? []).map(candKey));
    cands = undefined;
    if (chosen) autoOp(true); // 読み込みを待つ間も、編集だと分かるように
    sync();
    list.replaceChildren(el('div.muted.sm', tr('読み込み中…')));
    let got = null;
    try { got = await filterCandidates(source, col); } catch { /* 候補なし（値を打ち込む） */ }
    if (my !== seq) return;
    // 選んであった値は、もう行に無くても（列挙とみなさない列でも）外さずに並べる
    if (chosen) {
      got ??= [];
      for (const v of chosen) if (!got.some((x) => candKey(x.value) === candKey(v))) got.push({ value: v, label: null, count: 0 });
    }
    cands = got;
    autoOp(!!cands);
    sync();
    drawList();
  };
  opSel.addEventListener('change', () => { opTouched = true; sync(); });
  colSel.addEventListener('change', load);
  const apply = () => {
    const i = target();
    const f = isMulti()
      ? { col: colSel.value, op: opSel.value, value: (cands || []).filter((x) => picked.has(candKey(x.value))).map((x) => x.value) }
      : { col: colSel.value, op: opSel.value, value: val.value };
    if (i >= 0) view.filters[i] = f; else view.filters.push(f);
    closePopover();
    reloadSheet();
  };
  // 開いたときのフォーカスはフォーム自体に置く（列の選択リストに置くと、スマホでは端末の一覧が勝手に開く）
  popover(anchor, el('form.filter-form', { tabindex: -1, autofocus: true, on: { submit: (e) => { e.preventDefault(); apply(); } } },
    el('div.ask-title', tr('絞り込み')), colSel, opSel, val, list,
    el('div.ask-actions',
      clearBtn, el('span.grow'), applyBtn)));
  load();
  if (focusValue && !val.hidden) { val.focus(); val.select(); }
}

/** 候補の値を Set で比べるための文字（数の 1 と文字の '1' は同じに扱う。保存すると文字になるため） */
function candKey(v) { return v == null ? '\0null' : String(v); }

/** 候補の見え方：チェックは ☑/☐、外部キーは参照先のラベル（値も添える）、NULL は NULL */
function candText(x) {
  if (x.value == null) return NULL_LABEL;
  if (x.bool) return candKey(x.value) === '1' ? '☑' : '☐';
  return x.label != null && String(x.label) !== String(x.value) ? `${x.label}（${x.value}）` : String(x.value);
}

/**
 * 列の絞り込みの候補 [{value, label, count, bool}]。列挙とみなす列（CHECK の IN・チェック・外部キー）でなければ null。
 * ビューとクエリの列は、元の表の列で決める（filterHint・filterFk）。チェックの見え方（☑/☐）はセルに合わせる
 * CHECK の IN の値で、まだ行の無いものも 0 件で並べる
 */
async function filterCandidates(source, col) {
  const hint = col?.filterHint ?? col?.hint, kind = hint?.kind;
  if (!col || !source?.filterCandidates || !(col.fk || col.filterFk || kind === 'choice' || kind === 'bool')) return null;
  const rows = await source.filterCandidates(col.name);
  const out = rows.filter((x) => !(x.value instanceof Uint8Array));
  if (kind === 'choice') for (const v of hint.options) if (!out.some((x) => candKey(x.value) === candKey(v))) out.push({ value: v, label: null, count: 0 });
  if (kind === 'bool') for (const v of [1, 0]) if (!out.some((x) => candKey(x.value) === candKey(v))) out.push({ value: v, label: null, count: 0 });
  return out.map((x) => ({ ...x, bool: col.hint?.kind === 'bool' && (candKey(x.value) === '1' || candKey(x.value) === '0') }));
}

// ---------- グリッドのフック ----------
/** 開いている DB を信用しているか（Grid の trusted フック。外の画像・ほかの DB の参照・凝った形式の画像を許す） */
function trustedDb() { return !store.isUntrusted(state.dbName); }

function gridHooks(kind) {
  const isTable = kind === 't';
  return {
    trusted: trustedDb,
    onSelect: (s) => {
      // 「選んでいる」状態（スマホでは下をツールバーにする）は表のときだけ。カードの一覧ではシートのタブのまま
      document.body.classList.toggle('has-sel', !!s && !state.gallery);
      updateFormatButtons();
      state.gallery?.render().then(() => state.gallery?.reveal());
      sheetRowForm()?.render();
      dropUrlView();
      // 数式バーで次のセルを打っている最中（前のセルの保存が後から終わったとき）は、打った文字を上書きしない
      if (state.grid?.editing && document.activeElement === $('fx-input')) return;
      updateFx(s ?? undefined);
    },
    onEditState: (editing, text) => {
      document.body.classList.toggle('cell-editing', editing);
      // 書き直し始めたら（セルで打った・記号キーを押した）、✕ を ✓ に戻す
      clearEditError();
      const fx = $('fx-input');
      if (editing) { fx.value = text; fx.placeholder = state.grid.sink.placeholder; } else updateFx();
    },
    onError: (e) => toast(friendlyError(e.message), 'error'),
    // 結合したグループのセルを書き換えた（絞り込みで隠れた行も変わるので、何行変えたかを知らせる）
    onGroupRenamed: (n) => toast(tr('{0} 行を変更しました', [n])),
    // 読み直したら、カードの一覧のグループの表も
    onReload: reloadGroups,
    // 集計の列の幅を変えたら、グループの設定として保存する
    onGroupChange: () => saveView(state.key),
    // 1セルの入力を確定できなかった。スマホは数式バーで直す（引き受けたら true。PC はこれまで通りグリッドに任せる）
    onEditError: showEditError,
    // 新しい行を保存できなかった。スマホは ✓ を ✕ に変えて、下書きを取り消せるようにする
    onDraftError: () => { if (phone.matches) document.body.classList.add('edit-err'); },
    onInfo: (m) => toast(m),
    onUndo: doUndo,
    onRedo: doRedo,
    onHeaderMenu: (c, anchor) => headerMenu(c, anchor),
    // 列幅の変更も元に戻せるようにする（スプレッドシートと同じ）。別のシートに移っていたら保存値だけ戻す
    // changes: [{name, before, after}]。複数の列をまとめて変えたときも1回で戻る
    onColumnWidth: (key, changes) => {
      const apply = (pick) => {
        if (state.grid?.source.widthKey === key) { state.grid.setColWidths(Object.fromEntries(changes.map((x) => [x.name, pick(x)]))); return; }
        try {
          const all = JSON.parse(localStorage.getItem('w:' + key) || '{}');
          for (const x of changes) { const w = pick(x); if (w == null) delete all[x.name]; else all[x.name] = w; }
          localStorage.setItem('w:' + key, JSON.stringify(all));
        } catch { /* 無視 */ }
      };
      const sheet = state.key;
      undo.push({ label: tr('「{0}」の列幅の変更', [sheet.slice(2)]), sheet, col: changes[0].name, undoFn: () => apply((x) => x.before), redoFn: () => apply((x) => x.after) });
    },
    // 見出しと集計行の高さも元に戻せる。band: 'head' | 'sum'、before / after: 高さ（null は既定）
    onBandHeight: (band, key, before, after) => {
      const { store } = BANDS[band];
      const apply = (h) => {
        if (state.grid?.source.widthKey === key) { state.grid.setBandHeight(band, h); return; }
        try { if (h == null) localStorage.removeItem(store + key); else localStorage.setItem(store + key, String(h)); } catch { /* 無視 */ }
      };
      const sheet = state.key;
      const label = band === 'head' ? tr('「{0}」の見出しの高さの変更', [sheet.slice(2)]) : tr('「{0}」の集計行の高さの変更', [sheet.slice(2)]);
      undo.push({ label, sheet, undoFn: () => apply(before), redoFn: () => apply(after) });
    },
    // 見出しの折り返しも元に戻せる。before / after: 折り返す列の名前の配列
    onHeadWrap: (key, before, after) => {
      const apply = (names) => {
        if (state.grid?.source.widthKey === key) { state.grid.setHeadWrap(names); return; }
        try { if (names.length) localStorage.setItem('hw:' + key, JSON.stringify(names)); else localStorage.removeItem('hw:' + key); } catch { /* 無視 */ }
      };
      const sheet = state.key;
      undo.push({ label: tr('「{0}」の見出しの折り返し', [sheet.slice(2)]), sheet, undoFn: () => apply(before), redoFn: () => apply(after) });
    },
    // セルごとの書式も元に戻せる。before / after: 既定と違うセルのキーの配列
    onFormat: (name, key, before, after) => {
      updateFormatButtons(); refreshFormatViews();
      const store = CELL_FORMATS[name].store;
      const apply = (keys) => {
        if (state.grid?.source.widthKey === key) { state.grid.setFormatKeys(name, keys); updateFormatButtons(); refreshFormatViews(); return; }
        try { if (keys.length) localStorage.setItem(store + key, JSON.stringify(keys)); else localStorage.removeItem(store + key); } catch { /* 無視 */ }
      };
      const sheet = state.key, f = FORMAT_UI.find((x) => x.name === name);
      undo.push({ label: tr(f.undo, [sheet.slice(2)]), sheet, undoFn: () => apply(before), redoFn: () => apply(after) });
    },
    // 行の高さも同じく元に戻せる。changes: [{id: 行の見分け方, before, after}]
    onRowHeight: (key, changes) => {
      const apply = (pick) => {
        const map = Object.fromEntries(changes.map((x) => [x.id, pick(x)]));
        if (state.grid?.source.widthKey === key) { state.grid.setRowHeights(map); return; }
        try {
          const all = JSON.parse(localStorage.getItem('h:' + key) || '{}');
          for (const [id, h] of Object.entries(map)) { if (h == null) delete all[id]; else all[id] = h; }
          localStorage.setItem('h:' + key, JSON.stringify(all));
        } catch { /* 無視 */ }
      };
      const sheet = state.key;
      undo.push({ label: tr('「{0}」の行の高さの変更', [sheet.slice(2)]), sheet, undoFn: () => apply((x) => x.before), redoFn: () => apply((x) => x.after) });
    },
    // 主キーを書き換えて行の高さ・書式を移したら、そのデータの変更の記録に付け足し、一緒に戻す・やり直す
    onRowKeysMoved: (key, moves) => {
      const e = undo.last();
      if (!e) return;
      const move = async (pairs) => {
        const g = state.grid?.source.widthKey === key ? state.grid : null;
        if (g) { g.moveRowSettings(pairs); await g.refreshRowSettings(); return; }
        moveStoredRowSettings(key, pairs);
      };
      const { undoFn, redoFn } = e;
      e.undoFn = async () => { await undoFn(); await move(moves.map(([a, b]) => [b, a])); };
      e.redoFn = async () => { await redoFn(); await move(moves); };
    },
    onAddColumn: isTable ? (anchor) => quickAddColumn(anchor) : null,
    onContextMenu: (pos, range) => cellMenu(pos, range),
    onReadonlyEdit: (col) => toast(isTable ? (col ? tr('「{0}」は生成列のため編集できません', [col.name]) : tr('編集できません'))
      : state.source?.ops?.update && isGroupKey(state.source.view, col?.name) ? tr('結合したグループのセルをまとめて書き換えられるのは表だけです')
      : kind === 'v' ? viewReadonlyNotice()
      : tr('{0}の結果は編集できません。元のテーブルで編集してください', [KIND_NAME[kind]]), 'info', kind === 'v' ? 6000 : undefined),
    onBlobEdit: (r, c) => blobMenu(r, c),
    onBlobView: (r, c) => viewBlob(r, c),
    onProtectedEdit: (prots) => toast(tr('🔒 {0}（{1}）', [prots[0].note || tr('保護されています'), describe(state.model, prots[0])])),
    // 外部キーの列（表の列と、出どころが外部キーのビュー・クエリの列）なら参照先へ
    onCellCtrlClick: (r, c, row) => {
      const col = state.source.columns[c];
      if (!col?.fk || row.values[c] == null) return false;
      jumpToRef(col.fk, row.values[c]);
      return true;
    },
    // 値を選ぶ（外部キー・入力の補助）。表でも書き込めるビューでも（出すかは Grid.canPick が決める）
    onPick: (r, c, anchor) => valuePicker(r, c, anchor),
    onDeleteRows: isTable || (state.source?.editable && state.source?.ops?.delete) ? () => deleteSelectedRows() : null,
  };
}

function updateFx(s) {
  const g = state.grid;
  const ref = $('fx-ref'), fx = $('fx-input');
  if (!g || !state.source) { ref.textContent = ''; fx.value = ''; fx.readOnly = true; return; }
  // 見出しのセル（列そのもの）を選んでいるときは、どの列かだけを出す（セルの値はない）
  if (g.headSel) {
    const names = g.headCols().map((c) => g.cols[c].label ?? g.cols[c].name);
    ref.textContent = names.length > 1 ? tr('{0} 列', [names.length]) : tr('列「{0}」', [names[0] ?? '']);
    fx.value = ''; fx.readOnly = true; fx.classList.toggle('null', false); fx.placeholder = '';
    return;
  }
  s ??= { r: g.cur.r, c: g.cur.c, row: g.rowAt(g.cur.r), isNew: g.cur.r === g.newRowIndex, col: g.cols[g.cur.c], range: g.range() };
  const col = s.col;
  fx.inputMode = inputModeOf(col?.hint);
  const draft = s.isNew && g.hasDraft;
  ref.textContent = col ? (s.isNew ? (g.draft ? `✎ ${draft ? tr('未保存') : tr('新しい行')} · ${col.name}` : tr('＋ 行を追加（クリックか Enter）')) : tr('{0} · {1}行目', [col.label ?? col.name, s.r + 1])) : '';
  const v = s.isNew ? (g.draft ? g.draft.values[s.c] : undefined) : s.row?.values[s.c];
  fx.readOnly = !(s.isNew ? g.canInsert : g.canUpdate) || col?.readonly || v instanceof Uint8Array;
  fx.classList.toggle('null', false);
  // グリッドでフォームを開いたときと同じ文字列（下書きの未入力は空で、INSERT で入るものを placeholder に）
  fx.value = v instanceof Uint8Array ? tr('BLOB（{0} バイト）', [v.length]) : !col ? '' : s.isNew ? (g.draft ? g.formAt(s.r, s.c) : '') : s.row ? formText(v) : '';
  fx.placeholder = s.isNew && g.draft && v === undefined ? g.placeholderFor(s.c) : '';
  updateStatus(s.range);
}

function updateStatus(range) {
  const g = state.grid;
  const st = $('status');
  if (!g) { st.textContent = ''; return; }
  let text = tr('{0} 行', [g.rowCount.toLocaleString()]);
  if (range) {
    const cells = (Math.min(range.r1, g.rowCount - 1) - range.r0 + 1) * (range.c1 - range.c0 + 1);
    if (cells > 1 && cells <= 20000) {
      let sum = 0, n = 0;
      for (let r = range.r0; r <= Math.min(range.r1, g.rowCount - 1); r++) {
        const row = g.rowAt(r);
        if (!row) continue;
        for (let c = range.c0; c <= range.c1; c++) { const v = row.values[c]; if (typeof v === 'number') { sum += v; n++; } }
      }
      text = tr('選択 {0} セル', [cells.toLocaleString()]) + (n ? tr(' · 合計 {0} · 平均 {1}', [+sum.toFixed(10), +(sum / n).toFixed(4)]) : '') + ' · ' + text;
    }
  }
  st.textContent = text;
}

// ---------- 式ピッカー（数式バーの fx） ----------
// よく使う組み込み関数の説明。一覧そのものは PRAGMA function_list から取る（この DB で使えるものだけを出す）
const FN_HELP = {
  abs: ['abs(X)', tr('絶対値')], coalesce: ['coalesce(X, Y, …)', tr('最初の NULL でない値')], ifnull: ['ifnull(X, Y)', tr('X が NULL なら Y')],
  iif: [tr('iif(条件, 真, 偽)'), tr('条件で値を選ぶ')], nullif: ['nullif(X, Y)', tr('X と Y が同じなら NULL')],
  length: ['length(X)', tr('文字数')], lower: ['lower(X)', tr('小文字にする')], upper: ['upper(X)', tr('大文字にする')],
  trim: ['trim(X)', tr('前後の空白を取る')], ltrim: ['ltrim(X)', tr('先頭の空白を取る')], rtrim: ['rtrim(X)', tr('末尾の空白を取る')],
  substr: [tr('substr(X, 開始, 長さ)'), tr('部分文字列（1 始まり）')], replace: [tr('replace(X, 探す, 置換)'), tr('文字列を置き換える')],
  instr: [tr('instr(X, 探す)'), tr('見つかった位置（なければ 0）')], printf: [tr('printf(書式, …)'), tr('書式を指定して文字列に')], format: [tr('format(書式, …)'), tr('書式を指定して文字列に')],
  round: [tr('round(X, 桁)'), tr('四捨五入')], max: ['max(X, Y, …)', tr('最大値')], min: ['min(X, Y, …)', tr('最小値')],
  random: ['random()', tr('乱数（整数）')], typeof: ['typeof(X)', tr('値の型の名前')], hex: ['hex(X)', tr('16 進の文字列')],
  date: ["date('now')", tr('日付（YYYY-MM-DD）')], time: ["time('now')", tr('時刻（HH:MM:SS）')], datetime: ["datetime('now')", tr('日時')],
  julianday: ["julianday('now')", tr('ユリウス日（日数の差の計算に）')], strftime: ["strftime('%Y/%m', X)", tr('書式を指定して日時を文字列に')],
  unixepoch: ["unixepoch('now')", tr('UNIX 時刻（秒）')], json_extract: ["json_extract(X, '$.key')", tr('JSON から値を取り出す')],
  json_object: ["json_object('key', X, …)", tr('JSON オブジェクトを作る')], json_array: ['json_array(X, …)', tr('JSON 配列を作る')],
  concat: ['concat(X, Y, …)', tr('文字列をつなぐ')], concat_ws: [tr('concat_ws(区切り, X, …)'), tr('区切り文字でつなぐ')],
};
const EXPR_CONSTS = [
  ['NULL', tr('値なし')], ['CURRENT_TIMESTAMP', tr('今の日時（UTC）')], ['CURRENT_DATE', tr('今日の日付（UTC）')], ['CURRENT_TIME', tr('今の時刻（UTC）')],
  ['TRUE', '1'], ['FALSE', '0'], ['CASE WHEN  THEN  ELSE  END', tr('条件で値を分ける')], [' || ', tr('文字列をつなぐ')],
];
let fnListCache = null;
async function scalarFunctions() {
  if (fnListCache) return fnListCache;
  try {
    const rows = (await db.query(`SELECT DISTINCT name FROM pragma_function_list WHERE builtin = 1 AND type = 's' ORDER BY name`)).rows.map(([n]) => n);
    // 内部向けのもの（sqlite_ や全文検索の補助など）は出さない
    fnListCache = rows.filter((n) => !/^(sqlite_|fts|rtree|geopoly|likelihood|likely|unlikely|load_extension)/.test(n));
  } catch { fnListCache = Object.keys(FN_HELP).sort(); }
  return fnListCache;
}

/** fx：列・関数・定数を選んで、数式バーに =式 を組み立てる */
async function exprPicker(anchor) {
  const fx = $('fx-input');
  if (!state.source) return;
  const g = state.grid;
  // BLOB が入っているセルは式を書けないので、BLOB の操作を出す
  if (g && g.rowAt(g.cur.r)?.values[g.cur.c] instanceof Uint8Array) { blobMenu(g.cur.r, g.cur.c, anchor); return; }
  if (fx.readOnly) { toast(tr('このセルは編集できません')); return; }
  const fns = await scalarFunctions();
  const fileRow = g && g.acceptsBlob(g.cur.c) && g.canEdit(g.cur.r, g.cur.c)
    ? el('button.btn.sm.expr-file', { type: 'button', on: { mousedown: (e) => e.preventDefault(), click: () => { closePopover(); loadFileInto(g.cur.r, g.cur.c); } } }, tr('⤒ ファイルから読み込む…（BLOB）'))
    : null;
  const onNew = g && g.cur.r === g.newRowIndex;
  // スマホ：開く前に打っていた入力欄（数式バーかセル）とカーソル位置を覚えておく。
  // セルで打っていたなら、検索欄へ移っても確定しない（数式バーとセルは同じ文字なので、位置はどちらのものでも使える）
  const ae = document.activeElement;
  const typing = phone.matches && g && (ae === fx || ae === g.sink) ? { input: ae, a: ae.selectionStart, b: ae.selectionEnd } : null;
  if (typing?.input === g?.sink && g.editing) g.sinkFocusKeep = true;
  let picked = false;
  const groups = {
    [tr('関数')]: [...fns.filter((n) => FN_HELP[n]), ...fns.filter((n) => !FN_HELP[n])].map((n) => ({
      // スプレッドシートと同じく関数名は大文字で見せる（SQLite は大文字小文字を区別しない）
      key: n, label: n.toUpperCase(), insert: `${n.toUpperCase()}()`, caret: -1,
      sig: (FN_HELP[n]?.[0] ?? `${n}(…)`).replace(/^\w+/, (m) => m.toUpperCase()), hint: FN_HELP[n]?.[1] ?? tr('SQLite の組み込み関数') })),
    [tr('列')]: dataCols().map((c) => ({ key: c.name, label: c.name, insert: q(c.name), sig: q(c.name), hint: tr('同じ行の「{0}」の値{1}', [c.name, c.type ? tr('（{0}）', [c.type]) : '']) })),
    [tr('定数・構文')]: EXPR_CONSTS.map(([v, h]) => ({ key: v, label: v.trim(), insert: v, sig: v.trim(), hint: h, caret: v.startsWith('CASE') ? -'  THEN  ELSE  END'.length + 1 : 0 })),
  };
  let tab = tr('関数'), active = 0, items = [];
  const search = el('input.expr-search.pop-search', { placeholder: tr('関数や列を検索'), spellcheck: false });
  const tabs = el('div.expr-tabs');
  const list = el('div.expr-list.sheet-scroll');
  // 右側：選んでいる項目の説明（スプレッドシートの関数ヘルプのカード）
  const help = el('div.expr-help.sheet-scroll');
  const note = el('div.expr-note', onNew ? tr('新しい行の式では列は使えません。') : tr('選ぶと数式バーに入ります。数式バーで Enter を押すと確定します。'));
  const insert = (it) => {
    picked = true;
    closePopover();
    let v = fx.value, a = typing?.a ?? fx.selectionStart ?? v.length, b = typing?.b ?? fx.selectionEnd ?? v.length;
    // 式でなければ = から始める（全体が選ばれていたら置き換え、そうでなければ今の値は残さない）
    if (!v.startsWith('=')) { v = '='; a = b = 1; }
    const text = v.slice(0, a) + it.insert + v.slice(b);
    const pos = a + it.insert.length + (it.caret || 0);
    fx.value = text;
    fx.focus();
    fx.setSelectionRange(pos, pos);
    // スマホは数式バーの入力をそのままセルの編集に映す（✓・Enter・ほかのタップで確定）
    if (phone.matches) fx.dispatchEvent(new Event('input', { bubbles: true }));
  };
  const render = () => {
    const s = search.value.trim().toLowerCase();
    items = s ? Object.values(groups).flat().filter((it) => it.key.toLowerCase().includes(s) || it.hint.toLowerCase().includes(s)) : groups[tab];
    active = Math.min(active, Math.max(0, items.length - 1));
    tabs.replaceChildren(...Object.keys(groups).map((t) => el('button.expr-tab', {
      class: !s && t === tab ? 'on' : '', type: 'button',
      on: { mousedown: (e) => e.preventDefault(), click: () => { tab = t; search.value = ''; active = 0; render(); } },
    }, t)));
    list.replaceChildren(...items.map((it, i) => el('button.expr-item', {
      class: i === active ? 'on' : '', type: 'button',
      on: { mousedown: (e) => e.preventDefault(), click: () => insert(it), mouseenter: () => { if (active !== i) { active = i; mark(); } } },
    }, el('span.mono.expr-label', it.label))));
    if (!items.length) list.append(el('div.expr-empty', tr('見つかりません')));
    mark();
  };
  // 選択の印と説明だけ更新する（一覧は作り直さない）
  const mark = () => {
    [...list.children].forEach((b, i) => b.classList.toggle('on', i === active));
    list.children[active]?.scrollIntoView({ block: 'nearest' });
    const it = items[active];
    help.replaceChildren(...(it ? [el('div.expr-sig.mono', it.sig), el('div.expr-desc', it.hint)] : []));
  };
  search.addEventListener('input', () => { active = 0; render(); });
  search.addEventListener('keydown', (e) => {
    if (e.key === 'ArrowDown') { e.preventDefault(); active = Math.min(items.length - 1, active + 1); mark(); }
    if (e.key === 'ArrowUp') { e.preventDefault(); active = Math.max(0, active - 1); mark(); }
    if (isEnter(e) && items[active]?.run) { e.preventDefault(); insert(items[active]); }
  });
  render();
  popover(anchor, el('div.expr-picker', fileRow, search, tabs, el('div.expr-body', list, help), note), {
    className: 'expr-pop',
    // スマホで何も選ばずに閉じたら、打っていた入力欄に戻る
    onClose: () => {
      if (picked || !typing) return;
      refocus(typing.input);
      g.sinkFocusKeep = false;
    },
  });
  if (!narrow.matches) search.focus(); // スマホは検索欄に入らない（popover() の .pop-search と同じ）
}

// 確定の Enter か。日本語入力の変換を確定する Enter は除く
// （iPhone の Safari は変換の確定でも isComposing が false の keydown を送ってくる。そのときの keyCode は 229）
function isEnter(e) {
  return e.key === 'Enter' && !e.isComposing && e.keyCode !== 229;
}

function onFxKey(e) {
  const g = state.grid;
  if (!g) return;
  if (isEnter(e)) {
    e.preventDefault();
    if (phone.matches) { continueInFx(e.target); return; }
    if (!e.target.readOnly) {
      const onNew = g.cur.r === g.newRowIndex;
      g.setCurrent(e.target.value).then(() => { onNew ? g.moveTo(g.cur.r, g.cur.c + 1) : g.moveTo(g.cur.r + 1, g.cur.c); g.focus(); });
    }
  } else if (e.key === 'Escape') { if (g.editing) g.cancelEdit(); updateFx(); g.focus(); }
}

// ======================================================================
// スマホの入力（狭い画面かつタッチ端末）
// 選んだセルの値は下の数式バーで打つ。打った文字は入力中としてセルに映り、Enter・✓・ほかのタップで確定する。
// 確定できなければ ✓ が ✕（やめる）に変わる。iPhone がキーボードを閉じないよう、カーソルの動かし方に気をつけている
// ======================================================================

// data-keep-input の付いたボタン（✓ ✕ 記号キー fx 左上）は、押しても入力欄から離れたことにしない。
// iPhone は押した瞬間に入力欄からフォーカスを外す（pointerdown を止めても外す）ので、その離脱を「確定」に数えない
let keepInputUntil = 0;
const tappingKeepInput = () => performance.now() < keepInputUntil;
for (const type of ['pointerdown', 'mousedown']) {
  document.addEventListener(type, (e) => {
    if (!e.target.closest?.('[data-keep-input]')) return;
    e.preventDefault();
    keepInputUntil = performance.now() + 1000;
  }, true);
}

// シート画面では、画面の左右端から始まるタッチを止めて、iPhone Safari の「端からスワイプで戻る・進む」をさせない
const EDGE_SWIPE = 10;
document.addEventListener('touchstart', (e) => {
  if (document.body.classList.contains('at-home') || e.touches.length !== 1) return;
  const x = e.touches[0].clientX;
  if (x < EDGE_SWIPE || x > innerWidth - EDGE_SWIPE) e.preventDefault();
}, { passive: false, capture: true });

// いま打っている入力欄（最後にフォーカスした数式バーかセル）
let lastTyping = null;
document.addEventListener('focusin', (e) => {
  if (e.target.id === 'fx-input' || e.target.classList?.contains('grid-sink')) lastTyping = e.target;
}, true);
const typingIn = () => (lastTyping?.isConnected && lastTyping) || state.grid?.sink;

// 入力欄にカーソルを戻す（タップの中で呼べば、iPhone でもキーボードを閉じない）
function refocus(input) {
  if (input && document.activeElement !== input) input.focus({ preventScroll: true });
}

function caretToEnd(input) {
  const n = input.value.length;
  input.setSelectionRange(n, n);
}

// ---------- 数式バー ----------
function onFxFocus(e) {
  // セルの編集から移ってきたときの「確定しない」を戻す
  if (state.grid) state.grid.sinkFocusKeep = false;
  // スマホは続きから打てるよう末尾にカーソル。PC は今まで通り全体を選ぶ
  if (phone.matches) caretToEnd(e.target); else e.target.select();
}

// セルで編集中に数式バーをタップしても、そこで確定せず数式バーで続ける
function onFxPointerDown() {
  const g = state.grid;
  if (phone.matches && g?.editing && document.activeElement === g.sink) g.sinkFocusKeep = true;
}

// 打った文字を、入力中のセルにそのまま映す
function onFxInput(e) {
  const g = state.grid, fx = e.target;
  if (!phone.matches || !g || fx.readOnly) return;
  // 編集を始めると数式バーがセルの元の値に戻されるので、打った文字と位置を先に取っておく
  const text = fx.value, a = fx.selectionStart, b = fx.selectionEnd;
  clearEditError();
  if (!g.editing && !g.beginEdit('edit')) return;
  if (fx.value !== text) { fx.value = text; fx.setSelectionRange(a, b); }
  g.sink.value = text;
  g.placeSink();
}

// ほかの所へ移ったら確定（入力欄まわりのボタン・fx のメニュー・セルの入力欄へ移るときは除く）
function onFxBlur() {
  const g = state.grid;
  if (!phone.matches || !g) return;
  setTimeout(() => {
    const a = document.activeElement, fx = $('fx-input');
    if (!g.editing || a === fx || a === g.sink || a?.closest?.('.popover') || tappingKeepInput()) return;
    // 確定できなかった値のままなら、離れただけでもう一度確定しようとしない（同じエラーを繰り返さない）
    if (hasEditError()) return;
    g.commitEdit({ move: null });
  }, 0);
}

// Enter：確定して下のセルへ移り、数式バーのまま続けて編集する（キーボードを閉じない）。何も打っていなければ下へ移るだけ。
// 保存を待たずに次の編集を始め（待つ間に iPhone がキーボードを閉じないように）、保存できなければ失敗したセルの編集に戻る
function continueInFx(fx) {
  const g = state.grid;
  clearEditError();
  if (g.editing) g.commitEdit({ move: 'down' });
  else g.moveTo(g.cur.r + 1, g.cur.c);
  if (!g.editing && g.beginEdit('edit')) { fx.value = g.sink.value; caretToEnd(fx); }
  refocus(fx);
}

// ---------- ボタン ----------
// ✎：選んだセルの編集を始め、数式バーで打つ
function phoneEditInFx() {
  const g = state.grid, fx = $('fx-input');
  if (!g || !g.beginEdit('edit')) return;
  fx.value = g.sink.value;
  fx.focus();
}

// ✓：確定する。確定できたときだけ入力を終え、できなければ数式バーのまま直せるように残す
async function commitPhoneEdit() {
  const g = state.grid, fx = $('fx-input');
  if (!g) return;
  if (g.editing) {
    if (typingIn() === fx) refocus(fx); // タップで外れたカーソルを、タップの中で戻しておく
    await g.commitEdit({ move: null });
    if (g.editing) return;
  }
  if (document.activeElement === fx) fx.blur();
}

// ✕：確定できなかった入力をやめて元の値に戻し、入力も終える
function cancelPhoneEdit() {
  const g = state.grid;
  clearEditError();
  if (g?.editing) g.cancelEdit();
  // 保存できなかった新しい行は、下書きごと捨てる（スマホには Esc がないので、ここが唯一の取り消し）
  if (g && g.cur.r === g.newRowIndex) g.cancelDraft();
  const fx = $('fx-input');
  if (document.activeElement === fx) fx.blur();
  updateFx();
}

// 記号キー：打っている入力欄（数式バーかセル）のカーソル位置に入れる
function insertSym(k) {
  const g = state.grid;
  if (!g) return;
  const target = typingIn();
  if (target === g.sink && !g.editing && !g.editByTouch()) return;
  refocus(target);
  target.setRangeText(k, target.selectionStart, target.selectionEnd, 'end');
  target.dispatchEvent(new Event('input', { bubbles: true }));
}

// 左上：ふだんは ‹ ホームへ。何か選んでいる間は ✓ 確定して選択を解除、
// 確定できなかった入力があるときは ✕ 入力をやめて選択を解除（数式バーの右の ✓ / ✕ と同じ切り替え）
function onHomeBtn() {
  const g = state.grid;
  if (!phone.matches || !g || !document.body.classList.contains('has-sel')) { goHome(); return; }
  if (hasEditError()) cancelPhoneEdit();
  g.deselect();
}

// ---------- 確定できなかったとき ----------
// グリッドの onEditError：スマホなら知らせ方とカーソルを引き受け、✓ を ✕ に変える（PC はグリッドに任せる）
function showEditError(err) {
  if (!phone.matches) return false;
  const g = state.grid, fx = $('fx-input'), col = g.cols[g.editing.c];
  // 型が合わないときは、どの列に何を入れればよいかを伝える
  toast(/datatype mismatch/i.test(err.message)
    ? tr('「{0}」は {1} の列です。合う値を入れてください', [col.name, col.type || tr('型のある')])
    : friendlyError(err.message), 'error');
  document.body.classList.add('edit-err');
  fx.value = g.sink.value;
  // キーボードが出たままなら、そのまま数式バーで直せるように（閉じていれば数式バーのタップで出る）
  if (document.documentElement.classList.contains('kb-open')) refocus(fx);
  if (document.activeElement === fx) caretToEnd(fx);
  return true;
}

// 確定できなかった入力を直している最中か（✓ の代わりに ✕ を出している間）
function hasEditError() {
  return document.body.classList.contains('edit-err');
}

function clearEditError() {
  if (!hasEditError()) return;
  document.body.classList.remove('edit-err');
  state.grid?.sink.classList.remove('invalid');
}

/**
 * 見出しのメニュー。選んでいる段で中身を分ける（どちらでもなければ見出しのセルを選んでから）
 * - 見出しのセル：列そのもの（並べ替え・絞り込み・幅・名前・削除など）
 * - 列全体：その列のデータのセル（書式・コピー・貼り付け・クリア・保護など）
 */
function headerMenu(c, anchor) {
  const g = state.grid;
  let stage = g.headStage(c);
  if (!stage) { g.selectHead(c, false); stage = 'head'; }
  return stage === 'head' ? headCellMenu(c, anchor) : columnDataMenu(c, anchor);
}

/** 見出しのセル（列そのもの）のメニュー。複数選んでいれば、複数列ならではの項目だけ */
function headCellMenu(c, anchor) {
  const g = state.grid;
  const col = state.source.columns[c];
  const isTable = state.key[0] === 't';
  const at = anchor instanceof Element ? anchor : $('sheet-head');
  const cols = g.headCols().includes(c) ? g.headCols() : [c];
  if (cols.length === 1 && col.agg) return aggHeaderMenu(c, anchor);
  const copyName = { label: tr('列名をコピー'), icon: '⧉', kbd: `${MOD}C`, action: () => g.copy() };
  if (cols.length > 1) {
    const names = cols.map((i) => state.source.columns[i]).filter((x) => !x.agg).map((x) => x.name);
    const items = [
      { header: tr('{0} 列', [cols.length]) },
      { label: tr('{0} 列を隠す', [cols.length]), icon: '◌', disabled: !canHide(names), action: () => hideColumns(names) },
      '-', sizeItem('col', cols, anchor), headWrapItem(names),
      '-', copyName,
    ];
    if (isTable) items.push('-',
      { label: tr('{0} 列を削除…', [cols.length]), icon: '🗑', danger: true, disabled: state.model.columns.length <= names.length, action: () => dropColumns(names) });
    return menu(anchor, items);
  }
  const lb = sheetLabel();
  const items = [
    { header: tr('列「{0}」', [col.name]) },
    { label: tr('昇順に並べ替え'), icon: '↑', action: () => pushSort(col.name, 'asc') },
    { label: tr('降順に並べ替え'), icon: '↓', action: () => pushSort(col.name, 'desc') },
    visibleSorts(viewOf(state.key)).some((s) => s.col === col.name) ? { label: tr('この列の並べ替えを解除'), icon: '⇅', action: () => removeSort(col.name) } : null,
    { label: tr('絞り込み…'), icon: '⏷', action: () => filterPopover(at, col.name) },
    groupItem(col),
    { label: tr('集計行…'), icon: 'Σ', action: () => columnsMenu($('vb-cols')) },
    inputItem(col, anchor),
    !lb.sql && lb.set?.length === 1 && lb.set[0] === col.name
      ? { label: tr('ラベル列を自動に戻す'), icon: icon('label'), action: () => chooseLabel(null) }
      : !lb.sql && lb.set?.includes(col.name)
        ? { label: tr('ラベル列から外す'), icon: icon('label'), action: () => chooseLabelColumns(lb.set.filter((n) => n !== col.name)) }
        : { label: tr('ラベル列にする'), icon: icon('label'), action: () => chooseLabelColumns([col.name]) },
    !lb.sql && lb.set && !lb.set.includes(col.name)
      ? { label: tr('ラベル列に加える'), icon: icon('label'), action: () => chooseLabelColumns([...lb.set, col.name]) } : null,
    '-',
    { label: tr('この列を隠す'), icon: '◌', disabled: !canHide([col.name]), action: () => hideColumns([col.name]) },
    sizeItem('col', [c], anchor), headWrapItem([col.name]),
    '-', copyName,
  ];
  if (isTable) {
    items.push('-',
      { label: tr('列の設定…'), icon: '⚙', action: () => togglePanel(true, col.name) },
      { label: tr('名前を変更…'), icon: '✎', action: () => renameColumn(col.name, anchor) },
      { label: tr('列を追加…'), icon: tr('＋'), action: () => quickAddColumn(at) });
    if (col.fk) {
      items.push('-',
        { label: tr('参照先「{0}」を開く', [col.fk.table]), icon: '→', action: () => showSheet('t:' + col.fk.table) },
        { label: tr('「{0}」を結合したクエリを作成', [col.fk.table]), icon: '⋈', action: () => joinQuery(col) });
    }
    items.push('-', { label: tr('列を削除…'), icon: '🗑', danger: true, disabled: state.model.columns.length <= 1, action: () => dropColumn(col.name) });
  }
  menu(anchor, items.filter(Boolean));
}

/** 列全体（その列のデータのセル）のメニュー */
function columnDataMenu(c, anchor) {
  const g = state.grid;
  const isTable = state.key[0] === 't';
  const at = anchor instanceof Element ? anchor : $('sheet-head');
  const cols = g.resizeCols(c);
  const names = cols.map((i) => state.source.columns[i]).filter((x) => !x.agg).map((x) => x.name);
  const col = state.source.columns[c];
  const items = [
    { header: cols.length > 1 ? tr('{0} 列のデータ', [cols.length]) : tr('「{0}」のデータ', [col.agg ? col.label : col.name]) },
    // 集計の列だけなら書式は付けられない
    ...(names.length ? cellFormatItems() : []),
    ...cellSection('col'),
  ];
  items.push('-', sizeItem('col', cols, anchor));
  if (isTable && names.length) items.push('-',
    { label: cols.length > 1 ? tr('{0} 列を保護…', [cols.length]) : tr('列を保護…'), icon: '🔒', action: () => protect({ kind: 'cols', cols: names }, at) });
  menu(anchor, [...items, ...linkItems()]);
}

/** 列メニューの「この列でグループ化」：グループのキーに足す（キーならキーから外す）。BLOB の列はキーにできない */
function groupItem(col) {
  if (/BLOB/i.test(col.type || '')) return null;
  const v = viewOf(state.key);
  if (isGroupKey(v, col.name)) return { label: tr('グループから外す'), icon: icon('group'), action: () => {
    v.groups = v.groups.filter((x) => x.col !== col.name);
    dropAggIfNoGroups(v);
    reloadSheet();
  } };
  return { label: tr('この列でグループ化'), icon: icon('group'), action: () => { addGroupKey(v, col.name); reloadSheet(); } };
}

/** 行の集計の列の列メニュー：集計の値でのグループの並べ替え・絞り込み、幅、集計の設定 */
function aggHeaderMenu(c, anchor) {
  const v = viewOf(state.key), at = anchor instanceof Element ? anchor : $('sheet-head');
  const sortBy = (dir) => { v.aggSort = dir; reloadSheet(); };
  menu(anchor, [
    { header: aggLabel(v.agg) },
    { label: tr('昇順に並べ替え'), icon: '↑', action: () => sortBy('asc') },
    { label: tr('降順に並べ替え'), icon: '↓', action: () => sortBy('desc') },
    v.aggSort ? { label: tr('この列の並べ替えを解除'), icon: '⇅', action: () => sortBy(null) } : null,
    { label: tr('絞り込み…'), icon: '⏷', action: () => aggFilterPopover(at) },
    '-', sizeItem('col', [c], anchor),
    '-', { label: tr('集計の設定…'), icon: 'Σ', action: () => groupMenu($('vb-group')) },
  ].filter(Boolean));
}

/** 集計の値での絞り込みの表示（例「合計（価格） ＞ より大きい 300」） */
function aggFilterText(v) {
  const f = v.aggFilter, op = FILTER_OPS.find((o) => o.id === f.op);
  return `${aggLabel(v.agg)} ${op?.label ?? f.op}${op?.noValue ? '' : ' ' + f.value}`;
}

/** 集計の値での絞り込み（条件に合うグループだけ残す） */
function aggFilterPopover(anchor) {
  const v = viewOf(state.key), cur = v.aggFilter ?? { op: 'gt', value: '' };
  const opSel = el('select.input', FILTER_OPS.filter((o) => project.AGG_FILTER_OPS.includes(o.id)).map((o) => el('option', { value: o.id, selected: o.id === cur.op }, o.label)));
  const val = el('input.input', { value: cur.value ?? '', placeholder: tr('値'), inputmode: 'decimal' });
  const sync = () => { val.hidden = FILTER_OPS.find((o) => o.id === opSel.value)?.noValue; };
  opSel.addEventListener('change', sync); sync();
  const done = (f) => { v.aggFilter = f; closePopover(); reloadSheet(); };
  popover(anchor, el('form.filter-form', { tabindex: -1, autofocus: true, on: { submit: (e) => { e.preventDefault(); done({ op: opSel.value, value: val.value }); } } },
    el('div.ask-title', tr('絞り込み（{0}）', [aggLabel(v.agg)])), el('p.muted', tr('条件に合うグループだけを残します')), opSel, val,
    el('div.ask-actions',
      v.aggFilter ? el('button.btn.danger-text', { type: 'button', on: { click: () => done(null) } }, tr('解除')) : null,
      el('span.grow'),
      el('button.btn.primary', { type: 'submit' }, tr('適用')))));
}

/**
 * 「列の幅を変更…」「行の高さを変更…」。選ぶと同じ場所にサブメニュー（数値で指定・データに合わせる）を出す。
 * kind が 'col' なら targets は列の番号の並び、'row' なら [基準の行]（行ごと選んでいればその範囲が対象）
 */
/** 列メニューの「見出しを折り返す」：names の列の見出しの折り返しを切り替える（すべて折り返していれば外す） */
function headWrapItem(names) {
  const g = state.grid, on = names.length > 0 && names.every((n) => g.isHeadWrap(n));
  return { label: tr('見出しを折り返す'), icon: on ? '✓' : '', disabled: !names.length, action: () => g.toggleHeadWrap(names, !on) };
}

function sizeItem(kind, targets, anchor) {
  const g = state.grid, col = kind === 'col';
  const at = anchor instanceof Element ? anchor : (anchor?.x != null ? anchor : $('sheet-head'));
  const askAt = anchor instanceof Element ? anchor : $('sheet-head');
  const byNumber = async () => {
    const cur = Math.round(col ? g.colW(targets[0]) : g.rowH(targets[0]));
    const v = await ask(askAt, {
      title: col ? tr('列の幅（px）') : tr('行の高さ（px）'), value: String(cur),
      validate: (s) => /^\d+(\.\d+)?$/.test(s) && +s > 0 ? null : tr('正の数を入力してください'),
    });
    if (v == null) return;
    if (col) g.setColsWidth(targets, +v); else await g.setRowsHeight(targets[0], +v);
  };
  const fit = () => (col ? g.autoFit(targets[0], targets) : g.autoFitRows(targets[0]));
  return {
    label: col ? tr('列の幅を変更…') : tr('行の高さを変更…'), icon: col ? '↔' : '↕',
    // menu はクリックで閉じてから action を呼ぶので、次の描画で開き直す
    action: () => setTimeout(() => menu(at, [
      { label: tr('数値で指定…'), icon: '#', action: byNumber },
      { label: tr('データに合わせる'), icon: '⤢', action: fit },
    ]), 0),
  };
}

async function renameColumn(name, anchor) {
  const to = await ask(anchor instanceof Element ? anchor : $('sheet-head'), {
    title: tr('列名を変更'), value: name, okLabel: tr('変更'),
    validate: (v) => !v ? tr('名前を入力してください') : v !== name && state.model.columns.some((c) => c.name === v) ? tr('「{0}」は既にあります', [v]) : null,
  });
  if (!to || to === name) return;
  const table = state.model.name;
  try {
    await renameWithUndo({ fromTable: table, toTable: table, cols: [[name, to]] });
  } catch (e) { toast(friendlyError(e.message), 'error'); }
}

function dropColumn(name) { return dropColumns([name]); }

/** 列を削除する。複数なら1回の確認・1回の作り直しでまとめて */
async function dropColumns(names) {
  const many = names.length > 1;
  const title = many ? tr('{0} 列（{1}）を削除しますか？', [names.length, names.join('、')]) : tr('列「{0}」を削除しますか？', [names[0]]);
  const body = many ? tr('これらの列のデータはすべて失われ、元に戻せません。') : tr('この列のデータはすべて失われ、元に戻せません。');
  if (!await confirmDialog({ title, body, okLabel: tr('削除'), danger: true })) return;
  const m = state.model;
  const gone = (n) => names.includes(n);
  try {
    // キー・制約に含まれる列は ALTER TABLE DROP COLUMN できないので作り直す。複数列も1回の作り直しで
    const inKey = names.some((name) => m.pk.includes(name) || m.uniques.some((u) => u.includes(name)) || m.fks.some((f) => f.cols.includes(name)) || m.indexes.some((i) => i.cols.includes(name)));
    if (inKey || many) {
      const { migrationSql } = await import('./schema.js');
      const next = JSON.parse(JSON.stringify(m));
      next.columns = next.columns.filter((c) => !gone(c.name)).map((c) => ({ ...c, from: c.name }));
      next.pk = next.pk.filter((n) => !gone(n));
      next.uniques = next.uniques.map((u) => u.filter((n) => !gone(n))).filter((u) => u.length);
      next.fks = next.fks.filter((f) => !f.cols.some(gone));
      if (!next.pk.length) next.withoutRowid = false;
      await db.rebuild(migrationSql(m, next).map((sql) => ({ sql })));
    } else {
      await db.exec(`ALTER TABLE ${q(m.name)} DROP COLUMN ${q(names[0])}`);
    }
    undo.clear();
    const v = viewOf(state.key);
    v.sorts = v.sorts.filter((s) => !gone(s.col));
    v.filters = v.filters.filter((f) => !gone(f.col));
    mapGroupCols(v, (c) => (gone(c) ? null : c));
    await reloadSheet();
  } catch (e) { toast(friendlyError(e.message), 'error'); }
}

function quickAddColumn(anchor) {
  const m = state.model;
  const name = el('input.input', { placeholder: tr('列名'), autofocus: true, value: uniqueName(tr('列'), m.columns.map((c) => c.name)) });
  const type = el('select.input', TYPES.map((t) => el('option', { value: t, selected: t === 'TEXT' }, t)));
  const nn = el('input', { type: 'checkbox' });
  const dflt = el('input.input.mono', { placeholder: tr('既定値（任意）例: 0 / 文字列 / =CURRENT_TIMESTAMP') });
  const fkSel = el('select.input', el('option', { value: '' }, tr('外部キーなし')), tableNames().map((t) => el('option', { value: t }, `→ ${t}`)));
  const err = el('div.field-error');
  const submit = async () => {
    const n = name.value.trim();
    if (!n) { err.textContent = tr('列名を入力してください'); return; }
    if (m.columns.some((c) => c.name === n)) { err.textContent = tr('「{0}」は既にあります', [n]); return; }
    let def = `${q(n)} ${type.value}`;
    if (nn.checked) def += ' NOT NULL';
    // セルのフォームと同じ書き方：普通の文字は値、= で始まれば式、空は既定値なし
    const d = formToDefault(dflt.value, type.value);
    if (d != null) def += ` DEFAULT ${d}`;
    if (fkSel.value) def += ` REFERENCES ${q(fkSel.value)}`;
    try {
      if (constantDefault(d)) await db.exec(`ALTER TABLE ${q(m.name)} ADD COLUMN ${def}`);
      else {
        // 式や CURRENT_* の既定値は ALTER TABLE ADD COLUMN で使えないので、データを保ったまま表を作り直す
        const next = JSON.parse(JSON.stringify(m));
        next.columns = next.columns.map((c) => ({ ...c, from: c.name }));
        next.columns.push({ name: n, type: type.value, notnull: nn.checked, defaultSql: d, check: null, collate: null, generated: null, from: null });
        if (fkSel.value) next.fks.push({ cols: [n], table: fkSel.value, refCols: [], onDelete: 'NO ACTION', onUpdate: 'NO ACTION' });
        const stmts = migrationSql(m, next);
        // 単純な列の追加だと思っているはずなので、作り直すことと実行する SQL を見せてから
        const ok = await confirmDialog({
          title: tr('列を追加するために、テーブルを作り直しますか？'),
          body: tr('既定値が式や CURRENT_TIMESTAMP などの列は ALTER TABLE で追加できないため、新しい定義でテーブルを作り直し、データをコピーします。外部キー違反があれば元に戻します。'),
          code: stmts.join(';\n') + ';',
          okLabel: tr('作り直して追加'),
        });
        if (!ok) return;
        await db.rebuild(stmts.map((sql) => ({ sql })));
        undo.clear();
      }
      closePopover();
      await reloadSheet();
      state.grid?.moveTo(state.grid.cur.r, state.grid.cols.length - 1);
    } catch (e) { err.textContent = friendlyError(e.message); }
  };
  popover(anchor, el('form.add-col', { on: { submit: (e) => { e.preventDefault(); submit(); } } },
    el('div.ask-title', tr('列を追加')),
    name, type,
    el('label.chk', nn, tr('必須（NOT NULL）')),
    dflt, fkSel, err,
    el('div.ask-actions',
      el('button.btn.link', { type: 'button', on: { click: () => { closePopover(); togglePanel(true); state.panel?.addColumn(); } } }, tr('詳細設定…')),
      el('span.grow'),
      el('button.btn.primary', { type: 'submit' }, tr('追加')))), { align: 'end' });
  setTimeout(() => name.select(), 0);
}

async function joinQuery(col) {
  const m = state.model;
  const ref = await readTable(col.fk.table);
  const a = 'a', b = 'b';
  const { cols = [col.name], refCols = [col.fk.refCol] } = col.fk; // 複合外部キーは組の列すべてで結合する
  const sel = [`${a}.*`, ...ref.columns.filter((c) => !refCols.includes(c.name)).map((c) => `${b}.${q(c.name)} AS ${q(`${ref.name}.${c.name}`)}`)];
  const on = cols.map((name, i) => `${b}.${q(refCols[i])} = ${a}.${q(name)}`).join(' AND ');
  const sql = `SELECT ${sel.join(',\n       ')}\nFROM ${q(m.name)} AS ${a}\nLEFT JOIN ${q(ref.name)} AS ${b} ON ${on}`;
  await newQuery(sql, `${m.name}×${ref.name}`);
}

async function jumpToRef(fk, value) {
  const key = 't:' + fk.table;
  Object.assign(viewOf(key), { sorts: [], filters: [{ col: fk.refCol, op: 'eq', value: String(value) }] });
  await showSheet(key);
  toast(tr('「{0}」の {1} = {2} を表示しています（チップの × で解除）', [fk.table, fk.refCol, value]));
}

/** 操作する表：シートの表か、カードで外部キーからたどった参照先の表 */
const sheetCtx = () => ({ grid: state.grid, source: state.source, detail: sheetRowForm() });

function fkPicker(r, c, anchor, ctx = sheetCtx()) {
  if (ctx.grid.editing) ctx.grid.cancelEdit();
  const col = ctx.source.columns[c];
  const fk = col.fk;
  // 複合外部キーは組になる列すべてに、参照先の同じ行の値をまとめて入れる
  const pairs = (fk.cols ?? [col.name]).map((name, i) => [ctx.source.columns.findIndex((x) => x.name === name), (fk.refCols ?? [fk.refCol])[i]])
    .filter(([ci]) => ci === c || (ci >= 0 && !ctx.source.columns[ci].readonly));
  const refSel = pairs.map(([, rc]) => `__l0.${q(rc)}`);
  // ラベルは組の最初の列に出す（labelColumns と同じ）
  const labelName = fk.cols?.[0] ?? col.name;
  const labelX = ctx.source.labelCols.get(labelName);
  const labelC = ctx.source.columns.findIndex((x) => x.name === labelName);
  const choose = (vals, label) => {
    closePopover();
    return putValues(ctx, r, pairs.map(([ci], i) => ({ c: ci, value: vals[i], label: ci === labelC ? label : undefined })), c);
  };
  searchPopover(anchor, {
    title: pairs.length === 1 ? `→ ${fk.table}.${fk.refCol}` : `→ ${fk.table}(${pairs.map(([, rc]) => rc).join(', ')})`,
    placeholder: tr('{0} を検索', [fk.table]),
    load: async (s) => {
      const conds = [...refSel.map((x) => `CAST(${x} AS TEXT) LIKE ?1`), ...(labelX ? [`(${labelX}) LIKE ?1`] : [])];
      const where = s ? ` WHERE ${conds.join(' OR ')}` : '';
      const res = await db.query(`SELECT ${refSel.join(', ')}, ${labelX ?? 'NULL'} FROM ${q(fk.table)} AS __l0${where} ORDER BY ${refSel.map((_, i) => i + 1).join(', ')} LIMIT 100`, s ? [`%${s}%`] : undefined);
      return res.rows.map((row) => ({ vals: row.slice(0, -1), label: row.at(-1) }));
    },
    choose: ({ vals, label }) => choose(vals, label),
    footer: col.readonly ? null : el('button.btn.sm.link', { on: { click: () => choose(pairs.map(() => null)) } }, tr('NULL にする')),
    onClose: () => (ctx.detail ? ctx.detail.focus(c) : ctx.grid?.focus()),
  });
}

/**
 * 選んだ値をセルに入れる（外部キー・入力の補助で共通）。cells: [{ c, value, label }]（value は DB の値、label は参照先の行のラベル）。
 * 新しい行は下書きへ、カードでは保存するまで持つだけ、それ以外はすぐ書く。値の型は保つ（keepType）。終わったら列 focusC へ
 */
async function putValues(ctx, r, cells, focusC) {
  const g = ctx.grid;
  const ws = cells.map((x) => ({ ...x, value: keepType(x.value, g.cols[x.c].type) }));
  if (r === g.newRowIndex) { for (const x of ws) g.draftSet(x.c, formOf(x.value), x.label ?? null); g.render(); g.emitSelect(); }
  else if (ctx.detail) for (const x of ws) await ctx.detail.stage(x.c, x.value, x.label);
  else await g.write(ws.map((x) => ({ r, c: x.c, value: x.value })));
  ctx.detail ? ctx.detail.focus(focusC) : g.focus();
}

/**
 * 「値を選ぶ」の入口（セルの ▾・Alt+↓・カードの「選ぶ ▾」）。外部キーなら参照先から、
 * 入力の補助（col.hint）があれば種類ごとの選び方を開く
 */
function valuePicker(r, c, anchor, ctx = sheetCtx()) {
  const g = ctx.grid, col = g.cols[c];
  if (col.fk) return fkPicker(r, c, anchor, ctx);
  if (g.editing) g.cancelEdit();
  // 今の値：カードは欄の文字、新しい行は下書きの文字、ほかはセルの値
  const v = ctx.detail ? ctx.detail.fields[c]?.input?.value : r === g.newRowIndex ? g.draft?.values[c] : g.rowAt(r)?.values[c];
  const cur = v == null || v instanceof Uint8Array ? '' : String(v);
  const put = (value) => { closePopover(); return putValues(ctx, r, [{ c, value }], c); };
  const back = () => (ctx.detail ? ctx.detail.focus(c) : g.focus());
  const kind = col.hint?.kind;
  if (kind === 'choice') {
    searchPopover(anchor, {
      title: col.label ?? col.name,
      placeholder: tr('候補を検索'),
      load: async (s) => col.hint.options.filter((o) => String(o).toLowerCase().includes(s.toLowerCase())).map((o) => ({ vals: [o], done: String(o) === cur })),
      choose: ({ vals }) => put(vals[0]),
      footer: col.notnull ? null : el('button.btn.sm.link', { on: { click: () => put(null) } }, tr('NULL にする')),
      onClose: back,
    });
  } else if (kind === 'json') jsonEditor(col, cur, put, back);
  else dateTimePicker(anchor, col, cur, put, back);
}

/**
 * 日付・日時・時刻を選ぶポップオーバー（ブラウザの入力を使う）。値は SQLite の書式
 * （YYYY-MM-DD・YYYY-MM-DD HH:MM:SS・HH:MM:SS）で入れる。秒のない入力には :00 を足す
 */
function dateTimePicker(anchor, col, cur, put, back) {
  const kind = col.hint.kind;
  const input = el('input.input', { type: kind === 'datetime' ? 'datetime-local' : kind, step: kind === 'date' ? undefined : 1, autofocus: true });
  input.value = kind === 'datetime' ? cur.replace(' ', 'T') : cur; // 書式の合わない値は、ブラウザが空にする
  const ok = () => {
    const x = input.value;
    if (!x) { input.focus(); return; }
    put(kind === 'date' ? x : kind === 'time' ? (x + ':00').slice(0, 8) : (x.replace('T', ' ') + ':00').slice(0, 19));
  };
  popover(anchor, el('form.ask', { on: { submit: (e) => { e.preventDefault(); ok(); } } },
    el('div.ask-title', col.label ?? col.name), input,
    el('div.ask-actions', col.notnull ? null : el('button.btn', { type: 'button', on: { click: () => put(null) } }, tr('NULL にする')),
      el('button.btn', { type: 'button', on: { click: () => closePopover() } }, tr('キャンセル')),
      el('button.btn.primary', { type: 'submit' }, 'OK'))), { onClose: back });
}

/** JSON の列の編集の窓：整形して見せ、JSON として読めなければ誤りを出す。OK で詰めた形（json()）にして入れる */
async function jsonEditor(col, cur, put, back) {
  const pretty = cur ? (await db.query('SELECT json_pretty(?)', [cur]).catch(() => null))?.rows[0][0] ?? cur : '';
  const area = el('textarea.input.json-edit', { spellcheck: false, value: pretty });
  const err = el('div.field-error');
  const check = () => {
    try { JSON.parse(area.value); err.textContent = ''; return true; } catch (e) { err.textContent = tr('JSON の誤り：{0}', [e.message]); return false; }
  };
  const ok = async () => {
    if (!check()) { area.focus(); return; }
    const v = (await db.query('SELECT json(?)', [area.value])).rows[0][0];
    m.close();
    put(v);
  };
  area.addEventListener('input', check);
  area.addEventListener('keydown', (e) => { if (e.key === 'Enter' && modKey(e)) { e.preventDefault(); ok(); } });
  const m = modal([
    el('h2', col.label ?? col.name), area, err,
    el('div.modal-actions',
      col.notnull ? null : el('button.btn', { on: { click: () => { m.close(); put(null); } } }, tr('NULL にする')),
      el('button.btn', { on: { click: () => m.close() } }, tr('キャンセル')),
      el('button.btn.primary', { title: `${MOD}Enter`, on: { click: ok } }, 'OK')),
  ], { onClose: back });
  if (pretty) check();
  area.focus();
}

/**
 * 検索して選ぶポップオーバー（外部キーの値・関連づける相手）。
 * load(s) は文字 s に合う候補 [{ vals, label, done }] を返す。done を持つ候補はチェックリストにし、✓ を付ける（付け外しは choose が done を変える）
 */
function searchPopover(anchor, { title, placeholder, load, choose, footer = null, onClose }) {
  const input = el('input.input.pop-search', { placeholder, autofocus: true });
  const list = el('div.fk-list.sheet-scroll');
  let items = [], active = 0, seq = 0;
  const pick = (it) => { if (it) { choose(it); renderList(); } };
  const renderList = () => {
    list.replaceChildren(...items.map((it, i) => el('button.fk-item', {
      class: i === active ? 'on' : '',
      on: { mousedown: (e) => { e.preventDefault(); pick(it); } },
    }, 'done' in it ? el('span.fk-check', it.done ? '✓' : '') : null,
    el('span.fk-v', it.vals.map(String).join(' · ')), it.label != null ? el('span.fk-l', String(it.label)) : null)),
    !items.length ? el('div.muted.pad', tr('該当なし')) : '');
  };
  const search = async () => {
    const n = ++seq; // 打つのが速いと前の検索が後から返ってくるので、最後の検索の結果だけを出す
    try {
      const found = await load(input.value.trim());
      if (n === seq) { items = found; active = 0; renderList(); }
    } catch (e) { if (n === seq) list.replaceChildren(el('div.field-error', friendlyError(e.message))); }
  };
  input.addEventListener('input', search);
  input.addEventListener('keydown', (e) => {
    if (e.key === 'ArrowDown') { e.preventDefault(); active = Math.min(items.length - 1, active + 1); renderList(); list.children[active]?.scrollIntoView({ block: 'nearest' }); }
    if (e.key === 'ArrowUp') { e.preventDefault(); active = Math.max(0, active - 1); renderList(); list.children[active]?.scrollIntoView({ block: 'nearest' }); }
    if (isEnter(e)) { e.preventDefault(); pick(items[active]); }
  });
  popover(anchor, el('div.fk-picker', el('div.ask-title', title), input, list, footer), { onClose });
  search();
}

/**
 * メニューの「貼り付け」。画像も読めるよう clipboard.read() を先に試し、
 * 使えない・許可されないときは readText() に戻す（Safari は read() に制限がある）
 */
async function pasteFromMenu(g) {
  if (navigator.clipboard?.read) {
    try {
      let image = null, text = '', html = '';
      for (const item of await navigator.clipboard.read()) {
        const it = item.types.find((t) => t.startsWith('image/'));
        if (it && !image) image = await item.getType(it);
        if (item.types.includes('text/plain') && !text) text = await (await item.getType('text/plain')).text();
        if (item.types.includes('text/html') && !html) html = await (await item.getType('text/html')).text();
      }
      if (image || text || html) return g.pasteClipboard({ file: image, text, html });
    } catch { /* 下の readText() に任せる */ }
  }
  try { g.paste(parseTsv(await navigator.clipboard.readText())); } catch { toast(tr('{0}V で貼り付けてください', [MOD])); }
}

/**
 * 選択範囲のセルへの書き込み（貼り付け・値のクリア・下へコピー）。テーブルのときだけ。
 * scope が 'col' / 'row' なら、列・行のメニューの「セル」の欄として出す（ラベルで削除と区別する）
 */
function rangeItems(scope) {
  if (state.key[0] !== 't') return [];
  const g = state.grid;
  const { r0, r1 } = g.range();
  const n = Math.max(0, Math.min(r1, g.rowCount - 1) - r0 + 1);
  const nc = g.range().c1 - g.range().c0 + 1;
  const clearLabel = scope === 'col' ? (nc > 1 ? tr('{0} 列の値をクリア（NULL）', [nc]) : tr('この列の値をクリア（NULL）'))
    : scope === 'row' ? (n > 1 ? tr('{0} 行の値をクリア（NULL）', [n]) : tr('この行の値をクリア（NULL）')) : tr('値をクリア（NULL）');
  const clear = async () => {
    if (n >= 1000 && !await confirmDialog({ title: tr('{0} 行の値を NULL にしますか？', [n]), body: tr('{0}Z で元に戻せます。', [MOD]), okLabel: tr('クリア'), danger: true })) return;
    g.clearSelection();
  };
  const items = [
    { label: tr('貼り付け'), icon: '📋', kbd: `${MOD}V`, action: () => pasteFromMenu(g) },
    { label: clearLabel, icon: '⌫', kbd: 'Delete', action: clear },
  ];
  const { c0, c1 } = g.range();
  // 1つのセルでは出さない。1行だけの範囲は出すが押せない（行のメニューでは意味がないので出さない）
  if (scope !== 'row' && !(r0 === r1 && c0 === c1)) items.push({ label: tr('下へコピー'), icon: '⇣', kbd: `${MOD}D`, disabled: r1 <= r0, action: () => g.fillDown() });
  return items;
}

/** 列・行のメニューに足す「セル」の欄（コピーはビュー・クエリでも出す） */
function cellSection(scope) {
  const g = state.grid;
  return ['-', { header: tr('セル') },
    { label: tr('コピー'), icon: '⧉', kbd: `${MOD}C`, action: () => g.copy() },
    ...rangeItems(scope)];
}

/**
 * 表の中の右クリック・長押しのメニュー。選び方ごとに、その対象に関することだけを出す
 * - 列ごと選んでいる → 列のメニュー（headerMenu）
 * - 行ごと選んでいる → 行のメニュー（1行 / n 行）
 * - それ以外 → セルのメニュー（1つのセル / 範囲）
 */
async function cellMenu(pos, range) {
  const g = state.grid;
  if (g.colSelect && !g.rowSelect) return headerMenu(range.c0, pos);
  const isTable = state.key[0] === 't';
  const copy = { label: tr('コピー'), icon: '⧉', kbd: `${MOD}C`, action: () => g.copy() };
  const unprotectHere = () => g.protAt(g.cur.r, g.cur.c)
    .map((p) => ({ label: tr('保護を外す：{0}', [p.note || describe(state.model, p)]), icon: '🔓', action: () => unprotect(p) }));
  if (g.rowSelect && !g.colSelect) {
    const rows = Math.min(range.r1, g.rowCount - 1) - range.r0 + 1;
    const many = rows > 1;
    const items = [many ? { header: tr('{0} 行', [rows]) } : null, rows >= 1 ? sizeItem('row', [range.r0], pos) : null];
    const vops = state.source?.editable ? state.source.ops : null;
    if (!isTable && vops?.insert) items.push('-',
      { label: many ? tr('{0} 行を複製', [rows]) : tr('行を複製'), icon: '⧉', disabled: rows < 1, action: async () => { try { await state.source.duplicateRows(await g.rowsBetween(range.r0, range.r0 + rows - 1)); await g.reload(); } catch (e) { toast(friendlyError(e.message), 'error'); } } });
    if (isTable) items.push('-',
      { label: many ? tr('{0} 行を複製', [rows]) : tr('行を複製'), icon: '⧉', disabled: rows < 1, action: async () => { try { await state.source.duplicateRows(await g.rowsBetween(range.r0, range.r0 + rows - 1)); await g.reload(); } catch (e) { toast(friendlyError(e.message), 'error'); } } },
      '-',
      { label: many ? tr('{0} 行を保護…', [rows]) : tr('行を保護…'), icon: '🔒', disabled: rows < 1, action: () => protectSelection(pos) },
      ...unprotectHere());
    items.push(...cellSection('row'));
    items.push(...linkItems());
    if (isTable || vops?.delete) items.push('-',
      { label: many ? tr('{0} 行を削除', [rows]) : tr('行を削除'), icon: '🗑', kbd: `${MOD}-`, danger: true, disabled: rows < 1, action: () => deleteSelectedRows() });
    return menu(pos, items.filter(Boolean));
  }
  const single = range.r0 === range.r1 && range.c0 === range.c1;
  const items = [copy];
  const { r, c } = g.cur;
  if (single) {
    const cv = r === g.newRowIndex ? g.draft?.values[c] : g.rowAt(r)?.values[c];
    const blobItems = [];
    if (cv instanceof Uint8Array && r !== g.newRowIndex) {
      const a = blobActions(r, c);
      blobItems.push({ label: tr('BLOB を表示'), icon: '🔍', action: () => viewBlob(r, c) }, { label: tr('ダウンロード'), icon: '⤓', action: a.download });
    }
    // BLOB 型か型のない列なら、NULL のセルや新しい行でもファイルを入れられる
    if (g.acceptsBlob(c) && g.canEdit(r, c)) blobItems.push({ label: tr('ファイルから読み込む…'), icon: '⤒', action: () => loadFileInto(r, c) });
    if (blobItems.length) items.unshift(...blobItems, '-');
  }
  if (isTable) {
    items.push(...rangeItems());
    if (r !== g.newRowIndex) items.push('-', { label: single ? tr('セルを保護…') : tr('範囲を保護…'), icon: '🔒', action: () => protectSelection(pos) }, ...unprotectHere());
  }
  const col = state.source.columns[c];
  const v = g.rowAt(r)?.values[c];
  if (single && col?.fk && v != null) items.push('-', { label: tr('参照先の行を開く（{0}）', [col.fk.table]), icon: '→', kbd: tr('{0}クリック', [MOD]), action: () => jumpToRef(col.fk, v) });
  items.push(...linkItems());
  menu(pos, items);
}

// ---------- 保護（トリガーで書き込みを拒否する） ----------
/** 別のシートのタブから操作したときは、そのシートを開いてから */
async function withSheet(key, fn) {
  if (state.key !== key) await showSheet(key);
  if (state.key === key) fn();
}

/** 選択範囲から保護の対象を決める：列全体 → 列、行全体 → 行、それ以外 → 範囲 */
async function protectSelection(anchor) {
  // 列の番号はグリッドの並び（集計の列・グループのキーの列が先頭）で数えるので、source.model で引く
  const g = state.grid, m = state.source.model;
  const { r0, r1, c0, c1 } = g.range();
  const cols = m.columns.slice(c0, c1 + 1).filter((c) => !c.agg).map((c) => c.name);
  if (!cols.length) { toast(tr('行の集計の列は保護できません'), 'error'); return; }
  const wholeCols = g.colSelect || (r0 === 0 && r1 >= g.rowCount - 1 && g.rowCount > 1);
  if (wholeCols) return protect({ kind: 'cols', cols }, anchor);
  if (!canProtectRows(m)) { toast(tr('主キーのない表では、行や範囲は保護できません（列やシート全体は保護できます）'), 'error'); return; }
  const last = Math.min(g.mergedEnd() ?? r1, g.rowCount - 1); // 結合したセルなら、そのグループの行すべて
  if (last < r0) return;
  if (last - r0 >= 1000) { toast(tr('一度に保護できるのは 1000 行までです'), 'error'); return; }
  const pkIdx = m.pk.map((p) => m.columns.findIndex((c) => c.name === p));
  const keys = (await g.rowsBetween(r0, last)).filter(Boolean)
    .map((row) => pkIdx.map((i) => { const v = row.values[i]; return typeof v === 'bigint' && Number.isSafeInteger(Number(v)) ? Number(v) : v; }));
  const wholeRows = c0 === 0 && c1 === m.columns.length - 1;
  return protect(wholeRows ? { kind: 'rows', keys } : { kind: 'range', cols, keys }, anchor);
}

async function protect(spec, anchor) {
  const what = describe(state.model, spec);
  const note = await ask(anchor, { title: tr('🔒 {0}を保護', [what]), placeholder: tr('説明（任意）例：4月分は確定済み'), okLabel: tr('保護する') });
  if (note === null) return;
  try {
    const names = (await db.query(`SELECT name FROM sqlite_schema WHERE type = 'trigger'`)).rows.map(([n]) => n);
    await db.batch(protectSql(state.model, { ...spec, note }, names));
    await refreshObjects();
    await reloadSheet();
    toast(tr('🔒 {0}を保護しました', [what]), 'success');
  } catch (e) { toast(friendlyError(e.message), 'error'); }
}

async function unprotect(p) {
  if (!p) return;
  const what = describe(state.model, p);
  const body = tr('{0} {1}{2}。外すと、この範囲を編集できるようになります。', [PROT_ICON[p.kind], what, p.note ? tr('「{0}」', [p.note]) : '']);
  if (!await confirmDialog({ title: tr('保護を外しますか？'), body, okLabel: tr('外す') })) return;
  try {
    await db.batch(unprotectSql(p));
    await refreshObjects();
    await reloadSheet();
    toast(tr('🔓 {0}の保護を外しました', [what]));
  } catch (e) { toast(friendlyError(e.message), 'error'); }
}

function updateProtBtn(kind = state.key?.[0]) {
  const b = $('prot-btn'), n = kind === 't' ? state.prots?.length || 0 : 0;
  b.disabled = kind !== 't';
  b.title = kind === 't' ? tr('シートと範囲の保護') : tr('保護できるのはテーブルだけです');
  $('prot-n').hidden = !n;
  $('prot-n').textContent = n;
}

/** このシートの保護：一覧（クリックで範囲を選択、🔓 で外す）と、新しく保護する入口 */
function protPanel(anchor) {
  const name = state.key.slice(2), locked = state.lockedSheets?.has(name);
  popover(anchor, el('div.prot-panel',
    protSection(state.model),
    el('div.prot-actions',
      locked ? null : el('button.btn.sm', { on: { click: () => { closePopover(); protect({ kind: 'sheet' }, anchor); } } }, tr('🔒 シート全体を保護…')),
      el('button.btn.sm', { disabled: !state.grid, on: { click: () => { closePopover(); protectSelection(anchor); } } }, tr('▦ 選択範囲を保護…')))),
  { align: 'start' });
}

function protSection(m) {
  return el('div',
    el('div.ask-title', tr('🔒 保護されたシートと範囲')),
    state.prots?.length ? null : el('div.prot-empty', tr('このシートには保護がありません。')),
    el('div.prot-list.sheet-scroll', (state.prots || []).map((p) => el('div.prot-item', {
      title: tr('クリックで範囲を選択'),
      on: { click: (e) => { if (!e.target.closest('button')) { closePopover(); selectProtection(p); } } },
    },
    el('span.prot-icon', PROT_ICON[p.kind]),
    el('div.prot-text', el('div.prot-note', p.note || describe(m, p)), p.note ? el('div.prot-what', describe(m, p)) : null),
    el('button.btn.sm', { title: tr('保護を外す'), on: { click: () => { closePopover(); unprotect(p); } } }, tr('🔓 外す'))))),
    el('div.prot-foot', tr('範囲は、選んでから下のボタンか右クリック →「範囲を保護…」で')));
}

/** 保護の範囲をグリッドで選択する（先頭 5000 行の中で探す） */
async function selectProtection(p) {
  const g = state.grid, m = state.source.model;
  const cIdx = (p.cols || []).map((n) => m.columns.findIndex((c) => c.name === n)).filter((i) => i >= 0);
  const c0 = cIdx.length ? Math.min(...cIdx) : 0, c1 = cIdx.length ? Math.max(...cIdx) : m.columns.length - 1;
  let r0 = 0, r1 = Math.max(0, g.rowCount - 1);
  if (p.keys) {
    const rows = g.rowCount ? await g.rowsBetween(0, Math.min(g.rowCount, 5000) - 1) : [];
    const hits = rows.map((row, r) => (row && g.protAt(r, c0).includes(p) ? r : -1)).filter((r) => r >= 0);
    if (!hits.length) { toast(tr('保護された行が見つかりません（絞り込みで隠れているかもしれません）')); return; }
    r0 = Math.min(...hits); r1 = Math.max(...hits);
  }
  g.cur = { r: r0, c: c0 }; g.ext = { r: r1, c: c1 };
  g.ensureVisible(); g.render(); g.emitSelect(); g.focus();
}

async function deleteSelectedRows() {
  const g = state.grid;
  const { r0, r1 } = g.range();
  const last = Math.min(r1, g.rowCount - 1);
  if (last < r0) return;
  return deleteRows((await g.rowsBetween(r0, last)).filter(Boolean));
}

/** 行を削除して表を読み直し、選んでいた位置の行を選ぶ（何も選んでいなければ選ばないまま） */
async function deleteRows(rows) {
  const g = state.grid, { r0 } = g.range();
  try {
    await state.source.deleteRows(rows);
    await g.reload();
    if (!g.none) g.moveTo(r0, g.cur.c);
    toast(tr('{0} 行を削除しました（{1}Z で元に戻せます）', [rows.length, MOD]));
    return true;
  } catch (e) { toast(friendlyError(e.message), 'error'); return false; }
}

/** BLOB のセルの操作（ファイルから読み込む・ダウンロード・NULL にする） */
function blobActions(r, c, ctx = sheetCtx()) {
  const g = ctx.grid;
  // カード（新しい行でないとき）では、読み込み・NULL は保存するまでカードの中だけで持つ
  const d = ctx.detail && !ctx.detail.isNew && ctx.detail.r === r ? ctx.detail : null;
  const v = d ? d.shownValue(c) : g.rowAt(r)?.values[c];
  return {
    v,
    editable: d ? d.canEdit(c) : g.canEdit(r, c),
    load: d ? async () => { const f = await pickFile(''); if (f) d.stage(c, new Uint8Array(await f.arrayBuffer())); } : () => loadFileInto(r, c, g),
    download: () => { const k = sniff(v); download(v, `${ctx.source.columns[c].name}.${k.ext}`, k.mime); },
    clear: d ? () => d.stage(c, null) : () => g.write([{ r, c, value: null }]),
  };
}

/** ファイルを選んで、そのセルに BLOB として入れる（新しい行なら下書きに入れるだけ） */
async function loadFileInto(r, c, g = state.grid) {
  const f = await pickFile('');
  if (!f) return;
  await g.pasteBlob(new Uint8Array(await f.arrayBuffer()), [c], { r0: r, r1: r });
}

function blobMenu(r, c, anchor, ctx = sheetCtx()) {
  const g = ctx.grid;
  const a = blobActions(r, c, ctx);
  const cellEl = anchor || g.body.querySelector(`.gr[data-r="${r}"] .gc[data-c="${c}"]`) || g.sink;
  menu(cellEl, [
    { label: tr('表示'), icon: '🔍', disabled: !(a.v instanceof Uint8Array), action: () => viewBlob(r, c, ctx) },
    { label: tr('ファイルから読み込む…'), icon: '⤒', action: a.load },
    { label: tr('ダウンロード'), icon: '⤓', disabled: !(a.v instanceof Uint8Array), action: a.download },
    { label: tr('NULL にする'), icon: '⌫', action: a.clear },
  ]);
}

/** BLOB の中身を大きく見る（画像・動画・音声・PDF・テキスト・JSONB・16 進ダンプ） */
function viewBlob(r, c, ctx = sheetCtx()) {
  const g = ctx.grid;
  const a = blobActions(r, c, ctx);
  const v = a.v;
  if (!(v instanceof Uint8Array)) return;
  const k = sniff(v);
  const editable = a.editable;
  const meta = el('span.muted', `${v.length ? k.label : 'BLOB'} · ${fmtBytes(v.length)}`);
  let url;
  const body = el('div.blob-view-body');
  const objectUrl = () => (url ??= URL.createObjectURL(new Blob([v], { type: k.mime })));
  const showHex = () => body.replaceChildren(
    el('pre.blob-view-hex', hexDump(v, { max: 4096, width: innerWidth < 600 ? 8 : 16 })),
    v.length > 4096 ? el('p.muted', tr('先頭 4096 バイトだけを表示しています')) : '');
  const kind = k.mime.split('/')[0];
  if (!v.length) {
    body.append(el('p.muted', tr('空の BLOB です（0 バイト）')));
  } else if (k.image && !previewable(v, true)) {
    // 寸法を読めない・大きすぎる画像は描かない（メモリを食いつぶされないように）
    showHex();
    meta.textContent += tr('（寸法が大きすぎるか読めないので、画像としては表示しません）');
  } else if (k.image) {
    // SVG も <img> で見せる（<img> の中ではスクリプトも外部の読み込みも動かない。URL は imageUrl() で data: にする）
    const img = el('img.blob-view-img', { src: url = imageUrl(v), alt: '', title: tr('クリックで原寸 ↔ 画面に収める') });
    img.addEventListener('load', () => meta.textContent = `${k.label} · ${img.naturalWidth}×${img.naturalHeight} · ${fmtBytes(v.length)}`, { once: true });
    body.append(img);
    img.addEventListener('click', () => body.classList.toggle('actual'));
  } else if (kind === 'video' || kind === 'audio') {
    const media = el(`${kind}.blob-view-media`, { src: objectUrl(), controls: true, preload: 'metadata' });
    // ブラウザが再生できない形式なら 16 進ダンプに切り替える
    media.addEventListener('error', () => { showHex(); meta.textContent += tr('（このブラウザでは再生できません）'); }, { once: true });
    body.append(media);
  } else if (k.mime === 'application/pdf') {
    // PDF は画面の中で開かない。ビューアは大きく複雑で、細工した PDF でスクリプトが動いた例もある（Firefox の pdf.js、CVE-2024-4367）
    body.append(el('p.muted', tr('PDF はこの画面では開きません。「ダウンロード」で保存して開いてください')));
  } else if (k.text) {
    const text = asText(v) ?? '';
    const max = 16384;
    body.append(el('pre.blob-view-text', text.length > max ? text.slice(0, max) + '\n…' : text));
  } else {
    showHex();
    // JSONB には目印のバイトがないので、SQLite に読ませてみる（object / array のときだけ JSONB とみなす）
    if (k.ext === 'bin') {
      db.query('SELECT json_type(?1), json_pretty(?1)', [v]).then(({ rows: [[type, pretty]] }) => {
        if ((type !== 'object' && type !== 'array') || !body.isConnected) return;
        meta.textContent = `JSONB · ${fmtBytes(v.length)}`;
        body.replaceChildren(el('pre.blob-view-text', pretty));
      }).catch(() => { /* JSONB ではない */ });
    }
  }
  let dlg;
  const done = (fn) => () => { dlg.close(); fn(); };
  dlg = modal([
    el('div.blob-view-head', el('h2', ctx.source.columns[c].name), meta),
    body,
    el('div.modal-actions',
      editable ? el('button.btn', { on: { click: done(a.load) } }, tr('⤒ 読み込む…')) : null,
      el('button.btn', { on: { click: a.download } }, tr('⤓ ダウンロード')),
      editable ? el('button.btn', { on: { click: done(a.clear) } }, '⌫ NULL') : null,
      el('button.btn.primary', { autofocus: true, on: { click: () => dlg.close() } }, tr('閉じる'))),
  ], { className: 'blob-view', onClose: () => { if (url) URL.revokeObjectURL(url); g.focus(); } });
}

// ---------- ビューのキー ----------
/** 保存したキーの設定と、自動で見つけたキーから、使うキーを決める。{setting, auto, cols} */
async function resolveViewKey(key) {
  const setting = project.readViewKey(state.dbName, key);
  const auto = await detectViewKey(key.slice(2)).catch(() => null);
  const cols = setting.mode === 'set' ? setting.cols : setting.mode === 'auto' ? auto ?? [] : [];
  return { setting, auto, cols };
}

/** キーの設定を変えて、シートを開き直す（元に戻す・やり直すもできる） */
async function setViewKey(key, next) {
  const before = project.readViewKey(state.dbName, key);
  const apply = async (k) => { project.writeViewKey(state.dbName, key, k); if (state.key === key) await showSheet(key, { keepView: true }); };
  undo.push({ label: tr('「{0}」のキーの変更', [key.slice(2)]), sheet: key, undoFn: () => apply(before), redoFn: () => apply(next) });
  await apply(next);
}

/**
 * 設計パネルの「キー」の中身。キーは、ビューの行を1つに決められる列をアプリに教えるもの。
 * 「キーを設定する」をオンにすると、その下で自動か列の指定かを選ぶ。自動で見つからなければ理由を出し、列を直接選ばせる
 */
function viewKeySection(key) {
  const info = state.viewKey;
  if (!info) return [];
  const { setting, auto } = info;
  const cols = (state.source?.columns || []).filter((c) => !c.agg).map((c) => c.name);
  const on = setting.mode !== 'none';
  const intro = el('p.muted.sm', tr('キーは、このビューの行を1つに決められる列です。アプリにキーを教えると、シートからこのビューを編集できるようになります。単純なビューなら、アプリが自動で見つけます。'));
  const toggle = el('label.vk-write', el('input', { type: 'checkbox', checked: on, on: { change: (e) => {
    setViewKey(key, !e.target.checked ? { mode: 'none' } : auto ? { mode: 'auto' } : { mode: 'set', cols: cols.slice(0, 1) });
  } } }), el('span', tr('キーを設定する')));
  if (!on) return [intro, toggle, el('p.sm.vk-note', tr('キーがないため、このビューは読み取り専用です。'))];
  const picked = setting.mode === 'set' ? setting.cols : [];
  const colPicker = () => el('div.vk-cols', cols.map((n) => el('label.vk-col', el('input', { type: 'checkbox', checked: picked.includes(n), on: { change: (e) => {
    const next = e.target.checked ? [...picked, n] : picked.filter((x) => x !== n);
    if (next.length) setViewKey(key, { mode: 'set', cols: cols.filter((x) => next.includes(x)) });
    else if (auto) setViewKey(key, { mode: 'auto' }); // 全部外したら、見つかる自動に戻す
    else e.target.checked = true;
  } } }), el('span.mono.sm', n))));
  if (!auto) {
    return [intro, toggle, el('div.vk-body', el('p.sm.vk-note', tr('自動では見つかりませんでした（UNION や同じ表を2回使うビューなど）。キーの列を選んでください。')), colPicker())];
  }
  const opt = (mode, label, sub) => el('label.vk-opt', el('input', { type: 'radio', name: 'vk-mode', checked: setting.mode === mode, on: { change: () => {
    setViewKey(key, mode === 'set' ? { mode: 'set', cols: setting.mode === 'set' ? setting.cols : auto } : { mode });
  } } }), el('span', label), sub ? el('span.muted.sm', ' ', sub) : null);
  return [intro, toggle, el('div.vk-body',
    opt('auto', tr('自動'), auto.join(', ')),
    opt('set', tr('列を指定')),
    setting.mode === 'set' ? colPicker() : null)];
}

// ---------- 入力の補助の設定（アプリの設定。DB には保存しない） ----------

/** 列 name の入力の補助の設定を value（undefined は自動）にして、シートを開き直す（元に戻す・やり直すもできる） */
async function setInput(key, name, value) {
  const next = { ...project.readInputs(state.dbName, key) };
  if (value === undefined) delete next[name]; else next[name] = value;
  await storeInputs(key, next, tr('「{0}」の入力の補助の変更', [name]));
}

/** シート key の入力の補助の設定をまるごと next にして、開き直す（元に戻せる）。表の設計パネルの下書きも合わせる */
async function storeInputs(key, next, label) {
  const before = project.readInputs(state.dbName, key);
  if (JSON.stringify(before) === JSON.stringify(next)) return;
  const apply = async (v) => {
    project.writeInputs(state.dbName, key, v);
    if (state.key !== key) return;
    await showSheet(key, { keepView: true });
    if (key[0] === 't' && state.panel?.model.name === key.slice(2)) state.panel.syncInputs(v);
    state.panel?.render();
  };
  undo.push({ label, sheet: key, undoFn: () => apply(before), redoFn: () => apply(next) });
  await apply(next);
}

/**
 * 入力の補助の選び方 [{ value, label, disabled }]。ビューの列は、元の表の列に設定があれば「自動」をそれにする
 * （ビューの設定がなければ元の表の設定、それもなければ元の表の CHECK から）
 */
function inputChoices(key, col) {
  const opts = inputOptions(col.inputDef);
  const o = key[0] === 'v' ? col.originInput : null;
  const inherited = o && project.readInputs(state.dbName, 't:' + o.table)[o.def.name];
  if (inherited) opts[0] = { value: undefined, label: tr('自動（元の表の設定：{0}）', [inherited === 'none' ? tr('使わない') : kindName(inherited)]) };
  return opts;
}

/** ビューの設計パネルの、列の入力の補助を選ぶ欄。選ぶとすぐ効く */
function inputSelect(key, col) {
  const cur = project.readInputs(state.dbName, key)[col.name];
  return el('select.input', { on: { change: (e) => setInput(key, col.name, e.target.value || undefined) } },
    inputChoices(key, col).map((o) => el('option', { value: o.value ?? '', selected: o.value === cur, disabled: !!o.disabled }, o.label)));
}

/** 見出しのメニューの「入力の補助」：その場で選べる近道（表と書き込めるビューの列） */
function inputItem(col, anchor) {
  const key = state.key;
  if (!col.inputDef || !(key[0] === 't' || (key[0] === 'v' && state.source.editable))) return null;
  const cur = project.readInputs(state.dbName, key)[col.name];
  const choices = inputChoices(key, col);
  return {
    label: tr('入力の補助…'), icon: '✎', desc: choices.find((o) => o.value === cur)?.label,
    action: () => menu(anchor, [
      { header: tr('「{0}」の入力の補助', [col.name]) },
      ...choices.map((o) => ({ label: o.label, icon: o.value === cur ? '✓' : '', disabled: o.disabled, action: () => setInput(key, col.name, o.value) })),
    ]),
  };
}

/** ビューの設計パネルの「入力の補助」の節 */
function viewInputsSection(key) {
  const rows = state.source.columns.filter((c) => !c.agg).map((c) => el('div.vin-row',
    el('div', el('span.mono.sm', c.name), ' ',
      el('span.muted.mono.sm', c.originInput ? `${c.originInput.table}.${c.originInput.def.name}` : '')),
    inputSelect(key, c)));
  return [el('p.muted.sm', tr('アプリの設定です。DB には保存せず、プロジェクトのファイルと URL に入ります。選ぶとすぐ効きます。')), el('div.vin-rows', rows)];
}

/** 元の列の制約と既定値を使うかを変えて、シートを開き直す（元に戻す・やり直すもできる） */
async function setViewColumns(key, next) {
  const before = project.readViewColumns(state.dbName, key);
  const apply = async (v) => { project.writeViewColumns(state.dbName, key, v); if (state.key === key) await showSheet(key, { keepView: true }); };
  undo.push({ label: tr('「{0}」の列の制約と既定値の変更', [key.slice(2)]), sheet: key, undoFn: () => apply(before), redoFn: () => apply(next) });
  await apply(next);
}

/**
 * 書き込みの節の「列の制約と既定値」：列ごとに、元の表の列の制約（NOT NULL）と既定値を使うかを選ぶ。
 * 空にできるか（追加と変更）は INSERT か UPDATE のトリガーがあるとき、入れなかったら何が入るか（追加だけ）は INSERT のトリガーがあるときだけ見せる
 */
function viewColumnsSection(key) {
  const s = state.source;
  if (!s.followed) {
    return [el('p.muted.sm', tr('このビューは UNION や GROUP BY などを使っているため、元の表の列をたどれません。'))];
  }
  const off = project.readViewColumns(state.dbName, key).byTrigger;
  const rows = s.columns.filter((c) => !c.agg).map((c) => {
    const o = c.origin;
    if (!o) {
      return el('div.vi-row.vi-none', el('span.vi-check'), el('span.mono.sm', c.name), el('span.muted.sm', '―'),
        el('span.sm', tr('計算した列')));
    }
    const on = !off.includes(c.name);
    const marks = [];
    if (!on) marks.push(el('span.muted.sm', tr('（使わない）')));
    else {
      if (o.auto) marks.push(el('span.gh-badge', tr('自動採番')));
      else {
        if (o.notnull) marks.push(el('span.gh-badge.nn', tr('必須')));
        if (o.dflt != null && !/^null$/i.test(o.dflt.trim())) marks.push(el('span.gh-badge', tr('既定値 {0}', [defaultToForm(o.dflt)])));
      }
    }
    const box = el('input', { type: 'checkbox', checked: on, title: tr('元の列の制約と既定値を使う'), on: { change: (e) => {
      setViewColumns(key, { byTrigger: e.target.checked ? off.filter((n) => n !== c.name) : [...off, c.name] });
    } } });
    return el('label.vi-row', { class: on ? '' : 'vi-off' }, el('span.vi-check', box), el('span.mono.sm', c.name),
      el('span.muted.mono.sm', `${o.table}.${o.column}`), el('span.vi-marks', marks));
  });
  return [
    el('p.muted.sm', tr('チェックした列は、元の表の列の制約と既定値を使います。値を入れずに保存すると、アプリが既定値に置き換えてからトリガーに渡します。必須の列は空（NULL）にできず、既定値がなければ値を入れるまで保存できません。')),
    el('div.vi-rows', rows),
  ];
}

/**
 * 設計パネルの「書き込み」の節。トリガーありき：トリガーがなければ読み取り専用の案内だけ。
 * トリガーがあれば、トリガー → キー → 列の制約と既定値 の順
 */
function viewWriteSection(key) {
  const s = state.source;
  const triggers = s?.ops?.triggers || [];
  const manage = el('button.btn', { on: { click: () => openTriggers(key) } }, tr('トリガーを管理…'));
  const out = [viewWriteStatus()];
  if (!triggers.length) return [...out, manage];
  out.push(
    helpHead('trigger', tr('トリガー'), viewTriggerHelp()),
    ...triggers.map((t) => el('div.idx-row', el('div', el('b', t.name)), el('span.muted.mono.sm', `INSTEAD OF ${t.op.toUpperCase()}`))),
    manage,
    helpHead('key', tr('キー'), viewKeyHelp()), ...viewKeySection(key),
  );
  if (s.canWrite && state.viewKey?.setting.mode !== 'none') out.push(helpHead('cols', tr('列の制約と既定値'), viewColumnsHelp()), ...viewColumnsSection(key));
  return out;
}

/**
 * 設計パネルの「カードの関連」の節：このビューにどの関連があるかを、ビューの列ごとの木で選ぶ（表示するかは「列の表示と集計」）。
 * 木に出すのは、関連のある列（下に関連のチェック）と、出どころをたどれない列（元の列を選ぶ欄。選ぶと下に関連が出る）。
 * 出どころが分かっていて関連もない列は、最後に1行でまとめる。選ぶとすぐ効く（元に戻せる）
 */
function viewRelSection(key) {
  const s = state.source;
  if (!s) return [];
  const v = viewOf(key);
  const tree = el('div.vr-tree', el('p.muted.sm', tr('読み込み中…')));
  const reset = el('button.btn.link.sm', { type: 'button', on: { click: () => {
    v.hiddenRelations = []; v.shownRelations = []; v.relOrigins = [];
    apply();
  } } }, tr('既定に戻す'));
  /** 設定を保存して、カードと節を描き直す */
  function apply() {
    recordView();
    updateModeBtns();
    for (const page of detailPages()) page.form?.refreshRelated();
    draw();
  }
  const setRel = (rel, on) => {
    const id = viewRelId(rel);
    const other = (r) => !(r.length === 3 && sameViewRel(r, rel));
    v.hiddenRelations = (v.hiddenRelations || []).filter(other);
    v.shownRelations = (v.shownRelations || []).filter(other);
    if (!rel.on0 && on) v.shownRelations = [...v.shownRelations, id];
    else if (rel.on0 && !on) v.hiddenRelations = [...v.hiddenRelations, id];
    apply();
  };
  /** たどれない列 c の元の列を選ぶ欄（選択肢は、外部キーで指されている列） */
  const originSelect = (c, targets) => {
    const cur = (v.relOrigins || []).find(([vc]) => vc === c.name);
    return el('select.input.sm', { 'aria-label': tr('「{0}」の元の列', [c.name]), on: { change: (e) => {
      const rest = (v.relOrigins || []).filter(([vc]) => vc !== c.name);
      v.relOrigins = e.target.value ? [...rest, [c.name, ...JSON.parse(e.target.value)]] : rest;
      apply();
    } } },
      el('option', { value: '' }, tr('たどれません（選ぶと関連に使えます）')),
      ...targets.map(([t, col]) => el('option', { value: JSON.stringify([t, col]), selected: !!cur && cur[1] === t && cur[2] === col }, `${t}.${col}`)));
  };
  async function draw() {
    const token = (tree._token = (tree._token || 0) + 1);
    let rels = [], targets = [];
    try { [rels, targets] = await Promise.all([originRelations(s), fkTargets()]); } catch { /* 出せるものなし */ }
    if (tree._token !== token) return;
    const nodes = [], quiet = [];
    for (const c of s.columns.filter((x) => !x.agg)) {
      // 組の関連は、組の最初のビューの列の下に出す（組のほかの列は、関連のない列には数えない）
      const mine = rels.filter((r) => r.from[0] === c.name);
      if (!mine.length && c.origin) {
        if (!rels.some((r) => r.from.includes(c.name))) quiet.push(`${c.name}（${c.origin.table}.${c.origin.column}）`);
        continue;
      }
      nodes.push(el('div.vr-col', el('span.mono.sm', c.name),
        c.origin ? el('span.muted.mono.sm', `${c.origin.table}.${c.origin.column}`) : originSelect(c, targets)));
      // 子：相手の表と、相手のどの列でつながるか（中間テーブル越しなら、その中間テーブル）
      for (const rel of mine) nodes.push(el('label.vr-row',
        el('input', { type: 'checkbox', checked: viewRelOn(v, rel), on: { change: (e) => setRel(rel, e.target.checked) } }),
        el('span', relTable(rel)), el('span.muted.sm', rel.via ? tr('{0} 経由', [rel.table]) : tr('{0} で', [colsText(rel.cols)]))));
    }
    if (!rels.length) nodes.unshift(el('p.muted.sm', tr('このビューの列を指している表がありません。')));
    if (quiet.length) nodes.push(el('p.muted.sm.vr-quiet', tr('関連のない列：{0}', [quiet.join(tr('、'))])));
    tree.replaceChildren(...nodes);
    reset.hidden = !(v.hiddenRelations || []).some((r) => r.length === 3) && !(v.shownRelations || []).length && !(v.relOrigins || []).length;
  }
  draw();
  return [
    el('div.vr-lead', el('p.muted.sm', tr('チェックした表を、このビューの関連として使います。カードに出すかは「列の表示と集計」で選べます。')), reset),
    tree,
  ];
}

/** 書き込めないビューのセルを編集しようとしたときの知らせ。設計パネルの「書き込み」を開くボタン付き */
function viewReadonlyNotice() {
  const s = state.source;
  const msg = !s?.hasTriggers ? tr('このビューは読み取り専用です')
    : !s.canWrite ? tr('このビューはキーが決まっていないため、読み取り専用です')
      : tr('このビューには、値を変える INSTEAD OF UPDATE トリガーがありません');
  return el('span', msg, ' ', el('button.btn.sm', { on: { click: () => togglePanel(true) } }, tr('書き込めるようにする…')));
}

/** 設計パネルの説明（？）を開いているもの。開き直しても開いたまま */
const helpOpen = new Set();

/** 小見出しと「？」。押すとその場で説明 body を開く */
function helpHead(id, title, body) {
  const box = el('div.dp-help', { hidden: !helpOpen.has(id) }, body);
  const btn = el('button.dp-help-btn', { type: 'button', title: tr('説明'), 'aria-label': tr('{0} の説明', [title]), 'aria-expanded': String(helpOpen.has(id)), on: { click: () => {
    box.hidden = !box.hidden;
    if (box.hidden) helpOpen.delete(id); else helpOpen.add(id);
    btn.setAttribute('aria-expanded', String(!box.hidden));
  } } }, '?');
  return el('div.dp-sub-wrap', el('h4.dp-sub', title, btn), box);
}

/** 書き込みの節の先頭：トリガーとキーがそろっているか、シートで何ができるか */
function viewWriteStatus() {
  const s = state.source;
  const ops = s?.ops || {};
  const has = (s?.ops?.triggers || []).length > 0;
  const OPS = [['update', tr('値を変えること'), 'UPDATE'], ['insert', tr('行を足すこと'), 'INSERT'], ['delete', tr('行を消すこと'), 'DELETE']];
  const item = (ok, label, note, dim) => el('div.ws-item', { class: dim ? 'dim' : '' },
    el('span.ws-mark', { class: ok ? 'ok' : '' }, ok ? '✓' : '・'), el('span', label), note ? el('span.muted.sm', note) : null);
  const opNames = OPS.filter(([k]) => ops[k]).map(([, , sql]) => sql).join('・');
  let summary;
  if (!has) summary = tr('このビューは読み取り専用です。まず INSTEAD OF トリガーを作ってください。');
  else if (!s.canWrite) summary = tr('トリガーはありますが、キーが決まっていないため読み取り専用です。下でキーを設定してください。');
  else {
    const can = OPS.filter(([k]) => ops[k]), cannot = OPS.filter(([k]) => !ops[k]);
    summary = tr('シートで{0}ができます。', [can.map(([, n]) => n).join(tr('・'))])
      + (cannot.length ? tr('{0}は、INSTEAD OF {1} のトリガーがないためできません。', [cannot.map(([, n]) => n).join(tr('・')), cannot.map(([, , q]) => q).join(' / ')]) : '');
  }
  return el('div.ws-box',
    el('p.sm.ws-lead', tr('ビューは、INSTEAD OF トリガーとキーの2つがそろうと、シートから書き込めるようになります。')),
    item(has, tr('INSTEAD OF トリガー'), has ? opNames : tr('まだありません')),
    item(has && s.canWrite, tr('キー'), !has ? tr('トリガーを作った後に決めます') : s.canWrite ? s.keyCols.join(', ')
      : tr('まだ決まっていません'), !has),
    el('p.sm.ws-summary', summary));
}

function viewTriggerHelp() {
  return [
    el('p', tr('ビューはそのままでは書き込めません。INSTEAD OF トリガーは、ビューへの変更・追加・削除を、元の表への SQL に置き換えて実行します。変更（UPDATE）・追加（INSERT）・削除（DELETE）ごとに1つずつ作ります。')),
    el('p', tr('トリガーの中では、新しい値を NEW.列、変える前の値を OLD.列 で使えます。たとえば変更なら：')),
    el('pre.mono.sm', 'CREATE TRIGGER v_item_update INSTEAD OF UPDATE ON v_item\nBEGIN\n  UPDATE item SET name = NEW.name, price = NEW.price\n  WHERE id = OLD.id;\nEND'),
    el('p', tr('「トリガーを管理…」から、雛形を使って作れます。')),
  ];
}

function viewKeyHelp() {
  return [
    el('p', tr('「自動」は、ビューの SQL から元の表の主キーを探します。UNION や同じ表を2回使うビューでは見つからないので、列を指定してください。')),
    el('p', tr('編集する前に、キーの値の行がちょうど1つあるかを確かめます。キーの値はトリガーに OLD.列 で届くので、元の表の行を WHERE で探すのに使えます。')),
  ];
}

function viewColumnsHelp() {
  return [
    el('p', tr('シートで入れた値は、トリガーに NEW.列 で届きます。')),
    el('p', tr('チェックを外した列は、入れなければ NULL のまま届きます。トリガーで値を計算する列などに使えます。')),
  ];
}

// ---------- 設計パネル ----------
/** ビュー・クエリの設計：スマホでは SQL の欄、ビューはカードの関連と書き込み（トリガー・キー・列） */
function sheetDesign(kind) {
  const isView = kind === 'v';
  const sec = (title, ...children) => el('section.dp-sec', el('h3', title), ...children);
  return [
    el('div.dp-head',
      el('div.dp-title', tr('{0} の設計', [state.key.slice(2)])),
      el('button.icon-btn', { title: tr('閉じる'), on: { click: () => togglePanel(false) } }, '×')),
    el('div.dp-body',
      state.sheetSql ? sec(isView ? tr('ビューの定義') : tr('クエリ'), state.sheetSql) : null,
      isView ? sec(tr('カードの関連'), ...viewRelSection(state.key)) : null,
      isView ? sec(tr('書き込み'), ...viewWriteSection(state.key)) : null,
      isView && state.source?.editable ? sec(tr('入力の補助'), ...viewInputsSection(state.key)) : null),
  ];
}

function togglePanel(force, focusCol) {
  state.panelOpen = force ?? !state.panelOpen;
  updatePanel(focusCol);
}

function updatePanel(focusCol) {
  const panel = $('panel');
  const btn = $('panel-btn');
  const kind = state.key?.[0];
  const isTable = kind === 't' && state.model;
  // ビューはトリガー（スマホでは定義も）、クエリはスマホでだけ SQL の欄を設計に出す
  const isSheet = kind === 'v' || (kind === 'q' && !!state.sheetSql);
  btn.disabled = !isTable && !isSheet;
  btn.classList.toggle('on', state.panelOpen && !btn.disabled);
  if (!state.panelOpen || btn.disabled) { panel.hidden = true; state.panel = null; return; }
  panel.hidden = false;
  if (!isTable) { state.panel = null; panel.replaceChildren(...sheetDesign(kind)); return; }
  const prev = state.panel;
  if (prev && prev.model.name === state.model.name) {
    // 同じテーブル：未編集なら最新の定義に差し替える
    prev.ctx.tables = tableNames();
    if (!prev.dirty && prev.model.sql !== state.model.sql) { prev.setModel(state.model); prev.render(); }
    if (focusCol) prev.focusColumn(focusCol);
    return;
  }
  state.panel = new DesignPanel(panel, state.model, {
    tables: tableNames(),
    // 列の入力の補助（アプリの設定）：下書きに持ち、適用でほかの項目と一緒に保存する。シートにある列だけ
    readInputs: (name) => project.readInputs(state.dbName, 't:' + name),
    inputChoices: (name) => { const c = state.source?.columns.find((x) => !x.agg && x.name === name); return c?.inputDef ? inputChoices(state.key, c) : null; },
    saveInputs: (name, x) => storeInputs('t:' + name, x, tr('「{0}」の入力の補助の変更', [name])),
    focusCol,
    tab: prev?.tab,
    onClose: () => togglePanel(false),
    // 名前だけの変更は元に戻せる（それ以外の設計の変更は、今までどおり記録を消す）
    onRename: renameWithUndo,
    onApplied: async (newName, opts) => {
      if (!opts?.quiet) undo.clear();
      const key = 't:' + newName;
      if (key !== state.key) {
        const v = state.views.get(state.key); if (v) state.views.set(key, v);
        renameInOrder(state.key, key);
        project.writeInputs(state.dbName, state.key, null); // 入力の補助はパネルが新しい名前で保存済み
      }
      await refreshObjects();
      const v = viewOf(key);
      const valid = new Set(state.panel.model.columns.map((c) => c.name));
      v.sorts = v.sorts.filter((s) => valid.has(s.col));
      v.filters = v.filters.filter((f) => valid.has(f.col));
      mapGroupCols(v, (c) => (valid.has(c) ? c : null));
      saveView(key);
      await showSheet(key);
    },
  });
}

// ---------- CSV ----------
async function exportCsv(key) {
  const kind = key[0], name = key.slice(2);
  const sql = kind === 'q' ? state.queries.find((x) => x.name === name).sql : `SELECT * FROM ${q(name)}`;
  try {
    const r = await db.query(sql);
    const esc = (v) => { if (v == null) return ''; const s = v instanceof Uint8Array ? '' : String(v); return /[",\n\r]/.test(s) ? `"${s.replaceAll('"', '""')}"` : s; };
    const csv = '﻿' + [r.columns.map(esc).join(','), ...r.rows.map((row) => row.map(esc).join(','))].join('\r\n');
    await exportFile(new TextEncoder().encode(csv), `${name}.csv`, 'text/csv');
  } catch (e) { toast(friendlyError(e.message), 'error'); }
}

async function importCsv() {
  const f = await pickFile('.csv,.tsv,.txt,text/csv');
  if (!f) return;
  const text = (await f.text()).replace(/^﻿/, '');
  const tsv = f.name.endsWith('.tsv') || (text.split('\n')[0].includes('\t') && !text.split('\n')[0].includes(','));
  const rows = tsv ? parseTsv(text) : parseCsv(text);
  if (rows.length < 1) { toast(tr('データがありません'), 'error'); return; }
  const header = rows[0].map((h, i) => h.trim() || tr('列{0}', [i + 1]));
  const data = rows.slice(1).filter((r) => r.some((v) => v !== ''));
  // 列の型を推定
  const types = header.map((_, i) => {
    const vals = data.map((r) => r[i]).filter((v) => v != null && v !== '');
    if (vals.length && vals.every((v) => /^[-+]?\d+$/.test(v.trim()))) return 'INTEGER';
    if (vals.length && vals.every((v) => /^[-+]?(\d+\.?\d*|\.\d+)(e[-+]?\d+)?$/i.test(v.trim()))) return 'REAL';
    return 'TEXT';
  });
  const name = await ask($('tabs'), { title: tr('{0} 行・{1} 列を新しいテーブルに', [data.length, header.length]), value: uniqueName(f.name.replace(/\.\w+$/, ''), objNames()), okLabel: tr('作成'), validate: (v) => !v ? tr('名前を入力してください') : objNames().includes(v) ? tr('「{0}」は既にあります', [v]) : null });
  if (!name) return;
  const cols = header.map((h, i) => `  ${q(h)} ${types[i]}`).join(',\n');
  const ins = `INSERT INTO ${q(name)} (${header.map(q).join(', ')}) VALUES (${header.map(() => '?').join(', ')})`;
  try {
    await db.batch([
      { sql: `CREATE TABLE ${q(name)} (\n${cols}\n) STRICT` },
      ...data.map((r) => ({ sql: ins, bind: header.map((_, i) => (r[i] == null || r[i] === '' ? null : convertInput(r[i], types[i]))) })),
    ]);
    await refreshObjects();
    await showSheet('t:' + name);
    toast(tr('{0} 行を読み込みました', [data.length]), 'success');
  } catch (e) { toast(friendlyError(e.message), 'error'); }
}

function parseCsv(text) {
  const rows = []; let row = [], cell = '', quoted = false;
  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (quoted) {
      if (ch === '"' && text[i + 1] === '"') { cell += '"'; i++; } else if (ch === '"') quoted = false; else cell += ch;
    } else if (ch === '"' && cell === '') quoted = true;
    else if (ch === ',') { row.push(cell); cell = ''; } else if (ch === '\n' || ch === '\r') {
      if (ch === '\r' && text[i + 1] === '\n') i++;
      row.push(cell); rows.push(row); row = []; cell = '';
    } else cell += ch;
  }
  if (cell !== '' || row.length) { row.push(cell); rows.push(row); }
  return rows;
}

// ---------- コマンドパレット ----------
function palette() {
  if (!state.dbName) return;
  const commands = [
    ...allKeys().map((k) => ({ label: k.slice(2), hint: KIND_NAME[k[0]], icon: KIND_ICON[k[0]], run: () => showSheet(k) })),
    { label: tr('新しいテーブル'), icon: tr('＋'), run: () => newTable($('tabs')) },
    { label: tr('新しいクエリ'), icon: tr('＋'), run: () => newQuery() },
    { label: tr('SQL コンソールを開く'), icon: '⌨', run: () => toggleConsole(true) },
    state.model ? { label: tr('テーブルの設計を開く'), icon: '⚙', run: () => togglePanel(true) } : null,
    state.manual ? null : { label: tr('.sqlite に書き出す'), icon: '⤓', run: () => exportCurrent() },
    ...(state.inTx
      ? [{ label: tr('トランザクションを確定（COMMIT）'), icon: '✓', run: commitTx },
        { label: tr('トランザクションを取り消し（ROLLBACK）'), icon: '↶', run: rollbackTx }]
      : [{ label: tr('トランザクションを開始'), icon: '⧗', run: beginTx }]),
    { label: tr('CSV からテーブルを作成'), icon: '⤒', run: importCsv },
    { label: tr('共有…'), icon: '🔗', run: shareDialog },
    state.manual ? null : { label: tr('.sqlitesheet に書き出す'), icon: '📦', run: exportProject },
    state.manual ? { label: tr('保存'), icon: '💾', run: () => saveFile() } : null,
    state.manual ? { label: tr('別の場所に保存…'), icon: '💾', run: () => saveAs() } : null,
    // メモリで開いているときはブラウザの DB に触れない（ほかの DB を開くならホームから）
    ...(state.manual ? [] : state.dbs).filter((n) => n !== state.dbName).map((n) => ({ label: n, hint: tr('DB を開く'), icon: appIcon(), run: () => openDb(n) })),
  ].filter(Boolean);
  // コマンドは名前を打って呼び出すものなので、スマホでも開いてすぐ検索欄に入る
  searchList({ x: innerWidth / 2 - 260, y: 72 }, commands, tr('シートやコマンドを検索…'), 0, { focusSearch: true });
}

/**
 * すべてのシートの一覧（≡）。非表示のシートも、選ぶと再表示して開く。種類の名前でも絞り込める。
 * 右端の ✓ はタブに出ているシートで、押すと一覧を開いたまま出し入れできる（開いているシートは隠せない）。
 * 開いているシートの行は押しても何も起きない（隠そうとして押しがちなので、切り替えて閉じたりしない）。
 * 出し入れは一覧を閉じたときに1つの「元に戻す」にまとめる
 */
function sheetList(anchor) {
  if (!state.dbName) return;
  const before = loadHidden(), hidden = new Set(before);
  const keys = allKeys();
  const items = keys.map((k) => ({
    label: k.slice(2), icon: KIND_ICON[k[0]], hint: KIND_NAME[k[0]], check: !hidden.has(k), run: k === state.key ? null : () => showSheet(k),
    toggle: k === state.key ? null : () => {
      const on = hidden.has(k);
      if (on) hidden.delete(k); else hidden.add(k);
      saveHidden(hidden); renderTabs();
      return on;
    },
  }));
  // すべて再表示も、それまでの出し入れと合わせて閉じたときの1つの「元に戻す」にする
  const showAll = { label: tr('すべて再表示'), icon: '◉', run: () => hidden.clear() };
  searchList(anchor, items, tr('シートを検索…'), Math.max(0, keys.indexOf(state.key)), {
    footer: before.size ? showAll : null,
    onClose: () => {
      if (sameSet(before, hidden)) return;
      saveHidden(before);
      setHiddenSheets(hidden, tr('シートの表示の切り替え'));
    },
  });
}

/**
 * 検索欄つきの一覧。all: [{label, hint, icon, check, toggle, run}]（check を持つ一覧は、右端に ✓ の欄を取る）。↑↓ で選び、Enter かクリックで run。
 * run のない項目は押しても何も起きない（一覧も閉じない）。
 * toggle があれば ✓ を押せて、一覧を開いたまま toggle() の返す値に付け替える。footer: {label, icon, run} は一覧の下の操作。onClose は閉じたとき
 */
function searchList(anchor, all, placeholder, start = 0, { focusSearch = false, footer = null, onClose = null } = {}) {
  const input = el('input.input.palette-input', { class: focusSearch ? '' : 'pop-search', placeholder, autofocus: true });
  const list = el('div.palette-list.sheet-scroll');
  let items = all, active = start;
  const toggleTitle = (on) => (on ? tr('非表示にする') : tr('タブに出す'));
  const render = () => {
    list.replaceChildren(...items.map((c, i) => el('button.palette-item', {
      class: [i === active ? 'on' : '', c.run ? '' : 'inert'].join(' ').trim(),
      on: { mousedown: (e) => { e.preventDefault(); if (!c.run) return; closePopover(); c.run(); } },
    }, el('span.mi-icon', c.icon), el('span.mi-label', c.label), c.hint ? el('span.muted.sm', c.hint) : null,
      'check' in c ? (c.toggle
        ? el('span.pi-check.pi-toggle', { title: toggleTitle(c.check), on: { mousedown: (e) => {
          e.preventDefault(); e.stopPropagation();
          c.check = c.toggle(); e.currentTarget.textContent = c.check ? '✓' : ''; e.currentTarget.title = toggleTitle(c.check);
        } } }, c.check ? '✓' : '')
        : el('span.pi-check', c.check ? '✓' : '')) : null)));
    list.querySelector('.on')?.scrollIntoView({ block: 'nearest' });
  };
  input.addEventListener('input', () => {
    const s = input.value.toLowerCase();
    // 名前がそのまま一致するもの、名前が前方一致するもの、それ以外の順（Enter で打った名前のものが開くように）
    const rank = (c) => { const l = c.label.toLowerCase(); return l === s ? 0 : l.startsWith(s) ? 1 : 2; };
    items = all.filter((c) => c.label.toLowerCase().includes(s) || (c.hint || '').toLowerCase().includes(s))
      .sort((a, b) => rank(a) - rank(b));
    active = 0; render();
  });
  input.addEventListener('keydown', (e) => {
    if (e.key === 'ArrowDown') { e.preventDefault(); active = Math.min(items.length - 1, active + 1); render(); }
    if (e.key === 'ArrowUp') { e.preventDefault(); active = Math.max(0, active - 1); render(); }
    if (isEnter(e) && items[active]?.run) { e.preventDefault(); closePopover(); items[active].run(); }
  });
  render(); // 中身を入れてから出す（高さで上下どちらに出すかが決まる）
  const foot = footer && el('button.palette-item.palette-foot', { on: { mousedown: (e) => { e.preventDefault(); footer.run(); closePopover(); } } },
    el('span.mi-icon', footer.icon), el('span.mi-label', footer.label));
  popover(anchor, el('div.palette', input, list, foot), { className: 'palette-pop', onClose: () => { onClose?.(); state.grid?.focus(); } });
  list.querySelector('.on')?.scrollIntoView({ block: 'nearest' });
}

// PWA：アプリのファイルを端末に保存して電波なしでも起動できるようにする（sw.js）。
// あわせて、ブラウザが容量を空けるときに DB（OPFS）を消さないよう頼んでおく
if ('serviceWorker' in navigator) navigator.serviceWorker.register(new URL('../sw.js', import.meta.url)).catch(() => {});
navigator.storage?.persist?.().catch(() => {});

boot();
