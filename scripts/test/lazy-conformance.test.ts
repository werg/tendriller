// Lazy conformance, in Node: for each `unit` row of the budget table, Ada works on the page while
// Bob has it open. Bob folds her session within the background budget and reaches the same state;
// showing the view and acting on it stay within their own budgets. See lazy-budgets.ts.
import assert from 'node:assert/strict';
import test, { type TestContext } from 'node:test';
import { countingFetch, lazyCounters } from '../../docs/tutorial/shared/helpers/lazy-counters.ts';
import {
  LAZY_BUDGETS,
  overBudget,
  spent,
  type CounterSnapshot,
  type LazyBudgetRow,
  type LazyStage,
} from './lazy-budgets.ts';
import { pageClient, pageLogHost } from './page-log-fixture.ts';
import { deriveSessionView } from '../../docs/tutorial/shared/helpers/session-companion.ts';
import { deriveHubView } from '../../docs/tutorial/shared/helpers/project-hub.ts';

interface MaterializedOutcome {
  outcome: string;
}

interface PendingOperation {
  materialized: (options?: { signal?: AbortSignal }) => Promise<MaterializedOutcome>;
}

interface ContentRef {
  profile: string;
  applicationId: string;
  id: string;
  epoch: number;
  bytes: number;
  mediaType?: string;
}

interface TestClient {
  command: (name: string, input: Record<string, unknown>) => Promise<PendingOperation>;
  query: (topic: string, input: null) => Promise<{ value: NoteItem[] }>;
  readView: () => Promise<{ release?: () => void }>;
}

interface TestPage {
  app: {
    content: {
      put: (bytes: Uint8Array, options: { visibility: string; mediaType: string }) => Promise<ContentRef>;
      get: (ref: ContentRef) => Promise<Uint8Array>;
    };
    sync: () => Promise<void>;
  };
}

interface NoteItem {
  id: string;
  text: string;
  source?: { reference?: { id?: string } };
}

interface SessionView {
  status?: { text?: string };
  todos?: Array<{ id: string }>;
  points?: Array<{ id: string }>;
}

interface HubImage {
  ref?: ContentRef;
}

interface HubWidget {
  id: string;
  spec?: { images?: HubImage[] };
}

interface HubView {
  project?: { name?: string };
  widgets?: HubWidget[];
}

interface ScriptArgs {
  actor: TestClient;
  actorPage: TestPage;
}

interface ScriptResult<TState> {
  state: (client: TestClient) => Promise<TState>;
  folded: (state: TState) => boolean;
  open: (client: TestClient) => Promise<number>;
  interact: (client: TestClient, page: TestPage) => Promise<number>;
}

type ScriptRunner = (args: ScriptArgs) => Promise<ScriptResult<unknown>>;

interface DomainModule {
  definition: unknown;
  imports: Record<string, string>;
  topics: Record<string, unknown>;
}

const accepted = async (op: PendingOperation): Promise<void> => {
  assert.equal((await op.materialized({ signal: AbortSignal.timeout(60_000) })).outcome, 'accepted');
};

/**
 * Each template's scripted session: what the actor does, then `state` (compared between the two
 * devices), `folded` (what the visitor's state must show), `open` (what showing the view reads) and `interact` (the visitor's action).
 */
