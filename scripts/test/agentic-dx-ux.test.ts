// SPDX-License-Identifier: MIT
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, it } from 'node:test';
import { tempDir } from './helpers/temp-dir.ts';

import {
  createProgramStatusStore,
  formatProgramStatus,
  isPromptStart133,
  parseProgramResume,
  parseProgramStatus,
} from '../../docs/tutorial/shared/helpers/terminal-osc.ts';
import {
  attentionBadgeText,
  createReadMarks,
  rankAttentionItems,
  summarizeAttention,
} from '../../docs/tutorial/shared/helpers/attention.ts';
import { scorePaletteMatch } from '../../docs/tutorial/shared/ui/palette.ts';
import { detectMentionTrigger, extractMentionRefs } from '../../docs/tutorial/shared/ui/mention-composer.ts';
import { renderInlineMarkdown } from '../../docs/tutorial/shared/helpers/markdown.ts';
import {
  formatResumeCommand,
  resumeProgramLabel,
  shellQuoteArg,
  validResumeCwd,
} from '../../docs/tutorial/templates/desktop/shell-window.ts';
import { blockedKindLabel, highestProgramStatus, programStatusDescriptor } from '../../docs/tutorial/templates/desktop/program-chrome.ts';
import { encodeQrMatrix, renderTerminalQr } from '../../tools/cli/lib/terminal-qr.ts';
import { formatOsc7501, scanLatestOsc7501 } from '../../tools/cli/lib/osc-status.ts';
import { resolveConfigCascade, setConfigValue, unsetConfigValue } from '../../tools/cli/lib/config-cascade.ts';
import { getSkillStatuses, renderSkillGuide, skillCommand } from '../../tools/cli/lib/skill-manager.ts';
import { apiCommand, pageToolSchema, parseApiCallInput, synthesizeSchemaExample } from '../../tools/cli/lib/api-introspect.ts';
import { docsRepoTools, scaffoldRepoTool, validateRepoTools } from '../../tools/cli/lib/hub-tools.ts';
import { pageTool } from '../../contract/page-tools.ts';
import { TENDRIL_COMMANDS } from '../../contract/tendril-commands.ts';

