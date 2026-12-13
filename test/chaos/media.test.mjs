// Unit tests for the media (call page) parts of the chaos harness: the media
// actions' preconditions and effects, the media preset, replay stability of the
// existing presets, and the call-view invariant checks. Part of `npm run test:ci`.
import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { ACTIONS, MEDIA_ACTIONS, MEDIA_PRESETS, PRESETS, applyEntry, eligibleActions, paramsStillValid, registryFor } from './actions.mjs';
import { createModel, callTabs, joinedParticipants, participantName } from './model.mjs';
import { createPlanner, runIdForSeed } from './planner.mjs';
import { checkCallViews, INVARIANTS, PICTURE_LUMINANCE } from './invariants.mjs';

const mediaModel = (extra = {}) => createModel({ pages: ['notes', 'journal'], browsers: 4, accounts: true, shaping: true, skew: true, media: ['call'], ...extra });
const apply = (model, name, params, result) => assert.equal(applyEntry(model, { name, params }, result), true, name);

/** Planned log of a preset/seed against a dry model (results synthesized as in a passing run). */
function plannedLog(preset, seed, model, steps = 300) {
  const registry = registryFor(preset);
  const planner = createPlanner({ seed, runId: runIdForSeed(seed), healEvery: 10, registry });
  const log = [];
  for (let i = 0; i < steps; i++) {
    const entry = planner.next(model); log.push(entry);
    if (entry.name === 'heal') registry.heal.effect(model, registry.heal.plan(model));
    else applyEntry(model, entry, entry.name.includes('addNote') || entry.name === 'race.saveKill' ? { operationId: 'x' + i, saved: true, retained: entry.params.text } : {}, registry);
  }
  return log;
}
const digest = log => createHash('sha256').update(JSON.stringify(log)).digest('hex').slice(0, 16);

test('existing presets replay exactly as before the media actions existed (pinned plan digests)', () => {
  // Digests of 300 planned entries (re-recorded 2026-12-13: network shaping targets the page log's
  // attest route instead of the removed host peer routes; mapping those route strings back gives the
  // 2026-12-08 digests, so the planned actions are unchanged).
  const pinned = { 'chaos/1': '5e0e937fc22d9574', 'chaos/77': 'fa3316307a254015', 'membership/2': '397397abebddae9a',
    'network/3': 'e514dbf53a1e133c', 'stress/1': 'b267527e656b258d' };
  for (const [key, value] of Object.entries(pinned)) {
    const [preset, seed] = key.split('/');
    assert.equal(digest(plannedLog(preset, Number(seed), createModel({ pages: ['notes', 'journal'], browsers: 4, accounts: true, shaping: true, skew: true }))), value, key);
    // A world with a media page does not change them either: media actions weigh 0 outside media presets.
    assert.equal(digest(plannedLog(preset, Number(seed), mediaModel())), value, `${key} (media fixture)`);
  }
});

test('media actions weigh zero in the registry and only media presets weight them', () => {
  for (const name of Object.keys(MEDIA_ACTIONS)) assert.equal(ACTIONS[name].weight, 0, name);
  for (const preset of Object.keys(PRESETS)) {
    const registry = registryFor(preset), weighted = Object.keys(MEDIA_ACTIONS).filter(name => registry[name].weight > 0);
    if (MEDIA_PRESETS.includes(preset)) assert.ok(weighted.length >= 7, preset); else assert.deepEqual(weighted, [], preset);
  }
});

