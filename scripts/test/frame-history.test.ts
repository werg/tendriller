// What an app frame hears about its history (frame-history.ts): each saved step's command and
// who signed it, by name, never by key or account id.
import test from 'node:test';
import assert from 'node:assert/strict';
import { frameHistory } from '../../docs/tutorial/templates/desktop/frame-history.ts';

// The Desktop passes trust-ui.ts keyName (a guest name for a key, an account's name); a stand-in here
const keyName = (key: string): string => /^[0-9a-f]{64}$/u.test(key) ? 'Guest ' + key.slice(0, 4) : key.replace(/^acct:/u, '');

test('a frame hears each saved step\'s command and its signer\'s name, newest last, and nothing else', () => {
  const ada = 'a1b2'.padEnd(64, '0'), bo = 'ee00'.padEnd(64, '1');
  const entries = [
    { id: 'p0', author: ada, time: 10, label: 'Start' },
    { id: 'p1', author: ada, time: 20, action: { command: ['chess', 'x'.repeat(64), 'm:d7d5'], summary: 'd5' } },
    { id: 'p2', author: bo, time: 30, action: { command: ['chess', 'y'.repeat(64), 'e:e4d5:20000:16'], summary: 'Engine: exd5' } },
    { id: 'p3', author: 'acct:carol', time: 40, action: { command: ['chess', null, 's:both'] } },
    { id: 'p4', time: 50, action: { command: ['chess', null, 'n:20000'] } },
  ];
  const heard = frameHistory(entries, keyName);
  assert.deepEqual(heard, [
    { command: ['chess', 'x'.repeat(64), 'm:d7d5'], by: keyName(ada), at: 20 },
    { command: ['chess', 'y'.repeat(64), 'e:e4d5:20000:16'], by: keyName(bo), at: 30 },
    { command: ['chess', null, 's:both'], by: 'carol', at: 40 },
    { command: ['chess', null, 'n:20000'], by: null, at: 50 },
  ]);
  assert.equal(heard[0].by, 'Guest a1b2');
  assert.ok(!JSON.stringify(heard).includes(ada) && !JSON.stringify(heard).includes('acct:'), 'no key or account id reaches the app');
  assert.deepEqual(frameHistory(entries, keyName, { limit: 1 }).map(e => e.at), [50]);
  assert.deepEqual(frameHistory(null, keyName), []);
});
