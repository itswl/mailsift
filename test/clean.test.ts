// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  alwaysImages, cleanMail, cssUnescape, fillFrame, imageSenders, linkParts,
  misleadingSite, neverImages, releaseFrame, shownHost, siteOf, vouchedSender,
  type Cleaned,
} from '../web/lib/clean.ts';

/**
 * Adversarial tests for the one XSS sanitizer (web/lib/clean.ts).
 * cleanMail rebuilds an allowlisted DOM into a fresh document; these cases
 * feed it the payloads a hostile sender would: dropping whole subtrees,
 * downgrading dangerous links, CSS escapes the browser would read as url(),
 * own-origin and tracking images, deceptive link text, mXSS foreign-content
 * breakouts, and pathological nesting.
 */

function clean(html: string, imagesOn = false): Cleaned {
  return cleanMail(html, document, imagesOn);
}

/** Serialize a fragment the way it would land in the frame's body. */
function htmlOf(result: Cleaned): string {
  const wrap = document.createElement('div');
  wrap.appendChild(result.body.cloneNode(true));
  return wrap.innerHTML;
}

function elementsOf(result: Cleaned): Element[] {
  const wrap = document.createElement('div');
  wrap.appendChild(result.body.cloneNode(true));
  return Array.from(wrap.querySelectorAll('*'));
}

const ON_ATTR = /^on/;
const BAD_SCHEME = /^\s*(javascript|data|vbscript|file|livescript|mocha|about):/i;

describe('dangerous elements are dropped with their subtree', () => {
  // Every drop-listed tag must be absent from the output. (Void tags and
  // foreign-content breakout elements cannot have parsed children, so the
  // subtree assertion below uses containers that really nest.)
  it.each([
    'script', 'style', 'iframe', 'frame', 'frameset', 'object', 'embed', 'applet',
    'input', 'button', 'select', 'textarea', 'link', 'meta', 'base', 'title',
    'noscript', 'template', 'svg', 'math', 'audio', 'video', 'source', 'track',
    'canvas', 'map', 'area', 'dialog', 'slot', 'param',
  ])('never emits a <%s> element', (tag) => {
    const html = `<p>before</p><${tag}><span>payload-text</span>tail</${tag}><p>after</p>`;
    const result = clean(html);
    expect(elementsOf(result).map((el) => el.tagName.toLowerCase())).not.toContain(tag);
    expect(htmlOf(result)).toContain('before');
    expect(htmlOf(result)).toContain('after');
  });

  it.each([
    ['script', '<script>payload-text</script>'],
    ['style', '<style>payload-text</style>'],
    ['object', '<object>payload-text</object>'],
    ['applet', '<applet>payload-text</applet>'],
    ['select', '<select>payload-text</select>'],
    ['textarea', '<textarea>payload-text</textarea>'],
    ['button', '<button>payload-text</button>'],
    ['template', '<template><span>payload-text</span></template>'],
    ['noscript', '<noscript>payload-text</noscript>'],
    ['svg', '<svg><desc>payload-text</desc></svg>'],
    ['math', '<math><mi>payload-text</mi></math>'],
    ['iframe', '<iframe>payload-text</iframe>'],
    ['audio', '<audio>payload-text</audio>'],
    ['video', '<video>payload-text</video>'],
    ['canvas', '<canvas>payload-text</canvas>'],
    ['map', '<map>payload-text</map>'],
    ['dialog', '<dialog>payload-text</dialog>'],
    ['slot', '<slot>payload-text</slot>'],
  ])('drops the subtree of <%s>', (_tag, fragment) => {
    const out = htmlOf(clean(`<p>before</p>${fragment}<p>after</p>`));
    expect(out).not.toContain('payload-text');
    expect(out).toContain('before');
    expect(out).toContain('after');
  });

  it('keeps a script breakout attempt inert inside an attribute value', () => {
    const result = clean('<p title="</p><script>alert(1)</script>">x</p>');
    expect(elementsOf(result).map((el) => el.tagName)).not.toContain('SCRIPT');
    // The words survive only as escaped attribute text, never as markup.
    expect(htmlOf(result)).not.toContain('<script');
    expect(htmlOf(result)).toContain('&lt;script&gt;');
  });

  it('never emits event handler, form or scripting attributes from any element', () => {
    const html = '<p onclick="alert(1)" onmouseover="x()">hi</p>'
      + '<img src="https://tracker.example/a.png" onerror="alert(1)" width="100" height="80">'
      + '<a href="https://example.com/" onclick="alert(1)">go</a>'
      + '<div style="xss:expression(alert(1))" formaction="javascript:alert(1)">t</div>'
      + '<table background="https://tracker.example/bg.png"><tr><td>y</td></tr></table>';
    for (const imagesOn of [false, true]) {
      for (const el of elementsOf(clean(html, imagesOn))) {
        for (const attr of Array.from(el.attributes)) {
          expect(attr.name.toLowerCase()).not.toMatch(ON_ATTR);
          expect(['formaction', 'xlink:href', 'xmlns', 'srcdoc']).not.toContain(attr.name.toLowerCase());
        }
        expect(el.tagName).not.toMatch(/^(SCRIPT|STYLE|IFRAME|SVG|MATH|OBJECT|EMBED|FORM|INPUT|BUTTON)$/);
      }
    }
  });
});

