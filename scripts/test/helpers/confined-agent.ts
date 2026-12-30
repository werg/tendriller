// An agent whose network refuses every page host and reaches the service origin alone, as a Claude cloud
// container's does, and the person on the other side: what the tests of listening share.
import assert from 'node:assert/strict';
import { writeFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { FIXTURE_OWNER, writeLocalNetworkPreload } from '../../first-app-fixture.ts';

const require = createRequire(import.meta.url);

export interface PersonFetchAccounts {
  prepare(sql: string): { run(): Promise<unknown> };
}

export interface PersonFetchPage {
  id: string;
  page_url: string;
}

export interface PersonFetchOptions {
  service: string;
  accounts: PersonFetchAccounts;
  page: PersonFetchPage;
}

/** The fixture's network minus every page host; `LISTEN_FIXTURE_REFUSE=log` also takes the service's page-log addresses away. `LISTEN_FIXTURE_STOP` names the agent program's record: it is stopped (`SIGCONT` goes on) as this process hands a new log to the host. */
export async function confinedPreload(directory: string): Promise<string> {
  const local = await writeLocalNetworkPreload(join(directory, 'local-network.mjs'));
  const path = join(directory, 'confined-network.mjs');
  await writeFile(path, `import { readFileSync } from 'node:fs';
import ${JSON.stringify(pathToFileURL(local).href)};
import { getGlobalDispatcher, setGlobalDispatcher } from ${JSON.stringify(pathToFileURL(require.resolve('undici')).href)};
const refused = () => Object.assign(Error('connect ECONNREFUSED (page host)'), { code: 'ECONNREFUSED' });
const pageHost = value => new URL(value).hostname.endsWith('.pages.localhost');
setGlobalDispatcher(getGlobalDispatcher().compose(dispatch => (options, handler) => {
  if (pageHost(options.origin)) throw refused();
  if (process.env.LISTEN_FIXTURE_REFUSE === 'log' && /^\\/api\\/agent\\/pages\\/[a-z2-7]{12}\\/log\\/(?!page$)/.test(String(options.path))) throw refused();
  if (process.env.LISTEN_FIXTURE_STOP && /\\/log\\/openLog$/.test(String(options.path))) process.kill(JSON.parse(readFileSync(process.env.LISTEN_FIXTURE_STOP, 'utf8')).pid, 'SIGSTOP');
  return dispatch(options, handler);
}));
const Local = globalThis.WebSocket;
globalThis.WebSocket = class extends Local { constructor(url, protocols) { if (pageHost(url)) throw refused(); super(url, protocols); } };
`);
  return path;
}

/** The person's browser session on the page's own host: the owner's sign-in, as the service does it. */
export async function personFetch({ service, accounts, page }: PersonFetchOptions): Promise<(input: string | URL | Request, init?: RequestInit) => Promise<Response>> {
  await accounts.prepare("UPDATE accounts SET access_mode = 'separate' WHERE id = 'e2e-owner'").run();
  const pageUrl = new URL(page.page_url);
  const keyMatch = /\/s\/([a-z0-9]+)\//u.exec(pageUrl.pathname);
  assert.ok(keyMatch, `missing share key in ${page.page_url}`);
  const key = keyMatch[1];
  const sent = await fetch(`${service}/auth/page?tendril=${page.id}&key=${key}`, { redirect: 'manual', headers: { cookie: `__Host-tendriller=${FIXTURE_OWNER.token}` } });
  const location = sent.headers.get('location');
  assert.ok(location, `missing redirect location (${sent.status})`);
  const landed = await fetch(new URL(location, service), { redirect: 'manual' });
  const cookie = landed.headers.getSetCookie().map(value => value.split(';')[0]).find(value => value.startsWith('__Host-tendril='));
  assert.ok(cookie, `no page session (${sent.status}, ${landed.status})`);
  return (input: string | URL | Request, init: RequestInit = {}) => {
    const headers = new Headers(init.headers);
    if (new URL(String(input)).hostname === pageUrl.hostname) {
      headers.set('cookie', cookie);
      headers.set('origin', pageUrl.origin);
      headers.set('sec-fetch-site', 'same-origin');
    }
    return fetch(input, { ...init, headers });
  };
}

/** The last line of a command's output that is JSON, else null. */
export const lastJson = (text: string): unknown => {
  for (const line of String(text).trim().split('\n').reverse()) {
    try { return JSON.parse(line); } catch { /* not a result */ }
  }
  return null;
};

/** The whole output as JSON, else null. */
export const wholeJson = (text: string): unknown => {
  try { return JSON.parse(text); } catch { return null; }
};
