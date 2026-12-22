import { createHash } from 'node:crypto';
import { closeSync, fsyncSync, mkdirSync, openSync, readFileSync, renameSync, writeFileSync, linkSync, unlinkSync } from 'node:fs';
import { join } from 'node:path';

export const digest = (/** @type {unknown} */ items) => createHash('sha256').update(JSON.stringify(items)).digest('hex');
/** What `owner-chat-inbox` keeps: whose page, and the receipts acknowledged. @typedef {{ identity: string, seen: string[] }} InboxCheckpoint */
/** The file's JSON; the reader checks it. @param {string} file @returns {InboxCheckpoint} */
export const readCheckpoint = file => JSON.parse(readFileSync(file, 'utf8'));

/**
 * @param {string} directory
 * @param {InboxCheckpoint} state
 * @param {boolean} [initialize]
 */
export function saveCheckpoint(directory, state, initialize = false) {
  mkdirSync(directory, { recursive: true, mode: 0o700 });
  const path = join(directory, 'checkpoint.json');
  const temp = join(directory, '.' + process.pid + '.tmp');
  writeFileSync(temp, JSON.stringify(state), { flag: 'wx', mode: 0o600, flush: true });
  try {
    if (initialize) linkSync(temp, path); // Never reset a checkpoint.
    else renameSync(temp, path);
    const fd = openSync(directory, 'r');
    try { fsyncSync(fd); } finally { closeSync(fd); }
  } finally { try { unlinkSync(temp); } catch (error) { if (/** @type {NodeJS.ErrnoException} */ (error).code !== 'ENOENT') throw error; } }
}

/**
 * Receipts for the chat the page owner's own devices wrote. `members` is the page log's member
 * list (`session.members()`): a device counts as the owner's when the log joined it to the owner's
 * account and it may write.
 * @param {{ owner_account_id?: unknown, id?: unknown }} info The page as its host describes it.
 * @param {{ applicationId?: unknown, value?: { messages?: unknown } | null }} feed The page's `agentFeed` answer, beside its application id.
 * @param {unknown} members
 */
export function eligibleOwnerChat(info, feed, members) {
  const { owner_account_id: owner, id: page } = info;
  const { applicationId: app, value } = feed;
  if (![owner, page, app].every(value => typeof value === 'string' && value) || !Array.isArray(value?.messages))
    throw new Error('Inbox identity or feed unavailable.');
  const trusted = new Set();
  for (const member of Array.isArray(members) ? members : []) {
    if (member?.accountId === owner && typeof member.principalHex === 'string'
        && Array.isArray(member.capabilities) && member.capabilities.includes('write'))
      trusted.add(member.principalHex);
  }
  if (!trusted.size) throw Object.assign(new Error('No verified owner device among the page log members.'), { code: 'INBOX_OWNER_DEVICE_UNVERIFIED' });
  const receipts = new Set();
  for (const { author, operationId, channel } of /** @type {{ author: string, operationId?: unknown, channel?: unknown }[]} */ (value?.messages)) {
    if (channel === 'chat' && trusted.has(author) && typeof operationId === 'string' && operationId)
      receipts.add(digest([app, author, operationId]));
  }
  return { identity: digest([owner, page, app]), receipts };
}
