import { createDirectP2pPanel as createSharedDirectP2pPanel, parseDirectP2pHash } from '@tendriller/kit/helpers/direct-p2p';
import { toast } from './desktop-design.mjs';

/**
 * Collapsible 2-step "Direct P2P (Zero-Server)" handshake panel inside the Network popover.
 * Delegates to `@tendriller/kit/helpers/direct-p2p` (shared across all Tendriller pages).
 */
export function createDirectP2pPanel({ session, onChanged = () => {} }) {
  return createSharedDirectP2pPanel({
    session,
    initialToken: parseDirectP2pHash(),
    onChanged,
    onToast: (msg, opts) => toast(msg, opts),
  });
}
