import { executableBytes } from '@tendriller/kit/helpers/wasm-builder';
import { reportCard } from '@tendriller/kit/helpers/interaction';
import { fingerprint } from './app-saves.mjs';

const chunk = 24 * 1024;
const file = (/** @type {string} */ build, /** @type {number} */ i, prefix = '/system') =>
  (prefix === '/shared/packages' ? '/shared/packages' : '/system') + '/pkg-' + build + '-' + i;
const limit = 1024 * 1024;
const valid = (/** @type {unknown} */ n) => Number.isInteger(n) && /** @type {number} */ (n) > 0 && /** @type {number} */ (n) <= 256;

/** A package as `installPackage` records it. @typedef {{ name: string, build: string, title: string, bytes: number, prefix?: string, derivation?: Derivation | null }} InstalledPackage */
/** A build receipt, as much of it as the shelf names. @typedef {{ drvHash?: string, authority?: unknown, engine?: string, rawDigest?: string, drv?: { language?: string, compiler?: { tool?: string } } }} Derivation */
/** @typedef {ReturnType<typeof import('@tendriller/kit/helpers/interaction').reportCard>} ReportCard */
/** @typedef {{ file(path: string): { readBytes(): Promise<Uint8Array | null | undefined> } }} PackageFiles the OS's files, as far as a package is read */
export async function inspectPackage(/** @type {Uint8Array} */ bytes) {
  if (!(bytes instanceof Uint8Array) || bytes.length > limit) throw Error('Package exceeds 1 MiB.');
  const doc = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes));
  const { name, title, width, height, stateBytes, buttons, wasm } = doc;
  if (
    doc.format !== 'chronolog/rgba-wasm/v1' ||
    typeof name !== 'string' ||
    !/^[a-z][a-z0-9-]{0,47}$/.test(name) ||
    typeof title !== 'string' ||
    !title.trim() ||
    title.length > 48 ||
    !valid(width) ||
    !valid(height) ||
    !Number.isInteger(stateBytes) ||
    stateBytes < 0 ||
    stateBytes + width * height * 4 > 65536 ||
    !Array.isArray(buttons) ||
    buttons.length > 8 ||
    !buttons.every((/** @type {unknown} */ b) => typeof b === 'string' && b.length && b.length <= 24) ||
    typeof wasm !== 'string'
  )
    throw Error('Invalid portable app manifest.');
  const raw = Uint8Array.from(atob(wasm), (c) => c.charCodeAt(0));
  const module = doc.recipe ? executableBytes(raw,doc.language,'rgba-wasm') : raw;
  const compiled = await WebAssembly.compile(module);
  const imports = WebAssembly.Module.imports(compiled);
  if (
    imports.length !== 1 ||
    imports[0].kind !== 'memory' ||
    imports[0].module !== 'env' ||
    imports[0].name !== 'memory' ||
    !WebAssembly.Module.exports(compiled).some((x) => x.kind === 'function' && x.name === 'step')
  )
    throw Error('Expected env.memory and a step export.');
  return {
    id: 'pkg-' + name,
    title,
    width,
    height,
    stateBytes,
    buttons,
    module,
    build: await fingerprint(/** @type {Uint8Array<ArrayBuffer>} read from a file */ (bytes)),
    length: stateBytes + width * height * 4,
    ...(await packageProfile(doc)),
  };
}

// A commutation profile names the package it measured: these bytes without
// the profile, as the packager writes them. The caller passes profileBuild
// with the profile, so one measured for another build is ignored. It only
// guides this browser's own proposals. See rebasePlan in the kit.
async function packageProfile(/** @type {{ profile?: unknown, [field: string]: unknown }} */ doc) {
  if (doc.profile === undefined) return { profile: null, profileBuild: null };
  const { profile, ...rest } = doc;
  return { profile, profileBuild: await fingerprint(new TextEncoder().encode(JSON.stringify(rest) + '\n')) };
}

