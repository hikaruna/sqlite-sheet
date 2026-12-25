// グリッドのデータ元：テーブル（編集可）と、ビュー/クエリ（読み取り専用）
import { t as tr } from './i18n.js';
import { db, q, inline, lit } from './db-client.js';
import { affinity, readTable } from './schema.js';
import { columnHint, hintLabel } from './inputhint.js';
import { pushChanges } from './undo.js';
import { txMarks } from './txmarks.js';

export const FILTER_OPS = [
  { id: 'eq', label: tr('＝ 等しい'), sql: (c) => `${c} = ?` },
  // 値は配列（null は NULL の行）。候補から選ぶ
  { id: 'in', label: tr('∈ いずれかに等しい'), multi: true },
  { id: 'ne', label: tr('≠ 等しくない'), sql: (c) => `${c} IS NOT ?` },
  { id: 'contains', label: tr('含む'), sql: (c) => `instr(${c}, ?) > 0` },
  { id: 'starts', label: tr('で始まる'), sql: (c) => `substr(${c}, 1, length(?1)) = ?1`, named: true },
  { id: 'gt', label: tr('＞ より大きい'), sql: (c) => `${c} > ?` },
  { id: 'ge', label: tr('≧ 以上'), sql: (c) => `${c} >= ?` },
  { id: 'lt', label: tr('＜ より小さい'), sql: (c) => `${c} < ?` },
  { id: 'le', label: tr('≦ 以下'), sql: (c) => `${c} <= ?` },
  { id: 'null', label: tr('NULL である'), sql: (c) => `${c} IS NULL`, noValue: true },
  { id: 'notnull', label: tr('NULL でない'), sql: (c) => `${c} IS NOT NULL`, noValue: true },
  { id: 'empty', label: tr('空（NULL か空文字）'), sql: (c) => `coalesce(${c}, '') = ''`, noValue: true },
];

/** 入力文字列を列の型に合わせた値に */
export function convertInput(value, type) {
  if (value === null || value === undefined || value instanceof Uint8Array) return value ?? null;
  if (typeof value !== 'string') return value;
  const a = affinity(type);
  if (a === 'TEXT' || a === 'BLOB') return value;
  let t = value.trim();
  // スプレッドシートからの貼り付けに多い桁区切り（1,200）も数値として扱う
  if (/^[-+]?\d{1,3}(,\d{3})+(\.\d+)?$/.test(t)) t = t.replaceAll(',', '');
  if (/^[-+]?\d+$/.test(t)) {
    const n = Number(t);
    return Number.isSafeInteger(n) ? n : BigInt(t);
  }
  if (a !== 'INTEGER' && /^[-+]?(\d+\.?\d*|\.\d+)(e[-+]?\d+)?$/i.test(t)) return Number(t);
  return value;
}

// ---------- フォーム（入力中の文字列）と DBの値 ----------
// 普通の文字は値、= で始まれば SQL の式、'= で始まれば先頭の ' を外した文字列

/** フォームの文字列を { expr }（式）か { value }（値）に分ける */
export function parseInput(text, type) {
  if (typeof text !== 'string') return { value: convertInput(text, type) };
  if (text.startsWith('=')) return { expr: text.slice(1) };
  if (/^'+=/.test(text)) return { value: text.slice(1) };
  return { value: convertInput(text, type) };
}

/** DBの値を、フォームを開いたときの文字列に */
export function formText(v) {
  if (v === null || v === undefined) return '=NULL';
  const s = String(v);
  return /^'*=/.test(s) ? "'" + s : s;
}

/** フォームの値の印（DBの値と区別するため、書き込みではこの形で渡す） */
export const form = (text) => ({ form: text });

/**
 * 選んだ値（DBの値）を、型を保ったまま書き込む値に。列の型で数に変わってしまう文字列（ANY の列の '1' など）は、
 * SQL の文字列の式にして渡す（CHECK の IN ('1') に通るように）
 */
export function keepType(v, type) {
  return typeof v === 'string' && convertInput(v, type) !== v ? form(`='${v.replaceAll("'", "''")}'`) : v;
}

/** keepType の値を、フォームの文字列に（新しい行の下書き・入力欄に入れる） */
export const formOf = (w) => (isForm(w) ? w.form : w === '' ? "=''" : formText(w));

/** バインドする値が同じか（バイト列は中身で比べる） */
function sameValue(a, b) {
  if (a === b) return true;
  if (a instanceof Uint8Array && b instanceof Uint8Array) return a.length === b.length && a.every((x, i) => x === b[i]);
  return false;
}
const isForm = (v) => v !== null && typeof v === 'object' && !(v instanceof Uint8Array) && 'form' in v;

/** 外側の括弧が式全体を囲んでいるか（"(a) + (b)" は囲んでいない） */
function wrapsAll(d) {
  if (!d.startsWith('(') || !d.endsWith(')')) return false;
  let depth = 0, quote = null;
  for (let i = 0; i < d.length; i++) {
    const ch = d[i];
    if (quote) { if (ch === quote) quote = null; continue; }
    if (ch === "'" || ch === '"') { quote = ch; continue; }
    if (ch === '(') depth++;
    else if (ch === ')' && --depth === 0 && i < d.length - 1) return false;
  }
  return true;
}

/** 列の既定値（DEFAULT 句）を、既定値のフォームの文字列に。既定値なしは空 */
export function defaultToForm(sql) {
  if (sql == null || sql === '') return '';
  const d = sql.trim();
  if (/^[-+]?(\d+\.?\d*|\.\d+)(e[-+]?\d+)?$/i.test(d)) return d;
  const m = d.match(/^'((?:[^']|'')*)'$/s);
  if (m) {
    const v = m[1].replaceAll("''", "'");
    return v === '' ? "=''" : formText(v);
  }
  return '=' + (wrapsAll(d) ? d.slice(1, -1).trim() : d);
}

/** 既定値のフォームの文字列を、DEFAULT 句に書ける形に。空は既定値なし（null） */
export function formToDefault(text, type) {
  if (text === '') return null;
  const p = parseInput(text, type);
  if (!('expr' in p)) return lit(p.value);
  const e = p.expr.trim();
  return /^(NULL|TRUE|FALSE|CURRENT_(TIME|DATE|TIMESTAMP)|[-+]?(\d+\.?\d*|\.\d+)(e[-+]?\d+)?|'(?:[^']|'')*'|X'[0-9a-f]*')$/is.test(e) || wrapsAll(e) ? e : `(${e})`;
}

/** SQLite のエラーを日本語に */
export function friendlyError(msg) {
  const m = String(msg);
  let r;
  if ((r = m.match(/UNIQUE constraint failed: (.+)/))) return tr('重複しています（一意制約: {0}）', [r[1]]);
  if ((r = m.match(/NOT NULL constraint failed: (.+)/))) return tr('空（NULL）にできません: {0}', [r[1]]);
  if (/FOREIGN KEY constraint failed/.test(m)) return tr('外部キー制約違反：参照先に存在しない値か、他の行から参照されています');
  if ((r = m.match(/CHECK constraint failed: (.+)/))) return tr('CHECK 制約に違反しています: {0}', [r[1]]);
  if ((r = m.match(/cannot store (\w+) value in (\w+) column (.+)/))) return tr('{0} は {1} 型です（{2} は入れられません）', [r[3], r[2], r[1]]);
  if ((r = m.match(/no such table: (.+)/))) return tr('テーブル {0} がありません', [r[1]]);
  if ((r = m.match(/no such column: (.+)/))) return tr('列 {0} がありません', [r[1]]);
  if ((r = m.match(/near "(.+?)": syntax error/))) return tr('SQL の構文エラー（"{0}" 付近）', [r[1]]);
  // Worker（db-worker.js）が出す日本語のエラーも、英語のときは訳す
  if (m === 'BUSY' || m.endsWith(': BUSY')) return tr('ほかのタブでブラウザの DB を使っています。そのタブで一覧やブラウザに保存した DB を閉じてから、もう一度お試しください');
  if (m.includes('クエリシートでは読み取り（SELECT）だけ使えます。データを変更する SQL は SQL コンソールで実行してください')) return tr('クエリシートでは読み取り（SELECT）だけ使えます。データを変更する SQL は SQL コンソールで実行してください');
  if (m.includes('クエリシートには SQL を1文だけ書けます')) return tr('クエリシートには SQL を1文だけ書けます');
  if ((r = m.match(/^「(.+)」は既にあります$/))) return tr('「{0}」は既にあります', [r[1]]);
  if ((r = m.match(/^ファイルに保存できませんでした：(.*)$/s))) return tr('ファイルに保存できませんでした：{0}', [r[1]]);
  if ((r = m.match(/^外部キー制約に違反する行が (\d+) 件あるため適用できません（例: (.+)）$/))) return tr('外部キー制約に違反する行が {0} 件あるため適用できません（例: {1}）', [r[1], r[2]]);
  if ((r = m.match(/^(.+) に失敗しました（(.+)）$/))) return tr('{0} に失敗しました（{1}）', [tr(r[1]), r[2]]);
  return tr(m);
}

/** 式を計算したときのエラーを、ユーザーが書いた式に合わせた言葉に */
function exprError(msg, newRow) {
  const m = String(msg);
  let r;
  if (/incomplete input/.test(m)) return tr('式が途中で終わっています（括弧や引用符が閉じているか確かめてください）');
  if ((r = m.match(/near "(.+?)": syntax error/))) {
    // ) や FROM はアプリが式のあとに足したもの。そこで止まるのは、式の書き方そのものの誤り
    return r[1] === ')' || /^from$/i.test(r[1]) ? tr('式の書き方が正しくありません') : tr('"{0}" 付近の書き方が正しくありません', [r[1]]);
  }
  if ((r = m.match(/no such column: (.+)/))) return newRow ? tr('新しい行の式では列（{0}）を使えません', [r[1]]) : tr('列 {0} がありません', [r[1]]);
  if ((r = m.match(/no such function: (.+)/))) return tr('関数 {0} はありません', [r[1]]);
  return friendlyError(m);
}

/** 絞り込みの候補の数の上限 */
const CANDIDATE_MAX = 500;

/** 絞り込みの候補：from（絞り込みを当てない FROM）の列 col の値ごとの {value, label, count}。値の順 */
async function candidates(query, from, col, label) {
  const r = await query(`SELECT ${col}, ${label ?? 'NULL'}, count(*)${from} GROUP BY 1 ORDER BY 1 LIMIT ${CANDIDATE_MAX}`, []);
  return r.rows.map(([v, l, n]) => ({ value: v, label: l, count: Number(n) }));
}

function whereClause(filters, colExpr) {
  const parts = [], bind = [];
  for (const f of filters) {
    const op = FILTER_OPS.find((o) => o.id === f.op);
    if (!op) continue;
    if (op.multi) {
      // 選んだ値のどれか。NULL は IN では比べられないので IS NULL で足す。何も選んでいなければ条件にしない
      const vals = Array.isArray(f.value) ? f.value : [];
      const some = vals.filter((v) => v != null), c = colExpr(f.col), or = [];
      if (some.length) { or.push(`${c} IN (${some.map(() => '?').join(', ')})`); bind.push(...some); }
      if (some.length < vals.length) or.push(`${c} IS NULL`);
      if (or.length) parts.push(`(${or.join(' OR ')})`);
      continue;
    }
    let sql = op.sql(colExpr(f.col));
    if (op.named) {
      // ?1 を使うものは位置引数に展開
      sql = sql.replaceAll('?1', '?');
      bind.push(f.value, f.value);
    } else if (!op.noValue) bind.push(f.value);
    parts.push(sql);
  }
  return { sql: parts.length ? ' WHERE ' + parts.join(' AND ') : '', bind };
}

/** 並べ替え基準（先頭が一番強い）を ORDER BY の項目列に */
function sortTerms(sorts, colExpr) {
  return (sorts || []).map((s) => `${colExpr(s.col)} ${s.dir === 'desc' ? 'DESC' : 'ASC'}`);
}

