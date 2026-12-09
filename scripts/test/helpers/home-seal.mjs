// The page's Home seal as the host keeps it (server/src/log-service.ts `storeHomeSeal`): a write
// replaces it only while it still names the keyring the writer saw (`replaces`), and answers
// `{ stored, seal }` with the keyring and inbox of the seal held after the call.
export function homeSealSlot() {
  let seal = null;
  const hint = () => seal && { keyring: seal.keyring, inbox: seal.inbox };
  const put = ({ keyring, inbox, box, replaces }) => {
    if (replaces === undefined) throw Error('a Home seal names the keyring it replaces');
    if ((seal?.keyring ?? null) !== replaces) return { stored: false, seal: hint() };
    seal = { keyring, inbox, box };
    return { stored: true, seal: hint() };
  };
  return {
    get seal() { return seal; },
    /** What `log/page` names to an owner or managing agent (`homeSeal`). */
    hint,
    /** `openLogPage`'s `homeSeal` route. */
    route: async body => body === undefined ? seal : put(body),
    /** The `_tendril/log/home-seal` route: GET reads, PUT replaces. */
    respond: async request => Response.json(request.method === 'PUT' ? put(await request.json()) : { seal }),
  };
}
