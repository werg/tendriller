// The action registry. Each action is pure: `pre(model)` decides eligibility,
// `plan(rng, model, context)` draws every random choice into explicit parameters
// (so the log replays exactly), and `effect(model, params, result)` updates the
// model. Executors with real side effects live in driver.mjs under the same names.
import { allocate, bump, callTabs, isOwnerProfile, liveTabs, openProfiles, profileById, revokedTabs, tabById } from './model.mjs';
import { generateNoteText, noteToken } from './text.mjs';
import { HISTORY_ACTIONS } from './history-actions.mjs';
import { OPEN_ACTIONS } from './open-actions.mjs';
import { HOSTED_ACTIONS } from './hosted-actions.mjs';
import { FORK_ACTIONS } from './forks-actions.mjs';
import { UNIFIED_ACTIONS } from './unified-actions.mjs';

// Loading a document needs the network (page code is not saved for offline use by
// default), so navigation-type actions only pick online profiles. Saving does not.
const onlineTabs = model => liveTabs(model).filter(({ profile }) => profile.online);
const pickLive = (rng, model, { online = false } = {}) => {
  const { profile, tab } = rng.pick(online ? onlineTabs(model) : liveTabs(model));
  return { profile: profile.id, tab: tab.id, slug: tab.slug };
};
const agentRunning = model => model.agent === 'running';
// Owner-account devices are admitted automatically by an online member; other accounts only on pages they were approved on.
const canEnter = (model, profile, slug) => profile.enrolled.includes(slug) || (isOwnerProfile(profile) && agentRunning(model));
const guestProfiles = (model, account) => model.profiles.filter(profile => profile.account === account);
// Membership decisions come from an administrator device: an online owner-account tab on that page.
const adminTabs = (model, slug) => liveTabs(model).filter(({ profile, tab }) => isOwnerProfile(profile) && profile.online && tab.slug === slug)
  .map(({ profile, tab }) => ({ profile: profile.id, tab: tab.id }));
const pickAdmin = (rng, model, slug) => { const tabs = adminTabs(model, slug); return tabs.length ? rng.pick(tabs) : null; };
const pendingFriends = model => guestProfiles(model, 'friend').flatMap(profile => (profile.pending ?? []).map(slug => ({ profile: profile.id, slug })))
  .filter(item => adminTabs(model, item.slug).length);
const memberFriends = model => guestProfiles(model, 'friend').flatMap(profile => profile.enrolled.map(slug => ({ profile: profile.id, slug })))
  .filter(item => adminTabs(model, item.slug).length);
const noteItem = (rng, model, context, target, offset, kinds) => {
  const n = model.counters.note + offset, token = noteToken(context.runId, n);
  return { ...target, n, token, ...generateNoteText(rng, token, kinds ? rng.pick(kinds) : undefined) };
};
/** Shaping profiles for net.shape: every random choice is drawn into explicit parameters. */
const SHAPES = {
  slow: rng => ({ latencyMs: rng.int(100, 600), jitterMs: rng.int(0, 300), failRate: 0, truncateRate: 0, routes: null }),
  flaky: rng => ({ latencyMs: rng.int(0, 80), jitterMs: rng.int(0, 80), failRate: rng.pick([0.05, 0.15, 0.3]), truncateRate: 0,
    routes: rng.pick([null, '/sync/(control|mailbox)$', '/peers/(discovery|enrollment)$']) }),
  truncating: rng => ({ latencyMs: 0, jitterMs: 0, failRate: 0, truncateRate: rng.pick([0.05, 0.15]), routes: rng.pick(['/sync/(control|mailbox)$', '/(_tendril|peers)/']) }),
  hostile: rng => ({ latencyMs: rng.int(200, 900), jitterMs: rng.int(100, 500), failRate: 0.2, truncateRate: 0.05, routes: null }),
};

