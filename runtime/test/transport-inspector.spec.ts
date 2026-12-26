import {test,expect,type Page} from '@playwright/test';
import {build} from '../../scripts/lib/esbuild.ts';
const compiled=await build({stdin:{contents:"export {mountUtility} from './runtime/src/utility.ts';export {createTransportBinding} from './runtime/src/transport.ts';",resolveDir:new URL('../..',import.meta.url).pathname,loader:'ts'},bundle:true,format:'iife',globalName:'Inspector',platform:'browser',write:false});
interface InspectorPeerLink {
  peer: string;
  since: number;
  reasons: string[];
  facts: Record<string, never>;
  token: string;
  address: string;
}
interface InspectorAgent {
  id: string;
  handle: string;
  bio: string;
  public_key: string;
  kind: string;
  is_primary: boolean;
  granted_at: number;
}
interface InspectorRoster {
  primary_agent_id: string | null;
  agents: InspectorAgent[];
  live: Record<string, boolean>;
}
interface InspectorAdmissionMember {
  publicKey: string;
  self?: boolean;
  via: string;
  subject: string;
  label: string;
  accountId?: string;
  email?: string;
  activation?: string;
  administrator?: boolean;
}
interface InspectorAdmissionState {
  accounts?: string[];
  members: InspectorAdmissionMember[];
}
interface InspectorGlobal {
  createTransportBinding: typeof import('../src/transport.ts').createTransportBinding;
  mountUtility: typeof import('../src/utility.ts').mountUtility;
}
interface InspectorWindow extends Window {
  Inspector?: InspectorGlobal;
  reads?: number;
  hostReads?: number;
  listeners?: Set<(links: InspectorPeerLink[]) => void>;
  binding?: ReturnType<typeof import('../src/transport.ts').createTransportBinding>;
  peers?: string[];
  reasons?: string[];
  links?: () => InspectorPeerLink[];
  push?: () => void;
  source?: unknown;
  roster?: InspectorRoster;
  rosterListeners?: Set<(roster: InspectorRoster) => void>;
  dispose?: () => void;
}
// The page's session: its peer mesh lists the direct links (`session.peers`, pushing each change) and its owner serves the admission state.
async function fixture(page:Page,registered=true,roster:InspectorAgent[]=[],admission:InspectorAdmissionState|null=null){
 await page.route('https://inspector.test/**',route=>route.fulfill({contentType:'text/html',body:'<!doctype html><title>Transport inspector</title><body><button>App</button></body>'}));
 await page.goto('https://inspector.test/');await page.addScriptTag({content:compiled.outputFiles[0].text});
 await page.evaluate(([registered,roster,admission])=>{
  const w=window as InspectorWindow;w.reads=0;w.hostReads=0;
  const listeners=new Set<(links:InspectorPeerLink[])=>void>();w.listeners=listeners;
  const binding=w.Inspector!.createTransportBinding();w.binding=binding;
  w.peers=['a'.repeat(3904)];w.reasons=['neighbour'];
  const links=():InspectorPeerLink[]=>(w.peers??[]).map(peer=>({peer,since:1,reasons:w.reasons??[],facts:{},token:'DO_NOT_DISPLAY',address:'DO_NOT_DISPLAY'}));
  w.links=links;
  w.push=()=>{for(const fn of listeners)fn(links());};
  const source={peers:{enabled:true,list(){w.reads=(w.reads??0)+1;return links();},onChange(fn:(links:InspectorPeerLink[])=>void){listeners.add(fn);return()=>listeners.delete(fn);}},
   extensions:{async call(name:string){if(name==='admission.state')return admission??{members:[]};throw Error('unknown');},subscribe(){return()=>{};}}};
  w.source=source;
  if(registered)binding.api.install(source as Parameters<typeof binding.api.install>[0]);
  const noop=()=>()=>{};
  w.roster={primary_agent_id:null,agents:roster,live:{}};
  const rosterListeners=new Set<(r:InspectorRoster)=>void>();w.rosterListeners=rosterListeners;
  const agents={snapshot:()=>w.roster!,onChange(fn:(r:InspectorRoster)=>void){rosterListeners.add(fn);return()=>rosterListeners.delete(fn);}};
  const inspector = w.Inspector!;
  w.dispose=inspector.mountUtility({transport:binding.api,agents,identity:{base:'https://inspector.test/',version:1,publication:null,managementUrl:'https://inspector.test/manage'},publication:{pinned:false,onUpdate:noop},installation:{status:()=>({state:'unavailable',platform:'desktop'}),on:noop},sensors:{status:()=>({active:[],pending:[]}),on:noop,stopAll:()=>0}} as unknown as Parameters<typeof inspector.mountUtility>[0]);
  w.fetch=()=>{w.hostReads=(w.hostReads??0)+1;throw Error('MUST_NOT_FETCH');};w.WebSocket=class{constructor(){w.hostReads=(w.hostReads??0)+1;throw Error('MUST_NOT_OPEN_SOCKET');}} as unknown as typeof WebSocket;
 },[registered,roster,admission] as const);
}
async function openSync(page: Page) {
  await page.getByRole('button',{name:'Page options',exact:true}).click();
  await page.getByRole('button',{name:/Sync & connections/}).click();
}
test('Page options shows the page\'s direct links from its mesh, follows pushes and never polls',async({page})=>{
 await page.clock.install();await fixture(page);
 await page.clock.fastForward(3600_000);expect(await page.evaluate(()=>(window as InspectorWindow).reads)).toBeLessThanOrEqual(2);
 await openSync(page);
 const inspector=page.getByRole('region',{name:'Application connections'});
 await expect(inspector.locator('[aria-live=polite]')).toHaveText('Connected directly to 1 device. Changes travel over these links and through the page\'s service.');
 await expect(inspector).toContainText('Device 1');await expect(inspector).toContainText('Direct connection · a neighbour on this page');
 await expect(inspector).not.toContainText('DO_NOT_DISPLAY');await expect(inspector).not.toContainText('a'.repeat(3904));
 const reads=await page.evaluate(()=>(window as InspectorWindow).reads ?? 0);await page.clock.fastForward(3600_000);expect(await page.evaluate(()=>(window as InspectorWindow).reads)).toBe(reads);
 await inspector.getByRole('button',{name:'Refresh connection details'}).click();await expect.poll(()=>page.evaluate(()=>(window as InspectorWindow).reads)).toBe(reads+1);
 await page.evaluate(()=>{const w=window as InspectorWindow;w.reasons=['group:window:3','requested'];w.push?.();});
 await expect(inspector).toContainText('Direct connection · shares an open window, in your call');await expect(inspector).not.toContainText('window:3');
 await page.evaluate(()=>{const w=window as InspectorWindow;w.peers=[];w.push?.();});
 await expect(inspector).toContainText('No direct connections.');
 await expect(inspector).not.toContainText('Device 1');expect(await page.evaluate(()=>(window as InspectorWindow).hostReads)).toBe(0);
 await page.keyboard.press('Escape');await expect(page.getByRole('button',{name:'Page options',exact:true})).toBeFocused();
});
test('a link to a page agent shows its public handle, follows roster changes and never the key',async({page})=>{
 await fixture(page,true,[{id:'ag',handle:'notekeeper',bio:'',public_key:'a'.repeat(3904),kind:'workspace',is_primary:true,granted_at:0}]);
 await openSync(page);
 const inspector=page.getByRole('region',{name:'Application connections'});
 await expect(inspector.getByRole('list',{name:'Direct connections'})).toContainText('@notekeeper');await expect(inspector).toContainText('Direct connection');
 // The agent's link is a direct one; only the scope note names the service's relaying
 await expect(inspector.getByRole('list',{name:'Direct connections'})).not.toContainText('relay');await expect(inspector).not.toContainText('a'.repeat(3904));
 await page.evaluate(()=>{const w=window as InspectorWindow;w.roster={...w.roster!,agents:[]};for(const fn of w.rosterListeners??[])fn(w.roster);});
 await expect(inspector).toContainText('Device 1');await expect(inspector).not.toContainText('@notekeeper');
});
test('admission state names the viewer\'s other devices and other members by verified email, never by key',async({page})=>{
 const own='a'.repeat(3904),friend='b'.repeat(3904),guest='c'.repeat(3904),self='f'.repeat(3904);
 await fixture(page,true,[],{accounts:['acct-owner'],members:[{publicKey:self,self:true,via:'attested',subject:'device',label:'Browser device',accountId:'acct-owner'},
  {publicKey:own,via:'attested',subject:'device',label:'Browser device',accountId:'acct-owner',email:'owner@example.test',activation:String(Date.UTC(2026,10,3,12)),administrator:true},
  {publicKey:friend,via:'invited',subject:'device',label:'Browser device',accountId:'acct-friend',email:'friend@example.test'},
  {publicKey:guest,via:'invited',subject:'device',label:'Browser device',accountId:'acct-guest'}]});
 await page.evaluate(([own,friend,guest])=>{const w=window as InspectorWindow;w.peers=[own,friend,guest];w.push?.();},[own,friend,guest]);
 await openSync(page);
 const list=page.getByRole('region',{name:'Application connections'}).getByRole('list',{name:'Direct connections'});
 await expect(list.getByRole('listitem')).toHaveCount(3);
 await expect(list.getByRole('listitem').nth(0)).toContainText(/Your other device \(added .*2026\)/);
 await expect(list.getByRole('listitem').nth(0).getByTitle(/^Administrator/)).toHaveText('Admin');
 await expect(list.getByRole('listitem').nth(1)).toContainText('friend@example.test');await expect(list.getByRole('listitem').nth(1)).not.toContainText('Admin');await expect(list.getByRole('listitem').nth(2)).toContainText('Member 1');
 for(const key of[own,friend,guest])await expect(page.getByRole('region',{name:'Application connections'})).not.toContainText(key.slice(0,8));
});
test('without a registered session the details are unavailable and nothing is read',async({page})=>{
 await fixture(page,false);await openSync(page);
 const inspector=page.getByRole('region',{name:'Application connections'});await expect(inspector).toContainText('This page makes no direct connections.');
 await expect(inspector.getByRole('button',{name:'Refresh connection details'})).toBeDisabled();expect(await page.evaluate(()=>(window as InspectorWindow).reads)).toBe(0);
});
