// Page globals the kit and templates share with the runtime shell (runtime/src/types.ts).
import type {} from '@tendriller/core/browser';

declare global {
  interface Window {
    /** Set by the private app loader before it imports the app (private-app-loader.mjs). */
    __TENDRIL_PRIVATE__?: { configuration?: unknown; moduleBaseUrl?: string; registerDefinition?(definition: unknown): void; registerObservations?(observations: unknown): void; [key: string]: unknown };
    /** What a private boot tried, for diagnosis (private-app-loader.mjs). */
    __TENDRIL_PRIVATE_BOOT__?: Record<string, unknown> & { rememberError?: string };
    /** The page's invites dialog, opened from the runtime shell's share menu (devices-view.mjs). */
    __tendrilOpenInvites?: () => void;
    /** The page's forks panel, opened from the runtime shell (desktop dock.mjs). */
    __tendrilOpenForks?: () => void;
  }
}

