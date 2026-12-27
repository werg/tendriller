// Shared by the hosted authority, CI and independent release verification.
import { sha256 } from '@noble/hashes/sha2.js';
import { bytesToHex } from '@noble/hashes/utils.js';

/**
 * One line of the release log: what it names, its source commit, and its bytes (`sha256` and
 * `urls`) or, for the Home template, its tree.
 */
export interface ReleaseEntry {
  key: string;
  version: string;
  commitSha: string;
  sha256?: string;
  treeRoot?: string;
  manifestHash?: string;
  urls?: string[];
}

export interface OsArchive {
  name: string;
  version: string;
  integrity: string;
}

export interface OsCatalog {
  format: 'chronolog-os-release/v1';
  source_commit: string;
  archives: OsArchive[];
}

export interface OsManifest {
  readonly source_commit: string;
  readonly archives: readonly OsArchive[];
}

export interface NpmManifest {
  readonly source_commit: string;
  readonly version: string;
  readonly artifacts: readonly { readonly name: string; readonly sha256: string }[];
}

export interface CoreManifest {
  readonly format: 'tendriller-core-release';
  readonly source_commit: string;
  readonly version: string;
  readonly artifacts: readonly { readonly role: string; readonly sha256: string; readonly file: string; readonly url: string }[];
  readonly home?: { readonly treeRoot: string; readonly manifestHash: string };
  readonly platform?: { readonly treeRoot: string; readonly manifestHash: string; readonly fileCount?: number };
}

/** SHA-256 (hex) of bytes or UTF-8 text. */
export const digest = (value: string | Uint8Array): string =>
  bytesToHex(sha256(typeof value === 'string' ? new TextEncoder().encode(value) : value));

export const osNames = Object.freeze(
  ['', '-apps', '-nixpkgs', '-tools'].map((suffix) => '@chronolog/wasm-os' + suffix),
);

const prefix = 'shell/chronolog-os/';
const origin = 'https://github.com/werg/chronolog-os/releases/download/';
const format = 'chronolog-os-release/v1' as const;

export function osCatalog(archives: readonly OsArchive[], source: string): OsCatalog {
  if (typeof source !== 'string' || !/^[a-f0-9]{40}$/u.test(source)) throw Error('Invalid OS source commit');
  return { format, source_commit: source, archives: normalize(archives) };
}

/** The complete OS package set in its fixed order, each pin checked. */
export function normalize(archives: readonly OsArchive[]): OsArchive[] {
  if (!Array.isArray(archives) || archives.length !== osNames.length) {
    throw Error('Expected the complete OS package set and source commit');
  }
  return osNames.map((name, i) => {
    const row = archives[i];
    if (
      row?.name !== name ||
      typeof row.version !== 'string' ||
      !/^\d+\.\d+\.\d+(?:-[a-zA-Z0-9.-]+)?$/u.test(row.version) ||
      typeof row.integrity !== 'string' ||
      !/^sha512-[A-Za-z0-9+/]{86}==$/u.test(row.integrity)
    ) {
      throw Error('Invalid OS pin for ' + name);
    }
    return { name, version: row.version, integrity: row.integrity };
  });
}

export const osBytes = (catalog: OsCatalog): string => JSON.stringify(catalog) + '\n';
export const setId = (archives: readonly OsArchive[]): string => digest(JSON.stringify(archives));

export function osEntry(manifest: OsManifest): ReleaseEntry {
  const catalog = osCatalog(manifest.archives, manifest.source_commit);
  const id = setId(catalog.archives);
  const first = catalog.archives[0];
  if (!first) throw Error('OS manifest must contain at least one archive');
  return {
    key: prefix + id,
    version: first.version + '+os.' + id,
    commitSha: catalog.source_commit,
    sha256: digest(osBytes(catalog)),
    urls: [origin + 'os-set-' + id + '/os.json'],
  };
}

/** Chronolog's packages by name. Which ones a version has, its release says itself. */
const NPM_NAME = /^(?:@chronolog\/([a-z][a-z0-9-]*)|(chronolog-db))$/u;

