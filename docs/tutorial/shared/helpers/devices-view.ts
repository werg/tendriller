import { observeAdmission } from '../connection.ts';
import { accessFeedback, inviteLinkHint } from './access-feedback.ts';
import { confirmationsText, waitingApprovalWords } from './approval-words.ts';
// Devices and access: one reactive view over the owner's admission state. It renders
// the newcomer's waiting state, every admitted device and agent from signed page
// state with an Administrator badge, "New device signed in" and passkey notices, pending sign-ins
// with Approve, Remove device, who can open the page (admission.access), the paranoid-mode switch, the rights the owner's own
// signed-in devices join with (administrator by default), invites and passkey unlock (helpers/passkey.ts: a
// passkey lets the owner's new devices open the page with no other device online). All actions run in the owner
// (its signer and keys); this page only calls them and re-renders the next coherent state.
import { passkeyButton, passkeyScope, passkeySupported } from './passkey.ts';
import type { PasskeyButton } from './passkey.ts';
import { mountNameLine } from './name-line.ts';
import { mountAgentAsks } from './agent-asks-view.ts';
import { pageHome, requestHomeUnlock } from '@tendriller/core/home-link';
import type { HomeLinkSession, HomeRequest } from '@tendriller/core/home-link';
import type { AdmissionState, MadeGrant, MadeInvite } from '@tendriller/core/log-admission';
import type { PageSession } from '@tendriller/core/page-session';
import { adoptDesign, icon, avatar, toast, copyButton, badge } from '../ui/design.ts';
import { useStyle } from '../ui/foundation.ts';

type AdmittedMember = AdmissionState['members'][number];
type Notice = AdmissionState['notices'][number];
type OwnNotice = Extract<Notice, { devices: unknown }>;
type Departure = AdmissionState['departures'][number];
/** A device that asks to come in. */
type PendingRequest = AdmissionState['pending'][number];
/** What the view's owner calls answer, as far as it reads them. */
type CallAnswer = Partial<AdmissionState> & {
  state?: AdmissionState;
  note?: unknown;
  proposed?: unknown;
  pendingRotations?: unknown[];
  pendingAccess?: unknown[];
  awaitsOwner?: true;
  fragment?: string;
  link?: string;
  carriesKeys?: boolean;
};

interface KnownCode {
  readonly publicKey: string;
  readonly made: AdmissionState['keyrings'][number]['made'];
}

interface ElementOptions {
  dataset?: Record<string, string>;
  ariaLabel?: string;
  [key: string]: unknown;
}

const short = (key: string): string => `${key.slice(0, 8)}…${key.slice(-4)}`;
const roleOf = (member: AdmittedMember): string => member.administrator ? 'Administrator' : member.writer ? 'Can edit' : 'Can read';
const removedElsewhere = (error: unknown): boolean => (error as { code?: unknown } | null | undefined)?.code === 'AUTHORITY_DEVICE_RETURNED';
const isKeyring = (member: AdmittedMember): boolean => member.subject === 'keyring';
const HOME_URL_STORAGE_KEY = 'tendril:home-url';
const PASSKEY_PITCH = 'With a passkey, your new devices open this page instantly.';
const PASSKEY_ERRORS: Readonly<Record<string, string>> = {
  prf_unsupported: 'This passkey or browser can’t open pages. Your new devices keep waiting for your agent or another device instead.',
  cancelled: 'The passkey prompt was closed. Try again when you are ready.',
  failed: 'The passkey did not work this time. Try again.',
};
const grantRole = (grant: AdmissionState['ownerGrant'] | undefined): string => grant?.administrator ? 'admin' : grant?.writer ? 'writer' : 'reader';
const ROLE_WORDS: Readonly<Record<string, string>> = { administrator: 'as an administrator', writer: 'able to edit', reader: 'able to read' };

/** The waiting banner: phase copy, plus the fingerprint to compare. */
function waitingText(value: AdmissionState): string {
  // Nobody has to let a visitor into an open page
  if (value.phase === 'waiting-admission' && value.access !== 'private') return '';
  const approval = value.phase === 'waiting-approval' ? waitingApprovalWords(value.approval, { code: value.homeRecoveryEnabled }) : null;
  const base = value.phase === 'admitted' && value.keysLate
    ? `${WAITING['waiting-keys']}${value.passkeyUnlock ? ` ${PASSKEY_PITCH}` : ''}`
    : approval ? `${approval.title}. ${approval.detail}`
      : WAITING[value.phase] ?? '';
  return base && (value.phase === 'waiting-admission' || value.phase === 'waiting-approval') && value.fingerprint
    ? `${base} Device fingerprint: ${value.fingerprint}.` : base;
}

const WAITING: Readonly<Record<string, string>> = {
  'waiting-admission': `Waiting for one of your devices or your agent to come online to let this browser in. Keep this page open; it retries automatically. ${PASSKEY_PITCH}`,
  'waiting-keys': 'Admitted. Waiting for a device or agent that holds the page keys to send them to this browser.',
  removed: 'This browser was removed from the page. New changes are no longer shared with it, and its local copy and keys are deleted from this device once the removal is confirmed.',
};

const REASONS: Readonly<Record<string, string>> = {
  paranoid_mode: 'Needs approval (paranoid mode)',
  not_on_home_list: 'Not on your Home’s list — approve to let them in as a writer',
};

const WAY_TEXT: Readonly<Record<string, string>> = {
  account: 'signed in with your account',
  recovery: 'came in with your recovery code',
  home: 'came in through your Home',
  passkey: 'came in with a passkey',
  invite: 'came in by an invite link',
  central: 'was let in with the key kept by the service',
  contacts: 'came back through your trusted contacts',
};

const ACCESS_TOASTS: Readonly<Record<string, string>> = {
  private: 'Only people you invite can open the page',
  read: 'Anyone can read this page',
  write: 'Anyone can read; signed-in people can edit',
  'write-anonymous': 'Anyone can read and edit this page',
};

const codeId = (code: { readonly publicKey: string }): string => `recovery-code:${code.publicKey}`;
const endedCodeId = (code: { readonly publicKey: string }): string => `recovery-code-ended:${code.publicKey}`;
/** "on 3 December 2026 on Mac": when and where a recovery code was made. */
const madeText = (made: AdmissionState['keyrings'][number]['made'] | undefined): string => (!made ? 'on this page'
  : `on ${new Date(made.atMs).toLocaleString([], { dateStyle: 'medium', timeStyle: 'short' })} ${made.device ? `on ${made.device}` : 'on a device that was removed'}`);

const element = <K extends keyof HTMLElementTagNameMap>(
  tag: K,
  { dataset, ariaLabel, ...props }: ElementOptions = {},
  ...children: (Node | string | false | null | undefined)[]
): HTMLElementTagNameMap[K] => {
  const node = Object.assign(document.createElement(tag), props);
  for (const [key, value] of Object.entries(dataset ?? {})) node.dataset[key] = value;
  if (ariaLabel) node.setAttribute('aria-label', ariaLabel);
  node.append(...children.filter((child): child is string | Node => child !== null && child !== undefined && child !== false));
  return node;
};

const adminBadge = () => {
  const node = badge('Admin', 'info', { dot: false });
  node.classList.add('admin-badge');
  node.title = 'Administrator: can approve and remove devices and change access settings';
  return node;
};

// Device linking always uses the same gesture: the computer shows a code, the phone's own
// camera app opens it. A waiting computer shows an "admit me" link (a member phone opening it
// lets this exact key in); a member device shows a single-use invite (a new phone opening it
// joins). The user never has to know which of the two is new.
const phoneLike = (): boolean => { try { return matchMedia('(pointer: coarse)').matches && Math.min(screen.width, screen.height) < 820; } catch { return false; } };
const checkCode = (key: string): string => key.slice(-4).toUpperCase();
const sha256Hex = async (text: string): Promise<string> => {
  const bytes = new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(text)));
  return Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('');
};
// ML-DSA-65 public keys (3904 hex chars) exceed the 271-byte QR limit; hash them into a compact
// `sha256:<64-hex>` token so the phone-admit QR code still fits and binds the full key.
const admitTokenFor = async (publicKey: string): Promise<string> => (publicKey.length > 128 && globalThis.crypto?.subtle
  ? `sha256:${await sha256Hex(publicKey)}` : publicKey);
const matchesAdmitToken = async (candidateKey: unknown, token: string): Promise<boolean> => {
  if (typeof candidateKey !== 'string') return false;
  if (candidateKey === token) return true;
  return token.startsWith('sha256:') && globalThis.crypto?.subtle
    ? await sha256Hex(candidateKey) === token.slice(7) : false;
};
const LINK_MINUTES = 15;
// A same-account device is usually let in automatically within a few seconds when one of the
// owner's devices is online; the code only appears when that did not happen.
const LINK_GRACE_MS = 4000;
const qrBlock = (text: string, label: string): { node: HTMLDivElement; hasQr: boolean } => {
  // The encoder holds at most 271 bytes; a longer page URL falls back to a copyable plain link.
  let svg: string | null = null;
  try {
    svg = (globalThis as unknown as {
      tendril?: { qrSvg?: (text: string, options: { sizePx: number; label: string }) => string | null | undefined };
    }).tendril?.qrSvg?.(text, { sizePx: 208, label }) ?? null;
  } catch { svg = null; }
  if (!svg) {
    const row = element('div', { className: 'device-link-fallback' },
      element('a', { href: text, textContent: 'Open this link on your phone' }),
      copyButton(() => text, { label: 'Copy link' }));
    return { node: row, hasQr: false };
  }
  const box = element('div', { className: 'device-link-qr' });
  box.innerHTML = svg;
  return { node: box, hasQr: true };
};
const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

const button = (
  text: string,
  onClick: (event: MouseEvent) => unknown,
  {
    className = 'ds-btn secondary sm',
    iconName,
    ...props
  }: { className?: string; iconName?: string; dataset?: Record<string, string>; [key: string]: unknown } = {},
): HTMLButtonElement => {
  const node = element('button', { type: 'button', className, ...props }, iconName ? icon(iconName) : null, text);
  node.addEventListener('click', (event) => onClick(event ?? ({ currentTarget: node } as unknown as MouseEvent)));
  return node;
};

/** Ask in place, next to the button that asked (never a browser dialog). The confirm button carries `data-action="confirm-<action>"`. */
function ask(
  trigger: HTMLElement,
  {
    message,
    yes = 'Remove',
    no = 'Keep',
    action = 'confirm',
    tone = 'danger',
  }: { message: string; yes?: string; no?: string; action?: string; tone?: string },
): Promise<boolean> {
  return new Promise((resolve) => {
    const ok = button(yes, () => done(true), { className: `ds-btn sm${tone === 'danger' ? ' danger' : ''}`, dataset: { action: `confirm-${action}` } });
    const cancel = button(no, () => done(false), { dataset: { action: `cancel-${action}` } });
    const box = element('span', { className: `ds-confirm${tone === 'danger' ? '' : ' neutral'}`, role: 'group', ariaLabel: message }, element('span', { textContent: message }), ok, cancel);
    const done = (result: boolean) => { box.remove(); trigger.hidden = false; trigger.focus(); resolve(result); };
    box.addEventListener('keydown', (event) => { if (event.key === 'Escape') { event.stopPropagation(); done(false); } });
    trigger.hidden = true;
    trigger.after(box);
    cancel.focus();
  });
}

/** A segmented choice (radio buttons) styled like the design system's. */
function segmented(
  name: string,
  options: readonly (readonly [string, string])[],
  value: string,
  label: string,
): HTMLDivElement & { value: string } {
  const group = element('div', { className: 'ds-seg', role: 'radiogroup', ariaLabel: label });
  for (const [v, text] of options) group.append(element('label', {}, element('input', { type: 'radio', name, value: v, checked: v === value }), text));
  // Defined, not assigned: Object.assign would copy what the getter returns now
  return Object.defineProperty(group, 'value', {
    configurable: true,
    get: () => group.querySelector<HTMLInputElement>('input:checked')?.value ?? value,
    set: (v: string) => { const input = group.querySelector<HTMLInputElement>(`input[value="${v}"]`); if (input) input.checked = true; },
  }) as unknown as HTMLDivElement & { value: string };
}

