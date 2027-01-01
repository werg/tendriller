import { reportCard } from '@tendriller/kit/helpers/interaction';
import { fingerprint } from './app-saves.ts';

const chunk = 24 * 1024;
const file = (build: string, i: number, prefix = '/system') =>
  (prefix === '/shared/packages' ? '/shared/packages' : '/system') + '/pkg-' + build + '-' + i;
const limit = 1024 * 1024;
const valid = (n: unknown) => Number.isInteger(n) && (n as number) > 0 && (n as number) <= 256;

/** A package as `installPackage` records it. */
export interface InstalledPackage {
  name: string;
  build: string;
  title: string;
  bytes: number;
  prefix?: string;
  derivation?: Derivation | null;
}

/** A build receipt, as much of it as the shelf names. */
export type Derivation = {
  drvHash?: string;
  rawDigest?: string;
  authority?: unknown;
  engine?: string;
  drv?: { language?: string; compiler?: { tool?: string } };
};

export type ReportCard = ReturnType<typeof reportCard>;

/** The OS's files, as far as a package is read. */
export interface PackageFiles {
  file(path: string): { readBytes(): Promise<Uint8Array | null | undefined> };
}

export async function inspectPackage(bytes: Uint8Array) {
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
    !buttons.every((b: unknown) => typeof b === 'string' && b.length && b.length <= 24) ||
    typeof wasm !== 'string'
  )
    throw Error('Invalid portable app manifest.');
  const module = Uint8Array.from(atob(wasm), (c) => c.charCodeAt(0));
  const compiled = await WebAssembly.compile(module);
  const imports = WebAssembly.Module.imports(compiled);
  const firstImport = imports[0];
  if (
    imports.length !== 1 ||
    !firstImport ||
    firstImport.kind !== 'memory' ||
    firstImport.module !== 'env' ||
    firstImport.name !== 'memory' ||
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
    build: await fingerprint(bytes as Uint8Array<ArrayBuffer>),
    length: stateBytes + width * height * 4,
    ...(await packageProfile(doc)),
  };
}

// A commutation profile names the package it measured: these bytes without
// the profile, as the packager writes them. The caller passes profileBuild
// with the profile, so one measured for another build is ignored. It only
// guides this browser's own proposals. See rebasePlan in the kit.
async function packageProfile(doc: { profile?: unknown; [field: string]: unknown }) {
  if (doc.profile === undefined) return { profile: null, profileBuild: null };
  const { profile, ...rest } = doc;
  return { profile, profileBuild: await fingerprint(new TextEncoder().encode(JSON.stringify(rest) + '\n')) };
}

// What this app can do here: every portable window rewinds, forks and
// verifies a step. Merging and commutation come from the profile.
export function packageCard({ profile, profileBuild }: { profile: unknown; profileBuild: string | null }) {
  return reportCard({ build: profileBuild as string, profile: profile as Parameters<typeof reportCard>[0]['profile'], rewind: true, fork: true, verify: true });
}
export function cardText(card: ReportCard) {
  return card.rows.map(([name, ok]) => name + ' ' + (ok ? '✓' : '–')).join(' · ') + '\n' + card.commutation;
}

export async function loadPackage(os: PackageFiles, pkg: InstalledPackage & { bytes: number }) {
  const bytes = new Uint8Array(pkg.bytes);
  const prefix = pkg.prefix === '/shared/packages' ? '/shared/packages' : '/system';
  const offsets: number[] = [];
  for (let offset = 0; offset < bytes.length; offset += chunk) offsets.push(offset);
  let next = 0;
  const workers = Math.min(6, offsets.length);
  await Promise.all(Array.from({ length: workers }, async () => {
    while (next < offsets.length) {
      const offset = offsets[next++]!;
      const block = await os.file(file(pkg.build, offset / chunk, prefix)).readBytes();
      if (block?.length !== Math.min(chunk, bytes.length - offset)) throw Error('Package incomplete.');
      bytes.set(block, offset);
    }
  }));
  if ((await fingerprint(bytes)) !== pkg.build) throw Error('Package digest mismatch.');
  const app = await inspectPackage(bytes);
  if (app.id !== pkg.name || app.title !== pkg.title) throw Error('Package identity mismatch.');
  return { ...app, bytes };
}

export async function enablePackage(
  session: { extensions: { call(name: string, args: unknown[]): Promise<unknown> } },
  os: PackageFiles,
  pkg: InstalledPackage,
  admin: unknown,
) {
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
export function packageLabel({ build, bytes, derivation: receipt }: Pick<InstalledPackage, 'build' | 'bytes' | 'derivation'>) {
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

export interface PackageShelfOptions {
  os: PackageFiles & { writeFiles(files: { path: string; bytes: Uint8Array }[]): Promise<unknown> };
  session: { extensions: { call(name: string, args: unknown[]): Promise<unknown> } };
  launch: (app: InstalledPackage & { id: string }) => unknown;
  command: (name: string, args: Record<string, unknown>) => Promise<unknown>;
  admin: () => unknown;
  shared: () => unknown;
  packages: () => Record<string, InstalledPackage>;
}

/** The Apps drawer's installed packages. Returns a function that redraws it. */
export function packageShelf({ os, session, launch, command, admin, shared, packages }: PackageShelfOptions) {
  const get = (id: string) => document.getElementById(id) as PageElement;
  const list = get('room-packages'),
    picker = get('package-file'),
    note = get('package-note');
  let signature: string | undefined;
  let working = false;
  async function run(task: () => unknown) {
    if (working) return;
    working = true;
    picker.disabled = true;
    try {
      note.textContent = 'Working…';
      note.textContent = ((await task()) as string | undefined) || '';
    } catch (error) {
      note.textContent = error instanceof Error ? error.message : String(error);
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
      const chunks: { path: string; bytes: Uint8Array }[] = [];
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
