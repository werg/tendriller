// The name a person shows on a page (see log-names.mjs).
import type { BytesStore } from '@chronolog/peer-session';
import type { LogApplicationSession } from '@chronolog/peer-session/log-service';
import type { OwnerExtensions } from './log-admission.mjs';

export type PageNameChoice =
  | { readonly choice: 'account' }
  | { readonly choice: 'page'; readonly name: string }
  | { readonly choice: 'anonymous' };

/** What the host says of the signed-in person's name for a page (server/src/page-names.ts). */
export interface PageNameInfo {
  readonly confirmed: string | null;
  readonly suggested: string | null;
  readonly choice: PageNameChoice | null;
}

/** What the name line shows. */
export interface PageNameState {
  readonly mode: 'member' | 'guest' | 'visitor' | 'agent';
  readonly signedIn: boolean;
  readonly name: string | null;
  readonly suggested: string | null;
  readonly confirmed: string | null;
  readonly choice: 'account' | 'page' | 'anonymous' | null;
  readonly acknowledged: boolean;
  readonly alias: string;
  /** Whether this device may write here without joining. */
  readonly guestWrites: boolean;
  readonly onLog: string | null;
}

export interface PageNames {
  state(): Promise<PageNameState>;
  choose(choice: { readonly choice: 'account' | 'page' | 'anonymous'; readonly name?: string }): Promise<PageNameState>;
  refresh(): Promise<PageNameState>;
  joinName(): Promise<string | undefined>;
  guestName(): Promise<string | undefined>;
  sync(): Promise<{ readonly changed: boolean; readonly error?: string }>;
}

export function pageNameTarget(info: PageNameInfo | null | undefined): { readonly name: string | null; readonly chosen: boolean };
export function joinDisplayName(info: PageNameInfo | null | undefined): string | undefined;
export function guestDisplayName(info: PageNameInfo | null | undefined): string | undefined;
export function ownDisplayName(app: LogApplicationSession): string | null;
export function syncPageName(app: LogApplicationSession, options: { readonly info: PageNameInfo | null; readonly store?: BytesStore; readonly force?: boolean }): Promise<{ readonly changed: boolean; readonly error?: string }>;
export function pageNames(options: {
  readonly app: LogApplicationSession;
  readonly page: { readonly accountId: string | null; readonly role: string | null; readonly name?: PageNameInfo | null };
  readonly store?: BytesStore;
  readonly fetchName: (body?: { readonly choice: 'account' | 'page' | 'anonymous'; readonly name?: string }) => Promise<PageNameInfo>;
  readonly renewGuest?: () => Promise<void>;
}): PageNames;
export function nameExtensions(names: PageNames): OwnerExtensions;