describe('unknown elements are unwrapped, text kept', () => {
  it('keeps the text and allowed children of unknown tags', () => {
    const out = htmlOf(clean('<marquee>hello <b>world</b></marquee><x-widget>custom</x-widget>'));
    expect(out).toContain('hello');
    expect(out).toContain('<b>world</b>');
    expect(out).toContain('custom');
    expect(out).not.toContain('<marquee');
    expect(out).not.toContain('<x-widget');
  });

  it('unwraps a form but never keeps the form element or its controls', () => {
    const out = htmlOf(clean('<form action="https://evil.example/collect"><p>keep me</p><input name="pw"></form>'));
    expect(out).toContain('keep me');
    expect(out).not.toContain('<form');
    expect(out).not.toContain('<input');
    expect(out).not.toContain('evil.example/collect');
  });
});

describe('links: only http/https/mailto/tel survive, everything else becomes inert text', () => {
  it.each([
    'javascript:alert(1)',
    'JaVaScRiPt:alert(1)',
    'java\tscript:alert(1)',
    '  javascript:alert(1)  ',
    '&#106;avascript:alert(1)',
    'vbscript:msgbox(1)',
    'data:text/html;base64,PHNjcmlwdD5hbGVydCgxKTwvc2NyaXB0Pg==',
    'data:image/svg+xml,<svg onload=alert(1)>',
    'file:///etc/passwd',
    '/relative/path',
    'example.com/phish',
    '',
  ])('downgrades href %j to a span with no href', (href) => {
    const result = clean(`<a href="${href}">click</a>`);
    const out = htmlOf(result);
    expect(out).toContain('<span>click</span>');
    expect(out).not.toContain('href=');
    for (const el of elementsOf(result)) {
      const value = el.getAttribute('href') ?? '';
      expect(value).not.toMatch(BAD_SCHEME);
    }
  });

  it('keeps safe links with target/rel and the real destination as title', () => {
    const result = clean('<a href="https://example.com/path" title="sender lied">go</a>');
    const wrap = document.createElement('div');
    wrap.appendChild(result.body.cloneNode(true));
    const a = wrap.querySelector('a')!;
    expect(a.getAttribute('href')).toBe('https://example.com/path');
    expect(a.getAttribute('target')).toBe('_blank');
    expect(a.getAttribute('rel')).toBe('noopener noreferrer nofollow');
    // The sender's title is replaced by the real address, truncated past 140 chars.
    expect(a.getAttribute('title')).toBe('https://example.com/path');
  });

  it('keeps mailto and tel links but gives them no http title', () => {
    const result = clean('<a href="mailto:a@example.com">mail</a> <a href="tel:+86100">call</a>');
    const wrap = document.createElement('div');
    wrap.appendChild(result.body.cloneNode(true));
    const links = Array.from(wrap.querySelectorAll('a'));
    expect(links.map((a) => a.getAttribute('href'))).toEqual(['mailto:a@example.com', 'tel:+86100']);
    expect(links[0]!.getAttribute('title')).toBeNull();
  });

  it('strips href from non-link elements entirely', () => {
    const out = htmlOf(clean('<div href="javascript:alert(1)">x</div><span href="https://e.example">y</span>'));
    expect(out).not.toContain('href=');
  });
});

