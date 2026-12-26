import assert from 'node:assert/strict';
import test from 'node:test';
import {
  GUI_CHECKPOINT_LIMIT, guiCommand, guiFingerprint, guiReplayPlan, replayGuiCommand, compareGuiSuccessors,
} from '../../docs/tutorial/shared/helpers/gui-runtime.ts';
import {
  reconcileGuiCheckpoint, mergeGuiText, guiRecoveryBasis, guiSameProject, guiCheckpointFormat, guiSameCheckpoint,
} from '../../docs/tutorial/shared/helpers/gui-reconcile.ts';
import { planAction, reconstruct } from '../../docs/tutorial/templates/desktop/app-actions.ts';
import { encode, decodePoint } from '../../docs/tutorial/templates/desktop/app-saves.ts';
import { writePoint, readChunks, type PointSession } from '../../docs/tutorial/templates/desktop/shared-points.ts';
import { fake } from './helpers/fake.ts';
import { present } from './helpers/present.ts';

const bytes = (value: unknown): Uint8Array<ArrayBuffer> => new TextEncoder().encode(JSON.stringify(value));
const observation = 'a'.repeat(64);
const predecessor = { id: 'initial', path: '/', length: 0 };
const successor = (action: Record<string, unknown>) => ({ id: 'changed', parent: predecessor.id, path: '/', action });

// For plans that read no ancestor: only JSON projects load one.
const noAncestor = async (): Promise<Uint8Array> => assert.fail('no ancestor to load');

const replayCases: Array<[string, string, Array<string | number>]> = [
  ['fifteen', 'Fifteen', ['slide', 12]],
];

for (const [app, title, command] of replayCases) {
  test(`${title} actions plan and replay against the same observed checkpoint`, async () => {
    const action = await planAction({ id: app, title }, {
      executable: true, command, observed: observation, summary: 'Make a change',
    }, title, bytes({}), predecessor, noAncestor);
    assert.equal(action.kind, 'input');
    assert.equal(action.summary, 'Make a change');
    assert.equal(action.verdict, 'pending');
    assert.deepEqual(action.command, command);
    assert.notEqual(action.command, command);

    const plan = guiReplayPlan(predecessor, successor(action as unknown as Record<string, unknown>));
    const view = {
      async request(...args: unknown[]) {
        assert.deepEqual(args, ['perform', null, observation, command]);
        return { restored: true, observed: observation };
      },
    };
    assert.equal((await replayGuiCommand(view, present(plan))).observed, observation);
    view.request = async () => ({ restored: true, observed: 'b'.repeat(64) });
    await assert.rejects(replayGuiCommand(view, present(plan)), /different result/);
    view.request = async () => ({ restored: false, observed: observation });
    await assert.rejects(replayGuiCommand(view, present(plan)), /rejected/);
  });
}

test('an unsafe or incomplete command cannot advance the replica', async () => {
  const action = { kind: 'input', observed: observation, command: ['slide', 12] };
  const point = successor(action);
  for (const candidate of [
    undefined, { ...point, parent: 'other' }, { ...point, path: '/different' },
    successor({ ...action, observed: 'missing' }), successor({ ...action, kind: 'snapshot' }),
    successor({ ...action, command: ['slide', Infinity] }),
    successor({ ...action, command: ['slide', { x: 4 }] }),
    successor({ ...action, command: ['slide', '🟪'.repeat(600)] }),
  ]) assert.equal(guiReplayPlan(predecessor, candidate), null);
  // eslint-disable-next-line no-sparse-arrays
  assert.equal(guiCommand(['slide', , 12]), null);
  const result = await planAction({ id: 'fifteen', title: 'Fifteen' }, { ...action, executable: false }, 'Checkpoint', bytes(1), predecessor, noAncestor);
  assert.equal(result.kind, 'snapshot');
  assert.equal(result.command, null);
});

