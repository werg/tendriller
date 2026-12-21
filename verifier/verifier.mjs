// The outsider verifier (`/verify/`): check a Tendril's verified observation in this browser.
//
// A visitor pastes or opens a packet (`chronolog-page-observation-packet/v1`, as a page's
// "Download certificate" saves it). A replay certificate is checked by re-folding the signed facts
// it carries with the page's own programs in a QuickJS sandbox; an attested certificate by checking
// that the quorum the source log declares of its members signed the same statement (the pinned
// attestation-quorum verifier, which this package embeds); a proof certificate by the pinned
// sequence verifier WASM, served beside this page and checked against its pinned hash before use.
// For attested and proved results the visitor sees the result, the fact ids' commitment and the
// program, never the facts.
// Nothing is sent anywhere: this page is static, and the service never verifies on anyone's behalf.
import { decodePageObservationPacket, verifyPageObservation, SEQUENCE_VERIFIER_CAS_REF } from '@chronolog/peer-session/proofs';
import { QuickJsSandbox, createBuiltinRuntime, fetchWasmModule, sqliteProvider } from '@chronolog/peer-session/log-service';
import quickJsWasmUrl from '@jitl/quickjs-ng-wasmfile-release-sync/wasm';
import sqliteWasmUrl from '@chronolog/peer-session/sqlite-cas.wasm';
import sequenceVerifierUrl from '@chronolog/peer-session/sequence-verifier.wasm';

const $ = selector => document.querySelector(selector);
const at = url => new URL(url, import.meta.url).href;
let sandbox = null;
const sandboxReady = () => (sandbox ??= (async () => {
  const response = await fetch(at(quickJsWasmUrl));
  const wasmModule = await WebAssembly.compile(await response.arrayBuffer());
  return new QuickJsSandbox({ wasmModule, builtins: createBuiltinRuntime({ providers: [sqliteProvider({ load: context => fetchWasmModule(at(sqliteWasmUrl), context) })] }) });
})());
let verifierBytes = null;
const verifierReady = () => (verifierBytes ??= fetch(at(sequenceVerifierUrl)).then(r => r.arrayBuffer()).then(b => new Uint8Array(b)));

const text = (tag, content, className) => Object.assign(document.createElement(tag), { textContent: content, ...(className ? { className } : {}) });
const row = (label, value) => { const dt = text('dt', label), dd = text('dd', value); return [dt, dd]; };

function show(verdict) {
  const out = $('#result');
  out.replaceChildren();
  out.dataset.state = 'verified';
  const quorum = verdict.consent?.quorum;
  out.append(text('h2', verdict.evidence === 'page-proof' ? 'Verified by proof'
    : verdict.evidence === 'attested' ? `Attested by ${quorum} member${quorum === 1 ? '' : 's'}` : 'Verified by replay'));
  const facts = document.createElement('dl');
  facts.append(
    ...row('Source log', verdict.source),
    ...row('Domain', verdict.domain),
    ...row('Projection', JSON.stringify(verdict.projection)),
    ...row('Covers', `${verdict.coverage.count} signed fact${verdict.coverage.count === 1 ? '' : 's'} (${verdict.coverage.digest})`),
    ...row('Certificate', verdict.id),
    ...row('Consent', verdict.consent === null ? 'none: the source did not declare consent to share this result'
      : `${verdict.consent.to === '*' ? 'anyone' : verdict.consent.to.join(', ')} (declared on the source log, author time ${new Date(verdict.consent.at).toISOString()})`),
  );
  out.append(facts, text('h3', 'Result'), text('pre', JSON.stringify(verdict.result.present ? verdict.result.value : null, null, 2)));
  const complete = verdict.finality === null ? ' It does not show the source has no later facts.'
    : ` A finality certificate shows no other facts of this domain exist up to ${new Date(verdict.finality.cut).toISOString()}.`;
  out.append(text('p', verdict.evidence === 'replay'
    ? `This browser re-folded the ${verdict.coverage.count} signed facts the packet carries: they are signed by keys the log's genesis and authority admit, and the page's programs produce this result from exactly them.${complete}`
    : verdict.evidence === 'attested'
      ? `${quorum} distinct members the source log admitted to this domain signed this same statement: these facts, this program, this result. This browser checked their signatures against the log's authority, never the facts themselves; it trusts that ${quorum} members did not collude.${complete}`
      : `The pinned sequence verifier checked the receipts against the statement: these signed facts of the source log, by their authors' keys, give this result under this program. This browser never saw the facts.${complete} Nor does it show that the page's programs accepted every fact.`, 'muted'));
}

function refuse(error) {
  const out = $('#result');
  out.replaceChildren();
  out.dataset.state = 'refused';
  out.append(text('h2', 'Not verified'), text('p', String(error?.message ?? error)));
}

async function verify(raw) {
  $('#result').dataset.state = 'working';
  $('#result').replaceChildren(text('p', 'Verifying in this browser…'));
  try {
    const packet = decodePageObservationPacket(raw.trim());
    const expected = $('#expect').value.trim().toLowerCase();
    const proof = 'proof' in packet.certificate;
    const verdict = await verifyPageObservation(packet, {
      sandbox: await sandboxReady(),
      ...(proof ? { verifierWasm: await verifierReady() } : {}),
      ...(expected ? { source: expected } : {}),
    });
    show(verdict);
  } catch (error) { refuse(error); }
}

$('#form').addEventListener('submit', event => { event.preventDefault(); void verify($('#packet').value); });
$('#file').addEventListener('change', async () => {
  const file = $('#file').files?.[0];
  if (!file) return;
  $('#packet').value = await file.text();
  void verify($('#packet').value);
});
$('#pinned').textContent = SEQUENCE_VERIFIER_CAS_REF;
