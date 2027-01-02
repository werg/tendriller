import type { WireContracts } from './wire.mjs';
export type { WireContracts } from './wire.mjs';
export type Json = null | boolean | number | string | Json[] | { [key: string]: Json };
export interface ValidationIssue { path: string; message: string }
/** What a `catch` value may carry (`catch` gives `unknown`): every field is read as if it were missing. */
export type Caught = {
  readonly code?: string;
  readonly status?: number;
  readonly name?: string;
  readonly message?: string;
  readonly cause?: unknown;
} | null | undefined;
/** Optional timing span tracer installed at `globalThis[Symbol.for('tendriller.trace')]`. */
export interface Tracer {
  span<T>(name: string, run: () => T): T;
}
export type PublicError = WireContracts['error'];
export type ErrorResponse = WireContracts['errorResponse'];
export type Role = 'owner' | 'guest' | 'display';
export type AgentRegistration = WireContracts['agentRegistration'];
export type AgentPageCreate = WireContracts['agentPageCreate'];
export type ServiceDescriptor = WireContracts['serviceDescriptor'];
export interface RuntimeErrorEntry {
  readonly id: string;
  readonly at: number;
  readonly kind: "error" | "unhandledrejection" | "report";
  readonly message: string;
  readonly source?: string;
  readonly line?: number;
  readonly column?: number;
  readonly stack?: string;
  readonly context?: string;
}
export interface RuntimeErrors {
  list(): RuntimeErrorEntry[];
  on(listener: (entry: RuntimeErrorEntry) => void): () => void;
  report(error: unknown, context?: string): RuntimeErrorEntry;
  clear(): void;
}
export interface RuntimeLocalEventMap { ready: void; application_ready: void; capabilities: CapabilityReport; sensors: SensorStatus; sensors_stopped: { count: number }; error: RuntimeErrorEntry; session: "active" | "expired"; storage_notice: { visible: boolean } }
export interface PublicationAsset { path: string; sha256: string; type: string }
export interface RuntimeArtifactFeatures {
  speech: { model: string; url: string; sha256: string; size?: number; total_size?: number; languages?: string[];
    engine: { script: string; script_sha256: string; script_size?: number; wasm: string; wasm_sha256: string; wasm_size?: number } } | null;
  tinyasr?: {
    model: string; default_pack: string; total_size: number; languages: readonly string[];
    engine: {
      wasm: string; wasm_sha256: string; wasm_size: number;
      wasm_relaxed: string; wasm_relaxed_sha256: string; wasm_relaxed_size: number;
      vad: string; vad_sha256: string; vad_size: number;
    };
    default_pack_meta: { id: string; url: string; sha256: string; size: number; languages: readonly string[] };
  } | null;
  wakeword?: {
    engine: string; version: string; default_model: string; engine_size: number;
    ort: {
      script: string; script_sha256: string; script_size: number;
      glue: string; glue_sha256: string; glue_size: number;
      wasm: string; wasm_sha256: string; wasm_size: number;
    };
    models: readonly {
      id: string; label: string; phrase: string; url: string; sha256: string; size: number; threshold: number; debounceSec: number;
    }[];
  } | null;
  atlasTts?: {
    model: string; sample_rate: number; total_size: number; languages: readonly string[];
    wasm: { path: string; sha256: string; size: number };
    weights: { url: string; sha256: string; size: number; source: string };
    front: { url: string; sha256: string; size: number; source: string };
  } | null;
}
export type PublicationUpdatePhase = "current" | "applying" | "deferred" | "pinned";
export interface PublicationUpdate {
  readonly version: number | null;
  readonly kind?: "hot-swapped" | "reload" | "reverted";
  readonly phase?: PublicationUpdatePhase;
  readonly reasons?: readonly string[];
  readonly publication?: PublicationManifest | null;
  readonly changedPaths?: readonly string[];
}
export interface SlotContext<T = Record<string, unknown>> {
  readonly name: string;
  readonly path: string;
  readonly version: number;
  readonly publication: PublicationManifest | null;
  /** Aborted automatically just before unmount or live hot-swap. */
  readonly signal: AbortSignal;
  /** Ephemeral in-memory map preserved across live hot-swaps of this slot and cleared on dispose. */
  readonly slotState: Map<string, unknown>;
  /** Application-supplied services (e.g. session, signals, rtc, runtime). */
  readonly app: T;
}
export interface SlotModule<T = Record<string, unknown>> {
  mount(root: HTMLElement | ShadowRoot, ctx: SlotContext<T>): void | (() => void | Promise<void>) | Promise<void | (() => void | Promise<void>)>;
}
export interface MountSlotOptions<T = Record<string, unknown>> {
  /** Relative ES module path inside the publication (e.g. "slots/stage.mjs"). */
  readonly module: string;
  /** Additional relative file paths or directory prefixes (ending in "/") owned by this slot that may change without forcing a page reload. */
  readonly owns?: readonly string[];
  /** Passed as `ctx.app` to the slot's `mount()`. */
  readonly context?: T;
  /** "shadow" (default) isolates CSS & DOM inside an open ShadowRoot; "light" mounts directly in the container. */
  readonly isolation?: "shadow" | "light";
  readonly onSwap?: (info: { readonly name: string; readonly path: string; readonly version: number; readonly publicationId: string | null; readonly hash: string | null; readonly initial: boolean }) => void;
  readonly onError?: (error: unknown, info: { readonly name: string; readonly path: string; readonly version: number; readonly phase: "import" | "mount" | "unmount" }) => void;
}
export interface MountedSlot {
  readonly name: string;
  readonly path: string;
  readonly version: number;
  readonly publicationId: string | null;
  select(modulePath: string): Promise<void>;
  reload(): Promise<void>;
  dispose(): Promise<void>;
}
export interface FacetDescriptor {
  readonly id: string;
  readonly title: string;
  readonly module: string;
  readonly description?: string;
  /** Optional roles this facet is designed for (e.g. ["owner", "guest", "display"]). */
  readonly roles?: readonly Role[];
}
export interface FacetsManifest {
  readonly default: string;
  /**
   * Optional declarative routing rules mapping selectors to a facet id.
   * Supported keys: "role:<owner|guest|display>", "form:<phone|tablet|desktop>",
   * "role:<role>+form:<form>", "participant:<id>", "device:<id>".
   */
  readonly defaultFor?: Readonly<Record<string, string>>;
  readonly facets: readonly FacetDescriptor[];
}
export interface FacetBindingSource {
  /** Return the currently assigned facet id for this device/participant/role, or null for default routing. */
  resolve(): string | null;
  /** Subscribe to live binding changes (e.g. Chronolog session updates); returns unsubscribe fn. */
  onChange(listener: () => void): () => void;
}
export interface MountFacetsOptions<T = Record<string, unknown>> {
  /** Relative path to a JSON facets manifest in the publication (default "facets.json") or an inline manifest object. */
  readonly manifest?: string | FacetsManifest;
  /** Query parameter carrying the active facet id in shareable URLs (default "view"). */
  readonly param?: string;
  /** Optional fallback facet id overriding manifest.default when no URL parameter is present. */
  readonly defaultFacet?: string;
  /** Viewer role override (defaults to `tendril.identity.role`). */
  readonly role?: Role;
  /** Optional authenticated participant identifier (e.g. account id or @handle) for `participant:` routing. */
  readonly participantId?: string;
  /** Optional device identifier (e.g. signing public key) for `device:` routing. */
  readonly deviceId?: string;
  /** Optional device form factor override ("phone" | "tablet" | "desktop"); auto-detected from viewport when omitted. */
  readonly formFactor?: "phone" | "tablet" | "desktop";
  /** Optional live per-participant / per-device Chronolog view binding source. */
  readonly bindings?: FacetBindingSource;
  /** Remember explicit manual facet switches on this device in localStorage (default false). */
  readonly rememberDevice?: boolean;
  /** Additional relative file paths or directory prefixes owned by these facets. */
  readonly owns?: readonly string[];
  readonly context?: T;
  readonly isolation?: "shadow" | "light";
  readonly onChange?: (state: { readonly current: FacetDescriptor; readonly facets: readonly FacetDescriptor[] }) => void;
  readonly onSwap?: MountSlotOptions<T>["onSwap"];
  readonly onError?: MountSlotOptions<T>["onError"];
}
export interface MountedFacets {
  readonly current: FacetDescriptor;
  list(): readonly FacetDescriptor[];
  /** Facets available to the current viewer role (omitting facets restricted to other roles). */
  visible(): readonly FacetDescriptor[];
  select(id: string, options?: { readonly replace?: boolean }): Promise<void>;
  url(id: string, options?: { readonly pinned?: boolean }): string;
  onChange(listener: (state: { readonly current: FacetDescriptor; readonly facets: readonly FacetDescriptor[] }) => void): () => void;
  dispose(): Promise<void>;
}
export interface PublicationManifest {
  id: string; base: string;
  /** Canonical authored root entry, identical for every document in this publication. */
  entry: string;
  runtime: { version: string; id?: string; base: string; assets?: PublicationAsset[]; features?: RuntimeArtifactFeatures };
  assets: PublicationAsset[];
}
/** What a page that is not paranoid trades, for a viewer who prefers paranoid pages. */
export interface ParanoiaNotice {
  readonly notice: readonly string[];
}
/** Paths relative to the publication base (`publication.base`). */
export interface RuntimeBootHints {
  readonly worker: string;
  readonly wasm: readonly string[];
  /** The shared SDK files a private page loads before it shows anything, under `base` (scripts/lib/page-boot.ts). */
  readonly shared?: {
    readonly base: string;
    readonly shell: readonly string[];
    readonly worker: readonly string[];
    readonly app: readonly string[];
  };
}
/** Published branch metadata injected by the host on multi-branch pages. */
export interface BranchRuntimeInfo {
  readonly id: string;
  readonly base: string;
  readonly defaultBranch: string;
  readonly isPersonal: boolean;
  readonly readable: readonly string[];
}
/** The JSON Schema subset the contract is written in and `validateSchema` checks. */
export interface JsonSchema {
  readonly $ref?: string;
  readonly type?: string | readonly string[];
  readonly const?: unknown;
  readonly enum?: readonly unknown[];
  readonly anyOf?: readonly JsonSchema[];
  readonly properties?: Readonly<Record<string, JsonSchema>>;
  readonly required?: readonly string[];
  readonly additionalProperties?: boolean | JsonSchema;
  readonly propertyNames?: JsonSchema;
  readonly maxProperties?: number;
  readonly items?: JsonSchema;
  readonly minItems?: number;
  readonly maxItems?: number;
  readonly minLength?: number;
  readonly maxLength?: number;
  readonly pattern?: string;
  readonly minimum?: number;
  readonly maximum?: number;
  readonly 'x-well-formed-unicode'?: boolean;
  readonly 'x-canonical-nfc'?: boolean;
}
export type RuntimeConfiguration = {
  id: string; base: string; version: number;
  features: RuntimeArtifactFeatures & { shared_by: string };
  application: import("./application.ts").ApplicationSelection;
  /** Published branch metadata for this document load. */
  branch?: BranchRuntimeInfo;
  /** Owner pages only: draw the page's icon SVGs into 512px PNGs for Android home-screen installs. */
  iconRaster?: { key: string };
  /** Trusted service ML-DSA-65 public keys for verifying signed system broadcasts. */
  broadcastKeys?: import("./broadcasts.ts").BroadcastPublicKey[];
  /** Latest active system broadcast sequence number (omitted or 0 when no broadcasts are active, avoiding eager page fetches). */
  broadcastLatestSeq?: number;
  /** Authenticated access role of the current page load ("owner" | "guest" | "display"). */
  viewerRole?: Role;
  /** Whether this page was served to a visitor without an account; its saved copy asks the host again before it opens. */
  signedOut?: boolean;
  /** Optional default facet id bound to the share/invite link that opened this page. */
  defaultView?: string;
  /**
   * The entry document's page Worker and the WASM it compiles at start, from the build's boot
   * hints. The runtime starts that Worker as soon as it runs and hands it to the first
   * `new Worker(<same URL>, { type: "module" })`.
   */
  boot?: RuntimeBootHints;
  /**
   * Only in the signed-in viewer's own navigated document, when their account prefers paranoid
   * pages and this page is not paranoid: what the page trades (the runtime shows a notice).
   */
  paranoia?: ParanoiaNotice;
  /** Optional shared static runtime base (`https://static.<PAGE_BASE_DOMAIN>/_tendril/runtime/<id>/`). */
  sharedRuntimeBase?: string;
  /** The approval window's own origin. Without one the window is on the service's. */
  approvalOrigin?: string;
  /** The host's own name and its word for a page, when it is not called Tendriller. */
  brand?: { readonly name: string; readonly page: string };
} & (
  /** Decoded logical path of this document, independently of the publication's root entry. */
  { publication: PublicationManifest; documentPath: string }
  | { publication?: undefined; documentPath: null }
);
/** Automatic core kinds plus application-defined cooperative resource kinds. */
export type SensorKind = "camera" | "microphone" | "screen" | "location" | "motion" | (string & {});
export type ResourcePhase = "pending" | "active" | "stopping" | "failed";
export interface RegisteredSensorOptions {
  /** Use a capability key (for example bluetooth or wake_lock) when one exists. */
  kind: string;
  /** Human-readable, local-only label displayed in Page options. */
  label?: string;
  /** Defaults to pending: register before starting a browser chooser/acquisition. */
  state?: ResourcePhase;
  /** Called at most once, after signal invalidation. Return asynchronous cleanup. */
  stop(): void | Promise<void>;
}
export interface RegisteredSensorHandle {
  readonly signal: AbortSignal;
  /** Ignored after cancellation; cannot revive an old acquisition. */
  setState(state: ResourcePhase): void;
  /** Abort and run cleanup at most once. Repeated disposal preserves failures; explicitly acknowledge only after manual recovery. */
  unregister(options?: { acknowledgeFailure: true }): void;
}
export interface RegisteredSensorStatus {
  readonly id: string;
  readonly kind: string;
  readonly label?: string;
  readonly state: ResourcePhase;
}
export interface SensorStatus {
  /** Observed use, a recent location fix, and custom resources in the active phase. */
  active: SensorKind[];
  /** Wrapped acquisitions and custom resources in the pending phase. */
  pending: SensorKind[];
  /** Present only while custom registrations exist, including stopping/failed cleanup. */
  resources?: RegisteredSensorStatus[];
}
export interface WakeLockOptions {
  label?: string;
  /** Re-acquire automatically when returning to visible while this lease remains open. Defaults to false. */
  autoReacquire?: boolean;
}
export interface WakeLockLease {
  readonly supported: boolean;
  readonly active: boolean;
  release(): Promise<void>;
}
export interface SharedPayload {
  title?: string;
  text?: string;
  url?: string;
  files: File[];
}
export interface RuntimeShareTarget {
  /** Consume any pending Web Share Target payload (from ?_shared=<id>), deleting it from local cache and cleaning the URL. */
  consume(): Promise<SharedPayload | null>;
  /** Subscribe to an incoming share payload; invokes immediately if one is already pending. */
  onShare(listener: (payload: SharedPayload) => void): () => void;
}
export interface NotificationStatus {
  state: "unsupported" | "install_required" | "prompt" | "granted" | "denied";
  subscribed: boolean;
}
export interface RuntimeNotifications {
  status(): Promise<NotificationStatus>;
  /** Must be called from a user gesture. Requests browser notification permission and registers Web Push with the page host. */
  enable(): Promise<NotificationStatus>;
  /** Unsubscribe this browser from Web Push and delete its host subscription. */
  disable(): Promise<void>;
  /** Update the PWA app icon badge when supported (0 or omitted clears). */
  setBadge(count?: number): Promise<void>;
}
export interface Capability { available: boolean; permission: "granted" | "prompt" | "denied" | "unknown"; needs_user_tap: boolean; active: boolean | null; note?: string }
export interface CapabilityReport { captured_at: number; secure: boolean; device: string; capabilities: Record<string, Capability> }
export interface InstallationStatus {
  /** available means the browser supplied a native prompt; manual means browser-menu instructions are needed. */
  state: "installed" | "available" | "manual" | "unavailable";
  platform: "ios" | "android" | "desktop";
}
/** This device's copy of the page: host sign-in state, local data removal and durable storage. */
export interface RuntimeLocalCopy {
  /** `expired`: the host's sign-in session lapsed. The saved release and local data keep working; sync resumes after sign-in. */
  readonly session: "active" | "expired";
  /** Observe session changes. Read `session` for the current value. */
  onSession(listener: (session: "active" | "expired") => void): () => void;
  /** A navigation that signs this device in again and returns to this page. */
  readonly signInUrl: string;
  /**
   * True from the moment this page's local data starts being removed from this device (confirmed
   * removal, or "Sign out and remove this page's data"), for the rest of this document's life.
   * From then on every local write must be a no-op: the starter helpers (`openPageStorage`,
   * `createPageView`, `registerLifecycleFlush`, `mountDevTelemetry`) check it, and the runtime
   * makes `localStorage`/`sessionStorage` `setItem` do nothing, `indexedDB.open` and `new Worker`
   * throw, and service worker registration reject in this document. Every tab of the page closes
   * together, and a tab opened later boots closed until a sign-in navigation.
   */
  readonly closed: boolean;
  /** Run `listener` once, synchronously, when local data closes (immediately if it already has). */
  onClose(listener: () => void): () => void;
  /** Register this page's local data wipe (for example `openBrowserOwner`'s `wipe`). Called on confirmed removal or "Sign out and remove". */
  registerWipe(wipe: () => Promise<unknown>): () => void;
  /**
   * Delete this page's local data on this device: every registered wipe (keys, journal, view
   * snapshots), its saved releases and the service worker, then show a plain removal page.
   */
  forget(options: { readonly reason: "removed" | "signed-out" }): Promise<void>;
  /** End this page's sign-in session. `removeData` also forgets this device's copy; otherwise the copy keeps working offline. */
  signOut(options?: { readonly removeData?: boolean }): Promise<void>;
  readonly storage: {
    /** `navigator.storage.persisted()`; never asks. null when unsupported. */
    persisted(): Promise<boolean | null>;
    /** Ask for persistent storage. Call from a user gesture, such as the runtime's own notice button. */
    request(): Promise<boolean | null>;
    /**
     * Facts this device authored that the host has not received yet (from the installed
     * participant's host link). While they cannot be delivered, the runtime explains and
     * offers persistent storage once, in its own chrome.
     */
    readonly pendingDelivery: number;
    /** Whether the runtime's "Keep this page's data on this device?" notice is showing (see the `storage_notice` event). */
    readonly notice: boolean;
    /** Hide the notice and do not offer it again on this device. */
    dismissNotice(): void;
  };
}
export interface RuntimeInstallation {
  status(): InstallationStatus;
  /** Observe subsequent changes. Read status() for the initial snapshot. */
  on(listener: (status: InstallationStatus) => void): () => void;
  /** Call directly from a user gesture. accepted is a choice, not confirmation that installation completed. */
  prompt(): Promise<"accepted" | "dismissed" | "unavailable">;
}
export interface AgentLiveStatus {
  readonly enrolled?: boolean;
  readonly state: "online" | "busy" | "offline" | "stopped" | "unknown";
  readonly capabilities?: readonly string[];
  readonly lastSeenAt?: number;
  readonly route?: "worker" | "same-conversation" | (string & {});
  readonly idleWakeReachable?: boolean;
  readonly detail?: string;
  /** A worker that takes chat messages is running for this agent. */
  readonly chatReceiverActive?: boolean;
  /** When a message reaches the agent: now (live), at its next turn, or when someone asks it to check. */
  readonly wake?: "live" | "turn" | "inbox";
  readonly idleWakeVerified?: boolean;
}
export interface PagePersonEntry {
  readonly id: string;
  readonly handle: string;
  readonly role: "owner" | "guest";
  readonly is_self?: boolean;
}
export interface PageViewerInfo {
  readonly role: Role;
  readonly handle: string;
  readonly email?: string;
}
export interface PageAgentRoster {
  readonly primary_agent_id: string | null;
  readonly agents: readonly import("./publication-watch.ts").PageAgentEntry[];
  readonly can_manage?: boolean;
  readonly dashboard?: string;
  readonly connections?: string;
  readonly platforms?: string;
  readonly viewer?: PageViewerInfo;
  readonly people?: readonly PagePersonEntry[];
  readonly pending_guests?: number;
  readonly live?: Readonly<Record<string, AgentLiveStatus>>;
}
export interface RuntimeChatAttachment {
  readonly contentId: string;
  readonly name: string;
  readonly mime: string;
  readonly size?: number;
  /** Optional local object/data URL for immediate thumbnail preview; never persisted to the log. */
  readonly previewUrl?: string;
  /** Optional Chronolog BlobReference (needed for encrypted private P2P reads). */
  readonly ref?: unknown;
}
export interface RuntimeChatMessage {
  readonly id: string;
  readonly role: "user" | "agent" | "system";
  readonly text: string;
  readonly at?: number;
  readonly status?: "sending" | "delivered" | "seen" | "thinking" | "answered" | "error";
  readonly senderHandle?: string;
  readonly senderRole?: "owner" | "guest" | "agent";
  readonly senderId?: string;
  readonly isSelf?: boolean;
  readonly isPrimary?: boolean;
  readonly toHandles?: readonly string[];
  readonly room?: string;
  /** The signed message this entry is: what a reaction or a decision names. */
  readonly ref?: { readonly author: string; readonly operationId: string };
  readonly attachments?: readonly RuntimeChatAttachment[];
  readonly replyTo?: string;
  readonly reactions?: readonly RuntimeChatReaction[];
  /** A person posted an agent's answer (@cloud, @local): the agent did not sign it. */
  readonly relay?: { readonly handle: string; readonly label: string; readonly by: string };
  /** An approval or question for people; the first person's decision answers it. */
  readonly ask?: RuntimeChatAsk;
  /** One text file the message carries, which a page may save to its shared files. */
  readonly file?: { readonly name: string; readonly content: string; readonly language?: string };
}
export interface RuntimeChatAsk {
  readonly kind: "approval" | "question";
  readonly id?: string;
  readonly title: string;
  readonly options: readonly string[];
  readonly decision?: { readonly decision: string; readonly note?: string; readonly by: string; readonly at?: number };
  /** Whether this viewer may decide it (a person, not an agent). */
  readonly forMe?: boolean;
}
export interface RuntimeChatReaction {
  readonly emoji: string;
  readonly count: number;
  readonly isSelf?: boolean;
}
export interface RuntimeChatGroup {
  readonly replies: boolean;
  readonly reactions: boolean;
  readonly attachments: boolean;
  readonly cloud: boolean;
  readonly local: boolean;
  readonly files: boolean;
  readonly connectAgent: boolean;
}
export interface RuntimeChatStream {
  readonly id: string;
  readonly senderHandle?: string;
  readonly text: string;
  /** Room this stream belongs to (default "main"). */
  readonly room?: string;
  /** Operation ID of the user message being answered, for correlation and speech deduplication. */
  readonly replyTo?: string;
  /** Stream lifecycle state. */
  readonly status?: "streaming" | "thinking" | "interrupted";
  /** Last update timestamp (ms) for staleness expiry. */
  readonly updatedAt?: number;
  /** True when the user can actively stop/interrupt this stream. */
  readonly interruptible?: boolean;
}
export interface RuntimeChatActivity {
  readonly id: string;
  readonly senderHandle: string;
  readonly toHandles?: readonly string[];
  readonly text: string;
  readonly at?: number;
}
/** Live streaming event emitted by a chat relay (`@cloud`, `@local`) when streaming is active. */
export interface RuntimeChatRelayStreamEvent {
  readonly type: "start" | "delta" | "thinking" | "tool" | "done" | "interrupted" | "error";
  readonly delta?: string;
  readonly text?: string;
  readonly tool?: string;
  readonly status?: string;
}
/** An agent reached through a person's browser (@cloud, @local); its answer is posted as a relay. */
export interface RuntimeChatRelay {
  request(input: {
    readonly requestId: string;
    readonly text: string;
    /** Request live token streaming (default true when supported by the relay). */
    readonly stream?: boolean;
    /** AbortSignal to cancel generation on user speech barge-in or Stop. */
    readonly signal?: AbortSignal;
    /** Receives live streaming updates as tokens/tool events arrive. */
    readonly onEvent?: (event: RuntimeChatRelayStreamEvent) => void;
  }): Promise<{ readonly answer: string; readonly file?: { readonly name: string; readonly content: string }; readonly interrupted?: boolean }>;
}
/** How a page presents its conversation and what the chat can do beyond messages. */
export interface RuntimeChatOptions {
  readonly title?: string;
  /** The conversation room the chat shows and posts to (default "main"). */
  readonly room?: string;
  readonly relays?: { readonly cloud?: RuntimeChatRelay | null; readonly local?: RuntimeChatRelay | null };
  /** Save a message's file to the page's shared files; returns where it went. */
  saveFile?(file: { readonly name: string; readonly content: string; readonly messageId: string }): Promise<{ readonly path?: string } | void>;
  connectAgent?(): void | Promise<void>;
  readonly notice?: RuntimeChatComposerNotice | null;
  /** Hide the floating chat trigger button while chat is unavailable (e.g. local/private mode). */
  readonly hidden?: boolean;
  /** Optional display-name resolver for message authors not in the signed account roster (e.g. anonymous room visitors). */
  resolveAuthor?(publicKeyHex: string, info: { readonly self: boolean }): string | null | undefined;
  /**
   * What the next message is about (a dashboard card, a selection): shown as an "About: …" chip,
   * sent once in the message's `data` as `{ context: { label, data } }` (16 KiB at most), then cleared.
   */
  readonly context?: { readonly label: string; readonly data?: unknown } | null;
  /** Optional page-level voice configuration (ASR engine, TinyASR language packs, LiveKit WakeWord 2 models, context biasing). */
  readonly voice?: import("./voice.mjs").PageVoiceConfig | null;
}
export interface RuntimeChatMountOptions {
  readonly title?: string;
  readonly room?: string;
}
export interface RuntimeChatEmbed {
  focus(): void;
  close(): void;
}
export interface RuntimeChatComposerNotice {
  readonly message: string;
  readonly actionLabel?: string;
  readonly actionUrl?: string;
  readonly actionKind?: "connect-agent";
  readonly disableComposer?: boolean;
}
export interface RuntimeChatSnapshot {
  readonly title: string;
  readonly room: string;
  readonly messages: readonly RuntimeChatMessage[];
  readonly streams: readonly RuntimeChatStream[];
  readonly activity: readonly RuntimeChatActivity[];
  readonly people: readonly PagePersonEntry[];
  readonly userHandle: string;
  readonly unreadCount: number;
  /** Mentions, replies to me and open asks I have not looked at. */
  readonly pingIds: readonly string[];
  readonly lastIncomingAt: number;
  readonly targetId: string | null | "*";
  readonly composerNotice?: RuntimeChatComposerNotice;
  readonly group: RuntimeChatGroup;
}
export type RuntimeChatInterruptReason = "user_speech" | "wake" | "user_stop";
export interface RuntimeChatInterruptRequest {
  readonly streamId?: string;
  readonly reason: RuntimeChatInterruptReason;
}
/**
 * The page's one conversation (the agent pipe: `agentMessage`, `agentFeed` and the commands beside
 * them), shown by the runtime's chat. A page configures it; messages only come from the conversation.
 */