describe('images: tracker, own-origin and unsafe sources', () => {
  it('holds remote images back by default with a sized placeholder', () => {
    const result = clean('<img src="https://cdn.example/a.png" alt="a picture" width="640" height="480">', false);
    expect(result.remote).toBe(1);
    expect(result.trackers).toBe(0);
    const out = htmlOf(result);
    expect(out).not.toContain('<img');
    expect(out).toContain('data-ms-held');
    expect(out).toContain('a picture');
  });

  it('loads remote images only when asked, without referrer and lazily', () => {
    const result = clean('<img src="https://cdn.example/a.png" alt="x" width="640" height="480">', true);
    expect(result.remote).toBe(1);
    const wrap = document.createElement('div');
    wrap.appendChild(result.body.cloneNode(true));
    const img = wrap.querySelector('img')!;
    expect(img.getAttribute('src')).toBe('https://cdn.example/a.png');
    expect(img.getAttribute('referrerpolicy')).toBe('no-referrer');
    expect(img.getAttribute('loading')).toBe('lazy');
  });

  it.each([
    ['width and height attributes', '<img src="https://t.example/p.gif" width="1" height="1">'],
    ['width attribute only', '<img src="https://t.example/p.gif" width="2" height="40">'],
    ['size in style', '<img src="https://t.example/p.gif" style="width:1px;height:1px">'],
    ['display none', '<img src="https://t.example/p.gif" width="300" height="200" style="display:none">'],
    ['visibility hidden', '<img src="https://t.example/p.gif" style="visibility:hidden" width="300" height="200">'],
  ])('drops a 1x1/unseen tracker (%s) even when images are on', (_label, html) => {
    const result = clean(html, true);
    expect(result.trackers).toBe(1);
    expect(result.remote).toBe(0);
    expect(htmlOf(result)).not.toContain('<img');
  });

  it('keeps a small but visible image (3px) when images are on', () => {
    const result = clean('<img src="https://t.example/p.png" width="3" height="3">', true);
    expect(result.trackers).toBe(0);
    expect(htmlOf(result)).toContain('<img');
  });

  it('keeps inline raster data images, drops SVG data and other schemes', () => {
    const png = 'data:image/png;base64,iVBORw0KGgo=';
    const kept = clean(`<img src="${png}" width="10" height="10">`, false);
    expect(htmlOf(kept)).toContain(`src="${png}"`);
    expect(kept.remote).toBe(0);

    for (const src of [
      'data:image/svg+xml,<svg onload=alert(1)>',
      'data:image/svg+xml;base64,PHN2Zz48L3N2Zz4=',
      'data:text/html,<script>alert(1)</script>',
      'javascript:alert(1)',
      '/relative.png',
      'cid:part1@example',
    ]) {
      const result = clean(`<img src="${src}" width="100" height="80">`, true);
      const out = htmlOf(result);
      expect(out, src).not.toContain('<script');
      expect(out, src).not.toContain('onload');
      if (src.startsWith('cid:')) {
        // cid parts the message did not carry render as a held box, never a load.
        expect(out).toContain('data-ms-held');
      } else {
        expect(out, src).not.toContain('<img');
      }
    }
  });

  it('drops same-origin images without counting them remote', () => {
    const result = clean(`<img src="${location.origin}/logo.png" width="100" height="50">`, true);
    expect(result.remote).toBe(0);
    expect(result.trackers).toBe(0);
    expect(htmlOf(result)).not.toContain('<img');
  });

  it('strips srcset and other non-allowlisted image attributes', () => {
    const result = clean('<img src="data:image/png;base64,AAAA" srcset="https://evil.example/x.png 2x" width="10" height="10">', false);
    const out = htmlOf(result);
    expect(out).toContain('<img');
    expect(out).not.toContain('srcset');
    expect(out).not.toContain('evil.example');
  });

  it('holds a remote table background like other pictures', () => {
    const off = clean('<table background="https://cdn.example/bg.png"><tr><td>x</td></tr></table>', false);
    expect(off.remote).toBe(1);
    expect(htmlOf(off)).not.toContain('bg.png');

    const on = clean('<table background="https://cdn.example/bg.png"><tr><td>x</td></tr></table>', true);
    expect(on.remote).toBe(1);
    expect(htmlOf(on)).toMatch(/background-image:url\(&quot;https:\/\/cdn\.example\/bg\.png&quot;\)/);
  });
});

