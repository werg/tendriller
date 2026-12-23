import { copyFile, shellEditor } from './terminal-files.mjs';
import { desktopUrl } from './desktop-project.mjs';
import { createInterface } from 'node:readline';
import { recoveryStore } from './terminal-pending.mjs';
import { stripVTControlCharacters } from 'node:util';
import { runOnOs } from '../../../dist/kit/wasm-os/src/os-browser.mjs';
import { followOutput } from '../../../dist/kit/wasm-os/src/run-output.mjs';
import { foregroundArgv, isProcessTreeTopic, processTreeRoot, processTreeTopic } from '../../../dist/kit/wasm-os/src/jobs.mjs';
import { deliveryTracker, observeReceipt, receiptState, topicWake } from './terminal-delivery.mjs';
import { commandJob } from './terminal-job.mjs';
import { asksForRoot, ROOT_VOTE_ENV } from '@tendriller/core/tool-discovery';


const topic = 'os/desktop';
/** @typedef {import('./terminal-job.mjs').TerminalSession} TerminalSession */
/** @typedef {import('./terminal-job.mjs').DesktopWindow} DesktopWindow */
/** @typedef {import('./terminal-job.mjs').Process} Process */
/** @typedef {{ stdout?: string, stderr?: string, exitCode?: number | null, cwd?: string }} RunResult */

const update = (/** @type {string} */ topic,/** @type {string} */ command,/** @type {unknown} */ args) => ({topic,command,input:{command,arguments:args}});
const clean = (/** @type {unknown} */ value) => stripVTControlCharacters(String(value)).replace(/[\x00-\x08\x0b-\x1f\x7f-\x9f]/gu,'');
const output = (/** @type {NodeJS.WriteStream} */ stream,/** @type {string | undefined} */ text) => { if (text) stream.write(stream.isTTY ? clean(text.replaceAll('\r\n','\n')) : text); };

export async function openDesktopUrl(/** @type {string} */ url,/** @type {{ signal?: AbortSignal, local?: string | boolean, readOnly?: boolean }} */ {signal,local,readOnly}={}) {
  const base = new URL(desktopUrl(url));
  const [{openLogPage},{pageSession},{MemoryBytesStore,createBuiltinRuntime,sqliteProvider,machineProvider}] = await Promise.all([
    import('@tendriller/core/log-page'),
    import('@tendriller/core/page-session'),
    import('@chronolog/peer-session/log-service')]);
  /** @type {{ -readonly [K in 'signals' | 'fetch']?: NonNullable<Parameters<typeof openLogPage>[0]>[K] }} */
  const options = {signals:globalThis.WebSocket};
  /** @type {Awaited<ReturnType<typeof import('../../../scripts/local-desktop-network.mjs')['createLocalDispatcher']>> | undefined} */
  let dispatcher;
  if (local) {
    if (!base.hostname.endsWith('.pages.localhost')) throw Error('--local is limited to loopback Desktop fixtures.');
    const fixture = new URL('../../../scripts/local-desktop-network.mjs',import.meta.url);
    const {createLocalDispatcher,localSocket} = await import(fixture.href);
    dispatcher = createLocalDispatcher();
    options.fetch = (/** @type {string | URL | Request} */ input,/** @type {RequestInit | undefined} */ init)=>fetch(input,/** @type {RequestInit} */ ({...init,dispatcher,redirect:'error'}));
    options.signals = localSocket(dispatcher);
  }
  /** @type {Awaited<ReturnType<typeof openLogPage>>['app'] | undefined} */
  let app;
  const close = async () => {
    try { await app?.close(); } finally { await dispatcher?.close(); }
  };
  // The kit's jets are typed against the Chronolog OS checkout's own install of peer-session
  /** @type {import('@tendriller/core/log-page').OpenLogPageOptions['jetRegistry']} */
  let jetRegistry;
  if (process.env.CHRONOLOG_WASI_JET !== '0' && process.env.CHRONOLOG_JETS !== '0') {
    jetRegistry = /** @type {typeof jetRegistry} */ (/** @type {unknown} */ (await import('@tendriller/kit/helpers/native-jets').then(m => m.nativeJets()).catch(() => undefined)));
  }
  try {
    ({app} = await openLogPage({base:base.href,signal,store:new MemoryBytesStore(),
      builtins:createBuiltinRuntime({providers:[sqliteProvider(),machineProvider()]}),
      ...(jetRegistry ? {jetRegistry} : {}),
      topicAffinity:{mode:'focused',always:['wm','vfs','os/desktop','os/journals','agent/message','agent/chat']},
      derive:'submitters',prefetch:false,peers:false,...options}));
    await app.caughtUp();
    if (!readOnly && typeof app.presence?.start === 'function') {
      await Promise.resolve(app.presence.start()).catch(() => {});
    }
  } catch (error) { await close(); throw error; }
  const wrapped = pageSession(app);
  return {session:wrapped,app,url:base.href,detach:async()=>{try {if (!readOnly) await app.sync();} finally {await close();}}};
}