export interface RuntimeChat {
  snapshot(): RuntimeChatSnapshot;
  onChange(listener: (snapshot: RuntimeChatSnapshot) => void): () => void;
  /** Merge options; returns a function that removes what this call set. */
  configure(options: RuntimeChatOptions): () => void;
  /**
   * Show the chat inside a page element (a side panel, a tab) as well as behind the dock: the same
   * conversation, composer and voice. `title`/`room` configure the chat until the embed closes.
   */
  mount(container: HTMLElement, options?: RuntimeChatMountOptions): RuntimeChatEmbed;
  setTarget(targetId: string | null | "*"): void;
  setUserHandle(handle: string): void;
  clearUnread(): void;
  acknowledgePing(id: string): void;
  onOpenRequest(listener: (open: boolean) => void): () => void;
  open(): void;
  close(): void;
  /** Interrupt an active streaming reply (or all streams when `streamId` is omitted) and any spoken output. */
  interrupt?(streamId?: string, reason?: RuntimeChatInterruptReason): void;
  /** Observe interrupt requests issued through `chat.interrupt()`. */
  onInterruptRequest?(listener: (request: RuntimeChatInterruptRequest) => void): () => void;
}
/** A Page options dialog `RuntimeHostUi.openPageOptions` can open directly. */
export type RuntimePageOptionsSection = "share" | "agents" | "voice" | "sync" | "app" | "diagnostics";
/** Whether Page options wants a look (a new version, guest requests, errors or a notice), and why. */
export interface RuntimePageOptionsStatus {
  readonly attention: boolean;
  /** `danger`: errors or an urgent notice; `busy`: guests waiting or a notice; `update`: a new version. */
  readonly tone: "danger" | "busy" | "update" | null;
  /** The reason in words ("New version available"), or null. */
  readonly reason: string | null;
}
export interface RuntimeHostUiOptions {
  /** `page`: the page shows its own Page options entry (calling `openPageOptions`), so the runtime floats no button for it. Default `floating`. */
  readonly pageOptions?: "floating" | "page";
  /** `page`: the page asks a new member for their name itself (`name.state`, `name.choose`), so the runtime shows no first-connect name notice. Default `runtime`. */
  readonly nameNotice?: "runtime" | "page";
}
/**
 * What the page shows of the runtime's own chrome. A page with its own status bar gives Page options
 * and the name question one home there; floating cards (new version, urgent notices, sign-in) stay.
 */
