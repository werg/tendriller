// One workspace lifecycle, no per-page CLI/signing process. The account agent
// and explicit page grants are managed by the public workspace tools.
import {cp,readdir} from 'node:fs/promises';
import {join} from 'node:path';
import {pathToFileURL} from 'node:url';
import {parseArgs} from 'node:util';
import {describeReadiness,requireCreationReady} from '@tendriller/core';
import {requireEmptyPageFolder,requireSlug,workspace,workspaceRoot} from './shared/local.mjs';
export const TEMPLATES=Object.freeze(['notes','inventory','knowledge','call']);
const templateRoot=new URL('./templates/',import.meta.url);
const pageModule=(slug,name)=>import(pathToFileURL(join(workspaceRoot,'pages',slug,name)).href);
const DEFAULT_NAMES=Object.freeze({notes:'Shared notes',inventory:'Shared inventory',knowledge:'Knowledge & AI memory',call:'Live call & notes'});
export async function createPage(slug,{template='notes',name,icon,'theme-color':themeColor}={}) {
 requireSlug(slug);if(!TEMPLATES.includes(template))throw Error(`Choose --template ${TEMPLATES.join(', ')}`);
 const selected=await workspace();
 if(selected.config.pages?.[slug]){const page=await selected.page(slug);return{slug,id:page.id,page_url:page.page_url,resumed:true,next:`npm run init -- ${slug}`};}
 await requireEmptyPageFolder(slug);const origin=selected.config.service;
 requireCreationReady(await describeReadiness(origin),{service:origin});
 const source=new URL(template+'/',templateRoot);
 await requireEmptyPageFolder(slug);
 const cleanIcon=typeof icon==='string'&&icon.trim()?icon.trim():undefined;
 const cleanTheme=typeof themeColor==='string'&&themeColor.trim()?themeColor.trim():undefined;
 const page=await selected.createPage(slug,{name:name??DEFAULT_NAMES[template]??'Shared page',...(cleanIcon?{icon:cleanIcon}:{}),...(cleanTheme?{theme_color:cleanTheme}:{})}),target=join(workspaceRoot,'pages',slug);
 for(const entry of await readdir(source))await cp(new URL(entry,source),join(target,entry),{recursive:true,errorOnExist:true,force:false});
 return{
   slug,id:page.id,page_url:page.page_url,template,
   ...(cleanIcon?{icon:cleanIcon}:{}),
   ...(cleanTheme?{theme_color:cleanTheme}:{}),
   ...(!cleanIcon?{warning:`No favicon set — browsers and the dashboard will fall back to a plain green initial letter. Always choose a recognizable icon that fits the app: pass --icon <emoji|https-url> on page:new, run 'npx tendril --page ${slug} meta \'{"icon":"✨"}\'', or ship a custom <link rel="icon"> in index.html.`}:{}),
   next:`npm run init -- ${slug} (this agent creates the page keys), then npm run deploy -- ${slug}.${!cleanIcon?` Set a recognizable favicon before delivery with npx tendril --page ${slug} meta '{"icon":"..."}'.`:''}`,
 };
}
function parseBoolOption(raw, defaultValue) {
  if (raw === undefined) return defaultValue;
  const s = String(raw).trim().toLowerCase();
  if (s === 'true' || s === '1' || s === 'yes') return true;
  if (s === 'false' || s === '0' || s === 'no') return false;
  throw Error(`Expected boolean (true|false), got "${raw}"`);
}
function parseAuthorityOption(values) {
  const mode = values.authority;
  if (!mode || mode === 'attested') return undefined;
  if (mode === 'open') {
    return {
      mode: 'open',
      openRead: parseBoolOption(values['open-read'], true),
      openWrite: parseBoolOption(values['open-write'], true),
    };
  }
  if (mode === 'multisig') {
    const signers = values.signers ? String(values.signers).split(',').map(s => s.trim()).filter(Boolean) : [];
    const threshold = values.threshold === undefined ? undefined : Number(values.threshold);
    return { mode: 'multisig', signers, ...(threshold === undefined ? {} : { threshold }) };
  }
  throw Error('Choose --authority attested, multisig, or open');
}
/**
 * Optional genesis choices for an agent-created page: `--admission-schedule` takes one history
 * policy (`{"kind":"signed-frontier","signer":"<pk>"}`) or a full `[{effectiveAfterMs,policy}]`
 * schedule; `--seals` takes `{"reducers":[topic,...],"paths":[{topic,path,mode}]}` and is irreversible;
 * `--signal-policy writers|readers|open` says who may publish presence/live signals (default writers);
 * `--snapshot-trust verify|administrators|none` says whose snapshot bundles a new device adopts
 * without replaying history (default verify; see docs/SECURITY_SCENARIOS.md).
 */
