// Images in articles: the pure parts (types, sizes, matching dropped files, rewriting the
// article's image addresses to ipfs:// links) and the image steps of the publish flow.
import { describe, expect, it } from 'vitest';
import { cidFromHash } from '../src/cid.ts';
import {
  cidFromImageSrc,
  gifSize,
  imageSrcFor,
  isLocalImageSrc,
  looksLikeSvg,
  matchImageFile,
  resolveFromArticle,
  webImageUrl,
  MAX_IMAGE_WIDTH,
  sniffImageType,
  targetSize,
} from '../src/images.ts';
import { imageSources, renderArticle, rewriteImageSources } from '../src/markdown.ts';
import { initialPublish, isBusy, publishNext } from '../src/publish/flow.ts';

const bytes = (...xs: (number | string)[]) =>
  new Uint8Array(xs.flatMap((x) => (typeof x === 'string' ? [...x].map((c) => c.charCodeAt(0)) : [x])));
const cid = cidFromHash(`0x${'ab'.repeat(32)}`);

describe('image types and sizes', () => {
  it('knows images by their first bytes, never by name; SVG is not an image', () => {
    expect(sniffImageType(bytes(0x89, 'PNG', 0x0d, 0x0a, 0x1a, 0x0a, 0))).toBe('image/png');
    expect(sniffImageType(bytes(0xff, 0xd8, 0xff, 0xe0))).toBe('image/jpeg');
    expect(sniffImageType(bytes('GIF89a', 1, 0, 2, 0))).toBe('image/gif');
    expect(sniffImageType(bytes('RIFF', 0, 0, 0, 0, 'WEBPVP8 '))).toBe('image/webp');
    expect(sniffImageType(bytes(0, 0, 0, 0x1c, 'ftypavif'))).toBe('image/avif');
    const svg = bytes('<?xml version="1.0"?><svg xmlns="http://www.w3.org/2000/svg"/>');
    expect(sniffImageType(svg)).toBe(null);
    expect(looksLikeSvg(svg)).toBe(true);
    expect(gifSize(bytes('GIF89a', 0x40, 0x01, 0xf0, 0x00))).toEqual({ width: 320, height: 240 });
  });

  it('never enlarges, caps the width and the pixel count', () => {
    expect(targetSize(800, 600)).toEqual({ width: 800, height: 600 });
    expect(targetSize(4000, 3000).width).toBe(MAX_IMAGE_WIDTH);
    const tall = targetSize(1200, 20000);
    expect(tall.width * tall.height).toBeLessThanOrEqual(6_000_000);
    expect(targetSize(800, 600, 0.5)).toEqual({ width: 400, height: 300 });
  });

  it('ipfs:// links carry a CID; local paths are the ones that need files', () => {
    expect(cidFromImageSrc(imageSrcFor(cid))).toBe(cid);
    expect(cidFromImageSrc('ipfs://not-a-cid')).toBe(null);
    expect(cidFromImageSrc('https://example.com/a.png')).toBe(null);
    expect(isLocalImageSrc('images/a.png')).toBe(true);
    expect(isLocalImageSrc('https://example.com/a.png')).toBe(false);
    expect(isLocalImageSrc('//cdn.example.com/a.png')).toBe(false);
  });
});

describe('matching dropped files', () => {
  const files = [{ path: 'article/images/Diagram.png' }, { path: 'article/other/diagram.png' }, { path: 'my pic.jpg' }];
  it('by file name, preferring the same folder, decoding %20', () => {
    expect(matchImageFile('other/diagram.png', files)).toBe(files[1]);
    expect(matchImageFile('images/diagram.png', files)).toBe(files[0]);
    expect(matchImageFile('./my%20pic.jpg', files)).toBe(files[2]);
    expect(matchImageFile('https://example.com/x/my%20pic.jpg?w=2', files)).toBe(files[2]);
    expect(matchImageFile('missing.png', files)).toBe(null);
  });
});

describe('images on other websites', () => {
  it('knows the site to name and the address to open', () => {
    expect(webImageUrl('https://example.com/a.png?w=2')?.host).toBe('example.com');
    expect(webImageUrl('//cdn.example.com/a.png')?.href).toBe('https://cdn.example.com/a.png');
    for (const src of ['images/a.png', 'data:image/png;base64,AA', 'https://']) expect(webImageUrl(src)).toBe(null);
  });
});

