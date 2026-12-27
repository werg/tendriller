// Canonical public navigation. Host, SDK consumers and packaged CLI share this module.
import { CONTRACT_VERSION, CORE_RELEASE } from './index.ts';
import { CLI_PLATFORMS, cliAssetFile, cliInstallCommands, cliInstallPowerShell, cliInstallShell, cliRelease } from './cli-install.ts';
import type { BroadcastPublicKey } from './broadcasts.ts';

export const ASSISTANT_GUIDES = Object.freeze({
  start: '/docs/MCP_AGENT_GUIDE.md', build: '/docs/BUILD_AN_APP.md',
  capabilities: '/docs/CAPABILITIES.md', sensors: '/docs/SENSORS.md', connect: '/docs/CLOUDFLARE_ASSISTANT.md',
  deployment: '/docs/DEPLOYMENT_GUIDE.md', delivery: '/docs/AGENT_DELIVERY.md', conversation: '/docs/CONVERSATION_DELIVERY.md',
  oauth: '/docs/OAUTH_CONNECTIONS.md', pricing: '/docs/PRICING.md', self_hosting: '/docs/SELF_HOSTING.md', changelog: '/docs/CHANGELOG.md', troubleshooting: '/docs/TROUBLESHOOTING.md', security: '/docs/SECURITY_SCENARIOS.md',
  wasm_os: '/docs/WASM_OS_INTEGRATION.md', page_forks: '/docs/PAGE_FORKS.md',
  verified_pages: '/docs/VERIFIED_PAGES.md', project_hub: '/docs/PROJECT_HUB.md', session_pages: '/docs/SESSION_PAGES.md',
  live_tunnels: '/docs/LIVE_TUNNELS.md', self_hosted_source: '/docs/SELF_HOSTED_SOURCE.md',
  namlu: '/docs/NAMLU.md', information_sharing: '/docs/INFORMATION_SHARING.md', ai_compute: '/docs/AI_COMPUTE.md',
});

// Build substitutes the exact checkout into both packed SDK and host.
const RELEASE_SOURCE = 'unbuilt';

export { CLI_PLATFORMS, cliAssetFile, cliInstallCommands, cliRelease };

/** The GitHub release this build's binaries and kit come from. */
export const releaseAssetBase = (): string => `https://github.com/werg/tendriller/releases/download/source-${RELEASE_SOURCE}`;

/** The install script this service serves for the standalone binary: `sh` (Linux, macOS) or `ps1` (Windows). */
export function cliInstallScript(base: string, kind: 'sh' | 'ps1'): string {
  const options = { releaseBase: releaseAssetBase(), version: CORE_RELEASE, origin: new URL(base).origin };
  if (kind === 'sh') return cliInstallShell(options);
  if (kind === 'ps1') return cliInstallPowerShell(options);
  throw Error('Choose the sh or ps1 install script');
}

export const DEFAULT_GLOBAL_TEMPLATE_CATALOG = 'https://cookbooks.tendriller.dev/templates/index.json';

/** The document, with the broadcast keys a host adds. */
export type OnboardingDescriptor = ReturnType<typeof onboardingDescriptor> & { broadcast_keys?: BroadcastPublicKey[] };

/**
 * Public navigation only. This document grants no account or device authority.
 */
