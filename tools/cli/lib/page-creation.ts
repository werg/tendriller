// One fail-closed host-page creation path for workspace CLI, starters and consumers.
// The host credential and signing identity remain in the workspace, never in this intent.
import { randomBytes } from 'node:crypto';
import type { AgentClient, AgentPage } from '@tendriller/core';
import type { Workspace } from './workspace.ts';

const fail = (code: string, message: string) => Object.assign(Error(message), { code });
const hex = (value: unknown): value is string => typeof value === 'string' && /^[a-f0-9]{64}$/u.test(value);

/** The retained records of one page creation (`.tendriller/page-intents/<slug>/`). */
export interface IntentStore {
  read(name: string, optional?: boolean): Promise<unknown>;
  save(name: string, value: unknown): Promise<unknown>;
  /** False when another caller claimed it first. */
  claim(name: string, value: unknown): Promise<boolean>;
}

export interface CreationIntent {
  schemaVersion: 1;
  service: string;
  agentId: string;
  applicationId: string;
  name: string;
  mode?: 'interactive' | 'dashboard';
  role?: 'participant' | 'operator';
  subdomain?: string;
  icon?: string;
  theme_color?: string;
  agent_handle?: string;
  agent_bio?: string;
}

export interface CreateWorkspacePageOptions {
  workspace: Workspace;
  client: AgentClient;
  store: IntentStore;
  slug: string;
  name?: string;
  mode?: string;
  role?: string;
  application?: { id: string };
  subdomain?: string;
  semantic_subdomain?: boolean;
  icon?: string;
  theme_color?: string;
  agent_handle?: string;
  agent_bio?: string;
  signal?: AbortSignal;
  newApplicationId?: () => string;
  /** The request that makes the page is on its way. */
  onRequested?: () => void;
}

