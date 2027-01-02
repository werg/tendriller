import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import test from 'node:test';
import { APPROVAL_DOCUMENT, APPROVAL_PATH, approvalPolicy } from '../approval-document.ts';
import { buildPlatformManifest, cspSha256, platformDigest } from '../platform-manifest.ts';
import { assertWebcatCsp, buildWebcatEnrollment, buildWebcatSite, sdkClosure, webcatBundleProblem, webcatCanonical, webcatCspProblems, webcatHash, withWebcatTimestamp } from '../webcat.ts';

const { manifest: platform } = buildPlatformManifest({
  version: '0.3.0-rc.17', contract: 3, sourceCommit: 'a'.repeat(40), runtimeId: 'b'.repeat(64),
  files: {
    [APPROVAL_PATH]: { sha256: platformDigest(APPROVAL_DOCUMENT), size: APPROVAL_DOCUMENT.length, type: 'text/html; charset=utf-8', origins: 'service' },
    '/_tendril/sdk/a.mjs': { sha256: platformDigest('a'), size: 1, type: 'text/javascript' },
    '/_tendril/sdk/unused.mjs': { sha256: platformDigest('unused'), size: 6, type: 'text/javascript' },
  },
});
const input = { platform, paths: [APPROVAL_PATH, '/_tendril/sdk/a.mjs'], also: { '/': APPROVAL_PATH }, csp: approvalPolicy() };
const b64url = (text: string) => createHash('sha256').update(text).digest('base64url');

test('the site lists what it serves, with the hashes of the inventory', () => {
  const { manifest, files } = buildWebcatSite({ ...input, embeddedWasm: [platformDigest('module')] });
  assert.deepEqual(manifest, {
    manifest_schema: 1, version: '0.3.0-rc.17', default_csp: approvalPolicy(),
    files: { '/': b64url(APPROVAL_DOCUMENT), '/_tendril/sdk/a.mjs': b64url('a'), [APPROVAL_PATH]: b64url(APPROVAL_DOCUMENT) },
    wasm: [b64url('module')], extra_csp: {},
  });
  assert.deepEqual(files['/'], { path: APPROVAL_PATH, type: 'text/html; charset=utf-8' });
  assert.throws(() => buildWebcatSite({ ...input, also: {} }), /has to serve \//u);
  assert.throws(() => buildWebcatSite({ ...input, paths: ['/_tendril/sdk/other.mjs'] }), /Not in the platform inventory/u);
  assert.throws(() => buildWebcatSite({ ...input, also: { ...input.also, '/.well-known/webcat/bundle.json': APPROVAL_PATH } }), /can list/u);
  assert.throws(() => buildWebcatSite({ ...input, csp: "default-src 'none'; script-src 'unsafe-inline'" }), /would refuse/u);
});

test('the policy of the approval window passes, and covers the style in its document', () => {
  assert.deepEqual(webcatCspProblems(approvalPolicy()), []);
  const style = /<style>([\s\S]*)<\/style>/u.exec(APPROVAL_DOCUMENT)?.[1] ?? '';
  assert.ok(approvalPolicy().includes(`style-src ${cspSha256(style)};`));
});

test('what the extension refuses fails the build', () => {
  const none = "default-src 'none'";
  for (const good of [none, `${none}; script-src 'SELF' 'wasm-unsafe-eval' ${cspSha256('x')}`, `${none}; connect-src https://a.example; img-src data:`,
    "default-src 'self'; script-src 'self'; style-src 'self'; object-src 'none'; worker-src 'self'", `${none}; frame-src https://a.example; sandbox allow-scripts`]) assert.doesNotThrow(() => assertWebcatCsp(good), good);
  for (const bad of ['', ` ${none}`, `${none}\n`, `${none}, ${none}`, "default-src 'self'", "script-src 'self'", 'default-src https:',
    `${none}; script-src https://a.example/`, `${none}; script-src 'nonce-abc'`, `${none}; script-src 'unsafe-eval'`, `${none}; script-src 'strict-dynamic'`,
    `${none}; script-src-attr 'self'`, `${none}; worker-src blob:`, `${none}; worker-src data:`, `${none}; child-src 'self'`, `${none}; object-src 'self'`,
    `${none}; style-src https://a.example`, `${none}; frame-src https://a.example`, `${none}; sandbox allow-top-navigation`]) assert.throws(() => assertWebcatCsp(bad), /would refuse/u, bad);
});

test('a module brings what it loads, at once and later', () => {
  const graph = { modules: { 'a.mjs': [['chunks/b.mjs'], ['chunks/c.mjs']], 'chunks/b.mjs': [['a.mjs'], []], 'chunks/c.mjs': [[], []], 'd.mjs': [[], []] } } as const;
  assert.deepEqual(sdkClosure(graph, ['a.mjs']), ['/_tendril/sdk/a.mjs', '/_tendril/sdk/chunks/b.mjs', '/_tendril/sdk/chunks/c.mjs']);
  assert.throws(() => sdkClosure(graph, ['e.mjs']), /Not a module/u);
});

test('an enrollment takes public keys alone, and its hash does not depend on the order of its fields', () => {
  const key = (name: string) => b64url(name), logs = { [key('log')]: 'https://log.example/' };
  const good = { signers: [key('one'), key('two')], threshold: 2, policy: 'AAEC', maxAge: 86400, logs };
  const enrollment = buildWebcatEnrollment(good);
  assert.deepEqual(enrollment, { type: 'sigsum', enrollment_schema: 1, signers: good.signers, threshold: 2, policy: 'AAEC', max_age: 86400, logs });
  const turned = Object.fromEntries(Object.entries(enrollment).reverse()) as unknown as typeof enrollment;
  assert.equal(webcatHash(turned), createHash('sha256').update(webcatCanonical(enrollment)).digest('hex'));
  for (const wrong of [{ threshold: 3 }, { threshold: 0 }, { signers: [] }, { signers: [key('one'), key('one')] }, { policy: '' }, { maxAge: 0 }, { logs: {} }]) assert.throws(() => buildWebcatEnrollment({ ...good, ...wrong }));
});

test('a bundle is for the release whose manifest was signed', () => {
  const site = buildWebcatSite(input), enrollment = {}, signatures = {};
  const manifest = withWebcatTimestamp(site.manifest, 'size=1');
  assert.equal(webcatBundleProblem({ enrollment, signatures, manifest }, site), null);
  assert.match(webcatBundleProblem({ enrollment, signatures, manifest: { ...manifest, version: '0.1' } }, site) ?? '', /version/u);
  assert.match(webcatBundleProblem({ enrollment, signatures, manifest: { ...manifest, files: { ...manifest.files, '/more': b64url('') } } }, site) ?? '', /another \/more/u);
  assert.match(webcatBundleProblem({ enrollment, manifest }, site) ?? '', /needs/u);
  assert.match(webcatBundleProblem(null, site) ?? '', /needs/u);
  assert.throws(() => withWebcatTimestamp(site.manifest, ' '), /empty/u);
});
