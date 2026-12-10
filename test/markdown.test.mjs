import { test } from 'node:test';
import assert from 'node:assert/strict';
import { renderMarkdown, renderPage, escapeHtml, safeHref } from '../template/tools/lib/markdown.mjs';

test('headings, paragraphs and lists', () => {
  const html = renderMarkdown('# Pricing\n\nFirst line\nsecond line.\n\n## Facts\n\n- one\n- two\n\n1. a\n2. b\n');
  assert.match(html, /<h1>Pricing<\/h1>/);
  assert.match(html, /<h2>Facts<\/h2>/);
  assert.match(html, /<p>First line\nsecond line\.<\/p>/);
  assert.match(html, /<ul>\n<li>one<\/li>\n<li>two<\/li>\n<\/ul>/);
  assert.match(html, /<ol>\n<li>a<\/li>\n<li>b<\/li>\n<\/ol>/);
});

test('inline: bold, italic, strikethrough, code, links', () => {
  const html = renderMarkdown('**b** *i* _u_ ~~gone~~ `x < y` [site](https://example.com/a?b=1&c=2) snake_case_name');
  assert.match(html, /<strong>b<\/strong>/);
  assert.match(html, /<em>i<\/em>/);
  assert.match(html, /<em>u<\/em>/);
  assert.match(html, /<del>gone<\/del>/);
  assert.match(html, /<code>x &lt; y<\/code>/);
  assert.match(html, /<a href="https:\/\/example\.com\/a\?b=1&amp;c=2" rel="noopener noreferrer">site<\/a>/);
  assert.match(html, /snake_case_name/);
  assert.ok(!html.includes('<em>case'));
});

test('struck fact lines render as strikethrough inside a list', () => {
  const html = renderMarkdown('- ~~2026-11-01 (Marco Diaz, via MCP): Old rate~~ (superseded 2026-12-09 by editor: newer)\n');
  assert.match(html, /<li><del>2026-11-01 \(Marco Diaz, via MCP\): Old rate<\/del> \(superseded/);
});

test('fenced code blocks keep their text and escape it', () => {
  const html = renderMarkdown('```js\nif (a < b && c) { **not bold** }\n```\n');
  assert.match(html, /<pre><code>if \(a &lt; b &amp;&amp; c\) \{ \*\*not bold\*\* \}\n<\/code><\/pre>/);
});

test('everything is escaped: raw HTML, scripts and attribute tricks never survive', () => {
  const evil = '<script>alert(1)</script> <img src=x onerror=alert(1)> "quoted" \'single\'\n\n# <b>head</b>\n\n- <i>item</i>\n\n[x](https://a.example/" onmouseover="alert(1))\n\n`<u>`';
  const html = renderMarkdown(evil);
  assert.ok(!/<script|<img|<b>|<i>|<u>/i.test(html), html);
  assert.ok(!/onmouseover="/.test(html), html);
  assert.match(html, /&lt;script&gt;/);
  assert.equal(escapeHtml(`<>&"'`), '&lt;&gt;&amp;&quot;&#39;');
});

test('links: only http(s) and relative are links; everything else is plain text', () => {
  for (const bad of ['javascript:alert(1)', 'JaVaScRiPt:alert(1)', 'data:text/html,x', 'vbscript:x', 'file:///etc/passwd', '//evil.example/x', 'mailto:a@b.example', '\\\\host\\share']) {
    const html = renderMarkdown(`[click](${bad})`);
    assert.ok(!/<a /.test(html), `${bad}: ${html}`);
    assert.match(html, /click/);
  }
  assert.equal(safeHref('https://a.example/x'), 'https://a.example/x');
  assert.equal(safeHref('http://a.example/x'), 'http://a.example/x');
  assert.equal(safeHref('pricing.md#top'), 'pricing.md#top');
  assert.equal(safeHref('../company/about.md'), '../company/about.md');
  assert.equal(safeHref('#section'), '#section');
  assert.equal(safeHref('javascript:alert(1)'), null);
  assert.equal(safeHref('//evil.example'), null);
  assert.equal(safeHref('java\nscript:alert(1)'), null);
  assert.equal(safeHref('&#106;avascript:alert(1)') === null || !/^javascript:/i.test(safeHref('&#106;avascript:alert(1)')), true);
  for (const enc of ['&#106;avascript:alert(1)', '&#x6a;avascript:alert(1)', 'java&colon;script', '&Tab;javascript:x']) {
    assert.ok(!/<a /.test(renderMarkdown(`[click](${enc})`)), enc);
  }
  assert.match(renderMarkdown('[q](https://a.example/?a=1&b=2)'), /href="https:\/\/a\.example\/\?a=1&amp;b=2"/);
  assert.ok(!/<a /.test(renderMarkdown('[p](gone.md)', { linkFilter: (h) => h !== 'gone.md' })));
  const rel = renderMarkdown('[p](pricing.md)', { rewriteMdLinks: true });
  assert.match(rel, /href="pricing\.html"/);
  assert.match(renderMarkdown('[p](pricing.md#x)', { rewriteMdLinks: true }), /href="pricing\.html#x"/);
  assert.match(renderMarkdown('[p](https://a.example/x.md)', { rewriteMdLinks: true }), /href="https:\/\/a\.example\/x\.md"/);
});

test('front matter is hidden from the body and shown as a small header', () => {
  const page = renderPage('---\nstatus: active\nupdated: 2026-12-01\ndescription: Rates <b>and</b> fees\n---\n# Pricing\n\nText.\n', { title: 'Pricing' });
  assert.match(page, /^<!doctype html>/i);
  assert.match(page, /<title>Pricing<\/title>/);
  assert.match(page, /class="meta"/);
  assert.match(page, /Rates &lt;b&gt;and&lt;\/b&gt; fees/);
  assert.ok(!page.includes('---'));
  assert.ok(!/<h2>status/.test(page));
  assert.match(page, /<h1>Pricing<\/h1>/);
});

test('a page without front matter has no meta header; a title is escaped', () => {
  const page = renderPage('# A\n', { title: '<x> & y' });
  assert.ok(!page.includes('class="meta"'));
  assert.match(page, /<title>&lt;x&gt; &amp; y<\/title>/);
});

test('page has no scripts, no remote assets and a restrictive CSP meta tag', () => {
  const page = renderPage('# A\n', { title: 'A' });
  assert.ok(!/<script|<link |src=/i.test(page));
  assert.match(page, /Content-Security-Policy/);
});
