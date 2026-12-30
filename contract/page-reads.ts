// What a page's log says about the page itself: its people, its releases and what its browsers reported.
import { ANYONE, PAGE, SIGNED_IN } from '@chronolog/peer-session';
import type { LogApplicationSession } from '@chronolog/peer-session/log-service';
import { normalizePageErrorPayload, PAGE_ERROR_SIGNAL_TOPIC, type PageError } from './page-errors.ts';
import { DEFAULT_PRIVATE_RELEASE_HISTORY_LIMIT, privateReleaseHistory, readPrivateReleases } from './private-publication.ts';
import { logReleaseHistory } from './publication.ts';
import { allPublic } from './topic-readers.ts';

/** An agent program's account, and a hosted assistant's. */
const AGENT = /^(?:agent|mcp):/u;

/** Who reads and writes without an invite, in the page's words (`ACCESS_LEVELS`, session/log-admission.ts). */
function accessOf(app: LogApplicationSession): 'private' | 'read' | 'write' | 'write-anonymous' {
  const writes = (subject: string): boolean => app.grants().some(g => g.subject === subject && g.role === 'writer' && g.target !== PAGE);
  if (writes(ANYONE)) return 'write-anonymous';
  if (writes(SIGNED_IN)) return 'write';
  if (app.openRole === null) return 'private';
  return app.openRole === 'reader' ? 'read' : 'write-anonymous';
}

/**
 * The page's people, each once with their devices counted, agents by their handle (`handles`, by agent id). What unlocks the page (a passkey, a
 * recovery code, an invite's keys) is a member of the log but nobody, and is left out. Who waits
 * and which invites are open is for those who may let people in.
 */
export function readPeople(app: LogApplicationSession, ownKey: string, handles: ReadonlyMap<string, string>) {
  const people = new Map<string, { account: string | null; name: string | null; kind: 'person' | 'agent'; role: string | null; devices: number; you?: true }>();
  for (const member of app.members()) {
    if (member.keyringScope !== undefined || member.principalHex === app.guardians?.keyringHex) continue;
    const account = member.accountId ?? null, id = account ?? member.principalHex, known = people.get(id);
    const you = member.principalHex === app.id || member.principalHex === ownKey;
    people.set(id, {
      account, name: member.displayName ?? known?.name ?? (account === null ? null : handles.get(account.replace(/^agent:/u, '')) ?? null), kind: account !== null && AGENT.test(account) ? 'agent' : 'person',
      role: member.role ?? known?.role ?? null, devices: (known?.devices ?? 0) + 1, ...(you || known?.you ? { you: true } : {}),
    });
  }
  const admits = app.can('admit'), now = Date.now();
  return {
    access: accessOf(app),
    people: [...people.values()],
    ...(admits ? {
      waiting: (app.joinRequests?.() ?? []).map(({ accountId, displayName, requestedAtMs }) => ({ account: accountId, name: displayName ?? null, since: requestedAtMs })),
      invites: app.invites().filter(invite => !invite.revoked && invite.expiresAtMs > now).map(({ inviteId, role, uses, maxUses, expiresAtMs }) => ({ inviteId, role, uses, maxUses, expiresAt: expiresAtMs })),
    } : {}),
  };
}

/** A branch's releases, newest first. `serving`: the one visitors get now, none after it was withdrawn. A private page's are its app's, whose files only its members read, unless it published for everybody. */
export async function readReleases(app: LogApplicationSession, branch: string) {
  const size = (files: Iterable<{ readonly size: number }>): number => [...files].reduce((sum, file) => sum + file.size, 0);
  if (!allPublic(app.genesis)) {
    const releases = (await privateReleaseHistory(app, { branch })).map(({ revision, treeRoot, entry, files, publishedAtMs }) => ({ revision, treeRoot, entry, publishedAt: publishedAtMs, files: files.length, size: size(files) })).reverse();
    if (releases.length > 0) return { branch, serving: readPrivateReleases(app).default?.branches[branch]?.revision ?? null, releases };
  }
  const now = app.releases()[branch] ?? null;
  const releases = logReleaseHistory(app, branch).slice(-DEFAULT_PRIVATE_RELEASE_HISTORY_LIMIT).map(({ revision, treeRoot, entry, files, author }) => ({ revision, treeRoot, entry, author, files: Object.keys(files).length, size: size(Object.values(files)) })).reverse();
  const last = releases[0];
  return { branch, serving: now !== null && last?.treeRoot === now.treeRoot ? last.revision : null, releases };
}

/** How long a session takes at most to hear the reports that the page's relay holds. */
const REPORTS_MS = 2_000;

/** What browsers of the page's members reported in the last two minutes, newest first. `held`: how many reports the relay hands the session once it listens. */
export async function readBrowserErrors(app: LogApplicationSession, pageId: string, held: Promise<number>): Promise<{ errors: PageError[] }> {
  const members = new Set<string>(app.members().map(member => member.principalHex)), errors: PageError[] = [];
  const stop = new AbortController(), timer = setTimeout(() => stop.abort(), REPORTS_MS);
  let heard = 0, due = Infinity;
  void held.then(count => { due = count; if (heard >= due) stop.abort(); });
  try {
    for await (const { authorId, payload } of app.signals.subscribe({ topics: [PAGE_ERROR_SIGNAL_TOPIC], signal: stop.signal })) {
      const report = members.has(authorId) ? normalizePageErrorPayload(payload, { pageId, authorId }) : null;
      if (report) errors.push(report);
      if (++heard >= due) break;
    }
  } finally { clearTimeout(timer); }
  return { errors: errors.reverse() };
}