const SCRIPTS: Record<string, ScriptRunner> = {
  async notes({ actor, actorPage }) {
    const photo = new Uint8Array(200 * 1024).map((_, i) => (i * 31 + 7) & 0xff);
    const ref = await actorPage.app.content.put(photo, { visibility: 'private', mediaType: 'image/png' });
    const sha256 = Buffer.from(await crypto.subtle.digest('SHA-256', photo)).toString('hex');
    await accepted(await actor.command('putNote', { noteId: 'n1', text: 'first' }));
    // The photo as the page attaches it: a reviewed evidence note naming the encrypted content
    await accepted(await actor.command('addEvidence', {
      noteId: 'n2',
      text: 'the whiteboard',
      capturedRevision: 'r1',
      source: {
        candidateId: 'c1',
        sha256,
        reference: {
          profile: ref.profile,
          applicationId: ref.applicationId,
          id: ref.id,
          epoch: ref.epoch,
          bytes: ref.bytes,
          mediaType: 'image/png',
        },
      },
    }));
    await accepted(await actor.command('putNote', { noteId: 'n3', text: 'third' }));
    await actorPage.app.sync();
    type NotesState = Array<[string, string, string | null]>;
    return {
      state: async (client: TestClient): Promise<NotesState> =>
        (await client.query('notes', null)).value.map(note => [note.id, note.text, note.source?.reference?.id ?? null]),
      folded: (state: unknown) => (state as NotesState).some(([id, , refId]) => id === 'n2' && refId === ref.id),
      open: async (client: TestClient) => (await client.query('notes', null)).value.length,
      interact: async (_client: TestClient, page: TestPage) => (await page.app.content.get(ref)).byteLength,
    };
  },
  async session({ actor }) {
    await accepted(await actor.command('setStatus', { text: 'Porting the parser', phase: 'working', progress: 0.4 }));
    await accepted(await actor.command('upsertTodo', { id: 't1', title: 'Write the lexer', state: 'done' }));
    await accepted(await actor.command('addPoint', { id: 'p1', text: 'The grammar is LL(1)' }));
    const view = async (client: TestClient): Promise<SessionView> => {
      const v = await client.readView();
      try {
        return (await deriveSessionView(v as unknown as Parameters<typeof deriveSessionView>[0])) as SessionView;
      } finally {
        v.release?.();
      }
    };
    type SessionState = [string | null, string[], string[]];
    return {
      state: async (client: TestClient): Promise<SessionState> => {
        const s = await view(client);
        return [s.status?.text ?? null, (s.todos ?? []).map(t => t.id), (s.points ?? []).map(p => p.id)];
      },
      folded: (state: unknown) => {
        const [status, todos, points] = state as SessionState;
        return status === 'Porting the parser' && todos.includes('t1') && points.includes('p1');
      },
      open: async (client: TestClient) => (await view(client)).todos?.length ?? 0,
      // Asks and decisions moved to the conversation (kit main f5acd296); the visitor's write is a task
      interact: async (client: TestClient) => {
        await accepted(await client.command('upsertTodo', { id: 't2', title: 'Review the lexer', state: 'pending' }));
        return 1;
      },
    };
  },
  async 'project-hub'({ actor, actorPage }) {
    const shot = new Uint8Array(150 * 1024).map((_, i) => (i * 17 + 3) & 0xff);
    const ref = await actorPage.app.content.put(shot, { visibility: 'private', mediaType: 'image/png' });
    await accepted(await actor.command('setProject', { name: 'Parser' }));
    await accepted(await actor.command('upsertWidget', {
      id: 'w1',
      title: 'Coverage',
      kind: 'gallery',
      specJson: JSON.stringify({ images: [{ ref, mime: 'image/png', caption: 'coverage map' }] }),
    }));
    const view = async (client: TestClient): Promise<HubView> => {
      const v = await client.readView();
      try {
        return (await deriveHubView(v as unknown as Parameters<typeof deriveHubView>[0])) as HubView;
      } finally {
        v.release?.();
      }
    };
    const widget = (hub: HubView): HubWidget | undefined => (hub.widgets ?? []).find(w => w.id === 'w1');
    type HubState = [string | null, string | null];
    return {
      state: async (client: TestClient): Promise<HubState> => {
        const hub = await view(client);
        return [hub.project?.name ?? null, widget(hub)?.spec?.images?.[0]?.ref?.id ?? null];
      },
      folded: (state: unknown) => {
        const [name, refId] = state as HubState;
        return name === 'Parser' && refId === ref.id;
      },
      open: async (client: TestClient) => (await view(client)).widgets?.length ?? 0,
      interact: async (client: TestClient, page: TestPage) => {
        const imgRef = widget(await view(client))?.spec?.images?.[0]?.ref;
        assert.ok(imgRef);
        return (await page.app.content.get(imgRef)).byteLength;
      },
    };
  },
};

/**
 * Run `row`'s session with Ada acting and Bob visiting. Returns the first stage over its budget
 * (`'background: fetches 5 > 0'`) or null.
 */
async function visit(row: LazyBudgetRow, t: TestContext): Promise<string | null> {
  const runner = SCRIPTS[row.template];
  assert.ok(runner, `a scripted session for ${row.template}`);
  const { definition, imports, topics } = (await import(`../../docs/tutorial/templates/${row.template}/domain.ts`)) as DomainModule;
  const host = pageLogHost();
  try {
    const actorPage = (await host.open({ imports, topics, definition })) as unknown as TestPage;
    const actor = pageClient(actorPage as unknown as Parameters<typeof pageClient>[0], definition as Parameters<typeof pageClient>[1]) as unknown as TestClient;
    let logFetch: ReturnType<typeof countingFetch> | null = null;
    const visitorPage = (await host.open({
      account: 'acct:bob',
      imports,
      topics,
      definition,
      wrapFetch: (f: typeof fetch) => (logFetch = countingFetch(f)),
    })) as unknown as TestPage;
    const visitor = pageClient(visitorPage as unknown as Parameters<typeof pageClient>[0], definition as Parameters<typeof pageClient>[1]) as unknown as TestClient;
    await host.syncAll();
    const counters = lazyCounters(visitorPage.app as unknown as Parameters<typeof lazyCounters>[0], { fetch: logFetch });
    const at: Partial<Record<'start' | LazyStage, CounterSnapshot>> = { start: await counters.measure() };
    const over = async (stage: LazyStage, from: 'start' | LazyStage): Promise<string | null> => {
      at[stage] = await counters.measure();
      const used = spent(at[from] ?? {}, at[stage] ?? {});
      t.diagnostic(`${row.template} ${stage} ${JSON.stringify(used)}`);
      const exceeded = overBudget(used, row[stage]);
      return exceeded && `${stage}: ${exceeded}`;
    };

    const script = await runner({ actor, actorPage });
    await host.syncAll();
    const folded = await script.state(visitor);
    const background = await over('background', 'start');
    if (background) return background;
    assert.deepEqual(folded, await script.state(actor), 'the visitor folds the same state as the actor');
    assert.ok(script.folded(folded), 'the folded state names the actor\'s work');

    assert.ok(await script.open(visitor) > 0, 'the view shows the actor\'s work');
    const open = await over('open', 'background');
    if (open) return open;

    assert.ok(await script.interact(visitor, visitorPage) > 0, 'the visitor\'s action works');
    return await over('interact', 'open');
  } finally {
    await host.close();
  }
}

for (const row of LAZY_BUDGETS.filter(r => r.unit)) {
  test(`lazy conformance: ${row.template}: ${row.session}`, { timeout: 120_000 }, async t => {
    assert.equal(await visit(row, t), null, `${row.template} stays within its budgets`);
  });
}
