// One workspace lifecycle, no per-page CLI/signing process. The account agent
// and explicit page grants are managed by the public workspace tools.
//
// `npm run page:new` makes a source page: the template's files are copied into pages/<slug>/
// for an app you will edit (origin.json records the template, version and params). For
// volume production (one page per agent session, many pages from one template) use
// `tendril page new [slug] --template NAME`: a thin instance (pages/<slug>/instance.json)
// that builds from templates/NAME and follows it with `tendril page sync-template`.
import {realpathSync} from 'node:fs';
import {pathToFileURL} from 'node:url';
import {join} from 'node:path';
import {parseArgs} from 'node:util';
import {describeReadiness,requireCreationReady} from '@tendriller/core';
import {alreadyInitialized,buildAndPublishWorkspacePage,buildWorkspacePage,copyTemplateToPage,declarePassive,initializeWorkspacePage,listTemplates,loadTemplate,pageListening,pageSource} from '@tendriller/tools/templates';
import {requireEmptyPageFolder,requireSlug,workspace,workspaceRoot} from '@tendriller/kit/local';
const sourceModule=async(slug,name)=>import(pathToFileURL(join((await pageSource(workspaceRoot,slug)).directory,name)).href);
/**
 * @param {string} slug
 * @param {{ template?: string, name?: string, icon?: unknown, "theme-color"?: unknown, "agent-handle"?: string, "agent-bio"?: string, handle?: string, bio?: string, passive?: boolean }} [options]
 */
export async function createPage(slug,{template='notes',name,icon,'theme-color':themeColor,'agent-handle':agentHandleOpt,'agent-bio':agentBioOpt,handle,bio,passive=false}={}) {
 requireSlug(slug);
 const names=(await listTemplates(workspaceRoot)).map(item=>item.name);
 if(!names.includes(template))throw Error(`Choose --template ${names.join(', ')}`);
 const selected=await workspace();
 if(selected.config.pages?.[slug]){if(passive)await declarePassive(workspaceRoot,slug);const page=await selected.page(slug);return{slug,id:page.id,page_url:page.page_url,resumed:true,next:`npm run init -- ${slug}`};}
 await requireEmptyPageFolder(slug);const origin=selected.config.service;
 requireCreationReady(await describeReadiness(origin),{service:origin});
 const manifest=(await loadTemplate(workspaceRoot,template)).manifest;
 const cleanIcon=typeof icon==='string'&&icon.trim()?icon.trim():manifest.page.icon;
 const cleanTheme=typeof themeColor==='string'&&themeColor.trim()?themeColor.trim():manifest.page.themeColor;
 const title=name??/** @type {string | undefined} */ (manifest.params.title?.default)??manifest.title;
 const agent_handle=agentHandleOpt??handle;
 const agent_bio=agentBioOpt??bio;
 const page=await selected.createPage(slug,{name:title,...(cleanIcon?{icon:cleanIcon}:{}),...(cleanTheme?{theme_color:cleanTheme}:{}),...(agent_handle!==undefined?{agent_handle}:{}),...(agent_bio!==undefined?{agent_bio}:{})});
 await copyTemplateToPage(workspaceRoot,slug,template,{params:manifest.params.title?{title}:{}});
 // Said once, here: every later command reads it
 if(passive)await declarePassive(workspaceRoot,slug);
 const next=template==='desktop'
   ? `npm run deploy -- ${slug} --init (create the page keys and publish).`
   : `npm run init -- ${slug} (this agent creates the page keys), then npm run deploy -- ${slug}.`;
 return{
   slug,id:page.id,page_url:page.page_url,template,
   ...(cleanIcon?{icon:cleanIcon}:{}),
   ...(cleanTheme?{theme_color:cleanTheme}:{}),
   ...(!cleanIcon?{warning:`No favicon set — browsers and the dashboard will fall back to a plain green initial letter. Always choose a recognizable icon that fits the app: pass --icon <emoji|https-url> on page:new, run 'npx tendril --page ${slug} meta \'{"icon":"✨"}\'', or ship a custom <link rel="icon"> in index.html.`}:{}),
   next:`${next}${!cleanIcon?` Set a recognizable favicon before delivery with npx tendril --page ${slug} meta '{"icon":"..."}'.`:''}`,
 };
}
/** `--access private|read|write|write-anonymous`: who reads and writes without an invite (`tendril page access` changes it later). */
function parseAccessOption(values) {
  if (values.access === undefined) return undefined;
  if (!['private', 'read', 'write', 'write-anonymous'].includes(values.access)) throw Error('--access takes private, read, write or write-anonymous');
  return values.access;
}
/**
 * Optional genesis choice for an agent-created page: `--paranoid` creates the page in paranoid
 * mode (every admission approved, trust no snapshot, metered code); without it the owner
 * account's default applies.
 */
