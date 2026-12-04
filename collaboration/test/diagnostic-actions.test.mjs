import assert from 'node:assert/strict';
import { test } from 'node:test';
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { dirname } from 'node:path';
import { diagnosticFinding } from '../../session/diagnostics.mjs';
import { EXACT, FAMILIES, SUFFIXES, specificNextAction } from '../../session/diagnostic-actions.mjs';

const root = fileURLToPath(new URL('../../', import.meta.url));
const GENERIC = /Inspect the original error locally and reconnect the retained owner/u;

/** Every error code the vendored Chronolog runtime and this repository's session code raise. */
function catalog() {
  const codes = new Set();
  const chronolog = dirname(fileURLToPath(import.meta.resolve('@chronolog/peer-session')));
  const sources = [];
  for (const directory of [chronolog, join(chronolog, 'chunks')])
    for (const name of readdirSync(directory)) if (name.endsWith('.mjs')) sources.push(readFileSync(join(directory, name), 'utf8'));
  for (const directory of ['session', 'collaboration', 'docs/tutorial/shared/helpers'])
    for (const name of readdirSync(join(root, directory))) if (name.endsWith('.mjs')) sources.push(readFileSync(join(root, directory, name), 'utf8'));
  const patterns = [/\bcode:\s*['"]([A-Z][A-Z0-9_]{3,})['"]/gu, /check\(.*?,\s*"([A-Z][A-Z0-9_]{3,})"\)/gu, /new (?:Session)?Error\("([A-Z][A-Z0-9_]{3,})"/gu,
    /failure\('([A-Z][A-Z0-9_]{3,})'/gu, /(?:CollaborationError|SessionError)\('([A-Z][A-Z0-9_]{3,})'/gu];
  for (const source of sources) for (const line of source.split('\n')) for (const pattern of patterns) for (const match of line.matchAll(pattern)) codes.add(match[1]);
  return [...codes].sort();
}

test('every error code the runtime can raise has a specific next action, never the generic one', () => {
  const codes = catalog();
  assert.ok(codes.length > 400, `the catalog scan found ${codes.length} codes`);
  // RECIPIENT_AMBIGUOUS and a few others are answered by the diagnostics table itself.
  const generic = codes.filter(code => GENERIC.test(diagnosticFinding(Object.assign(Error(code), { code })).nextAction));
  assert.deepEqual(generic, [], 'codes with no specific next action');
  for (const code of codes) {
    const finding = diagnosticFinding(Object.assign(Error(code), { code }));
    assert.doesNotMatch(finding.nextAction, GENERIC, code);
    assert.ok(finding.nextAction.length > 40 && /[.]$/u.test(finding.nextAction), `${code} has a sentence of advice`);
    // The same code reported only through the message (Chronolog's check() throws Error(code)) resolves identically.
    assert.equal(diagnosticFinding(Error(code)).nextAction, finding.nextAction, code);
  }
});

test('named codes say what happened and what to do', () => {
  const merge = diagnosticFinding(Object.assign(Error('x'), { code: 'PUBLIC_LOG_PRIVATE_HISTORY_FORBIDDEN' })).nextAction;
  assert.match(merge, /private .*fork into a public parent/u); assert.match(merge, /Refusing is correct/u); assert.match(merge, /re-author/u);
  const binding = diagnosticFinding(Object.assign(Error('x'), { code: 'OPERATION_BINDING_MISMATCH' })).nextAction;
  assert.match(binding, /scoped to the binding that created them/u); assert.match(binding, /original binding/u);
  // Only a truly unknown code, or none, keeps the generic action.
  assert.match(diagnosticFinding(Object.assign(Error('x'), { code: 'NOT_A_REAL_CODE_AT_ALL' })).nextAction, GENERIC);
  assert.match(diagnosticFinding(new Error('plain failure')).nextAction, GENERIC);
  assert.equal(specificNextAction('lower_case'), null); assert.equal(specificNextAction(undefined), null);
});

test('the tables are well formed: no exact text duplicates the generic action, and suffix and family text stays code-derived', () => {
  for (const [code, text] of Object.entries(EXACT)) { assert.match(code, /^[A-Z][A-Z0-9_]+$/u); assert.doesNotMatch(text, GENERIC, code); }
  assert.ok(FAMILIES.length > 20 && Object.keys(SUFFIXES).length > 20);
  assert.notEqual(specificNextAction('PEER_WEBSOCKET_ERROR'), specificNextAction('PEER_WEBSOCKET_ENDED'));
  assert.match(specificNextAction('APPLICATION_TOOL_KIND_INVALID'), /application tool kind was rejected as invalid/u);
  assert.match(specificNextAction('ENDPOINT_REQUEST_TIMEOUT'), /timed out/u, 'the state word wins over a broad subsystem family');
});


test('unqualified proofs remain rejected without an automatic privacy downgrade', () => {
  const finding = diagnosticFinding({code:'OBSERVATION_AUTHORITY_PROOF_UNQUALIFIED'});
  assert.equal(finding.retrySafe,false);
  assert.match(finding.nextAction,/Keep it rejected/);
  assert.match(finding.nextAction,/only if the source permits that disclosure/);
});
