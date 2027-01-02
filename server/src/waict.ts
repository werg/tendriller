// The policy by which a browser checks the platform's scripts itself (contract/waict.ts), for documents whose
// scripts are all the platform's.
import { waictHeader, waictSettings } from "../../contract/waict.ts";
import type { Env } from "./env";
import runtimeRelease from "./runtime-release.json";

export const waictPolicy = (env: Env): string =>
  waictHeader(runtimeRelease.waictPath, waictSettings({ mode: env.WAICT_MODE, maxAge: env.WAICT_MAX_AGE }));