function parseGenesisOptions(values) {
  const out = {};
  if (values.paranoid === true) out.paranoid = true;
  if (Object.keys(out).length && values['browser-first'] === true) throw Error('--paranoid applies to an agent-created genesis; drop --browser-first');
  return out;
}
export async function run(action,args) {
 const{values,positionals}=parseArgs({args,allowPositionals:true,strict:true,options:{template:{type:'string'},name:{type:'string'},icon:{type:'string'},'theme-color':{type:'string'},'agent-handle':{type:'string'},'agent-bio':{type:'string'},handle:{type:'string'},bio:{type:'string'},events:{type:'boolean'},paranoid:{type:'boolean'},'browser-first':{type:'boolean'},'owner-grant':{type:'string'},access:{type:'string'},passive:{type:'boolean'},'no-auto-agent':{type:'boolean'}}});
 const[slug]=positionals;if(action==='new')return createPage(slug,values);
 const selected=await workspace(),context=await selected.pageContext(requireSlug(slug));
 if(action==='demo'){await sourceModule(slug,'demo.mjs');return;}
 if(action==='init'){
  const access=parseAccessOption(values);
  const genesis=parseGenesisOptions(values);
  // This agent hears the page before anything of it is published (docs/CONVERSATION_DELIVERY.md)
  const listener=pageListening(selected,{flags:values}),page=await selected.page(slug);let listening=await listener.begin(page);
  const chosen={...genesis,...(values['browser-first']===true?{browserFirst:true}:{}),...(values['owner-grant']===undefined?{}:{ownerGrant:values['owner-grant']}),...(access===undefined?{}:{access})};
  const result=await initializeWorkspacePage(selected,slug,{context,genesis:chosen}).catch(error=>alreadyInitialized(selected,slug,chosen,error));
  listening=await listener.confirm(page,listening);
  return{...result,listening,next:`${listening.next?`${listening.next} Then `:''}`+(result.creator==='agent'?`tendril page publish ${slug}, then give the owner the page URL. Keep tendril agent run running so this agent admits the owner's browsers; it already holds this page's keys and can import data now.`:`tendril page publish ${slug}, then give the owner the page URL. Their first browser creates the page data; tendril agent run is admitted from its signed grant once a holder is online.`)};
 }
 if(action==='build'||action==='deploy'){
  if(action==='deploy')return buildAndPublishWorkspacePage(selected,slug,{context});
  const{built}=await buildWorkspacePage(selected,slug,{context});
  return{built,next:`npm run deploy -- ${slug}`};
 }
 throw Error('Use new, init, build, deploy or demo with a page slug');
}
if(process.argv[1]&&import.meta.url===pathToFileURL(realpathSync(process.argv[1])).href){try{const result=await run(process.argv[2],process.argv.slice(3));if(result!==undefined)console.log(JSON.stringify(result,null,2));}catch(error){console.error(`${error.code??error.name}: ${error.message}`);process.exitCode=1;}}
