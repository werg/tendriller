// Real Chromium targets keep signed history and device keys in IndexedDB. Home's
// source session and the blind host run in Node; origin transport is real postMessage.
import assert from 'node:assert/strict';
import { authorizeHomeDevice, revokeHomeDevice } from '../helpers/native-home.mjs';
import test from 'node:test';
import { readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { build } from 'esbuild';
import { chromium } from '@playwright/test';
import { keyringWorld, until } from '../helpers/keyring-world.mjs';
import { createPhysicalSession } from '../../../collaboration/test/physical-fixture.mjs';
import * as domain from '../../../docs/tutorial/templates/home/domain.mjs';
import { prepareHomeBridge } from '../../../session/home-sharing.mjs';

const browserModule = async relative => (await build({entryPoints:[fileURLToPath(new URL(relative,import.meta.url))],bundle:true,write:false,format:'esm',platform:'browser',target:'es2022'})).outputFiles[0].text;

const wire = value => value instanceof Uint8Array ? { $bytes: Buffer.from(value).toString('base64') } : Array.isArray(value) ? value.map(wire)
  : value && typeof value === 'object' ? Object.fromEntries(Object.entries(value).map(([k,v])=>[k,wire(v)])) : value;
const revive = value => typeof value?.$bytes === 'string' ? new Uint8Array(Buffer.from(value.$bytes,'base64'))
  : Array.isArray(value) ? value.map(revive)
  : value && typeof value === 'object' ? Object.fromEntries(Object.entries(value).map(([k,v])=>[k,revive(v)])) : value;
// Playwright validates exposed values recursively. Carry bytes as one bounded
// base64 string across this test-only RPC, then revive the original binary data.
// Real origin-to-origin evidence still travels as Uint8Array through postMessage.
const browserBinary = `
  const encodeBytes=bytes=>{let text='';for(let i=0;i<bytes.length;i+=32768)text+=String.fromCharCode(...bytes.subarray(i,i+32768));return btoa(text);};
  const decodeBytes=text=>Uint8Array.from(atob(text),character=>character.charCodeAt(0));
  const wire=value=>value instanceof Uint8Array?{$bytes:encodeBytes(value)}:Array.isArray(value)?value.map(wire):value&&typeof value==='object'?Object.fromEntries(Object.entries(value).map(([key,item])=>[key,wire(item)])):value;
  const revive=value=>typeof value?.$bytes==='string'?decodeBytes(value.$bytes):Array.isArray(value)?value.map(revive):value&&typeof value==='object'?Object.fromEntries(Object.entries(value).map(([key,item])=>[key,revive(item)])):value;
`;


test('Home verifies desktop and phone browsers; admitted offline reload, peer evidence convergence and revoked receive bridges', { timeout: 180_000 }, async () => {
  const browser = await chromium.launch({ executablePath: process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH || undefined });
  const w = await keyringWorld();
  const home = await createPhysicalSession({authorityPolicy:true,definition:domain.definition,imports:{'app/home':domain.imports['app/home']},topics:{home:domain.topics.home}});
  const contexts=[]; let stop=()=>{};
  try {
    await home.groups.create({topics:{homeAccess:domain.topics.homeAccess},imports:{'app/home-access':domain.imports['app/home-access']},memberPolicy:{members:['owner'],agents:false},members:[home.identity.publicKey]});
    const owner=await w.participant();
    await until(()=>owner.admission.state.keyringEnroll,'owner can enroll');
    const logId=owner.session.logId;
    const bridge=await prepareHomeBridge(home,logId),bridgeId='ee'.repeat(32);
    await owner.admission.call('admission.sharing.enroll',{id:bridgeId,...bridge});
    const bridgeLabel=bridge.packet.certificate.result.value.mailboxVerifyKey;
    await owner.admission.refresh();
    await owner.close();
    const peers=w.host.client({account:{accountId:'acct_owner',email:'owner@example.test'}});
    const sharing=await browserModule('../../../session/home-sharing.mjs');
    const bundle=await build({stdin:{resolveDir:process.cwd(),sourcefile:'home-browser-fixture.mjs',contents:`
      import {openApplicationDevice,createApplicationSession,defineApplication,defineCommand,defineQuery} from '@chronolog/peer-session';
      import {createAdmission,openPageGenesis} from './session/admission.mjs';
      import {requestHomeSharing} from './session/home-sharing.mjs';
      ${browserBinary}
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
      const peers={...Object.fromEntries(['application','enroll','initialize','admissions'].map(name=>[name,(...args)=>window.hostCall(name,args)])),syncEndpoint:{baseUrl:'https://host.test/_tendril',async fetch(url,init){const r=new Request(url,init);const v=await window.hostFetch({url:r.url,method:r.method,headers:[...r.headers],body:r.method==='GET'?null:encodeBytes(new Uint8Array(await r.arrayBuffer()))});return new Response(decodeBytes(v.body),{status:v.status,headers:v.headers});}}};
      const device=await openApplicationDevice({store,create:true});
      const genesis=await openPageGenesis({store,identity:device.identity,wrapKey:device.wrapKey,peers,applicationId:'${logId}',create:false});
      const definition=defineApplication({id:'keyring-test',version:'1',commands:{say:defineCommand({description:'Say',input:{type:'string'},topic:'messages',command:'say'})},queries:{messages:defineQuery({description:'Messages',input:{type:'null'},topic:'messages',query:'messages'})}});
      const session=window.session=await createApplicationSession({device,definition,genesis:genesis.genesisBytes,casNodes:genesis.casNodes,sqliteWasmLoader:()=>WebAssembly.compileStreaming(fetch('/sqlite-cas.wasm'))});
      await session.mergeFacts({publicOps:genesis.publicOps,evidence:genesis.checkpoints ?? [],encryptedEnvelopes:[],casNodes:[],retentions:[]});
      const admission=window.admission=createAdmission(session,{peers,wrapKey:device.wrapKey,store,memberIntervalMs:5000,waitingIntervalMs:1000});
      const facade={extensions:{call:async(name,args)=>{
        try { return await admission.call(name,...args); }
        catch(error) { window.sharingErrors?.push(name+' '+error.message); throw error; }
      }}};
      document.querySelector('button').onclick=()=>{window.sharingErrors=[];window.sharing=requestHomeSharing(facade,'https://home.example/',{onError:e=>window.sharingErrors.push(e.message)});window.sharing.ready.then(()=>document.querySelector('output').value='admitted').catch(e=>document.querySelector('output').value=e.message);};
      window.say=async text=>(await (await session.command('say',text)).materialized()).outcome;
      window.messages=async()=>(await session.readEvents({topics:['message']})).events.map(e=>e.payload);
      window.ready=true;
    `},bundle:true,write:false,format:'esm',platform:'browser',target:'es2022'});
    const homeScript=`
      import {attachHomeSharingResponder} from '/home-sharing.mjs';
      ${browserBinary}
      const call=async(name,args)=>revive(await window.homeCall(name,wire(args)));
      const listeners=new Set();window.homeChanged=()=>{for(const fn of listeners)fn();};
      const session={query:(...args)=>call('query',args),groups:{visibility:(...args)=>call('visibility',args)},observations:Object.fromEntries(['prepare','readNodes','verifyStep','cancelVerification','releasePrepared'].map(n=>[n,(...args)=>call(n,args)])),authority:{query:(...args)=>call('authority.query',args),prepare:(...args)=>call('authority.prepare',args)},openReceiveBridge:(...args)=>call('openReceiveBridge',args),extensions:{call:()=>Promise.resolve({logId:'${home.logId}'})},onChange(fn){listeners.add(fn);return()=>listeners.delete(fn);}};
      window.responder=attachHomeSharingResponder({session,getPageBridge:()=>({bridgeId:'${bridgeId}',sourceGroup:'${bridge.sourceGroup}'}),async requestDeviceAuthorization(request){if(!confirm('Approve this device for '+request.origin+'?'))return null;return call('approveDevice',[request]);},isAllowedOrigin:(origin,id)=>origin==='https://child.example'&&id==='${logId}'});window.ready=true;
    `;
    const tabs=[];
    for(const viewport of [{width:1280,height:900},{width:390,height:844}]) {
      const context=await browser.newContext({viewport}); contexts.push(context);
      context.on('page',page=>page.on('dialog',dialog=>dialog.accept()));
      let offline=false;
      await context.exposeFunction('hostCall',async(name,args)=>{if(offline)throw Error('Host offline');return peers[name](...args);});
      await context.exposeFunction('hostFetch',async request=>{if(offline)throw Error('Host offline');const response=await peers.syncEndpoint.fetch(request.url,{method:request.method,headers:request.headers,...(request.body?{body:Buffer.from(request.body,'base64')}:{})});return{status:response.status,headers:[...response.headers],body:Buffer.from(await response.arrayBuffer()).toString('base64')};});
      await context.exposeFunction('homeCall',async(name,args)=>{
        args=revive(args);
        if(name==='approveDevice'){const request=args[0];return (await authorizeHomeDevice(home,{target:request.logId,publicKey:request.publicKey,wrapKey:request.wrapKey})).generation;}
        if(name==='openReceiveBridge')return wire(await home.openReceiveBridge(...args));
        if(name.startsWith('authority.'))return wire(await home.authority[name.slice(10)](...args));
        return wire(name==='query'?await home.query(...args):name==='visibility'?await home.groups.visibility(...args):await home.observations[name](...args));
      });
      await context.route('https://*.example/**',async route=>{
        const u=new URL(route.request().url());
        if(u.pathname.endsWith('/emscripten-module.wasm'))return route.fulfill({contentType:'application/wasm',body:await readFile(new URL('../../../node_modules/@jitl/quickjs-ng-wasmfile-release-sync/dist/emscripten-module.wasm',import.meta.url))});
        if(u.pathname==='/sqlite-cas.wasm')return route.fulfill({contentType:'application/wasm',body:await readFile(new URL('../../../node_modules/@chronolog/peer-session/wasm/sqlite-cas.wasm',import.meta.url))});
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
      // Poll from the test owner: the target is behind its Home popup, where Chromium
      // may suspend renderer timers even after the UI has already become admitted.
      await until(()=>page.evaluate(()=>document.querySelector('output').value==='admitted'),'Home authorization UI',60_000).catch(async error=>{throw Error(error.message+' '+errors.join('; ')+' '+await page.evaluate(()=>document.querySelector('output').value+' '+JSON.stringify(window.sharingErrors)));});
      console.log('Home browser admitted',viewport.width);
      assert.equal(await page.evaluate(()=>window.session.isAdministrator(window.session.identity.publicKey)),true);
      assert.equal(await page.evaluate(()=>window.admission.state.passkeyUnlock),false);
      assert.equal(await page.evaluate(()=>window.say('browser-'+innerWidth)),'accepted');
      await page.evaluate(()=>window.admission.refresh());
      tabs.push({page,popup,setOffline:v=>{offline=v;},errors});
    }
    stop=home.onChange(()=>{for(const {popup} of tabs)if(!popup.isClosed())void popup.evaluate(()=>window.homeChanged?.()).catch(()=>{});});
    // Both targets consume genuine independent facts via the host, without a native agent.
    // Poll async queries in Node: this Playwright build treats an async
    // waitForFunction predicate's Promise as truthy before its value settles.
    for(const {page}of tabs)await page.evaluate(()=>window.admission.refresh());
    for(const {page}of tabs)await until(()=>page.evaluate(async()=> (await window.messages()).length===2),'both browser messages converge');
    const first=tabs[0];await first.popup.close();first.setOffline(true);
    await first.page.evaluate(()=>window.admission.close());
    assert.equal(await first.page.evaluate(()=>window.say('offline durable')),'accepted');
    await first.page.evaluate(async()=>{window.sharing?.close();await window.session.close();});
    await first.page.reload();await first.page.waitForFunction(()=>window.ready);
    await first.page.waitForFunction(()=>window.session.isWriter(window.session.identity.publicKey)).catch(async error=>{throw Error(error.message+' '+await first.page.evaluate(()=>JSON.stringify({status:window.session.status,phase:window.admission.state.phase})));});
    assert.ok((await first.page.evaluate(()=>window.messages())).includes('offline durable'),'IndexedDB restores encrypted offline write');
    console.log('Home offline IndexedDB reopen verified');
    assert.equal(await first.page.evaluate(()=>window.say('offline after reload')),'accepted');
    console.log('Home offline writer reconnecting');
    first.setOffline(false);await first.page.evaluate(()=>window.admission.refresh());
    console.log('Home offline writer refreshed');
    await tabs[1].page.evaluate(()=>window.admission.refresh());
    await until(()=>tabs[1].page.evaluate(async()=> (await window.messages()).includes('offline after reload')),'offline browser writes converge');
    console.log('Home offline writes converged');
    // Changing Home's source epoch retires the old receive bridge. The second browser
    // receives it cross-origin; the first has no Home window and learns via host facts.
    const priorTargetEpoch=await first.page.evaluate(async()=>(await window.session.query('$keys',{kind:'currentEpoch'})).value);
    const priorBridgeHolder=await first.page.evaluate(async label=>(await window.session.query('$keys',{member:label})).value,bridgeLabel);
    assert.ok(Object.hasOwn(priorBridgeHolder.memberEpochs,String(priorTargetEpoch.epoch)),'bridge holds the target key before retirement');
    await home.rotateEpoch({group:bridge.sourceGroup,newEpochKey:crypto.getRandomValues(new Uint8Array(32))});
    console.log('Home source epoch rotated');
    await until(()=>tabs[1].page.evaluate(async label=> (await window.session.keysNeedsRotation()).staleMembers.includes(label),bridgeLabel),'live Home browser observes bridge retirement',60_000);
    await tabs[1].page.evaluate(()=>window.admission.refresh());
    await first.page.evaluate(()=>window.admission.refresh());
    await until(()=>first.page.evaluate(async label=> (await window.session.keysNeedsRotation()).staleMembers.includes(label),bridgeLabel),'offline browser receives bridge retirement through host',60_000);
    await first.page.waitForFunction(()=>window.session.isAdministrator(window.session.identity.publicKey),null,{timeout:60_000,polling:100});
    const expired=await first.page.evaluate(()=>window.session.keysNeedsRotation());
    if(expired.needsRotation)assert.ok(expired.staleMembers.includes(bridgeLabel));
    else {
      const current=await first.page.evaluate(async()=>(await window.session.query('$keys',{kind:'currentEpoch'})).value);
      assert.notEqual(current.keyCommitment,priorTargetEpoch.keyCommitment,'repair must replace the exposed key even when replay reuses an epoch number');
    }
    assert.equal(await first.page.evaluate(()=>window.say('after bridge revocation')),'accepted');
    const held=await first.page.evaluate(async pk=>(await window.session.query('$keys',{member:pk})).value,bridgeLabel);
    assert.ok(!Object.hasOwn(held.memberEpochs,String(held.currentEpoch)),'retired receive bridge receives no fresh epoch');
    await first.page.evaluate(()=>window.admission.refresh());
    const revoked=await first.page.evaluate(()=>({key:window.session.identity.publicKey,generation:window.session.member(window.session.identity.publicKey).observation.projection.query.generation}));
    await revokeHomeDevice(home,revoked.generation);
    console.log('Home device grant revoked');
    await tabs[1].page.waitForFunction(pk=>!window.session.isReader(pk),revoked.key,{timeout:60_000,polling:100});
    await tabs[1].page.evaluate(()=>window.admission.refresh());
    await first.page.evaluate(()=>window.admission.refresh());
    await first.page.waitForFunction(()=>window.admission.state.phase==='removed');
    assert.equal(await first.page.evaluate(()=>window.session.isWriter(window.session.identity.publicKey)),false,'source revocation retracts effective writer rights');
    assert.ok(await first.page.evaluate(()=>window.admission.state.notices.some(n=>n.kind==='removed'&&n.self)),'retained inactive row produces removal notice');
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
    const unlock=await browserModule('../../../session/home-unlock.mjs');
    const logId='a'.repeat(64), source='b'.repeat(64);
    await context.route('https://*.example/**',async route=>{
      const u=new URL(route.request().url());
      if(u.pathname==='/home-unlock.mjs')return route.fulfill({contentType:'text/javascript',body:unlock});
      const script=u.origin==='https://unrelated.example'?`
        import {attachHomeUnlockResponder} from '/home-unlock.mjs';
        const responder=attachHomeUnlockResponder();
        document.querySelector('button').onclick=()=>responder.enrollPage('https://target.example/',{
          logId:'${logId}',id:'${'c'.repeat(64)}',source:'${source}',sourceGroup:'default',packet:{certificate:{source:'${source}'},casNodes:[]},timeoutMs:10000,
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
