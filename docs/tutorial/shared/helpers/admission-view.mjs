import { adoptDesign, el, icon, badge, toast, whatsThis, formatAbsolute } from '../ui/design.mjs';

/**
 * Optional author-time history admission UI over `$admission` (status, schedule opt-in, and checkpoint closure).
 * Default is `open`; opting in requires explicit consent because delayed offline work
 * first delivered behind a sealed frontier may be excluded.
 * Machine hooks: `[data-finality=schedule|schedule-enable|through|consent|close|status]`.
 */
const STYLE = `
.hv [hidden],.hv[hidden]{display:none!important}
.hv,.hv *{box-sizing:border-box}
.hv{display:grid;gap:1.1rem;min-width:0}
.hv h3{margin:0;font-size:.78rem;letter-spacing:.06em;text-transform:uppercase;color:var(--ds-muted);display:flex;align-items:center;gap:.4rem}
.hv section{display:grid;gap:.6rem}
.hv .state{display:grid;grid-template-columns:auto minmax(0,1fr);gap:.2rem .8rem;align-items:center;padding:1rem 1.1rem;border-radius:16px;border:1px solid var(--ds-line);background:var(--ds-surface)}
.hv .state .bubble{grid-row:1/3;display:grid;place-items:center;width:2.6rem;height:2.6rem;border-radius:12px;background:color-mix(in srgb,var(--ds-accent) 12%,var(--ds-surface));color:var(--ds-accent-ink,var(--ds-accent))}
.hv .state b{font-size:1.02rem}.hv .state span{color:var(--ds-muted);font-size:.88rem}
.hv .facts{display:flex;gap:.4rem;flex-wrap:wrap}
.hv .card{display:grid;gap:.7rem;padding:1rem 1.1rem;border-radius:16px;border:1px solid var(--ds-line);background:var(--ds-surface)}
.hv .card p{margin:0;font-size:.9rem}
.hv .presets{display:flex;gap:.35rem;flex-wrap:wrap}
.hv .consent{display:flex;gap:.6rem;align-items:flex-start;padding:.65rem .8rem;border-radius:12px;background:color-mix(in srgb,var(--ds-warn) 9%,var(--ds-surface));border:1px solid color-mix(in srgb,var(--ds-warn) 35%,var(--ds-line));font-size:.88rem;cursor:pointer}
.hv .consent input{margin-top:.2rem;accent-color:var(--ds-accent)}
.hv details summary{cursor:pointer;font-size:.84rem;color:var(--ds-muted);font-weight:600}
.hv details[open] summary{margin-bottom:.4rem}
.hv .hv-status{margin:0;font-size:.88rem;color:var(--ds-muted)}.hv .hv-status:empty{display:none}
`;
const POLICY_WORDS = { open: 'Open', 'signed-frontier': 'Signed frontier', 'threshold-quorum': 'Quorum', 'member-quorum': 'Member quorum', 'optimistic-challenge': 'Challenge window', 'merkle-anchor': 'Anchored', 'pinned-checkpoint': 'Pinned checkpoint' };

