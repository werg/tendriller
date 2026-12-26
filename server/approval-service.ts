// Independent single-owner signing origin. The application host and build
// runner receive only the public key. Outstanding requests die on restart.
import { createHash, randomBytes } from 'node:crypto';
import { createServer, type Server } from 'node:http';
import { readFileSync, statSync, writeFileSync } from 'node:fs';
import { stripTypeScriptTypes } from 'node:module';
import { pathToFileURL } from 'node:url';
import { canonicalJson } from '@chronolog/peer-session';
import { mldsa65PublicKeyFromSeedSync, signMLDSA65Sync } from '@chronolog/peer-session/signing';
import {
  generateRegistrationOptions,
  verifyRegistrationResponse,
  generateAuthenticationOptions,
  verifyAuthenticationResponse,
  type AuthenticationResponseJSON,
  type RegistrationResponseJSON,
} from '@simplewebauthn/server';

export interface ApprovalCredential {
  id: string;
  publicKey: string;
  counter: number;
}

export interface ApprovalServiceConfig {
  origin: string;
  pageOrigin: string;
  logId: string;
  topics: readonly string[];
  credential?: ApprovalCredential;
  seed: string;
  port?: number;
}

interface PendingApproval {
  issued: number;
  message: string | undefined;
  challenge: string;
}

interface ApprovalBeginBody {
  log: string;
  topic: string;
  server: string;
  to: string;
  from: string;
  mode: string;
  source?: readonly string[];
  target: readonly string[] | null;
}

interface ApprovalFinishBody {
  id: string;
  response: RegistrationResponseJSON | AuthenticationResponseJSON;
}

const script = Buffer.from(stripTypeScriptTypes(readFileSync(new URL('./approval-page.ts', import.meta.url), 'utf8'), { mode: 'strip' }), 'utf8');
const html = `<!doctype html><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<title>Tendriller approval</title><style>body{margin:8vh auto;max-width:44rem;padding:1rem;font:17px system-ui;color:#162338;background:#f4f7fb}pre{white-space:pre-wrap;overflow-wrap:anywhere;line-height:1.6}button{padding:.8rem 1rem;font:inherit;background:#17345c;color:white;border:0;border-radius:.5rem}</style>
<h1>Tendriller approval</h1><pre id="details"></pre><button disabled>Preparing…</button><script type="module" src="/client.mjs"></script>`;
const hash = (data: string | Uint8Array): string => createHash('sha256').update(data).digest('hex');
const check: (ok: unknown) => asserts ok = ok => { if (!ok) throw Error('approval denied'); };
const validOrigin = (value: string): boolean => {
  const u = new URL(value);
  return value === u.origin && (u.protocol === 'https:' || (u.protocol === 'http:' && ['localhost', '127.0.0.1'].includes(u.hostname)));
};

