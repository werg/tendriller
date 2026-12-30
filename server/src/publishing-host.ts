// The host's side of a hosted connection that publishes (server/src/shell/page-publish.ts): whether its owner lets
// it, the page's files, and where the release is seen.
import { publicBase } from './urls';
import { HttpError, isPlainObject } from './http';
import { handleLogAssets } from './log-publications';
import { pageLogId } from './log-service';
import { accountPrincipal, storedFileImmutable } from './shared-files';
import type { Env } from './env';
import type { PageHostRequest } from '../../contract/publication.ts';
import type { ReleaseBase } from './shell/page-publish.ts';
import type { Tendril } from './tendril';

/** Refuse a connection whose owner was not told that changing pages includes publishing them (`may_publish`, assistant-access.ts). */
export async function requirePublishingAllowed(env: Env, grantId: string): Promise<void> {
  if (await env.ACCOUNTS.prepare('SELECT may_publish FROM integration_oauth_grants WHERE id=?').bind(grantId).first<number>('may_publish') === 1) return;
  throw new HttpError(403, 'publish_not_allowed', `This assistant was connected before it could publish. Its owner allows that once, at ${publicBase(env)}/oauth/connections, under "Let it publish too".`);
}

/** The page's host routes that a publication uses, for `accountId`, the page's owner. */
export const publishingHost = (t: Tendril, accountId: string, admit?: () => Promise<void>): PageHostRequest => async (path, { method = 'GET', body } = {}) => {
  if (path === '/log/page') return { logId: pageLogId(t) };
  if (path !== '/log/assets') throw new HttpError(404, 'not_found');
  if (admit && isPlainObject(body) && Array.isArray(body.assets)) await admit();
  const answer = await handleLogAssets(t, new Request(`https://tendril.internal${path}`, { method, headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) }), accountPrincipal(accountId));
  return answer.json();
};

/** What the page's public release says in its `configuration.json`; empty where it has none. */
export async function readConfiguration(t: Tendril, { configuration }: ReleaseBase): Promise<Record<string, unknown>> {
  if (configuration === null) return {};
  const stored = await storedFileImmutable(t.env, t.tid, configuration.hash, { sha256: configuration.hash, expectedBytes: configuration.size, context: t.ctx });
  const read: unknown = await stored?.json().catch(() => null);
  if (!isPlainObject(read)) throw new HttpError(409, 'release_files_gone', 'The configuration of the page’s current release could not be read. Publish it from a device: tendril page publish with the CLI.');
  return read;
}

/** Where people see `branch`: the page itself, or beside it. */
export const releaseUrl = (t: Tendril, branch: string, privateApp: boolean): string =>
  branch === 'main' ? t.barePageUrl() : `${t.barePageUrl()}${privateApp ? '#' : ''}~${branch}${privateApp ? '' : '/'}`;
