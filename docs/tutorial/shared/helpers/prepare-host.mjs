import { describeApplication } from '@chronolog/peer-session';

/**
 * Prepare host metadata with the workspace's existing opaque signer.
 * The host accepts only `publisherKeys`, `tools` and `executionProfile`. Chain genesis
 * (`$reducers`, `$admission` with its history schedule, `$keys`, `$seals`, `$publications`)
 * is the separate page-data step (`initializePageData`).
 */
export async function prepareHost(context, { definition, executionProfile = 'chronolog-v2', admissionSchedule, seals } = {}) {
  const configuration = {
    executionProfile,
    publisherKeys: [context.signer.publicKey],
    tools: describeApplication(definition),
  };
  // Genesis choices are irreversible, so they are retained beside the host configuration and a
  // retry with different choices is refused. Only `configuration` is sent to the host.
  const retained = {
    ...configuration,
    ...(admissionSchedule === undefined ? {} : { admissionSchedule }),
    ...(seals === undefined ? {} : { seals }),
  };
  const previous = await context.readPrivate('host-configuration.json', true);
  if (previous && JSON.stringify(previous) !== JSON.stringify(retained)) {
    throw Error('Retained preparation differs. Preserve the original workspace signer, application description and genesis choices.');
  }
  await context.savePrivate('host-configuration.json', retained);
  const metadata = await context.host.peers.prepare(configuration);
  if (metadata.selection.id !== context.page.applicationId) {
    throw Error('Host application scope differs from this explicitly granted page');
  }
  await context.savePrivate('prepared.json', { applicationId: context.page.applicationId, publisherKey: context.signer.publicKey });
  return { prepared: true, page_url: context.page.pageUrl };
}