/** グループの比べる順（view.groupOrder）の中で、集計の値を指す名前 */
export const AGG_KEY = 'Σ';

/** 行の集計の列を出すか（グループにしていて、「行の集計を出す」を外していない） */
export const showsAgg = (view) => !!view.groups?.length && !view.aggOff;

/**
 * グループのキーと集計の値の、比べる順（並べ替えの強い順）。列の順（view.groups）とは別に view.groupOrder で持つ。
 * groupOrder を省けば「集計 → キーの列の順」。groupOrder に無いキーは後ろに、無い集計は先頭に足す。
 * 集計はキーの後ろにも置けるが、そこでは並びは変わらない（キーの組み合わせが決まれば集計の値も1つ）
 */
export function keySorts(view) {
  const g = view.groups || [];
  if (!g.length) return [];
  const a = showsAgg(view) && view.aggSort ? { col: AGG_COL, dir: view.aggSort } : null;
  if (!view.groupOrder?.length) return a ? [a, ...g] : [...g];
  const out = [];
  for (const n of view.groupOrder) {
    const x = n === AGG_KEY ? a : g.find((k) => k.col === n);
    if (x && !out.includes(x)) out.push(x);
  }
  for (const x of g) if (!out.includes(x)) out.push(x);
  if (a && !out.includes(a)) out.unshift(a);
  return out;
}

/**
 * 行の集計の列の、SQL での名前（表の列とぶつからないよう長くしてある）。グループにしているときだけ、列の先頭に置く。
 * 並べ替え・絞り込み・幅は、表の列とは別にグループの設定（view.aggSort・aggFilter・aggWidth）で持つ
 */
export const AGG_COL = '__sqlite_sheet_agg';

/** 集計の列の見出し（例「合計（価格）」） */
export function aggLabel(agg) {
  const fn = { sum: tr('合計'), avg: tr('平均'), min: tr('最小'), max: tr('最大'), count: tr('件数') }[agg?.fn];
  return agg?.col && fn ? tr('{0}（{1}）', [fn, agg.col]) : tr('行数');
}

/** 並べ替えの全体：グループのキーと集計（比べる順は keySorts）→ 並べ替えの設定 */
function fullSorts(view) {
  const g = view.groups || [];
  return [...keySorts(view), ...(view.sorts || []).filter((s) => !g.some((x) => x.col === s.col))];
}

/** 集計の列（グリッドの列の情報） */
function aggColumn(view) {
  return {
    name: AGG_COL, agg: true, label: aggLabel(view.agg), type: '', badges: [{ text: 'Σ', cls: 'agg', title: tr('行の集計') }],
    readonly: true, align: 'right', fk: null,
    sort: sortInfo(fullSorts(view), AGG_COL),
    filtered: !!view.aggFilter,
  };
}

/** 集計の列での絞り込み（グループごと残すか消すか）の WHERE。col は集計の列の SQL 式 */
function aggWhere(view, col) {
  return view.aggFilter ? whereClause([filterValue({ col: AGG_COL, ...view.aggFilter }, 'NUMERIC')], () => col) : { sql: '', bind: [] };
}

/** グループのキーの列を、キーの順に先頭へ並べ替えた列の並び（表示でも先頭に来る） */
function groupFirst(cols, view, name = (c) => c.name) {
  const keys = (view.groups || []).map((g) => cols.find((c) => name(c) === g.col)).filter((c) => c !== undefined);
  return keys.length ? [...keys, ...cols.filter((c) => !keys.includes(c))] : cols;
}

/** 行の集計の SQL 式（{ fn, col }。col が無ければ count(*)） */
function aggExpr(agg, colExpr) {
  const fn = ['count', 'sum', 'avg', 'min', 'max'].includes(agg?.fn) ? agg.fn : 'count';
  return agg?.col ? `${fn}(${colExpr(agg.col)})` : 'count(*)';
}

/** 集計行の「値ごとの件数」で出す値の数の上限（多い順） */
const SUMMARY_VALUES_MAX = 20;

/**
 * 集計行の値（絞り込んだ後の全部の行で数える）。specs は [{ col, kind }]（kind は grid.js の SUMMARY_KINDS）。
 * run は SQL を流す関数、f は from() の結果、x(列名) は列の SQL 式、label(列名) は参照先のラベルの SQL 式か null。
 * 返り値 { total: 行数, by: { 列名: 値 } }。count・fill は空でない値の数、values は [{ v, label, n }]（多い順）
 */
async function summarize(run, f, specs, x, label = () => null) {
  const scalar = specs.filter((s) => s.kind !== 'values');
  const exprs = scalar.map((s) => (s.kind === 'count' || s.kind === 'fill'
    ? `, count(CASE WHEN ${x(s.col)} IS NOT NULL AND ${x(s.col)} <> '' THEN 1 END)`
    : `, ${s.kind}(${x(s.col)})`));
  const r = await run(`SELECT count(*)${exprs.join('')}${f.sql}`, f.bind);
  const by = Object.fromEntries(scalar.map((s, i) => [s.col, r.rows[0][i + 1]]));
  for (const s of specs.filter((s) => s.kind === 'values')) {
    const rows = (await run(`SELECT v, max(l), count(*) FROM (SELECT ${x(s.col)} AS v, ${label(s.col) || 'NULL'} AS l${f.sql}) `
      + `WHERE v IS NOT NULL AND v <> '' GROUP BY v ORDER BY 3 DESC, v LIMIT ${SUMMARY_VALUES_MAX}`, f.bind)).rows;
    by[s.col] = rows.map(([v, l, n]) => ({ v, label: l, n: Number(n) }));
  }
  return { total: Number(r.rows[0][0]), by };
}

/** 列の並べ替え状態 { dir, rank, total } か null */
function sortInfo(sorts, name) {
  const i = (sorts || []).findIndex((s) => s.col === name);
  return i < 0 ? null : { dir: sorts[i].dir, rank: i + 1, total: sorts.length };
}

function filterValue(f, type) {
  const op = FILTER_OPS.find((o) => o.id === f.op);
  if (['contains', 'starts'].includes(f.op)) return { ...f };
  if (op?.multi) return { ...f, value: (Array.isArray(f.value) ? f.value : []).map((v) => (v == null ? null : convertInput(v, type))) };
  return op?.noValue ? f : { ...f, value: convertInput(f.value, type) };
}

// ------------------------------------------------------------------------

export class TableSource {
  /**
   * model: schema.readTable の結果、view: {sorts:[{col,dir}]（先頭が一番強い）, filters:[]}。
   * view.via: {table, cols, toCols, refCols, values} があれば、中間テーブル table で列の組 cols = values の行の、
   * 列の組 toCols が指す行（この表の列の組 refCols）だけにする。
   * inputs: 列ごとの入力の補助の設定 { 列名: 種類 | 'none' }。効かない設定の列は badInputs に入れ、自動として扱う
   */
  constructor(dbName, model, view, labelCols, inputs = {}) {
    // グループにしているときは、その列を先頭にした写しで扱う（列の番号はこの並びで数える）
    // グループにしていれば、先頭に行の集計の列を置く（読み取り専用。値は SELECT のウィンドウ関数で出す）
    this.hasAgg = showsAgg(view);
    this.model = { ...model, columns: [...(this.hasAgg ? [{ name: AGG_COL, agg: true, type: '', generated: { expr: '' } }] : []), ...groupFirst(model.columns, view)] };
    model = this.model;
    this.view = view;
    this.editable = true;
    this.widthKey = `${dbName}/${model.name}`;
    this.t = q(model.name);
    this.hasRowid = !model.withoutRowid;
    this.fkByCol = new Map();
    // 複合外部キーでは、各列が自分の参照先の列（refCol）と、組になる列全体（cols・refCols）を持つ
    for (const f of model.fks) {
      f.cols.forEach((col, i) => {
        if (!this.fkByCol.has(col)) this.fkByCol.set(col, { table: f.table, refCol: f.refCols[i], cols: f.cols, refCols: f.refCols });
      });
    }
    this.labelCols = labelCols; // 列名 → 参照先の行のラベルの SQL 式（参照先の別名は __l0）
    const uniq = new Set(model.uniques.filter((u) => u.length === 1).map((u) => u[0]));
    this.badInputs = [];
    this.columns = model.columns.map((c) => {
      if (c.agg) return aggColumn(view);
      const badges = [];
      const t = c.type || 'ANY';
      badges.push({ text: t, cls: 'type', title: tr('型') });
      if (model.pk.includes(c.name)) badges.push({ text: model.pk.length > 1 ? `🔑${model.pk.indexOf(c.name) + 1}` : '🔑', cls: 'pk', title: model.pk.length > 1 ? tr('複合主キー（{0}）', [model.pk.join(', ')]) : (model.rowidAlias === c.name ? tr('主キー（自動採番）') : tr('主キー')) });
      if (uniq.has(c.name)) badges.push({ text: '◇', cls: 'uq', title: tr('一意（UNIQUE）') });
      const fk = model.fks.find((f) => f.cols.includes(c.name));
      if (fk) badges.push({ text: '→', cls: 'fk', title: tr('外部キー → {0}({1})', [fk.table, fk.refCols.join(', ')]) });
      if (c.notnull && !model.pk.includes(c.name)) badges.push({ text: tr('必須'), cls: 'nn', title: 'NOT NULL' });
      if (c.generated) badges.push({ text: 'ƒ', cls: 'gen', title: tr('生成列: {0}', [c.generated.expr]) });
      const a = affinity(c.type);
      const inputDef = { name: c.name, check: c.check, checks: model.checks, type: c.type, strict: !!model.strict };
      let hint = columnHint(inputDef, inputs[c.name]);
      if (hint === undefined) { this.badInputs.push(c.name); hint = columnHint(inputDef); }
      if (c.generated) hint = null;
      return {
        name: c.name,
        type: c.type,
        badges,
        readonly: !!c.generated,
        dflt: c.defaultSql ?? null,
        notnull: !!c.notnull,
        auto: model.rowidAlias === c.name, // 自動採番（rowid の別名）
        // INSERT 時に値が要る列（NOT NULL・既定値なし・自動採番でない）
        required: !!c.notnull && c.defaultSql == null && !c.generated && model.rowidAlias !== c.name,
        align: a === 'INTEGER' || a === 'REAL' || a === 'NUMERIC' ? 'right' : 'left',
        // STRICT の数値の列は空文字列を入れられないので、入力を空で確定したら NULL にする
        strict: !!model.strict,
        emptyIsNull: !!model.strict && (a === 'INTEGER' || a === 'REAL' || a === 'NUMERIC'),
        fk: this.fkByCol.get(c.name) || null,
        sort: sortInfo(fullSorts(view), c.name),
        filtered: view.filters.some((f) => f.col === c.name),
        hint,
        inputDef,
        title: [hintLabel(hint), c.check ? `CHECK (${c.check})` : ''].filter(Boolean).join('\n'),
      };
    });
  }

  keyCols() { return this.hasRowid ? ['_rowid_'] : this.model.pk; }

  /** 絞り込みの候補（candidates）。ほかの絞り込みは当てない */
  filterCandidates(name) {
    const c = this.columns.find((x) => x.name === name);
    return candidates((sql, bind) => db.query(sql, bind), ` FROM ${this.t}`, `${this.t}.${q(name)}`, this.labelSql(c));
  }

  /** 外部キーの列の、参照先の行のラベルを引く SQL 式（ラベルが無ければ null） */
  labelSql(c) {
    const lx = c?.fk && this.labelCols.get(c.name);
    if (!lx) return null;
    const on = c.fk.cols.map((name, j) => `__l0.${q(c.fk.refCols[j])} = ${this.t}.${q(name)}`).join(' AND ');
    return `(SELECT ${lx} FROM ${q(c.fk.table)} AS __l0 WHERE ${on} LIMIT 1)`;
  }

