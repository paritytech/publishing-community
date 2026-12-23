// Safe Markdown rendering for verified articles.
// CommonMark + GFM tables, strikethrough, autolinks (linkify) and task lists.
// Raw HTML is escaped, links are limited to an allowlist of schemes, and an image
// renders as an empty slot (.img-slot, its address in data-src) that the page fills
// itself: published ipfs:// images are fetched and checked against their id, web
// images are never loaded (the page links to them instead).
import MarkdownIt from 'markdown-it';
import type { Env, StateCore, Token } from 'markdown-it';

const ALLOWED_SCHEMES = /^(https?:|mailto:)/i;

export function isAllowedHref(href: string): boolean {
  if (href.startsWith('#')) return href.length > 1;
  return ALLOWED_SCHEMES.test(href.trim());
}

export function slugify(text: string): string {
  return text
    .trim()
    .toLowerCase()
    .replace(/[^\p{L}\p{N}\s_-]/gu, '')
    .replace(/\s+/g, '-');
}

/** DOM id for a heading slug. Prefixed so article content can't collide with app ids. */
export function headingDomId(slug: string): string {
  return `h-${slug}`;
}

/** Route hash for a heading inside an article: keeps the article route intact. */
export function headingHref(articleId: string, slug: string): string {
  return `#${articleId}/${encodeURIComponent(slug)}`;
}

/** The article id travels through markdown-it's render env. */
function articleIdOf(env: Env | undefined): string {
  return String(env?.articleId ?? '');
}

export interface RenderedArticle {
  html: string;
  title: string | null;
  headingSlugs: string[];
}

