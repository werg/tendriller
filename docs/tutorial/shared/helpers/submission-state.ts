/**
 * UI eligibility follows local signing/storage prerequisites, never peers, views or finality.
 */
import { visitsPage } from '../connection.ts';

export interface SubmissionFacts {
  attached: boolean;
  keyReady: boolean;
  /** This device has waited a while for a page key: what it saves stays here until the key comes. */
  keysLate: boolean;
  storageReady: boolean;
  working: boolean;
  pending: { readonly operationId: string } | null;
  /** The operation id the person picked, or ''. */
  selected: string;
  /** Its inspection. */
  observed: { readonly stored?: unknown; readonly excluded?: unknown; readonly materialized?: unknown } | null;
  admissionPhase: string | null;
  readOnly: boolean;
}

export type SubmissionSnapshot = Readonly<SubmissionFacts & {
  available: boolean;
  canSubmit: boolean;
  canInspect: boolean;
  canRetry: boolean;
  message: string;
}>;

export interface SubmissionApplicationStatus {
  readonly canAuthor?: boolean;
  readonly phase?: string;
}

export interface SubmissionAdmissionState {
  readonly phase?: string;
  readonly access?: string;
  readonly keysLate?: boolean;
  readonly members?: readonly { readonly self?: boolean; readonly reader?: boolean; readonly writer?: boolean }[];
}

export function createSubmissionState(onChange: (snapshot: SubmissionSnapshot) => unknown = () => {}) {
  let state: SubmissionFacts = {
    attached: false,
    keyReady: false,
    keysLate: false,
    storageReady: false,
    working: false,
    pending: null,
    selected: '',
    observed: null,
    admissionPhase: null,
    readOnly: false,
  };

  const snapshot = (): SubmissionSnapshot => {
    const visiting = state.admissionPhase === 'visiting';
    const readOnly = state.readOnly || (visiting && !state.keyReady);
    const permitted = !readOnly && (!state.admissionPhase || state.admissionPhase === 'admitted' || visiting);
    const available = state.attached && state.keyReady && state.storageReady && permitted;
    const keyMessage = state.admissionPhase === 'checking' ? 'Checking this device’s access. You can keep typing.'
      : state.admissionPhase === 'removed' ? 'This browser was removed from the page, so it can’t make changes. Its copy and keys are deleted here once the removal is confirmed.'
      : state.admissionPhase === 'waiting-approval' ? 'This browser is waiting for approval. Your draft is kept; see Devices & access.'
      : readOnly ? 'You can read this page but not change it. Ask an administrator for edit access.'
      : 'This device is waiting to be admitted to the page. Your draft is kept; see Devices & access to let it in.';
    return Object.freeze({
      ...state,
      readOnly,
      available,
      canSubmit: available && !state.working,
      canInspect: state.attached && !state.working && Boolean(state.selected),
      canRetry: available && !state.working && Boolean(state.selected) && Boolean(state.observed?.stored || state.pending?.operationId === state.selected) && !state.observed?.excluded,
      message: !state.attached ? 'Opening your copy on this device… You can keep typing.'
        : (!state.keyReady || !permitted) ? keyMessage
        : !state.storageReady ? 'Local storage is unavailable, so nothing was saved yet. Your draft is still here.'
        : state.working ? 'Saving on this device…'
        : state.keysLate ? 'You’re in. This browser is waiting for the latest page key from another device: what you save stays on this device and is sent once the key arrives.'
        : 'Save is available, including offline. Results can still shift if an earlier edit from another device arrives.',
    });
  };

  const update = (patch: Partial<SubmissionFacts>): void => {
    state = { ...state, ...patch };
    onChange(snapshot());
  };

  return {
    get snapshot(): SubmissionSnapshot { return snapshot(); },
    update,
    application(status: SubmissionApplicationStatus): void {
      update({ keyReady: status.canAuthor === true, storageReady: status.phase !== 'closed' });
    },
    admission(admissionState: SubmissionAdmissionState | null | undefined): void {
      const phase = visitsPage(admissionState) ? 'visiting' : admissionState?.phase ?? null;
      const self = admissionState?.members?.find(member => member.self);
      update({ admissionPhase: phase, keysLate: admissionState?.keysLate === true, readOnly: phase === 'admitted' && self?.writer === false });
    },
    begin(kind: 'submit' | 'retry' = 'submit'): () => void {
      if (!snapshot()[kind === 'retry' ? 'canRetry' : 'canSubmit']) throw Error(snapshot().message);
      update({ working: true });
      return () => update({ working: false });
    },
    failure(error: { readonly message?: string }, original: { readonly operationId: string } | null | undefined = undefined): string {
      return `${String(error.message ?? error).replace(/\.$/, '')}. ${original ? `Your change is kept as ${original.operationId}: send it again from Needs attention; it won’t be duplicated.` : 'No durable acknowledgment was received; keep your draft and inspect the original operation before retrying.'}`;
    },
  };
}
