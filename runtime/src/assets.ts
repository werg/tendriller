import type { TendrilConfig } from "./types";

// Uncomposed fixtures resolve siblings beside the actual executing runtime. A
// published page always supplies the immutable runtime base in its manifest.
const script = typeof document !== "undefined" ? document.currentScript as HTMLScriptElement | null : null;
const entry = script?.src;
export function publicationRuntimeBase(config: TendrilConfig): string {
  const page = new URL(config.base, location.href);
  return config.publication
    ? new URL(config.publication.runtime.base, page).href
    : new URL(".", entry || page).href;
}
export function runtimeBase(config: TendrilConfig): string {
  const page = new URL(config.base, location.href);
  if (config.sharedRuntimeBase) return new URL(config.sharedRuntimeBase, page).href;
  return publicationRuntimeBase(config);
}
export function runtimeAsset(config: TendrilConfig, path: string): string {
  return new URL(path, runtimeBase(config)).href;
}
export function publicationRuntimeAsset(config: TendrilConfig, path: string): string {
  return new URL(path, publicationRuntimeBase(config)).href;
}
/**
 * What `tendril.assetUrl` answers: the page origin's copy, never the shared one. A page may start a
 * worker from it, and no browser starts a worker from another origin.
 */
export function pageRuntimeAsset(config: TendrilConfig, path: string): string {
  if (!path || /[?#\\]/.test(path) || path.startsWith("/") || /^[a-z]+:/i.test(path) || path.split("/").some(part => !part || part === "." || part === "..") || decodeURIComponent(path) !== path)
    throw new TypeError("Runtime assets require an unencoded relative path");
  return publicationRuntimeAsset(config, path);
}
/**
 * Import a runtime module from `sharedRuntimeBase` when configured, falling back to the
 * same-origin `publication.runtime.base` copy (cached by the Service Worker) if the shared
 * cross-origin load fails (for example while offline).
 */
export async function importRuntimeAsset<T>(config: TendrilConfig, path: string): Promise<T> {
  const primary = runtimeAsset(config, path);
  try {
    return await import(/* @vite-ignore */ primary) as T;
  } catch (error) {
    const fallback = publicationRuntimeAsset(config, path);
    if (fallback === primary) throw error;
    return await import(/* @vite-ignore */ fallback) as T;
  }
}
