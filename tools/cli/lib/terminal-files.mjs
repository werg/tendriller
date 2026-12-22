import { readFile, writeFile, mkdir, rename, rm, link } from 'node:fs/promises';
import { dirname, join, posix } from 'node:path';
import { createHash } from 'node:crypto';
const loadOsBridge = () => import('@tendriller/core/os-bridge').then(m => m.createOsBridge);
/** A Desktop session serves the OS bridge's surface. @param {unknown} session */
const bridged = session => /** @type {Parameters<typeof import('@tendriller/core/os-bridge').createOsBridge>[0]} */ (session);
import { desktopHome } from './desktop-project.mjs';

/** @typedef {import('./terminal-job.mjs').TerminalSession} TerminalSession */
/**
 * @param {TerminalSession} session
 * @param {string[]} paths `[from, to]`, one of them a Desktop path
 * @param {{ force?: boolean }} options
 */
export async function copyFile(session, [from,to], {force}) {
  const upload = to.startsWith(':');
  if (upload === from.startsWith(':')) throw Error('Use exactly one Desktop path, for example :/mnt/shared/notes.txt');
  const remote = (upload ? to : from).slice(1);
  if (!remote.startsWith('/mnt/') || remote !== remote.trim() || /\/(?:\.{1,2})?(?:\/|$)/u.test(remote))
    throw Error('Use an absolute Desktop file under :/mnt/ without . or ..');
  const createOsBridge = await loadOsBridge();
  const file = createOsBridge(bridged(session)).file(remote);
  let bytes;
  if (upload) {
    bytes = await readFile(from);
    // Let the bridge guard a replacement against the current revision.
    await file.writeBytes(bytes,force ? {} : {expectedVersion:0});
    await session.sync();
  } else {
    bytes = await file.readBytes();
    if (bytes === null) throw Error('No such Desktop file.');
    const tmp = join(dirname(to),'.tendril-'+crypto.randomUUID());
    await writeFile(tmp,bytes,{flag:'wx',mode:0o600});
    try {
      if (force) await rename(tmp,to);
      else await link(tmp,to);
    } finally { await rm(tmp,{force:true}); }
  }
  return {bytes:bytes.length,sha256:createHash('sha256').update(bytes).digest('hex')};
}

/**
 * @param {TerminalSession} session
 * @param {{ history?: string }} flags
 * @param {() => string} cwd
 * @param {string[]=} jobs
 */
export async function shellEditor(session,flags,cwd,jobs) {
  const enabled = flags.history !== 'off' && session.applicationId;
  const dir = join(desktopHome(),'history');
  const key = createHash('sha256').update(String(session.applicationId)).digest('hex');
  const path = join(dir,key+'.json');
  /** @type {string[]} */
  let history = [];
  if (enabled) {
    await mkdir(dir,{recursive:true,mode:0o700});
    try { history = JSON.parse(await readFile(path,'utf8')); }
    catch (error) { if (/** @type {NodeJS.ErrnoException} */ (error).code !== 'ENOENT') throw error; }
  }
  const commands = [...new Set(['cd','exit','pwd','ls','cat','echo','head','tail','grep','mkdir','cp','mv','rm','touch','clear',
    ...(jobs ?? /** @type {string[]} */ (await session.query('os/desktop',{query:'jobs'})))])].sort();
  const completer = (/** @type {string} */ line, /** @type {(error: null, result: [string[], string]) => void} */ done) => {
    const prefix = /** @type {string} */ (line.split(/\s/u).at(-1));
    if (prefix === line) return done(null,[commands.filter(s=>s.startsWith(prefix)),prefix]);
    const base = prefix.slice(0,prefix.lastIndexOf('/')+1);
    const dir = posix.resolve(cwd(),base);
    if (!dir.startsWith('/mnt/') && dir !== '/mnt') return done(null,[[],prefix]);
    loadOsBridge().then(createOsBridge => createOsBridge(bridged(session)).tree(dir).list()).then(rows=>{
      const choices = rows.map(r=>base+posix.basename(r.path)+(r.kind==='dir'?'/':''))
        .filter(s=>s.startsWith(prefix) && /^[a-zA-Z0-9_./-]+$/u.test(s));
      done(null,[choices,prefix]);
    }).catch(()=>done(null,[[],prefix]));
  };
  return {
    options:()=>({history:[...history],historySize:300,removeHistoryDuplicates:true,completer}),
    async record(/** @type {string} */ line) {
      if (!enabled || !line || /^\s/u.test(line)) return;
      history = [line,...history.filter(s=>s!==line)].slice(0,300);
      const tmp = path+'.'+crypto.randomUUID();
      await writeFile(tmp,JSON.stringify(history),{mode:0o600,flag:'wx'});
      await rename(tmp,path);
    },
  };
}