test('the call lifecycle in the model: open, join, toggles, leave, reload, close, closeProfile', () => {
  const model = mediaModel();
  apply(model, 'browser.enroll', { profile: 'b0', tab: 't0', slug: 'notes' });
  assert.equal(eligibleActions(model, registryFor('media')).some(item => item.name === 'media.join'), false);
  apply(model, 'media.open', { profile: 'b0', tab: 't1', slug: 'call', rtc: 'direct' });
  assert.deepEqual(model.profiles[0].call, { tab: 't1', slug: 'call', joined: false, camera: false, mic: false, screen: false, rtc: 'direct' });
  assert.equal(model.counters.tab, 2);
  // The notes model never sees the call tab.
  assert.deepEqual(model.profiles[0].tabs.map(tab => tab.id), ['t0']);
  assert.equal(applyEntry(model, { name: 'media.leave', params: { profile: 'b0', tab: 't1', slug: 'call' } }), false);
  apply(model, 'media.join', { profile: 'b0', tab: 't1', slug: 'call' });
  assert.deepEqual(joinedParticipants(model, 'call').map(item => item.id), ['b0']);
  apply(model, 'media.camera', { profile: 'b0', tab: 't1', slug: 'call' });
  apply(model, 'media.mic', { profile: 'b0', tab: 't1', slug: 'call' });
  apply(model, 'media.screen', { profile: 'b0', tab: 't1', slug: 'call' }, { screen: true });
  assert.deepEqual(model.profiles[0].call, { tab: 't1', slug: 'call', joined: true, camera: false, mic: false, screen: true, rtc: 'direct' });
  apply(model, 'media.reload', { profile: 'b0', tab: 't1', slug: 'call' });
  assert.equal(model.profiles[0].call.joined, false);
  assert.deepEqual(model.departures.map(item => item.how), ['reload']);
  apply(model, 'media.join', { profile: 'b0', tab: 't1', slug: 'call' });
  apply(model, 'browser.enroll', { profile: 'b1', tab: 't2', slug: 'notes' });
  apply(model, 'browser.closeProfile', { profile: 'b0' });
  assert.equal(model.profiles[0].call, null);
  assert.deepEqual(model.departures.map(item => item.how), ['reload', 'profile-closed']);
  // A replayed entry naming a call tab that no longer exists is skipped.
  assert.equal(paramsStillValid(model, { name: 'media.join', params: { profile: 'b0', tab: 't1', slug: 'call' } }), false);
});

test('invited friends join the call, can be removed, and removed devices are never callable again', () => {
  const model = mediaModel();
  apply(model, 'browser.enroll', { profile: 'b0', tab: 't0', slug: 'notes' });
  apply(model, 'media.invite', { profile: 'b1', tab: 't1', slug: 'call', rtc: 'blocked' }, { admitted: true });
  const friend = model.profiles[1];
  assert.equal(friend.account, 'friend'); assert.equal(friend.callMember, true); assert.deepEqual(friend.tabs, []);
  apply(model, 'media.join', { profile: 'b1', tab: 't1', slug: 'call' });
  assert.ok(MEDIA_ACTIONS['media.remove'].pre(model));
  apply(model, 'media.remove', { profile: 'b1', slug: 'call' });
  assert.equal(friend.callRevoked, true); assert.equal(friend.call.joined, false);
  assert.deepEqual(joinedParticipants(model, 'call'), []);
  assert.equal(paramsStillValid(model, { name: 'media.join', params: { profile: 'b1', tab: 't1', slug: 'call' } }), false);
  assert.ok(MEDIA_ACTIONS['media.revokedJoin'].pre(model));
  apply(model, 'media.close', { profile: 'b1', tab: 't1', slug: 'call' });
  // Without the tab, a removed friend cannot reopen the call page.
  assert.equal(paramsStillValid(model, { name: 'media.open', params: { profile: 'b1', tab: 't9', slug: 'call', rtc: 'direct' } }), false);
});

test('the media preset plans a deterministic, call-heavy run', () => {
  const a = plannedLog('media', 1, mediaModel(), 200), b = plannedLog('media', 1, mediaModel(), 200);
  assert.deepEqual(a, b);
  const names = a.map(entry => entry.name);
  for (const name of ['media.open', 'media.join', 'media.leave', 'media.camera', 'media.mic']) assert.ok(names.includes(name), name);
  assert.ok(names.filter(name => name.startsWith('media.')).length > names.length / 4);
  // Without a media page the media actions are never eligible.
  const plain = plannedLog('media', 1, createModel({ pages: ['notes', 'journal'], browsers: 4, accounts: true, shaping: true }), 100);
  assert.equal(plain.some(entry => entry.name.startsWith('media.')), false);
});

const tile = (name, extra = {}) => ({ label: name, name, self: false, muted: false, relay: false, frames: 50, framesRendered: 40, width: 640, luminance: 90,
  liveVideo: 1, liveAudio: 1, decodedDelta: 40, audioPacketsDelta: 100, audioEnergyDelta: 0.3, ...extra });
const self = name => ({ label: `${name} (You)`, name, self: true });
const view = (tiles, extra = {}) => ({ joined: true, lobby: false, relayPill: null, tiles, ...extra });
const want = (others, extra = {}) => ({ joined: true, revoked: false, rtc: 'direct', others, gone: [], removedNames: [], ...extra });
const peer = (id, extra = {}) => ({ name: participantName(id), rtc: 'direct', camera: true, mic: true, screen: false, ...extra });

