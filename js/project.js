// プロジェクト（DB と、その DB を見るための端末側の設定）をファイル（.sqlitesheet）と URL で表す。
// 仕様は docs/openapi.json（人が読むのは docs/project-format.md）。ここは仕様どおりに読み書きするだけで、画面は main.js。
//   ファイル：{ format, version, db | db_embed, sheets: [{ type, name, sql?, widths?, heights?, headHeight?, headWrap?, summaryHeight?, format?, label?（{ column } / { columns } / { sql }）, sort?, filter?, mode?, hidden?, hiddenRelations?, shownRelations?, relOrigins?, cardHiddenRelations?, summary?, group?, viewKey?, viewColumns?, inputs?, sheetHidden? }] }
//   URL：同じキーをブラケット記法で（sheets[0][name]=…）。db_name はパス、db_embed は # の後ろ
import { t as tr } from './i18n.js';
import { CELL_FORMATS, SUMMARY_KINDS } from './grid.js';
import { KINDS as INPUT_KINDS } from './inputhint.js';

export const FORMAT = 'sqlite-sheet';
export const VERSION = 1;
export const EXT = '.sqlitesheet';
export const PICKER_TYPES = [{ description: tr('SQLiteシートのプロジェクト'), accept: { 'application/json': [EXT] } }];

const TYPES = { table: 't', view: 'v', query: 'q' };
const TYPE_OF = { t: 'table', v: 'view', q: 'query' };
/** URL だけのキー（ファイルに書いてあれば無視して知らせる） */
const URL_ONLY = ['db_name', 'project', 'sheet', 'range', 'card'];
/** 絞り込みの演算子（sources.js の FILTER_OPS と同じ。sources.js は DB を読み込むので、ここでは名前だけ持つ） */
const FILTER_OP_IDS = ['eq', 'in', 'ne', 'contains', 'starts', 'gt', 'ge', 'lt', 'le', 'null', 'notnull', 'empty'];
/** 集計行の集計の種類の id */
const SUMMARY_IDS = SUMMARY_KINDS.map((k) => k.id);

// ======================================================================
// ブラケット記法
// ======================================================================
/** キー「sheets[0][widths]["a[1]"]」→ ['sheets', 0, 'widths', 'a[1]']（書き方が違えば null） */
export function parseKey(k) {
  const i = k.indexOf('[');
  if (i === 0) return null;
  const path = [i < 0 ? k : k.slice(0, i)];
  let p = i < 0 ? k.length : i;
  while (p < k.length) {
    if (k[p] !== '[') return null;
    if (k[p + 1] === '"') {
      // JSON の文字列：閉じる " を探す（\" は飛ばす）
      let j = p + 2;
      while (j < k.length && k[j] !== '"') j += k[j] === '\\' ? 2 : 1;
      if (k[j + 1] !== ']') return null;
      try { path.push(JSON.parse(k.slice(p + 1, j + 1))); } catch { return null; }
      p = j + 2;
    } else {
      const j = k.indexOf(']', p);
      if (j < 0) return null;
      const seg = k.slice(p + 1, j);
      if (seg === '' || seg.includes('[')) return null;
      path.push(/^\d+$/.test(seg) ? Number(seg) : seg);
      p = j + 1;
    }
  }
  return path;
}

/** 値をそのまま（文字列で）書く所か。それ以外は JSON で書く（labelColumn は古い形。読むためだけに残す） */
function isStringPath(path) {
  if (path.length === 1) return ['format', 'db', 'db_embed', 'project'].includes(path[0]);
  if (path[0] !== 'sheets' || typeof path[1] !== 'number') return false;
  if (path.length === 4) return path[2] === 'label' && ['column', 'sql'].includes(path[3]);
  return path.length === 3 && ['type', 'name', 'sql', 'mode', 'labelColumn'].includes(path[2]);
}

/**
 * [キー, 値] の並び（URLSearchParams など）から、names に入っているキーで始まるものを木に組み立てる。
 * 返り値 { value: { キー: 値 }, error }。番号は並び順に使うだけ（飛んでいてもよい）
 */
export function fromBrackets(entries, names) {
  const leaves = [];
  for (const [k, v] of entries) {
    const path = parseKey(k);
    if (!path || !names.includes(path[0])) continue;
    leaves.push([path, v]);
  }
  const seen = new Map();
  for (const [path] of leaves) {
    const s = JSON.stringify(path);
    if (seen.has(s)) return { error: tr('URL に「{0}」が2回書かれています', [keyOf(path)]) };
    seen.set(s, path);
  }
  // 同じ所を2通りに書いていないか（ある道筋が、別の道筋の途中になっている）
  for (const [path] of leaves) {
    for (let n = 1; n < path.length; n++) {
      if (seen.has(JSON.stringify(path.slice(0, n)))) return { error: tr('URL の「{0}」と「{1}」は同じ所を2通りに書いています', [keyOf(path.slice(0, n)), keyOf(path)]) };
    }
  }
  const root = {};
  for (const [path, raw] of leaves) {
    let v = raw;
    if (!isStringPath(path)) {
      try { v = JSON.parse(raw); } catch { return { error: tr('URL の「{0}」の値が JSON として読めません', [keyOf(path)]) }; }
    }
    let node = root;
    for (let n = 0; n < path.length - 1; n++) {
      const seg = path[n], next = path[n + 1];
      if (node[seg] == null) node[seg] = typeof next === 'number' ? { [ARR]: true } : {};
      node = node[seg];
      if (typeof node !== 'object' || Array.isArray(node)) return { error: tr('URL の「{0}」は同じ所を2通りに書いています', [keyOf(path)]) };
      if (typeof next === 'number' && !node[ARR]) return { error: tr('URL の「{0}」の番号の付け方が合いません', [keyOf(path)]) };
    }
    node[path[path.length - 1]] = v;
  }
  return { value: compact(root) };
}
const ARR = Symbol('array');
/** 番号で組み立てたものを配列に（番号の順に詰める） */
function compact(node) {
  if (!node || typeof node !== 'object' || Array.isArray(node)) return node;
  if (node[ARR]) return Object.keys(node).map(Number).sort((a, b) => a - b).map((i) => compact(node[i]));
  for (const k of Object.keys(node)) node[k] = compact(node[k]);
  return node;
}
function keyOf(path) {
  return path.map((s, i) => (i === 0 ? s : typeof s === 'number' ? `[${s}]` : /^\d+$|[[\]]/.test(s) ? `[${JSON.stringify(s)}]` : `[${s}]`)).join('');
}

