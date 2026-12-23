// Publish utility: drop a Markdown file and it renders full-page, exactly as the reader will
// show it. A bar fixed to the bottom of the screen offers Replace and the Publish menu.
// "Publish" = sign a v2 envelope (dot.li, or local keys outside it), verify it with the reader's
// own parser, then store it on Bulletin through dot.li. Two pure state machines drive it:
// session.ts (accounts) and flow.ts (one publish attempt). Every step goes to the diagnostics log.
import './publish.css';
import { blake2b } from '@noble/hashes/blake2.js';
import { attachBylines, insertAfterTitle, unsignedAvatar } from '../byline.ts';
import { CONFIG, shareUrl } from '../config.ts';
import { logAsText, logEntries, onLog, trace } from '../debugLog.ts';
import { bytesToHex } from '../envelope.ts';
import { getBackend, type Account, type Backend } from '../host/backend.ts';
import { problemMessage } from '../host/problems.ts';
import { shortKey, type AuthorIdentity } from '../identity.ts';
import { fillPublishedSlot, imageSlots, setSlot, showSlotImage, showUnpublishedSlot, slotSrc } from '../imageSlots.ts';
import { cidFromImageSrc, formatBytes, imageSrcFor, isLocalImageSrc, matchImageFile, normalizeImagePath, webImageUrl } from '../images.ts';
import { headingDomId, imageSources, renderArticle, rewriteImageSources } from '../markdown.ts';
import { initialPublish, isBusy, publishNext, signingPayload, type PublishEvent, type PublishState } from './flow.ts';
import { articleIdFor, checkArticle, decodeMarkdownFile, FileProblem, isMarkdownName, type ArticleCheck, type MarkdownFileInfo } from './markdownFile.ts';
import { ImageProblem, prepareImage, type PreparedImage } from './prepareImage.ts';
import { initialSession, menuEntry, sessionNext, type Session, type SessionEvent } from './session.ts';

/** Order of the choices in the "Publish as" menu. */
const MENU_ACCOUNTS: Account[] = ['identity', 'product'];
/** The publish view's route; in-article links in the preview are #publish/<heading>. */
export const PUBLISH_ROUTE = 'publish';

type Published = Extract<PublishState, { s: 'published' }>;

interface State {
  file: MarkdownFileInfo | null;
  check: ArticleCheck | null;
  articleId: string;
  fileError: string | null;
  /** Accounts (session.ts). */
  session: Session;
  /** The current publish attempt (flow.ts). */
  flow: PublishState;
  /** The diagnostics panel is expanded. */
  diagnosticsOpen: boolean;
  /** The author chose to publish despite the warnings shown above the article. */
  warningsSkipped: boolean;
  /** The "Publish as" menu is open. */
  menuOpen: boolean;
  /** Something is being dragged over the page; `images` when it's only images. */
  dragging: false | 'files' | 'images';
  /** Files for the article's images, by the image address as written in the article. */
  images: Map<string, ImageEntry>;
}

type ImageEntry =
  | { s: 'preparing'; name: string }
  | { s: 'ready'; name: string; image: PreparedImage }
  | { s: 'error'; name: string; message: string };

/** A dropped file, with its path inside a dropped folder (else just its name). */
interface DroppedFile {
  file: File;
  path: string;
}

const state: State = {
  file: null,
  check: null,
  articleId: 'article',
  fileError: null,
  session: initialSession,
  flow: initialPublish,
  diagnosticsOpen: false,
  warningsSkipped: false,
  menuOpen: false,
  dragging: false,
  images: new Map(),
};

let app: HTMLElement = document.body;
const showDiagnostics = CONFIG.debug || new URLSearchParams(location.search).has('debug');
let backend: Backend | null = null;
/** A selector to focus after the next render (the page is rebuilt on every change). */
let focusAfterRender: string | null = null;
/** The rendered article is rebuilt only when the file or the published result changes. */
let articleCache: { file: MarkdownFileInfo; published: Published | null; el: HTMLElement } | null = null;

// ---------- small DOM helpers ----------

function h<K extends keyof HTMLElementTagNameMap>(
  tag: K,
  className = '',
  ...children: (Node | string | null | false)[]
): HTMLElementTagNameMap[K] {
  const node = document.createElement(tag);
  if (className) node.className = className;
  for (const c of children) if (c !== null && c !== false) node.append(c);
  return node;
}

function button(label: string, className: string, onClick: () => void, disabled = false): HTMLButtonElement {
  const b = h('button', className, label);
  b.type = 'button';
  b.disabled = disabled;
  b.addEventListener('click', onClick);
  return b;
}

/** A hidden file input: the article (and its images, selected together), or one image for `target`. */
function fileInput(target?: string): HTMLInputElement {
  const input = h('input', 'visually-hidden');
  input.type = 'file';
  input.accept =
    target === undefined
      ? '.md,.markdown,.mdown,.txt,text/markdown,text/plain,image/png,image/jpeg,image/gif,image/webp,image/avif'
      : 'image/png,image/jpeg,image/gif,image/webp,image/avif';
  input.multiple = target === undefined;
  input.disabled = isBusy(state.flow);
  input.addEventListener('change', () => {
    const files = [...(input.files ?? [])].map((file) => ({ file, path: file.name }));
    if (files.length) void takeFiles(files, target);
  });
  return input;
}