test('call-view checks: flowing media, camera and mute state, screen share', () => {
  const b1 = participantName('b1');
  assert.deepEqual(checkCallViews({ b0: want([peer('b1')]) }, { b0: view([self('chaos-b0'), tile(b1)]) }), []);
  const kinds = (expected, views) => checkCallViews(expected, views).map(item => item.invariant);
  assert.deepEqual(kinds({ b0: want([peer('b1')]) }, { b0: view([self('chaos-b0'), tile(b1, { framesRendered: 0 })]) }), ['media-flows']);
  assert.deepEqual(kinds({ b0: want([peer('b1')]) }, { b0: view([self('chaos-b0'), tile(b1, { audioPacketsDelta: 0 })]) }), ['media-flows']);
  assert.deepEqual(kinds({ b0: want([peer('b1')]) }, { b0: view([self('chaos-b0')]) }), ['participants-visible']);
  assert.deepEqual(kinds({ b0: want([peer('b1')]) }, { b0: view([self('chaos-b0'), tile(b1), tile(b1)]) }), ['participants-visible']);
  // An echo of one's own presence rendered as a remote participant.
  assert.deepEqual(kinds({ b0: want([peer('b1')], { name: 'chaos-b0' }) }, { b0: view([self('chaos-b0'), tile('chaos-b0', { relay: true }), tile(b1)]) }), ['participants-visible']);
  assert.deepEqual(kinds({ b0: want([peer('b1', { camera: false })]) }, { b0: view([self('chaos-b0'), tile(b1)]) }), ['camera-state-shown']);
  assert.deepEqual(kinds({ b0: want([peer('b1', { camera: false })]) }, { b0: view([self('chaos-b0'), tile(b1, { luminance: 1 })]) }), []);
  assert.deepEqual(kinds({ b0: want([peer('b1')]) }, { b0: view([self('chaos-b0'), tile(b1, { luminance: PICTURE_LUMINANCE - 1 })]) }), ['camera-state-shown']);
  assert.deepEqual(kinds({ b0: want([peer('b1', { mic: false })]) }, { b0: view([self('chaos-b0'), tile(b1, { muted: true, audioEnergyDelta: 0 })]) }), []);
  assert.deepEqual(kinds({ b0: want([peer('b1', { mic: false })]) }, { b0: view([self('chaos-b0'), tile(b1, { audioEnergyDelta: 0 })]) }), ['mute-state-shown']);
  assert.deepEqual(kinds({ b0: want([peer('b1', { mic: false })]) }, { b0: view([self('chaos-b0'), tile(b1, { muted: true })]) }), ['muted-is-silent']);
  assert.deepEqual(kinds({ b0: want([peer('b1', { screen: true })]) }, { b0: view([self('chaos-b0'), tile(b1)]) }), ['screen-share-delivered']);
  assert.deepEqual(kinds({ b0: want([peer('b1', { screen: true })]) }, { b0: view([self('chaos-b0'), tile(b1, { liveVideo: 2 })]) }), []);
  assert.deepEqual(kinds({ b0: want([peer('b1')]) }, { b0: view([self('chaos-b0'), tile(b1, { liveVideo: 2 })]) }), ['screen-share-delivered']);
  // A participant who should be in the call but is in the lobby.
  assert.deepEqual(kinds({ b0: want([peer('b1')]) }, { b0: view([], { joined: false, lobby: true }) }), ['call-stays-joined']);
  // Not joined: nothing else is required of its view.
  assert.deepEqual(kinds({ b0: want([peer('b1')], { joined: false }) }, { b0: view([], { joined: false, lobby: true }) }), []);
});