/** sheets → URL の [キー, 値]。文字列はそのまま、widths などはまとめて JSON（短くなる） */
export function sheetsToParams(sheets) {
  const out = [];
  sheets.forEach((s, i) => {
    for (const k of ['type', 'name', 'sql', 'widths', 'heights', 'headHeight', 'headWrap', 'summaryHeight', 'format', 'label', 'sort', 'filter', 'mode', 'hidden', 'hiddenRelations', 'shownRelations', 'relOrigins', 'cardHiddenRelations', 'summary', 'group', 'viewKey', 'viewColumns', 'inputs', 'sheetHidden']) {
      if (s[k] == null) continue;
      out.push([`sheets[${i}][${k}]`, typeof s[k] === 'string' ? s[k] : JSON.stringify(s[k])]);
    }
  });
  return out;
}

// ======================================================================
// 検査
// ======================================================================
const isRowKey = (v) => (Number.isInteger(v) && v >= 0)
  || (Array.isArray(v) && v.length > 0 && v.every((x) => x === null || typeof x === 'string' || (typeof x === 'number' && Number.isFinite(x))));
const isPx = (v) => typeof v === 'number' && Number.isFinite(v) && v > 0;

/**
 * sheets を検査する。壊れた要素は捨て、同じ type・name は最初の1つだけ残す。
 * 返り値 { sheets, bad: 捨てた要素の数 }。中の壊れた値（無い列など）はここでは見ない
 */
export function cleanSheets(list) {
  if (list == null) return { sheets: [], bad: 0 };
  if (!Array.isArray(list)) return { sheets: [], bad: 1 };
  const out = [], seen = new Set();
  let bad = 0;
  for (const s of list) {
    if (!s || typeof s !== 'object' || !(s.type in TYPES) || typeof s.name !== 'string' || !s.name
      || (s.type === 'query' ? typeof s.sql !== 'string' || !s.sql.trim() : s.sql != null)) { bad++; continue; }
    const id = s.type + ':' + s.name;
    if (seen.has(id)) continue;
    seen.add(id);
    const x = { type: s.type, name: s.name };
    if (s.type === 'query') x.sql = s.sql;
    if (s.widths && typeof s.widths === 'object' && !Array.isArray(s.widths)) {
      const w = Object.fromEntries(Object.entries(s.widths).filter(([, v]) => isPx(v)));
      if (Object.keys(w).length) x.widths = w;
    }
    if (Array.isArray(s.heights)) {
      const h = s.heights.filter((p) => Array.isArray(p) && p.length === 2 && isRowKey(p[0]) && isPx(p[1]));
      if (h.length) x.heights = h;
    }
    if (isPx(s.headHeight)) x.headHeight = s.headHeight;
    if (Array.isArray(s.headWrap)) {
      const hw = s.headWrap.filter((n) => typeof n === 'string');
      if (hw.length) x.headWrap = hw;
    }
    if (isPx(s.summaryHeight)) x.summaryHeight = s.summaryHeight;
    if (s.format && typeof s.format === 'object' && !Array.isArray(s.format)) {
      const f = {};
      for (const [k, cells] of Object.entries(s.format)) {
        if (!(k in CELL_FORMATS) || !Array.isArray(cells)) continue;
        const c = cells.filter((p) => Array.isArray(p) && p.length === 2 && isRowKey(p[0]) && typeof p[1] === 'string');
        if (c.length) f[k] = c;
      }
      if (Object.keys(f).length) x.format = f;
    }
    // ラベル：label（{ column } か { sql }）。古い形の labelColumn も読む
    const lb = cleanLabel(s.label) ?? cleanLabel(typeof s.labelColumn === 'string' ? { column: s.labelColumn } : null);
    if (lb) x.label = lb;
    const sv = cleanSheetView(s);
    if (sv) Object.assign(x, sv);
    const g = cleanGroup(s.group);
    if (g) x.group = g;
    const vk = s.type === 'view' ? cleanViewKey(s.viewKey) : null;
    if (vk) x.viewKey = vk;
    const vi = s.type === 'view' ? cleanViewColumns(s.viewColumns) : null;
    if (vi) x.viewColumns = vi;
    const inp = cleanInputs(s.inputs);
    if (inp) x.inputs = inp;
    if (s.sheetHidden === true) x.sheetHidden = true;
    out.push(x);
  }
  return { sheets: out, bad };
}

/**
 * .sqlitesheet の中身（文字列）を読む。返り値 { project: { db, db_embed, sheets }, warnings: [文] } か { error }。
 * db はまだ解決しない（相対パスの基準は呼ぶ側が決める）
 */
export function parseProjectFile(text) {
  let o;
  try { o = JSON.parse(text); } catch { return { error: tr('プロジェクトのファイルが JSON として読めません') }; }
  if (!o || typeof o !== 'object' || Array.isArray(o) || o.format !== FORMAT) return { error: tr('SQLiteシートのプロジェクトのファイルではありません') };
  if (!Number.isInteger(o.version) || o.version < 1) return { error: tr('プロジェクトのファイルの version が正しくありません') };
  const hasDb = typeof o.db === 'string' && o.db !== '', hasEmbed = typeof o.db_embed === 'string' && o.db_embed !== '';
  if (hasDb === hasEmbed) return { error: tr('プロジェクトのファイルには、db か db_embed のどちらか一方を書きます') };
  const warnings = [];
  if (o.version > VERSION) warnings.push(tr('新しい版（{0}）のプロジェクトです。一部の設定が反映されないかもしれません', [o.version]));
  const extra = URL_ONLY.filter((k) => k in o);
  if (extra.length) warnings.push(tr('ファイルには書けないキーを無視しました：{0}', [extra.join(', ')]));
  const { sheets, bad } = cleanSheets(o.sheets);
  if (bad) warnings.push(tr('壊れたシートの設定を {0} 個無視しました', [bad]));
  return { project: { db: hasDb ? o.db : null, db_embed: hasEmbed ? o.db_embed : null, sheets }, warnings };
}