  selectList() {
    const cols = this.model.columns.map((c) => `${this.t}.${q(c.name)}`);
    const labels = this.columns.map((c, i) => { const l = this.labelSql(c); return l && `${l} AS __l${i}`; });
    this.labelIdx = labels.map((l) => !!l);
    const key = this.hasRowid ? [`${this.t}._rowid_`] : [];
    // ラベルの式（titleSql）があれば、その値を最後に足す（row.title）
    return [...key, ...cols, ...labels.filter(Boolean), ...(this.titleSql ? [`(${this.titleSql}) AS __title`] : [])].join(', ');
  }

  where() {
    const filters = this.view.filters.map((f) => filterValue(f, this.model.columns.find((c) => c.name === f.col)?.type));
    const col = (c) => (c === '_rowid_' ? `${this.t}._rowid_` : `${this.t}.${q(c)}`);
    const w = whereClause(filters, col), v = this.view.via;
    if (!v) return w;
    // 中間テーブル越しの絞り込み：中間テーブル v.table で v.cols = v.values の行が指している行だけ（列の組は行の値で比べる）
    const sql = `(${v.refCols.map(col).join(', ')}) IN (SELECT ${v.toCols.map(q).join(', ')} FROM ${q(v.table)} WHERE ${v.cols.map((c) => `${q(c)} = ?`).join(' AND ')})`;
    return { sql: `${w.sql ? `${w.sql} AND` : ' WHERE'} ${sql}`, bind: [...w.bind, ...v.values] };
  }

  /**
   * 行を取り出す FROM（と WHERE）。グループにしていれば、絞り込んだ行に集計の列を足した副問い合わせを表の名前で包み、
   * 集計での絞り込みはその外で効かせる（どの文も「表名.列」で参照できるまま）。filtered=false なら絞り込みを当てない
   */
  from(filtered = true) {
    const w = filtered ? this.where() : { sql: '', bind: [] };
    if (!this.hasAgg) return { sql: ` FROM ${this.t}${w.sql}`, bind: w.bind };
    const c = (x) => `${this.t}.${q(x)}`;
    const part = this.view.groups.map((g) => c(g.col)).join(', ');
    const af = filtered ? aggWhere(this.view, c(AGG_COL)) : { sql: '', bind: [] };
    return {
      sql: ` FROM (SELECT *, ${this.hasRowid ? `${this.t}._rowid_ AS _rowid_, ` : ''}${aggExpr(this.view.agg, c)} OVER (PARTITION BY ${part}) AS ${q(AGG_COL)} FROM ${this.t}${w.sql}) AS ${this.t}${af.sql}`,
      bind: [...w.bind, ...af.bind],
    };
  }

  orderBy() {
    const tie = this.hasRowid ? `${this.t}._rowid_` : this.model.pk.map((c) => `${this.t}.${q(c)}`).join(', ');
    return ' ORDER BY ' + [...sortTerms(fullSorts(this.view), (c) => `${this.t}.${q(c)}`), tie].join(', ');
  }

  /** グリッドに見せている SELECT（表示用） */
  displaySql() {
    const f = this.from();
    const terms = sortTerms(fullSorts(this.view), (c) => `${this.t}.${q(c)}`);
    return inline(`SELECT *${f.sql}${terms.length ? ' ORDER BY ' + terms.join(', ') : ''}`, f.bind);
  }

  async count() {
    const f = this.from();
    const r = await db.query(`SELECT count(*)${f.sql}`, f.bind);
    return Number(r.rows[0][0]);
  }

  /** 集計行の値（summarize） */
  summary(specs) {
    const byName = (n) => this.columns.find((c) => c.name === n);
    return summarize((sql, bind) => db.query(sql, bind), this.from(), specs, (n) => `${this.t}.${q(n)}`, (n) => this.labelSql(byName(n)));
  }

  /** グループ（キーの組み合わせ）ごとの行数（絞り込みのあと）。[[...キーの値, 行数]] */
  async groupStats(cols) {
    const f = this.from();
    return (await db.query(`SELECT ${cols.map((x) => `${this.t}.${q(x)}`).join(', ')}, count(*)${f.sql} GROUP BY ${cols.map((_, i) => i + 1).join(', ')}`, f.bind)).rows;
  }

  toRow(raw) {
    const n = this.model.columns.length;
    let i = 0;
    const key = this.hasRowid ? { _rowid_: raw[i++] } : null;
    const values = raw.slice(i, i + n);
    const labels = {};
    let li = i + n;
    this.labelIdx.forEach((has, c) => { if (has) labels[c] = raw[li++]; });
    const row = { values, labels };
    if (this.titleSql) row.title = raw[li];
    row.key = key || Object.fromEntries(this.model.pk.map((p) => [p, values[this.model.columns.findIndex((c) => c.name === p)]]));
    return row;
  }

  async fetch(offset, limit) {
    const f = this.from();
    const r = await db.query(`SELECT ${this.selectList()}${f.sql}${this.orderBy()} LIMIT ? OFFSET ?`, [...f.bind, limit, offset]);
    return r.rows.map((raw) => this.toRow(raw));
  }

  keyWhere(key) {
    const cols = Object.keys(key);
    return { sql: cols.map((c) => `${c === '_rowid_' ? '_rowid_' : q(c)} IS ?`).join(' AND '), bind: cols.map((c) => key[c]) };
  }

  /** 今の並べ替え・絞り込みで、その行（キーか、identOf の見分け方）が何行目か（0 始まり）。絞り込みで見えなければ null */
  async rowIndexOf(key) {
    const w = this.from(), kw = this.keyWhere(key);
    const keyCols = Object.keys(key).map((c) => (c === '_rowid_' ? '_rowid_' : q(c)));
    const r = await db.query(
      `SELECT rn FROM (SELECT ${keyCols.map((c) => `${this.t}.${c} AS ${c}`).join(', ')}, ROW_NUMBER() OVER (${this.orderBy().trim()}) - 1 AS rn${w.sql}) WHERE ${kw.sql}`,
      [...w.bind, ...kw.bind]);
    return r.rows[0] ? Number(r.rows[0][0]) : null;
  }

  /** rowIndexOf をまとめて（行の高さの復元用）。keys と同じ順に、何行目か（見えなければ null）を返す */
  async rowIndexesOf(keys) {
    if (!keys.length) return [];
    const w = this.from();
    const cols = [...new Set(keys.flatMap((k) => Object.keys(k)))];
    const sqlCols = cols.map((c) => (c === '_rowid_' ? '_rowid_' : q(c)));
    const out = new Array(keys.length).fill(null);
    const index = new Map(keys.map((k, i) => [JSON.stringify(cols.map((c) => k[c] ?? null)), i]));
    // 番号付きの並びから、目的の行だけを取り出す（まとめすぎて SQL が長くならないよう分ける）
    for (let s = 0; s < keys.length; s += 200) {
      const part = keys.slice(s, s + 200);
      const cond = part.map((k) => `(${cols.map((c) => `${c === '_rowid_' ? '_rowid_' : q(c)} IS ?`).join(' AND ')})`).join(' OR ');
      const r = await db.query(
        `SELECT rn, ${sqlCols.join(', ')} FROM (SELECT ${sqlCols.map((c) => `${this.t}.${c} AS ${c}`).join(', ')}, ROW_NUMBER() OVER (${this.orderBy().trim()}) - 1 AS rn${w.sql}) WHERE ${cond}`,
        [...w.bind, ...part.flatMap((k) => cols.map((c) => k[c] ?? null))]);
      for (const [rn, ...vals] of r.rows) {
        const i = index.get(JSON.stringify(vals));
        if (i != null) out[i] = Number(rn);
      }
    }
    return out;
  }

  async fetchByKey(key) {
    // 書き換えた行を読み直す。集計の列があれば、絞り込んだ中での集計を出す（絞り込みから外れた行は、絞り込まずに読む）
    const kw = this.keyWhere(key), one = async (f) => (await db.query(`SELECT ${this.selectList()} FROM (SELECT *${f.sql}) AS ${this.t} WHERE ${kw.sql}`, [...f.bind, ...kw.bind])).rows[0];
    const r = { rows: [this.hasAgg ? (await one(this.from())) ?? (await one(this.from(false))) : (await db.query(`SELECT ${this.selectList()} FROM ${this.t} WHERE ${kw.sql}`, kw.bind)).rows[0]].filter(Boolean) };
    return r.rows[0] ? this.toRow(r.rows[0]) : null;
  }

  insertableCols() { return this.model.columns.filter((c) => !c.generated); }

  deleteStmt(key) {
    const kw = this.keyWhere(key);
    return { sql: `DELETE FROM ${this.t} WHERE ${kw.sql}`, bind: kw.bind };
  }

  /**
   * 書き込む値を SQL の部品に。フォームの =式 は文にそのまま埋め込み、DB が UPDATE / INSERT の中で計算する。
   * それ以外の値は ? で渡す。newRow なら式から列は参照できない
   */
  toSqlPart(v, col, newRow) {
    if (isForm(v)) {
      const p = parseInput(v.form, col.type);
      // 末尾の -- コメントで閉じ括弧が消えないように、改行してから閉じる
      if ('expr' in p) return { sql: `(${p.expr}\n)`, check: `SELECT (${p.expr}\n)${newRow ? '' : ` FROM ${this.t}`}`, col };
      return { sql: '?', bind: [p.value] };
    }
    return { sql: '?', bind: [convertInput(v, col.type)] };
  }

  /** 式を含む文が失敗したとき、式の誤りならユーザーが書いた式の言葉で、列を添えて伝える */
  exprFailure(e, parts, newRow) {
    const exprs = parts.filter((p) => p.check);
    if (!exprs.length || !/incomplete input|syntax error|no such column|no such function|unrecognized token|wrong number of arguments|式は1つだけ|式で DB/.test(e.message)) return e;
    const one = exprs.length === 1 ? exprs[0].col : null;
    const err = new Error(tr('{0}式を計算できません：{1}', [one ? tr('「{0}」の', [one.name]) : '', exprError(e.message, newRow)]));
    err.col = one ? this.model.columns.indexOf(one) : -1;
    return err;
  }

  /** RETURNING で返すキーの列 */
  returningKey() { return this.keyCols().map((k) => (k === '_rowid_' ? '_rowid_' : q(k))); }

  /** トランザクション中に変えたセル・足した行か（未確定の印のため） */
  isPendingCell(rowObj, c) { return !!rowObj && txMarks.has(this.model.name, this.identOf(rowObj), this.model.columns[c]?.name); }
  isPendingRow(rowObj) { return !!rowObj && txMarks.has(this.model.name, this.identOf(rowObj), null); }

  /**
   * 行の「見分け方」。変更の記録（セッション）と同じく主キーの値で、主キーのない表は rowid。
   * rowid は元に戻すと変わることがあるので、未確定の印や戻した場所はこれで覚える
   */
  identOf(rowObj) {
    if (!this.model.pk.length) return { _rowid_: rowObj.key._rowid_ };
    return Object.fromEntries(this.model.pk.map((p) => [p, rowObj.values[this.model.columns.findIndex((c) => c.name === p)]]));
  }

  /**
   * セルの変更と行の追加を、1つのトランザクション（SAVEPOINT）・1つの元に戻す操作として書く。
   * changes: [{row, col, value, rowObj}]、rows: 追加する行の値の配列。
   * 更新した行の新しい姿（updated: [{row, rowObj}]）と、追加した行のキー（inserted: rows と同じ順、分からなければ null）を返す
   */
  async apply(changes, rows) {
    const u = this.updatePlan(changes), i = this.insertPlan(rows);
    const stmts = [...u.stmts, ...i.stmts];
    if (!stmts.length) return { updated: [], inserted: [] };
    let r;
    try { r = await db.batchTracked(stmts); } catch (e) { throw this.exprFailure(e, [...u.parts, ...i.parts], !changes.length); }
    const out = [];
    if (u.uniform) {
      for (const p of u.plans) {
        const fresh = await this.fetchByKey(p.rowObj.key);
        if (fresh) out.push({ row: p.row, rowObj: fresh });
      }
    } else {
      for (const [k, p] of u.plans.entries()) {
        const ret = r.results[k].rows[0];
        const fresh = ret && await this.fetchByKey(Object.fromEntries(this.keyCols().map((c, j) => [c, ret[j]])));
        if (fresh) out.push({ row: p.row, rowObj: fresh });
      }
    }
    // 追加した行のキー（RETURNING）
    const inserted = r.results.slice(u.stmts.length).map((x) => (x.rows[0] ? Object.fromEntries(this.keyCols().map((c, j) => [c, x.rows[0][j]])) : null));
    const n = inserted.filter(Boolean).length;
    const what = [
      changes.length && (changes.length > 1 ? tr('{0} セルの変更', [changes.length]) : tr('セルの変更')),
      n && (n > 1 ? tr('{0} 行の追加', [n]) : tr('行の追加')),
    ].filter(Boolean).join(tr('・'));
    pushChanges(tr('「{0}」の{1}', [this.model.name, what]), 't:' + this.model.name, r);
    return { updated: out, inserted };
  }

