// @vitest-environment happy-dom
import { describe, expect, it } from 'vitest';

import { combine, mainPart, toMarkdown } from './markdown';

const BASE = 'https://school.example/course/';
const parse = (html: string) => new DOMParser().parseFromString(`<!doctype html><body>${html}</body>`, 'text/html');
const md = (html: string) => toMarkdown(parse(html).body, BASE);

describe('a page as Markdown', () => {
  it('keeps headings, text, emphasis and links', () => {
    expect(md('<h2>The <em>bike</em></h2>\n<p>Two <b>wheels </b>and a\n  <a href="gears?id=1">gear</a>.</p>')).toBe(
      '## The *bike*\n\nTwo **wheels** and a [gear](https://school.example/course/gears?id=1).',
    );
    expect(md('<p>one<br>two</p>')).toBe('one  \ntwo');
    expect(md('<blockquote><p>a</p><p>b</p></blockquote>')).toBe('> a\n>\n> b');
    expect(md('10 m<sup>2</sup>, CO<sub>2</sub>')).toBe('10 m^2, CO_2');
  });

  it('keeps lists in lists', () => {
    expect(md('<ol start="3"><li>a<ul><li>b</li><li><p>c</p></li></ul></li><li>d</li></ol>')).toBe(
      '3. a\n   - b\n   - c\n4. d',
    );
  });

  it('keeps tables, with cells over several rows and columns', () => {
    const table =
      '<table><caption>Gears</caption><tr><th>Type</th><th colspan="2">Teeth</th></tr>' +
      '<tr><td rowspan="2">a|b</td><td>1</td><td>2</td></tr><tr><td>3</td><td>4</td></tr></table>';
    expect(md(table)).toBe(
      ['Gears', '', '| Type | Teeth | Teeth |', '| --- | --- | --- |', '| a\\|b | 1 | 2 |', '| a\\|b | 3 | 4 |'].join('\n'),
    );
    expect(md('<table role="presentation"><tr><td><p>a</p></td><td><h2>b</h2></td></tr></table>')).toBe('a\n\n## b');
  });

  it('keeps code as it is', () => {
    expect(md('<pre><code class="language-js">if (a &lt; b) {\n  x = `*`;\n}</code></pre>')).toBe(
      '```js\nif (a < b) {\n  x = `*`;\n}\n```',
    );
    expect(md('<pre>```</pre>')).toBe('````\n```\n````');
    expect(md('<p><code>a*b</code> <code>`</code></p>')).toBe('`a*b` `` ` ``');
  });

  it('keeps formulas where the page has them', () => {
    const tex = '<annotation encoding="application/x-tex">v = \\frac{s}{t}</annotation>';
    expect(md(`<p>So <math><semantics><mi>v</mi>${tex}</semantics></math>.</p>`)).toBe('So $v = \\frac{s}{t}$.');
    const katex = `<span class="katex"><span class="katex-mathml"><math><semantics>${tex}</semantics></math></span><span class="katex-html" aria-hidden="true">v=s/t</span></span>`;
    expect(md(`<p>${katex}</p>`)).toBe('$v = \\frac{s}{t}$');
    expect(md('<script type="math/tex; mode=display">a^2</script>')).toBe('$$\na^2\n$$');
    expect(md('<p><math alttext="x"><mi>x</mi></math> <math><mi>y</mi></math></p>')).toBe('$x$ y');
  });

  it('leaves out what is not content', () => {
    const page = parse(
      '<header>Site</header><nav>Menu</nav><main><h1>Bikes</h1><p>Text long enough to count.</p>' +
        '<script>evil()</script><style>x</style><form><input value="secret"></form><p hidden>no</p>' +
        '<p style="color:red; display: none">no</p><iframe src="x"></iframe></main><footer>Imprint</footer>',
    );
    expect(toMarkdown(mainPart(page), BASE)).toBe('# Bikes\n\nText long enough to count.');
    expect(toMarkdown(page.body, BASE)).toBe('# Bikes\n\nText long enough to count.');
  });

  it('keeps what the user picked, also around the content', () => {
    const nav = parse('<footer><p>Picked</p></footer>').querySelector('footer')!;
    expect(toMarkdown(nav, BASE, true)).toBe('Picked');
    expect(toMarkdown(parse('<ul><li>a</li></ul>').querySelector('ul')!, BASE, true)).toBe('- a');
  });

  it('takes the whole page when it has several articles', () => {
    const page = parse('<article>One</article><article>Two</article>');
    expect(mainPart(page)).toBe(page.body);
  });

  it('makes no links or formatting of a hostile page', () => {
    const text = md(
      '<p><a href="javascript:alert(1)">click</a> <a href="data:text/html,x">data</a> &lt;img src=x onerror=alert(1)&gt; *a* [b](c) $x$</p><p># no heading</p><p>1. no list</p>',
    );
    expect(text).toBe(
      'click data \\<img src=x onerror=alert(1)\\> \\*a\\* \\[b\\](c) \\$x\\$\n\n\\# no heading\n\n\\1. no list',
    );
    expect(md('<a href="https://x.example/a)b (c)">x</a>')).toBe('[x](https://x.example/a%29b%20%28c%29)');
  });

  it('survives a very deep page', () => {
    const doc = parse('');
    let at: Element = doc.body;
    for (let i = 0; i < 1000; i++) at = at.appendChild(doc.createElement('div'));
    at.textContent = 'deep';
    expect(toMarkdown(doc.body, BASE)).toBe('');
  });

  it('puts pages together, with their titles and links', () => {
    const a = { title: 'Bikes', url: 'https://school.example/a', text: '# Bikes\n\nText' };
    expect(combine([a])).toBe('# Bikes\n\nSource: <https://school.example/a>\n\nText\n');
    expect(combine([a, { title: '', url: '', text: 'x' }], 'All\n# of it')).toBe(
      '# All # of it\n\n2 pages\n\n---\n\n# Bikes\n\nSource: <https://school.example/a>\n\nText\n\n---\n\n# Untitled\n\nx\n',
    );
  });
});
