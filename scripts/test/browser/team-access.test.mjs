import test from 'node:test';
import assert from 'node:assert/strict';
import {build} from 'esbuild';
import {chromium} from '@playwright/test';

test('team access preserves drafts on refresh and retries the reviewed device request unchanged',async()=>{
  const bundle=await build({entryPoints:[new URL('../../../docs/tutorial/shared/helpers/team-access.mjs',import.meta.url).pathname],bundle:true,format:'esm',platform:'browser',write:false});
  const browser=await chromium.launch();
  try{const page=await browser.newPage({viewport:{width:390,height:844}});
    await page.goto('about:blank');
    await page.evaluate(async code=>{
      const helpers=await import(URL.createObjectURL(new Blob([code],{type:'text/javascript'})));
      window.calls=[];window.votes={};window.trustAttempts=[];window.sources={};let changed;
      const session={logId:'a'.repeat(64),query:async()=>({value:{admission:{observationSources:window.sources},votes:window.votes}}),onChange:fn=>{changed=fn;return()=>{};},authority:{trust:async input=>{window.trustAttempts.push(input);if(window.trustAttempts.length===1)throw Error('Network failed');const {source,...policy}=input;window.sources[source]=policy;return {materialized:async()=>({outcome:'accepted'})};},query:async q=>q.kind==='controllers'?{epoch:'root',controllers:['11'.repeat(1952)],threshold:2}:null,endorse:async input=>{window.calls.push(input);window.votes[input.operationId.slice(11)]=['11'.repeat(1952)];if(window.calls.length===1)throw Error('Network failed');return {id:input.operationId.slice(11),operation:{materialized:async()=>({outcome:'accepted'})}};}}};
      window.refresh=()=>changed();
      helpers.mountTeamAccessControl(document.body,{session,teams:[{home_log_id:'b'.repeat(64),name:'Research',slug:'research'}]});
      helpers.mountTeamDeviceGrantHelper(document.body,{session,team:{slug:'research'}});
    },bundle.outputFiles[0].text);
    await page.getByRole('combobox',{name:'Access level',exact:true}).selectOption('reader');
    await page.evaluate(()=>window.refresh());
    assert.equal(await page.getByRole('combobox',{name:'Access level',exact:true}).inputValue(),'reader');
    await page.getByRole('button',{name:'Allow team access',exact:true}).click();
    await page.getByRole('button',{name:'Allow access',exact:true}).click();
    await page.getByRole('button',{name:'Try the same request again',exact:true}).click();
    await page.getByRole('status').filter({hasText:'Team access saved'}).waitFor();
    const trusts=await page.evaluate(()=>window.trustAttempts);
    assert.equal(trusts.length,2);assert.deepEqual(trusts[0],trusts[1]);
    assert.deepEqual(trusts[0].capabilities,{'team:reader':{writer:false,administrator:false,publisher:false},'team:member':{writer:false,administrator:false,publisher:false},'team:admin':{writer:false,administrator:false,publisher:false}});
    assert.equal(await page.getByLabel('Teammate device public signing key').isVisible(),false);
    await page.getByText('Advanced: enter device keys',{exact:true}).click();
    await page.getByLabel('Teammate device public signing key').fill('22'.repeat(1952));
    await page.getByLabel('Teammate device encryption key').fill('33'.repeat(1184));
    await page.getByRole('button',{name:'Authorize device',exact:true}).click();
    await page.getByRole('button',{name:'Approve access',exact:true}).click();
    await page.getByRole('alert').filter({hasText:'could not finish connecting'}).waitFor();
    assert.equal(await page.getByLabel('Teammate device public signing key').isDisabled(),true);
    await page.getByRole('button',{name:'Try the same request again',exact:true}).click();
    await page.getByRole('status').filter({hasText:'Your approval is saved'}).waitFor();
    await page.getByRole('status').filter({hasText:'1 of 2 approvals received'}).waitFor();
    const calls=await page.evaluate(()=>window.calls);assert.equal(calls.length,2);assert.deepEqual(calls[0],calls[1]);
    assert.equal(await page.getByLabel('Teammate device public signing key').isDisabled(),false);
    await page.close();
  }finally{await browser.close();}
});
