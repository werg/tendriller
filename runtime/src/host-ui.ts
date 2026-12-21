// What a page shows of the runtime's own chrome (`tendril.hostUi`).
//
// The hosted runtime floats a Page options button (Share, Agents, Voice, Sync, App, Device) in a
// corner and, the first time a signed-in member joins, a name notice at the bottom of the page. A
// page with its own chrome (the Chronolog OS desktop: a status bar with settings and a session
// chip) gives each of them one home there instead: `configure({ pageOptions: "page" })` stops the
// floating button, and the page opens the same menu with `openPageOptions()` and shows
// `status()`'s attention dot on its own control; `configure({ nameNotice: "page" })` stops the
// runtime's name notice, and the page asks with `name.state` / `name.choose` itself. Floating cards
// (a new version, an urgent notice, a sign-in that expired) are unaffected. Inert state: no network.
import type {
  RuntimeHostUi,
  RuntimeHostUiOptions,
  RuntimePageOptionsSection,
  RuntimePageOptionsStatus,
} from "../../contract/index.mjs";

export type HostUiSettings = Readonly<{ pageOptions: "floating" | "page"; nameNotice: "runtime" | "page" }>;

/** The runtime's side: what its chrome reads and writes. Never part of the public contract. */
export interface HostUiView {
  readonly settings: HostUiSettings;
  onSettings(listener: (settings: HostUiSettings) => void): () => void;
  /** The utility registers how to open its menu or one of its dialogs. */
  setOpener(opener: ((section?: RuntimePageOptionsSection) => void) | null): void;
  setStatus(status: RuntimePageOptionsStatus): void;
}

const QUIET: RuntimePageOptionsStatus = Object.freeze({ attention: false, tone: null, reason: null });
const SECTIONS: ReadonlySet<string> = new Set(["share", "agents", "voice", "sync", "app", "diagnostics"]);

const views = new WeakMap<RuntimeHostUi, HostUiView>();
/** The view of a runtime's host UI, for the runtime's own chrome. */
export const hostUiView = (api: RuntimeHostUi | null | undefined): HostUiView | null => (api && views.get(api)) ?? null;

export function createHostUi(): { api: RuntimeHostUi; view: HostUiView } {
  // Each configure call is a layer; the latest layer that sets a key wins, and undoing a layer
  // restores what the others set (as chat.configure does).
  const layers: RuntimeHostUiOptions[] = [];
  let settings: HostUiSettings = Object.freeze({ pageOptions: "floating", nameNotice: "runtime" });
  let status: RuntimePageOptionsStatus = QUIET;
  let opener: ((section?: RuntimePageOptionsSection) => void) | null = null;
  let pendingOpen: { section?: RuntimePageOptionsSection } | null = null;
  const settingsListeners = new Set<(settings: HostUiSettings) => void>();
  const statusListeners = new Set<(status: RuntimePageOptionsStatus) => void>();
  const emit = <T>(listeners: Set<(value: T) => void>, value: T) => {
    for (const listener of [...listeners]) { try { listener(value); } catch { /* A listener cannot break the others. */ } }
  };
  const recompute = () => {
    let pageOptions: HostUiSettings["pageOptions"] = "floating";
    let nameNotice: HostUiSettings["nameNotice"] = "runtime";
    for (const layer of layers) {
      if (layer.pageOptions !== undefined) pageOptions = layer.pageOptions;
      if (layer.nameNotice !== undefined) nameNotice = layer.nameNotice;
    }
    if (pageOptions === settings.pageOptions && nameNotice === settings.nameNotice) return;
    settings = Object.freeze({ pageOptions, nameNotice });
    emit(settingsListeners, settings);
  };
  const api: RuntimeHostUi = Object.freeze({
    configure(options: RuntimeHostUiOptions) {
      if (!options || typeof options !== "object") throw new TypeError("Configure the host UI with an options object.");
      const layer: RuntimeHostUiOptions = {};
      if (options.pageOptions !== undefined) {
        if (options.pageOptions !== "floating" && options.pageOptions !== "page") throw new TypeError('pageOptions is "floating" or "page".');
        (layer as { pageOptions?: string }).pageOptions = options.pageOptions;
      }
      if (options.nameNotice !== undefined) {
        if (options.nameNotice !== "runtime" && options.nameNotice !== "page") throw new TypeError('nameNotice is "runtime" or "page".');
        (layer as { nameNotice?: string }).nameNotice = options.nameNotice;
      }
      layers.push(layer);
      recompute();
      let undone = false;
      return () => {
        if (undone) return;
        undone = true;
        const at = layers.indexOf(layer);
        if (at >= 0) layers.splice(at, 1);
        recompute();
      };
    },
    get settings() { return settings; },
    openPageOptions(section?: RuntimePageOptionsSection) {
      if (section !== undefined && !SECTIONS.has(section)) throw new TypeError(`Unknown Page options section: ${String(section)}`);
      // Asked before the utility mounted: it opens once it does.
      if (opener) opener(section);
      else pendingOpen = { section };
    },
    status: () => status,
    onStatus(listener: (status: RuntimePageOptionsStatus) => void) {
      statusListeners.add(listener);
      return () => { statusListeners.delete(listener); };
    },
  });
  const view: HostUiView = {
    get settings() { return settings; },
    onSettings(listener) {
      settingsListeners.add(listener);
      return () => { settingsListeners.delete(listener); };
    },
    setOpener(next) {
      opener = next;
      if (opener && pendingOpen) { const { section } = pendingOpen; pendingOpen = null; opener(section); }
    },
    setStatus(next) {
      const value: RuntimePageOptionsStatus = Object.freeze({ attention: Boolean(next.attention), tone: next.attention ? next.tone ?? null : null, reason: next.attention ? next.reason ?? null : null });
      if (value.attention === status.attention && value.tone === status.tone && value.reason === status.reason) return;
      status = value;
      emit(statusListeners, status);
    },
  };
  views.set(api, view);
  return { api, view };
}
