#!/usr/bin/env node
// Refuse an unsupported Node before the CLI (and anything it imports) loads.
import { requireSupportedNode } from '../lib/node-version.mjs';
requireSupportedNode('tendril');
// Honor sandbox/corporate HTTP(S)_PROXY automatically without requiring NODE_USE_ENV_PROXY=1.
if (process.env.NODE_USE_ENV_PROXY === undefined &&
    (process.env.HTTPS_PROXY || process.env.https_proxy || process.env.HTTP_PROXY || process.env.http_proxy)) {
  try {
    const { EnvHttpProxyAgent, setGlobalDispatcher } = await import('undici');
    setGlobalDispatcher(new EnvHttpProxyAgent());
  } catch { /* undici optional; Node's built-in fetch remains active */ }
}
const { runExecutable } = await import('../lib/cli.mjs');
runExecutable();
