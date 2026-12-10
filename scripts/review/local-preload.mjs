// Node preload for `npm run test:plugin:local` (scripts/review/qualify-local.mjs): lets the live qualifier and its child
// processes reach the local Worker's .localhost names, and lets its Chromium accept the local host's certificate.
// Never used against a real deployment.
import { installLocalWorkerDns } from '../e2e-network.mjs';

installLocalWorkerDns();
try {
  const { chromium } = await import('playwright-core');
  const launch = chromium.launch.bind(chromium);
  chromium.launch = async (options = {}) => {
    const browser = await launch({ ...options, args: [...(options.args ?? []), '--ignore-certificate-errors'] });
    const newContext = browser.newContext.bind(browser);
    // The context's own request client (OAuth token exchange) trusts the certificate as the pages do
    browser.newContext = contextOptions => newContext({ ignoreHTTPSErrors: true, ...contextOptions });
    return browser;
  };
} catch { /* a child that does not use Playwright needs none of this */ }