// Qualify PIDs in per-tree listings so logs and inspect never guess which
// process the user meant. The root and child identifiers cannot contain '/'.
function processAddress(/** @type {string} */ value) {
  if (!value?.includes('/')) return {topic:processTreeTopic(value),pid:value};
  const [root,pid,...extra] = value.split('/');
  if (!pid || extra.length) throw Error('Expected ROOT/PID. Run tendril ps --all.');
  return {topic:processTreeTopic(root),pid};
}
function processName(/** @type {string | undefined} */ topic,/** @type {string} */ pid) {
  const root = processTreeRoot(topic);
  return root && pid && root !== pid ? root + '/' + pid : pid;
}
async function processList(/** @type {TerminalSession} */ session) {
  const view = await session.readView();
  try {
    const all = await desktopWindows(view);
    const topics = new Set(all.map(w=>w.procTopic).filter(Boolean));
    for (const topic of view.topics) if (isProcessTreeTopic(topic)) topics.add(topic);
    const trees = await Promise.all([...topics].map(async topic=>{
      const processes=await view.query(/** @type {string} filtered above */ (topic),{query:'tree',arguments:{}});
      return /** @type {Process[]} */ (processes).map(p=>({...p,pid:processName(topic,p.pid)}));
    }));
    return /** @type {[DesktopWindow[], Process[]]} */ ([all.filter(w=>w.kind==='terminal').map(w=>({...w,pid:processName(w.procTopic,w.pid)})),trees.flat()]);
  } finally { await view.release(); }
}

/** @returns {Promise<DesktopWindow[]>} */
async function desktopWindows(/** @type {Pick<TerminalSession, 'query'>} */ session) {
  // The window list, bare or under `value`
  const wm = /** @type {{ list?: DesktopWindow[], value?: { list?: DesktopWindow[] } } | null} */ (await session.query('wm',{query:'wm',arguments:{}}));
  const list = (wm?.value ?? /** @type {{ list?: DesktopWindow[] } | null} */ (wm))?.list;
  if (!Array.isArray(list)) throw Error('This page is not a Chronolog Desktop. Select one with --page.');
  return list;
}

async function windows(/** @type {TerminalSession} */ session) {
  return (await desktopWindows(session)).filter(w=>w.kind==='terminal');
}

async function change(/** @type {TerminalSession} */ session,/** @type {string} */ command,/** @type {unknown} */ args) {
  const op = await session.submit({domain:'os',operationId:'terminal.'+crypto.randomUUID(),updates:[update('wm',command,args)]});
  const done = await op.materialized();
  if (done.outcome !== 'accepted') throw Error(done.rejectionCode ?? 'Window change refused.');
}

// Keep the ordinary OS runner and its blob readback. The native attachment
// scopes receipt IDs. Only interactive lines also belong to a window journal.
/**
 * @param {TerminalSession} session
 * @param {{ cwd: string, cmd?: string, argv?: string[], stdin?: Buffer | null, operationId?: string }} options
 * @param {string} [stream] the window journal that records an interactive line
 * @param {NonNullable<Parameters<typeof deliveryTracker>[0]> & { onResult?: (result: RunResult) => void }} [tracking]
 */