  /** apply と同じ。更新した行の新しい姿を返す */
  async write(changes, rows) { return (await this.apply(changes, rows)).updated; }
  update(changes) { return this.write(changes, []); }
  /** 行を追加し、追加した行のキーを返す */
  async insert(rows) { return (await this.apply([], rows)).inserted; }

  /**
   * グループのキーの値をまとめて書き換える。キーの組み合わせが keys（[[列名, 値]]）で、絞り込みにも合う（見えている）行の
   * 列を sets（[[列名, 値]]）のとおりに、1つの元に戻す操作で。
   * { n: 変わった行の数, keys: 書き換えた後のキーの値の並び（keys の列の順。行が無ければ null） } を返す
   * （元に戻すは変わった行だけを主キーで戻すので、もとからその値だった行は巻き込まない）
   */
  async renameGroup(sets, keys) {
    const parts = sets.map(([col, value]) => this.toSqlPart(value, this.model.columns.find((x) => x.name === col), false));
    // 変えるのは見えている行だけ：キーの組み合わせが同じで、絞り込みの条件にも合う行（集計の値での絞り込みはグループごと残すか消すかなので、見えているグループの行はすべて見えている）
    const f = this.where(), where = [...keys.map(([k]) => `${this.t}.${q(k)} IS ?`), ...(f.sql ? [`(${f.sql.replace(/^ WHERE /, '')})`] : [])].join(' AND ');
    const stmt = {
      sql: `UPDATE ${this.t} SET ${sets.map(([col], i) => `${q(col)} = ${parts[i].sql}`).join(', ')} WHERE ${where} RETURNING ${keys.map(([k]) => q(k)).join(', ')}`,
      bind: [...parts.flatMap((p) => p.bind ?? []), ...keys.map(([, v]) => v), ...f.bind],
      checks: parts.filter((p) => p.check).map((p) => p.check),
    };
    let r;
    try { r = await db.batchTracked([stmt]); } catch (e) { throw this.exprFailure(e, parts, false); }
    const entry = pushChanges(tr('「{0}」の{1}', [this.model.name, tr('グループの書き換え')]), 't:' + this.model.name, r);
    return { n: entry?.tables[this.model.name]?.update ?? 0, keys: r.results[0].rows[0] ?? null };
  }

  /** セルの変更の文。plans は行ごとの変更、uniform は同じ値を複数行にまとめた UPDATE のとき真 */
  updatePlan(changes) {
    const byRow = new Map();
    for (const ch of changes) {
      if (!byRow.has(ch.row)) byRow.set(ch.row, { rowObj: ch.rowObj, cols: [], parts: [] });
      const col = this.model.columns[ch.col];
      const r = byRow.get(ch.row);
      r.cols.push(col); r.parts.push(this.toSqlPart(ch.value, col, false));
    }
    const plans = [...byRow.entries()].map(([row, r]) => ({ row, ...r }));
    const parts = plans.flatMap((p) => p.parts);
    const uniform = this.uniformUpdate(plans);
    if (uniform) return { plans, parts, stmts: uniform.stmts, uniform: true };
    // 式はこの UPDATE の中で計算され、RETURNING で計算結果と新しいキーを受け取る
    const stmts = plans.map(({ rowObj, cols, parts }) => {
      const kw = this.keyWhere(rowObj.key);
      return {
        sql: `UPDATE ${this.t} SET ${cols.map((c, i) => `${q(c.name)} = ${parts[i].sql}`).join(', ')} WHERE ${kw.sql} RETURNING ${[...this.returningKey(), ...cols.map((c) => q(c.name))].join(', ')}`,
        bind: [...parts.flatMap((p) => p.bind ?? []), ...kw.bind],
        checks: parts.filter((p) => p.check).map((p) => p.check),
      };
    });
    return { plans, parts, stmts, uniform: false };
  }

  /**
   * 複数行に、列ごとに同じ値を入れる変更なら、WHERE キー IN (…) の UPDATE にまとめた文を返す（行数が多ければ分ける）。
   * キー列を変える・行ごとに値や列が違うときは null（行ごとの文にする）
   */
  uniformUpdate(plans) {
    if (plans.length < 2) return null;
    const [first] = plans;
    const keyCols = this.keyCols();
    if (first.cols.some((c) => this.model.pk.includes(c.name))) return null;
    const samePart = (a, b) => a.sql === b.sql && (a.bind ?? []).length === (b.bind ?? []).length
      && (a.bind ?? []).every((v, i) => sameValue(v, b.bind[i]));
    for (const p of plans.slice(1)) {
      if (p.cols.length !== first.cols.length || p.cols.some((c, i) => c !== first.cols[i])) return null;
      if (p.parts.some((part, i) => !samePart(part, first.parts[i]))) return null;
    }
    const set = first.cols.map((c, i) => `${q(c.name)} = ${first.parts[i].sql}`).join(', ');
    const setBind = first.parts.flatMap((p) => p.bind ?? []);
    const checks = first.parts.filter((p) => p.check).map((p) => p.check);
    const keySql = keyCols.map((k) => (k === '_rowid_' ? '_rowid_' : q(k)));
    const CHUNK = 500;
    const stmts = [];
    for (let s = 0; s < plans.length; s += CHUNK) {
      const part = plans.slice(s, s + CHUNK);
      const keyBind = part.flatMap((p) => keyCols.map((k) => p.rowObj.key[k]));
      const where = keyCols.length === 1
        ? `${keySql[0]} IN (${part.map(() => '?').join(', ')})`
        : `(${keySql.join(', ')}) IN (VALUES ${part.map(() => `(${keyCols.map(() => '?').join(', ')})`).join(', ')})`;
      stmts.push({ sql: `UPDATE ${this.t} SET ${set} WHERE ${where}`, bind: [...setBind, ...keyBind], checks: s === 0 ? checks : [] });
    }
    return { stmts };
  }

  /** 行の追加の文 */
  insertPlan(rows) {
    const parts = [];
    const stmts = rows.map((vals) => {
      const cols = [], ps = [];
      vals.forEach((v, c) => {
        if (v === undefined) return;
        const col = this.model.columns[c];
        cols.push(col); ps.push(this.toSqlPart(v, col, true));
      });
      parts.push(...ps);
      const ret = ` RETURNING ${this.returningKey().join(', ')}`;
      return {
        sql: cols.length
          ? `INSERT INTO ${this.t} (${cols.map((c) => q(c.name)).join(', ')}) VALUES (${ps.map((p) => p.sql).join(', ')})${ret}`
          : `INSERT INTO ${this.t} DEFAULT VALUES${ret}`,
        bind: ps.flatMap((p) => p.bind ?? []),
        checks: ps.filter((p) => p.check).map((p) => p.check),
      };
    });
    return { parts, stmts };
  }

  async deleteRows(rowObjs) {
    const r = await db.batchTracked(rowObjs.map((x) => this.deleteStmt(x.key)));
    pushChanges(tr('「{0}」の{1}', [this.model.name, rowObjs.length > 1 ? tr('{0} 行の削除', [rowObjs.length]) : tr('行の削除')]), 't:' + this.model.name, r);
  }

  async duplicateRows(rowObjs) {
    const cols = this.insertableCols().filter((c) => c.name !== this.model.rowidAlias);
    const rows = rowObjs.map((r) => this.model.columns.map((c, i) => (cols.includes(c) ? r.values[i] : undefined)));
    await this.insert(rows);
  }

  async setBlob(rowObj, colIdx, bytes) {
    const col = this.model.columns[colIdx];
    await this.update([{ row: -1, col: colIdx, value: bytes, rowObj }]);
    void col;
  }
}

// ------------------------------------------------------------------------

/** 元の表の列 { model, col } を、入力の補助を決める関数（inputhint.js）に渡す形にする */
function sourceDef({ model, col }) {
  return { name: col.name, check: col.check, checks: model.checks, type: col.type, strict: !!model.strict };
}

/** 入力の補助：settings のうち先に効くもの、なければ CHECK からの推測。{ hint, bad: 効かなかった設定の番号 } */
function resolveHint(def, settings) {
  const bad = [];
  for (const [i, setting] of settings.entries()) {
    if (!setting) continue;
    const hint = columnHint(def, setting);
    if (hint !== undefined) return { hint, bad };
    bad.push(i);
  }
  return { hint: columnHint(def), bad };
}

export class QuerySource {
  /** sql: ユーザーの SELECT（末尾の ; は除去）。view: {sorts, filters}。tableInputs(表の名前): 元の表の列ごとの入力の補助の設定 */
  constructor(widthKey, sql, view, tableInputs = () => ({})) {
    this.sql = sql.trim().replace(/;+\s*$/, '');
    this.view = view;
    this.editable = false;
    this.widthKey = widthKey;
    this.tableInputs = tableInputs;
    this.columns = [];
    this.labelCols = new Map(); // 列名 → 参照先の行のラベルの SQL 式（TableSource と同じ。開く側が init の後に入れる）
  }

  async init() {
    await this.load();
    await this.followOrigins();
    return this;
  }

  /** 列・並べ替え・絞り込みをそろえ、列の元（traceSources）を調べる */
  async load() {
    // 包む前に、ユーザーの SQL そのものが読み取りの1文か確かめる（UPDATE などに分かりやすいエラーを出す）
    await db.checkQuery(this.sql);
    const r = await db.readQuery(`SELECT * FROM (${this.sql}\n) LIMIT 0`);
    // 無い列のグループのキー・集計は外す（SQL を書き換えると列が変わるため）
    const has = (c) => r.columns.includes(c);
    if (this.view.groups) this.view.groups = this.view.groups.filter((g) => has(g.col));
    if (this.view.agg?.col && !has(this.view.agg.col)) this.view.agg = { fn: 'count', col: null };
    // 保存してある並べ替え・絞り込みも、無い列のものは外す
    this.view.sorts = (this.view.sorts || []).filter((x) => has(x.col));
    this.view.filters = (this.view.filters || []).filter((f) => has(f.col));
    this.columns = r.columns.map((name) => ({
      name, badges: [],
      sort: sortInfo(fullSorts(this.view), name),
      filtered: this.view.filters.some((f) => f.col === name),
    }));
    // 先頭行から数値列を推定して右寄せ
    const s = await db.readQuery(`SELECT * FROM (${this.sql}\n) LIMIT 50`);
    this.columns.forEach((c, i) => {
      const vals = s.rows.map((row) => row[i]).filter((v) => v != null);
      if (vals.length && vals.every((v) => typeof v === 'number' || typeof v === 'bigint')) c.align = 'right';
    });
    // グループにしている列を先頭に（行の値も fetch で同じ順に並べ替える）
    this.order = groupFirst([...this.columns.keys()], this.view, (i) => this.columns[i].name);
    // グループにしていれば、先頭に行の集計の列（SELECT の最後に足す列）を置く
    this.hasAgg = showsAgg(this.view);
    const n = this.columns.length;
    this.columns = [...(this.hasAgg ? [aggColumn(this.view)] : []), ...this.order.map((i) => this.columns[i])];
    if (this.hasAgg) this.order = [n, ...this.order];
    await this.traceSources();
  }

