> [!WARNING]
> The following is a prototype, reference implementation, and proof-of-concept. This open source code is provided for research, experimentation, and developer education only. This code has not been audited, is actively experimental, and may contain bugs, vulnerabilities, or incomplete features. Use at your own risk.

# Web3 Publishing POC

Publish Markdown articles signed with your name and stored on Paseo. A single-page
Vite + TypeScript app that runs inside a Trinity User-Agent: authors drop a Markdown file
(and its images), sign it with their account, and it is stored on the Bulletin chain. Readers
open it by its content id; the page checks that the file matches its id and that the signature
matches the author before it shows anything.

```sh
npm install
npm run dev        
npm test           # unit tests
npm run typecheck
npm run sign       # sign content/*.md with the local test key into public/articles/
```

Example .env file:

```
# npm run build:paseo → testing in paseo.li
VITE_NETWORK=paseo
VITE_PRODUCT_ID=XXX.paseo
# Share links: <base>#<cid>. Check this against how paseo.li addresses an app.
VITE_SHARE_BASE_URL=https://XXXX.paseo.li/
VITE_ASSET_HUB_GENESIS=XXXX
VITE_PEOPLE_GENESIS=XXXX
VITE_FETCH_TIMEOUT_MS=60000
# Diagnostics panel on /publish (also available with ?debug).
VITE_DEBUG=1
```

Licensed under the GNU Affero General Public License v3.0 (see `LICENSE`).

## Routes

One page, hash routes. The landing page (no hash) is the publish view; articles open only by
their id. The `test-*` fixtures exist only for QA and are never linked from the UI.

| URL | Expected |
|-----|----------|
| `/` or `#` | The publish view (same as `#publish`) |
| `#<cid>` | A published article, fetched from Bulletin and verified |
| `#<id>/<heading-slug>` | Same article, scrolled to that heading |
| `#first-article` | The sample article (QA only) |
| `#test-tampered` | Sample article with one letter uppercased → “Signature doesn’t match”; body hidden |
| `#test-malformed-json` | “The article file is damaged” |
| `#test-unsupported-version` | “Unsupported article version” |
| `#test-missing-file` | “Couldn’t load the article” (HTTP 404) |
| `#anything-else` | “Article not found” plus a link to the article |

## Publish view (`#publish`)

One page, hash routes: `#publish` shows the publish view (a lazily loaded chunk), any other hash is an
article. Hosts only load `index.html`; a `?…` that a host appends to the hash is ignored.
Every article ends with a *Publish your own article* button that goes to `#publish`.

A separate page for authors. Two clicks: drop a file, then publish.

- **Drop** (or choose) a `.md` file. It is read as strict UTF-8 and never altered: BOM, line
  endings and the final newline are published as they are. The whole page then renders the
  article exactly as the reader will, with an "Unsigned draft" placeholder where the author bar
  goes. Notes on anything the reader will display differently (images, blocked links, no title)
  sit above the article.
- **Find images**: a page can't read the files next to the one you choose. When the article uses local
  images, the bar says how many are needed and *Find images* asks for the article's folder, then fills them
  all. Dropping the folder, or the file together with its images, skips this step. Only images the article
  names are read, and nothing is uploaded before publishing.
- **Images on other websites** are never downloaded. Each is flagged in place with its site and a
  link to open it; the author pastes, drops or chooses a copy, or publishes without it.
