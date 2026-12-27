// The Worker a game runs in: the program, its ticks and their corrections are here, beside neither
// the page nor its log. The page's Worker starts one for each live run (live-runs.ts). A page starts
// one to run stretches of the log again (live-replay.ts): the same process, from a checkpoint, told
// the same inputs.
import { ContentAddressedStore, MemoryBytesStore } from '@chronolog/peer-session/kernel';
import { processProgram, serveLiveProcesses, type LivePicture } from '@chronolog/wasm-os/live-process';
import type { ProcRecord } from '@chronolog/wasm-os/shapes';

type Partition = 'public' | 'private';
type Rows = readonly (readonly [count: number, row: readonly string[]])[];

/** What a replay is asked. Each is answered by its `id`. */
export type ReplayAsk = { readonly replay: number } & (
  /** Stand at tick `tick`, at the process's checkpoint. */
  | { readonly op: 'load'; readonly proc: ProcRecord; readonly tick: number; readonly seats: number; readonly partition: Partition }
  /** Go on by `rows`, and show the end. `keep`: this tick is worth coming back to. */
  | { readonly op: 'run'; readonly rows: Rows; readonly keep: boolean }
  /** Go back to a tick kept before. */
  | { readonly op: 'back'; readonly tick: number });
export interface ReplayAnswer {
  readonly tick: number;
  /** The game's digest here. */
  readonly digest: string;
  readonly picture: LivePicture | null;
  readonly events: readonly unknown[];
  /** The ticks `back` can go to. */
  readonly kept: readonly number[];
}
/** Content a replay reads, asked of the page. */
export interface ReplayContent { readonly content: number; readonly hash: string; readonly partition: Partition }

const MOST_KEPT = 40;

serveLiveProcesses();
serveReplay();

function serveReplay(): void {
  const port = globalThis as unknown as Worker;
  const waiting = new Map<number, (bytes: Uint8Array | null) => void>();
  const given = new ContentAddressedStore({ store: new MemoryBytesStore() });
  let asked = 0;
  // Each node is checked against its hash as it comes
  class Asking extends MemoryBytesStore {
    override async get(key: string): Promise<Uint8Array | null> {
      const here = await super.get(key), [, part, hash] = /(pub|priv)\/([0-9a-f]{64})$/u.exec(key) ?? [];
      if (here !== null || hash === undefined) return here;
      const partition: Partition = part === 'pub' ? 'public' : 'private', known = await given.getRaw(hash, partition);
      if (known !== null) return known;
      const id = ++asked;
      const bytes = await new Promise<Uint8Array | null>(done => { waiting.set(id, done); port.postMessage({ content: id, hash, partition } satisfies ReplayContent); });
      if (bytes !== null) await given.putRaw(hash, bytes, partition);
      return bytes;
    }
  }
  type Program = ReturnType<typeof processProgram>;
  type Saved = ReturnType<Program['save']>;
  let program: Program | null = null, tick = 0;
  // (What didn't change between two of them is there once)
  let kept = new Map<number, Saved>();
  const answer = async (out: { picture?: unknown; events?: readonly unknown[] } | undefined): Promise<ReplayAnswer> => {
    const here = program as Program, saved = here.save(), sum = await here.sum(saved);
    here.drop?.(saved);
    return { tick, digest: sum.digest.split(' ')[0] ?? '', picture: (out?.picture as LivePicture | undefined) ?? null, events: out?.events ?? [], kept: [...kept.keys()] };
  };
  async function run(ask: ReplayAsk): Promise<ReplayAnswer> {
    if (ask.op === 'load') {
      program?.close();
      kept = new Map();
      program = processProgram({ self: '', partition: ask.partition }, new ContentAddressedStore({ store: new Asking() }));
      const { proc } = ask;
      ({ tick } = ask);
      await program.load({ procs: { [proc.pid]: proc }, live: { pid: proc.pid, tick, digest: '', seats: Array<null>(ask.seats).fill(null) } });
      kept.set(tick, program.save());
      return answer(await program.run(tick, [], { from: tick, picture: true }));
    }
    if (program === null) throw new Error('Nothing is loaded.');
    if (ask.op === 'back') {
      const saved = kept.get(ask.tick);
      if (saved === undefined) throw new Error('This tick was not kept.');
      await program.restore(saved);
      ({ tick } = ask);
      return answer(await program.run(tick, [], { from: tick, picture: true }));
    }
    const from = tick, out = await program.run(from, ask.rows, { from, picture: true });
    for (const [count] of ask.rows) tick += count;
    if (ask.keep && !kept.has(tick)) {
      kept.set(tick, program.save());
      const [first] = kept.keys();
      if (kept.size > MOST_KEPT && first !== undefined) { program.drop?.(kept.get(first) as Saved); kept.delete(first); }
    }
    return answer(out);
  }
  let turn: Promise<unknown> = Promise.resolve();
  port.addEventListener('message', ({ data }: MessageEvent<Partial<ReplayAsk> & { given?: number; bytes?: Uint8Array | null }>) => {
    if (typeof data?.given === 'number') {
      waiting.get(data.given)?.(data.bytes ?? null);
      waiting.delete(data.given);
      return;
    }
    if (typeof data?.replay !== 'number') return;
    const ask = data as ReplayAsk;
    turn = turn.then(() => run(ask)).then(
      value => { port.postMessage({ replayed: ask.replay, value }); },
      (error: unknown) => { port.postMessage({ replayed: ask.replay, error: error instanceof Error ? error.message : String(error) }); });
  });
}