test('a structured project edit reconstructs exactly and retains a separately checked checkpoint', async () => {
  const app = { id: 'drawing', project: 'json', title: 'Drawing' };
  const project = { piskel: { fps: 12, layers: [{ name: 'Sprite', data: '•••'.repeat(512) }] } };
  const original = bytes({ project, primary: '#000000', frame: 0, layer: 0 });
  const edited = bytes({ project, primary: '#8844ff', frame: 0, layer: 0 });
  const previous = { ...predecessor, length: original.length };
  const action = await planAction(app, undefined, 'Save sprite', edited, previous, async () => original);
  const digest = await guiFingerprint(edited as BufferSource);
  assert.equal(action.kind, 'edit');
  assert.equal(action.verdict, 'exact');
  assert.equal(action.summary, 'Save sprite');
  assert.deepEqual(action.command, ['fields', [['set', ['primary'], '#8844ff']]]);
  assert.deepEqual(await reconstruct(original, action.command, digest), edited);
  await assert.rejects(reconstruct(original, action.command, '0'.repeat(64)), /did not match/);

  const { blob, gzip } = await encode(edited);
  const retained = { gzip, digest, size: blob.size, length: edited.byteLength };
  assert.deepEqual(await decodePoint(blob, retained), edited);
  await assert.rejects(decodePoint(blob, { ...retained, digest: '0'.repeat(64) }), /integrity/);
  await assert.rejects(decodePoint(blob, { ...retained, length: GUI_CHECKPOINT_LIMIT + 1 }), /size/);
  await assert.rejects(decodePoint(blob, { ...retained, length: edited.byteLength - 1 }), /length/);
  await assert.rejects(decodePoint(blob, { ...retained, size: blob.size - 1 }), /missing/);
  await assert.rejects(encode(new Uint8Array()), /size/);
});

interface SpriteState {
  version: number;
  frame: number;
  layer: number;
  tool: string;
  primary: string;
  project: {
    modelVersion: number;
    piskel: {
      name: string;
      description: string;
      fps: number;
      width: number;
      height: number;
      layers: string[];
    };
  };
}

const unpack = <T = Record<string, unknown>>(payload: Uint8Array): T => JSON.parse(new TextDecoder().decode(payload)) as T;

const black = [0, 0, 0, 255], red = [255, 0, 0, 255], blue = [0, 0, 255, 255], clear = [0, 0, 0, 0];
// Test codec: a PNG signature and dimensions followed by raw RGBA. Chromium
// integration tests exercise the real image decoder and encoder instead.
const packedPixels = (pixels: number[] | Uint8ClampedArray, width = 2, height = 1): Buffer => {
  const png = Buffer.alloc(24 + pixels.length);
  png.writeUInt32BE(0x89504e47, 0);
  png.writeUInt32BE(0x0d0a1a0a, 4);
  png.writeUInt32BE(13, 8);
  png.write('IHDR', 12, 'ascii');
  png.writeUInt32BE(width, 16);
  png.writeUInt32BE(height, 20);
  png.set(pixels, 24);
  return png;
};
const pngUrl = (pixels: number[] | Uint8ClampedArray, width?: number, height?: number): string =>
  'data:image/png;base64,' + packedPixels(pixels, width, height).toString('base64');
const pngPixels = (url: string): number[] => [...Buffer.from(url.split(',')[1], 'base64').subarray(24)];
const sprite = (pixels: number[][], options: { ink?: string; fps?: number } = {}): SpriteState => ({
  version: 1, frame: 0, layer: 0, tool: 'pen', primary: options.ink ?? '#000',
  project: {
    modelVersion: 2,
    piskel: {
      name: 'Sprite', description: 'Original', fps: options.fps ?? 12,
      width: 2, height: 1,
      layers: [JSON.stringify({
        name: 'Layer 1', opacity: 1, frameCount: 1,
        chunks: [{ layout: [[0]], base64PNG: pngUrl(pixels.flat()) }],
      })],
    },
  },
});
const fakePng = {
  decode: async (url: string): Promise<Uint8ClampedArray> => Uint8ClampedArray.from(pngPixels(url)),
  encode: async (pixels: Uint8ClampedArray, width: number, height: number): Promise<string> => pngUrl(pixels, width, height),
};
const spritePixels = (state: SpriteState): number[] =>
  pngPixels((JSON.parse(state.project.piskel.layers[0]) as { chunks: Array<{ base64PNG: string }> }).chunks[0].base64PNG);
