import test from 'node:test';
import assert from 'node:assert/strict';
import { check } from '../bench/gate.mjs';

test('a failed optional or unbudgeted benchmark scenario cannot pass the gate', () => {
  const budgets = { scenarios: {}, newCounterAllowance: 200 };
  const result = { scenarios: { navigation: { error: 'Document replaced' } }, failures: ['navigation'] };
  const rows = check(result, budgets);
  assert.ok(rows.some(row => row.scenario === 'navigation' && row.enforced && !row.ok));
  assert.deepEqual(check({ scenarios: {}, failures: [] }, budgets), []);
});


test('timeouts and recorded errors fail without depending on an optional failures index', () => {
  const budgets = { scenarios: {}, newCounterAllowance: 200 };
  for (const scenario of [{ error: 'failed' }, { runs: [{ timedOut: 'dataRendered' }] }]) {
    const rows = check({ scenarios: { cold: scenario } }, budgets);
    assert.ok(rows.some(row => row.scenario === 'cold' && row.enforced && !row.ok));
  }
});

test('desktop interactions only accept local URLs and explicit scenarios', async () => {
  const { localUrl, runBench } = await import('../bench/desktop-interactions.mjs');
  assert.equal(localUrl('https://room.pages.localhost:19871/s/demo/').port, '19871');
  assert.equal(localUrl('http://127.0.0.1:8000').hostname, '127.0.0.1');
  for (const url of ['https://localhost.example.com', 'https://localhost@public.example', 'https://fakelocalhost', 'file:///tmp/index.html']) {
    assert.throws(() => localUrl(url), /loopback/);
  }
  await assert.rejects(runBench({ url: 'http://localhost', scenario: 'constructor' }), /Unknown scenario/);
  await assert.rejects(runBench({ url: 'http://localhost/#\/app\/freedoom' }), /Desktop root/);
  await assert.rejects(runBench({ url: 'http://localhost', runs: 0 }), /positive integer/);
});

test('desktop command timing requires a new listing and returned prompt', async () => {
  const { listingComplete } = await import('../bench/desktop-interactions.mjs');
  const prompt = 'local:/mnt/shared$';
  const listing = [prompt + ' ls', 'apps', 'sales.csv', prompt];
  assert.ok(listingComplete(listing));
  assert.equal(listingComplete([...listing, prompt + ' ls']), false);
  assert.equal(listingComplete([...listing, prompt + ' ls', 'error', prompt]), false);
  assert.equal(listingComplete(listing.slice(0, -1)), false);
  assert.ok(listingComplete([...listing, ...listing]));
});

test('Nano cleanup refuses partial redraws and unexpected scratch content', async () => {
  const { scratchPrompt } = await import('../bench/desktop-interactions.mjs');
  const expected = ' GNU nano 9.3    bench-demo.txt    Modified\nhello \nSave modified buffer?\n Y Yes\n N No  ^C Cancel';
  const check = text => scratchPrompt(text, 'bench-demo.txt', 'hello');
  assert.ok(check(expected));
  assert.ok(!check(expected.replace('Save modified buffer?', '')));
  assert.ok(!check(expected.replace('bench-demo.txt', 'user.txt')));
  assert.ok(!check(expected.replace('bench-demo.txt', 'bench-demo.txt.bak')));
  assert.ok(!check(expected.replace('hello', '')));
  assert.ok(!check(expected.replace('Y Yes', '')));
  assert.ok(!check(expected.replace('hello', 'hello world')));
  assert.ok(!check(expected.replace('hello', 'hello\nmore')));
});

test('native terminal checks exact writes, expected failures and recovery on the right operation', async () => {
  const { shellCases, checkShell } = await import('../bench/desktop-shell-native.mjs');
  const cases = shellCases('bench-1234', 2);
  const check = (name, stdout, stderr = '', exitCode = 0, operationId = 'a') =>
    checkShell({operationId, result:{stdout, stderr, exitCode}}, 'a', cases.find(c => c.name === name).expected);
  check('readback', 'bench-1234-2\r\nmore\r\n');
  assert.throws(() => check('readback', 'bench-1234-1\nmore\n'), /stdout/);
  assert.throws(() => check('readback', 'bench-1234-2\n'), /stdout/);
  check('missing', '', 'No such file or directory', 1);
  assert.throws(() => check('missing', ''), /exit code/);
  assert.throws(() => check('missing', '', 'Permission denied', 1), /stderr/);
  check('recovery', 'recovered\n');
  assert.throws(() => check('recovery', 'recovered\n', '', 0, 'old'), /receipt/);
});

test('Desktop cache copies only complete public images and refuses damaged packs', async t => {
  const {mkdtemp, writeFile, rm} = await import('node:fs/promises');
  const {join} = await import('node:path');
  const {tmpdir} = await import('node:os');
  const {publicImages} = await import('../bench/desktop-image-cache.mjs');
  const dir = await mkdtemp(join(tmpdir(),'bench-images-'));
  t.after(() => rm(dir,{recursive:true,force:true}));
  const root='1'.repeat(64), pack='2'.repeat(64), other='3'.repeat(64);
  const bytes = x => Buffer.from(JSON.stringify(x));
  const objects = new Map([
    ['shared/roots/v3/'+root,bytes({state:'complete',root})],
    ['shared/index/v3/'+root,bytes({entries:[[root,pack,0,1,[]]]})],
    ['shared/packs/v3/'+pack,Buffer.from('x')],
    ['shared/refs/v1/'+root+'/page',Buffer.from('private')],
    ['t/page/log',Buffer.from('private')],
  ]);
  const bucket = {get:async k => ({arrayBuffer:async()=>objects.get(k)}),put:async(k,b)=>objects.set(k,b)};
  const cache=publicImages(bucket,dir,[root]);
  assert.equal(await cache.restore(),0);
  await cache.save();
  objects.clear();
  assert.equal(await publicImages(bucket,dir,[other]).restore(),0);
  assert.equal(await cache.restore(),1);
  assert.deepEqual([...objects.keys()],['shared/packs/v3/'+pack,'shared/index/v3/'+root,'shared/roots/v3/'+root]);
  objects.clear();
  await writeFile(join(dir,'pack-'+pack),'corrupt');
  assert.equal(await cache.restore(),0);
  assert.equal(objects.size,0);
});