describe('inline style and stylesheets: dangerous CSS and escaped url()', () => {
  it('drops style attributes with expression/behavior/binding/import, reading escapes as the browser does', () => {
    for (const style of [
      'width:expression(alert(1))',
      'xss:exp\\72ession(alert(1))',
      'behavior:url(evil.htc)',
      '-moz-binding:url(evil.xml#x)',
      '@import "https://evil.example/x.css"',
    ]) {
      const out = htmlOf(clean(`<p style="${style}">x</p>`));
      expect(out, style).not.toContain('expression');
      expect(out, style).not.toContain('behavior');
      expect(out, style).not.toContain('binding');
      expect(out, style).not.toContain('@import');
      expect(out, style).not.toContain('evil');
    }
  });

  it('replaces a remote url() with none while images are held, counts it, and keeps raster data', () => {
    const off = clean('<p style="background-image:url(https://cdn.example/a.png)">x</p>', false);
    expect(off.remote).toBe(1);
    expect(htmlOf(off)).toContain('background-image:none');
    expect(htmlOf(off)).not.toContain('cdn.example');

    const on = clean('<p style="background-image:url(https://cdn.example/a.png)">x</p>', true);
    expect(on.remote).toBe(1);
    expect(htmlOf(on)).toContain('url(https://cdn.example/a.png)');
  });

  it('sees through an escaped u\\72l( and still holds the remote picture', () => {
    const off = clean('<p style="background-image:u\\72l(https://cdn.example/a.png)">x</p>', false);
    expect(off.remote).toBe(1);
    expect(htmlOf(off)).toContain('background-image:none');
    expect(htmlOf(off)).not.toContain('cdn.example');

    const on = clean('<p style="background-image:u\\72l(https://cdn.example/a.png)">x</p>', true);
    expect(on.remote).toBe(1);
    // Kept as written when allowed: the sender's CSS text is not rewritten.
    expect(htmlOf(on)).toContain('u\\72l(https://cdn.example/a.png)');
  });

  it('cuts data:image/svg url() in CSS but keeps raster data', () => {
    const svg = clean('<p style="background:url(data:image/svg+xml,<svg onload=alert(1)>)">x</p>', true);
    expect(htmlOf(svg)).not.toContain('data:image/svg');
    expect(htmlOf(svg)).not.toContain('onload');
    expect(htmlOf(svg)).toContain('background:none');

    const png = clean('<p style="background:url(data:image/png;base64,AAAA)">x</p>', false);
    expect(htmlOf(png)).toContain('url(data:image/png;base64,AAAA)');
  });

  it('drops the whole image-set() when any candidate is not allowed', () => {
    const bad = clean('<p style="background-image:image-set(url(https://cdn.example/a.png) 1x, \'data:image/svg+xml,x\' 2x)">x</p>', true);
    expect(htmlOf(bad)).toContain('background-image:none');
    const off = clean('<p style="background-image:image-set(\'https://cdn.example/a.png\' 1x)">x</p>', false);
    expect(off.remote).toBeGreaterThan(0);
    expect(htmlOf(off)).not.toContain('cdn.example');
  });

  it('strips @import and @font-face from stylesheets, even escaped, and keeps escaped selectors as written', () => {
    const css = '.sm\\:w-full{width:100%} @import "https://evil.example/x.css"; '
      + '@font-face{font-family:x;src:url(https://evil.example/f.woff2)} '
      // @\69mport is @import to a browser (\69 is i): the escape must not hide it.
      + '@\\69mport "https://evil.example/y.css"; p{color:red}';
    const result = clean(`<style>${css}</style><p>x</p>`);
    const sheet = result.styles.join('\n');
    expect(sheet).toContain('.sm\\:w-full');
    expect(sheet).toContain('p{color:red}');
    expect(sheet).not.toContain('@import');
    expect(sheet).not.toContain('@font-face');
    expect(sheet).not.toContain('evil.example');
  });

  it('holds remote stylesheet urls back and skips a sheet left empty', () => {
    const result = clean('<style>p{background-image:url(https://cdn.example/a.png)}</style><style>@import "https://e.example/x.css";</style>', false);
    expect(result.remote).toBe(1);
    expect(result.styles).toHaveLength(1);
    expect(result.styles[0]).toContain('background-image:none');
    expect(result.styles[0]).not.toContain('cdn.example');
  });

  it('reports plain=false when the message sets colours, by style, bgcolor/color or sheet', () => {
    expect(clean('<p>plain</p>').plain).toBe(true);
    expect(clean('<p style="color:red">x</p>').plain).toBe(false);
    expect(clean('<table bgcolor="#ffffff"><tr><td>x</td></tr></table>').plain).toBe(false);
    expect(clean('<font color="red">x</font>').plain).toBe(false);
    expect(clean('<style>p{background:red}</style><p>x</p>').plain).toBe(false);
  });
});

