// Initial enrollment runs once on the owner's machine. Release jobs receive
// just the delegated writer. Never load the owner file in GitHub Actions.
import { randomBytes } from 'node:crypto';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { gzipSync, gunzipSync } from 'node:zlib';
import { ReleaseChannelClient } from '@chronolog/pack';
import { computeGenesisLogId, createLogIdentity, LogApplicationSession, MemoryBytesStore } from '@chronolog/peer-session';
import { NativeBytesStore } from '@chronolog/peer-session/native';
import { connectReleaseChannel } from '../session/release-channel.mjs';
import { bootstrapAuthority, releasePolicy } from './release-authority.mjs';
import { promoteOS, promoteQualified, stageQualified } from './owner-ci.mjs';
import { npmFromChannel } from './chronolog-npm.mjs';

const seeds = () => ({ signingSeed: randomBytes(32).toString('hex'), wrapSeed: randomBytes(64).toString('hex') });
const identity = d => createLogIdentity({ signingSeed: Buffer.from(d.signingSeed, 'hex'), wrapSeed: Buffer.from(d.wrapSeed, 'hex') });
const save = (path, data) => writeFile(path, JSON.stringify(data) + '\n', { flag: 'wx', mode: 0o600 });

export async function enroll(directory, { product, logUrl, mergeServer, mergeRecovery, teamSlug, teamHomeOrigin }, connect = connectReleaseChannel) {
  const url = new URL(logUrl);
  if (!['chronolog', 'tendriller', 'chronolog-os'].includes(product) || url.protocol !== 'https:' || url.username || url.password ||
      url.search || url.hash || !url.pathname.endsWith('/_tendril/log')) throw Error('Check product and release service URL');
  const home = {};
  if (teamSlug !== undefined || teamHomeOrigin !== undefined) {
    if (typeof teamSlug !== 'string' || !/^[a-z0-9-]{1,63}$/.test(teamSlug) || typeof teamHomeOrigin !== 'string' ||
        !teamHomeOrigin.startsWith('https://') || new URL(teamHomeOrigin).origin !== teamHomeOrigin)
      throw Error('Check Team Home handle and HTTPS origin');
    Object.assign(home, { teamSlug, teamHomeOrigin });
  }
  const owner = seeds(), executor = seeds();
  const policy = { mode: 'owner-ci', owner: identity(owner).publicKeyHex, executor: identity(executor).publicKeyHex,
    mergeServer, mergeRecovery };
  releasePolicy(policy);
  await mkdir(directory, { mode: 0o700 });
  const store = resolve(directory, 'owner.sqlite');
  // Persist both identities before the first write. Never silently retry a
  // partially enrolled genesis or overwrite a live deployment.
  await save(join(directory, 'enrollment.json'), { owner, executor, product, logUrl, policy });
  const local = await NativeBytesStore.open(store);
  let genesis;
  try { genesis = await bootstrapAuthority(await connect({ logUrl }), identity(owner), policy, local); }
  finally { await local.close(); }
  const pin = { logUrl, logId: genesis.logId, genesis, policy, product };
  await save(join(directory, 'owner.json'), { ...pin, ...home, ...owner, store });
  const secret = gzipSync(JSON.stringify({ ...pin, ...executor })).toString('base64');
  await writeFile(join(directory, 'executor.b64'), secret, { flag: 'wx', mode: 0o600 });
  await save(join(directory, 'public.json'), pin);
  return { product, logUrl, logId: pin.logId };
}

export async function openExecutor(encoded, product, { logId, logUrl }, connect = connectReleaseChannel) {
  const config = JSON.parse(gunzipSync(Buffer.from(encoded, 'base64'), { maxOutputLength: 1024 * 1024 }));
  const { genesis, policy } = config;
  const signer = identity(config);
  if (config.product !== product || config.logId !== logId || config.logUrl !== logUrl ||
      !logUrl?.startsWith('https://') || policy.mode !== 'owner-ci' || policy.executor !== signer.publicKeyHex ||
      genesis.logId !== logId || computeGenesisLogId(genesis) !== logId || genesis.creatorPublicKeyHex !== policy.owner)
    throw Error('Wrong release device or owner pin');
  releasePolicy(policy);
  const host = await connect({ logUrl });
  const session = await LogApplicationSession.open({ genesis, identity: signer, store: new MemoryBytesStore(), host, syncIntervalMs: 0 });
  try {
    await session.sync();
    await session.caughtUp();
    return { client: new ReleaseChannelClient(session), host, signer, pin: { logId, logUrl, policy } };
  } catch (error) { await session.close(); throw error; }
}

async function main([command, file, directory]) {
  if (command === 'enroll') {
    if (process.env.CI || !directory) throw Error('Enroll locally with public policy JSON and a fresh output directory');
    console.log(JSON.stringify(await enroll(directory, JSON.parse(await readFile(file)))));
    return;
  }
  const env = process.env;
  const open = prefix => openExecutor(env[prefix + '_RELEASE_EXECUTOR'], prefix === 'TENDRIL' ? 'tendriller' : prefix === 'OS' ? 'chronolog-os' : 'chronolog',
    { logId: env[prefix + '_RELEASE_CHANNEL_LOG_ID'], logUrl: env[prefix + '_RELEASE_CHANNEL_URL'] });
  const packages = command === 'stage-chronolog';
  const os = command === 'stage-os' || command === 'promote-os';
  const product = os ? 'chronolog-os' : packages ? 'chronolog' : 'tendriller';
  const bytes = await readFile(file), manifest = JSON.parse(bytes);
  if ((!os && !['stage-chronolog', 'stage-tendriller', 'promote'].includes(command)) ||
      env.GITHUB_REPOSITORY !== 'werg/' + product || env.GITHUB_REF !== 'refs/heads/main' ||
      !['workflow_dispatch', 'push'].includes(env.GITHUB_EVENT_NAME) || manifest.source_commit !== env.GITHUB_SHA ||
      manifest.format !== (os ? 'chronolog-os-release/v1' : packages ? 'chronolog-npm-release/v1' : 'tendriller-core-release')) throw Error('Wrong release job');
  const ctx = await open(os ? 'OS' : packages ? 'CHRONOLOG' : 'TENDRIL');
  try {
    ctx.bytes = bytes;
    if (command === 'promote-os') return await promoteOS(ctx, env.STAGED_OS_SHA256,
      'https://github.com/werg/chronolog-os/actions/runs/' + env.GITHUB_RUN_ID);
    if (command !== 'promote') return await stageQualified(ctx);
    if (!/^[a-f0-9]{64}$/u.test(env.STAGED_PAIR ?? '')) throw Error('Missing staging receipt');
    ctx.osPin = { logId: env.OS_RELEASE_CHANNEL_LOG_ID, logUrl: env.OS_RELEASE_CHANNEL_URL };
    const other = await open('CHRONOLOG');
    try {
      other.bytes = Buffer.from(JSON.stringify(npmFromChannel(new Map(await other.client.streamEntries('channel/staging')))));
      return await promoteQualified(ctx, other, env.STAGED_PAIR,
        'https://github.com/werg/tendriller/actions/runs/' + env.GITHUB_RUN_ID);
    } finally { await other.client.session.close(); }
  } finally { await ctx.client.session.close(); }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href)
  main(process.argv.slice(2)).catch(error => { console.error(error.message); process.exitCode = 1; });
