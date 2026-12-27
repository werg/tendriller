import { planBuild, buildPackage, publicationPlan } from '@tendriller/kit/helpers/build-plan';
import { stepValidation } from './step-program.ts';
import { catalog, simulationBuildText } from './gui-catalog.ts';
import { DESKTOP_PACK_DIGESTS } from './desktop-assets.ts';
import { simulations } from './simulation-catalog.ts';
import { turnSeatActive, turnSeatFreed, turnSeatRule } from './turn-seats.ts';
import { ledgerProfile, simulationLedger } from '@tendriller/kit/helpers/simulation-runtime';
import { pinApplicationInterface } from '@tendriller/kit/helpers/pinned-interface';
import { defineApplication, defineCommand, defineQuery } from '@chronolog/peer-session/browser';
import type { ApplicationInputSchema } from '@chronolog/peer-session/browser';
import { agentPipe } from '@tendriller/kit/helpers/agent-pipe';
import { browserImports, browserTopics } from '@chronolog/browser/domain';

/**
 * Chronolog Workspace:
 * - `wm` topic (same `os` domain as its drive): shared multiplayer window roster, registered Wasm interactive
 *   apps. Focus and maximize live per-tab locally (with an opt-in Follow mode that reads the
 *   page's presence — 0 log writes).
 * - `vfs` topic (domain `os`): shared demand-paged `chronolog/vfs` mounted at `/mnt` by `os/desktop`
 *   and the `proc-tree/<root>` topics (`chronolog/proc-tree`), provisioned via `DESKTOP_SANDBOX` in `setup.mjs`.
 */
const WM_FORMAT = 'chronolog-wm/v4';
// This release's build of each catalog app, as app-assets.mjs `load` computes it: a document app's
// pack digest, a fixed simulation's hash (taken in the reducer) of the text naming its packs
const packDigests = DESKTOP_PACK_DIGESTS as Readonly<Record<string, string>>;
const appBuilds = Object.fromEntries(catalog.filter(app=>app.runtime!=='fixed').map(app=>[app.id,packDigests[app.id]]));
const simBuildTexts = Object.fromEntries(catalog.filter(app=>app.runtime==='fixed').map(app=>
  [app.id,simulationBuildText(app,packDigests[app.id],packDigests[String(app.engine)])]));
