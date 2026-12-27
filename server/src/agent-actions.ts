import { brand } from './brand';
import { isJsonRecord, parseJson, parseJsonAs } from '../../contract/json.ts';
import { missingIdentity } from './accounts/required-identity';
import { serviceSession } from './accounts/auth';
import { renderAuthControls } from './accounts/local-auth';
import { setAccountName, validName } from './accounts/names';
import { revokeGrant } from './accounts/oauth-data';
import { removeOwnedPage, setAutoDeleteArchived, setDefaultParanoid } from './accounts/pages-api';
import { servicePage } from './accounts/ui';
import { scopesForAgentRole, type AgentGrantRole } from './access';
import {
  createJoinCode,
  listAccountAgents,
  revokeAgent,
  setAgentGrant,
  setPagePrimaryAgent,
  type GrantedAgent,
} from './agents';
import {
  connectAccountCustomDomain,
  deleteAccountCustomDomain,
  verifyAccountCustomDomain,
} from './custom-domains';
import type { Env } from './env';
import { clearHomeTendril, setHomeTendril } from './home-tendrils';
import { HttpError, isPlainObject, json, readBody, readJson, toErrorResponse } from './http';
import { AGENT_ID_RE, TENDRIL_ID_RE } from './ids';
import { revokeOutboundConnection } from './oauth-outbound/routes';
import { allocateFork, purgeTransitoryChildren } from './owner-pages';
import {
  archivePage,
  bulkLifecycle,
  restorePage,
  runQuotaCheck,
  setPinned,
  startOverPage,
} from './page-lifecycle';
import { requireWritesOpen } from './service-state';
import { setPageSubdomain } from './subdomains';
import { attachCloudAgentToPage, detachCloudAgentFromPage } from './cloud-agents/service';
import { deletePageAiConfig, upsertPageAiConfig } from './page-ai/service';
import { provisionHomeWithSteward } from './steward';
import { dispatchTeamsAction, normalizeRoutePath, validateTeamSlug } from './teams';
import { barePageUrl, publicBase } from './urls';

export type AgentDelegation = 'scoped' | 'review' | 'trusted';
export const AGENT_DELEGATIONS: readonly AgentDelegation[] = ['scoped', 'review', 'trusted'];
export const DELEGATION_RANK: Record<AgentDelegation, number> = { scoped: 0, review: 1, trusted: 2 };
export const delegationManagePath = '/review-agent/delegation';

export function validDelegation(value: unknown): AgentDelegation {
  if (value === 'scoped' || value === 'review' || value === 'trusted') return value;
  throw new HttpError(400, 'invalid_delegation', 'Delegation must be scoped, review, or trusted.');
}

export interface ActionPrincipal {
  kind: 'agent' | 'mcp';
  id: string;
  principal: string;
  accountId: string;
  label: string;
  delegation: AgentDelegation;
}

type ActionParamValue = string | number | boolean | null | undefined | Record<string, unknown>;
type ActionParams = Record<string, ActionParamValue>;
type RawActionObject = { [key: string]: unknown };

interface PageActionBody {
  version?: ActionParamValue;
  allow_member_agents?: ActionParamValue;
  op?: ActionParamValue;
  link_id?: ActionParamValue;
  label?: ActionParamValue;
  expires_in?: ActionParamValue;
  account_id?: ActionParamValue;
  decision?: ActionParamValue;
  grant_id?: ActionParamValue;
  by: string;
}

interface TeamInvitePayload {
  invite_url: string;
  id?: string;
}

interface TeamApiResult {
  invite?: TeamInvitePayload;
  pins?: unknown;
  recoverable?: unknown;
  enabled?: unknown;
  policyChanged?: unknown;
  base?: unknown;
  [key: string]: unknown;
}

interface ActionSubmissionBody {
  id?: string;
  state?: string;
  mode?: 'allow' | 'review' | 'blocked' | 'trusted';
  reason?: string;
  next?: string;
  delegation: AgentDelegation;
  action: string;
  params: ActionParams;
  expires?: number;
  reviewUrl?: string;
  managementUrl?: string;
  result?: unknown;
}

export type ActionIntent = {
  action: string;
  params: ActionParams;
};

function isActionParamValue(value: unknown): value is ActionParamValue {
  return value === null || value === undefined || typeof value === 'string' || typeof value === 'number' || typeof value === 'boolean';
}

function isActionIntent(value: unknown): value is ActionIntent {
  return isJsonRecord(value)
    && typeof value.action === 'string'
    && isJsonRecord(value.params)
    && Object.values(value.params).every(isActionParamValue);
}

type ActionRow = {
  id: string;
  account_id: string;
  principal: string;
  label: string;
  intent: string;
  expires: number;
  state: string;
  receipt: string | null;
};

type ActionExecution = {
  receipt: unknown;
  ownerOnlyDisplay?: { heading: string; value: string };
};

interface ActionSpec {
  description: string;
  fields: readonly string[];
  parse(raw: RawActionObject): ActionParams;
  execute(
    env: Env,
    accountId: string,
    actor: string,
    params: ActionParams,
    trusted: boolean,
  ): Promise<ActionExecution>;
}

const TTL_MS = 15 * 60_000;
const HEADERS = { 'Cache-Control': 'no-store' };
const escape = (s: string) => s.replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;');
const bad = (message = 'Choose a supported action and valid arguments.') => new HttpError(400, 'invalid_request', message);

function str(v: unknown, max = 160, field = 'field'): string {
  if (typeof v !== 'string' || /[\p{Cc}\p{Cf}]/u.test(v)) throw bad(`${field} must be a clean string.`);
  const trimmed = v.trim();
  if (!trimmed || trimmed !== v || trimmed.length > max) throw bad(`${field} is invalid.`);
  return trimmed;
}

function optStr(v: unknown, max = 160, field = 'field'): string | undefined {
  return v === undefined ? undefined : str(v, max, field);
}

function optBool(v: unknown, field = 'field'): boolean | undefined {
  if (v === undefined) return undefined;
  if (typeof v !== 'boolean') throw bad(`${field} must be a boolean.`);
  return v;
}

function reqBool(v: unknown, field = 'field'): boolean {
  if (typeof v !== 'boolean') throw bad(`${field} must be a boolean.`);
  return v;
}

function pageIdParam(raw: RawActionObject, key = 'pageId'): string {
  const id = str(raw[key], 12, key);
  if (!TENDRIL_ID_RE.test(id)) throw bad(`${key} must be a 12-character page ID.`);
  return id;
}

function agentIdParam(raw: RawActionObject, key = 'agentId'): string {
  const id = str(raw[key], 32, key);
  if (!AGENT_ID_RE.test(id)) throw bad(`${key} must be a valid agent ID.`);
  return id;
}

function checkAllowedKeys(raw: RawActionObject, allowed: readonly string[]) {
  for (const key of Object.keys(raw)) {
    if (!allowed.includes(key)) throw bad(`Unknown parameter: ${key}`);
  }
}

