// Who sent a commit to the page's `source` repository, by what the page's log proves. The author and
// committer inside a Git commit are text anyone may write. The command that stored the commit is
// signed by its sender's key, and the session checked that signature before it folded the command.
import type { LogHistoryPage } from '@chronolog/peer-session/log-service';
import { principalIdOf } from '@tendriller/core/principal';
import { SOURCE_TOPIC } from '@tendriller/core/source';

type History = (options: { topics: readonly string[]; cursor?: string; limit?: number; tail?: boolean }) => Promise<Pick<LogHistoryPage, 'commands' | 'next' | 'more'>>;

/**
 * Whether the holder of `publicKey` sent commit `sha` to the page. False also where the history this
 * device holds does not say so (an older part may have been dropped for a checkpoint).
 */
export async function sentCommit(session: object | undefined, sha: string, publicKey: string): Promise<boolean> {
  const history = (session as { history?: History } | undefined)?.history;
  const me = principalIdOf(publicKey);
  if (typeof history !== 'function' || !me) return false;
  const read: History = options => history.call(session, options);
  const carries = ({ commands }: Awaited<ReturnType<History>>): boolean => commands.some(command =>
    command.authorHex === me && command.parts.some(part => {
      const input = part.input as { action?: unknown; commits?: readonly { sha?: unknown }[] } | null | undefined;
      return part.topic === SOURCE_TOPIC && part.outcome === 'accepted' && input?.action === 'push'
        && Array.isArray(input.commits) && input.commits.some(commit => commit?.sha === sha);
    }));
  // The commit to publish is mostly a recent one
  const recent = await read({ topics: [SOURCE_TOPIC], limit: 64, tail: true });
  if (carries(recent)) return true;
  if (!recent.more) return false;
  for (let cursor: string | undefined; ;) {
    const page = await read({ topics: [SOURCE_TOPIC], limit: 256, ...(cursor === undefined ? {} : { cursor }) });
    if (carries(page)) return true;
    if (!page.more || page.next === cursor) return false;
    cursor = page.next;
  }
}