const STYLE = `
.dv [hidden],.dv[hidden]{display:none!important}
.dv,.dv *{box-sizing:border-box}
.dv{display:grid;gap:1.1rem;min-width:0;color:var(--ds-ink)}
.dv a{color:var(--ds-accent-ink,var(--ds-accent));text-underline-offset:3px}
.dv .dv-h{position:absolute;width:1px;height:1px;overflow:hidden;clip-path:inset(50%);white-space:nowrap}
.dv h3{margin:0;font-size:.95rem;font-weight:650;letter-spacing:-.01em;color:var(--ds-ink);display:flex;align-items:center;gap:.4rem}
.dv section{display:grid;gap:.6rem;min-width:0}
.dv .admission-banner{margin:0;padding:.8rem 1rem;border-radius:14px;border:1px solid color-mix(in srgb,var(--ds-warn) 40%,var(--ds-line));background:color-mix(in srgb,var(--ds-warn) 9%,var(--ds-surface));color:var(--ds-ink);display:grid;gap:.5rem}
.dv .admission-banner .row{display:flex;gap:.45rem;flex-wrap:wrap;align-items:center}
.dv .card{padding:1rem 1.1rem;border-radius:16px;border:1px solid var(--ds-line);background:var(--ds-surface);color:var(--ds-ink);display:grid;gap:.6rem;justify-items:start}
.dv .card p{margin:0}
.dv .card-head{display:flex;gap:.75rem;align-items:center}
.dv .card-head .bubble{display:grid;place-items:center;width:2.5rem;height:2.5rem;border-radius:12px;background:color-mix(in srgb,var(--ds-accent) 12%,var(--ds-surface));color:var(--ds-accent-ink);flex:none}
.dv .card-head .bubble .ds-icon{width:1.3rem;height:1.3rem}
.dv .card-head b{display:block;color:var(--ds-ink)}.dv .card-head span{color:var(--ds-muted);font-size:.88rem}
.dv .device-link:empty,.dv .passkey-unlock:empty,.dv .home-unlock:empty{display:none}
.dv .device-link-fallback{display:flex;gap:.6rem;align-items:center;flex-wrap:wrap}
.dv .home-unlock .row{display:flex;gap:.45rem;align-items:center;flex-wrap:wrap;width:100%}
.dv .home-unlock .row input{flex:1 1 13rem;min-width:0}
.dv .device-link-qr{padding:.6rem;border-radius:14px;background:#fff;border:1px solid var(--ds-line);justify-self:center}
.dv .device-link-qr svg{display:block;width:13rem;height:13rem}
.dv .check-code{font:700 1.05rem ui-monospace,SFMono-Regular,Menlo,monospace;letter-spacing:.12em;padding:.1rem .45rem;border-radius:8px;background:var(--ds-surface-2)}
.dv ul{list-style:none;margin:0;padding:0;display:grid;gap:.45rem}
.dv .admission-notices:empty{display:none}
.dv .device-removals{display:grid;gap:.6rem}.dv .device-removals .card,.dv .device-removals .card>div,.dv .device-removals ul{width:100%}
.dv .device-removals .card>div{display:grid;gap:.45rem}.dv .device-removals .card>.row{display:flex;flex-wrap:wrap}
.dv .device-removals li{display:flex;flex-wrap:wrap;gap:.5rem;align-items:center}.dv .device-removals li>span{flex:1 1 13rem;min-width:0;overflow-wrap:anywhere}
.dv .admission-notices li{display:flex;flex-wrap:wrap;gap:.6rem;align-items:center;padding:.6rem .8rem;border-radius:12px;border:1px solid var(--ds-line);background:var(--ds-surface-2);font-size:.9rem}
.dv .admission-notices li>span{flex:1 1 13rem;min-width:0}
.dv .admission-notices ul{list-style:none;margin:.4rem 0 0;padding:0;display:grid;gap:.4rem}
.dv .admission-notices li[data-kind=new-device],.dv .admission-notices li[data-kind=own-device],.dv .admission-notices li[data-kind=passkey-added]{border-color:color-mix(in srgb,var(--ds-accent) 35%,var(--ds-line))}
.dv .person{display:grid;grid-template-columns:auto minmax(8rem,1fr) minmax(0,auto);gap:.15rem .7rem;align-items:center;padding:.6rem .75rem;border-radius:14px;border:1px solid var(--ds-line);background:var(--ds-surface)}
.dv .person .ds-avatar{grid-row:1/3}
.dv .person .who{display:flex;gap:.4rem;align-items:center;flex-wrap:wrap;font-weight:650;min-width:0}
.dv .person .who .you{font-weight:500;color:var(--ds-muted)}
.dv .person .detail{grid-column:2;font-size:.8rem;color:var(--ds-muted);overflow-wrap:anywhere}
.dv .person .acts{grid-row:1/3;grid-column:3;display:flex;gap:.35rem;flex-wrap:wrap;justify-content:flex-end}.dv .person .acts select{width:auto}.dv .person .elsewhere{color:var(--ds-muted);font-size:.85rem;max-width:26rem}
.dv .person:has(.ds-confirm) .acts{grid-row:auto;grid-column:1/-1;justify-content:flex-start}
.dv .person .dv-own-name{grid-column:2/-1;font-size:.88rem}.dv .dv-waiting-name,.dv .dv-invite-name{width:100%}
.dv .admission-pending .person{border-color:color-mix(in srgb,var(--ds-warn) 45%,var(--ds-line));background:color-mix(in srgb,var(--ds-warn) 6%,var(--ds-surface))}
@media(max-width:520px){.dv .person{grid-template-columns:auto minmax(0,1fr)}.dv .person .acts{grid-row:auto;grid-column:1/-1;justify-content:flex-start}}
.dv .admission-summary{margin:0;font-size:.86rem;color:var(--ds-muted)}
.dv .admission-invite{display:grid;gap:.75rem;padding:1rem 1.1rem;border-radius:16px;border:1px solid var(--ds-line);background:var(--ds-surface)}
.dv .admission-invite .field{display:grid;gap:.3rem}
.dv .admission-invite .field>span{font-size:.82rem;font-weight:650;color:var(--ds-muted)}
.dv .admission-invite .hint{margin:0;font-size:.82rem;color:var(--ds-muted)}
.dv .invite-created{display:grid;gap:.5rem;padding:.8rem .9rem;border-radius:14px;background:color-mix(in srgb,var(--ds-accent) 7%,var(--ds-surface));border:1px solid color-mix(in srgb,var(--ds-accent) 30%,var(--ds-line))}
.dv .invite-created:empty{display:none}
.dv .invite-created .row{display:flex;gap:.4rem;align-items:center}.dv .invite-created .row input{flex:1;min-width:0}
.dv .admission-invites li{display:flex;gap:.6rem;align-items:center;padding:.55rem .75rem;border-radius:12px;background:var(--ds-surface-2);border:1px solid var(--ds-line);font-size:.88rem}
.dv .admission-invites li>span{flex:1;min-width:0}.dv .admission-invites li small{display:block;color:var(--ds-muted)}
.dv .admission-invites li[data-state=revoked],.dv .admission-invites li[data-state=expired]{opacity:.6}
.dv .admission-invites:empty::after{content:"No invites yet.";font-size:.86rem;color:var(--ds-muted)}
.dv .setting{display:flex;gap:1rem;align-items:center;justify-content:space-between;padding:.75rem .9rem;border-radius:14px;border:1px solid var(--ds-line);background:var(--ds-surface)}
.dv .setting:has(select){flex-wrap:wrap}.dv .setting>span{display:grid;gap:.1rem;flex:1 1 13rem;min-width:0}.dv .setting small{color:var(--ds-muted);font-size:.82rem}
.dv .setting select{width:auto;max-width:100%}
.dv .device-key-details{font-size:.88rem}.dv .device-key-details summary{cursor:pointer;color:var(--ds-muted);font-weight:600}
.dv .device-key-details .row{display:flex;gap:.4rem;align-items:center;margin-top:.5rem}.dv .device-key-details input{flex:1;min-width:0;font:.8rem ui-monospace,SFMono-Regular,Menlo,monospace}
.dv .dv-status{margin:0;font-size:.86rem;color:var(--ds-muted)}.dv .dv-status:empty{display:none}
`;

export interface MountDevicesOptions {
  root: HTMLElement;
  session: Omit<Parameters<typeof observeAdmission>[0], 'extensions'> & Omit<HomeLinkSession, 'extensions'> & {
    readonly applicationId?: string;
    readonly extensions: PageSession['extensions'];
  };
  pageUrl?: string;
  storage?: Pick<Storage, 'getItem' | 'setItem'> | null;
  configuration?: {
    readonly passkey?: unknown;
    readonly serviceOrigin?: string | null;
    readonly page_url?: string;
    readonly homeUrl?: string;
    readonly homeSetup?: { readonly kind?: unknown } | null;
  } | null;
  onAttention?: (() => unknown) | null;
  onAttentionEnd?: (() => unknown) | null;
  onHomeRecovery?: ((how?: { readonly newCode?: boolean }) => unknown) | null;
  prefetchedHome?: Promise<Awaited<ReturnType<typeof pageHome>>>;
}

/**
 * Mount into `root` (an empty section). Returns { close }.
 * `onAttention()` is called when the view needs the person's eyes even if it is tucked away in a sheet:
 * an opened "admit this device" code, an invite being presented, or a device waiting for approval.
 * `onAttentionEnd()` reports completion; the page decides whether its sheet should close.
 */
