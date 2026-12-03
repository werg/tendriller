import test from 'node:test';
import assert from 'node:assert/strict';
import {createServer} from 'node:http';
import {build} from 'esbuild';
import {chromium} from '@playwright/test';

test('Home native authority reviews revoke and rotation, rejects another root, and retains exact retry IDs on desktop and phone',async()=>{
  const bundled=await build({entryPoints:[new URL('../../../docs/tutorial/shared/helpers/home-authority.mjs',import.meta.url).pathname],bundle:true,format:'esm',platform:'browser',write:false,external:['@tendriller/core/authority','@tendriller/core/admission']});
  const server=createServer((req,res)=>{res.setHeader('content-type',req.url==='/authority.mjs'?'text/javascript':'text/html');res.end(req.url==='/authority.mjs'?bundled.outputFiles[0].text:'<!doctype html><meta name="viewport" content="width=device-width"><title>Home authority</title>');});
  await new Promise(resolve=>server.listen(0,'127.0.0.1',resolve));
  const browser=await chromium.launch({headless:true});
  try {
    for(const viewport of [{width:1280,height:900},{width:390,height:844}]){
      const page=await browser.newPage({viewport});
      await page.goto(`http://127.0.0.1:${server.address().port}`);
      await page.evaluate(async()=>{
        const {mountHomeAuthority,homeAuthorityProposal}=await import('/authority.mjs');
        const source='a'.repeat(64),generation='b'.repeat(64),publicKey='11'.repeat(1952),wrapKey='22'.repeat(1184);
        window.endorsements=[];window.networkUncertain=true;
        const listeners=new Set(),view={votes:{},grants:{[generation]:{epoch:'root',grant:{publicKey,wrapKey,nonce:'33'.repeat(16),capabilities:['member'],audiences:['c'.repeat(64)],outbox:[]}}}};
        const session={logId:source,extensions:{call:async()=>({publicKey})},query:async()=>({value:view}),onChange(fn){listeners.add(fn);return()=>listeners.delete(fn);},authority:{
          query:async q=>q.kind==='controllers'?{epoch:'root',controllers:[publicKey],threshold:1}:q.kind==='grant'?view.grants[q.generation]?.grant:null,
          endorse:async input=>{window.endorsements.push(input);if(window.networkUncertain){window.networkUncertain=false;throw Error('Reply uncertain; retry this exact proposal');}const id=homeAuthorityProposal(source,{source,command:input.command}).generation;view.votes[id]=[publicKey];if(input.command.action==='revoke')delete view.grants[input.command.generation];return{id,operation:{materialized:async()=>({outcome:'accepted'})}};},
        }};
        window.closePanel=await mountHomeAuthority(session,null);
      });
      await page.getByRole('heading',{name:'Home device authority'}).waitFor();
      await page.getByRole('button',{name:'Draft revoke '+ 'b'.repeat(12)}).click();
      assert.equal(await page.evaluate(()=>window.endorsements.length),0);
      const draft=JSON.parse(await page.getByLabel('Exact proposal to review').inputValue());
      assert.deepEqual(draft.command,{action:'revoke',epoch:'root',generation:'b'.repeat(64)});
      await page.getByLabel('Exact proposal to review').fill(JSON.stringify({...draft,source:'c'.repeat(64)}));
      await page.getByRole('button',{name:'Review exact proposal',exact:true}).click();
      await page.getByRole('alert').filter({hasText:'another Home root'}).waitFor();
      assert.equal(await page.getByRole('button',{name:'Endorse reviewed proposal'}).isDisabled(),true);
      await page.getByLabel('Exact proposal to review').fill(JSON.stringify(draft));
      await page.getByRole('button',{name:'Review exact proposal',exact:true}).click();
      await page.getByRole('button',{name:'Endorse reviewed proposal'}).click();
      await page.getByRole('alert').filter({hasText:'Reply uncertain'}).waitFor();
      await page.getByRole('button',{name:'Endorse reviewed proposal'}).click();
      await page.getByRole('alert').filter({hasText:'Endorsement recorded'}).waitFor();
      const attempts=await page.evaluate(()=>window.endorsements);assert.equal(attempts.length,2);assert.deepEqual(attempts[0],attempts[1]);
      assert.equal(attempts[0].operationId,'home-authority-'+draft.generation);
      await page.getByText('Propose controller rotation',{exact:true}).click();
      await page.getByLabel('New controller public signing keys',{exact:false}).fill('44'.repeat(1952));
      await page.getByLabel('New required signatures').fill('1');
      await page.getByRole('button',{name:'Draft controller rotation'}).click();
      const rotation=JSON.parse(await page.getByLabel('Exact proposal to review').inputValue());
      assert.equal(rotation.command.action,'rotate');assert.deepEqual(rotation.command.carry,[]);assert.deepEqual(rotation.command.policy,{controllers:['44'.repeat(1952)],threshold:1});
      assert.equal(await page.evaluate(()=>window.endorsements.length),2,'drafting a controller replacement never signs it');
      assert.equal(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth),true,'authority controls fit the viewport');
      await page.evaluate(()=>window.closePanel());assert.equal(await page.getByRole('region',{name:'Home native authority'}).count(),0);
      await page.close();
    }
  }finally{await browser.close();await new Promise(resolve=>server.close(resolve));}
});
