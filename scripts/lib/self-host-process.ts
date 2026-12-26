// What the self-host tests share: `tendril host run` as a process of its own, and requests as the proxy sends them.
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { request, type IncomingHttpHeaders } from 'node:http';
import { resolve } from 'node:path';
import { bytesToHex, generateMlKemKeyPair } from '@chronolog/peer-session';
import { hostStatus } from '../../tools/cli/lib/host.ts';

export interface HttpResponse {
  status: number | undefined;
  headers: IncomingHttpHeaders;
  text: string;
}

export interface RequestOptions {
  method?: string;
  headers?: Record<string, string>;
  body?: string;
  host?: string;
}

export type HostCaller = (path: string, options?: RequestOptions) => Promise<HttpResponse>;

export interface LaunchedHost {
  log: () => string;
  ready: (commit: string) => Promise<Awaited<ReturnType<typeof hostStatus>>>;
  stop: () => Promise<number | string | null>;
}

export async function step<T>(name: string, run: () => Promise<T>): Promise<T> {
  const start = Date.now();
  const value = await run();
  console.log(`ok ${name} (${Date.now() - start} ms)`);
  return value;
}

export async function until<T>(what: string, check: () => Promise<T | false | null | undefined>, ms: number = 60_000): Promise<T> {
  for (const deadline = Date.now() + ms; Date.now() < deadline; await new Promise(done => setTimeout(done, 100))) {
    const value = await check();
    if (value) return value;
  }
  throw Error(`Timed out waiting for ${what}`);
}

/** Requests straight to workerd, with the client address the proxy would set. */
export function caller(port: number): HostCaller {
  return (path: string, { method = 'GET', headers = {}, body, host = 'app.example.org' }: RequestOptions = {}): Promise<HttpResponse> =>
    new Promise((done, reject) => {
      const asked = request({ host: '127.0.0.1', port, path, method, agent: false, headers: { host, 'cf-connecting-ip': '198.51.100.7', ...headers } }, response => {
        let text = '';
        response.setEncoding('utf8')
          .on('data', (chunk: string) => { text += chunk; })
          .on('end', () => done({ status: response.statusCode, headers: response.headers, text }))
          .on('error', reject);
      });
      asked.on('error', reject).end(body);
    });
}

/** A new agent of the owner, with one page. */
export async function createPage(call: HostCaller, { address = '198.51.100.7', handle = 'maintainer' }: { address?: string; handle?: string } = {}): Promise<{ page: Record<string, unknown>; token: string; authorization: { authorization: string } }> {
  const json = { 'content-type': 'application/json', 'cf-connecting-ip': address };
  const publicKey = Buffer.from(crypto.getRandomValues(new Uint8Array(1952))).toString('base64url');
  const joined = await call('/api/agents', { method: 'POST', headers: json, body: JSON.stringify({ owner: 'owner@example.org', handle, publicKey, wrapKey: bytesToHex(generateMlKemKeyPair().publicKey) }) });
  assert.equal(joined.status, 201, joined.text);
  const { token } = JSON.parse(joined.text) as { token: string };
  const authorization = { authorization: `Bearer ${token}` };
  const created = await call('/api/agent/pages', { method: 'POST', headers: { ...json, ...authorization }, body: '{}' });
  assert.equal(created.status, 201, created.text);
  return { page: JSON.parse(created.text) as Record<string, unknown>, token, authorization };
}

/** `tendril host run`, stopped with this process at the latest. */
export function launchHost(directory: string): LaunchedHost {
  let log = '';
  const supervisor = spawn(process.execPath, [resolve(import.meta.dirname, '../../tools/cli/bin/tendril.ts'), 'host', 'run', '--dir', directory], { stdio: ['ignore', 'pipe', 'pipe'] });
  for (const stream of [supervisor.stdout, supervisor.stderr]) stream.setEncoding('utf8').on('data', (text: string) => { log += text; });
  const ended = new Promise<number | null>(done => supervisor.once('exit', code => done(code)));
  // SIGTERM, so it stops workerd as well
  process.on('exit', () => supervisor.kill('SIGTERM'));
  return {
    log: () => log,
    ready: (commit: string) => until(`release ${commit.slice(0, 4)}`, async () => {
      if (supervisor.exitCode !== null) throw Error(`The host stopped: ${log}`);
      const status = await hostStatus(directory);
      return status.ready && status.release === commit ? status : false;
    }),
    stop: () => {
      supervisor.kill('SIGTERM');
      return Promise.race([ended, new Promise<string>(done => setTimeout(() => done('still running'), 20_000))]);
    },
  };
}
