// session/readiness.mjs: one readiness per session, derived only from Chronolog status/revision.
import test from 'node:test';
import assert from 'node:assert/strict';
import { atLeast, deriveReadiness, readinessEdges, readinessOf, reads, roleFor, roleOf } from '../../session/readiness.mjs';

/** A session double: status, revision and access queries the test controls, with both notices. */
function fakeSession({ privateLog = true, status = {}, roles = {}, removed = [] } = {}) {
  const change = new Set(), statusListeners = new Set();
  const key = 'k'.repeat(64);
  const session = {
    genesis: { privateLog },
    device: { identity: { publicKey: key } },
    status: { phase: 'ready', database: 'ready', canAuthor: true, pendingOperations: 0, materializationError: null, ...status },
    roles: { ...roles },
    revisionValue: { digest: 'd0' },
    revision() { return this.revisionValue; },
    isReader() { return this.roles.reader === true; },
    isWriter() { return this.roles.writer === true; },
    isAdministrator() { return this.roles.administrator === true; },
    isMember() { return this.roles.member === true; },
    admission: { roster: () => ({ admission: { removed } }) },
    onChange(listener) { change.add(listener); return () => change.delete(listener); },
    onStatus(listener) { statusListeners.add(listener); return () => statusListeners.delete(listener); },
    listeners: () => change.size + statusListeners.size,
    changed() { for (const listener of [...change]) listener({}); },
    setStatus(next) { this.status = { ...this.status, ...next }; for (const listener of [...statusListeners]) listener(this.status); },
  };
  return session;
}

test('derivation: access, control, state, history, keys, settled', () => {
  const session = fakeSession({ status: { controlSnapshot: 'pending-verification', keyState: 'missing-lockbox' } });
  assert.deepEqual(deriveReadiness(session), {
    access: 'awaiting', role: 'peer', control: 'pending-verification', state: 'own', history: 'current', keys: 'missing-lockbox',
    presentation: 'replayed', canAuthor: true, fold: 'idle', basis: null, settled: false, waitingHistory: 0, excluded: 0,
  });
  session.roles = { reader: true, writer: true };
  session.status = { ...session.status, controlSnapshot: undefined, snapshot: 'pending-verification', extensions: { history: 'catching-up' } };
  const value = deriveReadiness(session);
  assert.equal(value.access, 'writer');
  assert.equal(value.state, 'pending-verification');
  assert.equal(value.settled, false, 'history catching up');
  session.status = { ...session.status, extensions: { history: 'current' } };
  assert.equal(deriveReadiness(session).settled, false, 'a signed snapshot is still pending');
  session.status = { ...session.status, snapshot: undefined };
  assert.equal(deriveReadiness(session).settled, true, 'independent replay settles the candidate');
  session.roles.administrator = true;
  assert.equal(deriveReadiness(session).access, 'administrator');
});

test('provisional presentation is usable while state verification is pending', () => {
  const session = fakeSession({ roles: { reader: true, writer: true }, status: { snapshot: 'pending-verification', presentation: 'provisional' } });
  const readiness = readinessOf(session), seen = [];
  assert.equal(readiness.value.presentation, 'provisional');
  assert.equal(readiness.value.canAuthor, true);
  assert.equal(readiness.value.access, 'writer');
  assert.equal(readiness.value.settled, false);
  const stop = readiness.subscribe(value => seen.push(value.presentation), { fields: ['presentation'] });
  session.setStatus({ presentation: undefined, snapshot: undefined });
  assert.deepEqual(seen, ['replayed']);
  stop();
});

test('a late op waiting for history or an excluded op never makes the fold pending; real dependencies do', () => {
  const dep = n => n.toString(16).padStart(64, '0');
  const parked = fakeSession({ status: { pendingDependencies: [`history/${dep(1)}`, `history/${dep(2)}`, `excluded/${dep(3)}`] } });
  const value = deriveReadiness(parked);
  assert.equal(value.fold, 'idle', 'a session booted from a snapshot stays usable');
  assert.equal(value.waitingHistory, 2);
  assert.equal(value.excluded, 1);
  for (const real of [`cas/${dep(4)}`, `module/${dep(5)}`, `op/${dep(6)}`]) {
    assert.equal(deriveReadiness(fakeSession({ status: { pendingDependencies: [`history/${dep(1)}`, real] } })).fold, 'pending', real);
  }
});

test('access: removed only from the on-log removed list; a public log reads; a closed session is none', () => {
  assert.equal(deriveReadiness(fakeSession({ removed: ['k'.repeat(64)] })).access, 'removed');
  assert.equal(deriveReadiness(fakeSession({ removed: ['x'.repeat(64)] })).access, 'awaiting');
  assert.equal(deriveReadiness(fakeSession({ privateLog: false })).access, 'reader');
  assert.equal(deriveReadiness(fakeSession({ status: { phase: 'closed' }, roles: { reader: true } })).access, 'none');
  assert.ok(reads('writer') && !reads('awaiting') && !reads('removed'));
  assert.ok(atLeast('administrator', 'writer') && atLeast('writer', 'writer') && !atLeast('reader', 'writer') && !atLeast('removed', 'reader'));
});

