// What a page's Chronolog OS has installed, and changing it in one step: find, add, remove or apply
// `chronolog.env.json`. One implementation for the CLI (`tendril os env`), the local MCP server and the
// hosted one (`page_env`); each brings Chronolog OS itself as a `PageEnvKit`.
//
// A change is one fact (`applyEnv`, checked against the revision it was planned on), which only an
// administrator may write. A page's members can approve one instead: `pkg add` in the terminal.
import { findOsTopic, readVfsBinary, resolveSandboxDomain } from './sandbox-tools.ts';
import type {
  EnvLock,
  EnvManifest,
  EnvPackage,
  InstalledPackage,
  OsEnvironment,
  OsPackage,
  OsPolicy,
  PageEnvKit,
  PageEnvRequest,
  PageEnvResult,
  SandboxWriter,
} from './sandbox-tools-types.d.mts';

const REF = /^cas:sha256-[0-9a-f]{64}$/u;
const NAME = /^[A-Za-z0-9._+-]{1,64}$/u;
/** In `requiredBy`: somebody asked for the package itself. */
const ASKED = '*';
/** Another writer's change between plan and write: plan again, this often. */
const MAX_ATTEMPTS = 3;

const fail = (code: string, message: string): Error & { code: string } => Object.assign(new Error(message), { code });

/** The sections of a Wasm module. */
function* wasmSections(bytes: Uint8Array): Generator<{ id: number; start: number; body: number; end: number }> {
  const invalid = () => fail('wasm_invalid', 'Not a WebAssembly program.');
  if (bytes.length < 8 || bytes[0] !== 0x00 || bytes[1] !== 0x61 || bytes[2] !== 0x73 || bytes[3] !== 0x6d) throw invalid();
  for (let at = 8; at < bytes.length;) {
    const start = at;
    const id = bytes[at++];
    if (id === undefined) throw invalid();
    const [size, body] = leb(bytes, at);
    at = body + size;
    if (at > bytes.length) throw invalid();
    yield { id, start, body, end: at };
  }
}

/** An unsigned LEB128 number and where it ends. */
function leb(bytes: Uint8Array, at: number): [number, number] {
  let value = 0;
  for (let shift = 0; shift < 35 && at < bytes.length; shift += 7) {
    const byte = bytes[at++];
    if (byte === undefined) break;
    value += (byte & 0x7f) * 2 ** shift;
    if (byte < 0x80) return [value, at];
  }
  throw fail('wasm_invalid', 'Not a WebAssembly program.');
}

/**
 * A program as the OS runs it: without its debug sections, and refused when the runtime would not
 * start it (its own admission check, so what it may import is written down once, there).
 */
async function wasiProgram(bytes: Uint8Array, name: string): Promise<Uint8Array> {
  const kept = [bytes.subarray(0, 8)];
  const exported = new Set<string>();
  for (const { id, start, body, end } of wasmSections(bytes)) {
    if (id !== 0) kept.push(bytes.subarray(start, end));
    if (id !== 7) continue;
    let [count, at] = leb(bytes, body);
    for (; count > 0; count--) {
      const [length, text] = leb(bytes, at);
      exported.add(new TextDecoder().decode(bytes.subarray(text, text + length)));
      at = leb(bytes, text + length + 1)[1];
    }
  }
  if (!exported.has('_start') || !exported.has('memory')) {
    throw fail('wasi_program_required', `${name} is no WASI command: it must export _start and memory. Build it for wasm32-wasip1 as a program, not a library.`);
  }
  const program = new Uint8Array(kept.reduce((n, part) => n + part.length, 0));
  let offset = 0;
  for (const part of kept) { program.set(part, offset); offset += part.length; }
  const { instrumentWasmModule } = await import('@chronolog/peer-session/kernel');
  try {
    instrumentWasmModule(program, { allowWasiImports: true, allowProcImports: true, memoryMaxBytes: 1 << 30 });
  } catch (error) {
    throw fail('wasi_program_refused', `Chronolog OS cannot run ${name}: ${(error as Error).message}`);
  }
  return program;
}