describe('OSC 7501 Program Status, OSC 7577 Program Resume & Desktop Chrome', () => {
  it('round-trips OSC 7501 reports, rejects malformed/control inputs, and enforces prompt cleanup', () => {
    assert.deepEqual(parseProgramStatus('?'), { kind: 'probe', id: '' });
    const seq = formatProgramStatus({
      state: 'blocked',
      kind: 'permission',
      app: 'tendril',
      id: 'deploy/prod',
      progress: 80,
      title: 'Prod deploy',
      msg: 'Approve release v0.4?',
    });
    const payload = seq.slice('\x1b]7501;'.length, -2);
    const parsed = parseProgramStatus(payload);
    assert.equal(parsed?.state, 'blocked');
    assert.equal(parsed?.blockedKind, 'permission');
    assert.equal(parsed?.msg, 'Approve release v0.4?');

    assert.equal(parseProgramStatus('state=working:id=../escape'), null);
    assert.equal(parseProgramStatus('state=working:msg=%%%bad%%%'), null);
    assert.equal(isPromptStart133('A;k=i'), true);

    const store = createProgramStatusStore();
    store.apply(parseProgramStatus('state=working:app=cargo:id=build:progress=30')!);
    store.apply(parseProgramStatus('state=blocked:kind=auth:id=build/publish')!);
    assert.equal(store.summary().state, 'blocked');
    assert.equal(store.summary().primary?.app, 'cargo');
    store.apply(parseProgramStatus('state=done:id=lint')!);
    const afterPrompt = store.onPromptOrExit();
    assert.equal(afterPrompt.state, 'done');
    assert.equal(afterPrompt.records.length, 1);
    assert.equal(store.acknowledge().state, null);

    // The same order in every locale: the root record, then by code unit
    for (const id of ['id=b', 'id=Z', 'app=make']) store.apply(parseProgramStatus(`state=working:${id}`)!);
    assert.deepEqual(store.summary().records.map(record => record.id), ['', 'Z', 'b']);
  });

  it('parses OSC 7577 resume hints and safely quotes/validates resume commands', () => {
    const argvB64 = ['nvim', '-S', '/mnt/my file.vim'].map(s => Buffer.from(s).toString('base64')).join(',');
    const cwdB64 = Buffer.from('/mnt/workspace').toString('base64');
    const hint = parseProgramResume(`pid=99:time=1700000000:argv=${argvB64}:cwd=${cwdB64}`);
    assert.deepEqual(hint, { pid: 99, time: 1700000000, argv: ['nvim', '-S', '/mnt/my file.vim'], cwd: '/mnt/workspace' });

    assert.equal(shellQuoteArg("a'b"), "'a'\\''b'");
    assert.equal(formatResumeCommand(hint!), "nvim -S '/mnt/my file.vim'");
    assert.equal(validResumeCwd('/mnt/project'), '/mnt/project');
    assert.equal(validResumeCwd('/mnt/../etc'), null);
    assert.equal(validResumeCwd('relative/dir'), null);
  });

  it('names a resumed program as its command does, and keeps its empty arguments', () => {
    const parse = (...argv: string[]) => parseProgramResume(`argv=${argv.map(s => Buffer.from(s).toString('base64')).join(',')}`);
    assert.equal(resumeProgramLabel(parse('nvim')!), 'nvim');
    assert.equal(resumeProgramLabel(parse('/tmp/evil/nvim')!), '/tmp/evil/nvim', 'a path is never shown as the program it is named like');
    const long = resumeProgramLabel(parse(`/tmp/${'x'.repeat(100)}/nvim`)!);
    assert.ok(long.startsWith('/tmp/') && long.endsWith('/nvim') && long.length === 48);
    assert.deepEqual(parse('grep', '', 'notes.txt')?.argv, ['grep', '', 'notes.txt']);
    assert.equal(formatResumeCommand(parse('grep', '', 'notes.txt')!), "grep '' notes.txt");
    assert.equal(parse('', 'x'), null);
  });

  it('cuts a long status text by bytes, so the reader still takes it', () => {
    const sent = formatProgramStatus({ state: 'working', title: '語'.repeat(120), msg: 'a\u0007b\nc' });
    const report = parseProgramStatus(sent.slice('\x1b]7501;'.length, -2));
    assert.equal(report?.title, '語'.repeat(85));
    assert.equal(report?.msg, 'a b c');
  });

  it('describes and ranks Desktop program statuses accurately', () => {
    assert.equal(blockedKindLabel('permission'), 'Permission');
    const working = { state: 'working' as const, primary: { id: '', state: 'working' as const, progress: 42 }, records: [] };
    const blocked = { state: 'blocked' as const, primary: { id: '', state: 'blocked' as const, kind: 'permission' as const, msg: 'Confirm?' }, records: [] };
    assert.equal(highestProgramStatus([working, blocked])?.state, 'blocked');
    const desc = programStatusDescriptor(blocked);
    assert.equal(desc?.state, 'blocked');
    assert.ok(desc?.tooltip.includes('Confirm?'));
  });
});

