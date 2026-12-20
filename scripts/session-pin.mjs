// This runs before npm/pnpm installation in CI: Node built-ins only.
import assert from 'node:assert/strict';
import {readFileSync,appendFileSync,realpathSync} from 'node:fs';
import {resolve,relative,isAbsolute} from 'node:path';
import {pathToFileURL} from 'node:url';
import {gunzipSync} from 'node:zlib';
import {createHash} from 'node:crypto';

// The one Chronolog pin: package.json's local @chronolog/peer-session tarball.
// Both readers derive from it, so there is no second pin to drift. Built-ins
// only, so CI can verify the bytes before installing dependencies.
function sessionArchive(root){
 const pkg=JSON.parse(readFileSync(resolve(root,'package.json'),'utf8')),pin=pkg.devDependencies?.['@chronolog/peer-session'];
 assert(typeof pin==='string'&&pin.startsWith('file:')&&pin.endsWith('.tgz'),'LOCAL_SESSION_ARCHIVE_PIN_REQUIRED');
 const archive=resolve(root,pin.slice(5)),within=relative(root,archive);
 assert(within&&!within.startsWith('..')&&!isAbsolute(within),'SESSION_ARCHIVE_MUST_BE_IN_CHECKOUT');
 const actualWithin=relative(realpathSync(root),realpathSync(archive));
 assert(actualWithin&&!actualWithin.startsWith('..')&&!isAbsolute(actualWithin),'SESSION_ARCHIVE_MUST_BE_IN_CHECKOUT');
 return {pin,archive,bytes:readFileSync(archive)};
}

// The pinned peer-session archive's bytes must still match what package-lock.json
// recorded for that pin.
export function readLockedSessionArchive(root=resolve(import.meta.dirname,'..')) {
 const {pin,archive,bytes}=sessionArchive(root);
 const lock=JSON.parse(readFileSync(resolve(root,'package-lock.json'),'utf8')).packages?.['node_modules/@chronolog/peer-session'];
 assert(lock?.resolved===pin&&typeof lock.integrity==='string','SESSION_ARCHIVE_LOCK_REQUIRED');
 assert.equal('sha512-'+createHash('sha512').update(bytes).digest('base64'),lock.integrity,'SESSION_ARCHIVE_HASH_MISMATCH');
 return Object.freeze({archive,sha256:createHash('sha256').update(bytes).digest('hex')});
}

function archiveFiles(bytes){
 const tar=gunzipSync(bytes,{maxOutputLength:32*1024*1024}),files=new Map();
 for(let offset=0;offset+512<=tar.length;){
  const header=tar.subarray(offset,offset+512);if(header.every(byte=>byte===0))return files;
  const text=(start,end)=>header.subarray(start,end).toString('utf8').replace(/\0.*$/s,'');
  const octal=value=>{assert(/^[0-7]+$/.test(value.trim()),'INVALID_SESSION_TAR_NUMBER');return parseInt(value.trim(),8);};
  const sum=header.reduce((total,byte,index)=>total+(index>=148&&index<156?32:byte),0);
  assert.equal(sum,octal(text(148,156)),'INVALID_SESSION_TAR_CHECKSUM');
  const size=octal(text(124,136)),name=[text(345,500),text(0,100)].filter(Boolean).join('/').replace(/^\.\//,'');
  const type=text(156,157);offset+=512;assert(offset+size<=tar.length,'TRUNCATED_SESSION_TAR');
  if(type===''||type==='0'){assert(!files.has(name),'DUPLICATE_SESSION_TAR_ENTRY');files.set(name,tar.subarray(offset,offset+size));}
  offset+=Math.ceil(size/512)*512;
 }
 throw Error('TRUNCATED_SESSION_TAR');
}
export function validateSessionProvenance(proof){
 assert.equal(proof.format,'chronolog-peer-session-package/v3','INVALID_SESSION_PROVENANCE_FORMAT');
 assert.equal(proof.repository,'werg/chronolog','INVALID_SESSION_REPOSITORY');
 assert.match(proof.source,/^[a-f0-9]{40}$/,'EXACT_SESSION_SOURCE_REQUIRED');
 assert.match(proof.sourceTree,/^[a-f0-9]{40}$/,'EXACT_SESSION_TREE_REQUIRED');
 assert.equal(proof.dirty,false,'CLEAN_SESSION_SOURCE_REQUIRED');
 assert.equal(proof.profile,'chronolog-interpretation-v1','STANDARD_SESSION_PROFILE_REQUIRED');
 assert.equal(proof.zeroNativeBuild,true,'ZERO_NATIVE_BUILD_SESSION_REQUIRED');
 return Object.freeze({source:proof.source});
}
export function readSessionPin(root=resolve(import.meta.dirname,'..')){
 const files=archiveFiles(sessionArchive(root).bytes);
 const json=name=>{assert(files.has('package/'+name),'SESSION_ARCHIVE_METADATA_MISSING');return JSON.parse(files.get('package/'+name).toString('utf8'));};
 const metadata=json('package.json'),proof=json('provenance.json'),result=validateSessionProvenance(proof);
 assert.equal(metadata.name,'@chronolog/peer-session','INVALID_SESSION_PACKAGE');
 // A snapshot (`0.2.3-g<sha>`) is a prerelease that @chronolog/wasm-os's peer range (>=0.2.0) rejects: `npm ci` fails ERESOLVE
 assert(/^\d+\.\d+\.\d+$/.test(metadata.version),'RELEASE_SESSION_VERSION_REQUIRED');
 const entry=metadata.exports?.['./webrtc-native'],native=typeof entry==='string'?entry:entry?.import??entry?.default;
 assert(typeof native==='string'&&native.startsWith('./')&&!native.split('/').includes('..')&&files.has('package/'+native.slice(2)),'NATIVE_RTC_EXPORT_REQUIRED');
 return result;
}
if(process.argv[1]&&pathToFileURL(resolve(process.argv[1])).href===import.meta.url){
 assert.equal(process.argv.length,2,'Use session-pin.mjs');
 const output=`source=${readSessionPin().source}\n`;
 if(process.env.GITHUB_OUTPUT)appendFileSync(process.env.GITHUB_OUTPUT,output);
 else process.stdout.write(output);
}
