// The static outsider verifier (`/verify/`): check a Tendril's shown rows in this browser.
//
// A visitor pastes or opens a shown-rows packet (canonical CBOR or JSON carrying `{ logId, domain, shown }`
// produced by `app.show(...)`). This page verifies the log's signed root, signer steps from genesis,
// vote signatures, and Merkle state-tree proofs using `@chronolog/peer-session/approval-window` (`checkedRows`).
// Nothing is sent anywhere: this page is static, and the service never verifies on anyone's behalf.
import { WASM_NATIVE_CHECKER_CAS_REF } from '@chronolog/peer-session/proofs';
import { checkedRows } from '@chronolog/peer-session/approval-window';
import { bytesToHex, decodeKernelCbor } from '@chronolog/peer-session';

interface VerifierPacket {
  logId?: string;
  domain?: string;
  shown?: Parameters<typeof checkedRows>[0];
}

const $ = <T extends Element = HTMLElement>(selector: string): T => document.querySelector(selector) as T;
const text = (tag: string, content: string, className?: string): HTMLElement =>
  Object.assign(document.createElement(tag), { textContent: content, ...(className ? { className } : {}) });
const row = (label: string, value: string): [HTMLElement, HTMLElement] => [text('dt', label), text('dd', value)];

function decodePacket(raw: string): VerifierPacket {
  const trimmed = raw.trim();
  if (trimmed.startsWith('{')) return JSON.parse(trimmed) as VerifierPacket;
  const bytes = Uint8Array.from(atob(trimmed.replace(/\s+/gu, '')), c => c.charCodeAt(0));
  return decodeKernelCbor(bytes) as VerifierPacket;
}

function show(logId: string, domain: string, verified: ReturnType<typeof checkedRows>): void {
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

function refuse(error: unknown): void {
  const out = $('#result');
  out.replaceChildren();
  out.dataset.state = 'refused';
  const message = error instanceof Error ? error.message : String(error);
  out.append(text('h2', 'Not verified'), text('p', message));
}

async function verify(raw: string): Promise<void> {
  $('#result').dataset.state = 'working';
  $('#result').replaceChildren(text('p', 'Verifying in this browser…'));
  try {
    const packet = decodePacket(raw);
    const expected = $<HTMLInputElement>('#expect').value.trim().toLowerCase();
    const logId = String(packet?.logId ?? '').toLowerCase();
    const domain = String(packet?.domain ?? 'app');
    if (!logId || !packet?.shown) throw new Error('Packet must include logId, domain, and shown.');
    if (expected && logId !== expected) throw new Error(`Expected log ${expected}, got ${logId}.`);
    const verified = checkedRows(packet.shown, logId, domain);
    show(logId, domain, verified);
  } catch (error) { refuse(error); }
}

$('#form').addEventListener('submit', event => {
  event.preventDefault();
  void verify($<HTMLTextAreaElement>('#packet').value);
});
$<HTMLInputElement>('#file').addEventListener('change', async () => {
  const file = $<HTMLInputElement>('#file').files?.[0];
  if (!file) return;
  $<HTMLTextAreaElement>('#packet').value = await file.text();
  void verify($<HTMLTextAreaElement>('#packet').value);
});
$('#pinned').textContent = WASM_NATIVE_CHECKER_CAS_REF;