// What this app can do here: every portable window rewinds, forks and
// verifies a step. Merging and commutation come from the profile.
export function packageCard(/** @type {{ profile: unknown, profileBuild: string | null }} */ { profile, profileBuild }) {
  return reportCard({ build: /** @type {string} */ (profileBuild), profile: /** @type {Parameters<typeof reportCard>[0]['profile']} */ (profile), rewind: true, fork: true, verify: true });
}
export function cardText(/** @type {ReportCard} */ card) {
  return card.rows.map(([name, ok]) => name + ' ' + (ok ? '✓' : '–')).join(' · ') + '\n' + card.commutation;
}

export async function loadPackage(/** @type {PackageFiles} */ os, /** @type {InstalledPackage & { bytes: number }} */ pkg) {
  const bytes = new Uint8Array(pkg.bytes);
  const prefix = pkg.prefix === '/shared/packages' ? '/shared/packages' : '/system';
  for (let offset = 0; offset < bytes.length; offset += chunk) {
    const block = await os.file(file(pkg.build, offset / chunk, prefix)).readBytes();
    if (block?.length !== Math.min(chunk, bytes.length - offset)) throw Error('Package incomplete.');
    bytes.set(block, offset);
  }
  if ((await fingerprint(bytes)) !== pkg.build) throw Error('Package digest mismatch.');
  const app = await inspectPackage(bytes);
  if (app.id !== pkg.name || app.title !== pkg.title) throw Error('Package identity mismatch.');
  return { ...app, bytes };
}

/**
 * @param {{ extensions: { call(name: string, args: unknown[]): Promise<unknown> } }} session
 * @param {PackageFiles} os
 * @param {InstalledPackage} pkg
 * @param {unknown} admin
 */
export async function enablePackage(session, os, pkg, admin) {
  if (await session.extensions.call('compute.enabled', [pkg.build])) return;
  if (!admin) throw Error('A page administrator must enable this build for attested execution first.');
  const app = await loadPackage(os, pkg);
  if (
    !confirm(
      'Enable ' +
        pkg.title +
        ' for this Shared VM?\n' +
        pkg.build +
        '\nThis publisher report is not a verified build. Only enable code you trust.'
    )
  )
    throw Error('Execution cancelled.');
  await session.extensions.call('compute.grant', [app.bytes]);
}

// A room may retain only the identifier of an older build receipt.
export function packageLabel(/** @type {Pick<InstalledPackage, 'build' | 'bytes' | 'derivation'>} */ {build, bytes, derivation: receipt}) {
  const size = Math.max(1, Math.ceil(bytes / 1024)) + ' KiB';
  if (!receipt?.drvHash) return { text: build.slice(0, 8) + ' · ' + size, title: build };
  const kind = receipt.authority ? 'Native publisher' : receipt.drv ? 'Metered' : 'Build';
  const language = receipt.drv?.language?.toUpperCase();
  const text = [kind, receipt.drvHash.slice(0, 7), language, size].filter(Boolean).join(' · ');
  const tool = receipt.drv?.compiler?.tool;
  const title = [kind, 'drv:' + receipt.drvHash.slice(0, 16), receipt.engine,
    tool && 'compiler:' + tool, receipt.rawDigest && 'sha256:' + receipt.rawDigest.slice(0, 12)].filter(Boolean).join(' · ');
  return { text, title };
}

/**
 * The Apps drawer's installed packages. Returns a function that redraws it.
 * @param {object} shelf
 * @param {PackageFiles & { writeFiles(files: { path: string, bytes: Uint8Array }[]): Promise<unknown> }} shelf.os
 * @param {{ extensions: { call(name: string, args: unknown[]): Promise<unknown> } }} shelf.session
 * @param {(app: InstalledPackage & { id: string }) => unknown} shelf.launch
 * @param {(name: string, args: Record<string, unknown>) => Promise<unknown>} shelf.command
 * @param {() => unknown} shelf.admin
 * @param {() => unknown} shelf.shared
 * @param {() => Record<string, InstalledPackage>} shelf.packages
 */
