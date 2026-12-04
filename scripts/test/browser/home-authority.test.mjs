import test from 'node:test';
import assert from 'node:assert/strict';
import {createServer} from 'node:http';
import {build} from 'esbuild';
import {chromium} from '@playwright/test';

test('Home checks grants in bounded batches without exposing unchecked removal controls',async()=>{
  const bundled=await build({entryPoints:[new URL('../../../docs/tutorial/shared/helpers/home-authority.mjs',import.meta.url).pathname],bundle:true,format:'esm',platform:'browser',write:false});
  const browser=await chromium.launch({headless:true});
  try{
    const page=await browser.newPage();
    await page.goto('about:blank');
    await page.evaluate(async code=>{
      const {mountHomeAuthority}=await import(URL.createObjectURL(new Blob([code],{type:'text/javascript'})));
      const local='11'.repeat(1952),grants={};
      for(let i=1;i<=9;i++)grants[i.toString(16).padStart(64,'0')]={grant:{publicKey:'22'.repeat(1952),wrapKey:'33'.repeat(1184),audiences:[i.toString(16).padStart(64,'0')],capabilities:['member'],outbox:[]}};
      window.checks=[];window.releases=[];window.checked=[];
      let view={grants};
      window.dropGrants=()=>{view={grants:{}};window.refreshPanel();};
      window.restoreGrants=()=>{view={grants};window.refreshPanel();};
      const session={logId:'a'.repeat(64),query:async()=>({value:view}),extensions:{call:async name=>name.endsWith('proposals')?[]:{publicKey:local,members:[]}},onChange(fn){window.refreshPanel=fn;return()=>{};},authority:{query:async q=>{
        if(q.kind==='controllers')return{epoch:'root',controllers:[local],threshold:1};
        window.checks.push(q.generation);
        await new Promise(resolve=>window.releases.push(()=>{window.checked.push(q.generation);resolve();}));
        return grants[q.generation].grant;
      }}};
      window.panel=mountHomeAuthority(session,null,{pageName:id=>'Page '+Number.parseInt(id,16)});
    },bundled.outputFiles[0].text);
    await page.waitForFunction(()=>window.checks.length===4,null,{timeout:5000});
    assert.equal(await page.evaluate(()=>typeof window.refreshPanel),'function','changes are observed before the first grant batch completes');
    await page.evaluate(()=>window.dropGrants());
    await page.getByText('No connected-page access yet.',{exact:false}).waitFor();
    await page.evaluate(()=>window.releases.splice(0).forEach(release=>release()));
    await page.evaluate(async()=>{window.closePanel=await window.panel;});
    assert.equal(await page.getByRole('button',{name:'Remove access',exact:true}).count(),0,'changes during the initial read supersede its older list');
    await page.evaluate(()=>{window.checks=[];window.checked=[];window.restoreGrants();});
    for(const count of [4,8,9]){
      await page.waitForFunction(count=>window.checks.length===count,count,{timeout:5000});
      assert.equal(await page.getByRole('button',{name:'Remove access',exact:true}).count(),0,'no partial grant list is actionable');
      await page.evaluate(()=>window.releases.splice(0).reverse().forEach(release=>release()));
    }
    await page.getByRole('button',{name:'Remove access',exact:true}).first().waitFor();
    assert.equal(await page.getByRole('button',{name:'Remove access',exact:true}).count(),9);
    assert.equal(await page.evaluate(()=>window.checked.length),9,'every grant is checked before rendering');
    assert.deepEqual(await page.locator('li[data-request] > p').allTextContents(),Array.from({length:9},(_,i)=>'Access enabled · Page '+(i+1)),'completion order does not reorder the list');
    await page.evaluate(()=>window.refreshPanel());
    await page.waitForFunction(()=>window.checks.length===13,null,{timeout:5000});
    await page.evaluate(()=>window.dropGrants());
    await page.getByText('No connected-page access yet.',{exact:false}).waitFor();
    await page.evaluate(()=>window.releases.splice(0).forEach(release=>release()));
    await page.waitForFunction(()=>window.checked.length===13,null,{timeout:5000});
    assert.equal(await page.getByRole('button',{name:'Remove access',exact:true}).count(),0,'a late batch cannot restore the superseded grant list');
    assert.equal(await page.evaluate(()=>window.checks.length),13,'superseded refresh does not start another batch');
    await page.evaluate(()=>window.closePanel());
  }finally{await browser.close();}
});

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
        const session={logId:source,extensions:{call:async()=>({publicKey,members:[{publicKey,label:'My laptop'},{publicKey:'44'.repeat(1952),label:'My phone'}]})},query:async()=>({value:view}),onChange(fn){listeners.add(fn);return()=>listeners.delete(fn);},authority:{
          query:async q=>q.kind==='controllers'?{epoch:'root',controllers:[publicKey],threshold:1}:q.kind==='grant'?view.grants[q.generation]?.grant:null,
          endorse:async input=>{window.endorsements.push(input);if(window.networkUncertain){window.networkUncertain=false;throw Error('Reply uncertain; retry this exact proposal');}const id=homeAuthorityProposal(source,{source,command:input.command}).generation;view.votes[id]=[publicKey];if(input.command.action==='revoke')delete view.grants[input.command.generation];return{id,operation:{materialized:async()=>({outcome:'accepted'})}};},
        }};
        window.authorityView=view;
        window.refreshPanel=()=>{for(const fn of listeners)fn();};
        window.closePanel=await mountHomeAuthority(session,null);
      });
      await page.getByRole('heading',{name:'Access to connected pages'}).waitFor();
      assert.equal(await page.getByLabel('Import an access request').isVisible(),false);
      await page.getByText('Change who can approve access',{exact:true}).click();
      await page.getByLabel('My phone',{exact:true}).check();
      await page.getByRole('button',{name:'Review manager changes'}).click();
      const managerDraft=JSON.parse(await page.getByLabel('Import an access request').inputValue());
      assert.deepEqual(managerDraft.command.carry,['b'.repeat(64)],'existing access is kept by default');
      assert.equal(managerDraft.command.policy.controllers.length,2,'a known device can be selected without a key');
      await page.getByRole('region',{name:'Review access change'}).getByRole('button',{name:'Cancel',exact:true}).click();
      await page.getByText('Change who can approve access',{exact:true}).click();
      await page.getByRole('button',{name:'Remove access',exact:true}).focus();
      await page.evaluate(()=>window.refreshPanel());
      await page.waitForFunction(()=>document.activeElement?.textContent==='Remove access');
      await page.getByRole('button',{name:'Remove access',exact:true}).click();
      assert.equal(await page.evaluate(()=>window.endorsements.length),0);
      const draft=JSON.parse(await page.getByLabel('Import an access request').inputValue());
      assert.deepEqual(draft.command,{action:'revoke',epoch:'root',generation:'b'.repeat(64)});
      const reviewBox=page.getByRole('region',{name:'Review access change'});
      await reviewBox.getByRole('button',{name:'Remove access',exact:true}).click();
      await page.getByRole('alert').filter({hasText:'Try again'}).waitFor();
      await page.getByRole('button',{name:'Try again',exact:true}).click();
      await page.getByRole('alert').filter({hasText:'Change approved'}).waitFor();
      const attempts=await page.evaluate(()=>window.endorsements);assert.equal(attempts.length,2);assert.deepEqual(attempts[0],attempts[1]);
      assert.equal(attempts[0].operationId,'home-authority-'+draft.generation);
      await page.getByText('Advanced access settings',{exact:true}).click();
      await page.getByLabel('Import an access request').fill(JSON.stringify({...draft,source:'c'.repeat(64)}));
      await page.getByRole('button',{name:'Review imported request',exact:true}).click();
      await page.getByRole('alert').filter({hasText:'could not be verified'}).waitFor();
      assert.equal(await reviewBox.isVisible(),false);
      await page.getByText('Change who can approve access',{exact:true}).click();
      await page.getByText('Advanced: enter device keys',{exact:true}).click();
      await page.getByLabel('Manager device keys',{exact:false}).fill('44'.repeat(1952));
      await page.getByLabel('Approvals needed for access changes').fill('1');
      assert.equal(await page.getByLabel('Keep existing device and team access').isChecked(),true);
      await page.getByRole('button',{name:'Review manager changes'}).click();
      const rotation=JSON.parse(await page.getByLabel('Import an access request').inputValue());
      assert.equal(rotation.command.action,'rotate');assert.deepEqual(rotation.command.carry,[]);assert.deepEqual(rotation.command.policy,{controllers:['44'.repeat(1952)],threshold:1});
      assert.equal(await page.evaluate(()=>window.endorsements.length),2,'reviewing a manager replacement never signs it');
      assert.equal(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth),true,'authority controls fit the viewport');
      await page.evaluate(()=>{window.authorityView.grants['c'.repeat(64)]={epoch:'root',grant:{publicKey:'11'.repeat(1952),wrapKey:'22'.repeat(1184),nonce:'66'.repeat(16),capabilities:['member'],audiences:'any',outbox:[]}};window.refreshPanel();});
      await page.getByRole('alert').filter({hasText:'Connected-page access changed'}).waitFor();
      assert.equal(await page.getByRole('button',{name:'Approve change',exact:true}).isDisabled(),true,'a stale manager review cannot silently drop newly added access');
      await page.evaluate(()=>window.closePanel());assert.equal(await page.getByRole('region',{name:'Connected page access'}).count(),0);
      await page.close();
    }
  }finally{await browser.close();await new Promise(resolve=>server.close(resolve));}
});

