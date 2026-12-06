const normalizePublicKeyHex = value => typeof value === "string" && /^[a-f0-9]{3904}$/.test(value) ? value : null;
const parseJsonSafe = (raw, fallback) => {
  if (typeof raw !== 'string') return fallback;
  try { return JSON.parse(raw); } catch { return fallback; }
};

/** Resolve a reference only against the dictionary from the same hub snapshot. */
export function resolveHubIdentity(snapshot, ref) {
  if (ref === null || ref === undefined) return null;
  if (!Number.isSafeInteger(ref) || ref < 0 || !Array.isArray(snapshot?.identities) || ref >= snapshot.identities.length) throw Error('hub_identity_reference_invalid');
  const key = snapshot.identities[ref];
  if (typeof key !== 'string' || normalizePublicKeyHex(key) !== key) throw Error('hub_identity_invalid');
  return key;
}

export function identityTable(raw) {
  const identities = raw?.identities ?? [];
  if (!Array.isArray(identities) || new Set(identities).size !== identities.length || identities.some(key => typeof key !== 'string' || normalizePublicKeyHex(key) !== key)) throw Error('hub_identity_invalid');
  return [...identities];
}

export const checkedIdentityRef = identities => ref => {
  resolveHubIdentity({ identities }, ref);
  return ref ?? null;
};

/** Full authenticated keys for local message routing; do not persist a ref alone. */
export function hubAgentAliases(snapshot) {
  return [...(snapshot?.activeSessions ?? []), ...(snapshot?.archivedSessions ?? [])].flatMap(item => {
    const publicKey = resolveHubIdentity(snapshot, item.publicKeyRef);
    return publicKey === null ? [] : [{ ...item, publicKey }];
  });
}

export const mapSessionRow = ([id, h, harness, machineId, repoId, worktreePath, gitBranch, uiBranch, channel, title, goal, phase, statusText, detail, progress, state, startedTs, endedTs, updatedTs, summary, authorRef], identityRef) => ({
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

export const mapPlanFullRow = row => {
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

export function shapeHubView(raw = {}) {
  const identities = identityTable(raw), identityRef = checkedIdentityRef(identities);
  const meta = {};
  for (const [k, v, authorRef, ts] of raw.meta ?? []) meta[String(k)] = { ...parseJsonSafe(String(v), {}), authorRef: identityRef(authorRef), at: Number(ts) };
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
    const items = milestonesByGoal.get(String(id)) ?? [];
    const doneCount = items.filter(m => m.done).length;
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
    plans: (raw.plans ?? []).map(row => {
      // Summary rows have 11 cols (preview_md, content_len); tolerate legacy 10-col rows too.
      if (row.length >= 11) {
        const [id, slug, title, repoId, filePath, previewMd, contentLen, status, authorHandle, sessionId, updatedTs] = row;
        return {
          id: String(id), slug: String(slug), title: String(title),
          repoId: repoId ? String(repoId) : null, filePath: filePath ? String(filePath) : null,
          previewMd: String(previewMd ?? ''), contentLength: Number(contentLen ?? 0), contentMd: null,
          status: String(status), authorHandle: authorHandle ? String(authorHandle) : null,
          sessionId: sessionId ? String(sessionId) : null, updatedAt: Number(updatedTs),
        };
      }
      return mapPlanFullRow(row);
    }),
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
    decisions: (raw.decisions ?? []).map(([id, kind, title, detail, options, by, ts, decision, note, decidedBy, decidedTs]) => ({
      id: String(id), kind: String(kind), title: String(title), detail: detail ? String(detail) : null,
      options: parseJsonSafe(String(options), []), requestedByRef: identityRef(by), requestedAt: Number(ts),
      decision: decision ? String(decision) : null, note: note ? String(note) : null,
      decidedByRef: identityRef(decidedBy), decidedAt: decidedTs === null ? null : Number(decidedTs),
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

