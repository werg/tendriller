// Real Chromium targets keep signed history and device keys in their dedicated
// Workers' IndexedDB. Home's source session and the blind host run in Node;
// origin transport is real postMessage and the page uses the public owner facade.
import assert from 'node:assert/strict';
import test from 'node:test';
import { readFile } from 'node:fs/promises';
import { build } from 'esbuild';
import { chromium } from '@playwright/test';
import { keyringWorld, until } from '../helpers/keyring-world.mjs';
import { createPhysicalSession } from '../../../collaboration/test/physical-fixture.mjs';
import * as domain from '../../../docs/tutorial/templates/home/domain.mjs';
import { prepareHomeCustody } from '../../../session/home-sharing.mjs';
import { waitFor } from '../../harness/wait-for.mjs';

// Playwright's exposed functions serialize JSON; keep full replay packets as exact base64
// rather than expanding every binary byte into a JSON number on this fixture-only bridge.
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
    const workerBundle=await build({stdin:{resolveDir:process.cwd(),sourcefile:'home-worker-fixture.mjs',contents:`
      import {createApplicationSession,defineApplication,defineCommand,defineQuery} from '@chronolog/peer-session';
      import {openBrowserDevice} from '@chronolog/peer-session/worker';
      import {createAdmission,openPageGenesis} from './session/admission.mjs';
      import {serveBrowserOwner} from './session/worker.mjs';
      let nextId=0;
      const pending=new Map();
      self.addEventListener('message',({data})=>{
        if(data?.type!=='home-fixture:host-result')return;
        const request=pending.get(data.id);if(!request)return;
        pending.delete(data.id);clearTimeout(request.timer);
        if(data.error)request.reject(Object.assign(Error(data.error.message),{code:data.error.code}));else request.resolve(data.value);
      });
      // The old Playwright Window bridge did not transfer AbortSignals either.
      const hostArgs=value=>Array.isArray(value)?value.map(hostArgs):value&&typeof value==='object'&&!(value instanceof Uint8Array)
        ?Object.fromEntries(Object.entries(value).filter(([key])=>key!=='signal').map(([key,item])=>[key,hostArgs(item)])):value;
      const hostCall=(method,args)=>new Promise((resolve,reject)=>{
        const id=++nextId;
        const timer=setTimeout(()=>{pending.delete(id);reject(Error('Fixture host request timed out'));},20000);
        pending.set(id,{resolve,reject,timer});
        self.postMessage({type:'home-fixture:host-call',id,method,args:hostArgs(args)});
      });
      const peers={...Object.fromEntries(['application','enroll','initialize','admissions'].map(name=>[name,(...args)=>hostCall('hostCall',[name,args])])),syncEndpoint:{baseUrl:'https://host.test/_tendril',async fetch(url,init){const r=new Request(url,init);const v=await hostCall('hostFetch',[{url:r.url,method:r.method,headers:[...r.headers],body:r.method==='GET'?null:[...new Uint8Array(await r.arrayBuffer())]}]);return new Response(new Uint8Array(v.body),{status:v.status,headers:v.headers});}}};
      const definition=defineApplication({id:'keyring-test',version:'1',commands:{say:defineCommand({description:'Say',input:{type:'string'},prepare:text=>[{topic:'messages',input:text}]})},queries:{messages:defineQuery({description:'Messages',input:{type:'null'},read:view=>view.readEvents()})}});
      serveBrowserOwner({profileId:'home-qualification',async openSession(){
        const device=await openBrowserDevice({name:'home-qualification',create:true});
        const store=device.store;
        let session,admission;
        try{
          const [genesis,wasmModule]=await Promise.all([
            openPageGenesis({store,identity:device.identity,wrapKey:device.wrapKey,peers,applicationId:'${logId}',create:false}),
            fetch('/quickjs.wasm').then(r=>{if(!r.ok)throw Error('QuickJS fixture asset missing');return r.arrayBuffer();}).then(bytes=>WebAssembly.compile(bytes)),
          ]);
          session=await createApplicationSession({device,definition,genesis:genesis.genesisBytes,casNodes:genesis.casNodes,wasmModule});
          if(genesis.publicOps.length||(genesis.checkpoints?.length??0))await session.mergeFacts({publicOps:genesis.publicOps,encryptedEnvelopes:[],casNodes:[],retentions:[],evidence:genesis.checkpoints??[]});
          admission=createAdmission(session,{peers,wrapKey:device.wrapKey,store,memberIntervalMs:5000,waitingIntervalMs:1000});
          return{session,extensions:{subscribe:admission.extensions.subscribe,async call(name,args){
            if(name==='fixture.refresh'){await admission.refresh();return admission.state;}
            if(name==='fixture.closeAdmission'){admission.close();return;}
            if(name==='fixture.member'){const pk=args[0];return{record:session.member(pk),reader:session.isReader(pk),writer:session.isWriter(pk),administrator:session.isAdministrator(pk)};}
            return admission.extensions.call(name,args);
          }},close(){admission.close();}};
        }catch(error){admission?.close();if(session)await session.close();else await device.close();throw error;}
      }});
    `},bundle:true,write:false,format:'esm',platform:'browser',target:'es2022'});
    const bundle=await build({stdin:{resolveDir:process.cwd(),sourcefile:'home-browser-fixture.mjs',contents:`
      import {openBrowserOwner} from './session/browser.mjs';
      import {requestHomeSharing} from './session/home-sharing.mjs';
      const workerUrl=new URL('/target-worker.mjs',location.href);
      const worker=new Worker(workerUrl,{type:'module'});
      worker.addEventListener('error',event=>{throw Error(event.message);});
      worker.addEventListener('message',async({data})=>{
        if(data?.type!=='home-fixture:host-call')return;
        try{
          if(!['hostCall','hostFetch'].includes(data.method))throw Error('Unknown fixture host method');
          const value=await window[data.method](...data.args);
          worker.postMessage({type:'home-fixture:host-result',id:data.id,value});
        }catch(error){worker.postMessage({type:'home-fixture:host-result',id:data.id,error:{message:error.message,code:error.code}});}
      });
      const attachment=window.attachment=await openBrowserOwner({workerUrl,profileId:'home-qualification',applicationId:'${logId}',retry:false,runtime:{takeWorker:()=>worker}});
      const session=window.session=attachment.session;
      window.admission={state:()=>session.extensions.call('admission.state',[]),refresh:()=>session.extensions.call('fixture.refresh',[]),close:()=>session.extensions.call('fixture.closeAdmission',[])};
      window.member=(pk=session.identity.publicKey)=>session.extensions.call('fixture.member',[pk]);
      document.querySelector('button').onclick=()=>{window.sharingErrors=[];window.sharing=requestHomeSharing(session,'https://home.example/',{onError:e=>window.sharingErrors.push(e.message)});window.sharing.ready.then(()=>document.querySelector('output').value='admitted').catch(e=>document.querySelector('output').value=e.message);};
      window.say=async text=>(await (await session.command('say',text)).materialized()).outcome;
      window.messages=async()=>(await session.readEvents({topics:['message']})).events.map(e=>e.payload);
      window.ready=true;
    `},bundle:true,write:false,format:'esm',platform:'browser',target:'es2022'});
    const homeScript=`
      import {attachHomeSharingResponder} from '/home-sharing.mjs';
      const revive=v=>typeof v?.$bytes==='string'?Uint8Array.from(atob(v.$bytes),c=>c.charCodeAt(0)):Array.isArray(v)?v.map(revive):v&&typeof v==='object'?Object.fromEntries(Object.entries(v).map(([k,x])=>[k,revive(x)])):v;
      const call=async(name,args)=>revive(await window.homeCall(name,args));
      const listeners=new Set();window.homeChanged=()=>{for(const fn of listeners)fn();};
      const session={query:(...args)=>call('query',args),groups:{visibility:(...args)=>call('visibility',args)},observations:{
        share:(...args)=>call('share',args),authorizeDevice:(...args)=>call('authorizeDevice',args),
        async defineExport(...args){const result=await call('defineExport',args);return{materialized:async()=>result};},
      },extensions:{call:()=>Promise.resolve({logId:'${home.logId}'})},onChange(fn){listeners.add(fn);return()=>listeners.delete(fn);}};
      window.responder=attachHomeSharingResponder({session,getPageSecret:()=> '${secret}',isAllowedOrigin:(origin,id)=>origin==='https://child.example'&&id==='${logId}'});window.ready=true;
    `;
    const tabs=[];
    for(const viewport of [{width:1280,height:900},{width:390,height:844}]) {
      const context=await browser.newContext({viewport}); contexts.push(context);
      let offline=false;
      await context.exposeFunction('hostCall',async(name,args)=>{if(offline)throw Error('Host offline');return peers[name](...args);});
      await context.exposeFunction('hostFetch',async request=>{if(offline)throw Error('Host offline');const response=await peers.syncEndpoint.fetch(request.url,{method:request.method,headers:request.headers,...(request.body?{body:new Uint8Array(request.body)}:{})});return{status:response.status,headers:[...response.headers],body:[...new Uint8Array(await response.arrayBuffer())]};});
      await context.exposeFunction('homeCall',async(name,args)=>{
        if(name==='query')return wire(await home.query(...args));
        if(name==='visibility')return wire(await home.groups.visibility(...args));
        if(name==='share')return wire(await home.observations.share(...args));
        if(name==='authorizeDevice'){
          // A live ApplicationOperation owns a cyclic session graph. The responder
          // needs only the public grant identity and obtains its packet via share.
          const {source,generation}=await home.observations.authorizeDevice(...args);
          return{source,generation};
        }
        if(name==='defineExport'){
          const operation=await home.observations.defineExport(...args);
          // Preserve prepareHomeCustody's real acceptance check across the JSON bridge.
          return wire(await operation.materialized());
        }
        throw Error('Unknown Home fixture method: '+name);
      });
      await context.route('https://*.example/**',async route=>{
        const u=new URL(route.request().url());
        if(u.pathname==='/quickjs.wasm')return route.fulfill({contentType:'application/wasm',body:await readFile(new URL('../../../node_modules/@jitl/quickjs-ng-wasmfile-release-sync/dist/emscripten-module.wasm',import.meta.url))});
        if(u.pathname==='/home-sharing.mjs')return route.fulfill({contentType:'text/javascript',body:sharing});
        if(u.pathname==='/target.mjs')return route.fulfill({contentType:'text/javascript',body:bundle.outputFiles[0].text});
        if(u.pathname==='/target-worker.mjs')return route.fulfill({contentType:'text/javascript',body:workerBundle.outputFiles[0].text});
        return route.fulfill({contentType:'text/html',body:'<!doctype html><meta name="viewport" content="width=device-width"><button>Authorize with Home</button><output></output><script type="module">'+(u.origin==='https://home.example'?homeScript:'import "/target.mjs";')+'</script>'});
      });
      const page=await context.newPage();
      const errors=[];page.on('pageerror',error=>errors.push(error.message));
      await page.goto('https://child.example/');await page.waitForFunction(()=>window.ready).catch(error=>{throw Error(error.message+' '+errors.join('; '));});
      console.log('Home browser ready',viewport.width);
      const [popup]=await Promise.all([page.waitForEvent('popup'),page.getByRole('button').click()]);
      popup.on('pageerror',error=>errors.push(error.message));
      await page.waitForFunction(()=>document.querySelector('output').value==='admitted',null,{timeout:60_000}).catch(async error=>{throw Error(error.message+' '+errors.join('; ')+' '+await page.evaluate(()=>document.querySelector('output').value+' '+JSON.stringify(window.sharingErrors)));});
      console.log('Home browser admitted',viewport.width);
      assert.equal(await page.evaluate(async()=>(await window.member()).administrator),true);
      assert.equal(await page.evaluate(async()=>(await window.admission.state()).passkeyUnlock),false);
      assert.equal(await page.evaluate(()=>window.say('browser-'+innerWidth)),'accepted');
      await page.evaluate(()=>window.admission.refresh());
      tabs.push({page,popup,setOffline:v=>{offline=v;},errors});
    }
    stop=home.onChange(()=>{for(const {popup} of tabs)if(!popup.isClosed())void popup.evaluate(()=>window.homeChanged?.()).catch(()=>{});});
    // Both targets consume genuine independent facts via the host, without a native agent.
    for(const {page}of tabs)await page.evaluate(()=>window.admission.refresh());
    for(const {page}of tabs)await waitFor(()=>page.evaluate(async()=> (await window.messages()).length===2),'both browsers receive the two admitted messages',30_000);
    const first=tabs[0];await first.popup.close();first.setOffline(true);
    await first.page.evaluate(()=>window.admission.close());
    assert.equal(await first.page.evaluate(()=>window.say('offline durable')),'accepted');
    await first.page.evaluate(async()=>{window.sharing?.close();await window.attachment.detach();});
    await first.page.reload();await first.page.waitForFunction(()=>window.ready);
    await waitFor(()=>first.page.evaluate(async()=>(await window.member()).writer),'offline reopen retains writer authority',30_000).catch(error=>{throw Error(error.message+' '+first.errors.join('; '));});
    assert.ok((await first.page.evaluate(()=>window.messages())).includes('offline durable'),'IndexedDB restores encrypted offline write');
    console.log('Home offline IndexedDB reopen verified');
    assert.equal(await first.page.evaluate(()=>window.say('offline after reload')),'accepted');
    first.setOffline(false);await first.page.evaluate(()=>window.admission.refresh());
    await tabs[1].page.evaluate(()=>window.admission.refresh());
    await waitFor(()=>tabs[1].page.evaluate(async()=> (await window.messages()).includes('offline after reload')),'the second browser receives the retained offline message',30_000);
    // Changing Home's recovery tuple retires the old keyring. The second browser
    // receives it cross-origin; the first has no Home window and learns via host facts.
    const sourceBefore=(await home.query('$keys',{kind:'currentEpoch',group:custody.group})).value;
    const rotation=await home.rotateEpoch({group:custody.group,newEpochKey:crypto.getRandomValues(new Uint8Array(32))});
    assert.equal((await rotation.operation.materialized()).outcome,'accepted','the source accepts the custody rotation');
    const sourceAfter=(await home.query('$keys',{kind:'currentEpoch',group:custody.group})).value;
    assert.equal(sourceAfter.group,custody.group);
    assert.equal(sourceAfter.epoch,rotation.epoch);
    assert.ok(sourceAfter.epoch>sourceBefore.epoch,'the source custody epoch actually advances');
    assert.notEqual(sourceAfter.keyCommitment,sourceBefore.keyCommitment,'the source publishes a new custody key commitment');
    await waitFor(()=>tabs[1].page.evaluate(async pk=>!(await window.member(pk)).reader,keyring),'the second browser retires expired custody',60_000);
    await tabs[1].page.evaluate(()=>window.admission.refresh());
    await first.page.evaluate(()=>window.admission.refresh());
    await waitFor(()=>first.page.evaluate(async pk=>!(await window.member(pk)).reader,keyring),'the first browser learns expired custody through the host',30_000);
    await waitFor(()=>first.page.evaluate(async()=>(await window.member()).administrator),'the browser retains its independently verified administrator grant',60_000);
    const expired=await first.page.evaluate(()=>window.session.keysNeedsRotation());
    assert.equal(expired.needsRotation,true);
    assert.ok(expired.staleMembers.includes(keyring));
    assert.equal(await first.page.evaluate(()=>window.say('after custody revocation')),'accepted');
    const held=await first.page.evaluate(async pk=>(await window.session.query('$keys',{member:pk})).value,keyring);
    assert.ok(!Object.hasOwn(held.memberEpochs,String(held.currentEpoch)),'retired custodian receives no fresh epoch');
    await first.page.evaluate(()=>window.admission.refresh());
    const revoked=await first.page.evaluate(async()=>({key:window.session.identity.publicKey,generation:(await window.member()).record.observation.expected.generation}));
    const revocation=await home.observations.revokeDevice(revoked.generation);
    assert.equal((await revocation.materialized()).outcome,'accepted','the source accepts the device revocation');
    assert.equal((await home.query('$devices',{generation:revoked.generation})).value,null,'the source grant is actually revoked');
    await waitFor(()=>tabs[1].page.evaluate(async pk=>!(await window.member(pk)).reader,revoked.key),'the second browser learns the device revocation',60_000);
    await tabs[1].page.evaluate(()=>window.admission.refresh());
    await first.page.evaluate(()=>window.admission.refresh());
    await waitFor(()=>first.page.evaluate(async()=>(await window.admission.state()).phase==='removed'),'the revoked browser reports removal',30_000);
    assert.equal(await first.page.evaluate(async()=>(await window.member()).writer),false,'source revocation retracts effective writer rights');
    assert.ok(await first.page.evaluate(async()=>(await window.admission.state()).notices.some(n=>n.kind==='removed'&&n.self)),'retained inactive row produces removal notice');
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
