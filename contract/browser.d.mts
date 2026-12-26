import type { RuntimeApi } from "./index.ts";
declare global { interface Window { tendril: RuntimeApi } }
export {};
