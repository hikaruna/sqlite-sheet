// ラベル：シートの行を何と呼ぶか（外部キーで参照されたときの名前・カードの題名）
// シートごとに、列を選ぶか（1列なら { column }、2列以上なら { columns }。値を KEY_SEP でつなぐ）、SQL の式を書く（{ sql }）。
// どちらも無ければ自動（主キーでない最初の文字の列。無ければ主キーの列を主キーの順につなぐ。列が全部主キーの中間テーブルなど）。
// 選んだ列・自動の列のどちらも、たどってきた列（except）は除く。無い列は飛ばし、1本も残らなければ自動に戻る。
// 端末側は label:<DB>/<シート>（読み書きは project.js）。エラーになる式なら自動に戻る。
// 外部キーの列を選んだら、参照先の行のラベルをたどる。たどり先は副問い合わせにして、行を読む SELECT の中に入れる
import { q } from './db-client.js';
import { t as tr } from './i18n.js';
import { affinity } from './schema.js';
import { readLabel } from './project.js';

/**
 * 表の列の情報：{ cols: [{name, type, pk}], fks: Map(列名 → {table, refCol, pairs}) }。pk は主キーの中の順（1から。主キーでなければ 0）。
 * 複合外部キーは組のどの列からも引け、pairs に組の列すべて [{ from, to }] を持つ
 */
async function tableInfo(db, table, cache) {
  if (cache.has(table)) return cache.get(table);
  let info = null;
  try {
    const cols = (await db.query('SELECT name, type, pk FROM pragma_table_info(?) ORDER BY cid', [table])).rows
      .map(([name, type, pk]) => ({ name, type, pk }));
    const fks = new Map();
    if (cols.length) {
      const rows = (await db.query('SELECT id, "from", "table", "to" FROM pragma_foreign_key_list(?)', [table])).rows;
      const byId = new Map();
      for (const [id, from, t, to] of rows) (byId.get(id) || byId.set(id, []).get(id)).push({ from, t, to });
      for (const parts of byId.values()) {
        // to が NULL（参照先の主キーを暗黙に指す）なら、参照先の主キーの順で補う
        if (parts.some((p) => p.to == null)) {
          const pk = (await db.query('SELECT name FROM pragma_table_info(?) WHERE pk > 0 ORDER BY pk', [parts[0].t])).rows.map((r) => r[0]);
          if (pk.length !== parts.length) continue;
          parts.forEach((p, i) => { p.to = pk[i]; });
        }
        const pairs = parts.map(({ from, to }) => ({ from, to }));
        for (const p of parts) if (!fks.has(p.from)) fks.set(p.from, { table: p.t, refCol: p.to, pairs });
      }
      info = { cols, fks };
    }
  } catch { /* 無い表 */ }
  cache.set(table, info);
  return info;
}

/** 避ける列 except（列の名前か、その配列）に name が入っているか */
const avoided = (except, name) => [except].flat().includes(name);

/** 自動で選ぶラベル列：主キーでなく、参照される列（except）でもない最初の文字の列 */
export function autoLabel(cols, except) {
  return cols.find((c) => !c.pk && !avoided(except, c.name) && affinity(c.type) === 'TEXT')?.name ?? null;
}

/** 主キーをつなぐラベルの区切り */
export const KEY_SEP = '_';

/** 自動で選ぶ列が無いときにつなぐ列：主キーの列を主キーの順に（cols の pk は主キーの中の順。1から）。except は除く。無ければ null */
export function autoKeys(cols, except) {
  const keys = cols.filter((c) => c.pk && !avoided(except, c.name)).sort((a, b) => a.pk - b.pk).map((c) => c.name);
  return keys.length ? keys : null;
}

/**
 * ラベルの式 sql のエラー（使えれば null）。from は行を読む FROM（' FROM …'）。
 * 式は行ごとの値を出すものだけ（集計の関数で1行にまとめるものは使えない）
 */
export async function labelSqlError(db, sql, from) {
  try { await db.readQuery(`SELECT (${sql})${from} LIMIT 0`); } catch (e) { return String(e?.message ?? e); }
  // 集計の関数（count など）は LIMIT 0 でも通るので、GROUP BY の形で確かめる
  try { await db.readQuery(`SELECT 1${from} GROUP BY (${sql}) LIMIT 0`); } catch { return tr('集計の関数（count・sum など）は使えません'); }
  return null;
}

