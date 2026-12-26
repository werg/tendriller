// A verified page (docs/VERIFIED_PAGES.md): `"verified"` in tendril.json, and the folder `verified/` that `pnpm ui page` of
// chronolog-ledger makes. It publishes no code. Its log gets the app's rules and what each release is held to, and then the release.
import { mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { randomBytes } from 'node:crypto';
import { join } from 'node:path';

/** @typedef {'mui' | 'radix-tailwind' | 'safe-mode'} Pack */
/** @typedef {{ module: string, releases: string, topic?: string, ledger?: boolean, pack?: Pack, components?: 'aria' | 'material' }} Verified */
/** @typedef {import('./page-publish.mjs').PublishSession} PublishSession */
const failure = (/** @type {string} */ code, /** @type {string} */ message) => Object.assign(new Error(message), { code });
const TOPIC = /^[a-z][a-z0-9/_-]{0,63}$/u;
const PACKS = ['mui', 'radix-tailwind', 'safe-mode'];
/** What a page's own code could be called. The host refuses such a publication too. */
const CODE = ['page.mjs', 'worker.mjs', 'worker-extensions.mjs', 'domain.mjs', 'index.html', 'build.mjs', 'setup.mjs', 'publish.mjs'];

/**
 * `"verified"` of a page's tendril.json, or null for another page.
 * @param {{ verified?: unknown, worker?: unknown, modules?: unknown, copy?: unknown, publication?: unknown } | null | undefined} manifest
 * @param {string} directory
 * @returns {Verified | null}
 */
export function verifiedOf(manifest, directory) {
  if (manifest?.verified === undefined) return null;
  const { module, topic, releases, ledger, pack, components } = /** @type {Partial<Verified>} */ (manifest.verified ?? {});
  const isLedger = ledger === true;
  if (typeof module !== 'string' || !module || typeof releases !== 'string' || !TOPIC.test(releases) || (!isLedger && (typeof topic !== 'string' || !TOPIC.test(topic) || topic === releases)) || (isLedger && topic !== undefined && (typeof topic !== 'string' || !TOPIC.test(topic) || topic === releases))) {
    throw failure('verified_invalid', 'tendril.json "verified" needs "module", the app\'s module in Lean, "releases" (topic for releases), and either "topic" (its own state topic) or "ledger": true.');
  }
  if (pack !== undefined && !PACKS.includes(pack)) throw failure('verified_invalid', 'tendril.json "verified" "pack" must be one of: "mui", "radix-tailwind", or "safe-mode".');
  if (components !== undefined && !['aria', 'material'].includes(components)) throw failure('verified_invalid', 'tendril.json "verified" "components" must be "aria" or "material" (prefer "pack").');
  const code = [...CODE.filter(name => existsSync(join(directory, name))), ...['worker', 'modules', 'copy', 'publication'].filter(name => /** @type {Record<string, unknown>} */ (manifest)[name] !== undefined).map(name => `"${name}" in tendril.json`)];
  if (code.length) throw failure('verified_code', `A verified page has no code of its own, but this one has ${code.join(', ')}. What it does belongs into the app.`);
  return { module, releases, ...(topic ? { topic } : {}), ...(isLedger ? { ledger: true } : {}), ...(pack ? { pack } : {}), ...(components ? { components } : {}) };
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

/**
 * Tells the page's log its rules, what a release is held to, and the release. What it has already it isn't told again.
 * @param {PublishSession} session @param {string} directory @param {Verified} verified @param {typeof import('@tendriller/kit/helpers/verified-owner')} kit The workspace's.
 * @returns {Promise<{ released: boolean }>}
 */
export async function releaseVerifiedApp(session, directory, verified, kit) {
  const file = async (/** @type {string} */ name) => await readFile(join(directory, 'verified', name)).catch(() => { throw failure('verified_missing', `${join(directory, 'verified', name)} isn't there. Make it with \`pnpm ui page ${verified.module} <this folder>\`.`); });
  const rules = verified.ledger ? undefined : (await file('rules.mjs')).toString('utf8');
  const told = await kit.tellVerified(verified, { ...(rules !== undefined ? { rules } : {}), spec: await file('spec.json'), release: await file('app.release') });
  const call = /** @type {(name: string, args: unknown[]) => Promise<unknown>} */ (session.extensions?.call?.bind(session.extensions));
  if (!call) throw Object.assign(Error('Releasing an app needs the page owner (tendril agent run).'), { code: 'OWNER_UNREACHABLE' });
  await call('log.bind', [told.bind]);
  const { topic, command, input } = told.release, app = /** @type {any} */ (session);
  const now = /** @type {{ release?: string } | null} */ (await app.query(topic, null));
  if (now?.release === input.release) return { released: false };
  const operation = await app.submit({ operationId: randomBytes(16).toString('hex'), updates: [{ topic, command, input }], content: [input.release.slice('cas:sha256-'.length)] }), done = await operation.materialized();
  if (done.outcome === 'rejected') {
    const why = done.rejectionCode === 'app:not_proved' ? 'its proof doesn\'t hold for what this log asks of a release' : done.rejectionCode;
    throw failure('release_refused', `The page's log refused this release: ${why}.`);
  }
  return { released: true };
}
