import test from 'node:test';
import assert from 'node:assert/strict';
import { budgetsFrom, check } from '../bench/gate.mjs';
import { requestSteps } from '../bench/stats.mjs';
import { fake } from './helpers/fake.mjs';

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

test('one unusual run does not decide a count that follows from when messages arrive; most runs do, and other counts by their worst', () => {
  const budgets = { newCounterAllowance: 50, scenarios: { cold: { times: {}, counters: { 'cbor.encode': 100, 'fold.rebuild:app': 2 } } } };
  const failed = (/** @type {Record<string, unknown>} */ counters) => check({ scenarios: { cold: { summary: {}, counters } } }, budgets).filter(row => row.enforced && !row.ok).map(row => row.metric);
  assert.deepEqual(failed({ 'cbor.encode': { n: 5, median: 90, max: 400 } }), []);
  assert.deepEqual(failed({ 'cbor.encode': { n: 5, median: 101, max: 101 } }), ['cbor.encode']);
  assert.deepEqual(failed({ 'cbor.encode': { n: 1, median: 400, max: 400 } }), []);
  assert.deepEqual(failed({ 'fold.rebuild:app': { n: 5, median: 1, max: 3 } }), ['fold.rebuild:app']);
});

test('the phone-sized large page reports its CBOR calls without a budget; other counts and scenarios keep theirs', () => {
  const counters = { 'cbor.encode': { n: 5, median: 900, max: 900 }, 'cbor.decode': { n: 5, median: 900, max: 900 }, 'fold.rebuild:app': { n: 5, median: 9, max: 9 } };
  const failed = (/** @type {string} */ name) => check({ scenarios: { [name]: { summary: {}, counters } } },
    { newCounterAllowance: 50, scenarios: { [name]: { times: {}, counters: { 'fold.rebuild:app': 2 } } } }).filter(row => row.enforced && !row.ok).map(row => row.metric);
  assert.deepEqual(failed('large-phone'), ['fold.rebuild:app']);
  assert.deepEqual(failed('large'), ['cbor.encode', 'cbor.decode', 'fold.rebuild:app']);
  const rewritten = budgetsFrom({ options: { large: {} }, scenarios: { 'large-phone': { summary: {}, counters } } }, { scenarios: ['large-phone'] });
  assert.deepEqual(Object.keys(rewritten.scenarios['large-phone']?.counters ?? {}), ['fold.rebuild:app']);
});

