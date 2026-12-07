// SQL コンソール：任意の SQL を実行。GUI が発行した SQL も履歴に流れる
import { t as tr } from './i18n.js';
import { db, inline } from './db-client.js';
import { el, modKey, toast, choiceDialog } from './ui.js';
import { pushChanges, tableSummary } from './undo.js';
import { Grid } from './grid.js';
import { friendlyError } from './sources.js';

export class SqlConsole {
  /** trusted(): 開いている DB を信用しているか（結果の表で、凝った形式の画像を描くか） */
  constructor(host, { onSchemaMaybeChanged, onDataChanged, onDataRecorded, trusted }) {
    this.host = host;
    this.cb = { onSchemaMaybeChanged, onDataChanged, onDataRecorded, trusted };
    this.history = loadHistory();
    this.hIdx = -1;
    this.log = [];
    this.tab = 'result';
    this.unseen = 0; // 途中を読んでいる間に増えた記録の数
    db.onLog((entry) => {
      if (entry.source === 'console') return;
      this.log.push(entry);
      const dropped = this.log.length > LOG_LIMIT ? this.log.shift() : null;
      if (this.tab === 'log' && !host.hidden) this.appendLog(entry, !!dropped);
    });
    this.build();
  }

  build() {
    const ph = tr('SQL を入力（Ctrl+Enter で実行、Ctrl+↑↓ で履歴）\n例: CREATE INDEX … / CREATE VIEW … AS SELECT … / UPDATE … SET …');
    // まずは素の入力欄で使えるようにして、エディタ（CodeMirror）が読めたら差し替える。
    // エディタを読めない（初めて開いたのがオフラインだったなど）ときも、素の入力欄のまま使える
    const ta = el('textarea.console-ta.mono', { spellcheck: false, rows: 4, placeholder: ph, on: { keydown: (e) => this.onKey(e) } });
    this.input = el('div.console-input.mono', ta);
    this.editor = textareaEditor(ta);
    import('./sql-editor.js').then(({ createSqlEditor }) => {
      const text = this.editor.getValue();
      const focused = document.activeElement === ta;
      ta.remove();
      this.editor = createSqlEditor(this.input, { placeholder: ph, onRun: () => this.run(), onHistory: (dir) => this.historyStep(dir) });
      if (text) this.editor.setValue(text);
      if (this.schema) this.editor.setSchema(this.schema);
      if (focused) this.editor.focus();
    }, (e) => console.warn('[console] エディタを読めないので、素の入力欄で使います', e));
    this.status = el('span.console-status');
    this.out = el('div.console-out', { on: { scroll: () => { if (this.atBottom()) this.setUnseen(0); } } });
    this.tabsEl = el('div.console-tabs');
    this.host.append(
      el('div.console-resize', { on: { mousedown: (e) => this.startResize(e) } }),
      el('div.console-head',
        el('b', 'SQL'),
        this.tabsEl,
        el('span.grow'),
        this.status,
        el('button.btn.primary.sm', { on: { click: () => this.run() } }, tr('▶ 実行')),
        el('button.icon-btn', { title: tr('閉じる（Ctrl+`）'), on: { click: () => this.toggle(false) } }, '×')),
      el('div.console-body', this.input, this.out),
    );
    this.renderTabs();
  }

  startResize(e) {
    e.preventDefault();
    const startY = e.clientY, startH = this.host.offsetHeight;
    const move = (ev) => { this.host.style.height = Math.max(160, Math.min(innerHeight * 0.85, startH - (ev.clientY - startY))) + 'px'; };
    const up = () => { removeEventListener('mousemove', move); removeEventListener('mouseup', up); };
    addEventListener('mousemove', move); addEventListener('mouseup', up);
  }

  renderTabs() {
    this.tabsEl.replaceChildren(...[['result', tr('結果')], ['log', tr('実行履歴')]].map(([id, label]) =>
      el('button.ctab', { class: this.tab === id ? 'on' : '', on: { click: () => { this.tab = id; this.renderTabs(); this.renderOut(); } } }, label)));
  }

  toggle(force) {
    const show = force ?? this.host.hidden;
    this.host.hidden = !show;
    document.body.classList.toggle('console-open', show);
    if (show) { this.editor.focus(); this.renderOut(); }
    return show;
  }

  insert(text) {
    this.toggle(true);
    this.editor.setValue(text);
    this.editor.focus();
  }

  /** 補完に使う表・ビューと列を、開いている DB から読み直す（DB を開いたとき・スキーマが変わったとき） */
  async refreshSchema() {
    try {
      const { rows } = await db.query(`SELECT m.name, p.name FROM sqlite_schema m JOIN pragma_table_info(m.name) p
        WHERE m.type IN ('table', 'view') AND m.name NOT LIKE 'sqlite\\_%' ESCAPE '\\' ORDER BY m.name, p.cid`);
      const schema = {};
      for (const [t, c] of rows) (schema[t] ??= []).push(c);
      this.schema = schema;
      this.editor.setSchema(schema);
    } catch (e) { console.warn('[console] 補完の表を読めません', e); }
  }

