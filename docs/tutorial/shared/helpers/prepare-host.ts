import { describeApplication } from '@chronolog/peer-session';
import { interfaceOf } from '@tendriller/core/log-page';
import type { PageContext } from '../local.ts';

// A phase of this work, for the bench's trace (scripts/bench/trace-preload.mjs): `run()` as it is
// when no tracer is installed (every normal run, browsers included), else timed and nested by it.
const traceSpan = <T>(name: string, run: () => T): T => {
  const tracer = (globalThis as unknown as { [key: symbol]: { span<R>(name: string, run: () => R): R } | undefined })[Symbol.for('tendriller.trace')];
  return tracer ? tracer.span(name, run) : run();
};

/**
 * State the page's application definition (its commands and queries) to the host for hosted MCP
 * (`/log/definition`, needs the agent's `host:manage` scope). The page log itself (its genesis,
 * key groups and topic bindings) is created when the agent first opens it (`initializePageData`).
 */
export async function prepareHost(
  context: PageContext,
  { definition }: { definition?: Parameters<typeof describeApplication>[0] } = {},
) {
  const configuration = {
    publisherKeys: [context.signer.publicKey],
    tools: describeApplication(definition as Parameters<typeof describeApplication>[0]), // it refuses a missing one
  };
  const previous = (await context.readPrivate('host-configuration.json', true) ?? {}) as Record<string, unknown>;
  if (Object.keys(previous).length && JSON.stringify(previous) !== JSON.stringify(configuration)) {
    throw Error('Retained preparation differs. Preserve the original workspace signer and application description.');
  }
  await context.savePrivate('host-configuration.json', configuration);
  await traceSpan('init:definition', () => context.host.request('/log/definition', { method: 'PUT', body: { definition: interfaceOf(definition) }, ...(context.signal ? { signal: context.signal } : {}) }));
  await context.savePrivate('prepared.json', { applicationId: context.page.applicationId, publisherKey: context.signer.publicKey });
  return { prepared: true, page_url: context.page.pageUrl };
}