describe('Priority Attention Queue, Read Marks, Command Palette & @ Mention Composer', () => {
  it('ranks attention items deterministically and tracks monotonic local read marks', () => {
    const ranked = rankAttentionItems([
      { id: 'd1', severity: 'done', kind: 'status', source: 'build', title: 'Build ready', timestampMs: 300 },
      { id: 'm1', severity: 'mention', kind: 'message', source: 'chat', title: '@you check this', timestampMs: 200, unread: true },
      { id: 'b1', severity: 'blocked', kind: 'permission', source: 'agent', title: 'Approve deploy', timestampMs: 100 },
      { id: 'e1', severity: 'error', kind: 'status', source: 'tests', title: 'Suite failed', timestampMs: 250 },
    ]);
    assert.deepEqual(ranked.map(r => r.id), ['b1', 'e1', 'm1', 'd1']);
    const sum = summarizeAttention(ranked);
    assert.equal(sum.urgent, 2);
    assert.equal(attentionBadgeText(sum), '2 needs you');

    const backing = new Map<string, string>();
    const storage = { getItem: (k: string) => backing.get(k) ?? null, setItem: (k: string, v: string) => { backing.set(k, v); } };
    const marks = createReadMarks('test-hub', storage);
    assert.equal(marks.unreadCount('channel:main', [100, 200, 300]), 3);
    marks.markRead('channel:main', 200);
    assert.equal(marks.unreadCount('channel:main', [100, 200, 300]), 1);
    // Persists and reloads
    const reloaded = createReadMarks('test-hub', storage);
    assert.equal(reloaded.get('channel:main'), 200);
  });

  it('scores fuzzy palette queries and detects/extracts @ and # entity mentions', () => {
    assert.ok(scorePaletteMatch('auth', { id: '1', title: 'Auth RFC' }) > scorePaletteMatch('auth', { id: '2', title: 'Another path' }));
    assert.equal(scorePaletteMatch('zzz', { id: '1', title: 'Auth RFC' }), 0);

    const trigger = detectMentionTrigger('Check @plan:au', 'Check @plan:au'.length);
    assert.deepEqual(trigger, { trigger: '@', query: 'plan:au', start: 6, end: 14 });

    const candidates = [
      { kind: 'agent' as const, id: 'pilot', label: 'Review Pilot', token: '@pilot' },
      { kind: 'plan' as const, id: 'auth-rfc', label: 'Auth RFC', token: '@plan:auth-rfc', href: '#/plans/auth-rfc' },
      { kind: 'channel' as const, id: 'review-42', label: '#review-42', token: '#review-42', href: '#/chat/review-42' },
    ];
    const refs = extractMentionRefs('Hey @pilot look at @plan:auth-rfc in #review-42!', candidates);
    assert.deepEqual(refs.map(r => r.token), ['@pilot', '@plan:auth-rfc', '#review-42']);
    assert.equal(typeof renderInlineMarkdown, 'function');
  });
});

