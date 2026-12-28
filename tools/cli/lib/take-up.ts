// Taking work up again, for `tendril session start` and `tendril listen`.
//
// A cloud session's container is reclaimed some time after it goes idle, such as a Claude Duet
// thread's. Both commands bring the workspace back before they do their own work: the one on this
// disk, else restored from its lasting copy (kept-copy.ts), else, for `session start`, a new agent.
//
// `tendril session start <slug>` then brings the page as far as it can go (created, finished, or
// already there), listens to it, and names the next step. So the first agent, the same one in a later
// turn and another that replaces it run the same command.
import { existsSync } from 'node:fs';
import { mkdir, readFile, readdir } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import type { Flags } from './args.ts';
import { pageConversationPolicy } from './conversation-delivery.ts';
import type { KeptResult } from './kept-copy.ts';
import { conflictStep, holdsPrivateFiles, readKeptConfig, readKeptCopy, readKeptLink, realFolder, writeKeptCopy } from './kept-copy.ts';
import type { HeardEvent } from './page-listening.ts';
import { listeningHost, listeningSteps } from './page-listening.ts';
import { isPublicAccess, publicUrlGuidance } from './page-urls.ts';
import type { PageInstance } from './template-registry.ts';
import { hasPageModule, rawParams, readInstance } from './template-registry.ts';
import type { Workspace, WorkspaceConfig } from './workspace.ts';
import { KEPT_FILE, SLUG, WORKSPACE_FILE, globalWorkspaceDir, initWorkspace, openWorkspace, readDefaultWorkspace, replaceJson, resolveWorkspaceRoot, writeDefaultWorkspace } from './workspace.ts';

/** Runs another workspace command, as the CLI would. */
export type RunCommand = (command: string, args: string[], flags: Flags) => Promise<unknown>;

interface ListenCommandResult {
  heard: HeardEvent[];
  earlier?: HeardEvent[];
  synced?: boolean;
}

interface PageInfoResult {
  version?: { current?: unknown };
}

interface PageMadeResult {
  access?: string;
  warning?: string;
  listening?: Record<string, unknown>;
  publicationId?: string;
  version?: unknown;
}

/** The folder every thread of a Claude Duet project shares; it outlives their containers. */
export const PROJECT_FILES = '/mnt/project-files';
const DEFAULT_COPY = 'tendriller';
// What `page new` and `page publish --init` take from `session start`
const PAGE_FLAGS = [
  'template', 'preset', 'param', 'params', 'name', 'icon', 'theme-color', 'subdomain', 'agent-handle', 'agent-bio',
  'access', 'owner-grant', 'paranoid', 'no-paranoid', 'browser-first', 'finality', 'passive', 'repo', 'cli',
] as const;

const fail = (code: string, message: string) => Object.assign(Error(message), { code, exit: 64 });
const isWorkspace = (root: string) => existsSync(join(root, WORKSPACE_FILE));

/** Copies of workspaces directly inside the shared folder. */
async function copiesIn(shared: string): Promise<{ folder: string; config: WorkspaceConfig }[]> {
  const copies: { folder: string; config: WorkspaceConfig }[] = [];
  for (const entry of await readdir(shared, { withFileTypes: true }).catch(() => [])) {
    if (!entry.isDirectory()) continue;
    const folder = join(shared, entry.name);
    const config = await readKeptConfig(folder).catch(() => null);
    if (config) copies.push({ folder, config });
  }
  return copies;
}

export interface FindPlacesOptions {
  flags: Flags;
  slug?: string;
  workspaceDir?: string;
  env: Record<string, string | undefined>;
  shared: string;
  isPrivate?: typeof holdsPrivateFiles;
}

/**
 * Where the workspace lives on this machine (`live`) and where its lasting copy is (`folder`, null when
 * nothing here outlives the machine).
 */
