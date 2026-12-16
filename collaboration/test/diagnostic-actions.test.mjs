import assert from 'node:assert/strict';
import { test } from 'node:test';
import { readdirSync, readFileSync } from 'node:fs';
import { parse } from 'acorn';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { dirname } from 'node:path';
import { diagnosticFinding } from '../../session/diagnostics.mjs';
import { EXACT, FAMILIES, OUTCOME_CODE, SUFFIXES, specificNextAction } from '../../session/diagnostic-actions.mjs';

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
  for (const [code, text] of Object.entries(EXACT)) { assert.ok(/^[A-Z][A-Z0-9_]+$/u.test(code) || OUTCOME_CODE.test(code), code); assert.doesNotMatch(text, GENERIC, code); }
  assert.ok(FAMILIES.length > 20 && Object.keys(SUFFIXES).length > 20);
  assert.notEqual(specificNextAction('PEER_WEBSOCKET_ERROR'), specificNextAction('PEER_WEBSOCKET_ENDED'));
  assert.match(specificNextAction('APPLICATION_TOOL_KIND_INVALID'), /application tool kind was rejected as invalid/u);
  assert.match(specificNextAction('ENDPOINT_REQUEST_TIMEOUT'), /timed out/u, 'the state word wins over a broad subsystem family');
});


test('a fold that waits says it waits and retries on its own; refused content and runs say what to declare or publish', () => {
  const action = code => diagnosticFinding(Object.assign(Error(code), { code })).nextAction;
  // Raised by Chronolog in messages and outcome codes the catalog scan does not see
  for (const code of ['FOLD_INTERRUPTED', 'FOLD_INTERRUPTION_INVALID_HASH', 'HOST_FAULT', 'CONTENT_UNAVAILABLE', 'content:undeclared',
    'DERIVATION_AWAITING_ATTESTATION', 'DERIVATION_DISPUTED', 'DERIVATION_RUN_FAILED', 'MACHINE_9P_NOT_PENDING', 'MACHINE_EMULATOR_NOT_GRANTED',
    'DECRYPTED_FACT_CONTENT_MISMATCH']) {
    assert.doesNotMatch(action(code), GENERIC, code);
    assert.equal(diagnosticFinding(Error(code)).nextAction, action(code), code);
  }
  assert.match(action('FOLD_INTERRUPTED'), /waiting|lacks content/u); assert.match(action('FOLD_INTERRUPTED'), /nothing was refused/u);
  assert.match(action('FOLD_INTERRUPTED'), /tries again on every sync/u);
  assert.match(action('HOST_FAULT'), /This device failed the program/u); assert.match(action('HOST_FAULT'), /tries the write again/u);
  assert.match(action('DECRYPTED_FACT_CONTENT_MISMATCH'), /does not take it/u);
  assert.match(action('content:undeclared'), /declare/u); assert.match(action('CONTENT_UNAVAILABLE'), /Publish the content first/u);
  assert.equal(diagnosticFinding({ code: 'content:undeclared' }).code, 'content:undeclared');
  // An outcome code with no entry of its own keeps the generic action, as any unknown code does
  assert.match(action('vm:no_such_outcome'), GENERIC);
});

test('lazy builtins, compressed content, private derivations and refused writes say what happened and what to do', () => {
  const action = code => diagnosticFinding(Object.assign(Error(code), { code })).nextAction;
  // Raised in template-literal messages (`CODE:detail`) and refusal strings, which the catalog scan does not see
  for (const code of ['DERIVE_PRIVATE_DOMAIN_UNSUPPORTED', 'BUILTIN_FETCH_FAILED', 'BUILTIN_PROVIDER_ID_MISMATCH', 'BUILTIN_PROVIDER_MISSING',
    'BUILTIN_PROVIDER_DUPLICATE', 'BUILTIN_RUNTIME_CLOSED', 'CAS_BODY_INVALID', 'CAS_TRANSFER_TOO_LARGE', 'PAGE_FORK_SQL_UNAVAILABLE', 'MEMBER_KEYS_NOT_STORED',
    // Service refusals a write now finalizes with (`{ outcome: 'rejected', rejectionCode }`)
    'CONTENT_UNAVAILABLE', 'INVALID_SIGNATURE', 'BIND_CONFIG_INVALID', 'UNAUTHORIZED', 'PRINCIPAL_SUSPENDED', 'DUPLICATE_FACT', 'UNKNOWN_DOMAIN']) {
    assert.doesNotMatch(action(code), GENERIC, code);
    assert.equal(diagnosticFinding(Error(`${code}: detail`)).nextAction, action(code), code);
  }
  assert.match(action('DERIVE_PRIVATE_DOMAIN_UNSUPPORTED'), /^Machine runs aren't available on private pages yet/u);
  assert.match(action('BUILTIN_FETCH_FAILED'), /Nothing was refused/u); assert.match(action('BUILTIN_FETCH_FAILED'), /Try again/u);
  assert.match(action('INVALID_SIGNATURE'), /finalizes as rejected/u);
  assert.match(action('CAS_BODY_INVALID'), /Do not clear the profile/u);
});

test('no table names a code twice: a repeated key would silently replace the earlier entry', () => {
  for (const file of ['session/diagnostic-actions.mjs', 'session/diagnostics.mjs']) {
    const repeated = [];
    const visit = node => {
      if (Array.isArray(node)) return node.forEach(visit);
      if (!node || typeof node.type !== 'string') return;
      if (node.type === 'ObjectExpression') {
        const seen = new Set();
        for (const prop of node.properties) {
          if (prop.type !== 'Property' || prop.computed) continue;
          const key = prop.key.type === 'Identifier' ? prop.key.name : String(prop.key.value);
          if (seen.has(key)) repeated.push(key);
          seen.add(key);
        }
      }
      for (const [field, value] of Object.entries(node)) if (field !== 'loc' && value && typeof value === 'object') visit(value);
    };
    visit(parse(readFileSync(join(root, file), 'utf8'), { ecmaVersion: 'latest', sourceType: 'module' }));
    assert.deepEqual(repeated, [], `${file} repeats keys`);
  }
});

test('unqualified proofs remain rejected without an automatic privacy downgrade', () => {
  const finding = diagnosticFinding({code:'OBSERVATION_AUTHORITY_PROOF_UNQUALIFIED'});
  assert.equal(finding.retrySafe,false);
  assert.match(finding.nextAction,/Keep it rejected/);
  assert.match(finding.nextAction,/only if the source permits that disclosure/);
});

test('team decisions distinguish missing server support from changed permission', () => {
  assert.match(diagnosticFinding('owner_review_unavailable').nextAction, /tendril team actions/);
  assert.match(diagnosticFinding('permission_changed').nextAction, /--check/);
  assert.match(diagnosticFinding('release_owner_required').nextAction, /GitHub/);
});