async function ownedPageCall(
  env: Env,
  accountId: string,
  pageId: string,
  path: string,
  body: PageActionBody,
): Promise<unknown> {
  const owned = await env.ACCOUNTS.prepare('SELECT 1 FROM tendrils WHERE id = ? AND owner_account = ?')
    .bind(pageId, accountId)
    .first();
  if (!owned) throw new HttpError(404, 'not_found', 'No such page');
  const res = await env.TENDRIL.get(env.TENDRIL.idFromName(pageId)).fetch(
    new Request(`https://tendril.internal${path}`, {
      method: 'POST',
      headers: { 'x-account-id': accountId, 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    }),
  );
  if (!res.ok) {
    const err = await res.json<{ error?: { code?: string; message?: string } }>().catch(() => null);
    throw new HttpError(res.status, err?.error?.code || 'page_action_failed', err?.error?.message || 'Page action failed.');
  }
  return res.json<unknown>();
}

async function callTeamApi(
  env: Env,
  accountId: string,
  path: string,
  method: string,
  data?: unknown,
): Promise<TeamApiResult> {
  const res = await dispatchTeamsAction(
    env,
    new Request(publicBase(env) + '/api/' + path, {
      method,
      headers: {
        Origin: publicBase(env),
        ...(data !== undefined ? { 'Content-Type': 'application/json' } : {}),
      },
      ...(data !== undefined ? { body: JSON.stringify(data) } : {}),
    }),
    path,
    accountId,
  );
  if (!res.ok) {
    const err = await res.json<{ error?: { code?: string; message?: string } }>().catch(() => null);
    throw new HttpError(
      res.status,
      err?.error?.code || 'team_action_failed',
      err?.error?.message || 'Check the team settings before retrying.',
    );
  }
  return res.json<TeamApiResult>();
}

const ACTIONS: Record<string, ActionSpec> = {
  // ------------------------------------------------------------------ pages
  'page.delete': {
    description: 'Permanently delete this page from the host (devices keep their local copies)',
    fields: ['pageId'],
    parse(raw) {
      checkAllowedKeys(raw, this.fields);
      return { pageId: pageIdParam(raw) };
    },
    async execute(env, accountId, _actor, p) {
      const pageId = p.pageId as string;
      await removeOwnedPage(env, accountId, pageId);
      return { receipt: { deleted: pageId } };
    },
  },
  'page.archive': {
    description: 'Archive this page to free an active slot (data stays on the host)',
    fields: ['pageId'],
    parse(raw) {
      checkAllowedKeys(raw, this.fields);
      return { pageId: pageIdParam(raw) };
    },
    async execute(env, accountId, actor, p) {
      const result = await archivePage(env, accountId, p.pageId as string, { reason: 'agent', by: actor });
      return { receipt: { page: result } };
    },
  },
  'page.purge': {
    description: 'Delete the host copy of this page (archiving it first if active)',
    fields: ['pageId'],
    parse(raw) {
      checkAllowedKeys(raw, this.fields);
      return { pageId: pageIdParam(raw) };
    },
    async execute(env, accountId, actor, p) {
      const pageId = p.pageId as string;
      const row = await env.ACCOUNTS.prepare('SELECT state FROM tendrils WHERE id = ? AND owner_account = ?')
        .bind(pageId, accountId)
        .first<{ state: string }>();
      if (!row) throw new HttpError(404, 'not_found', 'No such page');
      if (row.state === 'active') await archivePage(env, accountId, pageId, { reason: 'agent', by: actor });
      const results = await bulkLifecycle(env, accountId, 'delete_host_data', [pageId], actor, id =>
        removeOwnedPage(env, accountId, id),
      );
      if (!results[0]?.ok) {
        throw new HttpError(409, results[0]?.error?.code || 'purge_failed', results[0]?.error?.message || 'Could not delete host data.');
      }
      return { receipt: { purged: pageId } };
    },
  },
  'page.purge_transitory_rooms': {
    description: 'Permanently delete all anonymous ephemeral shared rooms forked from this page',
    fields: ['pageId'],
    parse(raw) {
      checkAllowedKeys(raw, this.fields);
      return { pageId: pageIdParam(raw) };
    },
    async execute(env, accountId, _actor, p) {
      const result = await purgeTransitoryChildren(env, accountId, p.pageId as string);
      return { receipt: result };
    },
  },
  'page.ai.configure': {
    description: 'Enable, update, or disable stateless Page AI Compute (/_tendril/ai/*) on this page (Pro/Team/Self-Hosted; supports Workers AI or BYOK keys)',
    fields: ['pageId', 'enabled', 'provider', 'callerPolicy', 'dailyUnitCap', 'allowModelOverride', 'tasks', 'chatModel', 'decideModel', 'imageModel', 'embedModel', 'audioModel'],
    parse(raw) {
      checkAllowedKeys(raw, this.fields);
      const out: ActionParams = { pageId: pageIdParam(raw) };
      if (raw.enabled !== undefined) out.enabled = reqBool(raw.enabled, 'enabled');
      if (raw.provider !== undefined) out.provider = str(raw.provider, 64, 'provider');
      if (raw.callerPolicy !== undefined) out.callerPolicy = str(raw.callerPolicy, 32, 'callerPolicy');
      if (raw.dailyUnitCap !== undefined) {
        const cap = Number(raw.dailyUnitCap);
        if (!Number.isSafeInteger(cap) || cap < 1 || cap > 10_000) throw bad('dailyUnitCap must be an integer 1..10000.');
        out.dailyUnitCap = cap;
      }
      if (raw.allowModelOverride !== undefined) out.allowModelOverride = reqBool(raw.allowModelOverride, 'allowModelOverride');
      if (raw.tasks !== undefined) {
        if (!isPlainObject(raw.tasks)) throw bad('tasks must be an object of booleans.');
        out.tasks = raw.tasks;
      }
      for (const f of ['chatModel', 'decideModel', 'imageModel', 'embedModel', 'audioModel'] as const) {
        if (raw[f] !== undefined) out[f] = str(raw[f], 128, f);
      }
      return out;
    },
    async execute(env, accountId, _actor, p) {
      const pageId = p.pageId as string;
      if (p.enabled === false) {
        const deleted = await deletePageAiConfig(env, accountId, pageId);
        return { receipt: { pageId, enabled: false, deleted } };
      }
      const config = await upsertPageAiConfig(env, accountId, pageId, p);
      return { receipt: { pageId, config } };
    },
  },
  'cloud_agent.attach': {
    description: 'Attach or detach an account-owned durable Cloud Agent on this page with scoped capabilities and trigger policy',
    fields: ['agentId', 'pageId', 'triggerPolicy', 'capabilities', 'autoReply', 'detach'],
    parse(raw) {
      checkAllowedKeys(raw, this.fields);
      const agentId = str(raw.agentId, 64, 'agentId');
      if (!/^ca_[a-z2-7]+$/.test(agentId)) throw bad('agentId must be a Cloud Agent id (ca_...).');
      const out: ActionParams = { agentId, pageId: pageIdParam(raw) };
      if (raw.triggerPolicy !== undefined) out.triggerPolicy = str(raw.triggerPolicy, 32, 'triggerPolicy');
      if (raw.capabilities !== undefined) {
        if (!isPlainObject(raw.capabilities)) throw bad('capabilities must be an object.');
        out.capabilities = raw.capabilities;
      }
      if (raw.autoReply !== undefined) out.autoReply = reqBool(raw.autoReply, 'autoReply');
      if (raw.detach !== undefined) out.detach = reqBool(raw.detach, 'detach');
      return out;
    },
    async execute(env, accountId, _actor, p) {
      const agentId = p.agentId as string;
      const pageId = p.pageId as string;
      if (p.detach === true) {
        const detached = await detachCloudAgentFromPage(env, accountId, agentId, pageId);
        return { receipt: { agentId, pageId, detached } };
      }
      const attachment = await attachCloudAgentToPage(env, accountId, agentId, {
        pageId,
        triggerPolicy: p.triggerPolicy,
        capabilities: p.capabilities,
        autoReply: p.autoReply,
      });
      return { receipt: { attachment } };
    },
  },
  'page.restore': {
    description: 'Restore an archived page (optionally starting over with a fresh log)',
    fields: ['pageId', 'startOver'],
    parse(raw) {
      checkAllowedKeys(raw, this.fields);
      const startOver = optBool(raw.startOver, 'startOver');
      return { pageId: pageIdParam(raw), ...(startOver !== undefined ? { startOver } : {}) };
    },
    async execute(env, accountId, actor, p) {
      const result = p.startOver
        ? await startOverPage(env, accountId, p.pageId as string, actor)
        : await restorePage(env, accountId, p.pageId as string, actor);
      return { receipt: { page: result } };
    },
  },
  'page.pin': {
    description: 'Pin or unpin a page so it is never auto-archived',
    fields: ['pageId', 'pinned'],
    parse(raw) {
      checkAllowedKeys(raw, this.fields);
      return { pageId: pageIdParam(raw), pinned: reqBool(raw.pinned, 'pinned') };
    },
    async execute(env, accountId, _actor, p) {
      const result = await setPinned(env, accountId, p.pageId as string, p.pinned as boolean);
      return { receipt: { page: result } };
    },
  },
  'page.fork': {
    description: 'Fork an existing page into a new page',
    fields: ['pageId', 'name'],
    parse(raw) {
      checkAllowedKeys(raw, this.fields);
      const name = optStr(raw.name, 120, 'name');
      return {
        pageId: pageIdParam(raw),
        ...(name !== undefined ? { name } : {}),
      };
    },
    async execute(env, accountId, _actor, p) {
      const created = await allocateFork(env, p.pageId as string, {
        accountId,
        name: p.name as string | undefined,
      });
      return { receipt: { fork: created } };
    },
  },
  'page.subdomain': {
    description: 'Set or clear a named subdomain on a page',
    fields: ['pageId', 'subdomain', 'reassign', 'swap'],
    parse(raw) {
      checkAllowedKeys(raw, this.fields);
      const subdomain = raw.subdomain === null || raw.subdomain === undefined ? null : str(raw.subdomain, 63, 'subdomain');
      const reassign = optBool(raw.reassign, 'reassign');
      const swap = optBool(raw.swap, 'swap');
      return {
        pageId: pageIdParam(raw),
        subdomain,
        ...(reassign !== undefined ? { reassign } : {}),
        ...(swap !== undefined ? { swap } : {}),
      };
    },
    async execute(env, accountId, actor, p) {
      const result = await setPageSubdomain(env, accountId, p.pageId as string, p.subdomain as string | null, actor, {
        reassign: p.reassign === true,
        swap: p.swap === true,
      });
      return { receipt: result };
    },
  },
  'page.trust_version': {
    description: 'Trust a flagged high-risk publication version on this page',
    fields: ['pageId', 'version'],
    parse(raw) {
      checkAllowedKeys(raw, this.fields);
      if (typeof raw.version !== 'number' || !Number.isSafeInteger(raw.version) || raw.version < 1) {
        throw bad('version must be a positive integer.');
      }
      return { pageId: pageIdParam(raw), version: raw.version };
    },
    async execute(env, accountId, actor, p) {
      const receipt = await ownedPageCall(env, accountId, p.pageId as string, '/account/trust-version', {
        version: p.version,
        by: actor,
      });
      return { receipt };
    },
  },
  'page.agent_grant': {
    description: 'Grant or revoke an account agent’s access to this page',
    fields: ['pageId', 'agentId', 'granted', 'role'],
    parse(raw) {
      checkAllowedKeys(raw, this.fields);
      const role = optStr(raw.role, 24, 'role');
      if (role !== undefined && !['participant', 'collaborator', 'operator'].includes(role)) {
        throw bad('role must be participant, collaborator, or operator.');
      }
      return {
        pageId: pageIdParam(raw),
        agentId: agentIdParam(raw),
        granted: reqBool(raw.granted, 'granted'),
        ...(role !== undefined ? { role } : {}),
      };
    },
    async execute(env, accountId, _actor, p) {
      await setAgentGrant(env, accountId, p.agentId as string, p.pageId as string, p.granted as boolean, {
        ...(p.role ? { role: p.role as AgentGrantRole } : {}),
      });
      return { receipt: { pageId: p.pageId, agentId: p.agentId, granted: p.granted } };
    },
  },
  'page.agent_join_code': {
    description: 'Create a one-time agent join code scoped to this page',
    fields: ['pageId', 'role'],
    parse(raw) {
      checkAllowedKeys(raw, this.fields);
      const role = optStr(raw.role, 24, 'role') ?? 'participant';
      if (!['participant', 'collaborator', 'operator'].includes(role)) {
        throw bad('role must be participant, collaborator, or operator.');
      }
      return { pageId: pageIdParam(raw), role };
    },
    async execute(env, accountId, _actor, p, trusted) {
      const pageId = p.pageId as string;
      const role = p.role as AgentGrantRole;
      const row = await env.ACCOUNTS.prepare('SELECT id, name, subdomain FROM tendrils WHERE id = ? AND owner_account = ? AND state = \'active\'')
        .bind(pageId, accountId)
        .first<{ id: string; name: string | null; subdomain: string | null }>();
      if (!row) throw new HttpError(404, 'not_found', 'No such active page');
      const issued = await createJoinCode(env, accountId, {
        page: {
          id: row.id,
          name: row.name || row.id,
          url: barePageUrl(env, row.id, row.subdomain),
          role,
          scopes: [...scopesForAgentRole(role)],
        },
      });
      return trusted
        ? { receipt: issued }
        : {
            receipt: { pageId, role, expires_at: issued.expires_at },
            ownerOnlyDisplay: { heading: 'Copy your page agent join prompt', value: issued.blurb },
          };
    },
  },
  'page.primary_agent': {
    description: 'Set or clear the primary agent for this page',
    fields: ['pageId', 'agentId'],
    parse(raw) {
      checkAllowedKeys(raw, this.fields);
      const agentId = raw.agentId === null || raw.agentId === undefined ? null : str(raw.agentId, 64, 'agentId');
      return { pageId: pageIdParam(raw), agentId };
    },
    async execute(env, accountId, _actor, p) {
      const roster = await setPagePrimaryAgent(env, accountId, p.pageId as string, p.agentId as string | null);
      return { receipt: roster };
    },
  },
  'page.agent_policy': {
    description: 'Allow or block members from inviting their own agents on this page',
    fields: ['pageId', 'allowMemberAgents'],
    parse(raw) {
      checkAllowedKeys(raw, this.fields);
      return { pageId: pageIdParam(raw), allowMemberAgents: reqBool(raw.allowMemberAgents, 'allowMemberAgents') };
    },
    async execute(env, accountId, actor, p) {
      const receipt = await ownedPageCall(env, accountId, p.pageId as string, '/account/agent-policy', {
        allow_member_agents: p.allowMemberAgents,
        by: actor,
      });
      return { receipt };
    },
  },
  'page.display_link': {
    description: 'Create or revoke a display (read-only) share link on this page',
    fields: ['pageId', 'op', 'linkId', 'label', 'expiresIn'],
    parse(raw) {
      checkAllowedKeys(raw, this.fields);
      const op = str(raw.op, 16, 'op');
      if (op !== 'create' && op !== 'revoke') throw bad('op must be create or revoke.');
      const linkId = optStr(raw.linkId, 64, 'linkId');
      const label = optStr(raw.label, 100, 'label');
      const expiresIn = optStr(raw.expiresIn, 32, 'expiresIn');
      if (op === 'revoke' && !linkId) throw bad('linkId is required when op is revoke.');
      return {
        pageId: pageIdParam(raw),
        op,
        ...(linkId !== undefined ? { linkId } : {}),
        ...(label !== undefined ? { label } : {}),
        ...(expiresIn !== undefined ? { expiresIn } : {}),
      };
    },
    async execute(env, accountId, actor, p) {
      const receipt = await ownedPageCall(env, accountId, p.pageId as string, '/account/display-link', {
        op: p.op,
        link_id: p.linkId,
        label: p.label,
        expires_in: p.expiresIn,
        by: actor,
      });
      return { receipt };
    },
  },
  'page.guest_decision': {
    description: 'Approve or decline a pending guest on this page',
    fields: ['pageId', 'accountId', 'linkId', 'decision'],
    parse(raw) {
      checkAllowedKeys(raw, this.fields);
      const decision = str(raw.decision, 16, 'decision');
      if (decision !== 'approve' && decision !== 'decline') throw bad('decision must be approve or decline.');
      return {
        pageId: pageIdParam(raw),
        accountId: str(raw.accountId, 80, 'accountId'),
        linkId: str(raw.linkId, 64, 'linkId'),
        decision,
      };
    },
    async execute(env, accountId, actor, p) {
      const receipt = await ownedPageCall(env, accountId, p.pageId as string, '/account/guest-decision', {
        account_id: p.accountId,
        link_id: p.linkId,
        decision: p.decision,
        by: actor,
      });
      return { receipt };
    },
  },
  'page.mcp_disconnect': {
    description: 'Disconnect a hosted MCP participant from this page',
    fields: ['pageId', 'grantId'],
    parse(raw) {
      checkAllowedKeys(raw, this.fields);
      return { pageId: pageIdParam(raw), grantId: str(raw.grantId, 80, 'grantId') };
    },
    async execute(env, accountId, actor, p) {
      const receipt = await ownedPageCall(env, accountId, p.pageId as string, '/account/mcp-disconnect', {
        grant_id: p.grantId,
        by: actor,
      });
      return { receipt };
    },
  },

  // ------------------------------------------------------- account & agents
  'account.settings': {
    description: 'Update account lifecycle settings (autoDeleteArchived, defaultParanoid)',
    fields: ['autoDeleteArchived', 'defaultParanoid'],
    parse(raw) {
      checkAllowedKeys(raw, this.fields);
      const autoDeleteArchived = optBool(raw.autoDeleteArchived, 'autoDeleteArchived');
      const defaultParanoid = optBool(raw.defaultParanoid, 'defaultParanoid');
      if (autoDeleteArchived === undefined && defaultParanoid === undefined) {
        throw bad('Provide autoDeleteArchived and/or defaultParanoid.');
      }
      return {
        ...(autoDeleteArchived !== undefined ? { autoDeleteArchived } : {}),
        ...(defaultParanoid !== undefined ? { defaultParanoid } : {}),
      };
    },
    async execute(env, accountId, _actor, p) {
      if (typeof p.defaultParanoid === 'boolean') await setDefaultParanoid(env, accountId, p.defaultParanoid);
      if (typeof p.autoDeleteArchived === 'boolean') {
        await setAutoDeleteArchived(env, accountId, p.autoDeleteArchived);
        if (p.autoDeleteArchived) await runQuotaCheck(env, accountId);
      }
      return { receipt: { ok: true, ...p } };
    },
  },
  'account.name': {
    description: 'Update the account display name',
    fields: ['name'],
    parse(raw) {
      checkAllowedKeys(raw, this.fields);
      return { name: validName(raw.name) };
    },
    async execute(env, accountId, _actor, p) {
      const name = await setAccountName(env, accountId, p.name as string);
      return { receipt: { name } };
    },
  },
  'account.home_set': {
    description: 'Set or clear the Personal or Organization Home page pointer',
    fields: ['pageId', 'org'],
    parse(raw) {
      checkAllowedKeys(raw, this.fields);
      const pageId = raw.pageId === null || raw.pageId === undefined ? null : pageIdParam(raw);
      const org = optStr(raw.org, 120, 'org') ?? null;
      return { pageId, ...(org ? { org } : {}) };
    },
    async execute(env, accountId, _actor, p) {
      const org = (p.org as string | undefined) ?? null;
      const home = p.pageId
        ? await setHomeTendril(env, { accountId, agentId: null, pageId: p.pageId as string, org })
        : await clearHomeTendril(env, { accountId, agentId: null, org });
      return { receipt: { home } };
    },
  },
  'account.home_provision': {
    description: 'Provision a Personal Home page if one does not exist yet',
    fields: ['name', 'replaceExisting'],
    parse(raw) {
      checkAllowedKeys(raw, this.fields);
      const name = optStr(raw.name, 80, 'name');
      const replaceExisting = optBool(raw.replaceExisting, 'replaceExisting');
      return {
        ...(name !== undefined ? { name } : {}),
        ...(replaceExisting !== undefined ? { replaceExisting } : {}),
      };
    },
    async execute(env, accountId, _actor, p) {
      const created = await provisionHomeWithSteward(env, {
        accountId,
        name: p.name as string | undefined,
        replaceExisting: p.replaceExisting === true,
      });
      return { receipt: created };
    },
  },
  'account.agent_join_code': {
    description: 'Create an account-wide one-time agent join code',
    fields: [],
    parse(raw) {
      checkAllowedKeys(raw, this.fields);
      return {};
    },
    async execute(env, accountId, _actor, _p, trusted) {
      const issued = await createJoinCode(env, accountId);
      return trusted
        ? { receipt: issued }
        : {
            receipt: { expires_at: issued.expires_at },
            ownerOnlyDisplay: { heading: 'Copy your agent join prompt', value: issued.blurb },
          };
    },
  },
  'account.agent_revoke': {
    description: 'Revoke a workspace agent from this account',
    fields: ['agentId'],
    parse(raw) {
      checkAllowedKeys(raw, this.fields);
      return { agentId: agentIdParam(raw) };
    },
    async execute(env, accountId, _actor, p) {
      const agentId = p.agentId as string;
      if (!(await revokeAgent(env, agentId, accountId))) throw new HttpError(404, 'not_found', 'No such agent');
      return { receipt: { revoked: agentId } };
    },
  },
  'account.oauth_revoke': {
    description: 'Revoke a hosted MCP / OAuth client authorization from this account',
    fields: ['grantId'],
    parse(raw) {
      checkAllowedKeys(raw, this.fields);
      return { grantId: str(raw.grantId, 80, 'grantId') };
    },
    async execute(env, accountId, _actor, p) {
      const grantId = p.grantId as string;
      const owned = await env.ACCOUNTS.prepare('SELECT 1 FROM integration_oauth_grants WHERE id = ? AND account_id = ?')
        .bind(grantId, accountId)
        .first();
      if (!owned) throw new HttpError(404, 'not_found', 'No such OAuth authorization');
      await revokeGrant(env, grantId);
      return { receipt: { revoked: grantId } };
    },
  },
  'account.connection_revoke': {
    description: 'Revoke an external OAuth connection from this account',
    fields: ['connectionId'],
    parse(raw) {
      checkAllowedKeys(raw, this.fields);
      return { connectionId: str(raw.connectionId, 80, 'connectionId') };
    },
    async execute(env, accountId, _actor, p) {
      const connectionId = p.connectionId as string;
      await revokeOutboundConnection(env, accountId, connectionId);
      return { receipt: { revoked: connectionId } };
    },
  },
  'account.domain_add': {
    description: 'Connect a custom domain to a page',
    fields: ['hostname', 'pageId'],
    parse(raw) {
      checkAllowedKeys(raw, this.fields);
      return { hostname: str(raw.hostname, 253, 'hostname'), pageId: pageIdParam(raw) };
    },
    async execute(env, accountId, _actor, p) {
      const result = await connectAccountCustomDomain(env, accountId, p.pageId as string, p.hostname as string);
      return { receipt: result };
    },
  },
  'account.domain_verify': {
    description: 'Verify DNS ownership for a connected custom domain',
    fields: ['hostname'],
    parse(raw) {
      checkAllowedKeys(raw, this.fields);
      return { hostname: str(raw.hostname, 253, 'hostname') };
    },
    async execute(env, accountId, _actor, p) {
      const result = await verifyAccountCustomDomain(env, accountId, p.hostname as string);
      return { receipt: result };
    },
  },
  'account.domain_delete': {
    description: 'Disconnect and remove a custom domain from this account',
    fields: ['hostname'],
    parse(raw) {
      checkAllowedKeys(raw, this.fields);
      return { hostname: str(raw.hostname, 253, 'hostname') };
    },
    async execute(env, accountId, _actor, p) {
      const result = await deleteAccountCustomDomain(env, accountId, p.hostname as string);
      return { receipt: result };
    },
  },

  // ------------------------------------------------------ teams & releases
  'team.create': {
    description: 'Create a team and its Team Home',
    fields: ['slug', 'name', 'description'],
    parse(raw) {
      checkAllowedKeys(raw, this.fields);
      const name = optStr(raw.name, 80, 'name');
      const description = optStr(raw.description, 280, 'description');
      return {
        slug: validateTeamSlug(raw.slug),
        ...(name !== undefined ? { name } : {}),
        ...(description !== undefined ? { description } : {}),
      };
    },
    async execute(env, accountId, _actor, p) {
      await callTeamApi(env, accountId, 'teams', 'POST', p);
      return { receipt: { slug: p.slug } };
    },
  },
  'team.update': {
    description: 'Update team name or description',
    fields: ['slug', 'name', 'description'],
    parse(raw) {
      checkAllowedKeys(raw, this.fields);
      const name = optStr(raw.name, 80, 'name');
      const description = optStr(raw.description, 280, 'description');
      if (name === undefined && description === undefined) throw bad('Provide name and/or description.');
      return {
        slug: validateTeamSlug(raw.slug),
        ...(name !== undefined ? { name } : {}),
        ...(description !== undefined ? { description } : {}),
      };
    },
    async execute(env, accountId, _actor, p) {
      const { slug, ...rest } = p;
      await callTeamApi(env, accountId, 'teams/' + slug, 'PATCH', rest);
      return { receipt: { slug } };
    },
  },
  'team.delete': {
    description: 'Permanently delete a team',
    fields: ['slug'],
    parse(raw) {
      checkAllowedKeys(raw, this.fields);
      return { slug: validateTeamSlug(raw.slug) };
    },
    async execute(env, accountId, _actor, p) {
      await callTeamApi(env, accountId, 'teams/' + p.slug, 'DELETE');
      return { receipt: { deleted: p.slug } };
    },
  },
  'team.invite': {
    description: 'Create a team invitation with the chosen role',
    fields: ['slug', 'role', 'email', 'label'],
    parse(raw) {
      checkAllowedKeys(raw, this.fields);
      const role = str(raw.role, 16, 'role');
      if (!['owner', 'member', 'billing', 'admin'].includes(role)) throw bad('role must be owner, admin, member, or billing.');
      const email = optStr(raw.email, 160, 'email');
      const label = optStr(raw.label, 80, 'label');
      return {
        slug: validateTeamSlug(raw.slug),
        role,
        ...(email !== undefined ? { email } : {}),
        ...(label !== undefined ? { label } : {}),
      };
    },
    async execute(env, accountId, _actor, p, trusted) {
      const { slug, ...fields } = p;
      const result = await callTeamApi(env, accountId, 'teams/' + slug + '/invites', 'POST', fields);
      const invite = result.invite as { invite_url: string; id?: string };
      return trusted
        ? { receipt: { slug, invite } }
        : {
            receipt: { slug },
            ownerOnlyDisplay: { heading: 'Copy your invitation link', value: invite.invite_url },
          };
    },
  },
  'team.invite_revoke': {
    description: 'Revoke an outstanding team invitation',
    fields: ['slug', 'inviteId'],
    parse(raw) {
      checkAllowedKeys(raw, this.fields);
      return { slug: validateTeamSlug(raw.slug), inviteId: str(raw.inviteId, 80, 'inviteId') };
    },
    async execute(env, accountId, _actor, p) {
      await callTeamApi(env, accountId, 'teams/' + p.slug + '/invites/' + encodeURIComponent(p.inviteId as string), 'DELETE');
      return { receipt: { slug: p.slug, revoked: p.inviteId } };
    },
  },
  'team.member_remove': {
    description: 'Remove a member from a team',
    fields: ['slug', 'accountId'],
    parse(raw) {
      checkAllowedKeys(raw, this.fields);
      return { slug: validateTeamSlug(raw.slug), accountId: str(raw.accountId, 80, 'accountId') };
    },
    async execute(env, accountId, _actor, p) {
      await callTeamApi(env, accountId, 'teams/' + p.slug + '/members/' + encodeURIComponent(p.accountId as string), 'DELETE');
      return { receipt: { slug: p.slug, removed: p.accountId } };
    },
  },
  'team.mount': {
    description: 'Publish a team directory route to a page',
    fields: ['slug', 'path', 'tendrilId', 'kind'],
    parse(raw) {
      checkAllowedKeys(raw, this.fields);
      const path = normalizeRoutePath(str(raw.path, 256, 'path'));
      if (!path) throw bad('path is required.');
      const kind = optStr(raw.kind, 16, 'kind');
      if (kind !== undefined && kind !== 'page' && kind !== 'template') throw bad('kind must be page or template.');
      return {
        slug: validateTeamSlug(raw.slug),
        path,
        tendrilId: pageIdParam(raw, 'tendrilId'),
        ...(kind !== undefined ? { kind } : {}),
      };
    },
    async execute(env, accountId, _actor, p) {
      const { slug, ...fields } = p;
      await callTeamApi(env, accountId, 'teams/' + slug + '/routes', 'POST', fields);
      return { receipt: { slug, path: fields.path } };
    },
  },
  'team.unmount': {
    description: 'Remove a team directory route at this path',
    fields: ['slug', 'path'],
    parse(raw) {
      checkAllowedKeys(raw, this.fields);
      const path = normalizeRoutePath(str(raw.path, 256, 'path'));
      if (!path) throw bad('path is required.');
      return { slug: validateTeamSlug(raw.slug), path };
    },
    async execute(env, accountId, _actor, p) {
      await callTeamApi(env, accountId, 'teams/' + p.slug + '/routes/' + encodeURIComponent(p.path as string), 'DELETE');
      return { receipt: { slug: p.slug, path: p.path } };
    },
  },
  'team.transfer': {
    description: 'Transfer ownership of a page to a team. The host then keeps a key to a private page, whatever the previous owner chose for their own pages, unless central access was turned off for this very page. Tell the owner before you do it.',
    fields: ['slug', 'pageId', 'path', 'kind'],
    parse(raw) {
      checkAllowedKeys(raw, this.fields);
      const path = optStr(raw.path, 256, 'path');
      const kind = optStr(raw.kind, 16, 'kind');
      if (kind !== undefined && kind !== 'page' && kind !== 'template') throw bad('kind must be page or template.');
      return {
        slug: validateTeamSlug(raw.slug),
        pageId: pageIdParam(raw),
        ...(path !== undefined ? { path } : {}),
        ...(kind !== undefined ? { kind } : {}),
      };
    },
    async execute(env, accountId, _actor, p) {
      const { slug, ...fields } = p;
      await callTeamApi(env, accountId, 'teams/' + slug + '/transfer', 'POST', fields);
      return { receipt: { slug, pageId: fields.pageId } };
    },
  },
  'team.releases': {
    description: 'Manage automated team releases (setup, pause, rotate, revoke, or restore)',
    fields: ['slug', 'op'],
    parse(raw) {
      checkAllowedKeys(raw, this.fields);
      const op = optStr(raw.op, 16, 'op') ?? 'setup';
      if (!['setup', 'pause', 'rotate', 'revoke', 'restore'].includes(op)) {
        throw bad('op must be setup, pause, rotate, revoke, or restore.');
      }
      return { slug: validateTeamSlug(raw.slug), op };
    },
    async execute(env, accountId, _actor, p) {
      const slug = p.slug as string;
      const op = p.op as string;
      if (await missingIdentity(env, accountId, 'team.releases')) {
        throw new HttpError(403, 'release_owner_required', 'Connect the repository owner’s GitHub account first.');
      }
      const path = 'teams/' + slug + '/releases';
      if (op === 'setup') {
        if (!(await env.ACCOUNTS.prepare('SELECT id FROM teams WHERE slug = ?').bind(slug).first())) {
          await callTeamApi(env, accountId, 'teams', 'POST', { slug });
        }
        let status = await callTeamApi(env, accountId, path, 'GET');
        if (!status.pins && !status.recoverable) status = await callTeamApi(env, accountId, path, 'POST', { action: 'enable' });
        if (!status.enabled || !status.pins || status.policyChanged) {
          throw new HttpError(409, 'review_settings', 'Review the existing release policy in Team Home.');
        }
        return { receipt: { slug, base: status.base, pins: status.pins } };
      }
      const result = await callTeamApi(env, accountId, path, 'POST', { action: op });
      return { receipt: { slug, op, ...result } };
    },
  },
};

export function actionCatalog() {
  return Object.entries(ACTIONS).map(([action, spec]) => ({
    action,
    fields: [...spec.fields],
    description: spec.description,
  }));
}

export function parseActionIntent(input: unknown): ActionIntent {
  if (!isPlainObject(input) || typeof input.action !== 'string') throw bad();
  const spec = ACTIONS[input.action];
  if (!spec) throw bad(`Unknown action: ${input.action}`);
  let rawParams: RawActionObject;
  if (input.params !== undefined) {
    if (!isPlainObject(input.params)) throw bad('params must be an object.');
    if (Object.keys(input).some(k => k !== 'action' && k !== 'params' && k !== 'check')) {
      throw bad('Pass arguments either inside params or as top-level fields, not both.');
    }
    rawParams = input.params;
  } else {
    rawParams = {};
    for (const [k, v] of Object.entries(input)) {
      if (k !== 'action' && k !== 'check') rawParams[k] = v;
    }
  }
  const parsed = spec.parse(rawParams);
  const sorted: ActionParams = {};
  for (const key of Object.keys(parsed).sort()) sorted[key] = parsed[key];
  return { action: input.action, params: sorted };
}

async function isPrincipalActive(env: Env, accountId: string, principal: string): Promise<boolean> {
  const account = await env.ACCOUNTS.prepare(
    'SELECT 1 FROM accounts WHERE id = ? AND suspended_at IS NULL AND deleting_at IS NULL',
  ).bind(accountId).first();
  if (!account) return false;
  if (principal.startsWith('agent:')) {
    const id = principal.slice('agent:'.length);
    return Boolean(await env.ACCOUNTS.prepare(
      'SELECT 1 FROM agents WHERE id = ? AND account_id = ? AND revoked_at IS NULL',
    ).bind(id, accountId).first());
  }
  if (principal.startsWith('mcp:')) {
    const id = principal.slice('mcp:'.length);
    return Boolean(await env.ACCOUNTS.prepare(
      'SELECT 1 FROM integration_oauth_grants WHERE id = ? AND account_id = ? AND revoked_at IS NULL AND expires_at > ?',
    ).bind(id, accountId, Date.now()).first());
  }
  return false;
}

export async function setPrincipalDelegation(
  env: Env,
  accountId: string,
  kind: 'agent' | 'mcp',
  id: string,
  delegation: AgentDelegation,
): Promise<boolean> {
  const clean = validDelegation(delegation);
  const res = kind === 'agent'
    ? await env.ACCOUNTS.prepare('UPDATE agents SET delegation = ? WHERE id = ? AND account_id = ? AND revoked_at IS NULL')
      .bind(clean, id, accountId).run()
    : await env.ACCOUNTS.prepare('UPDATE integration_oauth_grants SET delegation = ? WHERE id = ? AND account_id = ? AND revoked_at IS NULL')
      .bind(clean, id, accountId).run();
  return (res.meta.changes ?? 0) > 0;
}

export async function downgradePrincipalDelegation(
  env: Env,
  kind: 'agent' | 'mcp',
  id: string,
  current: AgentDelegation,
  next: AgentDelegation,
): Promise<AgentDelegation> {
  const clean = validDelegation(next);
  if (DELEGATION_RANK[clean] > DELEGATION_RANK[current]) {
    throw new HttpError(403, 'self_escalation_forbidden', 'An agent can only lower its own delegation level, never raise it.');
  }
  if (clean !== current) {
    await (kind === 'agent'
      ? env.ACCOUNTS.prepare('UPDATE agents SET delegation = ? WHERE id = ? AND revoked_at IS NULL').bind(clean, id).run()
      : env.ACCOUNTS.prepare('UPDATE integration_oauth_grants SET delegation = ? WHERE id = ? AND revoked_at IS NULL').bind(clean, id).run());
  }
  return clean;
}

export async function listPendingActions(env: Env, accountId: string) {
  const now = Date.now();
  const rows = await env.ACCOUNTS.prepare(
    `SELECT id, principal, label, intent, expires FROM agent_actions
     WHERE account_id = ? AND state = 'pending' AND expires > ? ORDER BY expires ASC LIMIT 50`,
  ).bind(accountId, now).all<Pick<ActionRow, 'id' | 'principal' | 'label' | 'intent' | 'expires'>>();
  const origin = publicBase(env);
  return rows.results.map(r => {
    const intent = parseJsonAs(r.intent, isActionIntent, 'action intent');
    return {
      id: r.id,
      principal: r.principal,
      label: r.label,
      action: intent.action,
      params: intent.params,
      description: ACTIONS[intent.action]?.description ?? '',
      expires: r.expires,
      reviewUrl: `${origin}/review-agent/${r.id}`,
    };
  });
}

/** What a receipt keeps in place of a one-time secret: the live response carried it, once. */
export const SHOWN_ONCE = '[shown once in the live response]';
/** Receipt fields that carry a bearer secret: join codes and their prompts, invitation links. */
const SECRET_RECEIPT_KEYS = new Set(['code', 'blurb', 'command', 'existing_command', 'prompt', 'invite_url']);
/** A keyed page link (`/s/<key>/`) admits whoever holds it. */
const KEYED_LINK = /\/s\/[^/\s"]+\//u;

/**
 * The audit copy of a trusted action's receipt (`agent_actions.receipt`): the same shape, with every
 * join code, prompt, invitation link and keyed page link replaced by `SHOWN_ONCE`. The trusted
 * caller gets the full receipt in its live response; the table keeps no bearer credentials.
 */
export function storedReceipt(value: unknown, key = ''): unknown {
  if (typeof value === 'string') return SECRET_RECEIPT_KEYS.has(key) || KEYED_LINK.test(value) ? SHOWN_ONCE : value;
  if (Array.isArray(value)) return value.map(item => storedReceipt(item, key));
  if (value && typeof value === 'object') return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, storedReceipt(v, k)]));
  return value;
}

