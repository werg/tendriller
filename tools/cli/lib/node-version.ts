// The Node this CLI runs on when installed from npm. The standalone `tendril` binary carries its own pinned Node, so this
// only refuses an npm install on an older Node, before anything else loads, with a message naming what to do instead.
// Import nothing but old `node:` modules: it must load on any Node old enough to need refusing.
import { statSync } from 'node:fs';
import { delimiter, join } from 'node:path';

export const MINIMUM_NODE_MAJOR = 24;
export const BINARY_INSTALL_GUIDE = 'https://tendriller.dev/docs/tools/CLI.md#install';

/** The standalone binary holds a whole Node, so it is far larger than any npm script or shell wrapper of the same name. */
const STANDALONE_MIN_BYTES = 20 * 1024 * 1024;

export interface NodeVersionProblem {
  code: 'node_unsupported';
  message: string;
  node: string;
  required: string;
  standalone?: string;
}

export interface NodeVersionCheckOptions {
  otherRuntime?: boolean;
  standalone?: string | null;
}

interface GlobalWithDeno {
  Deno?: unknown;
}

/** A standalone `tendril` binary this shell also has, which an npm copy earlier on PATH hides; null when there is none. */
export function hiddenStandaloneBinary(env: NodeJS.ProcessEnv = process.env, platform: NodeJS.Platform = process.platform): string | null {
  const windows = platform === 'win32', name = windows ? 'tendril.exe' : 'tendril';
  const installed = windows ? (env.LOCALAPPDATA ? join(env.LOCALAPPDATA, 'Programs', 'tendril') : '') : (env.HOME ? join(env.HOME, '.local', 'bin') : '');
  for (const directory of [...String(env.PATH || env.Path || '').split(delimiter), installed]) {
    if (!directory) continue;
    try {
      const file = statSync(join(directory, name));
      if (file.isFile() && file.size >= STANDALONE_MIN_BYTES) return join(directory, name);
    } catch { /* not here */ }
  }
  return null;
}

/** The refusal for this Node version, or null when it is supported (Bun and Deno report their own compatibility version). */
export function nodeVersionProblem(
  version: string = process.versions.node,
  command = 'tendril',
  {
    otherRuntime = Boolean(process.versions.bun || (globalThis as GlobalWithDeno).Deno),
    standalone = hiddenStandaloneBinary(),
  }: NodeVersionCheckOptions = {},
): NodeVersionProblem | null {
  if (otherRuntime) return null;
  const major = Number.parseInt(String(version).replace(/^v/u, '').split('.')[0] ?? '', 10);
  if (Number.isInteger(major) && major >= MINIMUM_NODE_MAJOR) return null;
  return {
    code: 'node_unsupported',
    message: `${command} needs Node ${MINIMUM_NODE_MAJOR} or newer when installed with npm; this is Node ${version}. ` +
      (standalone
        ? `The standalone tendril binary, which carries its own Node, is installed at ${standalone}, but this npm copy comes first on PATH: run that one, and take node_modules/.bin off PATH.`
        : `Install the standalone tendril binary instead (it carries its own Node): ${BINARY_INSTALL_GUIDE}, ` +
          `or upgrade Node to ${MINIMUM_NODE_MAJOR}+ and reinstall the kit.`),
    node: String(version),
    required: `>=${MINIMUM_NODE_MAJOR}`,
    ...(standalone ? { standalone } : {}),
  };
}

/** Exit with the CLI's JSON error shape when this Node is too old. */
export function requireSupportedNode(command = 'tendril'): void {
  const problem = nodeVersionProblem(process.versions.node, command);
  if (!problem) return;
  process.stderr.write(JSON.stringify({ error: problem }) + '\n');
  process.exit(1);
}
