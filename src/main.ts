import './style.css';
import { attachBylines, showAuthor } from './byline.ts';
import { openEnvelope, ReaderError } from './envelope.ts';
import { looksLikeCid } from './cid.ts';
import { shareUrl } from './config.ts';
import { getBackend } from './host/backend.ts';
import { keyIdentity, resolveAuthor } from './identity.ts';
import { loadArticle } from './loadArticle.ts';
import { headingDomId, renderArticle } from './markdown.ts';
import { fillReaderImages } from './imageSlots.ts';
import { createKeepAlive } from './keepAlive.ts';
import { createVerifyLoader } from './verifyLoader.ts';

// One page, hash routes. #publish shows the publish view; anything else is an article id:
// #<cid> (published on Bulletin), or a built-in article, optionally #<id>/<heading>.
// Old /publish and /publish/ addresses land on #publish.
const PUBLISH_ROUTE = 'publish';
if (location.pathname === '/publish' || location.pathname === '/publish/') location.replace(`/${location.search}#${PUBLISH_ROUTE}`);

const app = document.getElementById('app')!;
const APP_TITLE = 'Web3 Publishing';

let current: { id: string; ok: boolean } | null = null;
let loadSeq = 0;

function parseRoute(): { id: string; anchor: string | null } {
  // Hosts may append "?…" to the hash (dot.li does); it's not part of the route.
  const raw = location.hash.replace(/^#\/?/, '').replace(/\?.*$/, '');
  const slash = raw.indexOf('/');
  const id = decodeSafe(slash === -1 ? raw : raw.slice(0, slash));
  const anchor = slash === -1 ? null : decodeSafe(raw.slice(slash + 1)) || null;
  return { id, anchor };
}

function decodeSafe(s: string): string {
  try {
    return decodeURIComponent(s);
  } catch {
    return s;
  }
}

function el<K extends keyof HTMLElementTagNameMap>(
  tag: K,
  props: Partial<HTMLElementTagNameMap[K]> & { className?: string } = {},
  ...children: (Node | string)[]
): HTMLElementTagNameMap[K] {
  const node = Object.assign(document.createElement(tag), props);
  node.append(...children);
  return node;
}

const ERROR_TITLES: Record<ReaderError['kind'], string> = {
  'unknown-article': 'Article not found',
  'fetch-failed': 'Couldn’t load the article',
  'malformed-json': 'The article file is damaged',
  'invalid-envelope': 'The article envelope is invalid',
  'unsupported-version': 'Unsupported article version',
  'unsupported-algorithm': 'Unsupported signature algorithm',
  'bad-signature': 'Signature doesn’t match',
};

function showError(id: string, err: unknown): void {
  const re =
    err instanceof ReaderError
      ? err
      : new ReaderError('fetch-failed', 'Something went wrong while opening the article.', String(err));
  document.title = `${ERROR_TITLES[re.kind]} · ${APP_TITLE}`;
  const box = el(
    'main',
    { className: `notice error error-${re.kind}`, role: 'alert' },
    el('h1', {}, ERROR_TITLES[re.kind]),
    el('p', {}, re.message),
  );
  if (re.detail) box.append(el('p', { className: 'error-detail' }, re.detail));
  box.append(el('p', { className: 'muted small' }, 'Requested: ', el('code', {}, id)));
  box.append(el('p', {}, el('a', { href: `#${PUBLISH_ROUTE}` }, 'Publish your own article')));
  app.replaceChildren(box);
}

function scrollToAnchor(anchor: string | null, smooth: boolean): void {
  if (!anchor) return;
  const target = document.getElementById(headingDomId(anchor));
  if (!target) return;
  target.scrollIntoView({ behavior: smooth ? 'smooth' : 'auto', block: 'start' });
  target.focus({ preventScroll: true });
}

async function openArticle(id: string, anchor: string | null): Promise<void> {
  const seq = ++loadSeq;
  current = { id, ok: false };
  const loader = createVerifyLoader(id);
  app.replaceChildren(loader.root);
  try {
    const { envelopeText: text, publishedAt } = await loadArticle(id);
    if (seq !== loadSeq) return;
    loader.step('checking');
    const env = openEnvelope(text); // throws unless the signature verifies
    const rendered = renderArticle(env.markdown, id);
    const body = el('div', { className: 'prose' });
    body.innerHTML = rendered.html;

    // Author bar under the title, repeated after an end mark (shared with the publish page).
    const link = looksLikeCid(id) ? shareUrl(id) : `${location.origin}${location.pathname}#${encodeURIComponent(id)}`;
    // Published articles get a small clock: how long Bulletin keeps them, and a link to keep them alive.
    const keep = looksLikeCid(id) ? createKeepAlive(id) : null;
    attachBylines(body, { envelope: env, rawEnvelope: text, author: keyIdentity(env.publicKey), articleId: id, link, publishedAt, keep: keep?.root });
    // The article never waits for the author's name: v2 names come from dotNS through the backend (dot.li,
    // or local placeholders in development), a chain read that takes seconds and has no time limit.
    // The byline starts with the signer's short key, and the name replaces it when it arrives.
    void resolveAuthor(env.version, env.publicKey, async (pk) => (await getBackend()).namesOf(pk)).then(
      (author) => showAuthor(body, author),
      (e) => console.warn('[publish:reader] author lookup failed', e), // the short key stays; the signature is still verified
    );

    await loader.succeed();
    if (seq !== loadSeq) return;
    // Quiet one-line footer: the app's name, and a way to write your own.
    const footer = el(
      'footer',
      { className: 'article-footer' },
      el('a', { className: 'footer-name', href: `#${PUBLISH_ROUTE}` }, 'Web3 Publishing'),
      el('a', { className: 'footer-write', href: `#${PUBLISH_ROUTE}` }, 'Write your own', el('span', { className: 'footer-arrow', ariaHidden: 'true' }, '→')),
    );
    app.replaceChildren(el('main', { className: 'reader' }, el('article', {}, body), footer));
    fillReaderImages(body); // published images load after the text, each checked against its id
    void keep?.check(env.markdown); // after the article is on screen; never blocks reading
    document.title = rendered.title ? `${rendered.title} · ${APP_TITLE}` : APP_TITLE;
    current = { id, ok: true };
    if (anchor) scrollToAnchor(anchor, false);
    else window.scrollTo(0, 0);
  } catch (err) {
    if (seq !== loadSeq) return;
    showError(id, err);
  }
}

let unmountPublish: (() => void) | null = null;

async function showPublish(): Promise<void> {
  if (unmountPublish) return;
  current = null;
  loadSeq++; // drop any article still loading
  const { mountPublish } = await import('./publish/main.ts');
  const now = parseRoute().id;
  if ((now && now !== PUBLISH_ROUTE) || unmountPublish) return; // navigated away while loading
  unmountPublish = mountPublish(app);
}

function route(): void {
  const { id, anchor } = parseRoute();
  // The landing page (no hash) is the publish view; articles are only opened by their id.
  if (id === PUBLISH_ROUTE || !id) {
    void showPublish();
    return;
  }
  if (unmountPublish) {
    unmountPublish();
    unmountPublish = null;
  }
  if (current && current.id === id && current.ok) {
    // Same article: in-article navigation only.
    if (anchor) scrollToAnchor(anchor, true);
    else window.scrollTo({ top: 0, behavior: 'smooth' });
    return;
  }
  void openArticle(id, anchor);
}

window.addEventListener('hashchange', route);
route();