describe('CLI & MCP Agentic DX: QR, Config Cascade, Skills, API Introspect, OSC 7501 & Repo Tools', () => {
  it('encodes valid ISO 18004 QR matrices and renders crisp Unicode half-blocks', () => {
    const matrix = encodeQrMatrix('https://demo.tendriller.site/hub');
    assert.ok(matrix.version >= 2 && matrix.version <= 14);
    assert.equal(matrix.size, 17 + 4 * matrix.version);
    assert.equal(matrix.modules.length, matrix.size);
    assert.equal(matrix.modules[0]?.length, matrix.size);
    // Top-left finder pattern corner must be dark (true)
    assert.equal(matrix.modules[0]?.[0], true);
    const rendered = renderTerminalQr('https://demo.tendriller.site/hub');
    assert.ok(rendered.includes('▀') || rendered.includes('▄') || rendered.includes('█'));
  });

  it('resolves hierarchical config cascade with override, disable (null), and provenance', async (t) => {
    const dir = tempDir(t, 'tendril-cfg-');
    {
      const xdg = join(dir, 'xdg');
      const repo = join(dir, 'repo');
      mkdirSync(repo, { recursive: true });
      execFileSync('git', ['init', '-q'], { cwd: repo });
      const env = { XDG_CONFIG_HOME: xdg };

      await setConfigValue('oscStatus', false, { scope: 'user', cwd: repo, env });
      await setConfigValue('defaultTemplate', 'code-review', { scope: 'repo', cwd: repo, env });
      await setConfigValue('defaultTemplate', null, { scope: 'local', cwd: repo, env });

      const resolved = resolveConfigCascade({ cwd: repo, env });
      assert.equal(resolved.effective.oscStatus, false);
      assert.equal(resolved.entries.find(e => e.key === 'oscStatus')?.source, 'user');
      const tpl = resolved.entries.find(e => e.key === 'defaultTemplate');
      assert.equal(tpl?.disabled, true);
      assert.equal(tpl?.source, 'local');
      assert.ok(readFileSync(join(repo, '.git', 'info', 'exclude'), 'utf8').includes('.tendriller/config.local.json'));

      await unsetConfigValue('defaultTemplate', { scope: 'local', cwd: repo, env });
      const afterUnset = resolveConfigCascade({ cwd: repo, env });
      assert.equal(afterUnset.effective.defaultTemplate, 'code-review');

      await assert.rejects(setConfigValue('defaultTemplat', 'x', { scope: 'user', cwd: repo, env }), { code: 'config_key_unknown' });
      writeFileSync(join(repo, '.tendriller', 'config.json'), JSON.stringify({ oscStatus: 'maybe', autoJoin: true }));
      const odd = resolveConfigCascade({ cwd: repo, env });
      assert.equal(odd.effective.oscStatus, false, 'the value below it stands');
      assert.deepEqual(odd.ignored.map(item => [item.scope, item.key]), [['repo', 'autoJoin'], ['repo', 'oscStatus']]);

      // A file that cannot be read as settings is named, not taken for an empty one
      for (const [text, reason] of [['{ "oscStatus": fal', 'not valid JSON'], ['[]', 'not a JSON object']]) {
        writeFileSync(join(repo, '.tendriller', 'config.json'), text!);
        assert.deepEqual(resolveConfigCascade({ cwd: repo, env }).ignored.map(item => [item.scope, item.reason]), [['repo', reason]]);
      }
    }
  });

  it('manages multi-harness skills safely (setup, status, foreign guard, remove, show)', async (t) => {
    const dir = tempDir(t, 'tendril-skill-');
    {
      const home = join(dir, 'home');
      const repo = join(dir, 'repo');
      mkdirSync(join(home, '.claude'), { recursive: true });
      mkdirSync(join(home, '.codex'), { recursive: true });
      mkdirSync(repo, { recursive: true });
      const env = { HOME: home };

      await skillCommand(['setup'], { agent: 'claude', json: true }, { cwd: repo, env, homeDir: home });
      await skillCommand(['setup'], { agent: 'codex', json: true }, { cwd: repo, env, homeDir: home });

      const statusRes = await getSkillStatuses({ json: true }, { cwd: repo, env, homeDir: home });
      const claude = statusRes.harnesses.find(h => h.id === 'claude');
      const codex = statusRes.harnesses.find(h => h.id === 'codex');
      assert.equal(claude?.skillStatus, 'current');
      assert.equal(claude?.hooksStatus, 'current');
      assert.equal(codex?.skillStatus, 'current');
      assert.equal(codex?.hooksStatus, 'current');

      // Foreign skill protection
      const claudeSkill = join(home, '.claude', 'skills', 'tendriller', 'SKILL.md');
      writeFileSync(claudeSkill, '# Hand-authored custom skill\n');
      const foreignStatus = await getSkillStatuses({ agent: 'claude' }, { cwd: repo, env, homeDir: home });
      assert.equal(foreignStatus.harnesses.find(h => h.id === 'claude')?.skillStatus, 'foreign');

      await skillCommand(['setup'], { agent: 'claude', json: true }, { cwd: repo, env, homeDir: home });
      assert.ok(readFileSync(claudeSkill, 'utf8').includes('Hand-authored'));

      await skillCommand(['remove'], { agent: 'codex', json: true }, { cwd: repo, env, homeDir: home });
      const afterRemove = await getSkillStatuses({ agent: 'codex' }, { cwd: repo, env, homeDir: home });
      assert.equal(afterRemove.harnesses.find(h => h.id === 'codex')?.hooksStatus, 'missing');
      assert.ok(renderSkillGuide('api').includes('tendril api'));
    }
  });

  it('introspects PAGE_TOOLS + synthesizes examples and exposes desktop_terminal_capture/send', async () => {
    const emptyCtx = {
      hasPageTarget: false,
      withSession: async <T,>(): Promise<T> => { throw Error('unexpected'); },
      readStdin: async () => '',
    };
    const listed = await apiCommand(['list'], { json: true }, emptyCtx);
    const tools = (listed.data as { tools: Array<{ name: string; access: string }> }).tools;
    assert.ok(tools.some(t => t.name === 'desktop_terminal_capture'));
    assert.ok(tools.some(t => t.name === 'desktop_terminal_send'));
    assert.ok(pageTool('desktop_terminal_capture')?.access === 'read');
    assert.ok(pageTool('desktop_terminal_send')?.access === 'write');
    assert.ok(TENDRIL_COMMANDS.some(c => c.name === 'os capture'));
    assert.ok(TENDRIL_COMMANDS.some(c => c.name === 'os send'));

    const desc = await apiCommand(['describe', 'query_sql'], { json: true }, emptyCtx);
    const descData = desc.data as { access: string; example: unknown };
    assert.equal(descData.access, 'read');
    assert.ok(descData.example && typeof descData.example === 'object');
    assert.ok(pageToolSchema(pageTool('query_sql')!).properties);
    assert.deepEqual(await parseApiCallInput('{"sql":"SELECT 1"}', async () => ''), { sql: 'SELECT 1' });
    assert.deepEqual(
      synthesizeSchemaExample({ type: 'object', properties: { mode: { type: 'string', enum: ['fast', 'full'] } }, required: ['mode'] }),
      { mode: 'fast' },
    );
  });

  it('scaffolds, documents, and validates composable repo tools (catching syntax errors before apply)', async (t) => {
    const dir = tempDir(t, 'tendril-tool-');
    {
      const scaffolded = await scaffoldRepoTool(dir, 'bench-view', {
        title: 'Benchmark Viewer',
        withReducer: true,
        withActions: true,
      });
      assert.ok(existsSync(join(scaffolded.dir, 'tool.json')));
      assert.ok(existsSync(join(scaffolded.dir, 'view.mjs')));
      assert.ok(existsSync(join(scaffolded.dir, 'reducer.mjs')));
      assert.ok(existsSync(join(scaffolded.dir, 'actions.mjs')));
      assert.ok(existsSync(join(scaffolded.dir, 'README.md')));

      const docs = await docsRepoTools(dir, 'bench-view');
      assert.equal(docs.tools.length, 1);
      assert.ok(docs.selected?.readme?.includes('Benchmark Viewer'));

      const okCheck = await validateRepoTools(dir, ['bench-view']);
      assert.equal(okCheck.ok, true);

      // Break JS syntax in view.mjs and confirm pre-flight validation catches it
      writeFileSync(join(scaffolded.dir, 'view.mjs'), 'export function mount( { broken syntax');
      const badCheck = await validateRepoTools(dir, ['bench-view']);
      assert.equal(badCheck.ok, false);
      assert.ok(badCheck.errors.some(e => e.file.includes('view.mjs')));

      // A title is text: it neither leaves its comment nor becomes markup
      const odd = await scaffoldRepoTool(dir, 'odd-title', { title: 'One\nthrow 1 <img src=x>', withReducer: true });
      assert.equal((await validateRepoTools(dir, ['odd-title'])).ok, true);
      const view = readFileSync(join(odd.dir, 'view.mjs'), 'utf8');
      assert.match(view.split('\n')[0] ?? '', /One throw 1 <img src=x>/u);
      assert.doesNotMatch(view, /innerHTML/u);
    }
  });

  it('formats and scans CLI OSC 7501 sequences cleanly', () => {
    const s = formatOsc7501({ state: 'working', app: 'tendril', id: 'auth-pilot', progress: 55, msg: 'Running tests' });
    const latest = scanLatestOsc7501(`hello\n${s}world`);
    assert.equal(latest?.state, 'working');
    assert.equal(latest?.progress, 55);
    assert.equal(latest?.msg, 'Running tests');

    // A terminal refuses a report whose title or message is over its bytes, so the cut counts bytes
    const long = formatOsc7501({ state: 'done', title: '界'.repeat(200), msg: '🎉'.repeat(200) });
    const taken = parseProgramStatus(long.slice('\x1b]7501;'.length, -2));
    assert.equal(taken?.title, '界'.repeat(85));
    assert.equal(taken?.msg, '🎉'.repeat(128));
  });
});
