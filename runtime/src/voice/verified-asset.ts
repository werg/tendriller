// SHA-256-pinned downloads for the voice workers, kept in one device cache shared by every engine.
// Nothing reaches an engine, or the cache, before its exact bytes verify.
const MODEL_CACHE_NAME = "tendril-models-v1";

interface AssetScope {
  location?: { href: string };
  caches?: CacheStorage;
}
const scope = self as unknown as AssetScope;

export interface VerifiedAsset {
  readonly url: string;
  /** A pinned public HTTPS copy, tried when the host has no good one. */
  readonly fallbackUrl?: string | null;
  readonly sha256: string;
  /** Exact byte length; null when its publisher declared none. */
  readonly size: number | null;
  /** Largest accepted download. */
  readonly maximum: number;
  /** Which engine the asset belongs to, for error messages ("Speech", "Wake-word"). */
  readonly subject: string;
  readonly label: string;
}

export interface AssetProgress {
  readonly stage: "cached" | "downloading" | "verifying";
  readonly received: number;
  /** 0 when unknown. */
  readonly total: number;
}

async function sha256Hex(bytes: Uint8Array<ArrayBuffer>): Promise<string> {
  return [...new Uint8Array(await crypto.subtle.digest("SHA-256", bytes))]
    .map(b => b.toString(16).padStart(2, "0"))
    .join("");
}

function cacheKey(sha256: string): string {
  return new URL(`/_tendril/model-cache/${sha256}`, /^https?:/.test(scope.location?.href ?? "") ? scope.location!.href : "https://tendril.local/").href;
}

async function openCache(): Promise<Cache | null> {
  try { return await scope.caches?.open(MODEL_CACHE_NAME) ?? null; }
  catch { return null; } // Private browsing, or storage the browser refuses.
}

async function readCached(asset: VerifiedAsset): Promise<Uint8Array<ArrayBuffer> | null> {
  const cache = await openCache();
  if (!cache) return null;
  const key = cacheKey(asset.sha256);
  try {
    const hit = await cache.match(key);
    if (!hit) return null;
    const bytes = new Uint8Array(await hit.arrayBuffer());
    if ((asset.size === null || bytes.byteLength === asset.size) && await sha256Hex(bytes) === asset.sha256) return bytes;
  } catch { /* Unreadable: replace it. */ }
  await cache.delete(key).catch(() => {});
  return null;
}

async function writeCached(asset: VerifiedAsset, bytes: Uint8Array<ArrayBuffer>): Promise<void> {
  const cache = await openCache();
  try {
    await cache?.put(cacheKey(asset.sha256), new Response(bytes.slice().buffer, {
      headers: { "Content-Type": "application/octet-stream", "Cache-Control": "private, max-age=31536000, immutable" },
    }));
  } catch { /* Tight storage quota: the next start downloads it again. */ }
}

async function download(asset: VerifiedAsset, url: string, remote: boolean, onProgress: (progress: AssetProgress) => void): Promise<Uint8Array<ArrayBuffer>> {
  const { subject, label, size, maximum } = asset;
  const response = await fetch(url, remote ? { credentials: "omit", redirect: "follow" } : { credentials: "same-origin", redirect: "error" });
  if (!response.ok) {
    let detail = "";
    try {
      const body = await response.clone().json() as { error?: { message?: string } };
      if (typeof body?.error?.message === "string" && body.error.message.trim()) detail = `: ${body.error.message.trim()}`;
    } catch { /* non-JSON error body */ }
    throw new Error(`${subject} ${label} download failed (${response.status}${detail})`);
  }
  const total = Number(response.headers.get("Content-Length")) || size || 0;
  if (total > maximum) throw new Error(`${subject} asset exceeds its download limit`);
  if (!response.body) throw new Error(`${subject} download unavailable`);
  const reader = response.body.getReader();
  const limit = size ?? maximum;
  // One buffer of the pinned size avoids holding large weights twice.
  let bytes: Uint8Array<ArrayBuffer> | null = size === null ? null : new Uint8Array(size);
  const chunks: Uint8Array[] = [];
  let received = 0;
  try {
    for (;;) {
      const { value, done } = await reader.read();
      if (done) break;
      if (received + value.length > limit) throw new Error(`${subject} asset exceeds its declared size`);
      if (bytes) bytes.set(value, received);
      else chunks.push(value);
      received += value.length;
      onProgress({ stage: "downloading", received, total });
    }
  } catch (error) { await reader.cancel().catch(() => {}); throw error; }
  finally { reader.releaseLock(); }
  if (size !== null && received !== size) throw new Error(`${subject} asset size mismatch`);
  if (!bytes) {
    bytes = new Uint8Array(received);
    let offset = 0;
    for (const chunk of chunks) { bytes.set(chunk, offset); offset += chunk.length; }
  }
  onProgress({ stage: "verifying", received, total: received });
  if (await sha256Hex(bytes) !== asset.sha256) throw new Error(`${subject} asset hash mismatch`);
  return bytes;
}

/** The asset's verified bytes, from the device cache, the host, or its pinned public copy. */
export async function verifiedAsset(asset: VerifiedAsset, onProgress: (progress: AssetProgress) => void = () => {}): Promise<Uint8Array<ArrayBuffer>> {
  const { url, fallbackUrl, sha256, size, maximum, subject } = asset;
  if (typeof sha256 !== "string" || !/^[a-f0-9]{64}$/.test(sha256)) throw new Error(`${subject} asset requires a pinned SHA-256 digest`);
  if (typeof url !== "string" || !/^https?:/.test(new URL(url, scope.location?.href).href)) throw new Error(`Invalid ${subject.toLowerCase()} asset URL`);
  if (size !== null && (!Number.isSafeInteger(size) || size <= 0 || size > maximum)) throw new Error(`Invalid ${subject.toLowerCase()} asset size`);

  const cached = await readCached(asset);
  if (cached) {
    onProgress({ stage: "cached", received: cached.byteLength, total: cached.byteLength });
    return cached;
  }
  let bytes: Uint8Array<ArrayBuffer>;
  try { bytes = await download(asset, url, false, onProgress); }
  catch (error) {
    if (!fallbackUrl || !/^https:\/\//.test(fallbackUrl) || fallbackUrl === url) throw error;
    bytes = await download(asset, fallbackUrl, true, onProgress);
  }
  await writeCached(asset, bytes);
  return bytes;
}

/** One line of progress text for a worker that reports words instead of byte counts. */
export function progressText(label: string, { stage, received, total }: AssetProgress): string {
  if (stage === "cached") return `Loading cached ${label}…`;
  if (stage === "verifying") return `Verifying ${label}…`;
  return `Downloading ${label}… ${total ? `${Math.min(100, Math.round(received / total * 100))}%` : `${(received / 1048576).toFixed(1)} MB`}`;
}