  /**
   * 値がそのまま元の表（main の DB）から来ている列に、元の列 source: { model, col } を持たせる。どれが元かは SQLite が教える。
   * 絞り込みの候補を出すための filterHint（元の列の入力の補助）と filterFk（元の列が1列の外部キーなら、その参照先）も付ける。
   * 読むだけなので、GROUP BY・副問い合わせ・WITH などの SQL でも、書き込めないビューでも使う
   */
  async traceSources() {
    const origins = await db.columnOrigins(`SELECT * FROM (${this.sql}\n)`).catch(() => null);
    if (!origins) return;
    const models = new Map();
    for (const c of this.columns) {
      if (c.agg) continue;
      const o = origins.find((x) => x.name === c.name);
      if (!o?.table || !o.column || o.database !== 'main') continue;
      if (!models.has(o.table)) models.set(o.table, await readTable(o.table).catch(() => null));
      const model = models.get(o.table), col = model?.columns.find((x) => sameName(x.name, o.column));
      if (!col || col.generated) continue;
      c.source = { model, col };
      c.filterHint = this.sourceHint(c).hint;
      const f = model.fks.find((x) => x.cols.length === 1 && sameName(x.cols[0], col.name));
      if (f) c.filterFk = { table: f.table, refCol: f.refCols[0], cols: [c.name], refCols: f.refCols };
    }
  }

  /**
   * 元の列（c.source）を col.origin { table, column } に持たせ、参照先（linkRef）も付ける。カードの関連と参照先に使う。
   * GROUP BY などがあっても、値は元の列のままなのでたどる。UNION などは1つの列にいくつもの表の値が混ざるので、たどらない
   */
  async followOrigins() {
    if (!this.columns.some((c) => c.source) || await this.isCompound()) return;
    for (const c of this.columns) {
      if (!c.source) continue;
      c.origin = { table: c.source.model.name, column: c.source.col.name };
      this.linkRef(c);
    }
  }

  /**
   * UNION・INTERSECT・EXCEPT・再帰の WITH を使っているか（中で読むビューの分も）。SQL の文字では見分けにくいので、
   * SQLite の実行計画で見る。条件の副問い合わせだけで使っていても true になる。調べられなければ true
   */
  async isCompound() {
    try {
      const plan = await db.readQuery(`EXPLAIN QUERY PLAN SELECT * FROM (${this.sql}\n)`);
      return plan.rows.some((r) => /^(COMPOUND QUERY$|MERGE \(|RECURSIVE STEP$)/.test(r[3]));
    } catch { return true; }
  }

  /** 単純な SELECT の FROM 以降の SQL（simpleFrom）。そうでなければ null */
  async fromSql() { return simpleFrom(this.sql); }

  /** FROM・JOIN に出てくる表の名前。読めなければ [] */
  async fromTables() {
    try {
      const rest = await this.fromSql();
      return ((rest != null && await joinedTables(rest)) || []).map((t) => t.name);
    } catch { return []; }
  }

  /** 元が1列の外部キーの列に、表の列と同じく参照先を持たせる（ラベル・参照先を開く・参照先から選ぶ） */
  linkRef(c) {
    if (!c.filterFk) return;
    c.fk = c.filterFk;
    c.badges = [...(c.badges || []), { text: '→', cls: 'fk', title: tr('外部キー → {0}({1})', [c.fk.table, c.fk.refCols.join(', ')]) }];
  }

  /** 元の列（c.source）から決める入力の補助（resolveHint）。own（この列だけの設定）→ 元の表の列の設定 → CHECK の順 */
  sourceHint({ source }, own) {
    return resolveHint(sourceDef(source), [own, this.tableInputs(source.model.name)[source.col.name]]);
  }

  where() { return whereClause(this.view.filters.map((f) => filterValue(f, 'ANY')), (c) => q(c)); }

  /** 絞り込みの候補（candidates）。ほかの絞り込みは当てない。元の表の外部キーから来た列は参照先のラベルも */
  filterCandidates(name) {
    const c = this.columns.find((x) => x.name === name), fk = c?.filterFk, lx = fk && this.labelCols.get(name);
    const label = lx && `(SELECT ${lx} FROM ${q(fk.table)} AS __l0 WHERE __l0.${q(fk.refCol)} = __c.${q(name)} LIMIT 1)`;
    return candidates((sql, bind) => db.readQuery(sql, bind), ` FROM (${this.sql}\n) AS __c`, `__c.${q(name)}`, label);
  }
  orderBy() { const t = sortTerms(fullSorts(this.view), q); return t.length ? ' ORDER BY ' + t.join(', ') : ''; }

  /** 行を取り出す FROM（と WHERE）。グループにしていれば集計の列を最後に足し、集計での絞り込みはその外で効かせる */
  from() {
    const w = this.where(), base = ` FROM (${this.sql}\n)${w.sql}`;
    if (!this.hasAgg) return { sql: base, bind: w.bind };
    const af = aggWhere(this.view, q(AGG_COL));
    return { sql: ` FROM (SELECT *, ${aggExpr(this.view.agg, q)} OVER (PARTITION BY ${this.view.groups.map((g) => q(g.col)).join(', ')}) AS ${q(AGG_COL)}${base})${af.sql}`, bind: [...w.bind, ...af.bind] };
  }

  async count() {
    const f = this.from();
    const r = await db.readQuery(`SELECT count(*)${f.sql}`, f.bind);
    return Number(r.rows[0][0]);
  }

  /** 集計行の値（summarize） */
  summary(specs) { return summarize((sql, bind) => db.readQuery(sql, bind), this.from(), specs, q); }

  async groupStats(cols) {
    const f = this.from();
    return (await db.readQuery(`SELECT ${cols.map(q).join(', ')}, count(*)${f.sql} GROUP BY ${cols.map((_, i) => i + 1).join(', ')}`, f.bind)).rows;
  }

  async fetch(offset, limit) {
    const f = this.from();
    const r = await db.readQuery(`SELECT *${this.titleCol()}${f.sql}${this.orderBy()} LIMIT ? OFFSET ?`, [...f.bind, limit, offset]);
    return this.withLabels(r.rows.map((raw) => this.toRow(raw)));
  }

  /** 外部キーの列の、参照先の行のラベルを rows の labels に入れる（列ごとに、出てくる値をまとめて引く） */
  async withLabels(rows) {
    for (const r of rows) r.labels = {};
    for (const [c, col] of this.columns.entries()) {
      const lx = col.fk && this.labelCols.get(col.name);
      if (!lx) continue;
      const vals = [...new Set(rows.map((r) => r.values[c]).filter((v) => v != null && !(v instanceof Uint8Array)))];
      if (!vals.length) continue;
      // TableSource.labelSql と同じ比べ方（参照先の列の型・照合順序で比べる）で、渡した値ごとに引く
      const res = await db.readQuery(`SELECT __v.column1, (SELECT ${lx} FROM ${q(col.fk.table)} AS __l0 WHERE __l0.${q(col.fk.refCol)} = __v.column1 LIMIT 1) FROM (VALUES ${vals.map(() => '(?)').join(', ')}) AS __v`, vals);
      const byVal = new Map(res.rows);
      for (const r of rows) if (r.values[c] != null) r.labels[c] = byVal.get(r.values[c]) ?? null;
    }
    return rows;
  }

  /** ラベルの式（titleSql）の値を足す SELECT の列（無ければ空）。値は行の最後に来る */
  titleCol() { return this.titleSql ? `, (${this.titleSql}) AS __title` : ''; }

  /** SELECT * に titleCol を足した1行 → { values, title? } */
  toRow(raw) {
    const row = { values: this.order.map((i) => (i < raw.length - (this.titleSql ? 1 : 0) ? raw[i] : null)) };
    if (this.titleSql) row.title = raw[raw.length - 1];
    return row;
  }
}

// ------------------------------------------------------------------------

/**
 * グループのカード：グループにしているシートの Source（base）を、キーの組み合わせごとの1行にした Source。
 * 列はキーの列と、何かの列を集計していればその値。行は { values, labels, key: キーの値 { 列名: 値 }, title: キーの値をつないだ名前,
 * n: 行数, start: グループの先頭が base の何行目か }。並びと絞り込みは base の表のグループのとおり。
 * 書き換えはキーの値のまとめての書き換え（base.renameGroup がある表だけ）。行の追加・削除はしない
 */
export class GroupSource {
  constructor(base) {
    this.base = base;
    const view = base.view;
    const copy = (c) => ({ ...c, agg: false, auto: false, sort: null, filtered: false });
    this.keyNames = view.groups.map((g) => g.col);
    const agg = base.hasAgg && view.agg?.col ? base.columns.find((c) => c.agg) : null;
    this.hasAgg = !!agg;
    this.columns = [...this.keyNames.map((n) => copy(base.columns.find((c) => !c.agg && c.name === n))), ...(agg ? [copy(agg)] : [])];
    this.view = { hidden: view.hidden, sorts: [], filters: [] };
    this.editable = !!base.renameGroup && !!base.editable;
    this.ops = { update: true, insert: false, delete: false };
    this.widthKey = `${base.widthKey}#groups`;
    this.labelCols = base.labelCols ?? new Map();
    // キーの列の保護（シート全体と列の保護。行の保護は、書き込むときに DB のトリガーが止める）。Grid は this を付けずに呼ぶので関数で持つ
    this.protect = (values, c) => {
      const i = base.columns.findIndex((col) => !col.agg && col.name === this.columns[c]?.name);
      return i < 0 ? [] : base.protect?.(null, i) ?? [];
    };
  }

  /** グループごとの1行の SELECT（列は __k0…（キー）・__a（集計）・__n（行数）・__rn（何番目か）・__start（先頭の行）） */
  select() {
    const f = this.base.from(), x = (n) => `__g.${q(n)}`;
    const keys = this.keyNames.map(x);
    // 並びは表の行と同じグループの順（キーと集計はグループの中でそろっているので、集計は MIN で取る）
    const order = `ORDER BY ${sortTerms(keySorts(this.base.view), (c) => (c === AGG_COL ? `MIN(${x(c)})` : x(c))).join(', ')}`;
    const agg = this.hasAgg ? `, MIN(${x(AGG_COL)}) AS __a` : '';
    return {
      sql: `SELECT ${keys.map((k, i) => `${k} AS __k${i}`).join(', ')}${agg}, count(*) AS __n, ROW_NUMBER() OVER (${order}) - 1 AS __rn, `
        + `SUM(count(*)) OVER (${order}) - count(*) AS __start FROM (SELECT *${f.sql}) AS __g GROUP BY ${keys.join(', ')}`,
      bind: f.bind,
    };
  }

  /** キーの組み合わせ key に合う行だけにする WHERE */
  keyWhere(key) {
    return { sql: this.keyNames.map((_, i) => `__k${i} IS ?`).join(' AND '), bind: this.keyNames.map((n) => key[n]) };
  }

  async count() {
    const f = this.base.from(), keys = this.keyNames.map((n) => `__g.${q(n)}`).join(', ');
    return Number((await db.readQuery(`SELECT count(*) FROM (SELECT 1 FROM (SELECT *${f.sql}) AS __g GROUP BY ${keys})`, f.bind)).rows[0][0]);
  }

  async fetch(offset, limit) {
    const s = this.select();
    const r = await db.readQuery(`SELECT * FROM (${s.sql}) ORDER BY __rn LIMIT ? OFFSET ?`, [...s.bind, limit, offset]);
    return this.withLabels(r.rows.map((raw) => this.toRow(raw)));
  }

  async fetchByKey(key) {
    const s = this.select(), w = this.keyWhere(key);
    const raw = (await db.readQuery(`SELECT * FROM (${s.sql}) WHERE ${w.sql}`, [...s.bind, ...w.bind])).rows[0];
    return raw ? (await this.withLabels([this.toRow(raw)]))[0] : null;
  }

  async rowIndexOf(key) {
    const s = this.select(), w = this.keyWhere(key);
    const raw = (await db.readQuery(`SELECT __rn FROM (${s.sql}) WHERE ${w.sql}`, [...s.bind, ...w.bind])).rows[0];
    return raw ? Number(raw[0]) : null;
  }

