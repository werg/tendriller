import type { PageBlueprint } from './blueprint.mjs';
export { BLUEPRINT_FORMAT, validatePageBlueprint } from './blueprint.mjs';
export declare const BLUEPRINT_CAS_LIMITS: Readonly<{ maxNodes: number; maxBytes: number }>;
export declare function bytesToBase64(bytes: Uint8Array): string;
export declare function assertPageBlueprintScope(blueprint: PageBlueprint, privateLog?: boolean): void;
export declare const BLUEPRINT_IMPORT_BODY_BYTES: number;
