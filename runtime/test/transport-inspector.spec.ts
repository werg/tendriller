import {test,expect,type Page} from '@playwright/test';
import {build} from 'esbuild';
const compiled=await build({stdin:{contents:"export {mountUtility} from './runtime/src/utility.ts';export {createTransportBinding} from './runtime/src/transport.ts';",resolveDir:new URL('../..',import.meta.url).pathname,loader:'ts'},bundle:true,format:'iife',globalName:'Inspector',platform:'browser',write:false});
// The page's session: its owner serves the direct links (`rtc.links`, pushed as `{ topic: 'rtc' }`) and the admission state.
async function fixture(page:Page,registered=true,roster:any[]=[],admission:any=null){
 await page.route('https://inspector.test/**',route=>route.fulfill({contentType:'text/html',body:'<!doctype html><title>Transport inspector</title><body><button>App</button></body>'}));
 await page.goto('https://inspector.test/');await page.addScriptTag({content:compiled.outputFiles[0].text});
 await page.evaluate(([registered,roster,admission])=>{
  const w=window as any;w.reads=0;w.hostReads=0;w.listeners=new Set();w.binding=w.Inspector.createTransportBinding();
  w.peers=['a'.repeat(3904)];w.phase='failed';
  w.links=()=>w.peers.map((peerId:string,index:number)=>({connectionId:'link-'+index,peerId,phase:w.phase,kind:w.phase==='connected'?'direct':'relay',reason:w.phase==='failed'?'direct_timeout':null,token:'DO_NOT_DISPLAY',address:'DO_NOT_DISPLAY'}));
  w.push=()=>{for(const fn of w.listeners)fn({topic:'rtc',links:w.links()});};
  w.source={extensions:{async call(name:string){if(name==='rtc.links'){w.reads++;return w.read?w.read():w.links();}if(name==='admission.state')return admission??{members:[]};throw Error('unknown');},subscribe(fn:any){w.listeners.add(fn);return()=>w.listeners.delete(fn);}}};
  if(registered)w.binding.api.install(w.source);
  const noop=()=>()=>{};w.roster={primary_agent_id:null,agents:roster,live:{}};w.rosterListeners=new Set();
  const agents={snapshot:()=>w.roster,onChange(fn:any){w.rosterListeners.add(fn);return()=>w.rosterListeners.delete(fn);}};
  w.dispose=w.Inspector.mountUtility({transport:w.binding.api,agents,identity:{base:'https://inspector.test/',version:1,publication:null,managementUrl:'https://inspector.test/manage'},publication:{pinned:false,onUpdate:noop},installation:{status:()=>({state:'unavailable',platform:'desktop'}),on:noop},sensors:{status:()=>({active:[],pending:[]}),on:noop,stopAll:()=>0}});
  w.fetch=()=>{w.hostReads++;throw Error('MUST_NOT_FETCH');};w.WebSocket=class{constructor(){w.hostReads++;throw Error('MUST_NOT_OPEN_SOCKET');}};
 },[registered,roster,admission] as const);
}
async function openSync(page: Page) {
  await page.getByRole('button',{name:'Page options',exact:true}).click();
  await page.getByRole('button',{name:/Sync & connections/}).click();
}
test('Page options shows the page\'s direct links from its owner, follows pushes and never polls',async({page})=>{
 await page.clock.install();await fixture(page);
 await page.clock.fastForward(3600_000);expect(await page.evaluate(()=>(window as any).reads)).toBeLessThanOrEqual(2);
 await openSync(page);
 const inspector=page.getByRole('region',{name:'Application connections'});
 await expect(inspector).toContainText('No direct connections.');await expect(inspector).toContainText('Device 1');
 await expect(inspector).toContainText('Via the page\'s relay (a direct connection timed out)');
 await expect(inspector).not.toContainText('DO_NOT_DISPLAY');await expect(inspector).not.toContainText('a'.repeat(3904));
 const reads=await page.evaluate(()=>(window as any).reads);await page.clock.fastForward(3600_000);expect(await page.evaluate(()=>(window as any).reads)).toBe(reads);
 await inspector.getByRole('button',{name:'Refresh connection details'}).click();await expect.poll(()=>page.evaluate(()=>(window as any).reads)).toBe(reads+1);
 await page.evaluate(()=>{const w=window as any;w.phase='connecting';w.push();});
 await expect(inspector).toContainText('Connecting directly…');await expect(inspector).toContainText('Connecting directly…');
 await page.evaluate(()=>{const w=window as any;w.phase='connected';w.push();});
 await expect(inspector.locator('[aria-live=polite]')).toHaveText('Connected directly to 1 device. Your changes sync through the page\'s service.');
 await expect(inspector).toContainText('Direct connection');
 await page.evaluate(()=>{const w=window as any;w.peers=[];w.push();});
 await expect(inspector).not.toContainText('Device 1');expect(await page.evaluate(()=>(window as any).hostReads)).toBe(0);
 await page.keyboard.press('Escape');await expect(page.getByRole('button',{name:'Page options',exact:true})).toBeFocused();
});
test('a link to a page agent shows its public handle, follows roster changes and never the key',async({page})=>{
 await fixture(page,true,[{id:'ag',handle:'notekeeper',bio:'',public_key:'a'.repeat(3904),kind:'workspace',is_primary:true,granted_at:0}]);
 await page.evaluate(()=>{const w=window as any;w.phase='connected';w.push();});
 await openSync(page);
 const inspector=page.getByRole('region',{name:'Application connections'});
 await expect(inspector.getByRole('list',{name:'Direct connections'})).toContainText('@notekeeper');await expect(inspector).toContainText('Direct connection');
 await expect(inspector).not.toContainText('relay');await expect(inspector).not.toContainText('a'.repeat(3904));
 await page.evaluate(()=>{const w=window as any;w.roster={...w.roster,agents:[]};for(const fn of w.rosterListeners)fn(w.roster);});
 await expect(inspector).toContainText('Device 1');await expect(inspector).not.toContainText('@notekeeper');
});
test('admission state names the viewer\'s other devices and other members by verified email, never by key',async({page})=>{
 const own='a'.repeat(3904),friend='b'.repeat(3904),guest='c'.repeat(3904),self='f'.repeat(3904);
 await fixture(page,true,[],{accounts:['acct-owner'],members:[{publicKey:self,self:true,via:'attested',subject:'device',label:'Browser device',accountId:'acct-owner'},
  {publicKey:own,via:'attested',subject:'device',label:'Browser device',accountId:'acct-owner',email:'owner@example.test',activation:String(Date.UTC(2026,10,3,12)),administrator:true},
  {publicKey:friend,via:'invited',subject:'device',label:'Browser device',accountId:'acct-friend',email:'friend@example.test'},
  {publicKey:guest,via:'invited',subject:'device',label:'Browser device',accountId:'acct-guest'}]});
 await page.evaluate(([own,friend,guest])=>{const w=window as any;w.peers=[own,friend,guest];w.phase='connected';w.push();},[own,friend,guest]);
 await openSync(page);
 const list=page.getByRole('region',{name:'Application connections'}).getByRole('list',{name:'Direct connections'});
 await expect(list.getByRole('listitem')).toHaveCount(3);
 await expect(list.getByRole('listitem').nth(0)).toContainText(/Your other device \(added .*2026\)/);
 await expect(list.getByRole('listitem').nth(0).getByTitle(/^Administrator/)).toHaveText('Admin');
 await expect(list.getByRole('listitem').nth(1)).toContainText('friend@example.test');await expect(list.getByRole('listitem').nth(1)).not.toContainText('Admin');await expect(list.getByRole('listitem').nth(2)).toContainText('Member 1');
 for(const key of[own,friend,guest])await expect(page.getByRole('region',{name:'Application connections'})).not.toContainText(key.slice(0,8));
});
test('the inspector stays readable at 320px without horizontal scrolling',async({page})=>{
 await page.setViewportSize({width:320,height:720});await fixture(page);await openSync(page);
 const inspector=page.getByRole('region',{name:'Application connections'});await expect(inspector).toContainText('Device 1');
 expect(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth)).toBe(true);
 const box=await inspector.boundingBox();expect(box!.x).toBeGreaterThanOrEqual(0);expect(box!.x+box!.width).toBeLessThanOrEqual(320);
});
test('without a registered session the details are unavailable and nothing is read',async({page})=>{
 await fixture(page,false);await openSync(page);
 const inspector=page.getByRole('region',{name:'Application connections'});await expect(inspector).toContainText('This page makes no direct connections.');
 await expect(inspector.getByRole('button',{name:'Refresh connection details'})).toBeDisabled();expect(await page.evaluate(()=>(window as any).reads)).toBe(0);
});
test('disposed menu ignores an outstanding read and removes its report observer',async({page})=>{
 await fixture(page);await page.evaluate(()=>{const w=window as any;w.read=()=>new Promise(resolve=>w.complete=resolve);});
 await openSync(page);await expect.poll(()=>page.evaluate(()=>typeof(window as any).complete)).toBe('function');
 await page.evaluate(()=>{const w=window as any;w.dispose();w.complete([]);});await expect(page.locator('tendril-utility')).toHaveCount(0);
});
