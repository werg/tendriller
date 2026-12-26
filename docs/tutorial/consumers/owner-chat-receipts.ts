import { createHash } from 'node:crypto';
import { closeSync, fsyncSync, mkdirSync, openSync, readFileSync, renameSync, writeFileSync, linkSync, unlinkSync } from 'node:fs';
import { join } from 'node:path';
import type { WireContracts } from '@tendriller/core/contract';
import type { LogMember } from '@tendriller/core/log-admission';
import type { AgentMessage } from '@tendriller/kit/helpers/agent-requests';

/** What `owner-chat-inbox` keeps: whose page, and the receipts acknowledged. */
export interface InboxCheckpoint {
  identity: string;
  seen: string[];
}

export interface OwnerChatFeedInput {
  applicationId?: unknown;
  value?: { messages?: unknown } | null;
}

export const digest = (items: unknown): string =>
  createHash('sha256').update(JSON.stringify(items)).digest('hex');

/** The file's JSON; the reader checks it. */
export const readCheckpoint = (file: string): InboxCheckpoint =>
  JSON.parse(readFileSync(file, 'utf8')) as InboxCheckpoint;

export function saveCheckpoint(directory: string, state: InboxCheckpoint, initialize = false): void {
  mkdirSync(directory, { recursive: true, mode: 0o700 });
  const path = join(directory, 'checkpoint.json');
  const temp = join(directory, '.' + process.pid + '.tmp');
  writeFileSync(temp, JSON.stringify(state), { flag: 'wx', mode: 0o600, flush: true });
  try {
    if (initialize) linkSync(temp, path); // Never reset a checkpoint.
    else renameSync(temp, path);
    const fd = openSync(directory, 'r');
    try { fsyncSync(fd); } finally { closeSync(fd); }
  } finally {
    try {
      unlinkSync(temp);
    } catch (error: unknown) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
    }
  }
}

/**
 * Receipts for the chat the page owner's own devices wrote. `members` is the page log's member
 * list (`session.members()`): a device counts as the owner's when the log joined it to the owner's
 * account and it may write.
 */
export function eligibleOwnerChat(
  info: Partial<Pick<WireContracts['agentPage'], 'owner_account_id' | 'id'>>,
  feed: OwnerChatFeedInput,
  members: unknown,
): { identity: string; receipts: Set<string> } {
  const { owner_account_id: owner, id: page } = info;
  const { applicationId: app, value } = feed;
  if (![owner, page, app].every(item => typeof item === 'string' && item) || !Array.isArray(value?.messages))
    throw new Error('Inbox identity or feed unavailable.');
  const trusted = new Set<string>();
  for (const entry of Array.isArray(members) ? members : []) {
    const member = entry as Partial<Pick<LogMember, 'accountId' | 'principalHex' | 'capabilities'>> | null | undefined;
    if (member && member.accountId === owner && typeof member.principalHex === 'string'
        && Array.isArray(member.capabilities) && member.capabilities.includes('write'))
      trusted.add(member.principalHex);
  }
  if (!trusted.size) {
    throw Object.assign(new Error('No verified owner device among the page log members.'), { code: 'INBOX_OWNER_DEVICE_UNVERIFIED' });
  }
  const receipts = new Set<string>();
  for (const { author, operationId, channel } of value.messages as (Pick<AgentMessage, 'author'> & { operationId?: unknown; channel?: unknown })[]) {
    if (channel === 'chat' && trusted.has(author) && typeof operationId === 'string' && operationId)
      receipts.add(digest([app, author, operationId]));
  }
  return { identity: digest([owner, page, app]), receipts };
}
