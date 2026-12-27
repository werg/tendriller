import { readFileSync, copyFileSync, mkdirSync, writeFileSync } from 'node:fs';
import { stripTypeScriptTypes } from 'node:module';
import { resolve, dirname } from 'node:path';
import { rewriteRelativeToMjs } from '../lib/package-types.ts';

/** Enumerated public consumer sources only; never copy private device stores or generated application data. */
export const REVIEW_FIXTURE_FILES: Array<[string, string]> = [
  ['review-app.mjs', 'plugin/review-app.ts'],
  ['review-domain.mjs', 'plugin/review-domain.ts'],
  ['review-local.mjs', 'plugin/review-local.ts'],
  ['review-agent.mjs', 'plugin/review-agent.ts'],
  ['review-setup.mjs', 'plugin/review-setup.ts'],
  ['review-page.mjs', 'plugin/review-page.ts'],
  ['review-worker.mjs', 'plugin/review-worker.ts'],
  ['review-index.html', 'plugin/review-index.html'],
  // Canonical shared starter helpers, copied byte-for-byte; never maintain a second lifecycle, bootstrap,
  // admission, preparation, publication or workspace stack. The workspace itself comes from the installed @tendriller/tools archive.
  ['support/participant-lifecycle.mjs', 'docs/tutorial/shared/participant-lifecycle.ts'],
  ['support/native-page.mjs', 'docs/tutorial/shared/native-page.ts'],
  ['support/helpers/native-jets.mjs', 'docs/tutorial/shared/helpers/native-jets.ts'],
  // page-data.mjs (in support/) reaches the native page one level up, as in the starter
  ['native-page.mjs', 'docs/tutorial/shared/native-page.ts'],
  ['helpers/native-jets.mjs', 'docs/tutorial/shared/helpers/native-jets.ts'],
  ['support/page-worker.mjs', 'docs/tutorial/shared/helpers/page-worker.ts'],
  // page-worker.mjs serves the page's lazy counters and on-demand Worker work beside itself
  // page-worker.mjs reaches the tab's half of money on a ledger, which is vendored
  ['support/namlu-money.mjs', 'docs/tutorial/shared/helpers/namlu-money.ts'],
  ['vendor/namlu-money/page.js', 'docs/tutorial/shared/vendor/namlu-money/page.js'],
  ['support/lazy-counters.mjs', 'docs/tutorial/shared/helpers/lazy-counters.ts'],
  ['support/demand-worker.mjs', 'docs/tutorial/shared/helpers/demand-worker.ts'],
  ['support/demand.mjs', 'docs/tutorial/shared/helpers/demand.ts'],
  ['support/demand-session.mjs', 'docs/tutorial/shared/helpers/demand-session.ts'],
  ['support/no-compiler.mjs', 'tools/cli/lib/no-compiler.ts'],
  ['support/boot-fetch.mjs', 'docs/tutorial/shared/helpers/boot-fetch.ts'],
  ['support/prepare-host.mjs', 'docs/tutorial/shared/helpers/prepare-host.ts'],
  ['support/publish.mjs', 'docs/tutorial/shared/publish.ts'],
  // publish.mjs refuses a page link key in a published release (helpers/public-links.mjs)
  ['support/helpers/public-links.mjs', 'docs/tutorial/shared/helpers/public-links.ts'],
  ['support/page-data.mjs', 'docs/tutorial/shared/helpers/page-data.ts'],
  ['support/page-api.mjs', 'docs/tutorial/shared/helpers/page-api.ts'],
  ['support/browser-profile.mjs', 'docs/tutorial/shared/helpers/browser-profile.ts'],
  ['connection.mjs', 'docs/tutorial/shared/connection.ts'],
  ['support/devices-view.mjs', 'docs/tutorial/shared/helpers/devices-view.ts'],
  ['support/approval-words.mjs', 'docs/tutorial/shared/helpers/approval-words.ts'],
  ['support/device-removal-view.mjs', 'docs/tutorial/shared/helpers/device-removal-view.ts'],
  ['support/name-line.mjs', 'docs/tutorial/shared/helpers/name-line.ts'],
  // name-line.mjs (in support/) and ui/design.mjs (as ../helpers/) both read the member names
  ['support/member-names.mjs', 'docs/tutorial/shared/helpers/member-names.ts'],
  ['helpers/approval-words.mjs', 'docs/tutorial/shared/helpers/approval-words.ts'],
  ['helpers/member-names.mjs', 'docs/tutorial/shared/helpers/member-names.ts'],
  ['support/agent-asks-view.mjs', 'docs/tutorial/shared/helpers/agent-asks-view.ts'],
  ['support/access-feedback.mjs', 'docs/tutorial/shared/helpers/access-feedback.ts'],
  ['ui/design.mjs', 'docs/tutorial/shared/ui/design.ts'],
  // devices-view.mjs and name-line.mjs (in support/) draw with ../ui/foundation.mjs
  ['ui/foundation.mjs', 'docs/tutorial/shared/ui/foundation.ts'],
  // ui/design.mjs reads who is here from the page's one presence
  ['helpers/presence.mjs', 'docs/tutorial/shared/helpers/presence.ts'],
  ['helpers/router.mjs', 'docs/tutorial/shared/helpers/router.ts'],
  ['support/passkey.mjs', 'docs/tutorial/shared/helpers/passkey.ts'],
  ['support/hosted-mcp.mjs', 'docs/tutorial/shared/helpers/hosted-mcp.ts'],
];

