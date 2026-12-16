// One service per team on an independent HTTPS origin. Only the initial
// pairing can create logs. After sealing, public verification stays online.
import { createServer } from 'node:http';
import { randomBytes } from 'node:crypto';
import { mkdirSync, readFileSync, writeFileSync, renameSync, lstatSync, existsSync } from 'node:fs';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { mldsa65PublicKeyFromSeedSync } from '@chronolog/peer-session/signing';
import { LOG_SERVICE_MAX_BODY_BYTES } from '@chronolog/peer-session/log-service';
import { createNodeLogServiceHandler } from './node-service.mjs';
import { approvalService } from './approval-service.mjs';

const random = () => randomBytes(32).toString('hex');
const check = ok => { if (!ok) throw Error('Check team, HTTPS origins and private data directory'); };
export async function teamService({ directory, team, origin, pageOrigin }) {
  check(/^[a-z0-9-]+$/.test(team) && team && [origin, pageOrigin].every(s => new URL(s).origin === s && s.startsWith('https://')) && origin !== pageOrigin);
  mkdirSync(directory, { recursive: true, mode: 0o700 });
  const stat = lstatSync(directory);
  check(stat.isDirectory() && !(stat.mode & 0o077));
  const file = join(directory, 'team.json');
  if (!existsSync(file)) writeFileSync(file, JSON.stringify({ team, origin, pageOrigin, seed: random(), token: random(), logs: [] }), { flag: 'wx', mode: 0o600 });
  const state = JSON.parse(readFileSync(file));
  check(state.team === team && state.origin === origin && state.pageOrigin === pageOrigin);
  const update = patch => {
    const next = { ...state, ...patch };
    const tmp = file + '.' + random();
    writeFileSync(tmp, JSON.stringify(next), { flag: 'wx', mode: 0o600 });
    renameSync(tmp, file);
    Object.assign(state, next);
  };
  const key = Buffer.from(mldsa65PublicKeyFromSeedSync(Buffer.from(state.seed, 'hex'))).toString('hex');
  const log = await createNodeLogServiceHandler({ dbPath: join(directory, 'logs.sqlite'), adminToken: state.token });
  const approval = approvalService({ ...state, topics: ['source'], setup: {
    token: state.token, logs: () => state.logs, register: credential => update({ credential }),
  } });
  const server = createServer(async (req, res) => {
    res.setHeader('Cache-Control', 'no-store');
    try {
      check(req.headers.host === new URL(origin).host);
      const authenticated = req.headers.authorization === 'Bearer ' + state.token;
      if (req.url === '/team' && req.method === 'POST') {
        check(authenticated);
        let raw = '';
        for await (const part of req.setEncoding('utf8')) { raw += part; check(raw.length <= 1024); }
        const { logs } = JSON.parse(raw);
        if (logs) {
          check(state.credential && Array.isArray(logs) && logs.length === 3 && new Set(logs).size === 3 &&
            logs.every(id => typeof id === 'string' && /^[a-f0-9]{64}$/.test(id)));
          if (state.logs.length) check(JSON.stringify(logs) === JSON.stringify(state.logs));
          else update({ logs });
        }
        res.setHeader('Content-Type', 'application/json');
        return res.end(JSON.stringify({ team, pageOrigin, mergeServer: key, registered: !!state.credential, logs: state.logs }));
      }
      if (!req.url.startsWith('/_tendril/log/')) return approval.emit('request', req, res);
      check(/^\/_tendril\/log\/[a-zA-Z0-9_]+$/.test(req.url));
      if (req.url.endsWith('/openLog')) check(authenticated && state.credential && !state.logs.length);
      const chunks = [];
      let size = 0;
      for await (const part of req) { size += part.length; check(size <= LOG_SERVICE_MAX_BODY_BYTES); chunks.push(part); }
      const response = await log.handle(new Request(origin + req.url.slice('/_tendril'.length), {
        method: req.method, headers: req.headers, body: size ? Buffer.concat(chunks) : undefined,
      }));
      res.writeHead(response.status, Object.fromEntries(response.headers));
      res.end(Buffer.from(await response.arrayBuffer()));
    } catch { res.writeHead(403).end('Request refused'); }
  });
  server.on('close', log.close);
  return { server, pairing: origin + '#' + state.token, sealed: !!state.logs.length };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const [, , directory, team, origin, pageOrigin] = process.argv;
  if (!pageOrigin) throw Error('Use team-release-service.mjs PRIVATE_DIRECTORY TEAM HTTPS_SERVICE_ORIGIN HTTPS_TEAM_HOME_ORIGIN');
  process.umask(0o077);
  const { server, pairing, sealed } = await teamService({ directory, team, origin, pageOrigin });
  server.listen(8794, '127.0.0.1', () => {
    console.log('Team release service listening on 127.0.0.1:8794');
    if (!sealed && process.stdout.isTTY) console.log('Private setup link for the owner device only', pairing);
  });
}
