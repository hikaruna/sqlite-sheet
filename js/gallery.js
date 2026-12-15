// カードの一覧：シートの行をカードにして縦1列に並べる（左にサムネイル、題名・いくつかの列）
// 表（Grid）を裏で使う。行の読み込みは Grid のページをそのまま使い、選んだ行は grid.cur.r。
// 見えている分のカードだけを描く。上のバー（スマホでは右下の丸いボタン）から行を足す
import { t as tr } from './i18n.js';
import { el, fmtBytes, icon } from './ui.js';
import { sniff, previewable, imageUrl } from './blob.js';
import { NULL_LABEL, cellText, rowTitle } from './grid.js';

const THUMB = 64;    // サムネイルの一辺
const SAMPLE = 50;   // サムネイルの列を決めるために見る行の数
const BAND = 36;     // グループの帯の高さ

// カードの見た目：sub は題名の下に出す列の数
const DESIGNS = {
  full: { sub: 2 },   // サムネイル・題名・その下の列（カードの一覧）
  compact: { sub: 0 }, // サムネイルと題名だけ（カードの関連）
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
    const title = cols.findIndex((col) => col.name === this.opts.labelColumn);
    this.pick = { thumb, title, sub: usable.filter((c) => c !== title).slice(0, this.design.sub) };
  }

  /** カードの高さ */
  get height() {
    const text = 12 + 22 + this.pick.sub.length * 20 + 12;
    return Math.max(text, this.pick.thumb >= 0 ? THUMB + 20 : 0);
  }

  /** card に r 行目の中身を入れる。出した BLOB は used に足す */
  fill(card, r, used) {
    const g = this.grid, row = g.rowAt(r), { thumb, title, sub } = this.pick;
    if (!row) return;
    if (thumb >= 0) card.append(el('div.g-thumb', this.thumb(row, r, thumb, used)));
    card.append(el('div.g-body',
      el('div.g-title', rowTitle(row, title) ?? ''),
      sub.map((c) => el('div.g-sub', el('span.g-key', g.cols[c].name), el('span.g-val', cellText(row, c))))));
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
  /** hooks: { beforeMove(): 別の行へ移ってよいか（カードの未保存の確認）, onOpen(r): カードを開く（新しい行は newRowIndex）, onAdd(anchor): 追加の代わりの動き（null なら追加を出さない）, addButton: 追加のボタンの言葉 { label, title, icon }, labelColumn: 題名にする列の名前（シートのラベル列。無ければ題名なし。ラベルが式なら行の title を出す）。カードの中身の指定（CardFace の opts：design・hideColumns・onRef）も hooks で渡す } */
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

  /**
   * グループの帯：グループにしていれば { starts: 各グループの先頭の行, runs: [{ n, keys }] }。
   * 並びは表のグループの順（grid.groupStats）。行の数が合わない（読み込みの途中など）ときは帯を出さない
   */
  bands() {
    const st = this.grid.groupStats;
    if (!st) return null;
    if (this.bandCache?.st === st && this.bandCache.total === this.count) return this.bandCache.b;
    const runs = [...st.values()], starts = [];
    let r = 0;
    for (const x of runs) { starts.push(r); r += x.n; }
    const b = r === this.count ? { starts, runs } : null;
    this.bandCache = { st, total: this.count, b };
    return b;
  }

  /** 行 r の前にある帯の数（その行のグループの帯も含む） */
  bandsUpTo(r) {
    const b = this.bands();
    if (!b) return 0;
    let lo = 0, hi = b.starts.length; // starts[i] <= r となる i の数
    while (lo < hi) { const m = (lo + hi) >> 1; if (b.starts[m] <= r) lo = m + 1; else hi = m; }
    return lo;
  }

  /** 行 r のカードの上端 */
  rowY(r) { return r * this.layout.ch + this.bandsUpTo(r) * BAND; }

  /** 上から y の位置にある行（帯の上なら、その帯のグループの先頭の行） */
  rowAtY(y) {
    let lo = 0, hi = this.count - 1;
    while (lo < hi) { const m = (lo + hi + 1) >> 1; if (this.rowY(m) <= y) lo = m; else hi = m - 1; }
    return lo;
  }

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
    this.countEl.textContent = tr('{0} 行', [total]);
    if (!total) { this.inner.style.height = ''; this.inner.replaceChildren(el('div.form-empty.muted', tr('行がありません'))); return; }
    const b = this.bands();
    this.inner.style.height = `${total * ch + (b ? b.starts.length * BAND : 0)}px`;
    // 見えている行（＋上下に1画面ぶん）
    const top = this.list.scrollTop, h = this.list.clientHeight;
    const r0 = this.rowAtY(Math.max(0, top - h));
    const r1 = this.rowAtY(top + 2 * h);
    if (!g.cachedRows(r0, r1)) {
      const token = (this.token = (this.token || 0) + 1);
      await g.rowsBetween(r0, r1);
      if (token !== this.token || !this.root.isConnected) return;
    }
    const used = new Set();
    const cards = [];
    // 見えている範囲で始まるグループの帯（押しても何もしない、ただの区切り）
    if (b) {
      for (let i = Math.max(0, this.bandsUpTo(r0) - 1); i < b.starts.length && b.starts[i] <= r1; i++) {
        cards.push(this.band(b.runs[i], { top: `${b.starts[i] * ch + i * BAND}px`, height: `${BAND}px` }));
      }
    }
    for (let r = r0; r <= r1; r++) {
      const style = { top: `${this.rowY(r)}px`, height: `${ch}px` };
      cards.push(this.card(r, style, used));
    }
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

  /** グループの帯：キーの値を「 / 」でつなぎ、横に行数 */
  band(run, style) {
    const parts = [];
    run.keys.forEach((v, i) => {
      if (i) parts.push(el('span.g-band-sep', '/'));
      parts.push(v == null ? el('span.g-null', NULL_LABEL) : el('span.g-band-val', v instanceof Uint8Array ? `${sniff(v).label} ${fmtBytes(v.length)}` : String(v)));
    });
    return el('div.g-band', { style }, ...parts, el('span.g-band-n', String(run.n)));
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
    const y = this.rowY(r);
    const s = this.list;
    // グループの先頭の行なら、帯も見えるところまで
    const b = this.bands(), top = b && b.starts[this.bandsUpTo(r) - 1] === r ? y - BAND : y;
    if (top < s.scrollTop) s.scrollTop = top;
    else if (y + ch > s.scrollTop + s.clientHeight) s.scrollTop = y + ch - s.clientHeight;
  }

  async onKey(e) {
    const g = this.grid;
    if (!this.layout || e.altKey || e.ctrlKey || e.metaKey) return;
    const max = g.rowCount - 1;
    const move = { ArrowUp: -1, ArrowDown: 1 }[e.key];
    if (move) {
      e.preventDefault();
      const r = await this.confirmMove(Math.max(0, Math.min(max, g.cur.r + move)));
      if (r == null) return;
      g.moveTo(r, g.rowCol);
      this.reveal(r);
    } else if (e.key === 'Enter') { e.preventDefault(); this.open(g.cur.r); }
  }
}
