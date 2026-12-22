/**
 * UI eligibility follows local signing/storage prerequisites, never peers, views or finality.
 *
 * @typedef {object} SubmissionFacts
 * @property {boolean} attached
 * @property {boolean} keyReady
 * @property {boolean} waitingForKeys This device waits for a page key: what it saves stays here until the key comes.
 * @property {boolean} storageReady
 * @property {boolean} working
 * @property {{ readonly operationId: string } | null} pending
 * @property {string} selected The operation id the person picked, or ''.
 * @property {{ readonly stored?: unknown, readonly excluded?: unknown, readonly materialized?: unknown } | null} observed Its inspection.
 * @property {string | null} admissionPhase
 * @property {boolean} readOnly
 *
 * @typedef {Readonly<SubmissionFacts & { available: boolean, canSubmit: boolean, canInspect: boolean, canRetry: boolean, message: string }>} SubmissionSnapshot
 * @param {(snapshot: SubmissionSnapshot) => unknown} [onChange]
 */
export function createSubmissionState(onChange = () => {}) {
  /** @type {SubmissionFacts} */
  let state = { attached: false, keyReady: false, waitingForKeys: false, storageReady: false, working: false, pending: null, selected: '', observed: null, admissionPhase: null, readOnly: false };
  /** @returns {SubmissionSnapshot} */
  const snapshot = () => {
    const permitted = !state.readOnly && (!state.admissionPhase || state.admissionPhase === 'admitted');
    const available = state.attached && state.keyReady && state.storageReady && permitted;
    const keyMessage = state.admissionPhase === 'checking' ? 'Checking this device’s access. You can keep typing.'
      : state.admissionPhase === 'removed' ? 'This browser was removed from the page, so it can’t make changes. Its copy and keys are deleted here once the removal is confirmed.'
      : state.admissionPhase === 'waiting-approval' ? 'This browser is waiting for an administrator to approve it. Your draft is kept; see Devices & access.'
      : state.readOnly ? 'You can read this page but not change it. Ask an administrator for edit access.'
      : 'This device is waiting to be admitted to the page. Your draft is kept; see Devices & access to let it in.';
    return Object.freeze({ ...state, available, canSubmit: available && !state.working,
      canInspect: state.attached && !state.working && Boolean(state.selected),
      canRetry: available && !state.working && Boolean(state.selected) && Boolean(state.observed?.stored || state.pending?.operationId === state.selected) && !state.observed?.excluded,
      message: !state.attached ? 'Opening your copy on this device… You can keep typing.'
        : (!state.keyReady || !permitted) ? keyMessage
        : !state.storageReady ? 'Local storage is unavailable, so nothing was saved yet. Your draft is still here.'
        : state.working ? 'Saving on this device…'
        : state.waitingForKeys ? 'You’re in. This browser is waiting for the latest page key from another device: what you save stays on this device and is sent once the key arrives.'
        : 'Save is available, including offline. Results can still shift if an earlier edit from another device arrives.',
    });
  };
  const update = (/** @type {Partial<SubmissionFacts>} */ patch) => { state = { ...state, ...patch }; onChange(snapshot()); };
  return { get snapshot() { return snapshot(); }, update,
    application(/** @type {{ readonly canAuthor?: boolean, readonly awaitingKeys?: boolean, readonly phase?: string }} */ status) { update({ keyReady: status.canAuthor === true, waitingForKeys: status.awaitingKeys === true, storageReady: status.phase !== 'closed' }); },
    admission(/** @type {{ readonly phase?: string, readonly members?: readonly { readonly self?: boolean, readonly reader?: boolean, readonly writer?: boolean }[] } | null | undefined} */ admissionState) {
      const phase = admissionState?.phase ?? null;
      const self = admissionState?.members?.find(member => member.self);
      update({ admissionPhase: phase, readOnly: phase === 'admitted' && self?.writer === false });
    },
    begin(kind = 'submit') {
      if (!snapshot()[kind === 'retry' ? 'canRetry' : 'canSubmit']) throw Error(snapshot().message);
      update({ working: true }); return () => update({ working: false });
    },
    failure(/** @type {{ readonly message?: string }} */ error, /** @type {{ readonly operationId: string } | null | undefined} */ original = undefined) { return `${String(error.message ?? error).replace(/\.$/, '')}. ${original ? `Your change is kept as ${original.operationId}: send it again from Needs attention; it won’t be duplicated.` : 'No durable acknowledgment was received; keep your draft and inspect the original operation before retrying.'}`; },
  };
}
