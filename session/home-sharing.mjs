import { createEvidenceExchange, hydrateObservation, withObservationEvidence } from './evidence-exchange.mjs';
// Cross-origin delivery of verified group receive bridges. Keys stay in their owner Workers.
const CHANNEL = 'tendriller-sharing/v1';
const epochChanged = error => (error?.code ?? error?.message ?? error) === 'RECEIVE_BRIDGE_EPOCH_CHANGED';
const HEX = /^[0-9a-f]{64}$/u;
const SIGNING_KEY = /^[0-9a-f]{3904}$/u, WRAP_KEY = /^[0-9a-f]{2368}$/u;
const hex = bytes => Array.from(bytes, b => b.toString(16).padStart(2, '0')).join('');
const secureOrigin = raw => {
  const u = new URL(raw);
  if (u.protocol !== 'https:' && !(u.protocol === 'http:' && ['localhost', '127.0.0.1'].includes(u.hostname))) throw new Error('Secure Home origin required.');
  return u.origin;
};

const recipientProjection = sourceGroup => sourceGroup === 'recovery'
  ? {kind:'query',topic:'$admission',input:{kind:'recoveryRecipient'}}
  : {kind:'query',topic:'$keys',input:{kind:'currentEpoch',group:sourceGroup}};

/** Public epoch evidence; the source group secret and recipient private key never leave the Worker. */
export async function prepareHomeBridge(session, target) {
  if(!HEX.test(target))throw new Error('Target log required.');
  const visibility=await session.groups.visibility('homeAccess');
  if(!visibility?.canRead || visibility.everyone || !HEX.test(visibility.group??''))throw new Error('Private Home access group required.');
  const kit = (await session.query('$admission', {kind:'recoveryRecipient'}))?.value;
  const sourceGroup = kit?.enrollment ? 'recovery' : visibility.group;
  const packet = await session.observations.prepare(recipientProjection(sourceGroup));
  const recipient = packet.certificate.result?.value;
  const valid = sourceGroup === 'recovery' ? recipient?.enrollment === kit.enrollment : recipient?.group === sourceGroup && recipient.rotateOnRemove === true;
  if (!valid || !WRAP_KEY.test(recipient?.recipientKey ?? '')) {
    if (packet.transfer) await session.observations.releasePrepared(packet.transfer);
    throw new Error('The Home recipient changed. Open Home and link this page again.');
  }
  return {source:packet.certificate.source,sourceGroup,packet};
}

