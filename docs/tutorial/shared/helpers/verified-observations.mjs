// Verified results from other pages, and this page's own results for others to verify.
//
//   import { mountObservation, downloadObservation, verifierUrl } from '@tendriller/kit/helpers/verified-observations';
//   // Receiving: show another page's tally with this device's verdict
//   await session.observations.connect({ name: 'poll', source: '<poll log id>', page: 'https://<poll page>/', topic: 'ballots', query: { kind: 'tally' } });
//   mountObservation(document.querySelector('#poll'), session, 'poll', { render: tally => `${tally.yes ?? 0} yes, ${tally.no ?? 0} no` });
//   // Sharing: a packet anyone can verify (the static verifier at `<service>/verify/`)
//   await downloadObservation(session, 'tally');
//
// Every verdict is this device's own: the page's Worker verified the packet here (Chronolog's
// replay of the signed facts, the members' attestations against the quorum the source declares, or
// the pinned sequence verifier for a proof). The page's log service,
// the source's service and the host compute nothing on anyone's behalf (session/log-observations.mjs).

/** @typedef {import('@tendriller/core/page-session').PageSession} PageSession */
/** @typedef {NonNullable<PageSession['observations']>} PageObservations */
/** A connection's state on this device (`session.observations.get`). @typedef {Awaited<ReturnType<PageObservations['get']>>} ObservationState */
/** A page session serves its observations; one without has nothing here. */
const observationsOf = (/** @type {PageSession} */ session) => /** @type {PageObservations} */ (session.observations);

/** How this device verified a result: by proof, by replay, or members' attestations (which it checked, but did not re-run). */
function verifiedBy(/** @type {NonNullable<ObservationState>} */ state) {
  return state.evidence === 'page-proof' ? 'Verified by proof'
    : state.evidence === 'attested' ? `Attested by ${state.consent?.quorum ?? 'a quorum of'} member${state.consent?.quorum === 1 ? '' : 's'}`
      : state.evidence === 'replay' ? 'Verified by replay' : 'Verified';
}

/**
 * The words for a connection's state.
 * @param {ObservationState | null | undefined} state
 */
export function observationStatusLabel(state) {
  switch (state?.status) {
    case 'verified': return verifiedBy(state);
    case 'behind': return `${verifiedBy(state)}, but older than what this device has seen`;
    case 'incomparable': return `${verifiedBy(state)}, but covers different facts than others seen`;
    case 'conflict': return 'Conflicting results: do not rely on this';
    case 'pending': return state.rejected?.length ? 'Delivery refused: it did not verify' : 'Waiting for a verified result';
    default: return 'Unavailable';
  }
}

/**
 * Call `listener(state)` with a connection's state now and whenever this device's evidence
 * changes (a follower took a delivery, a packet was received). Returns `stop()`.
 * @param {PageSession} session
 * @param {string} name
 * @param {(state: ObservationState) => unknown} listener
 * @param {{ onError?: (error: unknown) => unknown }} [options]
 * @returns {() => void}
 */
export function watchObservation(session, name, listener, { onError = () => {} } = {}) {
  let stopped = false, again = false;
  /** @type {Promise<void> | null} */
  let running = null;
  const refresh = () => {
    if (stopped) return;
    if (running) { again = true; return; }
    running = observationsOf(session).get(name).then(state => { if (!stopped) listener(state); }, (/** @type {unknown} */ error) => { if (!stopped) onError(error); })
      .finally(() => { running = null; if (again) { again = false; refresh(); } });
  };
  const stop = observationsOf(session).onChange(refresh);
  refresh();
  return () => { stopped = true; stop?.(); };
}

/**
 * Render a connection into `element`: a status badge, the result (`render(value)` gives text or a
 * node; JSON by default), how many signed facts it covers, and a "Check again" button that polls
 * the source page now. Returns `stop()`.
 * @param {HTMLElement} element
 * @param {PageSession} session
 * @param {string} name
 * @param {{ render?: (value: any) => unknown, title?: string | null }} [options] `any`: the exported query's own result.
 * @returns {() => void}
 */