const artMerge = (base: SpriteState, mine: SpriteState, theirs: SpriteState) =>
  reconcileGuiCheckpoint(bytes(base), bytes(mine), bytes(theirs), { pixels: fakePng });

test('A PNG sprite layer reconciles separate pixels and fields and undoes only the chosen edit', async () => {
  const base = sprite([clear, clear]);
  const mine = sprite([red, clear], { fps: 8, ink: '#f00' });
  const theirs = sprite([clear, blue], { ink: '#00f' });
  const result = await artMerge(base, mine, theirs);
  assert.deepEqual(result.conflicts, []);
  const merged = unpack<SpriteState>(present(result.bytes));
  assert.deepEqual(spritePixels(merged), [...red, ...blue]);
  assert.equal(merged.project.piskel.fps, 8);
  assert.equal(merged.primary, '#00f');
  const inverse = unpack<SpriteState>(present((await artMerge(merged, theirs, merged)).bytes));
  assert.deepEqual(spritePixels(inverse), [...clear, ...blue]);
  assert.equal(inverse.project.piskel.fps, 12);
  const later = sprite([black, blue], { fps: 8 });
  assert.match((await artMerge(merged, theirs, later)).conflicts[0], /1 overlapping pixel/);
});

test('A PNG sprite layer refuses concurrent replacement of the same pixel, size changes and multiple frames', async () => {
  const base = sprite([clear, clear]);
  const mine = sprite([red, clear]);
  assert.match((await artMerge(base, mine, sprite([blue, clear]))).conflicts[0], /1 overlapping pixel/);
  const resized = sprite([clear, blue]);
  resized.project.piskel.width = 3;
  assert.match((await artMerge(base, mine, resized)).conflicts[0], /width.*geometry changed/);
  const multi = sprite([clear, blue]);
  const layer = JSON.parse(multi.project.piskel.layers[0]) as Record<string, unknown>;
  multi.project.piskel.layers[0] = JSON.stringify({ ...layer, frameCount: 2 });
  assert.match((await artMerge(base, mine, multi)).conflicts[0], /frameCount.*geometry changed/);
});

test('text merge composes disjoint splices and refuses overlap and ambiguous insertions', async () => {
  assert.deepEqual(mergeGuiText('one two three', 'ONE two three', 'one two THREE'), { value: 'ONE two THREE', conflict: false });
  assert.deepEqual(mergeGuiText('abc', 'aXbc', 'aYbc'), { value: 'aYbc', conflict: true });
  assert.deepEqual(mergeGuiText('abc', 'aXc', 'aYc'), { value: 'aYc', conflict: true });
  const scad = (first: string, second: string, quality: number) => ({
    version: 1,
    project: {
      params: {
        activePath: '/a.scad', quality,
        sources: [{ path: '/a.scad', content: first }, { path: '/b.scad', content: second }],
      },
      view: { layout: { mode: 'multi' } },
    },
  });
  const base = scad('cube(1);', 'sphere(1);', 1);
  const mine = scad('cube(2);', 'sphere(1);', 1);
  const theirs = scad('cube(1);', 'sphere(2);', 2);
  const result = await reconcileGuiCheckpoint(bytes(base), bytes(mine), bytes(theirs));
  assert.deepEqual(unpack(present(result.bytes)), scad('cube(2);', 'sphere(2);', 2));
  const changedPaths = structuredClone(theirs);
  changedPaths.project.params.sources.reverse();
  const refused = await reconcileGuiCheckpoint(bytes(base), bytes(mine), bytes(changedPaths));
  assert.deepEqual(refused, { conflicts: ['/project/params/sources · Collection identities changed'] });
});

