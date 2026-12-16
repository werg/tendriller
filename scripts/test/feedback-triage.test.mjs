// SPDX-License-Identifier: MIT
// Agent Feedback Triage Tendril: clustering, severity ranking, summary metrics, and repro formatting.
import assert from 'node:assert/strict';
import test from 'node:test';
import {
  formatReproSnippet,
  groupFeedbackReports,
  summarizeFeedback,
} from '../../docs/tutorial/templates/home/feedback-triage.mjs';

const sampleReports = [
  {
    id: 'fb_aaaaaaaaaaaaaaaaaaaa',
    kind: 'bug',
    severity: 'blocker',
    status: 'open',
    title: 'Notebook kernel fails on double boot',
    description: 'Clicking Run right after open failed.',
    tool: 'notebook',
    command: 'Shift+Enter',
    errorCode: 'proc:wasi:run_failed',
    repro: 'Open Notebook, click Run within 2s.',
    surface: 'mcp',
    context: { osImage: 'b2a577fb0fbf' },
    createdAt: 1700000003000,
    createdAtIso: '2026-12-16T15:00:03.000Z',
  },
  {
    id: 'fb_bbbbbbbbbbbbbbbbbbbb',
    kind: 'dx',
    severity: 'medium',
    status: 'open',
    title: 'npm --help slow error delay',
    description: 'Terminal showed nothing for several seconds.',
    tool: 'terminal',
    command: 'npm --help',
    errorCode: null,
    repro: 'Type npm --help in terminal.',
    surface: 'cli',
    context: {},
    createdAt: 1700000002000,
    createdAtIso: '2026-12-16T15:00:02.000Z',
  },
  {
    id: 'fb_cccccccccccccccccccc',
    kind: 'bug',
    severity: 'high',
    status: 'triaged',
    title: 'Second proc:wasi:run_failed report',
    description: 'Same error code on another page.',
    tool: 'notebook',
    command: 'Shift+Enter',
    errorCode: 'proc:wasi:run_failed',
    repro: null,
    surface: 'mcp',
    context: {},
    createdAt: 1700000004000,
    createdAtIso: '2026-12-16T15:00:04.000Z',
  },
  {
    id: 'fb_dddddddddddddddddddd',
    kind: 'performance',
    severity: 'low',
    status: 'resolved',
    title: 'Slow cold cache',
    description: 'Resolved with disk cache.',
    tool: 'os_exec',
    errorCode: null,
    surface: 'mcp',
    context: {},
    createdAt: 1700000001000,
    createdAtIso: '2026-12-16T15:00:01.000Z',
  },
];

test('summarizeFeedback counts statuses, urgent severities, top error codes, tools, and surfaces', () => {
  const s = summarizeFeedback(sampleReports);
  assert.equal(s.total, 4);
  assert.equal(s.open, 2);
  assert.equal(s.triaged, 1);
  assert.equal(s.resolved, 1);
  assert.equal(s.blockers, 1);
  assert.equal(s.high, 1);
  assert.deepEqual(s.byErrorCode, [{ key: 'proc:wasi:run_failed', count: 2 }]);
  assert.equal(s.byTool[0].key, 'notebook');
  assert.equal(s.byTool[0].count, 2);
  assert.equal(s.bySurface[0].key, 'mcp');
});

test('groupFeedbackReports clusters by errorCode then tool and sorts blockers first, resolved last', () => {
  const clusters = groupFeedbackReports(sampleReports);
  assert.equal(clusters.length, 3);
  assert.equal(clusters[0].key, 'code:proc:wasi:run_failed');
  assert.equal(clusters[0].reports.length, 2);
  assert.equal(clusters[0].openCount, 2);
  assert.equal(clusters[0].maxSeverity, 'blocker');
  assert.equal(clusters[1].key, 'tool:terminal');
  assert.equal(clusters[1].openCount, 1);
  assert.equal(clusters[2].key, 'tool:os_exec');
  assert.equal(clusters[2].openCount, 0);
});

test('formatReproSnippet includes id, errorCode, OS image digest, command, and repro steps', () => {
  const snippet = formatReproSnippet(sampleReports[0]);
  assert.match(snippet, /fb_aaaaaaaaaaaaaaaaaaaa/u);
  assert.match(snippet, /proc:wasi:run_failed/u);
  assert.match(snippet, /OS image: b2a577fb0fbf/u);
  assert.match(snippet, /Open Notebook, click Run within 2s\./u);
});
