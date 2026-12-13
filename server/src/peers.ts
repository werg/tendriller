import { participantIdentity, freshPrincipal } from './access';
import type { Principal } from './access';
import { HttpError } from './http';
import type { Tendril } from './tendril';
import { handleRealtimeIce, handleRealtimeSfu } from './realtime';

/**
 * The page's peer routes: the ICE policy (`peers/ice`: STUN, TURN within the owner's plan, and
 * whether the call SFU is available) and the call SFU's control plane (`peers/sfu/*`, Cloudflare
 * Realtime, used by the call room once a call outgrows its direct mesh).
 */
export const PEER_ROUTE = /^peers\/(?:ice|sfu\/(?:room|sessions|tracks|renegotiate|close|heartbeat))$/;

export async function handlePeers(t: Tendril, req: Request, url: URL, path: string, principal: Principal): Promise<Response> {
  try { participantIdentity(t, principal); }
  catch { throw new HttpError(403, 'forbidden', 'ICE servers require an authorized page or agent identity'); }
  if (!await freshPrincipal(t, principal)) throw new HttpError(403, 'forbidden', 'ICE servers require an authorized page or agent identity');
  if (path === 'peers/ice') return handleRealtimeIce(t, req, principal);
  if (path.startsWith('peers/sfu/')) return handleRealtimeSfu(t, req, url, path.slice('peers/sfu/'.length), principal);
  throw new HttpError(404, 'not_found');
}
