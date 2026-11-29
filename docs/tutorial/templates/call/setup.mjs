import { prepareHost } from '../../shared/helpers/prepare-host.mjs';
import { initializePageData } from '../../shared/helpers/page-data.mjs';
import { definition, imports, topics } from './domain.mjs';

export async function initializePage(context, { admissionSchedule, seals, browserFirst = false, ownerGrant, authority, signalPolicy, snapshotTrust, fuel, paranoid } = {}) {
  const prepared = await prepareHost(context, {
    definition,
    executionProfile: 'chronolog-v2',
    admissionSchedule,
    seals,
  });
  return { ...prepared, ...await initializePageData(context, { imports, topics, browserFirst, ownerGrant, authority, admissionSchedule, seals, signalPolicy, snapshotTrust, fuel, paranoid }) };
}