/** 中身が .sqlitesheet らしいか（先頭が { で format が合う）。バイト列で見る */
export function looksLikeProject(bytes) {
  let i = 0;
  if (bytes[0] === 0xef && bytes[1] === 0xbb && bytes[2] === 0xbf) i = 3; // BOM
  while (i < bytes.length && [0x20, 0x09, 0x0a, 0x0d].includes(bytes[i])) i++;
  return bytes[i] === 0x7b && new TextDecoder().decode(bytes.slice(0, 4096)).includes(FORMAT);
}

// ======================================================================
// URL を読む
// ======================================================================
/**
 * アプリの URL を読む。base はアプリの場所のパス。
 * 返り値 { dbName, db, embed, project, sheets, sheet, legacy, sig, keep, warnings, error }
 *   keep：開いた後も URL に残す [キー, 値]（sheets などのプロジェクトのキー）
 *   sig：同じものを開いているかの見分け（DB の指し方とプロジェクトのキー）
 */
export function parseLink(u, base) {
  const path = u.pathname.startsWith(base) ? u.pathname.slice(base.length) : '';
  let dbName = null;
  try { dbName = decodeURIComponent(path.split('/')[0]) || null; } catch { /* 壊れたエンコードは無視 */ }
  const p = new URLSearchParams(u.search);
  const h = new URLSearchParams(!u.hash || u.hash.startsWith('#/') ? '' : u.hash.slice(1));
  const out = { dbName, db: null, embed: null, project: null, sheets: null, sheet: p.get('sheet'), legacy: false, keep: [], warnings: [], sig: null, error: null };
  const fail = (msg) => ({ ...out, error: msg });

  const tree = fromBrackets(p.entries(), ['format', 'version', 'db', 'project', 'sheets']);
  if (tree.error) return fail(tree.error);
  const v = tree.value;
  if (h.getAll('db_embed').length > 1 || h.getAll('data').length > 1) return fail(tr('URL に「{0}」が2回書かれています', ['db_embed']));
  if (v.format != null && v.format !== FORMAT) return fail(tr('URL の format が「{0}」ではありません', [FORMAT]));
  if (v.version != null && (!Number.isInteger(v.version) || v.version < 1)) return fail(tr('URL の version が正しくありません'));
  if (v.version > VERSION) out.warnings.push(tr('新しい版（{0}）のリンクです。一部の設定が反映されないかもしれません', [v.version]));
  out.db = typeof v.db === 'string' && v.db ? v.db : null;
  out.project = typeof v.project === 'string' && v.project ? v.project : null;
  out.embed = h.get('db_embed') || null;

  // 以前の書き方：#data= と query1= / query1.name=（読み込みだけ。新しい書き方と混ぜたらエラー）
  const legacyData = h.get('data');
  const nums = [...new Set([...p.keys()].map((k) => k.match(/^query(\d+)(\.name)?$/)?.[1]).filter(Boolean))].sort((a, b) => a - b);
  if (legacyData) {
    if (out.embed) return fail(tr('URL に以前の書き方（{0}）と新しい書き方（{1}）が混ざっています', ['data', 'db_embed']));
    out.embed = legacyData; out.legacy = true;
  }
  let sheets = v.sheets;
  if (nums.length) {
    if (sheets != null) return fail(tr('URL に以前の書き方（{0}）と新しい書き方（{1}）が混ざっています', ['query1', 'sheets']));
    sheets = nums.filter((n) => p.get('query' + n)?.trim())
      .map((n) => ({ type: 'query', name: p.get(`query${n}.name`)?.trim() || 'query' + n, sql: p.get('query' + n) }));
    out.legacy = true;
  }

  const ways = ['db', 'embed', 'project'].filter((k) => out[k]);
  if (ways.length > 1) return fail(tr('URL には db・db_embed・project のどれか1つしか書けません'));
  if (out.project && (sheets != null || v.format != null || v.version != null)) return fail(tr('project と一緒に書けるのは db_name・sheet・#（range・card）だけです'));
  if (!ways.length && sheets != null) return fail(tr('端末の DB を開く URL には sheets を書けません'));
  if (sheets != null) {
    const c = cleanSheets(sheets);
    if (c.bad) out.warnings.push(tr('壊れたシートの設定を {0} 個無視しました', [c.bad]));
    out.sheets = c.sheets;
    out.keep = sheetsToParams(c.sheets);
  }
  if (ways.length) out.sig = JSON.stringify([out.db, out.embed && fingerprint(out.embed), out.project, out.keep]);
  return out;
}

// ======================================================================
// 並べ替え・絞り込み・見せ方：シートの sort: ['列名:asc' | '列名:desc', …]（前ほど優先）・filter: [[列名, 演算子, 値], …]・mode: 'table' | 'gallery'。
// グループと同じく、シートの設定として端末（view:<DB>/<シート>）とプロジェクトに持つ。URL の # には書かない
// ======================================================================

