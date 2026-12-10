// A small markdown to HTML renderer for the SharePoint publish. Zero dependencies.
//
// Supported: headings, paragraphs, flat bullet and numbered lists, block quotes, fenced code
// blocks, horizontal rules, **bold**, *italic*, _italic_, ~~strikethrough~~, `inline code`
// and [links](url). Front matter is hidden from the body and shown as a small header.
//
// Everything is escaped first. Raw HTML in a note is shown as text, never run. A link is
// made only when its address is http(s) or relative; anything else (javascript:, data:,
// file:, //host, backslashes, control characters) stays plain text.
import { parseNote, firstHeading } from './notes.mjs';

export function escapeHtml(s) {
  return String(s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);
}

/**
 * The address when it is safe to use in href, else null. Safe means http(s), or relative with
 * no scheme in the first path segment. Protocol-relative (//host), backslashes, whitespace and
 * control characters are refused.
 */
export function safeHref(url) {
  const u = String(url);
  if (u === '' || /[\u0000- \u007f\\<>"']/.test(u)) return null;
  if (u.startsWith('//')) return null;
  const scheme = /^([A-Za-z][A-Za-z0-9+.-]*):/.exec(u);
  if (scheme) return /^https?$/i.test(scheme[1]) ? u : null;
  const first = u.split(/[/?#]/, 1)[0];
  return first.includes(':') ? null : u;
}

const NUL = '\u0000';

function emphasis(s) {
  return s
    .replace(/\*\*(?=\S)(.+?)(?<=\S)\*\*/g, '<strong>$1</strong>')
    .replace(/~~(?=\S)(.+?)(?<=\S)~~/g, '<del>$1</del>')
    .replace(/(?<![*\w])\*(?=[^\s*])(.+?)(?<=[^\s*])\*(?![*\w])/g, '<em>$1</em>')
    .replace(/(?<![_\w])_(?=[^\s_])(.+?)(?<=[^\s_])_(?![_\w])/g, '<em>$1</em>');
}

function inline(raw, { rewriteMdLinks, linkFilter }) {
  const stash = [];
  const keep = (html) => `${NUL}${stash.push(html) - 1}${NUL}`;
  let s = String(raw).replaceAll(NUL, '');
  s = s.replace(/`([^`\n]+)`/g, (_, code) => keep(`<code>${escapeHtml(code)}</code>`));
  s = escapeHtml(s);
  // Links work on escaped text, so their address and label can never carry markup.
  s = s.replace(/\[([^\]\n]+)\]\(([^)\s]+)\)/g, (whole, text, url) => {
    // Decide on the address as the browser will read it: entity-encoded schemes are refused.
    const decoded = url.replaceAll('&amp;', '&');
    if (/&#|&[A-Za-z0-9]+;/.test(decoded)) return whole;
    let href = safeHref(decoded) === null ? null : url;
    if (href === null) return whole;
    if (linkFilter && !linkFilter(decoded)) return emphasis(text);
    if (rewriteMdLinks && !/^https?:/i.test(href)) href = href.replace(/\.md(?=$|[?#])/i, '.html');
    const external = /^https?:/i.test(href);
    return keep(`<a href="${href}"${external ? ' rel="noopener noreferrer"' : ''}>${emphasis(text)}</a>`);
  });
  s = emphasis(s);
  // Placeholders may nest (a code span inside a link label), so restore until none are left.
  const back = new RegExp(`${NUL}(\\d+)${NUL}`, 'g');
  for (let i = 0; i < 5 && s.includes(NUL); i++) s = s.replace(back, (_, n) => stash[Number(n)]);
  return s;
}

const FENCE = /^\s{0,3}(```|~~~)/;
const HEADING = /^(#{1,6})\s+(.*?)\s*#*\s*$/;
const BULLET = /^\s*[-*+]\s+(.*)$/;
const NUMBERED = /^\s*\d{1,9}[.)]\s+(.*)$/;
const QUOTE = /^\s{0,3}>\s?(.*)$/;
const RULE = /^\s{0,3}([-*_])(\s*\1){2,}\s*$/;

const startsBlock = (l) => FENCE.test(l) || HEADING.test(l) || BULLET.test(l) || NUMBERED.test(l) || QUOTE.test(l) || RULE.test(l);

/** Render markdown (no front matter handling) to an HTML fragment. */
export function renderMarkdown(markdown, opts = {}) {
  const o = { rewriteMdLinks: opts.rewriteMdLinks === true, linkFilter: typeof opts.linkFilter === 'function' ? opts.linkFilter : null };
  const lines = String(markdown).split(/\r\n|\r|\n/);
  const out = [];
  let i = 0;
  while (i < lines.length) {
    const line = lines[i];
    if (line.trim() === '') { i++; continue; }
    const fence = FENCE.exec(line);
    if (fence) {
      const code = [];
      i++;
      while (i < lines.length && !lines[i].trimStart().startsWith(fence[1])) code.push(lines[i++]);
      i++; // closing fence (or the end of the file)
      out.push(`<pre><code>${escapeHtml(code.join('\n'))}${code.length ? '\n' : ''}</code></pre>`);
      continue;
    }
    const h = HEADING.exec(line);
    if (h) { out.push(`<h${h[1].length}>${inline(h[2], o)}</h${h[1].length}>`); i++; continue; }
    if (RULE.test(line)) { out.push('<hr>'); i++; continue; }
    if (QUOTE.test(line)) {
      const body = [];
      while (i < lines.length && QUOTE.test(lines[i])) body.push(QUOTE.exec(lines[i++])[1]);
      out.push(`<blockquote>\n${renderMarkdown(body.join('\n'), o)}\n</blockquote>`);
      continue;
    }
    const listKind = BULLET.test(line) ? 'ul' : NUMBERED.test(line) ? 'ol' : null;
    if (listKind) {
      const marker = listKind === 'ul' ? BULLET : NUMBERED;
      const items = [];
      while (i < lines.length && lines[i].trim() !== '') {
        const m = marker.exec(lines[i]);
        if (m) items.push([m[1]]);
        else if (startsBlock(lines[i]) || !items.length) break;
        else items.at(-1).push(lines[i].trim());
        i++;
      }
      out.push(`<${listKind}>\n${items.map((it) => `<li>${inline(it.join('\n'), o)}</li>`).join('\n')}\n</${listKind}>`);
      continue;
    }
    const para = [];
    while (i < lines.length && lines[i].trim() !== '' && (para.length === 0 || !startsBlock(lines[i]))) para.push(lines[i++]);
    out.push(`<p>${inline(para.join('\n'), o)}</p>`);
  }
  return out.join('\n');
}

const STYLE = 'body{font:16px/1.55 system-ui,sans-serif;max-width:46rem;margin:2rem auto;padding:0 1rem;color:#1b1b1b}'
  + 'h1,h2,h3{line-height:1.25}code,pre{background:#f3f3f3;border-radius:4px}code{padding:.1em .3em}pre{padding:.8em;overflow:auto}pre code{padding:0}'
  + 'blockquote{margin-left:0;padding-left:1em;border-left:3px solid #ccc;color:#555}'
  + '.meta{display:flex;flex-wrap:wrap;gap:.2rem 1rem;margin:0 0 1.5rem;padding:.5rem .75rem;background:#f6f6f6;border-radius:6px;font-size:.85rem;color:#555}'
  + '.meta dt{font-weight:600;display:inline}.meta dd{display:inline;margin:0 .6rem 0 .3rem}';

/**
 * A full HTML page for a note. Front matter becomes a small header (all values escaped).
 * The page carries a Content-Security-Policy that forbids scripts and remote assets.
 */
export function renderPage(source, { title, rewriteMdLinks = false, linkFilter } = {}) {
  const note = parseNote(String(source));
  const heading = title ?? firstHeading(note.body) ?? '';
  const meta = Object.entries(note.meta);
  const header = note.hasFrontMatter && meta.length
    ? `<dl class="meta">${meta.map(([k, v]) => `<div><dt>${escapeHtml(k)}</dt><dd>${escapeHtml(v)}</dd></div>`).join('')}</dl>\n`
    : '';
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'; img-src data:">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>${escapeHtml(heading)}</title>
<style>${STYLE}</style>
</head>
<body>
${header}${renderMarkdown(note.body, { rewriteMdLinks, linkFilter })}
</body>
</html>
`;
}