/** A hidden input for the article's missing images: its whole folder, or several image files. */
function missingImagesInput(pick: 'folder' | 'files'): HTMLInputElement {
  const input = h('input', 'visually-hidden');
  input.type = 'file';
  input.multiple = true;
  if (pick === 'folder') input.webkitdirectory = true;
  else input.accept = 'image/png,image/jpeg,image/gif,image/webp,image/avif';
  input.disabled = isBusy(state.flow);
  input.addEventListener('change', () => {
    const files = [...(input.files ?? [])].map((file) => ({ file, path: file.webkitRelativePath || file.name }));
    if (files.length) findImages(files);
  });
  return input;
}

const kb = (n: number) => (n < 1000 ? `${n} bytes` : `${(n / 1000).toFixed(1)} KB`);

function set(patch: Partial<State>): void {
  Object.assign(state, patch);
  render();
}

const published = (): Published | null => (state.flow.s === 'published' ? state.flow : null);

function sessionEvent(event: SessionEvent): void {
  const next = sessionNext(state.session, event);
  trace('session', event.type, { event, identity: next.identity.s, product: next.product.s });
  set({ session: next });
}

function flowEvent(event: PublishEvent): void {
  const next = publishNext(state.flow, event);
  trace('flow', `${event.type}: ${state.flow.s} → ${next.s}`, next.s === 'failed' ? next : undefined);
  set({ flow: next });
}

// ---------- actions ----------

/** Read a new article. Images for the old one are dropped. */
async function takeMarkdown(file: File): Promise<boolean> {
  let info: MarkdownFileInfo;
  try {
    info = decodeMarkdownFile(file.name, new Uint8Array(await file.arrayBuffer()));
  } catch (e) {
    set({ fileError: e instanceof FileProblem ? e.message : `Couldn’t read the file: ${String(e)}` });
    return false;
  }
  const check = checkArticle(info.markdown, PUBLISH_ROUTE);
  const articleId = articleIdFor(check.title, info.name);
  for (const entry of state.images.values()) if (entry.s === 'ready') URL.revokeObjectURL(entry.image.url);
  uploadedImages.clear();
  pasteTarget = null;
  // Re-render the preview with the real id so in-article links point at its headings.
  set({
    file: info,
    check,
    articleId,
    fileError: null,
    flow: publishNext(state.flow, { type: 'reset' }),
    warningsSkipped: false,
    menuOpen: false,
    images: new Map(),
  });
  history.replaceState(null, '', `${location.pathname}${location.search}#${PUBLISH_ROUTE}`);
  window.scrollTo(0, 0);
  return true;
}

/**
 * Files dropped or chosen: an article (.md), images, or both (also a whole folder). Images go to
 * the article image with the same file name, or to `target` (the placeholder they were dropped on).
 */
async function takeFiles(files: DroppedFile[], target?: string): Promise<void> {
  if (isBusy(state.flow) || published() && !files.some((f) => isMarkdownName(f.file.name))) return;
  const articles = files.filter((f) => isMarkdownName(f.file.name));
  const images = files.filter((f) => !isMarkdownName(f.file.name));
  if (articles.length) {
    if (!(await takeMarkdown(articles[0].file))) return;
    if (articles.length > 1) set({ fileError: `Only “${articles[0].file.name}” was used. Drop one article at a time.` });
  }
  if (!images.length) return;
  if (!state.file) return set({ fileError: 'Drop the article (.md) first, or together with its images.' });

  if (target !== undefined) return assignImage(target, images[0]);
  const used = new Set<DroppedFile>();
  for (const src of imageAddresses()) {
    if (state.images.get(src)?.s === 'ready' && !articles.length) continue;
    const match = matchImageFile(src, images, articles[0]?.path);
    if (match) {
      used.add(match);
      void assignImage(src, match);
    }
  }
  // A folder may hold anything; only files the author picked one by one are worth a message.
  const unused = images.filter((f) => !used.has(f) && !f.path.includes('/'));
  if (unused.length) {
    const names = unused.slice(0, 3).map((f) => `“${f.file.name}”`).join(', ') + (unused.length > 3 ? ` and ${unused.length - 3} more` : '');
    set({ fileError: `${names} ${unused.length === 1 ? 'doesn’t' : 'don’t'} match an image in the article. Drop an image onto its placeholder to use it there.` });
  }
}

/**
 * "Find images": fill the article's missing local images from its folder (or from chosen files).
 * Only the images the article names are read. The article stays as it is, even if the folder has it too.
 */
function findImages(files: DroppedFile[]): void {
  if (!state.file || isBusy(state.flow) || published()) return;
  const { name, bytes } = state.file;
  const here = files.filter((f) => f.file.name === name && f.file.size === bytes);
  const articlePath = here.length === 1 ? here[0].path : undefined;
  const images = files.filter((f) => !isMarkdownName(f.file.name));
  const notFound: string[] = [];
  for (const src of missingImages()) {
    const match = matchImageFile(src, images, articlePath);
    if (match) void assignImage(src, match);
    else notFound.push(normalizeImagePath(src));
  }
  if (!notFound.length) return;
  const names = notFound.slice(0, 3).map((n) => `“${n}”`).join(', ') + (notFound.length > 3 ? ` and ${notFound.length - 3} more` : '');
  set({ fileError: `${names} ${notFound.length === 1 ? 'wasn’t' : 'weren’t'} there. Try the folder that holds the article and its images.` });
}