  /** 入力の履歴をたどる。dir: -1 古い方へ / +1 新しい方へ。入れる文を返す（履歴がなければ undefined） */
  historyStep(dir) {
    if (!this.history.length) return undefined;
    this.hIdx = dir < 0 ? Math.min(this.history.length - 1, this.hIdx + 1) : Math.max(-1, this.hIdx - 1);
    return this.hIdx < 0 ? '' : this.history[this.history.length - 1 - this.hIdx];
  }

  /** 素の入力欄（エディタを読めないとき）のキー操作 */
  onKey(e) {
    const ta = e.currentTarget;
    if (modKey(e) && e.key === 'Enter') { e.preventDefault(); this.run(); return; }
    if (modKey(e) && (e.key === 'ArrowUp' || e.key === 'ArrowDown')) {
      e.preventDefault();
      const text = this.historyStep(e.key === 'ArrowUp' ? -1 : 1);
      if (text !== undefined) ta.value = text;
    }
    if (e.key === 'Tab') {
      e.preventDefault();
      ta.setRangeText('  ', ta.selectionStart, ta.selectionEnd, 'end');
    }
  }

  async run() {
    const sql = (this.editor.getSelection() || this.editor.getValue()).trim();
    if (!sql) return;
    this.history = this.history.filter((h) => h !== sql);
    this.history.push(sql);
    if (this.history.length > 100) this.history.shift();
    saveHistory(this.history);
    this.hIdx = -1;
    const t0 = performance.now();
    this.tab = 'result'; this.renderTabs();
    // 1文ずつ確かめながら実行する。表や列を変えるなど元に戻せない文の手前で止まるので、確認してから続ける
    let opts = { from: 0, confirmAt: -1, confirmAll: false };
    let last = null, error = null, schema = false, untrackable = false, cancelled = false;
    const changes = [];
    try {
      for (;;) {
        const r = await db.consoleRun(sql, opts);
        if (r.columns.length || !last) last = r;
        else last = { ...last, changes: r.changes };
        schema ||= r.schemaChanged; untrackable ||= r.untrackable;
        if (r.changeset) changes.push(r.changeset);
        if (r.error) { error = r.error; break; }
        if (!r.paused) break;
        const c = await choiceDialog({
          title: tr('元に戻せない操作です'),
          body: tr('次の文は表や列を変える・消すなどの操作で、元に戻せません。実行すると、これまでの「元に戻す」の記録も消えます。'),
          code: r.text,
          choices: [
            { label: tr('キャンセル'), value: null },
            { label: tr('残りも確認せずに実行'), value: 'all' },
            { label: tr('実行する'), value: 'one', danger: true },
          ],
        });
        if (!c) { cancelled = true; break; }
        opts = { from: r.at, confirmAt: r.at, confirmAll: c === 'all' };
      }
    } catch (e) { error = e.message; }
    const ms = (performance.now() - t0).toFixed(1);
    const item = { sql, source: 'console', at: new Date(), error: error ?? undefined };
    this.log.push(item);
    // 実行した分の後始末：元に戻せない文を実行したら記録を消し、データの変更だけなら1操作として積む
    if (schema) this.cb.onSchemaMaybeChanged();
    else if (untrackable) this.cb.onDataChanged();
    else if (changes.length) {
      const short = sql.replace(/\s+/g, ' ').slice(0, 40) + (sql.length > 40 ? '…' : '');
      const entry = pushChanges(tr('SQL コンソールの実行（{0}、{1}）', [short, tableSummary(changes.length === 1 ? changes[0].tables : mergeTables(changes))]), null, { changes }, {
        onUndo: () => { item.undone = true; this.refreshLog(); },
        onRedo: () => { item.undone = false; this.refreshLog(); },
      });
      if (entry) this.cb.onDataRecorded?.();
    }
    if (error) {
      this.lastResult = null;
      this.status.textContent = '';
      this.out.replaceChildren(el('div.console-error', friendlyError(error), error !== friendlyError(error) ? el('div.muted.mono', error) : null));
      return;
    }
    this.lastResult = last;
    this.status.textContent = cancelled
      ? tr('途中で止めました（{0} ms）', [ms])
      : last.columns.length ? tr('{0} 行（{1} ms）', [last.rows.length, ms]) : tr('完了：{0} 行に影響（{1} ms）', [last.changes, ms]);
    this.status.className = 'console-status ok';
    this.renderOut();
  }