  identOf(row) { return row.key; }

  /** select() の1行 → 行（labels・title は withLabels で入れる） */
  toRow(raw) {
    const n = this.columns.length;
    return {
      values: raw.slice(0, n), labels: {},
      key: Object.fromEntries(this.keyNames.map((name, i) => [name, raw[i]])),
      n: Number(raw[n]), start: Number(raw[n + 2]),
    };
  }

  /**
   * 外部キーの列に参照先の行のラベルを入れ、キーの値（外部キーならラベル）を「 / 」でつないだ title を付ける。
   * 複合外部キーは、組の列がすべてキーにあるときだけ（グループの中で参照先が1つに決まるとき）
   */
  async withLabels(rows) {
    for (const [c, col] of this.columns.entries()) {
      const lx = col.fk && this.labelCols.get(col.name);
      if (!lx) continue;
      const { cols = [col.name], refCols = [col.fk.refCol] } = col.fk;
      const idx = cols.map((n) => this.keyNames.indexOf(n));
      if (idx.includes(-1)) continue;
      const tuples = rows.map((r) => idx.map((i) => r.values[i])).filter((t) => !t.includes(null));
      if (!tuples.length) continue;
      const on = refCols.map((rc, j) => `__l0.${q(rc)} = __v.column${j + 1}`).join(' AND ');
      const res = await db.readQuery(`SELECT __v.*, (SELECT ${lx} FROM ${q(col.fk.table)} AS __l0 WHERE ${on} LIMIT 1) FROM (VALUES ${tuples.map((t) => `(${t.map(() => '?').join(', ')})`).join(', ')}) AS __v`, tuples.flat());
      // 値の組の見分け（大きな整数は BigInt で来るので、JSON にせず文字にする）
      const id = (t) => t.map((v) => `${typeof v}:${v}`).join('\u0000');
      const byKey = new Map(res.rows.map((r) => [id(r.slice(0, -1)), r.at(-1)]));
      for (const r of rows) {
        const t = id(idx.map((i) => r.values[i]));
        if (byKey.has(t)) r.labels[c] = byKey.get(t);
      }
    }
    for (const r of rows) {
      r.title = this.keyNames.map((_, i) => {
        const v = r.labels[i] ?? r.values[i];
        return v == null ? 'NULL' : v instanceof Uint8Array ? 'BLOB' : String(v);
      }).join(' / ');
    }
    return rows;
  }

  /** グループのキーの値を書き換える（changes はどれも同じグループの行）。書いた後のグループの行を返す */
  async write(changes) {
    const row = changes[0]?.rowObj;
    if (!row) return [];
    const keys = this.keyNames.map((n) => [n, row.key[n]]);
    const res = await this.base.renameGroup(changes.map((ch) => [this.columns[ch.col].name, ch.value]), keys);
    const fresh = res.keys && await this.fetchByKey(Object.fromEntries(this.keyNames.map((n, i) => [n, res.keys[i]])));
    return fresh ? [{ row: changes[0].row, rowObj: fresh }] : [];
  }
}

// ------------------------------------------------------------------------

/** ビューの INSTEAD OF トリガーの種類。{update, insert, delete, triggers:[{name, op}]} */
export async function viewWriteOps(name) {
  const r = await db.query(`SELECT name, sql FROM sqlite_schema WHERE type = 'trigger' AND tbl_name = ?`, [name]);
  const ops = { update: false, insert: false, delete: false, triggers: [] };
  for (const [tname, sql] of r.rows) {
    const m = /\bINSTEAD\s+OF\s+(UPDATE|INSERT|DELETE)\b/i.exec(sql || '');
    if (!m) continue;
    const op = m[1].toLowerCase();
    ops[op] = true;
    ops.triggers.push({ name: tname, op });
  }
  return ops;
}

// ---------- ビューのキーの自動判定 ----------
// 見つけるのはよくある形だけ。迷ったら null（間違ったキーを選ばない）

/** 識別子の引用符を外す（"a"・`a`・[a]）。識別子でなければ null */
function ident(s) {
  const t = s.trim();
  let m = /^"((?:[^"]|"")+)"$/.exec(t); if (m) return m[1].replace(/""/g, '"');
  m = /^`((?:[^`]|``)+)`$/.exec(t); if (m) return m[1].replace(/``/g, '`');
  m = /^\[([^\]]+)\]$/.exec(t); if (m) return m[1];
  return /^[A-Za-z_\u0080-￿][\w\u0080-￿$]*$/.test(t) ? t : null;
}
const IDENT = String.raw`(?:"(?:[^"]|"")+"|\x60(?:[^\x60]|\x60\x60)+\x60|\[[^\]]+\]|[A-Za-z_\u0080-￿][\w\u0080-￿$]*)`;

/** 括弧の外のカンマで分ける */
function splitTop(s) {
  const out = []; let depth = 0, cur = '', quote = null;
  for (const ch of s) {
    if (quote) { cur += ch; if (ch === quote) quote = null; continue; }
    if (ch === "'" || ch === '"' || ch === '`') { quote = ch; cur += ch; continue; }
    if (ch === '[') { quote = ']'; cur += ch; continue; }
    if (ch === '(') depth++;
    else if (ch === ')') depth--;
    if (ch === ',' && depth === 0) { out.push(cur); cur = ''; continue; }
    cur += ch;
  }
  out.push(cur);
  return out.map((x) => x.trim());
}

/** SQLite の名前は大文字・小文字を区別しない */
const sameName = (a, b) => a != null && b != null && a.toLowerCase() === b.toLowerCase();

/**
 * 単純な SELECT（1つの SELECT で、UNION・副問い合わせ・WITH・DISTINCT などがない）なら、FROM 以降の SQL を返す。
 * そうでなければ null。head は SELECT の前に付くもの（ビューの定義なら CREATE VIEW … AS）の正規表現
 */