/** Prepare one file for one image address (resize, re-save without metadata). */
async function assignImage(src: string, dropped: DroppedFile): Promise<void> {
  const name = dropped.file.name;
  const old = state.images.get(src);
  if (old?.s === 'ready') URL.revokeObjectURL(old.image.url);
  state.images.set(src, { s: 'preparing', name });
  set({ fileError: null });
  updateSlots();
  let entry: ImageEntry;
  try {
    const image = await prepareImage(dropped.file, name);
    trace('images', `prepared ${name}`, { src, type: image.type, size: `${image.width}×${image.height}`, bytes: image.bytes.length, original: image.originalBytes, cid: image.cid });
    entry = { s: 'ready', name, image };
  } catch (e) {
    entry = { s: 'error', name, message: e instanceof ImageProblem ? e.message : `“${name}” couldn’t be prepared: ${String(e)}` };
  }
  if (state.images.get(src)?.name !== name) return; // replaced meanwhile
  state.images.set(src, entry);
  set({});
  updateSlots();
}

/** Every image address in the article that isn't published yet (local paths and web addresses). */
function imageAddresses(): string[] {
  if (!state.file) return [];
  return [...new Set(imageSources(state.file.markdown).filter((src) => src && !cidFromImageSrc(src)))];
}

/** Images still without a usable file (one being prepared has its file). */
const withoutFile = () => imageAddresses().filter((src) => !['ready', 'preparing'].includes(state.images.get(src)?.s ?? ''));
/** Local images the author can add from the article's folder. */
const missingImages = () => withoutFile().filter(isLocalImageSrc);
/** Images the article links to elsewhere: never downloaded, the author can add a copy. */
const webImages = () => withoutFile().filter((src) => !isLocalImageSrc(src));
const preparingImages = () => [...state.images.values()].some((e) => e.s === 'preparing');

/** Warnings shown above the article; publishing waits for them unless skipped. */
function warnings(check: ArticleCheck): (string | HTMLElement)[] {
  const out: (string | HTMLElement)[] = [...check.notes];
  const missing = missingImages().length;
  if (missing) {
    const files = h('label', 'text-action', missingImagesInput('files'), 'choose the image files');
    out.push(h('span', '', `${missing === 1 ? '1 image needs' : `${missing} images need`} a file. Use “Find images” below and choose the article’s folder, or `, files, '. Nothing is uploaded until you publish.'));
  }
  const web = webImages().length;
  if (web) out.push(`${web === 1 ? '1 image is' : `${web} images are`} on another website, not on Polkadot. Readers only get ${web === 1 ? 'a link to it unless you add a copy' : 'links to them unless you add copies'} here.`);
  return out;
}

/** Session start: pick dot.li or the local backend and load the product account (no prompt). */
async function startSession(): Promise<void> {
  trace('config', 'build settings', CONFIG);
  backend = await getBackend();
  sessionEvent({ type: 'backend', kind: backend.kind });
  void backend.productPublicKey().then((result) => sessionEvent({ type: 'product', result }));
  if (state.menuOpen) requestIdentity(); // the menu was opened before the backend was ready
}

/** First time the Publish menu opens: ask dot.li who the user is (this is what prompts). */
function requestIdentity(): void {
  if (!backend || state.session.identity.s !== 'idle') return;
  sessionEvent({ type: 'identityRequested' });
  void loadIdentity();
}

/** username (getUserId) → its owner account on dotNS (lite usernames only, see session.ts). */
async function loadIdentity(): Promise<void> {
  if (!backend) return;
  const result = await backend.username();
  sessionEvent({ type: 'username', result });
  if (state.session.identity.s !== 'resolving' || !result.ok) return;
  const owner = await backend.ownerOf(result.value);
  sessionEvent({ type: 'owner', username: result.value, result: owner });
}

async function login(): Promise<void> {
  if (!backend) return;
  sessionEvent({ type: 'loginStarted' });
  const result = await backend.login();
  sessionEvent({ type: 'login', result });
  if (state.session.identity.s === 'loading') void loadIdentity();
}

/** Images already stored on Bulletin during this draft (by CID), so a retry skips them. */
const uploadedImages = new Set<string>();
/** What the current attempt publishes: the article with ipfs:// image links, and those images. */
let pending: { account: Account; publicKey: string; markdown: string; images: PreparedImage[] } | null = null;

/**
 * One click in the menu: upload the images, put their ipfs:// links into the article, sign it
 * (dot.li), verify it (pure, in flow.ts), then upload it.
 */
async function publish(account: Account): Promise<void> {
  const entry = menuEntry(account, state.session);
  if (!state.file || !backend || isBusy(state.flow) || entry.action !== 'publish' || !entry.publicKey) return;
  state.menuOpen = false;

  const links = new Map<string, string>();
  const images = new Map<string, PreparedImage>();
  for (const src of imageAddresses()) {
    const e = state.images.get(src);
    if (e?.s !== 'ready') continue; // skipped: stays as written, and readers see its description
    links.set(src, imageSrcFor(e.image.cid));
    images.set(e.image.cid, e.image);
  }
  const rewritten = rewriteImageSources(state.file.markdown, links);
  if (!rewritten.ok) return set({ fileError: rewritten.reason });
  if (links.size) trace('images', 'article with image links', { links: Object.fromEntries(links) });

  const toUpload = [...images.values()].filter((i) => !uploadedImages.has(i.cid));
  pending = { account, publicKey: entry.publicKey, markdown: rewritten.markdown, images: toUpload };
  flowEvent({ type: 'start', account, images: toUpload.length });
  await continuePublish();
}

