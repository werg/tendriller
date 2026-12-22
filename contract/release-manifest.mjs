// Shared by the hosted authority, CI and independent release verification.
import { sha256 } from '@noble/hashes/sha2.js';
import { bytesToHex } from '@noble/hashes/utils.js';
export const digest = (value) =>
  bytesToHex(sha256(typeof value === 'string' ? new TextEncoder().encode(value) : value));

export const osNames = Object.freeze(
  ['', '-apps', '-nixpkgs', '-tools'].map((suffix) => '@chronolog/wasm-os' + suffix)
);

const prefix = 'shell/chronolog-os/';
const origin = 'https://github.com/werg/chronolog-os/releases/download/';
const format = 'chronolog-os-release/v1';

export function osCatalog(archives, source) {
  if (typeof source !== 'string' || !/^[a-f0-9]{40}$/u.test(source)) throw Error('Invalid OS source commit');
  return { format, source_commit: source, archives: normalize(archives) };
}

export function normalize(archives) {
  if (!Array.isArray(archives) || archives.length !== osNames.length)
    throw Error('Expected the complete OS package set and source commit');
  return osNames.map((name, i) => {
    const row = archives[i];
    if (
      row?.name !== name ||
      typeof row.version !== 'string' ||
      !/^\d+\.\d+\.\d+(?:-[a-zA-Z0-9.-]+)?$/u.test(row.version) ||
      typeof row.integrity !== 'string' ||
      !/^sha512-[A-Za-z0-9+/]{86}==$/u.test(row.integrity)
    )
      throw Error('Invalid OS pin for ' + name);
    return { name, version: row.version, integrity: row.integrity };
  });
}

export const osBytes = (catalog) => JSON.stringify(catalog) + '\n';
export const setId = (archives) => digest(JSON.stringify(archives));

export function osEntry(manifest) {
  const catalog = osCatalog(manifest.archives, manifest.source_commit);
  const id = setId(catalog.archives);
  return {
    key: prefix + id,
    version: catalog.archives[0].version + '+os.' + id,
    commitSha: catalog.source_commit,
    sha256: digest(osBytes(catalog)),
    urls: [origin + 'os-set-' + id + '/os.json'],
  };
}

export const packages = [
  'peer-session',
  'pack',
  'protocol',
  'crypto',
  'records',
  'prolly',
  'datalog',
  'kernel',
  'chronolog-db',
  'materializer',
  'derivations',
];
export const nameOf = (id) => (id === 'chronolog-db' ? id : '@chronolog/' + id);

export function npmEntries({ source_commit: commitSha, version, artifacts }) {
  if (
    typeof commitSha !== 'string' ||
    !/^[a-f0-9]{40}$/u.test(commitSha) ||
    typeof version !== 'string' ||
    !/^\d+\.\d+\.\d+(?:-[a-zA-Z0-9.-]+)?$/u.test(version) ||
    !Array.isArray(artifacts) ||
    artifacts.length !== packages.length
  )
    throw Error('Invalid Chronolog package set');
  return packages.map((id, i) => {
    const { name, sha256 } = artifacts[i] ?? {};
    if (name !== nameOf(id) || typeof sha256 !== 'string' || !/^[a-f0-9]{64}$/u.test(sha256))
      throw Error('Invalid Chronolog package ' + id);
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

export function releaseEntries(bytes) {
  const text =
    typeof bytes === 'string' ? bytes : new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes);
  const manifest = JSON.parse(text);
  if (manifest.format === 'chronolog-os-release/v1') {
    const catalog = osCatalog(manifest.archives, manifest.source_commit);
    if (text !== osBytes(catalog)) throw Error('OS catalog is not canonical');
    return [osEntry(catalog)];
  }
  if (manifest.format === 'chronolog-npm-release/v1') return npmEntries(manifest);
  const { format, source_commit: commitSha, version, artifacts, home } = manifest;
  if (
    format !== 'tendriller-core-release' ||
    !/^[a-f0-9]{40}$/u.test(commitSha) ||
    typeof version !== 'string' ||
    !version ||
    !Array.isArray(artifacts)
  )
    throw Error('Invalid release manifest');
  const root = `https://github.com/werg/tendriller/releases/download/source-${commitSha}/`;
  /** @type {any[]} */
  const entries = [{ key: HOST, commitSha, version, sha256: digest(bytes), urls: [root + 'manifest.json'] }];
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
  if (!/^cas:sha256-[a-f0-9]{64}$/u.test(home?.treeRoot) || !/^[a-f0-9]{64}$/u.test(home?.manifestHash))
    throw Error('Missing Home template tree or manifest hash');
  entries.push({ key: 'template/home', commitSha, version, treeRoot: home.treeRoot, manifestHash: home.manifestHash });
  return entries;
}
