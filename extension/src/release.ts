// Holds the signed release that code is compared with, and says how much that is worth right now.
import { parsePlatformManifest } from '../../contract/platform-manifest.ts';
import type { PlatformManifest } from '../../contract/platform-manifest.ts';
import type { ReleaseChannelSource } from '../../contract/release-channel.ts';
import type { ReleaseStatus } from './verdict.ts';
import type { StorageArea } from './webext.ts';
import type { SignedPlatform, loadSignedPlatformManifest } from './platform-release.ts';

/** After this long without a new answer of the log, a release no longer counts as the current one. */
export const FRESH_MS = 10 * 60_000;
/** How old the last answer has to be before something that doesn't match makes it worth asking again. */
const RETRY_MS = 15_000;
const TIMEOUT_MS = 30_000;

export interface Platform { readonly manifest: PlatformManifest; readonly sha256: string }
interface Kept { readonly pin: string; readonly text: string; readonly sha256: string; readonly cutTimeMs: number; readonly readAt: number }
type Load = (...args: Parameters<typeof loadSignedPlatformManifest>) => Promise<Pick<SignedPlatform, 'manifest' | 'sha256' | 'text' | 'cut'>>;

export class Release {
  readonly #source: ReleaseChannelSource | null;
  readonly #pin: string;
  readonly #load: Load;
  readonly #area: StorageArea;
  readonly #now: () => number;
  readonly #changed: () => void;
  #held: (Platform & { readonly cutTimeMs: number; readonly readAt: number }) | null = null;
  #failed: string | null = null;
  #askedAt = -Infinity;
  #reading: Promise<void> | null = null;

  constructor({ source, load, area, now = Date.now, changed = () => {} }: {
    source: ReleaseChannelSource | null; load: Load; area: StorageArea; now?: () => number; changed?: () => void;
  }) {
    this.#source = source;
    this.#pin = source ? `${source.logId} ${source.viewName ?? ''}` : '';
    this.#load = load;
    this.#area = area;
    this.#now = now;
    this.#changed = changed;
  }

  /** Take up what was read before the browser or the extension last stopped. */
  async open(): Promise<void> {
    const kept = (await this.#area.get('release')).release as Kept | undefined;
    if (!this.#source || kept?.pin !== this.#pin) return;
    const { manifest, sha256 } = parsePlatformManifest(kept.text, { expectedSha256: kept.sha256 });
    this.#askedAt = Math.min(kept.readAt, this.#now());
    this.#held = { manifest, sha256, cutTimeMs: kept.cutTimeMs, readAt: this.#askedAt };
  }

  get status(): ReleaseStatus {
    if (!this.#source) return { state: 'unpinned' };
    const held = this.#held;
    const about = held ? { platformId: held.sha256, version: held.manifest.version, sourceCommit: held.manifest.sourceCommit, cutTimeMs: held.cutTimeMs } : {};
    // An answer that failed counts at once: the log may have revoked what is held
    if (this.#failed !== null) return { state: 'unreachable', reason: this.#failed, ...about };
    if (held && this.#now() - held.readAt <= FRESH_MS) return { state: 'current', ...about };
    return { state: 'reading', ...about };
  }

  /** Ask the log again, unless it was asked just now. Never throws; `status` says how it went. */
  read(olderThanMs = 0): Promise<void> {
    if (this.#reading) return this.#reading;
    // After a failure it isn't worth waiting for long
    const wait = this.#failed === null ? olderThanMs : Math.min(olderThanMs, RETRY_MS);
    if (!this.#source || this.#now() - this.#askedAt < wait) return Promise.resolve();
    const source = this.#source;
    this.#askedAt = this.#now();
    this.#reading = (async () => {
      try {
        const store = {
          get: async (key: string) => {
            const text = (await this.#area.get(key))[key];
            return typeof text === 'string' ? new TextEncoder().encode(text) : null;
          },
          put: (key: string, bytes: Uint8Array) => this.#area.set({ [key]: new TextDecoder().decode(bytes) }),
        };
        const { manifest, sha256, text, cut } = await this.#load(source, { store, signal: AbortSignal.timeout(TIMEOUT_MS) });
        const readAt = this.#now();
        this.#held = { manifest, sha256, cutTimeMs: cut.cutTimeMs, readAt };
        this.#failed = null;
        await this.#area.set({ release: { pin: this.#pin, text, sha256, cutTimeMs: cut.cutTimeMs, readAt } satisfies Kept }).catch(() => {});
      } catch (error) {
        this.#failed = error instanceof Error ? error.message : String(error);
      } finally {
        this.#reading = null;
        this.#changed();
      }
    })();
    return this.#reading;
  }

  /** The release to compare with: the one held, or the first answer of the log. Null if there is none. */
  async platform(): Promise<Platform | null> {
    if (!this.#held) await this.read(RETRY_MS);
    return this.#held;
  }

  /**
   * Compare something with the release. What doesn't match may be of a release that is newer than the one
   * held, so the log is asked once more before the answer counts.
   */
  async compare<T>(look: (platform: Platform) => T | Promise<T>, matches: (result: T) => boolean): Promise<{ result: T; platformId: string } | null> {
    const held = await this.platform();
    if (!held) return null;
    const result = await look(held);
    if (matches(result)) return { result, platformId: held.sha256 };
    await this.read(RETRY_MS);
    const now = this.#held ?? held;
    return { result: now === held ? result : await look(now), platformId: now.sha256 };
  }
}
