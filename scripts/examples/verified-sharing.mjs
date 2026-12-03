// Run with Node 22.15+: node scripts/examples/verified-sharing.mjs
// Uses only the pinned public package. No host, signer-attested state, or private imports.
import assert from 'node:assert/strict';
import {
  MemoryBytesStore, createApplicationSession, createLogGenesis, openApplicationDevice,
} from '@chronolog/peer-session';

const sessions = new Set();
const ownedValue = `export default {
  reduce(state, tx, ctx) {
    return ctx.can('administrator') ? {ok:true,state:tx.payload} : {ok:false,code:'administrator_required'};
  },
  query(state, input) { return input?.kind === 'summary' ? state : null; }
}`;
const homeView = `export default {
  reduce(state, tx, ctx) {
    const grant = ctx.query('$observations', {name:'device-authority'});
    if (!ctx.can('writer') || grant?.status !== 'verified' || grant.result?.value !== true)
      return {ok:false,code:'authority_required'};
    return {ok:true,state:tx.payload};
  },
  query(state, input, ctx) {
    return {note:state,project:ctx.query('$observations',{name:'project'})};
  }
}`;

async function open(created, device) {
  const session = await createApplicationSession({device, genesis:created.genesisBytes, casNodes:created.casNodes});
  sessions.add(session);
  return session;
}
async function create(topic, module, initialState) {
  const store = new MemoryBytesStore();
  const device = await openApplicationDevice({store,create:true});
  const created = await createLogGenesis({privateLog:false,
    creator:{publicKey:device.identity.publicKey,wrapKey:device.wrapKey.publicKey,reader:true,writer:true,administrator:true},
    imports:{example:module}, topics:{[topic]:{module:'example',initialState}},
  });
  return {created, store, session:await open(created,device)};
}
async function accepted(operation) {
  assert.equal((await (await operation).materialized()).outcome,'accepted');
}

try {
  const authority = await create('$registry',ownedValue,{active:true});
  const project = await create('$project',ownedValue,{milestones:[{title:'First shared release',done:false}]});
  const home = await create('overview',homeView,null);
  const grant = {kind:'json-path',topic:'$registry',path:['active']};
  const summary = {kind:'query',topic:'$project',input:{kind:'summary'}};
  for (const [producer,name,projection] of [[authority,'device-authority',grant],[project,'project',summary]]) {
    await accepted(producer.session.observations.defineExport({name,projection,recipients:[home.session.logId],disclosure:'full-replay'}));
    await accepted(home.session.observations.connect({name,source:producer.session.logId,projection,exportName:name}));
  }
  const packets = await Promise.all([
    authority.session.observations.share('device-authority',home.session.logId),
    project.session.observations.share('project',home.session.logId),
  ]);
  await authority.session.close();
  await project.session.close();
  // Verification needs the retained signed closure, not a live producer.
  for (const packet of packets) await home.session.observations.receive(packet);
  await accepted(home.session.submit({updates:[{topic:'overview',input:'Provisional note'}],awaitMaterialized:true}));
  assert.equal((await home.session.query('overview')).value.project.result.value.milestones[0].done,false);
  console.log('Both producers offline: Home independently verifies the authority and project summary.');

  const replica = await open(home.created,await openApplicationDevice({store:new MemoryBytesStore(),create:true}));
  await replica.mergeFacts(await home.session.exportFacts());
  assert.equal((await replica.query('overview')).value.note,'Provisional note');

  authority.session = await open(authority.created,await openApplicationDevice({store:authority.store}));
  await accepted(authority.session.submit({updates:[{topic:'$registry',input:{active:false}}],awaitMaterialized:true}));
  await home.session.observations.receive(await authority.session.observations.share('device-authority',home.session.logId));
  await replica.mergeFacts(await home.session.exportFacts());
  assert.equal((await home.session.query('overview')).value.note,null);
  assert.equal((await replica.query('overview')).value.note,null);
  // Redelivery cannot erase knowledge of the revocation.
  await replica.observations.receive(packets[0]);
  assert.equal((await replica.query('overview')).value.note,null);
  assert.equal((await replica.query('overview')).value.project.status,'verified');
  assert.equal(replica.revision().digest,home.session.revision().digest);
  console.log('Later authority evidence retracts the dependent note on both peers; the project summary remains verified.');
  console.log('An old valid packet cannot restore the retired permission.');
} finally {
  await Promise.allSettled([...sessions].map(session=>session.close()));
}