/** シートの sort・filter・mode を検査する（どれも無ければ null） */
export function cleanSheetView(s) {
  if (!s || typeof s !== 'object') return null;
  const out = {};
  if (Array.isArray(s.sort)) {
    const seen = new Set();
    const sort = s.sort.map(parseGroupKey).filter((x) => x && !seen.has(x.col) && seen.add(x.col)).map((x) => `${x.col}:${x.dir}`);
    if (sort.length) out.sort = sort;
  }
  if (Array.isArray(s.filter)) {
    const filter = s.filter.filter((f) => Array.isArray(f) && typeof f[0] === 'string' && f[0] && FILTER_OP_IDS.includes(f[1]))
      .map(([col, op, value]) => [col, op, op === 'in'
        ? (Array.isArray(value) ? value : []).map((v) => (v == null ? null : String(v)))
        : value == null ? '' : String(value)]);
    if (filter.length) out.filter = filter;
  }
  if (s.mode === 'gallery') out.mode = 'gallery';
  if (Array.isArray(s.hidden)) {
    const hidden = [...new Set(s.hidden.filter((c) => typeof c === 'string' && c))];
    if (hidden.length) out.hidden = hidden;
  }
  // 関連：表は [表, 列]、ビューは [ビューの列, 表, 列]。hiddenRelations は、表ではカードに出さないもの、
  // ビューでは最初からある関連のうち外したもの。shownRelations（ビューだけ）は、最初は無い関連のうち足したもの。
  // 複合外部キーの関連では、列（ビューなら出発のビューの列も）が名前の配列になる。
  // relOrigins（ビューだけ）は、出どころをたどれない列に教えた元の列 [ビューの列, 表, 列]。
  // cardHiddenRelations（ビューとクエリ）は、シートにある関連のうちカードに出さないもの [ビュー・クエリの列, 表, 列]
  const isName = (x) => typeof x === 'string' && !!x;
  const isCols = (x) => isName(x) || (Array.isArray(x) && x.length > 1 && x.every(isName));
  const relOk = (r) => (r.length === 2 ? isName(r[0]) && isCols(r[1]) : isCols(r[0]) && isName(r[1]) && isCols(r[2]));
  for (const [k, lens, ok1] of [['hiddenRelations', [2, 3], relOk], ['shownRelations', [3], relOk], ['cardHiddenRelations', [3], relOk], ['relOrigins', [3], (r) => r.every(isName)]]) {
    if (!Array.isArray(s[k])) continue;
    const ok = s[k].filter((r) => Array.isArray(r) && lens.includes(r.length) && ok1(r));
    const rels = [...new Map(ok.map((r) => [JSON.stringify(r), r])).values()];
    if (rels.length) out[k] = rels;
  }
  if (s.summary && typeof s.summary === 'object' && !Array.isArray(s.summary)) {
    const summary = Object.fromEntries(Object.entries(s.summary).filter(([c, k]) => c && SUMMARY_IDS.includes(k)));
    if (Object.keys(summary).length) out.summary = summary;
  }
  return Object.keys(out).length ? out : null;
}

/** シートの sort・filter・mode・hidden・hiddenRelations・shownRelations・relOrigins・cardHiddenRelations・summary → ビューの { sorts, filters, mode, hidden, hiddenRelations, shownRelations, relOrigins, cardHiddenRelations, summary } */
export function sheetViewToView(sv) {
  return {
    sorts: (sv?.sort || []).map(parseGroupKey).filter(Boolean),
    filters: (sv?.filter || []).map(([col, op, value]) => ({ col, op, value })),
    mode: sv?.mode === 'gallery' ? 'gallery' : undefined,
    hidden: sv?.hidden || [],
    hiddenRelations: sv?.hiddenRelations || [],
    shownRelations: sv?.shownRelations || [],
    relOrigins: sv?.relOrigins || [],
    cardHiddenRelations: sv?.cardHiddenRelations || [],
    summary: sv?.summary || {},
  };
}

/** ビュー → シートの sort・filter・mode・hidden・hiddenRelations・shownRelations・relOrigins・cardHiddenRelations・summary（どれも無ければ null） */
export function viewToSheetView(v) {
  return cleanSheetView({
    sort: (v.sorts || []).map((x) => `${x.col}:${x.dir}`),
    filter: (v.filters || []).map((f) => [f.col, f.op, f.value ?? '']),
    mode: v.mode,
    hidden: v.hidden,
    hiddenRelations: v.hiddenRelations,
    shownRelations: v.shownRelations,
    relOrigins: v.relOrigins,
    cardHiddenRelations: v.cardHiddenRelations,
    summary: v.summary,
  });
}

/** 端末に保存したシートの並べ替え・絞り込み・見せ方（view:<DB>/<シート>） */
export const readSheetView = (dbKey, key) => cleanSheetView(readJson('view:' + sheetKey(dbKey, key), null));
export function writeSheetView(dbKey, key, sv) {
  try { if (sv) localStorage.setItem('view:' + sheetKey(dbKey, key), JSON.stringify(sv)); else localStorage.removeItem('view:' + sheetKey(dbKey, key)); } catch { /* 見た目の設定なので無視 */ }
}

// ======================================================================
// グループ：{ by: ['列名:asc' | '列名:desc', …]（前ほど左の列）, agg?: 'count' | '関数:列名', sort?, filter?, width?, show?: false, order?: [キー名 | 'Σ', …] }。
// agg を省けば行数（count(*)）。sort（'asc' | 'desc'）は集計の値でのグループの順、filter（[演算子, 値]）は集計の値で残すグループ、
// width は集計の列の幅。URL の # には書かない（以前の #group・#agg などは無視する）
// ======================================================================
const AGG_FNS = ['count', 'sum', 'avg', 'min', 'max'];
/** 集計の値での絞り込みに使える演算子（sources.js の FILTER_OPS の id のうち、数に意味のあるもの） */
export const AGG_FILTER_OPS = ['eq', 'ne', 'gt', 'ge', 'lt', 'le', 'null', 'notnull'];

/** [演算子, 値] → { op, value }（読めなければ null） */
function parseAggFilter(f) {
  if (!Array.isArray(f) || !AGG_FILTER_OPS.includes(f[0])) return null;
  return { op: f[0], value: f[1] == null ? '' : String(f[1]) };
}

/** '列名:asc' → { col, dir }（向きを省けば asc。読めなければ null） */
function parseGroupKey(v) {
  if (typeof v !== 'string') return null;
  const i = v.lastIndexOf(':'), dir = v.slice(i + 1);
  const x = i > 0 && (dir === 'asc' || dir === 'desc') ? { col: v.slice(0, i), dir } : { col: v, dir: 'asc' };
  return x.col ? x : null;
}

