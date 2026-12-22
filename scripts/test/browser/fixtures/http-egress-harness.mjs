// In-page stand-in for the desktop's page session (desktop-http-egress.test.mjs): a process
// table, content store and submit surface (a write is done when it folds here). The gateway and helper are the real ones.
const { startHttpEgress, httpPrompter, rememberedOrigins } = await import(/** @type {any} */ ('/http-egress.mjs'));

const procs = {};
const listeners = new Set();
const blobs = new Map();
const delivered = {};
const asked = [];
const changed = () => { for (const listener of listeners) listener({ changedTopics: ['procs'] }); };
const hex = bytes => [...new Uint8Array(bytes)].map(b => b.toString(16).padStart(2, '0')).join('');

const session = {
  logId: 'log-fixture',
  publicKeyHex: 'alice-device',
  async query(topic, input) {
    if (topic === 'procs' && input?.query === 'list') return { procs: structuredClone(procs), drive: 'vfs' };
    if (topic === 'vfs' && input?.query === 'readdir') return [];
    throw new Error('unexpected query ' + topic);
  },
  async simulate() { return { states: {} }; },
  async submit({ updates, attest }) {
    if (attest !== true) throw new Error('desktop process inputs are attested');
    for (const { input } of updates) {
      const { pid, kind, data, fence } = input.arguments;
      const proc = procs[pid];
      if (input.command !== 'deliver' || kind !== 'http' || !proc || proc.status !== 'waiting' || fence.consumedStepId !== proc.pendingContinuation.stepId) {
        return { materialized: async () => ({ outcome: 'rejected', rejectionCode: 'proc:continuation_fenced' }) };
      }
      proc.status = 'running';
      delete proc.httpRequest;
      delivered[pid] = data;
    }
    queueMicrotask(changed);
    return { materialized: async () => ({ outcome: 'accepted' }) };
  },
  content: {
    async put(bytes) { const ref = hex(await crypto.subtle.digest('SHA-256', bytes)); blobs.set(ref, bytes); return ref; },
    async get(ref) { return blobs.get(ref); },
  },
  onChange(listener) { listeners.add(listener); return () => listeners.delete(listener); },
};

const origins = rememberedOrigins(localStorage);
const ask = httpPrompter(document.getElementById('http-prompt'), { origins });
const memory = new Map();
const gateway = startHttpEgress({
  session, owner: 'alice', origins,
  journal: { get: async key => memory.get(key) ?? null, set: async (key, value) => { memory.set(key, value); } },
  prompt: request => { asked.push(request.pid); return ask(request); },
  programOf: proc => proc.argv[0],
  onError: error => { window.egress.errors.push(error.message); },
});

let step = 0;
window.egress = {
  ready: true, delivered, asked, origins, gateway, errors: [],
  wait({ pid, owner, url, program }) {
    const id = 'req-' + pid;
    step += 1;
    procs[pid] = { pid, owner, argv: [program], status: 'waiting', incarnation: 1, waitReason: 'http:' + id,
      httpRequest: { format: 'chronolog-http/v2', id, url, method: 'GET' },
      pendingContinuation: { stepId: 'step-' + step, incarnation: 1, checkpointRoot: 'root-' + step } };
    changed();
  },
};