export async function findPlaces({ flags, slug, workspaceDir, env, shared, isPrivate = holdsPrivateFiles }: FindPlacesOptions) {
  const given = workspaceDir ? resolve(workspaceDir) : resolveWorkspaceRoot({ env: env as NodeJS.ProcessEnv });
  // A copy, or a workspace in a folder where the agent program cannot run, is what to restore from
  const isCopy = Boolean(given && isWorkspace(given) && (existsSync(join(given, KEPT_FILE)) || !(await isPrivate(given))));
  const live = given && !isCopy ? given : globalWorkspaceDir(env as NodeJS.ProcessEnv);
  if (!(await isPrivate(live))) {
    throw fail('workspace_not_private', `${live} cannot keep files private to this user, so the agent program does not run there. Pass --workspace with a folder on this machine's own disk, and that folder as --folder to keep the copy in.`);
  }
  const linked = (await readKeptLink(live))?.folder ?? null;
  const named = flags.folder !== undefined ? realFolder(flags.folder) : isCopy && given ? realFolder(given) : null;
  if (named || linked) return { live, folder: named ?? linked };
  if (listeningHost(env).host !== 'claude-cloud' || !existsSync(shared)) return { live, folder: null };

  const copies = await copiesIn(shared);
  const mine = isWorkspace(live) ? await readKeptConfig(live) : null;
  const fitting = mine
    ? copies.filter(({ config }) => config.agent.id === mine.agent.id)
    : copies.length > 1 && slug
      ? copies.filter(({ config }) => Object.entries(config.pages ?? {}).some(([name, page]) => name === slug || page.id === slug))
      : copies;
  const onlyMatch = fitting[0];
  if (fitting.length === 1 && onlyMatch) return { live, folder: realFolder(onlyMatch.folder) };
  if (!mine && copies.length > 1) {
    throw fail('kept_copy_ambiguous', `${shared} keeps more than one workspace: ${copies.map(({ folder, config }) => `${folder} (@${config.agent.handle}: ${Object.keys(config.pages ?? {}).join(', ') || 'no pages'})`).join('; ')}. Choose one with --folder, or name a new folder there to register another agent.`);
  }
  const folder = join(shared, DEFAULT_COPY);
  if ((await readdir(folder).catch(() => [])).length) {
    throw fail('kept_folder_in_use', `${folder} holds something other than this agent's workspace. Name a folder for the copy with --folder ${shared}/<name>.`);
  }
  return { live, folder: realFolder(folder) };
}

export interface TakeUpOptions {
  flags: Flags;
  slug?: string;
  workspaceDir?: string;
  env?: Record<string, string | undefined>;
  shared?: string;
  /** `session start`: a workspace that exists nowhere is registered, and a cloud session gets a copy. */
  register?: boolean;
  signal?: AbortSignal;
}

export interface TakenUp {
  /** The workspace to work in. */
  root: string;
  folder: string | null;
  state: 'resumed' | 'restored' | 'registered';
  /** Saves to the lasting copy, when there is one. */
  save: () => Promise<KeptResult | null>;
  /** What the result says about the lasting copy, after a last save. */
  kept: () => Promise<Record<string, unknown>>;
}

