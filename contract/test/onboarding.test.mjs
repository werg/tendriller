import assert from 'node:assert/strict';
import { test } from 'node:test';
import { onboardingDescriptor } from '../onboarding.mjs';
import { CORE_RELEASE } from '../index.mjs';

test('onboarding identifies its canonical service and keeps every setup route on that origin', () => {
  for (const base of ['https://staging.example/', 'https://self-hosted.example:8443', 'http://localhost:8787/']) {
    const origin = new URL(base).origin;
    const descriptor = onboardingDescriptor(base);
    assert.equal(descriptor.serviceOrigin, origin);
    const targets = [descriptor.service, descriptor.start_here, descriptor.agent_instructions, descriptor.starter,
      descriptor.capabilities, ...Object.values(descriptor.documentation), descriptor.interfaces.service_descriptor,
      descriptor.interfaces.readiness, descriptor.interfaces.contract, descriptor.interfaces.create_page.url];
    for (const target of targets) assert.equal(new URL(target).origin, origin, target);
    // How the agent hears the page is settled before the page exists
    assert.deepEqual(descriptor.workflow.slice(0, 2).map(step => step.id), ['route', 'create']);
    assert(descriptor.workflow.findIndex(step => step.id === 'publish') < descriptor.workflow.findIndex(step => step.id === 'claim'));
    assert.equal(descriptor.interfaces.readiness, origin + '/api/readiness');
    assert.equal(descriptor.documentation.multi_page_agents, origin + '/docs/MULTI_PAGE_AGENTS.md');
    assert.equal(descriptor.documentation.conversation_delivery, origin + '/docs/CONVERSATION_DELIVERY.md');
    const listen = descriptor.workflow.find(step => step.id === 'listen');
    assert.match(listen?.action ?? '', /by default for interactive pages unless opted out or clearly static or passive/);
    assert.match(listen?.action ?? '', /Browser-first genesis does not opt out/);
    assert(descriptor.delivery.evidence.includes('agent_receive_route_and_verification'));
    assert.match(descriptor.execution.conversation, /second request after the first turn ends/);
    assert.deepEqual(descriptor.interfaces.join_agent, { method: 'POST', url: origin + '/api/agents/join', required: ['code', 'handle', 'publicKey', 'wrapKey'] });
    assert.deepEqual(descriptor.firstApp.release, {
      manifest: `https://github.com/werg/tendriller/releases/download/source-unbuilt/manifest.json`,
      archive: `https://github.com/werg/tendriller/releases/download/source-unbuilt/tendriller-first-app-${CORE_RELEASE}.tgz`,
      checksums: "https://github.com/werg/tendriller/releases/download/source-unbuilt/SHA256SUMS",
    });
    // The CLI: the standalone binary first, installed from this origin and verified against the same release SHA256SUMS.
    const { binary, npm } = descriptor.cli;
    assert.equal(binary.checksums, descriptor.firstApp.release.checksums);
    assert.deepEqual(binary.install.scripts, { sh: origin + '/install.sh', ps1: origin + '/install.ps1' });
    assert.equal(binary.install.commands.linux, `curl -fsSL ${origin}/install.sh | sh`);
    assert.equal(binary.assets['linux-x64'], `https://github.com/werg/tendriller/releases/download/source-unbuilt/tendriller-sea-linux-x64-${CORE_RELEASE}.tgz`);
    assert.equal(new URL(binary.guide).origin, origin);
    assert.equal(npm.node, '>=24');
    assert.equal(new URL(npm.guide).origin, origin);
  }
});
