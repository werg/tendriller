// Which responses carry code, and whether one is the file that was signed.
import { expectedPlatformFile, platformDigest } from '../../contract/platform-manifest.ts';
import type { PlatformManifest } from '../../contract/platform-manifest.ts';
import { pageBase } from './documents.ts';
import type { FileState } from './verdict.ts';

const PLATFORM = /\/_tendril\/(?:(?:sdk|runtime|assets)\/|sw\.js$)|^\/verify\//u;
const CODE_TYPE = /^(?:application\/wasm|(?:text|application)\/(?:x-)?(?:java|ecma)script)\b/iu;

/** Whether a path is one where the platform has its files. Spelled with escapes, it still is. */
export function platformPath(pathname: string): boolean {
  try { return PLATFORM.test(decodeURIComponent(pathname)); } catch { return true; }
}

/** Whether a response is something that runs: a script, a Worker's script (browsers call it a script too), or WebAssembly. */
export const isCode = (type: string, contentType: string | null): boolean => type === 'script' || CODE_TYPE.test(contentType?.trim() ?? '');

/** The path under which the release lists a file, or the path as it is. */
export function fileName(manifest: PlatformManifest, pathname: string): string {
  return expectedPlatformFile(manifest, pathname, { pageBase: pageBase(pathname) })?.canonicalPath ?? pathname;
}

export function compareFile(manifest: PlatformManifest, pathname: string, bytes: Uint8Array): Extract<FileState, 'matches' | 'differs' | 'unlisted'> {
  const expected = expectedPlatformFile(manifest, pathname, { pageBase: pageBase(pathname) });
  if (!expected) return 'unlisted';
  return bytes.byteLength === expected.size && platformDigest(bytes) === expected.sha256 ? 'matches' : 'differs';
}
