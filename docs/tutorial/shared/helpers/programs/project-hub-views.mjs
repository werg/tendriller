const normalizePublicKeyHex = (/** @type {unknown} */ value) => typeof value === "string" && /^(?:[a-f0-9]{64}|[a-f0-9]{3904})$/.test(value) ? value : null;
const parseJsonSafe = (/** @type {unknown} */ raw, /** @type {unknown} */ fallback) => {
  if (typeof raw !== 'string') return fallback;
  try { return JSON.parse(raw); } catch { return fallback; }
};

/** A materialized SQLite row. @typedef {unknown[]} Row */
/**
 * The rows the reducer's `hubView` query answers, by name.
 * @typedef {Partial<Record<'meta' | 'milestones' | 'goals' | 'sessions' | 'activeSessions' | 'archivedSessions' | 'worktrees' | 'repos' | 'machines' | 'plans' | 'channels' | 'widgets' | 'tools' | 'hostActions' | 'events', Row[]>>
 *   & { identities?: readonly unknown[], counts?: { archivedSessions?: unknown, events?: unknown } }} HubRows
 */
/** A snapshot's dictionary of full signing keys. @typedef {{ identities?: readonly unknown[] }} IdentityDictionary */
/** What the project says of itself (`setProject`). @typedef {{ name?: string, description?: string, primaryRepo?: string, defaultHarness?: string, authorRef: number | null, at: number }} HubProject */
/** @typedef {{ id: string, goalId: string, title: string, done: boolean, ownerHandle: string | null, sessionId: string | null, position: number, updatedAt: number }} HubMilestone */

/**
 * Resolve a reference only against the dictionary from the same hub snapshot.
 * @param {IdentityDictionary | null | undefined} snapshot
 * @param {number | null | undefined} ref
 * @returns {string | null}
 */
export function resolveHubIdentity(snapshot, ref) {
  if (ref === null || ref === undefined) return null;
  if (!Number.isSafeInteger(ref) || ref < 0 || !Array.isArray(snapshot?.identities) || ref >= snapshot.identities.length) throw Error('hub_identity_reference_invalid');
  const key = snapshot.identities[ref];
  if (typeof key !== 'string' || normalizePublicKeyHex(key) !== key) throw Error('hub_identity_invalid');
  return key;
}

/** @param {IdentityDictionary | null | undefined} raw @returns {string[]} */
export function identityTable(raw) {
  const identities = raw?.identities ?? [];
  if (!Array.isArray(identities) || new Set(identities).size !== identities.length || identities.some(key => typeof key !== 'string' || normalizePublicKeyHex(key) !== key)) throw Error('hub_identity_invalid');
  return [...identities];
}

export const checkedIdentityRef = (/** @type {readonly unknown[]} */ identities) => (/** @type {any} `any`: an unchecked column, which `resolveHubIdentity` checks */ ref) => {
  resolveHubIdentity({ identities }, ref);
  return ref ?? null;
};

/**
 * Full authenticated keys for local message routing; do not persist a ref alone.
 * @template {{ publicKeyRef?: number | null }} S
 * @param {(IdentityDictionary & { activeSessions?: readonly S[], archivedSessions?: readonly S[] }) | null | undefined} snapshot
 * @returns {(S & { publicKey: string })[]}
 */
export function hubAgentAliases(snapshot) {
  return [...(snapshot?.activeSessions ?? []), ...(snapshot?.archivedSessions ?? [])].flatMap(item => {
    const publicKey = resolveHubIdentity(snapshot, item.publicKeyRef);
    return publicKey === null ? [] : [{ ...item, publicKey }];
  });
}

/** Takes the row's columns in `hubView`'s order, and the reference check of its snapshot. */
export const mapSessionRow = (/** @type {Row} */ [id, h, harness, machineId, repoId, worktreePath, gitBranch, uiBranch, channel, title, goal, phase, statusText, detail, progress, state, startedTs, endedTs, updatedTs, summary, authorRef], /** @type {(ref: unknown) => number | null} */ identityRef) => ({
  id: String(id), handle: String(h), harness: String(harness),
  ...(authorRef === null || authorRef === undefined ? {} : { publicKeyRef: identityRef(authorRef) }),
  machineId: machineId ? String(machineId) : null, repoId: repoId ? String(repoId) : null,
  worktreePath: worktreePath ? String(worktreePath) : null, gitBranch: gitBranch ? String(gitBranch) : null,
  uiBranch: uiBranch ? String(uiBranch) : null, channel: String(channel),
  title: String(title), goal: goal ? String(goal) : null, phase: String(phase),
  statusText: statusText ? String(statusText) : null, detail: detail ? String(detail) : null,
  progress: progress === null ? null : Number(progress), state: String(state),
  startedAt: Number(startedTs), endedAt: endedTs === null ? null : Number(endedTs),
  updatedAt: Number(updatedTs), summary: summary ? String(summary) : null,
});