test('desktop interactions only accept local URLs and explicit scenarios', async () => {
  const { localUrl, runBench } = (await import('../bench/desktop-interactions.mjs'));
  assert.equal(localUrl('https://room.pages.localhost:19871/s/demo/').port, '19871');
  assert.equal(localUrl('http://127.0.0.1:8000').hostname, '127.0.0.1');
  for (const url of ['https://localhost.example.com', 'https://localhost@public.example', 'https://fakelocalhost', 'file:///tmp/index.html']) {
    assert.throws(() => localUrl(url), /loopback/);
  }
  await assert.rejects(runBench(fake({ url: 'http://localhost', scenario: 'constructor' })), /Unknown scenario/);
  await assert.rejects(runBench(fake({ url: 'http://localhost/#\/app\/freedoom' })), /Desktop root/);
  await assert.rejects(runBench(fake({ url: 'http://localhost', runs: 0 })), /positive integer/);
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

test('desktop performance limits check slow readers, cold and warm runs and reject missing evidence', async () => {
  const { desktopBudget, desktopFailures } = await import('../bench/desktop-budget.mjs');
  const limits=desktopBudget({writerMs:100,p95Ms:300,cold:{writerMs:1500},steps:{'python-launch':{writerMs:2000}}},2);
  const a={name:'ls',run:1,writerMs:1200,p95Ms:230};
  const b={name:'ls',run:2,writerMs:100,p95Ms:300};
  const c={name:'python-launch',run:2,writerMs:1500,p95Ms:190};
  const report={runs:[a,b,c],peers:2,connectMs:23};
  assert.deepEqual(desktopFailures(report,limits),[]);
  const exitLimits=desktopBudget({handoffMs:50,cliExitMs:900},2);
  assert.deepEqual(desktopFailures({runs:[{...a,handoffMs:12,cliExitMs:930}]},exitLimits),['ls run 1 cliExitMs 930 > 900']);
  assert.throws(()=>desktopFailures(report,exitLimits),/missing handoffMs/);
  assert.deepEqual(desktopFailures({...report,runs:[a,{...b,p95Ms:301}]},limits),['ls run 2 p95Ms 301 > 300']);
  assert.throws(()=>desktopFailures({...report,runs:[{...a,p95Ms:null}]},limits),/missing p95Ms/);
  assert.throws(()=>desktopFailures({...report,runs:[]},limits),/no samples/);
  for (const bad of [{},{writerMs:-1},{p95Ms:'200'},{steps:{}},{writerMS:100},{cold:{}}])
    assert.throws(()=>desktopBudget(bad,2),/budget/);
  assert.throws(()=>desktopBudget({p95Ms:300},0),/readers/);
});

test('CLI observers require both a successful Nano exit and an exact saved file', async () => {
  const { savedAndExited } = await import('../bench/desktop-replicas.mjs');
  const path='/shared/test.txt';
  let proc, file;
  const missing = msg => savedAndExited({ query: async () => { throw Error(msg); } },'editor',path,'sample');
  assert.equal(await missing('SESSION_TOPIC_NOT_QUERYABLE:proc-tree/editor'),false);
  await assert.rejects(missing('SESSION_TOPIC_NOT_QUERYABLE:vfs'),/vfs/);
  const check=()=>savedAndExited({async query(topic,args) {
    if (topic==='proc-tree/editor') {
      assert.deepEqual(args,{query:'get',arguments:{pid:'editor'}});
      return proc;
    }
    assert.equal(topic,'vfs');
    assert.deepEqual(args,{query:'readRange',arguments:{path,encoding:'utf8'}});
    return file;
  }},'editor',path,'sample\n');
  assert.equal(await check(),false);
  proc={status:'waiting'};
  file={text:'sample\n'};
  assert.equal(await check(),false);
  proc={status:'exited',exitCode:0};
  assert.equal(await check(),true);
  file=null;
  assert.equal(await check(),false);
  file={text:'sample'};
  await assert.rejects(check(),/Unexpected saved content/);
  for (proc of [{status:'exited',exitCode:1},{status:'killed',exitCode:0}])
    await assert.rejects(check(),/failed to exit cleanly/);
});

test('replication trace separates payload volume from header wait without retaining content', async () => {
  const { measureReplicaResponse } = await import('../bench/desktop-replicas.mjs');
  const counters = {responseBytes:0}, trace = {responseBytes:0};
  const response = measureReplicaResponse(new Response('éabc'), counters, trace);
  assert.equal(await response.text(), 'éabc');
  assert.equal(counters.responseBytes, 5);
  assert.equal(trace.responseBytes, 5);
  const failed = new Response(null, {status:503});
  assert.equal(measureReplicaResponse(failed, counters, trace), failed);
  assert.equal(counters.responseBytes, 5);
});

test('native reader costs distinguish execution, evidence and checkpoint work without exposing log labels', async () => {
  const { readerCosts } = await import('../bench/desktop-replicas.mjs');
  const app = costs => ({ session: { costs: () => costs } });
  const result = readerCosts([
    app({ executedSteps: 1, trustedSteps: 4, checkpointBytes: 120, privateTopic: 99 }),
    app({ executedSteps: 2, trustedSteps: 3, checkpointBytes: 50, foldedFacts: 20 }),
  ]);
  assert.equal(result.executedSteps, 3);
  assert.equal(result.trustedSteps, 7);
  assert.equal(result.checkpointBytes, 170);
  assert.equal(result.foldedFacts, 20);
  assert.equal('privateTopic' in result, false);
});

test('replica traffic counts decoded text and binary socket bytes without retaining frames', async () => {
  const { socketBytes } = await import('../bench/desktop-replicas.mjs');
  assert.equal(socketBytes('é'), 2);
  assert.equal(socketBytes(new Uint8Array(12).subarray(3)), 9);
  assert.equal(socketBytes(new Blob(['hello'])), 5);
  assert.equal(socketBytes(null), 0);
});

test('desktop P2P proof requires the measured fact from a link, excluding service hints and unrelated traffic', async () => {
  const { peerEvidence } = await import('../bench/desktop-replicas.mjs');
  const evidence = peerEvidence();
  evidence.record({ source:'peer', factIds:['hint'] });
  evidence.record({ source:'service', factIds:['pull'], from:{} });
  evidence.record({ source:'peer', factIds:['other'], from:{} });
  for (const id of ['hint','pull','save']) assert.equal(evidence.saw(id),false);
  evidence.record({ source:'peer', factIds:['save'], from:{} });
  assert.equal(evidence.saw('save'),true);
});

test('benchmark admits temporary readers and removes only those admitted when setup fails', async () => {
  const { admitReaders } = await import('../bench/desktop-replicas.mjs');
  const removed=[];
  const owner={
    async admitMember({principalHex,role}) {
      assert.equal(role,'reader');
      if (principalHex==='refused') throw Error('refused');
    },
    async removeMember(id) { removed.push(id); },
    async sync() {},
  };
  await assert.rejects(admitReaders([{publicKeyHex:'first'},{publicKeyHex:'refused'}],owner),/refused/);
  assert.deepEqual(removed,['first']);
  const group=await admitReaders([{publicKeyHex:'next'}],owner);
  await group.close();
  assert.deepEqual(removed,['first','next']);
});

test('requests one after the other count as steps, those beside each other as one', () => {
  const row = (start, duration, more = {}) => ({ start, duration, ...more });
  assert.equal(requestSteps([]), 0);
  assert.equal(requestSteps([row(0, 10), row(1, 50), row(2, 9)]), 1, 'three at once are one step');
  // A long poll beside them hides none of the steps; the browser's cache and an open socket cost none
  assert.equal(requestSteps([row(0, 10), row(12, 10), row(5, 500), row(30, 10), row(41, 5, { cached: true }), row(60, null)]), 3);
});
