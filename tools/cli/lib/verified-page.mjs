// A verified page (docs/VERIFIED_PAGES.md): `"verified"` in tendril.json, and the folder `verified/` that `pnpm ui page` of
// chronolog-ledger makes. It publishes no code. Its log gets the app's rules and what each release is held to, and then the release.
import { mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { randomBytes } from 'node:crypto';
import { join } from 'node:path';
import { fillPattern } from './template-registry.mjs';

/** @typedef {{ module: string, releases: string, topic: string, currency?: string, owner?: true, theme?: import('@tendriller/kit/helpers/verified-owner').Theme }} Verified */
/** @typedef {import('./page-publish.mjs').PublishSession} PublishSession */
const failure = (/** @type {string} */ code, /** @type {string} */ message) => Object.assign(new Error(message), { code });
const TOPIC = /^[a-z][a-z0-9/_-]{0,63}$/u;
/** It stands in the words of every payment. */
const CURRENCY = /^[\p{L}\p{N}](?:[\p{L}\p{N} .-]{0,30}[\p{L}\p{N}])?$/u;
/** What a page's own code could be called. The host refuses such a publication too. */
const CODE = ['page.mjs', 'worker.mjs', 'worker-extensions.mjs', 'domain.mjs', 'index.html', 'build.mjs', 'setup.mjs', 'publish.mjs'];

/**
 * `"verified"` of a page's tendril.json, or null for another page.
 * @param {{ verified?: unknown, worker?: unknown, modules?: unknown, copy?: unknown, publication?: unknown } | null | undefined} manifest
 * @param {string} directory
 * @param {import('./template-registry.mjs').TemplateParams} [params] Of the template it is made from, for `{{…}}` in the currency's name.
 * @returns {Verified | null}
 */
export function verifiedOf(manifest, directory, params) {
  if (manifest?.verified === undefined) return null;
  const { module, topic, releases, currency: called, owner, theme, ...more } = /** @type {Partial<Verified>} */ (manifest.verified ?? {});
  const currency = params && typeof called === 'string' ? fillPattern(called, params) : called;
  if (typeof module !== 'string' || !module || typeof releases !== 'string' || !TOPIC.test(releases) || typeof topic !== 'string' || !TOPIC.test(topic) || topic === releases) {
    throw failure('verified_invalid', 'tendril.json "verified" needs "module", the app\'s module in Lean, "topic", where its state is, and "releases", another topic for its releases.');
  }
  if (currency !== undefined && (typeof currency !== 'string' || !CURRENCY.test(currency))) throw failure('verified_invalid', 'tendril.json "verified" "currency" is what the page\'s own money is called: up to 32 letters, digits, spaces, dots and dashes, such as "points".');
  if (owner !== undefined && (/** @type {unknown} */ (owner) !== true || currency !== undefined)) throw failure('verified_invalid', 'tendril.json "verified" "owner" is true for an app without money that has its owner\'s acts under it (`Owner.beside`), and isn\'t there for any other. An app with a "currency" has them anyway.');
  if (Object.keys(more).length) throw failure('verified_invalid', `tendril.json "verified" can have "module", "topic", "releases", "currency", "owner" and "theme", but not ${Object.keys(more).map(name => `"${name}"`).join(', ')}.`);
  const code = [...CODE.filter(name => existsSync(join(directory, name))), ...['worker', 'modules', 'copy', 'publication'].filter(name => /** @type {Record<string, unknown>} */ (manifest)[name] !== undefined).map(name => `"${name}" in tendril.json`)];
  if (code.length) throw failure('verified_code', `A verified page has no code of its own, but this one has ${code.join(', ')}. What it does belongs into the app.`);
  return { module, topic, releases, ...(currency === undefined ? {} : { currency }), ...(owner ? { owner } : {}), ...(theme ? { theme } : {}) };
}

/** The files that it publishes: which app it is, and nothing that runs. @param {string} output @param {Record<string, unknown>} configuration @param {Verified} verified */
export async function writeVerifiedPage(output, configuration, verified) {
  await rm(output, { recursive: true, force: true });
  await mkdir(output, { recursive: true });
  // The host serves its own document in place of this one
  await writeFile(join(output, 'index.html'), '<!doctype html><meta charset="utf-8"><title>A verified page</title><p>This page needs a host that serves verified pages.</p>\n');
  await writeFile(join(output, 'configuration.json'), JSON.stringify({ ...configuration, verified }, null, 2) + '\n');
  await writeFile(join(output, 'tendriller-verified.json'), JSON.stringify({ format: 'tendriller-verified/v1', ...verified }, null, 2) + '\n');
  return output;
}

/** @typedef {typeof import('@tendriller/kit/helpers/verified-owner')} OwnerKit The workspace's. */
/** What stands in `verified/`. @param {string} directory @param {Verified} verified */
async function filesOf(directory, verified) {
  const file = async (/** @type {string} */ name) => await readFile(join(directory, 'verified', name)).catch(() => { throw failure('verified_missing', `${join(directory, 'verified', name)} isn't there. Make it with \`pnpm ui page ${verified.module} <this folder>\`.`); });
  return { rules: (await file('rules.mjs')).toString('utf8'), spec: await file('spec.json'), release: await file('app.release') };
}
/** What an owner sees on the sheet that lets it in, and compares. @param {string} ref */
const numberOf = ref => ref.slice('cas:sha256-'.length);
/** Writes to the topic of the releases, or says why not. @param {PublishSession} session @param {{ topic: string, command: string, input: unknown }} update @param {readonly string[]} refs */
async function tellReleases(session, update, refs) {
  const app = /** @type {any} */ (session), operation = await app.submit({ operationId: randomBytes(16).toString('hex'), updates: [update], content: refs.map(numberOf) }), done = await operation.materialized();
  if (done.outcome !== 'rejected') return;
  const code = String(done.rejectionCode), why = code.startsWith('app:not_proved') ? `its proof doesn't hold for what this log asks of a release (${code})` : code.startsWith('app:nothing_released') ? 'an owner has to publish the page once before' : code;
  throw failure('release_refused', `The page's log refused this release: ${why}.`);
}

/**
 * Hands the app in for an owner to let in, on the page and on a sheet of its own (docs/VERIFIED_PAGES.md "New versions"). Whoever may write can.
 * @param {PublishSession} session @param {string} directory @param {Verified} verified @param {OwnerKit} kit
 * @returns {Promise<{ handedIn: boolean, number: string, words: string }>} `handedIn`: false if the page runs it already, or it waits already.
 */
export async function handInVerifiedApp(session, directory, verified, kit) {
  const files = await filesOf(directory, verified), { handIn } = await kit.tellVerified(verified, files), { input } = handIn;
  const numbers = { number: numberOf(input.handIn), words: numberOf(input.spec) };
  const now = /** @type {{ release?: string, waits?: { release: string, spec: string } } | null} */ (await session.query(handIn.topic, null));
  if (now?.release === input.handIn || (now?.waits?.release === input.handIn && now.waits.spec === input.spec)) return { handedIn: false, ...numbers };
  for (const [ref, bytes] of /** @type {const} */ ([[input.handIn, files.release], [input.spec, files.spec]])) {
    const put = await /** @type {any} */ (session).content.put(new Uint8Array(bytes), { visibility: 'public' });
    if (put.hash !== numberOf(ref)) throw Error('This page stores content in another way than its app was made for.');
  }
  await tellReleases(session, handIn, [input.handIn, input.spec]);
  return { handedIn: true, ...numbers };
}

/**
 * Tells the page's log its rules, what a release is held to, and the release. What it has already it isn't told again.
 * @param {PublishSession} session @param {string} directory @param {Verified} verified @param {OwnerKit} kit
 * @returns {Promise<{ released: boolean }>}
 */
export async function releaseVerifiedApp(session, directory, verified, kit) {
  const told = await kit.tellVerified(verified, await filesOf(directory, verified));
  const call = /** @type {(name: string, args: unknown[]) => Promise<unknown>} */ (session.extensions?.call?.bind(session.extensions));
  if (!call) throw Object.assign(Error('Releasing an app needs the page owner (tendril agent run).'), { code: 'OWNER_UNREACHABLE' });
  await call('log.bind', [told.bind]);
  const { release } = told.release.input, now = /** @type {{ release?: string } | null} */ (await session.query(told.release.topic, null));
  if (now?.release === release) return { released: false };
  await tellReleases(session, told.release, [release]);
  return { released: true };
}