/** Run the current attempt from wherever it is: images, then signing, then the article. */
async function continuePublish(): Promise<void> {
  if (!pending || !backend) return;
  const { account, publicKey, markdown } = pending;
  while (state.flow.s === 'uploadingImages') {
    const next = pending.images.find((i) => !uploadedImages.has(i.cid));
    if (!next) break;
    trace('images', `upload ${next.cid}`, { bytes: next.bytes.length });
    const result = await backend.upload(next.bytes);
    if (!result.ok) return flowEvent({ type: 'imageFailed', problem: result.problem });
    if (result.value !== next.hash) trace('images', '⚠ dot.li key differs from the image hash', { host: result.value, local: next.hash });
    uploadedImages.add(next.cid);
    flowEvent({ type: 'imageUploaded' });
  }
  if (state.flow.s !== 'signing') return;

  const payload = signingPayload(publicKey, markdown);
  trace('flow', 'payload to sign', { account, publicKey, payload });
  const signed = await backend.sign(account, publicKey, payload);
  if (!signed.ok) return flowEvent({ type: 'signFailed', problem: signed.problem });
  flowEvent({ type: 'signature', publicKey, markdown, signature: signed.value });
  await upload();
}

function retryImages(): void {
  flowEvent({ type: 'retry' });
  void continuePublish();
}

/** Upload the signed envelope; also used by Retry (same envelope, no new signature). */
async function upload(): Promise<void> {
  if (state.flow.s !== 'uploading' || !backend) return;
  const bytes = new TextEncoder().encode(state.flow.signed.json);
  const localHash = bytesToHex(blake2b(bytes, { dkLen: 32 }));
  trace('flow', 'upload', { attempt: state.flow.attempt, bytes: bytes.length, localHash });
  const result = await backend.upload(bytes);
  if (!result.ok) return flowEvent({ type: 'uploadFailed', problem: result.problem });
  if (result.value !== localHash) trace('flow', '⚠ dot.li key differs from the local blake2b-256 of the file', { host: result.value, localHash });
  focusAfterRender = '#copy-link';
  flowEvent({ type: 'uploaded', hash: result.value, at: new Date().toISOString() });
}

function retryUpload(): void {
  flowEvent({ type: 'retry' });
  void upload();
}

/** Who the byline shows once published: the dotNS name for the identity account, the key otherwise. */
function publishedAuthor(p: Published): AuthorIdentity {
  const i = state.session.identity;
  if (p.account === 'identity' && i.s === 'ready') return { name: i.username, source: 'dotns' };
  return { name: shortKey(p.signed.envelope.publicKey), source: 'key' };
}

// ---------- the article, full page ----------

/** Placeholder where the author bar will appear once the article is signed. */
function draftBar(): HTMLElement {
  const face = h('span', 'avatar-face draft-face', '?');
  const avatar = h('span', 'avatar', face);
  avatar.setAttribute('aria-hidden', 'true');
  return h(
    'div',
    'byline-block draft-block',
    h(
      'div',
      'verify-bar',
      h('div', 'bar-author', avatar, h('span', 'author-name draft-name', 'Unsigned draft')),
      h('span', 'draft-hint', 'Not published yet'),
    ),
  );
}

function articleView(file: MarkdownFileInfo, check: ArticleCheck, published: Published | null): HTMLElement {
  if (articleCache && articleCache.file === file && articleCache.published === published) return articleCache.el;
  const body = h('div', 'prose');
  // The reader's own safe renderer; once published, exactly the signed text (with ipfs:// images).
  body.innerHTML = published ? renderArticle(published.signed.envelope.markdown, PUBLISH_ROUTE).html : check.html;
  if (published) {
    attachBylines(body, {
      envelope: published.signed.envelope,
      rawEnvelope: published.signed.json,
      author: publishedAuthor(published),
      articleId: state.articleId,
      link: shareUrl(published.cid),
      publishedAt: published.at.slice(0, 10),
    });
  } else {
    insertAfterTitle(body, draftBar());
  }
  const el = h('article', '', body);
  articleCache = { file, published, el };
  updateSlots();
  return el;
}

// ---------- images in the preview ----------

const preparedByCid = (cid: string): PreparedImage | null => {
  for (const e of state.images.values()) if (e.s === 'ready' && e.image.cid === cid) return e.image;
  return null;
};

/** One placeholder an image can be dropped on, or chosen for. */
function droppable(slot: HTMLElement, src: string, note: string, invalid = false): void {
  setSlot(slot, invalid ? 'invalid' : 'droppable', note);
  const name = normalizeImagePath(src).split('/').pop() || 'the image';
  const choose = h('label', 'img-choose text-action', fileInput(src), 'choose a file');
  const url = webImageUrl(src);
  const hint = url
    ? h(
        'span',
        'img-hint',
        `This image is on ${url.host}, not on Polkadot. Readers only get a link to it unless you add a copy: `,
        button('open the image', 'img-choose text-action', () => {
          setPasteTarget(src);
          void backend?.openApp(url.href);
        }),
        ', copy it, then paste or drop it here, or ',
        choose,
        '.',
      )
    : h('span', 'img-hint', `Drop or paste ${name} here, or `, choose);
  const line = slot.querySelector('.img-note');
  if (line) line.append(hint);
  else slot.append(h('span', 'img-note', hint)); // no message: the hint is the only line
}

/** The placeholder a pasted image goes to: the last one the author clicked (its address in the article). */
let pasteTarget: string | null = null;