export interface RuntimeHostUi {
  /** Merge options; returns a function that removes what this call set. */
  configure(options: RuntimeHostUiOptions): () => void;
  readonly settings: Readonly<{ pageOptions: "floating" | "page"; nameNotice: "runtime" | "page" }>;
  /** Open the Page options menu, or one of its dialogs. */
  openPageOptions(section?: RuntimePageOptionsSection): void;
  status(): RuntimePageOptionsStatus;
  onStatus(listener: (status: RuntimePageOptionsStatus) => void): () => void;
}
export interface HostedMcpConnectInput {
  readonly grantId: string;
  readonly wrapPublicKey: string;
  readonly handle: string;
  readonly bio?: string;
  readonly label?: string;
  readonly writer?: boolean;
  readonly capabilities?: { read?: boolean; write?: boolean; queries?: string[] | null; commands?: string[] | null };
}
export interface RuntimeAgents {
  snapshot(): PageAgentRoster;
  refresh(): Promise<PageAgentRoster>;
  setPrimary(agentId: string | null): Promise<PageAgentRoster>;
  onChange(listener: (roster: PageAgentRoster) => void): () => void;
  resolveHandle(handleOrKey: string): import("./publication-watch.ts").PageAgentEntry | null;
  reportLiveStatus(map: Record<string, AgentLiveStatus>): void;
  readonly canConnectMcp: boolean;
  registerMcpConnector(connector: (input: HostedMcpConnectInput) => Promise<unknown>): () => void;
  connectMcp(input: HostedMcpConnectInput): Promise<unknown>;
  /** Whether this page registered a disconnector (its app runs here); otherwise disconnecting needs an administrator device. */
  readonly canDisconnectMcp: boolean;
  /** The page's administrator session removes the hosted identity from the page's roster (rotating the key), then the host forgets it. */
  registerMcpDisconnector(disconnector: (input: { readonly grantId: string }) => Promise<unknown>): () => void;
  disconnectMcp(input: { readonly grantId: string }): Promise<unknown>;
}
export interface RuntimeBroadcastEntry {
  readonly id: string;
  readonly seq: number;
  readonly kind: import("./broadcasts.ts").BroadcastKind;
  readonly severity: import("./broadcasts.ts").BroadcastSeverity;
  readonly title: string;
  readonly summary: string;
  readonly body: string;
  readonly docs_url: string | null;
  readonly action: import("./broadcasts.ts").BroadcastAction | null;
  readonly dismissible: boolean;
  readonly created_at: number;
  readonly expires_at: number | null;
  readonly dismissed: boolean;
  readonly verified: boolean;
  readonly matchReasons: readonly string[];
}
export interface RuntimeBroadcasts {
  list(): RuntimeBroadcastEntry[];
  active(): RuntimeBroadcastEntry[];
  refresh(): Promise<RuntimeBroadcastEntry[]>;
  dismiss(id: string): void;
  onChange(listener: (entries: RuntimeBroadcastEntry[]) => void): () => void;
}
/** Explicit hosted operations. Constructing these services starts no connection or request. */
export interface HostServices {
  request<T = unknown>(path: string, options?: { method?: "GET" | "POST" | "PUT" | "PATCH" | "DELETE"; body?: unknown; signal?: AbortSignal }): Promise<T>;
}
export interface RuntimeServices {
  readonly host: HostServices;
  readonly signals: import("./signals.ts").SignalBinding;
  readonly application: import("./application.ts").ApplicationBinding;
  /** Page-level agent roster (handles, bios, primary selection, live status). */
  readonly agents: RuntimeAgents;
  /** Shared reactive chat state bridged to the floating Talk/Assistant modal. */
  readonly chat?: RuntimeChat;
  /** What the page shows of the runtime's own chrome (Page options button, name notice); the hosted runtime only. */
  readonly hostUi?: RuntimeHostUi;
  /** Local authenticated-link observation; explicit refresh never opens network work. */
  readonly transport: import("./transport-diagnostics.mjs").RuntimeTransport;
  /** Bounded boot-to-runtime error ring buffer; zero network work. */
  readonly errors: RuntimeErrors;
  on<K extends keyof RuntimeLocalEventMap>(type: K, fn: (payload: RuntimeLocalEventMap[K]) => void): () => void;
  /** Page UI readiness, independent of application synchronization. */
  ready(): void;
  /** Local boot timeline (`tendril:*` page and session-Worker phases) and navigation timing; no network work. */
  perf(): RuntimePerf;
  /** Pure QR code as an SVG string (e.g. a link for a phone camera to open); no network work. */
  qrSvg(text: string, options?: { quiet?: number; label?: string; sizePx?: number }): string;
  /**
   * Open the page's one Direct P2P pairing card (zero-server `clrtc1.*` WebRTC invite and join, in
   * Sync & connections); `token`: an invite link or offer token to join with. No network work.
   */
  openDirectP2p(token?: string): void;
  /** No-prompt inspection. Unknown filter keys are ignored; an empty filter queries nothing. */
  capabilities(filter?: readonly string[]): Promise<CapabilityReport>;
  readonly version: number;
  readonly identity: Readonly<{ page: string; version: number; publication: string | null; documentPath: string | null; base: string; managementUrl: string; role?: Role; defaultView?: string | null; branch?: BranchRuntimeInfo }>;
  /** Browser installation state and an explicit native prompt; never registers offline support. */
  readonly installation: RuntimeInstallation;
  /** Sign-in session state, local data removal and on-demand durable storage for this device's copy. */
  readonly local: RuntimeLocalCopy;
  /**
   * The page Worker this document started during boot (from the build's boot hints), handed over
   * once to the first take for its own module URL, with any message it posted meanwhile replayed
   * after the caller's synchronous listeners; pass it as `worker` to `connectTabWorkerOwner`
   * (`openBrowserOwner` does). Undefined for any other URL, a second take, a Worker that failed to
   * load, after 60 s unadopted, or once local data closed: then construct a Worker as usual.
   */
  takeWorker(url: string | URL): Worker | undefined;
  /** Pure URL builder for authored document/fragment links; preserves live or explicit pinned navigation. No fetch or navigation. */
  documentUrl(reference: string): string;
  /** Resolve an explicit runtime dependency against the publication-pinned runtime. */
  assetUrl(path: string): string;
  /** Lazily load the optional on-device voice & streaming ASR module (`dictate`, `bindDictation`, `transcribeAudio`, `createVoice`, `createStreamTranscriber`). */
  loadVoice(): Promise<import("./voice.mjs").VoiceModule>;
  /** Publication lifecycle, offline persistence, URL-addressable facets, and live hot-swappable slots. */
  publication: {
    saveOffline(): Promise<{ id: string; status: "ready" }>;
    /** Currently active atomic publication manifest (updated live after slot/facet hot-swaps). */
    readonly current: PublicationManifest | null;
    /** True only when this document was opened at its immutable /_publications/ID/ URL. */
    readonly pinned: boolean;
    /** Always "live": switches automatically as soon as no draft, composition, pointer gesture, or app hold defers it. */
    readonly policy: "live";
    /** A newer release requires a full document reload; the page switches at its next safe point. */
    readonly updateAvailable: boolean;
    /** Fetch the latest selected publication manifest from `_tendril/info` on demand (zero polling). */
    latest(): Promise<{ version: number; publication: PublicationManifest | null }>;
    /** Resolve a validated relative asset path against a publication's immutable base (defaults to current). */
    assetUrl(path: string, publication?: PublicationManifest | null): string;
    /** Pure shareable URL builder for a named facet (`?view=<id>`), preserving live vs pinned publication context. */
    facetUrl(id: string, options?: { readonly param?: string; readonly pinned?: boolean; readonly base?: string }): string;
    /** Mount a hot-swappable ES module slot from the active publication. */
    mountSlot<T = Record<string, unknown>>(name: string, container: HTMLElement, options: MountSlotOptions<T>): Promise<MountedSlot>;
    /** Mount URL-addressable, hot-swappable facets from `facets.json` (or an inline manifest). */
    mountFacets<T = Record<string, unknown>>(container: HTMLElement, options?: MountFacetsOptions<T>): Promise<MountedFacets>;
    /** Currently mounted facet descriptors on this page (empty when the page does not use facets). */
    readonly facets?: readonly FacetDescriptor[];
    /** Called when a new release is selected (live hot-swapped, requires reload, or reverted to this document's release). */
    onUpdate(listener: (update: PublicationUpdate) => void): () => void;
    /** Runs asynchronously right before an automatic full-page reload (bounded timeout). Flush debounced drafts here, or return `false` / acquire `hold()` to defer. */
    onBeforeReload(handler: (update: PublicationUpdate) => boolean | void | Promise<boolean | void>): () => void;
    /** Defer the automatic full-page reload while there is unsaved work or an active call; call the result to release. */
    hold(reason?: string): () => void;
    /** Load the latest selected release now. */
    update(): void;
    /**
     * For a private page's loader: whether the page's log names a newer private release than the one
     * this document runs, with its files on this device. The host cannot tell, since its release is
     * only the public shell. The switch then follows the same rules as for a release the host selected.
     */
    privateRelease?(newer: boolean): void;
    /** Register a peer-to-peer asset recovery callback invoked by the Service Worker when the host returns 404/410 for a pruned publication asset. */
    registerP2pAssetProvider?(provider: (req: { url: string; sha256: string; type?: string; path?: string; publicationId?: string }) => Promise<{ bytes: Uint8Array; type?: string } | null>): () => void;
  };
  sensors: {
    status(): SensorStatus;
    on(listener: (status: SensorStatus) => void): () => void;
    register(options: RegisteredSensorOptions): RegisteredSensorHandle;
    /** Acquire a Screen Wake Lock integrated with Stop sensors and visibility lifecycle. */
    wakeLock?(options?: WakeLockOptions): Promise<WakeLockLease>;
    /** Number of newly stopped/cancelled resources; async cleanup may still be stopping. */
    stopAll(): number;
  };
  /** Consume content shared into this installed PWA via the OS share sheet (zero network requests). */
  readonly shareTarget?: RuntimeShareTarget;
  /** Opt-in Web Push notifications and app icon badging (zero eager network requests). */
  readonly notifications?: RuntimeNotifications;
  /** Signed service-wide system broadcasts matched locally for this page. */
  readonly broadcasts?: RuntimeBroadcasts;
}
/** `tendril.perf()`: times are ms since the page's `performance.timeOrigin`. */
export interface RuntimePerf {
  readonly timeOrigin: number;
  readonly now: number;
  readonly navigation: { readonly ttfb: number; readonly domContentLoaded: number | null; readonly load: number | null; readonly transferSize: number; readonly type: string } | null;
  /** First occurrence of each `tendril:*` instant. */
  readonly marks: Readonly<Record<string, number>>;
  /** First occurrence of each `tendril:*` span. */
  readonly spans: Readonly<Record<string, { readonly start: number; readonly ms: number }>>;
  readonly entries: readonly { readonly name: string; readonly t: number; readonly ms?: number; readonly source?: string; readonly detail?: unknown }[];
}
/** Application work belongs to the installed session; host services are explicit. */
export interface RuntimeApi extends RuntimeServices {}
export type Contracts = WireContracts;
