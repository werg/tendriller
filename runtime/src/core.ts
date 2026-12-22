import { createApplicationBinding } from "../../contract/application.mjs";
import type { ApplicationBackend } from "../../contract/application.mjs";
import { createPageHost } from "./page-host";
import { runtimeMark } from "./perf";
import type { Bus, RuntimeCore, TendrilConfig } from "./types";

export function createBus(): Bus {
  // Each type's set holds listeners of that type's payload, which `on` and `emit` keep matched
  const listeners = new Map<string, Set<(payload: never) => void>>();
  return {
    on(type, listener) {
      let current = listeners.get(type);
      if (!current) listeners.set(type, current = new Set());
      current.add(listener);
      return () => { current.delete(listener); };
    },
    emit(type, payload) {
      for (const listener of [...listeners.get(type) ?? []]) {
        try { listener(payload as never); } catch (error) { setTimeout(() => { throw error; }); }
      }
    },
  };
}

/** The page binds one owned application session and exposes explicit host services. */
export function createCore(config: TendrilConfig, backend?: ApplicationBackend): RuntimeCore {
  const application = createApplicationBinding(config.application, backend), bus = createBus();
  const host = createPageHost(config);
  let ready = false;
  void application.ready().then(() => { runtimeMark("runtime:application-ready"); bus.emit("application_ready"); });
  return { host, bus, config, application,
    ready() { if (!ready) { ready = true; runtimeMark("runtime:ready"); bus.emit("ready"); } },
  };
}
