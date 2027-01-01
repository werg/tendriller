// Files outside a workspace that the CLI shares with people and other programs: harness settings, config layers, Hub pointers.
import { execFileSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { appendFile, chmod, mkdir, readFile, realpath, rename, stat, writeFile } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';

const absent = (error: unknown): undefined => {
  if ((error as { code?: unknown } | null)?.code === 'ENOENT') return undefined;
  throw error;
};

/** Replace a file whole. A file that is there keeps its permissions, and a link to it stays a link (dotfiles are often linked). */
export async function replaceFile(path: string, content: string): Promise<void> {
  const target = await realpath(path).catch(absent) ?? path;
  const mode = (await stat(target).catch(absent))?.mode;
  await mkdir(dirname(target), { recursive: true });
  const next = `${target}.${randomBytes(4).toString('hex')}.tmp`;
  await writeFile(next, content, { flag: 'wx', ...(mode === undefined ? {} : { mode: mode & 0o777 }) });
  if (mode !== undefined) await chmod(next, mode & 0o777);
  await rename(next, target);
}

/** A JSON object in a file, or undefined without the file. */
export async function readJsonObject(path: string): Promise<Record<string, unknown> | undefined> {
  const text = await readFile(path, 'utf8').catch(absent);
  if (text === undefined) return undefined;
  const value = JSON.parse(text) as unknown;
  if (typeof value !== 'object' || value === null || Array.isArray(value)) throw Error('Expected a JSON object');
  return value as Record<string, unknown>;
}

/**
 * Keep a file of this machine, and its replacements under way, out of Git through `.git/info/exclude`, without touching
 * the tracked `.gitignore`. Says whether Git now ignores it.
 */
export async function excludeFromGit(repoDir: string, file: string): Promise<boolean> {
  const git = (...args: string[]): string => execFileSync('git', args, { cwd: repoDir, encoding: 'utf8', timeout: 5000, stdio: ['ignore', 'pipe', 'ignore'] }).trim();
  try {
    const exclude = join(resolve(repoDir, git('rev-parse', '--git-common-dir')), 'info', 'exclude');
    const existing = await readFile(exclude, 'utf8').catch(absent) ?? '';
    const lines = new Set(existing.split(/\r?\n/u).map(line => line.trim()));
    const missing = [file, `${file}.*.tmp`].filter(pattern => !lines.has(pattern));
    if (missing.length > 0) {
      await mkdir(dirname(exclude), { recursive: true });
      await appendFile(exclude, `${existing && !existing.endsWith('\n') ? '\n' : ''}${missing.join('\n')}\n`);
    }
    // `check-ignore` fails when one of them is not ignored
    for (const path of [file, `${file}.00000000.tmp`]) git('check-ignore', '--', path);
    return true;
  } catch {
    return false;
  }
}