export async function runLine(session,options,stream,tracking) {
  const tracker = tracking && deliveryTracker(tracking);
  /** @type {import('./terminal-delivery.mjs').DeliveryOperation | undefined} the session's operation handle */
  let operation;
  /** @type {import('./terminal-delivery.mjs').Receipt | null | undefined} the OS result row, as the reducer answers it */
  let resultRow;
  /** @type {Promise<void> | undefined} */
  let publishing;
  const operationId = options.operationId ?? (stream || 'exec.')+crypto.randomUUID();
  const scope = session.scopeOperationId?.bind(session);
  const receipt = scope?.(operationId) ?? operationId;
  const adapter = {
    ...(scope ? { scopeOperationId: scope } : {}),
    sync:()=>session.sync(), caughtUp:async()=>{
      // A persistent native agent owns the submitted fact after materialization.
      // Guests must finish their sync before tearing down the in-memory replica.
      if (scope && (tracking?.wait === 'local' || (stream && tracking?.wait!=='observed'))) return;
      const sync=async()=>{
        await (session.caughtUp?.() ?? session.sync());
        tracker?.synced();
      };
      if (tracking?.wait!=='observed') return sync();
      publishing=sync();
      publishing.catch(()=>{});
    },
    get content(){return session.content;},
    submit:async (/** @type {Parameters<Parameters<typeof runOnOs>[0]['submit']>[0]} */ spec)=>{
      const submitted = await session.submit(stream ? {...spec,updates:[...spec.updates,update('os/journals','record',{stream})]} : spec);
      operation = submitted;
      // `runOnOs` awaits only the fold of what it submitted
      return tracker ? /** @type {typeof submitted} */ ({materialized:()=>tracker.materialized(submitted)}) : submitted;
    },
    query:async (/** @type {string} */ name,/** @type {Record<string, unknown>} */ request)=>{
      const row = /** @type {typeof resultRow} */ (await session.query(name,{...request,operationId:receipt}));
      if (row && row.operationId !== receipt) throw Error('Unexpected OS receipt.');
      resultRow = row;
      return row;
    },
  };
  try {
    const run = await runOnOs(adapter,{...options,...(asksForRoot(options.cmd, options.argv) ? {env:{...ROOT_VOTE_ENV}} : {}),name:'desktop',writes:['mail','sudo'],operationId,ephemeral:'never',attest:true});
    if (!Number.isInteger(run.result?.exitCode)) throw Error(run.code ?? 'Missing OS result.');
    tracking?.onResult?.(/** @type {NonNullable<typeof run.result>} it has an exit code */ (run.result));
    const [delivery] = await Promise.all([tracker?.finish(/** @type {NonNullable<typeof operation>} the run submitted it */ (operation),resultRow),publishing]);
    return {operationId,...run.result,...(delivery ? {delivery} : {})};
  } catch (error) {
    throw Object.assign(Error(/** @type {Error} */ (error).message+' (operation '+operationId+'). Check the receipt before retrying.',{cause:error}),{operation:{operationId}});
  }
}

/**
 * `tendril exec|cp|inspect|logs|ps|shell` against one Desktop. Resolves the exit code.
 * @param {TerminalSession} session
 * @param {string} cmd
 * @param {string[]} args
 * @param {import('./args.mjs').Flags & Partial<{ url: string, context: string }>} flags
 */
