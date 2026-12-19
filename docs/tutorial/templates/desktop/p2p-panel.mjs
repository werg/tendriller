import { button, toast } from './desktop-design.mjs';

/**
 * Collapsible "Direct P2P (Zero-Server)" handshake panel inside the Network popover.
 * Drives `peers.manualOffer`, `peers.manualAccept`, `peers.manualComplete`, and
 * `peers.manualCancel` over signed ML-DSA-65 + ML-KEM-768 `clrtc1.*` tokens.
 */
export function createDirectP2pPanel({ session, onChanged = () => {} }) {
  const details = document.createElement('details');
  details.dataset.net = 'manual-p2p';
  details.style.cssText = 'margin:8px 0;padding-top:6px;border-top:1px solid var(--os-line,rgba(128,128,128,.22))';

  const summary = document.createElement('summary');
  summary.style.cssText = 'cursor:pointer;font-size:var(--os-text-sm,13px);font-weight:600;user-select:none';
  summary.textContent = 'Direct P2P (Zero-Server)';

  const help = document.createElement('p');
  help.textContent = 'Connect two peers directly with signed ML-DSA-65 + ML-KEM-768 tokens — no signaling server required.';

  const statusEl = document.createElement('p');
  statusEl.style.cssText = 'font-family:var(--os-font-mono,ui-monospace);font-size:11.5px';

  const outBox = document.createElement('textarea');
  outBox.rows = 2;
  outBox.readOnly = true;
  outBox.hidden = true;
  outBox.setAttribute('aria-label', 'Generated P2P token');
  outBox.style.cssText = 'width:100%;box-sizing:border-box;font:11px var(--os-font-mono,ui-monospace);margin:4px 0';

  const inBox = document.createElement('textarea');
  inBox.rows = 2;
  inBox.placeholder = 'Paste peer clrtc1.… offer or answer token';
  inBox.setAttribute('aria-label', 'Peer P2P token');
  inBox.style.cssText = 'width:100%;box-sizing:border-box;font:11px var(--os-font-mono,ui-monospace);margin:4px 0';

  let pendingOfferId = null;

  const offerBtn = button('Create Offer Token', {
    size: 'sm',
    onClick: async () => {
      offerBtn.disabled = true;
      statusEl.textContent = 'Gathering ICE candidates & signing offer…';
      try {
        if (pendingOfferId) {
          await session.extensions?.call?.('peers.manualCancel', [pendingOfferId]).catch(() => {});
        }
        const res = await session.extensions.call('peers.manualOffer', [{}]);
        pendingOfferId = res.offerId;
        outBox.value = res.token;
        outBox.hidden = false;
        await navigator.clipboard?.writeText?.(res.token).catch(() => {});
        statusEl.textContent = 'Offer copied! Send to your peer, then paste their answer token below.';
      } catch (err) {
        statusEl.textContent = `Offer failed: ${err?.message ?? err}`;
      } finally {
        offerBtn.disabled = false;
      }
    },
  });

  const applyBtn = button('Apply Peer Token', {
    size: 'sm',
    variant: 'primary',
    onClick: async () => {
      const token = inBox.value.trim();
      if (!token) { statusEl.textContent = 'Paste a clrtc1.… token first.'; return; }
      applyBtn.disabled = true;
      try {
        if (pendingOfferId) {
          statusEl.textContent = 'Verifying signed answer & establishing PQ-sealed link…';
          const res = await session.extensions.call('peers.manualComplete', [pendingOfferId, token]);
          pendingOfferId = null;
          outBox.hidden = true;
          inBox.value = '';
          statusEl.textContent = `Connected directly to ${String(res?.peer ?? '').slice(0, 12)}…`;
          toast('Direct zero-server P2P link connected!', { tone: 'ok' });
        } else {
          statusEl.textContent = 'Verifying offer & signing answer token…';
          const res = await session.extensions.call('peers.manualAccept', [token, {}]);
          outBox.value = res.token;
          outBox.hidden = false;
          inBox.value = '';
          await navigator.clipboard?.writeText?.(res.token).catch(() => {});
          statusEl.textContent = 'Answer copied! Send it back to the offerer to finish connecting.';
        }
        onChanged();
      } catch (err) {
        statusEl.textContent = `Handshake failed: ${err?.message ?? err}`;
      } finally {
        applyBtn.disabled = false;
      }
    },
  });

  const row = document.createElement('div');
  row.style.cssText = 'display:flex;flex-wrap:wrap;gap:6px;margin:4px 0';
  row.append(offerBtn, applyBtn);
  details.append(summary, help, row, outBox, inBox, statusEl);
  details.hidden = typeof session.extensions?.call !== 'function';
  return details;
}
