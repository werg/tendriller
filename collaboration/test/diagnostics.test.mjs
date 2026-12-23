import test from 'node:test';
import assert from 'node:assert/strict';
import { diagnosePageSession, diagnosticFinding } from '../../session/diagnostics.mjs';
import { fake } from '../../scripts/test/helpers/fake.mjs';

// A page session: `pageStatus` over the page log's `LogApplicationStatus`
/** @typedef {import('../../session/diagnostics.mjs').DiagnosableSession} DiagnosableSession */
/** Status members a case overrides. @typedef {{ phase?: string, canAuthor?: boolean } & Record<string, unknown>} State */
const session = (/** @type {State} */ status = {}) => {
  const members = { applicationId:'a'.repeat(64),identity:{publicKey:'b'.repeat(64)},
  status:{phase:'ready',database:'ready',online:true,pendingOperations:0,lastSyncAtMs:1,syncError:null,canAuthor:true,
    awaitingKeys:false,interruptedFolds:[],hostMissing:false,canRestoreHost:false,connectedPeers:1,extensions:{history:'complete'},...status},
  describe:()=>({id:'definition',version:'1',commands:[{name:'submit',input:{privateExample:'never-report'}}],queries:[{name:'state'}]}),
  query(){throw Error('Diagnostics must not activate data');},
  get authority(){throw Error('Diagnostics must not open another authority reader');},
  get operations(){throw Error('Diagnostics must not read application operations');},
  };
  return /** @type {DiagnosableSession & { endpoint?: unknown, endpoints?: () => Promise<unknown[]> }} */ (fake(members));
};
test('doctor stays protocol-only and redacts unknown endpoint, state and definition payloads',async()=>{
  const value=session({secret:'never-report'});
  value.endpoint={ownerInstanceId:'owner',endpointId:'endpoint',endpointIncarnation:'incarnation',token:'never-report',
    identity:{agentBindingId:'reviewer',credential:'never-report'},context:{runId:'run',viewId:'view',input:'never-report'},capabilities:['queries','diagnostics']};
  value.endpoints=async()=>[value.endpoint];
  const report=await diagnosePageSession(value,{mode:'attach'});
  assert.equal(report.assessment,'ready');assert.equal(report.scope.agentBindingId,'reviewer');assert.equal(report.scope.runId,'run');
  assert.deepEqual(report.definition.commands,['submit']);assert.deepEqual(report.definition.queries,['state']);
  assert.deepEqual(report.findings,[]);
  assert.doesNotMatch(JSON.stringify(report),/never-report|privateExample|credential|token/);
  assert.notEqual(report.endpoints[0],value.endpoint);
});
test('missing keys, a page that stopped reading, a lost host copy and owner loss have distinct actions without inventing a coordinator',async()=>{
  for(const [state,code] of /** @type {[State,string][]} */ ([[{awaitingKeys:true},'KEYS_UNAVAILABLE'],[{syncError:'LOG_GONE: this page was deleted'},'HOST_LOG_GONE'],[{interruptedFolds:[{domain:'app',reason:'missing-content',missing:['c'.repeat(64)],message:'x'}]},'READING_WAITS_FOR_CONTENT'],[{interruptedFolds:[{domain:'app',reason:'host-fault',missing:[],message:'x'}]},'READING_FAILED'],[{hostMissing:true,online:false},'HOST_LOG_MISSING'],[{phase:'closed',canAuthor:false},'OWNER_UNREACHABLE']])){
    const report=await diagnosePageSession(session(state)),finding=report.findings.find(item=>item.code===code);
    assert.ok(finding);assert.equal(finding.scope.applicationId,'a'.repeat(64));assert.equal(finding.scope.publicKey,'b'.repeat(64));
    assert.equal(finding.retrySafe,false);assert.ok(finding.nextAction.length>40);
    assert.equal(report.assessment,state.phase==='closed'?'unavailable':'attention-required');
    assert.equal(report.status.canAuthor,state.canAuthor??true,'a failed read does not revoke local authoring');
  }
  const pending=await diagnosePageSession(session({interruptedFolds:[{domain:'app',reason:'derivation-pending',missing:[],message:'x'}]}));
  assert.deepEqual(pending.findings,[],'a step another device is computing is no fault');
  const report=await diagnosePageSession(session());
  assert.equal(report.assessment,'ready');assert.equal(report.status.canAuthor,true);assert.equal(report.status.online,true);
  assert.doesNotMatch(JSON.stringify(report),/coordinator|generation|recovery/);
});
test('restricted endpoint diagnostics retain the original denial without erasing session observations',async()=>{
  const value=session();value.endpoints=async()=>{throw Object.assign(Error('secret credential'),{code:'ENDPOINT_CAPABILITY_FORBIDDEN'});};
  const report=await diagnosePageSession(value),finding=report.findings.find(item=>item.code==='ENDPOINT_CAPABILITY_FORBIDDEN');
  assert.equal(report.identity.publicKey,'b'.repeat(64));assert.equal(finding.severity,'warning');assert.equal(finding.retrySafe,false);
  assert.match(finding.nextAction,/approved attachment capabilities/);assert.doesNotMatch(JSON.stringify(report),/secret credential/);
});
test('diagnostic error mapping preserves exact codes without exposing arbitrary messages or unsafe retry claims',()=>{
  const result=diagnosticFinding(Object.assign(Error('token=secret'),{code:'SUPERVISOR_BINDING_REVOKED'}),{
    scope:{applicationId:'app',agentBindingId:'binding',token:'secret',operationId:'original'},state:{phase:'closed',message:'secret'}});
  assert.equal(result.code,'SUPERVISOR_BINDING_REVOKED');assert.match(result.nextAction,/new explicitly approved binding/);
  assert.equal(result.retrySafe,false);assert.doesNotMatch(JSON.stringify(result),/secret/);
  assert.equal(diagnosticFinding({code:'OPERATION_UNCERTAIN'}).retrySafe,false);
  assert.match(diagnosticFinding({code:'OPERATION_UNCERTAIN'}).nextAction,/original signer-scoped operation/);
});
test('cancelled diagnostics do not observe a session or convert cancellation into a healthy report',async()=>{
  const signal=AbortSignal.abort(Error('cancelled'));
  await assert.rejects(diagnosePageSession(fake(new Proxy({}, {get(){throw Error('must not observe');}})),{signal}),/cancelled/);
  const controller=new AbortController(),value=session();
  value.endpoints=async()=>{controller.abort(Error('cancelled while observing'));return[];};
  await assert.rejects(diagnosePageSession(value,{signal:controller.signal}),/cancelled while observing/);
});


