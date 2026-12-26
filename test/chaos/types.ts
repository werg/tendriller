import type { BrowserContext, CDPSession, Page } from '@playwright/test';
import type { AccountsDatabase, AgentProgramHandle, PackedHostFixture } from '../../scripts/first-app-fixture.ts';
import type { HostControl } from '../../scripts/harness/front-worker.ts';
import type { GoldenDescriptor, GoldenPage } from './environment.ts';
import type { ConsoleMessageRecord, Violation } from './invariants.ts';
import type { Model } from './model.ts';

export interface ChaosAccount {
  readonly id: string;
  readonly email: string;
  readonly token: string;
}

export type ChaosAgentProcess = AgentProgramHandle & {
  generation?: number;
  requestedExit?: boolean;
};

export interface ChaosFaultControls {
  blockUdp(): Promise<unknown>;
  impair(): Promise<unknown>;
  restoreUdp(): Promise<unknown>;
  restoreImpairment(): Promise<unknown>;
}

export interface ChaosBrowserOptions {
  args: string[];
  headless: boolean;
  [key: string]: unknown;
}

export interface ChaosWorld {
  golden: GoldenDescriptor;
  directory: string;
  app: string;
  preload: string;
  cli: string;
  host: PackedHostFixture;
  events: Array<Record<string, unknown>>;
  logs: string;
  control: HostControl;
  faults?: ChaosFaultControls;
  agentSkewMs: number;
  readonly agent: ChaosAgentProcess | undefined;
  readonly agentAlive: boolean;
  unexpectedExits: Array<Record<string, unknown>>;
  slowReducers?: Set<string>;
  pages?: Record<string, Partial<GoldenPage> & { url?: string; pageUrl?: string }>;
  pageUrl?: (slug: string) => string;
  tendril<T = ChaosCliReply>(args: string[], options?: { timeoutMs?: number }): Promise<T>;
  startAgent(options?: { wait?: boolean }): Promise<ChaosAgentProcess>;
  killAgent(signal?: NodeJS.Signals): Promise<{ code: number | null; signal: NodeJS.Signals | null } | null>;
  signalAgent(signal: NodeJS.Signals): void;
  restartHost(): Promise<unknown>;
  agentMemory(): Promise<Record<string, unknown> | null>;
  agentHeapSnapshot(): void;
  agentRssKiB(): Promise<number | null>;
  browser?: unknown;
  contexts: Set<BrowserContext>;
  front: { port: number; certificatePin: string; close(): Promise<unknown> };
  browserOptions: ChaosBrowserOptions;
  transport: string;
  trace: boolean;
  profileDirectory(id: string): string;
  close(): Promise<void>;
}

export type { AccountsDatabase, PackedHostFixture, AgentProgramHandle, HostControl };

export interface ChaosCliReply {
  value?: {
    rows?: Array<[unknown, unknown]>;
    stock?: unknown[];
    [key: string]: unknown;
  } | Array<{ text: string; author: string; operationId: string; authorTimestampMs: unknown; id: unknown }>;
  materialized?: { outcome?: string | null; rejectionCode?: string | null } | null;
  stored?: unknown;
  operationId?: string | null;
  opId?: string | null;
  checkpoint?: unknown;
  closedThroughMs?: number | string | null;
  results?: Array<{
    observation?: { operationId?: string; materialized?: { outcome?: string } };
    operationId?: string;
    error?: { code?: string };
  }>;
  complete?: boolean;
  members?: Array<{ publicKey?: string }>;
  release?: { treeRoot?: string; derivation?: unknown };
  releases?: Array<{ revision: number }>;
  currentRevision?: number;
  outputRef?: unknown;
  fromCache?: unknown;
  error?: string;
  url?: string;
  link?: string;
  invite?: string;
  token?: string;
  slug?: string;
  identity?: { publicKey?: string; applicationId?: string };
  scope?: { applicationId?: string };
  [key: string]: unknown;
}

export interface ChaosProfileHandle {
  context: BrowserContext | null;
  tabs: Map<string, Page>;
  call?: Page | null;
  callTab?: string;
}

export interface ChaosRemoval {
  profile: string;
  slug: string;
  device: string;
  at: number;
  marginMs: number;
  step?: number;
  console?: Array<{ t?: number; type: string; text: string }>;
  watch?: Promise<void>;
  closedAt?: number;
  wipedAt?: number;
  watchTimedOut?: boolean;
  watchError?: string;
  timeline?: unknown;
  gone?: Partial<Record<'databases' | 'caches' | 'localStorage' | 'serviceWorkers', number>>;
  wipeMarks?: Array<unknown>;
}

export interface ChaosCallRemoval {
  profile: string;
  slug: string;
  device: string;
  at: number;
  step?: number;
}

export interface ChaosDeparture {
  profile: string;
  slug: string;
  how: string;
  at: number;
  step: number;
  observers: string[];
  watch?: Promise<void>;
  goneAt?: number;
  superseded?: boolean;
  timedOut?: boolean;
  reported?: boolean;
  watchError?: string;
}

export interface ChaosMcpState {
  token: string;
  grantId: string;
  applicationId: string;
  slug: string;
  publicKey: string;
  confirmed: Set<string>;
}

export interface ChaosRuntime {
  profiles: Map<string, ChaosProfileHandle>;
  knownDevices: Set<string>;
  deviceOf: Map<string, string>;
  messages: Array<ConsoleMessageRecord & { tab?: string; step?: number; at?: string; reported?: boolean }>;
  recoveries: Array<{ tab: string; slug: string | null; step: number; text: string }>;
  admissions: Array<{ slug: string; recipient: string; via: string; step: number; ms: number }>;
  step: number;
  traces: Array<{ profile: string; path: string; reason: string }>;
  pendingOf: Map<string, string>;
  strangerDevices: Set<string>;
  unapproved: Map<string, ChaosActionParams>;
  removals: ChaosRemoval[];
  entryUrl: Map<string, string>;
  loadedAt: Map<string, number>;
  heldSince: Map<string, number>;
  samples: Record<string, number[]>;
  resources: Array<Record<string, unknown>>;
  navigationRetries?: number;
  callDevices?: Map<string, string>;
  callKeys?: Map<string, string>;
  callEntry?: Map<string, string>;
  callRemovals?: ChaosCallRemoval[];
  departures?: ChaosDeparture[];
  viewers?: Set<string>;
  forks?: Map<string, { parent: string }>;
  mcp?: ChaosMcpState;
  derivations?: Array<{ slug: string; unavailable?: boolean; fromCache?: unknown }>;
}

export type ChaosActionParams = Record<string, unknown>;

export type ChaosExecutor<TResult = unknown> = (
  world: ChaosWorld,
  runtime: ChaosRuntime,
  params: Record<string, any>,
  model?: Model,
) => Promise<TResult>;

export interface ChaosStorageProbe {
  cdp: CDPSession;
  registrations: Map<string, { origin: string; live: boolean }>;
}

export interface ChaosNoteRow {
  text: string;
  author: string | null;
  operationId: string | null;
}

export interface ChaosOpenObservation {
  views: Array<{ id: string; rows: number; error?: unknown }>;
  missing: Record<string, string[]>;
  disagree: Array<{ view: string; missing: string[]; extra: string[] }>;
  notReady: Record<string, unknown>;
  readiness: Record<string, unknown>;
  closedApplied: Violation[];
}
