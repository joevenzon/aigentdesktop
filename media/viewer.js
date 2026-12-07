/*
 * Viewer pane: read-only Monaco views of workspace files, and diffs of changed files against the
 * chat's saved originals. The main process owns the tab list and file contents; this page renders
 * them and reports tab clicks and closes. Nothing here can change a file.
 */

// Monaco core and the features a read-only viewer uses. Language services are left out; the
// tokenizers give syntax colors without workers, and the editor worker computes diffs.
import * as monaco from 'monaco-editor/editor/editor.api.js';
import 'monaco-editor/features/codicon/register.js';
import 'monaco-editor/editor/browser/coreCommands.js';
import 'monaco-editor/editor/browser/widget/diffEditor/diffEditor.contribution.js';
import 'monaco-editor/editor/contrib/bracketMatching/browser/bracketMatching.js';
import 'monaco-editor/editor/contrib/clipboard/browser/clipboard.js';
import 'monaco-editor/editor/contrib/contextmenu/browser/contextmenu.js';
import 'monaco-editor/editor/contrib/diffEditorBreadcrumbs/browser/contribution.js';
import 'monaco-editor/features/find/register.js';
import 'monaco-editor/editor/contrib/folding/browser/folding.js';
import 'monaco-editor/editor/contrib/hover/browser/hoverContribution.js';
import 'monaco-editor/editor/contrib/lineSelection/browser/lineSelection.js';
import 'monaco-editor/editor/contrib/links/browser/links.js';
import 'monaco-editor/editor/contrib/multicursor/browser/multicursor.js';
import 'monaco-editor/editor/contrib/readOnlyMessage/browser/contribution.js';
import 'monaco-editor/editor/contrib/smartSelect/browser/smartSelect.js';
import 'monaco-editor/editor/contrib/stickyScroll/browser/stickyScrollContribution.js';
import 'monaco-editor/editor/contrib/tokenization/browser/tokenization.js';
import 'monaco-editor/editor/contrib/unicodeHighlighter/browser/unicodeHighlighter.js';
import 'monaco-editor/editor/contrib/wordHighlighter/browser/wordHighlighter.js';
import 'monaco-editor/editor/contrib/wordOperations/browser/wordOperations.js';
import 'monaco-editor/editor/standalone/browser/quickAccess/standaloneCommandsQuickAccess.js';
import 'monaco-editor/editor/standalone/browser/quickAccess/standaloneGotoLineQuickAccess.js';
import 'monaco-editor/editor/standalone/browser/quickAccess/standaloneHelpQuickAccess.js';
import 'monaco-editor/editor/common/standaloneStrings.js';
import 'monaco-editor/languages/definitions/register.all.js';
import { jsonDefaults } from 'monaco-editor/languages/features/json/register.js';

