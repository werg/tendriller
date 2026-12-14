// Mutations of the Desktop's guards: each site changes one guard in a private copy and requires
// the named test to fail on the named assertion. Run: node scripts/desktop-mutations.mjs
// The copy lives below the repository so imports resolve to the same modules as the tests.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { cpSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';

const timeline = 'docs/tutorial/templates/desktop/machine-timeline.mjs';
const runtime = 'docs/tutorial/shared/helpers/simulation-runtime.mjs';
const runtimeTest = 'scripts/test/simulation-runtime.test.mjs';
const lobby = 'docs/tutorial/templates/desktop/sim-lobby.mjs';
const lobbyTest = 'scripts/test/sim-lobby.test.mjs';
const timelineTest = 'scripts/test/machine-timeline.test.mjs';

/** [test file, test name, source file, [[from, to, assertion message that must fail]]] */
export const sites = [
  [timelineTest, 'viewing a moment puts the whole Desktop in the past, where every shared write is refused, until Back to now', timeline, [
    ["      if (state.mode !== 'present') return Promise.reject(viewingPastError());", '      if (false) return Promise.reject(viewingPastError());',
      'a write while viewing the past never reaches the present'],
    ["    guard() { if (state.mode !== 'present') throw viewingPastError(); },", '    guard() {},', 'the guard refuses while viewing the past'],
  ]],
  [timelineTest, 'a later choice wins over one still opening, and the earlier view is let go', timeline, [
    ['      if (mine !== epoch || destroyed) { release(past); return null; }', '      if (destroyed) { release(past); return null; }',
      'an earlier choice still opening never shows'],
  ]],
  [timelineTest, 'the guarded session refuses every shared write while the past is shown, except due process wake-ups', timeline, [
    ['        return submission => (timeline.canWrite() || background(submission) ? value.call(target, submission) : refuse());',
      '        return submission => value.call(target, submission);', 'a shared write from the past is refused'],
    ['        return (...args) => (timeline.canWrite() ? value.apply(target, args) : refuse());',
      '        return (...args) => value.apply(target, args);', 'a topic write from the past is refused'],
  ]],
  [runtimeTest, 'a seat holder marks itself ready; nobody else can, and a spectator never writes a seat\'s inputs', runtime, [
    ["    if (!holder || holder.author !== author) return fail('wm:sim_not_seated');", "    if (!holder) return fail('wm:sim_not_seated');",
      'seat 0 by s'],
    ["      if (!holder || holder.author !== author) return fail('wm:seat_owner');", "      if (!holder) return fail('wm:seat_owner');",
      'only the holder readies its seat'],
  ]],
  [lobbyTest, 'a spectator watches, may take a free seat, never a held one; a reader may take none', lobby, [
    ["    const disabled = !canWrite || !action || (action !== 'leave' && seat >= 0);", "    const disabled = !action || (action !== 'leave' && seat >= 0);",
      'a reader may take no seat'],
  ]],
  [lobbyTest, 'a gated match holds its clock only before its first input, until everyone seated is ready', lobby, [
    ['  return seat >= 0 && !started && !allReady && !override && !peerAhead;', '  return !started && !allReady && !override && !peerAhead;',
      'a spectator never holds the clock'],
    ['  return seat >= 0 && !started && !allReady && !override && !peerAhead;', '  return seat >= 0 && !started && !allReady && !peerAhead;',
      'Start now'],
  ]],
];
export const inputs = ['docs/tutorial/templates/desktop', 'docs/tutorial/shared/helpers'];
const EXPECTED = 10;

const escape = text => text.replace(/[.*+?^${}()|[\]\\]/gu, '\\$&');

if (import.meta.main) {
  const root = resolve(import.meta.dirname, '..');
  const cwd = mkdtempSync(join(root, '.desktop-mutations-'));
  let killed = 0;
  try {
    for (const path of new Set([...inputs, ...sites.map(([file]) => file)])) cpSync(join(root, path), join(cwd, path), { recursive: true });
    const run = (file, name) => spawnSync(process.execPath, ['--test', '--test-reporter=spec', `--test-name-pattern=^${escape(name)}$`, file],
      { cwd, encoding: 'utf8', timeout: 120_000 });
    for (const [file, name, path, mutations] of sites) {
      const target = join(cwd, path);
      const source = readFileSync(target, 'utf8');
      const clean = run(file, name);
      assert.equal(clean.status, 0, 'Baseline failed: ' + name + '\n' + clean.stdout + clean.stderr);
      assert.match(clean.stdout, /pass 1\b/u, 'Baseline ran no test: ' + name);
      for (const [from, to, witness] of mutations) {
        assert.ok(from !== to && source.split(from).length === 2, 'Missing or ambiguous mutation ' + from);
        writeFileSync(target, source.replace(from, () => to));
        const result = run(file, name);
        writeFileSync(target, source);
        assert.ok(result.status !== 0 && /fail 1\b/u.test(result.stdout) && result.stdout.includes(witness),
          'Survived or failed for the wrong reason: ' + from + '\n' + result.stdout.slice(-2000));
        console.log('Detected', ++killed, path, '→', witness);
      }
    }
    assert.equal(killed, EXPECTED, 'Review the expected mutation count');
  } finally {
    rmSync(cwd, { force: true, recursive: true });
  }
}