describe('matching files from the article’s folder', () => {
  const files = ['blog/a/images/1.png', 'blog/b/images/1.png', 'blog/shared/logo.png'].map((path) => ({ path }));

  it('takes the file next to the article when other posts use the same names', () => {
    expect(matchImageFile('images/1.png', files, 'blog/b/post.md')).toBe(files[1]);
    expect(matchImageFile('./images/1.png', files, 'blog/a/post.md')).toBe(files[0]);
    expect(matchImageFile('../shared/logo.png', files, 'blog/a/post.md')).toBe(files[2]);
  });

  it('falls back to the file name when the exact place has nothing', () => {
    expect(matchImageFile('assets/logo.png', files, 'blog/a/post.md')).toBe(files[2]);
    expect(matchImageFile('../../../logo.png', files, 'blog/a/post.md')).toBe(files[2]);
    expect(matchImageFile('gone.png', files, 'blog/a/post.md')).toBe(null);
  });

  it('resolves a path from the article, never above the folder', () => {
    expect(resolveFromArticle('../shared/logo.png', 'blog/a/post.md')).toBe('blog/shared/logo.png');
    expect(resolveFromArticle('../../x.png', 'a/post.md')).toBe(null);
  });
});

describe('rewriting image addresses', () => {
  const md = [
    '# T\r\n\r\nA ![Diagram *x*](images/dia%20gram.png "t") and ![b](<b c.png>)\r\n\r\n',
    '`![c](images/dia%20gram.png)`\r\n\r\n```\n![d](images/dia%20gram.png)\n```\n\n',
    '![r][ref]\n\n[ref]: ./r.png\n',
  ].join('');

  it('lists the addresses as the renderer sees them', () => {
    expect(imageSources(md)).toEqual(['images/dia%20gram.png', 'b%20c.png', './r.png']);
  });

  it('changes only image addresses: line endings, code and everything else stay as they are', () => {
    const links = new Map(imageSources(md).map((src, i) => [src, `ipfs://cid${i}`]));
    const r = rewriteImageSources(md, links);
    expect(r.ok && r.markdown).toBe(
      md.replace('images/dia%20gram.png "t"', 'ipfs://cid0 "t"').replace('<b c.png>', 'ipfs://cid1').replace('[ref]: ./r.png', '[ref]: ipfs://cid2'),
    );
    expect(imageSources(r.ok ? r.markdown : '')).toEqual(['ipfs://cid0', 'ipfs://cid1', 'ipfs://cid2']);
    expect(rewriteImageSources(md, new Map())).toEqual({ ok: true, markdown: md });
  });

  it('refuses a rewrite it can’t do exactly (an image split over lines)', () => {
    const split = 'An ![image](\n  a.png)\n';
    expect(imageSources(split)).toEqual(['a.png']);
    expect(rewriteImageSources(split, new Map([['a.png', 'ipfs://x']])).ok).toBe(false);
  });

  it('published images render as slots holding the ipfs:// address', () => {
    expect(renderArticle(`![x](${imageSrcFor(cid)})\n`, 'a').html).toContain(`data-src="ipfs://${cid}"`);
  });
});

describe('publish flow with images', () => {
  const failed = (kind: 'failed' | 'rejected') => ({ type: 'imageFailed' as const, problem: { kind, detail: '' } });
  it('uploads every image before signing', () => {
    let s = publishNext(initialPublish, { type: 'start', account: 'product', images: 2 });
    expect(s).toMatchObject({ s: 'uploadingImages', done: 0, total: 2 });
    expect(isBusy(s)).toBe(true);
    s = publishNext(s, { type: 'imageUploaded' });
    expect(s).toMatchObject({ s: 'uploadingImages', done: 1 });
    expect(publishNext(s, { type: 'imageUploaded' })).toEqual({ s: 'signing', account: 'product' });
  });

  it('a failed image can be retried where it stopped; cancelling publishes nothing', () => {
    let s = publishNext(initialPublish, { type: 'start', account: 'product', images: 3 });
    s = publishNext(s, { type: 'imageUploaded' });
    const stopped = publishNext(s, failed('failed'));
    expect(stopped).toMatchObject({ s: 'imagesFailed', done: 1, total: 3 });
    expect(publishNext(stopped, { type: 'retry' })).toMatchObject({ s: 'uploadingImages', done: 1, total: 3 });
    expect(publishNext(s, failed('rejected'))).toMatchObject({ s: 'idle', notice: expect.stringMatching(/Nothing was published/) });
    expect(publishNext(initialPublish, { type: 'start', account: 'product', images: 0 })).toEqual({ s: 'signing', account: 'product' });
  });
});