export function mountObservation(element, session, name, { render = value => JSON.stringify(value), title = null } = {}) {
  const doc = element.ownerDocument ?? globalThis.document;
  /**
   * @template {keyof HTMLElementTagNameMap} K
   * @param {K} tag
   * @param {string} [className]
   * @param {string} [text]
   */
  const make = (tag, className, text) => { const node = doc.createElement(tag); if (className) node.className = className; if (text !== undefined) node.textContent = text; return node; };
  element.classList?.add('tendril-observation');
  const show = (/** @type {NonNullable<ObservationState>} */ state) => {
    element.replaceChildren();
    element.dataset.status = state.status;
    if (title) element.append(make('strong', 'tendril-observation-title', title));
    element.append(make('span', `tendril-observation-status ${state.status}`, observationStatusLabel(state)));
    if (state.result?.present) {
      const rendered = render(state.result.value);
      const body = make('div', 'tendril-observation-result');
      if (rendered !== null && typeof rendered === 'object' && 'nodeType' in rendered) body.append(/** @type {Node} */ (rendered)); else body.textContent = String(rendered);
      element.append(body);
    } else if (state.result && !state.result.present) element.append(make('div', 'tendril-observation-result', 'Nothing there yet'));
    if (state.coverage) {
      const detail = make('small', 'tendril-observation-coverage', `Covers ${state.coverage.count} signed fact${state.coverage.count === 1 ? '' : 's'} of ${state.source.slice(0, 8)}…`);
      if (state.certificate) detail.title = state.certificate;
      element.append(detail);
    }
    const check = make('button', 'tendril-observation-check', 'Check again');
    check.type = 'button';
    check.addEventListener('click', () => { check.disabled = true; void observationsOf(session).follow(name).catch(() => {}).finally(() => { check.disabled = false; }); });
    element.append(check);
  };
  return watchObservation(session, name, state => show(/** @type {NonNullable<ObservationState>} */ (state)), { onError: error => { element.dataset.status = 'error'; element.textContent = /** @type {{ message?: string } | null | undefined} */ (error)?.message ?? 'Unavailable'; } });
}

/**
 * A packet of export `name` as text (`chronolog-page-observation-packet/v1`), with its certificate id and result.
 * @param {PageSession} session
 * @param {string} name
 * @param {Parameters<PageObservations['share']>[1]} [options]
 */
export async function shareObservation(session, name, options = {}) {
  return observationsOf(session).share(name, options);
}

/**
 * Download export `name`'s packet as `<name>.observation.json` for anyone to verify. `evidence`
 * (`'replay'`, `'proof'` or `'attested'`) names the kind; by default the export's own (a proof for a
 * proved export).
 * @param {PageSession} session
 * @param {string} name
 * @param {{ filename?: string, evidence?: NonNullable<Parameters<PageObservations['share']>[1]>['evidence'] }} [options]
 */
export async function downloadObservation(session, name, { filename = `${name}.observation.json`, evidence } = {}) {
  const shared = await observationsOf(session).share(name, evidence === undefined ? {} : { evidence });
  const doc = globalThis.document;
  const url = URL.createObjectURL(new Blob([shared.packet], { type: 'application/json' }));
  try {
    const link = doc.createElement('a');
    link.href = url; link.download = filename;
    doc.body.append(link); link.click(); link.remove();
  } finally { setTimeout(() => URL.revokeObjectURL(url), 10_000); }
  return shared;
}

/**
 * The static outsider verifier on the Tendriller service (`<service>/verify/`). It runs in the
 * visitor's browser: nothing is sent to the service. `configuration.serviceOrigin` names the service.
 * @param {string | { readonly serviceOrigin?: string } | null | undefined} configuration
 */
export function verifierUrl(configuration) {
  const origin = typeof configuration === 'string' ? configuration : configuration?.serviceOrigin;
  if (typeof origin !== 'string' || !origin) return null;
  return new URL('/verify/', origin).href;
}