function escapeAttr(s: string): string {
  return s.replace(/&/g, '&amp;').replace(/"/g, '&quot;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
}

/** GFM-style task list items: "- [ ] todo" / "- [x] done". */
function taskLists(state: StateCore): void {
  const tokens = state.tokens;
  for (let i = 2; i < tokens.length; i++) {
    const inline = tokens[i];
    if (inline.type !== 'inline' || !inline.children?.length) continue;
    if (tokens[i - 1].type !== 'paragraph_open' || tokens[i - 2].type !== 'list_item_open') continue;
    const first = inline.children[0];
    if (first.type !== 'text') continue;
    const m = /^\[([ xX])\][ \t]/.exec(first.content);
    if (!m) continue;

    first.content = first.content.slice(m[0].length);
    const box = new state.Token('task_checkbox', 'input', 0);
    box.meta = { checked: m[1] !== ' ' };
    inline.children.unshift(box);
    tokens[i - 2].attrJoin('class', 'task-item');
    // Mark the enclosing list.
    for (let j = i - 3, depth = 0; j >= 0; j--) {
      const t = tokens[j];
      if (t.type === 'bullet_list_close' || t.type === 'ordered_list_close') depth++;
      if (t.type === 'bullet_list_open' || t.type === 'ordered_list_open') {
        if (depth === 0) {
          if (!String(t.attrGet('class') ?? '').includes('task-list')) t.attrJoin('class', 'task-list');
          break;
        }
        depth--;
      }
    }
  }
}

/**
 * GFM autolinks only: linkify's fuzzy mode also links bare domains ("example.com").
 * Keep a fuzzy match only if its text has a scheme, starts with "www.", or is an email.
 */
function gfmAutolinksOnly(state: StateCore): void {
  for (const tok of state.tokens) {
    if (tok.type !== 'inline' || !tok.children) continue;
    const kids = tok.children;
    for (let k = 0; k + 2 < kids.length; k++) {
      if (kids[k].type !== 'link_open' || kids[k].markup !== 'linkify') continue;
      const text = kids[k + 1].content;
      if (/^[a-z][a-z0-9+.-]*:/i.test(text) || /^www\./i.test(text) || text.includes('@')) continue;
      const plain = new state.Token('text', '', 0);
      plain.content = text;
      kids.splice(k, 3, plain);
    }
  }
}

/**
 * Enforce the link-scheme allowlist after parsing (including linkify and autolinks).
 * Disallowed links keep their label as plain text; the href is dropped.
 */
function blockUnsafeLinks(state: StateCore): void {
  for (const tok of state.tokens) {
    if (tok.type !== 'inline' || !tok.children) continue;
    let blocking = false;
    for (const child of tok.children) {
      if (child.type === 'link_open' && !isAllowedHref(String(child.attrGet('href') ?? ''))) {
        child.type = 'blocked_link_open';
        blocking = true;
      } else if (child.type === 'link_close' && blocking) {
        child.type = 'blocked_link_close';
        blocking = false;
      }
    }
  }
}

function headingIds(state: StateCore): void {
  const seen = new Map<string, number>();
  const tokens = state.tokens;
  for (let i = 0; i < tokens.length; i++) {
    if (tokens[i].type !== 'heading_open') continue;
    const text = (tokens[i + 1].children ?? [])
      .filter((c: Token) => c.type === 'text' || c.type === 'code_inline')
      .map((c: Token) => c.content)
      .join('');
    let slug = slugify(text) || 'section';
    const n = seen.get(slug) ?? 0;
    seen.set(slug, n + 1);
    if (n > 0) slug = `${slug}-${n}`;
    tokens[i].meta = { slug };
    tokens[i].attrSet('id', headingDomId(slug));
    tokens[i].attrSet('tabindex', '-1');
  }
}

function createMarkdown() {
  const md = new MarkdownIt('default', {
    html: false, // raw HTML is shown as text
    linkify: true, // bare URLs become links (still subject to validateLink)
    typographer: false, // never rewrite the signed text
  });
  md.linkify.set({ fuzzyLink: true });
  // Parse every link so blocked ones can still show their label; the allowlist
  // is enforced in blockUnsafeLinks. Images never render a URL at all.
  md.validateLink = () => true;
  md.core.ruler.after('inline', 'task_lists', taskLists);
  md.core.ruler.push('gfm_autolinks_only', gfmAutolinksOnly);
  md.core.ruler.push('block_unsafe_links', blockUnsafeLinks);
  md.core.ruler.push('heading_ids', headingIds);

  const r = md.renderer.rules;

  r.task_checkbox = (tokens, idx) => {
    const checked = Boolean(tokens[idx].meta?.checked);
    return `<input type="checkbox" class="task-checkbox" disabled${checked ? ' checked' : ''} aria-label="${checked ? 'Done' : 'Not done'}"> `;
  };

  r.image = (tokens, idx, options, env, self) => {
    const alt = self.renderInlineAsText(tokens[idx].children ?? [], options, env).trim();
    const src = String(tokens[idx].attrGet('src') ?? '');
    return (
      `<span class="img-slot" data-src="${escapeAttr(src)}" role="img" aria-label="${escapeAttr(alt ? `Image: ${alt}` : 'Image')}">` +
      `<span class="img-alt">${md.utils.escapeHtml(alt || 'Image without description')}</span></span>`
    );
  };

  r.link_open = (tokens, idx, options, env, self) => {
    const tok = tokens[idx];
    const href = String(tok.attrGet('href') ?? '');
    if (href.startsWith('#')) {
      let frag = href.slice(1);
      try {
        frag = decodeURIComponent(frag);
      } catch {
        /* keep raw */
      }
      tok.attrSet('href', headingHref(articleIdOf(env), frag));
      tok.attrSet('data-anchor', frag);
    } else {
      tok.attrSet('target', '_blank');
      tok.attrSet('rel', 'noopener noreferrer nofollow');
    }
    return self.renderToken(tokens, idx, options);
  };

  r.blocked_link_open = () => '<span class="link-blocked" title="Link removed: unsupported address">';
  r.blocked_link_close = () => '</span>';

  r.heading_close = (tokens, idx, options, env, self) => {
    const open = tokens[idx - 2];
    const slug = typeof open?.meta?.slug === 'string' ? (open.meta.slug as string) : undefined;
    const anchor = slug
      ? `<a class="heading-anchor" href="${escapeAttr(headingHref(articleIdOf(env), slug))}" aria-label="Link to this section">#</a>`
      : '';
    return anchor + self.renderToken(tokens, idx, options);
  };

  r.table_open = (tokens, idx, options, _env, self) =>
    `<div class="scroll-x table-wrap" tabindex="0" role="region" aria-label="Table">${self.renderToken(tokens, idx, options)}`;
  r.table_close = (tokens, idx, options, _env, self) => `${self.renderToken(tokens, idx, options)}</div>`;

  return md;
}

const md = createMarkdown();

export function renderArticle(markdown: string, articleId: string): RenderedArticle {
  const env: Env = { articleId };
  const tokens = md.parse(markdown, env);
  const headingSlugs: string[] = [];
  let title: string | null = null;
  for (let i = 0; i < tokens.length; i++) {
    if (tokens[i].type === 'heading_open') {
      headingSlugs.push(String(tokens[i].meta?.slug));
      if (title === null && tokens[i].tag === 'h1') {
        title = md.renderer.renderInlineAsText(tokens[i + 1].children ?? [], md.options, env).trim();
      }
    }
  }
  return { html: md.renderer.render(tokens, md.options, env), title, headingSlugs };
}

// ---------- image sources ----------

function forEachImage(tokens: Token[], fn: (image: Token) => void): void {
  for (const t of tokens) {
    if (t.children) forEachImage(t.children, fn);
    if (t.type === 'image') fn(t);
  }
}

/** Every image address in the article, in order, as the renderer puts it in data-src. */
export function imageSources(markdown: string): string[] {
  const out: string[] = [];
  forEachImage(md.parse(markdown, {}), (t) => out.push(String(t.attrGet('src') ?? '')));
  return out;
}

const IMAGE_DEST = /!\[((?:[^[\]\\]|\\.|\[(?:[^[\]\\]|\\.)*\])*)\]\([ \t]*(<(?:[^<>\n\\]|\\.)*>|(?:[^\s()\\]|\\.|\((?:[^\s()\\]|\\.)*\))+)/g;
const REF_DEST = /^ {0,3}\[(?:[^\]\\]|\\.)+\]:[ \t]*(<(?:[^<>\n\\]|\\.)*>|\S+)/;
const maskCodeSpans = (line: string) => line.replace(/(`+)([^`]|[^`][\s\S]*?[^`])\1(?!`)/g, (m) => ' '.repeat(m.length));

/**
 * Replace image addresses in the article's text (local path → ipfs:// link), changing nothing
 * else. `replace` is keyed by the address as imageSources gives it. Inline images and reference
 * definitions are rewritten; code is left alone. The result is checked: rendered, it must be
 * exactly the original with only those image addresses changed, else nothing is returned.
 */
export function rewriteImageSources(markdown: string, replace: ReadonlyMap<string, string>): { ok: true; markdown: string } | { ok: false; reason: string } {
  if (replace.size === 0) return { ok: true, markdown };
  const tokens = md.parse(markdown, {});
  const codeLines = new Set<number>();
  for (const t of tokens) {
    if ((t.type === 'fence' || t.type === 'code_block') && t.map) for (let l = t.map[0]; l < t.map[1]; l++) codeLines.add(l);
  }
  const normalize = (dest: string) => {
    const bare = dest.startsWith('<') && dest.endsWith('>') ? dest.slice(1, -1) : dest;
    return md.normalizeLink(md.utils.unescapeAll(bare));
  };

  const edits: { start: number; end: number; text: string }[] = [];
  const lineRe = /[^\r\n]*(\r\n|\n|\r|$)/g;
  let lineNo = 0;
  for (let m = lineRe.exec(markdown); m && m[0] !== ''; m = lineRe.exec(markdown), lineNo++) {
    if (codeLines.has(lineNo)) continue;
    const offset = m.index;
    const line = maskCodeSpans(m[0].replace(/(\r\n|\n|\r)$/, ''));
    const consider = (dest: string, at: number) => {
      const to = replace.get(normalize(dest));
      if (to !== undefined) edits.push({ start: offset + at, end: offset + at + dest.length, text: to });
    };
    for (const im of line.matchAll(IMAGE_DEST)) consider(im[2], im.index! + im[0].length - im[2].length);
    const ref = REF_DEST.exec(line);
    if (ref) consider(ref[1], ref[0].length - ref[1].length);
  }
  let out = markdown;
  for (const e of edits.sort((a, b) => b.start - a.start)) out = out.slice(0, e.start) + e.text + out.slice(e.end);

  // Check: the original with image addresses swapped in its parsed form must render the same.
  const env = { articleId: 'check' };
  const expected = md.parse(markdown, env);
  forEachImage(expected, (t) => {
    const to = replace.get(String(t.attrGet('src') ?? ''));
    if (to !== undefined) t.attrSet('src', to);
  });
  const want = md.renderer.render(expected, md.options, env);
  const got = md.renderer.render(md.parse(out, { articleId: 'check' }), md.options, { articleId: 'check' });
  if (want !== got) return { ok: false, reason: 'An image is written in a way this page can’t rewrite safely (for example split over two lines).' };
  return { ok: true, markdown: out };
}
