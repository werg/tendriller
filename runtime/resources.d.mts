import type { RuntimeArtifactFeatures } from "../contract/index.mjs";
export interface TinyAsrPackEntry {
  readonly id: string;
  readonly name: string;
  readonly file: string;
  readonly languages: readonly string[];
  readonly size: number;
  readonly sha256: string;
  readonly etag?: string;
  readonly url: string;
  readonly source: string;
  readonly hosted: boolean;
}
export interface WakeWordModelEntry {
  readonly id: string;
  readonly label: string;
  readonly phrase: string;
  readonly name: string;
  readonly size: number;
  readonly etag: string;
  readonly sha256: string;
  readonly url: string;
  readonly source: string;
  readonly threshold: number;
  readonly debounceSec: number;
}
export const RUNTIME_FEATURES: Readonly<{
  speech: NonNullable<RuntimeArtifactFeatures["speech"]>;
  tinyasr: NonNullable<RuntimeArtifactFeatures["tinyasr"]>;
  wakeword: NonNullable<RuntimeArtifactFeatures["wakeword"]>;
  atlasTts: NonNullable<RuntimeArtifactFeatures["atlasTts"]>;
}>;
export const TINYASR_PACK_CATALOG: readonly TinyAsrPackEntry[];
export const WAKEWORD_MODEL_CATALOG: readonly WakeWordModelEntry[];
export const RUNTIME_RESOURCES: readonly Readonly<{
  name: string; type: string; size: number; etag: string; sha256: string; source: string; url: string;
}>[];
