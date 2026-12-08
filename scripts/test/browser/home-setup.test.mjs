import test from 'node:test';
import assert from 'node:assert/strict';
import {chromium} from '@playwright/test';
import {createServer} from 'node:http';
import {build} from 'esbuild';
const helperBundle=()=>build({entryPoints:[new URL('../../../docs/tutorial/shared/helpers/home-setup.mjs',import.meta.url).pathname],bundle:true,format:'esm',platform:'browser',write:false}).then(result=>result.outputFiles[0].text);

test('child device authority requires explicit Home approval and remains scoped to its exact target',async()=>{
  const module=await helperBundle();
  const server=createServer((req,res)=>{res.setHeader('content-type',req.url==='/setup.mjs'?'text/javascript':'text/html');res.end(req.url==='/setup.mjs'?module:'<!doctype html><title>Home device approval</title>');});
  await new Promise(resolve=>server.listen(0,'127.0.0.1',resolve));
  const browser=await chromium.launch({headless:true});
  try {
    for(const viewport of [{width:1280,height:900},{width:390,height:844}]){
      const page=await browser.newPage({viewport});
      await page.goto(`http://127.0.0.1:${server.address().port}`);
      await page.evaluate(async()=>{
        const {approveHomeDevice}=await import('/setup.mjs');
        window.endorsements=[];window.requests=[];
        const request={origin:'https://notes.example',logId:'a'.repeat(64),publicKey:'b'.repeat(3904),wrapKey:'c'.repeat(2368),nonce:'d'.repeat(32)};
        const session={logId:'e'.repeat(64),extensions:{call:async()=>({publicKey:'11'.repeat(1952)})},onChange:()=>()=>{},authority:{
          query:async q=>q.kind==='controllers'?{epoch:'root',controllers:['11'.repeat(1952)],threshold:1}:window.endorsements.length>0,
          endorse:async input=>{window.endorsements.push(input);return {id:'f'.repeat(64),operation:{materialized:async()=>({outcome:'accepted'})}}},
        }};
        window.start=()=>{window.requests.push(approveHomeDevice(session,request).then(generation=>({generation}),error=>({error:error.message})));};
        window.start();
      });
      await page.getByRole('dialog',{name:'Allow this browser to open the page?'}).waitFor();
      assert.equal(await page.evaluate(()=>window.endorsements.length),0);
      await page.getByRole('button',{name:'Decline',exact:true}).click();
      assert.match((await page.evaluate(()=>window.requests[0])).error,/not approved/);
      assert.equal(await page.evaluate(()=>window.endorsements.length),0);
      await page.evaluate(()=>window.start());
      await page.getByRole('button',{name:'Approve for this page',exact:true}).click();
      assert.equal((await page.evaluate(()=>window.requests[1])).generation,'f'.repeat(64));
      const [input]=await page.evaluate(()=>window.endorsements);
      assert.deepEqual(input.command.grant,{nonce:'d'.repeat(32),publicKey:'b'.repeat(3904),wrapKey:'c'.repeat(2368),device:'11'.repeat(1952),capabilities:['member'],audiences:['a'.repeat(64)],outbox:[]});
      assert.equal(await page.getByRole('dialog').count(),0);
      await page.close();
    }
  } finally {await browser.close();await new Promise(resolve=>server.close(resolve));}
});
