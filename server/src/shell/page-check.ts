// Whether a page builds from its source, for a hosted connection: the session reads the files, with
// those of the pages it builds on, and the shell runner compiles them (runner.ts).
import type { PageBuildProblem } from '../../../contract/page-build.ts';
import type { SourceRepo } from '../../../contract/source.ts';
import { readBuildFiles } from '../../../contract/source-upstreams.ts';
import { HttpError } from '../http.ts';
import type { ShellRunnerBinding } from './lane.ts';

/** What one call between Workers carries is limited to 32 MiB. */
const SOURCE_BYTES = 24 * 1024 * 1024;

export interface PageSource { readonly commitSha: string; readonly files: ReadonlyMap<string, Uint8Array> }
export interface PageCheck {
  readonly ok: boolean;
  readonly commitSha: string;
  readonly problems: readonly PageBuildProblem[];
  /** What it would publish. */
  readonly files?: readonly { readonly path: string; readonly size: number }[];
  readonly treeRoot?: string;
}

export async function readPageSource(repo: SourceRepo, ref?: string): Promise<PageSource> {
  const { files, commit } = await readBuildFiles(repo, ref);
  const bytes = [...files.values()].reduce((sum, file) => sum + file.bytes.byteLength, 0);
  if (bytes > SOURCE_BYTES) {
    throw new HttpError(409, 'needs_own_device', `This page has ${Math.ceil(bytes / 1024 / 1024)} MB of source, more than is built here. Build it on a device: tendril check with the CLI.`);
  }
  return { commitSha: commit.sha, files: new Map([...files].map(([path, file]) => [path, file.bytes])) };
}

export async function checkPageSource(runner: ShellRunnerBinding, { commitSha, files }: PageSource): Promise<PageCheck> {
  const { ok, problems, built } = await runner.build(files);
  return {
    ok, commitSha, problems,
    ...(built?.files ? { files: built.files.map(({ path, size }) => ({ path, size })) } : {}),
    ...(built?.treeRoot ? { treeRoot: built.treeRoot } : {}),
  };
}