export function attachHomeSharingResponder({session,getPageBridge,isAllowedOrigin,requestDeviceAuthorization,unlockRecoveryInbox,targetWindow=globalThis}) {
  const peers=new Map();let closed=false,sending=false,again=false,sourceRevision=0,retryTimer;
  const post=(peer,payload)=>{if(!closed && !peer.cancelled && !peer.window.closed)peer.window.postMessage({channel:CHANNEL,nonce:peer.nonce,logId:peer.logId,...payload},peer.origin);};
  const forget=(id,peer)=>{peer.cancelled=true;peer.cas.close();peers.delete(id);};
  async function evidence(peer) {
    const packet=peer.cas.retain(await session.authority.prepare({kind:'authorized',generation:peer.generation,publicKey:peer.publicKey,wrapKey:peer.wrapKey,target:peer.logId,capability:'member'}));
    try {
    const sourcePacket=peer.cas.retain(await session.observations.prepare(recipientProjection(peer.sourceGroup)));
    return {packet,sourcePacket};
    } catch(error) {await peer.cas.release(packet);throw error;}
  }
  async function request(event,d) {
    if(!SIGNING_KEY.test(d.device?.publicKey??'') || !WRAP_KEY.test(d.device?.wrapKey??''))return;
    if(!await isAllowedOrigin(event.origin,d.logId) || closed)return;
    const descriptor=await getPageBridge(event.origin,d.logId);
    if(!descriptor || !HEX.test(descriptor.bridgeId??'') || !(descriptor.sourceGroup === 'recovery' || HEX.test(descriptor.sourceGroup??'')))throw new Error('Enable this page’s Home receive bridge first.');
    const key=event.origin+':'+d.nonce,old=peers.get(key);
    if(old) {
      if(old.window!==event.source || old.publicKey!==d.device.publicKey || old.wrapKey!==d.device.wrapKey)return;
      if(!old.pending && !old.delivery)post(old,{type:'bridge-request',id:old.bridgeId});
      return;
    }
    for(const [id,p] of peers)if(p.window.closed || p.window===event.source)forget(id,p);
    if(peers.size>=64)return;
    const peer={window:event.source,origin:event.origin,nonce:d.nonce,logId:d.logId,publicKey:d.device.publicKey,wrapKey:d.device.wrapKey,...descriptor,pending:true};
    peer.cas=createEvidenceExchange({post:payload=>post(peer,payload),readNodes:hashes=>session.observations.readNodes(hashes),releasePrepared:transfer=>session.observations.releasePrepared(transfer)});
    peers.set(key,peer);
    try {
      const candidates=await session.authority.query({kind:'devices',publicKey:peer.publicKey,target:peer.logId});
      let generation=candidates?.find(g=>g.wrapKey===peer.wrapKey && g.capabilities?.includes('member'))?.generation;
      if(!generation && requestDeviceAuthorization){post(peer,{type:'pending'});generation=await requestDeviceAuthorization({origin:peer.origin,logId:peer.logId,publicKey:peer.publicKey,wrapKey:peer.wrapKey,nonce:peer.nonce});}
      if(!HEX.test(generation??'') || await session.authority.query({kind:'authorized',generation,publicKey:peer.publicKey,wrapKey:peer.wrapKey,target:peer.logId,capability:'member'})!==true)
        throw new Error('Approve this device in Home before it can join this page.');
      peer.generation=generation;peer.pending=false;
      post(peer,{type:'bridge-request',id:peer.bridgeId});
    } catch(error) {forget(key,peer);throw error;}
  }
  async function onMessage(event) {
    const d=event.data;
    if(closed || !d || d.channel!==CHANNEL || !HEX.test(d.logId??'') || !/^[0-9a-f]{32}$/u.test(d.nonce??'') || !event.source)return;
    try {
      if(d.type==='request')return await request(event,d);
      const peer=peers.get(event.origin+':'+d.nonce);
      if(!peer || peer.window!==event.source || peer.logId!==d.logId)return;
      if(d.type==='detach'){forget(event.origin+':'+d.nonce,peer);return;}
      if(peer.pending)return;
      if(peer.cas.accept(d))return;
      if(d.type!=='bridge' || peer.delivery)return;
      peer.delivery=(async()=>{
        const revision=sourceRevision;
        const projection=d.capsule?.packet?.certificate?.projection;
        if(projection?.kind!=='query' || projection.topic!=='$keys' || projection.input?.kind!=='receiveBridge' || projection.input.id!==peer.bridgeId)throw new Error('Unexpected receive bridge.');
        const deliver=()=>hydrateObservation(d.capsule.packet,{step:(packet,options)=>session.observations.verifyStep(packet,options),cancelVerification:token=>session.observations.cancelVerification(token),requestNodes:hashes=>peer.cas.requestNodes(hashes),closed:()=>closed || peer.cancelled || peer.window.closed},()=>session.openReceiveBridge({target:peer.logId,capsule:d.capsule,device:{publicKey:peer.publicKey,wrapKey:peer.wrapKey,generation:peer.generation}}));
        let capsule;
        try { capsule = await deliver(); }
        catch (error) {
          if (!String(error?.message).includes('RECEIVE_BRIDGE_RECOVERY_LOCKED') || !unlockRecoveryInbox) throw error;
          post(peer,{type:'pending'});
          if (!await unlockRecoveryInbox()) throw Error('Open Home recovery to unlock this linked page.');
          capsule = await deliver();
        }
        peer.cas.retain(capsule.authority);
        peer.cas.acknowledge(d.capsule.packet);
        post(peer,{type:'admission',capsule,...await evidence(peer)});
        peer.admitted=true;
        if(sourceRevision!==revision)void publish().catch(scheduleRetry);
      })();
      try {await peer.delivery;}finally{peer.delivery=undefined;}
    } catch(error) {
      if(!closed)event.source.postMessage({channel:CHANNEL,type:'error',nonce:d.nonce,logId:d.logId,message:error?.message || 'Home could not verify this device.'},event.origin);
    }
  }
  const listener=event=>{void onMessage(event);};
  targetWindow.addEventListener('message',listener);
  async function publish() {
    again=true;if(sending)return;sending=true;
    try {while(again && !closed){again=false;for(const [id,p]of peers){if(p.window.closed){forget(id,p);continue;}if(!p.pending && p.admitted)post(p,{type:'evidence',...await evidence(p)});}}}
    finally{sending=false;}
  }
  function scheduleRetry(error){
    if(error?.code==='OBSERVATION_INPUTS_REQUIRED'){
      for(const peer of peers.values())if(peer.admitted)post(peer,{type:'error',message:error.message});
      return;
    }
    if(!closed && !retryTimer)retryTimer=setTimeout(()=>{retryTimer=undefined;void publish().catch(scheduleRetry);},1000);
  }
  const stop=session.onChange(()=>{sourceRevision++;void publish().catch(scheduleRetry);});
  const close=()=>{closed=true;stop();clearTimeout(retryTimer);for(const peer of peers.values())peer.cas.close();peers.clear();targetWindow.removeEventListener('message',listener);session.signal?.removeEventListener('abort',close);};
  session.signal?.addEventListener('abort',close,{once:true});
  return {close};
}