test('incompatible owner metadata preserves its exact code and directs a composition upgrade without resetting retained state',()=>{
  for(const error of[Error('APPLICATION_WORKER_METADATA_INVALID'),{code:'APPLICATION_WORKER_METADATA_INVALID',message:'token=private'}]){
    const finding=diagnosticFinding(error);
    assert.equal(finding.code,'APPLICATION_WORKER_METADATA_INVALID');assert.equal(finding.retrySafe,false);
    assert.match(finding.nextAction,/mixed package\/owner composition/);assert.match(finding.nextAction,/Preserve the existing device identity, storage and original signed operation references/);
    assert.match(finding.nextAction,/Close old app tabs/);assert.match(finding.nextAction,/update native participants and the signed UI to the same qualified public package composition/);
    assert.match(finding.nextAction,/reopen the retained profile/);assert.match(finding.nextAction,/Do not reset or clear app data/);assert.doesNotMatch(JSON.stringify(finding),/token=private/);
  }
});
test('a failed sync and an unknown catch-up state are notices with plain next actions; the host\'s message stays out',async()=>{
  const report=await diagnosePageSession(session({online:false,syncError:'fetch failed: token=secret',extensions:{history:'unknown'}}));
  assert.equal(report.status.history,'unknown');assert.equal(report.status.syncFailed,true);
  const failed=report.findings.find(item=>item.code==='SYNC_FAILED');
  assert.equal(failed.severity,'warning');assert.equal(failed.retrySafe,true);assert.match(failed.nextAction,/local writes stay saved/);
  assert.equal(report.findings.find(item=>item.code==='HISTORY_UNKNOWN').severity,'info');
  assert.equal(report.assessment,'ready','an unreachable host is a notice, not a failure');
  assert.doesNotMatch(JSON.stringify(report),/token=secret/);
});
test('a dropped members checkpoint is a notice naming no reason; none without one',async()=>{
  const report=await diagnosePageSession(session({online:true,authorityCheckpointWarnings:['AUTHORITY_CHECKPOINT_MISMATCH: registers differ, token=secret']}));
  assert.equal(report.status.checkpointReplaced,true);
  const replaced=report.findings.find(item=>item.code==='AUTHORITY_CHECKPOINT_REPLACED');
  assert.equal(replaced.severity,'warning');assert.match(replaced.nextAction,/nothing was lost/);
  assert.equal(report.assessment,'ready','the device replayed the history: nothing waits');
  assert.doesNotMatch(JSON.stringify(report),/token=secret/);
  const clean=await diagnosePageSession(session({online:true,authorityCheckpointWarnings:[]}));
  assert.equal(clean.status.checkpointReplaced,undefined);
  assert.equal(clean.findings.some(item=>item.code==='AUTHORITY_CHECKPOINT_REPLACED'),false);
});

test('a bare log session, whose public key is bytes, is named by its key in hex', async () => {
  const report = await diagnosePageSession({ applicationId: 'a'.repeat(64), identity: { publicKey: new Uint8Array(32), publicKeyHex: 'c'.repeat(64) }, status: { phase: 'ready' } });
  assert.equal(report.scope.publicKey, 'c'.repeat(64));
});