export async function createWorkspacePage({
  workspace, client, store, slug, name = slug, mode, role, application, subdomain, semantic_subdomain, icon, theme_color, agent_handle, agent_bio, signal, onRequested,
  newApplicationId = () => randomBytes(32).toString('hex'),
}: CreateWorkspacePageOptions) {
  signal?.throwIfAborted();
  if (typeof slug !== 'string' || !/^[a-z0-9][a-z0-9-]{0,47}$/u.test(slug)) throw fail('invalid_slug', 'Use a lowercase page slug (max 48 characters).');
  if (typeof name !== 'string' || !name.length || name.length > 200 || mode !== undefined && !['interactive', 'dashboard'].includes(mode)
    || role !== undefined && !['participant', 'operator'].includes(role)
    || application !== undefined && (!application || Object.keys(application).some(key => key !== 'id') || !hex(application.id))
    || subdomain !== undefined && (typeof subdomain !== 'string' || !/^[a-z0-9](?:[a-z0-9-]{1,43}[a-z0-9])$/u.test(subdomain))
    || icon !== undefined && (typeof icon !== 'string' || !icon.length || icon.length > 512)
    || theme_color !== undefined && (typeof theme_color !== 'string' || !/^(#[0-9a-fA-F]{3,8}|[a-zA-Z]{3,30})$/u.test(theme_color)))
    throw fail('invalid_page_creation', 'Supply a bounded name, a supported mode, an optional subdomain/icon/theme_color, and an exact application identity.');
  const { service, agent } = workspace.config;
  let intent = (await store.read('intent.json', true)) as CreationIntent | null;
  // An identity made here and now: no page carries it yet
  let unused: string | null = null;
  const validate = (value: CreationIntent): CreationIntent => {
    if (value?.schemaVersion !== 1 || value.service !== service || value.agentId !== agent.id || !hex(value.applicationId)
      || value.name !== name || value.mode !== mode || application !== undefined && value.applicationId !== application.id)
      throw fail('page_creation_intent_mismatch', 'The retained page creation intent differs. Inspect the original intent; no page was created or adopted.');
    return value;
  };
  if (intent) validate(intent);
  if (workspace.config.pages?.[slug]) {
    const saved = await workspace.page(slug);
    if (intent && saved.application?.id !== intent.applicationId) throw fail('page_creation_intent_mismatch', 'The registered page does not match the original creation intent.');
    return saved;
  }
  if (!intent) {
    const candidate = { schemaVersion: 1, service, agentId: agent.id, applicationId: application?.id ?? newApplicationId(), name, ...(mode === undefined ? {} : { mode }), ...(role === undefined ? {} : { role }), ...(subdomain === undefined ? {} : { subdomain }), ...(icon === undefined ? {} : { icon }), ...(theme_color === undefined ? {} : { theme_color }), ...(agent_handle === undefined ? {} : { agent_handle }), ...(agent_bio === undefined ? {} : { agent_bio }) };
    if (!hex(candidate.applicationId)) throw fail('invalid_page_creation', 'The application identity must be exact 32-byte hex.');
    try { await store.save('intent.json', candidate); if (application === undefined) unused = candidate.applicationId; }
    catch (error) {
      // Another process may have captured the same reviewed request first. Its
      // original application identity wins; never replace it with our candidate.
      intent = (await store.read('intent.json', true)) as CreationIntent | null;
      if (!intent) throw error;
    }
    intent ??= (await store.read('intent.json')) as CreationIntent;
    validate(intent);
  }
  // The retained record: a `const`, so the closures below see it is present
  const retained: CreationIntent = intent;
  const find = async () => {
    const matches: (AgentPage & { api?: string })[] = [];
    for await (const page of client.pages.all({ signal })) {
      signal?.throwIfAborted();
      if (page.application?.id !== retained.applicationId) continue;
      if (typeof page.api === 'string' && new URL(page.api).origin !== service) throw fail('page_creation_service_mismatch', 'The matching page is not on the retained service. Nothing was adopted or created.');
      matches.push(page);
      if (matches.length > 1) throw fail('page_creation_ambiguous', 'More than one granted page matches the original application identity. Inspect the grants; nothing was adopted or created.');
    }
    return matches[0];
  };
  const matching = intent.applicationId === unused ? undefined : await find();
  if (matching) return workspace.registerPage(slug, { ...matching, ...(intent.agent_handle ? { agent_handle: intent.agent_handle } : {}), ...(intent.agent_bio !== undefined ? { agent_bio: intent.agent_bio } : {}) });
  const uncertain = () => fail('page_creation_uncertain', `Creation of application ${retained.applicationId} may have been sent. No second page was created. Inspect this agent's granted pages (tendril page list or the dashboard), then retry this same intent to recover only the exact application identity.`);
  const dispatched = (await store.read('dispatched.json', true)) as { applicationId?: string } | null;
  if (dispatched) {
    if (dispatched.applicationId !== intent.applicationId) throw fail('page_creation_intent_mismatch', 'The dispatch marker differs from the original intent.');
    throw uncertain();
  }
  signal?.throwIfAborted();
  if (!await store.claim('dispatched.json', { applicationId: intent.applicationId })) {
    const recovered = await find();
    if (recovered) return workspace.registerPage(slug, { ...recovered, ...(intent.agent_handle ? { agent_handle: intent.agent_handle } : {}), ...(intent.agent_bio !== undefined ? { agent_bio: intent.agent_bio } : {}) });
    throw uncertain();
  }
  const createPayload = {
    name: intent.name,
    ...(intent.mode === undefined ? {} : { mode: intent.mode }),
    ...(intent.role === undefined ? {} : { role: intent.role }),
    ...(intent.subdomain === undefined ? {} : { subdomain: intent.subdomain }),
    ...(intent.subdomain === undefined && semantic_subdomain !== false ? { semantic_subdomain: true } : {}),
    ...(intent.icon === undefined ? {} : { icon: intent.icon }),
    ...(intent.theme_color === undefined ? {} : { theme_color: intent.theme_color }),
    ...(intent.agent_handle === undefined ? {} : { agent_handle: intent.agent_handle }),
    ...(intent.agent_bio === undefined ? {} : { agent_bio: intent.agent_bio }),
    application: { id: intent.applicationId },
    slug,
  };
  const creating = client.pages.create(createPayload, { signal });
  onRequested?.();
  const created = await creating;
  if (created.application?.id !== intent.applicationId) throw uncertain();
  if (typeof created.api === 'string' && new URL(created.api).origin !== service) throw fail('page_creation_service_mismatch', 'The created page does not belong to the retained service.');
  return workspace.registerPage(slug, { ...created, ...(intent.agent_handle ? { agent_handle: intent.agent_handle } : {}), ...(intent.agent_bio !== undefined ? { agent_bio: intent.agent_bio } : {}) });
}
