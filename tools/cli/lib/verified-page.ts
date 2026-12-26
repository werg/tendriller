// A verified page (docs/VERIFIED_PAGES.md): `"verified"` in tendril.json, and the folder `verified/` that `pnpm ui page` of
// chronolog-ledger makes. It publishes no code. Its log gets the app's rules and what each release is held to, and then the release.
import { mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { randomBytes } from 'node:crypto';
import { join } from 'node:path';
import type * as VerifiedOwnerKit from '@tendriller/kit/helpers/verified-owner';
import { resolveEntryFile } from './page-config.ts';
import type { PublishSession } from './page-publish.ts';

export interface Verified {
  module: string;
  releases: string;
  topic: string;
  currency?: string;
  theme?: VerifiedOwnerKit.Theme;
}

export interface VerifiedManifestInput {
  verified?: unknown;
  worker?: unknown;
  modules?: unknown;
  copy?: unknown;
  publication?: unknown;
}

const failure = (code: string, message: string): Error & { code: string } => Object.assign(new Error(message), { code });
const TOPIC = /^[a-z][a-z0-9/_-]{0,63}$/u;
/** It stands in the words of every payment. */
const CURRENCY = /^[\p{L}\p{N}](?:[\p{L}\p{N} .-]{0,30}[\p{L}\p{N}])?$/u;
/** What a page's own code could be called. The host refuses such a publication too. */
const CODE = [
  'page.ts', 'page.mjs',
  'worker.ts', 'worker.mjs',
  'worker-extensions.ts', 'worker-extensions.mjs',
  'domain.ts', 'domain.mjs',
  'index.html',
  'build.ts', 'build.mjs',
  'setup.ts', 'setup.mjs',
  'publish.ts', 'publish.mjs',
];

/**
 * `"verified"` of a page's tendril.json, or null for another page.
 */
export function verifiedOf(manifest: VerifiedManifestInput | null | undefined, directory: string): Verified | null {
  if (manifest?.verified === undefined) return null;
  const { module, topic, releases, currency, theme, ...more } = (manifest.verified ?? {}) as Partial<Verified> & Record<string, unknown>;
  if (typeof module !== 'string' || !module || typeof releases !== 'string' || !TOPIC.test(releases) || typeof topic !== 'string' || !TOPIC.test(topic) || topic === releases) {
    throw failure('verified_invalid', 'tendril.json "verified" needs "module", the app\'s module in Lean, "topic", where its state is, and "releases", another topic for its releases.');
  }
  if (currency !== undefined && (typeof currency !== 'string' || !CURRENCY.test(currency))) {
    throw failure('verified_invalid', 'tendril.json "verified" "currency" is what the page\'s own money is called: up to 32 letters, digits, spaces, dots and dashes, such as "points".');
  }
  if (Object.keys(more).length) {
    throw failure('verified_invalid', `tendril.json "verified" can have "module", "topic", "releases", "currency" and "theme", but not ${Object.keys(more).map(name => `"${name}"`).join(', ')}.`);
  }
  const manifestRecord = manifest as Record<string, unknown>;
  const code = [
    ...CODE.filter(name => existsSync(join(directory, name))),
    ...['worker', 'modules', 'copy', 'publication'].filter(name => manifestRecord[name] !== undefined).map(name => `"${name}" in tendril.json`),
  ];
  if (code.length) {
    throw failure('verified_code', `A verified page has no code of its own, but this one has ${code.join(', ')}. What it does belongs into the app.`);
  }
  return { module, topic, releases, ...(currency === undefined ? {} : { currency }), ...(theme ? { theme } : {}) };
}

/** The files that it publishes: which app it is, and nothing that runs. */
export async function writeVerifiedPage(output: string, configuration: Record<string, unknown>, verified: Verified): Promise<string> {
  await rm(output, { recursive: true, force: true });
  await mkdir(output, { recursive: true });
  // The host serves its own document in place of this one
  await writeFile(join(output, 'index.html'), '<!doctype html><meta charset="utf-8"><title>A verified page</title><p>This page needs a host that serves verified pages.</p>\n');
  await writeFile(join(output, 'configuration.json'), JSON.stringify({ ...configuration, verified }, null, 2) + '\n');
  await writeFile(join(output, 'tendriller-verified.json'), JSON.stringify({ format: 'tendriller-verified/v1', ...verified }, null, 2) + '\n');
  return output;
}

interface ReleaseAppSession {
  query(topic: string, input: null): Promise<{ release?: string } | null>;
  submit(request: { operationId: string; updates: { topic: string; command: string; input: unknown }[]; content: string[] }): Promise<{
    materialized(): Promise<{ outcome: string; rejectionCode?: string }>;
  }>;
}

/**
 * Tells the page's log its rules, what a release is held to, and the release. What it has already it isn't told again.
 */
export async function releaseVerifiedApp(
  session: PublishSession,
  directory: string,
  verified: Verified,
  kit: typeof VerifiedOwnerKit,
): Promise<{ released: boolean }> {
  const verifiedDir = join(directory, 'verified');
  const file = async (name: string): Promise<Buffer> =>
    readFile(join(verifiedDir, name)).catch(() => {
      throw failure('verified_missing', `${join(verifiedDir, name)} isn't there. Make it with \`pnpm ui page ${verified.module} <this folder>\`.`);
    });
  const rulesName = resolveEntryFile(verifiedDir, 'rules') ?? 'rules.mjs';
  const told = await kit.tellVerified(verified, {
    rules: (await file(rulesName)).toString('utf8'),
    spec: await file('spec.json'),
    release: await file('app.release'),
  });
  const call = session.extensions?.call?.bind(session.extensions);
  if (!call) throw Object.assign(Error('Releasing an app needs the page owner (tendril agent run).'), { code: 'OWNER_UNREACHABLE' });
  await call('log.bind', [told.bind]);
  const { topic, command, input } = told.release;
  const app = session as unknown as ReleaseAppSession;
  const now = await app.query(topic, null);
  if (now?.release === input.release) return { released: false };
  const operation = await app.submit({
    operationId: randomBytes(16).toString('hex'),
    updates: [{ topic, command, input }],
    content: [input.release.slice('cas:sha256-'.length)],
  });
  const done = await operation.materialized();
  if (done.outcome === 'rejected') {
    const why = done.rejectionCode === 'app:not_proved' ? 'its proof doesn\'t hold for what this log asks of a release' : done.rejectionCode;
    throw failure('release_refused', `The page's log refused this release: ${why}.`);
  }
  return { released: true };
}