const wmProgramSource = `
import { open as openImage } from 'chronolog:pages';
import { sha256 } from 'chronolog:crypto';
const publicationPlan = (${publicationPlan.toString()});
const planBuild = (${planBuild.toString()});
const buildPackage = (${buildPackage.toString()});
${stepValidation}
const profiles = ${JSON.stringify(Object.fromEntries(catalog.map(app=>[app.id,app.seats||0])))};
const appBuilds = ${JSON.stringify(appBuilds)};
const simBuildTexts = ${JSON.stringify(simBuildTexts)};
const releaseBuild = name => Object.hasOwn(simBuildTexts,name) ? sha256(simBuildTexts[name]) : Object.hasOwn(appBuilds,name) ? appBuilds[name] : undefined;
const simApps = new Set(${JSON.stringify(simulations.map(s=>s.id))});
// Seats in a turn-based window (Chess): only a side's holder moves it (turn-seats.mjs)
const turnSeatRule = (${turnSeatRule.toString()});
const turnSeatFreed = (${turnSeatFreed.toString()});
const turnSeatActive = (${turnSeatActive.toString()});
// Shared real-time simulations: the freeze rule, tape, snapshots and forks (one definition with the runtime)
const simLedger = (${simulationLedger.toString()})(${JSON.stringify(Object.fromEntries(simulations.map(s=>[s.id,ledgerProfile(s)])))}, text => sha256(text));
const WM_FORMAT = ${JSON.stringify(WM_FORMAT)};
const MAX_WINDOWS = 16;
const MAX_WINDOWS_PER_USER = 10;
// A guest (no account on the log, signed in or not) keeps fewer shared windows, and never
// evicts anyone else's: one visitor cannot fill or churn the room.
const MAX_WINDOWS_PER_GUEST = 4;
// Whole-computer forks (UX1): each names a shared branch of this log, so a fork link opens for
// anyone who can read the page. A guest keeps fewer; a full list refuses, it never evicts.
const MAX_FORKS = 16;
const MAX_FORKS_PER_USER = 8;
const MAX_FORKS_PER_GUEST = 2;
// The running index: each shared process a window started, kept from its spawn until it ends, so
// Process Manager lists a running process no window shows without reading its tree. It is
// bookkeeping and never refuses a spawn: full, it drops its oldest entry no window shows (a window
// shows its own) and counts it in unlisted, which Process Manager's Show all can correct.
const RUNNING_MAX = 32;
const runKey = (procTopic, pid) => procTopic + '/' + pid;
const liveProc = p => Boolean(p) && p.status !== 'exited' && p.status !== 'killed';
const procIn = (ctx, procTopic, pid) => ctx.topic(procTopic)?.procs?.[pid];
// Forget an indexed process once its tree says it ended
function forgetEnded(cur, ctx, procTopic, pid) {
  const key = runKey(procTopic, pid);
  if (Object.hasOwn(cur.running, key) && !liveProc(procIn(ctx, procTopic, pid))) delete cur.running[key];
}
function indexRunning(cur, ctx, entry) {
  const key = runKey(entry.procTopic, entry.pid);
  if (Object.hasOwn(cur.running, key)) return;
  if (Object.keys(cur.running).length >= RUNNING_MAX) {
    const shown = new Set(Object.values(cur.windows).filter(w => w.pid && w.procTopic).map(w => runKey(w.procTopic, w.pid)));
    const oldest = Object.entries(cur.running).filter(([k]) => !shown.has(k))
      .sort(([ka, a], [kb, b]) => (a.startedAt - b.startedAt) || (ka < kb ? -1 : 1))[0];
    if (oldest) {
      delete cur.running[oldest[0]];
      // Counted unless it ended (one tree read): Process Manager says how many it no longer lists
      if (liveProc(procIn(ctx, oldest[1].procTopic, oldest[1].pid))) cur.unlisted += 1;
    }
  }
  cur.running[key] = entry;
}
// A branch genesis carries the parent's post-quantum keys and finality policy: about 21 KB for a
// Desktop page, so a record allows 64 KB
const MAX_GENESIS_CHARS = 65536;
// A fork record as readers see it: its genesis parsed (kept as JSON text, see recordFork)
const openedFork = f => {
  let genesis = null;
  try { genesis = typeof f.genesis === 'string' ? JSON.parse(f.genesis) : f.genesis; } catch {}
  return { ...f, genesis };
};
const HEX64_RE = /^[0-9a-f]{64}$/;
const ID_RE = /^[A-Za-z0-9._-]{1,64}$/;
const KINDS = new Set(['gui', 'terminal', 'tui', 'canvas', 'view', 'procs', 'shared-browser']);
const SAFE_BROWSER_URL_RE = /^https?:\\/\\/[^\\s\\u0000-\\u001f]{1,2048}$/i;
// A moderation subject, as the log's bans name it: a device key (hex) or account:<id>
const KEY_RE = /^[0-9a-f]{64,3904}$/;
const ACCOUNT_SUBJECT_RE = /^account:[^\\s\\0]{1,256}$/;

const isAdmin = (ctx, tx) => Boolean(ctx && typeof ctx.can === 'function' && ctx.can('administrator', tx.author));
// The runtime marks a fact written under guest standing (guest_writes) with tx.guest
const isGuest = tx => tx.guest !== undefined && tx.guest !== null;
// A window an administrator (or its member owner) made watch-only for guests
const guestReadOnly = (w, tx) => Boolean(w && w.guests === 'read' && isGuest(tx));

function principalOf(tx) {
  if (typeof tx.account === 'string' && tx.account) return tx.account;
  if (tx.guest && typeof tx.guest.account === 'string' && tx.guest.account) return tx.guest.account;
  return String(tx.author);
}

function parseDesktopStyle(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const out = {};
  if (typeof raw.wallpaper === 'string' && raw.wallpaper.trim() && raw.wallpaper.length <= 64 && /^[a-zA-Z0-9._#(), %:-]+$/.test(raw.wallpaper)) {
    out.wallpaper = raw.wallpaper.trim();
  }
  if (typeof raw.accent === 'string' && raw.accent.trim() && raw.accent.length <= 32 && /^[a-zA-Z0-9#-]+$/.test(raw.accent)) {
    out.accent = raw.accent.trim();
  }
  if (raw.theme === 'system' || raw.theme === 'light' || raw.theme === 'dark') out.theme = raw.theme;
  if (raw.chrome === 'glass' || raw.chrome === 'crisp' || raw.chrome === 'retro') out.chrome = raw.chrome;
  return Object.keys(out).length > 0 ? out : null;
}

function parseDesktopMeta(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const out = {};
  if (typeof raw.name === 'string' && raw.name.trim()) out.name = raw.name.trim().slice(0, 100);
  if (typeof raw.description === 'string') out.description = raw.description.trim().slice(0, 240);
  const style = parseDesktopStyle(raw.style);
  if (style) out.style = style;
  return Object.keys(out).length > 0 ? out : null;
}

function normalize(state) {
  if (!state || typeof state !== 'object' || state.format !== WM_FORMAT) {
    return {
      format: WM_FORMAT,
      nextOrder: 1,
      windows: {},
      apps: {}, packages: {},
      builds: {},
      forks: {},
      running: {},
      unlisted: 0,
    };
  }
  const desktopMeta = parseDesktopMeta(state.desktopMeta);
  const privateMeta = parseDesktopMeta(state.privateMeta);
  const previewStatus = state.previewStatus && typeof state.previewStatus === 'object' ? state.previewStatus : null;
  return {
    format: WM_FORMAT,
    ...(state.demoMode === true && { demoMode: true }),
    ...(desktopMeta && { desktopMeta }),
    ...(privateMeta && { privateMeta }),
    ...(previewStatus && { previewStatus }),
    nextOrder: Number.isSafeInteger(state.nextOrder) && state.nextOrder > 0 ? state.nextOrder : 1,
    windows: { ...(state.windows ?? {}) },
    apps: { ...(state.apps ?? {}) }, packages: { ...(state.packages ?? {}) },
    builds: { ...(state.builds ?? {}) },
    forks: { ...(state.forks ?? {}) },
    running: { ...(state.running ?? {}) },
    unlisted: Number.isSafeInteger(state.unlisted) && state.unlisted > 0 ? state.unlisted : 0,
  };
}

function derivedResult(ctx,tx){
      // What the run before it in this write answered: its record, as the OS's program made it
      const os=ctx.topic('os/desktop'), row=ctx.resultOf(0);
      if(tx.updateIndex!==1 || tx.updates.length!==2 || tx.updates[0].topic!=='os/desktop' ||
         !os || typeof row?.opId!=='string')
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

    if (input.action === 'applyFrom') {
      if (!tx.from || typeof tx.from.topic !== 'string' || !Array.isArray(input.commands)) return { ok: false, code: 'wm:invalid_input' };
      const list = input.commands;
      if (list.length === 0) return { ok: true, state: cur };
      let next = cur;
      for (const item of list) {
        if (!item || typeof item.command !== 'string' || item.command === 'applyFrom') return { ok: false, code: 'wm:invalid_input' };
        const res = implementation.reduce(next, { ...tx, payload: { ...(item.arguments ?? {}), action: item.command } }, ctx);
        if (!res.ok) return res;
        next = res.state;
      }
      return { ok: true, state: next };
    }

    if (input.action === 'installPackage') {
      const { name, build, title, bytes } = input;
      if (typeof name !== 'string' || !/^pkg-[a-z][a-z0-9-]{0,47}$/.test(name) ||
          Object.hasOwn(profiles, name)) return { ok: false, code: 'wm:invalid_package' };
      const prior = cur.packages[name];
      if ((prior?.build ?? null) !== input.base) return { ok: false, code: 'wm:package_changed' };

      let derivation=null;
      if (input.recipe != null) {
        const receipt=cur.builds[input.recipe];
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
          if(file.readBase64(0,file.size())!==raw || digest!==receipt.rawDigest)
            return {ok:false,code:'wm:artifact_mismatch'};
        } finally {file.close()}
        const proof=derivedResult(ctx,tx), d=receipt.drv;
        const cmd=tx.updates[0].input.command;
        const check=publicationPlan(d,build,bytes,input.prefix);
        if(!proof || !check?.cmd || proof.os.packages?.[d.compiler.tool]?.ref!==d.compiler.ref ||
          proof.os.packages?.['wasm-tools']?.ref!==d.validatorRef ||
          cmd?.cmd!==check.cmd || cmd.cwd!=='/mnt/shared' || Object.keys(cmd).length!==2 ||
          proof.row.command.cmd!==cmd.cmd || proof.row.result.exitCode!==0 ||
          proof.row.result.stdout.trim()!==check.stdout)
          return {ok:false,code:'wm:stale_build'};
        derivation=receipt;
      }
      const prefix = input.prefix === '/shared/packages' ? '/shared/packages' : '/system';
      if (input.remove === true) {
        if (!admin && (!prior || prior.owner !== who)) return { ok: false, code: 'wm:admin_only' };
        if (!prior) return { ok: false, code: 'wm:package_changed' };
        delete cur.packages[name];
      } else {
        // Non-admin room participants may publish community packages with a checked build receipt into /shared/packages
        // (or update packages they own). Admin retains full authority.
        if (!admin) {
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
      cur.builds[drvHash]={drvHash,drv,rawDigest,usage,operationId:tx.operationId,
        intent:tx.opId,author:tx.author,createdAtMs:at};
      return {ok:true,state:cur};
    }
    if (input.action === 'registerApp') {
      const name = typeof input.name === 'string' ? input.name.trim() : '';
      // A member takes a free name and keeps it. The field by says that no administrator stands behind it: the shell then does not take the name for a command
      const held = Object.hasOwn(cur.apps, name) ? cur.apps[name] : null;
      if (!admin && (isGuest(tx) || !ctx.can('writer', tx.author) || (held && held.by !== who))) return { ok: false, code: 'wm:admin_only' };
      const descriptorRef = typeof input.descriptorRef === 'string' ? input.descriptorRef : '';
      if (!ID_RE.test(name) || !descriptorRef.startsWith('cas:sha256-')) return { ok: false, code: 'invalid_app' };
      cur.apps[name] = { name, descriptorRef, kind: typeof input.kind === 'string' ? input.kind : 'tui', ...(admin ? {} : { by: who }) };
      return { ok: true, state: cur };
    }

    if (input.action === 'setSeat') {
      // A seat is free, or its holder committed nothing for a while; the owner may free any seat
      const w = cur.windows[input.id];
      // A guest may leave a seat of a watch-only window, never take one
      if (input.join === true && guestReadOnly(w, tx)) return {ok:false,code:'wm:guest_read_only'};
      // A turn-based window's seat is free to take once its holder saved nothing for ten minutes.
      // Without a slot the seat is any free one, picked here in log order (simulationLedger seat)
      const seen = input.join === true ? turnSeatFreed(w, input.slot, at) : w;
      const r = simLedger.seat(seen, input, tx.author, Boolean(w) && (w.owner === who || admin));
      if (!r.ok) return r;
      // Already seated here, no seat free, or leaving a free seat: nothing changes
      if (r.w === seen) return {ok:true,state:cur};
      // The holder's principal too, so a kick by account frees the seats of all its keys
      if (input.join === true && r.w.seats[r.slot]) r.w.seats[r.slot] = {...r.w.seats[r.slot], who};
      if (input.join === true && !r.w.sim) r.w.seats = turnSeatActive(r.w.seats, tx.author, at);
      cur.windows[w.id] = {...r.w,updatedAtMs:at};
      return {ok:true,state:cur};
    }
    if (input.action === 'setWindowAccess') {
      // Watch-only for guests: an administrator, or the window's owner when it is a member.
      // Only app windows, whose every change goes through this topic. A terminal's commands and
      // a process's input go to the OS and process topics, whose rules this topic cannot change,
      // so the flag would claim what it does not enforce (page-wide: guest topics without procs).
      const w = cur.windows[input.id];
      if (!w) return {ok:false,code:'wm:window_missing'};
      if (input.guests !== 'read' && input.guests !== 'write') return {ok:false,code:'wm:invalid_access'};
      if (!admin && (isGuest(tx) || w.owner !== who)) return {ok:false,code:'wm:not_window_owner'};
      if (w.kind !== 'gui' || w.pid) return {ok:false,code:'wm:access_unsupported'};
      const next = {...w,updatedAtMs:at};
      if (input.guests === 'read') next.guests = 'read'; else delete next.guests;
      cur.windows[w.id] = next;
      return {ok:true,state:cur};
    }
    if (input.action === 'kick') {
      // An administrator removes a guest's windows and frees its seats in one step. It does not
      // stop the guest coming back: a ban does (the log's authority), and the page pairs them.
      if (!admin) return {ok:false,code:'wm:admin_only'};
      const subject = typeof input.subject === 'string' ? input.subject : '';
      const account = ACCOUNT_SUBJECT_RE.test(subject) ? subject.slice('account:'.length) : null;
      if (account === null && !KEY_RE.test(subject)) return {ok:false,code:'wm:invalid_subject'};
      if (account === null && ctx.can('administrator', subject)) return {ok:false,code:'wm:kick_admin'};
      const principal = account ?? subject;
      for (const w of Object.values(cur.windows)) {
        if (w.owner === principal) { delete cur.windows[w.id]; continue; }
        if (!w.seats?.some(s => s && (s.who === principal || (account === null && s.author === subject)))) continue;
        const seats = w.seats.map(s => s && (s.who === principal || (account === null && s.author === subject)) ? null : s);
        cur.windows[w.id] = {...w,seats,epoch:w.epoch + 1,updatedAtMs:at};
      }
      // Whole-computer forks (UX1): a kicked guest's fork records go too (the branches stay the log's)
      for (const f of Object.values(cur.forks)) if (f.maker === principal || (account === null && f.author === subject)) delete cur.forks[f.id];
      return {ok:true,state:cur};
    }
    if (input.action === 'simInput' || input.action === 'simTape' || input.action === 'simMerge' || input.action === 'simSnapshot') {
      // A seat's inputs for one segment, a compacted tape, merged tapes, or a final-state snapshot
      const w = cur.windows[input.id];
      if (!w?.sim) return {ok:false,code:'wm:sim_missing'};
      if (guestReadOnly(w, tx)) return {ok:false,code:'wm:guest_read_only'};
      const r = input.action === 'simInput' ? simLedger.input(w, input, tx.author)
        : input.action === 'simTape' ? simLedger.tape(w, input, tx.author)
        : input.action === 'simMerge' ? simLedger.merge(w, input, tx.author)
        : simLedger.snapshot(w, input, tx.author, at, tx.opId);
      if (!r.ok) return r;
      cur.windows[w.id] = {...r.w,updatedAtMs:at};
      return {ok:true,state:cur};
    }

    if (input.action === 'commitStep') {
      const w=cur.windows[input.id];
      if(guestReadOnly(w, tx)) return {ok:false,code:'wm:guest_read_only'};
      if(!w?.pkg || tx.updateIndex!==1 || tx.updates[0].topic!=='runs')
        return {ok:false,code:'wm:missing_execution'};
      const run=ctx.topic('runs'), r=run?.receipt, m=run?.metadata;
      if(!r || r.intent!==(tx.factId ?? tx.opId) || r.author!==tx.author || m.id!==w.id ||
         m.build!==w.build || m.base!==(w.points.at(-1)?.id??null))
        return {ok:false,code:'wm:stale_run'};
      const [action,x,y]=m.args;
      const label=action===0?'Start':action===-1?'Tap '+x+', '+y:m.display.buttons[action-1];
      const saved={id:tx.opId,parent:m.base,time:at,author:who,label,path:'/',size:r.size,length:r.size,digest:r.digest,
        execution:{...r,client:m.client},
        action:{display:m.display,command:m.args,...(m.rebasedFrom && {rebasedFrom:m.rebasedFrom}),summary:label,scope:'WASI derivation',verdict:'saved'}};
      cur.windows[w.id]={...w,points:[...w.points.slice(-47),saved],updatedAtMs:at};
      return {ok:true,state:cur};
    }
    if (input.action === 'saveGui') {
      const w = cur.windows[input.id];
      if (!w || w.kind !== 'gui' || w.build !== input.build) return {ok:false,code:'wm:gui_missing'};
      if (guestReadOnly(w, tx)) return {ok:false,code:'wm:guest_read_only'};
      if (w.sim) return {ok:false,code:'wm:sim_window'};
      if(w.pkg) return {ok:false,code:'wm:derived_only'};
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
      const seatRefusal = turnSeatRule(w, p, tx.author);
      if (seatRefusal) return {ok:false,code:seatRefusal};
      // A peer can propose a replay, never a successful local verification.
      const action={...p.action};
      delete action.evidence;
      action.verdict=(action.kind==='input'||action.kind==='recipe') &&
        /^[a-f0-9]{64}$/.test(action.observed) ? 'pending' : 'saved';
      // The save's fact, which names the picture signed with it (previews.mjs); never the client's
      const {factId:_claimed,...given}=p;
      const saved={...given,action,time:at,author:who,...(typeof tx.factId==='string' && {factId:tx.factId})};
      cur.windows[w.id] = {...w, points:[...w.points.slice(-47), saved],updatedAtMs:at,
        ...(w.seats && !w.sim && {seats:turnSeatActive(w.seats, tx.author, at)})};
      return {ok:true,state:cur};
    }

    if (input.action === 'openWindow') {
      const id = typeof input.id === 'string' && ID_RE.test(input.id) ? input.id : ('win-' + String(tx.opId).slice(0, 12));
      const rawKind = input.kind === 'browser' ? 'shared-browser' : input.kind;
      const kind = typeof rawKind === 'string' && KINDS.has(rawKind) ? rawKind : 'terminal';
      const existing = cur.windows[id];
      if (existing?.kind === 'gui' || (kind === 'gui' && existing)) return {ok:false,code:'wm:gui_exists'};
      let gui = {};
      if (kind === 'gui') {
        const pkg = (input.source ? cur.windows[input.source.id]?.pkg : cur.packages[input.appName]);
        // An opener that names no build (an agent) gets the installed package's, or this release's
        const build = input.build ?? (pkg && pkg.name===input.appName ? pkg.build : releaseBuild(input.appName));
        if (typeof input.appName !== 'string' || typeof build !== 'string' || !/^[a-f0-9]{64}$/.test(build) || (!Object.hasOwn(profiles,input.appName) && (!pkg || pkg.name!==input.appName || pkg.build!==build)))
          return {ok:false,code:'wm:gui_invalid'};
        gui = {build,points:[]};
        if (pkg && pkg.name===input.appName) {
          gui.pkg=pkg;gui.launcher=tx.author;
        }
        const slots = profiles[input.appName];
        if (slots && !simApps.has(input.appName)) {
          // A turn-based app (Chess): seats, no simulation; a fork starts with free seats
          gui.seats = Array(slots).fill(null);
          gui.epoch = 0;
        }
        if (slots && simApps.has(input.appName)) {
          // A simulation starts fresh, or takes over another match at a sealed tick
          let origin = null;
          if (input.source) {
            const src = cur.windows[input.source.id];
            if (!src?.sim || src.build!==build || src.appName!==input.appName) return {ok:false,code:'wm:gui_missing'};
            const r = simLedger.fork(src, input.source.tick);
            if (!r.ok) return r;
            origin = r.origin;
          }
          // UX3: take over a recording whose window is closed (simulationLedger adopt, recording-ui.mjs)
          else if (input.recording) {
            const r = simLedger.adopt(input.appName, input.recording);
            if (!r.ok) return r;
            origin = r.origin;
          }
          gui.seats = Array(slots).fill(null);
          gui.epoch = 0;
          gui.openedBy = tx.author;
          gui.sim = simLedger.open(input.appName, origin);
          if (!gui.sim) return {ok:false,code:'wm:gui_invalid'};
        } else if (input.source) {
          const src = cur.windows[input.source.id];
          const origin = src?.points?.find(p=>p.id===input.source.point);
          if (!origin || src.build!==build || src.appName!==input.appName) return {ok:false,code:'wm:gui_missing'};
          gui.points = [{...origin,id:'fork-'+id,parent:origin.id,time:at,author:who,
            action:{...(gui.pkg && {display:origin.action.display}),summary:'Forked · '+origin.label,verdict:'saved',observed:origin.action.observed ?? null}}];
        }
      }
      if (!existing) {
        const guest = !admin && isGuest(tx);
        if (!admin) {
          const owned = Object.values(cur.windows).filter(w => w.owner === who).length;
          if (owned >= (guest ? MAX_WINDOWS_PER_GUEST : MAX_WINDOWS_PER_USER)) return { ok: false, code: 'wm:window_limit' };
        }
        if (Object.keys(cur.windows).length >= MAX_WINDOWS) {
          // The oldest unpinned window makes room; prefer windows without a live process so
          // opening a new terminal never silently evicts an active shared REPL/program.
          const isLiveWindow = w => {
            if (!w?.pid || !w?.procTopic) return false;
            const p = ctx.topic(w.procTopic)?.procs?.[w.pid];
            return Boolean(p && p.status !== 'exited' && p.status !== 'killed');
          };
          const candidates = Object.values(cur.windows)
            .filter(w => !w.pinned && (!guest || w.owner === who))
            .sort((a, b) => (a.order ?? 0) - (b.order ?? 0));
          // On a collaborative demo room (demoMode), once 16 windows fill up from earlier
          // visitors who left, allow a new guest with no windows to reclaim the oldest unpinned
          // idle (no live process) window so the demo room never wedges permanently at wm:room_full.
          const idleAny = guest && cur.demoMode === true && candidates.length === 0
            ? Object.values(cur.windows).filter(w => !w.pinned && !isLiveWindow(w)).sort((a, b) => (a.order ?? 0) - (b.order ?? 0))
            : [];
          const evict = candidates.find(w => !isLiveWindow(w)) ?? (guest ? idleAny[0] : candidates[0]);
          if (!evict) return { ok: false, code: guest ? 'wm:room_full' : 'too_many_windows' };
          delete cur.windows[evict.id];
          if (evict.pid && evict.procTopic) forgetEnded(cur, ctx, evict.procTopic, evict.pid);
        }
      }
      const title = typeof input.title === 'string' && input.title.trim() ? input.title.trim().slice(0, 80) : kind;
      // A caller cannot redirect a terminal by naming a different binding, nor silently clobber
      // an already-running foreground job in the same terminal window.
      // Resolve the process from the preceding update on this same atomic fact.
      const pid = typeof input.pid === 'string' ? input.pid.slice(0, 64) : (existing?.pid ?? null);
      if (existing && existing.kind === 'terminal' && pid && pid !== existing.pid) {
        if (input.expectedPid !== undefined && (existing.pid ?? null) !== input.expectedPid) {
          return { ok: false, code: 'wm:job_already_running' };
        }
        if (existing.pid && existing.procTopic) {
          const prevProc = ctx.topic(existing.procTopic)?.procs?.[existing.pid];
          if (prevProc && prevProc.status !== 'exited' && prevProc.status !== 'killed') {
            return { ok: false, code: 'wm:job_already_running' };
          }
        }
      }
      const source = tx.updates?.[tx.updateIndex - 1]?.topic;
      let procTopic = existing?.pid === pid ? existing?.procTopic : undefined;
      // A caller names a tree only to show again, in a new window, a process that tree holds
      // (Process Manager's Open window); the tree is read as any window reads it
      const named = pid && typeof input.procTopic === 'string' && input.procTopic.startsWith('proc-tree/') &&
        ID_RE.test(input.procTopic.slice('proc-tree/'.length)) ? ctx.topic(input.procTopic)?.procs?.[pid] : null;
      if (input.procTopic !== undefined && (existing || source?.startsWith('proc-tree/') || named?.pid !== pid)) return { ok:false, code:'wm:wrong_tree' };
      let spawned = null;
      if (pid && source?.startsWith('proc-tree/')) {
        spawned = ctx.topic(source)?.procs?.[pid];
        if (!ID_RE.test(source.slice('proc-tree/'.length)) || spawned?.pid !== pid)
          return { ok:false, code:'wm:wrong_tree' };
        procTopic = source;
      } else if (named) {
        spawned = named;
        procTopic = input.procTopic;
        // A running process the index no longer held (Show all found it) is listed again
        if (liveProc(named) && !Object.hasOwn(cur.running, runKey(procTopic, pid)) && cur.unlisted > 0) cur.unlisted -= 1;
      } else if (pid && !procTopic) return { ok:false, code:'wm:wrong_tree' };
      // The window leaves a process that ended: the index forgets it. One that runs stays listed.
      if (existing?.pid && existing.procTopic && (existing.pid !== pid || existing.procTopic !== procTopic))
        forgetEnded(cur, ctx, existing.procTopic, existing.pid);
      const appName = typeof input.appName === 'string' ? input.appName.slice(0, 64) : (existing?.appName ?? null);
      // The fact that starts a process (or gives a window one from its tree) adds it to the index
      if (liveProc(spawned)) indexRunning(cur, ctx, { pid, procTopic, program: appName ?? title, appName, kind, title, startedAt: at, owner: who });
      const url = typeof input.url === 'string' && SAFE_BROWSER_URL_RE.test(input.url.trim())
        ? input.url.trim()
        : (existing?.url ?? null);
      cur.windows[id] = {
        ...gui, id, pid, ...(procTopic && {procTopic}),
        title,
        kind,
        appName,
        path: typeof input.path === 'string' ? input.path.slice(0, 256) : (existing?.path ?? null),
        ...(url ? { url } : {}),
        order: existing ? existing.order : cur.nextOrder++,
        owner: existing ? existing.owner : who,
        pinned: admin ? (input.pinned !== undefined ? Boolean(input.pinned) : Boolean(existing?.pinned)) : Boolean(existing?.pinned),
        updatedAtMs: at,
      };
      return { ok: true, state: cur };
    }

    // Whole-computer forks (UX1): record a shared branch's genesis under a name; its maker or an
    // administrator discards the record. The branch itself is the log's; this is how others find it.
    if (input.action === 'recordFork') {
      const id = typeof input.id === 'string' && ID_RE.test(input.id) ? input.id : '';
      const name = typeof input.name === 'string' ? input.name.trim() : '';
      // The genesis is JSON text, in the command and in the state: as an object its cas:
      // references (the parent's own authority rules and roles) would be content the log must
      // hold. Readers get it parsed (the wm query).
      let genesis = null, size = Infinity;
      if (typeof input.genesis === 'string') {
        size = input.genesis.length;
        try { genesis = JSON.parse(input.genesis); } catch {}
      }
      if (!id || !name || name.length > 80 || typeof input.branch !== 'string' || !HEX64_RE.test(input.branch) ||
          !genesis || typeof genesis !== 'object' || Array.isArray(genesis) || genesis.logId !== input.branch || size > MAX_GENESIS_CHARS ||
          (input.moment != null && (typeof input.moment !== 'string' || !HEX64_RE.test(input.moment))))
        return {ok:false,code:'wm:invalid_fork'};
      if (cur.forks[id]) return {ok:false,code:'wm:fork_exists'};
      if (!admin) {
        const mine = Object.values(cur.forks).filter(f => f.maker === who).length;
        if (mine >= (isGuest(tx) ? MAX_FORKS_PER_GUEST : MAX_FORKS_PER_USER)) return {ok:false,code:'wm:fork_limit'};
      }
      if (Object.keys(cur.forks).length >= MAX_FORKS) return {ok:false,code:'wm:fork_limit'};
      cur.forks[id] = {id,name,branch:input.branch,genesis:input.genesis,moment:input.moment ?? null,maker:who,author:String(tx.author),at,opId:tx.opId};
      return {ok:true,state:cur};
    }
    if (input.action === 'discardFork') {
      const fork = cur.forks[typeof input.id === 'string' ? input.id : ''];
      if (!fork) return {ok:true,state:cur};
      if (fork.maker !== who && !admin) return {ok:false,code:'wm:not_fork_maker'};
      delete cur.forks[fork.id];
      return {ok:true,state:cur};
    }

    if (input.action === 'setDesktopMeta') {
      const isPrivateScope = input.scope === 'private';
      if (!isPrivateScope && !admin && !cur.demoMode && isGuest(tx)) return { ok: false, code: 'wm:not_authorized' };
      const field = isPrivateScope ? 'privateMeta' : 'desktopMeta';
      const prev = cur[field] ?? {};
      const next = { ...prev };
      if (input.name !== undefined) {
        if (typeof input.name !== 'string' || !input.name.trim() || input.name.length > 100) {
          return { ok: false, code: 'wm:invalid_name' };
        }
        next.name = input.name.trim();
      }
      if (input.description !== undefined) {
        if (input.description !== null && typeof input.description !== 'string') {
          return { ok: false, code: 'wm:invalid_description' };
        }
        next.description = typeof input.description === 'string' ? input.description.trim().slice(0, 240) : '';
      }
      if (input.style !== undefined) {
        if (input.style === null) {
          delete next.style;
        } else {
          const parsedStyle = parseDesktopStyle(input.style);
          if (!parsedStyle) return { ok: false, code: 'wm:invalid_style' };
          next.style = { ...(prev.style ?? {}), ...parsedStyle };
        }
      }
      cur[field] = next;
      return { ok: true, state: cur };
    }

    if (input.action === 'reportPreviewStatus') {
      const appDir = typeof input.appDir === 'string' && input.appDir.startsWith('/') ? input.appDir.slice(0, 160) : '/shared/app';
      const status = ['ok', 'build_error', 'runtime_error', 'missing'].includes(input.status) ? input.status : 'ok';
      const buildError = typeof input.buildError === 'string' && input.buildError.trim() ? input.buildError.trim().slice(0, 2000) : null;
      const handlerPath = typeof input.handlerPath === 'string' && input.handlerPath.startsWith('/') ? input.handlerPath.slice(0, 160) : null;
      const rawErrors = Array.isArray(input.consoleErrors) ? input.consoleErrors.slice(-16) : [];
      const consoleErrors = rawErrors
        .map(e => {
          if (!e || typeof e !== 'object') return null;
          const rawText = typeof e['message'] === 'string' ? e['message'].trim() : '';
          if (!rawText) return null;
          return {
            level: e.level === 'warn' ? 'warn' : 'error',
            message: rawText.slice(0, 500),
            ...(Number.isFinite(e.at) ? { at: Math.floor(e.at) } : { at }),
          };
        })
        .filter(Boolean);
      cur.previewStatus = {
        appDir,
        status,
        ...(handlerPath ? { handlerPath } : {}),
        ...(buildError ? { buildError } : {}),
        consoleErrors,
        updatedAt: at,
        by: who,
      };
      return { ok: true, state: cur };
    }

    if (input.action === 'closeWindow') {
      const id = typeof input.id === 'string' ? input.id : '';
      const existing = cur.windows[id];
      // A stale close must never remove a replacement or signal a detached job.
      if ((input.order !== undefined && existing && existing.order !== input.order) ||
          (input.pid !== undefined && existing?.pid !== input.pid)) return { ok: false, code: 'wm:window_changed' };
      if (!existing) return { ok: true, state: cur };
      if (existing.pinned && !admin) return { ok: false, code: 'wm:pinned_window' };
      if (guestReadOnly(existing, tx) && !admin) return { ok: false, code: 'wm:guest_read_only' };
      if (existing.owner && existing.owner !== who && !admin && !cur.demoMode) return { ok: false, code: 'wm:not_window_owner' };
      delete cur.windows[id];
      // A process that ended (the page's close signals it earlier in the same fact) leaves the
      // index; one that runs on without its window stays, and Process Manager lists it
      if (existing.pid && existing.procTopic) forgetEnded(cur, ctx, existing.procTopic, existing.pid);
      return { ok: true, state: cur };
    }

    // Take an ended process off the running index: sent in the fact that ends it (Process
    // Manager's End), or alone for one that ended unseen. Its tree decides; anyone may ask.
    if (input.action === 'processEnded') {
      const pid = typeof input.pid === 'string' ? input.pid : '';
      const procTopic = typeof input.procTopic === 'string' ? input.procTopic : '';
      if (!pid || !procTopic || !Object.hasOwn(cur.running, runKey(procTopic, pid))) return { ok: true, state: cur };
      if (liveProc(procIn(ctx, procTopic, pid))) return { ok: false, code: 'wm:process_running' };
      delete cur.running[runKey(procTopic, pid)];
      return { ok: true, state: cur };
    }

    // Process Manager's Show all read every tree and found count running processes the index
    // dropped: the count of unlisted ones goes down to it, never up, and never past a newer drop
    if (input.action === 'recountUnlisted') {
      if (!Number.isSafeInteger(input.count) || input.count < 0 || input.from !== cur.unlisted) return { ok: false, code: 'wm:unlisted_changed' };
      cur.unlisted = Math.min(cur.unlisted, input.count);
      return { ok: true, state: cur };
    }

    return { ok: false, code: 'unknown_action' };
  },

  query(state,req) {
    const cur = normalize(state);
    if(req?.query==='image'){
      const point=cur.windows[req.id]?.points?.find(p=>p.id===req.point);
      if(!point?.execution?.root)return null;
      const file=openImage(point.execution.root,{readOnly:true});
      try {return file.readBase64(0,point.length)} finally {file.close()}
    }
    const list = Object.values(cur.windows).sort((a, b) => (a.order ?? 0) - (b.order ?? 0));
    const buildList = Object.values(cur.builds).sort((a, b) => (b.createdAtMs ?? 0) - (a.createdAtMs ?? 0));
    const compactWindow = w => ({
      id: w.id,
      kind: w.kind,
      title: w.title ?? w.appName ?? w.kind,
      ...(w.appName ? { appName: w.appName } : {}),
      ...(w.pid ? { pid: w.pid } : {}),
      ...(w.procTopic ? { procTopic: w.procTopic } : {}),
      ...(w.owner ? { owner: w.owner } : {}),
      ...(w.pinned ? { pinned: true } : {}),
      ...(w.guests ? { guests: w.guests } : {}),
      ...(Array.isArray(w.points) ? { pointCount: w.points.length, latestPointId: w.points.at(-1)?.id ?? null } : {}),
      ...(w.seats ? { seats: w.seats } : {}),
    });
    if (req?.query === 'desktopSnapshot') {
      return {
        format: cur.format,
        ...(cur.demoMode && { demoMode: true }),
        desktopMeta: cur.desktopMeta ?? null,
        previewStatus: cur.previewStatus ?? null,
        openWindows: list.map(compactWindow),
        installedPackages: Object.values(cur.packages).map(p => ({ name: p.name, title: p.title, build: p.build, bytes: p.bytes })),
        registeredApps: Object.keys(cur.apps),
        forkCount: Object.keys(cur.forks).length,
      };
    }
    if (!req) {
      // Compact summary for /sys/topics/wm.json so shell tools (jq, cat) never hit the JSON payload ceiling
      // when GUI windows accumulate checkpoints or build outputs. Explicit { query: 'wm' } returns the full state.
      return {
        format: cur.format,
        ...(cur.demoMode && { demoMode: true }),
        ...(cur.desktopMeta && { desktopMeta: cur.desktopMeta }),
        ...(cur.privateMeta && { privateMeta: cur.privateMeta }),
        ...(cur.previewStatus && { previewStatus: cur.previewStatus }),
        windows: Object.fromEntries(list.map(w => [w.id, compactWindow(w)])),
        openWindows: list.map(compactWindow),
        installedPackages: Object.values(cur.packages).map(p => ({ name: p.name, title: p.title, build: p.build, bytes: p.bytes })),
        registeredApps: Object.keys(cur.apps),
        buildCount: buildList.length,
        forkCount: Object.keys(cur.forks).length,
      };
    }
    return {
      format: cur.format,
      ...(cur.demoMode && { demoMode: true }),
      ...(cur.desktopMeta && { desktopMeta: cur.desktopMeta }),
      ...(cur.privateMeta && { privateMeta: cur.privateMeta }),
      ...(cur.previewStatus && { previewStatus: cur.previewStatus }),
      windows: cur.windows,
      list,
      apps: cur.apps, packages:cur.packages,
      builds: cur.builds,
      buildList,
      forks: Object.fromEntries(Object.entries(cur.forks).map(([id, f]) => [id, openedFork(f)])),
      forkList: Object.values(cur.forks).map(openedFork).sort((a, b) => (a.at - b.at) || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0)),
      // Shared processes started with a window and not yet seen to end, oldest first
      unlisted: cur.unlisted,
      running: Object.values(cur.running).sort((a, b) => (a.startedAt - b.startedAt) || (runKey(a.procTopic, a.pid) < runKey(b.procTopic, b.pid) ? -1 : 1)),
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

export interface DesktopStyle {
  wallpaper?: string;
  accent?: string;
  theme?: 'system' | 'light' | 'dark';
  chrome?: 'glass' | 'crisp' | 'retro';
}

export interface DesktopMeta {
  name?: string;
  description?: string;
  style?: DesktopStyle;
}

export interface PreviewConsoleError {
  level: 'error' | 'warn';
  message: string;
  at: number;
}

export interface DesktopPreviewStatus {
  appDir: string;
  status: 'ok' | 'build_error' | 'runtime_error' | 'missing';
  handlerPath?: string;
  buildError?: string;
  consoleErrors: PreviewConsoleError[];
  updatedAt: number;
  by: string;
}

export interface DesktopCompactWindow {
  id: string;
  kind: string;
  title: string;
  appName?: string;
  pid?: string;
  procTopic?: string;
  owner?: string;
  pinned?: boolean;
  guests?: 'read' | 'write';
  pointCount?: number;
  latestPointId?: string | null;
  seats?: readonly (Record<string, unknown> | null)[];
}

export interface DesktopInstalledPackageSummary {
  name: string;
  title: string;
  build: string;
  bytes: number;
}

export interface DesktopSnapshotResult {
  format: string;
  demoMode?: boolean;
  desktopMeta: DesktopMeta | null;
  previewStatus: DesktopPreviewStatus | null;
  openWindows: DesktopCompactWindow[];
  installedPackages: DesktopInstalledPackageSummary[];
  registeredApps: string[];
  forkCount: number;
}

export interface DesktopWmState {
  format: string;
  demoMode?: boolean;
  desktopMeta?: DesktopMeta;
  privateMeta?: DesktopMeta;
  previewStatus?: DesktopPreviewStatus;
  windows: Record<string, Record<string, unknown>>;
  list: Record<string, unknown>[];
  apps: Record<string, Record<string, unknown>>;
  packages: Record<string, Record<string, unknown>>;
  builds: Record<string, Record<string, unknown>>;
  buildList: Record<string, unknown>[];
  forks: Record<string, Record<string, unknown>>;
  forkList: Record<string, unknown>[];
  unlisted: number;
  running: Record<string, unknown>[];
}

export interface VfsReadResult {
  path?: string;
  encoding?: 'utf8' | 'base64';
  data?: string;
  text?: string;
  size?: number;
  offset?: number;
  length?: number;
  eof?: boolean;
  [key: string]: unknown;
}

export interface VfsDirEntry {
  name: string;
  path?: string;
  kind?: string;
  type?: string;
  size?: number;
  [key: string]: unknown;
}

export type VfsListResult = VfsDirEntry[] | {
  path?: string;
  entries: VfsDirEntry[];
  [key: string]: unknown;
};

export interface VfsStatResult {
  exists?: boolean;
  path?: string;
  kind?: string;
  type?: string;
  size?: number;
  mode?: number;
  mtimeMs?: number;
  [key: string]: unknown;
}

const anyObj = { type: 'object', properties: {}, additionalProperties: true } as const satisfies ApplicationInputSchema;
const desktopStyleSchema = {
  type: 'object',
  description: 'Visual theme & appearance overrides for the Desktop VM.',
  properties: {
    wallpaper: { type: 'string', description: 'Wallpaper preset id (default, dusk, botanical, slate, aurora, obsidian, sunset, linen) or CSS color.' },
    accent: { type: 'string', description: 'Accent color preset (emerald, sky, amber, rose, violet, teal) or CSS hex.' },
    theme: { type: 'string', enum: ['system', 'light', 'dark'], description: 'Color theme preference.' },
    chrome: { type: 'string', enum: ['glass', 'crisp', 'retro'], description: 'Window chrome style.' },
  },
  additionalProperties: false,
} as const satisfies ApplicationInputSchema;

const desktopSnapshotInput = {
  anyOf: [{ type: 'null' }, { type: 'object', properties: {}, additionalProperties: false }],
} as const satisfies ApplicationInputSchema;

const imageQueryInput = {
  type: 'object',
  properties: {
    id: { type: 'string', description: 'Window ID.' },
    point: { type: 'string', description: 'Checkpoint point ID.' },
  },
  required: ['id', 'point'],
  additionalProperties: false,
} as const satisfies ApplicationInputSchema;

const wmQueryInput = { anyOf: [{ type: 'null' }, anyObj] } as const satisfies ApplicationInputSchema;

const vfsReadInput = {
  type: 'object',
  properties: {
    path: { type: 'string', description: 'Absolute VFS path (without /mnt prefix, e.g. /shared/app/page.tsx).' },
    encoding: { type: 'string', enum: ['utf8', 'base64'], description: 'Output encoding (default utf8).' },
    offset: { type: 'integer', minimum: 0 },
    length: { type: 'integer', minimum: 1 },
  },
  required: ['path'],
  additionalProperties: true,
} as const satisfies ApplicationInputSchema;

const vfsListInput = {
  type: 'object',
  properties: { path: { type: 'string', description: 'Absolute VFS directory path (e.g. /shared).' } },
  required: ['path'],
  additionalProperties: true,
} as const satisfies ApplicationInputSchema;

const vfsStatInput = {
  type: 'object',
  properties: { path: { type: 'string', description: 'Absolute VFS path.' } },
  required: ['path'],
  additionalProperties: true,
} as const satisfies ApplicationInputSchema;

// The room's conversation (Room Chat, @cloud/@local relays, asks, reactions) is the agent pipe in `os`
const conversation = agentPipe();

export const definition = defineApplication({
  id: 'desktop',
  version: '3',
  commands: {
    ...conversation.commands,
    installPackage: defineCommand({
      description: 'Install, upgrade or remove a versioned Wasm GUI package (admin only). Package name must start with pkg-.',
      input: {
        type: 'object',
        properties: {
          name: { type: 'string', pattern: '^pkg-[a-z][a-z0-9-]{0,47}$', description: 'Package ID (e.g. pkg-synth).' },
          build: { type: 'string', description: 'SHA-256 hex digest of the staged package bytes.' },
          title: { type: 'string', description: 'Human-readable app title shown in the Apps drawer.' },
          bytes: { type: 'integer', minimum: 1, description: 'Byte length of the package.' },
          base: { anyOf: [{ type: 'string' }, { type: 'null' }], description: 'Expected previous build digest or null for first install.' },
          recipe: { type: 'string', description: 'Optional build receipt derivation hash from recordBuild.' },
          artifact: { type: 'string', description: 'Optional base64 raw Wasm artifact matching recipe.' },
          remove: { type: 'boolean', description: 'Set true to uninstall this package.' },
        },
        required: ['name'],
        additionalProperties: true,
      },
      topic: 'wm',
      command: 'installPackage',
    }),
    recordBuild: defineCommand({
      description: 'Consume a pinned OS compiler result in the same intent (admin only).',
      input: {
        type: 'object',
        properties: {
          drv: { type: 'object', properties: {}, additionalProperties: true, description: 'Derivation descriptor for the compiled Wasm module.' },
          outPath: { type: 'string', description: 'VFS output path produced by the build.' },
        },
        additionalProperties: true,
      },
      topic: 'wm',
      command: 'recordBuild',
    }),
    registerApp: defineCommand({
      description: 'Register a pre-compiled proc-tree Wasm app descriptor under a name nobody has. Only you or an administrator can change it then.',
      input: {
        type: 'object',
        properties: {
          name: { type: 'string', description: 'Unique app identifier.' },
          descriptorRef: { type: 'string', description: 'CAS reference (cas:sha256-...) for the app descriptor.' },
          kind: { type: 'string', enum: ['terminal', 'tui', 'canvas', 'view', 'kernel'], description: 'Presentation surface for the app (or "kernel" for background runtimes like python-kernel).' },
          title: { type: 'string', description: 'Display title for the registered app.' },
        },
        required: ['name', 'descriptorRef'],
        additionalProperties: true,
      },
      topic: 'wm',
      command: 'registerApp',
    }),
    openWindow: defineCommand({
      description: 'Open a shared multiplayer window on the desktop (e.g. excalidraw, notebook, life, chess, freedoom, fifteen, terminal, or pkg-* app).',
      input: {
        type: 'object',
        properties: {
          id: { type: 'string', pattern: '^[A-Za-z0-9._-]{1,64}$', description: 'Unique window ID (e.g. win-excalidraw-1, win-term-1).' },
          kind: { type: 'string', enum: ['gui', 'terminal', 'tui', 'canvas', 'view', 'procs', 'shared-browser', 'browser'], description: 'Window surface kind ("gui" for Excalidraw/Notebook/Life/Chess/Doom Clone/Puzzles; "terminal" for POSIX shell/Python; "browser"/"shared-browser" for the Desktop Browser).' },
          title: { type: 'string', description: 'Window title shown in titlebar and taskbar.' },
          url: { type: 'string', description: 'Optional http(s) URL to open when kind is "browser" or "shared-browser".' },
          appName: { type: 'string', description: 'Built-in app id (excalidraw, notebook, life, chess, freedoom, fifteen, net, mines, ...) or installed pkg-* name.' },
          pid: { anyOf: [{ type: 'string' }, { type: 'null' }], description: 'Optional process ID for terminal/tui/canvas/view windows.' },
          procTopic: { type: 'string', description: 'Optional proc-tree/<name> topic hosting the process.' },
          seed: { type: 'string', description: 'Optional deterministic seed for puzzles or simulations.' },
          pinned: { type: 'boolean', description: 'Admin-only: prevent non-admins from closing this window.' },
          guests: { type: 'string', enum: ['write', 'read'], description: 'Set "read" to make this window watch-only for guests.' },
        },
        required: ['id', 'kind'],
        additionalProperties: true,
      },
      topic: 'wm',
      command: 'openWindow',
    }),
    setSeat: defineCommand({
      description: 'Claim, release, or toggle ready on a multiplayer control seat (e.g. Chess white/black or Doom Clone player 0-3). Join without a slot to take any free seat (your own if you hold one); claims are decided in log order.',
      input: {
        type: 'object',
        properties: {
          id: { type: 'string', description: 'Target shared window ID.' },
          slot: { type: 'integer', minimum: 0, maximum: 15, description: 'Zero-based seat slot index; omit with join true to take any free seat.' },
          join: { type: 'boolean', description: 'True to claim the seat, false to release it.' },
          client: { type: 'string', description: 'Client instance identifier claiming or releasing the seat.' },
          epoch: { type: 'integer', minimum: 0, description: 'The seat epoch you saw, when freeing a seat someone else holds (never needed to join or to leave your own).' },
          ready: { type: 'boolean', description: 'Optional ready flag toggle for the current seat holder (omit join).' },
        },
        required: ['id'],
        additionalProperties: true,
      },
      topic: 'wm',
      command: 'setSeat',
    }),
    simInput: defineCommand({
      description: 'Commit one seat\'s run-length encoded input events for segment k of a shared real-time simulation (Game of Life, Doom Clone), standing for the seat\'s idle segments [from, k) too.',
      input: {
        type: 'object',
        properties: {
          id: { type: 'string', description: 'Target simulation window ID.' },
          seat: { type: 'integer', minimum: 0, description: 'Seat index submitting input.' },
          k: { type: 'integer', minimum: 0, description: 'Simulation segment index.' },
          from: { type: 'integer', minimum: 0, description: 'Optional first of the seat\'s idle segments before k (no input there); defaults to k.' },
          runs: { type: 'array', items: true, description: 'Run-length encoded input vectors [[count, vector], ...] totaling one segment.' },
          mark: { type: 'array', items: true, description: 'Optional [tick, stateDigest] finality mark.' },
        },
        required: ['id'],
        additionalProperties: true,
      },
      topic: 'wm',
      command: 'simInput',
    }),
    simTape: defineCommand({
      description: 'Archive sealed simulation segments [from, to) into a content-addressed tape point.',
      input: {
        type: 'object',
        properties: {
          id: { type: 'string', description: 'Target simulation window ID.' },
          from: { type: 'integer', minimum: 0, description: 'Start segment index (must match sim.base).' },
          to: { type: 'integer', minimum: 1, description: 'Exclusive end segment index archived into tape.' },
          point: {
            type: 'object',
            description: 'Tape file metadata ({ file, digest, size, content }).',
            properties: {
              file: { type: 'string' },
              digest: { type: 'string' },
              size: { type: 'integer', minimum: 1 },
            },
            additionalProperties: true,
          },
        },
        required: ['id'],
        additionalProperties: true,
      },
      topic: 'wm',
      command: 'simTape',
    }),
    simMerge: defineCommand({
      description: 'Merge the consecutive simulation tape records covering [from, to) into one content-addressed index file a level up.',
      input: {
        type: 'object',
        properties: {
          id: { type: 'string', description: 'Target simulation window ID.' },
          from: { type: 'integer', minimum: 0, description: 'First segment of the first record merged.' },
          to: { type: 'integer', minimum: 1, description: 'Exclusive end segment of the last record merged.' },
          point: {
            type: 'object',
            description: 'Index file metadata ({ file, digest, size, content, node }): node is the hash of the CAS node linking the index file and the merged tapes.',
            properties: {
              file: { type: 'string' },
              digest: { type: 'string' },
              size: { type: 'integer', minimum: 1 },
              node: { type: 'string' },
            },
            additionalProperties: true,
          },
        },
        required: ['id'],
        additionalProperties: true,
      },
      topic: 'wm',
      command: 'simMerge',
    }),
    simSnapshot: defineCommand({
      description: 'Record a final-state simulation snapshot staged as a content-addressed point.',
      input: {
        type: 'object',
        properties: {
          id: { type: 'string', description: 'Target simulation window ID.' },
          tick: { type: 'integer', minimum: 0, description: 'Simulation tick captured by this snapshot.' },
          state: { type: 'string', description: 'Hex state digest at this tick.' },
          point: {
            type: 'object',
            description: 'Snapshot file metadata ({ file, digest, size, length, gzip, content }).',
            properties: {
              file: { type: 'string' },
              digest: { type: 'string' },
              size: { type: 'integer', minimum: 1 },
              length: { type: 'integer', minimum: 1 },
              gzip: { type: 'boolean' },
            },
            additionalProperties: true,
          },
        },
        required: ['id'],
        additionalProperties: true,
      },
      topic: 'wm',
      command: 'simSnapshot',
    }),
    commitStep: defineCommand({
      description: 'Advance a deterministic Wasm GUI window from the current signed derivation.',
      input: {
        type: 'object',
        properties: {
          id: { type: 'string', description: 'Target window ID.' },
          parent: { anyOf: [{ type: 'string' }, { type: 'null' }], description: 'Expected parent point ID.' },
          label: { type: 'string', description: 'Human-readable action label for time-travel history.' },
        },
        required: ['id'],
        additionalProperties: true,
      },
      topic: 'wm',
      command: 'commitStep',
    }),
    saveGui: defineCommand({
      description: 'Append a shared GUI application checkpoint (e.g. Excalidraw scene JSON, Notebook cells, or puzzle state) at the expected parent point.',
      input: {
        type: 'object',
        properties: {
          id: { type: 'string', description: 'Target shared GUI window ID.' },
          build: { type: 'string', description: '64-hex SHA-256 build hash of the target GUI app.' },
          base: { anyOf: [{ type: 'string' }, { type: 'null' }], description: 'Expected current head point ID (or null for first checkpoint).' },
          point: {
            type: 'object',
            description: 'Checkpoint descriptor ({ id, file, parent, digest, length, size, label, gzip, path, action }).',
            properties: {
              id: { type: 'string', description: 'New unique checkpoint ID (must equal file).' },
              file: { type: 'string', description: 'Checkpoint filename (must equal id).' },
              parent: { anyOf: [{ type: 'string' }, { type: 'null' }], description: 'Parent checkpoint ID (or null).' },
              digest: { type: 'string', description: '64-hex SHA-256 digest of the saved bytes.' },
              length: { type: 'integer', minimum: 1, description: 'Uncompressed byte length.' },
              size: { type: 'integer', minimum: 1, description: 'Stored byte size.' },
              label: { type: 'string', description: 'Short timeline label (e.g. "Drew architecture diagram").' },
              gzip: { type: 'boolean', description: 'Whether stored bytes are gzip-compressed.' },
              path: { type: 'string', description: 'Checkpoint virtual path ("/").' },
              action: { type: 'object', properties: {}, additionalProperties: true, description: 'Action summary & optional replay metadata.' },
            },
            additionalProperties: true,
          },
        },
        required: ['id'],
        additionalProperties: true,
      },
      topic: 'wm',
      command: 'saveGui',
    }),
    closeWindow: defineCommand({
      description: 'Close a shared window on the desktop.',
      input: {
        type: 'object',
        properties: {
          id: { type: 'string', description: 'ID of the shared window to close.' },
          order: { type: 'integer', description: 'Optional expected window order guard.' },
          pid: { anyOf: [{ type: 'string' }, { type: 'null' }], description: 'Optional expected PID guard.' },
        },
        required: ['id'],
        additionalProperties: false,
      },
      topic: 'wm',
      command: 'closeWindow',
    }),
    processEnded: defineCommand({
      description: 'Take an ended shared process off the running index Process Manager lists (refused while it runs).',
      input: {
        type: 'object',
        properties: {
          pid: { type: 'string', description: 'PID of the process.' },
          procTopic: { type: 'string', description: 'proc-tree/<name> topic hosting the process.' },
        },
        required: ['pid', 'procTopic'],
        additionalProperties: false,
      },
      topic: 'wm',
      command: 'processEnded',
    }),
    recountUnlisted: defineCommand({
      description: 'Lower the count of running processes the running index no longer lists, after reading every process tree.',
      input: {
        type: 'object',
        properties: {
          from: { type: 'integer', minimum: 0, description: 'The count this correction replaces.' },
          count: { type: 'integer', minimum: 0, description: 'Running processes found that no window shows and the index does not list.' },
        },
        required: ['from', 'count'],
        additionalProperties: false,
      },
      topic: 'wm',
      command: 'recountUnlisted',
    }),
    applyFrom: defineCommand({
      description: 'Apply wm commands sent by an OS or process topic with its fold answer (`applies`).',
      input: {
        type: 'object',
        properties: {
          commands: { type: 'array', items: { type: 'object', properties: {}, additionalProperties: true }, description: 'Commands sent by the sender topic.' },
        },
        required: ['commands'],
        additionalProperties: false,
      },
      topic: 'wm',
      command: 'applyFrom',
    }),
    setDesktopMeta: defineCommand({
      description: 'Update the VM instance name, description, and visual style (wallpaper, accent, theme, chrome) live for all peers.',
      input: {
        type: 'object',
        properties: {
          name: { type: 'string', minLength: 1, maxLength: 100, description: 'Display name of this VM.' },
          description: { anyOf: [{ type: 'string', maxLength: 240 }, { type: 'null' }], description: 'Short subtitle/description for this VM.' },
          style: { anyOf: [desktopStyleSchema, { type: 'null' }] },
          scope: { type: 'string', enum: ['shared', 'private'], description: 'Default "shared" for the VM; "private" for local-only metadata.' },
        },
        additionalProperties: false,
      },
      topic: 'wm',
      command: 'setDesktopMeta',
    }),
    reportPreviewStatus: defineCommand({
      description: 'Record the latest Live Preview build/runtime status and console errors for /shared/app so connected agents can inspect and fix issues.',
      input: {
        type: 'object',
        properties: {
          appDir: { type: 'string', description: 'VFS directory being previewed (default /shared/app).' },
          status: { type: 'string', enum: ['ok', 'build_error', 'runtime_error', 'missing'], description: 'Current preview status.' },
          handlerPath: { anyOf: [{ type: 'string' }, { type: 'null' }], description: 'Detected API handler path (api.mjs or api.py), if any.' },
          buildError: { anyOf: [{ type: 'string' }, { type: 'null' }], description: 'Oxc/build compiler diagnostic text when status is build_error.' },
          consoleErrors: {
            type: 'array',
            maxItems: 16,
            items: {
              type: 'object',
              properties: {
                level: { type: 'string', enum: ['error', 'warn'] },
                message: { type: 'string' },
                at: { type: 'integer' },
              },
              required: ['message'],
            },
            description: 'Recent console errors or uncaught exceptions captured from the Live Preview iframe.',
          },
        },
        required: ['status'],
        additionalProperties: false,
      },
      topic: 'wm',
      command: 'reportPreviewStatus',
    }),
    setWindowAccess: defineCommand({
      description: 'Make a shared window watch-only for guests ("read") or interactive ("write") (admin or window owner).',
      input: {
        type: 'object',
        properties: {
          id: { type: 'string', description: 'Window ID.' },
          guests: { type: 'string', enum: ['read', 'write'], description: 'Guest interaction policy.' },
        },
        required: ['id', 'guests'],
        additionalProperties: false,
      },
      topic: 'wm',
      command: 'setWindowAccess',
    }),
    recordFork: defineCommand({
      description: 'Record a named whole-computer fork branch so peers can open it from the Remix gallery.',
      input: {
        type: 'object',
        properties: {
          id: { type: 'string', description: 'Unique fork record ID.' },
          name: { type: 'string', description: 'Display name for the fork.' },
          branch: { type: 'string', description: 'Chronolog branch ID.' },
          genesis: { anyOf: [{ type: 'string' }, { type: 'object', properties: {}, additionalProperties: true }], description: 'JSON-encoded branch genesis.' },
          moment: { anyOf: [{ type: 'string' }, { type: 'null' }], description: 'Optional moment/opId forked from.' },
        },
        required: ['id', 'name', 'branch', 'genesis'],
        additionalProperties: true,
      },
      topic: 'wm',
      command: 'recordFork',
    }),
    discardFork: defineCommand({
      description: 'Remove a fork record (its maker or an administrator).',
      input: {
        type: 'object',
        properties: { id: { type: 'string', description: 'Fork record ID to remove.' } },
        required: ['id'],
        additionalProperties: false,
      },
      topic: 'wm',
      command: 'discardFork',
    }),
    kick: defineCommand({
      description: 'Remove a guest\'s shared windows and free its seats (administrators only).',
      input: {
        type: 'object',
        properties: { subject: { type: 'string', description: 'Device public key hex or account:<id> to clear.' } },
        required: ['subject'],
        additionalProperties: false,
      },
      topic: 'wm',
      command: 'kick',
    }),
    vfsWrite: defineCommand({
      description: 'Write a UTF-8 file directly to the shared VFS (e.g. /shared/app/page.tsx) without spawning a shell.',
      input: {
        type: 'object',
        properties: {
          path: { type: 'string', description: 'Absolute VFS path (without /mnt prefix, e.g. /shared/app/page.tsx).' },
          text: { type: 'string', description: 'Full UTF-8 file content to write.' },
          encoding: { type: 'string', enum: ['utf8', 'base64'], description: 'Optional encoding (default utf8).' },
        },
        required: ['path', 'text'],
        additionalProperties: true,
      },
      topic: 'vfs',
      command: 'writeFile',
    }),
    vfsMkdir: defineCommand({
      description: 'Create a directory in the shared VFS.',
      input: {
        type: 'object',
        properties: {
          path: { type: 'string', description: 'Absolute VFS directory path (e.g. /shared/project).' },
          recursive: { type: 'boolean', description: 'Create parent directories if missing.' },
        },
        required: ['path'],
        additionalProperties: true,
      },
      topic: 'vfs',
      command: 'mkdir',
    }),
    vfsDelete: defineCommand({
      description: 'Delete a file or directory in the shared VFS.',
      input: {
        type: 'object',
        properties: {
          path: { type: 'string', description: 'Absolute VFS path to delete.' },
          recursive: { type: 'boolean', description: 'Required to delete non-empty directories.' },
        },
        required: ['path'],
        additionalProperties: true,
      },
      topic: 'vfs',
      command: 'delete',
    }),
  },
  queries: {
    ...conversation.queries,
    desktopSnapshot: defineQuery<typeof desktopSnapshotInput, DesktopSnapshotResult>({
      description: 'Single-call concise snapshot of the desktop VM: desktopMeta, openWindows, Live Preview status/errors, installedPackages, registeredApps, and forkCount.',
      input: desktopSnapshotInput,
      topic: 'wm',
      query: 'desktopSnapshot',
    }),
    image: defineQuery<typeof imageQueryInput, string | null>({
      description: 'Read the exact base64 bytes of a derived window checkpoint.',
      input: imageQueryInput,
      topic: 'wm',
      query: 'image',
    }),
    wm: defineQuery<typeof wmQueryInput, DesktopWmState>({
      description: 'Full window-manager state: all shared windows, desktopMeta, previewStatus, registered Wasm apps, packages, builds, and forks.',
      input: wmQueryInput,
      topic: 'wm',
      query: 'wm',
    }),
    vfsRead: defineQuery<typeof vfsReadInput, VfsReadResult>({
      description: 'Read UTF-8 text or a byte range from a file in the shared VFS.',
      input: vfsReadInput,
      topic: 'vfs',
      query: 'readRange',
    }),
    vfsList: defineQuery<typeof vfsListInput, VfsListResult>({
      description: 'List entries in a shared VFS directory.',
      input: vfsListInput,
      topic: 'vfs',
      query: 'readdir',
    }),
    vfsStat: defineQuery<typeof vfsStatInput, VfsStatResult>({
      description: 'Stat a path in the shared VFS.',
      input: vfsStatInput,
      topic: 'vfs',
      query: 'stat',
    }),
  },
});

export const WM_REDUCER_SOURCE = pinApplicationInterface(wmProgramSource, { topic: 'wm', ...definition, diagnosticQuery: true });
// An atomic observer of an OS invocation. The submitter chooses the stream,
// never its contents. Keep each stream independent of the OS receipt cache.
export const journalSource = `
export default {
  reduce(state, tx, ctx) {
    const stream = tx.payload?.arguments?.stream;
    // What the run answered: its record, as the OS's program made it
    const row = ctx.resultOf(0);
    const updates = tx.updates;
    if (tx.payload?.command !== 'record' || typeof stream !== 'string' || !stream || stream.length > 200 ||
        tx.updateIndex !== 1 || updates.length !== 2 || updates[0].topic !== ctx.config.topic ||
        typeof row?.opId !== 'string' || !row.opId || (row.factId !== undefined && row.factId !== tx.factId)) return {ok:false,code:'journal:unmatched'};
    // A program started in a terminal is recorded by its words: the line that would start it
    const word = value => /^[\\w./:=@%+,-]+$/u.test(value) ? value : "'" + value.replaceAll("'", "'\\\\''") + "'";
    const line = typeof row.command?.cmd === 'string' ? row.command.cmd
      : Array.isArray(row.command?.argv) && row.command.argv.length ? row.command.argv.map(String).map(word).join(' ') : null;
    if (line === null) return {ok:false,code:'journal:unmatched'};
    const streams = state ?? [];
    const rows = streams.find(s=>s.id===stream)?.rows ?? [];
    if (rows.length && rows.at(-1).result.cwd !== row.command.cwd)
      return {ok:false,code:'journal:directory_changed'};
    const {user,command,result} = row;
    const clip = value => value.length <= 4096 ? value : value.slice(0,4096) + '…';
    // The fact id and time make each line's provenance: which fact, when (a moment link's \`t\`).
    // \`opId\` is the write's id, which finds the OS's kept result; \`factId\` is the fact history names.
    const entry = {operationId:tx.operationId, user, command:{cmd:clip(line),cwd:command.cwd},
      by:String(tx.author), opId:tx.opId, factId:tx.factId, at:tx.authorTimestampMs,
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
export const imports = Object.freeze({ ...conversation.imports, 'app/wm': WM_REDUCER_SOURCE, 'app/journals':journalSource, ...browserImports });
const desktopDrivePolicy = Object.freeze({
  accountsTopic: 'os/desktop',
  homePrefix: '/home',
  adminPaths: ['/system'],
  // No per-file size cap: the drive keeps large files by reference (CAS) and peers fetch them
  // lazily, so a cap would only stop people saving a photo, a dataset or a wheel.
});

/**
 * Resolve the Desktop's primary Chronolog domain.
 * New Desktop logs run in one unified default domain (`'app'`) alongside `source` and `$publications`,
 * with per-topic parallel speculative folding in Chronolog's kernel. Existing two-domain logs that
 * declare an `'os'` domain automatically resolve `'os'`.
 */
import { resolveDesktopDomain } from './domain-id.ts';
export { resolveDesktopDomain };

const COMMAND_SENDERS = Object.freeze(['os/*', 'vm/*', 'procs', 'procs/*', 'proc-tree/*']);
const RUN_CLOCK = Object.freeze({ clockBehindMs: 86_400_000 });

export const topics = Object.freeze({
  'os/journals': Object.freeze({ module: 'app/journals', config: { topic: 'os/desktop', drive: 'vfs' } }),
  runs: Object.freeze({ module: null }),
  wm: Object.freeze({ module: 'app/wm', config: { takesFrom: COMMAND_SENDERS, ...RUN_CLOCK } }),
  vfs: Object.freeze({ module: 'chronolog/vfs', config: { policy: desktopDrivePolicy, takesFrom: COMMAND_SENDERS, ...RUN_CLOCK } }),
  db: Object.freeze({ module: 'chronolog/sql', config: { takesFrom: COMMAND_SENDERS, ...RUN_CLOCK } }),
  ...conversation.topics,
  ...browserTopics, // the Shared Browser window (shared-browser.mjs)
  mail: Object.freeze({ module: null }),
  sudo: Object.freeze({ module: null }),
});

// Only the provisioner's initial binding opts a room into collaborative close.
// A URL, a command payload or a new UI on an existing room cannot turn it on.
export function desktopInitialTopics(params?: { demoMode?: unknown } | null) {
  return params?.demoMode === true
    ? { ...topics, wm: { ...topics.wm, initialState: { format: WM_FORMAT, demoMode: true } } }
    : topics;
}
