// Declared key groups: the page log's model (`log-groups.mjs`), re-exported (see groups.mjs).
export interface GroupDeclaration {
  readonly label: string;
  /** `owner`, `agents`, `role:admin|writer|reader`, `account:<id>`, `pk:<hex>`. */
  readonly members: readonly string[];
  /** `false`: no agent is selected except by `pk:` (default: agents see what their person sees). */
  readonly agents?: false;
  readonly topics: readonly string[];
  readonly keysPolicy?: Readonly<Record<string, unknown>>;
}

export function normalizeSelector(value: string): string;
export function normalizeGroupDeclaration(label: string, raw: unknown): GroupDeclaration;
export function declaredGroups(manifest: unknown): Record<string, GroupDeclaration>;
export function groupedTopics(groups: Record<string, GroupDeclaration> | null | undefined): Set<string>;
export function partitionGroupReducers<T extends { readonly module: string }>(options: {
  readonly imports?: Readonly<Record<string, string>>;
  readonly topics?: Readonly<Record<string, T>>;
  readonly groups: Readonly<Record<string, GroupDeclaration>>;
  readonly wasmModule?: WebAssembly.Module;
}): Promise<{
  defaultTopics: Record<string, T>;
  defaultImports: Readonly<Record<string, string>>;
  groupReducers: Record<string, { bindings: Record<string, T>; imports: Record<string, string> }>;
}>;