/** The workspace this command works in, restored or registered first where this machine has none. */
export async function takeUpWorkspace({ flags, slug, workspaceDir, env = process.env, shared = PROJECT_FILES, register = false, signal }: TakeUpOptions): Promise<TakenUp> {
  const takenUp = (root: string, folder: string | null, state: TakenUp['state'], taken: KeptResult | null): TakenUp => {
    const save = async () => (folder ? writeKeptCopy(root, folder) : null);
    return {
      root, folder, state, save,
      kept: async () => {
        const saved = await save();
        const conflicts = [...new Set([...(taken?.conflicts ?? []), ...(saved?.conflicts ?? [])])];
        return folder
          ? {
              state: 'saved' as const,
              folder,
              ...(saved?.skipped.length ? { tooLarge: saved.skipped } : {}),
              ...(conflicts.length ? { conflicts, next: conflictStep(root, folder) } : {}),
            }
          : {
              state: 'this-machine-only' as const,
              note: `The agent's keys are in ${root} and nowhere else. If this machine goes away, so do they: pass --folder with a folder that outlives it.`,
            };
      },
    };
  };
  // An ordinary machine with its workspace in place: nothing to look for
  if (!register && flags.folder === undefined) {
    const here = workspaceDir ? resolve(workspaceDir) : resolveWorkspaceRoot({ env: env as NodeJS.ProcessEnv });
    if (here && isWorkspace(here) && !existsSync(join(here, KEPT_FILE)) && !(await readKeptLink(here)) && await holdsPrivateFiles(here)) {
      return takenUp(here, null, 'resumed', null);
    }
  }
  const places = await findPlaces({ flags, slug, workspaceDir, env, shared });
  const { live } = places;
  const copy = places.folder ? await readKeptConfig(places.folder) : null;
  // Only `session start` begins a copy where there is none yet, unless --folder asks for one
  const folder = register || copy || flags.folder !== undefined || await readKeptLink(live) ? places.folder : null;
  const present = isWorkspace(live);
  let state: TakenUp['state'] = 'resumed';
  let taken: KeptResult | null = null;
  if (!present && !copy) {
    if (!register) return takenUp(live, null, 'resumed', null); // opening it says what is missing
    const wanted = (['service', 'owner', 'handle'] as const).filter(name => !flags[name]);
    if (wanted.length) {
      throw fail(
        'setup_needed',
        `Nothing is set up yet${folder ? ` (no copy in ${folder})` : ''}. The first time, add ${wanted.map(name => ({
          service: '--service with the Tendriller service (https://tendriller.dev)',
          owner: '--owner with the email the person signs in with (ask them)',
          handle: '--handle with a descriptive name for this agent',
        })[name]).join(', ')}.`,
      );
    }
    await initWorkspace(live, { service: flags.service, owner: String(flags.owner).trim(), handle: flags.handle, bio: flags.bio, signal });
    state = 'registered';
  } else if (folder && copy) {
    taken = await readKeptCopy(live, folder);
    if (!present) state = 'restored';
  }
  const result = takenUp(live, folder, state, taken);
  // The keys are safe before anything is made with them
  await result.save();
  if (!readDefaultWorkspace({ env: env as NodeJS.ProcessEnv })) {
    await writeDefaultWorkspace(live, { env: env as NodeJS.ProcessEnv }).catch(() => {});
  }
  return result;
}

/** What the agent does next, as one text: numbered when there is more than one step. */
const numbered = (steps: (string | null | undefined | false)[]) => {
  const all = steps.filter((step): step is string => typeof step === 'string');
  return all.length === 1 ? all[0] : all.map((step, i) => `(${i + 1}) ${step}`).join(' ');
};

/**
 * What people wrote to a page since it was last read here, or why that is not known. After a restore
 * it reads again what the session before this one read last: that one may have ended before it answered.
 */
async function hear(workspace: Workspace, page: { slug: string; id: string }, { run, restored, flags, env, signal }: {
  run: RunCommand;
  restored: boolean;
  flags: Flags;
  env: Record<string, string | undefined>;
  signal?: AbortSignal;
}) {
  if ((await pageConversationPolicy(workspace.root, page.slug, env)).passive) return { listening: { state: 'opted-out' as const, reason: 'passive' } };
  const log = (await (await workspace.client()).page(page.id).request('/log/page', { signal }).catch(() => null)) as { logId?: unknown } | null;
  if (log && typeof log.logId !== 'string') {
    return { listening: { state: 'awaiting-owner' as const, note: 'The page has no log until its owner opens it in a browser. Nobody can write to it before that.' } };
  }
  const { heard, earlier, synced = true } = (await run('listen', [page.slug], {
    timeout: '0',
    ...(restored ? { 'replay-pending': true } : {}),
    ...(flags['no-auto-agent'] ? { 'no-auto-agent': true } : {}),
    ...(flags.cli ? { cli: flags.cli } : {}),
  })) as ListenCommandResult;
  const host = listeningHost(env);
  return {
    listening: {
      state: 'open' as const,
      confirmed: true,
      host: host.host,
      holds: host.holds,
      idleWake: 'not-established' as const,
      ...(synced ? {} : { synced, note: 'The page\'s log did not answer just now: `heard` is only what had arrived here before. Run this again.' }),
    },
    heard,
    ...(restored && heard.length ? { mayBeAnswered: true } : {}),
    ...(earlier ? { earlier } : {}),
  };
}

