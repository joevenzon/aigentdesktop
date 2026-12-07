import MarkdownIt from 'markdown-it';
import { safeLinkUrl } from '../src/links';
import { fileLinkDestination, findFileReferences, inlineFileReference } from '../src/file-links';

const markdown = new MarkdownIt({ html: false, breaks: true, linkify: false, typographer: false });
markdown.validateLink = url => !!safeLinkUrl(url) || !!fileLinkDestination(url);
const escape = value => markdown.utils.escapeHtml(value);
function fileAnchor(reference, label) {
  return `<a href="#" class="file-link" data-file-path="${escape(reference.path)}"${reference.line === undefined ? '' : ` data-file-line="${reference.line}"`}${reference.column === undefined ? '' : ` data-file-column="${reference.column}"`} title="Open ${escape(reference.path)}${reference.line === undefined ? '' : `:${reference.line}`}">${label}</a>`;
}
function linkText(text) {
  let cursor = 0, html = '';
  for (const match of findFileReferences(text)) {
    html += escape(text.slice(cursor, match.start)) + fileAnchor(match.reference, escape(text.slice(match.start, match.end)));
    cursor = match.end;
  }
  return html + escape(text.slice(cursor));
}
markdown.core.ruler.after('inline', 'file_references', state => {
  for (const block of state.tokens) {
    if (block.type !== 'inline' || !block.children) continue;
    let linkDepth = 0;
    for (const token of block.children) {
      if (token.type === 'link_open') linkDepth++;
      if (!linkDepth && token.type === 'text') token.type = 'file_text';
      if (!linkDepth && token.type === 'code_inline') token.meta = { file: inlineFileReference(token.content) };
      if (token.type === 'link_close') linkDepth--;
    }
  }
});
markdown.renderer.rules.file_text = (tokens, index) => linkText(tokens[index].content);
markdown.renderer.rules.code_inline = (tokens, index) => {
  const token = tokens[index], code = `<code>${escape(token.content)}</code>`;
  return token.meta?.file ? fileAnchor(token.meta.file, code) : code;
};
markdown.renderer.rules.link_open = (tokens, index, options, _env, renderer) => {
  const reference = fileLinkDestination(tokens[index].attrGet('href'));
  if (reference) return fileAnchor(reference, '').replace('</a>', '');
  tokens[index].attrSet('rel', 'noopener noreferrer');
  return renderer.renderToken(tokens, index, options);
};
for (const rule of ['th_open', 'td_open']) {
  markdown.renderer.rules[rule] = (tokens, index, options, _env, renderer) => {
    const token = tokens[index];
    const alignment = token.attrGet('style')?.match(/^text-align:(left|center|right)$/)?.[1];
    if (alignment) {
      token.attrs = token.attrs.filter(([name]) => name !== 'style');
      token.attrSet('class', `align-${alignment}`);
    }
    return renderer.renderToken(tokens, index, options);
  };
}
// Keep remote images accessible without fetching content or tracking pixels automatically.
markdown.renderer.rules.image = (tokens, index) => {
  const token = tokens[index];
  const url = safeLinkUrl(token.attrGet('src'));
  const label = markdown.utils.escapeHtml(token.content || 'Image');
  return url ? `<a href="${markdown.utils.escapeHtml(url)}" rel="noopener noreferrer">${label}</a>` : label;
};

// Bounded cache avoids parsing unchanged parts on every streamed turn update.
const rendered = new Map();
let cacheSize = 0;
function renderMarkdown(text) {
  if (rendered.has(text)) {
    const html = rendered.get(text); rendered.delete(text); rendered.set(text, html); return html;
  }
  const html = markdown.render(text), size = text.length + html.length;
  if (size <= 1000000) {
    while (rendered.size >= 64 || cacheSize + size > 1000000) {
      const [key, value] = rendered.entries().next().value;
      rendered.delete(key); cacheSize -= key.length + value.length;
    }
    rendered.set(text, html); cacheSize += size;
  }
  return html;
}

/** Keep user/tool text literal, formatting only file references (never raw HTML). */
export function fileTextElement(text, tag = 'div', className = '') {
  const node = document.createElement(tag); node.className = className;
  // Recognize explicit file-link labels without interpreting other Markdown.
  const links = /\[((?:\\.|[^\\[\]\r\n])*)\]\(<([^<>\r\n]+)>\)/g;
  let cursor = 0, html = '';
  for (const match of text.matchAll(links)) {
    const reference = fileLinkDestination(match[2]);
    if (!reference) continue;
    html += linkText(text.slice(cursor, match.index));
    const label = match[1].replace(/\\([\\`*_[\]<>&])/g, '$1');
    html += fileAnchor(reference, escape(label)); cursor = match.index + match[0].length;
  }
  node.innerHTML = html + linkText(text.slice(cursor));
  return node;
}

export function markdownElement(text) {
  const node = document.createElement('div');
  node.className = 'markdown';
  // Generated markup only; message text and file attributes are escaped.
  node.innerHTML = renderMarkdown(text);
  for (const table of node.querySelectorAll('table')) {
    const wrapper = document.createElement('div');
    wrapper.className = 'markdown-table'; wrapper.tabIndex = 0;
    wrapper.setAttribute('role', 'region'); wrapper.setAttribute('aria-label', 'Scrollable table');
    table.replaceWith(wrapper); wrapper.append(table);
  }
  return node;
}
