#!/usr/bin/env node
// Git remote helper for `tendril://...`, `tendril::...`, and `remote.<name>.vcs = tendril`.
// Refuse an unsupported Node before the helper (and anything it imports) loads.
import { requireSupportedNode } from '../lib/node-version.mjs';
requireSupportedNode('git-remote-tendril');
await import('../lib/git-remote.mjs');
