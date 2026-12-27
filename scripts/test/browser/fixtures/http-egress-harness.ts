// In-page stand-in for the desktop's page session (desktop-http-egress.test.ts): a process
// table, content store and submit surface (a write is done when it folds here). The gateway, the
// Desktop's approval and its dialog are the real ones.
import { createEgressGateway } from '@chronolog/wasm-os/http';
const { askWithDialog, mountEgress } = await import(('/desktop/egress-approval.mjs')) as {
  askWithDialog: (opts: { openDialog: unknown }) => (request: { pid: string }) => unknown;
  mountEgress: (opts: Record<string, unknown>) => {
    setOwner: (owner: string) => void;
    memory: unknown;
  };
};
const { openDialog } = await import(('/desktop/desktop-design.mjs')) as { openDialog: unknown };

interface ProcEntry {
  pid: string;
  owner: string;
  argv: string[];
  status: string;
  incarnation: number;
  waitReason: string;
  httpRequest?: { format: string; id: string; url: string; method: string };
  pendingContinuation: { stepId: string; incarnation: number; checkpointRoot: string };
}

interface SubmitUpdate {
  input: {
    command: string;
    arguments: {
      pid: string;
      kind: string;
      data: unknown;
      fence: { consumedStepId?: string; incarnation?: number };
    };
  };
}

interface EgressHandle {
  ready: boolean;
  delivered: Record<string, unknown>;
  asked: string[];
  memory: unknown;
  errors: string[];
  wait: (args: { pid: string; owner: string; url: string; program: string }) => void;
}

const procs: Record<string, ProcEntry> = {};
const listeners = new Set<(event: { changedTopics: string[] }) => void>();
const blobs = new Map<string, BufferSource>();
const delivered: Record<string, unknown> = {};
const asked: string[] = [];
const changed = (): void => { for (const listener of listeners) listener({ changedTopics: ['procs'] }); };
const hex = (bytes: ArrayBuffer): string => [...new Uint8Array(bytes)].map(b => b.toString(16).padStart(2, '0')).join('');

const queryFn = async (topic: string, input?: { query?: string }): Promise<unknown> => {
  if (topic === 'procs' && input?.query === 'list') return { procs: structuredClone(procs), drive: 'vfs' };
  if (topic === 'vfs' && input?.query === 'readdir') return [];
  throw new Error('unexpected query ' + topic);
};

const session = {
  logId: 'log-fixture',
  publicKeyHex: 'a'.repeat(64),
  query: queryFn,
  async simulate(): Promise<{ states: Record<string, unknown> }> { return { states: {} }; },
  async submit({ updates, attest }: { updates: SubmitUpdate[]; attest: boolean }): Promise<{ materialized: () => Promise<{ outcome: string; rejectionCode?: string }> }> {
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
    async put(bytes: BufferSource): Promise<string> {
      const ref = hex(await crypto.subtle.digest('SHA-256', bytes));
      blobs.set(ref, bytes);
      return ref;
    },
    async get(ref: string): Promise<BufferSource | undefined> {
      return blobs.get(ref);
    },
  },
  onChange(listener: (event: { changedTopics: string[] }) => void): () => void {
    listeners.add(listener);
    return () => { listeners.delete(listener); };
  },
  async readView(): Promise<{ query: typeof queryFn; release: () => void }> {
    return { query: queryFn, release() {} };
  },
};

const ask = askWithDialog({ openDialog });
// Its programs ask in the way of the gateway only
const idle = () => ({ start() {}, stop() {} });
const egress = mountEgress({
  createOutside: idle, createDriveWatch: idle, device: {},
  session, simulate: async () => ({ states: {} }), storage: localStorage, createEgressGateway,
  ask: (request: { pid: string }) => { asked.push(request.pid); return ask(request); },
  onError: (error: Error) => { (window as unknown as { egress: EgressHandle }).egress.errors.push(error.message); },
});
egress.setOwner('alice');

let step = 0;
(window as unknown as { egress: EgressHandle }).egress = {
  ready: true, delivered, asked, memory: egress.memory, errors: [],
  wait({ pid, owner, url, program }): void {
    const id = 'req-' + pid;
    step += 1;
    procs[pid] = {
      pid, owner, argv: [program], status: 'waiting', incarnation: 1, waitReason: 'http:' + id,
      httpRequest: { format: 'chronolog-http/v2', id, url, method: 'GET' },
      pendingContinuation: { stepId: 'step-' + step, incarnation: 1, checkpointRoot: 'root-' + step },
    };
    changed();
  },
};