/** `tendril listen --all`: every page of the agent, checked once. */
export async function hearAll(workspace: Workspace, options: { run: RunCommand; restored: boolean; flags: Flags; env?: Record<string, string | undefined>; signal?: AbortSignal }) {
  const { signal, restored, env = process.env } = options;
  const pages = await workspace.pages();
  const results = [];
  for (const page of pages) {
    if (!page.initialized) { results.push({ slug: page.slug, id: page.id, state: 'unfinished' as const, next: `tendril session start ${page.slug}` }); continue; }
    results.push({
      slug: page.slug,
      id: page.id,
      ...(await hear(workspace, page, { ...options, env }).catch((error: unknown) => {
        signal?.throwIfAborted();
        const err = error as { code?: string; message?: string } | null;
        return { listening: { state: 'unavailable' as const, code: err?.code ?? 'listen_failed', note: err?.message ?? String(error) } };
      })),
    });
  }
  const heard = results.filter(page => 'heard' in page && page.heard?.length).map(page => page.slug);
  const unchecked = results.filter(page => 'listening' in page && (page.listening.state === 'unavailable' || 'synced' in page.listening)).map(page => page.slug);
  return {
    pages: results,
    next: numbered([
      pages.length === 0
        ? 'Create a page: `tendril session start <slug> --template NAME --name TITLE` (`tendril template list` shows them), or without --template for your own source.'
        : heard.length
          ? `People wrote on ${heard.join(', ')}: act on \`heard\` and answer there.${restored ? ' An earlier session may have answered some of it: look at the page first.' : ''}`
          : unchecked.length ? null : 'Nobody wrote since the pages were last read.',
      unchecked.length > 0 && `Not known for ${unchecked.join(', ')}: the page's log did not answer just now (see \`listening\`). Run \`tendril listen --all\` again.`,
      pages.length > 0 && 'Run `tendril listen <slug>` for the page you work on.',
    ]),
  };
}

export interface StartPageOptions {
  slug: string;
  flags: Flags;
  taken: TakenUp;
  /** Runs a command in the taken-up workspace. */
  run: RunCommand;
  env?: Record<string, string | undefined>;
  signal?: AbortSignal;
}

