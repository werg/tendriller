// Agent-first page data. `tendril page init <slug>` opens the page's log as this agent before any
// browser exists: the agent creates the log (its app topics bound to their pinned modules, the
// app's domain encrypted under a key group unless the page is public), holds the page's keys, and
// gives the owner's account the owner role once someone claims the page. A browser-first page
// (`browserFirst: true`) leaves the log to the owner's first browser.
import { accessOf, ownerGrantOf, setAccess, setOwnerGrant } from '@tendriller/core/log-admission';
import { initialReleaseBindings } from '@tendriller/core/private-publication';
import { openNativePage } from '../native-page.ts';
import type { PageContext } from '../local.ts';
import type { provisionDeclarativeSandbox } from './wasm-os-setup.ts';

// A phase of this work, for the bench's trace (scripts/bench/trace-preload.mjs): `run()` as it is
// when no tracer is installed (every normal run, browsers included), else timed and nested by it.
const traceSpan = <T>(name: string, run: () => T): T => {
  const tracer = (globalThis as unknown as Record<symbol, { span<R>(name: string, run: () => R): R } | undefined>)[Symbol.for('tendriller.trace')];
  return tracer ? tracer.span(name, run) : run();
};

// Log roles for the owner grant (the devices view's words: admin, writer, reader)
const OWNER_GRANT_ROLES: Readonly<Record<string, 'owner' | 'writer' | 'reader'>> = {
  admin: 'owner',
  administrator: 'owner',
  owner: 'owner',
  writer: 'writer',
  reader: 'reader',
};

// `open`: more of `openNativePage`'s options for the page's session (`definition`, `derive`), and
// `withOwner(owner)`: work a template does in the same session once the page's data is set up,
// before it closes (one open and close instead of two).
// `sandbox`: optional declarative Chronolog OS sandbox spec (`{ name, drive, topics, ... }`).
// When given, reserves its domain slot at genesis and provisions it lazily inside the same owner session.
// `beforeHandIn(owner)`: what else goes into a new log's first writes. They are made on this device and
// handed to the host together, so that no write waits for the host's answer to the one before. It
// runs only for a log made just now, and not with `withOwner`, `withInitializedOwner` or settings
// that take the creator's rights (`paranoid`, `ownerGrant`, a public `access`).
// `ready()`: what has to hold before anything of the page's log is at the host. It throws where it does
// not. A new log is made on this device meanwhile.
// `withInitializedOwner(owner)` runs after that work and the initialization record are complete.
export type NativePageOptions = NonNullable<Parameters<typeof openNativePage>[1]>;
/** The page as the agent holds it. */
export type Owner = Awaited<ReturnType<typeof openNativePage>>;
export type GroupDeclarations = NonNullable<NativePageOptions['groups']>;
/** A `tendril.json` "sandbox", with where it was declared and whether it may be skipped. */
export type DeclaredSandbox = NonNullable<Parameters<typeof provisionDeclarativeSandbox>[1]> & {
  callerDir?: string | null;
  optional?: boolean;
};

export interface InitializePageDataOptions {
  imports?: NativePageOptions['imports'];
  topics?: NativePageOptions['topics'];
  browserFirst?: boolean;
  privateLog?: boolean;
  paranoid?: boolean;
  ownerGrant?: string | null;
  groups?: GroupDeclarations | { readonly declarations?: GroupDeclarations } | null;
  access?: string | null;
  open?: NativePageOptions;
  sandbox?: DeclaredSandbox | null;
  withOwner?: ((owner: Owner) => unknown) | null;
  withInitializedOwner?: ((owner: Owner) => unknown) | null;
  beforeHandIn?: ((owner: Owner) => unknown) | null;
  ready?: (() => Promise<unknown>) | null;
}

