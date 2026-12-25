// In-page stand-in for the desktop's page session (desktop-http-egress.test.mjs): a process
// table, content store and submit surface (a write is done when it folds here). The gateway, the
// Desktop's approval and its dialog are the real ones.
import { createEgressGateway } from '@chronolog/wasm-os/http';
const { askWithDialog, mountEgress } = await import(('/desktop/egress-approval.mjs'));
const { openDialog } = await import(('/desktop/desktop-design.mjs'));

const procs = {};
const listeners = new Set();
const blobs = new Map();
const delivered = {};
const asked = [];
const changed = () => { for (const listener of listeners) listener({ changedTopics: ['procs'] }); };
const hex = bytes => [...new Uint8Array(bytes)].map(b => b.toString(16).padStart(2, '0')).join('');

const session = {
  logId: 'log-fixture',
  publicKeyHex: 'a'.repeat(64),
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
      if (input.command !== 'deliver' || kind !== 'http' || !proc || proc.status !== 'waiting'
        || (fence.consumedStepId !== undefined && fence.consumedStepId !== proc.pendingContinuation.stepId)
        || (fence.incarnation !== undefined && fence.incarnation !== proc.pendingContinuation.incarnation)) {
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
  async readView() { return { query: session.query, release() {} }; },
};

const ask = askWithDialog({ openDialog });
const egress = mountEgress({
  session, simulate: async () => ({ states: {} }), storage: localStorage, createEgressGateway,
  ask: request => { asked.push(request.pid); return ask(request); },
  onError: error => { window.egress.errors.push(error.message); },
});
egress.setOwner('alice');

let step = 0;
window.egress = {
  ready: true, delivered, asked, memory: egress.memory, errors: [],
  wait({ pid, owner, url, program }) {
    const id = 'req-' + pid;
    step += 1;
    procs[pid] = { pid, owner, argv: [program], status: 'waiting', incarnation: 1, waitReason: 'http:' + id,
      httpRequest: { format: 'chronolog-http/v2', id, url, method: 'GET' },
      pendingContinuation: { stepId: 'step-' + step, incarnation: 1, checkpointRoot: 'root-' + step } };
    changed();
  },
};
