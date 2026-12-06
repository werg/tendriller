// Actual packaged Chronolog in a browser Worker: render, edit, then correct from originals.
import assert from 'node:assert/strict';
import test from 'node:test';
import { readFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { build } from 'esbuild';
import { chromium } from '@playwright/test';

const root = fileURLToPath(new URL('../../../', import.meta.url));
const require = createRequire(import.meta.url);
const workerSource = `
import {createApplicationSession,createApplicationOwner,createLogGenesis,openApplicationDevice} from '@chronolog/peer-session';
import {MemoryBytesStore} from '@chronolog/peer-session/kernel';
import {encodeSnapshotBundle,openSnapshotBundle} from '@chronolog/peer-session/testing';
let source,target,scratch,owner;
self.onmessage=async({data})=>{try{
  if(data.kind==='open'){
    const wasmModule=await WebAssembly.compile(await(await fetch('/quickjs.wasm')).arrayBuffer());
    const a=await openApplicationDevice({store:new MemoryBytesStore(),create:true});
    const b=await openApplicationDevice({store:new MemoryBytesStore(),create:true});
    const gen=await createLogGenesis({creator:{publicKey:a.identity.publicKey,reader:true,writer:true,administrator:true},
      members:[{publicKey:b.identity.publicKey,reader:true,writer:true}],privateLog:false,
      topics:{notes:{module:'chronolog/crdt',export:'lwwMap'}}});
    const open=device=>createApplicationSession({device,genesis:gen.genesisBytes,casNodes:gen.casNodes,wasmModule});
    source=await open(a);target=await open(b);
    const original=await source.command('notes:set',{key:'source',value:7},{authorTimestampMs:2000n});
    const originalResult=await original.materialized();
    if(originalResult.outcome!=='accepted')throw Error('Original note rejected: '+JSON.stringify(originalResult));
    const scratchDevice=await openApplicationDevice({store:new MemoryBytesStore(),create:true,managedSigner:a.identity,managedWrapKey:a.wrapKey});
    scratch=await open(scratchDevice);
    const candidateResult=await(await scratch.command('notes:set',{key:'source',value:999},{authorTimestampMs:2000n})).materialized();
    if(candidateResult.outcome!=='accepted')throw Error('Candidate note rejected: '+JSON.stringify(candidateResult));
    const snapshot=await openSnapshotBundle(await scratch.exportMaterializedSnapshot(),source.logId,false,()=>undefined);
    const cache={...snapshot.cache,frontierOpIds:[original.id],orderOpIds:[],outcomes:[]};
    await target.importMaterializedSnapshot(await encodeSnapshotBundle({logId:source.logId,cache,casNodes:snapshot.casNodes,partitions:snapshot.header.partitions,envelopes:snapshot.header.envelopes,evidence:[],sealer:a.identity}));
    owner=createApplicationOwner(target);owner.attach(data.port);data.port.start();
    self.postMessage({kind:'ready',applicationId:target.applicationId});
  }else if(data.kind==='verify'){
    await target.mergeFacts(await source.exportFacts());
    self.postMessage({kind:'merged'});
  }else if(data.kind==='close'){
    await target.close();await scratch.close();await source.close();self.postMessage({kind:'closed'});
  }
}catch(error){self.postMessage({kind:'error',message:String(error)})}};
`;
const pageSource = `
import {WorkerApplicationSession,createLiveView} from '@chronolog/peer-session/browser';
const worker=new Worker('/worker.mjs',{type:'module'}),channel=new MessageChannel();
const session=new WorkerApplicationSession(channel.port2);channel.port2.start();
worker.onerror=event=>{window.failure=event.message};
worker.onmessage=async({data})=>{try{
  if(data.kind==='error'){window.failure=data.message;return}
  if(data.kind==='ready'){
    await session.initialize({applicationId:data.applicationId});
    window.session=session;
    const live=createLiveView(session,view=>view.query('notes',{query:'get',arguments:{}}));
    live.subscribe(snapshot=>{
      document.querySelector('#notes').textContent=JSON.stringify(snapshot.value);
      document.querySelector('#notes').dataset.basis=snapshot.revision.basis.state;
    });
    await live.ready();window.ready=true;
  }
}catch(error){window.failure=String(error)}};
worker.postMessage({kind:'open',port:channel.port1},[channel.port1]);
document.querySelector('form').onsubmit=async event=>{event.preventDefault();try{
  const operation=await session.command('notes:set',{key:'mine',value:8},{operationId:'browser-edit',authorTimestampMs:3000n});
  document.querySelector('#saved').textContent=operation.stored?'Saved on this device':'';
  document.querySelector('input').value='';
}catch(error){window.failure=String(error)}};
document.querySelector('#verify').onclick=()=>worker.postMessage({kind:'verify'});
`;

test('a browser Worker presents candidate data and durable edits before covered history arrives, then corrects the view', { timeout: 90_000 }, async t => {
  const bundle = contents => build({ stdin: { contents, resolveDir: root, loader: 'js' }, bundle: true, write: false,
    format: 'esm', platform: 'browser', target: 'es2022', external: ['node:*', 'module'], logLevel: 'silent' });
  const [worker, main, wasm] = await Promise.all([bundle(workerSource), bundle(pageSource),
    readFile(new URL('./dist/emscripten-module.wasm', pathToFileURL(require.resolve('@jitl/quickjs-ng-wasmfile-release-sync/package.json'))))]);
  const browser = await chromium.launch({ executablePath: process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH || undefined });
  t.after(() => browser.close());
  const page = await browser.newPage();
  const errors = [];
  page.on('pageerror', error => errors.push(error.message));
  await page.route('https://snapshot.test/**', route => {
    const path = new URL(route.request().url()).pathname;
    const assets = {
      '/worker.mjs': ['text/javascript', worker.outputFiles[0].text],
      '/main.mjs': ['text/javascript', main.outputFiles[0].text],
      '/quickjs.wasm': ['application/wasm', wasm],
      '/': ['text/html', '<!doctype html><meta name="viewport" content="width=device-width"><p id="notes"></p><form><input aria-label="Note"><button>Save</button></form><p id="saved" role="status"></p><button id="verify">Verify history</button><script type="module" src="/main.mjs"></script>'],
    };
    const asset = assets[path];
    return asset ? route.fulfill({ contentType: asset[0], body: asset[1] }) : route.fulfill({ status: 404 });
  });
  await page.goto('https://snapshot.test/');
  await page.waitForFunction(() => window.ready || window.failure, null, { timeout: 60_000 });
  assert.equal(await page.evaluate(() => window.failure), undefined);
  assert.equal(await page.locator('#notes').textContent(), '{"source":999}');
  assert.equal(await page.locator('#notes').getAttribute('data-basis'), 'provisional');
  await page.getByRole('textbox').fill('my edit');
  await page.getByRole('button', { name: 'Save', exact: true }).click();
  await page.waitForFunction(() => document.querySelector('#notes').textContent.includes('"mine":8'));
  assert.deepEqual(JSON.parse(await page.locator('#notes').textContent()), { source: 999, mine: 8 });
  assert.equal(await page.locator('#saved').textContent(), 'Saved on this device');
  assert.equal(await page.getByRole('textbox').inputValue(), '');
  assert.equal(await page.getByRole('textbox').isEnabled(), true);
  const verified = await page.evaluate(async () => (await window.session.query('notes:get', {}, { provisional: false })).value);
  assert.deepEqual(verified, { mine: 8 });
  await page.getByRole('button', { name: 'Verify history' }).click();
  await page.waitForFunction(() => document.querySelector('#notes').dataset.basis === 'replayed');
  assert.deepEqual(JSON.parse(await page.locator('#notes').textContent()), { source: 7, mine: 8 });
  assert.equal(await page.evaluate(() => window.failure), undefined);
  assert.deepEqual(errors, []);
});
