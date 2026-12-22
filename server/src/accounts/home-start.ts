import { brand } from "../brand";
import type { Env } from '../env';
import { listAccountPages, listSharedPages } from '../page-lifecycle';

export function starterAgentPrompt(origin: string): string {
  return `Read ${origin}/agent.md and build me an app on ${brand().name} (service: ${origin}). Ask me what I want to build, verify readiness, set up the workspace if needed, and deliver the ready page URL.`;
}

// Available to the signed-in owner before any log exists. The index knows
// account pages only. Private bookmarks stay in the encrypted directory.
export async function recentAccountPages(env: Env, accountId: string, homeId: string | null) {
  const [owned, shared] = await Promise.all([
    listAccountPages(env, accountId, { state:'active', sort:'last_active', limit:7 }),
    listSharedPages(env, accountId, 7),
  ]);
  const pages = [...owned.pages, ...shared]
    .filter(page => page.id !== homeId && page.lifecycle === 'active')
    .sort((a,b) => b.last_active_at - a.last_active_at)
    .slice(0, 6).map(page => ({ id:page.id, name:page.name || page.slug || page.id }));
  return pages;
}
