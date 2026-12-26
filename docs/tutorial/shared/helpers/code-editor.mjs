// SPDX-License-Identifier: MIT
/**
 * Lean SOTA browser code editor built on CodeMirror 6.
 *
 * Pre-bundled into `@tendriller/kit/helpers/code-editor` as a self-contained zero-dependency
 * ESM module (no Web Workers, ~60 KiB gzipped) with TypeScript/JSX, Markdown, and SQL syntax
 * highlighting, line numbers, active-line highlight, bracket matching, auto-indent, undo/redo,
 * built-in Cmd/Ctrl+F search, and Cmd/Ctrl+S save callback.
 */

import { Compartment, EditorState } from '@codemirror/state';
import {
  EditorView,
  drawSelection,
  dropCursor,
  highlightActiveLine,
  highlightActiveLineGutter,
  highlightSpecialChars,
  keymap,
  lineNumbers,
  rectangularSelection,
} from '@codemirror/view';
import { defaultKeymap, history, historyKeymap, indentWithTab } from '@codemirror/commands';
import {
  HighlightStyle,
  bracketMatching,
  defaultHighlightStyle,
  foldGutter,
  foldKeymap,
  indentOnInput,
  syntaxHighlighting,
} from '@codemirror/language';
import { closeBrackets, closeBracketsKeymap } from '@codemirror/autocomplete';
import { highlightSelectionMatches, searchKeymap } from '@codemirror/search';
import { javascript } from '@codemirror/lang-javascript';
import { markdown } from '@codemirror/lang-markdown';
import { sql } from '@codemirror/lang-sql';
import { tags as t } from '@lezer/highlight';

const tendrillerTheme = EditorView.theme({
  '&': {
    color: '#f3efe4',
    backgroundColor: '#08100d',
    fontSize: '12.5px',
    fontFamily: 'ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, monospace',
    height: '100%',
    minHeight: '140px',
    borderRadius: '8px',
    border: '1px solid rgba(110, 211, 159, 0.16)',
    overflow: 'hidden',
  },
  '&.cm-focused': {
    outline: 'none',
    borderColor: 'rgba(110, 211, 159, 0.48)',
  },
  '.cm-scroller': {
    overflow: 'auto',
    lineHeight: '1.52',
    fontFamily: 'inherit',
  },
  '.cm-content': {
    caretColor: '#6ed39f',
    padding: '8px 0',
  },
  '.cm-cursor, .cm-dropCursor': {
    borderLeftColor: '#6ed39f',
    borderLeftWidth: '2px',
  },
  '&.cm-focused > .cm-scroller > .cm-selectionLayer .cm-selectionBackground, .cm-selectionBackground, .cm-content ::selection': {
    backgroundColor: 'rgba(110, 211, 159, 0.22)',
  },
  '.cm-panels': {
    backgroundColor: '#111c17',
    color: '#f3efe4',
    borderColor: 'rgba(110, 211, 159, 0.16)',
  },
  '.cm-panels.cm-panels-top': { borderBottom: '1px solid rgba(110, 211, 159, 0.16)' },
  '.cm-panels.cm-panels-bottom': { borderTop: '1px solid rgba(110, 211, 159, 0.16)' },
  '.cm-searchMatch': {
    backgroundColor: 'rgba(243, 181, 68, 0.25)',
    outline: '1px solid rgba(243, 181, 68, 0.5)',
  },
  '.cm-searchMatch.cm-searchMatch-selected': {
    backgroundColor: 'rgba(243, 181, 68, 0.42)',
  },
  '.cm-activeLine': {
    backgroundColor: 'rgba(110, 211, 159, 0.06)',
  },
  '.cm-activeLineGutter': {
    backgroundColor: 'rgba(110, 211, 159, 0.1)',
    color: '#6ed39f',
  },
  '.cm-gutters': {
    backgroundColor: '#0c1612',
    color: '#5a7266',
    border: 'none',
    borderRight: '1px solid rgba(110, 211, 159, 0.12)',
    userSelect: 'none',
  },
  '.cm-lineNumbers .cm-gutterElement': {
    padding: '0 8px 0 10px',
    minWidth: '30px',
  },
  '.cm-foldGutter .cm-gutterElement': {
    padding: '0 4px 0 0',
  },
  '.cm-matchingBracket, .cm-nonmatchingBracket': {
    backgroundColor: 'rgba(110, 211, 159, 0.22)',
    outline: '1px solid rgba(110, 211, 159, 0.45)',
    borderRadius: '2px',
  },
}, { dark: true });

