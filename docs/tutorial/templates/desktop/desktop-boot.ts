// Minimal boot chunk so `openBrowserOwner()` starts the Worker and log connection
// immediately in parallel with loading `desktop-session.ts` (xterm, notebook, shared-gui).
export { openBrowserOwner } from '@tendriller/core/browser-owner';
