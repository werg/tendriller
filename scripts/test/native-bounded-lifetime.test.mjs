import test from 'node:test';
import assert from 'node:assert/strict';
import {connectOrStartNativeSession} from '../../session/native.mjs';
import { tempDir } from './helpers/temp-dir.mjs';
import { fake } from './helpers/fake.mjs';

test('bounded detach and close share one owned cleanup',async t=>{
  const directory = tempDir(t, 'native-bounded-');
  let closes=0;
  const owned=await connectOrStartNativeSession(/** @type {typeof fake<Parameters<typeof connectOrStartNativeSession>[0]>} partial: what bounded opening reads */ (fake)({directory,bounded:true,openOwner:async()=>({session:fake({}),attach:()=>{throw Error('unused');},close:async()=>{closes++;}})}));
  await Promise.all([owned.detach(),owned.close(),owned.close()]);assert.equal(closes,1);
});

test('cancelled bounded opening disposes a late owner and does not return it',async t=>{
  const directory = tempDir(t, 'native-cancel-');
  const signal=new AbortController();let closes=0;
  await assert.rejects(connectOrStartNativeSession(/** @type {typeof fake<Parameters<typeof connectOrStartNativeSession>[0]>} */ (fake)({directory,bounded:true,signal:signal.signal,openOwner:async()=>{
    signal.abort();return {session:fake({}),attach:()=>{throw Error('unused');},close:async()=>{closes++;}};
  }})),{name:'AbortError'});
  assert.equal(closes,1);
});
