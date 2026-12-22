// Ad-hoc code signing of the darwin executables. Injecting the Node SEA blob invalidates Node's own signature (postject removes it), and
// macOS refuses to run an unsigned or invalidly signed arm64 binary, so each darwin executable is re-signed ad hoc after injection:
//   - on macOS: the system `codesign`;
//   - elsewhere (the release build host): Apple's open-source `rcodesign` (apple-codesign), pinned in scripts/sea-codesign.json by
//     version and per-host SHA-256 and accepted only at that hash. Ad-hoc signing has no timestamp or key, so the result is deterministic.
// Either way the signature is then verified by scripts/macho-signature.mjs, the same check the release verifiers run on the shipped
// executable: a binary whose signature does not cover its pages is never produced.
import { execFileSync } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { gunzipSync } from 'node:zlib';
import { verifyAdhocMachoSignature } from './macho-signature.mjs';
import { sha256Hex, tarMember } from './sea-node-pin.mjs';

export const SEA_CODESIGN_PIN_FILE = fileURLToPath(new URL('./sea-codesign.json', import.meta.url));
const fail = (code, message) => Object.assign(new Error(message), { code });
export const macCpu = arch => ({ arm64: 'arm64', x64: 'x64' })[arch];

/** @typedef {{ format: string, version: string, baseUrl: string, identifier: string, hosts: Record<string, { archive: string, sha256: string, member: string }> }} CodesignPin `scripts/sea-codesign.json` */
/** @returns {Readonly<CodesignPin>} */
export function readCodesignPin(file = SEA_CODESIGN_PIN_FILE) {
  const pin = JSON.parse(readFileSync(file, 'utf8'));
  if (pin.format !== 'tendriller-sea-codesign/v1' || !/^\d+\.\d+\.\d+$/u.test(pin.version ?? '') || !pin.baseUrl?.startsWith('https://github.com/') ||
      !/^[A-Za-z0-9.-]+$/u.test(pin.identifier ?? '') || !pin.hosts || !Object.keys(pin.hosts).length)
    throw fail('sea_codesign_pin_invalid', 'scripts/sea-codesign.json must pin the signing tool version, identifier and per-host downloads.');
  for (const [host, entry] of Object.entries(pin.hosts))
    if (!/^[A-Za-z0-9._-]+\.tar\.gz$/u.test(entry.archive ?? '') || !/^[0-9a-f]{64}$/u.test(entry.sha256 ?? '') || !entry.archive.includes(pin.version) || !entry.member?.startsWith(entry.archive.replace(/\.tar\.gz$/u, '/')))
      throw fail('sea_codesign_pin_invalid', `scripts/sea-codesign.json does not pin a valid ${host} download.`);
  return Object.freeze(pin);
}

/** The pinned signing tool's executable for this host, downloaded and cached only once the archive hashes to the pin. */
export async function fetchPinnedCodesign(pin, /** @type {{ host?: string, cacheDirectory?: string, fetcher?: typeof fetch }} */ { host = `${process.platform}-${process.arch}`, cacheDirectory, fetcher = globalThis.fetch } = {}) {
  const entry = pin.hosts[host];
  if (!entry) throw fail('sea_codesign_unavailable', `No pinned ad-hoc signing tool for ${host}; build the darwin executables on macOS (codesign) or on ${Object.keys(pin.hosts).join(' / ')}.`);
  const target = join(cacheDirectory, `rcodesign-${entry.sha256.slice(0, 16)}`);
  const usable = () => existsSync(target) && sha256Hex(readFileSync(target)) === readFileSync(`${target}.sha256`, 'utf8').trim();
  const extract = archive => {
    const tool = tarMember(gunzipSync(archive, { maxOutputLength: 256 * 1024 * 1024 }), entry.member);
    if (!tool) throw fail('sea_codesign_mismatch', `${entry.archive} does not contain ${entry.member}.`);
    return Buffer.from(tool);
  };
  try { if (usable()) return target; } catch { /* rebuild the cache entry */ }
  const response = await fetcher(`${pin.baseUrl}/${entry.archive}`, { signal: AbortSignal.timeout(300_000), redirect: 'follow' });
  if (!response.ok) throw fail('sea_codesign_unavailable', `Could not download ${entry.archive} (HTTP ${response.status}).`);
  const archive = Buffer.from(await response.arrayBuffer());
  if (sha256Hex(archive) !== entry.sha256) throw fail('sea_codesign_mismatch', `The ${entry.archive} download does not match the pinned SHA-256; refusing to sign with it.`);
  const tool = extract(archive);
  mkdirSync(dirname(target), { recursive: true });
  writeFileSync(`${target}.tmp`, tool, { mode: 0o755 }); renameSync(`${target}.tmp`, target); chmodSync(target, 0o755);
  writeFileSync(`${target}.sha256`, sha256Hex(tool) + '\n');
  return target;
}

/** Re-sign `binary` (a Mach-O whose signature was removed by the SEA injection) ad hoc, in place, and verify the result. */
export async function adhocSignMacho(binary, /** @type {{ arch?: string, pin?: ReturnType<typeof readCodesignPin>, cacheDirectory?: string, fetcher?: typeof fetch }} */ { arch, pin = readCodesignPin(), cacheDirectory, fetcher } = {}) {
  const cpu = macCpu(arch);
  if (!cpu) throw fail('sea_platform_unknown', `No Mach-O CPU for ${arch}.`);
  if (process.platform === 'darwin') {
    execFileSync('codesign', ['--force', '--sign', '-', '--identifier', pin.identifier, binary], { stdio: 'inherit' });
  } else {
    const tool = await fetchPinnedCodesign(pin, { cacheDirectory, fetcher }), signed = `${binary}.signed`;
    execFileSync(tool, ['sign', '--binary-identifier', pin.identifier, binary, signed], { stdio: ['ignore', 'ignore', 'inherit'] });
    renameSync(signed, binary);
  }
  try { return verifyAdhocMachoSignature(readFileSync(binary), { cpu }); }
  catch (error) { rmSync(binary, { force: true }); throw error; }
}