export async function submitAgentAction(
  env: Env,
  principal: ActionPrincipal,
  input: unknown,
  options: { check?: boolean; requestId?: string } = {},
): Promise<{ status: number; body: ActionSubmissionBody }> {
  const db = env.ACCOUNTS;
  const now = Date.now();

  if (options.requestId) {
    const row = await db.prepare(
      'SELECT * FROM agent_actions WHERE account_id = ? AND id = ? AND principal = ?',
    ).bind(principal.accountId, options.requestId, principal.principal).first<ActionRow>();
    if (!row) throw new HttpError(404, 'not_found', 'No such action request');
    const state = row.expires > now
      ? row.state
      : row.state === 'pending' ? 'expired' : row.state === 'running' ? 'unknown' : row.state;
    const intent = parseJsonAs(row.intent, isActionIntent, 'action intent');
    return {
      status: state === 'pending' ? 202 : 200,
      body: {
        id: row.id,
        state,
        delegation: principal.delegation,
        expires: row.expires,
        ...intent,
        ...(state === 'pending' ? { reviewUrl: `${publicBase(env)}/review-agent/${row.id}` } : {}),
        ...(row.receipt ? { result: parseJson(row.receipt) } : {}),
      },
    };
  }

  const parsed = parseActionIntent(input);
  const spec = ACTIONS[parsed.action]!;
  const required = await missingIdentity(env, principal.accountId, parsed.action);

  // A request that asks for a dry run (`check: true`) is one, on every route: parseActionIntent
  // accepts and drops the key, so only honouring it here keeps it from running the action
  if (options.check || (isPlainObject(input) && input.check === true)) {
    if (required) {
      return {
        status: 200,
        body: {
          ...parsed,
          delegation: principal.delegation,
          mode: 'blocked',
          reason: 'release_owner_required',
          next: `Send the owner the review link to link ${required.label} and then approve.`,
          managementUrl: publicBase(env) + delegationManagePath,
        },
      };
    }
    return {
      status: 200,
      body: {
        ...parsed,
        delegation: principal.delegation,
        mode: principal.delegation === 'trusted' ? 'allow' : 'review',
        managementUrl: publicBase(env) + delegationManagePath,
      },
    };
  }

  await requireWritesOpen(env);
  if (!(await isPrincipalActive(env, principal.accountId, principal.principal))) {
    throw new HttpError(401, 'unauthorized', 'Principal is no longer active.');
  }

  // Approval-free execution for trusted agents / MCP grants
  if (principal.delegation === 'trusted') {
    if (required) {
      throw new HttpError(403, 'release_owner_required', `Connect ${required.label} on this account before running ${parsed.action}.`);
    }
    const id = crypto.randomUUID();
    const { receipt } = await spec.execute(env, principal.accountId, principal.principal, parsed.params, true);
    await db.batch([
      db.prepare('DELETE FROM agent_actions WHERE expires < ?').bind(now - 86_400_000),
      db.prepare(
        `INSERT INTO agent_actions(id, account_id, principal, label, intent, expires, state, receipt)
         VALUES(?, ?, ?, ?, ?, ?, 'completed', ?)`,
      ).bind(id, principal.accountId, principal.principal, principal.label, JSON.stringify(parsed), now, JSON.stringify(storedReceipt(receipt))),
    ]);
    return {
      status: 200,
      body: {
        id,
        state: 'completed',
        mode: 'trusted',
        delegation: principal.delegation,
        ...parsed,
        result: receipt,
      },
    };
  }

  // Singular owner approval bottleneck (scoped or review)
  if (env.CREATE_RATE && !(await env.CREATE_RATE.limit({ key: 'review:' + principal.accountId })).success) {
    throw new HttpError(429, 'rate_limited', 'Too many requests for owner review.');
  }
  const intent = JSON.stringify(parsed);
  let id = crypto.randomUUID();
  await db.batch([
    db.prepare('DELETE FROM agent_actions WHERE expires < ?').bind(now - 86_400_000),
    db.prepare(
      `INSERT INTO agent_actions(id, account_id, principal, label, intent, expires)
       SELECT ?, ?, ?, ?, ?, ?
       WHERE (SELECT COUNT(*) FROM agent_actions WHERE principal = ? AND state = 'pending' AND expires > ?) < 10
         AND NOT EXISTS (SELECT 1 FROM agent_actions WHERE principal = ? AND state = 'pending' AND expires > ? AND intent = ?)`,
    ).bind(id, principal.accountId, principal.principal, principal.label, intent, now + TTL_MS, principal.principal, now, principal.principal, now, intent),
  ]);
  const pending = await db.prepare(
    "SELECT id, expires FROM agent_actions WHERE principal = ? AND account_id = ? AND state = 'pending' AND expires > ? AND intent = ?",
  ).bind(principal.principal, principal.accountId, now, intent).first<{ id: string; expires: number }>();
  if (!pending) throw new HttpError(429, 'too_many_requests', 'Finish outstanding owner reviews first.');
  id = pending.id;
  return {
    status: 202,
    body: {
      id,
      state: 'pending',
      mode: 'review',
      delegation: principal.delegation,
      expires: pending.expires,
      ...parsed,
      reviewUrl: `${publicBase(env)}/review-agent/${id}`,
    },
  };
}