function parseGenesisOptions(values) {
  const json = (flag) => { try { return JSON.parse(values[flag]); } catch { throw Error(`--${flag} takes JSON`); } };
  const out = {};
  if (values['admission-schedule'] !== undefined) {
    const value = json('admission-schedule');
    out.admissionSchedule = Array.isArray(value) ? value : [{ effectiveAfterMs: 0, policy: value }];
  }
  if (values.seals !== undefined) out.seals = json('seals');
  if (values['signal-policy'] !== undefined) {
    if (!['writers', 'readers', 'open'].includes(values['signal-policy'])) throw Error('--signal-policy takes writers, readers or open');
    out.signalPolicy = values['signal-policy'];
  }
  if (values['snapshot-trust'] !== undefined) {
    if (!['verify', 'administrators', 'none'].includes(values['snapshot-trust'])) throw Error('--snapshot-trust takes verify, administrators or none');
    out.snapshotTrust = values['snapshot-trust'];
  }
  if (Object.keys(out).length && values['browser-first'] === true) throw Error('--admission-schedule, --seals, --signal-policy and --snapshot-trust apply to an agent-created genesis; drop --browser-first');
  return out;
}
export async function run(action,args) {
 const{values,positionals}=parseArgs({args,allowPositionals:true,strict:true,options:{template:{type:'string'},name:{type:'string'},icon:{type:'string'},'theme-color':{type:'string'},events:{type:'boolean'},'admission-schedule':{type:'string'},seals:{type:'string'},'signal-policy':{type:'string'},'snapshot-trust':{type:'string'},'browser-first':{type:'boolean'},'owner-grant':{type:'string'},authority:{type:'string'},'open-read':{type:'string'},'open-write':{type:'string'},signers:{type:'string'},threshold:{type:'string'}}});
 const[slug]=positionals;if(action==='new')return createPage(slug,values);
 const selected=await workspace(),context=await selected.pageContext(requireSlug(slug));
 if(action==='demo'){await pageModule(slug,'demo.mjs');return;}
 if(action==='init'){
  const authority=parseAuthorityOption(values);
  const genesis=parseGenesisOptions(values);
  const result=await(await pageModule(slug,'setup.mjs')).initializePage(context,{...genesis,browserFirst:values['browser-first']===true,...(values['owner-grant']===undefined?{}:{ownerGrant:values['owner-grant']}),...(authority===undefined?{}:{authority})});
  return{...result,next:result.creator==='agent'?`npm run deploy -- ${slug}, then give the owner the page URL. Keep npm run agent running so this agent admits the owner's browsers; it already holds this page's keys and can import data now.`:`npm run deploy -- ${slug}, then give the owner the page URL. Their first browser creates the page data; npm run agent is admitted from its signed grant once a holder is online.`};
 }
 if(action==='build'||action==='deploy'){
  const{build}=await import('esbuild');const output=await(await pageModule(slug,'build.mjs')).buildPage(context,{bundle:build});
  if(action==='build')return{built:output,next:`npm run deploy -- ${slug}`};
  return(await pageModule(slug,'publish.mjs')).publishPage(context,{root:pathToFileURL(output.endsWith('/')?output:output+'/')});
 }
 throw Error('Use new, init, build, deploy or demo with a page slug');
}
if(process.argv[1]&&import.meta.url===pathToFileURL(process.argv[1]).href){try{const result=await run(process.argv[2],process.argv.slice(3));if(result!==undefined)console.log(JSON.stringify(result,null,2));}catch(error){console.error(`${error.code??error.name}: ${error.message}`);process.exitCode=1;}}