export const ACTIONS = ({
  'browser.enroll': {
    weight: 1.5,
    description: 'Open a brand-new browser profile and let the running agent program enroll it on a page.',
    pre: model => agentRunning(model) && model.host === 'running' && model.profiles.length < model.config.browsers,
    plan: (rng, model) => ({ profile: allocate(model, 'profile', 'b'), tab: allocate(model, 'tab', 't'), slug: rng.pick(model.config.pages) }),
    effect(model, params) {
      bump(model, 'profile', params.profile); bump(model, 'tab', params.tab);
      model.profiles.push({ id: params.profile, open: true, online: true, enrolled: [params.slug],
        tabs: [{ id: params.tab, slug: params.slug, draft: '' }] });
    },
  },
  'browser.addNote': {
    weight: 10,
    description: 'Type a generated note (unicode, emoji, multiline, whitespace, max/over length) and Save.',
    pre: model => liveTabs(model).length > 0,
    plan(rng, model, context) {
      const target = pickLive(rng, model), n = model.counters.note;
      const token = noteToken(context.runId, n);
      return { ...target, n, token, ...generateNoteText(rng, token) };
    },
    effect(model, params, result) {
      model.counters.note = Math.max(model.counters.note, params.n + 1);
      const tab = tabById(model, params.profile, params.tab);
      // A read-only member's attempt (features preset only) must never be accepted: status 'viewer'.
      const viewer = profileById(model, params.profile)?.role === 'reader';
      if (result?.operationId) model.notes[params.slug].push({ token: params.token, text: result.retained, origin: 'browser',
        profile: params.profile, step: model.step, operationId: result.operationId, status: viewer ? 'viewer' : result.saved ? 'saved' : 'uncertain', at: result.at ?? null });
      if (tab) tab.draft = result?.saved ? '' : null;
    },
  },
  'browser.draftReload': {
    weight: 4,
    description: 'Type a draft without saving, reload the tab; the draft must survive.',
    pre: model => onlineTabs(model).length > 0,
    plan(rng, model) {
      const target = pickLive(rng, model, { online: true });
      const { text } = generateNoteText(rng, `draft-${model.step}`, rng.pick(['plain', 'unicode', 'emoji', 'multiline']));
      return { ...target, text };
    },
    effect(model, params) { const tab = tabById(model, params.profile, params.tab); if (tab) tab.draft = params.text; },
  },
  'browser.reload': {
    weight: 4,
    description: 'Reload one application tab.',
    pre: model => onlineTabs(model).length > 0,
    plan: (rng, model) => pickLive(rng, model, { online: true }),
    effect() {},
  },
  'browser.reopenTab': {
    weight: 2,
    description: 'Close one tab and open the same page in a new tab of the same profile.',
    pre: model => onlineTabs(model).length > 0,
    plan: (rng, model) => ({ ...pickLive(rng, model, { online: true }), next: allocate(model, 'tab', 't') }),
    effect(model, params) {
      bump(model, 'tab', params.next);
      const tab = tabById(model, params.profile, params.tab);
      if (tab) Object.assign(tab, { id: params.next, draft: null });
    },
  },
  'browser.secondTab': {
    weight: 2,
    description: 'Open another tab on the same profile (shared device owner).',
    pre: model => openProfiles(model).some(profile => profile.online && profile.tabs.length < model.config.maxTabsPerProfile && profile.enrolled.length),
    plan(rng, model) {
      const profile = rng.pick(openProfiles(model).filter(item => item.online && item.tabs.length < model.config.maxTabsPerProfile && item.enrolled.length));
      return { profile: profile.id, tab: allocate(model, 'tab', 't'), slug: rng.pick(profile.enrolled) };
    },
    effect(model, params) {
      bump(model, 'tab', params.tab);
      profileById(model, params.profile)?.tabs.push({ id: params.tab, slug: params.slug, draft: '' });
    },
  },
  'browser.closeTab': {
    weight: 1,
    description: 'Close one of several tabs of a profile.',
    pre: model => openProfiles(model).some(profile => profile.tabs.length > 1),
    plan(rng, model) {
      const profile = rng.pick(openProfiles(model).filter(item => item.tabs.length > 1));
      return { profile: profile.id, tab: rng.pick(profile.tabs).id };
    },
    effect(model, params) {
      const profile = profileById(model, params.profile);
      if (profile) profile.tabs = profile.tabs.filter(tab => tab.id !== params.tab);
    },
  },
  'browser.tabChurn': {
    // Only in the `tabs` preset: other presets' pinned seeds keep their sequences.
    weight: 0,
    description: 'Open and close several tabs of one profile at once (docs/MULTI_TAB.md): new tabs, some closed while still booting, some existing tabs closed, some left hidden. Every tab networks for itself, so each tab left open must stay connected and converge.',
    pre: model => openProfiles(model).some(profile => profile.online && profile.enrolled.length),
    plan(rng, model) {
      const profile = rng.pick(openProfiles(model).filter(item => item.online && item.enrolled.length));
      const slug = rng.pick(profile.enrolled);
      const open = [];
      for (let i = 0, n = rng.int(1, 4); i < n; i++) open.push(`t${model.counters.tab + i}`);
      // Closed during boot, after 0-3 s: closing a tab at any time must not hurt its siblings.
      const closeEarly = open.filter(() => rng.chance(0.4)).map(id => ({ id, afterMs: rng.int(0, 3_000) }));
      const early = new Set(closeEarly.map(item => item.id));
      const kept = open.filter(id => !early.has(id));
      // Then close existing tabs until the profile is back within its tab limit (at least one stays).
      const existing = profile.tabs.map(tab => tab.id);
      const close = [];
      const total = () => existing.length - close.length + kept.length;
      for (const id of existing) if (total() > 1 && (total() > model.config.maxTabsPerProfile || rng.chance(0.25))) close.push(id);
      const remaining = [...existing.filter(id => !close.includes(id)), ...kept];
      const hide = remaining.filter(() => rng.chance(0.4));
      return { profile: profile.id, slug, open, closeEarly, close, hide };
    },
    effect(model, params) {
      const profile = profileById(model, params.profile);
      if (!profile) return;
      for (const id of params.open) bump(model, 'tab', id);
      const early = new Set(params.closeEarly.map(item => item.id));
      profile.tabs = profile.tabs.filter(tab => !params.close.includes(tab.id));
      for (const id of params.open) if (!early.has(id)) profile.tabs.push({ id, slug: params.slug, draft: '' });
    },
  },
  'browser.detailNavigation': {
    weight: 0,
    description: 'Open and close a note detail without reloading the document or losing the draft.',
    pre: model => onlineTabs(model).some(({ profile, tab }) => model.notes[tab.slug].some(note => note.status === 'saved' && note.profile === profile.id)),
    plan(rng, model) {
      const { profile, tab } = rng.pick(onlineTabs(model).filter(({ profile, tab }) => model.notes[tab.slug].some(note => note.status === 'saved' && note.profile === profile.id)));
      return { profile: profile.id, tab: tab.id, slug: tab.slug };
    },
    effect() {},
  },
  'browser.navigate': {
    weight: 2,
    description: 'Navigate a tab to the other page of the workspace (enrolling there first if needed).',
    pre: model => model.config.pages.length > 1 && onlineTabs(model).some(({ profile, tab }) =>
      model.config.pages.some(slug => slug !== tab.slug && canEnter(model, profile, slug))),
    plan(rng, model) {
      const candidates = onlineTabs(model).filter(({ profile, tab }) =>
        model.config.pages.some(slug => slug !== tab.slug && canEnter(model, profile, slug)));
      const { profile, tab } = rng.pick(candidates);
      const targets = model.config.pages.filter(slug => slug !== tab.slug && canEnter(model, profile, slug));
      return { profile: profile.id, tab: tab.id, from: tab.slug, slug: rng.pick(targets) };
    },
    effect(model, params) {
      const profile = profileById(model, params.profile), tab = tabById(model, params.profile, params.tab);
      if (!profile || !tab) return;
      if (!profile.enrolled.includes(params.slug)) profile.enrolled.push(params.slug);
      Object.assign(tab, { slug: params.slug, draft: null });
    },
  },
  'browser.offline': {
    weight: 3,
    description: 'context.setOffline(true) for one open profile.',
    pre: model => openProfiles(model).some(profile => profile.online),
    plan: (rng, model) => ({ profile: rng.pick(openProfiles(model).filter(item => item.online)).id }),
    effect(model, params) { const profile = profileById(model, params.profile); if (profile) profile.online = false; },
  },
  'browser.online': {
    weight: 3,
    description: 'context.setOffline(false) for one offline profile.',
    pre: model => openProfiles(model).some(profile => !profile.online),
    plan: (rng, model) => ({ profile: rng.pick(openProfiles(model).filter(item => !item.online)).id }),
    effect(model, params) { const profile = profileById(model, params.profile); if (profile) profile.online = true; },
  },
  'browser.closeProfile': {
    weight: 1,
    description: 'Close a whole browser profile (its persistent storage is kept).',
    pre: model => openProfiles(model).length > 1,
    plan: (rng, model) => ({ profile: rng.pick(openProfiles(model)).id }),
    effect(model, params) {
      const profile = profileById(model, params.profile);
      if (!profile) return;
      profile.open = false;
      // Closing the browser closes its call tab too (media actions only; absent otherwise).
      if (profile.call) leaveCall(model, profile, 'profile-closed', { close: true });
    },
  },
  'browser.reopenProfile': {
    weight: 2,
    description: 'Relaunch a closed browser profile from its persistent storage and reopen its tabs.',
    pre: model => model.profiles.some(profile => !profile.open),
    plan: (rng, model) => ({ profile: rng.pick(model.profiles.filter(item => !item.open)).id }),
    effect(model, params) {
      const profile = profileById(model, params.profile);
      if (!profile) return;
      Object.assign(profile, { open: true, online: true });
      for (const tab of profile.tabs) tab.draft = null;
    },
  },
  'race.saveKill': {
    weight: 1.5,
    description: 'Save a note in a browser and SIGKILL the agent program a random few milliseconds later (apply in flight).',
    pre: model => agentRunning(model) && liveTabs(model).length > 0,
    plan(rng, model, context) {
      const target = pickLive(rng, model), n = model.counters.note;
      const token = noteToken(context.runId, n);
      return { ...target, n, token, ...generateNoteText(rng, token, rng.pick(['plain', 'unicode', 'emoji'])), delayMs: rng.int(0, 400) };
    },
    effect(model, params, result) {
      ACTIONS['browser.addNote'].effect(model, params, result);
      model.agent = 'stopped';
    },
  },
  'agent.command': {
    weight: 5,
    description: 'A native addNote through a separate attach CLI process.',
    pre: agentRunning,
    plan(rng, model, context) {
      const n = model.counters.note, token = noteToken(context.runId, n);
      const { kind, text } = generateNoteText(rng, token, rng.pick(['plain', 'unicode', 'emoji', 'multiline', 'max']));
      return { slug: rng.pick(model.config.pages), n, token, kind, text: text.trim(), operation: `chaos-native-${context.runId}-${n}` };
    },
    effect(model, params, result) {
      model.counters.note = Math.max(model.counters.note, params.n + 1);
      if (result?.outcome || result?.uncertain) model.notes[params.slug].push({ token: params.token, text: result.retained ?? params.text, origin: 'native',
        step: model.step, operationId: result.operationId ?? null, status: result.outcome === 'accepted' ? 'saved' : 'uncertain', at: result.at ?? null });
    },
  },
  'agent.kill': {
    weight: 1.5,
    description: 'SIGKILL the agent program (no cleanup).',
    pre: agentRunning,
    plan: () => ({}),
    effect(model) { model.agent = 'stopped'; },
  },
  'agent.stop': {
    weight: 1,
    description: 'SIGTERM the agent program; browsers keep saving locally.',
    pre: agentRunning,
    plan: () => ({}),
    effect(model) { model.agent = 'stopped'; },
  },
  'agent.start': {
    weight: 3,
    description: 'Start the agent program again.',
    pre: model => model.agent === 'stopped',
    plan: () => ({}),
    effect(model) { model.agent = 'running'; },
  },
  'agent.pause': {
    weight: 1,
    description: 'SIGSTOP the agent program (frozen sockets and timers).',
    pre: agentRunning,
    plan: () => ({}),
    effect(model) { model.agent = 'paused'; },
  },
  'agent.resume': {
    weight: 3,
    description: 'SIGCONT a paused agent program.',
    pre: model => model.agent === 'paused',
    plan: () => ({}),
    effect(model) { model.agent = 'running'; },
  },
  'publish': {
    weight: 1,
    description: 'Publish a new signed UI version of one page while browsers are open (live update).',
    pre: agentRunning,
    plan(rng, model) {
      const slug = rng.pick(model.config.pages);
      return { slug, version: model.published[slug] + 1 };
    },
    effect(model, params, result) {
      model.published[params.slug] = Math.max(model.published[params.slug], params.version);
      if (result?.published) model.confirmedPublication[params.slug] = Math.max(model.confirmedPublication[params.slug], params.version);
    },
  },
  'host.restart': {
    weight: 0.5,
    description: 'Dispose and restart the local packed host on the same storage.',
    pre: model => model.config.hostRestart && model.host === 'running',
    plan: () => ({}),
    effect(model) { model.shaping = null; },
  },
  'net.fault': {
    weight: 1,
    description: 'Docker lab only: block UDP (forcing relay) or impair the link.',
    pre: model => model.config.network && model.network === null,
    plan: rng => ({ kind: rng.pick(['udp-blocked', 'impaired']) }),
    effect(model, params) { model.network = params.kind; },
  },
  'net.restore': {
    weight: 2,
    description: 'Docker lab only: remove the active packet fault.',
    pre: model => model.config.network && model.network !== null,
    plan: () => ({}),
    effect(model) { model.network = null; },
  },
  'wait': {
    weight: 2,
    description: 'Let time pass (timers, reconnect backoff).',
    pre: () => true,
    plan: rng => ({ ms: rng.int(100, 4_000) }),
    effect() {},
  },
  'guest.join': {
    weight: 1.2,
    description: 'Another person opens a page: a friend through an email-bound guest link (waiting for approval, or with an on-log invite), or a stranger who must be turned away.',
    pre: model => model.config.accounts && agentRunning(model) && model.host === 'running' && model.profiles.length < model.config.browsers,
    plan(rng, model) {
      const slug = rng.pick(model.config.pages), account = rng.pick(['friend', 'friend', 'stranger']);
      const base = { profile: allocate(model, 'profile', 'b'), tab: allocate(model, 'tab', 't'), slug, account };
      if (account === 'stranger') return { ...base, target: rng.pick(['owner-link', 'friend-link']) };
      // An on-log invite is created in an owner tab's devices view, so it needs one on that page.
      const admin = pickAdmin(rng, model, slug);
      const via = admin ? rng.pick(['approve', 'invite']) : 'approve';
      return { ...base, via, admin: via === 'invite' ? admin : null };
    },
    effect(model, params) {
      bump(model, 'profile', params.profile); bump(model, 'tab', params.tab);
      // On the page log a friend's signed-in device joins on the host's sign-in attestation
      // (attestedAdmission): a member at once, by link or invite. A stranger is turned away.
      const admitted = params.account === 'friend';
      model.profiles.push({ id: params.profile, account: params.account, open: true, online: true, enrolled: admitted ? [params.slug] : [],
        pending: admitted ? [] : [params.slug], revoked: [], tabs: [{ id: params.tab, slug: params.slug, draft: '' }] });
    },
  },
  'guest.approve': {
    weight: 3,
    description: 'An owner tab lets a waiting friend device in: the "Approve this device" button, or opening its #admit= code (the QR path) and confirming.',
    pre: model => model.config.accounts && pendingFriends(model).length > 0,
    plan(rng, model) {
      const item = rng.pick(pendingFriends(model));
      return { ...item, admin: pickAdmin(rng, model, item.slug), method: rng.pick(['button', 'qr']) };
    },
    effect(model, params) {
      const profile = profileById(model, params.profile);
      if (!profile) return;
      profile.pending = (profile.pending ?? []).filter(slug => slug !== params.slug);
      if (!profile.enrolled.includes(params.slug)) profile.enrolled.push(params.slug);
    },
  },
  'guest.remove': {
    weight: 0.8,
    description: 'An owner tab removes an approved friend device ("Remove device", rotating the page key); the friend\'s tab stays open.',
    pre: model => model.config.accounts && memberFriends(model).length > 0,
    plan(rng, model) {
      const item = rng.pick(memberFriends(model));
      return { ...item, admin: pickAdmin(rng, model, item.slug) };
    },
    effect(model, params) {
      const profile = profileById(model, params.profile);
      if (!profile) return;
      profile.enrolled = profile.enrolled.filter(slug => slug !== params.slug);
      profile.revoked = [...new Set([...(profile.revoked ?? []), params.slug])];
      model.removals.push({ profile: params.profile, slug: params.slug, step: model.step });
      // Saves of that device not yet seen applied may be ordered before or after the
      // removal: neither required nor forbidden.
      for (const note of model.notes[params.slug]) if (note.profile === params.profile && note.origin === 'browser' && !note.applied && note.status === 'saved') note.status = 'uncertain';
    },
  },
  'revoked.write': {
    weight: 1.5,
    description: 'A removed device tries to save on the page it was removed from; nobody may accept it.',
    pre: model => revokedTabs(model).length > 0,
    plan(rng, model, context) {
      const { profile, tab } = rng.pick(revokedTabs(model));
      return { ...noteItem(rng, model, context, { profile: profile.id, tab: tab.id, slug: tab.slug }, 0, ['plain', 'unicode']), waitMs: 5_000 };
    },
    effect(model, params, result) {
      model.counters.note = Math.max(model.counters.note, params.n + 1);
      if (result?.operationId) model.notes[params.slug].push({ token: params.token, text: result.retained, origin: 'browser', profile: params.profile,
        step: model.step, operationId: result.operationId, status: 'revoked', at: result.at ?? null });
    },
  },
  'browser.burst': {
    weight: 1.5,
    description: 'Several tabs (and optionally the agent) save at the same moment.',
    pre: model => liveTabs(model).length >= 2,
    plan(rng, model, context) {
      const tabs = [...liveTabs(model)];
      const count = Math.min(tabs.length, rng.int(2, 4));
      const items = [];
      for (let i = 0; i < count; i++) {
        const [{ profile, tab }] = tabs.splice(rng.int(0, tabs.length - 1), 1);
        items.push(noteItem(rng, model, context, { profile: profile.id, tab: tab.id, slug: tab.slug }, i, ['plain', 'unicode', 'emoji', 'multiline']));
      }
      let native = null;
      if (agentRunning(model) && rng.next() < 0.5) {
        const n = model.counters.note + count, token = noteToken(context.runId, n);
        const { kind, text } = generateNoteText(rng, token, 'plain');
        native = { slug: rng.pick(model.config.pages), n, token, kind, text: text.trim(), operation: `chaos-native-${context.runId}-${n}` };
      }
      return { items, native };
    },
    effect(model, params, result) {
      params.items.forEach((item, i) => ACTIONS['browser.addNote'].effect(model, item, result?.items?.[i] ?? null));
      if (params.native) ACTIONS['agent.command'].effect(model, params.native, result?.native ?? null);
    },
  },
  'reducer.slow': {
    // Only in presets that ask for it: every device replays the call for seconds.
    weight: 0,
    description: 'Save an operation on a page\'s slow reducer topic (installed by the agent program on first use) whose single reducer call burns most of its fuel, seconds on every device; meanwhile every open tab and the agent program must keep answering reads, saving and staying connected.',
    pre: model => agentRunning(model) && model.host === 'running' && model.shaping === null && !model.network && onlineTabs(model).length > 0,
    plan(rng, model) {
      // `burn`: the share of the topic's fuel budget the call uses.
      return { ...pickLive(rng, model, { online: true }), burn: rng.pick([0.6, 0.75, 0.9]), seq: model.counters.slow ?? 0 };
    },
    effect(model, params) { model.counters.slow = Math.max(model.counters.slow ?? 0, params.seq + 1); },
  },
  'net.shape': {
    weight: 1.5,
    description: 'Shape host traffic at the front Worker: latency and jitter, failed requests, truncated bodies.',
    pre: model => model.config.shaping && model.host === 'running' && model.shaping === null,
    plan(rng) {
      const kind = rng.pick(Object.keys(SHAPES));
      return { kind, ...SHAPES[kind](rng), seed: rng.u32() };
    },
    effect(model, params) { model.shaping = params.kind; },
  },
  'net.clear': {
    weight: 2,
    description: 'Remove the active traffic shaping.',
    pre: model => model.shaping !== null,
    plan: () => ({}),
    effect(model) { model.shaping = null; },
  },
  'net.dropSockets': {
    weight: 1.5,
    description: 'Close every WebSocket the host forwards (peer, hub and relay sockets reconnect).',
    pre: model => model.config.shaping && model.host === 'running',
    plan: () => ({}),
    effect() {},
  },
  'agent.skew': {
    weight: 0.7,
    description: 'Restart the agent program with a skewed wall clock (or back to the true time).',
    pre: model => model.config.skew && agentRunning(model),
    plan: (rng, model) => ({ skewMs: model.agentSkewMs !== 0 && rng.next() < 0.4 ? 0 : (rng.next() < 0.5 ? -1 : 1) * rng.int(2_000, 90_000) }),
    effect(model, params) { model.agentSkewMs = params.skewMs; model.agent = 'running'; },
  },
  'heal': {
    weight: 0, // Scheduled, never drawn.
    description: 'Restore every actor (agent running, profiles open and online, no faults) and check liveness.',
    pre: () => true,
    // A browser delivers a page's saved operations only while that page is open in
    // one of its tabs. Heal reopens a tab for every (profile, page) that holds a
    // submitted, not-yet-seen-applied browser operation and has no tab there.
    plan: model => ({ reopen: undeliveredWithoutTab(model).map(({ profile, slug }, i) =>
      ({ profile, slug, tab: `t${model.counters.tab + i}` })) }),
    effect(model, params = {}) {
      model.agent = 'running'; model.host = 'running'; model.network = null; model.shaping = null;
      for (const profile of model.profiles) Object.assign(profile, { open: true, online: true });
      for (const visitor of model.open?.visitors ?? []) visitor.online = true;
      for (const item of params.reopen ?? []) {
        bump(model, 'tab', item.tab);
        const profile = profileById(model, item.profile);
        if (!profile || profile.tabs.some(tab => tab.id === item.tab)) continue;
        if (!profile.enrolled.includes(item.slug)) profile.enrolled.push(item.slug);
        profile.tabs.push({ id: item.tab, slug: item.slug, draft: null });
      }
    },
  },
});