- A **bar fixed to the bottom of the screen** shows the file details, *Replace*, and two buttons:
  *Publish with Product account* or *Publish with Identity account*. One click signs the text
  (checked with the reader's own parser), then stores it. The placeholder then becomes the real
  verified author bar (top and bottom, as in the reader), and the bottom bar offers
  *Download signed file*, *Copy ID* and *Replace*. Dropping a new file anywhere replaces the article.

Our signing code lives in `src/publish/` and `tools/`, and the reader never imports it. The
sr25519 library is one shared chunk, though, so its signing functions are in the reader's
download (never called). Separate builds would remove them. Old `/publish` and `/publish/` links forward to `/#publish`
(a redirect on the dev and preview servers, `publish/index.html` elsewhere).

## Layout

- `src/loadArticle.ts`: `loadArticle(id)`: `#<cid>` through the User-Agent, else the explicit fixture map.
- `src/envelope.ts`: parsing and verification (v1 and v2), plus the v2 signing payload.
- `src/cid.ts`: blake2b-256 hash ↔ CID (pure).
- `src/identity.ts`: `resolveAuthor(version, publicKey)`. **The author's name comes from a different source per envelope version:** v1 (v1 is discarded) uses one source (for now a placeholder: the local test key shows as `test.01`; any key without an identity shows as its short key), v2 uses dotNS (`DotnsGateway.AccountNames`) through the backend.
- `src/markdown.ts`: markdown-it with HTML escaped, images as empty slots the page fills (see Images), a link-scheme allowlist (http, https, mailto, in-article `#`), task lists, and heading ids.
- `tools/sign-fixtures.ts`: signing. It is not part of the reader bundle.

## Envelope (V2)

V2 has the same five fields with `"version": 2`. Its signed message is what is actually signed:

```
"<Bytes>" || UTF8("publish.dot/article/v2/sr25519\0") || publicKey (32) || blake2b-256(UTF8(markdown)) || "</Bytes>"
```

The page sends it already wrapped. V1 fixtures still verify but are abandoned.

- **Accounts** (`src/publish/session.ts`, pure): Product account from `account.getAccount(<VITE_PRODUCT_ID>)`;
  Identity account from `account.getUserId()` → username (full `alice` or lite `alice.01`) →
  `Resources.UsernameOwnerOf` on the People chain → the key to sign with. Asked for only when the Publish
  menu opens. The People chain comes from the User-Agent's chain discovery, else `VITE_PEOPLE_GENESIS`.
- **Publishing** (`src/publish/flow.ts`, pure): sign (`signing.signRaw` / `signRawWithLegacyAccount`) →
  verify with the reader's parser → `preimage.submit` → CID. The storage allowance is only requested
  (`resourceAllocation.request`, which always shows a popup) if a submit fails for lack of one.
- **Reading** `#<cid>`: `preimage.lookup` through the User-Agent; the bytes must hash back to the id.
  v2 author names come from `DotnsGateway.AccountNames` on Asset Hub.
- **Host calls** are all in `src/host/truapiBackend.ts`; `src/host/localBackend.ts` is the development stand-in.
- **Images** (`src/images.ts` pure, `src/imageSlots.ts`, `src/publish/prepareImage.ts`): a published
  image is `![alt](ipfs://<cid>)`, the CID being the blake2b-256 of its bytes, so the article's signature
  pins it. Drafts keep their own paths; dropped files (or a whole folder) are matched by file name, or
  dropped onto a placeholder. Each image is re-saved in the browser (WebP, at most 2000px wide, no
  metadata such as GPS; GIFs kept as they are) and must fit one Bulletin upload. Publishing uploads the
  images, rewrites their paths to `ipfs://` links (checked: nothing else in the text may change), then
  signs. The reader fetches images through the User-Agent, checks them against their id and shows them as
  `blob:` URLs (the only images the CSP allows). Web images are never loaded:
  the reader names the site and links to the image.

Builds per network (settings in `.env.paseo` / `.env.polkadot`, read by `src/config.ts`):

```sh
npm run build:paseo      # dist/paseo     publishing.paseo, diagnostics on
npm run build:polkadot   # dist/polkadot  publish.dot
```

**Deploy** with bulletin-deploy. `bulletin-deploy.config.ts` (found by walking up from the deployed
folder) publishes the product manifest: name, description and icon (`brand/icon.png`, drawn from
`brand/icon.svg`). Its domain is `VITE_PRODUCT_ID` from `.env.<network>`; `DEPLOY_NETWORK` picks the
network (default `paseo`) and must match the folder being deployed.

```sh
npm run build:paseo && bulletin-deploy dist/paseo publishing.paseo --env paseo-next-v2
```

**Diagnostics:** on `#publish` (`VITE_DEBUG=1`, or add `?debug` to the URL) a panel at the top right
shows the session and publish state and a log of every host call with its raw result. *Copy log*
copies it all for debugging. The console has the same lines, prefixed `[publish:…]`.

# Bulletin retention/renewal

Bulletin deletes an upload about 14 days after it's stored, unless it's renewed. An article is
several uploads (its signed file and each `ipfs://` image), each on its own clock.

The reader shows a small clock in the author bar for `#<cid>` articles:

| Colour | Means |
|---|---|
| green | kept for more than a week |
| amber | expires within a week |
| red | expires within 3 days, or one of its images is already gone |
| grey | can't tell: the host doesn't offer apps the Bulletin chain (the User-Agent in RPC-gateway mode: switch to a light-client backend), or local development |

Tapping it shows the date. Red adds **Keep it alive**, which opens grugrenew
(`VITE_GRUG_URL#renew/<cid>`). 

> [!WARNING]
> Grugrenew is highly experimental, ideally, the host should be responsible for renewals. This is only a temporary / stop-gap POC.

Grugrenew finds the article's images itself and renews everything.
Amber has no button yet: grugrenew only stores again in the last 3 days, since doing it earlier
wastes the time already paid for.
Publish only reads the chain for this (`src/retention.ts`, `src/keepAlive.ts`): it never signs or
uploads anything, and it never prompts.

See: https://github.com/paritytech/grugrenew 
