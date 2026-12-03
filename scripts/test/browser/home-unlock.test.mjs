// Real Chromium targets keep signed history and device keys in IndexedDB. Home's
// source session and the blind host run in Node; origin transport is real postMessage.
import assert from 'node:assert/strict';
import test from 'node:test';
import { readFile } from 'node:fs/promises';
import { build } from 'esbuild';
import { chromium } from '@playwright/test';
import { keyringWorld, until } from '../helpers/keyring-world.mjs';
import { createPhysicalSession } from '../../../collaboration/test/physical-fixture.mjs';
import * as domain from '../../../docs/tutorial/templates/home/domain.mjs';
import { prepareHomeCustody } from '../../../session/home-sharing.mjs';

// Playwright bindings use JSON, while real Worker/postMessage transport clones binary bytes.
// Base64 keeps that fixture-only bridge bounded without expanding each witness byte into a
// separate JSON number. The browser restores the exact signed bytes before verification.
const wire = value => value instanceof Uint8Array ? { $bytes: Buffer.from(value).toString('base64') } : Array.isArray(value) ? value.map(wire)
  : value && typeof value === 'object' ? Object.fromEntries(Object.entries(value).map(([k,v])=>[k,wire(v)])) : value;

test('Home verifies desktop and phone browsers; admitted offline reload, peer evidence convergence and expired custody', { timeout: 180_000 }, async () => {
  const browser = await chromium.launch({ executablePath: process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH || undefined });
  const w = await keyringWorld();
  const home = await createPhysicalSession({definition:domain.definition,imports:{'app/home':domain.imports['app/home']},topics:{home:domain.topics.home}});
  const contexts=[]; let stop=()=>{};
  try {
    await home.groups.create({topics:{homeRecovery:domain.topics.homeRecovery},imports:{'app/home-recovery':domain.imports['app/home-recovery']},memberPolicy:{members:['owner']},members:[home.identity.publicKey]});
    const owner=await w.participant();
    await until(()=>owner.admission.state.keyringEnroll,'owner can enroll');
    const logId=owner.session.logId;
    const secret=Buffer.from(crypto.getRandomValues(new Uint8Array(32))).toString('hex');
    const custody=await prepareHomeCustody(home,logId);
    const {keyring}=await owner.admission.call('admission.keyring.enroll',secret,{scope:'home',custody});
    await owner.admission.call('admission.sharing.configure',{source:home.logId});
    await owner.admission.refresh();
    await owner.close();
    const peers=w.host.client({account:{accountId:'acct_owner',email:'owner@example.test'}});
    const sharing=await readFile(new URL('../../../session/home-sharing.mjs',import.meta.url),'utf8');
    const bundle=await build({stdin:{resolveDir:process.cwd(),sourcefile:'home-browser-fixture.mjs',contents:`
      import {openApplicationDevice,createApplicationSession,defineApplication,defineCommand,defineQuery} from '@chronolog/peer-session';
      import {createAdmission,openPageGenesis} from './session/admission.mjs';
      import {requestHomeSharing} from './session/home-sharing.mjs';
      const encodeBytes=buffer=>{const bytes=new Uint8Array(buffer);let binary='';for(let offset=0;offset<bytes.length;offset+=32768)binary+=String.fromCharCode(...bytes.subarray(offset,offset+32768));return btoa(binary);};
      const decodeBytes=value=>Uint8Array.from(atob(value),c=>c.charCodeAt(0));
      const db=await new Promise((resolve,reject)=>{const r=indexedDB.open('home-qualification',1);r.onupgradeneeded=()=>r.result.createObjectStore('bytes');r.onsuccess=()=>resolve(r.result);r.onerror=()=>reject(r.error);});
      const transaction=(mode,action)=>new Promise((resolve,reject)=>{const tx=db.transaction('bytes',mode);const r=action(tx.objectStore('bytes'));tx.oncomplete=()=>resolve(r.result);tx.onerror=()=>reject(tx.error);tx.onabort=()=>reject(tx.error);});
      const store={async get(k){const b=await transaction('readonly',s=>s.get(k));return b?new Uint8Array(b):null;},async put(k,b){await transaction('readwrite',s=>s.put(b.slice(),k));},async delete(k){await transaction('readwrite',s=>s.delete(k));},async keys(prefix=''){return (await transaction('readonly',s=>s.getAllKeys())).filter(k=>k.startsWith(prefix)).sort();}};
      // The condition and every mutation share one real IDB write transaction,
      // including across the independent browser documents in this test.
      store.conditionalBatch=async(condition,changes,options={})=>{
        if(changes.length>128)throw Error('BYTES_STORE_BATCH_LIMIT');
        const key=condition.key,expected=condition.expected===null?null:condition.expected.slice();
        const captured=changes.map(change=>({key:change.key,value:change.value===null?null:change.value.slice()}));
        if(new Set(captured.map(change=>change.key)).size!==captured.length)throw Error('BYTES_STORE_DUPLICATE_KEY');
        return new Promise((resolve,reject)=>{
          const tx=db.transaction('bytes','readwrite',{durability:options.durability??'relaxed'}),table=tx.objectStore('bytes');
          let written=false;const request=table.get(key);
          request.onsuccess=()=>{
            const current=request.result===undefined?null:new Uint8Array(request.result);
            if(expected===null?current!==null:current===null||current.length!==expected.length||!expected.every((byte,i)=>byte===current[i]))return;
            for(const change of captured)if(change.value===null)table.delete(change.key);else table.put(change.value,change.key);
            written=true;
          };
          tx.oncomplete=()=>resolve(written);tx.onerror=()=>reject(tx.error);tx.onabort=()=>reject(tx.error);
        });
      };
      store.compareAndSwap=(key,expected,next,options)=>store.conditionalBatch({key,expected},[{key,value:next}],options);
      const peers={...Object.fromEntries(['application','enroll','initialize','admissions'].map(name=>[name,(...args)=>window.hostCall(name,args)])),syncEndpoint:{baseUrl:'https://host.test/_tendril',async fetch(url,init){const r=new Request(url,init);const v=await window.hostFetch({url:r.url,method:r.method,headers:[...r.headers],body:r.method==='GET'?null:encodeBytes(await r.arrayBuffer())});return new Response(decodeBytes(v.body),{status:v.status,headers:v.headers});}}};
      const device=await openApplicationDevice({store,create:true});
      const genesis=await openPageGenesis({store,identity:device.identity,wrapKey:device.wrapKey,pqWrapKey:device.pqWrapKey?.publicKey,peers,applicationId:'${logId}',create:false});
      const definition=defineApplication({id:'keyring-test',version:'1',commands:{say:defineCommand({description:'Say',input:{type:'string'},prepare:text=>[{topic:'messages',input:text}]})},queries:{messages:defineQuery({description:'Messages',input:{type:'null'},read:view=>view.readEvents()})}});
      const session=window.session=await createApplicationSession({device,definition,genesis:genesis.genesisBytes,casNodes:genesis.casNodes,publicOps:genesis.publicOps});
      const admission=window.admission=createAdmission(session,{peers,wrapKey:device.wrapKey,store,memberIntervalMs:5000,waitingIntervalMs:1000});
      window.sharingTrace=[];
      const facade={extensions:{async call(name,args){const at=performance.now(),entry={name,started:at};window.sharingTrace.push(entry);try{const result=await admission.call(name,...args);entry.done=performance.now()-at;return result;}catch(error){entry.error=error.message;throw error;}}}};
      document.querySelector('button').onclick=()=>{window.sharingErrors=[];window.sharing=requestHomeSharing(facade,'https://home.example/',{onError:e=>window.sharingErrors.push(e.message)});window.sharing.ready.then(()=>document.querySelector('output').value='admitted').catch(e=>document.querySelector('output').value=e.message);};
      window.say=async text=>(await (await session.command('say',text)).materialized()).outcome;
      window.messages=async()=>(await session.readEvents({topics:['message']})).events.map(e=>e.payload);
      window.ready=true;
    `},bundle:true,write:false,format:'esm',platform:'browser',target:'es2022'});
    const homeScript=`
      import {attachHomeSharingResponder} from '/home-sharing.mjs';
      const revive=v=>typeof v?.$bytes==='string'?Uint8Array.from(atob(v.$bytes),c=>c.charCodeAt(0)):Array.isArray(v)?v.map(revive):v&&typeof v==='object'?Object.fromEntries(Object.entries(v).map(([k,x])=>[k,revive(x)])):v;
      const call=async(name,args)=>revive(await window.homeCall(name,args));
      const listeners=new Set();window.homeChanged=()=>{for(const fn of listeners)fn();};
      const session={query:(...args)=>call('query',args),groups:{visibility:(...args)=>call('visibility',args)},observations:Object.fromEntries(['share','authorizeDevice','defineExport'].map(n=>[n,(...args)=>call(n,args)])),extensions:{call:()=>Promise.resolve({logId:'${home.logId}'})},onChange(fn){listeners.add(fn);return()=>listeners.delete(fn);}};
      window.responder=attachHomeSharingResponder({session,getPageSecret:()=> '${secret}',isAllowedOrigin:(origin,id)=>origin==='https://child.example'&&id==='${logId}'});window.ready=true;
    `;
    const tabs=[];
    for(const viewport of [{width:1280,height:900},{width:390,height:844}]) {
      const context=await browser.newContext({viewport}); contexts.push(context);
      let offline=false;const homeCalls=[];
      await context.exposeFunction('hostCall',async(name,args)=>{if(offline)throw Error('Host offline');return peers[name](...args);});
      await context.exposeFunction('hostFetch',async request=>{if(offline)throw Error('Host offline');const response=await peers.syncEndpoint.fetch(request.url,{method:request.method,headers:request.headers,...(request.body===null?{}:{body:Buffer.from(request.body,'base64')})});return{status:response.status,headers:[...response.headers],body:Buffer.from(await response.arrayBuffer()).toString('base64')};});
      await context.exposeFunction('homeCall',async(name,args)=>{const entry={name,started:Date.now()};homeCalls.push(entry);try{const result=wire(name==='query'?await home.query(...args):name==='visibility'?await home.groups.visibility(...args):await home.observations[name](...args));entry.done=Date.now()-entry.started;return result;}catch(error){entry.error=error.message;throw error;}});
      await context.route('https://*.example/**',async route=>{
        const u=new URL(route.request().url());
        if(u.pathname.endsWith('/emscripten-module.wasm'))return route.fulfill({contentType:'application/wasm',body:await readFile(new URL('../../../node_modules/@jitl/quickjs-ng-wasmfile-release-sync/dist/emscripten-module.wasm',import.meta.url))});
        if(u.pathname==='/home-sharing.mjs')return route.fulfill({contentType:'text/javascript',body:sharing});
        if(u.pathname==='/target.mjs')return route.fulfill({contentType:'text/javascript',body:bundle.outputFiles[0].text});
        return route.fulfill({contentType:'text/html',body:'<!doctype html><meta name="viewport" content="width=device-width"><button>Authorize with Home</button><output></output><script type="module">'+(u.origin==='https://home.example'?homeScript:'import "/target.mjs";')+'</script>'});
      });
      const page=await context.newPage();
      const errors=[];page.on('pageerror',error=>errors.push(error.message));
      await page.goto('https://child.example/');await page.waitForFunction(()=>window.ready).catch(error=>{throw Error(error.message+' '+errors.join('; '));});
      console.log('Home browser ready',viewport.width);
      const [popup]=await Promise.all([page.waitForEvent('popup'),page.getByRole('button').click()]);
      popup.on('pageerror',error=>errors.push(error.message));
      await page.waitForFunction(()=>document.querySelector('output').value==='admitted',null,{timeout:60_000}).catch(async error=>{throw Error(error.message+' '+errors.join('; ')+' '+await page.evaluate(()=>document.querySelector('output').value+' '+JSON.stringify({errors:window.sharingErrors,trace:window.sharingTrace?.slice(-8)}))+' Home calls '+JSON.stringify(homeCalls.slice(-12))+' Previous tabs '+JSON.stringify(await Promise.all(tabs.map(tab=>tab.page.evaluate(()=>({errors:window.sharingErrors,trace:window.sharingTrace?.slice(-12)}))))));});
      console.log('Home browser admitted',viewport.width,await page.evaluate(()=>{
        const identity=window.sharingTrace.find(entry=>entry.name==='admission.sharing.identity'),unlock=window.sharingTrace.find(entry=>entry.name==='admission.sharing.unlock');
        return {deliveryMs:Math.round(unlock.started-identity.started),unlockMs:Math.round(unlock.done)};
      }));
      assert.equal(await page.evaluate(()=>window.session.isAdministrator(window.session.identity.publicKey)),true);
      assert.equal(await page.evaluate(()=>window.admission.state.passkeyUnlock),false);
      assert.equal(await page.evaluate(()=>window.say('browser-'+innerWidth)),'accepted');
      await page.evaluate(()=>window.admission.refresh());
      tabs.push({page,popup,setOffline:v=>{offline=v;},errors,homeCalls});
    }
    stop=home.onChange(()=>{for(const {popup} of tabs)if(!popup.isClosed())void popup.evaluate(()=>window.homeChanged?.()).catch(()=>{});});
    // Both targets consume genuine independent facts via the host, without a native agent.
    for(const {page}of tabs)await page.evaluate(()=>window.admission.refresh());
    for(const {page}of tabs)await page.waitForFunction(async()=> (await window.messages()).length===2);
    const first=tabs[0];await first.popup.close();first.setOffline(true);
    await first.page.evaluate(()=>window.admission.close());
    assert.equal(await first.page.evaluate(()=>window.say('offline durable')),'accepted');
    await first.page.evaluate(async()=>{window.sharing?.close();await window.session.close();});
    await first.page.reload();await first.page.waitForFunction(()=>window.ready);
    await first.page.waitForFunction(()=>window.session.isWriter(window.session.identity.publicKey)).catch(async error=>{throw Error(error.message+' '+await first.page.evaluate(()=>JSON.stringify({status:window.session.status,phase:window.admission.state.phase})));});
    assert.ok((await first.page.evaluate(()=>window.messages())).includes('offline durable'),'IndexedDB restores encrypted offline write');
    console.log('Home offline IndexedDB reopen verified');
    assert.equal(await first.page.evaluate(()=>window.say('offline after reload')),'accepted');
    first.setOffline(false);await first.page.evaluate(()=>window.admission.refresh());
    await tabs[1].page.evaluate(()=>window.admission.refresh());
    await tabs[1].page.waitForFunction(async()=> (await window.messages()).includes('offline after reload'));
    // Changing Home's recovery tuple retires the old keyring. The second browser
    // receives it cross-origin; the first has no Home window and learns via host facts.
    await home.rotateEpoch({group:custody.group,newEpochKey:crypto.getRandomValues(new Uint8Array(32))});
    await tabs[1].page.waitForFunction(pk=>!window.session.isReader(pk),keyring,{timeout:60_000}).catch(async error=>{
      throw Error(error.message+' '+await tabs[1].page.evaluate(()=>JSON.stringify({errors:window.sharingErrors,trace:window.sharingTrace?.slice(-12)}))+' Home calls '+JSON.stringify(tabs[1].homeCalls.slice(-12)));
    });
    await tabs[1].page.evaluate(()=>window.admission.refresh());
    await first.page.evaluate(()=>window.admission.refresh());
    // New Home coverage can temporarily suspend older grants while replay witnesses reconcile.
    await first.page.waitForFunction(pk=>{
      const self=window.session.identity.publicKey;
      return !window.session.isReader(pk)&&window.session.isAdministrator(self)&&window.session.isWriter(self);
    },keyring);
    const expired=await first.page.evaluate(()=>window.session.keysNeedsRotation());
    assert.equal(expired.needsRotation,true);
    assert.ok(expired.staleMembers.includes(keyring));
    const afterRevocation=await first.page.evaluate(()=>window.say('after custody revocation')).catch(async error=>{
      throw Error(error.message+' '+await first.page.evaluate(()=>JSON.stringify({
        administrator:window.session.isAdministrator(window.session.identity.publicKey),writer:window.session.isWriter(window.session.identity.publicKey),
        phase:window.admission.state.phase,member:window.session.member(window.session.identity.publicKey),
      })));
    });
    assert.equal(afterRevocation,'accepted');
    const held=await first.page.evaluate(async pk=>(await window.session.query('$keys',{member:pk})).value,keyring);
    assert.ok(!Object.hasOwn(held.memberEpochs,String(held.currentEpoch)),'retired custodian receives no fresh epoch');
    await first.page.evaluate(()=>window.admission.refresh());
    const revoked=await first.page.evaluate(()=>({key:window.session.identity.publicKey,generation:window.session.member(window.session.identity.publicKey).observation.expected.generation}));
    await home.observations.revokeDevice(revoked.generation);
    await tabs[1].page.waitForFunction(pk=>!window.session.isReader(pk),revoked.key,{timeout:60_000});
    await tabs[1].page.evaluate(()=>window.admission.refresh());
    await first.page.evaluate(()=>window.admission.refresh());
    await first.page.waitForFunction(()=>window.admission.state.phase==='access-unavailable');
    assert.equal(await first.page.evaluate(()=>window.session.isWriter(window.session.identity.publicKey)),false,'source revocation retracts effective writer rights');
    assert.equal(await first.page.evaluate(()=>window.session.isAdministrator(window.session.identity.publicKey)),false,'source revocation retracts effective administrator rights');
    assert.equal(await first.page.evaluate(()=>window.admission.state.canWrite),false,'unavailable source authority cannot enable writing');
    assert.equal(await first.page.evaluate(()=>window.admission.state.selfRemoved),false,'source denial does not prove target-local removal');
    assert.equal(await first.page.evaluate(()=>window.admission.state.notices.some(n=>n.kind==='removed'&&n.self)),false,'source denial does not produce a target removal notice');
    for(const {errors}of tabs)assert.deepEqual(errors,[]);
  }finally{stop();for(const context of contexts)await context.close();await browser.close();await w.close();await home.close();}
});