describe('deceptive link text', () => {
  it('marks a link whose text names another site, in place and in the tally', () => {
    const result = clean('<a href="https://evil.example/phish">paypal.com</a>');
    expect(result.deceptive).toBe(1);
    expect(result.misleading).toEqual(['paypal.com → evil.example']);
    expect(htmlOf(result)).toContain('data-ms-goes');
    expect(htmlOf(result)).toContain(' → evil.example');
  });

  it('does not warn when the shown site is the real site (subdomains included)', () => {
    const result = clean('<a href="https://www.example.com/x">example.com</a> <a href="https://example.com/">www.example.com</a>');
    expect(result.deceptive).toBe(0);
    expect(result.misleading).toEqual([]);
    expect(htmlOf(result)).not.toContain('data-ms-goes');
  });

  it('uses three labels for country-code domains', () => {
    const result = clean('<a href="https://other.co.uk/x">bank.co.uk</a>');
    expect(result.deceptive).toBe(1);
    expect(result.misleading).toEqual(['bank.co.uk → other.co.uk']);
    const same = clean('<a href="https://www.bank.co.uk/x">bank.co.uk</a>');
    expect(same.deceptive).toBe(0);
  });

  it('does not treat a CJK sentence containing a name as a shown site', () => {
    const result = clean('<a href="https://evil.example/">{请访问pay}pal.com</a>'.replace('{请访问pay}', '请访问pay'));
    expect(result.deceptive).toBe(0);
  });

  it('flags a look-alike (Cyrillic а) site as a different site', () => {
    const lookalike = 'p\u0430ypal.com';
    const result = clean(`<a href="https://paypal.com/">${lookalike}</a>`);
    expect(result.deceptive).toBe(1);
    expect(result.misleading[0]).toContain('xn--');
    expect(result.misleading[0]).toContain('→ paypal.com');
  });

  it('caps the misleading list at four unique pairs', () => {
    const links = Array.from({ length: 6 }, (_, i) => `<a href="https://evil${i}.example/">site${i}.com</a>`).join(' ');
    const result = clean(links);
    expect(result.deceptive).toBe(6);
    expect(result.misleading).toHaveLength(4);
  });
});