/** 選んだラベルの列（{ column } か { columns }）を並びにする。無ければ空 */
export const setColumns = (set) => (set?.columns ?? (set?.column ? [set.column] : []));

/**
 * 表 table のラベル { sql: 式 } か { cols: 並べる列 }（どれも無ければ null）。
 * 選んだ列は、無い列とたどってきた列（except）を除く。残らなければ自動。式がエラーなら自動
 */
export async function labelOf(db, dbName, table, except, cache = new Map()) {
  const info = await tableInfo(db, table, cache);
  if (!info) return null;
  const set = readLabel(dbName, 't:' + table);
  if (set?.sql) {
    const k = 'sql:' + table;
    if (!cache.has(k)) cache.set(k, await labelSqlError(db, set.sql, ` FROM ${q(table)} AS __lv`));
    if (!cache.get(k)) return { sql: set.sql };
  }
  // 表の列の順に並べる
  const want = setColumns(set);
  const picked = info.cols.map((c) => c.name).filter((n) => want.includes(n) && !avoided(except, n));
  if (picked.length) return { cols: picked };
  const col = autoLabel(info.cols, except);
  if (col) return { cols: [col] };
  const keys = autoKeys(info.cols, except);
  return keys ? { cols: keys } : null;
}

/**
 * 表 table の行のラベルの SQL 式。alias はその表の別名（式はこの別名の列を指す）。
 * except は参照してきた列（ラベルの列から除く）。たどれなければ null。
 * 式のラベルは、そのまま括弧で包む（列の名前は、そのすぐ外の FROM の表の別名 alias の列になる）。
 * 列のラベルは colsExpr
 */
export async function labelExpr(db, dbName, table, alias, except, { cache = new Map(), seen = new Set(), depth = 0 } = {}) {
  const lb = await labelOf(db, dbName, table, except, cache);
  if (!lb) return null;
  if (lb.sql) return `(${lb.sql})`;
  return colsExpr(db, dbName, table, alias, lb.cols, { cache, seen, depth });
}

/**
 * 表 table の列の並び cols をつないだラベルの SQL 式（1列ならその値）。外部キーの列は参照先のラベルに置き換える。
 * 複合外部キーの組の列は、組の最初に出てきた列で1回だけ参照先のラベルにし、残りは飛ばす（同じラベルが並ばないように）
 */
export async function colsExpr(db, dbName, table, alias, cols, { cache = new Map(), seen = new Set(), depth = 0 } = {}) {
  const fks = (await tableInfo(db, table, cache))?.fks;
  // 列の値。外部キーなら参照先のラベルへ。循環したら（または深すぎたら）値そのもの
  const colExpr = async (col) => {
    const own = `${alias}.${q(col)}`;
    const fk = fks?.get(col);
    if (!fk || seen.has(table) || depth >= 8) return own;
    const sub = `__l${depth + 1}`;
    const inner = await labelExpr(db, dbName, fk.table, sub, fk.refCol, { cache, seen: new Set([...seen, table]), depth: depth + 1 });
    if (!inner) return own;
    // 複合外部キーは組の列すべてで突き合わせる
    const where = fk.pairs.map(({ from, to }) => `${sub}.${q(to)} = ${alias}.${q(from)}`).join(' AND ');
    return `COALESCE((SELECT ${inner} FROM ${q(fk.table)} AS ${sub} WHERE ${where} LIMIT 1), ${own})`;
  };
  const used = new Set(), list = [];
  for (const c of cols) {
    const pairs = fks?.get(c)?.pairs;
    if (pairs?.length > 1) { if (used.has(pairs)) continue; used.add(pairs); }
    list.push(c);
  }
  if (!list.length) return null;
  if (list.length === 1) return colExpr(list[0]);
  // NULL の列があっても全体が NULL にならないよう、列ごとに空の文字にしてからつなぐ
  const parts = [];
  for (const k of list) parts.push(`COALESCE(${await colExpr(k)}, '')`);
  return `(${parts.join(` || '${KEY_SEP}' || `)})`;
}

/** 表でないシート（ビュー・クエリ）の列の並び cols の値をつなぐ SQL 式（1列ならその列） */
export function plainColsExpr(cols) {
  if (cols.length === 1) return q(cols[0]);
  return `(${cols.map((c) => `COALESCE(${q(c)}, '')`).join(` || '${KEY_SEP}' || `)})`;
}
