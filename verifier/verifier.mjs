// The static outsider verifier (`/verify/`): check a Tendril's shown rows in this browser.
//
// A visitor pastes or opens a shown-rows packet (canonical CBOR or JSON carrying `{ logId, domain, shown }`
// produced by `app.show(...)`). This page verifies the log's signed root, signer steps from genesis,
// vote signatures, and Merkle state-tree proofs using `@chronolog/peer-session/approval-window` (`checkedRows`).
// Nothing is sent anywhere: this page is static, and the service never verifies on anyone's behalf.
import { RECEIPT_VERIFIER_CAS_REF } from '@chronolog/peer-session/proofs';
import { checkedRows } from '@chronolog/peer-session/approval-window';
import { bytesToHex, decodeKernelCbor } from '@chronolog/peer-session';

const $ = selector => document.querySelector(selector);
const text = (tag, content, className) => Object.assign(document.createElement(tag), { textContent: content, ...(className ? { className } : {}) });
const row = (label, value) => [text('dt', label), text('dd', value)];

function decodePacket(raw) {
  const trimmed = raw.trim();
  if (trimmed.startsWith('{')) return JSON.parse(trimmed);
  const bytes = Uint8Array.from(atob(trimmed.replace(/\s+/gu, '')), c => c.charCodeAt(0));
  return decodeKernelCbor(bytes);
}

function show(logId, domain, verified) {
  const out = $('#result');
  out.replaceChildren();
  out.dataset.state = 'verified';
  out.append(text('h2', 'Verified by signed state root'));
  const facts = document.createElement('dl');
  facts.append(
    ...row('Source log', logId),
    ...row('Domain', domain),
    ...row('Final through', new Date(verified.throughMs).toISOString()),
    ...row('Rows verified', String(verified.rows.length)),
  );
  out.append(
    facts,
    text('h3', 'Shown rows'),
    text('pre', JSON.stringify(verified.rows.map(r => ({
      path: r.path,
      found: r.found,
      value: r.value instanceof Uint8Array ? bytesToHex(r.value) : r.value,
    })), null, 2)),
    text('p', 'This browser checked the log\'s genesis, signer steps, vote signatures, and Merkle state proofs directly without contacting any service.', 'muted'),
  );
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
    const packet = decodePacket(raw);
    const expected = $('#expect').value.trim().toLowerCase();
    const logId = String(packet?.logId ?? '').toLowerCase();
    const domain = String(packet?.domain ?? 'app');
    if (!logId || !packet?.shown) throw new Error('Packet must include logId, domain, and shown.');
    if (expected && logId !== expected) throw new Error(`Expected log ${expected}, got ${logId}.`);
    const verified = checkedRows(packet.shown, logId, domain);
    show(logId, domain, verified);
  } catch (error) { refuse(error); }
}

$('#form').addEventListener('submit', event => { event.preventDefault(); void verify($('#packet').value); });
$('#file').addEventListener('change', async () => {
  const file = $('#file').files?.[0];
  if (!file) return;
  $('#packet').value = await file.text();
  void verify($('#packet').value);
});
$('#pinned').textContent = RECEIPT_VERIFIER_CAS_REF;
