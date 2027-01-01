#!/usr/bin/env node
// Asks a deployed service over its deployed relay, as a client does: node scripts/check-relay.ts <staging|production>
// The page it asks for does not exist, so the sealed answer has to be the service's own 404. That takes the relay, the binding, the gateway, its
// key of the day under the signer in the release, and the service's router.
import { verifyMLDSA65 } from '@chronolog/peer-session/signing';
import { createRelayClient } from '../contract/relay/client.ts';
import { defaultPath } from '../contract/relay/path.ts';
import { relayDeployment } from '../contract/relay-deployments.ts';

const PAGES = { staging: 'https://aaaaaaaaaaaa--p-9a9a9a9a9a9a.tendriller.dev', production: 'https://aaaaaaaaaaaa.tendriller.site' };
/** A new hostname or Worker version takes a while to be everywhere. */
const TRIES = 12, PAUSE_MS = 10_000;

const stage = process.argv[2];
if (process.argv.length !== 3 || stage !== 'staging' && stage !== 'production') throw Error('Usage: node scripts/check-relay.ts <staging|production>');
const deployment = relayDeployment(stage);
if (!deployment) throw Error(`contract/relay-deployments.ts has no signer for ${stage}: run scripts/relay-key.ts ${stage} and commit it`);

for (let left = TRIES; ; left--) {
  try {
    const client = createRelayClient({ ...deployment, path: defaultPath(deployment.relays), verify: verifyMLDSA65 });
    const response = await client.fetch(`${PAGES[stage]}/_tendril/log/capabilities`);
    if (response.status !== 404) throw Error(`The service answered ${response.status} over the relay, not 404`);
    break;
  } catch (error) {
    if (left <= 1) throw error;
    console.log(`Not yet: ${error instanceof Error ? error.message : String(error)}`);
    await new Promise(resolve => setTimeout(resolve, PAUSE_MS));
  }
}
console.log(`The relay of ${stage} passes sealed requests on, and the gateway answers them`);