test('grouped browser removal recognizes a saved approval after a lost reply on desktop and phone',async()=>{
  const bundled=await build({entryPoints:[new URL('../../../docs/tutorial/shared/helpers/home-authority.mjs',import.meta.url).pathname],bundle:true,format:'esm',platform:'browser',write:false});
  const browser=await chromium.launch();
  try{for(const viewport of [{width:1280,height:900},{width:390,height:844}]){
    const page=await browser.newPage({viewport});await page.goto('about:blank');
    await page.evaluate(async code=>{
      const {mountHomeAuthority,homeAuthorityProposal}=await import(URL.createObjectURL(new Blob([code],{type:'text/javascript'})));
      const local='11'.repeat(1952),device='22'.repeat(1952),view={votes:{},grants:{},retiredDevices:{}};
      for(const id of ['a','b'])view.grants[id.repeat(64)]={epoch:'root',grant:{device,publicKey:(id==='a'?'33':'44').repeat(1952),wrapKey:'55'.repeat(1184),nonce:'66'.repeat(16),capabilities:['member'],audiences:[id.repeat(64)],outbox:[]}};
      window.requests=[];
      const session={logId:'c'.repeat(64),query:async()=>({value:view}),onChange:()=>()=>{},extensions:{call:async name=>name.endsWith('proposals')?[]:{publicKey:local,members:[{publicKey:device,label:'Travel laptop'}]}},authority:{query:async q=>q.kind==='controllers'?{epoch:'root',controllers:[local],threshold:1}:view.retiredDevices[device]?null:view.grants[q.generation]?.grant,endorse:async input=>{window.requests.push(input);view.retiredDevices[input.command.device]=true;const id=homeAuthorityProposal('c'.repeat(64),{source:'c'.repeat(64),command:input.command}).generation;view.votes[id]=[local];throw Error('Network failed after saving approval');}}};
      await mountHomeAuthority(session,null,{pageName:id=>id.startsWith('a')?'Notes':'Calendar'});
    },bundled.outputFiles[0].text);
    assert.equal(await page.locator('li strong').filter({hasText:'Travel laptop'}).count(),1);
    await page.getByText('2 active page entries',{exact:true}).waitFor();
    await page.getByRole('button',{name:'Retire page access',exact:true}).click();
    assert.equal(await page.evaluate(()=>window.requests.length),0);
    await page.getByRole('region',{name:'Review access change'}).getByRole('button',{name:'Remove access',exact:true}).click();
    await page.getByText('0 active page entries · Retired',{exact:true}).waitFor();
    const [request]=await page.evaluate(()=>window.requests);
    assert.deepEqual(request.command,{action:'retireDevice',epoch:'root',device:'22'.repeat(1952)});
    assert.equal(await page.getByRole('button',{name:'Retire page access',exact:true}).count(),0);
    assert.equal(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth),true);
    await page.close();
  }}finally{await browser.close();}
});
