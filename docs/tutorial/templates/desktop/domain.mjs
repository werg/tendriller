import { planBuild, buildPackage, publicationPlan } from '@tendriller/kit/helpers/build-plan';
import { joinTrials, joinEvidence } from '@tendriller/kit/helpers/interaction';
import { stepValidation } from './step-program.mjs';
import { executionPolicySource } from '@tendriller/kit/helpers/execution-provider';
import { catalog } from './gui-catalog.mjs';
import { pinApplicationInterface } from '@tendriller/kit/helpers/pinned-interface';
import { defineApplication, defineCommand, defineQuery } from '@chronolog/peer-session/browser';

/**
 * Chronolog Workspace:
 * - `wm` topic (same `os` domain as its drive): shared multiplayer window roster, registered Wasm interactive
 *   apps, and shared agentic edit proposals (`openProposal`, `acceptProposal`, `rejectProposal`)
 *   with live `appRevision`. Focus and Split/Focus layout live per-tab locally (with opt-in
 *   ephemeral `os.presence` Follow mode — 0 log writes).
 * - `vfs` topic (domain `os`): shared demand-paged `chronolog/vfs` mounted at `/mnt` by `os/desktop`
 *   and `procs` (`chronolog/proc-tree`), provisioned via `DESKTOP_SANDBOX` in `setup.mjs`.
 */
