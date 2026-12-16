// カードの一覧：シートの行をカードにして縦1列に並べる（左にサムネイル、題名・いくつかの列）
// 表（Grid）を裏で使う。行の読み込みは Grid のページをそのまま使い、選んだ行は grid.cur.r。
// 見えている分のカードだけを描く。上のバー（スマホでは右下の丸いボタン）から行を足す。
// グループにしたシートでは、グループ（GroupSource の行）を1枚ずつのカードにする
import { t as tr } from './i18n.js';
import { el, fmtBytes, icon } from './ui.js';
import { sniff, previewable, imageUrl } from './blob.js';
import { cellText, rowTitle } from './grid.js';

const THUMB = 64;    // サムネイルの一辺
const SAMPLE = 50;   // サムネイルの列を決めるために見る行の数

// カードの見た目：sub は題名の下に出す列の数、title は題名を出すか
const DESIGNS = {
  full: { sub: 2, title: true },   // サムネイル・題名・その下の列（カードの一覧）
  compact: { sub: 0, title: true }, // サムネイルと題名だけ（カードの関連）
  group: { sub: Infinity, title: false }, // 題名なしで列をすべて（グループのカード。横に行数）
};

/**
 * 行をカードにしたときの中身（左にサムネイル、題名・いくつかの列）。カードの一覧と、カードの関連のリストで使う。
 * opts: { design: 見た目（DESIGNS の名前。省けば full）, labelColumn: 題名にする列の名前, hideColumns: 出さない列の名前の配列, onRef(r, c): 外部キーの参照先を開く }
 */
export class CardFace {
  constructor(grid, opts = {}) {
    this.grid = grid;
    this.opts = opts;
    this.design = DESIGNS[opts.design] ?? DESIGNS.full;
    this.urls = new Map(); // BLOB → Object URL（描いたカードの分だけ残す）
    this.pick = null;
  }

  /** カードの中身にする列：サムネイル・題名・その下の列 */
  async pickColumns() {
    const g = this.grid, cols = g.cols;
    const n = Math.min(g.rowCount, SAMPLE);
    const rows = n ? (await g.rowsBetween(0, n - 1)).filter(Boolean) : [];
    const isBlobCol = (col) => /BLOB/i.test(col.type || '');
    // 表で隠している列は、カードにも出さない（題名のラベル列は除く）
    let thumb = cols.findIndex((col, c) => !g.isHidden(c) && rows.some((row, r) => g.hasPreview(row.values[c], r, row, c)));
    // まだ行がなくても、BLOB の列があればサムネイルの枠を取っておく
    if (thumb < 0 && !rows.length) thumb = cols.findIndex((col, c) => !g.isHidden(c) && isBlobCol(col));
    const usable = cols.map((col, c) => c).filter((c) => c !== thumb && !g.isHidden(c) && !isBlobCol(cols[c]) && !cols[c].auto && !cols[c].agg && !(this.opts.hideColumns ?? []).includes(cols[c].name));
    // 題名はシートのラベル列（自動の選び方も含めてラベル列に任せる。外部キーなら参照先のラベルが出る）
    const title = this.design.title ? cols.findIndex((col) => col.name === this.opts.labelColumn) : -1;
    this.pick = { thumb, title, sub: usable.filter((c) => c !== title).slice(0, this.design.sub) };
  }

  /** カードの高さ */
  get height() {
    const text = 12 + (this.design.title ? 22 : 0) + this.pick.sub.length * 20 + 12;
    return Math.max(text, this.pick.thumb >= 0 ? THUMB + 20 : 0);
  }

  /** card に r 行目の中身を入れる。出した BLOB は used に足す */
  fill(card, r, used) {
    const g = this.grid, row = g.rowAt(r), { thumb, title, sub } = this.pick;
    if (!row) return;
    if (thumb >= 0) card.append(el('div.g-thumb', this.thumb(row, r, thumb, used)));
    card.append(el('div.g-body',
      this.design.title ? el('div.g-title', rowTitle(row, title) ?? '') : null,
      sub.map((c) => el('div.g-sub', el('span.g-key', g.cols[c].label ?? g.cols[c].name), el('span.g-val', cellText(row, c))))));
    // グループのカードは、横にグループの行数
    if (this.design === DESIGNS.group) { card.classList.add('g-group'); card.append(el('span.g-n', String(row.n))); }
    // 外部キー（値のある最初の列）の参照先を開く「›」。カード自体がボタンなので、中は span で受ける
    const ref = this.opts.onRef ? g.cols.findIndex((col, c) => col.fk && row.values[c] != null) : -1;
    if (ref >= 0) {
      card.append(el('span.g-ref', { role: 'button', title: tr('参照先を開く（{0}）', [g.cols[ref].fk.table]),
        on: { click: (e) => { e.stopPropagation(); this.opts.onRef(r, ref); } } }, icon('ref')));
    }
  }

