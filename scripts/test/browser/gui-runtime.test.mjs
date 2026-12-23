import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { once } from 'node:events';
import { readFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { fileURLToPath } from 'node:url';
import { gunzipSync } from 'node:zlib';
import test from 'node:test';
import { chromium, expect } from '@playwright/test';
import { build } from '../../lib/esbuild.mjs';

// Globals of the page under test, named only inside page.evaluate callbacks.

var screenLine, setTty, start, Views, Widgets;

const desktop = new URL('../../../docs/tutorial/templates/desktop/',import.meta.url);
const desktopAssets = new URL('../../../docs/tutorial/templates/desktop-assets/',import.meta.url);
const helpers = new URL('../../shared/helpers/',desktop);
async function readDesktopAsset(file) {
  try { return await readFile(new URL(file, desktop)); }
  catch { return await readFile(new URL(file, desktopAssets)); }
}
const fifteenAsset = JSON.parse(await readFile(new URL('fifteen.json',desktop),'utf8'));
const fifteenDocument = gunzipSync(Buffer.from(fifteenAsset.data,'base64')).toString('utf8');
const digest = text => createHash('sha256').update(text).digest('hex');
assert.equal(digest(fifteenDocument),fifteenAsset.digest);
const bridge = fifteenDocument.match(/<script>(\(function installDesktopBridge[\s\S]+?\)\(\);)\(function installPuzzleTheme/)?.[1];
assert.ok(bridge,'The fixture uses the same embedded bridge as published Desktop apps');
const notebookDocument = `<!doctype html>
<meta charset="utf-8"><meta http-equiv="Content-Security-Policy" content="default-src 'none'; script-src 'unsafe-inline'">
<textarea aria-label="Notebook"></textarea>
<label><input id="left" type="checkbox">Left panel</label>
<label><input id="right" type="checkbox">Right panel</label>
<script>${bridge}</script>
<script>
  let doc = {content:'quiet sky above',panels:{left:false,right:false}};
  const notebook = document.querySelector('textarea');
  const left = document.querySelector('#left'), right = document.querySelector('#right');
  function draw() { notebook.value=doc.content; left.checked=doc.panels.left; right.checked=doc.panels.right; }
  notebook.oninput = () => { doc.content=notebook.value; chronologDesktop.changed(); };
  left.onchange = () => { doc.panels.left=left.checked; chronologDesktop.changed(); };
  right.onchange = () => { doc.panels.right=right.checked; chronologDesktop.changed(); };
  chronologDesktop.register({label:()=> 'Field Notebook',save:()=>new TextEncoder().encode(JSON.stringify(doc)),restore(bytes) {
    const value = JSON.parse(new TextDecoder().decode(bytes));
    if (value.panels.left && value.panels.right) throw Error('Choose a single panel');
    doc=value; draw();
  }});
  draw();
</script>`;

async function bundleApp(app) {
  const source = await build({
    stdin:{resolveDir:fileURLToPath(desktop),contents:`
      import { sharedGui } from './shared-gui.mjs';
      import { appSaves } from './app-saves.mjs';
      const app = ${JSON.stringify(app)};
      const tabId = new URL(location.href).searchParams.get('tab');
      const project = 'reconciliation-test';
      const saves = appSaves(project);
      let mounted;
      async function json(path, value) {
        return (await fetch(path,{method:value ? 'POST' : 'GET',body:value && JSON.stringify(value)})).json();
      }
      const os = {async writeFiles(entries) {
        for(const entry of entries) {
          const r=await fetch('/file?path='+encodeURIComponent(entry.path),{method:'POST',body:entry.bytes});
          if(!r.ok)throw Error('Failed staging checkpoint');
        }
      },file(path) {return {async readBytes() {
        const result = await fetch('/file?path='+encodeURIComponent(path));
        if (result.ok) return new Uint8Array(await result.arrayBuffer());
      }}}};
      // ?settle=manual: settlement waits for window.settle(outcome), and a reloaded page finds its
      // signed operations again (operations.get), as the session's persisted journal does.
      const manual = new URL(location.href).searchParams.get('settle') === 'manual';
      const settlements = window.settlements = new Map();
      const settled = (operationId, done) => {
        if (!manual) return Promise.resolve(done);
        if (!settlements.has(operationId)) { let resolve; settlements.set(operationId, {promise:new Promise(r => { resolve = r; }), resolve}); }
        return settlements.get(operationId).promise;
      };
      window.settle = outcome => { for (const entry of settlements.values()) entry.resolve(outcome); };
      const session = {
        content: {
          unpublished: 0,
          async put(bytes) {
            const raw = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes);
            const digest = [...new Uint8Array(await crypto.subtle.digest('SHA-256', raw))].map(b => b.toString(16).padStart(2, '0')).join('');
            await fetch('/file?path=' + encodeURIComponent('/cas/' + digest), { method: 'POST', body: raw });
            return { profile: 'chronolog-blob-v2', visibility: 'public', hash: digest, bytes: raw.byteLength, mediaType: 'application/octet-stream' };
          },
          async get(ref) {
            const hash = typeof ref === 'string' ? ref : ref?.hash;
            if (!hash) return null;
            const res = await fetch('/file?path=' + encodeURIComponent('/cas/' + hash));
            return res.ok ? new Uint8Array(await res.arrayBuffer()) : null;
          },
        },
        async submit(intent) {
          const done = await json('/submit?tab='+tabId,intent);
          return {materialized:async()=>done,finalized:()=>settled(intent.operationId,done)};
        },
        operations:{async get(operationId) {
          return manual ? {finalized:()=>settled(operationId)} : null;
        }},
      };
      async function refresh() {
        const state = await json('/state');
        if (!state) return;
        if (!mounted) mounted = gui.mount(document.querySelector('main'),state,notice=>{
          document.querySelector('#notice').textContent=notice?.text || '';
        });
        else mounted.update(state);
      }
      const gui = sharedGui({os,session,tabId,previewUntilDone:()=>new URL(location.href).searchParams.has('draft'),allowOrdered:()=>!!window.highTrust,canWrite:()=>true,refresh,focus(){},onPoint(){},page:project,
        loadApp:async id=>{window.loadCount=(window.loadCount??0)+1;if(id!==app.id)throw Error('Incorrect app');return app;},
        async open(args) { await json('/open',args); await refresh(); },
      });
      window.fixture = {open:()=>gui.launch(app),flush:()=>mounted.flush({requireSaved:true}),list:()=>saves.list(),async read(record) {
        return new TextDecoder().decode(await saves.load(record,record.entries.at(-1),app));
      }};
      setInterval(()=>void refresh(),75);
    `},
    bundle:true,format:'esm',write:false,logLevel:'silent',
    plugins:[{name:'source-kit',setup(builder){
      builder.onResolve({filter:/^@tendriller\/kit\/helpers\/(gui-runtime|gui-reconcile|operation)$/},args=>({
        path:fileURLToPath(new URL(args.path.split('/').pop()+'.mjs',helpers)),
      }));
    }}],
  });
  return source.outputFiles[0].text;
}

// The leader only decides predecessor acceptance in this fixture. The app,
// snapshots, MessagePorts, replay candidates and IndexedDB are all real.
async function withStudio(app, check, initialize, {query = ''} = {}) {
  const script = await bundleApp(app);
  let windowState, heldTab, pending;
  let submissions = 0;
  const files = new Map();
  const send = (res,value) => { res.setHeader('content-type','application/json'); res.end(JSON.stringify(value)); };
  async function body(req) {
    let input = '';
    for await (const chunk of req) input += chunk;
    return JSON.parse(input);
  }
  function accept(operation) {
    const wm = operation.updates.find(update=>update.topic==='wm').input.arguments;
    if ((windowState.points.at(-1)?.id ?? null)!==wm.base) return {outcome:'rejected',rejectionCode:'wm:gui_stale'};
    for (const entry of operation.updates.filter(update=>update.topic==='vfs')) {
      const {path,base64} = entry.input.arguments;
      files.set(path,Buffer.from(base64,'base64'));
    }
    windowState.points.push({...wm.point,time:Date.now(),author:'participant'});
    return {outcome:'accepted'};
  }
  const server = createServer(async (req,res) => {
    try {
      const url = new URL(req.url,'http://127.0.0.1');
      if (url.pathname==='/bundle.js') {
        res.setHeader('content-type','text/javascript'); res.end(script); return;
      }
      if (url.pathname==='/state') return send(res,windowState ?? null);
      if (url.pathname==='/open') {
        windowState = {...await body(req),points:[]}; return send(res,{});
      }
      if (url.pathname==='/file') {
        if(req.method==='POST'){
          const chunks=[];
          for await(const chunk of req)chunks.push(chunk);
          files.set(url.searchParams.get('path'),Buffer.concat(chunks));
          return send(res,{});
        }
        const bytes = files.get(url.searchParams.get('path'));
        if (!bytes) res.statusCode = 404;
        return res.end(bytes);
      }
      if (url.pathname==='/submit') {
        const operation = await body(req);
        submissions++;
        if (heldTab===url.searchParams.get('tab')) {
          heldTab = null; pending = {operation,res}; return;
        }
        return send(res,accept(operation));
      }
      res.end(`<!doctype html><style>
        body{margin:0}main{width:850px;height:520px}.local-viewport{width:850px;height:410px;position:relative}
        iframe{width:100%;height:100%;border:0}.action-journal[hidden],.local-notice{display:none}
        </style><main></main><p id="notice"></p><script type="module" src="/bundle.js"></script>`);
    } catch (error) { res.statusCode=500; res.end(String(error)); }
  });
  server.listen(0,'127.0.0.1');
  await once(server,'listening');
  let browser;
  try {
    browser = await chromium.launch({executablePath:process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH || undefined});
    const pages = await Promise.all(['alpha','bravo'].map(async tab => {
      const page = await browser.newPage({viewport:{width:950,height:700}});
      // Both peers generate and restore the same dungeon at the same game time.
      if (app.id === 'nethack') await page.clock.setFixedTime(new Date('2026-03-10T12:00:00Z'));
      await page.goto(`http://127.0.0.1:${server.address().port}/?tab=${tab}${query}`);
      return page;
    }));
    const errors = [];
    for (const page of pages) page.on('pageerror',error=>errors.push(error.message));
    await pages[0].waitForFunction(()=>window.fixture);
    await pages[0].evaluate(()=>fixture.open());
    if(initialize)await initialize(pages[0],pages[1]);
    await Promise.all(pages.map(page=>count(page,'1 / 1')));
    await check({pages,points:()=>windowState.points,submissions:()=>submissions,hold(){heldTab='bravo';},
      async queued() {
        const deadline = Date.now()+10000;
        while (!pending && Date.now()<deadline) await new Promise(resolve=>setTimeout(resolve,25));
        assert.ok(pending,'The stale write was staged');
      },
      release() {
        const {operation,res} = pending; pending=null; send(res,accept(operation));
      },
    });
    assert.deepEqual(errors,[]);
  } finally {
    await browser?.close();
    server.closeAllConnections();
    await new Promise(resolve=>server.close(resolve));
  }
}

const count = (page,text) => page.waitForFunction(text=>document.querySelector('.local-history output')?.textContent===text,text);
const frame = page => page.frameLocator('main iframe:not([inert])').first();

test('an uncatalogued GUI merges text, refuses an invalid combined state and recovers after reload',{timeout:60000},async () => {
  const app = {id:'field-notebook-no-catalog-entry',title:'Field Notebook',build:digest(notebookDocument),document:notebookDocument};
  await withStudio(app,async ({pages:[a,b],points,submissions,hold,queued,release}) => {
    const text = page => frame(page).getByRole('textbox',{name:'Notebook'});
    hold();
    await text(b).fill('bright sky above');
    await queued();
    const staged = await b.evaluate(()=>fixture.list());
    assert.equal(staged.length,1);
    assert.equal(staged[0].recovery.format,'json');
    await text(a).fill('quiet sky below');
    await count(a,'2 / 2');
    release();
    await Promise.all([count(a,'3 / 3'),count(b,'3 / 3')]);
    for (const page of [a,b]) assert.equal(await text(page).inputValue(),'bright sky below');
    assert.equal(points().at(-1).action.kind,'merge');

    hold();
    await frame(b).getByRole('checkbox',{name:'Left panel'}).check();
    await queued();
    await frame(a).getByRole('checkbox',{name:'Right panel'}).check();
    await count(a,'4 / 4');
    const sent = submissions();
    release();
    await b.locator('.local-detail').filter({hasText:'Choose a single panel'}).waitFor();
    await b.getByRole('button',{name:'Open recovered copy'}).waitFor();
    assert.equal(points().length,4);
    assert.equal(submissions(),sent,'The app refusal must precede any merged submission');
    const before = await b.evaluate(()=>fixture.list());
    assert.equal(before.length,1);
    for (const page of [a,b]) {
      assert.equal(await frame(page).getByRole('checkbox',{name:'Left panel'}).isChecked(),false);
      assert.equal(await frame(page).getByRole('checkbox',{name:'Right panel'}).isChecked(),true);
    }
    await b.reload();
    await count(b,'4 / 4');
    const after = await b.evaluate(()=>fixture.list());
    assert.equal(after[0].head,before[0].head);
    const recovered = JSON.parse(await b.evaluate(record=>fixture.read(record),after[0]));
    assert.deepEqual(recovered,{content:'bright sky below',panels:{left:true,right:false}});
  });
});

test('a shared save keeps its device copy out of Resume until it settles, across a reload; a later refusal offers it back',{timeout:60000},async () => {
  const app = {id:'field-notebook-no-catalog-entry',title:'Field Notebook',build:digest(notebookDocument),document:notebookDocument};
  await withStudio(app,async ({pages:[,b]}) => {
    const text = frame(b).getByRole('textbox',{name:'Notebook'});
    const copies = () => b.evaluate(()=>fixture.list());
    await text.fill('bright sky above');
    await count(b,'2 / 2');
    // Shared at once; the device copy names the save that has yet to settle
    await expect.poll(async () => (await copies()).map(copy => copy.recovery.pending)).toEqual([expect.stringMatching(/^gui\./u)]);
    // A reload before settlement must not turn an accepted save into a recovered edit
    await b.reload();
    await count(b,'2 / 2');
    assert.equal((await copies())[0]?.recovery.pending?.startsWith('gui.'),true);
    // The reloaded window finds the save again and drops the copy once it settles
    await b.waitForFunction(()=>window.settlements.size===1);
    await b.evaluate(()=>window.settle({outcome:'accepted'}));
    await expect.poll(copies).toEqual([]);
    // A refusal after settlement is an ordinary rejection: the copy is offered back
    await text.fill('bright sky below');
    await count(b,'3 / 3');
    await b.waitForFunction(()=>window.settlements.size===2);
    await b.evaluate(()=>window.settle({outcome:'rejected',rejectionCode:'wm:gui_stale'}));
    await expect.poll(async () => (await copies()).map(copy => copy.recovery.pending ?? null)).toEqual([null]);
    await b.locator('#notice').filter({hasText:'Edit kept in Apps → Resume'}).waitFor();
  },null,{query:'&settle=manual'});
});

for (const [id, actions] of [
  ['puzzles',null],
  ['puzzle-net',[['click',30,30,0],['click',70,30,0]]],
  ['nethack',[['turns','s'],['turns','.']]],
]) test('embedded process restores and compares '+id, {timeout:140000}, async t=>{
  const source=await build({stdin:{resolveDir:fileURLToPath(desktop),contents:`
    import {builtin,createAppFrame} from './app-frame.mjs';
    import {frameProcess} from './gui-replay.mjs';
    const stage=document.querySelector('main');
    import {catalog} from './gui-catalog.mjs';
    async function roundtrip(app,save){
      const ready=Promise.withResolvers();
      const view=createAppFrame(stage,app,crypto.randomUUID(),'/',{
        ready:ready.resolve,changed(){},navigate(){},focus(){}
      });
      try{
        await ready.promise;
        if(save)await view.request('restore',save.bytes,save.action.observed);
        const snapshot=await view.request('save');
        if(!snapshot.action?.observed || save && snapshot.action.observed!==save.action.observed)
          throw Error('Observed puzzle changed on restore.');
        return snapshot;
      }finally{view.destroy()}
    }
    window.puzzleCheck=async()=>{
      const tested=[];
      for(const spec of catalog.filter(app=>app.runtime==='puzzle')){
        const app=await builtin(spec.id);
        try{
          const save=await roundtrip(app);
          await roundtrip(app,save);
          tested.push(spec.id);
        }catch(error){throw Error(spec.id+' '+error.message)}
      }
      return tested;
    };
    if('${id}'!=='puzzles'){
    const app=await builtin('${id}');
    const ready=Promise.withResolvers();
    const view=createAppFrame(stage,app,crypto.randomUUID(),'/',{
      ready:ready.resolve,changed(){},navigate(){},focus(){}
    });
    await ready.promise;
    window.compare=async actions=>{
      const save=await view.request('save');
      const expected=[save.action.observed];
      if(app.id==='nethack'){
        let refused=false;
        try {await view.request('perform',null,null,['turns','?'])}
        catch(error){refused=/Invalid dungeon commands/.test(error.message)}
        if(!refused)throw Error('An unrecordable dungeon prompt was accepted.');
      }
      // Saving the dungeon exits and restarts it. Record the same uninterrupted
      // command sequence as the replay, then verify the checkpoint's full input.
      for(const action of actions){
        const point=await view.request('perform',null,null,action);
        expected.push(point.observed);
      }
      const final=await view.request('save');
      if(final.action.observed!==expected.at(-1))throw Error('Observation changed at save.');
      if(app.id==='nethack'){
        const keys=actions.map(action=>action[1]).join('');
        if(!final.action.executable || JSON.stringify(final.action.command)!==JSON.stringify(['turns',keys]))
          throw Error('Dungeon input was lost at save.');
      }
      const result=await frameProcess(app,'/',stage).experiment({
        checkpoint:{build:app.build,state:save.bytes},actions,expected,swap:true,signal:AbortSignal.timeout(80000)
      });
      return {outcome:result.outcome, expected, distinct:new Set(expected).size, frames:document.querySelectorAll('iframe').length};
    };
    }
  `},bundle:true,format:'esm',write:false});
  const server=createServer(async(req,res)=>{
    if(req.url==='/fixture.mjs'){res.setHeader('content-type','text/javascript');return res.end(source.outputFiles[0].contents)}
    const assetMatch = req.url?.match(/^\/(?:_tendril\/assets\/[a-f0-9]{64}\/)?([a-z0-9-]+\.json)$/);
    if(assetMatch){
      try { return res.end(await readDesktopAsset(assetMatch[1])); }
      catch { res.statusCode = 404; return res.end(); }
    }
    res.setHeader('content-type','text/html');
    res.end('<style>iframe,main{width:1024px;height:720px;border:0}</style><main></main><script type=module src="/fixture.mjs"></script>');
  });
  server.listen(0,'127.0.0.1');
  await once(server,'listening');
  t.after(()=>server.close());
  const browser=await chromium.launch({executablePath:process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH||undefined,args:['--enable-unsafe-swiftshader']});
  t.after(()=>browser.close());
  const page=await browser.newPage();
  // NetHack uses wall time when generating and restoring a dungeon.
  if(id==='nethack')await page.clock.setFixedTime(new Date('2026-03-10T12:00:00Z'));
  page.on('pageerror',err=>console.error(id,err.message.slice(0,160)));
  await page.goto('http://127.0.0.1:'+server.address().port);
  if(id==='puzzles'){
    const ids=await page.evaluate(()=>window.puzzleCheck());
    assert.equal(new Set(ids).size,40);
    assert.equal(await page.locator('iframe').count(),0);
    return;
  }
  await page.waitForFunction(()=>!!window.compare);
  if(id==='nethack'){
    const app=page.frameLocator('iframe');
    await app.getByText("Shall I pick character's race",{exact:false}).waitFor();
    await page.frames()[1].evaluate(()=>window.focus());
    await page.keyboard.press('y');
    await app.getByText('Is this ok?',{exact:false}).waitFor();
    await page.keyboard.press('y');
    await app.locator('.status').getByText('T:1',{exact:true}).waitFor();
    const lore=app.locator('.temporary-windows .text.blocking');
    if(await lore.count())await lore.click();
    await app.getByText('welcome to NetHack!',{exact:false}).waitFor();
    if(await app.locator('.temporary-windows.backdrop').count())await page.keyboard.press('Escape');
  }
  const result=await page.evaluate(actions=>window.compare(actions),actions);
  assert.equal(result.frames,1);
  assert.ok(result.distinct>1, JSON.stringify(result.expected));
  assert.ok(['matched','different'].includes(result.outcome));
});

test('two writers insert at the same cursor in high trust mode',async()=>{
  const app={id:'notebook',title:'Notebook',build:digest(notebookDocument),document:notebookDocument};
  await withStudio(app,async({pages:[a,b],points,hold,queued,release})=>{
    const text=page=>frame(page).getByRole('textbox',{name:'Notebook'});
    await b.evaluate(()=>window.highTrust=true);
    hold();
    await text(b).fill('quiet B sky above');
    await queued();
    await text(a).fill('quiet A sky above');
    await count(a,'2 / 2');
    release();
    for(const page of [a,b]){
      await count(page,'3 / 3');
      assert.equal(await text(page).inputValue(),'quiet A B sky above');
    }
    assert.equal(points()[2].parent,points()[1].id);
    assert.match(points()[2].label,/Applied in order/);
    assert.equal((await b.evaluate(()=>fixture.list())).length,0);
  });
});

test('high trust replays a stale Net click in a fresh frame against the accepted board',{timeout:60000},async()=>{
  const pack=JSON.parse((await readDesktopAsset('puzzle-net.json')).toString('utf8'));
  const document=gunzipSync(Buffer.from(pack.data,'base64')).toString('utf8');
  assert.equal(digest(document),pack.digest);
  await withStudio({id:'puzzle-net',title:'Net',runtime:'puzzle',document,build:pack.digest},async({pages:[a,b],points,hold,queued,release})=>{
    const canvas=page=>frame(page).locator('#puzzlecanvas');
    await b.evaluate(()=>window.highTrust=true);
    hold();
    await canvas(b).click({position:{x:30,y:30}});
    await queued();
    await canvas(a).click({position:{x:70,y:30}});
    await count(a,'2 / 2');
    release();
    await Promise.all([a,b].map(page=>count(page,'3 / 3')));
    const [base,accepted,retry]=points();
    assert.equal(retry.parent,accepted.id);
    assert.equal(retry.action.basis,base.id);
    assert.equal(retry.action.kind,'input');
    assert.notEqual(retry.action.observed,accepted.action.observed);
    assert.equal((await b.evaluate(()=>fixture.list())).length,0);
  });
});

test('a shared transcript fits the local pane without resizing the guest or moving an editor cursor',async t=>{
  const {outputFiles}=await build({entryPoints:[fileURLToPath(new URL('xterm-terminal.mjs',helpers))],
    bundle:true,write:false,globalName:'Widgets',loader:{'.css':'text'}});
  const browser=await chromium.launch({executablePath:process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH||undefined});
  t.after(()=>browser.close());
  const page=await browser.newPage();
  await page.setContent('<style>*{box-sizing:border-box}</style><div id="mount" style="width:596px;height:610px"></div>');
  await page.addScriptTag({content:outputFiles[0].text});
  const display=async (height,layout='transcript')=>page.evaluate(async({height,layout})=>{
    const mount=document.querySelector('#mount');
    mount.style.height=height+'px';
    if(window.layout!==layout){
      window.widget?.destroy();
      window.layout=layout;
      window.widget=Widgets.createTerminalWidget(mount,{rawKeys:true,mode:'tui',frameLayout:layout});
    }
    const w=window.widget;
    w.fit();
    const lines=['\x1b[7;32m'+ ' pi  71x17'.padEnd(70)+'\x1b[0m',
      ...Array.from({length:14},(_,i)=>'\x1b[32mline '+i+'\x1b[0m'),
      '\x1b[7m'+' Ready'.padEnd(70)+'\x1b[0m','\x1b[1;32mpi> \x1b[0mhello\x1b[17;10H\x1b[?25h'];
    w.setAnsiText('\x1b[?25l\x1b[2J\x1b[H'+lines.join('\r\n'));
    const term=w.terminal;
    await new Promise(resolve=>term.write('',resolve));
    const b=term.buffer.active;
    const box=mount.getBoundingClientRect();
    const screen=mount.querySelector('.xterm-screen').getBoundingClientRect();
    return {right:box.right-screen.right,bottom:box.bottom-screen.bottom,
      rows:term.rows,y:b.cursorY,x:b.cursorX,
      lines:Array.from({length:term.rows},(_,i)=>b.getLine(i).translateToString(true))};
  },{height,layout});
  for(const height of [610,190,610]){
    const {rows,y,x,lines,right,bottom}=await display(height);
    assert.ok(right>=11 && bottom>=9,'visible terminal must fit inside the pane gutters, got '+right+' and '+bottom);
    assert.equal(y,rows-1,'prompt follows the bottom edge');
    assert.equal(x,9);
    assert.equal(lines.at(-1),'pi> hello');
    assert.equal(lines.at(-2).trimEnd(),' Ready');
    assert.match(lines[0],/71x17/);
    assert.ok(lines.includes('line 13'),'latest reply stays visible');
  }
  const narrow=await page.evaluate(async()=>{
    const w=window.widget;
    const mount=document.querySelector('#mount');
    mount.style.width='260px';
    document.documentElement.dataset.theme='light';
    w.fit();
    const term=w.terminal;
    const reply='a'.repeat(term.cols+3);
    const input='q'.repeat(48)+'end';
    w.setAnsiText('\x1b[2J\x1b[Htitle\r\n\x1b[38;2;238;243;239m'+reply+
      '\x1b[0m\r\nReady\r\n\x1b[1;32mpi> \x1b[0m'+input+'\x1b[4;56H\x1b[?25h');
    await new Promise(resolve=>term.write('',resolve));
    const b=term.buffer.active;
    return {continuation:b.getLine(2).translateToString(true),
      useTheme:b.getLine(1).getCell(0).isFgDefault(),
      input:b.getLine(term.rows-1).translateToString(true),x:b.cursorX,cols:term.cols};
  });
  assert.equal(narrow.continuation,'aaa');
  assert.ok(narrow.useTheme);
  assert.match(narrow.input,/^pi> q+end$/);
  assert.equal(narrow.x,narrow.cols-1);
  assert.equal((await display(610,'grid')).y,16);
  const shell=await page.evaluate(async()=>{
    window.widget.destroy();
    const mount=document.querySelector('#mount');
    const changes=[];
    const w=Widgets.createTerminalWidget(mount,{onResize:size=>changes.push(size)});
    const settle=()=>new Promise(resolve=>setTimeout(resolve,200));
    w.fit();
    await settle();
    const before=w.getSize();
    const box=mount.getBoundingClientRect();
    const screen=mount.querySelector('.xterm-screen').getBoundingClientRect();
    mount.style.width='500px';
    w.fit();
    const expanded=w.getSize();
    mount.style.width='260px';
    w.fit();
    await settle();
    w.destroy();
    return {before,expanded,changes,bottom:box.bottom-screen.bottom,right:box.right-screen.right};
  });
  assert.ok(shell.bottom>=9 && shell.right>=11);
  assert.ok(shell.expanded.cols>shell.before.cols);
  assert.deepEqual(shell.changes,[shell.before],'a cancelled split cannot send an obsolete resize');
});

test('Desktop appearance reaches the launcher, windows, app panels and dialogs in both directions',async t=>{
  const html=await readFile(new URL('index.html',desktop),'utf8');
  const {outputFiles}=await build({
    stdin:{resolveDir:fileURLToPath(desktop),contents:`
      import {mountAppearance} from './appearance.mjs';
      import {createChronologView} from '../../shared/helpers/view-renderer.mjs';
      mountAppearance();
      createChronologView(document.createElement('div'));
    `},bundle:true,format:'esm',write:false});
  const browser=await chromium.launch({executablePath:process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH||undefined});
  t.after(()=>browser.close());
  const page=await browser.newPage({colorScheme:'light'});
  await page.route('https://desktop.test/',route=>route.fulfill({contentType:'text/html',
    body:html.replace('<script type="module" src="./page.mjs"></script>','')}));
  await page.route('https://desktop.test/chronolog-*',route=>route.abort());
  await page.goto('https://desktop.test/');
  await page.addScriptTag({type:'module',content:outputFiles[0].text});
  await page.waitForSelector('html[data-theme]');
  await page.evaluate(()=>{
    document.querySelector('#computer-chassis').insertAdjacentHTML('beforeend',
      '<aside class="action-journal"><div class="journal-facts"></div></aside>'+
      '<div class="portable-view"><main></main><div class="pkg-comparison"></div></div>'+
      '<div class="sim-view"><div class="sim-scene"></div></div><div class="fe-wrap"></div>');
    document.body.insertAdjacentHTML('beforeend','<div class="cview-card"></div><div class="cview-metric"></div>');
  });
  const check=async theme=>{
    const issues=await page.evaluate(theme=>{
      const selectors=['body','#welcome','.process-story','#computer-chassis','#sidebar',
        '.palette-box','.action-journal','.journal-facts',
        '.portable-view','.pkg-comparison','.sim-view','.fe-wrap','.cview-card','.cview-metric'];
      const errors=[];
      for(const selector of selectors){
        const css=getComputedStyle(document.querySelector(selector));
        // Glass surfaces compute to color(srgb r g b / a) with channels from 0 to 1.
        const channels=css.backgroundColor.match(/[\d.]+/g).map(Number);
        const [r,g,b]=css.backgroundColor.startsWith('color(')?channels.map(c=>c*255):channels;
        const light=.2126*r+.7152*g+.0722*b>150;
        if(light!==(theme==='light')||css.colorScheme!==theme)errors.push(selector+' '+css.backgroundColor+' '+css.colorScheme);
      }
      return errors;
    },theme);
    assert.deepEqual(issues,[]);
  };
  await page.click('#sb-settings');
  const popover=page.locator('#settings-pop');
  await popover.waitFor();
  const surface=()=>popover.evaluate(el=>getComputedStyle(el).backgroundColor);
  await check('light');
  const day=await surface();
  await page.emulateMedia({colorScheme:'dark'});
  await page.waitForSelector('html[data-theme=dark]');
  assert.notEqual(await surface(),day,'the already-open settings popover follows the palette');
  await page.keyboard.press('Escape');
  await popover.waitFor({state:'hidden'});
  await check('dark');
  await page.emulateMedia({colorScheme:'light'});
  await page.waitForSelector('html[data-theme=light]');
  // Settings' Theme choice (appearance.mjs): an explicit theme holds whatever the system says
  await page.click('#sb-settings');
  await page.locator('#settings-pop input[name=os-theme][value=dark]').check();
  await check('dark');
  await page.locator('#settings-pop input[name=os-theme][value=light]').check();
  await check('light');
  await page.emulateMedia({colorScheme:'dark'});
  await page.evaluate(()=>new Promise(resolve=>requestAnimationFrame(()=>requestAnimationFrame(resolve))));
  await check('light');
});

test('the report example and the resume trace agree in both layouts',async t=>{
  const html=await readFile(new URL('index.html',desktop),'utf8');
  const browser=await chromium.launch({executablePath:process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH||undefined});
  t.after(()=>browser.close());
  const page=await browser.newPage();
  await page.setContent(html.replace('<script type="module" src="./page.mjs"></script>',''));
  await page.evaluate(()=>{document.querySelector('#welcome').hidden=false;});
  const section=page.locator('#chronolog-crdt');
  for(const width of [1440,390,320]){
    await page.setViewportSize({width,height:900});
    for(const mode of ['race','fork','race']){
      await page.locator('input[name=process-path][value='+mode+']').check();
      const fork=mode==='fork';
      assert.equal(await section.getByText('Step already taken').isVisible(),!fork);
      const code=section.locator('.process-paths code.two-paths');
      assert.equal(await code.isVisible(),fork);
      if(fork)assert.equal(await code.innerText(),'total == 0');
      const trace=await section.locator('.reducer-trace dl').innerText();
      assert.match(trace,fork?/branch B → total = 0/:/17 ≠ 18 → refused/);
      assert.equal(await section.evaluate(s=>[s,...s.querySelectorAll('*')].every(e=>!e.clientWidth||e.scrollWidth<=e.clientWidth+1)),true);
    }
    for(const pair of await section.locator('.explain-pair').all()){
      const [left,right]=await pair.locator(':scope > *').evaluateAll(nodes=>nodes.map(el=>el.getBoundingClientRect()));
      assert.ok(width>900 ? right.left>=left.right : right.top>=left.bottom);
    }
    // The test-report card header sits cleanly inside its card border (never straddling the top edge)
    const storyHeader=await section.locator('.process-story').evaluate(card=>{
      const c=card.getBoundingClientRect();
      const h=card.querySelector(':scope > strong').getBoundingClientRect();
      return {cardTop:c.top,headerTop:h.top};
    });
    assert.ok(storyHeader.headerTop>=storyHeader.cardTop+8,'process-story title stays inside the card border');
  }
});

test('the Welcome page lines up its cards and never overflows, from a phone to a full window',async t=>{
  const html=await readFile(new URL('index.html',desktop),'utf8');
  const browser=await chromium.launch({executablePath:process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH||undefined});
  t.after(()=>browser.close());
  const page=await browser.newPage();
  await page.setContent(html.replace('<script type="module" src="./page.mjs"></script>',''));
  await page.evaluate(()=>{
    document.querySelector('#welcome').hidden=false;
    for(const id of ['scene-fork','scene-freedoom','scene-notebook','scene-chess','scene-life','scene-terminal']){
      const el=document.getElementById(id);
      if(el) el.hidden=false;
    }
    for(const el of document.querySelectorAll('#watch-history,#try-history,[data-picker],[data-studio]')) el.disabled=false;
  });
  await page.setViewportSize({width:1440,height:900});
  const layout=await page.evaluate(()=>{
    const featured=[...document.querySelectorAll('.featured-row > :not([hidden])')].map(el=>el.getBoundingClientRect());
    const cards=[...document.querySelectorAll('.scene-grid > :not([hidden])')].map(el=>el.getBoundingClientRect());
    return {featured,cards};
  });
  assert.equal(layout.featured.length,2,'two spotlight cards share the featured row');
  assert.ok(Math.abs(layout.featured[0].top-layout.featured[1].top)<=1,'spotlight cards align on one row');
  assert.ok(Math.abs(layout.featured[0].width-layout.featured[1].width)<=2,'spotlight cards have uniform width');
  assert.ok(layout.cards.length,'the app cards show');
  assert.ok(layout.cards.every(r=>Math.abs(r.width-layout.cards[0].width)<=2),'all app cards share uniform column width');
  for(let i = 0; i < layout.cards.length; i += 3){
    const row = layout.cards.slice(i, i + 3);
    assert.ok(row.every(r=>Math.abs(r.top-row[0].top)<=1),'cards in a row share the same top');
  }
  // Between a phone and a full window the logo stays beside the text, and no card row has a hole
  for(const width of [923,760]){
    await page.setViewportSize({width,height:860});
    const mid=await page.evaluate(()=>{
      const box=q=>document.querySelector(q).getBoundingClientRect();
      const rows=q=>Object.values(Object.groupBy([...document.querySelectorAll(q)].map(el=>Math.round(el.getBoundingClientRect().top)),top=>top)).map(row=>row.length);
      return {copyRight:box('.hero-copy').right,artLeft:box('.brand-art').left,tries:rows('.try-list li')};
    });
    assert.ok(mid.artLeft>=mid.copyRight,`logo sits beside the hero text at ${width}px`);
    assert.deepEqual(mid.tries,[3,3],`Things to try fills its rows at ${width}px`);
  }
  for(const width of [1440,923,860,760,700,390,320]){
    await page.setViewportSize({width,height:900});
    assert.equal(await page.locator('.welcome-scroll').evaluate(w=>[w,...w.querySelectorAll('*')].every(e=>!e.clientWidth||e.scrollWidth<=e.clientWidth+1)),true,`no overflow at ${width}px`);
  }
});

test('two browsers share a dungeon at idle turns without manual saves',{timeout:120000},async()=>{
  const asset=JSON.parse((await readDesktopAsset('nethack.json')).toString('utf8'));
  const document=gunzipSync(Buffer.from(asset.data,'base64')).toString('utf8');
  assert.equal(digest(document),asset.digest);
  await withStudio({id:'nethack',title:'NetHack',build:asset.digest,document},async({pages:[a,b],points})=>{
    const turn=(page,t)=>frame(page).locator('.status').getByText('T:'+t,{exact:true}).waitFor();
    // A rest that always takes a turn: a bare '.' is refused while a monster stands next to the
    // hero (safe_wait: "Are you waiting to get hit?"), which depends on the random dungeon.
    const rest=async page=>{ await page.keyboard.press('m'); await page.keyboard.press('.'); };
    await turn(b,1);
    await turn(a,1);
    await frame(a).locator('body').evaluate(body=>body.ownerDocument.defaultView.focus());
    await rest(a);
    // A visible turn alone does not confirm the remote checkpoint has been applied.
    await count(b,'2 / 2');
    await turn(b,2);
    await frame(b).locator('body').evaluate(body=>body.ownerDocument.defaultView.focus());
    await rest(b);
    await turn(b,3);
    await turn(a,3);
    await count(a,'3 / 3');
    await a.reload();
    await turn(a,3);
    assert.equal(points().length,3);
  },async (page,observer)=>{
    await observer.getByText('Start in this window').waitFor();
    assert.equal(await observer.evaluate(()=>window.loadCount??0),0);
    const game=frame(page);
    await game.getByText("Shall I pick character's race",{exact:false}).waitFor();
    await page.frames()[1].evaluate(()=>window.focus());
    await page.keyboard.press('y');
    await game.getByText('Is this ok?',{exact:false}).waitFor();
    await page.keyboard.press('y');
    await game.locator('.status').getByText('T:1',{exact:true}).waitFor();
    const lore=game.locator('.temporary-windows .text.blocking');
    if(await lore.count())await lore.click();
    await game.getByText('welcome to NetHack!',{exact:false}).waitFor();
    if(await game.locator('.temporary-windows.backdrop').count())await page.keyboard.press('Escape');
  });
});

test('foreground terminal preserves cursor-addressed Nano edits and the save question across resize',async t=>{
  const {outputFiles}=await build({entryPoints:[fileURLToPath(new URL('xterm-terminal.mjs',helpers))],
    bundle:true,write:false,globalName:'Widgets',loader:{'.css':'text'}});
  const browser=await chromium.launch({executablePath:process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH||undefined});
  t.after(()=>browser.close());
  const page=await browser.newPage();
  await page.setContent('<div id="mount" style="width:596px;height:610px"></div>');
  await page.addScriptTag({content:outputFiles[0].text});
  const result=await page.evaluate(async()=>{
    const mount=document.querySelector('#mount');
    const w=Widgets.createTerminalWidget(mount,{rawKeys:true,mode:'tui',frameLayout:'stream'});
    w.fit();
    const term=w.terminal;
    const screen=async()=>{
      await new Promise(resolve=>term.write('',resolve));
      const b=term.buffer.active;
      return Array.from({length:5},(_,i)=>b.getLine(b.viewportY+i).translateToString(true).trimEnd());
    };
    const start='\x1b[?1049h\x1b[2J\x1b[H'+'GNU nano'.padEnd(term.cols)+'\x1b[2;1H';
    w.setAnsiText(start);
    await screen();
    const predicted=w.predictRawInput('hello');
    const edit=start+'hello';
    w.setAnsiText(edit);
    const typed=await screen();
    const question=edit+'\x1b[3;1HSave modified buffer?\x1b[4;1HY Yes\x1b[5;1HN No   ^C Cancel';
    w.setAnsiText(question);
    const prompt=await screen();
    mount.style.width='740px';
    const before=term.cols;
    w.fit();
    const wider=term.cols>before;
    const resized=await screen();
    mount.style.width='380px';
    w.fit();
    const narrower=term.cols<before;
    const narrow=await screen();
    w.setAnsiText(edit+'\x1b[3;1HCancelled');
    const cancelled=await screen();
    return {predicted,typed,prompt,wider,resized,narrower,narrow,cancelled};
  });
  assert.equal(result.predicted,true);
  assert.equal(result.typed[1],'hello');
  assert.ok(result.wider && result.narrower);
  for(const rows of [result.prompt,result.resized,result.narrow])
    assert.deepEqual(rows,['GNU nano','hello','Save modified buffer?','Y Yes','N No   ^C Cancel']);
  assert.deepEqual(result.cancelled,['GNU nano','hello','Cancelled','','']);
});

test('shared Nano keeps its recorded grid and fits two pane sizes without sending resize input', async t => {
  const {outputFiles} = await build({entryPoints:[fileURLToPath(new URL('xterm-terminal.mjs',helpers))],
    bundle:true,write:false,globalName:'Widgets',loader:{'.css':'text'}});
  const browser = await chromium.launch();
  t.after(()=>browser.close());
  const page = await browser.newPage();
  await page.setContent('<div id="mount" style="width:960px;height:754px"></div>');
  await page.addScriptTag({content:outputFiles[0].text});
  const result = await page.evaluate(async () => {
    const mount = document.querySelector('#mount');
    const changes = [];
    let grid = {cols:80,rows:24};
    const w = Widgets.createTerminalWidget(mount,{rawKeys:true,mode:'tui',frameLayout:'stream',
      getSharedGrid:()=>grid, onResize:next=>changes.push(next)});
    const term = w.terminal;
    const views = [];
    for (const [width,height] of [[960,754],[390,400],[840,600]]) {
      if (width === 840) grid = {cols:64,rows:18};
      mount.style.width = width+'px';
      mount.style.height = height+'px';
      w.fit();
      const last = grid.rows;
      w.setAnsiText('\x1b[?1049h\x1b[2J\x1b[H'+'GNU nano'.padEnd(grid.cols)+
        '\x1b['+(last-2)+';1HSave modified buffer?\x1b['+(last-1)+';1HY Yes\x1b['+last+';1HN No');
      await new Promise(resolve=>term.write('',resolve));
      await new Promise(resolve=>setTimeout(resolve,130));
      const host = mount.querySelector('.xt-host').getBoundingClientRect();
      const screen = mount.querySelector('.xterm-screen').getBoundingClientRect();
      const b = term.buffer.active;
      views.push({cols:term.cols,rows:term.rows,
        footer:Array.from({length:3},(_,i)=>b.getLine(b.viewportY+last-3+i)?.translateToString(true)),
        fits:screen.left>=host.left-1 && screen.right<=host.right+1 && screen.top>=host.top-1 &&
          screen.bottom<=host.bottom+1 && Math.max(screen.width/host.width,screen.height/host.height)>.97});
    }
    w.destroy();
    return {views,changes};
  });
  assert.deepEqual(result.views.map(v=>[v.cols,v.rows]),[[80,24],[80,24],[64,18]]);
  assert.deepEqual(result.changes,[]);
  for (const v of result.views) {
    assert.equal(v.fits,true);
    assert.deepEqual(v.footer,['Save modified buffer?','Y Yes','N No']);
  }
});

test('shared GUI preview keeps several changes local until Done and restores the winner of a stale commit', {timeout:60000}, async () => {
  const app = {id:'field-notebook', title:'Field Notebook', build:digest(notebookDocument), document:notebookDocument};
  await withStudio(app,async ({pages:[a,b], points, submissions, hold, queued, release}) => {
    const text = page => frame(page).getByRole('textbox',{name:'Notebook'});
    const done = page => page.getByRole('button',{name:'Done',exact:true});
    const draft = page => page.evaluate(async () => {
      const [copy] = await fixture.list();
      return copy ? JSON.parse(await fixture.read(copy)).content : null;
    });
    assert.equal(await done(b).count(),1);
    const start = submissions();
    for (const edit of ['first draft','second draft']) {
      await text(b).fill(edit);
      await expect.poll(()=>draft(b)).toBe(edit);
    }
    await b.evaluate(()=>fixture.flush());
    assert.equal(submissions(),start);
    assert.equal(await text(a).inputValue(),'quiet sky above');
    await done(b).click();
    await Promise.all([count(a,'2 / 2'),count(b,'2 / 2')]);
    assert.equal(submissions(),start+1);
    assert.equal(points()[1].parent,points()[0].id);
    assert.equal(points()[1].action.kind,'snapshot');
    assert.equal(await text(a).inputValue(),'second draft');
    await expect.poll(()=>draft(b)).toBe(null);

    await b.evaluate(()=>window.highTrust=true);
    await text(b).fill('my unsent words');
    await expect.poll(()=>draft(b)).toBe('my unsent words');
    hold();
    await done(b).click();
    await queued();
    await text(a).fill('a newer shared revision');
    await done(a).click();
    await count(a,'3 / 3');
    release();
    await count(b,'3 / 3');
    await b.getByRole('button',{name:'Open recovered copy'}).waitFor();
    assert.equal(await text(b).inputValue(),'a newer shared revision');
    assert.equal(submissions(),start+3,'a stale draft never rebases or retries');
    await b.reload();
    await count(b,'3 / 3');
    assert.equal(await draft(b),'my unsent words');
    assert.equal(await text(b).inputValue(),'a newer shared revision');
  },undefined,{query:'&draft=1'});
});

test('a remote checkpoint replaces an open GUI preview and leaves the draft on this device', {timeout:30000}, async () => {
  const app = {id:'field-notebook', title:'Field Notebook', build:digest(notebookDocument), document:notebookDocument};
  await withStudio(app,async ({pages:[a,b], submissions}) => {
    const text = page => frame(page).getByRole('textbox',{name:'Notebook'});
    const start = submissions();
    await text(b).fill('keep this local');
    await b.locator('.local-detail').filter({hasText:'Local preview saved'}).waitFor();
    await text(a).fill('another writer');
    await a.getByRole('button',{name:'Done',exact:true}).click();
    await b.getByRole('button',{name:'Open recovered copy'}).waitFor();
    await expect(text(b)).toHaveValue('another writer');
    assert.equal(submissions(),start+1);
    const saved = await b.evaluate(async () => JSON.parse(await fixture.read((await fixture.list())[0])));
    assert.equal(saved.content,'keep this local');
  },undefined,{query:'&draft=1'});
});

test('foreground terminal echoes cooked REPL input at the bottom, preserving the prompt and guest output', async t => {
  const {outputFiles} = await build({entryPoints:[fileURLToPath(new URL('xterm-terminal.mjs',helpers))],
    bundle:true,write:false,globalName:'Widgets',loader:{'.css':'text'}});
  const browser = await chromium.launch({executablePath:process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH||undefined});
  t.after(() => browser.close());
  const page = await browser.newPage();
  await page.setContent('<div id="mount" style="width:596px;height:320px"></div>');
  await page.addScriptTag({content:outputFiles[0].text});
  await page.evaluate(() => {
    const mount=document.querySelector('#mount');
    let tty={echo:true};
    const w=Widgets.createTerminalWidget(mount,{rawKeys:true,mode:'tui',frameLayout:'stream',getLineTty:()=>tty});
    w.fit();
    const term=w.terminal;
    const screen=async()=>{
      await new Promise(resolve=>term.write('',resolve));
      const b=term.buffer.active;
      return b.getLine(b.baseY+b.cursorY).translateToString(true).trimEnd();
    };
    const start='\r\n'.repeat(term.rows-1)+'>>> ';
    w.setAnsiText(start);
    Object.assign(window,{w,screenLine:screen,start,setTty:v=>{tty=v}});
  });
  await page.evaluate(()=>{document.documentElement.dataset.theme='light'});
  assert.equal(await page.locator('.xterm-viewport').evaluate(el=>getComputedStyle(el).backgroundColor),
    'rgb(252, 250, 243)', 'space below the final row follows the light terminal background');
  assert.equal(await page.evaluate(()=>screenLine()),'>>>');
  assert.deepEqual(await page.evaluate(async()=>{
    const ok=[w.predictRawInput('\x7f'),w.predictRawInput('4+4'),w.predictRawInput('\x7f'),w.predictRawInput('2')];
    return {ok,line:await screenLine(),mirror:w.getPlainText().trim()};
  }),{ok:[false,true,true,true],line:'>>> 4+2',mirror:'>>>'});
  assert.deepEqual(await page.evaluate(async()=>{
    const term=w.terminal;
    let resets=0;
    const reset=term.reset.bind(term);
    term.reset=()=>{resets++;reset()};
    w.feedbackRawInput('\r');
    const key=w.el.querySelector('.xt-key').textContent;
    const before=await screenLine();
    const ahead=w.predictRawInput('typeahead');
    w.setAnsiText(start+'4+4\b \b2\r\n6\r\n>>> ');
    const after=await screenLine();
    return {key,before,after,ahead,resets,mirror:w.getPlainText().trim()};
  }),{key:'Enter',before:'>>> 4+2',after:'>>>',ahead:false,resets:0,mirror:'>>> 4+4\b \b2\r\n6\r\n>>>'});
  assert.deepEqual(await page.evaluate(async()=>{
    w.feedbackRawInput('\x03');
    const key=w.el.querySelector('.xt-key').textContent;
    w.setAnsiText('bc\r\n');
    await screenLine();
    w.predictRawInput('123');
    w.setAnsiText('bc\r\nother');
    const corrected=await screenLine();
    setTty({});
    const secret=w.predictRawInput('password');
    setTty({raw:true,echo:true});
    const raw=w.predictRawInput('q');
    return {key,corrected,secret,raw,line:await screenLine()};
  }),{key:'Ctrl+C',corrected:'other',secret:false,raw:false,line:'other'});
  await page.waitForSelector('.xt-key',{state:'hidden',timeout:2000});
});

test('background checkpoints keep the frame editable and preserve newer input on a stale save', {timeout:60000}, async () => {
  const app = {id:'field-notebook', title:'Field Notebook', build:digest(notebookDocument), document:notebookDocument};
  await withStudio(app,async ({pages:[a,b],points,submissions,hold,queued,release}) => {
    const text = page => frame(page).getByRole('textbox',{name:'Notebook'});
    const start = submissions();
    hold();
    await text(b).fill('pending');
    await queued();
    try {
      assert.equal(await b.locator('main iframe').first().evaluate(f=>f.inert),false);
      await frame(b).getByRole('checkbox',{name:'Left panel'}).check();
      await text(b).fill('latest');
      await b.locator('.local-detail').filter({hasText:'changes queued'}).waitFor();
      assert.equal(submissions(),start+1);
    } finally { release(); }
    await Promise.all([count(a,'3 / 3'),count(b,'3 / 3')]);
    assert.equal(await text(a).inputValue(),'latest');
    assert.equal(await frame(a).getByRole('checkbox',{name:'Left panel'}).isChecked(),true);
    assert.equal(points()[2].parent,points()[1].id);
    assert.equal(points()[2].action.kind,'snapshot');

    hold();
    await text(b).fill('first local edit');
    await queued();
    try {
      await text(a).fill('remote winner');
      await count(a,'4 / 4');
      await text(b).fill('last local edit');
    } finally { release(); }
    await count(b,'4 / 4');
    await b.getByRole('button',{name:'Open recovered copy'}).waitFor();
    assert.equal(await text(b).inputValue(),'remote winner');
    const copies = await b.evaluate(()=>fixture.list());
    assert.equal(copies.length,1);
    assert.equal(JSON.parse(await b.evaluate(copy=>fixture.read(copy),copies[0])).content,'last local edit');
    assert.equal(submissions(),start+4);
  });
});

test('Python holds a locally echoed line across resize and history until Enter or Ctrl+C', async t => {
  const {outputFiles} = await build({
    stdin:{resolveDir:fileURLToPath(desktop),contents:
      "export {desktopProcessViews} from './process-views.mjs'; export {mountProcessScrubber} from './scrubber.mjs';"},
    bundle:true,write:false,globalName:'Views',loader:{'.css':'text'},
    plugins:[{name:'source-kit',setup(builder){
      builder.onResolve({filter:/^@tendriller\/kit\/helpers\//},args=>({
        path:fileURLToPath(new URL(args.path.split('/').pop()+'.mjs',helpers)),
      }));
    }}],
  });
  const browser = await chromium.launch({executablePath:process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH||undefined});
  t.after(() => browser.close());
  const page = await browser.newPage();
  await page.setContent('<main style="width:650px;height:370px;display:flex;flex-direction:column"></main>');
  await page.addScriptTag({content:outputFiles[0].text});
  await page.evaluate(()=>{
    const body=document.querySelector('main');
    const proc={pid:'py',step:2,stdout:'>>> ',checkpointRoot:'head',tty:{cols:2,rows:24,echo:true},
      stepHistory:[{step:1,stdout:'>>> '},{step:2,stdout:'>>> '}]};
    // Match canonical tty echo on an accepted line. A guest that never
    // echoes either submission correctly triggers adaptive backoff.
    const project = updates => {
      const data=updates[0].input.arguments.data;
      if (!data) return proc;
      const stdout=data==='4+4\x7f2\r' ? '4+4\b \b2\r\n6\r\n>>> ' : 'x^C\r\n>>> ';
      return {...proc,step:proc.step+1,stdout:proc.stdout+stdout};
    };
    const calls=window.calls=[];
    const views=Views.desktopProcessViews({
      session:{applicationId:'test'},shortWho:()=>'',isFocused:()=>false,procOf:()=>proc,treeOf:()=>({py:proc}),
      scrubberFor:(_win,body,render)=>Views.mountProcessScrubber(body,{render,open:true}),
      jobFor:()=>({submitBatch:async updates=>{
        calls.push(['submit',updates[0].input.arguments.data ?? updates[0].command]);
        Object.assign(proc,project(updates));
      }}),
      refreshFor:async()=>{},
      previewProvisional:async()=>{calls.push(['preview']);return {proc}},
      simulateSubmission:async(_mode,{updates})=>{
        calls.push(['plan',updates[0].input.arguments.data ?? updates[0].command]);
        return {outcomes:updates.map(()=>({outcome:'accepted'})),states:{procs:{procs:{py:project(updates)}}}};
      },
    });
    const view=views.mountTuiBody({id:'job',job:true,isLocal:true,pid:'py',appName:'python'},body);

    view.update();
    window.resizeTwice=()=>{ view.fit(); view.fit(); };
    window.replacePrompt=()=>{ proc.stateRoot='different'; view.update(); };
  });
  const terminal=page.locator('.xterm');
  const rows=terminal.locator('.xterm-rows');
  await terminal.locator('textarea').focus();
  await page.keyboard.type('4+4');
  await page.keyboard.press('Backspace');
  await page.keyboard.type('2');
  await expect(rows).toContainText('>>> 4+2');
  await page.waitForTimeout(500);
  assert.deepEqual(await page.evaluate(()=>window.calls),[]);
  await page.evaluate(()=>{document.querySelector('main').style.width='440px'});
  await page.waitForTimeout(150);
  await expect(rows).toContainText('>>> 4+2');
  await page.evaluate(()=>window.resizeTwice());
  // Repeated visits to a checkpoint are not mismatches with the guest.
  for (let visit=0;visit<3;visit++) {
    await page.getByLabel('App history').press('Home');
    await expect(rows).not.toContainText('4+2');
    await page.getByText('Back to Live').click();
    await expect(rows).toContainText('>>> 4+2');
  }
  await terminal.locator('textarea').focus();
  await page.keyboard.press('Enter');
  await page.waitForFunction(()=>window.calls.length>=2);
  await expect(rows).toContainText('6');
  assert.deepEqual(await page.evaluate(()=>window.calls),[['plan','4+4\x7f2\r'],['submit','4+4\x7f2\r']]);
  await page.keyboard.type('x');
  await page.keyboard.press('Control+c');
  await page.waitForFunction(()=>window.calls.length>=4);
  assert.deepEqual(await page.evaluate(()=>window.calls.slice(2)),[['plan','x\x03'],['submit','x\x03']]);
  await page.evaluate(()=>window.resizeTwice());
  await page.waitForFunction(()=>window.calls.length>=6);
  assert.deepEqual(await page.evaluate(()=>window.calls.slice(4)),[['plan','resize'],['submit','resize']]);
  await page.keyboard.type('pending');
  await expect(rows).toContainText('>>> pending');
  await page.evaluate(()=>window.replacePrompt());
  await expect(rows).not.toContainText('pending');
  await page.keyboard.press('Enter');
  assert.equal(await page.evaluate(()=>window.calls.length),6);
});

test('what is typed while a command runs waits for it: later commands run in order, Ctrl+C drops them, and a program gets what was typed for it',async t=>{
  const {outputFiles}=await build({entryPoints:[fileURLToPath(new URL('xterm-terminal.mjs',helpers))],
    bundle:true,write:false,globalName:'Widgets',loader:{'.css':'text'}});
  const browser=await chromium.launch({executablePath:process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH||undefined});
  t.after(()=>browser.close());
  const page=await browser.newPage();
  await page.setContent('<div id="mount" style="width:796px;height:610px"></div>');
  await page.addScriptTag({content:outputFiles[0].text});
  await page.evaluate(()=>{
    window.ran=[]; window.stopped=0;
    window.w=Widgets.createTerminalWidget(document.querySelector('#mount'),{mode:'shell',prompt:()=>'$',
      onInterrupt:()=>{window.stopped++;window.done?.();},
      onSubmit:line=>{window.ran.push(line);return new Promise(resolve=>{window.done=resolve;});}});
    window.w.focus();
  });
  const ran=()=>page.evaluate(()=>window.ran), done=()=>page.evaluate(async()=>{window.done();await new Promise(r=>setTimeout(r,20));});
  await page.keyboard.type('one\ntwoo'); await page.keyboard.press('Backspace'); await page.keyboard.type('\nthree\nfou');
  assert.deepEqual(await ran(),['one']);
  await done(); assert.deepEqual(await ran(),['one','two']);
  await done(); assert.deepEqual(await ran(),['one','two','three']);
  await done(); await page.keyboard.type('r\nfive\nsix\n');
  assert.deepEqual(await ran(),['one','two','three','four']);
  await page.keyboard.press('Control+c'); await page.waitForTimeout(50);
  await page.keyboard.type('seven\nprint(1)\n');
  assert.deepEqual([await ran(),await page.evaluate(()=>window.stopped)],[['one','two','three','four','seven'],1]);
  assert.equal(await page.evaluate(()=>window.w.takeTyped()),'print(1)\r');
  await done(); assert.equal((await ran()).length,5);

  // Several pasted lines stay several, are one command and wait for Enter, also those pasted while another runs
  const paste=text=>page.evaluate(text=>{const data=new DataTransfer();data.setData('text/plain',text);
    document.activeElement.dispatchEvent(new ClipboardEvent('paste',{clipboardData:data,bubbles:true,cancelable:true}));},text);
  const rows=()=>page.evaluate(async()=>{const term=window.w.terminal;await new Promise(r=>term.write('',r));const b=term.buffer.active;
    return Array.from({length:b.baseY+b.cursorY+1},(_,i)=>b.getLine(i).translateToString(true)).slice(-3);});
  await paste('cd app\r\nnpm install\n'); await page.keyboard.press('Home'); await page.keyboard.type('x=1; '); await page.keyboard.press('End');
  assert.equal((await ran()).length,5);
  assert.deepEqual((await rows()).slice(-2),['$ x=1; cd app','npm install']);
  await page.keyboard.press('Enter'); await paste('one\ntwo');
  await done(); await page.keyboard.press('Enter');
  assert.deepEqual((await ran()).slice(5),['x=1; cd app\nnpm install','one\ntwo']);
});
