import { prepareHost } from '@tendriller/kit/helpers/prepare-host';
import { initializePageData } from '@tendriller/kit/helpers/page-data';
import { definition, imports, topics } from './domain.mjs';

export async function initializePage(context, { admissionSchedule, seals, groups = null, browserFirst = false, ownerGrant, authority, signalPolicy, snapshotTrust, fuel, paranoid } = {}) {
  const prepared = await prepareHost(context, {
    definition,
    executionProfile: 'chronolog-v2',
    admissionSchedule,
    seals,
  });
  return { ...prepared, ...await initializePageData(context, { imports, topics, groups, browserFirst, ownerGrant, authority, admissionSchedule, seals, signalPolicy, snapshotTrust, fuel, paranoid }) };
}