test('role: a viewer reads a public log below writer; it follows membership and notifies', () => {
  const session = fakeSession({ privateLog: false });
  assert.equal(deriveReadiness(session).role, 'viewer');
  assert.equal(deriveReadiness(fakeSession({ privateLog: true })).role, 'peer', 'awaiting admission on a private log is a peer');
  assert.equal(deriveReadiness(fakeSession({ privateLog: true, roles: { reader: true } })).role, 'peer');
  const readiness = readinessOf(session), seen = [];
  const stop = readiness.subscribe(next => seen.push(next.role), { fields: ['role'] });
  session.roles = { writer: true }; session.changed();
  session.roles = { administrator: true }; session.changed();
  session.roles = {}; session.changed();
  stop();
  assert.deepEqual(seen, ['peer', 'viewer'], 'promotion and demotion, nothing for writer -> administrator');
  assert.equal(roleOf(session, 'x'.repeat(64)), 'viewer');
  assert.equal(roleFor('administrator', false), 'peer');
  assert.equal(roleFor('reader', true), 'peer');
});

test('basis: revision.basis when Chronolog reports it, null otherwise', () => {
  const session = fakeSession();
  assert.equal(deriveReadiness(session).basis, null);
  session.revisionValue = { digest: 'd1', basis: { kind: 'snapshot', opCount: 4 } };
  assert.deepEqual(deriveReadiness(session).basis, { kind: 'snapshot', opCount: 4 });
});

test('fold: pending, failed, stuck and opening from status', () => {
  const fold = status => deriveReadiness(fakeSession({ status })).fold;
  assert.equal(fold({}), 'idle');
  assert.equal(fold({ pendingOperations: 2 }), 'pending');
  assert.equal(fold({ pendingDependencies: ['a'] }), 'pending');
  assert.equal(fold({ materializationError: 'boom' }), 'failed');
  assert.equal(fold({ stuck: { opId: 'o' } }), 'stuck');
  assert.equal(fold({ database: 'opening' }), 'opening');
});

test('edges: became-reader, control-settled, state-settled, removed', () => {
  const base = { access: 'awaiting', control: 'pending-verification', state: 'pending-verification' };
  assert.deepEqual(readinessEdges(base, { access: 'reader', control: 'own', state: 'own' }), ['became-reader', 'control-settled', 'state-settled']);
  assert.deepEqual(readinessEdges({ ...base, access: 'reader' }, { ...base, access: 'removed' }), ['removed']);
  assert.deepEqual(readinessEdges({ ...base, access: 'reader' }, { ...base, access: 'writer' }), [], 'a role change is no reader edge');
  assert.deepEqual(readinessEdges(null, base), []);
});

test('one shared readiness per session: subscribes to onChange and onStatus once, notifies only on field changes', () => {
  const session = fakeSession({ status: { controlSnapshot: 'pending-verification' } });
  const readiness = readinessOf(session);
  assert.equal(readinessOf(session), readiness);
  const all = [], control = [], edges = [];
  const stops = [
    readiness.subscribe((next, previous, changed) => all.push(changed)),
    readiness.subscribe(next => control.push(next.control), { fields: ['control'] }),
    readiness.on('became-reader', () => edges.push('became-reader')),
    readiness.on('control-settled', () => edges.push('control-settled')),
  ];
  assert.equal(session.listeners(), 2, 'one onChange and one onStatus subscription for every consumer');
  session.changed(); session.setStatus({ pendingOperations: 0 });
  assert.deepEqual(all, [], 'no field changed, no notice');
  // Admitted during the control replay: a change notice, but access still waits for the replay.
  session.changed();
  assert.deepEqual(all, []);
  // The replay ends with a status notice only; access is decided then.
  session.roles = { reader: true, writer: true };
  session.setStatus({ controlSnapshot: undefined });
  assert.deepEqual(all, [['access', 'control', 'settled']]);
  assert.deepEqual(control, ['own']);
  assert.deepEqual(edges, ['became-reader', 'control-settled']);
  session.setStatus({ keyState: 'ready' });
  assert.deepEqual(all.at(-1), ['keys']);
  assert.deepEqual(control, ['own'], 'a field filter skips other fields');
  for (const stop of stops) stop();
  assert.equal(session.listeners(), 0, 'the last unsubscribe detaches from the session');
});

test('value derives afresh between notices', () => {
  const session = fakeSession();
  const readiness = readinessOf(session);
  assert.equal(readiness.value.access, 'awaiting');
  session.roles.reader = true;
  assert.equal(readiness.value.access, 'reader');
});
