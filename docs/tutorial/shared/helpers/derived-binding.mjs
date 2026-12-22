/** What a compute topic's binding keeps per build. @typedef {Record<string, { descriptor: string, metadata?: unknown } | undefined>} Grants */

/** A page's app keeps an authority view. @param {import('@chronolog/peer-session').LogApplicationSession} app */
const authorityOf = app => /** @type {NonNullable<typeof app.session.authority>} */ (app.session.authority);

/** @param {import('@chronolog/peer-session').LogApplicationSession} app @param {string} topic @param {string} key */
const grantOf = (app, topic, key) =>
  /** @type {{ grants?: Grants } | undefined} */ (authorityOf(app).latest().registers.bindings.get(topic)?.config)?.grants?.[key];

// Owner-side provisioning for a dedicated compute topic. Append-only grants
// allow old windows to keep executing after upgrades. No ambient log reads.
import {
  putWasiProcV3Descriptor,
  WASI_PROC_V3_PROFILE,
  WASI_PROC_V3_DESCRIPTOR_FORMAT,
  putBlobDag,
} from '@chronolog/peer-session/kernel';
/**
 * Bind `topic` to the derived-command reducer `source` and grant it the program under `key`;
 * earlier grants stay. Answers the program's descriptor.
 * @param {import('@chronolog/peer-session').LogApplicationSession} app
 * @param {{ topic: string, domain: string, source: string, key: string, program: Uint8Array, metadata?: unknown, maxFuel: number, maxMemoryBytes: number }} options `key` is the build's sha256.
 * @returns {Promise<string>}
 */
export async function grantWasiProgram(
  app,
  { topic, domain, source, key, program, metadata, maxFuel, maxMemoryBytes }
) {
  if (!app.can('bind')) throw Error('A page administrator must enable this program.');
  if (app.genesis.domains.find((d) => d.domain === domain)?.privacy.content !== 'public')
    throw Error('Attested commands need a public log domain.');
  if (!/^[a-f0-9]{64}$/.test(key)) throw Error('Invalid build.');
  const current = authorityOf(app).latest().registers.bindings.get(topic);
  const grants = /** @type {Grants} */ (/** @type {{ grants?: Grants } | undefined} */ (current?.config)?.grants ?? {});
  const { hash } = await putBlobDag(app.cas, program, 'public');
  const descriptor = await putWasiProcV3Descriptor(app.cas, {
    format: WASI_PROC_V3_DESCRIPTOR_FORMAT,
    profile: WASI_PROC_V3_PROFILE,
    program: 'cas:sha256-' + hash,
    maxMemoryBytes,
    maxFuel,
  });
  const module = 'cas:sha256-' + (await app.cas.put(new TextEncoder().encode(source), [], 'public'));
  if (grants[key] && grants[key].descriptor !== descriptor)
    throw Error('This build is pinned to another program.');
  if (grants[key] && current?.module === module) return descriptor;
  if (!grants[key] && Object.keys(grants).length >= 128) throw Error('Program grant limit reached.');
  const next = { ...grants, [key]: { descriptor, metadata } };
  const descriptors = [...new Set(Object.values(next).map((x) => /** @type {NonNullable<typeof x>} */ (x).descriptor))].sort();
  const result = await app.session.bindTopic({
    domain,
    topic,
    module,
    imports: {},
    config: { derive: { descriptors }, grants: next },
  });
  if (result.ok === false) throw Error(result.code);
  await app.sync();
  return descriptor;
}

// Explicit local audit, without adopting claims or consulting the derivation
// memo. The caller must obtain receipt and input from committed app state.
/**
 * @param {import('@chronolog/peer-session').LogApplicationSession} app
 * @param {string} topic
 * @param {string} key
 * @param {{ descriptor: string, inputDigest: string, usage: Record<string, number>, digest: string }} receipt
 * @param {string} stdinBase64
 */
export async function auditWasiCommand(app, topic, key, receipt, stdinBase64) {
  const grant = grantOf(app, topic, key);
  if (!grant || grant.descriptor !== receipt.descriptor) throw Error('No matching execution grant.');
  const digest = async (/** @type {Uint8Array<ArrayBuffer>} */ bytes) =>
    Array.from(new Uint8Array(await crypto.subtle.digest('SHA-256', bytes)), (c) =>
      c.toString(16).padStart(2, '0')
    ).join('');
  if ((await digest(new TextEncoder().encode(stdinBase64))) !== receipt.inputDigest)
    throw Error('Replay input differs from the original command.');
  const run = await isolatedWasiCommand(app, topic, key, receipt.descriptor);
  const output = await run(stdinBase64);
  if (
    Object.keys(output.usage).length !== Object.keys(receipt.usage).length ||
    Object.entries(output.usage).some(([k, v]) => v !== receipt.usage[k]) ||
    (await digest(Uint8Array.from(atob(output.stdout), (c) => c.charCodeAt(0)))) !== receipt.digest
  )
    throw Error('Replay mismatch. The saved result was preserved.');
  return { digest: receipt.digest, usage: receipt.usage };
}

/**
 * What a WASI process run produces (`executeWasiProcV3`'s output): its exit, the commands it
 * emitted, its drive writes, the metered usage and the stdout, base64.
 * @typedef {{ exitCode: number, commands: unknown[], writes: Record<string, unknown>, usage: Record<string, number>, stdout: string }} WasiOutput
 */

// Only pinned programs with no ambient inputs, drive writes or emitted
// commands are eligible for experiments. Each invocation gets a fresh VM.
/**
 * A runner of the program granted under `key`, checked to stay isolated.
 * @param {import('@chronolog/peer-session').LogApplicationSession} app
 * @param {string} topic
 * @param {string} key
 * @param {string} expected The descriptor the grant must name.
 * @returns {Promise<(stdinBase64: string) => Promise<WasiOutput>>}
 */
export async function isolatedWasiCommand(app, topic, key, expected) {
  const grant = grantOf(app, topic, key);
  if (!grant || grant.descriptor !== expected) throw Error('No matching execution grant.');
  const { readWasiProcV3Descriptor, executeWasiProcV3 } = await import('@chronolog/peer-session/kernel');
  await app.session.fetchContent([expected.slice(11)]);
  const descriptor = await readWasiProcV3Descriptor(app.cas, expected);
  return async (/** @type {string} */ stdinBase64) => {
    const { output, reads } = /** @type {{ output: WasiOutput, reads: { pure: boolean } }} */ (/** @type {unknown} */ (await executeWasiProcV3({
      cas: app.cas, descriptor, partition: 'public', inputs: { stdinBase64 },
      context: null, auditMode: true,
    })));
    if (output.exitCode !== 0 || !reads.pure || output.commands.length || Object.keys(output.writes).length)
      throw Error('Replay mismatch. Expected an isolated computation.');
    return output;
  };
}
