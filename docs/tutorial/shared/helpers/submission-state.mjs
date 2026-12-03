/** UI eligibility follows local signing/storage prerequisites, never peers, views or finality. */
export function createSubmissionState(onChange = () => {}) {
  let state = { attached: false, keyReady: false, storageReady: false, working: false, pending: null, selected: '', observed: null, admissionPhase: null, readOnly: false };
  const snapshot = () => {
    const waitingKeys = state.admissionPhase === 'waiting-keys';
    const accessUnavailable = state.admissionPhase === 'access-unavailable';
    const available = state.attached && state.keyReady && state.storageReady && !waitingKeys && !accessUnavailable && state.admissionPhase !== 'removed';
    const keyMessage = state.admissionPhase === 'removed' ? 'This browser was removed from the page, so it can’t make changes. Its copy and keys are deleted here once the removal is confirmed.'
      : accessUnavailable ? 'This browser’s access is unavailable. Your draft is kept.'
      : state.admissionPhase === 'waiting-approval' ? 'This browser is waiting for an administrator to approve it. Your draft is kept; see Devices & access.'
      : waitingKeys ? 'You’re in. This browser is waiting for the latest page key from another device; your draft is kept.'
      : state.readOnly ? 'You can read this page but not change it. Ask an administrator for edit access.'
      : 'This device is waiting to be admitted to the page. Your draft is kept; see Devices & access to let it in.';
    return Object.freeze({ ...state, available, canSubmit: available && !state.working,
      canInspect: state.attached && !state.working && Boolean(state.selected),
      canRetry: available && !state.working && Boolean(state.selected) && Boolean(state.observed?.stored || state.pending?.operationId === state.selected) && !state.observed?.excluded,
      message: !state.attached ? 'Opening your copy on this device… You can keep typing.'
        : (!state.keyReady || waitingKeys || accessUnavailable || state.admissionPhase === 'removed') ? keyMessage
        : !state.storageReady ? 'Local storage is unavailable, so nothing was saved yet. Your draft is still here.'
        : state.working ? 'Saving on this device…'
        : 'Save is available, including offline. Results can still shift if an earlier edit from another device arrives.',
    });
  };
  const update = patch => { state = { ...state, ...patch }; onChange(snapshot()); };
  return { get snapshot() { return snapshot(); }, update,
    application(status) { update({ keyReady: status.canAuthor === true && status.phase !== 'awaiting-keys', storageReady: status.phase !== 'closed' }); },
    admission(admissionState) {
      const phase = admissionState?.phase ?? null;
      const self = admissionState?.members?.find(member => member.self);
      update({ admissionPhase: phase, readOnly: phase === 'admitted' && self?.writer === false });
    },
    begin(kind = 'submit') {
      if (!snapshot()[kind === 'retry' ? 'canRetry' : 'canSubmit']) throw Error(snapshot().message);
      update({ working: true }); return () => update({ working: false });
    },
    failure(error, original) { return `${String(error.message ?? error).replace(/\.$/, '')}. ${original ? `Your change is kept as ${original.operationId}: send it again from Needs attention; it won’t be duplicated.` : 'No durable acknowledgment was received; keep your draft and inspect the original operation before retrying.'}`; },
  };
}
