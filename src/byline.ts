// Author block, Medium-style: one full-width bar in place of Medium's action bar.
//   left:  the author (avatar with verified badge, name, publication date)
//   right: actions (signature details in green, download signed file, copy link)
// plus a details card with the key and signature, for people who want to check it themselves.
// Keys and signatures never appear in the main line.
import { hexToBytes, type Envelope } from './envelope.ts';
import type { AuthorIdentity } from './identity.ts';

// Static icon markup (no user data). Paths with pathLength="1" can be "drawn" in CSS.
const SVG = (body: string, viewBox = '0 0 24 24') =>
  `<svg viewBox="${viewBox}" aria-hidden="true" focusable="false" fill="none" stroke="currentColor" stroke-linecap="round" stroke-linejoin="round">${body}</svg>`;
const CHECK = SVG('<path d="M4 8.4 6.8 11 12 5.4" stroke-width="2" pathLength="1"/>', '0 0 16 16');
const ICON_SHIELD = SVG('<path d="M12 3.5 5 6v5.5c0 4.2 2.9 7.6 7 9 4.1-1.4 7-4.8 7-9V6l-7-2.5Z" stroke-width="1.5"/><path d="m9 12 2.2 2.2L15.5 10" stroke-width="1.5"/>');
const ICON_DOWNLOAD = SVG('<path d="M12 4v11m0 0-4.5-4.5M12 15l4.5-4.5M5 19.5h14" stroke-width="1.5"/>');
const ICON_LINK = SVG('<path d="M10 14a4 4 0 0 0 5.66 0l3-3a4 4 0 0 0-5.66-5.66l-1 1" stroke-width="1.5"/><path d="M14 10a4 4 0 0 0-5.66 0l-3 3a4 4 0 0 0 5.66 5.66l1-1" stroke-width="1.5"/>');
const ICON_DONE = SVG('<path d="m5.5 12.5 4 4 9-9" stroke-width="1.8"/>');

function h<K extends keyof HTMLElementTagNameMap>(
  tag: K,
  className = '',
  ...children: (Node | string)[]
): HTMLElementTagNameMap[K] {
  const node = document.createElement(tag);
  if (className) node.className = className;
  node.append(...children);
  return node;
}

function icon(svg: string, className: string): HTMLElement {
  const span = h('span', className);
  span.innerHTML = svg; // static markup only
  return span;
}

function initials(name: string): string {
  const parts = name.trim().split(/\s+/);
  return ((parts[0]?.[0] ?? '') + (parts.length > 1 ? parts[parts.length - 1][0] : '')).toUpperCase() || '?';
}

function shortHex(hex: string): string {
  return `${hex.slice(0, 8)}…${hex.slice(-6)}`;
}

/** Avatar colours come from the key bytes: nothing is fetched. */
function avatarFace(publicKey: string, name: string): HTMLElement {
  const b = hexToBytes(publicKey, 32, 'publicKey');
  // One hue from the key, kept pale so the green verified badge is the only strong colour.
  const hue = Math.round((b[0] / 255) * 360);
  const face = h('span', 'avatar-face', name ? initials(name) : '');
  face.style.background = `linear-gradient(135deg, hsl(${hue} 55% 92%), hsl(${(hue + 20) % 360} 45% 84%))`;
  face.style.color = `hsl(${hue} 35% 30%)`;
  return face;
}

function avatar(publicKey: string, name: string): HTMLElement {
  const wrap = h('span', 'avatar', avatarFace(publicKey, name), icon(CHECK, 'avatar-badge'));
  wrap.setAttribute('aria-hidden', 'true');
  return wrap;
}

/** The same avatar without the verified badge, for an author who hasn't signed anything yet. */
export function unsignedAvatar(publicKey: string, name: string): HTMLElement {
  const wrap = h('span', 'avatar', avatarFace(publicKey, name));
  wrap.setAttribute('aria-hidden', 'true');
  return wrap;
}

/** Briefly swap a button's icon and tooltip to confirm an action. */
function confirmAction(btn: HTMLElement, iconSvg: string, tip: string, doneTip: string): void {
  const slot = btn.querySelector('.bar-icon')!;
  slot.innerHTML = ICON_DONE;
  btn.dataset.tip = doneTip;
  btn.classList.add('is-done');
  setTimeout(() => {
    slot.innerHTML = iconSvg;
    btn.dataset.tip = tip;
    btn.classList.remove('is-done');
  }, 1600);
}

