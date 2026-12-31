// A verified page (docs/VERIFIED_PAGES.md): `"verified"` in tendril.json, and the folder `verified/` that `pnpm ui page` of
// chronolog-ledger makes. It publishes no code. Its log gets the app's rules and what each release is held to, and then the release.
import { mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { randomBytes } from 'node:crypto';
import { join } from 'node:path';
import type * as VerifiedOwnerKit from '@tendriller/kit/helpers/verified-owner';
import { resolveEntryFile } from './page-config.ts';
import type { PublishSession } from './page-publish.ts';
import { fillPattern, type TemplateParams } from './template-registry.ts';

export interface Verified {
  module: string;
  releases: string;
  topic: string;
  currency?: string;
  owner?: true;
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
export function verifiedOf(
  manifest: VerifiedManifestInput | null | undefined,
  directory: string,
  params?: TemplateParams,
): Verified | null {
  if (manifest?.verified === undefined) return null;
  const { module, topic, releases, currency: called, owner, theme, ...more } = (manifest.verified ?? {}) as Partial<Verified> & Record<string, unknown>;
  const currency = params && typeof called === 'string' ? fillPattern(called, params) : called;
  if (typeof module !== 'string' || !module || typeof releases !== 'string' || !TOPIC.test(releases) || typeof topic !== 'string' || !TOPIC.test(topic) || topic === releases) {
    throw failure('verified_invalid', 'tendril.json "verified" needs "module", the app\'s module in Lean, "topic", where its state is, and "releases", another topic for its releases.');
  }
  if (currency !== undefined && (typeof currency !== 'string' || !CURRENCY.test(currency))) {
    throw failure('verified_invalid', 'tendril.json "verified" "currency" is what the page\'s own money is called: up to 32 letters, digits, spaces, dots and dashes, such as "points".');
  }
  if (owner !== undefined && ((owner as unknown) !== true || currency !== undefined)) {
    throw failure('verified_invalid', 'tendril.json "verified" "owner" is true for an app without money that has its owner\'s acts under it (`Owner.beside`), and isn\'t there for any other. An app with a "currency" has them anyway.');
  }
  if (Object.keys(more).length) {
    throw failure('verified_invalid', `tendril.json "verified" can have "module", "topic", "releases", "currency", "owner" and "theme", but not ${Object.keys(more).map(name => `"${name}"`).join(', ')}.`);
  }
  const manifestRecord = manifest as Record<string, unknown>;
  const code = [
    ...CODE.filter(name => existsSync(join(directory, name))),
    ...['worker', 'modules', 'copy', 'publication'].filter(name => manifestRecord[name] !== undefined).map(name => `"${name}" in tendril.json`),
  ];
  if (code.length) {
    throw failure('verified_code', `A verified page has no code of its own, but this one has ${code.join(', ')}. What it does belongs into the app.`);
  }
  return { module, topic, releases, ...(currency === undefined ? {} : { currency }), ...(owner ? { owner } : {}), ...(theme ? { theme } : {}) };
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
  query(topic: string, input: null): Promise<{ release?: string; waits?: { release: string; spec: string } } | null>;
  submit(request: { operationId: string; updates: { topic: string; command: string; input: unknown }[]; content: string[] }): Promise<{
    materialized(): Promise<{ outcome: string; rejectionCode?: string }>;
  }>;
  content: { put(bytes: Uint8Array, options: { visibility: string }): Promise<{ hash: string }> };
}

async function filesOf(directory: string, verified: Verified) {
  const verifiedDir = join(directory, 'verified');
  const file = async (name: string): Promise<Buffer> =>
    readFile(join(verifiedDir, name)).catch(() => {
      throw failure('verified_missing', `${join(verifiedDir, name)} isn't there. Make it with \`pnpm ui page ${verified.module} <this folder>\`.`);
    });
  const rulesName = resolveEntryFile(verifiedDir, 'rules') ?? 'rules.mjs';
  return { rules: (await file(rulesName)).toString('utf8'), spec: await file('spec.json'), release: await file('app.release') };
}

const numberOf = (ref: string): string => ref.slice('cas:sha256-'.length);

async function tellReleases(
  session: PublishSession,
  update: { topic: string; command: string; input: unknown },
  refs: readonly string[],
): Promise<void> {
  const app = session as unknown as ReleaseAppSession;
  const operation = await app.submit({
    operationId: randomBytes(16).toString('hex'),
    updates: [update],
    content: refs.map(numberOf),
  });
  const done = await operation.materialized();
  if (done.outcome !== 'rejected') return;
  const code = String(done.rejectionCode);
  const why = code.startsWith('app:not_proved')
    ? `its proof doesn't hold for what this log asks of a release (${code})`
    : code.startsWith('app:nothing_released')
      ? 'an owner has to publish the page once before'
      : code;
  throw failure('release_refused', `The page's log refused this release: ${why}.`);
}

/**
 * Hands the app in for an owner to let in, on the page and on a sheet of its own (docs/VERIFIED_PAGES.md "New versions"). Whoever may write can.
 */
export async function handInVerifiedApp(
  session: PublishSession,
  directory: string,
  verified: Verified,
  kit: typeof VerifiedOwnerKit,
): Promise<{ handedIn: boolean; number: string; words: string }> {
  const files = await filesOf(directory, verified);
  const { handIn } = await kit.tellVerified(verified, files);
  const { input } = handIn;
  const numbers = { number: numberOf(input.handIn), words: numberOf(input.spec) };
  const app = session as unknown as ReleaseAppSession;
  const now = await app.query(handIn.topic, null);
  if (now?.release === input.handIn || (now?.waits?.release === input.handIn && now.waits.spec === input.spec)) {
    return { handedIn: false, ...numbers };
  }
  for (const [ref, bytes] of [[input.handIn, files.release], [input.spec, files.spec]] as const) {
    const put = await app.content.put(new Uint8Array(bytes), { visibility: 'public' });
    if (put.hash !== numberOf(ref)) throw Error('This page stores content in another way than its app was made for.');
  }
  await tellReleases(session, handIn, [input.handIn, input.spec]);
  return { handedIn: true, ...numbers };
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
  const told = await kit.tellVerified(verified, await filesOf(directory, verified));
  const call = session.extensions?.call?.bind(session.extensions);
  if (!call) throw Object.assign(Error('Releasing an app needs the page owner (tendril agent run).'), { code: 'OWNER_UNREACHABLE' });
  await call('log.bind', [told.bind]);
  const { release } = told.release.input;
  const app = session as unknown as ReleaseAppSession;
  const now = await app.query(told.release.topic, null);
  if (now?.release === release) return { released: false };
  let shown: { readonly program: string } | null;
  try {
    shown = await call('log.release', [{ topic: told.release.topic, release }]) as { readonly program: string } | null;
  } catch (error) {
    const err = error as { readonly code?: string; readonly message?: string };
    const code = String(err.code ?? '');
    const msg = String(err.message ?? '');
    const shownCode = /^(?:app:not_proved|app:nothing_released|app:not_yours_to_release)/u.test(code)
      ? code
      : /(app:(?:not_proved|nothing_released|not_yours_to_release)[^\n]*)/u.exec(msg)?.[1] ?? '';
    if (shownCode) {
      const why = shownCode.startsWith('app:not_proved')
        ? `its proof doesn't hold for what this log asks of a release (${shownCode})`
        : shownCode.startsWith('app:nothing_released')
          ? 'an owner has to publish the page once before'
          : shownCode;
      throw failure('release_refused', `The page's log refused this release: ${why}.`);
    }
    throw error;
  }
  if (typeof shown?.program !== 'string') {
    throw failure('release_refused', 'The page\'s log refused this release: no checked program was shown for it.');
  }
  return { released: true };
}