/** `name=spec` or `spec`. (`pypi:rich==14.0` names nothing: a name has no colon.) */
function namedSpec(text: string): { name: string | null; spec: string } {
  const match = /^([A-Za-z0-9._+-]{1,64})=([^=].*)$/su.exec(text);
  return match && match[1] !== undefined && match[2] !== undefined ? { name: match[1], spec: match[2] } : { name: null, spec: text };
}

/** Its format says so; `diffEnv` checks the rest. */
const isLock = (value: EnvLock | EnvManifest): value is EnvLock => value.format === 'chronolog-env-lock/v1';

const baseName = (path: string): string => (path.split('/').pop() ?? '').replace(/\.wasm$/u, '');

/**
 * The library paths an OS gives every program, for the packages it is to have: those it has now and
 * those the lock adds, less the ones whose package goes.
 */
function libraryEnv(
  before: OsPolicy['env'] = {},
  added: OsPolicy['env'] = {},
  stays: (mount: string) => boolean,
  replaced: ReadonlySet<string>,
): Record<string, string> {
  const mountOf = (path: string): string => path.split('/')[2] ?? '';
  const keep = (path: string): boolean => stays(mountOf(path)) && !replaced.has(mountOf(path));
  const python = [...new Set([
    ...(before.CHRONOLOG_PYTHON_LIBDIRS ?? '').split(':').filter(path => path && keep(path)),
    ...(added.CHRONOLOG_PYTHON_LIBDIRS ?? '').split(':').filter(Boolean),
  ])].sort().join(':');
  const modules = (json: string | undefined): [string, string][] =>
    Object.entries(JSON.parse(json || '{}') as Record<string, string>);
  const js = Object.fromEntries([...modules(before.CHRONOLOG_JS_MODULES).filter(([, path]) => keep(path)), ...modules(added.CHRONOLOG_JS_MODULES)]);
  const { CHRONOLOG_PYTHON_LIBDIRS: _python, CHRONOLOG_JS_MODULES: _js, ...rest } = { ...before, ...added };
  return { ...rest, ...(python ? { CHRONOLOG_PYTHON_LIBDIRS: python } : {}), ...(Object.keys(js).length ? { CHRONOLOG_JS_MODULES: JSON.stringify(js) } : {}) };
}