  thumb(row, r, c, used) {
    const g = this.grid, v = row.values[c];
    if (v instanceof Uint8Array) {
      if (!previewable(v, g.trusted())) return el('span.muted', v.length ? `${sniff(v).label} ${fmtBytes(v.length)}` : '');
      used.add(v);
      let url = this.urls.get(v);
      if (!url) { url = imageUrl(v); this.urls.set(v, url); }
      return el('img', { src: url, alt: '', loading: 'lazy' });
    }
    // 「画像で表示」にしている URL（外の URL は許可されているときだけ。判断は Grid に任せる）
    const src = v == null ? null : g.imageSrc(v, r, row, c);
    return src ? el('img', { src, alt: '', loading: 'lazy', referrerPolicy: 'no-referrer' }) : el('span.muted', v == null ? '' : String(v));
  }

  /** used に無い画像を解放する（省けば全部） */
  release(used = new Set()) {
    for (const [v, u] of this.urls) if (!used.has(v)) { URL.revokeObjectURL(u); this.urls.delete(v); }
  }
}

export class GalleryView {
  /** hooks: { beforeMove(): 別の行へ移ってよいか（カードの未保存の確認）, onOpen(r): カードを開く（新しい行は newRowIndex）, onAdd(anchor): 追加の代わりの動き（null なら追加を出さない）, addButton: 追加のボタンの言葉 { label, title, icon }, countText(n): 上のバーの数の言葉（省けば「n 行」）, labelColumn: 題名にする列の名前（シートのラベル列。無ければ題名なし。ラベルが式なら行の title を出す）。カードの中身の指定（CardFace の opts：design・hideColumns・onRef）も hooks で渡す } */
  constructor(host, grid, hooks = {}) {
    this.host = host;
    this.grid = grid;
    this.hooks = hooks;
    this.face = new CardFace(grid, hooks);
    this.layout = null;
    this.inner = el('div.gallery-inner');
    this.list = el('div.g-list', { tabIndex: 0, on: { scroll: () => this.render(), keydown: (e) => this.onKey(e) } }, this.inner);
    // 追加：hooks.onAdd(押したボタン) があればそれ（null なら出さない）、無ければ新しい行のカードを開く
    const add = 'onAdd' in hooks ? hooks.onAdd : grid.canInsert && (() => this.open(grid.newRowIndex));
    const btn = { label: tr('＋ 追加'), title: tr('行を追加'), icon: '＋', ...hooks.addButton };
    this.countEl = el('span.g-count.muted');
    this.root = el('div.gallery',
      el('div.g-head', this.countEl, el('span.grow'),
        add ? el('button.btn.sm.primary.g-add', { on: { click: (e) => add(e.currentTarget) } }, btn.label) : null,
        // PC：リストを最大にする（並べた表示のときだけ出す）
        hooks.onExpand ? el('button.btn.sm.g-expand', { title: tr('リストを最大にする'), 'aria-label': tr('リストを最大にする'), on: { click: () => hooks.onExpand() } }, '⤢') : null),
      this.list,
      add ? el('button.g-fab', { title: btn.title, 'aria-label': btn.title, on: { click: (e) => add(e.currentTarget) } }, btn.icon) : null);
    host.append(this.root);
    // カードの中に埋め込むリスト（Related の Expand）は、シートの見た目を変えない
    if (!hooks.embedded) {
      host.classList.add('gallery-mode');
      // 数式バーは表のときの道具なので、カードの一覧では出さない
      document.body.classList.add('in-gallery');
    }
    this.ro = new ResizeObserver(() => { this.layout = null; this.render(); });
    this.ro.observe(this.list);
  }