// ---- Media (call page) actions. Weight 0 here: they only enter runs through presets that weight them,
// so existing presets draw exactly what they drew before. ----
const hasMedia = model => (model.config.media ?? []).length > 0;
/** The participant stops being in the call; `close` also forgets its call tab. */
function leaveCall(model, profile, how, { close = false } = {}) {
  if (profile.call?.joined) model.departures?.push({ profile: profile.id, slug: profile.call.slug, step: model.step, how });
  if (close) profile.call = null;
  else if (profile.call) Object.assign(profile.call, { joined: false, camera: false, mic: false, screen: false });
}
const callable = (model, profile) => !profile.callRevoked && (profile.callMember || (isOwnerProfile(profile) && agentRunning(model)));
const openWithoutCall = model => openProfiles(model).filter(profile => profile.online && !profile.call && callable(model, profile));
const callTabsWhere = (model, test) => callTabs(model).filter(({ profile, call }) => !profile.callRevoked && test(profile, call));
const pickCall = (rng, model, test) => { const { profile, call } = rng.pick(callTabsWhere(model, test)); return { profile: profile.id, tab: call.tab, slug: call.slug }; };
const RTC_MODES = ['direct', 'direct', 'direct', 'direct', 'blocked'];
const removableFriends = model => model.profiles.filter(profile => profile.account === 'friend' && profile.callMember && !profile.callRevoked);
export const MEDIA_ACTIONS = Object.freeze({
  'media.open': {
    weight: 0,
    description: 'Open the call page in a new tab of an online profile (lobby); one in five tabs cannot create RTCPeerConnections (strict NAT stand-in: relay only).',
    pre: model => hasMedia(model) && model.host === 'running' && openWithoutCall(model).length > 0,
    plan: (rng, model) => ({ profile: rng.pick(openWithoutCall(model)).id, tab: allocate(model, 'tab', 't'), slug: rng.pick(model.config.media), rtc: rng.pick(RTC_MODES) }),
    effect(model, params) {
      bump(model, 'tab', params.tab);
      const profile = profileById(model, params.profile);
      if (!profile) return;
      profile.call = { tab: params.tab, slug: params.slug, joined: false, camera: false, mic: false, screen: false, rtc: params.rtc };
      profile.callMember = true;
    },
  },
  'media.join': {
    weight: 0,
    description: 'Type the participant name and click "Join call" (fake camera and microphone).',
    pre: model => callTabsWhere(model, (profile, call) => profile.online && !call.joined).length > 0,
    plan: (rng, model) => pickCall(rng, model, (profile, call) => profile.online && !call.joined),
    effect(model, params) { const call = profileById(model, params.profile)?.call; if (call) Object.assign(call, { joined: true, camera: true, mic: true, screen: false }); },
  },
  'media.leave': {
    weight: 0,
    description: 'Click "Leave call".',
    pre: model => callTabsWhere(model, (profile, call) => call.joined).length > 0,
    plan: (rng, model) => pickCall(rng, model, (profile, call) => call.joined),
    effect(model, params) { const profile = profileById(model, params.profile); if (profile?.call) leaveCall(model, profile, 'leave'); },
  },
  'media.camera': {
    weight: 0,
    description: 'Toggle the camera of a joined participant ("Turn off camera" / "Turn on camera").',
    pre: model => callTabsWhere(model, (profile, call) => call.joined).length > 0,
    plan: (rng, model) => pickCall(rng, model, (profile, call) => call.joined),
    effect(model, params) { const call = profileById(model, params.profile)?.call; if (call?.joined) call.camera = !call.camera; },
  },
  'media.mic': {
    weight: 0,
    description: 'Toggle the microphone of a joined participant ("Mute mic" / "Unmute mic").',
    pre: model => callTabsWhere(model, (profile, call) => call.joined).length > 0,
    plan: (rng, model) => pickCall(rng, model, (profile, call) => call.joined),
    effect(model, params) { const call = profileById(model, params.profile)?.call; if (call?.joined) call.mic = !call.mic; },
  },
  'media.screen': {
    weight: 0,
    description: 'Start or stop screen sharing (headless fake capture).',
    pre: model => callTabsWhere(model, (profile, call) => call.joined).length > 0,
    plan: (rng, model) => pickCall(rng, model, (profile, call) => call.joined),
    effect(model, params, result) { const call = profileById(model, params.profile)?.call; if (call?.joined && result?.screen !== undefined) call.screen = result.screen; },
  },
  'media.reload': {
    weight: 0,
    description: 'Reload the call tab (the participant drops out and is back in the lobby).',
    pre: model => callTabsWhere(model, profile => profile.online).length > 0,
    plan: (rng, model) => pickCall(rng, model, profile => profile.online),
    effect(model, params) { const profile = profileById(model, params.profile); if (profile?.call) leaveCall(model, profile, 'reload'); },
  },
  'media.close': {
    weight: 0,
    description: 'Close the call tab without leaving first.',
    pre: model => callTabs(model).length > 0,
    plan: (rng, model) => { const { profile, call } = rng.pick(callTabs(model)); return { profile: profile.id, tab: call.tab, slug: call.slug }; },
    effect(model, params) { const profile = profileById(model, params.profile); if (profile?.call) leaveCall(model, profile, 'close', { close: true }); },
  },
  'media.invite': {
    weight: 0,
    description: 'A friend opens the call page through an on-log writer invite (admitted by an online member) in a new browser.',
    pre: model => hasMedia(model) && model.config.accounts && agentRunning(model) && model.host === 'running' && model.profiles.length < model.config.browsers,
    plan: (rng, model) => ({ profile: allocate(model, 'profile', 'b'), tab: allocate(model, 'tab', 't'), slug: rng.pick(model.config.media), rtc: rng.pick(RTC_MODES) }),
    effect(model, params, result) {
      bump(model, 'profile', params.profile); bump(model, 'tab', params.tab);
      model.profiles.push({ id: params.profile, account: 'friend', open: true, online: true, enrolled: [], pending: [], revoked: [], tabs: [],
        call: { tab: params.tab, slug: params.slug, joined: false, camera: false, mic: false, screen: false, rtc: params.rtc },
        // Admission is the invite's job; a failed one is reported by the executor.
        callMember: result?.admitted === true });
    },
  },
  'media.remove': {
    weight: 0,
    description: 'The owner removes a friend\'s device from the call page (`page remove-device`, rotating the key); its tab stays open.',
    pre: model => hasMedia(model) && agentRunning(model) && removableFriends(model).length > 0,
    plan: (rng, model) => { const profile = rng.pick(removableFriends(model)); return { profile: profile.id, slug: profile.call?.slug ?? model.config.media[0] }; },
    effect(model, params) {
      const profile = profileById(model, params.profile);
      if (!profile) return;
      if (profile.call) leaveCall(model, profile, 'removed');
      profile.callRevoked = true;
    },
  },
  'viewer.join': {
    weight: 0,
    description: 'A friend opens a notes page through an on-log invite with the "Can read" role (admitted by an online member); later saves from that device must never be accepted.',
    pre: model => model.config.accounts && agentRunning(model) && model.host === 'running' && model.profiles.length < model.config.browsers,
    plan: (rng, model) => ({ profile: allocate(model, 'profile', 'b'), tab: allocate(model, 'tab', 't'), slug: rng.pick(model.config.pages) }),
    effect(model, params) {
      bump(model, 'profile', params.profile); bump(model, 'tab', params.tab);
      model.profiles.push({ id: params.profile, account: 'friend', role: 'reader', open: true, online: true, enrolled: [params.slug], pending: [], revoked: [],
        tabs: [{ id: params.tab, slug: params.slug, draft: '' }] });
    },
  },
  'viewer.write': {
    weight: 0,
    description: 'A read-only member tries to save a note (typing and clicking Save if the page offers it); nobody may accept it.',
    pre: model => liveTabs(model).some(({ profile }) => profile.role === 'reader'),
    plan(rng, model, context) {
      const { profile, tab } = rng.pick(liveTabs(model).filter(({ profile }) => profile.role === 'reader'));
      return { ...noteItem(rng, model, context, { profile: profile.id, tab: tab.id, slug: tab.slug }, 0, ['plain', 'unicode']), waitMs: 5_000 };
    },
    effect(model, params, result) { ACTIONS['browser.addNote'].effect(model, params, result); },
  },
  'media.revokedJoin': {
    weight: 0,
    description: 'A removed friend reopens the call page and tries to join; nobody may see or hear it, and it must receive nobody.',
    pre: model => callTabs(model).some(({ profile }) => profile.callRevoked && profile.online),
    plan: (rng, model) => { const { profile, call } = rng.pick(callTabs(model).filter(({ profile }) => profile.callRevoked && profile.online)); return { profile: profile.id, tab: call.tab, slug: call.slug }; },
    effect() {},
  },
});

