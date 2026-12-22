// A native control for desktop-interactions.mjs. Attach once to the workspace's
// existing owner and use its OS, log and image without launching Chromium.
import { desktopBudget, desktopFailures } from './desktop-budget.mjs';
import { shellCases, checkShell } from './desktop-shell-native.mjs';
import { monitorEventLoopDelay } from 'node:perf_hooks';
import { availableParallelism, freemem, loadavg } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { parseArgs } from 'node:util';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { fake } from '../test/helpers/fake.mjs';

const { values } = parseArgs({options:{
  transport:{type:'string',default:'p2p'}, budget:{type:'string'}, 'reader-root':{type:'string'}, keep:{type:'boolean'}, workers:{type:'string',default:'0'}, scenario:{type:'string',default:'all'}, workspace:{type:'string'}, page:{type:'string', default:'desktop'}, runs:{type:'string',default:'1'},
  out:{type:"string"}, help:{type:"boolean"}, peers:{type:"string",default:"1"}, timeout:{type:"string",default:"90"},
}});
if (values.help) {
  console.log('node scripts/bench/desktop-native.mjs --workspace DIR [--page desktop] [--scenario all|shell|ls|nano|cli-nano|bc|python|guards] [--transport p2p|guest] [--peers 8] [--workers 4] [--timeout 90] [--keep] [--runs 1] [--budget limits.json] [--reader-root DIR] [--out file.json]\nAttach to a local fixture agent. Commits real commands to a new shared terminal. Each reader checks the journal or process step. --keep leaves the window open on success. Use --peers 0 for a writer-only baseline.');
  process.exit(0);
}
const transport = values.transport;
if (!['p2p','guest'].includes(transport)) throw Error('Choose --transport p2p or guest');
const runs = Number(values.runs);
if (!values.workspace || !Number.isSafeInteger(runs) || runs < 1) throw Error('Supply --workspace DIR and a positive run count.');
const scenario = values.scenario;
if (!['shell','ls','nano','bc','python','all','guards','cli-nano'].includes(scenario)) throw Error('Unknown scenario ' + scenario);
const workers = Number(values.workers), count = Number(values.peers), timeoutMs = 1000 * Number(values.timeout);
if (!Number.isSafeInteger(workers) || workers < 0 || workers > count ||
    !Number.isSafeInteger(count) || count < 0 || !Number.isSafeInteger(timeoutMs) || timeoutMs < 1)
  throw Error('Expected 0 <= workers <= peers and a positive timeout in seconds');
const limits = values.budget ? desktopBudget(JSON.parse(await readFile(values.budget,'utf8')),count) : null;
const root = resolve(values.workspace);
// Resolve the fixture's ESM exports, including its import-only native APIs.
async function load(name) {
  const [pkg, subpath] = name.split('/');
  const dir = join(root, 'node_modules', '@tendriller', pkg);
  const manifest = JSON.parse(await readFile(join(dir, 'package.json'), 'utf8'));
  const entry = manifest.exports['./' + subpath];
  return import(pathToFileURL(join(dir, entry.default ?? entry.import ?? entry)).href);
}
const [{ openWorkspace }, { attachNativeSession }, { readPrivateJson }] =
  await Promise.all(['tools/workspace','core/native-owner','core/ipc'].map(load));
const workspace = await openWorkspace({ root });
const page = await workspace.page(values.page);
if (!new URL(page.page_url).hostname.endsWith('.localhost')) throw Error('Use a disposable local Desktop fixture.');
const binding = await workspace.attachBinding();
if (!binding) throw Error('Start the local workspace agent first.');
const directory = workspace.paths.owner;
const { applicationId } = await readPrivateJson(directory, 'profile-' + page.id + '.json');
const started = performance.now();
const attached = await attachNativeSession({ directory, page: page.id, applicationId, token: binding.token, timeoutMs });
const s = attached.session;
const results = { transport: count ? transport : 'local', scenario:'shared-native-' + scenario, peers:count, workers, startedAt:new Date().toISOString(), node:process.version,
  attachMs:Math.round(performance.now()-started), runs:[] };
