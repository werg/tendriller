// The service's branding, shared by its own pages. One configuration, read here and defaulting to
// Tendriller: BRAND_NAME, BRAND_PAGE_WORD (what people call a page: "dub"), BRAND_ASSET_BASE (an https folder holding the files of
// public/_tendril/brand/), BRAND_SUPPORT_URL, BRAND_TERMS_URL and BRAND_PRIVACY_URL. The service's
// own URL is PUBLIC_BASE. Package names, protocol identifiers, routes and storage keys keep theirs.
import type { Env } from "./env";
import { SITE_COPY } from "./site-copy";

export interface Brand {
  readonly name: string;
  /** What people call a page here, capitalised: "Tendril". Its plural adds an s. */
  readonly page: string;
  /** Where the icons and logo are; null: the service's own /_tendril/brand/. */
  readonly assets: string | null;
  readonly support: string | null;
  readonly terms: string | null;
  readonly privacy: string | null;
}

const DEFAULT_NAME = "Tendriller", DEFAULT_PAGE = "Tendril";
const COPY: Record<string, unknown> = structuredClone(SITE_COPY);

/** The value as a safe https (or `mailto:`, for support) address; anything else is ignored. */
function address(value: string | undefined, mail = false): string | null {
  try {
    const url = new URL(value ?? "");
    return (url.protocol === "https:" || (mail && url.protocol === "mailto:")) && !/["'<>\s]/.test(url.href) ? url.href : null;
  } catch { return null; }
}

let current: Brand = { name: DEFAULT_NAME, page: DEFAULT_PAGE, assets: null, support: null, terms: null, privacy: null };
export const brand = (): Brand => current;

/** What a page's own scripts need to speak in the configured names; null for Tendriller's. */
export const pageBrand = (): { name: string; page: string } | null =>
  current.name === DEFAULT_NAME && current.page === DEFAULT_PAGE ? null : { name: current.name, page: current.page };

/** Service-authored text in the configured names. The page word is the capitalised one; `tendril` is the command. Never for text a person or an agent wrote. */
export function branded(text: string): string {
  return pageBrand() ? text.replace(/\bTendriller\b(?!-)/g, current.name).replace(/\bTendril(s?)\b/g, `${current.page}$1`) : text;
}

function rename(target: Record<string, unknown>, source: Record<string, unknown>): void {
  for (const key of Object.keys(source)) {
    const val = source[key];
    if (typeof val === "string") target[key] = branded(val);
    else if (val && typeof val === "object" && target[key] && typeof target[key] === "object") {
      rename(target[key] as Record<string, unknown>, val as Record<string, unknown>);
    }
  }
}

/** Take the configuration from the environment; every request and object start calls this. */
export function configureBrand(env: Env): void {
  // Letters, digits, spaces and . _ - only, so the name is safe in any text or attribute.
  const name = /^[\p{L}\p{N} ._-]{1,40}$/u.test(env.BRAND_NAME?.trim() ?? "") ? env.BRAND_NAME!.trim() : DEFAULT_NAME;
  const word = env.BRAND_PAGE_WORD?.trim() ?? "";
  const page = /^\p{L}{2,24}$/u.test(word) ? word[0]!.toUpperCase() + word.slice(1) : DEFAULT_PAGE;
  const assets = address(env.BRAND_ASSET_BASE);
  const next: Brand = {
    name, page, assets: assets && `${assets.replace(/\/+$/, "")}/`,
    support: address(env.BRAND_SUPPORT_URL, true), terms: address(env.BRAND_TERMS_URL), privacy: address(env.BRAND_PRIVACY_URL),
  };
  const renamed = next.name !== current.name || next.page !== current.page;
  current = next;
  if (renamed) rename(SITE_COPY, COPY);
}

/** The folder of brand images as seen from a host whose root is `base` (relative ones work on page hosts). */
export const brandAssets = (base = "/"): string => current.assets ?? `${base}_tendril/brand/`;

/** What an `img-src` needs besides `'self'` for the brand images. */
export const brandImgSrc = (): string => current.assets ? ` ${new URL(current.assets).origin}` : "";

export function brandHead(base = brandAssets()): string {
  return `<link rel="icon" type="image/png" sizes="64x64" href="${base}icon-64.png"><link rel="apple-touch-icon" sizes="180x180" href="${base}icon-180.png">`;
}

export function brandMark(base = brandAssets(), href = "/"): string {
  return `<a class="brand" href="${href}" aria-label="${current.name}"><img src="${base}icon-64.png" alt="" width="28" height="28">${current.name}</a>`;
}

export const brandLink = (): string =>
  `<a class="brand" href="/" aria-label="${current.name} home"><img src="${brandAssets()}icon-64.png" alt="" width="28" height="28">${current.name}</a>`;

/** A footer link to the operator's support, when one is configured. */
export const supportLink = (): string => current.support ? `<a href="${current.support.replace(/&/g, "&amp;")}">Support</a>` : "";

export const brandStyle = `<style>.brand{display:inline-flex;align-items:center;gap:.55rem;flex-shrink:0;font-weight:700;letter-spacing:-.015em}.brand img{display:block;width:28px;height:28px;border-radius:7px;object-fit:contain}.brand-art{display:block;width:min(100%,28rem);margin:0 auto 1.5rem}.brand-art img{display:block;width:100%;height:auto}.holding-brand{display:block;width:64px;height:64px;border-radius:14px;margin-bottom:1.25rem}</style>`;

export function brandLogo(): string {
  const base = brandAssets();
  const alt = current.name === DEFAULT_NAME ? "Tendriller — a cheerful robot drill with vacuum tubes and leafy circuit tendrils" : current.name;
  return `<picture class="brand-art"><source srcset="${base}logo.webp" type="image/webp"><img src="${base}logo.png" alt="${alt}" width="1536" height="1024" fetchpriority="high"></picture>`;
}