describe('mXSS / foreign-content breakouts', () => {
  const payloads = [
    '<math><mtext><script>alert(1)</script></mtext></math><p>ok</p>',
    '<svg><style><img src=x onerror=alert(1)></style></svg><p>ok</p>',
    '<p><style><a id="</style><img src=x onerror=alert(1)>">t</a></p>',
    '<a href="https://good.example/"><math><annotation-xml encoding="text/html"><style><img src=x onerror=alert(1)></style></annotation-xml></math>text</a>',
    '<svg><p><style><img src=x onerror=alert(1)>',
    '<math><mi//xlink:href="data:x,<script>alert(4)</script>">',
    '<form><math><mtext></form><form><mglyph><style></math><img src=x onerror=alert(1)>',
    '<isindex type=image src=x onerror=alert(1)>',
    '<body background="javascript:alert(1)"><p>ok</p>',
    '<p><noscript><p title="</noscript><img src=x onerror=alert(1)>">',
  ];

  it('emits no script-capable markup for any breakout payload', () => {
    for (const payload of payloads) {
      const result = clean(payload, true);
      const els = elementsOf(result);
      for (const el of els) {
        expect(el.tagName, payload).not.toMatch(/^(SCRIPT|STYLE|IFRAME|SVG|MATH|OBJECT|EMBED|MG|ANNOTATION)/);
        for (const attr of Array.from(el.attributes)) {
          expect(attr.name.toLowerCase(), payload).not.toMatch(ON_ATTR);
          if (attr.name.toLowerCase() === 'href' || attr.name.toLowerCase() === 'src') {
            expect(attr.value, payload).not.toMatch(BAD_SCHEME);
          }
        }
      }
      const out = htmlOf(result);
      // The word "onerror" may survive only as escaped text inside an
      // attribute value; the element/attribute loop above is the authority
      // that no real element carries it.
      expect(out, payload).not.toContain('<script');
      expect(out, payload).not.toContain('javascript:');
      if (payload.includes('<p>ok</p>') || payload.includes('>ok<')) expect(out).toContain('ok');
    }
  });

  it('drops MathML/SVG subtree text, and keeps breakout-parsed HTML inert', () => {
    // Genuine foreign-content children fall with their (dropped) parent.
    expect(htmlOf(clean('<math><mi>payload</mi></math><p>kept</p>'))).not.toContain('payload');
    expect(htmlOf(clean('<svg><desc>payload</desc></svg><p>kept</p>'))).not.toContain('payload');
    // <p> is an HTML breakout element inside <math>: the parser ends the math
    // element and the p becomes a sibling, which the walker then rebuilds
    // from scratch with allowlisted attributes only — inert text, no markup
    // of the sender's survives (this is the classic annotation-xml mXSS shape).
    const result = clean('<math><annotation-xml><p onclick="alert(1)">payload</p></annotation-xml></math><p>kept</p>', true);
    expect(htmlOf(result)).toContain('payload');
    expect(htmlOf(result)).toContain('kept');
    for (const el of elementsOf(result)) {
      expect(el.tagName).not.toMatch(/^(MATH|ANNOTATION-XMl|MI|DESC)$/i);
      for (const attr of Array.from(el.attributes)) expect(attr.name).not.toMatch(ON_ATTR);
    }
  });
});