const elapsed = start => Math.round(performance.now() - start);
async function checkpoint() {
  if (!values.out) return;
  await mkdir(dirname(values.out), { recursive:true });
  await writeFile(values.out, JSON.stringify(results, null, 2) + '\n');
}
const delay = monitorEventLoopDelay({resolution:20});
results.cpus = availableParallelism();
let observers, lastTraffic, membership;
try {
  await checkpoint();
  const id = 'bench-' + crypto.randomUUID().slice(0, 8);
  const open = await s.command('openWindow', { id, title:'Terminal benchmark', kind:'terminal' },
    { operationId:'wm.open.' + id });
  if ((await open.materialized()).outcome !== 'accepted') throw Error('Opening terminal failed');
  const wm = await s.query('wm', {});
  const win = wm.value.list.find(w => w.id === id);
  const stream = results.stream = 'sh:' + win.order + ':' + id + ':';
  if (count) {
    const { replicas, memberReaders } = await import('./desktop-replicas.mjs');
    const begin = performance.now();
    const readerRoot = values['reader-root'] ? resolve(values['reader-root']) : root;
    if (transport==='p2p') membership = await memberReaders(readerRoot,count,s);
    observers = await replicas({root:readerRoot, url:page.page_url, count, timeoutMs, workers, identities:membership?.identities});
    if (membership) results.readerLinks = await observers.links();
    results.connectMs = elapsed(begin);
    lastTraffic = results.readerSetupTraffic = await observers.traffic();
    console.error('Connected', count, transport, 'native readers in', results.connectMs, 'ms');
  }
  // Match Desktop.runShell's attested, journaled OS call. The native attachment
  // scopes the caller ID before submission. Never change it to retry a lost reply.
  const topic = 'os/desktop', writes = ['mail','sudo'];
  // Older fixture packages bind even frozen function properties via proxy.
  const scope = s.scopeOperationId.bind(s);
  for (let run = 1; run <= runs; run++) {
    async function measure({name, wait, submit, verify, prepare, exercise}) {
      const callerId = exercise ? undefined : stream + crypto.randomUUID(), operationId = callerId && scope(callerId);
      const sample = {run, name, callerId, operationId};
      results.runs.push(sample);
      await checkpoint();
      prepare?.(sample);
      const before = process.cpuUsage();
      delay.reset();
      delay.enable();
      const start = performance.now();
      const seen = observers && wait(observers, operationId, start);
      seen?.catch(error => { sample.peerMs = /** @type {Error & { times?: number[] }} */ (error).times; });
      let value;
      if (exercise) {
        value = await exercise(sample, start);
      } else {
        const op = await submit(callerId);
        sample.submitMs = elapsed(start);
        const done = await op.materialized();
        sample.materializedMs = elapsed(start);
        sample.factId = done.opId;
        if (done.outcome !== 'accepted') throw Error(done.rejectionCode ?? 'Rejected');
        value = await verify(operationId);
      }
      sample.writerMs = elapsed(start);
      if (count && values.out) await checkpoint();
      let times;
      try { times = await seen ?? []; }
      catch (error) {
        sample.peerMs = /** @type {Error & { times?: number[] }} */ (error).times;
        sample.readerTrace = await observers.traces();
        if (membership && sample.factId) sample.directReaders = (await observers.direct(sample.factId)).filter(Boolean).length;
        await checkpoint();
        throw error;
      }
      delay.disable();
      const cpu = process.cpuUsage(before);
      sample.clientCpuMs = Math.round((cpu.user + cpu.system) / 1000);
      sample.writerLoopMaxMs = Math.round(delay.max / 1e6);
      sample.hostLoad1m = loadavg()[0];
      sample.hostFreeMiB = Math.round(freemem() / (1024*1024));
      sample.peerMs = times.map(ms => Number.isFinite(ms) ? Math.round(ms) : null);
      if (sample.peerMs.length !== count || !sample.peerMs.every(Number.isFinite)) throw Error('Missing peer observation');
      if (count) {
        const sorted = sample.peerMs.slice().sort((a,b) => a-b);
        sample.firstMs = sorted[0];
        sample.p50Ms = sorted[Math.ceil(count*.50)-1];
        sample.p95Ms = sorted[Math.ceil(count*.95)-1];
        sample.lastMs = sorted.at(-1);
        // Collect after the observation clocks stop. Counts cover the interval
        // since setup or the preceding sample, including background catch-up.
        const [traffic,traces] = await Promise.all([observers.traffic(),observers.traces()]);
        if (traces.length !== count) throw Error('Missing reader traces');
        sample.readerTrace=traces;
        if (membership) {
          const direct = await observers.direct(sample.factId);
          sample.directReaders = direct.filter(Boolean).length;
          sample.serviceReaders = count - sample.directReaders;
          if (!sample.directReaders) throw Error('No reader received the measured fact over a peer link');
        }
        sample.verifyMs=sample.writerMs-sample.materializedMs;
        sample.rssMiB=Math.round(process.memoryUsage.rss()/1048576);
        sample.readerTraffic = Object.fromEntries(Object.entries(traffic).map(([k,v]) => [k,v-lastTraffic[k]]));
        lastTraffic = results.readerTotalTraffic = traffic;
      }
      await checkpoint();
      console.error(run,name,...(membership?['direct',sample.directReaders+'/'+count]:[]),'writer',sample.writerMs+'ms',...(count?
        ['readers first / p50 / p95 / last', [sample.firstMs,sample.p50Ms,sample.p95Ms,sample.lastMs].join(' / ')+' ms']:[]));
      return value;
    }
    for (const {name, expected} of shellCases(id,run)) {
      if (!['all','shell','ls'].includes(scenario) || (scenario === 'ls' && name !== 'ls')) continue;
      const updates = [
        { topic, command:'run', input:{ command:{cmd:expected.command, cwd:'/mnt/shared'}, writes } },
        ...['vfs', ...writes].map(topicName => ({topic:topicName, command:'applyFrom',
          input:{command:'applyFrom',arguments:{topic}}})),
        { topic:'os/journals', command:'record', input:{command:'record', arguments:{stream}} },
      ];
      await measure(fake({name,
        wait: (group, opId) => group.wait(opId, stream, expected),
        submit: operationId => s.submit({domain:'os', operationId, authorTimeMs:Date.now(), updates, attest:true}),
        verify: async operationId => checkShell(await s.query(topic, {query:'result', operationId}), operationId, expected),
      }));
    }
    if (scenario === 'cli-nano') {
      const { cliNano } = await import('./desktop-cli-native.mjs');
      await cliNano({s,win,run,measure,scope,timeoutMs});
    }
    if (scenario === 'python') {
      const { pythonRepl } = await import('./desktop-job-native.mjs');
      await pythonRepl({s,id,run,measure});
    }
    if (scenario === 'guards') {
      const { guards } = await import('./desktop-guards-native.mjs');
      (results.guards ??= []).push(await guards({s,id,run,measure}));
    }
    if (['nano','all'].includes(scenario)) {
      const { nano } = await import('./desktop-nano-native.mjs');
      await nano({s,id,run,measure});
    }
    if (['bc','all'].includes(scenario)) {
      const { bc } = await import('./desktop-bc-native.mjs');
      await bc({s,id,run,measure});
    }
  }
  if (observers) {
    const total = results.readerTotalTraffic = await observers.traffic();
    // A new member announces its own wrapping key during setup.
    if (total.submissions || total.contentUploads || total.authorityWrites > (membership ? results.readerSetupTraffic.authorityWrites : 0))
      throw Error('Read-only replicas published data during observation. See readerTotalTraffic.');
  }
  // A long-running room has a finite window budget. Only clean up a
  // completed benchmark's own terminal. Leave failed runs open for inspection.
  if (!values.keep) {
    const close = await s.command('closeWindow', {id, order:win.order}, {operationId:'wm.close.' + id});
    if ((await close.materialized()).outcome !== 'accepted') throw Error('Closing benchmark terminal failed');
    results.closed = true;
  }
  if (limits) {
    results.budgetFailures=desktopFailures(results,limits);
    if (results.budgetFailures.length) throw Error('Latency budget exceeded. '+results.budgetFailures.join(', '));
  }
} catch (error) {
  results.error = /** @type {Error} */ (error).message;
  console.error('Benchmark failed',/** @type {Error} */ (error).message);
  process.exitCode = 1;
} finally {
  delay.disable();
  try {
    try { await observers?.close(); } finally { await membership?.close(); }
  } finally { await attached.detach(); }
  await checkpoint();
}
console.log(JSON.stringify(results, null, 2));
