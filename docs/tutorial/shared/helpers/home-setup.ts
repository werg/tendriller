import type { PageSession } from '@tendriller/core/page-session';
import { accessFeedback } from './access-feedback.ts';
import type { PageConfiguration } from './boot-fetch.ts';

/**
 * The reservation of a Home page (`configuration.homeSetup`); `kind` is `organization` for a team's Home.
 */
export interface HomeReservation {
  format: 'tendriller-home-setup/v1';
  kind?: string;
  [key: string]: unknown;
}

/**
 * A device asking to join Home, or with `pageId` one of the account's pages.
 */
export interface DeviceRequest {
  publicKey: string;
  accountId?: string | null;
  pageId?: string | null;
  pageTitle?: string | null;
  accountRole?: string | null;
  throughHome?: boolean;
  role?: string | null;
}

/**
 * A Home page carries its reservation (`configuration.homeSetup`, `tendriller-home-setup/v1`).
 * Home governance is the page log's: roles, admission mode and approval scope, set on the log
 * after its first owner device opened it (no controller or threshold choice at setup).
 */
export function requireHomeSetup(configuration: PageConfiguration | null | undefined): HomeReservation {
  const setup = configuration?.homeSetup;
  if (!setup || setup.format !== 'tendriller-home-setup/v1') throw Object.assign(new Error('This page has no valid Home reservation. Open Personal Home from your signed-in account.'), { code: 'HOME_NATIVE_ROOT_REQUIRED' });
  return setup;
}

let deviceApprovalOpen = false;
const fingerprintOf = (key: string): string => (key.slice(0, 16).match(/.{4}/gu) ?? []).join(' ');

/**
 * Let a device that asked to join in, after the person compares its fingerprint: on Home's own log
 * (`admission.approve`) or, with `pageId`, on one of the account's pages, as that page's Home
 * keyring (`homePages.approve`). The device joins with its account's role on that log; on a page
 * that follows Home, a device of an account Home lists inherits (its role follows the list). Resolves
 * what the log answered (a proposal on a log under a quorum), or rejects when not approved.
 */
export async function approveHomeDevice(
  session: PageSession,
  request: DeviceRequest,
  { document: doc = globalThis.document }: { document?: Document } = {},
): Promise<{ proposed: unknown } | { approved: true }> {
  if (deviceApprovalOpen) throw new Error('Review the pending device request in Home first.');
  const { publicKey, accountId = null, pageId = null, pageTitle = null, accountRole = null, throughHome = false, role = undefined } = request ?? ({} as Partial<DeviceRequest>);
  if (!/^[0-9a-f]{3904}$/u.test(publicKey ?? '') || (pageId !== null && !/^[a-z2-7]{12}$/u.test(pageId)))
    throw new Error('Invalid device authorization request.');
  deviceApprovalOpen = true;
  let dialog: HTMLDialogElement | undefined;
  try {
    const title = pageTitle ? `Let this device open “${pageTitle}”?` : 'Let this device into your Home?';
    const shown = doc.createElement('dialog');
    dialog = shown;
    shown.setAttribute('aria-label', title);
    shown.style.cssText = 'max-width:34rem;width:calc(100% - 2rem);box-sizing:border-box;background:var(--ds-surface);color:var(--ds-ink);border:1px solid var(--ds-line);border-radius:16px;padding:1.35rem;box-shadow:0 20px 56px rgba(0,0,0,.22);overflow-wrap:anywhere';
    const heading = doc.createElement('h2');
    heading.textContent = title;
    heading.style.margin = '0 0 .5rem';
    const explanation = doc.createElement('p');
    // On a page that follows Home a listed account inherits its role from Home's list (and loses
    // it when Home removes the account); an account nothing on the page names joins as a writer
    const joins = throughHome ? " with the role your Home's list gives this account (it follows the list)"
      : accountRole ? ` with the ${accountRole} role this account has`
        : pageId && role === null ? ". It is not on your Home's list: it joins as a writer" : '';
    explanation.textContent = `${accountId ? `${accountId} signed in on a new device` : 'A device'} and asks to join${joins}. Approve only a device you recognize: the code below must match the one it shows.`;
    explanation.style.margin = '0 0 .6rem';
    const code = doc.createElement('p');
    code.textContent = fingerprintOf(publicKey); // the test above refuses a missing key
    code.setAttribute('aria-label', 'Device code');
    code.style.cssText = 'margin:0 0 .75rem;font-size:1.15rem;letter-spacing:.06em;font-family:monospace';
    const status = doc.createElement('p'); status.setAttribute('role', 'status'); status.style.cssText = 'margin:.65rem 0;font-size:.88rem';
    const actions = doc.createElement('div');
    actions.style.cssText = 'display:flex;gap:.55rem;flex-wrap:wrap;justify-content:flex-end;margin-top:.85rem';
    const reject = doc.createElement('button'); reject.type = 'button'; reject.className = 'ds-btn secondary'; reject.textContent = 'Not now';
    const approve = doc.createElement('button'); approve.type = 'button'; approve.className = 'ds-btn'; approve.textContent = 'Let this device in';
    actions.append(reject, approve);
    shown.append(heading, explanation, code, status, actions);
    doc.body.append(shown); shown.showModal();
    return await new Promise<{ proposed: unknown } | { approved: true }>((resolve, rejectPromise) => {
      let settled = false;
      const finish = (error: Error | null, value: { proposed: unknown } | { approved: true }): void => {
        if (settled) return;
        settled = true;
        session.signal?.removeEventListener('abort', cancel);
        error ? rejectPromise(error) : resolve(value);
      };
      const cancel = (): void => finish(new Error('Device authorization was not approved.'), { approved: true });
      reject.addEventListener('click', cancel);
      shown.addEventListener('cancel', event => { event.preventDefault(); cancel(); });
      session.signal?.addEventListener('abort', cancel, { once: true });
      approve.addEventListener('click', async () => {
        approve.disabled = true;
        try {
          const answer = (pageId ? await session.extensions.call('homePages.approve', [pageId, publicKey]) : await session.extensions.call('admission.approve', [publicKey])) as { proposed?: unknown } | true | null | undefined;
          finish(null, typeof answer === 'object' && answer?.proposed ? { proposed: answer.proposed } : { approved: true });
        } catch (error) { status.textContent = accessFeedback(error); approve.disabled = false; }
      });
    });
  } finally { dialog?.remove(); deviceApprovalOpen = false; }
}
