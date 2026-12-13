import { participantIdentity, freshPrincipal } from './access';
import type { Principal } from './access';
import { HttpError } from './http';
import type { Tendril } from './tendril';
import { handleRealtimeIce } from './realtime';

/** The page's one peer route: the ICE policy (`peers/ice`, STUN plus TURN within the owner's plan). */
export const PEER_ROUTE = /^peers\/ice$/;

export async function handlePeers(t: Tendril, req: Request, _url: URL, path: string, principal: Principal): Promise<Response> {
  try { participantIdentity(t, principal); }
  catch { throw new HttpError(403, 'forbidden', 'ICE servers require an authorized page or agent identity'); }
  if (!await freshPrincipal(t, principal)) throw new HttpError(403, 'forbidden', 'ICE servers require an authorized page or agent identity');
  if (path === 'peers/ice') return handleRealtimeIce(t, req, principal);
  throw new HttpError(404, 'not_found');
}
