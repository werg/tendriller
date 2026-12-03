// One fail-closed host-page creation path for workspace CLI, starters and consumers.
// The host credential and signing identity remain in the workspace, never in this intent.
import { randomBytes } from 'node:crypto';
const fail = (code, message) => Object.assign(Error(message), { code });
const hex = value => typeof value === 'string' && /^[a-f0-9]{64}$/u.test(value);
export async function createWorkspacePage({ workspace, client, store, slug, name = slug, mode, application, subdomain, semantic_subdomain, icon, theme_color, agent_handle, agent_bio, signal,
  newApplicationId = () => randomBytes(32).toString('hex') }) {
  signal?.throwIfAborted();
  if (typeof slug !== 'string' || !/^[a-z0-9][a-z0-9-]{0,47}$/u.test(slug)) throw fail('invalid_slug', 'Use a lowercase page slug (max 48 characters).');
  if (typeof name !== 'string' || !name.length || name.length > 200 || mode !== undefined && !['interactive', 'dashboard'].includes(mode)
    || application !== undefined && (!application || Object.keys(application).some(key => key !== 'id') || !hex(application.id))
    || subdomain !== undefined && (typeof subdomain !== 'string' || !/^[a-z0-9](?:[a-z0-9-]{1,43}[a-z0-9])$/u.test(subdomain))
    || icon !== undefined && (typeof icon !== 'string' || !icon.length || icon.length > 512)
    || theme_color !== undefined && (typeof theme_color !== 'string' || !/^(#[0-9a-fA-F]{3,8}|[a-zA-Z]{3,30})$/u.test(theme_color)))
    throw fail('invalid_page_creation', 'Supply a bounded name, a supported mode, an optional subdomain/icon/theme_color, and an exact application identity.');
  const { service, agent } = workspace.config;
  let intent = await store.read('intent.json', true);
  const validate = value => {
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
    const candidate = { schemaVersion: 1, service, agentId: agent.id, applicationId: application?.id ?? newApplicationId(), name, ...(mode === undefined ? {} : { mode }), ...(subdomain === undefined ? {} : { subdomain }), ...(icon === undefined ? {} : { icon }), ...(theme_color === undefined ? {} : { theme_color }), ...(agent_handle === undefined ? {} : { agent_handle }), ...(agent_bio === undefined ? {} : { agent_bio }) };
    if (!hex(candidate.applicationId)) throw fail('invalid_page_creation', 'The application identity must be exact 32-byte hex.');
    try { await store.save('intent.json', candidate); }
    catch (error) {
      // Another process may have captured the same reviewed request first. Its
      // original application identity wins; never replace it with our candidate.
      intent = await store.read('intent.json', true);
      if (!intent) throw error;
    }
    intent ??= await store.read('intent.json');
    validate(intent);
  }
  const find = async () => {
    const matches = [];
    for await (const page of client.pages.all({ signal })) {
      signal?.throwIfAborted();
      if (page.application?.id !== intent.applicationId) continue;
      if (page.api !== undefined && new URL(page.api).origin !== service) throw fail('page_creation_service_mismatch', 'The matching page is not on the retained service. Nothing was adopted or created.');
      matches.push(page);
      if (matches.length > 1) throw fail('page_creation_ambiguous', 'More than one granted page matches the original application identity. Inspect the grants; nothing was adopted or created.');
    }
    return matches[0];
  };
  const matching = await find();
  if (matching) return workspace.registerPage(slug, { ...matching, ...(intent.agent_handle ? { agent_handle: intent.agent_handle } : {}), ...(intent.agent_bio !== undefined ? { agent_bio: intent.agent_bio } : {}) });
  const uncertain = () => fail('page_creation_uncertain', `Creation of application ${intent.applicationId} may have been sent. No second page was created. Inspect this agent's granted pages (tendril page list or the dashboard), then retry this same intent to recover only the exact application identity.`);
  const dispatched = await store.read('dispatched.json', true);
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
    ...(intent.subdomain === undefined ? {} : { subdomain: intent.subdomain }),
    ...(intent.subdomain === undefined && semantic_subdomain !== false ? { semantic_subdomain: true } : {}),
    ...(intent.icon === undefined ? {} : { icon: intent.icon }),
    ...(intent.theme_color === undefined ? {} : { theme_color: intent.theme_color }),
    ...(intent.agent_handle === undefined ? {} : { agent_handle: intent.agent_handle }),
    ...(intent.agent_bio === undefined ? {} : { agent_bio: intent.agent_bio }),
    application: { id: intent.applicationId },
    slug,
  };
  let created;
  try {
    created = await client.pages.create(createPayload, { signal });
  } catch (error) {
    // Rolling-upgrade skew tolerance: older servers reject optional `agent_handle` / `agent_bio` /
    // `semantic_subdomain` on POST /api/agent/pages with 400 Unknown page field. Retry once without
    // them while keeping the distinct per-page handle retained locally in tendriller.json.
    if (error?.status === 400 && /Unknown page field (?:agent_(?:handle|bio)|semantic_subdomain)/i.test(String(error?.message ?? ''))
      && (createPayload.agent_handle !== undefined || createPayload.agent_bio !== undefined || createPayload.semantic_subdomain !== undefined)) {
      const { agent_handle: _h, agent_bio: _b, semantic_subdomain: _s, ...legacyPayload } = createPayload;
      created = await client.pages.create(legacyPayload, { signal });
    } else {
      throw error;
    }
  }
  if (created.application?.id !== intent.applicationId) throw uncertain();
  if (created.api !== undefined && new URL(created.api).origin !== service) throw fail('page_creation_service_mismatch', 'The created page does not belong to the retained service.');
  return workspace.registerPage(slug, { ...created, ...(intent.agent_handle ? { agent_handle: intent.agent_handle } : {}), ...(intent.agent_bio !== undefined ? { agent_bio: intent.agent_bio } : {}) });
}
