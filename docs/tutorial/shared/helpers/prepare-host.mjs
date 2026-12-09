import { describeApplication } from '@chronolog/peer-session';
import { interfaceOf } from '@tendriller/core/log-page';

/**
 * State the page's application definition (its commands and queries) to the host for hosted MCP
 * (`/log/definition`, needs the agent's `host:manage` scope). The page log itself (its genesis,
 * key groups and topic bindings) is created when the agent first opens it (`initializePageData`).
 * `admissionSchedule` and `seals` are retained beside the configuration only so a retry with
 * different genesis choices is refused.
 */
export async function prepareHost(context, { definition, admissionSchedule, seals } = {}) {
  const configuration = {
    publisherKeys: [context.signer.publicKey],
    tools: describeApplication(definition),
  };
  // Genesis choices are irreversible, so they are retained beside the host configuration and a
  // retry with different choices is refused.
  const retained = {
    ...configuration,
    ...(admissionSchedule === undefined ? {} : { admissionSchedule }),
    ...(seals === undefined ? {} : { seals }),
  };
  // A configuration saved before pages ran on the page log also names its execution profile
  const { executionProfile: _profile, ...previous } = await context.readPrivate('host-configuration.json', true) ?? {};
  if (Object.keys(previous).length && JSON.stringify(previous) !== JSON.stringify(retained)) {
    throw Error('Retained preparation differs. Preserve the original workspace signer, application description and genesis choices.');
  }
  await context.savePrivate('host-configuration.json', retained);
  await context.host.request('/log/definition', { method: 'PUT', body: { definition: interfaceOf(definition) }, ...(context.signal ? { signal: context.signal } : {}) });
  await context.savePrivate('prepared.json', { applicationId: context.page.applicationId, publisherKey: context.signer.publicKey });
  return { prepared: true, page_url: context.page.pageUrl };
}
