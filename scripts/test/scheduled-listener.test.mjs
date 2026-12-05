import assert from 'node:assert/strict';
import { execFile, execFileSync } from 'node:child_process';
import { existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { suggestCadence } from '../../docs/tutorial/consumers/listener-cadence.mjs';

const listener = fileURLToPath(new URL('../../docs/tutorial/consumers/scheduled-listener.sh', import.meta.url));
const slot = offset => new Date(Date.now() - offset * 1000).toISOString().replace(/\.\d{3}Z$/, 'Z');
function fixture(t) {
  const cwd = mkdtempSync(join(tmpdir(), 'tendril-schedule-'));
  t.after(() => rmSync(cwd, { force: true, recursive: true }));
  const file = join(cwd, 'adapter');
  writeFileSync(file, `#!/bin/bash
case $1 in
  fail)
    if [[ $2 == wait ]]; then echo partial-output; exit 1; fi
    echo fallback;;
  block)
    touch entered
    while [[ ! -e release ]]; do sleep 0.05; done
    echo finished;;
  pending)
    until [[ -e input || $2 == check ]]; do sleep 0.05; done
    if [[ -e input && ! -e handled ]]; then cat input; fi;;
  print)
    printf '%s %s\\n' "$2" "$3";;
esac
`);
  const start = (kind, { ago = 0, cadence = 300 } = {}) => new Promise(resolve => {
    execFile('bash', [listener, slot(ago), String(cadence), '--', 'bash', file, kind], { cwd, timeout: 5000 },
      (error, stdout, stderr) => resolve({ code: error ? error.code : 0, stdout: stdout.trim(), stderr }));
  });
  const put = (name, value = '') => writeFileSync(join(cwd, name), value);
  const untilFile = async name => {
    for (let i = 0; i < 80 && !existsSync(join(cwd, name)); i++) await delay(25);
    assert(existsSync(join(cwd, name)), name + ' did not appear');
  };
  return { start, put, untilFile };
}

test('recommends initial active cadence and backs off only with supplied empty count', () => {
  assert.deepEqual([0, 2, 3, 6, 9, 999].map(emptyRuns => suggestCadence({ emptyRuns })), [300, 300, 600, 1200, 1800, 1800]);
  assert.equal(suggestCadence({ base: 480, ceiling: 600, emptyRuns: 3 }), 600);
  assert.throws(() => suggestCadence({ base: 301, ceiling: 300 }), RangeError);
});

test('caps the wait at 270s, shortens late starts, skips expired and rejects a future slot', { skip: process.platform !== 'linux' }, async t => {
  const { start } = fixture(t);
  assert.equal((await start('print')).stdout, 'wait 270');
  assert.match((await start('print', { ago: 260 })).stdout, /^wait (1[89]|20)$/);
  assert.equal((await start('print', { ago: 295 })).code, 75);
  assert.equal((await start('print', { ago: -60 })).code, 64);
});

test('holds the lock while waiting, then a later invocation can attach', { skip: process.platform !== 'linux' }, async t => {
  const { start, put, untilFile } = fixture(t);
  const first = start('block');
  try {
    await untilFile('entered');
    assert.equal((await start('print')).code, 75);
  } finally { put('release'); }
  assert.equal((await first).stdout, 'finished');
  assert.equal((await start('print')).stdout, 'wait 270');
});

test('discards partial output on failure and runs one quick fallback', { skip: process.platform !== 'linux' }, async t => {
  const { start } = fixture(t);
  assert.equal((await start('fail')).stdout, 'fallback');
});

test('returns early, replays a discarded result and leaves acknowledgements to the receiver', { skip: process.platform !== 'linux' }, async t => {
  const { start, put } = fixture(t);
  const first = start('pending');
  await delay(100);
  put('input', 'receipt-1');
  assert.equal((await first).stdout, 'receipt-1');
  assert.equal((await start('pending')).stdout, 'receipt-1');
  put('handled');
  assert.equal((await start('pending')).stdout, '');
});

test('owner chat receipts reject outsiders and do not contain private content', async () => {
  const { eligibleOwnerChat } = await import('../../docs/tutorial/consumers/owner-chat-receipts.mjs');
  const owner = { owner_account_id: 'owner', id: 'page' };
  const membership = (publicKey, accountId, attestedKey = publicKey) => ({
    publicKey, writer: true, subject: 'device',
    attested: { subject: 'device', accountId, attestation: { payload: { publicKey: attestedKey } } },
  });
  const admission = { value: { members: {
    x: { owner: membership('owner-key', 'owner'), guest: membership('guest-key', 'guest') },
    y: { forged: membership('forged', 'owner', 'other-key') },
  } } };
  const chat = (author, operationId, channel = 'chat') => ({ author, operationId, channel, text: 'private' });
  const feed = { applicationId: 'app', value: { messages: [
    chat('owner-key', '1'), chat('owner-key', '1'), chat('owner-key', '2', 'internal'),
    chat('guest-key', '3'), chat('forged', '4'),
  ] } };
  const result = eligibleOwnerChat(owner, feed, admission);
  assert.equal(result.receipts.size, 1);
  assert.match([...result.receipts][0], /^[a-f0-9]{64}$/);
  assert.notEqual(result.identity, eligibleOwnerChat({ ...owner, id: 'another' }, feed, admission).identity);
  assert.throws(() => eligibleOwnerChat({ ...owner, owner_account_id: 'unverified' }, feed, admission), /No verified owner device/);
});

test('stock owner inbox baselines old chat, replays a gap, and deduplicates after ack', {
  skip: process.platform !== 'linux',
}, t => {
  const cwd = mkdtempSync(join(tmpdir(), 'tendril-owner-inbox-'));
  t.after(() => rmSync(cwd, { force: true, recursive: true }));
  const cli = join(cwd, 'tendril');
  const inbox = fileURLToPath(new URL('../../docs/tutorial/consumers/owner-chat-inbox.sh', import.meta.url));
  writeFileSync(cli, `#!/bin/bash
case " $* " in
  *" agent run "*) exit 0;;
  *" info "*) cat info.json;;
  *" topic "*) cat admission.json;;
  *" query "*) cat feed.json;;
  *" watch "*) echo updated;;
  *) exit 99;;
esac
`, { mode: 0o700 });
  const put = (name, value) => writeFileSync(join(cwd, name + '.json'), JSON.stringify(value));
  const run = (...args) => execFileSync('bash', args, {
    cwd, env: { ...process.env, TENDRIL_CLI: cli }, timeout: 5000,
  }).toString().trim();
  const membership = { publicKey: 'key', writer: true, attested: {
    subject: 'device', accountId: 'owner', attestation: { payload: { publicKey: 'key' } },
  } };
  const chat = operationId => ({ channel: 'chat', author: 'key', operationId, text: 'not sent' });
  put('info', { owner_account_id: 'owner', id: 'page' });
  put('admission', { members: { shard: { key: membership } } });
  put('feed', { applicationId: 'application', value: { messages: [chat('old')] } });
  assert.equal(run(inbox, 'example', 'init'), '{"initialized":true}');
  assert.equal(run(inbox, 'example', 'check'), '{"new":[]}');
  put('feed', { applicationId: 'application', value: { messages: [chat('old'), chat('gap')] } });
  const fetch = () => run(listener, slot(0), '300', '--', 'bash', inbox, 'example');
  const first = fetch();
  const [receipt] = JSON.parse(first).new;
  assert.match(receipt, /^[a-f0-9]{64}$/);
  assert(!first.includes('not sent'));
  assert.equal(fetch(), first, 'a discarded result must replay');
  run(inbox, 'example', 'ack', receipt);
  run(inbox, 'example', 'ack', receipt); // Idempotent.
  assert.equal(run(inbox, 'example', 'check'), '{"new":[]}');
  put('info', { owner_account_id: 'owner', id: 'replacement' });
  assert.throws(() => run(inbox, 'example', 'check'), /Inbox identity changed/);
});

for (const closes of [false, true]) {
  test(closes ? 'keeps finding messages after watcher EOF' : 'delivers on a change during the listening window', {
    skip: process.platform !== 'linux',
  }, async t => {
    const cwd = mkdtempSync(join(tmpdir(), 'tendril-listening-'));
    t.after(() => rmSync(cwd, { force: true, recursive: true }));
    const cli = join(cwd, 'tendril');
    const inbox = fileURLToPath(new URL('../../docs/tutorial/consumers/owner-chat-inbox.sh', import.meta.url));
    writeFileSync(cli, `#!/bin/bash
case " $* " in
  *" agent run "*) exit 0;;
  *" info "*) cat info.json;;
  *" topic "*) cat admission.json;;
  *" query "*) cat feed.json;;
  *" watch "*)
    ${closes ? 'exit 0' : 'until [[ -e changed ]]; do sleep .05; done; echo updated; sleep 2'};;
esac
`, { mode: 0o700 });
    const put = (name, value) => writeFileSync(join(cwd, name + '.json'), JSON.stringify(value));
    const env = { ...process.env, TENDRIL_CLI: cli };
    put('info', { owner_account_id: 'owner', id: 'page' });
    put('admission', { members: { shard: { key: { publicKey: 'key', writer: true, attested: {
      subject: 'device', accountId: 'owner', attestation: { payload: { publicKey: 'key' } },
    } } } } });
    put('feed', { applicationId: 'app', value: { messages: [] } });
    execFileSync('bash', [inbox, 'example', 'init'], { cwd, env, timeout: 5000 });
    let changesSent = false;
    const result = await new Promise((resolve, reject) => {
      const child = execFile('bash', [inbox, 'example', 'wait', '10'], { cwd, env, timeout: 15000 },
        (error, stdout, stderr) => error ? reject(error) : resolve({ stdout, stderr }));
      let diagnostic = '';
      child.stderr.on('data', chunk => {
        diagnostic += chunk;
        if (!changesSent && (closes ? diagnostic.includes('watcher-closed') : diagnostic.includes(' listening'))) {
          changesSent = true;
          put('feed', { applicationId: 'app', value: { messages: [{ author: 'key', channel: 'chat', operationId: 'live' }] } });
          writeFileSync(join(cwd, 'changed'), '');
        }
      });
    });
    assert.equal(JSON.parse(result.stdout).new.length, 1);
    assert.match(result.stderr, closes ? /rescan-match/ : /watch-match/);
    assert.doesNotMatch(result.stderr, /initial-match|final-match/);
  });
}

test('starts a new attach within the slot when retained reads fail', {
  skip: process.platform !== 'linux',
}, async t => {
  const cwd = mkdtempSync(join(tmpdir(), 'tendril-lost-owner-'));
  t.after(() => rmSync(cwd, { force: true, recursive: true }));
  const cli = join(cwd, 'tendril');
  const inbox = fileURLToPath(new URL('../../docs/tutorial/consumers/owner-chat-inbox.sh', import.meta.url));
  writeFileSync(cli, `#!/bin/bash
case " $* " in
  *" agent run "*) rm -f disconnected;;
  *" info "*) cat info.json;;
  *" topic "*) [[ ! -e disconnected ]] && cat admission.json;;
  *" query "*) [[ ! -e disconnected ]] && cat feed.json;;
  *" watch "*) until [[ -e disconnected ]]; do sleep .05; done; exit 1;;
esac
`, { mode: 0o700 });
  const put = (name, value) => writeFileSync(join(cwd, name + '.json'), JSON.stringify(value));
  const env = { ...process.env, TENDRIL_CLI: cli };
  put('info', { owner_account_id: 'owner', id: 'page' });
  put('admission', { members: { shard: { key: { publicKey: 'key', writer: true, attested: {
    subject: 'device', accountId: 'owner', attestation: { payload: { publicKey: 'key' } },
  } } } } });
  put('feed', { applicationId: 'app', value: { messages: [] } });
  execFileSync('bash', [inbox, 'example', 'init'], { cwd, env, timeout: 5000 });
  let disconnected = false;
  const result = await new Promise((resolve, reject) => {
    const child = execFile('bash', [listener, slot(0), '300', '--', 'bash', inbox, 'example'], { cwd, env, timeout: 12000 },
      (error, stdout, stderr) => error ? reject(error) : resolve({ stdout, stderr }));
    let diagnostic = '';
    child.stderr.on('data', chunk => {
      diagnostic += chunk;
      if (!disconnected && diagnostic.includes(' listening')) {
        disconnected = true;
        writeFileSync(join(cwd, 'disconnected'), '');
        put('feed', { applicationId: 'app', value: { messages: [{ author: 'key', channel: 'chat', operationId: 'replay' }] } });
      }
    });
  });
  assert.equal(JSON.parse(result.stdout).new.length, 1);
  assert.match(result.stderr, /retained-read-unavailable[\s\S]*quick-read/);
});