  /** 実行履歴を開いていれば描き直す（「元に戻しました」の印のため） */
  refreshLog() { if (this.tab === 'log' && !this.host.hidden) this.renderOut(); }

  renderOut() {
    if (this.tab === 'log') {
      // 古い順に下へ積む（ターミナルと同じ向き）。開いたときは最新が見える一番下から
      this.logList = el('div.log-list', this.log.map((it) => this.logItem(it)));
      this.jumpBtn = el('button.log-jump', { hidden: true, on: { click: () => this.scrollToBottom() } });
      this.out.replaceChildren(this.log.length ? this.logList : el('p.muted.pad', tr('まだ何も実行していません。GUI で行った操作の SQL もここに記録されます。')),
        el('div.log-jump-wrap', this.jumpBtn));
      this.setUnseen(0);
      this.scrollToBottom();
      return;
    }
    this.logList = this.jumpBtn = null;
    const r = this.lastResult;
    if (!r) { if (!this.out.querySelector('.console-error')) this.out.replaceChildren(el('p.muted.pad', tr('結果はここに表示されます。'))); return; }
    if (!r.columns.length) { this.out.replaceChildren(el('p.muted.pad', tr('実行しました。'))); return; }
    const host = el('div.console-grid');
    this.out.replaceChildren(host);
    const rows = r.rows;
    const g = new Grid(host, {
      columns: r.columns.map((name, i) => ({ name, align: rows.slice(0, 50).every((row) => row[i] == null || typeof row[i] === 'number') ? 'right' : 'left' })),
      editable: false,
      widthKey: 'console',
      count: async () => rows.length,
      fetch: async (o, l) => rows.slice(o, o + l).map((values) => ({ values })),
    }, { onInfo: (m) => toast(m), onError: (e) => toast(e.message, 'error'), trusted: this.cb.trusted });
    g.reload();
  }

  logItem(it) {
    return el('div.log-item', {
      class: [it.error ? 'err' : '', it.undone ? 'undone' : ''].join(' ').trim(),
      title: tr('クリックで入力欄にコピー'),
      on: { click: () => { this.editor.setValue(inline(it.sql, it.bind)); this.editor.focus(); } },
    },
    el('span.log-src', { gui: 'GUI', console: 'SQL', undo: tr('元に戻す'), redo: tr('やり直し') }[it.source] || it.source),
    el('span.log-time', it.at.toLocaleTimeString()),
    el('code.log-sql', inline(it.sql, it.bind)),
    it.undone ? el('span.log-undone', tr('元に戻しました')) : null,
    it.error ? el('div.log-err', friendlyError(it.error)) : null);
  }

  /** 実行履歴の末尾に1件足す。下端にいれば追いかけ、途中を読んでいれば位置を保って新着を知らせる */
  appendLog(entry, dropFirst) {
    if (!this.logList?.isConnected) { this.renderOut(); return; }
    const follow = this.atBottom();
    if (dropFirst && this.logList.firstChild) {
      const first = this.logList.firstChild;
      const h = first.offsetHeight;
      first.remove();
      if (!follow) this.out.scrollTop -= h; // 上が消えた分だけ戻して、読んでいる行を動かさない
    }
    this.logList.append(this.logItem(entry));
    if (follow) this.scrollToBottom();
    else this.setUnseen(this.unseen + 1);
  }

  atBottom() { const o = this.out; return o.scrollHeight - o.scrollTop - o.clientHeight < 8; }

  scrollToBottom() { this.out.scrollTop = this.out.scrollHeight; this.setUnseen(0); }

  setUnseen(n) {
    this.unseen = n;
    if (!this.jumpBtn) return;
    this.jumpBtn.hidden = !n;
    this.jumpBtn.textContent = tr('↓ 新しい記録 {0} 件', [n]);
  }
}

const LOG_LIMIT = 500;

/** 素の入力欄を、エディタと同じ形で扱う */
function textareaEditor(ta) {
  return {
    getValue: () => ta.value,
    setValue: (text) => { ta.value = text; },
    getSelection: () => ta.value.slice(ta.selectionStart, ta.selectionEnd),
    focus: () => ta.focus(),
    setSchema: () => {},
  };
}

function loadHistory() { try { return JSON.parse(localStorage.getItem('sql-history') || '[]'); } catch { return []; } }
function saveHistory(h) { try { localStorage.setItem('sql-history', JSON.stringify(h)); } catch { /* 無視 */ } }

/** 複数の記録の、表ごとの件数を足し合わせる */
function mergeTables(list) {
  const out = {};
  for (const c of list) for (const [t, n] of Object.entries(c.tables)) {
    const m = (out[t] ??= { insert: 0, delete: 0, update: 0 });
    m.insert += n.insert; m.delete += n.delete; m.update += n.update;
  }
  return out;
}
