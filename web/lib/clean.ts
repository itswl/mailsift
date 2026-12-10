/**
 * A message as it was written, made safe to look at.
 *
 * Showing the sender's HTML is the one place this page handles markup it did
 * not write, so it is done in three layers, each of which would be enough for
 * the threats it covers:
 *
 * 1. Rebuilt, not passed through. The markup is parsed into an inert document
 *    (nothing in it loads or runs) and walked; for each element on a short
 *    allowlist a NEW element is created with only allowlisted attributes.
 *    Scripts, forms, frames, embeds, meta tags and event handlers have no way
 *    to be copied, because nothing is copied.
 * 2. A document of its own. The result is put into a frame served with its
 *    own policy (see src/web-worker.ts): sandboxed with scripts off, and with
 *    remote images, fonts and stylesheets blocked by the browser itself.
 * 3. Told, not trusted. Remote images are held back until the reader asks,
 *    one-pixel trackers are dropped even then, and a link whose text names
 *    one site while it leads to another gets its real destination written
 *    beside it.
 */

// ---- An allowlist, rebuilt element by element ----
const MAIL_TAGS = new Set(('a abbr address article aside b bdi bdo big blockquote br caption center cite code col colgroup dd del '
  + 'details dfn div dl dt em figcaption figure font footer h1 h2 h3 h4 h5 h6 header hr i img ins kbd li main mark nav ol p pre q '
  + 'rp rt ruby s samp section small span strike strong sub summary sup table tbody td tfoot th thead time tr tt u ul var wbr').split(' '));
// Dropped with everything inside them. Anything else unknown is unwrapped: its text stays.
const MAIL_DROP = new Set(('script style iframe frame frameset object embed applet input button select textarea option optgroup '
  + 'link meta base title head noscript template svg math audio video source track canvas map area dialog slot param').split(' '));
const MAIL_ATTRS = new Set(('align alt bgcolor border cellpadding cellspacing class color colspan dir face height id lang nowrap '
  + 'rowspan size span start style title type valign width').split(' '));