const wmProgramSource = `
import { open as openImage } from 'chronolog:pages';
import { sha256 } from 'chronolog:crypto';
const joinTrials = (${joinTrials.toString()});
const joinEvidence = (${joinEvidence.toString()});
function experience(cur,w,point,rows) {
  const descriptor=point.execution.descriptor, controls=point.action.display.buttons.length;
  const scope={build:w.build,descriptor,controls};
  const key=w.build+'@'+descriptor;
  const old=cur.experience[key]??joinEvidence(scope);
  if(!rows?.length)return old;
  const next=joinEvidence(scope,old,{...old,rows});
  if(JSON.stringify(old.rows)===JSON.stringify(next.rows))return old;
  cur.experience[key]=next;
  // Only invalidate open panels for this exact build and grant.
  for(const win of Object.values(cur.windows)){
    if(win.build===w.build && win.points?.at(-1)?.execution?.descriptor===descriptor)
      cur.windows[win.id]={...win,experienceRevision:(win.experienceRevision??0)+1};
  }
  // Bound the hot index. Closed builds are evicted first.
  const keys=Object.keys(cur.experience);
  if(keys.length>64){
    const live=new Set(Object.values(cur.windows).map(win=>win.build+'@'+win.points?.at(-1)?.execution?.descriptor));
    delete cur.experience[keys.filter(k=>!live.has(k)).sort().at(-1)];
  }
  return next;
}
// Observe reversed paths already present on sibling branches. Comparing full
// commands here avoids treating two taps at different coordinates as a swap.
function learnPaths(cur,w,saved,rows){
  const first=w.points.at(-2), second=w.points.at(-1);
  if(!first || !second?.action?.command || second.parent!==first.id)return;
  const same=(a,b)=>a?.length===3 && a.every((n,i)=>n===b[i]);
  for(const other of Object.values(cur.windows)){
    if(other.build!==w.build || !other.execution)continue;
    for(let i=2;i<other.points.length;i++){
      const end=other.points[i], mid=other.points[i-1], base=other.points[i-2];
      if(base.digest!==first.digest || mid.parent!==base.id || end.parent!==mid.id ||
         end.execution.descriptor!==saved.execution.descriptor ||
         !same(mid.action.command,saved.action.command) || !same(end.action.command,second.action.command))continue;
      rows.push([second.action.command[0],saved.action.command[0],end.digest===saved.digest?1:2,[]]);
      break;
    }
  }
}
const publicationPlan = (${publicationPlan.toString()});
const planBuild = (${planBuild.toString()});
const buildPackage = (${buildPackage.toString()});
const provider = (${executionPolicySource})('wm:');
${stepValidation}
const profiles = ${JSON.stringify(Object.fromEntries(catalog.map(app=>[app.id,app.seats||0])))};
const WM_FORMAT = 'chronolog-wm/v4';
const MAX_WINDOWS = 16;
const MAX_WINDOWS_PER_USER = 10;
const MAX_PROPOSALS = 24;
const MAX_PROPOSALS_PER_USER = 6;
const PROPOSAL_COOLDOWN_MS = 2000;
const ID_RE = /^[A-Za-z0-9._-]{1,64}$/;
const KINDS = new Set(['gui', 'terminal', 'tui', 'canvas', 'view', 'editor', 'agent-studio', 'preview', 'procs', 'sqlite-studio', 'git-viewer', 'markdown-studio']);

const isAdmin = (ctx, tx) => Boolean(ctx && typeof ctx.can === 'function' && ctx.can('administrator', tx.author));

function principalOf(tx) {
  if (typeof tx.account === 'string' && tx.account) return tx.account;
  if (tx.guest && typeof tx.guest.account === 'string' && tx.guest.account) return tx.guest.account;
  return String(tx.author);
}

function normalize(state) {
  if (!state || typeof state !== 'object' || state.format !== WM_FORMAT) {
    return {
      format: WM_FORMAT,
      nextOrder: 1,
      appRevision: 1,
      demoLock: false,
      windows: {},
      apps: {}, packages: {},
      requests:{},builds: {},
      trialRevision:0, trials:{}, experience:{}, proposals: {},
    };
  }
  return {
    format: WM_FORMAT,
    nextOrder: Number.isSafeInteger(state.nextOrder) && state.nextOrder > 0 ? state.nextOrder : 1,
    appRevision: Number.isSafeInteger(state.appRevision) && state.appRevision > 0 ? state.appRevision : 1,
    demoLock: Boolean(state.demoLock),
    windows: { ...(state.windows ?? {}) },
    apps: { ...(state.apps ?? {}) }, packages: { ...(state.packages ?? {}) },
    requests:{...state.requests},builds: { ...(state.builds ?? {}) },
    trialRevision:state.trialRevision??0, trials:{...state.trials}, experience:{...state.experience}, proposals: { ...(state.proposals ?? {}) },
  };
}

function derivedResult(ctx,tx){
      const os=ctx.topic('os/desktop'), row=os?.results?.at(-1);
      if(tx.updateIndex!==2 || tx.updates.length!==3 || tx.updates[0].topic!=='os/desktop' ||
         tx.updates[1].topic!=='vfs' || tx.updates[1].input?.command!=='applyFrom' ||
         tx.updates[1].input?.arguments?.topic!=='os/desktop' ||
         os?.driveOutput?.opId!==tx.opId || !row || row.operationId!==tx.operationId)
        return null;
      return {os,row};
}
const implementation = {
  reduce(state, tx, ctx) {
    const cur = normalize(state);
    const input = tx.payload ?? {};
    const at = Number(tx.authorTimestampMs || 0);
    const who = principalOf(tx);
    const admin = isAdmin(ctx, tx);

    if(input.action==='requestBuild'){
      if(!admin)return {ok:false,code:'wm:admin_only'};
      const {name,title,source,language,display}=input;
      if(typeof source!=='string'||!source.length||source.length>32768||
         typeof language!=='string'||!/^[a-z][a-z0-9-]{0,20}$/.test(language)||
         typeof name!=='string'||!/^[a-z][a-z0-9-]{0,43}$/.test(name)||
         typeof title!=='string'||!title.trim()||title.length>48||
         ![display?.width,display?.height,display?.stateBytes].every(Number.isSafeInteger)||
         display.width<1||display.height<1||display.width>256||display.height>256||
         display.stateBytes<0||display.stateBytes+display.width*display.height*4>65536||
         !Array.isArray(display.buttons)||display.buttons.length>8||
         !display.buttons.every(b=>typeof b==='string' && b.length>0 && b.length<=24))
        return {ok:false,code:'wm:invalid_build'};
      const drv={format:'tendriller/native-request/v1',name,title,language,kind:'rgba-wasm',
        sourceSha256:sha256(source),display:{width:display.width,height:display.height,stateBytes:display.stateBytes,buttons:display.buttons}};
      const key='pkg-'+name, prior=cur.requests[key];
      if(prior ? !prior.failed : Object.keys(cur.requests).length>=4)return {ok:false,code:'wm:build_busy'};
      cur.requests[key]={id:tx.opId,source,drv,drvHash:sha256(JSON.stringify(drv)),base:cur.packages['pkg-'+name]?.build??null};
      return {ok:true,state:cur};
    }
    if(input.action==='endBuild'){
      const key=Object.keys(cur.requests).find(key=>cur.requests[key].id===input.id);
      if(!admin || !key)return {ok:false,code:'wm:stale_build'};
      if(input.failed===true)cur.requests[key]={...cur.requests[key],failed:true};
      else delete cur.requests[key];
      return {ok:true,state:cur};
    }
    if (input.action === 'installPackage') {
      const { name, build, title, bytes } = input;
      if (typeof name !== 'string' || !/^pkg-[a-z][a-z0-9-]{0,47}$/.test(name) ||
          Object.hasOwn(profiles, name)) return { ok: false, code: 'wm:invalid_package' };
      const prior = cur.packages[name];
      if ((prior?.build ?? null) !== input.base) return { ok: false, code: 'wm:package_changed' };

      let derivation=null;
      if (input.recipe != null) {
        let receipt=cur.builds[input.recipe];
        if(input.native){
          const q=cur.requests[name];
          if(!admin || !q || q.failed || input.remove || q.id!==input.native.id ||
            q.base!==input.base || q.drvHash!==input.recipe ||
            typeof input.native.compiler!=='string' || !input.native.compiler.trim() || input.native.compiler.length>256)
            return {ok:false,code:'wm:stale_build'};
          receipt={drv:q.drv,drvHash:q.drvHash,engine:input.native.compiler,
            authority:'release-publisher',author:tx.author,intent:tx.opId,createdAtMs:at};
          delete cur.requests[name];
        }
        const raw=input.artifact;
        if(!receipt || receipt.drvHash!==input.recipe || receipt.drv.kind!=='rgba-wasm' ||
          name!=='pkg-'+receipt.drv.name || title!==receipt.drv.title ||
          typeof raw!=='string' || raw.length>1048576 ||
          sha256(buildPackage(receipt.drv,input.recipe,raw))!==build)
          return {ok:false,code:'wm:invalid_artifact'};
        const file=openImage();
        try {
          file.write(0,{base64:raw});
          const digest=sha256(file.read(0,file.size()));
          if(input.native)receipt.rawDigest=digest;
          if(file.readBase64(0,file.size())!==raw || digest!==receipt.rawDigest)
            return {ok:false,code:'wm:artifact_mismatch'};
        } finally {file.close()}
        if(!input.native){
          const proof=derivedResult(ctx,tx), d=receipt.drv;
          const cmd=tx.updates[0].input.command;
          const check=publicationPlan(d,build,bytes,input.prefix);
          if(!proof || !check?.cmd || proof.os.packages?.[d.compiler.tool]?.ref!==d.compiler.ref ||
            proof.os.packages?.['wasm-tools']?.ref!==d.validatorRef ||
            cmd?.cmd!==check.cmd || cmd.cwd!=='/mnt/shared' || Object.keys(cmd).length!==2 ||
            proof.row.command.cmd!==cmd.cmd || proof.row.result.exitCode!==0 ||
            proof.row.result.stdout.trim()!==check.stdout)
            return {ok:false,code:'wm:stale_build'};
        }
        derivation=receipt;
      }
      const prefix = input.prefix === '/shared/packages' ? '/shared/packages' : '/system';
      if (input.remove === true) {
        if (!admin && (!prior || prior.owner !== who)) return { ok: false, code: 'wm:admin_only' };
        if (!prior) return { ok: false, code: 'wm:package_changed' };
        delete cur.packages[name];
      } else {
        // Non-admin room participants may publish community packages with a checked build receipt into /shared/packages
        // when demoLock is off (or update packages they own). Admin retains full authority.
        if (!admin) {
          if (cur.demoLock) return { ok: false, code: 'wm:demo_locked' };
          if (!derivation || prefix !== '/shared/packages') return { ok: false, code: 'wm:admin_only' };
          if (prior && prior.owner !== who) return { ok: false, code: 'wm:package_owner' };
        }
        if (typeof build !== 'string' || !/^[0-9a-f]{64}$/.test(build) ||
           !Number.isInteger(bytes) || bytes < 1 || bytes > 1048576 ||
           typeof title !== 'string' || !title.trim() || title.length > 48 ||
           (!prior && Object.keys(cur.packages).length >= 32)) return { ok: false, code: 'wm:invalid_package' };
        cur.packages[name] = {
          name,
          build,
          title: title.trim(),
          bytes,
          ...(prefix === '/shared/packages' ? { prefix } : {}),
          ...(derivation ? { derivation, owner: prior?.owner ?? who } : {}),
        };
      }
      return { ok: true, state: cur };
    }
    if(input.action==='recordBuild'){
      if(cur.demoLock && !admin)return {ok:false,code:'wm:demo_locked'};
      const proof=derivedResult(ctx,tx);
      if(!proof)return {ok:false,code:'wm:missing_build'};
      const {os,row}=proof;
      if(typeof input.recipe!=='string'||input.recipe.length>4096)return {ok:false,code:'wm:invalid_build'};
      let drv;
      try{drv=JSON.parse(input.recipe)}catch{return {ok:false,code:'wm:invalid_build'}}
      const drvHash=sha256(input.recipe), plan=planBuild(drv,drvHash);
      const cmd=tx.updates[0].input.command;
      if(!plan || os.packages?.[drv.compiler.tool]?.ref!==drv.compiler.ref || !drv.compiler.ref ||
          !drv.validatorRef || os.packages?.['wasm-tools']?.ref!==drv.validatorRef ||
          cmd?.cmd!==plan.cmd || row.command.cmd!==plan.cmd || cmd.cwd!=='/mnt/shared' ||
          Object.keys(cmd).length!==2 || (drv.kind==='rgba-wasm' && !drv.display))
        return {ok:false,code:'wm:invalid_build'};
      const {usage,stdout,exitCode}=row.result;
      if(exitCode!==0)return {ok:false,code:'wm:compiler_failed'};
      const lines=stdout.trim().split('\\n');
      const rawDigest=lines[1]?.slice(0,64);
      if(!Number.isSafeInteger(usage?.wasmOps) || usage.wasmOps<1 ||
        lines.length!==2 || lines[0]!==drv.sourceSha256+'  '+plan.src ||
        !/^[a-f0-9]{64}$/.test(rawDigest) || lines[1]!==rawDigest+'  '+plan.out)
        return {ok:false,code:'wm:build_digest'};
      const keys=Object.keys(cur.builds);
      if(!cur.builds[drvHash] && keys.length>=24)
        delete cur.builds[keys.sort((a,b)=>cur.builds[a].createdAtMs-cur.builds[b].createdAtMs || (a<b?-1:1))[0]];
      cur.builds[drvHash]={drvHash,drv,rawDigest,usage,operationId:row.operationId,
        intent:tx.opId,author:tx.author,createdAtMs:at};
      return {ok:true,state:cur};
    }
    if (input.action === 'setProvider' || input.action === 'requestExecution') {
      const w=cur.windows[input.id];
      if(!w?.execution) return {ok:false,code:'wm:gui_missing'};
      const result=provider.change(w.execution,w.build,w.points.at(-1)?.id??null,input,tx.author,admin || w.owner===who);
      if(result.code) return result;
      if(input.action === 'requestExecution' && !validStep(w.points.at(-1),input.args))
        return {ok:false,code:'wm:invalid_request'};
      cur.windows[w.id]={...w,execution:result.execution,updatedAtMs:at};
      return {ok:true,state:cur};
    }
    if (input.action === 'registerApp') {
      if (!admin) return { ok: false, code: 'wm:admin_only' };
      const name = typeof input.name === 'string' ? input.name.trim() : '';
      const descriptorRef = typeof input.descriptorRef === 'string' ? input.descriptorRef : '';
      if (!ID_RE.test(name) || !descriptorRef.startsWith('cas:sha256-')) return { ok: false, code: 'invalid_app' };
      cur.apps[name] = { name, descriptorRef, kind: typeof input.kind === 'string' ? input.kind : 'tui' };
      return { ok: true, state: cur };
    }

    if (input.action === 'setDemoLock') {
      if (!admin) return { ok: false, code: 'wm:admin_only' };
      cur.demoLock = Boolean(input.lockLiveApp ?? input.locked);
      return { ok: true, state: cur };
    }

    if (input.action === 'resetDemo') {
      if (!admin) return { ok: false, code: 'wm:admin_only' };
      for (const [id, w] of Object.entries(cur.windows)) {
        if (!w.pinned) delete cur.windows[id];
      }
      for (const [id, p] of Object.entries(cur.proposals)) {
        if (p.status !== 'accepted') delete cur.proposals[id];
      }
      return { ok: true, state: cur };
    }

    if (input.action === 'setSeat') {
      const w = cur.windows[input.id];
      const slot = input.slot;
      if (!w?.seats || !Number.isInteger(slot) || slot<0 || slot>=w.seats.length ||
          typeof input.client !== 'string' || !ID_RE.test(input.client) || typeof input.join!=='boolean')
        return {ok:false,code:'wm:invalid_seat'};
      if (w.epoch !== input.epoch) return {ok:false,code:'wm:seat_changed'};
      const seats = w.seats.slice();
      const occupied = seats[slot];
      if (input.join) {
        if (occupied && occupied.author !== tx.author) return {ok:false,code:'wm:seat_taken'};
        if (seats.some((s,i)=>i!==slot && s?.author===tx.author)) return {ok:false,code:'wm:already_seated'};
        seats[slot] = {author:tx.author,client:input.client};
      } else {
        if (!occupied || (occupied.author!==tx.author && w.owner!==who && !admin))
          return {ok:false,code:'wm:seat_owner'};
        seats[slot] = null;
      }
      cur.windows[w.id] = {...w,seats,epoch:w.epoch+1,updatedAtMs:at};
      return {ok:true,state:cur};
    }

    if(input.action==='recordTrial'){
      if(!admin && !ctx.can('writer',tx.author))return {ok:false,code:'wm:writer_only'};
      const w=cur.windows[input.id];
      if(!w || w.pkg)return {ok:false,code:'wm:missing_window'};
      if(w.kind==='gui'){
        const point=w.points.find(p=>p.id===input.point);
        if(!point || point.author!==who || w.build!==input.build)
          return {ok:false,code:'wm:invalid_trial_origin'};
      }else{
        const proc=ctx.topic('procs')?.procs?.[w.pid];
        if(!proc?.descriptorRef || proc.descriptorRef!==input.build || !input.point ||
           !proc.stepHistory?.some(p=>p.checkpointRoot===input.point))
          return {ok:false,code:'wm:invalid_trial_origin'};
      }
      const key='trial.'+input.build;
      const previous=cur.trials[key]??[];
      let rows;
      try { rows=joinTrials(previous,[input.row]); }
      catch {return {ok:false,code:'wm:invalid_trial'}}
      if(JSON.stringify(rows)!==JSON.stringify(previous)){
        // The serialized fold supplies a deterministic eviction order.
        if(!cur.trials[key] && Object.keys(cur.trials).length>=64)
          delete cur.trials[Object.keys(cur.trials).sort()[0]];
        cur.trials[key]=rows;
        cur.trialRevision++;
      }
      return {ok:true,state:cur};
    }
    if(input.action==='learn'){
      if(!admin && !ctx.can('writer',tx.author))return {ok:false,code:'wm:writer_only'};
      const w=cur.windows[input.id], index=w?.points?.findIndex(p=>p.id===input.point);
      if(!w?.execution || !(index>=2))return {ok:false,code:'wm:missing_pair'};
      const [base,a,b]=w.points.slice(index-2,index+1);
      if(a.parent!==base.id || b.parent!==a.id || b.execution.descriptor!==input.descriptor ||
         w.build!==input.build || ![1,2].includes(input.outcome))
        return {ok:false,code:'wm:invalid_pair'};
      try {experience(cur,w,b,[[a.action.command[0],b.action.command[0],input.outcome,input.path]])}
      catch {return {ok:false,code:'wm:invalid_evidence'}}
      return {ok:true,state:cur};
    }
    if (input.action === 'commitStep') {
      const w=cur.windows[input.id];
      if(!w?.execution || tx.updateIndex!==1 || tx.updates[0].topic!=='runs')
        return {ok:false,code:'wm:missing_execution'};
      const run=ctx.topic('runs'), r=run?.receipt, m=run?.metadata;
      if(!r || r.intent!==tx.opId || r.author!==tx.author || m.id!==w.id ||
         m.build!==w.build || m.base!==(w.points.at(-1)?.id??null) ||
         !provider.accepts(w.execution,m,tx.author,m.args))
        return {ok:false,code:'wm:stale_provider'};
      const [action,x,y]=m.args;
      const label=action===0?'Start':action===-1?'Tap '+x+', '+y:m.display.buttons[action-1];
      const saved={id:tx.opId,parent:m.base,time:at,author:who,label,path:'/',size:r.size,length:r.size,digest:r.digest,
        execution:{...r,epoch:m.epoch,client:m.client,request:m.request},
        action:{display:m.display,command:m.args,...(m.rebasedFrom && {rebasedFrom:m.rebasedFrom}),summary:label,scope:'WASI derivation',verdict:'saved'}};
      const rows=[];
      if(m.rebasedFrom){
        const index=w.points.findIndex(p=>p.id===m.rebasedFrom);
        for(const p of w.points.slice(index+1))rows.push([p.action.command[0],action,1,[]]);
      }
      learnPaths(cur,w,saved,rows);
      if(rows.length)experience(cur,w,saved,rows);
      cur.windows[w.id]={...cur.windows[w.id],execution:{...w.execution,pending:null},points:[...w.points.slice(-47),saved],updatedAtMs:at};
      return {ok:true,state:cur};
    }
    if (input.action === 'saveGui') {
      const w = cur.windows[input.id];
      if (!w || w.kind !== 'gui' || w.build !== input.build) return {ok:false,code:'wm:gui_missing'};
      if (w.seats && (input.epoch!==w.epoch || w.seats[0]?.author!==tx.author || w.seats[0]?.client!==input.client))
        return {ok:false,code:'wm:stale_clock'};
      if(w.execution) return {ok:false,code:'wm:derived_only'};
      const head = w.points.at(-1)?.id ?? null;
      if (head !== input.base) return {ok:false,code:'wm:gui_stale'};
      const p = input.point;
      if (!p || p.file!==p.id || typeof p.id !== 'string' || !ID_RE.test(p.id) ||
          w.points.some(e=>e.id===p.id) || !/^[a-f0-9]{64}$/.test(p.digest) ||
          !Number.isSafeInteger(p.length) || p.length < 1 || p.length > 33554432 ||
          !Number.isSafeInteger(p.size) || p.size < 1 || p.size > 4194304 ||
          typeof p.label !== 'string' || typeof p.gzip !== 'boolean' || p.path !== '/' ||
          !p.action || (p.action.start != null && (!Array.isArray(p.action.start) || p.action.start.length>64 || p.action.start.some(x=>!Number.isSafeInteger(x)))) ||
          typeof p.action.summary !== 'string' || JSON.stringify(p).length > 4096 ||
          (p.parent !== head && !w.points.some(e=>e.id===p.parent))) return {ok:false,code:'wm:gui_invalid'};
      // A peer can propose a replay, never a successful local verification.
      const action={...p.action};
      delete action.evidence;
      action.verdict=(action.kind==='input'||action.kind==='recipe') &&
        /^[a-f0-9]{64}$/.test(action.observed) ? 'pending' : 'saved';
      const saved={...p,action,time:at,author:who};
      cur.windows[w.id] = {...w, points:[...w.points.slice(-47), saved],updatedAtMs:at};
      return {ok:true,state:cur};
    }

    if (input.action === 'openWindow') {
      const id = typeof input.id === 'string' && ID_RE.test(input.id) ? input.id : ('win-' + String(tx.opId).slice(0, 12));
      const kind = typeof input.kind === 'string' && KINDS.has(input.kind) ? input.kind : 'terminal';
      const existing = cur.windows[id];
      if (existing?.kind === 'gui' || (kind === 'gui' && existing)) return {ok:false,code:'wm:gui_exists'};
      let gui = {};
      if (kind === 'gui') {
        const pkg = (input.source ? cur.windows[input.source.id]?.pkg : cur.packages[input.appName]);
        if (typeof input.appName !== 'string' || typeof input.build !== 'string' || !/^[a-f0-9]{64}$/.test(input.build) || (!Object.hasOwn(profiles,input.appName) && (!pkg || pkg.name!==input.appName || pkg.build!==input.build)))
          return {ok:false,code:'wm:gui_invalid'};
        gui = {build:input.build,points:[]};
        if (pkg && pkg.name===input.appName) {
          gui.pkg=pkg;gui.launcher=tx.author;
          gui.execution={epoch:0,runner:null,offer:null,pending:null};
        }
        const slots = profiles[input.appName];
        if (slots) {
          gui.seats = Array(slots).fill(null);
          gui.epoch = 0;
        }
        if (input.source) {
          const src = cur.windows[input.source.id];
          const origin = src?.points?.find(p=>p.id===input.source.point);
          if (!origin || src.build!==input.build || src.appName!==input.appName) return {ok:false,code:'wm:gui_missing'};
          gui.points = [{...origin,id:'fork-'+id,parent:origin.id,time:at,author:who,
            action:{...(gui.pkg && {display:origin.action.display}),summary:'Forked · '+origin.label,verdict:'saved',observed:origin.action.observed ?? null}}];
        }
      }
      if (!existing) {
        if (!admin) {
          const owned = Object.values(cur.windows).filter(w => w.owner === who).length;
          if (owned >= MAX_WINDOWS_PER_USER) return { ok: false, code: 'wm:window_limit' };
        }
        if (Object.keys(cur.windows).length >= MAX_WINDOWS) {
          const evict = Object.values(cur.windows)
            .filter(w => !w.pinned)
            .sort((a, b) => (a.order ?? 0) - (b.order ?? 0))[0];
          if (!evict) return { ok: false, code: 'too_many_windows' };
          delete cur.windows[evict.id];
        }
      }
      const title = typeof input.title === 'string' && input.title.trim() ? input.title.trim().slice(0, 80) : kind;
      cur.windows[id] = {
        ...gui, id,
        title,
        kind,
        appName: typeof input.appName === 'string' ? input.appName.slice(0, 64) : (existing?.appName ?? null),
        pid: typeof input.pid === 'string' ? input.pid.slice(0, 64) : (existing?.pid ?? null),
        path: typeof input.path === 'string' ? input.path.slice(0, 256) : (existing?.path ?? null),
        order: existing ? existing.order : cur.nextOrder++,
        owner: existing ? existing.owner : who,
        pinned: admin ? (input.pinned !== undefined ? Boolean(input.pinned) : Boolean(existing?.pinned)) : Boolean(existing?.pinned),
        updatedAtMs: at,
      };
      return { ok: true, state: cur };
    }

    if (input.action === 'closeWindow') {
      const id = typeof input.id === 'string' ? input.id : '';
      const existing = cur.windows[id];
      if (!existing) return { ok: true, state: cur };
      if (existing.pinned && !admin) return { ok: false, code: 'wm:pinned_window' };
      if (existing.owner && existing.owner !== who && !admin) return { ok: false, code: 'wm:not_window_owner' };
      delete cur.windows[id];
      return { ok: true, state: cur };
    }

    if (input.action === 'openProposal') {
      const id = typeof input.id === 'string' && ID_RE.test(input.id) ? input.id : ('prop-' + String(tx.opId).slice(0, 10));
      if (!admin && !Object.hasOwn(cur.proposals, id)) {
        const mine = Object.values(cur.proposals).filter(p => p.owner === who);
        const openMine = mine.filter(p => p.status === 'open');
        if (openMine.length >= MAX_PROPOSALS_PER_USER) return { ok: false, code: 'wm:proposal_limit' };
        const latestAt = mine.reduce((max, p) => Math.max(max, Number(p.createdAtMs || 0)), 0);
        if (latestAt > 0 && at > 0 && at - latestAt < PROPOSAL_COOLDOWN_MS) return { ok: false, code: 'wm:rate_limited' };
      }
      const keys = Object.keys(cur.proposals);
      if (!Object.hasOwn(cur.proposals, id) && keys.length >= MAX_PROPOSALS) {
        const oldest = keys.sort((a, b) => (cur.proposals[a].createdAtMs ?? 0) - (cur.proposals[b].createdAtMs ?? 0))[0];
        if (oldest) delete cur.proposals[oldest];
      }
      const targetPath = typeof input.targetPath === 'string' ? input.targetPath.slice(0, 256) : '/shared/app/page.tsx';
      const stagingDir = typeof input.stagingDir === 'string' ? input.stagingDir.slice(0, 256) : '';
      const rawBuild = input.build && typeof input.build === 'object' ? input.build : null;
      const build = rawBuild ? {
        ok: Boolean(rawBuild.ok),
        totalBytes: Number.isFinite(Number(rawBuild.totalBytes)) ? Number(rawBuild.totalBytes) : 0,
        treeRoot: typeof rawBuild.treeRoot === 'string' ? rawBuild.treeRoot.slice(0, 128) : '',
        diagnostics: typeof rawBuild.diagnostics === 'string' ? rawBuild.diagnostics.slice(0, 1000) : '',
      } : null;
      cur.proposals[id] = {
        id,
        title: typeof input.title === 'string' && input.title.trim() ? input.title.trim().slice(0, 120) : 'Agent Proposal',
        summary: typeof input.summary === 'string' ? input.summary.slice(0, 400) : '',
        author: typeof input.author === 'string' && input.author.trim() ? input.author.trim().slice(0, 64) : who,
        owner: who,
        targetPath,
        stagingDir,
        status: 'open',
        build,
        createdAtMs: at,
        updatedAtMs: at,
      };
      return { ok: true, state: cur };
    }

    if (input.action === 'acceptProposal') {
      if (cur.demoLock && !admin) return { ok: false, code: 'wm:demo_locked' };
      const id = typeof input.id === 'string' ? input.id : '';
      const existing = cur.proposals[id];
      if (!existing) return { ok: false, code: 'unknown_proposal' };
      cur.proposals[id] = { ...existing, status: 'accepted', acceptedBy: who, updatedAtMs: at };
      cur.appRevision += 1;
      return { ok: true, state: cur };
    }

    if (input.action === 'rejectProposal') {
      const id = typeof input.id === 'string' ? input.id : '';
      const existing = cur.proposals[id];
      if (!existing) return { ok: false, code: 'unknown_proposal' };
      if (cur.demoLock && existing.owner !== who && !admin) return { ok: false, code: 'wm:demo_locked' };
      cur.proposals[id] = { ...existing, status: 'rejected', rejectedBy: who, updatedAtMs: at };
      return { ok: true, state: cur };
    }

    return { ok: false, code: 'unknown_action' };
  },

  query(state,req) {
    const cur = normalize(state);
    if(req?.query==='trials')return cur.trials['trial.'+req.build]??[];
    if(req?.query==='experience'){
      const w=cur.windows[req.id], point=w?.points?.at(-1);
      return w?.execution && point ? experience(cur,w,point) : null;
    }
    if(req?.query==='image'){
      const point=cur.windows[req.id]?.points?.find(p=>p.id===req.point);
      if(!point?.execution?.root)return null;
      const file=openImage(point.execution.root,{readOnly:true});
      try {return file.readBase64(0,point.length)} finally {file.close()}
    }
    const list = Object.values(cur.windows).sort((a, b) => (a.order ?? 0) - (b.order ?? 0));
    const proposalList = Object.values(cur.proposals).sort((a, b) => (b.createdAtMs ?? 0) - (a.createdAtMs ?? 0));
    const buildList = Object.values(cur.builds).sort((a, b) => (b.createdAtMs ?? 0) - (a.createdAtMs ?? 0));
    return {
      format: cur.format,
      appRevision: cur.appRevision, trialRevision:cur.trialRevision,
      demoLock: cur.demoLock,
      windows: cur.windows,
      list,
      apps: cur.apps, packages:cur.packages,
      requests:cur.requests,builds: cur.builds,
      buildList,
      proposals: cur.proposals,
      proposalList,
    };
  },
};

const applicationProgram = {
  reduce(state, tx, ctx) {
    const req = tx.payload;
    if (!req || typeof req.command !== 'string' || !Object.hasOwn(req, 'arguments')) return { ok: false, code: 'invalid_command' };
    return implementation.reduce(state, { ...tx, payload: { ...req.arguments, action: req.command } }, ctx);
  },
  query(state, req, ctx) {
    return implementation.query(state, req && typeof req === 'object' ? { query: req.query, ...(req.arguments ?? {}) } : null, ctx);
  },
};
`;

