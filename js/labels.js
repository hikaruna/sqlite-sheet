// ラベル：シートの行を何と呼ぶか（外部キーで参照されたときの名前・カードの題名）
// シートごとに、列を1つ選ぶか（{ column }）、SQL の式を書く（{ sql }）。どちらも無ければ自動（主キーでない最初の文字の列）。
// 端末側は label:<DB>/<シート>（読み書きは project.js）。無い列・エラーになる式なら自動に戻る。
// 外部キーの列を選んだら、参照先の行のラベルをたどる。たどり先は副問い合わせにして、行を読む SELECT の中に入れる
import { q } from './db-client.js';
import { t as tr } from './i18n.js';
import { affinity } from './schema.js';
import { readLabel } from './project.js';

/** 表の列の情報：{ cols: [{name, type, pk}], fks: Map(列名 → {table, refCol}) } */
async function tableInfo(db, table, cache) {
  if (cache.has(table)) return cache.get(table);
  let info = null;
  try {
    const cols = (await db.query('SELECT name, type, pk FROM pragma_table_info(?) ORDER BY cid', [table])).rows
      .map(([name, type, pk]) => ({ name, type, pk: pk > 0 }));
    const fks = new Map();
    if (cols.length) {
      const rows = (await db.query('SELECT id, "from", "table", "to" FROM pragma_foreign_key_list(?)', [table])).rows;
      const byId = new Map();
      for (const [id, from, t, to] of rows) (byId.get(id) || byId.set(id, []).get(id)).push({ from, t, to });
      for (const parts of byId.values()) if (parts.length === 1) fks.set(parts[0].from, { table: parts[0].t, refCol: parts[0].to });
      info = { cols, fks };
    }
  } catch { /* 無い表 */ }
  cache.set(table, info);
  return info;
}

/** 自動で選ぶラベル列：主キーでなく、参照される列（except）でもない最初の文字の列 */
export function autoLabel(cols, except) {
  return cols.find((c) => !c.pk && c.name !== except && affinity(c.type) === 'TEXT')?.name ?? null;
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

/**
 * 表 table のラベル { col: 列の名前, sql: 式 }（どちらか1つ。どちらも無ければ null）。
 * 選んだ列が無い・式がエラーなら自動。except は自動のときに避ける列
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
  if (set?.column && info.cols.some((c) => c.name === set.column)) return { col: set.column };
  const col = autoLabel(info.cols, except);
  return col ? { col } : null;
}

/**
 * 表 table の行のラベルの SQL 式。alias はその表の別名（式はこの別名の列を指す）。
 * except は参照してきた列（自動のときに避ける）。たどれなければ null。
 * 式のラベルは、そのまま括弧で包む（列の名前は、そのすぐ外の FROM の表の別名 alias の列になる）
 */
export async function labelExpr(db, dbName, table, alias, except, { cache = new Map(), seen = new Set(), depth = 0 } = {}) {
  const lb = await labelOf(db, dbName, table, except, cache);
  if (!lb) return null;
  if (lb.sql) return `(${lb.sql})`;
  const col = lb.col;
  const own = `${alias}.${q(col)}`;
  const fk = (await tableInfo(db, table, cache))?.fks.get(col);
  // 外部キーなら参照先のラベルへ。循環したら（または深すぎたら）値そのもの
  if (!fk || seen.has(table) || depth >= 8) return own;
  const sub = `__l${depth + 1}`;
  const inner = await labelExpr(db, dbName, fk.table, sub, fk.refCol, { cache, seen: new Set([...seen, table]), depth: depth + 1 });
  if (!inner) return own;
  return `COALESCE((SELECT ${inner} FROM ${q(fk.table)} AS ${sub} WHERE ${sub}.${q(fk.refCol)} = ${own} LIMIT 1), ${own})`;
}