/** `tendril session start <slug>`, once its workspace is there: the page, then what people wrote. */
export async function startPage({ slug, flags, taken, run, env = process.env, signal }: StartPageOptions) {
  const again = `tendril session start ${slug}`;
  const workspace = await openWorkspace({ root: taken.root });
  const live = workspace.root;
  const service = workspace.config.service.replace(/\/+$/u, '');
  if (flags.service !== undefined && new URL(flags.service).origin !== new URL(service).origin) {
    throw fail('service_origin_mismatch', `This workspace belongs to ${service}. Use another --workspace and --folder for ${flags.service}.`);
  }
  const host = listeningHost(env);
  const cloud = host.host === 'claude-cloud';
  const finish = async (body: Record<string, unknown>, next: (string | null | undefined | false)[]) => ({
    workspace: live,
    agent: { id: workspace.config.agent.id, handle: workspace.config.agent.handle, state: taken.state },
    kept: await taken.kept(),
    ...body,
    next: numbered(next),
  });

  // The page
  const pages = await workspace.pages();
  const known = pages.find(page => page.slug === slug);
  const first = taken.state === 'registered' ? undefined : flags.handle;
  const firstBio = taken.state === 'registered' ? undefined : flags.bio;
  const pageFlags: Flags = {
    ...(first ? { 'agent-handle': first } : {}),
    ...(firstBio ? { 'agent-bio': firstBio } : {}),
    ...(flags['no-auto-agent'] ? { 'no-auto-agent': true } : {}),
  };
  for (const name of PAGE_FLAGS) {
    if (flags[name] !== undefined) Object.assign(pageFlags, { [name]: flags[name] });
  }
  const instance = await readInstance(live, slug);
  const published = known
    ? Number(((await run('page', ['info', slug], {})) as PageInfoResult | null)?.version?.current ?? 0) > 0
    : false;
  const setup = published ? pageFlags : await rememberSetup(live, slug, pageFlags, known ? instance : undefined);
  const { template, ...ownFlags } = setup;
  let made: PageMadeResult | null = null;
  let pageState: 'open' | 'created' | 'awaiting-source' = 'open';
  try {
    if (!published && template !== undefined) {
      made = (await run('page', ['new', slug], { ...setup, ...(setup.name === undefined && known && 'name' in known ? { name: known.name } : {}) })) as PageMadeResult | null;
      pageState = 'created';
    } else if (!published) {
      if (!known) made = (await run('page', ['new', slug], ownFlags)) as PageMadeResult | null;
      if (hasPageModule(live, slug)) {
        made = { ...made, ...((await run('page', ['publish', slug], { ...ownFlags, init: true })) as PageMadeResult | null) };
        pageState = 'created';
      } else {
        pageState = 'awaiting-source';
      }
    }
  } finally {
    await taken.save().catch(() => {}); // a page that stopped halfway is kept too; the error says why
  }
  const page = await workspace.page(slug);
  const link = page.open_url ?? page.page_url;
  const shown = {
    slug,
    id: page.id,
    name: page.name,
    state: pageState,
    source: page.source,
    ...(made?.access ? { access: made.access } : {}),
    ...(page.open_url ? { open_url: page.open_url } : { page_url: page.page_url }),
    ...(page.bare_url ? { bare_url: page.bare_url } : {}),
  };
  if (pageState === 'awaiting-source') {
    return finish(
      { page: shown, ...(made?.warning ? { warning: made.warning } : {}) },
      [`Write the page in ${page.source} (docs/BUILD_AN_APP.md): tendril.json, domain.mjs, page.mjs and index.html. Then run \`${again}\` again: it builds and publishes the page and starts listening.`],
    );
  }

  // What people wrote
  const { now: _now, next: _next, ...creation } = made?.listening ?? {};
  const heard = made
    ? { listening: { state: 'not-started' as const, ...creation } }
    : await hear(workspace, page, { run, restored: taken.state === 'restored', flags, env, signal });
  const { state: hearing } = heard.listening;
  const waits = ['open', 'awaiting-owner', 'not-started'].includes(hearing);
  const { now, wake } = listeningSteps(host, { slug, id: page.id, service });
  return finish(
    { page: shown, ...(made?.publicationId ? { publicationId: made.publicationId, version: made.version } : {}), ...heard },
    [
      'heard' in heard && heard.heard?.length ? readStep(slug, 'mayBeAnswered' in heard) : null,
      'synced' in heard.listening && `The page's log did not answer just now, so there may be more: run \`${again}\` again.`,
      made && (isPublicAccess(made.access)
        ? publicUrlGuidance({ access: made.access, bareUrl: page.bare_url ?? null, hasOpenUrl: Boolean(page.open_url) })
        : `Give the person ${link === page.open_url ? 'open_url (their own first-open link)' : 'page_url'}. The page and this agent become theirs when they open it and sign in.`),
      hearing === 'not-started' && 'Start `tendril agent run` under your supervisor.',
      waits && (host.holds === 'background' ? now : `Unless a rehearsal has shown that something wakes this conversation, stay on the page: run \`tendril listen ${slug} --stay\`, do what \`next\` in each result says, and do not end your turn while \`stay.state\` is \`on\`. If this is the conversation the person talks to you in, do it in a thread or task of its own, so that they can still reach you here.`),
      waits && wake,
      cloud && `In a later turn, or in a new container (install tendril there first), run \`tendril listen ${slug}\`: it restores this workspace and shows what people wrote.`,
    ],
  );
}