const anyObj = { type: 'object', properties: {}, additionalProperties: true };

export const definition = defineApplication({
  id: 'desktop',
  version: '2',
  commands: {
    installPackage: defineCommand({ description: 'Install, upgrade or remove a versioned GUI package.', input: anyObj, topic: 'wm', command: 'installPackage' }),
    requestBuild: defineCommand({description:'Submit immutable source to an opted-in native publisher.',input:anyObj,topic:'wm',command:'requestBuild'}),
    endBuild: defineCommand({description:'Cancel or fail the current publisher build.',input:anyObj,topic:'wm',command:'endBuild'}),
    recordBuild: defineCommand({description:'Consume a pinned OS compiler result in the same intent.',input:anyObj,topic:'wm',command:'recordBuild'}),
    setProvider: defineCommand({ description: 'Offer, accept or release an execution provider.', input: anyObj, topic: 'wm', command: 'setProvider' }),
    requestExecution: defineCommand({ description: 'Request one action at the current execution head.', input: anyObj, topic: 'wm', command: 'requestExecution' }),
    registerApp: defineCommand({ description: 'Register a pre-compiled proc-tree Wasm app descriptor (admin only).', input: anyObj, topic: 'wm', command: 'registerApp' }),
    setDemoLock: defineCommand({ description: 'Toggle public-demo lock protecting live app promotion and /shared/app writes (admin only).', input: anyObj, topic: 'wm', command: 'setDemoLock' }),
    resetDemo: defineCommand({ description: 'Close non-pinned shared windows and clear open/rejected proposals (admin only).', input: anyObj, topic: 'wm', command: 'resetDemo' }),
    openWindow: defineCommand({ description: 'Open a shared multiplayer window in the workspace.', input: anyObj, topic: 'wm', command: 'openWindow' }),
    setSeat: defineCommand({ description: 'Claim or release a control slot at the expected session epoch.', input: anyObj, topic: 'wm', command: 'setSeat' }),
    recordTrial: defineCommand({description:'Record a bounded observation at a retained process checkpoint.',input:anyObj,topic:'wm',command:'recordTrial'}),
    learn: defineCommand({description:'Report an advisory comparison of two committed actions.',input:anyObj,topic:'wm',command:'learn'}),
    commitStep: defineCommand({description:'Advance a window from the current signed derivation.',input:anyObj,topic:'wm',command:'commitStep'}),
    saveGui: defineCommand({ description: 'Append a shared application checkpoint at the expected parent.', input: anyObj, topic: 'wm', command: 'saveGui' }),
    closeWindow: defineCommand({ description: 'Close a shared window.', input: anyObj, topic: 'wm', command: 'closeWindow' }),
    openProposal: defineCommand({ description: 'Open a branch-previewed agentic edit proposal with unified diff.', input: anyObj, topic: 'wm', command: 'openProposal' }),
    acceptProposal: defineCommand({ description: 'Accept a proposal and bump live appRevision across all connected peers.', input: anyObj, topic: 'wm', command: 'acceptProposal' }),
    rejectProposal: defineCommand({ description: 'Reject a proposal without modifying shared app files.', input: anyObj, topic: 'wm', command: 'rejectProposal' }),
    vfsWrite: defineCommand({ description: 'Write a UTF-8 file directly to the shared VFS.', input: anyObj, topic: 'vfs', command: 'writeFile' }),
    vfsMkdir: defineCommand({ description: 'Create a directory in the shared VFS.', input: anyObj, topic: 'vfs', command: 'mkdir' }),
    vfsDelete: defineCommand({ description: 'Delete a file or directory in the shared VFS.', input: anyObj, topic: 'vfs', command: 'delete' }),
  },
  queries: {
    trials: defineQuery({description:'Read the operation classes observed for a build.',input:anyObj,topic:'wm',query:'trials'}),
    experience: defineQuery({description:'Read bounded control observations for this build and grant.',input:anyObj,topic:'wm',query:'experience'}),
    image: defineQuery({description:'Read the exact bytes of a derived checkpoint.',input:anyObj,topic:'wm',query:'image'}),
    wm: defineQuery({ description: 'All shared windows, registered Wasm apps, and live edit proposals.', input: { anyOf: [{ type: 'null' }, anyObj] }, topic: 'wm', query: 'wm' }),
    vfsRead: defineQuery({ description: 'Read a range of bytes/text from the shared VFS.', input: anyObj, topic: 'vfs', query: 'readRange' }),
    vfsList: defineQuery({ description: 'List entries in a shared VFS directory.', input: anyObj, topic: 'vfs', query: 'readdir' }),
    vfsStat: defineQuery({ description: 'Stat a path in the shared VFS.', input: anyObj, topic: 'vfs', query: 'stat' }),
  },
});