function iconButton(svg: string, tip: string): HTMLButtonElement {
  const btn = h('button', 'bar-button', icon(svg, 'bar-icon'));
  btn.type = 'button';
  btn.dataset.tip = tip;
  btn.setAttribute('aria-label', tip);
  return btn;
}

function copyButton(label: string, value: string): HTMLButtonElement {
  const btn = h('button', 'card-action', label);
  btn.type = 'button';
  btn.addEventListener('click', async (e) => {
    e.stopPropagation();
    try {
      await navigator.clipboard.writeText(value);
      btn.textContent = 'Copied';
    } catch {
      btn.textContent = 'Copy failed';
    }
    setTimeout(() => (btn.textContent = label), 1600);
  });
  return btn;
}

function detailRow(term: string, value: string, action?: HTMLElement): HTMLElement {
  const dd = h('dd', '', h('code', '', value));
  if (action) dd.append(action);
  return h('div', 'card-row', h('dt', '', term), dd);
}

export interface BylineInput {
  envelope: Envelope;
  /** The raw envelope file, offered as a download for independent verification. */
  rawEnvelope: string;
  author: AuthorIdentity | null;
  articleId: string;
  /** The link "Copy link" copies (the share link for a published article). */
  link: string;
  /** ISO "YYYY-MM-DD" from the article source; unsigned, may be absent. */
  publishedAt: string | null;
  /** Optional first action: how long the article is kept on Bulletin (reader only). */
  keep?: HTMLElement;
}

/** "2025-12-30" → "Dec 30, 2025" (Medium's format). Null if absent or invalid. */
export function formatDate(iso: string | null): string | null {
  if (!iso || !/^\d{4}-\d{2}-\d{2}$/.test(iso)) return null;
  const d = new Date(`${iso}T00:00:00Z`);
  if (Number.isNaN(d.getTime())) return null;
  return new Intl.DateTimeFormat('en-US', { month: 'short', day: 'numeric', year: 'numeric', timeZone: 'UTC' }).format(d);
}

/** The card's first paragraph: who signed. */
function signedBy(name: string, keyOnly: boolean): HTMLElement {
  return h(
    'p',
    'card-lede',
    'This article was signed with ',
    ...(keyOnly ? ['the key ', h('b', '', name), '.'] : [h('b', '', `${name}’s`), ' key.']),
    ' Your browser checked the signature just now: the text hasn’t changed by a single character since it was signed.',
  );
}

const PLACEHOLDER_NOTE = 'Author name is a placeholder.';

/**
 * Put the author's name into a byline that shows the short key. Only the name, the initials and
 * the card's text change, so an open card stays open and the page doesn't move.
 */
export function showAuthor(body: HTMLElement, author: AuthorIdentity): void {
  const root = body.querySelector('.byline-block');
  if (!root || author.source === 'key') return;
  const label = root.querySelector('.author-name')!;
  label.textContent = author.name;
  label.classList.remove('is-key');
  root.querySelector('.avatar-face')!.textContent = initials(author.name);
  root.querySelector('.card-lede')!.replaceWith(signedBy(author.name, false));
  if (author.source === 'placeholder') root.querySelector('.verify-card')!.append(h('p', 'card-note', PLACEHOLDER_NOTE));
}