export async function terminalCommand(session,cmd,args,flags,/** @type {{ signal?: AbortSignal, reader?: import('./terminal-delivery.mjs').ReceiptReader, attachMs?: number, readerSetupMs?: number, job?: typeof commandJob, input?: NodeJS.ReadStream, out?: NodeJS.WriteStream, err?: NodeJS.WriteStream }} */ {signal,reader,attachMs,readerSetupMs,job=commandJob,input=process.stdin,out=process.stdout,err=process.stderr}={}) {
  let cwd = flags.cwd ?? '/mnt/shared';
  const json = (/** @type {unknown} */ value) => out.write(JSON.stringify(value,null,flags.pretty?2:0)+'\n');
  const print = (/** @type {RunResult} */ result) => {
    if (flags.json) json(result);
    else {output(out,result.stdout);output(err,result.stderr);}
    return /** @type {number} a result was checked to have one */ (result.exitCode);
  };
  if (flags.timings && attachMs!==undefined) err.write('Writer attached in '+attachMs+' ms'+
      (readerSetupMs!==undefined?' · reader ready in another '+readerSetupMs+' ms':'')+'\n');
  if (cmd==='exec' && !flags.tty) {
    let stdin=null;
    if (flags.stdin) {
      const chunks=[];
      for await (const chunk of input) {signal?.throwIfAborted(); chunks.push(Buffer.from(chunk));}
      stdin=Buffer.concat(chunks);
    }
    const operationId = flags.operation ?? 'exec.'+crypto.randomUUID();
    const tracking = flags.wait || flags.json || flags.timings ? {
      signal, reader, attachMs, readerSetupMs, wait:flags.wait,
      progress:flags.timings ? (/** @type {string} */ detail,/** @type {number} */ ms)=>err.write(operationId+' · '+ms+' ms · '+detail+'\n') : null,
    } : undefined;
    return print(await runLine(session,{cwd,stdin,operationId,
      ...(args.length?{argv:args}:{cmd:flags.command})},undefined,tracking));
  }
  if (cmd==='cp') {
    const copied = await copyFile(session,args,flags);
    if (flags.json) json(copied);
    else err.write('Copied '+copied.bytes+' bytes · SHA-256 '+copied.sha256+'\n');
    return 0;
  }
  if (cmd==='inspect' && flags.operation) {
    const op = await session.operations.get(flags.operation);
    if (!op) throw Error('Unknown operation on this device. Check the context and original ID.');
    const info = await op.inspect();
    /** @type {ReturnType<typeof receiptState> & { observed?: boolean }} */
    const delivery = receiptState(info);
    if (reader) {
      const expected = /** @type {import('./terminal-delivery.mjs').Receipt | null} */ (await session.query(topic,{query:'result',operationId:info.operationId}));
      if (!expected || expected.factId !== info.opId || expected.operationId !== info.operationId) throw Error('The original OS receipt is unavailable. Do not resend the command.');
      await observeReceipt(reader,expected,signal);
      delivery.observed = true;
    }
    json({operationId:flags.operation,...delivery});
    return 0;
  }
  if (cmd==='logs' || cmd==='inspect' && args.length) {
    const address=processAddress(args[0]);
    const leaveInterest=await session.interests?.join?.(address.topic);
    const wake=flags.follow && topicWake(session,address.topic,signal);
    try {
      /** @type {import('../../../dist/kit/wasm-os/src/run-output.mjs').FollowedOutput | null} */
      let seen=null;
      for (;;) {
        signal?.throwIfAborted();
        const p=/** @type {Process | null} */ (await session.query(address.topic,{query:'get',arguments:{pid:address.pid}}));
        if (!p) throw Error('Unknown job. Run tendril ps --all for process IDs.');
        const {pid,status,step,exitCode,waitReason,fuelUsed,tty,parentPid} = p, maxFuel=p.halt?.maxFuel;
        if (cmd==='inspect') { json({pid,status,step,exitCode,waitReason,fuelUsed,maxFuel,tty,parentPid});return 0; }
        const shown=seen?.text.length ?? 0;
        seen=followOutput(seen,p);
        const {text,added,restart:reset,missing,dropped}=seen;
        if (added || reset) {
          // `missing`: the page did not keep what came before this
          if (flags.json) json({pid,step,reset,...(missing ? {missing} : {}),stdout:added});
          else output(out,reset ? text : text.slice(shown-dropped));
        }
        if (!flags.follow || ['exited','killed'].includes(status)) return 0;
        await /** @type {Exclude<typeof wake, false | '' | undefined>} */ (wake).wait(500);
      }
    } finally { if (wake) wake.close(); leaveInterest?.(); }
  }
  if (cmd==='inspect') {
    const [terminals,tree]=await processList(session);
    json({applicationId:session.applicationId,context:flags.context,project:flags.project,
      page:flags.page,guest:flags.url !== undefined,terminals:terminals.length,
      liveJobs:tree.filter(p=>!['exited','killed'].includes(p.status)).length});
    return 0;
  }
  if (cmd==='ps') {
    const [terminals,tree]=await processList(session);
    const processes = tree.filter(p=>flags.all || !['exited','killed'].includes(p.status))
      .map(({pid,status,step,exitCode,waitReason})=>({pid,status,step,exitCode,waitReason}));
    const rows = terminals.map(({id,title,pid})=>({id,title,pid:processes.find(p=>p.pid===pid)?.pid??null}));
    if (flags.json) json({terminals:rows,processes});
    else {
      out.write('WINDOW\tJOB\tTITLE\n');
      for (const w of rows) out.write([w.id,w.pid??'-',w.title].map(clean).join('\t')+'\n');
      out.write('PID\tSTATUS\tWAIT\n');
      for (const p of processes) out.write([p.pid,p.status,p.waitReason??'-'].map(clean).join('\t')+'\n');
    }
    return 0;
  }
  if (flags.close !== undefined) {
    const win=(await windows(session)).find(w=>w.id===flags.close);
    if (!win) throw Error('Unknown terminal. Run tendril ps to list windows.');
    if (win.pid) {
      const current=/** @type {Process | null} */ (await session.query(win.procTopic ?? processTreeTopic(win.pid),{query:'get',arguments:{pid:win.pid}}));
      if (current && !['exited','killed'].includes(current.status)) throw Error('Job still running. Rejoin it with shell --attach '+clean(win.id));
    }
    await change(session,'closeWindow',{id:win.id,order:win.order});
    return 0;
  }
  const tty = Boolean(input.isTTY && out.isTTY);
  if (flags.tty && !tty) throw Error('Interactive mode needs a terminal. For a pipeline use exec --stdin.');
  const jobs = /** @type {string[]} */ (tty ? await session.query(topic,{query:'jobs'}) : []);
  if (flags.tty && !jobs.includes(args[0].replace(/^\/pkg\//u,''))) throw Error('Not a foreground job. Use exec without -it, or tendril shell.');
  const editing=tty && !flags.tty ? await shellEditor(session,flags,()=>cwd,jobs) : null;
  const id = flags.attach ?? 'cli-'+crypto.randomUUID().slice(0,12);
  if (flags.attach === undefined) await change(session,'openWindow',{id,title:'Terminal · CLI',kind:'terminal'});
  const win = (await windows(session)).find(w=>w.id===id);
  if (!win) throw Error('Unknown terminal '+clean(id)+'. Run tendril ps to list windows.');
  const stream = 'sh:'+win.order+':'+id+':';
  let keep = flags.keep || flags.attach !== undefined, status = 0;
  if (tty) err.write('Shared terminal '+clean(id)+' · input is visible to the room · exit to leave\n');
  /** @type {import('node:readline').Interface & { closed?: boolean } | undefined} */
  let rl;
  /** @type {Promise<void> | null | undefined} */
  let pending;
  /** @type {Error | undefined} */
  let failure;
  let editingLine=false, cancelledQueue=false;
  const target = flags.context ? ' --context '+flags.context : flags.project ? ' --project '+flags.project :
    (flags.workspace ? ' --workspace '+JSON.stringify(flags.workspace) : '')+(flags.page ? ' --page '+flags.page : '');
  const resume=(/** @type {string} */ windowId)=>'tendril shell'+target+' --attach '+windowId;
  const inspect=(/** @type {string} */ operationId)=>'tendril inspect'+target+' --operation '+operationId;
  const recovery=tty && !flags.tty && !flags.url && flags.history!=='off' ? recoveryStore(session) : null;
  if (recovery) {
    try {
      for (const row of await recovery.list())
        err.write(clean('Unconfirmed foreground operation for '+row.id+' · '+inspect(row.operationId)+' · '+row.file)+'\n');
    } catch (e) { err.write('Could not read foreground recovery records. '+clean(/** @type {Error} */ (e).message)+'\n'); }
  }
  function prompt(prefix='') {
    if (!tty || !rl || rl.closed) return;
    editingLine=true;
    rl.setPrompt((pending?'[pending] ':prefix)+clean(flags.context || flags.project || flags.page || 'shared')+':'+clean(cwd)+'$ ');
    rl.prompt(Boolean(prefix));
  }
  async function fence() {
    await pending;
    if (failure) throw failure;
    signal?.throwIfAborted();
  }
  /** @param {{ operationId: string, done: Promise<unknown>, record: { file: string, remove(): void } }} exit */
  function watch({operationId,done,record}) {
    err.write('Pending '+clean(operationId)+' · type ahead while the workspace confirms.\n');
    /** @type {PromiseWithResolvers<never>} */
    const interrupt=Promise.withResolvers();
    const abort=()=>interrupt.reject(signal?.reason);
    if (signal?.aborted) abort();
    else signal?.addEventListener('abort',abort,{once:true});
    pending=Promise.race([done,interrupt.promise]).then(()=>{
      status=0;
      pending=null;
      keep=flags.keep || flags.attach!==undefined;
      let message='Exit confirmed locally · publication unconfirmed';
      try { record.remove(); } catch { message+=' · recovery file remains at '+record.file; }
      // Let readline redraw wrapped input and preserve its editing cursor.
      if (editingLine && !rl?.closed) prompt('['+clean(message)+'] ');
      else err.write(clean(message)+'\n');
    },error=>{
      keep=true;
      failure=Object.assign(Error(clean('Foreground exit unconfirmed. '+(error?.message??'Interrupted.')+' No queued commands ran. Check '+
        inspect(operationId)+' before rejoining with '+resume(id)+'. Recovery file '+record.file),{cause:error}),{operation:{operationId}});
      if (editingLine && !rl?.closed) out.write('\n');
      rl?.close();
    }).finally(()=>signal?.removeEventListener('abort',abort));
  }
  const foreground = async (/** @type {string[] | null} */ argv,allowHistory=true) => {
    keep = true;
    const opening = setTimeout(()=>err.write('Opening '+clean(argv?.[0] ?? win.pid)+' in '+clean(id)+'… Ctrl+] detaches after startup.\n'),350);
    /** @type {Parameters<typeof watch>[0] | undefined} */
    let handoff;
    const onPending=recovery && allowHistory && !flags.wait ? (/** @type {import('./terminal-job.mjs').PendingExit} */ request)=>{
      try {
        const record=recovery.record(request);
        handoff={operationId:request.operationId,done:request.done,record};
        request.done.catch(()=>{});
        return true;
      } catch {
        return false;
      }
    } : undefined;
    const result = await job({session,win,argv,cwd,input,out,signal,onPending,onReady:()=>clearTimeout(opening)})
      .finally(()=>clearTimeout(opening));
    if (result.detached) {err.write('Detached. Resume with '+clean(resume(id))+'\n');return false;}
    if (result.pending) {
      watch(/** @type {Parameters<typeof watch>[0]} */ (handoff));
      return true;
    }
    status=/** @type {number} */ (result.exitCode);
    keep = flags.keep || flags.attach !== undefined;
    return true;
  };
  if (flags.attach !== undefined) {
    const rows = /** @type {{ command: { cmd: string }, result: { stdout: string, stderr: string, cwd?: string } }[]} */ (await session.query('os/journals',{stream}));
    for (const row of rows) {
      if (tty) output(out,'$ '+row.command.cmd+'\n'+row.result.stdout+row.result.stderr);
      cwd=row.result.cwd ?? cwd;
    }
    if (win.pid && !await foreground(null)) return 0;
  }
  const editor=()=>createInterface({...editing?.options(),input,output:tty?out:undefined,terminal:tty,crlfDelay:Infinity,signal});
  try {
    if (flags.tty) { await foreground(args); return status; }
    let finished=false;
    while (!finished && !signal?.aborted) {
      rl=editor();
      if (failure) throw failure;
      // Enter and Ctrl-C may arrive together before the iterator resumes.
      rl.on('line',()=>{editingLine=false;});
      rl.on('SIGINT',()=>{
        if (pending && !editingLine) {
          cancelledQueue=true;
          err.write('Queued commands cancelled. Waiting for the foreground operation before leaving.\n');
          rl?.close();
          return;
        }
        rl?.write(null,{ctrl:true,name:'u'});out.write('^C\n');prompt();
      });
      prompt();
      finished=true;
      for await (const line of rl) {
        await fence();
        if (cancelledQueue || line.trim()==='exit') return 0;
        try { await editing?.record(line); }
        catch (error) { err.write('Could not save local history. '+clean(/** @type {Error} */ (error).message)+'\n'); }
        const argv=tty && foregroundArgv(line);
        if (argv && jobs.includes(argv[0].replace(/^\/pkg\//u,''))) {
          rl.close();
          if (!await foreground(argv,!/^\s/u.test(line))) return 0;
          finished=false;
          break;
        }
        if (line.trim()) {
          const report=(/** @type {RunResult} */ result)=>{
            cwd=result.cwd ?? cwd;
            status=print(result);
          };
          const tracking=flags.timings || flags.wait ? {
            reader,signal,wait:flags.wait,onResult:report,
            progress:(/** @type {string} */ detail,/** @type {number} */ ms)=>err.write(ms+' ms · '+detail+'\n'),
          } : undefined;
          const result=await runLine(session,{cmd:line,cwd},stream,tracking);
          if (!tracking) report(result);
        }
        prompt();
      }
    }
    await fence();
    return status;
  } finally {
    rl?.close();
    if (!keep && !signal?.aborted) await change(session,'closeWindow',{id,order:win.order});
  }
}
