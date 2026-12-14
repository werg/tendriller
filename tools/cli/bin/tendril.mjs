#!/usr/bin/env node
// Refuse an unsupported Node before the CLI (and anything it imports) loads.
import { requireSupportedNode } from '../lib/node-version.mjs';
requireSupportedNode('tendril');
const { runExecutable } = await import('../lib/cli.mjs');
runExecutable();