// Registered after every existing action (order of zero-weight entries never changes a draw).
Object.freeze(Object.assign(ACTIONS, MEDIA_ACTIONS, HISTORY_ACTIONS, OPEN_ACTIONS, HOSTED_ACTIONS, FORK_ACTIONS, UNIFIED_ACTIONS));

export const actionNames = () => Object.keys(ACTIONS);

/**
 * Weight presets (action -> weight; unlisted actions keep their registry weight).
 *  - chaos: the registry as defined.
 *  - membership: people joining, being approved and removed, and removed devices writing.
 *  - network: traffic shaping, dropped sockets and clock skew under ordinary use.
 *  - stress: sustained concurrent load from many participants; no kills, pauses or restarts.
 */
export const PRESETS = Object.freeze({
  chaos: Object.freeze({}),
  navigation: Object.freeze({ 'browser.detailNavigation': 12, 'browser.addNote': 8, 'browser.draftReload': 5, 'browser.reload': 3, 'publish': 2 }),
  membership: Object.freeze({ 'guest.join': 4, 'guest.approve': 5, 'guest.remove': 2.5, 'revoked.write': 3, 'browser.burst': 2,
    'agent.kill': 0.5, 'race.saveKill': 0.5, 'host.restart': 0.25 }),
  network: Object.freeze({ 'net.shape': 5, 'net.clear': 1.5, 'net.dropSockets': 3, 'agent.skew': 2, 'browser.enroll': 3, 'browser.burst': 3,
    'agent.kill': 0.5, 'agent.pause': 0.5, 'host.restart': 0.5, 'browser.closeProfile': 0.5 }),
  stress: Object.freeze({ 'browser.enroll': 4, 'guest.join': 1.5, 'guest.approve': 4, 'guest.remove': 0.3, 'browser.addNote': 8, 'browser.burst': 10,
    'agent.command': 6, 'browser.secondTab': 2, 'browser.draftReload': 1, 'browser.reload': 1, 'browser.reopenTab': 0.5, 'browser.navigate': 1,
    'browser.offline': 0.5, 'browser.online': 2, 'browser.closeTab': 0.3, 'browser.closeProfile': 0, 'browser.reopenProfile': 2,
    'race.saveKill': 0, 'agent.kill': 0, 'agent.stop': 0, 'agent.pause': 0, 'agent.skew': 0, 'host.restart': 0,
    'publish': 0.3, 'net.shape': 0.5, 'net.clear': 1, 'net.dropSockets': 0.3, 'wait': 0.5 }),
  // Long reducer calls (seconds on every device) among ordinary saves, enrollments, reloads and
  // dropped sockets: devices must stay responsive, connected and convergent while they replay.
  // Many tabs per profile, opened and closed at any time, some hidden (docs/MULTI_TAB.md): every
  // tab networks for itself, so each must stay connected and converge.
  tabs: Object.freeze({ 'browser.tabChurn': 6, 'browser.addNote': 5, 'browser.enroll': 2, 'browser.burst': 1.5, 'agent.command': 1,
    'browser.reload': 1, 'browser.closeTab': 1, 'browser.offline': 0.5, 'browser.online': 1.5, 'net.dropSockets': 1, 'agent.kill': 0.3,
    'host.restart': 0.2 }),
  slow: Object.freeze({ 'reducer.slow': 6, 'browser.addNote': 6, 'browser.enroll': 3, 'agent.command': 3, 'browser.burst': 1.5,
    'browser.secondTab': 1, 'browser.reload': 1, 'browser.navigate': 0.5, 'browser.offline': 0.5, 'browser.online': 1.5,
    'net.dropSockets': 1, 'agent.kill': 0.3, 'host.restart': 0.2, 'wait': 0.5 }),
  // A call page beside the notes pages: participants join and leave, toggle camera, mic and screen,
  // reload and close the call; under dropped sockets, offline
  // spells, traffic shaping, agent kills and host restarts. Needs a fixture with a media page.
  // media.invite / media.remove / media.revokedJoin stay at 0: the call template has no admission UI and
  // the agent is only a writer there, so neither can invite or remove a device on the call page.
  media: Object.freeze({ 'browser.enroll': 5, 'media.open': 8, 'media.join': 12, 'media.leave': 1.5, 'media.camera': 3, 'media.mic': 3, 'media.screen': 1.5,
    'media.reload': 1, 'media.close': 0.5,
    'browser.addNote': 3, 'agent.command': 1, 'browser.burst': 0.5, 'browser.draftReload': 0.5, 'browser.secondTab': 0.5, 'browser.navigate': 0.5,
    'guest.join': 0.3, 'guest.approve': 1, 'guest.remove': 0.2, 'revoked.write': 0.5, 'publish': 0.3,
    'browser.offline': 2, 'browser.online': 3, 'browser.closeProfile': 0.4, 'net.dropSockets': 2.5, 'net.shape': 1, 'net.clear': 1.5,
    'agent.kill': 0.8, 'agent.stop': 0.3, 'agent.pause': 0.3, 'race.saveKill': 0.3, 'host.restart': 0.5, 'agent.skew': 0.2 }),
  // Niche features mixed with the usual faults: read-only invitees trying to write, a lighter call
  // workload, and ordinary membership churn. Needs a fixture with a media page.
  // Checkpoints and archived history: batches of notes for an administrator tab's checkpoint writer
  // to seal, brand-new devices booting from the snapshot (and reloading), late operations stamped
  // before it, under kills, offline spells, dropped sockets and host restarts. Wants --browsers 6.
  history: Object.freeze({ 'history.fill': 3, 'history.seal': 4, 'history.join': 2, 'history.lateOp': 2, 'history.bigState': 1, 'release.recover': 1,
    'browser.addNote': 4, 'browser.enroll': 1, 'browser.burst': 1, 'browser.reload': 1, 'browser.secondTab': 0.5, 'browser.navigate': 0.5,
    'browser.offline': 1, 'browser.online': 2, 'browser.closeProfile': 0.3, 'agent.command': 1, 'agent.kill': 0.5, 'agent.stop': 0.3,
    'race.saveKill': 0.3, 'host.restart': 0.3, 'net.dropSockets': 1, 'net.shape': 0.5, 'net.clear': 1, 'publish': 1.2, 'wait': 0.5,
    'guest.join': 0, 'guest.approve': 0, 'guest.remove': 0, 'revoked.write': 0, 'agent.pause': 0.2, 'agent.skew': 0 }),
  // Key rotation under history: friends join, are approved and removed (each removal rotates the page
  // key), removed devices try to write and read; meanwhile history fills, checkpoints seal (the host then
  // moves pruned lockbox sets into cold `cas` segments, recorded by history.seal) and brand-new devices
  // join after the rotations and boot from the snapshot. Wants --browsers 6.
  keys: Object.freeze({ 'guest.join': 3, 'guest.approve': 4, 'guest.remove': 2.5, 'revoked.write': 2, 'history.fill': 2, 'history.seal': 2.5,
    'history.join': 1.5, 'history.lateOp': 0.5, 'browser.addNote': 3, 'browser.burst': 1, 'browser.enroll': 1, 'agent.command': 1, 'browser.reload': 0.5,
    'browser.offline': 0.5, 'browser.online': 1.5, 'agent.kill': 0.4, 'host.restart': 0.25, 'net.dropSockets': 0.5, 'agent.pause': 0, 'agent.skew': 0,
    'net.shape': 0, 'publish': 0.2 }),
  // An open-write page beside the notes pages: anonymous visitors save (online and offline), the
  // agent program saves as a member and closes the page's history, under the usual faults. Needs a
  // fixture with an open page.
  open: Object.freeze({ 'open.visit': 3, 'open.anonWrite': 8, 'open.memberWrite': 3, 'open.anonOffline': 2, 'open.anonOnline': 3, 'open.close': 2,
    'browser.addNote': 2, 'browser.enroll': 1, 'agent.command': 1, 'browser.offline': 0.5, 'browser.online': 1, 'agent.kill': 0.5, 'agent.stop': 0.2,
    'host.restart': 0.3, 'net.dropSockets': 1.5, 'net.shape': 0.5, 'net.clear': 1, 'wait': 1, 'guest.join': 0, 'guest.approve': 0, 'guest.remove': 0,
    'revoked.write': 0, 'agent.pause': 0, 'agent.skew': 0, 'browser.draftReload': 0.5, 'browser.reload': 0.5 }),
  // Hosted MCP on the open page: writes (some at the same moment as a visitor's Save) and reads through
  // the host's MCP endpoint beside anonymous visitors and the agent, batches that push the page's
  // public history toward archive segments, history closes, agent kills and host restarts (the hosted
  // participant restores from its saved snapshot or the page checkpoint). Needs a fixture with an open page.
  hosted: Object.freeze({ 'mcp.connect': 20, 'mcp.write': 6, 'mcp.read': 5, 'open.fill': 1.5, 'open.visit': 2, 'open.anonWrite': 4, 'open.memberWrite': 2,
    'open.anonOffline': 1, 'open.anonOnline': 2, 'open.close': 1, 'browser.addNote': 1, 'browser.enroll': 0.5, 'agent.command': 0.5, 'agent.kill': 0.5,
    'host.restart': 0.6, 'net.dropSockets': 1, 'wait': 1, 'guest.join': 0, 'guest.approve': 0, 'guest.remove': 0, 'revoked.write': 0, 'agent.pause': 0,
    'agent.skew': 0, 'net.shape': 0.3, 'net.clear': 1, 'browser.offline': 0.3, 'browser.online': 1 }),
  // Forks of the open page (whose history open.fill pushes toward the archive) edited beside their
  // parent, previewed and merged back, under kills and host restarts. Needs a fixture with an open page.
  forks: Object.freeze({ 'fork.create': 3, 'fork.edit': 6, 'fork.merge': 2.5, 'source.publish': 1.5, 'open.fill': 1, 'open.memberWrite': 4, 'open.visit': 1.5, 'open.anonWrite': 3,
    'open.anonOffline': 0.5, 'open.anonOnline': 1.5, 'open.close': 0.5, 'browser.addNote': 1, 'browser.enroll': 0.5, 'agent.command': 0.5, 'agent.kill': 0.5,
    'agent.stop': 0.2, 'host.restart': 0.4, 'net.dropSockets': 1, 'wait': 0.5, 'guest.join': 0, 'guest.approve': 0, 'guest.remove': 0, 'revoked.write': 0,
    'agent.pause': 0, 'agent.skew': 0, 'net.shape': 0, 'browser.offline': 0.3, 'browser.online': 1 }),
  features: Object.freeze({ 'viewer.join': 2.5, 'viewer.write': 4, 'guest.join': 1, 'guest.approve': 2.5, 'guest.remove': 1, 'revoked.write': 1.5,
    'media.open': 2, 'media.join': 3, 'media.leave': 1, 'media.camera': 1.5, 'media.mic': 1.5, 'media.screen': 0.5, 'media.reload': 0.7,
    'media.close': 0.5,
    'browser.offline': 2, 'browser.online': 3, 'net.dropSockets': 2, 'net.shape': 1, 'agent.kill': 0.7, 'host.restart': 0.4 }),
  // Unified Chronolog/Tendriller preset: exercises `/_tendril/log/*` 1-RTT boot + authority-jet Prolly proofs,
  // Negentropy reconciliation, `409 EPOCH_ROTATION_REQUIRED` honest rewrap & Layer-1 wakeups, reference-counted
  // `/retain` CAS GC, and confidential `#~<branch>` switches alongside regular authoring, offline spells, and restarts.
  unified: Object.freeze({ 'log.reconcile': 5, 'log.epochRewrap': 4, 'branch.encryptedSwitch': 3,
    'browser.enroll': 3, 'browser.addNote': 5, 'browser.burst': 2, 'browser.reload': 1, 'browser.offline': 1, 'browser.online': 2,
    'agent.command': 2, 'agent.kill': 0.4, 'host.restart': 0.3, 'net.dropSockets': 1, 'net.shape': 0.5, 'net.clear': 1 }),
});