/** The placeholders still waiting for a file. */
const openSlots = (): HTMLElement[] =>
  articleCache && !published() ? imageSlots(articleCache.el).filter((s) => s.matches('.is-droppable, .is-invalid')) : [];

function setPasteTarget(src: string | null): void {
  pasteTarget = src;
  for (const slot of openSlots()) slot.classList.toggle('is-target', slotSrc(slot) === src);
}

/** An image pasted anywhere goes to the clicked placeholder, or to the only one left. */
function pasteImage(e: ClipboardEvent): void {
  const file = [...(e.clipboardData?.files ?? [])].find((f) => f.type.startsWith('image/'));
  const open = [...new Set(openSlots().map(slotSrc))];
  if (!file || !open.length || isBusy(state.flow)) return;
  e.preventDefault();
  const target = pasteTarget !== null && open.includes(pasteTarget) ? pasteTarget : open.length === 1 ? open[0] : null;
  if (target === null) return set({ fileError: 'Click the placeholder this image belongs to, then paste again.' });
  setPasteTarget(null);
  void assignImage(target, { file, path: file.name });
}

/** "Fix them": bring the first image that is on a website into view, ready for a paste. */
function showFirstWebImage(): void {
  const slot = openSlots().find((s) => !isLocalImageSrc(slotSrc(s)));
  if (!slot) return;
  setPasteTarget(slotSrc(slot));
  slot.scrollIntoView({ behavior: 'smooth', block: 'center' });
}

/** Show each image of the preview: its prepared file, a placeholder, or (published) from Bulletin. */
function updateSlots(): void {
  const root = articleCache?.el;
  if (!root) return;
  for (const slot of imageSlots(root)) {
    const src = slotSrc(slot);
    const cid = cidFromImageSrc(src);
    if (cid) {
      const local = preparedByCid(cid);
      if (local) {
        if (slot.dataset.shown !== local.url) showSlotImage(slot, local.url, local.width, local.height);
        slot.dataset.shown = local.url;
      } else if (!slot.dataset.shown) {
        slot.dataset.shown = cid;
        fillPublishedSlot(slot, cid);
      }
      continue;
    }
    const entry = state.images.get(src);
    const key = entry?.s === 'ready' ? entry.image.url : `${entry?.s ?? 'none'}:${entry?.name ?? ''}`;
    if (slot.dataset.shown === key) continue;
    slot.dataset.shown = key;
    if (entry?.s === 'ready') showSlotImage(slot, entry.image.url, entry.image.width, entry.image.height);
    else if (published()) showUnpublishedSlot(slot); // as readers see it
    else if (entry?.s === 'preparing') setSlot(slot, 'preparing', `Preparing ${entry.name}…`);
    else if (entry?.s === 'error') droppable(slot, src, entry.message, true);
    else droppable(slot, src, '');
  }
}

// ---------- the bottom bar ----------

function fileFacts(file: MarkdownFileInfo): string {
  const ready = [...state.images.values()].flatMap((e) => (e.s === 'ready' ? [e.image] : []));
  if (!ready.length) return `${file.name} · ${kb(file.bytes)}`;
  const size = ready.reduce((n, i) => n + i.bytes.length, 0);
  const original = ready.reduce((n, i) => n + i.originalBytes, 0);
  const saved = original > size * 1.2 ? ` (from ${formatBytes(original)})` : '';
  return `${file.name} · ${kb(file.bytes)} · ${ready.length === 1 ? '1 image' : `${ready.length} images`} · ${formatBytes(size)}${saved}`;
}

function replaceAction(): HTMLElement {
  return h('label', `text-action${isBusy(state.flow) ? ' is-inactive' : ''}`, fileInput(), 'Replace');
}

function openMenu(open: boolean): void {
  focusAfterRender = open ? '.publish-option:not(:disabled)' : '#publish-trigger';
  set({ menuOpen: open });
  if (open) requestIdentity();
}

/** One choice in the menu: the author exactly as readers will see it (from session.ts). */
function menuOption(account: Account): HTMLElement {
  const entry = menuEntry(account, state.session);
  const onClick = () => {
    if (entry.action === 'publish') void publish(account);
    else if (entry.action === 'login') void login();
  };
  const item = button('', 'publish-option', onClick, entry.action === null);
  item.id = `publish-option-${account}`;
  item.setAttribute('role', 'menuitem');
  let avatar: HTMLElement;
  if (entry.publicKey) {
    avatar = unsignedAvatar(entry.publicKey, entry.keyOnly ? '' : entry.name);
  } else {
    avatar = h('span', 'avatar', h('span', 'avatar-face draft-face', entry.action === 'login' ? '→' : '…'));
    avatar.setAttribute('aria-hidden', 'true');
  }
  item.append(
    avatar,
    h(
      'span',
      'publish-option-text',
      h('span', entry.keyOnly ? 'publish-option-name is-key' : 'publish-option-name', entry.name),
      h('span', 'publish-option-sub', entry.hint),
    ),
  );
  return item;
}