test('unfamiliar checkpoints merge their stored structure, plain text, or standalone PNG without an app identity', async () => {
  const base = { title: 'Annotated record', detail: 'quiet sky above', slots: [{ id: 'a', n: 1 }, { id: 'b', n: 2 }] };
  const mine = { title: base.title, detail: 'bright sky above', slots: [{ id: 'a', n: 7 }, { id: 'b', n: 2 }] };
  const theirs = { title: base.title, detail: 'quiet sky below', slots: [{ id: 'a', n: 1 }, { id: 'b', n: 8 }] };
  const merged = await reconcileGuiCheckpoint(bytes(base), bytes(mine), bytes(theirs));
  assert.deepEqual(unpack(present(merged.bytes)), { ...base, detail: 'bright sky below', slots: [{ id: 'a', n: 7 }, { id: 'b', n: 8 }] });
  const text = (value: string): Uint8Array => new TextEncoder().encode(value);
  const raw = await reconcileGuiCheckpoint(text('quiet sky above'), text('bright sky above'), text('quiet sky below'));
  assert.equal(new TextDecoder().decode(present(raw.bytes)), 'bright sky below');
  const images = [[...clear, ...clear], [...red, ...clear], [...clear, ...blue]].map(value => packedPixels(value) as Uint8Array) as unknown as [Uint8Array, Uint8Array, Uint8Array];
  assert.equal(guiCheckpointFormat(images[0]), 'png');
  const raster = await reconcileGuiCheckpoint(...images, { pixels: fakePng });
  assert.deepEqual([...present(raster.bytes).subarray(24)], [...red, ...blue]);
});

test('classification and structural guards refuse opaque bytes, format changes, and ambiguous collections', async () => {
  assert.equal(guiCheckpointFormat(Uint8Array.of(0xff, 0x01, 0x02)), null);
  assert.equal(guiCheckpointFormat(bytes({ check: 42 })), 'json');
  const changed = await reconcileGuiCheckpoint(bytes({ mode: 1 }), bytes({ mode: 2 }), new TextEncoder().encode('plain note'));
  assert.deepEqual(changed, { conflicts: ['Unsupported or changed checkpoint format'] });
  const ambiguous = await reconcileGuiCheckpoint(bytes({ slots: [{ n: 1 }, { n: 2 }] }), bytes({ slots: [{ n: 7 }, { n: 2 }] }), bytes({ slots: [{ n: 1 }, { n: 3 }] }));
  assert.deepEqual(ambiguous, { conflicts: ['/slots · Collection has no stable item identities'] });
  const binary = 'a'.repeat(300);
  const opaque = await reconcileGuiCheckpoint(bytes({ binary }), bytes({ binary: 'b'.repeat(300) }), bytes({ binary: 'c'.repeat(300) }));
  assert.deepEqual(opaque, { conflicts: ['/binary · Opaque value changed on both branches'] });
  const serialized = bytes({ layer: '{"name":"Ink","opacity":1}' });
  assert.equal(await guiSameCheckpoint(serialized, bytes({ layer: '{"opacity":1,"name":"Ink"}' })), true);
  assert.equal(await guiSameCheckpoint(serialized, bytes({ layer: { name: 'Ink', opacity: 1 } })), false);
});

test('DOM control projections merge by stable address and refuse reordered controls', async () => {
  const project = (left: boolean, right: boolean) => ({
    format: 'tendriller-control-surface/v1',
    controls: [{ address: 'main/left', kind: 'checkbox', value: left }, { address: 'main/right', kind: 'checkbox', value: right }],
  });
  const base = project(false, false), mine = project(true, false), theirs = project(false, true);
  const merged = await reconcileGuiCheckpoint(bytes(base), bytes(mine), bytes(theirs));
  assert.deepEqual(unpack(present(merged.bytes)), project(true, true));
  theirs.controls.reverse();
  assert.deepEqual((await reconcileGuiCheckpoint(bytes(base), bytes(mine), bytes(theirs))).conflicts,
    ['/controls · Collection identities changed']);
});