export function installReviewFixtureSources(root: string, project: string): string[] {
  for (const [file, source] of REVIEW_FIXTURE_FILES) {
    const target = resolve(project, file);
    mkdirSync(dirname(target), { recursive: true });
    if (source.endsWith('.ts') && file.endsWith('.mjs')) {
      const stripped = stripTypeScriptTypes(readFileSync(resolve(root, source), 'utf8'), { mode: 'strip' });
      writeFileSync(target, rewriteRelativeToMjs(stripped));
    } else {
      copyFileSync(resolve(root, source), target);
    }
  }
  return REVIEW_FIXTURE_FILES.map(([file]) => file);
}

export function restoreFixtureCreationMode(db: (sql: string) => { results: Array<{ mode?: string }> }): void {
  db("UPDATE service_state SET mode='creation_paused' WHERE id=1 AND mode='open'");
  if (db('SELECT mode FROM service_state WHERE id=1').results[0]?.mode !== 'creation_paused') {
    throw Error('Staging mode restoration needs operator review');
  }
}

export interface FixtureHandle {
  id: string | null;
  api: string | null;
  token: string;
  service: string;
  signerPublicKey?: string;
  intendedApplicationId: string | null;
  page_url?: string;
  name?: string;
  application?: { id: string };
}

/**
 * The workspace's retained agent credential and its one page, as the cleanup handle. `id` is null when the agent
 * was registered but its page was never created or registered. Throws when no credential was retained.
 */
export function readFixtureHandle(project: string, slug = 'review'): FixtureHandle {
  const config = JSON.parse(readFileSync(resolve(project, 'tendriller.json'), 'utf8')) as {
    pages?: Record<string, { id?: string }>;
  };
  const credential = JSON.parse(readFileSync(resolve(project, '.tendriller/agent/credential.json'), 'utf8')) as {
    service: string;
    token: string;
    publicKey?: string;
  };
  const id = config.pages?.[slug]?.id ?? null;
  let page: { page_url?: string; name?: string; application?: { id: string } } = {};
  if (id !== null) {
    try {
      page = JSON.parse(readFileSync(resolve(project, '.tendriller/pages', id, 'page.json'), 'utf8')) as typeof page;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
    }
  }
  let intent: { applicationId?: string } | null = null;
  try {
    intent = JSON.parse(readFileSync(resolve(project, '.tendriller/page-intents/' + slug + '/intent.json'), 'utf8')) as { applicationId?: string };
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
  }
  return {
    id,
    service: credential.service,
    token: credential.token,
    signerPublicKey: credential.publicKey,
    intendedApplicationId: intent?.applicationId ?? null,
    api: id === null ? null : credential.service + '/api/agent/pages/' + id,
    ...(page.page_url ? { page_url: page.page_url, name: page.name, application: page.application } : {}),
  };
}

