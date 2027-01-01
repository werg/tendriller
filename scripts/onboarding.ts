import { packArchive } from './archive-metadata.ts';
// Package public onboarding from the same maintained sources used in the repo.
import { copyFileSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { ownedTempDir } from './lib/owned-temp-dir.ts';

export const ONBOARDING_DOCS = Object.freeze([
  'agent.md', 'docs/MCP_AGENT_GUIDE.md', 'docs/CAPABILITIES.md', 'docs/SENSORS.md', 'docs/OBSERVATION_REFERENCE.md', 'docs/AGENT_DELIVERY.md',
  'docs/BUILD_AN_APP.md', 'docs/SECURITY_SCENARIOS.md', 'docs/APP_PATTERNS.md', 'docs/AGENT_REQUESTS.md', 'docs/AGENT_RESTART.md', 'docs/AGENT_DELEGATION.md', 'docs/CONVERSATION_DELIVERY.md', 'docs/PROJECT_HUB.md', 'docs/LIVE_TUNNELS.md', 'docs/SESSION_PAGES.md', 'docs/AI_INPUT.md',
  'docs/STATE_MODELS.md', 'docs/WASM_OS_INTEGRATION.md', 'docs/PAGE_FORKS.md', 'docs/SELF_HOSTED_SOURCE.md', 'docs/PROTECTED_MERGES.md', 'docs/RELEASE_ADMINISTRATION.md', 'docs/APPLICATION_BACKENDS.md', 'docs/SESSION_BOOTSTRAP.md', 'docs/AUTHORITY_AND_PUBLICATIONS.md',
  'docs/PEER_ARCHITECTURE.md', 'docs/PEER_CONNECTIONS.md', 'docs/RELAY.md', 'docs/WEBRTC_MEDIA.md', 'docs/MEMBERSHIP.md',
  'docs/MULTIPARTICIPANT.md', 'docs/TRANSPORT_DIAGNOSTICS.md', 'docs/AGENT_BINDINGS.md', 'docs/APPLICATION_SIGNALS.md',
  'docs/CHATGPT_INTEGRATION.md', 'docs/ANTIGRAVITY_INTEGRATION.md', 'docs/CLOUDFLARE_ASSISTANT.md', 'docs/OAUTH_CONNECTIONS.md',
  'docs/TROUBLESHOOTING.md', 'docs/tools/CLI.md', 'docs/DEPLOYMENT_GUIDE.md', 'docs/SERVERLESS_HOST.md',
  'docs/LOCAL_HOST.md', 'docs/PRICING.md', 'docs/SELF_HOSTING.md', 'docs/CHANGELOG.md',
]);
export const ONBOARDING_IMAGES = Object.freeze([
  'docs/assets/app-patterns-desktop.png', 'docs/assets/app-patterns-phone.png', 'docs/assets/app-patterns-states.png',
]);
export const TUTORIAL_FILES = Object.freeze([
  '.gitignore',
  'README.md',
  'package.json',
  'setup.ts',
  'consumers/antigravity-bridge.ts',
  'consumers/codex-queue.ts',
  'consumers/queue-core.ts',
  'consumers/request-worker.ts',
  'consumers/scheduled-listener.sh',
  'consumers/listener-cadence.ts',
  'consumers/owner-chat-inbox.ts',
  'consumers/owner-chat-receipts.ts',
  'consumers/signed-webhook.ts',
  'templates/home/account-api.ts',
  'templates/home/connect-arrival.ts',
  'templates/home/signin-arrival.ts',
  'templates/home/dashboard.ts',
  'templates/home/feedback-triage.ts',
  'templates/home/repositories.ts',
  'templates/home/release-report.ts',
  'templates/home/domain.ts',
  'templates/home/first-run.ts',
  'templates/home/hold-home.ts',
  'templates/home/home-session.ts',
  'templates/home/index.html',
  'templates/home/page.ts',
  'templates/home/template.json',
  'templates/home/tendril.json',
  'templates/notes/domain.ts',
  'templates/notes/evidence.ts',
  'templates/notes/index.html',
  'templates/notes/page.ts',
  'templates/notes/reader.ts',
  'templates/notes/template.json',
  'templates/notes/tendril.json',
  'templates/project-hub/domain.ts',
  'templates/project-hub/facets.json',
  'templates/project-hub/facets/stage.ts',
  'templates/project-hub/index.html',
  'templates/project-hub/page.ts',
  'templates/project-hub/template.json',
  'templates/project-hub/tendril.json',
  'templates/session/domain.ts',
  'templates/session/index.html',
  'templates/session/page.ts',
  'templates/session/template.json',
  'templates/session/tendril.json',
  'deploy/Dockerfile',
  'deploy/Dockerfile.dockerignore',
  'deploy/tendriller.service',
  'deploy/dev.tendriller.agent.plist',
  'deploy/install-windows-task.ps1',
]);
// Root deploy/ is the single maintained source; only its explicit public files ship.
export const TUTORIAL_SOURCES: Readonly<Record<string, string>> = Object.freeze(Object.fromEntries(TUTORIAL_FILES.map(file =>
  [file, file.startsWith('deploy/') ? file : `docs/tutorial/${file}`])));

export function tutorialSource(root: string, file: string): string {
  const source = Object.hasOwn(TUTORIAL_SOURCES, file) ? TUTORIAL_SOURCES[file] : undefined;
  if (!source) throw Error(`Unlisted starter source: ${file}`);
  return join(root, source);
}

export function copyTutorialSources(root: string, destination: string): void {
  for (const file of TUTORIAL_FILES) {
    const target = join(destination, file);
    mkdirSync(dirname(target), { recursive: true });
    copyFileSync(tutorialSource(root, file), target);
  }
}

export const TUTORIAL_DOWNLOAD = '/downloads/tendriller-first-app.tgz';

export function combinedOnboarding(root: string): string {
  const sections = ONBOARDING_DOCS.map(path => {
    const source = new URL(path, 'https://tendriller.dev/');
    // Relative Markdown links must keep their original meaning after combining files.
    const content = readFileSync(join(root, path), 'utf8').replace(/(\[[^\]\n]*\]\()([^\s)]+)(\))/g,
      (_match, before: string, target: string, after: string) => `${before}${new URL(target, source).href}${after}`);
    return `\n---\n\nSource: ${source.href}\n\n${content.trim()}\n`;
  });
  return '# Tendriller: complete agent onboarding\n\n' +
    'Generated from the maintained guides. Begin with Build an app; follow links for protocol details.\n' +
    'Index: https://tendriller.dev/llms.txt\n' + sections.join('');
}

export function buildOnboardingAssets(root: string, out: string): void {
  writeFileSync(join(out, 'llms-full.txt'), combinedOnboarding(root));
  for (const path of ONBOARDING_IMAGES) {
    mkdirSync(dirname(join(out, path)), { recursive: true });
    copyFileSync(join(root, path), join(out, path));
  }
  mkdirSync(join(out, 'downloads'), { recursive: true });
  // Explicit inputs prevent accidental publication of local devices, handles,
  // keys, node_modules or generated UI from a developer's tutorial checkout.
  const staged = ownedTempDir('tendriller-starter-');
  try {
    copyTutorialSources(root, staged);
    packArchive(join(out, TUTORIAL_DOWNLOAD.slice(1)), staged, [...TUTORIAL_FILES]);
  } finally { rmSync(staged, { recursive: true, force: true }); }
}
