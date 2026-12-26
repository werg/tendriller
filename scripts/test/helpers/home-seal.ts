import { decodeLogValue, encodeLogValue } from '@chronolog/peer-session/log-service';
import type { HomeSeal, HomeSealAnswer, HomeSealRef, HomeSealRoute } from '../../../session/log-home-keyring.ts';

export type { HomeSeal, HomeSealAnswer, HomeSealRef, HomeSealRoute };

export interface HomeSealPutInput extends HomeSeal {
  readonly replaces: string | null;
}

export interface HomeSealSlot {
  readonly seal: HomeSeal | null;
  hint(): HomeSealRef | null;
  opened<T extends Record<string, unknown>>(params: T & { homeSeal?: HomeSeal | null }): Omit<T, 'homeSeal'>;
  request(request: Request): Promise<Request>;
  route: HomeSealRoute;
  respond(request: Request): Promise<Response>;
}

// The page's Home seal as the host keeps it (server/src/log-service.ts `storeHomeSeal`): a write
// replaces it only while it still names the keyring the writer saw (`replaces`), and answers
// `{ stored, seal }` with the keyring and inbox of the seal held after the call.
export function homeSealSlot(): HomeSealSlot {
  let seal: HomeSeal | null = null;
  const hint = (): HomeSealRef | null => seal && { keyring: seal.keyring, inbox: seal.inbox };
  const put = ({ keyring, inbox, box, replaces }: HomeSealPutInput): HomeSealAnswer => {
    if (replaces === undefined) throw Error('a Home seal names the keyring it replaces');
    if ((seal?.keyring ?? null) !== replaces) return { stored: false, seal: hint() };
    seal = { keyring, inbox, box };
    return { stored: true, seal: hint() };
  };
  const route = (async (body?: HomeSealPutInput) => body === undefined ? seal : put(body)) as HomeSealRoute;
  return {
    get seal() { return seal; },
    /** What `log/page` names to an owner or managing agent (`homeSeal`). */
    hint,
    /** The seal that came with the request that made the page's log (`openLog`), or null: takes it off the request. */
    opened<T extends Record<string, unknown>>({ homeSeal = null, ...params }: T & { homeSeal?: HomeSeal | null }): Omit<T, 'homeSeal'> {
      seal = homeSeal;
      return params;
    },
    /** The same for a request to the host's log service. */
    async request(request: Request): Promise<Request> {
      if (!new URL(request.url).pathname.endsWith('/_tendril/log/openLog')) return request;
      const bytes = new Uint8Array(await request.arrayBuffer());
      const decoded = decodeLogValue(bytes) as (Record<string, unknown> & { homeSeal?: HomeSeal | null })[];
      const encoded = encodeLogValue([this.opened(decoded[0])]);
      return new Request(request.url, { method: 'POST', headers: request.headers, body: encoded as BodyInit });
    },
    /** `openLogPage`'s `homeSeal` route. */
    route,
    /** The `_tendril/log/home-seal` route: GET reads, PUT replaces. */
    respond: async (request: Request) => Response.json(request.method === 'PUT' ? put(await request.json() as HomeSealPutInput) : { seal }),
  };
}
