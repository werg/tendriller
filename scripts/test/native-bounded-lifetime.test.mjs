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

test('the supervisor scopes operation IDs only for log owner methods that author by one', async () => {
  const { OWNER_OPERATION_OPTIONS } = await import('../../session/native.mjs');
  const { serveLogApplication } = await import('@chronolog/peer-session/log-service');
  // A stub log session: whatever method the owner protocol serves answers; refused ones say so.
  // The owner also follows the session's presence and peer links.
  const live = { onChange: () => () => {}, list: () => [], entries: () => [], enabled: false };
  const session = new Proxy({}, { get: (_, key) => key === 'operations' ? { get: async () => null, retry: async () => null }
    : key === 'presence' || key === 'peers' ? live : key === 'then' ? undefined : () => null });
  const replies = new Map();
  const port = { postMessage: m => { if (m?.id) replies.set(m.id, m); }, addEventListener(/** @type {string | undefined} */ _type = undefined, /** @type {((event: MessageEvent) => unknown) | undefined} */ _fn = undefined) {}, removeEventListener() {}, start() {} };
  /** @type {(event: MessageEvent) => unknown} */
  let onMessage;
  port.addEventListener = (_type, fn) => { onMessage = fn; };
  serveLogApplication(fake(session), port, { access: 'admin' });
  let id = 0;
  for (const [method, index] of Object.entries(OWNER_OPERATION_OPTIONS)) {
    const args = []; args[index] = { operationId: 'x' };
    const sent = ++id;
    onMessage(fake({ data: { protocol: 'chronolog/log-owner/v1', id: sent, method, args } }));
    await new Promise(resolve => setTimeout(resolve, 10));
    assert.notEqual(replies.get(sent)?.code, 'LOG_OWNER_METHOD_REFUSED', `${method} is served by the log owner protocol`);
  }
});