/** 'sum:価格' → { fn, col }、'count' → { fn: 'count', col: null }（読めなければ null） */
function parseAgg(v) {
  if (typeof v !== 'string') return null;
  const i = v.indexOf(':'), fn = i < 0 ? v : v.slice(0, i), col = i < 0 ? null : v.slice(i + 1) || null;
  return AGG_FNS.includes(fn) && (col || fn === 'count') ? { fn, col } : null;
}

/** グループの設定を検査する（キーが1つも無ければ null。同じ列は最初の1つだけ） */
export function cleanGroup(g) {
  if (!g || typeof g !== 'object' || !Array.isArray(g.by)) return null;
  const seen = new Set();
  const by = g.by.map(parseGroupKey).filter((x) => x && !seen.has(x.col) && seen.add(x.col)).map((x) => `${x.col}:${x.dir}`);
  if (!by.length) return null;
  const agg = parseAgg(g.agg), filter = parseAggFilter(g.filter);
  const out = agg && agg.col ? { by, agg: `${agg.fn}:${agg.col}` } : { by };
  if (g.show === false) out.show = false;
  // 比べる順：キーの列か Σ（集計）だけ、同じものは最初の1つ
  if (Array.isArray(g.order)) {
    const names = new Set(by.map((x) => parseGroupKey(x)?.col)), order = [...new Set(g.order.filter((n) => n === 'Σ' || names.has(n)))];
    if (order.length) out.order = order;
  }
  if (g.sort === 'asc' || g.sort === 'desc') out.sort = g.sort;
  if (filter) out.filter = [filter.op, filter.value];
  if (isPx(g.width)) out.width = Math.round(g.width);
  return out;
}

/** グループの設定 → ビューの { groups, agg } */
export function groupToView(g) {
  return {
    groups: (g?.by || []).map(parseGroupKey).filter(Boolean), agg: parseAgg(g?.agg) ?? { fn: 'count', col: null },
    aggSort: g?.sort ?? null, aggFilter: parseAggFilter(g?.filter), aggWidth: g?.width ?? null,
    aggOff: g?.show === false, groupOrder: g?.order ?? null,
  };
}

/** ビュー → グループの設定（グループにしていなければ null） */
export function viewToGroup(v) {
  if (!v.groups?.length) return null;
  return cleanGroup({
    by: v.groups.map((x) => `${x.col}:${x.dir}`), agg: v.agg?.col ? `${v.agg.fn}:${v.agg.col}` : undefined,
    sort: v.aggSort ?? undefined, filter: v.aggFilter ? [v.aggFilter.op, v.aggFilter.value] : undefined, width: v.aggWidth ?? undefined,
    show: v.aggOff ? false : undefined, order: v.groupOrder?.length ? v.groupOrder : undefined,
  });
}

/** 端末に保存したシートのグループ（group:<DB>/<シート>） */
export const readGroup = (dbKey, key) => cleanGroup(readJson('group:' + sheetKey(dbKey, key), null));
export function writeGroup(dbKey, key, g) {
  try { if (g) localStorage.setItem('group:' + sheetKey(dbKey, key), JSON.stringify(g)); else localStorage.removeItem('group:' + sheetKey(dbKey, key)); } catch { /* 見た目の設定なので無視 */ }
}

/**
 * ビューのキーの設定を検査する。{mode:'auto'}（既定なので null を返す）・{mode:'none'}・{mode:'set', cols:[列名…]}
 */
export function cleanViewKey(k) {
  if (!k || typeof k !== 'object') return null;
  if (k.mode === 'none') return { mode: 'none' };
  if (k.mode === 'set' && Array.isArray(k.cols)) {
    const cols = [...new Set(k.cols.filter((c) => typeof c === 'string' && c))];
    return cols.length ? { mode: 'set', cols } : null;
  }
  return null;
}

/** 端末に保存したビューのキー（viewkey:<DB>/v:<名前>）。無ければ自動 */
export const readViewKey = (dbKey, key) => cleanViewKey(readJson('viewkey:' + sheetKey(dbKey, key), null)) ?? { mode: 'auto' };
export function writeViewKey(dbKey, key, k) {
  const v = cleanViewKey(k);
  try { if (v) localStorage.setItem('viewkey:' + sheetKey(dbKey, key), JSON.stringify(v)); else localStorage.removeItem('viewkey:' + sheetKey(dbKey, key)); } catch { /* 無視 */ }
}

/** ビューの列の決まり：元の表の列の決まりを当てはめず、トリガーが値を決める列の名前 { byTrigger: [列名] }。無ければ null */
export function cleanViewColumns(v) {
  if (!v || typeof v !== 'object' || !Array.isArray(v.byTrigger)) return null;
  const cols = [...new Set(v.byTrigger.filter((c) => typeof c === 'string' && c))];
  return cols.length ? { byTrigger: cols } : null;
}

/** 端末に保存したビューの列の決まり（viewcols:<DB>/v:<名前>）。無ければ全部の列を元の表に合わせる */
export const readViewColumns = (dbKey, key) => cleanViewColumns(readJson('viewcols:' + sheetKey(dbKey, key), null)) ?? { byTrigger: [] };
export function writeViewColumns(dbKey, key, v) {
  const x = cleanViewColumns(v);
  try { if (x) localStorage.setItem('viewcols:' + sheetKey(dbKey, key), JSON.stringify(x)); else localStorage.removeItem('viewcols:' + sheetKey(dbKey, key)); } catch { /* 無視 */ }
}

/** 列ごとの入力の補助の設定 { 列名: 種類 | 'none' }（自動の列は書かない）。知らない種類は捨てる。何もなければ null */
export function cleanInputs(v) {
  if (!v || typeof v !== 'object' || Array.isArray(v)) return null;
  const x = Object.fromEntries(Object.entries(v).filter(([c, k]) => c && (k === 'none' || INPUT_KINDS.includes(k))));
  return Object.keys(x).length ? x : null;
}