test('verification detects a divergent successor and a refusal that changes state', async () => {
  const a = 'a'.repeat(64), b = 'b'.repeat(64), c = 'c'.repeat(64);
  const steps = [{ label: 'Advance', command: ['go'] }, { label: 'Refuse', command: ['bad'], rejection: 'illegal' }];
  const replica = (next: string, afterRefusal: string) => ({
    async request(type: string, _: unknown, _expected: unknown, command: unknown[]) {
      if (type === 'save') return { action: { observed: afterRefusal } };
      if (command[0] === 'bad') throw Error('illegal');
      return { restored: true, observed: next };
    },
  });
  assert.deepEqual(await compareGuiSuccessors(replica(b, b), replica(b, b), steps, a), { checks: ['Advance', 'Refuse'] });
  const divergent = await compareGuiSuccessors(replica(c, c), replica(b, b), steps, a);
  assert.deepEqual(divergent.checks, []);
  assert.equal(present(divergent.mismatch).label, 'Advance');
  assert.equal(present(divergent.mismatch).replay.observed, c);
  const changed = await compareGuiSuccessors(replica(b, c), replica(b, c), steps, a);
  assert.deepEqual(changed.checks, ['Advance']);
  assert.equal(present(changed.mismatch).label, 'Refuse');
  assert.equal(present(changed.mismatch).replay.result, 'rejected');
});

test('a shared save holds on the session\'s fold and never waits for settlement; a later refusal reaches its device copy', async () => {
  interface WrittenUpdate {
    operationId: string;
    updates: Array<{ input: { arguments: { base: string } } }>;
  }
  const writes: WrittenUpdate[] = [];
  const puts: Array<[number, { publish?: string } | undefined]> = [];
  let final: ((outcome: unknown) => void) | undefined;
  const session = {
    genesis: { domains: [{ domain: 'os', isDefaultDomain: true, privacy: { content: 'public' } }] },
    content: {
      unpublished: 0,
      async put(data: Uint8Array, opts?: { publish?: string }) {
        puts.push([data.byteLength, opts]);
        return { visibility: 'public', hash: 'b'.repeat(64), bytes: data.byteLength };
      },
    },
    async submit(update: WrittenUpdate) {
      writes.push(update);
      return {
        materialized: async () => ({ outcome: 'accepted' }),
        finalized: () => new Promise(resolve => { final = resolve; }),
      };
    },
  };
  const options = {
    os: {},
    session,
    win: { id: 'win', build: 'a'.repeat(64) },
    branch: { head: 'first', entries: [] },
    bytes: bytes({ source: 'before' }),
    label: 'Edit',
    parent: 'first',
    route: '/',
    action: { summary: 'Edit' },
    tabId: 'tab',
    closed: () => false,
    id: 'edit-123',
  } as unknown as Parameters<typeof writePoint>[0];
  // Settlement never comes here: the save still returns on the session's own fold
  const saved = present(await writePoint(options));
  assert.equal(saved.id, options.id);
  assert.equal(writes[0].operationId, 'gui.edit-123');
  assert.equal(writes[0].updates[0].input.arguments.base, 'first');
  // A save keeping a device copy hears the settled outcome later, a refusal included
  const settled: unknown[] = [];
  await writePoint({ ...options, id: 'edit-456', onSettled: (outcome: unknown) => { settled.push(outcome); } });
  assert.deepEqual(settled, []);
  present(final)({ outcome: 'rejected', rejectionCode: 'wm:gui_stale' });
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(settled, [{ outcome: 'rejected', rejectionCode: 'wm:gui_stale' }]);
  // Refused by the session's own fold: an ordinary rejection at once
  session.submit = async () => ({
    materialized: async () => ({ outcome: 'rejected', rejectionCode: 'wm:gui_stale' }),
    finalized: () => assert.fail('a refused fold has nothing to settle for'),
  });
  await assert.rejects(writePoint({ ...options, id: 'edit-789' }), (error: Error & { rejected?: boolean; code?: string }) => error.rejected === true && error.code === 'wm:gui_stale');
  // A large checkpoint stores in CAS with background publish without waiting for settlement either
  session.submit = async (update: WrittenUpdate) => {
    writes.push(update);
    return { materialized: async () => ({ outcome: 'accepted' }), finalized: () => new Promise(() => {}) };
  };
  const big = new Uint8Array(196_608);
  for (let at = 0; at < big.length; at += 65_536) crypto.getRandomValues(big.subarray(at, at + 65_536)); // incompressible
  await writePoint({ ...options, id: 'edit-big', bytes: big });
  assert.ok(puts.length > 0 && puts.every(([, opts]) => opts?.publish === 'background'), 'CAS uploads use background publish and never wait for settlement');
});

