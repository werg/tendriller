import { fetchBroadcasts } from '@tendriller/core';
import type { BroadcastAudience } from '../../../contract/broadcasts.ts';
import { acknowledgeReleaseAdvisory } from './release-channels.ts';
import { workspaceReleaseAdvisories } from './upgrade-advisories.ts';
import { acknowledgeAllWorkspaceBroadcasts, acknowledgeWorkspaceBroadcast, detectWorkspaceVersions, syncWorkspaceBroadcasts } from './workspace.ts';
import type { Workspace } from './workspace.ts';

export interface WorkspaceBroadcastFeedOptions {
  server?: string;
  audience?: BroadcastAudience;
  acknowledgeId?: string;
  acknowledgeAll?: boolean;
  acknowledgeAdvisoryId?: string;
  all?: boolean;
  cached?: boolean;
  fetcher?: typeof fetch;
  signal?: AbortSignal;
}

/** Merged display for two independent feeds. Keep acknowledgement and verification scoped to their source. */
export async function workspaceBroadcastFeed(
  workspace: Workspace | null | undefined,
  { server, audience, acknowledgeId, acknowledgeAll, acknowledgeAdvisoryId, all, cached, fetcher, signal }: WorkspaceBroadcastFeedOptions = {},
) {
  const acknowledgeModes = [acknowledgeId !== undefined, acknowledgeAdvisoryId !== undefined, Boolean(acknowledgeAll)]
    .filter(Boolean).length;
  if (acknowledgeModes > 1) {
    throw Object.assign(new Error('Choose one acknowledgement mode.'), { code: 'broadcast_ack_conflict', exit: 64 });
  }
  if (acknowledgeAdvisoryId !== undefined) return acknowledgeReleaseAdvisory(workspace, acknowledgeAdvisoryId);
  if (workspace && acknowledgeAll) {
    return { scope: 'host-local', ...await acknowledgeAllWorkspaceBroadcasts(workspace, { signal }) };
  }
  if (workspace && acknowledgeId !== undefined) {
    return { scope: 'host-local', ...await acknowledgeWorkspaceBroadcast(workspace, acknowledgeId) };
  }
  if (acknowledgeModes) {
    throw Object.assign(new Error('Open a workspace to acknowledge a host broadcast.'), { code: 'workspace_required', exit: 64 });
  }
  const versions = workspace ? await detectWorkspaceVersions(workspace.root, workspace.config.kit) : undefined;
  const hostFeed = async () => {
    if (!workspace) return fetchBroadcasts(server as string, { audience, verifyKeys: 'discover', fetch: fetcher, signal });
    try {
      return await syncWorkspaceBroadcasts(workspace, { signal, all, remote: !cached, versions });
    } catch (error) {
      if (cached || signal?.aborted) throw error;
      return { ...await syncWorkspaceBroadcasts(workspace, { remote: false, versions }), offline: true };
    }
  };
  const [hostResult, releaseChannel] = await Promise.all([
    hostFeed().then(
      value => ({ value }),
      (error: { code?: string; message?: string }) => ({ error }),
    ) as Promise<{ value?: Awaited<ReturnType<typeof hostFeed>>; error?: { code?: string; message?: string } }>,
    workspaceReleaseAdvisories(workspace, {
      refreshChannel: !cached, versions, fetcher, signal, ...(audience ? { audiences: [audience] } : {}),
    }),
  ]);
  if (hostResult.error && (!releaseChannel || signal?.aborted)) throw hostResult.error;
  const host = hostResult.value ?? {
    active: [], all: [], rejected: [], offline: true,
    error: { code: hostResult.error?.code ?? 'broadcasts_unavailable', message: hostResult.error?.message ?? 'Could not read the host feed.' },
  };
  return { ...host, scope: 'host-local', ...(releaseChannel ? { releaseChannel } : {}) };
}
