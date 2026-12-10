import { localAgentGrant, type AgentPrincipal } from './access';
import { notifyAgentHub } from './agent-grants';
import { HttpError } from './http';
import { hostDataDeleted, isArchived } from './page-archive';
import type { Tendril } from './tendril';

// A blind host stores one timestamp per managing agent. Never accept a PID,
// a continuation, or a signed command here. The agent re-reads settled state.
type Deadline = { agentId: string; revision: number; at: number };
const key = 'proc_deadlines';
const deadlines = (t: Tendril) => t.db.get<Deadline[]>(key, []);

function current(t: Tendril, { agentId, revision }: Pick<Deadline, 'agentId' | 'revision'>) {
  const grant = localAgentGrant(t, agentId);
  return grant?.revision === revision && grant.scopes.includes('host:manage');
}

export function setProcDeadline(t: Tendril, principal: AgentPrincipal, at: unknown) {
  if (at !== null && (typeof at !== 'number' || !Number.isSafeInteger(at) || at < 0 || at > 8_640_000_000_000_000))
    throw new HttpError(400, 'invalid_proc_deadline');
  if (!current(t, principal)) throw new HttpError(403, 'agent_scope_required');
  const rows = deadlines(t).filter(row => row.agentId !== principal.agentId && current(t, row));
  const nextDeadlineMs = at === null ? null : Math.max(t.now() + 250, at);
  if (nextDeadlineMs !== null) rows.push({ agentId: principal.agentId, revision: principal.revision, at: nextDeadlineMs });
  if (rows.length) t.db.set(key, rows); else t.db.del(key);
  t.scheduleAlarm();
  return { nextDeadlineMs };
}

export function nextProcDeadline(t: Tendril): number | null {
  const rows = deadlines(t);
  return rows.length ? Math.min(...rows.map(row => row.at)) : null;
}

export function wakeProcAgents(t: Tendril) {
  const rows = deadlines(t);
  if (!rows.length) return;
  if (isArchived(t) || hostDataDeleted(t) || t.db.get('disabled', false)) { t.db.del(key); return; }
  const now = t.now(), active = rows.filter(row => current(t, row));
  const later = active.filter(row => row.at > now);
  if (later.length === rows.length) return;
  if (later.length) t.db.set(key, later); else t.db.del(key);
  for (const row of active) if (row.at <= now) void notifyAgentHub(t, row.agentId, 'proc-deadline');
}
