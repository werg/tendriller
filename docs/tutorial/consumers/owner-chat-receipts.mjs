import { createHash } from 'node:crypto';
import { pathToFileURL } from 'node:url';
import { mkdirSync, readFileSync, renameSync, writeFileSync, linkSync, unlinkSync } from 'node:fs';
import { join } from 'node:path';

const digest = items => createHash('sha256').update(JSON.stringify(items)).digest('hex');
const read = file => JSON.parse(readFileSync(file, 'utf8'));

function save(directory, state, initialize = false) {
  mkdirSync(directory, { recursive: true, mode: 0o700 });
  const path = join(directory, 'checkpoint.json');
  const temp = join(directory, '.' + process.pid + '.tmp');
  writeFileSync(temp, JSON.stringify(state), { flag: 'wx', mode: 0o600, flush: true });
  try {
    if (initialize) linkSync(temp, path); // Never reset a checkpoint.
    else renameSync(temp, path);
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
  const trusted = new Set();
  for (const row of members((admission.value ?? admission).members)) {
    const { attested } = row;
    if (row.writer === true && (row.subject ?? 'device') === 'device' &&
        attested?.subject === 'device' && attested.accountId === owner &&
        attested.attestation?.payload?.publicKey === row.publicKey)
      trusted.add(row.publicKey);
  }
  if (!trusted.size) throw new Error('No verified owner device in native admission.');
  const receipts = new Set();
  for (const { author, operationId, channel } of value.messages) {
    if (channel === 'chat' && trusted.has(author) && typeof operationId === 'string' && operationId)
      receipts.add(digest([app, author, operationId]));
  }
  return { identity: digest([owner, page, app]), receipts };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const [, , mode, checkpoint, input] = process.argv;
  try {
    const path = join(checkpoint, 'checkpoint.json');
    if (mode === 'ack') {
      if (!/^[a-f0-9]{64}$/.test(input)) throw new Error('Invalid receipt.');
      const checkpointState = read(path);
      save(checkpoint, { ...checkpointState, seen: [...new Set([...checkpointState.seen, input])] });
    } else {
      const current = eligibleOwnerChat(...['info', 'feed', 'admission'].map(name => read(join(input, name))));
      if (mode === 'init') {
        save(checkpoint, { identity: current.identity, seen: [...current.receipts] }, true);
        console.log('{"initialized":true}');
      } else if (mode === 'check') {
        const previous = read(path);
        if (current.identity !== previous.identity) throw new Error('Inbox identity changed.');
        const seen = new Set(previous.seen);
        console.log(JSON.stringify({ new: [...current.receipts].filter(receipt => !seen.has(receipt)) }));
      } else throw new Error('Unknown inbox operation.');
    }
  } catch (error) {
    // Don't print CLI output, file contents, or library errors containing paths.
    const expected = new Set(['Inbox identity changed.', 'Inbox identity or feed unavailable.',
      'No verified owner device in native admission.', 'Invalid receipt.', 'Unknown inbox operation.']);
    console.error(expected.has(error.message) ? error.message : 'Inbox checkpoint operation failed.');
    process.exitCode = 1;
  }
}
