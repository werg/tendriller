import { createServer } from 'node:http';
import { randomBytes } from 'node:crypto';
import { lstat, mkdir, readFile, writeFile, appendFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { createLogIdentity } from '@chronolog/peer-session';
import { connectReleaseChannel } from '../session/release-channel.mjs';
import { enroll, openExecutor } from './owner-release.mjs';
import { checkAuthority } from './release-authority.mjs';
import { recoveryKey } from './recovery-key.mjs';
import { configureGithub, inspectGithub, products } from './team-github.mjs';

const exists = async file => lstat(file).catch(e => { if (e.code !== 'ENOENT') throw e; });
const save = (path, data) => writeFile(path, JSON.stringify(data), { flag: 'wx', mode: 0o600 });
const json = async file => JSON.parse(await readFile(file));
const need = (condition, message) => { if (!condition) throw Error(message); };

export function teamSetup({ directory, run, fetcher = fetch }) {
  const identity = join(directory, 'team.json');
  const journal = join(directory, 'installed');
  const recovery = join(directory, 'recovery.key');
  let selected, inspected, verified;
  const state = { step: 'connect', progress: '' };
  const progress = text => { state.progress = text; };
  const call = (logs) => fetcher(selected.origin + '/team', { method: 'POST', redirect: 'error', credentials: 'omit',
    signal: AbortSignal.timeout(15000), headers: { authorization: 'Bearer ' + selected.token, 'content-type': 'application/json' },
    body: JSON.stringify({ logs }) }).then(async r => {
      need(r.ok, 'Check the private setup link from your team service.');
      const info = await r.json();
      need(info.team === selected.team && (!inspected || info.mergeServer === inspected.mergeServer && info.pageOrigin === inspected.pageOrigin),
        'The team or approval service changed. Verify its identity.');
      return info;
    });
  const connect = pin => connectReleaseChannel(pin, { fetcher: (url, init) => {
    need(new URL(url).origin === selected.origin, 'Release service mismatch');
    const headers = new Headers(init.headers);
    if (new URL(url).pathname.endsWith('/openLog')) headers.set('authorization', 'Bearer ' + selected.token);
    return fetcher(url, { ...init, headers, signal: AbortSignal.timeout(45000) });
  } });
  async function checkFiles() {
    const channels = [];
    const key = recoveryKey(recovery).publicKey;
    for (const product of products) {
      progress('Verifying ownership and CI permissions for ' + product);
      const dir = join(directory, product);
      const pin = await json(join(dir, 'public.json'));
      const owner = await json(join(dir, 'owner.json'));
      const executor = (await readFile(join(dir, 'executor.b64'), 'utf8')).trim();
      const signer = createLogIdentity({ signingSeed: Buffer.from(owner.signingSeed, 'hex'), wrapSeed: Buffer.from(owner.wrapSeed, 'hex') });
      need(pin.product === product && pin.logUrl === selected.origin + '/_tendril/log' && owner.logId === pin.logId &&
        owner.teamSlug === state.team && owner.teamHomeOrigin === state.home &&
        signer.publicKeyHex === pin.policy.owner && pin.policy.mergeServer === inspected.mergeServer && pin.policy.mergeRecovery === key,
        'Recovery files do not match this team.');
      const device = await openExecutor(executor, product, pin, connect);
      try {
        need(JSON.stringify(device.pin.policy) === JSON.stringify(pin.policy), 'CI permission mismatch');
        await checkAuthority(device.client, device.pin);
      } finally { await device.client.session.close(); }
      channels.push({ product, logId: pin.logId, logUrl: pin.logUrl, executor });
    }
    return channels;
  }
  async function action(input) {
    if (input.action === 'inspect' && state.step !== 'connect') {
      need(input.team === state.team && input.owner === state.owner && new URL(input.link).origin === selected.origin &&
        new URL(input.link).hash === '#' + selected.token, 'Use the same team, GitHub account and private setup link to resume.');
      state.registered = (await call()).registered;
      return;
    }
    if (input.action === 'inspect' && state.step === 'connect') {
      const { team, owner, link } = input;
      need(typeof team === 'string' && /^[a-z0-9-]{1,63}$/.test(team) && typeof owner === 'string' && owner, 'Enter the team and GitHub account.');
      const url = new URL(link);
      need(url.protocol === 'https:' && (link === url.origin + url.hash || link === url.origin + '/' + url.hash) && /^#[a-f0-9]{64}$/.test(url.hash), 'Use the exact HTTPS setup link.');
      selected = { team, owner, origin: url.origin, token: url.hash.slice(1) };
      inspected = undefined;
      progress('Checking team service and GitHub permissions');
      const [service, { account, accountId, unprotected }] = await Promise.all([call(), inspectGithub(owner, run)]);
      inspected = service;
      const config = { team, owner, account, accountId, origin: url.origin, pageOrigin: service.pageOrigin, mergeServer: service.mergeServer };
      const previous = await exists(identity);
      if (previous) need(JSON.stringify(await json(identity)) === JSON.stringify(config), 'Choose the original team and GitHub account.');
      else need(!service.logs.length, 'Already set up. Use the original recovery folder.');
      Object.assign(state, { team, owner, account, accountId, origin: url.origin, home: service.pageOrigin, directory, unprotected, step: 'owner', registered: service.registered });
    } else if (input.action === 'create' && state.step === 'owner') {
      need(input.confirm === true, 'Confirm the team and recovery location first.');
      const service = await call();
      need(service.registered, 'Finish creating the passkey, then try again.');
      if (!await exists(directory)) await mkdir(directory, { mode: 0o700 });
      const stat = await lstat(directory);
      need(stat.isDirectory() && !(stat.mode & 0o077), 'Use a private recovery directory with mode 0700.');
      if (!await exists(identity)) {
        need(!service.logs.length, 'Already set up. Use the original recovery folder.');
        await save(identity, { team: state.team, owner: state.owner, account: state.account, accountId: state.accountId, origin: state.origin,
          pageOrigin: state.home, mergeServer: service.mergeServer });
      }
      const keyFile = await exists(recovery);
      need(keyFile || !service.logs.length, 'Reconnect the original recovery drive.');
      const mergeRecovery = recoveryKey(recovery, !keyFile).publicKey;
      for (const product of products) {
        const dir = join(directory, product);
        if (await exists(join(dir, 'public.json'))) continue;
        need(!service.logs.length && !await exists(dir), 'Interrupted setup for ' + product + '. Inspect its enrollment before retrying. No replacement created.');
        progress('Creating the ' + product + ' release history');
        await enroll(dir, { product, teamSlug: state.team, teamHomeOrigin: state.home,
          mergeServer: service.mergeServer, mergeRecovery, logUrl: selected.origin + '/_tendril/log' }, connect);
      }
      const channels = await checkFiles();
      verified = channels.map(c => c.logId);
      const result = await call(verified);
      need(JSON.stringify(result.logs) === JSON.stringify(verified), 'Could not confirm the registered release histories.');
      state.logs = verified;
      state.step = 'authorize';
    } else if (input.action === 'authorize' && state.step === 'authorize') {
      need(input.confirm === true, 'Confirm the recovery copy before authorizing GitHub.');
      const channels = await checkFiles();
      need(JSON.stringify(verified) === JSON.stringify(channels.map(c => c.logId)), 'Review the changed release histories.');
      const remember = async (name, write) => {
        if (write) return appendFile(journal, name + '\n', { mode: 0o600 });
        return await exists(journal) && (await readFile(journal, 'utf8')).split('\n').includes(name);
      };
      await configureGithub({ ...state, protect: input.protect === true, channels, remember, progress, run });
      state.step = 'done';
    } else throw Error('Review the current step before continuing.');
    progress('');
  }
  return { state, action };
}

export function setupServer(setup, code) {
  need(code?.length >= 32, 'Pairing code required');
  let busy = false;
  const server = createServer(async (req, res) => {
    const origin = 'http://127.0.0.1:' + server.address().port;
    res.setHeader('Cache-Control', 'no-store');
    res.setHeader('Referrer-Policy', 'no-referrer');
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('Content-Security-Policy', "default-src 'none'; script-src 'self'; style-src 'unsafe-inline'; connect-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'none'");
    const send = (status, obj) => { res.writeHead(status, { 'Content-Type': 'application/json' }); res.end(JSON.stringify(obj)); };
    if ('http://' + req.headers.host !== origin) return send(403, {});
    if (req.method === 'GET' && ['/', '/setup.mjs'].includes(req.url)) {
      res.setHeader('Content-Type', req.url === '/' ? 'text/html; charset=utf-8' : 'text/javascript');
      return res.end(await readFile(new URL(req.url === '/' ? './team-setup.html' : './team-controls.mjs', import.meta.url)));
    }
    if (req.method !== 'POST' || req.headers.origin !== origin || req.headers.authorization !== 'Bearer ' + code ||
        req.headers['content-type'] !== 'application/json') return send(403, { error: 'Check the pairing code from your terminal.' });
    if (req.url === '/status') return send(200, { progress: setup.state.progress, busy });
    if (req.url !== '/setup' || busy) return send(409, { error: 'Check setup progress before retrying.' });
    busy = true;
    try {
      let raw = '';
      for await (const chunk of req.setEncoding('utf8')) { raw += chunk; need(raw.length <= 2048, 'Input too long'); }
      await setup.action(JSON.parse(raw));
      send(200, setup.state);
    } catch (e) {
      send(400, { error: e.message.slice(0, 220) });
    } finally { busy = false; }
  });
  return server;
}
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  need(process.argv[2] && process.stdout.isTTY, 'Run on the owner device with a private recovery folder path.');
  const directory = resolve(process.argv[2]);
  need(!directory.startsWith(process.cwd() + '/') && directory !== process.cwd(), 'Keep recovery outside the checkout.');
  process.umask(0o077);
  const code = randomBytes(24).toString('hex');
  setupServer(teamSetup({ directory }), code).listen(8793, '127.0.0.1', () =>
    console.log('Open Set up releases in Team Home. Enter this code only at http://127.0.0.1:8793/', code));
}