const tendrillerHighlight = HighlightStyle.define([
  { tag: [t.keyword, t.modifier, t.operatorKeyword], color: '#f07b4d', fontWeight: '600' },
  { tag: [t.name, t.deleted, t.character, t.macroName], color: '#f3efe4' },
  { tag: [t.function(t.variableName), t.function(t.propertyName), t.labelName], color: '#f3b544' },
  { tag: [t.color, t.constant(t.name), t.standard(t.name)], color: '#38bdf8' },
  { tag: [t.definition(t.name), t.separator], color: '#e2e8f0' },
  { tag: [t.typeName, t.className, t.changed, t.annotation, t.self, t.namespace], color: '#fbbf24' },
  { tag: [t.number, t.bool, t.null, t.atom], color: '#c084fc' },
  { tag: [t.operator, t.punctuation, t.bracket], color: '#9eb5aa' },
  { tag: [t.meta, t.comment], color: '#6e867a', fontStyle: 'italic' },
  { tag: t.strong, fontWeight: '700', color: '#fff' },
  { tag: t.emphasis, fontStyle: 'italic' },
  { tag: t.heading, fontWeight: '700', color: '#6ed39f' },
  { tag: [t.link, t.url], color: '#38bdf8', textDecoration: 'underline' },
  { tag: [t.string, t.special(t.string), t.regexp], color: '#6ed39f' },
  { tag: [t.propertyName, t.attributeName], color: '#7dd3fc' },
  { tag: [t.tagName], color: '#f07b4d' },
  { tag: t.invalid, color: '#fb7185' },
]);

const tendrillerLightTheme = EditorView.theme({
  '&': {
    color: '#17251f',
    backgroundColor: '#fcfaf3',
    fontSize: '12.5px',
    fontFamily: 'ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, monospace',
    height: '100%',
    minHeight: '140px',
    borderRadius: '8px',
    border: '1px solid rgba(22, 92, 67, 0.2)',
    overflow: 'hidden',
  },
  '&.cm-focused': {
    outline: 'none',
    borderColor: 'rgba(22, 92, 67, 0.55)',
  },
  '.cm-scroller': {
    overflow: 'auto',
    lineHeight: '1.52',
    fontFamily: 'inherit',
  },
  '.cm-content': {
    caretColor: '#165c43',
    padding: '8px 0',
  },
  '.cm-cursor, .cm-dropCursor': {
    borderLeftColor: '#165c43',
    borderLeftWidth: '2px',
  },
  '&.cm-focused > .cm-scroller > .cm-selectionLayer .cm-selectionBackground, .cm-selectionBackground, .cm-content ::selection': {
    backgroundColor: 'rgba(22, 92, 67, 0.18)',
  },
  '.cm-panels': {
    backgroundColor: '#f2ece0',
    color: '#17251f',
    borderColor: 'rgba(22, 92, 67, 0.18)',
  },
  '.cm-panels.cm-panels-top': { borderBottom: '1px solid rgba(22, 92, 67, 0.18)' },
  '.cm-panels.cm-panels-bottom': { borderTop: '1px solid rgba(22, 92, 67, 0.18)' },
  '.cm-searchMatch': {
    backgroundColor: 'rgba(243, 181, 68, 0.35)',
    outline: '1px solid rgba(180, 83, 9, 0.5)',
  },
  '.cm-searchMatch.cm-searchMatch-selected': {
    backgroundColor: 'rgba(243, 181, 68, 0.6)',
  },
  '.cm-activeLine': {
    backgroundColor: 'rgba(22, 92, 67, 0.055)',
  },
  '.cm-activeLineGutter': {
    backgroundColor: 'rgba(22, 92, 67, 0.1)',
    color: '#165c43',
  },
  '.cm-gutters': {
    backgroundColor: '#f3efe4',
    color: '#6b7e74',
    border: 'none',
    borderRight: '1px solid rgba(22, 92, 67, 0.14)',
    userSelect: 'none',
  },
  '.cm-lineNumbers .cm-gutterElement': {
    padding: '0 8px 0 10px',
    minWidth: '30px',
  },
  '.cm-foldGutter .cm-gutterElement': {
    padding: '0 4px 0 0',
  },
  '.cm-matchingBracket, .cm-nonmatchingBracket': {
    backgroundColor: 'rgba(22, 92, 67, 0.16)',
    outline: '1px solid rgba(22, 92, 67, 0.45)',
    borderRadius: '2px',
  },
}, { dark: false });

