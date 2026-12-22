import test from 'node:test';
import assert from 'node:assert/strict';
import {chromium} from '@playwright/test';
import {createServer} from 'node:http';
import {build} from '../../lib/esbuild.mjs';
const helperBundle=()=>build({entryPoints:[new URL('../../../docs/tutorial/shared/helpers/home-setup.mjs',import.meta.url).pathname],bundle:true,format:'esm',platform:'browser',write:false}).then(result=>result.outputFiles[0].text);

test('a device that asked to join is let in only after an explicit approval, on Home or on one page as its Home keyring',async()=>{
  const module=await helperBundle();
  const server=createServer((req,res)=>{res.setHeader('content-type',req.url==='/setup.mjs'?'text/javascript':'text/html');res.end(req.url==='/setup.mjs'?module:'<!doctype html><title>Home device approval</title>');});
  await new Promise(resolve=>server.listen(0,'127.0.0.1',resolve));
  const browser=await chromium.launch({headless:true});
  try {
    for(const viewport of [{width:1280,height:900},{width:390,height:844}]){
      const page=await browser.newPage({viewport});
      await page.goto(`http://127.0.0.1:${server.address().port}`);
      await page.evaluate(async()=>{
        const {approveHomeDevice}=await import(/** @type {any} */ ('/setup.mjs'));
        window.calls=[];window.requests=[];
        const session={extensions:{call:async(name,args)=>{window.calls.push([name,...args]);return name==='homePages.approve'?true:{phase:'admitted'};}}};
        window.start=request=>{window.requests.push(approveHomeDevice(session,request).then(value=>({value}),error=>({error:error.message})));};
        window.start({publicKey:'ab12'.repeat(976),accountId:'me@example.test'});
      });
      await page.getByRole('dialog',{name:'Let this device into your Home?'}).waitFor();
      assert.equal(await page.getByLabel('Device code').textContent(),'ab12 ab12 ab12 ab12');
      await page.getByRole('button',{name:'Not now',exact:true}).click();
      assert.match((await page.evaluate(()=>window.requests[0])).error,/not approved/);
      assert.equal(await page.evaluate(()=>window.calls.length),0);
      // Home's own log
      await page.evaluate(()=>window.start({publicKey:'ab12'.repeat(976),accountId:'me@example.test'}));
      await page.getByRole('button',{name:'Let this device in',exact:true}).click();
      assert.deepEqual((await page.evaluate(()=>window.requests[1])).value,{approved:true});
      assert.deepEqual(await page.evaluate(()=>window.calls[0]),['admission.approve','ab12'.repeat(976)]);
      // One of the account's pages, as its Home keyring
      await page.evaluate(()=>window.start({publicKey:'cd34'.repeat(976),accountId:'me@example.test',pageId:'abcdefghijkl',pageTitle:'Notes'}));
      await page.getByRole('dialog',{name:'Let this device open “Notes”?'}).waitFor();
      await page.getByRole('button',{name:'Let this device in',exact:true}).click();
      assert.deepEqual((await page.evaluate(()=>window.requests[2])).value,{approved:true});
      assert.deepEqual(await page.evaluate(()=>window.calls[1]),['homePages.approve','abcdefghijkl','cd34'.repeat(976)]);
      assert.equal(await page.getByRole('dialog').count(),0);
      await page.close();
    }
  } finally {await browser.close();await new Promise(resolve=>server.close(resolve));}
});
