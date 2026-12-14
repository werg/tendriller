export declare const ASSISTANT_GUIDES: Readonly<{
  start: '/docs/MCP_AGENT_GUIDE.md'; build: '/docs/BUILD_AN_APP.md';
  capabilities: '/docs/CAPABILITIES.md'; sensors: '/docs/SENSORS.md'; connect: '/docs/CLOUDFLARE_ASSISTANT.md';
  deployment: '/docs/DEPLOYMENT_GUIDE.md'; delivery: '/docs/AGENT_DELIVERY.md'; conversation: '/docs/CONVERSATION_DELIVERY.md';
  oauth: '/docs/OAUTH_CONNECTIONS.md'; pricing: '/docs/PRICING.md'; self_hosting: '/docs/SELF_HOSTING.md'; changelog: '/docs/CHANGELOG.md'; troubleshooting: '/docs/TROUBLESHOOTING.md'; security: '/docs/SECURITY_SCENARIOS.md';
  wasm_os: '/docs/WASM_OS_INTEGRATION.md'; page_forks: '/docs/PAGE_FORKS.md';
}>;
export declare const DEFAULT_GLOBAL_TEMPLATE_CATALOG: 'https://cookbooks.tendriller.dev/templates/index.json';
export interface OnboardingDescriptor {
  schema_version: number; name: string; contract: number; core_release: string;
  serviceOrigin: string; service: string; start_here: string; agent_instructions: string; starter: string; capabilities: string;
  templates: { global: string };
  cli: {
    binary: { version: string; checksums: string; assets: Record<string, string>; executables: Record<string, string>;
      install: { scripts: { sh: string; ps1: string }; commands: { macos: string; linux: string; windows: string } }; upgrade: string; guide: string };
    npm: { node: string; guide: string };
  };
  firstApp: { release: { manifest: string; archive: string; checksums: string } };
  documentation: Record<string, string>;
  interfaces: { service_descriptor: string; readiness: string; broadcasts: string; broadcast_keys: string; changelog: string; changelog_markdown: string; contract: string; pricing: string; pricing_markdown: string; self_host: string; billing: string; oauth_providers: string; register_agent?: { method: string; url: string; required: string[] }; join_agent?: { method: string; url: string; required: string[] }; create_page: { method: string; url: string; authorization?: string; required?: string[] } };
  broadcast_keys?: import('./broadcasts.mjs').BroadcastPublicKey[];
  workflow: { id: string; action: string }[];
  delivery: { primary: string; start: string; evidence: string[]; blocked: string };
  authorization: Record<string, string>; execution: Record<string, string>; sources: Record<string, string>;
}
export declare function onboardingDescriptor(base: string, options?: { templateCatalogUrl?: string }): OnboardingDescriptor;
export declare function onboardingLinks(base: string): string;
export declare const CLI_PLATFORMS: Readonly<Record<'linux-x64' | 'linux-arm64' | 'darwin-x64' | 'darwin-arm64' | 'win32-x64', string>>;
export declare function cliAssetFile(version: string, platform: string): string;
export declare function cliRelease(options: { releaseBase: string; version: string }): { version: string; checksums: string; assets: Record<string, string>; executables: Record<string, string> };
export declare function cliInstallCommands(origin: string): { macos: string; linux: string; windows: string };
export declare function releaseAssetBase(): string;
export declare function cliInstallScript(base: string, kind: 'sh' | 'ps1'): string;