/** One Publish button; it opens a "Publish as" menu with both accounts. */
function publishMenu(): HTMLElement {
  const { menuOpen, flow } = state;
  const preparing = preparingImages();
  const busy = isBusy(flow) || preparing;
  const label =
    flow.s === 'uploadingImages'
      ? `Uploading images ${flow.done + 1}/${flow.total}…`
      : flow.s === 'signing'
        ? 'Signing…'
        : flow.s === 'uploading'
          ? 'Publishing…'
          : preparing
            ? 'Preparing images…'
            : 'Publish';
  const trigger = button(label, 'primary publish-trigger', () => openMenu(!state.menuOpen), busy);
  trigger.id = 'publish-trigger';
  trigger.setAttribute('aria-haspopup', 'menu');
  trigger.setAttribute('aria-expanded', String(menuOpen));
  if (!busy) {
    const caret = h('span', 'publish-caret', '▾');
    caret.setAttribute('aria-hidden', 'true');
    trigger.append(caret);
  }
  trigger.addEventListener('keydown', (e) => {
    if ((e.key === 'ArrowUp' || e.key === 'ArrowDown') && !state.menuOpen) {
      e.preventDefault();
      openMenu(true);
    }
  });
  const wrap = h('div', 'publish-menu-wrap', trigger);
  if (!menuOpen || busy) return wrap;

  const title = h('div', 'publish-menu-title', 'Publish as');
  title.id = 'publish-menu-title';
  const menu = h('div', 'publish-menu', title, ...MENU_ACCOUNTS.map(menuOption));
  menu.id = 'publish-menu';
  menu.setAttribute('role', 'menu');
  menu.setAttribute('aria-labelledby', title.id);
  trigger.setAttribute('aria-controls', menu.id);
  menu.addEventListener('keydown', (e) => {
    const items = [...menu.querySelectorAll<HTMLButtonElement>('.publish-option:not(:disabled)')];
    const at = items.indexOf(document.activeElement as HTMLButtonElement);
    const move = (i: number) => items[(i + items.length) % items.length]?.focus();
    if (e.key === 'ArrowDown') move(at + 1);
    else if (e.key === 'ArrowUp') move(at - 1);
    else if (e.key === 'Home') move(0);
    else if (e.key === 'End') move(items.length - 1);
    else if (e.key === 'Escape' || e.key === 'Tab') openMenu(false);
    else return;
    e.preventDefault();
  });
  wrap.append(menu);
  return wrap;
}

function draftControls(file: MarkdownFileInfo, check: ArticleCheck): HTMLElement[] {
  const missing = missingImages().length;
  const web = webImages().length;
  return [
    h(
      'div',
      'bar-info',
      h('div', 'bar-title', h('strong', '', 'Preview'), h('span', 'bar-sep', '·'), replaceAction()),
      h('div', 'bar-sub', fileFacts(file)),
      state.session.backend === 'local' ? h('div', 'bar-sub local-mode', 'Local test mode: not running inside dot.li') : null,
    ),
    warnings(check).length && !state.warningsSkipped
      ? h(
          'div',
          'resolve-warnings',
          ...(missing
            ? [
                h('span', 'resolve-text', missing === 1 ? '1 image needed' : `${missing} images needed`),
                h('label', 'primary find-images', missingImagesInput('folder'), 'Find images'),
              ]
            : web
              ? [
                  h('span', 'resolve-text', web === 1 ? '1 image isn’t stored on Polkadot' : `${web} images aren’t stored on Polkadot`),
                  button(web === 1 ? 'Fix it' : 'Fix them', 'primary', showFirstWebImage),
                ]
              : [h('span', 'resolve-text', 'Please resolve the warnings before publishing')]),
          button(web && !missing ? `Publish without ${web === 1 ? 'it' : 'them'}` : 'Skip', 'text-action', () => set({ warningsSkipped: true })),
        )
      : publishMenu(),
  ];
}

/** After publishing, the bar is only about sharing: the article's link, ready to copy. */
function publishedControls(p: Published): HTMLElement[] {
  const url = shareUrl(p.cid);

  const field = h('input', 'share-url');
  field.type = 'text';
  field.readOnly = true;
  field.value = url;
  field.setAttribute('aria-label', 'Link to your article');
  field.addEventListener('focus', () => field.select());

  const copy = button('Copy link', 'primary', async () => {
    try {
      await navigator.clipboard.writeText(url);
      copy.textContent = 'Copied ✓';
    } catch {
      field.focus(); // selected, so the author can copy it by hand
      copy.textContent = `Press ${/Mac|iPhone|iPad/.test(navigator.userAgent) ? '⌘C' : 'Ctrl+C'} to copy`;
    }
    setTimeout(() => (copy.textContent = 'Copy link'), 1800);
  });
  copy.id = 'copy-link';

  return [
    h(
      'div',
      'bar-info',
      h('div', 'bar-title', h('span', 'result-check', '✓'), h('strong', 'ok-text', 'Your article is published')),
      h('div', 'bar-sub', 'Share the link: anyone who has it can read the article.', downloadPublished(p)),
    ),
    h('div', 'share-link', field, copy),
  ];
}

/** The images became ipfs:// links, so the published text differs from the file: offer it. */
function downloadPublished(p: Published): HTMLElement | null {
  const markdown = p.signed.envelope.markdown;
  if (!state.file || markdown === state.file.markdown) return null;
  const link = h('a', 'text-action', 'Download the published Markdown');
  link.href = URL.createObjectURL(new Blob([markdown], { type: 'text/markdown;charset=utf-8' }));
  link.download = state.file.name;
  return h('span', '', ' ', link);
}