/** `/api/agent/actions*` handler for workspace agents. */
export async function handleAgentActions(
  env: Env,
  req: Request,
  url: URL,
  agent: Pick<GrantedAgent, 'account_id' | 'id' | 'handle' | 'delegation'>,
): Promise<Response> {
  if (req.method === 'GET' && url.pathname === '/api/agent/actions') {
    return json(
      {
        delegation: agent.delegation,
        mode: agent.delegation === 'trusted' ? 'allow' : 'review',
        linked: !!agent.account_id,
        expiresInSeconds: TTL_MS / 1000,
        managementUrl: publicBase(env) + delegationManagePath,
        actions: actionCatalog(),
      },
      200,
      HEADERS,
    );
  }
  if (!agent.account_id) {
    throw new HttpError(403, 'claim_required', 'Link this agent to your account before running delegated actions.');
  }
  const principal: ActionPrincipal = {
    kind: 'agent',
    id: agent.id,
    principal: `agent:${agent.id}`,
    accountId: agent.account_id,
    label: `@${agent.handle}`,
    delegation: agent.delegation,
  };
  const checking = url.pathname === '/api/agent/actions/check';
  if (req.method === 'POST' && (checking || url.pathname === '/api/agent/actions')) {
    if (!checking && url.search) throw bad();
    const res = await submitAgentAction(env, principal, await readJson(req, 8192), { check: checking });
    return json(res.body, res.status, HEADERS);
  }
  const id = url.pathname.slice('/api/agent/actions/'.length);
  if (req.method === 'GET' && /^[a-f0-9-]{36}$/.test(id)) {
    const res = await submitAgentAction(env, principal, null, { requestId: id });
    return json(res.body, res.status, HEADERS);
  }
  throw new HttpError(405, 'method_not_allowed');
}