export async function initializePageData(
  context: PageContext,
  {
    imports,
    topics,
    browserFirst = false,
    privateLog,
    paranoid = false,
    ownerGrant,
    groups: givenGroups,
    access = null,
    open = {},
    sandbox = null,
    withOwner = null,
    withInitializedOwner = null,
    beforeHandIn = null,
    ready = null,
  }: InitializePageDataOptions = {},
): Promise<{ created: boolean; dataInitialized: boolean; creator: 'agent' | 'browser' }> {
  // Declared key groups: `tendril.json` "groups" as the CLI reads them, or the declarations themselves
  const groups = ((givenGroups as { declarations?: GroupDeclarations } | null | undefined)?.declarations ?? givenGroups ?? null) as GroupDeclarations | null;
  const declaredLabels = Object.keys(groups ?? {});
  const sandboxSpec = sandbox && typeof sandbox === 'object' && !Array.isArray(sandbox) ? sandbox : null;
  let effectiveTopics = topics;
  let provisionSandbox: ((owner: Owner) => Promise<unknown>) | null = null;
  if (sandboxSpec) {
    let wasmOsSetup: typeof import('./wasm-os-setup.ts') | null = null;
    try {
      wasmOsSetup = await import('./wasm-os-setup.ts');
      wasmOsSetup.resolveWasmOsDir({ callerDir: sandboxSpec.callerDir ?? null });
    } catch (error) {
      if (!sandboxSpec.optional) throw error;
      wasmOsSetup = null;
    }
    if (wasmOsSetup) {
      const setup = wasmOsSetup;
      const osName = typeof sandboxSpec.name === 'string' && /^[a-z0-9][a-z0-9._-]{0,63}$/u.test(sandboxSpec.name) ? sandboxSpec.name : 'dev';
      const drive = typeof sandboxSpec.drive === 'string' && sandboxSpec.drive.trim() ? sandboxSpec.drive.trim() : 'vfs';
      const extraTopics = Array.isArray(sandboxSpec.topics) ? sandboxSpec.topics : ['vfs', 'procs'];
      const reserved: Record<string, NonNullable<NativePageOptions['topics']>[string]> = {};
      for (const t of new Set([drive, `os/${osName}`, ...extraTopics])) {
        if (!Object.hasOwn(topics ?? {}, t)) {
          reserved[t] = { module: null };
        }
      }
      if (Object.keys(reserved).length > 0) effectiveTopics = { ...(topics ?? {}), ...reserved };
      provisionSandbox = async owner => setup.provisionDeclarativeSandbox(owner.app, sandboxSpec, {
        callerDir: sandboxSpec.callerDir ?? null,
        host: context.host ?? null,
        sync: false,
        // On a new log the app's topics and its releases topic are bound in the sandbox's own fact:
        // each authority write is an upload and a submission that the next one waits for
        ...(owner.initialBindings ? { initialBindings: [...owner.initialBindings, ...await initialReleaseBindings(owner.app)] } : {}),
      });
    }
  }
  // `--access`: who reads and writes without an invite (private, read, write = signed-in accounts
  // write, write-anonymous), the same setting `tendril page access` changes later. A page log's
  // administrators are its owners and admins
  const grantRole = ownerGrant === undefined || ownerGrant === null ? null : OWNER_GRANT_ROLES[ownerGrant];
  if (grantRole === undefined) throw Object.assign(Error('--owner-grant takes admin, writer or reader.'), { code: 'page_setting_invalid' });
  if (access !== null && !['private', 'read', 'write', 'write-anonymous'].includes(access)) {
    throw Object.assign(Error('--access takes private, read, write or write-anonymous.'), { code: 'page_setting_invalid' });
  }
  // A page anyone may read keeps its data unencrypted: its log is made public. Encryption is fixed
  // when the log is created; a private page is opened to everyone by publishing a public copy
  const publicAccess = access !== null && access !== 'private';
  if (publicAccess && privateLog === true) {
    throw Object.assign(Error(`--access ${access} opens the page to everyone, so its log cannot be private: drop privateLog, or publish a public copy of a private page instead.`), { code: 'page_setting_invalid' });
  }
  if (publicAccess) privateLog = false;
  if (browserFirst && (paranoid || grantRole || access !== null)) {
    // The owner's first browser creates a browser-first log: set these once it exists
    throw Object.assign(Error('A browser-first page takes paranoid mode, the owner grant and its access level after its first open: run `tendril page paranoid <slug> on`, `tendril page owner-grant <slug> <role>` or `tendril page access <slug> <level>` then.'), { code: 'page_setting_browser_first' });
  }
  const marker: { applicationId: string; publicKey: string; creator: 'agent' | 'browser' } = {
    applicationId: context.page.applicationId,
    publicKey: context.signer.publicKey,
    creator: browserFirst ? 'browser' : 'agent',
  };
  const existing = (await context.readPrivate('initialized.json', true)) as typeof marker | null | undefined;
  if (existing && JSON.stringify({ ...existing, creator: marker.creator }) !== JSON.stringify(marker)) {
    throw Object.assign(Error('Retained initialized.json belongs to another page or signer; inspect it, nothing was replaced.'), { code: 'page_marker_mismatch' });
  }
  let created = false;
  const creator = (): 'agent' | 'browser' => existing?.creator ?? (created ? 'agent' : marker.creator);
  const saveInitialization = () => existing ? undefined : context.savePrivate('initialized.json', { ...marker, creator: creator() });
  // Native open reads the log status itself. Browser-first needs a probe to decide whether to open.
  let dataInitialized = browserFirst && typeof ((await traceSpan('init:log-probe', () =>
    context.host.request('/log/page', { signal: context.signal }))) as { logId?: unknown } | null | undefined)?.logId === 'string';
  if (!browserFirst || dataInitialized) {
    // Keep creator governance until init settings and template setup (`withOwner`) finish,
    // instead of racing with background `giveAwayAgentCreation`. When none of those need creator
    // governance, let `openLogPage` hand over ownership immediately in genesis so `agents: false`
    // groups start unkeyed (epoch 0) with zero key material ever created on the agent.
    const deferHandover = Boolean(paranoid || grantRole || access !== null || withOwner || provisionSandbox);
    // A template's own work may need the host to have what was written before it, and the host takes
    // grants on the page only once an agent has opened its log (server/src/log-service.ts `refuseOpenLog`)
    const gather = !(withOwner || withInitializedOwner || paranoid || grantRole || publicAccess);
    const owner = await openNativePage(context, {
      // This session writes the page's first data and closes. It syncs when it writes, and does not ask
      // for news every two seconds meanwhile: where the live signal socket is out of reach, that polling
      // sent a slow authority write a second time and made the next one wait for it
      syncIntervalMs: 0,
      ...(provisionSandbox ? { deferInitialBindings: true } : {}),
      ...(gather ? { gather } : {}),
      // A log that is not gathered goes to the host as it is made
      ...(ready ? { beforeOpen: ready } : {}),
      ...open,
      ...(deferHandover ? { deferHandover: true } : {}),
      imports,
      topics: effectiveTopics,
      ...(groups ? { groups } : {}),
      ...(privateLog === undefined ? {} : { privateLog }),
    });
    try {
      if (!owner.handIn) await ready?.(); // a log that is there already
      created = owner.created;
      // A group is a topic of the log's genesis with readers of its own: a log made without a declared one cannot gain it
      const missing = declaredLabels.filter(label => owner.app.genesis.settings[label]?.readers === undefined);
      if (missing.length) {
        throw Object.assign(Error(`The page log was created without groups ${missing.join(', ')}; key groups are fixed when a page log is created.`), { code: 'page_groups_fixed', groups: missing });
      }
      // The agent created the log, so it holds the owner role these settings need
      await traceSpan('init:settings', async () => {
        if (paranoid && owner.app.admissionMode !== 'approval') await owner.app.setAdmissionMode('approval');
        if (grantRole && ownerGrantOf(owner.app.session.authority?.latest().registers) !== grantRole) await setOwnerGrant(owner.app, grantRole);
        if (access !== null && accessOf(owner.app) !== access) {
          await setAccess(owner.app, access as Parameters<typeof setAccess>[1], { newlyCreated: created, groups });
        }
      });
      dataInitialized = true;
      if (provisionSandbox) await traceSpan('init:sandbox', () => provisionSandbox(owner));
      await withOwner?.(owner);
      if (withInitializedOwner) {
        await saveInitialization();
        await withInitializedOwner(owner);
      }
      if (owner.handIn) await (async () => { await beforeHandIn?.(owner); })().catch(() => {});
      await owner.finishHandover?.();
      if (owner.handIn) await traceSpan('init:ready', async () => ready?.());
      await traceSpan('init:hand-in', async () => owner.handIn?.({ closes: true }));
    } finally {
      await owner.close();
    }
  }
  if (!dataInitialized || !withInitializedOwner) await saveInitialization();
  return { created, dataInitialized, creator: creator() };
}
