// 入力の補助：列の CHECK 制約が単純で典型的な形なら、その形から入力のしかた（col.hint）を決める。
// 表の列にもビューの列（元の表の列をたどったもの）にも、同じ関数で付ける。
//   choice   列 IN ('a','b')            → { kind, options }（並びも値の型もそのまま）
//   bool     列 IN (0,1)・列 BETWEEN 0 AND 1
//   date / datetime / time   date(列) IS 列・列 = date(列) など
//   json     json_valid(列)
//   number   列 >= 0・列 > 0・0 <= 列・BETWEEN など負の値を弾くもの → { kind, min, gt, int }
// 「列 IS NULL OR …」も読む。表全体の CHECK は、AND でつないだ1つ1つの条件のうち、この列だけのものを読む
import { t as tr } from './i18n.js';
import { tokenize, unq, parenEnd, affinity } from './schema.js';

const FMT = ['date', 'datetime', 'time'];
const isWord = (tok, w) => tok?.t === 'word' && tok.v.toUpperCase() === w;

/** 列 name の入力の補助。check: 列の CHECK、checks: 表全体の CHECK の並び、type: 列の型。決まらなければ null */
export function inputHint(name, check, checks = [], type = '') {
  const isCol = (tok) => !!tok && (tok.t === 'word' || tok.t === 'id') && unq(tok.v).toLowerCase() === name.toLowerCase();
  const facts = [check, ...checks].filter(Boolean).flatMap((sql) => conds(tokenize(sql), isCol)).map((t) => readCond(t, isCol)).filter(Boolean);
  const set = facts.find((f) => f.in);
  if (set) {
    const v = set.in;
    return v.length === 2 && v.includes(0) && v.includes(1) ? { kind: 'bool' } : { kind: 'choice', options: v };
  }
  const fmt = facts.find((f) => f.fmt);
  if (fmt) return { kind: fmt.fmt };
  if (facts.some((f) => f.json)) return { kind: 'json' };
  let min = null, gt = false, max = null;
  for (const f of facts) {
    if (f.min != null && (min == null || f.min > min || (f.min === min && f.gt))) { min = f.min; gt = !!f.gt; }
    if (f.max != null && (max == null || f.max < max)) max = f.max;
  }
  if (min == null || min < 0) return null;
  const a = affinity(type);
  if (min === 0 && !gt && max === 1 && a !== 'REAL') return { kind: 'bool' };
  return { kind: 'number', min, gt, int: a === 'INTEGER' || facts.some((f) => f.int) };
}

/** 見出しのツールチップに出す、補助の種類の説明 */
export function hintLabel(h) {
  switch (h?.kind) {
    case 'choice': return tr('選択肢: {0}', [h.options.map(String).join(' / ')]);
    case 'bool': return tr('チェック（1 か 0）');
    case 'date': return tr('日付（YYYY-MM-DD）');
    case 'datetime': return tr('日時（YYYY-MM-DD HH:MM:SS）');
    case 'time': return tr('時刻（HH:MM:SS）');
    case 'json': return 'JSON';
    case 'number': return tr(h.int ? (h.gt ? '{0} より大きい整数' : '{0} 以上の整数') : (h.gt ? '{0} より大きい数' : '{0} 以上の数'), [h.min]);
    default: return '';
  }
}

/** 一覧やポップオーバーで選んで入れる種類か（bool はセルで切り替え、number は打つ） */
export const hasPicker = (h) => ['choice', 'date', 'datetime', 'time', 'json'].includes(h?.kind);

/** 編集中の欄の inputmode（数の列だけ数字のキーボード） */
export const inputModeOf = (h) => (h?.kind === 'number' ? (h.int ? 'numeric' : 'decimal') : 'text');

/** チェックの値：1 なら true、0 なら false、それ以外（NULL など）は null */
export function boolOf(v) {
  if (v == null || v instanceof Uint8Array) return null;
  const s = String(v);
  return s === '1' ? true : s === '0' ? false : null;
}

// ---------- CHECK の式を読む ----------

/** 全体を囲む括弧を外す */
function bare(t) {
  while (t.length > 1 && t[0].v === '(' && parenEnd(t, 0) === t.length - 1) t = t.slice(1, -1);
  return t;
}

/** 括弧の外の AND（BETWEEN … AND の AND は除く）か OR で分ける */
function split(t, word) {
  const out = [[]];
  let depth = 0, between = false;
  for (const tok of t) {
    if (tok.v === '(') depth++;
    if (tok.v === ')') depth--;
    if (depth === 0 && isWord(tok, 'BETWEEN')) between = true;
    if (depth === 0 && isWord(tok, word)) {
      if (word === 'AND' && between) between = false;
      else { out.push([]); continue; }
    }
    out.at(-1).push(tok);
  }
  return out;
}