test('a reopened recovery can only merge through its retained original ancestor', () => {
  const base = { id: 'base', path: '/' };
  const head = { id: 'next', path: '/' };
  const mine = { id: 'local', path: '/' };
  const shared = { id: 'studio', app: 'art', build: 'sha', entries: [base, head] };
  const recovered = {
    app: 'art', build: 'sha', entries: [mine],
    recovery: { window: 'studio', task: { scope: 'room', basis: { build: 'sha', point: 'base' }, intent: { route: '/' } } },
  };
  assert.deepEqual(guiRecoveryBasis(structuredClone(recovered), shared, 'room'), { base, head, mine });
  assert.throws(() => guiRecoveryBasis(recovered, { ...shared, entries: [head] }, 'room'), /original shared checkpoint is unavailable/);
  assert.throws(() => guiRecoveryBasis(recovered, shared, 'different-room'), /original shared application/);
});

test('a guest that rewrites project key order has the same document, while ordered data still differs', () => {
  const before = bytes({ version: 1, project: { sources: ['a', 'b'], active: 1 } });
  const reopened = bytes({ project: { active: 1, sources: ['a', 'b'] }, version: 1 });
  const reordered = bytes({ project: { active: 1, sources: ['b', 'a'] }, version: 1 });
  assert.notDeepEqual(reopened, before);
  assert.equal(guiSameProject(before, reopened), true);
  assert.equal(guiSameProject(before, reordered), false);
});

test('high trust follows private and demo defaults with a per-device override', async () => {
  const { highTrust, intervening, rebasePreference } = await import('../../docs/tutorial/templates/desktop/rebase.ts');
  const personal = { access: 'private' }, shared = { access: 'write-anonymous' };
  assert.equal(highTrust({ admission: personal }), true);
  assert.equal(highTrust({ admission: shared }), false);
  assert.equal(highTrust({ admission: shared, demo: true }), true);
  assert.equal(highTrust({ admission: { ...personal, paranoid: true } }), false);
  assert.equal(highTrust({ preference: 'strict', demo: true }), false);
  assert.equal(highTrust({ preference: 'unknown', demo: true }), false);
  const items = new Map<string, string>();
  const storage = { getItem: (k: string) => items.get(k) ?? null, setItem: (k: string, v: string) => { items.set(k, v); } };
  // A partial select: the preference reads and writes its value
  const asSelect = (value: { value: string }) => fake<HTMLSelectElement>(value);
  const select = asSelect({ value: 'auto' });
  const box = {} as HTMLElement; /* never touched */
  rebasePreference(select, box, storage, 'first', true);
  select.value = 'strict';
  select.onchange?.(new Event('change'));
  assert.equal(rebasePreference(asSelect({ value: 'auto' }), box, storage, 'first', true).enabled(), false);
  assert.equal(rebasePreference(asSelect({ value: 'auto' }), box, storage, 'other', true).enabled(), true);
  assert.equal(intervening([{ id: 'a' }, { id: 'b', parent: 'other' }], 'a'), null);
  assert.equal(intervening([{ id: 'b', parent: 'a' }], 'a'), null);
});

