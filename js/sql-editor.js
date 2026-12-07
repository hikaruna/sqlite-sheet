// SQL コンソールの入力欄（CodeMirror 6）。キーワード・関数・表名・列名の補完、オートインデント、色分け。
// 部品の読む先は index.html の import map で決めている（部品どうしが同じ1つの state・view を使うため）
import { EditorState, Compartment, Prec } from '@codemirror/state';
import { EditorView, keymap, placeholder, drawSelection } from '@codemirror/view';
import { defaultKeymap, history, historyKeymap, indentWithTab } from '@codemirror/commands';
import { indentOnInput, indentUnit, bracketMatching, syntaxHighlighting, HighlightStyle } from '@codemirror/language';
import { autocompletion, closeBrackets, closeBracketsKeymap, completionKeymap, acceptCompletion } from '@codemirror/autocomplete';
import { sql, SQLite } from '@codemirror/lang-sql';
import { tags as t } from '@lezer/highlight';

// 色はアプリの変数から取るので、ダークモードにもそのまま合う
const highlight = HighlightStyle.define([
  { tag: t.keyword, color: 'var(--accent)', fontWeight: '600' },
  { tag: [t.string, t.special(t.string)], color: 'var(--warn)' },
  { tag: [t.number, t.bool, t.null], color: 'var(--fk)' },
  { tag: [t.comment, t.lineComment, t.blockComment], color: 'var(--text-3)', fontStyle: 'italic' },
  { tag: [t.operator, t.punctuation, t.paren, t.bracket], color: 'var(--text-2)' },
  { tag: t.typeName, color: 'var(--fk)' },
]);

const theme = EditorView.theme({
  '&': { height: '100%', background: 'var(--surface)', color: 'var(--text)' },
  '&.cm-focused': { outline: 'none' },
  '.cm-scroller': { font: 'inherit', lineHeight: '1.6', overflow: 'auto' },
  '.cm-content': { padding: '10px 0', caretColor: 'var(--text)' },
  '.cm-line': { padding: '0 14px' },
  '.cm-cursor': { borderLeftColor: 'var(--text)' },
  '&.cm-focused .cm-selectionBackground, .cm-selectionBackground, ::selection': { background: 'var(--sel) !important' },
  '.cm-placeholder': { color: 'var(--text-3)' },
  '&.cm-focused .cm-matchingBracket': { background: 'var(--accent-soft)', outline: '1px solid var(--accent-line)' },
  '.cm-tooltip': { background: 'var(--surface)', border: '1px solid var(--line-strong)', borderRadius: '6px', boxShadow: 'var(--shadow)', overflow: 'hidden' },
  '.cm-tooltip-autocomplete > ul': { font: '13px var(--mono)', maxHeight: '14em' },
  '.cm-tooltip-autocomplete > ul > li': { padding: '2px 10px 2px 6px !important' },
  '.cm-tooltip-autocomplete > ul > li[aria-selected]': { background: 'var(--accent)', color: 'var(--surface)' },
  '.cm-completionDetail': { color: 'var(--text-3)', fontStyle: 'normal', marginLeft: '8px' },
  '.cm-completionIcon': { opacity: '.6' },
});

/**
 * 入力欄を作る。
 * onRun(): 実行（Ctrl/⌘+Enter）。onHistory(dir): 履歴の前後（-1 古い / +1 新しい）の文を返す（なければ undefined）
 */
export function createSqlEditor(parent, { placeholder: ph, onRun, onHistory }) {
  const lang = new Compartment();
  const langOf = (schema) => sql({ dialect: SQLite, schema, upperCaseKeywords: true });
  const view = new EditorView({
    parent,
    state: EditorState.create({
      extensions: [
        Prec.highest(keymap.of([
          { key: 'Mod-Enter', run: () => { onRun(); return true; } },
          { key: 'Mod-ArrowUp', run: () => { recall(-1); return true; } },
          { key: 'Mod-ArrowDown', run: () => { recall(1); return true; } },
        ])),
        history(),
        drawSelection(),
        indentUnit.of('  '),
        EditorState.tabSize.of(2),
        indentOnInput(),
        bracketMatching(),
        closeBrackets(),
        autocompletion({ icons: true }),
        syntaxHighlighting(highlight),
        EditorView.lineWrapping,
        EditorView.contentAttributes.of({ spellcheck: 'false', autocapitalize: 'off', autocorrect: 'off', 'aria-label': 'SQL' }),
        placeholder(ph),
        // Tab：補完の候補が出ていれば選ぶ。出ていなければ字下げ
        keymap.of([{ key: 'Tab', run: acceptCompletion }, ...closeBracketsKeymap, ...completionKeymap, ...historyKeymap, ...defaultKeymap, indentWithTab]),
        lang.of(langOf({})),
        theme,
      ],
    }),
  });

  function recall(dir) {
    const text = onHistory(dir);
    if (text !== undefined) setValue(text);
  }
  function getValue() { return view.state.doc.toString(); }
  function setValue(text) {
    view.dispatch({ changes: { from: 0, to: view.state.doc.length, insert: text }, selection: { anchor: text.length } });
  }

  return {
    view,
    getValue,
    setValue,
    /** 選んでいる範囲の文（なければ空） */
    getSelection() { const r = view.state.selection.main; return view.state.sliceDoc(r.from, r.to); },
    focus() { view.focus(); },
    /** 補完に使う表と列。{ 表名: [列名, …] } */
    setSchema(schema) { view.dispatch({ effects: lang.reconfigure(langOf(schema)) }); },
  };
}