export function approvalService(
  { origin, pageOrigin, logId, topics, credential, seed }: ApprovalServiceConfig,
  now: () => number = Date.now,
): Server {
  check(validOrigin(origin) && validOrigin(pageOrigin) && origin !== pageOrigin && /^[a-f0-9]{64}$/u.test(logId));
  check(Array.isArray(topics) && topics.length && /^[a-f0-9]{64}$/u.test(seed));
  const secret = Buffer.from(seed, 'hex');
  const server = Buffer.from(mldsa65PublicKeyFromSeedSync(secret)).toString('hex');
  const rpID = new URL(origin).hostname;
  const pending = new Map<string, PendingApproval>();

  async function begin(body: ApprovalBeginBody | null) {
    const issued = now();
    for (const [id, row] of pending) if (issued - row.issued > 120000) pending.delete(id);
    check(pending.size < 256);
    const id = randomBytes(32).toString('hex');
    let message: string | undefined;
    let options: Awaited<ReturnType<typeof generateAuthenticationOptions>> | Awaited<ReturnType<typeof generateRegistrationOptions>>;
    if (credential) {
      if (body === null) throw Error('approval denied');
      check(body.log === logId && topics.includes(body.topic) && body.server === hash(server));
      check(body.to === 'refs/heads/main' && /^refs\/heads\/[a-zA-Z0-9._/-]{1,245}$/u.test(body.from));
      check(['dual', 'server'].includes(body.mode) && /^[a-f0-9]{40}$/u.test(body.source?.[0] ?? ''));
      check(body.target === null || /^[a-f0-9]{40}$/u.test(body.target?.[0] ?? ''));
      message = 'chronolog/source/merge/v1:' + hash(canonicalJson(body));
      options = await generateAuthenticationOptions({
        rpID,
        userVerification: 'required',
        challenge: createHash('sha256').update(canonicalJson([id, message, issued])).digest(),
        allowCredentials: [{ id: credential.id }],
      });
    } else {
      check(body === null);
      options = await generateRegistrationOptions({
        rpID,
        rpName: 'Tendriller approvals',
        userName: 'Release owner',
        authenticatorSelection: { userVerification: 'required' },
      });
    }
    pending.set(id, { issued, message, challenge: options.challenge });
    return { id, options, message, pageOrigin };
  }

  async function finish({ id, response }: ApprovalFinishBody) {
    const row = pending.get(id);
    pending.delete(id);
    if (!row || now() < row.issued || now() - row.issued > 120000) throw Error('approval denied');
    const baseRequest = { expectedChallenge: row.challenge, expectedOrigin: origin, expectedRPID: rpID, requireUserVerification: true };
    if (!credential) {
      const result = await verifyRegistrationResponse({ ...baseRequest, response: response as RegistrationResponseJSON });
      if (!result.verified || !result.registrationInfo) throw Error('approval denied');
      const key = result.registrationInfo.credential;
      // Registration cannot add a trusted key. The operator pins it offline.
      return { server, credential: { id: key.id, publicKey: Buffer.from(key.publicKey).toString('base64url'), counter: key.counter } };
    }
    check(response.id === credential.id);
    const result = await verifyAuthenticationResponse({
      ...baseRequest,
      response: response as AuthenticationResponseJSON,
      credential: { ...credential, publicKey: Buffer.from(credential.publicKey, 'base64url') },
    });
    check(result.verified && result.authenticationInfo.userVerified);
    const { message, issued } = row;
    return { message, issued, signature: Buffer.from(signMLDSA65Sync(secret, Buffer.from(message + ':' + issued))).toString('hex') };
  }

  return createServer(async (req, res) => {
    res.setHeader('Cache-Control', 'no-store');
    res.setHeader('Content-Security-Policy', "default-src 'none'; script-src 'self'; connect-src 'self'; style-src 'unsafe-inline'; frame-ancestors 'none'; base-uri 'none'");
    res.setHeader('Referrer-Policy', 'no-referrer');
    res.setHeader('X-Content-Type-Options', 'nosniff');
    try {
      check(req.headers.host === new URL(origin).host);
      if (req.method === 'GET' && req.url && ['/', '/client.mjs'].includes(req.url)) {
        const page = req.url === '/';
        res.setHeader('Content-Type', page ? 'text/html; charset=utf-8' : 'text/javascript');
        res.end(page ? html : script);
        return;
      }
      check(req.method === 'POST' && req.headers.origin === origin && req.headers['content-type'] === 'application/json');
      check(req.url === '/begin' || req.url === '/finish');
      let raw = '';
      for await (const chunk of req.setEncoding('utf8')) { raw += chunk; check(raw.length <= 32768); }
      const parsed = JSON.parse(raw) as unknown;
      const result = req.url === '/begin'
        ? await begin(parsed as ApprovalBeginBody | null)
        : await finish(parsed as ApprovalFinishBody);
      res.setHeader('Content-Type', 'application/json');
      res.end(JSON.stringify(result));
    } catch { res.writeHead(403).end('Approval denied'); }
  });
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const [, , file, action] = process.argv;
  if (!file) throw Error('Supply a private configuration path and optionally --init');
  if (action === '--init') {
    writeFileSync(file, JSON.stringify({
      origin: 'http://localhost:8791', pageOrigin: '', logId: '', topics: ['source'],
      seed: randomBytes(32).toString('hex'),
    }, null, 2), { flag: 'wx', mode: 0o600 });
  } else {
    check((statSync(file).mode & 0o077) === 0);
    const config = JSON.parse(readFileSync(file, 'utf8')) as ApprovalServiceConfig;
    if (action === '--public-key') {
      console.log(Buffer.from(mldsa65PublicKeyFromSeedSync(Buffer.from(config.seed, 'hex'))).toString('hex'));
    } else {
      approvalService(config).listen(config.port ?? 8791, '127.0.0.1', () =>
        console.log(config.origin, config.credential ? 'Approval enabled' : 'Enrollment only'));
    }
  }
}
