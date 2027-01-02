// What both browsers' checks share: the settings, the release, the tabs, and the toolbar that shows them.
import { provideQuickJsWasm } from '@chronolog/peer-session/kernel';
import { loadSignedPlatformManifest } from './platform-release.ts';
import { Release } from './release.ts';
import { onHosts, parseSettings, readSettings } from './settings.ts';
import type { Settings } from './settings.ts';
import { Tabs } from './tabs.ts';
import { judge } from './verdict.ts';
import type { PageCheck, Via } from './verdict.ts';
import { viewKey } from './view-key.ts';
import { api } from './webext.ts';
import type { Header } from './webext.ts';

const REFRESH_MINUTES = 5;

/** A response header, several of one name joined as `Headers` joins them. */
export function header(headers: readonly Header[] | undefined, name: string): string | null {
  const values = (headers ?? []).filter(item => item.name.toLowerCase() === name).map(item => item.value ?? '');
  return values.length ? values.join(', ') : null;
}

export class Background {
  readonly tabs = new Tabs(tabId => this.#show(tabId));
  readonly ready: Promise<void>;
  settings: Settings = parseSettings({ release: null });
  release!: Release;
  readonly #via: Via;
  readonly #due = new Set<number>();
  #open = false;

  constructor(via: Via) {
    this.#via = via;
    // The release log's program runs in QuickJS, which the build puts beside this script
    provideQuickJsWasm(async () => WebAssembly.compile(await (await fetch(api.runtime.getURL('quickjs.wasm'))).arrayBuffer()));
    this.ready = (async () => {
      const { pages } = await api.storage.session.get('pages').catch((): Record<string, unknown> => ({}));
      if (Array.isArray(pages)) this.tabs.restore(pages as [number, PageCheck][]);
      await this.#configure();
      this.#open = true;
    })();

    api.webNavigation.onCommitted.addListener(({ tabId, frameId, url }) => {
      if (frameId === 0) void this.run(() => this.#took(tabId, url));
    });
    api.tabs.onRemoved.addListener(tabId => void this.run(() => this.tabs.leave(tabId)));
    api.alarms.onAlarm.addListener(() => void this.run(async () => {
      if (this.tabs.ids().length) await this.release.read();
      this.#showAll();
    }));
    api.alarms.create('release', { periodInMinutes: REFRESH_MINUTES });
    api.storage.onChanged.addListener((changes, area) => {
      if (area !== 'local' || !Object.hasOwn(changes, 'settings')) return;
      void this.run(async () => {
        for (const tabId of this.tabs.ids()) this.tabs.leave(tabId);
        await this.#configure();
      });
    });
  }

  /** Do something once the settings are known: at once if they are, else in the order it was asked for. */
  run<T>(work: () => T): T | Promise<Awaited<T>> {
    return this.#open ? work() : this.ready.then(work) as Promise<Awaited<T>>;
  }

  ours(url: string): boolean { return onHosts(this.settings.hosts, url); }

  /** A page of ours is being opened: make sure that the release is recent. */
  refresh(): void { void this.release.read(REFRESH_MINUTES * 60_000); }

  async #configure(): Promise<void> {
    // Settings that can't be read pin nothing, and then nothing is verified
    this.settings = await readSettings(api.storage.local).catch(() => parseSettings({ release: null }));
    this.release = new Release({
      source: this.settings.release, load: loadSignedPlatformManifest, area: api.storage.local, changed: () => this.#showAll(),
    });
    await this.release.open().catch(() => {});
    // What the browser holds in memory was not read here
    await api.webRequest.handlerBehaviorChanged().catch(() => {});
    for (const { id, url } of await api.tabs.query({})) {
      if (id !== undefined && url !== undefined && this.ours(url) && !this.tabs.get(id)) this.tabs.committed(id, url);
    }
    this.#showAll();
  }

  #took(tabId: number, url: string): void {
    if (this.ours(url)) this.tabs.committed(tabId, url);
    else this.tabs.leave(tabId);
  }

  #showAll(): void { for (const tabId of this.tabs.ids()) this.#show(tabId); }

  #show(tabId: number): void {
    if (!this.#due.size) setTimeout(() => void this.#draw(), 50);
    this.#due.add(tabId);
  }

  async #draw(): Promise<void> {
    await this.ready;
    const due = [...this.#due];
    this.#due.clear();
    const action = api.action ?? api.browserAction;
    await Promise.allSettled(due.flatMap(tabId => {
      const page = this.tabs.get(tabId);
      if (!page) {
        return [api.storage.session.remove(viewKey(tabId)), action?.setBadgeText({ tabId, text: '' }), action?.setTitle({ tabId, title: 'Tendriller code check' })];
      }
      const view = judge(page, this.release.status, this.#via);
      return [
        api.storage.session.set({ [viewKey(tabId)]: view }),
        action?.setBadgeText({ tabId, text: view.badge }),
        action?.setBadgeBackgroundColor({ tabId, color: view.color }),
        action?.setTitle({ tabId, title: view.title }),
      ];
    }));
    await api.storage.session.set({ pages: this.tabs.saved() }).catch(() => {});
  }
}
