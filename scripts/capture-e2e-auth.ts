// Capture an owner's staging browser session after the real OAuth setup exists.
// Usage: E2E_SERVICE_BASE=https://staging.tendriller.dev node scripts/capture-e2e-auth.ts
//
// Uses the installed Google Chrome when there is one (OAuth providers often refuse
// sign-in in an automation-flagged bundled Chromium) and finishes as soon as the
// browser holds a service session, wherever the sign-in lands.
import { chromium } from "@playwright/test";

const base = process.env.E2E_SERVICE_BASE;
if (!base || new URL(base).protocol !== "https:") throw new Error("Set E2E_SERVICE_BASE to the staging HTTPS service origin");
const origin = new URL(base).origin;
const options = {
  headless: false,
  ignoreDefaultArgs: ["--enable-automation"],
  args: ["--disable-blink-features=AutomationControlled"],
};
const browser = await chromium.launch({ ...options, channel: "chrome" }).catch(() => chromium.launch(options));
try {
  const context = await browser.newContext();
  const page = await context.newPage();
  await page.goto(`${base}/auth`);
  console.log("Sign in with the staging owner account in the opened window (up to 10 minutes)…");
  const deadline = Date.now() + 600_000;
  let signedIn = false;
  while (!signedIn && Date.now() < deadline) {
    signedIn = (await context.cookies(origin)).some(cookie => cookie.name === "__Host-tendriller" && cookie.value);
    if (!signedIn) await new Promise(resolve => setTimeout(resolve, 1_000));
  }
  if (!signedIn) {
    const pages = context.pages().map(item => item.url()).join(", ");
    throw new Error(`No staging session after 10 minutes. Open pages: ${pages}`);
  }
  await context.storageState({ path: ".e2e-auth.json" });
  console.log("Saved .e2e-auth.json locally (gitignored). Keep it private; it contains session cookies.");
} finally {
  await browser.close();
}