const tendrillerLightHighlight = HighlightStyle.define([
  { tag: [t.keyword, t.modifier, t.operatorKeyword], color: '#c2410c', fontWeight: '600' },
  { tag: [t.name, t.deleted, t.character, t.macroName], color: '#17251f' },
  { tag: [t.function(t.variableName), t.function(t.propertyName), t.labelName], color: '#9a5b00' },
  { tag: [t.color, t.constant(t.name), t.standard(t.name)], color: '#0369a1' },
  { tag: [t.definition(t.name), t.separator], color: '#1e293b' },
  { tag: [t.typeName, t.className, t.changed, t.annotation, t.self, t.namespace], color: '#b45309' },
  { tag: [t.number, t.bool, t.null, t.atom], color: '#7e22ce' },
  { tag: [t.operator, t.punctuation, t.bracket], color: '#4e6258' },
  { tag: [t.meta, t.comment], color: '#6b7e74', fontStyle: 'italic' },
  { tag: t.strong, fontWeight: '700', color: '#0f172a' },
  { tag: t.emphasis, fontStyle: 'italic' },
  { tag: t.heading, fontWeight: '700', color: '#165c43' },
  { tag: [t.link, t.url], color: '#0369a1', textDecoration: 'underline' },
  { tag: [t.string, t.special(t.string), t.regexp], color: '#15803d' },
  { tag: [t.propertyName, t.attributeName], color: '#0e7490' },
  { tag: [t.tagName], color: '#c2410c' },
  { tag: t.invalid, color: '#be123c' },
]);

/** @param {Document | null | undefined} doc */
function themeExtensionsFor(doc) {
  const light = doc?.documentElement?.dataset?.theme === 'light';
  return light
    ? [tendrillerLightTheme, syntaxHighlighting(tendrillerLightHighlight, { fallback: true })]
    : [tendrillerTheme, syntaxHighlighting(tendrillerHighlight, { fallback: true })];
}

/**
 * The CodeMirror view behind an editor, as far as callers use it. The kit bundles CodeMirror, so
 * its types are not named here.
 * @typedef {object} EditorSurface
 * @property {{ readonly doc: { readonly length: number, toString(): string } }} state
 * @property {HTMLElement} dom
 * @property {HTMLElement} contentDOM
 * @property {() => void} focus
 */
/** A CodeMirror extension, opaque to callers. @typedef {{ readonly extension?: unknown } | readonly unknown[]} EditorExtension */
/**
 * @typedef {object} CodeEditor
 * @property {EditorSurface} view
 * @property {() => string} getValue
 * @property {(next: string | null | undefined) => void} setValue
 * @property {(language: string | null | undefined) => void} setLanguage
 * @property {(readOnly: unknown) => void} setReadOnly
 * @property {(line: number, col?: number) => void} goToLine
 * @property {() => void} focus
 * @property {() => void} destroy
 */

/**
 * The CodeMirror language for a file path or an extension; none for an unknown one.
 * @param {string | null | undefined} [pathOrLang]
 * @returns {EditorExtension}
 */
export function languageFromPath(pathOrLang = 'tsx') {
  const s = String(pathOrLang ?? '').toLowerCase();
  const ext = s.includes('.') ? s.slice(s.lastIndexOf('.') + 1) : s;
  if (ext === 'ts') return javascript({ typescript: true, jsx: false });
  if (ext === 'tsx') return javascript({ typescript: true, jsx: true });
  if (ext === 'jsx') return javascript({ typescript: false, jsx: true });
  if (ext === 'js' || ext === 'mjs' || ext === 'cjs' || ext === 'json') return javascript({ typescript: false, jsx: false });
  if (ext === 'md' || ext === 'markdown' || ext === 'txt') return markdown();
  if (ext === 'sql') return sql();
  return [];
}

const extensionOf = (/** @type {string | null | undefined} */ pathOrLang) =>
  /** @type {import('@codemirror/state').Extension} */ (languageFromPath(pathOrLang));

