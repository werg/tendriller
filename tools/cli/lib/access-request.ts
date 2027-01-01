// `tendril connect`: ask a person for access, show them the approval link, and pick up their answer.
import { spawn } from 'node:child_process';
import { existsSync } from 'node:fs';
import { mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import type { AgentAccessStatus } from '@tendriller/core';
import { agentAccessStatus, requestAgentAccess } from '@tendriller/core';
import { agentHost } from './agent-host.ts';
import { INSTANCE_FILE, INSTANCE_FORMAT, loadTemplate, workspaceRuntime } from './template-registry.ts';
import { openWorkspace, workspaceKey } from './workspace.ts';

/** What the person is shown: where to approve, and the code to compare. */
export interface ShownRequest {
  approve_url: string;
  code: string;
  expires_at: string;
}

/** The request this store made, kept until it is answered. */
export interface PendingRequest {
  asked: { service: string; page: string | null; owner: string | null; role: string; enrolled: boolean };
  handle: string | null;
  secret: string;
  approve_url: string;
  code: string;
  connect_url: string;
  expires_at: number;
  interval: number;
}

export type AccessAnswer =
  | (ShownRequest & { state: 'pending'; next: string })
  | (AgentAccessStatus & { state: 'approved'; secret: string });

export interface RequestAccessOptions {
  root: string;
  service: string;
  page?: string | null;
  owner?: string;
  role?: string;
  handle?: string;
  bio?: string;
  wait?: number | null;
  open?: boolean;
  signal?: AbortSignal;
  notify?: (request: ShownRequest) => void;
}

const failure = (code: string, message: string, exit?: number) =>
  Object.assign(new Error(message), { code, ...(exit ? { exit } : {}) });
const pendingPath = (root: string) => join(root, '.tendriller', 'agent', 'access-request.json');
const ROLES = ['participant', 'operator', 'collaborator'];
/** `EX_TEMPFAIL`: nothing failed, the person has not answered yet. */
export const PENDING_EXIT = 75;
export const DEFAULT_WAIT_SECONDS = 100;

/** The name a new agent asks under when none is given; the service numbers it when it is taken. */
export function defaultAgentHandle(env: NodeJS.ProcessEnv = process.env): string {
  const host = agentHost(env);
  if (host) return host === 'claude-code' ? 'claude' : host;
  if (env.GEMINI_CLI) return 'gemini';
  return 'terminal-agent';
}

const readPending = async (root: string): Promise<PendingRequest | null> => {
  try {
    return JSON.parse(await readFile(pendingPath(root), 'utf8')) as PendingRequest;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT' || error instanceof SyntaxError) return null;
    throw error;
  }
};
export const clearAccessRequest = (root: string) => rm(pendingPath(root), { force: true });

function openInBrowser(url: string): void {
  const [command, args]: [string, string[]] =
    process.platform === 'darwin' ? ['open', [url]]
      : process.platform === 'win32' ? ['explorer.exe', [url]]
        : ['xdg-open', [url]];
  const child = spawn(command, args, { stdio: 'ignore', detached: true });
  child.on('error', () => {});
  child.unref();
}

const sleep = (ms: number, signal?: AbortSignal): Promise<undefined> => new Promise((resolve, reject) => {
  if (signal?.aborted) return reject(signal.reason);
  const stop = () => { clearTimeout(timer); reject(signal?.reason); };
  const timer = setTimeout(() => { signal?.removeEventListener('abort', stop); resolve(undefined); }, ms);
  signal?.addEventListener('abort', stop, { once: true });
});

/**
 * Ask for access, or resume the request this store already made. The first call answers `pending`
 * at once unless `wait` is set, because most agent tools show output only when a command ends: the
 * agent must be able to show the link before anyone can approve it. The same call again waits.
 */
export async function requestAccess({
  root,
  service,
  page = null,
  owner,
  role = 'participant',
  handle,
  bio,
  wait = null,
  open = false,
  signal,
  notify = () => {},
}: RequestAccessOptions): Promise<AccessAnswer> {
  if (!ROLES.includes(role)) throw failure('invalid_agent_role', `--role must be one of ${ROLES.join(', ')}.`, 64);
  const enrolled = existsSync(join(root, 'tendriller.json'));
  const asked = { service, page, owner: owner ?? null, role, enrolled };
  let pending = await readPending(root);
  let resumed = false;
  if (pending && JSON.stringify(pending.asked) === JSON.stringify(asked) && (handle === undefined || pending.handle === handle)) {
    const status = await agentAccessStatus(service, pending.secret, { signal }).catch((error: unknown) => {
      if ((error as { code?: string } | null)?.code === 'access_request_unknown') return { state: 'expired' as const };
      throw error;
    });
    if (status.state === 'expired') pending = null;
    else resumed = true;
  } else {
    pending = null;
  }
  if (!pending) {
    let body: Parameters<typeof requestAgentAccess>[1];
    let token: string | undefined;
    if (enrolled) {
      const workspace = await openWorkspace({ root });
      if (workspace.config.service !== service) {
        throw failure('service_origin_mismatch', `This agent store belongs to ${workspace.config.service}, not ${service}. Use --workspace DIR for a separate agent.`, 64);
      }
      token = (JSON.parse(await readFile(workspace.paths.credential, 'utf8')) as { token: string }).token;
      body = {};
    } else {
      // The keys stay in this store; only their public halves are sent
      ({ agent: body } = await workspaceKey(root, { service, handle: handle ?? defaultAgentHandle(), bio }));
    }
    const created = await requestAgentAccess(
      service,
      { ...body, ...(page ? { page } : {}), ...(owner && !enrolled ? { owner } : {}), role },
      { token, signal },
    );
    pending = {
      asked,
      handle: body.handle ?? null,
      secret: created.secret,
      approve_url: created.approve_url,
      code: created.user_code,
      connect_url: created.connect_url,
      expires_at: created.expires_at,
      interval: created.interval,
    };
    await mkdir(dirname(pendingPath(root)), { recursive: true, mode: 0o700 });
    await rm(pendingPath(root), { force: true });
    await writeFile(pendingPath(root), JSON.stringify(pending, null, 2) + '\n', { flag: 'wx', mode: 0o600 });
  }
  const shown: ShownRequest = {
    approve_url: pending.approve_url,
    code: pending.code,
    expires_at: new Date(pending.expires_at).toISOString(),
  };
  notify(shown);
  if (open) openInBrowser(pending.approve_url);
  const seconds = wait ?? (resumed || open ? DEFAULT_WAIT_SECONDS : 0);
  const deadline = Date.now() + seconds * 1000;
  for (;;) {
    let status: AgentAccessStatus | null = null;
    try {
      status = await agentAccessStatus(service, pending.secret, { signal });
    } catch (cause) {
      const error = cause as { status?: number };
      // A network failure or a busy service is retried until the wait ends
      if (signal?.aborted || (error.status !== undefined && error.status < 500 && error.status !== 429)) throw cause;
      if (Date.now() >= deadline) throw cause;
    }
    if (status?.state === 'approved') return { ...status, state: status.state, secret: pending.secret };
    if (status?.state === 'denied' || status?.state === 'expired') {
      await clearAccessRequest(root);
      throw status.state === 'denied'
        ? failure('access_denied', 'The person declined this request. Ask them before you try again.')
        : failure('access_request_expired', 'Nobody approved this request in time. Run the same command for a new link.');
    }
    const left = deadline - Date.now();
    if (left <= 0) {
      return {
        state: 'pending',
        ...shown,
        next: `Show the person approve_url and code ${pending.code} and ask them to approve. Then run the same command again: it waits for their answer.`,
      };
    }
    await sleep(Math.min(left, (pending.interval ?? 3) * 1000), signal);
  }
}

interface PublishedConfiguration {
  pageId?: unknown;
  template?: { name?: unknown; version?: string | null };
  params?: unknown;
}

/**
 * A page made from a template builds from its template, version and settings, which the published
 * page records. Write them back so a newly connected machine can publish the page too.
 */
export async function restoreInstance(
  root: string,
  page: { slug: string; id: string; page_url?: string | null },
  { fetch: fetcher = globalThis.fetch, signal }: { fetch?: (input: URL, init?: RequestInit) => Promise<Response>; signal?: AbortSignal } = {},
): Promise<{ source: string; template?: string; templateVersion?: string | null; next?: string }> {
  const file = join(root, 'pages', page.slug, INSTANCE_FILE);
  const present = (name: string) => existsSync(join(root, 'pages', page.slug, name));
  if ([INSTANCE_FILE, 'tendril.json', 'build.mjs', 'index.html'].some(present)) return { source: 'present' };
  const checkout = { source: 'missing', next: `This machine has no source for the page. Fetch it with \`tendril source checkout ${page.slug}\`.` };
  const address = page.page_url && new URL(page.page_url);
  if (!address) return checkout;
  // Never send a private link's key: only a page anyone can read answers here
  const configuration = await fetcher(new URL('/configuration.json', address.origin), { redirect: 'error', signal: signal ?? AbortSignal.timeout(15_000) })
    .then(response => (response.ok ? response.json() as Promise<PublishedConfiguration | null> : null))
    .catch(() => null);
  if (configuration?.pageId !== page.id || typeof configuration.template?.name !== 'string') return checkout;
  const { name, version } = configuration.template;
  const template = await loadTemplate(root, name).catch((error: unknown) => {
    if ((error as { code?: string } | null)?.code === 'template_unknown') return null;
    throw error;
  });
  if (!template) {
    return {
      source: 'missing',
      template: name,
      next: `The page is built from template ${name}, which this machine does not have. Add templates/${name} to ${root}, or fetch the page's own source with \`tendril source checkout ${page.slug}\`.`,
    };
  }
  // No digest: what the page was last built from is unknown here, so sync-template reports it as outdated
  const instance = {
    format: INSTANCE_FORMAT,
    template: name,
    templateVersion: version ?? null,
    templateDigest: null,
    runtime: await workspaceRuntime(root),
    ...(template.repoRoot ? { templateRepo: template.repoRoot } : {}),
    params: configuration.params ?? {},
    restoredAt: new Date().toISOString(),
  };
  await mkdir(dirname(file), { recursive: true });
  await writeFile(file, JSON.stringify(instance, null, 2) + '\n', { flag: 'wx' });
  return {
    source: 'template',
    template: name,
    templateVersion: version ?? null,
    next: `Preview an update with \`tendril page sync-template ${page.slug} --dry-run\`; publish it with \`tendril page sync-template ${page.slug}\`.`,
  };
}
