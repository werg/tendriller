// What a hosted connection reads of a page's log about the page itself: its people and its releases.
import { ANYONE, PAGE, SIGNED_IN } from '@chronolog/peer-session';
import type { LogApplicationSession } from '@chronolog/peer-session/log-service';
import { logReleaseHistory } from '../../contract/publication.ts';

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

/** A branch's releases, newest first. `serving`: the one visitors get now, none after it was withdrawn. */
export function readReleases(app: LogApplicationSession, branch: string) {
  const now = app.releases()[branch] ?? null;
  const releases = logReleaseHistory(app, branch).map(({ revision, treeRoot, entry, files, author }) => ({
    revision, treeRoot, entry, author, files: Object.keys(files).length, size: Object.values(files).reduce((sum, file) => sum + file.size, 0),
  })).reverse();
  const last = releases[0];
  return { branch, serving: now !== null && last?.treeRoot === now.treeRoot ? last.revision : null, releases };
}
