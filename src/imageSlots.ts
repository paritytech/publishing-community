// Filling the .img-slot elements the renderer leaves for images. The page only ever puts a
// blob: URL into an <img> (the CSP allows nothing else): bytes are fetched through dot.li by
// their id and must hash back to it, like articles.
import { blake2b } from '@noble/hashes/blake2.js';
import { hashFromCid } from './cid.ts';
import { CONFIG } from './config.ts';
import { trace } from './debugLog.ts';
import { bytesToHex } from './envelope.ts';
import { getBackend } from './host/backend.ts';
import { fail, ok, type Outcome } from './host/problems.ts';
import { cidFromImageSrc, sniffImageType, webImageUrl } from './images.ts';

export type SlotState = 'loading' | 'loaded' | 'unavailable' | 'failed' | 'droppable' | 'preparing' | 'invalid' | 'external';
const STATES: SlotState[] = ['loading', 'loaded', 'unavailable', 'failed', 'droppable', 'preparing', 'invalid', 'external'];
/** States with a link or button inside: role="img" would hide those from screen readers. */
const INTERACTIVE: SlotState[] = ['failed', 'droppable', 'invalid', 'external'];

export const imageSlots = (root: ParentNode): HTMLElement[] => [...root.querySelectorAll<HTMLElement>('.img-slot')];
export const slotSrc = (slot: HTMLElement): string => slot.dataset.src ?? '';
const slotAlt = (slot: HTMLElement): string => slot.querySelector('.img-alt')?.textContent ?? '';

function el(tag: string, className: string, text = ''): HTMLElement {
  const n = document.createElement(tag);
  n.className = className;
  if (text) n.textContent = text;
  return n;
}

/** Put a slot in a state, with an optional line under the image description. */
export function setSlot(slot: HTMLElement, state: SlotState, note = ''): void {
  for (const s of STATES) slot.classList.toggle(`is-${s}`, s === state);
  slot.setAttribute('role', INTERACTIVE.includes(state) ? 'group' : 'img');
  slot.querySelector('img')?.remove();
  slot.querySelector('.img-note')?.remove();
  if (note) slot.append(el('span', 'img-note', note));
}

/** Show an image in its slot; the description stays for screen readers and as a fallback. */
export function showSlotImage(slot: HTMLElement, url: string, width?: number, height?: number): void {
  setSlot(slot, 'loading');
  const img = document.createElement('img');
  img.alt = slotAlt(slot);
  img.decoding = 'async';
  if (width && height) {
    img.width = width;
    img.height = height;
  }
  img.addEventListener(
    'load',
    () => {
      setSlot(slot, 'loaded');
      slot.append(img);
    },
    { once: true },
  );
  img.addEventListener('error', () => setSlot(slot, 'failed', 'This image couldn’t be shown.'), { once: true });
  img.src = url;
}

// ---------- published images (ipfs://<cid>) ----------

const loaded = new Map<string, Promise<Outcome<string>>>();

/** An image from Bulletin by its CID, as a blob: URL. Cached for the visit; failures are retried next time. */
export function loadPublishedImage(cid: string): Promise<Outcome<string>> {
  let p = loaded.get(cid);
  if (!p) {
    p = fetchImage(cid).then((r) => {
      if (!r.ok) loaded.delete(cid);
      return r;
    });
    loaded.set(cid, p);
  }
  return p;
}

async function fetchImage(cid: string): Promise<Outcome<string>> {
  const hash = hashFromCid(cid);
  if (!hash) return fail('failed', `Not an image id: ${cid}`);
  const backend = await getBackend();
  trace('images', `loading ${cid}`);
  const r = await backend.fetch(hash, CONFIG.fetchTimeoutMs);
  if (!r.ok) return r;
  const actual = bytesToHex(blake2b(r.value, { dkLen: 32 }));
  if (actual !== hash.toLowerCase()) return fail('failed', `Image bytes don’t match ${cid}`);
  const type = sniffImageType(r.value);
  if (!type) return fail('failed', `${cid} isn’t a supported image`);
  return ok(URL.createObjectURL(new Blob([r.value as BlobPart], { type })));
}

/** Fill one slot from Bulletin, with a Retry on failure. */
export function fillPublishedSlot(slot: HTMLElement, cid: string): void {
  setSlot(slot, 'loading');
  void loadPublishedImage(cid).then((r) => {
    if (r.ok) return showSlotImage(slot, r.value);
    trace('images', `✗ ${cid}`, r.problem);
    setSlot(slot, 'failed', r.problem.kind === 'notFound' ? 'This image wasn’t found.' : 'This image couldn’t be loaded.');
    const retry = el('button', 'img-retry text-action', 'Retry');
    (retry as HTMLButtonElement).type = 'button';
    retry.addEventListener('click', () => fillPublishedSlot(slot, cid));
    slot.querySelector('.img-note')?.append(' ', retry);
  });
}

/**
 * An image that isn't on Polkadot, as readers see it. One on a website names the site and links to
 * it, like any link in the article. It is never loaded here: the site could swap the picture after
 * the article was signed, and would see who reads it.
 */
export function showUnpublishedSlot(slot: HTMLElement): void {
  const url = webImageUrl(slotSrc(slot));
  if (!url) return setSlot(slot, 'unavailable');
  setSlot(slot, 'external', `This image is on ${url.host}, not on Polkadot. `);
  const link = el('a', '', 'Open image') as HTMLAnchorElement;
  link.href = url.href;
  link.target = '_blank';
  link.rel = 'noopener noreferrer nofollow';
  slot.querySelector('.img-note')?.append(link);
}

/** The reader: published images load; anything else (web addresses, local paths) is not loaded. */
export function fillReaderImages(root: ParentNode): void {
  for (const slot of imageSlots(root)) {
    const cid = cidFromImageSrc(slotSrc(slot));
    if (cid) fillPublishedSlot(slot, cid);
    else showUnpublishedSlot(slot);
  }
}