/** The registry with a preset's weights (for planning only: preconditions and effects are unchanged). */
export function registryFor(preset = 'chaos') {
  const weights = PRESETS[preset];
  if (!weights) throw Error(`Unknown chaos preset: ${preset} (${Object.keys(PRESETS).join(', ')})`);
  for (const name of Object.keys(weights)) if (!ACTIONS[name]) throw Error(`Preset ${preset} names an unknown action: ${name}`);
  return Object.freeze(Object.fromEntries(Object.entries(ACTIONS).map(([name, action]) =>
    [name, name in weights && name !== 'heal' ? { ...action, weight: weights[name] } : action])));
}

/** [{ profile, slug }] with a submitted browser operation not yet seen applied and no tab of that profile on that page. */
export function undeliveredWithoutTab(model) {
  const out = [];
  for (const [slug, notes] of Object.entries(model.notes)) for (const note of notes) {
    if (note.origin !== 'browser' || note.applied || !note.operationId || note.status !== 'saved') continue;
    if (out.some(item => item.profile === note.profile && item.slug === slug)) continue;
    const profile = profileById(model, note.profile);
    if (!profile || !profile.enrolled.includes(slug) || profile.tabs.some(tab => tab.slug === slug)) continue;
    out.push({ profile: note.profile, slug });
  }
  return out;
}