/** Opens Home from a gesture; only evidence and recipient-encrypted capsules cross origins. */
export function requestHomeSharing(session,homeUrl,{targetWindow=globalThis,homeWindow,timeoutMs=90000,onError,onState}={}) {
  if(session.signal?.aborted)throw new Error('Home authorization cancelled.');
  const origin=secureOrigin(homeUrl),peer=homeWindow??targetWindow.open(homeUrl,'_blank');
  if(!peer)throw new Error('Allow a Home window to authorize this device.');
  const reportError=error=>{try{onError?.(error);}catch{}};
  const report=state=>{try{onState?.(state);}catch{}};
  const nonce=hex(crypto.getRandomValues(new Uint8Array(16)));let closed=false,stop,cancelReady;
  const cancelled=new Promise((_,reject)=>{cancelReady=reject;});
  const close=()=>{if(closed)return;closed=true;session.signal?.removeEventListener('abort',close);stop?.();cancelReady(new Error('Home authorization cancelled.'));report('closed');};
  session.signal?.addEventListener('abort',close,{once:true});
  report('opening');
  const ready=(async()=>{
    const {logId,publicKey,wrapKey}=await session.extensions.call('admission.sharing.identity',[]);
    if(closed || session.signal?.aborted)throw new Error('Home authorization cancelled.');
    return new Promise((resolve,reject)=>{
      let admitted=false,working=false,retryWork,exporting=false;
      const queue=[];
      const cas=createEvidenceExchange({post:payload=>peer.postMessage({channel:CHANNEL,nonce,logId,...payload},origin),readNodes:hashes=>session.extensions.call('admission.sharing.readNodes',[hashes]),releasePrepared:transfer=>session.extensions.call('admission.sharing.releasePrepared',[transfer])});
      const verifyOptions={step:(value,options)=>session.extensions.call('admission.sharing.verifyStep',[value,options]),cancelVerification:token=>session.extensions.call('admission.sharing.cancelVerification',[token]),requestNodes:hashes=>cas.requestNodes(hashes),closed:()=>closed};
      const cleanup=()=>{try{peer.postMessage({channel:CHANNEL,type:'detach',nonce,logId},origin);}catch{}cas.close();clearInterval(retry);clearTimeout(timer);clearTimeout(retryWork);targetWindow.removeEventListener('message',onMessage);session.signal?.removeEventListener('abort',close);};
      const fail=error=>{if(!admitted){closed=true;cleanup();report('error');reject(error);}else reportError(error);};
      async function receiveQueuedEvidence() {
        // Verification yields to the message loop. Include revocations that arrived while
        // the older admission was being hydrated before asking the Worker to accept it.
        for (;;) {
          const index=queue.findIndex(message=>message.type==='evidence');
          if(index<0)return;
          const evidence=queue[index];
          await withObservationEvidence([evidence.packet,evidence.sourcePacket],verifyOptions,()=>session.extensions.call('admission.sharing.receive',[evidence.packet,evidence.sourcePacket]));
          cas.acknowledge(evidence.packet,evidence.sourcePacket);
          queue.splice(index,1);
        }
      }
      async function drain() {
        if(working || closed)return;working=true;
        try {while(!closed && queue.length){
          // Earlier evidence may already revoke the capsule's grant. Consume it before admission.
          const index=0;
          const d=queue[index];
          try {
            const packets=[...(d.type==='admission' && d.capsule?.authority?[d.capsule.authority]:[]),d.packet,d.sourcePacket];
            await withObservationEvidence(packets,verifyOptions,async()=>{
              if(d.type!=='admission')return session.extensions.call('admission.sharing.receive',[d.packet,d.sourcePacket]);
              await receiveQueuedEvidence();
              if(closed)throw new Error('Home authorization cancelled.');
              return session.extensions.call('admission.sharing.unlock',[{capsule:d.capsule,packet:d.packet,sourcePacket:d.sourcePacket,requestId:nonce}]);
            });
          } catch(error) {
            if(error?.code==='OBSERVATION_INPUTS_REQUIRED'){
              cas.acknowledge(d.packet,d.sourcePacket,d.capsule?.authority);
              queue.splice(index,1);
              if(!admitted){fail(error);break;}
              reportError(error);
              continue;
            }
            if (d.type === 'admission' && epochChanged(error)) {
              cas.acknowledge(d.packet,d.sourcePacket,d.capsule?.authority);
              queue.splice(index,1);
              report('checking');
              request();
              continue;
            }
            reportError(error);retryWork=setTimeout(()=>{retryWork=undefined;void drain();},1000);break;
          }
          cas.acknowledge(d.packet,d.sourcePacket,d.capsule?.authority);
          queue.splice(index,1);
          if(!admitted && d.type==='admission'){admitted=true;clearTimeout(timer);clearInterval(retry);report('ready');resolve({received:true});}
        }}finally{working=false;}
      }
      function onMessage(event) {
        const d=event.data;
        if(closed || event.source!==peer || event.origin!==origin || d?.channel!==CHANNEL || d.nonce!==nonce || d.logId!==logId)return;
        if(cas.accept(d))return;
        if(d.type==='pending'){report('waiting-approval');return;}
        if(d.type==='error'){
          if (epochChanged(d.message)) report('checking');
          else fail(new Error(d.message || 'Home authorization failed.'));
          return;
        }
        if(d.type==='bridge-request' && HEX.test(d.id??'')) {
          if(exporting)return;exporting=true;
          void session.extensions.call('admission.sharing.bridge',[{id:d.id}]).then(async capsule=>{if(closed){if(capsule.packet?.transfer)await session.extensions.call('admission.sharing.releasePrepared',[capsule.packet.transfer]);return;}cas.retain(capsule.packet);peer.postMessage({channel:CHANNEL,type:'bridge',nonce,logId,capsule},origin);}).catch(error=>{
            if (epochChanged(error)) report('checking');
            else fail(error);
          }).finally(()=>{exporting=false;});
          return;
        }
        if(!['admission','evidence'].includes(d.type) || !d.packet || !d.sourcePacket)return;
        const duplicate=JSON.stringify(d);
        if(queue.some(old=>JSON.stringify(old)===duplicate))return;
        if(queue.length>=64){const error=new Error('Home evidence queue exceeded its bound; reconnect to resume verification.');closed=true;cleanup();if(admitted)reportError(error);else reject(error);return;}
        if(!admitted)report('checking');queue.push(d);void drain();
      }
      const request=()=>{if(peer.closed){fail(new Error('HOME_WINDOW_CLOSED'));return;}try{peer.postMessage({channel:CHANNEL,type:'request',logId,device:{publicKey,wrapKey},nonce},origin);}catch{}};
      const retry=setInterval(request,1000),timer=setTimeout(()=>fail(new Error('Home authorization timed out.')),timeoutMs);
      stop=()=>{cleanup();queue.length=0;if(!admitted)reject(new Error('Home authorization cancelled.'));};
      targetWindow.addEventListener('message',onMessage);session.signal?.addEventListener('abort',close,{once:true});request();
    });
  })().catch(error=>{session.signal?.removeEventListener('abort',close);throw error;});
  return {ready:Promise.race([ready,cancelled]),close};
}