export function mountDevices({
  root,
  session,
  pageUrl = location.href,
  storage,
  configuration = null,
  onAttention = null,
  onAttentionEnd = null,
  onHomeRecovery = null,
  prefetchedHome,
}: MountDevicesOptions) {
  adoptDesign(document, { page: false });
  useStyle('dv-style', STYLE);
  const prefix = root.id || 'devices';
  const ids = { access: `${prefix}-access`, mode: `${prefix}-paranoid`, kind: `${prefix}-invite-kind`, role: `${prefix}-invite-role`, days: `${prefix}-invite-days`, owner: `${prefix}-owner-grant` };
  const PENDING_ATTENTION_KEY = `tendril:devices-pending-attention:${session.applicationId ?? pageUrl}:${prefix}`;
  const readPendingAttention = (): boolean => { try { return sessionStorage.getItem(PENDING_ATTENTION_KEY) === '1'; } catch { return false; } };
  const writePendingAttention = (value: boolean): void => { try { if (value) sessionStorage.setItem(PENDING_ATTENTION_KEY, '1'); else sessionStorage.removeItem(PENDING_ATTENTION_KEY); } catch {} };
  const attention = () => { try { onAttention?.(); } catch { /* the page's own concern */ } };
  const dismissAttention = () => {
    try {
      onAttentionEnd?.();
    } catch { /* the page's own concern */ }
  };
  let inviteAttention = false, pendingAttention = readPendingAttention();
  const banner = element('div', { role: 'status', className: 'admission-banner' });
  const setBanner = (text: string, ...extra: Node[]) => { banner.replaceChildren(element('span', { textContent: text }), ...extra); banner.hidden = !text; };
  const status = element('p', { role: 'status', className: 'dv-status' });
  const linkCard = element('div', { className: 'device-link' });
  // Passkey unlock: set up on an administrator device, used on a waiting one. Hidden where the
  // page turned it off (`configuration.passkey: 'off'`) or the browser has no WebAuthn PRF.
  const passkeyCard = element('div', { className: 'passkey-unlock', dataset: { passkey: 'none' } });
  // Home Tendril pre-cleared unlock: works in every browser (no WebAuthn PRF required).
  const homeUnlockCard = element('div', { className: 'home-unlock', dataset: { homeUnlock: 'none' } });
  const scope = passkeyScope(configuration), serviceOrigin = configuration?.serviceOrigin ?? null;
  let passkeyShown: string | null = null;
  let passkeyControl: PasskeyButton | null = null;
  let passkeyAllowed = false;
  // Set while a passkey enrollment is in flight: the card keeps its "Setting up" status until the host holds the keyring and its keys
  let passkeyEnrolling = false;
  let homeUnlockShown: string | null = null;
  let homeUnlockEditing = false;
  let homeSharing: HomeRequest | null | undefined;
  // Whether the view brought itself forward because this device needs Home to open the page
  let unlockAttention = false;
  void passkeySupported().then((value) => { passkeyAllowed = value; if (state) renderPasskey(state); });
  let linkShown: string | null = null;
  let invitePanel: HTMLElement | null = null;
  let waitingSince: number | null = null;
  let graceTimer: ReturnType<typeof setTimeout> | undefined;
  const notices = element('ul', { className: 'admission-notices', ariaLabel: 'Device notices' });
  const codes = element('ul', { className: 'admission-notices', ariaLabel: 'Recovery codes' });
  const departures = element('ul', { className: 'admission-notices', ariaLabel: 'Members who left an organization' });
  // The full key lets an administrator approve this device from another device or the CLI;
  // it stays collapsed so ordinary users aren't greeted by a full signing public key.
  const selfKey = element('input', { id: 'public-key', readOnly: true, spellcheck: false, className: 'ds-input' });
  const selfKeyDetails = element('details', { className: 'device-key-details' },
    element('summary', { textContent: 'This device’s technical key' }),
    element('div', { className: 'row' }, element('label', { htmlFor: 'public-key', className: 'dv-h', textContent: 'This device’s key' }), selfKey, copyButton(() => selfKey.value, { label: 'Copy' })),
    element('p', { className: 'dv-status', textContent: 'An administrator can approve this device by this key from another device or the command line.' }));
  // Removing one of the person's own devices from Home and all their pages (a personal Home's): loaded
  // when one is under way, or this device came back with a recovery code
  const removals = element('div', { className: 'device-removals', hidden: true }), personalHome = configuration?.homeSetup?.kind === 'personal';
  let removing: Promise<{ view: ReturnType<typeof import('./device-removal-view.ts').mountDeviceRemovals>; question: (name: string) => string }> | null = null;
  const removalView = () => removing ??= import('./device-removal-view.ts').then(({ mountDeviceRemovals, removalQuestion }) => {
    const view = mountDeviceRemovals({ root: removals, session, onHomeRecovery });
    if (state) view.update(state);
    if (closed) view.close();
    return { view, question: removalQuestion };
  });
  let removalsAsked = !personalHome;
  const askRemovals = () => {
    removalsAsked = true;
    void Promise.resolve(session.extensions.call('homeRemoval.state', [])).then(({ removals: open, cameBack }) => {
      if (!closed && (open.length || cameBack)) return removalView();
    }).catch(() => {});
  };
  // Mostly this view is there before the person uses their code
  const stopCameBack = personalHome ? session.extensions.subscribe?.((message) => {
    if ((message as { topic?: string } | null)?.topic === 'homeCameBack') void removalView().then(({ view }) => view.refresh());
  }) : undefined;
  // What a recovery code gave to others, which stays when it is taken back
  const leftBehind = element('ul', { className: 'admission-notices', ariaLabel: 'Left by a recovery code' });
  const members = element('ul', { className: 'admission-members' }), pending = element('ul', { className: 'admission-pending' });
  // How this person appears here (helpers/name-line.ts), beside their own entry: one node, moved
  // into the own row on each render so an open edit keeps its text
  const ownName = element('div', { className: 'dv-own-name' });
  let nameLine: ReturnType<typeof mountNameLine> | null = null;
  let lastOwnName: string | null | undefined;
  // While this device waits to be let in, the name its join carried (and can still change)
  const waitingName = element('div', { className: 'dv-waiting-name', hidden: true });
  let waitingLine: ReturnType<typeof mountNameLine> | null = null;
  const removed = element('ul', { className: 'admission-pending' });
  const removedSection = element('section', { hidden: true }, element('h3', {}, icon('user'), 'Removed'),
    element('p', { className: 'dv-status', textContent: 'They stay out, whatever else would let them in, until an administrator lets them back in.' }), removed);
  const pendingSection = element('section', {}, element('h3', {}, icon('clock'), 'Waiting to join'), pending);
  // Agents asking to publish and read a private area of the page (the owner answers)
  const agentsHost = element('div');
  const agentAsks = mountAgentAsks({
    root: agentsHost,
    title: document.title || 'this page',
    list: () => session.extensions.call('groups.asks', []),
    answer: (askItem, allow) => session.extensions.call('groups.answer', [askItem.group, askItem.member, { allow }]),
  });
  let asksSeen = '';
  const summary = element('p', { className: 'admission-summary' });

  // Security settings: a switch and a choice, each with a sentence that says what it means.
  const mode = element('input', { type: 'checkbox', id: ids.mode, className: 'ds-switch', role: 'switch' });
  const modeLabel = element('label', { className: 'setting', htmlFor: ids.mode },
    element('span', {}, element('b', { textContent: 'Require approval for each new device' }),
      element('small', { textContent: 'New devices wait for approval from an administrator. Devices already connected keep their access. Also applies stricter limits to page code.' })), mode);
  // What brings somebody back once every approved device is gone: said beside the switch, with the
  // recovery code made here (on this device, never sent), before approval is switched on
  const codeBox = element('div', { className: 'recovery-code', hidden: true });
  /** The code shown and not yet confirmed as kept; `switching`: it goes with switching approval on. */
  let codeOffer: { readonly code: string; readonly switching: boolean } | null = null;
  let askedForNext = false;
  let codeKey = '';
  const offerCode = (switching: boolean) => { codeOffer = { code: Array.from(crypto.getRandomValues(new Uint8Array(32)), (byte) => byte.toString(16).padStart(2, '0')).join(''), switching }; renderCode(); };
  /** What lets the owner back in, by what this page really has. */
  const wayBack = (value: AdmissionState, code: boolean): string => {
    const ways = [code ? 'the recovery code' : null, value.recovery ? 'your trusted contacts' : null].filter((way): way is string => way !== null);
    return `${ways.length ? `If all your devices are gone, nobody gets back in without ${ways.join(' or ')}, not even we.`
      : 'If all your devices are gone, nobody gets back into this page, not even we: it has no recovery code and no trusted contacts.'}${value.severalApprove ? ' Several people approve a change here, so the others confirm a new device too.' : ''}`;
  };
  const passes = async (work: () => Promise<{ proposed?: unknown } | null | undefined>, done: string) => {
    try {
      const result = await work();
      codeOffer = null;
      toast(result?.proposed ? 'Proposed: it takes effect once the other approvers confirm it.' : done);
    } catch { /* The action error is displayed by call(). */ }
    renderCode();
  };
  const renderCode = () => {
    const value = state;
    const offer = codeOffer, has = value?.recoveryCode ?? 'none';
    codeBox.hidden = !value?.administrator || !(offer || value.paranoid);
    mode.checked = value?.paranoid === true || offer?.switching === true;
    if (!value || codeBox.hidden) { codeKey = ''; return; }
    // Kept as it is while nothing about it changed: a question may be open in it
    const key = JSON.stringify([has, offer, value.severalApprove === true, value.owner, value.recovery != null, value.paranoid]);
    if (key === codeKey) return;
    codeKey = key;
    if (!value.owner) {
      codeBox.replaceChildren(element('p', { textContent: `${wayBack(value, has === 'set' || has === 'used')} An owner of the page makes its recovery code.` }),
        ...(offer?.switching ? [element('div', { className: 'acts' }, button('Switch on approval', () => passes(() => call('admission.paranoid', true), 'New devices will need approval'), { className: 'ds-btn sm', dataset: { action: 'approval-on' } }),
          button('Cancel', () => { codeOffer = null; renderCode(); }, { className: 'ds-btn ghost sm' }))] : []));
      return;
    }
    if (offer) {
      const { code, switching } = offer, shown = (code.match(/.{8}/gu) ?? []).join('-');
      const field = element('input', { className: 'ds-input', readOnly: true, value: shown, ariaLabel: 'Recovery code for this page' });
      codeBox.replaceChildren(element('p', {}, element('b', { textContent: 'Keep this recovery code first. ' }), wayBack(value, true)), field,
        element('p', { className: 'dv-status', textContent: `${configuration?.homeSetup ? 'It opens your Home and the pages linked to it. Whoever has it can open them too' : 'It is for this page only. Whoever has it is an owner of the page'}, so keep it in a password manager or on paper. After you have used it you get a new one.` }),
        element('div', { className: 'acts' },
          copyButton(shown, { label: 'Copy code' }),
          button(switching ? 'I kept it: switch on approval' : 'I kept it', () => passes(() => (switching ? call('admission.paranoid', true, { recoveryCode: code }) : call('admission.recoveryCode.set', code)),
            switching ? 'New devices will need approval' : 'The recovery code is set up'), { className: 'ds-btn sm', dataset: { action: 'code-kept' } }),
          ...(switching ? [button('Go on without a code', async (event) => {
            if (await ask(event.currentTarget as HTMLButtonElement, { message: wayBack(value, false), yes: 'Go on without a code', action: 'no-code' })) await passes(() => call('admission.paranoid', true), 'New devices will need approval');
          }, { className: 'ds-btn ghost sm', dataset: { action: 'without-code' } })] : []),
          button('Cancel', () => { codeOffer = null; renderCode(); }, { className: 'ds-btn ghost sm', dataset: { action: 'code-cancel' } })));
      return;
    }
    codeBox.replaceChildren(element('p', { textContent: has === 'used' ? 'The recovery code of this page has been used. Make a new one, so that whoever saw it cannot use it too.' : wayBack(value, has === 'set') }),
      button(has === 'none' ? 'Make a recovery code' : 'Make a new recovery code', () => offerCode(false), { className: has === 'set' ? 'ds-btn ghost sm' : 'ds-btn sm', dataset: { action: 'make-code' } }));
  };
  // On a device that waits for approval: the owner's code opens the page with nobody else there
  const codeInput = element('input', { type: 'password', autocomplete: 'off', className: 'ds-input', ariaLabel: 'Recovery code for this page' });
  const codeStatus = element('p', { role: 'status', className: 'dv-status' });
  const codeForm = element('form', { className: 'card', hidden: true, noValidate: true },
    element('b', { textContent: 'No approved device at hand?' }), element('p', { textContent: 'Open this page with its recovery code.' }), codeInput, element('div', {}, element('button', { type: 'submit', className: 'ds-btn sm' }, 'Open with the recovery code')), codeStatus);
  codeForm.addEventListener('submit', (event) => {
    event.preventDefault();
    const code = codeInput.value.replace(/[-\s]/gu, '').toLowerCase();
    if (!/^[0-9a-f]{64}$/u.test(code)) { codeStatus.textContent = 'That is not a whole recovery code: it has 64 letters and digits.'; return; }
    codeStatus.textContent = 'Opening…';
    session.extensions.call('admission.recoveryCode.open', [code]).then(() => { codeInput.value = ''; codeStatus.textContent = ''; offerCode(false); attention(); })
      .catch((error: unknown) => { codeStatus.textContent = (error as { message?: string } | null)?.message ?? 'The code could not open this page. Try again.'; });
  });
  // The signed admission policy names the rights the owner's own signed-in devices receive.
  const ownerGrant = element('select', { id: ids.owner, className: 'ds-input' }, element('option', { value: 'admin', textContent: 'Administrator' }), element('option', { value: 'writer', textContent: 'Can edit' }), element('option', { value: 'reader', textContent: 'Can read' }));
  const ownerGrantRow = element('div', { className: 'setting' },
    element('span', {}, element('label', { htmlFor: ids.owner }, element('b', { textContent: 'Your own new devices join as' })),
      element('small', { textContent: 'When you sign in on another phone or computer. Administrators can remove any device.' })), ownerGrant);

  // Who reads and writes without an invite (two signed registers, so it can change any time)
  const access = element('select', { id: ids.access, className: 'ds-input' },
    element('option', { value: 'private', textContent: 'Only people you invite' }),
    element('option', { value: 'read', textContent: 'Anyone can read' }),
    element('option', { value: 'write', textContent: 'Anyone reads, signed-in people edit' }),
    element('option', { value: 'write-anonymous', textContent: 'Anyone reads and edits, no sign-in' }));
  const accessHint = element('small', { textContent: 'Anyone with the address. People you invite keep the role their invite gives.' });
  const accessRow = element('div', { className: 'setting' },
    element('span', {}, element('label', { htmlFor: ids.access }, element('b', { textContent: 'Who can open this page' })), accessHint), access);

  // Invite: who (email, a one-time link, a public link), what they may do, and for how long.
  const inviteForm = element('form', { className: 'admission-invite', noValidate: true });
  const kind = segmented(ids.kind, [['email', 'By email'], ['open', 'One-time link'], ['public', 'Public link']], 'email', 'Kind of invite');
  const kindHint = element('p', { className: 'hint' });
  const email = element('input', { type: 'email', placeholder: 'friend@example.com', autocomplete: 'email', ariaLabel: 'Invitee email', className: 'ds-input' });
  const emailField = element('label', { className: 'field' }, element('span', { textContent: 'Their email' }), email);
  const role = segmented(ids.role, [['reader', 'Can read'], ['writer', 'Can edit'], ['admin', 'Administrator']], 'writer', 'Invite role');
  const days = segmented(ids.days, [['1', '1 day'], ['7', '1 week'], ['30', '30 days']], '7', 'Invite expires after');
  const max = element('input', { type: 'number', min: '1', max: '100000', placeholder: 'No limit', ariaLabel: 'Maximum people for a public link', className: 'ds-input', inputMode: 'numeric' });
  const maxField = element('label', { className: 'field' }, element('span', { textContent: 'How many people at most' }), max);
  const created = element('div', { role: 'status', className: 'invite-created' }), invites = element('ul', { className: 'admission-invites', ariaLabel: 'Invites' });
  const KIND_HINTS: Record<string, string> = {
    email: 'Only someone signed in with this email can use it.',
    open: 'Whoever opens the link first gets in and can read this page; it then stops working.',
    public: 'Anyone with the link can read this page, until it expires or you revoke it.',
  };
  const syncInviteFields = () => {
    emailField.hidden = kind.value !== 'email';
    maxField.hidden = kind.value !== 'public';
    kindHint.textContent = KIND_HINTS[kind.value] ?? '';
    if (kind.value === 'public' && role.value !== 'reader') role.value = 'reader';
  };
  kind.addEventListener('change', syncInviteFields);
  syncInviteFields();
  inviteForm.append(
    element('div', { className: 'field' }, element('span', { textContent: 'How' }), kind, kindHint),
    emailField, maxField,
    element('div', { className: 'field' }, element('span', { textContent: 'They can' }), role),
    element('div', { className: 'field' }, element('span', { textContent: 'The invite works for' }), days),
    element('div', {}, element('button', { type: 'submit', className: 'ds-btn' }, icon('send'), 'Create invite')), created);
  const adminTools = element('div', { className: 'dv' },
    element('section', {}, element('h3', {}, icon('send'), 'Invite someone'), inviteForm),
    element('section', {}, element('h3', {}, icon('inbox'), 'Invites'), invites),
    element('section', {}, element('h3', {}, icon('shield'), 'Security'), accessRow, modeLabel, codeBox, ownerGrantRow));
  const whoSection = element('section', {}, element('h3', {}, icon('user'), 'Who has access'), summary, members);
  root.classList.add('dv');
  root.replaceChildren(element('h2', { id: `${prefix}-heading`, className: 'dv-h', textContent: 'Devices and access' }), banner, waitingName, pendingSection, codeForm, homeUnlockCard, passkeyCard, linkCard, removals, departures, codes, leftBehind, notices,
    whoSection, agentsHost, removedSection, adminTools, selfKeyDetails, status);
  banner.hidden = true;
  let state: AdmissionState | undefined;
  let closed = false, pendingSeen = '';
  const seen = new Set<string>((() => { try { return JSON.parse(storage?.getItem('admission:seen') ?? '[]') as string[]; } catch { return []; } })());
  const call = async (name: string, ...args: unknown[]): Promise<CallAnswer | null | undefined> => {
    status.textContent = 'Working…';
    // A removal that needs a key group this device does not hold finishes on a holder's next visit.
    try { const result = await session.extensions.call<CallAnswer | null | undefined>(name, args); status.textContent = typeof result?.note === 'string' ? result.note : ''; return result; }
    catch (error) { status.textContent = ''; if (removedElsewhere(error)) throw error; status.textContent = accessFeedback(error); toast(status.textContent, { tone: 'danger' }); throw error; }
  };
  /** Devices this one cannot remove, because they came in later with the person's recovery code or through their Home: their rows say where to do it. */
  const elsewhere = new Set<string>();
  /** Confirmations that did not reach the page: why, for as long as the request stands as it did (`at`). */
  const unconfirmed = new Map<string, { readonly why: string; readonly at: string }>();
  const standing = (item: PendingRequest): string => JSON.stringify(item.approval ?? null);
  /** Let a waiting device in, or confirm it as one of several; answers what came of it, or null when it failed (its row says why). */
  const approve = async (item: PendingRequest) => {
    if (unconfirmed.delete(item.publicKey) && state) render(state);
    try {
      const result = await call('admission.approve', item.publicKey);
      const left = result?.state?.pending?.find((p) => p.publicKey === item.publicKey)?.approval;
      return { admitted: !result?.proposed, words: !result?.proposed ? 'Approved: that device is in' : left ? confirmationsText(left) : 'Confirmed. Other approvers have to confirm too.' };
    } catch (error) {
      // The request may have moved on meanwhile: what this device knows now is what the reason is about
      const now = state?.pending?.find((p) => p.publicKey === item.publicKey) ?? item;
      unconfirmed.set(item.publicKey, { why: accessFeedback(error), at: standing(now) });
      if (state) render(state);
      return null;
    }
  };
  /** Keyed list rendering: nodes keep identity (and focus) by stable public key. */
  function renderList<T>(list: HTMLElement, items: readonly T[], keyOf: (item: T) => string, build: (item: T) => HTMLElement): void {
    const existing = new Map(([...list.children] as HTMLElement[]).map((node) => [node.dataset.key, node])), wanted = new Set(items.map(keyOf));
    for (const [key, node] of existing) if (key !== undefined && !wanted.has(key)) node.remove();
    for (const item of items) {
      const key = keyOf(item), current = existing.get(key);
      // A row with an open in-place question keeps it until answered.
      if (current?.querySelector('.ds-confirm')) { list.append(current); continue; }
      const next = build(item); next.dataset.key = key;
      const focused = current?.contains(document.activeElement) ? (document.activeElement as HTMLElement).dataset.action : null;
      if (current) current.replaceWith(next);
      list.append(next);
      if (focused) next.querySelector<HTMLElement>(`[data-action="${focused}"]`)?.focus();
    }
  }
  const person = ({
    key,
    name,
    you,
    badges = [],
    detail,
    acts = [],
    dataset = {},
  }: {
    key: string;
    name: string;
    you?: string | null;
    badges?: (Node | null)[];
    detail: string;
    acts?: (Node | null)[];
    dataset?: Record<string, string>;
  }) => element('li', { className: 'person', dataset },
    avatar(key, { name }), element('span', { className: 'who' }, name, you ? element('span', { className: 'you', textContent: you }) : null, ...badges),
    element('span', { className: 'detail', textContent: detail }), element('span', { className: 'acts' }, ...acts));
  /** Where to remove a device that came in later than this one, in place of its buttons. */
  const removeElsewhere = (value: AdmissionState) => {
    const byHome = value.homeSharing === true && !configuration?.homeSetup, home = byHome ? readSavedHomeUrl() : '';
    return element('span', { className: 'elsewhere' }, byHome ? 'Your Home let this device in after this one. Remove it there. '
      : 'It came in with your recovery code after this device did. Remove it from that device, or ask somebody else who manages access.',
    home ? element('a', { href: home, target: '_blank', rel: 'noopener', textContent: 'Open your Home' }) : null);
  };
  const noticeText = (item: Extract<Notice, { publicKey: string }>): string => item.kind === 'passkey-added' ? 'Passkey unlock was set up: your new devices can open this page with your passkey.'
    : `New ${item.subject === 'agent' ? 'agent' : 'device'} signed in: ${item.label} (${short(item.publicKey)}).`;
  /** How and when one of the person's own devices got in. */
  const cameIn = (d: OwnNotice['devices'][number]): string => {
    const how = d.way === null ? 'joined earlier' : d.way === 'device' ? `was let in by ${d.byLabel ?? short(d.by ?? '')}` : WAY_TEXT[d.way];
    return `${d.label} (${short(d.publicKey)}) ${how}${d.atMs === null ? '' : ` on ${new Date(d.atMs).toLocaleString([], { dateStyle: 'medium', timeStyle: 'short' })}`}`;
  };
  /** Whether it joined before this page was opened here, so while the person was away. */
  const joinedBefore = (item: OwnNotice): boolean => (item.devices[0]?.atMs ?? 0) < performance.timeOrigin;
  /** A device of the person's own account they have not seen here yet, or, the first time, all of them. */
  const ownNotice = (item: OwnNotice) => {
    const first = item.kind === 'own-devices', keys = item.devices.map((d) => d.publicKey);
    const removeOne = (d: OwnNotice['devices'][number]) => {
      const remove = button('Remove', async () => {
        if (!await ask(remove as HTMLButtonElement, { message: `Remove ${d.label} (${short(d.publicKey)})? It stops getting new changes; the page key is rotated. If it wasn’t you, also change how you sign in: whoever has your account can sign in again.`, yes: 'Remove', action: 'remove-own' })) return;
        try {
          const result = await call(configuration?.homeSetup ? 'admission.removeHomeDevice' : 'admission.remove', d.publicKey);
          toast(result?.proposed ? 'Proposed: other approvers can endorse the removal.' : `Removed ${d.label}`);
        } catch { /* The action error is displayed by call(). */ }
      }, { className: 'ds-btn sm', dataset: { action: 'remove-own' } });
      return remove;
    };
    const known = button(first ? 'These are mine' : 'That was me', () => { void call('admission.confirmDevices', keys).catch(() => {}); }, { className: 'ds-btn ghost sm', dataset: { action: 'confirm-own' } });
    return element('li', { dataset: { kind: item.kind } }, icon('devices'), first
      ? element('span', {}, 'Your devices with access to this page. If they are all yours, each can do here what you can:', element('ul', {}, ...item.devices.map((d) => element('li', {}, element('span', { textContent: `${cameIn(d)}.` }), state?.administrator ? removeOne(d) : null))))
      : item.devices[0]
        ? element('span', { textContent: `${joinedBefore(item) ? 'New since you were last here' : 'New device'}: ${cameIn(item.devices[0])}. Was that you? Then it can do here what you can.` })
        : null, known, !first && state?.administrator && item.devices[0] ? removeOne(item.devices[0]) : null);
  };
  const departureId = (item: Departure): string => `departed:${item.accountId}:${item.since}`;
  const departureText = (item: Departure): string => `${item.label} ${item.reason === 'left' ? `left ${item.groupName} on ${new Date(item.since).toLocaleDateString()}`
    : `has not confirmed being in ${item.groupName} since ${new Date(item.since).toLocaleDateString()}`}. ${item.can === null
    ? 'The host no longer lets them read or write here, but their devices still hold the page key they had.'
    : item.named ? `They also have a role of their own here (${ROLE_WORDS[item.can]}); removing them ends it too.`
      : `They were also invited here themselves or are on the page's team (${ROLE_WORDS[item.can]}).`}`;
  // What removing a person means, and what a page open to everyone leaves them
  const staysOut = (): string => {
    const out = 'They stay out with every browser, even if they belong to an organization or team this page lets in or hold an invitation, until an administrator lets them back in.';
    // Whoever needs no sign-in here comes back as somebody unknown, whom nobody can tell from them
    const open = state?.access === 'write-anonymous' ? ' But this page is open to everyone: they can still read it and write on it, or join it, without signing in, as somebody unknown. To end that, change “Who can open this page” first.'
      : state?.access === 'read' || state?.access === 'write' ? ' But anyone can read this page, so they still can, without signing in. To end that, change “Who can open this page” first.' : '';
    const links = (state?.invites ?? []).some((i) => !i.revoked && !i.expired && i.redemptions < i.maxUses) ? ' An invite link that still works lets in whoever has it: revoke the ones they know.' : '';
    return out + open + links;
  };
  const note = (...ids: string[]) => { for (const id of ids) seen.add(id); try { storage?.setItem('admission:seen', JSON.stringify([...seen].slice(-50))); } catch {} };
  const rememberCode = (code: KnownCode) => { try { storage?.setItem('admission:recovery-code', JSON.stringify(code)); } catch {} };
  const rememberedCode = (): KnownCode | null => { try { return JSON.parse(storage?.getItem('admission:recovery-code') ?? 'null') as KnownCode | null; } catch { return null; } };
  const dismiss = (id: string) => button('Dismiss', () => { note(id); render(state); }, { className: 'ds-btn ghost sm', dataset: { action: 'dismiss' } });
  /** The invitations and roles a recovery code gave, with a way to take them back one by one or all. */
  function showLeftBehind({ invites, grants }: { readonly invites: readonly MadeInvite[]; readonly grants: readonly MadeGrant[] }): void {
    const rows = [
      ...invites.map((i) => ({ key: i.inviteId, text: `An invitation as ${i.role}, open until ${new Date(i.expiresAtMs).toLocaleDateString()}`, what: { invites: [i] } })),
      ...grants.map((g) => ({ key: `${g.accountId} ${g.role}`, text: `${state?.members.find((m) => m.accountId === g.accountId)?.label ?? g.accountId} was made ${g.role} on ${new Date(g.atMs).toLocaleDateString()}`, what: { grants: [g] } })),
    ];
    const all = { invites, grants };
    const takeBack = (what: object, keys: readonly string[]) => void call('admission.takeBack', what).then((result) => {
      if (result?.proposed) { toast('Proposed: other approvers can endorse it.'); return; }
      for (const node of [...leftBehind.children] as HTMLElement[]) if (keys.includes(node.dataset.key ?? '')) node.remove();
      if (leftBehind.children.length <= 1) leftBehind.replaceChildren();
    }).catch(() => {});
    leftBehind.replaceChildren(...(rows.length ? [element('li', { dataset: { kind: 'left-behind' } }, icon('key'),
      element('span', { textContent: 'That recovery code no longer works, and the devices it let in are out. What it gave to others still stands:' }),
      button('Take all back', () => takeBack(all, rows.map((r) => r.key)), { className: 'ds-btn sm', dataset: { action: 'take-back-all' } }),
      button('Keep them', () => leftBehind.replaceChildren(), { className: 'ds-btn ghost sm', dataset: { action: 'keep-left-behind' } })),
    ...rows.map((row) => element('li', { dataset: { kind: 'left-behind', key: row.key } }, element('span', { textContent: row.text }), button('Take back', () => takeBack(row.what, [row.key]), { className: 'ds-btn sm', dataset: { action: 'take-back' } })))] : []));
  }
  /** Take a recovery code back, telling first what goes with it and then what stays. */
  async function takeCodeBack(publicKey: string) {
    // Read before: the log forgets a keyring that is gone
    const made = await Promise.resolve(session.extensions.call('admission.throughKeyring', [publicKey])).catch(() => null);
    const result = await call('admission.remove', publicKey);
    if (!result?.proposed && made) showLeftBehind(made);
    return result;
  }
  function render(value: AdmissionState | null | undefined): void {
    if (closed || !value) return; state = value; if (selfKey.value !== value.publicKey) selfKey.value = value.publicKey;
    if (!banner.dataset.busy) {
      setBanner(waitingText(value));
      if (value.error && value.phase !== 'admitted' && banner.textContent && banner.firstChild) banner.firstChild.textContent += ` ${accessFeedback(value.error)}`;
    }
    if (inviteAttention && value.phase === 'admitted' && !banner.dataset.busy) {
      inviteAttention = false;
      dismissAttention();
    }
    // A join request waiting for an admitter: the name it carried (an invite screen has its own line)
    const waiting = value.phase === 'waiting-approval';
    waitingName.hidden = !waiting;
    if (waiting && !waitingLine) waitingLine = mountNameLine(waitingName, { call: (name, ...args) => session.extensions.call(name, args) });
    if (!removalsAsked && value.phase === 'admitted' && !value.waitingForKeys) askRemovals();
    void removing?.then(({ view }) => view.update(value));
    renderLink(value);
    renderHomeUnlock(value);
    renderPasskey(value);
    const takenOverItems = (value.takenOver ?? []).map((t) => ({ id: `taken-over:${t.device}:${t.atMs}`, kind: 'taken-over' as const, ...t }));
    const noticeItems = [...takenOverItems, ...value.notices.filter((item) => !seen.has(item.id))];
    renderList(notices, noticeItems, (item) => item.id, (item) => {
      if (item.kind === 'taken-over') {
        const who = value.members.find((m) => m.publicKey === item.device)?.label ?? short(item.device);
        return element('li', { dataset: { kind: 'taken-over', device: item.device } },
          icon('devices'),
          element('span', { textContent: `${who} took this page over by signing in alone on ${new Date(item.atMs).toLocaleDateString()}.` }),
          item.canTakeBack ? button('Take page back', () => void call('admission.takeOverBack').then(() => toast('Took the page back.')).catch(() => {}), { className: 'ds-btn sm', dataset: { action: 'take-over-back' } }) : null,
          value.administrator ? button('Confirm device', () => void call('admission.confirmDevice', item.device).then(() => toast('Device confirmed.')).catch(() => {}), { className: 'ds-btn ghost sm', dataset: { action: 'confirm-takeover' } }) : null);
      }
      return 'devices' in item ? ownNotice(item) : element('li', { dataset: { kind: item.kind } },
        icon(item.kind === 'passkey-added' ? 'key' : 'devices'), element('span', { textContent: noticeText(item) }),
        dismiss(item.id));
    });
    if (takenOverItems.some((t) => !seen.has(`shown:${t.id}`))) { note(...takenOverItems.map((t) => `shown:${t.id}`)); attention(); }
    // One that joined while they were away is brought forward once, then stays in the list until answered.
    // Not one that joined since this page was opened: the two may be opening it side by side
    const strange = value.notices.filter((item) => item.kind === 'own-device' && joinedBefore(item)).map((item) => `shown:${item.id}`).filter((id) => !seen.has(id));
    if (strange.length) { note(...strange); attention(); }
    // A used code asks for the next at every opening, until that one is kept
    if (value.recoveryCode === 'used' && value.owner && !askedForNext) { askedForNext = true; attention(); }
    renderList(departures, (value.departures ?? []).filter((item) => !seen.has(departureId(item))), departureId, (item) => {
      const remove = button('Remove access', async (event) => {
        if (!await ask(event.currentTarget as HTMLButtonElement, { message: `Remove ${item.label} from this page? All their devices lose access and the page key is rotated. ${staysOut()}`, yes: 'Remove access', action: 'remove-departed' })) return;
        try {
          const result = await call('admission.removeDeparted', item.accountId);
          toast(result?.proposed ? 'Proposed: other approvers can endorse the removal.' : `Removed ${item.label}`);
        } catch { /* The action error is displayed by call(). */ }
      }, { className: 'ds-btn sm', dataset: { action: 'remove-departed' } });
      return element('li', { dataset: { kind: 'departure' } }, icon('devices'), element('span', { textContent: departureText(item) }), remove, dismiss(departureId(item)));
    });
    // A code outlives the device it was made on: offer its person a new one, and an owner to take it back
    const newCode = () => button('Make a new recovery code', () => { void Promise.resolve(onHomeRecovery?.({ newCode: true })).catch((error: unknown) => toast(accessFeedback(error))); }, { className: 'ds-btn sm', dataset: { action: 'new-recovery-code' } });
    // The log forgets a keyring that was taken back, so this device keeps in mind which code of its person it saw working
    const working = value.keyrings.filter((k) => k.scope === 'recovery' && !k.settingUp && k.made?.mine).sort((a, b) => (a.made?.atMs ?? 0) - (b.made?.atMs ?? 0)).at(-1);
    if (working) rememberCode({ publicKey: working.publicKey, made: working.made });
    const known = working || !onHomeRecovery || value.phase !== 'admitted' ? null : rememberedCode();
    const ended = known && !seen.has(endedCodeId(known)) ? [{ ...known, ended: true as const }] : [];
    const outlived = value.keyrings.filter((k) => k.scope === 'recovery' && k.made?.deviceGone && !seen.has(codeId(k)) && (k.made.mine || value.canModerate || value.administrator && !k.admits)).map((k) => ({ ...k, ended: false as const }));
    renderList(codes, [...ended, ...outlived], (item) => (item.ended ? endedCodeId(item) : codeId(item)), (item) => {
      // Taken back, by its person or by somebody who manages access: it opens nothing any more
      if (item.ended) return element('li', { dataset: { kind: 'recovery-code-ended' } }, icon('key'),
        element('span', { textContent: `Your recovery code no longer works: it was taken back. It was made ${madeText(item.made)}. Without a new one, you get back in only from a device you still have.` }), newCode(), dismiss(endedCodeId(item)));
      const mine = item.made?.mine === true, renew = mine && onHomeRecovery;
      const act = renew ? newCode()
        : button('Take this code back', () => void takeCodeBack(item.publicKey).then((result) => toast(result?.proposed ? 'Proposed: other approvers can endorse it.' : 'That recovery code no longer works.')).catch(() => {}), { className: 'ds-btn sm', dataset: { action: 'take-code-back' } });
      const whose = mine ? 'Your recovery code' : `The recovery code of ${value.members.find((m) => m.accountId === item.made?.accountId)?.label ?? item.made?.accountId ?? 'somebody'}`;
      return element('li', { dataset: { kind: 'recovery-code' } }, icon('key'),
        element('span', { textContent: `${whose} was made ${madeText(item.made)}. It works until ${renew ? 'you make a new one' : 'it is taken back'}.` }), act, dismiss(codeId(item)));
    });
    // Shown once unasked, then where the other notices are
    const unshown = (value.departures ?? []).map((item) => `shown:${departureId(item)}`).filter((id) => !seen.has(id));
    if (unshown.length) { note(...unshown); attention(); }
    whoSection.hidden = value.phase !== 'admitted' && value.members.length === 0;
    const admins = value.members.filter((member) => member.administrator).length;
    summary.textContent = `${value.members.length} with access · ${admins} administrator${admins === 1 ? '' : 's'}${value.administrator ? ' (including this one)' : ''}`;
    renderList(members, value.members, (member) => member.publicKey, (member) => {
      const kindWord = member.subject === 'agent' ? 'agent' : 'device';
      // Another person's only device: removing it removes them (session/log-removal.ts)
      const lastOfPerson = member.subject === 'device' && !!member.accountId && !value.members.some((other) => other !== member && other.accountId === member.accountId);
      // A recovery code: Home's, or that of a page asking for approval of each device
      const recoveryCode = isKeyring(member) && member.scopes?.includes('keyring:recovery');
      // Who made the code, when and on which device; its person takes it back, or an owner
      const kit = recoveryCode ? value.keyrings.find((k) => k.publicKey === member.publicKey) : undefined, made = kit?.made ?? null, admits = kit?.admits === true;
      const homeRecovery = recoveryCode && configuration?.homeSetup && value.keyrings.filter((k) => k.scope === 'recovery').length === 1 && (made?.accountId == null || made.mine);
      const homeLink = isKeyring(member) && member.scopes?.includes('keyring:home');
      // One's own device, in one's Home: it goes from every page as well
      const everywhere = personalHome && !isKeyring(member) && !!member.accountId && value.members.some((m) => m.self && m.accountId === member.accountId);
      const remove = value.administrator && !member.self && !member.visiting && !(admits && made?.accountId && !made.mine && !value.canModerate) ? button(homeRecovery ? 'Turn off Home recovery' : recoveryCode ? 'Take this code back' : homeLink ? 'Disconnect from Home' : isKeyring(member) ? 'Remove passkey' : everywhere ? 'Remove from Home and all pages' : configuration?.homeSetup ? 'Remove from Home' : `Remove ${kindWord}`, async (event) => {
        const message = homeRecovery ? 'Turn off all Home recovery methods, including the account copy, and rotate their Home keys?'
          : recoveryCode ? `Take back the recovery code made ${madeText(made)}? It lets no device in after that.${configuration?.homeSetup ? '' : ` ${wayBack(value, false)}`}`
            : homeLink ? 'Disconnect this page from your Home? Your new devices then wait for your agent or another device to open it.'
              : isKeyring(member) ? 'Remove passkey unlock? New devices then wait for your agent or another device.'
                : everywhere ? (await removalView()).question(member.label)
                  : configuration?.homeSetup ? `Remove ${member.label} from Home? Pages Home manages drop the same device, and every device of its account once it has none left on Home. Other managers may need to approve. Previously downloaded content cannot be recalled.`
                    : lastOfPerson ? `Remove ${member.label} from this page? This is their only device here. It loses access and the page key is rotated. ${staysOut()}`
                      : `Remove ${member.label}? It stops getting new changes; the page key is rotated.${member.subject === 'device' && member.accountId && !member.self ? ' Only this device goes: the same person can sign in again with another browser. To remove the person, use “Remove all their devices”.' : ''}`;
        if (!await ask(event.currentTarget as HTMLButtonElement, { message, action: 'remove' })) return;
        try {
          if (homeRecovery) {
            note(endedCodeId(member)); // Turned off here: nothing to tell its person
            await call('homeRecovery.disable');
            toast('Home recovery is off.');
            return;
          }
          if (everywhere) {
            const outcome = await (await removalView()).view.start(member.publicKey, member.label);
            if (outcome?.done) toast(`Removed ${member.label} from Home and your pages`);
            return;
          }
          const result = recoveryCode ? await takeCodeBack(member.publicKey) : await call(configuration?.homeSetup && !isKeyring(member) ? 'admission.removeHomeDevice' : 'admission.remove', member.publicKey);
          if (result?.proposed) toast('Proposed: other approvers can endorse the removal in Home settings.');
          else if (recoveryCode) toast('That recovery code no longer works.');
          else if (result?.pendingRotations?.length) toast('Access removed. Private areas will finish updating when an authorized device opens them.');
          else if (result?.awaitsOwner) toast('Removed from Home. Pages that follow your Home’s list hear of it once an owner opens this Home: only an owner’s device passes the list on.');
          else if (result?.pendingAccess?.length) toast(`Removed from Home. ${result.pendingAccess.length} connected page${result.pendingAccess.length === 1 ? '' : 's'} still list${result.pendingAccess.length === 1 ? 's' : ''} it: see Access to connected pages.`);
          else toast(`Removed ${member.label}`);
        } catch (error) { if (removedElsewhere(error)) { elsewhere.add(member.publicKey); render(state); } /* Any other error is displayed by call(). */ }
      }, { className: 'ds-btn ghost sm', iconName: 'trash', dataset: { action: 'remove' } }) : null;
      // An account's role lasts while any of its devices is a member: removing all of them ends it.
      const account = member.accountId;
      const removeAll = value.administrator && !member.self && !member.visiting && member.subject === 'device' && account &&
        !value.members.some((other) => other.self && other.accountId === account)
        ? button('Remove all their devices', async (event) => {
          const count = value.members.filter((other) => other.accountId === account && other.subject === 'device').length;
          const who = member.label || 'this person';
          if (await ask(event.currentTarget as HTMLButtonElement, { message: `${count === 1 ? `Remove ${who}, with their one device here?` : `Remove all ${count} devices of ${who}?`} ${staysOut()}`, yes: count === 1 ? 'Remove' : 'Remove all', action: 'remove-account' }))
            void call('admission.removeAccount', account).catch(() => {});
        }, { className: 'ds-btn ghost sm', dataset: { action: 'remove-account' } }) : null;
      const row = person({
        key: member.publicKey,
        name: member.label,
        you: member.self ? `this ${value.subject === 'agent' ? 'agent' : 'device'}` : null,
        badges: [member.administrator ? adminBadge() : null],
        detail: member.visiting ? 'Here only while Home removes a device from this page. It leaves by itself; if it stays, open Home.' : recoveryCode ? `${configuration?.homeSetup ? 'Restores Home management and connected-page access' : 'Lets its person back into this page'}${made ? ` · ${made.mine ? 'yours, ' : ''}made ${madeText(made)}` : ''}` : homeLink ? `Opens this page on your new devices · key ${short(member.publicKey)}` : isKeyring(member) ? `Lets your own new devices in · ${member.scopes?.includes('keyring:page') ? 'passkey for this page' : 'one passkey for all your pages'} · key ${short(member.publicKey)}`
          : `${roleOf(member)} · ${member.subject === 'agent' ? 'agent' : member.via === 'invited' ? 'invited' : member.subject}${member.creator ? ' · created this page' : ''} · key ${short(member.publicKey)}`,
        acts: elsewhere.has(member.publicKey) ? [removeElsewhere(value)] : [remove, removeAll],
        dataset: { role: member.administrator ? 'administrator' : member.writer ? 'writer' : 'reader' },
      });
      return row;
    });
    // The own row is rebuilt on changes: keep the name line in it
    const own = ([...members.children] as HTMLElement[]).find((node) => node.dataset.key === value.publicKey);
    if (own && value.subject !== 'agent' && ownName.parentNode !== own) own.append(ownName);
    const ownLogName = value.members.find((member) => member.self)?.displayName ?? null;
    // No Keep here: the runtime's first-connect bar asks that once; the row only changes the choice
    if (own && !nameLine) nameLine = mountNameLine(ownName, { call: (name, ...args) => session.extensions.call(name, args) });
    else if (nameLine && ownLogName !== lastOwnName) void nameLine.refresh();
    lastOwnName = ownLogName;
    // `agentAsks` changes when a request arrives or is answered, here or in Home
    const asksKey = value.administrator ? JSON.stringify(value.agentAsks ?? '') : '';
    if (asksKey !== asksSeen) {
      const before = asksSeen;
      asksSeen = asksKey;
      if (value.agentAsks?.waiting || value.agentAsks?.declined || before) void agentAsks.refresh().then((asks) => {
        if (!closed && asks?.some((askItem) => askItem.answerable && !askItem.declined)) attention();
      });
    }
    removedSection.hidden = !value.removed?.length;
    renderList(removed, value.removed ?? [], (item) => item.accountId, (item) => {
      const roleSelect = element('select', { className: 'ds-input', ariaLabel: `What ${item.label ?? 'this person'} may do` },
        element('option', { value: 'writer', textContent: 'Can edit' }), element('option', { value: 'reader', textContent: 'Can read' }), element('option', { value: 'administrator', textContent: 'Administrator' }));
      const back = button('Let back in', () => void call('admission.letBackIn', item.accountId, roleSelect.value).then((result) => toast(result?.proposed ? 'Proposed: other approvers can endorse it.' : `${item.label ?? 'They'} can open this page again`)).catch(() => {}),
        { className: 'ds-btn sm', dataset: { action: 'let-back-in' } });
      return person({
        key: item.accountId,
        name: item.label ?? 'Someone',
        detail: item.throughHome ? `${item.accountId} · gets the role your Home gives this account` : item.accountId,
        acts: item.needsOwner
          ? [element('span', { className: 'dv-status', textContent: 'They could do more here than you: ask an owner to let them back in.' })] : [item.throughHome ? null : roleSelect, back],
      });
    });
    pendingSection.hidden = value.pending.length === 0;
    renderList(pending, value.pending, (item) => item.publicKey, (item) => {
      const deny = value.administrator ? button('Deny', async (event) => {
        if (await ask(event.currentTarget as HTMLButtonElement, { message: `Deny ${item.fingerprint ?? short(item.publicKey)}? It stays out until approved.`, yes: 'Deny', action: 'deny' })) void call('admission.remove', item.publicKey).catch(() => {});
      }, { className: 'ds-btn ghost sm', dataset: { action: 'deny' } }) : null;
      // The name its join carried, else anonymous: never the account id alone
      // An account that already holds a role here is known to administrators (the host names it); anyone
      // else is who they chose to be, or anonymous
      const who = item.displayName ?? `Anonymous · ${item.publicKey.slice(0, 4)}`;
      const approval = item.approval, asks = item.own ? 'A new device of yours wants in' : null;
      const confirm = () => void approve(item).then((done) => { if (done) toast(done.words); });
      const failure = unconfirmed.get(item.publicKey), why = failure?.at === standing(item) ? `Your confirmation did not go through. ${failure.why} ` : '';
      return person({
        key: item.publicKey,
        name: asks ?? (item.accountRole ? `${item.displayName ?? 'Somebody without a name'} wants to add a new device` : who),
        detail: why + (approval || item.own
          ? `Compare the fingerprint on the new device: ${item.fingerprint ?? short(item.publicKey)}${item.accountRole ? ` · joins ${ROLE_WORDS[item.accountRole]}` : ''}${approval ? ` · ${confirmationsText(approval)}` : ''}`
          : item.accountRole
            ? `fingerprint ${item.fingerprint ?? short(item.publicKey)} · joins ${ROLE_WORDS[item.accountRole]} · compare the fingerprint on the new device`
            : item.throughHome
              ? `key ${short(item.publicKey)} · on your Home's list: joins with the role your Home gives this account, and loses it if Home removes the account`
              : `key ${short(item.publicKey)} · ${REASONS[item.reason] ?? item.reason}`),
        acts: value.administrator || approval
          ? [approval?.confirmed || approval?.ownerFirst ? null : button(approval ? 'Confirm this device' : 'Approve this device', confirm, { className: 'ds-btn sm', iconName: 'check', dataset: { action: 'approve' } }), deny]
          : [element('span', { className: 'dv-status', textContent: 'Pending with an administrator.' })],
        dataset: { accountRole: item.accountRole ?? '' },
      });
    });
    // A new device waiting for this administrator: bring the view forward once per new request.
    const pendingKeys = value.administrator || value.pending.some((item) => item.approval) ? value.pending.filter((item) => !item.approval?.confirmed && !item.approval?.ownerFirst).map((item) => item.publicKey).sort().join() : '';
    if (pendingKeys && pendingKeys !== pendingSeen && !pendingKeys.split(',').every((key) => pendingSeen.includes(key))) {
      if (!root.closest('dialog[open].ds-sheet')) { pendingAttention = true; writePendingAttention(true); }
      attention();
    } else if (!pendingKeys && pendingAttention && !banner.dataset.busy) {
      pendingAttention = false;
      writePendingAttention(false);
      dismissAttention();
    }
    pendingSeen = pendingKeys;
    adminTools.hidden = !value.administrator;
    mode.disabled = !value.administrator;
    renderCode();
    codeForm.hidden = !(value.phase === 'waiting-approval') || configuration?.homeSetup?.kind === 'personal';
    if (document.activeElement !== ownerGrant) ownerGrant.value = grantRole(value.ownerGrant); ownerGrant.disabled = !value.administrator;
    if (document.activeElement !== access) access.value = value.access ?? 'private';
    // An encrypted page stays with its members: opening it to everyone is a public copy
    for (const option of access.options) option.disabled = option.value !== 'private' && value.canOpenAccess === false;
    access.disabled = !value.administrator;
    accessHint.textContent = value.canOpenAccess === false
      ? 'This page is encrypted for its members. To share it with everyone, publish a public copy.'
      : value.access === 'write-anonymous' ? 'Anyone with the address can edit without signing in. Keep nothing private here.'
        : 'Anyone with the address. People you invite keep the role their invite gives.';
    renderList(invites, value.invites, (item) => item.inviteId, (item) => {
      const stateWord = item.revoked ? 'revoked' : item.expired ? 'expired' : 'active';
      const who = item.binding.kind === 'open' ? 'One-time link' : `Public link${item.maxUses ? ` (up to ${item.maxUses})` : ''}`;
      const revoke = stateWord === 'active' ? button('Revoke', async (event) => {
        if (await ask(event.currentTarget as HTMLButtonElement, { message: 'Revoke this invite? The link stops working.', yes: 'Revoke', action: 'revoke' })) void call('admission.revokeInvite', item.inviteId).catch(() => {});
      }, { className: 'ds-btn ghost sm', dataset: { action: 'revoke' } }) : null;
      return element('li', { dataset: { state: stateWord } }, icon('link'),
        element('span', {}, who, element('small', { textContent: `${item.role === 'administrator' ? 'Administrator' : item.role === 'writer' ? 'Can edit' : 'Can read'} · used ${item.redemptions}${item.maxUses ? ` of ${item.maxUses}` : ''} · ${item.revoked ? 'revoked' : item.expired ? 'expired' : `until ${new Date(Number(item.expiresAtMs)).toLocaleDateString()}`}${item.carriesKeys && stateWord === 'active' ? (item.maxUses > 1 ? ' · anyone with the link can read' : ' · opens with nobody online') : ''}` })),
        revoke);
    });
  }
  const cardHead = (iconName: string, title: string, sub: string | null | undefined = undefined) =>
    element('div', { className: 'card-head' }, element('span', { className: 'bubble' }, icon(iconName)), element('div', {}, element('b', { textContent: title }), sub ? element('span', { textContent: sub }) : null));
  // The owner's Home as the host names it for this page (its address and this page's id)
  let knownHome: Awaited<ReturnType<typeof pageHome>> | undefined;
  function readSavedHomeUrl(): string {
    if (configuration?.homeUrl) return configuration.homeUrl;
    if (knownHome?.homeUrl) return knownHome.homeUrl;
    try { return storage?.getItem?.(HOME_URL_STORAGE_KEY) || localStorage.getItem(HOME_URL_STORAGE_KEY) || ''; }
    catch { return ''; }
  }
  function saveHomeUrl(url: string): void {
    try { storage?.setItem?.(HOME_URL_STORAGE_KEY, url); } catch {}
    try { localStorage.setItem(HOME_URL_STORAGE_KEY, url); } catch {}
  }
  function renderHomeUnlock(value: AdmissionState): void {
    const hasHome = value.homeSharing === true;
    // A device of the account that joined but holds no key yet: Home can open the page for it
    // (a device that never held one does not wait for `keysLate` when the host holds no central key;
    // one waiting for the next key after a change does).
    const waiting = (value.keysLate === true || (value.phase === 'admitted' && value.holdsNoKey === true && !value.centralAccess) || ['waiting-admission', 'removed'].includes(value.phase)) && hasHome;
    if (waiting && knownHome === undefined && (prefetchedHome || configuration?.page_url)) {
      knownHome = null;
      void (prefetchedHome ?? pageHome(configuration)).then((home) => { knownHome = home; if (home && state) { homeUnlockShown = null; renderHomeUnlock(state); } }, () => {});
    }
    const savedHome = readSavedHomeUrl();
    // Home's keyring is on the log but the host does not hold its keys yet (the connection is still saving, or it failed)
    const connecting = !hasHome && (value.keyrings ?? []).some((k) => k.scope === 'home' && k.settingUp);
    const kindWord = waiting ? `unlock:${savedHome && !homeUnlockEditing ? 'saved' : 'input'}`
      : value.phase === 'admitted' && hasHome ? 'on' : value.phase === 'admitted' && connecting ? 'connecting' : 'none';
    if (kindWord === homeUnlockShown) return;
    // Bring the view forward once: this is how this device opens the page. Once it holds the keys
    // (another device or Home sent them), that reason is gone: the page may put the view away again
    if (kindWord.startsWith('unlock:') && !unlockAttention) { unlockAttention = true; attention(); }
    else if (!kindWord.startsWith('unlock:') && unlockAttention) { unlockAttention = false; dismissAttention(); }
    homeUnlockShown = kindWord;
    homeUnlockCard.dataset.homeUnlock = kindWord.split(':')[0];
    homeUnlockCard.classList.toggle('card', kindWord !== 'none');
    if (kindWord.startsWith('unlock:')) {
      const note = element('p', { role: 'status', className: 'dv-status' });
      const cancel = button('Cancel request', () => {
        homeSharing?.close(); homeSharing = null; cancel.hidden = true;
        note.textContent = 'Request closed. Any approvals already saved are kept.';
      }, { className: 'ds-btn ghost sm' });
      cancel.hidden = true;
      const launchBounce = (rawUrl: string) => {
        if (homeSharing) { homeSharing.close(); homeSharing = null; }
        let parsed: URL;
        try { parsed = new URL(rawUrl.trim()); } catch { note.textContent = 'Enter the address of your Home, starting with https://.'; return; }
        try {
          const fallbackPageId = typeof (globalThis as { __TENDRIL__?: { id?: unknown } }).__TENDRIL__?.id === 'string'
            ? (globalThis as { __TENDRIL__?: { id?: string } }).__TENDRIL__!.id
            : undefined;
          const connection = requestHomeUnlock(session, parsed.href, {
            pageId: knownHome?.pageId ?? fallbackPageId,
            logId: state?.logId,
            onState: (phase) => {
              const messages: Readonly<Record<string, string>> = {
                opening: 'Opening Home…',
                'waiting-approval': 'Approve this request in the Home window. This page will open automatically.',
                checking: 'Checking your access…',
              };
              if (messages[phase]) note.textContent = messages[phase];
            },
          });
          homeSharing = connection; cancel.hidden = false;
          void connection.ready.then(() => { if (homeSharing !== connection) return; saveHomeUrl(parsed.href); note.textContent = 'Access confirmed. Opening your page…'; cancel.hidden = true; })
            .catch((error: unknown) => { if (homeSharing !== connection) return; homeSharing = null; cancel.hidden = true; note.textContent = accessFeedback(error); });
        } catch (error) { cancel.hidden = true; note.textContent = accessFeedback(error); }
      };
      if (savedHome && !homeUnlockEditing) {
        const openBtn = button('Open via Home', () => launchBounce(savedHome), { className: 'ds-btn sm', iconName: 'key', dataset: { action: 'home-unlock' } });
        const changeBtn = button('Use another Home', () => { homeUnlockEditing = true; homeUnlockShown = null; if (state) renderHomeUnlock(state); }, { className: 'ds-btn ghost sm' });
        homeUnlockCard.replaceChildren(
          cardHead('key', 'Open this page with your Home', 'No codes to copy, and no other device needs to be on.'),
          element('p', { textContent: 'Your Home holds this page’s key. It opens in a new window, opens the page here, and you can close it.' }),
          element('div', { className: 'row' }, openBtn, changeBtn),
          note, cancel,
        );
      } else {
        const input = element('input', { type: 'url', value: savedHome, placeholder: 'https://home-xxxx.tendriller.site/', ariaLabel: 'Home Tendril address', className: 'ds-input' });
        const form = element('form', { className: 'row', noValidate: true }, input, element('button', { type: 'submit', className: 'ds-btn sm' }, icon('key'), 'Open via Home'));
        form.addEventListener('submit', (ev) => { ev.preventDefault(); launchBounce(input.value); });
        const findHomeBtn = serviceOrigin
          ? element('a', { href: `${String(serviceOrigin).replace(/\/+$/u, '')}/home`, target: '_blank', rel: 'noopener', className: 'ds-btn secondary sm' }, icon('external'), 'Find my Home')
          : null;
        homeUnlockCard.replaceChildren(
          cardHead('key', 'Open this page with Home', 'Use Home to approve this browser.'),
          element('p', { textContent: 'Open this page from your Home. If you have its address, you can also enter it below.' }),
          ...(findHomeBtn ? [element('div', { className: 'row' }, findHomeBtn)] : []),
          form,
          note, cancel,
        );
      }
    } else if (kindWord === 'on') {
      homeUnlockCard.replaceChildren(cardHead('key', 'Home Tendril unlock is on', 'Use Home to open this page on another device or remove its access.'));
    } else if (kindWord === 'connecting') {
      homeUnlockCard.replaceChildren(cardHead('key', 'Connecting this page to your Home…', 'Saving its keys with the host. If this does not finish, connect to Home again.'));
    } else {
      homeUnlockCard.replaceChildren();
    }
  }
  function renderPasskey(value: AdmissionState): void {
    if (configuration?.homeSetup?.kind === 'personal' && onHomeRecovery) {
      const kindWord = `home-recovery:${value.phase}:${value.homeRecoveryEnabled}`;
      if (kindWord === passkeyShown) return;
      passkeyShown = kindWord;
      passkeyControl?.close(); passkeyControl = null;
      const waiting = value.phase === 'waiting-admission' || value.phase === 'waiting-approval';
      const shown = value.phase === 'admitted' || waiting && value.homeRecoveryEnabled;
      passkeyCard.classList.toggle('card', shown);
      passkeyCard.dataset.passkey = 'home-recovery';
      passkeyCard.replaceChildren();
      if (shown) passkeyCard.append(
        cardHead('key', 'Recover full Home access', 'Restore Home management and the private pages linked to recovery.'),
        element('p', { textContent: 'Use a passkey, an account recovery copy or a saved code. Set up recovery before you lose access to your devices.' }),
        button(waiting ? 'Recover Home' : value.homeRecoveryEnabled ? 'Manage Home recovery' : 'Set up Home recovery',
          () => { void Promise.resolve(onHomeRecovery()).catch((error: unknown) => toast(error instanceof Error ? error.message : String(error))); }, { className: 'ds-btn secondary sm' }));
      return;
    }
    // A keyring still being set up (or whose setup failed) is not on yet: the setup card stays, to finish or try again
    const keyrings = (value.keyrings ?? []).filter((k) => k.scope !== 'recovery' && !k.settingUp);
    const has = keyrings.length > 0;
    // A waiting device unlocks with the scope of a passkey keyring the page holds (the configured one first).
    const unlockScope = keyrings.some((k) => k.scope === scope) ? scope : keyrings[0]?.scope ?? scope;
    const canPasskeyUnlock = (value.phase !== 'admitted' || value.keysLate) && (value.passkeyUnlock ?? value.keyringUnlock) && has;
    const kindWord = !passkeyAllowed || scope === 'off' && !canPasskeyUnlock ? 'none'
      : canPasskeyUnlock ? `unlock:${unlockScope}`
        : value.phase === 'admitted' && value.keyringEnroll && !keyrings.some((k) => k.scope === scope) && scope !== 'off' ? `setup:${scope}`
          : value.phase === 'admitted' && has ? 'on' : 'none';
    if (kindWord === passkeyShown || passkeyEnrolling) return;
    passkeyShown = kindWord; passkeyCard.dataset.passkey = kindWord.split(':')[0];
    passkeyCard.classList.toggle('card', kindWord !== 'none');
    passkeyControl?.close(); passkeyControl = null;
    const note = element('p', { role: 'status', className: 'dv-status passkey-status' });
    const report = (code: string) => { note.textContent = PASSKEY_ERRORS[code] ?? PASSKEY_ERRORS.failed ?? ''; };
    if (kindWord.startsWith('unlock:')) {
      passkeyControl = passkeyButton({
        mode: 'unlock',
        scope: unlockScope as 'account' | 'page',
        serviceOrigin: serviceOrigin ?? undefined,
        logId: value.logId,
        onError: report,
        onUnsupported: () => {
          passkeyCard.replaceChildren(
            cardHead('key', 'Passkey unlock unavailable in this browser', 'This browser cannot use your passkey to open this page.'),
            element('p', { textContent: 'Use another online device, Home unlock, or open this page in Chrome, Safari, or Edge to unlock with your passkey.' }),
          );
        },
        onSecret: async (secret) => {
          note.textContent = 'Opening with your passkey…';
          try { await session.extensions.call('admission.keyring.unlock', [secret]); note.textContent = 'Opened with your passkey.'; }
          catch (error) { note.textContent = `${(error as { message?: string } | null)?.message ?? error}`; }
        },
      });
      passkeyCard.replaceChildren(cardHead('key', 'Open this page with your passkey', 'No need to wait for another device.'),
        element('p', { textContent: 'You set up a passkey for this page. Use it to open the page here now, without waiting for your agent or another device.' }),
        passkeyControl.element, note);
    } else if (kindWord.startsWith('setup:')) {
      passkeyControl = passkeyButton({
        mode: 'setup',
        scope: scope as 'account' | 'page',
        serviceOrigin: serviceOrigin ?? undefined,
        logId: value.logId,
        onError: report,
        onUnsupported: () => {
          passkeyCard.replaceChildren(
            cardHead('key', 'Passkey unlock unavailable in this browser', 'This browser cannot use your passkey to open this page.'),
            element('p', { textContent: 'This browser does not support passkey encryption yet. Link a second device or set up Trusted Backup Contacts.' }),
          );
        },
        onNeedCreate: () => { note.textContent = 'No passkey yet. Create one; your password manager or phone keeps it.'; },
        onSecret: async (secret) => {
          // Enrollment resolves once the host has accepted the keyring and stored its keys: until then
          // the page shows it as being set up, not as on, so closing the tab early loses nothing silently
          note.textContent = 'Setting up your passkey…';
          passkeyEnrolling = true;
          try {
            await session.extensions.call('admission.keyring.enroll', [secret, { scope }]);
            passkeyEnrolling = false;
            note.textContent = 'Passkey set up. Your new devices open this page instantly.';
            if (state) renderPasskey(state);
          } catch (error) {
            passkeyEnrolling = false;
            note.textContent = `Could not set up the passkey: ${(error as { message?: string } | null)?.message ?? error}`;
          }
        },
      });
      passkeyCard.replaceChildren(cardHead('key', 'Open this page instantly on new devices', 'Even when your agent and other devices are offline.'),
        element('p', { textContent: 'Set up a passkey so this page opens instantly on your new devices, even when your agent and your other devices are offline.' }),
        passkeyControl.element, note);
    } else if (kindWord === 'on') {
      passkeyCard.replaceChildren(cardHead('key', 'Passkey unlock is on', 'Your new devices open this page instantly with your passkey.'));
    } else passkeyCard.replaceChildren();
  }
  function renderLink(value: AdmissionState): void {
    // A visitor of an open page asked nobody to let it in; a device that asked for approval gets the card there too
    const waiting = value.phase === 'waiting-approval' || value.phase === 'waiting-admission' && value.access === 'private';
    if (!waiting) { waitingSince = null; clearTimeout(graceTimer); }
    else if (waitingSince === null) { waitingSince = Date.now(); graceTimer = setTimeout(() => { if (state) renderLink(state); }, LINK_GRACE_MS); }
    const graceOver = waitingSince !== null && Date.now() - waitingSince >= LINK_GRACE_MS;
    const kindWord = waiting ? (!graceOver ? 'none' : phoneLike() ? 'waiting-phone' : 'waiting-computer') : value.canAdmit ? 'member' : 'none';
    if (kindWord === linkShown) return;
    linkShown = kindWord; invitePanel = null;
    linkCard.classList.toggle('card', kindWord !== 'none');
    if (kindWord === 'waiting-computer') {
      const targetKey = value.publicKey;
      const renderWaitingCard = (token: string) => {
        if (closed || linkShown !== 'waiting-computer' || state?.publicKey !== targetKey) return;
        const link = new URL(pageUrl); link.hash = `admit=${token}`;
        const qr = qrBlock(link.href, 'Scan with your phone');
        linkCard.replaceChildren(cardHead('phone', 'Let this computer in with your phone', 'Your phone must already have this page.'),
          qr.node,
          element('p', {}, qr.hasQr
            ? 'Point your phone’s camera at this code. It opens this page on your phone, which lets this computer in. Check code: '
            : 'Open or copy this link on a device that already has this page to let this computer in. Check code: ',
          element('span', { className: 'check-code', textContent: checkCode(targetKey) }), '.'),
          element('p', { className: 'dv-status', textContent: 'Or simply open this page on any other device that already has it.' }));
      };
      if (targetKey.length <= 128 || !globalThis.crypto?.subtle) renderWaitingCard(targetKey);
      else void admitTokenFor(targetKey).then(renderWaitingCard, () => renderWaitingCard(targetKey));
    } else if (kindWord === 'waiting-phone') {
      linkCard.replaceChildren(cardHead('devices', 'Let this phone in', null),
        element('p', { textContent: 'To let this phone in, open this page on your computer or another device that already has it. If that screen shows a code, point this phone’s camera at it.' }));
    } else if (kindWord === 'member') {
      const show = button('Add a device', () => {
        if (!state) return;
        show.disabled = true;
        void showInvite(state).finally(() => { show.disabled = false; });
      }, { className: 'ds-btn sm', iconName: 'plus', dataset: { action: 'link-device' } });
      linkCard.replaceChildren(cardHead(phoneLike() ? 'devices' : 'phone', phoneLike() ? 'Add a computer' : 'Add your phone', phoneLike()
        ? 'Adding a computer? Open this page on it and point this phone’s camera at the code it shows.'
        : 'Adding a phone? Show a code and point the phone’s camera at it.'), show);
    } else linkCard.replaceChildren();
  }
  async function showInvite(value: AdmissionState): Promise<void> {
    const inviteRole = grantRole(value.ownerGrant);
    const invite = await call('admission.invite', { binding: { kind: 'open' }, role: inviteRole, expiresInMs: LINK_MINUTES * 60_000 }).catch(() => null);
    if (!invite) return;
    const link = new URL(pageUrl); link.hash = invite.fragment ?? '';
    invitePanel?.remove();
    const qr = qrBlock(link.href, 'Scan with the new phone');
    invitePanel = element('div', { style: 'display:grid;gap:.5rem;justify-items:center;width:100%' }, qr.node,
      element('p', { textContent: qr.hasQr
        ? `Point the new phone's camera at this code. It works once, for ${LINK_MINUTES} minutes.`
        : `Open or copy this link on the new device. It works once, for ${LINK_MINUTES} minutes.` }));
    linkCard.append(invitePanel);
  }
  // Opened from a waiting computer's code: let exactly that key in (same-account devices are
  // admitted automatically by the refresh; others after one confirmation naming the account).
  async function admitScanned(token: string): Promise<void> {
    banner.dataset.busy = '1'; attention();
    setBanner('Letting your other device in…');
    try {
      for (let attempt = 0; attempt < 8 && !closed; attempt++) {
        const current = await call('admission.refresh').catch(() => null);
        for (const member of current?.members ?? []) {
          if (await matchesAdmitToken(member.publicKey, token)) { setBanner('Done: your other device is in.'); return; }
        }
        if (current && current.phase !== 'admitted') { setBanner('This device is not in yet either. Open the code with a device that already has this page.'); return; }
        let entry: PendingRequest | null = null;
        if (current?.canAdmit) {
          for (const item of current.pending ?? []) {
            if (await matchesAdmitToken(item.publicKey, token)) { entry = item; break; }
          }
        }
        if (entry) {
          const publicKey = entry.publicKey;
          const who = entry.own ? 'your new device' : entry.displayName ? `a new device of ${entry.displayName}` : 'this device';
          // The one security question: the codes on both screens must match.
          const answer = await new Promise<boolean>((resolve) => {
            const yes = button('Yes, let it in', () => resolve(true), { className: 'ds-btn sm', iconName: 'check', dataset: { action: 'confirm-admit' } });
            const no = button('Not this one', () => resolve(false), { dataset: { action: 'cancel-admit' } });
            setBanner(`Let in ${who}? Only if its screen shows check code ${checkCode(publicKey)}.`, element('div', { className: 'row' }, yes, no));
            yes.focus();
          });
          if (!answer) { setBanner('Not let in.'); return; }
          setBanner('Letting it in…');
          const done = await approve(entry);
          setBanner(done === null ? 'Could not let that device in. Its request below says why.' : done.admitted ? 'Done: that device is in.' : done.words);
          return;
        }
        await sleep(1500); // Its sign-in may still be reaching the host.
      }
      setBanner('That device’s sign-in did not arrive. Reload it and scan its code again.');
    } finally { delete banner.dataset.busy; }
  }
  mode.addEventListener('change', () => {
    if (mode.checked) offerCode(true); // the switch takes effect once the code is kept
    else if (codeOffer?.switching) { codeOffer = null; renderCode(); }
    else void call('admission.paranoid', false).then(() => toast('Normal device sign-in restored')).catch(() => {}).finally(renderCode);
  });
  access.addEventListener('change', () => void call('admission.access', access.value).then(() => toast(ACCESS_TOASTS[access.value] ?? 'Saved')).catch(() => { access.value = state?.access ?? 'private'; }));
  ownerGrant.addEventListener('change', () => void call('admission.ownerGrant', ownerGrant.value).then(() => toast('Saved')).catch(() => { ownerGrant.value = grantRole(state?.ownerGrant); }));
  inviteForm.addEventListener('submit', (event) => {
    event.preventDefault();
    if (kind.value === 'email' && !/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(email.value.trim())) { toast('Type their email address first.', { tone: 'danger' }); email.focus(); return; }
    const binding = kind.value === 'email' ? { kind: 'email', email: email.value.trim() } : kind.value === 'open' ? { kind: 'open' } : { kind: 'public', max: max.value ? Number(max.value) : null };
    void call('admission.invite', { binding, role: role.value, expiresInMs: Number(days.value || 7) * 86_400_000 }).then((answer) => {
      const invite = answer as CallAnswer;
      // Invitees use the service's invite route (`invite.link`): it signs them in and opens the page for them.
      const href = invite.link ?? Object.assign(new URL(pageUrl), { hash: invite.fragment ?? '' }).href;
      const field = element('input', { readOnly: true, value: href, ariaLabel: 'Invite link', className: 'ds-input' });
      const shareBtn = typeof navigator.share === 'function' ? button('Share', () => void navigator.share({ url: href }).catch(() => {}), { iconName: 'send' }) : null;
      created.replaceChildren(element('b', { textContent: binding.kind === 'email' ? `Invite for ${binding.email} is ready` : 'Your invite link is ready' }),
        element('div', { className: 'row' }, field, copyButton(href, { label: 'Copy link', className: 'ds-btn sm' }), shareBtn),
        element('p', { className: 'hint', textContent: inviteLinkHint(invite, binding) }));
      field.focus(); field.select(); email.value = '';
    }).catch((error: unknown) => {
      const message = (error as { message?: string } | null | undefined)?.message;
      toast(message ? `Invite not created: ${message}` : 'Invite not created. Try again.', { tone: 'danger' });
    });
  });
  const stop = observeAdmission(session, render, (error) => { status.textContent = `Device list unavailable: ${error instanceof Error ? error.message : String(error)}`; });
  // An invite link's secret lives in the fragment; present it once to this page's host, then drop it from the address bar.
  const fragment = location.hash.slice(1);
  if (/^invite=[0-9a-f]{64}$/u.test(fragment)) {
    history.replaceState(history.state, '', location.pathname + location.search);
    inviteAttention = !root.closest('dialog[open].ds-sheet');
    // The invite screen says how they will appear, editably, before the join is signed: the
    // name (or none) rides with it
    banner.dataset.busy = '1';
    const inviteName = element('div', { className: 'dv-invite-name' });
    const join = button('Join this page', () => {
      join.disabled = true;
      setBanner('Presenting your invite…');
      delete banner.dataset.busy;
      void call('admission.redeem', fragment).then((answer) => render(answer as AdmissionState)).catch(() => {}).finally(() => line.close());
    }, { className: 'ds-btn sm', iconName: 'check', dataset: { action: 'join' } });
    setBanner('You are invited to this page.', inviteName, element('div', { className: 'row' }, join));
    const line = mountNameLine(inviteName, { call: (name, ...args) => session.extensions.call(name, args), invite: true });
    attention();
  }
  const scanned = /^admit=(sha256:[0-9a-f]{64}|[0-9A-Za-z_-]{32,4096})$/u.exec(fragment);
  if (scanned?.[1]) {
    history.replaceState(history.state, '', location.pathname + location.search);
    void admitScanned(scanned[1]);
  }
  const bridge = (typeof window !== 'undefined' ? window : {}) as unknown as {
    __tendrilOpenInvites?: () => void;
    __tendrilHostKeyChanged?: () => Promise<unknown>;
  };
  const openInvitesBridge = typeof onAttention === 'function' ? () => { attention(); inviteForm.scrollIntoView?.({ block: 'center', behavior: 'smooth' }); } : null;
  if (openInvitesBridge && typeof window !== 'undefined') bridge.__tendrilOpenInvites = openInvitesBridge;
  // The share window let the host keep a key to this page: this device admits it now
  const hostKeyChanged = () => call('admission.hostKey');
  if (typeof window !== 'undefined') bridge.__tendrilHostKeyChanged = hostKeyChanged;
  return Object.freeze({
    get state() { return state; },
    close() {
      closed = true; if (typeof stopCameBack === 'function') stopCameBack(); void removing?.then(({ view }) => view.close()); clearTimeout(graceTimer); homeSharing?.close(); passkeyControl?.close(); nameLine?.close(); waitingLine?.close(); stop();
      if (openInvitesBridge && typeof window !== 'undefined' && bridge.__tendrilOpenInvites === openInvitesBridge) delete bridge.__tendrilOpenInvites;
      if (bridge.__tendrilHostKeyChanged === hostKeyChanged) delete bridge.__tendrilHostKeyChanged;
    },
  });
}