test('target browser confirms Home enrollment even for a known source; declining an unrelated opener makes no enrollment call', { timeout: 30_000 }, async () => {
  const browser=await chromium.launch({executablePath:process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH || undefined});
  try {
    const context=await browser.newContext(), dialogs=[];
    context.on('page',page=>page.on('dialog',async dialog=>{
      dialogs.push({origin:new URL(page.url()).origin,message:dialog.message()});
      await dialog.dismiss();
    }));
    const unlock=await readFile(new URL('../../../session/home-unlock.mjs',import.meta.url),'utf8');
    const sharing=await readFile(new URL('../../../session/home-sharing.mjs',import.meta.url),'utf8');
    const logId='a'.repeat(64), source='b'.repeat(64);
    await context.route('https://*.example/**',async route=>{
      const u=new URL(route.request().url());
      if(u.pathname==='/home-unlock.mjs')return route.fulfill({contentType:'text/javascript',body:unlock});
      if(u.pathname==='/home-sharing.mjs')return route.fulfill({contentType:'text/javascript',body:sharing});
      const script=u.origin==='https://unrelated.example'?`
        import {attachHomeUnlockResponder} from '/home-unlock.mjs';
        const responder=attachHomeUnlockResponder({getPageSecret:()=>null});
        document.querySelector('button').onclick=()=>responder.enrollPage('https://target.example/',{
          logId:'${logId}',source:'${source}',secret:'${'c'.repeat(64)}',custody:{source:'${source}',packet:{certificate:{}}},timeoutMs:10000,
        }).then(()=>document.querySelector('output').value='enrolled',error=>document.querySelector('output').value=error.message);
      `:`
        import {attachChildHomeUnlock} from '/home-unlock.mjs';
        window.enrollCalls=0;
        attachChildHomeUnlock({extensions:{subscribe:()=>()=>{},async call(name){
          if(name==='admission.state')return {phase:'admitted',administrator:true,logId:'${logId}',observationSources:{'${source}':{}}};
          window.enrollCalls++;throw Error('Declined request must not reach an admission action');
        }}});
      `;
      return route.fulfill({contentType:'text/html',body:'<!doctype html><button>Enroll</button><output></output><script type="module">'+script+'</script>'});
    });
    const attacker=await context.newPage();await attacker.goto('https://unrelated.example/');
    const [target]=await Promise.all([attacker.waitForEvent('popup'),attacker.getByRole('button').click()]);
    await attacker.waitForFunction(()=>document.querySelector('output').value.includes('not approved'));
    assert.deepEqual(dialogs.map(d=>d.origin),['https://target.example']);
    assert.match(dialogs[0].message,/https:\/\/unrelated\.example/);
    assert.equal(await target.evaluate(()=>window.enrollCalls),0);
    assert.equal(new URL(target.url()).hash,'');
  }finally{await browser.close();}
});
