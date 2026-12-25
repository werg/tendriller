/**
 * Which browser holds which device key on this page, as far as this host saw it: noted when a signed-in
 * browser opens the page's log or has its device attested, and never changed after, so no browser can
 * put its own key under another's. Only the page owner's devices are noted, and only that person is told
 * (their Home, removing a device): the notes go with the page, or when it changes hands
 * (page-session-revocation.ts).
 */
import { closeHeldSockets, pageLogRegisters } from './log-service';
import type { Principal } from './access';
import { holdNotaryDevices } from './notary-log';
import { deviceSubjectOf, principalOfSubject } from './log-authority';
import type { Tendril } from './tendril';

/** The browser a page sign-in was made on. */
export function browserOfSession(t: Tendril, sessionHash: string | null | undefined): string | null {
  return sessionHash ? t.db.one<{ browser: string | null }>('SELECT browser FROM page_sessions WHERE hash=?', sessionHash)?.browser ?? null : null;
}

/** Note that this sign-in's browser holds the device with this ML-DSA-65 key (keyed by PrincipalId). */
export function noteDeviceBrowser(t: Tendril, principal: Principal, deviceHex: string): void {
  if (principal.kind !== 'page' || !principal.accountId || principal.accountId !== t.db.get<string | null>('owner_account', null)) return;
  const browser = browserOfSession(t, principal.sessionHash);
  if (browser === null) return;
  const id = principalOfSubject(deviceSubjectOf(deviceHex));
  t.db.run('INSERT INTO device_browsers (device, account_id, browser, noted_at) VALUES (?, ?, ?, ?) ON CONFLICT DO NOTHING', id, principal.accountId, browser, t.now());
}

/** The account's devices noted here, by their PrincipalId on the log. */
export function deviceBrowsers(t: Tendril, accountId: string): Map<string, { browser: string; notedAtMs: number }> {
  return new Map(t.db.all<{ device: string; browser: string; noted_at: number }>('SELECT device, browser, noted_at FROM device_browsers WHERE account_id=?', accountId)
    .map(row => [principalOfSubject(deviceSubjectOf(row.device)), { browser: row.browser, notedAtMs: row.noted_at }]));
}

/**
 * Hold devices of the page owner's account at the door, at the owner's request: the host refuses
 * their calls from now until the page's log has removed them, which decides for good. They may know the
 * secret of the page's Home keyring (`homeKeyring`) too: only Home acts with it until it is renewed.
 */
export async function holdOwnerDevices(t: Tendril, accountId: string, browser: string | null, keys: readonly string[], homeKeyring: string | null = null): Promise<string[]> {
  const regs = await pageLogRegisters(t);
  if (!regs) return [];
  const noted = deviceBrowsers(t, accountId);
  const targetIds = new Set(keys.map(k => principalOfSubject(deviceSubjectOf(k))));
  const own = [...regs.accounts].filter(([key, account]) => account === accountId && !regs.revoked.has(key)).map(([key]) => key);
  const held = own.filter(key => targetIds.has(key) || (browser !== null && noted.get(key)?.browser === browser));
  if (held.length || homeKeyring) {
    await holdNotaryDevices(t.env, t.tid, held, homeKeyring, key => !regs.revoked.has(principalOfSubject(deviceSubjectOf(key))));
    closeHeldSockets(t, homeKeyring ? [...held, homeKeyring] : held);
  }
  return held;
}
