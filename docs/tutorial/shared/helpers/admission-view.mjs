/**
 * Optional author-time history admission UI over `$admission` (status, schedule opt-in, and checkpoint closure).
 * Default is `open`; opting in requires explicit consent because delayed offline work
 * first delivered behind a sealed frontier may be excluded.
 */
export function mountHistoryAdmission({ root, session }) {
  const section = document.createElement('section');
  const title = document.createElement('h2');
  const explanation = document.createElement('p');
  const scheduleSummary = document.createElement('p');
  title.textContent = 'Optional history admission';
  explanation.textContent = 'Open history accepts late offline work. Closing an author-time frontier can exclude work first received behind it.';
  scheduleSummary.dataset.finality = 'schedule';

  const scheduleBox = document.createElement('div');
  scheduleBox.hidden = true;
  const enableConsentLabel = document.createElement('label');
  const enableConsent = document.createElement('input');
  enableConsent.type = 'checkbox';
  enableConsentLabel.append(enableConsent, document.createTextNode(' I understand enabling signed-frontier finality allows closing past timestamps, which can exclude unseen offline edits.'));
  const enableBtn = document.createElement('button');
  enableBtn.type = 'button';
  enableBtn.textContent = 'Schedule signed-frontier finality for this device';
  enableBtn.disabled = true;
  enableBtn.dataset.finality = 'schedule-enable';
  enableConsent.addEventListener('change', () => { enableBtn.disabled = !enableConsent.checked; });
  scheduleBox.append(enableConsentLabel, enableBtn);

  // Explicit checkpoint closure form
  const label = document.createElement('label');
  const input = document.createElement('input');
  input.inputMode = 'numeric';
  input.value = String(Date.now());
  input.setAttribute('aria-label', 'Requested author-time closure in milliseconds');
  label.textContent = 'Requested closure (signed author time, milliseconds)';
  label.append(input);
  const consentLabel = document.createElement('label');
  const consent = document.createElement('input');
  consent.type = 'checkbox';
  consentLabel.append(consent, document.createTextNode(' I understand delayed offline work behind this frontier may be excluded.'));
  const button = document.createElement('button');
  button.type = 'button';
  button.textContent = 'Ask this browser to close the frontier';
  button.disabled = true;
  const status = document.createElement('p');
  status.setAttribute('role', 'status');

  input.dataset.finality = 'through';
  consent.dataset.finality = 'consent';
  button.dataset.finality = 'close';
  status.dataset.finality = 'status';
  consent.addEventListener('change', () => { button.disabled = !consent.checked; });

  const selfKey = session.identity.publicKey;
  let renderVersion = 0;
  async function renderSchedule() {
    const version = ++renderVersion;
    try {
      const [decision, roster] = await Promise.all([session.admission.status(), session.admission.roster()]);
      if (version !== renderVersion) return;
      const schedule = decision.schedule.map(({ effectiveAfterMs, policy }) =>
        effectiveAfterMs < 0 ? policy.kind : `${policy.kind} from ${effectiveAfterMs}`);
      scheduleSummary.textContent = `Schedule: ${schedule.join(' → ')} · closed frontier: ${decision.closedThroughMs ?? 'none'} · checkpoints: ${decision.verifiedEvidence.length}`;
      scheduleBox.hidden = !(roster.administrators ?? []).includes(selfKey) || decision.schedule.some(({ policy }) => policy.kind !== 'open');
    } catch (error) {
      if (version !== renderVersion) return;
      scheduleBox.hidden = true;
      scheduleSummary.textContent = `History admission unavailable: ${error.message ?? String(error)}`;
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
        updates: [{
          topic: '$admission',
          input: {
            action: 'schedulePolicy',
            effectiveAfterMs,
            policy: { kind: 'signed-frontier', signer: selfKey },
          },
        }],
      });
      const mat = await op.materialized();
      status.textContent = mat.outcome === 'accepted'
        ? `Scheduled signed-frontier finality for this device starting after ${effectiveAfterMs}.`
        : `Could not schedule finality: ${mat.rejectionCode ?? 'rejected'}.`;
      void renderSchedule();
    } catch (error) {
      status.textContent = `Could not schedule finality: ${error.message ?? String(error)}`;
    } finally {
      enableConsent.checked = false;
      enableBtn.disabled = true;
    }
  });

  button.addEventListener('click', async () => {
    if (!consent.checked) return;
    try {
      if (!/^(?:0|[1-9][0-9]*)$/.test(input.value) || !Number.isSafeInteger(Number(input.value))) throw Error('Enter a nonnegative safe-integer timestamp');
      button.disabled = true;
      const created = await session.admission.createCheckpoint({ throughMs: BigInt(input.value) });
      const payload = created.evidence.payload;
      status.textContent = `Created checkpoint through ${payload.closedThroughMs}. Inspect each operation for its finalized or excluded status.`;
      void renderSchedule();
    } catch (error) {
      status.textContent = `Could not close the frontier: ${error.message ?? String(error)}. Local authoring remains available.`;
    } finally {
      consent.checked = false;
      button.disabled = true;
    }
  });

  section.append(title, explanation, scheduleSummary, scheduleBox, label, consentLabel, button, status);
  root.append(section);
  void renderSchedule();
  const off = session.onChange(() => { void renderSchedule(); });
  return Object.freeze({ element: section, refresh: renderSchedule, destroy() { renderVersion++; off(); section.remove(); } });
}
