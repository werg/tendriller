import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { once } from 'node:events';
import { readFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { fileURLToPath } from 'node:url';
import { gunzipSync } from 'node:zlib';
import test from 'node:test';
import { chromium, expect } from '@playwright/test';
import { build } from 'esbuild';

const desktop = new URL('../../../docs/tutorial/templates/desktop/',import.meta.url);
const helpers = new URL('../../shared/helpers/',desktop);
const piskelAsset = JSON.parse(await readFile(new URL('art.json',desktop),'utf8'));
const piskelDocument = gunzipSync(Buffer.from(piskelAsset.data,'base64')).toString('utf8');
const digest = text => createHash('sha256').update(text).digest('hex');
assert.equal(digest(piskelDocument),piskelAsset.digest);
const bridge = piskelDocument.match(/<script>(\(function installDesktopBridge[\s\S]+?\)\(\);)\(function installAppTheme/)?.[1];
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
      const session = {async submit(intent) {
        const done = await json('/submit?tab='+tabId,intent);
        return {materialized:async()=>done,finalized:()=>settled(intent.operationId,done)};
      },operations:{async get(operationId) {
        return manual ? {finalized:()=>settled(operationId)} : null;
      }}};
      async function refresh() {
        const state = await json('/state');
        if (!state) return;
        if (!mounted) mounted = gui.mount(document.querySelector('main'),state,notice=>{
          document.querySelector('#notice').textContent=notice?.text || '';
        });
        else mounted.update(state);
      }
      const gui = sharedGui({os,session,tabId,allowOrdered:()=>!!window.highTrust,canWrite:()=>true,refresh,focus(){},onPoint(){},page:project,
        loadApp:async id=>{window.loadCount=(window.loadCount??0)+1;if(id!==app.id)throw Error('Incorrect app');return app;},
        async open(args) { await json('/open',args); await refresh(); },
      });
      window.fixture = {open:()=>gui.launch(app),list:()=>saves.list(),async read(record) {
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

test('the same format-neutral browser path round trips and merges published Piskel images',{timeout:60000},async () => {
  const app = {id:'art',title:'Piskel',project:'json',build:piskelAsset.digest,document:piskelDocument};
  await withStudio(app,async ({pages:[a,b],points,hold,queued,release}) => {
    async function draw(page,x,y) {
      const iframe = page.locator('main iframe:not([inert])').first();
      await iframe.scrollIntoViewIfNeeded();
      const view = await (await iframe.elementHandle()).contentFrame();
      await view.waitForFunction(([x,y])=>{
        const drawer = window.pskl?.app?.drawingController;
        if (!drawer) return false;
        const at = drawer.getScreenCoordinates(x,y);
        return document.elementFromPoint(at.x,at.y)?.closest('#drawing-canvas-container');
      },[x,y],{timeout:10000});
      const at = await view.evaluate(([x,y])=>window.pskl.app.drawingController.getScreenCoordinates(x,y),[x,y]);
      await iframe.click({position:at});
      assert.equal(await view.evaluate(([x,y])=>window.pskl.app.piskelController.getCurrentFrame().getPixel(x,y),[x,y]),0xff000000);
    }
    hold();
    await draw(b,5,5);
    await queued();
    await draw(a,9,7);
    await count(a,'2 / 2');
    release();
    await Promise.all([count(a,'3 / 3'),count(b,'3 / 3')]);
    for (const page of [a,b]) {
      const handle = await page.locator('main iframe:not([inert])').first().elementHandle();
      const view = await handle.contentFrame();
      for (const theme of ['dark','light']) {
        await page.evaluate(value=>{document.documentElement.dataset.theme=value},theme);
        await view.waitForFunction(value=>getComputedStyle(document.documentElement).colorScheme===value,theme);
      }
      const pixels = await view.evaluate(()=>{
        const canvas = window.pskl.app.piskelController.getCurrentFrame();
        return [canvas.getPixel(5,5),canvas.getPixel(9,7)];
      });
      assert.deepEqual(pixels,[0xff000000,0xff000000]);
    }
    assert.equal(points().at(-1).action.kind,'merge');
  });
});

for (const [id, actions] of [
  ['puzzles',null],
  ['puzzle-net',[['click',30,30,0],['click',70,30,0]]],
  ['qt',[['Set rotation 1 to 5°'],['Set rotation 2 to 3°']]],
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
      for(const action of actions){
        await view.request('perform',null,null,action);
        const point=await view.request('save');
        if(app.id==='nethack' && (!point.action.executable || JSON.stringify(point.action.command)!==JSON.stringify(action)))
          throw Error('Dungeon input was lost at save.');
        expected.push(point.action.observed);
      }
      const result=await frameProcess(app,'/',stage).experiment({
        checkpoint:{build:app.build,state:save.bytes},actions,expected,swap:true,signal:AbortSignal.timeout(80000)
      });
      return {outcome:result.outcome, distinct:new Set(expected).size, frames:document.querySelectorAll('iframe').length};
    };
    }
  `},bundle:true,format:'esm',write:false});
  const server=createServer(async(req,res)=>{
    if(req.url==='/fixture.mjs'){res.setHeader('content-type','text/javascript');return res.end(source.outputFiles[0].contents)}
    if(/^\/[a-z0-9-]+\.json$/.test(req.url))return res.end(await readFile(new URL(req.url.slice(1),desktop)));
    res.setHeader('content-type','text/html');
    res.end('<style>iframe,main{width:1024px;height:720px;border:0}</style><main></main><script type=module src="/fixture.mjs"></script>');
  });
  server.listen(0,'127.0.0.1');
  await once(server,'listening');
  t.after(()=>server.close());
  const browser=await chromium.launch({executablePath:process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH||undefined,args:['--enable-unsafe-swiftshader']});
  t.after(()=>browser.close());
  const page=await browser.newPage();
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
  assert.ok(result.distinct>1);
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
  const pack=JSON.parse(await readFile(new URL('puzzle-net.json',desktop),'utf8'));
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
  await page.click('#sb-settings');
  await page.locator('#settings-pop [data-theme-toggle]').click();
  await check('dark');
  await page.locator('#settings-pop [data-theme-toggle]').click();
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
      assert.equal(await section.getByText('Prompt already answered').isVisible(),!fork);
      const json=section.locator('.process-paths code.two-paths');
      assert.equal(await json.isVisible(),fork);
      if(fork)assert.deepEqual(JSON.parse(await json.innerText()),{passed:48,failed:2});
      const trace=await section.locator('.reducer-trace dl').innerText();
      assert.match(trace,fork?/branch B → print JSON/:/17 ≠ 18 → refuse/);
      assert.equal(await section.evaluate(s=>[s,...s.querySelectorAll('*')].every(e=>!e.clientWidth||e.scrollWidth<=e.clientWidth+1)),true);
    }
    for(const pair of await section.locator('.explain-pair').all()){
      const [left,right]=await pair.locator(':scope > *').evaluateAll(nodes=>nodes.map(el=>el.getBoundingClientRect()));
      assert.ok(width>900 ? right.left>=left.right : right.top>=left.bottom);
    }
  }
});

test('two browsers share a dungeon at idle turns without manual saves',{timeout:120000},async()=>{
  const asset=JSON.parse(await readFile(new URL('nethack.json',desktop),'utf8'));
  const document=gunzipSync(Buffer.from(asset.data,'base64')).toString('utf8');
  assert.equal(digest(document),asset.digest);
  await withStudio({id:'nethack',title:'NetHack',build:asset.digest,document},async({pages:[a,b],points})=>{
    const turn=(page,t)=>frame(page).locator('.status').getByText('T:'+t,{exact:true}).waitFor();
    await turn(b,1);
    await frame(a).locator('body').evaluate(body=>body.ownerDocument.defaultView.focus());
    await a.keyboard.press('.');
    await turn(b,2);
    await frame(b).locator('body').evaluate(body=>body.ownerDocument.defaultView.focus());
    await b.keyboard.press('.');
    await turn(b,3);
    await turn(a,3);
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
