// In-page stand-in for the desktop's page session (desktop-http-egress.test.ts): a process
// table, content store and submit surface (a write is done when it folds here). The `/dev/http`
// outside server, the Desktop's approval and its dialog are the real ones.
import { createOutside } from '@chronolog/wasm-os/outside';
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
  exchanges?: Array<{ id: number; digest: string; method: string; url: string; headers: [string, string][]; body: null; n: number; got: number; taken: number }>;
  pendingContinuation: { stepId: string; incarnation: number; checkpointRoot: string };
}

interface AnswerPart {
  head?: { status: number; headers?: [string, string][]; url?: string };
  data?: string;
  end?: boolean;
  error?: string;
  message?: string;
}

interface SubmitUpdate {
  input: {
    command: string;
    arguments: {
      pid: string;
      kind: string;
      incarnation?: number;
      answers?: Array<{ id: number; approval?: string; via?: string; signer?: string | null; parts: AnswerPart[] }>;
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
  async submit({ updates }: { updates: SubmitUpdate[] }): Promise<{ materialized: () => Promise<{ outcome: string; rejectionCode?: string }> }> {
    for (const { input } of updates) {
      const { pid, kind, incarnation, answers } = input.arguments;
      const proc = procs[pid];
      const answer = answers?.[0];
      if (input.command !== 'deliver' || kind !== 'http' || !proc || proc.status !== 'waiting'
        || !answer || (incarnation !== undefined && incarnation !== proc.incarnation)) {
        return { materialized: async () => ({ outcome: 'rejected', rejectionCode: 'proc:continuation_fenced' }) };
      }
      const head = answer.parts.find(p => p.head)?.head;
      const dataPart = answer.parts.find(p => typeof p.data === 'string')?.data;
      const errPart = answer.parts.find(p => p.error);
      const url = proc.exchanges?.[0]?.url ?? '';
      proc.status = 'running';
      proc.exchanges = [];
      delivered[pid] = {
        status: head?.status,
        via: answer.via,
        approval: answer.approval,
        origin: url ? new URL(url).origin : undefined,
        base64: dataPart,
        signer: answer.signer,
        error: errPart?.error,
      };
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
// Its programs ask through `/dev/http` (`createOutside`) only
const idle = () => ({ start() {}, stop() {} });
const egress = mountEgress({
  createEgressGateway: idle, createDriveWatch: idle, device: {},
  session, simulate: async () => ({ states: {} }), storage: localStorage, createOutside,
  ask: (request: { pid: string }) => { asked.push(request.pid); return ask(request); },
  onError: (error: Error) => { (window as unknown as { egress: EgressHandle }).egress.errors.push(error.message); },
});
egress.setOwner('alice');

let step = 0;
(window as unknown as { egress: EgressHandle }).egress = {
  ready: true, delivered, asked, memory: egress.memory, errors: [],
  wait({ pid, owner, url, program }): void {
    step += 1;
    procs[pid] = {
      pid, owner, argv: [program], status: 'waiting', incarnation: 1, waitReason: 'input',
      exchanges: [{ id: step, digest: String(step).padStart(64, '0'), method: 'GET', url, headers: [], body: null, n: 0, got: 0, taken: 0 }],
      pendingContinuation: { stepId: 'step-' + step, incarnation: 1, checkpointRoot: 'root-' + step },
    };
    changed();
  },
};
