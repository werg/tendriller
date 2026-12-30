// `tendril agent run` opens the page as an administrator device so it can admit
// new devices and publish checkpoints once setup entries settle. It runs no
// process, network, compute or build service: every browser runs its own operations.
import { openNativePage } from '@tendriller/kit/native-page';
import { osSettlement } from '@tendriller/kit/helpers/os-settlement';
import type { PageContext } from '@tendriller/kit/local';
import { definition, imports, topics } from './domain.ts';
export { definition, imports, topics };

function reportFailure(context: PageContext, code: string, error: unknown): void {
  if (!context.report) { console.error(code, error); return; }
  context.report({ error: { code, message: String((error as Error | undefined)?.message ?? error).slice(0, 300) } });
}

export const openPage = async (context: PageContext) => {
  const owner = await openNativePage(context, { definition, imports, topics, derive: 'submitters', settlement: osSettlement });
  // Publish a checkpoint once the setup entries reach a final cut so
  // cold visitors boot straight from a verified checkpoint bundle (zero historical replay).
  const ensureOsCheckpoint = async (attempt = 0): Promise<void> => {
    try {
      if (owner.app.status?.phase === 'closed') return;
      await owner.app.sync?.();
      const published = await owner.app.publishCheckpoint?.();
      if (Array.isArray(published) && published.length > 0) {
        context.report?.({ state: 'os_checkpoint_published', throughMs: published[0]?.claim?.throughMs ?? null });
        return;
      }
      if (attempt < 4) {
        const slack = owner.app.session?.finality?.()?.policy?.quietMs ?? 60_000;
        const waitMs = Math.min(Math.max(15_000, slack + 3_000), 130_000);
        const timer = setTimeout(() => { void ensureOsCheckpoint(attempt + 1); }, waitMs);
        timer.unref?.();
      }
    } catch (error) { reportFailure(context, 'os_checkpoint_failed', error); }
  };
  setTimeout(() => { void ensureOsCheckpoint(0); }, 0);
  return owner;
};