/** The names a removal takes: an installed name, or every command a package's spec installed. */
async function removedNames(wanted: readonly string[], installed: Readonly<Record<string, unknown>>, kit: PageEnvKit): Promise<Set<string>> {
  const names = new Set<string>();
  for (const text of wanted) {
    const attr = /^nixpkgs[:#](.+)$/u.exec(text)?.[1] ?? (text.includes(':') ? null : text);
    const commands = attr === null ? [] : (await kit.catalogue()).packages.find(p => p.attr === attr)?.commands.map(c => c.name) ?? [];
    const library = /^(?:pypi|npm):@?([^@=<>~!\s]+)/u.exec(text)?.[1]?.replaceAll('/', '-');
    const own = [text, text.replace(/^[a-z-]+:/u, ''), ...(library ? [library] : []), ...commands].filter(name => Object.hasOwn(installed, name));
    if (!own.length) throw fail('env_not_installed', `${text} is not installed on this page. Installed: ${Object.keys(installed).sort().join(', ') || 'nothing beyond the OS image'}.`);
    for (const name of own) names.add(name);
  }
  return names;
}

/**
 * A program the caller brings: `page:/shared/tool.wasm` from the page's drive, `cas:sha256-…` as it
 * is, or one built on the caller's machine. Null for a package to resolve.
 */
async function ownProgram(
  session: SandboxWriter,
  kit: PageEnvKit,
  { name, spec }: { name: string | null; spec: string },
  { domain, preview }: { domain: string; preview: boolean },
): Promise<[string, EnvPackage] | null> {
  const nameless = () => fail('env_name_required', `Say what to call it: add mytool=${spec}`);
  if (REF.test(spec)) {
    if (!name) throw nameless();
    return [name, { ref: spec }];
  }
  const own = spec.startsWith('page:')
    ? { name: name ?? baseName(spec), bytes: await readVfsBinary(session, 'vfs', spec.slice('page:'.length)) }
    : await kit.program?.(spec, name);
  if (!own) return null;
  if (!NAME.test(own.name)) throw nameless();
  const program = await wasiProgram(own.bytes, spec);
  if (!preview) return [own.name, { ref: await putProgram(session, program, domain), source: spec }];
  const digest = new Uint8Array(await crypto.subtle.digest('SHA-256', new Uint8Array(program)));
  return [own.name, { ref: `cas:sha256-${Array.from(digest, b => b.toString(16).padStart(2, '0')).join('')}`, source: spec }];
}

/** Store a program with the page. */
async function putProgram(session: SandboxWriter, program: Uint8Array, domain: string): Promise<string> {
  const settings = (session as { genesis?: { settings?: Readonly<Record<string, { readonly readers?: unknown }>> } }).genesis?.settings;
  const readers = settings?.[domain]?.readers ?? settings?.['/']?.readers;
  const visibility = readers === undefined || readers === 'public' ? 'public' as const : undefined;
  const stored = await session.content?.put(program, {
    domain,
    deduplicate: true,
    mediaType: 'application/wasm',
    ...(visibility ? { visibility } : {}),
  });
  const ref = typeof stored === 'string' ? stored : stored?.ref ?? (stored?.hash ? `cas:sha256-${stored.hash}` : '');
  // An encrypted page keeps content by a key's reference, not by hash: a package cannot name it
  if (!REF.test(ref)) throw fail('content_unsupported', 'This page encrypts its content, so an own program cannot be installed here. Packages of the catalogue can: add nixpkgs:<name>.');
  return ref;
}

async function readEnvironment(session: SandboxWriter, topic: string): Promise<Required<OsEnvironment>> {
  const state = (await session.query(topic, { query: 'environment', arguments: {} }).catch(() => null)) as OsEnvironment | null;
  if (!Number.isSafeInteger(state?.envRevision)) {
    throw fail('os_unavailable', `This page has no Chronolog OS at ${topic}. Name another with topic, or open the page's Desktop once to upgrade it.`);
  }
  return { packages: state?.packages ?? {}, policy: state?.policy ?? {}, envRevision: state!.envRevision! };
}

async function describePackages(packages: readonly (readonly [string, EnvPackage])[], kit: PageEnvKit): Promise<InstalledPackage[]> {
  // The page keeps refs. The catalogue says which package a ref came from; without it, names do
  const { packages: known } = await kit.catalogue().catch(() => ({ packages: [] }));
  const from = new Map(known.flatMap(p => p.commands.map(c => [c.ref, { spec: `nixpkgs:${p.attr}`, version: p.version, ...kit.unavailable(p.imports) }] as const)));
  return packages.map(([name, { ref, source, version, description, requiredBy }]) => ({
    name,
    ref,
    ...(source ? { spec: source } : {}),
    ...(version ? { version } : {}),
    ...from.get(ref),
    ...(description ? { description } : {}),
    ...(requiredBy && !requiredBy.includes(ASKED) ? { requiredBy } : {}),
  }));
}

/**
 * The request to run the change as root that the page's members approved (`pkg add` in the terminal asks).
 * Returns the newest one still to run or to decide.
 */
async function askedFor(
  session: SandboxWriter,
  { packages, remove }: { packages: Readonly<Record<string, { ref: string }>>; remove: readonly string[] },
): Promise<{ id: string; status: string; yes: number; quorum: number } | null> {
  const recent = (await session.query('sudo', { query: 'recent', arguments: { nowMs: Date.now() } }).catch(() => null)) as
    | { id: string; argv: string[]; status: string; executed: unknown; timeMs: number; yes: number; quorum: number }[]
    | null;
  const wanted = JSON.stringify(remove.length ? [...remove].sort() : Object.entries(packages).map(([name, { ref }]) => `${name}=${ref}`).sort());
  return (recent ?? [])
    .filter(({ argv, status, executed }) => !executed && (status === 'approved' || status === 'voting') &&
      argv.slice(0, 3).join(' ') === `chronolog pkg ${remove.length ? 'remove' : 'install'}` && JSON.stringify(argv.slice(3).sort()) === wanted)
    .sort((a, b) => Number(b.status === 'approved') - Number(a.status === 'approved') || b.timeMs - a.timeMs)[0] ?? null;
}

/**
 * Read or change what a page's OS has installed. Without a change it answers what is installed; with
 * `search`, what could be. A change applies at once (`preview: true` only plans it), in one write.
 */
export async function pageEnv(
  session: SandboxWriter,
  kit: PageEnvKit,
  { add = [], remove = [], manifest = null, prune = false, search = null, preview = false, topic = null, domain = null, operationId = null }: PageEnvRequest = {},
): Promise<PageEnvResult> {
  if (search !== null) {
    const found = await kit.search(search);
    return { found, ...(found.length ? {} : { next: 'Nothing converted matches. PyPI and npm packages install without being listed: add pypi:<name> or npm:<name>.' }) };
  }
  const osTopic = (await findOsTopic(session, topic)) || 'os/desktop';
  if (!add.length && !remove.length && manifest === null) {
    const { packages, policy, envRevision } = await readEnvironment(session, osTopic);
    return {
      topic: osTopic,
      revision: envRevision,
      policy,
      packages: await describePackages(Object.entries(packages).sort(([a], [b]) => (a < b ? -1 : 1)), kit),
    };
  }
  if (manifest !== null && (add.length || remove.length)) throw fail('invalid_arguments', 'Pass either a manifest, or packages to add and remove.');
  if (prune && manifest === null) throw fail('invalid_arguments', 'prune goes with a manifest; name what to remove instead.');
  const resolvedDomain = resolveSandboxDomain(session, domain, osTopic);

  let current = await readEnvironment(session, osTopic);
  let lock: EnvLock & Pick<EnvManifest, 'requiredBy'>;
  if (manifest !== null) {
    if (isLock(manifest)) lock = manifest;
    else if (manifest.format === 'chronolog-env/v1') lock = await kit.lockManifest(manifest);
    else throw fail('invalid_manifest', 'Expected a chronolog.env.json ({ "format": "chronolog-env/v1", "packages": { … } }) or its lock.');
  } else {
    const specs: string[] = [];
    const own: { spec: string; program: [string, EnvPackage] }[] = [];
    for (const item of add.map(namedSpec)) {
      const program = await ownProgram(session, kit, item, { domain: resolvedDomain, preview });
      if (program) own.push({ spec: item.spec, program });
      else if (item.name) throw fail('invalid_arguments', `A package keeps the names of its own commands: add ${item.spec}`);
      else specs.push(item.spec);
    }
    const locked = specs.length ? await kit.lockSpecs(specs, current) : ({ format: 'chronolog-env-lock/v1', packages: {} } as EnvLock);
    const packages = { ...locked.packages };
    for (const { spec, program: [name, entry] } of own) {
      const existing = packages[name];
      if (existing !== undefined && existing.ref !== entry.ref) {
        throw fail('env_name_taken', `Two of these are called ${name}; name one yourself: add other=${spec}`);
      }
      packages[name] = entry;
    }
    lock = { ...locked, packages };
  }

  const id = operationId || `env.${crypto.randomUUID()}`;
  let provided = false;
  for (let attempt = 1; ; attempt++) {
    const named = remove.length ? await removedNames(remove, current.packages, kit) : new Set<string>();
    const { policy: asked, mergePolicy, requiredBy: needs = {}, ...settings } = lock;
    const desired: Record<string, EnvPackage> = prune ? { ...lock.packages } : { ...current.packages };
    if (!prune) {
      // Why the page has a package adds up: what one of its packages came with, another may need too
      const why = { ...needs, ...Object.fromEntries(Object.entries(lock.packages).map(([name, item]) => [name, item.requiredBy])) };
      for (const [name, by] of Object.entries(why)) {
        const item = lock.packages[name] ?? desired[name];
        if (!item) continue;
        const { requiredBy: _, ...rest } = item;
        const existing = current.packages[name];
        const requiredBy = existing !== undefined ? kit.joinRequiredBy(existing.requiredBy, by) : by;
        desired[name] = { ...rest, ...(requiredBy ? { requiredBy } : {}) };
      }
    }
    const removal = kit.planRemoval(desired, [...named].filter(name => !Object.hasOwn(lock.packages, name)));
    const refusal = kit.removalRefusal(removal);
    if (refusal) throw fail('env_package_needed', `${refusal}.`);
    for (const name of removal.remove) delete desired[name];
    const replaces = asked !== undefined && mergePolicy !== true;
    const env = libraryEnv(
      replaces && prune ? {} : replaces ? libraryOnly(current.policy.env) : current.policy.env,
      asked?.env,
      name => Object.hasOwn(desired, name),
      new Set(Object.keys(lock.packages).filter(name => current.packages[name]?.ref !== lock.packages[name]?.ref)),
    );
    const { env: _env, ...grants } = replaces ? asked : { ...current.policy, ...asked };
    const policy = { ...grants, ...(Object.keys(env).length ? { env } : {}) };
    const diff = await kit.diffEnv(
      { query: (at, input) => session.query(at, input) },
      { lock: { ...settings, packages: desired, ...(same(policy, current.policy) ? {} : { policy }) }, osName: osTopic.slice('os/'.length), prune: true },
    );
    // The rest of what is written about packages is only why they are there
    const fresh = Object.keys(diff.packages).filter(name => {
      const target = desired[name];
      return target !== undefined && current.packages[name]?.ref !== target.ref;
    }).sort();
    const kept = Object.keys(diff.packages).filter(name => !fresh.includes(name) && isAsked(desired[name]) && !isAsked(current.packages[name])).sort();
    const note = [
      kit.removalNote(removal),
      kept.length ? `${kept.join(', ')} ${kept.length > 1 ? 'were' : 'was'} here already, and now ${kept.length > 1 ? 'stay' : 'stays'} until removed by name` : null,
    ].filter(Boolean).join('. ');
    const freshEntries = fresh.flatMap(name => {
      const entry = desired[name];
      return entry !== undefined ? [[name, entry] as const] : [];
    });
    const change = {
      topic: osTopic,
      changed: diff.changed,
      preview,
      installed: await describePackages(freshEntries, kit),
      removed: diff.remove,
      ...(note ? { note } : {}),
      writes: diff.updates.map(update => `${update.topic}:${update.command}`),
    };
    if (!diff.changed || preview) return change;

    const installs = freshEntries.map(([, entry]) => entry);
    const refs = [...new Set(installs.map(item => item.ref))];
    // The host may hold the catalogue: name those by ref alone, and send them only when it does not
    const sent = provided ? refs : [...new Set(installs.filter(item => !item.catalogue).map(item => item.ref))];
    if (sent.length) await kit.provide?.(sent);
    const attemptId = attempt === 1 ? id : `${id}.${attempt}`;
    const op = await session.submit({
      domain: resolvedDomain,
      operationId: attemptId,
      updates: diff.updates,
      content: sent.map(ref => ref.slice('cas:sha256-'.length)),
    });
    let done = await op.materialized();
    if (done.outcome === 'accepted') {
      // The host has answered once this syncs: it refuses packages it does not hold
      await session.sync?.();
      done = await op.materialized();
    }
    if (done.outcome === 'accepted') return { ...change, operationId: attemptId };

    const code = done.rejectionCode ?? 'refused';
    if (code === 'os:admin_only') {
      const askedPackages: Record<string, { ref: string }> = {};
      for (const name of fresh) {
        const entry = diff.packages[name];
        if (entry !== undefined) askedPackages[name] = entry;
      }
      return await runAsked(session, kit, {
        change,
        diff: { packages: askedPackages, remove: diff.remove },
        domain: resolvedDomain,
        onlyPackages: diff.updates.length === 1 && same(policy, current.policy),
      });
    }
    if (code === 'CONTENT_UNAVAILABLE' && !provided && kit.provide) provided = true;
    else if (!/^os:stale_/u.test(code) || attempt >= MAX_ATTEMPTS) {
      throw fail(
        code,
        code === 'CONTENT_UNAVAILABLE'
          ? "This page's host does not hold these packages yet. From a terminal, `tendril os env add` sends them."
          : `The page refused the change: ${code}.`,
      );
    }
    await session.sync?.();
    current = await readEnvironment(session, osTopic);
  }
}

const isAsked = (item: OsPackage | undefined): boolean => item?.requiredBy?.includes(ASKED) ?? true;
const same = (a: unknown, b: unknown): boolean => stable(a) === stable(b);
const stable = (value: unknown): string => JSON.stringify(value, (_key, v: unknown) => (
  v && typeof v === 'object' && !Array.isArray(v)
    ? Object.fromEntries(Object.entries(v).sort(([a], [b]) => (a < b ? -1 : 1)))
    : v
));
const libraryOnly = (env: OsPolicy['env'] = {}): Record<string, string> =>
  Object.fromEntries(Object.entries(env).filter(([key]) => key === 'CHRONOLOG_PYTHON_LIBDIRS' || key === 'CHRONOLOG_JS_MODULES'));

/** The change of someone who is no administrator: run it when the page's members approved it, else say how to ask. */
async function runAsked(
  session: SandboxWriter,
  kit: PageEnvKit,
  {
    change,
    diff,
    domain,
    onlyPackages,
  }: {
    change: { topic: string; changed: boolean; preview: boolean; installed: readonly InstalledPackage[]; removed: readonly string[]; writes: readonly string[] };
    diff: { packages: Readonly<Record<string, { ref: string }>>; remove: readonly string[] };
    domain: string;
    onlyPackages: boolean;
  },
): Promise<PageEnvResult> {
  const specs = [...new Set(change.installed.map(item => item.spec))];
  const votable = onlyPackages && (diff.remove.length > 0) !== (specs.length > 0) && specs.every(spec => spec?.startsWith('nixpkgs:'));
  if (!votable) {
    throw fail('os:admin_only', "Only an administrator of this page may change its environment like this. Its members can approve packages of the catalogue by vote: run `pkg add <name>` in the page's terminal.");
  }
  const command = diff.remove.length ? `pkg remove ${diff.remove.join(' ')}` : `pkg add ${specs.map(spec => spec?.slice('nixpkgs:'.length)).join(' ')}`;
  const asked = await askedFor(session, diff);
  if (asked?.status === 'approved' && kit.runApproved) {
    const { outcome, code } = await kit.runApproved({ id: asked.id, name: change.topic.slice('os/'.length), domain });
    if (outcome === 'accepted') return { ...change, approvedBy: asked.id };
    throw fail(code ?? 'refused', `The members approved it, but the page refused the run (${code ?? outcome}): only the one who asked may run it. Ask yourself with \`${command}\` in the page's terminal.`);
  }
  if (asked) throw fail('os:vote_pending', `The members are still voting on it (${asked.yes} of ${asked.quorum}): they answer with \`sudo --vote ${asked.id} yes\` in the page's terminal. Then do this again.`);
  throw fail('os:admin_only', `Only an administrator installs directly. Ask the page's members: run \`${command}\` in its terminal, and do this again once they approved it.`);
}