/** Messages from the current attempt: cancelled, failed, or an upload to retry. */
function flowMessage(): HTMLElement | null {
  const { flow } = state;
  if (flow.s === 'idle' && flow.notice) return h('p', 'flow-notice', flow.notice);
  if (flow.s === 'failed') return h('p', 'problem', flow.message);
  if (flow.s === 'imagesFailed') {
    return h(
      'p',
      'problem',
      `Uploading the images failed (${flow.done} of ${flow.total} stored). ${problemMessage(flow.problem)} `,
      button('Retry', 'text-action', retryImages),
    );
  }
  if (flow.s === 'uploadFailed') {
    return h(
      'p',
      'problem',
      `The article is signed but storing it failed. ${problemMessage(flow.problem)} `,
      button('Retry', 'text-action', retryUpload),
    );
  }
  return null;
}

function bottomBar(file: MarkdownFileInfo, check: ArticleCheck): HTMLElement {
  const p = published();
  const controls = p ? publishedControls(p) : draftControls(file, check);
  const bar = h('div', `publish-bar${p ? ' is-published' : ''}`, h('div', 'publish-bar-inner', ...controls));
  const message = state.fileError ? h('p', 'problem', state.fileError) : flowMessage();
  if (message) bar.firstElementChild!.append(message);
  return bar;
}

// ---------- diagnostics (VITE_DEBUG=1 or ?debug) ----------

function diagnosticsPanel(): HTMLElement | null {
  if (!showDiagnostics) return null;
  const { session, flow } = state;
  const summary = h('summary', '', `Diagnostics · ${session.backend} · ${flow.s}`);
  const facts = h(
    'dl',
    'diag-facts',
    ...[
      ['Network', `${CONFIG.network} · ${CONFIG.productId}`],
      ['Backend', session.backend],
      ['Identity', session.identity.s + ('username' in session.identity && session.identity.username ? ` · ${session.identity.username}` : '')],
      ['Product', session.product.s + (session.product.s === 'ready' ? ` · ${shortKey(session.product.publicKey)}` : '')],
      ['Publish', flow.s + (flow.s === 'published' ? ` · ${flow.cid}` : '')],
    ].flatMap(([k, v]) => [h('dt', '', k), h('dd', '', v)]),
  );
  const log = h('pre', 'diag-log', logAsText() || '(empty)');
  const copy = button('Copy log', 'text-action', async () => {
    try {
      await navigator.clipboard.writeText(`${facts.innerText}\n\n${logAsText()}`);
      copy.textContent = 'Copied';
    } catch {
      copy.textContent = 'Copy failed: select the text';
    }
  });
  const panel = h('details', 'diagnostics', summary, facts, h('div', 'diag-actions', copy, h('span', 'diag-count', `${logEntries().length} entries`)), log);
  panel.open = state.diagnosticsOpen;
  panel.addEventListener('toggle', () => {
    state.diagnosticsOpen = panel.open;
  });
  return panel;
}

let logRender = 0;
function renderSoonForLog(): void {
  if (!showDiagnostics || logRender) return;
  logRender = requestAnimationFrame(() => {
    logRender = 0;
    render();
  });
}

// ---------- page ----------

function render(): void {
  if (!mounted) return;
  const scrollY = window.scrollY;
  const { file, check } = state;

  if (!file || !check) {
    const main = h(
      'main',
      'pub',
      h(
        'header',
        'pub-head',
        h('p', 'pub-brand', 'Web3 Publishing'),
        h('h1', '', 'Publish an article'),
        h('p', 'pub-lede', 'Signed with your name and stored on Polkadot. Anyone with the link can read it.'),
      ),
      h(
        'label',
        `dropzone${state.dragging ? ' is-over' : ''}`,
        fileInput(),
        h('span', 'dropzone-title', 'Drop your article here'),
        h('span', 'dropzone-sub', 'or ', h('span', 'link-like', 'choose a post')),
        h('span', 'dropzone-hint', 'A Markdown (.md) file, up to 1 MB. If it uses local images, you can add them all in the next step, or drop its whole folder here. You’ll see a preview before anything is published.'),
      ),
    );
    if (state.fileError) main.append(h('p', 'problem', state.fileError));
    app.replaceChildren(...[main, diagnosticsPanel()].filter((n): n is HTMLElement => n !== null));
    document.title = 'Publish an article · Web3 Publishing';
    return;
  }

  const reader = h('main', 'reader');
  const notes = warnings(check);
  if (notes.length && !published()) {
    reader.append(h('aside', 'draft-notes', h('ul', 'notes', ...notes.map((n) => h('li', '', n)))));
  }
  reader.append(articleView(file, check, published()));

  const overlay = h('div', `drop-overlay${state.dragging === 'files' ? ' is-visible' : ''}`, h('span', '', 'Drop to replace the article'));
  app.classList.toggle('dragging-images', state.dragging === 'images');
  overlay.setAttribute('aria-hidden', 'true');

  // Rebuilding the page drops focus: put it back on the same control (or where an action asked).
  const activeId = document.activeElement?.id;
  const logScroll = app.querySelector('.diag-log')?.scrollTop ?? 0;
  app.replaceChildren(...[reader, bottomBar(file, check), overlay, diagnosticsPanel()].filter((n): n is HTMLElement => n !== null));
  const logEl = app.querySelector('.diag-log');
  if (logEl) logEl.scrollTop = logScroll;
  document.title = `${published() ? 'Published' : 'Preview'}: ${check.title ?? file.name} · Web3 Publishing`;
  window.scrollTo(0, scrollY);
  const target = focusAfterRender
    ? app.querySelector<HTMLElement>(focusAfterRender)
    : activeId
      ? document.getElementById(activeId)
      : null;
  focusAfterRender = null;
  target?.focus({ preventScroll: true });
}