export function npmEntries({ source_commit: commitSha, version, artifacts }: NpmManifest): ReleaseEntry[] {
  if (
    typeof commitSha !== 'string' ||
    !/^[a-f0-9]{40}$/u.test(commitSha) ||
    typeof version !== 'string' ||
    !/^\d+\.\d+\.\d+(?:-[a-zA-Z0-9.-]+)?$/u.test(version) ||
    !Array.isArray(artifacts) ||
    new Set(artifacts.map(a => a?.name)).size !== artifacts.length ||
    !artifacts.some(a => a?.name === '@chronolog/peer-session')
  ) {
    throw Error('Invalid Chronolog package set');
  }
  return artifacts.map(artifact => {
    const { name, sha256 } = artifact ?? ({} as Partial<NpmManifest['artifacts'][number]>);
    const [, scoped, plain] = (typeof name === 'string' && NPM_NAME.exec(name)) || [];
    const id = scoped ?? plain;
    if (name === undefined || id === undefined || typeof sha256 !== 'string' || !/^[a-f0-9]{64}$/u.test(sha256)) {
      throw Error('Invalid Chronolog package ' + String(name));
    }
    return {
      key: 'shell/' + name.replace('@chronolog/', 'chronolog-') + '/npm',
      commitSha,
      version,
      sha256,
      urls: ['https://registry.npmjs.org/' + name + '/-/' + id + '-' + version + '.tgz'],
    };
  });
}

const HOST = 'shell/tendriller-host/manifest';
const KIT = 'shell/tendriller-kit/universal';
const SESSION = 'shell/chronolog-peer-session/universal';
const PLATFORM = 'shell/tendriller-platform/files';

/** A manifest's entries, each field checked. */
export function releaseEntries(bytes: string | Uint8Array): ReleaseEntry[] {
  const text =
    typeof bytes === 'string' ? bytes : new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes);
  const manifest = JSON.parse(text) as { format?: string; archives?: readonly OsArchive[]; source_commit?: string };
  if (manifest.format === 'chronolog-os-release/v1') {
    const catalog = osCatalog(manifest.archives ?? [], manifest.source_commit ?? '');
    if (text !== osBytes(catalog)) throw Error('OS catalog is not canonical');
    return [osEntry(catalog)];
  }
  if (manifest.format === 'chronolog-npm-release/v1') return npmEntries(manifest as unknown as NpmManifest);
  const { format: manifestFormat, source_commit: commitSha, version, artifacts, home, platform } = manifest as unknown as CoreManifest;
  if (
    manifestFormat !== 'tendriller-core-release' ||
    !/^[a-f0-9]{40}$/u.test(commitSha) ||
    typeof version !== 'string' ||
    !version ||
    !Array.isArray(artifacts)
  ) {
    throw Error('Invalid release manifest');
  }
  const root = `https://github.com/werg/tendriller/releases/download/source-${commitSha}/`;
  const entries: ReleaseEntry[] = [{ key: HOST, commitSha, version, sha256: digest(bytes), urls: [root + 'manifest.json'] }];
  for (const { role, sha256: hash, file, url } of artifacts) {
    const key =
      role === 'first-app'
        ? KIT
        : role === 'session'
        ? SESSION
        : /^sea-[a-z0-9-]+$/u.test(role)
        ? 'shell/tendril-cli/' + role.slice(4)
        : null;
    if (!key) continue;
    if (entries.some((item) => item.key === key)) throw Error('Duplicate release entry ' + key);
    if (!/^[a-zA-Z0-9._+-]+\.tgz$/u.test(file) || url !== root + file) throw Error('Invalid release URL for ' + key);
    if (!/^[a-f0-9]{64}$/u.test(hash)) throw Error('Invalid SHA-256 for ' + key);
    entries.push({ key, version, commitSha, sha256: hash, urls: [url] });
  }
  for (const key of [KIT, SESSION]) if (!entries.some((item) => item.key === key)) throw Error('Missing ' + key);
  if (!home || !/^cas:sha256-[a-f0-9]{64}$/u.test(home.treeRoot) || !/^[a-f0-9]{64}$/u.test(home.manifestHash)) {
    throw Error('Missing Home template tree or manifest hash');
  }
  entries.push({ key: 'template/home', commitSha, version, treeRoot: home.treeRoot, manifestHash: home.manifestHash });
  if (!platform || !/^cas:sha256-[a-f0-9]{64}$/u.test(platform.treeRoot) || !/^[a-f0-9]{64}$/u.test(platform.manifestHash)) {
    throw Error('Missing platform file manifest tree or hash');
  }
  entries.push({
    key: PLATFORM,
    commitSha,
    version,
    sha256: platform.manifestHash,
    treeRoot: platform.treeRoot,
    urls: [root + 'platform-manifest.json'],
  });
  return entries;
}