describe('pathological nesting does not overflow the stack', () => {
  it('keeps text under a deep but allowed nest', () => {
    const html = '<div>'.repeat(100) + 'deep-end' + '</div>'.repeat(100);
    expect(htmlOf(clean(html))).toContain('deep-end');
  });

  it('stops past the depth cap without throwing', () => {
    const html = '<div>'.repeat(2000) + 'too-deep' + '</div>'.repeat(2000);
    let result: Cleaned | undefined;
    expect(() => { result = clean(html); }).not.toThrow();
    expect(htmlOf(result!)).not.toContain('too-deep');
    expect(htmlOf(result!).length).toBeLessThan(200_000);
  });

  it('handles wide shallow documents', () => {
    const html = Array.from({ length: 500 }, (_, i) => `<p>line ${i}</p>`).join('');
    const out = htmlOf(clean(html));
    expect(out).toContain('line 499');
    expect(out).not.toContain('line 500');
  });
});

describe('cssUnescape', () => {
  it('reads hex escapes the way CSS does', () => {
    expect(cssUnescape('u\\72l(')).toBe('url(');
    expect(cssUnescape('\\68 ello')).toBe('hello'); // \68 = h, the space terminates the escape
    expect(cssUnescape('\\000068i')).toBe('hi');
  });

  it('unescapes punctuation CSS allows through, keeps meaningful escapes as written', () => {
    expect(cssUnescape('.sm\\:w-full')).toBe('.sm:w-full');
    expect(cssUnescape('.w-1\\/2')).toBe('.w-1/2');
    expect(cssUnescape('a\\(b')).toBe('a\\(b');
    expect(cssUnescape('\\40import')).toBe('\\40import'); // @ is not passed through
  });

  it('leaves ordinary CSS untouched', () => {
    expect(cssUnescape('.a:hover{color:#fff}')).toBe('.a:hover{color:#fff}');
  });
});

describe('siteOf / shownHost / misleadingSite', () => {
  it('takes the registrable site, three labels under a short country second level', () => {
    expect(siteOf('a.b.example.com')).toBe('example.com');
    expect(siteOf('www.bank.co.uk')).toBe('bank.co.uk');
    expect(siteOf('Example.COM')).toBe('example.com');
    expect(siteOf('example.com.')).toBe('example.com');
    expect(siteOf('localhost')).toBe('localhost');
  });

  it('reads a whole link text that is a site name', () => {
    expect(shownHost('paypal.com')).toBe('paypal.com');
    expect(shownHost('https://www.paypal.com/path?q=1')).toBe('www.paypal.com');
    expect(shownHost('paypal.com:8080')).toBe('paypal.com');
    expect(shownHost('«paypal.com»')).toBe('paypal.com');
    expect(shownHost('paypal。com')).toBe('paypal.com');
  });

  it('reads nothing from sentences, file names and CJK runs', () => {
    expect(shownHost('Node.js 22 is out')).toBe('');
    expect(shownHost('请访问paypal.com')).toBe('');
    expect(shownHost('see paypal.com for details')).toBe('');
    expect(shownHost('user@example.com')).toBe('');
    expect(shownHost('')).toBe('');
    expect(shownHost(null)).toBe('');
  });

  it('compares sites, not hosts', () => {
    expect(misleadingSite('www.example.com', 'example.com')).toBe('');
    expect(misleadingSite('example.com', 'evil.example')).toBe('example.com');
  });
});

describe('linkParts (plain-text addresses)', () => {
  it('splits text and addresses, trimming sentence punctuation', () => {
    expect(linkParts('see https://example.com/a. then go')).toEqual([
      { text: 'see ' },
      { text: 'https://example.com/a', href: 'https://example.com/a' },
      { text: '. then go' },
    ]);
    expect(linkParts('(https://example.com/x)')).toEqual([
      { text: '(' },
      { text: 'https://example.com/x', href: 'https://example.com/x' },
      { text: ')' },
    ]);
  });

  it('returns plain text untouched when there is no address', () => {
    expect(linkParts('no links here')).toEqual([{ text: 'no links here' }]);
    expect(linkParts('')).toEqual([]);
    expect(linkParts('javascript:alert(1) ftp://x.example/f')).toEqual([{ text: 'javascript:alert(1) ftp://x.example/f' }]);
  });
});

