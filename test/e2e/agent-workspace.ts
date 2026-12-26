// Shared real-agent workspace harness for Playwright E2E specs.
// Installs the exact public tutorial starter + built dist/{sdk,kit,tools} + pinned @chronolog/*
// packages into an isolated temp workspace, runs real `tendril` CLI commands, and supervises
// `tendril agent run` against the local E2E Worker.
import { execFile } from 'node:child_process';
import { existsSync } from 'node:fs';
import { cp, copyFile, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import { promisify } from 'node:util';
import { TUTORIAL_FILES } from '../../scripts/onboarding.ts';
import { startAgentProgram, writeLocalNetworkPreload } from '../../scripts/first-app-fixture.ts';
import { localPageUrl, requester, SERVICE } from './local-helpers';
import { ownedTempDir } from '../../scripts/test/helpers/temp-dir.ts';

const execute = promisify(execFile);

export interface TendrilCliResult {
  id: string;
  code: string;
  slug: string;
  link: string;
  readLinkToken: string;
  handedIn: boolean;
  page?: { id?: string; [key: string]: unknown };
  todo?: { id?: string; [key: string]: unknown };
  view?: unknown;
  [key: string]: unknown;
}

export interface AgentWorkspace {
  readonly dir: string;
  readonly app: string;
  readonly preload: string;
  readonly cli: string;
  readonly events: Array<Record<string, unknown>>;
  tendril<T = TendrilCliResult>(...args: string[]): Promise<T>;
  tendrilRaw(...args: string[]): Promise<{ stdout: string; stderr: string }>;
  patchPageUrl(pageId: string): Promise<string>;
  startAgent(extraEnv?: Record<string, string>): ReturnType<typeof startAgentProgram>;
  waitFor(match: (event: Record<string, unknown>) => boolean, label: string, timeoutMs?: number): Promise<Record<string, unknown>>;
  readToken(): Promise<string | undefined>;
  cleanup(pageIds?: string[]): Promise<void>;
}

/** Assemble a real Tendriller workspace using the exact built public packages. */
export async function createAgentWorkspace(prefix = 'tendriller-e2e-ws-'): Promise<AgentWorkspace> {
  const dir = ownedTempDir(prefix);
  const app = join(dir, 'workspace');
  const preload = await writeLocalNetworkPreload(join(dir, 'local-network.mjs'));
  const cli = join(app, 'node_modules/@tendriller/tools/bin/tendril.mjs');

  for (const path of TUTORIAL_FILES.filter(path => !path.startsWith('deploy/'))) {
    const target = join(app, path);
    await mkdir(dirname(target), { recursive: true });
    await copyFile(resolve('docs/tutorial', path), target);
  }
  const modules = join(app, 'node_modules');
  const closure = new Set<string>();
  const pending = ['@chronolog/peer-session', '@chronolog/pack', 'ws', 'esbuild', `@esbuild/${process.platform}-${process.arch}`];
  for (let name; (name = pending.pop());) {
    if (closure.has(name)) continue;
    closure.add(name);
    const manifest = JSON.parse(await readFile(resolve('node_modules', name, 'package.json'), 'utf8'));
    pending.push(
      ...Object.keys(manifest.dependencies ?? {}),
      ...Object.keys(manifest.optionalDependencies ?? {}).filter(dep => existsSync(resolve('node_modules', dep))),
    );
  }
  for (const name of closure) {
    await cp(resolve('node_modules', name), join(modules, name), { recursive: true, dereference: true });
  }
  await cp(resolve('dist/sdk'), join(modules, '@tendriller/core'), { recursive: true, dereference: true });
  await cp(resolve('dist/kit'), join(modules, '@tendriller/kit'), { recursive: true, dereference: true });
  await cp(resolve('dist/tools'), join(modules, '@tendriller/tools'), { recursive: true, dereference: true });

  const events: Array<Record<string, unknown>> = [];
  let program: ReturnType<typeof startAgentProgram> | undefined;

  const tendrilRaw = async (...args: string[]) => {
    try {
      return await execute(process.execPath, ['--import', preload, cli, ...args], {
        cwd: app,
        timeout: 120_000,
        maxBuffer: 16 * 1024 * 1024,
        env: { ...process.env, TENDRIL_SESSION: '', CLAUDE_CODE_SESSION_ID: '' },
      });
    } catch (error: unknown) {
      // A failed command's message names only the command: carry what it printed and how it ended.
      const tail = (text: unknown) => String(text ?? '').trim().slice(-4000);
      const err = error as Error & { killed?: boolean; signal?: string; code?: unknown; stdout?: unknown; stderr?: unknown };
      err.message += `\n(${err.killed ? `killed by ${err.signal}` : `exit ${err.code}`})\nstdout: ${tail(err.stdout)}\nstderr: ${tail(err.stderr)}`;
      throw err;
    }
  };

  const tendril = async (...args: string[]) => {
    const { stdout } = await tendrilRaw(...args);
    return JSON.parse(stdout);
  };

  const patchPageUrl = async (pageId: string) => {
    const record = join(app, '.tendriller/pages', pageId, 'page.json');
    const saved = JSON.parse(await readFile(record, 'utf8'));
    const fixed = localPageUrl(saved);
    await writeFile(record, JSON.stringify({ ...saved, page_url: fixed }), { mode: 0o600 });
    return fixed;
  };

  const readToken = async () => {
    try {
      return JSON.parse(await readFile(join(app, '.tendriller/agent/credential.json'), 'utf8')).token as string;
    } catch {
      return undefined;
    }
  };

  return {
    dir,
    app,
    preload,
    cli,
    events,
    tendril,
    tendrilRaw,
    patchPageUrl,
    startAgent(extraEnv = {}) {
      program = startAgentProgram({
        cwd: app,
        preload,
        cli,
        events,
        env: { TENDRIL_SESSION: '', CLAUDE_CODE_SESSION_ID: '', ...extraEnv },
      });
      return program;
    },
    waitFor(match, label, timeoutMs = 90_000) {
      if (!program) return Promise.reject(new Error('Agent program not started'));
      return program.waitFor(match, label, timeoutMs).catch((error: Error) => {
        throw new Error(`${error.message.split('\n')[0]}\nLast agent events: ${JSON.stringify(events.filter((event: { broadcast?: unknown }) => !event.broadcast).slice(-20))}`);
      });
    },
    readToken,
    async cleanup(pageIds = []) {
      await program?.stop().catch(() => {});
      const token = await readToken();
      if (token) {
        const http = await requester();
        const headers = { Authorization: `Bearer ${token}` };
        for (const pageId of pageIds) {
          await http.delete(`${SERVICE}/api/agent/pages/${pageId}`, { headers }).catch(() => {});
        }
        await http.delete(`${SERVICE}/api/agent`, { headers }).catch(() => {});
      }
      await rm(dir, { recursive: true, force: true }).catch(() => {});
    },
  };
}