(() => {
  'use strict';
  const $ = id => document.getElementById(id);
  const api = window.aigentViewer;

  // Only the editor worker exists; it computes diffs off the page's thread.
  self.MonacoEnvironment = { getWorker: () => new Worker('../dist/viewer/editor.worker.js', { name: 'editor' }) };

  // JSON gets colors and nothing that needs a worker or reports problems in a file the user cannot edit.
  jsonDefaults.setDiagnosticsOptions({ validate: false });
  jsonDefaults.setModeConfiguration({ tokens: true });

  /** Follows the app's light or dark theme, which the page sees as its preferred color scheme. */
  const dark = window.matchMedia('(prefers-color-scheme: dark)');
  const applyTheme = () => monaco.editor.setTheme(dark.matches ? 'vs-dark' : 'vs');
  dark.addEventListener('change', applyTheme);

  // One editor of each kind; tabs swap their models in and out.
  const shared = {
    readOnly: true, domReadOnly: true, automaticLayout: true, theme: dark.matches ? 'vs-dark' : 'vs',
    fontFamily: getComputedStyle(document.documentElement).getPropertyValue('--editor-font-family').trim() || 'Consolas, monospace',
    fontSize: 13, scrollBeyondLastLine: false, renderWhitespace: 'selection', minimap: { enabled: true },
    unicodeHighlight: { ambiguousCharacters: true, invisibleCharacters: true }
  };
  const fileEditor = monaco.editor.create($('fileEditor'), { ...shared, renderLineHighlightOnlyWhenFocus: false });
  const diffEditor = monaco.editor.createDiffEditor($('diffEditor'), {
    ...shared, originalEditable: false, renderSideBySide: true, useInlineViewWhenSpaceIsLimited: true, ignoreTrimWhitespace: false
  });

  /**
   * Open tabs by ID. Each holds the message that last showed it, its Monaco models, the tab element,
   * and the scroll and cursor state to restore when the user returns to it.
   */
  const tabs = new Map();
  let activeId;

  /** Creates a model whose URI keeps the file name, so Monaco picks the language from its extension. */
  const createModel = (id, side, path, text) => {
    const name = path.split(/[\\/]/).at(-1) || 'file';
    return monaco.editor.createModel(text, undefined, monaco.Uri.from({ scheme: 'aigent-view', path: `/${id}/${side}/${name}` }));
  };

  /**
   * Moves the cursor to a 1-based line and column and scrolls it into the middle of the view.
   * Waits for the next frame, so a window that has just opened has its final size first.
   */
  const revealPosition = (editor, line, column) => {
    const model = editor.getModel();
    if (!model || !line) return;
    const lineNumber = Math.min(line, model.getLineCount());
    const position = { lineNumber, column: Math.min(column ?? 1, model.getLineMaxColumn(lineNumber)) };
    editor.setPosition(position);
    requestAnimationFrame(() => {
      editor.layout();
      if (editor.getModel() === model) editor.revealPositionInCenter(position);
    });
  };

  /** Scrolls a diff to its first change once the diff has been computed. */
  const revealFirstChange = () => {
    const listener = diffEditor.onDidUpdateDiff(() => {
      listener.dispose();
      const first = diffEditor.getLineChanges()?.[0];
      if (first) diffEditor.getModifiedEditor().revealLineInCenter(Math.max(1, first.modifiedStartLineNumber));
    });
  };

  /** Builds the tab element for one tab: its name, a diff marker, and a close button. */
  const createTabElement = id => {
    const element = document.createElement('div');
    element.className = 'tab'; element.setAttribute('role', 'tab'); element.tabIndex = 0;
    const name = document.createElement('span'); name.className = 'name';
    const kind = document.createElement('span'); kind.className = 'kind';
    const close = document.createElement('button');
    close.className = 'close'; close.type = 'button'; close.textContent = '×'; close.title = 'Close (Ctrl+W)';

    // Clicking selects the tab; the close button and a middle click close it.
    element.addEventListener('click', () => { activate(id); api.select(id); });
    element.addEventListener('keydown', event => { if (event.key === 'Enter' || event.key === ' ') { event.preventDefault(); activate(id); api.select(id); } });
    element.addEventListener('auxclick', event => { if (event.button === 1) api.close(id); });
    close.addEventListener('click', event => { event.stopPropagation(); api.close(id); });

    element.append(name, kind, close);
    $('tabs').append(element);
    return element;
  };

  /** Shows a tab's path, side labels, and notice above the editor. */
  const renderInfo = tab => {
    $('path').textContent = tab.message.path; $('path').title = tab.message.path;
    $('labels').hidden = tab.message.kind !== 'diff';
    $('notice').textContent = tab.message.notice || '';
    $('notice').hidden = !tab.message.notice;
  };

  /** Saves the active tab's scroll and cursor state before another tab replaces it. */
  const saveViewState = () => {
    const tab = tabs.get(activeId);
    if (!tab) return;
    tab.viewState = tab.message.kind === 'diff' ? diffEditor.saveViewState() : fileEditor.saveViewState();
  };

  /** Makes a tab the visible one, restoring where the user left it. */
  const activate = id => {
    const tab = tabs.get(id);
    if (!tab || id === activeId) return;
    saveViewState();
    activeId = id;

    // Mark the selected tab and keep it in view in the strip.
    for (const [otherId, other] of tabs) other.element.setAttribute('aria-selected', String(otherId === id));
    tab.element.scrollIntoView({ block: 'nearest', inline: 'nearest' });

    // Swap the right editor in and give it this tab's models.
    const diff = tab.message.kind === 'diff';
    $('fileEditor').hidden = diff; $('diffEditor').hidden = !diff;
    if (diff) diffEditor.setModel({ original: tab.original, modified: tab.model });
    else fileEditor.setModel(tab.model);
    const editor = diff ? diffEditor : fileEditor;
    if (tab.viewState) editor.restoreViewState(tab.viewState);
    renderInfo(tab);
    document.title = tab.message.title;
    editor.focus();
  };

  /** Opens a new tab or refreshes an existing one, then reveals the requested line or first change. */
  const show = message => {
    let tab = tabs.get(message.id);

    // A new tab gets its own models; an existing tab keeps them and takes the new text.
    if (!tab) {
      tab = { message, element: createTabElement(message.id), model: createModel(message.id, 'current', message.path, message.text) };
      if (message.kind === 'diff') tab.original = createModel(message.id, 'original', message.path, message.original ?? '');
      tabs.set(message.id, tab);
    } else {
      tab.message = message;
      if (tab.model.getValue() !== message.text) tab.model.setValue(message.text);
      if (tab.original && tab.original.getValue() !== (message.original ?? '')) tab.original.setValue(message.original ?? '');
    }

    // Label the tab; diffs carry a marker so they are not mistaken for the plain file.
    const [name, kind] = tab.element.children;
    name.textContent = message.kind === 'diff' ? message.path.split(/[\\/]/).at(-1) : message.title;
    kind.textContent = message.kind === 'diff' ? 'diff' : '';
    tab.element.title = `${message.title}\n${message.path}`;
    if (!message.activate) return;

    // Show the tab, then move to what the user asked for: a line, or a diff's first change.
    if (message.id === activeId) renderInfo(tab);
    activate(message.id);
    if (message.kind === 'diff') revealFirstChange();
    else revealPosition(fileEditor, message.line, message.column);
  };

  /** Replaces a tab's current text after the file changed on disk, keeping the user's place. */
  const update = message => {
    const tab = tabs.get(message.id);
    if (!tab) return;
    tab.message = { ...tab.message, text: message.text, notice: message.notice };
    if (tab.model.getValue() === message.text) { if (message.id === activeId) renderInfo(tab); return; }

    // setValue resets the view, so save the view first and restore it afterwards.
    const editor = tab.message.kind === 'diff' ? diffEditor : fileEditor;
    const viewState = message.id === activeId ? editor.saveViewState() : undefined;
    tab.model.setValue(message.text);
    if (viewState) editor.restoreViewState(viewState);
    if (message.id === activeId) renderInfo(tab);
  };

  /** Closes a tab and frees its models. The main process picks the next active tab. */
  const remove = id => {
    const tab = tabs.get(id);
    if (!tab) return;
    tabs.delete(id);
    tab.element.remove();

    // Detach the models from the editor before disposing them.
    if (id === activeId) {
      activeId = undefined;
      if (tab.original) diffEditor.setModel(null); else fileEditor.setModel(null);
    }
    tab.model.dispose();
    tab.original?.dispose();
  };

  // Messages from the main process, which owns the tab list.
  api.onMessage(message => {
    if (!message || typeof message !== 'object') return;
    if (message.type === 'show') show(message);
    else if (message.type === 'update') update(message);
    else if (message.type === 'select') activate(message.id);
    else if (message.type === 'remove') remove(message.id);
  });

  applyTheme();
  api.ready();
})();