/** 端末に保存した入力の補助の設定（inputs:<DB>/<シート>）。無ければ {}（すべて自動） */
export const readInputs = (dbKey, key) => cleanInputs(readJson('inputs:' + sheetKey(dbKey, key), null)) ?? {};
export function writeInputs(dbKey, key, v) {
  const x = cleanInputs(v);
  try { if (x) localStorage.setItem('inputs:' + sheetKey(dbKey, key), JSON.stringify(x)); else localStorage.removeItem('inputs:' + sheetKey(dbKey, key)); } catch { /* 無視 */ }
}

/** ラベルの設定 { column }・{ columns }（2列以上。1列なら column にする）・{ sql } のどれか1つ。違う形なら null（自動） */
export function cleanLabel(v) {
  if (!v || typeof v !== 'object' || Array.isArray(v)) return null;
  if (typeof v.sql === 'string' && v.sql.trim()) return { sql: v.sql.trim() };
  if (Array.isArray(v.columns)) {
    const cols = [...new Set(v.columns.filter((c) => typeof c === 'string' && c))];
    if (cols.length > 1) return { columns: cols };
    if (cols.length) return { column: cols[0] };
  }
  if (typeof v.column === 'string' && v.column) return { column: v.column };
  return null;
}

/** 端末に保存したラベル（label:<DB>/<シート>）。古い版は列名をそのまま入れていた */
export function readLabel(dbKey, key) {
  let raw;
  try { raw = localStorage.getItem('label:' + sheetKey(dbKey, key)); } catch { return null; }
  if (!raw) return null;
  try { const v = JSON.parse(raw); if (v && typeof v === 'object') return cleanLabel(v); } catch { /* 古い形 */ }
  return { column: raw };
}
export function writeLabel(dbKey, key, v) {
  const x = cleanLabel(v);
  try { if (x) localStorage.setItem('label:' + sheetKey(dbKey, key), JSON.stringify(x)); else localStorage.removeItem('label:' + sheetKey(dbKey, key)); } catch { /* 無視 */ }
}

/** 文字列の短い指紋（長いデータをそのままキーにしない） */
export function fingerprint(str) {
  let h = 0x811c9dc5;
  for (let i = 0; i < str.length; i++) h = Math.imul(h ^ str.charCodeAt(i), 0x01000193);
  return (h >>> 0).toString(36) + '-' + str.length.toString(36);
}

// ======================================================================
// 端末側の設定（localStorage）との行き来
// 列の幅は w:<DB>/<シート>、行の高さは h:…、セルの書式は CELL_FORMATS の store（wrapc: など）。
// <シート> はテーブルなら名前、ビュー・クエリは内部キー（v:名前・q:名前）。
// 行は「行のキー」の文字列：テーブルは主キーの {列名: 値}（主キーが無ければ {_rowid_: 値}）の JSON、ほかは #何行目
// ======================================================================
const sheetKey = (dbKey, key) => `${dbKey}/${key[0] === 't' ? key.slice(2) : key}`;
const readJson = (k, def) => { try { const v = JSON.parse(localStorage.getItem(k)); return v ?? def; } catch { return def; } };
const writeJson = (k, v) => { try { localStorage.setItem(k, JSON.stringify(v)); } catch { /* 見た目の設定なので無視 */ } };