export function renderByline({ envelope, rawEnvelope, author, articleId, link, publishedAt, keep }: BylineInput): HTMLElement {
  const name = author?.name ?? 'Unknown author';
  // No identity: the byline shows the signer's short key, and the avatar has no initials.
  const keyOnly = author?.source === 'key';
  const cardId = `verify-card-${articleId}`;

  // --- Bar, left: the author ---
  const authorEl = h(
    'div',
    'bar-author',
    avatar(envelope.publicKey, keyOnly ? '' : name),
    h('span', keyOnly ? 'author-name is-key' : 'author-name', name),
  );
  const dateText = formatDate(publishedAt);
  if (dateText) {
    const time = h('time', 'byline-meta', dateText);
    time.dateTime = publishedAt!;
    authorEl.append(h('span', 'byline-dot', '·'), time);
  }

  // --- Bar, right: actions ---
  const details = iconButton(ICON_SHIELD, 'Signature verified · details');
  details.classList.add('bar-verify');
  details.setAttribute('aria-expanded', 'false');
  details.setAttribute('aria-controls', cardId);

  const download = h('a', 'bar-button', icon(ICON_DOWNLOAD, 'bar-icon'));
  download.href = URL.createObjectURL(new Blob([rawEnvelope], { type: 'application/json' }));
  download.download = `${articleId}.signed.json`;
  download.dataset.tip = 'Download signed file';
  download.setAttribute('aria-label', 'Download signed file');

  const copyLink = iconButton(ICON_LINK, 'Copy link');
  copyLink.addEventListener('click', async (e) => {
    e.stopPropagation();
    try {
      await navigator.clipboard.writeText(link);
      confirmAction(copyLink, ICON_LINK, 'Copy link', 'Link copied');
    } catch {
      copyLink.dataset.tip = 'Copy failed';
    }
  });

  const actions = h('div', 'bar-actions', details, download, copyLink);
  if (keep) actions.prepend(keep);
  const bar = h('div', 'verify-bar', authorEl, actions);

  // --- Details card ---
  const card = h(
    'div',
    'verify-card',
    h('div', 'card-head', icon(CHECK, 'card-check'), h('strong', '', 'Verified author')),
    signedBy(name, keyOnly),
    h(
      'dl',
      'card-details',
      detailRow('Public key', shortHex(envelope.publicKey), copyButton('Copy', envelope.publicKey)),
      detailRow('Signature', shortHex(envelope.signature), copyButton('Copy', envelope.signature)),
      detailRow('Scheme', `${envelope.algorithm} · envelope v${envelope.version}`),
    ),
  );
  card.id = cardId;
  card.setAttribute('role', 'dialog');
  card.setAttribute('aria-label', 'Signature details');
  card.hidden = true;
  // Say plainly what the signature does NOT cover.
  const notes: string[] = [];
  if (dateText) notes.push('The date comes from the article source and isn’t covered by the signature.');
  if (author?.source === 'placeholder') notes.push(PLACEHOLDER_NOTE);
  if (notes.length) card.append(h('p', 'card-note', notes.join(' ')));

  // The card opens from the shield, so it is anchored to the right edge.
  const root = h('div', 'byline-block card-right', bar, card);

  // --- Open / close: hover on fine pointers, tap or click everywhere ---
  const triggers = [details];
  let pinned = false;
  let hoverTimer: number | undefined;
  const setOpen = (open: boolean) => {
    card.hidden = !open;
    for (const t of triggers) t.setAttribute('aria-expanded', String(open));
    root.classList.toggle('is-open', open);
    if (!open) pinned = false;
  };
  const fine = matchMedia('(hover: hover) and (pointer: fine)');

  for (const t of triggers) {
    t.addEventListener('click', (e) => {
      e.stopPropagation();
      if (card.hidden || !pinned) {
        pinned = true;
        setOpen(true);
      } else setOpen(false);
    });
  }
  for (const el of [...triggers, card]) {
    el.addEventListener('pointerenter', () => {
      if (!fine.matches) return;
      clearTimeout(hoverTimer);
      hoverTimer = window.setTimeout(() => setOpen(true), 150);
    });
    el.addEventListener('pointerleave', () => {
      if (!fine.matches || pinned) return;
      clearTimeout(hoverTimer);
      hoverTimer = window.setTimeout(() => setOpen(false), 220);
    });
  }
  card.addEventListener('click', (e) => e.stopPropagation());
  document.addEventListener('click', () => {
    if (root.isConnected && !card.hidden) setOpen(false);
  });
  document.addEventListener('keydown', (e) => {
    if (root.isConnected && e.key === 'Escape' && !card.hidden) {
      setOpen(false);
      details.focus();
    }
  });

  // One-time "just verified" moment once the block is on screen.
  requestAnimationFrame(() => requestAnimationFrame(() => root.classList.add('is-verified')));
  return root;
}

/** Put an element where the author bar goes: right after the "# Title", else at the top. */
export function insertAfterTitle(body: HTMLElement, el: HTMLElement): void {
  const first = body.firstElementChild;
  if (first?.tagName === 'H1') first.after(el);
  else body.prepend(el);
}

/** The author bar under the title, shared by the reader and the publish page. */
export function attachBylines(body: HTMLElement, input: BylineInput): void {
  insertAfterTitle(body, renderByline(input));
}
