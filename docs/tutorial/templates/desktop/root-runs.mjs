// `sudo` and `pkg add` in a terminal: a command that changes the Desktop for everyone runs as root
// once the page's members approved it. The OS counts the votes and holds a run to exactly the command
// that was voted on (@chronolog/wasm-os/root-run); this module only does what a person would otherwise
// type: it shows members the question, and the device that asked runs the command once it passed.
//
// An administrator may change packages without a vote (`tendril os env add` does), so the one who
// asked for packages is offered to install them at once: a page with one member has nobody to ask.

/** @typedef {import('./page.mjs').DesktopSession} Session */
/** @typedef {import('@chronolog/wasm-os/shapes').LogTopicUpdate} LogTopicUpdate */
/**
 * A request as the `sudo` topic answers it.
 * @typedef {object} RootRequest
 * @property {string} id
 * @property {string[]} argv
 * @property {string} cwd
 * @property {'voting' | 'approved' | 'denied' | 'expired'} status
 * @property {number} deadlineMs
 * @property {{ user: string, principal: string, author?: string }} requestedBy
 * @property {Record<string, unknown>} ballots by the voter's principal
 * @property {unknown} executed
 */
/** @typedef {Record<string, { ref?: string } | undefined>} Packages what the OS has installed, by command */
/** @typedef {{ text: string, onClick: () => unknown }} Choice */
/** @typedef {{ dismiss(): void }} Notice */
/** @typedef {(message: string, options: { tone?: string, actions?: Choice[], duration?: number }) => Notice} Notify */

/** The packages a request installs or removes, or null when it is another command. @param {readonly string[]} argv */
export function packageChanges(argv) {
  if (argv[0] !== 'chronolog' || argv[1] !== 'pkg' || argv.length < 4) return null;
  const args = argv.slice(3);
  if (argv[2] === 'remove') return args.map(name => ({ name, ref: null }));
  if (argv[2] !== 'install') return null;
  const installs = args.map(arg => /^([^=]+)=(cas:sha256-[0-9a-f]{64})$/u.exec(arg)).flatMap(m => m ? [{ name: m[1], ref: m[2] }] : []);
  return installs.length === args.length ? installs : null;
}

/** What a request does, in words. @param {readonly string[]} argv */
export function requestText(argv) {
  const changes = packageChanges(argv);
  if (!changes) return `run \`${argv.join(' ')}\` as root`;
  const shown = changes.slice(0, 4).map(c => c.name).join(', ') + (changes.length > 4 ? ` and ${changes.length - 4} more` : '');
  return `${argv[2]} ${shown}`;
}

/**
 * @param {object} options
 * @param {(id: string) => Promise<RootRequest | null>} options.read the request as of now (an old one is `expired`)
 * @param {(id: string) => Promise<{ outcome: string, code: string | null }>} options.run the approved command, once
 * @param {(id: string, approve: boolean) => Promise<unknown>} options.vote
 * @param {(updates: { command: 'installPackage' | 'removePackage', input: { name: string, ref?: string } }[]) => Promise<unknown>} options.change an administrator's own change
 * @param {Notify} options.notify
 * @param {() => { principals: readonly (string | null | undefined)[], device: string, administrator: boolean }} options.me
 * @param {(code: string) => string} [options.explain]
 * @param {() => number} [options.now]
 */
export function followRootRequests({ read, run, vote, change, notify, me, explain = code => code, now = () => Date.now() }) {
  /** @type {Map<string, Notice>} */
  const asking = new Map();
  /** Requests that need nothing more from this device, and those being read. @type {Set<string>} */
  const settled = new Set(), reading = new Set();
  const attempt = (/** @type {string} */ what, /** @type {() => Promise<unknown>} */ act) => act().catch(error =>
    notify(`${what} did not work: ${explain(String(/** @type {Error | undefined} */ (error)?.message ?? error))}`, { tone: 'danger' }));
  const done = (/** @type {RootRequest} */ request, /** @type {Packages} */ packages) => Boolean(request.executed)
    || (packageChanges(request.argv)?.every(c => c.ref === null ? !packages[c.name] : packages[c.name]?.ref === c.ref) ?? false);

  /** The question this device's person is asked while members vote, if any. @param {RootRequest} request */
  function question({ id, argv, requestedBy, ballots, deadlineMs }) {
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

  /** @param {RootRequest} listed @param {Packages} packages */
  async function follow(listed, packages) {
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

  return async (/** @type {readonly RootRequest[]} */ requests, /** @type {Packages} */ packages) => {
    await Promise.all(requests.filter(({ id }) => !settled.has(id) && !reading.has(id)).map(async request => {
      reading.add(request.id);
      try { await follow(request, packages); } finally { reading.delete(request.id); }
    }));
  };
}

/**
 * The Desktop's root requests: `update(requests, packages)` with every snapshot.
 * @param {{ session: Session, os: ReturnType<typeof import('@tendriller/core/os-bridge').createOsBridge>, domain: string, osTopic: string,
 *   me: () => { principals: readonly (string | null | undefined)[], administrator: boolean } }} options
 */
export function desktopRootRuns({ session, os, domain, osTopic, me }) {
  /** @type {Promise<ReturnType<typeof followRootRequests>> | null} */
  let loading = null;
  const query = async (/** @type {string} */ topic, /** @type {unknown} */ input) => {
    const view = await session.readView();
    try { return await view.query(topic, input); } finally { await view.release?.(); }
  };
  // The one who submits a run shows its result to the others (`attest`), as the terminal does
  const submit = (/** @type {Parameters<Session['submit']>[0]} */ submission) => session.submit({ ...submission, attest: true });
  const load = () => (loading ??= Promise.all([import('@chronolog/wasm-os/root-run'), import('./desktop-design.mjs'), import('./friendly-failures.mjs')])
    .then(([{ runApproved }, { toast }, { friendlyError }]) => followRootRequests({
      me: () => ({ ...me(), device: /** @type {{ id?: string }} */ (session).id ?? session.publicKeyHex }),
      notify: toast,
      explain: code => { const plain = friendlyError(code); return plain ? `${plain.title} ${plain.next}` : code; },
      read: async id => /** @type {RootRequest | null} */ (await query('sudo', { query: 'get', arguments: { id, nowMs: Date.now() } })),
      run: id => runApproved({ query, submit, sync: () => session.sync() }, { id, name: osTopic.slice('os/'.length), domain, sudo: 'sudo' }),
      // Through the shell, which gives a member without an OS account yet one in the same write
      vote: async (id, approve) => {
        const done = await os.run(`sudo --vote '${id}' ${approve ? 'yes' : 'no'}`);
        if (!done.ok) throw new Error(done.stderr.trim() || done.reason || 'refused');
      },
      change: async updates => {
        const refs = updates.flatMap(u => u.input.ref ? [u.input.ref.slice('cas:sha256-'.length)] : []);
        const op = await submit({ domain, operationId: `packages.${crypto.randomUUID()}`, ...(refs.length ? { content: refs } : {}),
          updates: updates.map(u => /** @type {LogTopicUpdate} */ ({ topic: osTopic, ...u })) });
        const settled = await op.materialized();
        if (settled.outcome !== 'accepted') throw new Error(settled.rejectionCode ?? 'refused');
      },
    })));
  return { update: async (/** @type {readonly RootRequest[]} */ requests, /** @type {Packages} */ packages) => (await load())(requests, packages) };
}