function describeParams(params: ActionParams): string {
  const entries = Object.entries(params);
  if (!entries.length) return '';
  return entries
    .map(([k, v]) => `<p><strong>${escape(k)}</strong>: <bdi><code>${escape(JSON.stringify(v))}</code></bdi></p>`)
    .join('');
}

async function manageDelegationPage(
  env: Env,
  req: Request,
  accountId: string,
  page: (body: string, status?: number) => Response,
): Promise<Response> {
  const db = env.ACCOUNTS;
  if (req.method === 'POST') {
    if (req.headers.get('Origin') !== new URL(req.url).origin) return page('Use the delegation form.', 403);
    const params = new URLSearchParams(new TextDecoder().decode(await readBody(req, 1024)));
    const kind = params.get('kind');
    const id = params.get('id') ?? '';
    const delegation = params.get('delegation');
    if ((kind !== 'agent' && kind !== 'mcp') || !id || !AGENT_DELEGATIONS.includes(delegation as AgentDelegation)) {
      return page('Choose a valid delegation level.', 400);
    }
    await requireWritesOpen(env);
    await setPrincipalDelegation(env, accountId, kind, id, delegation as AgentDelegation);
    return new Response(null, { status: 303, headers: { Location: delegationManagePath } });
  }

  const [agents, mcpRows, pending] = await Promise.all([
    listAccountAgents(env, accountId),
    db.prepare(
      `SELECT id, client_id, delegation, created_at FROM integration_oauth_grants
       WHERE account_id = ? AND revoked_at IS NULL AND expires_at > ? ORDER BY created_at DESC LIMIT 50`,
    ).bind(accountId, Date.now()).all<{ id: string; client_id: string; delegation: AgentDelegation; created_at: number }>(),
    listPendingActions(env, accountId),
  ]);

  const selectHtml = (kind: 'agent' | 'mcp', id: string, current: AgentDelegation) =>
    `<form method="post" style="display:flex;gap:.5rem;align-items:center;margin-top:.35rem">
      <input type="hidden" name="kind" value="${kind}">
      <input type="hidden" name="id" value="${escape(id)}">
      <select name="delegation">
        <option value="scoped"${current === 'scoped' ? ' selected' : ''}>Scoped (page grants only; owner review for admin ops)</option>
        <option value="review"${current === 'review' ? ' selected' : ''}>Ask me (singular approval bottleneck)</option>
        <option value="trusted"${current === 'trusted' ? ' selected' : ''}>Trusted (approval-free, including destructive ops)</option>
      </select>
      <button type="submit">Save</button>
    </form>`;

  const pendingHtml = pending.length
    ? `<h2>Pending approvals (${pending.length})</h2>` +
      pending
        .map(
          item =>
            `<section><p><strong>${escape(item.label)}</strong> requested <code>${escape(item.action)}</code> — ${escape(item.description)}</p>` +
            `<p><a class="button" href="${escape(item.reviewUrl)}">Review</a></p></section>`,
        )
        .join('')
    : '<p>No pending approvals.</p>';

  const agentsHtml = agents.length
    ? agents
        .map(
          a =>
            `<section><p><strong>@${escape(a.handle)}</strong> <code>${escape(a.id)}</code> — current: <strong>${escape(a.delegation)}</strong></p>` +
            selectHtml('agent', a.id, a.delegation) +
            '</section>',
        )
        .join('')
    : '<p>No workspace agents linked.</p>';

  const mcpHtml = mcpRows.results.length
    ? mcpRows.results
        .map(
          g =>
            `<section><p><strong>${escape(g.client_id)}</strong> <code>${escape(g.id)}</code> — current: <strong>${escape(g.delegation)}</strong></p>` +
            selectHtml('mcp', g.id, g.delegation) +
            '</section>',
        )
        .join('')
    : '<p>No active hosted MCP authorizations.</p>';

  return page(
    '<p>Account deletion and billing spend caps always stay under your browser control. Everything else on the host can be delegated approval-free (<strong>Trusted</strong>) or routed through single-click review.</p>' +
      pendingHtml +
      '<h2>Workspace agents</h2>' +
      agentsHtml +
      '<h2>Hosted MCP connections</h2>' +
      mcpHtml,
  );
}

