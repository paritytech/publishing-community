// Author identity lookup.
//
// Where the author's name comes from depends on the envelope version:
//   v1 → a placeholder table (prototype fixtures signed with the local test key)
//   v2 → dotNS on Asset Hub (DotnsGateway.AccountNames), through the Backend
// Add a resolver to resolveAuthor for each new version.
import { displayName, type AccountNames } from './dotns.ts';
import type { Outcome } from './host/problems.ts';

export interface AuthorIdentity {
  /** What the byline shows: a name, or the short key when the signer has no identity. */
  name: string;
  /**
   * 'placeholder' → a stand-in name for a known key (v1 prototype fixtures)
   * 'dotns'       → the account's dotNS username
   * 'key'         → no identity for this key; `name` is the shortened public key
   */
  source: 'placeholder' | 'dotns' | 'key';
}

/** "0x36c636adb4…" → "0x36c636…a9ee45" */
export function shortKey(publicKeyHex: string): string {
  return `${publicKeyHex.slice(0, 8)}…${publicKeyHex.slice(-6)}`;
}

/** The identity shown while a name is unknown: the shortened public key. */
export function keyIdentity(publicKeyHex: string): AuthorIdentity {
  return { name: shortKey(publicKeyHex), source: 'key' };
}

/**
 * Placeholder names for specific keys. The local test key (tools/sign-fixtures.ts, derived
 * from a public string) signs the sample fixtures and shows as "test.01".
 */
export const PLACEHOLDER_BY_KEY: Readonly<Record<string, string>> = {
  '0x36c636adb46ef3b963ce7b610acf8edd57d90cf59c8d19ebbf897451b4a9ee45': 'test.01',
};

/** dotNS lookup used for v2 (Backend.namesOf). */
export type NamesLookup = (publicKeyHex: string) => Promise<Outcome<AccountNames | null>>;

function resolveV1Author(publicKeyHex: string): AuthorIdentity {
  const known = PLACEHOLDER_BY_KEY[publicKeyHex.toLowerCase()];
  if (known) return { name: known, source: 'placeholder' };
  return keyIdentity(publicKeyHex);
}

async function resolveV2Author(publicKeyHex: string, lookup: NamesLookup | undefined): Promise<AuthorIdentity> {
  if (!lookup) throw new Error('v2 author lookup needs dotNS (no backend given)');
  const result = await lookup(publicKeyHex);
  if (!result.ok) throw new Error(`dotNS lookup failed: ${result.problem.detail}`);
  const name = displayName(result.value);
  return name ? { name, source: 'dotns' } : keyIdentity(publicKeyHex);
}

/**
 * Resolve the signer's name using the source for this envelope version.
 * Throws if there is no source for the version or the lookup fails; the reader then
 * keeps showing the short key (the signature is still verified).
 */
export async function resolveAuthor(version: number, publicKeyHex: string, lookup?: NamesLookup): Promise<AuthorIdentity> {
  if (version === 1) return resolveV1Author(publicKeyHex);
  if (version === 2) return resolveV2Author(publicKeyHex, lookup);
  throw new Error(`no author name source for envelope version ${version}`);
}