describe('remote-image sender memory', () => {
  beforeEach(() => localStorage.clear());

  it('vouches only for a pass verdict', () => {
    expect(vouchedSender('A@Example.com', { result: 'pass' })).toBe('a@example.com');
    expect(vouchedSender('a@example.com', { result: 'fail' })).toBe('');
    expect(vouchedSender('a@example.com', null)).toBe('');
    expect(vouchedSender(null, { result: 'pass' })).toBe('');
  });

  it('remembers, dedupes and forgets senders; survives corrupt storage', () => {
    expect(imageSenders()).toEqual([]);
    expect(alwaysImages('a@example.com')).toBe(true);
    expect(alwaysImages('a@example.com')).toBe(true);
    expect(alwaysImages('b@example.com')).toBe(true);
    expect(imageSenders()).toEqual(['a@example.com', 'b@example.com']);
    neverImages('a@example.com');
    expect(imageSenders()).toEqual(['b@example.com']);
    expect(alwaysImages('')).toBe(false);
    localStorage.setItem('ms-images-from', 'not json{');
    expect(imageSenders()).toEqual([]);
    localStorage.setItem('ms-images-from', JSON.stringify([1, 'ok@example.com', null]));
    expect(imageSenders()).toEqual(['ok@example.com']);
  });
});

describe('fillFrame', () => {
  afterEach(() => vi.useRealTimers());

  function frame(): HTMLIFrameElement {
    const el = document.createElement('iframe');
    document.body.appendChild(el);
    return el;
  }

  it('returns null when the frame has no document', () => {
    const fake = { contentDocument: null } as unknown as HTMLIFrameElement;
    expect(fillFrame(fake, '<p>x</p>', { images: false, fit: true }, false)).toBeNull();
  });

  it('fills the frame document with cleaned mail, base and message styles', () => {
    const el = frame();
    const state = { images: false, fit: true };
    const result = fillFrame(el, '<style>p{color:#111}</style><p onclick="x()">hi <a href="https://evil.example/">paypal.com</a></p><script>alert(1)</script>', state, false);
    expect(result).not.toBeNull();
    const doc = el.contentDocument!;
    expect(doc).not.toBeNull();
    expect(doc.querySelector('script')).toBeNull();
    expect(doc.body.textContent).toContain('hi');
    expect(doc.body.innerHTML).not.toContain('onclick');
    // The misleading mark is armoured with !important inline styles.
    const mark = doc.querySelector('[data-ms-goes]');
    expect(mark?.getAttribute('style')).toContain('!important');
    expect(doc.head.textContent).toContain('color-scheme');
    expect(doc.head.textContent).toContain('p{color:#111}');
    // Stop the sizing timers fillFrame started.
    releaseFrame(state);
    el.remove();
  });

  it('marks a coloured message as paper on a dark page only', () => {
    const el = frame();
    const state = { images: false, fit: true };
    fillFrame(el, '<p style="color:red">x</p>', state, true);
    expect(el.classList.contains('paper')).toBe(true);
    fillFrame(el, '<p>x</p>', state, true);
    expect(el.classList.contains('paper')).toBe(false);
    releaseFrame(state);
    el.remove();
  });

  it('releaseFrame runs the stop callback once and clears it', () => {
    const stop = vi.fn();
    const state = { images: false, fit: true, stop };
    releaseFrame(state);
    expect(stop).toHaveBeenCalledTimes(1);
    expect(state.stop).toBeUndefined();
    releaseFrame(state);
    expect(stop).toHaveBeenCalledTimes(1);
  });
});