export const WM_REDUCER_SOURCE = pinApplicationInterface(wmProgramSource, { topic: 'wm', ...definition, diagnosticQuery: true });
// An atomic observer of an OS invocation. The submitter chooses the stream,
// never its contents. Keep each stream independent of the OS receipt cache.
export const journalSource = `
export default {
  reduce(state, tx, ctx) {
    const stream = tx.payload?.arguments?.stream;
    const os = ctx.topic(ctx.config.topic);
    const row = os?.results?.at(-1);
    const updates = tx.updates;
    if (tx.payload?.command !== 'record' || typeof stream !== 'string' || !stream || stream.length > 200 ||
        tx.updateIndex !== updates.length - 1 || updates.length < 3 || updates[0].topic !== ctx.config.topic ||
        updates[1].topic !== ctx.config.drive || updates[1].input?.command !== 'applyFrom' ||
        updates[1].input?.arguments?.topic !== ctx.config.topic ||
        os?.driveOutput?.opId !== tx.opId || !row || row.operationId !== tx.operationId ||
        typeof row.command?.cmd !== 'string') return {ok:false,code:'journal:unmatched'};
    const streams = state ?? [];
    const rows = streams.find(s=>s.id===stream)?.rows ?? [];
    if (rows.length && rows.at(-1).result.cwd !== row.command.cwd)
      return {ok:false,code:'journal:directory_changed'};
    const {operationId,user,command,result} = row;
    const clip = value => value.length <= 4096 ? value : value.slice(0,4096) + '…';
    const entry = {operationId, user, command:{cmd:clip(command.cmd),cwd:command.cwd},
      result:{cwd:result.cwd,stdout:clip(result.stdout),stderr:clip(result.stderr),exitCode:result.exitCode}};
    const next = [...rows, entry].slice(-64);
    let remaining = 32768;
    for (let i=next.length-1;i>=0;i--) {
      remaining -= JSON.stringify(next[i]).length;
      if (remaining < 0 && i < next.length-1) { next.splice(0,i+1); break; }
    }
    return {ok:true,state:[...streams.filter(s=>s.id!==stream).slice(-15), {id:stream, rows:next}]};
  },
  query(state, q) {
    return q?.stream ? state?.find(s=>s.id===q.stream)?.rows ?? [] : state ?? [];
  }
}`;
export const imports = Object.freeze({ 'app/wm': WM_REDUCER_SOURCE, 'app/journals':journalSource });
const desktopDrivePolicy = Object.freeze({
  accountsTopic: 'os/desktop',
  homePrefix: '/home',
  adminPaths: ['/system'],
  lockedPaths: [{ prefix: '/shared/app', topic: 'wm', flag: 'demoLock' }],
  maxFileBytes: 256 * 1024,
});

export const topics = Object.freeze({
  'os/journals': Object.freeze({module:'app/journals',domain:'os',config:{topic:'os/desktop',drive:'vfs'}}),
  runs: Object.freeze({module:null,domain:'os'}),
  wm: Object.freeze({ module: 'app/wm', domain: 'os' }),
  vfs: Object.freeze({ module: 'chronolog/vfs', domain: 'os', config: { policy: desktopDrivePolicy } }),
  db: Object.freeze({ module: 'chronolog/sql', domain: 'os' }),
  mail: Object.freeze({ module: null, domain: 'os' }),
  sudo: Object.freeze({ module: null, domain: 'os' }),
});
