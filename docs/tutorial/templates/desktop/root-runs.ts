// `sudo` in a terminal, and a `pkg add` or `pkg remove` that its member may not do alone: the command runs
// as root once the page's members approved it. A member installs under a free name without any of this, and
// may change what they installed. What needs a vote is a name that the image has or somebody else installed.
// The OS counts the votes and holds a run to exactly the command that was voted on
// (@chronolog/wasm-os/root-run); this module only does what a person would otherwise type: it shows members
// the question, and the device that asked runs the command once it passed.
//
// An administrator needs no vote for packages. Where one asked all the same (`sudo pkg …`), they are offered
// to do it at once: a page with one member has nobody to ask.

import type { LogTopicUpdate } from '@chronolog/wasm-os/shapes';
import type { createOsBridge } from '@tendriller/core/os-bridge';
import type { DesktopSession as Session } from './page.ts';

export type { Session, LogTopicUpdate };

/** A request as the `sudo` topic answers it. */
export interface RootRequest {
  id: string;
  argv: string[];
  cwd: string;
  status: 'voting' | 'approved' | 'denied' | 'expired';
  deadlineMs: number;
  requestedBy: { user: string; principal: string; author?: string };
  /** By the voter's principal. */
  ballots: Record<string, unknown>;
  executed: unknown;
}

/** What the OS has installed, by command. */
export type Packages = Record<string, { ref?: string } | undefined>;
export interface Choice {
  text: string;
  onClick: () => unknown;
}
export interface Notice {
  dismiss(): void;
}
export type Notify = (message: string, options: { tone?: string; actions?: Choice[]; duration?: number }) => Notice;

/** The packages a request installs or removes, or null when it is another command. */
export function packageChanges(argv: readonly string[]) {
  if (argv[0] !== 'chronolog' || argv[1] !== 'pkg' || argv.length < 4) return null;
  const args = argv.slice(3);
  if (argv[2] === 'remove') return args.map(name => ({ name, ref: null }));
  if (argv[2] !== 'install') return null;
  const installs = args.map(arg => /^([^=]+)=(cas:sha256-[0-9a-f]{64})$/u.exec(arg)).flatMap(m => m?.[1] && m[2] ? [{ name: m[1], ref: m[2] }] : []);
  return installs.length === args.length ? installs : null;
}

/** What a request does, in words. */
export function requestText(argv: readonly string[]) {
  const changes = packageChanges(argv);
  if (!changes) return `run \`${argv.join(' ')}\` as root`;
  const shown = changes.slice(0, 4).map(c => c.name).join(', ') + (changes.length > 4 ? ` and ${changes.length - 4} more` : '');
  return `${argv[2]} ${shown}`;
}

export interface FollowRootRequestsOptions {
  /** The request as of now (an old one is `expired`). */
  read: (id: string) => Promise<RootRequest | null>;
  /** The approved command, once. */
  run: (id: string) => Promise<{ outcome: string; code: string | null }>;
  vote: (id: string, approve: boolean) => Promise<unknown>;
  /** An administrator's own change. */
  change: (updates: { command: 'installPackage' | 'removePackage'; input: { name: string; ref?: string } }[]) => Promise<unknown>;
  notify: Notify;
  me: () => { principals: readonly (string | null | undefined)[]; device: string; administrator: boolean };
  explain?: (code: string) => string;
  now?: () => number;
}

