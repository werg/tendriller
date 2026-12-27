import { onboardingDescriptor } from '@tendriller/core/onboarding';

export const DEFAULT_SERVER = 'https://tendriller.dev';

export function serverBase(env: Record<string, string | undefined> = process.env, flags: { server?: string } = {}): string {
  return String(flags.server || env.TENDRIL_SERVER || DEFAULT_SERVER).replace(/\/+$/, '');
}

/** Public navigation only: generating a guide creates no page, identity or session. */
export function onboardingGuide(flags: { server?: string } = {}, env: Record<string, string | undefined> = process.env) {
  const service = publicServiceOrigin(serverBase(env, flags));
  const shared = onboardingDescriptor(service);
  const url = (path: string) => service + path;
  return {
    service,
    network_checked: false,
    onboarding: shared,
    mcp_guide: shared.documentation.mcp,
    start_here: shared.start_here,
    agent_guide: shared.agent_instructions,
    capabilities: shared.capabilities,
    capability_guide: shared.documentation.capabilities,
    delivery_guide: shared.documentation.delivery,
    conversation_guide: shared.documentation.conversation_delivery + '#qualify-the-host-during-setup',
    patterns: url('/docs/APP_PATTERNS.md'),
    preview: url('/docs/tools/PREVIEW.md'),
    primary_deliverable: shared.delivery.primary,
    troubleshooting: shared.documentation.troubleshooting,
    service_descriptor: shared.interfaces.service_descriptor,
    readiness: shared.interfaces.readiness ?? url('/api/readiness'),
    next: `tendril readiness --server ${service}`,
    workflow: shared.workflow,
    prerequisites: [
      'Use the selected connector service origin for every step; check creation readiness before installing packages, then verify the host contract before creating a page.',
      'To work on or publish a page that already exists, run `tendril connect <page-url>` (or `tendril connect` when the page is not known), give its owner the link and code it prints, and run it again once they approve.',
      'Join public URL rooms or private pages in one command with `tendril join <url-or-page-id> [--code CODE] --handle HANDLE` (reuses the global store at ~/.local/share/tendriller/workspace and starts an on-demand local daemon automatically on first attach).',
      'For creating new apps in a project folder, `tendril workspace init --service ORIGIN --owner EMAIL --handle HANDLE` registers one agent credential and signing key for all of its pages.',
      'An owner email and owner sign-in to claim the agent and the pages it created.',
      'Explicit enrollment, device grants and persistent signer storage; agent page access alone does not grant application data or publication rights.',
    ],
    authorization_checkpoints: [
      'The human owner signs in to claim the page.',
      'An authorized administrator enrolls devices and grants the required application and publisher rights.',
      'A person reviews any proposed recovery loss or irreversible external action before it is applied.',
    ],
    completion: [
      'Lead the handoff with the live page, selected publication receipt, observed bidirectional commands and running process/resume details; source files alone are not the requested application.',
      'A loaded or published page alone does not establish a connected application.',
      'Creating a page starts listening to it: report `listening` from its result, run `tendril listen <slug>` before sharing the link (with `--stay`, and without ending your turn, where nothing can wake you), and never publish around PAGE_LISTENER_UNAVAILABLE.',
      'For interactive pages, identify your current harness, read its listener setup guide, and verify a fresh event through the supported route before claiming receipt.',
      'Verify a domain command, coherent query, reopen and peer exchange in the intended environment.',
      'When setup is blocked, report the missing artifact or authority and the next concrete step; keep the selected platform-native path.',
    ],
  };
}

/** Discovery needs a service origin, never an API credential or page URL. */
export function publicServiceOrigin(value: string): string {
  let url: URL;
  try { url = new URL(value); }
  catch { throw Object.assign(Error('--server requires a Tendriller service origin, such as https://tendriller.dev'), { exit: 64 }); }
  const local = ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname);
  if (
    url.username || url.password || url.search || url.hash || url.pathname !== '/'
    || !(url.protocol === 'https:' || (url.protocol === 'http:' && local))
  ) {
    throw Object.assign(
      Error('--server requires an HTTPS service origin without credentials, path, query or fragment (HTTP is allowed for loopback development)'),
      { exit: 64 },
    );
  }
  return url.origin;
}
