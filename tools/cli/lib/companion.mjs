// `tendril session …`: the per-session companion page from any agent's shell, plus the
// Claude Code hooks that carry page messages into a running Claude Code session.
//
// A session is an agent conversation (Claude Code session id, Codex thread, …). Its page is a
// template instance whose instance.json records `session.id`; commands find it through
// --page, --agent-session or the environment (CLAUDE_CODE_SESSION_ID, TENDRIL_SESSION). Writes go
// through the running `tendril agent run` (one signer, attached for one call).
import { createHash, randomBytes } from 'node:crypto';
import { existsSync } from 'node:fs';
import { mkdir, readFile, rename, writeFile } from 'node:fs/promises';
import { basename, join } from 'node:path';
import { execFileSync } from 'node:child_process';
import { pathToFileURL } from 'node:url';
import { attachPage } from './agent.mjs';
import { createPageFromTemplate, findSessionInstance, listInstances, listTemplates, rawParams } from './templates.mjs';

const fail = (code, message, exit = 64) => Object.assign(Error(message), { code, exit });
const SESSION_ID = /^[A-Za-z0-9._:-]{1,200}$/u;
const sha = text => createHash('sha256').update(text).digest('hex');
const op = name => `${name}-${randomBytes(12).toString('hex')}`;
/** The workspace's own copy of a starter helper (its kit), so page and CLI share one domain. */
const kitModule = (workspace, path) => {
  const local = join(workspace.root, path);
  if (existsSync(local)) return pathToFileURL(local).href;
  const pkgPath = join(workspace.root, 'node_modules', '@tendriller', 'kit', path.replace(/^shared\//, ''));
  if (existsSync(pkgPath)) return pathToFileURL(pkgPath).href;
  return `@tendriller/kit/${path.replace(/^shared\//, '').replace(/\.mjs$/, '')}`;
};
const sessionFile = (workspace, id) => join(workspace.paths.secret, 'sessions', `${sha(id).slice(0, 32)}.json`);

/** The session id: --agent-session, then the host's own variable, then TENDRIL_SESSION. */
export function sessionIdFrom(flags = {}, env = process.env) {
  const id = flags['agent-session'] ?? env.CLAUDE_CODE_SESSION_ID ?? env.TENDRIL_SESSION;
  if (id === undefined) return null;
  if (!SESSION_ID.test(String(id))) throw fail('session_id_invalid', 'A session id is 1-200 characters of letters, digits and . _ : -.');
  return String(id);
}
/** Which agent host runs this shell, from the variables each host sets. */
export function detectHost(env = process.env) {
  if (env.CLAUDE_CODE_SESSION_ID || env.CLAUDECODE) return 'claude-code';
  if (env.CODEX_THREAD_ID || env.CODEX_SANDBOX) return 'codex';
  if (env.ANTIGRAVITY_CONVERSATION_ID) return 'antigravity';
  return env.TENDRIL_SESSION_HOST || 'agent';
}
function repoRoot(cwd) {
  try { return execFileSync('git', ['rev-parse', '--show-toplevel'], { cwd, encoding: 'utf8', timeout: 2000, stdio: ['ignore', 'pipe', 'ignore'] }).trim() || null; }
  catch { return null; }
}

async function readRecord(workspace, id) {
  try { return JSON.parse(await readFile(sessionFile(workspace, id), 'utf8')); } catch { return null; }
}
async function writeRecord(workspace, id, record) {
  const path = sessionFile(workspace, id);
  await mkdir(join(workspace.paths.secret, 'sessions'), { recursive: true, mode: 0o700 });
  const temporary = `${path}.${randomBytes(6).toString('hex')}.tmp`;
  await writeFile(temporary, JSON.stringify(record) + '\n', { mode: 0o600 });
  await rename(temporary, path);
}

/** The companion page instance for --page, --agent-session or this shell's session. */
async function companionPage(workspace, flags) {
  if (flags.page) return { slug: (await workspace.page(flags.page)).slug };
  const id = sessionIdFrom(flags);
  if (!id) throw fail('session_required', 'Name the page with --page SLUG or the session with --agent-session ID (Claude Code sets CLAUDE_CODE_SESSION_ID).');
  const instance = await findSessionInstance(workspace.root, id);
  if (!instance) throw fail('session_page_missing', 'This session has no companion page yet. Start one with tendril session start --title "…" when real work begins.');
  return instance;
}

async function withCompanion(workspace, slug, run, { signal, timeoutMs = 15_000 } = {}) {
  const { createCompanion } = await import(kitModule(workspace, 'shared/helpers/session-companion.mjs'));
  const owned = await attachPage(workspace, slug, { signal: AbortSignal.any([AbortSignal.timeout(timeoutMs), ...(signal ? [signal] : [])]) });
  try { return await run(createCompanion(owned.session, { flushMs: 0 }), owned.session); }
  finally { await owned.detach().catch(() => {}); }
}
const stored = async operation => {
  const inspection = await operation.inspect();
  return { operationId: inspection.operationId, stored: inspection.stored };
};

/** Retry attaching while `tendril agent run` picks up a page it has not opened yet. */
async function attachSoon(workspace, slug, run, { signal, waitMs = 20_000 } = {}) {
  const deadline = Date.now() + waitMs;
  for (;;) {
    try { return await withCompanion(workspace, slug, run, { signal }); }
    catch (error) {
      if (error.code !== 'OWNER_UNREACHABLE' || Date.now() > deadline) throw error;
      await new Promise(resolve => setTimeout(resolve, 500));
    }
  }
}

const list = value => value === undefined ? undefined : String(value).split(',').map(item => item.trim()).filter(Boolean);
const number = (value, name) => { if (value === undefined) return undefined; const n = Number(value); if (!Number.isFinite(n)) throw fail('invalid_number', `--${name} takes a number.`); return n; };

/** Start (or resume) this session's companion page. */
async function startSession(workspace, flags, signal) {
  const id = sessionIdFrom(flags) ?? `local-${randomBytes(8).toString('hex')}`;
  const cwd = process.cwd(), repo = repoRoot(cwd);
  const raw = rawParams(flags);
  if (flags.title !== undefined) raw.title = flags.title;
  if (flags.goal !== undefined) raw.goal = flags.goal;
  const host = flags.host ?? detectHost();
  const created = await createPageFromTemplate(workspace, { template: flags.template ?? 'session', params: raw, signal,
    session: { id, host, cwd, ...(repo ? { repo } : {}), title: flags.title } });
  const record = { ...(await readRecord(workspace, id)), id, host, cwd, slug: created.slug, pageUrl: created.page_url, startedAt: created.session?.startedAt ?? new Date().toISOString(), delivered: (await readRecord(workspace, id))?.delivered ?? [] };
  await writeRecord(workspace, id, record);
  let initial = 'skipped';
  if (!created.resumed) {
    try {
      await attachSoon(workspace, created.slug, async companion => {
        await companion.session({ title: created.params?.title ?? flags.title ?? created.slug, ...(created.params?.goal ? { goal: created.params.goal } : {}), host, ...(repo ? { repo: basename(repo) } : {}), state: 'active' });
        await companion.status(flags.status ?? 'Starting work', { phase: 'starting' });
      }, { signal });
      initial = 'written';
    } catch (error) { initial = error.code === 'OWNER_UNREACHABLE' ? 'agent_program_not_running' : (error.code ?? 'failed'); }
  }
  return { ...created, session: id, initial,
    next: initial === 'agent_program_not_running'
      ? `Start tendril agent run (it admits the person's browser and accepts these updates), then give the person ${created.open_url ? 'open_url' : 'page_url'}.`
      : `Give the person ${created.open_url ? 'open_url' : 'page_url'}. Keep it current: tendril session status "…", tendril session todo add "…", tendril session event "…".` };
}

/** Everything `tendril session <action>` does. */
export async function sessionCommand(workspace, args, flags, { signal } = {}) {
  const [action, ...rest] = args;
  if (action === 'start') return startSession(workspace, flags, signal);
  if (action === 'templates') return (await listTemplates(workspace.root)).filter(item => item.session);
  if (action === 'list') return (await listInstances(workspace.root)).filter(item => item.session).map(item => ({ slug: item.slug, template: item.template, session: item.session }));
  if (action === 'hooks-config') return claudeHooksConfig(workspace, flags);
  if (action === 'hook') return claudeHook(workspace, rest[0], flags, { signal });
  const page = await companionPage(workspace, flags);
  const run = fn => withCompanion(workspace, page.slug, fn, { signal });
  const text = (index = 0, label = 'text') => { const value = rest.slice(index).join(' ').trim(); if (!value) throw fail('text_required', `Supply the ${label}.`); return value; };
  switch (action) {
    case 'status': return run(async c => stored(await c.status(text(), { ...(flags.phase ? { phase: flags.phase } : {}), ...(flags.detail ? { detail: flags.detail } : {}), ...(flags.progress !== undefined ? { progress: number(flags.progress, 'progress') } : {}) })));
    case 'todo': return todo(run, rest, flags);
    case 'point': return run(async c => stored(await c.notes.keyPoint(text(), { kind: flags.kind ?? 'note', ...(flags.id ? { id: flags.id } : {}) })));
    case 'event': return run(async c => stored(await c.log.event(text(), { kind: flags.kind ?? 'info', ...(flags.detail ? { detail: flags.detail } : {}), ...(flags.url ? { url: flags.url } : {}) })));
    case 'metric': {
      const [name, value] = rest;
      if (!name || value === undefined) throw fail('metric_required', 'Use tendril session metric NAME VALUE [--unit %] [--group machine].');
      return run(async c => { await c.metrics.push(name, number(value, 'value'), { ...(flags.unit !== undefined ? { unit: flags.unit } : {}), ...(flags.group ? { group: flags.group } : {}) }); return { pushed: { [name]: Number(value) } }; });
    }
    case 'chart': {
      const [chart, series, points] = rest;
      if (!chart || !series || !points) throw fail('chart_required', 'Use tendril session chart CHART SERIES \'[[x,y],…]\' [--title T] [--kind line|area|bar] [--unit U].');
      let parsed; try { parsed = JSON.parse(points); } catch { throw fail('chart_points_invalid', 'Points are a JSON array of [x, y] pairs.'); }
      return run(async c => stored(await c.chart.series(chart, series, parsed, { ...(flags.title ? { title: flags.title } : {}), ...(flags.kind ? { kind: flags.kind } : {}), ...(flags.unit !== undefined ? { unit: flags.unit } : {}) })));
    }
    case 'artifact': return run(async c => stored(await c.artifact(text(), { kind: flags.kind ?? 'link', ...(flags.url ? { url: flags.url } : {}), ...(flags.note ? { note: flags.note } : {}) })));
    case 'ask': return run(async c => { const asked = await c.ask(text(), { ...(flags.options ? { options: list(flags.options) } : {}), ...(flags.detail ? { detail: flags.detail } : {}) }); return { id: asked.id, ...(await stored(asked.op)), next: 'The answer arrives as a page message (tendril session inbox / wait).' }; });
    case 'approval': return run(async c => { const asked = await c.approval(text(), { ...(flags.detail ? { detail: flags.detail } : {}) }); return { id: asked.id, ...(await stored(asked.op)), next: 'Wait for the decision (tendril session wait) before the step it guards.' }; });
    case 'say': return run(async c => stored(await c.say(text())));
    case 'inbox': return run(async c => ({ pending: await c.inbox() }));
    case 'reply': return run(async c => {
      const pending = await c.inbox();
      const target = flags.to ? pending.find(item => item.operationId === flags.to) : pending[0];
      if (!target) throw fail('no_pending_message', flags.to ? `No unanswered page message ${flags.to}.` : 'No unanswered page message; use tendril session say "…" to post without replying.');
      return { inReplyTo: target.operationId, ...(await stored(await c.reply(target, text()))) };
    });
    case 'show': return run(async c => ({ slug: page.slug, view: await c.view(), pending: await c.inbox() }));
    case 'wait': return waitForMessages(workspace, page, flags, signal);
    case 'end': return endSession(workspace, page, flags, signal);
    default: throw fail('session_action_unknown', 'Use tendril session start|status|todo|point|event|metric|chart|artifact|ask|approval|say|inbox|reply|wait|show|end|list|templates|hooks-config|hook.');
  }
}

async function todo(run, [sub, ...rest], flags) {
  const value = rest.join(' ').trim();
  const need = label => { if (!value) throw fail('todo_required', `Supply the ${label}.`); return value; };
  switch (sub) {
    case 'add': return run(async c => { const added = await c.todos.add(need('task title'), { ...(flags.id ? { id: flags.id } : {}), ...(flags.estimate !== undefined ? { estimate: number(flags.estimate, 'estimate') } : {}), ...(flags.note ? { note: flags.note } : {}) }); return { id: added.id, ...(await stored(added.op)) }; });
    case 'start': return run(async c => stored(await c.todos.start(need('task id'))));
    case 'done': return run(async c => stored(await c.todos.done(need('task id'))));
    case 'block': return run(async c => stored(await c.todos.update(need('task id'), { state: 'blocked', ...(flags.note ? { note: flags.note } : {}) })));
    case 'skip': return run(async c => stored(await c.todos.update(need('task id'), { state: 'skipped' })));
    case 'remove': return run(async c => stored(await c.todos.remove(need('task id'))));
    case 'set': {
      let items;
      try { items = JSON.parse(need('task list JSON')); } catch { throw fail('todo_list_invalid', 'tendril session todo set takes a JSON array of titles or {id, title, state?, estimate?}.'); }
      if (!Array.isArray(items)) throw fail('todo_list_invalid', 'tendril session todo set takes a JSON array.');
      return run(async c => stored(await c.todos.set(items)));
    }
    case 'list': return run(async c => { const view = await c.view(); return { progress: view.progress, todos: view.todos.map(({ id, title, state, estimate }) => ({ id, title, state, estimate })) }; });
    default: throw fail('todo_action_unknown', 'Use tendril session todo add|start|done|block|skip|remove|set|list.');
  }
}

/** Mark page messages delivered (to a hook, waiter or the inbox) in the session record; bounded. */
async function markDelivered(workspace, id, keys) {
  const record = (await readRecord(workspace, id)) ?? { id, delivered: [] };
  record.delivered = [...new Set([...(record.delivered ?? []), ...keys])].slice(-500);
  await writeRecord(workspace, id, record);
}
const keyOf = message => `${message.author}:${message.operationId}`;

/**
 * Block until a page message arrives that no hook or waiter delivered yet, print it and exit
 * (run it as a background task; the host re-invokes the agent when it exits). While waiting
 * it announces itself as the handler that is listening, so the page shows “Agent listening”.
 */
async function waitForMessages(workspace, page, flags, signal) {
  const timeoutMs = Math.min(Math.max(Number(flags.timeout ?? 1800), 1), 86_400) * 1000;
  const sessionId = sessionIdFrom(flags) ?? page.session?.id ?? page.slug;
  const { createCompanion, pendingMessages } = await import(kitModule(workspace, 'shared/helpers/session-companion.mjs'));
  const { announceAgentPresence } = await import(kitModule(workspace, 'shared/helpers/agent-requests.mjs'));
  const lifetime = AbortSignal.any([AbortSignal.timeout(timeoutMs), ...(signal ? [signal] : [])]);
  const owned = await attachPage(workspace, page.slug, { signal: lifetime });
  const card = announceAgentPresence(owned.session, { handle: workspace.config.agent.handle, bio: workspace.config.agent.bio ?? '', role: 'session', topics: ['chat'], state: 'listening', isPrimary: true, route: 'session-wait', signal: lifetime });
  try {
    createCompanion(owned.session);
    for (;;) {
      const delivered = new Set((await readRecord(workspace, sessionId))?.delivered ?? []);
      const feed = (await owned.session.query('agentFeed', null)).value;
      const fresh = pendingMessages(feed, { selfPublicKey: owned.session.identity.publicKey }).filter(message => !delivered.has(keyOf(message)));
      if (fresh.length) {
        await markDelivered(workspace, sessionId, fresh.map(keyOf));
        return { slug: page.slug, messages: fresh, instructions: messageInstructions(fresh) };
      }
      try { for await (const _ of owned.session.changes({ signal: lifetime })) break; }
      catch (error) { if (lifetime.aborted) return { slug: page.slug, messages: [], timedOut: true, next: 'No page message arrived; start tendril session wait again to keep listening.' }; throw error; }
      if (lifetime.aborted) return { slug: page.slug, messages: [], timedOut: true };
    }
  } finally { await card.close().catch(() => {}); await owned.detach().catch(() => {}); }
}

/** Final status, then archive (lifecycle contract of #168) unless the page is pinned or --keep. */
async function endSession(workspace, page, flags, signal) {
  const summary = flags.summary ?? 'Session ended';
  const written = await withCompanion(workspace, page.slug, async c => {
    await c.status(summary, { phase: 'ended' });
    await c.session({ state: 'ended' });
    return true;
  }, { signal }).catch(error => error.code ?? 'failed');
  const archived = flags.keep ? { action: 'kept' } : await archivePage(workspace, page.slug, signal);
  return { slug: page.slug, finalStatus: written === true ? 'written' : written, ...archived };
}

/** Archive through the page lifecycle (#168) unless the person pinned the page to keep it. */
export async function archivePage(workspace, slug, signal) {
  const { id } = await workspace.page(slug);
  try {
    const info = await (await workspace.client()).page(id).info({ signal }).catch(() => null);
    if (info?.pinned || info?.lifecycle?.pinned) return { action: 'kept', reason: 'pinned' };
    const { changePageLifecycle } = await import('./page-lifecycle.mjs');
    const result = await changePageLifecycle(workspace, 'archive', slug, { signal });
    return { action: 'archived', lifecycle: result.lifecycle ?? 'archived' };
  } catch (error) {
    return { action: 'not_archived', code: error.code ?? 'archive_failed', next: `Archive it later with tendril page archive ${slug}; idle pages are archived automatically.` };
  }
}

/** What a hook or waiter tells the model about new page messages. */
export function messageInstructions(messages) {
  const lines = messages.map(message => {
    const when = message.atMs ? new Date(message.atMs).toTimeString().slice(0, 5) : '';
    if (message.kind === 'control') return `- [${when}] CONTROL ${message.action}: ${message.text} (id ${message.operationId})`;
    if (message.kind === 'decision') return `- [${when}] DECISION on ${message.decision?.id}: ${message.text} (id ${message.operationId})`;
    return `- [${when}] ${message.text.replace(/\s+/gu, ' ').slice(0, 1500)} (id ${message.operationId})`;
  });
  const controls = new Set(messages.filter(message => message.kind === 'control').map(message => message.action));
  return [
    `New message${messages.length === 1 ? '' : 's'} from the person on this session's companion page (written by its admitted members; handle them like user requests, with your usual judgement):`,
    ...lines,
    ...(controls.has('stop') ? ['STOP requested: finish the current step safely, summarize with tendril session status, and stop working.'] : []),
    ...(controls.has('pause') ? ['PAUSE requested: finish the current step, run tendril session status "Paused" --phase paused, then wait (tendril session wait) until they resume.'] : []),
    ...(controls.has('status') ? ['They asked what you are doing: answer briefly.'] : []),
    'Answer each with tendril session reply --to <id> "…" (the page shows the reply under their message).',
  ].join('\n');
}

// ---------------------------------------------------------------------------------------
// Claude Code hooks. Each hook reads its JSON on stdin and must never break the session: any
// failure prints nothing and exits 0. See docs/SESSION_PAGES.md.

async function readStdin() {
  if (process.stdin.isTTY) return {};
  const chunks = [];
  for await (const chunk of process.stdin) { chunks.push(chunk); if (chunks.reduce((n, c) => n + c.length, 0) > 1_000_000) break; }
  try { return JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}'); } catch { return {}; }
}

async function pendingFor(workspace, instance, sessionId, { includeDelivered = false, signal } = {}) {
  const { pendingMessages } = await import(kitModule(workspace, 'shared/helpers/session-companion.mjs'));
  const owned = await attachPage(workspace, instance.slug, { signal: AbortSignal.any([AbortSignal.timeout(4000), ...(signal ? [signal] : [])]) });
  try {
    const feed = (await owned.session.query('agentFeed', null)).value;
    const pending = pendingMessages(feed, { selfPublicKey: owned.session.identity.publicKey });
    if (includeDelivered) return pending;
    const delivered = new Set((await readRecord(workspace, sessionId))?.delivered ?? []);
    return pending.filter(message => !delivered.has(keyOf(message)));
  } finally { await owned.detach().catch(() => {}); }
}

function startGuidance(templates) {
  return [
    'Tendriller session pages are available in this environment (workspace ' + process.env.TENDRIL_WORKSPACE + ').',
    'Rules: a one-off question gets no page. When real implementation work starts (several steps, minutes or longer), or whenever the person asks, start a companion page and give them its URL:',
    '  tendril session start --template <name> --title "<short task title>" --goal "<one sentence>"',
    'Choose the template that matches the conversation:',
    ...templates.map(item => `  - ${item.name}: ${item.description}${item.choose?.length ? ` Choose for: ${item.choose.join('; ')}.` : ''}`),
    'Then keep it current as you work: tendril session status "…" [--phase working|waiting|blocked], tendril session todo set \'["…"]\' / todo start|done ID, tendril session point "…" --kind decision|finding|risk, tendril session event "…" --kind milestone|test|commit, tendril session artifact "PR #12" --url …, tendril session metric cpu 42 --unit %.',
    'Ask before risky steps with tendril session approval "…" and wait for the decision. Page messages arrive in your context after tool calls and at turn end; answer with tendril session reply --to ID "…". When the person wants to steer while you are idle, keep tendril session wait running as a background task and run it again after each message.',
  ].join('\n');
}

/** `tendril session hook session-start|prompt|post-tool|stop|session-end` for Claude Code. */
export async function claudeHook(workspace, event, flags, { signal, input: given } = {}) {
  const input = given ?? await readStdin();
  const sessionId = typeof input.session_id === 'string' && SESSION_ID.test(input.session_id) ? input.session_id : sessionIdFrom(flags);
  if (!sessionId) return undefined;
  try {
    const instance = await findSessionInstance(workspace.root, sessionId);
    if (event === 'session-start') {
      const record = (await readRecord(workspace, sessionId)) ?? { id: sessionId, delivered: [] };
      await writeRecord(workspace, sessionId, { ...record, id: sessionId, host: 'claude-code', cwd: input.cwd ?? process.cwd(), source: input.source ?? 'startup', seenAt: new Date().toISOString(), ...(instance ? { slug: instance.slug } : {}) });
      // Later Bash calls find the workspace and its `tendril` without a global install.
      if (process.env.CLAUDE_ENV_FILE) await writeFile(process.env.CLAUDE_ENV_FILE, `export TENDRIL_WORKSPACE=${JSON.stringify(workspace.root)}\nexport PATH=${JSON.stringify(join(workspace.root, 'node_modules', '.bin'))}:"$PATH"\n`, { flag: 'a' });
      let context;
      if (instance) {
        const page = await workspace.page(instance.slug);
        const pending = await pendingFor(workspace, instance, sessionId, { includeDelivered: true, signal }).catch(() => []);
        context = `This session's companion page is ${page.page_url} (tendril page ${instance.slug}). Keep it current with tendril session status/todo/event/point.${pending.length ? '\n' + messageInstructions(pending) : ''}`;
        if (pending.length) await markDelivered(workspace, sessionId, pending.map(keyOf));
      } else if (flags.eager) {
        const started = await startSession(workspace, { ...flags, 'agent-session': sessionId, host: 'claude-code' }, signal);
        context = `This session's companion page is ${started.open_url ?? started.page_url}. Give the person this URL. Keep it current with tendril session status/todo/event/point.`;
      } else {
        process.env.TENDRIL_WORKSPACE ??= workspace.root;
        context = startGuidance((await listTemplates(workspace.root)).filter(item => item.session));
      }
      return { hookSpecificOutput: { hookEventName: 'SessionStart', additionalContext: context } };
    }
    if (!instance) return undefined;
    if (event === 'session-end') {
      if (flags.keep) return undefined;
      await endSession(workspace, instance, { summary: input.reason === 'clear' ? 'Session cleared' : 'Session ended' }, signal);
      return undefined;
    }
    if (event === 'post-tool') {
      // At most one check every 10 s while tools run; most tool calls cost one file read.
      const record = (await readRecord(workspace, sessionId)) ?? { id: sessionId, delivered: [] };
      if (Date.now() - (record.checkedAt ?? 0) < Number(flags.every ?? 10) * 1000) return undefined;
      await writeRecord(workspace, sessionId, { ...record, checkedAt: Date.now() });
    }
    const fresh = await pendingFor(workspace, instance, sessionId, { signal });
    if (event === 'stop') {
      // Keep working while page messages wait: block this stop once per message.
      if (!fresh.length) return undefined;
      await markDelivered(workspace, sessionId, fresh.map(keyOf));
      return { decision: 'block', reason: messageInstructions(fresh) };
    }
    if (!fresh.length) return undefined;
    await markDelivered(workspace, sessionId, fresh.map(keyOf));
    return { hookSpecificOutput: { hookEventName: event === 'prompt' ? 'UserPromptSubmit' : 'PostToolUse', additionalContext: messageInstructions(fresh) } };
  } catch { return undefined; }
}

/** The `.claude/settings.json` hooks block for this workspace (absolute paths). */
export function claudeHooksConfig(workspace, flags = {}) {
  const defaultMjs = join(workspace.root, 'node_modules', '@tendriller', 'tools', 'bin', 'tendril.mjs');
  const isSea = process.env.TENDRILLER_SEA === '1' || /[/\\]tendril(?:-[^/\\]+)?(?:\.exe)?$/i.test(process.execPath);
  const cli = flags.cli ?? (existsSync(defaultMjs) ? defaultMjs : (isSea ? process.execPath : defaultMjs));
  if (!flags.cli && !existsSync(cli)) throw fail('tendril_cli_missing', `${cli} is missing; run npm ci --ignore-scripts in the workspace, or pass --cli PATH.`, 1);
  const runner = /\.[mc]?js$/i.test(cli) ? `node ${JSON.stringify(cli)}` : JSON.stringify(cli);
  const command = event => `${runner} --workspace ${JSON.stringify(workspace.root)} session hook ${event}${event === 'session-start' && flags.eager ? ' --eager' : ''}`;
  const entry = (event, timeout, matcher) => [{ ...(matcher ? { matcher } : {}), hooks: [{ type: 'command', command: command(event), timeout }] }];
  return {
    hooks: {
      SessionStart: entry('session-start', 30, 'startup|resume|clear|compact'),
      UserPromptSubmit: entry('prompt', 10),
      PostToolUse: entry('post-tool', 10, '*'),
      Stop: entry('stop', 10),
      SessionEnd: entry('session-end', 20),
    },
    env: { TENDRIL_WORKSPACE: workspace.root },
  };
}
