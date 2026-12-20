export type DirectP2pExtensionsCaller = { call?: (name: string, args: unknown[]) => Promise<unknown> };

let attachedExtensions: DirectP2pExtensionsCaller | null = null;
const readyListeners = new Set<() => void>();

/** Attach the page owner's extensions from `runtime/src/device.ts` so every page gets Direct P2P. */
export function attachDirectP2pExtensions(extensions: DirectP2pExtensionsCaller | null | undefined): void {
  if (!extensions) {
    attachedExtensions = null;
    return;
  }
  if (typeof extensions.call !== "function") return;
  attachedExtensions = extensions;
  for (const listener of readyListeners) {
    try { listener(); } catch { /* Listener errors cannot break attach. */ }
  }
}

export function onDirectP2pReady(listener: () => void): () => void {
  readyListeners.add(listener);
  return () => { readyListeners.delete(listener); };
}

const openListeners = new Set<(token: string) => void>();

/** `api.openDirectP2p(token?)`: ask the page's Sync & connections dialog to show the Direct P2P card. */
export function requestDirectP2pOpen(token = ""): void {
  for (const listener of openListeners) {
    try { listener(String(token ?? "")); } catch { /* Listener errors cannot break the request. */ }
  }
}

export function onDirectP2pOpenRequest(listener: (token: string) => void): () => void {
  openListeners.add(listener);
  return () => { openListeners.delete(listener); };
}

export function getAttachedDirectP2pExtensions(): DirectP2pExtensionsCaller | null {
  return typeof attachedExtensions?.call === "function" ? attachedExtensions : null;
}
