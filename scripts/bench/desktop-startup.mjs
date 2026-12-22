// Measure features a visitor can actually use. The loopback mode exercises a
// published directory with no log service. Live mode also requires room sync.
import { chromium } from '@playwright/test';
import { createServer } from 'node:http';
import { gzipSync } from 'node:zlib';
import { readdir, readFile } from 'node:fs/promises';
import { extname, join } from 'node:path';
import assert from 'node:assert/strict';

const target = process.argv[2];
if (!target) throw Error('Pass a Desktop URL or the path to its built dist directory');
const local = !/^https?:/.test(target);
const targets = { visible:500, interactive:2000, returning:300, cachedApp:100 };
async function fixture(dir) {
  const files = new Map();
  // Prepare compressed files before starting the timer. No filesystem
  // lookup is based on a client-supplied path.
  for (const name of await readdir(dir,{recursive:true})) {
    const type = {'.mjs':'text/javascript','.json':'application/json','.html':'text/html',
      '.wasm':'application/wasm','.png':'image/png','.webp':'image/webp'}[extname(name)];
    if (!type) continue;
    let data = await readFile(join(dir,name));
    if (name==='configuration.json') {
      const config = JSON.parse(data);
      config.page_url='http://127.0.0.1/';
      delete config.serviceOrigin;
      data=Buffer.from(JSON.stringify(config));
    }
    files.set('/'+name,{type,data:gzipSync(data,{level:1})});
  }
  const server=createServer((req,res)=>{
    const file=files.get(req.url);
    if (!file) return res.writeHead(404).end();
    res.writeHead(200,{'content-type':file.type,'content-encoding':'gzip',
      'content-security-policy':"connect-src 'self'",'cache-control':file.type==='text/html'?'no-store':'private,max-age=300'});
    res.end(file.data);
  });
  await new Promise(resolve=>server.listen(0,'127.0.0.1',resolve));
  return server;
}
const server=local ? await fixture(target) : null;
const url=new URL(local ? 'http://127.0.0.1:'+server.address().port+'/index.html' : target);
url.hash='computer-section';
const browser=await chromium.launch();
try {
  const context=await browser.newContext({viewport:{width:1380,height:940},serviceWorkers:local?'block':'allow'});
  const results=[];
  for(const visit of ['cold','returning']){
    const page=await context.newPage();
    page.setDefaultTimeout(120000);
    page.on('pageerror',error=>console.error(error.message.slice(0,200)));
    if(local){
      const cdp=await context.newCDPSession(page);
      await cdp.send('Network.enable');
      await cdp.send('Network.emulateNetworkConditions',{offline:false,latency:30,
        downloadThroughput:5_000_000,uploadThroughput:1_250_000});
    }
    await page.goto(url.href,{waitUntil:'commit'});
    const wait = name => page.waitForFunction(n=>performance.getEntriesByName('desktop.'+n).length>0,name);
    await wait('interactive');
    await wait('shell-visible');
    await wait('app-cached');
    if (await page.evaluate(()=>!!document.body.moveBefore)) await wait('app-prepared');
    await page.evaluate(()=>{
      // Before the workspace connects the VM is private, so Fifteen opens in this browser
      if (document.documentElement.dataset.osMode==='shared') throw Error('Expected private launch');
      document.querySelector('#try-history').click();
    });
    await wait('app-ready');
    const win=page.locator('.wm-window.local[data-local-app="fifteen"]');
    const puzzle=win.frameLocator('iframe').first();
    await puzzle.locator('#puzzlecanvas').waitFor();
    await win.locator('.local-history output').filter({hasText:'1 / 1'}).waitFor();
    await puzzle.locator('#new').click();
    await win.locator('.local-history output').filter({hasText:'2 / 2'}).waitFor();
    if(!local) await wait('session-ready');
    const timings=await page.evaluate(()=>{
      const mark=n=>performance.getEntriesByName('desktop.'+n)[0];
      const app=/** @type {PerformanceMark} */ (mark('app-ready')).detail;
      const nav=/** @type {PerformanceNavigationTiming} */ (performance.getEntriesByType('navigation')[0]);
      return {version:window.__TENDRIL__?.version,firstByte:nav.responseStart,worker:nav.workerStart>0,
        firstPaint:performance.getEntriesByName('first-contentful-paint')[0]?.startTime,visible:mark('shell-visible').startTime,
        interactive:mark('interactive').startTime,prepared:mark('app-prepared')?.startTime,app:app.id,cached:app.cached,cachedApp:app.elapsedMs,
        room:mark('session-ready')?.startTime};
    });
    assert.equal(timings.app,'fifteen');
    assert.equal(timings.cached,true);
    console.log(JSON.stringify({visit,...timings}));
    results.push(timings);
    await page.close();
  }
  const measured={visible:results[0].visible,interactive:results[0].interactive,
    returning:results[1].interactive,cachedApp:Math.max(...results.map(r=>r.cachedApp))};
  const missed=Object.keys(targets).filter(key=>measured[key]>=targets[key]);
  console.log(JSON.stringify({mode:local?'static 40 Mbps, 30 ms':'live',measured,targets,missed}));
  if(missed.length) process.exitCode=1;
} finally {
  await browser.close();
  server?.close();
}
