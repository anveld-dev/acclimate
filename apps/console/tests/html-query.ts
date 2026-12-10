const VOID_TAGS = new Set([
  'area', 'base', 'br', 'col', 'embed', 'hr', 'img', 'input', 'link', 'meta', 'param', 'source',
  'track', 'wbr',
]);

const NAMED_ENTITIES: Record<string, string> = {
  amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: '\u00a0',
};

function decodeEntities(raw: string): string {
  return raw.replace(/&(#x[0-9a-fA-F]+|#\d+|[a-zA-Z]+);/g, (full, entity: string) => {
    if (entity[0] === '#') {
      const hex = entity[1] === 'x' || entity[1] === 'X';
      const code = Number.parseInt(entity.slice(hex ? 2 : 1), hex ? 16 : 10);
      return code >= 0 && code <= 0x10ffff ? String.fromCodePoint(code) : full;
    }
    return NAMED_ENTITIES[entity] ?? full;
  });
}

export class HtmlNode {
  readonly tag: string;
  readonly attrs: Record<string, string>;
  readonly children: HtmlNode[] = [];
  private readonly nodes: (HtmlNode | string)[] = [];

  constructor(tag: string, attrs: Record<string, string> = {}) {
    this.tag = tag;
    this.attrs = attrs;
  }

  appendChild(child: HtmlNode | string) {
    this.nodes.push(child);
    if (child instanceof HtmlNode) this.children.push(child);
  }

  text(): string {
    return this.nodes.map((n) => (typeof n === 'string' ? n : n.text())).join('');
  }

  attr(name: string): string | undefined {
    return this.attrs[name.toLowerCase()];
  }

  hasClass(cls: string): boolean {
    const value = this.attrs.class;
    return value ? value.split(/\s+/).includes(cls) : false;
  }

  findAll(pred: (el: HtmlNode) => boolean): HtmlNode[] {
    const matches: HtmlNode[] = [];
    for (const child of this.children) {
      if (pred(child)) matches.push(child);
      matches.push(...child.findAll(pred));
    }
    return matches;
  }

  find(pred: (el: HtmlNode) => boolean): HtmlNode | undefined {
    for (const child of this.children) {
      if (pred(child)) return child;
      const nested = child.find(pred);
      if (nested) return nested;
    }
    return undefined;
  }

  byTag(tag: string): HtmlNode[] {
    const target = tag.toLowerCase();
    return this.findAll((el) => el.tag === target);
  }

  byAttr(name: string, val?: string | RegExp): HtmlNode[] {
    const key = name.toLowerCase();
    return this.findAll((el) => {
      const actual = el.attrs[key];
      if (actual === undefined) return false;
      if (val === undefined) return true;
      return val instanceof RegExp ? val.test(actual) : actual === val;
    });
  }

  byRole(role: string): HtmlNode[] {
    return this.byAttr('role', role);
  }

  byId(id: string): HtmlNode | undefined {
    return this.find((el) => el.attrs.id === id);
  }
}

function parseAttributes(markup: string, start: number) {
  const attrs: Record<string, string> = {};
  let i = start;
  const len = markup.length;
  while (i < len) {
    while (i < len && /\s/.test(markup[i])) i++;
    if (i >= len || markup[i] === '>') return { attrs, end: i + 1, selfClosing: false };
    if (markup[i] === '/' && markup[i + 1] === '>') return { attrs, end: i + 2, selfClosing: true };
    const nameStart = i;
    while (i < len && !/[\s=/>]/.test(markup[i])) i++;
    if (i === nameStart) { i++; continue; }
    const name = markup.slice(nameStart, i).toLowerCase();
    while (i < len && /\s/.test(markup[i])) i++;
    let value = '';
    if (markup[i] === '=') {
      i++;
      while (i < len && /\s/.test(markup[i])) i++;
      const quote = markup[i];
      if (quote === '"' || quote === "'") {
        const valStart = ++i;
        while (i < len && markup[i] !== quote) i++;
        value = decodeEntities(markup.slice(valStart, i));
        if (i < len) i++;
      } else {
        const valStart = i;
        while (i < len && !/[\s>]/.test(markup[i]) && !(markup[i] === '/' && markup[i + 1] === '>')) i++;
        value = decodeEntities(markup.slice(valStart, i));
      }
    }
    if (!(name in attrs)) attrs[name] = value;
  }
  return { attrs, end: i, selfClosing: false };
}

export function parseHtml(markup: string): HtmlNode {
  const root = new HtmlNode('#root');
  const stack: HtmlNode[] = [root];
  let i = 0;
  const len = markup.length;
  while (i < len) {
    const lt = markup.indexOf('<', i);
    if (lt === -1) { stack[stack.length - 1].appendChild(decodeEntities(markup.slice(i))); break; }
    if (lt > i) stack[stack.length - 1].appendChild(decodeEntities(markup.slice(i, lt)));
    if (markup.startsWith('<!--', lt)) {
      const close = markup.indexOf('-->', lt + 4);
      i = close === -1 ? len : close + 3;
    } else if (markup[lt + 1] === '!' || markup[lt + 1] === '?') {
      const close = markup.indexOf('>', lt + 2);
      i = close === -1 ? len : close + 1;
    } else if (markup[lt + 1] === '/') {
      const close = markup.indexOf('>', lt + 2);
      i = close === -1 ? len : close + 1;
      const tag = markup.slice(lt + 2, close === -1 ? len : close).trim().toLowerCase();
      for (let idx = stack.length - 1; idx >= 1; idx--) {
        if (stack[idx].tag === tag) { stack.length = idx; break; }
      }
    } else {
      let nameEnd = lt + 1;
      while (nameEnd < len && /[A-Za-z0-9:-]/.test(markup[nameEnd])) nameEnd++;
      if (nameEnd === lt + 1) { stack[stack.length - 1].appendChild('<'); i = lt + 1; continue; }
      const tag = markup.slice(lt + 1, nameEnd).toLowerCase();
      const { attrs, end, selfClosing } = parseAttributes(markup, nameEnd);
      i = end;
      const node = new HtmlNode(tag, attrs);
      stack[stack.length - 1].appendChild(node);
      if (!selfClosing && !VOID_TAGS.has(tag)) {
        if (tag === 'script' || tag === 'style') {
          const closeMatch = new RegExp(`</${tag}\\s*>`, 'i').exec(markup.slice(i));
          node.appendChild(markup.slice(i, closeMatch ? i + closeMatch.index : len));
          i = closeMatch ? i + closeMatch.index + closeMatch[0].length : len;
        } else {
          stack.push(node);
        }
      }
    }
  }
  return root;
}