export function followRootRequests({ read, run, vote, change, notify, me, explain = code => code, now = () => Date.now() }: FollowRootRequestsOptions) {
  const asking = new Map<string, Notice>();
  /** Requests that need nothing more from this device, and those being read. */
  const settled = new Set<string>(), reading = new Set<string>();
  const attempt = (what: string, act: () => Promise<unknown>) => act().catch(error =>
    notify(`${what} did not work: ${explain(String(error instanceof Error ? error.message : error))}`, { tone: 'danger' }));
  const done = (request: RootRequest, packages: Packages) => Boolean(request.executed)
    || (packageChanges(request.argv)?.every(c => c.ref === null ? !packages[c.name] : packages[c.name]?.ref === c.ref) ?? false);

  /** The question this device's person is asked while members vote, if any. */
  function question({ id, argv, requestedBy, ballots, deadlineMs }: RootRequest) {
    const { principals, device, administrator } = me();
    const text = requestText(argv), duration = Math.max(1000, deadlineMs - now());
    const changes = packageChanges(argv);
    if (requestedBy.author !== device) {
      if (principals.some(p => p && Object.hasOwn(ballots, p))) return null;
      return notify(`${requestedBy.user} asks to ${text}, for everyone on this page.`, { duration, actions: [
        { text: 'Approve', onClick: () => attempt('Your vote', () => vote(id, true)) },
        { text: 'Refuse', onClick: () => attempt('Your vote', () => vote(id, false)) },
      ] });
    }
    if (!administrator || !changes) return null;
    return notify(`Waiting for another member to approve: ${text}. You are an administrator, so you can do it now.`, { duration, actions: [
      { text: argv[2] === 'remove' ? 'Remove now' : 'Install now', onClick: () => attempt(`Your request to ${text}`, () => change(changes.map(({ name, ref }) => ref === null
        ? { command: 'removePackage', input: { name } } : { command: 'installPackage', input: { name, ref } }))) },
    ] });
  }

  async function follow(listed: RootRequest, packages: Packages) {
    const { id, argv } = listed, shown = asking.get(id), over = done(listed, packages);
    if (shown && listed.status === 'voting' && !over) return;
    const request = over ? null : await read(id);
    if (request?.status === 'voting') {
      const notice = question(request);
      if (notice) asking.set(id, notice);
      return;
    }
    settled.add(id);
    shown?.dismiss();
    asking.delete(id);
    if (request?.status !== 'approved' || request.requestedBy.author !== me().device) return;
    const text = requestText(argv);
    await attempt(`Your request to ${text}`, async () => {
      const { outcome, code } = await run(id);
      if (outcome !== 'accepted') throw new Error(code ?? outcome);
      notify(`Approved: ${text}.`, { tone: 'ok' });
    });
  }

  return async (requests: readonly RootRequest[], packages: Packages) => {
    await Promise.all(requests.filter(({ id }) => !settled.has(id) && !reading.has(id)).map(async request => {
      reading.add(request.id);
      try { await follow(request, packages); } finally { reading.delete(request.id); }
    }));
  };
}

export interface DesktopRootRunsOptions {
  session: Session;
  os: ReturnType<typeof createOsBridge>;
  domain: string;
  osTopic: string;
  me: () => { principals: readonly (string | null | undefined)[]; administrator: boolean };
}

/** The Desktop's root requests: `update(requests, packages)` with every snapshot. */
export function desktopRootRuns({ session, os, domain, osTopic, me }: DesktopRootRunsOptions) {
  let loading: Promise<ReturnType<typeof followRootRequests>> | null = null;
  const query = async (topic: string, input: unknown) => {
    const view = await session.readView();
    try { return await view.query(topic, input); } finally { await view.release?.(); }
  };
  // The one who submits a run shows its result to the others (`attest`), as the terminal does
  const submit = (submission: Parameters<Session['submit']>[0]) => session.submit({ ...submission, attest: true });
  const load = () => (loading ??= Promise.all([import('@chronolog/wasm-os/root-run'), import('./desktop-design.ts'), import('./friendly-failures.ts')])
    .then(([{ runApproved }, { toast }, { friendlyError }]) => followRootRequests({
      me: () => ({ ...me(), device: (session as { id?: string }).id ?? session.publicKeyHex }),
      notify: toast,
      explain: code => { const plain = friendlyError(code); return plain ? `${plain.title} ${plain.next}` : code; },
      read: async id => await query('sudo', { query: 'get', arguments: { id, nowMs: Date.now() } }) as RootRequest | null,
      run: id => runApproved({ query, submit, sync: () => session.sync() }, { id, name: osTopic.slice('os/'.length), domain, sudo: 'sudo' }),
      // Through the shell, which gives a member without an OS account yet one in the same write
      vote: async (id, approve) => {
        const done = await os.run(`sudo --vote '${id}' ${approve ? 'yes' : 'no'}`);
        if (!done.ok) throw new Error(done.stderr.trim() || done.reason || 'refused');
      },
      change: async updates => {
        const refs = updates.flatMap(u => u.input.ref ? [u.input.ref.slice('cas:sha256-'.length)] : []);
        const op = await submit({ domain, operationId: `packages.${crypto.randomUUID()}`, ...(refs.length ? { content: refs } : {}),
          updates: updates.map(u => ({ topic: osTopic, ...u }) as LogTopicUpdate) });
        const settled = await op.materialized();
        if (settled.outcome !== 'accepted') throw new Error(settled.rejectionCode ?? 'refused');
      },
    })));
  return { update: async (requests: readonly RootRequest[], packages: Packages) => (await load())(requests, packages) };
}