  destroy() {
    this.ro.disconnect();
    this.face.release();
    this.root.remove();
    if (!this.hooks.embedded) {
      this.host.classList.remove('gallery-mode');
      document.body.classList.remove('in-gallery');
    }
  }

  focus() { this.list.focus({ preventScroll: true }); }

  get count() { return this.grid.rowCount; }

  /** 書式が変わったとき：サムネイルにする列から決め直して描き直す */
  refresh() { this.face.pick = null; this.picking = null; this.layout = null; return this.render(); }

  async render() {
    const g = this.grid;
    if (!this.face.pick) {
      // スクロールや選択の変化で続けて呼ばれても、列を決めるのは1回だけ
      this.picking ??= this.face.pickColumns().then(() => { this.layout = null; });
      await this.picking;
      if (!this.root.isConnected) return;
    }
    this.layout ??= { ch: this.face.height };
    const { ch } = this.layout;
    const total = this.count;
    this.countEl.textContent = this.hooks.countText?.(total) ?? tr('{0} 行', [total]);
    if (!total) { this.inner.style.height = ''; this.inner.replaceChildren(el('div.form-empty.muted', tr('行がありません'))); return; }
    this.inner.style.height = `${total * ch}px`;
    // 見えている行（＋上下に1画面ぶん）
    const top = this.list.scrollTop, h = this.list.clientHeight;
    const r1 = Math.min(total - 1, Math.floor((top + 2 * h) / ch));
    const r0 = Math.min(r1, Math.max(0, Math.floor((top - h) / ch)));
    if (!g.cachedRows(r0, r1)) {
      const token = (this.token = (this.token || 0) + 1);
      await g.rowsBetween(r0, r1);
      if (token !== this.token || !this.root.isConnected) return;
    }
    const used = new Set();
    const cards = [];
    for (let r = r0; r <= r1; r++) cards.push(this.card(r, { top: `${r * ch}px`, height: `${ch}px` }, used));
    this.inner.replaceChildren(...cards);
    // 描かなくなったカードの画像を解放する
    this.face.release(used);
  }

  card(r, style, used) {
    const g = this.grid, on = r === g.cur.r && !g.none;
    const card = el('button.g-card', { style, class: on ? 'on' : '', dataset: { r }, on: { click: () => this.open(r) } });
    this.face.fill(card, r, used);
    return card;
  }

  /**
   * 行 r へ移る前に未保存の確認をする。移る先の行の今の位置（保存で並びが変わったらキーで探し直す）を返し、移らないなら null。
   * 押した行が一覧から外れたときも null（今のカードのまま）。
   */
  async confirmMove(r) {
    const g = this.grid;
    // 何も選んでいないとき（カードが一覧に出ていない行を出しているとき）は、同じ位置の行でも移る
    if ((r === g.cur.r && !g.none) || !this.hooks.beforeMove) return r;
    const key = r === g.newRowIndex ? null : g.rowAt(r)?.key ?? null;
    if (!(await this.hooks.beforeMove())) return null;
    if (key == null) return r;
    return g.rowOfKey(key);
  }

  async open(r) {
    const g = this.grid;
    r = await this.confirmMove(r);
    if (r == null) return;
    if (r === g.newRowIndex) g.openDraft();
    g.moveTo(r, g.rowCol);
    this.hooks.onOpen?.(r);
  }

  /** 選んだ行が見えるようにスクロールする */
  reveal(r = this.grid.cur.r) {
    if (!this.layout) return;
    const { ch } = this.layout;
    const y = r * ch;
    const s = this.list;
    if (y < s.scrollTop) s.scrollTop = y;
    else if (y + ch > s.scrollTop + s.clientHeight) s.scrollTop = y + ch - s.clientHeight;
  }

  async onKey(e) {
    const g = this.grid;
    if (!this.layout || e.altKey || e.ctrlKey || e.metaKey) return;
    const max = g.rowCount - 1;
    const move = { ArrowUp: -1, ArrowDown: 1 }[e.key];
    if (move) {
      e.preventDefault();
      // 何も選んでいなければ、先頭の行から
      const r = await this.confirmMove(g.none ? 0 : Math.max(0, Math.min(max, g.cur.r + move)));
      if (r == null) return;
      g.moveTo(r, g.rowCol);
      this.reveal(r);
    } else if (e.key === 'Enter') { e.preventDefault(); this.open(g.cur.r); }
  }
}
