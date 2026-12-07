import { createHash } from 'node:crypto';
import { closeSync, fsyncSync, mkdirSync, openSync, readFileSync, renameSync, writeFileSync, linkSync, unlinkSync } from 'node:fs';
import { join } from 'node:path';

export const digest = items => createHash('sha256').update(JSON.stringify(items)).digest('hex');
export const readCheckpoint = file => JSON.parse(readFileSync(file, 'utf8'));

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
  } finally { try { unlinkSync(temp); } catch (error) { if (error.code !== 'ENOENT') throw error; } }
}

function* members(tree) {
  if (!tree || typeof tree !== 'object') return;
  if (typeof tree.publicKey === 'string') yield tree;
  else for (const child of Object.values(tree)) yield* members(child);
}

export function eligibleOwnerChat(info, feed, admission) {
  const { owner_account_id: owner, id: page } = info;
  const { applicationId: app, value } = feed;
  if (![owner, page, app].every(value => typeof value === 'string' && value) || !Array.isArray(value?.messages))
    throw new Error('Inbox identity or feed unavailable.');
  const nowMs = Date.now();
  const trusted = new Set();
  for (const row of members((admission.value ?? admission).members)) {
    const { attested } = row;
    const expired = typeof row.expiresAtMs === 'number' && Number.isFinite(row.expiresAtMs) && row.expiresAtMs <= nowMs;
    if (!expired && row.writer === true && (row.subject ?? 'device') === 'device' &&
        attested?.subject === 'device' && attested.accountId === owner &&
        attested.attestation?.payload?.publicKey === row.publicKey)
      trusted.add(row.publicKey);
  }
  if (!trusted.size) throw Object.assign(new Error('No verified owner device in native admission.'), { code: 'INBOX_OWNER_DEVICE_UNVERIFIED' });
  const receipts = new Set();
  for (const { author, operationId, channel } of value.messages) {
    if (channel === 'chat' && trusted.has(author) && typeof operationId === 'string' && operationId)
      receipts.add(digest([app, author, operationId]));
  }
  return { identity: digest([owner, page, app]), receipts };
}