/** AND でつないだ条件を1つずつに。「列 IS NULL OR 条件」は条件のほうを読む */
function conds(t, isCol) {
  t = bare(t);
  const ands = split(t, 'AND');
  if (ands.length > 1) return ands.flatMap((p) => conds(p, isCol));
  const ors = split(t, 'OR').map(bare);
  if (ors.length === 2) {
    const i = ors.findIndex((p) => p.length === 3 && isCol(p[0]) && isWord(p[1], 'IS') && isWord(p[2], 'NULL'));
    if (i >= 0) return conds(ors[1 - i], isCol);
  }
  return [t];
}

/** t[i] から始まる値（文字列・数・負の数）。[値, 次の位置] か null */
function literal(t, i) {
  const neg = t[i]?.v === '-' ? -1 : 1;
  if (neg < 0) i++;
  const tok = t[i];
  if (tok?.t === 'num' && Number.isFinite(Number(tok.v))) return [neg * Number(tok.v), i + 1];
  if (tok?.t === 'str' && neg > 0) return [tok.v.slice(1, -1).replaceAll("''", "'"), i + 1];
  return null;
}

/** 値だけの並び（a, b, c）。値でないものがあれば null */
function literals(t) {
  const out = [];
  for (const part of split(t.flatMap((tok) => (tok.v === ',' ? [{ t: 'word', v: 'OR' }] : [tok])), 'OR')) {
    const l = literal(part, 0);
    if (!l || l[1] !== part.length) return null;
    out.push(l[0]);
  }
  return out;
}

/** fn(列) の形なら関数の名前（小文字） */
function callOn(t, isCol) {
  return t.length === 4 && t[0].t === 'word' && t[1].v === '(' && isCol(t[2]) && t[3].v === ')' ? t[0].v.toLowerCase() : null;
}

const FLIP = { '>': '<', '<': '>', '>=': '<=', '<=': '>=', '=': '=' };

/** 1つの条件を読む。分かる形なら { in } { fmt } { json } { min, gt } { max } { int } のどれか */
function readCond(t, isCol) {
  t = bare(t);
  if (callOn(t, isCol) === 'json_valid') return { json: true };
  if (isCol(t[0]) && isWord(t[1], 'IN') && t[2]?.v === '(' && parenEnd(t, 2) === t.length - 1) {
    const v = literals(t.slice(3, -1));
    return v?.length ? { in: v } : null;
  }
  if (isCol(t[0]) && isWord(t[1], 'BETWEEN')) {
    const a = literal(t, 2);
    const b = a && isWord(t[a[1]], 'AND') && literal(t, a[1] + 1);
    return b && b[1] === t.length && typeof a[0] === 'number' && typeof b[0] === 'number' ? { min: a[0], max: b[0] } : null;
  }
  // 比べる式：左 op 右（IS は = と同じに読む）
  const i = t.findIndex((tok) => (tok.t === 'op' && /[<>=!]/.test(tok.v)) || isWord(tok, 'IS'));
  if (i <= 0) return null;
  let j = i + 1, op = isWord(t[i], 'IS') ? '=' : t[i].v;
  while (t[j]?.t === 'op' && /[<>=]/.test(t[j].v)) op += t[j++].v;
  if (op === '==') op = '=';
  if (!(op in FLIP)) return null;
  let left = t.slice(0, i), right = t.slice(j);
  if (op === '=') {
    // date(列) IS 列・列 = date(列) など。typeof(列) = 'integer' は整数の印
    const pair = (a, b) => {
      const fn = callOn(b, isCol), l = literal(b, 0);
      if (a.length === 1 && isCol(a[0]) && FMT.includes(fn)) return { fmt: fn };
      if (callOn(a, isCol) === 'typeof' && l?.[1] === b.length && l[0] === 'integer') return { int: true };
      return null;
    };
    return pair(left, right) || pair(right, left);
  }
  if (!(left.length === 1 && isCol(left[0]))) { [left, right] = [right, left]; op = FLIP[op]; }
  if (!(left.length === 1 && isCol(left[0]))) return null;
  const r = literal(right, 0);
  if (!r || r[1] !== right.length || typeof r[0] !== 'number') return null;
  if (op === '>=' || op === '>') return { min: r[0], gt: op === '>' };
  return { max: r[0] };
}
