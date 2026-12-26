// Imported first by an executable: exits with a clear message on a Node older than the CLI supports.
import { requireSupportedNode } from './node-version.ts';
requireSupportedNode(process.argv[1]?.split(/[/\\]/u).at(-1)?.replace(/\.(?:m?js|ts)$/u, '') || 'tendril');