export function onboardingDescriptor(base: string, { templateCatalogUrl = DEFAULT_GLOBAL_TEMPLATE_CATALOG }: { readonly templateCatalogUrl?: string } = {}) {
  const origin = new URL(base).origin;
  const url = (path: string): string => new URL(path, origin).href;
  const releaseAssets = releaseAssetBase();
  const starterArchive = `${releaseAssets}/tendriller-first-app-${CORE_RELEASE}.tgz`;
  return {
    schema_version: 1,
    name: 'Tendriller',
    contract: CONTRACT_VERSION,
    core_release: CORE_RELEASE,
    serviceOrigin: origin,
    service: url('/'),
    start_here: url(ASSISTANT_GUIDES.build),
    agent_instructions: url('/agent.md'),
    starter: url('/downloads/tendriller-first-app.tgz'),
    templates: { global: templateCatalogUrl || DEFAULT_GLOBAL_TEMPLATE_CATALOG },
    // The CLI is the standalone binary (one verified install command per OS; `tendril upgrade` updates it). The npm kit
    // (firstApp) also carries it for developers on Node 24+.
    cli: {
      binary: {
        ...cliRelease({ releaseBase: releaseAssets, version: CORE_RELEASE }),
        install: { scripts: { sh: url('/install.sh'), ps1: url('/install.ps1') }, commands: cliInstallCommands(origin) },
        upgrade: 'tendril upgrade',
        guide: url('/docs/tools/CLI.md#install'),
      },
      npm: { node: '>=24', guide: url('/docs/BUILD_AN_APP.md#alternative-the-npm-kit-on-node-24') },
    },
    firstApp: {
      release: {
        manifest: `${releaseAssets}/manifest.json`,
        archive: starterArchive,
        checksums: `${releaseAssets}/SHA256SUMS`,
      },
    },
    capabilities: url('/.well-known/tendriller-capabilities.json'),
    documentation: {
      index: url('/llms.txt'), full: url('/llms-full.txt'),
      mcp: url(ASSISTANT_GUIDES.start), deployment: url(ASSISTANT_GUIDES.deployment), capabilities: url(ASSISTANT_GUIDES.capabilities), sensors: url(ASSISTANT_GUIDES.sensors), delivery: url(ASSISTANT_GUIDES.delivery),
      patterns: url('/docs/APP_PATTERNS.md'), reviewed_input: url('/docs/AI_INPUT.md'),
      state_models: url('/docs/STATE_MODELS.md'),
      bootstrap: url('/docs/SESSION_BOOTSTRAP.md'),
      collaboration: url('/docs/MULTIPARTICIPANT.md'),
      agent_bindings: url('/docs/AGENT_BINDINGS.md'),
      troubleshooting: url(ASSISTANT_GUIDES.troubleshooting),
      local_host: url('/docs/LOCAL_HOST.md'),
      application: url('/docs/APPLICATION_BACKENDS.md'),
      browser: url('/docs/BROWSER_API.md'),
      cli: url('/docs/tools/CLI.md'),
      multi_page_agents: url('/docs/MULTI_PAGE_AGENTS.md'),
      project_hub: url(ASSISTANT_GUIDES.project_hub),
      session_pages: url(ASSISTANT_GUIDES.session_pages),
      live_tunnels: url(ASSISTANT_GUIDES.live_tunnels),
      self_hosted_source: url(ASSISTANT_GUIDES.self_hosted_source),
      verified_pages: url(ASSISTANT_GUIDES.verified_pages),
      namlu: url(ASSISTANT_GUIDES.namlu),
      information_sharing: url(ASSISTANT_GUIDES.information_sharing),
      conversation_delivery: url(ASSISTANT_GUIDES.conversation),
      oauth: url(ASSISTANT_GUIDES.oauth),
      pricing: url(ASSISTANT_GUIDES.pricing),
      self_hosting: url(ASSISTANT_GUIDES.self_hosting),
      changelog: url(ASSISTANT_GUIDES.changelog),
      wasm_os: url(ASSISTANT_GUIDES.wasm_os),
      page_forks: url(ASSISTANT_GUIDES.page_forks),
      ai_compute: url(ASSISTANT_GUIDES.ai_compute),
    },
    interfaces: {
      service_descriptor: url('/api/service'),
      readiness: url('/api/readiness'),
      broadcasts: url('/api/broadcasts'),
      broadcast_keys: url('/.well-known/tendriller-broadcast-keys.json'),
      changelog: url('/api/changelog'),
      changelog_markdown: url('/changelog.md'),
      contract: url('/contract/v3.json'),
      pricing: url('/pricing'),
      pricing_markdown: url('/pricing.md'),
      self_host: url('/self-host'),
      billing: url('/dashboard/billing'),
      cloud_agents: url('/dashboard/cloud-agents'),
      oauth_providers: url('/api/oauth/providers'),
      register_agent: { method: 'POST', url: url('/api/agents'), required: ['owner', 'handle', 'publicKey', 'wrapKey'] },
      join_agent: { method: 'POST', url: url('/api/agents/join'), required: ['code', 'handle', 'publicKey', 'wrapKey'] },
      create_page: { method: 'POST', url: url('/api/agent/pages'), authorization: 'agent token' },
    },
    workflow: [
      { id: 'route', action: 'Choose how this agent will hear the page before creating it: identify the current harness and open its entry in the conversation delivery guide, or declare the page passive (--passive). The creating commands start listening before they publish and stop with PAGE_LISTENER_UNAVAILABLE where nobody could hear the page.' },
      { id: 'create', action: 'Register the agent once (one token, one signing key for all its pages), then create a page in the workspace and keep its stable application.id. Continue preparing without waiting for claim.' },
      { id: 'define', action: 'Define domain commands, queries and state in one Chronolog application.' },
      { id: 'configure', action: 'Choose explicit finality/availability semantics (none by default), prepare host execution metadata and an independent publisher policy, and create the page keys as the agent (tendril page init); no fixed schema is required.' },
      { id: 'publish', action: 'Publish the complete signed UI before owner sign-in; the publisher right is independent of data access.' },
      { id: 'claim', action: 'Give the owner the ready page URL and any permission-review URL. The owner signs in to the existing published code; any online page member (the agent program or an earlier device) admits the owner-account browser and wraps its keys. No claimed reply or new deployment is needed.' },
      { id: 'connect', action: 'Every further device or agent is admitted by one mechanism: host account attestation, invite redemption or paranoid-mode approval, then signed membership and keys wrapped to its own key. Background peers/finalizers never gate local Save.' },
      { id: 'listen', action: 'Wait for messages before sharing the page (tendril listen, or wait_for_messages with its page id on a linked connection), and connect an authorized receive route by default for interactive pages unless opted out or clearly static or passive. Scope receipt to addressed requests and app-defined meaningful updates; verify a fresh event at its destination. Browser-first genesis does not opt out. Report live, scheduled, on-demand, pending or unavailable coverage.' },
      { id: 'verify', action: 'Verify browser-only local authoring, offline CRUD/reload, second-device admission, Remove device key rotation, operation-set convergence, revisable outcomes and the signed publication receipt.' },
    ],
    delivery: {
      primary: 'A signed live browser-first application with offline durable authoring and verified convergence with an admitted peer.',
      start: 'Initiate provisioning early, prepare and publish the first signed UI before asking for sign-in, without requiring a native participant. Do not stop to ask for a claimed reply.',
      evidence: ['page_url', 'application_id', 'publication_receipt', 'independent_offline_authoring', 'peer_convergence', 'revisable_materialization_and_optional_finality', 'same-device_reopen', 'running_process_and_resume_instructions', 'agent_receive_route_and_verification'],
      blocked: 'Name the exact missing authorization, artifact or execution capability and finish the available setup. A ZIP, static preview or parallel backend is not the requested connected app.',
    },
    authorization: {
      owner_claim: 'Human OAuth sign-in is required; an agent token cannot claim a page.',
      device_admission: 'The host attests account-bound device keys; only page members sign membership and wrap epoch keys. Host account access, signed membership grants and ordinary SQL permissions are separate.',
      publication: 'The signing key needs the independent prepared host publisher policy; publication requires no data access.',
    },
    execution: {
      application: 'An owned Chronolog session executes commands and retains application data on participating devices.',
      host: 'Tendriller hosts authenticated code, signed controls and the page log service (notary, storage and signal relay). It does not run a resident application or agent process.',
      browser: 'Browser views attach to one profile owner using SharedWorker or a fenced elected Worker. Each view retains its own draft and original operation references. Runtime installation alone does not establish connectivity.',
      agents: 'Approved consumer bindings, optional native profile ownership and application grants are independent. Provisional claims are revisable and do not establish global exclusivity or authorize irreversible effects.',
      conversation: 'Identify your current harness and open its setup guide from the conversation delivery route selector before choosing a live, authorized scheduled or on-demand route. Same-conversation wake is not established by page residency, a connected owner, event forwarding or account linking. Qualify the current host admission mechanism, injection into the exact active turn, and a second request after the first turn ends. Presence belongs only to the worker handling the advertised topics.',
    },
    sources: {
      core: 'https://github.com/werg/tendriller',
      chronolog: 'https://github.com/werg/chronolog',
      cookbooks: 'https://github.com/werg/tendriller-contrib',
      releases: 'https://github.com/werg/tendriller/releases',
    },
  };
}

/** Discovery stays outside the strict, existing service-descriptor JSON schema. */
export function onboardingLinks(base: string): string {
  const origin = new URL(base).origin;
  return `<${new URL('/agent.md', origin).href}>; rel="describedby"; type="text/markdown", ` +
    `<${new URL('/.well-known/tendriller.json', origin).href}>; rel="service-desc"; type="application/json", ` +
    `<${new URL('/api/readiness', origin).href}>; rel="monitor"; type="application/json"`;
}