/**
 * Mount a CodeMirror 6 editor inside `container`.
 * @param {Element} container
 * @param {object} [options]
 * @param {string | null} [options.value]
 * @param {string | null} [options.language] A file path or an extension.
 * @param {boolean} [options.readOnly]
 * @param {((value: string) => void) | null} [options.onChange]
 * @param {((value: string) => unknown) | null} [options.onSave] Bound to Mod-s.
 * @param {boolean} [options.lineWrapping]
 * @param {string} [options.label] The editor's accessible name.
 * @returns {CodeEditor}
 */
export function createCodeEditor(container, {
  value = '',
  language = 'tsx',
  readOnly = false,
  onChange = null,
  onSave = null,
  lineWrapping = false,
  label = 'Code editor',
} = {}) {
  const doc = container.ownerDocument ?? document;
  const langCompartment = new Compartment();
  const readOnlyCompartment = new Compartment();
  const themeCompartment = new Compartment();

  const saveBinding = onSave
    ? [{
        key: 'Mod-s',
        preventDefault: true,
        run: () => { void onSave(view.state.doc.toString()); return true; },
      }]
    : [];

  const extensions = [
    // A name for screen readers, and a Tab stop so the scrolling text can be reached by keyboard
    EditorView.contentAttributes.of({ 'aria-label': label, tabindex: '0' }),
    lineNumbers(),
    highlightActiveLineGutter(),
    highlightSpecialChars(),
    history(),
    foldGutter(),
    drawSelection(),
    dropCursor(),
    EditorState.allowMultipleSelections.of(true),
    indentOnInput(),
    themeCompartment.of(themeExtensionsFor(doc)),
    syntaxHighlighting(defaultHighlightStyle, { fallback: true }),
    bracketMatching(),
    closeBrackets(),
    rectangularSelection(),
    highlightActiveLine(),
    highlightSelectionMatches(),
    langCompartment.of(extensionOf(language)),
    readOnlyCompartment.of(EditorState.readOnly.of(Boolean(readOnly))),
    keymap.of([
      ...saveBinding,
      ...closeBracketsKeymap,
      ...defaultKeymap,
      ...searchKeymap,
      ...historyKeymap,
      ...foldKeymap,
      indentWithTab,
    ]),
    EditorView.updateListener.of(update => {
      if (update.docChanged && onChange) onChange(update.state.doc.toString());
    }),
    ...(lineWrapping ? [EditorView.lineWrapping] : []),
  ];

  container.replaceChildren();
  const view = new EditorView({
    state: EditorState.create({ doc: String(value ?? ''), extensions }),
    parent: container,
  });

  /** @type {MutationObserver | null} */
  let themeObserver = null;
  if (typeof MutationObserver !== 'undefined' && doc?.documentElement) {
    themeObserver = new MutationObserver(() => {
      view.dispatch({ effects: themeCompartment.reconfigure(themeExtensionsFor(doc)) });
    });
    themeObserver.observe(doc.documentElement, { attributes: true, attributeFilter: ['data-theme'] });
  }

  return {
    view,
    getValue: () => view.state.doc.toString(),
    /** @param {string | null | undefined} next */
    setValue(next) {
      const str = String(next ?? '');
      if (str === view.state.doc.toString()) return;
      view.dispatch({ changes: { from: 0, to: view.state.doc.length, insert: str } });
    },
    /** @param {string | null | undefined} nextLang */
    setLanguage(nextLang) {
      view.dispatch({ effects: langCompartment.reconfigure(extensionOf(nextLang)) });
    },
    /** @param {unknown} flag */
    setReadOnly(flag) {
      view.dispatch({ effects: readOnlyCompartment.reconfigure(EditorState.readOnly.of(Boolean(flag))) });
    },
    /** Jump cursor and scroll smoothly to 1-indexed line & column. */
    goToLine(line, col = 1) {
      const lineNo = Math.max(1, Math.min(view.state.doc.lines, Math.trunc(Number(line) || 1)));
      const info = view.state.doc.line(lineNo);
      const offset = Math.max(0, Math.min(info.length, Math.trunc((Number(col) || 1) - 1)));
      const pos = info.from + offset;
      view.dispatch({
        selection: { anchor: pos },
        effects: EditorView.scrollIntoView(pos, { y: 'center' }),
      });
      view.focus();
    },
    focus: () => view.focus(),
    destroy: () => { themeObserver?.disconnect(); view.destroy(); },
  };
}
