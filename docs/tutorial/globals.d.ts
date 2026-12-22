// Page globals the kit and templates share with the runtime shell (runtime/src/types.ts).
import type {} from '@tendriller/core/browser';
import type { PageConfiguration as ShippedPageConfiguration } from './shared/helpers/boot-fetch.mjs';

declare global {
  /** The page's public `configuration.json` (helpers/boot-fetch.mjs states it). */
  interface PageConfiguration extends ShippedPageConfiguration {}

  /**
   * What the private-app loader (helpers/private-app-loader.mjs) exposes as `window.tendril.privateApp`
   * while an encrypted branch of the page runs: that branch, its tree and its assets.
   */
  interface PrivateAppApi {
    readonly branch: string;
    readonly group: string;
    readonly treeRoot: string;
    readonly moduleBaseUrl: string;
    readonly params: Readonly<Record<string, unknown>>;
    readonly configuration: Record<string, unknown> | null;
    /** The branches this device can read, newest release of each. */
    readonly available: readonly { readonly branch: string; readonly [key: string]: unknown }[];
    readonly files: readonly string[];
    readonly lazy: readonly string[];
    readonly sharedModules: Record<string, unknown>;
    readAsset(path: string): Promise<Uint8Array | null>;
    assetUrl(path: string): Promise<string | null>;
    switchBranch(branch: string): void;
    readonly definition: unknown;
    registerDefinition(definition: unknown): void;
    registerObservations(observations: unknown): void;
    takeOwner(options?: { applicationId?: string }): unknown;
  }

  interface Navigator {
    /** The Network Information API (not in the DOM lib): present in Chromium, absent in Safari and Firefox. */
    readonly connection?: { readonly saveData?: boolean; readonly effectiveType?: string };
  }

  /** An element found by selector or id (helpers/page-element.mjs states it). */
  type PageElement = import('./shared/helpers/page-element.mjs').PageElement;

  interface Window {
    /** The runtime's boot configuration, inlined in the page's document (runtime/src/types.ts `TendrilConfig`). */
    __TENDRIL__: import('../../runtime/src/types').TendrilConfig;
    /** Set by the private app loader before it imports the app (private-app-loader.mjs). */
    __TENDRIL_PRIVATE__?: { configuration?: unknown; moduleBaseUrl?: string; registerDefinition?(definition: unknown): void; registerObservations?(observations: unknown): void; [key: string]: unknown };
    /** Tests (and a developer) set these to run the tunnel preview without the isolated preview origin (project-hub page). */
    __tendrilTunnelMode?: 'bridge' | 'direct';
    __tendrilTunnelPreviewOrigin?: string;
    /** What a private boot tried, for diagnosis (private-app-loader.mjs). */
    __TENDRIL_PRIVATE_BOOT__?: Record<string, unknown> & { rememberError?: string };
    /** The page's invites dialog, opened from the runtime shell's share menu (devices-view.mjs). */
    __tendrilOpenInvites?: () => void;
    /** The page's forks panel, opened from the runtime shell (desktop dock.mjs). */
    __tendrilOpenForks?: () => void;
  }

  // The kit queries its own markup: a selector that is not a bare tag name finds a PageElement, the
  // element the markup says it is (the lib's default is Element, which has no dataset, hidden, focus or
  // style, and a selector cannot say "a button"). Where code needs the exact type it casts. Overloads
  // declared later in a merged interface are tried first, so the tag-name overloads repeat the lib's.
  interface ParentNode {
    querySelector<K extends keyof HTMLElementTagNameMap>(selectors: K): HTMLElementTagNameMap[K] | null;
    querySelector<K extends keyof SVGElementTagNameMap>(selectors: K): SVGElementTagNameMap[K] | null;
    querySelector<E extends Element = PageElement>(selectors: string): E | null;
    querySelectorAll<K extends keyof HTMLElementTagNameMap>(selectors: K): NodeListOf<HTMLElementTagNameMap[K]>;
    querySelectorAll<K extends keyof SVGElementTagNameMap>(selectors: K): NodeListOf<SVGElementTagNameMap[K]>;
    querySelectorAll<E extends Element = PageElement>(selectors: string): NodeListOf<E>;
  }
  interface Document {
    getElementById(elementId: string): PageElement | null;
  }
  interface Element {
    closest<K extends keyof HTMLElementTagNameMap>(selector: K): HTMLElementTagNameMap[K] | null;
    closest<K extends keyof SVGElementTagNameMap>(selector: K): SVGElementTagNameMap[K] | null;
    closest<E extends Element = PageElement>(selectors: string): E | null;
  }
}

declare module '../../contract/index-types.mjs' {
  interface RuntimeApi {
    /** Set by the private-app loader while an encrypted branch of the page runs. */
    privateApp?: PrivateAppApi;
  }
}