const COLOURED = /(^|[;{\s])(color|background(-color|-image)?)\s*:/i;

// CSS lets any character be written as an escape: u\72l( is url(. The
// checks below read a name or an address the way the browser will, through
// this; the sender's stylesheet itself is never rewritten with it, since an
// escaped selector (.sm\:w-full, .w-1\/2, built by Tailwind and its kind)
// means something else, or nothing, once its escapes are gone. An escape that
// stands for a character CSS gives meaning to stays as written.
export function cssUnescape(css: string): string {
  return String(css).replace(/\\([0-9a-f]{1,6})[ \t\n\r\f]?|\\([^\n\r\f0-9a-f])/gi, (whole, hex: string | undefined, ch: string | undefined) => {
    const c = hex ? String.fromCodePoint(Math.min(parseInt(hex, 16), 0x10ffff) || 0xfffd) : (ch ?? '');
    return /^[a-z0-9_.:\/-]$/i.test(c) ? c : whole;
  });
}

// A name as CSS writes it, escapes and all, right before a parenthesis.
const CSS_CALL = /((?:[a-z0-9_-]|\\[0-9a-f]{1,6}[ \t\n\r\f]?|\\[^\n\r\f0-9a-f])+)\(/gi;

// Each call of one of these CSS functions, found by its name as the browser
// reads it (u\72l is url), with what is between its parentheses (quotes and
// nested calls included) handed to replace, as written; its answer takes the
// call's place. Everything else is left exactly as it was.
function cssCalls(text: string, names: string[], replace: (inner: string, head: string) => string): string {
  const re = new RegExp(CSS_CALL.source, 'gi');
  let out = '';
  let at = 0;
  let m: RegExpExecArray | null;
  while ((m = re.exec(text))) {
    if (names.indexOf(cssUnescape(m[1]!).toLowerCase()) === -1) continue;
    const open = m.index + m[0].length;
    let depth = 1;
    let i = open;
    let quote = '';
    for (; i < text.length && depth; i += 1) {
      const c = text[i];
      if (quote) { if (c === '\\') i += 1; else if (c === quote) quote = ''; }
      else if (c === '"' || c === "'") quote = c;
      else if (c === '(') depth += 1;
      else if (c === ')') depth -= 1;
    }
    out += text.slice(at, m.index) + replace(text.slice(open, depth ? i : i - 1), m[0]);
    at = i;
    re.lastIndex = i;
  }
  return out + text.slice(at);
}

const RASTER_DATA = /^data:image\/(png|jpe?g|gif|webp);/i;

// An address on this very server. A message has no business loading one: the
// request would carry the reader's session. Unparseable counts as ours.
function ownAddress(value: string): boolean {
  try { return new URL(value).origin === location.origin; } catch { return true; }
}

interface Tally { remote: number }

// What a stylesheet may fetch: an inline image always, a remote one only
// when the reader asked for this message's images. Everything else is cut
// from the CSS itself, so the frame's policy never has anything to refuse,
// and every remote picture is counted, so the note above the message offers
// to show it. Each address is read unescaped; the CSS is kept as written.
function cssUrls(css: string, imagesOn: boolean, out: Tally): string {
  const allowed = (target: string): boolean => {
    const plain = cssUnescape(target);
    if (RASTER_DATA.test(plain)) return true;
    if (/^https?:/i.test(plain) && !ownAddress(plain)) {
      out.remote += 1;
      return imagesOn;
    }
    return false;
  };
  const unquote = (value: string): string => value.trim().replace(/^(['"])([\s\S]*)\1$/, '$2');
  const urls = cssCalls(String(css), ['url', 'src'], (inner, head) => (allowed(unquote(inner)) ? `${head}${inner})` : 'none'));
  // image-set() names its pictures as plain strings as well: it stays whole, or goes whole.
  return cssCalls(urls, ['image-set', '-webkit-image-set'], (inner, head) => {
    let ok = true;
    inner.replace(/(["'])((?:\\[\s\S]|(?!\1)[^\\])*)\1/g, (whole, _q: string, target: string) => { if (!allowed(target)) ok = false; return whole; });
    return ok ? `${head}${inner})` : 'none';
  });
}

// A stylesheet without the rules that would load one (@import) or a font
// (@font-face), found by their names as the browser reads them; the rest as written.
function cssWithoutLoads(css: string): string {
  const text = String(css);
  const re = /@((?:[a-z-]|\\[0-9a-f]{1,6}[ \t\n\r\f]?|\\[^\n\r\f0-9a-f])+)/gi;
  let out = '';
  let at = 0;
  let m: RegExpExecArray | null;
  while ((m = re.exec(text))) {
    const name = cssUnescape(m[1]!).toLowerCase();
    let end = -1;
    if (name === 'import') { const semi = text.indexOf(';', re.lastIndex); end = semi === -1 ? text.length : semi + 1; }
    else if (name === 'font-face') { const close = text.indexOf('}', re.lastIndex); end = close === -1 ? text.length : close + 1; }
    if (end === -1) continue;
    out += text.slice(at, m.index);
    at = end;
    re.lastIndex = end;
  }
  return out + text.slice(at);
}

// The part of a host name a person would call the site: two labels, or three
// for the two-letter country domains that keep a short second level (co.uk).
export function siteOf(host: string): string {
  const labels = host.toLowerCase().replace(/\.$/, '').split('.');
  if (labels.length <= 2) return labels.join('.');
  const tld = labels[labels.length - 1]!;
  const second = labels[labels.length - 2]!;
  return labels.slice(tld.length === 2 && second.length <= 3 ? -3 : -2).join('.');
}

// What a link's text says it is, as a host name in its ASCII form: the text
// read the way the eye reads it (compatibility forms folded, invisible
// characters and direction marks gone), when the whole of it is a site's
// name, or an address: the name, then nothing but punctuation, or a path,
// port, query or fragment. '' when it names none. A name ends in a top-level
// domain of letters (or its xn-- form), so "Node.js 22 is out", a file name
// with its size, or Chinese that runs on after a name or has a full stop in
// it are not names; a 。 counts as a dot only between letters of a name. A
// look-alike letter (Cyrillic а for a) stays itself, so its site is another
// than the one it imitates.
export function shownHost(text: string | null | undefined): string {
  const plain = String(text || '').normalize('NFKC').replace(/[\p{Default_Ignorable_Code_Point}\p{Cf}]/gu, '')
    .replace(/([a-z0-9-])[。｡]([a-z0-9-])/gi, '$1.$2').trim();
  const m = /^[\s"'«‘“(<\[]*(?:https?:\/\/)?((?:[\p{L}\p{N}-]+\.)+(?:[a-z]{2,63}|xn--[a-z0-9-]+))(?=[\/:?#]|[\p{P}\p{S}\s]*$)/iu.exec(plain);
  // Chinese, Japanese and Korean run on without a gap: "请访问paypal.com" is a sentence, not a name.
  if (!m || /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}]/u.test(m[1]!)) return '';
  try { return new URL(`http://${m[1]}`).hostname; } catch { return ''; }
}

// The site a link's text names when the link goes to another one; '' when it does not.
export function misleadingSite(text: string | null | undefined, hostname: string): string {
  const shown = shownHost(text);
  return shown && siteOf(shown) !== siteOf(hostname) ? shown : '';
}

// A picture the background attribute of old table layouts names, as a style
// the frame's policy treats like any other image.
function backgroundStyle(value: string): string {
  return `background-image:url("${value.replace(/["\\\n\r\f]/g, (c) => `\\${c.charCodeAt(0).toString(16)} `)}")`;
}

export interface Cleaned {
  body: DocumentFragment;
  styles: string[];
  /** Remote pictures the message asks for: held back, or shown because the reader asked. */
  remote: number;
  /** Pictures nobody could see, dropped: they exist to report that the mail was opened. */
  trackers: number;
  deceptive: number;
  /** "shown.site → real.site", for the page's own note above the message. */
  misleading: string[];
  /** Whether the message sets no colours of its own, and so can take the page's. */
  plain: boolean;
}

export function cleanMail(html: string, doc: Document, imagesOn: boolean): Cleaned {
  const parsed = new DOMParser().parseFromString(String(html), 'text/html');
  const out: Cleaned = { body: doc.createDocumentFragment(), styles: [], remote: 0, trackers: 0, deceptive: 0, misleading: [], plain: true };
  for (const sheet of Array.from(parsed.querySelectorAll('style'))) {
    // Remote stylesheets and fonts never load here; drop the rules that ask.
    const css = cssUrls(cssWithoutLoads(sheet.textContent || ''), imagesOn, out);
    if (!css.trim()) continue;
    out.styles.push(css);
    if (COLOURED.test(css)) out.plain = false;
  }
  const copyAttributes = (from: Element, to: Element): void => {
    let background = '';
    for (const attr of Array.from(from.attributes)) {
      const name = attr.name.toLowerCase();
      if (name === 'background') {
        // Held with the message's other pictures, and shown with them.
        const target = attr.value.trim();
        if (/^https?:/i.test(target) && !ownAddress(target)) {
          out.remote += 1;
          if (imagesOn) background = backgroundStyle(target);
        }
        continue;
      }
      if (!MAIL_ATTRS.has(name)) continue;
      // What the sender wrote under a link is not where the link goes; the real address is set below.
      if (name === 'title' && from.localName === 'a') continue;
      let value = attr.value;
      if (name === 'style') {
        const css = cssUnescape(value);
        // Dead and dangerous CSS from other eras goes; the rest is the sender's layout.
        if (/expression\s*\(|behavior\s*:|-moz-binding|@import/i.test(css)) continue;
        if (COLOURED.test(css)) out.plain = false;
        value = cssUrls(value, imagesOn, out);
      } else if (name === 'bgcolor' || name === 'color') out.plain = false;
      to.setAttribute(name, value);
    }
    // Under the sender's own style, which says the rest of how it is drawn.
    if (background) to.setAttribute('style', `${background};${to.getAttribute('style') || ''}`);
  };
  const size = (node: Element, name: string): number | null => {
    const attr = parseInt(node.getAttribute(name) || '', 10);
    if (!Number.isNaN(attr)) return attr;
    const m = new RegExp(`(?:^|;)\\s*${name}\\s*:\\s*(\\d+)px`, 'i').exec(node.getAttribute('style') || '');
    return m ? Number(m[1]) : null;
  };
  // An image that is not loaded leaves a quiet box of its own size, with its
  // description, rather than the browser's broken-image mark.
  const held = (node: Element): HTMLElement => {
    const box = doc.createElement('span');
    box.setAttribute('data-ms-held', '');
    const w = size(node, 'width');
    const h = size(node, 'height');
    if (w) box.style.width = `${Math.min(w, 600)}px`;
    if (h) box.style.height = `${Math.min(h, 400)}px`;
    box.textContent = (node.getAttribute('alt') || '').slice(0, 80);
    return box;
  };
  const image = (node: Element): HTMLElement | null => {
    const src = (node.getAttribute('src') || '').trim();
    const img = doc.createElement('img');
    copyAttributes(node, img);
    if (RASTER_DATA.test(src)) { img.setAttribute('src', src); return img; }
    if (/^https?:\/\//i.test(src)) {
      if (ownAddress(src)) return null;
      const w = size(node, 'width');
      const h = size(node, 'height');
      const unseen = /display\s*:\s*none|visibility\s*:\s*hidden/i.test(node.getAttribute('style') || '');
      // An image nobody can see exists to report that the mail was opened.
      if ((w !== null && w <= 2) || (h !== null && h <= 2) || unseen) { out.trackers += 1; return null; }
      out.remote += 1;
      if (!imagesOn) return held(node);
      img.setAttribute('src', src);
      img.setAttribute('referrerpolicy', 'no-referrer');
      img.setAttribute('loading', 'lazy');
      return img;
    }
    // An inline image the message did not carry. Any other scheme has no business here.
    if (/^cid:/i.test(src)) return held(node);
    return null;
  };
  // Where a link may go: an http, https, mailto or tel address, or nowhere.
  const linkTarget = (node: Element): URL | null => {
    let url: URL | null = null;
    try { url = new URL((node.getAttribute('href') || '').trim()); } catch { url = null; }
    return url && ['https:', 'http:', 'mailto:', 'tel:'].indexOf(url.protocol) !== -1 ? url : null;
  };
  const link = (url: URL, copy: Element): void => {
    copy.setAttribute('href', url.href);
    // Every link leaves the frame for a tab of its own, and takes nothing with it.
    copy.setAttribute('target', '_blank');
    copy.setAttribute('rel', 'noopener noreferrer nofollow');
    // Hovering a link always shows where it really goes.
    if (url.protocol.indexOf('http') === 0) {
      copy.setAttribute('title', url.href.length > 140 ? `${url.href.slice(0, 137)}…` : url.href);
    }
  };
  const walk = (from: Node, to: Node, depth: number): void => {
    for (const node of Array.from(from.childNodes)) {
      if (node.nodeType === 3) { to.appendChild(doc.createTextNode(node.nodeValue || '')); continue; }
      if (node.nodeType !== 1) continue;
      const element = node as Element;
      const tag = element.localName;
      if (MAIL_DROP.has(tag) || element.namespaceURI !== 'http://www.w3.org/1999/xhtml') continue;
      if (depth > 250) continue;
      if (!MAIL_TAGS.has(tag)) { walk(element, to, depth + 1); continue; }
      if (tag === 'img') { const img = image(element); if (img) to.appendChild(img); continue; }
      const url = tag === 'a' ? linkTarget(element) : null;
      // A link whose address was taken away goes nowhere, and does not look as if it went somewhere.
      const copy = doc.createElement(tag === 'a' && !url ? 'span' : tag);
      copyAttributes(element, copy);
      if (url) link(url, copy);
      walk(element, copy, depth + 1);
      to.appendChild(copy);
      if (!url || url.protocol.indexOf('http') !== 0) continue;
      // Text that names a site, on a link that goes to a different one.
      const shown = misleadingSite(element.textContent, url.hostname);
      if (!shown) continue;
      out.deceptive += 1;
      // Told twice. Next to the link, where the eye is; and in the page's own
      // note above the message, which no styling inside the message can hide.
      const pair = `${shown} → ${url.hostname}`;
      if (out.misleading.length < 4 && out.misleading.indexOf(pair) === -1) out.misleading.push(pair);
      const real = doc.createElement('span');
      real.setAttribute('data-ms-goes', '');
      real.textContent = ` → ${url.hostname}`;
      to.appendChild(real);
    }
  };
  const wrap = doc.createElement('div');
  // The body element's own presentation carries over to the wrapper.
  copyAttributes(parsed.body, wrap);
  walk(parsed.body, wrap, 0);
  out.body.appendChild(wrap);
  return out;
}

// ---- The frame a message is shown in ----

const SYSTEM_FONT = '-apple-system,BlinkMacSystemFont,"SF Pro Text","PingFang SC","Segoe UI",Roboto,"Noto Sans CJK SC","Microsoft YaHei",sans-serif';

interface FrameLook { scheme: string; bg: string; text: string; link: string; line: string; muted: string; warn: string; pad: string }

function frameCss(look: FrameLook): string {
  return `:root{color-scheme:${look.scheme}}`
    + `html{background:${look.bg};overflow-y:hidden}`
    + `body{margin:0;padding:${look.pad};display:flow-root;color:${look.text};font:15px/1.55 ${SYSTEM_FONT}`
    + ';overflow-wrap:break-word;-webkit-text-size-adjust:100%;text-size-adjust:100%}'
    + `a{color:${look.link}}`
    + 'img{max-width:100%;height:auto}'
    + 'pre{white-space:pre-wrap}'
    + `blockquote{margin:.6em 0 .6em .2em;padding-left:.8em;border-left:2px solid ${look.line}}`
    + `[data-ms-held]{display:inline-block;box-sizing:border-box;max-width:100%;min-width:18px;min-height:18px;padding:2px 6px;border-radius:4px;outline:1px dashed ${look.line}`
    + `;outline-offset:-1px;overflow:hidden;color:${look.muted};font:12px/1.4 ${SYSTEM_FONT};vertical-align:middle}`
    + '[data-ms-goes]{white-space:nowrap}';
}

// The mark beside a link that goes elsewhere is styled on the element itself
// and marked important, which a stylesheet in the message cannot outrank.
function goesCss(look: FrameLook): string {
  return ['display:inline', 'visibility:visible', 'opacity:1', 'position:static', 'float:none', 'clip:auto', 'clip-path:none',
    'transform:none', 'max-width:none', 'max-height:none', 'overflow:visible', 'text-indent:0', 'letter-spacing:normal',
    'background:none', `color:${look.warn}`, `font:500 12px/1.4 ${SYSTEM_FONT}`]
    .map((rule) => `${rule} !important`).join(';');
}

export interface FrameState {
  images: boolean;
  /** Whether a layout wider than the frame is scaled down to fit it. */
  fit: boolean;
  overflows?: boolean;
  height?: number;
  changed?: () => void;
  measure?: () => boolean;
  /** Stops the last sizing's timer and observer; replaced on every sizing. */
  stop?: () => void;
}

/** Stop watching a frame's size: its polling timer and its ResizeObserver go with the fill that started them. */
export function releaseFrame(state: FrameState): void {
  state.stop?.();
  state.stop = undefined;
}

/**
 * Called once the frame's own document has loaded: clean the message into
 * it, then size the frame to what it holds. `dark` is how the page looks.
 */
export function fillFrame(frame: HTMLIFrameElement, html: string, state: FrameState, dark: boolean): Cleaned | null {
  let doc: Document | null = null;
  try { doc = frame.contentDocument; } catch { doc = null; }
  if (!doc || !doc.body) return null;
  const clean = cleanMail(html, doc, state.images);
  // A message that sets colours was designed for a light page. On a dark page
  // it keeps its paper; one that sets none takes the page's own colours.
  const paper = dark && !clean.plain;
  frame.classList.toggle('paper', paper);
  const css = getComputedStyle(document.documentElement);
  const token = (name: string): string => css.getPropertyValue(name).trim();
  const look: FrameLook = paper
    ? { scheme: 'light', bg: '#fff', text: '#1a1c20', link: '#3358d4', line: '#d3d7de', muted: '#5a616c', warn: '#8c5204', pad: '14px' }
    : {
      scheme: dark ? 'dark' : 'light', bg: 'transparent', text: token('--ink'), link: token('--accent-text'),
      line: token('--line-strong'), muted: token('--ink-3'), warn: token('--warn'), pad: '0',
    };
  doc.head.replaceChildren();
  const base = doc.createElement('style');
  base.textContent = frameCss(look);
  doc.head.appendChild(base);
  for (const sheetText of clean.styles) {
    const style = doc.createElement('style');
    style.textContent = sheetText;
    doc.head.appendChild(style);
  }
  doc.body.replaceChildren(clean.body);
  const goes = goesCss(look);
  for (const mark of Array.from(doc.querySelectorAll('[data-ms-goes]'))) mark.setAttribute('style', goes);
  sizeFrame(frame, state);
  return clean;
}

export function sizeFrame(frame: HTMLIFrameElement, state: FrameState): void {
  const measure = (): boolean => {
    if (!frame.isConnected) return false;
    let doc: Document | null = null;
    try { doc = frame.contentDocument; } catch { doc = null; }
    if (!doc || !doc.body) return false;
    const root = doc.documentElement;
    const body = doc.body;
    const width = frame.clientWidth;
    if (!width) return true;
    // Measured at its natural size first: a layout wider than the frame is
    // scaled down to fit, the way a mail app shows a desktop newsletter.
    body.style.setProperty('zoom', '');
    const natural = Math.max(root.scrollWidth, body.scrollWidth);
    const overflows = natural > width + 2;
    if (overflows !== state.overflows) { state.overflows = overflows; state.changed?.(); }
    if (overflows && state.fit) body.style.setProperty('zoom', String(Math.max(0.3, width / natural)));
    root.style.overflowX = overflows && !state.fit ? 'auto' : 'hidden';
    const height = Math.ceil(body.getBoundingClientRect().height) + (overflows && !state.fit ? 16 : 0);
    if (Math.abs(height - (state.height ?? 0)) > 1) { state.height = height; frame.style.height = `${Math.max(24, height)}px`; }
    return true;
  };
  // A refill replaces the last sizing: its timer and observer are stopped first, so neither piles up.
  releaseFrame(state);
  state.height = 0;
  state.measure = measure;
  measure();
  // Images arrive after the text. Listeners inside a script-less frame are not
  // dependable in every engine, so the frame is simply measured again for a
  // few seconds, and whenever its width changes.
  let ticks = 0;
  const timer = window.setInterval(() => { ticks += 1; if (!measure() || ticks > 28) clearInterval(timer); }, 250);
  let observer: ResizeObserver | undefined;
  if ('ResizeObserver' in window) {
    try {
      observer = new ResizeObserver(() => { measure(); });
      observer.observe(frame);
    } catch { observer = undefined; /* measured on the timer */ }
  }
  state.stop = () => {
    clearInterval(timer);
    observer?.disconnect();
    observer = undefined;
  };
}

// ---- Plain text: addresses made into links ----

/** A message's plain text as pieces: text, and the addresses in it as links. */
export function linkParts(value: string): Array<{ text: string; href?: string }> {
  const parts: Array<{ text: string; href?: string }> = [];
  const s = String(value);
  const pattern = /https?:\/\/[^\s<>"'　-〿＀-￯]+/g;
  let at = 0;
  let m: RegExpExecArray | null;
  while ((m = pattern.exec(s))) {
    // Punctuation that ends the sentence is not part of the address.
    const raw = m[0].replace(/[.,;:!?)\]}]+$/, '');
    let url: URL | null = null;
    try { url = new URL(raw); } catch { url = null; }
    if (!url) continue;
    if (m.index > at) parts.push({ text: s.slice(at, m.index) });
    parts.push({ text: raw, href: url.href });
    at = m.index + raw.length;
  }
  if (at < s.length) parts.push({ text: s.slice(at) });
  return parts;
}

// ---- Remote images: off until asked, remembered per sender ----

const IMAGE_SENDERS = 'ms-images-from';

export function imageSenders(): string[] {
  try {
    const list: unknown = JSON.parse(localStorage.getItem(IMAGE_SENDERS) ?? localStorage.getItem('imagesFrom') ?? '[]');
    return Array.isArray(list) ? list.filter((entry): entry is string => typeof entry === 'string') : [];
  } catch {
    return [];
  }
}

/**
 * "Always for this sender" is a promise about an address, and an address is
 * only known to be the sender's when the mailbox's own server vouched for it.
 * Anyone can write a From line; without that verdict images stay held.
 */
export function vouchedSender(sender: string | null | undefined, auth: { result?: string } | null | undefined): string {
  if (!auth || auth.result !== 'pass') return '';
  return String(sender || '').toLowerCase();
}

/** Says whether the list holds the sender afterwards: this browser may be unable to keep it. */
export function alwaysImages(sender: string): boolean {
  if (!sender) return false;
  const list = imageSenders().filter((entry) => entry !== sender);
  list.push(sender);
  try { localStorage.setItem(IMAGE_SENDERS, JSON.stringify(list.slice(-200))); } catch { /* not kept */ }
  return imageSenders().indexOf(sender) !== -1;
}

/** The way back: the sender comes off the list, the others on it stay. */
export function neverImages(sender: string): void {
  if (!sender) return;
  try { localStorage.setItem(IMAGE_SENDERS, JSON.stringify(imageSenders().filter((entry) => entry !== sender))); } catch { /* not kept */ }
}