export function eligibleActions(model, registry = ACTIONS, { exclude = [] } = {}) {
  return Object.entries(registry).filter(([name, action]) => !exclude.includes(name) && action.weight > 0 && action.pre(model))
    .map(([name, action]) => ({ name, action, weight: action.weight }));
}

/** Draw the next action for this model. Throws if nothing is eligible (wait always is). */
export function chooseAction(rng, model, context, registry = ACTIONS, options = {}) {
  const choice = rng.weighted(eligibleActions(model, registry, options));
  return { name: choice.name, params: choice.action.plan(rng, model, context) };
}

/** Apply an entry's effect. Returns false (and leaves the model unchanged) if its precondition fails. */
export function applyEntry(model, entry, result, registry = ACTIONS) {
  const action = registry[entry.name];
  if (!action) throw Error(`Unknown chaos action: ${entry.name}`);
  if (!action.pre(model) || !paramsStillValid(model, entry)) return false;
  action.effect(model, entry.params, result);
  return true;
}

/** The entries of a log that would apply in a dry model run (results unknown). */
export function applicableEntries(entries, { pages, browsers, network = false, hostRestart = true, accounts = false, shaping = false, skew = false, media = [], open = [] }, createModel) {
  const model = createModel({ pages, browsers, network, hostRestart, accounts, shaping, skew, media, open });
  return entries.filter(entry => entry.name === 'heal'
    ? (ACTIONS.heal.effect(model, entry.params ?? {}), true)
    : applyEntry(model, entry, entry.name === 'browser.addNote' || entry.name === 'race.saveKill'
      ? { operationId: `dry-${entry.params.n}`, saved: true, retained: entry.params.text } : undefined));
}

