// Declared key groups: labels, person/role members and plain-named group topics (see groups.mjs).
export const GROUP_REQUESTS_TOPIC: 'groups.requests';
export const GROUP_REQUESTS_BINDING: Readonly<{ module: 'chronolog/groups'; export: 'groupRequests' }>;

export interface GroupDeclaration {
  readonly label: string;
  /** `owner`, `agents`, `role:admin|writer|reader`, `account:<id>`, `pk:<hex>`. */
  readonly members: readonly string[];
  /** `false`: no agent is selected except by `pk:` (default: agents see what their person sees). */
  readonly agents?: false;
  readonly topics: readonly string[];
  readonly keysPolicy?: Readonly<Record<string, unknown>>;
}

export interface GroupDeclareResult {
  readonly label?: string;
  readonly id: string;
  readonly status: 'created' | 'updated' | 'current' | 'planned' | 'pending' | 'conflict';
  readonly plan?: { readonly desired: readonly string[]; readonly holders: readonly string[]; readonly grant: readonly string[]; readonly remove: readonly string[] } | null;
  readonly conflicts?: readonly { readonly topic: string; readonly reason: 'bound_default' | 'bound_other_group' | 'ambiguous'; readonly message: string }[];
  readonly recipients?: readonly string[];
  readonly members?: readonly string[];
  readonly note?: string;
  readonly blockedBySeals?: readonly string[];
}

export interface GroupDeclareOptions {
  readonly id?: string;
  readonly bindings?: Readonly<Record<string, { readonly module: string; readonly export?: string; readonly config?: unknown }>>;
  readonly imports?: Readonly<Record<string, string>>;
  /** Carry out planned removals (rotations); without it they are only reported. */
  readonly apply?: boolean;
}

export function normalizeSelector(value: string): string;
export function normalizeGroupDeclaration(label: string, raw: unknown): GroupDeclaration;
export function declaredGroups(manifest: unknown): Record<string, GroupDeclaration>;
export function groupedTopics(groups: Record<string, GroupDeclaration> | null | undefined): Set<string>;
export function partitionGroupReducers<T extends { readonly module: string }>(options: {
  readonly imports?: Readonly<Record<string, string>>;
  readonly topics?: Readonly<Record<string, T>>;
  readonly groups: Readonly<Record<string, GroupDeclaration>>;
  /** Browser callers pass the same compiled QuickJS module used by their session. */
  readonly wasmModule?: WebAssembly.Module;
}): Promise<{
  defaultTopics: Record<string, T>;
  defaultImports: Readonly<Record<string, string>>;
  groupReducers: Record<string, { bindings: Record<string, T>; imports: Record<string, string> }>;
}>;
export function topicConflicts(session: unknown, id: string, decl: GroupDeclaration): NonNullable<GroupDeclareResult['conflicts']>;
export function groupRequests(session: unknown): Record<string, { readonly box: unknown; readonly author: string }>;
export function declareGroup(session: unknown, decl: GroupDeclaration, options?: GroupDeclareOptions): Promise<GroupDeclareResult>;
export function declareLabeledGroup(session: unknown, store: unknown, decl: GroupDeclaration, options?: Omit<GroupDeclareOptions, 'id'>): Promise<GroupDeclareResult>;
export function ensureDeclaredGroups(session: unknown, store: unknown, options?: {
  readonly groups?: Readonly<Record<string, unknown>> | null;
  readonly topics?: Readonly<Record<string, { readonly module: string; readonly export?: string; readonly config?: unknown }>>;
  readonly imports?: Readonly<Record<string, string>>;
  /** Browser callers pass the same compiled QuickJS module used by their session. */
  readonly wasmModule?: WebAssembly.Module;
}): Promise<GroupDeclareResult[]>;
export function removeMemberRotating(session: unknown, publicKey: string, options?: { readonly rotateEpoch?: boolean }): Promise<{ readonly removed: boolean; readonly pending?: boolean; readonly groups?: readonly string[]; readonly note?: string }>;
export function groupDuties(session: unknown): Promise<number>;
export function readGroupLabels(store: unknown, applicationId: string): Promise<Record<string, string>>;
export function groupIdForLabel(session: unknown, store: unknown, label: string): Promise<string | null>;
export function groupStatus(session: unknown, store: unknown): Promise<readonly {
  readonly label: string; readonly id: string; readonly exists: boolean; readonly held: boolean; readonly holders: number;
  readonly policy?: { readonly label?: string; readonly members: readonly string[]; readonly agents?: false };
  readonly plan?: GroupDeclareResult['plan']; readonly pending?: string;
}[]>;
