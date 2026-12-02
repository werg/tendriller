// One workspace lifecycle, no per-page CLI/signing process. The account agent
// and explicit page grants are managed by the public workspace tools.
//
// `npm run page:new` makes a source page: the template's files are copied into pages/<slug>/
// for an app you will edit (origin.json records the template, version and params). For
// volume production (one page per agent session, many pages from one template) use
// `tendril page new [slug] --template NAME`: a thin instance (pages/<slug>/instance.json)
// that builds from templates/NAME and follows it with `tendril page sync-template`.
import {pathToFileURL} from 'node:url';
import {join} from 'node:path';
import {parseArgs} from 'node:util';
import {describeReadiness,requireCreationReady} from '@tendriller/core';
import {buildWorkspacePage,copyTemplateToPage,initializeWorkspacePage,listTemplates,loadTemplate,pageSource,publishWorkspacePage} from '@tendriller/tools/templates';
import {requireEmptyPageFolder,requireSlug,workspace,workspaceRoot} from '@tendriller/kit/local';
const sourceModule=async(slug,name)=>import(pathToFileURL(join((await pageSource(workspaceRoot,slug)).directory,name)).href);
export async function createPage(slug,{template='notes',name,icon,'theme-color':themeColor,'agent-handle':agentHandleOpt,'agent-bio':agentBioOpt,handle,bio}={}) {
 requireSlug(slug);
 const names=(await listTemplates(workspaceRoot)).map(item=>item.name);
 if(!names.includes(template))throw Error(`Choose --template ${names.join(', ')}`);
 const selected=await workspace();
 if(selected.config.pages?.[slug]){const page=await selected.page(slug);return{slug,id:page.id,page_url:page.page_url,resumed:true,next:`npm run init -- ${slug}`};}
 await requireEmptyPageFolder(slug);const origin=selected.config.service;
 requireCreationReady(await describeReadiness(origin),{service:origin});
 const manifest=(await loadTemplate(workspaceRoot,template)).manifest;
 const cleanIcon=typeof icon==='string'&&icon.trim()?icon.trim():manifest.page.icon;
 const cleanTheme=typeof themeColor==='string'&&themeColor.trim()?themeColor.trim():manifest.page.themeColor;
 const title=name??manifest.params.title?.default??manifest.title;
 const agent_handle=agentHandleOpt??handle;
 const agent_bio=agentBioOpt??bio;
 const page=await selected.createPage(slug,{name:title,...(cleanIcon?{icon:cleanIcon}:{}),...(cleanTheme?{theme_color:cleanTheme}:{}),...(agent_handle!==undefined?{agent_handle}:{}),...(agent_bio!==undefined?{agent_bio}:{})});
 await copyTemplateToPage(workspaceRoot,slug,template,{params:manifest.params.title?{title}:{}});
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
 * without replaying history (default administrators; see docs/SECURITY_SCENARIOS.md);
 * `--fuel metered|trusted` sets the fuel tier (default metered: every binding runs under the genesis
 * fuel budget; trusted is an opt-in that runs std control and the page's own reducers unmetered
 * under a local watchdog);
 * `--paranoid` creates the page in paranoid mode (no snapshot trust, every admission approved,
 * metered code); without it the owner account's default applies.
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
  if (values.fuel !== undefined) {
    if (!['trusted', 'metered'].includes(values.fuel)) throw Error('--fuel takes trusted or metered');
    out.fuel = values.fuel;
  }
  if (values.paranoid === true) out.paranoid = true;
  if (Object.keys(out).length && values['browser-first'] === true) throw Error('--admission-schedule, --seals, --signal-policy, --snapshot-trust, --fuel and --paranoid apply to an agent-created genesis; drop --browser-first');
  return out;
}
export async function run(action,args) {
 const{values,positionals}=parseArgs({args,allowPositionals:true,strict:true,options:{template:{type:'string'},name:{type:'string'},icon:{type:'string'},'theme-color':{type:'string'},'agent-handle':{type:'string'},'agent-bio':{type:'string'},handle:{type:'string'},bio:{type:'string'},events:{type:'boolean'},'admission-schedule':{type:'string'},seals:{type:'string'},'signal-policy':{type:'string'},'snapshot-trust':{type:'string'},fuel:{type:'string'},paranoid:{type:'boolean'},'browser-first':{type:'boolean'},'owner-grant':{type:'string'},authority:{type:'string'},'open-read':{type:'string'},'open-write':{type:'string'},signers:{type:'string'},threshold:{type:'string'}}});
 const[slug]=positionals;if(action==='new')return createPage(slug,values);
 const selected=await workspace(),context=await selected.pageContext(requireSlug(slug));
 if(action==='demo'){await sourceModule(slug,'demo.mjs');return;}
 if(action==='init'){
  const authority=parseAuthorityOption(values);
  const genesis=parseGenesisOptions(values);
  const result=await initializeWorkspacePage(selected,slug,{context,genesis:{...genesis,browserFirst:values['browser-first']===true,...(values['owner-grant']===undefined?{}:{ownerGrant:values['owner-grant']}),...(authority===undefined?{}:{authority})}});
  return{...result,next:result.creator==='agent'?`tendril page publish ${slug}, then give the owner the page URL. Keep tendril agent run running so this agent admits the owner's browsers; it already holds this page's keys and can import data now.`:`tendril page publish ${slug}, then give the owner the page URL. Their first browser creates the page data; tendril agent run is admitted from its signed grant once a holder is online.`};
 }
 if(action==='build'||action==='deploy'){
  const{built,source}=await buildWorkspacePage(selected,slug,{context});
  if(action==='build')return{built,next:`npm run deploy -- ${slug}`};
  return publishWorkspacePage(selected,slug,{context,source});
 }
 throw Error('Use new, init, build, deploy or demo with a page slug');
}
if(process.argv[1]&&import.meta.url===pathToFileURL(process.argv[1]).href){try{const result=await run(process.argv[2],process.argv.slice(3));if(result!==undefined)console.log(JSON.stringify(result,null,2));}catch(error){console.error(`${error.code??error.name}: ${error.message}`);process.exitCode=1;}}