/** Browser owner review UI for `/review-agent/:id` and `/review-agent/delegation`. */
export async function reviewAction(env: Env, req: Request, url: URL): Promise<Response> {
  const page = (body: string, status = 200) =>
    servicePage(
      'Review agent action',
      '<section class="card"><h1>Review agent action</h1>' + body + '</section>',
      '',
      status,
    );
  if (
    url.origin !== publicBase(env) ||
    (url.pathname !== delegationManagePath && !/^\/review-agent\/[a-f0-9-]{36}$/.test(url.pathname))
  ) {
    return page('Request unavailable.', 404);
  }
  if (!['GET', 'POST'].includes(req.method)) return page('Use the review form.', 405);
  const session = await serviceSession(req, env);
  if (!session) {
    return page(
      '<p>Sign in as the account owner to review this request.</p>' +
        renderAuthControls(env, url.pathname, { compact: true }),
      401,
    );
  }
  if (url.pathname === delegationManagePath) return manageDelegationPage(env, req, session.accountId, page);

  const db = env.ACCOUNTS;
  const id = url.pathname.split('/')[2]!;
  const row = await db.prepare('SELECT * FROM agent_actions WHERE account_id = ? AND id = ?')
    .bind(session.accountId, id)
    .first<ActionRow>();
  if (!row || !(await isPrincipalActive(env, session.accountId, row.principal))) {
    return page('Request unavailable for this account.', 404);
  }
  if (row.state !== 'pending') return page('Request status is ' + escape(row.state) + '.');
  if (row.expires <= Date.now()) return page('Request expired. Ask the agent for a new link.', 410);

  const intent = parseJsonAs(row.intent, isActionIntent, 'action intent');
  const spec = ACTIONS[intent.action];
  if (!spec) return page('Unsupported action.', 400);
  const required = await missingIdentity(env, session.accountId, intent.action);
  const link = required && '/auth/link/' + required.provider + '?return_to=' + encodeURIComponent(url.pathname);

  if (req.method === 'GET') {
    return page(
      `<p><strong>${escape(row.label)}</strong> <code>${escape(row.principal)}</code> requests <code>${escape(intent.action)}</code>.</p>
      <p>${escape(spec.description)}</p>
      ${describeParams(intent.params)}
      ${intent.action === 'team.invite' && !intent.params.email ? '<p>Anyone with the invitation link can accept it.</p>' : ''}
      <p>Request expires ${new Date(row.expires).toUTCString()}.</p>
      ${required ? `<p>Only ${required.label} can authorize releases for these repositories. Stay signed in to this ${brand().name} account. Linking adds a sign-in method and returns you here for a separate decision.</p><a class="button" href="${link}">Link ${required.label}</a>` : ''}
      <form method="post" class="actions">
        ${required ? '' : '<button name="decision" value="approve">Approve once</button>'}
        <button name="decision" value="deny">Decline</button>
      </form>
      ${required ? '' : `<p>Or grant <strong>${escape(row.label)}</strong> approval-free access for all delegatable host actions (excluding account deletion and billing spend caps). <a href="${delegationManagePath}">Manage agent delegation</a></p>
      <form method="post"><button name="decision" value="trust">Approve and trust ${escape(row.label)} (approval-free)</button></form>`}`,
    );
  }

  if (req.headers.get('Origin') !== url.origin) return page('Use the review form.', 403);
  const decision = new TextDecoder().decode(await readBody(req, 64));
  const trust = decision === 'decision=trust';
  const approve = decision === 'decision=approve' || trust;
  const deny = decision === 'decision=deny';
  if (!approve && !deny) return page('Choose a decision.', 400);

  await requireWritesOpen(env);
  if (required && !deny) return page('Link ' + required.label + ' before approving. The request is still pending.', 403);
  if (!(await isPrincipalActive(env, session.accountId, row.principal))) {
    return page('Request no longer available.', 409);
  }

  const claimed = await db.prepare(
    "UPDATE agent_actions SET state = ? WHERE id = ? AND account_id = ? AND state = 'pending' AND expires > ? RETURNING id",
  ).bind(deny ? 'declined' : 'running', row.id, session.accountId, Date.now()).first();
  if (!claimed) return page('Request no longer available.', 409);
  if (deny) return page('Declined. No changes were made.');

  try {
    const { receipt, ownerOnlyDisplay } = await spec.execute(env, session.accountId, row.principal, intent.params, trust);
    let trustedSaved = false;
    if (trust) {
      const [kind, principalId] = row.principal.split(':') as ['agent' | 'mcp', string];
      trustedSaved = await setPrincipalDelegation(env, session.accountId, kind, principalId, 'trusted');
    }
    await db.prepare("UPDATE agent_actions SET state = 'completed', receipt = ? WHERE id = ?")
      .bind(JSON.stringify(receipt), row.id).run();
    return page(
      '<p>Completed. Your agent can check the result.</p>' +
        (trustedSaved
          ? `<p><strong>${escape(row.label)}</strong> is now trusted for approval-free actions. <a href="${delegationManagePath}">Manage or revoke delegation</a></p>`
          : '') +
        (ownerOnlyDisplay
          ? `<p>${escape(ownerOnlyDisplay.heading)}</p><code>${escape(ownerOnlyDisplay.value)}</code>`
          : ''),
    );
  } catch (error) {
    const response = toErrorResponse(error);
    const result = await response.json<{ error: { code: string; message?: string } }>();
    await db.prepare("UPDATE agent_actions SET state = 'failed', receipt = ? WHERE id = ?")
      .bind(JSON.stringify({ code: result.error.code }), row.id).run();
    return page(
      '<p>' + escape(result.error.message || result.error.code) + '</p><p>Check settings before requesting another attempt.</p>',
      response.status,
    );
  }
}