/** Recover the retained workspace handle even when a setup child failed after persisting it. */
export async function cleanupFixturePage({
  project,
  origin,
  creationAttempted,
  handle,
  fetch: fetcher = globalThis.fetch,
}: {
  project: string;
  origin: string;
  creationAttempted?: boolean;
  handle?: Pick<FixtureHandle, 'id' | 'api' | 'token'> & { service?: string; intendedApplicationId?: string | null };
  fetch?: typeof globalThis.fetch;
}): Promise<string[]> {
  if (!handle && !creationAttempted) return [];
  if (!handle) {
    try { handle = readFixtureHandle(project); }
    catch { return ['Creation outcome is unknown; retain the private fixture for operator reconciliation']; }
  }
  try {
    const api = handle.id === null ? null : new URL(handle.api!);
    if (
      (api && (api.origin !== origin || api.username || api.password || api.search || api.hash ||
        !/^[a-z2-7]{12}$/.test(handle.id ?? '') || api.pathname !== '/api/agent/pages/' + handle.id)) ||
      typeof handle.token !== 'string' || !/^ta_[a-z2-7]{32}$/.test(handle.token) || (handle.service ?? origin) !== origin
    ) {
      return ['Saved fixture handle does not match the selected deployment; no cleanup request was sent'];
    }
    const bearer = 'Bearer ' + handle.token;
    const remove = (url: string): Promise<Response> => fetcher(url, {
      method: 'DELETE',
      redirect: 'error',
      headers: { Authorization: bearer },
      signal: AbortSignal.timeout(15000),
    });
    // A timed-out DELETE can still finish on the host. Repeat only that
    // exact deletion. An initial missing grant is still a failure.
    const removePage = async (url: string): Promise<boolean> => {
      try { return (await remove(url)).ok; }
      catch (error) {
        if ((error as Error)?.name !== 'TimeoutError') throw error;
        const retry = await remove(url);
        return retry.ok || retry.status === 404;
      }
    };
    if (api) {
      if (!(await removePage(api.href))) return ['Could not delete the qualification-owned synthetic page'];
    } else if (handle.intendedApplicationId) {
      // Creation may have succeeded behind a lost reply. Only the exact retained application ID identifies that page.
      const found: Array<{ id?: string; application?: { id?: string } }> = [];
      for (let cursor = '', pages = 0; pages < 10; pages++) {
        const listed = await fetcher(origin + '/api/agent/pages' + (cursor ? '?cursor=' + encodeURIComponent(cursor) : ''), {
          redirect: 'error',
          headers: { Authorization: 'Bearer ' + handle.token },
          signal: AbortSignal.timeout(15000),
        });
        if (!listed.ok) return ['Could not inspect granted pages for the possibly created synthetic page'];
        const body = (await listed.json()) as {
          pages: Array<{ id?: string; application?: { id?: string } }>;
          next_cursor?: string;
        };
        found.push(...body.pages.filter((page) => page.application?.id === handle.intendedApplicationId && /^[a-z2-7]{12}$/.test(page.id ?? '')));
        if (!body.next_cursor) break;
        cursor = body.next_cursor;
      }
      if (found.length > 1) return ['More than one page has the retained synthetic application ID; nothing was deleted'];
      if (found.length === 1 && found[0] && !(await removePage(origin + '/api/agent/pages/' + found[0].id))) {
        return ['Could not delete the qualification-owned synthetic page'];
      }
    }
    // The workspace agent is revoked with its only page.
    const revoked = await remove(origin + '/api/agent');
    if (!revoked.ok) return ['Could not revoke the qualification-owned synthetic agent'];
    return [];
  } catch {
    return ['Could not delete the qualification-owned synthetic page'];
  }
}