// ---------- mounting (the page router in src/main.ts calls this for #publish) ----------

let sessionStarted = false;
/** Only draw while the view is on screen (account lookups can finish after leaving it). */
let mounted = false;

/** Show the publish view in `root`. Returns a function that removes its listeners. */
export function mountPublish(root: HTMLElement): () => void {
  app = root;
  app.classList.add('publish-layout');
  mounted = true;
  const listeners = new AbortController();
  const on = <K extends keyof WindowEventMap>(type: K, fn: (e: WindowEventMap[K]) => void) =>
    window.addEventListener(type, fn, { signal: listeners.signal });

  // In-article links in the preview (#publish/<heading>) scroll without leaving the view.
  on('hashchange', () => {
    const slash = location.hash.indexOf('/');
    if (slash === -1) return;
    let slug = location.hash.slice(slash + 1);
    try {
      slug = decodeURIComponent(slug);
    } catch {
      /* keep raw */
    }
    document.getElementById(headingDomId(slug))?.scrollIntoView({ behavior: 'smooth', block: 'start' });
  });

  // Close the "Publish as" menu on a click elsewhere.
  document.addEventListener(
    'pointerdown',
    (e) => {
      if (state.menuOpen && !(e.target instanceof Element && e.target.closest('.publish-menu-wrap'))) set({ menuOpen: false });
    },
    { signal: listeners.signal },
  );

  // Click a placeholder, then paste an image into it.
  document.addEventListener(
    'click',
    (e) => {
      const slot = e.target instanceof Element ? e.target.closest<HTMLElement>('.img-slot.is-droppable, .img-slot.is-invalid') : null;
      if (slot) setPasteTarget(slotSrc(slot));
    },
    { signal: listeners.signal },
  );
  on('paste', pasteImage);

  // Drag and drop anywhere on the page: an article, images, or a folder with both. Images
  // dropped onto a placeholder go there; elsewhere they're matched to the article by file name.
  let dragDepth = 0;
  let overSlot: HTMLElement | null = null;
  const highlight = (slot: HTMLElement | null) => {
    if (slot === overSlot) return;
    overSlot?.classList.remove('is-over');
    slot?.classList.add('is-over');
    overSlot = slot;
  };
  const placeholderAt = (target: EventTarget | null) =>
    target instanceof Element ? target.closest<HTMLElement>('.img-slot.is-droppable, .img-slot.is-invalid') : null;
  on('dragenter', (e) => {
    if (!e.dataTransfer?.types.includes('Files') || isBusy(state.flow)) return;
    e.preventDefault();
    if (dragDepth++ === 0) {
      const items = [...e.dataTransfer.items];
      const onlyImages = state.file !== null && items.length > 0 && items.every((i) => i.type.startsWith('image/'));
      set({ dragging: onlyImages ? 'images' : 'files' });
    }
  });
  on('dragleave', () => {
    if (dragDepth > 0 && --dragDepth === 0) {
      highlight(null);
      set({ dragging: false });
    }
  });
  on('dragover', (e) => {
    e.preventDefault(); // otherwise the browser opens the file
    highlight(state.dragging === 'images' ? placeholderAt(e.target) : null);
  });
  on('drop', (e) => {
    e.preventDefault();
    dragDepth = 0;
    const slot = state.dragging === 'images' ? placeholderAt(e.target) : null;
    highlight(null);
    state.dragging = false;
    const transfer = e.dataTransfer;
    if (!transfer || isBusy(state.flow)) return render();
    render();
    void droppedFiles(transfer).then((files) => {
      if (files.length) void takeFiles(files, slot ? slotSrc(slot) : undefined);
    });
  });

  const stopLog = onLog(renderSoonForLog);
  window.scrollTo(0, 0);
  render();
  // Load both accounts once, up front, so the menu can show exactly how the author will appear.
  if (!sessionStarted) {
    sessionStarted = true;
    void startSession();
  }
  return () => {
    mounted = false;
    app.classList.remove('publish-layout');
    listeners.abort();
    stopLog();
    state.menuOpen = false;
    state.dragging = false;
    app.classList.remove('dragging-images');
  };
}

// ---------- dropped folders ----------

/** Every file in a drop, walking into dropped folders (paths kept, for matching images by folder). */
async function droppedFiles(transfer: DataTransfer): Promise<DroppedFile[]> {
  const entries = [...transfer.items].map((i) => i.webkitGetAsEntry?.()).filter((e): e is FileSystemEntry => !!e);
  if (!entries.length) return [...transfer.files].map((file) => ({ file, path: file.name }));
  const out: DroppedFile[] = [];
  const walk = async (entry: FileSystemEntry, depth: number): Promise<void> => {
    if (out.length >= 200) return;
    if (entry.isFile) {
      const file = await new Promise<File | null>((resolve) => (entry as FileSystemFileEntry).file(resolve, () => resolve(null)));
      if (file && !file.name.startsWith('.')) out.push({ file, path: entry.fullPath.replace(/^\//, '') });
    } else if (entry.isDirectory && depth < 4) {
      const reader = (entry as FileSystemDirectoryEntry).createReader();
      for (;;) {
        const batch = await new Promise<FileSystemEntry[]>((resolve) => reader.readEntries(resolve, () => resolve([])));
        if (!batch.length) break;
        for (const child of batch) await walk(child, depth + 1);
      }
    }
  };
  for (const entry of entries) await walk(entry, 0);
  return out;
}