export function packageShelf({ os, session, launch, command, admin, shared, packages }) {
  const get = (/** @type {string} */ id) => /** @type {PageElement} in index.html */ (document.getElementById(id));
  const list = get('room-packages'),
    picker = get('package-file'),
    note = get('package-note');
  /** @type {string | undefined} */
  let signature;
  let working = false;
  async function run(/** @type {() => unknown} */ task) {
    if (working) return;
    working = true;
    picker.disabled = true;
    try {
      note.textContent = 'Working…';
      note.textContent = /** @type {string | undefined} */ (await task()) || '';
    } catch (error) {
      note.textContent = /** @type {Error} */ (error).message;
    } finally {
      working = false;
      picker.disabled = false;
    }
  }
  picker.onchange = () => {
    const selected = picker.files?.[0];
    picker.value = '';
    if (!selected) return;
    void run(async () => {
      if (!admin() || !shared()) throw Error('Only an administrator of this Shared VM can install apps.');
      if (selected.size > limit) throw Error('Package exceeds 1 MiB.');
      const bytes = new Uint8Array(await selected.arrayBuffer());
      const app = await inspectPackage(bytes);
      const old = packages()[app.id];
      if (old?.build === app.build) {
        try {
          await enablePackage(session, os, old, admin());
          await loadPackage(os, old);
          return 'Already installed.';
        } catch {
          /* Allow repair from the exact same bytes. */
        }
      }
      if (
        !confirm(
          (old ? 'Update ' : 'Install ') +
            app.title +
            ' for everyone in this Shared VM?\n' +
            app.build +
            '\n\nWhat this app can do here\n' +
            cardText(packageCard(app)) +
            '\n\nOnly install trusted Wasm. Existing windows keep their original version.'
        )
      )
        return '';
      await session.extensions.call('compute.grant', [bytes]);
      const manifest = {
        name: app.id,
        build: app.build,
        title: app.title,
        base: old?.build ?? null,
        bytes: bytes.length,
      };
      const chunks = [];
      for (let offset = 0; offset < bytes.length; offset += chunk)
        chunks.push({ path: file(app.build, offset / chunk), bytes: bytes.slice(offset, offset + chunk) });
      // Content-addressed staging. Reinstalling identical bytes repairs a missing block.
      await os.writeFiles(chunks);
      await loadPackage(os, manifest);
      await command('installPackage', manifest);
      return app.title + ' installed for this Shared VM.';
    });
  };
  return () => {
    const items = Object.values(packages());
    const key = JSON.stringify([items, admin(), shared()]);
    if (key === signature) return;
    signature = key;
    const shelf = get('package-shelf');
    if (shelf) shelf.hidden = items.length === 0 && !admin();
    get('package-install').hidden = !admin();
    get('package-install').disabled = !shared();
    get('package-count').textContent = String(items.length);
    list.replaceChildren();
    for (const pkg of items) {
      const row = document.createElement('div'),
        open = document.createElement('button');
      row.className = 'saved-app-row';
      const build = document.createElement('small');
      const label = packageLabel(pkg);
      build.textContent = label.text;
      open.append(pkg.title, build);
      open.disabled = !shared();
      open.title = label.title;
      open.onclick = () => run(() => launch({ ...pkg, id: pkg.name }));
      row.append(open);
      if (admin()) {
        const remove = document.createElement('button');
        remove.textContent = '×';
        remove.title = 'Uninstall ' + pkg.title;
        remove.disabled = !shared();
        remove.onclick = () =>
          run(async () => {
            if (!confirm('Remove ' + pkg.title + ' from the launcher? Open windows stay pinned.')) return '';
            await command('installPackage', { name: pkg.name, base: pkg.build, remove: true });
            return 'Removed from launcher.';
          });
        row.append(remove);
      }
      list.append(row);
    }
  };
}