test('high trust keeps remote changes outside a later edit and refuses ambiguous shapes', async () => {
  assert.equal(mergeGuiText('abc', 'aXbc', 'aYbc', true).value, 'aYXbc');
  assert.equal(mergeGuiText('abc', 'aXc', 'aYc', true).value, 'aXc');
  assert.equal(mergeGuiText('abcd', 'aXd', 'aYcd', true).conflict, true);
  const base = sprite([clear, clear]), mine = sprite([red, clear], { fps: 7 }), other = sprite([blue, black], { fps: 8 });
  const merge = () => reconcileGuiCheckpoint(bytes(base), bytes(mine), bytes(other), { ordered: true, pixels: fakePng });
  const merged = unpack<SpriteState>(present((await merge()).bytes));
  assert.deepEqual(spritePixels(merged), [...red, ...black]);
  assert.equal(merged.project.piskel.fps, 7);
  other.project.piskel.width = 3;
  assert.match((await merge()).conflicts[0], /geometry changed/);
});

test('desktop startup caches a bounded display index only and ignores corrupt storage', async () => {
  const { desktopIndex, canWarm } = await import('../../docs/tutorial/templates/desktop/startup.ts');
  const storage = new Map<string, string>();
  const index = desktopIndex({ getItem: (key: string) => storage.get(key) ?? null, setItem: (key: string, v: string) => { storage.set(key, v); } });
  index.record([
    { id: 'first', title: 'private project', kind: 'terminal', secret: 'data' },
    { id: 'second', kind: 'gui', appName: 'fifteen' },
    ...Array(90).fill({ kind: 'terminal', id: 'a' }),
  ]);
  assert.equal(index.read().length, 3);
  assert.deepEqual(index.read()[0], { id: 'first', kind: 'terminal', title: 'Terminal' });
  assert.deepEqual(index.read()[1], { id: 'second', kind: 'gui', appName: 'fifteen', title: 'Fifteen' });
  const { taskStacks } = await import('../../docs/tutorial/templates/desktop/task-stacks.ts');
  assert.deepEqual(taskStacks(index.read()).map((group: Array<{ id: string }>) => group.map(w => w.id)), [['first', 'a'], ['second']]);
  assert.doesNotMatch([...storage.values()].join(''), /private project|secret/);
  storage.set([...storage.keys()][0], '{bad');
  assert.deepEqual(index.read(), []);
  assert.equal(canWarm({ size: 512, visible: true, connection: {} }), true);
  assert.equal(canWarm({ size: 512, visible: true, connection: { saveData: true } }), false);
  assert.equal(canWarm({ size: 512, visible: false }), false);
  assert.equal(canWarm({ size: 5000000, visible: true }), false);
});

test('only a locally started foreground job inherits focus from its active shell', async () => {
  const { shouldFocusJob } = await import('../../docs/tutorial/templates/desktop/startup.ts');
  assert.equal(shouldFocusJob('nano', 'nano', true), true);
  assert.equal(shouldFocusJob('nano', 'nano', false), false, 'focus moved while the job started');
  assert.equal(shouldFocusJob('nano', 'peer', true), false, 'concurrent peer launch');
  assert.equal(shouldFocusJob(null, 'peer', true), false, 'restored window');
});

test('shared checkpoint reads verify CAS content presence and exact length', async () => {
  const payload = new Uint8Array(256).map((_, i) => i & 0xff);
  const cas = new Map<string, Uint8Array<ArrayBuffer>>([['h1', payload], ['bad', payload.slice(0, 10)]]);
  // Partial: reading chunks only gets content
  const session = fake<PointSession>({ content: { get: async ref => cas.get((ref as { hash: string }).hash) ?? null } });
  const data = new Uint8Array(await (await readChunks({ file: 'test', size: 256, content: { hash: 'h1' } }, session)).arrayBuffer());
  assert.deepEqual(data, payload);
  await assert.rejects(readChunks({ file: 'test', size: 256, content: { hash: 'bad' } }, session), /incomplete/);
  await assert.rejects(readChunks({ file: 'test', size: 256 }, session), /missing CAS/);
});