export const mapPlanFullRow = (/** @type {Row | null | undefined} */ row) => {
  if (!row) return null;
  const [id, slug, title, repoId, filePath, contentMd, status, authorHandle, sessionId, updatedTs] = row;
  return {
    id: String(id), slug: String(slug), title: String(title),
    repoId: repoId ? String(repoId) : null, filePath: filePath ? String(filePath) : null,
    contentMd: String(contentMd), contentLength: String(contentMd).length, status: String(status),
    authorHandle: authorHandle ? String(authorHandle) : null,
    sessionId: sessionId ? String(sessionId) : null, updatedAt: Number(updatedTs),
  };
};

/** Shape the reducer's rows into the hub model. @param {HubRows} raw */
export function shapeHubView(raw = {}) {
  const identities = identityTable(raw), identityRef = checkedIdentityRef(identities);
  /** @type {Record<string, HubProject>} */
  const meta = {};
  for (const [k, v, authorRef, ts] of raw.meta ?? []) meta[String(k)] = { ...parseJsonSafe(String(v), {}), authorRef: identityRef(authorRef), at: Number(ts) };
  /** @type {Map<string, any>} `any`: a cast at the read below would be compiled into the pinned program. */
  const milestonesByGoal = new Map();
  for (const [id, goalId, title, done, ownerHandle, sessionId, position, updatedTs] of raw.milestones ?? []) {
    const g = String(goalId);
    (milestonesByGoal.get(g) ?? milestonesByGoal.set(g, []).get(g)).push({
      id: String(id), goalId: g, title: String(title), done: Boolean(done),
      ownerHandle: ownerHandle ? String(ownerHandle) : null,
      sessionId: sessionId ? String(sessionId) : null,
      position: Number(position), updatedAt: Number(updatedTs),
    });
  }
  const goals = (raw.goals ?? []).map(([id, title, description, status, targetDate, position, updatedTs]) => {
    /** @type {HubMilestone[]} */
    const items = milestonesByGoal.get(String(id)) ?? [];
    const doneCount = items.filter((/** @type {HubMilestone} */ m) => m.done).length;
    return {
      id: String(id), title: String(title), description: description ? String(description) : null,
      status: String(status), targetDate: targetDate ? String(targetDate) : null,
      position: Number(position), updatedAt: Number(updatedTs),
      milestones: items,
      progress: items.length ? doneCount / items.length : (status === 'done' ? 1 : 0),
    };
  });
  const activeSessions = (raw.activeSessions ?? (raw.sessions ?? []).filter(r => r[15] !== 'ended')).map(row => mapSessionRow(row, identityRef));
  const archivedSessions = (raw.archivedSessions ?? (raw.sessions ?? []).filter(r => r[15] === 'ended')).map(row => mapSessionRow(row, identityRef));
  const sessions = [...activeSessions, ...archivedSessions];
  const worktrees = (raw.worktrees ?? []).map(([id, repoId, machineId, path, branch, headSha, dirty, ahead, behind, ownerSessionId, ownerHandle, orphaned, note, scannedTs]) => ({
    id: String(id), repoId: String(repoId), machineId: machineId ? String(machineId) : null,
    path: String(path), branch: branch ? String(branch) : null, headSha: headSha ? String(headSha) : null,
    dirty: Boolean(dirty), ahead: Number(ahead), behind: Number(behind),
    ownerSessionId: ownerSessionId ? String(ownerSessionId) : null,
    ownerHandle: ownerHandle ? String(ownerHandle) : null,
    orphaned: Boolean(orphaned), note: note ? String(note) : null, scannedAt: Number(scannedTs),
  }));
  return {
    identities,
    project: meta.project ?? null,
    counts: {
      archivedSessions: Number(raw.counts?.archivedSessions ?? archivedSessions.length),
      events: Number(raw.counts?.events ?? (raw.events ?? []).length),
    },
    repos: (raw.repos ?? []).map(([id, name, path, remoteUrl, defaultBranch, role, notes, updatedTs]) => ({
      id: String(id), name: String(name), path: path ? String(path) : null,
      remoteUrl: remoteUrl ? String(remoteUrl) : null, defaultBranch: String(defaultBranch),
      role: String(role), notes: notes ? String(notes) : null, updatedAt: Number(updatedTs),
    })),
    machines: (raw.machines ?? []).map(([id, hostname, os, arch, cpuPct, memUsedMb, memTotalMb, diskPct, loadAvg, harnessesJson, processesJson, runnerOnline, updatedTs]) => ({
      id: String(id), hostname: String(hostname), os: os ? String(os) : null, arch: arch ? String(arch) : null,
      cpuPct: cpuPct === null ? null : Number(cpuPct), memUsedMb: memUsedMb === null ? null : Number(memUsedMb),
      memTotalMb: memTotalMb === null ? null : Number(memTotalMb), diskPct: diskPct === null ? null : Number(diskPct),
      loadAvg: loadAvg ? String(loadAvg) : null,
      harnesses: parseJsonSafe(String(harnessesJson), []),
      processes: parseJsonSafe(String(processesJson), []),
      runnerOnline: Boolean(runnerOnline), updatedAt: Number(updatedTs),
    })),
    sessions,
    activeSessions,
    archivedSessions,
    worktrees,
    orphanedWorktrees: worktrees.filter(w => w.orphaned),
    goals,
    // Summary rows: a 240-character preview and the full length (hubPlan reads one plan whole)
    plans: (raw.plans ?? []).map(([id, slug, title, repoId, filePath, previewMd, contentLen, status, authorHandle, sessionId, updatedTs]) => ({
      id: String(id), slug: String(slug), title: String(title),
      repoId: repoId ? String(repoId) : null, filePath: filePath ? String(filePath) : null,
      previewMd: String(previewMd ?? ''), contentLength: Number(contentLen ?? 0), contentMd: null,
      status: String(status), authorHandle: authorHandle ? String(authorHandle) : null,
      sessionId: sessionId ? String(sessionId) : null, updatedAt: Number(updatedTs),
    })),
    channels: (raw.channels ?? []).map(([id, title, kind, repoId, sessionId, description, archived, updatedTs]) => ({
      id: String(id), title: String(title), kind: String(kind),
      repoId: repoId ? String(repoId) : null, sessionId: sessionId ? String(sessionId) : null,
      description: description ? String(description) : null, archived: Boolean(archived), updatedAt: Number(updatedTs),
    })),
    widgets: (raw.widgets ?? []).map(([id, title, kind, sessionId, channel, specJson, updatedTs]) => ({
      id: String(id), title: String(title), kind: String(kind),
      sessionId: sessionId ? String(sessionId) : null, channel: channel ? String(channel) : null,
      spec: parseJsonSafe(String(specJson), {}), updatedAt: Number(updatedTs),
    })),
    tools: (raw.tools ?? []).map(([id, title, description, icon, kind, topic, facetModule, viewRefJson, viewSha, previewRefJson, previewMetaJson, sessionId, channel, status, updatedTs, executableGrant]) => ({
      id: String(id), title: String(title), description: description ? String(description) : null,
      icon: icon ? String(icon) : null, kind: String(kind), topic: topic ? String(topic) : null,
      facetModule: facetModule ? String(facetModule) : null,
      viewRef: viewRefJson ? parseJsonSafe(String(viewRefJson), null) : null,
      viewSha: viewSha ? String(viewSha) : null,
      executableApproved: typeof executableGrant === 'string' && executableGrant === JSON.stringify([facetModule, viewRefJson, viewSha]),
      previewRef: previewRefJson ? parseJsonSafe(String(previewRefJson), null) : null,
      previewMeta: parseJsonSafe(String(previewMetaJson), {}),
      sessionId: sessionId ? String(sessionId) : null, channel: channel ? String(channel) : null,
      status: String(status), updatedAt: Number(updatedTs),
    })),
    hostActions: (raw.hostActions ?? []).map(([id, kind, targetMachine, payloadJson, status, by, ts, resultJson, updatedTs]) => ({
      id: String(id), kind: String(kind), targetMachine: targetMachine ? String(targetMachine) : null,
      payload: parseJsonSafe(String(payloadJson), {}), status: String(status),
      requestedByRef: identityRef(by), requestedAt: Number(ts),
      result: resultJson ? parseJsonSafe(String(resultJson), null) : null, updatedAt: Number(updatedTs),
    })),
    events: (raw.events ?? []).map(([op, ts, kind, text, detail, repoId, sessionId, h, url, authorRef, authorFingerprint]) => ({
      id: String(op), at: Number(ts), kind: String(kind), text: String(text),
      detail: detail ? String(detail) : null, repoId: repoId ? String(repoId) : null,
      sessionId: sessionId ? String(sessionId) : null, handle: h ? String(h) : null,
      url: url ? String(url) : null, authorRef: identityRef(authorRef), authorFingerprint: String(authorFingerprint),
    })),
  };
}

