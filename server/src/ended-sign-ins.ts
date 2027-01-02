/**
 * Sign-ins that the log has not seen yet, of accounts the host lets in no more: a membership that
 * ended, or an agent the page no longer grants. Chronolog asks the host about an account its
 * devices already have on the log (`suspendedAccount`); an entry or an upload that brings a fresh
 * sign-in names its account itself, and is refused here. Whom an administrator removed is banned
 * on the log (session/log-removal.ts), which refuses them by itself.
 */
import { decodeEntry, readEntry } from './log-authority';

const ENDED = { ok: false as const, code: 'PRINCIPAL_SUSPENDED' as const, reason: 'PRINCIPAL_SUSPENDED: what let this account in has ended' };
type Upload = { readonly body?: { readonly credential?: { readonly accountId?: unknown } | null } };
type EntryItem = { readonly entry?: unknown };

/** The accounts an encoded entry signs in as. */
function signsInAs(raw: unknown): readonly string[] {
  if (!(raw instanceof Uint8Array)) return [];
  try {
    const { says, notes } = readEntry(decodeEntry(raw));
    return [...says, ...notes]
      .filter(s => s.relation === 'join' || s.relation === 'credential')
      .map(({ value }) => {
        if (Array.isArray(value)) return value[0];
        const named = value as { account?: unknown; accountId?: unknown } | null | undefined;
        return named?.account ?? named?.accountId;
      })
      .filter((account): account is string => typeof account === 'string');
  } catch {
    return []; // Malformed: the service refuses it
  }
}

/** Run a call on the log without what signs in an account for which `ended` is true: that part is answered with the refusal. */
export async function withoutEndedSignIns(
  ended: (account: string) => boolean,
  method: string,
  args: readonly unknown[],
  call: (args: readonly unknown[]) => Promise<unknown>,
): Promise<unknown> {
  const refused = (item: EntryItem | undefined): boolean => signsInAs(item?.entry).some(ended);
  const uploadRefused = (upload: Upload | undefined): boolean => {
    const account = upload?.body?.credential?.accountId;
    return typeof account === 'string' && ended(account);
  };
  if (method === 'putContent' && uploadRefused(args[0] as Upload)) throw Error(ENDED.reason);
  if (method === 'selfAdmit' && refused(args[1] as EntryItem)) return ENDED;
  const input = args[1] as { items?: readonly EntryItem[]; entries?: readonly EntryItem[]; content?: Upload } | undefined;
  if (method === 'submitEntries' && Array.isArray(input?.items)) {
    if (uploadRefused(input.content)) return input.items.map(() => ENDED);
    const out = input.items.map(refused);
    if (out.includes(true)) {
      const kept = input.items.filter((_, i) => !out[i]);
      const results = kept.length ? [...await call([args[0], { ...input, items: kept }, ...args.slice(2)]) as readonly unknown[]] : [];
      return out.map(isOut => (isOut ? ENDED : results.shift()));
    }
  }
  if (method === 'submitTogether' && Array.isArray(input?.entries)) {
    const index = uploadRefused(input.content) ? 0 : input.entries.findIndex(refused);
    if (index >= 0) return { ok: false, index, code: ENDED.code, reason: ENDED.reason };
  }
  return call(args);
}