/** A replayed or shrunk entry may name a profile/tab that no longer exists in this model. */
export function paramsStillValid(model, { name, params }) {
  if (name === 'browser.enroll') return !profileById(model, params.profile);
  if (name === 'guest.join') return !profileById(model, params.profile)
    && (params.via !== 'invite' || adminTabs(model, params.slug).some(item => item.profile === params.admin?.profile && item.tab === params.admin?.tab));
  if (name === 'guest.approve' || name === 'guest.remove') {
    const profile = profileById(model, params.profile);
    const admin = params.admin && adminTabs(model, params.slug).some(item => item.profile === params.admin.profile && item.tab === params.admin.tab);
    return Boolean(profile?.account === 'friend' && admin && (name === 'guest.approve' ? (profile.pending ?? []).includes(params.slug) : profile.enrolled.includes(params.slug)));
  }
  if (name === 'revoked.write') {
    const profile = profileById(model, params.profile), tab = tabById(model, params.profile, params.tab);
    return Boolean(profile?.open && tab?.slug === params.slug && (profile.revoked ?? []).includes(params.slug));
  }
  if (name === 'browser.burst') {
    const keys = params.items.map(item => `${item.profile}/${item.tab}`);
    return new Set(keys).size === keys.length && params.items.every(item => paramsStillValid(model, { name: 'browser.addNote', params: item }));
  }
  if (name === 'browser.secondTab') {
    const profile = profileById(model, params.profile);
    return Boolean(profile?.open && profile.online && profile.enrolled.includes(params.slug) && profile.tabs.length < model.config.maxTabsPerProfile);
  }
  if (name === 'browser.tabChurn') {
    const profile = profileById(model, params.profile);
    if (!profile?.open || !profile.online || !profile.enrolled.includes(params.slug)) return false;
    const early = new Set(params.closeEarly.map(item => item.id));
    const existing = new Set(profile.tabs.map(tab => tab.id));
    // New ids must still be unused; closed tabs must exist; at least one tab stays open.
    return params.open.every(id => !existing.has(id)) && params.close.every(id => existing.has(id))
      && profile.tabs.length - params.close.length + params.open.filter(id => !early.has(id)).length > 0;
  }
  if (name === 'browser.navigate') {
    const profile = profileById(model, params.profile), tab = tabById(model, params.profile, params.tab);
    return Boolean(profile?.open && profile.online && tab?.slug && tab.slug !== params.slug && (model.agent === 'running' || profile.enrolled.includes(params.slug)));
  }
  if (['browser.addNote', 'race.saveKill', 'browser.draftReload', 'browser.detailNavigation', 'browser.reload', 'browser.reopenTab', 'reducer.slow', 'branch.encryptedSwitch'].includes(name)) {
    const profile = profileById(model, params.profile), tab = tabById(model, params.profile, params.tab);
    return Boolean(profile?.open && (name === 'browser.addNote' || name === 'race.saveKill' || profile.online) && tab?.slug
      && profile.enrolled.includes(tab.slug) && tab.slug === (params.slug ?? tab.slug));
  }
  if (name === 'browser.closeTab') {
    const profile = profileById(model, params.profile);
    return Boolean(profile?.open && profile.tabs.length > 1 && profile.tabs.some(tab => tab.id === params.tab));
  }
  if (name === 'browser.offline') return Boolean(profileById(model, params.profile)?.open && profileById(model, params.profile).online);
  if (name === 'browser.online') return Boolean(profileById(model, params.profile)?.open && !profileById(model, params.profile).online);
  if (name === 'browser.closeProfile') return Boolean(profileById(model, params.profile)?.open);
  if (name === 'browser.reopenProfile') return Boolean(profileById(model, params.profile) && !profileById(model, params.profile).open);
  if (name === 'publish') return params.version > model.published[params.slug];
  if (name === 'media.open') { const profile = profileById(model, params.profile); return Boolean(profile?.open && profile.online && !profile.call && !profile.callRevoked); }
  if (name === 'media.invite' || name === 'viewer.join' || name === 'history.join') return !profileById(model, params.profile);
  if (name === 'fork.create') return !(model.forks ?? []).some(fork => fork.slug === params.slug);
  if (name === 'fork.edit' || name === 'fork.merge') return (model.forks ?? []).some(fork => fork.slug === params.slug);
  if (name === 'mcp.connect') return !model.mcp?.connected;
  if (name === 'mcp.write') return !params.visitorNote || (model.open?.visitors ?? []).some(item => item.id === params.visitorNote.profile && item.tab === params.visitorNote.tab);
  if (name.startsWith('open.')) {
    const visitor = (model.open?.visitors ?? []).find(item => item.id === params.profile);
    if (name === 'open.visit') return !visitor && !profileById(model, params.profile);
    if (name === 'open.anonWrite') return Boolean(visitor && visitor.tab === params.tab && visitor.slug === params.slug);
    if (name === 'open.anonOffline') return Boolean(visitor?.online);
    if (name === 'open.anonOnline') return Boolean(visitor && !visitor.online);
    return true;
  }
  if (name === 'history.bigState') {
    const profile = profileById(model, params.profile), tab = tabById(model, params.profile, params.tab);
    return Boolean(profile?.open && profile.online && tab?.slug === params.slug && profile.enrolled.includes(params.slug));
  }
  if (name === 'history.seal') {
    const profile = profileById(model, params.profile), tab = tabById(model, params.profile, params.tab);
    return Boolean(profile?.open && profile.online && isOwnerProfile(profile) && tab?.slug === params.slug && profile.enrolled.includes(params.slug));
  }
  if (name === 'viewer.write') {
    const profile = profileById(model, params.profile), tab = tabById(model, params.profile, params.tab);
    return Boolean(profile?.open && profile.role === 'reader' && tab?.slug === params.slug && profile.enrolled.includes(params.slug));
  }
  if (name === 'media.remove') { const profile = profileById(model, params.profile); return Boolean(profile?.account === 'friend' && profile.callMember && !profile.callRevoked); }
  if (name.startsWith('media.')) {
    const profile = profileById(model, params.profile);
    if (!profile?.open || profile.call?.tab !== params.tab) return false;
    if (name === 'media.revokedJoin') return Boolean(profile.callRevoked && profile.online);
    if (name === 'media.close') return true;
    if (profile.callRevoked) return false;
    if (name === 'media.join') return profile.online && !profile.call.joined;
    if (['media.leave', 'media.camera', 'media.mic', 'media.screen'].includes(name)) return profile.call.joined;
    if (name === 'media.reload') return profile.online;
    return true;
  }
  return true;
}

/** Presets that need the fixture's media page (call template) and fake media devices. */
export const MEDIA_PRESETS = Object.freeze(['media', 'features']);
/** Presets that need the fixture's open-write page (agent-created, `--authority open`, signed-frontier history). */
export const OPEN_PRESETS = Object.freeze(['open', 'hosted', 'forks']);