/** 端末の行のキー → 仕様の行キー（読めなければ undefined） */
function toRowKey(id) {
  if (/^#\d+$/.test(id)) return Number(id.slice(1));
  try { const o = JSON.parse(id); return o && typeof o === 'object' && !Array.isArray(o) ? Object.values(o) : undefined; } catch { return undefined; }
}
/** 仕様の行キー → 端末の行のキー。pk はテーブルの主キーの列名（主キーが無ければ []）、テーブルでなければ null */
function fromRowKey(rk, pk) {
  if (Number.isInteger(rk)) return pk ? undefined : '#' + rk;
  if (!pk) return undefined;
  if (!pk.length) return rk.length === 1 ? JSON.stringify({ _rowid_: rk[0] }) : undefined;
  return rk.length === pk.length ? JSON.stringify(Object.fromEntries(pk.map((p, i) => [p, rk[i]]))) : undefined;
}

/** 今の端末側の設定 → sheets。keys は並び順の内部キー、queries は [{name, sql}] */
export function collectSheets(dbKey, keys, queries) {
  const sqlOf = new Map(queries.map((x) => [x.name, x.sql]));
  const h = readJson('hidden:' + dbKey, []), hidden = new Set(Array.isArray(h) ? h : []);
  return keys.map((key) => {
    const s = { type: TYPE_OF[key[0]], name: key.slice(2) };
    if (key[0] === 'q') s.sql = sqlOf.get(s.name) ?? '';
    const sk = sheetKey(dbKey, key);
    const w = readJson('w:' + sk, {});
    if (w && typeof w === 'object' && Object.keys(w).length) s.widths = w;
    const h = Object.entries(readJson('h:' + sk, {}) || {}).map(([id, px]) => [toRowKey(id), px]).filter(([rk]) => rk !== undefined);
    if (h.length) s.heights = h;
    const hh = Number(localStorage.getItem('hh:' + sk));
    if (Number.isFinite(hh) && hh > 0) s.headHeight = hh;
    const sh = Number(localStorage.getItem('sh:' + sk));
    if (Number.isFinite(sh) && sh > 0) s.summaryHeight = sh;
    const hw = readJson('hw:' + sk, []);
    if (Array.isArray(hw) && hw.length) s.headWrap = hw;
    const f = {};
    for (const [name, def] of Object.entries(CELL_FORMATS)) {
      const cells = (readJson(def.store + sk, []) || []).map((c) => {
        try { const [id, col] = JSON.parse(c); const rk = toRowKey(id); return rk === undefined ? null : [rk, col]; } catch { return null; }
      }).filter(Boolean);
      if (cells.length) f[name] = cells;
    }
    if (Object.keys(f).length) s.format = f;
    const lb = readLabel(dbKey, key);
    if (lb) s.label = lb;
    const sv = readSheetView(dbKey, key);
    if (sv) Object.assign(s, sv);
    const g = readGroup(dbKey, key);
    if (g) s.group = g;
    const vk = key[0] === 'v' ? cleanViewKey(readJson('viewkey:' + sk, null)) : null;
    if (vk) s.viewKey = vk;
    const vi = key[0] === 'v' ? cleanViewColumns(readJson('viewcols:' + sk, null)) : null;
    if (vi) s.viewColumns = vi;
    const inp = cleanInputs(readJson('inputs:' + sk, null));
    if (inp) s.inputs = inp;
    if (hidden.has(key)) s.sheetHidden = true;
    return s;
  });
}

/**
 * sheets を端末側の設定に入れる（読み込んだばかりの DB に使う。前の値は呼ぶ側で消しておく）。
 * クエリシートの一覧・シートの並びと非表示・列の幅・行の高さ・セルの書式・ラベル。pkOf(テーブル名) は主キーの列名（無い表なら null）
 */
export async function applySheets(dbKey, sheets, pkOf) {
  writeJson('queries:' + dbKey, sheets.filter((s) => s.type === 'query').map(({ name, sql }) => ({ name, sql })));
  writeJson('order:' + dbKey, sheets.map((s) => TYPES[s.type] + ':' + s.name));
  const hidden = sheets.filter((s) => s.sheetHidden).map((s) => TYPES[s.type] + ':' + s.name);
  if (hidden.length) writeJson('hidden:' + dbKey, hidden);
  for (const s of sheets) await applySheet(dbKey, s, pkOf);
}

/** 1つのシートの設定を端末側に入れる（前の値は呼ぶ側で消しておく） */
export async function applySheet(dbKey, s, pkOf) {
  const key = TYPES[s.type] + ':' + s.name, sk = sheetKey(dbKey, key);
  // ラベルは列名か式だけ（無い列・エラーになる式なら使うときに自動に戻る）
  if (s.label) writeLabel(dbKey, key, s.label);
  // グループも列名だけ（無い列は開くときに外す）
  if (s.group) writeGroup(dbKey, key, s.group);
  const sv = cleanSheetView(s);
  if (sv) writeSheetView(dbKey, key, sv);
  if (s.viewKey) writeViewKey(dbKey, key, s.viewKey);
  if (s.viewColumns) writeViewColumns(dbKey, key, s.viewColumns);
  if (s.inputs) writeInputs(dbKey, key, s.inputs);
  // 見出しの高さと折り返し（折り返しは列名だけ。無い列は使わないだけ）
  if (s.headHeight) try { localStorage.setItem('hh:' + sk, String(Math.round(s.headHeight))); } catch { /* 無視 */ }
  if (s.summaryHeight) try { localStorage.setItem('sh:' + sk, String(Math.round(s.summaryHeight))); } catch { /* 無視 */ }
  if (s.headWrap) writeJson('hw:' + sk, s.headWrap);
  if (!s.widths && !s.heights && !s.format) return;
  const pk = s.type === 'table' ? await pkOf(s.name) : null;
  if (s.type === 'table' && !pk) return; // 無いテーブル
  if (s.widths) writeJson('w:' + sk, s.widths);
  if (s.heights) {
    const h = {};
    for (const [rk, px] of s.heights) { const id = fromRowKey(rk, pk); if (id !== undefined) h[id] = px; }
    if (Object.keys(h).length) writeJson('h:' + sk, h);
  }
  for (const [name, cells] of Object.entries(s.format || {})) {
    const list = cells.map(([rk, col]) => { const id = fromRowKey(rk, pk); return id === undefined ? null : JSON.stringify([id, col]); }).filter(Boolean);
    if (list.length) writeJson(CELL_FORMATS[name].store + sk, list);
  }
}

// ======================================================================
// DB とのずれ：プロジェクトのシートの設定が指す表・ビュー・列が、DB に無いもの
// ======================================================================
const colOf = (v) => parseGroupKey(v)?.col;
/** 列を指す設定ごとの、[指す列名の一覧, 無い列を除いた値（空なら undefined）] */
const COLUMN_REFS = {
  widths: (v, ok) => { const x = Object.fromEntries(Object.entries(v).filter(([c]) => ok(c))); return [Object.keys(v), Object.keys(x).length ? x : undefined]; },
  headWrap: (v, ok) => { const x = v.filter(ok); return [v, x.length ? x : undefined]; },
  inputs: (v, ok) => COLUMN_REFS.widths(v, ok),
  hidden: (v, ok) => COLUMN_REFS.headWrap(v, ok),
  summary: (v, ok) => COLUMN_REFS.widths(v, ok),
  sort: (v, ok) => { const x = v.filter((k) => ok(colOf(k))); return [v.map(colOf), x.length ? x : undefined]; },
  filter: (v, ok) => { const x = v.filter((f) => ok(f[0])); return [v.map((f) => f[0]), x.length ? x : undefined]; },
  label: (v, ok) => {
    if (v.column) return [[v.column], ok(v.column) ? v : undefined];
    if (v.columns) { const x = v.columns.filter(ok); return [v.columns, x.length > 1 ? { columns: x } : x.length ? { column: x[0] } : undefined]; }
    return [[], v]; // 式は列名を読み取れないので、そのまま（エラーになれば使うときに自動に戻る）
  },
  group: (v, ok) => {
    const agg = v.agg && v.agg.slice(v.agg.indexOf(':') + 1);
    const by = v.by.filter((k) => ok(colOf(k)));
    if (!by.length) return [[...v.by.map(colOf), ...(agg ? [agg] : [])], undefined];
    const x = { ...v, by };
    if (agg && !ok(agg)) delete x.agg;
    if (x.order) { const names = new Set(by.map(colOf)); x.order = x.order.filter((n) => n === 'Σ' || names.has(n)); if (!x.order.length) delete x.order; }
    return [[...v.by.map(colOf), ...(agg ? [agg] : [])], x];
  },
  viewKey: (v, ok) => { if (v.mode !== 'set') return [[], v]; const cols = v.cols.filter(ok); return [v.cols, cols.length ? { mode: 'set', cols } : undefined]; },
  viewColumns: (v, ok) => { const x = v.byTrigger.filter(ok); return [v.byTrigger, x.length ? { byTrigger: x } : undefined]; },
  format: (v, ok) => {
    const x = Object.fromEntries(Object.entries(v).map(([n, cells]) => [n, cells.filter(([, c]) => ok(c))]).filter(([, cells]) => cells.length));
    return [Object.values(v).flatMap((cells) => cells.map(([, c]) => c)), Object.keys(x).length ? x : undefined];
  },
};

// 関連の設定：表のシートは [表, 列]、ビューのシートは [ビューの列, 表, 列]（列は組のこともある）。
// 指す表（relOrigins はビューのことも）と列、ビューのシートなら出発のビューの列が、どれも DB にあれば残す
const REL_KEYS = ['hiddenRelations', 'shownRelations', 'relOrigins', 'cardHiddenRelations'];
const namesOf = (c) => (Array.isArray(c) ? c : [c]);
function relAlive(r, own, objs) {
  const [vc, rt, c] = r.length === 3 ? r : [null, ...r];
  if (vc != null && !namesOf(vc).every((x) => own.has(x))) return false;
  const t = objs.get('table:' + rt) || objs.get('view:' + rt);
  return !!t && namesOf(c).every((x) => t.has(x));
}
/** 一覧に出す関連の書き方（「表.列」。ビューのシートは「ビューの列 → 表.列」） */
function relText(r) {
  const [vc, rt, c] = r.length === 3 ? r : [null, ...r];
  const cols = (x) => (Array.isArray(x) ? `(${x.join(', ')})` : x);
  return `「${vc != null ? cols(vc) + ' → ' : ''}${rt}.${cols(c)}」`;
}

/**
 * プロジェクトのシートの設定と DB（schema は [{ type, name, columns }]）のずれ。
 * 返り値 { sheets: 無い表・ビューのシート [{ type, name }], columns: [{ type, name, columns: [無い列名…] }],
 *   relations: [{ type, name, relations: [指す先の無い関連の書き方…] }], total: 表・ビューのシートの数 }
 */
export function findMismatch(sheets, schema) {
  const objs = new Map(schema.map((o) => [o.type + ':' + o.name, new Set(o.columns)]));
  const out = { sheets: [], columns: [], relations: [], total: 0 };
  for (const s of sheets) {
    if (s.type === 'query') continue;
    out.total++;
    const cols = objs.get(s.type + ':' + s.name);
    if (!cols) { out.sheets.push({ type: s.type, name: s.name }); continue; }
    const missing = new Set();
    for (const [k, ref] of Object.entries(COLUMN_REFS)) if (s[k]) for (const c of ref(s[k], () => true)[0]) if (c && !cols.has(c)) missing.add(c);
    if (missing.size) out.columns.push({ type: s.type, name: s.name, columns: [...missing] });
    const rels = new Set(REL_KEYS.flatMap((k) => (s[k] || []).filter((r) => !relAlive(r, cols, objs)).map(relText)));
    if (rels.size) out.relations.push({ type: s.type, name: s.name, relations: [...rels] });
  }
  return out;
}

/** ずれた設定を消したシートの設定（無い表・ビューのシートは除き、無い列・表を指す設定は外す） */
export function fitSheets(sheets, schema) {
  const objs = new Map(schema.map((o) => [o.type + ':' + o.name, new Set(o.columns)]));
  return sheets.flatMap((s) => {
    if (s.type === 'query') return [s];
    const cols = objs.get(s.type + ':' + s.name);
    if (!cols) return [];
    const x = { ...s }, ok = (c) => cols.has(c);
    for (const [k, ref] of Object.entries(COLUMN_REFS)) if (x[k]) { const v = ref(x[k], ok)[1]; if (v === undefined) delete x[k]; else x[k] = v; }
    for (const k of REL_KEYS) if (x[k]) { const v = x[k].filter((r) => relAlive(r, cols, objs)); if (v.length) x[k] = v; else delete x[k]; }
    return [x];
  });
}

/** シートの設定の、自分の列を指すところを ren(列名) → 新しい列名 で付け替えたもの。fields は付け替える設定の名前 */
export function renameSheetColumns(s, ren, fields) {
  const x = { ...s }, rk = (k) => { const g = parseGroupKey(k); return g ? `${ren(g.col)}:${g.dir}` : k; };
  const R = {
    widths: (v) => Object.fromEntries(Object.entries(v).map(([c, w]) => [ren(c), w])),
    headWrap: (v) => v.map(ren),
    hidden: (v) => v.map(ren),
    inputs: (v) => R.widths(v),
    summary: (v) => R.widths(v),
    sort: (v) => v.map(rk),
    filter: (v) => v.map(([c, ...r]) => [ren(c), ...r]),
    label: (v) => (v.column ? { column: ren(v.column) } : v.columns ? { columns: v.columns.map(ren) } : v),
    group: (v) => ({
      ...v, by: v.by.map(rk),
      ...(v.agg ? { agg: v.agg.slice(0, v.agg.indexOf(':') + 1) + ren(v.agg.slice(v.agg.indexOf(':') + 1)) } : {}),
      ...(v.order ? { order: v.order.map((n) => (n === 'Σ' ? n : ren(n))) } : {}),
    }),
    format: (v) => Object.fromEntries(Object.entries(v).map(([n, cells]) => [n, cells.map(([r, c]) => [r, ren(c)])])),
  };
  for (const k of fields) if (x[k] && R[k]) x[k] = R[k](x[k]);
  return x;
}

/** 書き出すプロジェクトの JSON（文字列）。db は URL・相対パスか null、embed は db_embed の文字列か null */
export function projectText({ db, embed, sheets }) {
  const o = { format: FORMAT, version: VERSION };
  if (db) o.db = db; else o.db_embed = embed;
  o.sheets = sheets;
  return JSON.stringify(o, null, 2) + '\n';
}
