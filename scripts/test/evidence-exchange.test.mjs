import assert from 'node:assert/strict';
import test from 'node:test';
import { createEvidenceExchange, hydrateObservation, withObservationEvidence } from '../../session/evidence-exchange.mjs';

const hash = 'a'.repeat(64), nextHash = 'b'.repeat(64);
test('a bounded exchange hydrates missing pages and local work without treating pending as authority', async () => {
  let sender, recipient;
  const reads = [];
  sender = createEvidenceExchange({ post: value => recipient.accept(value), readNodes: async hashes => {
    reads.push(hashes);
    return hashes.map(hash => ({ hash, bytes: new Uint8Array([hash === nextHash ? 2 : 1]) }));
  } });
  recipient = createEvidenceExchange({ post: value => sender.accept(value) });
  const packet = { certificate: { source: 'source', commitment: 'fixed' }, disclosure:{root:hash}, casNodes: [] };
  let steps = 0;
  try {
    const verdict = await hydrateObservation(packet, { requestNodes: recipient.requestNodes, step: async value => {
      assert.equal(value.certificate, packet.certificate, 'all pages belong to the initial certificate');
      assert.equal(value.disclosure,packet.disclosure,'continuations preserve exact recipient-bound disclosure');
      steps++;
      if (steps === 1) return { status: 'pending', missing: [hash] };
      if (steps === 2) { assert.equal(value.casNodes[0].bytes[0], 1); return { status: 'pending', missing: [] }; }
      if (steps === 3) { assert.deepEqual(value.casNodes, []); return { status: 'pending', missing: [nextHash] }; }
      assert.equal(value.casNodes[0].bytes[0], 2);
      return { status: 'verified', verified: 'complete' };
    } });
    assert.equal(verdict, 'complete');
    assert.deepEqual(reads, [[hash], [nextHash]]);
  } finally { sender.close(); recipient.close(); }
});

test('missing, malformed and unsolicited evidence cannot finish a pending transfer', async () => {
  for (const nodes of [[], [{hash: nextHash, bytes: new Uint8Array([1])}], [{hash, bytes: [1]}], [{hash, bytes: new Uint8Array(8 * 1024 * 1024 + 1)}]]) {
    let request;
    const exchange = createEvidenceExchange({post: value => { request = value; }});
    const pending = exchange.requestNodes([hash]);
    exchange.accept({type:'cas-nodes', requestId:'f'.repeat(32), nodes:[{hash,bytes:new Uint8Array([1])}]});
    exchange.accept({type:'cas-nodes', requestId:request.requestId, nodes});
    await assert.rejects(pending, /refused or malformed/);
    exchange.close();
  }
});

test('cancellation and request bounds release pending waiters without starting verification', async () => {
  const exchange = createEvidenceExchange({post() {}});
  const waiting = Array.from({length:4}, () => exchange.requestNodes([hash]));
  await assert.rejects(exchange.requestNodes([hash]), /outside its bound/);
  const settled = Promise.all(waiting.map(promise => assert.rejects(promise, /closed/)));
  exchange.close(); await settled;
  await assert.rejects(exchange.requestNodes([hash]), /unavailable/);
  let stepped = false;
  await assert.rejects(hydrateObservation({certificate:{}}, {closed:()=>true, step:()=>{stepped=true;}}), /cancelled/);
  assert.equal(stepped, false);
});

test('a peer can release only its own transfer acquisitions, including identical roots', async () => {
  const released = [], root = `cas:sha256-${hash}`;
  const exchange = createEvidenceExchange({post() {}, releasePrepared: async token => {released.push(token.lease);}});
  const first = exchange.retain({transfer:{lease:hash,root}});
  exchange.retain({transfer:{lease:nextHash,root}});
  exchange.accept({type:'cas-release',leases:['f'.repeat(64),first.transfer.lease]});
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(released,[hash], 'same root does not authorize releasing another acquisition');
  exchange.close();
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(released,[hash,nextHash]);
});

test('verification retains every input through consumption and releases on rejection', async () => {
  const held = new Set(), calls = [], packets = [{certificate:{id:hash}}, {certificate:{id:nextHash}}];
  await assert.rejects(withObservationEvidence(packets, {
    step: async (packet, options) => {
      const token = packet.certificate.id;
      if (options.verification) assert.equal(options.verification,token);
      if (!held.has(token)) { held.add(token); return {status:'pending',missing:[],verification:token}; }
      return {status:'verified',verification:token};
    },
    cancelVerification: async token => {assert.ok(held.delete(token));calls.push(token);},
  }, async () => {
    assert.deepEqual([...held],[hash,nextHash], 'all original inputs remain held while the dependent operation runs');
    throw Error('dependent operation rejected');
  }), /dependent operation rejected/);
  assert.deepEqual(calls,[nextHash,hash]);
  assert.equal(held.size,0);
});

for (const retained of [false, true]) test(`missing original inputs stop verification and release retained work (retained: ${retained})`, async () => {
  const source = 'c'.repeat(64), factIds = [nextHash], cancelled = [];
  let steps = 0, requests = 0, consumed = false;
  await assert.rejects(hydrateObservation({certificate:{source}}, {
    step: async (_packet, options) => {
      steps++;
      if (retained && steps === 1) return {status:'pending',missing:[],verification:hash};
      assert.deepEqual(options, retained ? {verification:hash} : {});
      return {status:'requires-inputs',source,factIds};
    },
    requestNodes: async () => { requests++; return []; },
    cancelVerification: async token => { cancelled.push(token); },
  }, () => { consumed = true; }), error => {
    assert.equal(error.code,'OBSERVATION_INPUTS_REQUIRED');
    assert.equal(error.source,source);
    assert.deepEqual(error.factIds,factIds);
    return true;
  });
  assert.equal(steps,retained ? 2 : 1,'an incomplete immutable certificate is never retried');
  assert.equal(requests,0,'signed operation inputs are not CAS node requests');
  assert.equal(consumed,false);
  assert.deepEqual(cancelled,retained ? [hash] : []);
});

test('closing during the final verification step prevents dependent consumption', async () => {
  let closed=false, release, consumed=false, cancelled;
  const step=new Promise(resolve=>{release=resolve;});
  const pending=hydrateObservation({certificate:{}},{step:()=>step,closed:()=>closed,cancelVerification:async token=>{cancelled=token;}},()=>{consumed=true;});
  closed=true;release({status:'verified',verification:hash});
  await assert.rejects(pending,/cancelled/);
  assert.equal(cancelled,hash);
  assert.equal(consumed,false);
});