function simpleFrom(sql, head = '') {
  sql = sql.replace(/--[^\n]*/g, ' ').replace(/\/\*[\s\S]*?\*\//g, ' ').replace(/\s+/g, ' ').trim().replace(/;$/, '');
  const m = new RegExp(String.raw`^${head}SELECT\s+([\s\S]*?)\s+FROM\s+([\s\S]*)$`, 'i').exec(sql);
  if (!m) return null;
  if (/\(\s*SELECT\b|\bOVER\b|\bUNION\b|\bINTERSECT\b|\bEXCEPT\b|\bVALUES\b|\bWITH\b/i.test(sql)) return null;
  const [, list, rest] = m;
  if (/^(DISTINCT|ALL)\b/i.test(list)) return null;
  return rest;
}

/** ビューの定義の FROM 以降（simpleFrom）。キーを探すときと、行の追加で元の表の列をたどるときに使う */
async function simpleViewFrom(name) {
  const r = await db.query(`SELECT sql FROM sqlite_schema WHERE type = 'view' AND name = ?`, [name]);
  const sql = r.rows[0]?.[0];
  return sql ? simpleFrom(sql, String.raw`CREATE\s+(?:TEMP\s+|TEMPORARY\s+)?VIEW\s+[\s\S]*?\bAS\s+`) : null;
}

/** simpleFrom の結果から、WHERE などより前の FROM・JOIN の表を読む（parseFrom） */
function joinedTables(rest) {
  const tail = /\s+(WHERE|GROUP\s+BY|HAVING|ORDER\s+BY|LIMIT|WINDOW)\b/i.exec(rest);
  return parseFrom(tail ? rest.slice(0, tail.index) : rest);
}

/**
 * ビューの行を1つに決められる列（出力の列名の配列）を、ビューの SQL から探す。見つからなければ null。
 * どの列が要るかは FROM・JOIN・GROUP BY を読んで決め、それがビューのどの列で出ているかは
 * SQLite が教える出どころ（sqlite3_column_table_name / origin_name）で探す。式の列は使わない。
 * 1) GROUP BY の列が全部そのまま出ている → その列
 * 2) 表1つ、または「JOIN … ON 列 = 列」の連なりで、行が重ならない表（key-preserved）の主キー（複合なら全部）が出ている → その列
 * 3) 重ならない表がなければ、すべての表の主キーが出ている → その組。主キーのない表があればキーなし
 * 同じ表を2回使うもの・FROM にビューがあるものは、出どころで見分けられないのでキーなし
 */
export async function detectViewKey(name) {
  const rest = await simpleViewFrom(name);
  if (rest == null) return null;
  const tables = await joinedTables(rest);
  if (!tables) return null;
  // 同じ表を2回使っていると、その表の列は出どころ（表の名前だけ）でどちらの別名か見分けられない。
  // その表の列は手がかりにしない（ほかの表の主キーでキーが決まるなら、それでよい）
  const twice = (t) => tables.filter((x) => sameName(x.name, t.name)).length > 1;

  // ビューの列ごとの出どころ（開けないビューならキーなし）
  const origins = await db.columnOrigins(`SELECT * FROM ${q(name)}`).catch(() => null);
  if (!origins) return null;
  // 表 t の列 col が出ているビューの列名（出ていなければ null）
  const direct = (t, col) => (!t || twice(t) ? null : origins.find((o) => sameName(o.table, t.name) && sameName(o.column, col))?.name ?? null);
  // 出ていなくても、INNER JOIN の ON で等しいと決まる列が出ていれば、その列で代わりにする
  const byAlias = (alias) => tables.find((x) => sameName(x.alias, alias));
  const outName = (t, col) => {
    const own = direct(t, col);
    if (own) return own;
    for (const [x, y] of tables.eqs) {
      const other = sameName(x[0], t.alias) && sameName(x[1], col) ? y : sameName(y[0], t.alias) && sameName(y[1], col) ? x : null;
      const hit = other && direct(byAlias(other[0]), other[1]);
      if (hit) return hit;
    }
    return null;
  };
  // 重なりのない列名の組だけをキーにする
  const unique = (out) => (out && out.every(Boolean) && new Set(out).size === out.length ? out : null);

  // 1) GROUP BY：「[別名.]列」だけからなり、全部出ていればその列（ON で等しい列でもよい）
  const gb = /\bGROUP\s+BY\s+([\s\S]*?)(?:\s+(?:HAVING|ORDER\s+BY|LIMIT|WINDOW)\b|$)/i.exec(rest);
  if (gb) {
    const out = [];
    for (const g of splitTop(gb[1])) {
      const gm = new RegExp(String.raw`^(?:(${IDENT})\s*\.\s*)?(${IDENT})$`).exec(g);
      if (!gm) return null;
      const col = ident(gm[2]);
      let t;
      if (gm[1]) t = byAlias(ident(gm[1]));
      else {
        // 別名なし：その列を持つ表がちょうど1つのときだけ（出力の別名と同じ名前なら迷うのでやめる）
        if (origins.some((o) => sameName(o.name, col) && !sameName(o.column, col))) return null;
        const has = [];
        for (const x of tables) if ((await db.query(`SELECT 1 FROM pragma_table_info(?) WHERE name = ? COLLATE NOCASE`, [x.name, col])).rows.length) has.push(x);
        if (has.length === 1) t = has[0];
      }
      if (!t) return null;
      out.push(outName(t, col));
    }
    return unique(out);
  }

  // 表 t の主キーの列が全部出ていれば、その出力の列名の配列（主キーのない表なら null）
  const pkOut = (t) => (t.pk.length && !twice(t) ? t.pk.map((c) => outName(t, c)) : null);
  // 2) 重ならない表（key-preserved）の主キー
  for (const t of tables.filter((x) => x.preserved)) {
    const out = unique(pkOut(t));
    if (out) return out;
  }
  // 3) 重ならない表がない（一の側を残す OUTER JOIN・多対多・キーでない列での JOIN）：すべての表の主キーの組
  const all = tables.map(pkOut);
  return all.every(Boolean) ? unique(all.flat()) : null;
}

/** 表の主キーの列（複合なら全部、宣言の順）。主キーのない表（rowid だけ）は []、表が無い（ビューを含む）なら undefined */
async function pkCols(table) {
  // ビューは表ではない（出どころは一番下の表を指すので、名前が合わない）
  if (!(await db.query(`SELECT 1 FROM sqlite_schema WHERE type = 'table' AND name = ? COLLATE NOCASE`, [table])).rows.length) return undefined;
  const r = await db.query(`SELECT name, pk FROM pragma_table_info(?)`, [table]);
  if (!r.rows.length) return undefined;
  return r.rows.filter(([, k]) => k > 0).sort((a, b) => a[1] - b[1]).map(([n]) => n);
}

/**
 * FROM の「表 [AS 別名] {結合 表 [AS 別名] [ON a.x = b.y | USING (x, …)]}」を読み、表ごとに行が重ならないか（preserved）を決める。
 * 結合はカンマ・[INNER|CROSS|LEFT|RIGHT|FULL [OUTER]] JOIN。形が違えば null。左から1つずつ：
 * - INNER：新しい表の側の列がその表の主キー（複合なら全部）なら、それまでの表は重ならないまま。
 *   相手の列が1つの「重ならない表」の主キーなら、新しい表も重ならない
 * - USING (x, y) は「左.x = 新.x AND 左.y = 新.y」と読む。左は、それまでの表のうちその列を持つ最初の表
 *   （SQLite が USING の列を探す順と同じ）
 * - NATURAL は、新しい表とそれまでの表に共通する列を並べた USING と読む（共通の列がなければ掛け合わせ）
 * - LEFT：それまでの表は INNER と同じ。新しい表は重なりうる（相手のない行で NULL が出る）
 * - RIGHT：それまでの表は重なりうる。新しい表は INNER と同じ
 * - FULL・掛け合わせ（CROSS・カンマ・ON なし）：どの表も重なりうる
 */
async function parseFrom(from) {
  const KW = String.raw`(?!(?:LEFT|RIGHT|FULL|INNER|CROSS|NATURAL|JOIN|ON|USING)\b)`;
  const tableRe = new RegExp(String.raw`^\s*(${IDENT})(?:\s+(?:AS\s+)?${KW}(${IDENT}))?`, 'i');
  let m = tableRe.exec(from);
  if (!m) return null;
  const first = ident(m[1]);
  const tables = [{ name: first, alias: m[2] ? ident(m[2]) : first, preserved: true }];
  tables.eqs = []; // INNER JOIN の ON・USING で等しいと決まる列の組 [[別名, 列], [別名, 列]]
  let rest = from.slice(m[0].length);
  // カンマ / [NATURAL] [INNER|CROSS|LEFT|RIGHT|FULL [OUTER]] JOIN 表 [別名] [ON 列 = 列 | USING (列, …)]。どれも無ければ掛け合わせ
  const joinRe = new RegExp(String.raw`^\s*(?:,|(?:(INNER|CROSS)\s+|(LEFT|RIGHT|FULL)(?:\s+OUTER)?\s+)?JOIN)\s+(${IDENT})(?:\s+(?:AS\s+)?${KW}(${IDENT}))?(?:\s+ON\s+(?:(${IDENT})\s*\.\s*)?(${IDENT})\s*=\s*(?:(${IDENT})\s*\.\s*)?(${IDENT})|\s+USING\s*\(([^)]*)\))?`, 'i');
  const joins = [];
  const hasCol = async (table, col) => (await db.query(`SELECT 1 FROM pragma_table_info(?) WHERE name = ? COLLATE NOCASE`, [table, col])).rows.length > 0;
  const anyHas = async (tables, col) => { for (const t of tables) if (await hasCol(t, col)) return true; return false; };
  while (rest.trim()) {
    const nat = /^\s*NATURAL\s+/i.exec(rest);
    if (nat) rest = rest.slice(nat[0].length);
    m = joinRe.exec(rest);
    if (!m) return null;
    const name = ident(m[3]);
    if (nat && (m[6] !== undefined || m[9] !== undefined || /^\s*,/.test(m[0]))) return null;
    let using = m[9] !== undefined ? splitTop(m[9]).map(ident) : null;
    if (using && (!using.length || using.some((c) => !c))) return null;
    if (nat) {
      // 新しい表の列のうち、それまでの表のどれかにもある列（表の列の順）
      const earlier = [first, ...joins.map((j) => j.name)];
      const cols = (await db.query(`SELECT name FROM pragma_table_info(?)`, [name])).rows.map(([c]) => c);
      using = [];
      for (const c of cols) if (await anyHas(earlier, c)) using.push(c);
      if (!using.length) using = null;
    }
    const kind = (m[6] === undefined && !using) || /^CROSS$/i.test(m[1] || '') ? 'cross' : (m[2] || 'inner').toLowerCase();
    joins.push({ name, kind, alias: m[4] ? ident(m[4]) : name, using, a: [m[5] && ident(m[5]), m[6] && ident(m[6])], b: [m[7] && ident(m[7]), m[8] && ident(m[8])] });
    rest = rest.slice(m[0].length);
  }
  tables[0].pk = await pkCols(first);
  if (tables[0].pk === undefined) return null;
  // cols（列名の配列）がちょうど x の主キーの列の組か
  const isPk = (x, cols) => x.pk.length === cols.length && x.pk.every((p) => cols.some((c) => sameName(c, p)));
  const clear = () => { for (const x of tables) x.preserved = false; };
  for (const j of joins) {
    const t = { name: j.name, alias: j.alias, pk: await pkCols(j.name), preserved: false };
    if (t.pk === undefined) return null;
    if (j.kind !== 'cross') {
      // 等しい列の組 [新しい表の列, 相手の表, 相手の列]
      const pairs = [];
      if (j.using) {
        for (const col of j.using) {
          let left = null;
          for (const x of tables) if (await hasCol(x.name, col)) { left = x; break; }
          if (!left) return null;
          pairs.push([col, left, col]);
        }
      } else {
        let mine, other;
        if (sameName(j.a[0], t.alias)) { mine = j.a; other = j.b; } else if (sameName(j.b[0], t.alias)) { mine = j.b; other = j.a; } else return null;
        const left = tables.find((x) => sameName(x.alias, other[0]));
        if (!left) return null;
        pairs.push([mine[1], left, other[1]]);
      }
      const mineCols = pairs.map((p) => p[0]);
      // 新しい表が重ならないか（相手の列が1つの重ならない表の主キー）は、それまでの表の印を変える前に決める
      const left = pairs[0][1];
      const toOne = !!left.preserved && pairs.every((p) => p[1] === left) && isPk(left, pairs.map((p) => p[2]));
      if (j.kind === 'inner') {
        if (!isPk(t, mineCols)) clear();
        t.preserved = toOne;
        for (const [mc, x, oc] of pairs) tables.eqs.push([[t.alias, mc], [x.alias, oc]]);
      } else if (j.kind === 'left') {
        // 右の表は、相手のない行で NULL が何行も出るので重ならないとは言えない
        if (!isPk(t, mineCols)) clear();
      } else if (j.kind === 'right') {
        // それまでの表は、相手のない行で NULL が何行も出る。新しい表は INNER と同じ
        clear();
        t.preserved = toOne;
      } else clear(); // FULL：どちらの側も NULL の行が出る
    } else clear(); // 掛け合わせ：どの表の行も何度も出る
    tables.push(t);
  }
  return tables;
}

/**
 * ビュー。書き込みはビューへの UPDATE / INSERT / DELETE で、中身は INSTEAD OF トリガーに任せる。
 * 行はビューのキー（keyCols：自動で見つけたか人が決めた列）で見分ける。トリガーかキーが無ければ読み取り専用
 */
export class ViewSource extends QuerySource {
  /**
   * byTrigger: 元の表の列の決まりを当てはめず、トリガーが値を決める列の名前。
   * inputs: ビューの列ごとの入力の補助の設定、tableInputs(表の名前): 元の表の列ごとの設定
   */
  constructor(widthKey, name, view, ops, keyCols = [], byTrigger = [], inputs = {}, tableInputs = () => ({})) {
    super(widthKey, `SELECT * FROM ${q(name)}`, view, tableInputs);
    this.name = name;
    this.t = q(name);
    this.ops = ops;
    this.keyCols = keyCols;
    this.byTrigger = byTrigger;
    this.inputs = inputs;
    this.editable = keyCols.length > 0 && this.hasTriggers;
  }

  /** 書き込みの INSTEAD OF トリガーがあるか */
  get hasTriggers() { return !!(this.ops.update || this.ops.insert || this.ops.delete); }
  /** キーがあるか（トリガーとそろえば書き込める） */
  get canWrite() { return this.keyCols.length > 0; }

  async init() {
    await this.load();
    const info = await db.query(`SELECT name, type FROM pragma_table_info(?)`, [this.name]);
    const types = new Map(info.rows.map(([n, t]) => [n, t]));
    for (const c of this.columns) c.type = types.get(c.name) || '';
    // 無い列をキーにしていたら、キーなし（読み取り専用）
    if (this.keyCols.some((k) => !this.columns.some((c) => !c.agg && c.name === k))) { this.keyCols = []; this.editable = false; }
    const n = this.keyCols.length;
    // キーの印は、書き込みのトリガーがあるときだけ（トリガーがなければキーは使わない）
    if (this.hasTriggers) for (const c of this.columns) {
      if (c.agg || !this.keyCols.includes(c.name)) continue;
      c.badges = [...(c.badges || []), { text: n > 1 ? `🔑${this.keyCols.indexOf(c.name) + 1}` : '🔑', cls: 'pk', title: tr('ビューのキー') }];
    }
    // 出どころはカードの関連にも使うので、トリガーがなくてもたどる
    await this.followOrigins();
    this.assignHints();
    return this;
  }

  /**
   * 入力の補助：ビューの列の設定 → 元の表の列の設定 → 元の表の CHECK からの推測、の順に、効くものを使う。
   * 元をたどれない列（計算した列・トリガーが値を決める列）は、ビューの列の設定だけ（型で絞らない）。
   * 効かないビューの設定の列は badInputs に入れる
   */
  assignHints() {
    this.badInputs = [];
    for (const c of this.columns) {
      if (c.agg) continue;
      const o = c.originInput;
      c.inputDef = o?.def ?? { name: c.name, check: null, checks: [], type: c.type, strict: false };
      const own = this.inputs[c.name], traced = c.source && this.sourceHint(c, own);
      const { hint, bad } = o ? traced : resolveHint(c.inputDef, [own]);
      if (bad.includes(0)) this.badInputs.push(c.name);
      // 絞り込みの候補は、決まりを当てはめない列（書き込めないビュー・トリガーが値を決める列）でも元の列から出す
      c.filterHint = (traced ?? { hint }).hint;
      Object.assign(c, { hint, title: hintLabel(hint) });
    }
  }

  /**
   * トリガーが値をそのまま元の表の列に渡す列に、元の列の決まりを当てはめる。
   * - 空にできるか（NOT NULL）：追加でも変更でも効く
   * - 入れなかったら（既定値・自動採番）：追加のときだけ。INSTEAD OF INSERT では、入れなかった列も
   *   NULL を入れた列も NEW.列 が NULL になり区別できないので、送る前に既定値の式を入れる（insert）
   * たどれるのは単純なビュー（GROUP BY なし）で、main の DB の表から来た列だけ。col.origin に元の列を持たせる。
   * byTrigger の列（トリガーが値を決める列）には当てはめない
   */
  async followOrigins() {
    const from = await this.fromSql().catch(() => null);
    if (from == null || /\bGROUP\s+BY\b/i.test(from)) return;
    this.followed = true; // 単純なビュー（列ごとに元の表の列をたどった）
    for (const c of this.columns) {
      if (!c.source) continue;
      const { model: m, col: mc } = c.source;
      const auto = m.rowidAlias === mc.name;
      c.origin = { table: m.name, column: mc.name, dflt: mc.defaultSql ?? null, auto, notnull: !!mc.notnull,
        required: !!mc.notnull && mc.defaultSql == null && !auto };
      this.linkRef(c);
      // 決まりを当てはめるのは書き込めるとき（トリガーがある）だけ。出どころは関連にも使うので、いつでも持つ
      if (!this.hasTriggers || this.byTrigger.includes(c.name)) continue;
      // 入力の補助も元の表の列から（assignHints で、表の列と同じ関数で決める）
      c.originInput = { table: m.name, def: sourceDef(c.source) };
      Object.assign(c, { dflt: c.origin.dflt, auto, notnull: c.origin.notnull, required: c.origin.required });
      // 印はテーブルの列と同じく NOT NULL の列に付ける（主キー・自動採番の列は除く）
      if (c.notnull && !m.pk.includes(mc.name)) c.badges = [...(c.badges || []), { text: tr('必須'), cls: 'nn', title: tr('元の表（{0}）で空にできない列です', [m.name]) }];
    }
  }

  /** ビューの定義の FROM 以降（this.sql はビューを読むだけの SELECT なので、定義から読む） */
  fromSql() { return simpleViewFrom(this.name); }

  /** 行の見分け方（TableSource と同じ）。ビューのキー。キーが無ければ null（行を追えない） */
  identOf(rowObj) { return this.canWrite ? rowObj.key : null; }

  /** 行のキー {列名: 値} */
  keyOf(values) { return Object.fromEntries(this.keyCols.map((k) => [k, values[this.columns.findIndex((c) => !c.agg && c.name === k)]])); }

  async fetch(offset, limit) {
    const rows = await super.fetch(offset, limit);
    if (this.canWrite) for (const r of rows) r.key = this.keyOf(r.values);
    return rows;
  }

  keyWhere(key) {
    const cols = Object.keys(key);
    return { sql: cols.map((c) => `${q(c)} IS ?`).join(' AND '), bind: cols.map((c) => key[c]) };
  }

  async countKey(key) {
    const w = this.keyWhere(key);
    return Number((await db.readQuery(`SELECT count(*) FROM ${this.t} WHERE ${w.sql}`, w.bind)).rows[0][0]);
  }

  /** キーで指した行がちょうど1つあるか確かめる（無い・重なっていれば止める） */
  async checkOne(key) {
    const n = await this.countKey(key);
    if (n === 1) return;
    const what = Object.entries(key).map(([k, v]) => `${k} = ${v === null ? 'NULL' : v instanceof Uint8Array ? 'BLOB' : v}`).join(', ');
    throw new Error(n === 0 ? tr('この行（{0}）が見つかりません。読み直してください', [what])
      : tr('キー（{0}）が同じ行が {1} 行あるため、書き込みを止めました。ビューの設計でキーを見直してください', [what, n]));
  }

  /** 行を読み直す。集計の列があれば絞り込んだ中での集計（絞り込みから外れた行は、集計なしで読む） */
  async fetchByKey(key) {
    const kw = this.keyWhere(key), f = this.from();
    // 絞り込みから外れた行は、集計なしで読む（集計の列は無いので null）
    const raw = (await db.readQuery(`SELECT * FROM (SELECT *${this.titleCol()}${f.sql}) WHERE ${kw.sql} LIMIT 1`, [...f.bind, ...kw.bind])).rows[0]
      ?? (await db.readQuery(`SELECT *${this.titleCol()} FROM ${this.t} WHERE ${kw.sql} LIMIT 1`, kw.bind)).rows[0];
    if (!raw) return null;
    const row = this.toRow(raw);
    return (await this.withLabels([{ ...row, key: this.keyOf(row.values) }]))[0];
  }

  /** 今の並べ替え・絞り込みで、その行が何行目か（0 始まり）。見えなければ null */
  async rowIndexOf(key) {
    // 元に戻した場所などは元の表のキーで来ることがある。ビューのキーの形でなければ分からない
    const cols = Object.keys(key ?? {});
    if (!this.canWrite || cols.length !== this.keyCols.length || !cols.every((c) => this.keyCols.includes(c))) return null;
    const f = this.from(), kw = this.keyWhere(key);
    const r = await db.readQuery(`SELECT __rn FROM (SELECT *, ROW_NUMBER() OVER (${this.orderBy().trim()}) - 1 AS __rn${f.sql}) WHERE ${kw.sql}`, [...f.bind, ...kw.bind]);
    return r.rows[0] ? Number(r.rows[0][0]) : null;
  }

  toSqlPart(v, col, newRow) { return TableSource.prototype.toSqlPart.call(this, v, col, newRow); }

  async run(stmts, what, n) {
    const r = await db.batchTracked(stmts);
    pushChanges(tr('「{0}」の{1}', [this.name, what(n)]), 'v:' + this.name, r);
  }

  /**
   * 変更を書き、行ごとに新しい姿 [{row, rowObj}] を返す。
   * 行の追い方：キーを変えたなら新しいキーの行（書く前から同じキーの行があれば飛ばす）→ 元のキーの行。
   * どちらでも見つからない行があれば null（読み直してもらう）
   */
  async update(changes) {
    if (!this.ops.update || !this.canWrite) throw new Error(tr('このビューは編集できません'));
    const byRow = new Map();
    for (const ch of changes) {
      if (!byRow.has(ch.row)) byRow.set(ch.row, { row: ch.row, rowObj: ch.rowObj, cols: [], parts: [] });
      const col = this.columns[ch.col];
      const r = byRow.get(ch.row);
      r.cols.push(col); r.parts.push(this.toSqlPart(ch.value, col, false));
    }
    const plans = [...byRow.values()];
    for (const p of plans) {
      p.oldKey = p.rowObj.key ?? this.keyOf(p.rowObj.values);
      await this.checkOne(p.oldKey);
      // キーの列に入れる値。式なら書くまで値が分からない
      const newKey = { ...p.oldKey };
      let changed = false, known = true;
      p.cols.forEach((c, i) => {
        if (!this.keyCols.includes(c.name)) return;
        if (p.parts[i].sql !== '?') { known = false; return; }
        newKey[c.name] = p.parts[i].bind[0];
        if (!sameValue(newKey[c.name], p.oldKey[c.name])) changed = true;
      });
      p.newKey = changed && known ? newKey : null;
      // キーを式で変えた、または新しいキーの行が書く前からある（入れ替えなど）と、書いた後にどの行が変えた行か分からない。
      // そのときは追わずに読み直してもらう
      p.unsure = !known || (changed && (await this.countKey(newKey)) > 0);
    }
    const stmts = plans.map(({ oldKey, cols, parts }) => {
      const w = this.keyWhere(oldKey);
      return {
        sql: `UPDATE ${this.t} SET ${cols.map((c, i) => `${q(c.name)} = ${parts[i].sql}`).join(', ')} WHERE ${w.sql}`,
        bind: [...parts.flatMap((x) => x.bind ?? []), ...w.bind],
        checks: parts.filter((x) => x.check).map((x) => x.check),
      };
    });
    await this.run(stmts, (n) => (n > 1 ? tr('{0} セルの変更', [n]) : tr('セルの変更')), changes.length);
    const out = [];
    let lost = false, ignored = false;
    for (const p of plans) {
      if (p.unsure) { lost = true; continue; }
      const fresh = (p.newKey && await this.fetchByKey(p.newKey)) || await this.fetchByKey(p.oldKey);
      if (!fresh) { lost = true; continue; }
      // 変えるつもりの値（式でないもの）が1つも入らなかったら、トリガーがその変更を扱わなかった
      const meant = p.cols.map((c, i) => [this.columns.indexOf(c), p.parts[i]])
        .filter(([ci, x]) => x.sql === '?' && !sameValue(x.bind[0], p.rowObj.values[ci]));
      if (meant.length && meant.every(([ci]) => sameValue(fresh.values[ci], p.rowObj.values[ci]))) ignored = true;
      out.push({ row: p.row, rowObj: fresh });
    }
    if (ignored) this.onNotice?.(tr('変更がビューに反映されませんでした（トリガーがこの列を扱っていない可能性があります）'));
    return lost ? null : out;
  }

  /** ビューは変更と追加を別々に書く（それぞれ元に戻す1操作）。戻り値は update と同じ */
  async write(changes, rows) {
    const res = changes.length ? await this.update(changes) : [];
    if (rows.length) await this.insert(rows);
    return res;
  }

  async insert(rows) {
    if (!this.ops.insert || !this.canWrite) throw new Error(tr('このビューには行を追加できません'));
    const stmts = rows.map((vals) => {
      const cols = [], parts = [];
      vals.forEach((v, c) => {
        const col = this.columns[c];
        if (col?.agg) return;
        // 未入力：元の表の列に合わせる列なら、その既定値の式を入れる（トリガーには既定値が届く）
        if (v === undefined) {
          if (col?.dflt != null) { cols.push(col); parts.push({ sql: `(${col.dflt}\n)` }); }
          return;
        }
        cols.push(col); parts.push(this.toSqlPart(v, col, true));
      });
      return {
        sql: cols.length
          ? `INSERT INTO ${this.t} (${cols.map((c) => q(c.name)).join(', ')}) VALUES (${parts.map((p) => p.sql).join(', ')})`
          : `INSERT INTO ${this.t} DEFAULT VALUES`,
        bind: parts.flatMap((p) => p.bind ?? []),
        checks: parts.filter((p) => p.check).map((p) => p.check),
      };
    });
    // 入れた値（式でないもの）の行が増えたかで確かめる。LEFT JOIN では、子のない親の NULL の行が置き換わって行数が変わらない
    const probes = rows.map((vals) => {
      const conds = [], bind = [];
      vals.forEach((v, c) => {
        if (v === undefined || this.columns[c]?.agg) return;
        const p = this.toSqlPart(v, this.columns[c], true);
        if (p.sql === '?') { conds.push(`${q(this.columns[c].name)} IS ?`); bind.push(p.bind[0]); }
      });
      return { sql: conds.length ? ' WHERE ' + conds.join(' AND ') : '', bind };
    });
    const seen = () => Promise.all(probes.map((w) => db.readQuery(`SELECT count(*) FROM ${this.t}${w.sql}`, w.bind).then((x) => Number(x.rows[0][0]))));
    // 追う先のキー：キーの列に値（式でないもの）を全部入れた行だけ。書く前から同じキーの行があれば追わない
    const wanted = await Promise.all(rows.map(async (vals) => {
      const key = {};
      for (const k of this.keyCols) {
        const c = this.columns.findIndex((col) => !col.agg && col.name === k);
        const v = vals[c];
        if (v === undefined) return null;
        const p = this.toSqlPart(v, this.columns[c], true);
        if (p.sql !== '?') return null;
        key[k] = p.bind[0];
      }
      return (await this.countKey(key)) === 0 ? key : null;
    }));
    const before = await seen();
    await this.run(stmts, (n) => (n > 1 ? tr('{0} 行の追加', [n]) : tr('行の追加')), rows.length);
    if ((await seen()).some((n, i) => n <= before[i])) this.onNotice?.(tr('追加した行は、このビューの条件に合わないため表示されていません'));
    // 書いた後、そのキーの行がちょうど1つあれば、それが追加した行
    return Promise.all(wanted.map(async (k) => (k && (await this.countKey(k)) === 1 ? k : null)));
  }

  async deleteRows(rowObjs) {
    if (!this.ops.delete || !this.canWrite) throw new Error(tr('このビューの行は削除できません'));
    const keys = rowObjs.map((x) => x.key ?? this.keyOf(x.values));
    for (const k of keys) await this.checkOne(k);
    const stmts = keys.map((k) => { const w = this.keyWhere(k); return { sql: `DELETE FROM ${this.t} WHERE ${w.sql}`, bind: w.bind }; });
    await this.run(stmts, (n) => (n > 1 ? tr('{0} 行の削除', [n]) : tr('行の削除')), rowObjs.length);
  }

  async duplicateRows(rowObjs) {
    // キーの列は入れない（同じキーの行を作らない。キーはトリガーの採番に任せる）
    await this.insert(rowObjs.map((r) => this.columns.map((c, i) => (c.agg || this.keyCols.includes(c.name) ? undefined : r.values[i]))));
  }
}