/** `tendril session start`: take the workspace up, then this conversation's page or the one named. */
export async function startSessionCommand({ slug, flags, workspaceDir, run, env = process.env, shared, signal }: {
  slug?: string;
  flags: Flags;
  workspaceDir?: string;
  run: (root: string, ...command: Parameters<RunCommand>) => Promise<unknown>;
  env?: Record<string, string | undefined>;
  shared?: string;
  signal?: AbortSignal;
}) {
  if (slug !== undefined && !SLUG.test(slug)) throw fail('invalid_slug', 'Use a page slug of lowercase letters, digits and dashes (max 48).');
  const taken = await takeUpWorkspace({ flags, ...(slug === undefined ? {} : { slug }), workspaceDir, env, shared, register: true, signal });
  const { nameSessionPage, sessionCommand } = await import('./companion.ts');
  if (slug === undefined) {
    const workspace = await openWorkspace({ root: taken.root });
    const started = (await sessionCommand(workspace, ['start'], flags, { signal })) as Record<string, unknown>;
    return taken.folder ? { ...started, kept: await taken.kept() } : started;
  }
  const result = await startPage({ slug, flags, taken, env, signal, run: (name, words, given) => run(taken.root, name, words, given) });
  const workspace = await openWorkspace({ root: taken.root });
  const page = await workspace.page(slug);
  const session = await nameSessionPage(workspace, flags, { slug, pageUrl: page.open_url ?? page.page_url });
  if (!session) return result;
  return { ...result, session, kept: await taken.kept() };
}

/**
 * The settings a page is made with, from this run and from an earlier one that did not get as far as
 * publishing it: a later run is told only the slug, and the page must still be private, say, as first asked.
 * `instance` is the page's template instance, null without one, or undefined when the page is new.
 */
export async function rememberSetup(
  root: string,
  slug: string,
  given: Flags,
  instance: PageInstance | null | undefined,
): Promise<Flags> {
  const file = join(root, '.tendriller/setup', `${slug}.json`);
  const before: Flags = instance === undefined
    ? {}
    : {
        ...(await readFile(file, 'utf8').then(text => JSON.parse(text) as Flags, () => ({}))),
        ...(instance ? { template: instance.template, params: JSON.stringify(instance.params ?? {}) } : {}),
      };
  // The two settings of one thing, and the parameters of another template
  if (given.paranoid !== undefined || given['no-paranoid'] !== undefined) { delete before.paranoid; delete before['no-paranoid']; }
  if (given.template !== undefined && given.template !== before.template) { delete before.params; delete before.preset; }
  const setup: Flags = { ...before, ...given };
  const params = { ...rawParams(before), ...rawParams(given) };
  delete setup.param;
  delete setup.params;
  if (Object.keys(params).length) setup.params = JSON.stringify(params);
  // Of this run and machine only
  const { repo: _repo, cli: _cli, 'no-auto-agent': _none, ...lasting } = setup;
  await mkdir(dirname(file), { recursive: true, mode: 0o700 });
  await replaceJson(file, lasting, 0o600);
  return setup;
}

const readStep = (slug: string, again: boolean) =>
  `Act on \`heard\` and answer on the page.${again ? ' An earlier session may have answered some of it: look at the page first.' : ''} If this output is lost, \`tendril listen ${slug} --replay-pending\` returns it again.`;