test('explicit app links share one checked download with the window and can retry damaged data', async t => {
  const { warmLinkedApp, simulationData } = await import('../../docs/tutorial/templates/desktop/app-assets.ts');
  const { readFile } = await import('node:fs/promises');
  const assetDir = new URL('../../docs/tutorial/templates/desktop-assets/', import.meta.url);
  const manifest = JSON.parse(await readFile(new URL('freedoom.json', assetDir), 'utf8')) as { parts: number; digest: string };
  let good = false;
  const calls: string[] = [];
  t.mock.method(globalThis, 'fetch', async (url: string | URL | Request) => {
    // External bundles come only from the host's content address (_tendril/assets/<sha>/<name>)
    const file = new URL(String(url)).pathname.split('/').pop() ?? '';
    const name = file.replace('.json', '');
    calls.push(name);
    if (!good) return Response.json({ parts: manifest.parts, digest: 'broken' });
    const bytes = await readFile(new URL(file, assetDir));
    return new Response(bytes, { headers: { 'content-type': 'application/json' } });
  });
  const app = { id: 'freedoom', parts: manifest.parts, digest: manifest.digest };
  await warmLinkedApp({ kind: 'window', id: 'freedoom' });
  await warmLinkedApp({ kind: 'app', id: 'unknown' });
  assert.equal(calls.length, 0);
  await assert.rejects(simulationData(app), /integrity/);
  good = true;
  calls.length = 0;
  const warming = warmLinkedApp({ kind: 'app', id: app.id });
  const read = simulationData(app);
  await warming;
  const loaded = await read;
  assert.equal(loaded.digest, manifest.digest);
  assert.ok(loaded.bytes.byteLength > 0);
  assert.equal(calls.filter(n => n === 'freedoom-0').length, 1);
  await assert.rejects(simulationData({ ...app, digest: 'wrong' }), /changed/);
});

test('a cold visitor whose replica lacks the window manager after one sync waits for the live view, not a boot failure', async () => {
  // Regression: a refresh that still found no `wm` topic failed the boot, which cancelled queued
  // launches; the live view then opened the Desktop moments later with nothing left to open.
  const { initialDesktopSnapshot } = await import('../../docs/tutorial/templates/desktop/startup.ts');
  const calls: string[] = [];
  const listenerRef: { fn: ((value: unknown) => void) | null } = { fn: null };
  const live = {
    async ready() { calls.push('ready'); throw Error('UNKNOWN_TOPIC:wm'); },
    async refresh() { calls.push('refresh'); throw Error('UNKNOWN_TOPIC:wm'); },
    subscribe(fn: (value: unknown) => void) { calls.push('subscribe'); listenerRef.fn = fn; return () => { calls.push('unsubscribe'); listenerRef.fn = null; }; },
  };
  const session = { async sync() { calls.push('sync'); } };
  let settled = false;
  const opened = initialDesktopSnapshot(live, session).then(value => { settled = true; return value; });
  await new Promise(resolve => setTimeout(resolve, 20));
  assert.equal(settled, false, 'the boot waits instead of failing');
  assert.deepEqual(calls, ['ready', 'sync', 'refresh', 'subscribe']);
  present(listenerRef.fn)({ value: { wm: {} } });
  assert.deepEqual(await opened, { value: { wm: {} } });
  assert.deepEqual(calls.at(-1), 'unsubscribe');
  // Another error still fails the boot at once
  const other = { ...live, async refresh() { throw Error('offline'); } };
  await assert.rejects(initialDesktopSnapshot(other, session), { message: 'offline' });
});

test('identical child PIDs under different process trees stay distinct', async () => {
  const { desktopSnapshot } = await import('../../docs/tutorial/templates/desktop/startup.ts');
  const view = {
    async query(topic: string) {
      if (topic === 'wm') return { list: ['a', 'a', 'b'].map(root => ({ pid: 'child', procTopic: 'proc-tree/' + root })) };
      if (topic.startsWith('proc-tree/')) return { procs: { child: { stdout: topic } } };
      return null;
    },
  };
  const snapshot = await desktopSnapshot(view, 'os/desktop', false);
  assert.equal(snapshot.trees['proc-tree/b'].child.stdout, 'proc-tree/b');
  assert.equal(snapshot.trees['proc-tree/a'].child.stdout, 'proc-tree/a');
});