export function mountHistoryAdmission({ root, session }) {
  adoptDesign(document, { page: false });
  if (!document.getElementById('hv-style')) document.head.append(el('style', { id: 'hv-style' }, STYLE));

  const stateTitle = el('b', 'Checking…'), stateText = el('span', '');
  const facts = el('div.facts');
  const scheduleSummary = el('p.hv-status', { dataset: { finality: 'schedule' } });
  const head = el('div.state', el('span.bubble', icon('clock')), stateTitle, stateText);

  // Opt in: an administrator may let this device sign "everything before this time is final".
  const enableConsent = el('input', { type: 'checkbox' });
  const enableBtn = el('button.ds-btn.secondary.sm', { type: 'button', disabled: true, dataset: { finality: 'schedule-enable' } }, icon('shield'), 'Let this device make edits final');
  enableConsent.addEventListener('change', () => { enableBtn.disabled = !enableConsent.checked; });
  const scheduleBox = el('section', { hidden: true },
    el('h3', icon('shield'), 'Turn on history checks'),
    el('div.card',
      el('p', 'Most pages never need this. Turn it on when an edit must count as final, for example after an audit or a payout. ',
        whatsThis('Afterwards this device can sign “everything made before this time is final”. An offline edit that arrives later than that, but claims an earlier time, is then excluded instead of quietly changing settled results.', { title: 'History checks' })),
      el('label.consent', enableConsent, el('span', 'I understand that offline edits arriving after a closed time are left out.')),
      el('div', enableBtn)));

  // Close: pick a time (presets or a date), then confirm.
  const input = el('input.ds-input', { inputmode: 'numeric', value: String(Date.now()), 'aria-label': 'Requested author-time closure in milliseconds', dataset: { finality: 'through' } });
  const when = el('input.ds-input', { type: 'datetime-local', 'aria-label': 'Make edits final up to' });
  const toLocal = ms => { const d = new Date(ms); d.setMinutes(d.getMinutes() - d.getTimezoneOffset()); return d.toISOString().slice(0, 16); };
  const setThrough = ms => { input.value = String(Math.floor(ms)); when.value = toLocal(ms); paintChoice(); };
  when.addEventListener('input', () => { const ms = new Date(when.value).getTime(); if (Number.isFinite(ms)) { input.value = String(ms); paintChoice(); } });
  input.addEventListener('input', () => { const ms = Number(input.value); if (Number.isSafeInteger(ms)) when.value = toLocal(ms); paintChoice(); });
  const PRESETS = [['Right now', () => Date.now()], ['An hour ago', () => Date.now() - 3_600_000], ['Start of today', () => new Date().setHours(0, 0, 0, 0)], ['A week ago', () => Date.now() - 7 * 86_400_000]];
  const presets = el('div.presets', { role: 'group', 'aria-label': 'Quick choices' }, PRESETS.map(([label, at]) => el('button.ds-chip', { type: 'button', onclick: () => setThrough(at()) }, label)));
  const choice = el('p.hv-status');
  const paintChoice = () => { const ms = Number(input.value); choice.textContent = Number.isSafeInteger(ms) && ms >= 0 ? `Edits made before ${formatAbsolute(ms)} become final.` : 'Pick a time.'; };
  const consent = el('input', { type: 'checkbox', dataset: { finality: 'consent' } });
  const button = el('button.ds-btn.sm', { type: 'button', disabled: true, dataset: { finality: 'close' } }, icon('check'), 'Make these edits final');
  const status = el('p.hv-status', { role: 'status', dataset: { finality: 'status' } });
  consent.addEventListener('change', () => { button.disabled = !consent.checked; });
  const closeBox = el('section',
    el('h3', icon('check'), 'Make older edits final'),
    el('div.card',
      el('p', 'Choose a time. Everything made before it is settled; nothing already here changes.'),
      presets,
      el('label.ds-field', el('span', { style: 'font-size:.82rem;font-weight:650;color:var(--ds-muted)' }, 'Up to'), when),
      choice,
      el('details', el('summary', 'Exact time in milliseconds'), input),
      el('label.consent', consent, el('span', 'I understand that offline edits arriving later but claiming an earlier time are left out.')),
      el('div', button), status));
  setThrough(Date.now());

  const section = el('div.hv', head, facts, scheduleSummary, scheduleBox, closeBox);
  const selfKey = session.identity.publicKey;
  let renderVersion = 0;
  async function renderSchedule() {
    const version = ++renderVersion;
    try {
      if (typeof session.admission?.status !== 'function') throw Object.assign(Error('not available'), { quiet: true });
      const [decision, roster] = await Promise.all([session.admission.status(), session.admission.roster()]);
      if (version !== renderVersion) return;
      const open = decision.schedule.every(({ policy }) => policy.kind === 'open');
      const closed = decision.closedThroughMs ?? null;
      stateTitle.textContent = open ? 'Open: late offline edits always count' : 'History checks are on';
      stateText.textContent = closed !== null ? `Edits made before ${formatAbsolute(Number(closed))} are final.` : open ? 'Edits made offline are accepted whenever they arrive. Results can still revise until then.' : 'Nothing has been made final yet.';
      facts.replaceChildren(...decision.schedule.map(({ effectiveAfterMs, policy }) => badge(`${POLICY_WORDS[policy.kind] ?? policy.kind}${effectiveAfterMs < 0 ? '' : ` from ${formatAbsolute(effectiveAfterMs)}`}`, policy.kind === 'open' ? 'neutral' : 'info')),
        badge(`${decision.verifiedEvidence.length} ${decision.verifiedEvidence.length === 1 ? 'checkpoint' : 'checkpoints'}`, 'neutral'));
      // Machine-readable one-liner for harnesses.
      scheduleSummary.hidden = true;
      scheduleSummary.textContent = `Schedule: ${decision.schedule.map(({ effectiveAfterMs, policy }) => effectiveAfterMs < 0 ? policy.kind : `${policy.kind} from ${effectiveAfterMs}`).join(' → ')} · closed frontier: ${closed ?? 'none'} · checkpoints: ${decision.verifiedEvidence.length}`;
      scheduleBox.hidden = !(roster.administrators ?? []).includes(selfKey) || !open;
      closeBox.hidden = false;
    } catch (error) {
      if (version !== renderVersion) return;
      scheduleBox.hidden = true; closeBox.hidden = true;
      stateTitle.textContent = 'Open: late offline edits always count';
      stateText.textContent = error.quiet ? 'History checks aren’t available on this page.' : `History checks aren’t available right now (${error.message ?? String(error)}).`;
      facts.replaceChildren();
    }
  }

  enableBtn.addEventListener('click', async () => {
    if (!enableConsent.checked) return;
    enableBtn.disabled = true;
    try {
      const effectiveAfterMs = Date.now() + 5_000;
      const op = await session.submit({
        visibility: 'public',
        operationId: `finality-optin-${crypto.randomUUID().slice(0, 8)}`,
        updates: [{ topic: '$admission', input: { action: 'schedulePolicy', effectiveAfterMs, policy: { kind: 'signed-frontier', signer: selfKey } } }],
      });
      const mat = await op.materialized();
      status.textContent = mat.outcome === 'accepted' ? `History checks start at ${formatAbsolute(effectiveAfterMs)}; this device can now make edits final.` : `Couldn’t turn on history checks (${mat.rejectionCode ?? 'rejected'}).`;
      if (mat.outcome === 'accepted') toast('History checks are on');
      void renderSchedule();
    } catch (error) {
      status.textContent = `Couldn’t turn on history checks: ${error.message ?? String(error)}`;
    } finally {
      enableConsent.checked = false;
      enableBtn.disabled = true;
    }
  });

  button.addEventListener('click', async () => {
    if (!consent.checked) return;
    try {
      if (!/^(?:0|[1-9][0-9]*)$/.test(input.value) || !Number.isSafeInteger(Number(input.value))) throw Error('Pick a time first');
      button.disabled = true;
      const created = await session.admission.createCheckpoint({ throughMs: BigInt(input.value) });
      const payload = created.evidence.payload;
      status.textContent = `Created checkpoint through ${payload.closedThroughMs}. Each change now shows whether it is final or left out.`;
      toast('Those edits are final now');
      void renderSchedule();
    } catch (error) {
      status.textContent = `Couldn’t make those edits final: ${error.message ?? String(error)}. You can keep editing as usual.`;
    } finally {
      consent.checked = false;
      button.disabled = true;
    }
  });

  root.append(section);
  void renderSchedule();
  const off = session.onChange?.(() => { void renderSchedule(); }) ?? (() => {});
  return Object.freeze({ element: section, refresh: renderSchedule, destroy() { renderVersion++; off(); section.remove(); } });
}
