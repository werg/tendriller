import { fetchBroadcasts } from '@tendriller/core';
import { acknowledgeReleaseAdvisory } from './release-channels.mjs';
import { workspaceReleaseAdvisories } from './upgrade-advisories.mjs';
import { acknowledgeAllWorkspaceBroadcasts, acknowledgeWorkspaceBroadcast, detectWorkspaceVersions, syncWorkspaceBroadcasts } from './workspace.mjs';

/** Merged display for two independent feeds. Keep acknowledgement and verification scoped to their source. */
export async function workspaceBroadcastFeed(workspace, /** @type {{ server?: string, audience?: import('../../../contract/broadcasts.d.mts').BroadcastAudience, acknowledgeId?: string, acknowledgeAll?: boolean, acknowledgeAdvisoryId?: string, all?: boolean, cached?: boolean, fetcher?: typeof fetch, signal?: AbortSignal }} */ {
  server, audience, acknowledgeId, acknowledgeAll, acknowledgeAdvisoryId, all, cached, fetcher, signal,
} = {}) {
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
    if (!workspace) return fetchBroadcasts(server, { audience, verifyKeys: 'discover', fetch: fetcher, signal });
    try {
      return await syncWorkspaceBroadcasts(workspace, { signal, all, remote: !cached, versions });
    } catch (error) {
      if (cached || signal?.aborted) throw error;
      return { ...await syncWorkspaceBroadcasts(workspace, { remote: false, versions }), offline: true };
    }
  };
  const [hostResult, releaseChannel] = await Promise.all([
    /** @type {Promise<{ value?: any, error?: any }>} */ (hostFeed().then(value => ({ value }), error => ({ error }))),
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
