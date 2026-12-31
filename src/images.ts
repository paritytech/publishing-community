// Images in articles. Pure: no DOM, no network.
//
// An article references a published image as ![alt](ipfs://<cid>): the CID is the blake2b-256
// hash of the image's bytes (same form as article ids), so signing the article also pins every
// image. While drafting, the article keeps its own local paths (![alt](images/diagram.png)); the
// publish page matches dropped files to those paths, uploads them, and rewrites the paths to
// ipfs:// links just before signing.
import { looksLikeCid } from './cid.ts';

export const IMAGE_SCHEME = 'ipfs://';

/** Bulletin takes at most 2 MiB per upload (MaxTransactionSize), minus room for the transaction. */
export const MAX_IMAGE_BYTES = 2 * 1024 * 1024 - 64 * 1024;
/** Re-encoded images are at most this wide (a 740px column on a 2× screen is 1480px)... */
export const MAX_IMAGE_WIDTH = 2000;
/** ...and at most this many pixels, so very tall screenshots stay reasonable. */
export const MAX_IMAGE_PIXELS = 6_000_000;

export type ImageType = 'image/png' | 'image/jpeg' | 'image/gif' | 'image/webp' | 'image/avif';

/** "ipfs://<cid>" → the CID, else null. */
export function cidFromImageSrc(src: string): string | null {
  if (!src.toLowerCase().startsWith(IMAGE_SCHEME)) return null;
  const cid = src.slice(IMAGE_SCHEME.length).replace(/\/+$/, '');
  return looksLikeCid(cid) ? cid : null;
}

export const imageSrcFor = (cid: string): string => `${IMAGE_SCHEME}${cid}`;

/** The image type from the file's own first bytes; never from its name. SVG is not an image here. */
export function sniffImageType(b: Uint8Array): ImageType | null {
  const at = (i: number, ...bytes: number[]) => bytes.every((x, k) => b[i + k] === x);
  const ascii = (i: number, s: string) => at(i, ...[...s].map((c) => c.charCodeAt(0)));
  if (at(0, 0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a)) return 'image/png';
  if (at(0, 0xff, 0xd8, 0xff)) return 'image/jpeg';
  if (ascii(0, 'GIF87a') || ascii(0, 'GIF89a')) return 'image/gif';
  if (ascii(0, 'RIFF') && ascii(8, 'WEBP')) return 'image/webp';
  if (ascii(4, 'ftyp') && (ascii(8, 'avif') || ascii(8, 'avis'))) return 'image/avif';
  return null;
}

/** True for text that looks like an SVG, to give a specific message. */
export function looksLikeSvg(b: Uint8Array): boolean {
  const head = new TextDecoder().decode(b.slice(0, 512)).trimStart().toLowerCase();
  return head.startsWith('<svg') || (head.startsWith('<?xml') && head.includes('<svg'));
}

/** Width and height from a GIF header (GIFs are kept as they are, to keep animation). */
export function gifSize(b: Uint8Array): { width: number; height: number } | null {
  if (b.length < 10) return null;
  return { width: b[6] | (b[7] << 8), height: b[8] | (b[9] << 8) };
}

/** The size an image is re-encoded at: never larger, at most MAX_IMAGE_WIDTH wide and MAX_IMAGE_PIXELS. */
export function targetSize(width: number, height: number, scale = 1): { width: number; height: number } {
  const fit = Math.min(1, MAX_IMAGE_WIDTH / width, Math.sqrt(MAX_IMAGE_PIXELS / (width * height))) * scale;
  return { width: Math.max(1, Math.round(width * fit)), height: Math.max(1, Math.round(height * fit)) };
}

// ---------- matching dropped files to the article's image paths ----------

export interface DroppedImageFile {
  /** Path inside a dropped folder ("article/images/a.png"), else just the name. */
  path: string;
}

function safeDecode(s: string): string {
  try {
    return decodeURI(s);
  } catch {
    return s;
  }
}

/** A local image path as written in the article, comparable with file paths. */
export function normalizeImagePath(src: string): string {
  return safeDecode(src).replace(/\\/g, '/').replace(/^\.\//, '').replace(/[?#].*$/, '');
}

const baseName = (p: string) => p.slice(p.lastIndexOf('/') + 1).toLowerCase();

/** Where a local image path points, seen from the article's own place in a folder. Null outside that folder. */
export function resolveFromArticle(src: string, articlePath: string): string | null {
  const parts = articlePath.split('/').slice(0, -1);
  for (const part of normalizeImagePath(src).split('/')) {
    if (part === '' || part === '.') continue;
    if (part !== '..') parts.push(part);
    else if (parts.pop() === undefined) return null;
  }
  return parts.join('/');
}

/**
 * Which file an image path refers to. When the article's own path in the folder is known, the file
 * at exactly that place wins. Otherwise the same file name, preferring the file whose folder path
 * ends like the article's path ("images/a.png" over "other/a.png"). Null if none.
 */
export function matchImageFile<F extends DroppedImageFile>(src: string, files: readonly F[], articlePath?: string): F | null {
  const exact = articlePath !== undefined && isLocalImageSrc(src) ? resolveFromArticle(src, articlePath)?.toLowerCase() : undefined;
  const there = exact ? files.find((f) => f.path.toLowerCase() === exact) : undefined;
  if (there) return there;
  const wanted = normalizeImagePath(src).toLowerCase();
  const name = baseName(wanted);
  const candidates = files.filter((f) => baseName(f.path) === name);
  if (candidates.length <= 1) return candidates[0] ?? null;
  return candidates.find((f) => f.path.toLowerCase().endsWith(`/${wanted}`) || f.path.toLowerCase() === wanted) ?? candidates[0];
}

/** Local paths only: ipfs:// images are already published, web images are never loaded. */
export function isLocalImageSrc(src: string): boolean {
  return src !== '' && !/^[a-z][a-z0-9+.-]*:/i.test(src) && !src.startsWith('//');
}

/** The address of an image on a website, to open it and to name the site. Null for anything else. */
export function webImageUrl(src: string): URL | null {
  if (!/^(https?:)?\/\//i.test(src)) return null;
  try {
    return new URL(src.startsWith('//') ? `https:${src}` : src);
  } catch {
    return null;
  }
}

export const formatBytes = (n: number): string =>
  n < 1000 ? `${n} bytes` : n < 1_000_000 ? `${Math.round(n / 1000)} KB` : `${(n / 1_000_000).toFixed(1)} MB`;
