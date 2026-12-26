import test from 'node:test';
import assert from 'node:assert/strict';
import { diagnosticFinding, transportCauseSummary } from '../../session/diagnostics.ts';

const network = (code: string) => Object.assign(Error('private URL https://secret.invalid/token?key=private'), {
  code, address: '192.0.2.12', path: '/private/profile', headers: { authorization: 'private-token' },
});

test('transport causes retain only known codes through nested aggregate and cause chains', () => {
  const cause = new AggregateError([
    network('ENETUNREACH'),
    network('ETIMEDOUT'),
    new AggregateError([network('ECONNRESET'), network('ENETUNREACH'), network('private-token')], 'private'),
  ], 'private') as AggregateError & { cause?: unknown };
  cause.cause = network('EAI_AGAIN');
  const error = Object.assign(Error('APPLICATION_PUBLICATION_OUTCOME_UNKNOWN', { cause: Error('fetch failed', { cause }) }), {
    code: 'APPLICATION_PUBLICATION_OUTCOME_UNKNOWN', phase: 'submission', outcome: 'unknown',
  });
  const expected = { codes: ['EAI_AGAIN', 'ECONNRESET', 'ENETUNREACH', 'ETIMEDOUT'], truncated: false };
  assert.deepEqual(transportCauseSummary(error), expected);
  const finding = diagnosticFinding(error);
  assert.deepEqual(finding.transportCauses, expected);
  assert.equal(finding.code, error.code); assert.equal(finding.retrySafe, false);
  assert.equal(error.outcome, 'unknown'); assert.equal(error.phase, 'submission');
  assert.doesNotMatch(JSON.stringify(finding), /private|192\.0|https|authorization/);
  assert.deepEqual(transportCauseSummary({ transportCauses: expected }), expected, 'IPC summaries revalidate identically');
  assert.deepEqual(transportCauseSummary(Error('wrapped', { cause: { transportCauses: expected } })), expected);
});
