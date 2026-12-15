import test from 'node:test';
import assert from 'node:assert/strict';
import { desktopRequestFailures, formatPhases, phaseBreakdown, pullBreakdown, untracedRoutes } from '../bench/phases.mjs';
import { pullArgs, pullShape, traceFrames, traceRoute } from '../bench/trace-preload.mjs';
import { traceSpan } from '../../tools/cli/lib/trace.mjs';

// Two CLI processes in a 10 s page: `init` (1–5 s) opens a session (2–4 s), `deploy` (6–9 s) builds
// (6.5–7 s) and publishes (7–9 s), whose release (7.5–8.5 s) runs in it.
const records = [
  { type: 'process', pid: 1, step: 'init', start: 1_000 },
  { type: 'span', pid: 1, id: '1.1', parent: null, name: 'session:open', start: 2_000, end: 4_000 },
  { type: 'process-exit', pid: 1, end: 5_000 },
  { type: 'process', pid: 2, step: 'deploy', start: 6_000 },
  { type: 'span', pid: 2, id: '2.1', parent: null, name: 'build', start: 6_500, end: 7_000 },
  { type: 'span', pid: 2, id: '2.3', parent: '2.2', name: 'publish:release', start: 7_500, end: 8_500 },
  { type: 'span', pid: 2, id: '2.2', parent: null, name: 'publish', start: 7_000, end: 9_000 },
  { type: 'process-exit', pid: 2, end: 9_000 },
];

test('each moment and each host request belongs to the innermost phase running then', () => {
  const requests = [
    { t: 500, method: 'GET', route: 'service /api/readiness', requestBytes: 0, bytes: 10 },
    { t: 3_000, method: 'POST', route: 'page /s/:id/_tendril/log/boot', requestBytes: 100, bytes: 20 },
    { t: 8_000, method: 'GET', route: 'page /s/:id/_tendril/log/pullAfter', bytes: 5 },
    { t: 8_100, method: 'GET', route: 'page /s/:id/_tendril/log/pullAfter', bytes: 5 },
  ];
  const phases = phaseBreakdown({ records, requests, start: 0, end: 10_000 });
  assert.deepEqual(phases.map(p => [p.name, p.ms, p.totalMs, p.requests, p.bytes]), [
    ['bench', 3_000, 10_000, 1, 10],
    ['init', 2_000, 4_000, 0, 0],
    ['init › session:open', 2_000, 2_000, 1, 120],
    ['deploy', 500, 3_000, 0, 0],
    ['deploy › build', 500, 500, 0, 0],
    ['deploy › publish', 1_000, 2_000, 0, 0],
    ['deploy › publish › publish:release', 1_000, 1_000, 2, 10],
  ]);
  // Exclusive times add up to the page's time
  assert.equal(phases.reduce((n, p) => n + p.ms, 0), 10_000);
  assert.equal(formatPhases(phases, { minMs: 1_000, minShare: 1 }),
    'bench 3.0 s/1 req; init 2.0 s/0 req; init › session:open 2.0 s/1 req; deploy › publish 1.0 s/0 req; deploy › publish › publish:release 1.0 s/2 req');
});

test('pulls are grouped by process, phase and caller, and a pull that brought nothing counts as empty', () => {
  const pull = (start, entries, more = false, frames = ['fetch x.mjs:1', 'pullDomain chunk.mjs:2', 'sync chunk.mjs:3', 'waitFinal app.mjs:4']) => ({
    type: 'fetch', pid: 2, span: '2.3', method: 'GET', route: 'page /s/:id/_tendril/log/pullAfter', start, end: start + 10, status: 200,
    frames, pull: { domain: 'os', cursor: String(entries ? start : 7) }, result: { arrays: { entries, anchors: 0 }, values: { more } },
  });
  const pulls = pullBreakdown({ start: 0, records: [...records,
    pull(7_600, 0), pull(7_700, 0), pull(7_900, 2), pull(8_000, 0, true),
    pull(8_200, 0, false, ['fetch x.mjs:1', 'pullDomain chunk.mjs:2', 'syncLoop chunk.mjs:9']),
  ] });
  assert.equal(pulls.length, 2);
  assert.deepEqual({ ...pulls[0], example: undefined }, {
    step: 'deploy', phase: 'publish › publish:release', caller: ['pullDomain', 'sync', 'waitFinal'], example: undefined,
    count: 4, empty: 2, withEntries: 1, failed: 0, domains: { os: 4 }, distinctCursors: 2, firstMs: 7_600, lastMs: 8_000, medianGapMs: 100, waitedMs: 40,
  });
  assert.deepEqual(pulls[1].caller, ['pullDomain', 'syncLoop']);
  // The host saw a socket the trace's fetches did not make
  assert.deepEqual(untracedRoutes({ records: [pull(7_600, 0)], requests: [
    { method: 'GET', route: 'page /s/:id/_tendril/log/pullAfter' }, { method: 'GET', route: 'page /s/:id/_tendril/log/signals', ws: true },
  ] }), [{ route: 'GET page /s/:id/_tendril/log/signals [ws]', count: 1 }]);
});

test('the trace names routes as the bench host does and reads what a pull asked for and brought', () => {
  assert.equal(traceRoute(new URL('https://abcdefghijklmnop.pages.localhost/s/abcdefghijklmnop/_tendril/log/pullAfter?a=1')), 'page /s/:id/_tendril/log/pullAfter');
  assert.equal(traceRoute(new URL('https://service.localhost/api/agent/pages/abcdefghijklmnop/log/assets')), 'service /api/agent/pages/:id/log/assets');
  const url = new URL('https://x.pages.localhost/pullAfter');
  url.searchParams.set('a', JSON.stringify(['log', 'os', 12, { limit: 64 }]));
  url.searchParams.set('s', 'ring.3.0.1');
  assert.deepEqual(pullArgs(url), { domain: 'os', cursor: '12', options: ['limit'], notice: true });
  assert.deepEqual(pullShape({ result: { entries: [1, 2], anchors: [], more: false, cursor: 14, logId: 'x' } }), { arrays: { entries: 2, anchors: 0 }, values: { more: false, cursor: 14 } });
  const frames = traceFrames(['Error', '    at tracedFetch (file:///w/scripts/bench/trace-preload.mjs:90:1)', '    at async LogSession.#pull (file:///w/app/node_modules/@chronolog/peer-session/chunks/a.mjs:10:5)',
    '    at process.processTicksAndRejections (node:internal/process/task_queues:105:5)', '    at async setUpDesktop (file:///w/app/templates/desktop/setup.mjs:120:7)'].join('\n'));
  assert.deepEqual(frames, ['LogSession.#pull @chronolog/peer-session/chunks/a.mjs:10', 'setUpDesktop templates/desktop/setup.mjs:120']);
});

test('without a tracer, a phase is a plain call of its function', async () => {
  assert.equal(globalThis[Symbol.for('tendriller.trace')], undefined);
  const value = {};
  assert.equal(traceSpan('build', () => value), value);
  assert.equal(await traceSpan('publish', async () => 7), 7);
  assert.throws(() => traceSpan('x', () => { throw Error('boom'); }), /boom/);
});

test('private Desktop creation counts all requests after the operator has published the template', () => {
  const pages = [{ official: true, requests: 85 }, { slug: 'exact', requests: 37 },
    { slug: 'extra', requests: 38 }, { slug: 'old', requests: 113 }, { slug: 'missing' }]
  assert.deepEqual(desktopRequestFailures(pages).map(page => page.slug), ['extra', 'old', 'missing'])
})
