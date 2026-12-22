// Page globals the kit and templates share with the runtime shell (runtime/src/types.ts).
import type {} from '@tendriller/core/browser';

declare global {
  /**
   * An element of the page's own markup, found by id or selector: an HTMLElement that may also be a
   * form control or a link (value, checked, disabled, open, href, src, type, files). The markup is
   * ours, so such a lookup is not checked against the element's tag.
   */
  /**
   * The page's public `configuration.json`: what the host and the build state for the page. Fields
   * a given page lacks are undefined; pages may carry more than these.
   */
  interface PageConfiguration {
    applicationId: string;
    pageId?: string;
    serviceOrigin?: string;
    page_url?: string;
    homeUrl?: string;
    /** The page's own parameters (`tendril.json` "params"). */
    params?: Record<string, any>;
    /** Declarative options for the page Worker (`tendril.json` "worker"). */
    worker?: Record<string, any>;
    privateLog?: boolean;
    privateApp?: boolean;
    /** `false` when the tab has no WebRTC. */
    rtc?: boolean;
    sandbox?: boolean;
    paranoid?: boolean;
    transitoryRoom?: boolean;
    passkey?: any;
    homeSetup?: any;
    theme_color?: string;
    optionalAnalysisPeer?: any;
    /** An ephemeral page's deletion time. */
    expiresAt?: number | null;
    forkHandoff?: { requestId: string; sourceOrigin: string; parentLogId: string; parentUrl?: string; mode: 'closed' | 'open'; label: string; keepParentWriters?: boolean; lifetime?: 'ephemeral' | 'ad_hoc'; starter: 'clean' | 'state' | 'follow' };
    forkReceiverPresent?: boolean;
    [key: string]: any;
  }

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
    readonly configuration: Record<string, any> | null;
    /** The branches this device can read, newest release of each. */
    readonly available: readonly { readonly branch: string; readonly [key: string]: unknown }[];
    readonly files: readonly string[];
    readonly lazy: readonly string[];
    readonly sharedModules: Record<string, any>;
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

  /** An element found by selector or id: the form-control properties its markup may give it, which a cast to the exact element type still fits. */
  type PageElement = HTMLElement & {
    value?: string; checked?: boolean; disabled?: boolean; open?: boolean; href?: string; src?: string;
    type?: string; files?: FileList; name?: string; placeholder?: string; selectionStart?: number; selectionEnd?: number;
  };

  interface Window {
    /** The runtime's boot configuration, inlined in the page's document (runtime/src/types.ts `TendrilConfig`). */
    __TENDRIL__?: { base?: string; [key: string]: unknown };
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

declare module '@tendriller/core/contract' {
  interface RuntimeApi {
    /** Set by the private-app loader while an encrypted branch of the page runs. */
    privateApp?: PrivateAppApi;
  }
}