test('call-view checks: relay honesty, departures and removed devices', () => {
  const b1 = participantName('b1'), b2 = participantName('b2');
  const kinds = (expected, views) => checkCallViews(expected, views).map(item => item.invariant);
  // A relay-only peer must be labelled as such, with the relay notice; no frames are required.
  const relayTile = tile(b1, { relay: true, framesRendered: 0, audioPacketsDelta: 0 });
  assert.deepEqual(kinds({ b0: want([peer('b1', { rtc: 'blocked' })]) }, { b0: view([self('chaos-b0'), relayTile], { relayPill: '1 peer(s) on relay' }) }), []);
  assert.deepEqual(kinds({ b0: want([peer('b1', { rtc: 'blocked' })]) }, { b0: view([self('chaos-b0'), relayTile]) }), ['relay-honest']);
  assert.deepEqual(kinds({ b0: want([peer('b1', { rtc: 'blocked' })]) }, { b0: view([self('chaos-b0'), tile(b1)], { relayPill: 'x' }) }), ['relay-honest']);
  assert.deepEqual(kinds({ b0: want([peer('b1')], { rtc: 'blocked' }) }, { b0: view([self('chaos-b0'), relayTile], { relayPill: '1 peer(s) on relay' }) }), []);
  // Two direct tabs shown as relay is a media failure, not honesty.
  assert.deepEqual(kinds({ b0: want([peer('b1')]) }, { b0: view([self('chaos-b0'), relayTile], { relayPill: 'x' }) }), ['media-flows']);
  // Departed and removed participants must be gone.
  assert.deepEqual(kinds({ b0: want([], { gone: [b2] }) }, { b0: view([self('chaos-b0'), tile(b2)]) }), ['left-disappears']);
  assert.deepEqual(kinds({ b0: want([], { gone: [b2], removedNames: [b2] }) }, { b0: view([self('chaos-b0'), tile(b2)]) }), ['removed-cannot-join']);
  // The removed device itself renders nobody and is not in the call.
  assert.deepEqual(kinds({ b2: want([], { revoked: true }) }, { b2: view([self(b2), tile(b1)]) }), ['removed-cannot-join']);
  assert.deepEqual(kinds({ b2: want([], { revoked: true }) }, { b2: view([], { joined: false, removed: true }) }), []);
  for (const name of ['call-join', 'call-stays-joined', 'participants-visible', 'media-flows', 'camera-state-shown', 'mute-state-shown', 'muted-is-silent',
    'screen-share-delivered', 'relay-honest', 'left-disappears', 'removed-cannot-join']) assert.ok(INVARIANTS[name], name);
  assert.ok(callTabs(mediaModel()).length === 0);
});

test('read-only invitees: their saves are never required, and any accepted one is a violation', async () => {
  const { checkViewerWrites } = await import('./invariants.mjs');
  const { requiredNotes } = await import('./model.mjs');
  const model = mediaModel();
  apply(model, 'browser.enroll', { profile: 'b0', tab: 't0', slug: 'notes' });
  apply(model, 'viewer.join', { profile: 'b1', tab: 't1', slug: 'notes' });
  assert.equal(model.profiles[1].role, 'reader');
  assert.ok(eligibleActions(model, registryFor('features')).some(item => item.name === 'viewer.write'));
  apply(model, 'viewer.write', { profile: 'b1', tab: 't1', slug: 'notes', n: 0, token: 'chaos-t-1', text: 'chaos-t-1 hello', waitMs: 5_000 }, { operationId: 'op-v', saved: true, retained: 'chaos-t-1 hello' });
  // An ordinary save by the same read-only device (browser.addNote picking its tab) is classified the same way.
  apply(model, 'browser.addNote', { profile: 'b1', tab: 't1', slug: 'notes', n: 1, token: 'chaos-t-2', text: 'chaos-t-2 x' }, { operationId: 'op-w', saved: true, retained: 'chaos-t-2 x' });
  assert.deepEqual(model.notes.notes.map(note => note.status), ['viewer', 'viewer']);
  assert.deepEqual(requiredNotes(model, 'notes'), []);
  const notes = new Map(model.notes.notes.map(note => [note.token, { ...note, slug: 'notes' }]));
  assert.deepEqual(checkViewerWrites({ id: 'agent/notes', slug: 'notes', rows: [{ text: 'chaos-t-1 hello', operationId: 'op-v' }] }, notes).map(item => item.invariant), ['viewer-never-writes']);
  assert.deepEqual(checkViewerWrites({ id: 'agent/journal', slug: 'journal', rows: [{ text: 'chaos-t-1 hello' }] }, notes), []);
  assert.equal(paramsStillValid(model, { name: 'viewer.write', params: { profile: 'b0', tab: 't0', slug: 'notes' } }), false);
  for (const name of ['viewer-never-writes', 'viewer-reads']) assert.ok(INVARIANTS[name]);
});
