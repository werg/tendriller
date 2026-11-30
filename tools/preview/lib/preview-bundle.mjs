// The release build embeds only the lightweight core preview scripts; large binary/WASM/TTS
// assets (`tts/*`, `wasm/*`, `brand/*.png|webp`) are served lazily from `@tendriller/runtime` on disk.
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";
const manifestPath = fileURLToPath(import.meta.resolve("@tendriller/runtime/manifest"));
export const manifest = JSON.parse(readFileSync(manifestPath, "utf8"));
const base = "/_tendril/runtime/" + manifest.id + "/";
const isHeavyBinaryAsset = rel => /^(?:tts\/|wasm\/|brand\/.*\.(?:png|webp)$)/u.test(rel);
export const assets = Object.fromEntries(
  manifest.assets
    .filter(file => !isHeavyBinaryAsset(file.path))
    .map(file => [base + file.path, readFileSync(join(dirname(manifestPath), file.path)).toString("base64")]),
);
assets[base + "manifest.json"] = readFileSync(manifestPath).toString("base64");
assets["/_tendril/sw.js"] = assets[base + "sw.js"];
